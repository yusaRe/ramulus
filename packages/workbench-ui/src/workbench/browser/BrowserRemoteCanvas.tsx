// Live Interactive Remote Browser Canvas for Web/H5, Tablet, and Phone clients.
// Streams CDP frames over an authenticated WebSocket or a binary Relay response
// and forwards pointer/touch clicks, drags, scrolls, keyboard, IME, and Voice input directly to the Host Browser.
import {
  type BrowserStreamCallbacks,
  type BrowserStreamConnection,
  type BrowserStreamFrame,
  HostRequestError,
} from "@ramulus/client";
import type { BrowserRawInputAction, BrowserSession, BrowserStreamMode } from "@ramulus/core";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useVoiceDictation } from "../use-voice-dictation.ts";
import { VoiceDictationBar, VoiceDictationButton } from "../VoiceDictationBar.tsx";

import { BrowserAgentCursor } from "./BrowserAgentCursor.tsx";
import { remoteInputQueue } from "./remote-input.ts";

function base64ToBlob(dataBase64: string, mime: string): Blob {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

let cachedBrowserH264Codec: Promise<string | null> | null = null;

/** Probe hardware-preferred WebCodecs H.264 decoder availability for dynamic browser video streams. */
function probeBrowserH264Codec(): Promise<string | null> {
  if (cachedBrowserH264Codec) return cachedBrowserH264Codec;
  cachedBrowserH264Codec = (async () => {
    if (
      typeof VideoDecoder === "undefined" ||
      typeof EncodedVideoChunk === "undefined" ||
      typeof VideoDecoder.isConfigSupported !== "function"
    ) {
      return null;
    }
    const candidates = ["avc1.64002a", "avc1.4D4028", "avc1.42E01F"];
    for (const codec of candidates) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        });
        if (res.supported) return codec;
      } catch {
        // try next H.264 profile
      }
    }
    return null;
  })();
  return cachedBrowserH264Codec;
}

const AUTO_RECONNECT_DELAYS_MS = [800, 1600, 3200] as const;
const H264_FIRST_OUTPUT_MS = 2_000;

import { ViewerFramePacer } from "@ramulus/core/viewer-timing";
import { ViewerRefresh } from "../../viewer-refresh.ts";

type PaintedMode = BrowserStreamMode | "webrtc";

export interface BrowserRemoteCanvasProps {
  session: BrowserSession;
  hidden?: boolean;
  onWakeSession?: () => void;
  onOpenExternal?: () => void;
}

export const BrowserRemoteCanvas = memo(function BrowserRemoteCanvas({
  session,
  hidden = false,
  onWakeSession,
  onOpenExternal,
}: BrowserRemoteCanvasProps) {
  const api = useShell();
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<ReturnType<typeof remoteInputQueue> | null>(null);
  const inputFactoryRef = useRef<(() => ReturnType<typeof remoteInputQueue>) | null>(null);
  const reportError = useRef((reason: unknown) => api.overlays.toast(formatUserError(reason, t), { kind: "err" }));
  reportError.current = (reason) => api.overlays.toast(formatUserError(reason, t), { kind: "err" });
  const cachedRectRef = useRef<DOMRect | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number; button: "left" | "right" | "middle"; moved: boolean } | null>(
    null,
  );
  const touchStateRef = useRef<{
    mode: "none" | "single" | "scroll" | "pinch";
    lastX: number;
    lastY: number;
    startDist: number;
    startZoom: number;
    didTransform: boolean;
  }>({ mode: "none", lastX: 0, lastY: 0, startDist: 0, startZoom: 1, didTransform: false });

  // Keep at most one undecoded JPEG and one decoded surface awaiting the compositor.
  const refresh = useRef(new ViewerRefresh());
  const paintPacer = useRef(new ViewerFramePacer());
  const pendingFrameRef = useRef<BrowserStreamFrame | null>(null);
  const readyPaintRef = useRef<{
    source: CanvasImageSource | null;
    readyAt?: number;
    mode: PaintedMode;
    srcW: number;
    srcH: number;
    cssViewportW?: number | undefined;
    cssViewportH?: number | undefined;
    gen: number;
    onPainted?: (() => void) | undefined;
  } | null>(null);
  const decodingRef = useRef(false);
  const decodeGenRef = useRef(0);
  const paintRafRef = useRef<number | null>(null);
  const imageUrlRef = useRef<string | null>(null);
  const h264DecoderRef = useRef<VideoDecoder | null>(null);
  const firstOutputTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const h264CodecRef = useRef<string | null>(null);
  const h264WaitKeyRef = useRef(true);
  const h264ViewportRef = useRef<{ w?: number | undefined; h?: number | undefined }>({});
  const h264TsUsRef = useRef(0);
  const connectedRef = useRef(false);
  const streamErrorRef = useRef<string | null>(null);
  const streamModeRef = useRef<PaintedMode>("still_jpeg");
  const autoReconnectAttemptsRef = useRef(0);
  const autoReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Coalesced high-frequency input queues (rAF-paced)
  const movePendingRef = useRef<{ nx: number; ny: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const wheelPendingRef = useRef<{ nx: number; ny: number; dx: number; dy: number } | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const transformRafRef = useRef<number | null>(null);

  const [hasFrame, setHasFrame] = useState(false);
  const [connected, setConnected] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamClosed, setStreamClosed] = useState(false);
  const [streamMode, setStreamMode] = useState<PaintedMode>("still_jpeg");
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [pageHidden, setPageHidden] = useState(() => globalThis.document?.hidden === true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const [imeOpen, setImeOpen] = useState(false);
  const [imeText, setImeText] = useState("");
  const imeComposingRef = useRef(false);
  const imeInputRef = useRef<HTMLInputElement>(null);

  const isHibernated = session.state === "hibernated" || session.backend === "unavailable";

  const applyCanvasTransform = useCallback((nextPan: { x: number; y: number }, nextZoom: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const stage = stageRef.current;
    if (stage) {
      stage.style.setProperty("--wbb-pan-x", `${nextPan.x}px`);
      stage.style.setProperty("--wbb-pan-y", `${nextPan.y}px`);
      stage.style.setProperty("--wbb-zoom", String(nextZoom));
    }
    canvas.style.transform =
      nextZoom === 1 && nextPan.x === 0 && nextPan.y === 0
        ? ""
        : `translate3d(${nextPan.x}px, ${nextPan.y}px, 0) scale(${nextZoom})`;
  }, []);

  const scheduleTransformPaint = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      applyCanvasTransform(panRef.current, zoomRef.current);
      return;
    }
    if (transformRafRef.current !== null) return;
    transformRafRef.current = requestAnimationFrame(() => {
      transformRafRef.current = null;
      applyCanvasTransform(panRef.current, zoomRef.current);
    });
  }, [applyCanvasTransform]);

  const paint = useCallback((ready: NonNullable<typeof readyPaintRef.current>) => {
    if (decodeGenRef.current !== ready.gen) {
      ready.onPainted?.();
      return;
    }
    const canvas = canvasRef.current;
    try {
      if (!canvas || !ready.source) return;
      const w = Math.max(1, ready.srcW);
      const h = Math.max(1, ready.srcH);
      const ratioW = ready.cssViewportW ?? w;
      const ratioH = ready.cssViewportH ?? h;
      if (canvas.width !== w || canvas.height !== h) {
        cachedRectRef.current = null;
        canvas.width = w;
        canvas.height = h;
      }
      const aspectRatio = `${ratioW} / ${ratioH}`;
      if (canvas.style.aspectRatio !== aspectRatio) {
        cachedRectRef.current = null;
        canvas.style.aspectRatio = aspectRatio;
      }
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;
      ctx.drawImage(ready.source, 0, 0, w, h);
    } finally {
      ready.onPainted?.();
    }
    if (streamModeRef.current !== ready.mode) {
      streamModeRef.current = ready.mode;
      setStreamMode(ready.mode);
    }
    if (!connectedRef.current) {
      connectedRef.current = true;
      autoReconnectAttemptsRef.current = 0;
      streamErrorRef.current = null;
      setStreamError(null);
      setStreamClosed(false);
      setConnected(true);
      setHasFrame(true);
    }
    return true;
  }, []);

  const flushReadyPaint = useCallback(() => {
    paintRafRef.current = null;
    const ready = readyPaintRef.current;
    readyPaintRef.current = null;
    if (ready && paint(ready) && ready.readyAt !== undefined) {
      paintPacer.current.advance(ready.readyAt, refresh.current.interval);
    }
  }, [paint]);

  const commitSharedDrawable = useCallback(
    (
      source: CanvasImageSource | null,
      mode: BrowserStreamMode,
      srcW: number,
      srcH: number,
      gen: number,
      cssViewportW?: number,
      cssViewportH?: number,
      onPainted?: () => void,
    ) => {
      // Drop any superseded unpresented bitmap/VideoFrame immediately so GPU VRAM never grows.
      readyPaintRef.current?.onPainted?.();
      const readyAt = performance.now();
      refresh.current.sample();
      readyPaintRef.current = { source, readyAt, mode, srcW, srcH, cssViewportW, cssViewportH, gen, onPainted };
      // After reconnect, keep input disabled until a refresh can replace the retained picture.
      if (
        (mode === "dynamic_h264" &&
          connectedRef.current &&
          paintRafRef.current === null &&
          !paintPacer.current.remainingMs(readyAt, refresh.current.interval)) ||
        typeof requestAnimationFrame !== "function"
      ) {
        flushReadyPaint();
      } else if (paintRafRef.current === null) {
        paintRafRef.current = requestAnimationFrame(flushReadyPaint);
      }
    },
    [flushReadyPaint],
  );

  const closeH264Decoder = useCallback(() => {
    if (firstOutputTimer.current !== null) clearTimeout(firstOutputTimer.current);
    firstOutputTimer.current = null;
    const dec = h264DecoderRef.current;
    h264DecoderRef.current = null;
    h264WaitKeyRef.current = true;
    if (dec) {
      try {
        if (dec.state !== "closed") dec.close();
      } catch {
        // ignore
      }
    }
  }, []);

  const feedH264Frame = useCallback(
    (frame: Extract<BrowserStreamFrame, { h264: Uint8Array<ArrayBuffer> }>, fallback: () => void) => {
      if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return fallback();
      const gen = decodeGenRef.current;
      h264ViewportRef.current = {
        w: frame.viewportWidth && frame.viewportWidth > 0 ? frame.viewportWidth : undefined,
        h: frame.viewportHeight && frame.viewportHeight > 0 ? frame.viewportHeight : undefined,
      };
      if (h264WaitKeyRef.current && !frame.isKeyframe) return;

      let dec = h264DecoderRef.current;
      if (!dec || dec.state !== "configured") {
        closeH264Decoder();
        const codec = h264CodecRef.current ?? "avc1.64002a";
        const failed = () => {
          if (decodeGenRef.current === gen && h264DecoderRef.current === dec) fallback();
        };
        try {
          dec = new VideoDecoder({
            output: (videoFrame) => {
              if (decodeGenRef.current !== gen || h264DecoderRef.current !== dec) {
                videoFrame.close();
                return;
              }
              if (firstOutputTimer.current !== null) clearTimeout(firstOutputTimer.current);
              firstOutputTimer.current = null;
              const w = videoFrame.displayWidth || videoFrame.codedWidth || frame.width;
              const h = videoFrame.displayHeight || videoFrame.codedHeight || frame.height;
              const vp = h264ViewportRef.current;
              commitSharedDrawable(videoFrame, "dynamic_h264", w, h, gen, vp.w, vp.h, () => {
                videoFrame.close();
              });
            },
            error: failed,
          });
          h264DecoderRef.current = dec;
          dec.configure({
            codec,
            hardwareAcceleration: "prefer-hardware",
            optimizeForLatency: true,
          });
          firstOutputTimer.current = setTimeout(failed, H264_FIRST_OUTPUT_MS);
        } catch {
          return fallback();
        }
      }

      if (dec.decodeQueueSize > 6 && !frame.isKeyframe) return fallback();
      h264WaitKeyRef.current = false;
      const tsUs = Math.max(h264TsUsRef.current + 1, Math.round(frame.timestamp * 1000));
      h264TsUsRef.current = tsUs;
      try {
        dec.decode(
          new EncodedVideoChunk({
            type: frame.isKeyframe ? "key" : "delta",
            timestamp: tsUs,
            data: frame.h264,
          }),
        );
      } catch {
        fallback();
      }
    },
    [closeH264Decoder, commitSharedDrawable],
  );

  const drainNextFrame = useCallback(() => {
    const next = pendingFrameRef.current;
    if (!next || (!next.jpeg && !next.dataBase64)) {
      pendingFrameRef.current = null;
      decodingRef.current = false;
      return;
    }
    decodingRef.current = true;
    pendingFrameRef.current = null;
    // Static crisp JPEG supersedes in-flight H.264 motion without clearing the canvas.
    closeH264Decoder();
    const gen = decodeGenRef.current;
    const mime = next.mime || "image/jpeg";
    const fallbackW = next.width;
    const fallbackH = next.height;
    const cssViewportW = next.viewportWidth && next.viewportWidth > 0 ? next.viewportWidth : undefined;
    const cssViewportH = next.viewportHeight && next.viewportHeight > 0 ? next.viewportHeight : undefined;

    const finish = () => {
      if (decodeGenRef.current !== gen) return;
      decodingRef.current = false;
      if (pendingFrameRef.current) drainNextFrame();
    };

    const commitDrawable = (source: CanvasImageSource | null, srcW: number, srcH: number, release?: () => void) => {
      // Keep one JPEG in flight until the canvas consumes it. A faster source can
      // replace the waiting bytes without allocating and decoding invisible bitmaps.
      commitSharedDrawable(source, "still_jpeg", srcW, srcH, gen, cssViewportW, cssViewportH, () => {
        release?.();
        finish();
      });
    };

    const decodeWithImage = () => {
      if (typeof Image === "undefined") {
        commitDrawable(null, fallbackW, fallbackH);
        return;
      }
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (decodeGenRef.current !== gen) return;
        commitDrawable(img, img.naturalWidth || fallbackW, img.naturalHeight || fallbackH);
      };
      img.onerror = finish;
      if (next.jpeg) {
        const url = URL.createObjectURL(new Blob([next.jpeg], { type: mime }));
        imageUrlRef.current = url;
        const release = () => {
          URL.revokeObjectURL(url);
          if (imageUrlRef.current === url) imageUrlRef.current = null;
        };
        img.addEventListener("load", release, { once: true });
        img.addEventListener("error", release, { once: true });
        img.src = url;
      } else {
        img.src = `data:${mime};base64,${next.dataBase64}`;
      }
    };

    if (typeof createImageBitmap === "function" && typeof Blob !== "undefined") {
      try {
        const blob = next.jpeg ? new Blob([next.jpeg], { type: mime }) : base64ToBlob(next.dataBase64, mime);
        void createImageBitmap(blob).then(
          (bitmap) => {
            if (decodeGenRef.current !== gen) {
              bitmap.close();
              return;
            }
            commitDrawable(bitmap, bitmap.width || fallbackW, bitmap.height || fallbackH, () => {
              bitmap.close();
            });
          },
          () => {
            if (decodeGenRef.current !== gen) return;
            decodeWithImage();
          },
        );
        return;
      } catch {
        // Fall through to Image decode if Blob/base64 fails
      }
    }
    decodeWithImage();
  }, [closeH264Decoder, commitSharedDrawable]);

  const clearAutoReconnect = useCallback(() => {
    if (autoReconnectTimerRef.current !== null) {
      clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
  }, []);

  const cancelJpeg = useCallback(() => {
    decodeGenRef.current++;
    pendingFrameRef.current = null;
    decodingRef.current = false;
  }, []);

  // Pause in-flight decode/paint work without erasing the last painted canvas frame so hiding a tab,
  // switching windows, or transiently reconnecting never flashes a blank loading screen.
  const pauseStreamDecoding = useCallback(() => {
    refresh.current.cancel();
    paintPacer.current.reset();
    cancelJpeg();
    closeH264Decoder();
    if (paintRafRef.current !== null) {
      cancelAnimationFrame(paintRafRef.current);
      paintRafRef.current = null;
    }
    readyPaintRef.current?.onPainted?.();
    readyPaintRef.current = null;
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = null;
    cachedRectRef.current = null;
    movePendingRef.current = null;
    wheelPendingRef.current = null;
    pointerDownRef.current = null;
    if (streamModeRef.current !== "still_jpeg") {
      streamModeRef.current = "still_jpeg";
      setStreamMode("still_jpeg");
    }
  }, [cancelJpeg, closeH264Decoder]);

  const discardFrames = useCallback(() => {
    pauseStreamDecoding();
    const canvas = canvasRef.current;
    if (canvas) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    setHasFrame(false);
  }, [pauseStreamDecoding]);

  // Reset zoom when switching sessions. Never present a previous subscription's pending decode.
  const prevSessionIdRef = useRef(session.id);
  useEffect(() => {
    if (prevSessionIdRef.current === session.id) return;
    prevSessionIdRef.current = session.id;
    clearAutoReconnect();
    autoReconnectAttemptsRef.current = 0;
    discardFrames();
    connectedRef.current = false;
    streamErrorRef.current = null;
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    applyCanvasTransform(panRef.current, 1);
    setConnected(false);
    setStreamError(null);
    setStreamClosed(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [applyCanvasTransform, clearAutoReconnect, session.id, discardFrames]);

  useEffect(() => {
    if (isHibernated) {
      clearAutoReconnect();
      autoReconnectAttemptsRef.current = 0;
      discardFrames();
    }
  }, [clearAutoReconnect, discardFrames, isHibernated]);

  // Cancel any pending decode / rAF work on unmount
  useEffect(
    () => () => {
      clearAutoReconnect();
      discardFrames();
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      if (wheelRafRef.current !== null) cancelAnimationFrame(wheelRafRef.current);
      if (transformRafRef.current !== null) cancelAnimationFrame(transformRafRef.current);
    },
    [clearAutoReconnect, discardFrames],
  );

  // Connect live WebSocket / Relay HTTP stream whenever visible & active
  useEffect(() => {
    const update = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", update);
    update();
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  const triggerManualReconnect = useCallback(() => {
    clearAutoReconnect();
    autoReconnectAttemptsRef.current = 0;
    setReconnectSeq((n) => n + 1);
  }, [clearAutoReconnect]);

  useEffect(() => {
    void reconnectSeq;
    connectedRef.current = false;
    setConnected(false);
    if (hidden || pageHidden || isHibernated || !api.host.client.browser?.connectStream) {
      clearAutoReconnect();
      autoReconnectAttemptsRef.current = 0;
      return;
    }
    clearAutoReconnect();
    streamErrorRef.current = null;
    setStreamError(null);
    setStreamClosed(false);
    let disposed = false;
    const browser = api.host.client.browser;
    const suspend = () => {
      pauseStreamDecoding();
      connectedRef.current = false;
      setConnected(false);
      inputRef.current?.dispose();
      inputRef.current = null;
      if (stageRef.current) {
        stageRef.current.style.cursor = "";
        stageRef.current.removeAttribute("aria-busy");
      }
    };
    let videoFailed = false;
    const fallbackToJpeg = () => {
      if (disposed || videoFailed) return;
      videoFailed = true;
      suspend();
      queueMicrotask(() => {
        if (!disposed) conn.sendCapabilities?.({ h264: false });
      });
    };
    let conn: BrowserStreamConnection;
    const callbacks: BrowserStreamCallbacks = {
      getDisplayHz: () => refresh.current.sample(),
      onVideoTrack: ({ track, width, height, signal, presented, failed }) => {
        if (disposed || signal.aborted) return;
        const video = document.createElement("video");
        if (typeof video.requestVideoFrameCallback !== "function") return failed();
        video.muted = true;
        video.playsInline = true;
        video.srcObject = new MediaStream([track]);
        let callback: number;
        let started = false;
        const draw = () => {
          if (signal.aborted || disposed) return;
          try {
            if (!started) {
              started = true;
              cancelJpeg();
              readyPaintRef.current?.onPainted?.();
              readyPaintRef.current = null;
              closeH264Decoder();
            }
            if (
              !video.videoWidth ||
              !video.videoHeight ||
              !paint({
                source: video,
                mode: "webrtc",
                srcW: video.videoWidth,
                srcH: video.videoHeight,
                cssViewportW: width,
                cssViewportH: height,
                gen: decodeGenRef.current,
              })
            )
              return failed();
            presented(refresh.current.sample());
            callback = video.requestVideoFrameCallback(draw);
          } catch {
            failed();
          }
        };
        signal.addEventListener(
          "abort",
          () => {
            video.cancelVideoFrameCallback(callback);
            video.pause();
            video.srcObject = null;
          },
          { once: true },
        );
        callback = video.requestVideoFrameCallback(draw);
        void video.play().catch(failed);
      },
      onReconnecting: () => {
        if (!disposed) suspend();
      },
      onFrame: (next) => {
        if (disposed) return;
        clearAutoReconnect();
        if ("h264" in next && next.h264) {
          if (videoFailed) return;
          if (next.isKeyframe && decodingRef.current) {
            cancelJpeg();
          }
          feedH264Frame(next, fallbackToJpeg);
          return;
        }
        pendingFrameRef.current = next;
        if (!decodingRef.current) {
          drainNextFrame();
        }
      },
      onError: (err) => {
        if (disposed) return;
        suspend();
        streamErrorRef.current = err.message;
        setStreamError(err.message);
      },
      onClose: () => {
        if (disposed) return;
        suspend();
        const attempt = autoReconnectAttemptsRef.current;
        if (!streamErrorRef.current && attempt < AUTO_RECONNECT_DELAYS_MS.length) {
          const delay = AUTO_RECONNECT_DELAYS_MS[attempt] ?? 3200;
          autoReconnectAttemptsRef.current = attempt + 1;
          clearAutoReconnect();
          autoReconnectTimerRef.current = setTimeout(() => {
            autoReconnectTimerRef.current = null;
            setReconnectSeq((n) => n + 1);
          }, delay);
          return;
        }
        setStreamClosed(true);
      },
    };
    try {
      conn = api.host.client.browser.connectStream(session.id, callbacks);
    } catch (error) {
      // A restored session can precede its Host directory entry. Route a
      // synchronous failure through the same bounded recovery as a socket close.
      if (!(error instanceof HostRequestError && error.code === "host_resource_missing")) {
        callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      callbacks.onClose?.();
      return () => {
        disposed = true;
        clearAutoReconnect();
      };
    }
    if (conn.sendCapabilities) {
      void probeBrowserH264Codec().then((codec) => {
        if (disposed || !codec || videoFailed) return;
        h264CodecRef.current = codec;
        conn.sendCapabilities?.({ h264: true });
      });
    }
    inputFactoryRef.current = () =>
      remoteInputQueue({
        take: () => browser.takeControl(session.id),
        release: (id) => browser.releaseControl(session.id, id),
        send: (action) => conn.sendInput(action),
        waiting: (active) => {
          if (stageRef.current) {
            stageRef.current.style.cursor = active ? "progress" : "";
            stageRef.current.setAttribute("aria-busy", String(active));
          }
        },
        error: (reason) => {
          pointerDownRef.current = null;
          reportError.current(reason);
        },
      });
    return () => {
      disposed = true;
      clearAutoReconnect();
      inputFactoryRef.current = null;
      suspend();
      conn.close();
    };
  }, [
    api.host.client.browser,
    cancelJpeg,
    clearAutoReconnect,
    closeH264Decoder,
    drainNextFrame,
    feedH264Frame,
    hidden,
    isHibernated,
    pageHidden,
    paint,
    pauseStreamDecoding,
    reconnectSeq,
    session.id,
  ]);

  const sendRawInput = useCallback((action: BrowserRawInputAction) => {
    if (!connectedRef.current || document.hidden || !inputFactoryRef.current) return;
    inputRef.current ??= inputFactoryRef.current();
    inputRef.current.send(action);
  }, []);

  const flushPendingMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = movePendingRef.current;
    if (!pending) return;
    movePendingRef.current = null;
    sendRawInput({ kind: "pointer_move", nx: pending.nx, ny: pending.ny });
  }, [sendRawInput]);

  const scheduleMoveFlush = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      flushPendingMove();
      return;
    }
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const pending = movePendingRef.current;
      if (!pending) return;
      movePendingRef.current = null;
      sendRawInput({ kind: "pointer_move", nx: pending.nx, ny: pending.ny });
    });
  }, [flushPendingMove, sendRawInput]);

  const flushPendingWheel = useCallback(() => {
    wheelRafRef.current = null;
    const pending = wheelPendingRef.current;
    if (!pending) return;
    wheelPendingRef.current = null;
    const dx = Math.round(pending.dx);
    const dy = Math.round(pending.dy);
    if (dx === 0 && dy === 0) return;
    sendRawInput({
      kind: "wheel",
      nx: pending.nx,
      ny: pending.ny,
      deltaX: dx,
      deltaY: dy,
    });
  }, [sendRawInput]);

  const queueWheelDelta = useCallback(
    (nx: number, ny: number, deltaX: number, deltaY: number) => {
      const pending = wheelPendingRef.current;
      if (pending) {
        pending.nx = nx;
        pending.ny = ny;
        pending.dx += deltaX;
        pending.dy += deltaY;
      } else {
        wheelPendingRef.current = { nx, ny, dx: deltaX, dy: deltaY };
      }
      if (typeof requestAnimationFrame !== "function") {
        flushPendingWheel();
      } else if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(flushPendingWheel);
      }
    },
    [flushPendingWheel],
  );

  const voice = useVoiceDictation({
    targetKey: `browser-remote:${session.id}`,
    workspaceId: session.workspaceId ?? undefined,
    disabled: isHibernated || hidden,
    onCommitText: (committed) => {
      const clean = committed.trim();
      if (!clean) return;

      sendRawInput({ kind: "text", text: clean });
    },
  });

  // Map viewport client coords -> normalized [0..1] coordinates inside the rendered browser canvas
  const toNorm = useCallback(
    (clientX: number, clientY: number, useCached = false, clamp = false): { nx: number; ny: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas || !connectedRef.current) return null;
      const rect = (useCached ? cachedRectRef.current : null) ?? canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      // The transformed canvas may be letterboxed by object-fit: contain.
      const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      const w = canvas.width * scale;
      const h = canvas.height * scale;
      const x = clientX - rect.left - (rect.width - w) / 2;
      const y = clientY - rect.top - (rect.height - h) / 2;
      if (!clamp && (x < 0 || y < 0 || x >= w || y >= h)) return null;
      const nx = Math.max(0, Math.min(1, x / w));
      const ny = Math.max(0, Math.min(1, y / h));
      return { nx, ny };
    },
    [],
  );

  // Attach native non-passive wheel listener so preventDefault actually stops scroll bounce and
  // trackpad wheel events coalesce into a single rAF-paced frame per refresh.
  useEffect(() => {
    if (isHibernated) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      const pt = toNorm(e.clientX, e.clientY);
      if (!pt) return;
      e.preventDefault();
      queueWheelDelta(pt.nx, pt.ny, e.deltaX, e.deltaY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
    };
  }, [isHibernated, queueWheelDelta, toNorm]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return; // Handled by touch gesture handler for pinch/scroll disambiguation
      const canvas = canvasRef.current;
      cachedRectRef.current = canvas ? canvas.getBoundingClientRect() : null;
      const pt = toNorm(e.clientX, e.clientY, true);
      if (!pt) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      stageRef.current?.focus();

      const button: "left" | "right" | "middle" = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
      pointerDownRef.current = { x: pt.nx, y: pt.ny, button, moved: false };
      sendRawInput({ kind: "pointer_down", nx: pt.nx, ny: pt.ny, button, clicks: 1 });
    },
    [sendRawInput, toNorm],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch" || !pointerDownRef.current) return;
      const pt = toNorm(e.clientX, e.clientY, true, true);
      if (!pt) return;
      if (Math.hypot(pt.nx - pointerDownRef.current.x, pt.ny - pointerDownRef.current.y) > 0.004) {
        pointerDownRef.current.moved = true;
      }
      movePendingRef.current = pt;
      scheduleMoveFlush();
    },
    [scheduleMoveFlush, toNorm],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      flushPendingMove();
      const pt = toNorm(e.clientX, e.clientY, true, true);
      cachedRectRef.current = null;
      if (!pt || !down) return;
      sendRawInput({ kind: "pointer_up", nx: pt.nx, ny: pt.ny, button: down.button, clicks: 1 });
    },
    [flushPendingMove, sendRawInput, toNorm],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const pt = toNorm(e.clientX, e.clientY);
      if (!pt) return;

      sendRawInput({ kind: "click", nx: pt.nx, ny: pt.ny, button: "left", clicks: 2 });
    },
    [sendRawInput, toNorm],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const pt = toNorm(e.clientX, e.clientY);
      if (!pt) return;

      sendRawInput({ kind: "click", nx: pt.nx, ny: pt.ny, button: "right", clicks: 1 });
    },
    [sendRawInput, toNorm],
  );

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const canvas = canvasRef.current;
    cachedRectRef.current = canvas ? canvas.getBoundingClientRect() : null;
    if (e.touches.length === 2) {
      const a = e.touches[0];
      const b = e.touches[1];
      if (!a || !b) return;
      touchStateRef.current = {
        mode: "pinch",
        lastX: (a.clientX + b.clientX) / 2,
        lastY: (a.clientY + b.clientY) / 2,
        startDist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) || 1,
        startZoom: zoomRef.current,
        didTransform: false,
      };
    } else if (e.touches.length === 1) {
      const a = e.touches[0];
      if (!a) return;
      touchStateRef.current = {
        mode: "single",
        lastX: a.clientX,
        lastY: a.clientY,
        startDist: 0,
        startZoom: zoomRef.current,
        didTransform: false,
      };
    }
  }, []);

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const st = touchStateRef.current;
      if (st.mode === "pinch" && e.touches.length === 2) {
        const a = e.touches[0];
        const b = e.touches[1];
        if (!a || !b) return;
        const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
        const nextZoom = Math.max(1, Math.min(3, st.startZoom * (dist / st.startDist)));
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        const dx = midX - st.lastX;
        const dy = midY - st.lastY;
        st.lastX = midX;
        st.lastY = midY;
        st.didTransform = true;
        zoomRef.current = nextZoom;
        panRef.current = nextZoom <= 1.02 ? { x: 0, y: 0 } : { x: panRef.current.x + dx, y: panRef.current.y + dy };
        scheduleTransformPaint();
      } else if ((st.mode === "single" || st.mode === "scroll") && e.touches.length === 1) {
        const a = e.touches[0];
        if (!a) return;
        const dx = a.clientX - st.lastX;
        const dy = a.clientY - st.lastY;
        if (Math.hypot(dx, dy) > 8) {
          st.mode = "scroll";
          st.lastX = a.clientX;
          st.lastY = a.clientY;
          if (zoomRef.current > 1.05) {
            st.didTransform = true;
            panRef.current = { x: panRef.current.x + dx, y: panRef.current.y + dy };
            scheduleTransformPaint();
          } else {
            const pt = toNorm(a.clientX, a.clientY, true);
            if (pt) {
              queueWheelDelta(pt.nx, pt.ny, -dx * 1.4, -dy * 1.4);
            }
          }
        }
      }
    },
    [queueWheelDelta, scheduleTransformPaint, toNorm],
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const st = touchStateRef.current;
      if (e.type === "touchend" && !e.touches.length && st.mode === "single" && e.changedTouches.length === 1) {
        const a = e.changedTouches[0];
        if (a && Math.hypot(a.clientX - st.lastX, a.clientY - st.lastY) <= 8) {
          const pt = toNorm(a.clientX, a.clientY, true);
          if (pt) {
            sendRawInput({ kind: "click", nx: pt.nx, ny: pt.ny, button: "left", clicks: 1 });
          }
        }
      }
      if (e.type === "touchcancel" || e.touches.length === 0) {
        cachedRectRef.current = null;
        if (st.didTransform) {
          if (transformRafRef.current !== null) {
            cancelAnimationFrame(transformRafRef.current);
            transformRafRef.current = null;
          }
          applyCanvasTransform(panRef.current, zoomRef.current);
          setZoom(zoomRef.current);
          setPan({ ...panRef.current });
        }
        touchStateRef.current.mode = "none";
        touchStateRef.current.didTransform = false;
      }
    },
    [applyCanvasTransform, sendRawInput, toNorm],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      // Do not steal keystrokes when user is typing inside the floating IME pill
      if ((e.target as HTMLElement | null)?.closest(".wbb-remote-ime")) return;
      const modifiers: ("meta" | "ctrl" | "alt" | "shift")[] = [];
      if (e.metaKey) modifiers.push("meta");
      if (e.ctrlKey) modifiers.push("ctrl");
      if (e.altKey) modifiers.push("alt");
      if (e.shiftKey) modifiers.push("shift");
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();

        sendRawInput({ kind: "text", text: e.key });
        return;
      }
      e.preventDefault();

      sendRawInput({
        kind: "key_press",
        key: e.key,
        modifiers,
      });
    },
    [sendRawInput],
  );

  const commitImeText = useCallback(() => {
    const clean = imeText;
    if (!clean || !connectedRef.current || document.hidden) return;

    sendRawInput({ kind: "text", text: clean });
    setImeText("");
  }, [imeText, sendRawInput]);

  if (isHibernated) {
    return (
      <div className="wbb-remote-empty">
        <EmptyState
          surface="section"
          scene="stage"
          title={t("browser.remote.hibernatedTitle")}
          body={t("browser.remote.hibernatedBody")}
          actions={
            <div className="wbb-remote-empty-acts">
              {onWakeSession ? (
                <button type="button" className="btn sm primary" onClick={onWakeSession}>
                  <Icon name="play" cls="xs" />
                  <span>{t("browser.remote.wake")}</span>
                </button>
              ) : null}
              {onOpenExternal ? (
                <button type="button" className="btn sm" onClick={onOpenExternal}>
                  <Icon name="externalLink" cls="xs" />
                  <span>{t("browser.openSystem")}</span>
                </button>
              ) : null}
            </div>
          }
        />
      </div>
    );
  }

  const backendBadge = t(session.backend === "headless_cdp" ? "browser.backend.headless" : "browser.backend.desktop");

  return (
    <div className="wbb-remote-stage-wrap">
      {/* Compact Live Stream Status Pill Bar */}
      <div className="wbb-remote-bar" role="status">
        <span className={`wbb-remote-pill${connected ? " is-live" : ""}`}>
          <span className={`wbb-remote-dot is-${connected ? "accent" : "muted"}`} aria-hidden="true" />
          <span>{connected ? t("browser.remote.live") : t("browser.remote.connecting")}</span>
          <span className="wbb-remote-sep">·</span>
          <span>{backendBadge}</span>
          {streamMode !== "still_jpeg" ? (
            <>
              <span className="wbb-remote-sep">·</span>
              <span className="wbb-remote-codec" data-testid="browser-stream-codec">
                {streamMode === "webrtc" ? "WebRTC" : "H.264"}
              </span>
            </>
          ) : null}
        </span>
        {streamError ? <span className="wbb-remote-err ell">{streamError}</span> : <span className="grow" />}

        <div className="wbb-remote-bar-acts">
          {hasFrame && (streamError || streamClosed) ? (
            <button type="button" className="btn xs" onClick={triggerManualReconnect}>
              <Icon name="reload" cls="xs" />
              <span>{t("common.retry")}</span>
            </button>
          ) : null}
          {zoom > 1.02 ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                zoomRef.current = 1;
                panRef.current = { x: 0, y: 0 };
                applyCanvasTransform(panRef.current, 1);
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
            >
              <span className="num">{Math.round(zoom * 100)}%</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`ibtn sm${imeOpen ? " is-on" : ""}`}
            aria-pressed={imeOpen}
            aria-label={t("browser.remote.keyboard")}
            data-tip={t("browser.remote.keyboard")}
            onClick={() => {
              setImeOpen((v) => !v);
              requestAnimationFrame(() => imeInputRef.current?.focus());
            }}
          >
            <Icon name="keyboard" cls="xs" />
          </button>
          <VoiceDictationButton voice={voice} />
        </div>
      </div>

      {/* Live Interactive Viewport Surface */}
      <div
        ref={stageRef}
        className="wbb-remote-stage"
        data-gesture-lock="all"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive remote browser viewport receives keyboard events
        tabIndex={0}
        role="application"
        aria-label={session.title || session.url || t("browser.remote.live")}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onKeyDown={handleKeyDown}
      >
        <canvas
          ref={canvasRef}
          aria-label={session.title || session.url || t("browser.remote.live")}
          className="wbb-remote-frame"
          data-ready={hasFrame ? "true" : "false"}
          data-stream-mode={streamMode}
          style={{
            display: hasFrame ? undefined : "none",
            transform:
              zoom === 1 && pan.x === 0 && pan.y === 0
                ? undefined
                : `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          }}
        />
        {hasFrame && connected && !hidden && !pageHidden && !streamError ? (
          <BrowserAgentCursor
            key={`${session.id}:${session.url}`}
            session={session}
            canvas={canvasRef}
            zoom={zoom}
            pan={pan}
          />
        ) : null}
        {!hasFrame ? (
          streamError || streamClosed ? (
            <div className="wbb-remote-loading" role="status">
              <Icon name="info" cls="sm" />
              <span>{streamError || t("error.network_error")}</span>
              <button type="button" className="btn xs" onClick={triggerManualReconnect}>
                <Icon name="reload" cls="xs" />
                <span>{t("common.retry")}</span>
              </button>
            </div>
          ) : (
            <div className="wbb-remote-loading">
              <span className="spin" />
              <span>{t("browser.remote.connecting")}</span>
            </div>
          )
        ) : null}
      </div>

      {/* Floating Voice Status Bar */}
      {voice.phase !== "idle" ? (
        <div className="wbb-remote-voice-wrap" data-computer-swipe-lock="true">
          <VoiceDictationBar voice={voice} compact />
        </div>
      ) : null}

      {/* Floating IME / Mobile Keyboard Pill */}
      {imeOpen ? (
        <form
          className="wbb-remote-ime"
          onSubmit={(e) => {
            e.preventDefault();
            if (imeText) {
              commitImeText();
            } else {
              sendRawInput({ kind: "key_press", key: "Enter", modifiers: [] });
            }
          }}
        >
          <input
            ref={imeInputRef}
            type="text"
            className="input wbb-remote-ime-input"
            placeholder={t("browser.remote.imePlaceholder")}
            value={imeText}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              imeComposingRef.current = false;
              const val = e.currentTarget.value;
              if (val) {
                sendRawInput({ kind: "text", text: val });
                setImeText("");
              }
            }}
            onChange={(e) => setImeText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (imeComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Backspace" && !imeText) {
                e.preventDefault();
                sendRawInput({ kind: "key_press", key: "Backspace", modifiers: [] });
              } else if (e.key === "Escape") {
                e.preventDefault();
                setImeOpen(false);
              }
            }}
          />
          <button type="submit" className="btn xs primary">
            <Icon name="arrowUp" cls="xs" />
            <span>{t("common.send")}</span>
          </button>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={() => setImeOpen(false)}>
            <Icon name="x" cls="xs" />
          </button>
        </form>
      ) : null}
    </div>
  );
});
