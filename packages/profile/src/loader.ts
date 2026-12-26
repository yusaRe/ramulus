// Portable directory loader, strict security validator, and exporter for self-contained
// Skill, Profile, and Suite packages. Enforces zero unapproved scripts and symlink/traversal rejection.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, type Stats, writeFileSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import {
  AgentAccessMode,
  ExecutorId,
  estimateTokens,
  LibraryMcp,
  PackageSlug,
  type PackageValidationIssue,
  type PackageValidationResult,
  ProfilePackage,
  RoleArchetype,
  SafeRelativeMdPath,
  SkillDomain,
  SkillPackage,
  SuiteCategory,
  SuiteOrchestrationSpec,
  SuitePackage,
  SuiteStarter,
} from "@ramulus/core";
import { resolveBuiltinsDir } from "./builtins-dir.ts";
import { computeTreeDigest } from "./digest.ts";
import { parseFrontmatter, parseYaml, renderFrontmatter, type YamlValue } from "./frontmatter.ts";

const FORBIDDEN_SCRIPT_EXTS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".mjs",
  ".cjs",
  ".js",
  ".ts",
  ".py",
  ".rb",
  ".ps1",
  ".cmd",
  ".bat",
  ".exe",
]);
const MAX_PACKAGE_FILES = 128;
const MAX_FILE_BYTES = 128 * 1024;
// Skill bodies and individual references are read on demand. Active Profile
// and Suite entries go directly into the session instructions.
const SKILL_L1_TOKEN_WARN = 2400;
const PROFILE_SUITE_L1_TOKEN_WARN = 900;
const L2_TOKEN_WARN = 4000;

export interface SuiteLoadOptions {
  /** Known standalone Profile slugs (defaults to built-in `builtins/profiles/*` discovery). */
  knownProfileNames?: ReadonlySet<string> | undefined;
}

export interface ExportSuiteOptions {
  /** Extra external Profiles to bundle into `profiles/` for zero-dependency self-contained distribution. */
  bundleProfiles?: readonly ProfilePackage[] | undefined;
  /** Extra external Skills to bundle into `skills/` for zero-dependency self-contained distribution. */
  bundleSkills?: readonly SkillPackage[] | undefined;
}

export function discoverBuiltinStandaloneProfileNames(builtinsDir?: string): ReadonlySet<string> {
  const names = new Set<string>();
  try {
    const dir = join(builtinsDir ?? resolveBuiltinsDir(), "profiles");
    if (!existsSync(dir)) return names;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.name.startsWith(".") && entry.isDirectory()) {
        names.add(entry.name);
      }
    }
  } catch {
    // Graceful fallback when running outside a packaged builtins directory.
  }
  return names;
}

function stringArray(v: YamlValue | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

function asString(v: YamlValue | undefined): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function parseStarters(
  raw: YamlValue | undefined,
  path: string,
  issues: PackageValidationIssue[],
): SuiteStarter[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    issues.push({
      severity: "error",
      code: "invalid_starters",
      path,
      message: "starters must be an array of { label, prompt } objects",
    });
    return undefined;
  }
  const starters: SuiteStarter[] = [];
  for (const item of raw) {
    const parsed = SuiteStarter.safeParse(item);
    if (parsed.success) {
      starters.push(parsed.data);
    } else {
      issues.push({
        severity: "error",
        code: "invalid_starter",
        path,
        message: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid starter entry",
      });
    }
  }
  return starters.length ? starters : undefined;
}

function checkRegularFile(
  fullPath: string,
  relPath: string,
  base: string,
  issues: PackageValidationIssue[],
  existingStat?: Stats,
): Stats | null {
  const ext = extname(base).toLowerCase();
  if (FORBIDDEN_SCRIPT_EXTS.has(ext)) {
    issues.push({
      severity: "error",
      code: "executable_script_forbidden",
      path: relPath,
      message:
        "Executable scripts are forbidden inside Skill/Profile/Suite packages; use approved Library Hooks instead",
    });
    return null;
  }
  const st = existingStat ?? lstatSync(fullPath);
  if (st.isSymbolicLink()) {
    issues.push({
      severity: "error",
      code: "symlink_forbidden",
      path: relPath,
      message: "Package must not contain symlinks",
    });
    return null;
  }
  if (process.platform !== "win32" && (st.mode & 0o111) !== 0) {
    issues.push({
      severity: "error",
      code: "executable_script_forbidden",
      path: relPath,
      message:
        "Executable scripts are forbidden inside Skill/Profile/Suite packages; use approved Library Hooks instead",
    });
    return null;
  }
  if (st.size > MAX_FILE_BYTES) {
    issues.push({
      severity: "error",
      code: "file_too_large",
      path: relPath,
      message: `File exceeds ${MAX_FILE_BYTES} bytes limit`,
    });
    return null;
  }
  return st;
}

function walkTree(root: string, issues: PackageValidationIssue[]): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        issues.push({
          severity: "error",
          code: "symlink_forbidden",
          path: rel,
          message: "Package must not contain symlinks",
        });
        continue;
      }
      if (entry.name.startsWith(".")) {
        issues.push({
          severity: "error",
          code: "hidden_file_forbidden",
          path: rel,
          message: "Hidden files are not allowed in portable packages",
        });
        continue;
      }
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      let fileStat: Stats | undefined;
      if (!entry.isFile()) {
        // Filesystems returning DT_UNKNOWN fall back to a single lstatSync.
        fileStat = lstatSync(full);
        if (fileStat.isSymbolicLink()) {
          issues.push({
            severity: "error",
            code: "symlink_forbidden",
            path: rel,
            message: "Package must not contain symlinks",
          });
          continue;
        }
        if (fileStat.isDirectory()) {
          visit(full);
          continue;
        }
        if (!fileStat.isFile()) continue;
      }
      if (!checkRegularFile(full, rel, entry.name, issues, fileStat)) continue;
      if (files.size >= MAX_PACKAGE_FILES) {
        issues.push({
          severity: "error",
          code: "too_many_files",
          path: rel,
          message: `Package exceeds ${MAX_PACKAGE_FILES} files`,
        });
        return;
      }
      files.set(rel, readFileSync(full, "utf8"));
    }
  };
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    issues.push({ severity: "error", code: "invalid_directory", message: "Package root must be a real directory" });
    return files;
  }
  visit(root);
  return files;
}

function readMdSubdir(
  files: ReadonlyMap<string, string>,
  prefix: string,
  issues: PackageValidationIssue[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const slashPrefix = `${prefix}/`;
  for (const [rel, text] of files) {
    if (!rel.startsWith(slashPrefix)) continue;
    const sub = rel.slice(slashPrefix.length);
    const parsed = SafeRelativeMdPath.safeParse(sub);
    if (!parsed.success) {
      issues.push({
        severity: "error",
        code: "invalid_reference_path",
        path: rel,
        message: `Invalid markdown path under ${prefix}/`,
      });
      continue;
    }
    if (prefix === "references" && estimateTokens(text) > L2_TOKEN_WARN) {
      issues.push({
        severity: "warning",
        code: "l2_token_budget",
        path: rel,
        message: `Reference exceeds recommended L2 budget (${L2_TOKEN_WARN} tokens)`,
      });
    }
    out[parsed.data] = text.replace(/\r\n/g, "\n").trim();
  }
  return out;
}

function canonicalSkillFiles(pkg: {
  name: string;
  version: string;
  description: string;
  domain: SkillPackage["domain"];
  entryMarkdown: string;
  references: Readonly<Record<string, string>>;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const front: Record<string, YamlValue> = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    domain: pkg.domain,
  };
  out["SKILL.md"] = renderFrontmatter(front, pkg.entryMarkdown);
  for (const [rel, body] of Object.entries(pkg.references)) {
    out[`references/${rel}`] = `${body.replace(/\r\n/g, "\n").trim()}\n`;
  }
  return out;
}

function canonicalProfileFiles(
  pkg: {
    name: string;
    version: string;
    description: string;
    category?: SuiteCategory | undefined;
    whenToUse?: string | undefined;
    starters?: readonly SuiteStarter[] | undefined;
    access: ProfilePackage["access"];
    archetype?: RoleArchetype | undefined;
    executor?: ExecutorId | null | undefined;
    model?: string | null | undefined;
    effort?: string | null | undefined;
    preferHeterogeneousFrom?: readonly string[] | undefined;
    requiredHostTags?: readonly string[] | undefined;
    nativeSubagentEligible: boolean;
    optionalLibrarySkills: readonly string[];
    optionalLibraryMcp: readonly string[];
    entryMarkdown: string;
    references: Readonly<Record<string, string>>;
    bundledSkills: readonly SkillPackage[];
    bundledMcp: readonly { name: string; server: LibraryMcp }[];
  },
  precomputedSkillFiles?: ReadonlyMap<string, Readonly<Record<string, string>>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const front: Record<string, YamlValue> = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    ...(pkg.category && pkg.category !== "delivery" ? { category: pkg.category } : {}),
    ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters?.length ? { starters: pkg.starters.map((s) => ({ label: s.label, prompt: s.prompt })) } : {}),
    ...(pkg.access === "read-only" ? { access: "read-only" } : {}),
    ...(pkg.archetype ? { archetype: pkg.archetype } : {}),
    ...(pkg.executor ? { executor: pkg.executor } : {}),
    ...(pkg.model ? { model: pkg.model } : {}),
    ...(pkg.effort ? { effort: pkg.effort } : {}),
    ...(pkg.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: [...pkg.preferHeterogeneousFrom] } : {}),
    ...(pkg.requiredHostTags?.length ? { requiredHostTags: [...pkg.requiredHostTags] } : {}),
    nativeSubagentEligible: pkg.nativeSubagentEligible,
    ...(pkg.optionalLibrarySkills.length ? { optionalLibrarySkills: [...pkg.optionalLibrarySkills] } : {}),
    ...(pkg.optionalLibraryMcp.length ? { optionalLibraryMcp: [...pkg.optionalLibraryMcp] } : {}),
  };
  out["PROFILE.md"] = renderFrontmatter(front, pkg.entryMarkdown);
  for (const [rel, body] of Object.entries(pkg.references)) {
    out[`references/${rel}`] = `${body.replace(/\r\n/g, "\n").trim()}\n`;
  }
  for (const skill of pkg.bundledSkills) {
    const skillFiles = precomputedSkillFiles?.get(skill.name) ?? canonicalSkillFiles(skill);
    for (const [rel, text] of Object.entries(skillFiles)) {
      out[`skills/${skill.name}/${rel}`] = text;
    }
  }
  if (pkg.bundledMcp.length) {
    const mcpServers = Object.fromEntries(pkg.bundledMcp.map(({ name, server }) => [name, server]));
    out["mcp.json"] = `${JSON.stringify({ mcpServers }, null, 2)}\n`;
  }
  return out;
}

function renderOrchestrationYaml(spec: SuiteOrchestrationSpec): string {
  const lines: string[] = [
    `schemaVersion: ${spec.schemaVersion}`,
    `mode: ${spec.mode}`,
    `entryProfile: ${spec.entryProfile}`,
    `worktreePolicy: ${spec.worktreePolicy}`,
  ];
  if (spec.delegationRules.length) {
    lines.push("delegationRules:");
    for (const r of spec.delegationRules) {
      lines.push(`  - fromProfile: ${r.fromProfile}`);
      lines.push(`    toProfiles: [${r.toProfiles.join(", ")}]`);
      lines.push(`    allowedScopes: [${r.allowedScopes.join(", ")}]`);
      lines.push(`    defaultGate: ${r.defaultGate}`);
      lines.push(`    requireExplicitReport: ${r.requireExplicitReport}`);
    }
  } else {
    lines.push("delegationRules: []");
  }
  if (spec.acceptanceGates.length) {
    lines.push("acceptanceGates:");
    for (const g of spec.acceptanceGates) {
      lines.push(`  - id: ${g.id}`);
      lines.push(`    description: ${JSON.stringify(g.description)}`);
      if (g.requiredProfile) lines.push(`    requiredProfile: ${g.requiredProfile}`);
      lines.push(`    requiredReportStatus: ${g.requiredReportStatus}`);
      lines.push(`    humanApprovalRequired: ${g.humanApprovalRequired}`);
    }
  } else {
    lines.push("acceptanceGates: []");
  }
  return `${lines.join("\n")}\n`;
}

function canonicalSuiteFiles(
  pkg: {
    name: string;
    version: string;
    description: string;
    category: SuiteCategory;
    whenToUse?: string | undefined;
    starters?: readonly SuiteStarter[] | undefined;
    entryMarkdown: string;
    orchestration: SuiteOrchestrationSpec;
    profiles: readonly ProfilePackage[];
    requiresProfiles?: readonly string[] | undefined;
    requiresSkills?: readonly string[] | undefined;
    sharedSkills: readonly SkillPackage[];
    references: Readonly<Record<string, string>>;
    templates: Readonly<Record<string, string>>;
  },
  precomputedProfileFiles?: ReadonlyMap<string, Readonly<Record<string, string>>>,
  precomputedSkillFiles?: ReadonlyMap<string, Readonly<Record<string, string>>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const front: Record<string, YamlValue> = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    category: pkg.category,
    ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters?.length ? { starters: pkg.starters.map((s) => ({ label: s.label, prompt: s.prompt })) } : {}),
    entryProfile: pkg.orchestration.entryProfile,
    mode: pkg.orchestration.mode,
    ...(pkg.requiresProfiles?.length ? { requiresProfiles: [...pkg.requiresProfiles] } : {}),
    ...(pkg.requiresSkills?.length ? { requiresSkills: [...pkg.requiresSkills] } : {}),
  };
  out["SUITE.md"] = renderFrontmatter(front, pkg.entryMarkdown);
  out["orchestration.yaml"] = renderOrchestrationYaml(pkg.orchestration);
  for (const profile of pkg.profiles) {
    const profileFiles = precomputedProfileFiles?.get(profile.name) ?? canonicalProfileFiles(profile);
    for (const [rel, text] of Object.entries(profileFiles)) {
      out[`profiles/${profile.name}/${rel}`] = text;
    }
  }
  for (const skill of pkg.sharedSkills) {
    const skillFiles = precomputedSkillFiles?.get(skill.name) ?? canonicalSkillFiles(skill);
    for (const [rel, text] of Object.entries(skillFiles)) {
      out[`skills/${skill.name}/${rel}`] = text;
    }
  }
  for (const [rel, body] of Object.entries(pkg.references)) {
    out[`references/${rel}`] = `${body.replace(/\r\n/g, "\n").trim()}\n`;
  }
  for (const [rel, body] of Object.entries(pkg.templates)) {
    out[`templates/${rel}`] = `${body.replace(/\r\n/g, "\n").trim()}\n`;
  }
  return out;
}

function loadSkillInternal(
  files: ReadonlyMap<string, string>,
  source: SkillPackage["source"],
  issues: PackageValidationIssue[],
  fallbackName?: string,
): { pkg: SkillPackage; canonicalFiles: Record<string, string> } | null {
  const rawEntry = files.get("SKILL.md");
  if (!rawEntry) {
    issues.push({ severity: "error", code: "missing_entry", path: "SKILL.md", message: "Missing SKILL.md" });
    return null;
  }
  const { data, body } = parseFrontmatter(rawEntry);
  const name = asString(data.name) ?? fallbackName ?? "";
  const description = asString(data.description) ?? "";
  const version = asString(data.version) ?? "1.0.0";
  const domainRaw = asString(data.domain) ?? "custom";
  const domain = SkillDomain.safeParse(domainRaw);
  if (!domain.success) {
    issues.push({
      severity: "error",
      code: "invalid_domain",
      path: "SKILL.md",
      message: `Unknown skill domain: ${domainRaw}`,
    });
  }
  if (estimateTokens(body) > SKILL_L1_TOKEN_WARN) {
    issues.push({
      severity: "warning",
      code: "l1_token_budget",
      path: "SKILL.md",
      message: `SKILL.md exceeds recommended L1 budget (${SKILL_L1_TOKEN_WARN} tokens)`,
    });
  }
  const references = readMdSubdir(files, "references", issues);
  const resolvedDomain = domain.success ? domain.data : "custom";
  const canonicalFiles = canonicalSkillFiles({
    name,
    version,
    description,
    domain: resolvedDomain,
    entryMarkdown: body,
    references,
  });
  const digest = computeTreeDigest(canonicalFiles);
  const candidate = SkillPackage.safeParse({
    kind: "skill",
    name,
    source,
    version,
    digest,
    description,
    domain: resolvedDomain,
    entryMarkdown: body,
    references,
    readOnly: source === "builtin",
  });
  if (!candidate.success) {
    for (const err of candidate.error.issues) {
      issues.push({ severity: "error", code: "schema_invalid", path: err.path.join("."), message: err.message });
    }
    return null;
  }
  return { pkg: candidate.data, canonicalFiles };
}

export function loadSkillFromMap(
  files: ReadonlyMap<string, string>,
  source: SkillPackage["source"],
  issues: PackageValidationIssue[],
  fallbackName?: string,
): SkillPackage | null {
  return loadSkillInternal(files, source, issues, fallbackName)?.pkg ?? null;
}

function groupSubtrees(files: ReadonlyMap<string, string>, prefix: string): [string, Map<string, string>][] {
  const slash = `${prefix}/`;
  const grouped = new Map<string, Map<string, string>>();
  for (const [rel, text] of files) {
    if (!rel.startsWith(slash)) continue;
    const rest = rel.slice(slash.length);
    const nextSlash = rest.indexOf("/");
    if (nextSlash <= 0) continue;
    const dirName = rest.slice(0, nextSlash);
    const subRel = rest.slice(nextSlash + 1);
    let bucket = grouped.get(dirName);
    if (!bucket) {
      bucket = new Map<string, string>();
      grouped.set(dirName, bucket);
    }
    bucket.set(subRel, text);
  }
  return [...grouped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function loadProfileInternal(
  files: ReadonlyMap<string, string>,
  source: ProfilePackage["source"],
  issues: PackageValidationIssue[],
  fallbackName?: string,
): { pkg: ProfilePackage; canonicalFiles: Record<string, string> } | null {
  const rawEntry = files.get("PROFILE.md");
  if (!rawEntry) {
    issues.push({ severity: "error", code: "missing_entry", path: "PROFILE.md", message: "Missing PROFILE.md" });
    return null;
  }
  const { data, body } = parseFrontmatter(rawEntry);
  const name = asString(data.name) ?? fallbackName ?? "";
  const description = asString(data.description) ?? "";
  const version = asString(data.version) ?? "1.0.0";
  const accessRaw = asString(data.access);
  const legacyPresetRaw = asString(data.grantPreset);
  let resolvedAccess: ProfilePackage["access"] = "workspace";
  if (accessRaw !== null) {
    const parsedAccess = AgentAccessMode.safeParse(accessRaw);
    if (parsedAccess.success) {
      resolvedAccess = parsedAccess.data;
    } else {
      issues.push({
        severity: "error",
        code: "invalid_access_mode",
        path: "PROFILE.md",
        message: `Unknown access mode: ${accessRaw}`,
      });
    }
  } else if (legacyPresetRaw === "readonly") {
    resolvedAccess = "read-only";
  }
  const references = readMdSubdir(files, "references", issues);

  const bundledSkills: SkillPackage[] = [];
  const bundledSkillFiles = new Map<string, Record<string, string>>();
  for (const [skillDir, sub] of groupSubtrees(files, "skills")) {
    const loaded = loadSkillInternal(sub, "bundled", issues, skillDir);
    if (loaded) {
      bundledSkills.push(loaded.pkg);
      bundledSkillFiles.set(loaded.pkg.name, loaded.canonicalFiles);
    }
  }

  const bundledMcp: { name: string; server: LibraryMcp }[] = [];
  const rawMcp = files.get("mcp.json");
  if (rawMcp) {
    try {
      const parsed = JSON.parse(rawMcp) as Record<string, unknown>;
      const entries = (
        parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : parsed
      ) as Record<string, unknown>;
      for (const [mcpName, cfg] of Object.entries(entries)) {
        const slugOk = PackageSlug.safeParse(mcpName);
        const srvOk = LibraryMcp.safeParse(cfg);
        if (!slugOk.success || !srvOk.success) {
          issues.push({
            severity: "error",
            code: "invalid_mcp",
            path: `mcp.json:${mcpName}`,
            message: `Invalid MCP server declaration for ${mcpName}`,
          });
          continue;
        }
        bundledMcp.push({ name: slugOk.data, server: srvOk.data });
      }
    } catch {
      issues.push({ severity: "error", code: "invalid_json", path: "mcp.json", message: "Invalid JSON in mcp.json" });
    }
  }

  if (estimateTokens(body) > PROFILE_SUITE_L1_TOKEN_WARN) {
    issues.push({
      severity: "warning",
      code: "l1_token_budget",
      path: "PROFILE.md",
      message: `PROFILE.md exceeds recommended L1 budget (${PROFILE_SUITE_L1_TOKEN_WARN} tokens)`,
    });
  }

  let category: SuiteCategory = "delivery";
  if (data.category !== undefined && data.category !== null) {
    const parsed = SuiteCategory.safeParse(data.category);
    if (parsed.success) category = parsed.data;
    else
      issues.push({
        severity: "error",
        code: "invalid_suite_category",
        path: "PROFILE.md",
        message: `Unknown category: ${String(data.category)}`,
      });
  }
  const whenToUse = asString(data.whenToUse) ?? undefined;
  const starters = parseStarters(data.starters, "PROFILE.md", issues);

  let archetype: RoleArchetype | undefined;
  if (data.archetype !== undefined && data.archetype !== null) {
    const parsed = RoleArchetype.safeParse(data.archetype);
    if (parsed.success) archetype = parsed.data;
    else
      issues.push({
        severity: "error",
        code: "invalid_archetype",
        path: "PROFILE.md",
        message: `Unknown role archetype: ${String(data.archetype)}`,
      });
  }

  let executor: ExecutorId | undefined;
  if (data.executor !== undefined && data.executor !== null) {
    const parsed =
      typeof data.executor === "string"
        ? ExecutorId.safeParse(data.executor.trim())
        : ExecutorId.safeParse(data.executor);
    if (parsed.success) executor = parsed.data;
    else
      issues.push({
        severity: "error",
        code: "invalid_executor",
        path: "PROFILE.md",
        message: `Invalid executor: ${String(data.executor)}`,
      });
  }

  let preferHeterogeneousFrom: string[] | undefined;
  if (data.preferHeterogeneousFrom !== undefined && data.preferHeterogeneousFrom !== null) {
    if (!Array.isArray(data.preferHeterogeneousFrom)) {
      issues.push({
        severity: "error",
        code: "invalid_slug",
        path: "PROFILE.md",
        message: "preferHeterogeneousFrom must be an array of profile slugs",
      });
    } else {
      const slugs: string[] = [];
      for (const rawSlug of data.preferHeterogeneousFrom) {
        const parsed =
          typeof rawSlug === "string" ? PackageSlug.safeParse(rawSlug.trim()) : PackageSlug.safeParse(rawSlug);
        if (parsed.success) slugs.push(parsed.data);
        else
          issues.push({
            severity: "error",
            code: "invalid_slug",
            path: "PROFILE.md",
            message: `Invalid profile slug in preferHeterogeneousFrom: ${String(rawSlug)}`,
          });
      }
      if (slugs.length) preferHeterogeneousFrom = slugs;
    }
  }

  let requiredHostTags: string[] | undefined;
  if (data.requiredHostTags !== undefined && data.requiredHostTags !== null) {
    if (!Array.isArray(data.requiredHostTags)) {
      issues.push({
        severity: "error",
        code: "invalid_host_tag",
        path: "PROFILE.md",
        message: "requiredHostTags must be an array of strings",
      });
    } else {
      const tags: string[] = [];
      for (const rawTag of data.requiredHostTags) {
        const trimmed = typeof rawTag === "string" ? rawTag.trim() : "";
        if (!trimmed || trimmed.length > 64) {
          issues.push({
            severity: "error",
            code: "invalid_host_tag",
            path: "PROFILE.md",
            message: `Invalid host tag in requiredHostTags: ${String(rawTag)}`,
          });
        } else {
          tags.push(trimmed);
        }
      }
      if (tags.length) requiredHostTags = tags;
    }
  }

  const optionalLibrarySkills = stringArray(data.optionalLibrarySkills);
  const optionalLibraryMcp = stringArray(data.optionalLibraryMcp);
  const model = asString(data.model);
  const effort = asString(data.effort);
  const nativeSubagentEligible = data.nativeSubagentEligible !== false;
  const canonicalFiles = canonicalProfileFiles(
    {
      name,
      version,
      description,
      category,
      ...(whenToUse ? { whenToUse } : {}),
      ...(starters ? { starters } : {}),
      access: resolvedAccess,
      ...(archetype ? { archetype } : {}),
      ...(executor ? { executor } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(preferHeterogeneousFrom ? { preferHeterogeneousFrom } : {}),
      ...(requiredHostTags ? { requiredHostTags } : {}),
      nativeSubagentEligible,
      optionalLibrarySkills,
      optionalLibraryMcp,
      entryMarkdown: body,
      references,
      bundledSkills,
      bundledMcp,
    },
    bundledSkillFiles,
  );
  const digest = computeTreeDigest(canonicalFiles);
  const candidate = ProfilePackage.safeParse({
    kind: "profile",
    name,
    source,
    version,
    digest,
    description,
    category,
    ...(whenToUse ? { whenToUse } : {}),
    ...(starters ? { starters } : {}),
    entryMarkdown: body,
    references,
    bundledSkills,
    bundledMcp,
    optionalLibrarySkills,
    optionalLibraryMcp,
    access: resolvedAccess,
    ...(archetype ? { archetype } : {}),
    ...(executor ? { executor } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(preferHeterogeneousFrom ? { preferHeterogeneousFrom } : {}),
    ...(requiredHostTags ? { requiredHostTags } : {}),
    nativeSubagentEligible,
    readOnly: source === "builtin" || source === "suite",
  });
  if (!candidate.success) {
    for (const err of candidate.error.issues) {
      issues.push({ severity: "error", code: "schema_invalid", path: err.path.join("."), message: err.message });
    }
    return null;
  }
  return { pkg: candidate.data, canonicalFiles };
}

export function loadProfileFromMap(
  files: ReadonlyMap<string, string>,
  source: ProfilePackage["source"],
  issues: PackageValidationIssue[],
  fallbackName?: string,
): ProfilePackage | null {
  return loadProfileInternal(files, source, issues, fallbackName)?.pkg ?? null;
}

export function loadSuiteFromMap(
  files: ReadonlyMap<string, string>,
  source: SuitePackage["source"],
  issues: PackageValidationIssue[],
  fallbackName?: string,
  options?: SuiteLoadOptions,
): SuitePackage | null {
  const rawEntry = files.get("SUITE.md");
  if (!rawEntry) {
    issues.push({ severity: "error", code: "missing_entry", path: "SUITE.md", message: "Missing SUITE.md" });
    return null;
  }
  const rawOrch = files.get("orchestration.yaml");
  if (!rawOrch) {
    issues.push({
      severity: "error",
      code: "missing_orchestration",
      path: "orchestration.yaml",
      message: "Missing orchestration.yaml",
    });
    return null;
  }
  const { data, body } = parseFrontmatter(rawEntry);
  const name = asString(data.name) ?? fallbackName ?? "";
  const description = asString(data.description) ?? "";
  const version = asString(data.version) ?? "1.0.0";
  let category: SuiteCategory = "delivery";
  if (data.category !== undefined && data.category !== null) {
    const parsed = SuiteCategory.safeParse(data.category);
    if (parsed.success) category = parsed.data;
    else
      issues.push({
        severity: "error",
        code: "invalid_suite_category",
        path: "SUITE.md",
        message: `Unknown suite category: ${String(data.category)}`,
      });
  }
  const whenToUse = asString(data.whenToUse) ?? undefined;
  const starters = parseStarters(data.starters, "SUITE.md", issues);

  const parseSlugArrayField = (field: "requiresProfiles" | "requiresSkills"): string[] => {
    const raw = data[field];
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      issues.push({
        severity: "error",
        code: "invalid_slug",
        path: "SUITE.md",
        message: `${field} must be an array of package slugs`,
      });
      return [];
    }
    const slugs: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const parsed = typeof item === "string" ? PackageSlug.safeParse(item.trim()) : PackageSlug.safeParse(item);
      if (parsed.success) {
        if (!seen.has(parsed.data)) {
          seen.add(parsed.data);
          slugs.push(parsed.data);
        }
      } else {
        issues.push({
          severity: "error",
          code: "invalid_slug",
          path: "SUITE.md",
          message: `Invalid slug in ${field}: ${String(item)}`,
        });
      }
    }
    return slugs;
  };
  const requiresProfiles = parseSlugArrayField("requiresProfiles");
  const requiresSkills = parseSlugArrayField("requiresSkills");

  if (estimateTokens(body) > PROFILE_SUITE_L1_TOKEN_WARN) {
    issues.push({
      severity: "warning",
      code: "l1_token_budget",
      path: "SUITE.md",
      message: `SUITE.md exceeds recommended L1 budget (${PROFILE_SUITE_L1_TOKEN_WARN} tokens)`,
    });
  }

  const orchParsed = SuiteOrchestrationSpec.safeParse(parseYaml(rawOrch));
  if (!orchParsed.success) {
    for (const err of orchParsed.error.issues) {
      issues.push({
        severity: "error",
        code: "invalid_orchestration",
        path: `orchestration.yaml:${err.path.join(".")}`,
        message: err.message,
      });
    }
    return null;
  }

  const profiles: ProfilePackage[] = [];
  const profileFiles = new Map<string, Record<string, string>>();
  for (const [profDir, sub] of groupSubtrees(files, "profiles")) {
    const loaded = loadProfileInternal(sub, "suite", issues, profDir);
    if (loaded) {
      profiles.push(loaded.pkg);
      profileFiles.set(loaded.pkg.name, loaded.canonicalFiles);
    }
  }
  const suiteProfileNames = new Set(profiles.map((p) => p.name));
  const knownProfiles = options?.knownProfileNames ?? discoverBuiltinStandaloneProfileNames();
  const declaredRequires = new Set(requiresProfiles);
  const isKnownProfileRef = (slug: string) => suiteProfileNames.has(slug) || knownProfiles.has(slug);

  if (!isKnownProfileRef(orchParsed.data.entryProfile)) {
    if (declaredRequires.has(orchParsed.data.entryProfile)) {
      issues.push({
        severity: "warning",
        code: "external_profile_ref",
        path: "orchestration.yaml",
        message: `entryProfile "${orchParsed.data.entryProfile}" references an external Profile declared in requiresProfiles`,
      });
    } else {
      issues.push({
        severity: "error",
        code: "missing_entry_profile",
        path: "orchestration.yaml",
        message: `entryProfile "${orchParsed.data.entryProfile}" is not bundled under profiles/, known standalone built-ins, or declared in requiresProfiles`,
      });
    }
  }
  const checkProfileRef = (slug: string, path: string, label: string) => {
    if (isKnownProfileRef(slug)) return;
    issues.push({
      severity: "warning",
      code: declaredRequires.has(slug) ? "external_profile_ref" : "unknown_profile_ref",
      path,
      message: declaredRequires.has(slug)
        ? `${label} "${slug}" references an external Profile declared in requiresProfiles`
        : `${label} "${slug}" is not bundled under profiles/ or known standalone built-ins`,
    });
  };
  for (const reqSlug of requiresProfiles) {
    if (!isKnownProfileRef(reqSlug)) {
      issues.push({
        severity: "warning",
        code: "external_profile_ref",
        path: "SUITE.md",
        message: `requiresProfiles entry "${reqSlug}" is not a bundled or built-in standalone Profile`,
      });
    }
  }
  for (const rule of orchParsed.data.delegationRules) {
    checkProfileRef(rule.fromProfile, "orchestration.yaml", "delegationRules fromProfile");
    for (const target of rule.toProfiles) {
      checkProfileRef(target, "orchestration.yaml", "delegationRules target");
    }
  }
  for (const gate of orchParsed.data.acceptanceGates) {
    if (gate.requiredProfile) {
      checkProfileRef(gate.requiredProfile, "orchestration.yaml", `acceptanceGates "${gate.id}" requiredProfile`);
    }
  }
  for (const prof of profiles) {
    for (const target of prof.preferHeterogeneousFrom ?? []) {
      checkProfileRef(target, `profiles/${prof.name}/PROFILE.md`, "preferHeterogeneousFrom target");
    }
  }

  const sharedSkills: SkillPackage[] = [];
  const sharedSkillFiles = new Map<string, Record<string, string>>();
  for (const [skillDir, sub] of groupSubtrees(files, "skills")) {
    const loaded = loadSkillInternal(sub, "bundled", issues, skillDir);
    if (loaded) {
      sharedSkills.push(loaded.pkg);
      sharedSkillFiles.set(loaded.pkg.name, loaded.canonicalFiles);
    }
  }

  const references = readMdSubdir(files, "references", issues);
  const templates = readMdSubdir(files, "templates", issues);
  const digest = computeTreeDigest(
    canonicalSuiteFiles(
      {
        name,
        version,
        description,
        category,
        ...(whenToUse ? { whenToUse } : {}),
        ...(starters ? { starters } : {}),
        entryMarkdown: body,
        orchestration: orchParsed.data,
        profiles,
        requiresProfiles,
        requiresSkills,
        sharedSkills,
        references,
        templates,
      },
      profileFiles,
      sharedSkillFiles,
    ),
  );
  const candidate = SuitePackage.safeParse({
    kind: "suite",
    name,
    source,
    version,
    digest,
    description,
    category,
    ...(whenToUse ? { whenToUse } : {}),
    ...(starters ? { starters } : {}),
    entryMarkdown: body,
    orchestration: orchParsed.data,
    profiles,
    ...(requiresProfiles.length ? { requiresProfiles } : {}),
    ...(requiresSkills.length ? { requiresSkills } : {}),
    sharedSkills,
    references,
    templates,
    readOnly: source === "builtin",
  });
  if (!candidate.success) {
    for (const err of candidate.error.issues) {
      issues.push({ severity: "error", code: "schema_invalid", path: err.path.join("."), message: err.message });
    }
    return null;
  }
  return candidate.data;
}

export function loadSkillDirectory(
  dir: string,
  source: SkillPackage["source"] = "library",
): { pkg: SkillPackage | null; issues: PackageValidationIssue[] } {
  const issues: PackageValidationIssue[] = [];
  const files = walkTree(dir, issues);
  const pkg = loadSkillFromMap(files, source, issues, basename(dir));
  return { pkg: issues.some((i) => i.severity === "error") ? null : pkg, issues };
}

export function loadProfileDirectory(
  dir: string,
  source: ProfilePackage["source"] = "library",
): { pkg: ProfilePackage | null; issues: PackageValidationIssue[] } {
  const issues: PackageValidationIssue[] = [];
  const files = walkTree(dir, issues);
  const pkg = loadProfileFromMap(files, source, issues, basename(dir));
  return { pkg: issues.some((i) => i.severity === "error") ? null : pkg, issues };
}

export function loadSuiteDirectory(
  dir: string,
  source: SuitePackage["source"] = "library",
  options?: SuiteLoadOptions,
): { pkg: SuitePackage | null; issues: PackageValidationIssue[] } {
  const issues: PackageValidationIssue[] = [];
  const files = walkTree(dir, issues);
  const pkg = loadSuiteFromMap(files, source, issues, basename(dir), options);
  return { pkg: issues.some((i) => i.severity === "error") ? null : pkg, issues };
}

export function validatePackageDirectory(dir: string, options?: SuiteLoadOptions): PackageValidationResult {
  return loadValidatedPackageDirectory(dir, options).validation;
}

/** Validate and return the same parsed snapshot for a portable import. */
export function loadValidatedPackageDirectory(
  dir: string,
  options?: SuiteLoadOptions,
): {
  pkg: SkillPackage | ProfilePackage | SuitePackage | null;
  validation: PackageValidationResult;
} {
  const issues: PackageValidationIssue[] = [];
  let files: Map<string, string>;
  try {
    files = walkTree(dir, issues);
  } catch (err) {
    return {
      pkg: null,
      validation: {
        ok: false,
        kind: null,
        name: null,
        version: null,
        digest: null,
        issues: [{ severity: "error", code: "unreadable", message: err instanceof Error ? err.message : String(err) }],
        stats: { fileCount: 0, entryTokens: 0, totalTokens: 0 },
      },
    };
  }
  let kind: "skill" | "profile" | "suite" | null = null;
  if (files.has("SUITE.md")) kind = "suite";
  else if (files.has("PROFILE.md")) kind = "profile";
  else if (files.has("SKILL.md")) kind = "skill";

  let pkg: SkillPackage | ProfilePackage | SuitePackage | null = null;
  if (kind === "suite") pkg = loadSuiteFromMap(files, "library", issues, basename(dir), options);
  else if (kind === "profile") pkg = loadProfileFromMap(files, "library", issues, basename(dir));
  else if (kind === "skill") pkg = loadSkillFromMap(files, "library", issues, basename(dir));
  else {
    issues.push({
      severity: "error",
      code: "unknown_package_kind",
      message: "Directory must contain SKILL.md, PROFILE.md, or SUITE.md",
    });
  }

  const rawManifest = files.get("manifest.json");
  if (rawManifest !== undefined && pkg) {
    try {
      const manifest = JSON.parse(rawManifest) as { digest?: unknown };
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Invalid manifest");
      if (manifest.digest !== undefined && manifest.digest !== pkg.digest) {
        issues.push({
          severity: "error",
          code: "manifest_digest_mismatch",
          path: "manifest.json",
          message: "Manifest digest does not match the package contents",
        });
      }
    } catch {
      issues.push({ severity: "error", code: "invalid_json", path: "manifest.json", message: "Invalid manifest.json" });
    }
  }

  let totalTokens = 0;
  for (const [rel, text] of files) {
    if (rel !== "manifest.json") totalTokens += estimateTokens(text);
  }
  const entryTokens = pkg ? estimateTokens(pkg.entryMarkdown) : 0;
  const hasError = issues.some((i) => i.severity === "error") || !pkg;
  return {
    pkg: hasError ? null : pkg,
    validation: {
      ok: !hasError,
      kind,
      name: pkg?.name ?? null,
      version: pkg?.version ?? null,
      digest: pkg?.digest ?? null,
      issues,
      stats: { fileCount: files.size, entryTokens, totalTokens },
    },
  };
}

function writeSafeFile(root: string, rel: string, text: string) {
  const target = join(root, rel);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, text, "utf8");
}

function writeCanonicalTree(outDir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(outDir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    writeSafeFile(outDir, rel, text);
  }
  return computeTreeDigest(files);
}

export function exportSkillPackage(pkg: SkillPackage, outDir: string): { path: string; digest: string } {
  const digest = writeCanonicalTree(outDir, canonicalSkillFiles(pkg));
  writeSafeFile(
    outDir,
    "manifest.json",
    `${JSON.stringify({ schemaVersion: 1, kind: "skill", name: pkg.name, version: pkg.version, digest }, null, 2)}\n`,
  );
  return { path: outDir, digest };
}

export function exportProfilePackage(pkg: ProfilePackage, outDir: string): { path: string; digest: string } {
  const digest = writeCanonicalTree(outDir, canonicalProfileFiles(pkg));
  writeSafeFile(
    outDir,
    "manifest.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: "profile",
        name: pkg.name,
        version: pkg.version,
        digest,
        ...(pkg.archetype ? { archetype: pkg.archetype } : {}),
        ...(pkg.optionalLibrarySkills.length ? { optionalLibrarySkills: pkg.optionalLibrarySkills } : {}),
        ...(pkg.optionalLibraryMcp.length ? { optionalLibraryMcp: pkg.optionalLibraryMcp } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return { path: outDir, digest };
}

export function exportSuitePackage(
  pkg: SuitePackage,
  outDir: string,
  options: ExportSuiteOptions = {},
): { path: string; digest: string } {
  const profilesByName = new Map<string, ProfilePackage>(pkg.profiles.map((p) => [p.name, p]));
  for (const extra of options.bundleProfiles ?? []) {
    if (!profilesByName.has(extra.name)) {
      profilesByName.set(extra.name, { ...extra, source: "suite" });
    }
  }
  const sharedSkillsByName = new Map<string, SkillPackage>(pkg.sharedSkills.map((s) => [s.name, s]));
  for (const extra of options.bundleSkills ?? []) {
    if (!sharedSkillsByName.has(extra.name)) {
      sharedSkillsByName.set(extra.name, { ...extra, source: "bundled" });
    }
  }
  const bundledProfileNames = new Set(profilesByName.keys());
  const bundledSkillNames = new Set(sharedSkillsByName.keys());
  const remainingRequiresProfiles = (pkg.requiresProfiles ?? []).filter((slug) => !bundledProfileNames.has(slug));
  const remainingRequiresSkills = (pkg.requiresSkills ?? []).filter((slug) => !bundledSkillNames.has(slug));

  const digest = writeCanonicalTree(
    outDir,
    canonicalSuiteFiles({
      ...pkg,
      profiles: [...profilesByName.values()],
      sharedSkills: [...sharedSkillsByName.values()],
      requiresProfiles: remainingRequiresProfiles,
      requiresSkills: remainingRequiresSkills,
    }),
  );
  writeSafeFile(
    outDir,
    "manifest.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: "suite",
        name: pkg.name,
        version: pkg.version,
        digest,
        category: pkg.category,
        mode: pkg.orchestration.mode,
        entryProfile: pkg.orchestration.entryProfile,
        ...(remainingRequiresProfiles.length ? { requiresProfiles: remainingRequiresProfiles } : {}),
        ...(remainingRequiresSkills.length ? { requiresSkills: remainingRequiresSkills } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return { path: outDir, digest };
}
