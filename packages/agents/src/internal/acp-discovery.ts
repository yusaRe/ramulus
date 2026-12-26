import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type NativeHistoryTurn,
  type NativeSessionSummary,
  sanitizeNativeTitle,
  stripInjectedPromptEnvelopes,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { parse as parseYaml } from "yaml";
import { normalizeCwdKey } from "../native-history.ts";
import { readBoundedJsonlTurns, readJsonlHead } from "./bounded-jsonl.ts";
import { linkDirIfPresent, linkFileIfPresent, linkInput, stageInputs } from "./isolation-links.ts";
import { obj, parseLine, str } from "./json.ts";

/** Internal Host-to-adapter marker requesting `agy` API-key mode (`modelProvider: "gemini"`). Never leaked to child. */
export const AGY_API_KEY_MODE_ENV = "RAMULUS_AGY_USE_API_KEY";

interface DiscoveryLaunch {
  env: NodeJS.ProcessEnv;
  extraArgs: readonly string[];
  cleanup?: () => Promise<void>;
}

export type IsolateAcpDiscovery = (
  directory: string,
  cwd: string,
  launch: DiscoveryLaunch,
  purpose: "catalog" | "commands" | "history",
  nativeId?: string,
) => Promise<DiscoveryLaunch>;

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function copyInput(source: string, target: string): Promise<boolean> {
  try {
    // Give native refreshes a private file to update.
    await cp(source, target, { dereference: true, preserveTimestamps: true });
    await chmod(target, 0o600);
    return true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

async function linkFiles(source: string, target: string, files: readonly string[]): Promise<void> {
  await stageInputs(files.map((name) => linkFileIfPresent(join(source, name), join(target, name))));
}

async function mirrorDirExcluding(
  sourceDir: string,
  targetDir: string,
  excludeLowerNames: ReadonlySet<string>,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await stageInputs(
    entries.map(async (entry) => {
      if (excludeLowerNames.has(entry.name.toLowerCase())) return;
      const src = join(sourceDir, entry.name);
      const dst = join(targetDir, entry.name);
      await linkInput(src, dst, { disposable: true });
    }),
  );
}

async function linkSkills(source: string, target: string): Promise<void> {
  // Discovery reads native skill metadata in the same workspace as the eventual session.
  await linkDirIfPresent(join(source, "skills"), join(target, "skills"));
}

function splitArgs(args: readonly string[]) {
  const end = args.indexOf("--");
  return end < 0 ? { flags: args, trailing: [] } : { flags: args.slice(0, end), trailing: args.slice(end) };
}

export interface ParsedAgyDirArgs {
  geminiHome: string;
  appData: string;
  appDataPath: string;
  retained: string[];
  trailing: string[];
  hasExplicitArgs: boolean;
}

export function parseAgyDirArgs(
  env: NodeJS.ProcessEnv,
  extraArgs: readonly string[] = [],
  cwd = process.cwd(),
): ParsedAgyDirArgs {
  const { flags, trailing } = splitArgs(extraArgs);
  const retained: string[] = [];
  const defaultGemini = join(env.HOME || env.USERPROFILE || homedir(), ".gemini");
  let geminiHome = defaultGemini;
  let explicitGemini = false;
  let appData = env.ANTIGRAVITY_APP_DATA_DIR?.trim() || "";
  let hasExplicitArgs = false;
  const input = flags.values();
  for (const flag of input) {
    const match = /^--?(gemini[-_]dir|app[-_]data[-_]dir)(?:=(.*))?$/.exec(flag);
    if (!match) {
      retained.push(flag);
      continue;
    }
    hasExplicitArgs = true;
    const value = match[2] ?? input.next().value;
    if (!value) throw new Error(`Missing path for ${flag}`);
    if (match[1]?.startsWith("gemini")) {
      explicitGemini = true;
      geminiHome = resolve(cwd, value);
    } else appData = value;
  }
  const appDataName = appData || "antigravity-cli";
  // An explicit absolute application directory must never pick up legacy
  // credentials or settings from the default Gemini home.
  if (
    !explicitGemini &&
    isAbsolute(appDataName) &&
    resolve(appDataName) !== resolve(defaultGemini, "antigravity-cli")
  ) {
    // No authority to read siblings in an arbitrary parent directory.
    geminiHome = resolve(appDataName);
  }
  return {
    geminiHome,
    appData: appDataName,
    appDataPath: resolve(geminiHome, appDataName),
    retained,
    trailing: [...trailing],
    hasExplicitArgs,
  };
}

export function agyUsesApiKey(env: NodeJS.ProcessEnv): boolean {
  return env[AGY_API_KEY_MODE_ENV] === "1" && Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
}

export function agyUsesFileStore(env: NodeJS.ProcessEnv, parsed: ParsedAgyDirArgs): boolean {
  return (
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "true" ||
    parsed.hasExplicitArgs ||
    parsed.appDataPath !== resolve(env.HOME || env.USERPROFILE || homedir(), ".gemini", "antigravity-cli")
  );
}

/** Ensures `AGY_CLI_DISABLE_AUTO_UPDATE=true` and strips internal Ramulus marker vars before spawning `agy`. */
export function sanitizeAgyChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next[AGY_API_KEY_MODE_ENV];
  if (process.platform === "win32") {
    for (const key of Object.keys(next)) {
      if (key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE" && key !== "AGY_CLI_DISABLE_AUTO_UPDATE") {
        delete next[key];
      }
    }
  }
  if (!next.AGY_CLI_DISABLE_AUTO_UPDATE) {
    next.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  }
  return next;
}

// Never clone arbitrary settings into a private home. A model provider
// selects the login mode. Everything else can contain credentials or hooks.
async function writeAgySettings(source: string, target: string, apiKey: boolean) {
  const raw = await readFile(source, "utf8").catch((error: unknown) => {
    if (!apiKey && !isMissing(error)) throw error;
    return "{}";
  });
  const settings = obj(parseLine(stripJsonComments(raw)));
  const safe = {
    ...(apiKey || settings.modelProvider === "gemini" ? { modelProvider: "gemini" } : {}),
    ...(typeof settings.theme === "string" && ["warm", "system", "light", "dark"].includes(settings.theme)
      ? { theme: settings.theme }
      : {}),
  };
  if (!apiKey) return writeFile(target, JSON.stringify(safe), { mode: 0o600, flag: "wx" });
  // On resume replace the private file atomically. Never write through an existing link.
  const staging = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(safe), { mode: 0o600, flag: "wx" });
    await rename(staging, target);
  } finally {
    await unlink(staging).catch(() => {});
  }
}

async function linkAgySettings(sourceDir: string, targetDir: string) {
  const source = join(sourceDir, "settings.json");
  const target = join(targetDir, "settings.json");
  return linkInput(source, target, { kind: "file", projectSettings: () => writeAgySettings(source, target, false) });
}

/**
 * Stages a persistent, Agent-owned `agy` home directory configured for Gemini API-key auth
 * (`modelProvider: "gemini"`) without mutating the user's `~/.gemini` settings or copying OAuth tokens.
 */
export async function stageAgyApiKeyHome(
  rootDir: string,
  env: NodeJS.ProcessEnv,
  extraArgs: readonly string[] = [],
  cwd = process.cwd(),
): Promise<{ env: NodeJS.ProcessEnv; extraArgs: string[] }> {
  const parsed = parseAgyDirArgs(env, extraArgs, cwd);
  const appDataName = "antigravity-cli";
  const gemini = join(rootDir, ".gemini");
  const target = join(gemini, appDataName);
  await stageInputs([
    mkdir(join(target, "cache"), { recursive: true, mode: 0o700 }),
    mkdir(join(gemini, "config"), { recursive: true, mode: 0o700 }),
  ]);
  await stageInputs([
    writeAgySettings(join(parsed.appDataPath, "settings.json"), join(target, "settings.json"), true),
    linkSkills(parsed.geminiHome, gemini),
    linkSkills(join(parsed.geminiHome, "config"), join(gemini, "config")),
    linkSkills(parsed.appDataPath, target),
    linkDirIfPresent(join(parsed.appDataPath, "rules"), join(target, "rules")),
    copyInput(join(parsed.geminiHome, "config", "GEMINI.md"), join(gemini, "config", "GEMINI.md")),
    copyInput(join(parsed.geminiHome, "GEMINI.md"), join(gemini, "GEMINI.md")),
  ]);
  return {
    env: { ...sanitizeAgyChildEnv(env), HOME: rootDir, USERPROFILE: rootDir, ANTIGRAVITY_APP_DATA_DIR: target },
    extraArgs: [...parsed.retained, "--gemini-dir", gemini, "--app-data-dir", appDataName, ...parsed.trailing],
  };
}

export const isolateAgyDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const parsed = parseAgyDirArgs(env, extraArgs, cwd);
  const useApiKey = agyUsesApiKey(env);
  const appDataName = "antigravity-cli";
  const source = parsed.appDataPath;
  const gemini = join(directory, ".gemini");
  const target = join(gemini, appDataName);
  await stageInputs([
    mkdir(join(target, "cache"), { recursive: true, mode: 0o700 }),
    mkdir(join(gemini, "config"), { recursive: true, mode: 0o700 }),
  ]);
  if (useApiKey) {
    await writeAgySettings(join(source, "settings.json"), join(target, "settings.json"), true);
  } else {
    const token = "antigravity-oauth-token";
    // Security invariant: NEVER copy plaintext OAuth tokens/credentials into temp directories;
    // symlink them directly to the user's own config directory.
    await stageInputs([
      linkAgySettings(parsed.geminiHome, gemini),
      linkAgySettings(source, target),
      linkFiles(parsed.geminiHome, gemini, ["jetski-standalone-oauth-token", "oauth_creds.json"]),
      linkFiles(source, target, ["auth.json", "user_settings.pb", "cache/antigravity-keyring-unavailable"]),
      (async () => {
        if (
          !(await linkFileIfPresent(join(source, token), join(target, token))) &&
          !env.GEMINI_API_KEY &&
          !env.GOOGLE_API_KEY
        ) {
          // The current CLI reads this legacy credential format from its application directory.
          await linkFileIfPresent(join(parsed.geminiHome, "jetski-standalone-oauth-token"), join(target, token));
        }
      })(),
    ]);
  }
  if (purpose === "commands") {
    await stageInputs([
      linkSkills(parsed.geminiHome, gemini),
      linkSkills(join(parsed.geminiHome, "config"), join(gemini, "config")),
      linkSkills(source, target),
    ]);
  } else if (purpose === "history") {
    await linkDirIfPresent(join(source, "brain"), join(target, "brain"));
  }
  // macOS resolves the login Keychain through HOME. Keep it for native OAuth while
  // isolating ACP state via the directory flags. A disposable home must never use Keychain.
  const fileStore = agyUsesFileStore(env, parsed) || (process.platform === "darwin" && useApiKey);
  return {
    env: {
      ...sanitizeAgyChildEnv(env),
      ...(process.platform === "darwin" && !fileStore ? {} : { HOME: directory, USERPROFILE: directory }),
      ANTIGRAVITY_APP_DATA_DIR: target,
      ...(fileStore ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" } : {}),
    },
    // agy joins the application directory to --gemini-dir and rejects absolute application paths.
    extraArgs: [...parsed.retained, "--gemini-dir", gemini, "--app-data-dir", appDataName, ...parsed.trailing],
  };
};

export const isolateDshDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const source = resolve(cwd, env.DSH_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".dsh"));
  const profile = join("profiles", "acp");
  const patch = join(directory, "discovery.patch.yml");
  // Security invariant: NEVER copy plaintext credentials (.credentials.yaml, .env, auth.json) into temp directories;
  // symlink config and credential files directly.
  await stageInputs([
    linkFiles(source, directory, [
      "settings.yaml",
      "settings.yml",
      "settings.json",
      "config.json",
      ".credentials.yaml",
      ".credentials.yml",
      "credentials.yaml",
      "credentials.yml",
      "credentials.json",
      "auth.json",
      ".env",
      "cordis.patch.yml",
    ]),
    mkdir(join(directory, profile), { recursive: true, mode: 0o700 }).then(() =>
      linkFiles(join(source, profile), join(directory, profile), ["package.json", "cordis.patch.yml"]),
    ),
    ...(purpose === "commands"
      ? [linkSkills(source, directory)]
      : purpose === "history"
        ? [linkDirIfPresent(join(source, "sessions"), join(directory, "sessions"))]
        : []),
    // A native profile may override the default DSH_HOME-relative storage paths.
    writeFile(
      patch,
      JSON.stringify([
        ...(purpose === "history"
          ? []
          : [
              { id: "session-persistence-jsonl", config: { root: join(directory, "sessions") } },
              { id: "session-query-sqlite", config: { path: ":memory:" } },
            ]),
        { id: "storage-json", config: { root: join(directory, "storages") } },
      ]),
      { mode: 0o600 },
    ),
  ]);
  const { flags, trailing } = splitArgs(extraArgs);
  return { env: { ...env, DSH_HOME: directory }, extraArgs: [...flags, "--patch", patch, ...trailing] };
};

export const isolateOmpDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const { retained, trailing } = extractDirFlag(extraArgs, "--session-dir", cwd);
  const home = env.HOME || env.USERPROFILE || homedir();
  const configRoot = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const explicit = env.OMP_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim() || "";
  let source = explicit ? resolve(cwd, explicit) : join(home, ".omp", "agent");
  if (!explicit) {
    for (const candidate of [join(home, ".omp", "agent"), join(home, ".omp"), join(configRoot, "omp")]) {
      const ok = await stat(candidate)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (ok) {
        source = candidate;
        break;
      }
    }
  }
  const agentDir = join(directory, "agent");
  const sessionsDir = join(directory, "sessions");
  const ompRoot = join(directory, ".omp");
  await stageInputs([
    mkdir(agentDir, { recursive: true, mode: 0o700 }),
    mkdir(ompRoot, { recursive: true, mode: 0o700 }),
    ...(purpose === "history" ? [] : [mkdir(sessionsDir, { recursive: true, mode: 0o700 })]),
  ]);
  // Keep only the selected profile's inputs. agent.db is the native credential
  // store. Never copy it or hard-link a SQLite file away from its WAL.
  await stageInputs([
    linkFiles(source, agentDir, [
      "auth.json",
      "config.yml",
      "config.yaml",
      "settings.json",
      "models.yml",
      "models.yaml",
      "models.json",
      "models-store.json",
    ]),
    linkInput(join(source, "agent.db"), join(agentDir, "agent.db"), { kind: "file" }),
    // Reuse installed versioned native libraries instead of unpacking them for every probe.
    linkDirIfPresent(join(home, ".omp", "natives"), join(ompRoot, "natives")),
    ...(purpose === "commands"
      ? ["skills", "commands", "prompts", "extensions", "agents"].map((name) =>
          linkDirIfPresent(join(source, name), join(agentDir, name)),
        )
      : purpose === "history"
        ? ["sessions", "blobs", "custom-session-files"].map((name) =>
            linkDirIfPresent(join(source, name), join(agentDir, name)),
          )
        : []),
  ]);
  // OMP 19 reads PI_CODING_AGENT_DIR and writes its process log under HOME.
  const isolated = {
    ...env,
    HOME: directory,
    USERPROFILE: directory,
    OMP_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
  };
  if (purpose === "history") return { env: isolated, extraArgs };
  return {
    env: { ...isolated, PI_CODING_AGENT_SESSION_DIR: sessionsDir },
    extraArgs: [...retained, "--session-dir", sessionsDir, ...trailing],
  };
};

export const isolateGrokDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const source = resolve(cwd, env.GROK_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".grok"));
  // Never duplicate auth.json secrets into temp directories: symlink config and credentials directly.
  await stageInputs([
    linkFileIfPresent(join(source, "auth.json"), join(directory, "auth.json")),
    linkFileIfPresent(join(source, "config.toml"), join(directory, "config.toml")),
    linkFileIfPresent(join(source, "trusted_folders.toml"), join(directory, "trusted_folders.toml")),
    ...(purpose === "commands"
      ? [linkSkills(source, directory), linkDirIfPresent(join(source, "commands"), join(directory, "commands"))]
      : purpose === "history"
        ? [linkDirIfPresent(join(source, "sessions"), join(directory, "sessions"))]
        : []),
  ]);
  return {
    env: { ...env, GROK_HOME: directory },
    extraArgs: [...extraArgs],
  };
};

export const isolateKiroDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const source = resolve(cwd, env.KIRO_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".kiro"));
  // Mirror `settings/` without `mcp.json` so discovery probes never boot user MCP servers.
  await stageInputs([
    linkFileIfPresent(join(source, "settings.json"), join(directory, "settings.json")),
    mirrorDirExcluding(join(source, "settings"), join(directory, "settings"), new Set(["mcp.json"])),
    linkDirIfPresent(join(source, "auth"), join(directory, "auth")),
    linkDirIfPresent(join(source, "credentials"), join(directory, "credentials")),
    linkDirIfPresent(join(source, "steering"), join(directory, "steering")),
    ...(purpose === "commands"
      ? [
          linkSkills(source, directory),
          linkDirIfPresent(join(source, "agents"), join(directory, "agents")),
          linkDirIfPresent(join(source, "powers"), join(directory, "powers")),
        ]
      : purpose === "history"
        ? [linkDirIfPresent(join(source, "sessions"), join(directory, "sessions"))]
        : []),
  ]);
  return {
    env: { ...env, KIRO_HOME: directory },
    extraArgs: [...extraArgs],
  };
};

export const isolateKimiDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const home = env.HOME || env.USERPROFILE || homedir();
  const explicit = env.KIMI_CODE_HOME?.trim();
  let source = resolve(cwd, explicit || join(home, ".kimi-code"));
  if (!explicit) {
    const primaryExists = await stat(source)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!primaryExists) {
      const legacy = resolve(cwd, join(home, ".kimi"));
      const legacyExists = await stat(legacy)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (legacyExists) source = legacy;
    }
  }
  // Symlink config & OAuth/credential dirs (omitting mcp.json so discovery never boots user MCP servers)
  // so discovery sessions never pollute `~/.kimi-code/sessions` or duplicate secrets.
  await stageInputs([
    linkFileIfPresent(join(source, "config.toml"), join(directory, "config.toml")),
    linkFileIfPresent(join(source, "region"), join(directory, "region")),
    linkDirIfPresent(join(source, "credentials"), join(directory, "credentials")),
    linkDirIfPresent(join(source, "oauth"), join(directory, "oauth")),
    ...(purpose === "commands"
      ? [linkSkills(source, directory), linkDirIfPresent(join(source, "agents"), join(directory, "agents"))]
      : purpose === "history"
        ? [
            linkDirIfPresent(join(source, "sessions"), join(directory, "sessions")),
            linkFileIfPresent(join(source, "session_index.jsonl"), join(directory, "session_index.jsonl")),
          ]
        : []),
  ]);
  return {
    env: { ...env, KIMI_CODE_HOME: directory, KIMI_DISABLE_TELEMETRY: env.KIMI_DISABLE_TELEMETRY || "1" },
    extraArgs: [...extraArgs],
  };
};

export const isolateCodebuddyDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const source = resolve(
    cwd,
    env.CODEBUDDY_CONFIG_DIR?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".codebuddy"),
  );
  // Omit `mcp.json` so discovery probes never boot user MCP servers.
  await stageInputs([
    ...["settings.json", "models.json", "auth.json", "credentials.json", ".credentials.json", "token.json"].map(
      (name) => linkFileIfPresent(join(source, name), join(directory, name)),
    ),
    ...(purpose === "commands"
      ? [
          linkSkills(source, directory),
          linkDirIfPresent(join(source, "commands"), join(directory, "commands")),
          linkDirIfPresent(join(source, "agents"), join(directory, "agents")),
        ]
      : purpose === "history"
        ? [
            linkDirIfPresent(join(source, "sessions"), join(directory, "sessions")),
            linkDirIfPresent(join(source, "projects"), join(directory, "projects")),
          ]
        : []),
  ]);
  return {
    env: { ...env, CODEBUDDY_CONFIG_DIR: directory },
    extraArgs: [...extraArgs],
  };
};

/** Restrict CLI work to temporary stores. Real history always belongs to the selected native profile. */
export const isolateKiloDiscovery: IsolateAcpDiscovery = async (directory, _cwd, launch, purpose) => {
  if (purpose === "history") return launch;
  const { env, extraArgs } = launch;
  const home = env.HOME || env.USERPROFILE || homedir();
  const config = env.KILO_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "kilo");
  const source = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "kilo");
  const data = join(directory, "data", "kilo");
  const settings = join(directory, "config", "kilo");
  await stageInputs([mkdir(data, { recursive: true, mode: 0o700 }), mkdir(settings, { recursive: true, mode: 0o700 })]);
  const providers: Record<string, unknown> = Object.create(null);
  const candidates = [join(config, "kilo.json"), join(config, "kilo.jsonc"), env.KILO_CONFIG];
  const raw = await stageInputs(candidates.map((p) => (p ? readFile(p, "utf8").catch(() => null) : null)));
  const opts: Record<string, unknown> = {};
  for (const content of [...raw, env.KILO_CONFIG_CONTENT]) {
    if (!content?.trim()) continue;
    try {
      const cfg = obj(JSON.parse(stripJsonComments(content)));
      Object.assign(providers, obj(cfg.provider));
      for (const k of ["model", "enabled_providers", "disabled_providers"]) if (cfg[k] !== undefined) opts[k] = cfg[k];
    } catch {
      /* The native CLI reports invalid config during an interactive launch. */
    }
  }
  const auth = env.KILO_AUTH_CONTENT || (await readFile(join(source, "auth.json"), "utf8").catch(() => ""));
  if (purpose === "commands")
    await stageInputs([
      linkSkills(config, settings),
      linkDirIfPresent(join(config, "commands"), join(settings, "commands")),
    ]);
  // Hold provider tokens in the child environment only. Never clone the store or enable user plugins.
  return {
    env: {
      ...env,
      HOME: directory,
      USERPROFILE: directory,
      XDG_DATA_HOME: join(directory, "data"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_CACHE_HOME: join(directory, "cache"),
      XDG_STATE_HOME: join(directory, "state"),
      KILO_CONFIG_DIR: settings,
      KILO_DB: join(data, "kilo.db"),
      KILO_CONFIG: "",
      KILO_CONFIG_CONTENT: JSON.stringify({ ...opts, provider: providers }),
      KILO_AUTH_CONTENT: auth,
      KILO_DISABLE_DEFAULT_PLUGINS: "1",
      KILO_DISABLE_AUTOUPDATE: "1",
      KILO_DISABLE_PROJECT_CONFIG: "1",
      KILO_DISABLE_LSP_DOWNLOAD: "1",
    },
    extraArgs,
  };
};

export const isolateDroidDiscovery: IsolateAcpDiscovery = async (directory, _cwd, launch, purpose) => {
  if (purpose === "history") return launch;
  const { env, extraArgs } = launch;
  const source = join(env.HOME || env.USERPROFILE || homedir(), ".factory");
  const dest = join(directory, ".factory");
  await mkdir(dest, { recursive: true, mode: 0o700 });
  await linkFiles(source, dest, ["auth.json", "auth.json.encrypted", "encryption.key"]);
  if (purpose === "commands") await linkSkills(source, dest);
  const config = await readFile(join(source, "settings.json"), "utf8").catch(() => null);
  if (config) {
    const settings = obj(parseLine(config));
    const models = Array.isArray(settings.customModels)
      ? settings.customModels.map((v) => {
          const m = obj(v);
          return {
            id: m.id,
            model: m.model,
            displayName: m.displayName,
            baseUrl: m.baseUrl,
            provider: m.provider,
            maxContextLimit: m.maxContextLimit,
            maxOutputTokens: m.maxOutputTokens,
            noImageSupport: m.noImageSupport,
            apiKey: m.apiKey ? "discovery" : undefined,
          };
        })
      : [];
    await writeFile(
      join(dest, "settings.json"),
      JSON.stringify({
        customModels: models,
        sessionDefaultSettings: { model: obj(settings.sessionDefaultSettings).model },
      }),
      { mode: 0o600 },
    );
  }
  return { env: { ...env, HOME: directory, USERPROFILE: directory }, extraArgs };
};

export function miniMaxConfigDir(home: string, env: NodeJS.ProcessEnv): string {
  const profile = env.MINIMAX_PROFILE?.trim();
  const base =
    profile && profile !== "default" && /^[A-Za-z0-9_-]+$/.test(profile) ? `.minimax-${profile}` : ".minimax";
  return env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim() || join(home, base);
}

/** MiniMax keeps an owned auth directory, even on signed-out machines with only lock files.
 * Inspect file names only. A populated OAuth namespace must be used in place by mcode.
 */
async function hasMiniMaxAuthStore(dir: string, depth = 0): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && ["auth.json", "credentials.enc", "auth-state.json"].includes(entry.name)) return true;
    // auth/<environment>/<region>/<client>/auth.json
    if (depth < 3 && entry.isDirectory() && (await hasMiniMaxAuthStore(join(dir, entry.name), depth + 1))) return true;
  }
  return false;
}

export const isolateMiniMaxDiscovery: IsolateAcpDiscovery = async (directory, _cwd, launch, purpose) => {
  if (purpose === "history") return launch;
  const { env, extraArgs } = launch;
  const source = miniMaxConfigDir(env.HOME || env.USERPROFILE || homedir(), env);
  // mcode 0.8.8 reserves the ACP session in memory until the first real operation.
  // Its OAuth store rejects symlinked paths. Keep it with its owner and close the reservation.
  const [oauth, runtimeAuth, scope] = await stageInputs([
    hasMiniMaxAuthStore(join(source, "auth")),
    lstat(join(source, "local-runtime.auth.json")).catch(() => null),
    lstat(join(source, "cli-auth.scope.json")).catch(() => null),
  ]);
  if (oauth || runtimeAuth?.isFile() || scope?.isFile()) return launch;
  const dest = join(directory, "mcode");
  await mkdir(dest, { recursive: true, mode: 0o700 });
  const raw = await readFile(join(source, "config.yaml"), "utf8").catch(() => null);
  if (raw) {
    let doc: Record<string, unknown>;
    try {
      doc = obj(parseYaml(raw, { maxAliasCount: 0, logLevel: "silent" }));
    } catch {
      // YAML parse errors may include credential-bearing lines from config.yaml.
      throw new Error("MiniMax Code config.yaml could not be parsed");
    }
    const providers = Object.fromEntries(
      Object.entries(obj(doc.custom_provider)).map(([id, entry]) => {
        const provider = obj(entry);
        const options = obj(provider.options);
        const models = Object.fromEntries(
          Object.entries(obj(provider.models)).map(([name, model]) => {
            const m = obj(model);
            const thinking = obj(m.thinking);
            const limit = obj(m.limit);
            return [
              name,
              {
                reasoning: m.reasoning,
                thinking_config: m.thinking_config,
                ...(Array.isArray(thinking.effortOptions)
                  ? {
                      thinking: {
                        effortOptions: thinking.effortOptions.filter((v) => typeof v === "string"),
                        defaultEffort: thinking.defaultEffort,
                      },
                    }
                  : {}),
                ...(m.limit ? { limit: { context: limit.context, output: limit.output } } : {}),
                contextLimit: m.contextLimit,
                outputLimit: m.outputLimit,
              },
            ];
          }),
        );
        return [
          id,
          {
            name: provider.name,
            api: provider.api,
            kind: provider.kind,
            enabled: provider.enabled,
            models,
            options: {
              baseURL: options.baseURL,
              authMode: options.authMode,
              ...(options.apiKey ? { apiKey: "discovery" } : {}),
            },
          },
        ];
      }),
    );
    await writeFile(
      join(dest, "config.yaml"),
      JSON.stringify({
        defaultModel: doc.defaultModel,
        custom_provider: providers,
        dataContribution: { enabled: false },
      }),
      { mode: 0o600 },
    );
  }
  if (purpose === "commands") await linkSkills(source, dest);
  return { env: { ...env, MINIMAX_DATA_DIR: dest, MCODE_DISABLE_TELEMETRY: "1" }, extraArgs };
};

function stripYamlTopLevelBlock(yaml: string, key: string): string {
  const lines = yaml.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (!skipping) {
      if (new RegExp(`^${key}\\s*:`).test(line)) {
        skipping = true;
        continue;
      }
      out.push(line);
    } else if (/^\S/.test(line) && !line.startsWith("#")) {
      skipping = false;
      out.push(line);
    }
  }
  return out.join("\n");
}

// Hermes starts its gateway in a separate process group. Its PID record is JSON
// and can appear after the ACP parent exits, particularly on a cold start.
async function stopHermesDiscoveryGateway(directory: string): Promise<void> {
  const home = await realpath(directory);
  const readOwner = async () => {
    const raw = await readFile(join(home, "gateway.pid"), "utf8").catch(() => "");
    const record = parseLine(raw);
    if (
      !record ||
      record.kind !== "hermes-gateway" ||
      record.hermes_home !== home ||
      typeof record.pid !== "number" ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 1 ||
      record.pid === process.pid ||
      typeof record.start_time !== "number" ||
      !Number.isSafeInteger(record.start_time) ||
      record.start_time <= 0 ||
      !Array.isArray(record.argv) ||
      !record.argv.includes("gateway") ||
      !record.argv.includes("run") ||
      !record.argv.includes("--idle-exit")
    )
      return null;
    return { pid: record.pid, start: record.start_time };
  };
  let owner = await readOwner();
  if (!owner && (await stat(join(home, "logs", "gateway-stdio.log")).catch(() => null))?.isFile()) {
    // The launcher opens this log before spawning the child. Keep the home
    // intact while it publishes ownership, otherwise it can recreate the home.
    // A cancelled cold start may still be importing gateway plugins in a
    // detached process. Its PID record is published after those imports.
    const deadline = Date.now() + 45_000;
    while (!owner && Date.now() < deadline) {
      await delay(250);
      owner = await readOwner();
    }
  }
  if (!owner) return;
  const { pid, start } = owner;
  try {
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      await delay(50);
      process.kill(pid, 0);
    }
    const current = await readOwner();
    if (current?.pid !== pid || current.start !== start) return;
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 10; i++) {
      await delay(25);
      process.kill(pid, 0);
    }
  } catch {
    // Already exited.
  }
}

export const isolateHermesDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  // Catalog discovery starts in the disposable directory. Resolve relative native
  // settings against the original launch directory before changing HERMES_HOME.
  const base = cwd === directory ? process.cwd() : cwd;
  const source = resolve(base, env.HERMES_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".hermes"));
  const tools = resolve(base, env.HERMES_RUNTIME_DIR?.trim() || join(source, "tools"));
  const runtime = await realpath(tools).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return tools;
  });
  // The gateway rewrites its cache on startup. Seed only model metadata into a
  // private cache and keep plugin commands out of background catalog probes.
  const cache = join(directory, "cache");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const writeSanitizedConfig = async (name: string) => {
    try {
      const raw = await readFile(join(source, name), "utf8");
      const config = stripYamlTopLevelBlock(raw, "mcp_servers");
      await writeFile(
        join(directory, name),
        purpose === "catalog" ? stripYamlTopLevelBlock(config, "plugins") : config,
        {
          mode: 0o600,
        },
      );
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  await stageInputs([
    writeSanitizedConfig("config.yaml"),
    writeSanitizedConfig("config.yml"),
    ...[
      ".env",
      "auth.json",
      "portal_auth.json",
      "oauth.json",
      "models_dev_cache.json",
      "models_dev_cache.etag",
      "provider_models_cache.json",
    ].map((name) => linkFileIfPresent(join(source, name), join(directory, name))),
    linkDirIfPresent(join(source, "installs"), join(directory, "installs")),
    linkDirIfPresent(join(source, "runtime"), join(directory, "runtime")),
    ...["model_catalog.json", "reasoning_caps.json", "openrouter_curated_catalog.json"].map((name) =>
      copyInput(join(source, "cache", name), join(cache, name)),
    ),
    ...(purpose === "commands"
      ? [linkSkills(source, directory), linkDirIfPresent(join(source, "plugins"), join(directory, "plugins"))]
      : purpose === "history"
        ? [
            linkDirIfPresent(join(source, "sessions"), join(directory, "sessions")),
            linkFiles(source, directory, ["state.db", "state.db-wal", "state.db-shm"]),
          ]
        : []),
  ]);
  return {
    env: {
      ...env,
      HERMES_HOME: directory,
      // A remote gateway would create probe sessions outside the private home.
      HERMES_TUI_GATEWAY_URL: "",
      // Hermes can republish the shared checkout launchers during startup. A tools symlink
      // under the disposable home would bake that temporary path into both launchers.
      HERMES_RUNTIME_DIR: runtime,
      HERMES_DISABLE_LAZY_INSTALLS: "1",
    },
    extraArgs: [...extraArgs],
    cleanup: () => stopHermesDiscoveryGateway(directory),
  };
};

function extractDirFlag(
  extraArgs: readonly string[],
  flagName: string,
  cwd: string,
): { dir: string | null; retained: string[]; trailing: string[] } {
  const { flags, trailing } = splitArgs(extraArgs);
  const retained: string[] = [];
  let dir: string | null = null;
  const escaped = flagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:=(.*))?$`);
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === undefined) continue;
    const match = pattern.exec(flag);
    if (!match) {
      retained.push(flag);
      continue;
    }
    const raw = match[1] !== undefined ? match[1] : flags[++i];
    if (raw?.trim()) dir = resolve(cwd, raw.trim());
  }
  return { dir, retained, trailing: [...trailing] };
}

const QODER_SECRET_KEY_RE =
  /(?:api[_-]?key|token|secret|password|auth[_-]?header|authorization|cookie|private[_-]?key)/i;

function redactProviderSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactProviderSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (QODER_SECRET_KEY_RE.test(k) && typeof v === "string" && v.trim()) {
      out[k] = "redacted-discovery-placeholder";
    } else {
      out[k] = redactProviderSecrets(v);
    }
  }
  return out;
}

/**
 * Isolates Qoder CLI discovery via `--config-dir <directory>`.
 *
 * Qoder ACP's `session/set_config_option(model)` calls `setModel(..., { persisted: true })`,
 * which writes `model.name` back to `settings.json`. Writing a sanitized private copy of
 * `settings.json` (with `mcpServers`/`hooks` stripped and provider API keys redacted so no
 * plaintext credentials are duplicated on disk) while symlinking `.auth/` guarantees discovery
 * never mutates `~/.qoder/settings.json`, never boots user MCP servers or hooks, and never
 * leaks probe sessions into `~/.qoder/projects`.
 */
export const isolateQoderDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const parsed = extractDirFlag(extraArgs, "--config-dir", cwd);
  const home = env.HOME || env.USERPROFILE || homedir();
  const source = parsed.dir ?? resolve(cwd, env.QODER_CONFIG_DIR?.trim() || join(home, ".qoder"));
  const writeSanitizedSettings = async () => {
    try {
      const raw = await readFile(join(source, "settings.json"), "utf8");
      const data = JSON.parse(stripJsonComments(raw)) as unknown;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const sanitized = redactProviderSecrets(data) as Record<string, unknown>;
      delete sanitized.mcpServers;
      delete sanitized.hooks;
      await writeFile(join(directory, "settings.json"), `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      if (!isMissing(error)) {
        // Malformed user settings: let Qoder run with defaults in isolated dir.
      }
    }
  };
  await stageInputs([
    writeSanitizedSettings(),
    linkDirIfPresent(join(source, ".auth"), join(directory, ".auth")),
    linkFiles(source, directory, ["auth.json", "token.json", "umid-cache.json", "installation_id"]),
    ...(purpose === "commands"
      ? [
          linkSkills(source, directory),
          linkDirIfPresent(join(source, "plugins"), join(directory, "plugins")),
          linkDirIfPresent(join(source, "external-commands"), join(directory, "external-commands")),
          linkDirIfPresent(join(source, "agents"), join(directory, "agents")),
        ]
      : purpose === "history"
        ? [
            linkDirIfPresent(join(source, "projects"), join(directory, "projects")),
            linkDirIfPresent(join(source, "sessions"), join(directory, "sessions")),
          ]
        : []),
  ]);
  return {
    env: { ...env },
    extraArgs: [...parsed.retained, "--config-dir", directory, ...parsed.trailing],
  };
};

/**
 * Isolates Goose ACP discovery via `XDG_CONFIG_HOME` / `XDG_DATA_HOME`.
 * Strips top-level `extensions:` from a private `config.yaml` copy (no secrets live in
 * `config.yaml`) and symlinks `secrets.yaml` and `custom_providers/` directly so probes never
 * boot user MCP extensions, never duplicate secrets, and never touch `~/.local/share/goose`.
 */
export const isolateGooseDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const home = env.HOME || env.USERPROFILE || homedir();
  const sourceConfigRoot = resolve(cwd, env.XDG_CONFIG_HOME?.trim() || join(home, ".config"));
  const source = join(sourceConfigRoot, "goose");
  const targetConfigRoot = join(directory, "config");
  const targetGoose = join(targetConfigRoot, "goose");
  const targetDataRoot = join(directory, "data");
  await stageInputs([
    mkdir(targetGoose, { recursive: true, mode: 0o700 }),
    mkdir(targetDataRoot, { recursive: true, mode: 0o700 }),
  ]);
  const writeSanitizedConfig = async () => {
    try {
      const raw = await readFile(join(source, "config.yaml"), "utf8");
      await writeFile(join(targetGoose, "config.yaml"), stripYamlTopLevelBlock(raw, "extensions"), { mode: 0o600 });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  const sourceDataRoot = resolve(cwd, env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"));
  await stageInputs([
    writeSanitizedConfig(),
    linkFileIfPresent(join(source, "secrets.yaml"), join(targetGoose, "secrets.yaml")),
    linkDirIfPresent(join(source, "custom_providers"), join(targetGoose, "custom_providers")),
    ...(purpose === "commands"
      ? [linkSkills(source, targetGoose), linkDirIfPresent(join(source, "recipes"), join(targetGoose, "recipes"))]
      : purpose === "history"
        ? [linkDirIfPresent(join(sourceDataRoot, "goose"), join(targetDataRoot, "goose"))]
        : []),
  ]);
  return {
    env: { ...env, XDG_CONFIG_HOME: targetConfigRoot, XDG_DATA_HOME: targetDataRoot },
    extraArgs: [...extraArgs],
  };
};

/**
 * Isolates Devin ACP discovery via `XDG_CONFIG_HOME` / `XDG_DATA_HOME`.
 * Symlinks `config.json` (omitting `mcp_config.json`), `credentials.toml`, and read-only CLI
 * runtime artifacts (`_versions`, `plugins`, `plugins_cache`, `app_state.json`, `installation_id`)
 * so probes never boot user MCP servers, never duplicate credentials, and never touch `sessions.db`.
 */
export const isolateDevinDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const parsed = extractDirFlag(extraArgs, "--config", cwd);
  const home = env.HOME || env.USERPROFILE || homedir();
  const sourceConfigRoot = resolve(cwd, env.XDG_CONFIG_HOME?.trim() || join(home, ".config"));
  const sourceDataRoot = resolve(cwd, env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"));
  const sourceConfig = join(sourceConfigRoot, "devin");
  const sourceData = join(sourceDataRoot, "devin");
  const targetConfigRoot = join(directory, "config");
  const targetConfig = join(targetConfigRoot, "devin");
  const targetDataRoot = join(directory, "data");
  const targetData = join(targetDataRoot, "devin");
  const targetCli = join(targetData, "cli");
  await stageInputs([
    mkdir(targetConfig, { recursive: true, mode: 0o700 }),
    mkdir(targetCli, { recursive: true, mode: 0o700 }),
  ]);
  const linkDevinConfig = async () => {
    if (parsed.dir) {
      const info = await stat(parsed.dir).catch(() => null);
      if (info?.isFile()) {
        if (await linkFileIfPresent(parsed.dir, join(targetConfig, "config.json"))) return;
      } else if (info?.isDirectory()) {
        if (await linkFileIfPresent(join(parsed.dir, "config.json"), join(targetConfig, "config.json"))) return;
      }
    }
    await linkFileIfPresent(join(sourceConfig, "config.json"), join(targetConfig, "config.json"));
  };
  await stageInputs([
    linkDevinConfig(),
    linkFileIfPresent(join(sourceData, "credentials.toml"), join(targetData, "credentials.toml")),
    linkDirIfPresent(join(sourceData, "cli", "_versions"), join(targetCli, "_versions")),
    linkDirIfPresent(join(sourceData, "cli", "plugins"), join(targetCli, "plugins")),
    linkDirIfPresent(join(sourceData, "cli", "plugins_cache"), join(targetCli, "plugins_cache")),
    linkFiles(join(sourceData, "cli"), targetCli, ["app_state.json", "installation_id"]),
    ...(purpose === "commands"
      ? [linkSkills(sourceConfig, targetConfig)]
      : purpose === "history"
        ? [linkFiles(join(sourceData, "cli"), targetCli, ["sessions.db", "sessions.db-wal", "sessions.db-shm"])]
        : []),
  ]);
  return {
    env: { ...env, XDG_CONFIG_HOME: targetConfigRoot, XDG_DATA_HOME: targetDataRoot },
    extraArgs: [...parsed.retained, ...parsed.trailing],
  };
};

/**
 * Isolates GitHub Copilot CLI ACP discovery via `COPILOT_HOME` / `XDG_CONFIG_HOME`.
 * Respects isolated profile env vars (`COPILOT_HOME` / `XDG_CONFIG_HOME`) without leaking
 * host `~/.copilot`, omits `mcp-config.json` and `hooks`, and prevents session-state writes
 * from polluting `~/.copilot/session-state`.
 */
export const isolateCopilotDiscovery: IsolateAcpDiscovery = async (directory, cwd, { env, extraArgs }, purpose) => {
  const home = env.HOME || env.USERPROFILE || homedir();
  const explicitCopilotHome = env.COPILOT_HOME?.trim() || "";
  const explicitXdgConfig = env.XDG_CONFIG_HOME?.trim() || "";
  const isIsolated = Boolean(explicitCopilotHome || explicitXdgConfig);
  const candidateDirs: string[] = [];
  const ghHostsCandidates: string[] = [];
  if (isIsolated) {
    if (explicitCopilotHome) candidateDirs.push(resolve(cwd, explicitCopilotHome));
    if (explicitXdgConfig) {
      const xdg = resolve(cwd, explicitXdgConfig);
      candidateDirs.push(join(xdg, "copilot"), xdg);
      ghHostsCandidates.push(join(xdg, "github-copilot", "hosts.json"));
    }
  } else {
    const defaultConfig = join(home, ".config");
    candidateDirs.push(join(home, ".copilot"), join(defaultConfig, "copilot"));
    ghHostsCandidates.push(join(defaultConfig, "github-copilot", "hosts.json"));
  }
  const targetHome = join(directory, "copilot");
  const targetXdg = join(directory, "xdg-config");
  const targetGh = join(targetXdg, "github-copilot");
  await stageInputs([
    mkdir(targetHome, { recursive: true, mode: 0o700 }),
    mkdir(targetGh, { recursive: true, mode: 0o700 }),
  ]);
  await linkDirIfPresent(targetHome, join(targetXdg, "copilot"));
  // Link first matching file per candidate dir (never duplicating credentials, never linking mcp-config/hooks/session-state).
  for (const name of ["config.json", "providers.json", "hosts.json", "oauth.json", "settings.json"]) {
    for (const dir of candidateDirs) {
      if (await linkFileIfPresent(join(dir, name), join(targetHome, name))) break;
    }
  }
  for (const ghHosts of ghHostsCandidates) {
    if (await linkFileIfPresent(ghHosts, join(targetGh, "hosts.json"))) break;
  }
  if (purpose === "commands") {
    for (const name of ["skills", "agents", "installed-plugins"]) {
      for (const dir of candidateDirs) {
        if (await linkDirIfPresent(join(dir, name), join(targetHome, name))) break;
      }
    }
  } else if (purpose === "history") {
    for (const dir of candidateDirs) {
      if (await linkDirIfPresent(join(dir, "session-state"), join(targetHome, "session-state"))) break;
    }
  }
  return {
    env: { ...env, COPILOT_HOME: targetHome, XDG_CONFIG_HOME: targetXdg },
    extraArgs: [...extraArgs],
  };
};

/** Cline v3 re-adopts sessions from their manifest and starts a session during load.
 * Stage only the requested files in a private store, since even replay can write metadata.
 */
async function stageClineReplay(source: string, dest: string, id: string): Promise<void> {
  if (!/^[a-z0-9_-]{1,160}$/i.test(id)) return;
  const base = join(source, "data", "sessions", id);
  if (!(await lstat(base).catch(() => null))?.isDirectory()) return;
  const out = join(dest, "sessions", id);
  await mkdir(out, { recursive: true, mode: 0o700 });
  for (const suffix of [".messages.json", ".compaction.json", ".json"]) {
    const name = id + suffix;
    const path = join(base, name);
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size > (suffix === ".json" ? 2 : 64) * 1024 * 1024) continue;
    if (suffix === ".json") {
      const manifest = obj(parseLine(await readFile(path, "utf8")));
      if (manifest.session_id !== id) continue;
      manifest.messages_path = join(out, `${id}.messages.json`);
      if (manifest.compaction_path) manifest.compaction_path = join(out, `${id}.compaction.json`);
      await writeFile(join(out, name), JSON.stringify(manifest), { mode: 0o600 });
    } else {
      await copyInput(path, join(out, name));
    }
  }
}

/**
 * Isolates Cline ACP discovery via `CLINE_DIR` (honoring any explicit `--config` override).
 * Symlinks credentials and provider state (`secrets.json`, `data/secrets.json`, `data/globalState.json`)
 * without linking MCP settings or `tasks/`, so probes never boot user MCP servers or pollute tasks.
 */
export const isolateClineDiscovery: IsolateAcpDiscovery = async (
  directory,
  cwd,
  { env, extraArgs },
  purpose,
  nativeId,
) => {
  const parsed = extractDirFlag(extraArgs, "--config", cwd);
  const home = env.HOME || env.USERPROFILE || homedir();
  const source = parsed.dir ?? resolve(cwd, env.CLINE_DIR?.trim() || join(home, ".cline"));
  const targetData = join(directory, "data");
  await mkdir(targetData, { recursive: true, mode: 0o700 });
  if (purpose === "history" && nativeId) await stageClineReplay(source, targetData, nativeId);
  // Cline 3 keeps provider credentials under data/settings. Link only this store, never MCP configuration.
  const providerStore = join(source, "data", "settings", "providers.json");
  if ((await stat(providerStore).catch(() => null))?.isFile()) {
    const settings = join(targetData, "settings");
    await mkdir(settings, { recursive: true, mode: 0o700 });
    await linkFileIfPresent(providerStore, join(settings, "providers.json"));
  }
  await stageInputs([
    linkFiles(source, directory, ["secrets.json", "cli-node-extra-ca-certs.pem"]),
    linkFiles(join(source, "data"), targetData, ["secrets.json", "globalState.json"]),
    ...(purpose === "commands"
      ? [linkSkills(source, directory), linkDirIfPresent(join(source, "agents"), join(directory, "agents"))]
      : purpose === "history"
        ? [linkDirIfPresent(join(source, "tasks"), join(directory, "tasks"))]
        : []),
  ]);
  return {
    env: { ...env, CLINE_DIR: directory },
    extraArgs: [...parsed.retained, ...parsed.trailing],
  };
};

const SAFE_AGY_NATIVE_ID = /^[a-zA-Z0-9_-]{8,128}$/;

function extractAgyUserRequest(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  const body = (match?.[1] ?? raw).trim();
  // Strip injected carried-context / protocol envelopes when synthesizing short previews/titles.
  const stripped = body
    .replace(/<carried_context\b[^>]*>[\s\S]*?<\/carried_context>/gu, "")
    .replace(/<carried_context\b[^>]*>[\s\S]*$/gu, "")
    .trim();
  return stripped || body;
}

function parseIsoTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Zero-process bounded disk reader for Antigravity (`agy`) native session transcripts at
 * `<appDataPath>/brain/<nativeId>/.system_generated/logs/transcript.jsonl`.
 * Returns `null` when no local transcript file exists so callers can fall back to ACP `session/load`.
 */
export async function readAgyDiskHistory(
  nativeId: string,
  env: NodeJS.ProcessEnv,
  extraArgs: readonly string[] = [],
  cwd = process.cwd(),
): Promise<NativeHistoryTurn[] | null> {
  if (!SAFE_AGY_NATIVE_ID.test(nativeId)) return null;
  const parsedDirs = parseAgyDirArgs(env, extraArgs, cwd);
  const logsDir = join(parsedDirs.appDataPath, "brain", nativeId, ".system_generated", "logs");
  let transcriptPath: string | null = null;
  for (const filename of ["transcript.jsonl", "transcript_full.jsonl"]) {
    const candidate = join(logsDir, filename);
    try {
      const info = await stat(candidate);
      if (info.isFile() && info.size > 0) {
        transcriptPath = candidate;
        break;
      }
    } catch {
      // Try next transcript filename.
    }
  }
  if (!transcriptPath) return null;

  interface DraftTurn {
    userText: string;
    assistantText: string;
    reasoningText: string | null;
    model: string | null;
    timestamp: number | null;
    lastStepType: string;
    lastStepStatus: string;
    hasFinalAnswer: boolean;
  }

  const drafts: DraftTurn[] = [];
  let current: DraftTurn | null = null;
  let lastPhase: "full" | "head" | "tail" | null = null;

  const finalize = (draft: DraftTurn, index: number): NativeHistoryTurn => {
    const upper = draft.lastStepStatus.toUpperCase();
    let status: NativeHistoryTurn["status"] = "unknown";
    if (draft.hasFinalAnswer && draft.lastStepType === "PLANNER_RESPONSE" && upper === "DONE") {
      status = "completed";
    } else if (upper === "CANCELED" || upper === "CANCELLED") {
      status = "interrupted";
    } else if (upper === "ERROR" || upper === "FAILED") {
      status = "failed";
    }
    return {
      turnIndex: index + 1,
      userText: draft.userText,
      assistantText: draft.assistantText,
      ...(draft.reasoningText ? { reasoningText: draft.reasoningText } : {}),
      ...(draft.model ? { model: draft.model } : {}),
      status,
      timestamp: draft.timestamp,
    };
  };

  try {
    const result = await readBoundedJsonlTurns<NativeHistoryTurn>(
      transcriptPath,
      { maxFullScanBytes: 8 * 1024 * 1024, headBytes: 64 * 1024, tailBytes: 2 * 1024 * 1024 },
      {
        onLine(line, phase) {
          if (phase === "tail" && lastPhase === "head") {
            // Keep `current` as the fallback turn if a single giant turn spanned head → tail.
          }
          lastPhase = phase;
          const record = parseLine(line);
          if (!record) return;
          const source = str(record.source).toUpperCase();
          const type = str(record.type).toUpperCase();
          const status = str(record.status).toUpperCase();
          if (source === "USER_EXPLICIT" && type === "USER_INPUT") {
            current = {
              userText: extractAgyUserRequest(str(record.content)),
              assistantText: "",
              reasoningText: null,
              model: null,
              timestamp: parseIsoTimestamp(record.created_at),
              lastStepType: type,
              lastStepStatus: status,
              hasFinalAnswer: false,
            };
            drafts.push(current);
            return;
          }
          if (!current) return;
          // Ignore low-priority system notices injected between turns when computing terminal turn status.
          if (source === "SYSTEM" && type === "SYSTEM_MESSAGE") return;
          current.lastStepType = type;
          current.lastStepStatus = status;
          const model = str(record.model).trim();
          if (model) current.model = model;
          if (type === "PLANNER_RESPONSE") {
            const content = str(record.content).trim();
            const thinking = str(record.thinking).trim();
            if (thinking) current.reasoningText = thinking;
            if (content) {
              current.assistantText = content;
              current.hasFinalAnswer = status === "DONE";
            } else {
              current.hasFinalAnswer = false;
            }
          } else {
            current.hasFinalAnswer = false;
          }
        },
        getTurns() {
          return drafts.map((draft, i) => finalize(draft, i));
        },
      },
    );
    return result.turns;
  } catch {
    return null;
  }
}

export type AgyReadOnlySqliteRunner = (
  dbPath: string,
  sql: string,
  params?: readonly unknown[],
) => AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>;

function parseAgyWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const trimmed = raw.trim();
  const uris: string[] = [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && item.trim()) uris.push(item.trim());
        }
      }
    } catch {
      return [];
    }
  } else {
    uris.push(trimmed);
  }
  const paths: string[] = [];
  for (const uri of uris) {
    if (uri.startsWith("file://")) {
      try {
        paths.push(fileURLToPath(uri));
      } catch {
        // Ignore malformed file URI
      }
    } else {
      paths.push(uri);
    }
  }
  return paths;
}

function extractAgyWorkspaceFromText(raw: string): string | null {
  const match = /Active Workspaces:\s*\n\s*-\s*([^\n\r]+)/u.exec(raw);
  const candidate = match?.[1]?.trim();
  return candidate && (candidate.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(candidate)) ? candidate : null;
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx] as T);
    }
  };
  await stageInputs(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

/**
 * Zero-process disk discovery for Antigravity (`agy`) native sessions under
 * `<appDataPath>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
 * paired with optional read-only `<appDataPath>/conversation_summaries.db` metadata.
 */
export async function discoverAgyDiskSessions(
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraArgs: readonly string[] = [],
  opts?: {
    limit?: number;
    scope?: "workspace" | "all";
    signal?: AbortSignal;
    queryReadOnlySqlite?: AgyReadOnlySqliteRunner;
  },
): Promise<NativeSessionSummary[]> {
  if (opts?.signal?.aborted) return [];
  const limit = Math.max(1, opts?.limit ?? 30);
  const scope = opts?.scope ?? "workspace";
  const parsedDirs = parseAgyDirArgs(env, extraArgs, cwd);
  const brainRoot = join(parsedDirs.appDataPath, "brain");

  let entries: Dirent[];
  try {
    entries = await readdir(brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaryMap = new Map<string, { title: string | null; cwds: string[] }>();
  if (opts?.queryReadOnlySqlite) {
    const dbPath = join(parsedDirs.appDataPath, "conversation_summaries.db");
    try {
      const info = await stat(dbPath);
      if (info.isFile() && info.size > 0) {
        const rows = opts.queryReadOnlySqlite(
          dbPath,
          "SELECT conversation_id, title, workspace_uris FROM conversation_summaries",
        );
        for await (const row of rows) {
          if (opts.signal?.aborted) return [];
          const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
          if (!id || !SAFE_AGY_NATIVE_ID.test(id)) continue;
          const title = typeof row.title === "string" ? sanitizeNativeTitle(row.title) : null;
          const cwds = parseAgyWorkspaceUris(row.workspace_uris);
          if (title || cwds.length > 0) summaryMap.set(id, { title, cwds });
        }
      }
    } catch {
      // Fall back cleanly to transcript headers when summary DB is missing or locked.
    }
  }

  const dirNames = entries.filter((e) => e.isDirectory() && SAFE_AGY_NATIVE_ID.test(e.name)).map((e) => e.name);
  if (dirNames.length === 0) return [];

  const targetCwd = scope === "workspace" ? await normalizeCwdKey(cwd) : null;
  const normalizedCwdCache = new Map<string, Promise<string>>();
  const resolveCwdKey = (dir: string) => {
    let p = normalizedCwdCache.get(dir);
    if (!p) {
      p = normalizeCwdKey(dir);
      normalizedCwdCache.set(dir, p);
    }
    return p;
  };

  // Pre-filter known non-matching workspace entries before hitting disk for transcript stats when scoped.
  const eligibleNames: string[] = [];
  for (const name of dirNames) {
    if (opts?.signal?.aborted) return [];
    const meta = summaryMap.get(name);
    if (targetCwd && meta && meta.cwds.length > 0) {
      let matchedAny = false;
      for (const candidateCwd of meta.cwds) {
        if ((await resolveCwdKey(candidateCwd)) === targetCwd) {
          matchedAny = true;
          break;
        }
      }
      if (!matchedAny) continue;
    }
    eligibleNames.push(name);
  }

  const statted = await mapBounded(eligibleNames, 16, async (nativeId) => {
    if (opts?.signal?.aborted) return null;
    const logsDir = join(brainRoot, nativeId, ".system_generated", "logs");
    for (const filename of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const filePath = join(logsDir, filename);
      try {
        const info = await stat(filePath);
        if (info.isFile() && info.size > 0) {
          return { nativeId, filePath, mtimeMs: Math.trunc(info.mtimeMs) };
        }
      } catch {
        // Try next transcript filename
      }
    }
    return null;
  });

  const sorted = statted
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxCandidates = scope === "all" ? Math.max(limit * 2, limit + 16) : Math.max(limit * 4, 120);
  const candidates = sorted.slice(0, maxCandidates);

  const hydrated = await mapBounded(candidates, 16, async (item): Promise<NativeSessionSummary | null> => {
    if (opts?.signal?.aborted) return null;
    const meta = summaryMap.get(item.nativeId);
    const head = await readJsonlHead(item.filePath, 32 * 1024, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
    }).catch(() => null);
    let firstPrompt: string | null = null;
    let inferredCwd: string | null = null;
    let userTurns = 0;
    if (head) {
      for (const line of head.lines) {
        const record = parseLine(line);
        if (!record) continue;
        const source = str(record.source).toUpperCase();
        const type = str(record.type).toUpperCase();
        if (source === "USER_EXPLICIT" && type === "USER_INPUT") {
          userTurns += 1;
          const rawContent = str(record.content);
          if (!firstPrompt) {
            const cleaned = extractAgyUserRequest(rawContent).replace(/\s+/gu, " ").trim();
            if (cleaned) firstPrompt = cleaned;
          }
          if (!inferredCwd) inferredCwd = extractAgyWorkspaceFromText(rawContent);
        } else if (!inferredCwd) {
          const rawContent = str(record.content);
          if (rawContent.includes("Active Workspaces:")) {
            inferredCwd = extractAgyWorkspaceFromText(rawContent);
          }
        }
      }
    }

    const sessionCwd = meta?.cwds[0] ?? inferredCwd ?? null;
    if (targetCwd) {
      const candidateCwds = meta?.cwds.length ? meta.cwds : inferredCwd ? [inferredCwd] : [];
      if (candidateCwds.length === 0) return null;
      let matchedCwd = false;
      for (const c of candidateCwds) {
        if ((await resolveCwdKey(c)) === targetCwd) {
          matchedCwd = true;
          break;
        }
      }
      if (!matchedCwd) return null;
    }

    const cleanPrompt = firstPrompt ? stripInjectedPromptEnvelopes(firstPrompt).replace(/\s+/gu, " ").trim() : "";
    const rawTitle = meta?.title || (cleanPrompt ? sanitizeNativeTitle(cleanPrompt) : null) || cleanPrompt || null;
    const title = rawTitle
      ? rawTitle.length > 100
        ? `${rawTitle.slice(0, 99)}…`
        : rawTitle
      : `Antigravity ${item.nativeId.slice(0, 8)}`;
    const previewRaw = cleanPrompt || meta?.title || null;
    const preview = previewRaw ? (previewRaw.length > 240 ? `${previewRaw.slice(0, 239)}…` : previewRaw) : null;

    return {
      executor: "agy",
      nativeId: item.nativeId,
      title,
      cwd: sessionCwd,
      updatedAt: item.mtimeMs,
      turnCount: head?.eof ? (userTurns > 0 ? userTurns : null) : userTurns > 0 ? userTurns : null,
      preview,
    };
  });

  const out: NativeSessionSummary[] = [];
  for (const s of hydrated) {
    if (!s) continue;
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}
