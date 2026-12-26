// High-performance virtualized PDF viewer with HTTP Range streaming, continuous & single-page modes,
// LRU rendered page bitmap cache with zero-spinner progressive zoom/resize, smooth trackpad pinch preview,
// concurrency-bounded priority render & thumbnail queues, deferred TextLayer, CSS.highlights search, and paper tint.
import { observeElementOffset, useVirtualizer } from "@tanstack/react-virtual";
import {
  GlobalWorkerOptions,
  getDocument,
  PasswordResponses,
  PDFDataRangeTransport,
  type PDFDocumentProxy,
  type PDFPageProxy,
  TextLayer,
} from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "pdfjs-dist/web/pdf_viewer.css";
import {
  type CSSProperties,
  memo,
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
import { saveClientFile } from "../../platform-io.ts";
import { ShellContext, useFormTier, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../../shell/resize-phase.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { useViewportZoomPan } from "../../ui/use-viewport-zoom-pan.ts";
import { useWheelSwipe } from "../../ui/use-wheel-swipe.ts";
import { getFileViewState, setFileViewState } from "../model/file-sessions.ts";
import { usePageHidden } from "../use-now.ts";
import {
  observeNonZeroElementRect,
  PreviewPager,
  PreviewStatus,
  type PreviewZoom,
  PreviewZoomSelect,
  triggerBlobDownload,
} from "./Controls.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu, usePreviewHeaderState } from "./header-slot.tsx";
import { PdfAssets } from "./pdf-assets.ts";
import { type CachedPageBitmap, PdfBitmapCache } from "./pdf-bitmap-cache.ts";
import { usePreviewKeyboard } from "./use-preview-keyboard.ts";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const PDF_FIND_HIGHLIGHT_NAME = "ramulus-pdf-find";
const PDF_FIND_ACTIVE_NAME = "ramulus-pdf-find-active";

interface PasswordRequest {
  submit(value: string): void;
  incorrect: boolean;
}

interface OutlineNode {
  id: string;
  title: string;
  pageNumber: number | null;
  level: number;
}

type PdfLayoutMode = "continuous" | "single";
type WorkspaceFile = { ws: string; path: string };
type PdfPaperTint = "original" | "sepia" | "dark";
type PdfSidebarTab = "thumbs" | "outline";

const PAGE_CACHE_LIMIT = 18;
const THUMB_CACHE_LIMIT = 48;
const PAGE_GAP_PX = 20;
const PAGE_INSET_PX = 20;
const READING_LINE = 0.42;
const TEXT_LAYER_DELAY_MS = 110;
const MAX_CONCURRENT_RENDERS = 2;
const MAX_CONCURRENT_THUMBS = 1;
const MIN_CONTINUOUS_SCALE = 0.35;
const MAX_CONTINUOUS_SCALE = 3.5;

const docBitmapCache = new PdfBitmapCache(96 * 1024 * 1024, PAGE_CACHE_LIMIT);
const docThumbCache = new WeakMap<PDFDocumentProxy, Map<string, string>>();
const docTextCache = new WeakMap<PDFDocumentProxy, Map<number, string>>();

/** Returns the closest cached bitmap for `(pageNumber, rotation)` at any scale so zooming never flashes blank/spinners. */
function findNearestCachedBitmap(
  doc: PDFDocumentProxy,
  pageNumber: number,
  rotation: number,
  targetScaleBucket: number,
): CachedPageBitmap | undefined {
  const store = docBitmapCache.entries(doc);
  if (!store) return undefined;
  const prefix = `${pageNumber}:`;
  const suffix = `:${rotation}`;
  let best: CachedPageBitmap | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [k, entry] of store) {
    if (!k.startsWith(prefix) || !k.endsWith(suffix)) continue;
    if (entry.bitmap.width <= 0 || entry.bitmap.height <= 0) continue;
    const mid = Number(k.slice(prefix.length, k.length - suffix.length));
    const dist = Number.isFinite(mid) ? Math.abs(mid - targetScaleBucket) : Number.POSITIVE_INFINITY;
    if (dist < bestDist) {
      bestDist = dist;
      best = entry;
    }
  }
  return best;
}

function getThumbStore(doc: PDFDocumentProxy): Map<string, string> {
  let store = docThumbCache.get(doc);
  if (!store) {
    store = new Map();
    docThumbCache.set(doc, store);
  }
  return store;
}

function writeCachedThumb(doc: PDFDocumentProxy, key: string, url: string): void {
  const store = getThumbStore(doc);
  if (store.has(key)) store.delete(key);
  store.set(key, url);
  while (store.size > THUMB_CACHE_LIMIT) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    const evictedUrl = store.get(oldestKey);
    store.delete(oldestKey);
    if (evictedUrl?.startsWith("blob:")) URL.revokeObjectURL(evictedUrl);
  }
}

function releaseDocThumbs(doc: PDFDocumentProxy): void {
  const store = docThumbCache.get(doc);
  if (!store) return;
  for (const url of store.values()) {
    if (url.startsWith("blob:")) URL.revokeObjectURL(url);
  }
  store.clear();
}

function applyPdfSearchHighlights(root: HTMLElement | null, needle: string, activePage: number): void {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  if (!root || !needle) {
    registry.delete(PDF_FIND_HIGHLIGHT_NAME);
    registry.delete(PDF_FIND_ACTIVE_NAME);
    return;
  }
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const lowerNeedle = needle.toLowerCase();
  const layers = root.querySelectorAll<HTMLElement>(".preview-pdf-sheet .textLayer");
  for (const layer of layers) {
    const sheet = layer.closest<HTMLElement>(".preview-pdf-sheet");
    const isActivePage = Number(sheet?.dataset.page) === activePage;
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    let cur = walker.nextNode();
    while (cur && allRanges.length < 600) {
      const node = cur as Text;
      const raw = node.nodeValue;
      if (raw && raw.length >= lowerNeedle.length) {
        const lower = raw.toLowerCase();
        let idx = lower.indexOf(lowerNeedle);
        while (idx !== -1 && allRanges.length < 600) {
          const range = document.createRange();
          try {
            range.setStart(node, idx);
            range.setEnd(node, idx + lowerNeedle.length);
            allRanges.push(range);
            if (isActivePage) activeRanges.push(range);
          } catch {}
          idx = lower.indexOf(lowerNeedle, idx + lowerNeedle.length);
        }
      }
      cur = walker.nextNode();
    }
  }
  if (allRanges.length) registry.set(PDF_FIND_HIGHLIGHT_NAME, new HighlightCtor(...allRanges));
  else registry.delete(PDF_FIND_HIGHLIGHT_NAME);
  if (activeRanges.length) registry.set(PDF_FIND_ACTIVE_NAME, new HighlightCtor(...activeRanges));
  else registry.delete(PDF_FIND_ACTIVE_NAME);
}

function clearPdfSearchHighlights(): void {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  if (!registry) return;
  registry.delete(PDF_FIND_HIGHLIGHT_NAME);
  registry.delete(PDF_FIND_ACTIVE_NAME);
}

function getTextStore(doc: PDFDocumentProxy): Map<number, string> {
  let store = docTextCache.get(doc);
  if (!store) {
    store = new Map();
    docTextCache.set(doc, store);
  }
  return store;
}

interface RenderJob {
  pageNumber: number;
  run: () => Promise<void>;
  cancelled: boolean;
}

class PdfRenderScheduler {
  private paused = false;

  get isPaused() {
    return this.paused;
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    if (!paused) this.drain();
  }

  private active = 0;
  private thumbActive = 0;
  private queue: RenderJob[] = [];
  private thumbQueue: RenderJob[] = [];
  private priorityPage = 1;

  setPriorityPage(page: number) {
    this.priorityPage = page;
  }

  enqueue(pageNumber: number, run: () => Promise<void>): () => void {
    const job: RenderJob = { pageNumber, run, cancelled: false };
    this.queue.push(job);
    this.drain();
    return () => {
      job.cancelled = true;
      const idx = this.queue.indexOf(job);
      if (idx >= 0) this.queue.splice(idx, 1);
    };
  }

  /** Low-priority thumbnail queue: runs at most 1 thumbnail at a time and yields whenever main pages are rendering. */
  enqueueThumb(pageNumber: number, run: () => Promise<void>): () => void {
    const job: RenderJob = { pageNumber, run, cancelled: false };
    this.thumbQueue.push(job);
    this.drain();
    return () => {
      job.cancelled = true;
      const idx = this.thumbQueue.indexOf(job);
      if (idx >= 0) this.thumbQueue.splice(idx, 1);
    };
  }

  private pickClosest(list: RenderJob[]): RenderJob | undefined {
    const first = list[0];
    if (!first) return undefined;
    let bestIdx = 0;
    let bestDist = Math.abs(first.pageNumber - this.priorityPage);
    for (let i = 1; i < list.length; i++) {
      const job = list[i];
      if (!job) continue;
      const dist = Math.abs(job.pageNumber - this.priorityPage);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return list.splice(bestIdx, 1)[0];
  }

  private drain() {
    if (this.paused) return;
    while (this.active < MAX_CONCURRENT_RENDERS && this.queue.length > 0) {
      const job = this.pickClosest(this.queue);
      if (!job || job.cancelled) continue;
      this.active++;
      void job
        .run()
        .catch(() => {})
        .finally(() => {
          this.active--;
          this.drain();
        });
    }
    while (
      this.active === 0 &&
      this.queue.length === 0 &&
      this.thumbActive < MAX_CONCURRENT_THUMBS &&
      this.thumbQueue.length > 0
    ) {
      const job = this.pickClosest(this.thumbQueue);
      if (!job || job.cancelled) continue;
      this.thumbActive++;
      void job
        .run()
        .catch(() => {})
        .finally(() => {
          this.thumbActive--;
          this.drain();
        });
    }
  }
}

export type PdfRangeReader = (
  range: { start: number; end: number },
  signal: AbortSignal,
) => Promise<{ bytes: Uint8Array; totalSize: number }>;

class CallbackPdfRangeTransport extends PDFDataRangeTransport {
  private readonly reader: PdfRangeReader;
  private readonly onFailure: ((err: unknown) => void) | undefined;
  private readonly controllers = new Set<AbortController>();
  private aborted = false;

  constructor(length: number, reader: PdfRangeReader, onFailure?: (err: unknown) => void) {
    super(length, null, false);
    this.reader = reader;
    this.onFailure = onFailure;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.aborted) return;
    const ac = new AbortController();
    this.controllers.add(ac);
    const inclusiveEnd = Math.max(begin, end - 1);
    void this.reader({ start: begin, end: inclusiveEnd }, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted && !this.aborted) this.onDataRange(begin, res.bytes);
      })
      .catch((err) => {
        if (ac.signal.aborted || this.aborted) return;
        this.abort();
        this.onFailure?.(err);
      })
      .finally(() => {
        this.controllers.delete(ac);
      });
  }

  override abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    for (const ac of this.controllers) ac.abort();
    this.controllers.clear();
    super.abort();
  }
}

export default function PdfPreview({
  file,
  workspaceFile,
  streamUrl,
  streamSize,
  readRange,
  name = "document.pdf",
  retry,
  onDownload,
  keyboardActive,
}: {
  file?: Blob | null | undefined;
  workspaceFile?: WorkspaceFile | undefined;
  streamUrl?: string | null | undefined;
  streamSize?: number | null | undefined;
  readRange?: PdfRangeReader | undefined;
  name?: string;
  retry?: (() => void) | undefined;
  onDownload?: (() => void) | undefined;
  keyboardActive?: boolean | undefined;
}) {
  const t = useT();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [password, setPassword] = useState<PasswordRequest | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    let loading: ReturnType<typeof getDocument> | undefined;
    let loadedDoc: PDFDocumentProxy | null = null;
    setDoc(null);
    setFailed(false);
    setPassword(null);

    const openTask = async () => {
      if (streamUrl) {
        loading = getDocument({
          url: streamUrl,
          rangeChunkSize: 256 * 1024,
          disableAutoFetch: true,
          disableStream: false,
          BinaryDataFactory: PdfAssets,
          maxImageSize: 24_000_000,
          enableXfa: false,
        });
      } else if (readRange && streamSize && streamSize > 0) {
        const range = new CallbackPdfRangeTransport(streamSize, readRange, () => {
          if (!current) return;
          setFailed(true);
          void loading?.destroy().catch(() => {});
        });
        loading = getDocument({
          range,
          rangeChunkSize: 256 * 1024,
          disableAutoFetch: true,
          disableStream: true,
          useWorkerFetch: false,
          BinaryDataFactory: PdfAssets,
          maxImageSize: 24_000_000,
          enableXfa: false,
        });
      } else if (file) {
        const data = await file.arrayBuffer();
        if (!current) return;
        loading = getDocument({
          data,
          useWorkerFetch: false,
          BinaryDataFactory: PdfAssets,
          maxImageSize: 24_000_000,
          enableXfa: false,
        });
      } else {
        return;
      }
      if (!current || !loading) return;
      loading.onPassword = (submit: (value: string) => void, reason: number) => {
        if (current) setPassword({ submit, incorrect: reason === PasswordResponses.INCORRECT_PASSWORD });
      };
      const pdf = await loading.promise;
      if (current) {
        loadedDoc = pdf;
        setDoc(pdf);
      } else {
        void loading.destroy().catch(() => {});
      }
    };

    void openTask().catch(() => {
      if (current) setFailed(true);
    });
    return () => {
      current = false;
      if (loadedDoc) {
        docBitmapCache.clear(loadedDoc);
        releaseDocThumbs(loadedDoc);
      }
      void loading?.destroy().catch(() => {});
    };
  }, [file, readRange, streamSize, streamUrl]);

  if (failed) return <PreviewStatus error={t("preview.pdfError")} retry={retry} />;
  if (doc) {
    return (
      <PdfReader
        doc={doc}
        workspaceFile={workspaceFile}
        file={file}
        streamUrl={streamUrl}
        name={name}
        onDownload={onDownload}
        keyboardActive={keyboardActive}
      />
    );
  }
  if (password)
    return (
      <form
        className="preview-password"
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("pdfPassword");
          if (typeof value !== "string") return;
          setPassword(null);
          password.submit(value);
        }}
      >
        <label>
          {t("preview.pdfPassword")}
          <input className="input" type="password" name="pdfPassword" autoComplete="off" required />
        </label>
        {password.incorrect ? <span role="alert">{t("preview.pdfIncorrect")}</span> : null}
        <button type="submit" className="btn primary">
          {t("preview.pdfUnlock")}
        </button>
      </form>
    );
  return <PreviewStatus skeletonKind="pdf" />;
}

function PdfReader({
  doc,
  workspaceFile,
  file,
  streamUrl,
  name,
  onDownload,
  keyboardActive,
}: {
  doc: PDFDocumentProxy;
  workspaceFile?: WorkspaceFile | undefined;
  file?: Blob | null | undefined;
  streamUrl?: string | null | undefined;
  name: string;
  onDownload?: (() => void) | undefined;
  keyboardActive?: boolean | undefined;
}) {
  const t = useT();
  const tier = useFormTier();
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const paused = tabHidden || pageHidden;
  const shell = useContext(ShellContext);
  // The keep-alive pool is intentionally small. Recover only the reading
  // coordinates, and only if the PDF at this workspace path still matches.
  const fingerprint = doc.fingerprints[1] ?? doc.fingerprints[0];
  const [saved] = useState(() => {
    if (!workspaceFile || !fingerprint) return;
    const state = getFileViewState(workspaceFile.ws, workspaceFile.path)?.pdf;
    if (state?.fingerprint === fingerprint && state.page >= 1 && state.page <= doc.numPages) return state;
  });
  const [pageNumber, setPageNumber] = useState(saved?.page ?? 1);
  const [zoom, setZoom] = useState<PreviewZoom>(typeof saved?.zoom === "string" ? saved.zoom : "fit-width");
  const [customScale, setCustomScale] = useState<number | null>(typeof saved?.zoom === "number" ? saved.zoom : null);
  const [rotation, setRotation] = useState(saved?.rotation ?? 0);
  const [layout, setLayout] = useState<PdfLayoutMode>(saved?.layout ?? "continuous");
  const [paper, setPaper] = useState<PdfPaperTint>("original");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<PdfSidebarTab>("thumbs");
  const [outline, setOutline] = useState<OutlineNode[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [searchIdx, setSearchIdx] = useState(0);
  const [searching, setSearching] = useState(false);
  const [textLayerEpoch, setTextLayerEpoch] = useState(0);
  const [firstPageSize, setFirstPageSize] = useState<{ width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [scheduler] = useState(() => new PdfRenderScheduler());
  const pageDimsRef = useRef<Map<number, { width: number; height: number }>>(new Map());
  const scaleRef = useRef(1);
  const pinchFactorRef = useRef(1);
  const pinchCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastKeyRepeatAtRef = useRef(0);

  useLayoutEffect(() => {
    scheduler.setPaused(paused);
    if (paused) docBitmapCache.clear(doc);
  }, [doc, paused, scheduler]);

  const hasSidebar = doc.numPages > 1 || outline.length > 0;

  // Measure viewport before first paint so frame 1 doesn't flash the PDF skeleton,
  // deferring mid-drag shell split/sidebar resizes until pointerup so PDF pages never thrash.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || paused) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingAfterResize = false;
    const update = () => {
      if (isShellResizing()) {
        pendingAfterResize = true;
        return;
      }
      pendingAfterResize = false;
      const nextW = node.clientWidth;
      const nextH = node.clientHeight;
      if (!nextW || !nextH) return;
      setViewport((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
    };
    update();
    const observer = new ResizeObserver(() => {
      if (isShellResizing()) {
        pendingAfterResize = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(update, 110);
    });
    observer.observe(node);
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingAfterResize) {
        pendingAfterResize = false;
        update();
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
      stopShellResize();
    };
  }, [paused]);

  // Cache unrotated dimensions. A quarter-turn swaps both known and
  // estimated page sizes in the same render, including mixed-size PDFs.
  useEffect(() => {
    pageDimsRef.current.clear();
    let active = true;
    void doc
      .getPage(1)
      .then((page) => {
        if (!active) return;
        const vp = page.getViewport({ scale: 1, rotation: 0 });
        const dims = { width: vp.width, height: vp.height };
        pageDimsRef.current.set(1, dims);
        setFirstPageSize(dims);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [doc]);

  // Load PDF bookmarks/outline once.
  useEffect(() => {
    let active = true;
    setOutline([]);
    void doc
      .getOutline()
      .then(async (items) => {
        if (!active || !items?.length) return;
        const flat: OutlineNode[] = [];
        const seen = new Map<string, number>();
        const walk = async (nodes: typeof items, level: number) => {
          for (const item of nodes) {
            if (flat.length >= 200) break;
            let pageNum: number | null = null;
            try {
              const dest = typeof item.dest === "string" ? await doc.getDestination(item.dest) : item.dest;
              if (Array.isArray(dest) && dest[0]) {
                const ref = dest[0];
                if (typeof ref === "number") pageNum = ref + 1;
                else if (typeof ref === "object") pageNum = (await doc.getPageIndex(ref)) + 1;
              }
            } catch {}
            const base = `${level}:${pageNum ?? "na"}:${item.title}`;
            const count = (seen.get(base) ?? 0) + 1;
            seen.set(base, count);
            flat.push({ id: count === 1 ? base : `${base}#${count}`, title: item.title, pageNumber: pageNum, level });
            if (item.items?.length) await walk(item.items, level + 1);
          }
        };
        await walk(items, 1);
        if (active) {
          setOutline(flat);
          if (flat.length > 0) setSidebarTab("outline");
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [doc]);

  const sideways = rotation % 180 !== 0;
  const baseWidth = firstPageSize?.width ?? 612;
  const baseHeight = firstPageSize?.height ?? 792;
  const estimatedBaseWidth = sideways ? baseHeight : baseWidth;
  const estimatedBaseHeight = sideways ? baseWidth : baseHeight;
  const scale = useMemo(() => {
    if (customScale !== null) return Math.max(MIN_CONTINUOUS_SCALE, Math.min(MAX_CONTINUOUS_SCALE, customScale));
    const availW = Math.max(200, viewport.width - 2 * PAGE_INSET_PX);
    const availH = Math.max(200, viewport.height - 2 * PAGE_INSET_PX);
    if (zoom === "fit-width") {
      return Math.max(0.25, Math.min(2.2, availW / estimatedBaseWidth));
    }
    if (zoom === "fit") {
      return Math.max(0.2, Math.min(2.0, availW / estimatedBaseWidth, availH / estimatedBaseHeight));
    }
    return Number(zoom) / 100;
  }, [customScale, estimatedBaseWidth, estimatedBaseHeight, viewport.width, viewport.height, zoom]);

  const handleZoomPreset = useCallback((next: PreviewZoom) => {
    setCustomScale(null);
    setZoom(next);
  }, []);

  scaleRef.current = scale;

  const getEstimatedPageBox = useCallback(
    (num: number) => {
      const known = pageDimsRef.current.get(num);
      const w = ((sideways ? known?.height : known?.width) ?? estimatedBaseWidth) * scale;
      const h = ((sideways ? known?.width : known?.height) ?? estimatedBaseHeight) * scale;
      return { width: Math.round(w), height: Math.round(h) };
    },
    [estimatedBaseWidth, estimatedBaseHeight, sideways, scale],
  );

  const reading = useRef({ page: pageNumber, fraction: saved?.fraction ?? 0 });
  const horizontalCenter = useRef(saved?.center ?? 0.5);
  const savePosition = useEffectEvent(() => {
    if (!workspaceFile || !fingerprint) return;
    setFileViewState(workspaceFile.ws, workspaceFile.path, {
      scrollTop: virtualizer.scrollOffset ?? 0,
      pdf: {
        fingerprint,
        ...reading.current,
        center: horizontalCenter.current,
        zoom: customScale ?? (zoom === "fit" || zoom === "fit-width" ? zoom : Number(zoom) / 100),
        rotation,
        layout,
      },
    });
  });
  useLayoutEffect(() => () => savePosition(), []);
  const syncOffset = useRef<((offset: number, scrolling: boolean) => void) | null>(null);
  const observeOffset = useCallback<typeof observeElementOffset>((instance, notify) => {
    syncOffset.current = notify;
    const stop = observeElementOffset(instance, notify);
    return () => {
      syncOffset.current = null;
      stop?.();
    };
  }, []);
  const hasViewport = viewport.width > 0 && viewport.height > 0;
  const virtualizer = useVirtualizer({
    count: layout === "continuous" && hasViewport ? doc.numPages : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => getEstimatedPageBox(index + 1).height + PAGE_GAP_PX,
    overscan: 2,
    initialRect: { width: 800, height: 900 },
    observeElementRect: observeNonZeroElementRect,
    observeElementOffset: observeOffset,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const visibleRange = virtualizer.range;
  const prepareText = !paused && (!virtualizer.isScrolling || searchOpen);
  // Absolutely positioned rows cannot widen their parent. Give the stack
  // a real scroll range so centering a zoomed page never hides its left edge.
  const stackWidth =
    layout === "single"
      ? getEstimatedPageBox(pageNumber).width
      : virtualItems.reduce((max, item) => Math.max(max, getEstimatedPageBox(item.index + 1).width), 0);
  const availableWidth = Math.max(0, viewport.width - PAGE_INSET_PX * 2);
  const canPan = stackWidth > availableWidth + 2;
  const touchOrigin = useRef("0 0");
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && stackWidth && availableWidth) {
      node.scrollLeft = Math.max(0, stackWidth * horizontalCenter.current - availableWidth / 2);
    }
  }, [stackWidth, availableWidth]);

  // Measure relative to the page under the reading line, not the top of
  // the entire file. The visible range can stay unchanged across a page turn.
  const rememberPosition = (scroller: HTMLDivElement) => {
    if (paused || !viewport.height) return;
    const top = scroller.scrollTop;
    const line = top + viewport.height * READING_LINE - PAGE_INSET_PX;
    const item = layout === "continuous" ? virtualizer.getVirtualItemForOffset(line) : null;
    const page = item ? item.index + 1 : pageNumber;
    const start = item?.start ?? 0;
    const height = item ? item.size - PAGE_GAP_PX : getEstimatedPageBox(page).height;
    const fraction = Math.abs(top - start) < 1 ? 0 : Math.max(0, Math.min(1, (line - start) / height));
    reading.current = { page, fraction };
    horizontalCenter.current = canPan ? (scroller.scrollLeft + availableWidth / 2) / stackWidth : 0.5;
    if (page !== pageNumber) {
      scheduler.setPriorityPage(page);
      setPageNumber(page);
    }
  };

  // The virtualizer needs the target before it selects rows for the new
  // scale. The DOM needs the new extent before it can accept the same offset.
  const pendingTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingTop.current === null || !scrollRef.current) return;
    scrollRef.current.scrollTop = pendingTop.current;
    pendingTop.current = null;
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: only page geometry changes invalidate the measured heights
  useLayoutEffect(() => {
    if (stackRef.current && stackRef.current.style.transform) {
      stackRef.current.style.transform = "";
      stackRef.current.style.willChange = "";
    }
    const node = scrollRef.current;
    if (!node || !hasViewport) return;
    const { page, fraction } = reading.current;
    const within = fraction
      ? PAGE_INSET_PX + fraction * getEstimatedPageBox(page).height - viewport.height * READING_LINE
      : 0;
    if (layout === "single") {
      node.scrollTop = Math.max(0, within);
      return;
    }
    virtualizer.cancelScroll();
    virtualizer.measure();
    // getTotalSize rebuilds measurements. getOffsetForIndex would clamp to
    // the old DOM height here, losing the last pages when zooming in.
    const max = virtualizer.getTotalSize() + 2 * PAGE_INSET_PX - viewport.height;
    const item = virtualizer.measurementsCache[page - 1];
    if (!item) return;
    pendingTop.current = Math.max(0, Math.min(max, item.start + within));
    syncOffset.current?.(pendingTop.current, false);
  }, [layout, getEstimatedPageBox, virtualizer, hasViewport]);

  const handlePageDims = useCallback(
    (num: number, widthAt1: number, heightAt1: number) => {
      const prev = pageDimsRef.current.get(num);
      if (prev && Math.abs(prev.width - widthAt1) < 0.5 && Math.abs(prev.height - heightAt1) < 0.5) return;
      // The virtualizer already used the first page's aspect ratio. Loading
      // another standard page must not invalidate the entire document.
      const previousHeight = Math.round(
        ((sideways ? prev?.width : prev?.height) ?? estimatedBaseHeight) * scaleRef.current,
      );
      const nextHeight = Math.round((sideways ? widthAt1 : heightAt1) * scaleRef.current);
      pageDimsRef.current.set(num, { width: widthAt1, height: heightAt1 });
      if (layout === "continuous" && nextHeight !== previousHeight) {
        virtualizer.resizeItem(num - 1, nextHeight + PAGE_GAP_PX);
      }
    },
    [estimatedBaseHeight, layout, sideways, virtualizer],
  );

  const jumpToPage = useCallback(
    (target: number) => {
      const clamped = Math.max(1, Math.min(doc.numPages, target));
      reading.current = { page: clamped, fraction: 0 };
      scheduler.setPriorityPage(clamped);
      setPageNumber(clamped);
      if (layout === "continuous") {
        virtualizer.scrollToIndex(clamped - 1, { align: "start", behavior: "auto" });
      } else if (scrollRef.current) {
        scrollRef.current.scrollTop = 0;
      }
    },
    [doc.numPages, layout, virtualizer, scheduler],
  );

  // Non-passive native wheel zoom (Ctrl/Meta + wheel & macOS trackpad pinch):
  // Smooth instant GPU CSS preview scaling on the stack followed by a single debounced crisp re-rasterization!
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const sensitivity = e.ctrlKey && Math.abs(e.deltaY) < 40 ? 0.01 : 0.0025;
      const nextFactor = Math.max(
        MIN_CONTINUOUS_SCALE / Math.max(0.1, scaleRef.current),
        Math.min(
          MAX_CONTINUOUS_SCALE / Math.max(0.1, scaleRef.current),
          pinchFactorRef.current * Math.exp(-clampedDelta * sensitivity),
        ),
      );
      pinchFactorRef.current = nextFactor;
      const stack = stackRef.current;
      if (stack) {
        if (pinchCommitTimerRef.current === null) {
          const x = scroller.scrollLeft + scroller.clientWidth / 2 - PAGE_INSET_PX;
          const y = scroller.scrollTop + scroller.clientHeight * READING_LINE - PAGE_INSET_PX;
          stack.style.transformOrigin = `${x}px ${y}px`;
        }
        stack.style.transform = `scale(${nextFactor})`;
        stack.style.willChange = "transform";
      }
      if (pinchCommitTimerRef.current !== null) clearTimeout(pinchCommitTimerRef.current);
      pinchCommitTimerRef.current = setTimeout(() => {
        pinchCommitTimerRef.current = null;
        const committed = Math.max(
          MIN_CONTINUOUS_SCALE,
          Math.min(MAX_CONTINUOUS_SCALE, Number((scaleRef.current * pinchFactorRef.current).toFixed(3))),
        );
        pinchFactorRef.current = 1;
        if (Math.abs(committed - scaleRef.current) < 0.001 && stackRef.current) {
          stackRef.current.style.transform = "";
          stackRef.current.style.willChange = "";
        }
        setCustomScale(committed);
      }, 150);
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      if (pinchCommitTimerRef.current !== null) {
        clearTimeout(pinchCommitTimerRef.current);
        pinchCommitTimerRef.current = null;
      }
    };
  }, []);

  const applyPdfSwipeOffset = useCallback(
    (dx: number, interacting: boolean) => {
      const stack = stackRef.current;
      if (!stack || layout !== "single") return;
      if (interacting && Math.abs(dx) > 0.5) {
        const damped = Math.sign(dx) * Math.min(84, Math.abs(dx) * 0.4);
        stack.style.transition = "none";
        stack.style.transform = `translate3d(${damped}px, 0, 0)`;
        stack.style.opacity = String(Math.max(0.72, 1 - Math.abs(damped) / 360));
        stack.style.willChange = "transform";
      } else {
        stack.style.transition = "";
        stack.style.transform = "";
        stack.style.opacity = "";
        stack.style.willChange = "";
      }
    },
    [layout],
  );

  const gesture = useViewportZoomPan({
    minScale: 0.75,
    maxScale: 4,
    baseScale: 1,
    doubleTapScale: 2,
    allowPanAtBase: false,
    enableMousePan: false,
    ...(doc.numPages > 1 && !canPan
      ? {
          onSwipe: (dir: -1 | 1) => {
            triggerHaptic(shell?.platform, shell?.ui, "selection");
            jumpToPage(pageNumber + dir);
          },
          onSwipeProgress: (dx, meta) => applyPdfSwipeOffset(dx, meta.interacting),
        }
      : {}),
  });

  useWheelSwipe(scrollRef, {
    enabled: doc.numPages > 1 && !canPan && gesture.transform.scale <= 1.02,
    onProgress: (offsetPx, interacting) => applyPdfSwipeOffset(offsetPx / 0.4, interacting),
    onSwipe: (dir) => {
      triggerHaptic(shell?.platform, shell?.ui, "selection");
      jumpToPage(pageNumber + dir);
    },
  });

  usePreviewKeyboard({
    enabled: keyboardActive ?? !tabHidden,
    rootRef,
    onKeyDown: (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || doc.numPages <= 1) return;
      const scroller = scrollRef.current;
      const canPageHorizontally = layout === "single" || !scroller || scroller.scrollWidth <= scroller.clientWidth + 2;
      if ((e.key === "ArrowLeft" && canPageHorizontally) || (e.key === "PageUp" && layout === "single")) {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < 90) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        jumpToPage(pageNumber - 1);
      } else if ((e.key === "ArrowRight" && canPageHorizontally) || (e.key === "PageDown" && layout === "single")) {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < 90) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        jumpToPage(pageNumber + 1);
      } else if (layout === "single" && e.key === "Home") {
        e.preventDefault();
        jumpToPage(1);
      } else if (layout === "single" && e.key === "End") {
        e.preventDefault();
        jumpToPage(doc.numPages);
      }
    },
  });

  const gestureReset = gesture.reset;
  const prevGestureKeyRef = useRef({ zoom, layout, pageNumber });
  useEffect(() => {
    const prev = prevGestureKeyRef.current;
    prevGestureKeyRef.current = { zoom, layout, pageNumber };
    if (prev.zoom !== zoom || prev.layout !== layout || (layout === "single" && prev.pageNumber !== pageNumber)) {
      gestureReset();
    }
  }, [zoom, layout, pageNumber, gestureReset]);

  const settledSearch = useRef<{ doc: PDFDocumentProxy; needle: string } | null>(null);
  // Cached text search across pages in small concurrent batches (extracted text cached per document).
  useEffect(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (paused || !searchOpen) return;
    if (settledSearch.current?.doc === doc && settledSearch.current.needle === needle) {
      setSearching(false);
      return;
    }
    settledSearch.current = null;
    if (!needle) {
      setSearchMatches([]);
      setSearchIdx(0);
      setSearching(false);
      clearPdfSearchHighlights();
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void (async () => {
        const store = getTextStore(doc);
        const hits: number[] = [];
        const maxPages = Math.min(doc.numPages, 600);
        const batchSize = 4;
        for (let start = 1; start <= maxPages; start += batchSize) {
          if (cancelled) return;
          const batchEnd = Math.min(maxPages, start + batchSize - 1);
          const pagesToScan: number[] = [];
          for (let p = start; p <= batchEnd; p++) pagesToScan.push(p);
          const texts = await Promise.all(
            pagesToScan.map(async (p) => {
              const cachedText = store.get(p);
              if (cachedText !== undefined) return cachedText;
              try {
                const page = await doc.getPage(p);
                const content = await page.getTextContent();
                const joined = content.items
                  .map((item) => ("str" in item ? item.str : ""))
                  .join(" ")
                  .toLowerCase();
                store.set(p, joined);
                return joined;
              } catch {
                store.set(p, "");
                return "";
              }
            }),
          );
          if (cancelled) return;
          for (let i = 0; i < pagesToScan.length; i++) {
            const pageNum = pagesToScan[i];
            if (pageNum !== undefined && texts[i]?.includes(needle)) hits.push(pageNum);
          }
        }
        if (!cancelled) {
          settledSearch.current = { doc, needle };
          setSearchMatches(hits);
          setSearchIdx(0);
          setSearching(false);
          if (hits[0]) jumpToPage(hits[0]);
        }
      })();
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [doc, searchQuery, jumpToPage, paused, searchOpen]);

  // Apply CSS.highlights directly onto mounted PDF TextLayer spans whenever query, active match, or TextLayers update.
  const activeMatchPage = searchMatches[searchIdx] ?? -1;
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-apply CSS highlights when TextLayers mount or active page changes
  useEffect(() => {
    const needle = searchOpen ? searchQuery.trim() : "";
    applyPdfSearchHighlights(scrollRef.current, needle, activeMatchPage);
  }, [activeMatchPage, searchOpen, searchQuery, textLayerEpoch, pageNumber]);

  useEffect(() => () => clearPdfSearchHighlights(), []);

  const handleTextLayerReady = useCallback(() => {
    if (searchInputRef.current?.value.trim()) setTextLayerEpoch((n) => n + 1);
  }, []);

  const handleDownloadPdf = () => {
    if (onDownload) {
      onDownload();
    } else if (file) {
      triggerBlobDownload(file, name);
    } else if (streamUrl) {
      void saveClientFile({ filename: name, url: streamUrl, mimeType: "application/pdf" });
    }
  };

  const searchMatchesSet = useMemo(() => new Set(searchMatches), [searchMatches]);

  const stepSearch = (dir: -1 | 1) => {
    if (!searchMatches.length) return;
    const next = (searchIdx + dir + searchMatches.length) % searchMatches.length;
    setSearchIdx(next);
    const target = searchMatches[next];
    if (target) jumpToPage(target);
  };

  const { hasHost } = usePreviewHeaderState();
  const buildPdfMenu = (): MenuItem[] => [
    {
      label: t("preview.pdfContinuous"),
      checked: layout === "continuous",
      run: () => setLayout("continuous"),
    },
    {
      label: t("preview.pdfSingle"),
      checked: layout === "single",
      run: () => setLayout("single"),
    },
    { sep: true },
    ...foldSubmenu(t("preview.pdfTheme"), "sunMoon", [
      {
        label: t("preview.pdfThemeOriginal"),
        checked: paper === "original",
        run: () => setPaper("original"),
      },
      {
        label: t("preview.pdfThemeSepia"),
        checked: paper === "sepia",
        run: () => setPaper("sepia"),
      },
      {
        label: t("preview.pdfThemeDark"),
        checked: paper === "dark",
        run: () => setPaper("dark"),
      },
    ]),
    {
      label: t("preview.rotate"),
      icon: "rotate",
      run: () => setRotation((r) => (r + 90) % 360),
    },
    ...(!hasHost && (onDownload || file || streamUrl)
      ? [
          { sep: true as const },
          {
            label: t("preview.download"),
            icon: "download" as const,
            run: handleDownloadPdf,
          },
        ]
      : []),
  ];

  usePreviewHeaderMenu("pdf", buildPdfMenu);

  const scaleBucket = Math.round(scale * 100);
  const singleBox = getEstimatedPageBox(pageNumber);

  return (
    <div ref={rootRef} className="preview-body" tabIndex={-1}>
      <PreviewHeaderControls standaloneMenu={buildPdfMenu}>
        {hasSidebar ? (
          <button
            type="button"
            className="ibtn sm"
            aria-pressed={sidebarOpen}
            data-tip={outline.length > 0 ? t("preview.outline") : t("preview.pdfThumbnails")}
            aria-label={outline.length > 0 ? t("preview.outline") : t("preview.pdfThumbnails")}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <Icon name="panels" cls="sm" />
          </button>
        ) : null}
        <PreviewPager page={pageNumber} pages={doc.numPages} onChange={jumpToPage} />
        <PreviewZoomSelect
          zoom={customScale !== null ? "fit-width" : zoom}
          onChange={handleZoomPreset}
          includeFitWidth
          compact
          currentPercent={scaleBucket}
        />
        <button
          type="button"
          className="ibtn sm"
          aria-pressed={searchOpen}
          data-tip={t("preview.find")}
          aria-label={t("preview.find")}
          onClick={() => {
            setSearchOpen((v) => !v);
            requestAnimationFrame(() => searchInputRef.current?.focus());
          }}
        >
          <Icon name="search" cls="sm" />
        </button>
      </PreviewHeaderControls>

      {searchOpen ? (
        <div className="preview-subbar">
          <label className="preview-search-box">
            <Icon name="search" cls="sm" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder={t("preview.pdfSearchPlaceholder")}
              aria-label={t("preview.find")}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setSearchOpen(false);
                  setSearchQuery("");
                }
              }}
            />
          </label>
          <span className="preview-meta num">
            {searching ? (
              <SurfacePending variant="inline" labelKey="preview.searching" />
            ) : searchQuery.trim() ? (
              searchMatches.length ? (
                t("preview.pdfMatches", { current: searchIdx + 1, total: searchMatches.length })
              ) : (
                t("right.noMatch")
              )
            ) : (
              ""
            )}
          </span>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findPrevious")}
            onClick={() => stepSearch(-1)}
          >
            <Icon name="chev" cls="sm preview-prev" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findNext")}
            onClick={() => stepSearch(1)}
          >
            <Icon name="chev" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.close")}
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      ) : null}

      <div className="doc-stage" data-toc={sidebarOpen && hasSidebar ? "open" : "closed"}>
        {sidebarOpen && hasSidebar ? (
          <nav className="doc-toc pdf-sidebar" aria-label={t("preview.pdfThumbnails")}>
            {outline.length > 0 ? (
              <div className="pdf-sidebar-tabs">
                <fieldset className="seg" aria-label={t("preview.outline")}>
                  <button type="button" aria-pressed={sidebarTab === "thumbs"} onClick={() => setSidebarTab("thumbs")}>
                    {t("preview.pdfThumbnails")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={sidebarTab === "outline"}
                    onClick={() => setSidebarTab("outline")}
                  >
                    {t("preview.outline")}
                  </button>
                </fieldset>
              </div>
            ) : (
              <div className="doc-toc-head">{t("preview.pdfThumbnails")}</div>
            )}

            {sidebarTab === "outline" && outline.length > 0 ? (
              <ul>
                {outline.map((node) => (
                  <li key={node.id} data-level={Math.min(4, node.level)}>
                    <button
                      type="button"
                      disabled={node.pageNumber === null}
                      aria-current={node.pageNumber === pageNumber ? "location" : undefined}
                      onClick={() => {
                        if (node.pageNumber !== null) {
                          jumpToPage(node.pageNumber);
                          if (tier === "mobile" || viewport.width < 720) {
                            setSidebarOpen(false);
                          }
                        }
                      }}
                    >
                      <span>{node.title}</span>
                      {node.pageNumber !== null ? <span className="doc-toc-pg num">{node.pageNumber}</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <PdfThumbnailRail
                doc={doc}
                rotation={rotation}
                activePage={pageNumber}
                searchMatches={searchMatchesSet}
                scheduler={scheduler}
                onSelect={(p) => {
                  jumpToPage(p);
                  if (tier === "mobile" || viewport.width < 720) {
                    setSidebarOpen(false);
                  }
                }}
              />
            )}
          </nav>
        ) : null}

        <div
          className="preview-scroll preview-pdf"
          data-paper={paper}
          ref={scrollRef}
          onScroll={(event) => rememberPosition(event.currentTarget)}
          style={{
            touchAction: gesture.transform.scale > 1.02 || gesture.pinching ? "none" : canPan ? "pan-x pan-y" : "pan-y",
          }}
          data-gesture-lock="all"
          onPointerDown={(event) => {
            const node = event.currentTarget;
            if (event.pointerType !== "mouse" && gesture.transform.scale === 1) {
              touchOrigin.current = `${node.scrollLeft - PAGE_INSET_PX}px ${node.scrollTop - PAGE_INSET_PX}px`;
            }
            gesture.onPointerDown(event);
          }}
          onPointerMove={gesture.onPointerMove}
          onPointerUp={gesture.onPointerUp}
          onPointerCancel={gesture.onPointerCancel}
        >
          <div
            ref={stackRef}
            className="preview-pdf-stack"
            style={{
              minWidth: stackWidth,
              ...(gesture.transform.scale !== 1 || gesture.transform.x !== 0 || gesture.transform.y !== 0
                ? {
                    transform: `translate3d(${gesture.transform.x}px, ${gesture.transform.y}px, 0) scale(${gesture.transform.scale})`,
                    transformOrigin: touchOrigin.current,
                    willChange: "transform",
                  }
                : undefined),
            }}
          >
            {viewport.width > 0 ? (
              layout === "continuous" ? (
                <div className="preview-pdf-virt" style={{ height: virtualizer.getTotalSize() }}>
                  {virtualItems.map((item) => {
                    const num = item.index + 1;
                    const box = getEstimatedPageBox(num);
                    return (
                      <div
                        key={item.key}
                        className="preview-pdf-virt-row"
                        style={{ transform: `translateY(${item.start}px)` }}
                      >
                        <PdfPageSlot
                          doc={doc}
                          pageNumber={num}
                          scale={scale}
                          scaleBucket={scaleBucket}
                          rotation={rotation}
                          estimatedWidth={box.width}
                          estimatedHeight={box.height}
                          highlight={searchMatchesSet.has(num)}
                          scheduler={scheduler}
                          prepareText={
                            prepareText &&
                            !!visibleRange &&
                            item.index >= visibleRange.startIndex &&
                            item.index <= visibleRange.endIndex
                          }
                          onMeasure={handlePageDims}
                          onTextLayerReady={handleTextLayerReady}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <PdfPageSlot
                  key={pageNumber}
                  doc={doc}
                  pageNumber={pageNumber}
                  scale={scale}
                  scaleBucket={scaleBucket}
                  rotation={rotation}
                  estimatedWidth={singleBox.width}
                  estimatedHeight={singleBox.height}
                  highlight={searchMatchesSet.has(pageNumber)}
                  scheduler={scheduler}
                  prepareText={!paused}
                  onMeasure={handlePageDims}
                  onTextLayerReady={handleTextLayerReady}
                />
              )
            ) : (
              <PreviewStatus skeletonKind="pdf" />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const THUMB_ITEM_HEIGHT = 176;

const PdfThumbnailRail = memo(function PdfThumbnailRail({
  doc,
  rotation,
  activePage,
  searchMatches,
  scheduler,
  onSelect,
}: {
  doc: PDFDocumentProxy;
  rotation: number;
  activePage: number;
  searchMatches: Set<number>;
  scheduler: PdfRenderScheduler;
  onSelect: (page: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: doc.numPages,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => THUMB_ITEM_HEIGHT,
    overscan: 4,
    initialRect: { width: 180, height: 640 },
    observeElementRect: observeNonZeroElementRect,
  });

  useEffect(() => {
    virtualizer.scrollToIndex(activePage - 1, { align: "auto" });
  }, [activePage, virtualizer]);

  return (
    <div className="pdf-thumb-scroll" ref={scrollRef}>
      <div className="pdf-thumb-virt" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const num = item.index + 1;
          return (
            <div key={item.key} className="pdf-thumb-row" style={{ transform: `translateY(${item.start}px)` }}>
              <PdfThumbItem
                doc={doc}
                pageNumber={num}
                rotation={rotation}
                active={num === activePage}
                matched={searchMatches.has(num)}
                scheduler={scheduler}
                onSelect={onSelect}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
});

const PdfThumbItem = memo(function PdfThumbItem({
  doc,
  pageNumber,
  rotation,
  active,
  matched,
  scheduler,
  onSelect,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  rotation: number;
  active: boolean;
  matched: boolean;
  scheduler: PdfRenderScheduler;
  onSelect: (page: number) => void;
}) {
  const t = useT();
  const cacheKey = `${pageNumber}:${rotation}`;
  const [src, setSrc] = useState<string | null>(() => getThumbStore(doc).get(cacheKey) ?? null);

  useEffect(() => {
    const cached = getThumbStore(doc).get(cacheKey);
    if (cached) {
      setSrc(cached);
      return;
    }
    setSrc(null);
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    const cancelQueued = scheduler.enqueueThumb(pageNumber, async () => {
      if (cancelled) return;
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1, rotation });
        const targetW = 128;
        const s = Math.max(0.12, Math.min(0.4, targetW / Math.max(1, base.width)));
        const vp = page.getViewport({ scale: s, rotation });
        const off = document.createElement("canvas");
        off.width = Math.max(1, Math.round(vp.width));
        off.height = Math.max(1, Math.round(vp.height));
        renderTask = page.render({ canvas: off, viewport: vp });
        await renderTask.promise;
        if (cancelled) {
          off.width = 0;
          off.height = 0;
          return;
        }
        const blob = await new Promise<Blob | null>((resolve) => off.toBlob(resolve, "image/jpeg", 0.72));
        off.width = 0;
        off.height = 0;
        if (!blob || cancelled) return;
        const url = URL.createObjectURL(blob);
        writeCachedThumb(doc, cacheKey, url);
        if (!cancelled) setSrc(url);
      } catch {}
    });

    return () => {
      cancelled = true;
      cancelQueued();
      renderTask?.cancel();
    };
  }, [doc, pageNumber, rotation, cacheKey, scheduler]);

  return (
    <button
      type="button"
      className="pdf-thumb-btn"
      aria-current={active ? "location" : undefined}
      data-match={matched ? "true" : undefined}
      onClick={() => onSelect(pageNumber)}
    >
      <span className="pdf-thumb-frame">
        {src ? (
          <img src={src} alt={t("preview.pdfPage", { n: pageNumber })} decoding="async" />
        ) : (
          <span className="pdf-thumb-skel" />
        )}
      </span>
      <span className="pdf-thumb-num num">{pageNumber}</span>
    </button>
  );
});

const PdfPageSlot = memo(function PdfPageSlot({
  doc,
  pageNumber,
  scale,
  scaleBucket,
  rotation,
  estimatedWidth,
  estimatedHeight,
  highlight,
  scheduler,
  prepareText,
  onMeasure,
  onTextLayerReady,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  scaleBucket: number;
  rotation: number;
  estimatedWidth: number;
  estimatedHeight: number;
  highlight: boolean;
  scheduler: PdfRenderScheduler;
  prepareText: boolean;
  onMeasure: (pageNumber: number, widthAt1: number, heightAt1: number) => void;
  onTextLayerReady: () => void;
}) {
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    void doc.getPage(pageNumber).then(
      (loaded) => {
        if (!active) return;
        const base = loaded.getViewport({ scale: 1, rotation: 0 });
        onMeasure(pageNumber, base.width, base.height);
        setPage(loaded);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [doc, pageNumber, onMeasure]);

  return (
    <div
      className="preview-pdf-slot"
      data-match={highlight ? "true" : undefined}
      style={{
        minWidth: estimatedWidth,
        minHeight: estimatedHeight,
      }}
    >
      {page ? (
        <PdfPage
          doc={doc}
          page={page}
          scale={scale}
          scaleBucket={scaleBucket}
          rotation={rotation}
          scheduler={scheduler}
          prepareText={prepareText}
          onTextLayerReady={onTextLayerReady}
        />
      ) : failed ? (
        <PreviewStatus error={`Page ${pageNumber}`} />
      ) : (
        <div className="preview-pdf-placeholder" style={{ width: estimatedWidth, height: estimatedHeight }}>
          <span className="preview-meta num">{pageNumber}</span>
        </div>
      )}
    </div>
  );
});

const PdfPage = memo(function PdfPage({
  doc,
  page,
  scale,
  scaleBucket,
  rotation,
  scheduler,
  prepareText,
  onTextLayerReady,
}: {
  doc: PDFDocumentProxy;
  page: PDFPageProxy;
  scale: number;
  scaleBucket: number;
  rotation: number;
  scheduler: PdfRenderScheduler;
  prepareText: boolean;
  onTextLayerReady: () => void;
}) {
  const t = useT();
  const viewport = page.getViewport({ scale, rotation });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const hasPaintedRef = useRef(false);
  const paintedPageRef = useRef<{ doc: PDFDocumentProxy; pageNumber: number }>({
    doc,
    pageNumber: page.pageNumber,
  });
  if (paintedPageRef.current.doc !== doc || paintedPageRef.current.pageNumber !== page.pageNumber) {
    paintedPageRef.current = { doc, pageNumber: page.pageNumber };
    hasPaintedRef.current = false;
  }
  const cacheKey = `${page.pageNumber}:${scaleBucket}:${rotation}`;
  const [status, setStatus] = useState<"loading" | "upgrading" | "ready" | "error">(() => {
    if (docBitmapCache.get(doc, cacheKey)) return "ready";
    return findNearestCachedBitmap(doc, page.pageNumber, rotation, scaleBucket) ? "upgrading" : "loading";
  });

  // 1a. Synchronous pre-paint canvas blit from LRU bitmap cache (zero white flash when virtualizer remounts a page!)
  useLayoutEffect(() => {
    const node = canvasRef.current;
    if (!node) return;
    const cached = docBitmapCache.get(doc, cacheKey);
    if (cached && cached.bitmap.width > 0 && cached.bitmap.height > 0) {
      node.width = cached.bitmap.width;
      node.height = cached.bitmap.height;
      const ctx = node.getContext("2d");
      if (ctx) {
        ctx.clearRect(0, 0, node.width, node.height);
        ctx.drawImage(cached.bitmap, 0, 0);
        hasPaintedRef.current = true;
        setStatus("ready");
        return;
      }
    }
    const fallback = findNearestCachedBitmap(doc, page.pageNumber, rotation, scaleBucket);
    if (fallback && fallback.bitmap.width > 0 && fallback.bitmap.height > 0) {
      if (node.width !== fallback.bitmap.width || node.height !== fallback.bitmap.height) {
        node.width = fallback.bitmap.width;
        node.height = fallback.bitmap.height;
      }
      const ctx = node.getContext("2d");
      if (ctx) {
        ctx.clearRect(0, 0, node.width, node.height);
        ctx.drawImage(fallback.bitmap, 0, 0);
        hasPaintedRef.current = true;
      }
      setStatus("upgrading");
    }
  }, [cacheKey, doc, page.pageNumber, rotation, scaleBucket]);

  // 1b. Async high-DPI render when exact cache entry is not yet present.
  useEffect(() => {
    const node = canvasRef.current;
    if (!node) return;
    let cancelled = false;

    const cached = docBitmapCache.get(doc, cacheKey);
    if (cached && cached.bitmap.width > 0 && cached.bitmap.height > 0) {
      setStatus("ready");
      return;
    }

    const fallback = findNearestCachedBitmap(doc, page.pageNumber, rotation, scaleBucket);
    if (fallback && fallback.bitmap.width > 0 && fallback.bitmap.height > 0) {
      setStatus("upgrading");
    } else if (hasPaintedRef.current) {
      setStatus("upgrading");
    } else {
      setStatus("loading");
    }

    let activeRender: { cancel: () => void; promise: Promise<void> } | null = null;

    const cancelQueued = scheduler.enqueue(page.pageNumber, async () => {
      if (cancelled) return;
      const view = page.getViewport({ scale, rotation });
      const pixelRatio = Math.min(
        devicePixelRatio || 1,
        2,
        Math.sqrt(12_000_000 / Math.max(1, view.width * view.height)),
      );
      const offscreen = document.createElement("canvas");
      offscreen.width = Math.max(1, Math.floor(view.width * pixelRatio));
      offscreen.height = Math.max(1, Math.floor(view.height * pixelRatio));
      activeRender = page.render({
        canvas: offscreen,
        viewport: view,
        transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
      });
      try {
        await activeRender.promise;
      } catch {
        offscreen.width = 0;
        offscreen.height = 0;
        if (!cancelled) setStatus("error");
        return;
      }
      if (cancelled) {
        offscreen.width = 0;
        offscreen.height = 0;
        return;
      }
      node.width = offscreen.width;
      node.height = offscreen.height;
      const ctx = node.getContext("2d");
      if (ctx) ctx.drawImage(offscreen, 0, 0);
      if (scheduler.isPaused) {
        offscreen.width = 0;
        offscreen.height = 0;
      } else {
        docBitmapCache.put(doc, cacheKey, {
          bitmap: offscreen,
          cssWidth: view.width,
          cssHeight: view.height,
        });
      }
      hasPaintedRef.current = true;
      setStatus("ready");
    });

    return () => {
      cancelled = true;
      cancelQueued();
      activeRender?.cancel();
    };
  }, [doc, page, scale, scaleBucket, rotation, cacheKey, scheduler]);

  // Prefetch canvases, but only build selectable text on pages the reader
  // stops on. Preserve a finished layer (and its selection) across scrolling.
  useEffect(() => {
    if (!prepareText || status !== "ready") return;
    const layer = textRef.current;
    if (!layer || layer.firstChild) return;
    let cancelled = false;
    let textLayer: TextLayer | null = null;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const view = page.getViewport({ scale, rotation });
      // PDF.js alternates appending spans with measuring the next run on
      // a document canvas. Build off-DOM to avoid a layout per text run.
      const container = document.createElement("div");
      container.className = "textLayer";
      textLayer = new TextLayer({
        textContentSource: page.streamTextContent(),
        container,
        viewport: view,
      });
      void textLayer
        .render()
        .then(() => {
          if (cancelled) return;
          layer.replaceChildren(container);
          onTextLayerReady();
        })
        .catch(() => {});
    }, TEXT_LAYER_DELAY_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (!layer.firstChild) textLayer?.cancel();
    };
  }, [prepareText, status, page, scale, rotation, onTextLayerReady]);

  return (
    <div
      className="preview-pdf-sheet"
      data-page={page.pageNumber}
      data-status={status}
      style={
        {
          width: viewport.width,
          height: viewport.height,
          "--scale-factor": scale,
          "--user-unit": viewport.userUnit,
          "--total-scale-factor": scale * viewport.userUnit,
        } as CSSProperties
      }
    >
      <canvas ref={canvasRef} aria-label={t("preview.pdfPage", { n: page.pageNumber })} />
      <div key={`${page.pageNumber}:${scale}:${rotation}`} className="preview-pdf-text" ref={textRef} />
      <span className="preview-pdf-badge num" aria-hidden="true">
        {page.pageNumber}
      </span>
      {status === "loading" ? (
        <PreviewStatus />
      ) : status === "error" ? (
        <PreviewStatus error={t("preview.pdfPageError")} />
      ) : null}
    </div>
  );
});
