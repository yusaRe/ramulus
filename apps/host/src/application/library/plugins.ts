// Claude Code / Codex / Pi Plugin Bundle importer & lifecycle manager.
// Probes `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`,
// and Pi `package.json` (`pi` object), expands contents into `pluginBundle`-tagged Library entries,
// resolves `${CLAUDE_PLUGIN_ROOT}` & `${CLAUDE_PLUGIN_DATA}`, and detects Claude native double-loading.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { detectInstalledExecutor, NATIVE_SYNC_SPECS } from "@ramulus/agents";
import {
  type ExecutorId,
  type LibraryEntry,
  type LibraryHook,
  type LibraryMcp,
  type LibraryPluginCandidate,
  type LibraryPluginCounts,
  type LibraryPluginEntry,
  type LibraryPluginFormat,
  type LibraryPluginProbeResult,
  LibraryResource,
  libraryHookEventFromNative,
  type MarketPluginItem,
  normalizeGitCloneInput,
  type PluginChange,
  type PluginImpact,
} from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";
import { newId } from "../../util/ids.ts";
import { expandHomePath } from "../../util/paths.ts";
import type { GitCloneTracker } from "../../workspace/git-clone.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore, GitCloneRunner } from "../ports.ts";
import { LibraryFileStage } from "./file-stage.ts";
import {
  computeSkillDirDigest,
  copySkillDirFiltered,
  extractSkillMetadataFromDir,
  SkillStoreService,
} from "./skill-store.ts";

const execFileAsync = promisify(execFile);
const PLUGIN_PROBE_CACHE_TTL_MS = 15 * 60_000;
const MAX_PLUGIN_PROBE_CACHE_ENTRIES = 12;

interface PluginProbeCacheEntry {
  dir: string;
  repo: string | null;
  ref: string | null;
  commit: string | null;
  subpath: string;
  expiresAt: number;
}

const CURATED_MARKET_PLUGINS: readonly Omit<MarketPluginItem, "installed">[] = [
  {
    id: "claude:agent-sdk-dev",
    name: "agent-sdk-dev",
    title: "Agent SDK Dev (Anthropic)",
    description: "Development kit for working with the Claude Agent SDK",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "agents"],
  },
  {
    id: "claude:frontend-design",
    name: "frontend-design",
    title: "Frontend Design (Anthropic)",
    description: "Official Anthropic Claude Code plugin for distinctive, high-craft web interfaces",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "design", "ui"],
  },
  {
    id: "claude:feature-dev",
    name: "feature-dev",
    title: "Feature Dev (Anthropic)",
    description:
      "A guided feature development workflow with codebase exploration, architecture design, and quality review",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "workflow"],
  },
  {
    id: "claude:code-review",
    name: "code-review",
    title: "Code Review (Anthropic)",
    description: "Structured pull-request and diff review skills, hooks, and review subagents",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "git"],
  },
  {
    id: "claude:commit-commands",
    name: "commit-commands",
    title: "Commit Commands (Anthropic)",
    description: "Commands for common Git commit, push, and pull-request workflows",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "git", "workflow"],
  },
  {
    id: "claude:hookify",
    name: "hookify",
    title: "Hookify (Anthropic)",
    description: "Create custom Claude Code hooks from conversation patterns or explicit rules",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "hooks", "automation"],
  },
  {
    id: "claude:plugin-dev",
    name: "plugin-dev",
    title: "Plugin Dev (Anthropic)",
    description: "Build and validate Claude Code plugins with guidance for hooks, MCP, commands, agents, and skills",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "plugins"],
  },
  {
    id: "claude:pr-review-toolkit",
    name: "pr-review-toolkit",
    title: "PR Review Toolkit (Anthropic)",
    description: "Specialized pull-request review agents for comments, tests, error handling, types, and code quality",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "pull-requests"],
  },
  {
    id: "claude:security-guidance",
    name: "security-guidance",
    title: "Security Guidance (Anthropic)",
    description: "Security review guidance for Claude-generated code, including injection, XSS, SSRF, and secrets",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "security", "review"],
  },
  {
    id: "claude:ralph-loop",
    name: "ralph-loop",
    title: "Ralph Loop (Anthropic)",
    description: "Iterative development loops that let Claude repeatedly inspect and improve the same task",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "workflow", "iteration"],
  },
  {
    id: "claude:github",
    name: "github",
    title: "GitHub (Anthropic)",
    description:
      "GitHub repository management through issues, pull requests, code review, search, and the official MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "github", "mcp"],
  },
  {
    id: "claude:playwright",
    name: "playwright",
    title: "Playwright (Anthropic)",
    description: "Browser automation and end-to-end testing through the Microsoft Playwright MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "testing", "browser"],
  },
  {
    id: "claude:superpowers",
    name: "superpowers",
    title: "Superpowers (obra)",
    description: "Complete TDD, debugging, brainstorming, planning, and code-review skill suite",
    format: "claude",
    source: "obra/superpowers",
    homepage: "https://github.com/obra/superpowers",
    tags: ["workflow", "tdd", "planning"],
  },
  {
    id: "claude:trailofbits-security",
    name: "trailofbits-skills",
    title: "Trail of Bits Security Plugins",
    description: "Security auditing, insecure-defaults, property-based testing, and static analysis plugins",
    format: "claude",
    source: "trailofbits/skills",
    homepage: "https://github.com/trailofbits/skills",
    tags: ["security", "audit", "testing"],
  },
];

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "plugin"
  );
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function expandPluginVars(text: string, pluginRoot: string, pluginData: string): string {
  const token = (k: string) => ["$", "{", k, "}"].join("");
  return text
    .replaceAll(token("CLAUDE_PLUGIN_ROOT"), pluginRoot)
    .replaceAll(token("CLAUDE_PLUGIN_DATA"), pluginData)
    .replaceAll(token("CODEX_PLUGIN_ROOT"), pluginRoot);
}

interface DetectedPlugin {
  name: string;
  title: string;
  description: string;
  format: LibraryPluginFormat;
  version: string | null;
  dir: string;
  subpath: string;
  counts: LibraryPluginCounts;
}

function parsePluginDir(dir: string, baseRoot: string): DetectedPlugin | null {
  const claudeManifest = readJsonSafe(join(dir, ".claude-plugin", "plugin.json"));
  const codexManifest = readJsonSafe(join(dir, ".codex-plugin", "plugin.json"));
  const pkgJson = readJsonSafe(join(dir, "package.json"));
  const piObj =
    pkgJson?.pi && typeof pkgJson.pi === "object" && !Array.isArray(pkgJson.pi)
      ? (pkgJson.pi as Record<string, unknown>)
      : null;

  let format: LibraryPluginFormat | null = null;
  let manifest: Record<string, unknown> | null = null;
  if (claudeManifest) {
    format = "claude";
    manifest = claudeManifest;
  } else if (codexManifest) {
    format = "codex";
    manifest = codexManifest;
  } else if (piObj && pkgJson) {
    format = "pi";
    manifest = pkgJson;
  } else {
    return null;
  }

  const rawName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : basename(dir);
  const name = sanitizeSlug(rawName.replace(/^@[^/]+\//, ""));
  const title =
    (typeof manifest.displayName === "string" && manifest.displayName.trim()) ||
    (typeof manifest.title === "string" && manifest.title.trim()) ||
    rawName;
  const description = typeof manifest.description === "string" ? manifest.description.trim() : "";
  const version = typeof manifest.version === "string" ? manifest.version.trim() : null;
  const subpath = relative(baseRoot, dir).split(sep).join("/");

  const extracted = extractPluginContents(dir, format, dir, dir);
  return {
    name,
    title,
    description,
    format,
    version,
    dir,
    subpath,
    counts: {
      skills: extracted.skills.length,
      mcp: extracted.mcps.length,
      hooks: extracted.hooks.length,
      profiles: extracted.profiles.length,
      instructions: extracted.instructions.length,
    },
  };
}

interface ExtractedPluginContents {
  skills: Array<{ name: string; dir: string }>;
  mcps: Array<{ name: string; server: LibraryMcp }>;
  hooks: Array<LibraryHook>;
  profiles: Array<{ name: string; description: string; text: string; model?: string; effort?: string }>;
  instructions: Array<{ name: string; text: string }>;
}

function findDirsWithSkillMd(root: string, maxDepth = 3): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= 64) return;
    if (existsSync(join(dir, "SKILL.md"))) {
      out.push(dir);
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
  return out.sort();
}

function extractPluginContents(
  dir: string,
  format: LibraryPluginFormat,
  pluginRoot: string,
  pluginData: string,
): ExtractedPluginContents {
  const skills: ExtractedPluginContents["skills"] = [];
  const mcps: ExtractedPluginContents["mcps"] = [];
  const hooks: ExtractedPluginContents["hooks"] = [];
  const profiles: ExtractedPluginContents["profiles"] = [];
  const instructions: ExtractedPluginContents["instructions"] = [];

  // 1. Skills
  const skillsRoot = join(dir, "skills");
  for (const sDir of findDirsWithSkillMd(skillsRoot)) {
    const meta = extractSkillMetadataFromDir(sDir, { name: sanitizeSlug(basename(sDir)) });
    skills.push({ name: meta.name, dir: sDir });
  }

  // 2. MCP servers (.mcp.json, mcp.json, or inline mcpServers in manifest)
  const mcpCandidates = [join(dir, ".mcp.json"), join(dir, "mcp.json")];
  const manifestPath =
    format === "claude"
      ? join(dir, ".claude-plugin", "plugin.json")
      : format === "codex"
        ? join(dir, ".codex-plugin", "plugin.json")
        : join(dir, "package.json");
  const manifestObj = readJsonSafe(manifestPath);
  const mcpMaps: Array<Record<string, unknown>> = [];
  if (manifestObj?.mcpServers && typeof manifestObj.mcpServers === "object" && !Array.isArray(manifestObj.mcpServers)) {
    mcpMaps.push(manifestObj.mcpServers as Record<string, unknown>);
  }
  for (const mcpFile of mcpCandidates) {
    const parsed = readJsonSafe(mcpFile);
    if (!parsed) continue;
    if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
      mcpMaps.push(parsed.mcpServers as Record<string, unknown>);
    } else {
      mcpMaps.push(parsed);
    }
  }
  const seenMcp = new Set<string>();
  for (const map of mcpMaps) {
    for (const [rawName, rawDef] of Object.entries(map)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const slug = sanitizeSlug(rawName);
      if (seenMcp.has(slug)) continue;
      const def = rawDef as Record<string, unknown>;
      const url = typeof def.url === "string" ? expandPluginVars(def.url, pluginRoot, pluginData) : null;
      if (url && /^https?:\/\//i.test(url)) {
        seenMcp.add(slug);
        mcps.push({
          name: slug,
          server: {
            transport: def.type === "sse" ? "sse" : "http",
            url,
            bearerTokenEnv: null,
          },
        });
      } else if (typeof def.command === "string" && def.command.trim()) {
        seenMcp.add(slug);
        const command = expandPluginVars(def.command.trim(), pluginRoot, pluginData);
        const args = Array.isArray(def.args)
          ? def.args.map((a) => expandPluginVars(String(a), pluginRoot, pluginData))
          : [];
        const env: Array<{ name: string; variable: string }> = [];
        if (def.env && typeof def.env === "object" && !Array.isArray(def.env)) {
          for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
            const s = typeof v === "string" ? v.trim() : "";
            const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s);
            if (m?.[1]) env.push({ name: k, variable: m[1] });
          }
        }
        mcps.push({ name: slug, server: { transport: "stdio", command, args, env } });
      }
    }
  }

  // 3. Hooks (hooks/hooks.json)
  const hooksJson = readJsonSafe(join(dir, "hooks", "hooks.json"));
  const hooksObj =
    hooksJson?.hooks && typeof hooksJson.hooks === "object" ? (hooksJson.hooks as Record<string, unknown>) : hooksJson;
  if (hooksObj && typeof hooksObj === "object") {
    let hookIdx = 0;
    for (const [nativeEvent, rawList] of Object.entries(hooksObj)) {
      if (!Array.isArray(rawList)) continue;
      const mappedEvent = libraryHookEventFromNative(format === "codex" ? "codex" : "claude", nativeEvent);
      if (!mappedEvent) continue;
      for (const item of rawList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const matcher = typeof rec.matcher === "string" ? rec.matcher.replace(/^\^\(|\)\$$/g, "") : "";
        const handlers = Array.isArray(rec.hooks) ? rec.hooks : [rec];
        for (const h of handlers) {
          if (!h || typeof h !== "object" || Array.isArray(h)) continue;
          const handler = h as Record<string, unknown>;
          if (typeof handler.command !== "string" || !handler.command.trim()) continue;
          hookIdx++;
          const command = expandPluginVars(handler.command.trim(), pluginRoot, pluginData);
          const timeout =
            typeof handler.timeout === "number" && handler.timeout > 0
              ? Math.min(3600, Math.round(handler.timeout))
              : 30;
          hooks.push({
            kind: "hook",
            name: `${basename(dir)} ${nativeEvent} #${hookIdx}`.slice(0, 100),
            event: mappedEvent,
            command,
            matcher: /^[\w.:-]+(?:\s*[,|]\s*[\w.:-]+)*$/.test(matcher) ? matcher : "",
            timeout,
          });
        }
      }
    }
  }

  // 4. Subagents (agents/*.md or agents/*.toml)
  const agentsDir = join(dir, "agents");
  if (existsSync(agentsDir)) {
    try {
      for (const f of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (f.name.endsWith(".md")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const parsed = parseFrontmatter(raw);
          const name = sanitizeSlug(
            typeof parsed.data.name === "string" ? parsed.data.name : f.name.replace(/\.md$/, ""),
          );
          const desc =
            typeof parsed.data.description === "string" && parsed.data.description.trim()
              ? parsed.data.description.trim().slice(0, 256)
              : name;
          const body = parsed.body.trim() || raw.trim();
          const model = typeof parsed.data.model === "string" ? parsed.data.model.trim() : undefined;
          const effort = typeof parsed.data.effort === "string" ? parsed.data.effort.trim() : undefined;
          if (body)
            profiles.push({
              name,
              description: desc,
              text: body,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            });
        } else if (f.name.endsWith(".toml")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const name = sanitizeSlug(f.name.replace(/\.toml$/, ""));
          const desc = /^\s*description\s*=\s*"([^"]+)"/m.exec(raw)?.[1] ?? name;
          const body = /developer_instructions\s*=\s*"""\n?([\s\S]*?)\n?"""/m.exec(raw)?.[1]?.trim() ?? "";
          if (body) profiles.push({ name, description: desc.slice(0, 256), text: body });
        }
      }
    } catch {
      // ignore
    }
  }

  // 5. Optional plugin instructions (AGENTS.md / CLAUDE.md inside plugin root when Pi or explicit)
  if (format === "pi") {
    for (const instrFile of ["AGENTS.md", "CLAUDE.md"]) {
      const full = join(dir, instrFile);
      if (existsSync(full)) {
        const text = readFileSync(full, "utf8").trim();
        if (text) instructions.push({ name: `${basename(dir)} instructions`, text: text.slice(0, 32_768) });
        break;
      }
    }
  }

  return { skills, mcps, hooks, profiles, instructions };
}

type PluginRecord = LibraryPluginEntry & {
  managed?: Record<string, { key: string; resource: string; files?: string }>;
  directoryDigest?: string;
  paused?: string[];
  executors?: ExecutorId[];
};
type IncomingPlugin = {
  plugin: DetectedPlugin;
  source: string;
  repo: string | null;
  ref: string | null;
  commit: string | null;
  executors: ExecutorId[];
};
function publicRecord({
  managed: _managed,
  directoryDigest: _digest,
  paused: _paused,
  executors: _exec,
  ...record
}: PluginRecord): LibraryPluginEntry {
  return record;
}
const keyOf = (r: LibraryResource) => `${r.kind}:${r.name}`;
const stamp = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function checkedRoot(root: string, subpath: string) {
  const base = realpathSync(root),
    path = realpathSync(resolve(base, subpath));
  if (path !== base && !path.startsWith(`${base}${sep}`))
    throw new CommandError("invalid", "Plugin path outside the source");
  return path;
}

export class LibraryPluginService {
  readonly #repo: CommandStore;
  readonly #skillStore: SkillStoreService;
  readonly #pluginsDir: string;
  readonly #pluginsDataDir: string;
  readonly #registryPath: string;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #checkPath: boolean;
  readonly #now: () => number;
  readonly #gitClones: GitCloneTracker | null;
  readonly #cloneRepo: GitCloneRunner | null;
  readonly #probeCache = new Map<string, PluginProbeCacheEntry>();

  constructor(options: {
    repo: CommandStore;
    skillStore: SkillStoreService;
    dataDir: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    checkPath?: boolean;
    now?: () => number;
    gitClones?: GitCloneTracker | null;
    cloneRepo?: GitCloneRunner | null;
  }) {
    this.#repo = options.repo;
    this.#skillStore = options.skillStore;
    this.#pluginsDir = join(options.dataDir, "library", "plugins");
    this.#pluginsDataDir = join(options.dataDir, "library", "plugins-data");
    this.#registryPath = join(this.#pluginsDir, "registry.json");
    this.#home = options.home ?? homedir();
    this.#env = options.env ?? process.env;
    this.#checkPath = options.checkPath ?? options.home === undefined;
    this.#now = options.now ?? (() => Date.now());
    this.#gitClones = options.gitClones ?? null;
    this.#cloneRepo = options.cloneRepo ?? null;
  }

  #pruneProbeCache(): void {
    const now = this.#now();
    for (const [key, entry] of this.#probeCache) {
      if (entry.expiresAt <= now || !existsSync(entry.dir)) {
        rmSync(entry.dir, { recursive: true, force: true });
        this.#probeCache.delete(key);
      }
    }
    while (this.#probeCache.size > MAX_PLUGIN_PROBE_CACHE_ENTRIES) {
      const oldestKey = this.#probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#probeCache.get(oldestKey);
      if (oldest) rmSync(oldest.dir, { recursive: true, force: true });
      this.#probeCache.delete(oldestKey);
    }
  }

  stop(): void {
    for (const entry of this.#probeCache.values()) {
      rmSync(entry.dir, { recursive: true, force: true });
    }
    this.#probeCache.clear();
  }

  #readRegistry(): PluginRecord[] {
    if (!existsSync(this.#registryPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.#registryPath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("Invalid plugin registry");
      return parsed as PluginRecord[];
    } catch {
      throw new CommandError(
        "command_conflict",
        "The plugin registry cannot be read. Restore the previous registry first.",
      );
    }
  }

  /** Checks Claude Code's native `settings.json` `enabledPlugins` for potential double-loading. */
  detectClaudeNativeDoubleLoad(pluginName: string): string | null {
    const claudeDir = this.#env.CLAUDE_CONFIG_DIR?.trim() || join(this.#home, ".claude");
    const settingsPath = join(claudeDir, "settings.json");
    const settings = readJsonSafe(settingsPath);
    if (!settings?.enabledPlugins || typeof settings.enabledPlugins !== "object") return null;
    const enabled = settings.enabledPlugins as Record<string, unknown>;
    const lower = pluginName.toLowerCase();
    for (const [key, val] of Object.entries(enabled)) {
      if (val !== true) continue;
      const base = key.split("@")[0]?.toLowerCase() ?? "";
      if (base === lower || key.toLowerCase() === lower) {
        return `Claude Code also has native plugin "${key}" enabled in ~/.claude/settings.json; Ramulus skips targeting Claude to avoid double-loading.`;
      }
    }
    return null;
  }

  list(): LibraryPluginEntry[] {
    return this.#readRegistry().map((entry) => ({
      ...publicRecord(entry),
      nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(entry.name),
    }));
  }

  listMarket(): MarketPluginItem[] {
    const installed = new Set(this.#readRegistry().map((p) => p.name));
    return CURATED_MARKET_PLUGINS.map((item) => ({
      ...item,
      installed: installed.has(item.name),
    }));
  }

  #parsePluginSource(raw: string): {
    kind: "local" | "github" | "git";
    localPath: string | null;
    url: string | null;
    repo: string | null;
    ref: string;
    subpath: string;
  } {
    const input = raw.trim();
    if (input.startsWith("/") || input.startsWith("./") || input.startsWith("../") || input.startsWith("~")) {
      return { kind: "local", localPath: expandHomePath(input), url: null, repo: null, ref: "", subpath: "" };
    }
    const ghUrl =
      /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?\/?$/i.exec(
        input,
      );
    if (ghUrl?.[1]) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${ghUrl[1]}.git`,
        repo: ghUrl[1],
        ref: ghUrl[2] ?? "main",
        subpath: (ghUrl[3] ?? "").replace(/\/+$/, ""),
      };
    }
    const shortGh = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:@([^:/\s]+))?(?:[:#/](.+))?$/.exec(input);
    if (shortGh?.[1] && !input.includes("://")) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${shortGh[1]}.git`,
        repo: shortGh[1],
        ref: shortGh[2] ?? "main",
        subpath: (shortGh[3] ?? "").replace(/^\/+|\/+$/g, ""),
      };
    }
    if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(input)) {
      return { kind: "git", localPath: null, url: input, repo: null, ref: "main", subpath: "" };
    }
    return { kind: "local", localPath: resolve(input), url: null, repo: null, ref: "", subpath: "" };
  }

  async #fetchSourceDir(
    rawSource: string,
    options: { skipCache?: boolean; operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<{
    rootDir: string;
    cleanup: () => void;
    repo: string | null;
    ref: string | null;
    commit: string | null;
    subpath: string;
  }> {
    const parsed = this.#parsePluginSource(rawSource);
    if (parsed.kind === "local") {
      if (!parsed.localPath || !existsSync(parsed.localPath) || !statSync(parsed.localPath).isDirectory()) {
        throw new Error(`Plugin directory not found: ${rawSource}`);
      }
      return {
        rootDir: parsed.localPath,
        cleanup: () => {},
        repo: null,
        ref: null,
        commit: null,
        subpath: "",
      };
    }

    this.#pruneProbeCache();
    const cacheKey = `${parsed.kind}:${parsed.repo ?? parsed.url}@${parsed.ref}:${parsed.subpath}`;
    if (!options.skipCache) {
      const hit = this.#probeCache.get(cacheKey);
      if (hit && hit.expiresAt > this.#now() && existsSync(hit.dir)) {
        if (options.operationId && this.#gitClones) {
          const cachedHandle = this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? parsed.url ?? rawSource,
          });
          cachedHandle.complete();
        }
        return {
          rootDir: hit.dir,
          cleanup: () => {},
          repo: hit.repo,
          ref: hit.ref,
          commit: hit.commit,
          subpath: hit.subpath,
        };
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "ramulus-plugin-clone-"));
    const cleanEnv: NodeJS.ProcessEnv = { ...this.#env, GIT_TERMINAL_PROMPT: "0" };
    for (const k of Object.keys(cleanEnv)) {
      if (k.startsWith("GIT_") && k !== "GIT_TERMINAL_PROMPT") delete cleanEnv[k];
    }
    const cloneUrl = parsed.url;
    if (!cloneUrl) throw new Error("Plugin source URL is missing");
    const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false"];
    const handle =
      options.operationId && this.#gitClones
        ? this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? cloneUrl,
            targetPath: null,
            externalSignal: options.signal,
          })
        : null;
    try {
      if (!this.#cloneRepo) {
        throw new Error("Git clone runner is not configured for LibraryPluginService");
      }
      await this.#cloneRepo({
        url: cloneUrl,
        targetPath: dir,
        branch: parsed.ref || undefined,
        depth: 1,
        gitPrefixArgs: flags,
        env: this.#env,
        signal: handle?.signal ?? options.signal,
        stallTimeoutMs: 120_000,
        maxTotalTimeoutMs: 5 * 60_000,
        cleanTargetOnFailure: true,
        fallbackToDefaultBranchOnMissingRef: Boolean(parsed.ref),
        onProgress: handle ? (p) => handle.fromParsed(p) : undefined,
      });
      handle?.update({ phase: "registering", percent: 98, detail: null });
      const rev = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], {
        windowsHide: true,
        env: cleanEnv,
        timeout: 10_000,
      }).catch(() => ({ stdout: "" }));
      const commit = rev.stdout.trim() || null;
      const prev = this.#probeCache.get(cacheKey);
      if (prev && prev.dir !== dir) rmSync(prev.dir, { recursive: true, force: true });
      this.#probeCache.set(cacheKey, {
        dir,
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
        expiresAt: this.#now() + PLUGIN_PROBE_CACHE_TTL_MS,
      });
      this.#pruneProbeCache();
      handle?.complete();
      return {
        rootDir: dir,
        cleanup: () => {},
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
      };
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      const cancelled =
        (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "git_clone_cancelled") ||
        Boolean(handle?.signal.aborted || options.signal?.aborted);
      handle?.fail(err instanceof Error ? err.message : String(err), cancelled);
      throw err;
    }
  }

  #discoverPluginsInDir(scanRoot: string, baseRoot: string): { isMarketplace: boolean; plugins: DetectedPlugin[] } {
    // 1. Direct plugin at scanRoot?
    const direct = parsePluginDir(scanRoot, baseRoot);
    if (direct) return { isMarketplace: false, plugins: [direct] };

    // 2. Claude Marketplace `.claude-plugin/marketplace.json`?
    const marketplace = readJsonSafe(join(scanRoot, ".claude-plugin", "marketplace.json"));
    const plugins: DetectedPlugin[] = [];
    const seenDirs = new Set<string>();
    if (marketplace && Array.isArray(marketplace.plugins)) {
      for (const item of marketplace.plugins) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const src = typeof rec.source === "string" ? rec.source.replace(/^\.\//, "") : "";
        if (!src || src.includes("..")) continue;
        const pluginDir = resolve(scanRoot, src);
        if (!existsSync(pluginDir) || seenDirs.has(pluginDir)) continue;
        seenDirs.add(pluginDir);
        const det = parsePluginDir(checkedRoot(scanRoot, src), baseRoot);
        if (det) {
          if (typeof rec.name === "string" && rec.name.trim()) det.name = sanitizeSlug(rec.name.trim());
          if (typeof rec.description === "string" && rec.description.trim() && !det.description) {
            det.description = rec.description.trim();
          }
          plugins.push(det);
        }
      }
      if (plugins.length > 0) return { isMarketplace: true, plugins };
    }

    // 3. Scan subdirectories up to depth 3 for plugin manifests
    const visit = (dir: string, depth: number) => {
      if (depth > 3 || plugins.length >= 64) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = join(dir, e.name);
        if (seenDirs.has(full)) continue;
        const det = parsePluginDir(full, baseRoot);
        if (det) {
          seenDirs.add(full);
          plugins.push(det);
        } else {
          visit(full, depth + 1);
        }
      }
    };
    visit(scanRoot, 0);
    return { isMarketplace: plugins.length > 1, plugins };
  }

  async probe(
    rawSource: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginProbeResult> {
    const fetched = await this.#fetchSourceDir(rawSource, options);
    try {
      const scanRoot = checkedRoot(fetched.rootDir, fetched.subpath);
      const { isMarketplace, plugins } = this.#discoverPluginsInDir(scanRoot, fetched.rootDir);
      const installed = new Set(this.#readRegistry().map((p) => p.name));
      const candidates: LibraryPluginCandidate[] = plugins.map((p) => ({
        name: p.name,
        title: p.title,
        description: p.description,
        format: p.format,
        version: p.version,
        subpath: p.subpath,
        counts: p.counts,
        alreadyInstalled: installed.has(p.name),
        nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(p.name),
      }));
      const parsedLabel = normalizeGitCloneInput(rawSource).repoName;
      return {
        source: rawSource,
        label: fetched.repo ?? (parsedLabel || basename(fetched.rootDir)),
        repo: fetched.repo,
        ref: fetched.ref,
        commit: fetched.commit,
        isMarketplace,
        candidates,
      };
    } finally {
      fetched.cleanup();
    }
  }

  async install(options: {
    reviewed?: { commit: string; name: string; authorize: () => void };
    source: string;
    names?: readonly string[];
    executors?: readonly ExecutorId[];
    replaceExisting?: boolean;
    skipCache?: boolean;
    operationId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ installed: LibraryPluginEntry[]; skipped: string[] }> {
    const fetched = await this.#fetchSourceDir(options.source, options);
    try {
      const { reviewed } = options;
      const plugins = this.#selected(fetched, reviewed ? [reviewed.name] : options.names);
      if (reviewed) {
        const [chosen] = plugins;
        if (
          fetched.commit !== reviewed.commit ||
          plugins.length !== 1 ||
          chosen?.name !== reviewed.name ||
          chosen.counts.hooks ||
          options.replaceExisting ||
          (options.names?.length && !options.names.includes(reviewed.name))
        )
          throw new Error("Plugin preview changed");
        reviewed.authorize();
      }
      const installed: LibraryPluginEntry[] = [],
        skipped: string[] = [];
      const executors = options.executors?.length
        ? [...options.executors]
        : NATIVE_SYNC_SPECS.filter((s) =>
            detectInstalledExecutor(s, this.#home, this.#env, { checkPath: this.#checkPath }),
          ).map((s) => s.executor);
      for (const plugin of plugins) {
        const existing = this.#readRegistry().find((r) => r.name === plugin.name);
        if (existing && !options.replaceExisting) {
          skipped.push(plugin.name);
          continue;
        }
        const incoming = {
          plugin,
          source: options.source,
          repo: fetched.repo,
          ref: fetched.ref,
          commit: fetched.commit,
          executors: existing ? (existing.executors ?? []) : executors,
        };
        const result = this.#change({ name: plugin.name, action: "update" }, true, incoming);
        if (result.record) installed.push(publicRecord(result.record));
      }
      return { installed, skipped };
    } finally {
      fetched.cleanup();
    }
  }

  #selected(fetched: { rootDir: string; subpath: string }, names?: readonly string[]) {
    const root = checkedRoot(fetched.rootDir, fetched.subpath);
    const { plugins } = this.#discoverPluginsInDir(root, fetched.rootDir);
    const filter = names?.length ? new Set(names.map(sanitizeSlug)) : null;
    const selected = plugins.filter((p) => !filter || filter.has(p.name));
    if (!selected.length || (filter && filter.size !== selected.length))
      throw new CommandError("not_found", "The requested plugin was not found in the selected source");
    if (new Set(selected.map((p) => p.name)).size !== selected.length)
      throw new CommandError("command_conflict", "Duplicate plugin names");
    return selected;
  }

  /** Fetch before entering the synchronous file/SQLite section. Compare again after any network wait. */
  async #fromSource(
    input: PluginChange,
    commit: boolean,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ) {
    const existing = this.#readRegistry().find((p) => p.name === input.name);
    if (!existing) throw new CommandError("not_found", "Plugin not found");
    if (input.action !== "update") return this.#change(input, commit);
    const fetched = await this.#fetchSourceDir(existing.source, { ...options, skipCache: true });
    try {
      const [plugin] = this.#selected(fetched, [existing.name]);
      if (!plugin || plugin.name !== existing.name) throw new CommandError("not_found", "Plugin not found");
      const current = this.#readRegistry().find((p) => p.name === input.name);
      if (!current || stamp(current) !== stamp(existing))
        throw new CommandError("command_conflict", "Plugin changed during source inspection");
      return this.#change(input, commit, {
        plugin,
        source: existing.source,
        repo: fetched.repo,
        ref: fetched.ref,
        commit: fetched.commit,
        executors: existing.executors ?? [],
      });
    } finally {
      fetched.cleanup();
    }
  }

  async review(input: PluginChange, signal?: AbortSignal) {
    return (await this.#fromSource(input, !!input.version, { signal })).impact;
  }

  #change(input: PluginChange, commit: boolean, incoming?: IncomingPlugin) {
    const { name, action } = input;
    if (!name || sanitizeSlug(name) !== name) throw new CommandError("invalid", "Invalid plugin name");
    const registry = this.#readRegistry();
    const previous = registry.find((p) => p.name === name);
    if (!previous && !incoming) throw new CommandError("not_found", "Plugin not found");
    const dir = join(this.#pluginsDir, name);
    if (previous && resolve(previous.dirPath) !== resolve(dir))
      throw new CommandError("command_conflict", "Plugin installation path changed");
    const stage = new LibraryFileStage(dirname(this.#pluginsDir));
    try {
      const now = this.#now();
      const library = this.#repo.library();
      const owned = library.filter((e) => e.pluginBundle === name);
      if (!previous && owned.length) throw new CommandError("command_conflict", "Plugin has orphaned Library entries");
      const others = new Set(library.filter((e) => e.pluginBundle !== name).map((e) => keyOf(e.resource)));
      const baseline = previous?.managed ?? {};
      const oldBySource = new Map(owned.map((e) => [baseline[e.id]?.key ?? keyOf(e.resource), e]));
      const oldFiles = existsSync(dir) ? computeSkillDirDigest(dir) : null;
      // A registry from before digest tracking cannot prove that local files are pristine.
      const bundleEdited = previous ? previous.directoryDigest !== oldFiles : oldFiles !== null;
      const edited = new Set<string>();
      const oldDigests = new Map<string, string | null>();
      for (const entry of owned) {
        const original = baseline[entry.id];
        const initial = original?.resource ?? stamp(this.#repo.libraryEntryRevision(entry.id, 1) ?? entry.resource);
        if (initial !== stamp(entry.resource)) edited.add(entry.id);
        if (entry.resource.kind === "skill") {
          const skillPath = this.#skillStore.skillDirPath(entry.resource.name);
          const digest = existsSync(skillPath) ? computeSkillDirDigest(skillPath) : null;
          oldDigests.set(entry.id, digest);
          if (digest !== original?.files) edited.add(entry.id);
        }
      }
      const warning = this.detectClaudeNativeDoubleLoad(name);
      let next: PluginRecord | undefined = previous;
      const retained = new Set<string>();
      const changes: PluginImpact["changes"] = [];
      const writes: LibraryEntry[] = [],
        deletes: LibraryEntry[] = [];
      const paused = new Set(previous?.paused ?? []);
      const preview = (
        before: LibraryEntry | undefined,
        after: LibraryEntry | undefined,
        change: PluginImpact["changes"][number]["action"],
        approvalReset = false,
      ) => {
        const entry = after ?? before;
        if (!entry) throw new Error("Missing resource");
        changes.push({
          id: before?.id ?? null,
          name: entry.resource.name,
          kind: entry.resource.kind,
          revision: before?.revision ?? null,
          action: change,
          targets: entry.targets,
          edited: !!before && edited.has(before.id),
          approvalReset,
        });
      };
      if (incoming) {
        const p = incoming.plugin;
        const candidateDir = join(stage.root, "plugins", name);
        copySkillDirFiltered(p.dir, candidateDir);
        const directoryDigest = computeSkillDirDigest(candidateDir);
        const pluginData = join(this.#pluginsDataDir, name);
        const contents = extractPluginContents(candidateDir, p.format, dir, pluginData);
        const stagedSkills = new SkillStoreService(stage.root);
        const managed: NonNullable<PluginRecord["managed"]> = {};
        const entryIds: string[] = [];
        const targetExecutors = incoming.executors.filter((ex) => !warning || ex !== "claude");
        const targets = targetExecutors.map((executor) => ({ workspaceId: null, executor }));
        const seen = new Set<string>();
        const add = (sourceResource: LibraryResource, skillDir?: string) => {
          const sourceKey = keyOf(sourceResource);
          if (seen.has(sourceKey)) throw new CommandError("command_conflict", "Duplicate resource name in plugin");
          seen.add(sourceKey);
          const old = oldBySource.get(sourceKey);
          let resource = sourceResource;
          let files: string | undefined;
          if (skillDir) {
            const original = sourceResource.name;
            const dest =
              old?.resource.name ??
              (others.has(sourceKey) ? sanitizeSlug(`${original.slice(0, 37)}-${name.slice(0, 26)}`) : original);
            const path = this.#skillStore.skillDirPath(dest);
            if (!old && (this.#skillStore.exists(dest) || others.has(`skill:${dest}`)))
              throw new CommandError("command_conflict", "A Skill with this name is already installed");
            const stored = stagedSkills.installDirectory(
              dest,
              skillDir,
              dest === original ? {} : { rewriteName: dest },
            );
            resource = { ...extractSkillMetadataFromDir(stored.dirPath, { name: dest }), name: dest };
            files = stored.dirDigest;
            stage.replace(path, stored.dirPath);
          }
          if (others.has(keyOf(resource)))
            throw new CommandError("command_conflict", "A resource with this name is already installed");
          const parsed = LibraryResource.safeParse(resource);
          if (!parsed.success) throw new CommandError("invalid", "Plugin contains an invalid Library resource");
          resource = parsed.data;
          const id = old?.id ?? newId("lib");
          if (old) retained.add(id);
          const approvalReset =
            resource.kind === "hook" &&
            !!old?.targets.length &&
            (oldFiles !== directoryDigest || stamp(old.resource) !== stamp(resource));
          const scope = resource.kind === "hook" && (!old || approvalReset) ? [] : (old?.targets ?? targets);
          const entry: LibraryEntry = {
            ...(old ?? {
              id,
              createdAt: now,
              group: `plugin:${name}`,
              pluginBundle: name,
              ...(previous?.disabled ? { disabled: true } : {}),
            }),
            revision: (old?.revision ?? 0) + 1,
            updatedAt: now,
            resource,
            targets: scope,
            origin: {
              kind: "plugin",
              pluginName: name,
              source: incoming.source,
              ...(p.version ? { version: p.version } : {}),
              importedAt: now,
            },
          };
          if (!old && previous?.disabled) paused.add(id);
          const changed =
            !old ||
            approvalReset ||
            stamp(old.resource) !== stamp(resource) ||
            (files && files !== oldDigests.get(id)) ||
            previous?.version !== p.version ||
            previous?.source !== incoming.source;
          managed[id] = { key: sourceKey, resource: stamp(resource), ...(files ? { files } : {}) };
          entryIds.push(id);
          preview(old, entry, !old ? "add" : changed ? "update" : "keep", approvalReset);
          if (changed) writes.push(entry);
        };
        for (const sk of contents.skills) add(extractSkillMetadataFromDir(sk.dir, { name: sk.name }), sk.dir);
        for (const m of contents.mcps) add({ kind: "mcp", name: m.name, server: m.server });
        for (const hook of contents.hooks) add(hook);
        for (const profile of contents.profiles)
          add({ kind: "profile", ...profile, access: "workspace", nativeSubagentEligible: true });
        for (const instr of contents.instructions) add({ kind: "instruction", ...instr, order: 50 });
        stage.replace(dir, candidateDir);
        next = {
          name,
          title: p.title,
          description: p.description,
          format: p.format,
          version: p.version,
          source: incoming.source,
          repo: incoming.repo,
          ref: incoming.ref,
          commit: incoming.commit,
          subpath: p.subpath || null,
          installedAt: previous?.installedAt ?? now,
          updatedAt: now,
          disabled: previous?.disabled ?? false,
          dirPath: dir,
          entryIds,
          counts: p.counts,
          nativeDoubleLoadWarning: warning,
          managed,
          directoryDigest,
          executors: incoming.executors,
          paused: [...paused].filter((id) => entryIds.includes(id)),
        };
      }
      if (action === "remove") {
        next = undefined;
        stage.replace(dir);
      }
      if (action === "remove" || incoming) {
        for (const entry of owned) {
          if (retained.has(entry.id)) continue;
          preview(entry, undefined, "remove");
          deletes.push(entry);
          if (entry.resource.kind === "skill") stage.replace(this.#skillStore.skillDirPath(entry.resource.name));
        }
      } else if (previous) {
        const disabled = action === "disable";
        for (const entry of owned) {
          const change = disabled
            ? !entry.disabled
            : previous.disabled && !!entry.disabled && (!previous.paused || paused.has(entry.id));
          if (!change) {
            preview(entry, entry, "keep");
            continue;
          }
          if (disabled) paused.add(entry.id);
          const updated = { ...entry, disabled, revision: entry.revision + 1, updatedAt: now };
          preview(entry, updated, action === "enable" ? "enable" : "disable");
          writes.push(updated);
        }
        next = {
          ...previous,
          disabled,
          updatedAt: now,
          paused: disabled ? [...paused] : [],
          nativeDoubleLoadWarning: warning,
        };
      }
      const sync = this.#repo.librarySettings().nativeSync;
      const version = stamp([
        name,
        action,
        previous,
        oldFiles,
        owned,
        [...oldDigests],
        next?.directoryDigest,
        next?.commit,
        next?.source,
        changes,
        sync,
      ]);
      if (input.version && input.version !== version)
        throw new CommandError("command_conflict", "Plugin or source changed. Review again.");
      const unchanged =
        !!previous &&
        !!next &&
        !writes.length &&
        !deletes.length &&
        next.disabled === previous.disabled &&
        (!incoming ||
          (next.directoryDigest === oldFiles && next.commit === previous.commit && next.source === previous.source));
      const impact: PluginImpact = {
        name,
        action,
        version,
        status: unchanged ? "unchanged" : commit ? "applied" : "preview",
        before: previous?.version ?? null,
        after: next?.version ?? null,
        disabled: !!next?.disabled,
        nativeSync: sync.enabled,
        bundleEdited,
        changes,
      };
      if (!commit || unchanged) return { record: unchanged ? previous : next, impact };
      if ((incoming || action === "remove") && (bundleEdited || edited.size) && !(input.version && input.replaceLocal))
        throw new CommandError(
          "command_conflict",
          "Local edits detected. Inspect the plugin changes before replacing them.",
        );
      if (incoming) mkdirSync(join(this.#pluginsDataDir, name), { recursive: true });
      const updated = registry.filter((p) => p.name !== name);
      if (next) updated.push(next);
      const file = join(stage.root, "registry.json");
      mkdirSync(this.#pluginsDir, { recursive: true });
      writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
      stage.replace(this.#registryPath, file);
      try {
        this.#repo.write(() => {
          stage.publish();
          for (const entry of deletes) this.#repo.deleteLibraryEntry(entry.id);
          for (const entry of writes) this.#repo.saveLibraryEntry(entry);
        });
      } catch (err) {
        stage.rollback();
        throw err;
      }
      return { record: next, impact };
    } finally {
      stage.close();
    }
  }

  toggle(name: string, disabled: boolean): LibraryPluginEntry {
    const { record } = this.#change({ name, action: disabled ? "disable" : "enable" }, true);
    if (!record) throw new CommandError("not_found", "Plugin not found");
    return publicRecord(record);
  }
  async update(
    name: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginEntry> {
    const { record } = await this.#fromSource({ name, action: "update" }, true, options);
    if (!record) throw new CommandError("not_found", "Plugin not found");
    return publicRecord(record);
  }
  remove(name: string): { removedEntries: number } {
    const { impact } = this.#change({ name, action: "remove" }, true);
    return { removedEntries: impact.changes.length };
  }
}
