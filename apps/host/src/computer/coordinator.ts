// Sole Host authority for Computer Control V2: session lifecycle, single-writer input leases
// with human preemption, disconnect & input_unknown revocation, Agent safety fence + auto-handoff,
// emergency stop, and durable SQLite persistence + audit logging.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  agentCursorIdleMs,
  agentCursorLabel,
  type CompanionTokenPrincipal,
  type ComputerActionObserveResult,
  type ComputerAttachBrowserResult,
  type ComputerAuditEvent,
  type ComputerControlEnvelope,
  type ComputerCurtainResult,
  type ComputerDisplayLaunchResult,
  type ComputerDisplayWindow,
  type ComputerFileTransferRecord,
  type ComputerFrameAnchor,
  type ComputerHandoffKind,
  type ComputerHandoffState,
  type ComputerInputAction,
  type ComputerInputLease,
  type ComputerInputResult,
  type ComputerIsolationMode,
  type ComputerLiveAnnotation,
  type ComputerLiveCredentialsStatus,
  type ComputerLiveCredentialsUpdateRequest,
  type ComputerLiveInstruction,
  type ComputerLiveModeTransferRequest,
  type ComputerLiveOverlayUpsertRequest,
  type ComputerLiveRunnerStartRequest,
  type ComputerLiveRunnerStatus,
  type ComputerLiveSubMode,
  type ComputerLoopTelemetryEntry,
  type ComputerObserveAfterOptions,
  type ComputerPendingApproval,
  type ComputerQualityPreset,
  type ComputerRecordingOptions,
  ComputerRecordingStats,
  type ComputerSession,
  type ComputerSessionMode,
  type ComputerSettings,
  type ComputerTarget,
  ComputerVisionCaptureMetrics,
  type CursorPoseAction,
  DEFAULT_SENSITIVE_APP_BLOCKLIST,
  type DeviceGrant,
  isCompanionPrincipalReadOnly,
  type RuntimeSessionLifecycle,
  type RuntimeSessionOwnerKind,
  resolveCompanionWorkspaceAccess,
} from "@ramulus/core";
import {
  type AgentPrincipal,
  isAgentDomainFenced,
  isAgentWorkspaceVisibleInScope,
} from "../application/agents/access.ts";
import type { CommandStore } from "../application/ports.ts";
import { computerPermissionsGuidance } from "../extensions/computer.ts";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { newId } from "../util/ids.ts";
import { VoiceActivityDetector } from "../voice/vad.ts";
import {
  type AgentToolContentBlock,
  type AgentToolResult,
  type DaemonHelloInfo,
  type DaemonMediaAuditBatchNotify,
  type DaemonPermissionsStatus,
  type DaemonPhysicalPreemptNotify,
  IpcRpcError,
  type PersistentIpcClient,
} from "./ipc-client.ts";
import { visibleLiveControls } from "./live-context.ts";
import { ComputerLiveCredentialsStore } from "./live-credentials.ts";
import { ComputerLiveRunnerManager, type LiveRealtimeAdapterFactory } from "./live-runner.ts";
import {
  type ComputerLoopTelemetryQueryResult,
  ComputerLoopTelemetryStore,
  summarizeComputerLoopTelemetry,
} from "./telemetry.ts";

function sameComputerSurface(left: ComputerTarget, right: ComputerTarget): boolean {
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.pid === right.pid &&
    left.windowId === right.windowId &&
    (left.kind === "window" || left.displayId === right.displayId)
  );
}

function sameComputerGeometry(left: ComputerTarget, right: ComputerTarget): boolean {
  return (
    left.geometryEpoch === right.geometryEpoch &&
    left.pixelScale === right.pixelScale &&
    left.bounds.x === right.bounds.x &&
    left.bounds.y === right.bounds.y &&
    left.bounds.width === right.bounds.width &&
    left.bounds.height === right.bounds.height
  );
}

export class ComputerError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 500 | 503;
  readonly code: string;
  readonly detail: Record<string, unknown> | undefined;
  readonly nextAction: Record<string, unknown> | string | undefined;

  constructor(
    status: ComputerError["status"],
    code: string,
    message: string,
    detail?: Record<string, unknown>,
    nextAction?: Record<string, unknown> | string,
  ) {
    super(message);
    this.name = "ComputerError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.nextAction = nextAction;
  }
}

export function computerCaptureSize(
  { width, height }: ComputerTarget["bounds"],
  preset: ComputerQualityPreset,
  pixelScale = 1,
) {
  if (width < 64 || height < 64) return {};
  // Preserve native HiDPI Retina crispness in `auto`, `smooth`, and `sharp`
  // (up to 2880x1800 in auto/smooth so 1440x900 @2x maps 1:1 without fractional blur,
  // and up to 3840x2400 in sharp for 4K/16" Retina displays). Only `saver` caps to 1x.
  const highResolution = preset !== "saver";
  const capWidth = preset === "sharp" ? 3840 : preset === "saver" ? 1280 : 2880;
  const capHeight = preset === "sharp" ? 2400 : preset === "saver" ? 800 : 1800;
  const scale = Math.min(highResolution ? pixelScale : 1, capWidth / width, capHeight / height);
  return {
    maxWidth: Math.max(64, Math.round(width * scale) & ~1),
    maxHeight: Math.max(64, Math.round(height * scale) & ~1),
  };
}

export interface ComputerStreamRate {
  maxFps: number;
  maxBitrateBps: number;
}

export function computerStreamRate(preset: ComputerQualityPreset, settings: ComputerSettings): ComputerStreamRate {
  const maxBitrateBps = Math.round(settings.advanced.maxBitrateMbps * 1_000_000);
  switch (preset) {
    case "smooth":
      return { maxFps: 120, maxBitrateBps: Math.min(maxBitrateBps, 24_000_000) };
    case "saver":
      return { maxFps: 15, maxBitrateBps: Math.min(maxBitrateBps, 1_500_000) };
    case "sharp":
      return { maxFps: settings.streaming.maxFps, maxBitrateBps: Math.min(maxBitrateBps, 24_000_000) };
    default:
      return { maxFps: settings.streaming.maxFps, maxBitrateBps };
  }
}

type StreamLimit = Partial<ComputerStreamRate> & { muteAudio?: boolean };

interface SessionStream {
  id: string;
  requiresH264: boolean;
  rate: ComputerStreamRate;
  limit: StreamLimit | null;
  audioEnabled: boolean;
  pending: Promise<void>;
  queuedParams: Record<string, unknown> | null;
  flushing: boolean;
}

// Only the Studio service may request private sidecars. Do not accept these on legacy HTTP requests.
interface StudioRecordingOptions extends ComputerRecordingOptions {
  studio?: {
    microphone: boolean;
    system_audio: boolean;
    application_audio?: boolean;
    excluded_window_ids?: number[];
    cursor_events: boolean;
    hide_cursor: boolean;
    region?: { x: number; y: number; width: number; height: number };
  };
}
export interface ComputerActor {
  kind: "local-operator" | "browser" | "device" | "agent" | "companion_turn";
  actorId: string;
  /** Host-internal only. The human who starts Live never lends the model a human lease. */
  liveModel?: { sessionId: string; targetId: string; pid: number | null; windowId: number | null };
  deviceGrant?: DeviceGrant | null;
  agentPrincipal?: AgentPrincipal | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
}

function isAutonomousComputerActor(actor: ComputerActor): boolean {
  return !!actor.liveModel || actor.kind === "agent" || actor.kind === "companion_turn";
}

function autonomousComputerActorId(actor: ComputerActor): string | null {
  if (actor.kind === "agent") return actor.agentPrincipal?.agentId ?? null;
  if (actor.kind === "companion_turn")
    return actor.companionPrincipal ? `companion:${actor.companionPrincipal.companionId}` : null;
  return null;
}

export interface ComputerCoordinatorOptions {
  repo: CommandStore;
  ipc: PersistentIpcClient;
  dataDir?: string | null | undefined;
  platform?: NodeJS.Platform;
  arch?: string;
  isAgentWorkspaceVisible?: (principal: AgentPrincipal, workspaceId: string) => boolean;
  now?: () => number;
  ensureDaemon?: (signal?: AbortSignal) => Promise<boolean>;
  probeFallback?: (
    signal: AbortSignal,
    options?: { fresh?: boolean },
  ) => Promise<{
    status: "ready" | "permissions-required" | "not-installed" | "unavailable" | "unsupported";
    version: string | null;
    message: string | null;
  }>;
  onAgentActivity?: (event: {
    session: ComputerSession;
    agentId: string;
    actionSummary: string;
    actionDelta: number;
  }) => void;
  liveAdapterFactory?: LiveRealtimeAdapterFactory | undefined;
  liveCredentialsEnv?: NodeJS.ProcessEnv | undefined;
  liveCredentialsEnvFilePath?: string | null | undefined;
}

const DEFAULT_LEASE_TTL_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const PASSWORD_ROLES = new Set(["axsecuretextfield", "securetextfield", "password", "uia_password"]);
const SENSITIVE_ERROR_CODES = new Set(["password_field", "sensitive_dialog", "secure_text_field"]);
const UNKNOWN_INPUT_CODES = new Set(["input_unknown", "outcome_unknown"]);

interface ActiveLease {
  lease: ComputerInputLease;
  cursor?: { actorId: string; label: string };
  timer: NodeJS.Timeout;
  connectionId: string | null;
  deviceGrantId: string | null;
}

function isSensitiveAppMatch(target: ComputerTarget, appPattern: string): boolean {
  const needle = appPattern.trim().toLowerCase();
  if (!needle) return false;
  const app = (target.appName ?? "").toLowerCase();
  const label = target.label.toLowerCase();
  return app === needle || app.includes(needle) || label.includes(needle);
}

function needsReview(label: string): boolean {
  return /\b(send|publish|pay|purchase|buy|delete|erase|transfer|submit|confirm order)\b|发送|发布|支付|购买|删除|清空|转账|提交/iu.test(
    label,
  );
}

function isPasswordFieldError(err: unknown): boolean {
  if (err instanceof IpcRpcError) {
    if (err.rpcCode && SENSITIVE_ERROR_CODES.has(err.rpcCode)) return true;
    const msg = err.message.toLowerCase();
    if (msg.includes("password") || msg.includes("securetextfield")) return true;
  }
  return false;
}

function isUnknownInputError(err: unknown): boolean {
  if (err instanceof IpcRpcError) {
    if (err.rpcCode && UNKNOWN_INPUT_CODES.has(err.rpcCode)) return true;
    if (err.message.toLowerCase().includes("input_unknown")) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapAgentToolResult(
  raw: unknown,
  toolName: string,
): {
  structured: Record<string, unknown>;
  content: AgentToolContentBlock[];
  text: string;
} {
  const envelope = isPlainRecord(raw) ? (raw as AgentToolResult) : {};
  const content = Array.isArray(envelope.content) ? envelope.content : [];
  const text = content
    .filter((b): b is AgentToolContentBlock & { text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();

  let structured: Record<string, unknown>;
  if (isPlainRecord(envelope.structuredContent)) {
    structured = envelope.structuredContent;
  } else if (isPlainRecord(raw)) {
    structured = raw;
  } else {
    structured = {};
  }

  if (envelope.isError === true) {
    const nestedError = isPlainRecord(structured.error) ? structured.error : undefined;
    const nestedRefusal = isPlainRecord(structured.refusal) ? structured.refusal : undefined;
    const code =
      (typeof structured.code === "string" ? structured.code : undefined) ??
      (typeof nestedError?.code === "string" ? nestedError.code : undefined) ??
      (typeof nestedRefusal?.code === "string" ? nestedRefusal.code : undefined);
    const reason =
      (typeof structured.reason === "string" ? structured.reason : undefined) ??
      (typeof nestedError?.reason === "string" ? nestedError.reason : undefined);
    const suggestion =
      typeof structured.suggestion === "string" && structured.suggestion.trim().length > 0
        ? structured.suggestion.trim()
        : undefined;
    const message =
      text ||
      (typeof structured.detail === "string" ? structured.detail : undefined) ||
      (typeof structured.message === "string" ? structured.message : undefined) ||
      `${toolName} tool returned an error`;

    if (
      (code && SENSITIVE_ERROR_CODES.has(code)) ||
      message.toLowerCase().includes("password") ||
      message.toLowerCase().includes("securetextfield")
    ) {
      throw new IpcRpcError(-32000, message, { ...structured, code: code ?? "password_field" });
    }
    if ((code && UNKNOWN_INPUT_CODES.has(code)) || message.toLowerCase().includes("input_unknown")) {
      throw new IpcRpcError(-32000, message, { ...structured, code: code ?? "input_unknown" });
    }
    if (code === "window_id_not_found" || code === "target_lost" || code === "window_not_found") {
      throw new ComputerError(410, "target_lost", message, structured);
    }
    if (code === "stale_frame_nack") {
      throw new ComputerError(409, "stale_frame_nack", message, structured);
    }
    if (code === "physical_preempt") {
      throw new ComputerError(409, "physical_preempt", message, structured);
    }
    if (code === "stale_epoch" || code === "stale_frame" || code === "stale_snapshot") {
      throw new ComputerError(409, "stale_epoch", message, structured);
    }
    if (code === "user_busy") {
      throw new ComputerError(409, "user_busy", message, structured, {
        summary: suggestion ?? "The user is actively using the mouse or keyboard; wait briefly and retry.",
      });
    }
    if (code === "app_unresponsive" || reason === "app_unresponsive") {
      throw new ComputerError(503, "app_unresponsive", message, structured, {
        summary:
          suggestion ??
          "The target app stopped answering Accessibility requests; wait briefly or check whether a dialog is blocking it before retrying.",
      });
    }
    if (code === "direct_capture_consent_unreadable") {
      throw new ComputerError(503, "direct_capture_consent_unreadable", message, structured, {
        summary:
          suggestion ??
          "Reading macOS Screen Recording consent timed out; retry inspect or restart the Computer daemon if capture remains blocked.",
      });
    }
    if (
      code === "background_unavailable" &&
      (reason === "popup_menu_would_raise_window" || reason === "context_menu_would_raise_window")
    ) {
      throw new ComputerError(409, code, message, structured, {
        summary:
          suggestion ??
          (reason === "popup_menu_would_raise_window"
            ? "Opening this popup menu in the background would flash over the user's window; prefer set_value or human handoff."
            : "Opening a context menu in the background would flash over the user's window; prefer invoke_menu, a keyboard shortcut, or human handoff."),
      });
    }
    throw new ComputerError(400, code ?? "tool_error", message, structured);
  }

  return { structured, content, text };
}

type ProbeFallbackResult = {
  status: "ready" | "permissions-required" | "not-installed" | "unavailable" | "unsupported";
  version: string | null;
  message: string | null;
};

const PROBE_FALLBACK_TTL_MS = 5_000;
const TARGETS_CACHE_TTL_MS = 800;
const PERMISSIONS_CACHE_TTL_MS = 2_000;
const DEFAULT_COMPUTER_TASK_IDLE_CLOSE_MS = 30 * 60_000;
const DEFAULT_COMPUTER_UNOWNED_TASK_IDLE_CLOSE_MS = 15 * 60_000;
const MAX_COMPUTER_STREAM_FPS = 120;
const MIN_COMPUTER_STREAM_BITRATE_BPS = 100_000;

function matchElementText(item: unknown, needle: string): boolean {
  if (!needle) return true;
  if (typeof item === "string") return item.toLowerCase().includes(needle);
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  for (const key of [
    "title",
    "label",
    "name",
    "value",
    "role",
    "subrole",
    "token",
    "element_token",
    "text",
    "summary",
  ]) {
    const v = rec[key];
    if (typeof v === "string" && v.toLowerCase().includes(needle)) return true;
  }
  return false;
}

interface LiveInputBody {
  leaseId?: string;
  action: ComputerInputAction;
  preserveHostPointer?: boolean | undefined;
  observeAfter?: ComputerObserveAfterOptions | undefined;
  observedFrameSeq?: number | undefined;
  expectedGeometryEpoch?: number | undefined;
}

interface SemanticAction {
  token: string;
  op: string;
  value?: string;
  menuPath?: string;
  geometryEpoch?: number;
  observeAfter?: ComputerObserveAfterOptions;
  observedFrameSeq?: number;
  expectedGeometryEpoch?: number;
}

interface InspectRead {
  scope: string;
  baseline?: { revision: number; snapshotId: string };
}

interface EmergencyStopAttempt {
  sessionId: string;
  reason: string | undefined;
  targets: ReadonlySet<string>;
  superseded: boolean;
  result: Promise<boolean>;
}

interface ComputerMediaCloser {
  closeSession(sessionId: string, reason?: string): void | Promise<boolean>;
}

export class ComputerCoordinator {
  readonly repo: CommandStore;
  readonly ipc: PersistentIpcClient;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly now: () => number;
  private readonly ensureDaemon: ComputerCoordinatorOptions["ensureDaemon"];
  private readonly probeFallback: ComputerCoordinatorOptions["probeFallback"];
  private readonly onAgentActivity: ComputerCoordinatorOptions["onAgentActivity"];
  private readonly isAgentWorkspaceVisibleFn: ((principal: AgentPrincipal, workspaceId: string) => boolean) | undefined;
  private readonly probeCache: CachedFetcher<string, ProbeFallbackResult>;
  private readonly targetsCache: CachedFetcher<string, ComputerTarget[]>;
  private readonly permissionsCache: CachedFetcher<string, DaemonPermissionsStatus>;
  private cachedSettings: ComputerSettings | null = null;
  private cachedSensitivePatterns: string[] | null = null;
  private mediaBroker: ComputerMediaCloser | null = null;
  private readonly unsubscribeRepo: (() => void) | null = null;

  private readonly leases = new Map<string, ActiveLease>();
  private readonly leaseSyncs = new Map<string, Set<Promise<boolean>>>();
  private readonly inFlightControllers = new Map<string, Set<AbortController>>();
  private readonly agentActionTimestamps = new Map<string, number[]>();
  private readonly inspectRevisions = new Map<string, number>();
  private readonly inspectReads = new Map<string, InspectRead>();
  private readonly sensitiveTokensBySession = new Map<string, Set<string>>();
  private readonly reviewTokensBySession = new Map<string, Set<string>>();
  private readonly secureFocus = new Set<string>();
  // The daemon owns one recorder. Serialize changes across sessions and let
  // session teardown wait for a pending start.
  private activeRecording: {
    sessionId: string;
    outputDir: string;
    desiredMp4Path: string | null;
    targeted: boolean;
  } | null = null;
  private recordingOperation: { sessionId: string; result: Promise<unknown> } | null = null;
  private readonly sessionStreams = new Map<string, SessionStream>();
  private readonly sessionCache = new Map<string, ComputerSession>();
  private readonly sessionAuditRing = new Map<string, ComputerAuditEvent[]>();
  private readonly sessionFiles = new Map<string, ComputerFileTransferRecord[]>();
  private readonly liveAnnotations = new Map<string, (ComputerLiveAnnotation & { automatic: boolean })[]>();
  private readonly latestFrameAnchors = new Map<string, ComputerFrameAnchor & { retired?: true }>();
  private readonly lastLiveAction = new Map<string, number>();
  private readonly telemetry: ComputerLoopTelemetryStore;
  readonly liveCredentials: ComputerLiveCredentialsStore;
  readonly liveRunner: ComputerLiveRunnerManager;
  private readonly liveStatusListeners = new Map<string, (status: ComputerLiveRunnerStatus) => void>();
  private readonly liveStarts = new Map<string, AbortController>();
  private readonly lastActivityBySession = new Map<string, number>();
  private readonly closingSessions = new Set<string>();
  /** Same-request redelivery must not stop a different set of sessions after a resume. */
  private readonly emergencyStops = new Map<string, EmergencyStopAttempt>();
  private readonly stoppingSessions = new Map<string, Promise<boolean>>();
  private readonly pendingApprovals = new Map<
    string,
    {
      approval: ComputerPendingApproval;
      resolve: (decision: "approve" | "deny" | "takeover") => void;
      timer: NodeJS.Timeout;
      cleanupAbort: () => void;
    }
  >();
  private readonly pendingHumanAudits: Array<{
    sessionId: string;
    actor: ComputerActor;
    eventType: string;
    targetId: string | null;
    detail: Record<string, unknown>;
    outcome: ComputerAuditEvent["outcome"];
  }> = [];
  private humanAuditTimer: NodeJS.Timeout | null = null;
  private lastBgConnectAt = 0;
  private closed = false;

  private readonly onTargetsChangedListener = ({
    targets,
    geometryEpoch,
  }: {
    targets: ComputerTarget[];
    geometryEpoch: number;
  }) => {
    this.targetsCache.clear();
    this.onTargetsChanged(targets, geometryEpoch);
  };

  private readonly onPermissionsChangedListener = (permissions?: DaemonPermissionsStatus) => {
    this.inspectReads.clear();
    this.permissionsCache.clear();
    if (this.closed || this.platform !== "darwin" || !permissions) return;
    if (permissions.screen_recording === false || permissions.accessibility === false) {
      this.retireLiveSessions({ kind: "local-operator", actorId: "system" }, "permission_revoked");
    }
  };

  private readonly onPhysicalPreemptListener = (ev: DaemonPhysicalPreemptNotify) => {
    if (this.closed) return;
    const reason = ev.reason?.trim() || "physical_preempt";
    const systemActor: ComputerActor = { kind: "local-operator", actorId: "physical_preempt" };
    const candidates = ev.sessionId
      ? [this.repo.computerSession(ev.sessionId)].filter((s): s is ComputerSession => Boolean(s))
      : this.repo
          .computerSessions()
          .filter(
            (s) =>
              s.state !== "closed" &&
              s.state !== "stopped" &&
              s.mode === "live" &&
              (!ev.targetId || s.targetId === ev.targetId),
          );
    for (const session of candidates) {
      // The native monitor identifies the interrupted Agent by lease. A late
      // notification must not pause another share or a newer controller.
      if (ev.kind === "physical_preempt" && ev.leaseId && this.leases.get(session.id)?.lease.id !== ev.leaseId)
        continue;
      void this.triggerBargeIn(session.id, reason, systemActor).catch(() => {});
    }
  };

  private readonly onFastPathAuditBatchListener = (batch: DaemonMediaAuditBatchNotify) => {
    if (this.closed || !Array.isArray(batch?.entries)) return;
    const now = this.now();
    for (const entry of batch.entries) {
      this.touchActivity(entry.sessionId);
      // Keep sliding lease TTL alive when continuous fast-path human input arrives
      const active = this.leases.get(entry.sessionId);
      if (
        active &&
        active.lease.holderKind === "human" &&
        active.lease.id === entry.leaseId &&
        active.lease.expiresAt - now < DEFAULT_LEASE_TTL_MS / 2
      ) {
        clearTimeout(active.timer);
        const nextExpiresAt = now + DEFAULT_LEASE_TTL_MS;
        active.lease = { ...active.lease, expiresAt: nextExpiresAt };
        const nextTimer = setTimeout(() => {
          if (this.leases.get(entry.sessionId)?.lease.id === active.lease.id) {
            this.revokeLeaseInternal(entry.sessionId, { kind: "local-operator", actorId: "system" }, "lease.expired");
          }
        }, DEFAULT_LEASE_TTL_MS);
        nextTimer.unref?.();
        active.timer = nextTimer;
        const liveSession = this.repo.computerSession(entry.sessionId);
        if (liveSession && liveSession.state !== "closed") {
          this.syncHumanLeaseToRust(liveSession, active.lease, active.deviceGrantId);
        }
      }
      if (entry.outcome === "unknown") {
        this.revokeLeaseInternal(
          entry.sessionId,
          { kind: "local-operator", actorId: entry.actorId },
          "input_unknown",
          undefined,
          "unknown",
        );
      }
      const isTransient =
        entry.eventType === "input.pointer_move" ||
        entry.eventType === "input.wheel" ||
        entry.eventType === "input.key_up" ||
        entry.eventType === "input.pointer_down" ||
        entry.eventType === "input.pointer_up";
      if (!isTransient || entry.outcome !== "ok") {
        this.enqueueHumanAudit({
          sessionId: entry.sessionId,
          actor: { kind: entry.deviceGrantId ? "device" : "local-operator", actorId: entry.actorId },
          eventType: entry.eventType,
          targetId: entry.targetId,
          detail: { leaseId: entry.leaseId, fastPath: true, count: entry.count },
          outcome: entry.outcome === "error" ? "denied" : entry.outcome,
        });
      }
    }
  };

  agentCursor(sessionId: string) {
    return this.leases.get(sessionId)?.cursor;
  }

  private syncAgentCursor(sessionId: string, refreshName = false): void {
    const cursor = this.agentCursor(sessionId);
    if (!cursor) return;
    if (refreshName) {
      const session = this.getSessionFast(sessionId);
      if (session) cursor.label = agentCursorLabel(session, cursor.actorId, this.repo.agent?.(cursor.actorId));
    }
    if (!this.ipc.isConnected()) return;
    const settings = this.getSettings().cursor;
    this.ipc.notify("cursor.configure", {
      sessionId,
      presentation: {
        label: cursor.label,
        badge: settings.badge,
        float: settings.float,
        rotate: settings.rotate,
        halo: settings.halo,
        idleHideMs: agentCursorIdleMs(settings.idle),
      },
    });
  }

  private dropLease(sessionId: string): void {
    const active = this.leases.get(sessionId);
    if (!active) return;
    clearTimeout(active.timer);
    this.leases.delete(sessionId);
    if (active.cursor && this.ipc.isConnected()) {
      this.ipc.notify("cursor.configure", { sessionId, presentation: null });
    }
  }

  private isRustInputFastPathEnabled(): boolean {
    if (process.env.RAMULUS_RUST_INPUT_FASTPATH === "0") return false;
    return Boolean(
      this.ipc.isConnected() &&
        this.ipc.helloInfo()?.capabilities?.media?.inputFastPath &&
        typeof this.ipc.mediaLeaseSync === "function",
    );
  }

  private syncHumanLeaseToRust(
    session: ComputerSession,
    lease: ComputerInputLease,
    deviceGrantId: string | null,
  ): void {
    // Hard security boundary: NEVER mirror autonomous Agent or Pet leases into Rust fast-path.
    if (lease.holderKind !== "human") return;
    if (!this.isRustInputFastPathEnabled()) return;
    const pending = this.leaseSyncs.get(session.id) ?? new Set<Promise<boolean>>();
    this.leaseSyncs.set(session.id, pending);
    const sync = this.ipc
      .mediaLeaseSync(
        {
          leaseId: lease.id,
          sessionId: session.id,
          targetId: session.targetId,
          actorId: lease.holderId,
          actorKind: "human",
          deviceGrantId,
          geometryEpoch: session.target.geometryEpoch,
          expectedPid: session.target.pid,
          expectedWidth: session.target.bounds.width,
          expectedHeight: session.target.bounds.height,
          expiresAtMs: lease.expiresAt,
        },
        AbortSignal.timeout(1_500),
      )
      .then(
        (r) => r.synced && r.leaseId === lease.id,
        () => false,
      )
      .then(async (synced) => {
        if (this.leases.get(session.id)?.lease.id === lease.id) return synced;
        // A delayed sync can finish after the first revoke. Target only its old
        // lease so a manual resume cannot lose a newly issued lease.
        const stopped = this.getSessionFast(session.id)?.state === "stopped";
        const revoked = await this.revokeLeaseInRust({
          sessionId: session.id,
          leaseId: lease.id,
          reason: stopped ? "emergency_stop" : "lease_superseded",
        });
        return Boolean(synced && revoked);
      })
      .catch(() => false)
      .finally(() => {
        pending.delete(sync);
        if (!pending.size) this.leaseSyncs.delete(session.id);
      });
    pending.add(sync);
  }

  private async revokeLeaseInRust(params: {
    sessionId?: string;
    leaseId?: string;
    deviceGrantId?: string;
    reason: string;
  }): Promise<boolean> {
    if (!this.ipc.isConnected()) return false;
    if (!this.ipc.helloInfo()?.capabilities?.media?.inputFastPath) return true;
    try {
      const result = await this.ipc.mediaLeaseRevoke(params, AbortSignal.timeout(1_500));
      // A second revoke can legitimately find no remaining leases.
      return result.revoked === true || result.revokedCount === 0;
    } catch {
      return false;
    }
  }

  private privacySync: Promise<boolean> | null = null;
  private syncBlackoutToDaemon(settings: ComputerSettings): void {
    if (!this.ipc.isConnected() || typeof this.ipc.privacyBlackoutSync !== "function") return;
    const previous = this.privacySync;
    const sync = async () =>
      this.ipc
        .privacyBlackoutSync(
          {
            blackoutMode: settings.live.blackoutMode,
            sensitiveAppBlocklist: this.getBaseSensitivePatterns(settings),
            customRedactedRects: settings.live.customRedactedRects,
          },
          AbortSignal.timeout(2_000),
        )
        .then((result) => result?.ok !== false)
        .catch((err) => err instanceof IpcRpcError && err.code === -32601 && !settings.live.customRedactedRects.length);
    this.privacySync = previous ? previous.then(sync, sync) : sync();
  }

  private async ensureLivePrivacy(signal?: AbortSignal): Promise<void> {
    if (!this.privacySync) this.syncBlackoutToDaemon(this.getSettings());
    const pending = this.privacySync;
    if (pending && !(await pending)) {
      if (this.privacySync === pending) this.privacySync = null;
      throw new ComputerError(503, "privacy_sync_failed", "Unable to confirm screen privacy settings.");
    }
    signal?.throwIfAborted();
    if (this.privacySync !== pending)
      throw new ComputerError(409, "privacy_changed", "Screen privacy settings changed.");
  }

  private readonly onDamageListener = (event: { targetId: string; geometryEpoch: number }) => {
    if (event?.targetId) this.liveRunner.notifyDamage(event.targetId, event.geometryEpoch);
  };

  private readonly onIpcConnectedListener = () => {
    if (this.closed) return;
    this.targetsCache.clear();
    this.permissionsCache.clear();
    this.inspectReads.clear();
    this.syncBlackoutToDaemon(this.getSettings());
    for (const sessionId of this.leases.keys()) this.syncAgentCursor(sessionId);
    if (typeof this.ipc.subscribeTargets === "function") {
      void this.ipc
        .subscribeTargets(AbortSignal.timeout(3_000))
        .then((res) => {
          if (res.targets.length > 0) this.onTargetsChanged(res.targets, res.geometryEpoch);
        })
        .catch(() => {});
    }
  };

  private ipcGeneration = 0;
  private readonly onIpcDisconnectedListener = () => {
    this.inspectReads.clear();
    this.ipcGeneration++;
    this.privacySync = null;
    if (!this.closed) this.retireLiveSessions({ kind: "local-operator", actorId: "system" }, "daemon_disconnected");
    this.targetsCache.clear();
    this.permissionsCache.clear();
    this.sessionStreams.clear();
    this.sessionCache.clear();
    this.activeRecording = null;
    const systemActor: ComputerActor = { kind: "local-operator", actorId: "system" };
    for (const sessionId of [...this.leases.keys()]) {
      this.revokeLeaseInternal(sessionId, systemActor, "lease.daemon_disconnected");
    }
    if (!this.closed) {
      const now = this.now();
      for (const session of this.repo.computerSessions()) {
        if (session.state !== "closed" && (session.recordingPath !== null || session.transport !== "none")) {
          this.repo.write(() =>
            this.repo.saveComputerSession({
              ...session,
              recordingPath: null,
              transport: "none",
              updatedAt: now,
            }),
          );
        }
      }
    }
  };

  constructor(options: ComputerCoordinatorOptions) {
    this.repo = options.repo;
    this.ipc = options.ipc;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.now = options.now ?? Date.now;
    this.ensureDaemon = options.ensureDaemon;
    this.probeFallback = options.probeFallback;
    this.onAgentActivity = options.onAgentActivity;
    this.isAgentWorkspaceVisibleFn = options.isAgentWorkspaceVisible;
    const repoDbName = (options.repo as { db?: { name?: unknown } }).db?.name;
    const resolvedDataDir =
      options.dataDir !== undefined
        ? options.dataDir
        : typeof repoDbName === "string" && repoDbName && repoDbName !== ":memory:"
          ? dirname(repoDbName)
          : null;
    this.telemetry = new ComputerLoopTelemetryStore({ dataDir: resolvedDataDir });
    this.liveCredentials = new ComputerLiveCredentialsStore({
      dataDir: resolvedDataDir,
      ...(options.liveCredentialsEnv !== undefined ? { env: options.liveCredentialsEnv } : {}),
      ...(options.liveCredentialsEnvFilePath !== undefined ? { envFilePath: options.liveCredentialsEnvFilePath } : {}),
    });
    this.liveRunner = new ComputerLiveRunnerManager({
      onStatusChange: (status) => this.liveStatusListeners.get(status.sessionId)?.(status),
      bridge: {
        getSession: (sessionId, actor) => this.getSession(sessionId, actor),
        getSettings: () => this.getSettings(),
        takeControl: (sessionId, actor) => this.takeControl(sessionId, actor),
        getAiVisionFrame: (sessionId, opts, actor, signal) => this.getAiVisionFrame(sessionId, opts, actor, signal),
        getLiveControls: (id, actor, signal) => this.getLiveControls(id, actor, signal),
        upsertAnnotations: (sessionId, body, actor, signal) => this.upsertAnnotations(sessionId, body, actor, signal),
        clearAnnotations: (sessionId, ids, actor, signal) => this.clearAnnotations(sessionId, ids, actor, signal),
        dispatchInput: (sessionId, body, actor, signal, onDispatch) =>
          this.dispatchInput(sessionId, body, actor, signal, onDispatch),
        act: (sessionId, input, actor, signal, onDispatch) => this.act(sessionId, input, actor, signal, onDispatch),
        transferMode: (sessionId, req, actor, signal) => this.transferMode(sessionId, req, actor, signal),
      },
      credentials: this.liveCredentials,
      ...(options.liveAdapterFactory ? { adapterFactory: options.liveAdapterFactory } : {}),
      now: this.now,
      createError: (status, code, message, detail) => new ComputerError(status, code, message, detail),
    });
    this.probeCache = new CachedFetcher<string, ProbeFallbackResult>({
      ttlMs: PROBE_FALLBACK_TTL_MS,
      maxEntries: 1,
      now: this.now,
    });
    this.targetsCache = new CachedFetcher<string, ComputerTarget[]>({
      ttlMs: TARGETS_CACHE_TTL_MS,
      maxEntries: 4,
      now: this.now,
    });
    this.permissionsCache = new CachedFetcher<string, DaemonPermissionsStatus>({
      ttlMs: PERMISSIONS_CACHE_TTL_MS,
      maxEntries: 1,
      now: this.now,
    });

    if (typeof this.repo.subscribe === "function") {
      this.unsubscribeRepo = this.repo.subscribe((ev) => {
        if (ev.type === "computer.settings.upserted") {
          this.invalidateSettingsCache();
          for (const sessionId of this.leases.keys()) this.syncAgentCursor(sessionId);
        } else if (ev.type === "computer.session.upserted") {
          const previous = this.sessionCache.get(ev.session.id);
          this.sessionCache.set(ev.session.id, ev.session);
          if (previous?.name !== ev.session.name || previous?.customTitle !== ev.session.customTitle) {
            this.syncAgentCursor(ev.session.id, true);
          }
        } else if (ev.type === "agent.upserted") {
          for (const [sessionId, active] of this.leases) {
            if (active.cursor?.actorId === ev.agent.id) {
              const session = this.getSessionFast(sessionId);
              if (session && active.cursor.label !== agentCursorLabel(session, ev.agent.id, ev.agent)) {
                this.syncAgentCursor(sessionId, true);
              }
            }
          }
        } else if (ev.type === "computer.session.removed") {
          this.sessionCache.delete(ev.sessionId);
          this.inspectReads.delete(ev.sessionId);
        }
      });
    }

    this.ipc.on("targets.changed", this.onTargetsChangedListener);
    this.ipc.on("damage.event", this.onDamageListener);
    this.ipc.on("permissions.changed", this.onPermissionsChangedListener);
    this.ipc.on("connected", this.onIpcConnectedListener);
    this.ipc.on("disconnected", this.onIpcDisconnectedListener);
    this.ipc.on("media.audit.batch", this.onFastPathAuditBatchListener);
    this.ipc.on("physical.preempt", this.onPhysicalPreemptListener);
  }

  attachMediaBroker(broker: ComputerMediaCloser): void {
    this.mediaBroker = broker;
  }

  private invalidateSettingsCache(): void {
    this.inspectReads.clear();
    this.cachedSettings = null;
    this.cachedSensitivePatterns = null;
  }

  private getBaseSensitivePatterns(settings: ComputerSettings): readonly string[] {
    if (this.cachedSensitivePatterns) return this.cachedSensitivePatterns;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of [...DEFAULT_SENSITIVE_APP_BLOCKLIST, ...settings.safety.sensitiveAppBlocklist]) {
      const normalized = raw.trim().toLowerCase();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    this.cachedSensitivePatterns = out;
    return out;
  }

  private touchActivity(sessionId: string): void {
    this.lastActivityBySession.set(sessionId, this.now());
  }

  private emitAgentActivity(
    session: ComputerSession,
    actor: ComputerActor,
    actionSummary: string,
    actionDelta = 1,
  ): void {
    const agentId = actor.kind === "agent" ? (actor.agentPrincipal?.agentId ?? session.agentId) : session.agentId;
    if (!agentId) return;
    try {
      this.onAgentActivity?.({ session, agentId, actionSummary, actionDelta });
    } catch {
      // Best-effort live thread card projection.
    }
  }

  /**
   * Reconciles persisted SQLite `computer_sessions` after a Host restart so stale leases,
   * transports, recordings, orphaned task sessions, and dead handoffs never survive as zombies.
   */
  recover(options: { activeAgentIds?: ReadonlySet<string> } = {}): {
    recovered: number;
    pruned: number;
  } {
    const now = this.now();
    const activeAgents = options.activeAgentIds ?? new Set<string>();
    const sessions = this.repo.computerSessions();
    let recovered = 0;
    let pruned = 0;

    for (const session of sessions) {
      if (session.state === "closed") {
        void this.mediaBroker?.closeSession(session.id);
        this.repo.write(() => this.repo.deleteComputerSession(session.id));
        pruned += 1;
        continue;
      }
      // Reap ephemeral task sessions whose owning agent is no longer active across restart.
      if (session.lifecycle === "task" && (!session.agentId || !activeAgents.has(session.agentId))) {
        void this.mediaBroker?.closeSession(session.id);
        this.repo.write(() => this.repo.deleteComputerSession(session.id));
        pruned += 1;
        continue;
      }

      const hadStaleLease = session.controller.kind !== "none" || session.controller.leaseId !== null;
      const hadStaleTransport = session.transport !== "none";
      const hadStaleRecording = session.recordingPath !== null;
      const hadStaleApproval = session.pendingApproval != null;
      let nextState = session.state;
      let nextHandoff = session.handoff;

      if (nextState === "agent_acting" || nextState === "human_control") {
        nextState = "observing";
      }
      if (nextState === "handoff_waiting" && (!session.agentId || !activeAgents.has(session.agentId))) {
        nextState = "observing";
        if (nextHandoff && (nextHandoff.status === "waiting" || nextHandoff.status === "human_taking_over")) {
          nextHandoff = {
            ...nextHandoff,
            status: "cancelled",
            resolvedAt: now,
            resolutionNote: "Host restarted while handoff was pending",
          };
        }
      }

      if (
        hadStaleLease ||
        hadStaleTransport ||
        hadStaleRecording ||
        hadStaleApproval ||
        nextState !== session.state ||
        nextHandoff !== session.handoff
      ) {
        this.repo.write(() =>
          this.repo.saveComputerSession({
            ...session,
            state: nextState,
            controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
            transport: "none",
            recordingPath: null,
            pendingApproval: null,
            handoff: nextHandoff,
            updatedAt: now,
          }),
        );
        recovered += 1;
      }
    }

    return { recovered, pruned };
  }

  /** Periodically reaps idle task-lifecycle Computer sessions whose owning Agent/Companion is no longer running. */
  async sweepIdleSessions(
    options: { activeAgentIds?: ReadonlySet<string>; taskCloseAfterMs?: number } = {},
  ): Promise<{ closed: number }> {
    const now = this.now();
    const activeAgents = options.activeAgentIds ?? new Set<string>();
    const taskCloseAfterMs = options.taskCloseAfterMs ?? DEFAULT_COMPUTER_TASK_IDLE_CLOSE_MS;
    const systemActor: ComputerActor = { kind: "local-operator", actorId: "system" };
    let closed = 0;
    for (const s of this.repo.computerSessions()) {
      if (s.state === "closed" || this.closingSessions.has(s.id)) continue;
      if (s.lifecycle !== "task") continue;
      if (s.agentId && activeAgents.has(s.agentId)) continue;
      if (this.leases.has(s.id) || this.sessionStreams.has(s.id) || this.pendingApprovals.has(s.id)) continue;
      if (s.recordingPath !== null || s.state === "handoff_waiting") continue;
      const lastActivity = Math.max(s.lastActivityAt ?? s.updatedAt, this.lastActivityBySession.get(s.id) ?? 0);
      const threshold =
        !s.agentId || s.agentId.startsWith("companion:")
          ? Math.min(taskCloseAfterMs, DEFAULT_COMPUTER_UNOWNED_TASK_IDLE_CLOSE_MS)
          : taskCloseAfterMs;
      if (now - lastActivity >= threshold) {
        await this.closeSession(s.id, systemActor).catch(() => {});
        closed += 1;
      }
    }
    return { closed };
  }

  private onTargetsChanged(targets: readonly ComputerTarget[], geometryEpoch: number): void {
    if (this.closed) return;
    this.targetsCache.clear();
    const byId = new Map(targets.map((t) => [t.id, t]));
    const existing = this.repo.computerSessions();
    for (const session of existing) {
      if (session.state === "closed") continue;
      const updatedTarget = byId.get(session.targetId);
      if (
        updatedTarget &&
        sameComputerSurface(session.target, updatedTarget) &&
        !sameComputerGeometry(session.target, updatedTarget)
      ) {
        const next: ComputerSession = {
          ...session,
          target: { ...updatedTarget, geometryEpoch: updatedTarget.geometryEpoch || geometryEpoch },
          updatedAt: this.now(),
        };
        this.latestFrameAnchors.delete(session.id);
        this.repo.write(() => this.repo.saveComputerSession(next));
        const active = this.leases.get(session.id);
        if (active && active.lease.holderKind === "human") {
          this.syncHumanLeaseToRust(next, active.lease, active.deviceGrantId);
        }
      }
    }
  }

  getSettings(): ComputerSettings {
    if (!this.cachedSettings) {
      this.cachedSettings = this.repo.computerSettings();
      this.cachedSensitivePatterns = null;
    }
    return this.cachedSettings;
  }

  updateSettings(settings: ComputerSettings, actor: ComputerActor): ComputerSettings {
    this.assertHumanOnly(actor, "Computer settings can only be changed by a human operator");
    if (actor.kind === "device") {
      throw new ComputerError(403, "forbidden", "Computer settings can only be changed by the local operator");
    }
    const previous = this.getSettings();
    this.repo.write(() => {
      this.repo.saveComputerSettings(settings);
      this.writeAudit({
        sessionId: "settings",
        actor,
        eventType: "settings.update",
        targetId: null,
        detail: { mode: settings.isolation.mode, qualityPreset: settings.streaming.qualityPreset },
        outcome: "ok",
      });
    });
    const saved = this.repo.computerSettings();
    this.cachedSettings = saved;
    this.cachedSensitivePatterns = null;
    const privacyChanged =
      previous.live.blackoutMode !== saved.live.blackoutMode ||
      JSON.stringify(previous.live.customRedactedRects) !== JSON.stringify(saved.live.customRedactedRects) ||
      JSON.stringify(previous.safety.sensitiveAppBlocklist) !== JSON.stringify(saved.safety.sensitiveAppBlocklist);
    if (
      privacyChanged ||
      (previous.live.enabled && !saved.live.enabled) ||
      (previous.live.allowRealtimeModelDirect && !saved.live.allowRealtimeModelDirect) ||
      (previous.safety.scopeMode !== "disabled" && saved.safety.scopeMode === "disabled")
    ) {
      this.retireLiveSessions(actor, privacyChanged ? "privacy_changed" : "live_disabled");
    }
    if (this.ipc.isConnected()) {
      void this.ipc.configure(saved).catch(() => {});
      if (privacyChanged || !this.privacySync) this.syncBlackoutToDaemon(saved);
    }
    return saved;
  }

  private retireLiveSessions(actor: ComputerActor, reason: string) {
    // Invalidate all generations synchronously before transports close.
    for (const id of this.liveStarts.keys()) this.cancelLiveStart(id);
    void this.liveRunner.stopAll();
    for (const s of this.repo.computerSessions()) {
      if (s.mode !== "live" || s.state === "closed") continue;
      this.cancelInFlightForSession(s.id);
      this.cancelPendingApproval(s.id);
      if (this.leases.get(s.id)?.lease.holderKind === "agent") {
        this.revokeLeaseInternal(s.id, actor, `lease.${reason}`);
      }
      this.latestFrameAnchors.delete(s.id);
      if (this.liveAnnotations.delete(s.id) && this.ipc.isConnected()) {
        void this.ipc.overlayAnnotationsClear?.({ sessionId: s.id, targetId: s.targetId, reason }).catch(() => {});
      }
      const current = this.repo.computerSession(s.id);
      if (current && current.state !== "stopped") {
        this.repo.write(() =>
          this.repo.saveComputerSession({
            ...current,
            liveSubMode: "guide",
            pendingApproval: null,
            updatedAt: this.now(),
          }),
        );
      }
    }
  }

  async ensureConnected(signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return false;
    if (this.ipc.isConnected()) return true;
    if (this.ipc.socketPath) {
      if (await this.ipc.connect().catch(() => false)) return true;
    }
    if (this.ensureDaemon && !signal?.aborted) {
      const started = await this.ensureDaemon(signal).catch(() => false);
      if (started && this.ipc.socketPath && !signal?.aborted) {
        if (await this.ipc.connect().catch(() => false)) return true;
      }
    }
    return this.ipc.isConnected();
  }

  async refreshSessionTarget(sessionId: string, signal?: AbortSignal): Promise<ComputerSession> {
    const session = this.repo.computerSession(sessionId);
    if (!session || session.state === "closed")
      throw new ComputerError(404, "session_not_found", "Computer session is closed");
    const { targets } = await this.ipc.listTargets(
      session.target.kind !== "window" && session.target.displayId !== null
        ? { displayId: session.target.displayId }
        : {},
      signal,
    );
    const current = this.repo.computerSession(sessionId);
    if (!current || current.state === "closed")
      throw new ComputerError(404, "session_not_found", "Computer session is closed");
    const target = targets.find((candidate) => sameComputerSurface(current.target, candidate));
    if (!target) throw new ComputerError(410, "target_lost", "The selected Computer target is no longer available");
    if (sameComputerGeometry(current.target, target)) return current;
    this.latestFrameAnchors.delete(sessionId);
    const next = {
      ...current,
      target: { ...current.target, bounds: target.bounds, geometryEpoch: target.geometryEpoch },
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveComputerSession(next));
    const active = this.leases.get(sessionId);
    if (active && active.lease.holderKind === "human") {
      this.syncHumanLeaseToRust(next, active.lease, active.deviceGrantId);
    }
    return next;
  }

  async reconnect(
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<ComputerCoordinator["status"]>>> {
    this.assertHumanOnly(actor, "Reconnecting Ramulus Computer requires a human operator");
    this.assertCanObserve(actor);
    this.probeCache.invalidate("fallback");
    this.permissionsCache.clear();
    this.targetsCache.clear();
    await this.ensureConnected(signal);
    return this.status(signal, { fresh: true });
  }

  async status(
    signal?: AbortSignal,
    options?: { fresh?: boolean },
  ): Promise<{
    ready: boolean;
    status: "ready" | "permissions-required" | "not-installed" | "unavailable" | "unsupported";
    version: string | null;
    message: string | null;
    connected: boolean;
    platform: string;
    arch: string;
    encoders: string[];
    capabilities: DaemonHelloInfo["capabilities"];
    permissions?: { accessibility: boolean; screenRecording: boolean; restartRequired?: boolean };
    activeSessions: number;
  }> {
    const sessions = this.repo.computerSessions().filter((s) => s.state !== "closed");
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    if (this.ipc.isConnected()) {
      try {
        const hello = this.ipc.helloInfo() ?? (await this.ipc.hello(signal));
        let status: "ready" | "permissions-required" | "unavailable" = "ready";
        let message: string | null = null;
        let permissions: { accessibility: boolean; screenRecording: boolean; restartRequired?: boolean } | undefined;
        if (this.platform === "darwin") {
          try {
            if (options?.fresh) this.permissionsCache.clear();
            const perms = await this.permissionsCache.get(
              "perms",
              (fetchSignal) => this.ipc.permissionsStatus(fetchSignal),
              signal,
            );
            const restartRequired = Boolean(perms.restartRequired ?? perms.restart_required);
            permissions = {
              accessibility: perms.accessibility,
              screenRecording: perms.screen_recording,
              ...(restartRequired ? { restartRequired: true } : {}),
            };
            if (!perms.accessibility || !perms.screen_recording) {
              status = "permissions-required";
              message = computerPermissionsGuidance(this.platform);
            } else if (restartRequired) {
              status = "permissions-required";
              message = "Restart Ramulus Computer to apply newly granted macOS permissions.";
            }
          } catch (err) {
            if (signal?.aborted) throw err;
            if (!(err instanceof IpcRpcError && err.code === -32601)) {
              if (!this.ipc.isConnected()) {
                throw err;
              }
              status = "unavailable";
              message = "Ramulus Computer permissions could not be confirmed.";
            }
          }
        }
        return {
          ready: status === "ready",
          status,
          version: hello.version,
          message,
          connected: true,
          platform: hello.platform || this.platform,
          arch: hello.arch || this.arch,
          encoders: hello.encoders,
          capabilities: {
            pointerShape: hello.capabilities.pointerShape,
            ...(hello.capabilities.studioRecording && { studioRecording: true }),
            ...(hello.capabilities.studioApplicationAudio && { studioApplicationAudio: true }),
            ...(hello.capabilities.studioCursorEvents && { studioCursorEvents: true }),
            ...(hello.capabilities.protectedRecording && { protectedRecording: true }),
            backgroundInput: hello.capabilities.backgroundInput,
            ...(hello.capabilities.targetedRecording !== undefined
              ? { targetedRecording: hello.capabilities.targetedRecording }
              : {}),
            ...(hello.capabilities.blackoutZones !== undefined
              ? { blackoutZones: hello.capabilities.blackoutZones }
              : {}),
            ...(hello.capabilities.liveAnnotations !== undefined
              ? { liveAnnotations: hello.capabilities.liveAnnotations }
              : {}),
            ...(hello.capabilities.globalKillSwitch !== undefined
              ? { globalKillSwitch: hello.capabilities.globalKillSwitch }
              : {}),
            ...(hello.capabilities.aiVisionTap !== undefined ? { aiVisionTap: hello.capabilities.aiVisionTap } : {}),
            ...(hello.capabilities.scopedVisionFrames !== undefined
              ? { scopedVisionFrames: hello.capabilities.scopedVisionFrames }
              : {}),
            ...(hello.capabilities.axPruneV2 !== undefined ? { axPruneV2: hello.capabilities.axPruneV2 } : {}),
            ...(hello.capabilities.media ? { media: hello.capabilities.media } : {}),
          },
          ...(permissions ? { permissions } : {}),
          activeSessions: sessions.length,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        // IPC dropped mid-check; fall through to probeFallback / unavailable.
      }
    }

    if (this.probeFallback) {
      const probeFn = this.probeFallback;
      if (options?.fresh) {
        this.probeCache.invalidate("fallback");
      }
      const probe = await this.probeCache.get(
        "fallback",
        (fetchSignal) => probeFn(fetchSignal, { fresh: Boolean(options?.fresh) }),
        signal,
      );
      // Never report ready=true when the Host IPC channel itself is disconnected, or subsequent
      // target/session calls will immediately fail with 503.
      const effectiveStatus = probe.status === "ready" ? "unavailable" : probe.status;
      const effectiveMessage =
        probe.status === "ready" ? "Ramulus Computer daemon is running, but Host IPC is not connected." : probe.message;
      return {
        ready: false,
        status: effectiveStatus,
        version: probe.version,
        message: effectiveMessage,
        connected: false,
        platform: this.platform,
        arch: this.arch,
        encoders: [],
        capabilities: {
          pointerShape: true,
          backgroundInput: true,
        },
        activeSessions: sessions.length,
      };
    }

    return {
      ready: false,
      status: "unavailable",
      version: null,
      message: "Ramulus Computer daemon is not connected.",
      connected: false,
      platform: this.platform,
      arch: this.arch,
      encoders: [],
      capabilities: {
        pointerShape: false,
        backgroundInput: false,
      },
      activeSessions: sessions.length,
    };
  }

  private triggerBackgroundReconnect(): void {
    if (this.closed || !this.ipc.socketPath || this.ipc.isConnected()) return;
    const now = this.now();
    if (now - this.lastBgConnectAt < 15_000) return;
    this.lastBgConnectAt = now;
    void this.ipc.connect().catch(() => {});
  }

  capacityTags(): string[] {
    const settings = this.getSettings();
    if (settings.safety.scopeMode === "disabled") return [];
    if (!this.ipc.isConnected()) {
      this.triggerBackgroundReconnect();
      return [];
    }
    const hello = this.ipc.helloInfo();
    if (!hello) return [];
    const tags = ["computer:ready"];
    if (settings.live.enabled) {
      tags.push("computer:live");
    }
    for (const enc of hello.encoders) {
      if (enc === "videotoolbox" || enc === "mf" || enc === "vaapi") {
        tags.push(`encoder:${enc}`);
      }
    }
    return tags;
  }

  async listTargets(
    filter: { app?: string; displayId?: number } = {},
    actor?: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerTarget[]> {
    if (actor) this.assertCanObserve(actor);
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    let targets: ComputerTarget[];
    try {
      const cacheKey = filter.displayId !== undefined ? `d:${filter.displayId}` : "all";
      const fetched = await this.targetsCache.get(
        cacheKey,
        async (fetchSignal) => {
          const res = await this.ipc.listTargets(
            filter.displayId !== undefined ? { displayId: filter.displayId } : {},
            fetchSignal,
          );
          return res.targets ?? [];
        },
        signal,
      );
      targets = [...fetched];
    } catch (err) {
      throw this.mapIpcError(err);
    }
    if (filter.app) {
      const q = filter.app.toLowerCase();
      targets = targets.filter((t) => (t.appName ?? "").toLowerCase().includes(q) || t.label.toLowerCase().includes(q));
    }
    if (filter.displayId !== undefined) {
      targets = targets.filter((t) => t.displayId === filter.displayId);
    }
    return targets;
  }

  async listDisplayWindows(
    displayId: number,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerDisplayWindow[]> {
    this.assertCanObserve(actor);
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    try {
      const res = await this.ipc.listDisplayWindows({ displayId }, signal);
      return Array.isArray(res?.windows) ? res.windows : [];
    } catch (err) {
      throw this.mapIpcError(err);
    }
  }

  async moveWindowToDisplay(
    displayId: number,
    input: { pid: number; windowId: number },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; displayId: number; pid: number; windowId: number; bounds: ComputerTarget["bounds"] }> {
    this.assertCanDisplay(actor);
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    try {
      const res = await this.ipc.moveWindowToDisplay({ displayId, pid: input.pid, windowId: input.windowId }, signal);
      this.targetsCache.clear();
      return res;
    } catch (err) {
      throw this.mapIpcError(err);
    }
  }

  async launchOnDisplay(
    displayId: number,
    input: { app?: string; url?: string },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerDisplayLaunchResult> {
    this.assertCanDisplay(actor);
    if (!input.app?.trim() && !input.url?.trim()) {
      throw new ComputerError(400, "invalid_launch_target", "Specify either an app name/bundle ID or a URL");
    }
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    try {
      const res = await this.ipc.launchOnDisplay(
        {
          displayId,
          ...(input.app?.trim() ? { app: input.app.trim() } : {}),
          ...(input.url?.trim() ? { url: input.url.trim() } : {}),
        },
        signal,
      );
      this.targetsCache.clear();
      return {
        displayId: res.displayId ?? displayId,
        launched: res.launched ?? input.app ?? input.url ?? "",
        pid: res.pid ?? null,
        windowId: res.windowId ?? null,
        movedToDisplay: Boolean(res.movedToDisplay),
      };
    } catch (err) {
      throw this.mapIpcError(err);
    }
  }

  async setDisplayCurtain(
    displayId: number,
    active: boolean,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerCurtainResult> {
    this.assertHumanOnly(actor, "Privacy curtain control requires a human operator");
    if (!this.ipc.isConnected() && !signal?.aborted) {
      await this.ensureConnected(signal);
    }
    try {
      const res = await this.ipc.setDisplayCurtain({ displayId, active }, signal);
      const matching = this.repo
        .computerSessions()
        .filter((s) => s.state !== "closed" && s.target.displayId === displayId);
      if (matching.length > 0) {
        const now = this.now();
        this.repo.write(() => {
          for (const sess of matching) {
            this.repo.saveComputerSession({ ...sess, curtainActive: res.active, updatedAt: now });
          }
        });
      }
      return res;
    } catch (err) {
      throw this.mapIpcError(err);
    }
  }

  listSessions(actor?: ComputerActor): ComputerSession[] {
    const all = this.repo.computerSessions();
    if (!actor || actor.kind === "local-operator" || actor.kind === "browser") return all;
    if (actor.kind === "device" && actor.deviceGrant) {
      const grant = actor.deviceGrant;
      if (!this.deviceHasView(grant)) return [];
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
      if (!this.agentCanObserve(principal)) return [];
      return all.filter((s) => s.agentId === principal.agentId || this.agentWorkspaceVisible(principal, s.workspaceId));
    }
    if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      const principal = actor.companionPrincipal;
      if (!this.companionCanUseComputer(principal)) return [];
      const companionActorId = `companion:${principal.companionId}`;
      return all.filter(
        (s) => s.agentId === companionActorId || this.companionWorkspaceVisible(principal, s.workspaceId),
      );
    }
    return [];
  }

  getSessionFast(sessionId: string): ComputerSession | null {
    const cached = this.sessionCache.get(sessionId);
    if (cached) return cached;
    const loaded = this.repo.computerSession(sessionId);
    if (loaded) this.sessionCache.set(sessionId, loaded);
    return loaded;
  }

  getSession(sessionId: string, actor?: ComputerActor): ComputerSession {
    const session = this.getSessionFast(sessionId);
    if (!session) throw new ComputerError(404, "not_found", `Computer session ${sessionId} not found`);
    if (actor) this.assertSessionVisible(session, actor);
    return session;
  }

  async openSession(
    input: {
      targetId: string;
      workspaceId?: string | null;
      agentId?: string | null;
      name?: string | null;
      customTitle?: string | null;
      lifecycle?: RuntimeSessionLifecycle;
      reuse?: boolean;
      qualityPreset?: ComputerQualityPreset;
      isolationMode?: ComputerIsolationMode;
      mode?: ComputerSessionMode;
      liveSubMode?: ComputerLiveSubMode;
    },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerSession> {
    this.assertCanOpenSession(actor, input.isolationMode);

    const requestedMode: ComputerSessionMode = input.mode ?? "background";
    const initialSettings = this.getSettings();
    if (requestedMode === "live" && !initialSettings.live.enabled) {
      throw new ComputerError(
        403,
        "computer_live_disabled",
        "Computer Live mode is disabled in Host Computer settings",
        { setting: "live.enabled" },
      );
    }

    const normalizedName = input.name?.trim() ? input.name.trim().slice(0, 80) : null;
    const normalizedCustomTitle = input.customTitle?.trim() ? input.customTitle.trim().slice(0, 160) : null;
    const resolvedWorkspaceId = input.workspaceId ?? actor.agentPrincipal?.workspaceId ?? null;
    const resolvedAgentId = input.agentId ?? autonomousComputerActorId(actor) ?? null;

    const targets = await this.listTargets({}, actor, signal);
    const target = targets.find((candidate) => candidate.id === input.targetId);
    if (!target) throw new ComputerError(404, "target_lost", `Target ${input.targetId} not found`);
    if (signal?.aborted) throw new ComputerError(409, "cancelled", "Session open aborted");

    let match: ComputerSession | undefined;
    if (input.reuse && normalizedName) {
      match = this.listSessions(actor).find(
        (s) =>
          s.state !== "closed" &&
          s.state !== "stopped" &&
          sameComputerSurface(s.target, target) &&
          (s.mode ?? "background") === requestedMode &&
          s.isolationMode === input.isolationMode &&
          s.name?.toLowerCase() === normalizedName.toLowerCase() &&
          (!resolvedWorkspaceId || s.workspaceId === resolvedWorkspaceId),
      );
    }

    // A named session may predate a change to the Host or Companion's app restrictions.
    const settings = this.getSettings();
    if (requestedMode === "live" && !settings.live.enabled) {
      throw new ComputerError(
        403,
        "computer_live_disabled",
        "Computer Live mode is disabled in Host Computer settings",
        { setting: "live.enabled" },
      );
    }
    const effectiveIsolation = this.resolveIsolationMode(settings, actor, input.isolationMode);
    const sessionId = match?.id ?? newId("cs");
    if (actor.kind === "agent" && actor.agentPrincipal) {
      this.checkAgentTargetPolicy(target, actor.agentPrincipal, settings, effectiveIsolation, sessionId);
    } else if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      this.checkCompanionTargetPolicy(target, actor.companionPrincipal, settings, effectiveIsolation, sessionId);
    }
    if (match) return match;

    const now = this.now();
    const ownerKind: RuntimeSessionOwnerKind = isAutonomousComputerActor(actor) ? "agent" : "user";
    const resolvedLiveSubMode: ComputerLiveSubMode | undefined =
      requestedMode === "live"
        ? (input.liveSubMode ?? (isAutonomousComputerActor(actor) ? "guide" : settings.live.defaultSubMode))
        : undefined;
    if (resolvedLiveSubMode === "act") this.assertHumanOnly(actor, "Only the operator may start Live in Act mode.");
    const session: ComputerSession = {
      id: sessionId,
      targetId: target.id,
      target,
      workspaceId: resolvedWorkspaceId,
      agentId: resolvedAgentId,
      ownerKind,
      ...(normalizedName !== null ? { name: normalizedName } : {}),
      ...(normalizedCustomTitle !== null ? { customTitle: normalizedCustomTitle } : {}),
      lifecycle: input.lifecycle ?? (ownerKind === "agent" ? "task" : "workspace"),
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: input.qualityPreset ?? settings.streaming.qualityPreset,
      ...(input.isolationMode ? { isolationMode: input.isolationMode } : {}),
      mode: requestedMode,
      ...(resolvedLiveSubMode !== undefined
        ? { liveSubMode: resolvedLiveSubMode, preempted: false, preemptReason: null }
        : {}),
      recordingPath: null,
      handoff: null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(session);
      this.writeAudit({
        sessionId: session.id,
        actor,
        eventType: "session.open",
        targetId: target.id,
        detail: {
          isolationMode: effectiveIsolation,
          mode: requestedMode,
          ...(resolvedLiveSubMode ? { liveSubMode: resolvedLiveSubMode } : {}),
        },
        outcome: "ok",
      });
    });
    this.lastActivityBySession.set(sessionId, now);
    if (actor.kind === "agent") {
      this.emitAgentActivity(session, actor, `Opened ${target.label}`, 0);
    }

    return session;
  }

  updateSession(
    sessionId: string,
    patch: { workspaceId?: string | null; name?: string | null; customTitle?: string | null },
    actor: ComputerActor,
  ): ComputerSession {
    const session = this.getSession(sessionId, actor);
    this.assertCanCloseSession(session, actor);
    const now = this.now();
    const updated: ComputerSession = {
      ...session,
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
      ...(patch.name !== undefined ? { name: patch.name?.trim() ? patch.name.trim().slice(0, 80) : null } : {}),
      ...(patch.customTitle !== undefined
        ? { customTitle: patch.customTitle?.trim() ? patch.customTitle.trim().slice(0, 160) : null }
        : {}),
      updatedAt: now,
    };
    this.repo.write(() => this.repo.saveComputerSession(updated));
    return updated;
  }

  resumeSession(sessionId: string, actor: ComputerActor): ComputerSession {
    this.assertHumanOnly(actor, "Resuming a stopped Computer session requires a human operator");
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    const session = this.getSession(sessionId, actor);
    if (session.state !== "stopped" && !session.preempted) return session;
    const now = this.now();
    const updated: ComputerSession = {
      ...session,
      state:
        session.state === "stopped"
          ? session.handoff?.status === "waiting"
            ? "handoff_waiting"
            : "observing"
          : session.state,
      ...(session.mode === "live" || session.preempted ? { preempted: false, preemptReason: null } : {}),
      controller:
        session.state !== "stopped" && session.controller.kind === "human"
          ? session.controller
          : { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      updatedAt: now,
      lastActivityAt: now,
    };
    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId: session.id,
        actor,
        eventType: "session.resumed",
        targetId: session.targetId,
        detail: {},
        outcome: "ok",
      });
    });
    this.stoppingSessions.delete(sessionId);
    for (const attempt of this.emergencyStops.values()) {
      if (attempt.targets.has(sessionId)) attempt.superseded = true;
    }
    this.liveRunner.resume(session.id);
    return updated;
  }

  async closeAllSessions(
    reason: string,
    actor: ComputerActor,
    _signal?: AbortSignal,
  ): Promise<{ closedCount: number }> {
    this.assertHumanOnly(actor, "Closing all Computer sessions requires a human operator");
    const sessions = this.repo.computerSessions();
    const settled = await Promise.allSettled(sessions.map((s) => this.closeSession(s.id, actor)));
    const closedCount = settled.filter((r) => r.status === "fulfilled").length;
    void reason;
    return { closedCount };
  }

  async closeByWorkspace(workspaceId: string): Promise<number> {
    const actor: ComputerActor = { kind: "local-operator", actorId: "system" };
    const sessions = this.repo.computerSessions().filter((s) => s.workspaceId === workspaceId);
    const settled = await Promise.allSettled(sessions.map((s) => this.closeSession(s.id, actor)));
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  async closeByAgent(agentId: string, options: { taskOnly?: boolean } = {}): Promise<number> {
    const actor: ComputerActor = { kind: "local-operator", actorId: "system" };
    const sessions = this.repo
      .computerSessions()
      .filter((s) => s.agentId === agentId && (!options.taskOnly || s.lifecycle === "task"));
    const settled = await Promise.allSettled(sessions.map((s) => this.closeSession(s.id, actor)));
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  /** Releases streams, recordings, and approvals for sessions already cascade-deleted in SQLite. */
  async cleanupDeletedSessions(sessions: readonly ComputerSession[]): Promise<number> {
    if (sessions.length === 0) return 0;
    const systemActor: ComputerActor = { kind: "local-operator", actorId: "system" };
    await Promise.allSettled(
      sessions.map(async (session) => {
        if (this.closingSessions.has(session.id)) return;
        this.closingSessions.add(session.id);
        try {
          await this.cleanupSessionRuntime(session, systemActor);
        } finally {
          this.closingSessions.delete(session.id);
        }
      }),
    );
    return sessions.length;
  }

  private cancelPendingApproval(sessionId: string, decision: "deny" | "takeover" = "deny"): void {
    const pending = this.pendingApprovals.get(sessionId);
    if (!pending) return;
    this.pendingApprovals.delete(sessionId);
    clearTimeout(pending.timer);
    pending.cleanupAbort();
    const session = this.repo.computerSession(sessionId);
    if (session?.pendingApproval?.approvalId === pending.approval.approvalId) {
      this.repo.write(() =>
        this.repo.saveComputerSession({ ...session, pendingApproval: null, updatedAt: this.now() }),
      );
    }
    pending.resolve(decision);
  }

  private async cleanupSessionRuntime(session: ComputerSession, actor: ComputerActor): Promise<void> {
    const sessionId = session.id;
    this.cancelLiveStart(sessionId);
    await this.liveRunner.stop(sessionId).catch(() => {});
    this.cancelInFlightForSession(sessionId);
    this.cancelPendingApproval(sessionId, "deny");
    this.revokeLeaseInternal(sessionId, actor, "lease.session_closed", session);
    void this.mediaBroker?.closeSession(sessionId);

    const ops: Array<Promise<unknown>> = [];
    const streamId = this.getSessionStreamId(sessionId);
    if (streamId) {
      this.unregisterSessionStream(sessionId);
      if (this.ipc.isConnected()) {
        ops.push(this.ipc.closeStream({ streamId }, AbortSignal.timeout(2_000)).catch(() => {}));
      }
    }
    await this.finishSessionRecording(session).catch(() => {});

    if (ops.length > 0) {
      await Promise.allSettled(ops);
    }

    this.inspectRevisions.delete(sessionId);
    this.inspectReads.delete(sessionId);
    this.sensitiveTokensBySession.delete(sessionId);
    this.reviewTokensBySession.delete(sessionId);
    this.secureFocus.delete(sessionId);
    this.liveAnnotations.delete(sessionId);
    this.latestFrameAnchors.delete(sessionId);
    if (this.activeRecording?.sessionId === sessionId) this.activeRecording = null;
    this.sessionAuditRing.delete(sessionId);
    this.sessionFiles.delete(sessionId);
    this.lastActivityBySession.delete(sessionId);
  }

  releaseAgentLeases(agentId: string): void {
    for (const [sessionId, active] of [...this.leases.entries()]) {
      if (active.lease.holderKind === "agent" && active.lease.holderId === agentId) {
        this.revokeLeaseInternal(
          sessionId,
          { kind: "local-operator", actorId: "system" },
          "lease.agent_session_closed",
        );
      }
    }
  }

  async closeSession(sessionId: string, actor: ComputerActor, _signal?: AbortSignal): Promise<ComputerSession> {
    const session = this.getSession(sessionId, actor);
    this.assertCanCloseSession(session, actor);
    if (this.closingSessions.has(sessionId)) {
      return {
        ...session,
        state: "closed",
        controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
        updatedAt: this.now(),
      };
    }
    this.closingSessions.add(sessionId);
    try {
      await this.cleanupSessionRuntime(session, actor);
      const closedSession: ComputerSession = {
        ...session,
        state: "closed",
        controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
        updatedAt: this.now(),
      };

      this.repo.write(() => {
        this.repo.deleteComputerSession(sessionId);
        this.writeAudit({
          sessionId,
          actor,
          eventType: "session.close",
          targetId: session.targetId,
          detail: {},
          outcome: "ok",
        });
      });

      return closedSession;
    } finally {
      this.closingSessions.delete(sessionId);
    }
  }

  /** Reuses an existing valid same-holder lease when >= half TTL remains to avoid redundant SQLite writes. */
  private ensureControlLease(session: ComputerSession, actor: ComputerActor): ComputerInputLease {
    const holderKind: "human" | "agent" = isAutonomousComputerActor(actor) ? "agent" : "human";
    const existing = this.leases.get(session.id);
    const now = this.now();
    if (
      existing &&
      existing.lease.holderKind === holderKind &&
      existing.lease.holderId === actor.actorId &&
      existing.lease.expiresAt - now >= DEFAULT_LEASE_TTL_MS / 2 &&
      session.state !== "stopped" &&
      session.state !== "closed" &&
      !(holderKind === "agent" && session.state === "handoff_waiting")
    ) {
      return existing.lease;
    }
    return this.takeControl(session.id, actor);
  }

  takeControl(
    sessionId: string,
    actor: ComputerActor,
    options: { ttlMs?: number; connectionId?: string | null; liveGesture?: boolean } = {},
  ): ComputerInputLease {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (session.state === "stopped" || session.state === "closed") {
      throw new ComputerError(409, "session_stopped", "Session is stopped or closed");
    }

    const holderKind: "human" | "agent" = isAutonomousComputerActor(actor) ? "agent" : "human";
    if (holderKind === "agent" && session.state === "handoff_waiting") {
      throw new ComputerError(403, "handoff_waiting", "Session is waiting for human handoff resolution");
    }

    const existing = this.leases.get(sessionId);
    if (options.liveGesture) {
      // Never turn a delayed click into a handoff acceptance, or replace an
      // explicit human takeover (including one from the same operator).
      if (
        holderKind !== "human" ||
        session.mode !== "live" ||
        session.liveSubMode !== "act" ||
        session.preempted ||
        session.pendingApproval ||
        session.state === "handoff_waiting" ||
        session.handoff?.status === "human_taking_over" ||
        (existing?.lease.holderKind === "human" && existing.lease.expiresAt > this.now())
      ) {
        throw new ComputerError(409, "control_busy", "Shared input is unavailable");
      }
    }
    if (existing && existing.lease.expiresAt > this.now()) {
      if (existing.lease.holderKind === "agent" && holderKind === "human") {
        // Human operator preempts Agent immediately
        this.cancelInFlightForSession(sessionId);
        this.revokeLeaseInternal(sessionId, actor, "lease.preempted");
      } else if (existing.lease.holderKind === "human" && holderKind === "agent") {
        throw new ComputerError(
          409,
          "control_busy",
          session.controller.liveGesture
            ? "Brief Viewer input in progress. Let it finish, then recheck the session and target."
            : "Human operator holds active control",
        );
      } else if (existing.lease.holderId !== actor.actorId) {
        throw new ComputerError(409, "control_busy", "Another controller already holds the input lease");
      } else {
        // Same holder refreshing lease
        clearTimeout(existing.timer);
      }
    }

    // Also ensure single-writer across other sessions targeting the same targetId
    for (const [otherId, otherLease] of this.leases) {
      if (otherId === sessionId || otherLease.lease.expiresAt <= this.now()) continue;
      const otherSession = this.repo.computerSession(otherId);
      if (otherSession && otherSession.targetId === session.targetId) {
        if (otherLease.lease.holderKind === "agent" && holderKind === "human") {
          this.cancelInFlightForSession(otherId);
          this.revokeLeaseInternal(otherId, actor, "lease.preempted");
        } else {
          throw new ComputerError(409, "control_busy", "Target already has an active input lease on another session");
        }
      }
    }

    const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    const now = this.now();
    const lease: ComputerInputLease = {
      id: newId("cl"),
      sessionId,
      holderKind,
      holderId: actor.actorId,
      expiresAt: now + ttlMs,
    };

    const timer = setTimeout(() => {
      if (this.leases.get(sessionId)?.lease.id === lease.id) {
        this.revokeLeaseInternal(sessionId, { kind: "local-operator", actorId: "system" }, "lease.expired");
      }
    }, ttlMs);
    timer.unref?.();

    const deviceGrantId = actor.kind === "device" ? (actor.deviceGrant?.id ?? null) : null;
    const actorId = autonomousComputerActorId(actor) ?? actor.actorId;
    this.leases.set(sessionId, {
      lease,
      ...(holderKind === "agent" && {
        cursor: { actorId, label: agentCursorLabel(session, actorId, this.repo.agent?.(actorId)) },
      }),
      timer,
      connectionId: options.connectionId ?? null,
      deviceGrantId,
    });

    const updatedHandoff: ComputerHandoffState | null =
      holderKind === "human" && session.handoff && session.handoff.status === "waiting"
        ? { ...session.handoff, status: "human_taking_over" }
        : session.handoff;

    const updatedSession: ComputerSession = {
      ...session,
      state: holderKind === "human" ? "human_control" : "agent_acting",
      controller: {
        kind: holderKind,
        actorId: actor.actorId,
        leaseId: lease.id,
        expiresAt: lease.expiresAt,
        ...(options.liveGesture && { liveGesture: true }),
      },
      handoff: updatedHandoff,
      updatedAt: now,
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updatedSession);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "lease.acquired",
        targetId: session.targetId,
        detail: { leaseId: lease.id, holderKind, expiresAt: lease.expiresAt },
        outcome: "ok",
      });
    });

    if (holderKind === "human") {
      this.syncHumanLeaseToRust(updatedSession, lease, deviceGrantId);
    } else {
      this.syncAgentCursor(sessionId);
    }

    return lease;
  }

  renewLease(
    sessionId: string,
    leaseId: string,
    actor: ComputerActor,
    ttlMs = DEFAULT_LEASE_TTL_MS,
  ): ComputerInputLease {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const active = this.assertValidLease(sessionId, leaseId, actor);
    if (session.controller.liveGesture) {
      throw new ComputerError(409, "control_busy", "A Live gesture cannot be pinned by a viewer");
    }
    const now = this.now();
    const nextExpiresAt = now + ttlMs;
    clearTimeout(active.timer);
    const timer = setTimeout(() => {
      if (this.leases.get(sessionId)?.lease.id === active.lease.id) {
        this.revokeLeaseInternal(sessionId, { kind: "local-operator", actorId: "system" }, "lease.expired");
      }
    }, ttlMs);
    timer.unref?.();
    active.timer = timer;
    active.lease = { ...active.lease, expiresAt: nextExpiresAt };
    this.repo.write(() =>
      this.repo.saveComputerSession({
        ...session,
        controller: {
          ...session.controller,
          expiresAt: nextExpiresAt,
        },
        updatedAt: now,
        lastActivityAt: now,
      }),
    );
    if (active.lease.holderKind === "human") {
      this.syncHumanLeaseToRust(session, active.lease, active.deviceGrantId);
    }
    return active.lease;
  }

  releaseControl(sessionId: string, leaseId: string, actor: ComputerActor): void {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const active = this.leases.get(sessionId);
    if (!active || active.lease.id !== leaseId) return;
    if (active.lease.holderId !== actor.actorId && actor.kind !== "local-operator" && actor.kind !== "browser") {
      throw new ComputerError(403, "forbidden", "Cannot release another actor's lease");
    }
    this.revokeLeaseInternal(sessionId, actor, "lease.released", session);
  }

  revokeOnDisconnect(
    sessionId: string,
    connectionIdOrActorId?: string,
    opts?: { connectionId?: string; actorId?: string; remainingActorConnections?: number },
  ): void {
    const active = this.leases.get(sessionId);
    if (!active) return;
    if (opts) {
      if (active.connectionId) {
        if (active.connectionId !== opts.connectionId) return;
      } else {
        if (opts.actorId && active.lease.holderId !== opts.actorId) return;
        if ((opts.remainingActorConnections ?? 0) > 0) return;
      }
    } else if (
      connectionIdOrActorId &&
      active.connectionId !== connectionIdOrActorId &&
      active.lease.holderId !== connectionIdOrActorId
    ) {
      return;
    }
    this.revokeLeaseInternal(
      sessionId,
      { kind: active.lease.holderKind === "agent" ? "agent" : "device", actorId: active.lease.holderId },
      "lease.disconnect_revoked",
    );
  }

  private revokeLeaseInternal(
    sessionId: string,
    actor: ComputerActor,
    eventType: string,
    existingSession?: ComputerSession,
    outcome: ComputerAuditEvent["outcome"] = "ok",
  ): void {
    const active = this.leases.get(sessionId);
    this.dropLease(sessionId);
    const revokeReason =
      eventType === "lease.session_closed"
        ? "session_closed"
        : eventType === "lease.preempted"
          ? "preempted"
          : eventType === "lease.expired"
            ? "expired"
            : eventType === "lease.disconnect_revoked"
              ? "disconnect"
              : eventType;
    void this.revokeLeaseInRust({
      sessionId,
      ...(active ? { leaseId: active.lease.id } : {}),
      reason: revokeReason,
    });
    const session = existingSession ?? this.repo.computerSession(sessionId);
    if (!session || session.state === "closed") return;
    if (!active && session.controller.kind === "none") return;

    const handoffRevertsToWaiting = session.handoff?.status === "human_taking_over";
    const nextHandoff =
      handoffRevertsToWaiting && session.handoff ? { ...session.handoff, status: "waiting" as const } : session.handoff;
    const nextState =
      session.state === "stopped" ? "stopped" : nextHandoff?.status === "waiting" ? "handoff_waiting" : "observing";

    const updated: ComputerSession = {
      ...session,
      state: nextState,
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: nextHandoff,
      updatedAt: this.now(),
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType,
        targetId: session.targetId,
        detail: { leaseId: active?.lease.id ?? session.controller.leaseId ?? null },
        outcome,
      });
    });
  }

  private assertValidLease(sessionId: string, leaseId: string | undefined, actor: ComputerActor): ActiveLease {
    const active = this.leases.get(sessionId);
    if (!active || active.lease.expiresAt <= this.now()) {
      if (active) {
        this.revokeLeaseInternal(sessionId, actor, "lease.expired");
      }
      throw new ComputerError(409, "lease_inactive", "Input lease is missing or expired");
    }
    if (active.lease.holderId !== actor.actorId) {
      throw new ComputerError(403, "lease_inactive", "Input lease belongs to another controller");
    }
    if (active.lease.id !== leaseId) {
      throw new ComputerError(409, "lease_inactive", "Input lease ID does not match active lease");
    }
    return active;
  }

  async dispatchControl(
    sessionId: string,
    envelope: ComputerControlEnvelope,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerControlEnvelope | ComputerInputResult | { ok: true }> {
    const session = this.getSession(sessionId, actor);

    if (envelope.type === "live.status.changed")
      throw new ComputerError(400, "bad_request", "Only the Host can invalidate Live status");
    if (envelope.type === "stream.ping") return { type: "stream.pong", id: envelope.id };

    if (envelope.type === "emergency_stop") {
      this.assertHumanOnly(actor, "Emergency stop requires human operator");
      await this.emergencyStop(sessionId, envelope.reason, actor);
      return { ok: true };
    }

    if (envelope.type === "stream.reconfigure") {
      this.assertCanControl(session, actor);
      if (signal?.aborted) return { ok: true };
      const { type: _type, qualityPreset, roi, ...params } = envelope;
      if (qualityPreset !== undefined && qualityPreset !== session.qualityPreset) {
        this.repo.write(() => this.repo.saveComputerSession({ ...session, qualityPreset, updatedAt: this.now() }));
      }
      const stream = this.sessionStreams.get(sessionId);
      if (stream && this.ipc.isConnected()) {
        if (qualityPreset !== undefined) {
          stream.rate = computerStreamRate(qualityPreset, this.getSettings());
        } else {
          const { maxFps, maxBitrateBps } = params;
          const policyMaxBitrateBps = Math.round(this.getSettings().advanced.maxBitrateMbps * 1_000_000);
          if (maxFps !== undefined) {
            stream.rate.maxFps = Math.min(maxFps, MAX_COMPUTER_STREAM_FPS);
          }
          if (maxBitrateBps !== undefined) {
            stream.rate.maxBitrateBps = Math.max(
              MIN_COMPUTER_STREAM_BITRATE_BPS,
              Math.min(maxBitrateBps, policyMaxBitrateBps),
            );
          }
        }
        const safeParams = {
          ...params,
          ...(params.maxFps !== undefined ? { maxFps: stream.rate.maxFps } : {}),
          ...(params.maxBitrateBps !== undefined ? { maxBitrateBps: stream.rate.maxBitrateBps } : {}),
          ...(params.maxWidth !== undefined ? { maxWidth: Math.min(params.maxWidth, 4096) } : {}),
          ...(params.maxHeight !== undefined ? { maxHeight: Math.min(params.maxHeight, 4096) } : {}),
        };
        await this.reconfigureSessionStream(
          sessionId,
          stream,
          {
            ...(qualityPreset !== undefined
              ? computerCaptureSize(session.target.bounds, qualityPreset, session.target.pixelScale)
              : safeParams),
            ...(roi && roi.nw > 0 && roi.nh > 0 ? { roi: [roi.nx, roi.ny, roi.nw, roi.nh] } : {}),
          },
          signal,
        );
      }
      return { ok: true };
    }

    if (envelope.type === "stream.request_idr") {
      this.assertSessionViewable(session, actor);
      const streamId = this.getSessionStreamId(sessionId);
      if (streamId && this.ipc.isConnected()) {
        await this.ipc.requestIdr({ streamId }, signal).catch(() => {});
      }
      return { ok: true };
    }

    if (envelope.type === "cursor.hit_test") {
      this.assertSessionViewable(session, actor);
      let res: {
        shape: ComputerControlEnvelope extends { type: "cursor.hit_result"; shape: infer S } ? S : never;
        role: string;
        elementRect: { nx: number; ny: number; nw: number; nh: number } | null;
        interactive: boolean;
      };
      try {
        res = (await this.ipc.cursorHitTest(
          {
            targetId: session.targetId,
            nx: envelope.nx,
            ny: envelope.ny,
            geometryEpoch: envelope.geometryEpoch,
          },
          signal,
        )) as typeof res;
      } catch (err) {
        throw this.mapIpcError(err);
      }
      return {
        type: "cursor.hit_result",
        reqId: envelope.reqId,
        shape: res.shape ?? "default",
        role: res.role ?? "",
        elementRect: res.elementRect ?? null,
        interactive: !!res.interactive,
      };
    }

    if (envelope.type === "cursor.pose") {
      this.assertCanControl(session, actor);
      this.ipc.notify("cursor.pose", { sessionId, ...envelope });
      return { ok: true };
    }

    if (envelope.type === "overlay.annotations.upsert") {
      return this.upsertAnnotations(
        sessionId,
        {
          annotations: envelope.annotations,
          ...(envelope.replace !== undefined ? { replace: envelope.replace } : {}),
        },
        actor,
        signal,
      );
    }

    if (envelope.type === "overlay.annotations.clear") {
      return this.clearAnnotations(sessionId, envelope.ids, actor, signal);
    }

    if (envelope.type === "voice.barge_in") {
      return this.triggerBargeIn(sessionId, envelope.reason ?? envelope.source, actor);
    }

    if (envelope.type === "input") {
      return this.dispatchInput(sessionId, envelope, actor, signal);
    }

    return { ok: true };
  }

  /** A frame sequence belongs to a single session. Realtime can sample newer
   * identical frames without delivering them, so check the last frame it sent. */
  private assertObservedFrame(session: ComputerSession, actor: ComputerActor, sequence?: number): void {
    if (sequence === undefined) return;
    const anchor = actor.liveModel
      ? this.liveRunner.getLatestFrame(session.id)?.anchor
      : this.latestFrameAnchors.get(session.id);
    const ageUs = anchor ? this.now() * 1000 - anchor.captureTsUs : Number.POSITIVE_INFINITY;
    if (
      !anchor ||
      ("retired" in anchor && anchor.retired) ||
      anchor.frameSeq !== sequence ||
      anchor.geometryEpoch !== session.target.geometryEpoch ||
      (anchor.displayId !== null &&
        session.target.displayId !== null &&
        anchor.displayId !== session.target.displayId) ||
      ageUs < -1000 ||
      ageUs > 15_000_000
    ) {
      throw new ComputerError(409, "stale_frame_nack", "Use a current frame of the selected target.", {
        observedFrameSeq: sequence,
        latestFrameSeq: anchor?.frameSeq ?? null,
        expectedGeometryEpoch: session.target.geometryEpoch,
      });
    }
  }

  private assertLiveAgentActionAllowed(session: ComputerSession, actor: ComputerActor): void {
    if (!isAutonomousComputerActor(actor)) return;
    if (session.mode !== "live") return;
    if (session.state === "stopped" || session.state === "closed") {
      throw new ComputerError(409, "session_stopped", "The operator stopped this session.");
    }
    if (!this.getSettings().live.enabled) {
      throw new ComputerError(
        403,
        "computer_live_disabled",
        "Computer Live mode is disabled in Host Computer settings",
      );
    }
    if (session.preempted) {
      throw new ComputerError(
        409,
        "physical_preempt",
        "Live session was preempted by user input or voice barge-in; wait for human resumption before acting",
      );
    }
    if (!actor.liveModel && session.agentId && session.agentId !== autonomousComputerActorId(actor)) {
      throw new ComputerError(403, "live_task_mismatch", "This Live session belongs to a different task.");
    }
    if (session.liveSubMode === "guide") {
      throw new ComputerError(
        403,
        "live_guide_mode_only",
        "Live session is in guide sub-mode; switch to act sub-mode before injecting OS input",
      );
    }
  }

  /** Pace complete automatic actions, never manual input or key/button releases.
   * A delayed action still has to pass the current target and lease checks. */
  private async paceLiveAction(session: ComputerSession, actor: ComputerActor, signal?: AbortSignal): Promise<void> {
    if (session.mode !== "live" || !isAutonomousComputerActor(actor)) return;
    const speed = this.getSettings().live.actionSpeed;
    const gap = speed === "slow" ? 500 : speed === "fast" ? 0 : 100;
    const now = performance.now();
    const due = Math.max(now, (this.lastLiveAction.get(session.id) ?? now - gap) + gap);
    if (due - now > 1000) throw new ComputerError(429, "live_action_busy", "Wait for the preceding Live action.");
    this.lastLiveAction.set(session.id, due);
    if (due > now) {
      await this.runTrackedSessionCall(session.id, signal, async (bounded) => {
        await delay(Math.ceil(due - now), undefined, { signal: bounded }).catch(() => {
          throw new ComputerError(409, "cancelled", "The pending Live action was cancelled.");
        });
      });
      this.recheckLiveInput(session, actor, signal);
    }
  }

  private async runObserveAfter(
    session: ComputerSession,
    opts: ComputerObserveAfterOptions | undefined,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{ observe: ComputerActionObserveResult; damageSettledMs: number } | null> {
    if (!opts || opts.mode === "none") return null;
    const tStart = performance.now();
    const settleMs = Math.max(0, Math.min(5_000, opts.settleMs ?? 0));
    if (settleMs > 0) {
      await delay(settleMs, undefined, { signal });
    }
    const tAfterSettle = performance.now();
    const wantFrame = opts.mode === "frame" || opts.mode === "both";
    const wantAx = opts.mode === "ax_diff" || opts.mode === "both";

    let frameSeq: number | undefined;
    let captureTsUs: number | undefined;
    let geometryEpoch = session.target.geometryEpoch;
    let width: number | undefined;
    let height: number | undefined;
    let mimeType: string | undefined;
    let frameBase64: string | undefined;
    let axDiff: unknown;

    if (wantAx) {
      const inspected = await this.inspect(
        session.id,
        {
          since: "latest",
          screenshot: wantFrame ? this.getSettings().advanced.agentScreenshotFormat : "none",
        },
        actor,
        signal,
      ).catch(() => null);
      if (inspected) {
        geometryEpoch = inspected.geometryEpoch;
        axDiff = inspected.diff ?? inspected.elements ?? { unchanged: Boolean(inspected.unchanged) };
        if (wantFrame && inspected.screenshotBase64) {
          frameBase64 = inspected.screenshotBase64;
          mimeType = inspected.screenshotMime ?? "image/jpeg";
          if (inspected.width) width = inspected.width;
          if (inspected.height) height = inspected.height;
        }
      }
    }

    if (wantFrame && frameBase64 === undefined) {
      const frame = await this.getAiVisionFrame(
        session.id,
        { forceFresh: true, ...(opts.maxEdge !== undefined ? { maxEdge: opts.maxEdge } : {}) },
        actor,
        signal,
      ).catch(() => null);
      if (frame) {
        frameBase64 = frame.frameBase64;
        mimeType = frame.mimeType;
        width = frame.width;
        height = frame.height;
        frameSeq = frame.anchor.frameSeq;
        captureTsUs = frame.anchor.captureTsUs;
        geometryEpoch = frame.anchor.geometryEpoch;
      }
    }

    // Only an actual inline screenshot needs a Host-issued frame anchor.
    // A tree-only or failed observation must not advance the vision fence.
    if (frameSeq === undefined && frameBase64) {
      const prev = this.latestFrameAnchors.get(session.id);
      frameSeq = (prev?.frameSeq ?? 0) + 1;
      captureTsUs = this.now() * 1000;
      this.latestFrameAnchors.set(session.id, {
        frameSeq,
        captureTsUs,
        geometryEpoch,
        displayId: session.target.displayId,
      });
    }

    const tDone = performance.now();
    const settleUs = Math.max(0, Math.round((tAfterSettle - tStart) * 1000));
    const observeUs = Math.max(0, Math.round((tDone - tAfterSettle) * 1000));
    return {
      damageSettledMs: Math.max(0, Math.round((tDone - tStart) * 100) / 100),
      observe: {
        ...(frameSeq !== undefined ? { frameSeq } : {}),
        ...(captureTsUs !== undefined ? { captureTsUs } : {}),
        geometryEpoch,
        ...(width !== undefined && width > 0 ? { width } : {}),
        ...(height !== undefined && height > 0 ? { height } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(frameBase64 !== undefined ? { frameBase64 } : {}),
        ...(axDiff !== undefined ? { axDiff } : {}),
        timingsUs: { settleUs, observeUs },
      },
    };
  }

  private recordActionFailure(
    session: ComputerSession,
    actor: ComputerActor,
    actionKind: string,
    started: number,
    error: unknown,
  ): never {
    const outcome =
      error instanceof ComputerError
        ? error.code === "physical_preempt" || error.code === "cancelled"
          ? "preempted"
          : error.code === "input_unknown"
            ? "unknown"
            : error.status === 403
              ? "denied"
              : "failed"
        : "failed";
    this.telemetry.record({
      sessionId: session.id,
      ts: this.now(),
      agentId: autonomousComputerActorId(actor) ?? session.agentId ?? null,
      mode: session.mode ?? "background",
      actionKind,
      outcome,
      totalStepMs: Math.max(0, performance.now() - started),
    });
    throw error;
  }

  async dispatchInput(
    sessionId: string,
    body: LiveInputBody,
    actor: ComputerActor,
    signal?: AbortSignal,
    onDispatch?: () => void,
  ): Promise<ComputerInputResult> {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const started = performance.now();
    try {
      return await this.performInput(session, body, actor, signal, onDispatch);
    } catch (error) {
      if (!isAutonomousComputerActor(actor) && body.action.kind === "pointer_move") throw error;
      return this.recordActionFailure(session, actor, `input.${body.action.kind}`, started, error);
    }
  }

  private async performInput(
    session: ComputerSession,
    body: LiveInputBody,
    actor: ComputerActor,
    signal?: AbortSignal,
    onDispatch?: () => void,
  ): Promise<ComputerInputResult> {
    const stepStarted = performance.now();
    const sessionId = session.id;
    this.assertLiveAgentActionAllowed(session, actor);
    // A rejected operation must not acquire a lease. Key and button releases
    // retain their normal checks so an interruption cannot trap held input.
    const release = body.action.kind === "pointer_up" || body.action.kind === "key_up";
    const preflight =
      session.mode === "live" && !release && isAutonomousComputerActor(actor)
        ? this.liveRunner.standardActionSignal(session.id, signal)
        : signal;

    let leaseId = body.leaseId;
    if (!leaseId && isAutonomousComputerActor(actor)) {
      leaseId = this.ensureControlLease(session, actor).id;
    }
    this.touchActivity(sessionId);
    const active = this.assertValidLease(sessionId, leaseId, actor);
    // Sliding TTL renewal during continuous interaction so active control never drops mid-session.
    const slideNow = this.now();
    if (active.lease.expiresAt - slideNow < DEFAULT_LEASE_TTL_MS / 2) {
      clearTimeout(active.timer);
      const nextExpiresAt = slideNow + DEFAULT_LEASE_TTL_MS;
      active.lease = { ...active.lease, expiresAt: nextExpiresAt };
      const nextTimer = setTimeout(() => {
        if (this.leases.get(sessionId)?.lease.id === active.lease.id) {
          this.revokeLeaseInternal(sessionId, { kind: "local-operator", actorId: "system" }, "lease.expired");
        }
      }, DEFAULT_LEASE_TTL_MS);
      nextTimer.unref?.();
      active.timer = nextTimer;
    }

    const safetyStart = performance.now();
    if (isAutonomousComputerActor(actor)) {
      this.enforceAgentActionRateAndFence(session, actor);
      // Check pointer hit-test for password field protection
      const settings = this.getSettings();
      const shouldBlockPassword =
        actor.kind === "companion_turn"
          ? Boolean(actor.companionPrincipal?.computerScope?.blockPasswordFields ?? true)
          : true;
      const isLive = session.mode === "live";
      const input = body.action;
      if (isLive && ["click", "drag", "hotkey", "key_press", "text"].includes(input.kind)) {
        await this.paceLiveAction(session, actor, preflight);
        this.recheckLiveInput(session, actor, preflight);
        this.assertValidLease(sessionId, leaseId, actor);
      }
      const click = input.kind === "click" || input.kind === "pointer_down";
      if (
        (shouldBlockPassword || isLive) &&
        this.secureFocus.has(sessionId) &&
        (input.kind === "text" || input.kind === "key_press" || input.kind === "key_down")
      ) {
        await this.handleSensitiveFieldTrigger(session, actor, "Secure input has focus", settings);
      }
      const reviewTarget =
        (shouldBlockPassword || isLive) && click
          ? await this.preflightPasswordCheck(session, input, actor, settings, preflight)
          : false;
      if (settings.safety.confirmHighRiskActions || isLive) {
        const confirmClick = isLive && click && (reviewTarget || settings.live.clickPacing === "confirm");
        await this.maybeAwaitHighRiskApproval(session, input, actor, preflight, confirmClick);
      }
      this.recheckLiveInput(session, actor, preflight);
      this.assertValidLease(sessionId, leaseId, actor);
    }
    const safetyWaitMs = Math.max(0, Math.round((performance.now() - safetyStart) * 100) / 100);

    const action = body.action;
    const expectedGeometryEpoch =
      body.expectedGeometryEpoch ?? ("expectedGeometryEpoch" in action ? action.expectedGeometryEpoch : undefined);
    const observedFrameSeq =
      body.observedFrameSeq ?? ("observedFrameSeq" in action ? action.observedFrameSeq : undefined);
    this.assertObservedFrame(session, actor, observedFrameSeq);
    if (
      expectedGeometryEpoch !== undefined &&
      expectedGeometryEpoch !== session.target.geometryEpoch &&
      (expectedGeometryEpoch !== 0 || session.target.geometryEpoch !== 0)
    ) {
      void this.refreshSessionTarget(sessionId).catch(() => {});
      throw new ComputerError(
        409,
        "stale_frame_nack",
        `Stale geometryEpoch ${expectedGeometryEpoch} (expected ${session.target.geometryEpoch})`,
        { expectedGeometryEpoch: session.target.geometryEpoch },
      );
    }
    if ("geometryEpoch" in action && action.geometryEpoch !== session.target.geometryEpoch) {
      // Allow 0 if target epoch is 0; reject mismatched stale epoch and trigger a
      // background target refresh so a stale session record heals instead of dead-ending.
      if (action.geometryEpoch !== 0 || session.target.geometryEpoch !== 0) {
        void this.refreshSessionTarget(sessionId).catch(() => {});
        throw new ComputerError(
          409,
          "stale_epoch",
          `Stale geometryEpoch ${action.geometryEpoch} (expected ${session.target.geometryEpoch})`,
        );
      }
    }

    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      const ipcStart = performance.now();
      try {
        let rpcResult: unknown;
        const actorKind: "agent" | "human" = isAutonomousComputerActor(actor) ? "agent" : "human";
        // Start the Live observation clock only after approval, lease and
        // frame checks. It must not include the operator's decision time.
        onDispatch?.();
        if (action.kind === "text") {
          rpcResult = await this.ipc.inputText(
            { targetId: session.targetId, sessionId, text: action.text, actorKind },
            bounded,
          );
        } else if (
          action.kind === "key_down" ||
          action.kind === "key_up" ||
          action.kind === "key_press" ||
          action.kind === "hotkey"
        ) {
          const op =
            action.kind === "key_down"
              ? "down"
              : action.kind === "key_up"
                ? "up"
                : action.kind === "key_press"
                  ? "press"
                  : "hotkey";
          rpcResult = await this.ipc.inputKey(
            {
              targetId: session.targetId,
              sessionId,
              actorKind,
              op,
              ...("key" in action ? { key: action.key } : {}),
              ...("code" in action && action.code ? { code: action.code } : {}),
              ...("repeat" in action && action.repeat !== undefined ? { repeat: action.repeat } : {}),
              ...("keys" in action ? { keys: action.keys } : {}),
              ...("modifiers" in action && action.modifiers ? { modifiers: action.modifiers } : {}),
              ...(observedFrameSeq !== undefined ? { observedFrameSeq } : {}),
              ...(expectedGeometryEpoch !== undefined ? { expectedGeometryEpoch } : {}),
            },
            bounded,
          );
        } else {
          rpcResult = await this.ipc.inputPointer(
            {
              targetId: session.targetId,
              sessionId,
              geometryEpoch: action.geometryEpoch,
              actorId: actor.actorId,
              actorKind,
              ...(body.preserveHostPointer === true &&
                !isAutonomousComputerActor(actor) && { preserveHostPointer: true }),
              expectedPid: session.target.pid,
              expectedWidth: session.target.bounds.width,
              expectedHeight: session.target.bounds.height,
              action: action.kind,
              ...("nx" in action ? { nx: action.nx, ny: action.ny } : {}),
              ...("fromNx" in action
                ? { nx: action.fromNx, ny: action.fromNy, toNx: action.toNx, toNy: action.toNy }
                : {}),
              ...("button" in action && action.button ? { button: action.button } : {}),
              ...("clickCount" in action && action.clickCount ? { clickCount: action.clickCount } : {}),
              ...("dx" in action ? { dx: action.dx, dy: action.dy } : {}),
              ...("smooth" in action && action.smooth !== undefined ? { smooth: action.smooth } : {}),
              ...("modifiers" in action && action.modifiers ? { modifiers: action.modifiers } : {}),
              ...(observedFrameSeq !== undefined ? { observedFrameSeq } : {}),
              ...(expectedGeometryEpoch !== undefined ? { expectedGeometryEpoch } : {}),
            },
            bounded,
          );
        }
        const ipcDispatchMs = Math.max(0, Math.round((performance.now() - ipcStart) * 100) / 100);

        const confirmed =
          typeof rpcResult === "object" &&
          rpcResult !== null &&
          "effect" in rpcResult &&
          (rpcResult as { effect?: string }).effect === "confirmed";

        // Non-high-risk `ok` audits batch in a <= 150ms flush window (<= 250ms budget) so SQLite
        // never stalls live frame delivery or action-observe loops, while keeping in-memory ring immediate.
        const isTransientHuman =
          !isAutonomousComputerActor(actor) &&
          (action.kind === "pointer_move" ||
            action.kind === "wheel" ||
            action.kind === "key_up" ||
            action.kind === "pointer_down" ||
            action.kind === "pointer_up");
        if (!isTransientHuman) {
          this.enqueueHumanAudit({
            sessionId,
            actor,
            eventType: `input.${action.kind}`,
            targetId: session.targetId,
            detail: { leaseId: active.lease.id },
            outcome: "ok",
          });
        }

        const observed = await this.runObserveAfter(session, body.observeAfter, actor, bounded);
        if (!isTransientHuman || observed) {
          const totalStepMs = Math.max(0, Math.round((performance.now() - stepStarted) * 100) / 100);
          this.telemetry.record({
            ts: this.now(),
            sessionId,
            agentId: autonomousComputerActorId(actor) ?? session.agentId ?? null,
            mode: session.mode ?? "background",
            actionKind: `input.${action.kind}`,
            outcome: "ok",
            ...(safetyWaitMs > 0 ? { safetyWaitMs } : {}),
            ipcDispatchMs,
            ...(observed ? { damageSettledMs: observed.damageSettledMs } : {}),
            totalStepMs,
          });
        }

        return {
          status: confirmed ? "confirmed" : "sent",
          ...(observed ? { observe: observed.observe } : {}),
        };
      } catch (err) {
        if (isAutonomousComputerActor(actor) && isPasswordFieldError(err)) {
          await this.handleSensitiveFieldTrigger(session, actor, "Daemon reported password or sensitive dialog");
        }
        if (isUnknownInputError(err)) {
          this.revokeLeaseInternal(sessionId, actor, "input_unknown", session, "unknown");
          throw new ComputerError(409, "input_unknown", "Input outcome could not be determined; lease revoked");
        }
        const mapped = this.mapIpcError(err);
        if (mapped.code === "stale_epoch" || mapped.code === "stale_frame_nack") {
          await this.refreshSessionTarget(sessionId, signal).catch(() => {});
        }
        throw mapped;
      }
    });
  }

  // ScreenCaptureKit's display audio is not cropped or redacted. Mirror the
  // native Studio check before exposing this option, even with no blocked app open.
  canRecordStudioSystemAudio() {
    const settings = this.getSettings();
    return (
      settings.live.blackoutMode === "off" ||
      (!settings.live.customRedactedRects.length && !this.getBaseSensitivePatterns(settings).length)
    );
  }

  canRecordStudioAppAudio() {
    const { live } = this.getSettings();
    return live.blackoutMode === "off" || !live.customRedactedRects.length;
  }

  private protectedAreas(target: ComputerTarget) {
    const settings = this.getSettings();
    if (settings.live.blackoutMode === "off") return [];
    if (this.getBaseSensitivePatterns(settings).some((pattern) => isSensitiveAppMatch(target, pattern))) {
      return [{ nx: 0, ny: 0, nw: 1, nh: 1 }];
    }
    return settings.live.customRedactedRects.filter(
      (area) => area.nw > 0 && area.nh > 0 && (area.displayId === null || area.displayId === target.displayId),
    );
  }

  private assertCanRunUnfilteredTools(target: ComputerTarget) {
    if (this.protectedAreas(target).length > 0) {
      throw new ComputerError(
        403,
        "blackout_blocked",
        "Use individual Computer actions while this target has protected areas.",
      );
    }
  }

  private inspectScope(session: ComputerSession, actor: ComputerActor): string {
    const { target } = session;
    // Only compare identity and authorization. Lease expiry renewals, window
    // titles, and the optional screenshot encoding do not change the AX view.
    return JSON.stringify([
      session.targetId,
      target.kind,
      target.pid,
      target.windowId,
      target.displayId,
      target.geometryEpoch,
      target.bounds,
      target.pixelScale,
      session.workspaceId,
      session.agentId,
      session.mode,
      session.liveSubMode,
      session.isolationMode,
      session.controller.leaseId,
      session.mode === "live" ? this.liveRunner.getStatus(session.id).liveRunId : null,
      actor.kind,
      actor.actorId,
      actor.liveModel,
      actor.deviceGrant?.id,
      actor.agentPrincipal,
      actor.companionPrincipal,
    ]);
  }

  private assertCanInspect(session: ComputerSession, actor: ComputerActor) {
    const sessionId = session.id;
    this.assertSessionViewable(session, actor);
    if (actor.kind === "agent" && actor.agentPrincipal) {
      this.checkAgentTargetPolicy(
        session.target,
        actor.agentPrincipal,
        this.getSettings(),
        this.resolveIsolationMode(this.getSettings(), actor, session.isolationMode),
        sessionId,
      );
    } else if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      this.checkCompanionTargetPolicy(
        session.target,
        actor.companionPrincipal,
        this.getSettings(),
        this.resolveIsolationMode(this.getSettings(), actor, session.isolationMode),
        sessionId,
      );
    }
  }

  // Keep background reads out of both the caller's native snapshot namespace
  // and the Host's inspection baselines, password and approval token tables.
  private async getLiveControls(sessionId: string, actor: ComputerActor, signal: AbortSignal) {
    const session = this.getSession(sessionId, actor);
    this.assertCanInspect(session, actor);
    const { target } = session;
    if (
      !actor.liveModel ||
      target.kind !== "window" ||
      target.pid === null ||
      target.windowId === null ||
      session.preempted ||
      !this.ipc.isConnected() ||
      this.protectedAreas(target).length
    )
      return;
    const scope = this.inspectScope(session, actor);
    const generation = this.ipcGeneration;
    await this.checkCapturePermission(signal);
    if (this.platform === "darwin") {
      const permissions = await this.permissionsCache.get("perms", (s) => this.ipc.permissionsStatus(s), signal);
      if (!permissions.accessibility) return;
    }
    await this.ensureLivePrivacy(signal);
    const policy = this.privacySync;
    const current = () => {
      signal.throwIfAborted();
      const updated = this.getSession(sessionId, actor);
      this.assertCanInspect(updated, actor);
      return (
        !updated.preempted &&
        generation === this.ipcGeneration &&
        policy === this.privacySync &&
        scope === this.inspectScope(updated, actor) &&
        !this.protectedAreas(updated.target).length
      );
    };
    if (!current()) return;
    const { advanced } = this.getSettings();
    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      const raw = await this.ipc.agentTool<AgentToolResult>(
        {
          name: "get_window_state",
          session: `live-view-${sessionId}`,
          args: {
            pid: target.pid,
            window_id: target.windowId,
            tree_format: "elements",
            include_accessibility_tree: true,
            include_screenshot: false,
            max_elements: Math.min(160, advanced.axMaxElements),
            max_depth: Math.min(12, advanced.axMaxDepth),
            ...(this.platform === "darwin" ? { timeout_ms: 120 } : {}),
          },
        },
        bounded,
        350,
      );
      bounded.throwIfAborted();
      if (!current()) return;
      const { structured } = unwrapAgentToolResult(raw, "get_window_state");
      if (
        structured.pid !== target.pid ||
        structured.window_id !== target.windowId ||
        (structured.ax_host_window_id != null && structured.ax_host_window_id !== target.windowId) ||
        (structured.geometryEpoch !== undefined && structured.geometryEpoch !== target.geometryEpoch) ||
        structured.degraded ||
        structured.degraded_reason ||
        !Array.isArray(structured.elements)
      )
        return;
      return visibleLiveControls(structured.elements, target.bounds);
    });
  }

  async inspect(
    sessionId: string,
    opts: {
      since?: number | string;
      query?: string;
      screenshot?: "none" | "jpeg" | "png";
      maxElements?: number;
      maxDepth?: number;
    } = {},
    actor: ComputerActor,
    signal?: AbortSignal,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanInspect(session, actor);
    const settings = this.getSettings();
    const screenshotFormat =
      opts.screenshot ?? (isAutonomousComputerActor(actor) ? settings.advanced.agentScreenshotFormat : "none");
    const protectedAreas = this.protectedAreas(session.target);
    const protectedRead = protectedAreas.length > 0;
    const maxElements = opts.maxElements ?? settings.advanced.axMaxElements;
    const maxDepth = opts.maxDepth ?? settings.advanced.axMaxDepth;
    const scope = this.inspectScope(session, actor);
    // Keep the query and caller details out of the per-session cache.
    const read: InspectRead = {
      scope: createHash("sha256")
        .update(JSON.stringify([scope, opts.query || null, maxElements, maxDepth]))
        .digest("hex"),
    };
    // Claim the slot before any await. Concurrent or failed reads have no
    // baseline, and a late result cannot replace a newer read's safety tables.
    const previous = this.inspectReads.get(sessionId);
    this.inspectReads.set(sessionId, read);
    const baseline = !protectedRead && previous?.scope === read.scope ? previous.baseline : undefined;
    // Native "latest" is window-scoped. Resolve it and the public numeric
    // revision only against the last compatible snapshot this caller received.
    const since =
      baseline &&
      (opts.since === "latest" ||
        opts.since === baseline.snapshotId ||
        opts.since === baseline.revision ||
        opts.since === String(baseline.revision))
        ? baseline.snapshotId
        : undefined;
    const assertCurrent = () => {
      const current = this.getSession(sessionId, actor);
      this.assertSessionViewable(current, actor);
      if (this.inspectReads.get(sessionId) !== read || this.inspectScope(current, actor) !== scope) {
        throw new ComputerError(409, "stale_snapshot", "The selected view changed during inspection.");
      }
    };
    if (protectedRead || session.mode === "live") {
      await this.ensureLivePrivacy(signal);
      assertCurrent();
    }
    const policy = this.privacySync;
    this.touchActivity(sessionId);

    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      try {
        const isWindowTarget = session.target.kind === "window";
        if (isWindowTarget && (session.target.pid === null || session.target.windowId === null)) {
          throw new ComputerError(
            409,
            "surface_identity_unproven",
            "The selected window's owner could not be verified",
          );
        }
        // Display targets have no AX tree; skip full PNG capture when screenshot === "none".
        if (!isWindowTarget && screenshotFormat === "none") {
          const rev = (this.inspectRevisions.get(sessionId) ?? 0) + 1;
          this.inspectRevisions.set(sessionId, rev);
          return {
            sessionId,
            targetId: session.targetId,
            geometryEpoch: session.target.geometryEpoch,
            revision: rev,
            ...(opts.since !== undefined ? { unchanged: true } : {}),
            appName: session.target.appName,
            elements: [],
            screenshotBase64: null,
            screenshotMime: null,
            width: Math.round(session.target.bounds.width) || null,
            height: Math.round(session.target.bounds.height) || null,
          };
        }
        const toolName = isWindowTarget ? "get_window_state" : "get_desktop_state";
        // Linux and Windows' window tool emits PNG and does not accept the macOS encoding options.
        const daemonPlatform = this.ipc.helloInfo()?.platform;
        const supportsWindowEncoding =
          daemonPlatform === undefined ? this.platform === "darwin" : daemonPlatform === "macos";
        const args: Record<string, unknown> = isWindowTarget
          ? {
              pid: session.target.pid,
              window_id: session.target.windowId,
              tree_format: "elements",
              include_accessibility_tree: true,
              include_screenshot: screenshotFormat !== "none",
              ...(supportsWindowEncoding && screenshotFormat !== "none" ? { screenshot_format: screenshotFormat } : {}),
              ...(supportsWindowEncoding && screenshotFormat === "jpeg"
                ? { screenshot_quality: Math.min(95, Math.max(1, settings.advanced.agentJpegQuality)) }
                : {}),
              max_elements: maxElements,
              max_depth: maxDepth,
              ...(since ? { since } : {}),
              ...(!protectedRead && opts.query ? { query: opts.query } : {}),
            }
          : {
              ...(session.target.displayId !== null ? { display_id: session.target.displayId } : {}),
              screenshot_format: screenshotFormat,
              ...(screenshotFormat === "jpeg"
                ? { screenshot_quality: Math.min(95, Math.max(1, settings.advanced.agentJpegQuality)) }
                : {}),
            };
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: toolName,
            session: sessionId,
            args,
          },
          bounded,
        );
        const { structured, content } = unwrapAgentToolResult(raw, toolName);
        bounded.throwIfAborted();
        if (this.privacySync !== policy) {
          throw new ComputerError(409, "privacy_changed", "Screen privacy settings changed.");
        }
        assertCurrent();
        if (
          isWindowTarget &&
          ((typeof structured.pid === "number" && structured.pid !== session.target.pid) ||
            (typeof structured.window_id === "number" && structured.window_id !== session.target.windowId) ||
            (typeof structured.geometryEpoch === "number" && structured.geometryEpoch !== session.target.geometryEpoch))
        ) {
          throw new ComputerError(409, "stale_snapshot", "The driver returned a different window or geometry.");
        }
        const rev = (this.inspectRevisions.get(sessionId) ?? 0) + 1;
        this.inspectRevisions.set(sessionId, rev);
        const imageBlock = content.find((b) => b?.type === "image" && typeof b.data === "string");
        const screenshotBase64 =
          typeof structured.screenshot_png_b64 === "string"
            ? structured.screenshot_png_b64
            : typeof structured.screenshot_b64 === "string"
              ? structured.screenshot_b64
              : typeof structured.screenshotBase64 === "string"
                ? structured.screenshotBase64
                : (imageBlock?.data ?? null);
        const structuredMime = structured.screenshot_mime_type;
        const fallbackMime =
          screenshotFormat === "jpeg" && (!isWindowTarget || supportsWindowEncoding) ? "image/jpeg" : "image/png";
        const screenshotMime = screenshotBase64
          ? (imageBlock?.mimeType ?? (typeof structuredMime === "string" ? structuredMime : fallbackMime))
          : null;
        // An accessibility node can contain an entire document. Never return
        // unlocated text, raw diffs or observations when a mask applies.
        const elements = Array.isArray(structured.elements)
          ? this.normalizeInspectElements(sessionId, structured.elements, session.target.bounds, protectedAreas)
          : undefined;
        const revision = typeof structured.revision === "number" ? structured.revision : rev;
        const snapshotId = typeof structured.snapshot_id === "string" ? structured.snapshot_id : undefined;
        // Delta elements contain only added and changed rows. When a security
        // check depends on a token or focus, refresh the complete set next time.
        const sensitive = this.sensitiveTokensBySession.has(sessionId) || this.secureFocus.has(sessionId);
        const diff = protectedRead || sensitive ? undefined : (structured.diff ?? structured.tree_diff);
        if (
          isWindowTarget &&
          !protectedRead &&
          !sensitive &&
          !this.reviewTokensBySession.has(sessionId) &&
          snapshotId &&
          snapshotId.toLowerCase() !== "latest" &&
          elements &&
          !structured.degraded &&
          !structured.truncated
        ) {
          read.baseline = { revision, snapshotId };
        }
        const needle = protectedRead ? opts.query?.toLowerCase() : undefined;
        const normalizedElements = needle ? elements?.filter((el) => matchElementText(el, needle)) : elements;
        return {
          sessionId,
          targetId: session.targetId,
          geometryEpoch:
            typeof structured.geometryEpoch === "number" ? structured.geometryEpoch : session.target.geometryEpoch,
          revision,
          ...(typeof structured.unchanged === "boolean"
            ? { unchanged: structured.unchanged }
            : !protectedRead && structured.since_status === "no_change"
              ? { unchanged: true }
              : {}),
          ...(snapshotId ? { snapshotId } : {}),
          appName: session.target.appName,
          ...(normalizedElements !== undefined ? { elements: normalizedElements } : {}),
          ...(!protectedRead && Array.isArray(structured.observations)
            ? { observations: structured.observations }
            : {}),
          ...(diff !== undefined ? { diff } : {}),
          screenshotBase64,
          screenshotMime,
          width: typeof structured.screenshot_width === "number" ? structured.screenshot_width : null,
          height: typeof structured.screenshot_height === "number" ? structured.screenshot_height : null,
        };
      } catch (err) {
        throw this.mapIpcError(err);
      }
    });
  }

  private normalizeInspectElements(
    sessionId: string,
    rawElements: unknown[],
    bounds: ComputerTarget["bounds"],
    protectedAreas: readonly { nx: number; ny: number; nw: number; nh: number }[],
  ): Array<{
    token: string;
    role: string;
    title: string | null;
    label: string | null;
    value: string | null;
    nx?: number;
    ny?: number;
    nw?: number;
    nh?: number;
    enabled?: boolean;
    focused?: boolean;
    isPassword?: boolean;
  }> {
    // Replace sensitive token set per fresh inspect snapshot so stale tokens from prior screens never accumulate.
    const sensitiveSet = new Set<string>();
    const review = new Set<string>();
    let focusedPassword = false;
    const out: Array<{
      token: string;
      role: string;
      title: string | null;
      label: string | null;
      value: string | null;
      nx?: number;
      ny?: number;
      nw?: number;
      nh?: number;
      enabled?: boolean;
      focused?: boolean;
      isPassword?: boolean;
    }> = [];
    for (const item of rawElements) {
      if (!item || typeof item !== "object") continue;
      const el = item as Record<string, unknown>;
      const token =
        typeof el.token === "string" ? el.token : typeof el.element_token === "string" ? el.element_token : "";
      if (!token) continue;
      const role = typeof el.role === "string" ? el.role : "unknown";
      const subrole = typeof el.subrole === "string" ? el.subrole : "";
      const title = typeof el.title === "string" ? el.title : null;
      const label = typeof el.label === "string" ? el.label : typeof el.name === "string" ? el.name : null;
      const value =
        typeof el.value === "string"
          ? el.value
          : typeof el.value === "number" || typeof el.value === "boolean"
            ? String(el.value)
            : null;
      const isPassword =
        el.isPassword === true ||
        el.is_password === true ||
        role === "AXSecureTextField" ||
        subrole === "AXSecureTextField";
      if (isPassword) sensitiveSet.add(token);
      if (isPassword && el.focused === true) focusedPassword = true;
      if (needsReview(label ?? "") || needsReview(title ?? "")) review.add(token);

      let nx = typeof el.nx === "number" ? el.nx : undefined;
      let ny = typeof el.ny === "number" ? el.ny : undefined;
      let nw = typeof el.nw === "number" ? el.nw : undefined;
      let nh = typeof el.nh === "number" ? el.nh : undefined;
      const frame = el.frame && typeof el.frame === "object" ? (el.frame as Record<string, unknown>) : null;
      if (frame && bounds.width > 0 && bounds.height > 0 && nx === undefined) {
        const fx = typeof frame.x === "number" ? frame.x : null;
        const fy = typeof frame.y === "number" ? frame.y : null;
        const fw = typeof frame.w === "number" ? frame.w : typeof frame.width === "number" ? frame.width : null;
        const fh = typeof frame.h === "number" ? frame.h : typeof frame.height === "number" ? frame.height : null;
        if (fx !== null && fy !== null && fw !== null && fh !== null) {
          nx = Math.min(1, Math.max(0, Number(((fx - bounds.x) / bounds.width).toFixed(4))));
          ny = Math.min(1, Math.max(0, Number(((fy - bounds.y) / bounds.height).toFixed(4))));
          nw = Math.min(1, Math.max(0, Number((fw / bounds.width).toFixed(4))));
          nh = Math.min(1, Math.max(0, Number((fh / bounds.height).toFixed(4))));
        }
      }

      if (protectedAreas.length > 0) {
        if (
          nx === undefined ||
          ny === undefined ||
          !nw ||
          !nh ||
          ![nx, ny, nw, nh].every(Number.isFinite) ||
          nx < 0 ||
          ny < 0 ||
          nw < 0 ||
          nh < 0
        )
          continue;
        // Round outward by a pixel so normalized-coordinate rounding cannot
        // expose an element on the protected edge.
        const dx = 1 / Math.max(1, bounds.width);
        const dy = 1 / Math.max(1, bounds.height);
        if (
          protectedAreas.some(
            (rect) =>
              nx < rect.nx + rect.nw + dx &&
              nx + nw > rect.nx - dx &&
              ny < rect.ny + rect.nh + dy &&
              ny + nh > rect.ny - dy,
          )
        )
          continue;
      }
      out.push({
        token,
        role,
        title,
        label,
        value: isPassword ? null : value,
        ...(nx !== undefined ? { nx } : {}),
        ...(ny !== undefined ? { ny } : {}),
        ...(nw !== undefined ? { nw } : {}),
        ...(nh !== undefined ? { nh } : {}),
        ...(typeof el.enabled === "boolean" ? { enabled: el.enabled } : {}),
        ...(typeof el.focused === "boolean" ? { focused: el.focused } : {}),
        ...(isPassword ? { isPassword: true } : {}),
      });
    }
    if (review.size) this.reviewTokensBySession.set(sessionId, review);
    else this.reviewTokensBySession.delete(sessionId);
    if (focusedPassword) this.secureFocus.add(sessionId);
    else this.secureFocus.delete(sessionId);
    if (sensitiveSet.size > 0) {
      this.sensitiveTokensBySession.set(sessionId, sensitiveSet);
    } else {
      this.sensitiveTokensBySession.delete(sessionId);
    }
    return out;
  }

  async act(
    sessionId: string,
    input: SemanticAction,
    actor: ComputerActor,
    signal?: AbortSignal,
    onDispatch?: () => void,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const started = performance.now();
    try {
      return await this.performSemanticAction(session, input, actor, signal, onDispatch);
    } catch (error) {
      return this.recordActionFailure(session, actor, "act", started, error);
    }
  }

  private async performSemanticAction(
    session: ComputerSession,
    input: SemanticAction,
    actor: ComputerActor,
    signal?: AbortSignal,
    onDispatch?: () => void,
  ) {
    const stepStarted = performance.now();
    const sessionId = session.id;
    this.assertLiveAgentActionAllowed(session, actor);
    if (
      input.expectedGeometryEpoch !== undefined &&
      input.expectedGeometryEpoch !== session.target.geometryEpoch &&
      (input.expectedGeometryEpoch !== 0 || session.target.geometryEpoch !== 0)
    ) {
      throw new ComputerError(
        409,
        "stale_frame_nack",
        `Stale geometryEpoch ${input.expectedGeometryEpoch} (expected ${session.target.geometryEpoch})`,
        { expectedGeometryEpoch: session.target.geometryEpoch },
      );
    }
    if (input.geometryEpoch !== undefined && input.geometryEpoch !== session.target.geometryEpoch) {
      throw new ComputerError(
        409,
        "stale_epoch",
        `Stale geometryEpoch ${input.geometryEpoch} (expected ${session.target.geometryEpoch})`,
      );
    }
    this.assertObservedFrame(session, actor, input.observedFrameSeq);
    if (isAutonomousComputerActor(actor)) {
      const preflight = session.mode === "live" ? this.liveRunner.standardActionSignal(session.id, signal) : signal;
      this.enforceAgentActionRateAndFence(session, actor);
      if (session.mode === "live") {
        await this.paceLiveAction(session, actor, preflight);
        this.recheckLiveInput(session, actor, preflight);
      }
      const shouldBlockPassword =
        actor.kind === "companion_turn"
          ? Boolean(actor.companionPrincipal?.computerScope?.blockPasswordFields ?? true)
          : true;
      if (
        (shouldBlockPassword || session.mode === "live") &&
        this.sensitiveTokensBySession.get(sessionId)?.has(input.token)
      ) {
        await this.handleSensitiveFieldTrigger(session, actor, "Element is a password field (AXSecureTextField)");
      }
      if (
        session.mode === "live" &&
        (this.reviewTokensBySession.get(sessionId)?.has(input.token) ||
          (input.op === "menu" && needsReview(input.menuPath ?? input.token)) ||
          (this.getSettings().live.clickPacing === "confirm" && input.op.includes("click")))
      ) {
        await this.awaitActionApproval(session, actor, input.op, input.op, null, preflight);
        this.recheckLiveInput(session, actor, preflight);
      }
      if (session.mode === "live") this.assertObservedFrame(session, actor, input.observedFrameSeq);
    }
    const lease = this.ensureControlLease(session, actor);
    this.touchActivity(sessionId);
    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      const ipcStart = performance.now();
      try {
        const toolName =
          input.op === "set-value"
            ? "set_value"
            : input.op === "menu"
              ? "invoke_menu"
              : input.op === "double-click"
                ? "double_click"
                : input.op === "right-click"
                  ? "right_click"
                  : "click";

        const isolationMode = this.resolveIsolationMode(this.getSettings(), actor, session.isolationMode);
        const deliveryMode =
          session.mode === "live" || isolationMode === "allow_foreground" ? "foreground" : "background";

        let args: Record<string, unknown>;
        if (toolName === "set_value") {
          args = {
            ...(session.target.pid !== null ? { pid: session.target.pid } : {}),
            element_token: input.token,
            value: input.value ?? "",
          };
        } else if (toolName === "invoke_menu") {
          const pathSegments = (input.menuPath ?? input.token)
            .split(/\s*>\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (session.target.pid === null || session.target.windowId === null || pathSegments.length === 0) {
            throw new ComputerError(400, "bad_request", "Menu invocation requires window target and non-empty path");
          }
          args = {
            pid: session.target.pid,
            window_id: session.target.windowId,
            path: pathSegments,
            delivery_mode: deliveryMode,
          };
        } else {
          args = {
            ...(session.target.pid !== null ? { pid: session.target.pid } : {}),
            element_token: input.token,
            delivery_mode: deliveryMode,
          };
        }
        // The AX tools accept only their own arguments. Recheck the Host
        // fence after pacing or approval, just before dispatch.
        this.assertObservedFrame(session, actor, input.observedFrameSeq);
        const platform = this.ipc.helloInfo?.()?.platform ?? this.platform;
        if (
          (platform === "macos" || platform === "darwin") &&
          toolName !== "invoke_menu" &&
          input.observeAfter &&
          input.observeAfter.mode !== "none"
        ) {
          // The requested observation replaces the driver's extra window
          // report. Background focus suppression still runs in the driver.
          args.post_action_wait = "none";
        }

        onDispatch?.();
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: toolName,
            session: sessionId,
            args,
          },
          bounded,
        );
        const ipcDispatchMs = Math.max(0, Math.round((performance.now() - ipcStart) * 100) / 100);
        const { structured } = unwrapAgentToolResult(raw, toolName);
        this.enqueueHumanAudit({
          sessionId,
          actor,
          eventType: `act.${input.op}`,
          targetId: session.targetId,
          detail: { leaseId: lease.id, token: input.token },
          outcome: "ok",
        });
        const confirmed = structured.effect === "confirmed" || structured.verified === true;
        const route =
          typeof structured.route === "string"
            ? structured.route
            : typeof structured.path === "string"
              ? structured.path
              : undefined;
        if (actor.kind === "agent") {
          const latest = this.repo.computerSession(sessionId) ?? session;
          this.emitAgentActivity(latest, actor, `Act: ${input.op}`, 1);
        }
        const observed = await this.runObserveAfter(session, input.observeAfter, actor, bounded);
        const totalStepMs = Math.max(0, Math.round((performance.now() - stepStarted) * 100) / 100);
        this.telemetry.record({
          ts: this.now(),
          sessionId,
          agentId: autonomousComputerActorId(actor) ?? session.agentId ?? null,
          mode: session.mode ?? "background",
          actionKind: `act.${input.op}`,
          outcome: "ok",
          ipcDispatchMs,
          ...(observed ? { damageSettledMs: observed.damageSettledMs } : {}),
          totalStepMs,
        });
        return {
          status: confirmed ? ("confirmed" as const) : ("sent" as const),
          ...(typeof structured.effect === "string" ? { effect: structured.effect } : {}),
          ...(route ? { route } : {}),
          geometryEpoch:
            typeof structured.geometryEpoch === "number" ? structured.geometryEpoch : session.target.geometryEpoch,
          ...(observed ? { observe: observed.observe } : {}),
        };
      } catch (err) {
        if (isAutonomousComputerActor(actor) && isPasswordFieldError(err)) {
          await this.handleSensitiveFieldTrigger(session, actor, "Element is a password field or sensitive dialog");
        }
        if (isUnknownInputError(err)) {
          this.revokeLeaseInternal(sessionId, actor, "input_unknown", session, "unknown");
          throw new ComputerError(409, "input_unknown", "Action outcome could not be determined; lease revoked");
        }
        throw this.mapIpcError(err);
      }
    });
  }

  async batch(
    sessionId: string,
    steps: readonly Record<string, unknown>[],
    actor: ComputerActor,
    signal?: AbortSignal,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (steps.length > 64) {
      throw new ComputerError(400, "bad_request", "Batch exceeds maximum of 64 steps");
    }
    this.assertCanRunUnfilteredTools(session.target);
    if (isAutonomousComputerActor(actor)) {
      this.assertLiveAgentActionAllowed(session, actor);
      if (session.mode === "live") {
        const preflight = this.liveRunner.standardActionSignal(session.id, signal);
        await this.awaitActionApproval(session, actor, "batch", "batch", null, preflight);
        this.recheckLiveInput(session, actor, preflight);
      }
      this.enforceAgentActionRateAndFence(session, actor, Math.max(1, steps.length));
    }
    const isolationMode = this.resolveIsolationMode(this.getSettings(), actor, session.isolationMode);
    const disallowForeground = isolationMode !== "allow_foreground";
    if (disallowForeground) {
      assertBatchStepsRespectIsolation(steps, session.target.kind === "window");
    }
    const lease = this.ensureControlLease(session, actor);
    this.touchActivity(sessionId);
    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      try {
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: "run_steps",
            session: sessionId,
            args: {
              steps,
              ...(session.target.pid !== null ? { pid: session.target.pid } : {}),
              ...(session.target.windowId !== null ? { window_id: session.target.windowId } : {}),
              ...(disallowForeground
                ? { delivery_mode: "background", foreground_fallback: false, _disallow_foreground: true }
                : {}),
            },
          },
          bounded,
          60_000,
        );
        const { structured } = unwrapAgentToolResult(raw, "run_steps");
        this.repo.write(() =>
          this.writeAudit({
            sessionId,
            actor,
            eventType: "batch",
            targetId: session.targetId,
            detail: { leaseId: lease.id, stepCount: steps.length },
            outcome: "ok",
          }),
        );
        const completedSteps =
          typeof structured.executed === "number"
            ? structured.executed
            : typeof structured.completedSteps === "number"
              ? structured.completedSteps
              : steps.length;
        const results = Array.isArray(structured.steps)
          ? structured.steps
          : Array.isArray(structured.results)
            ? structured.results
            : undefined;
        const diff = structured.observation ?? structured.diff;
        if (actor.kind === "agent") {
          const latest = this.repo.computerSession(sessionId) ?? session;
          this.emitAgentActivity(latest, actor, `Batch (${completedSteps} steps)`, Math.max(1, completedSteps));
        }
        return {
          sessionId,
          completedSteps,
          totalSteps: typeof structured.total === "number" ? structured.total : steps.length,
          geometryEpoch:
            typeof structured.geometryEpoch === "number" ? structured.geometryEpoch : session.target.geometryEpoch,
          ...(diff !== undefined ? { diff } : {}),
          ...(results ? { results } : {}),
        };
      } catch (err) {
        if (isAutonomousComputerActor(actor) && isPasswordFieldError(err)) {
          await this.handleSensitiveFieldTrigger(session, actor, "Batch encountered a password or sensitive dialog");
        }
        if (isUnknownInputError(err)) {
          this.revokeLeaseInternal(sessionId, actor, "input_unknown", session, "unknown");
          throw new ComputerError(409, "input_unknown", "Batch outcome unknown; lease revoked");
        }
        throw this.mapIpcError(err);
      }
    });
  }

  async script(
    sessionId: string,
    code: string,
    opts: { timeoutMs?: number },
    actor: ComputerActor,
    signal?: AbortSignal,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanScript(session, actor);
    this.assertCanRunUnfilteredTools(session.target);
    const settings = this.getSettings();
    if (!settings.safety.allowQuickJsScript) {
      this.repo.write(() =>
        this.writeAudit({
          sessionId,
          actor,
          eventType: "script",
          targetId: session.targetId,
          detail: { reason: "allowQuickJsScript=false" },
          outcome: "denied",
        }),
      );
      throw new ComputerError(403, "script_disabled", "QuickJS scripting is disabled by Computer safety settings");
    }
    if (isAutonomousComputerActor(actor)) {
      this.assertLiveAgentActionAllowed(session, actor);
      if (session.mode === "live") {
        const preflight = this.liveRunner.standardActionSignal(session.id, signal);
        await this.awaitActionApproval(session, actor, "script", "script", null, preflight);
        this.recheckLiveInput(session, actor, preflight);
      }
      this.enforceAgentActionRateAndFence(session, actor);
    }
    const isolationMode = this.resolveIsolationMode(settings, actor, session.isolationMode);
    const disallowForeground = isolationMode !== "allow_foreground";
    const lease = this.ensureControlLease(session, actor);
    this.touchActivity(sessionId);
    const scriptIpcTimeoutMs = Math.min(125_000, Math.max(15_000, (opts.timeoutMs ?? 30_000) + 5_000));
    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      try {
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: "run_script",
            session: sessionId,
            args: {
              script: code,
              ...(opts.timeoutMs !== undefined ? { timeout_ms: opts.timeoutMs } : {}),
              ...(disallowForeground ? { _disallow_foreground: true } : {}),
            },
          },
          bounded,
          scriptIpcTimeoutMs,
        );
        const { structured } = unwrapAgentToolResult(raw, "run_script");
        this.repo.write(() =>
          this.writeAudit({
            sessionId,
            actor,
            eventType: "script",
            targetId: session.targetId,
            detail: { leaseId: lease.id },
            outcome: "ok",
          }),
        );
        if (actor.kind === "agent") {
          const latest = this.repo.computerSession(sessionId) ?? session;
          this.emitAgentActivity(latest, actor, "Executed automation script", 1);
        }
        const resultValue = structured.value !== undefined ? structured.value : structured.result;
        const logsValue = Array.isArray(structured.console)
          ? (structured.console as string[])
          : Array.isArray(structured.logs)
            ? (structured.logs as string[])
            : undefined;
        return {
          sessionId,
          ok: structured.ok !== false,
          ...(resultValue !== undefined ? { result: resultValue } : {}),
          ...(logsValue ? { logs: logsValue } : {}),
          ...(structured.error !== undefined ? { error: structured.error as string | null } : {}),
        };
      } catch (err) {
        if (isAutonomousComputerActor(actor) && isPasswordFieldError(err)) {
          await this.handleSensitiveFieldTrigger(session, actor, "Script encountered a password or sensitive dialog");
        }
        if (isUnknownInputError(err)) {
          this.revokeLeaseInternal(sessionId, actor, "input_unknown", session, "unknown");
          throw new ComputerError(409, "input_unknown", "Script outcome unknown; lease revoked");
        }
        throw this.mapIpcError(err);
      }
    });
  }

  private async computeChangeSignature(
    session: ComputerSession,
    signal: AbortSignal,
  ): Promise<{ sig: string; geometryEpoch: number } | null> {
    try {
      if (session.target.kind === "window" && session.target.pid !== null && session.target.windowId !== null) {
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: "get_window_state",
            session: session.id,
            args: {
              pid: session.target.pid,
              window_id: session.target.windowId,
              tree_format: "elements",
              include_accessibility_tree: true,
              include_screenshot: false,
              max_elements: 80,
              max_depth: 5,
            },
          },
          signal,
        );
        const { structured } = unwrapAgentToolResult(raw, "get_window_state");
        const epoch =
          typeof structured.geometryEpoch === "number" ? structured.geometryEpoch : session.target.geometryEpoch;
        const elements = Array.isArray(structured.elements) ? structured.elements : [];
        const hash = createHash("sha256");
        hash.update(`w:${epoch}:${elements.length}:`);
        for (const item of elements) {
          if (item && typeof item === "object") {
            const el = item as Record<string, unknown>;
            hash.update(`${el.token ?? el.element_token ?? ""}|${el.title ?? ""}|${el.label ?? ""}|${el.value ?? ""};`);
          }
        }
        return { sig: hash.digest("hex"), geometryEpoch: epoch };
      }
      // Display target: lightweight low-quality JPEG hash detects visual change headlessly.
      const raw = await this.ipc.agentTool<AgentToolResult>(
        {
          name: "get_desktop_state",
          session: session.id,
          args: {
            ...(session.target.displayId !== null ? { display_id: session.target.displayId } : {}),
            screenshot_format: "jpeg",
            screenshot_quality: 35,
          },
        },
        signal,
      );
      const { structured, content } = unwrapAgentToolResult(raw, "get_desktop_state");
      const epoch =
        typeof structured.geometryEpoch === "number" ? structured.geometryEpoch : session.target.geometryEpoch;
      const imageBlock = content.find((b) => b?.type === "image" && typeof b.data === "string");
      const b64 =
        typeof structured.screenshot_b64 === "string"
          ? structured.screenshot_b64
          : typeof structured.screenshot_png_b64 === "string"
            ? structured.screenshot_png_b64
            : typeof structured.screenshotBase64 === "string"
              ? structured.screenshotBase64
              : (imageBlock?.data ?? "");
      const hash = createHash("sha256").update(`d:${epoch}:${b64}`).digest("hex");
      return { sig: hash, geometryEpoch: epoch };
    } catch {
      return null;
    }
  }

  async wait(
    sessionId: string,
    opts: { until: "change" | "text" | "element" | "gone"; text?: string; query?: string; timeoutMs?: number },
    actor: ComputerActor,
    signal?: AbortSignal,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertSessionViewable(session, actor);
    this.touchActivity(sessionId);
    const timeoutMs = Math.min(120_000, Math.max(100, opts.timeoutMs ?? 15_000));
    const started = this.now();

    return this.runTrackedSessionCall(sessionId, signal, async (bounded) => {
      if (opts.until === "change") {
        // When a live stream is active, damage.event delivers zero-latency change notifications;
        // when running headlessly without a viewer stream, pair damage.event with lightweight signature polling.
        const needsHeadlessPoll = !this.sessionStreams.has(sessionId);
        return new Promise<{ matched: boolean; geometryEpoch: number; elapsedMs: number }>((resolve, reject) => {
          let settled = false;
          let pollTimer: NodeJS.Timeout | null = null;
          let baselineSig: string | null = null;
          let lastEpoch = session.target.geometryEpoch;
          const finish = (res: { matched: boolean; geometryEpoch: number; elapsedMs: number }) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(res);
          };
          const failWait = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };
          const onDamage = (ev: { targetId: string; geometryEpoch: number }) => {
            if (ev.targetId !== session.targetId) return;
            finish({ matched: true, geometryEpoch: ev.geometryEpoch, elapsedMs: Math.max(0, this.now() - started) });
          };
          const onAbort = () => {
            failWait(new ComputerError(409, "cancelled", "Wait aborted"));
          };
          const timer = setTimeout(() => {
            finish({ matched: false, geometryEpoch: lastEpoch, elapsedMs: timeoutMs });
          }, timeoutMs);
          timer.unref?.();
          const cleanup = () => {
            clearTimeout(timer);
            if (pollTimer) {
              clearTimeout(pollTimer);
              pollTimer = null;
            }
            this.ipc.off("damage.event", onDamage);
            bounded.removeEventListener("abort", onAbort);
          };
          this.ipc.on("damage.event", onDamage);
          if (bounded.aborted) {
            onAbort();
            return;
          }
          bounded.addEventListener("abort", onAbort, { once: true });

          if (needsHeadlessPoll && this.ipc.isConnected()) {
            const pollIntervalMs = session.target.kind === "window" ? 350 : 500;
            const runPoll = async () => {
              if (settled || bounded.aborted) return;
              const sample = await this.computeChangeSignature(session, bounded);
              if (settled || bounded.aborted) return;
              if (sample) {
                lastEpoch = sample.geometryEpoch;
                if (baselineSig === null) {
                  baselineSig = sample.sig;
                } else if (sample.sig !== baselineSig) {
                  finish({
                    matched: true,
                    geometryEpoch: sample.geometryEpoch,
                    elapsedMs: Math.max(0, this.now() - started),
                  });
                  return;
                }
              }
              if (!settled && !bounded.aborted) {
                pollTimer = setTimeout(() => void runPoll(), pollIntervalMs);
                pollTimer.unref?.();
              }
            };
            void runPoll();
          }
        });
      }

      if (session.target.pid === null || session.target.windowId === null) {
        throw new ComputerError(400, "bad_request", "Wait for text/element/gone requires a window target");
      }

      const settings = this.getSettings();
      const needle = (opts.query ?? opts.text ?? "").trim().toLowerCase();
      const deadline = started + timeoutMs;
      let lastEpoch = session.target.geometryEpoch;
      let pollCount = 0;

      while (true) {
        if (bounded.aborted) {
          throw new ComputerError(409, "cancelled", "Wait aborted");
        }
        const raw = await this.ipc.agentTool<AgentToolResult>(
          {
            name: "get_window_state",
            session: sessionId,
            args: {
              pid: session.target.pid,
              window_id: session.target.windowId,
              tree_format: "elements",
              include_accessibility_tree: true,
              include_screenshot: false,
              max_elements: Math.min(200, settings.advanced.axMaxElements),
              max_depth: Math.min(8, settings.advanced.axMaxDepth),
              ...(needle ? { query: opts.query ?? opts.text } : {}),
            },
          },
          bounded,
        );
        const { structured, text } = unwrapAgentToolResult(raw, "get_window_state");
        if (typeof structured.geometryEpoch === "number") {
          lastEpoch = structured.geometryEpoch;
        }

        const areas = this.protectedAreas(session.target);
        const rawElements = Array.isArray(structured.elements) ? structured.elements : [];
        const elements = areas.length
          ? this.normalizeInspectElements(sessionId, rawElements, session.target.bounds, areas)
          : rawElements;
        const treeMarkdown = areas.length
          ? ""
          : typeof structured.tree_markdown === "string"
            ? structured.tree_markdown
            : text;
        const observations = !areas.length && Array.isArray(structured.observations) ? structured.observations : [];

        let present: boolean;
        if (opts.until === "element") {
          present = elements.length > 0 && (!needle || elements.some((el) => matchElementText(el, needle)));
        } else {
          // "text" or "gone"
          present =
            !needle ||
            treeMarkdown.toLowerCase().includes(needle) ||
            elements.some((el) => matchElementText(el, needle)) ||
            observations.some((obs) => matchElementText(obs, needle));
        }

        const matched = opts.until === "gone" ? !present : present;
        const elapsedMs = Math.max(0, this.now() - started);
        if (matched) {
          return { matched: true, geometryEpoch: lastEpoch, elapsedMs };
        }
        if (this.now() >= deadline) {
          return { matched: false, geometryEpoch: lastEpoch, elapsedMs: Math.min(timeoutMs, elapsedMs) };
        }

        pollCount += 1;
        const stepMs = pollCount <= 5 ? 200 : pollCount <= 15 ? 350 : 500;
        const remaining = Math.max(10, deadline - this.now());
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(new ComputerError(409, "cancelled", "Wait aborted"));
          };
          const timer = setTimeout(
            () => {
              bounded.removeEventListener("abort", onAbort);
              resolve();
            },
            Math.min(stepMs, remaining),
          );
          timer.unref?.();
          bounded.addEventListener("abort", onAbort, { once: true });
        });
      }
    });
  }

  requestHandoff(
    sessionId: string,
    input: { reason: string; kind?: ComputerHandoffKind },
    actor: ComputerActor,
  ): ComputerHandoffState {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    this.assertSessionViewable(session, actor);

    const active = this.leases.get(sessionId);
    this.dropLease(sessionId);
    void this.revokeLeaseInRust({
      sessionId,
      ...(active ? { leaseId: active.lease.id } : {}),
      reason: "handoff_requested",
    });

    const handoff: ComputerHandoffState = {
      handoffId: newId("ho"),
      agentId: autonomousComputerActorId(actor) ?? session.agentId ?? actor.actorId,
      reason: input.reason,
      kind: input.kind ?? "custom",
      status: "waiting",
      requestedAt: this.now(),
      resolvedAt: null,
      resolutionNote: null,
    };

    const updated: ComputerSession = {
      ...session,
      state: "handoff_waiting",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff,
      updatedAt: this.now(),
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.repo.computerHandoffRequested(sessionId, handoff);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "handoff.requested",
        targetId: session.targetId,
        detail: { handoffId: handoff.handoffId, kind: handoff.kind, reason: handoff.reason },
        outcome: "handoff",
      });
    });
    this.emitAgentActivity(updated, actor, `Handoff requested: ${handoff.reason}`, 0);

    return handoff;
  }

  cancelHandoff(
    sessionId: string,
    input: { handoffId?: string; note?: string | null },
    actor: ComputerActor,
  ): ComputerSession {
    const session = this.getSession(sessionId, actor);
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (isAutonomousComputerActor(actor) && session.agentId !== autonomousComputerActorId(actor)) {
      throw new ComputerError(
        403,
        "forbidden",
        "Only the owning Agent/Companion or a human operator can cancel a handoff",
      );
    }
    this.assertSessionViewable(session, actor);
    if (!session.handoff) {
      throw new ComputerError(409, "no_handoff", "Session has no active handoff");
    }
    if (input.handoffId && session.handoff.handoffId !== input.handoffId) {
      throw new ComputerError(409, "handoff_mismatch", "Handoff ID does not match active handoff");
    }

    const active = this.leases.get(sessionId);
    if (active && active.lease.holderKind === "human") {
      clearTimeout(active.timer);
      this.leases.delete(sessionId);
    }

    const now = this.now();
    const cancelled: ComputerHandoffState = {
      ...session.handoff,
      status: "cancelled",
      resolvedAt: now,
      resolutionNote: input.note ?? null,
    };
    const updated: ComputerSession = {
      ...session,
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: cancelled,
      updatedAt: now,
    };
    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "handoff.cancelled",
        targetId: session.targetId,
        detail: { handoffId: cancelled.handoffId, note: cancelled.resolutionNote },
        outcome: "ok",
      });
    });
    return updated;
  }

  resumeHandoff(
    sessionId: string,
    input: { handoffId?: string; note?: string | null },
    actor: ComputerActor,
  ): ComputerSession {
    this.assertHumanOnly(actor, "Resuming a handoff requires human operator confirmation");
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    const session = this.getSession(sessionId, actor);
    this.assertSessionViewable(session, actor);
    if (!session.handoff) {
      throw new ComputerError(409, "no_handoff", "Session has no active handoff");
    }
    if (input.handoffId && session.handoff.handoffId !== input.handoffId) {
      throw new ComputerError(409, "handoff_mismatch", "Handoff ID does not match active handoff");
    }

    const active = this.leases.get(sessionId);
    if (active && active.lease.holderKind === "human") {
      clearTimeout(active.timer);
      this.leases.delete(sessionId);
    }

    const now = this.now();
    const resolved: ComputerHandoffState = {
      ...session.handoff,
      status: "resumed",
      resolvedAt: now,
      resolutionNote: input.note ?? null,
    };
    const updated: ComputerSession = {
      ...session,
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: resolved,
      updatedAt: now,
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "handoff.resumed",
        targetId: session.targetId,
        detail: { handoffId: resolved.handoffId, note: resolved.resolutionNote },
        outcome: "ok",
      });
    });

    return updated;
  }

  async emergencyStop(
    sessionIdOrAll: string,
    reason: string | undefined,
    actor: ComputerActor,
    requestId?: string,
  ): Promise<{ stoppedCount: number; requestId?: string; sessionId?: string; state?: "stopped" | "unconfirmed" }> {
    this.assertHumanOnly(actor, "Emergency stop requires a human operator");
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }

    // Check the current grant even when the same request is redelivered.
    const targets =
      sessionIdOrAll === "all"
        ? this.listSessions(actor).filter((s) => s.state !== "closed")
        : [this.getSession(sessionIdOrAll, actor)];
    if (targets.some((s) => s.state === "closed")) {
      throw new ComputerError(409, "session_closed", "Cannot stop a closed Computer session");
    }
    const key = requestId && JSON.stringify([actor.kind, actor.actorId, actor.deviceGrant?.id, requestId]);
    let attempt = key ? this.emergencyStops.get(key) : undefined;
    if (attempt && (attempt.sessionId !== sessionIdOrAll || attempt.reason !== reason)) {
      throw new ComputerError(409, "request_id_conflict", "This stop request belongs to a different target or reason");
    }
    if (!attempt) {
      // Fence every target before waiting on any encoder or device. A failed
      // cleanup on one session must not prevent revocation on the others.
      const work = targets.map((session) => this.stopForEmergency(session, actor, reason));
      const result = Promise.allSettled(work).then((results) => {
        if (!requestId) {
          const failure = results.find((r) => r.status === "rejected");
          if (failure) throw failure.reason;
        }
        return results.every((r) => r.status === "fulfilled" && r.value);
      });
      attempt = {
        sessionId: sessionIdOrAll,
        reason,
        targets: new Set(targets.map((s) => s.id)),
        superseded: false,
        result,
      };
      if (key) {
        // Bounded in-process retry window. A new stop intent uses a fresh ID.
        if (this.emergencyStops.size >= 256) {
          const oldest = this.emergencyStops.keys().next().value;
          if (oldest !== undefined) this.emergencyStops.delete(oldest);
        }
        this.emergencyStops.set(key, attempt);
      }
    }
    const revoked = await attempt.result;
    const stoppedCount = attempt.targets.size;
    if (!requestId) return { stoppedCount };
    const confirmed =
      revoked &&
      !this.closed &&
      !attempt.superseded &&
      stoppedCount === targets.length &&
      targets.every(({ id }) => {
        const current = this.repo.computerSession(id);
        return (
          attempt.targets.has(id) &&
          current?.state === "stopped" &&
          current.controller.kind === "none" &&
          !current.pendingApproval &&
          current.recordingPath === null &&
          !this.leases.has(id) &&
          !this.liveRunner.isRunning(id) &&
          !this.closingSessions.has(id)
        );
      });
    return { stoppedCount, requestId, sessionId: sessionIdOrAll, state: confirmed ? "stopped" : "unconfirmed" };
  }

  private stopForEmergency(session: ComputerSession, actor: ComputerActor, reason: string | undefined) {
    const pending = this.stoppingSessions.get(session.id);
    if (pending && session.state === "stopped") return pending;
    const result = this.revokeForEmergency(session, actor, reason).finally(() => {
      if (this.stoppingSessions.get(session.id) === result) this.stoppingSessions.delete(session.id);
    });
    this.stoppingSessions.set(session.id, result);
    return result;
  }

  private async revokeForEmergency(session: ComputerSession, actor: ComputerActor, reason: string | undefined) {
    const id = session.id;
    const generation = this.ipcGeneration;
    this.cancelLiveStart(id);
    // The runner removes the generation and aborts its turns synchronously
    // before yielding to the provider's transport cleanup.
    void this.liveRunner.interrupt(id, "emergency_stop").catch(() => {});
    void this.liveRunner.stop(id).catch(() => {});
    this.cancelInFlightForSession(id);
    this.cancelPendingApproval(id, "deny");
    this.dropLease(id);
    const lease = this.revokeLeaseInRust({ sessionId: id, reason: "emergency_stop" });
    this.latestFrameAnchors.delete(id);
    this.inspectRevisions.delete(id);
    this.inspectReads.delete(id);
    this.sensitiveTokensBySession.delete(id);
    this.reviewTokensBySession.delete(id);
    this.secureFocus.delete(id);

    const updated: ComputerSession = {
      ...session,
      state: "stopped",
      transport: "none",
      ...(session.mode === "live" ? { liveSubMode: "guide" as const } : {}),
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      pendingApproval: null,
      updatedAt: this.now(),
    };
    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId: session.id,
        actor,
        eventType: "emergency_stop",
        targetId: session.targetId,
        detail: { reason: reason ?? "emergency_stop" },
        outcome: "ok",
      });
    });

    const checks: Promise<unknown>[] = [lease, ...(this.leaseSyncs.get(id) ?? [])];
    const media = this.mediaBroker?.closeSession(id, "emergency_stop");
    if (media) checks.push(media);
    if (this.recordingOperation?.sessionId === id) checks.push(this.recordingOperation.result);
    checks.push(this.finishSessionRecording(session));
    if (this.liveAnnotations.delete(id) && this.ipc.isConnected()) {
      const clear = this.ipc.overlayAnnotationsClear?.(
        { sessionId: id, targetId: session.targetId, reason: "emergency_stop" },
        AbortSignal.timeout(1_500),
      );
      checks.push(clear ? clear.then((r) => r.ok !== false) : Promise.resolve(false));
    }
    const results = await Promise.all(checks);
    return (
      !results.includes(false) &&
      generation === this.ipcGeneration &&
      this.ipc.isConnected() &&
      this.activeRecording?.sessionId !== id &&
      this.recordingOperation?.sessionId !== id
    );
  }

  async record(
    sessionId: string,
    input: { action: "start" | "stop" } & StudioRecordingOptions,
    actor: ComputerActor,
    signal?: AbortSignal,
  ) {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (
      this.closed ||
      this.closingSessions.has(sessionId) ||
      session.state === "closed" ||
      session.state === "stopped"
    ) {
      throw new ComputerError(409, "session_closed", "Cannot record a closed Computer session");
    }
    if (this.recordingOperation || (input.action === "start" && this.activeRecording)) {
      throw new ComputerError(409, "recording_busy", "Stop the active recording before starting another");
    }
    if (input.action === "start") this.enforceAgentActionRateAndFence(session, actor);
    signal?.throwIfAborted();
    this.touchActivity(sessionId);
    // After dispatch, always reconcile the driver's answer, even if the HTTP
    // client hangs up. Otherwise a live capture could lose its owning session.
    return this.dispatchRecording(session, input);
  }

  private async finishSessionRecording(session: ComputerSession) {
    // Handle a pending start and concurrent close/stop requests exactly once.
    while (this.recordingOperation?.sessionId === session.id) {
      await this.recordingOperation.result.catch(() => {});
    }
    if (this.activeRecording?.sessionId === session.id && this.ipc.isConnected()) {
      await this.dispatchRecording(session, { action: "stop" });
    }
  }

  private dispatchRecording(session: ComputerSession, input: { action: "start" | "stop" } & ComputerRecordingOptions) {
    const result = this.changeRecording(session, input).finally(() => {
      this.recordingOperation = null;
    });
    this.recordingOperation = { sessionId: session.id, result };
    return result;
  }

  private saveRecordingPath(sessionId: string, recordingPath: string | null) {
    if (this.closingSessions.has(sessionId) || (this.closed && recordingPath !== null)) return;
    const current = this.repo.computerSession(sessionId);
    if (!current || current.recordingPath === recordingPath) return;
    this.repo.write(() => this.repo.saveComputerSession({ ...current, recordingPath, updatedAt: this.now() }));
  }

  private async changeRecording(
    session: ComputerSession,
    input: { action: "start" | "stop" } & StudioRecordingOptions,
  ) {
    const { id: sessionId, target } = session;
    const call = async (name: "start_recording" | "stop_recording", args: Record<string, unknown>) => {
      try {
        return await this.ipc.agentTool<AgentToolResult>({ name, session: sessionId, args }, undefined, 30_000);
      } catch (err) {
        throw this.mapIpcError(err);
      }
    };

    if (input.action === "start") {
      const hello = this.ipc.helloInfo();
      const targeted = hello?.capabilities.targetedRecording === true;
      const platform = hello?.platform ?? this.platform;
      const protectedRecording =
        this.protectedAreas(target).length > 0 ||
        (session.mode === "live" && target.kind === "display" && this.getSettings().live.blackoutMode !== "off");
      if (protectedRecording) {
        if (!targeted || !hello?.capabilities.protectedRecording) {
          throw new ComputerError(
            409,
            "unsupported_recording_options",
            "This recording needs a driver that supports protected video.",
          );
        }
        await this.ensureLivePrivacy();
      }
      // Older drivers ignore unknown tool arguments and capture the default screen.
      if (
        !targeted &&
        (platform === "macos" ||
          platform === "darwin" ||
          input.fps !== undefined ||
          input.codec !== undefined ||
          input.quality !== undefined)
      ) {
        throw new ComputerError(
          409,
          "unsupported_recording_options",
          "Targeted recording requires macOS 14 or later and an updated Computer driver",
        );
      }
      if (
        input.studio &&
        (!targeted ||
          !hello?.capabilities.studioRecording ||
          (input.studio.application_audio &&
            (!hello.capabilities.studioApplicationAudio ||
              input.studio.system_audio ||
              protectedRecording ||
              target.kind !== "window" ||
              !this.canRecordStudioAppAudio())) ||
          (input.studio.system_audio &&
            (!this.canRecordStudioSystemAudio() ||
              protectedRecording ||
              target.kind !== "display" ||
              input.studio.region)) ||
          (input.studio.hide_cursor &&
            (!hello.capabilities.studioCursorEvents || protectedRecording || !input.studio.cursor_events)))
      ) {
        throw new ComputerError(409, "unsupported_recording_options", "Studio tracks unavailable for this target");
      }
      const source =
        target.kind === "window"
          ? { kind: "window", window_id: target.windowId, pid: target.pid }
          : { kind: "display", display_id: target.displayId };
      if (targeted && (target.kind === "window" ? !target.pid || !target.windowId : !target.displayId)) {
        throw new ComputerError(409, "surface_identity_unproven", "Cannot verify recording target");
      }
      const output = input.outputPath ? resolve(input.outputPath) : null;
      const desiredMp4Path = output && /\.mp4$/i.test(output) ? output : null;
      const outputDir = desiredMp4Path
        ? join(dirname(desiredMp4Path), `.ramulus-rec-${sessionId}-${randomUUID()}`)
        : (output ?? join(tmpdir(), "ramulus-recordings", sessionId, randomUUID()));
      const raw = await call("start_recording", {
        output_dir: outputDir,
        record_video: true,
        ...(targeted && {
          video_options: {
            target: source,
            ...(input.studio && {
              studio: { ...input.studio, cursor_events: input.studio.cursor_events && !protectedRecording },
            }),
            fps: input.fps ?? 30,
            codec: input.codec ?? "h264",
            quality: input.quality ?? "standard",
          },
        }),
      });
      const { structured } = unwrapAgentToolResult(raw, "start_recording");
      if (structured.video_active === false || (targeted && structured.video_active !== true)) {
        if (structured.recording === true) await call("stop_recording", {});
        throw new ComputerError(
          409,
          "recording_unavailable",
          typeof structured.last_error === "string"
            ? structured.last_error
            : "The selected video recorder could not start",
        );
      }
      this.activeRecording = { sessionId, outputDir, desiredMp4Path, targeted };
      this.saveRecordingPath(sessionId, outputDir);
      return { sessionId, recording: true, path: outputDir };
    }

    const active = this.activeRecording;
    if (!active || active.sessionId !== sessionId) {
      throw new ComputerError(409, "recording_not_active", "This session has no active recording");
    }
    const raw = await call("stop_recording", {});
    // A finalization error can still mean the recorder has stopped. Keep the
    // session available for retry only when the outcome is unknown.
    if (!raw.isError || raw.structuredContent?.recording === false) {
      this.activeRecording = null;
      this.saveRecordingPath(sessionId, null);
    }
    const { structured } = unwrapAgentToolResult(raw, "stop_recording");
    const expected = join(active.outputDir, "recording.mp4");
    const reported = typeof structured.last_video_path === "string" ? structured.last_video_path : null;
    if (active.targeted && (!reported || resolve(reported) !== expected || !existsSync(expected))) {
      throw new ComputerError(409, "recording_unavailable", "No finalized video for this recording session");
    }
    let path = reported ?? expected;
    if (active.desiredMp4Path && path !== active.desiredMp4Path && existsSync(path)) {
      try {
        renameSync(path, active.desiredMp4Path);
      } catch {
        copyFileSync(path, active.desiredMp4Path);
      }
      if (active.targeted && !existsSync(expected)) {
        // Only a named MP4 uses a private staging directory. Its manifest
        // refers to the old path. Leave user-supplied directories untouched.
        try {
          rmSync(join(active.outputDir, "session.json"), { force: true });
          rmdirSync(active.outputDir);
        } catch {
          // An unexpected extra file must never be recursively removed.
        }
      }
      path = active.desiredMp4Path;
    }
    const sizeBytes = existsSync(path) ? statSync(path).size : undefined;
    return {
      sessionId,
      recording: false,
      path,
      ...(structured.video ? { video: ComputerRecordingStats.parse(structured.video) } : {}),
      ...(typeof structured.durationMs === "number" ? { durationMs: structured.durationMs } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    };
  }

  async readClipboard(
    sessionId: string,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{
    supported: boolean;
    text: string | null;
    imageBase64?: string | null;
    imageMime?: string | null;
    concealed: boolean;
    types: string[];
  }> {
    this.assertHumanOnly(actor, "Remote clipboard sync requires a human operator");
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    let supported = true;
    let types: string[] = [];
    let rawText: string | null = null;
    let rawImageBase64: string | null = null;
    let rawImageMime: string | null = null;
    try {
      const rich = await this.ipc.readClipboardRich({ includeImage: true }, signal);
      if (rich.supported === undefined && rich.text === undefined && rich.imageBase64 === undefined && !rich.types) {
        throw new Error("clipboard.read not implemented");
      }
      supported = rich.supported !== false;
      types = Array.isArray(rich.types) ? rich.types.filter((x): x is string => typeof x === "string") : [];
      rawText = typeof rich.text === "string" ? rich.text : null;
      rawImageBase64 = typeof rich.imageBase64 === "string" ? rich.imageBase64 : null;
      rawImageMime = typeof rich.imageMime === "string" ? rich.imageMime : null;
    } catch {
      // Fallback to legacy agentTool("clipboard_read") on older daemons or non-macOS backends.
      let raw: AgentToolResult;
      try {
        raw = await this.ipc.agentTool(
          { name: "clipboard_read", session: sessionId, args: { include_text: true } },
          signal,
        );
      } catch (err) {
        throw this.mapIpcError(err);
      }
      const { structured } = unwrapAgentToolResult(raw, "clipboard_read");
      supported = structured.supported !== false;
      types = Array.isArray(structured.types) ? structured.types.filter((x): x is string => typeof x === "string") : [];
      rawText = typeof structured.text === "string" ? structured.text : null;
    }
    const concealed = types.some((mime) => {
      const lower = mime.toLowerCase();
      return (
        lower.includes("concealedtype") ||
        lower.includes("transienttype") ||
        lower.includes("autogeneratedtype") ||
        lower.includes("onepassword") ||
        lower.includes("excludeclipboardcontentfrommonitorprocessing") ||
        lower.includes("passwordmanager")
      );
    });
    const text = concealed ? null : rawText;
    const imageBase64 = concealed ? null : rawImageBase64;
    const imageMime = concealed || !imageBase64 ? null : (rawImageMime ?? "image/png");
    this.repo.write(() =>
      this.writeAudit({
        sessionId,
        actor,
        eventType: "clipboard.read",
        targetId: session.targetId,
        detail: {
          supported,
          concealed,
          hasText: text !== null,
          hasImage: imageBase64 !== null,
          charLength: text?.length ?? 0,
        },
        outcome: "ok",
      }),
    );
    return { supported, text, imageBase64, imageMime, concealed, types };
  }

  async writeClipboard(
    sessionId: string,
    payload: string | { text?: string; imageBase64?: string; filePath?: string },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{ supported: boolean; writtenType: string; types: string[] }> {
    this.assertHumanOnly(actor, "Remote clipboard sync requires a human operator");
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const input = typeof payload === "string" ? { text: payload } : payload;
    let supported = true;
    let writtenType = "text";
    let types: string[] = [];
    try {
      const rich = await this.ipc.writeClipboardRich(input, signal);
      if (rich.supported === undefined && rich.writtenType === undefined && !rich.types) {
        throw new Error("clipboard.write not implemented");
      }
      supported = rich.supported !== false;
      writtenType = rich.writtenType ?? "text";
      types = Array.isArray(rich.types) ? rich.types : [];
    } catch {
      if (!input.text) {
        throw new ComputerError(
          503,
          "clipboard_image_unsupported",
          "Image clipboard sync requires an updated native daemon",
        );
      }
      let raw: AgentToolResult;
      try {
        raw = await this.ipc.agentTool(
          { name: "clipboard_write", session: sessionId, args: { text: input.text } },
          signal,
        );
      } catch (err) {
        throw this.mapIpcError(err);
      }
      const { structured } = unwrapAgentToolResult(raw, "clipboard_write");
      supported = structured.supported !== false;
      writtenType = typeof structured.written_type === "string" ? structured.written_type : "text";
      types = Array.isArray(structured.types) ? structured.types.filter((x): x is string => typeof x === "string") : [];
    }
    this.repo.write(() =>
      this.writeAudit({
        sessionId,
        actor,
        eventType: "clipboard.write",
        targetId: session.targetId,
        detail: {
          supported,
          writtenType,
          charLength: input.text?.length ?? 0,
          hasImage: Boolean(input.imageBase64),
        },
        outcome: "ok",
      }),
    );
    return { supported, writtenType, types };
  }

  async uploadSessionFile(
    sessionId: string,
    input: { name: string; dataBase64: string; mime?: string; copyToClipboard?: boolean },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerFileTransferRecord> {
    this.assertHumanOnly(actor, "Remote file transfer requires a human operator");
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const encoded = input.dataBase64.trim();
    if (
      encoded.length === 0 ||
      encoded.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ||
      Buffer.from(encoded, "base64").toString("base64") !== encoded
    ) {
      throw new ComputerError(400, "invalid_file_encoding", "Transferred file data must be canonical Base64");
    }
    const buf = Buffer.from(encoded, "base64");
    if (buf.byteLength === 0 || buf.byteLength > 24 * 1024 * 1024) {
      throw new ComputerError(400, "invalid_file_size", "Transferred file must be between 1 byte and 24 MiB");
    }
    const cleanName =
      basename(input.name)
        .replace(/[^\w.\- ()\u4e00-\u9fff]+/g, "_")
        .slice(0, 120) || "transfer.bin";
    const ws = session.workspaceId ? this.repo.workspace(session.workspaceId) : null;
    const baseDir = ws?.path ? join(ws.path, ".ramulus-transfers") : join(homedir(), "Downloads", "Ramulus Transfers");
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    chmodSync(baseDir, 0o700);
    let dest = join(baseDir, cleanName);
    if (existsSync(dest)) {
      const dot = cleanName.lastIndexOf(".");
      const stem = dot > 0 ? cleanName.slice(0, dot) : cleanName;
      const ext = dot > 0 ? cleanName.slice(dot) : "";
      dest = join(baseDir, `${stem}-${Date.now().toString(36)}${ext}`);
    }
    const temporary = `${dest}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, buf, { flag: "wx", mode: 0o600 });
      renameSync(temporary, dest);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the original write error.
      }
      throw error;
    }
    let copiedToClipboard = false;
    if (input.copyToClipboard !== false && this.ipc.isConnected()) {
      try {
        await this.ipc.writeClipboardRich({ filePath: dest }, signal);
        copiedToClipboard = true;
      } catch {
        // non-fatal on non-macOS daemons
      }
    }
    const record: ComputerFileTransferRecord = {
      id: newId("cf"),
      name: basename(dest),
      path: dest,
      sizeBytes: buf.byteLength,
      mime: input.mime || "application/octet-stream",
      copiedToClipboard,
      createdAt: this.now(),
    };
    const list = this.sessionFiles.get(sessionId) ?? [];
    list.unshift(record);
    if (list.length > 30) list.length = 30;
    this.sessionFiles.set(sessionId, list);
    this.repo.write(() =>
      this.writeAudit({
        sessionId,
        actor,
        eventType: "file.transfer",
        targetId: session.targetId,
        detail: { name: record.name, sizeBytes: record.sizeBytes, copiedToClipboard },
        outcome: "ok",
      }),
    );
    return record;
  }

  listRecentFiles(sessionId: string, actor: ComputerActor): ComputerFileTransferRecord[] {
    this.getSession(sessionId, actor);
    return [...(this.sessionFiles.get(sessionId) ?? [])];
  }

  listAuditEvents(sessionId: string, actor: ComputerActor, limit = 100): ComputerAuditEvent[] {
    this.getSession(sessionId, actor);
    const items = this.sessionAuditRing.get(sessionId) ?? [];
    return items.slice(-Math.max(1, Math.min(limit, 200)));
  }

  respondApproval(
    sessionId: string,
    input: { approvalId: string; decision: "approve" | "deny" | "takeover" },
    actor: ComputerActor,
  ): ComputerSession {
    this.assertHumanOnly(actor, "Approving high-risk computer actions requires a human operator");
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const pending = this.pendingApprovals.get(sessionId);
    if (!pending || pending.approval.approvalId !== input.approvalId) {
      throw new ComputerError(404, "approval_not_found", "No matching pending approval for this session");
    }
    if (this.now() - pending.approval.requestedAt >= (session.mode === "live" ? 12000 : 120000)) {
      this.cancelPendingApproval(sessionId);
      throw new ComputerError(409, "approval_expired", "This approval has expired.");
    }
    clearTimeout(pending.timer);
    pending.cleanupAbort();
    this.pendingApprovals.delete(sessionId);
    const updated: ComputerSession = { ...session, pendingApproval: null, updatedAt: this.now() };
    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType: `approval.${input.decision}`,
        targetId: session.targetId,
        detail: { approvalId: input.approvalId, actionKind: pending.approval.actionKind },
        outcome: input.decision === "approve" ? "ok" : "denied",
      });
    });
    if (input.decision === "takeover") {
      this.takeControl(sessionId, actor);
    }
    pending.resolve(input.decision);
    return this.repo.computerSession(sessionId) ?? updated;
  }

  attachBrowser(sessionId: string, browserSessionId: string | null, actor: ComputerActor): ComputerAttachBrowserResult {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    const allBrowsers = this.repo.browserSessions?.() ?? [];
    const matched = browserSessionId
      ? allBrowsers.find((b) => b.id === browserSessionId)
      : allBrowsers.find(
          (browser) =>
            session.workspaceId && browser.workspaceId === session.workspaceId && browser.state !== "hibernated",
        );
    if (!matched) {
      throw new ComputerError(
        404,
        "browser_session_not_found",
        "No matching Browser session available to attach",
        undefined,
        { command: `ramulus browser open --workspace ${session.workspaceId ?? ""} --json`.trim() },
      );
    }
    const updated: ComputerSession = {
      ...session,
      attachedBrowserSessionId: matched.id,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveComputerSession(updated));
    return {
      computerSessionId: sessionId,
      browserSessionId: matched.id,
      url: matched.url,
      title: matched.title,
      backend: matched.backend,
    };
  }

  async upsertAnnotations(
    sessionId: string,
    body: ComputerLiveOverlayUpsertRequest,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{ ok: true; count: number; geometryEpoch: number }> {
    const settings = this.getSettings();
    if (!settings.live.enabled) {
      throw new ComputerError(
        403,
        "computer_live_disabled",
        "Computer Live mode is disabled in Host Computer settings",
        { setting: "live.enabled" },
      );
    }
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (session.state === "closed" || session.state === "stopped") {
      throw new ComputerError(409, "session_stopped", "Session is stopped or closed");
    }
    if (
      body.expectedGeometryEpoch !== undefined &&
      body.expectedGeometryEpoch !== session.target.geometryEpoch &&
      (body.expectedGeometryEpoch !== 0 || session.target.geometryEpoch !== 0)
    ) {
      throw new ComputerError(
        409,
        "stale_frame_nack",
        `Stale geometryEpoch ${body.expectedGeometryEpoch} (expected ${session.target.geometryEpoch})`,
        { expectedGeometryEpoch: session.target.geometryEpoch },
      );
    }

    if (session.mode !== "live") {
      throw new ComputerError(409, "session_not_live", "Annotations require a Live session");
    }
    this.assertObservedFrame(session, actor, body.observedFrameSeq);
    if (session.preempted && isAutonomousComputerActor(actor)) {
      throw new ComputerError(409, "physical_preempt", "Wait for the user to resume Live before annotating");
    }
    if (!this.ipc.isConnected() || typeof this.ipc.overlayAnnotationsUpsert !== "function") {
      throw new ComputerError(503, "computer_unavailable", "The annotation service is unavailable");
    }
    signal?.throwIfAborted();
    const run = this.liveRunner.getStatus(sessionId).liveRunId;
    const generation = this.ipcGeneration;
    const automatic = isAutonomousComputerActor(actor);
    const scope = automatic ? this.liveRunner.standardActionSignal(sessionId) : undefined;
    // The driver may already be drawing while the acknowledgement is pending.
    // Retire these IDs immediately, never in response to a late receipt that
    // might now refer to a newer drawing with the same ID.
    const retirePending = () => {
      if (generation !== this.ipcGeneration || this.liveRunner.getStatus(sessionId).liveRunId !== run) return;
      const manual = new Set(
        this.liveAnnotations
          .get(sessionId)
          ?.filter((a) => !a.automatic)
          .map((a) => a.id),
      );
      const ids = body.annotations.map((a) => a.id).filter((id) => !manual.has(id));
      if (ids.length) void this.clearAnnotations(sessionId, ids, actor).catch(() => {});
    };
    scope?.throwIfAborted();
    scope?.addEventListener("abort", retirePending, { once: true });
    let receipt: Awaited<ReturnType<PersistentIpcClient["overlayAnnotationsUpsert"]>>;
    try {
      receipt = await this.ipc.overlayAnnotationsUpsert(
        {
          sessionId,
          targetId: session.targetId,
          ...(session.target.pid != null ? { expectedPid: session.target.pid } : {}),
          annotations: body.annotations,
          ...(body.replace !== undefined ? { replace: body.replace } : {}),
          geometryEpoch: session.target.geometryEpoch,
        },
        signal,
      );
    } catch (err) {
      throw this.mapIpcError(err);
    } finally {
      scope?.removeEventListener("abort", retirePending);
    }
    scope?.throwIfAborted();
    // A turn may have been interrupted while the driver was drawing. A
    // late acknowledgement must not overwrite a newer turn's annotation list.
    signal?.throwIfAborted();
    const current = this.getSession(sessionId, actor);
    this.assertCanControl(current, actor);
    if (
      current.state === "stopped" ||
      current.state === "closed" ||
      current.mode !== "live" ||
      !this.getSettings().live.enabled ||
      this.ipcGeneration !== generation ||
      (current.preempted && isAutonomousComputerActor(actor)) ||
      this.liveRunner.getStatus(sessionId).liveRunId !== run ||
      !sameComputerSurface(current.target, session.target) ||
      !sameComputerGeometry(current.target, session.target)
    ) {
      throw new ComputerError(409, "live_target_changed", "Sharing changed before the annotation was confirmed.");
    }
    if (!receipt?.ok || (body.annotations.length > 0 && receipt.count === 0)) {
      throw new ComputerError(503, "computer_unavailable", "The driver did not accept the annotation");
    }
    const existing = body.replace ? [] : (this.liveAnnotations.get(sessionId) ?? []);
    const merged = new Map(existing.map((a) => [a.id, a]));
    for (const ann of body.annotations) {
      merged.set(ann.id, { ...ann, automatic, geometryEpoch: ann.geometryEpoch ?? session.target.geometryEpoch });
    }
    const nextList = [...merged.values()].slice(-32);
    this.liveAnnotations.set(sessionId, nextList);
    this.touchActivity(sessionId);

    return { ok: true, count: nextList.length, geometryEpoch: session.target.geometryEpoch };
  }

  async clearAnnotations(
    sessionId: string,
    ids: string[] | undefined,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{ ok: true; cleared: number }> {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    signal?.throwIfAborted();
    const existing = this.liveAnnotations.get(sessionId) ?? [];
    let cleared = 0;
    if (ids && ids.length > 0) {
      const idSet = new Set(ids);
      const remaining = existing.filter((a) => {
        if (idSet.has(a.id)) {
          cleared += 1;
          return false;
        }
        return true;
      });
      if (remaining.length > 0) this.liveAnnotations.set(sessionId, remaining);
      else this.liveAnnotations.delete(sessionId);
    } else {
      cleared = existing.length;
      this.liveAnnotations.delete(sessionId);
    }

    if (this.ipc.isConnected() && typeof this.ipc.overlayAnnotationsClear === "function") {
      await this.ipc
        .overlayAnnotationsClear(
          {
            sessionId,
            targetId: session.targetId,
            ...(ids && ids.length > 0 ? { ids } : {}),
          },
          signal,
        )
        .catch(() => {});
    }
    return { ok: true, cleared };
  }

  async transferMode(
    sessionId: string,
    req: ComputerLiveModeTransferRequest,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerSession> {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (session.state === "closed" || session.state === "stopped") {
      throw new ComputerError(409, "session_stopped", "Session is stopped or closed");
    }

    const settings = this.getSettings();
    const currentMode: ComputerSessionMode = session.mode ?? "background";
    const targetMode: ComputerSessionMode = req.mode;
    const assertTransferSource = () => {
      const current = this.getSession(sessionId, actor);
      if (
        (req.expectedTargetId && current.targetId !== req.expectedTargetId) ||
        (req.expectedLiveRunId && this.liveRunner.getStatus(sessionId).liveRunId !== req.expectedLiveRunId)
      ) {
        throw new ComputerError(409, "live_target_changed", "Select the shared window again.");
      }
    };
    assertTransferSource();
    if (currentMode === "live" && targetMode === "background" && isAutonomousComputerActor(actor)) {
      this.assertLiveAgentActionAllowed(session, actor);
    }

    if (targetMode === "live") {
      if (!settings.live.enabled) {
        throw new ComputerError(
          403,
          "computer_live_disabled",
          "Computer Live mode is disabled in Host Computer settings",
          { setting: "live.enabled" },
        );
      }
      if (currentMode === "background") {
        this.assertHumanOnly(actor, "Upgrading a background session to Live mode requires human confirmation");
      } else if (isAutonomousComputerActor(actor) && req.liveSubMode === "act" && session.preempted) {
        throw new ComputerError(
          409,
          "physical_preempt",
          "Live session was preempted by user input; human confirmation is required before resuming act mode",
        );
      }
      if (req.liveSubMode === "act" && session.liveSubMode !== "act") {
        this.assertHumanOnly(actor, "Only the operator may switch from Guide to Act.");
      }
    }

    let nextTarget = session.target;
    if (req.targetId && req.targetId !== session.targetId) {
      if (currentMode === "live" || targetMode === "live") {
        this.assertHumanOnly(actor, "Changing the shared window requires operator confirmation.");
        this.targetsCache.invalidate("all");
      }
      const targets = await this.listTargets({}, actor, signal);
      const found = targets.find((t) => t.id === req.targetId);
      if (!found) throw new ComputerError(404, "target_lost", `Target ${req.targetId} not found`);
      assertTransferSource();
      if (req.expectedPid !== undefined && found.pid !== req.expectedPid)
        throw new ComputerError(410, "target_lost", "The selected window has a different owner.");
      const nextIsolation: ComputerIsolationMode =
        targetMode === "background"
          ? "background_only"
          : this.resolveIsolationMode(settings, actor, session.isolationMode);
      if (actor.kind === "agent" && actor.agentPrincipal) {
        this.checkAgentTargetPolicy(found, actor.agentPrincipal, settings, nextIsolation, sessionId);
      } else if (actor.kind === "companion_turn" && actor.companionPrincipal) {
        this.checkCompanionTargetPolicy(found, actor.companionPrincipal, settings, nextIsolation, sessionId);
      }
      nextTarget = found;
    }

    const replacingTarget = nextTarget.id !== session.targetId;
    if (replacingTarget && (session.recordingPath || session.state === "handoff_waiting")) {
      throw new ComputerError(
        409,
        "target_busy",
        "End the current recording or resolve the handoff before changing windows.",
      );
    }
    if (replacingTarget && session.preempted) {
      throw new ComputerError(409, "physical_preempt", "Resume the session explicitly before changing windows.");
    }
    if (replacingTarget || targetMode === "background") {
      this.cancelInFlightForSession(sessionId);
      this.latestFrameAnchors.delete(sessionId);
      this.inspectRevisions.delete(sessionId);
      this.inspectReads.delete(sessionId);
      this.sensitiveTokensBySession.delete(sessionId);
      this.reviewTokensBySession.delete(sessionId);
      this.secureFocus.delete(sessionId);
      if (this.leases.has(sessionId)) this.revokeLeaseInternal(sessionId, actor, "lease.target_changed");
    }
    if (currentMode === "live" && (targetMode === "background" || replacingTarget || req.liveSubMode === "guide")) {
      this.cancelInFlightForSession(sessionId);
      this.cancelPendingApproval(sessionId);
      if (this.leases.get(sessionId)?.lease.holderKind === "agent")
        this.revokeLeaseInternal(sessionId, actor, "lease.live_transferred");
    }
    if (currentMode === "live" && (targetMode === "background" || replacingTarget)) {
      this.cancelLiveStart(sessionId);
      await this.liveRunner.stop(sessionId).catch(() => {});
      this.liveAnnotations.delete(sessionId);
      if (this.ipc.isConnected() && typeof this.ipc.overlayAnnotationsClear === "function") {
        await this.ipc
          .overlayAnnotationsClear(
            { sessionId, targetId: session.targetId, reason: req.reason ?? "handoff-bg" },
            signal,
          )
          .catch(() => {});
      }
    }

    const latest = this.getSession(sessionId, actor);
    if (
      latest.state === "closed" ||
      latest.state === "stopped" ||
      latest.targetId !== session.targetId ||
      latest.mode !== session.mode ||
      latest.preempted !== session.preempted ||
      latest.liveSubMode !== session.liveSubMode ||
      (targetMode === "live" && !this.getSettings().live.enabled)
    ) {
      throw new ComputerError(409, "live_target_changed", "The target or authorization changed during transfer.");
    }
    const now = this.now();
    const isHuman = !isAutonomousComputerActor(actor);
    const nextLiveSubMode: ComputerLiveSubMode | undefined =
      targetMode === "live"
        ? (req.liveSubMode ??
          (replacingTarget ? "guide" : (session.liveSubMode ?? (isHuman ? settings.live.defaultSubMode : "guide"))))
        : undefined;
    const {
      liveSubMode: _prevSubMode,
      preempted: _prevPreempted,
      preemptReason: _prevPreemptReason,
      ...baseSession
    } = this.repo.computerSession(sessionId) ?? session;
    const updated: ComputerSession = {
      ...baseSession,
      targetId: nextTarget.id,
      target: nextTarget,
      mode: targetMode,
      ...(targetMode === "background" ? { isolationMode: "background_only" as const } : {}),
      ...(nextLiveSubMode !== undefined ? { liveSubMode: nextLiveSubMode } : {}),
      ...(targetMode === "live"
        ? isHuman && !session.preempted
          ? { preempted: false, preemptReason: null }
          : {
              preempted: Boolean(session.preempted),
              preemptReason: session.preemptReason ?? null,
            }
        : { preempted: false, preemptReason: null }),
      updatedAt: now,
      lastActivityAt: now,
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "session.mode_transfer",
        targetId: updated.targetId,
        detail: {
          fromMode: currentMode,
          toMode: targetMode,
          ...(nextLiveSubMode ? { liveSubMode: nextLiveSubMode } : {}),
          ...(req.reason ? { reason: req.reason } : {}),
        },
        outcome: "ok",
      });
    });
    this.touchActivity(sessionId);
    return updated;
  }

  async triggerBargeIn(
    sessionId: string,
    reason: string | undefined,
    actor: ComputerActor,
    speech?: { liveRunId: string; pendingCommandId?: string | undefined },
  ): Promise<{ ok: true; sessionId: string; paused: boolean }> {
    const session = this.getSession(sessionId, actor);
    this.assertSessionVisible(session, actor);
    const runnerWasRunning = this.liveRunner.isRunning(sessionId);
    if (reason === "vad_speech_onset") {
      const status = this.liveRunner.getStatus(sessionId);
      const settings = this.getSettings();
      if (
        !runnerWasRunning ||
        (speech && status.liveRunId !== speech.liveRunId) ||
        !settings.live.enabled ||
        !settings.live.voiceBargeIn ||
        session.mode !== "live" ||
        session.preempted ||
        status.state === "paused"
      ) {
        return { ok: true, sessionId, paused: false };
      }
      const active = this.leases.get(sessionId);
      const working = this.liveRunner.hasInterruptibleResponse(sessionId) || active?.lease.holderKind === "agent";
      if (status.effectiveProvider === "standard_agent" && status.liveRunId && (session.agentId || !working)) {
        // Retire pending actions first. Use the authenticated Computer
        // channel to warm only the existing permission probe, never pixels.
        this.assertHumanOnly(actor, "Only an operator can prepare a Live instruction.");
        this.assertCanControl(session, actor);
        const signal =
          session.agentId || speech?.pendingCommandId
            ? this.beginStandardCorrection(sessionId, status.liveRunId, actor, speech?.pendingCommandId)
            : this.liveRunner.standardPreparationSignal(sessionId, status.liveRunId, actor.actorId);
        // A final still checks the permission cache and privacy policy. A
        // failed or expired probe cannot admit the instruction by itself.
        void this.checkCapturePermission(signal).catch(() => {});
        return { ok: true, sessionId, paused: false };
      }
      if (!working) return { ok: true, sessionId, paused: false };
      const interrupted = this.liveRunner.interrupt(sessionId, reason);
      if (active?.lease.holderKind === "agent") {
        this.cancelInFlightForSession(sessionId);
        this.revokeLeaseInternal(sessionId, actor, "lease.voice_interrupted");
      }
      this.cancelPendingApproval(sessionId);
      await interrupted;
      return { ok: true, sessionId, paused: false };
    }
    this.cancelLiveStart(sessionId);
    const preemptReason = reason?.trim() || "voice_barge_in";
    await this.liveRunner.interrupt(sessionId, preemptReason).catch(() => {});
    this.cancelInFlightForSession(sessionId);
    this.cancelPendingApproval(sessionId, "deny");

    let paused = runnerWasRunning;
    const active = this.leases.get(sessionId);
    if (active && active.lease.holderKind === "agent") {
      this.revokeLeaseInternal(sessionId, actor, "lease.barge_in_preempted", session);
      paused = true;
    }

    if (this.liveAnnotations.has(sessionId)) {
      this.liveAnnotations.delete(sessionId);
      if (this.ipc.isConnected() && typeof this.ipc.overlayAnnotationsClear === "function") {
        void this.ipc
          .overlayAnnotationsClear({ sessionId, targetId: session.targetId, reason: reason ?? "voice_barge_in" })
          .catch(() => {});
      }
    }

    const latest = this.repo.computerSession(sessionId) ?? session;
    if (latest.mode === "live" || latest.state === "agent_acting") {
      paused = true;
    }
    const updated: ComputerSession = {
      ...latest,
      state: latest.state === "agent_acting" ? "observing" : latest.state,
      controller:
        latest.controller.kind === "agent"
          ? { kind: "none", actorId: null, leaseId: null, expiresAt: null }
          : latest.controller,
      preempted: true,
      preemptReason,
      updatedAt: this.now(),
    };

    this.repo.write(() => {
      this.repo.saveComputerSession(updated);
      this.writeAudit({
        sessionId,
        actor,
        eventType: "live.barge_in",
        targetId: latest.targetId,
        detail: { reason: preemptReason, paused },
        outcome: "ok",
      });
    });

    return { ok: true, sessionId, paused };
  }

  private async checkCapturePermission(signal?: AbortSignal): Promise<void> {
    if (this.platform !== "darwin" || !this.ipc.isConnected()) return;
    let perms: DaemonPermissionsStatus;
    try {
      perms = await this.permissionsCache.get("perms", (s) => this.ipc.permissionsStatus(s), signal);
    } catch (err) {
      if (err instanceof IpcRpcError && err.code === -32601) return; // Legacy driver without a preflight.
      throw this.mapIpcError(err);
    }
    const restart = Boolean(perms.restartRequired ?? perms.restart_required);
    if (!perms.screen_recording || restart) {
      throw new ComputerError(
        403,
        "computer_permissions_required",
        restart
          ? "Restart Ramulus Computer to apply newly granted macOS permissions."
          : computerPermissionsGuidance(this.platform),
        { accessibility: perms.accessibility, screenRecording: perms.screen_recording, restartRequired: restart },
        {
          command: "ramulus computer status --json",
          summary: "Review screen access on the Host, then recheck the Computer status.",
        },
      );
    }
  }

  async getAiVisionFrame(
    sessionId: string,
    opts: { maxEdge?: number; forceFresh?: boolean } = {},
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{
    frameBase64: string;
    mimeType: string;
    width: number;
    height: number;
    anchor: ComputerFrameAnchor;
    captureMetrics?: ComputerVisionCaptureMetrics;
  }> {
    const session = this.getSession(sessionId, actor);
    this.assertSessionViewable(session, actor);
    const generation = this.ipcGeneration;
    const started = performance.now();
    await this.checkCapturePermission(signal);
    const permitted = performance.now();
    if (session.mode === "live") await this.ensureLivePrivacy(signal);
    const privacyReady = performance.now();
    const policy = this.privacySync;
    const assertFresh = () => {
      signal?.throwIfAborted();
      if (this.privacySync !== policy || generation !== this.ipcGeneration) {
        throw new ComputerError(409, "privacy_changed", "Capture policy changed during the frame request.");
      }
      const current = this.getSession(sessionId, actor);
      if (
        current.state === "closed" ||
        current.state === "stopped" ||
        current.targetId !== session.targetId ||
        current.target.pid !== session.target.pid ||
        current.target.geometryEpoch !== session.target.geometryEpoch
      ) {
        throw new ComputerError(409, "stale_frame_nack", "The shared window changed while capturing.");
      }
    };
    assertFresh();
    const settings = this.getSettings();
    const maxEdge = opts.maxEdge ?? settings.live.aiVisionMaxEdge;

    if (this.ipc.isConnected() && typeof this.ipc.aiVisionFrame === "function") {
      try {
        const streamId =
          !opts.forceFresh && this.ipc.helloInfo?.()?.capabilities?.scopedVisionFrames
            ? this.getSessionStreamId(sessionId)
            : null;
        const previous = this.latestFrameAnchors.get(sessionId);
        const sent = performance.now();
        const res = await this.ipc.aiVisionFrame(
          {
            sessionId,
            targetId: session.targetId,
            ...(streamId ? { streamId } : {}),
            ...(session.target.pid != null ? { expectedPid: session.target.pid } : {}),
            maxEdge,
            blackoutMode: settings.live.blackoutMode,
          },
          signal,
        );
        if (!res || typeof res.frameBase64 !== "string" || !res.frameBase64 || !res.anchor) {
          throw new ComputerError(503, "live_capture_failed", "The driver returned no image for the selected target.");
        }
        const received = performance.now();
        assertFresh();
        // Processing may finish out of order. Never let a slow older pull
        // replace a newer action anchor, or restore an invalidated one.
        const latest = this.latestFrameAnchors.get(sessionId);
        if (latest !== previous && (!latest || res.anchor.frameSeq <= latest.frameSeq)) {
          throw new ComputerError(409, "stale_frame_nack", "This capture was superseded.");
        }
        // Diagnostics are optional on older drivers. Only expose the known
        // numeric fields and the driver's explicit source, never IPC details.
        const metrics =
          res.captureMetrics && typeof res.captureMetrics === "object"
            ? ComputerVisionCaptureMetrics.safeParse({
                ...res.captureMetrics,
                permissionUs: Math.round((permitted - started) * 1000),
                privacyUs: Math.round((privacyReady - permitted) * 1000),
                ipcUs: Math.round((received - sent) * 1000),
              }).data
            : undefined;
        this.latestFrameAnchors.set(sessionId, res.anchor);
        return {
          ...(metrics ? { captureMetrics: metrics } : {}),
          frameBase64: res.frameBase64,
          mimeType: res.mimeType ?? "image/jpeg",
          width: res.width,
          height: res.height,
          anchor: res.anchor,
        };
      } catch (err) {
        // Only old drivers lack this method. A denied, failed or cancelled
        // masked capture must never turn into a second screenshot request.
        if (signal?.aborted || !(err instanceof IpcRpcError && err.code === -32601)) throw this.mapIpcError(err);
      }
    }

    const inspected = await this.inspect(
      sessionId,
      { screenshot: settings.advanced.agentScreenshotFormat },
      actor,
      signal,
    );
    // This legacy fallback delivers only the image. Never diff against an
    // accompanying accessibility tree that the caller did not receive.
    if (this.inspectReads.get(sessionId)?.baseline?.revision === inspected.revision)
      this.inspectReads.delete(sessionId);
    if (!inspected.screenshotBase64) {
      throw new ComputerError(503, "live_capture_failed", "The driver returned no image for the selected target.");
    }
    const prevSeq = this.latestFrameAnchors.get(sessionId)?.frameSeq ?? 0;
    assertFresh();
    const anchor: ComputerFrameAnchor = {
      frameSeq: prevSeq + 1,
      captureTsUs: this.now() * 1000,
      geometryEpoch: inspected.geometryEpoch,
      displayId: session.target.displayId,
    };
    this.latestFrameAnchors.set(sessionId, anchor);
    return {
      frameBase64: inspected.screenshotBase64,
      mimeType: inspected.screenshotMime ?? "image/jpeg",
      width: inspected.width ?? Math.max(1, Math.round(session.target.bounds.width)),
      height: inspected.height ?? Math.max(1, Math.round(session.target.bounds.height)),
      anchor,
    };
  }

  private cancelLiveStart(sessionId: string): void {
    const pending = this.liveStarts.get(sessionId);
    this.liveStarts.delete(sessionId);
    pending?.abort();
  }

  async startLiveLoop(
    sessionId: string,
    req: ComputerLiveRunnerStartRequest,
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<ComputerLiveRunnerStatus> {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    if (this.closed || this.closingSessions.has(sessionId)) {
      throw new ComputerError(409, "session_closed", "This session is closing.");
    }
    if (this.liveStarts.has(sessionId)) {
      throw new ComputerError(409, "live_start_pending", "Live is already starting.");
    }
    if (req.endpointUrl && actor.kind !== "local-operator") {
      throw new ComputerError(403, "forbidden", "Only the local operator can select a custom realtime endpoint.");
    }
    const start = new AbortController();
    this.liveStarts.set(sessionId, start);
    const bounded = signal ? AbortSignal.any([start.signal, signal]) : start.signal;
    let status: ComputerLiveRunnerStatus;
    try {
      if (session.mode === "live" && this.getSettings().live.enabled) {
        await this.checkCapturePermission(bounded);
        await this.ensureLivePrivacy(bounded);
      }
      bounded.throwIfAborted();
      status = await this.liveRunner.start(sessionId, req, actor, bounded);
    } catch (error) {
      if (start.signal.aborted) throw new ComputerError(409, "live_start_cancelled", "Live stopped during startup.");
      throw error;
    } finally {
      if (this.liveStarts.get(sessionId) === start) this.liveStarts.delete(sessionId);
    }
    this.touchActivity(sessionId);
    this.repo.write(() => {
      this.writeAudit({
        sessionId,
        actor,
        eventType: "live.loop.start",
        targetId: session.targetId,
        detail: {
          requestedProvider: status.requestedProvider,
          effectiveProvider: status.effectiveProvider,
          degradedReason: status.degradedReason,
          model: status.model,
          activeKeySlot: status.activeKeySlot ?? "none",
          state: status.state,
        },
        outcome: status.state === "error" ? "denied" : "ok",
      });
    });
    return status;
  }

  openLiveAudio(
    sessionId: string,
    liveRunId: string,
    channelId: string,
    actor: ComputerActor,
    send: (value: ComputerControlEnvelope) => void,
  ) {
    this.assertHumanOnly(actor, "Only an operator can start Live audio.");
    this.assertCanControl(this.getSession(sessionId, actor), actor);
    const channel = this.liveRunner.openAudio(sessionId, liveRunId, channelId, actor.actorId, send);
    const vad = new VoiceActivityDetector({ sampleRate: 16_000 });
    let lastSeq = -1;
    let closed = false;
    return {
      liveRunId,
      channelId,
      push: (seq: number, pcm16: string) => {
        if (closed || seq <= lastSeq) return;
        const bytes = Buffer.from(pcm16, "base64");
        if (!bytes.length || bytes.length % 2 || bytes.length > 6144 || bytes.toString("base64") !== pcm16) return;
        lastSeq = seq;
        if (!channel.push(pcm16)) return;
        if (vad.processAudio(bytes).some((frame) => frame.transition === "speech_start")) {
          this.liveRunner.markSpeechStart(sessionId, liveRunId);
          void this.triggerBargeIn(sessionId, "vad_speech_onset", actor).catch(() => {});
        }
      },
      close: () => {
        if (!closed) {
          closed = true;
          vad.dispose();
          channel.close();
        }
      },
    };
  }

  /** Invalidate old work on authenticated speech onset or an explicit steer,
   * before waiting for the Agent or taking the next screenshot. */
  beginStandardCorrection(
    sessionId: string,
    liveRunId: string,
    actor: ComputerActor,
    pendingCommandId?: string,
  ): AbortSignal {
    this.assertHumanOnly(actor, "Only an operator can correct a Live instruction.");
    this.assertCanControl(this.getSession(sessionId, actor), actor);
    const signal = this.liveRunner.beginStandardCorrection(sessionId, liveRunId, actor.actorId, pendingCommandId);
    // Keep the sequence high-water mark for drivers using Host-issued anchors.
    const anchor = this.latestFrameAnchors.get(sessionId);
    if (anchor) this.latestFrameAnchors.set(sessionId, { ...anchor, retired: true });
    this.lastLiveAction.delete(sessionId);
    const old = this.liveAnnotations
      .get(sessionId)
      ?.filter((a) => a.automatic)
      .map((a) => a.id);
    if (old?.length) void this.clearAnnotations(sessionId, old, actor).catch(() => {});
    return signal;
  }

  async sendLiveInstruction(
    sessionId: string,
    input: ComputerLiveInstruction,
    actor: ComputerActor,
  ): Promise<ComputerLiveRunnerStatus> {
    this.assertHumanOnly(actor, "Only an operator may submit a Live instruction.");
    this.assertCanControl(this.getSession(sessionId, actor), actor);
    const result = await this.liveRunner.sendInstruction(sessionId, input, actor);
    this.touchActivity(sessionId);
    return result;
  }

  async stopLiveLoop(sessionId: string, actor: ComputerActor): Promise<ComputerLiveRunnerStatus> {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    this.cancelLiveStart(sessionId);
    if (this.leases.get(sessionId)?.lease.holderKind === "agent" && session.mode === "live") {
      this.cancelInFlightForSession(sessionId);
      this.cancelPendingApproval(sessionId);
      this.revokeLeaseInternal(sessionId, actor, "lease.live_stopped");
    }
    const closing = this.liveRunner.stop(sessionId);
    this.latestFrameAnchors.delete(sessionId);
    if (this.liveAnnotations.delete(sessionId) && this.ipc.isConnected()) {
      void this.ipc
        .overlayAnnotationsClear?.({ sessionId, targetId: session.targetId, reason: "live_stopped" })
        .catch(() => {});
    }
    const current = this.repo.computerSession(sessionId);
    if (current?.mode === "live" && current.liveSubMode === "act" && current.state !== "closed") {
      this.repo.write(() => this.repo.saveComputerSession({ ...current, liveSubMode: "guide", updatedAt: this.now() }));
    }
    const status = await closing;
    this.touchActivity(sessionId);
    this.repo.write(() => {
      this.writeAudit({
        sessionId,
        actor,
        eventType: "live.loop.stop",
        targetId: session.targetId,
        detail: {
          framesSent: status.framesSent,
          audioChunksSent: status.audioChunksSent,
          actionsExecuted: status.actionsExecuted,
        },
        outcome: "ok",
      });
    });
    return status;
  }

  /** One watcher per media fanout. Never retain or forward transcript, audio or frame data. */
  watchLiveStatus(sessionId: string, notify: () => void): () => void {
    // A viewer reads the initial snapshot itself. Avoid invalidations for
    // frame counters, PCM chunks, outgoing instructions or partial deltas.
    const projection = (status: ComputerLiveRunnerStatus) =>
      JSON.stringify([
        status.liveRunId,
        status.running,
        status.state,
        status.effectiveProvider,
        status.firstFeedbackMs,
        !!status.lastAssistantText,
        status.responsesReceived,
        status.actionsExecuted,
      ]);
    let previous = projection(this.liveRunner.getStatus(sessionId));
    let timer: NodeJS.Timeout | undefined;
    let lastSent = -Infinity;
    const emit = () => {
      timer = undefined;
      lastSent = performance.now();
      notify();
    };
    const changed = (status: ComputerLiveRunnerStatus) => {
      const key = projection(status);
      if (key === previous) return;
      // stop() retires the run before emitting its final idle notification.
      const current = this.liveRunner.getStatus(sessionId);
      if (current.liveRunId !== status.liveRunId && (current.liveRunId || status.state !== "idle")) return;
      previous = key;
      if (timer) return;
      const delay = 150 - (performance.now() - lastSent);
      if (delay > 0) timer = setTimeout(emit, delay).unref();
      else emit();
    };
    this.liveStatusListeners.set(sessionId, changed);
    return () => {
      clearTimeout(timer);
      if (this.liveStatusListeners.get(sessionId) === changed) this.liveStatusListeners.delete(sessionId);
    };
  }

  getLiveLoopStatus(sessionId: string, actor: ComputerActor): ComputerLiveRunnerStatus {
    const session = this.getSession(sessionId, actor);
    this.assertSessionVisible(session, actor);
    return this.liveRunner.getStatus(sessionId);
  }

  getLiveCredentialsStatus(actor: ComputerActor): ComputerLiveCredentialsStatus {
    this.assertCanObserve(actor);
    return this.liveCredentials.getStatus();
  }

  updateLiveCredentials(
    patch: ComputerLiveCredentialsUpdateRequest,
    actor: ComputerActor,
  ): ComputerLiveCredentialsStatus {
    this.assertHumanOnly(actor, "Live Realtime credentials can only be updated by a human operator");
    if (actor.kind === "device") {
      throw new ComputerError(403, "forbidden", "Live Realtime credentials can only be updated by the local operator");
    }
    const status = this.liveCredentials.update(patch);
    this.repo.write(() => {
      this.writeAudit({
        sessionId: "settings",
        actor,
        eventType: "live.credentials.update",
        targetId: null,
        detail: {
          preferredProvider: status.preferredProvider,
          openaiConfigured: status.openai.configured,
          openaiFallbackConfigured: status.openai.fallbackConfigured,
          geminiConfigured: status.gemini.configured,
          openVlmConfigured: status.openVlm.configured,
        },
        outcome: "ok",
      });
    });
    return status;
  }

  pushLiveAudioChunk(
    sessionId: string,
    chunk: { pcm16Base64: string; sampleRateHz: number; channels?: number },
  ): boolean {
    return this.liveRunner.pushAudioChunk(sessionId, {
      pcm16Base64: chunk.pcm16Base64,
      sampleRateHz: chunk.sampleRateHz,
      channels: chunk.channels ?? 1,
    });
  }

  pushLiveTranscript(sessionId: string, input: { text: string; final?: boolean }): boolean {
    return this.liveRunner.pushTranscript(sessionId, input);
  }

  getLoopTelemetry(
    opts: { sessionId?: string; limit?: number } = {},
    actor?: ComputerActor,
  ): ComputerLoopTelemetryQueryResult {
    if (actor) {
      this.assertCanObserve(actor);
      if (opts.sessionId) {
        this.getSession(opts.sessionId, actor);
      }
    }
    const data = this.telemetry.query(opts);
    if (actor && (isAutonomousComputerActor(actor) || actor.kind === "device") && !opts.sessionId) {
      const visible = new Set(this.listSessions(actor).map((s) => s.id));
      const entries = data.entries.filter((e) => visible.has(e.sessionId));
      return { entries, summary: summarizeComputerLoopTelemetry(entries) };
    }
    return data;
  }

  recordLoopTelemetry(sessionId: string, entry: ComputerLoopTelemetryEntry, actor: ComputerActor): { ok: true } {
    const session = this.getSession(sessionId, actor);
    this.assertSessionVisible(session, actor);
    this.telemetry.record({ ...entry, sessionId });
    return { ok: true };
  }

  flushTelemetry(): Promise<void> {
    return this.telemetry.flush();
  }

  getTelemetryFilePath(): string | null {
    return this.telemetry.filePath;
  }

  registerSessionStream(
    sessionId: string,
    streamId: string,
    rate: ComputerStreamRate,
    openedPreset: ComputerQualityPreset,
    openedCaptureSize?: { maxWidth?: number; maxHeight?: number },
    requiresH264 = false,
    initialLimit: StreamLimit | null = null,
  ): void {
    const stream: SessionStream = {
      id: streamId,
      requiresH264,
      rate: { ...rate },
      limit: initialLimit,
      audioEnabled: this.getSettings().streaming.audioEnabled,
      pending: Promise.resolve(),
      queuedParams: null,
      flushing: false,
    };
    this.sessionStreams.set(sessionId, stream);
    const session = this.repo.computerSession(sessionId);
    if (!session) return;
    const desiredSize = computerCaptureSize(session.target.bounds, session.qualityPreset, session.target.pixelScale);
    const presetChanged = session.qualityPreset !== openedPreset;
    const sizeChanged =
      openedCaptureSize !== undefined &&
      (desiredSize.maxWidth !== openedCaptureSize.maxWidth || desiredSize.maxHeight !== openedCaptureSize.maxHeight);
    // A preset change or display resize can commit while the daemon is still opening this stream.
    if (presetChanged || sizeChanged) {
      if (presetChanged) {
        stream.rate = computerStreamRate(session.qualityPreset, this.getSettings());
      }
      void this.reconfigureSessionStream(sessionId, stream, desiredSize);
    }
  }

  unregisterSessionStream(sessionId: string): void {
    this.sessionStreams.delete(sessionId);
  }

  getSessionStreamId(sessionId: string): string | null {
    return this.sessionStreams.get(sessionId)?.id ?? null;
  }

  getSessionStreamTargetRate(sessionId: string): Readonly<ComputerStreamRate> | undefined {
    return this.sessionStreams.get(sessionId)?.rate;
  }

  setSessionStreamRateLimit(sessionId: string, limit: StreamLimit | null): void {
    const stream = this.sessionStreams.get(sessionId);
    if (!stream) return;
    const muteChanged = Boolean(stream.limit?.muteAudio) !== Boolean(limit?.muteAudio);
    if (!muteChanged && limit?.maxFps === stream.limit?.maxFps && limit?.maxBitrateBps === stream.limit?.maxBitrateBps)
      return;
    stream.limit = limit;
    void this.reconfigureSessionStream(sessionId, stream, muteChanged ? { audioEnabled: stream.audioEnabled } : {});
  }

  requireSessionStreamH264(sessionId: string, required: boolean): void {
    const stream = this.sessionStreams.get(sessionId);
    if (!stream || stream.requiresH264 === required) return;
    stream.requiresH264 = required;
    const codec = required ? "h264" : this.getSettings().streaming.encoderPreference;
    void this.reconfigureSessionStream(sessionId, stream, { codec });
  }

  private reconfigureSessionStream(
    sessionId: string,
    stream: SessionStream,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof params.audioEnabled === "boolean") stream.audioEnabled = params.audioEnabled;
    // Latest-wins coalescing: rapid resize or ABR bursts collapse into one trailing IPC call.
    stream.queuedParams = { ...(stream.queuedParams ?? {}), ...params };
    if (stream.flushing) {
      return stream.pending;
    }
    stream.flushing = true;
    const run = (async () => {
      try {
        while (stream.queuedParams !== null) {
          if (this.sessionStreams.get(sessionId) !== stream || !this.ipc.isConnected()) break;
          const nextParams = stream.queuedParams;
          stream.queuedParams = null;
          const { rate, limit } = stream;
          const update = {
            ...nextParams,
            ...(limit?.muteAudio ? { audioEnabled: false } : {}),
            ...(stream.requiresH264 ? { codec: "h264" } : {}),
            streamId: stream.id,
            maxFps: Math.min(rate.maxFps, limit?.maxFps ?? rate.maxFps),
            // A refresh/ABR ceiling must not increase capture resolution and rebuild
            // the encoder precisely when the viewer is under pressure.
            ...(rate.maxFps > 60 && (limit?.maxFps ?? Infinity) <= 60 ? { dynamicSmooth120: true } : {}),
            maxBitrateBps: Math.min(rate.maxBitrateBps, limit?.maxBitrateBps ?? rate.maxBitrateBps),
          };
          await this.ipc.reconfigureStream(update, signal).catch(() => {});
        }
      } finally {
        stream.flushing = false;
      }
    })();
    stream.pending = run;
    return run;
  }

  updateSessionTransport(sessionId: string, transport: ComputerSession["transport"]): void {
    const session = this.repo.computerSession(sessionId);
    if (!session || session.transport === transport) return;
    this.repo.write(() =>
      this.repo.saveComputerSession({
        ...session,
        transport,
        updatedAt: this.now(),
      }),
    );
  }

  notifyPose(
    sessionId: string,
    pose: { actorIndex?: number; nx: number; ny: number; rotationRad: number; action: CursorPoseAction; seq: number },
    actor: ComputerActor,
  ): void {
    const session = this.getSession(sessionId, actor);
    this.assertCanControl(session, actor);
    this.ipc.notify("cursor.pose", {
      sessionId,
      actorId: actor.actorId,
      actorKind: isAutonomousComputerActor(actor) ? "agent" : "human",
      ...pose,
    });
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.ipc.off("targets.changed", this.onTargetsChangedListener);
    this.ipc.off("damage.event", this.onDamageListener);
    this.ipc.off("permissions.changed", this.onPermissionsChangedListener);
    this.ipc.off("connected", this.onIpcConnectedListener);
    this.ipc.off("disconnected", this.onIpcDisconnectedListener);
    this.ipc.off("media.audit.batch", this.onFastPathAuditBatchListener);
    this.ipc.off("physical.preempt", this.onPhysicalPreemptListener);
    this.unsubscribeRepo?.();
    for (const id of this.liveStarts.keys()) this.cancelLiveStart(id);
    await this.liveRunner.stopAll().catch(() => {});
    this.flushHumanAudits();
    await this.telemetry.flush();
    this.probeCache.clear();
    this.targetsCache.clear();
    this.permissionsCache.clear();
    for (const sessionId of this.leases.keys()) this.dropLease(sessionId);
    for (const sessionId of [...this.pendingApprovals.keys()]) {
      this.cancelPendingApproval(sessionId, "deny");
    }
    for (const sessionId of [...this.inFlightControllers.keys()]) {
      this.cancelInFlightForSession(sessionId);
    }
    // Finish a pending start or stop while the source and daemon are still
    // available. A stalled encoder must leave time for the rest of Host shutdown.
    const recordingId = this.recordingOperation?.sessionId ?? this.activeRecording?.sessionId;
    const recording = recordingId && this.getSessionFast(recordingId);
    if (recording && this.ipc.isConnected()) {
      await Promise.race([
        this.finishSessionRecording(recording).catch(() => {}),
        delay(5_000, undefined, { ref: false }),
      ]);
    }
    this.sessionStreams.clear();
    this.sessionCache.clear();
    this.activeRecording = null;
    this.inspectReads.clear();
    this.inspectRevisions.clear();
    this.sensitiveTokensBySession.clear();
    this.reviewTokensBySession.clear();
    this.secureFocus.clear();
    this.agentActionTimestamps.clear();
    this.sessionAuditRing.clear();
    this.sessionFiles.clear();
    this.leaseSyncs.clear();
    this.emergencyStops.clear();
    this.stoppingSessions.clear();
    this.liveAnnotations.clear();
    this.latestFrameAnchors.clear();
    this.lastActivityBySession.clear();
    await this.ipc.close();
  }

  // ── Internal Authorization, Safety Fence & Helpers ──

  private deviceHasView(grant: DeviceGrant): boolean {
    return grant.capabilities.includes("computer");
  }

  private deviceHasControl(grant: DeviceGrant): boolean {
    return grant.capabilities.includes("computer");
  }

  private agentCanObserve(p: AgentPrincipal): boolean {
    return !isAgentDomainFenced(p.scopeFence) && this.getSettings().safety.scopeMode !== "disabled";
  }

  private agentCanAct(p: AgentPrincipal): boolean {
    return !p.readOnly && this.agentCanObserve(p);
  }

  private companionCanUseComputer(p: CompanionTokenPrincipal | null | undefined): boolean {
    return Boolean(
      p &&
        p.role === "main" &&
        !isCompanionPrincipalReadOnly(p) &&
        p.computerScope &&
        this.getSettings().safety.scopeMode !== "disabled",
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

  private assertHumanOnly(actor: ComputerActor, message: string): void {
    if (isAutonomousComputerActor(actor)) {
      throw new ComputerError(403, "human_only", message);
    }
  }

  private assertCanObserve(actor: ComputerActor): void {
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasView(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent" && (!actor.agentPrincipal || !this.agentCanObserve(actor.agentPrincipal))) {
      throw new ComputerError(
        403,
        "agent_scope_forbidden",
        "Computer access is disabled by the Host or this session’s scope",
      );
    }
    if (actor.kind === "companion_turn" && !this.companionCanUseComputer(actor.companionPrincipal)) {
      throw new ComputerError(
        403,
        "companion_scope_forbidden",
        "Computer access requires a writable Companion Main turn with Computer scope enabled",
      );
    }
  }

  private assertCanDisplay(actor: ComputerActor): void {
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent" && (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal))) {
      throw new ComputerError(403, "agent_scope_forbidden", "Display control is blocked in read-only or fenced mode");
    }
    if (actor.kind === "companion_turn" && !this.companionCanUseComputer(actor.companionPrincipal)) {
      throw new ComputerError(
        403,
        "companion_scope_forbidden",
        "Display control requires a writable Companion Main turn with Computer scope enabled",
      );
    }
  }

  private assertCanOpenSession(actor: ComputerActor, isolationMode?: ComputerIsolationMode): void {
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent") {
      if (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal)) {
        throw new ComputerError(
          403,
          "agent_scope_forbidden",
          "Computer sessions are disabled by the Host or this Agent’s permissions",
        );
      }
    }
    if (actor.kind === "companion_turn") {
      const principal = actor.companionPrincipal;
      const scope = principal?.computerScope ?? null;
      if (!principal || !scope || !this.companionCanUseComputer(principal)) {
        throw new ComputerError(
          403,
          "companion_scope_forbidden",
          "Opening Computer sessions requires a writable Companion Main turn with Computer scope enabled",
        );
      }
      if (isolationMode === "allow_foreground" && scope.isolationMode !== "allow_foreground") {
        throw new ComputerError(
          403,
          "companion_scope_forbidden",
          "Foreground mode is not permitted by this Companion's Computer scope",
        );
      }
    }
  }

  private assertCanCloseSession(session: ComputerSession, actor: ComputerActor): void {
    this.assertSessionVisible(session, actor);
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent") {
      if (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal)) {
        throw new ComputerError(
          403,
          "agent_scope_forbidden",
          "Modifying Computer sessions is blocked in read-only or fenced mode",
        );
      }
      const ownsSession = session.agentId === actor.agentPrincipal.agentId;
      if (!ownsSession && session.ownerKind !== "agent") {
        throw new ComputerError(403, "not_owner", "Agents can only close or modify their own Computer sessions");
      }
    }
    if (actor.kind === "companion_turn") {
      const principal = actor.companionPrincipal;
      if (!principal || !this.companionCanUseComputer(principal)) {
        throw new ComputerError(
          403,
          "companion_scope_forbidden",
          "Modifying Computer sessions requires a writable Companion Main turn with Computer scope enabled",
        );
      }
      const companionActorId = `companion:${principal.companionId}`;
      const ownsSession = session.agentId === companionActorId;
      if (!ownsSession && session.ownerKind !== "agent") {
        throw new ComputerError(403, "not_owner", "Companions can only close or modify their own Computer sessions");
      }
    }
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

  private assertSessionVisible(session: ComputerSession, actor: ComputerActor): void {
    this.assertCanObserve(actor);
    const scope = actor.liveModel;
    if (scope) {
      if (
        scope.sessionId !== session.id ||
        session.mode !== "live" ||
        scope.targetId !== session.targetId ||
        scope.pid !== session.target.pid ||
        scope.windowId !== session.target.windowId
      ) {
        throw new ComputerError(409, "target_lost", "The shared window changed. Select it again.");
      }
      const settings = this.getSettings();
      if (!settings.live.enabled || settings.safety.scopeMode === "disabled") {
        throw new ComputerError(403, "computer_live_disabled", "Computer Live is disabled.");
      }
      if (settings.safety.scopeMode === "allowlist_only" && actor.kind !== "companion_turn") {
        throw new ComputerError(403, "app_not_allowed", "This target is outside the allowed apps.");
      }
      if (this.getBaseSensitivePatterns(settings).some((pattern) => isSensitiveAppMatch(session.target, pattern))) {
        throw new ComputerError(403, "sensitive_app_blocked", "This app is protected.");
      }
    }
    if (actor.kind === "device" && actor.deviceGrant) {
      if (
        session.workspaceId &&
        actor.deviceGrant.scope === "selected_workspaces" &&
        !actor.deviceGrant.workspaceIds.includes(session.workspaceId)
      ) {
        throw new ComputerError(403, "forbidden", "Session workspace outside device grant");
      }
    }
    if (actor.kind === "agent" && actor.agentPrincipal) {
      if (
        session.agentId !== actor.agentPrincipal.agentId &&
        !this.agentWorkspaceVisible(actor.agentPrincipal, session.workspaceId)
      ) {
        throw new ComputerError(403, "agent_scope_forbidden", "Session outside Agent scope");
      }
    }
    if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      const companionActorId = `companion:${actor.companionPrincipal.companionId}`;
      if (
        session.agentId !== companionActorId &&
        !this.companionWorkspaceVisible(actor.companionPrincipal, session.workspaceId)
      ) {
        throw new ComputerError(403, "companion_scope_forbidden", "Session outside Companion scope");
      }
    }
  }

  assertSessionViewable(session: ComputerSession, actor: ComputerActor): void {
    this.assertSessionVisible(session, actor);
    if (session.state === "stopped" || session.state === "closed") {
      throw new ComputerError(409, "session_stopped", "This Computer session is stopped or closed.");
    }
  }

  private assertCanControl(session: ComputerSession, actor: ComputerActor): void {
    this.assertSessionVisible(session, actor);
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent" && (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal))) {
      throw new ComputerError(403, "agent_scope_forbidden", "Computer control is blocked in read-only or fenced mode");
    }
    if (actor.kind === "companion_turn" && !this.companionCanUseComputer(actor.companionPrincipal)) {
      throw new ComputerError(403, "companion_scope_forbidden", "Computer control is blocked for this Companion turn");
    }
  }

  private assertCanScript(session: ComputerSession, actor: ComputerActor): void {
    this.assertSessionVisible(session, actor);
    if (actor.kind === "device" && (!actor.deviceGrant || !this.deviceHasControl(actor.deviceGrant))) {
      throw new ComputerError(403, "forbidden", "Device grant lacks computer capability");
    }
    if (actor.kind === "agent" && (!actor.agentPrincipal || !this.agentCanAct(actor.agentPrincipal))) {
      throw new ComputerError(
        403,
        "agent_scope_forbidden",
        "Computer scripting is blocked in read-only or fenced mode",
      );
    }
    if (actor.kind === "companion_turn" && !this.companionCanUseComputer(actor.companionPrincipal)) {
      throw new ComputerError(
        403,
        "companion_scope_forbidden",
        "Computer scripting is blocked for this Companion turn",
      );
    }
  }

  private resolveIsolationMode(
    settings: ComputerSettings,
    actor: ComputerActor,
    requested?: ComputerIsolationMode,
  ): ComputerIsolationMode {
    if (requested === "background_only") return "background_only";
    if (actor.kind === "companion_turn" && actor.companionPrincipal?.computerScope) {
      return actor.companionPrincipal.computerScope.isolationMode;
    }
    return settings.isolation.mode;
  }

  private checkAgentTargetPolicy(
    target: ComputerTarget,
    principal: AgentPrincipal,
    settings: ComputerSettings,
    isolationMode: ComputerIsolationMode,
    sessionId: string,
  ): void {
    const blocked = this.getBaseSensitivePatterns(settings);
    for (const pattern of blocked) {
      if (isSensitiveAppMatch(target, pattern)) {
        this.repo.write(() =>
          this.writeAudit({
            sessionId,
            actor: { kind: "agent", actorId: principal.agentId, agentPrincipal: principal },
            eventType: "safety.blocked_app",
            targetId: target.id,
            detail: { appName: target.appName, matchedPattern: pattern },
            outcome: "denied",
          }),
        );
        throw new ComputerError(
          403,
          "sensitive_app_blocked",
          `Target application '${target.appName ?? target.label}' is blocked by sensitive app safety fence`,
        );
      }
    }

    if (settings.safety.scopeMode === "allowlist_only") {
      this.repo.write(() =>
        this.writeAudit({
          sessionId,
          actor: { kind: "agent", actorId: principal.agentId, agentPrincipal: principal },
          eventType: "safety.app_not_allowed",
          targetId: target.id,
          detail: { appName: target.appName, allowedApps: [], reason: "empty_allowlist" },
          outcome: "denied",
        }),
      );
      throw new ComputerError(
        403,
        "app_not_allowed",
        `Target application '${target.appName ?? target.label}' is blocked because allowlist-only mode permits no applications`,
      );
    }

    if (isolationMode === "allow_foreground" && !this.agentCanAct(principal)) {
      throw new ComputerError(403, "agent_scope_forbidden", "Foreground mode is not permitted for this Agent");
    }
  }

  private checkCompanionTargetPolicy(
    target: ComputerTarget,
    principal: CompanionTokenPrincipal,
    settings: ComputerSettings,
    isolationMode: ComputerIsolationMode,
    sessionId: string,
  ): void {
    const scope = principal.computerScope;
    if (!scope || !this.companionCanUseComputer(principal)) {
      throw new ComputerError(
        403,
        "companion_scope_forbidden",
        "Computer access is not enabled for this Companion turn",
      );
    }
    const companionActor: ComputerActor = {
      kind: "companion_turn",
      actorId: `companion:${principal.companionId}`,
      companionPrincipal: principal,
    };
    const baseBlocked = this.getBaseSensitivePatterns(settings);
    const blocked = scope.blockedApps.length > 0 ? new Set([...baseBlocked, ...scope.blockedApps]) : baseBlocked;
    for (const pattern of blocked) {
      if (isSensitiveAppMatch(target, pattern)) {
        this.repo.write(() =>
          this.writeAudit({
            sessionId,
            actor: companionActor,
            eventType: "safety.blocked_app",
            targetId: target.id,
            detail: { appName: target.appName, matchedPattern: pattern },
            outcome: "denied",
          }),
        );
        throw new ComputerError(
          403,
          "sensitive_app_blocked",
          `Target application '${target.appName ?? target.label}' is blocked by Computer safety fence`,
        );
      }
    }

    if (scope.allowedAppsRestricted || settings.safety.scopeMode === "allowlist_only") {
      const matchesAllowed = scope.allowedApps.some((pattern) => isSensitiveAppMatch(target, pattern));
      if (!matchesAllowed) {
        this.repo.write(() =>
          this.writeAudit({
            sessionId,
            actor: companionActor,
            eventType: "safety.app_not_allowed",
            targetId: target.id,
            detail: { appName: target.appName, allowedApps: scope.allowedApps },
            outcome: "denied",
          }),
        );
        throw new ComputerError(
          403,
          "app_not_allowed",
          `Target application '${target.appName ?? target.label}' is outside this Companion's allowed Computer apps`,
        );
      }
    }

    if (isolationMode === "allow_foreground" && scope.isolationMode !== "allow_foreground") {
      throw new ComputerError(
        403,
        "companion_scope_forbidden",
        "Foreground mode is not permitted by this Companion's Computer scope",
      );
    }
  }

  private enforceAgentActionRateAndFence(session: ComputerSession, actor: ComputerActor, cost = 1): void {
    const settings = this.getSettings();
    let actorKey: string;
    let limit = settings.safety.maxActionsPerMinute;

    if (actor.kind === "agent" && actor.agentPrincipal) {
      const principal = actor.agentPrincipal;
      if (!this.agentCanAct(principal)) {
        throw new ComputerError(
          403,
          "agent_scope_forbidden",
          "Computer actions are blocked in read-only or fenced mode",
        );
      }
      this.checkAgentTargetPolicy(
        session.target,
        principal,
        settings,
        this.resolveIsolationMode(settings, actor, session.isolationMode),
        session.id,
      );
      actorKey = principal.agentId;
    } else if (actor.kind === "companion_turn" && actor.companionPrincipal) {
      const principal = actor.companionPrincipal;
      const scope = principal.computerScope;
      if (!scope || !this.companionCanUseComputer(principal)) {
        throw new ComputerError(
          403,
          "companion_scope_forbidden",
          "Computer actions are blocked for this Companion turn",
        );
      }
      this.checkCompanionTargetPolicy(
        session.target,
        principal,
        settings,
        this.resolveIsolationMode(settings, actor, session.isolationMode),
        session.id,
      );
      actorKey = `companion:${principal.companionId}`;
      limit = Math.min(limit, scope.maxActionsPerMinute);
    } else if (actor.liveModel) {
      this.assertSessionVisible(session, actor);
      actorKey = actor.actorId;
    } else {
      return;
    }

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
    const history = (this.agentActionTimestamps.get(actorKey) ?? []).filter((ts) => ts > cutoff);
    if (history.length + cost > limit) {
      if (history.length > 0) this.agentActionTimestamps.set(actorKey, history);
      else this.agentActionTimestamps.delete(actorKey);
      this.repo.write(() =>
        this.writeAudit({
          sessionId: session.id,
          actor,
          eventType: "safety.rate_limit",
          targetId: session.targetId,
          detail: { count: history.length, cost, limit },
          outcome: "denied",
        }),
      );
      throw new ComputerError(403, "rate_limit_exceeded", `Exceeded computer rate limit (${limit} actions/min)`);
    }
    for (let i = 0; i < cost; i++) history.push(now);
    this.agentActionTimestamps.set(actorKey, history);
  }

  private recheckLiveInput(session: ComputerSession, actor: ComputerActor, signal?: AbortSignal): void {
    if (signal?.aborted) throw new ComputerError(409, "cancelled", "Input was cancelled.");
    if (session.mode !== "live") return;
    const current = this.getSession(session.id, actor);
    this.assertLiveAgentActionAllowed(current, actor);
    if (
      current.mode !== "live" ||
      !sameComputerSurface(current.target, session.target) ||
      !sameComputerGeometry(current.target, session.target)
    ) {
      throw new ComputerError(409, "stale_frame_nack", "The shared target changed before the action was approved.");
    }
  }

  private async preflightPasswordCheck(
    session: ComputerSession,
    action: ComputerInputAction,
    actor: ComputerActor,
    settings: ComputerSettings,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.ipc.isConnected()) return Boolean(actor.liveModel);
    if (action.kind !== "click" && action.kind !== "pointer_down") return false;
    let hit: { role?: string; isPassword?: boolean; is_password?: boolean; label?: string; title?: string } | null;
    try {
      hit = (await this.ipc.cursorHitTest(
        {
          targetId: session.targetId,
          nx: action.nx,
          ny: action.ny,
          geometryEpoch: action.geometryEpoch,
        },
        signal,
      )) as typeof hit;
    } catch (err) {
      if (err instanceof ComputerError) throw err;
      return Boolean(actor.liveModel);
    }
    const role = (hit?.role ?? "").toLowerCase();
    if (hit?.isPassword || hit?.is_password || PASSWORD_ROLES.has(role)) {
      await this.handleSensitiveFieldTrigger(
        session,
        actor,
        `Target element (${hit?.role ?? "password"}) is a protected password field`,
        settings,
      );
    }
    return needsReview(hit?.label ?? "") || needsReview(hit?.title ?? "");
  }

  private async handleSensitiveFieldTrigger(
    session: ComputerSession,
    actor: ComputerActor,
    reason: string,
    settings = this.getSettings(),
  ): Promise<never> {
    if (settings.safety.autoHandoffOnSensitive) {
      this.requestHandoff(session.id, { reason, kind: "sensitive_prompt" }, actor);
      throw new ComputerError(403, "sensitive_handoff_triggered", reason);
    }
    this.repo.write(() =>
      this.writeAudit({
        sessionId: session.id,
        actor,
        eventType: "safety.password_field_blocked",
        targetId: session.targetId,
        detail: { reason },
        outcome: "denied",
      }),
    );
    throw new ComputerError(403, "password_field_blocked", reason);
  }

  private async runTrackedSessionCall<T>(
    sessionId: string,
    callerSignal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let set = this.inFlightControllers.get(sessionId);
    if (!set) {
      set = new Set();
      this.inFlightControllers.set(sessionId, set);
    }
    set.add(controller);
    const bounded = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    try {
      return await fn(bounded);
    } finally {
      set.delete(controller);
      if (set.size === 0) this.inFlightControllers.delete(sessionId);
    }
  }

  private cancelInFlightForSession(sessionId: string): void {
    this.lastLiveAction.delete(sessionId);
    this.inspectReads.delete(sessionId);
    const set = this.inFlightControllers.get(sessionId);
    if (!set) return;
    for (const ctrl of set) {
      ctrl.abort(new ComputerError(409, "cancelled", "Cancelled by emergency stop or preemption"));
    }
    this.inFlightControllers.delete(sessionId);
  }

  private mapIpcError(err: unknown): ComputerError {
    if (err instanceof ComputerError) return err;
    if (err instanceof IpcRpcError) {
      const code = err.rpcCode ?? "ipc_error";
      const data = err.data && typeof err.data === "object" ? (err.data as Record<string, unknown>) : undefined;
      if (code === "target_lost" || code === "window_not_found") {
        return new ComputerError(410, "target_lost", err.message, data, {
          command: "ramulus computer targets --json",
          summary: "Refresh targets or open a fresh session on a live window/display.",
        });
      }
      if (code === "stale_frame_nack") {
        const expected =
          typeof data?.expectedEpoch === "number"
            ? data.expectedEpoch
            : typeof data?.expectedGeometryEpoch === "number"
              ? data.expectedGeometryEpoch
              : undefined;
        return new ComputerError(
          409,
          "stale_frame_nack",
          err.message,
          expected !== undefined ? { ...data, expectedGeometryEpoch: expected } : data,
        );
      }
      if (code === "physical_preempt") {
        return new ComputerError(409, "physical_preempt", err.message, data);
      }
      if (code === "stale_epoch" || code === "stale_frame" || code === "stale_geometry_epoch") {
        const expected =
          typeof data?.expectedEpoch === "number"
            ? data.expectedEpoch
            : typeof data?.expectedGeometryEpoch === "number"
              ? data.expectedGeometryEpoch
              : undefined;
        return new ComputerError(
          409,
          "stale_epoch",
          err.message,
          expected !== undefined ? { ...data, expectedGeometryEpoch: expected } : data,
          {
            command: "ramulus computer inspect <session> --screenshot none --json",
            summary:
              expected !== undefined
                ? `Re-run with --epoch ${expected} or refresh layout via inspect.`
                : "Re-run inspect to obtain the latest geometryEpoch.",
            ...(expected !== undefined ? { expectedGeometryEpoch: expected } : {}),
          },
        );
      }
      if (code === "password_field" || code === "password_field_blocked") {
        return new ComputerError(403, "password_field_blocked", err.message, data, {
          command: 'ramulus computer handoff <session> --kind login --reason "Complete password entry" --wait --json',
          summary: "Request a human handoff instead of typing into password fields.",
        });
      }
      if (code === "refused") {
        return new ComputerError(403, "refused", err.message, data);
      }
      return new ComputerError(503, code, err.message, data);
    }
    if (err instanceof Error && err.name === "AbortError") {
      return new ComputerError(409, "cancelled", err.message);
    }
    return new ComputerError(
      503,
      "computer_unavailable",
      err instanceof Error ? err.message : "Computer daemon unavailable",
    );
  }

  private enqueueHumanAudit(entry: {
    sessionId: string;
    actor: ComputerActor;
    eventType: string;
    targetId: string | null;
    detail: Record<string, unknown>;
    outcome: ComputerAuditEvent["outcome"];
  }): void {
    // Push to in-memory ring immediately for zero-latency reads, while batching SQLite writes <= 150ms.
    const record: ComputerAuditEvent = {
      id: randomUUID(),
      sessionId: entry.sessionId,
      actorKind: isAutonomousComputerActor(entry.actor)
        ? "agent"
        : entry.actor.actorId === "system"
          ? "system"
          : "human",
      actorId: entry.actor.actorId,
      eventType: entry.eventType,
      targetId: entry.targetId,
      detail: entry.detail,
      outcome: entry.outcome,
      createdAt: this.now(),
    };
    const ring = this.sessionAuditRing.get(entry.sessionId) ?? [];
    ring.push(record);
    if (ring.length > 200) ring.splice(0, ring.length - 200);
    this.sessionAuditRing.set(entry.sessionId, ring);

    this.pendingHumanAudits.push(entry);
    if (this.pendingHumanAudits.length >= 32) {
      this.flushHumanAudits();
      return;
    }
    if (!this.humanAuditTimer) {
      this.humanAuditTimer = setTimeout(() => {
        this.humanAuditTimer = null;
        this.flushHumanAudits();
      }, 150);
      this.humanAuditTimer.unref?.();
    }
  }

  private flushHumanAudits(): void {
    if (this.humanAuditTimer) {
      clearTimeout(this.humanAuditTimer);
      this.humanAuditTimer = null;
    }
    if (this.pendingHumanAudits.length === 0) return;
    const batch = this.pendingHumanAudits.splice(0);
    try {
      this.repo.write(() => {
        for (const item of batch) this.writeAudit(item, false);
      });
    } catch {
      // Best-effort flush if DB is already closing during shutdown.
    }
  }

  private async maybeAwaitHighRiskApproval(
    session: ComputerSession,
    action: ComputerInputAction,
    actor: ComputerActor,
    signal?: AbortSignal,
    confirmClick = false,
  ): Promise<void> {
    let summary: string | null = null;
    if (action.kind === "hotkey") {
      const normalized = action.keys
        .map((k) => k.toLowerCase())
        .sort()
        .join("+");
      if (
        normalized.includes("backspace") ||
        normalized.includes("delete") ||
        normalized === "meta+q" ||
        normalized === "alt+f4" ||
        normalized === "meta+return" ||
        normalized === "ctrl+return"
      ) {
        summary = `Hotkey ${action.keys.join("+")}`;
      }
    }
    if (
      session.mode === "live" &&
      (action.kind === "key_down" || action.kind === "key_press") &&
      /^(?:delete|backspace|enter|return)$/i.test(action.key)
    )
      summary = action.key;
    if (session.mode === "live" && action.kind === "hotkey" && action.keys.some((key) => /^(enter|return)$/i.test(key)))
      summary = action.keys.join("+");
    const rect =
      confirmClick && (action.kind === "click" || action.kind === "pointer_down")
        ? { nx: action.nx, ny: action.ny, nw: 0.05, nh: 0.05 }
        : null;
    if (!summary && !rect) return;
    return this.awaitActionApproval(session, actor, action.kind, summary ?? action.kind, rect, signal);
  }

  private async awaitActionApproval(
    session: ComputerSession,
    actor: ComputerActor,
    actionKind: string,
    summary: string,
    targetRect: ComputerPendingApproval["targetRect"],
    signal?: AbortSignal,
  ): Promise<void> {
    this.recheckLiveInput(session, actor, signal);
    if (this.pendingApprovals.has(session.id)) {
      throw new ComputerError(409, "approval_pending", "Another high-risk approval is already pending on this session");
    }
    const approval: ComputerPendingApproval = {
      approvalId: newId("cap"),
      agentId: actor.actorId,
      actionKind,
      summary,
      riskLevel: "high",
      targetRect,
      requestedAt: this.now(),
    };
    const next: ComputerSession = {
      ...this.getSession(session.id, actor),
      pendingApproval: approval,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveComputerSession(next));
    const timeout = session.mode === "live" ? 12_000 : 120_000;
    if (targetRect) {
      void this.upsertAnnotations(
        session.id,
        {
          annotations: [
            { ...targetRect, id: approval.approvalId, kind: "confirm_ring", ttlMs: timeout, confirmTimeoutMs: timeout },
          ],
        },
        actor,
        signal,
      ).catch(() => {});
    }

    const decision = await new Promise<"approve" | "deny" | "takeover">((resolve) => {
      const clearApprovalState = () => {
        const latest = this.repo.computerSession(session.id);
        if (latest?.pendingApproval?.approvalId === approval.approvalId) {
          this.repo.write(() =>
            this.repo.saveComputerSession({ ...latest, pendingApproval: null, updatedAt: this.now() }),
          );
        }
      };
      const onAbort = () => {
        if (this.pendingApprovals.delete(session.id)) {
          clearTimeout(timer);
          clearApprovalState();
          resolve("deny");
        }
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(session.id)) {
          cleanupAbort();
          clearApprovalState();
          resolve("deny");
        }
      }, timeout);
      timer.unref?.();
      this.pendingApprovals.set(session.id, { approval, resolve, timer, cleanupAbort });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (targetRect) void this.clearAnnotations(session.id, [approval.approvalId], actor).catch(() => {});
    if (decision !== "approve" || this.now() - approval.requestedAt >= timeout) {
      throw new ComputerError(
        403,
        decision === "takeover" ? "human_preempted" : "approval_denied",
        decision === "takeover"
          ? "Human operator took control instead of approving action"
          : "High-risk action denied by human operator",
      );
    }
    if (session.mode === "live") {
      const refreshed = await this.refreshSessionTarget(session.id, signal);
      this.recheckLiveInput(session, actor, signal);
      if (!sameComputerGeometry(refreshed.target, session.target)) {
        throw new ComputerError(409, "stale_frame_nack", "The window changed while awaiting approval.");
      }
    }
  }

  private writeAudit(
    entry: {
      sessionId: string;
      actor: ComputerActor;
      eventType: string;
      targetId: string | null;
      detail: Record<string, unknown>;
      outcome: ComputerAuditEvent["outcome"];
    },
    pushRing = true,
  ): void {
    const record: ComputerAuditEvent = {
      id: randomUUID(),
      sessionId: entry.sessionId,
      actorKind: isAutonomousComputerActor(entry.actor)
        ? "agent"
        : entry.actor.actorId === "system"
          ? "system"
          : "human",
      actorId: entry.actor.actorId,
      eventType: entry.eventType,
      targetId: entry.targetId,
      detail: entry.detail,
      outcome: entry.outcome,
      createdAt: this.now(),
    };
    if (pushRing) {
      const ring = this.sessionAuditRing.get(entry.sessionId) ?? [];
      ring.push(record);
      if (ring.length > 200) ring.splice(0, ring.length - 200);
      this.sessionAuditRing.set(entry.sessionId, ring);
    }
    this.repo.saveComputerAuditEvent(record);
  }
}

/**
 * Reject batch steps that attempt to escalate to foreground delivery or escape
 * a window-bound session via `scope: "desktop"` when isolation policy forbids
 * foreground mode.
 */
function assertBatchStepsRespectIsolation(steps: readonly Record<string, unknown>[], windowBound: boolean): void {
  const inspectBag = (bag: Record<string, unknown>, stepIndex: number): void => {
    const mode = bag.delivery_mode;
    if (typeof mode === "string" && mode.toLowerCase() === "foreground") {
      throw new ComputerError(
        403,
        "isolation_denied",
        `Batch step ${stepIndex + 1} requests delivery_mode:"foreground", which is disallowed by Computer isolation policy`,
      );
    }
    if (bag.foreground_fallback === true) {
      throw new ComputerError(
        403,
        "isolation_denied",
        `Batch step ${stepIndex + 1} requests foreground_fallback:true, which is disallowed by Computer isolation policy`,
      );
    }
    if (windowBound && typeof bag.scope === "string" && bag.scope.toLowerCase() === "desktop") {
      throw new ComputerError(
        403,
        "isolation_denied",
        `Batch step ${stepIndex + 1} requests scope:"desktop", which is disallowed in a window-bound isolated session`,
      );
    }
  };

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== "object") continue;
    inspectBag(step, i);
    const args = step.args;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      inspectBag(args as Record<string, unknown>, i);
    }
    // Shorthand `{ click: { delivery_mode: "foreground", ... } }` form
    for (const [key, value] of Object.entries(step)) {
      if (
        key === "args" ||
        key === "wait_for" ||
        key === "expect" ||
        !value ||
        typeof value !== "object" ||
        Array.isArray(value)
      ) {
        continue;
      }
      inspectBag(value as Record<string, unknown>, i);
    }
  }
}
