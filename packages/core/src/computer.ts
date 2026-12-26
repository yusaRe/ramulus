// Shared Ramulus Computer (CUA) V2 contracts: binary media frame headers, compact cursor pose,
// targets, sessions, handoff state, input actions, control envelopes, 3-tier settings,
// audit events, stream packet framing, and Host HTTP/WS/WebRTC routes.
import { z } from "zod";
import { RuntimeSessionLifecycle, RuntimeSessionOwnerKind } from "./browser.ts";
import { Id } from "./model.ts";
import { boundedNonEmptyString, boundedTrimmedNullableString } from "./text-bounds.ts";

// ── A. Binary Media Frame Header (Exact 32-byte Little-Endian Contract) ─────────

/** Magic header bytes `"RMC2"` in big-endian hex (`0x524d4332`), written LE on wire (`32 43 4d 52`). */
export const COMPUTER_FRAME_MAGIC = 0x524d4332;
export const COMPUTER_FRAME_VERSION = 1;
export const COMPUTER_FRAME_VERSION_V2 = 2;
export const COMPUTER_FRAME_HEADER_BYTES = 32;
export const COMPUTER_FRAME_HEADER_BYTES_V2 = 64;
export const COMPUTER_ROI_HEADER_BYTES = 8;
export const COMPUTER_FRAME_MAX_BYTES = 8 * 1024 * 1024;
export const COMPUTER_FRAME_MAX_DIMENSION = 4096;

export const COMPUTER_FRAME_FLAG_KEYFRAME = 1 << 0;
export const COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH = 1 << 1;
export const COMPUTER_FRAME_FLAG_ROI_REFRESH = 1 << 2;
export const COMPUTER_FRAME_FLAG_CONFIG_CHANGE = 1 << 3;

export const COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL = 1 << 0;
export const COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC = 1 << 1;

export const ComputerFrameCodec = z.enum([
  "h264_annexb",
  "hevc_annexb",
  "webp_lossless",
  "png_lossless",
  "jpeg",
  "audio_pcm16",
  "audio_opus",
]);
export type ComputerFrameCodec = z.infer<typeof ComputerFrameCodec>;

const CODEC_TO_ID: Record<ComputerFrameCodec, number> = {
  h264_annexb: 0,
  hevc_annexb: 1,
  webp_lossless: 2,
  png_lossless: 3,
  jpeg: 4,
  audio_pcm16: 5,
  audio_opus: 6,
};

const ID_TO_CODEC: readonly ComputerFrameCodec[] = [
  "h264_annexb",
  "hevc_annexb",
  "webp_lossless",
  "png_lossless",
  "jpeg",
  "audio_pcm16",
  "audio_opus",
];

export const ComputerRenditionId = z.enum(["primary", "observer", "preview_lite"]);
export type ComputerRenditionId = z.infer<typeof ComputerRenditionId>;
const RENDITION_TO_ID: Record<ComputerRenditionId, number> = { primary: 0, observer: 1, preview_lite: 2 };
const ID_TO_RENDITION: readonly ComputerRenditionId[] = ["primary", "observer", "preview_lite"];

export const ComputerSourceKind = z.enum(["computer", "browser_cdp", "browser_surface"]);
export type ComputerSourceKind = z.infer<typeof ComputerSourceKind>;
const SOURCE_KIND_TO_ID: Record<ComputerSourceKind, number> = { computer: 0, browser_cdp: 1, browser_surface: 2 };
const ID_TO_SOURCE_KIND: readonly ComputerSourceKind[] = ["computer", "browser_cdp", "browser_surface"];

export interface ComputerBinaryFrameMeta {
  version?: number;
  codec: ComputerFrameCodec;
  flags: number;
  frameSeq: number;
  geometryEpoch: number;
  width: number;
  height: number;
  payloadLen: number;
  captureTsUs: number;
}

export interface ComputerBinaryFrameMetaV2 extends ComputerBinaryFrameMeta {
  version: 2;
  generation: number;
  baseFrameSeq: number;
  regionRev: number;
  renditionId: ComputerRenditionId;
  sourceKind: ComputerSourceKind;
  encodeUs: number;
  sendQueueUs: number;
  viewportW: number;
  viewportH: number;
  scrollX: number;
  scrollY: number;
  zoomX1000: number;
  extFlags: number;
}

export type ComputerBinaryFrameMetaAny = (ComputerBinaryFrameMeta & { version: 1 }) | ComputerBinaryFrameMetaV2;

export function encodeComputerFrameHeader(meta: ComputerBinaryFrameMeta): Uint8Array<ArrayBuffer> {
  const version = meta.version ?? COMPUTER_FRAME_VERSION;
  if (version !== COMPUTER_FRAME_VERSION) {
    throw new RangeError(`Unsupported computer frame version: ${version}`);
  }
  if (!Number.isInteger(meta.width) || meta.width < 1 || meta.width > COMPUTER_FRAME_MAX_DIMENSION) {
    throw new RangeError(`Invalid computer frame width: ${meta.width}`);
  }
  if (!Number.isInteger(meta.height) || meta.height < 1 || meta.height > COMPUTER_FRAME_MAX_DIMENSION) {
    throw new RangeError(`Invalid computer frame height: ${meta.height}`);
  }
  if (!Number.isInteger(meta.frameSeq) || meta.frameSeq < 0 || meta.frameSeq > 0xffffffff) {
    throw new RangeError(`Invalid computer frame frameSeq: ${meta.frameSeq}`);
  }
  if (!Number.isInteger(meta.geometryEpoch) || meta.geometryEpoch < 0 || meta.geometryEpoch > 0xffffffff) {
    throw new RangeError(`Invalid computer frame geometryEpoch: ${meta.geometryEpoch}`);
  }
  if (!Number.isInteger(meta.payloadLen) || meta.payloadLen < 0 || meta.payloadLen > COMPUTER_FRAME_MAX_BYTES) {
    throw new RangeError(`Invalid computer frame payloadLen: ${meta.payloadLen}`);
  }
  if (!Number.isSafeInteger(meta.captureTsUs) || meta.captureTsUs < 0) {
    throw new RangeError(`Invalid computer frame captureTsUs: ${meta.captureTsUs}`);
  }

  const out = new Uint8Array(new ArrayBuffer(COMPUTER_FRAME_HEADER_BYTES));
  const view = new DataView(out.buffer);
  view.setUint32(0, COMPUTER_FRAME_MAGIC, true);
  view.setUint8(4, version);
  view.setUint8(5, CODEC_TO_ID[meta.codec]);
  view.setUint8(6, meta.flags & 0xff);
  view.setUint8(7, 0);
  view.setUint32(8, meta.frameSeq, true);
  view.setUint32(12, meta.geometryEpoch, true);
  view.setUint16(16, meta.width, true);
  view.setUint16(18, meta.height, true);
  view.setUint32(20, meta.payloadLen, true);
  view.setBigUint64(24, BigInt(meta.captureTsUs), true);
  return out;
}

export function decodeComputerFrameHeader(buf: Uint8Array): (ComputerBinaryFrameMeta & { version: 1 }) | null {
  if (buf.byteLength < COMPUTER_FRAME_HEADER_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== COMPUTER_FRAME_MAGIC) return null;
  const version = view.getUint8(4);
  if (version !== COMPUTER_FRAME_VERSION) return null;
  const codec = ID_TO_CODEC[view.getUint8(5)];
  if (!codec) return null;
  const flags = view.getUint8(6);
  const frameSeq = view.getUint32(8, true);
  const geometryEpoch = view.getUint32(12, true);
  const width = view.getUint16(16, true);
  const height = view.getUint16(18, true);
  const payloadLen = view.getUint32(20, true);
  if (
    width < 1 ||
    width > COMPUTER_FRAME_MAX_DIMENSION ||
    height < 1 ||
    height > COMPUTER_FRAME_MAX_DIMENSION ||
    payloadLen > COMPUTER_FRAME_MAX_BYTES
  ) {
    return null;
  }
  const captureTsUs = Number(view.getBigUint64(24, true));
  if (!Number.isSafeInteger(captureTsUs)) return null;
  return {
    version: 1,
    codec,
    flags,
    frameSeq,
    geometryEpoch,
    width,
    height,
    payloadLen,
    captureTsUs,
  };
}

function isAudioFrameCodec(codec: ComputerFrameCodec): boolean {
  return codec === "audio_pcm16" || codec === "audio_opus";
}

/** Encode the 64-byte little-endian `RMC2 v2` header matching `ramulus-media-core/src/frame.rs`. */
export function encodeComputerFrameHeaderV2(
  meta: Omit<ComputerBinaryFrameMetaV2, "version"> & { version?: 2 },
): Uint8Array<ArrayBuffer> {
  if (!isAudioFrameCodec(meta.codec)) {
    if (!Number.isInteger(meta.width) || meta.width < 1 || meta.width > COMPUTER_FRAME_MAX_DIMENSION) {
      throw new RangeError(`Invalid computer frame width: ${meta.width}`);
    }
    if (!Number.isInteger(meta.height) || meta.height < 1 || meta.height > COMPUTER_FRAME_MAX_DIMENSION) {
      throw new RangeError(`Invalid computer frame height: ${meta.height}`);
    }
  }
  if (!Number.isInteger(meta.payloadLen) || meta.payloadLen < 0 || meta.payloadLen > COMPUTER_FRAME_MAX_BYTES) {
    throw new RangeError(`Invalid computer frame payloadLen: ${meta.payloadLen}`);
  }
  if (!Number.isSafeInteger(meta.captureTsUs) || meta.captureTsUs < 0) {
    throw new RangeError(`Invalid computer frame captureTsUs: ${meta.captureTsUs}`);
  }

  const out = new Uint8Array(new ArrayBuffer(COMPUTER_FRAME_HEADER_BYTES_V2));
  const view = new DataView(out.buffer);
  view.setUint32(0, COMPUTER_FRAME_MAGIC, true);
  view.setUint8(4, COMPUTER_FRAME_VERSION_V2);
  view.setUint8(5, CODEC_TO_ID[meta.codec]);
  view.setUint8(6, meta.flags & 0xff);
  view.setUint8(7, 0);
  view.setUint32(8, meta.frameSeq >>> 0, true);
  view.setUint32(12, meta.geometryEpoch >>> 0, true);
  view.setUint16(16, Math.max(1, meta.width) & 0xffff, true);
  view.setUint16(18, Math.max(1, meta.height) & 0xffff, true);
  view.setUint32(20, meta.payloadLen >>> 0, true);
  view.setBigUint64(24, BigInt(meta.captureTsUs), true);
  // v2 extension fields 32..64
  view.setUint32(32, meta.generation >>> 0, true);
  view.setUint32(36, meta.baseFrameSeq >>> 0, true);
  view.setUint16(40, meta.regionRev & 0xffff, true);
  view.setUint8(42, RENDITION_TO_ID[meta.renditionId]);
  view.setUint8(43, SOURCE_KIND_TO_ID[meta.sourceKind]);
  view.setUint32(44, meta.encodeUs >>> 0, true);
  view.setUint32(48, meta.sendQueueUs >>> 0, true);
  view.setUint16(52, meta.viewportW & 0xffff, true);
  view.setUint16(54, meta.viewportH & 0xffff, true);
  view.setUint16(56, meta.scrollX & 0xffff, true);
  view.setUint16(58, meta.scrollY & 0xffff, true);
  view.setUint16(60, meta.zoomX1000 & 0xffff, true);
  view.setUint16(62, meta.extFlags & 0xffff, true);
  return out;
}

/** Decode either `RMC2 v1` (32B) or `RMC2 v2` (64B) header. */
export function decodeComputerFrameHeaderAny(buf: Uint8Array): ComputerBinaryFrameMetaAny | null {
  if (buf.byteLength < COMPUTER_FRAME_HEADER_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== COMPUTER_FRAME_MAGIC) return null;
  const version = view.getUint8(4);
  if (version === COMPUTER_FRAME_VERSION) {
    return decodeComputerFrameHeader(buf);
  }
  if (version !== COMPUTER_FRAME_VERSION_V2 || buf.byteLength < COMPUTER_FRAME_HEADER_BYTES_V2) {
    return null;
  }
  const codec = ID_TO_CODEC[view.getUint8(5)];
  if (!codec) return null;
  const flags = view.getUint8(6);
  const frameSeq = view.getUint32(8, true);
  const geometryEpoch = view.getUint32(12, true);
  const width = view.getUint16(16, true);
  const height = view.getUint16(18, true);
  const payloadLen = view.getUint32(20, true);
  if (
    (!isAudioFrameCodec(codec) &&
      (width < 1 || width > COMPUTER_FRAME_MAX_DIMENSION || height < 1 || height > COMPUTER_FRAME_MAX_DIMENSION)) ||
    payloadLen > COMPUTER_FRAME_MAX_BYTES
  ) {
    return null;
  }
  const captureTsUs = Number(view.getBigUint64(24, true));
  if (!Number.isSafeInteger(captureTsUs)) return null;
  const renditionId = ID_TO_RENDITION[view.getUint8(42)];
  const sourceKind = ID_TO_SOURCE_KIND[view.getUint8(43)];
  if (!renditionId || !sourceKind) return null;

  return {
    version: 2,
    codec,
    flags,
    frameSeq,
    geometryEpoch,
    width,
    height,
    payloadLen,
    captureTsUs,
    generation: view.getUint32(32, true),
    baseFrameSeq: view.getUint32(36, true),
    regionRev: view.getUint16(40, true),
    renditionId,
    sourceKind,
    encodeUs: view.getUint32(44, true),
    sendQueueUs: view.getUint32(48, true),
    viewportW: view.getUint16(52, true),
    viewportH: view.getUint16(54, true),
    scrollX: view.getUint16(56, true),
    scrollY: view.getUint16(58, true),
    zoomX1000: view.getUint16(60, true),
    extFlags: view.getUint16(62, true),
  };
}

export interface ComputerRoiRect {
  x: number;
  y: number;
  fullWidth: number;
  fullHeight: number;
}

/** Decode the 8-byte LE placement header prefixed to `COMPUTER_FRAME_FLAG_ROI_REFRESH` payloads. */
export function decodeComputerRoiHeader(payload: Uint8Array): ComputerRoiRect | null {
  if (payload.byteLength < COMPUTER_ROI_HEADER_BYTES) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const x = view.getUint16(0, true);
  const y = view.getUint16(2, true);
  const fullWidth = view.getUint16(4, true);
  const fullHeight = view.getUint16(6, true);
  if (
    fullWidth < 1 ||
    fullWidth > COMPUTER_FRAME_MAX_DIMENSION ||
    fullHeight < 1 ||
    fullHeight > COMPUTER_FRAME_MAX_DIMENSION ||
    x >= fullWidth ||
    y >= fullHeight
  ) {
    return null;
  }
  return { x, y, fullWidth, fullHeight };
}

/** Encode an 8-byte LE ROI placement header + cropped image payload. */
export function encodeComputerRoiPayload(rect: ComputerRoiRect, imageBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(COMPUTER_ROI_HEADER_BYTES + imageBytes.byteLength));
  const view = new DataView(out.buffer);
  view.setUint16(0, rect.x, true);
  view.setUint16(2, rect.y, true);
  view.setUint16(4, rect.fullWidth, true);
  view.setUint16(6, rect.fullHeight, true);
  out.set(imageBytes, COMPUTER_ROI_HEADER_BYTES);
  return out;
}

// ── B. Targets, Displays, Sessions, Leases & Handoff Schemas ───────────────────

const normCoord = z.number().min(0).max(1);
const geometryEpoch = z.number().int().nonnegative();

export const ComputerSessionMode = z.enum(["background", "live"]);
export type ComputerSessionMode = z.infer<typeof ComputerSessionMode>;

export const ComputerLiveSubMode = z.enum(["guide", "act"]);
export type ComputerLiveSubMode = z.infer<typeof ComputerLiveSubMode>;

export const ComputerClickPacing = z.enum(["instant", "confirm"]);
export type ComputerClickPacing = z.infer<typeof ComputerClickPacing>;

export const ComputerBlackoutMode = z.enum(["exclude_and_mask", "mask_only", "off"]);
export type ComputerBlackoutMode = z.infer<typeof ComputerBlackoutMode>;

export const ComputerRedactedRect = z.object({
  id: z.string().min(1).max(128),
  displayId: z.number().int().nullable(),
  nx: normCoord,
  ny: normCoord,
  nw: normCoord,
  nh: normCoord,
  label: z.string().max(120).optional(),
});
export type ComputerRedactedRect = z.infer<typeof ComputerRedactedRect>;

export const ComputerLiveAnnotationKind = z.enum(["circle", "rect", "arrow", "label", "highlight", "confirm_ring"]);
export type ComputerLiveAnnotationKind = z.infer<typeof ComputerLiveAnnotationKind>;

export const ComputerLiveAnnotation = z.object({
  id: z.string().min(1).max(128),
  kind: ComputerLiveAnnotationKind,
  nx: normCoord,
  ny: normCoord,
  nw: normCoord.optional(),
  nh: normCoord.optional(),
  toNx: normCoord.optional(),
  toNy: normCoord.optional(),
  label: z.string().max(160).optional(),
  color: z.string().min(1).max(64).optional(),
  ttlMs: z.number().int().min(0).max(60_000).optional(),
  confirmTimeoutMs: z.number().int().min(100).max(30_000).optional(),
  geometryEpoch: geometryEpoch.optional(),
});
export type ComputerLiveAnnotation = z.infer<typeof ComputerLiveAnnotation>;

export const ComputerObserveAfterMode = z.enum(["none", "ax_diff", "frame", "both"]);
export type ComputerObserveAfterMode = z.infer<typeof ComputerObserveAfterMode>;

export const ComputerObserveAfterOptions = z.object({
  mode: ComputerObserveAfterMode.default("none"),
  settleMs: z.number().int().min(0).max(5_000).optional(),
  maxEdge: z.number().int().min(256).max(2048).optional(),
});
export type ComputerObserveAfterOptions = z.infer<typeof ComputerObserveAfterOptions>;

export const ComputerActionObserveResult = z.object({
  frameSeq: z.number().int().nonnegative().optional(),
  captureTsUs: z.number().int().nonnegative().optional(),
  geometryEpoch: geometryEpoch.optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  mimeType: z.string().min(1).max(64).optional(),
  frameBase64: z.string().optional(),
  axDiff: z.unknown().optional(),
  timingsUs: z.record(z.string(), z.number().nonnegative()).optional(),
});
export type ComputerActionObserveResult = z.infer<typeof ComputerActionObserveResult>;

export const ComputerFrameAnchor = z.object({
  frameSeq: z.number().int().nonnegative(),
  captureTsUs: z.number().int().nonnegative(),
  geometryEpoch,
  displayId: z.number().int().nullable(),
  cursorNx: normCoord.optional(),
  cursorNy: normCoord.optional(),
});
export type ComputerFrameAnchor = z.infer<typeof ComputerFrameAnchor>;

export const ComputerLoopTelemetryEntry = z.object({
  ts: z.number().nonnegative(),
  sessionId: Id,
  agentId: Id.nullable(),
  mode: ComputerSessionMode,
  actionKind: z.string().min(1).max(64),
  outcome: z.string().min(1).max(64),
  captureUs: z.number().nonnegative().optional(),
  blackoutUs: z.number().nonnegative().optional(),
  encodeUs: z.number().nonnegative().optional(),
  llmTtftMs: z.number().nonnegative().optional(),
  llmDecodeMs: z.number().nonnegative().optional(),
  safetyWaitMs: z.number().nonnegative().optional(),
  ipcDispatchMs: z.number().nonnegative().optional(),
  osInjectMs: z.number().nonnegative().optional(),
  damageSettledMs: z.number().nonnegative().optional(),
  totalStepMs: z.number().nonnegative(),
});
export type ComputerLoopTelemetryEntry = z.infer<typeof ComputerLoopTelemetryEntry>;

export const ComputerLiveOverlayUpsertRequest = z.object({
  annotations: z.array(ComputerLiveAnnotation).max(32),
  replace: z.boolean().optional(),
  observedFrameSeq: z.number().int().nonnegative().optional(),
  expectedGeometryEpoch: geometryEpoch.optional(),
});
export type ComputerLiveOverlayUpsertRequest = z.infer<typeof ComputerLiveOverlayUpsertRequest>;

export const ComputerLiveModeTransferRequest = z.object({
  mode: ComputerSessionMode,
  expectedTargetId: z.string().min(1).max(160).optional(),
  expectedLiveRunId: Id.optional(),
  expectedPid: z.number().int().positive().optional(),
  liveSubMode: ComputerLiveSubMode.optional(),
  targetId: z.string().min(1).max(160).optional(),
  reason: z.string().max(256).optional(),
});
export type ComputerLiveModeTransferRequest = z.infer<typeof ComputerLiveModeTransferRequest>;

export const ComputerLiveRunnerProvider = z.enum([
  "auto",
  "standard_agent",
  "openai_realtime",
  "gemini_live",
  "open_vlm",
]);
export type ComputerLiveRunnerProvider = z.infer<typeof ComputerLiveRunnerProvider>;

export const ComputerLiveRunnerState = z.enum([
  "idle",
  "connecting",
  "listening",
  "speaking",
  "acting",
  "paused",
  "error",
]);
export type ComputerLiveRunnerState = z.infer<typeof ComputerLiveRunnerState>;

export const ComputerLiveRunnerStartRequest = z.object({
  provider: ComputerLiveRunnerProvider.optional(),
  model: z.string().trim().min(1).max(120).optional(),
  endpointUrl: z.string().trim().min(1).max(512).optional(),
  voice: z.string().trim().min(1).max(64).optional(),
  instructions: z.string().trim().max(4000).optional(),
  maxFps: z.number().int().min(1).max(15).optional(),
  maxEdge: z.union([z.literal(768), z.literal(1024), z.literal(1280)]).optional(),
});
export type ComputerLiveRunnerStartRequest = z.infer<typeof ComputerLiveRunnerStartRequest>;

/** A supplemental text turn on the original realtime connection. */
export const ComputerLiveInstruction = z.object({
  liveRunId: Id,
  commandId: Id,
  text: z.string().trim().min(1).max(4000),
});
export type ComputerLiveInstruction = z.infer<typeof ComputerLiveInstruction>;

/** One successful pull. Host ipcUs contains the native stages, which use their own monotonic clock. */
export const ComputerVisionCaptureMetrics = z.object({
  source: z.enum(["window_stream", "stream_still", "fresh"]),
  sourceWidth: z.number().int().positive(),
  sourceHeight: z.number().int().positive(),
  resolveUs: z.number().int().nonnegative(),
  lookupUs: z.number().int().nonnegative(),
  acquireUs: z.number().int().nonnegative(),
  workerWaitUs: z.number().int().nonnegative(),
  decodeUs: z.number().int().nonnegative(),
  maskUs: z.number().int().nonnegative(),
  resizeUs: z.number().int().nonnegative(),
  encodeUs: z.number().int().nonnegative(),
  permissionUs: z.number().int().nonnegative(),
  privacyUs: z.number().int().nonnegative(),
  ipcUs: z.number().int().nonnegative(),
});
export type ComputerVisionCaptureMetrics = z.infer<typeof ComputerVisionCaptureMetrics>;

const LiveTiming = z.object({
  samples: z.number().int().positive(),
  p50Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
});

/** Host monotonic intervals. Session startup and attachment resolution
 * overlap. Turn series keep their original start across corrections. */
const standardTimingFields = {
  steerWait: LiveTiming.optional(),
  attachmentSave: LiveTiming.optional(),
  attachmentResolve: LiveTiming.optional(),
  sessionReady: LiveTiming.optional(),
  nativeSend: LiveTiming.optional(),
  nativeSteer: LiveTiming.optional(),
  /** Steer dispatch to matching native input echo, independent of RPC acknowledgement. */
  steerEcho: LiveTiming.optional(),
  /** Matching echo to first nonblank text in a new linked root message. */
  steerFirstText: LiveTiming.optional(),
  turnFirstText: LiveTiming.optional(),
  turnElapsed: LiveTiming.optional(),
};
export type ComputerLiveStandardStage = keyof typeof standardTimingFields;

export const ComputerLiveRunnerStatus = z.object({
  sessionId: Id,
  liveRunId: Id.optional(),
  running: z.boolean(),
  state: ComputerLiveRunnerState,
  requestedProvider: ComputerLiveRunnerProvider.nullable(),
  effectiveProvider: z.enum(["standard_agent", "openai_realtime", "gemini_live", "open_vlm"]).nullable(),
  degradedReason: z.string().nullable(),
  model: z.string().nullable(),
  activeKeySlot: z.enum(["primary", "fallback", "none"]).optional(),
  startedAt: z.number().nullable(),
  lastFrameSeq: z.number().int().nonnegative().nullable(),
  // Older Hosts only report the two *Sent counters. Consumption by a model
  // is distinct from local capture and successful transport writes.
  framesCaptured: z.number().int().nonnegative().optional(),
  framesDropped: z.number().int().nonnegative().optional(),
  captureFailures: z.number().int().nonnegative().optional(),
  sendFailures: z.number().int().nonnegative().optional(),
  audioChunksReturned: z.number().int().nonnegative().optional(),
  audioChunksReceived: z.number().int().nonnegative().optional(),
  instructionsSent: z.number().int().nonnegative().optional(),
  responsesReceived: z.number().int().nonnegative().optional(),
  lastCaptureMs: z.number().nonnegative().optional(),
  lastCaptureMetrics: ComputerVisionCaptureMetrics.optional(),
  firstFeedbackMs: z.number().nonnegative().optional(),
  /** Per-run input counts. Estimated serial matches are a subset of matched.
   * Missing includes ambiguous, expired and unanswered completed inputs. */
  feedbackCoverage: z
    .object({
      matched: z.number().int().nonnegative(),
      estimated: z.number().int().nonnegative(),
      missing: z.number().int().nonnegative(),
      cancelled: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(),
    })
    .optional(),
  /** Up to 64 recent samples per series. Missing series have no measurement. */
  timings: z
    .object({
      ...standardTimingFields,
      capture: LiveTiming.optional(),
      feedback: LiveTiming.optional(),
      changedFrame: LiveTiming.optional(),
      interrupt: LiveTiming.optional(),
      /** Elapsed time from an admitted realtime tool call being ready to its handler starting. */
      readyToStart: LiveTiming.optional(),
      tool: LiveTiming.optional(),
    })
    .optional(),
  toolFailures: z.number().int().nonnegative().optional(),
  framesSent: z.number().int().nonnegative(),
  audioChunksSent: z.number().int().nonnegative(),
  actionsExecuted: z.number().int().nonnegative(),
  lastTranscript: z.string().nullable(),
  lastAssistantText: z.string().nullable().optional(),
  lastError: z.string().nullable(),
});
export type ComputerLiveRunnerStatus = z.infer<typeof ComputerLiveRunnerStatus>;

export const ComputerLiveCredentialsStatus = z.object({
  preferredProvider: ComputerLiveRunnerProvider,
  standardFallbackReady: z.boolean(),
  openai: z.object({
    configured: z.boolean(),
    primaryMasked: z.string().nullable(),
    fallbackConfigured: z.boolean(),
    fallbackMasked: z.string().nullable(),
    baseUrl: z.string().nullable(),
    realtimeUrl: z.string().nullable(),
    source: z.enum(["vault", "env_file", "env", "none"]),
  }),
  gemini: z.object({
    configured: z.boolean(),
    primaryMasked: z.string().nullable(),
    source: z.enum(["vault", "env_file", "env", "none"]),
  }),
  openVlm: z.object({
    configured: z.boolean(),
    endpointUrl: z.string().nullable(),
  }),
});
export type ComputerLiveCredentialsStatus = z.infer<typeof ComputerLiveCredentialsStatus>;

export const ComputerLiveCredentialsUpdateRequest = z.object({
  preferredProvider: ComputerLiveRunnerProvider.optional(),
  openaiPrimaryKey: z.string().max(512).nullable().optional(),
  openaiFallbackKey: z.string().max(512).nullable().optional(),
  openaiBaseUrl: z.string().max(512).nullable().optional(),
  openaiRealtimeUrl: z.string().max(512).nullable().optional(),
  geminiApiKey: z.string().max(512).nullable().optional(),
  openVlmEndpointUrl: z.string().max(512).nullable().optional(),
  openVlmApiKey: z.string().max(512).nullable().optional(),
});
export type ComputerLiveCredentialsUpdateRequest = z.infer<typeof ComputerLiveCredentialsUpdateRequest>;

export const ComputerTargetKind = z.enum(["window", "display"]);
export type ComputerTargetKind = z.infer<typeof ComputerTargetKind>;

export const ComputerTargetBounds = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type ComputerTargetBounds = z.infer<typeof ComputerTargetBounds>;

export const ComputerTarget = z.object({
  id: z.string().min(1).max(160),
  kind: ComputerTargetKind,
  label: boundedNonEmptyString(250, "Window"),
  detail: boundedTrimmedNullableString(250),
  appName: z.string().nullable(),
  pid: z.number().int().nullable(),
  windowId: z.number().int().nullable(),
  displayId: z.number().int().nullable(),
  bounds: ComputerTargetBounds,
  pixelScale: z.number().positive().optional(),
  spaceId: z.number().int().nullable(),
  onCurrentSpace: z.boolean().nullable(),
  backgroundCapable: z.boolean(),
  geometryEpoch: z.number().int().nonnegative(),
});
export type ComputerTarget = z.infer<typeof ComputerTarget>;

export const ComputerSessionRole = z.enum(["human", "agent", "observer"]);
export type ComputerSessionRole = z.infer<typeof ComputerSessionRole>;

export const ComputerSessionState = z.enum([
  "observing",
  "agent_acting",
  "human_control",
  "handoff_waiting",
  "stopped",
  "closed",
]);
export type ComputerSessionState = z.infer<typeof ComputerSessionState>;

// Recording is independent of the viewer's network and playback presets.
export const ComputerRecordingOptions = z.object({
  outputPath: z.string().min(1).max(1024).optional(),
  fps: z.union([z.literal(30), z.literal(60), z.literal(120)]).optional(),
  codec: z.enum(["h264", "hevc"]).optional(),
  quality: z.enum(["standard", "high"]).optional(),
});
export type ComputerRecordingOptions = z.infer<typeof ComputerRecordingOptions>;

export const ComputerRecordingStats = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  targetFps: ComputerRecordingOptions.shape.fps.unwrap(),
  codec: ComputerRecordingOptions.shape.codec.unwrap(),
  quality: ComputerRecordingOptions.shape.quality.unwrap(),
  targetBitrate: z.number().int().positive(),
  sourceFrames: z.number().int().positive(),
  frames: z.number().int().positive(),
  averageFps: z.number().nonnegative(),
  droppedFrames: z.number().int().nonnegative(),
});
export type ComputerRecordingStats = z.infer<typeof ComputerRecordingStats>;

export const ComputerQualityPreset = z.enum(["auto", "sharp", "smooth", "saver"]);
export type ComputerQualityPreset = z.infer<typeof ComputerQualityPreset>;

export const ComputerIsolationMode = z
  .enum(["smart", "background_only", "allow_foreground"])
  .transform((mode) => (mode === "smart" ? "background_only" : mode));
export type ComputerIsolationMode = z.infer<typeof ComputerIsolationMode>;

export const ComputerOpenSession = z
  .object({
    targetId: z
      .string()
      .min(1)
      .max(160)
      .refine((id) => id !== "virtual_display" && id !== "virtual:new"),
    workspaceId: Id.nullable().optional(),
    agentId: Id.nullable().optional(),
    name: z.string().trim().max(80).nullable().optional(),
    customTitle: z.string().trim().max(160).nullable().optional(),
    lifecycle: RuntimeSessionLifecycle.optional(),
    reuse: z.boolean().optional(),
    qualityPreset: ComputerQualityPreset.optional(),
    isolationMode: ComputerIsolationMode.optional(),
    mode: ComputerSessionMode.optional(),
    liveSubMode: ComputerLiveSubMode.optional(),
  })
  .strict();
export type ComputerOpenSession = z.infer<typeof ComputerOpenSession>;

export const DEFAULT_SENSITIVE_APP_BLOCKLIST = [
  "Keychain Access",
  "1Password",
  "Bitwarden",
  "KeePassXC",
  "System Settings",
  "System Preferences",
] as const;

export const ComputerScope = z
  .object({
    isolationMode: ComputerIsolationMode.default("background_only"),
    allowedApps: z.array(z.string()).default([]),
    allowedAppsRestricted: z.boolean().default(false),
    blockedApps: z.array(z.string()).default([...DEFAULT_SENSITIVE_APP_BLOCKLIST]),
    blockPasswordFields: z.boolean().default(true),
    maxActionsPerMinute: z.number().int().min(1).max(600).default(120),
    virtualDisplayOnly: z.literal(false).optional(),
  })
  .transform(({ virtualDisplayOnly: _retired, ...scope }) => scope);
export type ComputerScope = z.infer<typeof ComputerScope>;

export const ComputerTouchMode = z.enum(["touchpad", "direct", "pan_zoom"]);
export type ComputerTouchMode = z.infer<typeof ComputerTouchMode>;

export const ComputerCursorMotionStyle = z.enum(["signature_arc", "snappy", "soft_spring", "quiet"]);
export type ComputerCursorMotionStyle = z.infer<typeof ComputerCursorMotionStyle>;

export const ComputerHandoffKind = z.enum(["captcha", "login", "sensitive_prompt", "verification", "custom"]);
export type ComputerHandoffKind = z.infer<typeof ComputerHandoffKind>;

export const ComputerHandoffStatus = z.enum(["waiting", "human_taking_over", "resumed", "cancelled"]);
export type ComputerHandoffStatus = z.infer<typeof ComputerHandoffStatus>;

export const ComputerHandoffState = z.object({
  handoffId: Id,
  agentId: Id,
  reason: z.string().min(1),
  kind: ComputerHandoffKind,
  status: ComputerHandoffStatus,
  requestedAt: z.number(),
  resolvedAt: z.number().nullable(),
  resolutionNote: z.string().nullable(),
});
export type ComputerHandoffState = z.infer<typeof ComputerHandoffState>;

export const ComputerPendingApproval = z.object({
  approvalId: Id,
  agentId: Id,
  actionKind: z.string().min(1),
  summary: z.string().min(1),
  riskLevel: z.enum(["medium", "high"]).default("high"),
  targetRect: z
    .object({
      nx: z.number().min(0).max(1),
      ny: z.number().min(0).max(1),
      nw: z.number().min(0).max(1),
      nh: z.number().min(0).max(1),
    })
    .nullable()
    .default(null),
  requestedAt: z.number(),
});
export type ComputerPendingApproval = z.infer<typeof ComputerPendingApproval>;

/** Legacy Hosts return only a count. A scoped acknowledgement additionally
 * identifies the request and the exact Host-local target it has stopped. */
export const ComputerEmergencyStopResult = z.object({
  stoppedCount: z.number().int().nonnegative(),
  requestId: z.string().min(1).max(128).optional(),
  sessionId: Id.optional(),
  state: z.enum(["stopped", "unconfirmed"]).optional(),
});
export type ComputerEmergencyStopResult = z.infer<typeof ComputerEmergencyStopResult>;

export function computerStopConfirmed(
  result: ComputerEmergencyStopResult | undefined,
  sessionId: string,
  requestId: string,
): boolean {
  return Boolean(
    requestId &&
      result?.requestId === requestId &&
      result.sessionId === sessionId &&
      result.state === "stopped" &&
      Number.isSafeInteger(result.stoppedCount) &&
      (sessionId === "all" ? result.stoppedCount >= 0 : result.stoppedCount === 1),
  );
}

export const ComputerSession = z.object({
  id: Id,
  targetId: z.string().min(1),
  target: ComputerTarget,
  workspaceId: Id.nullable(),
  agentId: Id.nullable(),
  ownerKind: RuntimeSessionOwnerKind.optional(),
  name: boundedTrimmedNullableString(80).optional(),
  customTitle: boundedTrimmedNullableString(160).optional(),
  lifecycle: RuntimeSessionLifecycle.optional(),
  state: ComputerSessionState,
  controller: z.object({
    kind: z.enum(["none", "human", "agent"]),
    actorId: z.string().nullable(),
    leaseId: Id.nullable(),
    expiresAt: z.number().nullable(),
    /** Temporary Viewer input. Other viewers must not pin this lease by renewing it. */
    liveGesture: z.boolean().optional(),
  }),
  transport: z.enum(["local_ws", "webrtc", "relay_abr", "none"]),
  qualityPreset: ComputerQualityPreset,
  isolationMode: ComputerIsolationMode.optional(),
  mode: ComputerSessionMode.optional(),
  liveSubMode: ComputerLiveSubMode.optional(),
  preempted: z.boolean().optional(),
  preemptReason: z.string().max(256).nullable().optional(),
  recordingPath: z.string().nullable(),
  handoff: ComputerHandoffState.nullable(),
  pendingApproval: ComputerPendingApproval.nullable().optional(),
  curtainActive: z.boolean().optional(),
  attachedBrowserSessionId: Id.nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastActivityAt: z.number().optional(),
});
export type ComputerSession = z.infer<typeof ComputerSession>;

export const ComputerInputLease = z.object({
  id: Id,
  sessionId: Id,
  holderKind: z.enum(["human", "agent"]),
  holderId: z.string().min(1),
  expiresAt: z.number().int().positive(),
});
export type ComputerInputLease = z.infer<typeof ComputerInputLease>;

export const ComputerViewerTicket = z.object({
  id: Id,
  sessionId: Id,
  extensionId: z.string(),
  target: ComputerTarget,
  expiresAt: z.number().int().positive(),
  wsPath: z.string(),
  webrtcOfferPath: z.string(),
});
export type ComputerViewerTicket = z.infer<typeof ComputerViewerTicket>;

export const ComputerInputResult = z.object({
  status: z.enum(["sent", "confirmed"]),
  observe: ComputerActionObserveResult.optional(),
});
export type ComputerInputResult = z.infer<typeof ComputerInputResult>;

export const ComputerClipboardReadResult = z.object({
  supported: z.boolean(),
  text: z.string().nullable(),
  imageBase64: z.string().nullable().optional(),
  imageMime: z.string().nullable().optional(),
  concealed: z.boolean().default(false),
  types: z.array(z.string()).default([]),
});
export type ComputerClipboardReadResult = z.infer<typeof ComputerClipboardReadResult>;

export const ComputerClipboardWriteResult = z.object({
  supported: z.boolean(),
  writtenType: z.string(),
  types: z.array(z.string()).default([]),
});
export type ComputerClipboardWriteResult = z.infer<typeof ComputerClipboardWriteResult>;

export const ComputerDisplayWindow = z.object({
  pid: z.number().int(),
  windowId: z.number().int(),
  appName: z.string(),
  title: z.string(),
  displayId: z.number().int().nullable(),
  bounds: ComputerTargetBounds,
});
export type ComputerDisplayWindow = z.infer<typeof ComputerDisplayWindow>;

export const ComputerDisplayLaunchResult = z.object({
  displayId: z.number().int(),
  launched: z.string(),
  pid: z.number().int().nullable().optional(),
  windowId: z.number().int().nullable().optional(),
  movedToDisplay: z.boolean(),
});
export type ComputerDisplayLaunchResult = z.infer<typeof ComputerDisplayLaunchResult>;

export const ComputerFileTransferRecord = z.object({
  id: Id,
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  mime: z.string(),
  copiedToClipboard: z.boolean().default(false),
  createdAt: z.number(),
});
export type ComputerFileTransferRecord = z.infer<typeof ComputerFileTransferRecord>;

export const ComputerCurtainResult = z.object({
  displayId: z.number().int(),
  active: z.boolean(),
  supported: z.boolean(),
});
export type ComputerCurtainResult = z.infer<typeof ComputerCurtainResult>;

export const ComputerAttachBrowserResult = z.object({
  computerSessionId: Id,
  browserSessionId: Id,
  url: z.string(),
  title: z.string(),
  backend: z.string(),
});
export type ComputerAttachBrowserResult = z.infer<typeof ComputerAttachBrowserResult>;

// ── C. Unified Input, Gesture, Cursor Shape & Cursor Pose Schemas ──────────────

export const ComputerPointerButton = z.enum(["left", "right", "middle"]);
export type ComputerPointerButton = z.infer<typeof ComputerPointerButton>;

export const ComputerModifierKey = z.enum(["meta", "ctrl", "alt", "shift"]);
export type ComputerModifierKey = z.infer<typeof ComputerModifierKey>;

export const SystemCursorShapeName = z.enum([
  "default",
  "text",
  "vertical-text",
  "pointer",
  "grab",
  "grabbing",
  "crosshair",
  "wait",
  "progress",
  "not-allowed",
  "ns-resize",
  "ew-resize",
  "nesw-resize",
  "nwse-resize",
  "all-scroll",
  "col-resize",
  "row-resize",
  "unknown",
]);
export type SystemCursorShapeName = z.infer<typeof SystemCursorShapeName>;

/** Allows full Unicode (including CJK/IME & supplementary planes) while rejecting C0 controls except `\n`/`\t`, plus DEL. */
export function isValidComputerInputText(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return false;
    if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) return false;
    if (cp === 0x7f) return false;
  }
  return true;
}

const staleFrameGuardFields = {
  observedFrameSeq: z.number().int().nonnegative().optional(),
  expectedGeometryEpoch: geometryEpoch.optional(),
};

export const ComputerInputAction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pointer_move"),
    nx: normCoord,
    ny: normCoord,
    geometryEpoch,
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("pointer_down"),
    nx: normCoord,
    ny: normCoord,
    button: ComputerPointerButton,
    clickCount: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    geometryEpoch,
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("pointer_up"),
    nx: normCoord,
    ny: normCoord,
    button: ComputerPointerButton,
    clickCount: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    geometryEpoch,
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("click"),
    nx: normCoord,
    ny: normCoord,
    button: ComputerPointerButton.optional(),
    clickCount: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    geometryEpoch,
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("wheel"),
    nx: normCoord,
    ny: normCoord,
    dx: z.number(),
    dy: z.number(),
    geometryEpoch,
    smooth: z.boolean().optional(),
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("drag"),
    fromNx: normCoord,
    fromNy: normCoord,
    toNx: normCoord,
    toNy: normCoord,
    button: ComputerPointerButton.optional(),
    geometryEpoch,
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("key_down"),
    key: z.string().min(1).max(64),
    code: z.string().min(1).max(64).optional(),
    repeat: z.boolean().optional(),
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("key_up"),
    key: z.string().min(1).max(64),
    code: z.string().min(1).max(64).optional(),
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("key_press"),
    key: z.string().min(1).max(64),
    code: z.string().min(1).max(64).optional(),
    modifiers: z.array(ComputerModifierKey).optional(),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("hotkey"),
    keys: z.array(z.string().min(1).max(64)).min(1).max(8),
    ...staleFrameGuardFields,
  }),
  z.strictObject({
    kind: z.literal("text"),
    text: z.string().min(1).max(1024).refine(isValidComputerInputText),
    ...staleFrameGuardFields,
  }),
]);
export type ComputerInputAction = z.infer<typeof ComputerInputAction>;

export const CursorPoseAction = z.enum(["idle", "move", "click", "drag", "type", "observe"]);
export type CursorPoseAction = z.infer<typeof CursorPoseAction>;

const NormalizedRect = z.object({
  nx: normCoord,
  ny: normCoord,
  nw: normCoord,
  nh: normCoord,
});

// Only use after both endpoints have explicitly authorized direct media.
export { DIRECT_STUN_URL as COMPUTER_DIRECT_STUN_URL } from "./connectivity.ts";
export const ComputerTurnCredentials = z.object({
  urls: z
    .array(
      z.enum([
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turn:turn.cloudflare.com:3478?transport=tcp",
        "turns:turn.cloudflare.com:5349?transport=tcp",
        "turns:turn.cloudflare.com:443?transport=tcp",
      ]),
    )
    .min(1)
    .max(4),
  username: z.string().min(1).max(512),
  credential: z.string().min(1).max(512),
});
export type ComputerTurnCredentials = z.infer<typeof ComputerTurnCredentials>;
export const ComputerTurnAllocation = z
  .object({
    iceTransportPolicy: z.literal("relay"),
    expiresAt: z.number().int().positive(),
    host: ComputerTurnCredentials,
    device: ComputerTurnCredentials,
  })
  .refine((pair) => pair.host.username !== pair.device.username && pair.host.credential !== pair.device.credential);
export type ComputerTurnAllocation = z.infer<typeof ComputerTurnAllocation>;
export const ComputerStreamPipelineStats = z.object({
  captureFps: z.number().nonnegative(),
  submittedFps: z.number().nonnegative(),
  encodedFps: z.number().nonnegative(),
  encodeLatencyUs: z.number().nonnegative(),
});
export type ComputerStreamPipelineStats = z.infer<typeof ComputerStreamPipelineStats>;

export const ComputerLimiterReason = z.enum([
  "none",
  "network_bwe",
  "encoder_budget",
  "decoder_backlog",
  "display_hz",
  "quota_lite",
]);
export type ComputerLimiterReason = z.infer<typeof ComputerLimiterReason>;

export const ComputerStageTimingsUs = z.object({
  captureWaitUs: z.number().nonnegative(),
  encodeUs: z.number().nonnegative(),
  sendQueueUs: z.number().nonnegative(),
  pacingDelayUs: z.number().nonnegative(),
  networkRttUs: z.number().nonnegative(),
  jitterBufferUs: z.number().nonnegative(),
  decodeUs: z.number().nonnegative(),
  presentWaitUs: z.number().nonnegative(),
});
export type ComputerStageTimingsUs = z.infer<typeof ComputerStageTimingsUs>;

export const ComputerSubscriberTelemetry = z.object({
  subscriberId: z.string(),
  transport: z.string(),
  renditionId: ComputerRenditionId,
  fps: z.number().nonnegative(),
  bweBps: z.number().nonnegative(),
  actualBitrateBps: z.number().nonnegative(),
  rttUs: z.number().nonnegative(),
  baselineRttUs: z.number().nonnegative(),
  lossPct: z.number().nonnegative(),
  nackCount: z.number().int().nonnegative(),
  pliCount: z.number().int().nonnegative(),
  droppedFrames: z.number().int().nonnegative(),
  freezeCount: z.number().int().nonnegative(),
  queueAgeMs: z.number().int().nonnegative(),
  limiterReason: ComputerLimiterReason,
  stages: ComputerStageTimingsUs,
});
export type ComputerSubscriberTelemetry = z.infer<typeof ComputerSubscriberTelemetry>;

export const ComputerDirectMediaCandidate = z.object({
  kind: z.enum(["loopback", "lan", "tailscale"]),
  url: z.string().min(1),
});
export type ComputerDirectMediaCandidate = z.infer<typeof ComputerDirectMediaCandidate>;

export const ComputerControlBatchItem = z.object({
  seq: z.number().int().nonnegative(),
  leaseId: z.string().min(1),
  preserveHostPointer: z.boolean().optional(),
  observedFrameSeq: z.number().int().nonnegative().optional(),
  expectedGeometryEpoch: geometryEpoch.optional(),
  observeAfter: ComputerObserveAfterOptions.optional(),
  action: ComputerInputAction,
});
export type ComputerControlBatchItem = z.infer<typeof ComputerControlBatchItem>;

export const ComputerControlBatchRequest = z.object({
  items: z.array(ComputerControlBatchItem).min(1).max(16),
});
export type ComputerControlBatchRequest = z.infer<typeof ComputerControlBatchRequest>;

export const ComputerControlBatchResult = z.object({
  results: z.array(
    z.object({
      seq: z.number().int().nonnegative(),
      outcome: z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true) }),
        z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
      ]),
    }),
  ),
  lastAppliedSeq: z.number().int().nonnegative().nullable(),
  abortedAtSeq: z.number().int().nonnegative().nullable(),
});
export type ComputerControlBatchResult = z.infer<typeof ComputerControlBatchResult>;

export const ComputerControlEnvelope = z.discriminatedUnion("type", [
  // Host → viewer only. Re-read status with the viewer's own authorization.
  z.object({ type: z.literal("live.status.changed") }),
  // Private duplex audio on the authenticated Computer connection. A channel
  // exists only for one operator, media subscriber and Live generation.
  z.object({ type: z.literal("live.audio.open"), liveRunId: Id, channelId: Id }),
  z.object({ type: z.literal("live.audio.close"), liveRunId: Id, channelId: Id }),
  z.object({
    type: z.literal("live.audio.input"),
    liveRunId: Id,
    channelId: Id,
    seq: z.number().int().nonnegative(),
    pcm16: z.string().min(4).max(8192),
  }),
  z.object({
    type: z.literal("live.audio.output"),
    liveRunId: Id,
    channelId: Id,
    seq: z.number().int().nonnegative(),
    pcm16: z.string().min(4).max(8192),
    sampleRateHz: z.number().int().min(8000).max(48000),
  }),
  z.object({
    type: z.literal("live.audio.state"),
    liveRunId: Id,
    channelId: Id,
    state: z.enum(["ready", "clear", "closed", "denied"]),
  }),
  z.object({ type: z.literal("stream.ping"), id: z.number().int().nonnegative() }),
  z.object({ type: z.literal("stream.pong"), id: z.number().int().nonnegative() }),
  z.object({
    type: z.literal("input"),
    seq: z.number().int().nonnegative(),
    leaseId: z.string().min(1),
    preserveHostPointer: z.boolean().optional(),
    observedFrameSeq: z.number().int().nonnegative().optional(),
    expectedGeometryEpoch: geometryEpoch.optional(),
    observeAfter: ComputerObserveAfterOptions.optional(),
    action: ComputerInputAction,
  }),
  z.object({
    type: z.literal("input.result"),
    seq: z.number().int().nonnegative(),
    outcome: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
    ]),
    observe: ComputerActionObserveResult.optional(),
  }),
  z.object({
    type: z.literal("cursor.hit_test"),
    reqId: z.number().int().nonnegative(),
    nx: normCoord,
    ny: normCoord,
    geometryEpoch,
  }),
  z.object({
    type: z.literal("cursor.hit_result"),
    reqId: z.number().int().nonnegative(),
    shape: SystemCursorShapeName,
    role: z.string(),
    elementRect: NormalizedRect.nullable(),
    interactive: z.boolean(),
  }),
  z.object({
    type: z.literal("cursor.pose"),
    actorId: z.string().min(1),
    actorKind: z.enum(["agent", "human"]),
    actorIndex: z.number().int().min(0).max(254).optional(),
    nx: normCoord,
    ny: normCoord,
    rotationRad: z.number(),
    action: CursorPoseAction,
    label: z.string().optional(),
    dismissed: z.boolean().optional(),
    ageMs: z.number().nonnegative().optional(),
    seq: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("stream.reconfigure"),
    qualityPreset: ComputerQualityPreset.optional(),
    maxFps: z.number().int().positive().optional(),
    maxWidth: z.number().int().positive().optional(),
    maxHeight: z.number().int().positive().optional(),
    maxBitrateBps: z.number().int().positive().optional(),
    codec: z.enum(["auto", "h264", "hevc"]).optional(),
    chromaMode: z.enum(["420", "444"]).optional(),
    audioEnabled: z.boolean().optional(),
    losslessDelayMs: z.number().int().nonnegative().optional(),
    roi: NormalizedRect.nullable().optional(),
  }),
  z.object({
    type: z.literal("stream.telemetry"),
    probeSeq: z.number().int().nonnegative().optional(),
    rttMs: z.number().nonnegative().optional(),
    decodeMs: z.number().nonnegative().optional(),
    renderFps: z.number().nonnegative().optional(),
    droppedFrames: z.number().int().nonnegative().optional(),
    bufferFrames: z.number().int().nonnegative().optional(),
    playbackFpsLimit: z.union([z.literal(60), z.literal(90)]).optional(),
  }),
  z.object({
    type: z.literal("stream.request_idr"),
    reason: z.enum(["loss", "seek", "reconnect"]),
  }),
  z.object({
    type: z.literal("stream.stats"),
    fps: z.number().nonnegative(),
    encodeUs: z.number().nonnegative(),
    bitrateBps: z.number().nonnegative(),
    geometryEpoch,
    droppedFrames: z.number().int().nonnegative(),
    idlePaused: z.boolean(),
    pipeline: ComputerStreamPipelineStats.optional(),
  }),
  z.object({
    type: z.literal("emergency_stop"),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("overlay.annotations.upsert"),
    annotations: z.array(ComputerLiveAnnotation).max(32),
    replace: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("overlay.annotations.clear"),
    ids: z.array(z.string().min(1).max(128)).max(32).optional(),
    reason: z.string().max(256).optional(),
  }),
  z.object({
    type: z.literal("voice.barge_in"),
    ts: z.number().nonnegative().optional(),
    source: z.enum(["user_speech", "manual", "system"]).optional(),
    reason: z.string().max(256).optional(),
  }),
  z.object({
    type: z.literal("session.mode_changed"),
    mode: ComputerSessionMode,
    liveSubMode: ComputerLiveSubMode.optional(),
    preempted: z.boolean().optional(),
    reason: z.string().max(256).optional(),
  }),
]);
export type ComputerControlEnvelope = z.infer<typeof ComputerControlEnvelope>;

// ── Compact 20-byte Binary Pose Frame ─────────────────────────────────────────

export const COMPUTER_CURSOR_POSE_MAGIC = 0x50; // 'P'
export const COMPUTER_CURSOR_POSE_VERSION = 1;
export const COMPUTER_CURSOR_POSE_BYTES = 20;

const POSE_ACTION_TO_ID: Record<CursorPoseAction, number> = {
  idle: 0,
  move: 1,
  click: 2,
  drag: 3,
  type: 4,
  observe: 5,
};

const ID_TO_POSE_ACTION: readonly CursorPoseAction[] = ["idle", "move", "click", "drag", "type", "observe"];

export interface CursorPoseBinary {
  actorIndex: number;
  nx: number;
  ny: number;
  rotationRad: number;
  action: CursorPoseAction;
  seq: number;
}

export function encodeCursorPoseBinary(pose: CursorPoseBinary): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(pose.actorIndex) || pose.actorIndex < 0 || pose.actorIndex > 255) {
    throw new RangeError(`Invalid actorIndex: ${pose.actorIndex}`);
  }
  const out = new Uint8Array(new ArrayBuffer(COMPUTER_CURSOR_POSE_BYTES));
  const view = new DataView(out.buffer);
  view.setUint8(0, COMPUTER_CURSOR_POSE_MAGIC);
  view.setUint8(1, COMPUTER_CURSOR_POSE_VERSION);
  view.setUint8(2, POSE_ACTION_TO_ID[pose.action]);
  view.setUint8(3, pose.actorIndex & 0xff);
  view.setFloat32(4, pose.nx, true);
  view.setFloat32(8, pose.ny, true);
  view.setFloat32(12, pose.rotationRad, true);
  view.setUint32(16, pose.seq >>> 0, true);
  return out;
}

export function decodeCursorPoseBinary(buf: Uint8Array): CursorPoseBinary | null {
  if (buf.byteLength < COMPUTER_CURSOR_POSE_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint8(0) !== COMPUTER_CURSOR_POSE_MAGIC) return null;
  if (view.getUint8(1) !== COMPUTER_CURSOR_POSE_VERSION) return null;
  const action = ID_TO_POSE_ACTION[view.getUint8(2)];
  if (!action) return null;
  const actorIndex = view.getUint8(3);
  const nx = view.getFloat32(4, true);
  const ny = view.getFloat32(8, true);
  const rotationRad = view.getFloat32(12, true);
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(rotationRad)) return null;
  const seq = view.getUint32(16, true);
  return { actorIndex, nx, ny, rotationRad, action, seq };
}

// ── D. 3-Tier Settings Schemas (L1 / L2 / L3) ──────────────────────────────────

export const ComputerIsolationSettings = z
  .object({
    mode: ComputerIsolationMode.default("background_only"),
  })
  .prefault({});

export const ComputerStreamingSettings = z
  .object({
    qualityPreset: ComputerQualityPreset.default("auto"),
    maxFps: z.union([z.literal(30), z.literal(60), z.literal(120)]).default(60),
    losslessRefreshEnabled: z.boolean().default(true),
    losslessDelayMs: z.number().int().min(50).max(5000).default(650),
    sharpTextMode: z.boolean().default(true),
    allowPublicDirect: z.boolean().default(false),
    allowManagedTurn: z.boolean().default(false),
    encoderPreference: z.enum(["auto", "hevc", "h264"]).default("auto"),
    audioEnabled: z.boolean().default(false),
    remoteAccess: z.enum(["local_only", "lan_tailscale", "relay"]).default("local_only"),
  })
  .prefault({});

export const ComputerMobileSettings = z
  .object({
    defaultMode: ComputerTouchMode.default("direct"),
    sensitivity: z.number().min(0.5).max(2.5).default(1.0),
    ballistics: z.boolean().default(true),
    naturalScroll: z.boolean().default(true),
    inertialScroll: z.boolean().default(true),
    longPressAction: z.enum(["loupe", "right_click"]).default("loupe"),
    touchHalo: z.boolean().default(true),
    clickRipple: z.boolean().default(true),
    haptics: z.enum(["medium", "light", "off"]).default("medium"),
    targetMagnetism: z.boolean().default(true),
    leftEdgeGuard: z.boolean().default(true),
    edgePanning: z.boolean().default(true),
    keyboardAwarePan: z.boolean().default(true),
    followAgentCamera: z.boolean().default(true),
    smartFocusZoom: z.boolean().default(true),
    threeFingerTap: z.enum(["middle_click", "keyboard", "toggle_mode"]).default("middle_click"),
    threeFingerSwipeX: z.enum(["history", "tabs", "none"]).default("history"),
  })
  .prefault({});

export const ComputerSafetySettings = z
  .object({
    scopeMode: z.enum(["smart", "allowlist_only", "disabled"]).default("smart"),
    sensitiveAppBlocklist: z.array(z.string()).default([...DEFAULT_SENSITIVE_APP_BLOCKLIST]),
    allowQuickJsScript: z.boolean().default(true),
    maxActionsPerMinute: z.number().int().min(1).max(600).default(120),
    autoHandoffOnSensitive: z.boolean().default(true),
    confirmHighRiskActions: z.boolean().default(false),
    privacyCurtainOnPhysical: z.boolean().default(false),
    autoRecordAgentSessions: z.boolean().default(false),
  })
  .prefault({});

export const ComputerCursorSettings = z
  .object({
    colorMode: z.enum(["theme_adaptive", "multi_agent"]).default("theme_adaptive"),
    motionStyle: ComputerCursorMotionStyle.default("signature_arc"),
    float: z.boolean().default(true),
    halo: z.boolean().default(true),
    rotate: z.boolean().default(false),
    badge: z.enum(["compact", "detailed", "hidden"]).default("compact"),
    idle: z.enum(["short", "normal", "control"]).optional(),
    captureExclusion: z.boolean().default(true),
  })
  .prefault({});

export function agentCursorIdleMs(idle: ComputerSettings["cursor"]["idle"]): number {
  return idle === "control" ? 0 : idle === "short" ? 15_000 : 30_000;
}

export const ComputerLiveSettings = z
  .object({
    enabled: z.boolean().default(false),
    defaultSubMode: ComputerLiveSubMode.default("act"),
    clickPacing: ComputerClickPacing.default("instant"),
    /** Operator-selected spacing for consecutive automatic actions. Omitted by older Hosts. */
    actionSpeed: z.enum(["slow", "normal", "fast"]).optional(),
    globalEmergencyShortcut: z.string().min(1).max(64).default("CommandOrControl+Shift+."),
    doubleEscEmergencyStop: z.boolean().default(true),
    physicalPreemptThresholdPx: z.number().int().min(4).max(128).default(16),
    blackoutMode: ComputerBlackoutMode.default("exclude_and_mask"),
    customRedactedRects: z.array(ComputerRedactedRect).max(16).default([]),
    allowRealtimeModelDirect: z.boolean().default(true),
    voiceBargeIn: z.boolean().default(true),
    aiVisionMaxFps: z.number().int().min(1).max(15).default(5),
    aiVisionMaxEdge: z.union([z.literal(768), z.literal(1024), z.literal(1280)]).default(1024),
  })
  .prefault({});
export type ComputerLiveSettings = z.infer<typeof ComputerLiveSettings>;

export const ComputerAdvancedSettings = z
  .object({
    transportLock: z.enum(["auto", "local_ws", "webrtc", "relay_abr"]).default("auto"),
    queueDepth: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(2),
    minBitrateMbps: z.number().min(0.1).max(50).default(0.5),
    maxBitrateMbps: z.number().min(0.5).max(100).default(20),
    keyframeIntervalS: z.number().int().min(1).max(30).default(2),
    keyGapMs: z.number().int().min(0).max(200).default(8),
    mousePrimerMs: z.number().int().min(0).max(200).default(6),
    clickGapMs: z.number().int().min(0).max(200).default(16),
    postActionWait: z.enum(["none", "default"]).default("default"),
    typeBatchUnits: z.number().int().min(1).max(128).default(16),
    fastPath: z.enum(["on", "guard", "shadow", "off"]).default("guard"),
    axMaxElements: z.number().int().min(10).max(5000).default(400),
    axMaxDepth: z.number().int().min(1).max(64).default(12),
    agentScreenshotFormat: z.enum(["jpeg", "png"]).default("jpeg"),
    agentJpegQuality: z.number().int().min(10).max(100).default(80),
    idleEncoderReleaseS: z.number().int().min(5).max(600).default(30),
  })
  .prefault({});

export const ComputerSettings = z
  .object({
    isolation: ComputerIsolationSettings,
    streaming: ComputerStreamingSettings,
    mobile: ComputerMobileSettings,
    safety: ComputerSafetySettings,
    cursor: ComputerCursorSettings,
    live: ComputerLiveSettings,
    advanced: ComputerAdvancedSettings,
  })
  .prefault({});
export type ComputerSettings = z.infer<typeof ComputerSettings>;

export const DEFAULT_COMPUTER_SETTINGS: ComputerSettings = ComputerSettings.parse({});

/** Native Computer capabilities exposed by Host status and persisted client snapshots. */
export const ComputerMediaCapabilities = z.object({
  rustWebrtc: z.boolean().optional(),
  hevcWebrtc: z.boolean().optional(),
  opusAudio: z.boolean().optional(),
  directWs: z.boolean().optional(),
  browserMedia: z.boolean().optional(),
  inputFastPath: z.boolean().optional(),
  relayMux: z.boolean().optional(),
});
export type ComputerMediaCapabilities = z.infer<typeof ComputerMediaCapabilities>;

export const ComputerCapabilities = z.object({
  targetedRecording: z.boolean().optional(),
  studioRecording: z.boolean().optional(),
  studioApplicationAudio: z.boolean().optional(),
  studioCursorEvents: z.boolean().optional(),
  protectedRecording: z.boolean().optional(),
  pointerShape: z.boolean(),
  backgroundInput: z.boolean(),
  blackoutZones: z.boolean().optional(),
  liveAnnotations: z.boolean().optional(),
  globalKillSwitch: z.boolean().optional(),
  aiVisionTap: z.boolean().optional(),
  scopedVisionFrames: z.boolean().optional(),
  axPruneV2: z.boolean().optional(),
  media: ComputerMediaCapabilities.optional(),
});
export type ComputerCapabilities = z.infer<typeof ComputerCapabilities>;

// ── E. Audit Events, Stream Packet Framing & Routes ────────────────────────────

export const ComputerAuditEvent = z.object({
  id: Id,
  sessionId: Id,
  actorKind: z.enum(["human", "agent", "system"]),
  actorId: z.string(),
  eventType: z.string(),
  targetId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  outcome: z.enum(["ok", "denied", "unknown", "handoff"]),
  createdAt: z.number(),
});
export type ComputerAuditEvent = z.infer<typeof ComputerAuditEvent>;

export const COMPUTER_STREAM_PACKET_HEADER_BYTES = 5;
export const COMPUTER_STREAM_PACKET_MEDIA = 0x01 as const;
export const COMPUTER_STREAM_PACKET_CONTROL = 0x02 as const;
export const COMPUTER_STREAM_PACKET_CURSOR_POSE = 0x03 as const;
export const COMPUTER_STREAM_PACKET_AUDIO = 0x04 as const;
export const COMPUTER_AUDIO_HEADER_BYTES = 16;
export const COMPUTER_WS_FLOW_PROTOCOL = "ramulus-computer-flow-v1";
export const COMPUTER_WS_FLOW_PROTOCOL_V2 = "ramulus-computer-flow-v2";
export const ComputerStreamFrameAck = z.object({
  type: z.literal("stream.frame_ack"),
  frameSeq: z.number().int().min(0).max(0xffffffff),
  presentedFrameSeq: z.number().int().min(0).max(0xffffffff).optional(),
  playbackFpsLimit: z.union([z.literal(60), z.literal(90), z.literal(120)]).optional(),
});
export type ComputerStreamFrameAck = z.infer<typeof ComputerStreamFrameAck>;
export type ComputerStreamPacketType =
  | typeof COMPUTER_STREAM_PACKET_MEDIA
  | typeof COMPUTER_STREAM_PACKET_CONTROL
  | typeof COMPUTER_STREAM_PACKET_CURSOR_POSE
  | typeof COMPUTER_STREAM_PACKET_AUDIO;

export interface ComputerAudioFrame {
  sampleRate: number;
  channels: number;
  seq: number;
  timestampUs: number;
  /** Signed 16-bit little-endian interleaved PCM samples. */
  pcm16: Uint8Array;
}

export function encodeComputerAudioFrame(frame: ComputerAudioFrame): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(COMPUTER_AUDIO_HEADER_BYTES + frame.pcm16.byteLength));
  const view = new DataView(out.buffer);
  view.setUint32(0, frame.sampleRate >>> 0, true);
  view.setUint16(4, frame.channels & 0xffff, true);
  view.setUint16(6, 16, true); // PCM16
  view.setUint32(8, frame.seq >>> 0, true);
  view.setUint32(12, Math.floor(frame.timestampUs / 1000) >>> 0, true);
  out.set(frame.pcm16, COMPUTER_AUDIO_HEADER_BYTES);
  return out;
}

export function decodeComputerAudioFrame(buf: Uint8Array): ComputerAudioFrame | null {
  if (buf.byteLength < COMPUTER_AUDIO_HEADER_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const sampleRate = view.getUint32(0, true);
  const channels = view.getUint16(4, true);
  const bitsPerSample = view.getUint16(6, true);
  if (sampleRate < 8000 || sampleRate > 192000 || channels < 1 || channels > 8 || bitsPerSample !== 16) {
    return null;
  }
  const seq = view.getUint32(8, true);
  const timestampMs = view.getUint32(12, true);
  return {
    sampleRate,
    channels,
    seq,
    timestampUs: timestampMs * 1000,
    pcm16: buf.subarray(COMPUTER_AUDIO_HEADER_BYTES),
  };
}

const MAX_STREAM_PACKET_PAYLOAD = COMPUTER_FRAME_MAX_BYTES + COMPUTER_FRAME_HEADER_BYTES_V2;

export function encodeComputerStreamPacket(
  packetType: ComputerStreamPacketType,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (payload.byteLength > MAX_STREAM_PACKET_PAYLOAD) {
    throw new RangeError(`Stream packet payload exceeds max size: ${payload.byteLength}`);
  }
  const out = new Uint8Array(new ArrayBuffer(COMPUTER_STREAM_PACKET_HEADER_BYTES + payload.byteLength));
  const view = new DataView(out.buffer);
  view.setUint8(0, packetType);
  view.setUint32(1, payload.byteLength >>> 0, true);
  out.set(payload, COMPUTER_STREAM_PACKET_HEADER_BYTES);
  return out;
}

export function decodeComputerStreamPacket(
  buf: Uint8Array,
): { packetType: ComputerStreamPacketType; payload: Uint8Array; byteLength: number } | null {
  if (buf.byteLength < COMPUTER_STREAM_PACKET_HEADER_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const rawType = view.getUint8(0);
  if (
    rawType !== COMPUTER_STREAM_PACKET_MEDIA &&
    rawType !== COMPUTER_STREAM_PACKET_CONTROL &&
    rawType !== COMPUTER_STREAM_PACKET_CURSOR_POSE &&
    rawType !== COMPUTER_STREAM_PACKET_AUDIO
  ) {
    return null;
  }
  const payloadLen = view.getUint32(1, true);
  if (payloadLen > MAX_STREAM_PACKET_PAYLOAD) return null;
  const byteLength = COMPUTER_STREAM_PACKET_HEADER_BYTES + payloadLen;
  if (buf.byteLength < byteLength) return null;
  return {
    packetType: rawType,
    payload: buf.subarray(COMPUTER_STREAM_PACKET_HEADER_BYTES, byteLength),
    byteLength,
  };
}

const base = "/api/computer";
const session = (id: string) => `${base}/sessions/${encodeURIComponent(id)}`;

export const ComputerRoutes = {
  base,
  status: `${base}/status`,
  reconnect: `${base}/reconnect`,
  targets: `${base}/targets`,
  displayWindows: (id: number | string) => `${base}/displays/${encodeURIComponent(String(id))}/windows`,
  displayMoveWindow: (id: number | string) => `${base}/displays/${encodeURIComponent(String(id))}/move-window`,
  displayLaunch: (id: number | string) => `${base}/displays/${encodeURIComponent(String(id))}/launch`,
  displayCurtain: (id: number | string) => `${base}/displays/${encodeURIComponent(String(id))}/curtain`,
  sessions: `${base}/sessions`,
  session,
  streamTicket: (id: string) => `${session(id)}/stream-ticket`,
  stream: (id: string) => `${session(id)}/stream`,
  streamHttp: (id: string) => `${session(id)}/stream-http`,
  control: (id: string) => `${session(id)}/control`,
  controlBatch: (id: string) => `${session(id)}/control-batch`,
  webrtcPrepare: (id: string) => `${session(id)}/webrtc/prepare`,
  webrtcOffer: (id: string) => `${session(id)}/webrtc/offer`,
  webrtcIce: (id: string) => `${session(id)}/webrtc/ice`,
  lease: (id: string) => `${session(id)}/lease`,
  leaseRenew: (id: string, leaseId: string) => `${session(id)}/lease/${encodeURIComponent(leaseId)}/renew`,
  releaseLease: (id: string, leaseId: string) => `${session(id)}/lease/${encodeURIComponent(leaseId)}`,
  emergencyStop: (id: string) => `${session(id)}/emergency-stop`,
  sessionResume: (id: string) => `${session(id)}/resume`,
  inspect: (id: string) => `${session(id)}/inspect`,
  act: (id: string) => `${session(id)}/act`,
  input: (id: string) => `${session(id)}/input`,
  batch: (id: string) => `${session(id)}/batch`,
  script: (id: string) => `${session(id)}/script`,
  wait: (id: string) => `${session(id)}/wait`,
  handoff: (id: string) => `${session(id)}/handoff`,
  handoffResume: (id: string) => `${session(id)}/handoff/resume`,
  handoffCancel: (id: string) => `${session(id)}/handoff/cancel`,
  approvalRespond: (id: string) => `${session(id)}/approval`,
  record: (id: string) => `${session(id)}/record`,
  clipboard: (id: string) => `${session(id)}/clipboard`,
  filesUpload: (id: string) => `${session(id)}/files`,
  filesRecent: (id: string) => `${session(id)}/files`,
  audit: (id: string) => `${session(id)}/audit`,
  attachBrowser: (id: string) => `${session(id)}/attach-browser`,
  annotations: (id: string) => `${session(id)}/annotations`,
  modeTransfer: (id: string) => `${session(id)}/mode`,
  bargeIn: (id: string) => `${session(id)}/barge-in`,
  aiVisionFrame: (id: string) => `${session(id)}/ai-frame`,
  liveLoopStart: (id: string) => `${session(id)}/live-loop/start`,
  liveLoopInstruction: (id: string) => `${session(id)}/live-loop/instruction`,
  liveLoopStop: (id: string) => `${session(id)}/live-loop/stop`,
  liveLoopStatus: (id: string) => `${session(id)}/live-loop`,
  liveCredentials: `${base}/live-credentials`,
  telemetry: `${base}/telemetry`,
  sessionTelemetry: (id: string) => `${session(id)}/telemetry`,
  settings: `${base}/settings`,
} as const;
