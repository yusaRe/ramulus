// Lazy-loaded Studio Gallery ImageLightbox modal overlay (kept out of initial boot bundle).
// Full-viewport Studio Gallery ImageLightbox overlay:
// palette- & appearance-adaptive frosted studio stage, macOS traffic-light clearance & window drag,
// seamless thumb -> P0 full-res upgrade, pixel-hugging studio mat (auto/checker/light/dark),
// floating Tier-4 glass chrome, live zoom/pan/clockwise rotate, spring copy feedback,
// download, reveal file, quote to composer, keyboard shortcuts, and touch swipe / pull-dismiss.
import {
  type CSSProperties,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode, WorkbenchPlatform } from "../../platform.ts";
import { triggerHaptic, useDeviceEnvironment } from "../../shell/environment.ts";
import { canAnimateStage } from "../../shell/stage-motion.ts";
import { resolveShortcutEvent } from "../../state/shortcuts.ts";
import { UiContext } from "../../state/ui-store.ts";
import { motionTime } from "../../ui/gesture-motion.ts";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useHoldRepeat } from "../../ui/use-hold-repeat.ts";
import { CopyActionButton, type PreviewZoom, stepZoom, useCopyFeedback } from "../preview/Controls.tsx";
import type { ImageSelection, LightboxImageItem } from "./ImageLightbox.tsx";
import { ImageStage } from "./ImageStage.tsx";
import { isUrlDecoded, markUrlDecoded, predecodeImageUrl } from "./image-decode-cache.ts";
import { formatAspectRatio, formatImageBytes, type ImageBackdrop, type ImageSlideDirection } from "./image-format.ts";
import { imageOriginTransform } from "./image-origin.ts";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaImage,
  decodeDataUrlToBlob,
  isSvgMedia,
  resolveDownloadFilename,
  saveMediaFile,
} from "./media-actions.ts";
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, isSvgBlob, prepareImageBlobForImg } from "./svg-utils.ts";
import { usePreviewBackdrop } from "./use-preview-backdrop.ts";

const BG_OPTIONS = [
  { value: "surface", key: "media.lightbox.bgAuto" },
  { value: "checker", key: "media.lightbox.bgChecker" },
  { value: "light", key: "media.lightbox.bgLight" },
  { value: "dark", key: "media.lightbox.bgDark" },
] as const satisfies readonly { value: ImageBackdrop; key: string }[];

const BG_CYCLE: readonly ImageBackdrop[] = BG_OPTIONS.map((o) => o.value);
const CLOSE_ANIMATION_MS = 140;
const KEY_REPEAT_STEP_MIN_MS = 85;

const KNOWN_FORMAT_EXTS = new Set(["SVG", "PNG", "JPG", "JPEG", "WEBP", "GIF", "AVIF", "ICO", "BMP", "HEIC", "TIFF"]);

function inferImageFormat(name: string, mime?: string | null): string | null {
  const cleanName = name.split(/[?#]/, 1)[0] ?? "";
  const dot = cleanName.lastIndexOf(".");
  if (dot > 0 && dot < cleanName.length - 1) {
    const ext = cleanName.slice(dot + 1).toUpperCase();
    if (KNOWN_FORMAT_EXTS.has(ext)) return ext === "JPEG" ? "JPG" : ext;
  }
  if (mime) {
    const lower = mime.toLowerCase();
    if (lower.includes("svg")) return "SVG";
    if (lower.includes("png")) return "PNG";
    if (lower.includes("jpeg") || lower.includes("jpg")) return "JPG";
    if (lower.includes("webp")) return "WEBP";
    if (lower.includes("gif")) return "GIF";
    if (lower.includes("avif")) return "AVIF";
  }
  return null;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function ImageLightboxModal({
  items,
  index,
  hasTrafficLights,
  draggableTitleBar,
  platform,
  onSelect,
  onClose,
}: {
  items: [LightboxImageItem, ...LightboxImageItem[]];
  index: number;
  hasTrafficLights: boolean;
  draggableTitleBar: boolean;
  platform?:
    | (Pick<WorkbenchPlatform, "device"> &
        Partial<Pick<WorkbenchPlatform, "kind" | "haptics" | "browser" | "revealPath">>)
    | undefined;
  onSelect: (selection: ImageSelection) => void;
  onClose: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const { os } = useDeviceEnvironment();
  const revealLabel = t(os === "macos" ? "sysPerm.drag.revealFinder" : "ws.reveal");
  const ui = useContext(UiContext);
  const item = items[index] ?? items[0];
  const [zoom, setZoom] = useState<PreviewZoom>("fit");
  const [fitPercent, setFitPercent] = useState<number | undefined>(undefined);
  const [effectivePercent, setEffectivePercent] = useState<number | undefined>(undefined);
  const [gestureScale, setGestureScale] = useState(1);
  const [resetToken, setResetToken] = useState(0);
  const [rotationTurns, setRotationTurns] = useState(0);
  const [bg, setBg] = useState<ImageBackdrop>("surface");
  const [pixelated, setPixelated] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(
    item.width && item.height ? { width: item.width, height: item.height } : null,
  );
  const loadedBlobsRef = useRef(new Map<LightboxImageItem, { blob: Blob; url: string }>());
  const loadedRawBlobsRef = useRef(new WeakMap<LightboxImageItem, Blob>());
  const warmLeasesRef = useRef(new Map<LightboxImageItem, string>());
  const [busyAction, setBusyAction] = useState<"copy" | "download" | null>(null);
  const [media, setMedia] = useState<{ item: LightboxImageItem; blob?: Blob; url?: string; failed?: boolean } | null>(
    () => {
      const warmUrl = item.blob && mediaUrlPool.peekBlob("lightbox", item.id, item.blob);
      if (warmUrl && item.blob && (isUrlDecoded(warmUrl) || !item.previewUrl)) {
        return { item, blob: item.blob, url: warmUrl };
      }
      return null;
    },
  );
  const [retrySeq, setRetrySeq] = useState(0);
  const [warmThumbSeq, setWarmThumbSeq] = useState(0);
  const [pullY, setPullY] = useState(0);
  const [closing, setClosing] = useState(false);
  const pendingDirRef = useRef<ImageSlideDirection>(0);
  const [trackedIndex, setTrackedIndex] = useState(index);
  const [slideDir, setSlideDir] = useState<ImageSlideDirection>(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const activeThumbRef = useRef<HTMLButtonElement>(null);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastKeyRepeatAtRef = useRef(0);
  const { copied, markCopied } = useCopyFeedback(item.id);
  const initialSlide = useRef(item);
  const entry = useRef<Animation | null>(null);
  const opened = useRef(false);
  const enterFromThumbnail = useCallback(
    (mat: HTMLElement) => {
      if (opened.current || closingRef.current) return;
      opened.current = true;
      if (!item.thumbnail || item !== initialSlide.current || !canAnimateStage()) return;
      const stage = mat.closest<HTMLElement>(".preview-image");
      if (!stage) return;
      const transform = imageOriginTransform(stage, mat, item.thumbnail);
      if (!transform) return;
      const style = getComputedStyle(stage);
      entry.current = stage.animate([{ transform }, { transform: "none" }], {
        duration: motionTime(style, "--motion-sheet", 300),
        easing: style.getPropertyValue("--ease-expo").trim() || "ease-out",
      });
    },
    [item],
  );
  useLayoutEffect(() => {
    if (item !== initialSlide.current) return;
    return () => entry.current?.cancel();
  }, [item]);

  // Synchronously lock directional transition cue on the exact render `index` changes.
  if (trackedIndex !== index) {
    const prevIdx = trackedIndex;
    setTrackedIndex(index);
    setRetrySeq(0);
    const explicit = pendingDirRef.current;
    pendingDirRef.current = 0;
    const nextDir: ImageSlideDirection = explicit !== 0 ? explicit : index > prevIdx ? 1 : index < prevIdx ? -1 : 0;
    setSlideDir(nextDir);
  }
  const galleryItems = useMemo(() => new Set(items), [items]);
  const keyedItems = useMemo(() => {
    const seen = new Map<string, number>();
    return items.map((entry, pos) => {
      const count = (seen.get(entry.id) ?? 0) + 1;
      seen.set(entry.id, count);
      return { key: count === 1 ? entry.id : `${entry.id}#${count}`, entry, pos };
    });
  }, [items]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (prefersReducedMotion()) {
      onClose();
      return;
    }
    const stage = dialogRef.current?.querySelector<HTMLElement>(
      '.preview-image[data-fit="true"]:not([data-transitioning])',
    );
    const mat = stage?.querySelector<HTMLElement>('.preview-image-mat[data-loaded="true"]');
    let duration = CLOSE_ANIMATION_MS;
    if (item.thumbnail && stage && mat && canAnimateStage()) {
      const from = getComputedStyle(stage).transform;
      entry.current?.cancel();
      const transform = imageOriginTransform(stage, mat, item.thumbnail);
      if (transform) {
        const style = getComputedStyle(stage);
        duration = motionTime(style, "--motion-sheet-exit", 220);
        stage.animate([{ transform: from }, { transform }], {
          duration,
          easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
          fill: "forwards",
        });
      }
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, duration);
  }, [item, onClose]);
  const backdrop = usePreviewBackdrop(requestClose);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      for (const leasedUrl of warmLeasesRef.current.values()) {
        mediaUrlPool.release(leasedUrl);
      }
      warmLeasesRef.current.clear();
    },
    [],
  );

  useEffect(
    () =>
      mediaUrlPool.onDrop((url) => {
        for (const [slide, cached] of loadedBlobsRef.current) {
          if (cached.url !== url) continue;
          loadedBlobsRef.current.delete(slide);
          loadedRawBlobsRef.current.delete(slide);
          setWarmThumbSeq((previous) => previous + 1);
        }
      }),
    [],
  );

  // Focus trap and restore focus on close.
  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      prevFocus?.focus({ preventScroll: true });
    };
  }, []);

  // Mirror open/gallery state onto `document.body` so toasts lift above the lightbox dock
  // without registering a global `body:has(> .img-lightbox)` Blink invalidation observer.
  useEffect(() => {
    const mode = items.length > 1 ? "gallery" : "open";
    document.body.dataset.imgLightbox = mode;
    return () => {
      if (document.body.dataset.imgLightbox === mode) {
        delete document.body.dataset.imgLightbox;
      }
    };
  }, [items.length]);

  // Keep active gallery thumbnail centered in filmstrip.
  useEffect(() => {
    if (items.length <= 1 || index < 0 || index >= items.length) return;
    activeThumbRef.current?.scrollIntoView?.({
      block: "nearest",
      inline: "center",
      behavior: prefersReducedMotion() ? "instant" : "smooth",
    });
  }, [index, items.length]);

  useLayoutEffect(() => {
    setZoom("fit");
    setFitPercent(undefined);
    setEffectivePercent(undefined);
    setGestureScale(1);
    setRotationTurns(0);
    setPullY(0);
    setNatural(item.width && item.height ? { width: item.width, height: item.height } : null);
    // Warm pool lookup: flipping back to a recently viewed or prefetched slide renders on Frame 0 with zero flash.
    const cachedBlob = loadedBlobsRef.current.get(item)?.blob;
    const warmUrl = cachedBlob ? mediaUrlPool.peekBlob("lightbox", item.id, cachedBlob) : null;
    if (cachedBlob && warmUrl && (isUrlDecoded(warmUrl) || !item.previewUrl)) {
      setMedia({ item, blob: cachedBlob, url: warmUrl });
    } else if (item.blob) {
      const fastBlob = getPreparedImageBlobSync(item.blob);
      const pooledForBlob = fastBlob ? mediaUrlPool.peekBlob("lightbox", item.id, fastBlob) : null;
      if (fastBlob && pooledForBlob && (isUrlDecoded(pooledForBlob) || !item.previewUrl)) {
        loadedBlobsRef.current.set(item, { blob: fastBlob, url: pooledForBlob });
        setMedia({ item, blob: fastBlob, url: pooledForBlob });
      } else {
        setMedia(null);
      }
    } else {
      setMedia(null);
    }
  }, [item]);

  // Tie the full-resolution result to its slide, lease via mediaUrlPool (30s grace),
  // and pre-decode offscreen before swapping so thumbnail -> full-res never flickers.
  useEffect(() => {
    if (!item.blob && !item.rawBlob && !item.loadFull && !item.loadRawFull) return;
    const cached = retrySeq === 0 ? loadedBlobsRef.current.get(item) : undefined;
    const cachedBlob = cached && mediaUrlPool.peekBlob("lightbox", item.id, cached.blob) ? cached.blob : null;
    if (cachedBlob && cached && isUrlDecoded(cached.url)) {
      const warmUrl = mediaUrlPool.acquire("lightbox", item.id, cachedBlob);
      setMedia({ item, blob: cachedBlob, url: warmUrl });
      return () => {
        mediaUrlPool.release(warmUrl);
      };
    }
    const ac = new AbortController();
    let acquiredUrl: string | undefined;
    const load = async () => {
      try {
        const rawSource =
          item.rawBlob ??
          (cachedBlob ? loadedRawBlobsRef.current.get(item) : await item.loadRawFull?.(ac.signal, retrySeq > 0));
        const blob = rawSource ?? cachedBlob ?? item.blob ?? (await item.loadFull?.(ac.signal));
        if (!blob || ac.signal.aborted) return;
        const prepared =
          getPreparedImageBlobSync(blob) ??
          (isSvgBlob(blob) ? await prepareImageBlobForImg(blob).catch(() => blob) : blob);
        if (ac.signal.aborted) return;
        acquiredUrl = mediaUrlPool.acquire("lightbox", item.id, prepared);
        const pre = new Image();
        pre.src = acquiredUrl;
        try {
          await pre.decode?.();
        } catch (err) {
          // Safari can reject decode() for an otherwise displayable image.
          // A failed decode with no pixels must not displace the thumbnail.
          if (!pre.naturalWidth) throw err;
        }
        if (ac.signal.aborted || !mediaUrlPool.isLeased(acquiredUrl)) return;
        markUrlDecoded(
          acquiredUrl,
          pre.naturalWidth > 0 && pre.naturalHeight > 0 ? { width: pre.naturalWidth, height: pre.naturalHeight } : null,
        );
        if (rawSource || !item.loadRawFull) loadedRawBlobsRef.current.set(item, blob);
        loadedBlobsRef.current.set(item, { blob: prepared, url: acquiredUrl });
        setMedia({ item, blob: prepared, url: acquiredUrl });
        setWarmThumbSeq((n) => n + 1);
      } catch {
        if (!ac.signal.aborted) {
          loadedBlobsRef.current.delete(item);
          loadedRawBlobsRef.current.delete(item);
          setMedia({ item, failed: true });
        }
      }
    };
    void load();
    return () => {
      ac.abort();
      if (acquiredUrl) mediaUrlPool.release(acquiredUrl);
    };
  }, [item, retrySeq]);

  // Low-priority P2 prefetch + offscreen pre-decode of adjacent gallery slides (skipped on Save-Data networks).
  useEffect(() => {
    const nav = globalThis.navigator as (Navigator & { connection?: { saveData?: boolean } }) | undefined;
    const neighborIndices = new Set([(index + 1) % items.length, (index - 1 + items.length) % items.length]);
    neighborIndices.delete(index);
    if (nav?.connection?.saveData) neighborIndices.clear();
    const neighbors = new Set(Array.from(neighborIndices, (position) => items[position]));
    for (const [entry, url] of warmLeasesRef.current) {
      if (neighbors.has(entry)) continue;
      const hasPreview = entry.previewUrl && entry.previewUrl !== url;
      if (!entry.blob && (!hasPreview || !entry.loadFull) && galleryItems.has(entry)) continue;
      mediaUrlPool.release(url);
      warmLeasesRef.current.delete(entry);
    }
    if (!neighborIndices.size) return;
    const ac = new AbortController();

    const retainNeighbor = (neighbor: LightboxImageItem, blob: Blob) => {
      const previous = warmLeasesRef.current.get(neighbor);
      const url = mediaUrlPool.acquire("lightbox", neighbor.id, blob);
      warmLeasesRef.current.set(neighbor, url);
      if (previous) mediaUrlPool.release(previous);
      loadedBlobsRef.current.set(neighbor, { blob, url });
      return url;
    };

    const warmNeighborBlob = async (neighbor: LightboxImageItem, rawBlob: Blob) => {
      if (ac.signal.aborted) return;
      const prepared =
        getPreparedImageBlobSync(rawBlob) ??
        (isSvgBlob(rawBlob) ? await prepareImageBlobForImg(rawBlob).catch(() => rawBlob) : rawBlob);
      if (ac.signal.aborted) return;
      const nextUrl = retainNeighbor(neighbor, prepared);
      await predecodeImageUrl(nextUrl, ac.signal);
      if (!ac.signal.aborted) setWarmThumbSeq((n) => n + 1);
    };

    for (const ni of neighborIndices) {
      const neighbor = items[ni];
      if (!neighbor) continue;
      if (neighbor.previewUrl) {
        void predecodeImageUrl(neighbor.previewUrl, ac.signal);
      }
      const cached = loadedBlobsRef.current.get(neighbor);
      if (cached && mediaUrlPool.peekBlob("lightbox", neighbor.id, cached.blob)) {
        if (warmLeasesRef.current.get(neighbor) !== cached.url) retainNeighbor(neighbor, cached.blob);
        continue;
      }
      if (neighbor.blob) {
        void warmNeighborBlob(neighbor, neighbor.blob);
      } else if (neighbor.prefetch) {
        void Promise.resolve(neighbor.prefetch(ac.signal))
          .then((maybeBlob) => {
            if (maybeBlob instanceof Blob) {
              return warmNeighborBlob(neighbor, maybeBlob);
            }
            return undefined;
          })
          .catch(() => {});
      }
    }
    return () => ac.abort();
  }, [index, items, galleryItems]);

  const step = useCallback(
    (dir: -1 | 1) => {
      if (items.length <= 1 || closingRef.current) return;
      pendingDirRef.current = dir;
      onSelect((current) => (current + dir + items.length) % items.length);
    },
    [items.length, onSelect],
  );

  const selectIndex = useCallback(
    (target: number) => {
      if (items.length <= 1 || closingRef.current || target === index) return;
      pendingDirRef.current = target > index ? 1 : -1;
      onSelect(target);
    },
    [index, items.length, onSelect],
  );

  const resetToFit = useCallback(() => {
    setZoom("fit");
    setResetToken((n) => n + 1);
  }, []);

  const applyPresetZoom = useCallback((next: PreviewZoom) => {
    setZoom((prev) => {
      if (prev === next) setResetToken((n) => n + 1);
      return next;
    });
  }, []);

  const currentPct = effectivePercent ?? (zoom === "fit" ? fitPercent : Number(zoom));

  const handleZoomOut = useCallback(() => {
    applyPresetZoom(stepZoom("fit", -1, currentPct ?? 100));
  }, [applyPresetZoom, currentPct]);

  const handleZoomIn = useCallback(() => {
    applyPresetZoom(stepZoom("fit", 1, currentPct ?? 100));
  }, [applyPresetZoom, currentPct]);

  const baseFitPct = fitPercent ?? 100;
  const isAtFit =
    zoom === "fit" &&
    Math.abs(gestureScale - 1) <= 0.02 &&
    (effectivePercent === undefined || Math.abs(effectivePercent - baseFitPct) <= 1);
  const isZoomed = !isAtFit;

  const handleToggleZoom = useCallback(() => {
    if (isZoomed) {
      resetToFit();
      return;
    }
    // If the fitted image is already ~100%, jump cleanly to 200% so clicking the zoom pill always gives clear feedback.
    applyPresetZoom(fitPercent !== undefined && fitPercent >= 95 ? "200" : "100");
  }, [applyPresetZoom, fitPercent, isZoomed, resetToFit]);

  const prevHold = useHoldRepeat({
    disabled: items.length <= 1,
    onStep: () => step(-1),
    haptic: () => triggerHaptic(platform, ui ?? undefined, "selection"),
  });

  const nextHold = useHoldRepeat({
    disabled: items.length <= 1,
    onStep: () => step(1),
    haptic: () => triggerHaptic(platform, ui ?? undefined, "selection"),
  });

  const zoomOutHold = useHoldRepeat({
    disabled: zoom === "50" && (currentPct ?? 50) <= 50,
    onStep: handleZoomOut,
    haptic: () => triggerHaptic(platform, ui ?? undefined, "selection"),
  });

  const zoomInHold = useHoldRepeat({
    disabled: zoom === "300" && (currentPct ?? 300) >= 300,
    onStep: handleZoomIn,
    haptic: () => triggerHaptic(platform, ui ?? undefined, "selection"),
  });

  // Global keyboard shortcuts & focus trap while Lightbox is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      // Yield to any open overlay menu (e.g. long-press / context menu) so Escape/Arrows control it first.
      if (overlays.hasOverlay()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        requestClose();
        return;
      }
      const hasModifier = e.metaKey || e.ctrlKey || e.altKey;
      if (e.key === "Tab" && !hasModifier && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (first && last) {
          if (e.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "SELECT" || target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      const action = resolveShortcutEvent(e, ui?.getState().prefs.shortcuts, { scopes: ["tabs"] });
      if ((!hasModifier && e.key === "ArrowLeft") || action === "prev-tab") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < KEY_REPEAT_STEP_MIN_MS) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        step(-1);
        return;
      }
      if ((!hasModifier && e.key === "ArrowRight") || action === "next-tab") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < KEY_REPEAT_STEP_MIN_MS) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        step(1);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === "c" && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          void handleCopyRef.current("auto");
          return;
        }
        if (lower === "s") {
          e.preventDefault();
          e.stopPropagation();
          void handleDownloadRef.current(e.shiftKey && canSaveAsNatively(platform) ? "save-as" : "downloads");
          return;
        }
      }
      if (hasModifier) return;
      if (e.key === "Home" && items.length > 1) {
        e.preventDefault();
        e.stopPropagation();
        selectIndex(0);
        return;
      }
      if (e.key === "End" && items.length > 1) {
        e.preventDefault();
        e.stopPropagation();
        selectIndex(items.length - 1);
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        resetToFit();
      } else if (e.key === "1") {
        e.preventDefault();
        applyPresetZoom("100");
      } else if (e.key.toLowerCase() === "r") {
        e.preventDefault();
        setRotationTurns((n) => n + (e.shiftKey ? -1 : 1));
      } else if (e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPixelated((v) => !v);
      } else if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        setBg((cur) => BG_CYCLE[(BG_CYCLE.indexOf(cur) + 1) % BG_CYCLE.length] ?? cur);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    applyPresetZoom,
    handleZoomIn,
    handleZoomOut,
    items.length,
    overlays,
    platform,
    requestClose,
    resetToFit,
    selectIndex,
    step,
    ui,
  ]);

  const currentMedia = media?.item === item ? media : null;
  const fullBlob = currentMedia?.blob ?? item.blob;
  const rawFullBlob = item.rawBlob ?? loadedRawBlobsRef.current.get(item) ?? null;
  const loadingFull = Boolean(!currentMedia && (item.loadFull || item.loadRawFull || item.blob || item.rawBlob));
  const displaySrc = currentMedia?.url ?? item.previewUrl ?? "";
  const effectiveSize = rawFullBlob?.size ?? fullBlob?.size ?? item.size ?? null;
  const effectiveMime = item.mime ?? rawFullBlob?.type ?? fullBlob?.type ?? null;
  const downloadFilename = useMemo(
    () =>
      resolveDownloadFilename({
        fileName: item.fileName,
        name: item.name,
        sourcePath: item.sourcePath,
        mime: effectiveMime,
        url: item.previewUrl,
        fallbackBase: "image",
      }),
    [effectiveMime, item.fileName, item.name, item.previewUrl, item.sourcePath],
  );
  const formatBadge = useMemo(
    () => inferImageFormat(downloadFilename || item.name, effectiveMime),
    [downloadFilename, effectiveMime, item.name],
  );
  const isSvg = formatBadge === "SVG" || isSvgMedia(effectiveMime, downloadFilename);
  const normalizedDeg = (((rotationTurns % 4) + 4) % 4) * 90;
  const isGallery = items.length > 1;
  const revealHandler =
    item.onReveal ??
    (item.localPath && platform?.revealPath ? () => platform.revealPath?.(item.localPath as string) : undefined);

  const zoomLabel = isAtFit
    ? t("media.lightbox.fitShort")
    : effectivePercent !== undefined
      ? `${effectivePercent}%`
      : zoom !== "fit"
        ? `${zoom}%`
        : `${Math.round(baseFitPct * gestureScale)}%`;

  const zoomTip = isZoomed
    ? `${t("media.lightbox.fit")} (0)`
    : fitPercent !== undefined && fitPercent >= 95
      ? `${t("media.lightbox.zoomIn")} (200%)`
      : `${t("media.lightbox.actualSize")} (1)`;

  // Do not advertise the thumbnail dimensions as the original, or move
  // the zoom controls as that smaller image is replaced.
  const dimensions = loadingFull
    ? item.width && item.height
      ? { width: item.width, height: item.height }
      : null
    : natural;
  const dimText = dimensions ? `${dimensions.width} × ${dimensions.height}` : "";
  const ratioText = dimensions ? formatAspectRatio(dimensions.width, dimensions.height) : "";
  const sizeText = effectiveSize ? formatImageBytes(effectiveSize) : "";
  const hasMeta = Boolean(dimText || sizeText);
  const loadingOriginal = loadingFull && Boolean(displaySrc);
  const pendingMeta = loadingOriginal ? (
    <span className="img-lb-pending-meta" role="status" aria-label={t("file.loading")}>
      <span className="spin" aria-hidden="true" />
    </span>
  ) : null;

  // Always prefer unmodified full-resolution bytes; wait for `loadRawFull` / `loadFull` instead of
  // silently copying or saving a low-resolution thumbnail or LQIP while the full image is loading.
  const ensureRawBlob = useCallback(async (): Promise<Blob | null> => {
    const cachedRaw = item.rawBlob ?? loadedRawBlobsRef.current.get(item);
    if (cachedRaw) return cachedRaw;
    if (item.loadRawFull) {
      const ac = new AbortController();
      const loaded = await item.loadRawFull(ac.signal);
      loadedRawBlobsRef.current.set(item, loaded);
      return loaded;
    }
    if (fullBlob) return fullBlob;
    if (item.loadFull) {
      const ac = new AbortController();
      const loaded = await item.loadFull(ac.signal);
      loadedRawBlobsRef.current.set(item, loaded);
      return loaded;
    }
    if (displaySrc) {
      if (displaySrc.startsWith("data:")) {
        const decoded = decodeDataUrlToBlob(displaySrc);
        if (decoded) return decoded;
      }
      const res = await fetch(displaySrc);
      if (res.ok) return res.blob();
    }
    return null;
  }, [displaySrc, fullBlob, item]);

  const handleCopy = useCallback(
    async (mode: "auto" | "image" | "file" | "svg-source" = "auto") => {
      if (busyAction === "copy") return;
      setBusyAction("copy");
      try {
        const ok = await copyMediaImage({
          mode,
          filename: downloadFilename,
          mimeType: effectiveMime,
          localPath: item.localPath,
          loadStreamUrl: item.loadStreamUrl,
          blob: rawFullBlob ?? (!item.loadRawFull ? fullBlob : null),
          displayBlob: fullBlob,
          loadBlob: ensureRawBlob,
          platform,
          overlays,
          t,
        });
        if (ok) {
          triggerHaptic(platform, ui ?? undefined, "light");
          markCopied();
        }
      } finally {
        setBusyAction((cur) => (cur === "copy" ? null : cur));
      }
    },
    [
      busyAction,
      downloadFilename,
      effectiveMime,
      ensureRawBlob,
      fullBlob,
      item.loadRawFull,
      item.loadStreamUrl,
      item.localPath,
      markCopied,
      overlays,
      platform,
      rawFullBlob,
      t,
      ui,
    ],
  );

  const handleDownload = useCallback(
    async (mode: SaveClientFileMode = "downloads") => {
      if (busyAction === "download") return;
      setBusyAction("download");
      try {
        const directUrlOnly =
          !item.loadRawFull &&
          !item.loadFull &&
          !rawFullBlob &&
          !fullBlob &&
          Boolean(displaySrc) &&
          Boolean(platform?.device?.saveFile);
        await saveMediaFile({
          filename: downloadFilename,
          mimeType: effectiveMime,
          mode,
          localPath: item.localPath,
          loadStreamUrl: item.loadStreamUrl,
          blob: rawFullBlob ?? (!item.loadRawFull ? fullBlob : null),
          loadBlob: directUrlOnly ? undefined : ensureRawBlob,
          url: !item.loadRawFull && !item.loadFull ? displaySrc || null : null,
          platform,
          overlays,
          t,
        });
      } finally {
        setBusyAction((cur) => (cur === "download" ? null : cur));
      }
    },
    [
      busyAction,
      displaySrc,
      downloadFilename,
      effectiveMime,
      ensureRawBlob,
      fullBlob,
      item.loadFull,
      item.loadRawFull,
      item.loadStreamUrl,
      item.localPath,
      overlays,
      platform,
      rawFullBlob,
      t,
    ],
  );

  const handleCopyRef = useRef(handleCopy);
  handleCopyRef.current = handleCopy;
  const handleDownloadRef = useRef(handleDownload);
  handleDownloadRef.current = handleDownload;

  const openLightboxMenu = (pt: { x: number; y: number }) => {
    const anchor = dialogRef.current;
    if (!anchor) return;
    const isMac =
      typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
    const mod = isMac ? "⌘" : "Ctrl+";
    const menuItems: MenuItem[] = [
      { label: t("media.lightbox.copy"), icon: "copy", kbd: `${mod}C`, run: () => void handleCopy("image") },
    ];
    if (canCopyFileNatively(platform)) {
      menuItems.push({
        label: t("media.copyOriginalImage"),
        icon: "file",
        run: () => void handleCopy("file"),
      });
    }
    if (isSvg) {
      menuItems.push({
        label: t("media.copySvgSource"),
        icon: "code",
        run: () => void handleCopy("svg-source"),
      });
    }
    menuItems.push({
      label: t("media.lightbox.download"),
      icon: "download",
      kbd: `${mod}S`,
      run: () => void handleDownload("downloads"),
    });
    if (canSaveAsNatively(platform)) {
      menuItems.push({
        label: t("media.saveAs"),
        icon: "download",
        kbd: `${isMac ? "⇧⌘S" : "Ctrl+Shift+S"}`,
        run: () => void handleDownload("save-as"),
      });
    }
    if (revealHandler) {
      menuItems.push({
        label: revealLabel,
        icon: "folder",
        run: () => revealHandler(),
      });
    }
    if (item.onQuote) {
      menuItems.push({
        label: t("media.lightbox.quote"),
        icon: "reply",
        run: () => {
          item.onQuote?.();
          requestClose();
        },
      });
    }
    if (item.onLocate) {
      menuItems.push({
        label: t("media.lightbox.locate"),
        icon: "file",
        run: () => {
          requestClose();
          item.onLocate?.();
        },
      });
    }
    if (isGallery) {
      menuItems.push(
        { sep: true },
        { label: t("media.lightbox.prev"), icon: "left", kbd: "←", run: () => step(-1) },
        { label: t("media.lightbox.next"), icon: "chev", kbd: "→", run: () => step(1) },
      );
    }
    menuItems.push(
      { sep: true },
      {
        label: isZoomed ? t("media.lightbox.fit") : t("media.lightbox.actualSize"),
        icon: "reset",
        kbd: isZoomed ? "0" : "1",
        run: handleToggleZoom,
      },
      { label: t("media.lightbox.rotate"), icon: "rotate", kbd: "R", run: () => setRotationTurns((n) => n + 1) },
      {
        label: t("preview.pixelated"),
        icon: "region",
        kbd: "P",
        ...(pixelated ? { checked: true } : {}),
        run: () => setPixelated((v) => !v),
      },
    );
    overlays.menu(anchor, menuItems, { point: pt });
  };

  const pullAlpha = pullY > 0 ? Math.max(0.28, 1 - pullY / 260) : 1;
  const rootStyle = pullY > 0 ? ({ "--lb-veil-opacity": pullAlpha } as CSSProperties) : undefined;

  const showFullError = Boolean(currentMedia?.failed);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={`img-lightbox${closing ? " is-closing" : ""}`}
      data-lights={hasTrafficLights ? "on" : "off"}
      data-drag={draggableTitleBar ? "on" : "off"}
      data-gallery={isGallery ? "true" : "false"}
      data-has-error={showFullError ? "true" : undefined}
      data-pulling={pullY > 0 ? "true" : undefined}
      style={rootStyle}
      onPointerDownCapture={(event) => backdrop.press(event.button === 0)}
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !overlays.hasOverlay()) requestClose();
      }}
    >
      <button type="button" className="img-lb-backdrop" aria-label={t("media.lightbox.close")} onClick={requestClose} />

      <header className="img-lb-header">
        <div className="img-lb-id" title={item.sourcePath ?? item.name} aria-live={isGallery ? "polite" : undefined}>
          {formatBadge ? <span className="img-lb-ext mono">{formatBadge}</span> : null}
          <span className="img-lb-name ell">{item.name}</span>
          {isGallery ? (
            <span className="img-lb-count num">
              {index + 1} / {items.length}
            </span>
          ) : null}
        </div>

        <div className="img-lb-top-r">
          <div className="img-lb-actions">
            {item.onQuote ? (
              <button
                type="button"
                className="img-lb-pill-btn"
                aria-label={t("media.lightbox.quote")}
                data-tip={t("media.lightbox.quote")}
                onClick={() => {
                  item.onQuote?.();
                  requestClose();
                }}
              >
                <Icon name="reply" cls="sm" />
                <span className="img-lb-pill-lbl">{t("media.lightbox.quote")}</span>
              </button>
            ) : null}
            {item.onLocate ? (
              <button
                type="button"
                className="img-lb-btn"
                aria-label={t("media.lightbox.locate")}
                data-tip={t("media.lightbox.locate")}
                onClick={() => {
                  requestClose();
                  item.onLocate?.();
                }}
              >
                <Icon name="file" cls="sm" />
              </button>
            ) : null}
            {revealHandler ? (
              <button
                type="button"
                className="img-lb-btn"
                aria-label={revealLabel}
                data-tip={revealLabel}
                onClick={() => revealHandler()}
              >
                <Icon name="revealFolder" cls="sm" />
              </button>
            ) : null}
            <CopyActionButton
              copied={copied}
              disabled={busyAction === "copy"}
              label={t("media.lightbox.copy")}
              copiedLabel={t("media.lightbox.copied")}
              cls="img-lb-btn"
              onClick={() => void handleCopy("auto")}
            />
            <button
              type="button"
              className="img-lb-btn"
              disabled={busyAction === "download"}
              aria-label={t("media.lightbox.download")}
              data-tip={t("media.lightbox.download")}
              onClick={(ev) => void handleDownload(ev.altKey && canSaveAsNatively(platform) ? "save-as" : "downloads")}
            >
              {busyAction === "download" ? <span className="spin" /> : <Icon name="download" cls="sm" />}
            </button>
          </div>
          <button
            type="button"
            className="img-lb-close"
            aria-label={t("media.lightbox.close")}
            data-tip={`${t("media.lightbox.close")} (Esc)`}
            onClick={requestClose}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      </header>

      {showFullError ? (
        <div className="img-lb-error-wrap">
          <div className="img-lb-error" role="status">
            <Icon name="info" cls="xs" />
            <span>{t("media.fullLoadFailed")}</span>
            <button
              type="button"
              className="img-lb-retry-btn"
              onClick={() => {
                setMedia(null);
                setRetrySeq((n) => n + 1);
              }}
            >
              {t("media.retry")}
            </button>
          </div>
        </div>
      ) : null}

      <div className="img-lb-body" aria-busy={loadingFull} data-thumbnail={!!item.thumbnail || undefined}>
        {loadingFull && !displaySrc ? (
          <div className="img-lb-wait" role="status" aria-label={t("file.loading")}>
            <span className="spin" aria-hidden="true" />
          </div>
        ) : null}
        {isGallery ? (
          <button
            type="button"
            className="img-lb-nav is-prev"
            aria-label={t("media.lightbox.prev")}
            aria-keyshortcuts="ArrowLeft"
            data-tip={`${t("media.lightbox.prev")} (←)`}
            {...prevHold.bind}
          >
            <Icon name="left" />
          </button>
        ) : null}
        <ImageStage
          src={displaySrc}
          fallbackSrc={item.previewUrl}
          alt={item.name}
          imageKey={`${item.id}:${index}`}
          retryToken={!item.loadFull && !item.loadRawFull ? retrySeq : 0}
          failed={showFullError}
          isVector={formatBadge === "SVG" || (fullBlob ? isSvgBlob(fullBlob) : undefined)}
          expectedSize={loadingFull && item.width && item.height ? { width: item.width, height: item.height } : null}
          zoom={zoom}
          rotation={rotationTurns * 90}
          bg={bg}
          pixelated={pixelated}
          variant="lightbox"
          resetToken={resetToken}
          transitionDirection={slideDir}
          onZoomChange={setZoom}
          onNaturalSize={setNatural}
          onFitted={enterFromThumbnail}
          onFitPercentChange={setFitPercent}
          onEffectivePercentChange={setEffectivePercent}
          onGestureScaleChange={setGestureScale}
          onPullProgress={setPullY}
          onBackdropClick={backdrop.dismiss}
          onError={() => {
            if (!loadingFull && displaySrc && !currentMedia?.failed) {
              loadedBlobsRef.current.delete(item);
              loadedRawBlobsRef.current.delete(item);
              setMedia({ item, failed: true });
            }
          }}
          onSwipe={
            isGallery
              ? (dir) => {
                  triggerHaptic(platform, ui ?? undefined, "selection");
                  step(dir);
                }
              : undefined
          }
          onPullDismiss={requestClose}
          onLongPress={openLightboxMenu}
          onContextMenu={openLightboxMenu}
          onLongPressHaptic={() => triggerHaptic(platform, ui ?? undefined, "medium")}
        />
        {isGallery ? (
          <button
            type="button"
            className="img-lb-nav is-next"
            aria-label={t("media.lightbox.next")}
            aria-keyshortcuts="ArrowRight"
            data-tip={`${t("media.lightbox.next")} (→)`}
            {...nextHold.bind}
          >
            <Icon name="chev" />
          </button>
        ) : null}
      </div>

      <div className="img-lb-dock-wrap">
        {isGallery ? (
          <div className="img-lb-strip-wrap">
            <div
              className="img-lb-strip"
              role="tablist"
              aria-label={t("media.lightbox.thumbnails")}
              data-warm-seq={warmThumbSeq}
            >
              {keyedItems.map(({ key: thumbKey, entry, pos }) => {
                const thumbUrl = entry.previewUrl ?? mediaUrlPool.peek("lightbox", entry.id);
                return (
                  <button
                    key={thumbKey}
                    ref={pos === index ? activeThumbRef : undefined}
                    type="button"
                    role="tab"
                    aria-selected={pos === index}
                    aria-label={entry.name}
                    className={`img-lb-thumb${pos === index ? " is-on is-active" : ""}`}
                    onClick={() => selectIndex(pos)}
                  >
                    {thumbUrl ? (
                      <img
                        key={thumbUrl}
                        src={thumbUrl}
                        alt=""
                        loading="lazy"
                        onError={(event) => {
                          event.currentTarget.hidden = true;
                        }}
                      />
                    ) : null}
                    <span className="num">{pos + 1}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="img-lb-meta-pill num" aria-hidden="true">
          {hasMeta ? (
            <>
              {dimText}
              {dimText && sizeText ? " · " : ""}
              {sizeText}
            </>
          ) : (
            pendingMeta
          )}
        </div>

        <div className="img-lb-dock" role="toolbar" aria-label={t("media.lightbox.controls")}>
          <div className="img-lb-group">
            <button
              type="button"
              className="img-lb-btn"
              aria-label={t("media.lightbox.zoomOut")}
              data-tip={`${t("media.lightbox.zoomOut")} (-)`}
              disabled={zoom === "50" && (currentPct ?? 50) <= 50}
              {...zoomOutHold.bind}
            >
              <Icon name="minus" cls="sm" />
            </button>
            <button
              type="button"
              className={`img-lb-zoom-pill num${isZoomed ? " is-zoomed" : ""}`}
              aria-label={zoomTip}
              data-tip={zoomTip}
              onClick={handleToggleZoom}
            >
              {zoomLabel}
            </button>
            <button
              type="button"
              className="img-lb-btn"
              aria-label={t("media.lightbox.zoomIn")}
              data-tip={`${t("media.lightbox.zoomIn")} (+)`}
              disabled={zoom === "300" && (currentPct ?? 300) >= 300}
              {...zoomInHold.bind}
            >
              <Icon name="plus" cls="sm" />
            </button>
          </div>

          <span className="img-lb-sep" aria-hidden="true" />

          <button
            type="button"
            className={`img-lb-btn img-lb-rot-btn${normalizedDeg !== 0 ? " is-active" : ""}`}
            aria-label={t("media.lightbox.rotate")}
            data-tip={`${t("media.lightbox.rotate")} (R)`}
            onClick={() => setRotationTurns((n) => n + 1)}
          >
            <Icon name="rotate" cls="sm" />
            {normalizedDeg !== 0 ? <span className="img-lb-rot-deg num">{normalizedDeg}°</span> : null}
          </button>

          <button
            type="button"
            className={`img-lb-btn img-lb-pixel-btn${pixelated ? " is-active" : ""}`}
            aria-pressed={pixelated}
            aria-label={t("preview.pixelated")}
            aria-keyshortcuts="p"
            data-tip={`${t("preview.pixelated")} (P)`}
            onClick={() => setPixelated((v) => !v)}
          >
            <svg className="i sm" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="4" y="4" width="6.5" height="6.5" rx="1.2" />
              <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2" />
              <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2" />
              <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2" />
            </svg>
          </button>

          <span className="img-lb-sep" aria-hidden="true" />

          <fieldset className="img-lb-bg-group" aria-label={t("media.lightbox.bg")}>
            {BG_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="img-lb-bg-btn"
                data-swatch={opt.value}
                aria-pressed={bg === opt.value}
                aria-label={t(opt.key)}
                data-tip={`${t(opt.key)} (B)`}
                onClick={() => setBg(opt.value)}
              >
                <span className="img-lb-swatch" aria-hidden="true" />
              </button>
            ))}
          </fieldset>

          {hasMeta || loadingFull ? (
            <>
              <span className="img-lb-sep img-lb-meta-sep" aria-hidden="true" />
              <div className="img-lb-meta num">
                {!hasMeta ? pendingMeta : null}
                {dimText ? <span>{dimText}</span> : null}
                {ratioText ? <span className="img-lb-meta-ratio">· {ratioText}</span> : null}
                {sizeText ? <span>{dimText ? `· ${sizeText}` : sizeText}</span> : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
