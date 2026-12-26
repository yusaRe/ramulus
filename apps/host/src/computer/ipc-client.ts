// Persistent Dual-Channel IPC client to the native `ramulus-computer` daemon:
// 1. Control JSON-RPC 2.0 channel (UDS / Windows Named Pipe, u32_be length-prefixed) with
//    concurrent out-of-order calls, AbortSignal -> `$/cancel`, typed server notifications,
//    exponential backoff reconnect, and automatic `daemon.hello` + `daemon.configure`.
// 2. Media Binary Pipe channel (`u32_le streamIdLen + utf8 streamId` handshake -> continuous
//    32-byte RMC2 header + payloadLen binary frames with zero Base64/JSON overhead).
import { EventEmitter } from "node:events";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import {
  COMPUTER_FRAME_HEADER_BYTES,
  COMPUTER_FRAME_MAX_BYTES,
  type ComputerBinaryFrameMeta,
  type ComputerBlackoutMode,
  type ComputerFrameAnchor,
  type ComputerLiveAnnotation,
  type ComputerRedactedRect,
  type ComputerSettings,
  type ComputerStreamPipelineStats,
  type ComputerTarget,
  type CursorPoseAction,
  decodeComputerFrameHeader,
  trimAndClampText,
} from "@ramulus/core";

function normalizeDaemonTarget(target: ComputerTarget): ComputerTarget {
  const label = typeof target.label === "string" ? trimAndClampText(target.label, 250) || "Window" : "Window";
  const detail =
    typeof target.detail === "string" ? trimAndClampText(target.detail, 250) || null : (target.detail ?? null);
  if (label === target.label && detail === target.detail) return target;
  return { ...target, label, detail };
}

function currentTargets(targets: ComputerTarget[]): ComputerTarget[] {
  return targets.filter((target) => target.kind === "window" || target.kind === "display").map(normalizeDaemonTarget);
}

const MAX_CONTROL_FRAME_BYTES = 48 * 1024 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const BASE_BACKOFF_MS = 100;
const MAX_BACKOFF_MS = 5_000;
const MAX_ENOENT_BACKOFF_MS = 60_000;
const MAX_MEDIA_RECONNECT_ATTEMPT = 10;

export interface DaemonMediaCapabilities {
  rustWebrtc: boolean;
  hevcWebrtc: boolean;
  opusAudio: boolean;
  directWs: boolean;
  browserMedia: boolean;
  inputFastPath: boolean;
  relayMux: boolean;
}

export interface DaemonHelloInfo {
  version: string;
  protocolVersion: number;
  platform: string;
  arch: string;
  encoders: string[];
  capabilities: {
    targetedRecording?: boolean;
    studioRecording?: boolean;
    studioApplicationAudio?: boolean;
    studioCursorEvents?: boolean;
    protectedRecording?: boolean;
    pointerShape: boolean;
    backgroundInput: boolean;
    blackoutZones?: boolean;
    liveAnnotations?: boolean;
    globalKillSwitch?: boolean;
    aiVisionTap?: boolean;
    scopedVisionFrames?: boolean;
    axPruneV2?: boolean;
    media?: DaemonMediaCapabilities;
  };
}

export interface DaemonMediaRtcStateNotify {
  peerId: string;
  sessionId?: string | null;
  state: "connected" | "disconnected" | "closed";
  reason?: string;
}

export interface DaemonMediaRtcControlNotify {
  peerId: string;
  sessionId?: string | null;
  text: string;
}

export interface DaemonMediaRtcPoseNotify {
  peerId: string;
  sessionId?: string | null;
  binaryBase64: string;
}

export interface DaemonMediaTelemetryNotify {
  peerId: string;
  sessionId?: string | null;
  stats: Record<string, unknown>;
}

export interface DaemonMediaDirectCandidate {
  scope: "loopback" | "lan" | "tailscale" | "public";
  url: string;
  ip: string;
  port: number;
  protocol: string;
}

export interface DaemonMediaDirectStateNotify {
  connId: string;
  sessionId: string;
  actorId: string;
  deviceGrantId?: string | null;
  scope?: "loopback" | "lan" | "tailscale" | "public";
  protocol?: string;
  state: "connected" | "disconnected";
  reason?: string;
}

export interface DaemonMediaDirectControlNotify {
  connId: string;
  sessionId: string;
  actorId: string;
  deviceGrantId?: string | null;
  text: string;
}

export interface DaemonMediaDirectPoseNotify {
  connId: string;
  sessionId: string;
  actorId: string;
  binaryBase64: string;
}

export interface DaemonMediaAuditBatchEntry {
  sessionId: string;
  leaseId: string;
  actorId: string;
  targetId: string;
  deviceGrantId?: string | null;
  eventType: string;
  count: number;
  outcome: "ok" | "error" | "unknown";
  atMs: number;
}

export interface DaemonMediaAuditBatchNotify {
  entries: DaemonMediaAuditBatchEntry[];
}

export interface DaemonMediaRelayStatusNotify {
  enabled: boolean;
  state: "idle" | "connecting" | "connected" | "reconnecting" | "closed";
  connected: boolean;
  error: string | null;
  hostPublicKey: string | null;
  edgeRegion: string | null;
  edgeRttMs: number | null;
  tier: string | null;
  quotaState: "ok" | "near_limit" | "limited" | null;
  quotaResetAt: number | null;
  webAppUrl: string | null;
  activeSessions: number;
  activeStreams: number;
  directMediaFramesForwarded: number;
}

export interface DaemonPermissionsStatus {
  daemon_running?: boolean | undefined;
  accessibility: boolean;
  screen_recording: boolean;
  screenRecording?: boolean | undefined;
  restart_required?: boolean | undefined;
  restartRequired?: boolean | undefined;
  source?: { attribution?: string } | undefined;
}

export interface AgentToolContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface AgentToolResult<TStructured = Record<string, unknown>> {
  isError?: boolean;
  content?: AgentToolContentBlock[];
  structuredContent?: TStructured;
  [key: string]: unknown;
}

function normalizePermissionsStatus(raw: unknown): DaemonPermissionsStatus {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const screenRecording = Boolean(obj.screen_recording ?? obj.screenRecording);
  const restartRequired =
    typeof obj.restartRequired === "boolean"
      ? obj.restartRequired
      : typeof obj.restart_required === "boolean"
        ? obj.restart_required
        : undefined;
  return {
    ...(typeof obj.daemon_running === "boolean" ? { daemon_running: obj.daemon_running } : {}),
    ...(typeof obj.daemonRunning === "boolean" ? { daemon_running: obj.daemonRunning } : {}),
    accessibility: Boolean(obj.accessibility),
    screen_recording: screenRecording,
    screenRecording,
    ...(restartRequired !== undefined ? { restart_required: restartRequired, restartRequired } : {}),
    ...(obj.source && typeof obj.source === "object"
      ? { source: obj.source as DaemonPermissionsStatus["source"] }
      : {}),
  };
}

export interface DaemonCursorPoseNotify {
  sessionId: string;
  actorId: string;
  actorKind: "agent" | "human";
  nx: number;
  ny: number;
  screenX?: number | undefined;
  screenY?: number | undefined;
  rotationRad: number;
  action: CursorPoseAction;
  label?: string;
  seq: number;
}

export interface DaemonStreamStatsNotify {
  streamId: string;
  fps: number;
  encodeUs: number;
  bitrateBps: number;
  geometryEpoch: number;
  droppedFrames: number;
  idlePaused: boolean;
  pipeline?: ComputerStreamPipelineStats;
}

interface DaemonDamageNotify {
  targetId: string;
  geometryEpoch: number;
  dirtyRects: Array<{ x: number; y: number; width: number; height: number }>;
}

interface DaemonTargetsChangedNotify {
  targets: ComputerTarget[];
  geometryEpoch: number;
}

export interface MediaPipeFrame {
  meta: ComputerBinaryFrameMeta & { version: 1 };
  rawFrame: Uint8Array;
  payload: Uint8Array;
}

export class IpcRpcError extends Error {
  readonly code: number;
  readonly rpcCode: string | undefined;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "IpcRpcError";
    this.code = code;
    this.data = data;
    if (data && typeof data === "object" && "code" in data && typeof (data as { code?: unknown }).code === "string") {
      this.rpcCode = (data as { code: string }).code;
    }
  }
}

export interface PersistentIpcClientOptions {
  socketPath: string | null;
  mediaSocketPath?: string | null | undefined;
  getSettings?: () => ComputerSettings;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  autoConnect?: boolean;
  createControlStream?: (socketPath: string) => Duplex;
  createMediaStream?: (mediaSocketPath: string) => Duplex;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout | null;
  cleanupAbort: () => void;
}

export function defaultMediaSocketPath(socketPath: string | null, platform = process.platform): string | null {
  if (!socketPath) return null;
  if (platform === "win32") {
    return `${socketPath}-media`;
  }
  return `${socketPath}.media`;
}

export function encodeControlRpcFrame(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.byteLength > MAX_CONTROL_FRAME_BYTES) {
    throw new RangeError(`Control RPC frame exceeds 48 MiB limit: ${json.byteLength}`);
  }
  const out = Buffer.allocUnsafe(4 + json.byteLength);
  out.writeUInt32BE(json.byteLength, 0);
  json.copy(out, 4);
  return out;
}

function settingsToDaemonConfig(settings: ComputerSettings): Record<string, unknown> {
  return {
    isolationMode: settings.isolation.mode,
    qualityPreset: settings.streaming.qualityPreset,
    maxFps: settings.streaming.maxFps,
    losslessRefreshEnabled: settings.streaming.losslessRefreshEnabled,
    losslessDelayMs: settings.streaming.losslessDelayMs,
    sharpTextMode: settings.streaming.sharpTextMode,
    encoderPreference: settings.streaming.encoderPreference,
    audioEnabled: settings.streaming.audioEnabled,
    keyGapMs: settings.advanced.keyGapMs,
    mousePrimerMs: settings.advanced.mousePrimerMs,
    clickGapMs: settings.advanced.clickGapMs,
    postActionWait: settings.advanced.postActionWait,
    typeBatchUnits: settings.advanced.typeBatchUnits,
    fastPath: settings.advanced.fastPath,
    axMaxElements: settings.advanced.axMaxElements,
    axMaxDepth: settings.advanced.axMaxDepth,
    idleEncoderReleaseS: settings.advanced.idleEncoderReleaseS,
    captureExclusion: settings.cursor.captureExclusion,
  };
}

export interface DaemonPhysicalPreemptNotify {
  kind?: "physical_preempt" | "emergency_stop";
  leaseId?: string | null;
  sessionId?: string | null;
  targetId?: string | null;
  reason?: string;
  deltaPx?: number;
}

export interface PersistentIpcEvents {
  connected: [DaemonHelloInfo];
  disconnected: [Error | null];
  "permissions.changed": [DaemonPermissionsStatus];
  "targets.changed": [DaemonTargetsChangedNotify];
  "cursor.pose": [DaemonCursorPoseNotify];
  "stream.stats": [DaemonStreamStatsNotify];
  "damage.event": [DaemonDamageNotify];
  "physical.preempt": [DaemonPhysicalPreemptNotify];
  "media.rtc.state": [DaemonMediaRtcStateNotify];
  "media.rtc.control": [DaemonMediaRtcControlNotify];
  "media.rtc.pose": [DaemonMediaRtcPoseNotify];
  "media.telemetry": [DaemonMediaTelemetryNotify];
  "media.direct.state": [DaemonMediaDirectStateNotify];
  "media.direct.control": [DaemonMediaDirectControlNotify];
  "media.direct.pose": [DaemonMediaDirectPoseNotify];
  "media.audit.batch": [DaemonMediaAuditBatchNotify];
  "media.relay.status": [DaemonMediaRelayStatusNotify];
}

export class PersistentIpcClient extends EventEmitter<PersistentIpcEvents> {
  readonly socketPath: string | null;
  readonly mediaSocketPath: string | null;
  private readonly getSettings: (() => ComputerSettings) | undefined;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly createControlStream: (path: string) => Duplex;
  private readonly createMediaStream: (path: string) => Duplex;

  private controlSocket: Duplex | null = null;
  private connected = false;
  private closed = false;
  private reconnectAttempt = 0;
  private consecutiveEnoent = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectingPromise: Promise<boolean> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  // Exact-length control frame decoder (O(N) zero-concat framing even for multi-MB PNG responses).
  private readonly rxLenBuf: Buffer = Buffer.allocUnsafe(4);
  private rxLenBytes = 0;
  private rxBody: { bytes: Buffer; written: number } | null = null;
  private cachedHello: DaemonHelloInfo | null = null;

  private readonly mediaPipes = new Map<
    string,
    {
      streamId: string;
      listeners: Set<(frame: MediaPipeFrame) => void>;
      socket: Duplex | null;
      reconnectTimer: NodeJS.Timeout | null;
      attempt: number;
      closed: boolean;
    }
  >();

  constructor(options: PersistentIpcClientOptions) {
    super();
    this.socketPath = options.socketPath?.trim() || null;
    this.mediaSocketPath =
      options.mediaSocketPath !== undefined
        ? options.mediaSocketPath?.trim() || null
        : defaultMediaSocketPath(this.socketPath);
    this.getSettings = options.getSettings;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.createControlStream = options.createControlStream ?? ((path) => createConnection(path));
    this.createMediaStream = options.createMediaStream ?? ((path) => createConnection(path));

    if (options.autoConnect && this.socketPath) {
      void this.connect().catch(() => {});
    }
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.controlSocket !== null;
  }

  isMediaConnected(): boolean {
    for (const entry of this.mediaPipes.values()) {
      if (entry.socket !== null && !entry.closed) return true;
    }
    return false;
  }

  helloInfo(): DaemonHelloInfo | null {
    return this.cachedHello;
  }

  async connect(): Promise<boolean> {
    if (this.closed || !this.socketPath) return false;
    if (this.isConnected()) return true;
    if (this.connectingPromise) return this.connectingPromise;

    const path = this.socketPath;
    this.connectingPromise = (async () => {
      try {
        const sock = this.createControlStream(path);
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            sock.off("connect", onConnect);
            sock.off("ready", onConnect);
            sock.off("error", onError);
            if (err) {
              sock.on("error", () => {});
              reject(err);
            } else {
              resolve();
            }
          };
          const onConnect = () => finish();
          const onError = (err: Error) => finish(err);
          const timer = setTimeout(() => {
            sock.on("error", () => {});
            sock.destroy();
            finish(new Error("Control IPC connect timeout"));
          }, this.connectTimeoutMs);
          timer.unref?.();

          // Custom Duplex test streams may already be open (no 'connect' event).
          if ("writable" in sock && !("connecting" in sock && (sock as { connecting?: boolean }).connecting)) {
            if (typeof (sock as { remoteAddress?: unknown }).remoteAddress === "string" || !("connect" in sock)) {
              queueMicrotask(() => finish());
            }
          }
          sock.once("connect", onConnect);
          sock.once("ready", onConnect);
          sock.once("error", onError);
        });

        if (this.closed) {
          sock.destroy();
          return false;
        }

        this.attachControlSocket(sock);
        const hello = await this.rawCall<DaemonHelloInfo>(
          "daemon.hello",
          {},
          AbortSignal.timeout(this.connectTimeoutMs),
        );
        this.cachedHello = hello;
        this.connected = true;
        this.reconnectAttempt = 0;
        this.consecutiveEnoent = 0;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }

        if (this.getSettings) {
          await this.rawCall(
            "daemon.configure",
            settingsToDaemonConfig(this.getSettings()),
            AbortSignal.timeout(this.connectTimeoutMs),
          ).catch(() => {});
        }

        this.emit("connected", hello);
        return true;
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const errCode = (errorObj as NodeJS.ErrnoException).code;
        if (errCode === "ENOENT") {
          this.consecutiveEnoent += 1;
        } else {
          this.consecutiveEnoent = 0;
        }
        this.teardownControlSocket(errorObj);
        this.scheduleReconnect();
        return false;
      } finally {
        this.connectingPromise = null;
      }
    })();

    return this.connectingPromise;
  }

  private attachControlSocket(sock: Duplex): void {
    this.controlSocket = sock;
    this.rxLenBytes = 0;
    this.rxBody = null;

    const onData = (chunk: Buffer | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.consumeControlChunk(buf, sock);
    };
    const onClose = () => {
      if (this.controlSocket !== sock) return;
      this.teardownControlSocket(null);
      if (!this.closed) this.scheduleReconnect();
    };
    const onError = (err: Error) => {
      if (this.controlSocket !== sock) return;
      this.teardownControlSocket(err);
      if (!this.closed) this.scheduleReconnect();
    };

    sock.on("data", onData);
    sock.once("close", onClose);
    sock.on("error", onError);
  }

  private teardownControlSocket(err: Error | null): void {
    const sock = this.controlSocket;
    this.controlSocket = null;
    const wasConnected = this.connected;
    this.connected = false;
    this.rxLenBytes = 0;
    this.rxBody = null;
    if (sock) {
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
    }
    for (const [id, req] of this.pending) {
      this.pending.delete(id);
      if (req.timer) clearTimeout(req.timer);
      req.cleanupAbort();
      req.reject(err ?? new Error("Control IPC connection closed"));
    }
    if (wasConnected) this.emit("disconnected", err);
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.socketPath || this.reconnectTimer) return;
    const maxCap = this.consecutiveEnoent >= 3 ? MAX_ENOENT_BACKOFF_MS : MAX_BACKOFF_MS;
    const base = Math.min(maxCap, BASE_BACKOFF_MS * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 10);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private consumeControlChunk(buf: Buffer, sock: Duplex): void {
    let offset = 0;
    while (offset < buf.length && this.controlSocket === sock && !this.closed) {
      if (!this.rxBody) {
        const remaining = buf.length - offset;
        let len: number;
        if (this.rxLenBytes === 0 && remaining >= 4) {
          len = buf.readUInt32BE(offset);
          offset += 4;
        } else {
          const take = Math.min(4 - this.rxLenBytes, remaining);
          buf.copy(this.rxLenBuf, this.rxLenBytes, offset, offset + take);
          this.rxLenBytes += take;
          offset += take;
          if (this.rxLenBytes < 4) return;
          len = this.rxLenBuf.readUInt32BE(0);
          this.rxLenBytes = 0;
        }
        if (len > MAX_CONTROL_FRAME_BYTES) {
          this.teardownControlSocket(new Error(`Control RPC frame exceeded max size: ${len}`));
          return;
        }
        if (len === 0) continue;
        // Fast path: full message sits in the current chunk — decode directly with zero copies.
        if (buf.length - offset >= len) {
          const body = buf.toString("utf8", offset, offset + len);
          offset += len;
          this.handleControlMessage(body);
          continue;
        }
        // Split frame: allocate exact target buffer once instead of O(N^2) Buffer.concat.
        const bytes = Buffer.allocUnsafe(len);
        const take = buf.length - offset;
        if (take > 0) {
          buf.copy(bytes, 0, offset, offset + take);
          offset += take;
        }
        this.rxBody = { bytes, written: take };
        continue;
      }
      const need = this.rxBody.bytes.length - this.rxBody.written;
      const take = Math.min(need, buf.length - offset);
      buf.copy(this.rxBody.bytes, this.rxBody.written, offset, offset + take);
      this.rxBody.written += take;
      offset += take;
      if (this.rxBody.written === this.rxBody.bytes.length) {
        const body = this.rxBody.bytes.toString("utf8");
        this.rxBody = null;
        this.handleControlMessage(body);
      }
    }
  }

  private handleControlMessage(raw: string): void {
    let msg: {
      jsonrpc?: string;
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string; data?: unknown };
    };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      if (req.timer) clearTimeout(req.timer);
      req.cleanupAbort();
      if (msg.error) {
        req.reject(
          new IpcRpcError(
            typeof msg.error.code === "number" ? msg.error.code : -32000,
            msg.error.message ?? "Daemon RPC error",
            msg.error.data,
          ),
        );
      } else {
        req.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      this.dispatchNotification(msg.method, msg.params);
    }
  }

  private dispatchNotification(method: string, params: unknown): void {
    switch (method) {
      case "permissions.changed":
        this.emit("permissions.changed", normalizePermissionsStatus(params));
        break;
      case "targets.changed": {
        const payload = params as DaemonTargetsChangedNotify;
        const targets = Array.isArray(payload?.targets) ? currentTargets(payload.targets) : [];
        this.emit("targets.changed", { ...payload, targets });
        break;
      }
      case "cursor.pose":
        this.emit("cursor.pose", params as DaemonCursorPoseNotify);
        break;
      case "stream.stats":
        this.emit("stream.stats", params as DaemonStreamStatsNotify);
        break;
      case "damage.event":
        this.emit("damage.event", params as DaemonDamageNotify);
        break;
      case "physical.preempt":
        this.emit("physical.preempt", (params ?? {}) as DaemonPhysicalPreemptNotify);
        break;
      case "media.rtc.state":
        this.emit("media.rtc.state", params as DaemonMediaRtcStateNotify);
        break;
      case "media.rtc.control":
        this.emit("media.rtc.control", params as DaemonMediaRtcControlNotify);
        break;
      case "media.rtc.pose":
        this.emit("media.rtc.pose", params as DaemonMediaRtcPoseNotify);
        break;
      case "media.telemetry":
        this.emit("media.telemetry", params as DaemonMediaTelemetryNotify);
        break;
      case "media.direct.state":
        this.emit("media.direct.state", params as DaemonMediaDirectStateNotify);
        break;
      case "media.direct.control":
        this.emit("media.direct.control", params as DaemonMediaDirectControlNotify);
        break;
      case "media.direct.pose":
        this.emit("media.direct.pose", params as DaemonMediaDirectPoseNotify);
        break;
      case "media.audit.batch":
        this.emit("media.audit.batch", params as DaemonMediaAuditBatchNotify);
        break;
      case "media.relay.status":
        this.emit("media.relay.status", params as DaemonMediaRelayStatusNotify);
        break;
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.controlSocket) throw new Error("Control IPC is not connected");
    this.controlSocket.write(encodeControlRpcFrame(payload));
  }

  private rawCall<T>(method: string, params: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(new Error("IPC client is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    if (!this.controlSocket) return Promise.reject(new Error("Control IPC is not connected"));

    const id = this.nextId++;
    const effectiveTimeoutMs = timeoutMs ?? this.callTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        if (timer) clearTimeout(timer);
        try {
          if (this.controlSocket) {
            this.sendRaw({ jsonrpc: "2.0", method: "$/cancel", params: { id } });
          }
        } catch {
          // ignore
        }
        reject(signal?.reason instanceof Error ? signal.reason : new Error("RPC call aborted"));
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanupAbort();
        try {
          if (this.controlSocket) {
            this.sendRaw({ jsonrpc: "2.0", method: "$/cancel", params: { id } });
          }
        } catch {
          // ignore
        }
        reject(new Error(`Control RPC '${method}' timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        cleanupAbort,
      });

      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params: params ?? {} });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        reject(err);
      }
    });
  }

  async call<T = unknown>(method: string, params: unknown = {}, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    if (!this.isConnected()) {
      const ok = await this.connect();
      if (!ok || !this.isConnected()) {
        throw new Error("Ramulus Computer daemon is not connected");
      }
    }
    return this.rawCall<T>(method, params, signal, timeoutMs);
  }

  notify(method: string, params: unknown = {}): void {
    if (!this.controlSocket) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore
    }
  }

  // ── Typed JSON-RPC helpers ──

  hello(signal?: AbortSignal): Promise<DaemonHelloInfo> {
    return this.call("daemon.hello", {}, signal);
  }

  configure(settings: ComputerSettings, signal?: AbortSignal): Promise<unknown> {
    return this.call("daemon.configure", settingsToDaemonConfig(settings), signal);
  }

  async permissionsStatus(signal?: AbortSignal): Promise<DaemonPermissionsStatus> {
    const res = await this.call<unknown>("permissions.status", {}, signal);
    return normalizePermissionsStatus(res);
  }

  async permissionsRequest(signal?: AbortSignal): Promise<DaemonPermissionsStatus> {
    const res = await this.call<unknown>("permissions.request", {}, signal);
    return normalizePermissionsStatus(res);
  }

  async subscribeTargets(
    signal?: AbortSignal,
  ): Promise<{ subscribed: boolean; targets: ComputerTarget[]; geometryEpoch: number }> {
    const res = await this.call<{
      subscribed?: boolean;
      targets?: ComputerTarget[];
      geometryEpoch?: number;
    }>("targets.subscribe", {}, signal);
    const rawTargets = Array.isArray(res?.targets) ? res.targets : [];
    return {
      subscribed: Boolean(res?.subscribed ?? true),
      targets: currentTargets(rawTargets),
      geometryEpoch: typeof res?.geometryEpoch === "number" ? res.geometryEpoch : 0,
    };
  }

  async listTargets(
    params: { app?: string; displayId?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ targets: ComputerTarget[] }> {
    const res = await this.call<ComputerTarget[] | { targets?: ComputerTarget[] }>("targets.list", params, signal);
    const rawTargets = Array.isArray(res) ? res : Array.isArray(res?.targets) ? res.targets : [];
    return { targets: currentTargets(rawTargets) };
  }

  listDisplayWindows(
    params: { displayId: number },
    signal?: AbortSignal,
  ): Promise<{
    windows: Array<{
      pid: number;
      windowId: number;
      appName: string;
      title: string;
      displayId: number | null;
      bounds: { x: number; y: number; width: number; height: number };
    }>;
  }> {
    return this.call("display.windows", params, signal);
  }

  moveWindowToDisplay(
    params: { displayId: number; pid: number; windowId: number },
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    displayId: number;
    pid: number;
    windowId: number;
    bounds: { x: number; y: number; width: number; height: number };
  }> {
    return this.call("display.move_window", params, signal);
  }

  launchOnDisplay(
    params: { displayId: number; app?: string; url?: string },
    signal?: AbortSignal,
  ): Promise<{
    displayId: number;
    launched: string;
    pid?: number | null;
    windowId?: number | null;
    movedToDisplay: boolean;
  }> {
    return this.call("display.launch", params, signal);
  }

  setDisplayCurtain(
    params: { displayId: number; active: boolean },
    signal?: AbortSignal,
  ): Promise<{ displayId: number; active: boolean; supported: boolean }> {
    return this.call("display.curtain", params, signal);
  }

  readClipboardRich(
    params: { includeImage?: boolean } = { includeImage: true },
    signal?: AbortSignal,
  ): Promise<{
    supported: boolean;
    types: string[];
    text: string | null;
    imageBase64?: string | null;
    imageMime?: string | null;
  }> {
    return this.call("clipboard.read", params, signal);
  }

  writeClipboardRich(
    params: { text?: string; imageBase64?: string; filePath?: string },
    signal?: AbortSignal,
  ): Promise<{ supported: boolean; writtenType: string; types: string[] }> {
    return this.call("clipboard.write", params, signal);
  }

  openStream(
    params: {
      targetId: string;
      codec?: "auto" | "h264" | "hevc";
      maxFps?: number;
      maxWidth?: number;
      maxHeight?: number;
      maxBitrateBps?: number;
      losslessDelayMs?: number;
      chromaMode?: "420" | "444";
      hevcHighChroma?: boolean;
      audioEnabled?: boolean;
      audioCodec?: "opus" | "pcm16";
      mediaChannelId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ streamId: string; width: number; height: number; codec: string; geometryEpoch: number }> {
    return this.call("stream.open", params, signal);
  }

  reconfigureStream(params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.call("stream.reconfigure", params, signal);
  }

  requestIdr(params: { streamId: string }, signal?: AbortSignal): Promise<unknown> {
    return this.call("stream.request_idr", params, signal);
  }

  closeStream(params: { streamId: string }, signal?: AbortSignal): Promise<unknown> {
    this.teardownMediaPipe(params.streamId);
    return this.call("stream.close", params, signal);
  }

  inputPointer(params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.call("input.pointer", params, signal);
  }

  inputKey(params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.call("input.key", params, signal);
  }

  inputText(
    params: { targetId: string; sessionId: string; text: string; actorKind?: "agent" | "human" },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call("input.text", params, signal);
  }

  cursorHitTest(
    params: { targetId?: string; nx: number; ny: number; geometryEpoch: number },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call("cursor.hit_test", params, signal);
  }

  agentTool<T = unknown>(
    params: { name: string; args: Record<string, unknown>; session?: string },
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    return this.call("agent.tool", params, signal, timeoutMs);
  }

  mediaRtcOffer(
    params: {
      peerId: string;
      sessionId: string;
      streamId: string;
      sdp: string;
      policy: "lan_only" | "public_direct" | "managed_turn_relay_only";
      stunUrl?: string;
      turn?: { urls: string | string[]; username: string; credential: string; expiresAtMs?: number };
      actorId?: string | null;
      deviceGrantId?: string | null;
      preferHevc?: boolean;
      enableOpus?: boolean;
      enableLosslessDetail?: boolean;
      maxBitrateBps?: number;
      maxFps?: number;
    },
    signal?: AbortSignal,
  ): Promise<{
    peerId: string;
    type: "answer";
    sdp: string;
    candidates: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>;
    codec?: string;
  }> {
    return this.call("media.rtc.offer", params, signal);
  }

  mediaRtcIce(
    params: {
      peerId: string;
      candidate: { candidate: string; sdpMid?: string | null | undefined; sdpMLineIndex?: number | null | undefined };
    },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    return this.call("media.rtc.ice", params, signal);
  }

  mediaRtcClose(params: { peerId: string; reason?: string }, signal?: AbortSignal): Promise<{ closed: boolean }> {
    return this.call("media.rtc.close", params, signal);
  }

  mediaRtcSendControl(params: { peerId: string; json: string }, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.call("media.rtc.send_control", params, signal);
  }

  mediaSessionRevoke(
    params: { sessionId: string; reason?: string },
    signal?: AbortSignal,
  ): Promise<{ closedPeers: number }> {
    return this.call("media.session.revoke", params, signal);
  }

  mediaDeviceRevoke(
    params: { deviceGrantId: string; reason?: string },
    signal?: AbortSignal,
  ): Promise<{ closedPeers: number; closedDirectWs?: number; closedSubscribers?: number }> {
    return this.call("media.device.revoke", params, signal);
  }

  mediaDirectConfigure(
    params: {
      bindLoopback?: boolean;
      bindLan?: boolean;
      bindTailscale?: boolean;
      allowedOrigins?: string[];
      port?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ candidates: DaemonMediaDirectCandidate[] }> {
    return this.call("media.direct.configure", params, signal);
  }

  mediaTicketRegister(
    params: {
      ticketHash: string;
      sessionId: string;
      streamId: string;
      actorId: string;
      deviceGrantId?: string | null;
      expiresAtMs: number;
      allowLan: boolean;
      allowTailscale: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ registered: boolean; candidates: DaemonMediaDirectCandidate[] }> {
    return this.call("media.ticket.register", params, signal);
  }

  mediaTicketRevoke(params: { ticketHash: string }, signal?: AbortSignal): Promise<{ revoked: boolean }> {
    return this.call("media.ticket.revoke", params, signal);
  }

  mediaDirectSendControl(params: { connId: string; json: string }, signal?: AbortSignal): Promise<{ sent: boolean }> {
    return this.call("media.direct.send_control", params, signal);
  }

  mediaBrowserOpen(
    params:
      | {
          mode: "headless_cdp";
          sessionId: string;
          cdpWsUrl: string;
          quality?: number;
          maxWidth?: number;
          maxHeight?: number;
          everyNthFrame?: number;
        }
      | { mode: "desktop_ingest"; sessionId: string },
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; streamId: string }> {
    return this.call("media.browser.open", params, signal);
  }

  mediaBrowserReconfigure(
    params: {
      sessionId: string;
      cdpWsUrl: string;
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
      everyNthFrame?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    return this.call("media.browser.reconfigure", params, signal);
  }

  mediaBrowserClose(params: { sessionId: string }, signal?: AbortSignal): Promise<{ closed: boolean }> {
    return this.call("media.browser.close", params, signal);
  }

  mediaLeaseSync(
    params: {
      leaseId: string;
      sessionId: string;
      targetId: string;
      actorId: string;
      actorKind: "human";
      deviceGrantId?: string | null;
      geometryEpoch: number;
      expectedPid?: number | null;
      expectedWidth?: number;
      expectedHeight?: number;
      expiresAtMs: number;
    },
    signal?: AbortSignal,
  ): Promise<{ synced: boolean; leaseId: string; releasedKeys?: number; releasedButtons?: number }> {
    return this.call("media.lease.sync", params, signal);
  }

  mediaLeaseRevoke(
    params: {
      sessionId?: string;
      leaseId?: string;
      deviceGrantId?: string;
      reason: string;
    },
    signal?: AbortSignal,
  ): Promise<{ revoked: boolean; revokedCount?: number; releasedKeys?: number; releasedButtons?: number }> {
    return this.call("media.lease.revoke", params, signal);
  }

  mediaRelayConfigure(
    params: {
      enabled: boolean;
      relayUrl: string;
      hostId: string;
      registrationToken: string;
      privateKey: string;
      localHttpOrigin: string;
      entitlementsJwt?: string | null;
      publicHooks?: Array<{ publicHookId: string; offlinePolicy: string }>;
    },
    signal?: AbortSignal,
  ): Promise<DaemonMediaRelayStatusNotify> {
    return this.call("media.relay.configure", params, signal);
  }

  mediaRelayStatus(signal?: AbortSignal): Promise<DaemonMediaRelayStatusNotify> {
    return this.call("media.relay.status", {}, signal);
  }

  privacyBlackoutSync(
    params: {
      blackoutMode: ComputerBlackoutMode;
      sensitiveAppBlocklist: readonly string[];
      customRedactedRects: readonly ComputerRedactedRect[];
    },
    signal?: AbortSignal,
  ): Promise<{ ok?: boolean }> {
    return this.call("privacy.blackout.sync", params, signal);
  }

  overlayAnnotationsUpsert(
    params: {
      sessionId: string;
      targetId: string;
      expectedPid?: number;
      annotations: readonly ComputerLiveAnnotation[];
      replace?: boolean;
      geometryEpoch?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ ok?: boolean; count?: number; geometryEpoch?: number }> {
    return this.call("overlay.annotations.upsert", params, signal);
  }

  overlayAnnotationsClear(
    params: {
      sessionId: string;
      targetId?: string;
      ids?: readonly string[];
      reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ ok?: boolean; cleared?: number }> {
    return this.call("overlay.annotations.clear", params, signal);
  }

  async aiVisionFrame(
    params: {
      sessionId: string;
      targetId: string;
      streamId?: string;
      expectedPid?: number;
      maxEdge?: number;
      blackoutMode?: ComputerBlackoutMode;
    },
    signal?: AbortSignal,
  ) {
    // Rust omits displayId for window captures. The Host protocol uses
    // explicit null so that consumers never infer a primary display.
    const frame = await this.call<{
      frameBase64: string;
      mimeType?: string;
      width: number;
      height: number;
      captureMetrics?: unknown;
      anchor: Omit<ComputerFrameAnchor, "displayId"> & { displayId?: number | null };
    }>("ai.vision.frame", params, signal);
    return { ...frame, anchor: { ...frame.anchor, displayId: frame.anchor.displayId ?? null } };
  }

  // ── Media Binary Pipe Channel ──

  subscribeMedia(streamId: string, onFrame: (frame: MediaPipeFrame) => void): () => void {
    let entry = this.mediaPipes.get(streamId);
    if (!entry) {
      entry = {
        streamId,
        listeners: new Set(),
        socket: null,
        reconnectTimer: null,
        attempt: 0,
        closed: false,
      };
      this.mediaPipes.set(streamId, entry);
    }
    entry.listeners.add(onFrame);
    if (!entry.socket && !entry.reconnectTimer && !this.closed && this.mediaSocketPath) {
      this.connectMediaPipe(entry);
    }
    return () => {
      const current = this.mediaPipes.get(streamId);
      if (!current) return;
      current.listeners.delete(onFrame);
      if (current.listeners.size === 0) {
        this.teardownMediaPipe(streamId);
      }
    };
  }

  private connectMediaPipe(entry: NonNullable<ReturnType<typeof this.mediaPipes.get>>): void {
    if (this.closed || entry.closed || !this.mediaSocketPath) return;
    const sock = this.createMediaStream(this.mediaSocketPath);
    entry.socket = sock;
    const header = new Uint8Array(COMPUTER_FRAME_HEADER_BYTES);
    let headerBytes = 0;
    let partial: { meta: MediaPipeFrame["meta"]; bytes: Uint8Array; written: number } | null = null;
    const deliver = (meta: MediaPipeFrame["meta"], rawFrame: Uint8Array) => {
      entry.attempt = 0;
      const frame = { meta, rawFrame, payload: rawFrame.subarray(COMPUTER_FRAME_HEADER_BYTES) };
      for (const listener of entry.listeners) {
        try {
          listener(frame);
        } catch {
          // isolate subscriber errors
        }
      }
    };

    let handshakeSent = false;
    const writeHandshake = () => {
      if (handshakeSent || entry.socket !== sock || entry.closed) return;
      handshakeSent = true;
      const idBytes = Buffer.from(entry.streamId, "utf8");
      const hello = Buffer.allocUnsafe(4 + idBytes.length);
      hello.writeUInt32LE(idBytes.length, 0);
      idBytes.copy(hello, 4);
      sock.write(hello);
    };

    if ("writable" in sock && !("connecting" in sock && (sock as { connecting?: boolean }).connecting)) {
      if (typeof (sock as { remoteAddress?: unknown }).remoteAddress === "string" || !("connect" in sock)) {
        queueMicrotask(writeHandshake);
      }
    }
    sock.once("connect", writeHandshake);
    sock.once("ready", writeHandshake);

    sock.on("data", (chunk: Buffer | Uint8Array) => {
      let offset = 0;
      while (offset < chunk.length && entry.socket === sock && !entry.closed) {
        if (!partial) {
          // A complete frame in this chunk can be shared as a view. A split
          // frame allocates once, after its bounded length is known.
          const wholeHeader = headerBytes === 0 && chunk.length - offset >= COMPUTER_FRAME_HEADER_BYTES;
          if (!wholeHeader) {
            const take = Math.min(header.length - headerBytes, chunk.length - offset);
            header.set(chunk.subarray(offset, offset + take), headerBytes);
            headerBytes += take;
            offset += take;
            if (headerBytes < header.length) return;
          }
          const rawHeader = wholeHeader ? chunk.subarray(offset, offset + header.length) : header;
          const meta = decodeComputerFrameHeader(rawHeader);
          if (!meta || meta.payloadLen > COMPUTER_FRAME_MAX_BYTES) {
            sock.destroy();
            return;
          }
          const total = header.length + meta.payloadLen;
          if (wholeHeader && chunk.length - offset >= total) {
            deliver(meta, chunk.subarray(offset, offset + total));
            offset += total;
            continue;
          }
          const bytes = new Uint8Array(total);
          bytes.set(rawHeader);
          partial = { meta, bytes, written: header.length };
          headerBytes = 0;
          if (wholeHeader) offset += header.length;
        }
        const take = Math.min(partial.bytes.length - partial.written, chunk.length - offset);
        partial.bytes.set(chunk.subarray(offset, offset + take), partial.written);
        partial.written += take;
        offset += take;
        if (partial.written === partial.bytes.length) {
          deliver(partial.meta, partial.bytes);
          partial = null;
        }
      }
    });

    const onEnd = () => {
      if (entry.socket !== sock) return;
      entry.socket = null;
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
      if (!this.closed && !entry.closed && entry.listeners.size > 0 && !entry.reconnectTimer) {
        const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** entry.attempt);
        entry.attempt = Math.min(entry.attempt + 1, MAX_MEDIA_RECONNECT_ATTEMPT);
        entry.reconnectTimer = setTimeout(() => {
          entry.reconnectTimer = null;
          this.connectMediaPipe(entry);
        }, delay);
        entry.reconnectTimer.unref?.();
      }
    };
    sock.once("close", onEnd);
    sock.on("error", onEnd);
  }

  private teardownMediaPipe(streamId: string): void {
    const entry = this.mediaPipes.get(streamId);
    if (!entry) return;
    entry.closed = true;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.socket) {
      entry.socket.removeAllListeners();
      entry.socket.on("error", () => {});
      entry.socket.destroy();
      entry.socket = null;
    }
    entry.listeners.clear();
    this.mediaPipes.delete(streamId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const streamId of [...this.mediaPipes.keys()]) {
      this.teardownMediaPipe(streamId);
    }
    this.teardownControlSocket(new Error("IPC client closed"));
  }
}
