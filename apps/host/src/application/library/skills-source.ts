// Skills Market (curated offline + skills.sh), Multi-source Probe/Install (GitHub sparse API / Git / Local Dir),
// Full-directory Skill Store integration, 15-min probe cache, Cross-source coexistence,
// Update Checker (with ETag, local-edit drift protection & optional 12h auto-update), and Portable Package Import/Export.
import { execFile } from "node:child_process";
import { type Dirent, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  LibraryEntry,
  LibraryOrigin,
  LibraryProfile,
  LibraryResource,
  LibrarySkill,
  LibrarySuite,
  LibraryTarget,
  MarketSkillItem,
  MarketSkillPreview,
  PackageInitialTargets,
  PackageKind,
  PackageSourceCandidate,
  PackageSourceInstallResult,
  PackageSourceProbeResult,
  ProfilePackage,
  SkillCandidate,
  SkillPackage,
  SkillSourceProbeResult,
  SkillUpdateItem,
  SkillUpdateReport,
  SuitePackage,
} from "@ramulus/core";
import { libraryProfileAddress } from "@ramulus/core";
import {
  computeTreeDigest,
  discoverBuiltinStandaloneProfileNames,
  exportProfilePackage,
  exportSkillPackage,
  exportSuitePackage,
  libraryProfileToPackage,
  librarySkillToPackage,
  librarySuiteToPackage,
  loadProfileDirectory,
  loadSkillDirectory,
  loadSuiteDirectory,
  loadValidatedPackageDirectory,
  parseFrontmatter,
  validatePackageDirectory,
} from "@ramulus/profile";
import { newId } from "../../util/ids.ts";
import { expandHomePath } from "../../util/paths.ts";
import type { GitCloneTracker } from "../../workspace/git-clone.ts";
import type { CommandStore, GitCloneRunner } from "../ports.ts";
import {
  computeSkillDirDigest,
  extractSkillMetadataFromDir,
  type SkillStoreService,
  shouldIgnoreSkillInstallEntry,
  walkSkillDirFiles,
} from "./skill-store.ts";
import { CURATED_MARKET_SKILLS } from "./skills-market-catalog.ts";

const execFileAsync = promisify(execFile);
const MARKET_CACHE_TTL_MS = 15 * 60_000;
const PREVIEW_CACHE_TTL_MS = 30 * 60_000;
const PROBE_CACHE_TTL_MS = 15 * 60_000;
const AUTO_UPDATE_INTERVAL_MS = 12 * 60 * 60_000;
const SKILLS_SH_API = "https://skills.sh/api/search";
const SKILLS_SH_LEADERBOARD_API = "https://skills.sh/api/skills";
const MAX_SPARSE_FILES = 200;
const SPARSE_CONCURRENCY = 6;

export type SkillMarketTab = "popular" | "trending" | "hot" | "official";

export const FEATURED_MARKET_SKILLS: readonly Omit<MarketSkillItem, "installedEntryId">[] = CURATED_MARKET_SKILLS;

interface ParsedSource {
  kind: "github" | "git" | "local_dir";
  repo: string | null;
  ref: string;
  subpath: string;
  url: string | null;
  localPath: string | null;
}

interface ProbeCacheEntry {
  key: string;
  dir: string;
  commit: string | null;
  ref: string;
  expiresAt: number;
}

function parseSkillSource(raw: string): ParsedSource {
  const input = raw.trim();
  // 1. Local path
  if (
    input.startsWith("/") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith("~") ||
    /^[A-Za-z]:\\/.test(input)
  ) {
    return { kind: "local_dir", repo: null, ref: "", subpath: "", url: null, localPath: expandHomePath(input) };
  }
  // 2. GitHub URL (https://github.com/owner/repo[/tree/ref/subpath])
  const ghUrl =
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?\/?$/i.exec(
      input,
    );
  if (ghUrl?.[1]) {
    const subpath = (ghUrl[3] ?? "").replace(/\/(?:SKILL|PROFILE|SUITE)\.md$/i, "").replace(/\/+$/, "");
    return {
      kind: "github",
      repo: ghUrl[1],
      ref: ghUrl[2] ?? "main",
      subpath,
      url: `https://github.com/${ghUrl[1]}.git`,
      localPath: null,
    };
  }
  // 3. Shorthand owner/repo[:subpath] or owner/repo@ref
  const shortGh = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:@([^:/\s]+))?(?:[:#/](.+))?$/.exec(input);
  if (shortGh?.[1] && !input.includes("://")) {
    return {
      kind: "github",
      repo: shortGh[1],
      ref: shortGh[2] ?? "main",
      subpath: (shortGh[3] ?? "").replace(/^\/+|\/+$/g, ""),
      url: `https://github.com/${shortGh[1]}.git`,
      localPath: null,
    };
  }
  // 4. Generic git URL (https, ssh, git@, file://)
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(input)) {
    return { kind: "git", repo: null, ref: "main", subpath: "", url: input, localPath: null };
  }
  // Fallback: treat as local path if it exists on disk
  return { kind: "local_dir", repo: null, ref: "", subpath: "", url: null, localPath: resolve(input) };
}

function findSkillDirs(root: string, maxDepth = 5): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length >= 100) return;
    if (existsSync(join(dir, "SKILL.md"))) {
      found.push(dir);
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      visit(join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return found.sort();
}

function findPackageDirs(
  root: string,
  kinds?: readonly PackageKind[],
  maxDepth = 5,
): Array<{ dir: string; kind: PackageKind }> {
  const allow = kinds?.length ? new Set<PackageKind>(kinds) : null;
  const found: Array<{ dir: string; kind: PackageKind }> = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length >= 120) return;
    if (existsSync(join(dir, "SUITE.md"))) {
      if (!allow || allow.has("suite")) found.push({ dir, kind: "suite" });
      // Do not descend into suite-bundled profiles/ or skills/ as standalone packages.
      return;
    }
    if (existsSync(join(dir, "PROFILE.md"))) {
      if (!allow || allow.has("profile")) found.push({ dir, kind: "profile" });
      // Do not descend into profile-bundled skills/.
      return;
    }
    if (existsSync(join(dir, "SKILL.md"))) {
      if (!allow || allow.has("skill")) found.push({ dir, kind: "skill" });
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      visit(join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return found.sort((a, b) => a.dir.localeCompare(b.dir));
}

export interface PackageCatalogLookup {
  getSkill(name: string): SkillPackage | null;
  getProfile(name: string, suiteName?: string | null): ProfilePackage | null;
  getSuite(name: string): SuitePackage | null;
  listProfiles?(): ProfilePackage[];
  listSkills?(): SkillPackage[];
}

function profilePackageToLibraryResource(pkg: ProfilePackage): LibraryProfile {
  return {
    kind: "profile",
    name: pkg.name,
    description: pkg.description,
    ...(pkg.category !== "delivery" ? { category: pkg.category } : {}),
    ...(pkg.whenToUse !== undefined ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters?.length ? { starters: pkg.starters } : {}),
    text: pkg.entryMarkdown,
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    bundledSkills: pkg.bundledSkills.map((s) => ({
      kind: "skill" as const,
      name: s.name,
      description: s.description,
      domain: s.domain,
      text: s.entryMarkdown,
      ...(Object.keys(s.references).length ? { references: s.references } : {}),
      version: s.version,
      digest: s.digest,
      source: "bundled" as const,
    })),
    bundledMcp: pkg.bundledMcp,
    optionalLibrarySkills: pkg.optionalLibrarySkills,
    optionalLibraryMcp: pkg.optionalLibraryMcp,
    access: pkg.access,
    ...(pkg.archetype !== undefined ? { archetype: pkg.archetype } : {}),
    ...(pkg.executor !== undefined ? { executor: pkg.executor } : {}),
    ...(pkg.model !== undefined ? { model: pkg.model } : {}),
    ...(pkg.effort !== undefined ? { effort: pkg.effort } : {}),
    ...(pkg.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: pkg.preferHeterogeneousFrom } : {}),
    ...(pkg.requiredHostTags?.length ? { requiredHostTags: pkg.requiredHostTags } : {}),
    nativeSubagentEligible: pkg.nativeSubagentEligible,
    version: pkg.version,
    digest: pkg.digest,
  };
}

function suitePackageToLibraryResource(pkg: SuitePackage): LibrarySuite {
  return {
    kind: "suite",
    name: pkg.name,
    description: pkg.description,
    category: pkg.category,
    ...(pkg.whenToUse !== undefined ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters?.length ? { starters: pkg.starters } : {}),
    text: pkg.entryMarkdown,
    orchestration: pkg.orchestration,
    profiles: pkg.profiles.map((p) => profilePackageToLibraryResource(p)),
    ...(pkg.requiresProfiles?.length ? { requiresProfiles: pkg.requiresProfiles } : {}),
    ...(pkg.requiresSkills?.length ? { requiresSkills: pkg.requiresSkills } : {}),
    sharedSkills: pkg.sharedSkills.map((s) => ({
      kind: "skill" as const,
      name: s.name,
      description: s.description,
      domain: s.domain,
      text: s.entryMarkdown,
      ...(Object.keys(s.references).length ? { references: s.references } : {}),
      version: s.version,
      digest: s.digest,
      source: "bundled" as const,
    })),
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    ...(Object.keys(pkg.templates).length ? { templates: pkg.templates } : {}),
    version: pkg.version,
    digest: pkg.digest,
  };
}

function collectSuiteReferencedProfileSlugs(pkg: SuitePackage): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (slug: string | undefined) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    out.push(slug);
  };
  add(pkg.orchestration.entryProfile);
  for (const slug of pkg.requiresProfiles ?? []) add(slug);
  for (const rule of pkg.orchestration.delegationRules) {
    add(rule.fromProfile);
    for (const target of rule.toProfiles) add(target);
  }
  for (const gate of pkg.orchestration.acceptanceGates) {
    add(gate.requiredProfile);
  }
  return out;
}

function skillDigest(skill: Pick<LibrarySkill, "text" | "references">): string {
  return computeTreeDigest({ "SKILL.md": skill.text, ...(skill.references ?? {}) });
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "skill"
  );
}

function sourceOwnerTag(parsed: ParsedSource): string {
  if (parsed.repo) {
    const owner = parsed.repo.split("/")[0] ?? "ext";
    return sanitizeSlug(owner).slice(0, 20);
  }
  if (parsed.localPath) {
    return sanitizeSlug(basename(parsed.localPath)).slice(0, 20);
  }
  if (parsed.url) {
    const m = /[:/]([^/:]+)\/[^/]+?(?:\.git)?$/i.exec(parsed.url);
    if (m?.[1]) return sanitizeSlug(m[1]).slice(0, 20);
  }
  return "ext";
}

function sameOriginSource(existing: LibraryOrigin | undefined, parsed: ParsedSource): boolean {
  if (!existing) return false;
  if (parsed.kind === "github" && existing.kind === "github") {
    return existing.repo.toLowerCase() === (parsed.repo ?? "").toLowerCase();
  }
  if (parsed.kind === "github" && existing.kind === "market" && existing.repo) {
    return existing.repo.toLowerCase() === (parsed.repo ?? "").toLowerCase();
  }
  if (parsed.kind === "git" && existing.kind === "git") {
    return existing.url === parsed.url;
  }
  if (parsed.kind === "local_dir" && existing.kind === "local_dir") {
    return resolve(existing.path) === resolve(parsed.localPath ?? "");
  }
  return false;
}

function inferSkillCategory(name: string, repo: string, description: string): string {
  const hay = `${name} ${repo} ${description}`.toLowerCase();
  if (/\b(react|next|vue|svelte|css|tailwind|frontend|ui|design|canvas|mobile|expo|swift|web-design)\b/.test(hay))
    return "frontend";
  if (/\b(pdf|docx|xlsx|pptx|word|excel|powerpoint|document|doc-|markdown|writing|coauthor)\b/.test(hay))
    return "documents";
  if (/\b(test|tdd|e2e|playwright|vitest|jest|property-based|qa|webapp-testing|verify)\b/.test(hay)) return "testing";
  if (/\b(security|audit|vuln|insecure|auth|crypto|pentest|trailofbits)\b/.test(hay)) return "security";
  if (/\b(plan|brainstorm|review|debug|workflow|git|pr|superpower|find-skills)\b/.test(hay)) return "workflow";
  return "dev";
}

export class SkillsSourceService {
  readonly #repo: CommandStore;
  readonly #now: () => number;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #skillStore: SkillStoreService | null;
  readonly #gitClones: GitCloneTracker | null;
  readonly #cloneRepo: GitCloneRunner | null;
  readonly #marketCache = new Map<string, { at: number; items: Omit<MarketSkillItem, "installedEntryId">[] }>();
  readonly #descCache = new Map<string, { at: number; description: string | null }>();
  readonly #previewCache = new Map<string, { at: number; preview: MarketSkillPreview }>();
  readonly #etagCache = new Map<string, { etag: string; data: unknown }>();
  readonly #probeCache = new Map<string, ProbeCacheEntry>();
  #lastUpdateReport: SkillUpdateReport | null = null;
  #updateTimer: ReturnType<typeof setInterval> | null = null;

  #putBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  constructor(
    repo: CommandStore,
    now: () => number = () => Date.now(),
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv),
    skillStore?: SkillStoreService | null,
    gitClones?: GitCloneTracker | null,
    cloneRepo?: GitCloneRunner | null,
  ) {
    this.#repo = repo;
    this.#now = now;
    this.#getEnv = typeof env === "function" ? env : () => env ?? process.env;
    this.#skillStore = skillStore ?? null;
    this.#gitClones = gitClones ?? null;
    this.#cloneRepo = cloneRepo ?? null;
  }

  get lastUpdateReport(): SkillUpdateReport | null {
    return this.#lastUpdateReport;
  }

  #scheduledUpdateInFlight = false;

  startUpdateScheduler(onMutated?: () => void): void {
    if (this.#updateTimer) return;
    this.#updateTimer = setInterval(() => {
      if (this.#scheduledUpdateInFlight) return;
      this.#scheduledUpdateInFlight = true;
      void this.#runScheduledUpdateCheck(onMutated)
        .catch(() => undefined)
        .finally(() => {
          this.#scheduledUpdateInFlight = false;
        });
    }, AUTO_UPDATE_INTERVAL_MS);
    this.#updateTimer.unref?.();
  }

  stop(): void {
    if (this.#updateTimer) {
      clearInterval(this.#updateTimer);
      this.#updateTimer = null;
    }
    this.#clearProbeCache();
  }

  async #runScheduledUpdateCheck(onMutated?: () => void): Promise<void> {
    const report = await this.checkUpdates();
    const settings = this.#repo.librarySettings();
    if (!settings.nativeSync.skillAutoUpdate) return;
    let updatedAny = false;
    for (const item of report.items) {
      if (item.hasUpdate && !item.locallyModified && !item.removedUpstream) {
        try {
          const res = await this.applyUpdate(item.entryId);
          if (res.updated) updatedAny = true;
        } catch {
          // ignore individual auto-update errors
        }
      }
    }
    if (updatedAny) onMutated?.();
  }

  #clearProbeCache(): void {
    for (const entry of this.#probeCache.values()) {
      rmSync(entry.dir, { recursive: true, force: true });
    }
    this.#probeCache.clear();
  }

  #pruneExpiredProbeCache(): void {
    const now = this.#now();
    for (const [k, entry] of this.#probeCache) {
      if (entry.expiresAt <= now || !existsSync(entry.dir)) {
        rmSync(entry.dir, { recursive: true, force: true });
        this.#probeCache.delete(k);
      }
    }
  }

  private cleanGitEnv(): NodeJS.ProcessEnv {
    const cleanEnv: NodeJS.ProcessEnv = { ...this.#getEnv(), GIT_TERMINAL_PROMPT: "0" };
    for (const k of Object.keys(cleanEnv)) {
      if (k.startsWith("GIT_") && k !== "GIT_TERMINAL_PROMPT") delete cleanEnv[k];
    }
    return cleanEnv;
  }

  async searchMarket(
    query = "",
    signal?: AbortSignal,
    options?: { tab?: SkillMarketTab | undefined; page?: number | undefined },
  ): Promise<MarketSkillItem[]> {
    const q = query.trim();
    const ql = q.toLowerCase();
    const tab: SkillMarketTab = options?.tab ?? "popular";
    const page = Math.max(0, Math.min(20, Math.floor(options?.page ?? 0)));
    const installedByName = new Map(
      this.#repo
        .library()
        .filter((e) => e.resource.kind === "skill")
        .map((e) => [sanitizeSlug(e.resource.name), e.id]),
    );
    const curatedByKey = new Map(
      FEATURED_MARKET_SKILLS.map((item) => [`${item.repo.toLowerCase()}:${sanitizeSlug(item.name)}`, item]),
    );
    const curatedByName = new Map(FEATURED_MARKET_SKILLS.map((item) => [sanitizeSlug(item.name), item]));

    const out: Omit<MarketSkillItem, "installedEntryId">[] = [];
    const seen = new Set<string>();
    const pushDedup = (item: Omit<MarketSkillItem, "installedEntryId">) => {
      const slug = sanitizeSlug(item.name);
      const k = `${item.repo.toLowerCase()}:${slug}`;
      if (seen.has(k)) return;
      seen.add(k);
      const curated = curatedByKey.get(k) ?? (item.official ? curatedByName.get(slug) : undefined);
      const cachedDesc = this.#descCache.get(k);
      const hasGenericDesc = !item.description || item.description === `${item.repo}/${item.name}`;
      const resolvedDesc =
        hasGenericDesc && curated?.description
          ? curated.description
          : hasGenericDesc && cachedDesc && this.#now() - cachedDesc.at < PREVIEW_CACHE_TTL_MS && cachedDesc.description
            ? cachedDesc.description
            : item.description;
      const category = item.category ?? curated?.category ?? inferSkillCategory(item.name, item.repo, resolvedDesc);
      out.push({
        ...item,
        description: resolvedDesc,
        category,
        ...(!item.subpath && curated?.subpath && curated.repo.toLowerCase() === item.repo.toLowerCase()
          ? { subpath: curated.subpath }
          : {}),
      });
    };

    if (q.length >= 2) {
      // Live Algolia search across the full skills.sh directory
      const remote = await this.#fetchSkillsShSearch(q, signal);
      for (const item of remote) {
        if (tab === "official" && !item.official) continue;
        pushDedup(item);
      }
      // Supplement with matching featured items if offline or sparse results
      if (out.length < 8) {
        for (const item of FEATURED_MARKET_SKILLS) {
          if (
            item.name.toLowerCase().includes(ql) ||
            item.description.toLowerCase().includes(ql) ||
            item.repo.toLowerCase().includes(ql)
          ) {
            pushDedup({ ...item, official: true });
          }
        }
      }
    } else {
      // Live skills.sh leaderboard browsing (All-Time / Trending / Hot / Official)
      const remote = await this.#fetchSkillsShLeaderboard(tab, page, signal);
      for (const item of remote) {
        if (
          ql &&
          !item.name.toLowerCase().includes(ql) &&
          !item.description.toLowerCase().includes(ql) &&
          !item.repo.toLowerCase().includes(ql)
        ) {
          continue;
        }
        pushDedup(item);
      }
      // Offline / network-failure fallback only
      if (out.length === 0 && page === 0) {
        for (const item of FEATURED_MARKET_SKILLS) {
          if (
            !ql ||
            item.name.toLowerCase().includes(ql) ||
            item.description.toLowerCase().includes(ql) ||
            item.repo.toLowerCase().includes(ql)
          ) {
            pushDedup({ ...item, official: true });
          }
        }
      }
    }

    // Enrich descriptions in the background. The leaderboard response should not wait on GitHub.
    if (!process.env.VITEST) {
      void this.#enrichMissingSkillDescriptions(out).catch(() => undefined);
    }

    return out.map((item) => ({
      ...item,
      installedEntryId: installedByName.get(sanitizeSlug(item.name)) ?? null,
    }));
  }

  async #enrichMissingSkillDescriptions(
    items: Omit<MarketSkillItem, "installedEntryId">[],
    signal?: AbortSignal,
  ): Promise<void> {
    const missing = items
      .filter((it) => {
        if (!it.description || it.description === `${it.repo}/${it.name}`) {
          const k = `${it.repo.toLowerCase()}:${sanitizeSlug(it.name)}`;
          const cached = this.#descCache.get(k);
          return !cached || this.#now() - cached.at >= PREVIEW_CACHE_TTL_MS;
        }
        return false;
      })
      .slice(0, 12);
    if (missing.length === 0) return;

    const budget = AbortSignal.timeout(4_000);
    const combined = signal ? AbortSignal.any([signal, budget]) : budget;

    const work = Promise.allSettled(
      missing.map(async (item) => {
        if (combined.aborted) return;
        const slug = sanitizeSlug(item.name);
        const k = `${item.repo.toLowerCase()}:${slug}`;
        const sid = item.skillId || item.name;
        const candidates = [
          ...(item.subpath ? [`${item.subpath}/SKILL.md`] : []),
          `skills/${sid}/SKILL.md`,
          `skills/${slug}/SKILL.md`,
          `${sid}/SKILL.md`,
          "SKILL.md",
        ];
        const unique = [...new Set(candidates)];
        for (const path of unique) {
          if (combined.aborted) return;
          const raw = await this.#fetchGitHubRawText(item.repo, item.ref || "main", path, combined);
          if (!raw) continue;
          const { data, body } = parseFrontmatter(raw);
          const desc =
            (typeof data.description === "string" && data.description.trim()) ||
            body
              .split("\n")
              .map((l) => l.trim())
              .find((l) => l && !l.startsWith("#") && !l.startsWith("```"))
              ?.slice(0, 200) ||
            null;
          if (desc) {
            this.#putBounded(this.#descCache, k, { at: this.#now(), description: desc }, 512);
            item.description = desc;
            item.category = inferSkillCategory(item.name, item.repo, desc);
            return;
          }
        }
        this.#putBounded(this.#descCache, k, { at: this.#now(), description: null }, 512);
      }),
    );
    await Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, 600))]);
  }

  #parseSkillsShRaw(raw: Record<string, unknown>): Omit<MarketSkillItem, "installedEntryId"> | null {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const skillId = typeof raw.skillId === "string" ? raw.skillId.trim() : "";
    const repo =
      typeof raw.source === "string" ? raw.source.trim() : typeof raw.repo === "string" ? raw.repo.trim() : "";
    if (!name || !repo) return null;
    const weekly = Array.isArray(raw.weeklyInstalls)
      ? raw.weeklyInstalls.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0)
      : undefined;
    return {
      id: `skills_sh:${repo}:${skillId || name}`,
      name,
      ...(skillId ? { skillId } : {}),
      description:
        typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : `${repo}/${name}`,
      source: "skills_sh",
      repo,
      ref: "main",
      ...(typeof raw.subpath === "string" && raw.subpath ? { subpath: raw.subpath } : {}),
      installs:
        typeof raw.installs === "number" && Number.isFinite(raw.installs)
          ? Math.max(0, Math.round(raw.installs))
          : null,
      ...(weekly && weekly.length > 0 ? { weeklyInstalls: weekly } : {}),
      ...(typeof raw.change === "number" && Number.isFinite(raw.change) ? { change: Math.round(raw.change) } : {}),
      ...(raw.isOfficial === true ? { official: true } : {}),
      homepage: `https://skills.sh/${repo}/${encodeURIComponent(skillId || name)}`,
    };
  }

  async #fetchSkillsShLeaderboard(
    tab: SkillMarketTab,
    page: number,
    signal?: AbortSignal,
  ): Promise<Omit<MarketSkillItem, "installedEntryId">[]> {
    const apiView = tab === "official" ? "all-time" : tab === "popular" ? "all-time" : tab;
    const key = `lb:${tab}:${page}`;
    const hit = this.#marketCache.get(key);
    if (hit && this.#now() - hit.at < MARKET_CACHE_TTL_MS) return hit.items;
    try {
      const url = `${SKILLS_SH_LEADERBOARD_API}/${apiView}/${page}`;
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: combined });
      if (!res.ok) return [];
      const data = (await res.json()) as { skills?: Array<Record<string, unknown>> };
      const items: Omit<MarketSkillItem, "installedEntryId">[] = [];
      for (const raw of data.skills ?? []) {
        const parsed = this.#parseSkillsShRaw(raw);
        if (!parsed) continue;
        if (tab === "official" && !parsed.official) continue;
        items.push(parsed);
        if (items.length >= 60) break;
      }
      this.#putBounded(this.#marketCache, key, { at: this.#now(), items }, 64);
      return items;
    } catch {
      return [];
    }
  }

  async #fetchSkillsShSearch(
    query: string,
    signal?: AbortSignal,
  ): Promise<Omit<MarketSkillItem, "installedEntryId">[]> {
    const key = `q:${query.toLowerCase()}`;
    const hit = this.#marketCache.get(key);
    if (hit && this.#now() - hit.at < MARKET_CACHE_TTL_MS) return hit.items;
    try {
      const url = `${SKILLS_SH_API}?q=${encodeURIComponent(query)}&limit=36`;
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: combined });
      if (!res.ok) return [];
      const data = (await res.json()) as { skills?: Array<Record<string, unknown>> };
      const items: Omit<MarketSkillItem, "installedEntryId">[] = [];
      for (const raw of data.skills ?? []) {
        const parsed = this.#parseSkillsShRaw(raw);
        if (parsed) items.push(parsed);
      }
      this.#putBounded(this.#marketCache, key, { at: this.#now(), items }, 64);
      return items;
    } catch {
      return [];
    }
  }

  /**
   * Resolves a single skill's exact directory subpath inside a GitHub repository (for skills.sh monorepos).
   * Matches directory basename first, then suffix/frontmatter `name:` match so installing one skill never pulls siblings.
   */
  async #resolveGitHubSkillSubpath(
    repo: string,
    ref: string,
    skillName: string,
    signal?: AbortSignal,
  ): Promise<{ subpath: string | null; ref: string; commit: string | null; treePaths: string[] }> {
    let resolvedRef = ref || "main";
    let commit = await this.#fetchGitHubHeadCommit(repo, resolvedRef, signal);
    if (!commit && resolvedRef === "main") {
      const masterCommit = await this.#fetchGitHubHeadCommit(repo, "master", signal);
      if (masterCommit) {
        resolvedRef = "master";
        commit = masterCommit;
      }
    }
    const treePaths = await this.#fetchGitHubTreePaths(repo, commit ?? resolvedRef, signal);
    if (treePaths.length === 0) return { subpath: null, ref: resolvedRef, commit, treePaths: [] };

    const skillFiles = treePaths.filter((p) => {
      if (p !== "SKILL.md" && !p.endsWith("/SKILL.md")) return false;
      const segs = p.split("/");
      return !segs.some((s) => s.startsWith(".") || s === "node_modules");
    });
    if (skillFiles.length === 0) return { subpath: null, ref: resolvedRef, commit, treePaths };
    const only = skillFiles[0];
    if (skillFiles.length === 1 && only) {
      return {
        subpath: only === "SKILL.md" ? "" : only.slice(0, -"/SKILL.md".length),
        ref: resolvedRef,
        commit,
        treePaths,
      };
    }

    const wantedSlug = sanitizeSlug(skillName);
    const toSubpath = (md: string) => (md === "SKILL.md" ? "" : md.slice(0, -"/SKILL.md".length));

    // 1. Exact folder basename match
    const exact = skillFiles.find((md) => {
      const sub = toSubpath(md);
      const base = basename(sub || repo);
      return base === skillName || sanitizeSlug(base) === wantedSlug;
    });
    if (exact) return { subpath: toSubpath(exact), ref: resolvedRef, commit, treePaths };

    // 2. Suffix match (e.g. `vercel-react-best-practices` -> `skills/react-best-practices`)
    const suffixCandidates = skillFiles.filter((md) => {
      const sub = toSubpath(md);
      const baseSlug = sanitizeSlug(basename(sub || repo));
      return baseSlug.length >= 4 && (wantedSlug.endsWith(`-${baseSlug}`) || baseSlug.endsWith(`-${wantedSlug}`));
    });
    const toInspect = [...suffixCandidates, ...skillFiles.filter((f) => !suffixCandidates.includes(f))].slice(0, 14);
    for (const md of toInspect) {
      const raw = await this.#fetchGitHubRawText(repo, commit ?? resolvedRef, md, signal);
      if (!raw) continue;
      const { data } = parseFrontmatter(raw);
      const fmName = typeof data.name === "string" ? data.name.trim() : "";
      if (fmName && (fmName === skillName || sanitizeSlug(fmName) === wantedSlug)) {
        return { subpath: toSubpath(md), ref: resolvedRef, commit, treePaths };
      }
    }
    if (suffixCandidates[0]) {
      return { subpath: toSubpath(suffixCandidates[0]), ref: resolvedRef, commit, treePaths };
    }
    return { subpath: null, ref: resolvedRef, commit, treePaths };
  }

  async #fetchGitHubRawText(repo: string, ref: string, filePath: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const encodedPath = filePath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${encodedPath}`;
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetch(rawUrl, { signal: combined });
      return res.ok ? await res.text() : null;
    } catch {
      return null;
    }
  }

  /** Fetches SKILL.md & file list for a Market skill before installing (cached 30 min). */
  async previewMarketSkill(
    options: { repo: string; name: string; ref?: string | undefined; subpath?: string | undefined },
    signal?: AbortSignal,
  ): Promise<MarketSkillPreview> {
    const repo = options.repo.trim();
    const name = options.name.trim();
    const ref = options.ref?.trim() || "main";
    const explicitSub = options.subpath?.replace(/^\/+|\/+$/g, "") ?? "";
    const cacheKey = `${repo.toLowerCase()}@${ref}:${explicitSub || name.toLowerCase()}`;
    const hit = this.#previewCache.get(cacheKey);
    if (hit && this.#now() - hit.at < PREVIEW_CACHE_TTL_MS) return hit.preview;

    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw new Error(`Preview requires a GitHub repository (owner/repo), got: ${repo}`);
    }

    let resolvedRef = ref;
    let commit: string | null = null;
    let subpath: string | null = explicitSub || null;
    let treePaths: string[] = [];

    if (!subpath) {
      const resolved = await this.#resolveGitHubSkillSubpath(repo, ref, name, signal);
      resolvedRef = resolved.ref;
      commit = resolved.commit;
      subpath = resolved.subpath;
      treePaths = resolved.treePaths;
    } else {
      commit = await this.#fetchGitHubHeadCommit(repo, resolvedRef, signal);
      if (!commit && resolvedRef === "main") {
        const master = await this.#fetchGitHubHeadCommit(repo, "master", signal);
        if (master) {
          resolvedRef = "master";
          commit = master;
        }
      }
      treePaths = await this.#fetchGitHubTreePaths(repo, commit ?? resolvedRef, signal);
    }

    const mdPath = subpath ? `${subpath}/SKILL.md` : "SKILL.md";
    const markdown = await this.#fetchGitHubRawText(repo, commit ?? resolvedRef, mdPath, signal);
    if (!markdown) {
      throw new Error(`Could not locate SKILL.md for ${name} in ${repo}`);
    }

    const { data, body } = parseFrontmatter(markdown);
    const description =
      (typeof data.description === "string" && data.description.trim()) ||
      body
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"))
        ?.slice(0, 240) ||
      `${repo}/${name}`;

    const prefix = subpath ? `${subpath}/` : "";
    const files = treePaths
      .filter((p) => (prefix ? p.startsWith(prefix) : !p.includes("/") || p === "SKILL.md"))
      .map((p) => (prefix ? p.slice(prefix.length) : p))
      .filter((p) => !p.split("/").some((s) => shouldIgnoreSkillInstallEntry(s)))
      .slice(0, 60);

    const finalFiles = files.length > 0 ? files : ["SKILL.md"];
    const estimatedTokens = Math.max(1, Math.ceil(markdown.length / 4));
    const hasCode = finalFiles.some((f) => f === "code.js" || f.endsWith("/code.js"));
    const hasScripts = finalFiles.some((f) => /(^scripts\/|\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|ps1)$)/i.test(f));

    const preview: MarketSkillPreview = {
      name: (typeof data.name === "string" && data.name.trim()) || name,
      description,
      repo,
      ref: resolvedRef,
      subpath,
      markdown,
      files: finalFiles,
      estimatedTokens,
      hasScripts,
      hasCode,
      homepage: subpath ? `https://github.com/${repo}/tree/${resolvedRef}/${subpath}` : `https://github.com/${repo}`,
    };
    this.#putBounded(this.#previewCache, cacheKey, { at: this.#now(), preview }, 64);
    return preview;
  }

  /**
   * Sparse GitHub subfolder download via Git Trees API + raw.githubusercontent.com.
   * Avoids cloning huge monorepos when installing a single skill folder; falls back to git clone on miss/rate-limit.
   */
  async #tryFetchGitHubSparse(
    repo: string,
    ref: string,
    subpath: string,
  ): Promise<{ dir: string; commit: string | null; ref: string } | null> {
    if (!subpath) return null;
    try {
      const cleanSub = subpath.replace(/^\/+|\/+$/g, "");
      let resolvedRef = ref || "main";
      let commit = await this.#fetchGitHubHeadCommit(repo, resolvedRef);
      if (!commit && resolvedRef === "main") {
        const masterCommit = await this.#fetchGitHubHeadCommit(repo, "master");
        if (masterCommit) {
          resolvedRef = "master";
          commit = masterCommit;
        }
      }
      if (!commit) return null;
      const treePaths = await this.#fetchGitHubTreePaths(repo, commit);
      if (treePaths.length === 0) return null;
      const prefix = `${cleanSub}/`;
      const matching = treePaths.filter((p) => p.startsWith(prefix) || p === cleanSub);
      if (matching.length === 0 || matching.length > MAX_SPARSE_FILES) return null;

      const filtered = matching.filter((p) => {
        const segs = p.split("/");
        return !segs.some((s) => shouldIgnoreSkillInstallEntry(s));
      });
      if (!filtered.some((p) => p === "SKILL.md" || p.endsWith("/SKILL.md"))) return null;

      const dir = mkdtempSync(join(tmpdir(), "ramulus-skill-sparse-"));
      try {
        // Bounded concurrent downloads
        let idx = 0;
        const worker = async () => {
          while (idx < filtered.length) {
            const p = filtered[idx++];
            if (!p) continue;
            const rawUrl = `https://raw.githubusercontent.com/${repo}/${commit}/${p
              .split("/")
              .map(encodeURIComponent)
              .join("/")}`;
            const res = await fetch(rawUrl, { signal: AbortSignal.timeout(15_000) });
            if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${p}`);
            const buf = Buffer.from(await res.arrayBuffer());
            const dest = join(dir, p);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, buf);
          }
        };
        await Promise.all(Array.from({ length: Math.min(SPARSE_CONCURRENCY, filtered.length) }, () => worker()));
        return { dir, commit, ref: resolvedRef };
      } catch {
        rmSync(dir, { recursive: true, force: true });
        return null;
      }
    } catch {
      return null;
    }
  }

  private async cloneToTemp(
    url: string,
    ref?: string,
    options?: {
      operationId?: string | undefined;
      scope?: "library_skill" | "library_package" | undefined;
      label?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<{ dir: string; commit: string | null }> {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-skill-clone-"));
    const cleanEnv = this.cleanGitEnv();
    const hardenedFlags = ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false"];
    const opId = options?.operationId;
    const handle =
      opId && this.#gitClones
        ? this.#gitClones.begin({
            operationId: opId,
            scope: options?.scope ?? "library_skill",
            label: options?.label ?? url,
            targetPath: null,
            externalSignal: options?.signal,
          })
        : null;
    try {
      if (!this.#cloneRepo) {
        throw new Error("Git clone runner is not configured for SkillsSourceService");
      }
      await this.#cloneRepo({
        url,
        targetPath: dir,
        branch: ref || undefined,
        depth: 1,
        gitPrefixArgs: hardenedFlags,
        env: this.#getEnv(),
        signal: handle?.signal ?? options?.signal,
        stallTimeoutMs: 120_000,
        maxTotalTimeoutMs: 5 * 60_000,
        cleanTargetOnFailure: true,
        fallbackToDefaultBranchOnMissingRef: Boolean(ref),
        onProgress: handle ? (p) => handle.fromParsed(p) : undefined,
      });
      handle?.update({ phase: "registering", percent: 98, detail: null });
      const rev = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], {
        windowsHide: true,
        env: cleanEnv,
        timeout: 10_000,
      }).catch(() => ({ stdout: "" }));
      handle?.complete();
      return { dir, commit: rev.stdout.trim() || null };
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      const cancelled =
        (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "git_clone_cancelled") ||
        Boolean(handle?.signal.aborted || options?.signal?.aborted);
      handle?.fail(err instanceof Error ? err.message : String(err), cancelled);
      throw err;
    }
  }

  async #fetchSourceToCachedDir(
    parsed: ParsedSource,
    options: {
      skipCache?: boolean;
      operationId?: string | undefined;
      scope?: "library_skill" | "library_package" | undefined;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<{ baseRoot: string; commit: string | null; ref: string; cached: boolean }> {
    if (parsed.kind === "local_dir") {
      if (!parsed.localPath || !existsSync(parsed.localPath) || !statSync(parsed.localPath).isDirectory()) {
        throw new Error(`Local directory not found: ${parsed.localPath ?? ""}`);
      }
      return { baseRoot: parsed.localPath, commit: null, ref: "", cached: false };
    }

    this.#pruneExpiredProbeCache();
    const cacheKey = `${parsed.kind}:${parsed.repo ?? parsed.url}@${parsed.ref}:${parsed.subpath}`;
    if (!options.skipCache) {
      const hit = this.#probeCache.get(cacheKey);
      if (hit && hit.expiresAt > this.#now() && existsSync(hit.dir)) {
        if (options.operationId && this.#gitClones) {
          const cachedHandle = this.#gitClones.begin({
            operationId: options.operationId,
            scope: options.scope ?? "library_skill",
            label: parsed.repo ?? parsed.url ?? cacheKey,
          });
          cachedHandle.complete();
        }
        return { baseRoot: hit.dir, commit: hit.commit, ref: hit.ref, cached: true };
      }
    }

    let dir: string;
    let commit: string | null = null;
    let resolvedRef = parsed.ref || "main";

    if (parsed.kind === "github" && parsed.repo && parsed.subpath) {
      const sparseHandle =
        options.operationId && this.#gitClones
          ? this.#gitClones.begin({
              operationId: options.operationId,
              scope: options.scope ?? "library_skill",
              label: parsed.repo,
              externalSignal: options.signal,
            })
          : null;
      sparseHandle?.update({ phase: "connecting", percent: 15, detail: `GitHub ${parsed.repo}/${parsed.subpath}` });
      const sparse = await this.#tryFetchGitHubSparse(parsed.repo, resolvedRef, parsed.subpath);
      if (sparse) {
        dir = sparse.dir;
        commit = sparse.commit;
        resolvedRef = sparse.ref;
        sparseHandle?.complete();
      } else {
        sparseHandle?.dispose();
        if (!parsed.url) throw new Error("Skill source URL is missing");
        const cloned = await this.cloneToTemp(parsed.url, parsed.ref, {
          operationId: options.operationId,
          scope: options.scope,
          label: parsed.repo ?? parsed.url,
          signal: options.signal,
        });
        dir = cloned.dir;
        commit = cloned.commit;
      }
    } else {
      if (!parsed.url) throw new Error("Skill source URL is missing");
      const cloned = await this.cloneToTemp(parsed.url, parsed.ref, {
        operationId: options.operationId,
        scope: options.scope,
        label: parsed.repo ?? parsed.url,
        signal: options.signal,
      });
      dir = cloned.dir;
      commit = cloned.commit;
    }

    // Store in 15-minute probe cache (evicting previous entry for same key)
    const prev = this.#probeCache.get(cacheKey);
    if (prev && prev.dir !== dir) rmSync(prev.dir, { recursive: true, force: true });
    this.#probeCache.set(cacheKey, {
      key: cacheKey,
      dir,
      commit,
      ref: resolvedRef,
      expiresAt: this.#now() + PROBE_CACHE_TTL_MS,
    });
    return { baseRoot: dir, commit, ref: resolvedRef, cached: true };
  }

  async probeSource(
    rawSource: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<SkillSourceProbeResult> {
    const parsed = parseSkillSource(rawSource);
    const fetched = await this.#fetchSourceToCachedDir(parsed, {
      operationId: options.operationId,
      scope: "library_skill",
      signal: options.signal,
    });
    const scanRoot =
      parsed.kind !== "local_dir" && parsed.subpath ? join(fetched.baseRoot, parsed.subpath) : fetched.baseRoot;
    if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
      throw new Error(`Subdirectory not found in repository: ${parsed.subpath}`);
    }

    const installedSkills = this.#repo.library().filter((e) => e.resource.kind === "skill");
    const installedByName = new Map(installedSkills.map((e) => [e.resource.name, e]));
    const ownerTag = sourceOwnerTag(parsed);

    const skillDirs = findSkillDirs(scanRoot);
    const candidates: SkillCandidate[] = [];
    for (const dir of skillDirs) {
      const rel =
        parsed.kind !== "local_dir"
          ? relative(fetched.baseRoot, dir).split(sep).join("/")
          : relative(scanRoot, dir).split(sep).join("/");
      const validation = validatePackageDirectory(dir);
      const { pkg, issues } = loadSkillDirectory(dir, "library");
      const files = walkSkillDirFiles(dir);
      const hasCode = files.some((f) => f.path === "code.js");
      const name = pkg?.name ?? validation.name ?? sanitizeSlug(basename(dir));
      const existing = installedByName.get(name);
      let conflictRenamedTo: string | null = null;
      if (existing && !sameOriginSource(existing.origin, parsed)) {
        const alt = sanitizeSlug(`${name}-${ownerTag}`);
        conflictRenamedTo = installedByName.has(alt) ? null : alt;
      }

      candidates.push({
        name,
        description: pkg?.description ?? name,
        subpath: rel,
        version: pkg?.version ?? "1.0.0",
        digest: pkg?.digest ?? validation.digest ?? "",
        referenceCount: Object.keys(pkg?.references ?? {}).length,
        fileCount: files.length,
        hasCode,
        conflictRenamedTo,
        entryTokens: validation.stats.entryTokens,
        alreadyInstalledEntryId: existing?.id ?? null,
        issues: issues.map((i) => ({ severity: i.severity, code: i.code, message: i.message })),
      });
    }

    return {
      sourceKind: parsed.kind,
      label: parsed.repo ?? parsed.url ?? parsed.localPath ?? rawSource,
      repo: parsed.repo,
      ref: fetched.ref || parsed.ref || null,
      commit: fetched.commit,
      candidates,
    };
  }

  async installFromSource(options: {
    reviewed?: { commit: string; name: string; subpath: string; authorize: () => void };
    source: string;
    subpaths?: readonly string[];
    /** Optional single skill name/slug to isolate when installing one skill from a multi-skill repo (e.g. skills.sh). */
    skillName?: string;
    targets?: readonly LibraryTarget[];
    replaceExisting?: boolean;
    /** For local_dir installs: symlink the skill store directly to the local directory. */
    linkLocal?: boolean;
    /** Skip the 15-minute probe cache (used when explicitly updating from upstream). */
    skipCache?: boolean;
    /** Allow cross-source same-name coexistence by auto-disambiguating to `<name>-<owner>`. */
    coexistOnConflict?: boolean;
    operationId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ installed: Array<{ entryId: string; name: string }>; skipped: string[] }> {
    const parsed = parseSkillSource(options.source);
    const now = this.#now();

    // When installing one named skill from a GitHub repo without an explicit subpath, resolve its exact folder first
    // so sparse download fetches only that skill instead of cloning and installing the entire monorepo.
    let resolvedSubpaths = options.subpaths;
    if (
      parsed.kind === "github" &&
      parsed.repo &&
      !parsed.subpath &&
      !resolvedSubpaths?.length &&
      options.skillName?.trim()
    ) {
      const located = await this.#resolveGitHubSkillSubpath(parsed.repo, parsed.ref, options.skillName.trim());
      if (located.subpath !== null) {
        parsed.subpath = located.subpath;
        parsed.ref = located.ref;
        if (located.subpath) resolvedSubpaths = [located.subpath];
      }
    }

    const fetched = await this.#fetchSourceToCachedDir(parsed, {
      ...(options.skipCache ? { skipCache: true } : {}),
      operationId: options.operationId,
      scope: "library_skill",
      signal: options.signal,
    });
    const baseRoot = fetched.baseRoot;
    const commit = fetched.commit;
    if (options.reviewed) {
      if (commit !== options.reviewed.commit || options.replaceExisting || options.linkLocal)
        throw new Error("Skill preview changed");
      options.reviewed.authorize();
    }
    const resolvedRef = fetched.ref || parsed.ref || "main";

    const scanRoot = parsed.kind !== "local_dir" && parsed.subpath ? join(baseRoot, parsed.subpath) : baseRoot;
    if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
      throw new Error(`Subdirectory not found: ${parsed.subpath || options.source}`);
    }
    const allDirs = findSkillDirs(scanRoot);
    const filterSet = resolvedSubpaths?.length ? new Set(resolvedSubpaths) : null;
    const wantedSkillSlug = options.skillName?.trim() ? sanitizeSlug(options.skillName.trim()) : null;

    const installed: Array<{ entryId: string; name: string }> = [];
    const skipped: string[] = [];
    const ownerTag = sourceOwnerTag(parsed);

    for (const dir of allDirs) {
      const rel = relative(baseRoot, dir).split(sep).join("/");
      const relFromScan = relative(scanRoot, dir).split(sep).join("/");
      if (options.reviewed && rel !== options.reviewed.subpath) continue;
      if (filterSet && !filterSet.has(rel) && !filterSet.has(relFromScan)) {
        continue;
      }

      const loaded = loadSkillDirectory(dir, "library");
      const meta = extractSkillMetadataFromDir(dir, {
        name: loaded.pkg?.name ?? sanitizeSlug(basename(dir)),
        ...(loaded.pkg?.description !== undefined ? { description: loaded.pkg.description } : {}),
        ...(loaded.pkg?.version !== undefined ? { version: loaded.pkg.version } : {}),
        ...(parsed.kind === "local_dir" && options.linkLocal ? { linkedDir: dir } : {}),
      });

      const baseName = loaded.pkg?.name ?? meta.name;
      if (
        wantedSkillSlug &&
        !filterSet &&
        allDirs.length > 1 &&
        sanitizeSlug(baseName) !== wantedSkillSlug &&
        sanitizeSlug(basename(dir)) !== wantedSkillSlug
      ) {
        continue;
      }
      if (options.reviewed && baseName !== options.reviewed.name) throw new Error("Skill preview changed");
      let targetName = baseName;
      let rewriteName: string | undefined;

      const existingSameName = this.#repo
        .library()
        .find((e) => e.resource.kind === "skill" && e.resource.name === baseName);

      if (existingSameName && !options.replaceExisting) {
        const differentSource = !sameOriginSource(existingSameName.origin, parsed);
        if (differentSource && options.coexistOnConflict !== false) {
          const disambiguated = sanitizeSlug(`${baseName}-${ownerTag}`);
          const disambigExists = this.#repo
            .library()
            .some((e) => e.resource.kind === "skill" && e.resource.name === disambiguated);
          if (!disambigExists) {
            targetName = disambiguated;
            rewriteName = disambiguated;
          } else {
            skipped.push(baseName);
            continue;
          }
        } else {
          skipped.push(baseName);
          continue;
        }
      }

      // Materialize full directory into SkillStore (preserving scripts/, assets/, code.js, binaries!)
      let hasCode = meta.hasCode;
      let assetFiles = meta.assetFiles;
      let fetchedDigest = loaded.pkg
        ? skillDigest({ text: loaded.pkg.entryMarkdown, references: loaded.pkg.references })
        : skillDigest(meta);

      if (this.#skillStore) {
        const stored = this.#skillStore.installDirectory(targetName, dir, {
          link: parsed.kind === "local_dir" && Boolean(options.linkLocal),
          ...(rewriteName ? { rewriteName } : {}),
        });
        hasCode = stored.hasCode || undefined;
        assetFiles = stored.assetFiles.length ? stored.assetFiles : undefined;
        fetchedDigest = stored.dirDigest;
      }

      const origin: LibraryOrigin =
        parsed.kind === "github" && parsed.repo
          ? {
              kind: "github",
              repo: parsed.repo,
              ref: resolvedRef,
              ...(rel ? { subpath: rel } : {}),
              ...(commit ? { commit } : {}),
              fetchedDigest,
              fetchedAt: now,
            }
          : parsed.kind === "git" && parsed.url
            ? {
                kind: "git",
                url: parsed.url,
                ...(resolvedRef ? { ref: resolvedRef } : {}),
                ...(rel ? { subpath: rel } : {}),
                ...(commit ? { commit } : {}),
                fetchedDigest,
                fetchedAt: now,
              }
            : {
                kind: "local_dir",
                path: dir,
                fetchedDigest,
                fetchedAt: now,
              };

      const group = parsed.repo ?? (parsed.kind === "local_dir" ? basename(baseRoot) : undefined);
      const resource: LibrarySkill = {
        kind: "skill",
        name: targetName,
        description: loaded.pkg?.description ?? meta.description,
        text: loaded.pkg?.entryMarkdown ?? meta.text,
        ...(loaded.pkg && Object.keys(loaded.pkg.references).length
          ? { references: loaded.pkg.references }
          : meta.references
            ? { references: meta.references }
            : {}),
        version: loaded.pkg?.version ?? meta.version,
        digest: loaded.pkg?.digest ?? meta.digest,
        source: "library",
        ...(meta.disableModelInvocation ? { disableModelInvocation: true } : {}),
        ...(meta.userInvocable === false ? { userInvocable: false } : {}),
        ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
        ...(parsed.kind === "local_dir" && options.linkLocal ? { linkedDir: dir } : {}),
        ...(hasCode ? { hasCode: true } : {}),
        ...(assetFiles?.length ? { assetFiles } : {}),
      };

      const existing = this.#repo.library().find((e) => e.resource.kind === "skill" && e.resource.name === targetName);

      if (existing) {
        this.#repo.write(() => {
          const { group: prevGroup, removedUpstream: _cleared, ...base } = existing;
          const nextGroup = group ?? prevGroup;
          this.#repo.saveLibraryEntry({
            ...base,
            resource,
            origin,
            ...(nextGroup ? { group: nextGroup } : {}),
            revision: existing.revision + 1,
            updatedAt: this.#now(),
          });
        });
        installed.push({ entryId: existing.id, name: targetName });
      } else {
        const entryId = newId("lib");
        const ts = this.#now();
        this.#repo.write(() => {
          this.#repo.saveLibraryEntry({
            id: entryId,
            resource,
            revision: 1,
            createdAt: ts,
            updatedAt: ts,
            origin,
            ...(group ? { group } : {}),
            targets: options.targets?.length ? [...options.targets] : [],
          });
        });
        installed.push({ entryId, name: targetName });
      }
    }

    return { installed, skipped };
  }

  #currentDigestForEntry(entry: LibraryEntry & { resource: LibrarySkill }): string {
    if (this.#skillStore && this.#skillStore.exists(entry.resource.name)) {
      const originDigest = entry.origin && "fetchedDigest" in entry.origin ? entry.origin.fetchedDigest : undefined;
      if (originDigest?.startsWith("sha256:")) {
        // Compute dir digest when full dir is stored; fallback to skillDigest if legacy digest matches
        const treeDig = skillDigest(entry.resource);
        if (treeDig === originDigest) return treeDig;
        return computeSkillDirDigest(this.#skillStore.skillDirPath(entry.resource.name));
      }
    }
    return skillDigest(entry.resource);
  }

  /** Checks GitHub, generic Git, and local-dir skills for upstream updates and persists `removedUpstream`. */
  async checkUpdates(signal?: AbortSignal): Promise<SkillUpdateReport> {
    const now = this.#now();
    const ghEntries = this.#repo
      .library()
      .filter(
        (e): e is LibraryEntry & { resource: LibrarySkill } =>
          e.resource.kind === "skill" &&
          Boolean((e.origin?.kind === "github" && e.origin.repo) || (e.origin?.kind === "market" && e.origin.repo)),
      );

    const byRepoRef = new Map<string, Array<LibraryEntry & { resource: LibrarySkill }>>();
    for (const e of ghEntries) {
      const origin = e.origin;
      const repo = origin?.kind === "github" ? origin.repo : (origin as { repo?: string } | undefined)?.repo;
      if (!repo) continue;
      const ref = (origin as { ref?: string } | undefined)?.ref ?? "main";
      const k = `${repo}@${ref}`;
      const list = byRepoRef.get(k);
      if (list) list.push(e);
      else byRepoRef.set(k, [e]);
    }

    const items: SkillUpdateItem[] = [];
    const discoveredNew: SkillUpdateReport["discoveredNew"] = [];
    const installedNames = new Set(
      this.#repo
        .library()
        .filter((e) => e.resource.kind === "skill")
        .map((e) => e.resource.name),
    );
    const removedUpdates: Array<{ entry: LibraryEntry; removedUpstream: boolean }> = [];

    for (const [key, list] of byRepoRef) {
      const [repo, ref = "main"] = key.split("@");
      if (!repo) continue;
      const latestCommit = await this.#fetchGitHubHeadCommit(repo, ref, signal);
      const treePaths = await this.#fetchGitHubTreePaths(repo, latestCommit ?? ref, signal);
      const skillFilesInRepo = treePaths.filter((p) => p === "SKILL.md" || p.endsWith("/SKILL.md"));
      const knownSubpaths = new Set(
        list.map((e) => ((e.origin as { subpath?: string }).subpath ?? "").replace(/\/+$/, "")),
      );

      for (const e of list) {
        const curCommit = (e.origin as { commit?: string }).commit ?? null;
        const fetchedDigest = (e.origin as { fetchedDigest?: string }).fetchedDigest ?? null;
        const curDigest = this.#currentDigestForEntry(e);
        const locallyModified = Boolean(fetchedDigest && fetchedDigest !== curDigest);
        const subpath = ((e.origin as { subpath?: string }).subpath ?? "").replace(/\/+$/, "");
        const expectedMd = subpath ? `${subpath}/SKILL.md` : "SKILL.md";
        const removedUpstream = skillFilesInRepo.length > 0 && !skillFilesInRepo.includes(expectedMd);
        if (Boolean(e.removedUpstream) !== removedUpstream) {
          removedUpdates.push({ entry: e, removedUpstream });
        }
        items.push({
          entryId: e.id,
          name: e.resource.name,
          repo,
          currentCommit: curCommit,
          latestCommit,
          hasUpdate: Boolean(latestCommit && curCommit && latestCommit !== curCommit && !removedUpstream),
          locallyModified,
          removedUpstream,
        });
      }

      for (const mdPath of skillFilesInRepo) {
        const sub = mdPath === "SKILL.md" ? "" : mdPath.slice(0, -"/SKILL.md".length);
        if (knownSubpaths.has(sub)) continue;
        const guessedName = basename(sub || repo);
        if (installedNames.has(guessedName)) continue;
        discoveredNew.push({
          repo,
          ref,
          subpath: sub,
          name: guessedName,
          description: `${repo}/${sub || guessedName}`,
        });
      }
    }

    // Generic Git repositories
    const gitEntries = this.#repo
      .library()
      .filter(
        (e): e is LibraryEntry & { resource: LibrarySkill } =>
          e.resource.kind === "skill" && e.origin?.kind === "git" && Boolean(e.origin.url),
      );
    const byGitUrl = new Map<string, Array<LibraryEntry & { resource: LibrarySkill }>>();
    for (const e of gitEntries) {
      const origin = e.origin as Extract<LibraryOrigin, { kind: "git" }>;
      const k = `${origin.url}\0${origin.ref || "HEAD"}`;
      const list = byGitUrl.get(k);
      if (list) list.push(e);
      else byGitUrl.set(k, [e]);
    }
    for (const [k, list] of byGitUrl) {
      const [url = "", ref = "HEAD"] = k.split("\0");
      if (!url) continue;
      let latestCommit: string | null = null;
      const gitEnv = this.cleanGitEnv();
      try {
        const ls = await execFileAsync("git", ["ls-remote", url, ref === "HEAD" ? "HEAD" : `refs/heads/${ref}`], {
          windowsHide: true,
          env: gitEnv,
          timeout: 15_000,
          signal,
        });
        latestCommit = ls.stdout.trim().split(/\s+/)[0] || null;
        if (!latestCommit && ref !== "HEAD") {
          const fallback = await execFileAsync("git", ["ls-remote", url, "HEAD"], {
            windowsHide: true,
            env: gitEnv,
            timeout: 15_000,
            signal,
          });
          latestCommit = fallback.stdout.trim().split(/\s+/)[0] || null;
        }
      } catch {
        latestCommit = null;
      }

      const anyChanged = list.some((e) => {
        const curCommit = (e.origin as Extract<LibraryOrigin, { kind: "git" }>).commit ?? null;
        return Boolean(latestCommit && curCommit && latestCommit !== curCommit);
      });
      let clonedSubpaths: Set<string> | null = null;
      const clonedMeta: Array<{ subpath: string; name: string; description: string }> = [];
      if (anyChanged) {
        let tmp: string | null = null;
        try {
          const cloned = await this.cloneToTemp(url, ref === "HEAD" ? "" : ref);
          tmp = cloned.dir;
          const dirs = findSkillDirs(cloned.dir);
          clonedSubpaths = new Set<string>();
          for (const d of dirs) {
            const sub = relative(cloned.dir, d).split(sep).join("/");
            clonedSubpaths.add(sub);
            const { pkg } = loadSkillDirectory(d, "library");
            clonedMeta.push({
              subpath: sub,
              name: pkg?.name ?? basename(d),
              description: pkg?.description ?? `${url}/${sub}`,
            });
          }
        } catch {
          clonedSubpaths = null;
        } finally {
          if (tmp) rmSync(tmp, { recursive: true, force: true });
        }
      }

      const knownSubpaths = new Set(
        list.map((e) => ((e.origin as Extract<LibraryOrigin, { kind: "git" }>).subpath ?? "").replace(/\/+$/, "")),
      );
      for (const e of list) {
        const origin = e.origin as Extract<LibraryOrigin, { kind: "git" }>;
        const curCommit = origin.commit ?? null;
        const curDigest = this.#currentDigestForEntry(e);
        const locallyModified = Boolean(origin.fetchedDigest && origin.fetchedDigest !== curDigest);
        const subpath = (origin.subpath ?? "").replace(/\/+$/, "");
        const removedUpstream = Boolean(clonedSubpaths && !clonedSubpaths.has(subpath));
        if (Boolean(e.removedUpstream) !== removedUpstream) {
          removedUpdates.push({ entry: e, removedUpstream });
        }
        items.push({
          entryId: e.id,
          name: e.resource.name,
          repo: url,
          currentCommit: curCommit,
          latestCommit,
          hasUpdate: Boolean(latestCommit && curCommit && latestCommit !== curCommit && !removedUpstream),
          locallyModified,
          removedUpstream,
        });
      }
      for (const meta of clonedMeta) {
        if (knownSubpaths.has(meta.subpath) || installedNames.has(meta.name)) continue;
        discoveredNew.push({
          repo: url,
          ref: ref === "HEAD" ? "main" : ref,
          subpath: meta.subpath,
          name: meta.name,
          description: meta.description,
        });
      }
    }

    // Local directory skills (`local_dir`)
    const localEntries = this.#repo
      .library()
      .filter(
        (e): e is LibraryEntry & { resource: LibrarySkill } =>
          e.resource.kind === "skill" && e.origin?.kind === "local_dir" && Boolean(e.origin.path),
      );
    for (const e of localEntries) {
      const origin = e.origin as Extract<LibraryOrigin, { kind: "local_dir" }>;
      const curDigest = this.#currentDigestForEntry(e);
      const locallyModified = Boolean(origin.fetchedDigest && origin.fetchedDigest !== curDigest);
      if (!existsSync(join(origin.path, "SKILL.md"))) {
        if (!e.removedUpstream) removedUpdates.push({ entry: e, removedUpstream: true });
        items.push({
          entryId: e.id,
          name: e.resource.name,
          repo: origin.path,
          currentCommit: origin.fetchedDigest?.slice(0, 7) ?? null,
          latestCommit: null,
          hasUpdate: false,
          locallyModified,
          removedUpstream: true,
        });
        continue;
      }
      if (e.removedUpstream) removedUpdates.push({ entry: e, removedUpstream: false });
      const liveDigest = this.#skillStore
        ? computeSkillDirDigest(origin.path)
        : (() => {
            const { pkg } = loadSkillDirectory(origin.path, "library");
            return pkg ? skillDigest({ text: pkg.entryMarkdown, references: pkg.references }) : null;
          })();
      items.push({
        entryId: e.id,
        name: e.resource.name,
        repo: origin.path,
        currentCommit: origin.fetchedDigest?.slice(0, 7) ?? null,
        latestCommit: liveDigest?.slice(0, 7) ?? null,
        hasUpdate: Boolean(liveDigest && origin.fetchedDigest && liveDigest !== origin.fetchedDigest),
        locallyModified,
        removedUpstream: false,
      });
    }

    if (removedUpdates.length > 0) {
      this.#repo.write(() => {
        for (const { entry, removedUpstream } of removedUpdates) {
          const { removedUpstream: _prev, ...rest } = entry;
          this.#repo.saveLibraryEntry({
            ...rest,
            ...(removedUpstream ? { removedUpstream: true } : {}),
          });
        }
      });
    }

    const report: SkillUpdateReport = { checkedAt: now, items, discoveredNew };
    this.#lastUpdateReport = report;
    return report;
  }

  /** Removes all skills flagged `removedUpstream: true` (and cleans their disk directories). */
  removeGoneSkills(): { removed: Array<{ entryId: string; name: string }> } {
    const gone = this.#repo
      .library()
      .filter(
        (e): e is LibraryEntry & { resource: LibrarySkill } =>
          e.resource.kind === "skill" && Boolean(e.removedUpstream),
      );
    const removed: Array<{ entryId: string; name: string }> = [];
    if (gone.length === 0) return { removed };
    this.#repo.write(() => {
      for (const e of gone) {
        this.#repo.deleteLibraryEntry(e.id);
        removed.push({ entryId: e.id, name: e.resource.name });
      }
    });
    for (const r of removed) {
      this.#skillStore?.removeSkillDir(r.name);
    }
    return { removed };
  }

  async applyUpdate(
    entryId: string,
    options: { replaceEdits?: boolean; operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<{ updated: boolean; reason?: string }> {
    const entry = this.#repo.libraryEntry(entryId);
    if (!entry || entry.resource.kind !== "skill") throw new Error("Skill entry not found");
    const origin = entry.origin;
    if (!origin || (origin.kind !== "github" && origin.kind !== "git" && origin.kind !== "local_dir")) {
      return { updated: false, reason: "This skill has no external source to update from" };
    }
    const fetchedDigest = origin.fetchedDigest;
    const curDigest = this.#currentDigestForEntry(entry as LibraryEntry & { resource: LibrarySkill });
    if (fetchedDigest && fetchedDigest !== curDigest && !options.replaceEdits) {
      throw new Error("This skill was locally modified; enable 'overwrite local edits' to replace it");
    }
    const source =
      origin.kind === "github"
        ? `https://github.com/${origin.repo}/tree/${origin.ref}${origin.subpath ? `/${origin.subpath}` : ""}`
        : origin.kind === "git"
          ? origin.url
          : origin.path;
    const res = await this.installFromSource({
      source,
      ...(origin.kind !== "local_dir" && origin.subpath ? { subpaths: [origin.subpath] } : {}),
      replaceExisting: true,
      skipCache: true,
      linkLocal: Boolean(entry.resource.linkedDir),
      operationId: options.operationId,
      signal: options.signal,
    });
    return { updated: res.installed.length > 0 };
  }

  #knownProfileNames(extra?: ReadonlySet<string>): Set<string> {
    const names = new Set<string>(discoverBuiltinStandaloneProfileNames());
    for (const e of this.#repo.library()) {
      if (e.resource.kind === "profile") names.add(e.resource.name);
    }
    if (extra) {
      for (const n of extra) names.add(n);
    }
    return names;
  }

  #knownSkillNames(extra?: ReadonlySet<string>): Set<string> {
    const names = new Set<string>();
    for (const e of this.#repo.library()) {
      if (e.resource.kind === "skill") names.add(e.resource.name);
    }
    if (extra) {
      for (const n of extra) names.add(n);
    }
    return names;
  }

  #saveLibraryPackageEntry(
    resource: LibraryResource,
    origin: LibraryOrigin,
    replaceExisting: boolean,
    initialTargets: LibraryTarget[] = [],
  ): { entryId: string; updated: boolean; skipped?: string } {
    const now = this.#now();
    const existing = this.#repo
      .library()
      .find((e) => e.resource.kind === resource.kind && e.resource.name.toLowerCase() === resource.name.toLowerCase());
    if (existing) {
      if (!replaceExisting) {
        return { entryId: existing.id, updated: false, skipped: "already_installed" };
      }
      this.#repo.write(() => {
        this.#repo.saveLibraryEntry({
          ...existing,
          resource,
          origin,
          revision: existing.revision + 1,
          updatedAt: now,
        });
      });
      return { entryId: existing.id, updated: true };
    }
    const entryId = newId("lib");
    this.#repo.write(() => {
      const entry: LibraryEntry = {
        id: entryId,
        resource,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        origin,
        targets: initialTargets,
      };
      this.#repo.saveLibraryEntry(entry);
    });
    return { entryId, updated: false };
  }

  #buildOrigin(
    parsed: ParsedSource,
    fetched: { commit: string | null; ref: string },
    rel: string,
    digest: string,
  ): LibraryOrigin {
    const now = this.#now();
    const resolvedRef = fetched.ref || parsed.ref || "main";
    if (parsed.kind === "github" && parsed.repo) {
      return {
        kind: "github",
        repo: parsed.repo,
        ref: resolvedRef,
        ...(rel ? { subpath: rel } : {}),
        ...(fetched.commit ? { commit: fetched.commit } : {}),
        fetchedDigest: digest,
        fetchedAt: now,
      };
    }
    if (parsed.kind === "git" && parsed.url) {
      return {
        kind: "git",
        url: parsed.url,
        ref: resolvedRef,
        ...(rel ? { subpath: rel } : {}),
        ...(fetched.commit ? { commit: fetched.commit } : {}),
        fetchedDigest: digest,
        fetchedAt: now,
      };
    }
    const localPath = parsed.localPath ?? "";
    return {
      kind: "local_dir",
      path: rel ? resolve(localPath, rel) : resolve(localPath),
      fetchedDigest: digest,
      fetchedAt: now,
    };
  }

  /** Probes a GitHub repo, Git URL, or local directory for portable Skill, Profile, and Suite packages. */
  async probePackageSource(
    rawSource: string,
    options: {
      kinds?: readonly PackageKind[];
      knownProfileNames?: ReadonlySet<string>;
      operationId?: string | undefined;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<PackageSourceProbeResult> {
    const parsed = parseSkillSource(rawSource);
    const fetched = await this.#fetchSourceToCachedDir(parsed, {
      operationId: options.operationId,
      scope: "library_package",
      signal: options.signal,
    });
    const scanRoot =
      parsed.kind !== "local_dir" && parsed.subpath ? join(fetched.baseRoot, parsed.subpath) : fetched.baseRoot;
    if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
      throw new Error(`Subdirectory not found in source: ${parsed.subpath || rawSource}`);
    }

    const allDirs = findPackageDirs(scanRoot);
    const knownProfiles = this.#knownProfileNames(options.knownProfileNames);
    // Treat sibling Profile packages found in the same source repository as known when validating Suites.
    for (const item of allDirs) {
      if (item.kind !== "profile") continue;
      const { pkg } = loadProfileDirectory(item.dir, "library");
      if (pkg) knownProfiles.add(pkg.name);
    }

    const allow = options.kinds?.length ? new Set<PackageKind>(options.kinds) : null;
    const installedByKindName = new Map<string, LibraryEntry>();
    for (const e of this.#repo.library()) {
      if (e.resource.kind === "skill" || e.resource.kind === "profile" || e.resource.kind === "suite") {
        installedByKindName.set(`${e.resource.kind}:${e.resource.name.toLowerCase()}`, e);
      }
    }

    const candidates: PackageSourceCandidate[] = [];
    for (const item of allDirs) {
      if (allow && !allow.has(item.kind)) continue;
      const rel =
        parsed.kind !== "local_dir"
          ? relative(fetched.baseRoot, item.dir).split(sep).join("/")
          : relative(scanRoot, item.dir).split(sep).join("/");
      const validation = validatePackageDirectory(item.dir, { knownProfileNames: knownProfiles });

      if (item.kind === "suite") {
        const { pkg, issues } = loadSuiteDirectory(item.dir, "library", { knownProfileNames: knownProfiles });
        const name = pkg?.name ?? validation.name ?? sanitizeSlug(basename(item.dir));
        const existing = installedByKindName.get(`suite:${name.toLowerCase()}`);
        candidates.push({
          kind: "suite",
          name,
          description: pkg?.description ?? name,
          subpath: rel,
          version: pkg?.version ?? "1.0.0",
          digest: pkg?.digest ?? validation.digest ?? "",
          ...(pkg?.category ? { category: pkg.category } : {}),
          ...(pkg?.orchestration.mode ? { mode: pkg.orchestration.mode } : {}),
          requiresProfiles: pkg?.requiresProfiles ?? [],
          requiresSkills: pkg?.requiresSkills ?? [],
          entryTokens: validation.stats.entryTokens,
          alreadyInstalledEntryId: existing?.id ?? null,
          issues: issues.map((i) => ({ severity: i.severity, code: i.code, message: i.message })),
        });
      } else if (item.kind === "profile") {
        const { pkg, issues } = loadProfileDirectory(item.dir, "library");
        const name = pkg?.name ?? validation.name ?? sanitizeSlug(basename(item.dir));
        const existing = installedByKindName.get(`profile:${name.toLowerCase()}`);
        candidates.push({
          kind: "profile",
          name,
          description: pkg?.description ?? name,
          subpath: rel,
          version: pkg?.version ?? "1.0.0",
          digest: pkg?.digest ?? validation.digest ?? "",
          ...(pkg?.category ? { category: pkg.category } : {}),
          ...(pkg?.archetype ? { archetype: pkg.archetype } : {}),
          nativeSubagentEligible: pkg?.nativeSubagentEligible ?? false,
          requiresProfiles: [],
          requiresSkills: pkg?.optionalLibrarySkills ?? [],
          entryTokens: validation.stats.entryTokens,
          alreadyInstalledEntryId: existing?.id ?? null,
          issues: issues.map((i) => ({ severity: i.severity, code: i.code, message: i.message })),
        });
      } else {
        const { pkg, issues } = loadSkillDirectory(item.dir, "library");
        const name = pkg?.name ?? validation.name ?? sanitizeSlug(basename(item.dir));
        const existing = installedByKindName.get(`skill:${name.toLowerCase()}`);
        candidates.push({
          kind: "skill",
          name,
          description: pkg?.description ?? name,
          subpath: rel,
          version: pkg?.version ?? "1.0.0",
          digest: pkg?.digest ?? validation.digest ?? "",
          requiresProfiles: [],
          requiresSkills: [],
          entryTokens: validation.stats.entryTokens,
          alreadyInstalledEntryId: existing?.id ?? null,
          issues: issues.map((i) => ({ severity: i.severity, code: i.code, message: i.message })),
        });
      }
    }

    return {
      sourceKind: parsed.kind,
      label: parsed.repo ?? parsed.url ?? parsed.localPath ?? rawSource,
      repo: parsed.repo,
      ref: fetched.ref || parsed.ref || null,
      commit: fetched.commit,
      candidates,
      supportsInitialTargets: true,
    };
  }

  /**
   * Installs Skill, Profile, and/or Suite packages from a GitHub repo, Git URL, or local directory.
   * Automatically installs sibling referenced Profiles/Skills from the same source before Suites.
   */
  async installPackageFromSource(options: {
    source: string;
    initialTargets?: readonly PackageInitialTargets[];
    kinds?: readonly PackageKind[];
    subpaths?: readonly string[];
    replaceExisting?: boolean;
    skipCache?: boolean;
    knownProfileNames?: ReadonlySet<string>;
    knownSkillNames?: ReadonlySet<string>;
    operationId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<PackageSourceInstallResult> {
    const parsed = parseSkillSource(options.source);
    const fetched = await this.#fetchSourceToCachedDir(parsed, {
      ...(options.skipCache ? { skipCache: true } : {}),
      operationId: options.operationId,
      scope: "library_package",
      signal: options.signal,
    });
    const baseRoot = fetched.baseRoot;
    const scanRoot = parsed.kind !== "local_dir" && parsed.subpath ? join(baseRoot, parsed.subpath) : baseRoot;
    if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
      throw new Error(`Subdirectory not found: ${parsed.subpath || options.source}`);
    }

    const allDirs = findPackageDirs(scanRoot);
    const knownProfiles = this.#knownProfileNames(options.knownProfileNames);
    const knownSkills = this.#knownSkillNames(options.knownSkillNames);

    const siblingProfiles = new Map<string, { dir: string; rel: string; pkg: ProfilePackage }>();
    const siblingSkills = new Map<string, { dir: string; rel: string; pkg: SkillPackage }>();
    for (const item of allDirs) {
      const rel =
        parsed.kind !== "local_dir"
          ? relative(baseRoot, item.dir).split(sep).join("/")
          : relative(scanRoot, item.dir).split(sep).join("/");
      if (item.kind === "profile") {
        const { pkg } = loadProfileDirectory(item.dir, "library");
        if (pkg) {
          knownProfiles.add(pkg.name);
          siblingProfiles.set(pkg.name, { dir: item.dir, rel, pkg });
        }
      } else if (item.kind === "skill") {
        const { pkg } = loadSkillDirectory(item.dir, "library");
        if (pkg) {
          siblingSkills.set(pkg.name, { dir: item.dir, rel, pkg });
        }
      }
    }

    const allow = options.kinds?.length ? new Set<PackageKind>(options.kinds) : null;
    const filterSet = options.subpaths?.length ? new Set(options.subpaths) : null;
    const selectedDirs = allDirs.filter((item) => {
      if (allow && !allow.has(item.kind)) return false;
      if (!filterSet) return true;
      const rel = relative(baseRoot, item.dir).split(sep).join("/");
      const relFromScan = relative(scanRoot, item.dir).split(sep).join("/");
      return filterSet.has(rel) || filterSet.has(relFromScan);
    });

    const queue = new Map<string, { dir: string; kind: PackageKind; rel: string }>();
    const enqueue = (item: { dir: string; kind: PackageKind; rel: string }) => {
      const key = `${item.kind}:${item.dir}`;
      if (!queue.has(key)) queue.set(key, item);
    };

    // Validate the entire selection before saving any package. Only explicitly
    // selected directories may receive assignments, never automatic dependencies.
    const assignments = new Map<string, LibraryTarget[]>();
    for (const group of options.initialTargets ?? []) {
      const match = selectedDirs.find(
        (item) =>
          item.kind === group.kind &&
          relative(parsed.kind === "local_dir" ? scanRoot : baseRoot, item.dir)
            .split(sep)
            .join("/") === group.subpath,
      );
      if (!match || assignments.has(match.dir)) throw new Error("Invalid package assignment");
      const pkg =
        group.kind === "profile"
          ? loadProfileDirectory(match.dir, "library").pkg
          : loadSkillDirectory(match.dir, "library").pkg;
      if (!pkg || pkg.digest !== group.digest) throw new Error("Package changed. Inspect the source again");
      if ("nativeSubagentEligible" in pkg && !pkg.nativeSubagentEligible) {
        throw new Error("This Profile cannot be assigned as a native subagent");
      }
      const targets = group.targets.map(({ workspaceId, executor }) => {
        if (workspaceId !== null) {
          const workspace = this.#repo.workspace(workspaceId);
          if (!workspace || workspace.archived) throw new Error("Available workspace not found");
        }
        if (executor.startsWith("@profile/")) {
          const profile = libraryProfileAddress(executor);
          if (!profile || this.#repo.agentProfile(profile.profileId)?.executor !== profile.executor) {
            throw new Error("Agent profile unavailable");
          }
        }
        return { workspaceId, executor, mode: "enable" as const };
      });
      assignments.set(match.dir, targets);
    }

    const requiredProfilesToCheck = new Set<string>();
    const requiredSkillsToCheck = new Set<string>();

    for (const item of selectedDirs) {
      const rel =
        parsed.kind !== "local_dir"
          ? relative(baseRoot, item.dir).split(sep).join("/")
          : relative(scanRoot, item.dir).split(sep).join("/");
      if (item.kind === "suite") {
        const { pkg } = loadSuiteDirectory(item.dir, "library", { knownProfileNames: knownProfiles });
        if (pkg) {
          const bundledProfiles = new Set(pkg.profiles.map((p) => p.name));
          const bundledSkills = new Set(pkg.sharedSkills.map((s) => s.name));
          for (const slug of collectSuiteReferencedProfileSlugs(pkg)) {
            if (bundledProfiles.has(slug)) continue;
            const sib = siblingProfiles.get(slug);
            if (sib) enqueue({ dir: sib.dir, kind: "profile", rel: sib.rel });
            else requiredProfilesToCheck.add(slug);
          }
          for (const slug of pkg.requiresSkills ?? []) {
            if (bundledSkills.has(slug)) continue;
            const sib = siblingSkills.get(slug);
            if (sib) enqueue({ dir: sib.dir, kind: "skill", rel: sib.rel });
            else requiredSkillsToCheck.add(slug);
          }
        }
      } else if (item.kind === "profile") {
        const { pkg } = loadProfileDirectory(item.dir, "library");
        if (pkg) {
          for (const slug of pkg.optionalLibrarySkills) {
            const sib = siblingSkills.get(slug);
            if (sib) enqueue({ dir: sib.dir, kind: "skill", rel: sib.rel });
            else requiredSkillsToCheck.add(slug);
          }
        }
      }
      enqueue({ dir: item.dir, kind: item.kind, rel });
    }

    const orderRank: Record<PackageKind, number> = { skill: 0, profile: 1, suite: 2 };
    const ordered = [...queue.values()].sort(
      (a, b) => orderRank[a.kind] - orderRank[b.kind] || a.rel.localeCompare(b.rel),
    );

    const installed: PackageSourceInstallResult["installed"] = [];
    const skipped: PackageSourceInstallResult["skipped"] = [];
    const replaceExisting = Boolean(options.replaceExisting);

    for (const item of ordered) {
      if (item.kind === "skill") {
        const { pkg, issues } = loadSkillDirectory(item.dir, "library");
        if (!pkg) {
          skipped.push({
            kind: "skill",
            name: sanitizeSlug(basename(item.dir)),
            reason: issues.map((i) => i.message).join("; ") || "invalid_skill",
          });
          continue;
        }
        const stored = this.#skillStore?.installDirectory(pkg.name, item.dir, { link: false });
        const digest = stored?.dirDigest ?? pkg.digest;
        const origin = this.#buildOrigin(parsed, fetched, item.rel, digest);
        const res = this.#saveLibraryPackageEntry(
          {
            kind: "skill",
            name: pkg.name,
            description: pkg.description,
            domain: pkg.domain,
            text: pkg.entryMarkdown,
            ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
            version: pkg.version,
            digest: pkg.digest,
            source: "library",
            ...(stored?.hasCode ? { hasCode: true } : {}),
            ...(stored?.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
          },
          origin,
          replaceExisting,
          assignments.get(item.dir),
        );
        if (res.skipped) {
          skipped.push({ kind: "skill", name: pkg.name, reason: res.skipped });
        } else {
          installed.push({ entryId: res.entryId, kind: "skill", name: pkg.name, updated: res.updated });
          knownSkills.add(pkg.name);
        }
      } else if (item.kind === "profile") {
        const { pkg, issues } = loadProfileDirectory(item.dir, "library");
        if (!pkg) {
          skipped.push({
            kind: "profile",
            name: sanitizeSlug(basename(item.dir)),
            reason: issues.map((i) => i.message).join("; ") || "invalid_profile",
          });
          continue;
        }
        const origin = this.#buildOrigin(parsed, fetched, item.rel, pkg.digest);
        const res = this.#saveLibraryPackageEntry(
          profilePackageToLibraryResource(pkg),
          origin,
          replaceExisting,
          assignments.get(item.dir),
        );
        if (res.skipped) {
          skipped.push({ kind: "profile", name: pkg.name, reason: res.skipped });
        } else {
          installed.push({ entryId: res.entryId, kind: "profile", name: pkg.name, updated: res.updated });
          knownProfiles.add(pkg.name);
        }
      } else {
        const { pkg, issues } = loadSuiteDirectory(item.dir, "library", { knownProfileNames: knownProfiles });
        if (!pkg) {
          skipped.push({
            kind: "suite",
            name: sanitizeSlug(basename(item.dir)),
            reason: issues.map((i) => i.message).join("; ") || "invalid_suite",
          });
          continue;
        }
        const origin = this.#buildOrigin(parsed, fetched, item.rel, pkg.digest);
        const res = this.#saveLibraryPackageEntry(suitePackageToLibraryResource(pkg), origin, replaceExisting);
        if (res.skipped) {
          skipped.push({ kind: "suite", name: pkg.name, reason: res.skipped });
        } else {
          installed.push({ entryId: res.entryId, kind: "suite", name: pkg.name, updated: res.updated });
        }
      }
    }

    const postKnownProfiles = this.#knownProfileNames(options.knownProfileNames);
    const postKnownSkills = this.#knownSkillNames(options.knownSkillNames);
    const missingProfiles = [...requiredProfilesToCheck].filter((slug) => !postKnownProfiles.has(slug)).sort();
    const missingSkills = [...requiredSkillsToCheck].filter((slug) => !postKnownSkills.has(slug)).sort();

    return { installed, skipped, missingProfiles, missingSkills };
  }

  #resolveSuiteBundleOptions(
    pkg: SuitePackage,
    bundleDependencies: boolean | undefined,
    catalog?: PackageCatalogLookup,
  ): { bundleProfiles?: ProfilePackage[]; bundleSkills?: SkillPackage[] } {
    if (!bundleDependencies || !catalog) return {};
    const alreadyBundledProfiles = new Set(pkg.profiles.map((p) => p.name));
    const alreadyBundledSkills = new Set(pkg.sharedSkills.map((s) => s.name));
    const bundleProfiles: ProfilePackage[] = [];
    const bundleSkills: SkillPackage[] = [];
    for (const slug of collectSuiteReferencedProfileSlugs(pkg)) {
      if (alreadyBundledProfiles.has(slug)) continue;
      const found = catalog.getProfile(slug, pkg.name);
      if (found) {
        alreadyBundledProfiles.add(slug);
        bundleProfiles.push(found);
      }
    }
    for (const slug of pkg.requiresSkills ?? []) {
      if (alreadyBundledSkills.has(slug)) continue;
      const found = catalog.getSkill(slug);
      if (found) {
        alreadyBundledSkills.add(slug);
        bundleSkills.push(found);
      }
    }
    return {
      ...(bundleProfiles.length ? { bundleProfiles } : {}),
      ...(bundleSkills.length ? { bundleSkills } : {}),
    };
  }

  /** Exports any Skill, Profile, or Suite LibraryEntry as a portable self-contained directory. */
  exportLibraryPackage(
    entryId: string,
    outDir: string,
    options: { bundleDependencies?: boolean; catalog?: PackageCatalogLookup } = {},
  ): { path: string; digest: string } {
    const entry = this.#repo.libraryEntry(entryId);
    if (!entry) throw new Error("Library entry not found");
    const targetDir = resolve(outDir);
    if (entry.resource.kind === "skill") {
      const pkg = librarySkillToPackage(entry);
      if (!pkg) throw new Error("Failed to export Skill package");
      return exportSkillPackage(pkg, targetDir);
    }
    if (entry.resource.kind === "profile") {
      const pkg = libraryProfileToPackage(entry);
      if (!pkg) throw new Error("Failed to export Profile package");
      return exportProfilePackage(pkg, targetDir);
    }
    if (entry.resource.kind === "suite") {
      const pkg = librarySuiteToPackage(entry);
      if (!pkg) throw new Error("Failed to export Suite package");
      return exportSuitePackage(
        pkg,
        targetDir,
        this.#resolveSuiteBundleOptions(pkg, options.bundleDependencies, options.catalog),
      );
    }
    throw new Error(`Portable package export is not supported for kind '${entry.resource.kind}'`);
  }

  /** Exports any built-in or Library Skill, Profile, or Suite by kind and slug as a portable directory. */
  exportCatalogPackage(options: {
    kind: PackageKind;
    name: string;
    outDir: string;
    bundleDependencies?: boolean;
    catalog: PackageCatalogLookup;
  }): { path: string; digest: string } {
    const targetDir = resolve(options.outDir);
    if (options.kind === "skill") {
      const pkg = options.catalog.getSkill(options.name);
      if (!pkg) throw new Error(`Skill "${options.name}" not found`);
      return exportSkillPackage(pkg, targetDir);
    }
    if (options.kind === "profile") {
      const pkg = options.catalog.getProfile(options.name);
      if (!pkg) throw new Error(`Profile "${options.name}" not found`);
      return exportProfilePackage(pkg, targetDir);
    }
    const pkg = options.catalog.getSuite(options.name);
    if (!pkg) throw new Error(`Suite "${options.name}" not found`);
    return exportSuitePackage(
      pkg,
      targetDir,
      this.#resolveSuiteBundleOptions(pkg, options.bundleDependencies, options.catalog),
    );
  }

  /** Imports a validated local directory package (Skill, Profile, or Suite) into Host Library. */
  importLibraryPackage(
    dirPath: string,
    options: { knownProfileNames?: ReadonlySet<string> } = {},
  ): { entryId: string; kind: "skill" | "profile" | "suite"; name: string } {
    const dir = resolve(dirPath);
    const knownProfiles = this.#knownProfileNames(options.knownProfileNames);
    const { validation, pkg } = loadValidatedPackageDirectory(dir, { knownProfileNames: knownProfiles });
    if (!pkg) {
      throw new Error(
        validation.issues.map((i) => `${i.code}: ${i.message}`).join("; ") || "Invalid package directory",
      );
    }
    const now = this.#now();

    const saveImported = (resource: LibraryResource, fetchedDigest: string): string => {
      const res = this.#saveLibraryPackageEntry(
        resource,
        { kind: "local_dir", path: dir, fetchedDigest, fetchedAt: now },
        true,
      );
      return res.entryId;
    };

    if (pkg.kind === "skill") {
      const stored = this.#skillStore?.installDirectory(pkg.name, dir, { link: false });
      const entryId = saveImported(
        {
          kind: "skill",
          name: pkg.name,
          description: pkg.description,
          domain: pkg.domain,
          text: pkg.entryMarkdown,
          ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
          version: pkg.version,
          digest: pkg.digest,
          source: "library",
          ...(stored?.hasCode ? { hasCode: true } : {}),
          ...(stored?.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
        },
        stored?.dirDigest ?? pkg.digest,
      );
      return { entryId, kind: "skill", name: pkg.name };
    }

    if (pkg.kind === "profile") {
      const entryId = saveImported(profilePackageToLibraryResource(pkg), pkg.digest);
      return { entryId, kind: "profile", name: pkg.name };
    }

    const entryId = saveImported(suitePackageToLibraryResource(pkg), pkg.digest);
    return { entryId, kind: "suite", name: pkg.name };
  }

  async #fetchGitHubHeadCommit(repo: string, ref: string, signal?: AbortSignal): Promise<string | null> {
    const url = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`;
    const cached = this.#etagCache.get(url);
    try {
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          ...(cached ? { "If-None-Match": cached.etag } : {}),
        },
        signal: combined,
      });
      if (res.status === 304 && cached) return (cached.data as { sha?: string }).sha ?? null;
      if (!res.ok) return null;
      const data = (await res.json()) as { sha?: string };
      const etag = res.headers.get("etag");
      if (etag) this.#putBounded(this.#etagCache, url, { etag, data }, 256);
      return data.sha ?? null;
    } catch {
      return null;
    }
  }

  async #fetchGitHubTreePaths(repo: string, ref: string, signal?: AbortSignal): Promise<string[]> {
    const url = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
    const cached = this.#etagCache.get(url);
    try {
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          ...(cached ? { "If-None-Match": cached.etag } : {}),
        },
        signal: combined,
      });
      if (res.status === 304 && cached) return cached.data as string[];
      if (!res.ok) return [];
      const data = (await res.json()) as { tree?: Array<{ path?: string; type?: string }> };
      const paths = (data.tree ?? []).flatMap((n) => (n.type === "blob" && n.path ? [n.path] : []));
      const etag = res.headers.get("etag");
      if (etag) this.#putBounded(this.#etagCache, url, { etag, data: paths }, 256);
      return paths;
    } catch {
      return [];
    }
  }
}
