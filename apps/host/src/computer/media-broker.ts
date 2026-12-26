// MediaBroker: orchestrates native Rust media streams (`ramulus-media-rtc`, `ramulus-media-transport`,
// `ramulus-media-core`) & 60Hz cursor.pose / stream.stats across 3 adaptive client transport paths:
//   Path A: Direct Binary WebSocket (`ramulus-media-transport` loopback/LAN/Tailscale or Host fallback WS)
//   Path B: Native Rust WebRTC (`ramulus-media-rtc` / `str0m` + `rusty-opus`, H.264/HEVC RTP + TWCC/PLI + DataChannels)
//   Path C: Relay ABR HTTP chunked streaming (`GET stream-http` + `POST control`/`control-batch`) with bounded buffering
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  agentCursorIdleMs,
  agentCursorLabel,
  COMPUTER_DIRECT_STUN_URL,
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
  COMPUTER_FRAME_FLAG_ROI_REFRESH,
  COMPUTER_STREAM_PACKET_AUDIO,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_HEADER_BYTES,
  COMPUTER_STREAM_PACKET_MEDIA,
  COMPUTER_WS_FLOW_PROTOCOL,
  type ComputerBinaryFrameMeta,
  ComputerControlEnvelope,
  type ComputerDirectMediaCandidate,
  ComputerRoutes,
  ComputerStreamFrameAck,
  type ComputerTurnAllocation,
  type ComputerTurnCredentials,
  type CursorPoseAction,
  decodeComputerStreamPacket,
  decodeCursorPoseBinary,
  encodeComputerStreamPacket,
  encodeCursorPoseBinary,
} from "@ramulus/core";
import { RELAY_BUFFER_BYTES } from "@ramulus/relay-transport";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import type { DeviceAccess } from "../connections/devices.ts";
import {
  type ComputerActor,
  type ComputerCoordinator,
  ComputerError,
  computerCaptureSize,
  computerStreamRate,
} from "./coordinator.ts";
import type {
  DaemonCursorPoseNotify,
  DaemonHelloInfo,
  DaemonMediaDirectCandidate,
  DaemonMediaDirectControlNotify,
  DaemonMediaDirectPoseNotify,
  DaemonMediaDirectStateNotify,
  DaemonMediaRtcControlNotify,
  DaemonMediaRtcPoseNotify,
  DaemonMediaRtcStateNotify,
  DaemonStreamStatsNotify,
  MediaPipeFrame,
  PersistentIpcClient,
} from "./ipc-client.ts";
import { DirectViewerRate } from "./viewer-rate.ts";

const STREAM_TICKET_TTL_MS = 30_000;
const MAX_STREAM_TICKETS = 512;
const MAX_DIRECT_TICKET_ACTORS = 512;
const TICKET_PRUNE_INTERVAL_MS = 5_000;
const WS_AUTH_DEADLINE_MS = 2_000;
const WEBRTC_HANDSHAKE_TIMEOUT_MS = 10_000;
const COMPUTER_WS_PROTOCOL = "ramulus-computer-v2";
const STREAM_TICKET_PROTOCOL_PREFIX = "ramulus-stream-ticket.";
const DEFAULT_HTTP_KEEPALIVE_MS = 15_000;
const DEFAULT_HTTP_POSE_INTERVAL_MS = 75; // ~13.3 Hz latest-wins cursor pose coalescing
const DEFAULT_ABR_STEP_DOWN_COOLDOWN_MS = 500;
const DEFAULT_ABR_STEP_UP_WINDOW_MS = 5_000;
const ABR_FLOOR_FPS = 5;
const ABR_FLOOR_BITRATE_BPS = 300_000;
// Free-tier Official Relay guardrails: cap live screen to lightweight snapshot cadence,
// mute continuous 50fps PCM audio, throttle cursor poses, and relax keepalives so Cloudflare
// Free Tier Durable Object frame/duration quotas stay well within ceiling.
const RELAY_LITE_MAX_FPS = 1;
const RELAY_LITE_MIN_FRAME_INTERVAL_MS = 2_000;
const RELAY_LITE_MAX_BITRATE_BPS = 250_000;
const RELAY_LITE_RATE = {
  maxFps: RELAY_LITE_MAX_FPS,
  maxBitrateBps: RELAY_LITE_MAX_BITRATE_BPS,
};
const RELAY_LITE_LIMIT = { ...RELAY_LITE_RATE, muteAudio: true };
const RELAY_LITE_KEEPALIVE_MS = 60_000;
const RELAY_LITE_POSE_INTERVAL_MS = 600;
const MAX_PENDING_CONTROL_PACKETS = 8;
const HTTP_QUEUE_BYTES = 128 * 1024;
const HTTP_OVERSIZED_ALLOWANCE_BYTES = 2 * 1024;
// Generous WS queue & receive window for high-resolution 60–120 FPS video so
// bursts and optional lossless refreshes never trigger 250–500ms IDR stall loops.
const WS_QUEUE_BYTES = 2 * 1024 * 1024;
const WS_RECEIVE_WINDOW_BYTES = 4 * 1024 * 1024;
const WS_RECEIVE_WINDOW_FRAMES = 48;
const WS_LOSSLESS_SKIP_BUFFERED_BYTES = 256 * 1024;
const WS_LOSSLESS_SKIP_INFLIGHT_BYTES = 1024 * 1024;
const WS_RECOVERY_BUFFERED_THRESHOLD_BYTES = 16 * 1024;
const RECOVERY_IDR_INTERVAL_MS = 250;
const WEBRTC_DISCONNECT_GRACE_MS = 4_000;
const RMC2_FRAME_SEQ_OFFSET = 8;

function patchWireMediaPacketSeqInPlace(packet: Uint8Array, adjustedSeq: number): Uint8Array {
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  view.setUint32(COMPUTER_STREAM_PACKET_HEADER_BYTES + RMC2_FRAME_SEQ_OFFSET, adjustedSeq >>> 0, true);
  return packet;
}

function wireMediaPacketWithAdjustedSeq(packet: Uint8Array, adjustedSeq: number): Uint8Array {
  return patchWireMediaPacketSeqInPlace(new Uint8Array(packet), adjustedSeq);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
// Valid 0x02 control packet with lightweight JSON payload; computer-client consumes it to reset its
// 35s read timeout and ignores unknown envelope types cleanly without firing callbacks.
const HTTP_KEEPALIVE_PACKET = encodeComputerStreamPacket(
  COMPUTER_STREAM_PACKET_CONTROL,
  textEncoder.encode('{"type":"ping"}'),
);
const LIVE_STATUS_CHANGED_PACKET = encodeComputerStreamPacket(
  COMPUTER_STREAM_PACKET_CONTROL,
  textEncoder.encode(JSON.stringify({ type: "live.status.changed" } satisfies ComputerControlEnvelope)),
);
const RELAY_LITE_NOTICE_PACKET = encodeComputerStreamPacket(
  COMPUTER_STREAM_PACKET_CONTROL,
  textEncoder.encode(JSON.stringify({ type: "stream.relay_lite", active: true, maxFps: 0.5, audioMuted: true })),
);
const hashTicket = (token: string) => createHash("sha256").update(token).digest("hex");

interface StreamTicketEntry {
  hash: string;
  sessionId: string;
  targetId: string;
  actor: ComputerActor;
  deviceGrantId: string | null;
  expiresAt: number;
}

interface SessionSubscriber {
  id: string;
  liveAudio?: ReturnType<ComputerCoordinator["openLiveAudio"]>;
  transport?: "local_ws" | "webrtc" | "relay_abr";
  usesRustMediaPlane?: boolean;
  requiresH264?: boolean;
  relayLite?: boolean;
  directRate?: DirectViewerRate;
  onMedia(frame: MediaPipeFrame, wirePacket: () => Uint8Array, exclusiveWireOwner?: boolean): void;
  onPacket(packet: Uint8Array): void;
  resetRateAdaptation?(): void;
  close(code?: number, reason?: string): void;
}

interface AnnouncedAgentCursor {
  sourceSessionId: string;
  actorIndex: number;
  actorId: string;
  label: string;
  nx: number;
  ny: number;
  rotationRad: number;
  action: CursorPoseAction;
  seq: number;
  lastPoseAt: number;
}

interface SessionFanout {
  sessionId: string;
  targetId: string | null;
  streamId: string | null;
  opening: Promise<void> | null;
  unsubscribeMedia: (() => void) | null;
  subscribers: Set<SessionSubscriber>;
  stopLiveStatus?: () => void;
  announcedActors: Map<number, AnnouncedAgentCursor>;
  lastRecoveryIdrAt: number;
  recoveryIdrTimer: NodeJS.Timeout | null;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

interface RustWebRtcPeerEntry {
  deviceGrantId: string | null;
  publicDirect: boolean;
  managed: boolean;
  turnTimeout?: NodeJS.Timeout;
  peerId: string;
  connectionId: string;
  actor: ComputerActor;
  actorId: string;
  sessionId: string;
  streamId: string;
  subscriber: SessionSubscriber;
  unwatchDevice: (() => void) | undefined;
  handshakeTimer: NodeJS.Timeout | undefined;
  disconnectTimer: NodeJS.Timeout | undefined;
  subscribed: boolean;
  closed: boolean;
}

export interface MediaBrokerOptions {
  coordinator: ComputerCoordinator;
  ipc: PersistentIpcClient;
  devices: DeviceAccess;
  allowedOrigins?: () => readonly string[];
  now?: () => number;
  httpKeepaliveIntervalMs?: number;
  httpPoseIntervalMs?: number;
  abrStepDownCooldownMs?: number;
  abrStepUpWindowMs?: number;
}

function isTrustedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  extraOrigins: readonly string[],
): boolean {
  if (!originHeader) return true; // Non-browser clients (CLI, Node)
  if (originHeader === "null" || originHeader === "file://") return true; // Packaged Electron Desktop (`file://`)
  if (originHeader === "capacitor://localhost" || originHeader === "ionic://localhost") return true; // Capacitor iOS/Android
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname)) return true;
  if (hostHeader && parsed.host === hostHeader) return true;
  if (extraOrigins.includes(parsed.origin)) return true;
  return false;
}

function parseProtocols(header: string | string[] | undefined): string[] {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return new Uint8Array(data as ArrayBufferLike);
}

function isVideoFrame(meta: ComputerBinaryFrameMeta): boolean {
  return meta.codec === "h264_annexb" || meta.codec === "hevc_annexb";
}

export class MediaBroker {
  private readonly coordinator: ComputerCoordinator;
  private readonly ipc: PersistentIpcClient;
  private readonly devices: DeviceAccess;
  private readonly allowedOrigins: () => readonly string[];
  private readonly now: () => number;
  private readonly httpKeepaliveIntervalMs: number;
  private readonly httpPoseIntervalMs: number;
  private readonly abrStepDownCooldownMs: number;
  private readonly abrStepUpWindowMs: number;

  private readonly tickets = new Map<string, StreamTicketEntry>();
  private readonly fanouts = new Map<string, SessionFanout>();
  // A viewer can disappear while stream.open still has no stream ID. Keep
  // tracking it through late disposal, even after removing the fanout.
  private readonly openingStreams = new Set<SessionFanout>();
  private readonly unconfirmedStreams = new Map<string, Set<string>>();
  private readonly directTickets = new Map<
    string,
    {
      sessionId: string;
      grantId: string;
      expiresAt: number;
      turn?: ComputerTurnCredentials;
      managed: boolean;
      turnExpiry?: number;
    }
  >();
  private readonly rustWebRtcPeers = new Map<string, RustWebRtcPeerEntry>();
  private readonly rustDirectConns = new Map<
    string,
    {
      connId: string;
      sessionId: string;
      actor: ComputerActor;
      deviceGrantId: string | null;
      subscriber: SessionSubscriber;
      unwatchDevice: (() => void) | undefined;
      closed: boolean;
    }
  >();
  private readonly directTicketActors = new Map<
    string,
    { sessionId: string; actor: ComputerActor; expiresAt: number; registering?: Promise<unknown> }
  >();
  private directCandidates: DaemonMediaDirectCandidate[] = [];
  private directConfiguredScopeKey: string | null = null;
  private readonly actorConnections = new Map<string, Set<string>>();
  private readonly wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols.has(COMPUTER_WS_FLOW_PROTOCOL)) return COMPUTER_WS_FLOW_PROTOCOL;
      return protocols.has(COMPUTER_WS_PROTOCOL) ? COMPUTER_WS_PROTOCOL : false;
    },
  });
  private readonly actorIndexMap = new Map<string, number>();
  private readonly lastCursorByLease = new WeakMap<{ actorId: string; label: string }, AnnouncedAgentCursor>();
  private readonly ticketPruneTimer: NodeJS.Timeout;
  private readonly unsubscribeRepo: (() => void) | null = null;
  private nextActorIndex = 1;
  private closed = false;

  private dismissCursors(sessionId: string): void {
    for (const fanout of this.fanouts.values()) {
      for (const [index, entry] of fanout.announcedActors) {
        if (entry.sourceSessionId !== sessionId) continue;
        fanout.announcedActors.delete(index);
        const packet = this.buildAnnouncedControlPacket(entry, true);
        for (const sub of fanout.subscribers) sub.onPacket(packet);
      }
    }
  }

  private readonly onCursorPose = (pose: DaemonCursorPoseNotify) => {
    // Only broadcast Agent cursor poses to viewers; human viewers render their own zero-latency local cursor.
    if (pose.actorKind !== "agent") return;

    const screenX = typeof pose.screenX === "number" && Number.isFinite(pose.screenX) ? pose.screenX : null;
    const screenY = typeof pose.screenY === "number" && Number.isFinite(pose.screenY) ? pose.screenY : null;

    const targets: SessionFanout[] = [];
    const direct = this.fanouts.get(pose.sessionId);
    const cursor = this.coordinator.agentCursor(pose.sessionId);
    if (pose.actorId === pose.sessionId && !cursor) return;
    const source = this.coordinator.getSessionFast(pose.sessionId);
    if (direct && direct.subscribers.size > 0) {
      targets.push(direct);
    }
    if (screenX !== null && screenY !== null) {
      for (const candidate of this.fanouts.values()) {
        if (candidate === direct || candidate.subscribers.size === 0) continue;
        const destination = this.coordinator.getSessionFast(candidate.sessionId);
        if (!source || !destination || source.workspaceId !== destination.workspaceId) continue;
        if (destination.target.kind === "window" && source.targetId !== destination.targetId) continue;
        const b = candidate.bounds;
        if (!b || b.width <= 0 || b.height <= 0) continue;
        if (screenX >= b.x && screenX <= b.x + b.width && screenY >= b.y && screenY <= b.y + b.height) {
          targets.push(candidate);
        }
      }
    }
    if (!cursor && targets.length === 0) return;

    const now = this.now();
    const actorId = cursor?.actorId ?? pose.actorId ?? "agent";
    const label = cursor?.label ?? agentCursorLabel({ customTitle: pose.label ?? null }, actorId);
    let actorIndex = this.actorIndexMap.get(actorId);
    if (actorIndex === undefined) {
      if (this.actorIndexMap.size >= 254) {
        const oldest = this.actorIndexMap.keys().next().value;
        if (oldest !== undefined) this.actorIndexMap.delete(oldest);
      }
      actorIndex = this.nextActorIndex;
      this.nextActorIndex = this.nextActorIndex >= 254 ? 1 : this.nextActorIndex + 1;
      this.actorIndexMap.set(actorId, actorIndex);
    }
    const project = (bounds: SessionFanout["bounds"]): AnnouncedAgentCursor => {
      const nx =
        screenX !== null && screenY !== null && bounds && bounds.width > 0
          ? Math.max(0, Math.min(1, (screenX - bounds.x) / bounds.width))
          : Math.max(0, Math.min(1, pose.nx));
      const ny =
        screenX !== null && screenY !== null && bounds && bounds.height > 0
          ? Math.max(0, Math.min(1, (screenY - bounds.y) / bounds.height))
          : Math.max(0, Math.min(1, pose.ny));
      return {
        sourceSessionId: pose.sessionId,
        actorIndex,
        actorId,
        label,
        nx,
        ny,
        rotationRad: pose.rotationRad,
        action: pose.action,
        seq: pose.seq,
        lastPoseAt: now,
      };
    };
    const local = project(direct?.bounds ?? source?.target.bounds ?? null);
    if (cursor) this.lastCursorByLease.set(cursor, local);
    for (const fanout of targets) {
      const entry = fanout === direct ? local : project(fanout.bounds);
      const previous = fanout.announcedActors.get(actorIndex);
      const needsAnnounce =
        !previous || previous.actorId !== actorId || previous.label !== label || !this.canReplayCursor(previous, now);
      const controlPacket = needsAnnounce ? this.buildAnnouncedControlPacket(entry) : null;
      fanout.announcedActors.set(actorIndex, entry);
      const binaryPose = encodeCursorPoseBinary(entry);
      const binaryPacket = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CURSOR_POSE, binaryPose);
      for (const sub of fanout.subscribers) {
        if (controlPacket) sub.onPacket(controlPacket);
        sub.onPacket(binaryPacket);
      }
    }
  };

  private readonly onStreamStats = (stats: DaemonStreamStatsNotify) => {
    for (const fanout of this.fanouts.values()) {
      if (fanout.streamId !== stats.streamId || fanout.subscribers.size === 0) continue;
      const envelope: ComputerControlEnvelope = {
        type: "stream.stats",
        fps: stats.fps,
        encodeUs: stats.encodeUs,
        bitrateBps: stats.bitrateBps,
        geometryEpoch: stats.geometryEpoch,
        droppedFrames: stats.droppedFrames,
        idlePaused: stats.idlePaused,
        ...(stats.pipeline && { pipeline: stats.pipeline }),
      };
      const packet = encodeComputerStreamPacket(
        COMPUTER_STREAM_PACKET_CONTROL,
        textEncoder.encode(JSON.stringify(envelope)),
      );
      for (const sub of fanout.subscribers) sub.onPacket(packet);
    }
  };

  private readonly onRustRtcState = (ev: DaemonMediaRtcStateNotify) => {
    const entry = this.rustWebRtcPeers.get(ev.peerId);
    if (!entry || entry.closed) return;
    if (ev.state === "closed") {
      this.closeRustWebRtcPeer(ev.peerId, false);
      return;
    }
    if (ev.state === "disconnected") {
      if (!entry.disconnectTimer) {
        entry.disconnectTimer = setTimeout(() => {
          entry.disconnectTimer = undefined;
          if (!entry.closed) this.closeRustWebRtcPeer(ev.peerId, true);
        }, WEBRTC_DISCONNECT_GRACE_MS).unref();
      }
      return;
    }
    if (ev.state === "connected") {
      if (entry.disconnectTimer) {
        clearTimeout(entry.disconnectTimer);
        entry.disconnectTimer = undefined;
      }
      if (!entry.subscribed) {
        try {
          if (entry.publicDirect) this.directMediaGrant(entry.sessionId, entry.actor, entry.managed);
          this.coordinator.assertSessionViewable(
            this.coordinator.getSession(entry.sessionId, entry.actor),
            entry.actor,
          );
        } catch {
          this.closeRustWebRtcPeer(ev.peerId, true);
          return;
        }
        clearTimeout(entry.handshakeTimer);
        entry.handshakeTimer = undefined;
        entry.subscribed = true;
        this.registerActorConnection(entry.sessionId, entry.actorId, entry.connectionId);
        this.coordinator.updateSessionTransport(entry.sessionId, "webrtc");
        // Replay recently active agent cursor identities over the control DataChannel.
        const fanout = this.fanouts.get(entry.sessionId);
        if (fanout) {
          const now = this.now();
          for (const announced of fanout.announcedActors.values()) {
            if (!this.canReplayCursor(announced, now)) continue;
            const pkt = this.buildAnnouncedControlPacket(announced);
            const decoded = decodeComputerStreamPacket(pkt);
            if (decoded && decoded.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
              void this.ipc
                .mediaRtcSendControl({ peerId: entry.peerId, json: textDecoder.decode(decoded.payload) })
                .catch(() => {});
            }
          }
        }
      }
    }
  };

  private readonly onRustRtcControl = (ev: DaemonMediaRtcControlNotify) => {
    const entry = this.rustWebRtcPeers.get(ev.peerId);
    if (!entry || entry.closed) return;
    try {
      const env = ComputerControlEnvelope.safeParse(JSON.parse(ev.text));
      if (!env.success) return;
      void this.dispatchStreamControl(entry.sessionId, env.data, entry.actor, entry.subscriber, (reply) => {
        if (entry.closed || !this.ipc.isConnected()) return;
        void this.ipc.mediaRtcSendControl({ peerId: entry.peerId, json: JSON.stringify(reply) }).catch(() => {});
      });
    } catch {
      // ignore malformed control payloads
    }
  };

  private readonly onRustRtcPose = (ev: DaemonMediaRtcPoseNotify) => {
    const entry = this.rustWebRtcPeers.get(ev.peerId);
    if (!entry || entry.closed) return;
    try {
      const bytes = Uint8Array.from(Buffer.from(ev.binaryBase64, "base64"));
      const pose = decodeCursorPoseBinary(bytes);
      if (pose) {
        this.coordinator.notifyPose(entry.sessionId, pose, entry.actor);
      }
    } catch {
      // ignore unauthorized or malformed pose frames
    }
  };

  private readonly onRustDirectState = (ev: DaemonMediaDirectStateNotify) => {
    if (ev.state === "disconnected") {
      this.closeRustDirectConn(ev.connId);
      return;
    }
    const existing = this.rustDirectConns.get(ev.connId);
    if (existing) return;
    const actorLookup = this.findDirectActor(ev.sessionId, ev.actorId, ev.deviceGrantId ?? null);
    if (!actorLookup) return;
    const subscriber: SessionSubscriber = {
      id: ev.connId,
      transport: "local_ws",
      usesRustMediaPlane: true,
      requiresH264: false,
      directRate: this.createDirectRate(),
      onMedia: () => {},
      onPacket: (packet) => {
        if (!this.ipc.isConnected()) return;
        const decoded = decodeComputerStreamPacket(packet);
        if (decoded && decoded.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
          void this.ipc
            .mediaDirectSendControl({ connId: ev.connId, json: textDecoder.decode(decoded.payload) })
            .catch(() => {});
        }
      },
      close: () => {
        this.closeRustDirectConn(ev.connId);
      },
    };
    const deviceGrantId = actorLookup.deviceGrant?.id ?? ev.deviceGrantId ?? null;
    const entry = {
      connId: ev.connId,
      sessionId: ev.sessionId,
      actor: actorLookup,
      deviceGrantId,
      subscriber,
      unwatchDevice: actorLookup.deviceGrant
        ? this.devices.watch(actorLookup.deviceGrant, () => {
            this.closeRustDirectConn(ev.connId);
            if (deviceGrantId && this.ipc.isConnected()) {
              void this.ipc.mediaDeviceRevoke({ deviceGrantId, reason: "device_revoked" }).catch(() => {});
            }
          })
        : undefined,
      closed: false,
    };
    this.rustDirectConns.set(ev.connId, entry);
    this.registerActorConnection(ev.sessionId, actorLookup.actorId, ev.connId);
    this.coordinator.updateSessionTransport(ev.sessionId, "local_ws");
    this.attachSubscriber(ev.sessionId, subscriber);
  };

  private readonly onRustDirectControl = (ev: DaemonMediaDirectControlNotify) => {
    const entry = this.rustDirectConns.get(ev.connId);
    if (!entry || entry.closed) return;
    try {
      const parsed = ComputerControlEnvelope.safeParse(JSON.parse(ev.text));
      if (!parsed.success) return;
      void this.dispatchStreamControl(entry.sessionId, parsed.data, entry.actor, entry.subscriber, (reply) => {
        if (entry.closed || !this.ipc.isConnected()) return;
        void this.ipc.mediaDirectSendControl({ connId: entry.connId, json: JSON.stringify(reply) }).catch(() => {});
      });
    } catch {
      // ignore malformed direct WS control JSON
    }
  };

  private readonly onRustDirectPose = (ev: DaemonMediaDirectPoseNotify) => {
    const entry = this.rustDirectConns.get(ev.connId);
    if (!entry || entry.closed) return;
    try {
      const bytes = Uint8Array.from(Buffer.from(ev.binaryBase64, "base64"));
      const pose = decodeCursorPoseBinary(bytes);
      if (pose) this.coordinator.notifyPose(entry.sessionId, pose, entry.actor);
    } catch {
      // ignore unauthorized pose
    }
  };

  private findDirectActor(sessionId: string, actorId: string, deviceGrantId: string | null): ComputerActor | null {
    const now = this.now();
    this.pruneExpiredTickets(now);
    for (const [key, item] of this.directTicketActors) {
      if (
        item.sessionId === sessionId &&
        item.actor.actorId === actorId &&
        (item.actor.deviceGrant?.id ?? null) === deviceGrantId
      ) {
        // Direct media tickets are single-use. Consume the Host-side actor
        // binding before returning it so duplicate native connection events
        // cannot authorize a second peer with the same bearer ticket.
        this.directTicketActors.delete(key);
        if (deviceGrantId) {
          const live = this.devices.liveGrant(deviceGrantId);
          if (!live) return null;
          return { ...item.actor, deviceGrant: live };
        }
        return item.actor;
      }
    }
    return null;
  }

  private closeRustDirectConn(connId: string): void {
    const entry = this.rustDirectConns.get(connId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    this.rustDirectConns.delete(connId);
    entry.unwatchDevice?.();
    this.detachSubscriber(entry.sessionId, entry.subscriber);
    const remaining = this.unregisterActorConnection(entry.sessionId, entry.actor.actorId, entry.connId);
    this.coordinator.revokeOnDisconnect(entry.sessionId, entry.connId, {
      connectionId: entry.connId,
      actorId: entry.actor.actorId,
      remainingActorConnections: remaining,
    });
  }

  private isRustDirectWsEnabled(hello: DaemonHelloInfo | null | undefined): boolean {
    const raw = process.env.RAMULUS_RUST_DIRECT_WS?.trim().toLowerCase();
    if (raw === "0" || raw === "false") return false;
    return Boolean(hello?.capabilities?.media?.directWs);
  }

  private pruneExpiredTickets(now = this.now()): void {
    for (const [hash, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(hash);
    }
    for (const [id, entry] of this.directTickets) {
      if (entry.expiresAt <= now) this.directTickets.delete(id);
    }
    for (const [hash, entry] of this.directTicketActors) {
      if (entry.expiresAt > now) continue;
      this.directTicketActors.delete(hash);
      if (!this.closed && this.ipc.isConnected()) {
        void this.ipc.mediaTicketRevoke({ ticketHash: hash }, AbortSignal.timeout(1_500)).catch(() => {});
      }
    }
  }

  private reserveDirectTicketActor(
    hash: string,
    entry: {
      sessionId: string;
      actor: ComputerActor;
      expiresAt: number;
      registering?: Promise<unknown>;
    },
  ): void {
    this.pruneExpiredTickets();
    while (this.directTicketActors.size >= MAX_DIRECT_TICKET_ACTORS) {
      const oldest = this.directTicketActors.keys().next().value;
      if (!oldest) break;
      this.directTicketActors.delete(oldest);
      if (this.ipc.isConnected()) {
        void this.ipc.mediaTicketRevoke({ ticketHash: oldest }, AbortSignal.timeout(1_500)).catch(() => {});
      }
    }
    this.directTicketActors.set(hash, entry);
  }

  async configureDirectMedia(scope: {
    bindLoopback?: boolean;
    bindLan?: boolean;
    bindTailscale?: boolean;
    allowedOrigins?: string[];
  }): Promise<ComputerDirectMediaCandidate[]> {
    const hello = this.ipc.helloInfo();
    if (!this.ipc.isConnected() || !this.isRustDirectWsEnabled(hello)) {
      this.directCandidates = [];
      return [];
    }
    const origins = [...new Set([...(scope.allowedOrigins ?? []), ...this.allowedOrigins()])].sort();
    const scopeKey = JSON.stringify({
      l: scope.bindLoopback !== false,
      lan: Boolean(scope.bindLan),
      ts: Boolean(scope.bindTailscale),
      o: origins,
    });
    if (scopeKey === this.directConfiguredScopeKey && this.directCandidates.length > 0) {
      return this.mapDirectCandidates(this.directCandidates);
    }
    const res = await this.ipc.mediaDirectConfigure({
      bindLoopback: scope.bindLoopback !== false,
      bindLan: Boolean(scope.bindLan),
      bindTailscale: Boolean(scope.bindTailscale),
      allowedOrigins: origins,
    });
    this.directConfiguredScopeKey = scopeKey;
    this.directCandidates = res.candidates ?? [];
    return this.mapDirectCandidates(this.directCandidates);
  }

  private mapDirectCandidates(
    raw: readonly DaemonMediaDirectCandidate[],
    filter?: { allowLan: boolean; allowTailscale: boolean },
  ): ComputerDirectMediaCandidate[] {
    const out: ComputerDirectMediaCandidate[] = [];
    for (const c of raw) {
      if (c.scope === "public") continue;
      if (c.scope === "lan" && filter && !filter.allowLan) continue;
      if (c.scope === "tailscale" && filter && !filter.allowTailscale) continue;
      out.push({
        kind: c.scope,
        url: c.url,
      });
    }
    return out;
  }

  private readonly onIpcDisconnected = () => {
    this.directCandidates = [];
    this.directConfiguredScopeKey = null;
    for (const connId of [...this.rustDirectConns.keys()]) {
      this.closeRustDirectConn(connId);
    }
    for (const peerId of [...this.rustWebRtcPeers.keys()]) {
      this.closeRustWebRtcPeer(peerId, false);
    }
    for (const fanout of [...this.fanouts.values()]) {
      if (fanout.recoveryIdrTimer) {
        clearTimeout(fanout.recoveryIdrTimer);
        fanout.recoveryIdrTimer = null;
      }
      fanout.unsubscribeMedia?.();
      fanout.unsubscribeMedia = null;
      fanout.streamId = null;
      this.coordinator.unregisterSessionStream(fanout.sessionId);
      for (const sub of [...fanout.subscribers]) {
        this.detachSubscriber(fanout.sessionId, sub);
        sub.close(1012, "Ramulus Computer daemon disconnected");
      }
    }
  };

  constructor(options: MediaBrokerOptions) {
    this.coordinator = options.coordinator;
    this.ipc = options.ipc;
    this.devices = options.devices;
    this.allowedOrigins = options.allowedOrigins ?? (() => []);
    this.now = options.now ?? Date.now;
    this.ticketPruneTimer = setInterval(() => this.pruneExpiredTickets(), TICKET_PRUNE_INTERVAL_MS);
    this.ticketPruneTimer.unref?.();
    this.httpKeepaliveIntervalMs = Math.max(10, options.httpKeepaliveIntervalMs ?? DEFAULT_HTTP_KEEPALIVE_MS);
    this.httpPoseIntervalMs = Math.max(1, options.httpPoseIntervalMs ?? DEFAULT_HTTP_POSE_INTERVAL_MS);
    this.abrStepDownCooldownMs = Math.max(0, options.abrStepDownCooldownMs ?? DEFAULT_ABR_STEP_DOWN_COOLDOWN_MS);
    this.abrStepUpWindowMs = Math.max(0, options.abrStepUpWindowMs ?? DEFAULT_ABR_STEP_UP_WINDOW_MS);

    this.wss.on("error", (err) => {
      console.error("[computer:media-broker] WebSocketServer error:", err);
    });
    this.ipc.on("cursor.pose", this.onCursorPose);
    this.ipc.on("stream.stats", this.onStreamStats);
    this.ipc.on("media.rtc.state", this.onRustRtcState);
    this.ipc.on("media.rtc.control", this.onRustRtcControl);
    this.ipc.on("media.rtc.pose", this.onRustRtcPose);
    this.ipc.on("media.direct.state", this.onRustDirectState);
    this.ipc.on("media.direct.control", this.onRustDirectControl);
    this.ipc.on("media.direct.pose", this.onRustDirectPose);
    this.ipc.on("disconnected", this.onIpcDisconnected);
    if (typeof this.coordinator.repo.subscribe === "function") {
      this.unsubscribeRepo = this.coordinator.repo.subscribe((ev) => {
        if (
          ev.type === "computer.settings.upserted" &&
          (!ev.settings.streaming.allowPublicDirect ||
            !ev.settings.streaming.allowManagedTurn ||
            ev.settings.streaming.remoteAccess !== "relay")
        ) {
          const revoked = (managed: boolean) =>
            ev.settings.streaming.remoteAccess !== "relay" ||
            !(managed ? ev.settings.streaming.allowManagedTurn : ev.settings.streaming.allowPublicDirect);
          for (const [id, ticket] of this.directTickets) if (revoked(ticket.managed)) this.directTickets.delete(id);
          for (const peer of [...this.rustWebRtcPeers.values()]) {
            if (peer.publicDirect && revoked(peer.managed)) this.closeRustWebRtcPeer(peer.peerId, true);
          }
        }
        if (ev.type === "computer.session.removed") {
          this.dismissCursors(ev.sessionId);
          this.unconfirmedStreams.delete(ev.sessionId);
          void this.closeSession(ev.sessionId);
        } else if (ev.type === "computer.session.upserted") {
          if (ev.session.controller.kind !== "agent") this.dismissCursors(ev.session.id);
          const fanout = this.fanouts.get(ev.session.id);
          if (fanout && fanout.targetId !== ev.session.targetId) {
            // A viewer of the old window needs a fresh media ticket. Do not
            // send the new window to subscribers of the previous target.
            void this.closeSession(ev.session.id);
            return;
          }
          if (fanout) {
            fanout.bounds = ev.session.target.bounds;
          }
        }
      });
    }
  }

  private async closeNativeStream(sessionId: string, streamId: string): Promise<boolean> {
    const result = this.ipc.isConnected()
      ? await this.ipc.closeStream({ streamId }, AbortSignal.timeout(1_500)).catch(() => null)
      : null;
    const closed =
      !!result &&
      typeof result === "object" &&
      (("closed" in result && result.closed === true) || ("ok" in result && result.ok === true));
    const unconfirmed = this.unconfirmedStreams.get(sessionId);
    if (closed) {
      unconfirmed?.delete(streamId);
      if (!unconfirmed?.size) this.unconfirmedStreams.delete(sessionId);
    } else if (!this.closed && this.coordinator.getSessionFast(sessionId)?.state === "stopped") {
      const ids = unconfirmed ?? new Set<string>();
      ids.add(streamId);
      this.unconfirmedStreams.set(sessionId, ids);
    }
    return closed;
  }

  /** Tears down all viewers, WebRTC peers, media pipes, and stream tickets for a closed session. */
  closeSession(sessionId: string, reason = "session_closed"): Promise<boolean> {
    // Disconnect synchronous Host paths first. Detaching the last Rust peer
    // must not race a separate, unobserved closeStream for this fanout.
    const fanout = this.fanouts.get(sessionId);
    this.fanouts.delete(sessionId);
    fanout?.stopLiveStatus?.();
    const checks: Promise<boolean>[] = [];
    // Never make the stop wait for native startup. A new stop request can
    // confirm once an abandoned open has returned and its stream is closed.
    if ([...this.openingStreams].some((pending) => pending.sessionId === sessionId))
      checks.push(Promise.resolve(false));
    for (const id of this.unconfirmedStreams.get(sessionId) ?? []) checks.push(this.closeNativeStream(sessionId, id));
    const native = this.ipc.helloInfo()?.capabilities?.media;
    let nativeAccess = reason === "emergency_stop" && Boolean(native?.directWs || native?.rustWebrtc);
    for (const [id, entry] of this.directTicketActors) {
      if (entry.sessionId !== sessionId) continue;
      nativeAccess = true;
      this.directTicketActors.delete(id);
      if (entry.registering) {
        // A native registration can finish after a concurrent session revoke.
        // Revoke that exact ticket too and wait for its response before acknowledging.
        checks.push(
          entry.registering.then(async () => {
            const response = await this.ipc.mediaTicketRevoke({ ticketHash: id }, AbortSignal.timeout(1_500));
            return typeof response.revoked === "boolean";
          }),
        );
      }
    }
    for (const [id, grant] of this.directTickets) {
      if (grant.sessionId === sessionId) this.directTickets.delete(id);
    }
    for (const [hash, entry] of this.tickets) {
      if (entry.sessionId === sessionId) this.tickets.delete(hash);
    }
    for (const [peerId, entry] of [...this.rustWebRtcPeers.entries()]) {
      if (entry.sessionId === sessionId) {
        nativeAccess = true;
        this.closeRustWebRtcPeer(peerId, false);
      }
    }
    for (const [connId, entry] of [...this.rustDirectConns.entries()]) {
      if (entry.sessionId === sessionId) {
        nativeAccess = true;
        this.closeRustDirectConn(connId);
      }
    }
    // Even a never-used direct ticket has been registered in the daemon.
    if (nativeAccess) {
      checks.push(
        this.ipc.isConnected()
          ? this.ipc
              .mediaSessionRevoke({ sessionId, reason }, AbortSignal.timeout(1_500))
              .then((r) => Number.isInteger(r.closedPeers) && r.closedPeers >= 0)
          : Promise.resolve(false),
      );
    }
    if (fanout) {
      if (fanout.recoveryIdrTimer) clearTimeout(fanout.recoveryIdrTimer);
      fanout.recoveryIdrTimer = null;
      fanout.unsubscribeMedia?.();
      fanout.unsubscribeMedia = null;
      const streamId = fanout.streamId;
      fanout.streamId = null;
      this.coordinator.unregisterSessionStream(sessionId);
      for (const sub of [...fanout.subscribers]) {
        fanout.subscribers.delete(sub);
        try {
          sub.liveAudio?.close();
          sub.close(1001, "Computer session closed");
        } catch {
          // A failed viewer must not keep other subscribers or the capture alive.
          checks.push(Promise.resolve(false));
        }
      }
      if (streamId) checks.push(this.closeNativeStream(sessionId, streamId));
    }
    return Promise.allSettled(checks).then((rows) => rows.every((r) => r.status === "fulfilled" && r.value));
  }

  // ── Single-use 30s Stream Tickets ──

  issueStreamTicket(
    sessionId: string,
    actor: ComputerActor,
  ): {
    ticket: string;
    expiresAt: number;
    wsPath: string;
  } {
    const session = this.coordinator.getSession(sessionId, actor);
    this.coordinator.assertSessionViewable(session, actor);

    const now = this.now();
    this.pruneExpiredTickets(now);
    while (this.tickets.size >= MAX_STREAM_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }

    const token = randomBytes(32).toString("base64url");
    const hash = hashTicket(token);
    const expiresAt = now + STREAM_TICKET_TTL_MS;
    this.tickets.set(hash, {
      hash,
      sessionId,
      targetId: session.targetId,
      actor,
      deviceGrantId: actor.deviceGrant?.id ?? null,
      expiresAt,
    });

    return {
      ticket: token,
      expiresAt,
      wsPath: ComputerRoutes.stream(sessionId),
    };
  }

  async issueStreamTicketWithDirect(
    sessionId: string,
    actor: ComputerActor,
    opts?: { allowLan?: boolean; allowTailscale?: boolean; signal?: AbortSignal },
  ): Promise<{
    ticket: string;
    expiresAt: number;
    wsPath: string;
    fallbackWsPath: string;
    directCandidates?: ComputerDirectMediaCandidate[];
  }> {
    const base = this.issueStreamTicket(sessionId, actor);
    const hash = hashTicket(base.ticket);
    const hello = this.ipc.helloInfo();
    if (!this.ipc.isConnected() || !this.isRustDirectWsEnabled(hello)) {
      return { ...base, fallbackWsPath: base.wsPath };
    }
    try {
      const allowLan = Boolean(opts?.allowLan);
      const allowTailscale = Boolean(opts?.allowTailscale);
      await this.configureDirectMedia({
        bindLoopback: true,
        bindLan: allowLan,
        bindTailscale: allowTailscale,
      });
      if (!this.tickets.has(hash)) throw new ComputerError(409, "session_stopped", "Stream ticket was revoked");
      const streamId = await this.ensureFanoutStreamId(sessionId, actor, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      if (!this.tickets.has(hash)) throw new ComputerError(409, "session_stopped", "Stream ticket was revoked");
      const registering = this.ipc.mediaTicketRegister(
        {
          ticketHash: hash,
          sessionId,
          streamId,
          actorId: actor.actorId,
          deviceGrantId: actor.deviceGrant?.id ?? null,
          expiresAtMs: base.expiresAt,
          allowLan,
          allowTailscale,
        },
        opts?.signal,
      );
      this.reserveDirectTicketActor(hash, { sessionId, actor, expiresAt: base.expiresAt + 5_000, registering });
      const reg = await registering;
      const entry = this.directTicketActors.get(hash);
      if (!entry || !this.tickets.has(hash))
        throw new ComputerError(409, "session_stopped", "Stream ticket was revoked");
      delete entry.registering;
      if (reg.candidates.length > 0) {
        this.directCandidates = reg.candidates;
      }
      const directCandidates = this.mapDirectCandidates(this.directCandidates, { allowLan, allowTailscale });
      return {
        ...base,
        fallbackWsPath: base.wsPath,
        ...(directCandidates.length > 0 ? { directCandidates } : {}),
      };
    } catch {
      if (!this.tickets.has(hash)) throw new ComputerError(409, "session_stopped", "Stream ticket was revoked");
      // Never block viewer startup if direct Rust WS probe setup fails; fall back seamlessly to Host wsPath.
      return { ...base, fallbackWsPath: base.wsPath };
    }
  }

  consumeStreamTicket(sessionId: string, token: string, opts?: { requireDeviceGrant?: boolean }): ComputerActor | null {
    if (!token || token.length < 16 || token.length > 256) return null;
    const hash = hashTicket(token);
    const entry = this.tickets.get(hash);
    if (!entry) return null;
    if (opts?.requireDeviceGrant && !entry.deviceGrantId) {
      // Do not consume a local operator's single-use ticket on a rejected cross-origin probe.
      return null;
    }
    this.tickets.delete(hash); // Single-use: consume immediately
    const session = this.coordinator.getSessionFast(sessionId);
    if (session?.targetId !== entry.targetId || session.state === "closed" || session.state === "stopped") return null;
    if (entry.expiresAt <= this.now() || entry.sessionId !== sessionId) return null;
    if (entry.deviceGrantId) {
      const live = this.devices.liveGrant(entry.deviceGrantId);
      if (!live) return null;
      return { ...entry.actor, deviceGrant: live };
    }
    return entry.actor;
  }

  // ── Path A: Loopback Binary WS ──

  matchStreamSessionId(urlPath: string | undefined): string | null {
    if (!urlPath) return null;
    let pathname: string;
    try {
      pathname = new URL(urlPath, "http://127.0.0.1").pathname;
    } catch {
      return null;
    }
    const m = /^\/api\/computer\/sessions\/([^/]+)\/stream$/.exec(pathname);
    if (!m?.[1]) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const sessionId = this.matchStreamSessionId(req.url);
    if (!sessionId) return false;
    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return true;
    }

    const trustedOrigin = isTrustedOrigin(req.headers.origin, req.headers.host, this.allowedOrigins());
    const protocols = parseProtocols(req.headers["sec-websocket-protocol"]);
    const ticketProto = protocols.find((p) => p.startsWith(STREAM_TICKET_PROTOCOL_PREFIX));
    let preAuthActor: ComputerActor | null = null;
    if (ticketProto) {
      const token = ticketProto.slice(STREAM_TICKET_PROTOCOL_PREFIX.length);
      // Cross-origin direct WS (e.g. Host A Web UI -> paired Host B LAN/Tailscale IP) is allowed
      // strictly for bearer-authenticated paired device grants without consuming local operator tickets.
      preAuthActor = this.consumeStreamTicket(sessionId, token, { requireDeviceGrant: !trustedOrigin });
      if (!preAuthActor) {
        rejectUpgrade(socket, trustedOrigin ? 401 : 403, trustedOrigin ? "Unauthorized" : "Forbidden");
        return true;
      }
    } else if (!trustedOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachWebSocket(ws, sessionId, preAuthActor);
    });
    return true;
  }

  private attachWebSocket(ws: WebSocket, sessionId: string, preAuthActor: ComputerActor | null): void {
    const connectionId = randomUUID();
    let actor: ComputerActor | null = preAuthActor;
    let unwatchDevice: (() => void) | undefined;
    let subscribed = false;
    let authDeadline: NodeJS.Timeout | null = null;
    let waitingForVideoKeyframe = false;
    let skippedOptionalLossless = 0;
    const useReceiveWindow = ws.protocol === COMPUTER_WS_FLOW_PROTOCOL;
    const inFlight: { seq: number; bytes: number }[] = [];
    let inFlightBytes = 0;
    const directRate = this.createDirectRate();

    const onMediaSent = (error?: Error) => {
      if (
        !error &&
        subscribed &&
        waitingForVideoKeyframe &&
        ws.bufferedAmount <= WS_RECOVERY_BUFFERED_THRESHOLD_BYTES &&
        inFlight.length <= WS_RECEIVE_WINDOW_FRAMES / 2 &&
        inFlightBytes <= WS_RECEIVE_WINDOW_BYTES / 2
      ) {
        this.requestRecoveryIdr(sessionId);
      }
    };
    const acknowledgeFrame = (ack: ComputerStreamFrameAck) => {
      const acknowledged = inFlight.findIndex((frame) => frame.seq === ack.frameSeq);
      if (acknowledged < 0) return;
      for (const frame of inFlight.splice(0, acknowledged + 1)) inFlightBytes -= frame.bytes;
      directRate.setDisplayLimit(ack.playbackFpsLimit);
      this.applyDirectLimit(sessionId, subscriber);
      onMediaSent();
    };
    const onControl = (json: string, verifiedActor: ComputerActor) => {
      this.handleIncomingControlJson(
        json,
        sessionId,
        verifiedActor,
        subscriber,
        ws,
        useReceiveWindow ? acknowledgeFrame : undefined,
      );
    };

    const subscriber: SessionSubscriber = {
      id: connectionId,
      transport: "local_ws",
      directRate,
      onMedia: ({ meta, rawFrame }, wirePacket, exclusiveWireOwner) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const video = isVideoFrame(meta);
        const videoKeyframe = video && (meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME) !== 0;
        const queued = ws.bufferedAmount;
        const bytes = rawFrame.byteLength + COMPUTER_STREAM_PACKET_HEADER_BYTES;
        if (!video) {
          // Optional lossless static refresh must never starve active video motion
          // or exhaust the receive window and force an IDR recovery stall.
          if (queued > WS_LOSSLESS_SKIP_BUFFERED_BYTES || inFlightBytes > WS_LOSSLESS_SKIP_INFLIGHT_BYTES) {
            skippedOptionalLossless++;
            return;
          }
          const basePkt = wirePacket();
          const wireSeq = (meta.frameSeq - skippedOptionalLossless) >>> 0;
          const outPkt =
            skippedOptionalLossless > 0
              ? exclusiveWireOwner
                ? patchWireMediaPacketSeqInPlace(basePkt, wireSeq)
                : wireMediaPacketWithAdjustedSeq(basePkt, wireSeq)
              : basePkt;
          if (useReceiveWindow) {
            inFlight.push({ seq: wireSeq, bytes: Math.min(bytes, 128 * 1024) });
            inFlightBytes += Math.min(bytes, 128 * 1024);
          }
          ws.send(outPkt, onMediaSent);
          return;
        }
        if (
          (queued > 0 && queued + bytes > WS_QUEUE_BYTES) ||
          inFlight.length >= WS_RECEIVE_WINDOW_FRAMES ||
          (inFlightBytes > 0 && inFlightBytes + bytes > WS_RECEIVE_WINDOW_BYTES)
        ) {
          // One response per broken prediction chain. Subsequent deltas may
          // all be blocked by the same outstanding frame.
          if (!waitingForVideoKeyframe) {
            waitingForVideoKeyframe = true;
            this.applyDirectLimit(sessionId, subscriber, "backpressure");
          }
          return;
        }
        if (video && !videoKeyframe && waitingForVideoKeyframe) {
          onMediaSent();
          return;
        }
        if (videoKeyframe) waitingForVideoKeyframe = false;
        directRate.noteVideo();
        const basePkt = wirePacket();
        const wireSeq = (meta.frameSeq - skippedOptionalLossless) >>> 0;
        const outPkt =
          skippedOptionalLossless > 0
            ? exclusiveWireOwner
              ? patchWireMediaPacketSeqInPlace(basePkt, wireSeq)
              : wireMediaPacketWithAdjustedSeq(basePkt, wireSeq)
            : basePkt;
        if (useReceiveWindow) {
          inFlight.push({ seq: wireSeq, bytes });
          inFlightBytes += bytes;
        }
        ws.send(outPkt, onMediaSent);
      },
      onPacket: (packet) => {
        if (ws.readyState === WebSocket.OPEN) {
          if (
            (packet[0] === COMPUTER_STREAM_PACKET_CURSOR_POSE || packet[0] === COMPUTER_STREAM_PACKET_AUDIO) &&
            ws.bufferedAmount >= WS_QUEUE_BYTES
          ) {
            return;
          }
          ws.send(packet);
        }
      },
      close: (code = 1001, reason = "Session closed") => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason.slice(0, 120));
        }
      },
    };

    const activate = (verifiedActor: ComputerActor) => {
      actor = verifiedActor;
      if (authDeadline) {
        clearTimeout(authDeadline);
        authDeadline = null;
      }
      if (verifiedActor.deviceGrant) {
        unwatchDevice = this.devices.watch(verifiedActor.deviceGrant, () => {
          ws.close(4003, "Device grant revoked");
        });
      }
      subscribed = true;
      this.registerActorConnection(sessionId, verifiedActor.actorId, connectionId);
      this.coordinator.updateSessionTransport(sessionId, "local_ws");
      this.attachSubscriber(sessionId, subscriber);
    };

    if (actor) {
      activate(actor);
    } else {
      authDeadline = setTimeout(() => {
        if (!actor && ws.readyState === WebSocket.OPEN) {
          ws.close(4001, "Stream ticket auth timeout");
        }
      }, WS_AUTH_DEADLINE_MS);
      authDeadline.unref?.();
    }

    ws.on("message", (raw, isBinary) => {
      const bytes = rawDataToUint8Array(raw);
      if (!actor) {
        if (isBinary) {
          ws.close(4001, "Expected JSON ticket auth frame");
          return;
        }
        try {
          const msg = JSON.parse(textDecoder.decode(bytes)) as { type?: string; ticket?: string };
          if (msg.type !== "auth" || typeof msg.ticket !== "string") {
            ws.close(4001, "Invalid auth frame");
            return;
          }
          const verified = this.consumeStreamTicket(sessionId, msg.ticket);
          if (!verified) {
            ws.close(4001, "Invalid or expired stream ticket");
            return;
          }
          activate(verified);
        } catch {
          ws.close(4001, "Malformed auth frame");
        }
        return;
      }

      if (isBinary) {
        const packet = decodeComputerStreamPacket(bytes);
        if (packet) {
          if (packet.packetType === COMPUTER_STREAM_PACKET_CURSOR_POSE) {
            const pose = decodeCursorPoseBinary(packet.payload);
            if (pose) {
              try {
                this.coordinator.notifyPose(sessionId, pose, actor);
              } catch {
                // ignore unauthorized pose frames
              }
            }
            return;
          }
          if (packet.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
            onControl(textDecoder.decode(packet.payload), actor);
            return;
          }
        }
        const rawPose = decodeCursorPoseBinary(bytes);
        if (rawPose) {
          try {
            this.coordinator.notifyPose(sessionId, rawPose, actor);
          } catch {
            // ignore unauthorized pose frames
          }
        }
        return;
      }

      onControl(textDecoder.decode(bytes), actor);
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (authDeadline) {
        clearTimeout(authDeadline);
        authDeadline = null;
      }
      unwatchDevice?.();
      unwatchDevice = undefined;
      if (subscribed) {
        subscribed = false;
        this.detachSubscriber(sessionId, subscriber);
      }
      if (actor) {
        const remaining = this.unregisterActorConnection(sessionId, actor.actorId, connectionId);
        this.coordinator.revokeOnDisconnect(sessionId, connectionId, {
          connectionId,
          actorId: actor.actorId,
          remainingActorConnections: remaining,
        });
      }
    };

    ws.once("close", cleanup);
    ws.on("error", cleanup);
  }

  private handleIncomingControlJson(
    raw: string,
    sessionId: string,
    actor: ComputerActor,
    subscriber: SessionSubscriber,
    ws: WebSocket,
    onFrameAck?: (ack: ComputerStreamFrameAck) => void,
  ): void {
    let parsed: ReturnType<typeof ComputerControlEnvelope.safeParse>;
    try {
      const envelope = JSON.parse(raw);
      if (onFrameAck && envelope?.type === "stream.frame_ack") {
        const ack = ComputerStreamFrameAck.safeParse(envelope);
        if (ack.success) onFrameAck(ack.data);
        return;
      }
      parsed = ComputerControlEnvelope.safeParse(envelope);
    } catch {
      return;
    }
    if (!parsed.success) return;
    void this.dispatchStreamControl(sessionId, parsed.data, actor, subscriber, (reply) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (reply.type === "live.audio.output" && ws.bufferedAmount >= WS_QUEUE_BYTES) return;
      ws.send(
        encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CONTROL, textEncoder.encode(JSON.stringify(reply))),
        () => {},
      );
    });
  }

  private readonly controlInputChains = new Map<string, Promise<void>>();

  private dispatchStreamControl(
    sessionId: string,
    envelope: ComputerControlEnvelope,
    actor: ComputerActor,
    subscriber: SessionSubscriber,
    send: (reply: ComputerControlEnvelope) => void,
  ): Promise<void> {
    if (
      envelope.type === "live.audio.open" ||
      envelope.type === "live.audio.close" ||
      envelope.type === "live.audio.input"
    ) {
      const { channelId, liveRunId } = envelope;
      if (envelope.type === "live.audio.open") {
        try {
          subscriber.liveAudio?.close();
          delete subscriber.liveAudio;
          subscriber.liveAudio = this.coordinator.openLiveAudio(sessionId, liveRunId, channelId, actor, send);
          send({ type: "live.audio.state", channelId, liveRunId, state: "ready" });
        } catch {
          send({ type: "live.audio.state", channelId, liveRunId, state: "denied" });
        }
      } else if (subscriber.liveAudio?.channelId === channelId && subscriber.liveAudio.liveRunId === liveRunId) {
        if (envelope.type === "live.audio.input") subscriber.liveAudio.push(envelope.seq, envelope.pcm16);
        else {
          subscriber.liveAudio.close();
          delete subscriber.liveAudio;
        }
      }
      return Promise.resolve();
    }
    if (
      envelope.type === "live.status.changed" ||
      envelope.type === "live.audio.output" ||
      envelope.type === "live.audio.state"
    )
      return Promise.resolve();
    if (envelope.type === "stream.telemetry") {
      this.applyDirectLimit(sessionId, subscriber, envelope);
      return Promise.resolve();
    }
    const run = async () => {
      let reply: ComputerControlEnvelope | undefined;
      try {
        const result = await this.coordinator.dispatchControl(sessionId, envelope, actor);
        if (envelope.type === "input") {
          reply = { type: "input.result", seq: envelope.seq, outcome: { ok: true } };
        } else {
          const parsed = ComputerControlEnvelope.safeParse(result);
          if (parsed.success) reply = parsed.data;
        }
      } catch (error) {
        if (envelope.type === "input") {
          const code = error instanceof ComputerError ? error.code : "input_failed";
          const message = error instanceof ComputerError ? error.message : "Computer input failed";
          reply = { type: "input.result", seq: envelope.seq, outcome: { ok: false, code, message } };
        }
      }
      if (reply) send(reply);
    };
    if (envelope.type !== "input") {
      return run();
    }
    // Preserve strict per-session FIFO order for pipelined input envelopes while keeping
    // non-input control messages (ping, hit_test, telemetry, request_idr) fully concurrent.
    const prev = this.controlInputChains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.controlInputChains.set(sessionId, next);
    void next.finally(() => {
      if (this.controlInputChains.get(sessionId) === next) {
        this.controlInputChains.delete(sessionId);
      }
    });
    return next;
  }

  // ── Path B: Native Rust WebRTC (ramulus-media-rtc / str0m) ──

  private directMediaGrant(sessionId: string, actor: ComputerActor, managed = false): string {
    const { streaming } = this.coordinator.getSettings();
    const grant = actor.deviceGrant && this.devices.liveGrant(actor.deviceGrant.id);
    if (
      this.closed ||
      actor.kind !== "device" ||
      !grant ||
      !grant.paths.includes("relay") ||
      !(managed ? streaming.allowManagedTurn : streaming.allowPublicDirect) ||
      streaming.remoteAccess !== "relay"
    ) {
      throw new ComputerError(403, "forbidden", "Public direct media is disabled for this device");
    }
    const current = { ...actor, deviceGrant: grant };
    this.coordinator.assertSessionViewable(this.coordinator.getSession(sessionId, current), current);
    return grant.id;
  }

  async prepareManagedMedia(
    sessionId: string,
    actor: ComputerActor,
    allocate: () => Promise<ComputerTurnAllocation>,
    signal: AbortSignal,
  ) {
    this.directMediaGrant(sessionId, actor, true);
    signal.throwIfAborted();
    // Reserve before issuance so revocation, session closure and capacity limits cover the await.
    const { directTicket } = this.prepareDirectMedia(sessionId, actor, true);
    try {
      const pair = await allocate();
      signal.throwIfAborted();
      const ticket = this.directTickets.get(directTicket);
      if (
        !ticket ||
        ticket.expiresAt <= this.now() ||
        ticket.grantId !== this.directMediaGrant(sessionId, actor, true) ||
        pair.expiresAt <= this.now() + 15_000
      )
        throw new ComputerError(403, "forbidden", "Managed media is unavailable");
      ticket.turn = pair.host;
      ticket.turnExpiry = pair.expiresAt;
      return {
        directTicket,
        device: pair.device,
        expiresAt: pair.expiresAt,
        iceTransportPolicy: pair.iceTransportPolicy,
      };
    } catch (error) {
      this.directTickets.delete(directTicket);
      throw error;
    }
  }

  prepareDirectMedia(sessionId: string, actor: ComputerActor, managed = false): { directTicket: string } {
    const session = this.coordinator.getSession(sessionId, actor);
    this.coordinator.assertSessionViewable(session, actor);
    const grantId = this.directMediaGrant(sessionId, actor, managed);
    const now = this.now();
    this.pruneExpiredTickets(now);
    for (const [id, ticket] of this.directTickets) {
      if (ticket.expiresAt <= now) this.directTickets.delete(id);
    }
    if (this.directTickets.size >= 128) throw new ComputerError(429, "busy", "Too many media negotiations");
    const directTicket = randomUUID();
    this.directTickets.set(directTicket, { sessionId, grantId, managed, expiresAt: now + 15_000 });
    return { directTicket };
  }

  private isRustWebRtcEnabled(hello: DaemonHelloInfo): boolean {
    const raw = process.env.RAMULUS_RUST_MEDIA_RTC?.trim().toLowerCase();
    if (raw === "0" || raw === "false") return false;
    return Boolean(hello.capabilities?.media?.rustWebrtc);
  }

  private async ensureFanoutStreamId(
    sessionId: string,
    actor: ComputerActor,
    options?: { forceH264?: boolean; signal?: AbortSignal },
  ): Promise<string> {
    let fanout = this.fanouts.get(sessionId);
    if (!fanout) {
      const sess = this.coordinator.getSessionFast(sessionId);
      fanout = {
        sessionId,
        targetId: sess?.targetId ?? null,
        streamId: null,
        opening: null,
        unsubscribeMedia: null,
        subscribers: new Set(),
        announcedActors: new Map(),
        lastRecoveryIdrAt: -Infinity,
        recoveryIdrTimer: null,
        bounds: sess?.target.bounds ?? null,
      };
      this.fanouts.set(sessionId, fanout);
    }
    if (fanout.streamId) return fanout.streamId;
    if (fanout.opening) {
      await fanout.opening;
      if (fanout.streamId) return fanout.streamId;
    }
    this.coordinator.assertSessionViewable(this.coordinator.getSession(sessionId, actor), actor);
    options?.signal?.throwIfAborted();
    const settings = this.coordinator.getSettings();
    const openPromise = (async () => {
      if (!this.ipc.isConnected()) {
        const connected = await this.coordinator.ensureConnected(options?.signal).catch(() => false);
        if (!connected || !this.ipc.isConnected()) {
          throw new ComputerError(503, "computer_unavailable", "Ramulus Computer daemon is not connected");
        }
      }
      const liveSession = await this.coordinator.refreshSessionTarget(sessionId);
      if (this.fanouts.get(sessionId) !== fanout) throw new ComputerError(409, "session_stopped", "Stream was revoked");
      const rate = computerStreamRate(liveSession.qualityPreset, settings);
      const captureSize = computerCaptureSize(
        liveSession.target.bounds,
        liveSession.qualityPreset,
        liveSession.target.pixelScale,
      );
      const needsH264 = Boolean(options?.forceH264) || this.fanoutNeedsH264(fanout);
      this.openingStreams.add(fanout);
      const opened = await this.ipc.openStream(
        {
          targetId: liveSession.targetId,
          codec: needsH264 ? "h264" : settings.streaming.encoderPreference,
          ...captureSize,
          ...rate,
          losslessDelayMs: settings.streaming.losslessRefreshEnabled ? settings.streaming.losslessDelayMs : 0,
          chromaMode: settings.streaming.sharpTextMode ? "444" : "420",
          audioEnabled: settings.streaming.audioEnabled,
          audioCodec: "opus",
        },
        options?.signal,
      );
      if (this.fanouts.get(sessionId) !== fanout || liveSession.targetId !== fanout.targetId) {
        await this.closeNativeStream(sessionId, opened.streamId);
        throw new ComputerError(409, "live_target_changed", "The shared target changed during stream setup.");
      }
      fanout.streamId = opened.streamId;
      this.coordinator.registerSessionStream(
        sessionId,
        opened.streamId,
        rate,
        liveSession.qualityPreset,
        captureSize,
        needsH264,
        null,
      );
      this.syncUdsMediaPipe(fanout);
    })();
    fanout.opening = openPromise;
    try {
      await openPromise;
    } finally {
      this.openingStreams.delete(fanout);
      if (fanout.opening === openPromise) fanout.opening = null;
    }
    if (!fanout.streamId) {
      throw new ComputerError(503, "computer_unavailable", "Failed to open native computer stream");
    }
    return fanout.streamId;
  }

  async handleWebRtcOffer(
    sessionId: string,
    input: { sdp: string; type: "offer"; directTicket?: string | undefined },
    actor: ComputerActor,
    signal?: AbortSignal,
  ): Promise<{
    peerId: string;
    type: "answer";
    sdp: string;
    candidates: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>;
  }> {
    const session = this.coordinator.getSession(sessionId, actor);
    this.coordinator.assertSessionViewable(session, actor);
    if (!this.ipc.isConnected() && !(await this.coordinator.ensureConnected(signal))) {
      throw new ComputerError(503, "computer_unavailable", "Ramulus Computer daemon is not connected");
    }
    const hello = this.ipc.helloInfo() ?? (await this.ipc.hello(signal));
    const useRust = this.isRustWebRtcEnabled(hello);
    const settings = this.coordinator.getSettings();
    const preferHevc =
      useRust &&
      settings.streaming.encoderPreference === "hevc" &&
      Boolean(hello.capabilities?.media?.hevcWebrtc) &&
      hello.encoders.includes("hevc");

    if (settings.streaming.encoderPreference === "hevc" && !preferHevc) {
      throw new ComputerError(409, "webrtc_codec_unsupported", "The WebRTC stream requires H.264");
    }
    if (!preferHevc && !hello.encoders.includes("h264")) {
      throw new ComputerError(409, "webrtc_codec_unsupported", "This Host cannot encode an H.264 stream");
    }
    signal?.throwIfAborted();
    if (this.closed) throw new ComputerError(503, "computer_unavailable", "Computer media is shutting down");

    // Consume immediately before allocation, after asynchronous daemon preparation.
    let turn: ComputerTurnCredentials | undefined;
    let turnExpiry: number | undefined;
    if (input.directTicket !== undefined) {
      const ticket = this.directTickets.get(input.directTicket);
      if (
        !ticket ||
        ticket.sessionId !== sessionId ||
        (ticket.managed && !ticket.turn) ||
        ticket.grantId !== this.directMediaGrant(sessionId, actor, ticket.managed) ||
        ticket.expiresAt <= this.now()
      ) {
        throw new ComputerError(403, "forbidden", "Direct media authorization expired");
      }
      turn = ticket.turn;
      turnExpiry = ticket.turnExpiry;
      this.directTickets.delete(input.directTicket);
    }
    const publicDirect = input.directTicket !== undefined;
    const peerId = randomUUID();

    if (!useRust) {
      throw new ComputerError(
        503,
        "webrtc_unavailable",
        "Native Rust WebRTC media engine is unavailable on this daemon",
      );
    }
    return this.handleRustWebRtcOffer({
      peerId,
      sessionId,
      sdp: input.sdp,
      actor,
      publicDirect,
      turn,
      turnExpiry,
      preferHevc,
      signal,
    });
  }

  private async handleRustWebRtcOffer(params: {
    peerId: string;
    sessionId: string;
    sdp: string;
    actor: ComputerActor;
    publicDirect: boolean;
    turn: ComputerTurnCredentials | undefined;
    turnExpiry: number | undefined;
    preferHevc: boolean;
    signal: AbortSignal | undefined;
  }): Promise<{
    peerId: string;
    type: "answer";
    sdp: string;
    candidates: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>;
  }> {
    const { peerId, sessionId, sdp, actor, publicDirect, turn, turnExpiry, preferHevc, signal } = params;
    const settings = this.coordinator.getSettings();
    const rate = computerStreamRate(this.coordinator.getSession(sessionId, actor).qualityPreset, settings);
    const streamId = await this.ensureFanoutStreamId(sessionId, actor, {
      forceH264: !preferHevc,
      ...(signal ? { signal } : {}),
    });

    this.coordinator.assertSessionViewable(this.coordinator.getSession(sessionId, actor), actor);
    if (this.fanouts.get(sessionId)?.streamId !== streamId)
      throw new ComputerError(409, "session_stopped", "Stream was revoked");
    const policy: "lan_only" | "public_direct" | "managed_turn_relay_only" = turn
      ? "managed_turn_relay_only"
      : publicDirect
        ? "public_direct"
        : "lan_only";

    const subscriber: SessionSubscriber = {
      id: peerId,
      transport: "webrtc",
      usesRustMediaPlane: true,
      requiresH264: !preferHevc,
      directRate: this.createDirectRate(),
      onMedia: () => {
        // Video/audio/detail flow zero-copy inside the native Rust process; Node never sees media bytes.
      },
      onPacket: (packet) => {
        if (entry.closed || !this.ipc.isConnected()) return;
        const decoded = decodeComputerStreamPacket(packet);
        if (decoded && decoded.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
          void this.ipc.mediaRtcSendControl({ peerId, json: textDecoder.decode(decoded.payload) }).catch(() => {});
        }
      },
      close: () => {
        this.closeRustWebRtcPeer(peerId, true);
      },
    };

    const deviceGrantId = actor.deviceGrant?.id ?? null;
    const entry: RustWebRtcPeerEntry = {
      deviceGrantId,
      publicDirect,
      managed: Boolean(turn),
      peerId,
      connectionId: peerId,
      actor,
      actorId: actor.actorId,
      sessionId,
      streamId,
      subscriber,
      unwatchDevice: actor.deviceGrant
        ? this.devices.watch(actor.deviceGrant, () => {
            this.closeRustWebRtcPeer(peerId, true);
            if (deviceGrantId && this.ipc.isConnected()) {
              void this.ipc.mediaDeviceRevoke({ deviceGrantId, reason: "device_revoked" }).catch(() => {});
            }
          })
        : undefined,
      handshakeTimer: undefined,
      disconnectTimer: undefined,
      subscribed: false,
      closed: false,
    };

    this.rustWebRtcPeers.set(peerId, entry);
    this.attachSubscriber(sessionId, subscriber);
    const closePeer = () => this.closeRustWebRtcPeer(peerId, true);
    if (turnExpiry) {
      entry.turnTimeout = setTimeout(closePeer, Math.max(0, turnExpiry - this.now())).unref();
    }
    entry.handshakeTimer = setTimeout(closePeer, WEBRTC_HANDSHAKE_TIMEOUT_MS).unref();
    signal?.addEventListener("abort", closePeer, { once: true });

    try {
      const answer = await this.ipc.mediaRtcOffer(
        {
          peerId,
          sessionId,
          streamId,
          sdp,
          policy,
          ...(policy === "public_direct" ? { stunUrl: COMPUTER_DIRECT_STUN_URL } : {}),
          ...(turn
            ? {
                turn: {
                  urls: turn.urls,
                  username: turn.username,
                  credential: turn.credential,
                  ...(turnExpiry !== undefined ? { expiresAtMs: turnExpiry } : {}),
                },
              }
            : {}),
          actorId: actor.actorId,
          ...(deviceGrantId ? { deviceGrantId } : {}),
          preferHevc,
          enableOpus: settings.streaming.audioEnabled,
          enableLosslessDetail: settings.streaming.losslessRefreshEnabled,
          maxBitrateBps: rate.maxBitrateBps,
          maxFps: rate.maxFps,
        },
        signal,
      );
      if (entry.closed) {
        void this.ipc.mediaRtcClose({ peerId, reason: "session_closed" }, AbortSignal.timeout(1_500)).catch(() => {});
        throw new ComputerError(503, "webrtc_disconnected", "WebRTC negotiation ended before the answer");
      }
      return {
        peerId: answer.peerId,
        type: "answer",
        sdp: answer.sdp,
        candidates: answer.candidates,
      };
    } catch (error) {
      this.closeRustWebRtcPeer(peerId, true);
      throw error;
    } finally {
      signal?.removeEventListener("abort", closePeer);
    }
  }

  private closeRustWebRtcPeer(peerId: string, notifyDaemon: boolean): void {
    const entry = this.rustWebRtcPeers.get(peerId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    this.rustWebRtcPeers.delete(peerId);
    clearTimeout(entry.turnTimeout);
    clearTimeout(entry.handshakeTimer);
    clearTimeout(entry.disconnectTimer);
    entry.disconnectTimer = undefined;
    entry.unwatchDevice?.();
    this.detachSubscriber(entry.sessionId, entry.subscriber);
    if (entry.subscribed) {
      const remaining = this.unregisterActorConnection(entry.sessionId, entry.actorId, entry.connectionId);
      this.coordinator.revokeOnDisconnect(entry.sessionId, entry.connectionId, {
        connectionId: entry.connectionId,
        actorId: entry.actorId,
        remainingActorConnections: remaining,
      });
    }
    if (notifyDaemon && this.ipc.isConnected()) {
      void this.ipc.mediaRtcClose({ peerId, reason: "host_closed" }).catch(() => {});
    }
  }

  async handleWebRtcIce(
    sessionId: string,
    input: {
      peerId: string;
      candidate: { candidate: string; sdpMid?: string | null | undefined; sdpMLineIndex?: number | null | undefined };
    },
    actor: ComputerActor,
  ): Promise<void> {
    const session = this.coordinator.getSession(sessionId, actor);
    this.coordinator.assertSessionViewable(session, actor);
    const rustEntry = this.rustWebRtcPeers.get(input.peerId);
    if (
      !rustEntry ||
      rustEntry.sessionId !== sessionId ||
      rustEntry.actorId !== actor.actorId ||
      rustEntry.deviceGrantId !== (actor.deviceGrant?.id ?? null)
    ) {
      throw new ComputerError(404, "not_found", "WebRTC peer not found");
    }
    if (rustEntry.publicDirect) this.directMediaGrant(sessionId, actor, rustEntry.managed);
    await this.ipc.mediaRtcIce({ peerId: input.peerId, candidate: input.candidate });
  }

  // ── Path C: Relay ABR HTTP Stream ──

  private requestRecoveryIdr(sessionId: string): void {
    const fanout = this.fanouts.get(sessionId);
    if (!fanout?.streamId || !this.ipc.isConnected()) return;
    const now = this.now();
    const elapsed = now - fanout.lastRecoveryIdrAt;
    if (elapsed < RECOVERY_IDR_INTERVAL_MS) {
      if (!fanout.recoveryIdrTimer) {
        const delay = Math.max(1, RECOVERY_IDR_INTERVAL_MS - elapsed);
        fanout.recoveryIdrTimer = setTimeout(() => {
          fanout.recoveryIdrTimer = null;
          if (!this.closed) this.requestRecoveryIdr(sessionId);
        }, delay);
        fanout.recoveryIdrTimer.unref?.();
      }
      return;
    }
    if (fanout.recoveryIdrTimer) {
      clearTimeout(fanout.recoveryIdrTimer);
      fanout.recoveryIdrTimer = null;
    }
    fanout.lastRecoveryIdrAt = now;
    void this.ipc.requestIdr({ streamId: fanout.streamId }).catch(() => {});
  }

  openHttpStream(
    sessionId: string,
    actor: ComputerActor,
    signal: AbortSignal,
    options?: { relayLite?: boolean },
  ): ReadableStream<Uint8Array> {
    const session = this.coordinator.getSession(sessionId, actor);
    this.coordinator.assertSessionViewable(session, actor);

    const relayLite = Boolean(options?.relayLite);
    const settings = this.coordinator.getSettings();
    const effectiveKeepaliveMs = relayLite
      ? Math.max(this.httpKeepaliveIntervalMs, RELAY_LITE_KEEPALIVE_MS)
      : this.httpKeepaliveIntervalMs;
    const effectivePoseIntervalMs = relayLite
      ? Math.max(this.httpPoseIntervalMs, RELAY_LITE_POSE_INTERVAL_MS)
      : this.httpPoseIntervalMs;
    const floorBitrateBps = relayLite
      ? 120_000
      : Math.max(ABR_FLOOR_BITRATE_BPS, Math.round(settings.advanced.minBitrateMbps * 1_000_000));
    const subscriberId = randomUUID();
    let rateLimit: { maxFps: number; maxBitrateBps: number } | null = null;
    let backpressured = false;
    let waitingForVideoKeyframe = false;
    let lastStepDownAt = -Infinity;
    let clearSince: number | null = null;
    let lastSentAt = this.now();
    let lastMediaSentAt = -Infinity;
    let lastPoseSentAt = -Infinity;
    let latestKeyframe: { packet: Uint8Array; video: boolean; continuous: boolean } | null = null;
    const pendingControl: Uint8Array[] = [];
    const pendingPoses = new Map<number, Uint8Array>();
    let poseTimer: ReturnType<typeof setTimeout> | null = null;
    let keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
    let streamClosed = false;
    let unwatchDevice: (() => void) | undefined;
    let subscriber: SessionSubscriber | null = null;
    let onAbortListener: (() => void) | null = null;
    if (signal.aborted || this.closed) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
    this.registerActorConnection(sessionId, actor.actorId, subscriberId);

    const cleanup = () => {
      if (streamClosed) return;
      streamClosed = true;
      if (onAbortListener) {
        signal.removeEventListener("abort", onAbortListener);
        onAbortListener = null;
      }
      if (poseTimer !== null) {
        clearTimeout(poseTimer);
        poseTimer = null;
      }
      if (keepaliveTimer !== null) {
        clearTimeout(keepaliveTimer);
        keepaliveTimer = null;
      }
      latestKeyframe = null;
      pendingControl.length = 0;
      pendingPoses.clear();
      unwatchDevice?.();
      unwatchDevice = undefined;
      if (subscriber) {
        this.detachSubscriber(sessionId, subscriber);
        subscriber = null;
      }
      const remaining = this.unregisterActorConnection(sessionId, actor.actorId, subscriberId);
      this.coordinator.revokeOnDisconnect(sessionId, subscriberId, {
        connectionId: subscriberId,
        actorId: actor.actorId,
        remainingActorConnections: remaining,
      });
    };

    const targetRate = () => {
      const viewers = this.fanouts.get(sessionId)?.subscribers;
      if (!subscriber || viewers?.size !== 1 || !viewers.has(subscriber)) return;
      return relayLite ? RELAY_LITE_RATE : this.coordinator.getSessionStreamTargetRate(sessionId);
    };

    const reconfigureAbr = (maxFps: number, maxBitrateBps: number) => {
      const base = targetRate();
      if (!base) return;
      rateLimit = maxFps >= base.maxFps && maxBitrateBps >= base.maxBitrateBps ? null : { maxFps, maxBitrateBps };
      this.coordinator.setSessionStreamRateLimit(
        sessionId,
        relayLite ? { ...(rateLimit ?? RELAY_LITE_RATE), muteAudio: true } : rateLimit,
      );
    };

    const applyAbrStepDown = () => {
      const now = this.now();
      backpressured = true;
      clearSince = null;
      const base = targetRate();
      if (!base || now - lastStepDownAt < this.abrStepDownCooldownMs) return;
      lastStepDownAt = now;
      const current = rateLimit ?? base;
      const floorFps = relayLite ? RELAY_LITE_MAX_FPS : ABR_FLOOR_FPS;
      reconfigureAbr(
        Math.min(base.maxFps, Math.max(floorFps, Math.min(current.maxFps, base.maxFps) - 5)),
        Math.min(
          base.maxBitrateBps,
          Math.max(floorBitrateBps, Math.round(Math.min(current.maxBitrateBps, base.maxBitrateBps) * 0.65)),
        ),
      );
    };

    const maybeAbrStepUp = () => {
      if (!rateLimit) return;
      const base = targetRate();
      if (!base) return;
      const now = this.now();
      clearSince ??= now;
      if (now - clearSince < this.abrStepUpWindowMs) return;
      clearSince = now;
      reconfigureAbr(
        Math.min(base.maxFps, rateLimit.maxFps + 5),
        Math.min(base.maxBitrateBps, Math.round(rateLimit.maxBitrateBps * 1.25)),
      );
    };

    const hasCapacity = (controller: ReadableStreamDefaultController<Uint8Array>, bytes = 1): boolean => {
      const desired = controller.desiredSize;
      if (desired === null) return false;
      if (desired >= bytes) return true;
      // A single large keyframe/refresh can pass through an almost-empty queue
      // (so tiny control/pose packets never trigger false ABR step-downs).
      return bytes > HTTP_QUEUE_BYTES && desired >= HTTP_QUEUE_BYTES - HTTP_OVERSIZED_ALLOWANCE_BYTES;
    };

    const pushToController = (controller: ReadableStreamDefaultController<Uint8Array>, packet: Uint8Array): boolean => {
      if (streamClosed) return false;
      try {
        controller.enqueue(packet);
        lastSentAt = this.now();
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const scheduleKeepalive = (controller: ReadableStreamDefaultController<Uint8Array>, minimumDelayMs = 1) => {
      if (streamClosed || keepaliveTimer !== null) return;
      const elapsed = Math.max(0, this.now() - lastSentAt);
      const waitMs = Math.max(minimumDelayMs, effectiveKeepaliveMs - elapsed);
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = null;
        if (streamClosed) return;
        if (this.now() - lastSentAt >= effectiveKeepaliveMs) {
          if (hasCapacity(controller) && latestKeyframe === null && pendingControl.length === 0) {
            pushToController(controller, HTTP_KEEPALIVE_PACKET);
          } else {
            scheduleKeepalive(controller, effectiveKeepaliveMs);
            return;
          }
        }
        scheduleKeepalive(controller);
      }, waitMs);
      keepaliveTimer.unref?.();
    };

    const flushPendingPoses = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (streamClosed || pendingPoses.size === 0) return;
      if (!hasCapacity(controller) || latestKeyframe !== null) return;
      lastPoseSentAt = this.now();
      for (const [actorIndex, pkt] of pendingPoses) {
        if (!hasCapacity(controller, pkt.byteLength)) break;
        pendingPoses.delete(actorIndex);
        if (!pushToController(controller, pkt)) return;
      }
    };

    const enqueueMedia = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      { meta, rawFrame }: MediaPipeFrame,
      wirePacket: () => Uint8Array,
    ) => {
      if (streamClosed) return;
      const video = isVideoFrame(meta);
      const videoKeyframe = video && (meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME) !== 0;
      const regionRefresh = (meta.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH) !== 0;
      const imageRefresh = !video && !regionRefresh && (meta.flags & COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH) !== 0;
      const wireBytes = rawFrame.byteLength + COMPUTER_STREAM_PACKET_HEADER_BYTES;

      if (relayLite) {
        if (regionRefresh) return;
        const elapsed = this.now() - lastMediaSentAt;
        // Free Relay Lite only forwards self-contained keyframes / snapshot refreshes at <= 0.5 FPS
        // so H.264 decode stays crisp while cutting Relay frame burn by ~98%.
        if (video && !videoKeyframe) {
          if (elapsed >= RELAY_LITE_MIN_FRAME_INTERVAL_MS) {
            this.requestRecoveryIdr(sessionId);
          }
          return;
        }
        if (elapsed < RELAY_LITE_MIN_FRAME_INTERVAL_MS) {
          return;
        }
      }

      if (hasCapacity(controller, wireBytes) && latestKeyframe === null) {
        if (video && !videoKeyframe && waitingForVideoKeyframe) {
          this.requestRecoveryIdr(sessionId);
          return;
        }
        if (videoKeyframe) waitingForVideoKeyframe = false;
        if (pushToController(controller, wirePacket())) {
          lastMediaSentAt = this.now();
          if (!backpressured) maybeAbrStepUp();
        }
        return;
      }

      // Retain at most one refresh. A later lost video frame invalidates that
      // refresh as a starting point for future dependent frames.
      applyAbrStepDown();
      if (video) {
        waitingForVideoKeyframe = true;
        if (latestKeyframe?.video) latestKeyframe.continuous = false;
      }
      if ((videoKeyframe || (imageRefresh && !latestKeyframe?.video)) && wireBytes <= RELAY_BUFFER_BYTES) {
        latestKeyframe = { packet: wirePacket(), video: videoKeyframe, continuous: videoKeyframe };
      }
    };

    const enqueuePacket = (controller: ReadableStreamDefaultController<Uint8Array>, packet: Uint8Array) => {
      if (streamClosed) return;
      if (packet[0] === COMPUTER_STREAM_PACKET_CURSOR_POSE) {
        const actorIndex =
          packet.byteLength >= COMPUTER_STREAM_PACKET_HEADER_BYTES + 4
            ? (packet[COMPUTER_STREAM_PACKET_HEADER_BYTES + 3] ?? 0)
            : 0;
        const now = this.now();
        const elapsed = now - lastPoseSentAt;
        if (
          poseTimer === null &&
          pendingPoses.size === 0 &&
          elapsed >= effectivePoseIntervalMs &&
          hasCapacity(controller, packet.byteLength) &&
          latestKeyframe === null
        ) {
          lastPoseSentAt = now;
          pushToController(controller, packet);
          return;
        }
        // Latest-wins per actor so 60Hz cursor updates never starve video frames (throttled further on Relay Lite).
        pendingPoses.set(actorIndex, packet);
        if (poseTimer === null) {
          const delayMs = Math.max(1, effectivePoseIntervalMs - Math.max(0, elapsed));
          poseTimer = setTimeout(() => {
            poseTimer = null;
            flushPendingPoses(controller);
          }, delayMs);
          poseTimer.unref?.();
        }
        return;
      }

      if (packet[0] === COMPUTER_STREAM_PACKET_AUDIO) {
        if (relayLite) return;
        if (hasCapacity(controller, packet.byteLength) && latestKeyframe === null && pendingControl.length === 0) {
          pushToController(controller, packet);
        }
        return;
      }

      if (hasCapacity(controller, packet.byteLength) && latestKeyframe === null && pendingControl.length === 0) {
        pushToController(controller, packet);
        return;
      }
      if (pendingControl.length >= MAX_PENDING_CONTROL_PACKETS) {
        pendingControl.shift();
      }
      pendingControl.push(packet);
    };

    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.coordinator.updateSessionTransport(sessionId, "relay_abr");
          if (actor.deviceGrant) {
            unwatchDevice = this.devices.watch(actor.deviceGrant, () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
            });
          }
          onAbortListener = () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // ignore
            }
          };
          if (signal.aborted) {
            onAbortListener();
            return;
          }
          signal.addEventListener("abort", onAbortListener, { once: true });

          subscriber = {
            id: subscriberId,
            relayLite,
            resetRateAdaptation: () => {
              rateLimit = null;
              lastStepDownAt = -Infinity;
              clearSince = null;
            },
            onMedia: (frame, wirePacket) => enqueueMedia(controller, frame, wirePacket),
            onPacket: (packet) => {
              enqueuePacket(controller, packet);
            },
            close: () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
            },
          };

          this.attachSubscriber(sessionId, subscriber);
          if (relayLite) {
            pushToController(controller, RELAY_LITE_NOTICE_PACKET);
          }
          scheduleKeepalive(controller);
        },
        pull: (controller) => {
          if (streamClosed) return;
          if (latestKeyframe !== null) {
            if (!hasCapacity(controller, latestKeyframe.packet.byteLength)) return;
            const kf = latestKeyframe;
            latestKeyframe = null;
            if (pushToController(controller, kf.packet)) {
              lastMediaSentAt = this.now();
              if (kf.continuous) waitingForVideoKeyframe = false;
            }
            if (!hasCapacity(controller)) return;
          }
          while (pendingControl.length > 0) {
            const ctrl = pendingControl[0];
            if (!ctrl || !hasCapacity(controller, ctrl.byteLength)) break;
            pendingControl.shift();
            if (!pushToController(controller, ctrl)) return;
          }
          if (
            pendingPoses.size > 0 &&
            hasCapacity(controller) &&
            this.now() - lastPoseSentAt >= effectivePoseIntervalMs
          ) {
            flushPendingPoses(controller);
          }
          if (latestKeyframe === null && hasCapacity(controller)) {
            if (backpressured) backpressured = false;
            maybeAbrStepUp();
            if (waitingForVideoKeyframe) this.requestRecoveryIdr(sessionId);
          }
        },
        cancel: () => {
          cleanup();
        },
      },
      { highWaterMark: HTTP_QUEUE_BYTES, size: (packet) => packet.byteLength },
    );
  }

  private actorConnKey(sessionId: string, actorId: string): string {
    return `${sessionId}\0${actorId}`;
  }

  private registerActorConnection(sessionId: string, actorId: string, connectionId: string): void {
    const key = this.actorConnKey(sessionId, actorId);
    let set = this.actorConnections.get(key);
    if (!set) {
      set = new Set();
      this.actorConnections.set(key, set);
    }
    set.add(connectionId);
  }

  private unregisterActorConnection(sessionId: string, actorId: string, connectionId: string): number {
    const key = this.actorConnKey(sessionId, actorId);
    const set = this.actorConnections.get(key);
    if (!set) return 0;
    set.delete(connectionId);
    const remaining = set.size;
    if (remaining === 0) this.actorConnections.delete(key);
    return remaining;
  }

  // ── Shared Ref-Counted Stream Fan-Out ──

  private createDirectRate(): DirectViewerRate {
    return new DirectViewerRate({
      stepDownCooldownMs: this.abrStepDownCooldownMs,
      stepUpWindowMs: this.abrStepUpWindowMs,
      minBitrateBps: Math.round(this.coordinator.getSettings().advanced.minBitrateMbps * 1_000_000),
    });
  }

  private applyDirectLimit(
    sessionId: string,
    subscriber: SessionSubscriber,
    signal?: Extract<ComputerControlEnvelope, { type: "stream.telemetry" }> | "backpressure",
  ): void {
    const rate = subscriber.directRate;
    const viewers = this.fanouts.get(sessionId)?.subscribers;
    if (!rate || viewers?.size !== 1 || !viewers.has(subscriber)) return;
    const base = this.coordinator.getSessionStreamTargetRate(sessionId);
    if (!base) return;
    if (signal === "backpressure") rate.pressure(base, this.now(), true);
    else if (signal) {
      // Native WebRTC and direct sockets consume ACKs outside the Host. Their periodic
      // report also clears an old display cap when the viewer moves to a fast panel.
      // A v1 socket owns this state through its receive-window ACK instead.
      if (subscriber.usesRustMediaPlane) rate.setDisplayLimit(signal.playbackFpsLimit);
      rate.observe(signal, base, this.now());
    }
    this.coordinator.setSessionStreamRateLimit(sessionId, rate.limit());
  }

  private canReplayCursor(entry: AnnouncedAgentCursor, now: number): boolean {
    const timeout = agentCursorIdleMs(this.coordinator.getSettings().cursor.idle);
    return timeout ? now - entry.lastPoseAt < timeout : !!this.coordinator.agentCursor(entry.sourceSessionId);
  }

  private buildAnnouncedControlPacket(entry: AnnouncedAgentCursor, dismissed = false): Uint8Array {
    const controlEnvelope: ComputerControlEnvelope = {
      type: "cursor.pose",
      actorIndex: entry.actorIndex,
      actorId: entry.actorId,
      actorKind: "agent",
      label: entry.label,
      ...(dismissed ? { dismissed } : { ageMs: Math.max(0, this.now() - entry.lastPoseAt) }),
      nx: entry.nx,
      ny: entry.ny,
      rotationRad: entry.rotationRad,
      action: entry.action,
      seq: entry.seq,
    };
    const packet = encodeComputerStreamPacket(
      COMPUTER_STREAM_PACKET_CONTROL,
      textEncoder.encode(JSON.stringify(controlEnvelope)),
    );
    return packet;
  }

  pushFrame(sessionId: string, frame: MediaPipeFrame): void {
    const fanout = this.fanouts.get(sessionId);
    if (!fanout) return;
    if (frame.meta.codec === "audio_pcm16") {
      const audioPacket = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_AUDIO, frame.payload);
      for (const sub of fanout.subscribers) sub.onPacket(audioPacket);
      return;
    }
    if (
      isVideoFrame(frame.meta) &&
      (frame.meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME) !== 0 &&
      fanout.recoveryIdrTimer
    ) {
      // A fresh keyframe already arrived; cancel any pending deferred recovery IDR timer.
      clearTimeout(fanout.recoveryIdrTimer);
      fanout.recoveryIdrTimer = null;
    }
    const exclusiveWireOwner = fanout.subscribers.size === 1;
    let packet: Uint8Array | undefined;
    const wirePacket = () => {
      if (!packet) {
        packet = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_MEDIA, frame.rawFrame);
      }
      return packet;
    };
    for (const sub of fanout.subscribers) sub.onMedia(frame, wirePacket, exclusiveWireOwner);
  }

  private attachSubscriber(sessionId: string, subscriber: SessionSubscriber): void {
    let fanout = this.fanouts.get(sessionId);
    if (!fanout) {
      const sess = this.coordinator.getSessionFast(sessionId);
      fanout = {
        sessionId,
        targetId: sess?.targetId ?? null,
        streamId: null,
        opening: null,
        unsubscribeMedia: null,
        subscribers: new Set(),
        announcedActors: new Map(),
        lastRecoveryIdrAt: -Infinity,
        recoveryIdrTimer: null,
        bounds: sess?.target.bounds ?? null,
      };
      this.fanouts.set(sessionId, fanout);
    }
    const viewers = fanout.subscribers;
    fanout.stopLiveStatus ??= this.coordinator.watchLiveStatus(sessionId, () => {
      for (const viewer of viewers) {
        try {
          viewer.onPacket(LIVE_STATUS_CHANGED_PACKET);
        } catch {
          // A disconnected viewer must not block other viewers or the runner.
        }
      }
    });
    fanout.subscribers.add(subscriber);
    if (fanout.subscribers.size > 1) this.syncViewerLimits(fanout);
    // Replay recently active Agent cursor identities so late-joining viewers immediately show name badges.
    const now = this.now();
    const cursor = this.coordinator.agentCursor(sessionId);
    const local = cursor && this.lastCursorByLease.get(cursor);
    if (cursor && local && this.canReplayCursor(local, now)) {
      fanout.announcedActors.set(local.actorIndex, { ...local, label: cursor.label });
    }
    for (const entry of fanout.announcedActors.values()) {
      if (this.canReplayCursor(entry, now)) {
        subscriber.onPacket(this.buildAnnouncedControlPacket(entry));
      }
    }
    if (fanout.streamId) {
      this.syncUdsMediaPipe(fanout);
      this.coordinator.requireSessionStreamH264(sessionId, this.fanoutNeedsH264(fanout));
      // A late viewer cannot use frames sent before it joined, even on an idle desktop.
      void this.ipc.requestIdr({ streamId: fanout.streamId }).catch(() => {});
    } else if (fanout.subscribers.size === 1 && !fanout.opening) {
      this.startFanoutStream(fanout);
    }
  }

  private syncUdsMediaPipe(fanout: SessionFanout): void {
    if (!fanout.streamId) return;
    const needsUdsPipe = [...fanout.subscribers].some((sub) => !sub.usesRustMediaPlane);
    if (needsUdsPipe && !fanout.unsubscribeMedia) {
      const streamId = fanout.streamId;
      fanout.unsubscribeMedia = this.ipc.subscribeMedia(streamId, (frame) => {
        if (this.fanouts.get(fanout.sessionId) !== fanout || fanout.streamId !== streamId) return;
        // The media pipe can outlive the control notification path. Signal
        // activity only. Viewer bytes never become model input.
        if (fanout.targetId && frame.meta.codec !== "audio_pcm16" && frame.meta.codec !== "audio_opus") {
          this.coordinator.liveRunner.notifyViewerFrame(fanout.sessionId, fanout.targetId, frame.meta.geometryEpoch);
        }
        this.pushFrame(fanout.sessionId, frame);
      });
    } else if (!needsUdsPipe && fanout.unsubscribeMedia) {
      fanout.unsubscribeMedia();
      fanout.unsubscribeMedia = null;
    }
  }

  private failFanoutSubscribers(fanout: SessionFanout, code: number, reason: string): void {
    const subs = [...fanout.subscribers];
    for (const sub of subs) {
      this.detachSubscriber(fanout.sessionId, sub);
      sub.close(code, reason);
    }
  }

  private startFanoutStream(fanout: SessionFanout): void {
    const session = this.coordinator.getSessionFast(fanout.sessionId);
    if (!session) {
      this.failFanoutSubscribers(fanout, 4404, "Computer session not found");
      return;
    }
    const settings = this.coordinator.getSettings();
    fanout.opening = (async () => {
      if (!this.ipc.isConnected()) {
        const connected = await this.coordinator.ensureConnected().catch(() => false);
        if (!connected || !this.ipc.isConnected()) {
          if (fanout.subscribers.size > 0 && !this.closed) {
            this.failFanoutSubscribers(fanout, 4503, "Ramulus Computer daemon is not connected");
          }
          return;
        }
      }
      if (fanout.subscribers.size === 0 || this.closed) return;
      const liveSession = await this.coordinator.refreshSessionTarget(fanout.sessionId);
      if (fanout.subscribers.size === 0 || this.closed) return;
      const allRelayLite = fanout.subscribers.size > 0 && [...fanout.subscribers].every((s) => s.relayLite);
      const rate = computerStreamRate(liveSession.qualityPreset, settings);
      const captureSize = computerCaptureSize(
        liveSession.target.bounds,
        liveSession.qualityPreset,
        liveSession.target.pixelScale,
      );
      const needsH264 = this.fanoutNeedsH264(fanout);
      this.openingStreams.add(fanout);
      const opened = await this.ipc.openStream({
        targetId: liveSession.targetId,
        codec: needsH264 ? "h264" : settings.streaming.encoderPreference,
        ...captureSize,
        ...(allRelayLite ? RELAY_LITE_RATE : rate),
        losslessDelayMs: settings.streaming.losslessRefreshEnabled ? settings.streaming.losslessDelayMs : 0,
        chromaMode: settings.streaming.sharpTextMode ? "444" : "420",
        audioEnabled: allRelayLite ? false : settings.streaming.audioEnabled,
      });
      if (
        fanout.subscribers.size === 0 ||
        this.closed ||
        this.fanouts.get(fanout.sessionId) !== fanout ||
        liveSession.targetId !== fanout.targetId
      ) {
        await this.closeNativeStream(fanout.sessionId, opened.streamId);
        return;
      }
      fanout.streamId = opened.streamId;
      this.coordinator.registerSessionStream(
        fanout.sessionId,
        opened.streamId,
        rate,
        liveSession.qualityPreset,
        captureSize,
        needsH264,
        allRelayLite ? RELAY_LITE_LIMIT : null,
      );
      // Viewers can arrive or leave during the asynchronous native open.
      this.syncViewerLimits(fanout);
      this.syncUdsMediaPipe(fanout);
      this.coordinator.requireSessionStreamH264(fanout.sessionId, this.fanoutNeedsH264(fanout));
    })()
      .catch((err) => {
        const reason = err instanceof Error && err.message ? err.message : "Failed to open computer stream";
        if (fanout.subscribers.size > 0 && !this.closed) {
          this.failFanoutSubscribers(fanout, 4500, reason);
        }
      })
      .finally(() => {
        this.openingStreams.delete(fanout);
        fanout.opening = null;
      });
  }

  private syncViewerLimits(fanout: SessionFanout): void {
    if (!fanout.streamId) return;
    let allLite = true;
    let direct: DirectViewerRate | undefined;
    for (const viewer of fanout.subscribers) {
      if (!viewer.relayLite) allLite = false;
      viewer.directRate?.reset();
      viewer.resetRateAdaptation?.();
      direct = viewer.directRate;
    }
    // Limits are temporary. Keep the selected preset and audio preference intact.
    const limit = allLite ? RELAY_LITE_LIMIT : fanout.subscribers.size === 1 ? (direct?.limit() ?? null) : null;
    this.coordinator.setSessionStreamRateLimit(fanout.sessionId, limit);
  }

  private fanoutNeedsH264(fanout: SessionFanout): boolean {
    // Legacy WebRTC and H.264-only WebRTC peers require H.264, including when joining an open stream.
    for (const subscriber of fanout.subscribers) {
      if (subscriber.transport === "webrtc" && subscriber.requiresH264 !== false) return true;
    }
    return false;
  }

  private detachSubscriber(sessionId: string, subscriber: SessionSubscriber): void {
    subscriber.liveAudio?.close();
    delete subscriber.liveAudio;
    const fanout = this.fanouts.get(sessionId);
    if (!fanout?.subscribers.delete(subscriber)) return;
    if (fanout.streamId && fanout.subscribers.size > 0) {
      this.syncUdsMediaPipe(fanout);
      this.coordinator.requireSessionStreamH264(sessionId, this.fanoutNeedsH264(fanout));
    }
    if (fanout.subscribers.size > 0) this.syncViewerLimits(fanout);
    if (fanout.subscribers.size === 0) {
      this.fanouts.delete(sessionId);
      fanout.stopLiveStatus?.();
      if (fanout.recoveryIdrTimer) {
        clearTimeout(fanout.recoveryIdrTimer);
        fanout.recoveryIdrTimer = null;
      }
      fanout.unsubscribeMedia?.();
      fanout.unsubscribeMedia = null;
      const streamId = fanout.streamId;
      fanout.streamId = null;
      this.coordinator.unregisterSessionStream(sessionId);
      this.coordinator.updateSessionTransport(sessionId, "none");
      if (streamId && this.ipc.isConnected()) {
        void this.ipc.closeStream({ streamId }).catch(() => {});
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.ticketPruneTimer);
    this.ipc.off("cursor.pose", this.onCursorPose);
    this.ipc.off("stream.stats", this.onStreamStats);
    this.ipc.off("media.rtc.state", this.onRustRtcState);
    this.ipc.off("media.rtc.control", this.onRustRtcControl);
    this.ipc.off("media.rtc.pose", this.onRustRtcPose);
    this.ipc.off("media.direct.state", this.onRustDirectState);
    this.ipc.off("media.direct.control", this.onRustDirectControl);
    this.ipc.off("media.direct.pose", this.onRustDirectPose);
    this.unconfirmedStreams.clear();
    this.ipc.off("disconnected", this.onIpcDisconnected);
    this.unsubscribeRepo?.();
    this.directTickets.clear();
    this.directTicketActors.clear();
    const closeStreamPromises: Array<Promise<unknown>> = [];
    for (const peerId of [...this.rustWebRtcPeers.keys()]) {
      this.closeRustWebRtcPeer(peerId, true);
    }
    for (const connId of [...this.rustDirectConns.keys()]) {
      this.closeRustDirectConn(connId);
    }
    for (const fanout of [...this.fanouts.values()]) {
      this.fanouts.delete(fanout.sessionId);
      fanout.stopLiveStatus?.();
      if (fanout.recoveryIdrTimer) {
        clearTimeout(fanout.recoveryIdrTimer);
        fanout.recoveryIdrTimer = null;
      }
      fanout.unsubscribeMedia?.();
      fanout.unsubscribeMedia = null;
      const streamId = fanout.streamId;
      fanout.streamId = null;
      this.coordinator.unregisterSessionStream(fanout.sessionId);
      for (const sub of [...fanout.subscribers]) {
        fanout.subscribers.delete(sub);
        sub.liveAudio?.close();
        sub.close(1001, "Host shutting down");
      }
      if (streamId && this.ipc.isConnected()) {
        closeStreamPromises.push(this.ipc.closeStream({ streamId }, AbortSignal.timeout(1_500)).catch(() => {}));
      }
    }
    this.tickets.clear();
    this.actorConnections.clear();
    this.actorIndexMap.clear();
    if (closeStreamPromises.length > 0) {
      await Promise.allSettled(closeStreamPromises);
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
