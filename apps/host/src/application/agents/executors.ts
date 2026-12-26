// Executor registry: external Agent adapters, declarative manifests,
// warm disk cache, single-executor fast refresh, and remote refresh rate limiting.
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import { findAgentBinary, getAgentManifest, toManifestSummary, withDiscoveryPriority } from "@ramulus/agents";
import {
  type AgentAdapter,
  AgentFailure,
  type AgentManifestSummary,
  type ExecutorId,
  type ExecutorInfo,
  executorCatalogNeedsRefresh,
  type ModelEffortOptions,
  type ModelOption,
  projectCompactExecutor,
  type Readiness,
  sortByExecutorOrder,
} from "@ramulus/core";
import type { ExecutorEventStore } from "../ports.ts";
import { binaryMatches, ExecutorCache } from "./executor-cache.ts";

const PROBE_TIMEOUT_MS = 45_000;
// A probe may start both a version process and a protocol session, plus auth helpers.
const DEFAULT_PROBE_CONCURRENCY = 3;
const MAX_PROBE_CONCURRENCY = 4;
const MAX_PREWARM_CONCURRENCY = 1;
const PREWARM_MODEL_LIMIT = 8;

function probeCapacity(): number {
  // A slow handshake can spend most of its deadline waiting for I/O. Keep a
  // second slot on loaded multicore hosts so one CLI can't block all peers.
  const cores = availableParallelism();
  const load = loadavg()[0] ?? 0;
  if (cores >= 8 && load <= cores / 2) return MAX_PROBE_CONCURRENCY;
  return Math.min(cores, load > cores ? 2 : DEFAULT_PROBE_CONCURRENCY);
}
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const AUTH_TTL_MS = 15 * MINUTE;
const DAY = 24 * HOUR;

// Stable across restarts. Two Hosts with the same set of CLIs should not run in lockstep.
function spread(seed: string, id: string, min: number, max: number): number {
  const hash = createHash("sha256").update(seed).update("\0").update(id).digest().readUInt32BE(0);
  return min + Math.floor((hash / 0x100000000) * (max - min));
}

const DEFAULT_PUBLISH_DEBOUNCE_MS = 150;
const PREWARM_PUBLISH_DEBOUNCE_MS = 600;
const REMOTE_REFRESH_COOLDOWN_MS = 2_000;

export interface ExecutorProbeOptions {
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  binaryOverride?: string | null;
}

export interface ExecutorsOptions {
  /** Native macOS login in which new CLI probes run. */
  loginSessionId?: string | undefined;
  /** Optional disk cache path for stale-while-revalidate startup hydration. */
  cachePath?: string;
  /** Stable salt for spreading checks across Hosts. */
  hostId?: string;
  /** Managed executor directory; changes invalidate cached entries. */
  managedRoot?: string;
  /** Stable non-secret identity for the default binding and custom adapter configuration. */
  cacheScope?: (id: ExecutorId) => string | undefined;
  /** Optional override for the normal per-Host, per-executor startup reuse window. */
  cacheTtlMs?: number;
  /** Optional override for confirmed missing installations. */
  notInstalledCacheTtlMs?: number;
  /** Suppress optional background work while interactive turns are running. */
  hasInteractiveWork?: () => boolean;
  /** Debounce window for incremental `executors.updated` events while probing (default 150ms). */
  publishDebounceMs?: number;
  /** Resolved Host runtime environment (including managed runtimes on PATH). */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Cheap installation inventory. Undefined means this adapter has no known executable. */
  locateBinary?: (id: ExecutorId) => Promise<string | null | undefined>;
  /** Optional per-executor probe environment resolver (e.g. executor_default Vault credential bindings). */
  resolveProbeEnv?: (id: ExecutorId) => NodeJS.ProcessEnv | undefined;
  /** Optional per-executor probe options resolver (env, isolated profile extraArgs, custom binaryOverride). */
  resolveProbeOptions?: (id: ExecutorId) => ExecutorProbeOptions | undefined;
  /** Optional custom manifest summary resolver for user-registered Custom ACP Agents. */
  resolveManifest?: (id: ExecutorId) => AgentManifestSummary | undefined;
  now?: () => number;
}

export interface RefreshOptions {
  /** Only check missing or expired records, pacing native starts. Manual refresh bypasses this policy. */
  startup?: boolean;
}

function modelRevision(models: readonly ModelOption[]): string {
  return createHash("sha256").update(JSON.stringify(models)).digest("base64url").slice(0, 22);
}

function probingReadiness(): Readiness {
  return { status: "probing", version: null, binary: null, message: "Checking…", loginCommand: null, models: [] };
}

function errorReadiness(message: string): Readiness {
  return { status: "error", version: null, binary: null, message, loginCommand: null, models: [] };
}

async function statBinaryAsync(path: string | null): Promise<{ mtimeMs: number; size: number } | null> {
  if (!path) return null;
  try {
    const info = await stat(path);
    return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
  } catch {
    return null;
  }
}

/** Deterministic snapshot key stripping volatile probe timestamps like `lastCheckedAt`. */
function stableExecutorFingerprint(info: ExecutorInfo): string {
  // The model content digest already covers the entire array.
  return JSON.stringify(info, (key, value: unknown) =>
    key === "lastCheckedAt" || key === "catalogExpiresAt" || key === "models" ? undefined : value,
  );
}

function modelHasKnownEfforts(model: ModelOption): boolean {
  return model.efforts.length > 0 || model.effortsKnown === true;
}

function executorIdentityKey(info: ExecutorInfo | undefined): string {
  if (!info) return "";
  return `${info.readiness.status}|${info.readiness.binary ?? ""}|${info.readiness.version ?? ""}|${info.auth?.activeAccountId ?? ""}`;
}

function carryKnownEfforts(prevModels: readonly ModelOption[], nextModels: readonly ModelOption[]): ModelOption[] {
  const prevKnown = new Map<string, ModelOption>();
  for (const m of prevModels) {
    if (modelHasKnownEfforts(m) || m.supportsFast !== undefined) prevKnown.set(m.id, m);
  }
  if (prevKnown.size === 0) return [...nextModels];
  let changed = false;
  const merged = nextModels.map((m) => {
    const prev = prevKnown.get(m.id);
    if (!prev) return m;
    const nextFast =
      m.supportsFast === true || prev.supportsFast === true ? true : (m.supportsFast ?? prev.supportsFast);
    if (modelHasKnownEfforts(m)) {
      if (nextFast === m.supportsFast) return m;
      changed = true;
      return { ...m, ...(nextFast !== undefined ? { supportsFast: nextFast } : {}) };
    }
    if (!modelHasKnownEfforts(prev)) return m;
    changed = true;
    return {
      ...m,
      efforts: prev.efforts,
      defaultEffort: prev.defaultEffort,
      ...(prev.effortsKnown ? { effortsKnown: true } : {}),
      ...(nextFast !== undefined ? { supportsFast: nextFast } : {}),
    };
  });
  return changed ? merged : [...nextModels];
}

function buildInfo(
  adapter: AgentAdapter,
  readiness: Readiness,
  resolveManifest?: ((id: ExecutorId) => AgentManifestSummary | undefined) | null,
): ExecutorInfo {
  const customManifest = resolveManifest?.(adapter.id);
  const manifestEntry = customManifest ? undefined : getAgentManifest(adapter.id);
  const manifest = customManifest ?? (manifestEntry ? toManifestSummary(manifestEntry) : undefined);
  const { auth, environment, capabilities: probedCaps, ...slimReadiness } = readiness;
  const caps = probedCaps ?? adapter.capabilities();
  return {
    id: adapter.id,
    name: adapter.name,
    kind: adapter.kind ?? (adapter.id === "ramulus" ? "builtin" : "external"),
    protocol: adapter.protocol,
    ...(manifest ? { manifest } : {}),
    readiness: slimReadiness,
    ...(auth ? { auth } : {}),
    ...(environment !== undefined ? { environment } : {}),
    capabilities: caps,
  };
}

interface PendingRecovery {
  observed: ExecutorInfo;
  scope: string | undefined;
}

export class Executors {
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly infos = new Map<string, ExecutorInfo>();
  private readonly repo: ExecutorEventStore;
  private readonly cache: ExecutorCache;
  private readonly cacheScope: (id: ExecutorId) => string | undefined;
  private readonly cacheTtlMs: number | undefined;
  private readonly notInstalledCacheTtlMs: number | undefined;
  private readonly seed: string;
  private readonly hasInteractiveWork: () => boolean;
  private readonly publishDebounceMs: number;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly resolveProbeEnv: ((id: ExecutorId) => NodeJS.ProcessEnv | undefined) | null;
  private readonly resolveProbeOptions: ((id: ExecutorId) => ExecutorProbeOptions | undefined) | null;
  private readonly resolveManifest: ((id: ExecutorId) => AgentManifestSummary | undefined) | null;
  private readonly now: () => number;
  private readonly effortOptions = new Map<string, { expires: number; result: Promise<ModelEffortOptions> }>();
  private readonly singleRefreshes = new Map<AgentAdapter, Promise<void>>();
  private readonly probes = new Map<
    AgentAdapter,
    { controller: AbortController; result: Promise<boolean>; background: boolean; scope: string | undefined }
  >();
  private readonly locateBinary: ExecutorsOptions["locateBinary"];
  private readonly recoveryTimers = new Map<AgentAdapter, ReturnType<typeof setTimeout>>();
  private readonly loginQueue = new Map<AgentAdapter, PendingRecovery>();
  private readonly catalogQueue = new Map<AgentAdapter, PendingRecovery>();
  private readonly automaticAfter = new Map<AgentAdapter, number>();
  private readonly loginCheckAfter = new Map<AgentAdapter, number>();
  private inventory: Promise<void> | null = null;
  private inventoryAfter = 0;
  private readonly retries = new Map<AgentAdapter, ExecutorInfo>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retrying = false;
  private readonly prewarmControllers = new Map<string, AbortController>();
  private readonly prewarmQueue: string[] = [];
  private activePrewarms = 0;
  private prewarmPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private effortReads = 0;
  private refreshing: Promise<void> | null = null;
  private lastRemoteRefreshAt = 0;
  private forcePublish = false;
  private startGap: { done: Promise<void>; release: () => void } | null = null;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private hydrated = false;
  private closed = false;

  constructor(adapters: AgentAdapter[], repo: ExecutorEventStore, options: ExecutorsOptions = {}) {
    this.adapters = new Map(adapters.map((a) => [a.id, a]));
    this.repo = repo;
    this.cache = new ExecutorCache(options.cachePath ?? null, options.managedRoot ?? null, options.loginSessionId);
    this.cacheScope = options.cacheScope ?? (() => undefined);
    this.cacheTtlMs = options.cacheTtlMs;
    this.notInstalledCacheTtlMs = options.notInstalledCacheTtlMs;
    this.locateBinary = options.locateBinary;
    this.seed = options.hostId ?? options.cachePath ?? options.managedRoot ?? "";
    this.hasInteractiveWork = options.hasInteractiveWork ?? (() => false);
    this.publishDebounceMs = options.publishDebounceMs ?? DEFAULT_PUBLISH_DEBOUNCE_MS;
    const envOpt = options.env;
    this.getEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.resolveProbeEnv = options.resolveProbeEnv ?? null;
    this.resolveProbeOptions = options.resolveProbeOptions ?? null;
    this.resolveManifest = options.resolveManifest ?? null;
    this.now = options.now ?? Date.now;
    for (const adapter of adapters) this.restoreAdapter(adapter);
  }

  /** Returns the current Host runtime environment supplied to Executors. */
  runtimeEnv(): NodeJS.ProcessEnv {
    return this.getEnv();
  }

  /** Whether at least one adapter was hydrated from a valid warm cache on startup. */
  hasHydrated(): boolean {
    return this.hydrated;
  }

  /**
   * Whether initial probing still blocks startup readiness (at least one adapter is `probing`
   * and no adapter is already hydrated as `ready` or `partial`).
   */
  hasProbing(): boolean {
    let probing = false;
    let hasReadyOrPartial = false;
    for (const info of this.infos.values()) {
      const { status } = info.readiness;
      if (status === "probing") probing = true;
      else if (status === "ready" || status === "partial") hasReadyOrPartial = true;
    }
    return probing && !hasReadyOrPartial;
  }

  adapter(id: string): AgentAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  info(id: string): ExecutorInfo | null {
    return this.infos.get(id) ?? null;
  }

  list(): ExecutorInfo[] {
    return sortByExecutorOrder([...this.infos.values()]);
  }

  /** Synchronously registers an adapter during Host startup hydration (before initial probe). */
  registerAdapterSync(adapter: AgentAdapter): void {
    if (this.closed) return;
    this.cancelProbe(adapter.id);
    this.adapters.set(adapter.id, adapter);
    this.restoreAdapter(adapter);
  }

  private evictEffortOptions(executor: string): void {
    const prefix = `[${JSON.stringify(executor)},`;
    for (const key of this.effortOptions.keys()) {
      if (key.startsWith(prefix)) this.effortOptions.delete(key);
    }
  }

  /** Dynamically registers or replaces an external adapter (e.g., Custom ACP Agent) and optionally probes it. */
  async registerAdapter(adapter: AgentAdapter, options: { probe?: boolean; publish?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    this.cancelProbe(adapter.id);
    this.adapters.set(adapter.id, adapter);
    this.infos.set(adapter.id, buildInfo(adapter, probingReadiness(), this.resolveManifest));
    this.evictEffortOptions(adapter.id);
    if (options.publish !== false) this.publish();
    if (options.probe !== false) {
      await this.refreshOne(adapter.id, { recover: true });
    }
  }

  /** Dynamically removes an external adapter and broadcasts the updated executor list. */
  unregisterAdapter(id: ExecutorId): boolean {
    this.cancelProbe(id);
    const existed = this.adapters.delete(id) || this.infos.has(id);
    this.infos.delete(id);
    this.abortPrewarm(id);
    this.evictEffortOptions(id);
    if (existed && !this.closed) {
      void this.cache.flush();
      this.publish();
    }
    return existed;
  }

  private resolveAdapterProbe(id: ExecutorId): {
    env: NodeJS.ProcessEnv | undefined;
    probeOptions: { extraArgs?: string[]; binaryOverride?: string | null } | undefined;
    extraArgs: string[] | undefined;
    binaryOverride: string | null | undefined;
  } {
    const resolved = this.resolveProbeOptions?.(id);
    const env = resolved?.env ?? this.resolveProbeEnv?.(id);
    const extraArgs = resolved?.extraArgs?.length ? resolved.extraArgs : undefined;
    const binaryOverride = resolved?.binaryOverride !== undefined ? resolved.binaryOverride : undefined;
    const probeOptions =
      extraArgs !== undefined || binaryOverride !== undefined
        ? {
            ...(extraArgs !== undefined ? { extraArgs } : {}),
            ...(binaryOverride !== undefined ? { binaryOverride } : {}),
          }
        : undefined;
    return { env, probeOptions, extraArgs, binaryOverride };
  }

  async modelEffortOptions(
    executor: string,
    cwd: string,
    model: string,
    callOptions?: ExecutorProbeOptions,
    refresh = false,
  ): Promise<ModelEffortOptions> {
    const adapter = this.adapter(executor);
    if (!adapter?.modelEffortOptions)
      throw new AgentFailure("unsupported", "This Agent does not support reading model effort options");
    const info = this.info(executor);
    const status = info?.readiness.status;
    if (this.closed || (status !== "ready" && status !== "partial")) {
      throw new AgentFailure("unsupported", "This Agent is currently unavailable");
    }
    if (!refresh && !callOptions) {
      const existingModel = info?.readiness.models.find((m) => m.id === model);
      if (existingModel && modelHasKnownEfforts(existingModel)) {
        return {
          efforts: existingModel.efforts,
          defaultEffort: existingModel.defaultEffort,
          ...(existingModel.supportsFast !== undefined ? { supportsFast: existingModel.supportsFast } : {}),
        };
      }
    }
    const resolved = this.resolveAdapterProbe(executor);
    const env = callOptions?.env ?? resolved.env;
    const extraArgs = callOptions?.extraArgs?.length ? callOptions.extraArgs : resolved.extraArgs;
    const binaryOverride =
      callOptions?.binaryOverride !== undefined ? callOptions.binaryOverride : resolved.binaryOverride;
    const effortOptions =
      env !== undefined || extraArgs !== undefined || binaryOverride !== undefined
        ? {
            ...(env !== undefined ? { env } : {}),
            ...(extraArgs !== undefined ? { extraArgs } : {}),
            ...(binaryOverride !== undefined ? { binaryOverride } : {}),
          }
        : undefined;
    // Workspace launches can differ only by credential. Keep the fingerprint in memory.
    const binding = callOptions && createHash("sha256").update(JSON.stringify(callOptions)).digest("hex");
    const key = JSON.stringify([executor, model, cwd, binding, this.cacheScope(executor)]);
    const now = this.now();
    const cached = this.effortOptions.get(key);
    if (cached && (cached.expires === Infinity || (!refresh && cached.expires > now))) return cached.result;
    if (this.effortReads >= 4) throw new AgentFailure("internal", "Model effort lookup is busy; retry shortly", true);
    this.effortReads++;
    const snapshotIdentity = executorIdentityKey(info ?? undefined);
    const result = (
      effortOptions ? adapter.modelEffortOptions(cwd, model, effortOptions) : adapter.modelEffortOptions(cwd, model)
    )
      .then((resolvedEffort) => {
        const current = this.effortOptions.get(key);
        if (current?.result !== result) return resolvedEffort;
        current.expires = this.now() + DAY;
        if (!callOptions && !this.closed && executorIdentityKey(this.infos.get(executor)) === snapshotIdentity) {
          this.applyModelEffortUpdates(executor, { [model]: resolvedEffort }, true);
        }
        return resolvedEffort;
      })
      .catch((error: unknown) => {
        if (this.effortOptions.get(key)?.result === result) {
          if (cached && cached.expires > this.now()) this.effortOptions.set(key, cached);
          else this.effortOptions.delete(key);
        }
        throw error;
      })
      .finally(() => {
        this.effortReads--;
      });
    this.effortOptions.delete(key);
    if (this.effortOptions.size >= 512) {
      const oldest = this.effortOptions.keys().next();
      if (!oldest.done) this.effortOptions.delete(oldest.value);
    }
    this.effortOptions.set(key, { expires: Infinity, result });
    return result;
  }

  /** Probes every adapter (bounded concurrency) and publishes updates incrementally. Concurrent calls share one probe. */
  refresh(options: RefreshOptions = {}): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!options.startup) {
      this.retries.clear();
      this.clearCatalogRecoveries();
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.forcePublish = true;
      this.startGap?.release();
    }
    this.refreshing ??= this.probeAll(!this.forcePublish).finally(() => {
      this.refreshing = null;
      this.forcePublish = false;
      this.drainBackgroundWork();
    });
    return this.refreshing;
  }

  /** Remote refresh with a 2-second coalesce window so remote clients cannot flood probes. */
  refreshRemote(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.refreshing) return this.refresh();
    const now = this.now();
    if (now - this.lastRemoteRefreshAt < REMOTE_REFRESH_COOLDOWN_MS) {
      return Promise.resolve();
    }
    this.lastRemoteRefreshAt = now;
    return this.refresh();
  }

  private clearCatalogRecoveries() {
    for (const timer of this.recoveryTimers.values()) clearTimeout(timer);
    this.recoveryTimers.clear();
    this.catalogQueue.clear();
  }

  private cancelRetry(adapter: AgentAdapter) {
    clearTimeout(this.recoveryTimers.get(adapter));
    this.recoveryTimers.delete(adapter);
    this.catalogQueue.delete(adapter);
    this.loginQueue.delete(adapter);
    if (this.retries.delete(adapter) && !this.retries.size && this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** Discard evidence from the retired login without dropping a verified catalog. */
  async recoverLoginSession(sessionId: string) {
    if (this.closed) return;
    this.cache.loginSessionId = sessionId;
    let pending = false;
    for (const adapter of this.adapters.values()) {
      if (adapter.kind === "builtin") continue;
      const { id } = adapter;
      const info = this.infos.get(id);
      if (!info) continue;
      this.abortPrewarm(id);
      this.evictEffortOptions(id);
      const { readiness } = info;
      const recheck =
        this.probes.has(adapter) ||
        readiness.probeFailure ||
        readiness.catalogFallback ||
        (readiness.status !== "not-installed" &&
          readiness.status !== "unsupported" &&
          (readiness.status !== "ready" || !readiness.models.length || info.auth?.state === "unauthenticated"));
      if (!recheck) continue;
      this.cancelProbe(id, true);
      const next = probingReadiness();
      const cached = this.cache.get(id);
      if (cached?.readiness.models.length && !cached.hidden && cached.scope === this.cacheScope(id)) {
        next.models = cached.readiness.models;
        next.modelRevision = modelRevision(next.models);
        next.catalogFallback = { reason: "rechecking", verifiedAt: cached.probedAt };
      }
      this.infos.set(id, buildInfo(adapter, next, this.resolveManifest));
      pending = true;
    }
    if (!pending) return;
    this.publish();
    // A sweep already in progress captured the previous snapshots and skips replacements.
    await this.refreshing;
    await this.refresh({ startup: true });
  }

  private cancelProbe(id: ExecutorId, keepCatalog = false) {
    const adapter = this.adapters.get(id);
    if (!adapter) return;
    this.cancelRetry(adapter);
    this.automaticAfter.delete(adapter);
    this.loginCheckAfter.delete(adapter);
    this.probes.get(adapter)?.controller.abort();
    this.probes.delete(adapter);
    this.singleRefreshes.delete(adapter);
    if (!keepCatalog) this.cache.forget(id);
  }

  /** One native operation and one commit per adapter, shared by startup, recovery and manual refresh. */
  private probeOnce(adapter: AgentAdapter, background = false): Promise<boolean> {
    const existing = this.probes.get(adapter);
    if (existing) {
      if (!existing.background || background) return existing.result;
      // A user selection needs the full catalog even if a local check is still in flight.
      existing.controller.abort();
    }
    if (this.closed || this.adapters.get(adapter.id) !== adapter) return Promise.resolve(false);
    const controller = new AbortController();
    const probe = (background && adapter.probeBackground) || adapter.probe;
    const scope = this.cacheScope(adapter.id);
    const result = this.runProbe(adapter, controller, probe, scope).finally(() => {
      if (this.probes.get(adapter)?.controller === controller) this.probes.delete(adapter);
      this.drainRecoveries();
    });
    this.probes.set(adapter, { controller, result, background: probe !== adapter.probe, scope });
    return result;
  }

  private async runProbe(
    adapter: AgentAdapter,
    controller: AbortController,
    probe: AgentAdapter["probe"],
    scope: string | undefined,
  ): Promise<boolean> {
    const { signal } = controller;
    const stopped = new Promise<null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.min(75_000, Math.max(PROBE_TIMEOUT_MS, adapter.probeTimeoutMs ?? 0)),
    );
    timer.unref();
    let readiness: Readiness | null;
    try {
      const { env, probeOptions } = this.resolveAdapterProbe(adapter.id);
      readiness = await Promise.race([probe.call(adapter, signal, env, probeOptions), stopped]);
    } catch {
      readiness = { ...errorReadiness("Agent discovery failed"), probeFailure: "handshake" };
    } finally {
      clearTimeout(timer);
    }
    if (this.closed || this.adapters.get(adapter.id) !== adapter || (signal.aborted && !timedOut)) return false;
    if (timedOut) readiness = { ...errorReadiness("Check timed out; retry shortly"), probeFailure: "timeout" };
    if (!readiness) return false;
    const binary = await statBinaryAsync(readiness.binary);
    if (this.closed || this.probes.get(adapter)?.controller !== controller || scope !== this.cacheScope(adapter.id))
      return false;
    const prev = this.infos.get(adapter.id);
    if (!prev) return false;
    const next = this.reconcileExecutorInfo(prev, buildInfo(adapter, readiness, this.resolveManifest), scope);
    next.readiness.modelRevision = modelRevision(next.readiness.models);
    if (next.readiness.models.length && !next.readiness.catalogFallback) {
      next.readiness.catalogExpiresAt = this.now() + this.catalogLifetime(adapter.id, next.readiness.status);
    }
    if (executorIdentityKey(prev) !== executorIdentityKey(next)) {
      this.abortPrewarm(adapter.id);
      this.evictEffortOptions(adapter.id);
    }
    if (!executorCatalogNeedsRefresh(next, this.now())) this.automaticAfter.delete(adapter);
    if (next.readiness.status !== "needs-login") this.loginCheckAfter.delete(adapter);
    this.infos.set(adapter.id, next);
    const previous = this.cache.get(adapter.id);
    const unavailable = next.readiness.status === "not-installed" || next.readiness.status === "unsupported";
    // A missing PATH entry can be temporary. Keep the catalog private until this installation returns.
    if (
      previous?.readiness.models.length &&
      previous.scope === scope &&
      next.auth?.state !== "unauthenticated" &&
      (unavailable || (previous.hidden && next.readiness.status === "error" && !next.readiness.binary))
    ) {
      this.cache.hide(adapter.id);
    } else if (!next.readiness.catalogFallback) {
      const status = next.readiness.status;
      if (
        !next.readiness.probeFailure &&
        (status === "ready" || status === "partial" || status === "needs-login" || status === "not-installed")
      ) {
        this.cache.accept(next, this.now(), scope, binary);
      } else if (status === "error" || next.readiness.probeFailure) {
        // A cold failure is a negative observation. Never persist raw CLI errors or account data.
        const at = this.now();
        this.cache.accept(
          buildInfo(adapter, { ...errorReadiness("Agent discovery failed"), binary: next.readiness.binary }),
          at,
          scope,
          binary,
        );
        this.cache.retain(adapter.id, {
          at,
          reason: "failed",
          status: status === "partial" ? "partial" : "error",
          probeFailure: next.readiness.probeFailure,
        });
      } else {
        this.cache.forget(adapter.id);
      }
    }
    return stableExecutorFingerprint(prev) !== stableExecutorFingerprint(next);
  }

  private catalogLifetime(id: string, status: Readiness["status"]) {
    const min = status === "ready" ? DAY : 12 * HOUR;
    return this.cacheTtlMs ?? spread(this.seed, id, min, 2 * min);
  }

  private async installations(onInstalled?: (adapter: AgentAdapter) => void) {
    const paths = new Map<AgentAdapter, string | null>();
    const locate = this.locateBinary;
    if (!locate) return paths;
    findAgentBinary.invalidateCache();
    const queue = [...this.adapters.values()];
    const scan = async () => {
      while (!this.closed && queue.length) {
        const adapter = queue.shift();
        if (!adapter) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const path = await Promise.race([
            locate(adapter.id),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 1500);
              timer.unref?.();
            }),
          ]);
          if (path !== undefined && !this.closed && this.adapters.get(adapter.id) === adapter) paths.set(adapter, path);
        } catch {
          /* Unknown installation state preserves the last verified inventory. */
        } finally {
          clearTimeout(timer);
        }
        if (paths.get(adapter)) onInstalled?.(adapter);
      }
    };
    await Promise.all(Array.from({ length: Math.min(probeCapacity(), queue.length) }, scan));
    return paths;
  }

  private installationChanged(info: ExecutorInfo, path: string | null | undefined) {
    if (path === undefined || info.readiness.status === "probing") return false;
    const { binary, status } = info.readiness;
    if (!binary) return status === "not-installed" && !!path;
    const entry = this.cache.get(info.id);
    return path !== binary || Boolean(entry && !binaryMatches(entry));
  }

  /** A foreground check only launches CLIs with changed installations or pending sign-in. */
  checkChanges(): Promise<void> {
    if (this.inventory) return this.inventory;
    if (this.closed || this.now() < this.inventoryAfter) return Promise.resolve();
    this.inventoryAfter = this.now() + REMOTE_REFRESH_COOLDOWN_MS;
    this.inventory = this.reconcileChanges().finally(() => {
      this.inventory = null;
    });
    return this.inventory;
  }

  private async reconcileChanges() {
    const before = new Map(this.infos);
    const paths = await this.installations();
    const changed: AgentAdapter[] = [];
    const signedOut: AgentAdapter[] = [];
    for (const adapter of this.adapters.values()) {
      const info = before.get(adapter.id);
      if (!info || info !== this.infos.get(adapter.id)) continue;
      if (this.installationChanged(info, paths.get(adapter))) changed.push(adapter);
      else if (info.readiness.status === "needs-login" && this.now() >= (this.loginCheckAfter.get(adapter) ?? 0))
        signedOut.push(adapter);
    }
    await this.runProbeQueue([...changed, ...signedOut], before, async (adapter) => {
      if (before.get(adapter.id)?.readiness.status === "needs-login")
        this.loginCheckAfter.set(adapter, this.now() + MINUTE);
      if (!adapter.probeBackground) return this.refreshOne(adapter.id, { recover: true });
      if (await this.probeOnce(adapter, true)) {
        await this.cache.flush();
        this.publish();
      }
    });
  }

  /** User interest promotes the selected adapter ahead of the startup queue. */
  async refreshForUse(id: ExecutorId): Promise<void> {
    const adapter = this.adapters.get(id);
    const info = this.infos.get(id);
    if (!adapter || !info || this.closed) return;
    const pending = this.singleRefreshes.get(adapter);
    if (pending) return pending;
    if (!executorCatalogNeedsRefresh(info, this.now()) || this.now() < (this.automaticAfter.get(adapter) ?? 0)) return;
    this.automaticAfter.set(adapter, this.now() + MINUTE);
    await this.refreshOne(id, { recover: true });
  }

  private scheduleRecovery(adapter: AgentAdapter, observed: ExecutorInfo) {
    if (this.closed || adapter.probeBackground || !executorCatalogNeedsRefresh(observed, this.now())) return;
    if (observed.readiness.status === "probing" || observed.readiness.catalogFallback?.reason === "reduced") return;
    // One short follow-up after activation or selection. No recursive retry or fleet scan.
    const scope = this.cacheScope(adapter.id);
    const timer = setTimeout(() => {
      this.recoveryTimers.delete(adapter);
      this.catalogQueue.set(adapter, { observed, scope });
      this.drainRecoveries();
    }, 5_000);
    timer.unref();
    this.recoveryTimers.set(adapter, timer);
  }

  // A deadline or a released probe slot wakes the queues. Start the native timeout
  // only on dispatch. A failed turn gets the next free slot before optional work.
  private drainRecoveries() {
    if (this.closed || (!this.loginQueue.size && !this.catalogQueue.size)) return;
    const busy = this.hasInteractiveWork();
    if (busy) this.catalogQueue.clear();
    const capacity = busy ? 1 : probeCapacity();
    for (const queue of [this.loginQueue, this.catalogQueue]) {
      for (const [adapter, pending] of queue) {
        if (this.probes.size >= capacity) return;
        queue.delete(adapter);
        const { id } = adapter;
        if (
          this.adapters.get(id) !== adapter ||
          this.infos.get(id) !== pending.observed ||
          this.cacheScope(id) !== pending.scope
        )
          continue;
        void withDiscoveryPriority(() => this.refreshOne(id)).catch((error: unknown) =>
          console.error("[executors] recovery failed:", error),
        );
      }
    }
  }

  /** A targeted refresh never waits for unrelated adapters in the background sweep. */
  refreshOne(id: ExecutorId, options: { invalidate?: boolean; recover?: boolean } = {}): Promise<void> {
    const adapter = this.adapters.get(id);
    if (this.closed || !adapter) return Promise.resolve();
    if (options.invalidate) {
      // Account or credential changes must never join a pre-change probe or reuse its catalog.
      this.cancelProbe(id);
      this.abortPrewarm(id);
      this.evictEffortOptions(id);
      this.infos.set(id, buildInfo(adapter, probingReadiness(), this.resolveManifest));
      // Persist the invalidation before waiting for a potentially slow new account.
      void this.cache.flush();
      this.publish();
    }
    this.cancelRetry(adapter);
    this.abortPrewarm(id);
    const existing = this.singleRefreshes.get(adapter);
    if (existing) return existing;
    const job = this.probeOnce(adapter)
      .then(async () => {
        if (this.closed || this.adapters.get(id) !== adapter || this.singleRefreshes.get(adapter) !== job) return;
        await this.cache.flush();
        if (this.closed || this.adapters.get(id) !== adapter || this.singleRefreshes.get(adapter) !== job) return;
        const observed = this.infos.get(id);
        if (observed && (options.recover || options.invalidate)) this.scheduleRecovery(adapter, observed);
        this.publish();
        this.schedulePrewarm(id);
      })
      .finally(() => {
        if (this.singleRefreshes.get(adapter) === job) this.singleRefreshes.delete(adapter);
      });
    this.singleRefreshes.set(adapter, job);
    return job;
  }

  /** Immediately marks an executor as `needs-login` on live 401/auth_required and schedules a fresh probe. */
  markNeedsLoginAndRefresh(id: ExecutorId, message?: string | null): void {
    const adapter = this.adapters.get(id);
    const prev = this.infos.get(id);
    if (this.closed || !adapter || !prev) return;
    const scope = this.cacheScope(id);
    if (prev.readiness.status === "needs-login") {
      // Parallel turns can all fail with the same expired default credential.
      const pending = this.loginQueue.get(adapter);
      const probe = this.probes.get(adapter);
      if (pending?.observed === prev && pending.scope === scope) return;
      if (probe && !probe.background && probe.scope === scope) return;
    }
    this.cancelProbe(id);
    let observed = prev;
    if (prev.readiness.status !== "needs-login") {
      const nextReadiness: Readiness = {
        ...prev.readiness,
        status: "needs-login",
        models: [],
        message: message || `${prev.name} login has expired; please sign in again.`,
      };
      delete nextReadiness.catalogExpiresAt;
      delete nextReadiness.probeFailure;
      delete nextReadiness.modelRevision;
      delete nextReadiness.catalogFallback;
      observed = {
        ...prev,
        readiness: nextReadiness,
        ...(prev.auth ? { auth: { ...prev.auth, state: "unauthenticated", accounts: [], activeAccountId: null } } : {}),
      };
      this.infos.set(id, observed);
      this.publish();
    }
    this.abortPrewarm(id);
    this.evictEffortOptions(id);
    void this.cache.flush();
    this.loginQueue.set(adapter, { observed, scope });
    this.drainRecoveries();
  }

  /** A probe already in flight may have opened the previous binary. */
  async refreshAfterCurrent(executor?: ExecutorId): Promise<void> {
    if (!executor) return this.refresh();
    const current = this.adapters.get(executor);
    if (!current) return;
    await (this.singleRefreshes.get(current) ?? this.probes.get(current)?.result);
    if (this.adapters.get(executor) === current) await this.refreshOne(executor, { recover: true });
  }

  close() {
    this.closed = true;
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    if (this.prewarmPublishTimer) {
      clearTimeout(this.prewarmPublishTimer);
      this.prewarmPublishTimer = null;
    }
    this.startGap?.release();
    for (const { controller } of this.probes.values()) controller.abort();
    this.probes.clear();
    this.clearCatalogRecoveries();
    this.loginQueue.clear();
    this.automaticAfter.clear();
    this.loginCheckAfter.clear();
    this.retries.clear();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.prewarmQueue.length = 0;
    for (const ctrl of this.prewarmControllers.values()) {
      ctrl.abort();
    }
    this.prewarmControllers.clear();
    this.effortOptions.clear();
    return this.cache.flush();
  }

  private abortPrewarm(id: string): void {
    const idx = this.prewarmQueue.indexOf(id);
    if (idx >= 0) this.prewarmQueue.splice(idx, 1);
    const ctrl = this.prewarmControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      this.prewarmControllers.delete(id);
    }
  }

  private schedulePrewarmPublish(): void {
    if (this.closed || this.prewarmPublishTimer) return;
    this.prewarmPublishTimer = setTimeout(() => {
      this.prewarmPublishTimer = null;
      if (!this.closed) this.publish();
    }, PREWARM_PUBLISH_DEBOUNCE_MS);
    this.prewarmPublishTimer.unref?.();
  }

  private applyModelEffortUpdates(
    id: string,
    updates: Record<string, ModelEffortOptions>,
    persistNow: boolean,
  ): boolean {
    if (this.closed) return false;
    const info = this.infos.get(id);
    if (!info || info.readiness.models.length === 0) return false;
    let changed = false;
    let nextModels = info.readiness.models.map((m) => {
      const upd = updates[m.id];
      if (!upd) return m;
      const nextKnown = upd.efforts.length === 0 ? true : undefined;
      const nextFast =
        m.supportsFast === true || upd.supportsFast === true ? true : (upd.supportsFast ?? m.supportsFast);
      if (
        JSON.stringify(m.efforts) === JSON.stringify(upd.efforts) &&
        m.defaultEffort === upd.defaultEffort &&
        m.supportsFast === nextFast &&
        (nextKnown ? m.effortsKnown === true : true)
      ) {
        return m;
      }
      changed = true;
      return {
        ...m,
        efforts: upd.efforts,
        defaultEffort: upd.defaultEffort,
        ...(nextFast !== undefined ? { supportsFast: nextFast } : {}),
        ...(nextKnown ? { effortsKnown: true } : {}),
      };
    });
    const learnedFastTier = !info.capabilities.fastTier && nextModels.some((m) => m.supportsFast === true);
    if (learnedFastTier) {
      changed = true;
      nextModels = nextModels.map((m) => (m.supportsFast === undefined ? { ...m, supportsFast: false } : m));
    }
    if (!changed) return false;
    const updated = {
      ...info,
      ...(learnedFastTier ? { capabilities: { ...info.capabilities, fastTier: true } } : {}),
      readiness: {
        ...info.readiness,
        models: nextModels,
        modelRevision: modelRevision(nextModels),
      },
    };
    this.infos.set(id, updated);
    this.cache.enrich(updated);
    this.schedulePrewarmPublish();
    if (persistNow) void this.cache.flush();
    return true;
  }

  private schedulePrewarm(id: string): void {
    if (this.closed || this.hasInteractiveWork()) return;
    const adapter = this.adapters.get(id);
    const info = this.infos.get(id);
    if (!adapter?.prewarmModelEfforts || !info) return;
    if (info.readiness.status !== "ready" && info.readiness.status !== "partial") return;
    if (info.readiness.catalogFallback || info.readiness.probeFailure || !info.capabilities.modelEffortOptions) return;
    const hasUnknown = info.readiness.models.some((m) => !modelHasKnownEfforts(m));
    if (!hasUnknown) return;
    if (this.prewarmControllers.has(id) || this.prewarmQueue.includes(id)) return;
    this.prewarmQueue.push(id);
    this.drainBackgroundWork();
  }

  // Never hold startup recovery or the refresh response open for retries. A foreground
  // refresh supersedes queued work. Serialize retries and effort prewarms behind the sweep.
  private drainBackgroundWork(): void {
    if (this.closed || this.refreshing || this.retrying || this.retryTimer || this.activePrewarms) return;
    if (this.retries.size) {
      const first = this.retries.keys().next().value;
      if (!first) return;
      this.retryTimer = setTimeout(
        () => {
          this.retryTimer = null;
          if (this.closed || this.refreshing) return;
          if (this.hasInteractiveWork() || this.singleRefreshes.size) return this.drainBackgroundWork();
          const next = this.retries.entries().next();
          if (next.done) return this.drainBackgroundWork();
          const [adapter, failed] = next.value;
          this.retries.delete(adapter);
          if (this.infos.get(adapter.id) !== failed) return this.drainBackgroundWork();
          this.retrying = true;
          void withDiscoveryPriority(() => this.refreshOne(adapter.id))
            .catch((error: unknown) => console.error("[executors] recovery failed:", error))
            .finally(() => {
              this.retrying = false;
              this.drainBackgroundWork();
            });
        },
        spread(this.seed, first.id, 2 * MINUTE, 5 * MINUTE),
      );
      this.retryTimer.unref();
      return;
    }
    if (this.hasInteractiveWork()) {
      this.prewarmQueue.length = 0;
      return;
    }
    while (this.activePrewarms < MAX_PREWARM_CONCURRENCY && this.prewarmQueue.length > 0 && !this.closed) {
      const id = this.prewarmQueue.shift();
      if (!id || this.prewarmControllers.has(id)) continue;
      const adapter = this.adapters.get(id);
      const info = this.infos.get(id);
      if (!adapter?.prewarmModelEfforts || !info) continue;
      if (info.readiness.status !== "ready" && info.readiness.status !== "partial") continue;
      if (!info.capabilities.modelEffortOptions) continue;
      // Long catalogs are resolved on selection under pressure. Otherwise warm a small
      // prefix (default first) so opening an Agent never starts hundreds of model switches.
      if (info.readiness.models.length > PREWARM_MODEL_LIMIT && probeCapacity() < DEFAULT_PROBE_CONCURRENCY) continue;
      const unknownModels = info.readiness.models
        .filter((m) => !modelHasKnownEfforts(m))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .slice(0, PREWARM_MODEL_LIMIT)
        .map((m) => m.id);
      if (unknownModels.length === 0) continue;

      const snapshotIdentity = executorIdentityKey(info);
      const ctrl = new AbortController();
      this.prewarmControllers.set(id, ctrl);
      this.activePrewarms++;
      const { env, extraArgs, binaryOverride } = this.resolveAdapterProbe(id);
      let updatedAny = false;
      void adapter
        .prewarmModelEfforts({
          models: unknownModels,
          ...(env !== undefined ? { env } : {}),
          ...(extraArgs !== undefined ? { extraArgs } : {}),
          ...(binaryOverride !== undefined ? { binaryOverride } : {}),
          signal: ctrl.signal,
          onBatch: (updates) => {
            if (this.closed || ctrl.signal.aborted) return;
            if (executorIdentityKey(this.infos.get(id)) !== snapshotIdentity) {
              ctrl.abort();
              return;
            }
            if (this.applyModelEffortUpdates(id, updates, false)) {
              updatedAny = true;
            }
          },
        })
        .catch(() => {})
        .finally(() => {
          if (this.prewarmControllers.get(id) === ctrl) {
            this.prewarmControllers.delete(id);
          }
          this.activePrewarms--;
          if (updatedAny && !this.closed) {
            if (this.prewarmPublishTimer) {
              clearTimeout(this.prewarmPublishTimer);
              this.prewarmPublishTimer = null;
            }
            this.publish();
            void this.cache.flush();
          }
          this.drainBackgroundWork();
        });
    }
  }

  private restoreAdapter(adapter: AgentAdapter): void {
    const now = this.now();
    const entry = this.cache.restore(adapter.id, this.cacheScope(adapter.id), now);
    let info = buildInfo(adapter, probingReadiness(), this.resolveManifest);
    if (entry && !entry.hidden) {
      const { status, models } = entry.readiness;
      const age = now - entry.probedAt;
      const limit = status === "not-installed" ? this.notInstalledCacheTtlMs : this.cacheTtlMs;
      const base = status === "needs-login" || !models.length ? 6 * HOUR : 12 * HOUR;
      const ttl = models.length
        ? this.catalogLifetime(adapter.id, status)
        : (limit ?? spread(this.seed, adapter.id, base, base * 2));
      // Pre-upgrade records lack a session id. Never apply an old negative result
      // or its backoff to a login with fresh Keychain, XPC and network access.
      const changedLogin =
        this.cache.loginSessionId !== undefined && entry.loginSessionId !== this.cache.loginSessionId;
      const reusable =
        !changedLogin ||
        status === "not-installed" ||
        (status === "ready" && models.length > 0 && entry.readiness.auth?.state !== "unauthenticated");
      const attempt = changedLogin ? undefined : entry.attempt;
      const cooldown = Math.min(limit ?? Infinity, spread(this.seed, adapter.id, 30 * MINUTE, HOUR));
      if (attempt && attempt.at <= now && now - attempt.at < cooldown && binaryMatches(entry)) {
        // Do not report a pending check when no background work is scheduled.
        info.readiness = {
          ...info.readiness,
          status: attempt.probeFailure === "timeout" && age > AUTH_TTL_MS ? "error" : attempt.status,
          message: null,
          binary: entry.readiness.binary,
          version: entry.readiness.version,
          models,
          modelRevision: modelRevision(models),
          ...(attempt.probeFailure ? { probeFailure: attempt.probeFailure } : {}),
          ...(models.length ? { catalogFallback: { reason: attempt.reason, verifiedAt: entry.probedAt } } : {}),
        };
      } else if (reusable && !entry.recheck && age < ttl && binaryMatches(entry)) {
        const readiness = { ...entry.readiness, modelRevision: modelRevision(models) };
        if (models.length) readiness.catalogExpiresAt = entry.probedAt + ttl;
        // Catalog reuse must not extend the lifetime of account details.
        if (changedLogin || age > AUTH_TTL_MS) delete readiness.auth;
        info = { ...buildInfo(adapter, readiness, this.resolveManifest), capabilities: entry.capabilities };
        this.hydrated = true;
      } else if (models.length && (status === "ready" || status === "partial")) {
        // Restore only the catalog, never stale authentication or launch capabilities.
        info.readiness.models = models;
        info.readiness.modelRevision = modelRevision(models);
        info.readiness.catalogFallback = { reason: "rechecking", verifiedAt: entry.probedAt };
      } else {
        this.cache.forget(adapter.id);
      }
    }
    this.infos.set(adapter.id, info);
  }

  private publish() {
    if (this.closed) return;
    // Persist compact events once for all transports. A single Pi catalog can contain
    // hundreds of models, most of which do not change during other Agents' probes.
    const executors = this.list().map((info) => projectCompactExecutor(info));
    this.repo.write(() => this.repo.executorsChanged({ type: "executors.updated", executors }));
  }

  // Only pace native startup work during an interactive turn.
  private paceNextStart(id: string) {
    const wait = spread(this.seed, id, 2_250, 4_500);
    let resolve!: () => void;
    const done = new Promise<void>((finish) => {
      resolve = finish;
    });
    const release = () => {
      clearTimeout(timer);
      this.startGap = null;
      resolve();
    };
    const timer = setTimeout(release, wait);
    this.startGap = { done, release };
  }

  /** Inventory and full scans share the Host's native probe budget. A targeted
   * refresh can still jump the queue and replace a queued observation. */
  private async runProbeQueue(
    queue: AgentAdapter[],
    observed: ReadonlyMap<string, ExecutorInfo>,
    check: (adapter: AgentAdapter) => Promise<void>,
    startupPaths?: ReadonlyMap<AgentAdapter, string | null>,
  ) {
    const worker = async () => {
      while (!this.closed) {
        const adapter = queue[0];
        if (!adapter) return;
        if (this.infos.get(adapter.id) !== observed.get(adapter.id)) {
          queue.shift();
          continue;
        }
        if (startupPaths && this.startGap) {
          await this.startGap.done;
          continue;
        }
        const busy = this.hasInteractiveWork();
        if (this.probes.size >= (busy ? 1 : probeCapacity()) && !this.probes.has(adapter)) {
          await Promise.race([...this.probes.values()].map(({ result }) => result));
          continue;
        }
        queue.shift();
        // Confirmed misses still go through the adapter, but don't launch a CLI.
        const next = queue[0];
        if (startupPaths && busy && !this.forcePublish && next && startupPaths.get(next) !== null)
          this.paceNextStart(adapter.id);
        await withDiscoveryPriority(() => check(adapter));
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PROBE_CONCURRENCY, queue.length) }, worker));
  }

  private async probeAll(startup: boolean) {
    let dirty = false;
    let publishedInPass = false;
    let firstStatus = true;
    let publishAt = 0;
    const flushIncremental = () => {
      this.publishTimer = null;
      if (this.closed || !dirty) return;
      dirty = false;
      publishedInPass = true;
      try {
        this.publish();
      } catch (error) {
        console.error("[executors] incremental publish failed:", error);
      }
    };
    const schedulePublish = (statusChanged: boolean) => {
      if (this.closed) return;
      // Reveal the first actionable change on the next tick, even if a catalog
      // update already scheduled a slower write. Coalesce simultaneous results.
      let delayMs = this.publishDebounceMs;
      if (statusChanged && firstStatus) {
        firstStatus = false;
        delayMs = 0;
      } else if (!statusChanged && this.hydrated && !this.hasProbing()) {
        delayMs = Math.max(delayMs, 1_500);
      }
      const due = this.now() + delayMs;
      if (this.publishTimer && publishAt <= due) return;
      if (this.publishTimer) clearTimeout(this.publishTimer);
      publishAt = due;
      this.publishTimer = setTimeout(flushIncremental, delayMs);
      this.publishTimer.unref?.();
    };

    // A startup pass is a one-shot reconciliation. No periodic or post-start fleet scan.
    const atStart = new Map(this.infos);
    const checked = new Set<string>();
    const skipped: AgentAdapter[] = [];
    const check = async (adapter: AgentAdapter) => {
      checked.add(adapter.id);
      const background = startup && !this.forcePublish;
      const changed = await this.probeOnce(adapter, background);
      const result = this.infos.get(adapter.id);
      if (changed && result) {
        dirty = true;
        const before = atStart.get(adapter.id)?.readiness.status;
        const status = result.readiness.status;
        const initialMiss = before === "probing" && (status === "not-installed" || status === "unsupported");
        schedulePublish(status !== before && !initialMiss);
        // A full refresh joining startup still needs the deferred catalog. Skip it
        // if a targeted selection has already replaced this observation.
        if (background && adapter.probeBackground && executorCatalogNeedsRefresh(result, this.now())) {
          atStart.set(adapter.id, result);
          skipped.push(adapter);
        }
      }
      if (
        startup &&
        !this.forcePublish &&
        !adapter.probeBackground &&
        !this.recoveryTimers.has(adapter) &&
        !this.catalogQueue.has(adapter) &&
        !this.loginQueue.has(adapter) &&
        !this.singleRefreshes.has(adapter) &&
        result?.readiness.probeFailure &&
        !result.readiness.models.length
      ) {
        this.retries.set(adapter, result);
      }
    };

    // Start installed, uncatalogued Agents while the remaining PATH lookups
    // run. Busy Hosts keep the paced queue and its installation ordering.
    const early: Promise<void>[] = [];
    const onInstalled = (adapter: AgentAdapter) => {
      const info = atStart.get(adapter.id);
      if (
        info?.readiness.status !== "probing" ||
        info.readiness.models.length ||
        this.infos.get(adapter.id) !== info ||
        this.hasInteractiveWork() ||
        this.probes.size >= probeCapacity()
      )
        return;
      const task = withDiscoveryPriority(() => check(adapter));
      // Observe rejections until the inventory finishes and joins these tasks.
      void task.catch(() => {});
      early.push(task);
    };
    const paths =
      startup && this.locateBinary ? await this.installations(onInstalled) : new Map<AgentAdapter, string | null>();
    const queue = [...this.adapters.values()]
      .filter((adapter) => {
        const info = this.infos.get(adapter.id);
        if (!info || checked.has(adapter.id)) return false;
        if (!startup || info.readiness.status === "probing" || this.installationChanged(info, paths.get(adapter)))
          return true;
        skipped.push(adapter);
        return false;
      })
      .sort((a, b) => {
        const rank = (adapter: AgentAdapter) => {
          const readiness = this.infos.get(adapter.id)?.readiness;
          if (paths.get(adapter)) return readiness?.models.length ? 1 : 0;
          if (paths.has(adapter)) return 3;
          if (readiness?.status === "not-installed" || readiness?.status === "needs-login") return 2;
          return readiness?.models.length ? 1 : 0;
        };
        return rank(a) - rank(b);
      });
    await Promise.all([...early, this.runProbeQueue(queue, atStart, check, startup ? paths : undefined)]);
    // A manual full refresh joining the startup pass must include skipped adapters.
    if (this.forcePublish && skipped.length) {
      await this.runProbeQueue(skipped, atStart, check);
    }

    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    if (!this.closed) {
      if (checked.size) await this.cache.flush();
      if (dirty || (!publishedInPass && this.forcePublish)) {
        this.publish();
      }
      for (const id of checked) {
        this.schedulePrewarm(id);
      }
    }
  }

  /** The catalog has its own lifetime. Runtime readiness and account changes remain authoritative. */
  private reconcileExecutorInfo(prev: ExecutorInfo, next: ExecutorInfo, scope: string | undefined): ExecutorInfo {
    const id = next.id;
    const cached = this.cache.get(id);
    const { status, models: nextModels, probeFailure } = next.readiness;
    const signedOut = status === "needs-login" || next.auth?.state === "unauthenticated";
    // Factory sign-in and an independently configured local gateway are separate. Never
    // recover a signed-out account's cached catalog here, or change its admission status.
    if (id === "factory-droid" && status === "needs-login" && nextModels.length) {
      return {
        ...next,
        readiness: {
          ...next.readiness,
          models: nextModels.filter((m) => m.provider === "magpie" && m.id.startsWith("custom:magpie/")),
        },
      };
    }
    if (
      signedOut ||
      status === "not-installed" ||
      status === "unsupported" ||
      (!next.capabilities.modelCatalog && !nextModels.length)
    ) {
      return { ...next, readiness: { ...next.readiness, models: [] } };
    }
    if (!cached || cached.scope !== scope || !cached.readiness.models.length) return next;
    const old = cached.readiness;
    const prevModels = old.models;
    const nextAuthIndeterminate = !next.auth || next.auth.state === "unknown";
    if (!nextAuthIndeterminate && (old.auth?.activeAccountId ?? null) !== (next.auth?.activeAccountId ?? null))
      return next;
    if (next.readiness.binary && old.binary && old.binary !== next.readiness.binary) return next;
    if (cached.hidden && old.binary && !next.readiness.binary) return next;
    const sameInstallation = old.binary === next.readiness.binary && old.version === next.readiness.version;
    const recent = this.now() - cached.probedAt <= Math.min(this.cacheTtlMs ?? Infinity, AUTH_TTL_MS);
    const reconciled =
      sameInstallation && nextAuthIndeterminate && prev.auth?.state === "authenticated" && recent
        ? { ...next, auth: prev.auth }
        : next;

    const fallback = (reason: "failed" | "empty" | "reduced", reduction?: string): ExecutorInfo => {
      const timeout =
        probeFailure === "timeout" && (prev.readiness.status === "ready" || prev.readiness.status === "partial");
      const status = timeout && recent ? "partial" : next.readiness.status;
      this.cache.retain(
        id,
        {
          at: this.now(),
          reason,
          probeFailure,
          status: status === "ready" || status === "partial" ? status : "error",
        },
        reduction,
      );
      return {
        ...reconciled,
        readiness: {
          ...reconciled.readiness,
          status,
          models: prevModels,
          catalogFallback: { reason, verifiedAt: cached.probedAt },
        },
      };
    };
    if (probeFailure || status === "error") return fallback("failed");
    if (!nextModels.length) return fallback("empty");
    // A successful catalog from an upgraded CLI owns its new options and capabilities.
    const updated = sameInstallation ? carryKnownEfforts(prevModels, nextModels) : nextModels;

    const withFastTier = (models: ModelOption[]): ExecutorInfo => {
      const fastTier = reconciled.capabilities.fastTier || models.some((m) => m.supportsFast === true);
      return {
        ...reconciled,
        ...(fastTier && !reconciled.capabilities.fastTier
          ? { capabilities: { ...reconciled.capabilities, fastTier: true } }
          : {}),
        readiness: { ...reconciled.readiness, models },
      };
    };

    // Full or larger list replaces prior catalog immediately while preserving already-learned per-model efforts.
    if (nextModels.length >= prevModels.length) {
      return withFastTier(updated);
    }

    // Shorter list: require two consecutive identical probes before shrinking, merging in the meantime.
    const shortKey = createHash("sha256")
      .update(JSON.stringify([next.readiness.version, nextModels.map((m) => m.id).sort()]))
      .digest("hex");
    if (cached.reduction === shortKey) return withFastTier(updated);
    const nextById = new Map(updated.map((m) => [m.id, m]));
    const nextHasDefault = nextModels.some((m) => m.isDefault);
    const merged = prevModels.map((m) => {
      const fresh = nextById.get(m.id);
      if (fresh) {
        nextById.delete(m.id);
        return fresh;
      }
      return nextHasDefault && m.isDefault ? { ...m, isDefault: false } : m;
    });
    for (const extra of nextById.values()) merged.push(extra);

    const pending = fallback("reduced", shortKey);
    return { ...pending, readiness: { ...pending.readiness, models: merged } };
  }
}
