// Child-process plumbing shared by every adapter: binary discovery, bounded commands,
// process-group spawn, JSON-lines framing and clean termination.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { access, lstat, open, stat } from "node:fs/promises";
import { homedir, constants as osConstants, setPriority, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ManagedNpmExecutor, stripAnsiEscapes } from "@ramulus/core";
import { readManagedBinary } from "../managed-binary.ts";
import type { AdapterOptions } from "../types.ts";
import { AgentError, errorMessage } from "./errors.ts";
import { type JsonObject, parseLine, redact } from "./json.ts";

import {
  isWindowsLauncher,
  normalizeWindowsEnv,
  resolveLaunchCommand,
  windowsCandidates,
  windowsDirectories,
  windowsEnv,
} from "./windows-launch.ts";

export function captureInstallationDirs(options: AdapterOptions): AdapterOptions {
  return process.platform === "win32" && !options.installationDirs
    ? { ...options, installationDirs: collectExtraUserBinDirs(options.env) }
    : options;
}

// Scope scheduling hints to discovery. Interactive Agent turns run at their normal priority.
const discovery = new AsyncLocalStorage<boolean>();

export function withDiscoveryPriority<T>(fn: () => T): T {
  return discovery.run(true, fn);
}

function lowerDiscoveryPriority(pid: number | undefined) {
  if (!pid || !discovery.getStore()) return;
  try {
    setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Short-lived helpers may already have exited. Scheduling is a best-effort hint.
  }
}

/** Short TTL for PATH-based binary & toolchain discovery caches. */
export const BINARY_CACHE_TTL_MS = 15_000;
const MAX_BINARY_CACHE_ENTRIES = 512;
const PATH_BATCH_SIZE = 8;

let binaryCacheEpoch = 0;
const binaryPathCache = new Map<string, { value: string | null; expiresAt: number }>();
const binaryInFlight = new Map<string, Promise<string | null>>();
type ManagedBinaryEntry = { path: string; version?: string } | null;
type ManagedBinaryCacheRecord = { value: ManagedBinaryEntry; pointerSig: string; entrySig: string };
const managedBinaryCache = new Map<string, ManagedBinaryCacheRecord>();
const managedBinaryInFlight = new Map<string, Promise<ManagedBinaryEntry>>();
const envNodeCache = new Map<string, { value: Promise<boolean>; expiresAt: number }>();

/** Monotonic invalidation counter shared across binary, npm, and toolchain caches. */
export function getBinaryCacheEpoch(): number {
  return binaryCacheEpoch;
}

/** Clear cached PATH binary / toolchain / npm lookups (call after software install, update, rollback, or uninstall). */
export function invalidateBinaryCache(): void {
  binaryCacheEpoch += 1;
  binaryPathCache.clear();
  binaryInFlight.clear();
  managedBinaryCache.clear();
  managedBinaryInFlight.clear();
  envNodeCache.clear();
}

async function statSignature(path: string): Promise<{ sig: string; isSymlink: boolean } | null> {
  try {
    const info = await lstat(path);
    return { sig: `${info.ino}:${info.size}:${info.mtimeMs}`, isSymlink: info.isSymbolicLink() };
  } catch {
    return null;
  }
}

async function readManagedBinaryCached(managedRoot: string, id: ManagedNpmExecutor): Promise<ManagedBinaryEntry> {
  const epoch = binaryCacheEpoch;
  const cacheKey = `${epoch}\0${managedRoot}\0${id}`;
  const pointerPath = join(managedRoot, id, "current.json");
  const pointerStat = await statSignature(pointerPath);
  if (!pointerStat) {
    managedBinaryCache.delete(cacheKey);
    return null;
  }
  const cached = managedBinaryCache.get(cacheKey);
  if (cached && !pointerStat.isSymlink && cached.pointerSig === pointerStat.sig) {
    if (!cached.value) return null;
    const entryStat = await statSignature(cached.value.path);
    if (entryStat && !entryStat.isSymlink && entryStat.sig === cached.entrySig) {
      return cached.value;
    }
    managedBinaryCache.delete(cacheKey);
  }
  // An atomic replacement can finish while a previous selection is being read.
  // Only readers of the same pointer may share that pending lookup.
  const flightKey = `${cacheKey}\0${pointerStat.sig}`;
  const existing = managedBinaryInFlight.get(flightKey);
  if (existing) return existing;
  const pending = readManagedBinary(managedRoot, id)
    .then(async (found) => {
      if (epoch === binaryCacheEpoch && !pointerStat.isSymlink) {
        const afterPointer = await statSignature(pointerPath);
        const entryStat = found ? await statSignature(found.path) : null;
        if (
          afterPointer?.sig === pointerStat.sig &&
          !afterPointer.isSymlink &&
          (!found || (entryStat && !entryStat.isSymlink))
        ) {
          if (managedBinaryCache.size >= MAX_BINARY_CACHE_ENTRIES) {
            const oldest = managedBinaryCache.keys().next();
            if (!oldest.done) managedBinaryCache.delete(oldest.value);
          }
          managedBinaryCache.set(cacheKey, {
            value: found,
            pointerSig: afterPointer.sig,
            entrySig: entryStat?.sig ?? "",
          });
        }
      }
      return found;
    })
    .finally(() => {
      if (managedBinaryInFlight.get(flightKey) === pending) managedBinaryInFlight.delete(flightKey);
    });
  managedBinaryInFlight.set(flightKey, pending);
  return pending;
}

/** Env var that overrides an executor's binary, e.g. `RAMULUS_AGENT_CODEX_BIN`. */
export function binaryOverrideVar(executorId: string): string {
  return `RAMULUS_AGENT_${executorId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BIN`;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, process.platform === "win32" ? constants.R_OK : constants.X_OK);
    return (await stat(path)).isFile() && (process.platform !== "win32" || isWindowsLauncher(path));
  } catch {
    return false;
  }
}

/** Cached, single-flight async executable lookup over PATH directories (15s TTL). */
export async function findExecutableOnPath(
  wanted: string,
  directories: readonly (string | undefined)[],
  env: NodeJS.ProcessEnv = process.env,
  options: { fresh?: boolean } = {},
): Promise<string | null> {
  if (!wanted) return null;
  const windows = process.platform === "win32";
  if (windows) wanted = wanted.trim().replace(/^"(.*)"$/, "$1");
  if (!wanted) return null;
  const pathext = windows ? (windowsEnv(env, "PATHEXT") ?? "") : "";
  const names = windows ? windowsCandidates(wanted, pathext) : [wanted];
  if (isAbsolute(wanted) || /[/\\]/.test(wanted)) {
    for (const candidate of names) {
      const path = resolve(candidate);
      if (await isExecutable(path)) return path;
    }
    return null;
  }
  const dirs = windows ? windowsDirectories(directories) : directories.filter((dir): dir is string => Boolean(dir));
  if (dirs.length === 0) return null;

  const epoch = binaryCacheEpoch;
  const cacheKey = `${epoch}\0${wanted}\0${dirs.join("\0")}\0${pathext}`;
  const now = Date.now();
  const cached = options.fresh ? undefined : binaryPathCache.get(cacheKey);
  if (cached) {
    if (now < cached.expiresAt) {
      binaryPathCache.delete(cacheKey);
      binaryPathCache.set(cacheKey, cached);
      return cached.value;
    }
    binaryPathCache.delete(cacheKey);
  }
  const existing = binaryInFlight.get(cacheKey);
  if (existing) return existing;

  const pending = (async () => {
    // PATH often overlaps the extra installation directories. Keep precedence
    // within each batch and avoid flooding the filesystem on concurrent misses.
    const unique = new Set<string>();
    for (const dir of dirs) {
      for (const candidate of names) unique.add(resolve(dir, candidate));
    }
    const candidates = [...unique];
    for (let i = 0; i < candidates.length; i += PATH_BATCH_SIZE) {
      const batch = candidates.slice(i, i + PATH_BATCH_SIZE);
      const results = await Promise.all(batch.map(isExecutable));
      const hit = results.indexOf(true);
      if (hit >= 0) return batch[hit] ?? null;
    }
    return null;
  })().then((found) => {
    if (binaryInFlight.get(cacheKey) === pending) binaryInFlight.delete(cacheKey);
    if (epoch === binaryCacheEpoch) {
      if (binaryPathCache.size >= MAX_BINARY_CACHE_ENTRIES) {
        const oldest = binaryPathCache.keys().next();
        if (!oldest.done) binaryPathCache.delete(oldest.value);
      }
      binaryPathCache.set(cacheKey, { value: found, expiresAt: Date.now() + BINARY_CACHE_TTL_MS });
    }
    return found;
  });
  binaryInFlight.set(cacheKey, pending);
  return pending;
}

/** Read PATH case-insensitively (`PATH`, `Path`, `path`) so plain env copies work reliably on Windows. */
export function readPathEnv(env: NodeJS.ProcessEnv): string {
  return windowsEnv(env, "PATH") ?? "";
}

/**
 * Collects well-known user-level Agent CLI, package-manager, and toolchain bin directories
 * scoped to the supplied `env` (preserving hermetic test isolation when `HOME` is synthetic or `PATH` is empty).
 */
export function collectExtraUserBinDirs(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === "win32") env = normalizeWindowsEnv(env);
  const dirs: string[] = [];
  const add = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed || !isAbsolute(trimmed)) return;
    dirs.push(trimmed);
  };

  add(env.RAMULUS_BUNDLED_RUNTIMES_DIR);
  add(env.PNPM_HOME);
  add(env.UV_TOOL_BIN_DIR);
  if (env.BUN_INSTALL?.trim() && isAbsolute(env.BUN_INSTALL.trim())) add(resolve(env.BUN_INSTALL.trim(), "bin"));
  if (env.CARGO_HOME?.trim() && isAbsolute(env.CARGO_HOME.trim())) add(resolve(env.CARGO_HOME.trim(), "bin"));
  if (env.VOLTA_HOME?.trim() && isAbsolute(env.VOLTA_HOME.trim())) add(resolve(env.VOLTA_HOME.trim(), "bin"));
  const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
  if (npmPrefix && isAbsolute(npmPrefix)) {
    add(process.platform === "win32" ? npmPrefix : resolve(npmPrefix, "bin"));
  }
  if (env.NVM_DIR?.trim() && isAbsolute(env.NVM_DIR.trim())) {
    add(resolve(env.NVM_DIR.trim(), "current", "bin"));
  }

  if (process.platform === "win32") {
    for (const [dir, sub] of [
      [env.APPDATA, "npm"],
      [env.LOCALAPPDATA, "pnpm"],
      [env.LOCALAPPDATA, "Microsoft/WinGet/Links"],
      [env.LOCALAPPDATA, "Programs/nodejs"],
      [env.PROGRAMFILES, "nodejs"],
      [env.PROGRAMFILES, "Kiro-Cli"],
    ] as const) {
      if (dir && isAbsolute(dir)) add(resolve(dir, sub));
    }
    add(env.NVM_SYMLINK);
  }
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (userHome && isAbsolute(userHome)) {
    if (process.platform === "win32") {
      const appData = env.APPDATA?.trim() || resolve(userHome, "AppData", "Roaming");
      const localAppData = env.LOCALAPPDATA?.trim() || resolve(userHome, "AppData", "Local");
      dirs.push(
        resolve(userHome, ".local", "bin"),
        resolve(userHome, ".bun", "bin"),
        resolve(userHome, ".cargo", "bin"),
        resolve(userHome, ".opencode", "bin"),
        resolve(userHome, ".kilo", "bin"),
        resolve(userHome, ".factory", "bin"),
        resolve(userHome, ".minimax-code", "bin"),
        resolve(userHome, ".grok", "bin"),
        resolve(userHome, ".kimi-code", "bin"),
        resolve(userHome, ".kimi", "bin"),
        resolve(userHome, ".hermes", "bin"),
        resolve(userHome, ".kiro", "bin"),
        resolve(userHome, ".goose", "bin"),
        resolve(userHome, ".omp", "bin"),
        resolve(userHome, ".devin", "bin"),
        resolve(userHome, ".gemini", "antigravity-cli", "bin"),
        resolve(userHome, ".antigravity", "bin"),
        resolve(userHome, ".pi", "agent", "bin"),
        resolve(userHome, ".omp", "agent", "bin"),
        resolve(userHome, ".codebuddy", "bin"),
        resolve(userHome, ".claude", "local"),
        resolve(userHome, ".codex", "bin"),
        resolve(userHome, ".volta", "bin"),
        resolve(userHome, "scoop", "shims"),
        resolve(userHome, "bin"),
        resolve(appData, "npm"),
        resolve(localAppData, "pnpm"),
        resolve(localAppData, "agy", "bin"),
        resolve(localAppData, "devin", "cli", "bin"),
        resolve(localAppData, "hermes", "bin"),
        resolve(localAppData, "omp"),
        resolve(localAppData, "Programs", "Kiro-Cli"),
        resolve(localAppData, "Microsoft", "WinGet", "Links"),
      );
    } else {
      dirs.push(
        resolve(userHome, ".local", "bin"),
        resolve(userHome, ".opencode", "bin"),
        resolve(userHome, ".kilo", "bin"),
        resolve(userHome, ".factory", "bin"),
        resolve(userHome, ".minimax-code", "bin"),
        resolve(userHome, ".grok", "bin"),
        resolve(userHome, ".pi", "agent", "bin"),
        resolve(userHome, ".kimi-code", "bin"),
        resolve(userHome, ".kimi", "bin"),
        resolve(userHome, ".hermes", "bin"),
        resolve(userHome, ".kiro", "bin"),
        resolve(userHome, ".local", "share", "kiro", "bin"),
        resolve(userHome, ".goose", "bin"),
        resolve(userHome, ".local", "share", "goose", "bin"),
        resolve(userHome, ".codebuddy", "bin"),
        resolve(userHome, ".gemini", "antigravity-cli", "bin"),
        resolve(userHome, ".antigravity", "bin"),
        resolve(userHome, ".omp", "bin"),
        resolve(userHome, ".omp", "agent", "bin"),
        resolve(userHome, ".local", "share", "devin", "cli"),
        resolve(userHome, ".local", "share", "devin", "cli", "bin"),
        resolve(userHome, ".devin", "bin"),
        resolve(userHome, ".claude", "local"),
        resolve(userHome, ".codex", "bin"),
        resolve(userHome, "bin"),
        resolve(userHome, ".bun", "bin"),
        resolve(userHome, ".cargo", "bin"),
        ...(process.platform === "darwin" ? [resolve(userHome, "Library", "pnpm")] : []),
        resolve(userHome, ".local", "share", "pnpm"),
        resolve(userHome, ".pnpm-global", "bin"),
        resolve(userHome, ".npm-global", "bin"),
        resolve(userHome, ".npm-packages", "bin"),
        resolve(userHome, ".yarn", "bin"),
        resolve(userHome, ".volta", "bin"),
        resolve(userHome, ".local", "share", "mise", "shims"),
        resolve(userHome, ".asdf", "shims"),
        resolve(userHome, ".fnm", "current", "bin"),
        resolve(userHome, ".fnm", "aliases", "default", "bin"),
        resolve(userHome, ".nvm", "current", "bin"),
      );
    }
  }

  // Append standard system/Homebrew bins only for real host environments (real OS PATH + explicit default HOME)
  // so hermetic tests supplying `{ PATH: "/nonexistent" }` or `{ PATH: "", HOME: tmp }` never leak host binaries.
  if (process.platform !== "win32" && userHome && isAbsolute(userHome) && resolve(userHome) === resolve(homedir())) {
    const pathEntries = readPathEnv(env).split(delimiter);
    const hasSystemPath = pathEntries.some((entry) => entry === "/usr/bin" || entry === "/bin");
    if (hasSystemPath) {
      if (process.platform === "darwin") {
        dirs.push("/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin");
      } else {
        dirs.push("/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin");
      }
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

async function findAgentBinaryImpl(
  id: string,
  command: string,
  env: NodeJS.ProcessEnv,
  managedRoot?: string,
  explicitOverride?: string | null,
  installationDirs?: readonly string[],
): Promise<{ path: string; source: "external" | "managed"; version?: string; overridden?: boolean } | null> {
  if (process.platform === "win32") env = normalizeWindowsEnv(env);
  const override = explicitOverride?.trim() || env[binaryOverrideVar(id)]?.trim();
  const directories = readPathEnv(env).split(delimiter);
  const extraUserBins = installationDirs ?? collectExtraUserBinDirs(env);
  if (override) {
    const path = await findExecutableOnPath(
      override,
      process.platform === "win32" ? [...directories, ...extraUserBins] : directories,
      env,
    );
    return path ? { path, source: "external", overridden: true } : null;
  }
  if (managedRoot !== undefined) {
    const parsedManaged = ManagedNpmExecutor.safeParse(id);
    if (parsedManaged.success) {
      const selected = await readManagedBinaryCached(managedRoot, parsedManaged.data);
      if (selected) return { ...selected, source: "managed" };
    }
  }
  const path = await findExecutableOnPath(command, [...directories, ...extraUserBins], env);
  return path ? { path, source: "external" } : null;
}

/** Find the explicit override, managed selection, PATH executable, or a CLI in the supplied home's .local/bin. */
export const findAgentBinary: typeof findAgentBinaryImpl & { invalidateCache: () => void } = Object.assign(
  findAgentBinaryImpl,
  { invalidateCache: invalidateBinaryCache },
);

export async function resolveBinary(id: string, command: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return (await findAgentBinary(id, command, env))?.path ?? null;
}

const MAX_ENV_NODE_CACHE = 256;
function usesEnvNode(binary: string): Promise<boolean> {
  const key = `${binaryCacheEpoch}\0${binary}`;
  const now = Date.now();
  const cached = envNodeCache.get(key);
  if (cached && now < cached.expiresAt) return cached.value;
  envNodeCache.delete(key);
  if (envNodeCache.size >= MAX_ENV_NODE_CACHE) {
    const oldest = envNodeCache.keys().next().value;
    if (oldest !== undefined) envNodeCache.delete(oldest);
  }
  // Parallel sessions share the open descriptor only for this binary generation.
  const value = readEnvNode(binary).catch((error: unknown) => {
    if (envNodeCache.get(key)?.value === value) envNodeCache.delete(key);
    throw error;
  });
  envNodeCache.set(key, { value, expiresAt: now + BINARY_CACHE_TTL_MS });
  return value;
}

async function readEnvNode(binary: string): Promise<boolean> {
  // An execute-only native binary can still run. A shebang script requires read access anyway.
  const file = await open(binary, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EACCES" || error.code === "EPERM") return null;
    throw error;
  });
  if (!file) return false;
  try {
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await file.read(buffer);
    return /^#![ \t]*\/[^\s]*\/env[ \t]+(?:-S[ \t]+)?node(?:\s|$)/.test(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

/** Host/Desktop-internal credentials & raw sockets that must never leak into spawned Agent processes. */
const HOST_INTERNAL_ENV_KEYS = new Set([
  "RAMULUS_HOST_TOKEN",
  "RAMULUS_VAULT_KEY_FILE",
  "RAMULUS_PUSH_GATEWAY_TOKEN",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_URL",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_URL",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN",
  "RAMULUS_COMPUTER_SOCKET",
  "RAMULUS_COMPUTER_MEDIA_SOCKET",
  "RAMULUS_COMPUTER_OWNER_PID",
  "RAMULUS_MANAGED_INSTANCE_ID",
  "RAMULUS_MANAGED_MAINTENANCE",
  "RAMULUS_MANAGED_HOST_ID",
  "ELECTRON_RUN_AS_NODE",
  "NODE_CHANNEL_FD",
  "NODE_CHANNEL_SERIALIZATION_MODE",
]);

/** Strips Host/Desktop-internal bridge tokens and raw computer sockets before passing env to any Agent CLI. */
export function stripHostInternalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let next: NodeJS.ProcessEnv | null = null;
  for (const key of Object.keys(env)) {
    const normalized = process.platform === "win32" ? key.toUpperCase() : key;
    if (!HOST_INTERNAL_ENV_KEYS.has(normalized) && !normalized.startsWith("RAMULUS_EXPORT_")) continue;
    next ??= { ...env };
    delete next[key];
  }
  return next ?? env;
}

/** Resolve one launch for discovery and sessions, including the runtime needed by managed Node scripts. */
export async function resolveAgentLaunch(
  id: string,
  command: string,
  { env, managedRoot, cliShimDir, installationDirs }: AdapterOptions,
  explicitOverride?: string | null,
): Promise<{
  binary: string;
  env: NodeJS.ProcessEnv;
  source: "external" | "managed";
  version?: string;
  overridden?: boolean;
} | null> {
  try {
    const selected = await findAgentBinaryImpl(id, command, env, managedRoot, explicitOverride, installationDirs);
    if (!selected) return null;
    let nextEnv: NodeJS.ProcessEnv = stripHostInternalEnv(
      process.platform === "win32" ? normalizeWindowsEnv(env) : env,
    );
    if (selected.source === "managed" && !process.versions.electron && (await usesEnvNode(selected.path))) {
      const nodeDirectory = dirname(process.execPath);
      const currentPath = readPathEnv(nextEnv);
      const segments = currentPath.split(delimiter).filter(Boolean);
      // Append (never prepend) Host's own Node dir as a fallback so live `node` on PATH
      // (after Homebrew/nvm/fnm/pnpm upgrades) always takes precedence over a stale versioned Cellar dir.
      if (!segments.includes(nodeDirectory)) {
        const PATH = currentPath ? `${currentPath}${delimiter}${nodeDirectory}` : nodeDirectory;
        nextEnv = { ...nextEnv, PATH };
      }
    }
    if (cliShimDir) {
      const currentPath = readPathEnv(nextEnv);
      const segments = currentPath.split(delimiter).filter(Boolean);
      const PATH = segments[0] === cliShimDir ? currentPath : [cliShimDir, ...segments].join(delimiter);
      nextEnv = {
        ...nextEnv,
        PATH,
        RAMULUS_CLI_BIN: resolve(cliShimDir, process.platform === "win32" ? "ramulus.cmd" : "ramulus"),
      };
    }
    return {
      binary: selected.path,
      env: nextEnv,
      source: selected.source,
      ...(selected.version ? { version: selected.version } : {}),
      ...(selected.overridden ? { overridden: true } : {}),
    };
  } catch (error) {
    throw new AgentError("unsupported", `Cannot use managed executor ${id}: ${errorMessage(error)}`);
  }
}

export interface CommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command could not be started or timed out. */
  failure: string | null;
}

function isUsableTempDir(dir: string | undefined): boolean {
  const trimmed = dir?.trim();
  if (!trimmed) return false;
  // Scratch directories can disappear or be recreated between consecutive launches.
  try {
    if (!statSync(trimmed).isDirectory()) return false;
    accessSync(
      trimmed,
      process.platform === "win32" ? constants.R_OK | constants.W_OK : constants.R_OK | constants.W_OK | constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns an existing writable temp directory even if `TMPDIR`/`TMP`/`TEMP` in the process or
 * adapter environment points at a deleted short-lived scratch directory.
 */
export function resolveSafeTempDir(env: NodeJS.ProcessEnv = process.env): string {
  return selectTempDir(env, isUsableTempDir);
}

function selectTempDir(env: NodeJS.ProcessEnv, usable: typeof isUsableTempDir): string {
  const candidates =
    process.platform === "win32"
      ? [windowsEnv(env, "TEMP"), windowsEnv(env, "TMP"), windowsEnv(env, "TMPDIR"), tmpdir()]
      : [env.TMPDIR, env.TMP, env.TEMP, tmpdir(), "/tmp"];
  for (const candidate of candidates) {
    if (candidate && usable(candidate)) return candidate.trim();
  }
  const home =
    process.platform === "win32"
      ? windowsEnv(env, "USERPROFILE")?.trim() || windowsEnv(env, "HOME")?.trim() || homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  if (usable(home)) return home;
  return tmpdir();
}

/**
 * Repairs or removes broken `TMPDIR`/`TMP`/`TEMP` entries before spawning external Agent CLIs so a
 * deleted parent temp directory cannot cause `spawn ENOENT` or break CLI temp/SQLite operations.
 */
export function sanitizeChildTempEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let next: NodeJS.ProcessEnv | null = null;
  let safeDir: string | undefined;
  // TMP, TEMP and TMPDIR often alias the same directory. Never reuse a
  // successful check across launches, even for a long-lived Host.
  const checked = new Map<string, boolean>();
  const usable = (dir: string | undefined) => {
    if (!dir) return false;
    const cached = checked.get(dir);
    if (cached !== undefined) return cached;
    const valid = isUsableTempDir(dir);
    checked.set(dir, valid);
    return valid;
  };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name !== "TEMP" && name !== "TMP" && name !== "TMPDIR") continue;
    if (usable(env[key])) continue;
    next ??= { ...env };
    if (process.platform === "win32" || name === "TMPDIR") {
      safeDir ??= selectTempDir(env, usable);
      next[key] = safeDir;
    } else {
      delete next[key];
    }
  }
  return next ?? env;
}

interface AgentCommand extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  pid?: number | undefined;
  kill(signal: NodeJS.Signals): unknown;
}

export interface AgentChild extends AgentCommand {
  stdin: Writable;
}

export type AgentLauncher = (spec: {
  binary: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: boolean;
  background: boolean;
}) => AgentChild;

// Installed only by the managed Host composition root. Never select a launcher
// from a workspace setting, CLI argument or Agent-supplied environment variable.
let sessionLauncher: AgentLauncher | undefined;

export function setAgentSessionLauncher(launcher: AgentLauncher | undefined) {
  sessionLauncher = launcher;
}

/** Prepare both pipe and terminal launches after profile overrides have been applied. */
export function prepareAgentSpawn(binary: string, args: readonly string[], source: NodeJS.ProcessEnv) {
  const env = {
    ...stripHostInternalEnv(sanitizeChildTempEnv(process.platform === "win32" ? normalizeWindowsEnv(source) : source)),
  };
  delete env.RAMULUS_MAGPIE_ACP_URL;
  delete env.RAMULUS_MAGPIE_ACP_BINDING;
  delete env.RAMULUS_MAGPIE_API_KEY;
  const launch = resolveLaunchCommand(binary, args, env);
  if (
    process.versions.electron &&
    launch.binary === process.execPath &&
    (binary !== launch.binary || launch.args[0]?.endsWith("npm-cli.js"))
  )
    env.ELECTRON_RUN_AS_NODE = "1";
  return { ...launch, env };
}

export function spawnAgentProcess(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
  input: true,
): AgentChild;
export function spawnAgentProcess(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
  input: false,
): AgentCommand;
export function spawnAgentProcess(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
  input: boolean,
): AgentCommand {
  // Gateway markers are adapter inputs. Even --version must not inherit a gateway credential.
  const launch = prepareAgentSpawn(binary, args, options.env);
  const { env, windowsVerbatimArguments } = launch;
  binary = launch.binary;
  args = launch.args;
  if (sessionLauncher) {
    return sessionLauncher({
      binary,
      args,
      env,
      cwd: options.cwd ?? process.cwd(),
      input,
      background: !!discovery.getStore(),
    });
  }
  const opts = {
    env,
    windowsVerbatimArguments,
    cwd: options.cwd,
    detached: process.platform !== "win32",
    windowsHide: true,
  };
  const child = input
    ? spawn(binary, args, { ...opts, stdio: "pipe" })
    : spawn(binary, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
  lowerDiscoveryPriority(child.pid);
  return child;
}

export function signalAgentGroup(child: Pick<AgentChild, "pid" | "kill">, signal: NodeJS.Signals) {
  try {
    if (process.platform === "win32" || !child.pid) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** Run a short command with a hard timeout and process-group cleanup. Never throws. */
export function runCommand(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ ok: false, code: null, stdout: "", stderr: "", failure: "aborted" });
  }

  const timeoutMs = options.timeoutMs ?? 8_000;
  const maxBuffer = 4 * 1024 * 1024;
  return new Promise((done) => {
    let child: AgentCommand;
    try {
      child = spawnAgentProcess(binary, args, options, false);
    } catch (error) {
      done({ ok: false, code: null, stdout: "", stderr: "", failure: errorMessage(error) });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let exitedCode: number | null = null;
    let exitedSignal: NodeJS.Signals | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let exitDrainTimer: NodeJS.Timeout | undefined;

    const killGroup = (sig: NodeJS.Signals = "SIGKILL") => signalAgentGroup(child, sig);

    const readText = (chunks: Buffer[]) => (chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "");

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      done(result);
    };

    const onAbort = () => {
      killGroup("SIGKILL");
      finish({
        ok: false,
        code: null,
        stdout: readText(stdoutChunks),
        stderr: readText(stderrChunks),
        failure: "aborted",
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        killGroup("SIGKILL");
        finish({
          ok: false,
          code: null,
          stdout: readText(stdoutChunks),
          stderr: readText(stderrChunks),
          failure: "timed out",
        });
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        killGroup("SIGKILL");
        finish({
          ok: false,
          code: null,
          stdout: readText(stdoutChunks),
          stderr: readText(stderrChunks),
          failure: "stdout maxBuffer length exceeded",
        });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        killGroup("SIGKILL");
        finish({
          ok: false,
          code: null,
          stdout: readText(stdoutChunks),
          stderr: readText(stderrChunks),
          failure: "stderr maxBuffer length exceeded",
        });
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      finish({
        ok: false,
        code: null,
        stdout: readText(stdoutChunks),
        stderr: readText(stderrChunks),
        failure: error.message,
      });
    });

    child.once("exit", (code, sig) => {
      exitedCode = code;
      exitedSignal = sig;
      if (settled || process.platform === "win32") return;
      // If a background descendant inherited stdout/stderr pipes, reap the process group after a brief drain window.
      exitDrainTimer = setTimeout(() => {
        killGroup("SIGKILL");
        const out = readText(stdoutChunks);
        const err = readText(stderrChunks);
        if (exitedCode === 0 && !exitedSignal) {
          finish({ ok: true, code: 0, stdout: out, stderr: err, failure: null });
        } else {
          const failure = exitedCode === null ? (exitedSignal ? `killed (${exitedSignal})` : "terminated") : null;
          finish({ ok: false, code: exitedCode, stdout: out, stderr: err, failure });
        }
      }, 250);
      exitDrainTimer.unref?.();
    });

    child.once("close", (code, sig) => {
      const out = readText(stdoutChunks);
      const err = readText(stderrChunks);
      if (code === 0 && !sig) {
        finish({ ok: true, code: 0, stdout: out, stderr: err, failure: null });
        return;
      }
      const failure = code === null ? (sig ? `killed (${sig})` : "terminated") : null;
      finish({ ok: false, code, stdout: out, stderr: err, failure });
    });
  });
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Spawn failure (e.g. ENOENT), if the process never ran. */
  error: string | null;
}

const live = new Set<AgentProcess>();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last resort on Host exit: never leave an Agent process group behind.
  process.once("exit", () => {
    for (const p of live) p.kill("SIGKILL");
  });
}

/** A spawned Agent CLI in its own process group, speaking JSON lines on stdio. */
export class AgentProcess {
  readonly child: AgentChild;
  readonly exited: Promise<ExitInfo>;
  #exit: ExitInfo | null = null;
  #stderr = "";
  #termination: Promise<void> | null = null;

  constructor(binary: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    installExitHook();
    this.child = spawnAgentProcess(binary, args, options, true);
    live.add(this);
    this.exited = new Promise((resolveExit) => {
      const finish = (info: ExitInfo) => {
        if (this.#exit) return;
        this.#exit = info;
        live.delete(this);
        resolveExit(info);
      };
      this.child.once("error", (error) => finish({ code: null, signal: null, error: error.message }));
      this.child.once("close", (code, signal) => finish({ code, signal, error: null }));
    });
    this.child.once("exit", () => {
      // Descendants in the owned process group can keep the stdio pipes open after the CLI exits.
      if (process.platform !== "win32") this.kill("SIGKILL");
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-16 * 1024);
    });
    this.child.stdin.on("error", () => {
      /* EPIPE after exit: the exit path reports it. */
    });
  }

  get hasExited(): boolean {
    return this.#exit !== null;
  }

  get exitInfo(): ExitInfo | null {
    return this.#exit;
  }

  stderrTail(maxChars = 600): string {
    return redact(stripAnsiEscapes(this.#stderr)).trim().slice(-maxChars).trim();
  }

  /**
   * Yield briefly for stderr diagnostics when a `stdout` response arrives ahead
   * of data written to the separate `stderr` pipe. Resolves as soon as a new
   * non-empty stderr line arrives, stderr closes, or `maxWaitMs` elapses.
   */
  waitForStderr(maxWaitMs = 150): Promise<void> {
    if (this.#exit || this.child.stderr.destroyed || this.child.stderr.readableEnded) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let added = "";
      const done = () => {
        clearTimeout(timer);
        this.child.stderr.off("data", onData);
        this.child.stderr.off("end", done);
        this.child.stderr.off("close", done);
        resolve();
      };
      const onData = (chunk: string | Buffer) => {
        added += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (added.includes("\n") && added.trim().length > 0) done();
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      this.child.stderr.on("data", onData);
      this.child.stderr.once("end", done);
      this.child.stderr.once("close", done);
    });
  }

  /** Deliver every parsed JSON line to `handler`; non-JSON lines are ignored. */
  onFrame(handler: (frame: JsonObject) => void): void {
    const reader = createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    reader.on("line", (line) => {
      const frame = parseLine(line);
      if (frame) handler(frame);
    });
  }

  write(frame: JsonObject): Promise<void> {
    return new Promise((done, fail) => {
      if (this.#exit || !this.child.stdin.writable) {
        fail(new Error("Agent process stdin is closed"));
        return;
      }
      this.child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => (error ? fail(error) : done()));
    });
  }

  kill(signal: NodeJS.Signals): void {
    if (!this.#exit) signalAgentGroup(this.child, signal);
  }

  /** SIGTERM the process group, SIGKILL after `graceMs`, and wait for exit. */
  terminate(graceMs = 2_000): Promise<void> {
    if (this.#exit) return Promise.resolve();
    this.#termination ??= this.#terminate(graceMs);
    return this.#termination;
  }

  async #terminate(graceMs: number): Promise<void> {
    this.child.stdin.end();
    this.kill("SIGTERM");
    const timer = setTimeout(() => this.kill("SIGKILL"), graceMs);
    timer.unref?.();
    try {
      await this.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reject with a timeout error unless `promise` settles in `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what} timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
