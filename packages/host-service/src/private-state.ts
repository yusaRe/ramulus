import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import type { HostMaintenanceOperation } from "@ramulus/core";
import type {
  LocalHostActiveAgent,
  LocalHostAutoUpgradeState,
  LocalHostBuild,
  LocalHostConnection,
  LocalHostInstance,
  LocalHostOperation,
} from "./index.ts";
import type { BuildSwitch } from "./maintenance-releases.ts";
import { canonicalizeNodeExecutable } from "./node-path.ts";
import { type RamulusDistribution, ramulusHostPort, resolveRamulusPaths } from "./paths.ts";

export interface ServiceConfig {
  home: string;
  distribution?: RamulusDistribution;
  baseUrl: string;
  defaultBaseUrl?: string;
  pinnedByEnv?: boolean;
  entry: string;
  /** Original packaged entry. Only an opted-in Desktop installation follows its private Host selection. */
  desktopEntry?: string;
  node: string;
  /** Use Electron's embedded Node runtime, independently of the shell's Node installation. */
  electronAsNode?: boolean;
  /** Enable lightweight background build-change watching (packaged builds only). */
  autoUpgradeWatch?: boolean;
  /** Automatically resume pending handoff or bootstrap Host immediately when supervisor boots. */
  autoBootstrap?: boolean;
  /** Optional parent PID to watch (used in test harnesses so detached supervisors self-terminate if the runner dies). */
  watchParentPid?: number;
}

export interface ListenOverride {
  baseUrl: string;
  updatedAt: number;
  autoFallbackFrom?: number | null;
}

export function portOfUrl(value: string): number {
  const url = new URL(value);
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

export function urlWithPort(baseUrl: string, port: number): string {
  const url = new URL(baseUrl);
  url.port = String(port);
  return localUrl(url.origin);
}

export function localUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("RAMULUS_HOST_URL must be a loopback HTTP origin");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

export function localConfig(
  entry: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { defaultBaseUrl?: string },
): ServiceConfig {
  const paths = resolveRamulusPaths(env);
  const home = paths.home;
  const envUrl = env.RAMULUS_HOST_URL?.trim();
  const envPort = env.RAMULUS_HOST_PORT?.trim();
  const pinnedByEnv = Boolean(envUrl || envPort);
  const defaultBaseUrl = localUrl(
    envUrl ?? options?.defaultBaseUrl ?? `http://127.0.0.1:${envPort || ramulusHostPort(paths.distribution)}`,
  );
  const override = pinnedByEnv ? null : readListenOverride(home);
  const owner = env.RAMULUS_SUPERVISOR_WATCH_PARENT_PID?.trim();
  const followLauncher =
    env.RAMULUS_LOCAL_PREVIEW === "1" || (env.VITEST === "true" && env.RAMULUS_SUPERVISOR_DETACH_IN_TEST !== "1");
  const watchParentPid = owner ? (/^\d+$/.test(owner) ? Number(owner) : 0) : followLauncher ? process.pid : 0;
  return {
    home,
    distribution: paths.distribution,
    baseUrl: override?.baseUrl ?? defaultBaseUrl,
    defaultBaseUrl,
    pinnedByEnv,
    ...(Number.isSafeInteger(watchParentPid) && watchParentPid > 1 ? { watchParentPid } : {}),
    entry: resolve(env.RAMULUS_HOST_ENTRY ?? entry),
    node: env.npm_node_execpath?.trim() ? canonicalizeNodeExecutable(env.npm_node_execpath) : "node",
  };
}

export const serviceDir = (home: string) => join(home, "host-service");
export const discoveryPath = (home: string) => join(serviceDir(home), "control.json");
export const journalPath = (home: string) => join(serviceDir(home), "journal.json");
export const listenConfigPath = (home: string) => join(serviceDir(home), "listen.json");
export const sessionHandoffReviewPath = (home: string) => join(serviceDir(home), "session-handoff-review.json");
export const closurePath = (home: string, instanceId: string) =>
  join(serviceDir(home), "closures", `${instanceId}.json`);

/**
 * Ephemeral Desktop-process environment variables bound to a single Electron instance's
 * loopback port, token, or PID. Detached supervisors survive Desktop restarts and must not
 * freeze or forward these across handoffs; Host discovers live Desktop markers on disk.
 */
export const EPHEMERAL_DESKTOP_ENV_KEYS = [
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_URL",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
  "RAMULUS_COMPUTER_OWNER_PID",
  "RAMULUS_SUPERVISOR_WATCH_PARENT_PID",
] as const;

export function stripEphemeralDesktopEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of EPHEMERAL_DESKTOP_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

export function readListenOverride(home: string): ListenOverride | null {
  try {
    const raw = readJson<ListenOverride>(listenConfigPath(home));
    if (!raw || typeof raw.baseUrl !== "string") return null;
    const normalized = localUrl(raw.baseUrl);
    return {
      baseUrl: normalized,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
      autoFallbackFrom:
        typeof raw.autoFallbackFrom === "number" && Number.isSafeInteger(raw.autoFallbackFrom)
          ? raw.autoFallbackFrom
          : null,
    };
  } catch {
    return null;
  }
}

export function writeListenOverride(home: string, override: ListenOverride): void {
  const normalized: ListenOverride = {
    baseUrl: localUrl(override.baseUrl),
    updatedAt: override.updatedAt,
    autoFallbackFrom: override.autoFallbackFrom ?? null,
  };
  writeJson(listenConfigPath(home), normalized);
}

export function clearListenOverride(home: string): void {
  rmSync(listenConfigPath(home), { force: true });
}

export const serviceId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const winRenameSleepBuf = new Int32Array(new SharedArrayBuffer(4));

function renameAtomic(from: string, to: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 6 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        throw error;
      }
      Atomics.wait(winRenameSleepBuf, 0, 0, 10 * (attempt + 1));
    }
  }
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameAtomic(tmp, path);
    if (process.platform !== "win32") {
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function localConnection(config: ServiceConfig): LocalHostConnection {
  let token: string | null = null;
  try {
    token = readFileSync(join(config.home, "host", "token"), "utf8").trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { baseUrl: config.baseUrl, token };
}

const fileRevisionCache = new Map<string, { mtimeMs: number; size: number; revision: string }>();

export function fileRevision(filePath: string): string | null {
  try {
    const resolved = realpathSync(filePath);
    const st = statSync(resolved);
    if (!st.isFile()) return null;
    const cached = fileRevisionCache.get(resolved);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.revision;
    }
    const revision = createHash("sha256").update(readFileSync(resolved)).digest("hex");
    if (fileRevisionCache.size > 32) fileRevisionCache.clear();
    fileRevisionCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, revision });
    return revision;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export const HOST_BUILD_MANIFEST_FILENAME = "build-manifest.json";

const candidateBuildCache = new Map<
  string,
  {
    mtimeMs: number;
    size: number;
    manifestMtimeMs: number | null;
    manifestSize: number | null;
    revision: string;
  }
>();

export function candidateBuild(config: ServiceConfig): LocalHostBuild | null {
  try {
    const entry = realpathSync(config.entry);
    const st = statSync(entry);
    const manifestPath = join(dirname(entry), HOST_BUILD_MANIFEST_FILENAME);
    let manifestStat: { mtimeMs: number; size: number } | null = null;
    try {
      const ms = statSync(manifestPath);
      if (ms.isFile()) manifestStat = { mtimeMs: ms.mtimeMs, size: ms.size };
    } catch {
      manifestStat = null;
    }
    const cached = candidateBuildCache.get(entry);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      cached.manifestMtimeMs === (manifestStat?.mtimeMs ?? null) &&
      cached.manifestSize === (manifestStat?.size ?? null)
    ) {
      return { entry, revision: cached.revision };
    }
    const hash = createHash("sha256").update(readFileSync(entry));
    if (manifestStat) {
      hash.update("\0manifest\0");
      hash.update(readFileSync(manifestPath));
    }
    const revision = hash.digest("hex");
    if (candidateBuildCache.size > 16) candidateBuildCache.clear();
    candidateBuildCache.set(entry, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      manifestMtimeMs: manifestStat?.mtimeMs ?? null,
      manifestSize: manifestStat?.size ?? null,
      revision,
    });
    return { entry, revision };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface Discovery {
  pid: number;
  distribution?: RamulusDistribution;
  baseUrl: string;
  token: string;
  target: string;
  supervisorEntry?: string;
  supervisorRevision?: string;
  hostEntry?: string;
  /** Hex audit session ID. Null denotes an inconclusive native probe, absent on older builds. */
  securitySessionId?: string | null;
  /** Only supervisors supporting authenticated temporary Agent launchers set this. */
  sessionLaunch?: boolean;
  /** The supervisor checks the candidate against the live database before stopping. */
  hostDbPreflight?: boolean;
}

export interface JournalHandoff {
  selection?: BuildSwitch;
  operationId: string;
  targetBuild: LocalHostBuild;
  expectedHostId?: string;
  reason: "build_outdated" | "operator";
  trigger: "auto" | "operator";
  targetRevisionKey: string;
  requestedAt: number;
}

export interface Journal {
  maintenance?: HostMaintenanceOperation[];
  suppressed: boolean;
  latest: string | null;
  operations: Record<string, LocalHostOperation>;
  managed: LocalHostInstance | null;
  terminalState: "closed" | "cleanup_failed" | null;
  autoUpgrade?: LocalHostAutoUpgradeState;
  handoff?: JournalHandoff | null;
}

export interface HostClosure {
  closedAt: number;
  pid: number;
  clean: boolean;
}

export function rotateLogFileIfOversized(logPath: string, maxBytes = 20 * 1024 * 1024): void {
  try {
    const info = statSync(logPath);
    if (!info.isFile() || info.size < maxBytes) return;
    renameSync(logPath, `${logPath}.1`);
  } catch {
    // Ignore ENOENT or concurrent rotation races.
  }
}

export function readClosure(home: string, instance: LocalHostInstance) {
  if (!serviceId(instance.id)) return null;
  try {
    const record = readJson<HostClosure>(closurePath(home, instance.id));
    if (!record || typeof record !== "object") return null;
    return record.pid === instance.pid && typeof record.clean === "boolean" ? record : null;
  } catch {
    return null;
  }
}

function emptyJournal(): Journal {
  return {
    suppressed: false,
    latest: null,
    operations: {},
    managed: null,
    terminalState: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function quarantineCorruptFile(path: string, label: string, reason: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
  } catch {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best-effort cleanup if filesystem is read-only.
    }
  }
  process.stderr.write(`[ramulus-host-service] Quarantined corrupt ${label} (${reason}); initialized clean state.\n`);
}

export function readJournal(home: string): Journal {
  const path = journalPath(home);
  let raw: unknown;
  try {
    raw = readJson<unknown>(path);
  } catch (error) {
    quarantineCorruptFile(path, "journal.json", error instanceof Error ? error.message : String(error));
    return emptyJournal();
  }
  if (raw === null) return emptyJournal();
  if (
    !isPlainRecord(raw) ||
    typeof raw.suppressed !== "boolean" ||
    (raw.latest !== null && typeof raw.latest !== "string") ||
    !isPlainRecord(raw.operations)
  ) {
    quarantineCorruptFile(path, "journal.json", "invalid journal schema");
    return emptyJournal();
  }
  const terminalState =
    raw.terminalState === "closed" || raw.terminalState === "cleanup_failed" ? raw.terminalState : null;
  const managed = isPlainRecord(raw.managed) ? (raw.managed as unknown as LocalHostInstance) : null;
  const journal: Journal = {
    suppressed: raw.suppressed,
    latest: raw.latest,
    operations: raw.operations as Record<string, LocalHostOperation>,
    managed,
    terminalState,
  };
  if (Array.isArray(raw.maintenance)) {
    journal.maintenance = raw.maintenance.filter((op) => isPlainRecord(op) && serviceId(op.id)).slice(0, 50);
  }
  if (isPlainRecord(raw.autoUpgrade)) {
    journal.autoUpgrade = raw.autoUpgrade as unknown as LocalHostAutoUpgradeState;
  }
  if (raw.handoff === null || isPlainRecord(raw.handoff)) {
    journal.handoff = raw.handoff as JournalHandoff | null;
  }
  return journal;
}

export function pruneJournalOperations(journal: Journal, maxSettled = 50): void {
  const entries = Object.entries(journal.operations);
  if (entries.length <= maxSettled) return;
  const protectedIds = new Set<string>();
  if (journal.latest) protectedIds.add(journal.latest);
  if (journal.handoff?.operationId) protectedIds.add(journal.handoff.operationId);
  const settledPrunable: Array<[string, LocalHostOperation]> = [];
  for (const [id, op] of entries) {
    if (protectedIds.has(id) || !op?.settled) continue;
    settledPrunable.push([id, op]);
  }
  if (settledPrunable.length <= maxSettled) return;
  settledPrunable.sort((a, b) => (b[1].updatedAt ?? b[1].createdAt ?? 0) - (a[1].updatedAt ?? a[1].createdAt ?? 0));
  for (const [id] of settledPrunable.slice(maxSettled)) {
    delete journal.operations[id];
  }
}

export function processExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

export const localObservationPath = "/_ramulus/local-observation";
const observationByteLimit = 4096;

export interface LocalObservation {
  hostId: string;
  instanceId: string;
  version: string;
  activeAgents: number;
  pendingAgents: number;
  busyJobs?: number;
  activeTerminals?: number;
  activeBrowsers?: number;
  activeComputers?: number;
  nextScheduleAt?: number | null;
  activeAgentSummaries?: LocalHostActiveAgent[];
}

function sanitizeActiveAgentSummaries(raw: unknown): LocalHostActiveAgent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LocalHostActiveAgent[] = [];
  for (const item of raw) {
    if (out.length >= 12) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id === "string" &&
      rec.id.length > 0 &&
      rec.id.length <= 128 &&
      typeof rec.title === "string" &&
      typeof rec.executor === "string" &&
      rec.executor.length > 0 &&
      rec.executor.length <= 64 &&
      (rec.state === "running" || rec.state === "waiting" || rec.state === "pending")
    ) {
      out.push({
        id: rec.id,
        title: rec.title.slice(0, 120),
        executor: rec.executor,
        state: rec.state,
      });
    }
  }
  return out;
}

function observationProof(token: string, nonce: string, payload: string) {
  return createHmac("sha256", token).update(`ramulus-local-observation-v1\0${nonce}\0${payload}`).digest();
}

export function localObservationResponse(nonce: string | null, token: string, info: LocalObservation): Response {
  if (!serviceId(nonce)) return new Response(null, { status: 400 });
  // The reader limits UTF-8 bytes, while titles are limited in JS characters. Only summaries are optional.
  let payload = JSON.stringify(info);
  if (info.activeAgentSummaries && Buffer.byteLength(payload) > observationByteLimit) {
    const summaries = info.activeAgentSummaries.slice(0, 12);
    do {
      summaries.pop();
      payload = JSON.stringify({ ...info, activeAgentSummaries: summaries });
    } while (summaries.length && Buffer.byteLength(payload) > observationByteLimit);
  }
  return new Response(payload, {
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-ramulus-local-proof": observationProof(token, nonce, payload).toString("hex"),
    },
  });
}

type UnconfirmedReason = "ramulus_other_home" | "non_ramulus_service" | "ramulus_invalid" | "unreachable_timeout";

export type Observation =
  | { kind: "absent" }
  | { kind: "unconfirmed"; message: string; reason?: UnconfirmedReason }
  | {
      kind: "connected";
      instance: LocalHostInstance;
      activeAgents: number;
      pendingAgents: number;
      busyJobs?: number;
      activeAgentSummaries?: LocalHostActiveAgent[];
    };

// During handoff the old listener can reset a newly connected socket. The fetch
// bundled with Node 24 can throw setTypeOfService EINVAL outside its promise
// on macOS (nodejs/undici#5544). Keep this private loopback protocol on node:http.
function localRequest(baseUrl: string, path: string, timeout: number, control?: { token: string; body: unknown }) {
  const origin = localUrl(baseUrl);
  const payload = control?.body === undefined ? undefined : JSON.stringify(control.body);
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      origin,
      {
        path,
        method: payload === undefined ? "GET" : "POST",
        agent: false,
        signal: AbortSignal.timeout(timeout),
        headers: control ? { authorization: `Bearer ${control.token}`, "content-type": "application/json" } : {},
      },
      (response) => {
        // Never follow redirects, even to another loopback port.
        if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy();
          reject(new Error("Unexpected local Host redirect"));
          return;
        }
        resolve(response);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

export async function requestSupervisor<T>(found: Discovery, path: string, body?: unknown, timeout = 2500): Promise<T> {
  const response = await localRequest(found.baseUrl, path, timeout, { token: found.token, body });
  const result = await json(response);
  if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
    const message = result && typeof result === "object" && "error" in result ? result.error : null;
    throw new Error(typeof message === "string" ? message : "Local Host service request failed");
  }
  return result as T;
}

export async function observe(config: ServiceConfig, connection = localConnection(config)): Promise<Observation> {
  const { baseUrl, token } = connection;
  const nonce = randomUUID();
  try {
    const response = await localRequest(baseUrl, `${localObservationPath}?nonce=${nonce}`, 1500);
    const proof = response.headers["x-ramulus-local-proof"];
    const status = response.statusCode ?? 0;
    const looksLikeRamulus = status >= 200 && status < 300 && typeof proof === "string" && /^[a-f0-9]{64}$/.test(proof);
    if (!token || !looksLikeRamulus) {
      response.destroy();
      return {
        kind: "unconfirmed",
        reason: looksLikeRamulus ? "ramulus_other_home" : "non_ramulus_service",
        message: "The service at this address could not be authenticated with this product home",
      };
    }
    const payload = await readObservation(response);
    if (!timingSafeEqual(Buffer.from(proof, "hex"), observationProof(token, nonce, payload))) {
      return {
        kind: "unconfirmed",
        reason: "ramulus_other_home",
        message: "The service at this address could not be authenticated with this product home",
      };
    }
    const info = JSON.parse(payload) as LocalObservation;
    if (
      !serviceId(info?.hostId) ||
      !serviceId(info.instanceId) ||
      typeof info.version !== "string" ||
      !Number.isSafeInteger(info.activeAgents) ||
      !Number.isSafeInteger(info.pendingAgents) ||
      info.activeAgents < 0 ||
      info.pendingAgents < 0 ||
      (info.busyJobs !== undefined && (!Number.isSafeInteger(info.busyJobs) || info.busyJobs < 0))
    ) {
      return {
        kind: "unconfirmed",
        reason: "ramulus_invalid",
        message: "The Host did not establish its instance identity",
      };
    }
    const activeAgentSummaries = sanitizeActiveAgentSummaries(info.activeAgentSummaries);
    const busyJobs =
      typeof info.busyJobs === "number" && Number.isSafeInteger(info.busyJobs) && info.busyJobs >= 0
        ? info.busyJobs
        : 0;
    return {
      kind: "connected",
      instance: {
        id: info.instanceId,
        hostId: info.hostId,
        version: info.version,
        pid: null,
        startedAt: null,
        managed: false,
      },
      activeAgents: info.activeAgents,
      pendingAgents: info.pendingAgents,
      ...(busyJobs > 0 ? { busyJobs } : {}),
      ...(activeAgentSummaries ? { activeAgentSummaries } : {}),
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ECONNREFUSED") return { kind: "absent" };
    return { kind: "unconfirmed", reason: "unreachable_timeout", message: "The local Host could not be observed" };
  }
}

async function readObservation(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > observationByteLimit) throw new Error("Exceeded the local observation size limit");
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString("utf8");
}
