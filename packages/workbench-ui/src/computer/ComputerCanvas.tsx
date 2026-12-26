// WebCodecs and WebRTC presentation with lossless static refreshes.

import {
  COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL,
  COMPUTER_FRAME_FLAG_CONFIG_CHANGE,
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
  COMPUTER_FRAME_FLAG_ROI_REFRESH,
  COMPUTER_ROI_HEADER_BYTES,
  type ComputerBinaryFrameMeta,
  type ComputerFrameCodec,
  type ComputerRoiRect,
  type ComputerStreamPipelineStats,
  decodeComputerRoiHeader,
} from "@ramulus/core";
import { ViewerFramePacer, type ViewerRefreshRate } from "@ramulus/core/viewer-timing";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { useCssZoom } from "../shell/context.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { ViewerRefresh } from "../viewer-refresh.ts";
import { createOffscreenDecodeBridge, type OffscreenDecodeBridge } from "./computer-decode-worker.ts";
import { streamCodecString } from "./stream-codec.ts";

export interface ComputerStageTimingsMs {
  captureMs: number;
  encodeMs: number;
  queueMs: number;
  networkMs: number;
  decodeMs: number;
  presentMs: number;
}

export type ComputerLimiterReason =
  "none" | "bandwidth" | "encoder" | "decoder" | "display_hz" | "cpu" | "quota" | "idle";

export interface ComputerStreamTelemetry {
  bufferFrames?: number;
  pipeline?: ComputerStreamPipelineStats | undefined;
  fps: number;
  decodeMs: number;
  /** Measured presentation wait from decoder output / RTP receive to display VSync (ms). */
  presentWaitMs?: number;
  rttMs: number | null;
  codec: string;
  decoderMode?: "hardware" | "software" | "webrtc" | "image";
  renderMode?: "worker_offscreen" | "webrtc_video" | "main_webcodecs" | "image";
  transport?: string;
  stageMs?: ComputerStageTimingsMs;
  limiterReason?: ComputerLimiterReason;
  bweKbps?: number;
  freezeCount?: number;
  droppedFrames: number;
  /** Decoder failures and loss, used for congestion feedback. */
  clientDroppedFrames?: number;
  /** Decoded frames superseded by a newer frame before the display tick. */
  coalescedFrames?: number;
  bitrateBps: number;
  idlePaused: boolean;
  width: number;
  height: number;
}

export interface ComputerCanvasHandle {
  /** Feeds a decoded binary frame packet from Local WS or Relay ABR HTTP stream. */
  pushFrame(meta: ComputerBinaryFrameMeta, payload: Uint8Array, transferable?: boolean): void;
  showPreview(dataUrl: string, signal: AbortSignal): Promise<boolean>;
  /** Binds a live WebRTC video MediaStreamTrack for Path B playback. */
  setMediaTrack(track: MediaStreamTrack | null, stream?: MediaStream): void;
  /** Discard the last presentation and invalidate pending work on access or target changes. */
  clearFrame?(): void;
  /** Captures the currently displayed frame as a PNG data URL for annotation / Agent handoff. */
  captureSnapshot(): Promise<{ dataUrl: string; width: number; height: number } | null>;
  /** Captures a lightweight downscaled JPEG thumbnail for Device Deck previews without stalling the main thread. */
  captureThumbnail(maxWidth?: number): Promise<string | null>;
  /** Updates host-reported stream.stats or RTT telemetry. */
  mergeTelemetry(partial: Partial<ComputerStreamTelemetry>): void;
  /** Suggested capture cap when this connection is the only viewer. */
  getPlaybackFpsLimit(): ViewerRefreshRate | undefined;
}

import { type ComputerScaleMode, computerFrameRect } from "./viewport-geometry.ts";

export type { ComputerScaleMode } from "./viewport-geometry.ts";

export interface ComputerCanvasProps {
  className?: string;
  scaleMode?: ComputerScaleMode;
  zoom?: number;
  panX?: number;
  panY?: number;
  sharedViewport?: boolean;
  showWaiting?: boolean;
  onStats?: (stats: ComputerStreamTelemetry) => void;
  onRequestIdr?: (reason: "loss" | "seek" | "reconnect") => void;
  onStreamFrame?: () => void;
  onFramePresented?: (info: { frameSeq: number; decodeMs: number }) => void;
  onDecoderUnavailable?: () => void;
  onFrameSize?: (width: number, height: number) => void;
}

function codecToMime(codec: ComputerFrameCodec): string {
  switch (codec) {
    case "webp_lossless":
      return "image/webp";
    case "png_lossless":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "hevc_annexb":
      return "video/hevc";
    default:
      return "video/h264";
  }
}

function webCodecsCandidates(codec: ComputerFrameCodec, codecString?: string): string[] {
  if (codecString?.startsWith("hev1.")) return [codecString, codecString.replace("hev1.", "hvc1.")];
  if (codecString) return [codecString];
  if (codec === "hevc_annexb") {
    return ["hvc1.1.6.L120.90", "hev1.1.6.L120.90", "hvc1.1.6.L93.B0"];
  }
  return ["avc1.64002a", "avc1.4D4028", "avc1.42E01E"];
}

// Desktop frames fill the entire canvas. An opaque backing surface saves an
// alpha-compositing pass when the browser presents large frames at high refresh.
function streamCanvasContext(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  return canvas?.getContext("2d", { alpha: false }) ?? null;
}

async function exportCanvas(canvas: HTMLCanvasElement, type: "image/png" | "image/jpeg", quality?: number) {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) return null;
  return await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = reader.onabort = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

const MAX_QUEUED_DECODES = 8;
const DECODER_RECOVERY_QUEUE_SIZE = 2;
const KEYFRAME_RETRY_INTERVAL_MS = 350;
const H264_OUTPUT_TIMEOUT_MS = 125;

interface PreviewVideoFrame {
  frame: VideoFrame;
  frameSeq: number;
  codec: string;
  decodeMs: number;
  readyAt: number;
  order: number;
  epoch: number;
}

type SnapshotSource = VideoFrame | ImageBitmap | HTMLImageElement | HTMLCanvasElement;

function sourceSize(source: SnapshotSource | HTMLVideoElement) {
  if ("videoWidth" in source) return { width: source.videoWidth, height: source.videoHeight };
  if ("displayWidth" in source)
    return { width: source.displayWidth || source.codedWidth, height: source.displayHeight || source.codedHeight };
  if ("naturalWidth" in source) return { width: source.naturalWidth, height: source.naturalHeight };
  return { width: source.width, height: source.height };
}

export const ComputerCanvas = forwardRef<ComputerCanvasHandle, ComputerCanvasProps>(function ComputerCanvas(
  {
    className,
    scaleMode = "fit",
    zoom = 1,
    panX = 0,
    panY = 0,
    sharedViewport = false,
    showWaiting = true,
    onStats,
    onRequestIdr,
    onStreamFrame,
    onFramePresented,
    onDecoderUnavailable,
    onFrameSize,
  },
  ref,
) {
  const t = useT();
  const cssZoom = useCssZoom();
  const cssZoomRef = useRef(cssZoom);
  cssZoomRef.current = cssZoom;
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerCanvasRef = useRef<HTMLCanvasElement>(null);
  const detailCanvasRef = useRef<HTMLCanvasElement>(null);
  const workerBridgeRef = useRef<OffscreenDecodeBridge | null>(null);
  const workerFailedRef = useRef(false);
  const [workerVisible, setWorkerVisible] = useState(false);
  const workerVisibleRef = useRef(false);
  const [detailVisible, setDetailVisible] = useState(false);
  const detailVisibleRef = useRef(false);
  const latestVideoRef = useRef<ComputerBinaryFrameMeta | null>(null);
  const workerPresentedRef = useRef<number | null>(null);
  const workerQueueRef = useRef(0);
  const coalescedRef = useRef(0);
  const renderModeRef = useRef<"worker_offscreen" | "webrtc_video" | "main_webcodecs" | "image">("main_webcodecs");
  const previewContextRef = useRef<CanvasRenderingContext2D | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(false);
  const [videoVisible, setVideoVisible] = useState(false);
  const videoVisibleRef = useRef(false);
  const [frameSize, setFrameSize] = useState({ width: 0, height: 0 });
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const frameSizeRef = useRef(frameSize);
  const previewLayoutRef = useRef({ scaleMode, zoom });
  previewLayoutRef.current = { scaleMode, zoom };
  const previewViewportRef = useRef({ width: 0, height: 0 });
  const pendingVideoRef = useRef<PreviewVideoFrame | null>(null);
  const presentationRafRef = useRef<number | null>(null);
  const paintPacer = useRef(new ViewerFramePacer());
  const snapshotFrameRef = useRef<SnapshotSource | null>(null);
  const generationRef = useRef(0);
  const packetOrderRef = useRef(0);
  const paintedOrderRef = useRef(0);
  const latestBaseOrderRef = useRef(0);
  const latestVideoOrderRef = useRef(0);
  const imageQueueRef = useRef<{ active: number; next: (() => void) | null }>({ active: 0, next: null });
  const incomingEpochRef = useRef<number | null>(null);
  const canvasEpochRef = useRef<number | null>(null);
  const refreshSampleRef = useRef(new ViewerRefresh());

  const playbackRef = useRef({ onStreamFrame, onFramePresented, onDecoderUnavailable });
  playbackRef.current = { onStreamFrame, onFramePresented, onDecoderUnavailable };
  const onStatsRef = useRef(onStats);
  onStatsRef.current = onStats;
  const onRequestIdrRef = useRef(onRequestIdr);
  onRequestIdrRef.current = onRequestIdr;
  const onFrameSizeRef = useRef(onFrameSize);
  onFrameSizeRef.current = onFrameSize;

  const decoderRef = useRef<VideoDecoder | null>(null);
  const decoderCodecRef = useRef<string | null>(null);
  const decoderProfileRef = useRef<string | undefined>(undefined);
  const decoderWaitKeyRef = useRef(true);
  const lastFrameSeqRef = useRef<number | null>(null);
  const lastIdrRequestRef = useRef(-Infinity);
  const decoderInitRef = useRef<{ key: string; promise: Promise<VideoDecoder | null> } | null>(null);
  const mountedRef = useRef(true);
  const trackRafRef = useRef<number | null>(null);
  const trackRvfcRef = useRef<number | null>(null);
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);
  const frameTimesRef = useRef<number[]>([]);
  const decodeSamplesRef = useRef(
    new Map<number, { startedAt: number; frameSeq: number; order: number; epoch: number }>(),
  );
  const decodeOutputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preferSoftwareH264Ref = useRef(false);
  const decoderModeRef = useRef<"hardware" | "software" | "webrtc" | "image">("hardware");
  const flushingDecoderRef = useRef<VideoDecoder | null>(null);
  const lastDecodeTimestampRef = useRef(-1);
  const droppedRef = useRef(0);
  const hostDroppedRef = useRef(0);
  const lastTelemetryEmitRef = useRef(-Infinity);
  const telemetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const telemetryRef = useRef<ComputerStreamTelemetry>({
    fps: 0,
    decodeMs: 0,
    rttMs: null,
    codec: "auto",
    droppedFrames: 0,
    clientDroppedFrames: 0,
    bitrateBps: 0,
    idlePaused: false,
    width: 0,
    height: 0,
  });

  // Throttle telemetry callbacks to 4Hz (250ms) with leading + trailing emission.
  const emitTelemetry = useCallback((patch: Partial<ComputerStreamTelemetry>) => {
    Object.assign(telemetryRef.current, patch, {
      bufferFrames: workerVisibleRef.current
        ? workerQueueRef.current
        : (decoderRef.current?.decodeQueueSize ?? 0) + (pendingVideoRef.current ? 1 : 0),
    });
    const now = performance.now();
    const elapsed = now - lastTelemetryEmitRef.current;
    if (elapsed >= 250) {
      if (telemetryTimerRef.current !== null) {
        clearTimeout(telemetryTimerRef.current);
        telemetryTimerRef.current = null;
      }
      lastTelemetryEmitRef.current = now;
      onStatsRef.current?.({ ...telemetryRef.current });
      return;
    }
    if (telemetryTimerRef.current === null) {
      telemetryTimerRef.current = setTimeout(() => {
        telemetryTimerRef.current = null;
        if (!mountedRef.current) return;
        lastTelemetryEmitRef.current = performance.now();
        onStatsRef.current?.({ ...telemetryRef.current });
      }, 250 - elapsed);
    }
  }, []);

  const updateFrameSize = useCallback((width: number, height: number) => {
    if (frameSizeRef.current.width === width && frameSizeRef.current.height === height) return;
    const size = { width, height };
    frameSizeRef.current = size;
    setFrameSize(size);
    onFrameSizeRef.current?.(width, height);
  }, []);

  const ensureCanvasSize = useCallback(
    (w: number, h: number, width = w, height = h) => {
      const canvas = canvasRef.current;
      if (!canvas || w <= 0 || h <= 0) return null;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      updateFrameSize(w, h);
      return canvas;
    },
    [updateFrameSize],
  );

  const recordRenderedFrame = useCallback(
    (codecLabel: string, decodeMs: number, width: number, height: number, presentWaitMs?: number) => {
      if (codecLabel !== "preview") playbackRef.current.onStreamFrame?.();
      const now = performance.now();
      const times = frameTimesRef.current;
      times.push(now);
      while (now - (times[0] ?? now) > 1000) times.shift();
      if (!hasFrameRef.current) {
        hasFrameRef.current = true;
        setHasFrame(true);
      }
      emitTelemetry({
        fps: times.length,
        decodeMs: Number(decodeMs.toFixed(2)),
        ...(presentWaitMs !== undefined
          ? { presentWaitMs: Number(Math.max(0, Math.min(250, presentWaitMs)).toFixed(1)) }
          : {}),
        codec: codecLabel,
        decoderMode: decoderModeRef.current,
        renderMode: renderModeRef.current,
        droppedFrames: droppedRef.current + hostDroppedRef.current,
        clientDroppedFrames: droppedRef.current,
        coalescedFrames: coalescedRef.current,
        width,
        height,
      });
    },
    [emitTelemetry],
  );

  const replaceSnapshotFrame = useCallback((frame: SnapshotSource | null) => {
    const previous = snapshotFrameRef.current;
    if (previous === frame) return;
    if (previous && "close" in previous) previous.close();
    if (previous instanceof HTMLCanvasElement) previous.width = 0;
    snapshotFrameRef.current = frame;
  }, []);

  const computeSurfacePixelSize = useCallback(
    (width: number, height: number, layout: { scaleMode: ComputerScaleMode; zoom: number }) => {
      const viewport = previewViewportRef.current;
      const { scaleMode: mode, zoom: magnification } = layout;
      let scale = 1;
      if (mode !== "actual" && viewport.width > 0 && viewport.height > 0) {
        const density = (window.devicePixelRatio || 1) * magnification;
        const visible = computerFrameRect(viewport.width, viewport.height, width, height, mode, density);
        const requested = ((visible?.width ?? width) / width) * density;
        scale = Math.min(1, requested);
      }
      return {
        pixelWidth: Math.max(1, Math.round(width * scale)),
        pixelHeight: Math.max(1, Math.round(height * scale)),
      };
    },
    [],
  );

  const paintSurface = useCallback(
    (
      frame: SnapshotSource,
      repaint = false,
      layout: { scaleMode: ComputerScaleMode; zoom: number } = previewLayoutRef.current,
    ) => {
      const { width, height } = sourceSize(frame);
      if (width <= 0 || height <= 0) return false;
      const { pixelWidth, pixelHeight } = computeSurfacePixelSize(width, height, layout);
      const resized = canvasRef.current?.width !== pixelWidth || canvasRef.current?.height !== pixelHeight;
      if (repaint && !resized) return false;
      const canvas = ensureCanvasSize(width, height, pixelWidth, pixelHeight);
      if (!canvas) return false;
      previewContextRef.current ??= streamCanvasContext(canvas);
      const ctx = previewContextRef.current;
      if (!ctx) return false;
      if (resized) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
      }
      ctx.drawImage(frame, 0, 0, pixelWidth, pixelHeight);
      // Keep one source surface only when the canvas cannot supply a full-resolution screenshot.
      replaceSnapshotFrame(pixelWidth < width || pixelHeight < height ? frame : null);
      return true;
    },
    [computeSurfacePixelSize, ensureCanvasSize, replaceSnapshotFrame],
  );

  const cancelPendingVideo = useCallback(() => {
    if (presentationRafRef.current !== null) {
      cancelAnimationFrame(presentationRafRef.current);
      presentationRafRef.current = null;
    }
    pendingVideoRef.current?.frame.close();
    pendingVideoRef.current = null;
  }, []);

  const clearDetailOverlay = useCallback(() => {
    const detail = detailCanvasRef.current;
    if (detail && detail.width > 0 && detail.height > 0) {
      detail.getContext("2d")?.clearRect?.(0, 0, detail.width, detail.height);
    }
    if (detailVisibleRef.current) {
      detailVisibleRef.current = false;
      setDetailVisible(false);
    }
  }, []);

  const presentVideoFrame = useCallback(
    ({ frame, frameSeq, codec, decodeMs, readyAt, order, epoch }: PreviewVideoFrame) => {
      try {
        if (order <= paintedOrderRef.current || epoch !== incomingEpochRef.current) return;
        if (detailVisibleRef.current) clearDetailOverlay();
        renderModeRef.current = "main_webcodecs";
        if (paintSurface(frame)) {
          paintedOrderRef.current = order;
          canvasEpochRef.current = epoch;
          playbackRef.current.onFramePresented?.({ frameSeq, decodeMs });
          paintPacer.current.advance(readyAt, refreshSampleRef.current.interval);
          recordRenderedFrame(
            codec,
            decodeMs,
            frame.displayWidth || frame.codedWidth,
            frame.displayHeight || frame.codedHeight,
            Math.max(0, performance.now() - readyAt),
          );
        }
      } finally {
        if (snapshotFrameRef.current !== frame) frame.close();
      }
    },
    [clearDetailOverlay, paintSurface, recordRenderedFrame],
  );

  const queueVideoFrame = useCallback(
    (next: PreviewVideoFrame) => {
      if (
        next.epoch !== incomingEpochRef.current ||
        next.order <= Math.max(paintedOrderRef.current, pendingVideoRef.current?.order ?? 0)
      ) {
        next.frame.close();
        return;
      }
      // Draw near the next presentation deadline and keep only the newest
      // pending frame when the decoder emits a burst.
      if (pendingVideoRef.current) coalescedRef.current++;
      if (
        presentationRafRef.current === null &&
        !paintPacer.current.remainingMs(next.readyAt, refreshSampleRef.current.interval)
      ) {
        presentVideoFrame(next);
        return;
      }
      pendingVideoRef.current?.frame.close();
      pendingVideoRef.current = next;
      if (presentationRafRef.current !== null) return;
      presentationRafRef.current = requestAnimationFrame(() => {
        presentationRafRef.current = null;
        const pending = pendingVideoRef.current;
        pendingVideoRef.current = null;
        if (pending) presentVideoFrame(pending);
      });
    },
    [presentVideoFrame],
  );

  const closeDecoder = useCallback(() => {
    cancelPendingVideo();
    if (decodeOutputTimerRef.current !== null) clearTimeout(decodeOutputTimerRef.current);
    decodeOutputTimerRef.current = null;
    flushingDecoderRef.current = null;
    decoderInitRef.current = null;
    decodeSamplesRef.current.clear();
    if (decoderRef.current) {
      try {
        if (decoderRef.current.state !== "closed") decoderRef.current.close();
      } catch {
        // ignore
      }
      decoderRef.current = null;
      decoderCodecRef.current = null;
      decoderProfileRef.current = undefined;
      decoderWaitKeyRef.current = true;
    }
  }, [cancelPendingVideo]);

  const paintDetailLayer = useCallback(
    (
      image: ImageBitmap | HTMLImageElement,
      width: number,
      height: number,
      meta: ComputerBinaryFrameMeta,
      generation: number,
      roi?: ComputerRoiRect,
    ): boolean => {
      // Anti-ghosting contract: reject any detail frame whose generation, epoch, or
      // frame sequence has been superseded by newer motion video!
      if (generation !== generationRef.current) return false;
      if (incomingEpochRef.current !== null && meta.geometryEpoch !== incomingEpochRef.current) return false;
      if (workerVisibleRef.current && workerPresentedRef.current !== latestVideoRef.current?.frameSeq) return false;
      const detail = detailCanvasRef.current;
      if (!detail) return false;
      const fullW = roi ? roi.fullWidth : width;
      const fullH = roi ? roi.fullHeight : height;
      if (fullW <= 0 || fullH <= 0) return false;
      if (detail.width !== fullW || detail.height !== fullH) {
        detail.width = fullW;
        detail.height = fullH;
      }
      const ctx = detail.getContext("2d");
      if (!ctx) return false;
      ctx.imageSmoothingEnabled = false;
      if (roi) {
        ctx.drawImage(image, roi.x, roi.y, width, height);
      } else {
        ctx.clearRect?.(0, 0, fullW, fullH);
        ctx.drawImage(image, 0, 0, fullW, fullH);
      }
      if (!detailVisibleRef.current) {
        detailVisibleRef.current = true;
        setDetailVisible(true);
      }
      return true;
    },
    [],
  );

  const resetPlayback = useCallback(
    (video: HTMLVideoElement | null) => {
      generationRef.current++;
      closeDecoder();
      workerBridgeRef.current?.reset();
      if (workerVisibleRef.current) {
        workerVisibleRef.current = false;
        setWorkerVisible(false);
      }
      clearDetailOverlay();
      lastFrameSeqRef.current = null;
      latestVideoRef.current = null;
      workerPresentedRef.current = null;
      workerQueueRef.current = 0;
      lastDecodeTimestampRef.current = -1;
      paintPacer.current.reset();
      lastIdrRequestRef.current = -Infinity;
      preferSoftwareH264Ref.current = false;
      incomingEpochRef.current = null;
      canvasEpochRef.current = null;
      latestBaseOrderRef.current = 0;
      imageQueueRef.current.next = null;
      imageQueueRef.current = { active: 0, next: null };
      activeTrackRef.current = null;
      if (trackRafRef.current !== null) {
        cancelAnimationFrame(trackRafRef.current);
        trackRafRef.current = null;
      }
      if (trackRvfcRef.current !== null) {
        video?.cancelVideoFrameCallback?.(trackRvfcRef.current);
        trackRvfcRef.current = null;
      }
    },
    [clearDetailOverlay, closeDecoder],
  );

  const clearFrame = useCallback(() => {
    const video = videoRef.current;
    resetPlayback(video);
    if (video) video.srcObject = null;
    videoVisibleRef.current = false;
    setVideoVisible(false);
    replaceSnapshotFrame(null);
    const canvas = canvasRef.current;
    if (canvas) canvas.width = canvas.height = 0;
    previewContextRef.current = null;
    frameTimesRef.current.length = 0;
    hasFrameRef.current = false;
    setHasFrame(false);
    updateFrameSize(0, 0);
    if (telemetryTimerRef.current !== null) {
      clearTimeout(telemetryTimerRef.current);
      telemetryTimerRef.current = null;
    }
  }, [replaceSnapshotFrame, resetPlayback, updateFrameSize]);

  const waitForKeyframe = useCallback(() => {
    decoderWaitKeyRef.current = true;
    const now = performance.now();
    if (now - lastIdrRequestRef.current >= KEYFRAME_RETRY_INTERVAL_MS) {
      lastIdrRequestRef.current = now;
      onRequestIdrRef.current?.("loss");
    }
  }, []);

  const watchH264Output = useCallback(
    function watchOutput(decoder: VideoDecoder) {
      if (
        preferSoftwareH264Ref.current ||
        flushingDecoderRef.current === decoder ||
        decodeOutputTimerRef.current !== null
      )
        return;
      const first = decodeSamplesRef.current.values().next().value?.startedAt;
      if (first === undefined) return;
      decodeOutputTimerRef.current = setTimeout(
        () => {
          decodeOutputTimerRef.current = null;
          if (decoderRef.current !== decoder || decoder.state !== "configured") return;
          const oldest = decodeSamplesRef.current.values().next().value?.startedAt;
          if (oldest === undefined) return;
          if (performance.now() - oldest < H264_OUTPUT_TIMEOUT_MS) {
            watchOutput(decoder);
            return;
          }
          const fallBack = () => {
            preferSoftwareH264Ref.current = true;
            droppedRef.current += decodeSamplesRef.current.size;
            closeDecoder();
            waitForKeyframe();
          };
          if (typeof decoder.flush === "function") {
            flushingDecoderRef.current = decoder;
            // WebCodecs requires a fresh key chunk after flush. Wait for
            // completion before admitting new packets so they cannot race it.
            const pendingBeforeFlush = decodeSamplesRef.current.size;
            decodeOutputTimerRef.current = setTimeout(fallBack, H264_OUTPUT_TIMEOUT_MS * 2);
            void decoder
              .flush()
              .then(() => {
                if (decoderRef.current !== decoder || decoder.state !== "configured") return;
                if (decodeOutputTimerRef.current !== null) clearTimeout(decodeOutputTimerRef.current);
                decodeOutputTimerRef.current = null;
                flushingDecoderRef.current = null;
                if (decodeSamplesRef.current.size === pendingBeforeFlush) {
                  fallBack();
                  return;
                }
                decodeSamplesRef.current.clear();
                waitForKeyframe();
              })
              .catch(() => {
                if (decoderRef.current === decoder) fallBack();
              });
            return;
          }
          fallBack();
        },
        Math.max(1, H264_OUTPUT_TIMEOUT_MS - (performance.now() - first)),
      );
    },
    [closeDecoder, waitForKeyframe],
  );

  useEffect(() => {
    mountedRef.current = true;
    const video = videoRef.current;
    const stage = stageRef.current;
    let pendingAfterShellResize = false;
    let resizeRaf: number | null = null;
    const applyImperativeFrameRect = (width: number, height: number) => {
      const fs = frameSizeRef.current;
      if (fs.width <= 0 || fs.height <= 0 || width <= 0 || height <= 0) return;
      const z = cssZoomRef.current || 1;
      const pixelsPerLayoutUnit = (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1) * z;
      const rect = computerFrameRect(
        width / z,
        height / z,
        fs.width,
        fs.height,
        previewLayoutRef.current.scaleMode,
        pixelsPerLayoutUnit,
      );
      if (!rect) return;
      for (const node of [canvasRef.current, workerCanvasRef.current, detailCanvasRef.current, videoRef.current]) {
        if (!node) continue;
        node.style.left = `${rect.left}px`;
        node.style.top = `${rect.top}px`;
        node.style.width = `${rect.width}px`;
        node.style.height = `${rect.height}px`;
      }
    };
    const measure = () => {
      if (!stage) return;
      if (isShellResizing()) {
        pendingAfterShellResize = true;
        if (typeof requestAnimationFrame === "function" && resizeRaf === null) {
          resizeRaf = requestAnimationFrame(() => {
            resizeRaf = null;
            if (!mountedRef.current || !stage) return;
            const { width, height } = stage.getBoundingClientRect();
            previewViewportRef.current = { width, height };
            applyImperativeFrameRect(width, height);
          });
        }
        return;
      }
      pendingAfterShellResize = false;
      const { width, height } = stage.getBoundingClientRect();
      previewViewportRef.current = { width, height };
      setViewportSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height },
      );
      const retained = snapshotFrameRef.current;
      if (retained) paintSurface(retained, true);
    };
    measure();
    const observer = stage && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (observer && stage) observer.observe(stage);
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingAfterShellResize) {
        pendingAfterShellResize = false;
        if (resizeRaf !== null) {
          cancelAnimationFrame(resizeRaf);
          resizeRaf = null;
        }
        measure();
      }
    });
    window.addEventListener("resize", measure);
    return () => {
      mountedRef.current = false;
      if (resizeRaf !== null) {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = null;
      }
      observer?.disconnect();
      stopShellResize();
      window.removeEventListener("resize", measure);
      replaceSnapshotFrame(null);
      refreshSampleRef.current.cancel();
      if (telemetryTimerRef.current !== null) {
        clearTimeout(telemetryTimerRef.current);
        telemetryTimerRef.current = null;
      }
      resetPlayback(video);
      if (video) video.srcObject = null;
      workerBridgeRef.current?.dispose();
      workerBridgeRef.current = null;
    };
  }, [paintSurface, replaceSnapshotFrame, resetPlayback]);

  useEffect(() => {
    const retained = snapshotFrameRef.current;
    if (retained) paintSurface(retained, true, { scaleMode, zoom });
  }, [paintSurface, scaleMode, zoom]);

  const drawImage = useCallback(
    async (
      source: Blob | string,
      codec: string,
      stream?: { order: number; meta: ComputerBinaryFrameMeta; roi?: ComputerRoiRect },
      signal?: AbortSignal,
    ) => {
      const t0 = performance.now();
      const generation = generationRef.current;
      const order = stream?.order ?? packetOrderRef.current;
      const paintedAtStart = paintedOrderRef.current;
      const refresh =
        stream &&
        (stream.roi ||
          (stream.meta.flags & COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH) !== 0 ||
          (("extFlags" in stream.meta && typeof stream.meta.extFlags === "number" ? stream.meta.extFlags : 0) &
            COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL) !==
            0);
      const isClearDetailOverlay = Boolean(refresh && (videoVisibleRef.current || workerVisibleRef.current));
      const current = () =>
        mountedRef.current &&
        !signal?.aborted &&
        generation === generationRef.current &&
        (!videoVisibleRef.current || isClearDetailOverlay) &&
        (stream
          ? order > paintedOrderRef.current &&
            order > latestVideoOrderRef.current &&
            (!refresh ||
              videoVisibleRef.current ||
              workerVisibleRef.current ||
              (latestBaseOrderRef.current > 0 && order >= latestBaseOrderRef.current)) &&
            stream.meta.geometryEpoch === incomingEpochRef.current
          : order === packetOrderRef.current && paintedAtStart === paintedOrderRef.current && !pendingVideoRef.current);
      const paint = (image: ImageBitmap | HTMLImageElement, width: number, height: number) => {
        if (!current()) return false;
        if (stream && (width !== stream.meta.width || height !== stream.meta.height)) return false;
        // 3-layer anti-ghosting compositor: when Layer 0 is WebRTC <video> or Worker OffscreenCanvas,
        // paint original-pixel sharp detail frames directly onto Layer 1 (comp-detail-canvas).
        if (stream && isClearDetailOverlay) {
          const paintedDetail = paintDetailLayer(image, width, height, stream.meta, generation, stream.roi);
          if (paintedDetail) {
            paintedOrderRef.current = order;
            const decodeMs = performance.now() - t0;
            playbackRef.current.onFramePresented?.({ frameSeq: stream.meta.frameSeq, decodeMs });
            recordRenderedFrame(
              codec,
              decodeMs,
              stream.roi ? stream.roi.fullWidth : width,
              stream.roi ? stream.roi.fullHeight : height,
            );
          }
          return paintedDetail;
        }
        if (stream?.roi) {
          const { x, y, fullWidth, fullHeight } = stream.roi;
          const pending = pendingVideoRef.current;
          if (pending && pending.order < order) {
            pendingVideoRef.current = null;
            cancelPendingVideo();
            presentVideoFrame(pending);
          }
          const canvas = canvasRef.current;
          const frame = frameSizeRef.current;
          if (
            !canvas ||
            !current() ||
            !latestBaseOrderRef.current ||
            paintedOrderRef.current < latestBaseOrderRef.current ||
            canvasEpochRef.current !== stream.meta.geometryEpoch ||
            frame.width !== fullWidth ||
            frame.height !== fullHeight
          )
            return false;
          const ctx = streamCanvasContext(canvas);
          if (!ctx) return false;
          const left = Math.round((x * canvas.width) / fullWidth);
          const top = Math.round((y * canvas.height) / fullHeight);
          const right = Math.round(((x + width) * canvas.width) / fullWidth);
          const bottom = Math.round(((y + height) * canvas.height) / fullHeight);
          if (right <= left || bottom <= top) return false;
          // Keep the display surface at viewport density. Materialize a single
          // full-size composite lazily for zoom and snapshots, reusing it for further patches.
          const retained = snapshotFrameRef.current;
          if (retained) {
            const composite = retained instanceof HTMLCanvasElement ? retained : document.createElement("canvas");
            if (composite !== retained) {
              composite.width = fullWidth;
              composite.height = fullHeight;
            }
            const full = streamCanvasContext(composite);
            if (!full) return false;
            if (composite !== retained) full.drawImage(retained, 0, 0, fullWidth, fullHeight);
            full.drawImage(image, x, y, width, height);
            replaceSnapshotFrame(composite);
          }
          ctx.drawImage(image, left, top, right - left, bottom - top);
          paintedOrderRef.current = order;
          const decodeMs = performance.now() - t0;
          playbackRef.current.onFramePresented?.({ frameSeq: stream.meta.frameSeq, decodeMs });
          recordRenderedFrame(codec, decodeMs, frame.width, frame.height);
          return true;
        }
        if (!paintSurface(image)) return false;
        if (!signal) cancelPendingVideo();
        canvasEpochRef.current = stream?.meta.geometryEpoch ?? null;
        if (stream) paintedOrderRef.current = order;
        if (!signal) {
          decoderModeRef.current = decoderRef.current ? decoderModeRef.current : "image";
          renderModeRef.current = "image";
        }
        const decodeMs = performance.now() - t0;
        if (stream) playbackRef.current.onFramePresented?.({ frameSeq: stream.meta.frameSeq, decodeMs });
        recordRenderedFrame(codec, decodeMs, width, height);
        return true;
      };
      if (typeof source !== "string" && typeof createImageBitmap === "function") {
        try {
          const bitmap = await createImageBitmap(source);
          try {
            return paint(bitmap, bitmap.width, bitmap.height);
          } finally {
            if (snapshotFrameRef.current !== bitmap) bitmap.close?.();
          }
        } catch {
          // Older WebViews may only support decoding this format in an image element.
        }
      }
      if (!current()) return false;
      const url = typeof source === "string" ? source : URL.createObjectURL(source);
      try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("Image decode error"));
          img.src = url;
        });
        return paint(img, img.naturalWidth, img.naturalHeight);
      } catch {
        return false;
      } finally {
        if (typeof source !== "string") URL.revokeObjectURL(url);
      }
    },
    [cancelPendingVideo, paintDetailLayer, paintSurface, presentVideoFrame, recordRenderedFrame, replaceSnapshotFrame],
  );

  const ensureWebCodecsDecoder = useCallback(
    (codec: ComputerFrameCodec, width: number, height: number, codecString?: string): Promise<VideoDecoder | null> => {
      const targetKey = `${codec}:${width}x${height}`;
      if (decoderInitRef.current?.key === targetKey) {
        return decoderInitRef.current.promise;
      }

      closeDecoder();
      const initEntry: { key: string; promise: Promise<VideoDecoder | null> } = {
        key: targetKey,
        promise: Promise.resolve(null),
      };
      decoderInitRef.current = initEntry;
      initEntry.promise = (async () => {
        const candidates = webCodecsCandidates(codec, codecString);
        const acceleration: HardwareAcceleration[] =
          codec === "h264_annexb" && preferSoftwareH264Ref.current
            ? ["prefer-software", "no-preference"]
            : ["prefer-hardware", "no-preference"];
        let configuration: VideoDecoderConfig | undefined;
        selectConfiguration: for (const hardwareAcceleration of acceleration) {
          for (const candidate of candidates) {
            const config: VideoDecoderConfig = {
              codec: candidate,
              codedWidth: width,
              codedHeight: height,
              hardwareAcceleration,
              optimizeForLatency: true,
            };
            try {
              if ((await VideoDecoder.isConfigSupported(config)).supported) {
                configuration = config;
                break selectConfiguration;
              }
            } catch {
              // Try the next candidate supported by this browser.
            }
          }
        }
        if (!mountedRef.current || decoderInitRef.current !== initEntry) return null;
        if (!configuration) {
          playbackRef.current.onDecoderUnavailable?.();
          return null;
        }
        decoderModeRef.current = configuration.hardwareAcceleration === "prefer-software" ? "software" : "hardware";
        const chosenCodec = configuration.codec;

        const decoder = new VideoDecoder({
          output: (videoFrame) => {
            if (!mountedRef.current || decoderRef.current !== decoder) {
              videoFrame.close();
              return;
            }
            const sample = decodeSamplesRef.current.get(videoFrame.timestamp);
            decodeSamplesRef.current.delete(videoFrame.timestamp);
            if (
              decodeSamplesRef.current.size === 0 &&
              flushingDecoderRef.current !== decoder &&
              decodeOutputTimerRef.current !== null
            ) {
              clearTimeout(decodeOutputTimerRef.current);
              decodeOutputTimerRef.current = null;
            }
            if (!sample) {
              videoFrame.close();
              return;
            }
            const readyAt = performance.now();
            queueVideoFrame({
              frame: videoFrame,
              frameSeq: sample.frameSeq,
              codec: chosenCodec,
              decodeMs: Math.max(0.1, readyAt - sample.startedAt),
              readyAt,
              order: sample.order,
              epoch: sample.epoch,
            });
          },
          error: () => {
            if (decoderRef.current !== decoder) return;
            droppedRef.current += 1;
            closeDecoder();
            waitForKeyframe();
          },
        });
        decoder.configure(configuration);
        decoderRef.current = decoder;
        decoderCodecRef.current = targetKey;
        decoderProfileRef.current = codecString;
        decoderWaitKeyRef.current = true;
        return decoder;
      })().finally(() => {
        if (decoderInitRef.current === initEntry) {
          decoderInitRef.current = null;
        }
      });
      return initEntry.promise;
    },
    [closeDecoder, queueVideoFrame, waitForKeyframe],
  );

  useImperativeHandle(
    ref,
    () => ({
      clearFrame,
      showPreview: (dataUrl, signal) => drawImage(dataUrl, "preview", undefined, signal),
      pushFrame(meta, payload, transferable = false) {
        if (!mountedRef.current) return;
        const isRoi = (meta.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH) !== 0;
        const isClearDetail =
          isRoi ||
          (meta.flags & COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH) !== 0 ||
          (("extFlags" in meta && typeof meta.extFlags === "number" ? meta.extFlags : 0) &
            COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL) !==
            0;
        // When WebRTC <video> owns Layer 0, still admit sharp clear-detail frames for Layer 1!
        if (activeTrackRef.current && !isClearDetail) return;
        const previousEpoch = incomingEpochRef.current;
        if (previousEpoch !== null && meta.geometryEpoch < previousEpoch) return;
        const previousSeq = lastFrameSeqRef.current;
        if (previousSeq !== null) {
          const advance = (meta.frameSeq - previousSeq) >>> 0;
          if (advance === 0 || advance >= 0x80000000) return;
          if (advance !== 1) {
            decoderWaitKeyRef.current = true;
            latestBaseOrderRef.current = 0;
          }
        }
        const order = ++packetOrderRef.current;
        lastFrameSeqRef.current = meta.frameSeq;
        if (previousEpoch !== meta.geometryEpoch) {
          incomingEpochRef.current = meta.geometryEpoch;
          latestBaseOrderRef.current = 0;
          latestVideoRef.current = null;
          workerPresentedRef.current = null;
          clearDetailOverlay();
        }
        const videoBase = latestVideoRef.current;
        if (isClearDetail && videoBase && meta.version === 2) {
          if ("baseFrameSeq" in meta && meta.baseFrameSeq !== videoBase.frameSeq) return;
          if ("generation" in meta && "generation" in videoBase && meta.generation !== videoBase.generation) return;
        }
        if (isRoi && !latestBaseOrderRef.current && !activeTrackRef.current && !workerVisibleRef.current) return;
        if (!isRoi) latestBaseOrderRef.current = order;
        const isImageCodec = meta.codec === "webp_lossless" || meta.codec === "png_lossless" || meta.codec === "jpeg";
        if (isImageCodec) {
          const roi = isRoi ? decodeComputerRoiHeader(payload) : null;
          if (isRoi && (!roi || roi.x + meta.width > roi.fullWidth || roi.y + meta.height > roi.fullHeight)) return;
          const image = roi ? payload.subarray(COMPUTER_ROI_HEADER_BYTES) : payload;
          // Native PNG streams can outrun image decoding. Bound concurrency and
          // replace queued work while still presenting completed motion frames.
          const queue = imageQueueRef.current;
          const decode = () => {
            queue.active++;
            const blob = new Blob([new Uint8Array(image)], { type: codecToMime(meta.codec) });
            void drawImage(blob, meta.codec, { order, meta, ...(roi ? { roi } : {}) }).finally(() => {
              queue.active--;
              const next = queue.next;
              queue.next = null;
              next?.();
            });
          };
          if (queue.active < 2) decode();
          else if (!roi || !queue.next) queue.next = decode;
          return;
        }
        if (isRoi) return;
        latestVideoOrderRef.current = order;
        latestVideoRef.current = meta;
        if (detailVisibleRef.current) clearDetailOverlay();
        imageQueueRef.current.next = null;

        // Off-main-thread Dedicated Worker + OffscreenCanvas path (gracefully bypassed when unavailable).
        if (!workerFailedRef.current && workerCanvasRef.current && !workerBridgeRef.current) {
          workerBridgeRef.current = createOffscreenDecodeBridge(workerCanvasRef.current, {
            onPresented: (ev) => {
              if (!mountedRef.current || activeTrackRef.current || ev.geometryEpoch !== incomingEpochRef.current)
                return;
              workerPresentedRef.current = ev.frameSeq;
              workerQueueRef.current = ev.queueSize;
              coalescedRef.current += ev.coalesced;
              decoderModeRef.current = ev.decoderMode;
              renderModeRef.current = "worker_offscreen";
              updateFrameSize(ev.width, ev.height);
              if (!workerVisibleRef.current) {
                workerVisibleRef.current = true;
                setWorkerVisible(true);
              }
              playbackRef.current.onFramePresented?.({ frameSeq: ev.frameSeq, decodeMs: ev.decodeMs });
              recordRenderedFrame(ev.codec, ev.decodeMs, ev.width, ev.height, ev.presentWaitMs);
            },
            onRequestIdr: (reason) => onRequestIdrRef.current?.(reason),
            onUnavailable: () => {
              workerFailedRef.current = true;
              workerQueueRef.current = 0;
              decoderWaitKeyRef.current = true;
              onRequestIdrRef.current?.("loss");
              workerBridgeRef.current?.dispose();
              workerBridgeRef.current = null;
              if (workerVisibleRef.current) {
                workerVisibleRef.current = false;
                setWorkerVisible(false);
              }
            },
            onDropped: (count) => {
              droppedRef.current += count;
            },
          });
          if (!workerBridgeRef.current) {
            workerFailedRef.current = true;
          }
        }
        if (workerBridgeRef.current) {
          workerBridgeRef.current.pushVideoFrame({
            codec: meta.codec,
            width: meta.width,
            height: meta.height,
            frameSeq: meta.frameSeq,
            geometryEpoch: meta.geometryEpoch,
            captureTsUs: meta.captureTsUs,
            displayIntervalMs: refreshSampleRef.current.interval,
            transferable,
            isKey: (meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME) !== 0,
            isConfigChange: decoderWaitKeyRef.current || (meta.flags & COMPUTER_FRAME_FLAG_CONFIG_CHANGE) !== 0,
            payload,
          });
          decoderWaitKeyRef.current = false;
          return;
        }

        if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
          playbackRef.current.onDecoderUnavailable?.();
          return;
        }

        const isKey = (meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME) !== 0;
        const isConfigChange = (meta.flags & COMPUTER_FRAME_FLAG_CONFIG_CHANGE) !== 0;
        const submit = (decoder: VideoDecoder | null) => {
          if (!decoder || decoderRef.current !== decoder || decoder.state !== "configured") {
            return;
          }
          if (flushingDecoderRef.current === decoder) return;
          if (isConfigChange) decoderWaitKeyRef.current = true;
          const queued = decoder.decodeQueueSize;
          if (queued >= MAX_QUEUED_DECODES) {
            // Let outstanding work drain before requesting recovery. Spending a
            // keyframe on a full decoder creates another loss and encode spike.
            droppedRef.current += 1;
            decoderWaitKeyRef.current = true;
            return;
          }
          if (decoderWaitKeyRef.current) {
            if (!isKey) {
              droppedRef.current += 1;
              if (queued <= DECODER_RECOVERY_QUEUE_SIZE) waitForKeyframe();
              return;
            }
            decoderWaitKeyRef.current = false;
          }
          // A duplicate capture timestamp must not associate a late output with a newer packet.
          const tsUs = Math.max(meta.captureTsUs || meta.frameSeq * 16_667, lastDecodeTimestampRef.current + 1);
          lastDecodeTimestampRef.current = tsUs;
          const samples = decodeSamplesRef.current;
          samples.set(tsUs, {
            startedAt: performance.now(),
            frameSeq: meta.frameSeq,
            order,
            epoch: meta.geometryEpoch,
          });
          if (samples.size > 64) {
            const oldest = samples.keys().next().value;
            if (oldest !== undefined) samples.delete(oldest);
          }
          try {
            decoder.decode(new EncodedVideoChunk({ type: isKey ? "key" : "delta", timestamp: tsUs, data: payload }));
            if (meta.codec === "h264_annexb") watchH264Output(decoder);
          } catch {
            samples.delete(tsUs);
            droppedRef.current += 1;
            waitForKeyframe();
          }
        };
        const key = `${meta.codec}:${meta.width}x${meta.height}`;
        const currentDecoder = decoderRef.current;
        const codecString = isKey ? streamCodecString(meta.codec, payload) : undefined;
        if (
          currentDecoder?.state === "configured" &&
          decoderCodecRef.current === key &&
          (codecString === undefined || decoderProfileRef.current === codecString)
        ) {
          submit(currentDecoder);
        } else if (isKey || decoderInitRef.current?.key === key) {
          const generation = generationRef.current;
          void ensureWebCodecsDecoder(meta.codec, meta.width, meta.height, codecString)
            .then(submit)
            .catch(() => {
              if (!mountedRef.current || generation !== generationRef.current) return;
              droppedRef.current += 1;
              waitForKeyframe();
            });
        } else {
          droppedRef.current += 1;
          waitForKeyframe();
        }
      },

      setMediaTrack(track, stream) {
        if (track && activeTrackRef.current === track) return;
        const video = videoRef.current;
        // The worker clears its surface on reset. Keep a single still on the
        // base layer during a pause or transport change, as for a video track.
        // Revocation and target changes clear both layers via clearFrame().
        const workerCanvas = workerCanvasRef.current;
        if (workerVisibleRef.current && workerCanvas) {
          const canvas = ensureCanvasSize(workerCanvas.width, workerCanvas.height);
          if (canvas) {
            replaceSnapshotFrame(null);
            try {
              const ctx = streamCanvasContext(canvas);
              ctx?.drawImage(workerCanvas, 0, 0);
              if (detailVisibleRef.current && detailCanvasRef.current)
                ctx?.drawImage(detailCanvasRef.current, 0, 0, canvas.width, canvas.height);
            } catch {
              // A discarded offscreen surface must not prevent stream teardown.
            }
          }
        }
        resetPlayback(video);
        if (!video) return;
        activeTrackRef.current = track;
        const generation = generationRef.current;
        const current = () => generationRef.current === generation && mountedRef.current;
        if (videoVisibleRef.current) {
          // Keep the last visible frame when the subscription is paused or the transport switches.
          const canvas = ensureCanvasSize(video.videoWidth, video.videoHeight);
          if (canvas && video.readyState >= 2) {
            try {
              streamCanvasContext(canvas)?.drawImage(video, 0, 0, canvas.width, canvas.height);
            } catch {
              // The track may already have ended.
            }
          }
          videoVisibleRef.current = false;
          setVideoVisible(false);
        }
        frameTimesRef.current.length = 0;
        if (!track) {
          video.srcObject = null;
          return;
        }
        const mediaStream = stream ?? new MediaStream([track]);
        video.srcObject = mediaStream;
        void video.play?.().catch(() => {});

        const reportVideoFrame = (decodeMs: number, presentWaitMs?: number) => {
          const { videoWidth, videoHeight } = video;
          if (video.readyState < 2 || !videoWidth || !videoHeight) return;
          latestVideoOrderRef.current = ++packetOrderRef.current;
          imageQueueRef.current.next = null;
          if (detailVisibleRef.current) clearDetailOverlay();
          renderModeRef.current = "webrtc_video";
          decoderModeRef.current = "webrtc";
          updateFrameSize(videoWidth, videoHeight);
          if (!videoVisibleRef.current) {
            replaceSnapshotFrame(null);
            videoVisibleRef.current = true;
            setVideoVisible(true);
          }
          recordRenderedFrame("webrtc", decodeMs, videoWidth, videoHeight, presentWaitMs);
        };

        // Let the browser compositor present the track directly. Observe frames for geometry and telemetry.
        if (typeof video.requestVideoFrameCallback === "function") {
          const onVideoFrame: VideoFrameRequestCallback = (nowMs, metadata) => {
            if (!current()) return;
            trackRvfcRef.current = null;
            const decodeMs = (metadata.processingDuration ?? 0) * 1000;
            const rawPresent =
              typeof metadata.expectedDisplayTime === "number" && typeof metadata.receiveTime === "number"
                ? metadata.expectedDisplayTime - metadata.receiveTime
                : typeof metadata.expectedDisplayTime === "number"
                  ? metadata.expectedDisplayTime - nowMs
                  : undefined;
            const presentWaitMs =
              rawPresent !== undefined && Number.isFinite(rawPresent)
                ? Math.max(0, Math.min(120, rawPresent))
                : undefined;
            reportVideoFrame(decodeMs, presentWaitMs);
            if (current()) trackRvfcRef.current = video.requestVideoFrameCallback(onVideoFrame);
          };
          trackRvfcRef.current = video.requestVideoFrameCallback(onVideoFrame);
          return;
        }

        // Older WebViews still play the track directly and report presentation on advances.
        let lastVideoTime = -1;
        const paintTrack = () => {
          if (!current()) return;
          trackRafRef.current = null;
          if (!video.paused && !video.ended && video.readyState >= 2 && video.currentTime !== lastVideoTime) {
            lastVideoTime = video.currentTime;
            reportVideoFrame(0);
          }
          if (current()) trackRafRef.current = requestAnimationFrame(paintTrack);
        };
        trackRafRef.current = requestAnimationFrame(paintTrack);
      },

      async captureSnapshot() {
        if (!hasFrameRef.current) return null;
        const generation = generationRef.current;
        try {
          let canvas = canvasRef.current;
          const video = videoRef.current;
          const source =
            videoVisibleRef.current && video && video.readyState >= 2
              ? video
              : workerVisibleRef.current
                ? workerCanvasRef.current
                : snapshotFrameRef.current;
          if (source instanceof HTMLCanvasElement) {
            canvas = source;
          } else if (source) {
            canvas = document.createElement("canvas");
            const size = sourceSize(source);
            canvas.width = size.width;
            canvas.height = size.height;
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.drawImage(source, 0, 0);
          }
          if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
          const { width, height } = canvas;
          const dataUrl = await exportCanvas(canvas, "image/png");
          return dataUrl && generation === generationRef.current ? { dataUrl, width, height } : null;
        } catch {
          return null;
        }
      },

      async captureThumbnail(maxWidth = 480) {
        if (!hasFrameRef.current) return null;
        const generation = generationRef.current;
        try {
          const video = videoRef.current;
          const source =
            videoVisibleRef.current && video && video.readyState >= 2
              ? video
              : workerVisibleRef.current
                ? workerCanvasRef.current
                : (canvasRef.current ?? snapshotFrameRef.current);
          if (!source) return null;
          const { width: srcW, height: srcH } = sourceSize(source);
          if (!srcW || !srcH) return null;
          const scale = Math.min(1, maxWidth / srcW);
          const outW = Math.max(1, Math.round(srcW * scale));
          const outH = Math.max(1, Math.round(srcH * scale));
          const off = document.createElement("canvas");
          off.width = outW;
          off.height = outH;
          const ctx = off.getContext("2d", { alpha: false });
          if (!ctx) return null;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "medium";
          ctx.drawImage(source, 0, 0, outW, outH);
          const dataUrl = await exportCanvas(off, "image/jpeg", 0.72);
          return generation === generationRef.current ? dataUrl : null;
        } catch {
          return null;
        }
      },

      mergeTelemetry(partial) {
        const lastFrame = frameTimesRef.current.at(-1) ?? -Infinity;
        if (partial.droppedFrames !== undefined) {
          hostDroppedRef.current = Math.max(0, partial.droppedFrames);
        }
        emitTelemetry({
          ...partial,
          ...(partial.droppedFrames !== undefined
            ? {
                droppedFrames: droppedRef.current + hostDroppedRef.current,
                clientDroppedFrames: droppedRef.current,
              }
            : {}),
          ...(performance.now() - lastFrame >= 1000 ? { fps: 0 } : {}),
        });
      },

      getPlaybackFpsLimit() {
        return refreshSampleRef.current.sample();
      },
    }),
    [
      clearDetailOverlay,
      clearFrame,
      drawImage,
      emitTelemetry,
      ensureCanvasSize,
      ensureWebCodecsDecoder,
      recordRenderedFrame,
      replaceSnapshotFrame,
      resetPlayback,
      updateFrameSize,
      waitForKeyframe,
      watchH264Output,
    ],
  );

  const pixelsPerLayoutUnit = (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1) * cssZoom;
  const frameRect = computerFrameRect(
    viewportSize.width / cssZoom,
    viewportSize.height / cssZoom,
    frameSize.width,
    frameSize.height,
    scaleMode,
    pixelsPerLayoutUnit,
  );

  const transformStyle =
    !sharedViewport && (zoom !== 1 || panX !== 0 || panY !== 0)
      ? { transform: `translate3d(${panX * 100}%, ${panY * 100}%, 0) scale(${zoom})` }
      : undefined;

  return (
    <div
      ref={stageRef}
      className={`comp-canvas-stage${className ? ` ${className}` : ""}`}
      data-scale-mode={scaleMode}
      data-has-frame={hasFrame ? "true" : "false"}
      data-video-active={videoVisible ? "true" : "false"}
      data-worker-active={workerVisible ? "true" : "false"}
      data-detail-active={detailVisible ? "true" : "false"}
    >
      <div className="comp-viewport-transform" style={transformStyle}>
        {/* Layer 0: Hardware video (main canvas / OffscreenCanvas Worker / WebRTC video) */}
        <canvas
          ref={canvasRef}
          className="comp-canvas"
          style={frameRect ? { ...frameRect, right: "auto", bottom: "auto", objectFit: "fill" } : undefined}
        />
        <canvas
          ref={workerCanvasRef}
          className="comp-canvas comp-worker-canvas"
          style={frameRect ? { ...frameRect, right: "auto", bottom: "auto", objectFit: "fill" } : undefined}
        />
        <video
          ref={videoRef}
          className="comp-canvas comp-video"
          style={frameRect ? { ...frameRect, right: "auto", bottom: "auto", objectFit: "fill" } : undefined}
          autoPlay
          playsInline
          muted
        />
        {/* Layer 1: Anti-ghosting original-pixel sharp detail overlay */}
        <canvas
          ref={detailCanvasRef}
          className="comp-canvas comp-detail-canvas"
          style={frameRect ? { ...frameRect, right: "auto", bottom: "auto", objectFit: "fill" } : undefined}
        />
      </div>
      {showWaiting && !hasFrame ? (
        <div className="comp-waiting" role="status">
          <span className="spin" aria-hidden="true" />
          <span>{t("computer.waitingFrame")}</span>
        </div>
      ) : null}
    </div>
  );
});
