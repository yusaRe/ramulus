// Sole Host authority for Ramulus Browser V1: durable BrowserSession lifecycle,
// dual-backend routing (Desktop Live Bridge -> Headless CDP Fallback), single-writer leases
// with instant human preemption, Agent safety fence (origin policy + password auto-handoff + rate limit),
// structured DOM/AX snapshots with incremental diffs, console/network logs, and workspace dev-server discovery.
import { createHash, randomBytes } from "node:crypto";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  agentCursorLabel,
  BROWSER_DEESCALATE_IDLE_MS,
  type BrowserActInput,
  type BrowserActResult,
  type BrowserAppearanceOverride,
  type BrowserBackendKind,
  type BrowserBatchResult,
  type BrowserBatchStep,
  type BrowserBatchStepResult,
  type BrowserConsoleEntry,
  BrowserCursorEvent,
  type BrowserCustomViewport,
  type BrowserDiscoveredServer,
  type BrowserEvalResult,
  type BrowserHandoffKind,
  type BrowserHandoffState,
  type BrowserHarResult,
  type BrowserInputLease,
  BrowserMotionEscalator,
  type BrowserNetworkEntry,
  type BrowserProfileInfo,
  BrowserRawInputAction,
  BrowserRoutes,
  type BrowserSession,
  type BrowserSnapshotNode,
  type BrowserSnapshotResult,
  type BrowserStatus,
  type BrowserStreamTicket,
  type BrowserViewportPreset,
  type BrowserWaitInput,
  type BrowserWaitResult,
  type CompanionTokenPrincipal,
  type DeviceGrant,
  encodeBrowserFrame,
  encodeBrowserVideoFrame,
  isCompanionPrincipalReadOnly,
  probeImageDimensionsFromBytes,
  type RuntimeSessionLifecycle,
  type RuntimeSessionOwnerKind,
  resolveCompanionWorkspaceAccess,
} from "@ramulus/core";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  type AgentPrincipal,
  isAgentDomainFenced,
  isAgentWorkspaceVisibleInScope,
} from "../application/agents/access.ts";
import type { CommandStore } from "../application/ports.ts";
import { newId } from "../util/ids.ts";
import { DevServerDiscovery } from "./dev-servers.ts";
import {
  type BrowserDriver,
  type BrowserDriverNavResult,
  type BrowserDriverViewportSpec,
  type BrowserScreencastFrame,
  DesktopBrowserBridgeDriver,
  HeadlessCdpDriver,
  type HeadlessProcessLauncher,
  isSameLocalHostname,
} from "./driver.ts";
import { browserLiveFrames } from "./live-frames.ts";
import { buildBrowserSettleScript } from "./snapshot-script.ts";
import { BrowserVideo, browserVideoRoute } from "./video.ts";

export class BrowserError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;
  readonly code: string;
  readonly detail: Record<string, unknown> | undefined;
  readonly nextAction: Record<string, unknown> | string | undefined;

  constructor(
    status: BrowserError["status"],
    code: string,
    message: string,
    detail?: Record<string, unknown>,
    nextAction?: Record<string, unknown> | string,
  ) {
    super(message);
    this.name = "BrowserError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.nextAction = nextAction;
  }
}

export interface BrowserActor {
  kind: "local-operator" | "browser" | "device" | "agent" | "companion_turn";
  actorId: string;
  deviceGrant?: DeviceGrant | null;
  agentPrincipal?: AgentPrincipal | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
}

function isAutonomousBrowserActor(actor: BrowserActor): boolean {
  return actor.kind === "agent" || actor.kind === "companion_turn";
}

function autonomousBrowserActorId(actor: BrowserActor): string | null {
  if (actor.kind === "agent") return actor.agentPrincipal?.agentId ?? null;
  if (actor.kind === "companion_turn")
    return actor.companionPrincipal ? `companion:${actor.companionPrincipal.companionId}` : null;
  return null;
}

export interface BrowserCoordinatorOptions {
  watchDevice?: (grant: DeviceGrant, stop: () => void) => () => void;
  repo: CommandStore;
  dataDir: string;
  desktopDataDir?: string | null;
  desktopBridge?: BrowserDriver | null;
  headlessDriver?: BrowserDriver | null;
  excludeServerPorts?: () => ReadonlySet<number>;
  isAgentWorkspaceVisible?: (principal: AgentPrincipal, workspaceId: string) => boolean;
  now?: () => number;
}

const DEFAULT_LEASE_TTL_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const MAX_STREAM_TICKETS = 256;
const NAV_PATCH_ACTIVITY_DEBOUNCE_MS = 10_000;
const DEFAULT_BROWSER_IDLE_HIBERNATE_MS = 5 * 60_000;
const DEFAULT_BROWSER_TASK_IDLE_CLOSE_MS = 10 * 60_000;
const DEFAULT_BROWSER_UNOWNED_TASK_IDLE_CLOSE_MS = 5 * 60_000;
const DEFAULT_MAX_PROFILE_CACHE_BYTES = 256 * 1024 * 1024;
const DISPOSABLE_PROFILE_CACHE_DIRS = [
  join("Default", "Cache"),
  join("Default", "Code Cache"),
  join("Default", "GPUCache"),
  join("Default", "DawnGraphiteCache"),
  join("Default", "DawnWebGPUCache"),
  "ShaderCache",
  "GrShaderCache",
  "GraphiteDawnCache",
] as const;

function hasLiveChromiumSingletonLock(profileDir: string): boolean {
  if (process.platform === "win32") return false;
  const lockPath = join(profileDir, "SingletonLock");
  try {
    const target = readlinkSync(lockPath);
    const dash = target.lastIndexOf("-");
    if (dash <= 0) return false;
    const lockHost = target.slice(0, dash);
    const pid = Number.parseInt(target.slice(dash + 1), 10);
    if (!Number.isInteger(pid) || pid <= 0 || !isSameLocalHostname(lockHost, hostname())) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException | null)?.code !== "ESRCH";
    }
  } catch {
    return false;
  }
}

async function dirSizeBytesAsync(dirPath: string): Promise<number> {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytesAsync(full);
    } else if (entry.isFile()) {
      try {
        total += (await stat(full)).size;
      } catch {
        // Ignore concurrently removed cache entry.
      }
    }
  }
  return total;
}

function isBackendUnavailableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    msg.includes("Headless browser exited early") ||
    msg.includes("Timed out waiting for headless browser") ||
    msg.includes("Failed to connect CDP WebSocket") ||
    msg.includes("CDP connection closed") ||
    msg.includes("Desktop browser bridge is unavailable") ||
    msg.includes("No Chromium/Chrome/Edge executable found") ||
    msg.includes("Browser driver is shutting down") ||
    msg.includes("Browser driver shut down during launch") ||
    msg.includes("macOS session launcher")
  );
}

function isDetachedSessionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    msg.includes("is not attached") ||
    msg.includes("is not active") ||
    msg.includes("Target closed") ||
    msg.includes("Session closed") ||
    msg.includes("No target with given id") ||
    msg.includes("Desktop browser bridge is unavailable") ||
    msg.includes("CDP connection closed") ||
    (msg.includes("Browser session ") && msg.includes(" not found"))
  );
}

interface ActiveBrowserLease {
  lease: BrowserInputLease;
  timer: NodeJS.Timeout;
  cursorLabel?: { name: BrowserSession["name"]; title: BrowserSession["customTitle"]; label: string };
}

export function sanitizeBrowserUrl(raw: string | undefined | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "about:blank") return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BrowserError(400, "invalid_url", `Invalid browser URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserError(
      400,
      "invalid_url",
      `Unsupported browser URL scheme "${parsed.protocol}" (only http/https allowed)`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new BrowserError(400, "invalid_url", "Browser URLs with embedded credentials are not permitted");
  }
  return parsed.href;
}

export class BrowserCoordinator {
  private readonly watchDevice: BrowserCoordinatorOptions["watchDevice"];
  private readonly cursorListeners = new Set<(event: BrowserCursorEvent, workspaceId: string | null) => void>();

  subscribeCursor(listener: (event: BrowserCursorEvent, workspaceId: string | null) => void): () => void {
    this.cursorListeners.add(listener);
    return () => this.cursorListeners.delete(listener);
  }

  private publishCursor(
    session: BrowserSession,
    actor: BrowserActor,
    op: BrowserActInput["op"] | BrowserRawInputAction["kind"],
    position?: { nx: number; ny: number },
  ): void {
    if (!position || !this.cursorListeners.size || !isAutonomousBrowserActor(actor)) return;
    const active = this.leases.get(session.id);
    if (!active) return;
    const { lease } = active;
    if (lease.holderKind !== "agent" || lease.holderId !== actor.actorId || lease.expiresAt <= this.now()) return;
    if (
      !active.cursorLabel ||
      active.cursorLabel.name !== session.name ||
      active.cursorLabel.title !== session.customTitle
    ) {
      const actorId = autonomousBrowserActorId(actor) ?? actor.actorId;
      active.cursorLabel = {
        name: session.name,
        title: session.customTitle,
        label: agentCursorLabel(session, actorId, this.repo.agent?.(actorId)),
      };
    }
    const action = ["click", "dblclick", "check", "uncheck", "select", "pointer_down"].includes(op)
      ? "click"
      : ["type", "press", "fill"].includes(op)
        ? "type"
        : ["scroll", "scroll_into_view", "wheel"].includes(op)
          ? "scroll"
          : "move";
    const parsed = BrowserCursorEvent.safeParse({
      type: "browser.cursor",
      sessionId: session.id,
      leaseId: lease.id,
      label: active.cursorLabel.label,
      action,
      nx: position.nx,
      ny: position.ny,
    });
    if (parsed.success) {
      for (const listener of this.cursorListeners) listener(parsed.data, session.workspaceId);
    }
  }

  readonly repo: CommandStore;
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly desktopBridge: BrowserDriver;
  private readonly headlessDriver: BrowserDriver;
  private readonly devServers: DevServerDiscovery;
  private readonly isAgentWorkspaceVisibleFn: ((principal: AgentPrincipal, workspaceId: string) => boolean) | undefined;

  private readonly leases = new Map<string, ActiveBrowserLease>();
  private readonly activeBackends = new Map<string, BrowserDriver>();
  private readonly snapshotRevisions = new Map<string, { revision: number; nodes: BrowserSnapshotNode[] }>();
  private readonly agentActionTimestamps = new Map<string, number[]>();
  private readonly streamTickets = new Map<
    string,
    { sessionId: string; actor: BrowserActor; expiresAt: number; direct: boolean }
  >();
  private readonly streamWss = new WebSocketServer({ noServer: true });
  private readonly activeStreamSockets = new Set<WebSocket>();
  private readonly streamCleanupsBySession = new Map<string, Set<() => void>>();
  private readonly lastActivityBySession = new Map<string, number>();
  private readonly closingSessions = new Set<string>();
  private lastDesktopReady = false;
  private lastHeadlessReady = false;

  constructor(options: BrowserCoordinatorOptions) {
    this.watchDevice = options.watchDevice;
    this.repo = options.repo;
    this.dataDir = options.dataDir;
    this.now = options.now ?? Date.now;
    this.desktopBridge =
      options.desktopBridge ??
      new DesktopBrowserBridgeDriver({
        dataDir: options.dataDir,
        ...(options.desktopDataDir !== undefined ? { desktopDataDir: options.desktopDataDir } : {}),
      });
    this.headlessDriver = options.headlessDriver ?? new HeadlessCdpDriver({ dataDir: options.dataDir });
    this.devServers = new DevServerDiscovery({
      ...(options.excludeServerPorts ? { excludePorts: options.excludeServerPorts } : {}),
    });
    this.isAgentWorkspaceVisibleFn = options.isAgentWorkspaceVisible;
    if (this.headlessDriver instanceof HeadlessCdpDriver) {
      this.lastHeadlessReady = this.headlessDriver.executablePath() !== null;
    }
  }

  /** Installs or clears the macOS login-session process launcher for headless Chromium children. */
  setSessionLauncher(launcher: HeadlessProcessLauncher | undefined): void {
    if (this.headlessDriver instanceof HeadlessCdpDriver) {
      this.headlessDriver.setSessionLauncher(launcher);
    }
  }

  /** Fast O(1) cached readiness hint for L0 RamulusEnvContext & HostCapacitySnapshot. */
  cachedReadiness(): {
    ready: boolean;
    backend: BrowserBackendKind;
    desktopBridge: boolean;
    headless: boolean;
  } {
    if (this.lastDesktopReady) {
      return {
        ready: true,
        backend: "desktop_bridge",
        desktopBridge: true,
        headless: this.lastHeadlessReady,
      };
    }
    if (this.lastHeadlessReady) {
      return {
        ready: true,
        backend: "headless_cdp",
        desktopBridge: false,
        headless: true,
      };
    }
    return { ready: false, backend: "unavailable", desktopBridge: false, headless: false };
  }

  async status(signal?: AbortSignal): Promise<BrowserStatus> {
    const headlessExecutable =
      this.headlessDriver instanceof HeadlessCdpDriver ? this.headlessDriver.executablePath(true) : null;
    const [desktopConnected, headlessAvailable] = await Promise.all([
      this.desktopBridge.isAvailable(signal).catch(() => false),
      this.headlessDriver instanceof HeadlessCdpDriver
        ? headlessExecutable !== null
        : this.headlessDriver.isAvailable(signal).catch(() => false),
    ]);
    this.lastDesktopReady = desktopConnected;
    this.lastHeadlessReady = headlessAvailable;
    const backend: BrowserBackendKind = desktopConnected
      ? "desktop_bridge"
      : headlessAvailable
        ? "headless_cdp"
        : "unavailable";
    const activeSessions = this.repo.browserSessions().length;
    return {
      ready: backend !== "unavailable",
      backend,
      desktopBridgeConnected: desktopConnected,
      headlessAvailable,
      headlessExecutable,
      activeSessions,
      message:
        backend === "unavailable"
          ? "Open Ramulus Desktop or install Chrome/Chromium/Edge for headless Browser automation."
          : null,
    };
  }

  /** Reconciles persisted browser sessions on Host startup: clears stale leases/task zombies, marks rest hibernated. */
  recover(options: { activeAgentIds?: ReadonlySet<string> } = {}): { recovered: number; pruned: number } {
    const now = this.now();
    const activeAgents = options.activeAgentIds ?? new Set<string>();
    const sessions = this.repo.browserSessions();
    let recovered = 0;
    let pruned = 0;
    for (const session of sessions) {
      if (session.lifecycle === "task" && (!session.agentId || !activeAgents.has(session.agentId))) {
        this.repo.write(() => this.repo.deleteBrowserSession(session.id));
        pruned += 1;
        continue;
      }
      // Blank user start pages don't need to linger across Host restarts.
      if (!session.url && session.ownerKind === "user") {
        this.repo.write(() => this.repo.deleteBrowserSession(session.id));
        pruned += 1;
        continue;
      }
      const nextHandoff =
        session.handoff &&
        (session.handoff.status === "waiting" || session.handoff.status === "human_taking_over") &&
        (!session.agentId || !activeAgents.has(session.agentId))
          ? {
              ...session.handoff,
              status: "cancelled" as const,
              resolvedAt: now,
              resolutionNote: "Host restarted while browser handoff was pending",
            }
          : session.handoff;
      this.repo.write(() =>
        this.repo.saveBrowserSession({
          ...session,
          state: session.url ? "hibernated" : "idle",
          loading: false,
          audible: false,
          controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
          handoff: nextHandoff,
          updatedAt: now,
        }),
      );
      recovered += 1;
    }
    // Reconcile Desktop Bridge offscreen windows: after Host restart all surviving sessions are
    // hibernated/idle, so zero offscreen windows should linger from a prior Host instance.
    if (this.desktopBridge.reconcileOffscreen) {
      void this.desktopBridge.reconcileOffscreen([], AbortSignal.timeout(2_500)).catch(() => {});
    }
    return { recovered, pruned };
  }

  /** Periodically hibernates idle live drivers and closes orphaned task-lifecycle sessions. */
  async sweepIdleSessions(
    options: { activeAgentIds?: ReadonlySet<string>; hibernateAfterMs?: number; taskCloseAfterMs?: number } = {},
  ): Promise<{ hibernated: number; closed: number }> {
    const now = this.now();
    const activeAgents = options.activeAgentIds ?? new Set<string>();
    const hibernateAfterMs = options.hibernateAfterMs ?? DEFAULT_BROWSER_IDLE_HIBERNATE_MS;
    const taskCloseAfterMs = options.taskCloseAfterMs ?? DEFAULT_BROWSER_TASK_IDLE_CLOSE_MS;
    const systemActor: BrowserActor = { kind: "local-operator", actorId: "system" };
    let hibernated = 0;
    let closed = 0;
    for (const s of this.repo.browserSessions()) {
      if (this.closingSessions.has(s.id)) continue;
      if (this.leases.has(s.id)) continue;
      if ((this.streamCleanupsBySession.get(s.id)?.size ?? 0) > 0) continue;
      if (s.state === "handoff_waiting") continue;
      const lastActivity = Math.max(s.lastActivityAt, this.lastActivityBySession.get(s.id) ?? 0);
      const idleMs = now - lastActivity;
      if (s.lifecycle === "task" && (!s.agentId || !activeAgents.has(s.agentId))) {
        const threshold =
          !s.agentId || s.agentId.startsWith("companion:")
            ? Math.min(taskCloseAfterMs, DEFAULT_BROWSER_UNOWNED_TASK_IDLE_CLOSE_MS)
            : taskCloseAfterMs;
        if (idleMs >= threshold) {
          await this.closeSession(s.id, systemActor).catch(() => {});
          closed += 1;
          continue;
        }
      }
      const activeDriver = this.activeBackends.get(s.id);
      if (
        activeDriver &&
        idleMs >= hibernateAfterMs &&
        (activeDriver.kind === "headless_cdp" || s.ownerKind === "agent")
      ) {
        await this.releaseActiveDriver(s.id);
        this.applyNavPatch(s.id, {
          state: s.url ? "hibernated" : "idle",
          loading: false,
          audible: false,
        });
        hibernated += 1;
      }
    }
    return { hibernated, closed };
  }

  /**
   * Prunes oversized disposable Chromium cache folders (`Cache`, `Code Cache`, `GPUCache`, shader caches)
   * under `<dataDir>/browser-profiles/*` for profiles with NO active browser session or live Chrome lock.
   * Never touches cookies, logins, history, local storage, or IndexedDB.
   */
  async pruneInactiveProfileCaches(
    options: { maxProfileCacheBytes?: number } = {},
  ): Promise<{ prunedProfiles: string[]; bytesFreed: number }> {
    const maxBytes = Math.max(0, options.maxProfileCacheBytes ?? DEFAULT_MAX_PROFILE_CACHE_BYTES);
    const profilesRoot = join(this.dataDir, "browser-profiles");
    let entries: Dirent[];
    try {
      entries = await readdir(profilesRoot, { withFileTypes: true });
    } catch {
      return { prunedProfiles: [], bytesFreed: 0 };
    }
    const activeProfileIds = new Set<string>();
    for (const s of this.repo.browserSessions()) {
      if (this.activeBackends.has(s.id) || (s.state !== "hibernated" && s.state !== "idle")) {
        const safe = (s.profileId || "default").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32) || "default";
        activeProfileIds.add(safe);
      }
    }
    const prunedProfiles: string[] = [];
    let bytesFreed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (activeProfileIds.has(entry.name)) continue;
      const profileDir = join(profilesRoot, entry.name);
      if (hasLiveChromiumSingletonLock(profileDir)) continue;
      const cacheTargets: Array<{ dir: string; bytes: number }> = [];
      let profileCacheBytes = 0;
      for (const rel of DISPOSABLE_PROFILE_CACHE_DIRS) {
        const candidate = join(profileDir, rel);
        const bytes = await dirSizeBytesAsync(candidate);
        if (bytes > 0) {
          cacheTargets.push({ dir: candidate, bytes });
          profileCacheBytes += bytes;
        }
      }
      if (profileCacheBytes <= maxBytes) continue;
      for (const target of cacheTargets) {
        try {
          await rm(target.dir, { recursive: true, force: true });
          bytesFreed += target.bytes;
        } catch {
          // Ignore individual busy cache files.
        }
      }
      prunedProfiles.push(entry.name);
    }
    return { prunedProfiles, bytesFreed };
  }

  private async selectDriver(
    session: BrowserSession,
    signal?: AbortSignal,
    preferred?: BrowserBackendKind | "auto",
  ): Promise<BrowserDriver> {
    const effectivePreferred =
      preferred === "auto"
        ? undefined
        : (preferred ?? (session.backend === "headless_cdp" ? session.backend : undefined));
    if (effectivePreferred === "desktop_bridge") {
      if (await this.desktopBridge.isAvailable(signal).catch(() => false)) {
        this.lastDesktopReady = true;
        this.activeBackends.set(session.id, this.desktopBridge);
        return this.desktopBridge;
      }
      this.lastDesktopReady = false;
      throw new BrowserError(503, "desktop_bridge_unavailable", "Ramulus Desktop browser bridge is offline.");
    }
    if (effectivePreferred === "headless_cdp") {
      if (await this.headlessDriver.isAvailable(signal).catch(() => false)) {
        this.lastHeadlessReady = true;
        this.activeBackends.set(session.id, this.headlessDriver);
        return this.headlessDriver;
      }
      this.lastHeadlessReady = false;
      if (preferred === "headless_cdp") {
        throw new BrowserError(
          503,
          "headless_browser_unavailable",
          "No local Chrome/Chromium/Edge executable found for headless_cdp backend.",
        );
      }
    }
    const existing = this.activeBackends.get(session.id);
    let desktopProbed = false;
    if (existing) {
      if (existing === this.desktopBridge) desktopProbed = true;
      if (await existing.isAvailable(signal).catch(() => false)) {
        return existing;
      }
      if (existing === this.desktopBridge) this.lastDesktopReady = false;
    }
    if (!desktopProbed && (await this.desktopBridge.isAvailable(signal).catch(() => false))) {
      this.lastDesktopReady = true;
      this.activeBackends.set(session.id, this.desktopBridge);
      return this.desktopBridge;
    }
    this.lastDesktopReady = false;
    if (await this.headlessDriver.isAvailable(signal).catch(() => false)) {
      this.lastHeadlessReady = true;
      this.activeBackends.set(session.id, this.headlessDriver);
      return this.headlessDriver;
    }
    this.lastHeadlessReady = false;
    throw new BrowserError(
      503,
      "browser_unavailable",
      "No browser backend is available (Ramulus Desktop bridge offline and no local Chromium/Chrome found).",
    );
  }

  private async ensureLiveDriverWithNav(
    session: BrowserSession,
    signal?: AbortSignal,
    preferred?: BrowserBackendKind | "auto",
  ): Promise<{ driver: BrowserDriver; nav: BrowserDriverNavResult }> {
    const driver = await this.selectDriver(session, signal, preferred);
    const nav = await driver.ensureSession(
      session.id,
      {
        profileId: session.profileId,
        ...(session.url ? { url: session.url } : {}),
        viewport: {
          viewport: session.viewport,
          customViewport: session.customViewport,
          rotated: session.rotated,
          appearance: session.appearance,
          zoom: session.zoom,
        },
      },
      signal,
    );
    return { driver, nav };
  }

  private async ensureLiveDriverWithFallback(
    session: BrowserSession,
    signal?: AbortSignal,
    explicitBackend?: BrowserBackendKind,
  ): Promise<{ driver: BrowserDriver; nav: BrowserDriverNavResult }> {
    try {
      return await this.ensureLiveDriverWithNav(session, signal, explicitBackend ?? "auto");
    } catch (primaryErr) {
      const failedDriver = this.activeBackends.get(session.id);
      await this.releaseActiveDriver(session.id);
      if (failedDriver?.kind === "desktop_bridge") {
        this.lastDesktopReady = false;
      }
      // Under automatic routing, if the Desktop Live Bridge fails (without caller cancellation),
      // transparently fall back to Headless CDP instead of stranding the session.
      if (
        !explicitBackend &&
        !signal?.aborted &&
        failedDriver?.kind === "desktop_bridge" &&
        (await this.headlessDriver.isAvailable(signal).catch(() => false))
      ) {
        try {
          return await this.ensureLiveDriverWithNav(session, signal, "headless_cdp");
        } catch (fallbackErr) {
          if (!signal?.aborted && !(fallbackErr instanceof BrowserError) && isBackendUnavailableError(fallbackErr)) {
            throw new BrowserError(503, "browser_unavailable", (fallbackErr as Error).message);
          }
          throw fallbackErr;
        }
      }
      if (!signal?.aborted && !(primaryErr instanceof BrowserError) && isBackendUnavailableError(primaryErr)) {
        throw new BrowserError(503, "browser_unavailable", (primaryErr as Error).message);
      }
      throw primaryErr;
    }
  }

  private async releaseActiveDriver(sessionId: string): Promise<void> {
    const driver = this.activeBackends.get(sessionId);
    this.activeBackends.delete(sessionId);
    if (driver) {
      await driver.closeSession(sessionId).catch(() => {});
    }
  }

  private async ensureLiveDriver(session: BrowserSession, signal?: AbortSignal): Promise<BrowserDriver> {
    const existing = this.activeBackends.get(session.id);
    if (existing && session.state !== "hibernated" && existing.hasLiveSession?.(session.id)) {
      return existing;
    }
    const { driver } = await this.ensureLiveDriverWithFallback(session, signal);
    if (driver.kind !== session.backend) {
      this.applyNavPatch(session.id, { backend: driver.kind });
    }
    return driver;
  }

  private async runWithLiveDriver<T>(
    session: BrowserSession,
    signal: AbortSignal | undefined,
    fn: (driver: BrowserDriver) => Promise<T>,
  ): Promise<{ driver: BrowserDriver; result: T }> {
    const existing = this.activeBackends.get(session.id);
    if (existing && session.state !== "hibernated" && existing.hasLiveSession?.(session.id)) {
      try {
        const result = await fn(existing);
        return { driver: existing, result };
      } catch (err) {
        if (signal?.aborted || !isDetachedSessionError(err)) throw err;
        // Backend session disappeared (e.g. Desktop offscreen LRU eviction, Desktop exit, or CDP drop) — re-attach once.
        this.activeBackends.delete(session.id);
        if (existing === this.desktopBridge) {
          this.lastDesktopReady = false;
        }
      }
    }
    const { driver } = await this.ensureLiveDriverWithFallback(session, signal);
    if (driver.kind !== session.backend) {
      this.applyNavPatch(session.id, { backend: driver.kind });
    }
    const result = await fn(driver);
    return { driver, result };
  }

  private touchActivity(sessionId: string): void {
    this.lastActivityBySession.set(sessionId, this.now());
  }

  listSessions(actor?: BrowserActor, workspaceId?: string | null): BrowserSession[] {
    let all = this.repo.browserSessions();
    if (workspaceId) all = all.filter((s) => s.workspaceId === workspaceId);
    if (!actor || actor.kind === "local-operator" || actor.kind === "browser") return all;
    if (actor.kind === "device" && actor.deviceGrant) {
      const grant = actor.deviceGrant;
      if (!grant.capabilities.includes("read")) return [];
      return all.filter(
        (s) =>
          !s.workspaceId ||
          grant.scope === "full" ||
          grant.scope === "all_workspaces" ||
          grant.workspaceIds.includes(s.workspaceId),
      );
    }
    if (actor.kind === "agent" && actor.agentPrincipal) {
      const principal = actor.agentPrincipal;
      return all.filter((s) => s.agentId === principal.agentId || this.agentWorkspaceVisible(principal, s.workspaceId));
    }
    if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      const principal = actor.companionPrincipal;
      if (principal.role !== "main") return [];
      const companionActorId = `companion:${principal.companionId}`;
      return all.filter(
        (s) => s.agentId === companionActorId || this.companionWorkspaceVisible(principal, s.workspaceId),
      );
    }
    return [];
  }

  getSession(sessionId: string, actor?: BrowserActor): BrowserSession {
    const direct = this.repo.browserSession(sessionId);
    if (direct) {
      if (actor) this.assertSessionVisible(direct, actor);
      return direct;
    }
    // Server-side name resolution avoids a redundant pre-flight listSessions round trip in the CLI
    // and works consistently across all visible Workspaces (including workspaceId: null).
    if (!sessionId.startsWith("br-")) {
      const needle = sessionId.toLowerCase();
      const visible = this.listSessions(actor).filter((s) => s.name?.toLowerCase() === needle);
      if (visible.length > 0) {
        const preferredWs = actor?.agentPrincipal?.workspaceId ?? null;
        const preferred = preferredWs ? visible.find((s) => s.workspaceId === preferredWs) : undefined;
        if (preferred) return preferred;
        visible.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        const match = visible[0];
        if (match) return match;
      }
    }
    throw new BrowserError(404, "not_found", `Browser session ${sessionId} not found`);
  }

  async openSession(
    input: {
      workspaceId?: string | null;
      agentId?: string | null;
      url?: string;
      name?: string | null;
      customTitle?: string | null;
      profileId?: string;
      viewport?: BrowserViewportPreset;
      customViewport?: BrowserCustomViewport | null;
      rotated?: boolean;
      zoom?: number;
      appearance?: BrowserAppearanceOverride;
      lifecycle?: RuntimeSessionLifecycle;
      backend?: BrowserBackendKind | "auto";
      reuse?: boolean;
      lazy?: boolean;
    },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    this.assertCanAct(actor);
    const url = sanitizeBrowserUrl(input.url);
    const normalizedName = input.name?.trim() ? input.name.trim().slice(0, 80) : null;
    const normalizedCustomTitle = input.customTitle?.trim() ? input.customTitle.trim().slice(0, 160) : null;
    const resolvedWorkspaceId =
      input.workspaceId !== undefined ? input.workspaceId : (actor.agentPrincipal?.workspaceId ?? null);
    const resolvedAgentId = input.agentId !== undefined ? input.agentId : (autonomousBrowserActorId(actor) ?? null);

    if (input.reuse && normalizedName) {
      const existing = this.listSessions(actor, resolvedWorkspaceId).find(
        (s) => s.name?.toLowerCase() === normalizedName.toLowerCase(),
      );
      if (existing) {
        if (url && existing.url !== url) {
          return this.navigate(existing.id, url, actor, signal);
        }
        return existing;
      }
    }

    const now = this.now();
    const ownerKind: RuntimeSessionOwnerKind = isAutonomousBrowserActor(actor) ? "agent" : "user";
    const profileId =
      (input.profileId?.trim().toLowerCase() || "default").replace(/[^a-z0-9_-]/g, "").slice(0, 32) || "default";
    let session: BrowserSession = {
      id: newId("br"),
      workspaceId: resolvedWorkspaceId,
      agentId: resolvedAgentId,
      ownerKind,
      name: normalizedName,
      customTitle: normalizedCustomTitle,
      lifecycle: input.lifecycle ?? (ownerKind === "agent" ? "task" : "workspace"),
      url,
      title: url ? this.fallbackTitleFromUrl(url) : "",
      favicon: null,
      profileId,
      viewport: input.viewport ?? "responsive",
      customViewport: input.customViewport ?? null,
      rotated: input.rotated ?? false,
      zoom: input.zoom ?? 1,
      appearance: input.appearance ?? "system",
      state: url ? "loading" : "idle",
      backend: input.backend && input.backend !== "auto" ? input.backend : this.cachedReadiness().backend,
      loading: Boolean(url),
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };

    this.repo.write(() => this.repo.saveBrowserSession(session));

    // When opened programmatically (e.g. by Agent/Companion/CLI) with a URL, immediately drive the backend so it is ready.
    const hasExplicitBackend = Boolean(input.backend && input.backend !== "auto");
    if (!input.lazy && (isAutonomousBrowserActor(actor) || url || hasExplicitBackend)) {
      const explicitBackend: BrowserBackendKind | undefined =
        input.backend === "desktop_bridge" || input.backend === "headless_cdp" ? input.backend : undefined;
      try {
        const live = await this.ensureLiveDriverWithFallback(session, signal, explicitBackend);
        session = this.applyNavPatch(session.id, {
          ...live.nav,
          backend: live.driver.kind,
          state: live.nav.url ? "ready" : "idle",
        });
      } catch (err) {
        await this.releaseActiveDriver(session.id);
        if (isAutonomousBrowserActor(actor)) {
          // If an agent explicitly asked to open a browser and no backend exists, clean up & surface error clearly.
          this.repo.write(() => this.repo.deleteBrowserSession(session.id));
          if (err instanceof BrowserError) throw err;
          throw new BrowserError(503, "browser_unavailable", err instanceof Error ? err.message : String(err));
        }
        // For human UI tabs (e.g. Desktop renderer will mount its own <webview>), keep the persisted session cleanly.
        session = this.applyNavPatch(session.id, {
          loading: false,
          state: url ? "ready" : "idle",
        });
      }
    }

    return session;
  }

  updateSession(
    sessionId: string,
    patch: { workspaceId?: string | null; name?: string | null; customTitle?: string | null },
    actor: BrowserActor,
  ): BrowserSession {
    const session = this.getSession(sessionId, actor);
    this.assertCanCloseOrModify(session, actor);
    const updated: BrowserSession = {
      ...session,
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
      ...(patch.name !== undefined ? { name: patch.name?.trim() ? patch.name.trim().slice(0, 80) : null } : {}),
      ...(patch.customTitle !== undefined
        ? { customTitle: patch.customTitle?.trim() ? patch.customTitle.trim().slice(0, 160) : null }
        : {}),
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    // Viewers must authorize against the new workspace before seeing more frames.
    if (session.workspaceId !== updated.workspaceId) this.closeSessionStreams(session.id, "workspace_changed");
    return updated;
  }

  /** Called by the Desktop/Workbench renderer to mirror live `<webview>` navigation/title/audio state into Host. */
  syncRendererState(
    sessionId: string,
    patch: Partial<
      Pick<
        BrowserSession,
        | "url"
        | "title"
        | "favicon"
        | "profileId"
        | "viewport"
        | "customViewport"
        | "rotated"
        | "zoom"
        | "appearance"
        | "loading"
        | "canGoBack"
        | "canGoForward"
        | "audible"
        | "muted"
        | "consoleErrorCount"
        | "networkErrorCount"
        | "lastError"
      >
    >,
    actor: BrowserActor,
  ): BrowserSession {
    if (isAutonomousBrowserActor(actor)) {
      throw new BrowserError(403, "human_only", "Syncing renderer browser state is restricted to UI clients");
    }
    const session = this.getSession(sessionId, actor);
    const nextUrl = patch.url !== undefined ? sanitizeBrowserUrl(patch.url) : session.url;
    const now = this.now();
    const nextState =
      session.state === "handoff_waiting" || session.state === "agent_acting" || session.state === "human_control"
        ? session.state
        : patch.lastError
          ? "error"
          : patch.loading
            ? "loading"
            : nextUrl
              ? "ready"
              : "idle";
    const updated: BrowserSession = {
      ...session,
      ...patch,
      url: nextUrl,
      backend: "desktop_bridge",
      state: nextState,
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    return updated;
  }

  async navigate(
    sessionId: string,
    rawUrl: string,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const url = sanitizeBrowserUrl(rawUrl);
    if (!url) throw new BrowserError(400, "invalid_url", "Provide a valid http:// or https:// URL");
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    const { driver, result: nav } = await this.runWithLiveDriver(session, signal, (d) => d.navigate(sid, url, signal));
    return this.applyNavPatch(sid, {
      ...nav,
      backend: driver.kind,
      lastError: null,
      state: session.state === "agent_acting" || session.state === "human_control" ? session.state : "ready",
    });
  }

  async back(sessionId: string, actor: BrowserActor, signal?: AbortSignal): Promise<BrowserSession> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    const { driver, result: nav } = await this.runWithLiveDriver(session, signal, (d) => d.back(sid, signal));
    return this.applyNavPatch(sid, { ...nav, backend: driver.kind });
  }

  async forward(sessionId: string, actor: BrowserActor, signal?: AbortSignal): Promise<BrowserSession> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    const { driver, result: nav } = await this.runWithLiveDriver(session, signal, (d) => d.forward(sid, signal));
    return this.applyNavPatch(sid, { ...nav, backend: driver.kind });
  }

  async reload(
    sessionId: string,
    options: { hard?: boolean },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    const { driver, result: nav } = await this.runWithLiveDriver(session, signal, (d) =>
      d.reload(sid, options, signal),
    );
    return this.applyNavPatch(sid, { ...nav, backend: driver.kind });
  }

  async snapshot(
    sessionId: string,
    options: {
      interactiveOnly?: boolean;
      selector?: string;
      maxNodes?: number;
      since?: number;
      screenshot?: "none" | "jpeg" | "png";
      fullPage?: boolean;
    },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserSnapshotResult> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    const { driver, result: raw } = await this.runWithLiveDriver(session, signal, (d) =>
      d.snapshot(sid, options, signal),
    );
    if (raw.errorCode === "invalid_selector") {
      throw new BrowserError(
        400,
        "invalid_selector",
        raw.errorMessage || `Invalid CSS selector: ${options.selector ?? ""}`,
        { sessionId: sid, ...(options.selector ? { selector: options.selector } : {}) },
        {
          command: `ramulus browser snapshot ${sid} --json`,
          summary: "Run snapshot without a non-standard selector and target returned @e1 refs.",
        },
      );
    }
    const [consoleErrorCount, networkErrorCount] =
      raw.consoleErrorCount !== undefined && raw.networkErrorCount !== undefined
        ? [raw.consoleErrorCount, raw.networkErrorCount]
        : await Promise.all([
            driver
              .consoleLogs(sid, { level: "error" }, signal)
              .then((entries) => entries.length)
              .catch(() => 0),
            driver
              .networkLogs(sid, { failedOnly: true }, signal)
              .then((entries) => entries.length)
              .catch(() => 0),
          ]);

    const prev = this.snapshotRevisions.get(sid);
    const revision = (prev?.revision ?? 0) + 1;
    let diff: BrowserSnapshotResult["diff"];
    if (options.since !== undefined && prev && options.since === prev.revision) {
      const prevByRef = new Map(prev.nodes.map((n) => [n.ref, n]));
      const curRefs = new Set(raw.nodes.map((n) => n.ref));
      const added: BrowserSnapshotNode[] = [];
      const changed: BrowserSnapshotNode[] = [];
      for (const node of raw.nodes) {
        const old = prevByRef.get(node.ref);
        if (!old) added.push(node);
        else if (
          old.name !== node.name ||
          old.value !== node.value ||
          old.checked !== node.checked ||
          old.disabled !== node.disabled ||
          old.focused !== node.focused
        ) {
          changed.push(node);
        }
      }
      const removedRefs = prev.nodes.filter((n) => !curRefs.has(n.ref)).map((n) => n.ref);
      diff = { since: options.since, added, changed, removedRefs };
    }
    this.snapshotRevisions.set(sid, { revision, nodes: raw.nodes });

    this.applyNavPatch(sid, {
      url: raw.url === "about:blank" ? "" : raw.url,
      title: raw.title,
      backend: driver.kind,
      consoleErrorCount,
      networkErrorCount,
      state: session.state === "hibernated" ? "ready" : session.state,
    });

    return {
      sessionId: sid,
      revision,
      url: raw.url,
      title: raw.title,
      viewport: raw.viewport,
      nodes: diff ? [] : raw.nodes,
      ...(diff ? { diff } : {}),
      ...(raw.textExcerpt !== undefined ? { textExcerpt: raw.textExcerpt } : {}),
      consoleErrorCount,
      networkErrorCount,
      ...(raw.screenshotBase64
        ? { screenshotBase64: raw.screenshotBase64, screenshotMime: raw.screenshotMime ?? "image/jpeg" }
        : {}),
    };
  }

  private throwActError(
    sid: string,
    input: BrowserActInput,
    res: { code?: string; message?: string },
    actor: BrowserActor,
  ): never {
    if (res.code === "password_field_blocked") {
      if (isAutonomousBrowserActor(actor)) {
        this.requestHandoff(
          sid,
          { reason: res.message || "Password or payment input requires human entry", kind: "sensitive_prompt" },
          actor,
        );
      }
      throw new BrowserError(
        403,
        "password_field_blocked",
        res.message || "Blocked password field interaction",
        { sessionId: sid },
        {
          command: `ramulus browser handoff ${sid} --kind login --reason "Complete sign-in" --wait --json`,
          summary: "Request a live human handoff to complete login/password input safely.",
        },
      );
    }
    if (res.code === "invalid_selector") {
      throw new BrowserError(
        400,
        "invalid_selector",
        res.message || `Invalid CSS selector: ${input.selector ?? ""}`,
        { sessionId: sid, ...(input.selector ? { selector: input.selector } : {}) },
        {
          command: `ramulus browser snapshot ${sid} --json`,
          summary: "Capture @e1 refs from snapshot instead of non-standard pseudo-selectors.",
        },
      );
    }
    throw new BrowserError(400, res.code ?? "act_failed", res.message || "Browser action failed");
  }

  async act(
    sessionId: string,
    input: BrowserActInput,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserActResult> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const blockPasswordFields = isAutonomousBrowserActor(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    const { driver, result: res } = await this.runWithLiveDriver(session, signal, (d) =>
      d.act(sid, input, { blockPasswordFields }, signal),
    );
    if (!res.ok) {
      this.throwActError(sid, input, res, actor);
    }
    const latestUrl = res.url ? (res.url === "about:blank" ? "" : res.url) : session.url;
    const latestTitle = res.title ?? session.title;
    const updated = this.applyNavPatch(sid, { url: latestUrl, title: latestTitle, backend: driver.kind });
    if (latestUrl === session.url) this.publishCursor(updated, actor, input.op, res.cursor);
    return {
      ok: true,
      sessionId: sid,
      url: latestUrl,
      title: latestTitle,
    };
  }

  async batch(
    sessionId: string,
    input: { steps: BrowserBatchStep[]; includeSnapshot?: boolean },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserBatchResult> {
    if (input.steps.length === 0 || input.steps.length > 64) {
      throw new BrowserError(400, "invalid_batch", "Browser batch requires 1 to 64 steps");
    }
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const blockPasswordFields = isAutonomousBrowserActor(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    // Hoist auth, lease, and live driver acquisition once for the entire batch rather than per step.
    let driver = await this.ensureLiveDriver(session, signal);
    const runStepWithRetry = async <T>(fn: (d: BrowserDriver) => Promise<T>): Promise<T> => {
      try {
        return await fn(driver);
      } catch (err) {
        if (signal?.aborted || !isDetachedSessionError(err)) throw err;
        this.activeBackends.delete(sid);
        const latestSession = this.repo.browserSession(sid) ?? session;
        driver = (await this.ensureLiveDriverWithNav(latestSession, signal)).driver;
        return await fn(driver);
      }
    };

    const results: BrowserBatchStepResult[] = [];
    let allOk = true;
    let latestUrl = session.url;
    let latestTitle = session.title;
    let navDirty = false;
    let pendingCursor: { op: BrowserActInput["op"]; position: { nx: number; ny: number } } | undefined;
    for (let i = 0; i < input.steps.length; i++) {
      if (signal?.aborted) break;
      const step = input.steps[i];
      if (!step) continue;
      const t0 = this.now();
      try {
        if (step.kind === "act") {
          const actInput: BrowserActInput = {
            op: step.op,
            ...(step.ref !== undefined ? { ref: step.ref } : {}),
            ...(step.selector !== undefined ? { selector: step.selector } : {}),
            ...(step.value !== undefined ? { value: step.value } : {}),
            ...(step.key !== undefined ? { key: step.key } : {}),
            ...(step.deltaX !== undefined ? { deltaX: step.deltaX } : {}),
            ...(step.deltaY !== undefined ? { deltaY: step.deltaY } : {}),
          };
          const res = await runStepWithRetry((d) => d.act(sid, actInput, { blockPasswordFields }, signal));
          if (!res.ok) {
            this.throwActError(sid, actInput, res, actor);
          }
          const previousUrl = latestUrl;
          if (res.url) latestUrl = res.url === "about:blank" ? "" : res.url;
          if (latestUrl !== previousUrl) pendingCursor = undefined;
          else if (res.cursor) {
            if (latestUrl === session.url) this.publishCursor(session, actor, step.op, res.cursor);
            else pendingCursor = { op: step.op, position: res.cursor };
          }
          if (res.title !== undefined) latestTitle = res.title;
          navDirty = true;
          results.push({
            index: i,
            kind: step.kind,
            ok: true,
            note: null,
            elapsedMs: Math.max(0, this.now() - t0),
          });
        } else if (step.kind === "navigate") {
          const url = sanitizeBrowserUrl(step.url);
          if (!url) throw new BrowserError(400, "invalid_url", "Provide a valid http:// or https:// URL");
          const nav = await runStepWithRetry((d) => d.navigate(sid, url, signal));
          pendingCursor = undefined;
          latestUrl = nav.url === "about:blank" ? "" : nav.url;
          latestTitle = nav.title;
          navDirty = true;
          results.push({ index: i, kind: step.kind, ok: true, elapsedMs: Math.max(0, this.now() - t0) });
        } else if (step.kind === "wait") {
          const waitInput: BrowserWaitInput = {
            until: step.until,
            ...(step.selector !== undefined ? { selector: step.selector } : {}),
            ...(step.text !== undefined ? { text: step.text } : {}),
            ...(step.url !== undefined ? { url: step.url } : {}),
            ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
          };
          const w = await runStepWithRetry((d) => d.waitFor(sid, waitInput, signal));
          if (w.errorCode === "invalid_selector") {
            throw new BrowserError(
              400,
              "invalid_selector",
              w.errorMessage || `Invalid CSS selector: ${step.selector ?? ""}`,
              { sessionId: sid, ...(step.selector ? { selector: step.selector } : {}) },
              {
                command: `ramulus browser snapshot ${sid} --json`,
                summary: "Use a standard CSS selector or wait on --text / --url instead.",
              },
            );
          }
          if (w.url && w.url !== latestUrl) {
            pendingCursor = undefined;
            latestUrl = w.url === "about:blank" ? "" : w.url;
          }
          if (w.title) latestTitle = w.title;
          if (!w.matched) {
            allOk = false;
            results.push({
              index: i,
              kind: step.kind,
              ok: false,
              errorCode: "wait_timeout",
              errorMessage: `Timed out waiting for ${step.until}`,
              elapsedMs: Math.max(0, this.now() - t0),
            });
            break;
          }
          results.push({ index: i, kind: step.kind, ok: true, elapsedMs: Math.max(0, this.now() - t0) });
        } else if (step.kind === "sleep") {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, step.ms);
            timer.unref?.();
            signal?.addEventListener("abort", onAbort, { once: true });
          });
          results.push({ index: i, kind: step.kind, ok: true, elapsedMs: Math.max(0, this.now() - t0) });
        }
      } catch (err) {
        allOk = false;
        const code = err instanceof BrowserError ? err.code : "batch_step_failed";
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          index: i,
          kind: step.kind,
          ok: false,
          errorCode: code,
          errorMessage: msg,
          elapsedMs: Math.max(0, this.now() - t0),
        });
        break;
      }
    }
    this.touchActivity(sid);
    if (navDirty && this.repo.browserSession(sid)) {
      const updated = this.applyNavPatch(sid, {
        url: latestUrl,
        title: latestTitle,
        backend: driver.kind,
        lastError: null,
      });
      if (pendingCursor) this.publishCursor(updated, actor, pendingCursor.op, pendingCursor.position);
    }
    const latest = this.getSession(sid, actor);
    const snapshot = input.includeSnapshot
      ? await this.snapshot(sid, { interactiveOnly: true }, actor, signal).catch(() => undefined)
      : undefined;
    return {
      ok: allOk,
      sessionId: sid,
      url: latest.url,
      title: latest.title,
      completedSteps: results.filter((r) => r.ok).length,
      totalSteps: input.steps.length,
      steps: results,
      ...(snapshot ? { snapshot } : {}),
    };
  }

  async exportHar(sessionId: string, actor: BrowserActor, signal?: AbortSignal): Promise<BrowserHarResult> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    const entries = await this.networkLogs(sid, { tail: 500 }, actor, signal);
    const capturedAt = this.now();
    const pageId = `page_${sid}`;
    const har = {
      log: {
        version: "1.2",
        creator: { name: "Ramulus Browser", version: "1.1.0" },
        pages: [
          {
            startedDateTime: new Date(session.createdAt).toISOString(),
            id: pageId,
            title: session.title || session.url,
            pageTimings: { onContentLoad: -1, onLoad: -1 },
          },
        ],
        entries: entries.map((e) => ({
          pageref: pageId,
          startedDateTime: new Date(e.timestamp).toISOString(),
          time: e.durationMs ?? 0,
          request: {
            method: e.method,
            url: e.url,
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: [],
            queryString: [],
            headersSize: -1,
            bodySize: -1,
          },
          response: {
            status: e.status ?? 0,
            statusText: e.statusText ?? (e.failed ? (e.errorText ?? "Failed") : "OK"),
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: [],
            content: { size: -1, mimeType: e.resourceType ?? "application/octet-stream" },
            redirectURL: "",
            headersSize: -1,
            bodySize: -1,
          },
          cache: {},
          timings: { send: 0, wait: e.durationMs ?? 0, receive: 0 },
        })),
      },
    };
    return {
      sessionId: sid,
      url: session.url,
      title: session.title,
      capturedAt,
      entryCount: entries.length,
      har,
    };
  }

  async dispatchRawInput(
    sessionId: string,
    action: BrowserRawInputAction,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<{ ok: true }> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    this.touchActivity(sid);
    await this.runWithLiveDriver(session, signal, async (driver) => {
      if (driver.dispatchRawInput) {
        await driver.dispatchRawInput(sid, action, signal);
        return;
      }
      // Graceful DOM fallback when driving DesktopBridge without native CDP mouse dispatch.
      if (action.kind === "click" || action.kind === "pointer_down") {
        await driver.evaluate(
          sid,
          `(() => {
            const x = Math.round(${action.nx} * window.innerWidth);
            const y = Math.round(${action.ny} * window.innerHeight);
            const el = document.elementFromPoint(x, y);
            if (!el) return false;
            if (typeof el.focus === "function") el.focus();
            el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
            el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
            if (typeof el.click === "function") el.click();
            return true;
          })()`,
          signal,
        );
      } else if (action.kind === "wheel") {
        await driver.evaluate(sid, `window.scrollBy(${action.deltaX}, ${action.deltaY})`, signal);
      } else if (action.kind === "text") {
        await driver.evaluate(
          sid,
          `(() => {
            const el = document.activeElement;
            const text = ${JSON.stringify(action.text)};
            if (el && ("value" in el) && typeof el.value === "string") {
              const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
              const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
              el.value = el.value.slice(0, start) + text + el.value.slice(end);
              el.dispatchEvent(new Event("input", { bubbles: true }));
            } else {
              document.execCommand?.("insertText", false, text);
            }
          })()`,
          signal,
        );
      } else if (action.kind === "key_press") {
        await driver.evaluate(
          sid,
          `(() => {
            const el = document.activeElement || document.body;
            const key = ${JSON.stringify(action.key)};
            el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
            if (key === "Backspace" && el && "value" in el && typeof el.value === "string") {
              const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
              const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
              if (start !== end) el.value = el.value.slice(0, start) + el.value.slice(end);
              else if (start > 0) el.value = el.value.slice(0, start - 1) + el.value.slice(start);
              el.dispatchEvent(new Event("input", { bubbles: true }));
            } else if (key === "Enter" && el && "form" in el && el.form && typeof el.form.requestSubmit === "function") {
              el.form.requestSubmit();
            }
            el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
          })()`,
          signal,
        );
      }
    });
    if ("nx" in action) this.publishCursor(session, actor, action.kind, action);
    return { ok: true };
  }

  private profilesRegistryPath(): string {
    const dir = join(this.dataDir, "browser-profiles");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return join(dir, "profiles.json");
  }

  listProfiles(): BrowserProfileInfo[] {
    const regPath = this.profilesRegistryPath();
    const dir = join(this.dataDir, "browser-profiles");
    let stored: Array<{ id: string; name: string; color?: string; createdAt?: number }> = [];
    if (existsSync(regPath)) {
      try {
        const parsed = JSON.parse(readFileSync(regPath, "utf8"));
        if (Array.isArray(parsed)) stored = parsed;
      } catch {
        // ignore corrupt registry
      }
    }
    const byId = new Map<string, BrowserProfileInfo>();
    const sessions = this.repo.browserSessions();
    const countFor = (id: string) => sessions.filter((s) => s.profileId === id).length;
    const ensure = (id: string, name: string, color?: string, createdAt?: number) => {
      if (byId.has(id)) return;
      byId.set(id, {
        id,
        name,
        ...(color ? { color } : {}),
        activeSessions: countFor(id),
        hasStorageData: existsSync(join(dir, id)),
        ...(createdAt ? { createdAt } : {}),
      });
    };
    ensure("default", "Default");
    for (const item of stored) {
      if (item && typeof item.id === "string" && item.id) {
        ensure(item.id, item.name || item.id, item.color, item.createdAt);
      }
    }
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          ensure(entry.name, entry.name === "default" ? "Default" : entry.name);
        }
      }
    }
    for (const s of sessions) {
      ensure(s.profileId, s.profileId === "default" ? "Default" : s.profileId);
    }
    return [...byId.values()];
  }

  createProfile(input: { id?: string; name: string; color?: string }): BrowserProfileInfo {
    const name = input.name.trim().slice(0, 64);
    if (!name) throw new BrowserError(400, "invalid_profile", "Profile name is required");
    const id =
      (input.id?.trim().toLowerCase() || name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-"))
        .replace(/[^a-z0-9_-]/g, "")
        .slice(0, 32) || `p-${Date.now().toString(36)}`;
    const existing = this.listProfiles().filter((p) => p.id !== id);
    const created: BrowserProfileInfo = {
      id,
      name,
      ...(input.color ? { color: input.color } : {}),
      activeSessions: 0,
      hasStorageData: true,
      createdAt: this.now(),
    };
    mkdirSync(join(this.dataDir, "browser-profiles", id), { recursive: true, mode: 0o700 });
    writeFileSync(
      this.profilesRegistryPath(),
      JSON.stringify(
        [...existing, created].map(({ id: pid, name: pname, color, createdAt }) => ({
          id: pid,
          name: pname,
          ...(color ? { color } : {}),
          ...(createdAt ? { createdAt } : {}),
        })),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    return created;
  }

  deleteProfile(id: string): void {
    if (id === "default") throw new BrowserError(400, "invalid_profile", "Cannot delete the default profile");
    const active = this.repo.browserSessions().some((s) => s.profileId === id);
    if (active)
      throw new BrowserError(409, "profile_in_use", "Close active sessions using this profile before deleting");
    const remaining = this.listProfiles().filter((p) => p.id !== id);
    writeFileSync(
      this.profilesRegistryPath(),
      JSON.stringify(
        remaining.map(({ id: pid, name: pname, color, createdAt }) => ({
          id: pid,
          name: pname,
          ...(color ? { color } : {}),
          ...(createdAt ? { createdAt } : {}),
        })),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const dir = join(this.dataDir, "browser-profiles", id.replace(/[^a-z0-9_-]/gi, "_"));
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }

  emergencyStop(sessionId: string, reason: string | undefined, actor: BrowserActor): BrowserSession {
    if (isAutonomousBrowserActor(actor)) {
      throw new BrowserError(403, "human_only", "Emergency stop requires a human operator");
    }
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.revokeLeaseInternal(sid, session);
    const nextHandoff =
      session.handoff && (session.handoff.status === "waiting" || session.handoff.status === "human_taking_over")
        ? {
            ...session.handoff,
            status: "cancelled" as const,
            resolvedAt: this.now(),
            resolutionNote: reason || "Emergency stopped by operator",
          }
        : session.handoff;
    return this.applyNavPatch(sid, {
      state: session.url ? "ready" : "idle",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: nextHandoff,
    });
  }

  issueStreamTicket(sessionId: string, actor: BrowserActor, direct = true): BrowserStreamTicket {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    const now = this.now();
    // Prune expired tickets and cap size to prevent unbounded growth.
    for (const [k, v] of this.streamTickets) {
      if (v.expiresAt <= now) this.streamTickets.delete(k);
    }
    while (this.streamTickets.size >= MAX_STREAM_TICKETS) {
      const oldest = this.streamTickets.keys().next().value;
      if (!oldest) break;
      this.streamTickets.delete(oldest);
    }
    const raw = randomBytes(24).toString("base64url");
    const hash = createHash("sha256").update(raw).digest("hex");
    const expiresAt = now + 30_000;
    this.streamTickets.set(hash, { sessionId: sid, actor, expiresAt, direct });
    return {
      id: raw,
      sessionId: sid,
      expiresAt,
      wsPath: BrowserRoutes.stream(sid),
    };
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const urlStr = req.url ?? "";
    const parsed = new URL(urlStr, "http://127.0.0.1");
    const match = /^\/api\/browser\/sessions\/([^/]+)\/stream$/.exec(parsed.pathname);
    if (!match?.[1]) return false;
    const sessionId = decodeURIComponent(match[1]);
    const ticketRaw = parsed.searchParams.get("ticket") ?? "";
    const hash = ticketRaw ? createHash("sha256").update(ticketRaw).digest("hex") : "";
    const ticket = hash ? this.streamTickets.get(hash) : undefined;
    if (!ticket || ticket.sessionId !== sessionId || ticket.expiresAt <= this.now()) {
      if (hash && ticket && ticket.expiresAt <= this.now()) {
        this.streamTickets.delete(hash);
      }
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    this.streamTickets.delete(hash);

    this.streamWss.handleUpgrade(req, socket, head, (ws) => {
      const route =
        ticket.direct && !isAutonomousBrowserActor(ticket.actor)
          ? browserVideoRoute(req.socket.localAddress, req.socket.remoteAddress)
          : null;
      this.attachStreamSocket(ws, sessionId, ticket.actor, route);
    });
    return true;
  }

  async openRelayStream(
    sessionId: string,
    actor: BrowserActor,
    signal: AbortSignal,
    allowed: () => boolean,
    release: () => void,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanObserve(actor);
    const sid = session.id;
    const driver = await this.ensureLiveDriver(session, signal);
    const subscribe = driver.subscribeScreencast?.bind(driver);
    if (!subscribe || signal.aborted || !allowed()) return null;
    this.getSession(sid, actor);
    this.touchActivity(sid);
    return browserLiveFrames(
      signal,
      (push, lifetime) => subscribe(sid, { quality: 78 }, push, lifetime),
      (close) => {
        const cleanups = this.streamCleanupsBySession.get(sid) ?? new Set<() => void>();
        this.streamCleanupsBySession.set(sid, cleanups);
        cleanups.add(close);
        return () => {
          release();
          cleanups.delete(close);
          if (!cleanups.size) this.streamCleanupsBySession.delete(sid);
        };
      },
      allowed,
    );
  }

  private closeSessionStreams(sessionId: string, reason: string): void {
    const cleanups = this.streamCleanupsBySession.get(sessionId);
    if (!cleanups) return;
    this.streamCleanupsBySession.delete(sessionId);
    for (const closeFn of [...cleanups]) {
      try {
        closeFn();
      } catch {}
    }
    void reason;
  }

  private attachStreamSocket(
    ws: WebSocket,
    sessionId: string,
    actor: BrowserActor,
    route: ReturnType<typeof browserVideoRoute>,
  ): void {
    this.activeStreamSockets.add(ws);
    let unsub: (() => void) | null = null;
    let unwatch: (() => void) | undefined;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unwatch?.();
      video.stop();
      cancelSettle();
      this.activeStreamSockets.delete(ws);
      const set = this.streamCleanupsBySession.get(sessionId);
      if (set) {
        set.delete(forceClose);
        if (set.size === 0) this.streamCleanupsBySession.delete(sessionId);
      }
      unsub?.();
      unsub = null;
    };

    const forceClose = () => {
      cleanup();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1001, "Browser session closed");
        }
      } catch {}
    };

    let sessionStreams = this.streamCleanupsBySession.get(sessionId);
    if (!sessionStreams) {
      sessionStreams = new Set();
      this.streamCleanupsBySession.set(sessionId, sessionStreams);
    }
    sessionStreams.add(forceClose);

    const sendJson = (obj: unknown): boolean => {
      if (closed || ws.readyState !== WebSocket.OPEN) return false;
      if (ws.bufferedAmount > 1.5 * 1024 * 1024) return false;
      ws.send(JSON.stringify(obj), () => {});
      return ws.bufferedAmount < 512 * 1024;
    };

    let lastVideoImage: { jpeg: Uint8Array; width: number; height: number } | null = null;
    const video = new BrowserVideo(route, sendJson);
    let clientSupportsH264 = false;
    let displayHz: 60 | 90 | 120 = 60;
    const escalator = new BrowserMotionEscalator();
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let settleCapture: AbortController | null = null;
    let activeDriver: BrowserDriver | null = null;
    const cancelSettle = () => {
      settleCapture?.abort();
      settleCapture = null;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };
    let sendBinaryRef: ((packet: Uint8Array) => boolean) | null = null;

    const scheduleIdleSettle = () => {
      cancelSettle();
      if (escalator.currentMode !== "dynamic_h264" || closed) return;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (closed) return;
        const settled = escalator.checkIdle(Date.now());
        if (settled.mode === "dynamic_h264") return scheduleIdleSettle();
        video.stop();
        if (lastVideoImage) {
          const { jpeg, width, height } = lastVideoImage;
          lastVideoImage = null;
          sendBinaryRef?.(encodeBrowserFrame(jpeg, width, height));
        }
        if (settled.changed) {
          sendJson({ type: "stream_mode", mode: settled.mode, fps: settled.fps });
        }
        if (settled.needsCrispSettleFrame && activeDriver && sendBinaryRef) {
          const driverRef = activeDriver;
          const emitBin = sendBinaryRef;
          const capture = new AbortController();
          settleCapture = capture;
          void driverRef
            .screenshot(sessionId, { format: "jpeg", quality: 92, maxWidth: 1600, maxHeight: 1000 }, capture.signal)
            .then((shot) => {
              if (closed || capture.signal.aborted || !shot.base64) return;
              const bytes = Buffer.from(shot.base64, "base64");
              const vw = shot.viewportWidth || shot.width || 0;
              const vh = shot.viewportHeight || shot.height || 0;
              emitBin(encodeBrowserFrame(bytes, vw, vh));
            })
            .catch(() => {})
            .finally(() => {
              if (settleCapture === capture) settleCapture = null;
            });
        }
      }, BROWSER_DEESCALATE_IDLE_MS);
    };

    const startStream = async () => {
      try {
        const session = this.getSession(sessionId, actor);
        const driver = await this.ensureLiveDriver(session);
        activeDriver = driver;
        if (closed || ws.readyState !== WebSocket.OPEN) return;
        const sendBinary = (packet: Uint8Array): boolean => {
          if (closed || ws.readyState !== WebSocket.OPEN) return false;
          if (ws.bufferedAmount > 1.5 * 1024 * 1024) return false;
          ws.send(packet, { binary: true }, () => {});
          return ws.bufferedAmount < 512 * 1024;
        };
        sendBinaryRef = sendBinary;
        const pushFrame = (frame: BrowserScreencastFrame): boolean => {
          if (closed || ws.readyState !== WebSocket.OPEN) return false;
          lastVideoImage = null;
          const nowMs = Date.now();
          const transition = escalator.recordFrame(nowMs, clientSupportsH264 || video.available);
          if (transition.changed && !video.available) {
            sendJson({ type: "stream_mode", mode: transition.mode, fps: transition.fps });
          }
          scheduleIdleSettle();
          const vw = frame.viewportWidth || frame.width || 0;
          const vh = frame.viewportHeight || frame.height || 0;
          if (clientSupportsH264 && frame.h264 && frame.h264.byteLength > 0) {
            video.stop();
            return sendBinary(encodeBrowserVideoFrame(frame.h264, vw, vh, Boolean(frame.isKeyframe)));
          }
          const rawBytes = frame.jpeg ?? (frame.dataBase64 ? Buffer.from(frame.dataBase64, "base64") : null);
          if (!rawBytes || rawBytes.byteLength === 0) return false;
          if (transition.mode === "dynamic_h264" && video.push(rawBytes, vw, vh, nowMs)) {
            lastVideoImage = { jpeg: rawBytes, width: vw, height: vh };
            return true;
          }
          return sendBinary(encodeBrowserFrame(rawBytes, vw, vh));
        };
        if (driver.subscribeScreencast) {
          const nextUnsub = await driver.subscribeScreencast(
            sessionId,
            { quality: 78, displayHz: () => displayHz },
            pushFrame,
          );
          if (closed || ws.readyState !== WebSocket.OPEN) {
            nextUnsub();
            return;
          }
          unsub = nextUnsub;
        } else {
          // Single-frame initial binary snapshot for drivers without push screencast (legacy polling loop retired in T19).
          try {
            const shot = await driver.screenshot(sessionId, {
              format: "jpeg",
              quality: 72,
              maxWidth: 1280,
              maxHeight: 800,
            });
            if (!closed && shot.base64) {
              pushFrame({
                dataBase64: shot.base64,
                mime: shot.mime,
                width: shot.width ?? 0,
                height: shot.height ?? 0,
                ...(shot.viewportWidth ? { viewportWidth: shot.viewportWidth } : {}),
                ...(shot.viewportHeight ? { viewportHeight: shot.viewportHeight } : {}),
                timestamp: Date.now(),
              });
            }
          } catch {
            // ignore transient capture failure
          }
        }
        sendJson({ type: "ready", sessionId, backend: driver.kind });
      } catch (err) {
        if (closed) return;
        sendJson({ type: "error", message: err instanceof Error ? err.message : "Failed to start browser stream" });
        ws.close(1011, "Stream start failed");
      }
    };

    ws.once("close", cleanup);
    ws.on("error", cleanup);
    if (actor.kind === "device" && actor.deviceGrant) {
      unwatch = this.watchDevice?.(actor.deviceGrant, forceClose);
      if (closed) {
        unwatch?.();
        return;
      }
    }
    void startStream();

    ws.on("message", (raw: RawData) => {
      if (closed) return;
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.type === "ping") {
          sendJson({ type: "pong", id: msg.id ?? 0 });
          return;
        }
        if (msg?.type === "display" || msg?.type === "rtc_playing") {
          if (msg.displayHz === 60 || msg.displayHz === 90 || msg.displayHz === 120) displayHz = msg.displayHz;
          if (msg.type === "display") return;
        }
        if (msg?.type === "capabilities") {
          clientSupportsH264 = Boolean(msg.h264);
          video.enable(msg.webrtc === true);
          if (!clientSupportsH264 && !video.available) {
            cancelSettle();
            if (escalator.currentMode === "still_jpeg") return;
            escalator.reset();
            sendJson({ type: "stream_mode", mode: "still_jpeg", fps: 0 });
          }
          return;
        }
        if (msg?.type === "rtc_offer" || msg?.type === "rtc_playing" || msg?.type === "rtc_failed") {
          void video.signal(msg);
          return;
        }
        if (msg?.type === "input") {
          const parsedAction = BrowserRawInputAction.safeParse(msg.action);
          if (!parsedAction.success) return;
          lastVideoImage = null;
          if (parsedAction.data.kind === "wheel") {
            escalator.recordWheel(Date.now());
            scheduleIdleSettle();
          } else {
            settleCapture?.abort();
          }
          void this.dispatchRawInput(sessionId, parsedAction.data, actor).catch((err) => {
            sendJson({ type: "input_error", message: err instanceof Error ? err.message : "Input failed" });
          });
          return;
        }
        if (["navigate", "back", "forward", "reload"].includes(msg?.type)) {
          lastVideoImage = null;
          video.stop();
          cancelSettle();
        }
        if (msg?.type === "navigate" && typeof msg.url === "string") {
          void this.navigate(sessionId, msg.url, actor).catch(() => {});
          return;
        }
        if (msg?.type === "back") void this.back(sessionId, actor).catch(() => {});
        else if (msg?.type === "forward") void this.forward(sessionId, actor).catch(() => {});
        else if (msg?.type === "reload")
          void this.reload(sessionId, { hard: Boolean(msg.hard) }, actor).catch(() => {});
      } catch {
        // ignore malformed message
      }
    });
  }

  async evaluate(
    sessionId: string,
    expression: string,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserEvalResult> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.enforceAutonomousRateLimit(actor);
      this.ensureAgentLease(session, actor);
    }
    this.touchActivity(sid);
    const { result } = await this.runWithLiveDriver(session, signal, (d) => d.evaluate(sid, expression, signal));
    return result;
  }

  async consoleLogs(
    sessionId: string,
    options: { level?: string; tail?: number; since?: number },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserConsoleEntry[]> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    // Read-only log inspection must never wake a hibernated session or cold-launch a browser.
    if (session.state === "hibernated") return [];
    const existing = this.activeBackends.get(sid);
    if (existing) {
      return existing.consoleLogs(sid, options, signal).catch(() => []);
    }
    if (session.backend === "desktop_bridge" && session.url) {
      if (await this.desktopBridge.isAvailable(signal).catch(() => false)) {
        return this.desktopBridge.consoleLogs(sid, options, signal).catch(() => []);
      }
    }
    return [];
  }

  async networkLogs(
    sessionId: string,
    options: { failedOnly?: boolean; tail?: number; since?: number },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserNetworkEntry[]> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    // Read-only log inspection must never wake a hibernated session or cold-launch a browser.
    if (session.state === "hibernated") return [];
    const existing = this.activeBackends.get(sid);
    if (existing) {
      return existing.networkLogs(sid, options, signal).catch(() => []);
    }
    if (session.backend === "desktop_bridge" && session.url) {
      if (await this.desktopBridge.isAvailable(signal).catch(() => false)) {
        return this.desktopBridge.networkLogs(sid, options, signal).catch(() => []);
      }
    }
    return [];
  }

  async setViewport(
    sessionId: string,
    spec: BrowserDriverViewportSpec,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      this.ensureAgentLease(session, actor);
    }
    const { driver } = await this.runWithLiveDriver(session, signal, async (d) => {
      await d.setViewport(sid, spec, signal);
      if (spec.settleMs && spec.settleMs > 0) {
        const settleDeadline = AbortSignal.timeout(Math.min(10_000, spec.settleMs + 3_000));
        const settleSignal = signal ? AbortSignal.any([signal, settleDeadline]) : settleDeadline;
        await d.evaluate(sid, buildBrowserSettleScript(spec.settleMs), settleSignal).catch(() => {});
      }
    });
    const now = this.now();
    this.lastActivityBySession.set(sid, now);
    const updated: BrowserSession = {
      ...session,
      backend: driver.kind,
      ...(spec.viewport !== undefined ? { viewport: spec.viewport } : {}),
      ...(spec.customViewport !== undefined ? { customViewport: spec.customViewport } : {}),
      ...(spec.rotated !== undefined ? { rotated: spec.rotated } : {}),
      ...(spec.appearance !== undefined ? { appearance: spec.appearance } : {}),
      ...(spec.zoom !== undefined ? { zoom: spec.zoom } : {}),
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    return updated;
  }

  async screenshot(
    sessionId: string,
    options: { format?: "jpeg" | "png"; fullPage?: boolean; settleMs?: number; quality?: number },
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<{
    base64: string;
    mime: string;
    width?: number;
    height?: number;
    viewportWidth?: number;
    viewportHeight?: number;
  }> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    this.touchActivity(sid);
    const { result } = await this.runWithLiveDriver(session, signal, async (driver) => {
      if (options.settleMs && options.settleMs > 0) {
        const settleDeadline = AbortSignal.timeout(Math.min(10_000, options.settleMs + 3_000));
        const settleSignal = signal ? AbortSignal.any([signal, settleDeadline]) : settleDeadline;
        await driver.evaluate(sid, buildBrowserSettleScript(options.settleMs), settleSignal).catch(() => {});
      }
      return driver.screenshot(sid, options, signal);
    });
    const dimensions = probeImageDimensionsFromBytes(
      Buffer.from(result.base64.slice(0, 131_072), "base64"),
      result.mime,
    );
    const fallbackVp = session.customViewport ?? null;
    const viewportWidth = result.viewportWidth ?? fallbackVp?.width ?? result.width ?? dimensions?.width;
    const viewportHeight = result.viewportHeight ?? fallbackVp?.height ?? result.height ?? dimensions?.height;
    return {
      ...result,
      ...dimensions,
      ...(viewportWidth && viewportHeight ? { viewportWidth, viewportHeight } : {}),
    };
  }

  async waitFor(
    sessionId: string,
    input: BrowserWaitInput,
    actor: BrowserActor,
    signal?: AbortSignal,
  ): Promise<BrowserWaitResult> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanObserve(actor);
    const started = this.now();
    this.touchActivity(sid);
    const { result: res } = await this.runWithLiveDriver(session, signal, (d) => d.waitFor(sid, input, signal));
    if (res.errorCode === "invalid_selector") {
      throw new BrowserError(
        400,
        "invalid_selector",
        res.errorMessage || `Invalid CSS selector: ${input.selector ?? ""}`,
        { sessionId: sid, ...(input.selector ? { selector: input.selector } : {}) },
        {
          command: `ramulus browser snapshot ${sid} --json`,
          summary: "Use a standard CSS selector or wait on --text / --url instead.",
        },
      );
    }
    return {
      matched: res.matched,
      until: input.until,
      url: res.url,
      title: res.title,
      elapsedMs: Math.max(0, this.now() - started),
    };
  }

  takeControl(sessionId: string, actor: BrowserActor, ttlMs = DEFAULT_LEASE_TTL_MS): BrowserInputLease {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const holderKind: "human" | "agent" = isAutonomousBrowserActor(actor) ? "agent" : "human";
    if (holderKind === "agent") this.assertHandoffResolved(session);
    const existing = this.leases.get(sid);
    if (existing && existing.lease.expiresAt > this.now()) {
      if (existing.lease.holderKind === "agent" && holderKind === "human") {
        this.revokeLeaseInternal(sid);
      } else if (existing.lease.holderKind === "human" && holderKind === "agent") {
        throw new BrowserError(409, "control_busy", "Human operator holds active control of this Browser session");
      } else if (existing.lease.holderId !== actor.actorId) {
        throw new BrowserError(409, "control_busy", "Another controller holds the lease for this Browser session");
      } else {
        clearTimeout(existing.timer);
      }
    }
    const now = this.now();
    const lease: BrowserInputLease = {
      id: newId("bl"),
      sessionId: sid,
      holderKind,
      holderId: actor.actorId,
      expiresAt: now + ttlMs,
    };
    const timer = setTimeout(() => {
      if (this.leases.get(sid)?.lease.id === lease.id) {
        this.revokeLeaseInternal(sid);
      }
    }, ttlMs);
    timer.unref?.();
    this.leases.set(sid, { lease, timer });
    this.lastActivityBySession.set(sid, now);
    const nextHandoff =
      holderKind === "human" && session.handoff?.status === "waiting"
        ? { ...session.handoff, status: "human_taking_over" as const }
        : session.handoff;
    this.repo.write(() =>
      this.repo.saveBrowserSession({
        ...session,
        state: holderKind === "human" ? "human_control" : "agent_acting",
        controller: { kind: holderKind, actorId: actor.actorId, leaseId: lease.id, expiresAt: lease.expiresAt },
        handoff: nextHandoff,
        updatedAt: now,
        lastActivityAt: now,
      }),
    );
    return lease;
  }

  renewLease(sessionId: string, leaseId: string, actor: BrowserActor, ttlMs = DEFAULT_LEASE_TTL_MS): BrowserInputLease {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const active = this.leases.get(sid);
    if (!active || active.lease.id !== leaseId || active.lease.holderId !== actor.actorId) {
      throw new BrowserError(409, "lease_inactive", "Browser control lease is inactive");
    }
    const now = this.now();
    clearTimeout(active.timer);
    active.lease = { ...active.lease, expiresAt: now + ttlMs };
    active.timer = setTimeout(() => {
      if (this.leases.get(sid)?.lease.id === leaseId) this.revokeLeaseInternal(sid);
    }, ttlMs);
    active.timer.unref?.();
    this.lastActivityBySession.set(sid, now);
    this.repo.write(() =>
      this.repo.saveBrowserSession({
        ...session,
        controller: { ...session.controller, expiresAt: active.lease.expiresAt },
        updatedAt: now,
        lastActivityAt: now,
      }),
    );
    return active.lease;
  }

  releaseControl(sessionId: string, leaseId: string, actor: BrowserActor): void {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    const active = this.leases.get(sid);
    if (!active || active.lease.id !== leaseId) return;
    if (active.lease.holderId !== actor.actorId && actor.kind !== "local-operator" && actor.kind !== "browser") {
      throw new BrowserError(403, "forbidden", "Cannot release another actor's browser lease");
    }
    this.revokeLeaseInternal(sid, session);
  }

  requestHandoff(
    sessionId: string,
    input: { reason: string; kind?: BrowserHandoffKind },
    actor: BrowserActor,
  ): BrowserHandoffState {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanAct(actor);
    const active = this.leases.get(sid);
    if (active) {
      clearTimeout(active.timer);
      this.leases.delete(sid);
    }
    const now = this.now();
    this.lastActivityBySession.set(sid, now);
    const handoff: BrowserHandoffState = {
      handoffId: newId("bho"),
      agentId: autonomousBrowserActorId(actor) ?? session.agentId ?? actor.actorId,
      reason: input.reason,
      kind: input.kind ?? "custom",
      status: "waiting",
      requestedAt: now,
      resolvedAt: null,
      resolutionNote: null,
    };
    this.repo.write(() => {
      this.repo.saveBrowserSession({
        ...session,
        state: "handoff_waiting",
        controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
        handoff,
        updatedAt: now,
        lastActivityAt: now,
      });
      this.repo.browserHandoffRequested(sid, handoff);
    });
    return handoff;
  }

  resumeHandoff(
    sessionId: string,
    input: { handoffId?: string; note?: string | null },
    actor: BrowserActor,
  ): BrowserSession {
    if (isAutonomousBrowserActor(actor)) {
      throw new BrowserError(403, "human_only", "Resuming a browser handoff requires a human operator");
    }
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    if (!session.handoff) throw new BrowserError(409, "no_handoff", "Session has no active handoff");
    if (input.handoffId && session.handoff.handoffId !== input.handoffId) {
      throw new BrowserError(409, "handoff_mismatch", "Handoff ID does not match active handoff");
    }
    const active = this.leases.get(sid);
    if (active && active.lease.holderKind === "human") {
      clearTimeout(active.timer);
      this.leases.delete(sid);
    }
    const now = this.now();
    this.lastActivityBySession.set(sid, now);
    const updated: BrowserSession = {
      ...session,
      state: session.url ? "ready" : "idle",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: {
        ...session.handoff,
        status: "resumed",
        resolvedAt: now,
        resolutionNote: input.note ?? null,
      },
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    return updated;
  }

  cancelHandoff(
    sessionId: string,
    input: { handoffId?: string; note?: string | null },
    actor: BrowserActor,
  ): BrowserSession {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    if (isAutonomousBrowserActor(actor) && session.agentId !== autonomousBrowserActorId(actor)) {
      throw new BrowserError(
        403,
        "forbidden",
        "Only the owning Agent/Companion or human operator can cancel a browser handoff",
      );
    }
    if (!session.handoff) throw new BrowserError(409, "no_handoff", "Session has no active handoff");
    if (input.handoffId && session.handoff.handoffId !== input.handoffId) {
      throw new BrowserError(409, "handoff_mismatch", "Handoff ID does not match active handoff");
    }
    const active = this.leases.get(sid);
    if (active) {
      clearTimeout(active.timer);
      this.leases.delete(sid);
    }
    const now = this.now();
    this.lastActivityBySession.set(sid, now);
    const updated: BrowserSession = {
      ...session,
      state: session.url ? "ready" : "idle",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: {
        ...session.handoff,
        status: "cancelled",
        resolvedAt: now,
        resolutionNote: input.note ?? null,
      },
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    return updated;
  }

  private async cleanupSessionRuntime(session: BrowserSession): Promise<void> {
    const sid = session.id;
    const active = this.leases.get(sid);
    if (active) {
      clearTimeout(active.timer);
      this.leases.delete(sid);
    }
    this.closeSessionStreams(sid, "Browser session closed");
    const driver = this.activeBackends.get(sid);
    this.activeBackends.delete(sid);
    this.snapshotRevisions.delete(sid);
    this.lastActivityBySession.delete(sid);
    await (driver ?? this.desktopBridge).closeSession(sid).catch(() => {});
  }

  async closeSession(sessionId: string, actor: BrowserActor): Promise<void> {
    const session = this.getSession(sessionId, actor);
    const sid = session.id;
    this.assertCanCloseOrModify(session, actor);
    if (this.closingSessions.has(sid)) return;
    this.closingSessions.add(sid);
    try {
      await this.cleanupSessionRuntime(session);
      this.repo.write(() => this.repo.deleteBrowserSession(sid));
    } finally {
      this.closingSessions.delete(sid);
    }
  }

  /** Releases runtime resources for sessions whose SQLite rows were already cascade-deleted. */
  async cleanupDeletedSessions(sessions: readonly BrowserSession[]): Promise<number> {
    if (sessions.length === 0) return 0;
    await Promise.allSettled(
      sessions.map(async (session) => {
        if (this.closingSessions.has(session.id)) return;
        this.closingSessions.add(session.id);
        try {
          await this.cleanupSessionRuntime(session);
        } finally {
          this.closingSessions.delete(session.id);
        }
      }),
    );
    return sessions.length;
  }

  async closeByWorkspace(workspaceId: string): Promise<number> {
    const actor: BrowserActor = { kind: "local-operator", actorId: "system" };
    const sessions = this.repo.browserSessions().filter((s) => s.workspaceId === workspaceId);
    const settled = await Promise.allSettled(sessions.map((s) => this.closeSession(s.id, actor)));
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  async closeByAgent(agentId: string, options: { taskOnly?: boolean } = {}): Promise<number> {
    const actor: BrowserActor = { kind: "local-operator", actorId: "system" };
    const sessions = this.repo
      .browserSessions()
      .filter((s) => s.agentId === agentId && (!options.taskOnly || s.lifecycle === "task"));
    const settled = await Promise.allSettled(sessions.map((s) => this.closeSession(s.id, actor)));
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  releaseAgentLeases(agentId: string): void {
    for (const [sessionId, active] of [...this.leases.entries()]) {
      if (active.lease.holderKind === "agent" && active.lease.holderId === agentId) {
        this.revokeLeaseInternal(sessionId);
      }
    }
  }

  async discoverDevServers(
    workspaceId: string | null | undefined,
    actor?: BrowserActor,
  ): Promise<BrowserDiscoveredServer[]> {
    let wsPath: string | null = null;
    if (workspaceId) {
      const ws = this.repo.workspace(workspaceId);
      if (ws) {
        if (
          actor?.kind === "agent" &&
          actor.agentPrincipal &&
          !this.agentWorkspaceVisible(actor.agentPrincipal, ws.id)
        ) {
          throw new BrowserError(403, "agent_scope_forbidden", "Workspace outside Agent scope");
        }
        if (
          actor?.kind === "companion_turn" &&
          actor.companionPrincipal &&
          !this.companionWorkspaceVisible(actor.companionPrincipal, ws.id)
        ) {
          throw new BrowserError(403, "companion_scope_forbidden", "Workspace outside Companion scope");
        }
        wsPath = ws.path;
      }
    }
    return this.devServers.discover(wsPath);
  }

  async shutdown(): Promise<void> {
    for (const sid of [...this.streamCleanupsBySession.keys()]) {
      this.closeSessionStreams(sid, "Host shutting down");
    }
    for (const ws of [...this.activeStreamSockets]) {
      try {
        ws.close(1001, "Host shutting down");
      } catch {}
    }
    this.activeStreamSockets.clear();
    this.streamCleanupsBySession.clear();
    this.streamTickets.clear();
    try {
      this.streamWss.close();
    } catch {}
    for (const [sid, active] of this.leases) {
      clearTimeout(active.timer);
      this.leases.delete(sid);
    }
    this.activeBackends.clear();
    this.snapshotRevisions.clear();
    this.agentActionTimestamps.clear();
    this.lastActivityBySession.clear();
    await Promise.allSettled([this.desktopBridge.shutdown(), this.headlessDriver.shutdown()]);
  }

  // ── Internal helpers ──

  private ensureAgentLease(session: BrowserSession, actor: BrowserActor): void {
    const existing = this.leases.get(session.id);
    if (existing && existing.lease.expiresAt > this.now() && existing.lease.holderId === actor.actorId) {
      return;
    }
    this.takeControl(session.id, actor);
  }

  private revokeLeaseInternal(sessionId: string, existingSession?: BrowserSession): void {
    const active = this.leases.get(sessionId);
    if (active) {
      clearTimeout(active.timer);
      this.leases.delete(sessionId);
    }
    const session = existingSession ?? this.repo.browserSession(sessionId);
    if (!session) return;
    if (!active && session.controller.kind === "none") return;
    const handoffReverts = session.handoff?.status === "human_taking_over";
    const nextHandoff =
      handoffReverts && session.handoff ? { ...session.handoff, status: "waiting" as const } : session.handoff;
    const nextState = nextHandoff?.status === "waiting" ? "handoff_waiting" : session.url ? "ready" : "idle";
    this.repo.write(() =>
      this.repo.saveBrowserSession({
        ...session,
        state: nextState,
        controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
        handoff: nextHandoff,
        updatedAt: this.now(),
      }),
    );
  }

  private applyNavPatch(sessionId: string, patch: Partial<BrowserSession>): BrowserSession {
    const cur = this.repo.browserSession(sessionId);
    if (!cur) throw new BrowserError(404, "not_found", `Browser session ${sessionId} not found`);
    // Navigation and a driver switch may finish while a person is signing in.
    // Only the handoff lifecycle can release control.
    if (patch.handoff === undefined && patch.state !== undefined) {
      if (cur.handoff?.status === "waiting") patch.state = "handoff_waiting";
      if (cur.handoff?.status === "human_taking_over") patch.state = "human_control";
    }
    const now = this.now();
    this.lastActivityBySession.set(sessionId, now);
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof BrowserSession>) {
      const nextVal = patch[key];
      if (nextVal !== undefined && cur[key] !== nextVal) {
        changed = true;
        break;
      }
    }
    if (!changed && now - cur.lastActivityAt < NAV_PATCH_ACTIVITY_DEBOUNCE_MS) {
      return cur;
    }
    const updated: BrowserSession = {
      ...cur,
      ...patch,
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => this.repo.saveBrowserSession(updated));
    return updated;
  }

  private fallbackTitleFromUrl(url: string): string {
    try {
      return new URL(url).host.replace(/^www\./i, "") || url;
    } catch {
      return url;
    }
  }

  private agentCanAct(p: AgentPrincipal): boolean {
    if (p.readOnly) return false;
    return !isAgentDomainFenced(p.scopeFence);
  }

  private agentWorkspaceVisible(p: AgentPrincipal, workspaceId: string | null | undefined): boolean {
    if (!workspaceId) return false;
    if (this.isAgentWorkspaceVisibleFn) return this.isAgentWorkspaceVisibleFn(p, workspaceId);
    const scope = this.repo.permissionSettings?.().prefs.agentProjectScope ?? "all_projects";
    return isAgentWorkspaceVisibleInScope(
      {
        workspace: (id) => {
          const ws = this.repo.workspace(id);
          return ws
            ? { projectId: ws.projectId, gitCommonDir: ws.git?.gitCommonDir ?? null, archived: ws.archived }
            : null;
        },
        projectPersonal: (projectId) => this.repo.project(projectId)?.personal ?? null,
      },
      p,
      workspaceId,
      scope,
    );
  }

  private companionWorkspaceVisible(p: CompanionTokenPrincipal, workspaceId: string | null | undefined): boolean {
    if (!workspaceId || p.role === "delegate") return false;
    const ws = this.repo.workspace(workspaceId);
    if (!ws) return false;
    const defaultPolicy = this.repo.companionDefaults()?.defaultWorkspacePolicy ?? "all_workspaces";
    return (
      resolveCompanionWorkspaceAccess(
        p.workspaceGrants,
        { workspaceId: ws.id, projectId: ws.projectId },
        defaultPolicy,
      ) !== "none"
    );
  }

  private assertCanObserve(actor: BrowserActor): void {
    if (actor.kind === "device" && (!actor.deviceGrant || !actor.deviceGrant.capabilities.includes("read"))) {
      throw new BrowserError(403, "forbidden", "Device grant lacks read capability");
    }
    if (actor.kind === "agent" && !actor.agentPrincipal) {
      throw new BrowserError(403, "agent_scope_forbidden", "Missing Agent identity for browser observation");
    }
    if (actor.kind === "companion_turn" && (!actor.companionPrincipal || actor.companionPrincipal.role !== "main")) {
      throw new BrowserError(403, "companion_scope_forbidden", "Browser observation requires a Companion Main turn");
    }
  }

  private assertHandoffResolved(session: BrowserSession): void {
    if (
      session.state === "handoff_waiting" ||
      session.handoff?.status === "waiting" ||
      session.handoff?.status === "human_taking_over"
    ) {
      throw new BrowserError(403, "handoff_waiting", "Browser session is waiting for human handoff resolution");
    }
  }

  private assertCanAct(actor: BrowserActor): void {
    if (actor.kind === "device" && (!actor.deviceGrant || !actor.deviceGrant.capabilities.includes("operate"))) {
      throw new BrowserError(403, "forbidden", "Device grant lacks operate capability");
    }
    if (actor.kind === "agent" && (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal))) {
      throw new BrowserError(403, "agent_scope_forbidden", "Browser actions are blocked in read-only or fenced mode");
    }
    if (
      actor.kind === "companion_turn" &&
      (!actor.companionPrincipal ||
        actor.companionPrincipal.role !== "main" ||
        isCompanionPrincipalReadOnly(actor.companionPrincipal))
    ) {
      throw new BrowserError(
        403,
        "companion_scope_forbidden",
        "Browser actions require a writable Companion Main turn",
      );
    }
  }

  private assertSessionVisible(session: BrowserSession, actor: BrowserActor): void {
    this.assertCanObserve(actor);
    if (actor.kind === "device" && actor.deviceGrant) {
      if (
        session.workspaceId &&
        actor.deviceGrant.scope === "selected_workspaces" &&
        !actor.deviceGrant.workspaceIds.includes(session.workspaceId)
      ) {
        throw new BrowserError(403, "forbidden", "Browser session workspace outside device grant");
      }
    }
    if (actor.kind === "agent" && actor.agentPrincipal) {
      if (
        session.agentId !== actor.agentPrincipal.agentId &&
        !this.agentWorkspaceVisible(actor.agentPrincipal, session.workspaceId)
      ) {
        throw new BrowserError(403, "agent_scope_forbidden", "Browser session outside Agent scope");
      }
    }
    if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      const companionActorId = `companion:${actor.companionPrincipal.companionId}`;
      if (
        session.agentId !== companionActorId &&
        !this.companionWorkspaceVisible(actor.companionPrincipal, session.workspaceId)
      ) {
        throw new BrowserError(403, "companion_scope_forbidden", "Browser session outside Companion scope");
      }
    }
  }

  private assertCanCloseOrModify(session: BrowserSession, actor: BrowserActor): void {
    this.assertSessionVisible(session, actor);
    this.assertCanAct(actor);
    if (isAutonomousBrowserActor(actor)) {
      const actorId = autonomousBrowserActorId(actor);
      const owns = actorId !== null && session.agentId === actorId;
      if (!owns && session.ownerKind !== "agent") {
        throw new BrowserError(
          403,
          "not_owner",
          "Agents and Companions can only close or modify their own Browser sessions",
        );
      }
    }
  }

  private enforceAutonomousRateLimit(actor: BrowserActor): void {
    const key = autonomousBrowserActorId(actor);
    if (!key) return;
    const limit = 120;
    const now = this.now();
    const cutoff = now - RATE_WINDOW_MS;
    if (this.agentActionTimestamps.size > 256) {
      for (const [k, tsList] of this.agentActionTimestamps) {
        const lastTs = tsList.at(-1);
        if (lastTs === undefined || lastTs <= cutoff) {
          this.agentActionTimestamps.delete(k);
        }
      }
    }
    const list = (this.agentActionTimestamps.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= limit) {
      if (list.length > 0) this.agentActionTimestamps.set(key, list);
      else this.agentActionTimestamps.delete(key);
      throw new BrowserError(429, "rate_limited", `Browser action rate limit exceeded (${limit}/min)`);
    }
    list.push(now);
    this.agentActionTimestamps.set(key, list);
  }
}
