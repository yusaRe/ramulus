import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  buildLocalHostDiagnostics,
  canTakeOverPort,
  findFreeLoopbackPort,
  inspectPortOccupant,
} from "./diagnostics.ts";
import type {
  LocalHostAction,
  LocalHostBuild,
  LocalHostDeferRestartRequest,
  LocalHostDeferRestartResult,
  LocalHostDeferredRestart,
  LocalHostOperation,
  LocalHostRecoveryRequest,
  LocalHostRecoveryResult,
  LocalHostReview,
  LocalHostStatus,
} from "./index.ts";
import { hasMacSessionMismatch, readMacSession } from "./mac-session.ts";
import { buildEnv, desktopBundle, olderBuild, selectedHostEntry } from "./maintenance-releases.ts";
import { canonicalizeNodeExecutable } from "./node-path.ts";
import { ramulusHostPort } from "./paths.ts";
import { preflightReplacement, storageFailure } from "./preflight.ts";
import {
  candidateBuild,
  clearListenOverride,
  type Discovery,
  discoveryPath,
  fileRevision,
  journalPath,
  localConfig,
  localConnection,
  localUrl,
  type Observation,
  observe,
  portOfUrl,
  processExists,
  readClosure,
  readJournal,
  readJson,
  readListenOverride,
  requestSupervisor as request,
  rotateLogFileIfOversized,
  serviceDir,
  serviceId,
  sessionHandoffReviewPath,
  stripEphemeralDesktopEnv,
  urlWithPort,
  writeJson,
  writeListenOverride,
} from "./private-state.ts";
import { supervisorLeaseIsFree } from "./runtime.ts";
import { resolveUserShellEnv, sanitizeTempDirEnv } from "./shell-env.ts";
import { serviceStatus } from "./status.ts";

const CONNECTION_CACHE_TTL_MS = 30_000;
const RECOVERY_OPERATION_TIMEOUT_MS = 18_000;
const PROCESS_STOP_TIMEOUT_MS = 14_000;

interface CachedConnection {
  baseUrl: string;
  token: string;
  instanceId: string;
  verifiedAt: number;
  tokenMtimeMs: number;
  tokenSize: number;
}

export interface LocalHostControl {
  connection(authenticate?: boolean): Promise<ReturnType<typeof localConnection>>;
  invalidateConnection(): void;
  status(): Promise<LocalHostStatus>;
  diagnose(): Promise<LocalHostStatus>;
  recover(request: LocalHostRecoveryRequest): Promise<LocalHostRecoveryResult>;
  review(action: LocalHostAction): Promise<LocalHostReview>;
  apply(review: Pick<LocalHostReview, "id">): Promise<LocalHostOperation>;
  deferRestart(request?: LocalHostDeferRestartRequest): Promise<LocalHostDeferRestartResult>;
  cancelDeferredRestart(): Promise<LocalHostStatus>;
  reconcileBuild(options?: {
    handoffSupervisor?: boolean;
    sessionOnly?: boolean;
  }): Promise<LocalHostDeferRestartResult | null>;
  setAutoUpgradeWatch(enabled: boolean): Promise<void>;
  operation(id: string): Promise<LocalHostOperation | null>;
  bootstrap(): Promise<LocalHostOperation | null>;
}

export interface LocalHostControlOptions {
  defaultBaseUrl?: string;
  autoUpgradeWatch?: boolean;
  preferBundledNode?: boolean;
  supervisorEntry?: string;
}

function safeRealpath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

const DEFAULT_WIN32_PATHEXT = ".EXE;.CMD;.BAT;.COM";

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function executableCandidates(
  command: string,
  platform: NodeJS.Platform = process.platform,
  pathext?: string,
): string[] {
  if (!command) return [];
  if (platform !== "win32") return [command];
  const leaf = command.split(/[/\\]/).at(-1) ?? command;
  if (/\.[A-Za-z0-9]+$/.test(leaf)) return [command];
  const rawExts = (pathext?.trim() || DEFAULT_WIN32_PATHEXT)
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const ext of rawExts) {
    for (const variant of [ext.toLowerCase(), ext]) {
      const candidate = `${command}${variant}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  if (!seen.has(command)) candidates.push(command);
  return candidates;
}

export interface ResolveExecutableOptions {
  platform?: NodeJS.Platform;
  pathext?: string;
}

export function resolveExecutable(
  command: string,
  pathEnv: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveExecutableOptions = {},
): string | null {
  if (!command) return null;
  const platform = options.platform ?? process.platform;
  const pathext = options.pathext ?? env.PATHEXT ?? env.Pathext;
  const candidates = executableCandidates(command, platform, pathext);
  const isDirectPath =
    isAbsolute(command) || /^[A-Za-z]:[/\\]/.test(command) || command.includes("/") || command.includes("\\");
  if (isDirectPath) {
    for (const candidate of candidates) {
      if (isExecutableFile(candidate, platform)) return candidate;
    }
    return null;
  }
  if (!pathEnv) return null;
  const pathSep = platform === "win32" ? ";" : delimiter;
  for (const rawDir of pathEnv.split(pathSep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (isExecutableFile(full, platform)) return full;
    }
  }
  return null;
}

// A packaged Desktop must not depend on the Node version or shims in the user's shell.
export function resolveSupervisorRuntime(
  node: string,
  env: NodeJS.ProcessEnv,
  preferBundledNode: boolean,
  electronPath = process.versions.electron ? process.execPath : undefined,
): { node: string; electronAsNode: boolean } {
  if (preferBundledNode && electronPath) return { node: electronPath, electronAsNode: true };
  const path = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path;
  const executable = resolveExecutable(node, path, env);
  if (!executable && electronPath) return { node: electronPath, electronAsNode: true };
  return { node: executable ? canonicalizeNodeExecutable(executable) : node, electronAsNode: false };
}

export interface ResolveSupervisorEntryOptions {
  explicitEntry?: string | undefined;
  hostEntry?: string | undefined;
  fromUrl?: string | undefined;
  allowAsar?: boolean | undefined;
  exists?: ((path: string) => boolean) | undefined;
  resolveModule?: ((specifier: string) => string) | undefined;
}

function isInsideAsarArchive(filePath: string): boolean {
  return /(?:^|[/\\])[^/\\]+\.asar(?:[/\\]|$)/iu.test(filePath);
}

/**
 * Resolves the local Host supervisor entrypoint across unpackaged monorepo runs, `package:local`,
 * `electron-builder` (`asar: true` + unpacked `Resources/host/supervisor.mjs`), and the packaged CLI
 * (`Resources/cli/main.mjs` / `chunks/*.mjs`) where `node_modules/` is absent.
 */
export function resolveSupervisorEntryPath(options: ResolveSupervisorEntryOptions = {}): string {
  const exists = options.exists ?? existsSync;
  const allowAsar = options.allowAsar ?? false;
  const usable = (candidate: string) => exists(candidate) && (allowAsar || !isInsideAsarArchive(candidate));

  if (options.explicitEntry?.trim()) return safeRealpath(options.explicitEntry.trim());

  if (options.hostEntry?.trim()) {
    const hostDir = dirname(options.hostEntry.trim());
    for (const name of ["supervisor.mjs", "supervisor.js"]) {
      const sibling = join(hostDir, name);
      if (usable(sibling)) return safeRealpath(sibling);
    }
  }

  const fromDir = dirname(fileURLToPath(options.fromUrl ?? import.meta.url));
  for (const name of ["supervisor.mjs", "supervisor.js"]) {
    const local = join(fromDir, name);
    if (usable(local)) return safeRealpath(local);
  }

  const resolveModule = options.resolveModule ?? ((spec: string) => fileURLToPath(import.meta.resolve(spec)));
  return safeRealpath(resolveModule("@ramulus/host-service/supervisor"));
}

export function createLocalHostControl(
  entry: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: LocalHostControlOptions,
): LocalHostControl {
  const config = localConfig(entry, env, options);
  const overridden = Boolean(env.RAMULUS_HOST_ENTRY?.trim());
  const bundle = overridden ? undefined : desktopBundle(config.entry);
  if (bundle) {
    config.entry = bundle;
    config.desktopEntry = bundle;
  }
  const initial = { ...config, ...(options?.preferBundledNode ? { electronAsNode: true } : {}) };
  const originalEnv = env;
  function selectInstalled(full: boolean) {
    if (overridden) return;
    const selected = selectedHostEntry(initial, full);
    config.entry = selected ?? initial.entry;
    env = selected ? { ...originalEnv, ...buildEnv(selected) } : originalEnv;
  }
  function refreshSelection() {
    try {
      selectInstalled(false);
      return true;
    } catch {
      // Keep stop and original receipts available. Never reconcile or launch an unverified selection.
      return false;
    }
  }
  refreshSelection();
  const tokenPath = join(config.home, "host", "token");
  let autoUpgradeWatchEnabled = Boolean(options?.autoUpgradeWatch);
  let launching: Promise<Discovery> | undefined;
  let authentication: ReturnType<LocalHostControl["connection"]> | undefined;
  let cachedConnection: CachedConnection | null = null;
  let cacheEpoch = 0;
  let blocked: { instance: string; revision: string; reason: NonNullable<LocalHostStatus["upgradeBlock"]> } | undefined;

  interface PendingSessionHandoffReview {
    review: LocalHostReview;
    supervisorPid: number;
  }

  const pendingSessionHandoffReviews = new Map<string, PendingSessionHandoffReview>();

  function saveClientSessionReview(review: LocalHostReview, supervisorPid: number): void {
    const now = Date.now();
    for (const [id, item] of pendingSessionHandoffReviews) {
      if (item.review.expiresAt <= now) pendingSessionHandoffReviews.delete(id);
    }
    pendingSessionHandoffReviews.set(review.id, { review, supervisorPid });
    try {
      writeJson(sessionHandoffReviewPath(config.home), { review, supervisorPid });
    } catch {
      // Best-effort cross-process persistence for two-step CLI review/apply.
    }
  }

  function readClientSessionReview(id: string, expectedSupervisorPid: number): PendingSessionHandoffReview | null {
    const inMem = pendingSessionHandoffReviews.get(id);
    if (inMem && inMem.supervisorPid === expectedSupervisorPid) return inMem;
    const path = sessionHandoffReviewPath(config.home);
    try {
      const raw = readJson<PendingSessionHandoffReview>(path);
      if (
        raw &&
        typeof raw === "object" &&
        raw.supervisorPid === expectedSupervisorPid &&
        raw.review?.id === id &&
        raw.review?.action === "restart"
      ) {
        return raw;
      }
    } catch {
      rmSync(path, { force: true });
    }
    return null;
  }

  function clearClientSessionReview(id: string): void {
    pendingSessionHandoffReviews.delete(id);
    const path = sessionHandoffReviewPath(config.home);
    try {
      const raw = readJson<PendingSessionHandoffReview>(path);
      if (raw?.review?.id === id) rmSync(path, { force: true });
    } catch {
      rmSync(path, { force: true });
    }
  }

  function targetsMatchForReview(review: LocalHostReview, status: LocalHostStatus): boolean {
    const target = review.target;
    return (
      status.actions.includes(review.action) &&
      status.baseUrl === target.baseUrl &&
      status.state === target.state &&
      status.startup === target.startup &&
      status.instance?.id === target.instance?.id &&
      status.instance?.hostId === target.instance?.hostId &&
      status.instance?.version === target.instance?.version &&
      (review.action === "stop" ||
        (status.candidate?.entry === target.candidate?.entry &&
          status.candidate?.revision === target.candidate?.revision))
    );
  }

  function resolveSupervisorEntry(allowAsar = false): string {
    return resolveSupervisorEntryPath({
      explicitEntry: options?.supervisorEntry,
      hostEntry: config.entry,
      fromUrl: import.meta.url,
      allowAsar,
    });
  }

  function syncConfigBaseUrl() {
    if (config.pinnedByEnv) return null;
    const override = readListenOverride(config.home);
    const desired =
      override?.baseUrl ??
      config.defaultBaseUrl ??
      `http://127.0.0.1:${ramulusHostPort(config.distribution ?? "stable")}`;
    if (desired !== config.baseUrl) {
      config.baseUrl = desired;
      invalidateConnection();
    }
    return override;
  }

  function readTokenStat(): { mtimeMs: number; size: number } | null {
    try {
      const info = statSync(tokenPath);
      return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
    } catch {
      return null;
    }
  }

  function invalidateConnection() {
    cacheEpoch += 1;
    cachedConnection = null;
    authentication = undefined;
  }

  async function authenticateConnection() {
    syncConfigBaseUrl();
    const epoch = cacheEpoch;
    const beforeStat = readTokenStat();
    const connection = localConnection(config);
    if (connection.token) {
      const observation = await observe(config, connection);
      if (observation.kind === "connected") {
        const afterStat = readTokenStat() ?? beforeStat;
        if (epoch === cacheEpoch && afterStat) {
          cachedConnection = {
            baseUrl: connection.baseUrl,
            token: connection.token,
            instanceId: observation.instance.id,
            verifiedAt: Date.now(),
            tokenMtimeMs: afterStat.mtimeMs,
            tokenSize: afterStat.size,
          };
        }
        return connection;
      }
    }
    if (epoch === cacheEpoch) cachedConnection = null;
    return { baseUrl: config.baseUrl, token: null };
  }

  // A successor takes the lease before publishing its own token. Do not rediscover the
  // previous record during that window, even if the OS has reused its PID.
  let staleSupervisorToken: string | undefined;
  function readRawDiscovery(): Discovery | null {
    const path = discoveryPath(config.home);
    let found: Discovery | null;
    try {
      found = readJson<Discovery>(path);
    } catch {
      rmSync(path, { force: true });
      return null;
    }
    if (!found || typeof found !== "object" || Array.isArray(found)) {
      if (found !== null) rmSync(path, { force: true });
      return null;
    }
    if (!Number.isSafeInteger(found.pid) || found.pid < 1 || !processExists(found.pid)) return null;
    let validBaseUrl = false;
    try {
      validBaseUrl = typeof found.baseUrl === "string" && found.baseUrl === localUrl(found.baseUrl);
    } catch {
      validBaseUrl = false;
    }
    if (
      found.distribution !== undefined &&
      found.distribution !== "stable" &&
      found.distribution !== "beta" &&
      found.distribution !== "nightly"
    ) {
      rmSync(path, { force: true });
      return null;
    }
    if (typeof found.token !== "string" || !/^[a-f0-9]{64}$/.test(found.token) || !validBaseUrl) {
      rmSync(path, { force: true });
      return null;
    }
    if (found.token === staleSupervisorToken) return null;
    if (supervisorLeaseIsFree(serviceDir(config.home))) {
      staleSupervisorToken = found.token;
      return null;
    }
    // Recovery and shutdown also use the raw discovery, before checking its target.
    if ((found.distribution === "nightly") !== (config.distribution === "nightly")) {
      throw new Error("A different Ramulus installation owns this Host service directory");
    }
    return found;
  }

  function discovery(): Discovery | null {
    const found = readRawDiscovery();
    if (!found) return null;
    if (found.target !== config.baseUrl)
      throw new Error("Local Host service is configured to manage another listen address");
    return found;
  }

  async function waitProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!processExists(pid)) return true;
      await delay(50);
    }
    return !processExists(pid);
  }

  async function waitPortAbsent(targetUrl: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const probeConfig = { ...config, baseUrl: targetUrl };
    while (Date.now() < deadline) {
      const obs = await observe(probeConfig);
      if (obs.kind === "absent") return true;
      await delay(80);
    }
    return (await observe(probeConfig)).kind === "absent";
  }

  let stoppingSupervisor: Discovery | null = null;

  async function requestSupervisorShutdown(found: Discovery): Promise<boolean> {
    if (!found.baseUrl || !found.token) return false;
    try {
      await request<{ shuttingDown?: boolean }>(found, "/shutdown", { pid: found.pid }, 2_000);
      return true;
    } catch {
      return false;
    }
  }

  async function stopManagedSupervisor(expected?: Discovery): Promise<boolean> {
    if (stoppingSupervisor) return false;
    const found = readRawDiscovery();
    // An async status/idle check can race another client replacing the supervisor.
    if (
      expected &&
      (found?.pid !== expected.pid || found.token !== expected.token || found.target !== expected.target)
    ) {
      return false;
    }
    if (found) {
      stoppingSupervisor = found;
      invalidateConnection();
      try {
        const requestedGracefully = await requestSupervisorShutdown(found);
        if (!requestedGracefully && processExists(found.pid)) {
          try {
            process.kill(found.pid, "SIGTERM");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        if (!(await waitProcessExit(found.pid, PROCESS_STOP_TIMEOUT_MS))) return false;
        // On Windows, falling back to SIGTERM hard-terminates a legacy supervisor before its child Host finishes
        // handling IPC disconnect; wait for that child to release the port and SQLite lease as well.
        if (!requestedGracefully && process.platform === "win32") {
          const managedPid = readJournal(config.home).managed?.pid;
          if (managedPid && processExists(managedPid)) {
            if (!(await waitProcessExit(managedPid, PROCESS_STOP_TIMEOUT_MS))) return false;
          }
        }
      } finally {
        stoppingSupervisor = null;
        // Do not reuse a pre-shutdown observation when bootstrapping the successor.
        statusInFlightLight = undefined;
        statusInFlightDeep = undefined;
      }
    }
    // Dead records are ignored by discovery and atomically replaced by the lease owner.
    // Unlinking the lease or control file here could invalidate a concurrent successor.
    return true;
  }

  // Accommodate the candidate's bounded 15s database check, idle handshake and final observation.
  const replacementReviewTimeout = 23_000;

  async function startSupervisor() {
    const existing = discovery();
    if (existing) return existing;
    // If a supervisor handoff is currently in progress, wait briefly for the replacement supervisor to publish control.json.
    const handoff = readJournal(config.home).handoff;
    if (handoff && Date.now() - handoff.requestedAt < 10_000) {
      const handoffDeadline = Date.now() + 3_000;
      while (Date.now() < handoffDeadline) {
        const handedOff = discovery();
        if (handedOff) return handedOff;
        await delay(50);
      }
    }
    selectInstalled(true);
    const directory = serviceDir(config.home);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const supervisorLogPath = join(directory, "supervisor.log");
    rotateLogFileIfOversized(supervisorLogPath);
    const log = openSync(supervisorLogPath, "a", 0o600);
    const spawnEnv = sanitizeTempDirEnv(await resolveUserShellEnv(env));
    const runtime = resolveSupervisorRuntime(config.node, spawnEnv, Boolean(options?.preferBundledNode));
    const executable = resolveSupervisorEntry(runtime.electronAsNode);
    let failed: Error | undefined;
    const supervisorConfig = {
      ...config,
      node: runtime.node,
      ...(autoUpgradeWatchEnabled ? { autoUpgradeWatch: true } : {}),
      ...(runtime.electronAsNode ? { electronAsNode: true } : {}),
    };
    try {
      const child = spawn(runtime.node, [executable, JSON.stringify(supervisorConfig)], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: {
          ...spawnEnv,
          RAMULUS_SKIP_SHELL_ENV: "1",
          ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
        },
      });
      child.once("error", (error) => {
        failed = error;
      });
      child.unref();
    } finally {
      closeSync(log);
    }
    const deadline = AbortSignal.timeout(6000);
    for (;;) {
      if (failed) throw failed;
      const found = discovery();
      if (found) return found;
      try {
        await delay(50, undefined, { signal: deadline });
      } catch {
        throw new Error("Local Host supervisor did not start. See its log in the product home");
      }
    }
  }

  function ensureSupervisor() {
    launching ??= startSupervisor().finally(() => {
      launching = undefined;
    });
    return launching;
  }

  let statusInFlightLight: Promise<LocalHostStatus> | undefined;
  let statusInFlightDeep: Promise<LocalHostStatus> | undefined;

  function stoppingStatus(): LocalHostStatus {
    const status = serviceStatus(config, readJournal(config.home), { kind: "absent" });
    return { ...status, state: "stopping", actions: [] };
  }

  async function readStatusInternal(deepProbe: boolean): Promise<LocalHostStatus> {
    // The retiring supervisor closes its control listener before the Host finishes draining.
    if (stoppingSupervisor) return stoppingStatus();
    if (deepProbe) {
      if (statusInFlightDeep) return statusInFlightDeep;
    } else {
      if (statusInFlightDeep) return statusInFlightDeep;
      if (statusInFlightLight) return statusInFlightLight;
    }
    const task = readStatusUncached(deepProbe).finally(() => {
      if (deepProbe) {
        if (statusInFlightDeep === task) statusInFlightDeep = undefined;
      } else if (statusInFlightLight === task) {
        statusInFlightLight = undefined;
      }
    });
    if (deepProbe) statusInFlightDeep = task;
    else statusInFlightLight = task;
    return task;
  }

  async function readStatusUncached(deepProbe: boolean): Promise<LocalHostStatus> {
    const listenOverride = syncConfigBaseUrl();
    let found: Discovery | null = null;
    let supervisorTargetMismatch = false;
    try {
      found = discovery();
    } catch (error) {
      if (
        !config.pinnedByEnv &&
        error instanceof Error &&
        error.message === "Local Host service is configured to manage another listen address"
      ) {
        supervisorTargetMismatch = true;
      } else {
        throw error;
      }
    }

    let result!: LocalHostStatus;
    let observation: Observation | null = null;
    const journal = readJournal(config.home);

    if (found) {
      try {
        result = await request<LocalHostStatus>(found, "/status");
      } catch (error) {
        if (stoppingSupervisor?.token === found.token) return stoppingStatus();
        if (!processExists(found.pid)) {
          found = null;
        } else {
          throw error;
        }
      }
    }
    if (!found) {
      observation = await observe(config);
      const managed = journal.managed;
      const latest = journal.latest ? (journal.operations[journal.latest] ?? null) : null;
      const deadManaged = Boolean(managed?.pid && !processExists(managed.pid));
      if (deadManaged && managed) {
        if (readClosure(config.home, managed)?.clean) {
          journal.managed = null;
          journal.terminalState = "closed";
        } else if (observation.kind === "absent" && (!latest || latest.settled)) {
          // Prior managed process exited without a closure record (e.g., OS reboot or SIGKILL)
          // and the listen port is free with no unsettled control operation: allow recovery.
          journal.managed = null;
          if (journal.terminalState !== "cleanup_failed") journal.terminalState = "closed";
        }
      }
      result = serviceStatus(config, journal, observation);
      if (supervisorTargetMismatch) {
        result.state = "unconfirmed";
        result.actions = [];
        result.message = "Local Host supervisor is still bound to a previous listen address";
      } else if (result.state !== "cleanup_failed" && result.operation && !result.operation.settled) {
        result.state = "unconfirmed";
        result.message = "The original service operation is awaiting recovery";
      }
    }

    // Recover actionable details from old supervisors that only forwarded stderr.
    for (const step of result.operation?.steps ?? []) {
      if (step.state === "failed" && step.message && !step.space) Object.assign(step, storageFailure(step.message));
    }
    // A maintenance switch can complete while this Desktop process stays open.
    const verified = refreshSelection();
    const localCandidate = verified ? candidateBuild(config) : null;
    if (blocked && blocked.instance === result.instance?.id && blocked.revision === localCandidate?.revision)
      result.upgradeBlock = blocked.reason;
    const older = !!localCandidate && olderBuild(localCandidate.entry, result.instance?.version, !!bundle);
    if (!verified || (older && result.candidate?.entry === localCandidate?.entry)) {
      result.candidate = null;
      result.actions = result.actions.filter((action) => action === "stop");
    }
    const localSupervisorEntry = localCandidate && !older ? resolveSupervisorEntry() : null;
    const localSupervisorRevision = localSupervisorEntry && fileRevision(localSupervisorEntry);
    const entryChanged = Boolean(
      !older &&
        found?.hostEntry &&
        localCandidate?.entry &&
        safeRealpath(found.hostEntry) !== safeRealpath(localCandidate.entry),
    );
    if (entryChanged && localCandidate) {
      result.candidate = localCandidate;
    }
    const legacySupervisor = Boolean(found && !found.supervisorRevision);
    const supervisorSessionMismatch =
      !!localSupervisorEntry && found !== null && (await hasMacSessionMismatch(found.securitySessionId));
    const supervisorOutdated = Boolean(
      !older &&
        localCandidate &&
        found &&
        (legacySupervisor ||
          supervisorSessionMismatch ||
          (found.supervisorRevision &&
            localSupervisorRevision &&
            found.supervisorRevision !== localSupervisorRevision) ||
          (found.supervisorEntry && safeRealpath(found.supervisorEntry) !== localSupervisorEntry)),
    );
    const hostBuildOutdated = Boolean(
      result.state === "running" &&
        result.instance?.managed &&
        result.instance.entryRevision &&
        result.candidate?.revision &&
        result.instance.entryRevision !== result.candidate.revision,
    );
    const buildOutdated = Boolean(
      hostBuildOutdated ||
        (result.state === "running" &&
          result.instance?.managed &&
          (supervisorOutdated || supervisorSessionMismatch || entryChanged)),
    );
    const needsDiagnostics =
      deepProbe ||
      !verified ||
      result.connection !== "connected" ||
      result.state !== "running" ||
      buildOutdated ||
      listenOverride?.autoFallbackFrom != null;

    // A watchdog stop has no pending operator action. Avoid another HTTP timeout against the wedged process.
    const watchdogStopping = result.state === "stopping" && result.operation?.settled !== false;
    if (needsDiagnostics && (!watchdogStopping || deepProbe)) {
      const effectiveObservation: Observation =
        observation ??
        (result.connection === "connected" && result.instance
          ? { kind: "connected", instance: result.instance, activeAgents: 0, pendingAgents: 0 }
          : await observe(config));
      result.diagnostics = await buildLocalHostDiagnostics({
        config,
        status: result,
        observation: effectiveObservation,
        journal: readJournal(config.home),
        listenOverride,
        deepProbe,
        supervisorOutdated,
        supervisorSessionMismatch,
        entryChanged,
      });
    }

    if (
      cachedConnection &&
      (result.connection !== "connected" ||
        result.instance?.id !== cachedConnection.instanceId ||
        result.baseUrl !== cachedConnection.baseUrl)
    ) {
      invalidateConnection();
    }
    return result;
  }

  async function awaitOperationSettled(id: string, timeoutMs: number): Promise<LocalHostOperation | null> {
    const deadline = Date.now() + timeoutMs;
    let latest: LocalHostOperation | null = null;
    while (Date.now() < deadline) {
      latest = await control.operation(id);
      if (latest?.settled) return latest;
      await delay(100);
    }
    return latest;
  }

  async function startAndWaitForReady(): Promise<LocalHostOperation | null> {
    invalidateConnection();
    const sup = await ensureSupervisor();
    const op = await request<LocalHostOperation | null>(sup, "/bootstrap", {});
    if (!op) return null;
    return awaitOperationSettled(op.id, RECOVERY_OPERATION_TIMEOUT_MS);
  }

  async function bootstrapInternal(operationId?: string): Promise<LocalHostOperation | null> {
    const listenOverride = syncConfigBaseUrl();
    const initialJournal = readJournal(config.home);
    if (initialJournal.suppressed) return null;

    // If we previously auto-fell-back to another port and the default port is now free while
    // our fallback port has no live Host, automatically restore the default port.
    if (
      config.distribution !== "nightly" &&
      !config.pinnedByEnv &&
      listenOverride?.autoFallbackFrom != null &&
      config.defaultBaseUrl
    ) {
      const currentObs = await observe(config);
      if (currentObs.kind === "absent") {
        const defaultObs = await observe({ ...config, baseUrl: config.defaultBaseUrl });
        if (defaultObs.kind === "absent") {
          clearListenOverride(config.home);
          config.baseUrl = config.defaultBaseUrl;
          invalidateConnection();
        }
      }
    }

    const status = await control.status();
    if (status.state !== "cleanup_failed" && status.actions.includes("start")) {
      const found = discovery();
      if (found && (await hasMacSessionMismatch(found.securitySessionId))) {
        const stopped = await stopManagedSupervisor(found);
        if (!stopped) return null;
      }
      invalidateConnection();
      return request<LocalHostOperation | null>(
        await ensureSupervisor(),
        "/bootstrap",
        operationId ? { operationId } : {},
      );
    }

    // Prevent first-launch lockout when the default port is held by another Ramulus home or local service:
    // automatically choose a free loopback port without touching the other process.
    const issue = status.diagnostics?.issue;
    if (
      config.distribution !== "nightly" &&
      !config.pinnedByEnv &&
      status.state === "unconfirmed" &&
      !readJournal(config.home).managed &&
      (issue === "port_conflict_ramulus" || issue === "port_conflict_foreign")
    ) {
      const defaultUrl =
        config.defaultBaseUrl ?? `http://127.0.0.1:${ramulusHostPort(config.distribution ?? "stable")}`;
      const defaultPort = portOfUrl(defaultUrl);
      const hostname = new URL(defaultUrl).hostname;
      const suggested = status.diagnostics?.suggestedPort ?? (await findFreeLoopbackPort(hostname, defaultPort + 1));
      if (suggested !== null) {
        const fallbackUrl = urlWithPort(defaultUrl, suggested);
        await stopManagedSupervisor().catch(() => {});
        writeListenOverride(config.home, {
          baseUrl: fallbackUrl,
          updatedAt: Date.now(),
          autoFallbackFrom: defaultPort,
        });
        config.baseUrl = fallbackUrl;
        invalidateConnection();
        return request<LocalHostOperation | null>(
          await ensureSupervisor(),
          "/bootstrap",
          operationId ? { operationId } : {},
        );
      }
    }

    return null;
  }

  // The supervisor itself cannot spawn into the next login's bootstrap namespace.
  // Start a detached helper from this verified Aqua client only for the busy interval.
  let attachingSession: { key: string; promise: Promise<void> } | null = null;
  function ensureSessionLauncher(found: Discovery, instanceId: string): Promise<void> {
    const key = `${found.pid}:${instanceId}`;
    if (attachingSession?.key === key) return attachingSession.promise;
    const task = ensureSessionLauncherInternal(found, instanceId).finally(() => {
      if (attachingSession?.promise === task) attachingSession = null;
    });
    attachingSession = { key, promise: task };
    return task;
  }

  async function ensureSessionLauncherInternal(found: Discovery, instanceId: string) {
    if (!found.sessionLaunch || process.platform !== "darwin") return;
    const session = await readMacSession();
    if (!session?.localGui || session.id === found.securitySessionId) return;
    const target = { instanceId, sessionId: session.id };
    const state = await request<{ active: boolean }>(found, "/agent-session", target);
    if (state.active) return;
    selectInstalled(true);
    const runtime = resolveSupervisorRuntime(config.node, env, Boolean(options?.preferBundledNode));
    const child = spawn(runtime.node, [resolveSupervisorEntry(runtime.electronAsNode), "--agent-session"], {
      env: {
        ...stripEphemeralDesktopEnv(sanitizeTempDirEnv(env)),
        ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
      },
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    try {
      const endpoint = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Session launcher timed out")), 4000);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Session launcher exited")));
        child.once("message", (value) => {
          clearTimeout(timer);
          resolve(value);
        });
        child.once("close", () => clearTimeout(timer));
        child.send({ home: config.home, supervisorPid: found.pid, ...target }, (error) => {
          if (error) reject(error);
        });
      });
      const result = await request<{ installed: boolean }>(found, "/agent-session", {
        ...target,
        endpoint,
        pid: child.pid,
      });
      if (result.installed) child.send("adopted");
      else child.kill();
    } catch (error) {
      child.kill();
      throw error;
    } finally {
      if (child.connected) child.disconnect();
      child.unref();
    }
  }

  async function checkClientHandoff(target: LocalHostStatus, build: LocalHostBuild) {
    selectInstalled(true);
    const current = candidateBuild(config);
    if (!target.instance?.managed || current?.entry !== build.entry || current.revision !== build.revision)
      throw new Error("The reviewed replacement entry changed");
    const probeEnv = stripEphemeralDesktopEnv(sanitizeTempDirEnv(await resolveUserShellEnv(env)));
    try {
      await preflightReplacement({
        config,
        build,
        env: probeEnv,
        runtime: resolveSupervisorRuntime(config.node, probeEnv, Boolean(options?.preferBundledNode)),
        runningVersion: target.instance.version,
        expectedHostId: target.instance.hostId,
      });
      blocked = undefined;
    } catch (error) {
      const reason = storageFailure(String(error));
      blocked = {
        instance: target.instance.id,
        revision: build.revision,
        reason: reason.failure ? reason : { failure: "database_check" },
      };
      throw error;
    }
  }

  async function replaceSupervisorClientSide(
    found: Discovery,
    status: LocalHostStatus,
    opts: {
      reason: "build_outdated" | "operator";
      trigger: "auto" | "operator";
      idPrefix: "legacy-handoff" | "session-handoff";
      localCandidate: LocalHostBuild | null;
    },
  ): Promise<LocalHostDeferRestartResult | null> {
    let obs = await observe(config);
    if (
      obs.kind !== "connected" ||
      !status.instance?.managed ||
      obs.instance.id !== status.instance.id ||
      obs.instance.hostId !== status.instance.hostId ||
      !opts.localCandidate ||
      olderBuild(opts.localCandidate.entry, obs.instance.version, !!bundle)
    )
      return null;
    const isIdle = () =>
      obs.kind === "connected" && obs.activeAgents === 0 && obs.pendingAgents === 0 && (obs.busyJobs ?? 0) === 0;
    if (isIdle()) {
      await checkClientHandoff(status, opts.localCandidate);
      // The probe runs in a separate process. Work may have arrived in the meantime.
      const fresh = await observe(config);
      if (
        fresh.kind !== "connected" ||
        fresh.instance.id !== obs.instance.id ||
        fresh.instance.hostId !== obs.instance.hostId
      )
        return null;
      obs = fresh;
    }
    if (isIdle()) {
      if (candidateBuild(config)?.revision !== opts.localCandidate.revision) return null;
      const stopped = await stopManagedSupervisor(found);
      if (!stopped) {
        return {
          mode: "skipped",
          skipReason: "not_eligible",
          status,
          operation: null,
          deferred: null,
        };
      }
      invalidateConnection();
      const operation = await bootstrapInternal();
      const nextStatus = await readStatusInternal(false);
      return {
        mode: operation ? "immediate" : "skipped",
        ...(operation ? {} : { skipReason: "not_eligible" as const }),
        status: nextStatus,
        operation,
        deferred: null,
      };
    }
    if (opts.idPrefix === "session-handoff") {
      // A transient launcher failure must not cancel the existing idle handoff watch.
      await ensureSessionLauncher(found, obs.instance.id).catch(() => {
        console.warn("[host-service] Could not attach the current macOS session. Will retry while busy.");
      });
    }
    const deferred: LocalHostDeferredRestart = {
      id: `${opts.idPrefix}-${found.pid}`,
      requestedAt: Date.now(),
      reason: opts.reason,
      trigger: opts.trigger,
      targetBuild: opts.localCandidate,
      activeAgents: obs.activeAgents,
      pendingAgents: obs.pendingAgents,
      ...((obs.busyJobs ?? 0) > 0 ? { busyJobs: obs.busyJobs } : {}),
      ...(obs.activeAgentSummaries?.length ? { activeAgentSummaries: obs.activeAgentSummaries } : {}),
      handoffSupervisor: true,
    };
    return {
      mode: "deferred",
      status: { ...status, deferredRestart: deferred },
      operation: null,
      deferred,
    };
  }

  const control: LocalHostControl = {
    async connection(authenticate = true) {
      syncConfigBaseUrl();
      if (!authenticate) return { baseUrl: config.baseUrl, token: null };
      if (
        cachedConnection &&
        cachedConnection.baseUrl === config.baseUrl &&
        Date.now() - cachedConnection.verifiedAt < CONNECTION_CACHE_TTL_MS
      ) {
        const currentStat = readTokenStat();
        if (
          currentStat &&
          currentStat.mtimeMs === cachedConnection.tokenMtimeMs &&
          currentStat.size === cachedConnection.tokenSize
        ) {
          return { baseUrl: cachedConnection.baseUrl, token: cachedConnection.token };
        }
        cachedConnection = null;
      }
      if (!authentication) {
        const pending = authenticateConnection().finally(() => {
          if (authentication === pending) authentication = undefined;
        });
        authentication = pending;
      }
      return authentication;
    },
    invalidateConnection,
    async status() {
      return readStatusInternal(false);
    },
    async diagnose() {
      return readStatusInternal(true);
    },
    async recover(req) {
      syncConfigBaseUrl();
      const previousBaseUrl = config.baseUrl;
      const strategy = req?.strategy;
      if (strategy !== "switch_port" && strategy !== "takeover_port" && strategy !== "reset_and_start") {
        throw new Error("Unsupported local Host recovery strategy");
      }

      if (strategy === "switch_port") {
        if (config.pinnedByEnv) {
          const status = await readStatusInternal(true);
          return {
            ok: false,
            strategy,
            baseUrl: config.baseUrl,
            previousBaseUrl,
            operation: null,
            status,
            message: "Listen port is pinned by RAMULUS_HOST_URL or RAMULUS_HOST_PORT",
          };
        }
        const defaultUrl =
          config.defaultBaseUrl ?? `http://127.0.0.1:${ramulusHostPort(config.distribution ?? "stable")}`;
        const defaultPort = portOfUrl(defaultUrl);
        const currentPort = portOfUrl(config.baseUrl);
        const hostname = new URL(config.baseUrl).hostname;
        let targetPort: number | null;
        if (req.port !== undefined) {
          if (!Number.isSafeInteger(req.port) || req.port < 1024 || req.port > 65535) {
            throw new Error("Port must be an integer between 1024 and 65535");
          }
          targetPort = req.port;
        } else {
          targetPort = await findFreeLoopbackPort(hostname, Math.max(defaultPort + 1, currentPort + 1));
        }
        if (targetPort === null) {
          const status = await readStatusInternal(true);
          return {
            ok: false,
            strategy,
            baseUrl: config.baseUrl,
            previousBaseUrl,
            operation: null,
            status,
            message: "Could not find a free local loopback port",
          };
        }
        const targetUrl = urlWithPort(defaultUrl, targetPort);
        if (targetUrl !== config.baseUrl) {
          const targetObs = await observe({ ...config, baseUrl: targetUrl });
          if (targetObs.kind !== "absent") {
            const status = await readStatusInternal(true);
            return {
              ok: false,
              strategy,
              baseUrl: config.baseUrl,
              previousBaseUrl,
              operation: null,
              status,
              message: `Port ${targetPort} is already in use`,
            };
          }
        }
        const stopped = await stopManagedSupervisor();
        if (!stopped) {
          const status = await readStatusInternal(true);
          return {
            ok: false,
            strategy,
            baseUrl: config.baseUrl,
            previousBaseUrl,
            operation: null,
            status,
            message: "Timed out stopping the existing local Host supervisor",
          };
        }
        const journal = readJournal(config.home);
        journal.suppressed = false;
        if (!journal.managed?.pid || !processExists(journal.managed.pid)) {
          journal.managed = null;
          if (journal.terminalState === "cleanup_failed") journal.terminalState = null;
        }
        writeJson(journalPath(config.home), journal);
        if (targetPort === defaultPort) {
          clearListenOverride(config.home);
        } else {
          writeListenOverride(config.home, { baseUrl: targetUrl, updatedAt: Date.now(), autoFallbackFrom: null });
        }
        config.baseUrl = targetUrl;
        invalidateConnection();
        const operation = await startAndWaitForReady();
        const status = await readStatusInternal(true);
        return {
          ok: status.connection === "connected",
          strategy,
          baseUrl: config.baseUrl,
          previousBaseUrl,
          operation,
          status,
          message: status.connection === "connected" ? null : (status.diagnostics?.summary ?? status.message),
        };
      }

      if (strategy === "takeover_port") {
        const currentPort = portOfUrl(config.baseUrl);
        const stoppedOwn = await stopManagedSupervisor();
        if (!stoppedOwn) {
          const status = await readStatusInternal(true);
          return {
            ok: false,
            strategy,
            baseUrl: config.baseUrl,
            previousBaseUrl,
            operation: null,
            status,
            message: "Timed out stopping this home's supervisor",
          };
        }
        const observation = await observe(config);
        if (observation.kind === "connected") {
          const status = await readStatusInternal(true);
          return {
            ok: true,
            strategy,
            baseUrl: config.baseUrl,
            previousBaseUrl,
            operation: null,
            status,
            message: null,
          };
        }
        if (observation.kind !== "absent") {
          const occupant = await inspectPortOccupant(currentPort, config.home, observation);
          if (!occupant || !canTakeOverPort(config, occupant)) {
            const status = await readStatusInternal(true);
            return {
              ok: false,
              strategy,
              baseUrl: config.baseUrl,
              previousBaseUrl,
              operation: null,
              status,
              message:
                "Refused to stop a non-Ramulus, unverified, other-user or different-channel process on this port",
            };
          }
          if (
            req.expectedPid !== undefined &&
            req.expectedPid !== occupant.pid &&
            req.expectedPid !== occupant.supervisorPid
          ) {
            const status = await readStatusInternal(true);
            return {
              ok: false,
              strategy,
              baseUrl: config.baseUrl,
              previousBaseUrl,
              operation: null,
              status,
              message: "The process occupying this port changed. Re-run diagnostics and try again",
            };
          }
          const primaryPid = occupant.supervisorPid ?? occupant.pid;
          let requestedOtherGracefully = false;
          if (occupant.supervisorPid && occupant.ramulusHome) {
            try {
              const otherDisc = readJson<Discovery>(discoveryPath(occupant.ramulusHome));
              if (otherDisc && otherDisc.pid === occupant.supervisorPid) {
                requestedOtherGracefully = await requestSupervisorShutdown(otherDisc);
              }
            } catch {
              // Fall back to signaling the occupant PID below.
            }
          }
          if (!requestedOtherGracefully) {
            try {
              process.kill(primaryPid, "SIGTERM");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
                const status = await readStatusInternal(true);
                return {
                  ok: false,
                  strategy,
                  baseUrl: config.baseUrl,
                  previousBaseUrl,
                  operation: null,
                  status,
                  message: error instanceof Error ? error.message : String(error),
                };
              }
            }
          }
          let freed = await waitPortAbsent(config.baseUrl, 5_000);
          if (!freed && occupant.supervisorPid && processExists(occupant.pid)) {
            try {
              process.kill(occupant.pid, "SIGTERM");
            } catch {
              // Ignore if already exited.
            }
            freed = await waitPortAbsent(config.baseUrl, 3_000);
          }
          if (!freed) {
            const status = await readStatusInternal(true);
            return {
              ok: false,
              strategy,
              baseUrl: config.baseUrl,
              previousBaseUrl,
              operation: null,
              status,
              message: `Port ${currentPort} did not release cleanly after requesting shutdown`,
            };
          }
        }
        const journal = readJournal(config.home);
        journal.suppressed = false;
        if (!journal.managed?.pid || !processExists(journal.managed.pid)) {
          journal.managed = null;
          journal.terminalState = null;
        }
        writeJson(journalPath(config.home), journal);
        const operation = await startAndWaitForReady();
        const status = await readStatusInternal(true);
        return {
          ok: status.connection === "connected",
          strategy,
          baseUrl: config.baseUrl,
          previousBaseUrl,
          operation,
          status,
          message: status.connection === "connected" ? null : (status.diagnostics?.summary ?? status.message),
        };
      }

      // strategy === "reset_and_start" (strictly scoped to this product home)
      const stopped = await stopManagedSupervisor();
      if (!stopped) {
        const status = await readStatusInternal(true);
        return {
          ok: false,
          strategy,
          baseUrl: config.baseUrl,
          previousBaseUrl,
          operation: null,
          status,
          message: "Timed out stopping the existing local Host supervisor",
        };
      }
      const journal = readJournal(config.home);
      if (journal.managed?.pid && processExists(journal.managed.pid)) {
        try {
          process.kill(journal.managed.pid, "SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        await waitProcessExit(journal.managed.pid, 5_000);
      }
      const obsAfterStop = await observe(config);
      if (obsAfterStop.kind === "unconfirmed") {
        const status = await readStatusInternal(true);
        return {
          ok: false,
          strategy,
          baseUrl: config.baseUrl,
          previousBaseUrl,
          operation: null,
          status,
          message: status.diagnostics?.summary ?? status.message ?? "Another process is still using this port",
        };
      }
      const latest = journal.latest ? (journal.operations[journal.latest] ?? null) : null;
      if (latest && !latest.settled) {
        latest.steps = latest.steps.map((step) =>
          step.state === "closed" || step.state === "ready" || step.state === "not_requested"
            ? step
            : { ...step, state: "failed", message: "Reset by user-requested local Host recovery" },
        );
        latest.settled = true;
        latest.outcome = "failed";
        latest.updatedAt = Date.now();
      }
      journal.managed = null;
      journal.terminalState = null;
      journal.suppressed = false;
      writeJson(journalPath(config.home), journal);
      const operation = await startAndWaitForReady();
      const status = await readStatusInternal(true);
      return {
        ok: status.connection === "connected",
        strategy,
        baseUrl: config.baseUrl,
        previousBaseUrl,
        operation,
        status,
        message: status.connection === "connected" ? null : (status.diagnostics?.summary ?? status.message),
      };
    },
    async review(action) {
      syncConfigBaseUrl();
      const found = discovery();
      if (action === "start" && found && (await hasMacSessionMismatch(found.securitySessionId))) {
        const obs = await observe(config);
        if (obs.kind === "absent" && !(await stopManagedSupervisor(found))) {
          throw new Error("The local Host supervisor changed or did not stop. Review the operation again");
        }
      }
      const review = await request<LocalHostReview>(await ensureSupervisor(), "/review", { action });
      if (action === "restart") {
        const currentFound = discovery();
        if (
          currentFound &&
          (!currentFound.hostDbPreflight || (await hasMacSessionMismatch(currentFound.securitySessionId)))
        ) {
          saveClientSessionReview(review, currentFound.pid);
        }
      }
      return review;
    },
    async apply(review) {
      syncConfigBaseUrl();
      if (!serviceId(review?.id)) throw new Error("Invalid local Host review ID");
      const found = discovery();
      if (found && (!found.hostDbPreflight || (await hasMacSessionMismatch(found.securitySessionId)))) {
        const saved = readClientSessionReview(review.id, found.pid);
        if (saved) {
          const existingOp = readJournal(config.home).operations[review.id];
          if (existingOp) {
            clearClientSessionReview(review.id);
            return existingOp;
          }
          if (saved.review.expiresAt <= Date.now()) {
            clearClientSessionReview(review.id);
            throw new Error("Review expired. Review the current instance again");
          }
          const candidate = saved.review.target.candidate;
          if (!candidate) throw new Error("Missing reviewed replacement");
          await checkClientHandoff(saved.review.target, candidate);
          const currentStatus = await readStatusUncached(false);
          const obs = await observe(config);
          if (
            !targetsMatchForReview(saved.review, currentStatus) ||
            obs.kind !== "connected" ||
            obs.instance.id !== currentStatus.instance?.id ||
            obs.instance.hostId !== currentStatus.instance.hostId ||
            obs.activeAgents > (saved.review.impact.activeAgents ?? 0) ||
            obs.pendingAgents > (saved.review.impact.pendingAgents ?? 0) ||
            (obs.busyJobs ?? 0) > (saved.review.impact.busyJobs ?? 0)
          ) {
            throw new Error("The target or its observed activity changed. Review the operation again");
          }
          clearClientSessionReview(review.id);
          const stopped = await stopManagedSupervisor(found);
          if (!stopped) {
            throw new Error("Timed out stopping the existing local Host supervisor");
          }
          invalidateConnection();
          const op = await bootstrapInternal(review.id);
          if (!op) {
            throw new Error("Local Host could not be started in the current login session");
          }
          return op;
        }
      }
      invalidateConnection();
      return request<LocalHostOperation>(
        await ensureSupervisor(),
        "/apply",
        { id: review.id },
        replacementReviewTimeout,
      );
    },
    async deferRestart(req) {
      syncConfigBaseUrl();
      const found = discovery();
      if (found && (!found.hostDbPreflight || (await hasMacSessionMismatch(found.securitySessionId)))) {
        const reason = req?.reason === "build_outdated" ? "build_outdated" : "operator";
        const trigger = req?.trigger === "auto" ? "auto" : "operator";
        const status = await readStatusInternal(false);
        const localCandidate = candidateBuild(config);
        if (
          status.state !== "running" ||
          !status.actions.includes("restart") ||
          !localCandidate ||
          (trigger === "auto" && status.startup === "suppressed")
        ) {
          if (trigger === "auto") {
            return { mode: "skipped", skipReason: "not_eligible", status, operation: null, deferred: null };
          }
          throw new Error("Restart is unavailable for the observed local Host instance");
        }
        const replaced = await replaceSupervisorClientSide(found, status, {
          reason,
          trigger,
          idPrefix: found.hostDbPreflight ? "session-handoff" : "legacy-handoff",
          localCandidate,
        });
        if (!replaced) {
          if (trigger === "auto") {
            return { mode: "skipped", skipReason: "not_eligible", status, operation: null, deferred: null };
          }
          throw new Error("Restart is unavailable for the observed local Host instance");
        }
        return replaced;
      }
      const payload: LocalHostDeferRestartRequest = {
        reason: req?.reason === "build_outdated" ? "build_outdated" : "operator",
        ...(req?.trigger === "auto" ? { trigger: "auto" } : {}),
        ...(req?.handoffSupervisor ? { handoffSupervisor: true } : {}),
        ...(req?.nextEntry ? { nextEntry: req.nextEntry } : {}),
        ...(req?.nextSupervisorEntry ? { nextSupervisorEntry: req.nextSupervisorEntry } : {}),
        ...(req?.nextBuiltinsDir ? { nextBuiltinsDir: req.nextBuiltinsDir } : {}),
        ...(req?.nextBundledRuntimesDir ? { nextBundledRuntimesDir: req.nextBundledRuntimesDir } : {}),
      };
      const result = await request<LocalHostDeferRestartResult>(
        await ensureSupervisor(),
        "/defer-restart",
        payload,
        replacementReviewTimeout,
      );
      if (result.mode === "immediate") invalidateConnection();
      return result;
    },
    async cancelDeferredRestart() {
      syncConfigBaseUrl();
      const found = discovery();
      if (!found) return readStatusInternal(false);
      return request<LocalHostStatus>(found, "/cancel-deferred-restart", {});
    },
    async setAutoUpgradeWatch(enabled) {
      autoUpgradeWatchEnabled = Boolean(enabled);
      syncConfigBaseUrl();
      const found = discovery();
      if (!found) return;
      try {
        await request(found, "/config", { autoUpgradeWatch: autoUpgradeWatchEnabled && !!found.hostDbPreflight });
      } catch {
        // Older supervisor instances do not implement /config; ignore gracefully.
      }
    },
    async reconcileBuild(opts) {
      syncConfigBaseUrl();
      const status = await readStatusInternal(false);
      if (status.state !== "running" || status.startup === "suppressed" || !status.actions.includes("restart")) {
        return null;
      }
      const found = discovery();
      if (status.deferredRestart) {
        // Even when a build-update deferred restart is already queued, a subsequent macOS re-login
        // still needs a live Aqua session launcher attached so the draining Host can spawn Agents,
        // headless Chrome, and Computer daemons in the active GUI session.
        if (
          found?.sessionLaunch &&
          status.instance?.managed &&
          (await hasMacSessionMismatch(found.securitySessionId))
        ) {
          await ensureSessionLauncher(found, status.instance.id).catch(() => {
            console.warn("[host-service] Could not attach the current macOS session. Will retry while busy.");
          });
        }
        return null;
      }
      const localCandidate = refreshSelection() ? candidateBuild(config) : null;
      if (!found || !localCandidate || olderBuild(localCandidate.entry, status.instance?.version, !!bundle))
        return null;
      const localSupervisorEntry = resolveSupervisorEntry();
      const localSupervisorRevision = fileRevision(localSupervisorEntry);
      const legacySupervisor = !found.supervisorRevision;
      const supervisorSessionMismatch = await hasMacSessionMismatch(found.securitySessionId);
      if (opts?.sessionOnly && !supervisorSessionMismatch) {
        return null;
      }
      const hostBuildOutdated = Boolean(
        status.instance?.entryRevision && status.instance.entryRevision !== localCandidate.revision,
      );
      const entryChanged = Boolean(
        found.hostEntry && safeRealpath(found.hostEntry) !== safeRealpath(localCandidate.entry),
      );
      const supervisorOutdated = Boolean(
        (found.supervisorRevision && localSupervisorRevision && found.supervisorRevision !== localSupervisorRevision) ||
          (found.supervisorEntry && safeRealpath(found.supervisorEntry) !== localSupervisorEntry),
      );
      if (
        !hostBuildOutdated &&
        !supervisorOutdated &&
        !entryChanged &&
        !legacySupervisor &&
        !supervisorSessionMismatch
      ) {
        return null;
      }
      if (legacySupervisor || supervisorSessionMismatch || !found.hostDbPreflight) {
        // Never delegate a restart to a legacy supervisor (lacks handoff / migrationStartTimeout)
        // or a supervisor bound to a stale macOS GUI login session (children spawned by the old
        // supervisor inherit its dead Mach bootstrap namespace). Replace it from this live client
        // once idle, or defer client-side until idle.
        return replaceSupervisorClientSide(found, status, {
          reason: "build_outdated",
          trigger: "auto",
          idPrefix: !legacySupervisor && supervisorSessionMismatch ? "session-handoff" : "legacy-handoff",
          localCandidate,
        });
      }
      const needsHandoff = Boolean(opts?.handoffSupervisor || supervisorOutdated || entryChanged);
      if (needsHandoff && bundle) selectInstalled(true);
      const builtinsDir = env.RAMULUS_BUILTINS_DIR?.trim();
      const runtimesDir = env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim();
      return this.deferRestart({
        reason: "build_outdated",
        trigger: "auto",
        ...(needsHandoff
          ? {
              handoffSupervisor: true,
              nextEntry: localCandidate.entry,
              nextSupervisorEntry: localSupervisorEntry,
              ...(builtinsDir && existsSync(builtinsDir) ? { nextBuiltinsDir: builtinsDir } : {}),
              ...(runtimesDir && existsSync(runtimesDir) ? { nextBundledRuntimesDir: runtimesDir } : {}),
            }
          : {}),
      });
    },
    async operation(id) {
      syncConfigBaseUrl();
      if (!serviceId(id)) throw new Error("Invalid local Host operation ID");
      const journal = readJournal(config.home);
      const result = journal.operations[id] ?? null;
      if (!result || result.settled) return result;
      const found = discovery();
      if (found) {
        try {
          return await request<LocalHostOperation | null>(found, `/operations/${id}`);
        } catch (error) {
          if (processExists(found.pid)) throw error;
          // Supervisor exited between discovery() and request(); re-read journal or spawn replacement below.
        }
      }
      const latest = readJournal(config.home);
      const latestResult = latest.operations[id] ?? null;
      if (!latestResult || latestResult.settled) return latestResult;
      if (latest.handoff?.operationId === id && Date.now() - latest.handoff.requestedAt < 15_000) {
        return latestResult;
      }
      return request<LocalHostOperation | null>(await ensureSupervisor(), `/operations/${id}`);
    },
    async bootstrap() {
      return bootstrapInternal();
    },
  };

  return control;
}
