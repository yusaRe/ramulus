// Upgraded Media preview for images/SVG, audio and video:
// - Images: 120fps viewport zoom/pan, backdrop swatches, rotate/flip, crisp pixel mode,
//   sibling folder navigation, fullscreen Lightbox jump, copy & download.
// - Video: HTTP Range 206 streaming (or Blob fallback), dedicated transport below the picture,
//   buffered pill scrubber with frame and time preview, frame step, speed, loop, copy-frame,
//   PiP, fullscreen, full keyboard shortcuts, tab-hidden auto-pause & codec error fallback.
// - Audio: Ramulus acoustic card with subtle waveform bars, buffered pill scrubber,
//   seek ±10s, volume, speed, loop, tab-hidden auto-pause & download.

import type { FilePlayback } from "@ramulus/client";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode } from "../../platform.ts";
import { ShellContext, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { UiContext } from "../../state/ui-store.ts";
import { foldSubmenu, type MenuItem, useOptionalOverlays } from "../../ui/overlays.tsx";
import { useHoldRepeat } from "../../ui/use-hold-repeat.ts";
import {
  copyImageBlobToClipboard,
  formatImageBytes,
  type ImageBackdrop,
  type ImageSlideDirection,
  ImageStage,
} from "../rich/ImageStage.tsx";
import {
  canCopyFileNatively,
  canCopyImageNatively,
  canSaveAsNatively,
  copyMediaImage,
  isSvgMedia,
  resolveDownloadFilename,
  saveMediaFile,
} from "../rich/media-actions.ts";
import { mediaUrlPool } from "../rich/media-pool.ts";
import type { MediaTransfer } from "../rich/media-transfer.ts";
import { getPreparedImageBlobSync, isSvgBlob, prepareImageBlobForImg } from "../rich/svg-utils.ts";
import { PreviewStatus, type PreviewZoom, stepZoom, VideoLoadingStatus } from "./Controls.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu, usePreviewHeaderState } from "./header-slot.tsx";
import { attachMediaParts, followVideoProgress, playbackSource } from "./media-playback.ts";
import {
  detectBlobMp4AudioTrack,
  detectStreamMp4AudioTrack,
  detectVideoElementAudio,
  diagnoseMediaFailure,
} from "./media-tracks.ts";
import { usePreviewKeyboard } from "./use-preview-keyboard.ts";
import { VideoDownload } from "./VideoDownload.tsx";
import { createVideoFullscreenRequest, exitFullscreen, fullscreenElement } from "./video-fullscreen.ts";
import { bindVideoGestures } from "./video-gestures.ts";
import { createVideoPreview, type VideoPreview } from "./video-preview.ts";

// Retain a paused decoder through brief tab switches. A long-hidden tab keeps
// the seek position and user controls, without a live stream or decode buffer.
const MEDIA_RELEASE_DELAY_MS = 30_000;

export interface MediaSiblingImage {
  path: string;
  name: string;
}

const PREVIEW_POOL_SCOPE = "file-preview";

function usePreviewUrlEntry(blob: Blob | null, poolKey?: string | null): { url: string | null; blob: Blob | null } {
  const syncPrepared = blob ? getPreparedImageBlobSync(blob) : null;
  const peekedUrl = syncPrepared && poolKey ? mediaUrlPool.peekBlob(PREVIEW_POOL_SCOPE, poolKey, syncPrepared) : null;
  const [entry, setEntry] = useState<{ url: string | null; blob: Blob | null }>(() =>
    peekedUrl && blob ? { url: peekedUrl, blob } : { url: null, blob: null },
  );
  const prevUrlRef = useRef<{ url: string; pooled: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!blob) {
      const prev = prevUrlRef.current;
      if (prev) {
        prevUrlRef.current = null;
        if (prev.pooled) {
          mediaUrlPool.release(prev.url);
        } else {
          URL.revokeObjectURL(prev.url);
        }
      }
      setEntry((prev) => (prev.url === null && prev.blob === null ? prev : { url: null, blob: null }));
      return;
    }
    let active = true;
    const commit = (prepared: Blob) => {
      if (!active) return;
      const usePool = Boolean(poolKey);
      const nextUrl = usePool
        ? mediaUrlPool.acquire(PREVIEW_POOL_SCOPE, poolKey as string, prepared)
        : URL.createObjectURL(prepared);
      const prev = prevUrlRef.current;
      prevUrlRef.current = { url: nextUrl, pooled: usePool };
      setEntry((cur) => (cur.url === nextUrl && cur.blob === blob ? cur : { url: nextUrl, blob }));
      if (prev) {
        if (prev.pooled) {
          // Pool keeps released URLs warm for 30s so outgoing cross-slide ghosts & back-flips stay decoded.
          mediaUrlPool.release(prev.url);
        } else if (prev.url !== nextUrl) {
          // Defer direct revocation past any outgoing transition so live Split SVG edits never flash blank.
          const toRevoke = prev.url;
          setTimeout(() => URL.revokeObjectURL(toRevoke), 320);
        }
      }
    };
    const fastPrepared = getPreparedImageBlobSync(blob);
    if (fastPrepared) {
      commit(fastPrepared);
    } else if (isSvgBlob(blob)) {
      void prepareImageBlobForImg(blob)
        .then(commit)
        .catch(() => commit(blob));
    } else {
      commit(blob);
    }
    return () => {
      active = false;
    };
  }, [blob, poolKey]);

  useEffect(
    () => () => {
      if (prevUrlRef.current) {
        if (prevUrlRef.current.pooled) {
          mediaUrlPool.release(prevUrlRef.current.url);
        } else {
          URL.revokeObjectURL(prevUrlRef.current.url);
        }
        prevUrlRef.current = null;
      }
    },
    [],
  );

  if (peekedUrl && blob && entry.blob !== blob) {
    return { url: peekedUrl, blob };
  }
  return entry;
}

export function usePreviewUrl(blob: Blob | null): string | null {
  return usePreviewUrlEntry(blob).url;
}

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const BACKDROPS: readonly ImageBackdrop[] = ["surface", "checker", "light", "dark"];
const FRAME_STEP_SEC = 1 / 30;
const BUFFER_BADGE_DELAY_MS = 260;
const KEY_REPEAT_STEP_MIN_MS = 85;

interface BufferedRange {
  key: string;
  startPct: number;
  widthPct: number;
}

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(Math.round(seconds * 1000) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}

function readBufferedRanges(media: HTMLMediaElement): BufferedRange[] {
  const dur = media.duration;
  if (!Number.isFinite(dur) || dur <= 0) return [];
  const out: BufferedRange[] = [];
  try {
    const buf = media.buffered;
    const seen = new Map<string, number>();
    for (let i = 0; i < buf.length; i++) {
      const start = Math.max(0, Math.min(dur, buf.start(i)));
      const end = Math.max(start, Math.min(dur, buf.end(i)));
      if (end > start) {
        const startPct = (start / dur) * 100;
        const widthPct = ((end - start) / dur) * 100;
        const base = `${startPct}:${widthPct}`;
        const count = (seen.get(base) ?? 0) + 1;
        seen.set(base, count);
        out.push({
          key: count === 1 ? base : `${base}#${count}`,
          startPct,
          widthPct,
        });
      }
    }
  } catch {
    // Some browsers throw on transient buffered reads before metadata settles.
  }
  return out;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function MediaScrubber({
  currentTime,
  duration,
  buffered,
  onSeek,
  onScrubStateChange,
  preview,
  variant = "video",
}: {
  currentTime: number;
  duration: number;
  buffered: readonly BufferedRange[];
  onSeek: (time: number) => void;
  preview?: RefObject<VideoPreview | null>;
  onScrubStateChange?: (scrubbing: boolean, cancelled?: boolean) => void;
  variant?: "video" | "audio";
}) {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const tabHidden = useTabHidden();
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [hoverPos, setHoverPos] = useState<{ pct: number; time: number } | null>(null);

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const shownTime = scrubTime ?? currentTime;
  const progressPct = safeDuration > 0 ? Math.max(0, Math.min(100, (shownTime / safeDuration) * 100)) : 0;

  const position =
    scrubTime !== null ? `${progressPct}%` : `var(--swipe-position, var(--playing-position, ${progressPct}%))`;
  useLayoutEffect(() => {
    if (hoverPos && tip.current) preview?.current?.show(tip.current, hoverPos.time);
    else preview?.current?.hide();
  }, [hoverPos, preview]);

  const timeFromClientX = useCallback(
    (clientX: number): { pct: number; time: number } | null => {
      const el = trackRef.current;
      if (!el || safeDuration <= 0) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { pct: ratio * 100, time: ratio * safeDuration };
    },
    [safeDuration],
  );

  const finishScrub = (id: number, cancelled: boolean) => {
    if (pointer.current !== id) return;
    pointer.current = null;
    setScrubTime(null);
    setHoverPos(null);
    onScrubStateChange?.(false, cancelled);
  };
  const cancelPreview = useEffectEvent(() => {
    if (pointer.current !== null) finishScrub(pointer.current, true);
    else setHoverPos(null);
  });
  useEffect(() => {
    if (!preview) return;
    if (tabHidden) {
      cancelPreview();
      return;
    }
    const events = new AbortController();
    const { signal } = events;
    window.addEventListener("blur", cancelPreview, { signal });
    for (const event of ["visibilitychange", "fullscreenchange", "webkitfullscreenchange"])
      document.addEventListener(event, cancelPreview, { signal });
    const shell = trackRef.current?.closest(".preview-video-shell");
    shell?.addEventListener("toggle", cancelPreview, { signal });
    shell?.querySelector("video")?.addEventListener("emptied", cancelPreview, { signal });
    return () => events.abort();
  }, [preview, tabHidden]);
  return (
    <div
      ref={trackRef}
      className={`preview-scrub${variant === "audio" ? " is-audio" : ""}${scrubTime !== null ? " is-scrubbing" : ""}`}
      role="slider"
      tabIndex={0}
      aria-label={t("preview.seek")}
      aria-valuemin={0}
      aria-valuemax={Math.round(safeDuration)}
      aria-valuenow={Math.round(shownTime)}
      aria-valuetext={`${formatMediaTime(shownTime)} / ${formatMediaTime(safeDuration)}`}
      onPointerMove={(e) => {
        if (pointer.current !== null && pointer.current !== e.pointerId) return;
        const pt = timeFromClientX(e.clientX);
        if (!pt) return;
        if (pointer.current === e.pointerId) {
          setScrubTime(pt.time);
          setHoverPos(pt);
          if (variant === "audio") onSeek(pt.time);
        } else if (e.pointerType !== "touch") {
          setHoverPos(pt);
        }
      }}
      onPointerLeave={() => {
        if (pointer.current === null) setHoverPos(null);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || pointer.current !== null) return;
        const start = timeFromClientX(e.clientX);
        if (!start) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // A touch may have already ended before the browser delivered pointerdown.
          return;
        }
        pointer.current = e.pointerId;
        setScrubTime(start.time);
        setHoverPos(start);
        onScrubStateChange?.(true);
        if (variant === "audio") onSeek(start.time);
      }}
      onPointerUp={(e) => {
        if (pointer.current !== e.pointerId) return;
        const pt = timeFromClientX(e.clientX);
        if (pt) {
          onSeek(pt.time);
          // Use the committed position until the asynchronous seeking event.
          railRef.current?.style.removeProperty("--playing-position");
        }
        finishScrub(e.pointerId, false);
      }}
      onPointerCancel={(e) => finishScrub(e.pointerId, true)}
      onLostPointerCapture={(e) => finishScrub(e.pointerId, true)}
      onKeyDown={(e) => {
        if (safeDuration <= 0 || pointer.current !== null) return;
        let next: number | null = null;
        if (e.key === "ArrowLeft") next = Math.max(0, currentTime - 5);
        else if (e.key === "ArrowRight") next = Math.min(safeDuration, currentTime + 5);
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = safeDuration;
        if (next !== null) {
          e.preventDefault();
          e.stopPropagation();
          onSeek(next);
        }
      }}
    >
      <div ref={railRef} className="preview-scrub-rail" aria-hidden="true">
        {buffered.map((seg) => (
          <span
            key={seg.key}
            className="preview-scrub-buf"
            style={{ left: `${seg.startPct}%`, width: `${seg.widthPct}%` }}
          />
        ))}
        <span className="preview-scrub-fill" style={{ width: position }} />
        <span className="preview-scrub-thumb" style={{ left: position }} />
      </div>
      {hoverPos ? (
        <span
          ref={tip}
          aria-hidden="true"
          className="preview-scrub-tip num"
          style={{ left: `clamp(var(--tip-edge, 36px), ${hoverPos.pct}%, 100% - var(--tip-edge, 36px))` }}
        >
          <span>{formatMediaTime(hoverPos.time)}</span>
        </span>
      ) : null}
    </div>
  );
}

export default function MediaPreview({
  blob,
  rawBlob,
  localPath,
  onReveal,
  streamUrl,
  streamSize,
  playback,
  recoverPlayback,
  transfer,
  onDownload,
  mime,
  kind,
  name,
  retry,
  loading = false,
  cacheKey,
  siblingImages,
  currentPath,
  onSelectSibling,
  onPrefetchSibling,
  onOpenLightbox,
  keyboardActive,
  compact = false,
  initialTime,
  initialRate,
  initialMuted = false,
  initialVolume = 1,
  autoPlay = false,
  defaultLoop = false,
  posterUrl,
  hasAudioHint,
}: {
  blob?: Blob | null | undefined;
  /** Optional unmodified original Blob (e.g. raw SVG text bytes) used for download & original-file copy. */
  rawBlob?: Blob | null | undefined;
  /** Optional absolute local path for zero-copy Desktop save/copy/reveal. */
  localPath?: string | null | undefined;
  onReveal?: (() => void) | undefined;
  streamUrl?: string | null | undefined;
  streamSize?: number | null | undefined;
  playback?: FilePlayback | undefined;
  recoverPlayback?: ((signal: AbortSignal) => Promise<boolean>) | undefined;
  transfer?: MediaTransfer | undefined;
  onDownload?: ((mode: SaveClientFileMode) => void) | undefined;
  mime?: string | null | undefined;
  kind: "image" | "audio" | "video";
  name: string;
  retry?: (() => void) | undefined;
  /** True while the next sibling image is still fetching and the previous frame is kept mounted. */
  loading?: boolean | undefined;
  /** Optional stable mediaUrlPool key (e.g. `${ws}:${path}`) matching speculative sibling pre-decodes. */
  cacheKey?: string | undefined;
  siblingImages?: readonly MediaSiblingImage[] | undefined;
  currentPath?: string | undefined;
  onSelectSibling?: ((path: string) => void) | undefined;
  onPrefetchSibling?: ((path: string) => void) | undefined;
  onOpenLightbox?: (() => void) | undefined;
  /** True when this preview is inside the focused visible pane (or standalone modal). */
  keyboardActive?: boolean | undefined;
  compact?: boolean | undefined;
  /** Optional playback handoff position in seconds applied once when metadata loads. */
  initialTime?: number | undefined;
  /** Optional initial playback rate (e.g. 0.75, 1, 1.5, 2). */
  initialRate?: number | undefined;
  initialMuted?: boolean | undefined;
  initialVolume?: number | undefined;
  /** Start playback automatically once metadata settles (used for seamless inline -> modal handoff). */
  autoPlay?: boolean | undefined;
  /** Initial loop state. */
  defaultLoop?: boolean | undefined;
  /** Optional poster image URL for video preview. */
  posterUrl?: string | undefined;
  /** Pre-detected audio track hint (`false` cleanly hides unused mute/volume controls on silent videos). */
  hasAudioHint?: boolean | null | undefined;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const ctxOverlays = useOptionalOverlays();
  const overlays = shell?.overlays ?? ctxOverlays;
  const ctxUi = useContext(UiContext);
  const ui = shell?.ui ?? ctxUi;
  const platform = shell?.platform;
  const tabHidden = useTabHidden();
  const imagePoolKey = kind === "image" ? (cacheKey ?? currentPath ?? name) : null;
  const previewUrlEntry = usePreviewUrlEntry(blob ?? null, imagePoolKey);
  const blobUrl = previewUrlEntry.url;
  const [parts, setParts] = useState<{
    playback: FilePlayback;
    source: MediaSource;
    mime: string;
    managed: boolean;
    url: string;
  } | null>(null);
  const url = playback ? (parts?.playback === playback ? parts.url : null) : streamUrl || blobUrl;
  const urlMatchesCurrentSource = Boolean(streamUrl) || (blob != null && previewUrlEntry.blob === blob);
  const byteSize = blob ? blob.size : (streamSize ?? null);
  const { hasHost } = usePreviewHeaderState();

  const [error, setError] = useState<
    { checking: string } | "preview.imageError" | Awaited<ReturnType<typeof diagnoseMediaFailure>> | null
  >(null);

  // Image controls state
  const [zoom, setZoom] = useState<PreviewZoom>("fit");
  const [rotation, setRotation] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [pixelated, setPixelated] = useState(false);
  const [bg, setBg] = useState<ImageBackdrop>("surface");
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [fitPercent, setFitPercent] = useState<number | undefined>(undefined);
  const [livePercent, setLivePercent] = useState<number | undefined>(undefined);
  const [gestureScale, setGestureScale] = useState(1);
  const [resetToken, setResetToken] = useState(0);

  // Video & Audio player state
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState<BufferedRange[]>([]);
  const [volume, setVolume] = useState(initialVolume);
  const [muted, setMuted] = useState(initialMuted);
  const [showCover, setShowCover] = useState(!initialTime && !autoPlay);
  const [videoPanel, setVideoPanel] = useState<"speed" | "more" | null>(null);
  const resumeAfterScrub = useRef(false);
  const [rate, setRate] = useState<number>(() =>
    typeof initialRate === "number" && Number.isFinite(initialRate) && initialRate >= 0.25 && initialRate <= 4
      ? initialRate
      : 1,
  );
  const [loop, setLoop] = useState(Boolean(defaultLoop));
  const [hasAudioTrack, setHasAudioTrack] = useState<boolean | null>(() =>
    typeof hasAudioHint === "boolean" ? hasAudioHint : null,
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [modeError, setModeError] = useState<"fullscreen.failed" | "preview.pipFailed" | null>(null);
  useEffect(() => {
    if (!modeError) return;
    const timer = setTimeout(() => setModeError(null), 3000);
    return () => clearTimeout(timer);
  }, [modeError]);
  const videoPreview = useRef<VideoPreview | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [flashBadge, setFlashBadge] = useState<{
    id: number;
    icon: "play" | "pause" | "volume" | "mute";
    text?: string;
  } | null>(null);

  const mediaRef = useRef<HTMLAudioElement | HTMLVideoElement | null>(null);
  const sourceKey = playback ?? url;
  const [retainedSource, setRetainedSource] = useState(tabHidden ? null : sourceKey);
  const resume = useRef<{ key: string | FilePlayback; time: number } | null>(null);
  const initialHandoffRef = useRef<{ applied: boolean; time: number; autoPlay: boolean }>({
    applied: false,
    time: typeof initialTime === "number" && Number.isFinite(initialTime) && initialTime > 0 ? initialTime : 0,
    autoPlay: Boolean(autoPlay),
  });
  const released = tabHidden && retainedSource !== sourceKey;
  const mediaSource = released ? undefined : (url ?? undefined);
  const videoShellRef = useRef<HTMLElement>(null);
  const imageRootRef = useRef<HTMLDivElement>(null);
  const bufferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastKeyRepeatAtRef = useRef(0);
  const displayedImageKeyRef = useRef<string>(currentPath ?? name);
  const pendingSlideDirRef = useRef<ImageSlideDirection>(0);
  const lastCommittedIdxRef = useRef<number>(-1);
  const [slideDir, setSlideDir] = useState<ImageSlideDirection>(0);

  const siblingIndex = useMemo(() => {
    if (!siblingImages?.length || !currentPath) return -1;
    return siblingImages.findIndex((item) => item.path === currentPath);
  }, [currentPath, siblingImages]);

  if (!loading && urlMatchesCurrentSource) {
    displayedImageKeyRef.current = currentPath ?? name;
  }

  // Reset per-image viewport transform and lock directional slide cue synchronously on the exact render
  // the new image commits (never prematurely while a previous retained image is still displayed during fetch).
  const activeDisplayedKey = displayedImageKeyRef.current;
  const [trackedDisplayedKey, setTrackedDisplayedKey] = useState<string>(activeDisplayedKey);
  if (trackedDisplayedKey !== activeDisplayedKey) {
    setTrackedDisplayedKey(activeDisplayedKey);
    const explicitDir = pendingSlideDirRef.current;
    pendingSlideDirRef.current = 0;
    const prevIdx = lastCommittedIdxRef.current;
    const inferredDir: ImageSlideDirection =
      explicitDir !== 0
        ? explicitDir
        : prevIdx >= 0 && siblingIndex >= 0 && siblingIndex !== prevIdx
          ? siblingIndex > prevIdx
            ? 1
            : -1
          : 0;
    setSlideDir(inferredDir);
    setError(null);
    setZoom("fit");
    setRotation(0);
    setFlipH(false);
    setGestureScale(1);
    setLivePercent(undefined);
  }
  if (!loading && urlMatchesCurrentSource && siblingIndex >= 0) {
    lastCommittedIdxRef.current = siblingIndex;
  }

  const clearTimers = useCallback(() => {
    if (bufferTimerRef.current !== null) {
      clearTimeout(bufferTimerRef.current);
      bufferTimerRef.current = null;
    }
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (!playback || released || kind === "image") {
      setParts(null);
      return;
    }
    const config = playbackSource(kind, playback.hasAudio);
    if (!config) {
      setError("preview.mediaErrorDetail");
      return;
    }
    const source = new config.Source();
    const url = URL.createObjectURL(source);
    setParts({ playback, source, url, mime: config.mime, managed: config.managed });
    return () => URL.revokeObjectURL(url);
  }, [playback, kind, released]);

  useEffect(() => {
    const media = mediaRef.current;
    if (!parts || !media || parts.url !== mediaSource || error) return;
    if (resume.current?.key === parts.playback) media.currentTime = resume.current.time;
    return attachMediaParts(media, parts.source, parts.mime, parts.playback, setError);
  }, [parts, mediaSource, error]);

  const prevUrlRef = useRef(url);
  useLayoutEffect(() => {
    if (prevUrlRef.current === url) return;
    prevUrlRef.current = url;
    setError(null);
    setReady(false);
    setShowCover(!initialTime && !autoPlay);
    setVideoPanel(null);
    resumeAfterScrub.current = false;
    setScrubbing(false);
    setPlaying(false);
    setFlashBadge(null);
    setModeError(null);
    setBuffering(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered([]);
    setHasAudioTrack(typeof hasAudioHint === "boolean" ? hasAudioHint : null);
    clearTimers();
  }, [url, clearTimers, hasAudioHint, initialTime, autoPlay]);

  useEffect(() => {
    const media = mediaRef.current;
    if (!media || kind === "image" || !mediaSource || error) return;
    const handleError = () => {
      if (mediaRef.current !== media || media.getAttribute("src") !== mediaSource || media.error?.code === 1) return;
      setError(
        media.error?.code === 2
          ? "preview.mediaReadFailed"
          : playback
            ? "preview.mediaErrorDetail"
            : { checking: mediaSource },
      );
    };
    media.addEventListener("error", handleError);
    if (media.error) handleError();
    return () => media.removeEventListener("error", handleError);
  }, [mediaSource, error, kind, playback]);

  useEffect(() => {
    const video = mediaRef.current;
    if (!recoverPlayback || !(video instanceof HTMLVideoElement) || !mediaSource || error || playback || tabHidden)
      return;
    const controller = new AbortController();
    let attempted = false;
    const checkVideo = () => {
      if (attempted || video.error || video.readyState < 2 || video.videoWidth || video.videoHeight) return;
      attempted = true;
      void recoverPlayback(controller.signal).catch(() => {});
    };
    video.addEventListener("loadeddata", checkVideo);
    checkVideo();
    return () => {
      video.removeEventListener("loadeddata", checkVideo);
      controller.abort();
    };
  }, [mediaSource, error, playback, recoverPlayback, tabHidden]);

  useEffect(() => {
    const source = streamUrl || blob;
    if (!source || !error || typeof error === "string" || error.checking !== url) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setError("preview.mediaReadFailed");
    }, 4000);
    void diagnoseMediaFailure(source, name, mime, controller.signal).then(async (detail) => {
      clearTimeout(timeout);
      if (controller.signal.aborted) return;
      if (detail === "preview.mediaErrorDetail" && recoverPlayback) {
        try {
          if (await recoverPlayback(controller.signal)) return;
        } catch {
          if (!controller.signal.aborted) setError("preview.mediaReadFailed");
          return;
        }
      }
      if (!controller.signal.aborted) setError(detail);
    });
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [error, streamUrl, blob, name, mime, url, recoverPlayback]);

  // Fast container-level audio track detection for local MP4/MOV blobs & Range-capable streams (skips mdat payloads).
  useEffect(() => {
    if (kind !== "video" || error || typeof hasAudioHint === "boolean") return;
    if (!blob && !streamUrl) return;
    const ac = new AbortController();
    const probe = blob
      ? detectBlobMp4AudioTrack(blob, ac.signal)
      : detectStreamMp4AudioTrack(streamUrl as string, {
          mime,
          name,
          signal: ac.signal,
        });
    void probe
      .then((detected) => {
        if (!ac.signal.aborted && typeof detected === "boolean") {
          setHasAudioTrack(detected);
        }
      })
      .catch(() => {});
    return () => ac.abort();
  }, [blob, error, hasAudioHint, kind, mime, name, streamUrl]);

  useEffect(() => {
    const media = mediaRef.current;
    if (!media || !sourceKey || !url || kind === "image") return;
    if (resume.current?.key !== sourceKey) resume.current = null;
    if (!tabHidden) {
      setRetainedSource(sourceKey);
      return;
    }
    if (!media.paused) media.pause();
    if (!media.hasAttribute("src")) return;
    const timer = setTimeout(() => {
      if (media !== mediaRef.current) return;
      if (!resume.current && Number.isFinite(media.currentTime) && media.currentTime > 0) {
        resume.current = { key: sourceKey, time: media.currentTime };
      }
      setRetainedSource(null);
      setReady(false);
      setBuffered([]);
      setBuffering(false);
      setPlaying(false);
      clearTimers();
      media.removeAttribute("src");
      media.load();
    }, MEDIA_RELEASE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [clearTimers, kind, sourceKey, tabHidden, url]);

  const restoreMediaTime = (media: HTMLMediaElement) => {
    const pending = resume.current;
    if (pending && pending.key === sourceKey) {
      resume.current = null;
      const time =
        Number.isFinite(media.duration) && media.duration > 0 ? Math.min(media.duration, pending.time) : pending.time;
      media.currentTime = time;
      setCurrentTime(time);
      return;
    }
    const handoff = initialHandoffRef.current;
    if (!handoff.applied) {
      handoff.applied = true;
      if (handoff.time > 0) {
        const clamped =
          Number.isFinite(media.duration) && media.duration > 0 ? Math.min(media.duration, handoff.time) : handoff.time;
        media.currentTime = clamped;
        setCurrentTime(clamped);
      }
      if (handoff.autoPlay) {
        void media.play().catch(() => {});
      }
    }
  };

  const probeVideoAudio = useCallback((video: HTMLVideoElement) => {
    setHasAudioTrack((prev) => {
      if (prev !== null) return prev;
      const detected = detectVideoElementAudio(video);
      return detected === null ? prev : detected;
    });
  }, []);

  // Reconcile media readiness if metadata already settled before React attached event listeners
  // (e.g. cached blob URLs, fast loopback HTTP Range streams, or React Suspense/StrictMode portals).
  // biome-ignore lint/correctness/useExhaustiveDependencies: restoreMediaTime is intentionally invoked on source transitions
  useEffect(() => {
    const media = mediaRef.current;
    if (!media || kind === "image" || !mediaSource) return;
    const syncIfReady = () => {
      if (media.readyState < 1) return;
      restoreMediaTime(media);
      if (media instanceof HTMLVideoElement) probeVideoAudio(media);
      if (Number.isFinite(media.duration) && media.duration > 0) setDuration(media.duration);
      setBuffered(readBufferedRanges(media));
      setReady(true);
    };
    syncIfReady();
    // Attach direct native listeners as a safety net alongside React props for portal/Suspense mounts.
    media.addEventListener("loadedmetadata", syncIfReady);
    media.addEventListener("loadeddata", syncIfReady);
    media.addEventListener("canplay", syncIfReady);
    return () => {
      media.removeEventListener("loadedmetadata", syncIfReady);
      media.removeEventListener("loadeddata", syncIfReady);
      media.removeEventListener("canplay", syncIfReady);
    };
  }, [kind, mediaSource, probeVideoAudio]);

  // Keep a stable ref while time updates and pointer moves re-render the HUD.
  // Avoid rewriting playback properties (especially rate) on every frame.
  const bindMedia = useCallback((media: HTMLMediaElement | null) => {
    mediaRef.current = media;
  }, []);

  useLayoutEffect(() => {
    const media = mediaRef.current;
    if (!media || !mediaSource) return;
    if (media instanceof HTMLAudioElement) media.disableRemotePlayback = Boolean(parts?.managed);
    if (media.defaultPlaybackRate !== rate) media.defaultPlaybackRate = rate;
    if (media.playbackRate !== rate) media.playbackRate = rate;
    if (media.loop !== loop) media.loop = loop;
    if (media.volume !== volume) media.volume = volume;
    if (media.muted !== muted) media.muted = muted;
  }, [loop, mediaSource, muted, parts?.managed, rate, volume]);

  useEffect(() => {
    const video = mediaRef.current;
    const rail = videoShellRef.current?.querySelector<HTMLElement>(".preview-scrub-rail");
    if (mediaSource && !error && video instanceof HTMLVideoElement && rail) return followVideoProgress(video, rail);
  }, [mediaSource, error]);

  useEffect(() => {
    const video = mediaRef.current;
    const stage = videoShellRef.current;
    const hud = stage?.querySelector<HTMLElement>(".preview-video-hud");
    if (!mediaSource || error || tabHidden || !(video instanceof HTMLVideoElement) || !stage || !hud) return;
    const preview = createVideoPreview(video);
    videoPreview.current = preview;
    const unbind = bindVideoGestures(stage, video, hud, () => setVideoPanel(null), preview);
    return () => {
      videoPreview.current = null;
      unbind();
    };
  }, [mediaSource, error, tabHidden]);

  // Sync fullscreen & Picture-in-Picture status when changed via Esc or OS chrome.
  const fullscreenAction = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (kind !== "video" || !url || error || tabHidden) return;
    const shell = videoShellRef.current;
    const video = mediaRef.current;
    if (!shell || !(video instanceof HTMLVideoElement)) return;
    const events = new AbortController();
    const { signal } = events;
    if (document.activeElement === shell.closest(".att-preview-modal")) shell.focus({ preventScroll: true });
    setIsFullscreen(fullscreenElement(document) === shell);
    setIsPip(document.pictureInPictureElement === video);
    let windowed = false;
    const onFsChange = () => {
      setIsFullscreen(windowed || fullscreenElement(document) === shell);
    };
    const leaveWindow = () => {
      windowed = false;
      shell.removeAttribute("popover");
      shell.removeAttribute("data-resting");
    };
    // The top layer escapes clipped file panes without moving or restarting the video.
    const expandInWindow = () => {
      if (windowed || signal.aborted) return;
      try {
        shell.popover = "manual";
        shell.showPopover();
        windowed = true;
        shell.focus({ preventScroll: true });
        onFsChange();
      } catch {
        leaveWindow();
        setModeError("fullscreen.failed");
      }
    };
    const enter = createVideoFullscreenRequest(shell, video, signal, expandInWindow);
    fullscreenAction.current = () => {
      if (windowed) {
        leaveWindow();
        onFsChange();
      } else if (fullscreenElement(document) === shell) {
        void exitFullscreen(document).catch(() => {
          if (!signal.aborted) setModeError("fullscreen.failed");
        });
      } else {
        enter();
      }
    };
    document.addEventListener("fullscreenchange", onFsChange, { signal });
    document.addEventListener("webkitfullscreenchange", onFsChange, { signal });
    window.addEventListener(
      "keydown",
      (event) => {
        if (!windowed || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (shell.querySelector('[aria-expanded="true"]')) setVideoPanel(null);
        else fullscreenAction.current?.();
      },
      { capture: true, signal },
    );
    video.addEventListener("enterpictureinpicture", () => setIsPip(true), { signal });
    video.addEventListener("leavepictureinpicture", () => setIsPip(false), { signal });
    return () => {
      events.abort();
      fullscreenAction.current = null;
      if (windowed) leaveWindow();
    };
  }, [kind, url, error, tabHidden]);

  const triggerFlash = useCallback((icon: "play" | "pause" | "volume" | "mute", text?: string) => {
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    setFlashBadge({ id: Date.now(), icon, ...(text ? { text } : {}) });
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setFlashBadge(null);
    }, 520);
  }, []);

  const effectiveDownloadName = useMemo(
    () =>
      resolveDownloadFilename({
        fileName: name,
        sourcePath: currentPath,
        mime: mime || rawBlob?.type || blob?.type,
        fallbackBase: kind === "image" ? "image" : kind,
      }),
    [blob?.type, currentPath, kind, mime, name, rawBlob?.type],
  );

  const downloadMedia = useCallback(
    (mode: SaveClientFileMode = "downloads") => {
      if (onDownload) return onDownload(mode);
      void saveMediaFile({
        filename: effectiveDownloadName,
        mimeType: mime ?? rawBlob?.type ?? blob?.type,
        mode,
        localPath,
        url: streamUrl,
        blob: rawBlob ?? blob,
        platform,
        overlays: overlays ?? undefined,
        t,
      });
    },
    [overlays, platform, blob, effectiveDownloadName, localPath, mime, rawBlob, streamUrl, t, onDownload],
  );

  const togglePlay = useCallback(
    (showFlash = false) => {
      const media = mediaRef.current;
      if (!media) return;
      if (media.paused) {
        void media.play().catch(() => {});
        if (showFlash) triggerFlash("play");
      } else {
        media.pause();
        if (showFlash) triggerFlash("pause");
      }
    },
    [triggerFlash],
  );

  const seekTo = useCallback(
    (targetSec: number) => {
      const media = mediaRef.current;
      if (!media) return;
      const dur = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : duration;
      const clamped = dur > 0 ? Math.max(0, Math.min(dur, targetSec)) : Math.max(0, targetSec);
      if (media.currentTime !== clamped) media.currentTime = clamped;
      setShowCover(false);
      setCurrentTime(clamped);
    },
    [duration],
  );

  const stepBy = useCallback(
    (deltaSec: number, pauseFirst = false) => {
      const media = mediaRef.current;
      if (!media) return;
      if (pauseFirst && !media.paused) media.pause();
      seekTo(media.currentTime + deltaSec);
    },
    [seekTo],
  );

  const toggleMute = useCallback(
    (showFlash = false) => {
      if (volume === 0) setVolume(1);
      setMuted((prev) => {
        const next = !prev;
        if (showFlash) triggerFlash(next ? "mute" : "volume");
        return next;
      });
    },
    [triggerFlash, volume],
  );

  const toggleFullscreen = () => {
    setVideoPanel(null);
    setModeError(null);
    fullscreenAction.current?.();
  };

  const canPip =
    kind === "video" &&
    typeof document !== "undefined" &&
    document.pictureInPictureEnabled &&
    typeof document.exitPictureInPicture === "function" &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === "function";

  const togglePip = useCallback(async () => {
    const video = mediaRef.current;
    if (!(video instanceof HTMLVideoElement) || !canPip || !ready) return;
    setModeError(null);
    setVideoPanel(null);
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      if (video === mediaRef.current) setModeError("preview.pipFailed");
    }
  }, [canPip, ready]);

  const canCopyFrame = kind === "video" && canCopyImageNatively(platform);

  const captureVideoFrame = useCallback(async () => {
    const video = mediaRef.current;
    if (!(video instanceof HTMLVideoElement) || video.videoWidth <= 0 || video.videoHeight <= 0) {
      overlays?.toast(t("preview.frameCopyFailed"), { kind: "err" });
      return;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas_unavailable");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!pngBlob) throw new Error("blob_failed");
      await copyImageBlobToClipboard(pngBlob, platform);
      overlays?.toast(t("preview.frameCopied"), { kind: "ok" });
    } catch {
      overlays?.toast(t("preview.frameCopyFailed"), { kind: "err" });
    }
  }, [overlays, platform, t]);

  const hasSiblings = Boolean(siblingImages && siblingImages.length > 1 && siblingIndex >= 0 && onSelectSibling);

  const prevSiblingPath =
    hasSiblings && siblingImages
      ? siblingImages[(siblingIndex - 1 + siblingImages.length) % siblingImages.length]?.path
      : undefined;
  const nextSiblingPath =
    hasSiblings && siblingImages ? siblingImages[(siblingIndex + 1) % siblingImages.length]?.path : undefined;

  const selectSiblingOffset = useCallback(
    (delta: -1 | 1) => {
      if (!hasSiblings || !siblingImages || !onSelectSibling) return;
      const nextIdx = (siblingIndex + delta + siblingImages.length) % siblingImages.length;
      const target = siblingImages[nextIdx];
      if (target) {
        pendingSlideDirRef.current = delta;
        onSelectSibling(target.path);
      }
    },
    [hasSiblings, onSelectSibling, siblingImages, siblingIndex],
  );

  const selectSiblingAt = useCallback(
    (index: number) => {
      if (!hasSiblings || !siblingImages || !onSelectSibling) return;
      const clamped = Math.max(0, Math.min(siblingImages.length - 1, index));
      const target = siblingImages[clamped];
      if (target) {
        pendingSlideDirRef.current = clamped > siblingIndex ? 1 : clamped < siblingIndex ? -1 : 0;
        onSelectSibling(target.path);
      }
    },
    [hasSiblings, onSelectSibling, siblingImages, siblingIndex],
  );

  const effectivePercent =
    livePercent ??
    (zoom === "fit"
      ? fitPercent !== undefined
        ? Math.round(fitPercent * gestureScale)
        : undefined
      : Math.round(Number(zoom) * gestureScale));
  const isTransformed = zoom !== "fit" || rotation !== 0 || flipH || gestureScale > 1.02;

  const resetView = useCallback(() => {
    setZoom("fit");
    setRotation(0);
    setFlipH(false);
    setResetToken((n) => n + 1);
  }, []);

  const isVectorImage = kind === "image" && isSvgMedia(mime || rawBlob?.type || blob?.type, effectiveDownloadName);
  const canCopyImage = kind === "image" && Boolean(rawBlob || blob || localPath) && canCopyImageNatively(platform);
  const canCopyOriginalFile = canCopyFileNatively(platform) && Boolean(rawBlob || blob || localPath || streamUrl);
  const canSaveAs = canSaveAsNatively(platform);
  const effectiveReveal =
    onReveal ?? (localPath && platform?.revealPath ? () => platform?.revealPath?.(localPath) : undefined);

  const copyImage = useCallback(
    async (mode: "auto" | "image" | "file" | "svg-source" = "auto") => {
      if (!rawBlob && !blob && !localPath) return;
      await copyMediaImage({
        mode,
        filename: effectiveDownloadName,
        mimeType: mime ?? rawBlob?.type ?? blob?.type,
        localPath,
        blob: rawBlob ?? blob,
        displayBlob: blob,
        platform,
        overlays: overlays ?? undefined,
        t,
      });
    },
    [overlays, platform, blob, effectiveDownloadName, localPath, mime, rawBlob, t],
  );

  const prevHold = useHoldRepeat({
    disabled: !hasSiblings,
    onStep: () => selectSiblingOffset(-1),
    haptic: () => {
      if (platform && ui) triggerHaptic(platform, ui, "selection");
    },
  });

  const nextHold = useHoldRepeat({
    disabled: !hasSiblings,
    onStep: () => selectSiblingOffset(1),
    haptic: () => {
      if (platform && ui) triggerHaptic(platform, ui, "selection");
    },
  });

  usePreviewKeyboard({
    enabled: kind === "image" && Boolean(url) && !error && (keyboardActive ?? !tabHidden),
    rootRef: imageRootRef,
    onKeyDown: (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" && hasSiblings) {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < KEY_REPEAT_STEP_MIN_MS) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        selectSiblingOffset(-1);
        return;
      }
      if (e.key === "ArrowRight" && hasSiblings) {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < KEY_REPEAT_STEP_MIN_MS) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        selectSiblingOffset(1);
        return;
      }
      if (e.key === "Home" && hasSiblings) {
        e.preventDefault();
        selectSiblingAt(0);
        return;
      }
      if (e.key === "End" && hasSiblings && siblingImages) {
        e.preventDefault();
        selectSiblingAt(siblingImages.length - 1);
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setZoom((z) => stepZoom(z, 1, effectivePercent));
      } else if (e.key === "-") {
        e.preventDefault();
        setZoom((z) => stepZoom(z, -1, effectivePercent));
      } else if (e.key === "0") {
        e.preventDefault();
        resetView();
      } else if (e.key === "1") {
        e.preventDefault();
        setZoom("100");
      } else if (e.key === "r") {
        e.preventDefault();
        setRotation((r) => (r + 90) % 360);
      } else if (e.key === "R") {
        e.preventDefault();
        setRotation((r) => (r + 270) % 360);
      } else if (e.key === "h" || e.key === "H") {
        e.preventDefault();
        setFlipH((v) => !v);
      } else if (e.key === "p" || e.key === "P") {
        e.preventDefault();
        setPixelated((v) => !v);
      } else if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        setBg((prev) => BACKDROPS[(BACKDROPS.indexOf(prev) + 1) % BACKDROPS.length] ?? "surface");
      }
    },
  });

  const openImageActionMenu = useCallback(
    (pt: { x: number; y: number }) => {
      const anchor = imageRootRef.current;
      if (!anchor) return;
      const items: MenuItem[] = [];
      if (onOpenLightbox) {
        items.push({ label: t("preview.openLightbox"), icon: "fullscreen", run: onOpenLightbox });
      }
      if (canCopyImage) {
        items.push({ label: t("media.lightbox.copy"), icon: "copy", run: () => void copyImage("image") });
      }
      if (canCopyOriginalFile) {
        items.push({ label: t("media.copyOriginalImage"), icon: "file", run: () => void copyImage("file") });
      }
      if (isVectorImage) {
        items.push({ label: t("media.copySvgSource"), icon: "code", run: () => void copyImage("svg-source") });
      }
      items.push({ label: t("media.lightbox.download"), icon: "download", run: () => downloadMedia("downloads") });
      if (canSaveAs) {
        items.push({ label: t("media.saveAs"), icon: "download", run: () => downloadMedia("save-as") });
      }
      if (effectiveReveal) {
        items.push({ label: t("ws.reveal"), icon: "folder", run: () => effectiveReveal() });
      }
      if (hasSiblings) {
        items.push(
          { sep: true },
          { label: t("preview.prevImage"), icon: "left", kbd: "←", run: () => selectSiblingOffset(-1) },
          { label: t("preview.nextImage"), icon: "chev", kbd: "→", run: () => selectSiblingOffset(1) },
        );
      }
      items.push(
        { sep: true },
        { label: t("preview.rotateRight"), icon: "rotate", kbd: "R", run: () => setRotation((r) => (r + 90) % 360) },
        {
          label: t("preview.flipH"),
          icon: "compare",
          kbd: "H",
          ...(flipH ? { checked: true } : {}),
          run: () => setFlipH((v) => !v),
        },
        {
          label: t("preview.pixelated"),
          icon: "region",
          kbd: "P",
          ...(pixelated ? { checked: true } : {}),
          run: () => setPixelated((v) => !v),
        },
      );
      if (isTransformed) {
        items.push({ label: t("preview.resetView"), icon: "reset", kbd: "0", run: resetView });
      }
      overlays?.menu(anchor, items, { point: pt });
    },
    [
      canCopyImage,
      canCopyOriginalFile,
      canSaveAs,
      copyImage,
      downloadMedia,
      effectiveReveal,
      flipH,
      hasSiblings,
      isTransformed,
      isVectorImage,
      onOpenLightbox,
      overlays,
      pixelated,
      resetView,
      selectSiblingOffset,
      t,
    ],
  );

  const buildImageMenu = (): MenuItem[] => {
    const zoomChoices: PreviewZoom[] = ["fit", "50", "75", "100", "150", "200", "300"];
    const backdropChoices: ReadonlyArray<readonly [ImageBackdrop, Parameters<typeof t>[0]]> = [
      ["surface", "preview.bgTransparent"],
      ["checker", "preview.bgChecker"],
      ["light", "appearance.light"],
      ["dark", "appearance.dark"],
    ];
    const items: MenuItem[] = [
      ...foldSubmenu(
        t("preview.zoom"),
        "zoom",
        zoomChoices.map((value) => ({
          label: value === "fit" ? t("preview.fit") : `${value}%`,
          checked: value === zoom,
          run: () => setZoom(value),
        })),
      ),
      {
        label: t("preview.rotateRight"),
        icon: "rotate",
        kbd: "R",
        run: () => setRotation((r) => (r + 90) % 360),
      },
      {
        label: t("preview.rotateLeft"),
        icon: "rotateCcw",
        kbd: "⇧R",
        run: () => setRotation((r) => (r + 270) % 360),
      },
      {
        label: t("preview.flipH"),
        icon: "compare",
        kbd: "H",
        checked: flipH,
        run: () => setFlipH((v) => !v),
      },
      {
        label: t("preview.pixelated"),
        icon: "region",
        kbd: "P",
        checked: pixelated,
        run: () => setPixelated((v) => !v),
      },
      ...foldSubmenu(
        t("preview.canvasBg"),
        "sunMoon",
        backdropChoices.map(([value, key]) => ({
          label: t(key),
          checked: bg === value,
          run: () => setBg(value),
        })),
      ),
    ];
    if (isTransformed) {
      items.push({ label: t("preview.resetView"), icon: "reset", kbd: "0", run: resetView });
    }
    if (canCopyImage || canCopyOriginalFile || isVectorImage || !hasHost) {
      items.push({ sep: true });
      if (canCopyImage) {
        items.push({ label: t("media.lightbox.copy"), icon: "copy", run: () => void copyImage("image") });
      }
      if (canCopyOriginalFile) {
        items.push({ label: t("media.copyOriginalImage"), icon: "file", run: () => void copyImage("file") });
      }
      if (isVectorImage) {
        items.push({ label: t("media.copySvgSource"), icon: "code", run: () => void copyImage("svg-source") });
      }
      if (!hasHost) {
        items.push({ label: t("media.lightbox.download"), icon: "download", run: () => downloadMedia("downloads") });
        if (canSaveAs) {
          items.push({ label: t("media.saveAs"), icon: "download", run: () => downloadMedia("save-as") });
        }
      }
    }
    return items;
  };

  usePreviewHeaderMenu("image", kind === "image" && !error && (url || blob) ? buildImageMenu : null);

  if (error && typeof error !== "string") return <PreviewStatus skeletonKind={kind} />;
  if (error) {
    return (
      <PreviewStatus
        error={t(error)}
        retry={retry}
        extraActions={
          blob || streamUrl || localPath || onDownload ? (
            <button type="button" className="btn sm primary" onClick={() => downloadMedia("downloads")}>
              <Icon name="download" cls="sm" />
              {t("preview.download")}
            </button>
          ) : undefined
        }
      />
    );
  }
  if (kind === "image") {
    if (!url && !blob) return <PreviewStatus skeletonKind={kind} />;
    return (
      <div
        ref={imageRootRef}
        className="preview-body"
        data-media-kind="image"
        tabIndex={-1}
        aria-busy={loading || undefined}
      >
        <PreviewHeaderControls standaloneMenu={buildImageMenu}>
          {hasSiblings && siblingImages ? (
            <div className="preview-inline-pager">
              <button
                type="button"
                className="ibtn sm"
                data-tip={`${t("preview.prevImage")} (←)`}
                aria-label={t("preview.prevImage")}
                aria-keyshortcuts="ArrowLeft"
                onPointerEnter={() => prevSiblingPath && onPrefetchSibling?.(prevSiblingPath)}
                onFocus={() => prevSiblingPath && onPrefetchSibling?.(prevSiblingPath)}
                {...prevHold.bind}
              >
                <Icon name="chev" cls="sm preview-prev" />
              </button>
              <span className="preview-sibling-count num" data-loading={loading ? "true" : undefined}>
                <span>
                  {siblingIndex + 1} / {siblingImages.length}
                </span>
                <span className="spin preview-sibling-spin" aria-hidden="true" />
              </span>
              <button
                type="button"
                className="ibtn sm"
                data-tip={`${t("preview.nextImage")} (→)`}
                aria-label={t("preview.nextImage")}
                aria-keyshortcuts="ArrowRight"
                onPointerEnter={() => nextSiblingPath && onPrefetchSibling?.(nextSiblingPath)}
                onFocus={() => nextSiblingPath && onPrefetchSibling?.(nextSiblingPath)}
                {...nextHold.bind}
              >
                <Icon name="chev" cls="sm" />
              </button>
            </div>
          ) : null}
          {onOpenLightbox ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("preview.openLightbox")}
              aria-label={t("preview.openLightbox")}
              onClick={onOpenLightbox}
            >
              <Icon name="fullscreen" cls="sm" />
            </button>
          ) : null}
        </PreviewHeaderControls>

        <div
          className="preview-image-stage-wrap"
          data-pixelated={pixelated ? "true" : undefined}
          onPointerDownCapture={() => {
            if (imageRootRef.current && !imageRootRef.current.contains(document.activeElement)) {
              imageRootRef.current.focus({ preventScroll: true });
            }
          }}
        >
          <ImageStage
            src={url ?? ""}
            alt={name}
            imageKey={activeDisplayedKey}
            isVector={mime === "image/svg+xml" || /\.svg$/i.test(name)}
            zoom={zoom}
            rotation={rotation}
            flipH={flipH}
            pixelated={pixelated}
            bg={bg}
            resetToken={resetToken}
            transitionDirection={slideDir}
            onZoomChange={setZoom}
            onNaturalSize={setNatural}
            onFitPercentChange={setFitPercent}
            onEffectivePercentChange={setLivePercent}
            onGestureScaleChange={setGestureScale}
            onSwipe={
              hasSiblings
                ? (dir) => {
                    if (platform && ui) triggerHaptic(platform, ui, "selection");
                    selectSiblingOffset(dir);
                  }
                : undefined
            }
            onLongPress={openImageActionMenu}
            onContextMenu={openImageActionMenu}
            onLongPressHaptic={() => {
              if (platform && ui) triggerHaptic(platform, ui, "medium");
            }}
            onError={() => setError("preview.imageError")}
          />
          {natural || effectivePercent !== undefined ? (
            <output className="preview-stage-hud num">
              {natural ? (
                <span>
                  {natural.width} × {natural.height}
                </span>
              ) : null}
              {natural && effectivePercent !== undefined ? (
                <span className="preview-hud-dot" aria-hidden="true" />
              ) : null}
              {effectivePercent !== undefined ? <span>{effectivePercent}%</span> : null}
            </output>
          ) : null}
        </div>
      </div>
    );
  }

  if (!url) return <PreviewStatus skeletonKind={kind} />;

  const openRateMenu = (anchor: HTMLElement) => {
    overlays?.menu(
      anchor,
      PLAYBACK_RATES.map((r) => ({
        label: `${r}×`,
        checked: rate === r,
        run: () => setRate(r),
      })),
    );
  };

  const handleMediaWaiting = () => {
    if (bufferTimerRef.current !== null || scrubbing || mediaRef.current?.paused) return;
    bufferTimerRef.current = setTimeout(() => {
      bufferTimerRef.current = null;
      const media = mediaRef.current;
      if (media && !media.paused && !media.ended && media.readyState < 3) setBuffering(true);
    }, BUFFER_BADGE_DELAY_MS);
  };

  const handleMediaReady = (media: HTMLMediaElement) => {
    if (bufferTimerRef.current !== null) {
      clearTimeout(bufferTimerRef.current);
      bufferTimerRef.current = null;
    }
    setBuffering(false);
    setReady(true);
    if (Number.isFinite(media.duration) && media.duration > 0) setDuration(media.duration);
    setBuffered(readBufferedRanges(media));
  };

  const handleVideoKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
    const key = e.key;
    if (key === "Escape" && videoPanel) {
      e.preventDefault();
      setVideoPanel(null);
      return;
    }
    if (key === " " && e.target instanceof HTMLButtonElement) return;
    if (key === " " || key === "k" || key === "K") {
      e.preventDefault();
      togglePlay(true);
    } else if (key === "ArrowLeft") {
      e.preventDefault();
      stepBy(-5);
    } else if (key === "ArrowRight") {
      e.preventDefault();
      stepBy(5);
    } else if (key === "j" || key === "J") {
      e.preventDefault();
      stepBy(-10);
    } else if (key === "l" || key === "L") {
      e.preventDefault();
      stepBy(10);
    } else if (key === ",") {
      e.preventDefault();
      stepBy(-FRAME_STEP_SEC, true);
    } else if (key === ".") {
      e.preventDefault();
      stepBy(FRAME_STEP_SEC, true);
    } else if (key === "m" || key === "M") {
      if (hasAudioTrack !== false) {
        e.preventDefault();
        toggleMute(true);
      }
    } else if (key === "f" || key === "F") {
      e.preventDefault();
      if (!e.repeat) toggleFullscreen();
    } else if (key === "p" || key === "P") {
      if (canPip && ready && !e.repeat) {
        e.preventDefault();
        void togglePip();
      }
    } else if (key >= "0" && key <= "9" && duration > 0) {
      e.preventDefault();
      seekTo((Number(key) / 10) * duration);
    }
  };

  if (kind === "video") {
    const pending = !ready && !posterUrl && !released && !playing;
    return (
      <div className="preview-body" data-media-kind="video" aria-busy={pending || buffering}>
        <div className="preview-scroll preview-media preview-media-video">
          <section
            ref={videoShellRef}
            className={`preview-video-shell${isFullscreen ? " is-fullscreen" : ""}`}
            data-ready={ready || posterUrl ? "true" : "false"}
            data-playing={playing ? "true" : "false"}
            aria-label={name}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: focusable media player region for keyboard shortcuts
            tabIndex={0}
            onKeyDown={handleVideoKeyDown}
          >
            {/* biome-ignore lint/a11y/useMediaCaption: preview displays the supplied local media with its native tracks */}
            <video
              ref={bindMedia}
              className="preview-video-el"
              aria-label={name}
              disableRemotePlayback={parts?.managed}
              src={mediaSource}
              poster={posterUrl}
              playsInline
              preload="metadata"
              onClick={() => {
                if (videoPanel) setVideoPanel(null);
                else togglePlay(true);
              }}
              onDoubleClick={toggleFullscreen}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                restoreMediaTime(v);
                probeVideoAudio(v);
                if (Number.isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
                setBuffered(readBufferedRanges(v));
                if (v.readyState >= 1) setReady(true);
              }}
              onLoadedData={(e) => {
                probeVideoAudio(e.currentTarget);
                handleMediaReady(e.currentTarget);
              }}
              onCanPlay={(e) => handleMediaReady(e.currentTarget)}
              onProgress={(e) => setBuffered(readBufferedRanges(e.currentTarget))}
              onTimeUpdate={(e) => {
                if (hasAudioTrack === null) probeVideoAudio(e.currentTarget);
                if (!scrubbing) setCurrentTime(e.currentTarget.currentTime);
              }}
              onSeeking={(e) => {
                setShowCover(false);
                setCurrentTime(e.currentTarget.currentTime);
              }}
              onPlay={() => {
                setShowCover(false);
                setPlaying(true);
              }}
              onPause={() => {
                if (bufferTimerRef.current !== null) {
                  clearTimeout(bufferTimerRef.current);
                  bufferTimerRef.current = null;
                }
                setBuffering(false);
                setPlaying(false);
              }}
              onEnded={() => {
                if (bufferTimerRef.current !== null) {
                  clearTimeout(bufferTimerRef.current);
                  bufferTimerRef.current = null;
                }
                setBuffering(false);
                setPlaying(false);
              }}
              onWaiting={handleMediaWaiting}
              onPlaying={(e) => handleMediaReady(e.currentTarget)}
            />

            {transfer && onDownload ? (
              <VideoDownload transfer={transfer} fullscreen={isFullscreen} save={onDownload} />
            ) : null}
            {modeError ? (
              <div className="preview-video-status-pill" role="status">
                {t(modeError)}
              </div>
            ) : pending || buffering ? (
              <VideoLoadingStatus buffering={!pending && buffering} />
            ) : showCover && !playing && !scrubbing && !isFullscreen ? (
              <button
                type="button"
                className="preview-video-center-play"
                aria-label={t("preview.play")}
                onClick={() => {
                  videoShellRef.current?.focus({ preventScroll: true });
                  togglePlay(false);
                }}
              >
                <Icon name="play" />
              </button>
            ) : null}

            {flashBadge && !buffering && !pending ? (
              <div key={flashBadge.id} className="preview-video-flash" aria-hidden="true">
                <Icon name={flashBadge.icon} />
                {flashBadge.text ? <span>{flashBadge.text}</span> : null}
              </div>
            ) : null}

            <div className="preview-video-hud">
              <div className="preview-video-controls" data-panel={videoPanel}>
                <div className="preview-video-group">
                  <button
                    type="button"
                    className="preview-hud-btn is-primary"
                    aria-label={t(playing ? "preview.pause" : "preview.play")}
                    data-tip={t(playing ? "preview.pause" : "preview.play")}
                    onClick={() => togglePlay(false)}
                  >
                    <Icon name={playing ? "pause" : "play"} cls="sm" />
                  </button>
                  <span className="preview-video-time num" data-duration={formatMediaTime(duration)}>
                    <span>{formatMediaTime(currentTime)}</span>
                  </span>
                </div>
                <MediaScrubber
                  currentTime={currentTime}
                  duration={duration}
                  buffered={buffered}
                  onSeek={seekTo}
                  onScrubStateChange={(active, cancelled) => {
                    setScrubbing(active);
                    const media = mediaRef.current;
                    if (!media) return;
                    if (active) {
                      resumeAfterScrub.current = !media.paused && !media.ended;
                      if (resumeAfterScrub.current) media.pause();
                    } else {
                      if (
                        !cancelled &&
                        resumeAfterScrub.current &&
                        !tabHidden &&
                        !document.hidden &&
                        !media.ended &&
                        media.currentTime < media.duration
                      ) {
                        void media.play().catch(() => {});
                      }
                      resumeAfterScrub.current = false;
                    }
                  }}
                  preview={videoPreview}
                  variant="video"
                />

                <span className="preview-video-time preview-video-total num">{formatMediaTime(duration)}</span>
                <div className="preview-video-group preview-video-sound">
                  {hasAudioTrack !== false ? (
                    <>
                      <button
                        type="button"
                        className="preview-hud-btn"
                        aria-label={t(muted || volume === 0 ? "preview.unmute" : "preview.mute")}
                        data-tip={t(muted || volume === 0 ? "preview.unmute" : "preview.mute")}
                        onClick={() => toggleMute(false)}
                      >
                        <Icon name={muted || volume === 0 ? "mute" : "volume"} cls="sm" />
                      </button>
                      <input
                        type="range"
                        className="preview-vol-slider"
                        aria-label={t("preview.volume")}
                        min={0}
                        max={1}
                        step={0.02}
                        value={muted ? 0 : volume}
                        onChange={(e) => {
                          const next = Number(e.currentTarget.value);
                          setVolume(next);
                          setMuted(next === 0);
                        }}
                      />
                    </>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="preview-hud-btn preview-video-more"
                  aria-label={t("common.more")}
                  aria-expanded={videoPanel !== null}
                  onClick={() => setVideoPanel(videoPanel ? null : "more")}
                >
                  <Icon name="more" cls="sm" />
                </button>
                <button
                  type="button"
                  className="preview-hud-btn"
                  aria-label={t(isFullscreen ? "preview.exitFullscreen" : "preview.fullscreen")}
                  data-tip={t(isFullscreen ? "preview.exitFullscreen" : "preview.fullscreen")}
                  onClick={toggleFullscreen}
                >
                  <Icon name={isFullscreen ? "fullscreenExit" : "fullscreen"} cls="sm" />
                </button>
                <div className="preview-video-group preview-video-extra">
                  <button
                    type="button"
                    className="preview-hud-pill num"
                    aria-label={`${t("preview.playbackSpeed")}: ${rate}×`}
                    aria-expanded={videoPanel === "speed"}
                    data-tip={t("preview.playbackSpeed")}
                    onClick={() => setVideoPanel(videoPanel === "speed" ? null : "speed")}
                  >
                    {rate}×
                  </button>

                  <button
                    type="button"
                    className="preview-hud-btn preview-hud-step"
                    aria-label={t("preview.prevFrame")}
                    data-tip={t("preview.prevFrame")}
                    onClick={() => stepBy(-FRAME_STEP_SEC, true)}
                  >
                    <Icon name="chev" cls="xs preview-prev" />
                  </button>
                  <button
                    type="button"
                    className="preview-hud-btn preview-hud-step"
                    aria-label={t("preview.nextFrame")}
                    data-tip={t("preview.nextFrame")}
                    onClick={() => stepBy(FRAME_STEP_SEC, true)}
                  >
                    <Icon name="chev" cls="xs" />
                  </button>
                  <button
                    type="button"
                    className="preview-hud-btn"
                    aria-pressed={loop}
                    aria-label={t("preview.loop")}
                    data-tip={t("preview.loop")}
                    onClick={() => setLoop((v) => !v)}
                  >
                    <Icon name="reload" cls="sm" />
                  </button>
                  {canCopyFrame ? (
                    <button
                      type="button"
                      className="preview-hud-btn"
                      disabled={!ready}
                      aria-label={t("preview.captureFrame")}
                      data-tip={t("preview.captureFrame")}
                      onClick={() => void captureVideoFrame()}
                    >
                      <Icon name="camera" cls="sm" />
                    </button>
                  ) : null}
                  {canPip ? (
                    <button
                      type="button"
                      className="preview-hud-btn"
                      aria-pressed={isPip}
                      disabled={!ready}
                      aria-label={t("preview.pip")}
                      data-tip={t("preview.pip")}
                      onClick={() => void togglePip()}
                    >
                      <Icon name="pip" cls="sm" />
                    </button>
                  ) : null}
                </div>
                {videoPanel === "speed" ? (
                  <fieldset className="preview-video-rates" aria-label={t("preview.playbackSpeed")}>
                    {PLAYBACK_RATES.map((r) => (
                      <button
                        key={r}
                        className="preview-hud-btn num"
                        type="button"
                        aria-pressed={rate === r}
                        onClick={() => {
                          setRate(r);
                          setVideoPanel(null);
                          videoShellRef.current?.focus({ preventScroll: true });
                        }}
                      >
                        {r}×
                      </button>
                    ))}
                  </fieldset>
                ) : null}
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  // Audio player: Ramulus concentric acoustic card (zero redundant top toolbar)
  return (
    <div className="preview-body">
      <div className="preview-scroll preview-media">
        <div className="preview-audio-card" data-playing={playing ? "true" : "false"}>
          <div className="preview-audio-emblem" aria-hidden="true">
            <div className="preview-audio-bars">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          </div>

          <div className="preview-audio-meta">
            <div className="preview-audio-title">{name}</div>
            <div className="preview-audio-sub num">
              {byteSize !== null ? <span>{formatImageBytes(byteSize)}</span> : null}
              {duration > 0 ? (
                <>
                  {byteSize !== null ? <span className="preview-hud-dot" aria-hidden="true" /> : null}
                  <span>{formatMediaTime(duration)}</span>
                </>
              ) : null}
              {buffering ? <span className="spin" role="status" aria-label={t("preview.buffering")} /> : null}
            </div>
          </div>

          <div className="preview-audio-scrub-wrap">
            <MediaScrubber
              currentTime={currentTime}
              duration={duration}
              buffered={buffered}
              onSeek={seekTo}
              onScrubStateChange={setScrubbing}
              variant="audio"
            />
            <div className="preview-audio-times num">
              <span>{formatMediaTime(currentTime)}</span>
              <span>{formatMediaTime(duration)}</span>
            </div>
          </div>

          <div className="preview-audio-controls">
            <button
              type="button"
              className="ibtn sm"
              aria-pressed={loop}
              aria-label={t("preview.loop")}
              data-tip={t("preview.loop")}
              onClick={() => setLoop((v) => !v)}
            >
              <Icon name="reload" cls="sm" />
            </button>
            <button
              type="button"
              className="btn xs ghost num"
              aria-label={t("preview.seekBack")}
              data-tip={t("preview.seekBack")}
              onClick={() => stepBy(-10)}
            >
              -10s
            </button>
            <button
              type="button"
              className="preview-audio-play"
              aria-label={t(playing ? "preview.pause" : "preview.play")}
              data-tip={t(playing ? "preview.pause" : "preview.play")}
              onClick={() => togglePlay(false)}
            >
              <Icon name={playing ? "pause" : "play"} />
            </button>
            <button
              type="button"
              className="btn xs ghost num"
              aria-label={t("preview.seekForward")}
              data-tip={t("preview.seekForward")}
              onClick={() => stepBy(10)}
            >
              +10s
            </button>
            <button
              type="button"
              className="btn xs ghost num"
              aria-label={`${t("preview.playbackSpeed")}: ${rate}×`}
              aria-haspopup="menu"
              data-tip={t("preview.playbackSpeed")}
              onClick={(e) => openRateMenu(e.currentTarget)}
            >
              {rate}×
            </button>
          </div>

          <div className="preview-audio-vol-row">
            <button
              type="button"
              className="ibtn sm"
              aria-label={t(muted || volume === 0 ? "preview.unmute" : "preview.mute")}
              data-tip={t(muted || volume === 0 ? "preview.unmute" : "preview.mute")}
              onClick={() => toggleMute(false)}
            >
              <Icon name={muted || volume === 0 ? "mute" : "volume"} cls="sm" />
            </button>
            <input
              type="range"
              className="preview-vol-slider is-audio"
              aria-label={t("preview.volume")}
              min={0}
              max={1}
              step={0.02}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const next = Number(e.currentTarget.value);
                setVolume(next);
                setMuted(next === 0);
              }}
            />
            {compact && !hasHost ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("preview.download")}
                data-tip={t("preview.download")}
                onClick={(ev) => downloadMedia(ev.altKey && canSaveAs ? "save-as" : "downloads")}
              >
                <Icon name="download" cls="sm" />
              </button>
            ) : null}
          </div>

          {/* biome-ignore lint/a11y/useMediaCaption: preview displays the supplied local media with its native tracks */}
          <audio
            ref={bindMedia}
            className="preview-audio-native"
            aria-label={name}
            src={mediaSource}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const a = e.currentTarget;
              restoreMediaTime(a);
              if (Number.isFinite(a.duration) && a.duration > 0) setDuration(a.duration);
              setBuffered(readBufferedRanges(a));
            }}
            onLoadedData={(e) => handleMediaReady(e.currentTarget)}
            onCanPlay={(e) => handleMediaReady(e.currentTarget)}
            onProgress={(e) => setBuffered(readBufferedRanges(e.currentTarget))}
            onTimeUpdate={(e) => {
              if (!scrubbing) setCurrentTime(e.currentTarget.currentTime);
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onWaiting={handleMediaWaiting}
            onPlaying={(e) => handleMediaReady(e.currentTarget)}
          />
        </div>
      </div>
    </div>
  );
}
