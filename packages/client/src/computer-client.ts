// Typed Computer Control V2 Client SDK: REST control APIs + 3-path adaptive media/control streaming
// (Path A: Loopback Binary WS via single-use stream-ticket, Path B: LAN/Tailscale WebRTC + dual DataChannels,
//  Path C: Relay ABR HTTP chunked stream + POST control) with auto-negotiation and auto-reconnect.
import {
  COMPUTER_DIRECT_STUN_URL,
  COMPUTER_FRAME_HEADER_BYTES,
  COMPUTER_FRAME_HEADER_BYTES_V2,
  COMPUTER_FRAME_MAX_BYTES,
  COMPUTER_STREAM_PACKET_AUDIO,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_HEADER_BYTES,
  COMPUTER_STREAM_PACKET_MEDIA,
  COMPUTER_WS_FLOW_PROTOCOL,
  COMPUTER_WS_FLOW_PROTOCOL_V2,
  ComputerActionObserveResult,
  ComputerAttachBrowserResult,
  type ComputerAudioFrame,
  ComputerAuditEvent,
  type ComputerBinaryFrameMeta,
  ComputerCapabilities,
  ComputerClipboardReadResult,
  ComputerClipboardWriteResult,
  ComputerControlBatchResult,
  ComputerControlEnvelope,
  ComputerCurtainResult,
  ComputerDirectMediaCandidate,
  ComputerDisplayLaunchResult,
  ComputerDisplayWindow,
  ComputerEmergencyStopResult,
  ComputerFileTransferRecord,
  ComputerFrameAnchor,
  type ComputerHandoffKind,
  ComputerHandoffState,
  type ComputerInputAction,
  ComputerInputLease,
  ComputerInputResult,
  type ComputerIsolationMode,
  ComputerLiveCredentialsStatus,
  ComputerLiveCredentialsUpdateRequest,
  ComputerLiveInstruction,
  ComputerLiveModeTransferRequest,
  ComputerLiveOverlayUpsertRequest,
  ComputerLiveRunnerStartRequest,
  ComputerLiveRunnerStatus,
  type ComputerLiveSubMode,
  ComputerLoopTelemetryEntry,
  type ComputerObserveAfterOptions,
  ComputerOpenSession,
  type ComputerQualityPreset,
  type ComputerRecordingOptions,
  ComputerRecordingStats,
  ComputerRoutes,
  ComputerSession,
  type ComputerSessionMode,
  ComputerSettings,
  type ComputerStreamPipelineStats,
  ComputerTarget,
  ComputerTargetBounds,
  ComputerTurnCredentials,
  ComputerVisionCaptureMetrics,
  type CursorPoseBinary,
  decodeComputerAudioFrame,
  decodeComputerFrameHeaderAny,
  decodeComputerStreamPacket,
  decodeCursorPoseBinary,
  encodeComputerStreamPacket,
  encodeCursorPoseBinary,
  isLoopbackHostname,
  type RouteKind,
  type RuntimeSessionLifecycle,
} from "@ramulus/core";
import { z } from "zod";
import { viewerSocketBase, viewerSocketUrl } from "./viewer-websocket.ts";

export const ComputerStatus = z.object({
  ready: z.boolean(),
  status: z.enum(["ready", "permissions-required", "not-installed", "unavailable", "unsupported"]),
  version: z.string().nullable(),
  message: z.string().nullable(),
  connected: z.boolean(),
  platform: z.string(),
  arch: z.string(),
  encoders: z.array(z.string()),
  capabilities: ComputerCapabilities,
  permissions: z
    .object({
      accessibility: z.boolean(),
      screenRecording: z.boolean(),
      restartRequired: z.boolean().optional(),
    })
    .optional(),
  activeSessions: z.number().int().nonnegative(),
});
export type ComputerStatus = z.infer<typeof ComputerStatus>;

export interface ComputerInspectOptions {
  since?: number | string;
  query?: string;
  screenshot?: "none" | "jpeg" | "png";
  maxElements?: number;
  maxDepth?: number;
}

export const ComputerInspectElement = z.object({
  token: z.string(),
  role: z.string(),
  title: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  value: z.string().nullable().optional(),
  nx: z.number().optional(),
  ny: z.number().optional(),
  nw: z.number().optional(),
  nh: z.number().optional(),
  enabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  isPassword: z.boolean().optional(),
});
export type ComputerInspectElement = z.infer<typeof ComputerInspectElement>;

export const ComputerInspectResult = z.object({
  sessionId: z.string(),
  targetId: z.string(),
  geometryEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  unchanged: z.boolean().optional(),
  snapshotId: z.string().optional(),
  appName: z.string().nullable(),
  elements: z.array(ComputerInspectElement).optional(),
  observations: z.array(z.unknown()).optional(),
  diff: z.unknown().optional(),
  screenshotBase64: z.string().nullable().optional(),
  screenshotMime: z.string().nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
});
export type ComputerInspectResult = z.infer<typeof ComputerInspectResult>;

export type ComputerActOp = "click" | "double-click" | "right-click" | "set-value" | "focus" | "menu";

export interface ComputerActInput {
  token: string;
  op: ComputerActOp;
  value?: string;
  menuPath?: string;
  geometryEpoch?: number;
  observeAfter?: ComputerObserveAfterOptions;
  observedFrameSeq?: number;
  expectedGeometryEpoch?: number;
}

export const ComputerActResult = z.object({
  status: z.enum(["sent", "confirmed"]),
  effect: z.string().optional(),
  route: z.string().optional(),
  geometryEpoch: z.number().int().nonnegative().optional(),
  observe: ComputerActionObserveResult.optional(),
});
export type ComputerActResult = z.infer<typeof ComputerActResult>;

export const ComputerLiveAnnotationsUpsertResult = z.object({
  ok: z.literal(true),
  count: z.number().int().nonnegative(),
  geometryEpoch: z.number().int().nonnegative(),
});
export type ComputerLiveAnnotationsUpsertResult = z.infer<typeof ComputerLiveAnnotationsUpsertResult>;

export const ComputerLiveAnnotationsClearResult = z.object({
  ok: z.literal(true),
  cleared: z.number().int().nonnegative(),
});
export type ComputerLiveAnnotationsClearResult = z.infer<typeof ComputerLiveAnnotationsClearResult>;

export const ComputerBargeInResult = z.object({
  ok: z.literal(true),
  sessionId: z.string().min(1),
  paused: z.boolean(),
});
export type ComputerBargeInResult = z.infer<typeof ComputerBargeInResult>;

export const ComputerAiVisionFrameResult = z.object({
  frameBase64: z.string(),
  mimeType: z.string().min(1),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  anchor: ComputerFrameAnchor,
  captureMetrics: ComputerVisionCaptureMetrics.optional(),
});
export type ComputerAiVisionFrameResult = z.infer<typeof ComputerAiVisionFrameResult>;

export const ComputerLoopTelemetryQueryResult = z.object({
  entries: z.array(ComputerLoopTelemetryEntry),
  summary: z.object({
    count: z.number().int().nonnegative(),
    p50StepMs: z.number().nonnegative(),
    p95StepMs: z.number().nonnegative(),
    avgStepMs: z.number().nonnegative(),
  }),
});
export type ComputerLoopTelemetryQueryResult = z.infer<typeof ComputerLoopTelemetryQueryResult>;

export type ComputerBatchStep = Record<string, unknown>;

export const ComputerBatchResult = z.object({
  sessionId: z.string(),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  geometryEpoch: z.number().int().nonnegative(),
  diff: z.unknown().optional(),
  results: z.array(z.unknown()).optional(),
});
export type ComputerBatchResult = z.infer<typeof ComputerBatchResult>;

export const ComputerScriptResult = z.object({
  sessionId: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  logs: z.array(z.string()).optional(),
  error: z.string().nullable().optional(),
});
export type ComputerScriptResult = z.infer<typeof ComputerScriptResult>;

export interface ComputerWaitOptions {
  until: "change" | "text" | "element" | "gone";
  text?: string;
  query?: string;
  timeoutMs?: number;
}

export const ComputerWaitResult = z.object({
  matched: z.boolean(),
  geometryEpoch: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  detail: z.unknown().optional(),
});
export type ComputerWaitResult = z.infer<typeof ComputerWaitResult>;

export const ComputerRecordResult = z.object({
  sessionId: z.string(),
  recording: z.boolean(),
  video: ComputerRecordingStats.optional(),
  path: z.string().nullable(),
  durationMs: z.number().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type ComputerRecordResult = z.infer<typeof ComputerRecordResult>;

export const ComputerStreamTicket = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number().int().positive(),
  wsPath: z.string().min(1),
  fallbackWsPath: z.string().min(1).optional(),
  directCandidates: z.array(ComputerDirectMediaCandidate).optional(),
});
export type ComputerStreamTicket = z.infer<typeof ComputerStreamTicket>;

export const ComputerWebRtcOfferReply = z.object({
  peerId: z.string().min(1),
  type: z.literal("answer"),
  sdp: z.string().min(1),
  candidates: z
    .array(
      z.object({
        candidate: z.string(),
        sdpMid: z.string().nullable().optional(),
        sdpMLineIndex: z.number().int().nullable().optional(),
      }),
    )
    .optional(),
});
export type ComputerWebRtcOfferReply = z.infer<typeof ComputerWebRtcOfferReply>;

export type ComputerActiveTransport = "local_ws" | "webrtc" | "relay_abr";

export interface ComputerStreamStats {
  fps: number;
  encodeUs: number;
  bitrateBps: number;
  geometryEpoch: number;
  droppedFrames: number;
  idlePaused: boolean;
  pipeline?: ComputerStreamPipelineStats;
  rttMs: number | null;
  transport: ComputerActiveTransport | null;
}

export interface ComputerRelayLiteInfo {
  active: boolean;
  maxFps: number;
  audioMuted: boolean;
}

export interface ComputerStreamCallbacks {
  onDirectState?(state: "connecting" | "connected" | "fallback" | "off", mode: "direct" | "turn"): void;
  /** A dedicated socket message can be transferred to a decoder. Other payloads may share a receive buffer. */
  onFrame(frame: { meta: ComputerBinaryFrameMeta; payload: Uint8Array; transferable?: true }): void;
  onAudio?(frame: ComputerAudioFrame): void;
  onTrack?(track: MediaStreamTrack, stream?: MediaStream): void;
  onControl?(envelope: ComputerControlEnvelope): void;
  onStats?(stats: ComputerStreamStats): void;
  onRttChange?(rttMs: number | null): void;
  onPose?(pose: CursorPoseBinary | Extract<ComputerControlEnvelope, { type: "cursor.pose" }>): void;
  onTransportChange?(transport: ComputerActiveTransport): void;
  onRelayLite?(info: ComputerRelayLiteInfo): void;
  onGeometryEpoch?(epoch: number): void;
  onTerminalError?(error: Error): void;
  onError?(error: Error): void;
  onClose?(reason?: string): void;
}

export interface ComputerStreamOptions {
  /** Verify a frame can be presented before selecting WebRTC. */
  prepareVideoTrack?(track: MediaStreamTrack, signal: AbortSignal): Promise<void>;
  transportLock?: "auto" | ComputerActiveTransport;
  /** Try the binary media route first when a direct Host address is available. */
  preferDirectFrames?: boolean;
  /** Prefer the compositor video track if this renderer cannot decode binary media. */
  preferVideoTrack?: boolean;
  /** The direct connection can request a capture cap while it is the only viewer. */
  getPlaybackFpsLimit?: () => 60 | 90 | 120 | undefined;
  signal?: AbortSignal;
  iceBudgetMs?: number;
  readTimeoutMs?: number;
  reconnect?: boolean;
  WebSocketImpl?: typeof WebSocket;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
}

export interface ComputerStreamConnection {
  /** Opt in for this connection only. Each attempt also requires Host consent. */
  setPublicDirect?(allowed: boolean): void;
  setManagedTurn?(allowed: boolean): void;
  readonly transport: ComputerActiveTransport | null;
  readonly rttMs?: number | null;
  readonly relayLite?: boolean;
  sendControl(envelope: ComputerControlEnvelope): Promise<void>;
  sendPose(pose: CursorPoseBinary): void;
  sendTelemetry?(telemetry: Omit<Extract<ComputerControlEnvelope, { type: "stream.telemetry" }>, "type">): void;
  markFramePresented?(frameSeq: number, decodeUs?: number): void;
  reconfigure(opts: Omit<Extract<ComputerControlEnvelope, { type: "stream.reconfigure" }>, "type">): Promise<void>;
  requestIdr(reason?: "loss" | "seek" | "reconnect"): Promise<void>;
  close(): void;
}

export type ComputerClipboardWritePayload = string | { text?: string; imageBase64?: string; filePath?: string };

export const ComputerMoveWindowResult = z.object({
  ok: z.boolean(),
  displayId: z.number().int(),
  pid: z.number().int(),
  windowId: z.number().int(),
  bounds: ComputerTargetBounds,
});
export type ComputerMoveWindowResult = z.infer<typeof ComputerMoveWindowResult>;

export interface ComputerClient {
  status(signal?: AbortSignal, options?: { fresh?: boolean }): Promise<ComputerStatus>;
  reconnect?(signal?: AbortSignal): Promise<ComputerStatus>;
  listTargets(options?: { app?: string; displayId?: number; signal?: AbortSignal }): Promise<ComputerTarget[]>;
  readonly displays: {
    windows?(displayId: number, signal?: AbortSignal): Promise<ComputerDisplayWindow[]>;
    moveWindow?(
      displayId: number,
      input: { pid: number; windowId: number },
      signal?: AbortSignal,
    ): Promise<ComputerMoveWindowResult>;
    launch?(
      displayId: number,
      input: { app?: string; url?: string },
      signal?: AbortSignal,
    ): Promise<ComputerDisplayLaunchResult>;
    setCurtain?(displayId: number, active: boolean, signal?: AbortSignal): Promise<ComputerCurtainResult>;
  };
  listSessions(signal?: AbortSignal): Promise<ComputerSession[]>;
  getSession(sessionId: string, signal?: AbortSignal): Promise<ComputerSession>;
  openSession(
    targetId: string,
    opts?: {
      hostKey?: string | null;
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
    signal?: AbortSignal,
  ): Promise<ComputerSession>;
  updateSession?(
    sessionId: string,
    patch: { workspaceId?: string | null; name?: string | null; customTitle?: string | null },
    signal?: AbortSignal,
  ): Promise<ComputerSession>;
  resumeSession?(sessionId: string, signal?: AbortSignal): Promise<ComputerSession>;
  closeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  takeControl(
    sessionId: string,
    signal?: AbortSignal,
    options?: { liveGesture?: boolean },
  ): Promise<ComputerInputLease>;
  renewLease?(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<ComputerInputLease>;
  releaseControl(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<void>;
  emergencyStop(
    sessionId?: string | "all",
    reason?: string,
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<ComputerEmergencyStopResult>;
  inspect(sessionId: string, opts?: ComputerInspectOptions, signal?: AbortSignal): Promise<ComputerInspectResult>;
  act(sessionId: string, input: ComputerActInput, signal?: AbortSignal): Promise<ComputerActResult>;
  input(
    sessionId: string,
    input: {
      leaseId?: string;
      action: ComputerInputAction;
      preserveHostPointer?: boolean;
      observeAfter?: ComputerObserveAfterOptions;
      observedFrameSeq?: number;
      expectedGeometryEpoch?: number;
    },
    signal?: AbortSignal,
  ): Promise<ComputerInputResult>;
  sendInput(
    sessionId: string,
    input: {
      leaseId?: string;
      action: ComputerInputAction;
      preserveHostPointer?: boolean;
      observeAfter?: ComputerObserveAfterOptions;
      observedFrameSeq?: number;
      expectedGeometryEpoch?: number;
    },
    signal?: AbortSignal,
  ): Promise<ComputerInputResult>;
  batch(sessionId: string, steps: readonly ComputerBatchStep[], signal?: AbortSignal): Promise<ComputerBatchResult>;
  script(
    sessionId: string,
    code: string,
    opts?: { timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<ComputerScriptResult>;
  wait(sessionId: string, opts: ComputerWaitOptions, signal?: AbortSignal): Promise<ComputerWaitResult>;
  handoff(
    sessionId: string,
    input: { reason: string; kind?: ComputerHandoffKind },
    signal?: AbortSignal,
  ): Promise<ComputerHandoffState>;
  resumeHandoff(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<ComputerSession>;
  cancelHandoff?(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<ComputerSession>;
  recordStart(sessionId: string, opts?: ComputerRecordingOptions, signal?: AbortSignal): Promise<ComputerRecordResult>;
  recordStop(sessionId: string, signal?: AbortSignal): Promise<ComputerRecordResult>;
  readClipboard?(sessionId: string, signal?: AbortSignal): Promise<ComputerClipboardReadResult>;
  writeClipboard?(
    sessionId: string,
    payload: ComputerClipboardWritePayload,
    signal?: AbortSignal,
  ): Promise<ComputerClipboardWriteResult>;
  uploadFile?(
    sessionId: string,
    input: { name: string; dataBase64: string; mime?: string; copyToClipboard?: boolean },
    signal?: AbortSignal,
  ): Promise<ComputerFileTransferRecord>;
  listFiles?(sessionId: string, signal?: AbortSignal): Promise<ComputerFileTransferRecord[]>;
  listAudit?(sessionId: string, opts?: { limit?: number }, signal?: AbortSignal): Promise<ComputerAuditEvent[]>;
  respondApproval?(
    sessionId: string,
    input: { approvalId: string; decision: "approve" | "deny" | "takeover" },
    signal?: AbortSignal,
  ): Promise<ComputerSession>;
  attachBrowser?(
    sessionId: string,
    browserSessionId?: string | null,
    signal?: AbortSignal,
  ): Promise<ComputerAttachBrowserResult>;
  upsertAnnotations(
    sessionId: string,
    body: ComputerLiveOverlayUpsertRequest,
    signal?: AbortSignal,
  ): Promise<{ ok: true; count: number; geometryEpoch: number }>;
  clearAnnotations(sessionId: string, ids?: string[], signal?: AbortSignal): Promise<{ ok: true; cleared: number }>;
  transferMode(sessionId: string, req: ComputerLiveModeTransferRequest, signal?: AbortSignal): Promise<ComputerSession>;
  triggerBargeIn(
    sessionId: string,
    reason?: string,
    signal?: AbortSignal,
    speech?: { liveRunId: string; pendingCommandId?: string },
  ): Promise<{ ok: true; sessionId: string; paused: boolean }>;
  getAiVisionFrame(
    sessionId: string,
    opts?: { maxEdge?: number },
    signal?: AbortSignal,
  ): Promise<ComputerAiVisionFrameResult>;
  startLiveLoop?(
    sessionId: string,
    req?: ComputerLiveRunnerStartRequest,
    signal?: AbortSignal,
  ): Promise<ComputerLiveRunnerStatus>;
  sendLiveInstruction?(
    sessionId: string,
    input: ComputerLiveInstruction,
    signal?: AbortSignal,
  ): Promise<ComputerLiveRunnerStatus>;
  stopLiveLoop?(sessionId: string, signal?: AbortSignal): Promise<ComputerLiveRunnerStatus>;
  getLiveLoopStatus?(sessionId: string, signal?: AbortSignal): Promise<ComputerLiveRunnerStatus>;
  getLiveCredentials?(signal?: AbortSignal): Promise<ComputerLiveCredentialsStatus>;
  updateLiveCredentials?(
    patch: ComputerLiveCredentialsUpdateRequest,
    signal?: AbortSignal,
  ): Promise<ComputerLiveCredentialsStatus>;
  getLoopTelemetry(
    opts?: { sessionId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{
    entries: ComputerLoopTelemetryEntry[];
    summary: { count: number; p50StepMs: number; p95StepMs: number; avgStepMs: number };
  }>;
  recordLoopTelemetry(
    sessionId: string,
    entry: ComputerLoopTelemetryEntry,
    signal?: AbortSignal,
  ): Promise<{ ok: true }>;
  getSettings(signal?: AbortSignal): Promise<ComputerSettings>;
  updateSettings(settings: ComputerSettings, signal?: AbortSignal): Promise<ComputerSettings>;
  connectStream(
    sessionId: string,
    callbacks: ComputerStreamCallbacks,
    options?: ComputerStreamOptions,
  ): ComputerStreamConnection;
}

export type ComputerSessionClient = ComputerClient;

export type ComputerTransportRequest = (
  path: string,
  init?: RequestInit & { operator?: boolean; retry?: boolean; timeoutMs?: number },
) => Promise<Response>;

export interface ComputerClientDeps {
  baseUrl: string;
  getBaseUrl?: () => string;
  request: ComputerTransportRequest;
  getRouteKind?: () => RouteKind | null;
  getDirectBaseUrl?: () => string | null;
  getLanSocketOrigin?: () => string | null;
  /** Rebind live viewers only after a verified switch on the same Host instance. */
  onRouteChange?: (restart: () => void, lifetime: AbortSignal) => void;
}

type StreamInput = Extract<ComputerControlEnvelope, { type: "input" }>;
type StreamInputResult = Extract<ComputerControlEnvelope, { type: "input.result" }>;
const MAX_QUEUED_INPUTS = 32;
const INPUT_REPLY_TIMEOUT_MS = 5_000;
// Cap coalesced pixel scroll deltas so trackpad bursts stay responsive without overshooting.
const MAX_BATCHED_WHEEL_DELTA = 480;

const VIRTUAL_RELAY_ORIGIN = "https://ramulus-host.invalid";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const RECONNECT_DELAYS_MS = [150, 350, 750, 1500, 3000] as const;
const MAX_RELAY_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_STREAM_PACKET_PAYLOAD = COMPUTER_FRAME_MAX_BYTES + COMPUTER_FRAME_HEADER_BYTES;
const MAX_KEEPALIVE_PAYLOAD_BYTES = 4096;
const DEFAULT_RELAY_READ_TIMEOUT_MS = 35_000;
const WEBRTC_DISCONNECT_GRACE_MS = 4_000;

function isTerminalStreamCloseCode(code: number): boolean {
  return code === 1001 || code === 4001 || code === 4003 || code === 4404;
}

function isTerminalStreamError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403 || status === 404;
}

function isReleaseInputAction(action: ComputerInputAction): boolean {
  return action.kind === "key_up" || action.kind === "pointer_up";
}
const RELAY_POSE_INTERVAL_MS = 50;
const STREAM_PROBE_INTERVAL_MS = 3_000;

function isLoopbackBaseUrl(baseUrl: string): boolean {
  if (!baseUrl) {
    if (typeof globalThis.location?.hostname === "string") {
      return isLoopbackHostname(globalThis.location.hostname);
    }
    return true;
  }
  try {
    const url = new URL(baseUrl);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function isRelayBaseUrl(baseUrl: string): boolean {
  return baseUrl === VIRTUAL_RELAY_ORIGIN;
}

/** O(N) chunk queue + byte-offset reader eliminating O(N^2) buffer reallocations on chunked frames. */
class ChunkQueueReader {
  private chunks: Uint8Array[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalBytes = 0;
  private readonly headerScratch = new Uint8Array(COMPUTER_STREAM_PACKET_HEADER_BYTES);
  private readonly headerScratchView = new DataView(this.headerScratch.buffer);

  get byteLength(): number {
    return this.totalBytes;
  }

  push(chunk: Uint8Array, maxBytes: number): void {
    if (chunk.byteLength === 0) return;
    if (this.totalBytes + chunk.byteLength > maxBytes) {
      throw new Error("Computer relay stream buffer exceeded maximum size");
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.byteLength;
  }

  peekHeader(): { rawType: number; payloadLen: number } | null {
    if (this.totalBytes < COMPUTER_STREAM_PACKET_HEADER_BYTES) return null;
    const first = this.chunks[this.headIdx];
    if (!first) return null;
    const avail = first.byteLength - this.headOffset;
    if (avail >= COMPUTER_STREAM_PACKET_HEADER_BYTES) {
      const view = new DataView(first.buffer, first.byteOffset + this.headOffset, COMPUTER_STREAM_PACKET_HEADER_BYTES);
      return { rawType: view.getUint8(0), payloadLen: view.getUint32(1, true) };
    }
    let copied = 0;
    let idx = this.headIdx;
    let off = this.headOffset;
    while (copied < COMPUTER_STREAM_PACKET_HEADER_BYTES && idx < this.chunks.length) {
      const c = this.chunks[idx];
      if (!c) break;
      const take = Math.min(COMPUTER_STREAM_PACKET_HEADER_BYTES - copied, c.byteLength - off);
      this.headerScratch.set(c.subarray(off, off + take), copied);
      copied += take;
      idx++;
      off = 0;
    }
    return {
      rawType: this.headerScratchView.getUint8(0),
      payloadLen: this.headerScratchView.getUint32(1, true),
    };
  }

  skip(length: number): void {
    let remaining = length;
    while (remaining > 0 && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      if (!chunk) break;
      const avail = chunk.byteLength - this.headOffset;
      if (avail > remaining) {
        this.headOffset += remaining;
        this.totalBytes -= remaining;
        return;
      }
      remaining -= avail;
      this.totalBytes -= avail;
      this.headIdx++;
      this.headOffset = 0;
    }
    this.compact();
  }

  consume(length: number): Uint8Array {
    if (length === 0) return new Uint8Array(0);
    const first = this.chunks[this.headIdx];
    if (!first) return new Uint8Array(0);
    const avail = first.byteLength - this.headOffset;
    // Fast path: entire slice lies inside the head chunk (zero-copy view).
    if (avail >= length) {
      const out = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.totalBytes -= length;
      if (this.headOffset >= first.byteLength) {
        this.headIdx++;
        this.headOffset = 0;
        this.compact();
      }
      return out;
    }
    // Multi-chunk path: single allocation and single pass copy across chunks.
    const out = new Uint8Array(length);
    let written = 0;
    while (written < length && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      if (!chunk) break;
      const chunkAvail = chunk.byteLength - this.headOffset;
      const take = Math.min(length - written, chunkAvail);
      out.set(chunk.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.totalBytes -= take;
      this.headOffset += take;
      if (this.headOffset >= chunk.byteLength) {
        this.headIdx++;
        this.headOffset = 0;
      }
    }
    this.compact();
    return out;
  }

  clear(): void {
    this.chunks.length = 0;
    this.headIdx = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  private compact(): void {
    if (this.totalBytes === 0) {
      this.chunks.length = 0;
      this.headIdx = 0;
      this.headOffset = 0;
    } else if (this.headIdx >= 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }
}

export function createComputerClient(deps: ComputerClientDeps): ComputerClient {
  const stripSlashes = (value: string) => {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
    return end === value.length ? value : value.slice(0, end);
  };
  const initialBaseUrl = stripSlashes(deps.baseUrl);
  const currentBaseUrl = () => (deps.getBaseUrl ? stripSlashes(deps.getBaseUrl()) : initialBaseUrl);

  async function json<S extends z.ZodType>(
    schema: S,
    path: string,
    init?: RequestInit & { operator?: boolean; retry?: boolean; timeoutMs?: number },
  ): Promise<z.infer<S>> {
    const res = await deps.request(path, init);
    return schema.parse(await res.json());
  }

  async function postJson<S extends z.ZodType>(
    schema: S,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<z.infer<S>> {
    return json(schema, path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: signal ?? null,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  const client: ComputerClient = {
    status: (signal, options) =>
      json(ComputerStatus, options?.fresh ? `${ComputerRoutes.status}?fresh=1` : ComputerRoutes.status, {
        signal: signal ?? null,
      }),

    reconnect: (signal) => postJson(ComputerStatus, ComputerRoutes.reconnect, {}, signal),

    listTargets(options) {
      const qs = new URLSearchParams();
      if (options?.app) qs.set("app", options.app);
      if (options?.displayId !== undefined) qs.set("displayId", String(options.displayId));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(z.array(ComputerTarget), `${ComputerRoutes.targets}${suffix}`, {
        signal: options?.signal ?? null,
      });
    },

    displays: {
      async windows(displayId, signal) {
        const res = await json(
          z.object({ windows: z.array(ComputerDisplayWindow) }),
          ComputerRoutes.displayWindows(displayId),
          { signal: signal ?? null },
        );
        return res.windows;
      },
      moveWindow: (displayId, input, signal) =>
        postJson(ComputerMoveWindowResult, ComputerRoutes.displayMoveWindow(displayId), input, signal),
      launch: (displayId, input, signal) =>
        postJson(ComputerDisplayLaunchResult, ComputerRoutes.displayLaunch(displayId), input, signal),
      setCurtain: (displayId, active, signal) =>
        postJson(ComputerCurtainResult, ComputerRoutes.displayCurtain(displayId), { active }, signal),
    },

    listSessions: (signal) => json(z.array(ComputerSession), ComputerRoutes.sessions, { signal: signal ?? null }),

    getSession: (sessionId, signal) =>
      json(ComputerSession, ComputerRoutes.session(sessionId), { signal: signal ?? null }),

    openSession: async (targetId, opts = {}, signal) => {
      const { hostKey: _hostKey, ...options } = opts;
      const body = ComputerOpenSession.parse({ ...options, targetId });
      return postJson(ComputerSession, ComputerRoutes.sessions, body, signal);
    },

    updateSession: (sessionId, patch, signal) =>
      json(ComputerSession, ComputerRoutes.session(sessionId), {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: signal ?? null,
      }),

    resumeSession: (sessionId, signal) =>
      postJson(ComputerSession, ComputerRoutes.sessionResume(sessionId), {}, signal),

    async closeSession(sessionId, signal) {
      await deps.request(ComputerRoutes.session(sessionId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },

    takeControl: (sessionId, signal, options) =>
      postJson(
        ComputerInputLease,
        ComputerRoutes.lease(sessionId) + (options?.liveGesture ? "?liveGesture=1" : ""),
        {},
        signal,
      ),

    renewLease: (sessionId, leaseId, signal) =>
      postJson(ComputerInputLease, ComputerRoutes.leaseRenew(sessionId, leaseId), {}, signal),

    async releaseControl(sessionId, leaseId, signal) {
      await deps.request(ComputerRoutes.releaseLease(sessionId, leaseId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },

    emergencyStop: (sessionId = "all", reason, signal, requestId) =>
      postJson(
        ComputerEmergencyStopResult,
        ComputerRoutes.emergencyStop(sessionId),
        { ...(reason !== undefined ? { reason } : {}), ...(requestId !== undefined ? { requestId } : {}) },
        signal,
      ),

    inspect: (sessionId, opts = {}, signal) =>
      postJson(ComputerInspectResult, ComputerRoutes.inspect(sessionId), opts, signal),

    act: (sessionId, input, signal) => postJson(ComputerActResult, ComputerRoutes.act(sessionId), input, signal),

    input: (sessionId, body, signal) => {
      const direct = deps.getDirectBaseUrl?.() ?? currentBaseUrl();
      const loopback = deps.getRouteKind?.() !== "relay" && isLoopbackBaseUrl(direct);
      const payload =
        body.preserveHostPointer === undefined && loopback ? { ...body, preserveHostPointer: true } : body;
      return postJson(ComputerInputResult, ComputerRoutes.input(sessionId), payload, signal);
    },

    sendInput: (sessionId, body, signal) => {
      const direct = deps.getDirectBaseUrl?.() ?? currentBaseUrl();
      const loopback = deps.getRouteKind?.() !== "relay" && isLoopbackBaseUrl(direct);
      const payload =
        body.preserveHostPointer === undefined && loopback ? { ...body, preserveHostPointer: true } : body;
      return postJson(ComputerInputResult, ComputerRoutes.input(sessionId), payload, signal);
    },

    batch: (sessionId, steps, signal) =>
      postJson(ComputerBatchResult, ComputerRoutes.batch(sessionId), { steps }, signal, 65_000),

    script: (sessionId, code, opts = {}, signal) =>
      postJson(
        ComputerScriptResult,
        ComputerRoutes.script(sessionId),
        { code, ...opts },
        signal,
        Math.max(30_000, (opts.timeoutMs ?? 30_000) + 15_000),
      ),

    wait: (sessionId, opts, signal) =>
      postJson(
        ComputerWaitResult,
        ComputerRoutes.wait(sessionId),
        opts,
        signal,
        Math.max(30_000, (opts.timeoutMs ?? 15_000) + 15_000),
      ),

    handoff: (sessionId, input, signal) =>
      postJson(
        ComputerHandoffState,
        ComputerRoutes.handoff(sessionId),
        { reason: input.reason, kind: input.kind ?? "custom" },
        signal,
      ),

    resumeHandoff: (sessionId, input = {}, signal) =>
      postJson(ComputerSession, ComputerRoutes.handoffResume(sessionId), input, signal),

    cancelHandoff: (sessionId, input = {}, signal) =>
      postJson(ComputerSession, ComputerRoutes.handoffCancel(sessionId), input, signal),

    recordStart: (sessionId, opts = {}, signal) =>
      // Older Hosts strip unknown fields on "start". Make an explicit request fail closed there.
      postJson(
        ComputerRecordResult,
        ComputerRoutes.record(sessionId),
        {
          ...opts,
          action:
            opts.fps === undefined && opts.codec === undefined && opts.quality === undefined
              ? "start"
              : "startConfigured",
        },
        signal,
        35_000,
      ),

    recordStop: (sessionId, signal) =>
      postJson(ComputerRecordResult, ComputerRoutes.record(sessionId), { action: "stop" }, signal, 35_000),

    readClipboard: (sessionId, signal) =>
      json(ComputerClipboardReadResult, ComputerRoutes.clipboard(sessionId), { signal: signal ?? null }),

    writeClipboard: (sessionId, payload, signal) =>
      postJson(
        ComputerClipboardWriteResult,
        ComputerRoutes.clipboard(sessionId),
        typeof payload === "string" ? { text: payload } : payload,
        signal,
      ),

    uploadFile: (sessionId, input, signal) =>
      postJson(ComputerFileTransferRecord, ComputerRoutes.filesUpload(sessionId), input, signal, 180_000),

    async listFiles(sessionId, signal) {
      const res = await json(
        z.object({ files: z.array(ComputerFileTransferRecord) }),
        ComputerRoutes.filesRecent(sessionId),
        { signal: signal ?? null },
      );
      return res.files;
    },

    async listAudit(sessionId, opts, signal) {
      const qs = opts?.limit !== undefined ? `?limit=${encodeURIComponent(String(opts.limit))}` : "";
      const res = await json(
        z.object({ events: z.array(ComputerAuditEvent) }),
        `${ComputerRoutes.audit(sessionId)}${qs}`,
        { signal: signal ?? null },
      );
      return res.events;
    },

    respondApproval: (sessionId, input, signal) =>
      postJson(ComputerSession, ComputerRoutes.approvalRespond(sessionId), input, signal),

    attachBrowser: (sessionId, browserSessionId, signal) =>
      postJson(
        ComputerAttachBrowserResult,
        ComputerRoutes.attachBrowser(sessionId),
        browserSessionId ? { browserSessionId } : {},
        signal,
      ),

    upsertAnnotations: (sessionId, body, signal) =>
      postJson(
        ComputerLiveAnnotationsUpsertResult,
        ComputerRoutes.annotations(sessionId),
        ComputerLiveOverlayUpsertRequest.parse(body),
        signal,
      ),

    clearAnnotations: (sessionId, ids, signal) =>
      json(ComputerLiveAnnotationsClearResult, ComputerRoutes.annotations(sessionId), {
        method: "DELETE",
        ...(ids !== undefined ? { body: JSON.stringify({ ids }) } : {}),
        signal: signal ?? null,
      }),

    transferMode: (sessionId, req, signal) =>
      postJson(
        ComputerSession,
        ComputerRoutes.modeTransfer(sessionId),
        ComputerLiveModeTransferRequest.parse(req),
        signal,
      ),

    triggerBargeIn: (sessionId, reason, signal, speech) =>
      postJson(
        ComputerBargeInResult,
        ComputerRoutes.bargeIn(sessionId),
        { ...(reason !== undefined ? { reason } : {}), ...(reason === "vad_speech_onset" && speech ? { speech } : {}) },
        signal,
      ),

    getAiVisionFrame: (sessionId, opts, signal) => {
      const qs = opts?.maxEdge !== undefined ? `?maxEdge=${encodeURIComponent(String(opts.maxEdge))}` : "";
      return json(ComputerAiVisionFrameResult, `${ComputerRoutes.aiVisionFrame(sessionId)}${qs}`, {
        signal: signal ?? null,
      });
    },

    startLiveLoop: (sessionId, req = {}, signal) =>
      postJson(
        ComputerLiveRunnerStatus,
        ComputerRoutes.liveLoopStart(sessionId),
        ComputerLiveRunnerStartRequest.parse(req),
        signal,
        30_000,
      ),

    sendLiveInstruction: (sessionId, input, signal) =>
      postJson(
        ComputerLiveRunnerStatus,
        ComputerRoutes.liveLoopInstruction(sessionId),
        ComputerLiveInstruction.parse(input),
        signal,
      ),
    stopLiveLoop: (sessionId, signal) =>
      postJson(ComputerLiveRunnerStatus, ComputerRoutes.liveLoopStop(sessionId), {}, signal),

    getLiveLoopStatus: (sessionId, signal) =>
      json(ComputerLiveRunnerStatus, ComputerRoutes.liveLoopStatus(sessionId), { signal: signal ?? null }),

    getLiveCredentials: (signal) =>
      json(ComputerLiveCredentialsStatus, ComputerRoutes.liveCredentials, { signal: signal ?? null }),

    updateLiveCredentials: (patch, signal) =>
      json(ComputerLiveCredentialsStatus, ComputerRoutes.liveCredentials, {
        method: "PUT",
        body: JSON.stringify(ComputerLiveCredentialsUpdateRequest.parse(patch)),
        signal: signal ?? null,
      }),

    getLoopTelemetry: (opts, signal) => {
      const qs = new URLSearchParams();
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const basePath = opts?.sessionId ? ComputerRoutes.sessionTelemetry(opts.sessionId) : ComputerRoutes.telemetry;
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(ComputerLoopTelemetryQueryResult, `${basePath}${suffix}`, {
        signal: signal ?? null,
      });
    },

    recordLoopTelemetry: (sessionId, entry, signal) =>
      postJson(
        z.object({ ok: z.literal(true) }),
        ComputerRoutes.sessionTelemetry(sessionId),
        ComputerLoopTelemetryEntry.parse(entry),
        signal,
      ),

    getSettings: (signal) => json(ComputerSettings, ComputerRoutes.settings, { signal: signal ?? null }),

    updateSettings: (settings, signal) =>
      json(ComputerSettings, ComputerRoutes.settings, {
        method: "PUT",
        body: JSON.stringify(settings),
        signal: signal ?? null,
      }),

    connectStream(sessionId, callbacks, options = {}) {
      const lifetime = new AbortController();
      const parentSignal = options.signal;
      const onParentAbort = () => close();
      if (parentSignal) {
        if (parentSignal.aborted) lifetime.abort(parentSignal.reason);
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }

      const WsCtor = options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
      const RtcCtor =
        options.RTCPeerConnectionImpl ?? (typeof RTCPeerConnection !== "undefined" ? RTCPeerConnection : undefined);
      const lock = options.transportLock ?? "auto";
      const reconnectEnabled = options.reconnect ?? true;
      const iceBudgetMs = options.iceBudgetMs ?? 2_000;
      const relayReadTimeoutMs = options.readTimeoutMs ?? DEFAULT_RELAY_READ_TIMEOUT_MS;

      let activeTransport: ComputerActiveTransport | null = null;
      let activeRelayLite = false;
      let activeTeardown: (() => void) | null = null;
      let activeSendControl: ((env: ComputerControlEnvelope) => Promise<void>) | null = null;
      let activeSendPose: ((pose: CursorPoseBinary) => void) | null = null;
      let lastEpoch: number | null = null;
      let closed = lifetime.signal.aborted;
      let reconnectAttempt = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let streamRttMs: number | null = null;
      let probeTimer: ReturnType<typeof setInterval> | null = null;
      let probeId = 0;
      let completedProbe = 0;
      let directAttempt: AbortController | null = null;
      let publicDirect = false;
      let directAllowed = false;
      let mediaMode: "direct" | "turn" = "direct";
      let directRecovery: "available" | "pending" | "spent" = "spent";
      const heldInputs = new Set<string>();
      let notifyInputDrain: (() => void) | null = null;
      let routeChangePending = false;
      let pendingProbe: { id: number; startedAt: number; abort: AbortController } | null = null;
      type QueuedInput = {
        envelope: StreamInput;
        resolve(): void;
        reject(error: Error): void;
      };
      const MAX_IN_FLIGHT_RELIABLE_INPUTS = 12;
      const MAX_HTTP_CONTROL_BATCH = 16;
      const inputQueue: QueuedInput[] = [];
      let inputGen = 0;
      let inFlightInputs = 0;
      let inFlightPointerMoves = 0;
      let inFlightWheels = 0;
      let httpControlBatchSupported = true;
      let lastPresentedFrameSeq: number | undefined;
      let lastPresentedDecodeUs: number | undefined;
      const pendingInputReplies = new Map<number, { seq: number; finish(error?: Error): void }>();

      function inputsBusy(): boolean {
        return inFlightInputs > 0 || inputQueue.length > 0 || heldInputs.size > 0;
      }

      // Keep releases and receipts on the original sender. The existing upgrade
      // deadline bounds this wait, even if the viewer never releases a key.
      function waitForInputDrain(signal: AbortSignal): Promise<void> {
        const generation = inputGen;
        return new Promise((resolve, reject) => {
          const check = () => {
            const failed = signal.aborted || inputGen !== generation;
            if (!failed && inputsBusy()) return;
            signal.removeEventListener("abort", check);
            if (notifyInputDrain === check) notifyInputDrain = null;
            if (failed) reject(new Error("Media handoff interrupted"));
            else resolve();
          };
          notifyInputDrain = check;
          signal.addEventListener("abort", check, { once: true });
          check();
        });
      }

      function sameModifiers(a?: readonly string[], b?: readonly string[]): boolean {
        if (a === b) return true;
        if (!a?.length && !b?.length) return true;
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
      }

      function clearInputs(error: Error, preserveReleases = false): void {
        inputGen++;
        if (preserveReleases) {
          const kept: QueuedInput[] = [];
          for (const input of inputQueue.splice(0)) {
            if (isReleaseInputAction(input.envelope.action)) kept.push(input);
            else input.reject(error);
          }
          inputQueue.push(...kept);
          return;
        }
        heldInputs.clear();
        for (const input of inputQueue.splice(0)) input.reject(error);
        for (const reply of [...pendingInputReplies.values()]) {
          reply.finish(error);
        }
        pendingInputReplies.clear();
      }

      function drainInputs(): void {
        // Ordered reliable transports (Local WS, WebRTC DataChannel) pipeline up to 12
        // discrete inputs (keystrokes, clicks, pointer down/up, drags) while bounding
        // continuous `pointer_move` and `wheel` to 1 in-flight so bursts coalesce in
        // `inputQueue` instead of flooding WAN RTTs.
        // Over HTTP Relay, batch up to 16 coalesced ordered inputs per RTT via `control-batch` (T11).
        const isHttpSender = !activeSendControl || activeSendControl === sendHttpControl;
        if (isHttpSender && httpControlBatchSupported && inFlightInputs === 0 && inputQueue.length > 1) {
          const batch = inputQueue.splice(0, MAX_HTTP_CONTROL_BATCH);
          const gen = inputGen;
          inFlightInputs++;
          void sendHttpControlBatch(batch.map((b) => b.envelope))
            .then(
              (result) => {
                const bySeq = new Map(result.results.map((r) => [r.seq, r.outcome]));
                for (const item of batch) {
                  const outcome = bySeq.get(item.envelope.seq);
                  if (outcome?.ok) {
                    if (gen === inputGen) {
                      const a = item.envelope.action;
                      if (a.kind === "pointer_down") heldInputs.add(`pointer:${a.button}`);
                      if (a.kind === "pointer_up") heldInputs.delete(`pointer:${a.button}`);
                      if (a.kind === "key_down") heldInputs.add(`key:${a.code ?? a.key}`);
                      if (a.kind === "key_up") heldInputs.delete(`key:${a.code ?? a.key}`);
                    }
                    item.resolve();
                  } else {
                    const code = outcome && !outcome.ok ? outcome.code : "input_aborted";
                    const message = outcome && !outcome.ok ? outcome.message : "Computer control batch aborted";
                    const err = Object.assign(new Error(message), { code });
                    item.reject(err);
                    if (gen === inputGen) {
                      const lostAuthority =
                        code === "lease_inactive" || code === "input_unknown" || code === "target_lost";
                      if (item.envelope.action.kind !== "pointer_move" || lostAuthority) {
                        clearInputs(err, !lostAuthority);
                      }
                    }
                  }
                }
              },
              (error) => {
                const failure = error instanceof Error ? error : new Error(String(error));
                const status = "status" in failure ? Number((failure as { status?: unknown }).status) : undefined;
                if (status === 404 || status === 405) {
                  // Older Host without `control-batch`: disable batching and replay queued items sequentially.
                  httpControlBatchSupported = false;
                  inputQueue.unshift(...batch);
                  return;
                }
                for (const item of batch) item.reject(failure);
                if (gen === inputGen) clearInputs(failure, false);
              },
            )
            .finally(() => {
              inFlightInputs = Math.max(0, inFlightInputs - 1);
              if (inputQueue.length > 0 && !closed) drainInputs();
              notifyInputDrain?.();
              if (routeChangePending && !inputsBusy()) changeRoute();
            });
          return;
        }
        const maxConcurrency = !isHttpSender ? MAX_IN_FLIGHT_RELIABLE_INPUTS : 1;
        while (inFlightInputs < maxConcurrency && inputQueue.length > 0) {
          const head = inputQueue[0];
          if (!head) break;
          const headKind = head.envelope.action.kind;
          if (headKind === "pointer_move" && inFlightPointerMoves >= 1) break;
          if (headKind === "wheel" && inFlightWheels >= 1) break;
          const next = inputQueue.shift();
          if (!next) break;
          const gen = inputGen;
          const sender = activeSendControl ?? sendHttpControl;
          inFlightInputs++;
          if (headKind === "pointer_move") inFlightPointerMoves++;
          if (headKind === "wheel") inFlightWheels++;
          void sender(next.envelope)
            .then(
              () => {
                if (gen === inputGen) {
                  const a = next.envelope.action;
                  if (a.kind === "pointer_down") heldInputs.add(`pointer:${a.button}`);
                  if (a.kind === "pointer_up") heldInputs.delete(`pointer:${a.button}`);
                  if (a.kind === "key_down") heldInputs.add(`key:${a.code ?? a.key}`);
                  if (a.kind === "key_up") heldInputs.delete(`key:${a.code ?? a.key}`);
                }
                next.resolve();
              },
              (error) => {
                const failure = error instanceof Error ? error : new Error(String(error));
                next.reject(failure);
                if (gen !== inputGen) return;
                // Hover is advisory. A following click carries its own point and
                // can still execute when a hover was refused.
                const code = "code" in failure ? failure.code : undefined;
                const staleEpoch = code === "stale_epoch" || code === "stale_geometry_epoch";
                const lostAuthority = code === "lease_inactive" || code === "input_unknown" || code === "target_lost";
                if (next.envelope.action.kind !== "pointer_move" || lostAuthority || staleEpoch) {
                  // Always preserve queued `key_up`/`pointer_up` releases on transient or
                  // stale_epoch errors so remote buttons and keys never get stuck down.
                  clearInputs(failure, !lostAuthority);
                }
              },
            )
            .finally(() => {
              inFlightInputs = Math.max(0, inFlightInputs - 1);
              if (headKind === "pointer_move") inFlightPointerMoves = Math.max(0, inFlightPointerMoves - 1);
              if (headKind === "wheel") inFlightWheels = Math.max(0, inFlightWheels - 1);
              if (inputQueue.length > 0 && !closed) drainInputs();
              notifyInputDrain?.();
              if (routeChangePending && !inputsBusy()) changeRoute();
            });
        }
      }

      function queueInput(envelope: StreamInput): Promise<void> {
        const tail = inputQueue.at(-1);
        const previous = tail?.envelope.action;
        const next = envelope.action;
        if (
          tail &&
          previous?.kind === "pointer_move" &&
          // Never discard a drag move right before pointer_up (needed for live drag-and-drop / text selection).
          (next.kind === "pointer_move" ||
            next.kind === "click" ||
            next.kind === "drag" ||
            next.kind === "wheel" ||
            next.kind === "pointer_down") &&
          tail.envelope.leaseId === envelope.leaseId &&
          previous.geometryEpoch === next.geometryEpoch
        ) {
          inputQueue.pop()?.resolve();
        } else if (
          tail &&
          previous?.kind === "wheel" &&
          next.kind === "wheel" &&
          tail.envelope.leaseId === envelope.leaseId &&
          previous.geometryEpoch === next.geometryEpoch &&
          Math.abs(previous.nx - next.nx) < 0.03 &&
          Math.abs(previous.ny - next.ny) < 0.03 &&
          previous.smooth === next.smooth &&
          sameModifiers(previous.modifiers, next.modifiers) &&
          previous.dx * next.dx >= 0 &&
          previous.dy * next.dy >= 0 &&
          Math.abs(previous.dx) > Math.abs(previous.dy) === Math.abs(next.dx) > Math.abs(next.dy) &&
          Math.max(Math.abs(previous.dx + next.dx), Math.abs(previous.dy + next.dy)) <= MAX_BATCHED_WHEEL_DELTA
        ) {
          inputQueue.pop()?.resolve();
          envelope = { ...envelope, action: { ...next, dx: previous.dx + next.dx, dy: previous.dy + next.dy } };
        }
        const isRelease = isReleaseInputAction(next);
        if (inputQueue.length >= MAX_QUEUED_INPUTS) {
          // Make room by evicting an advisory pointer_move before ever dropping input;
          // key_up/pointer_up releases bypass the soft cap so remote keys/buttons never stick down.
          const evictIdx = inputQueue.findIndex((item) => item.envelope.action.kind === "pointer_move");
          if (evictIdx >= 0) {
            inputQueue.splice(evictIdx, 1)[0]?.resolve();
          } else if (!isRelease || inputQueue.length >= MAX_QUEUED_INPUTS + 16) {
            return Promise.reject(new Error("Computer input is backed up"));
          }
        }
        return new Promise((resolve, reject) => {
          inputQueue.push({ envelope, resolve, reject });
          drainInputs();
        });
      }

      async function sendOnReliableChannel(
        env: ComputerControlEnvelope,
        bufferedBytes: number,
        send: () => void,
      ): Promise<void> {
        // These transports resolve writes at enqueue time. Keep stale microphone
        // audio out of a congested control channel, but always allow close/stop.
        if (env.type === "live.audio.input" && bufferedBytes + env.pcm16.length > 16 * 1024) {
          throw new Error("Live audio send buffer is full");
        }
        if (env.type !== "input") {
          send();
          return;
        }
        return new Promise((resolve, reject) => {
          let settled = false;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            pendingInputReplies.delete(env.seq);
            if (error) reject(error);
            else resolve();
          };
          const timer = setTimeout(
            () => finish(new Error("Computer did not acknowledge input")),
            INPUT_REPLY_TIMEOUT_MS,
          );
          pendingInputReplies.set(env.seq, { seq: env.seq, finish });
          try {
            send();
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }

      function receiveInputResult(result: StreamInputResult): void {
        const entry = pendingInputReplies.get(result.seq);
        if (!entry) return;
        const outcome = result.outcome;
        entry.finish(outcome.ok ? undefined : Object.assign(new Error(outcome.message), { code: outcome.code }));
      }

      function setStreamRtt(sampleMs: number | null): void {
        if (sampleMs === streamRttMs) return;
        streamRttMs = sampleMs;
        callbacks.onRttChange?.(streamRttMs);
      }

      let missedProbes = 0;

      function receiveProbe(id: number): void {
        if (pendingProbe?.id !== id) return;
        const elapsed = performance.now() - pendingProbe.startedAt;
        pendingProbe = null;
        missedProbes = 0;
        completedProbe = id;
        if (elapsed < STREAM_PROBE_INTERVAL_MS) setStreamRtt(Math.round(elapsed));
        else setStreamRtt(null);
      }

      function startRttProbes(
        send: (env: Extract<ComputerControlEnvelope, { type: "stream.ping" }>, signal: AbortSignal) => Promise<void>,
      ): void {
        missedProbes = 0;
        const probe = () => {
          if (pendingProbe) {
            pendingProbe.abort.abort();
            pendingProbe = null;
            setStreamRtt(null);
            missedProbes++;
            if (missedProbes >= 2 && !closed && activeTransport !== "relay_abr") {
              scheduleReconnect("probe_timeout", true);
              return;
            }
          }
          const id = ++probeId;
          const abort = new AbortController();
          pendingProbe = { id, startedAt: performance.now(), abort };
          void send({ type: "stream.ping", id }, abort.signal).catch(() => {
            if (pendingProbe?.id !== id) return;
            pendingProbe = null;
            setStreamRtt(null);
          });
        };
        probeTimer = setInterval(probe, STREAM_PROBE_INTERVAL_MS);
        probe();
      }

      function stopRttProbes(): void {
        if (probeTimer !== null) clearInterval(probeTimer);
        probeTimer = null;
        pendingProbe?.abort.abort();
        pendingProbe = null;
        setStreamRtt(null);
      }

      function handleControlJson(rawText: string): void {
        if (closed || !rawText) return;
        try {
          const raw = JSON.parse(rawText) as Record<string, unknown> | null;
          if (!raw || typeof raw !== "object") return;
          if (raw.type === "keepalive" || raw.type === "ping") return;
          if (raw.type === "stream.relay_lite") {
            activeRelayLite = raw.active !== false;
            callbacks.onRelayLite?.({
              active: activeRelayLite,
              maxFps: typeof raw.maxFps === "number" && Number.isFinite(raw.maxFps) ? raw.maxFps : 0.5,
              audioMuted: raw.audioMuted !== false,
            });
            return;
          }
          const parsed = ComputerControlEnvelope.safeParse(raw);
          if (!parsed.success) return;
          if (parsed.data.type === "input.result") {
            receiveInputResult(parsed.data);
            return;
          }
          if (parsed.data.type === "stream.pong") {
            receiveProbe(parsed.data.id);
            return;
          }
          if (parsed.data.type === "cursor.pose") {
            callbacks.onPose?.(parsed.data);
          } else if (parsed.data.type === "stream.stats") {
            if (parsed.data.geometryEpoch !== lastEpoch) {
              lastEpoch = parsed.data.geometryEpoch;
              callbacks.onGeometryEpoch?.(parsed.data.geometryEpoch);
            }
            callbacks.onStats?.({
              fps: parsed.data.fps,
              encodeUs: parsed.data.encodeUs,
              bitrateBps: parsed.data.bitrateBps,
              geometryEpoch: parsed.data.geometryEpoch,
              droppedFrames: parsed.data.droppedFrames,
              idlePaused: parsed.data.idlePaused,
              ...(parsed.data.pipeline && { pipeline: parsed.data.pipeline }),
              rttMs: streamRttMs,
              transport: activeTransport,
            });
          }
          callbacks.onControl?.(parsed.data);
        } catch {
          // Ignore malformed control packet
        }
      }

      function emitPacket(packetType: number, payload: Uint8Array, owned = false): number | undefined {
        if (payload.byteLength === 0) return; // Ignore zero-length keepalive frames
        if (packetType === COMPUTER_STREAM_PACKET_MEDIA) {
          if (payload.byteLength < COMPUTER_FRAME_HEADER_BYTES) return;
          const meta = decodeComputerFrameHeaderAny(payload);
          if (!meta) return;
          const headerBytes = meta.version === 2 ? COMPUTER_FRAME_HEADER_BYTES_V2 : COMPUTER_FRAME_HEADER_BYTES;
          if (meta.geometryEpoch !== lastEpoch) {
            lastEpoch = meta.geometryEpoch;
            callbacks.onGeometryEpoch?.(meta.geometryEpoch);
          }
          const mediaPayload = payload.subarray(headerBytes, headerBytes + meta.payloadLen);
          if (mediaPayload.byteLength !== meta.payloadLen) return;
          reconnectAttempt = 0;
          callbacks.onFrame({ meta, payload: mediaPayload, ...(owned && { transferable: true }) });
          return meta.frameSeq;
        }
        if (packetType === COMPUTER_STREAM_PACKET_CURSOR_POSE) {
          const pose = decodeCursorPoseBinary(payload);
          if (pose) callbacks.onPose?.(pose);
          return;
        }
        if (packetType === COMPUTER_STREAM_PACKET_AUDIO) {
          const audio = decodeComputerAudioFrame(payload);
          if (audio) callbacks.onAudio?.(audio);
          return;
        }
        if (packetType === COMPUTER_STREAM_PACKET_CONTROL) {
          handleControlJson(textDecoder.decode(payload));
        }
      }

      function handleWirePacketBuffer(data: Uint8Array, owned = false): number | undefined {
        const packet = decodeComputerStreamPacket(data);
        if (packet) {
          return emitPacket(packet.packetType, packet.payload, owned && packet.byteLength === data.byteLength);
        }
        // Ignore lightweight keepalive packet headers (e.g. 0x00 / 0x05)
        if (data.byteLength >= COMPUTER_STREAM_PACKET_HEADER_BYTES) {
          const rawType = data[0];
          if (rawType === 0x00 || rawType === 0x05) return;
        }
        // Raw RMC2 frame fallback
        const meta = decodeComputerFrameHeaderAny(data);
        if (meta) {
          return emitPacket(COMPUTER_STREAM_PACKET_MEDIA, data, owned);
        }
      }

      async function sendHttpControlBatch(
        items: StreamInput[],
        signal = lifetime.signal,
      ): Promise<ComputerControlBatchResult> {
        const bodyItems = items.map((env) => ({
          seq: env.seq,
          leaseId: env.leaseId,
          ...(env.preserveHostPointer !== undefined ? { preserveHostPointer: env.preserveHostPointer } : {}),
          action: env.action,
        }));
        const response = await deps.request(ComputerRoutes.controlBatch(sessionId), {
          method: "POST",
          body: JSON.stringify({ items: bodyItems }),
          signal,
          retry: false,
        });
        const res: unknown = await response.json();
        return ComputerControlBatchResult.parse(res);
      }

      async function sendHttpControl(env: ComputerControlEnvelope, signal = lifetime.signal): Promise<void> {
        const response = await deps.request(ComputerRoutes.control(sessionId), {
          method: "POST",
          body: JSON.stringify(env),
          signal,
          retry: false,
        });
        const res: unknown = await response.json();
        const parsed = ComputerControlEnvelope.safeParse(res);
        if (parsed.success) {
          if (parsed.data.type === "stream.pong") receiveProbe(parsed.data.id);
          else callbacks.onControl?.(parsed.data);
        }
      }

      function openWebSocketWithTimeout(
        url: string,
        protocols: string[],
        signal: AbortSignal,
        timeoutMs: number,
      ): Promise<WebSocket> {
        if (!WsCtor) return Promise.reject(new Error("WebSocket is not available in this environment"));
        return new Promise<WebSocket>((resolve, reject) => {
          if (signal.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          const ws = new WsCtor(url, protocols);
          ws.binaryType = "arraybuffer";
          let settled = false;
          const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
              ws.close();
            } catch {
              // ignore
            }
            reject(new Error("WebSocket stream connection timed out"));
          }, timeoutMs);
          const cleanup = () => {
            clearTimeout(timeout);
            ws.removeEventListener("open", onOpen);
            ws.removeEventListener("error", onError);
            ws.removeEventListener("close", onEarlyClose);
            signal.removeEventListener("abort", onAbort);
          };
          const onOpen = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(ws);
          };
          const onError = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("WebSocket stream connection failed"));
          };
          const onEarlyClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("WebSocket stream closed before opening"));
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
              ws.close();
            } catch {
              // ignore
            }
            reject(new DOMException("Aborted", "AbortError"));
          };
          ws.addEventListener("open", onOpen);
          ws.addEventListener("error", onError);
          ws.addEventListener("close", onEarlyClose);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }

      function filterEligibleDirectCandidates(
        candidates: readonly ComputerDirectMediaCandidate[] | undefined,
      ): ComputerDirectMediaCandidate[] {
        if (!candidates?.length) return [];
        const pageProtocol =
          typeof globalThis.location === "object" && typeof globalThis.location?.protocol === "string"
            ? globalThis.location.protocol
            : "";
        const isHttpsPage = pageProtocol === "https:";
        const rank = (kind: ComputerDirectMediaCandidate["kind"]) => (kind === "loopback" ? 0 : kind === "lan" ? 1 : 2);
        return [...candidates]
          .filter((c) => {
            // Browsers block ws:// from https:// pages except loopback (RFC / secure context rule).
            if (isHttpsPage && c.url.startsWith("ws://") && c.kind !== "loopback") return false;
            return true;
          })
          .sort((a, b) => rank(a.kind) - rank(b.kind));
      }

      async function connectLocalWs(signal: AbortSignal, base: URL): Promise<void> {
        if (!WsCtor) throw new Error("WebSocket is not available in this environment");
        const routeKind = deps.getRouteKind?.() ?? null;
        const ticket = await postJson(ComputerStreamTicket, ComputerRoutes.streamTicket(sessionId), {}, signal);
        if (signal.aborted) return;

        const wantFlow =
          Boolean(options.getPlaybackFpsLimit) ||
          routeKind === "lan" ||
          routeKind === "tailscale" ||
          !isLoopbackHostname(base.hostname);
        const directProtocols = [
          COMPUTER_WS_FLOW_PROTOCOL_V2,
          COMPUTER_WS_FLOW_PROTOCOL,
          "ramulus-computer-v2",
          `ramulus-stream-ticket.${ticket.ticket}`,
        ];
        const fallbackProtocols = [
          ...(wantFlow ? [COMPUTER_WS_FLOW_PROTOCOL] : []),
          "ramulus-computer-v2",
          `ramulus-stream-ticket.${ticket.ticket}`,
        ];

        const eligibleDirect = filterEligibleDirectCandidates(ticket.directCandidates);
        let ws: WebSocket | null = null;

        // Race eligible Rust Direct WS candidates concurrently (1500ms budget); first open wins,
        // slower sockets are closed cleanly, and any HTTPS/firewall failure falls back seamlessly.
        if (eligibleDirect.length > 0) {
          const raceAbort = new AbortController();
          const onOuterAbort = () => raceAbort.abort();
          signal.addEventListener("abort", onOuterAbort, { once: true });
          const raceTimeoutMs = Math.min(iceBudgetMs, 1_500);
          try {
            ws = await Promise.any(
              eligibleDirect.map((cand) =>
                openWebSocketWithTimeout(cand.url, directProtocols, raceAbort.signal, raceTimeoutMs).then((opened) => {
                  if (raceAbort.signal.aborted) {
                    try {
                      opened.close();
                    } catch {
                      // ignore
                    }
                    throw new Error("Lost direct candidate race");
                  }
                  raceAbort.abort();
                  return opened;
                }),
              ),
            );
          } catch {
            ws = null;
          } finally {
            signal.removeEventListener("abort", onOuterAbort);
          }
        }

        if (!ws) {
          if (signal.aborted) return;
          const fallbackUrl = viewerSocketUrl(base, ticket.fallbackWsPath ?? ticket.wsPath).toString();
          ws = await openWebSocketWithTimeout(fallbackUrl, fallbackProtocols, signal, iceBudgetMs);
        }

        if (signal.aborted) {
          ws.close();
          return;
        }

        const socket = ws;
        lastPresentedFrameSeq = undefined;
        lastPresentedDecodeUs = undefined;
        activeTransport = "local_ws";

        const sendWsControl = (env: ComputerControlEnvelope) =>
          socket.send(
            encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CONTROL, textEncoder.encode(JSON.stringify(env))),
          );
        activeSendControl = async (env) => {
          if (socket.readyState === 1) {
            await sendOnReliableChannel(env, socket.bufferedAmount, () => sendWsControl(env));
          } else {
            await sendHttpControl(env);
          }
        };
        activeSendPose = (pose) => {
          if (socket.readyState === 1) {
            try {
              socket.send(encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CURSOR_POSE, encodeCursorPoseBinary(pose)));
            } catch {
              // Socket closed concurrently; onWsClose handles recovery.
            }
          }
        };

        let ackTimer: ReturnType<typeof setTimeout> | null = null;
        let receivedSinceAck = 0;
        let pendingAck: number | undefined;
        const isFlowV2 = socket.protocol === COMPUTER_WS_FLOW_PROTOCOL_V2;
        const isFlowV1 = socket.protocol === COMPUTER_WS_FLOW_PROTOCOL;
        const flushAck = () => {
          if (ackTimer !== null) clearTimeout(ackTimer);
          ackTimer = null;
          const frameSeq = pendingAck;
          pendingAck = undefined;
          receivedSinceAck = 0;
          if (frameSeq === undefined || closed || socket.readyState !== 1) return;
          try {
            const refresh = options.getPlaybackFpsLimit?.();
            const payload = isFlowV2
              ? {
                  type: "frame_ack",
                  frameSeq,
                  ...(lastPresentedFrameSeq !== undefined ? { presentedFrameSeq: lastPresentedFrameSeq } : {}),
                  ...(lastPresentedDecodeUs !== undefined ? { decodeUs: lastPresentedDecodeUs } : {}),
                  // The native bandwidth controller consumes displayHz and retains it until updated.
                  displayHz: refresh,
                }
              : {
                  type: "stream.frame_ack",
                  frameSeq,
                  playbackFpsLimit: refresh === 120 ? undefined : refresh,
                };
            socket.send(
              encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CONTROL, textEncoder.encode(JSON.stringify(payload))),
            );
          } catch {
            // Socket closed concurrently; onWsClose handles recovery.
          }
        };
        const acknowledge = (frameSeq: number | undefined) => {
          if (closed || frameSeq === undefined || (!isFlowV1 && !isFlowV2)) return;
          pendingAck = frameSeq;
          receivedSinceAck++;
          if (receivedSinceAck >= 2) flushAck();
          else if (ackTimer === null) ackTimer = setTimeout(flushAck, 16);
        };

        const onMessage = (event: MessageEvent) => {
          if (typeof event.data === "string") {
            handleControlJson(event.data);
            return;
          }
          if (event.data instanceof ArrayBuffer) {
            acknowledge(handleWirePacketBuffer(new Uint8Array(event.data), true));
          } else if (ArrayBuffer.isView(event.data)) {
            acknowledge(
              handleWirePacketBuffer(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)),
            );
          }
        };
        const onWsClose = (ev: CloseEvent) => {
          if (closed) return;
          const reason = ev.reason?.trim() || "";
          if (isTerminalStreamCloseCode(ev.code)) {
            terminateWithError(new Error(reason || "Computer stream closed"));
            return;
          }
          if ((ev.code >= 4000 && ev.code < 5000) || ev.code === 1012) {
            callbacks.onError?.(new Error(reason || "Computer stream disconnected"));
          }
          scheduleReconnect(reason || "reconnecting");
        };
        const onWsError = () => {
          callbacks.onError?.(new Error("Computer WebSocket stream error"));
        };
        socket.addEventListener("message", onMessage);
        socket.addEventListener("close", onWsClose);
        socket.addEventListener("error", onWsError);
        activeTeardown = () => {
          if (ackTimer !== null) clearTimeout(ackTimer);
          socket.removeEventListener("message", onMessage);
          socket.removeEventListener("close", onWsClose);
          socket.removeEventListener("error", onWsError);
          try {
            socket.close();
          } catch {
            // ignore
          }
        };

        callbacks.onTransportChange?.("local_ws");
        if (!closed) {
          startRttProbes(async (env) => {
            if (socket.readyState === 1) sendWsControl(env);
          });
        }
        // A shared capture may already be running when this viewer joins.
        void activeSendControl?.({ type: "stream.request_idr", reason: "reconnect" }).catch(() => {});
      }

      async function connectWebRtc(
        signal: AbortSignal,
        upgrade?: {
          directTicket: string;
          controller: AbortController;
          device?: ComputerTurnCredentials;
          expiresAt?: number;
        },
      ): Promise<void> {
        if (!RtcCtor) throw new Error("RTCPeerConnection is unavailable");
        const initialInputGeneration = inputGen;
        signal.throwIfAborted();
        const pc = new RtcCtor(
          upgrade?.device
            ? { iceTransportPolicy: "relay", iceServers: [upgrade.device] }
            : { iceServers: upgrade ? [{ urls: COMPUTER_DIRECT_STUN_URL }] : [] },
        );
        pc.addTransceiver("video", { direction: "recvonly" });
        try {
          pc.addTransceiver("audio", { direction: "recvonly" });
        } catch {
          // Some mock or restricted RTCPeerConnection implementations only advertise video
        }
        const controlDc = pc.createDataChannel("control", { ordered: true });
        const telemetryDc = pc.createDataChannel("telemetry", { ordered: false, maxRetransmits: 0 });
        const detailDc = pc.createDataChannel("detail", { ordered: true });
        telemetryDc.binaryType = "arraybuffer";
        controlDc.binaryType = "arraybuffer";
        detailDc.binaryType = "arraybuffer";

        let iceTimer: ReturnType<typeof setTimeout> | null = null;
        let onIceCheck: (() => void) | null = null;
        let onIceAbort: (() => void) | null = null;
        const cleanupIce = () => {
          if (iceTimer !== null) {
            clearTimeout(iceTimer);
            iceTimer = null;
          }
          if (onIceCheck) {
            pc.removeEventListener("iceconnectionstatechange", onIceCheck);
            onIceCheck = null;
          }
          if (onIceAbort) {
            signal.removeEventListener("abort", onIceAbort);
            onIceAbort = null;
          }
        };

        const pendingTrack: { event?: RTCTrackEvent } = {};
        const pendingAudioTracks: RTCTrackEvent[] = [];
        let notifyTrack: (() => void) | undefined;
        const onTrack = (ev: RTCTrackEvent) => {
          if (activeTransport === "webrtc") {
            reconnectAttempt = 0;
            callbacks.onTrack?.(ev.track, ev.streams?.[0]);
          } else if (ev.track.kind === "audio") {
            pendingAudioTracks.push(ev);
          } else {
            pendingTrack.event = ev;
            notifyTrack?.();
          }
        };
        let remotePeerId: string | null = null;
        const pendingLocalCandidates: RTCIceCandidateInit[] = [];
        const sendLocalCandidate = (peerId: string, candidate: RTCIceCandidateInit) => {
          void deps
            .request(ComputerRoutes.webrtcIce(sessionId), {
              method: "POST",
              body: JSON.stringify({ peerId, candidate }),
              signal: signal,
            })
            .catch(() => {});
        };
        // Attach icecandidate listener BEFORE setLocalDescription() so early local ICE candidates are never dropped.
        const onIceCandidate = (ev: RTCPeerConnectionIceEvent) => {
          if (!ev.candidate || signal.aborted) return;
          const serialized =
            typeof ev.candidate.toJSON === "function" ? ev.candidate.toJSON() : (ev.candidate as RTCIceCandidateInit);
          if (!remotePeerId) {
            pendingLocalCandidates.push(serialized);
            return;
          }
          sendLocalCandidate(remotePeerId, serialized);
        };
        pc.addEventListener("track", onTrack);
        pc.addEventListener("icecandidate", onIceCandidate);

        let disposed = false;
        const disposePeer = () => {
          if (disposed) return;
          disposed = true;
          signal.removeEventListener("abort", disposePeer);
          onIceAbort?.();
          cleanupIce();
          pendingLocalCandidates.length = 0;
          pc.removeEventListener("track", onTrack);
          pc.removeEventListener("icecandidate", onIceCandidate);
          try {
            controlDc.close();
          } catch {
            // ignore
          }
          try {
            telemetryDc.close();
          } catch {
            // ignore
          }
          try {
            detailDc.close();
          } catch {
            // ignore
          }
          try {
            pc.close();
          } catch {
            // ignore
          }
        };

        try {
          if (signal.aborted) {
            disposePeer();
            return;
          }
          signal.addEventListener("abort", disposePeer, { once: true });
          const offer = await pc.createOffer();
          if (signal.aborted) {
            disposePeer();
            return;
          }
          await pc.setLocalDescription(offer);
          if (signal.aborted) {
            disposePeer();
            return;
          }

          const reply = await postJson(
            ComputerWebRtcOfferReply,
            ComputerRoutes.webrtcOffer(sessionId),
            { sdp: offer.sdp, type: "offer", ...(upgrade && { directTicket: upgrade.directTicket }) },
            signal,
          );
          if (signal.aborted) {
            disposePeer();
            return;
          }
          remotePeerId = reply.peerId;
          for (const queued of pendingLocalCandidates.splice(0)) {
            sendLocalCandidate(reply.peerId, queued);
          }

          const iceReady = new Promise<void>((resolve, reject) => {
            if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
              resolve();
              return;
            }
            if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
              reject(new Error(`WebRTC ICE ${pc.iceConnectionState}`));
              return;
            }
            const settle = (err?: Error) => {
              cleanupIce();
              if (err) reject(err);
              else resolve();
            };
            // A consented public path can finish ICE in the background while HTTP
            // is usable. Foreground LAN negotiation keeps its short fallback budget.
            const budget = upgrade && !upgrade.device && options.iceBudgetMs === undefined ? 5_000 : iceBudgetMs;
            iceTimer = setTimeout(() => settle(new Error("WebRTC ICE timeout")), budget);
            onIceCheck = () => {
              if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
                settle();
              } else if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
                settle(new Error(`WebRTC ICE ${pc.iceConnectionState}`));
              }
            };
            onIceAbort = () => settle(new DOMException("Aborted", "AbortError"));
            pc.addEventListener("iceconnectionstatechange", onIceCheck);
            signal.addEventListener("abort", onIceAbort, { once: true });
          });
          // Prevent unhandled rejection if an intermediate step throws before `await iceReady`.
          iceReady.catch(() => {});

          await pc.setRemoteDescription({ type: "answer", sdp: reply.sdp });
          if (reply.candidates) {
            for (const cand of reply.candidates) {
              if (signal.aborted) break;
              await pc
                .addIceCandidate({
                  candidate: cand.candidate,
                  ...(cand.sdpMid !== undefined ? { sdpMid: cand.sdpMid } : {}),
                  ...(cand.sdpMLineIndex !== undefined ? { sdpMLineIndex: cand.sdpMLineIndex } : {}),
                })
                .catch(() => {});
            }
          }

          await iceReady;
          if (upgrade || options.prepareVideoTrack) {
            const prepare = options.prepareVideoTrack;
            if (!prepare) throw new Error("Video warmup unavailable");
            const warmup = new AbortController();
            const readySignal = AbortSignal.any([signal, warmup.signal]);
            const deadline = upgrade
              ? undefined
              : setTimeout(() => warmup.abort(new Error("WebRTC first frame timeout")), iceBudgetMs);
            try {
              readySignal.throwIfAborted();
              if (!pendingTrack.event)
                await new Promise<void>((resolve, reject) => {
                  const cancel = () => reject(readySignal.reason);
                  readySignal.addEventListener("abort", cancel, { once: true });
                  notifyTrack = () => {
                    readySignal.removeEventListener("abort", cancel);
                    resolve();
                  };
                });
              readySignal.throwIfAborted();
              const next = pendingTrack.event;
              if (!next) throw new Error("Video track unavailable");
              const readyControl = new Promise<void>((resolve, reject) => {
                const finish = () => {
                  readySignal.removeEventListener("abort", finish);
                  controlDc.removeEventListener("open", finish);
                  controlDc.removeEventListener("close", finish);
                  if (readySignal.aborted || controlDc.readyState !== "open") {
                    reject(new Error("Control channel unavailable"));
                    return;
                  }
                  try {
                    controlDc.send(JSON.stringify({ type: "stream.request_idr", reason: "reconnect" }));
                    resolve();
                  } catch (error) {
                    reject(error);
                  }
                };
                if (controlDc.readyState !== "connecting") return finish();
                readySignal.addEventListener("abort", finish, { once: true });
                controlDc.addEventListener("open", finish);
                controlDc.addEventListener("close", finish);
              });
              const cancelled = new Promise<never>((_resolve, reject) => {
                readySignal.addEventListener("abort", () => reject(readySignal.reason), { once: true });
              });
              const presented = Promise.resolve().then(() => prepare(next.track, readySignal));
              await Promise.race([Promise.all([readyControl, presented]), cancelled]);
              readySignal.throwIfAborted();
              if (next.track.readyState === "ended" || controlDc.readyState !== "open")
                throw new Error("WebRTC media unavailable");
            } finally {
              clearTimeout(deadline);
              notifyTrack = undefined;
              warmup.abort();
            }
          }
          if (upgrade) {
            if (inputsBusy()) await waitForInputDrain(signal);
            signal.throwIfAborted();
            // Never strand a receipt or transfer a held key or button to a different sender.
            if (
              activeTransport !== "relay_abr" ||
              deps.getRouteKind?.() !== "relay" ||
              initialInputGeneration !== inputGen ||
              inputsBusy() ||
              pendingTrack.event?.track.readyState === "ended" ||
              controlDc.readyState !== "open" ||
              pc.connectionState === "disconnected" ||
              pc.connectionState === "failed" ||
              pc.connectionState === "closed"
            )
              throw new Error("Media switch deferred");
            directAttempt = null;
            stopRttProbes();
            activeTeardown?.();
            activeRelayLite = false;
            publicDirect = true;
          }
        } catch (err) {
          disposePeer();
          throw err;
        }

        if (signal.aborted) {
          disposePeer();
          return;
        }

        activeTransport = "webrtc";

        const handleDcMessage = (ev: MessageEvent) => {
          if (typeof ev.data === "string") {
            handleControlJson(ev.data);
          } else if (ev.data instanceof ArrayBuffer) {
            const bytes = new Uint8Array(ev.data);
            const pose = decodeCursorPoseBinary(bytes);
            if (pose) callbacks.onPose?.(pose);
            else handleWirePacketBuffer(bytes);
          }
        };
        const handleDetailDcMessage = (ev: MessageEvent) => {
          if (!(ev.data instanceof ArrayBuffer)) return;
          const bytes = new Uint8Array(ev.data);
          const meta = decodeComputerFrameHeaderAny(bytes);
          if (meta) {
            const headerBytes = meta.version === 2 ? COMPUTER_FRAME_HEADER_BYTES_V2 : COMPUTER_FRAME_HEADER_BYTES;
            if (bytes.byteLength >= headerBytes + meta.payloadLen) {
              callbacks.onFrame({
                meta,
                payload: bytes.subarray(headerBytes, headerBytes + meta.payloadLen),
              });
              return;
            }
          }
          handleWirePacketBuffer(bytes);
        };
        controlDc.addEventListener("message", handleDcMessage);
        telemetryDc.addEventListener("message", handleDcMessage);
        detailDc.addEventListener("message", handleDetailDcMessage);

        activeSendControl = async (env) => {
          if (controlDc.readyState === "open") {
            await sendOnReliableChannel(env, controlDc.bufferedAmount, () => controlDc.send(JSON.stringify(env)));
          } else {
            await sendHttpControl(env);
          }
        };
        activeSendPose = (pose) => {
          if (telemetryDc.readyState === "open") {
            try {
              telemetryDc.send(encodeCursorPoseBinary(pose));
            } catch {
              // DataChannel closing concurrently
            }
          }
        };

        let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
        const clearDisconnectTimer = () => {
          if (disconnectTimer !== null) {
            clearTimeout(disconnectTimer);
            disconnectTimer = null;
          }
        };
        const onControlOpen = () => {
          if (closed || activeTransport !== "webrtc") return;
          try {
            controlDc.send(JSON.stringify({ type: "stream.request_idr", reason: "reconnect" }));
          } catch {
            // ignore
          }
          if (probeTimer !== null && pendingProbe === null) {
            stopRttProbes();
            startRttProbes(async (env) => {
              if (controlDc.readyState === "open") controlDc.send(JSON.stringify(env));
            });
          }
        };
        controlDc.addEventListener("open", onControlOpen);

        const onStateChange = () => {
          if (closed) return;
          if (pc.connectionState === "failed" || pc.connectionState === "closed") {
            clearDisconnectTimer();
            scheduleReconnect("reconnecting", pc.connectionState === "failed");
          } else if (pc.connectionState === "disconnected") {
            if (disconnectTimer === null) {
              disconnectTimer = setTimeout(() => {
                disconnectTimer = null;
                if (!closed && pc.connectionState !== "connected") scheduleReconnect("reconnecting", true);
              }, WEBRTC_DISCONNECT_GRACE_MS);
            }
          } else if (pc.connectionState === "connected") {
            clearDisconnectTimer();
          }
        };
        pc.addEventListener("connectionstatechange", onStateChange);
        const expiry = upgrade?.expiresAt
          ? setTimeout(() => scheduleReconnect(), Math.max(0, upgrade.expiresAt - Date.now() - 1000))
          : undefined;
        activeTeardown = () => {
          clearDisconnectTimer();
          controlDc.removeEventListener("open", onControlOpen);
          pc.removeEventListener("connectionstatechange", onStateChange);
          clearTimeout(expiry);
          controlDc.removeEventListener("message", handleDcMessage);
          telemetryDc.removeEventListener("message", handleDcMessage);
          detailDc.removeEventListener("message", handleDetailDcMessage);
          disposePeer();
          upgrade?.controller.abort();
        };
        if (upgrade) callbacks.onDirectState?.("connected", mediaMode);
        if (closed || signal.aborted) return;
        callbacks.onTransportChange?.("webrtc");
        if (!closed) {
          startRttProbes(async (env) => {
            if (controlDc.readyState === "open") controlDc.send(JSON.stringify(env));
          });
          if (!options.prepareVideoTrack && controlDc.readyState === "open") {
            void activeSendControl?.({ type: "stream.request_idr", reason: "reconnect" }).catch(() => {});
          }
        }
        if (pendingTrack.event) {
          reconnectAttempt = 0;
          const { track, streams } = pendingTrack.event;
          callbacks.onTrack?.(track, streams?.[0]);
        }
        for (const audioEv of pendingAudioTracks.splice(0)) {
          callbacks.onTrack?.(audioEv.track, audioEv.streams?.[0]);
        }
        // Handle connection state transitions that happened between ICE connect and listener registration.
        onStateChange();
      }

      // Keep HTTP serving media and control until the candidate has delivered a decodable frame.
      function tryDirectMedia(): void {
        const recovering = directRecovery === "pending";
        if (directAllowed && !publicDirect && globalThis.document?.visibilityState === "hidden") {
          setMediaUpgrade(mediaMode, false);
          return;
        }
        if (
          !directAllowed ||
          directAttempt ||
          closed ||
          activeTransport !== "relay_abr" ||
          !RtcCtor ||
          !options.prepareVideoTrack ||
          lock === "relay_abr" ||
          lock === "local_ws" ||
          deps.getRouteKind?.() !== "relay"
        )
          return;
        const attempt = new AbortController();
        directAttempt = attempt;
        const managed = mediaMode === "turn";
        if (recovering) directRecovery = "spent";
        else callbacks.onDirectState?.("connecting", mediaMode);
        if (attempt.signal.aborted) return;
        const fallback = () => {
          if (directAttempt !== attempt) return;
          directAttempt = null;
          directAllowed = false;
          attempt.abort();
          callbacks.onDirectState?.("fallback", mediaMode);
        };
        const timer = setTimeout(fallback, managed ? 12_000 : 8_000);
        const path = ComputerRoutes.webrtcPrepare(sessionId);
        const ticket = z.object({ directTicket: z.string().uuid() });
        const prepared = managed
          ? postJson(
              ticket
                .extend({
                  device: ComputerTurnCredentials,
                  expiresAt: z.number().int(),
                  iceTransportPolicy: z.literal("relay"),
                })
                .strict(),
              path,
              { allowManagedTurn: true },
              attempt.signal,
            )
          : postJson(ticket.strict(), path, { allowPublicDirect: true }, attempt.signal);
        void prepared
          .then((reply) => {
            attempt.signal.throwIfAborted();
            if (globalThis.document?.visibilityState === "hidden" || deps.getRouteKind?.() !== "relay")
              throw new Error("Media upgrade no longer applicable");
            if (
              "expiresAt" in reply &&
              (typeof reply.expiresAt !== "number" ||
                reply.expiresAt < Date.now() + 10_000 ||
                reply.expiresAt > Date.now() + 330_000)
            )
              throw new Error("Invalid media ticket");
            return connectWebRtc(attempt.signal, { ...reply, controller: attempt });
          })
          .catch(() => {
            /* HTTP remains active. */
          })
          .finally(() => {
            clearTimeout(timer);
            fallback();
          });
      }

      function cancelDirectMedia(): void {
        directAttempt?.abort();
        directAttempt = null;
        publicDirect = false;
      }

      async function connectRelayHttp(signal: AbortSignal): Promise<void> {
        if (closed || signal.aborted) return;
        const streamAbort = new AbortController();
        const abortHandler = () => streamAbort.abort();
        signal.addEventListener("abort", abortHandler, { once: true });

        let res: Response;
        try {
          res = await deps.request(ComputerRoutes.streamHttp(sessionId), {
            method: "GET",
            signal: streamAbort.signal,
            retry: false,
          });
        } catch (err) {
          signal.removeEventListener("abort", abortHandler);
          throw err;
        }
        if (!res.body) {
          signal.removeEventListener("abort", abortHandler);
          throw new Error("Host did not return a stream body");
        }

        if (signal.aborted) {
          signal.removeEventListener("abort", abortHandler);
          await res.body.cancel().catch(() => {});
          return;
        }

        const headerRelayLite = res.headers?.get("x-ramulus-relay-lite") === "1";
        if (activeRelayLite && !headerRelayLite)
          callbacks.onRelayLite?.({ active: false, maxFps: 0, audioMuted: false });
        activeRelayLite = headerRelayLite;
        if (headerRelayLite) {
          callbacks.onRelayLite?.({ active: true, maxFps: 0.5, audioMuted: true });
        }

        // Latest-wins pose throttle so mousemove never floods Relay with HTTP POSTs
        // (further relaxed to ~1.6Hz when Free Relay Lite mode is active).
        let pendingPose: CursorPoseBinary | null = null;
        let poseTimer: ReturnType<typeof setTimeout> | null = null;
        let poseInFlight = false;
        let lastPoseSentAt = 0;

        const effectivePoseIntervalMs = () => (activeRelayLite ? 600 : RELAY_POSE_INTERVAL_MS);
        const effectiveRelayReadTimeoutMs = () =>
          relayReadTimeoutMs > 0 ? (activeRelayLite ? Math.max(relayReadTimeoutMs, 90_000) : relayReadTimeoutMs) : 0;

        const schedulePoseFlush = () => {
          if (poseTimer !== null || poseInFlight || closed || streamAbort.signal.aborted || !pendingPose) return;
          const wait = Math.max(0, effectivePoseIntervalMs() - (Date.now() - lastPoseSentAt));
          if (wait === 0) {
            flushPose();
          } else {
            poseTimer = setTimeout(() => {
              poseTimer = null;
              flushPose();
            }, wait);
          }
        };

        const flushPose = () => {
          if (poseInFlight || closed || streamAbort.signal.aborted || !pendingPose) return;
          const pose = pendingPose;
          pendingPose = null;
          poseInFlight = true;
          lastPoseSentAt = Date.now();
          void sendHttpControl(
            {
              type: "cursor.pose",
              actorId: "human",
              actorKind: "human",
              nx: pose.nx,
              ny: pose.ny,
              rotationRad: pose.rotationRad,
              action: pose.action,
              seq: pose.seq,
            },
            streamAbort.signal,
          )
            .catch(() => {})
            .finally(() => {
              poseInFlight = false;
              if (pendingPose) schedulePoseFlush();
            });
        };

        activeSendPose = (pose) => {
          pendingPose = pose;
          schedulePoseFlush();
        };

        const reader = res.body.getReader();
        let timedOut = false;
        let lastDataAt = performance.now();
        let readTimer: ReturnType<typeof setTimeout> | null = null;
        const checkReadTimeout = () => {
          const timeoutBudget = effectiveRelayReadTimeoutMs();
          if (timeoutBudget <= 0) return;
          const remaining = timeoutBudget - (performance.now() - lastDataAt);
          if (remaining > 0) {
            readTimer = setTimeout(checkReadTimeout, remaining);
            return;
          }
          timedOut = true;
          streamAbort.abort();
          void reader.cancel().catch(() => {});
        };
        const stopReadTimeout = () => {
          if (readTimer !== null) clearTimeout(readTimer);
          readTimer = null;
        };
        const initialReadTimeout = effectiveRelayReadTimeoutMs();
        if (initialReadTimeout > 0) readTimer = setTimeout(checkReadTimeout, initialReadTimeout);

        activeTeardown = () => {
          stopReadTimeout();
          if (poseTimer !== null) {
            clearTimeout(poseTimer);
            poseTimer = null;
          }
          pendingPose = null;
          signal.removeEventListener("abort", abortHandler);
          streamAbort.abort();
          void reader.cancel().catch(() => {});
        };

        activeTransport = "relay_abr";
        activeSendControl = sendHttpControl;

        const queue = new ChunkQueueReader();
        try {
          callbacks.onTransportChange?.("relay_abr");
          tryDirectMedia();
          if (!closed) {
            // Skip periodic active HTTP RTT POST probes on Free Relay Lite (outer Relay WS already tracks zero-wake RTT).
            if (!activeRelayLite) startRttProbes(sendHttpControl);
            void sendHttpControl({ type: "stream.request_idr", reason: "reconnect" }).catch(() => {});
          }
          while (!streamAbort.signal.aborted && !closed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              lastDataAt = performance.now();
              queue.push(value, MAX_RELAY_BUFFER_BYTES);
              while (
                !closed &&
                !streamAbort.signal.aborted &&
                queue.byteLength >= COMPUTER_STREAM_PACKET_HEADER_BYTES
              ) {
                const header = queue.peekHeader();
                if (!header) break;
                const { rawType, payloadLen } = header;
                const isStandardPacket =
                  rawType === COMPUTER_STREAM_PACKET_MEDIA ||
                  rawType === COMPUTER_STREAM_PACKET_CONTROL ||
                  rawType === COMPUTER_STREAM_PACKET_CURSOR_POSE ||
                  rawType === COMPUTER_STREAM_PACKET_AUDIO;
                const isKeepalivePacket = rawType === 0x00 || rawType === 0x05;
                if (!isStandardPacket && !isKeepalivePacket) {
                  throw new Error(`Invalid computer stream packet type: ${rawType}`);
                }
                const maxLen = isKeepalivePacket ? MAX_KEEPALIVE_PAYLOAD_BYTES : MAX_STREAM_PACKET_PAYLOAD;
                if (payloadLen > maxLen) {
                  throw new Error(`Invalid computer stream packet length: ${payloadLen}`);
                }
                const packetBytes = COMPUTER_STREAM_PACKET_HEADER_BYTES + payloadLen;
                if (queue.byteLength < packetBytes) break;
                queue.skip(COMPUTER_STREAM_PACKET_HEADER_BYTES);
                if (isKeepalivePacket) {
                  if (payloadLen > 0) queue.skip(payloadLen);
                  continue;
                }
                if (payloadLen === 0) continue;
                const payload = queue.consume(payloadLen);
                emitPacket(rawType, payload);
              }
            }
          }
        } catch (error) {
          if (!timedOut && !streamAbort.signal.aborted) throw error;
        } finally {
          stopReadTimeout();
          queue.clear();
          if (poseTimer !== null) {
            clearTimeout(poseTimer);
            poseTimer = null;
          }
          pendingPose = null;
          signal.removeEventListener("abort", abortHandler);
          reader.releaseLock();
        }
        if (timedOut && activeTransport === "relay_abr") throw new Error("Computer relay stream read timed out");
        if (!closed && !streamAbort.signal.aborted && !routeChangePending) {
          scheduleReconnect();
        }
      }

      let routeScope = new AbortController();
      async function negotiate(): Promise<void> {
        if (closed) return;
        const signal = AbortSignal.any([lifetime.signal, routeScope.signal]);
        try {
          const routeKind = deps.getRouteKind?.() ?? null;
          if (directRecovery === "pending" && routeKind !== "relay") {
            setMediaUpgrade("direct", false);
          }
          const rawDirectBase = deps.getDirectBaseUrl?.();
          const directBase = rawDirectBase ? stripSlashes(rawDirectBase) || null : null;
          const origin = directBase ?? currentBaseUrl();
          const relayOnly = routeKind === "relay" || (routeKind === null && isRelayBaseUrl(origin));
          if (lock === "relay_abr" || relayOnly) {
            await connectRelayHttp(signal);
            return;
          }
          const socketBase = isRelayBaseUrl(origin)
            ? null
            : viewerSocketBase(
                origin || globalThis.location?.origin || "http://127.0.0.1:4317",
                deps.getLanSocketOrigin?.(),
              );
          if (lock === "local_ws") {
            if (socketBase) await connectLocalWs(signal, socketBase);
            else await connectRelayHttp(signal);
            return;
          }
          if (lock === "webrtc") {
            await connectWebRtc(signal);
            return;
          }
          const loopback = isLoopbackBaseUrl(origin);
          const videoOnly = options.preferVideoTrack === true && Boolean(RtcCtor);
          const socketFirst = loopback || (options.preferDirectFrames === true && Boolean(directBase));
          const socket = WsCtor && socketBase && !videoOnly ? () => connectLocalWs(signal, socketBase) : null;
          const video = RtcCtor && (!loopback || videoOnly) ? () => connectWebRtc(signal) : null;
          for (const connect of socketFirst ? [socket, video] : [video, socket]) {
            if (!connect) continue;
            try {
              await connect();
              return;
            } catch (error) {
              if (closed || signal.aborted || isTerminalStreamError(error)) throw error;
            }
          }
          if (closed || signal.aborted) return;
          await connectRelayHttp(signal);
        } catch (err) {
          if (closed || signal.aborted || routeChangePending) return;
          const failure = err instanceof Error ? err : new Error(String(err));
          if (isTerminalStreamError(err)) {
            terminateWithError(failure);
            return;
          }
          callbacks.onError?.(failure);
          scheduleReconnect();
        }
      }

      function terminateWithError(error: Error): void {
        if (closed) return;
        closed = true;
        activeTransport = null;
        stopRttProbes();
        clearInputs(error);
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        cancelDirectMedia();
        lifetime.abort();
        activeTeardown?.();
        activeTeardown = null;
        activeSendControl = null;
        activeSendPose = null;
        (callbacks.onTerminalError ?? callbacks.onError)?.(error);
      }

      function scheduleReconnect(reason = "reconnecting", transportLost = false): void {
        routeChangePending = false;
        if (publicDirect || directAttempt || directRecovery === "pending") {
          // One recovery per explicit opt-in, only after this viewer actually
          // established a direct path. Never reissue a managed TURN grant here.
          const recoverDirect =
            transportLost &&
            reconnectEnabled &&
            publicDirect &&
            directAllowed &&
            mediaMode === "direct" &&
            directRecovery === "available" &&
            !inputsBusy() &&
            deps.getRouteKind?.() === "relay" &&
            globalThis.document?.visibilityState !== "hidden";
          directRecovery = recoverDirect ? "pending" : "spent";
          directAllowed = recoverDirect;
          callbacks.onDirectState?.(recoverDirect ? "connecting" : "fallback", mediaMode);
        }
        cancelDirectMedia();
        const wasActive = activeTransport !== null;
        clearInputs(new Error("Computer input connection was interrupted"));
        activeTransport = null;
        stopRttProbes();
        activeTeardown?.();
        activeTeardown = null;
        activeSendControl = null;
        activeSendPose = null;
        if (closed || !reconnectEnabled) {
          if (!closed) callbacks.onClose?.("disconnected");
          return;
        }
        if (wasActive) callbacks.onClose?.(reason);
        if (reconnectTimer) return;
        const delayMs = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)] ?? 3000;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!closed) void negotiate();
        }, delayMs);
      }

      function close(): void {
        if (closed) return;
        closed = true;
        activeTransport = null;
        stopRttProbes();
        clearInputs(new Error("Computer stream is closed"));
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        cancelDirectMedia();
        lifetime.abort();
        activeTeardown?.();
        activeTeardown = null;
        activeSendControl = null;
        activeSendPose = null;
        callbacks.onClose?.("closed");
      }

      function setMediaUpgrade(mode: "turn" | "direct", allowed: boolean) {
        if (closed || (directAllowed && mode !== mediaMode)) return;
        if (!allowed) directRecovery = "spent";
        else if (!directAllowed && mode === "direct") directRecovery = "available";
        mediaMode = mode;
        directAllowed = allowed;
        if (allowed) tryDirectMedia();
        else {
          const switched = publicDirect;
          cancelDirectMedia();
          callbacks.onDirectState?.("off", mode);
          if (switched) scheduleReconnect();
        }
      }

      // Keep an established, consented peer path across control-route changes.
      // Route-bound sockets and previews must follow the verified Host address.
      function changeRoute() {
        if (closed || (publicDirect && mediaMode === "direct")) return;
        if (directAllowed || publicDirect || directAttempt) {
          directAllowed = false;
          directRecovery = "spent";
          directAttempt?.abort();
          directAttempt = null;
          callbacks.onDirectState?.("off", mediaMode);
        }
        // Coalesce further switches while a drag or key press is in progress.
        // The last release re-reads the latest route before negotiating.
        routeChangePending = inputsBusy();
        if (routeChangePending) return;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempt = 0;
        stopRttProbes();
        activeTeardown?.();
        activeTeardown = null;
        activeSendControl = null;
        activeSendPose = null;
        activeTransport = null;
        publicDirect = false;
        routeScope.abort();
        routeScope = new AbortController();
        if (activeRelayLite) {
          activeRelayLite = false;
          callbacks.onRelayLite?.({ active: false, maxFps: 0, audioMuted: false });
        }
        void negotiate();
      }
      deps.onRouteChange?.(changeRoute, lifetime.signal);

      // A pending ticket must not start ICE after the viewer leaves the foreground.
      globalThis.document?.addEventListener?.(
        "visibilitychange",
        () => {
          if (directAllowed && !publicDirect && globalThis.document.visibilityState === "hidden")
            setMediaUpgrade(mediaMode, false);
        },
        { signal: lifetime.signal },
      );
      void negotiate();

      return {
        get transport() {
          return activeTransport;
        },
        get rttMs() {
          return streamRttMs;
        },
        setPublicDirect(allowed) {
          setMediaUpgrade("direct", allowed);
        },
        setManagedTurn(allowed) {
          setMediaUpgrade("turn", allowed);
        },
        get relayLite() {
          return activeRelayLite;
        },
        async sendControl(envelope) {
          if (closed) throw new Error("Computer stream is closed");
          if (envelope.type === "input") {
            const direct = deps.getDirectBaseUrl?.() ?? currentBaseUrl();
            const loopback = deps.getRouteKind?.() !== "relay" && isLoopbackBaseUrl(direct);
            return queueInput(
              envelope.preserveHostPointer === undefined && loopback
                ? { ...envelope, preserveHostPointer: true }
                : envelope,
            );
          }
          if (activeSendControl) await activeSendControl(envelope);
          else await sendHttpControl(envelope);
        },
        sendPose(pose) {
          if (closed) return;
          activeSendPose?.(pose);
        },
        sendTelemetry(telemetry) {
          if (closed || activeTransport === "relay_abr") return;
          const send = activeSendControl;
          if (!send) return;
          void send({
            type: "stream.telemetry",
            ...telemetry,
            ...(streamRttMs !== null && completedProbe ? { rttMs: streamRttMs, probeSeq: completedProbe } : {}),
          }).catch(() => {});
        },
        markFramePresented(frameSeq, decodeUs) {
          lastPresentedFrameSeq = frameSeq;
          lastPresentedDecodeUs = decodeUs === undefined ? undefined : Math.max(0, Math.round(decodeUs));
        },
        async reconfigure(opts) {
          const envelope = { type: "stream.reconfigure", ...opts } as const;
          if (opts.qualityPreset !== undefined) {
            if (closed) throw new Error("Computer stream is closed");
            await sendHttpControl(envelope);
          } else {
            await this.sendControl(envelope);
          }
        },
        async requestIdr(reason = "loss") {
          await this.sendControl({ type: "stream.request_idr", reason });
        },
        close,
      };
    },
  };

  return client;
}
