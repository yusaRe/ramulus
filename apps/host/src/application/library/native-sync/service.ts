// Opt-in Host Native Sync engine + Read-only Native Inventory + Launch Deduplication
// across all 21 external Agents declared in @ramulus/agents.
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  buildSkillRouterDescription,
  checkExecutorHooksDisabled,
  detectInstalledExecutor,
  getAgentManifest,
  getNativeSyncSpec,
  isSkillRoutable,
  NATIVE_SYNC_SPECS,
  type NativeSyncTargetSpec,
  renderSubagentFile,
  resolveNativeSyncPaths,
  SKILL_ROUTER_NAME,
  stripNativeSyncPathEnv,
} from "@ramulus/agents";
import {
  type ExecutorId,
  type GlobalAgentFileContent,
  type GlobalAgentFileEntry,
  type GlobalFileChange,
  type GlobalFileResult,
  isBuiltinSkillEnabled,
  type LibraryAdoption,
  type LibraryEntry,
  type LibraryHook,
  type LibraryHookEvent,
  type LibraryInstruction,
  type LibraryKind,
  type LibraryMcp,
  type LibraryResource,
  type LibrarySkill,
  type LibrarySyncKind,
  libraryHookEventFromNative,
  libraryHookHasMatcher,
  libraryNativeHookEvent,
  type NativeImportBatchResult,
  type NativeImportItemSpec,
  type NativeInventoryItem,
  type NativeInventorySnapshot,
  type NativeInventorySource,
  type NativePluginInventoryItem,
  type NativeSyncProblem,
  type NativeSyncStatus,
  resolveLibraryTarget,
  translateLibraryHookMatcher,
} from "@ramulus/core";
import { loadSkillDirectory, type ProfileCatalog, parseFrontmatter } from "@ramulus/profile";
import { newId } from "../../../util/ids.ts";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { resolveEntryResource, resolveInstructionText } from "../catalog.ts";
import { copySkillDirFiltered, extractSkillMetadataFromDir, SkillStoreService } from "../skill-store.ts";
import { nativeAssetStatus, syncNativeAssets } from "./assets.ts";
import { NativeSyncBackupStore } from "./backups.ts";
import { formatConfigText, readJsonConfig, readJsonObject } from "./config-text.ts";
import { previewInstructionSet } from "./instruction-set-preview.ts";
import { extractMarkerBlock, mergeInstructionBlock, mergeMarkerBlock, sha256Hex } from "./markers.ts";
import { parseMcpFromNativeFile } from "./mcp-import.ts";
import {
  appliedInstructionBody,
  instructionOffset,
  MAX_INSTRUCTION_BYTES,
  preserveProjectFile,
  projectInstructionPath,
  readInstructionFile,
} from "./project-instructions.ts";
import { ProjectSyncService } from "./project-sync.ts";
import { markNativeSkillVariants } from "./skill-variants.ts";
import { importNativeSubagent, preserveNativeFields } from "./subagent-import.ts";
import {
  extractCodexMcpSection,
  listCodexMcpServers,
  removeCodexMcpSection,
  renderCodexMcpSection,
  renderGrokMcpSection,
  upsertCodexMcpSection,
} from "./toml-edit.ts";
import {
  extractGooseExtensionEntry,
  extractHermesMcpEntry,
  insertGooseManualEntry,
  insertHermesManualEntry,
  isInsideGooseManagedBlock,
  isInsideHermesManagedBlock,
  listGooseMcpExtensions,
  listHermesMcpServers,
  mergeGooseConfigYaml,
  mergeHermesMcpYaml,
  removeGooseMcpYaml,
  removeHermesMcpYaml,
  renderGooseExtensionEntry,
  renderHermesMcpEntry,
} from "./yaml-edit.ts";

const LEGACY_RAMULUS_SKILLS = new Set<string>([
  "ramulus-cli",
  "ramulus-spec-apply-change",
  "ramulus-spec-archive-change",
  "ramulus-spec-explore",
  "ramulus-spec-propose",
  "ramulus-spec-sync-specs",
  "ramulus-spec-update-change",
]);

export interface NativeSyncServiceOptions {
  repo: CommandStore;
  dataDir: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Built-in capability catalog used when opt-in `nativeSync.includeBuiltinSkills` is enabled. */
  profileCatalog?: ProfileCatalog;
  /** Returns local Host base URL (e.g. http://127.0.0.1:4318) when serving MCP Router / OAuth Proxy. */
  getHostBaseUrl?: () => string | null;
  /** Shared disk-backed Skill Store (`<dataDir>/library/skills/<name>/`). */
  skillStore?: SkillStoreService;
  /** Whether installation detection may also inspect PATH binaries (defaults to true only for real user home). */
  checkPath?: boolean;
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      writeFileSync(filePath, content, "utf8");
      return;
    }
    throw err;
  }
}

function recordId(executor: string, kind: LibrarySyncKind, entryKey: string): string {
  return `${executor}:${kind}:${entryKey}`;
}

function hashDirectory(dir: string): string {
  const hash = createHash("sha256");
  const walk = (cur: string, relBase: string) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(cur, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        hash.update(rel);
        hash.update("\0");
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return hash.digest("hex");
}

function resolveEffectiveMcpServer(server: LibraryMcp): LibraryMcp {
  if (server.transport === "stdio") {
    if (!server.localOverride) return server;
    return {
      ...server,
      command: server.localOverride.command,
      args: server.localOverride.args,
      env: server.localOverride.env ?? server.env,
    };
  }
  const activeAcct = server.activeHeaderAccountId
    ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
    : undefined;
  if (!activeAcct) return server;
  return {
    ...server,
    headers: activeAcct.headers.length > 0 ? activeAcct.headers : server.headers,
    bearerTokenEnv: activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv,
    bearerCredentialId:
      activeAcct.bearerCredentialId !== undefined ? activeAcct.bearerCredentialId : server.bearerCredentialId,
  };
}

function mcpCarriesVaultSecret(server: LibraryMcp): boolean {
  const effective = resolveEffectiveMcpServer(server);
  if (effective.transport === "stdio") {
    return (
      effective.env.some((e) => Boolean(e.credentialId)) ||
      effective.args.some((arg) => /vault:[A-Za-z0-9_-]+:[A-Za-z0-9_.-]+/.test(arg))
    );
  }
  return Boolean(effective.bearerCredentialId) || Boolean(effective.headers?.some((h) => Boolean(h.credentialId)));
}

function mcpUsesEnvPlaceholders(server: LibraryMcp): boolean {
  if (server.transport === "stdio") {
    return server.env.length > 0;
  }
  if (server.bearerTokenEnv) return true;
  return Boolean(server.headers?.some((h) => !h.credentialId && /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(h.value)));
}

function formatJsonMcpEntry(
  format: NonNullable<NativeSyncTargetSpec["mcp"]>["format"],
  server: LibraryMcp,
  options: {
    executor?: string;
    overrideUrl?: string;
    supportsDisabledTools?: boolean;
    supportsStartupTimeout?: boolean;
    supportsEnvPlaceholder?: boolean;
  } = {},
): Record<string, unknown> {
  const isPi = options.executor === "pi";
  const supportsDisabledTools = options.supportsDisabledTools ?? format === "gemini";
  const supportsStartupTimeout = options.supportsStartupTimeout ?? false;
  const supportsEnvPlaceholder = options.supportsEnvPlaceholder ?? true;
  const piToolExposure =
    isPi && supportsDisabledTools && server.disabledTools?.length
      ? Object.fromEntries(server.disabledTools.map((tool) => [tool, "hidden"]))
      : undefined;
  const piTimeout = isPi && supportsStartupTimeout && server.startupTimeoutSec ? server.startupTimeoutSec : undefined;

  if (options.overrideUrl) {
    if (format === "opencode") return { type: "remote", url: options.overrideUrl, enabled: true };
    if (format === "gemini") return { httpUrl: options.overrideUrl };
    if (format === "agy") return { type: "http", serverUrl: options.overrideUrl };
    if (format === "claude") return { type: "http", url: options.overrideUrl };
    return { url: options.overrideUrl };
  }

  if (server.transport === "stdio") {
    const envObj: Record<string, string> = {};
    if (supportsEnvPlaceholder) {
      for (const e of server.env) {
        envObj[e.name] = format === "opencode" ? `{env:${e.variable}}` : `\${${e.variable}}`;
      }
    }
    if (format === "opencode") {
      return {
        type: "local",
        command: [server.command, ...server.args],
        ...(Object.keys(envObj).length ? { environment: envObj } : {}),
        enabled: true,
      };
    }
    const base: Record<string, unknown> = {
      ...(format === "claude" ? { type: "stdio" } : {}),
      command: server.command,
      args: server.args,
      ...(Object.keys(envObj).length ? { env: envObj } : {}),
    };
    if (format === "gemini" && server.disabledTools?.length) {
      base.excludeTools = server.disabledTools;
    }
    if (piToolExposure) {
      base.toolExposure = piToolExposure;
    } else if (format === "standard" && supportsDisabledTools && server.disabledTools?.length) {
      base.disabledTools = server.disabledTools;
    }
    if (piTimeout) {
      base.timeout = piTimeout;
    }
    return base;
  }

  // HTTP / SSE
  const headers: Record<string, string> = {};
  for (const h of server.headers ?? []) {
    if (h.credentialId) continue; // Vault secrets stay out of native plaintext files unless proxied
    if (!supportsEnvPlaceholder && /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(h.value)) continue;
    headers[h.name] = format === "opencode" ? h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "{env:$1}") : h.value;
  }
  if (
    supportsEnvPlaceholder &&
    server.bearerTokenEnv &&
    !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")
  ) {
    headers.Authorization =
      format === "opencode" ? `Bearer {env:${server.bearerTokenEnv}}` : `Bearer \${${server.bearerTokenEnv}}`;
  }

  if (format === "opencode") {
    return {
      type: "remote",
      url: server.url,
      ...(Object.keys(headers).length ? { headers } : {}),
      enabled: true,
    };
  }
  if (format === "gemini") {
    return {
      ...(server.transport === "sse" ? { url: server.url } : { httpUrl: server.url }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(server.disabledTools?.length ? { excludeTools: server.disabledTools } : {}),
    };
  }
  if (format === "agy") {
    return server.transport === "sse"
      ? {
          type: "sse",
          url: server.url,
          ...(Object.keys(headers).length ? { headers } : {}),
        }
      : {
          type: "http",
          serverUrl: server.url,
          ...(Object.keys(headers).length ? { headers } : {}),
        };
  }
  return {
    type: server.transport,
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(piToolExposure
      ? { toolExposure: piToolExposure }
      : format === "standard" && supportsDisabledTools && server.disabledTools?.length
        ? { disabledTools: server.disabledTools }
        : {}),
    ...(piTimeout ? { timeout: piTimeout } : {}),
  };
}

function mcpContainerKey(format: NonNullable<NativeSyncTargetSpec["mcp"]>["format"]): string {
  return format === "opencode" ? "mcp" : "mcpServers";
}

const MAX_GLOBAL_FILE_BYTES = 512 * 1024;

function sanitizeImportedHookMatcher(event: LibraryHookEvent, rawMatcher: string): string {
  if (!libraryHookHasMatcher(event)) return "";
  const cleaned = rawMatcher
    .trim()
    .replace(/^\^\(/, "")
    .replace(/\)\$$/, "")
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replaceAll("\\.", ".");
  if (!cleaned || cleaned === "*" || cleaned === ".*") return "";
  const tokens = cleaned
    .split(/\s*[,|]\s*/)
    .map((tok) => tok.trim())
    .filter((tok) => /^[\w.:-]+$/.test(tok));
  return tokens.join("|").slice(0, 256);
}

interface ScannedNativeHook {
  name: string;
  nativeEvent: string;
  event: LibraryHookEvent | undefined;
  matcher: string;
  command: string;
  timeoutSec: number;
  managedByRamulus: boolean;
}

function scanHooksFile(
  spec: NativeSyncTargetSpec,
  filePath: string,
  ownedHashes: ReadonlySet<string>,
): ScannedNativeHook[] {
  const hookSpec = spec.hooks;
  if (!hookSpec || !existsSync(filePath)) return [];
  const root = readJsonObject(filePath);
  if (!root) return [];
  const out: ScannedNativeHook[] = [];
  const timeoutDivisor = hookSpec.format === "gemini" ? 1000 : 1;

  const normalizeTimeout = (raw: unknown): number => {
    const n = typeof raw === "number" && Number.isFinite(raw) ? raw : 30 * timeoutDivisor;
    return Math.max(1, Math.min(3600, Math.round(n / timeoutDivisor) || 30));
  };

  if (hookSpec.format === "agy") {
    for (const [bundleName, bundleVal] of Object.entries(root)) {
      if (!bundleVal || typeof bundleVal !== "object" || Array.isArray(bundleVal)) continue;
      const bundle = bundleVal as Record<string, unknown>;
      if (bundle.enabled === false) continue;
      for (const [nativeEvent, rawList] of Object.entries(bundle)) {
        if (!Array.isArray(rawList)) continue;
        let idx = 0;
        for (const item of rawList) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const itemHash = sha256Hex(JSON.stringify(item));
          const managed = bundleName === "ramulus-library" && ownedHashes.has(itemHash);
          if (Array.isArray(rec.hooks)) {
            const matcher = typeof rec.matcher === "string" ? rec.matcher : "";
            for (const h of rec.hooks) {
              if (!h || typeof h !== "object" || Array.isArray(h)) continue;
              const handler = h as Record<string, unknown>;
              if (typeof handler.command !== "string" || !handler.command.trim()) continue;
              idx += 1;
              out.push({
                name: `${bundleName}/${nativeEvent}#${idx}`,
                nativeEvent,
                event: libraryHookEventFromNative(spec.executor, nativeEvent),
                matcher,
                command: handler.command.trim(),
                timeoutSec: normalizeTimeout(handler.timeout),
                managedByRamulus: managed,
              });
            }
          } else if (typeof rec.command === "string" && rec.command.trim()) {
            idx += 1;
            out.push({
              name: `${bundleName}/${nativeEvent}#${idx}`,
              nativeEvent,
              event: libraryHookEventFromNative(spec.executor, nativeEvent),
              matcher: "",
              command: rec.command.trim(),
              timeoutSec: normalizeTimeout(rec.timeout),
              managedByRamulus: managed,
            });
          }
        }
      }
    }
    return out;
  }

  const hooksObj = root.hooks;
  if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return [];
  for (const [nativeEvent, rawList] of Object.entries(hooksObj as Record<string, unknown>)) {
    if (!Array.isArray(rawList)) continue;
    let idx = 0;
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const managed = ownedHashes.has(sha256Hex(JSON.stringify(item)));
      if (Array.isArray(rec.hooks)) {
        const matcher = typeof rec.matcher === "string" ? rec.matcher : "";
        for (const h of rec.hooks) {
          if (!h || typeof h !== "object" || Array.isArray(h)) continue;
          const handler = h as Record<string, unknown>;
          if (typeof handler.command !== "string" || !handler.command.trim()) continue;
          idx += 1;
          out.push({
            name: `${nativeEvent}#${idx}`,
            nativeEvent,
            event: libraryHookEventFromNative(spec.executor, nativeEvent),
            matcher,
            command: handler.command.trim(),
            timeoutSec: normalizeTimeout(handler.timeout),
            managedByRamulus: managed,
          });
        }
      }
    }
  }
  return out;
}

function slugifyName(raw: string): string {
  const s = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "imported";
}

export class NativeSyncService {
  readonly #repo: CommandStore;
  readonly #dataDir: string;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #profileCatalog: ProfileCatalog | undefined;
  readonly #getHostBaseUrl: (() => string | null) | undefined;
  readonly #checkPath: boolean;
  readonly skillStore: SkillStoreService;
  readonly projectSync: ProjectSyncService;
  readonly backups: NativeSyncBackupStore;
  #problems: NativeSyncProblem[] = [];
  readonly #withdrawnInstructions = new Set<string>();
  #lastSyncedAt: number | null = null;
  #queue: Promise<NativeSyncStatus> = Promise.resolve({
    enabled: true,
    projectSync: true,
    lastSyncedAt: null,
    libraryDir: "",
    skillsDir: "",
    sharedSkillsDir: "",
    backupsDir: "",
    backups: [],
    executors: [],
    problems: [],
    projects: [],
  });

  constructor(options: NativeSyncServiceOptions) {
    this.#repo = options.repo;
    this.#dataDir = options.dataDir;
    this.#home = options.home ?? homedir();
    this.#env =
      options.env ??
      (options.home !== undefined ? { ...stripNativeSyncPathEnv(process.env), HOME: options.home } : process.env);
    this.#now = options.now ?? (() => Date.now());
    this.#profileCatalog = options.profileCatalog;
    this.#getHostBaseUrl = options.getHostBaseUrl;
    this.#checkPath = options.checkPath ?? options.home === undefined;
    this.skillStore = options.skillStore ?? new SkillStoreService(this.#dataDir);
    this.backups = new NativeSyncBackupStore(join(this.#dataDir, "library", "backups"));
    this.projectSync = new ProjectSyncService({
      repo: this.#repo,
      skillStore: this.skillStore,
      now: this.#now,
      installed: (spec) => this.isExecutorInstalled(spec),
      backup: (path) => !!this.backups.snapshot([path], "project_write", this.#now())?.paths.includes(path),
    });
  }

  isExecutorInstalled(spec: NativeSyncTargetSpec): boolean {
    return detectInstalledExecutor(spec, this.#home, this.#env, { checkPath: this.#checkPath });
  }

  private isExecutorSyncActive(spec: NativeSyncTargetSpec, settings = this.#repo.librarySettings()): boolean {
    if (!settings.nativeSync.enabled) return false;
    const cfg = settings.nativeSync.executors[spec.executor];
    if (cfg !== undefined) return cfg.enabled;
    return this.isExecutorInstalled(spec);
  }

  private isOwnedSkillSymlink(destPath: string): boolean {
    try {
      const st = lstatSync(destPath);
      if (!st.isSymbolicLink()) return false;
      const target = resolve(dirname(destPath), readlinkSync(destPath));
      return (
        target.startsWith(resolve(this.canonicalSkillsRoot())) || target.startsWith(resolve(this.skillStore.rootDir))
      );
    } catch {
      return false;
    }
  }

  private builtinSkillsAsLibrarySkills(): LibrarySkill[] {
    if (!this.#profileCatalog) return [];
    try {
      return this.#profileCatalog
        .listSkills()
        .filter((s) => s.source === "builtin")
        .map((pkg) => ({
          kind: "skill" as const,
          name: pkg.name,
          description: pkg.description,
          text: pkg.entryMarkdown,
          ...(Object.keys(pkg.references ?? {}).length ? { references: pkg.references } : {}),
          version: pkg.version,
          digest: pkg.digest,
          source: "builtin" as const,
        }));
    } catch {
      return [];
    }
  }

  private canonicalSkillsRoot(): string {
    return join(this.#dataDir, "library", "canonical-skills");
  }

  /** Materializes a Library Skill into Host-owned canonical directory (or live SkillStore dir) for symlink/copy delivery. */
  private materializeCanonicalSkill(
    skill: LibrarySkill,
    revision?: number,
    useLiveStore = false,
  ): { dir: string; hash: string } {
    if (useLiveStore && skill.source !== "builtin") {
      const dir = this.skillStore.ensureMaterialized(skill);
      return { dir, hash: hashDirectory(dir) };
    }
    const dirName = revision && revision > 0 ? `${skill.name}@rev-${revision}` : skill.name;
    const dir = join(this.canonicalSkillsRoot(), dirName);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const front = [
      `name: ${skill.name}`,
      `description: ${JSON.stringify(skill.description)}`,
      ...(skill.disableModelInvocation ? [`disable-model-invocation: true`] : []),
      ...(skill.userInvocable === false ? [`user-invocable: false`] : []),
      ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
    ].join("\n");
    writeFileSync(join(dir, "SKILL.md"), `---\n${front}\n---\n\n${skill.text.trim()}\n`, { mode: 0o600 });
    for (const [rel, body] of Object.entries(skill.references ?? {})) {
      if (rel.includes("..") || rel.startsWith("/") || rel.startsWith("\\")) continue;
      const target = join(dir, "references", rel);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, `${body.trim()}\n`, { mode: 0o600 });
    }
    return { dir, hash: hashDirectory(dir) };
  }

  /** Serialized sync entry point. Safe to call after any Library mutation. */
  scheduleSync(reason = "library_change"): void {
    void this.syncNow(reason).catch((err: unknown) => {
      console.error("[library.nativeSync] background sync failed:", err);
    });
  }

  syncNow(reason = "manual", forceOverwriteIds?: ReadonlySet<string>): Promise<NativeSyncStatus> {
    this.#queue = this.#queue
      .catch(() => this.status())
      .then(() => this.#runSync(reason, forceOverwriteIds ?? new Set()));
    return this.#queue;
  }

  instructionSetPreview(setId: string) {
    return previewInstructionSet(this.#repo, setId, this.#home, this.#env, (spec) => this.isExecutorSyncActive(spec));
  }

  status(): NativeSyncStatus {
    const settings = this.#repo.librarySettings();
    const records = this.#repo.nativeApplied();
    const instructionFiles: NonNullable<NativeSyncStatus["instructionFiles"]> = [];
    if (
      records.some((r) => r.kind === "instruction") &&
      settings.instructionSets.some((s) => s.id === settings.activeInstructionSetId)
    ) {
      previewInstructionSet(
        this.#repo,
        settings.activeInstructionSetId,
        this.#home,
        this.#env,
        (spec) => this.isExecutorSyncActive(spec, settings),
        instructionFiles,
      );
    }
    const applied = records.filter(
      (record) =>
        record.kind !== "instruction" ||
        (!record.meta?.mirrorFile &&
          instructionFiles.some(
            (item) =>
              item.path === record.path &&
              item.setId === record.entryKey &&
              record.executor ===
                (item.workspaceId === null ? item.executor : `ws:${item.workspaceId}:${item.executor}`),
          )),
    );
    const withdrawnInstructionFiles = [...this.#withdrawnInstructions].filter((file) => {
      try {
        const text = readInstructionFile(dirname(file), basename(file));
        mergeInstructionBlock(text, null);
        return !extractMarkerBlock(text ?? "").hasBlock;
      } catch {
        return false;
      }
    });
    const sharedSkillsDir = join(this.#home, ".agents", "skills");
    const executors = NATIVE_SYNC_SPECS.map((spec): NativeSyncStatus["executors"][number] => {
      const cfg = settings.nativeSync.executors[spec.executor];
      const execApplied = applied.filter((r) => r.executor === spec.executor);
      const appliedItems = applied.flatMap((r) => {
        if (
          r.entryKey.startsWith("tool-deny:") ||
          r.entryKey.startsWith("disable:") ||
          r.entryKey.startsWith("perm-allow:")
        )
          return [];
        const shared =
          r.kind === "skill" &&
          (r.executor === "shared-agents" ? spec.readsSharedSkillsDir : spec.project?.readsSharedProjectSkills);
        const key =
          shared && (r.executor === "shared-agents" || r.executor.endsWith(":shared-agents"))
            ? "shared-agents"
            : spec.executor;
        const suffix = `:${key}`;
        const workspaceId =
          r.executor.startsWith("ws:") && r.executor.endsWith(suffix) ? r.executor.slice(3, -suffix.length) : null;
        if (r.executor !== key && !workspaceId) return [];
        return [
          {
            kind: r.kind,
            path: r.path,
            entryId: r.entryId,
            entryKey: r.entryKey,
            workspaceId,
            shared: key === "shared-agents",
            syncedAt: r.syncedAt,
          },
        ];
      });
      const installed = this.isExecutorInstalled(spec);
      const enabled = this.isExecutorSyncActive(spec, settings);
      const gone = !installed && execApplied.length > 0;
      const last = execApplied.reduce<number | null>(
        (acc, r) => (acc === null || r.syncedAt > acc ? r.syncedAt : acc),
        null,
      );
      const delivery: "link" | "copy" =
        cfg?.skillDelivery && cfg.skillDelivery !== "inherit" ? cfg.skillDelivery : settings.nativeSync.skillDelivery;
      const mcpRouterState =
        !spec.mcp || !spec.mcp.supportsHttp
          ? ("unsupported" as const)
          : !settings.mcpRouter.enabled
            ? ("off" as const)
            : execApplied.some((r) => r.kind === "mcp" && r.entryKey === "ramulus")
              ? ("connected" as const)
              : ("direct_only" as const);
      const skillRouterState = !spec.skillsDir
        ? ("unsupported" as const)
        : !settings.skillRouter.enabled
          ? ("off" as const)
          : execApplied.some((r) => r.kind === "skill" && r.entryKey === SKILL_ROUTER_NAME)
            ? ("routed" as const)
            : ("direct_only" as const);
      return {
        executor: spec.executor,
        ...(spec.project?.mcp && installed ? { projectMcpFile: spec.project.mcp.path } : {}),
        enabledKinds: enabled ? spec.supportedKinds.filter((k) => !cfg || cfg.kinds.includes(k)) : [],
        projectKinds: spec.supportedKinds.filter((k) => {
          const p = spec.project;
          return Boolean(
            p &&
              { instruction: p.instructionsFile, skill: p.skillsDir, mcp: p.mcp, profile: p.subagents, hook: p.hooks }[
                k
              ],
          );
        }),
        mcpTransports: spec.mcp
          ? [
              "stdio",
              ...(spec.mcp.supportsHttp ? ["http" as const] : []),
              ...(spec.mcp.supportsSse ? ["sse" as const] : []),
            ]
          : [],
        appliedItems,
        enabled,
        installed,
        gone,
        readsSharedSkills: Boolean(spec.readsSharedSkillsDir),
        hooksDisabled: checkExecutorHooksDisabled(spec, this.#home, this.#env),
        skillDelivery: delivery,
        mcpRouterState,
        skillRouterState,
        supportedKinds: [...spec.supportedKinds],
        appliedCount: execApplied.length,
        lastSyncedAt: last,
        paths: resolveNativeSyncPaths(spec, this.#home, this.#env),
      };
    });
    return {
      supportsAssignment: true,
      supportsBatchEdit: true,
      instructionFiles,
      withdrawnInstructionFiles,
      supportsInstructionSetPreview: true,
      supportsProjectMcpCopy: true,
      supportsInstructionProtection: true,
      enabled: settings.nativeSync.enabled,
      projectSync: settings.nativeSync.projectSync,
      lastSyncedAt: this.#lastSyncedAt,
      libraryDir: join(this.#dataDir, "library"),
      skillsDir: this.skillStore.rootDir,
      sharedSkillsDir,
      backupsDir: this.backups.dir,
      backups: this.backups.list(),
      executors,
      nativeAssets: nativeAssetStatus(settings, this.#env, applied, this.#problems),
      problems: [...this.#problems, ...this.projectSync.problems],
      projects: this.projectSync.listStatuses(applied),
    };
  }

  /**
   * Pulls back manual edits from a Copy-mode skill conflict (`user_modified`) into the Library Skill store
   * and re-syncs all targeted agents so the edit propagates everywhere.
   */
  async takeEdits(problemId: string): Promise<NativeSyncStatus> {
    const problem = this.#problems.find((p) => p.id === problemId);
    if (!problem || problem.kind !== "skill" || !problem.entryId || !existsSync(problem.path)) {
      return this.status();
    }
    const entry = this.#repo.libraryEntry(problem.entryId);
    if (!entry || entry.resource.kind !== "skill") return this.status();
    const stored = this.skillStore.installDirectory(entry.resource.name, problem.path, { link: false });
    const extracted = extractSkillMetadataFromDir(stored.dirPath, {
      name: entry.resource.name,
      description: entry.resource.description,
      version: entry.resource.version,
      routerPolicy: entry.resource.routerPolicy,
    });
    this.#repo.write(() => {
      this.#repo.saveLibraryEntry({
        ...entry,
        resource: {
          ...extracted,
          name: entry.resource.name,
          ...(stored.hasCode ? { hasCode: true } : {}),
          ...(stored.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
        },
        revision: entry.revision + 1,
        updatedAt: this.#now(),
      });
    });
    return this.syncNow(`take_edits:${problemId}`, new Set([problemId]));
  }

  async resolveConflict(
    problemId: string,
    action: "use_ramulus" | "keep_mine" | "import" | "take_edits",
  ): Promise<NativeSyncStatus> {
    const problem = [...this.#problems, ...this.projectSync.problems].find((p) => p.id === problemId);
    if (!problem) return this.status();
    if (problem.workspaceId && problem.instructionIssue) {
      if (action === "keep_mine") {
        preserveProjectFile(this.#repo, problem.workspaceId, projectInstructionPath(this.#repo, problem));
        return this.syncNow("keep_mine");
      }
      if (action !== "use_ramulus" || problem.instructionIssue !== "modified")
        throw new Error("Review the workspace assignments before applying this file.");
      return this.syncNow(`resolve:${problemId}`, new Set([problemId]));
    }

    if (problem.workspaceId && (action === "take_edits" || action === "import"))
      throw new Error("Use project import for workspace files.");
    if (problem.nativeAsset && action !== "use_ramulus") {
      if (action !== "keep_mine") throw new Error("Only existing files and Library copies can be selected");
      const settings = this.#repo.librarySettings();
      const nativeAssets = (settings.nativeAssets ?? []).map((asset) =>
        asset.workspaceId === problem.nativeAsset?.workspaceId &&
        asset.kind === problem.nativeAsset.kind &&
        asset.name === problem.name
          ? { ...asset, executors: asset.executors.filter((id) => id !== problem.executor) }
          : asset,
      );
      this.#repo.write(() => this.#repo.saveLibrarySettings({ ...settings, nativeAssets }));
      return this.syncNow("keep_mine");
    }

    if (action === "take_edits") {
      return this.takeEdits(problemId);
    }

    if (action === "use_ramulus") {
      return this.syncNow(`resolve:${problemId}`, new Set([problemId]));
    }

    if (action === "keep_mine") {
      if (problem.entryId) {
        const entry = this.#repo.libraryEntry(problem.entryId);
        if (entry) {
          const nextTargets = entry.targets.filter((t) =>
            problem.workspaceId
              ? !(t.workspaceId === problem.workspaceId && t.executor === problem.executor)
              : !(t.workspaceId === null && t.executor === problem.executor) &&
                !(t.workspaceId !== null && t.executor === problem.executor && t.mode === "disable"),
          );
          if (JSON.stringify(nextTargets) !== JSON.stringify(entry.targets)) {
            this.#repo.write(() => {
              this.#repo.saveLibraryEntry({
                ...entry,
                targets: nextTargets,
                revision: entry.revision + 1,
                updatedAt: this.#now(),
              });
            });
          }
        }
      } else if (problem.kind === "instruction") {
        // Untick the executor from instructions kind in native sync settings
        const settings = this.#repo.librarySettings();
        const cur = settings.nativeSync.executors[problem.executor];
        if (cur) {
          this.#repo.write(() => {
            this.#repo.saveLibrarySettings({
              ...settings,
              nativeSync: {
                ...settings.nativeSync,
                executors: {
                  ...settings.nativeSync.executors,
                  [problem.executor]: {
                    ...cur,
                    kinds: cur.kinds.filter((k) => k !== "instruction"),
                  },
                },
              },
            });
          });
        }
      }
      return this.syncNow(`keep_mine:${problemId}`);
    }

    // action === "import"
    await this.importNativeItem(problem.executor, problem.kind, problem.name);
    return this.syncNow(`import:${problemId}`);
  }

  async restoreBackup(backupId: string): Promise<NativeSyncStatus> {
    const backup = this.backups.list().find((b) => b.id === backupId);
    if (!backup) throw new Error("Backup not found");
    const targets = [];
    if (
      backup.reason === "project_write" ||
      backup.reason === "workspace-write-block" ||
      backup.reason === "before-restore"
    ) {
      for (const path of backup.paths) {
        const target = this.projectSync.instructionTarget(path);
        if (!target) {
          if (backup.reason === "project_write") throw new Error("Project file is no longer in an available checkout");
          continue;
        }
        readInstructionFile(target.root, target.file);
        targets.push(target);
      }
    }
    this.backups.restore(backupId);
    for (const { workspaceId, file } of targets) {
      const ws = this.#repo.workspace(workspaceId);
      if (!ws) continue;
      preserveProjectFile(this.#repo, workspaceId, join(ws.path, file));
      this.projectSync.dismissFile(workspaceId, file);
    }
    return this.status();
  }

  /** Computes which global & project-synced items are already present on disk via Native Sync and removes duplicates from launch adoption. */
  deduplicateLaunchAdoption(
    executor: ExecutorId,
    workspaceId: string,
    adoption: LibraryAdoption,
    preloaded?: { settings?: ReturnType<CommandStore["librarySettings"]>; entries?: LibraryEntry[] },
  ): { adoption: LibraryAdoption; deduplicated: Array<{ kind: LibraryKind; name: string }> } {
    const settings = preloaded?.settings ?? this.#repo.librarySettings();
    const spec = getNativeSyncSpec(executor);
    if (!spec || !this.isExecutorSyncActive(spec, settings)) {
      return { adoption, deduplicated: [] };
    }
    const applied = this.#repo.nativeApplied(executor);
    const sharedApplied =
      settings.nativeSync.sharedAgentsSkillsDir && spec.readsSharedSkillsDir
        ? this.#repo.nativeApplied("shared-agents")
        : [];
    const projectExecKey = `ws:${workspaceId}:${executor}`;
    const projectAppliedRaw = this.#repo.nativeApplied(projectExecKey);
    const projectSharedRaw = spec.project?.readsSharedProjectSkills
      ? this.#repo.nativeApplied(`ws:${workspaceId}:shared-agents`)
      : [];
    const includeProject =
      settings.nativeSync.projectSync || projectAppliedRaw.length > 0 || projectSharedRaw.length > 0;
    const projectApplied = includeProject ? projectAppliedRaw : [];
    const projectSharedApplied = includeProject ? projectSharedRaw : [];

    if (
      applied.length === 0 &&
      sharedApplied.length === 0 &&
      projectApplied.length === 0 &&
      projectSharedApplied.length === 0
    ) {
      return { adoption, deduplicated: [] };
    }

    const appliedSet = new Set([
      ...applied.map((r) => `${r.kind}:${r.entryKey}`),
      ...sharedApplied.map((r) => `${r.kind}:${r.entryKey}`),
    ]);
    const projectAppliedSet = new Set([
      ...projectApplied.map((r) => `${r.kind}:${r.entryKey}`),
      ...projectSharedApplied.map((r) => `${r.kind}:${r.entryKey}`),
    ]);
    const entries = preloaded?.entries ?? this.#repo.library();
    const deduplicated: Array<{ kind: LibraryKind; name: string }> = [];

    // 1. Skills already synced globally or at project level (direct or via Skill Router)
    const syncedSkillNames = new Set<string>();
    const hasSkillRouter = settings.skillRouter.enabled && appliedSet.has(`skill:${SKILL_ROUTER_NAME}`);
    for (const entry of entries) {
      if (entry.resource.kind !== "skill") continue;
      const res = resolveLibraryTarget(entry, workspaceId, executor);
      if (!res.enabled) continue;
      const { resource } = resolveEntryResource<LibrarySkill>(this.#repo, entry, res);
      const synced =
        res.source === "global"
          ? appliedSet.has(`skill:${resource.name}`) || (hasSkillRouter && isSkillRoutable(resource))
          : res.source === "workspace" && projectAppliedSet.has(`skill:${resource.name}`);
      if (synced) {
        syncedSkillNames.add(resource.name);
        deduplicated.push({ kind: "skill", name: resource.name });
      }
    }
    if (settings.nativeSync.includeBuiltinSkills) {
      for (const skill of adoption.skills) {
        if (skill.source !== "builtin" || syncedSkillNames.has(skill.name)) continue;
        if (appliedSet.has(`skill:${skill.name}`) || (hasSkillRouter && isSkillRoutable(skill))) {
          syncedSkillNames.add(skill.name);
          deduplicated.push({ kind: "skill", name: skill.name });
        }
      }
    }

    // 2. MCP servers already synced globally or at project level (unless they carry Vault secrets not written natively)
    const syncedServerNames = new Set<string>();
    for (const entry of entries) {
      if (entry.resource.kind !== "mcp") continue;
      const res = resolveLibraryTarget(entry, workspaceId, executor);
      if (!res.enabled) continue;
      const { resource } = resolveEntryResource<Extract<LibraryResource, { kind: "mcp" }>>(this.#repo, entry, res);
      if (mcpCarriesVaultSecret(resource.server)) continue;
      const synced =
        res.source === "global"
          ? appliedSet.has(`mcp:${resource.name}`)
          : res.source === "workspace" && projectAppliedSet.has(`mcp:${resource.name}`);
      if (synced) {
        syncedServerNames.add(`ramulus-${resource.name}`);
        deduplicated.push({ kind: "mcp", name: resource.name });
      }
    }

    // 3. Hooks already synced globally or at project level
    const syncedHookIds = new Set<string>();
    for (const entry of entries) {
      if (entry.resource.kind !== "hook") continue;
      const res = resolveLibraryTarget(entry, workspaceId, executor);
      if (!res.enabled) continue;
      const { resource } = resolveEntryResource<LibraryHook>(this.#repo, entry, res);
      const synced =
        res.source === "global"
          ? appliedSet.has(`hook:${entry.id}`)
          : res.source === "workspace" && projectAppliedSet.has(`hook:${entry.id}`);
      if (synced) {
        syncedHookIds.add(entry.id);
        deduplicated.push({ kind: "hook", name: resource.name });
      }
    }

    // 4. Subagents already synced globally or at project level
    const syncedSubagentNames = new Set<string>();
    for (const entry of entries) {
      if (entry.resource.kind !== "profile") continue;
      const res = resolveLibraryTarget(entry, workspaceId, executor);
      if (!res.enabled) continue;
      const { resource } = resolveEntryResource<Extract<LibraryResource, { kind: "profile" }>>(this.#repo, entry, res);
      const synced =
        res.source === "global"
          ? appliedSet.has(`profile:${resource.name}`)
          : res.source === "workspace" && projectAppliedSet.has(`profile:${resource.name}`);
      if (synced) {
        syncedSubagentNames.add(resource.name);
        deduplicated.push({ kind: "profile", name: resource.name });
      }
    }

    // 5. Global & project instructions already written to this executor's native instruction files
    let nextInstructions = adoption.instructions;
    const setId = settings.activeInstructionSetId;
    const globalBody = appliedInstructionBody(applied, setId);
    const projectBody = settings.nativeSync.projectSync ? appliedInstructionBody(projectAppliedRaw, setId) : "";
    if (globalBody || projectBody) {
      for (const entry of entries) {
        if (entry.resource.kind !== "instruction") continue;
        const res = resolveLibraryTarget(entry, workspaceId, executor);
        if (!res.enabled) continue;
        const body = res.source === "global" ? globalBody : res.source === "workspace" ? projectBody : "";
        if (!body) continue;
        const { resource } = resolveEntryResource<LibraryInstruction>(this.#repo, entry, res);
        if ((resource.setId ?? "default") !== setId) continue;
        const base = resolveInstructionText(resource).trim();
        const extra = resource.executorAddenda?.[executor]?.trim();
        const value = (extra ? `${base}\n\n${extra}` : base).trim();
        if (instructionOffset(body, value.replaceAll("\r\n", "\n")) === -1) continue;
        const offset = instructionOffset(nextInstructions, value);
        if (offset === -1) continue;
        nextInstructions = nextInstructions.slice(0, offset) + nextInstructions.slice(offset + value.length + 2);
        if (nextInstructions.endsWith("\n\n")) nextInstructions = nextInstructions.slice(0, -2);
        deduplicated.push({ kind: "instruction", name: resource.name });
      }
    }

    return {
      adoption: {
        ...adoption,
        instructions: nextInstructions,
        skills: adoption.skills.filter((s) => !syncedSkillNames.has(s.name)),
        servers: adoption.servers.filter((s) => !syncedServerNames.has(s.name)),
        hooks: adoption.hooks.filter((h) => !syncedHookIds.has(h.id)),
        ...(adoption.subagents
          ? { subagents: adoption.subagents.filter((sub) => !syncedSubagentNames.has(sub.name)) }
          : {}),
      },
      deduplicated,
    };
  }

  private displayPath(fullPath: string): string {
    const normalizedHome = this.#home.replace(/\/+$/, "");
    if (fullPath === normalizedHome) return "~";
    if (fullPath.startsWith(`${normalizedHome}/`) || fullPath.startsWith(`${normalizedHome}\\`)) {
      return `~${fullPath.slice(normalizedHome.length)}`;
    }
    return fullPath;
  }

  /** Lists all 21 external Agents' machine-global instruction files and native config paths (read-only). */
  listGlobalAgentFiles(): GlobalAgentFileEntry[] {
    const settings = this.#repo.librarySettings();
    const out: GlobalAgentFileEntry[] = [];
    for (const spec of NATIVE_SYNC_SPECS) {
      if (!spec.instructionsFile) continue;
      const filePath = spec.instructionsFile(this.#home, this.#env);
      let exists = false;
      let size: number | null = null;
      let updatedAt: number | null = null;
      let hasRamulusBlock = false;
      if (existsSync(filePath)) {
        try {
          const st = statSync(filePath);
          if (st.isFile()) {
            exists = true;
            size = st.size;
            updatedAt = Math.round(st.mtimeMs);
            if (st.size <= MAX_GLOBAL_FILE_BYTES) {
              hasRamulusBlock = extractMarkerBlock(readFileSync(filePath, "utf8")).hasBlock;
            }
          }
        } catch {
          // ignore unreadable stat
        }
      }
      const rawPaths = resolveNativeSyncPaths(spec, this.#home, this.#env);
      const extraPaths: Record<string, string> = {};
      for (const [k, p] of Object.entries(rawPaths)) {
        if (k !== "instruction" && p) extraPaths[k] = this.displayPath(p);
      }
      out.push({
        executor: spec.executor,
        name: getAgentManifest(spec.executor)?.name ?? spec.executor,
        path: filePath,
        displayPath: this.displayPath(filePath),
        exists,
        size,
        updatedAt,
        hasRamulusBlock,
        nativeSyncEnabled: this.isExecutorSyncActive(spec, settings),
        extraPaths,
      });
    }
    return out;
  }

  /** Reads one external Agent's global native instruction file without mutating anything. */
  readGlobalAgentFile(executor: ExecutorId): GlobalAgentFileContent {
    const spec = getNativeSyncSpec(executor);
    if (!spec?.instructionsFile) throw new Error(`${executor} has no global instructions file`);
    const filePath = spec.instructionsFile(this.#home, this.#env);
    if (!existsSync(filePath)) {
      return {
        executor,
        path: filePath,
        displayPath: this.displayPath(filePath),
        exists: false,
        text: "",
        size: 0,
        hasRamulusBlock: false,
      };
    }
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error(`Global instructions path is not a regular file: ${filePath}`);
    if (st.size > MAX_GLOBAL_FILE_BYTES) {
      throw new Error(`Global instructions file exceeds ${MAX_GLOBAL_FILE_BYTES} bytes`);
    }
    const text = readFileSync(filePath, "utf8");
    return {
      executor,
      path: filePath,
      displayPath: this.displayPath(filePath),
      exists: true,
      text,
      size: Buffer.byteLength(text, "utf8"),
      hasRamulusBlock: extractMarkerBlock(text).hasBlock,
    };
  }

  /** Explicitly saves user-edited content to one external Agent's global native instruction file (with pre-write backup). */
  saveGlobalAgentFile(executor: ExecutorId, text: string): GlobalAgentFileContent {
    const spec = getNativeSyncSpec(executor);
    if (!spec?.instructionsFile) throw new Error(`${executor} has no global instructions file`);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_GLOBAL_FILE_BYTES) {
      throw new Error(`Global instructions content exceeds ${MAX_GLOBAL_FILE_BYTES} bytes`);
    }
    const filePath = spec.instructionsFile(this.#home, this.#env);
    const now = this.#now();
    if (existsSync(filePath)) {
      this.backups.snapshot([filePath], `global-file-edit:${executor}`, now);
    }
    writeAtomic(filePath, text);
    return {
      executor,
      path: filePath,
      displayPath: this.displayPath(filePath),
      exists: true,
      text,
      size: bytes,
      hasRamulusBlock: extractMarkerBlock(text).hasBlock,
    };
  }

  /** Explicitly writes/updates the Ramulus marker block in one Agent's global instruction file from active Global Library instructions. */
  private globalBlockContent(executor: ExecutorId, existing: string | null) {
    const spec = getNativeSyncSpec(executor);
    if (!spec?.instructionsFile) throw new Error(`${executor} has no global instructions file`);
    const settings = this.#repo.librarySettings();
    const activeSetId = settings.activeInstructionSetId;
    const entries = this.#repo.library();
    const activeInstrs = entries
      .flatMap((e) => {
        if (e.resource.kind !== "instruction") return [];
        const target = resolveLibraryTarget(e, null, executor);
        if (!target.enabled) return [];
        const { resource } = resolveEntryResource<LibraryInstruction>(this.#repo, e, target);
        if ((resource.setId ?? "default") !== activeSetId) return [];
        return [{ resource }];
      })
      .sort((a, b) => a.resource.order - b.resource.order);

    const body = activeInstrs
      .map(({ resource }) => {
        const baseText = resolveInstructionText(resource);
        const addendum = resource.executorAddenda?.[executor]?.trim();
        return addendum ? `${baseText.trim()}\n\n${addendum}` : baseText.trim();
      })
      .filter(Boolean)
      .join("\n\n");

    if (!body.trim()) {
      throw new Error("No Global Library instructions enabled for this Agent");
    }

    const merged = mergeMarkerBlock(existing, body, {
      ...(spec.instructionsNewFileHeader ? { newFileHeader: spec.instructionsNewFileHeader } : {}),
    });
    if (merged.nextContent === null) throw new Error("No content to write");
    return merged.nextContent;
  }

  writeGlobalAgentFileBlock(executor: ExecutorId): GlobalAgentFileContent {
    const before = this.readGlobalAgentFile(executor);
    const next = this.globalBlockContent(executor, before.exists ? before.text : null);
    if (before.exists) this.backups.snapshot([before.path], `global-write-block:${executor}`, this.#now());
    writeAtomic(before.path, next);
    return this.readGlobalAgentFile(executor);
  }

  reviewGlobalAgentFile(executor: ExecutorId, change: GlobalFileChange): GlobalFileResult | null {
    const before = this.readGlobalAgentFile(executor);
    const text = change.text ?? this.globalBlockContent(executor, before.exists ? before.text : null);
    const size = Buffer.byteLength(text, "utf8");
    if (size > MAX_GLOBAL_FILE_BYTES) throw new Error("Global instructions too large");
    const version = createHash("sha256")
      .update(JSON.stringify([before, change.text === undefined, text]))
      .digest("hex");
    if (change.version !== undefined && version !== change.version) return null;
    if (before.exists && before.text === text) return { result: "unchanged", before, after: before, version };
    const proposed = { ...before, text, exists: true, size, hasRamulusBlock: extractMarkerBlock(text).hasBlock };
    if (change.version === undefined) return { result: "preview", version, before, after: proposed };
    if (before.exists) this.backups.snapshot([before.path], `global-file-edit:${executor}`, this.#now());
    const current = this.readGlobalAgentFile(executor);
    if (current.exists !== before.exists || current.text !== before.text) return null;
    writeAtomic(before.path, text);
    const after = this.readGlobalAgentFile(executor);
    if (!after.exists || after.text !== text) throw new Error("Verify the global instructions on disk");
    return { result: "applied", before, after, version };
  }

  /** Read-only scan of all 21 external Agents' native config files and directories (never mutates, secrets redacted). */
  async scanNativeInventory(): Promise<NativeInventorySnapshot> {
    const now = this.#now();
    const entries = this.#repo.library();
    const applied = this.#repo.nativeApplied();
    const appliedMap = new Map(applied.map((r) => [recordId(r.executor, r.kind, r.entryKey), r]));
    const libByKindName = new Map<string, string>();
    for (const e of entries) {
      libByKindName.set(`${e.resource.kind}:${e.resource.name}`, e.id);
      const slug = slugifyName(e.resource.name);
      if (slug && !libByKindName.has(`${e.resource.kind}:${slug}`)) {
        libByKindName.set(`${e.resource.kind}:${slug}`, e.id);
      }
    }
    const lookupLibraryEntryId = (kind: LibrarySyncKind, name: string): string | null =>
      libByKindName.get(`${kind}:${name}`) ?? libByKindName.get(`${kind}:${slugifyName(name)}`) ?? null;
    const builtinSkillNames = new Set(this.builtinSkillsAsLibrarySkills().map((s) => s.name));
    const items: NativeInventoryItem[] = [];

    for (const spec of NATIVE_SYNC_SPECS) {
      // 1. Instructions
      if (spec.instructionsFile) {
        const p = spec.instructionsFile(this.#home, this.#env);
        if (existsSync(p)) {
          try {
            const raw = readFileSync(p, "utf8");
            const parsed = extractMarkerBlock(raw);
            if (parsed.outsideText.trim() || parsed.hasBlock) {
              items.push({
                executor: spec.executor,
                kind: "instruction",
                name: `${spec.executor}-instructions`,
                path: p,
                summary: (parsed.outsideText.trim() || parsed.blockBody || "").split("\n")[0]?.slice(0, 120) ?? "",
                managedByRamulus: parsed.hasBlock && !parsed.outsideText.trim(),
                libraryEntryId: lookupLibraryEntryId("instruction", `${spec.executor}-instructions`),
                meta: {
                  bytes: String(Buffer.byteLength(raw, "utf8")),
                  hasRamulusBlock: String(parsed.hasBlock),
                  fingerprint: sha256Hex(raw.replaceAll("\r\n", "\n")),
                },
              });
            }
          } catch {
            // ignore unreadable file
          }
        }
      }

      // 2. MCP servers (redacted: name + transport + command/url only; no env/header values!)
      if (spec.mcp) {
        const p = spec.mcp.path(this.#home, this.#env);
        if (existsSync(p)) {
          try {
            if (spec.mcp.format === "codex-toml" || spec.mcp.format === "grok-toml") {
              const raw = readFileSync(p, "utf8");
              for (const srv of listCodexMcpServers(raw)) {
                items.push({
                  executor: spec.executor,
                  kind: "mcp",
                  name: srv.name,
                  path: p,
                  summary: srv.summary,
                  managedByRamulus: appliedMap.has(recordId(spec.executor, "mcp", srv.name)),
                  libraryEntryId: lookupLibraryEntryId("mcp", srv.name),
                  meta: { transport: srv.transport },
                });
              }
            } else if (spec.mcp.format === "goose-yaml" || spec.mcp.format === "hermes-yaml") {
              const raw = readFileSync(p, "utf8");
              const yamlEntries =
                spec.mcp.format === "hermes-yaml" ? listHermesMcpServers(raw) : listGooseMcpExtensions(raw);
              for (const srv of yamlEntries) {
                items.push({
                  executor: spec.executor,
                  kind: "mcp",
                  name: srv.name,
                  path: p,
                  summary: srv.summary,
                  managedByRamulus: appliedMap.has(recordId(spec.executor, "mcp", srv.name)),
                  libraryEntryId: lookupLibraryEntryId("mcp", srv.name),
                  meta: { transport: srv.transport },
                });
              }
            } else {
              const obj = readJsonObject(p);
              const container = obj?.[mcpContainerKey(spec.mcp.format)];
              if (container && typeof container === "object" && !Array.isArray(container)) {
                for (const [name, rawDef] of Object.entries(container as Record<string, unknown>)) {
                  if (!rawDef || typeof rawDef !== "object") continue;
                  const def = rawDef as Record<string, unknown>;
                  const url =
                    typeof def.url === "string"
                      ? def.url
                      : typeof def.httpUrl === "string"
                        ? def.httpUrl
                        : typeof def.serverUrl === "string"
                          ? def.serverUrl
                          : null;
                  const cmd = Array.isArray(def.command)
                    ? def.command.join(" ")
                    : typeof def.command === "string"
                      ? def.command
                      : null;
                  const transport = url ? (def.type === "sse" ? "sse" : "http") : "stdio";
                  items.push({
                    executor: spec.executor,
                    kind: "mcp",
                    name,
                    path: p,
                    summary: url ?? cmd ?? transport,
                    managedByRamulus: appliedMap.has(recordId(spec.executor, "mcp", name)),
                    libraryEntryId: lookupLibraryEntryId("mcp", name),
                    meta: { transport },
                  });
                }
              }
            }
          } catch {
            // ignore unreadable config
          }
        }
      }

      // 3. Skills (primary skillsDir + any legacy extraSkillsDirs, deduplicated by name)
      const skillDirs: string[] = [];
      if (spec.skillsDir) skillDirs.push(spec.skillsDir(this.#home, this.#env));
      if (spec.extraSkillsDirs) skillDirs.push(...spec.extraSkillsDirs(this.#home, this.#env));
      const seenSkillNames = new Set<string>();
      for (const dir of skillDirs) {
        if (!existsSync(dir)) continue;
        try {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith(".") || seenSkillNames.has(entry.name)) continue;
            const full = join(dir, entry.name);
            const skillMd = join(full, "SKILL.md");
            if (!existsSync(skillMd)) continue;
            seenSkillNames.add(entry.name);
            const raw = readFileSync(skillMd, "utf8");
            const { data } = parseFrontmatter(raw);
            const desc = typeof data.description === "string" ? data.description : "";
            const skillMeta: Record<string, string> = {};
            if (LEGACY_RAMULUS_SKILLS.has(entry.name)) skillMeta.legacyRamulusSkill = "true";
            if (builtinSkillNames.has(entry.name)) skillMeta.builtinSkill = "true";
            const managed = appliedMap.has(recordId(spec.executor, "skill", entry.name));
            let homeOriginEligible = false;
            if (!managed && !this.isOwnedSkillSymlink(full)) {
              try {
                const st = lstatSync(full);
                homeOriginEligible = st.isDirectory();
              } catch {
                homeOriginEligible = false;
              }
            }
            items.push({
              executor: spec.executor,
              kind: "skill",
              name: entry.name,
              path: full,
              summary: desc || entry.name,
              managedByRamulus: managed,
              libraryEntryId: lookupLibraryEntryId("skill", entry.name),
              ...(homeOriginEligible ? { homeOriginEligible: true } : {}),
              ...(Object.keys(skillMeta).length > 0 ? { meta: skillMeta } : {}),
            });
          }
        } catch {
          // ignore unreadable dir
        }
      }

      // 4. Hooks
      if (spec.hooks) {
        const hookPath = spec.hooks.path(this.#home, this.#env);
        const ownedHashes = new Set(
          applied.filter((r) => r.executor === spec.executor && r.kind === "hook").map((r) => r.hash),
        );
        try {
          for (const h of scanHooksFile(spec, hookPath, ownedHashes)) {
            const matchedLib = entries.find(
              (e) =>
                e.resource.kind === "hook" &&
                e.resource.command === h.command &&
                (!h.event || e.resource.event === h.event),
            );
            items.push({
              executor: spec.executor,
              kind: "hook",
              name: h.name,
              path: hookPath,
              summary: [h.nativeEvent, h.matcher, h.command].filter(Boolean).join(" · ").slice(0, 160),
              managedByRamulus: h.managedByRamulus,
              libraryEntryId: matchedLib?.id ?? null,
              meta: {
                nativeEvent: h.nativeEvent,
                ...(h.event ? { event: h.event } : {}),
                ...(h.matcher ? { matcher: h.matcher } : {}),
                timeout: String(h.timeoutSec),
              },
            });
          }
        } catch {
          // ignore unreadable hooks config
        }
      }

      // 5. Subagents (Profiles)
      if (spec.subagents) {
        const dir = spec.subagents.dir(this.#home, this.#env);
        if (existsSync(dir)) {
          try {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (!entry.isFile() || !entry.name.endsWith(spec.subagents.ext)) continue;
              const name = entry.name.slice(0, -spec.subagents.ext.length);
              const full = join(dir, entry.name);
              const raw = readFileSync(full, "utf8");
              let desc = name;
              if (spec.subagents.ext.endsWith(".md")) {
                const { data } = parseFrontmatter(raw);
                if (typeof data.description === "string" && data.description.trim()) desc = data.description.trim();
              } else {
                const m = /^\s*description\s*=\s*"([^"]+)"/m.exec(raw);
                if (m?.[1]) desc = m[1];
              }
              items.push({
                executor: spec.executor,
                kind: "profile",
                name,
                path: full,
                summary: desc,
                managedByRamulus: appliedMap.has(recordId(spec.executor, "profile", name)),
                libraryEntryId: lookupLibraryEntryId("profile", name),
                meta: { fingerprint: sha256Hex(raw.replaceAll("\r\n", "\n")) },
              });
            }
          } catch {
            // ignore unreadable dir
          }
        }
      }
    }

    // Cross-Agent shared ~/.agents/skills directory (portable standard across Codex, Antigravity, Goose, etc.)
    const sharedSkillsDir = join(this.#home, ".agents", "skills");
    if (existsSync(sharedSkillsDir)) {
      try {
        for (const entry of readdirSync(sharedSkillsDir, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const full = join(sharedSkillsDir, entry.name);
          const skillMd = join(full, "SKILL.md");
          if (!existsSync(skillMd)) continue;
          const raw = readFileSync(skillMd, "utf8");
          const { data } = parseFrontmatter(raw);
          const desc = typeof data.description === "string" ? data.description : "";
          const sharedSkillMeta: Record<string, string> = {};
          if (LEGACY_RAMULUS_SKILLS.has(entry.name)) sharedSkillMeta.legacyRamulusSkill = "true";
          if (builtinSkillNames.has(entry.name)) sharedSkillMeta.builtinSkill = "true";
          const managedShared = appliedMap.has(recordId("shared-agents", "skill", entry.name));
          let homeOriginEligible = false;
          if (!managedShared && !this.isOwnedSkillSymlink(full)) {
            try {
              homeOriginEligible = lstatSync(full).isDirectory();
            } catch {
              homeOriginEligible = false;
            }
          }
          items.push({
            executor: "shared-agents",
            kind: "skill",
            name: entry.name,
            path: full,
            summary: desc || entry.name,
            managedByRamulus: managedShared,
            libraryEntryId: lookupLibraryEntryId("skill", entry.name),
            ...(homeOriginEligible ? { homeOriginEligible: true } : {}),
            ...(Object.keys(sharedSkillMeta).length > 0 ? { meta: sharedSkillMeta } : {}),
          });
        }
      } catch {
        // ignore unreadable shared dir
      }
    }

    markNativeSkillVariants(items, entries, this.skillStore.rootDir);
    return { scannedAt: now, items, plugins: this.scanNativePlugins() };
  }

  /** Read-only scan of native plugins installed directly in Claude Code, Codex, or Pi. */
  scanNativePlugins(): NativePluginInventoryItem[] {
    const out: NativePluginInventoryItem[] = [];

    // 1. Claude Code: ~/.claude/plugins/installed_plugins.json & ~/.claude/settings.json enabledPlugins
    const claudeRoot = this.#env.CLAUDE_CONFIG_DIR?.trim() || join(this.#home, ".claude");
    const claudeSettings = readJsonObject(join(claudeRoot, "settings.json"));
    const enabledMap =
      claudeSettings?.enabledPlugins && typeof claudeSettings.enabledPlugins === "object"
        ? (claudeSettings.enabledPlugins as Record<string, unknown>)
        : {};
    const installedClaude = readJsonObject(join(claudeRoot, "plugins", "installed_plugins.json"));
    const claudePluginsRaw =
      installedClaude?.plugins && typeof installedClaude.plugins === "object"
        ? (installedClaude.plugins as Record<string, unknown>)
        : {};
    const seenClaude = new Set<string>();
    for (const [key, val] of Object.entries(claudePluginsRaw)) {
      seenClaude.add(key);
      const first = Array.isArray(val)
        ? (val[0] as Record<string, unknown> | undefined)
        : (val as Record<string, unknown> | undefined);
      const version = typeof first?.version === "string" ? first.version : null;
      const installPath = typeof first?.installPath === "string" ? first.installPath : join(claudeRoot, "plugins");
      let importSource: string | null = null;
      if (typeof first?.installPath === "string" && first.installPath.trim()) {
        try {
          if (existsSync(first.installPath) && statSync(first.installPath).isDirectory()) {
            importSource = first.installPath;
          }
        } catch {
          importSource = null;
        }
      }
      out.push({
        format: "claude",
        name: key,
        version,
        path: installPath,
        enabled: enabledMap[key] !== false,
        managedByRamulus: false,
        description: `Claude Code plugin (${key})`,
        importSource,
      });
    }
    for (const [key, enabled] of Object.entries(enabledMap)) {
      if (seenClaude.has(key)) continue;
      out.push({
        format: "claude",
        name: key,
        version: null,
        path: join(claudeRoot, "settings.json"),
        enabled: enabled === true,
        managedByRamulus: false,
        description: `Claude Code plugin (${key})`,
        importSource: null,
      });
    }

    // 2. Codex: ~/.codex/plugins/<name>
    const codexPluginsDir = join(this.#env.CODEX_HOME?.trim() || join(this.#home, ".codex"), "plugins");
    if (existsSync(codexPluginsDir)) {
      try {
        for (const d of readdirSync(codexPluginsDir, { withFileTypes: true })) {
          if (!d.isDirectory() || d.name.startsWith(".")) continue;
          const full = join(codexPluginsDir, d.name);
          const manifest =
            readJsonObject(join(full, ".codex-plugin", "plugin.json")) ?? readJsonObject(join(full, "plugin.json"));
          out.push({
            format: "codex",
            name: (typeof manifest?.name === "string" && manifest.name) || d.name,
            version: typeof manifest?.version === "string" ? manifest.version : null,
            path: full,
            enabled: true,
            managedByRamulus: false,
            description: typeof manifest?.description === "string" ? manifest.description : `Codex plugin (${d.name})`,
            importSource: full,
          });
        }
      } catch {
        // ignore
      }
    }

    // 3. Pi: ~/.pi/agent/settings.json packages
    const piDir = this.#env.PI_CODING_AGENT_DIR?.trim() || join(this.#home, ".pi", "agent");
    const piSettings = readJsonObject(join(piDir, "settings.json"));
    if (Array.isArray(piSettings?.packages)) {
      for (const pkg of piSettings.packages) {
        const name =
          typeof pkg === "string"
            ? pkg
            : typeof (pkg as { source?: unknown })?.source === "string"
              ? String((pkg as { source: string }).source)
              : null;
        if (!name) continue;
        let importSource: string | null = null;
        const trimmed = name.trim();
        if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(trimmed)) {
          importSource = trimmed;
        } else if (trimmed.startsWith("git:")) {
          const rest = trimmed.slice(4).trim();
          importSource = rest.includes("://") ? rest : `https://${rest}`;
        } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[@:/#].*)?$/.test(trimmed)) {
          importSource = trimmed;
        } else if (!trimmed.startsWith("npm:")) {
          const candidate = trimmed.startsWith("~/") ? join(this.#home, trimmed.slice(2)) : resolve(piDir, trimmed);
          try {
            if (existsSync(candidate) && statSync(candidate).isDirectory()) {
              importSource = candidate;
            }
          } catch {
            importSource = null;
          }
        }
        out.push({
          format: "pi",
          name,
          version: null,
          path: join(piDir, "settings.json"),
          enabled: true,
          managedByRamulus: false,
          description: `Pi package (${name})`,
          importSource,
        });
      }
    }

    return out;
  }

  /** Imports one discovered native item safely into Ramulus Library (never mutating the source file). */
  async importNativeItem(
    executor: NativeInventorySource,
    kind: LibrarySyncKind,
    name: string,
    options?: { targetExecutors?: readonly ExecutorId[] | undefined },
  ): Promise<{ entryId: string }> {
    const res = this.#importNativeOne(executor, kind, name, options);
    if (res.forceIds.size > 0) {
      await this.syncNow("native_import", res.forceIds);
    }
    return { entryId: res.entryId };
  }

  /** Imports multiple discovered native items in one batch and runs Native Sync at most once at the end. */
  async importNativeBatch(items: readonly NativeImportItemSpec[]): Promise<NativeImportBatchResult> {
    const imported: Array<{ entryId: string; kind: LibrarySyncKind; name: string }> = [];
    const skipped: Array<{ kind: LibrarySyncKind; name: string; reason: string }> = [];
    const forceIds = new Set<string>();

    for (const item of items) {
      try {
        const res = this.#importNativeOne(item.executor, item.kind, item.name, {
          targetExecutors: item.targetExecutors,
        });
        imported.push({ entryId: res.entryId, kind: item.kind, name: res.resourceName });
        for (const fid of res.forceIds) forceIds.add(fid);
      } catch (err) {
        skipped.push({
          kind: item.kind,
          name: item.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let status: NativeSyncStatus | null = null;
    if (forceIds.size > 0) {
      status = await this.syncNow("native_import", forceIds);
    }
    return { imported, skipped, status };
  }

  #importNativeOne(
    executor: NativeInventorySource,
    kind: LibrarySyncKind,
    name: string,
    options?: { targetExecutors?: readonly ExecutorId[] | undefined },
  ): { entryId: string; resourceName: string; forceIds: Set<string> } {
    const now = this.#now();

    let resource: LibraryResource;
    let sourcePath = "";

    if (executor === "shared-agents") {
      if (kind !== "skill") throw new Error("Shared ~/.agents/skills only supports importing skills");
      sourcePath = join(this.#home, ".agents", "skills", name);
      const real = resolve(sourcePath);
      const { pkg, issues } = loadSkillDirectory(real, "library");
      if (pkg) {
        resource = {
          kind: "skill",
          name: pkg.name,
          description: pkg.description,
          text: pkg.entryMarkdown,
          ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
          version: pkg.version,
          digest: pkg.digest,
          source: "library",
        };
      } else {
        const skillMd = join(real, "SKILL.md");
        if (!existsSync(skillMd)) {
          throw new Error(issues.map((i) => i.message).join("; ") || "Skill directory missing SKILL.md");
        }
        const raw = readFileSync(skillMd, "utf8");
        const { data, body } = parseFrontmatter(raw);
        resource = {
          kind: "skill",
          name: slugifyName(typeof data.name === "string" ? data.name : name),
          description: (typeof data.description === "string" && data.description.trim()) || name,
          text: body.trim() || raw.trim(),
          source: "library",
        };
      }
    } else {
      const spec = getNativeSyncSpec(executor);
      if (!spec) throw new Error(`Unsupported executor: ${executor}`);

      if (kind === "instruction") {
        if (!spec.instructionsFile) throw new Error(`${executor} has no instructions file`);
        sourcePath = spec.instructionsFile(this.#home, this.#env);
        const raw = readFileSync(sourcePath, "utf8");
        const parsed = extractMarkerBlock(raw);
        const text = (parsed.outsideText.trim() || parsed.blockBody || "").trim();
        if (!text) throw new Error("Instructions file is empty");
        resource = {
          kind: "instruction",
          name: `${executor} instructions`,
          order: 10,
          text,
          setId: this.#repo.librarySettings().activeInstructionSetId,
        };
      } else if (kind === "skill") {
        const candidateDirs = [
          ...(spec.skillsDir ? [spec.skillsDir(this.#home, this.#env)] : []),
          ...(spec.extraSkillsDirs ? spec.extraSkillsDirs(this.#home, this.#env) : []),
        ];
        const firstCandidateDir = candidateDirs[0];
        if (!firstCandidateDir) throw new Error(`${executor} has no skills directory`);
        sourcePath =
          candidateDirs.map((d) => join(d, name)).find((p) => existsSync(join(p, "SKILL.md"))) ??
          join(firstCandidateDir, name);
        const real = resolve(sourcePath);
        const { pkg, issues } = loadSkillDirectory(real, "library");
        if (pkg) {
          resource = {
            kind: "skill",
            name: pkg.name,
            description: pkg.description,
            text: pkg.entryMarkdown,
            ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
            version: pkg.version,
            digest: pkg.digest,
            source: "library",
          };
        } else {
          const skillMd = join(real, "SKILL.md");
          if (!existsSync(skillMd)) {
            throw new Error(issues.map((i) => i.message).join("; ") || "Skill directory missing SKILL.md");
          }
          const raw = readFileSync(skillMd, "utf8");
          const { data, body } = parseFrontmatter(raw);
          resource = {
            kind: "skill",
            name: slugifyName(typeof data.name === "string" ? data.name : name),
            description: (typeof data.description === "string" && data.description.trim()) || name,
            text: body.trim() || raw.trim(),
            source: "library",
          };
        }
      } else if (kind === "mcp") {
        if (!spec.mcp) throw new Error(`${executor} has no MCP config`);
        sourcePath = spec.mcp.path(this.#home, this.#env);
        const server = parseMcpFromNativeFile(sourcePath, spec.mcp.format, name);
        if (!server) throw new Error(`Could not import MCP server "${name}" from ${sourcePath}`);
        resource = { kind: "mcp", name: slugifyName(name), server };
      } else if (kind === "hook") {
        if (!spec.hooks) throw new Error(`${executor} has no hooks config`);
        sourcePath = spec.hooks.path(this.#home, this.#env);
        const found = scanHooksFile(spec, sourcePath, new Set()).find((h) => h.name === name);
        if (!found) throw new Error(`Hook "${name}" not found in ${sourcePath}`);
        if (!found.event) {
          throw new Error(`Native hook event "${found.nativeEvent}" is not mapped to a Ramulus Hook event`);
        }
        const matcher = sanitizeImportedHookMatcher(found.event, found.matcher);
        const displayName = `${executor} ${found.nativeEvent}${matcher ? ` (${matcher})` : ""}`.slice(0, 100);
        resource = {
          kind: "hook",
          name: displayName,
          event: found.event,
          command: found.command,
          matcher,
          timeout: found.timeoutSec,
        };
      } else if (kind === "profile") {
        if (!spec.subagents) throw new Error(`${executor} has no subagents directory`);
        sourcePath = join(spec.subagents.dir(this.#home, this.#env), `${name}${spec.subagents.ext}`);
        const raw = readFileSync(sourcePath, "utf8");
        resource = importNativeSubagent(raw, slugifyName(name), spec.subagents.ext.endsWith(".toml"));
      } else {
        throw new Error(`Importing native ${kind} is not supported directly`);
      }
    }

    const entryId = newId("lib");
    if (resource.kind === "skill" && sourcePath && existsSync(sourcePath)) {
      // Check before installDirectory swaps the existing folder, not just at DB commit.
      if (
        this.#repo
          .library()
          .some((e) => e.resource.kind === "skill" && e.resource.name.toLowerCase() === resource.name.toLowerCase())
      )
        throw new Error(`A Library entry with this name already exists: ${resource.name}`);
      const stored = this.skillStore.installDirectory(resource.name, sourcePath, { link: false });
      resource = {
        ...resource,
        ...(stored.hasCode ? { hasCode: true } : {}),
        ...(stored.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
      };
    }

    // Security invariant: Hooks always import with zero targets and require explicit approval.
    // For skills discovered only in shared `~/.agents/skills`, expand to installed shared-skill readers
    // (mirroring `handOverNativeSkills`) so bringing them in keeps them active in those agents.
    const resolvedTargetSet = new Set<ExecutorId>();
    if (kind !== "hook") {
      for (const ex of options?.targetExecutors ?? []) {
        resolvedTargetSet.add(ex);
      }
      if (executor === "shared-agents" && kind === "skill") {
        for (const s of NATIVE_SYNC_SPECS) {
          if (s.readsSharedSkillsDir && this.isExecutorInstalled(s)) resolvedTargetSet.add(s.executor);
        }
      }
    }
    const initialTargets: Array<{ workspaceId: null; executor: ExecutorId }> = [...resolvedTargetSet].map((ex) => ({
      workspaceId: null,
      executor: ex,
    }));

    this.#repo.write(() => {
      const clash = this.#repo
        .library()
        .some(
          (e) => e.resource.kind === resource.kind && e.resource.name.toLowerCase() === resource.name.toLowerCase(),
        );
      if (clash) throw new Error(`A Library entry with this name already exists: ${resource.name}`);
      this.#repo.saveLibraryEntry({
        id: entryId,
        resource,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        origin:
          executor === "shared-agents"
            ? {
                kind: "local_dir",
                path: sourcePath,
                fetchedAt: now,
              }
            : {
                kind: "native_import",
                executor,
                sourcePath,
                importedAt: now,
              },
        targets: initialTargets,
      });
    });

    const forceIds = new Set<string>();
    if (initialTargets.length > 0) {
      for (const target of initialTargets) {
        forceIds.add(`${kind}:${target.executor}:${resource.name}`);
        if (name !== resource.name) {
          forceIds.add(`${kind}:${target.executor}:${name}`);
        }
      }
      if (kind === "skill") {
        forceIds.add(`skill:shared-agents:${resource.name}`);
      }
    }
    return { entryId, resourceName: resource.name, forceIds };
  }

  /**
   * "Manage in Ramulus" (Hand Over): moves unmanaged native skill folders into `<dataDir>/library/skills/<name>/`,
   * aggregates duplicate copies of the same skill across multiple agents into a single entry,
   * records `homeOrigin` so removing can offer "Put back", targets all originating agents, and immediately syncs back.
   */
  async handOverNativeSkills(
    items: ReadonlyArray<{ executor: NativeInventorySource; name: string }>,
  ): Promise<{ handedOver: Array<{ entryId: string; name: string; homeOrigin: string }>; status: NativeSyncStatus }> {
    const now = this.#now();
    const handedOver: Array<{ entryId: string; name: string; homeOrigin: string }> = [];

    // Group passed occurrences by canonical skill slug so identical skills across multiple agents hand over cleanly as one.
    const resolveSkillPath = (item: { executor: NativeInventorySource; name: string }): string => {
      if (item.executor === "shared-agents") {
        return join(this.#home, ".agents", "skills", item.name);
      }
      const spec = getNativeSyncSpec(item.executor);
      if (!spec) return "";
      const dirs = [
        ...(spec.skillsDir ? [spec.skillsDir(this.#home, this.#env)] : []),
        ...(spec.extraSkillsDirs ? spec.extraSkillsDirs(this.#home, this.#env) : []),
      ];
      return dirs.map((d) => join(d, item.name)).find((p) => existsSync(join(p, "SKILL.md"))) ?? "";
    };

    type ResolvedItem = {
      executor: NativeInventorySource;
      name: string;
      srcPath: string;
      isSymlink: boolean;
    };
    const grouped = new Map<string, ResolvedItem[]>();
    for (const item of items) {
      const srcPath = resolveSkillPath(item);
      if (!srcPath || !existsSync(join(srcPath, "SKILL.md"))) continue;
      if (this.isOwnedSkillSymlink(srcPath)) continue;
      let isSymlink = false;
      try {
        isSymlink = lstatSync(srcPath).isSymbolicLink();
      } catch {
        continue;
      }
      const key = slugifyName(item.name);
      const list = grouped.get(key) ?? [];
      if (!list.some((x) => x.executor === item.executor && x.srcPath === srcPath)) {
        list.push({ executor: item.executor, name: item.name, srcPath, isSymlink });
      }
      grouped.set(key, list);
    }

    for (const group of grouped.values()) {
      // Prefer a real (non-symlink) directory, favoring ~/.agents/skills if present
      const canonical =
        group.find((g) => !g.isSymlink && g.executor === "shared-agents") ??
        group.find((g) => !g.isSymlink) ??
        group[0];
      if (!canonical) continue;

      const meta = extractSkillMetadataFromDir(canonical.srcPath, { name: slugifyName(canonical.name) });
      const slug = slugifyName(meta.name || canonical.name);
      const clash = this.#repo.library().some((e) => e.resource.kind === "skill" && e.resource.name === slug);
      if (clash) continue;

      const moved = this.skillStore.moveFromNative(slug, canonical.srcPath);

      // Clean duplicate copies of this same skill in sibling agents in the group so syncNow links them cleanly
      const seenCleaned = new Set<string>([resolve(canonical.srcPath)]);
      for (const dup of group) {
        const resolvedDup = resolve(dup.srcPath);
        if (seenCleaned.has(resolvedDup)) continue;
        seenCleaned.add(resolvedDup);
        if (!existsSync(dup.srcPath) || this.isOwnedSkillSymlink(dup.srcPath)) continue;
        try {
          if (lstatSync(dup.srcPath).isSymbolicLink()) {
            unlinkSync(dup.srcPath);
          } else {
            rmSync(dup.srcPath, { recursive: true, force: true });
          }
        } catch {
          // Non-fatal: syncNow will surface any remaining clash cleanly
        }
      }

      const resource: LibrarySkill = {
        ...meta,
        name: slug,
        ...(moved.hasCode ? { hasCode: true } : {}),
        ...(moved.assetFiles.length ? { assetFiles: moved.assetFiles } : {}),
      };

      // Union all originating executors (expanding shared-agents to installed shared-skills readers)
      const targetSet = new Set<ExecutorId>();
      for (const member of group) {
        if (member.executor === "shared-agents") {
          for (const s of NATIVE_SYNC_SPECS) {
            if (s.readsSharedSkillsDir && this.isExecutorInstalled(s)) targetSet.add(s.executor);
          }
        } else {
          targetSet.add(member.executor);
        }
      }
      const targetExecutors = [...targetSet];

      const entryId = newId("lib");
      this.#repo.write(() => {
        this.#repo.saveLibraryEntry({
          id: entryId,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          homeOrigin: { executor: canonical.executor, path: canonical.srcPath },
          origin:
            canonical.executor === "shared-agents"
              ? { kind: "local_dir", path: canonical.srcPath, fetchedDigest: moved.dirDigest, fetchedAt: now }
              : { kind: "native_import", executor: canonical.executor, sourcePath: canonical.srcPath, importedAt: now },
          resource,
          targets: targetExecutors.map((executor) => ({ workspaceId: null, executor })),
        });
      });
      handedOver.push({ entryId, name: slug, homeOrigin: canonical.srcPath });
    }

    const status = await this.syncNow("hand_over");
    return { handedOver, status };
  }

  /**
   * Withdraws any Ramulus-managed native symlinks/copies for a removed Skill and optionally restores its folder
   * back to `entry.homeOrigin.path` ("Put back").
   */
  async putBackSkillOnRemove(
    entry: LibraryEntry,
    putBack: boolean,
  ): Promise<{ restored: boolean; path: string | null }> {
    if (entry.resource.kind !== "skill") return { restored: false, path: null };
    const name = entry.resource.name;
    // First withdraw our symlinks/copies from native directories so the destination is clear
    const applied = this.#repo.nativeApplied().filter((r) => r.kind === "skill" && r.entryKey === name);
    for (const rec of applied) {
      if (existsSync(rec.path)) {
        try {
          if (this.isOwnedSkillSymlink(rec.path)) {
            unlinkSync(rec.path);
          } else {
            const st = lstatSync(rec.path);
            if (st.isDirectory() && hashDirectory(rec.path) === rec.hash) {
              rmSync(rec.path, { recursive: true, force: true });
            }
          }
        } catch {
          // ignore
        }
      }
      this.#repo.deleteNativeApplied(rec.id);
    }

    if (putBack && entry.homeOrigin?.path) {
      const res = this.skillStore.putBackToNative(name, entry.homeOrigin.path);
      return { restored: res.restored, path: res.restored ? entry.homeOrigin.path : null };
    }
    this.skillStore.removeSkillDir(name);
    return { restored: false, path: null };
  }

  /** Safely deletes unmanaged native items discovered in "In your agents" (backing up config files first). */
  async removeFoundNativeItems(
    items: ReadonlyArray<{ executor: NativeInventorySource; kind: LibrarySyncKind; name: string }>,
  ): Promise<{ removed: number; skipped: number }> {
    const now = this.#now();
    const applied = this.#repo.nativeApplied();
    const appliedSet = new Set(applied.map((r) => recordId(r.executor, r.kind, r.entryKey)));
    let removed = 0;
    let skipped = 0;

    for (const item of items) {
      if (appliedSet.has(recordId(item.executor, item.kind, item.name))) {
        skipped++;
        continue;
      }
      if (item.executor === "shared-agents") {
        if (item.kind !== "skill") {
          skipped++;
          continue;
        }
        const dir = join(this.#home, ".agents", "skills", item.name);
        if (!existsSync(dir) || this.isOwnedSkillSymlink(dir)) {
          skipped++;
          continue;
        }
        rmSync(dir, { recursive: true, force: true });
        removed++;
        continue;
      }
      const spec = getNativeSyncSpec(item.executor);
      if (!spec) {
        skipped++;
        continue;
      }
      if (item.kind === "skill") {
        const dirs = [
          ...(spec.skillsDir ? [spec.skillsDir(this.#home, this.#env)] : []),
          ...(spec.extraSkillsDirs ? spec.extraSkillsDirs(this.#home, this.#env) : []),
        ];
        const target = dirs.map((d) => join(d, item.name)).find((p) => existsSync(p));
        if (!target || this.isOwnedSkillSymlink(target)) {
          skipped++;
          continue;
        }
        rmSync(target, { recursive: true, force: true });
        removed++;
      } else if (item.kind === "profile" && spec.subagents) {
        const file = join(spec.subagents.dir(this.#home, this.#env), `${item.name}${spec.subagents.ext}`);
        if (!existsSync(file)) {
          skipped++;
          continue;
        }
        this.backups.snapshot([file], `remove-found:${item.executor}:${item.name}`, now);
        rmSync(file, { force: true });
        removed++;
      } else if (item.kind === "mcp" && spec.mcp) {
        const filePath = spec.mcp.path(this.#home, this.#env);
        if (!existsSync(filePath)) {
          skipped++;
          continue;
        }
        this.backups.snapshot([filePath], `remove-found:${item.executor}:${item.name}`, now);
        if (spec.mcp.format === "codex-toml" || spec.mcp.format === "grok-toml") {
          const raw = readFileSync(filePath, "utf8");
          const next = removeCodexMcpSection(raw, item.name);
          if (next !== raw) {
            writeAtomic(filePath, next);
            removed++;
          } else {
            skipped++;
          }
        } else if (spec.mcp.format === "goose-yaml" || spec.mcp.format === "hermes-yaml") {
          const raw = readFileSync(filePath, "utf8");
          const next =
            spec.mcp.format === "hermes-yaml"
              ? removeHermesMcpYaml(raw, item.name)
              : removeGooseMcpYaml(raw, item.name);
          if (next !== raw) {
            writeAtomic(filePath, next);
            removed++;
          } else {
            skipped++;
          }
        } else {
          const config = readJsonConfig(filePath);
          const key = mcpContainerKey(spec.mcp.format);
          const container = config?.root[key] as Record<string, unknown> | undefined;
          if (config && container && Object.hasOwn(container, item.name)) {
            delete container[item.name];
            writeAtomic(filePath, config.serialize());
            removed++;
          } else {
            skipped++;
          }
        }
      } else {
        skipped++;
      }
    }

    return { removed, skipped };
  }

  // ── Core Sync Engine ──

  async #runSync(reason: string, forceOverwriteIds: ReadonlySet<string>): Promise<NativeSyncStatus> {
    this.#withdrawnInstructions.clear();
    const now = this.#now();
    const settings = this.#repo.librarySettings();
    const entries = this.#repo.library();
    const problems: NativeSyncProblem[] = [];

    syncNativeAssets({
      repo: this.#repo,
      settings,
      home: this.#home,
      env: this.#env,
      backups: this.backups,
      problems,
      now,
      force: forceOverwriteIds,
      active: (id) => {
        const spec = getNativeSyncSpec(id);
        return !!spec && this.isExecutorSyncActive(spec, settings);
      },
    });

    // Safety guard: never strip existing native entries silently during startup/auto sync when the Library is empty.
    if (entries.length === 0 && (reason.startsWith("startup") || reason.startsWith("auto"))) {
      this.#problems = problems;
      if (settings.nativeAssets?.length) this.projectSync.syncAllWorkspaces();
      this.#lastSyncedAt = now;
      return this.status();
    }

    const touchedPaths = new Set<string>();
    const backedUpInPass = new Set<string>();

    const ensureBackup = (filePath: string) => {
      if (backedUpInPass.has(filePath)) return;
      backedUpInPass.add(filePath);
      if (existsSync(filePath)) touchedPaths.add(filePath);
    };

    // Pre-collect paths we may modify so we make one clean backup snapshot for this sync pass.
    for (const spec of NATIVE_SYNC_SPECS) {
      const active = this.isExecutorSyncActive(spec, settings);
      const existingApplied = this.#repo.nativeApplied(spec.executor);
      if (!active && existingApplied.length === 0) continue;
      // Instructions take their own verified snapshot immediately before mutation.
      if (spec.mcp) ensureBackup(spec.mcp.path(this.#home, this.#env));
      if (spec.hooks) ensureBackup(spec.hooks.path(this.#home, this.#env));
    }
    if (touchedPaths.size > 0) {
      this.backups.snapshot([...touchedPaths], reason, now);
    }

    const hostBaseUrl = this.#getHostBaseUrl?.() ?? null;
    const computerLiveEnabled = this.#repo.computerSettings?.()?.live?.enabled ?? false;
    const builtinSkills =
      settings.nativeSync.enabled && settings.nativeSync.includeBuiltinSkills
        ? this.builtinSkillsAsLibrarySkills().filter(
            (s) =>
              isBuiltinSkillEnabled(s.name, settings.builtinSkills) &&
              (s.name !== "ramulus-computer-live" || computerLiveEnabled),
          )
        : [];

    // Step 1: Sync shared `~/.agents/skills` BEFORE per-executor skills so `readsSharedSkillsDir` agents avoid duplicates!
    const sharedDir = join(this.#home, ".agents", "skills");
    const sharedApplied = this.#repo.nativeApplied("shared-agents");
    const sharedAppliedByKey = new Map(sharedApplied.map((r) => [r.entryKey, r]));
    const sharedWanted: Array<{ entryId: string | null; resource: LibrarySkill; revision: number; isLive: boolean }> =
      [];
    if (settings.nativeSync.enabled && settings.nativeSync.sharedAgentsSkillsDir) {
      const seenSharedNames = new Set<string>();
      for (const entry of entries) {
        if (entry.disabled || entry.offHere || entry.resource.kind !== "skill") continue;
        const globalTargets = entry.targets.filter(
          (t) => !t.executor.startsWith("@profile/") && t.workspaceId === null && (t.mode ?? "enable") !== "disable",
        );
        if (globalTargets.length === 0) continue;
        const distinctPins = new Set(globalTargets.map((t) => t.pinnedRevision ?? 0));
        const sharedPin = distinctPins.size === 1 ? ([...distinctPins][0] ?? 0) : 0;
        const resolved = resolveEntryResource<LibrarySkill>(this.#repo, entry, { pinnedRevision: sharedPin });
        const isLive = sharedPin === 0 || sharedPin === entry.revision;
        seenSharedNames.add(resolved.resource.name);
        sharedWanted.push({ entryId: entry.id, resource: resolved.resource, revision: resolved.revision, isLive });
      }
      for (const builtin of builtinSkills) {
        if (seenSharedNames.has(builtin.name)) continue;
        seenSharedNames.add(builtin.name);
        sharedWanted.push({ entryId: null, resource: builtin, revision: 0, isLive: false });
      }
    }
    const sharedWantedNames = new Set(sharedWanted.map((item) => item.resource.name));
    for (const prev of sharedApplied) {
      if (sharedWantedNames.has(prev.entryKey)) continue;
      if (existsSync(prev.path)) {
        try {
          if (this.isOwnedSkillSymlink(prev.path)) {
            unlinkSync(prev.path);
          } else {
            const st = lstatSync(prev.path);
            if (st.isDirectory() && hashDirectory(prev.path) === prev.hash) {
              rmSync(prev.path, { recursive: true, force: true });
            }
          }
        } catch {
          // ignore
        }
      }
      this.#repo.deleteNativeApplied(prev.id);
    }
    if (sharedWanted.length > 0) {
      mkdirSync(sharedDir, { recursive: true });
      for (const { entryId, resource, revision, isLive } of sharedWanted) {
        const { dir: srcDir, hash } = this.materializeCanonicalSkill(resource, revision, isLive);
        const dest = join(sharedDir, resource.name);
        const prev = sharedAppliedByKey.get(resource.name);
        let destExists = false;
        let isOurLink = false;
        try {
          const st = lstatSync(dest);
          destExists = true;
          if (st.isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === resolve(srcDir)) {
            isOurLink = true;
          }
        } catch {
          destExists = false;
        }
        if (destExists && !isOurLink) {
          if (!prev) continue;
          try {
            if (this.isOwnedSkillSymlink(dest)) {
              unlinkSync(dest);
              destExists = false;
            } else {
              const st = lstatSync(dest);
              if (st.isDirectory() && hashDirectory(dest) === prev.hash) {
                rmSync(dest, { recursive: true, force: true });
                destExists = false;
              } else {
                continue;
              }
            }
          } catch {
            continue;
          }
        }
        if (!destExists) {
          if (settings.nativeSync.skillDelivery === "copy") copySkillDirFiltered(srcDir, dest);
          else {
            try {
              symlinkSync(srcDir, dest, process.platform === "win32" ? "junction" : "dir");
            } catch {
              copySkillDirFiltered(srcDir, dest);
            }
          }
        }
        this.#repo.saveNativeApplied({
          id: recordId("shared-agents", "skill", resource.name),
          executor: "shared-agents",
          kind: "skill",
          entryKey: resource.name,
          entryId,
          path: dest,
          hash,
          syncedAt: now,
        });
      }
    }

    // Step 2: Sync each external executor
    for (const spec of NATIVE_SYNC_SPECS) {
      const cfg = settings.nativeSync.executors[spec.executor];
      const execEnabled = this.isExecutorSyncActive(spec, settings);
      const kindEnabled = (k: LibrarySyncKind) => execEnabled && (cfg?.kinds ?? spec.supportedKinds).includes(k);
      const applied = this.#repo.nativeApplied(spec.executor);
      const appliedById = new Map(applied.map((r) => [r.id, r]));

      if (!execEnabled && applied.length === 0) continue;

      // 1. Instructions
      if (spec.instructionsFile) {
        this.#syncInstructions(
          spec,
          entries,
          settings.activeInstructionSetId,
          kindEnabled("instruction"),
          appliedById,
          problems,
          forceOverwriteIds,
          now,
        );
      }

      // 2. MCP servers
      if (spec.mcp) {
        this.#syncMcp(
          spec,
          entries,
          kindEnabled("mcp"),
          settings.mcpRouter.enabled,
          hostBaseUrl,
          appliedById,
          problems,
          forceOverwriteIds,
          now,
        );
      }

      // 3. Skills (deduplicates against ~/.agents/skills when spec.readsSharedSkillsDir && !skillRouter.enabled)
      if (spec.skillsDir) {
        const delivery =
          cfg?.skillDelivery && cfg.skillDelivery !== "inherit" ? cfg.skillDelivery : settings.nativeSync.skillDelivery;
        const skipSharedNames =
          settings.nativeSync.sharedAgentsSkillsDir && spec.readsSharedSkillsDir && !settings.skillRouter.enabled
            ? sharedWantedNames
            : new Set<string>();
        this.#syncSkills(
          spec,
          entries,
          builtinSkills,
          kindEnabled("skill"),
          delivery,
          settings.skillRouter,
          skipSharedNames,
          appliedById,
          problems,
          forceOverwriteIds,
          now,
        );
      }

      // 4. Hooks
      if (spec.hooks) {
        this.#syncHooks(spec, entries, kindEnabled("hook"), appliedById, problems, forceOverwriteIds, now);
      }

      // 5. Subagents (Profiles)
      if (spec.subagents) {
        this.#syncSubagents(spec, entries, kindEnabled("profile"), appliedById, problems, forceOverwriteIds, now);
      }
    }

    // Step 3: Workspace / Project-level native materialization (+ .git/info/exclude)
    if (settings.nativeSync.projectSync || this.#repo.nativeApplied().some((r) => r.executor.startsWith("ws:"))) {
      try {
        this.projectSync.syncAllWorkspaces({
          forceOverwriteIds,
          withdrawn: this.#withdrawnInstructions,
          backup: (file) => !!this.backups.snapshot([file], "project_write", now)?.paths.includes(file),
        });
      } catch {
        // never abort global sync on an individual workspace error
      }
    }

    this.#problems = problems;
    this.#lastSyncedAt = now;
    return this.status();
  }

  #syncInstructions(
    spec: NativeSyncTargetSpec,
    entries: readonly LibraryEntry[],
    activeSetId: string,
    enabled: boolean,
    appliedById: Map<string, NativeAppliedRecord>,
    problems: NativeSyncProblem[],
    forceOverwriteIds: ReadonlySet<string>,
    now: number,
  ) {
    if (!spec.instructionsFile) return;
    const filePath = spec.instructionsFile(this.#home, this.#env);
    const id = recordId(spec.executor, "instruction", activeSetId);
    const prev = [...appliedById.values()].find((r) => r.kind === "instruction");

    const activeInstrs: LibraryInstruction[] = [];
    if (enabled) {
      for (const entry of entries) {
        if (entry.resource.kind !== "instruction") continue;
        const target = resolveLibraryTarget(entry, null, spec.executor);
        if (!target.enabled) continue;
        const { resource } = resolveEntryResource<LibraryInstruction>(this.#repo, entry, target);
        if ((resource.setId ?? "default") !== activeSetId) continue;
        activeInstrs.push(resource);
      }
      activeInstrs.sort((a, b) => a.order - b.order);
    }

    const body = activeInstrs
      .map((resource) => {
        const baseText = resolveInstructionText(resource);
        const addendum = resource.executorAddenda?.[spec.executor]?.trim();
        return addendum ? `${baseText.trim()}\n\n${addendum}` : baseText.trim();
      })
      .filter(Boolean)
      .join("\n\n");

    if (!body && !prev) return;
    const problem = (code: "io_error" | "user_modified", message: string, problemId: string) => {
      problems.push({
        id: problemId,
        executor: spec.executor,
        kind: "instruction",
        entryId: null,
        name: basename(filePath),
        path: filePath,
        code,
        message,
        detectedAt: now,
      });
    };
    const read = () => readInstructionFile(dirname(filePath), basename(filePath));
    let merged: ReturnType<typeof mergeInstructionBlock>;
    try {
      const existingText = read();
      merged = mergeInstructionBlock(existingText, body, {
        ...(spec.instructionsNewFileHeader ? { newFileHeader: spec.instructionsNewFileHeader } : {}),
      });
      const { blockBody } = extractMarkerBlock(existingText ?? "");
      const hash = blockBody === null ? null : sha256Hex(blockBody);
      const edited = prev ? prev.hash !== hash : hash !== null;
      const problemId = `instr:${spec.executor}:${sha256Hex(JSON.stringify([filePath, existingText, body]))}`;
      if (edited && hash !== merged.blockHash && !forceOverwriteIds.has(problemId)) {
        problem("user_modified", "The instruction block changed on disk. Review the latest contents.", problemId);
        return;
      }
      if (merged.nextContent !== existingText) {
        if (merged.nextContent && Buffer.byteLength(merged.nextContent) > MAX_INSTRUCTION_BYTES)
          throw new Error("Instructions too large");
        if (
          existingText !== null &&
          !this.backups.snapshot([filePath], `global-write-block:${spec.executor}`, now)?.paths.includes(filePath)
        ) {
          problem("io_error", "Could not back up the original instruction file.", problemId);
          return;
        }
        if (read() !== existingText) throw new Error("File changed");
        if (merged.nextContent === null) rmSync(filePath);
        else writeAtomic(filePath, merged.nextContent);
        if (read() !== merged.nextContent) throw new Error("File changed");
        if (prev && hash === prev.hash && !merged.blockHash) this.#withdrawnInstructions.add(filePath);
      }
    } catch {
      problem("io_error", "The instruction file could not be read or written safely.", `instr:${spec.executor}:io`);
      return;
    }
    if (!merged.blockHash) {
      if (prev) this.#repo.deleteNativeApplied(prev.id);
      return;
    }
    if (prev && prev.id !== id) this.#repo.deleteNativeApplied(prev.id);
    if (merged.blockHash) {
      this.#repo.saveNativeApplied({
        id,
        executor: spec.executor,
        kind: "instruction",
        entryKey: activeSetId,
        entryId: null,
        path: filePath,
        hash: merged.blockHash,
        syncedAt: now,
      });
    }
  }

  #syncMcp(
    spec: NativeSyncTargetSpec,
    entries: readonly LibraryEntry[],
    enabled: boolean,
    mcpRouterEnabled: boolean,
    hostBaseUrl: string | null,
    appliedById: Map<string, NativeAppliedRecord>,
    problems: NativeSyncProblem[],
    forceOverwriteIds: ReadonlySet<string>,
    now: number,
  ) {
    const mcpSpec = spec.mcp;
    if (!mcpSpec) return;
    const filePath = mcpSpec.path(this.#home, this.#env);
    const allPrevMcp = [...appliedById.values()].filter((r) => r.kind === "mcp");
    const prevRecords = allPrevMcp.filter((r) => !r.entryKey.startsWith("tool-deny:"));
    const prevToolDenyRecords = allPrevMcp.filter((r) => r.entryKey.startsWith("tool-deny:"));
    const prevByKey = new Map(prevRecords.map((r) => [r.entryKey, r]));

    const wanted: Array<{ entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "mcp" }> }> = [];
    if (enabled) {
      for (const entry of entries) {
        if (entry.resource.kind !== "mcp") continue;
        const target = resolveLibraryTarget(entry, null, spec.executor);
        if (!target.enabled) continue;
        const { resource } = resolveEntryResource<Extract<LibraryResource, { kind: "mcp" }>>(this.#repo, entry, target);
        wanted.push({ entry, resource });
      }
    }

    // Decide direct vs router entries
    const directEntries: Array<{ key: string; entryId: string | null; server: LibraryMcp; overrideUrl?: string }> = [];
    const routedEntries: typeof wanted = [];
    for (const item of wanted) {
      const { entry: e, resource } = item;
      const srv = resolveEffectiveMcpServer(resource.server);
      if (srv.transport === "sse" && !mcpSpec.supportsSse && !(mcpRouterEnabled && hostBaseUrl)) {
        problems.push({
          id: `mcp:${spec.executor}:${resource.name}:transport`,
          executor: spec.executor,
          kind: "mcp",
          entryId: e.id,
          name: resource.name,
          path: filePath,
          code: "unsupported_transport",
          message: `${spec.executor} does not support SSE transport for MCP server "${resource.name}" (enable MCP Router to bridge automatically)`,
          detectedAt: now,
        });
        continue;
      }
      if (mcpRouterEnabled && hostBaseUrl && mcpSpec.supportsHttp && (srv.routerPolicy ?? "shared") === "shared") {
        routedEntries.push(item);
      } else {
        const proxyUrl =
          hostBaseUrl && (srv.transport === "http" || srv.transport === "sse") && srv.oauth
            ? `${hostBaseUrl}/mcp/proxy/${encodeURIComponent(e.id)}`
            : undefined;
        if (!proxyUrl && !mcpSpec.supportsEnvPlaceholder && mcpUsesEnvPlaceholders(srv)) {
          problems.push({
            id: `mcp:${spec.executor}:${resource.name}:env`,
            executor: spec.executor,
            kind: "mcp",
            entryId: e.id,
            name: resource.name,
            path: filePath,
            code: "missing_env_syntax",
            message: `${spec.executor} does not support \${ENV} placeholder syntax for MCP server "${resource.name}" (enable MCP Router to bridge automatically)`,
            detectedAt: now,
          });
          continue;
        }
        directEntries.push({
          key: resource.name,
          entryId: e.id,
          server: srv,
          ...(proxyUrl ? { overrideUrl: proxyUrl } : {}),
        });
      }
    }

    if (routedEntries.length > 0 && hostBaseUrl) {
      directEntries.push({
        key: "ramulus",
        entryId: null,
        server: { transport: "http", url: `${hostBaseUrl}/mcp/router/${spec.executor}`, bearerTokenEnv: null },
        overrideUrl: `${hostBaseUrl}/mcp/router/${spec.executor}`,
      });
    }

    const wantedKeys = new Set(directEntries.map((d) => d.key));

    // Format 1: Codex / Grok Build TOML
    if (mcpSpec.format === "codex-toml" || mcpSpec.format === "grok-toml") {
      if (directEntries.length === 0 && prevRecords.length === 0) return;
      let content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
      const original = content;

      // Withdraw removed entries
      for (const prev of prevRecords) {
        if (wantedKeys.has(prev.entryKey)) continue;
        const cur = extractCodexMcpSection(content, prev.entryKey);
        if (cur && sha256Hex(cur) === prev.hash) {
          content = removeCodexMcpSection(content, prev.entryKey);
        }
        this.#repo.deleteNativeApplied(prev.id);
      }

      // Upsert desired entries
      const renderToml = mcpSpec.format === "grok-toml" ? renderGrokMcpSection : renderCodexMcpSection;
      for (const item of directEntries) {
        const rendered = renderToml(item.key, item.server, {
          ...(item.overrideUrl ? { overrideUrl: item.overrideUrl } : {}),
        });
        const renderedHash = sha256Hex(rendered);
        const existingSection = extractCodexMcpSection(content, item.key);
        const prev = prevByKey.get(item.key);
        const probId = `mcp:${spec.executor}:${item.key}`;
        if (existingSection && !prev && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "mcp",
            entryId: item.entryId,
            name: item.key,
            path: filePath,
            code: "user_owned_clash",
            message: `User-owned MCP "${item.key}" already exists in ${filePath}; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        if (existingSection && prev && sha256Hex(existingSection) !== prev.hash && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "mcp",
            entryId: item.entryId,
            name: item.key,
            path: filePath,
            code: "user_modified",
            message: `MCP "${item.key}" in ${filePath} was edited manually; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        content = upsertCodexMcpSection(content, item.key, rendered);
        this.#repo.saveNativeApplied({
          id: recordId(spec.executor, "mcp", item.key),
          executor: spec.executor,
          kind: "mcp",
          entryKey: item.key,
          entryId: item.entryId,
          path: filePath,
          hash: renderedHash,
          syncedAt: now,
        });
      }

      content = formatConfigText(original, content);
      if (content !== original) {
        if (!content.trim() && !existsSync(filePath)) return;
        writeAtomic(filePath, content);
      }
      return;
    }

    // Format 2: Goose YAML (`extensions:`) & Hermes YAML (`mcp_servers:`)
    if (mcpSpec.format === "goose-yaml" || mcpSpec.format === "hermes-yaml") {
      if (directEntries.length === 0 && prevRecords.length === 0) return;
      const isHermes = mcpSpec.format === "hermes-yaml";
      const extractEntry = isHermes ? extractHermesMcpEntry : extractGooseExtensionEntry;
      const isInsideManaged = isHermes ? isInsideHermesManagedBlock : isInsideGooseManagedBlock;
      const removeEntry = isHermes ? removeHermesMcpYaml : removeGooseMcpYaml;
      const renderEntry = isHermes ? renderHermesMcpEntry : renderGooseExtensionEntry;
      const mergeYaml = isHermes ? mergeHermesMcpYaml : mergeGooseConfigYaml;
      const insertManual = isHermes ? insertHermesManualEntry : insertGooseManualEntry;

      const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
      let baseYaml = existing;
      const manualWithdrawnSnippets: string[] = [];

      // Withdraw removed entries (preserving manually modified ones outside the managed block)
      for (const prev of prevRecords) {
        if (wantedKeys.has(prev.entryKey)) continue;
        if (existing) {
          const cur = extractEntry(existing, prev.entryKey);
          if (cur && sha256Hex(cur) !== prev.hash && isInsideManaged(existing, prev.entryKey)) {
            manualWithdrawnSnippets.push(cur);
          }
        }
        this.#repo.deleteNativeApplied(prev.id);
      }

      const managedSnippets: string[] = [];
      const toSave: Array<{ item: (typeof directEntries)[number]; hash: string }> = [];

      for (const item of directEntries) {
        const rendered = renderEntry(item.key, item.server, {
          ...(item.overrideUrl ? { overrideUrl: item.overrideUrl } : {}),
        });
        const renderedHash = sha256Hex(rendered);
        const existingEntry = existing ? extractEntry(existing, item.key) : null;
        const prev = prevByKey.get(item.key);
        const probId = `mcp:${spec.executor}:${item.key}`;

        if (existingEntry && !prev && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "mcp",
            entryId: item.entryId,
            name: item.key,
            path: filePath,
            code: "user_owned_clash",
            message: `User-owned MCP "${item.key}" already exists in ${filePath}; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        if (existingEntry && prev && sha256Hex(existingEntry) !== prev.hash && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "mcp",
            entryId: item.entryId,
            name: item.key,
            path: filePath,
            code: "user_modified",
            message: `MCP "${item.key}" in ${filePath} was edited manually; skipped overwrite.`,
            detectedAt: now,
          });
          if (existing && isInsideManaged(existing, item.key)) {
            managedSnippets.push(existingEntry);
          }
          continue;
        }
        if (existingEntry && baseYaml && (!existing || !isInsideManaged(existing, item.key))) {
          baseYaml = removeEntry(baseYaml, item.key);
        }
        managedSnippets.push(rendered);
        toSave.push({ item, hash: renderedHash });
      }

      let next = mergeYaml(baseYaml, managedSnippets.join("\n"));
      for (const snippet of manualWithdrawnSnippets) {
        next = insertManual(next, snippet);
      }

      if (next !== null) next = formatConfigText(existing, next);
      if (next !== existing) {
        if (next === null || !next.trim()) {
          if (existsSync(filePath)) rmSync(filePath, { force: true });
        } else {
          writeAtomic(filePath, next);
        }
      }

      for (const { item, hash } of toSave) {
        this.#repo.saveNativeApplied({
          id: recordId(spec.executor, "mcp", item.key),
          executor: spec.executor,
          kind: "mcp",
          entryKey: item.key,
          entryId: item.entryId,
          path: filePath,
          hash,
          syncedAt: now,
        });
      }
      return;
    }

    // Format 3: JSON formats (claude, opencode, gemini, standard, agy)
    if (directEntries.length === 0 && prevRecords.length === 0 && prevToolDenyRecords.length === 0) return;
    const config = readJsonConfig(filePath);
    if (!config) {
      problems.push({
        id: `mcp:${spec.executor}:parse`,
        executor: spec.executor,
        kind: "mcp",
        entryId: null,
        name: spec.executor,
        path: filePath,
        code: "unsupported_format",
        message: `Unable to parse ${filePath} (not a valid JSON object); skipped write.`,
        detectedAt: now,
      });
      return;
    }

    const { root } = config;
    const containerKey = mcpContainerKey(mcpSpec.format);
    const existingContainer = root[containerKey];
    const container: Record<string, unknown> =
      existingContainer && typeof existingContainer === "object" && !Array.isArray(existingContainer)
        ? { ...(existingContainer as Record<string, unknown>) }
        : {};
    let changed = false;

    for (const prev of prevRecords) {
      if (wantedKeys.has(prev.entryKey)) continue;
      const cur = container[prev.entryKey];
      if (cur !== undefined && sha256Hex(JSON.stringify(cur)) === prev.hash) {
        delete container[prev.entryKey];
        changed = true;
      }
      this.#repo.deleteNativeApplied(prev.id);
    }

    for (const item of directEntries) {
      const formatted = formatJsonMcpEntry(mcpSpec.format, item.server, {
        executor: spec.executor,
        ...(item.overrideUrl ? { overrideUrl: item.overrideUrl } : {}),
        supportsDisabledTools: mcpSpec.supportsDisabledTools,
        supportsStartupTimeout: mcpSpec.supportsStartupTimeout,
        supportsEnvPlaceholder: mcpSpec.supportsEnvPlaceholder,
      });
      const formattedHash = sha256Hex(JSON.stringify(formatted));
      const cur = container[item.key];
      const prev = prevByKey.get(item.key);
      const probId = `mcp:${spec.executor}:${item.key}`;

      if (cur !== undefined && !prev && !forceOverwriteIds.has(probId)) {
        problems.push({
          id: probId,
          executor: spec.executor,
          kind: "mcp",
          entryId: item.entryId,
          name: item.key,
          path: filePath,
          code: "user_owned_clash",
          message: `User-owned MCP "${item.key}" already exists in ${filePath}; skipped overwrite.`,
          detectedAt: now,
        });
        continue;
      }
      if (cur !== undefined && prev && sha256Hex(JSON.stringify(cur)) !== prev.hash && !forceOverwriteIds.has(probId)) {
        problems.push({
          id: probId,
          executor: spec.executor,
          kind: "mcp",
          entryId: item.entryId,
          name: item.key,
          path: filePath,
          code: "user_modified",
          message: `MCP "${item.key}" in ${filePath} was edited manually; skipped overwrite.`,
          detectedAt: now,
        });
        continue;
      }
      if (!cur || sha256Hex(JSON.stringify(cur)) !== formattedHash) {
        container[item.key] = formatted;
        changed = true;
      }
      this.#repo.saveNativeApplied({
        id: recordId(spec.executor, "mcp", item.key),
        executor: spec.executor,
        kind: "mcp",
        entryKey: item.key,
        entryId: item.entryId,
        path: filePath,
        hash: formattedHash,
        syncedAt: now,
      });
    }

    // OpenCode disabledTools: top-level `tools["<server>_<tool>"] = false` in opencode.json
    if (mcpSpec.format === "opencode") {
      const desiredDeny = new Map<string, string | null>();
      for (const item of directEntries) {
        if (!item.entryId) continue;
        for (const tool of item.server.disabledTools ?? []) {
          desiredDeny.set(`${item.key}_${tool}`, item.entryId);
        }
      }
      const existingTools = root.tools;
      const toolsObj: Record<string, unknown> =
        existingTools && typeof existingTools === "object" && !Array.isArray(existingTools)
          ? { ...(existingTools as Record<string, unknown>) }
          : {};
      let toolsChanged = false;
      for (const prev of prevToolDenyRecords) {
        const toolKey = prev.entryKey.slice("tool-deny:".length);
        if (desiredDeny.has(toolKey)) continue;
        if (toolsObj[toolKey] === false) {
          delete toolsObj[toolKey];
          toolsChanged = true;
        }
        this.#repo.deleteNativeApplied(prev.id);
      }
      for (const [toolKey, entryId] of desiredDeny) {
        if (toolsObj[toolKey] !== false) {
          toolsObj[toolKey] = false;
          toolsChanged = true;
        }
        const entryKey = `tool-deny:${toolKey}`;
        this.#repo.saveNativeApplied({
          id: recordId(spec.executor, "mcp", entryKey),
          executor: spec.executor,
          kind: "mcp",
          entryKey,
          entryId,
          path: filePath,
          hash: sha256Hex("false"),
          syncedAt: now,
        });
      }
      if (toolsChanged) {
        if (Object.keys(toolsObj).length > 0) root.tools = toolsObj;
        else delete root.tools;
        changed = true;
      }
    }

    if (changed) {
      if (Object.keys(container).length > 0) root[containerKey] = container;
      else delete root[containerKey];
      writeAtomic(filePath, config.serialize());
    }

    // Claude Code disabledTools: `permissions.deny` entries (`mcp__<server>__<tool>`) in ~/.claude/settings.json
    if (mcpSpec.format === "claude" && spec.hooks) {
      const settingsPath = spec.hooks.path(this.#home, this.#env);
      const desiredDeny = new Map<string, string | null>();
      for (const item of directEntries) {
        if (!item.entryId) continue;
        for (const tool of item.server.disabledTools ?? []) {
          desiredDeny.set(`mcp__${item.key}__${tool}`, item.entryId);
        }
      }
      this.#syncClaudePermissionList(settingsPath, "deny", "mcp", "tool-deny:", desiredDeny, prevToolDenyRecords, now);
    }
  }

  /** Safely adds/withdraws Ramulus-tracked rules inside Claude Code's settings.json `permissions.{allow|deny}` without touching user rules. */
  #syncClaudePermissionList(
    settingsPath: string,
    bucket: "allow" | "deny",
    kind: LibrarySyncKind,
    keyPrefix: string,
    desiredRules: Map<string, string | null>,
    prevRecords: readonly NativeAppliedRecord[],
    now: number,
  ) {
    if (desiredRules.size === 0 && prevRecords.length === 0) return;
    const config = readJsonConfig(settingsPath);
    if (!config) return;
    const { root: settingsRoot } = config;
    const perms =
      settingsRoot.permissions &&
      typeof settingsRoot.permissions === "object" &&
      !Array.isArray(settingsRoot.permissions)
        ? { ...(settingsRoot.permissions as Record<string, unknown>) }
        : {};
    const list: string[] = Array.isArray(perms[bucket])
      ? (perms[bucket] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    let changed = false;

    for (const prev of prevRecords) {
      const rule = prev.entryKey.slice(keyPrefix.length);
      if (desiredRules.has(rule)) continue;
      const idx = list.indexOf(rule);
      if (idx >= 0) {
        list.splice(idx, 1);
        changed = true;
      }
      this.#repo.deleteNativeApplied(prev.id);
    }

    for (const [rule, entryId] of desiredRules) {
      if (!list.includes(rule)) {
        list.push(rule);
        changed = true;
      }
      const entryKey = `${keyPrefix}${rule}`;
      this.#repo.saveNativeApplied({
        id: recordId("claude", kind, entryKey),
        executor: "claude",
        kind,
        entryKey,
        entryId,
        path: settingsPath,
        hash: sha256Hex(rule),
        syncedAt: now,
      });
    }

    if (changed) {
      if (list.length > 0) perms[bucket] = list;
      else delete perms[bucket];
      if (Object.keys(perms).length > 0) settingsRoot.permissions = perms;
      else delete settingsRoot.permissions;
      writeAtomic(settingsPath, config.serialize());
    }
  }

  #syncSkills(
    spec: NativeSyncTargetSpec,
    entries: readonly LibraryEntry[],
    builtinSkills: readonly LibrarySkill[],
    enabled: boolean,
    delivery: "link" | "copy",
    skillRouter: { enabled: boolean; generateSlashStubs: boolean },
    skipSharedNames: ReadonlySet<string>,
    appliedById: Map<string, NativeAppliedRecord>,
    problems: NativeSyncProblem[],
    forceOverwriteIds: ReadonlySet<string>,
    now: number,
  ) {
    if (!spec.skillsDir) return;
    const targetRoot = spec.skillsDir(this.#home, this.#env);
    const allPrevSkills = [...appliedById.values()].filter((r) => r.kind === "skill");
    const prevRecords = allPrevSkills.filter((r) => !r.entryKey.startsWith("perm-allow:"));
    const prevPermAllowRecords = allPrevSkills.filter((r) => r.entryKey.startsWith("perm-allow:"));
    const prevByKey = new Map(prevRecords.map((r) => [r.entryKey, r]));

    const wanted: Array<{ entryId: string | null; resource: LibrarySkill; revision: number; isLive: boolean }> = [];
    if (enabled) {
      const seenNames = new Set<string>();
      for (const entry of entries) {
        if (entry.resource.kind !== "skill") continue;
        const target = resolveLibraryTarget(entry, null, spec.executor);
        if (!target.enabled) continue;
        const { resource, revision } = resolveEntryResource<LibrarySkill>(this.#repo, entry, target);
        if (skipSharedNames.has(resource.name)) continue;
        const isLive = !target.pinnedRevision || target.pinnedRevision === entry.revision;
        seenNames.add(resource.name);
        wanted.push({ entryId: entry.id, resource, revision, isLive });
      }
      for (const builtin of builtinSkills) {
        if (seenNames.has(builtin.name) || skipSharedNames.has(builtin.name)) continue;
        seenNames.add(builtin.name);
        wanted.push({ entryId: null, resource: builtin, revision: 0, isLive: false });
      }
    }

    const useRouter = skillRouter.enabled;
    const routed = useRouter ? wanted.filter((e) => isSkillRoutable(e.resource)) : [];
    const direct = useRouter ? wanted.filter((e) => !isSkillRoutable(e.resource)) : wanted;

    const supportsSkillStub =
      useRouter &&
      skillRouter.generateSlashStubs &&
      (spec.executor === "codex" || spec.executor === "pi" || spec.executor === "deepseek-harness");
    const supportsClaudeCommandStub = useRouter && skillRouter.generateSlashStubs && spec.executor === "claude";

    const wantedKeys = new Set<string>(direct.map((e) => e.resource.name));
    if (routed.length > 0) {
      wantedKeys.add(SKILL_ROUTER_NAME);
      if (supportsSkillStub) {
        for (const e of routed) {
          if (e.resource.userInvocable !== false) wantedKeys.add(e.resource.name);
        }
      }
      if (supportsClaudeCommandStub) {
        for (const e of routed) {
          if (e.resource.userInvocable !== false) wantedKeys.add(`cmd:${e.resource.name}`);
        }
      }
    }

    // Withdraw removed skills, router bundle, and slash stubs
    for (const prev of prevRecords) {
      if (wantedKeys.has(prev.entryKey)) continue;
      if (existsSync(prev.path)) {
        try {
          if (this.isOwnedSkillSymlink(prev.path)) {
            unlinkSync(prev.path);
          } else {
            const st = lstatSync(prev.path);
            if (st.isDirectory() && hashDirectory(prev.path) === prev.hash) {
              rmSync(prev.path, { recursive: true, force: true });
            } else if (st.isFile() && sha256Hex(readFileSync(prev.path, "utf8")) === prev.hash) {
              unlinkSync(prev.path);
            }
          }
        } catch {
          // ignore
        }
      }
      this.#repo.deleteNativeApplied(prev.id);
    }

    // Claude Code Skill Router read permission (`permissions.allow` -> `Read(//<skillsRoot>/ramulus-skills/**)`)
    const syncClaudeSkillReadPerm = (active: boolean) => {
      if (spec.executor !== "claude" || !spec.hooks) return;
      const settingsPath = spec.hooks.path(this.#home, this.#env);
      const desired = new Map<string, string | null>();
      if (active) {
        const normRoot = targetRoot.replaceAll("\\", "/").replace(/^\/+/, "");
        desired.set(`Read(//${normRoot}/${SKILL_ROUTER_NAME}/**)`, null);
      }
      this.#syncClaudePermissionList(settingsPath, "allow", "skill", "perm-allow:", desired, prevPermAllowRecords, now);
    };

    if (wanted.length === 0) {
      syncClaudeSkillReadPerm(false);
      return;
    }
    mkdirSync(targetRoot, { recursive: true });

    // 1. Direct skills (unrouted or router disabled)
    for (const item of direct) {
      const { entryId, resource: skill, revision, isLive } = item;
      const { dir: srcDir, hash } = this.materializeCanonicalSkill(skill, revision, isLive);
      const dest = join(targetRoot, skill.name);
      const prev = prevByKey.get(skill.name);
      const probId = `skill:${spec.executor}:${skill.name}`;

      let destExists = false;
      let isOurLink = false;
      try {
        const st = lstatSync(dest);
        destExists = true;
        if (st.isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === resolve(srcDir)) {
          isOurLink = true;
        }
      } catch {
        destExists = false;
      }

      if (destExists && !isOurLink && !prev && !forceOverwriteIds.has(probId)) {
        problems.push({
          id: probId,
          executor: spec.executor,
          kind: "skill",
          entryId,
          name: skill.name,
          path: dest,
          code: "user_owned_clash",
          message: `User-owned Skill "${skill.name}" already exists at ${dest}; skipped overwrite.`,
          detectedAt: now,
        });
        continue;
      }

      if (destExists && !isOurLink && prev && delivery === "copy" && !forceOverwriteIds.has(probId)) {
        const diskHash = hashDirectory(dest);
        if (diskHash !== prev.hash && diskHash !== hash) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "skill",
            entryId,
            name: skill.name,
            path: dest,
            code: "user_modified",
            message: `Skill copy at ${dest} was edited manually; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
      }

      if (delivery === "link") {
        if (!isOurLink) {
          if (destExists) rmSync(dest, { recursive: true, force: true });
          try {
            symlinkSync(srcDir, dest, process.platform === "win32" ? "junction" : "dir");
          } catch {
            cpSync(srcDir, dest, { recursive: true });
          }
        }
      } else {
        if (destExists) rmSync(dest, { recursive: true, force: true });
        cpSync(srcDir, dest, { recursive: true });
      }

      this.#repo.saveNativeApplied({
        id: recordId(spec.executor, "skill", skill.name),
        executor: spec.executor,
        kind: "skill",
        entryKey: skill.name,
        entryId,
        path: dest,
        hash,
        syncedAt: now,
      });
    }

    // 2. Folded Skill Router bundle + optional slash/picker stubs
    if (routed.length === 0) {
      syncClaudeSkillReadPerm(false);
      return;
    }

    const routerDir = join(targetRoot, SKILL_ROUTER_NAME);
    const prevRouter = prevByKey.get(SKILL_ROUTER_NAME);
    const routerProbId = `skill:${spec.executor}:${SKILL_ROUTER_NAME}`;
    if (existsSync(routerDir) && !prevRouter && !forceOverwriteIds.has(routerProbId)) {
      problems.push({
        id: routerProbId,
        executor: spec.executor,
        kind: "skill",
        entryId: null,
        name: SKILL_ROUTER_NAME,
        path: routerDir,
        code: "user_owned_clash",
        message: `User-owned directory already exists at ${routerDir}; skipped writing Skill Router.`,
        detectedAt: now,
      });
      syncClaudeSkillReadPerm(false);
      return;
    }

    syncClaudeSkillReadPerm(true);

    const hiddenRoot = join(routerDir, ".skills");
    rmSync(routerDir, { recursive: true, force: true });
    mkdirSync(hiddenRoot, { recursive: true });

    for (const item of routed) {
      const { dir: srcDir } = this.materializeCanonicalSkill(item.resource, item.revision, item.isLive);
      const dest = join(hiddenRoot, item.resource.name);
      if (delivery === "link") {
        try {
          symlinkSync(srcDir, dest, process.platform === "win32" ? "junction" : "dir");
        } catch {
          cpSync(srcDir, dest, { recursive: true });
        }
      } else {
        cpSync(srcDir, dest, { recursive: true });
      }
    }

    const routerDesc = buildSkillRouterDescription(routed.map((e) => e.resource));
    const indexLines = routed.map((e) => {
      const skillPath = join(hiddenRoot, e.resource.name, "SKILL.md");
      const codeLine = e.resource.hasCode ? `\n  With code: \`skills.${e.resource.name}(args)\` in \`run_code\`` : "";
      return `- **${e.resource.name}**: ${e.resource.description.replace(/\s+/g, " ").trim()}\n  Read: \`${skillPath}\`${codeLine}`;
    });
    writeFileSync(
      join(routerDir, "SKILL.md"),
      `---\nname: ${SKILL_ROUTER_NAME}\ndescription: ${JSON.stringify(routerDesc)}\n---\n\n# Ramulus Library Skills Index\n\nWhen a task matches one of the skills below, read its \`SKILL.md\` (and any referenced files in its \`references/\` directory) and follow it:\n\n${indexLines.join("\n")}\n`,
      "utf8",
    );

    this.#repo.saveNativeApplied({
      id: recordId(spec.executor, "skill", SKILL_ROUTER_NAME),
      executor: spec.executor,
      kind: "skill",
      entryKey: SKILL_ROUTER_NAME,
      entryId: null,
      path: routerDir,
      hash: hashDirectory(routerDir),
      syncedAt: now,
    });

    if (supportsSkillStub) {
      for (const item of routed) {
        const { entryId, resource: skill } = item;
        if (skill.userInvocable === false) continue;
        const stubDir = join(targetRoot, skill.name);
        const prevStub = prevByKey.get(skill.name);
        const probId = `skill:${spec.executor}:${skill.name}`;
        if (existsSync(stubDir) && !prevStub && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "skill",
            entryId,
            name: skill.name,
            path: stubDir,
            code: "user_owned_clash",
            message: `User-owned Skill "${skill.name}" already exists at ${stubDir}; skipped writing slash stub.`,
            detectedAt: now,
          });
          continue;
        }
        rmSync(stubDir, { recursive: true, force: true });
        mkdirSync(stubDir, { recursive: true });
        const targetMd = join(hiddenRoot, skill.name, "SKILL.md");
        const front = [
          `name: ${skill.name}`,
          `description: ${JSON.stringify(skill.description)}`,
          `disable-model-invocation: true`,
          ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
        ].join("\n");
        writeFileSync(
          join(stubDir, "SKILL.md"),
          `---\n${front}\n---\n\nRead and follow the full skill instructions at \`${targetMd}\`.\n`,
          "utf8",
        );
        if (spec.executor === "codex") {
          mkdirSync(join(stubDir, "agents"), { recursive: true });
          writeFileSync(
            join(stubDir, "agents", "openai.yaml"),
            `policy:\n  allow_implicit_invocation: false\n`,
            "utf8",
          );
        }
        this.#repo.saveNativeApplied({
          id: recordId(spec.executor, "skill", skill.name),
          executor: spec.executor,
          kind: "skill",
          entryKey: skill.name,
          entryId,
          path: stubDir,
          hash: hashDirectory(stubDir),
          syncedAt: now,
        });
      }
    } else if (supportsClaudeCommandStub) {
      const commandsDir = join(dirname(targetRoot), "commands");
      mkdirSync(commandsDir, { recursive: true });
      for (const item of routed) {
        const { entryId, resource: skill } = item;
        if (skill.userInvocable === false) continue;
        const cmdKey = `cmd:${skill.name}`;
        const cmdPath = join(commandsDir, `${skill.name}.md`);
        const prevCmd = prevByKey.get(cmdKey);
        const probId = `skill:${spec.executor}:${cmdKey}`;
        if (existsSync(cmdPath) && !prevCmd && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "skill",
            entryId,
            name: skill.name,
            path: cmdPath,
            code: "user_owned_clash",
            message: `User-owned slash command already exists at ${cmdPath}; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        const targetMd = join(hiddenRoot, skill.name, "SKILL.md");
        const front = [
          `description: ${JSON.stringify(skill.description)}`,
          `disable-model-invocation: true`,
          ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
        ].join("\n");
        const body = `---\n${front}\n---\n\nRead \`${targetMd}\` and follow its instructions with arguments: $ARGUMENTS\n`;
        writeAtomic(cmdPath, body);
        this.#repo.saveNativeApplied({
          id: recordId(spec.executor, "skill", cmdKey),
          executor: spec.executor,
          kind: "skill",
          entryKey: cmdKey,
          entryId,
          path: cmdPath,
          hash: sha256Hex(body),
          syncedAt: now,
        });
      }
    }
  }

  #syncHooks(
    spec: NativeSyncTargetSpec,
    entries: readonly LibraryEntry[],
    enabled: boolean,
    appliedById: Map<string, NativeAppliedRecord>,
    problems: NativeSyncProblem[],
    _forceOverwriteIds: ReadonlySet<string>,
    now: number,
  ) {
    const hookSpec = spec.hooks;
    if (!hookSpec) return;
    const filePath = hookSpec.path(this.#home, this.#env);
    const prevRecords = [...appliedById.values()].filter((r) => r.kind === "hook");

    const wanted: Array<{ entry: LibraryEntry; resource: LibraryHook }> = [];
    if (enabled) {
      for (const entry of entries) {
        if (entry.resource.kind !== "hook") continue;
        const target = resolveLibraryTarget(entry, null, spec.executor);
        if (!target.enabled) continue;
        const { resource } = resolveEntryResource<LibraryHook>(this.#repo, entry, target);
        if (!libraryNativeHookEvent(spec.executor, resource.event)) continue;
        wanted.push({ entry, resource });
      }
    }

    if (wanted.length === 0 && prevRecords.length === 0) return;
    const config = readJsonConfig(filePath);
    if (!config) {
      problems.push({
        id: `hook:${spec.executor}:parse`,
        executor: spec.executor,
        kind: "hook",
        entryId: null,
        name: spec.executor,
        path: filePath,
        code: "unsupported_format",
        message: `Unable to parse ${filePath}; skipped syncing Hooks.`,
        detectedAt: now,
      });
      return;
    }

    const { root } = config;
    const containerKey = hookSpec.format === "agy" ? "ramulus-library" : "hooks";
    const hooksContainer =
      root[containerKey] && typeof root[containerKey] === "object" && !Array.isArray(root[containerKey])
        ? { ...(root[containerKey] as Record<string, unknown[]>) }
        : {};

    // Remove previously owned hook entries (matched by exact serialized hash stored in prev.hash)
    const prevHashes = new Set(prevRecords.map((r) => r.hash));
    for (const [ev, list] of Object.entries(hooksContainer)) {
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((item) => !prevHashes.has(sha256Hex(JSON.stringify(item))));
      if (filtered.length > 0) hooksContainer[ev] = filtered;
      else delete hooksContainer[ev];
    }
    for (const prev of prevRecords) this.#repo.deleteNativeApplied(prev.id);

    const timeoutMultiplier = hookSpec.format === "gemini" ? 1000 : 1;
    for (const wantedHook of wanted) {
      const { entry, resource: hook } = wantedHook;
      const nativeEvent = libraryNativeHookEvent(spec.executor, hook.event);
      if (!nativeEvent) continue;
      const translatedMatcher = translateLibraryHookMatcher(spec.executor, hook.event, hook.matcher);
      const item =
        hookSpec.format === "agy"
          ? nativeEvent === "PreToolUse" || nativeEvent === "PostToolUse"
            ? {
                matcher: translatedMatcher || "*",
                hooks: [{ type: "command", command: hook.command, timeout: hook.timeout }],
              }
            : { type: "command", command: hook.command, timeout: hook.timeout }
          : {
              matcher: translatedMatcher,
              hooks: [{ type: "command", command: hook.command, timeout: hook.timeout * timeoutMultiplier }],
            };
      const itemHash = sha256Hex(JSON.stringify(item));
      const existingEventHooks = hooksContainer[nativeEvent];
      const list = Array.isArray(existingEventHooks) ? [...existingEventHooks] : [];
      if (!list.some((existing) => sha256Hex(JSON.stringify(existing)) === itemHash)) {
        list.push(item);
      }
      hooksContainer[nativeEvent] = list;
      this.#repo.saveNativeApplied({
        id: recordId(spec.executor, "hook", entry.id),
        executor: spec.executor,
        kind: "hook",
        entryKey: entry.id,
        entryId: entry.id,
        path: filePath,
        hash: itemHash,
        syncedAt: now,
      });
    }

    if (Object.keys(hooksContainer).length > 0) root[containerKey] = hooksContainer;
    else delete root[containerKey];
    writeAtomic(filePath, config.serialize());
  }

  #syncSubagents(
    spec: NativeSyncTargetSpec,
    entries: readonly LibraryEntry[],
    enabled: boolean,
    appliedById: Map<string, NativeAppliedRecord>,
    problems: NativeSyncProblem[],
    forceOverwriteIds: ReadonlySet<string>,
    now: number,
  ) {
    const subSpec = spec.subagents;
    if (!subSpec) return;
    const dir = subSpec.dir(this.#home, this.#env);
    const reserved = new Set(subSpec.reservedNames ?? []);
    const prevRecords = [...appliedById.values()].filter((r) => r.kind === "profile");
    const prevByKey = new Map(prevRecords.map((r) => [r.entryKey, r]));

    const wanted: Array<{ entry: LibraryEntry; resource: Extract<LibraryResource, { kind: "profile" }> }> = [];
    if (enabled) {
      for (const entry of entries) {
        if (entry.resource.kind !== "profile") continue;
        const target = resolveLibraryTarget(entry, null, spec.executor);
        if (!target.enabled) continue;
        const { resource } = resolveEntryResource<Extract<LibraryResource, { kind: "profile" }>>(
          this.#repo,
          entry,
          target,
        );
        if (resource.nativeSubagentEligible === false) continue;
        wanted.push({ entry, resource });
      }
    }
    const wantedNames = new Set(wanted.map((e) => e.resource.name));

    for (const prev of prevRecords) {
      if (wantedNames.has(prev.entryKey)) continue;
      if (!prev.meta?.importProjection && existsSync(prev.path)) {
        try {
          const cur = readFileSync(prev.path, "utf8");
          if (sha256Hex(cur) === prev.hash) rmSync(prev.path, { force: true });
        } catch {
          // ignore
        }
      }
      this.#repo.deleteNativeApplied(prev.id);
    }

    if (wanted.length === 0) return;
    mkdirSync(dir, { recursive: true });

    for (const item of wanted) {
      const { entry, resource: prof } = item;
      if (reserved.has(prof.name)) continue;
      const dest = join(dir, `${prof.name}${subSpec.ext}`);
      const rendered = renderSubagentFile(subSpec.format, {
        name: prof.name,
        description: prof.description,
        text: prof.text,
        ...(prof.model !== undefined ? { model: prof.model } : {}),
        ...(prof.effort !== undefined ? { effort: prof.effort } : {}),
        ...(prof.bundledSkills?.length || prof.optionalLibrarySkills?.length
          ? {
              skills: [...(prof.bundledSkills?.map((s) => s.name) ?? []), ...(prof.optionalLibrarySkills ?? [])],
            }
          : {}),
        ...(prof.bundledMcp?.length || prof.optionalLibraryMcp?.length
          ? {
              mcpServers: [...(prof.bundledMcp?.map((m) => m.name) ?? []), ...(prof.optionalLibraryMcp ?? [])],
            }
          : {}),
      });
      let content = rendered;
      let hash = sha256Hex(rendered);
      const prev = prevByKey.get(prof.name);
      const probId = `profile:${spec.executor}:${prof.name}`;
      if (existsSync(dest)) {
        const cur = readFileSync(dest, "utf8");
        const curHash = sha256Hex(cur);
        if (!prev && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "profile",
            entryId: entry.id,
            name: prof.name,
            path: dest,
            code: "user_owned_clash",
            message: `User-owned Subagent "${prof.name}" already exists at ${dest}; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        if (prev && curHash !== prev.hash && curHash !== hash && !forceOverwriteIds.has(probId)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "profile",
            entryId: entry.id,
            name: prof.name,
            path: dest,
            code: "user_modified",
            message: `Subagent "${prof.name}" at ${dest} was edited manually; skipped overwrite.`,
            detectedAt: now,
          });
          continue;
        }
        // Preserve extra native fields on import until the operator edits the
        // Library profile. The original file remains user-owned on withdrawal.
        if (
          !prev &&
          entry.origin?.kind === "native_import" &&
          entry.origin.sourcePath === dest &&
          forceOverwriteIds.has(probId)
        ) {
          this.#repo.saveNativeApplied({
            id: recordId(spec.executor, "profile", prof.name),
            executor: spec.executor,
            kind: "profile",
            entryKey: prof.name,
            entryId: entry.id,
            path: dest,
            hash: curHash,
            syncedAt: now,
            meta: { importProjection: hash },
          });
          continue;
        }
        if (prev && curHash === prev.hash && (hash === curHash || prev.meta?.importProjection === hash)) continue;
        if (entry.origin?.kind === "native_import" && entry.origin.sourcePath === dest) {
          content = preserveNativeFields(cur, rendered, subSpec.format === "codex-toml");
          hash = sha256Hex(content);
          if (prev && curHash === hash && prev.hash === hash) continue;
        }
        if (curHash !== hash && !this.backups.snapshot([dest], "subagent_update", now)?.paths.includes(dest)) {
          problems.push({
            id: probId,
            executor: spec.executor,
            kind: "profile",
            entryId: entry.id,
            name: prof.name,
            path: dest,
            code: "io_error",
            message: "Cannot back up native subagent file.",
            detectedAt: now,
          });
          continue;
        }
      }
      writeAtomic(dest, content);
      this.#repo.saveNativeApplied({
        id: recordId(spec.executor, "profile", prof.name),
        executor: spec.executor,
        kind: "profile",
        entryKey: prof.name,
        entryId: entry.id,
        path: dest,
        hash,
        syncedAt: now,
      });
    }
  }
}
