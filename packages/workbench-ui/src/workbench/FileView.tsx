// Unified workspace file viewer & live editor:
// supports CodeMirror 6 editing with optimistic concurrency & conflict resolution, Markdown/HTML/SVG
// live split previews, interactive JSON tree & formatter, inline CSV/TSV spreadsheet editing,
// Media/PDF/Office viewers, tab-persistent drafts and Agent handoff.

import { fileCopyItems } from "../model/entity-copy.ts";
import { absoluteFilePath } from "../model/file-reference.ts";
import { cachedLocalPreview } from "./preview/local-media.ts";
import "./preview/preview.css";
import { type FilePlayback, HostRequestError } from "@ramulus/client";
import {
  binaryFilePreview,
  type FileContent,
  type FileEntry,
  hostFsLocation,
  hostFsRootPath,
  parseCompanionFsWorkspaceId,
  parseHostFsWorkspaceId,
  parseSpecFsWorkspaceId,
  RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
} from "@ramulus/core";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import type { SaveClientFileMode } from "../platform.ts";
import { useFormTier, useShell, useStageSplitCapability, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { useShortcutChord, useUi } from "../state/ui-store.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { useReloadFeedback } from "../ui/ReloadButton.tsx";
import { openAgentDraftWithContext, switchWorkspace, writeClipboardText } from "./actions.tsx";
import { fileKey, wtDiffKey } from "./keys.ts";
import { findWorktreeFamily, hostFsDraftWorkspace, openWorkspaceFile } from "./model/file-navigation.ts";
import {
  FILE_RESOURCE_STALE_MS,
  fileResourceBytes,
  prefetchWorkspaceFile,
  preloadPreviewRendererForPath,
  takePrefetchedStreamTicket,
} from "./model/file-preload.ts";
import {
  consumeFileLine,
  discardFileDraft,
  type FileJumpRequest,
  type FileViewMode,
  type FileViewState,
  getFileViewMode,
  getFileViewState,
  hydrateFileSession,
  notifyWorkspaceFilesChanged,
  reloadFileSession,
  removeFileSessions,
  renameFileSessions,
  requestFileJump,
  requestFileLine,
  saveFileSession,
  setFileDraft,
  setFileViewMode,
  setFileViewState,
  takePreloadLine,
  toggleFileLock,
  useFileSession,
} from "./model/file-sessions.ts";
import { fileMentionToken } from "./model/mentions.ts";
import {
  buildJsonNodeSelection,
  deliverSelectionToTarget,
  type FileSelectionPayload,
  formatSelectionCopyRef,
  resolveHandoffTargets,
} from "./model/selection-handoff.ts";
import {
  FileNameCopyButton,
  type PreviewSkeletonKind,
  PreviewSplit,
  PreviewStatus,
  useCopyFeedback,
} from "./preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "./preview/header-slot.tsx";
import { formatParsedJson, type JsonValidation, validateJson } from "./preview/json-model.ts";
import {
  CsvPreview,
  DocumentPreview,
  HtmlPreview,
  JsonPreview,
  MediaPreview,
  OfficePreview,
  PdfPreview,
  SourcePreview,
} from "./preview/lazy-previews.ts";
import type { MediaSiblingImage } from "./preview/MediaPreview.tsx";
import { parseMarkdownDocument, toggleMarkdownTask } from "./preview/markdown-doc.ts";
import { playbackSource } from "./preview/media-playback.ts";
import { PreviewFileContext } from "./preview/preview-position.ts";
import { buildSelectionTargetMenuItems } from "./preview/SelectionHandoffBar.tsx";
import type { SourceSelection } from "./preview/SourcePreview.tsx";
import { useVideoTransfer } from "./preview/VideoDownload.tsx";
import { FileActions, fileTransferMenu, workspaceFileSource } from "./rich/FileActions.tsx";
import { type LightboxImageItem, useImageLightbox } from "./rich/ImageLightbox.tsx";
import { warmPreviewImageBlob } from "./rich/image-decode-cache.ts";
import { resolveLocalWorkspaceFilePath, saveMediaFile } from "./rich/media-actions.ts";
import { mediaUrlPool } from "./rich/media-pool.ts";
import { prepareSvgTextBlob } from "./rich/svg-utils.ts";
import { splitColonLocation } from "./rich/workspace-href.ts";

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function useDebounced<T>(value: T, ms: number, active = true): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (!active) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms, active]);
  return active ? debounced : value;
}

type FileResource = FileContent | Blob;
type Read =
  | { kind: "text"; content: FileContent }
  | { kind: "binary"; content: Blob }
  | { kind: "stream"; url: string; size: number; mime: string; expiresAt?: number | undefined }
  | { kind: "playback"; playback: FilePlayback }
  | { kind: "range"; size: number; mime: string }
  | { kind: "error"; message: string; tooLarge: boolean; relayLargeMedia?: boolean };

export interface EmbeddedFileViewOptions {
  /** Replaces the leading path/icon slot (e.g. Spec file chips). */
  headerLeading?: ReactNode | undefined;
  /** Hides the default filename/path segment inside `.fv-head`. */
  hidePath?: boolean | undefined;
  /** Let an enclosing view own file stepping and actions while keeping the preview tools. */
  navigation?: {
    controls: ReactNode;
    openMenu: (anchor: HTMLElement, viewerItems: MenuItem[], reload: () => void) => void;
  };
  /** Invoked after a successful save or interactive checkbox write. */
  onSaved?: (() => void) | undefined;
}

export function FileView({
  ws,
  path,
  paneId,
  embedded,
}: {
  ws: string;
  path: string;
  paneId?: string;
  embedded?: EmbeddedFileViewOptions | undefined;
}) {
  const api = useShell();
  const hidden = useTabHidden();
  const tier = useFormTier();
  const splitCap = useStageSplitCapability();
  const env = useDeviceEnvironment();
  const t = useT();
  const host = useHostStore();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const [narrowContainer, setNarrowContainer] = useState(false);
  const allWorkspaces = useHostTree((s) => s.workspaces);
  const companionId = parseCompanionFsWorkspaceId(ws);
  const specId = parseSpecFsWorkspaceId(ws);
  const hostFs = parseHostFsWorkspaceId(ws);
  const companionOwner = useHostTree((s) =>
    companionId ? (s.allCompanions ?? s.companions ?? []).find((p) => p.companionId === companionId) : undefined,
  );
  const specOwner = useHostTree((s) => (specId ? (s.specs ?? []).find((sp) => sp.id === specId) : undefined));
  const workspace = companionId || specId || hostFs ? undefined : allWorkspaces.find((w) => w.id === ws);
  const wtFamily = useMemo(() => findWorktreeFamily(workspace, allWorkspaces), [allWorkspaces, workspace]);
  const activeGroupWs = useUi((s) => s.ws);
  const isCrossWorkspace = Boolean(!companionId && !specId && !hostFs && activeGroupWs && activeGroupWs !== ws);
  const wsName = workspace?.name ?? companionOwner?.name ?? specOwner?.title ?? "";
  const rootPath = hostFs
    ? hostFsRootPath(hostFs.root)
    : (workspace?.path ?? companionOwner?.workspacePath ?? specOwner?.rootPath ?? "");
  const isArchived = Boolean(workspace?.archived || companionOwner?.status === "archived");
  const cursorLineRef = useRef<number | undefined>(undefined);
  const healedColonRef = useRef<string | null>(null);
  const connection = useHostTree((s) => host.connectionForWorkspace?.(ws) ?? s.connection);
  const canWrite = host.canWriteWorkspace ? host.canWriteWorkspace(ws) : true;
  const format = useMemo(() => binaryFilePreview(path), [path]);
  const markdown = /\.(md|markdown|mdx)$/i.test(path);
  const markup = /\.html?$/i.test(path);
  const delimited = /\.(csv|tsv)$/i.test(path);
  const jsonFile = /\.json$/i.test(path);
  const svg = format?.mime === "image/svg+xml";
  const supportsSplit = markdown || markup || svg;
  const supportsPreviewSwitch = markdown || markup || delimited || svg || jsonFile;

  const defaultMode: FileViewMode = jsonFile ? "source" : supportsPreviewSwitch ? "preview" : "source";
  // Each mounted view can read or edit independently; new views inherit the last choice for this file.
  const [rawMode, setViewMode] = useState<FileViewMode>(
    () => getFileViewMode(ws, path) ?? (api.ui.getState().fileSrc[fileKey(ws, path)] ? "source" : defaultMode),
  );
  const allowSplit = supportsSplit && tier !== "mobile" && !narrowContainer;
  const mode: FileViewMode = rawMode === "split" && !allowSplit ? "source" : rawMode;

  const session = useFileSession(ws, path);
  const [reloadError, setReloadError] = useState<{
    kind: "error";
    message: string;
    tooLarge: boolean;
    relayLargeMedia?: boolean;
  } | null>(null);
  const [reloading, setReloading] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const [relayLargeMedia, setRelayLargeMedia] = useState(false);
  const [allowLargeOverRelay, setAllowLargeOverRelay] = useState(false);
  const [streamRead, setStreamRead] = useState<Read | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [savedToast, setSavedToast] = useState(false);
  const previewScrollSyncRef = useRef<((ratio: number) => void) | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const reloadCtrlRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const lastImageRef = useRef<{ ws: string; path: string; blob: Blob; mime: string } | null>(null);

  // Sync per-file local state synchronously during render when FileView stays mounted across sibling navigation.
  const targetKey = `${ws}\0${path}`;
  const [prevTargetKey, setPrevTargetKey] = useState(targetKey);
  if (prevTargetKey !== targetKey) {
    setPrevTargetKey(targetKey);
    setStreamRead(null);
    setReloadError(null);
    setTooLarge(false);
    setRelayLargeMedia(false);
    setAllowLargeOverRelay(false);
    setSavedToast(false);
    setViewMode(getFileViewMode(ws, path) ?? (api.ui.getState().fileSrc[fileKey(ws, path)] ? "source" : defaultMode));
  }

  const disconnected = connection !== "live";
  const unauthorized = connection === "unauthorized";
  const isTextBacked = !format || svg;
  const isStreamableBinary = format?.kind === "video" || format?.kind === "audio" || format?.kind === "pdf";
  const isImageFile = format?.kind === "image";
  const skeletonKind: PreviewSkeletonKind =
    format?.kind === "image"
      ? "image"
      : format?.kind === "video"
        ? "video"
        : format?.kind === "audio"
          ? "audio"
          : format?.kind === "pdf"
            ? "pdf"
            : format?.kind === "pptx"
              ? "slide"
              : format?.kind === "xlsx" || delimited
                ? "table"
                : format?.kind === "docx" || markdown
                  ? "document"
                  : jsonFile
                    ? "json"
                    : "code";
  const resourceKey =
    format && !svg ? `filePreview:${ws}:${path}${allowLargeOverRelay ? ":large" : ""}` : `file:${ws}:${path}`;
  const resourceTags = useMemo(() => ["files", `files:${ws}`], [ws]);
  const tRef = useRef(t);
  tRef.current = t;
  const lightbox = useImageLightbox();
  const headerHost = usePreviewHeaderHost();

  useEffect(() => {
    preloadPreviewRendererForPath(path, mode);
  }, [mode, path]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reloadCtrlRef.current?.abort();
      reloadCtrlRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let pendingWidth: number | null = null;
    const sync = (w: number) => {
      if (w <= 0) return;
      // 24px hysteresis deadband around 640px prevents divider-drag mode oscillation.
      setNarrowContainer((prev) => (prev ? w < 652 : w < 628));
    };
    if (el.clientWidth > 0) setNarrowContainer(el.clientWidth < 640);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (isShellResizing()) {
        pendingWidth = w;
        return;
      }
      sync(w);
    });
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingWidth !== null) {
        const w = pendingWidth;
        pendingWidth = null;
        sync(w);
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      stopShellResize();
    };
  }, []);

  const setMode = useCallback(
    (next: FileViewMode) => {
      setViewMode(next);
      setFileViewMode(ws, path, next);
      api.ui.getState().set((s) => ({ fileSrc: { ...s.fileSrc, [fileKey(ws, path)]: next === "source" } }));
    },
    [api.ui, path, ws],
  );

  // Load non-streamed files through shared ResourceCache SWR (zero spinner flash on tab return).
  // Large video/audio/PDF files bypass ResourceCache via direct HTTP Range tickets below so a single
  // 128 MB video never evicts the 32 MiB workspace cache.
  const resource = useHostResource<FileResource>(
    host,
    unauthorized || isStreamableBinary ? null : resourceKey,
    async (signal) => {
      if (mountedRef.current) {
        setTooLarge(false);
        setRelayLargeMedia(false);
        setReloadError(null);
      }
      try {
        const previewOpts = allowLargeOverRelay ? { allowLarge: true } : undefined;
        if (svg) {
          const content = await host.client.readFile(ws, path, signal);
          if (content.text !== null) return content;
          return await host.client.readFilePreview(ws, path, signal, undefined, previewOpts);
        }
        if (format) {
          // Keep the same media source across background invalidations of an unchanged file.
          const previous = host.resources?.peek<FileResource>(resourceKey)?.data;
          return await host.client.readFilePreview(
            ws,
            path,
            signal,
            previous instanceof Blob ? previous : undefined,
            previewOpts,
          );
        }
        return await host.client.readFile(ws, path, signal);
      } catch (err: unknown) {
        if (!signal.aborted && mountedRef.current) {
          const isRelayGate = err instanceof HostRequestError && err.code === "relay_large_media";
          setRelayLargeMedia(isRelayGate);
          setTooLarge(!isRelayGate && err instanceof HostRequestError && err.status === 413);
        }
        throw err;
      }
    },
    {
      staleTimeMs: FILE_RESOURCE_STALE_MS,
      sizeOf: fileResourceBytes,
      tags: resourceTags,
      enabled: !hidden && !disconnected && !isStreamableBinary,
      keepPreviousData: true,
    },
  );

  const parentDir = useMemo(() => {
    const idx = path.lastIndexOf("/");
    return idx >= 0 ? path.slice(0, idx) : "";
  }, [path]);
  const openPlayback = useCallback(
    async (signal: AbortSignal, largeOnly: boolean) => {
      const kind = format?.kind;
      if ((kind !== "audio" && kind !== "video") || !host.client.openFilePlayback || !playbackSource(kind)) return null;
      if (largeOnly && !allowLargeOverRelay) {
        const dir = host.resources?.peek<FileEntry[]>(`dir:${ws}:${parentDir}`);
        const size = dir && !dir.stale ? dir.data.find((entry) => entry.path === path)?.size : null;
        if (size != null && size <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES) return null;
      }
      const playback = await host.client.openFilePlayback(ws, path, {
        signal,
        largeOnly,
        allowLarge: allowLargeOverRelay,
      });
      return playback && playbackSource(kind, playback.hasAudio) ? playback : null;
    },
    [allowLargeOverRelay, format?.kind, host.client, host.resources, parentDir, path, ws],
  );
  const recoverPlayback = useCallback(
    async (signal: AbortSignal) => {
      const playback = await openPlayback(signal, false);
      if (!playback || signal.aborted) return false;
      setStreamRead({ kind: "playback", playback });
      return true;
    },
    [openPlayback],
  );
  const readStream = useCallback(
    async (signal: AbortSignal, prefetch: boolean): Promise<Read> => {
      const local = prefetch && cachedLocalPreview(host, ws, path);
      if (local) return { kind: "binary", content: local };
      const cached = prefetch ? takePrefetchedStreamTicket(ws, path) : null;
      const ticket =
        cached?.status === "ready"
          ? cached.ticket
          : cached?.status === "pending"
            ? await cached.promise
            : await host.client.createFileStreamTicket?.(ws, path, signal);
      signal.throwIfAborted();
      if (ticket?.url)
        return { kind: "stream", url: ticket.url, size: ticket.size, mime: ticket.mime, expiresAt: ticket.expiresAt };
      if (format?.kind === "pdf" && host.client.probeFilePreview && host.client.readFilePreviewRange) {
        const probed = await host.client.probeFilePreview(ws, path, signal).catch(() => null);
        signal.throwIfAborted();
        if (probed && probed.size > 0 && probed.acceptRanges) {
          return { kind: "range", size: probed.size, mime: probed.mime };
        }
      } else if (format?.kind === "video" || format?.kind === "audio") {
        const playback = await openPlayback(signal, true);
        signal.throwIfAborted();
        if (playback) return { kind: "playback", playback };
      }
      const content = await host.client.readFilePreview(
        ws,
        path,
        signal,
        undefined,
        allowLargeOverRelay ? { allowLarge: true } : undefined,
      );
      return { kind: "binary", content };
    },
    [allowLargeOverRelay, format?.kind, host, openPlayback, path, ws],
  );

  const canResumeMedia = useEffectEvent(() => {
    // Replacing a PDF's source destroys its document, scroll position and
    // zoom. Keep it mounted under the same expiry and reconnect rules.
    if (streamRead?.kind === "stream") return (streamRead.expiresAt ?? 0) > Date.now();
    return streamRead?.kind === "playback" || streamRead?.kind === "binary" || streamRead?.kind === "range";
  });
  const refreshAfterReconnect = useRef(false);
  useEffect(() => {
    if (!isStreamableBinary || unauthorized) {
      setStreamRead(null);
      return;
    }
    if (disconnected) {
      refreshAfterReconnect.current = true;
      return;
    }
    if (hidden || (!refreshAfterReconnect.current && canResumeMedia())) return;
    refreshAfterReconnect.current = false;
    const ac = new AbortController();
    let active = true;
    setReloadError(null);
    setTooLarge(false);

    const loadStream = async () => {
      try {
        const result = await readStream(ac.signal, true);
        if (!active || ac.signal.aborted) return;
        setStreamRead(result);
      } catch (err: unknown) {
        if (!active || ac.signal.aborted) return;
        const isRelayGate = err instanceof HostRequestError && err.code === "relay_large_media";
        setStreamRead({
          kind: "error",
          message: formatUserError(err, tRef.current),
          tooLarge: !isRelayGate && err instanceof HostRequestError && err.status === 413,
          relayLargeMedia: isRelayGate,
        });
      }
    };

    void loadStream();
    return () => {
      active = false;
      ac.abort();
    };
  }, [disconnected, hidden, isStreamableBinary, readStream, unauthorized]);

  // Share the Files sidebar's `dir:<ws>:<parentDir>` ResourceCache entry for instant sibling image browsing.
  const browseDirectory = isImageFile && !embedded?.navigation;
  const dirResource = useHostResource<FileEntry[]>(
    host,
    browseDirectory && !unauthorized ? `dir:${ws}:${parentDir}` : null,
    (signal) => host.client.listFiles(ws, parentDir, signal),
    {
      staleTimeMs: 10_000,
      tags: resourceTags,
      enabled: !hidden && !disconnected && browseDirectory,
    },
  );
  const siblingImages = useMemo<MediaSiblingImage[]>(() => {
    if (!isImageFile || !dirResource.data?.length) return [];
    return dirResource.data
      .filter((entry) => entry.kind === "file" && binaryFilePreview(entry.path)?.kind === "image")
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))
      .map((entry) => ({ path: entry.path, name: entry.name }));
  }, [dirResource.data, isImageFile]);

  const handleSelectSiblingImage = useCallback(
    (targetPath: string) => {
      if (targetPath === path) return;
      openWorkspaceFile(api, { workspaceId: ws, path: targetPath, replaceKey: fileKey(ws, path) });
    },
    [api, path, ws],
  );

  const handlePrefetchSiblingImage = useCallback(
    (targetPath: string) => {
      if (!targetPath || targetPath === path) return;
      prefetchWorkspaceFile(host, ws, targetPath, { priority: "hover" });
    },
    [host, path, ws],
  );

  // Speculatively warm & pre-decode ±1..±2 sibling images in ResourceCache + mediaUrlPool
  // so rapid keyboard/swipe/hold paging renders on Frame 0 with zero flicker.
  useEffect(() => {
    if (
      !isImageFile ||
      hidden ||
      disconnected ||
      unauthorized ||
      siblingImages.length <= 1 ||
      (host.routeKindForResource?.(ws) ?? host.client.getRouteKind?.()) === "relay"
    ) {
      return;
    }
    const idx = siblingImages.findIndex((item) => item.path === path);
    if (idx < 0) return;
    const ac = new AbortController();
    const offsets = [1, -1, 2, -2];
    const seen = new Set<string>([path]);
    for (const delta of offsets) {
      const target = siblingImages[(idx + delta + siblingImages.length) % siblingImages.length];
      if (!target || seen.has(target.path)) continue;
      seen.add(target.path);
      const targetSvg = binaryFilePreview(target.path)?.mime === "image/svg+xml";
      const targetKey = targetSvg ? `file:${ws}:${target.path}` : `filePreview:${ws}:${target.path}`;
      const cached = host.resources?.peek<FileResource>(targetKey);
      if (cached && !cached.stale && cached.data instanceof Blob) {
        void warmPreviewImageBlob("file-preview", `${ws}:${target.path}`, cached.data, ac.signal);
      } else if (targetSvg && cached && !cached.stale && !(cached.data instanceof Blob) && cached.data.text !== null) {
        const svgBlob = prepareSvgTextBlob(cached.data.text);
        if (svgBlob) void warmPreviewImageBlob("file-preview", `${ws}:${target.path}`, svgBlob, ac.signal);
      } else {
        prefetchWorkspaceFile(host, ws, target.path, { priority: "hover" });
      }
    }
    return () => ac.abort();
  }, [disconnected, hidden, host, isImageFile, path, siblingImages, unauthorized, ws]);

  const svgLiveBlobRef = useRef<Blob | null>(null);
  const activeTextRef = useRef<string | null>(null);

  const handleOpenImageLightbox = useCallback(() => {
    if (!lightbox || !isImageFile) return;
    const currentBlob = resource.data instanceof Blob ? resource.data : svg ? svgLiveBlobRef.current : null;
    const list = siblingImages.length > 0 ? siblingImages : [{ path, name: path.split("/").at(-1) ?? path }];
    const isRelay = (host.routeKindForResource?.(ws) ?? host.client.getRouteKind?.()) === "relay";
    const readSiblingBlob = (targetPath: string, signal: AbortSignal, allowLarge: boolean): Promise<Blob> => {
      const key = `filePreview:${ws}:${targetPath}`;
      const previewOpts = allowLarge ? { allowLarge: true } : undefined;
      if (host.resources) {
        return host.resources.read<Blob>(
          key,
          (sig) => {
            const prev = host.resources?.peek<FileResource>(key)?.data;
            return prev instanceof Blob
              ? host.client.readFilePreview(ws, targetPath, sig, prev, previewOpts)
              : host.client.readFilePreview(ws, targetPath, sig, undefined, previewOpts);
          },
          {
            staleTimeMs: FILE_RESOURCE_STALE_MS,
            sizeOf: fileResourceBytes,
            tags: resourceTags,
            ...(allowLarge ? { force: true } : {}),
            signal,
          },
        );
      }
      return host.client.readFilePreview(ws, targetPath, signal, undefined, previewOpts);
    };
    const items: LightboxImageItem[] = list.map((img) => {
      const isItemSvg = binaryFilePreview(img.path)?.mime === "image/svg+xml";
      const cachedRes = host.resources?.peek<FileResource>(
        isItemSvg ? `file:${ws}:${img.path}` : `filePreview:${ws}:${img.path}`,
      );
      let warmBlob: Blob | null = null;
      if (img.path === path) {
        warmBlob = currentBlob;
      } else if (cachedRes && !cachedRes.stale) {
        if (cachedRes.data instanceof Blob) {
          warmBlob = cachedRes.data;
        } else if (isItemSvg && cachedRes.data.text !== null) {
          warmBlob = prepareSvgTextBlob(cachedRes.data.text);
        }
      }
      const previewUrl =
        mediaUrlPool.peek("file-preview", `${ws}:${img.path}`) ??
        mediaUrlPool.peek("lightbox", `ws:${ws}:${img.path}`) ??
        null;
      const itemLocalPath = resolveLocalWorkspaceFilePath(host, ws, img.path);
      const itemRawBlob =
        isItemSvg && img.path === path && activeTextRef.current !== null
          ? new Blob([activeTextRef.current], { type: "image/svg+xml;charset=utf-8" })
          : !isItemSvg
            ? warmBlob
            : null;
      const createTicket = host.client.createFileStreamTicket;
      const loadStreamUrl =
        typeof createTicket === "function"
          ? () =>
              createTicket(ws, img.path, { download: true })
                .then((ticket) => ticket?.url ?? null)
                .catch(() => null)
          : undefined;
      return {
        id: `ws:${ws}:${img.path}`,
        name: img.name,
        fileName: img.name,
        mime: binaryFilePreview(img.path)?.mime ?? (isItemSvg ? "image/svg+xml" : null),
        sourcePath: img.path,
        ...(itemLocalPath ? { localPath: itemLocalPath } : {}),
        ...(itemLocalPath && api.platform.revealPath
          ? { onReveal: () => api.platform.revealPath?.(itemLocalPath) }
          : {}),
        previewUrl,
        ...(warmBlob ? { blob: warmBlob } : {}),
        ...(itemRawBlob ? { rawBlob: itemRawBlob } : {}),
        loadFull: (signal) => readSiblingBlob(img.path, signal, true),
        loadRawFull: (signal) => readSiblingBlob(img.path, signal, true),
        ...(loadStreamUrl ? { loadStreamUrl } : {}),
        ...(!isRelay ? { prefetch: (signal) => readSiblingBlob(img.path, signal, false) } : {}),
      };
    });
    const idx = Math.max(
      0,
      list.findIndex((img) => img.path === path),
    );
    lightbox.open(items, idx);
  }, [api.platform, host, isImageFile, lightbox, path, resource.data, resourceTags, siblingImages, svg, ws]);

  const readPdfRange = useMemo(() => {
    const reader = host.client.readFilePreviewRange;
    if (format?.kind !== "pdf" || typeof reader !== "function") return undefined;
    return (range: { start: number; end: number }, signal: AbortSignal) => reader(ws, path, range, signal);
  }, [format?.kind, host.client, path, ws]);

  useLayoutEffect(() => {
    const content = resource.data;
    if (!content || content instanceof Blob) return;
    if (content.text !== null) {
      hydrateFileSession(ws, content);
      const preload = takePreloadLine(ws, path);
      if (preload) requestFileJump(ws, path, preload);
    }
  }, [path, resource.data, ws]);

  // Recover gracefully when a stale/legacy tab key carries an embedded `:line[:col]` suffix (e.g. `index.ts:181`) and 404s.
  const colonRecovery = useMemo(() => {
    const split = splitColonLocation(path);
    return split.location.line !== undefined && split.path !== path ? split : null;
  }, [path]);

  useEffect(() => {
    const key = fileKey(ws, path);
    if (healedColonRef.current !== null && healedColonRef.current !== key) {
      healedColonRef.current = null;
    }
    if (!colonRecovery || healedColonRef.current === key || unauthorized || disconnected) return;
    if (resource.data || !resource.error) return;
    healedColonRef.current = key;
    openWorkspaceFile(api, {
      workspaceId: ws,
      path: colonRecovery.path,
      line: colonRecovery.location.line,
      col: colonRecovery.location.col,
      endLine: colonRecovery.location.endLine,
      replaceKey: key,
    });
  }, [api, colonRecovery, disconnected, path, resource.data, resource.error, unauthorized, ws]);

  useEffect(() => {
    if (unauthorized) setReloadError(null);
  }, [unauthorized]);

  const sessionPath = session?.path;
  const sessionDiskText = session?.diskText;
  const sessionDiskVersion = session?.diskVersion;
  const sessionDiskSize = session?.diskSize;
  const sessionTruncated = session?.truncated;
  const sessionFileContent = useMemo<FileContent | null>(
    () =>
      sessionPath !== undefined &&
      sessionDiskText !== undefined &&
      sessionDiskVersion !== undefined &&
      sessionDiskSize !== undefined &&
      sessionTruncated !== undefined
        ? {
            path: sessionPath,
            text: sessionDiskText,
            version: sessionDiskVersion,
            size: sessionDiskSize,
            truncated: sessionTruncated,
          }
        : null,
    [sessionPath, sessionDiskText, sessionDiskVersion, sessionDiskSize, sessionTruncated],
  );

  const read = useMemo<Read | null>(() => {
    if (unauthorized) return null;
    if (isStreamableBinary) {
      if (reloadError) return reloadError;
      return streamRead;
    }
    if (resource.data instanceof Blob) return { kind: "binary", content: resource.data };
    if (resource.data) return { kind: "text", content: resource.data };
    if (sessionFileContent) return { kind: "text", content: sessionFileContent };
    if (reloadError) return reloadError;
    if (resource.error) return { kind: "error", message: resource.error, tooLarge, relayLargeMedia };
    return null;
  }, [
    isStreamableBinary,
    relayLargeMedia,
    reloadError,
    resource.data,
    resource.error,
    sessionFileContent,
    streamRead,
    tooLarge,
    unauthorized,
  ]);

  const fileTargetKey = `${ws}\0${path}`;
  const activeText = session?.draftText ?? (read?.kind === "text" ? read.content.text : null);
  const [svgBlobState, setSvgBlobState] = useState<{ key: string; text: string } | null>(() =>
    svg && activeText !== null ? { key: fileTargetKey, text: activeText } : null,
  );
  const svgBlobText = svgBlobState?.key === fileTargetKey ? svgBlobState.text : null;

  // If a jump-to-line arrives while viewing Preview/Tree, switch cleanly to Source;
  // if a heading anchor arrives on Markdown while in raw Source, keep/switch to Preview.
  const focused = useUi((s) => !paneId || (s.groups[api.scope(s)]?.focus ?? "p1") === paneId);
  const pending = focused && !hidden ? (session?.pendingLine ?? null) : null;
  useEffect(() => {
    if (!pending) return;
    if (pending.line != null && mode === "preview") {
      setMode("source");
    } else if (pending.line == null && pending.anchor && markdown && mode === "source") {
      setMode("preview");
    }
  }, [pending, mode, setMode, markdown]);

  // Brief "Saved" badge animation after save completes.
  useEffect(() => {
    if (!session?.savedAt) return;
    setSavedToast(true);
    const timer = setTimeout(() => setSavedToast(false), 1800);
    return () => clearTimeout(timer);
  }, [session?.savedAt]);

  // Keep local CodeMirror editing available offline/reconnecting so unsaved drafts are never locked out.
  // Also infer initial writability from already-loaded text content before the first session hydration commits
  // so SourcePreview never flashes a 1-frame Read-Only -> Editable toolbar layout shift on cold open.
  const editable =
    isTextBacked &&
    (session
      ? !session.truncated && !session.locked
      : Boolean(read?.kind === "text" && read.content.text !== null && !read.content.truncated)) &&
    !unauthorized &&
    canWrite &&
    !isArchived;

  const handleSave = useCallback(
    async (force = false) => {
      if (!session || session.truncated || !canWrite) return;
      if (disconnected) {
        api.overlays.toast(t("file.offlineSaveHint"), { kind: "info" });
        return;
      }
      if (!session.dirty && !force) return;
      const result = await saveFileSession(host, ws, path, { force });
      if (result.ok) {
        host.resources?.prime(resourceKey, result.content, {
          tags: resourceTags,
          staleTimeMs: FILE_RESOURCE_STALE_MS,
          sizeOf: fileResourceBytes,
        });
        api.overlays.toast(t("file.savedToast", { name: path.split("/").at(-1) ?? path }), { kind: "ok" });
        embedded?.onSaved?.();
      } else if (!result.conflict) {
        api.overlays.toast(result.error, { kind: "err" });
      }
    },
    [api.overlays, canWrite, disconnected, embedded, host, path, resourceKey, resourceTags, session, t, ws],
  );

  // Intercept configurable editor save shortcut (default ⌘S / Ctrl+S) inside this FileView.
  const saveKbd = useShortcutChord("file-save");
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["editor"] }) === "file-save") {
      e.preventDefault();
      e.stopPropagation();
      if (editable && session?.dirty) void handleSave(false);
    }
  };

  const name = path.split("/").at(-1) ?? path;
  const dir = path.slice(0, -name.length);
  const fullPath = absoluteFilePath(ws, rootPath, path) ?? path;
  const original = workspaceFileSource(api, ws, path);
  const localFilePath = original.localPath;
  const reveal = localFilePath && api.platform.revealPath ? () => api.platform.revealPath?.(localFilePath) : undefined;
  const tabKey = fileKey(ws, path);
  const nameCopy = useCopyFeedback(tabKey);
  const reloadFeedback = useReloadFeedback(tabKey, {
    onDone: () => api.overlays.toast(t("file.reloadedToast", { name }), { kind: "ok", ms: 1800 }),
  });

  const copyText = useCallback(
    (text: string, okMessage: string, onCopied?: () => void) => {
      void writeClipboardText(text).then((ok) => {
        if (!mountedRef.current) return;
        if (ok) {
          triggerHaptic(api.platform, api.ui, "light");
          onCopied?.();
          api.overlays.toast(okMessage, { kind: "ok" });
        } else {
          api.overlays.toast(t("common.copyFailed"), { kind: "err" });
        }
      });
    },
    [api.overlays, api.platform, api.ui, t],
  );

  const reloadFromDisk = useCallback(
    async (skipConfirm = false) => {
      if (disconnected) return;
      if (session?.dirty && !skipConfirm) {
        const ok = await api.overlays.confirm({
          title: t("file.reloadDiscardTitle"),
          body: t("file.reloadDiscardBody"),
          ok: t("file.reloadDiscardOk"),
          danger: true,
        });
        if (!ok || !mountedRef.current) return;
      }
      triggerHaptic(api.platform, api.ui, "light");
      await reloadFeedback.run(async () => {
        reloadCtrlRef.current?.abort();
        const controller = new AbortController();
        reloadCtrlRef.current = controller;
        if (mountedRef.current) {
          setReloadError(null);
          setReloading(true);
        }
        try {
          const previewOpts = allowLargeOverRelay ? { allowLarge: true } : undefined;
          if (isTextBacked) {
            const fresh = await host.client.readFile(ws, path, controller.signal);
            if (controller.signal.aborted || !mountedRef.current) return false;
            if (fresh.text !== null) {
              reloadFileSession(ws, fresh);
              host.resources?.prime(resourceKey, fresh, {
                tags: resourceTags,
                staleTimeMs: FILE_RESOURCE_STALE_MS,
                sizeOf: fileResourceBytes,
              });
            } else if (svg) {
              const blob = await host.client.readFilePreview(ws, path, controller.signal, undefined, previewOpts);
              if (controller.signal.aborted || !mountedRef.current) return false;
              host.resources?.prime(resourceKey, blob, { tags: resourceTags, staleTimeMs: FILE_RESOURCE_STALE_MS });
            } else {
              host.resources?.prime(resourceKey, fresh, {
                tags: resourceTags,
                staleTimeMs: FILE_RESOURCE_STALE_MS,
                sizeOf: fileResourceBytes,
              });
            }
          } else if (isStreamableBinary) {
            const result = await readStream(controller.signal, false);
            if (controller.signal.aborted || !mountedRef.current) return false;
            setStreamRead(result);
            setAttempt((n) => n + 1);
          } else {
            const blob = await host.client.readFilePreview(ws, path, controller.signal, undefined, previewOpts);
            if (controller.signal.aborted || !mountedRef.current) return false;
            host.resources?.prime(resourceKey, blob, { tags: resourceTags, staleTimeMs: FILE_RESOURCE_STALE_MS });
            setAttempt((n) => n + 1);
          }
          return true;
        } catch (err: unknown) {
          if (controller.signal.aborted || !mountedRef.current) return false;
          const isRelayGate = err instanceof HostRequestError && err.code === "relay_large_media";
          setReloadError({
            kind: "error",
            message: formatUserError(err, t),
            tooLarge: !isRelayGate && err instanceof HostRequestError && err.status === 413,
            relayLargeMedia: isRelayGate,
          });
          return false;
        } finally {
          if (reloadCtrlRef.current === controller) {
            reloadCtrlRef.current = null;
            if (mountedRef.current) setReloading(false);
          }
        }
      });
    },
    [
      allowLargeOverRelay,
      api.overlays,
      api.platform,
      api.ui,
      disconnected,
      host.client,
      host.resources,
      isStreamableBinary,
      isTextBacked,
      path,
      readStream,
      reloadFeedback.run,
      resourceKey,
      resourceTags,
      session?.dirty,
      svg,
      t,
      ws,
    ],
  );

  const availableRetry = disconnected
    ? undefined
    : () => {
        void reloadFromDisk(true);
      };

  const giveToAgent = (selection?: SourceSelection) => {
    if (selection) {
      const resolved = resolveHandoffTargets(api, ws, paneId);
      if (!resolved.defaultTarget) return;
      const payload: FileSelectionPayload = {
        sourceWorkspaceId: ws,
        path,
        fullPath,
        name,
        fromLine: selection.fromLine,
        toLine: selection.toLine,
        text: selection.text,
        charCount: selection.charCount ?? selection.text.length,
        referenceOnly: selection.referenceOnly,
        sourceBranch: workspace?.branch ?? null,
        origin: "source",
      };
      deliverSelectionToTarget(api, payload, resolved.defaultTarget, {
        paneId,
        adjacentTabKey: resolved.adjacentTabKey,
      });
      return;
    }
    if (companionId) {
      if (!companionOwner || companionOwner.status === "archived") return;
      if (!api.ui.getState().companionPreviewAccepted) return api.requestCompanionPreview(() => giveToAgent());
      const draftTarget = `companion-main:${companionId}`;
      const prev = api.ui.getState().drafts[draftTarget] ?? host.getState().companionDrafts?.[companionId]?.text ?? "";
      const refText = `${fileMentionToken(path)} `;
      const next = prev.trim() ? `${prev.trimEnd()}\n${refText}` : refText;
      api.ui.getState().set((s) => ({ drafts: { ...s.drafts, [draftTarget]: next } }));
      void host.saveCompanionDraft?.(companionId, { text: next, matterId: null, mode: "queue" });
      api.openTab(`companion-talk:${companionId}`, { dest: "companion" });
      return;
    }
    if (hostFs) {
      const targetWs = hostFsDraftWorkspace(api, ws);
      if (!targetWs) return;
      openAgentDraftWithContext(
        api,
        targetWs,
        `${fileMentionToken(fullPath)} `,
        undefined,
        paneId ? { paneId } : undefined,
      );
      return;
    }
    if (!workspace || workspace.archived) return;
    openAgentDraftWithContext(api, ws, `${fileMentionToken(path)} `, undefined, paneId ? { paneId } : undefined);
  };

  const handleSendJsonNode = useCallback(
    (jsonPath: string, value: unknown, anchor: HTMLElement) => {
      const resolved = resolveHandoffTargets(api, ws, paneId);
      if (!resolved.defaultTarget) return;
      const payload = buildJsonNodeSelection({
        sourceWorkspaceId: ws,
        path: hostFs ? fullPath : path,
        jsonPath,
        value,
        sourceBranch: workspace?.branch ?? null,
      });
      const copyRef = formatSelectionCopyRef(payload);
      const items = buildSelectionTargetMenuItems({
        api,
        selection: payload,
        resolved,
        paneId,
        onSelectTarget: (target, extra) => {
          deliverSelectionToTarget(api, payload, target, {
            paneId,
            stayInFile: extra?.stayInFile,
            adjacentTabKey: resolved.adjacentTabKey,
          });
        },
        onCopyRef: () => {
          void writeClipboardText(copyRef).then((ok) => {
            if (ok) api.overlays.toast(t("sel.refCopied", { ref: copyRef }), { kind: "ok", ms: 2000 });
          });
        },
        includeAuxiliary: true,
      });
      if (items.length > 0) api.overlays.menu(anchor, items, { align: "end" });
    },
    [api, fullPath, hostFs, paneId, path, t, workspace?.branch, ws],
  );

  const renameThisFile = () => {
    if (!canWrite || disconnected) return;
    formDialog(api.overlays, {
      title: t("files.renameTitle"),
      ok: t("common.save"),
      fields: [{ id: "path", label: t("files.pathLabel"), value: hostFs ? fullPath : path, mono: true }],
      submit: async (v) => {
        const raw = (v.path ?? "").trim();
        if (!raw) return { field: "path", message: t("common.nameRequired") };
        let next = raw;
        if (hostFs) {
          const located = hostFsLocation(raw, ws);
          if (located && located.workspaceId === ws) {
            next = located.path;
          } else if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
            return { field: "path", message: t("common.nameRequired") };
          }
        }
        if (next === path) return null;
        try {
          const res = await host.client.renameFile(ws, path, next);
          renameFileSessions(ws, res.from, res.to, false);
          api.replaceKey(fileKey(ws, res.from), fileKey(ws, res.to));
          notifyWorkspaceFilesChanged(host, ws, [res.from, res.to]);
          api.overlays.toast(t("files.renamed", { name: res.to.split("/").at(-1) ?? res.to }), { kind: "ok" });
          return null;
        } catch (err: unknown) {
          return { field: "path", message: formatUserError(err, t) };
        }
      },
    });
  };

  const deleteThisFile = async () => {
    if (!canWrite || disconnected) return;
    const ok = await api.overlays.confirm({
      title: t("files.deleteTitle", { name }),
      body: t("files.deleteFileBody", { path: hostFs ? fullPath : path }),
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await host.client.deleteFile(ws, path);
      removeFileSessions(ws, path, false);
      notifyWorkspaceFilesChanged(host, ws, [path]);
      api.closeTab(fileKey(ws, path), undefined, { silent: true });
      api.overlays.toast(t("files.deleted", { name }));
    } catch (err: unknown) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  activeTextRef.current = activeText;
  const rawSvgBlob = useMemo(
    () => (svg && activeText !== null ? new Blob([activeText], { type: "image/svg+xml;charset=utf-8" }) : null),
    [activeText, svg],
  );

  // Only an editable draft or a complete offline snapshot can substitute for original bytes.
  // Never serialize a truncated text preview or the displayed frame of a neighboring image.
  const useDraft = session && !session.truncated && (session.dirty || session.snapshot || disconnected);
  const transfer = useVideoTransfer(format?.kind === "video" ? targetKey : null);
  const downloadSource = useDraft
    ? {
        filename: name,
        mimeType: format?.mime ?? "text/plain;charset=utf-8",
        text: session.draftText,
        platform: api.platform,
        overlays: api.overlays,
        t,
      }
    : { ...original, transfer, mimeType: format?.mime, blob: read?.kind === "binary" ? read.content : null };
  const downloadFile = (mode: SaveClientFileMode = "downloads") => {
    void saveMediaFile({ ...downloadSource, mode });
  };
  const noPreview = read?.kind === "text" && activeText === null;
  const canDownload =
    !unauthorized &&
    Boolean(
      useDraft ||
        read?.kind === "binary" ||
        (read &&
          (read.kind !== "error" || read.tooLarge || read.relayLargeMedia || format) &&
          (!disconnected || localFilePath)),
    );

  // Debounce live text only when a secondary live view (Split Markdown/HTML/SVG or large JSON validation) consumes it.
  const needsLiveDebounce =
    (mode === "split" && (markdown || markup || svg)) ||
    (svg && mode === "preview") ||
    (jsonFile && mode === "source" && (activeText?.length ?? 0) > 24_000);
  const debounceMs = (activeText?.length ?? 0) > 120_000 ? 280 : 160;
  const debouncedText = useDebounced(activeText, debounceMs, needsLiveDebounce);
  useEffect(() => {
    if (!svg) {
      setSvgBlobState((prev) => (prev === null ? prev : null));
      return;
    }
    if (activeText === null) {
      setSvgBlobState((prev) => (prev?.key === fileTargetKey ? prev : null));
      return;
    }
    if (svgBlobText === null) {
      setSvgBlobState({ key: fileTargetKey, text: activeText });
      return;
    }
    if (debouncedText !== null && debouncedText !== svgBlobText) {
      setSvgBlobState({ key: fileTargetKey, text: debouncedText });
    }
  }, [activeText, debouncedText, fileTargetKey, svg, svgBlobText]);
  const effectiveSvgText = svg ? (svgBlobText ?? activeText) : null;
  const svgLiveBlob = useMemo(() => {
    if (!svg || effectiveSvgText === null) return null;
    return prepareSvgTextBlob(effectiveSvgText);
  }, [svg, effectiveSvgText]);
  svgLiveBlobRef.current = svgLiveBlob;

  // Track whether this SVG file has committed Source/Split in this tab so switching Preview <-> Split
  // keeps CodeMirror mounted, while pure Preview browsing across PNG <-> SVG keeps MediaPreview mounted.
  const [svgSourceVisitedKey, setSvgSourceVisitedKey] = useState<string | null>(null);
  useEffect(() => {
    if (svg && mode !== "preview") {
      setSvgSourceVisitedKey(fileTargetKey);
    } else if (svgSourceVisitedKey !== null && svgSourceVisitedKey !== fileTargetKey) {
      setSvgSourceVisitedKey(null);
    }
  }, [fileTargetKey, mode, svg, svgSourceVisitedKey]);

  // Source tools and the lazy tree share the current parse. Large source edits settle before validation.
  const jsonTextForValidation =
    jsonFile && read?.kind === "text" ? (needsLiveDebounce ? debouncedText : activeText) : null;
  const jsonValidation = useMemo(
    () => (jsonTextForValidation === null ? null : validateJson(jsonTextForValidation)),
    [jsonTextForValidation],
  );
  const currentJson = jsonTextForValidation === activeText ? jsonValidation : null;
  // Retain the last settled validation badge while large JSON edits debounce so Format/Minify never jump 80px per keystroke.
  const displayJson = currentJson ?? jsonValidation;
  const jsonValidationPending = displayJson !== null && currentJson === null;

  const handleCursorLine = useCallback((line: number) => {
    cursorLineRef.current = line;
  }, []);
  const handleLineConsumed = useCallback((seq: number) => consumeFileLine(ws, path, seq), [ws, path]);
  const handleDraftChange = useCallback((next: string) => setFileDraft(ws, path, next), [ws, path]);
  const handleDraftSync = useCallback((next: string) => setFileDraft(ws, path, next, { syncEditor: true }), [ws, path]);
  const handleSaveShortcut = useCallback(() => {
    void handleSave(false);
  }, [handleSave]);
  const handleJumpToLine = useCallback(
    (line: number) => {
      setMode("source");
      requestFileLine(ws, path, line);
    },
    [path, setMode, ws],
  );
  const handleEditorScrollRatio = useCallback((ratio: number) => {
    previewScrollSyncRef.current?.(ratio);
  }, []);
  const initialViewState = useMemo(
    () => (mode === "preview" ? undefined : getFileViewState(ws, path)),
    [mode, ws, path],
  );
  const handleSaveViewState = useCallback(
    (state: FileViewState) => {
      setFileViewState(ws, path, { ...getFileViewState(ws, path), ...state });
    },
    [path, ws],
  );
  const warmMode = useCallback(
    (nextMode: FileViewMode) => {
      preloadPreviewRendererForPath(path, nextMode);
    },
    [path],
  );

  const jsonTools =
    jsonFile && mode === "source" && activeText !== null && displayJson && !displayJson.valid ? (
      <button
        type="button"
        className="preview-json-pill"
        data-valid="false"
        data-stale={jsonValidationPending ? "true" : undefined}
        title={displayJson.error}
        onClick={() => {
          if (displayJson.error) {
            api.overlays.toast(displayJson.error, { kind: "err", ms: 4200 });
          }
          if (displayJson.line) {
            setMode("source");
            requestFileLine(ws, path, displayJson.line);
          }
        }}
      >
        {displayJson.line ? t("preview.jsonErrorLine", { line: displayJson.line }) : t("preview.jsonInvalidShort")}
      </button>
    ) : null;

  const canGiveToAgent = companionId
    ? Boolean(companionOwner && companionOwner.status !== "archived")
    : specId
      ? Boolean(
          (specOwner?.workspaceId && allWorkspaces.some((w) => w.id === specOwner.workspaceId && !w.archived)) ||
            allWorkspaces.some((w) => !w.archived),
        )
      : hostFs
        ? Boolean(hostFsDraftWorkspace(api, ws))
        : Boolean(workspace && !workspace.archived);

  const moreMenu = (anchor: HTMLElement) => {
    if (embedded?.navigation) {
      embedded.navigation.openMenu(anchor, headerHost.getMenuItems(), () => void reloadFromDisk());
      return;
    }
    const items: MenuItem[] = [];
    if (session?.dirty) {
      items.push(
        {
          label: t("file.save"),
          icon: "check",
          ...(isVirtualKb ? {} : { kbd: "⌘S" }),
          disabled: !editable || session.saving || disconnected,
          run: () => void handleSave(false),
        },
        {
          label: t("file.discardChanges"),
          icon: "undo",
          danger: true,
          run: () => discardFileDraft(ws, path),
        },
        { sep: true },
      );
    }

    const viewerItems = headerHost.getMenuItems();
    const extraViewItems: MenuItem[] = [];
    if (allowSplit) {
      extraViewItems.push({
        label: t("file.split"),
        icon: "splitR",
        checked: mode === "split",
        run: () => {
          warmMode(mode === "split" ? "preview" : "split");
          setMode(mode === "split" ? "preview" : "split");
        },
      });
    }
    if (jsonFile && mode === "source" && editable && activeText !== null) {
      extraViewItems.push(
        {
          label: t("editor.formatJson"),
          icon: "formatCode",
          disabled: !currentJson?.valid,
          run: () => {
            if (!currentJson) return;
            const formatted = formatParsedJson(currentJson);
            if (formatted !== null) setFileDraft(ws, path, formatted, { syncEditor: true });
          },
        },
        {
          label: t("editor.minifyJson"),
          icon: "minifyCode",
          disabled: !currentJson?.valid,
          run: () => {
            if (!currentJson) return;
            const minified = formatParsedJson(currentJson, true);
            if (minified !== null) setFileDraft(ws, path, minified, { syncEditor: true });
          },
        },
      );
    }

    items.push(
      {
        label: companionId ? t("companion.talk") : t("file.giveToAgent"),
        icon: companionId ? "comment" : "agent",
        disabled: !canGiveToAgent,
        run: () => giveToAgent(),
      },
      {
        label: t("file.reload"),
        icon: "reload",
        disabled: disconnected || reloading,
        run: () => void reloadFromDisk(false),
      },
    );

    items.push(
      { sep: true },
      ...fileCopyItems(api, { kind: "file", workspaceId: ws, path }, rootPath),
      ...(session
        ? [
            {
              label: t("file.copyContent"),
              icon: "copy" as const,
              run: () => copyText(session.draftText, t("preview.copied")),
            },
          ]
        : []),
    );

    if (viewerItems.length > 0 || extraViewItems.length > 0) {
      items.push({ sep: true }, ...extraViewItems);
      if (extraViewItems.length > 0 && viewerItems.length > 0) items.push({ sep: true });
      items.push(...viewerItems);
    }

    const canSplit = splitCap.mode === "full" || api.group().root.kind === "pane";
    if (canSplit) {
      items.push(
        { sep: true },
        ...foldSubmenu(t("shell.menu.split"), "splitR", [
          ...(splitCap.allowRow
            ? [
                {
                  label: t("shell.splitRight"),
                  icon: "splitR" as const,
                  run: () => api.splitPane("right", paneId),
                },
              ]
            : []),
          ...(splitCap.allowCol
            ? [
                {
                  label: t("shell.splitDown"),
                  icon: "splitD" as const,
                  run: () => api.splitPane("down", paneId),
                },
              ]
            : []),
        ]),
      );
    }

    if (reveal) {
      items.push({
        label: t("ws.reveal"),
        icon: "revealFolder",
        run: reveal,
      });
    }
    if (canDownload) items.push(...fileTransferMenu(downloadSource));
    if (session && canWrite && !session.truncated) {
      items.push(
        { sep: true },
        {
          label: session.locked ? t("editor.unlockEdit") : t("editor.lockReadOnly"),
          icon: session.locked ? "unlock" : "lock",
          run: () => toggleFileLock(ws, path),
        },
      );
    }
    if (canWrite && !disconnected && !isArchived) {
      items.push(
        { sep: true },
        {
          label: t("common.rename"),
          icon: "edit",
          run: renameThisFile,
        },
        {
          label: t("common.delete"),
          icon: "trash",
          danger: true,
          run: () => void deleteThisFile(),
        },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  const siblings = useMemo(() => wtFamily.filter((sib) => sib.id !== ws), [wtFamily, ws]);

  const openWorktreeContextMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [];
    const carryLine = cursorLineRef.current;
    for (const sib of siblings) {
      const sibLabel = sib.branch || sib.name;
      items.push({
        label: t("wt.openFileIn", { branch: sibLabel }),
        sub: formatWorkspacePath(sib.path) || sib.path,
        mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
        run: () =>
          openWorkspaceFile(api, {
            workspaceId: sib.id,
            path,
            ...(carryLine ? { line: carryLine } : {}),
            replaceKey: fileKey(ws, path),
          }),
      });
      if (splitCap.mode !== "single") {
        items.push({
          label: t("wt.openFileBeside", { branch: sibLabel }),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          run: () =>
            openWorkspaceFile(api, {
              workspaceId: sib.id,
              path,
              ...(carryLine ? { line: carryLine } : {}),
              split: splitCap.allowRow ? "right" : "down",
            }),
        });
      }
      if (host.client.worktreeDiff) {
        const baseId = sib.primary ? sib.id : ws;
        const targetId = sib.primary ? ws : sib.id;
        items.push({
          label: t("wt.compareFileWith", { branch: sibLabel }),
          icon: "compare",
          run: () =>
            api.openTab(wtDiffKey(baseId, targetId, path), {
              dest: api.ui.getState().dest === "companion" ? "companion" : "workbench",
              beside: paneId ? { paneId } : true,
            }),
        });
      }
      items.push({ sep: true });
    }
    if (items.at(-1)?.sep) items.pop();
    if (workspace && isCrossWorkspace) {
      if (items.length) items.push({ sep: true });
      items.push({
        label: t("wt.switchConversation", { branch: workspace.branch || workspace.name }),
        icon: "folder",
        run: () => switchWorkspace(api, workspace.id),
      });
    }
    if (items.length) api.overlays.menu(anchor, items, { align: "start" });
  };

  const showWorkspaceBadge = Boolean(!embedded?.navigation && workspace && (wtFamily.length > 1 || isCrossWorkspace));
  const wsBadgeLabel = workspace?.branch || workspace?.name || "";

  const staleRefreshError = read && read.kind !== "error" ? (reloadError?.message ?? resource.error ?? null) : null;
  if (unauthorized || !isImageFile || lastImageRef.current?.ws !== ws) {
    lastImageRef.current = null;
  } else if (read?.kind === "binary" && format) {
    lastImageRef.current = { ws, path, blob: read.content, mime: format.mime };
  } else if (svg && svgLiveBlob) {
    lastImageRef.current = { ws, path, blob: svgLiveBlob, mime: "image/svg+xml" };
  }
  const retainedImage = isImageFile && !read && !unauthorized ? lastImageRef.current : null;
  const previewKeyboardActive = focused && !hidden;

  // Unify pure-image rendering (retained holdover, raster binary images, and pure-preview SVGs)
  // onto one React <MediaPreview> slot so stepping PNG <-> SVG <-> PNG preserves the mounted
  // ImageStage double-buffer and directional cross-slide animation without unmounting.
  const directImagePreview: { blob: Blob; mime: string; cacheKey: string; loading?: boolean } | null = !read
    ? retainedImage
      ? {
          blob: retainedImage.blob,
          mime: retainedImage.mime,
          cacheKey: `${ws}:${retainedImage.path}`,
          loading: true,
        }
      : null
    : read.kind === "binary" && format?.kind === "image"
      ? { blob: read.content, mime: format.mime, cacheKey: `${ws}:${path}` }
      : read.kind === "text" &&
          svg &&
          mode === "preview" &&
          !read.content.truncated &&
          svgLiveBlob &&
          svgSourceVisitedKey !== fileTargetKey
        ? { blob: svgLiveBlob, mime: "image/svg+xml", cacheKey: `${ws}:${path}` }
        : null;

  const pathTitle = hostFs ? fullPath : `${wsName}${workspace?.branch ? ` (${workspace.branch})` : ""} · ${path}`;

  return (
    <PreviewHeaderProvider value={headerHost.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: handles scoped ⌘S save inside active file pane */}
      <div ref={rootRef} className="file-preview" onKeyDown={handleKeyDown}>
        {resource.refreshing || reloading ? <div className="swr-bar" aria-hidden="true" /> : null}
        <div className={`fv-head${embedded ? " is-embedded" : ""}`}>
          {session?.snapshot && <span className="fv-wt-pill">{t("window.snapshot")}</span>}
          {embedded?.headerLeading ? <div className="fv-embedded-lead">{embedded.headerLeading}</div> : null}
          {!embedded?.hidePath ? (
            <>
              <span className="fv-icon" aria-hidden="true">
                <FileIcon name={name} />
              </span>
              {showWorkspaceBadge ? (
                siblings.length > 0 || isCrossWorkspace ? (
                  <button
                    type="button"
                    className={`fv-wt-pill${isCrossWorkspace ? " is-cross" : ""}`}
                    aria-haspopup="menu"
                    data-tip={
                      siblings.length > 0
                        ? `${wsName} (${wsBadgeLabel}) · ${t("wt.familyCount", { n: wtFamily.length })}`
                        : t("file.crossWorkspace", { ws: wsName })
                    }
                    onClick={(e) => openWorktreeContextMenu(e.currentTarget)}
                  >
                    <Icon name={workspace?.git || workspace?.branch ? "branch" : "folder"} cls="xs" />
                    <span className="fv-wt-lbl">{wsBadgeLabel}</span>
                    {wtFamily.length > 1 ? <span className="fv-wt-n num">{wtFamily.length}</span> : null}
                    <Icon name="down" cls="xs" />
                  </button>
                ) : (
                  <span className="fv-wt-pill" title={wsName}>
                    <Icon name="branch" cls="xs" />
                    <span className="fv-wt-lbl">{wsBadgeLabel}</span>
                  </span>
                )
              ) : null}
              <span className="fv-path" title={pathTitle}>
                {hostFs || dir ? <span className="fv-dir">{hostFs ? `${rootPath}${dir}` : dir}</span> : null}
                <FileNameCopyButton
                  name={name}
                  resetKey={tabKey}
                  copied={nameCopy.copied}
                  onClick={() => copyText(name, t("file.nameCopied"), nameCopy.markCopied)}
                />
              </span>
            </>
          ) : null}

          <div className="fv-slot" ref={headerHost.slotRef} />
          {embedded?.navigation ? (
            embedded.navigation.controls
          ) : !noPreview && !unauthorized ? (
            <FileActions key={targetKey} source={downloadSource} revealPath={localFilePath} canDownload={canDownload} />
          ) : null}

          {session?.dirty ? (
            <button
              type="button"
              className="btn sm primary fv-save"
              disabled={!editable || session.saving || disconnected}
              data-tip={disconnected ? t("file.offlineSaveHint") : undefined}
              data-kbd={isVirtualKb ? undefined : saveKbd}
              onClick={() => void handleSave(false)}
            >
              {session.saving ? <span className="spin" /> : <Icon name="check" cls="sm" />}
              {session.saving ? t("file.saving") : t("file.save")}
            </button>
          ) : savedToast ? (
            <span className="fv-saved-pill" role="status">
              <Icon name="check" cls="sm" />
              {t("file.saved")}
            </span>
          ) : null}

          {supportsPreviewSwitch ? (
            <fieldset className="seg preview-mode" aria-label={t("file.view")}>
              {jsonFile ? (
                <>
                  <button
                    type="button"
                    aria-pressed={mode === "source"}
                    onPointerEnter={() => warmMode("source")}
                    onFocus={() => warmMode("source")}
                    onClick={() => setMode("source")}
                  >
                    {t("file.source")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "preview"}
                    onPointerEnter={() => warmMode("preview")}
                    onFocus={() => warmMode("preview")}
                    onClick={() => setMode("preview")}
                  >
                    {t("preview.tree")}
                  </button>
                </>
              ) : delimited ? (
                <>
                  <button
                    type="button"
                    aria-pressed={mode === "preview"}
                    onPointerEnter={() => warmMode("preview")}
                    onFocus={() => warmMode("preview")}
                    onClick={() => setMode("preview")}
                  >
                    {t("preview.table")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "source"}
                    onPointerEnter={() => warmMode("source")}
                    onFocus={() => warmMode("source")}
                    onClick={() => setMode("source")}
                  >
                    {t("file.source")}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={mode === "preview"}
                    onPointerEnter={() => warmMode("preview")}
                    onFocus={() => warmMode("preview")}
                    onClick={() => setMode("preview")}
                  >
                    {t("file.preview")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "source"}
                    onPointerEnter={() => warmMode("source")}
                    onFocus={() => warmMode("source")}
                    onClick={() => setMode("source")}
                  >
                    {t("file.source")}
                  </button>
                </>
              )}
            </fieldset>
          ) : null}

          <button
            type="button"
            className="ibtn"
            data-tip={t("common.more")}
            aria-label={t("file.actions")}
            aria-haspopup="menu"
            onClick={(e) => moreMenu(e.currentTarget)}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>

        {disconnected ? (
          <div className="preview-notice" role="status">
            {isTextBacked && session ? t("file.offlineDraft") : t("changes.offline")}
          </div>
        ) : null}

        {session?.conflict ? (
          <div className="preview-banner preview-conflict" role="alert">
            <Icon name="info" cls="sm" />
            <span className="preview-banner-text">{t("file.conflictNotice")}</span>
            <div className="preview-banner-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  if (session.conflict) reloadFileSession(ws, session.conflict);
                }}
              >
                {t("file.conflictReload")}
              </button>
              <button type="button" className="btn xs primary" onClick={() => void handleSave(true)}>
                {t("file.conflictOverwrite")}
              </button>
            </div>
          </div>
        ) : session?.saveError ? (
          <div className="preview-banner preview-error-bar" role="alert">
            <Icon name="info" cls="sm" />
            <span className="preview-banner-text">{session.saveError}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={disconnected}
              onClick={() => void handleSave(false)}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : staleRefreshError ? (
          <div className="preview-banner preview-error-bar" role="alert">
            <Icon name="info" cls="sm" />
            <span className="preview-banner-text">{t("file.reloadFailed", { message: staleRefreshError })}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={disconnected || reloading}
              onClick={() => void reloadFromDisk(true)}
            >
              {reloading ? <span className="spin" /> : null}
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        {!unauthorized ? (
          <Suspense fallback={<PreviewStatus skeletonKind={skeletonKind} />}>
            {directImagePreview ? (
              <MediaPreview
                key={attempt}
                blob={directImagePreview.blob}
                rawBlob={svg ? rawSvgBlob : directImagePreview.blob}
                onDownload={downloadFile}
                localPath={session?.dirty ? null : localFilePath}
                onReveal={reveal}
                mime={directImagePreview.mime}
                kind="image"
                name={name}
                retry={availableRetry}
                loading={directImagePreview.loading}
                cacheKey={directImagePreview.cacheKey}
                siblingImages={siblingImages}
                currentPath={path}
                onSelectSibling={handleSelectSiblingImage}
                onPrefetchSibling={handlePrefetchSiblingImage}
                onOpenLightbox={lightbox ? handleOpenImageLightbox : undefined}
                keyboardActive={previewKeyboardActive}
              />
            ) : !read ? (
              disconnected ? null : (
                <PreviewStatus skeletonKind={skeletonKind} />
              )
            ) : read.kind === "error" ? (
              <PreviewStatus
                title={read.relayLargeMedia ? t("preview.relayLargeMediaTitle") : undefined}
                tone={read.relayLargeMedia ? "info" : "error"}
                error={
                  read.relayLargeMedia
                    ? t("preview.relayLargeMediaBody")
                    : read.tooLarge && format
                      ? t("preview.fileLimit", { size: formatSize(format.maxBytes) })
                      : read.message
                }
                retry={read.relayLargeMedia ? undefined : availableRetry}
                extraActions={
                  read.relayLargeMedia || colonRecovery || siblings.length > 0 ? (
                    <>
                      {read.relayLargeMedia ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => {
                            setRelayLargeMedia(false);
                            setReloadError(null);
                            setStreamRead(null);
                            setAllowLargeOverRelay(true);
                          }}
                        >
                          {t("preview.relayLargeMediaLoad")}
                        </button>
                      ) : null}
                      {colonRecovery ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() =>
                            openWorkspaceFile(api, {
                              workspaceId: ws,
                              path: colonRecovery.path,
                              line: colonRecovery.location.line,
                              col: colonRecovery.location.col,
                              endLine: colonRecovery.location.endLine,
                              replaceKey: fileKey(ws, path),
                            })
                          }
                        >
                          {t("file.recoverLineLink", {
                            path: colonRecovery.path,
                            line: colonRecovery.location.line ?? 1,
                          })}
                        </button>
                      ) : null}
                      {siblings.slice(0, 3).map((sib) => (
                        <button
                          key={sib.id}
                          type="button"
                          className="btn sm"
                          onClick={() =>
                            openWorkspaceFile(api, {
                              workspaceId: sib.id,
                              path,
                              replaceKey: fileKey(ws, path),
                            })
                          }
                        >
                          <Icon name="branch" cls="xs" />
                          <span>{t("wt.openFileIn", { branch: sib.branch || sib.name })}</span>
                        </button>
                      ))}
                    </>
                  ) : undefined
                }
              />
            ) : read.kind === "text" && noPreview ? (
              <PreviewStatus
                tone="info"
                title={name}
                error={formatSize(read.content.size)}
                extraActions={
                  <FileActions
                    key={targetKey}
                    source={downloadSource}
                    revealPath={localFilePath}
                    canDownload={canDownload}
                    labeled
                  />
                }
              />
            ) : read.kind === "text" ? (
              <TextSurface
                file={read.content}
                ws={ws}
                path={path}
                paneId={paneId}
                name={name}
                mode={mode}
                markdown={markdown}
                markup={markup}
                delimited={delimited}
                jsonValidation={currentJson}
                svg={svg}
                svgLiveBlob={svgLiveBlob}
                debouncedText={debouncedText ?? activeText ?? ""}
                activeText={activeText}
                editable={editable}
                dirty={!!session?.dirty}
                saving={!!session?.saving}
                syncSeq={session?.syncSeq ?? 0}
                pendingLine={pending}
                initialViewState={initialViewState}
                onUnmountViewState={handleSaveViewState}
                previewScrollSyncRef={previewScrollSyncRef}
                jsonTools={jsonTools}
                siblingImages={siblingImages}
                onSelectSiblingImage={handleSelectSiblingImage}
                onPrefetchSiblingImage={handlePrefetchSiblingImage}
                onOpenImageLightbox={lightbox && svg ? handleOpenImageLightbox : undefined}
                keyboardActive={previewKeyboardActive}
                onScrollRatio={handleEditorScrollRatio}
                onCursorLine={handleCursorLine}
                onLineConsumed={handleLineConsumed}
                onChange={handleDraftChange}
                onChangeSync={handleDraftSync}
                onSave={handleSaveShortcut}
                localPath={localFilePath}
                onDownload={downloadFile}
                fullPath={fullPath}
                sourceBranch={workspace?.branch ?? null}
                canSendSelection={canGiveToAgent}
                onSendSelection={canGiveToAgent ? giveToAgent : undefined}
                onSendJsonNode={canGiveToAgent ? handleSendJsonNode : undefined}
                onJumpToLine={handleJumpToLine}
                retry={availableRetry}
              />
            ) : read.kind === "stream" || read.kind === "playback" ? (
              format?.kind === "pdf" && read.kind === "stream" ? (
                <PdfPreview
                  key={attempt}
                  workspaceFile={{ ws, path }}
                  streamUrl={read.url}
                  streamSize={read.size}
                  readRange={readPdfRange}
                  name={name}
                  retry={availableRetry}
                  onDownload={downloadFile}
                  keyboardActive={previewKeyboardActive}
                />
              ) : format?.kind === "video" || format?.kind === "audio" ? (
                <MediaPreview
                  key={attempt}
                  streamUrl={read.kind === "stream" ? read.url : undefined}
                  streamSize={read.kind === "stream" ? read.size : read.playback.size}
                  playback={read.kind === "playback" ? read.playback : undefined}
                  transfer={transfer}
                  hasAudioHint={read.kind === "playback" ? read.playback.hasAudio : undefined}
                  onDownload={downloadFile}
                  recoverPlayback={read.kind === "stream" ? recoverPlayback : undefined}
                  localPath={localFilePath}
                  onReveal={reveal}
                  mime={format.mime}
                  kind={format.kind}
                  name={name}
                  retry={availableRetry}
                  keyboardActive={previewKeyboardActive}
                />
              ) : null
            ) : read.kind === "range" ? (
              format?.kind === "pdf" ? (
                <PdfPreview
                  key={attempt}
                  workspaceFile={{ ws, path }}
                  streamSize={read.size}
                  readRange={readPdfRange}
                  name={name}
                  retry={availableRetry}
                  onDownload={downloadFile}
                  keyboardActive={previewKeyboardActive}
                />
              ) : null
            ) : format?.kind === "pdf" ? (
              <PdfPreview
                key={attempt}
                workspaceFile={{ ws, path }}
                file={read.content}
                readRange={readPdfRange}
                name={name}
                retry={availableRetry}
                onDownload={downloadFile}
                keyboardActive={previewKeyboardActive}
              />
            ) : format?.kind === "docx" || format?.kind === "xlsx" || format?.kind === "pptx" ? (
              <OfficePreview
                key={attempt}
                file={read.content}
                kind={format.kind}
                ws={ws}
                path={path}
                paneId={paneId}
                fullPath={fullPath}
                sourceBranch={workspace?.branch ?? null}
                canSendSelection={canGiveToAgent}
                retry={availableRetry}
                keyboardActive={previewKeyboardActive}
              />
            ) : format ? (
              <MediaPreview
                key={attempt}
                blob={read.content}
                rawBlob={read.content}
                transfer={transfer}
                onDownload={downloadFile}
                recoverPlayback={recoverPlayback}
                localPath={localFilePath}
                onReveal={reveal}
                mime={format.mime}
                kind={format.kind}
                name={name}
                retry={availableRetry}
                cacheKey={format.kind === "image" ? `${ws}:${path}` : undefined}
                siblingImages={format.kind === "image" ? siblingImages : undefined}
                currentPath={format.kind === "image" ? path : undefined}
                onSelectSibling={format.kind === "image" ? handleSelectSiblingImage : undefined}
                onPrefetchSibling={format.kind === "image" ? handlePrefetchSiblingImage : undefined}
                onOpenLightbox={format.kind === "image" && lightbox ? handleOpenImageLightbox : undefined}
                keyboardActive={previewKeyboardActive}
              />
            ) : null}
          </Suspense>
        ) : null}
      </div>
    </PreviewHeaderProvider>
  );
}

function TextSurface({
  file,
  ws,
  path,
  paneId,
  name,
  mode,
  markdown,
  markup,
  delimited,
  jsonValidation,
  svg,
  svgLiveBlob,
  debouncedText,
  activeText,
  editable,
  dirty,
  saving,
  syncSeq,
  pendingLine,
  initialViewState,
  onUnmountViewState,
  previewScrollSyncRef,
  jsonTools,
  siblingImages,
  onSelectSiblingImage,
  onPrefetchSiblingImage,
  onOpenImageLightbox,
  keyboardActive,
  onScrollRatio,
  onCursorLine,
  onLineConsumed,
  onChange,
  onChangeSync,
  onSave,
  localPath,
  onDownload,
  fullPath,
  sourceBranch,
  canSendSelection,
  onSendSelection,
  onSendJsonNode,
  onJumpToLine,
  retry,
}: {
  file: FileContent;
  ws: string;
  path: string;
  paneId?: string | undefined;
  name: string;
  mode: FileViewMode;
  markdown: boolean;
  markup: boolean;
  delimited: boolean;
  jsonValidation: JsonValidation | null;
  svg: boolean;
  svgLiveBlob: Blob | null;
  debouncedText: string;
  activeText: string | null;
  editable: boolean;
  dirty: boolean;
  saving: boolean;
  syncSeq: number;
  pendingLine: FileJumpRequest | null;
  initialViewState?: FileViewState | undefined;
  onUnmountViewState?: ((state: FileViewState) => void) | undefined;
  previewScrollSyncRef: React.MutableRefObject<((ratio: number) => void) | null>;
  jsonTools: React.ReactNode;
  siblingImages?: readonly MediaSiblingImage[] | undefined;
  onSelectSiblingImage?: ((path: string) => void) | undefined;
  onPrefetchSiblingImage?: ((path: string) => void) | undefined;
  onOpenImageLightbox?: (() => void) | undefined;
  keyboardActive?: boolean | undefined;
  onScrollRatio: (ratio: number) => void;
  onCursorLine?: (line: number) => void;
  onLineConsumed: (seq: number) => void;
  onChange: (next: string) => void;
  onChangeSync: (next: string) => void;
  onSave: () => void;
  localPath?: string | null | undefined;
  onDownload: (mode: SaveClientFileMode) => void;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection: boolean;
  onSendSelection?: ((sel: SourceSelection) => void) | undefined;
  onSendJsonNode?: ((jsonPath: string, value: unknown, anchor: HTMLElement) => void) | undefined;
  onJumpToLine: (line: number) => void;
  retry?: (() => void) | undefined;
}) {
  const t = useT();
  const activeTextRef = useRef(activeText);
  activeTextRef.current = activeText;
  const previewFile = useMemo(() => ({ ws, path, version: file.version }), [ws, path, file.version]);
  const supportsSplit = markdown || markup || svg;

  // Keep Source and live Preview mounted across mode switches once visited so CodeMirror undo/scroll/folds
  // and rendered Mermaid/KaTeX/DOM preview state survive Preview <-> Split <-> Source transitions cleanly.
  const visitKey = `${ws}\0${path}\0${supportsSplit ? 1 : 0}`;
  const [visited, setVisited] = useState(() => ({
    key: visitKey,
    source: !supportsSplit || mode !== "preview",
    preview: supportsSplit && mode !== "source",
  }));
  const visitedSource =
    visited.key === visitKey
      ? visited.source || !supportsSplit || mode !== "preview"
      : !supportsSplit || mode !== "preview";
  const visitedPreview =
    visited.key === visitKey
      ? visited.preview || (supportsSplit && mode !== "source")
      : supportsSplit && mode !== "source";

  useEffect(() => {
    if (visited.key !== visitKey || visited.source !== visitedSource || visited.preview !== visitedPreview) {
      setVisited({ key: visitKey, source: visitedSource, preview: visitedPreview });
    }
  }, [visitKey, visited.key, visited.preview, visited.source, visitedPreview, visitedSource]);

  // Freeze secondary preview inputs while hidden in pure Source mode so keystrokes never re-parse hidden DOM.
  const lastMarkdownSourceRef = useRef<string | null>(null);
  const liveMarkdownSource =
    markdown && mode !== "source"
      ? mode === "split"
        ? debouncedText
        : (activeText ?? "")
      : lastMarkdownSourceRef.current;
  if (markdown && mode !== "source") lastMarkdownSourceRef.current = liveMarkdownSource;

  const parsedMarkdown = useMemo(
    () => (liveMarkdownSource !== null ? parseMarkdownDocument(liveMarkdownSource) : null),
    [liveMarkdownSource],
  );

  const lastHtmlRef = useRef<string>("");
  const liveHtml =
    markup && mode !== "source" ? (mode === "split" ? debouncedText : (activeText ?? "")) : lastHtmlRef.current;
  if (markup && mode !== "source") lastHtmlRef.current = liveHtml;

  const lastSvgBlobRef = useRef<Blob | null>(null);
  const liveSvgBlob = svg && mode !== "source" ? svgLiveBlob : lastSvgBlobRef.current;
  if (svg && mode !== "source" && svgLiveBlob) lastSvgBlobRef.current = svgLiveBlob;

  const pendingAnchor = useMemo(
    () =>
      pendingLine?.anchor && pendingLine.line == null ? { anchor: pendingLine.anchor, seq: pendingLine.seq } : null,
    [pendingLine],
  );

  // Stable reference so DocumentPreview never tears down its DOM-enhancement effect on unrelated re-renders.
  const toggleTaskCallback = useCallback(
    (index: number) => {
      const current = activeTextRef.current;
      if (current === null) return;
      const next = toggleMarkdownTask(current, index);
      if (next !== current) onChangeSync(next);
    },
    [onChangeSync],
  );
  const handleToggleTask = editable ? toggleTaskCallback : undefined;
  const [svgRetrySeq, setSvgRetrySeq] = useState(0);
  const handleSvgRetry = useCallback(() => {
    setSvgRetrySeq((n) => n + 1);
    retry?.();
  }, [retry]);

  if (activeText === null) {
    return <PreviewStatus error={t("file.unreadableBody", { size: formatSize(file.size) })} />;
  }

  const editorNode = (splitMode: boolean) => (
    <SourcePreview
      ws={ws}
      path={path}
      paneId={paneId}
      fullPath={fullPath}
      sourceBranch={sourceBranch}
      canSendSelection={canSendSelection}
      text={activeText}
      syncSeq={syncSeq}
      editable={editable}
      dirty={dirty}
      saving={saving}
      fileSize={file.size}
      showMarkdownBar={markdown}
      extraTools={jsonTools}
      pendingLine={pendingLine}
      initialViewState={initialViewState}
      onUnmountViewState={onUnmountViewState}
      onLineConsumed={onLineConsumed}
      onCursorLine={onCursorLine}
      onChange={onChange}
      onSave={onSave}
      onSendSelection={onSendSelection}
      {...(splitMode && markdown ? { onScrollRatio } : {})}
    />
  );

  const secondaryPreviewNode =
    markdown && parsedMarkdown ? (
      <DocumentPreview
        html={parsedMarkdown.html}
        ws={ws}
        path={path}
        paneId={paneId}
        rawSource={liveMarkdownSource ?? activeText}
        fullPath={fullPath}
        sourceBranch={sourceBranch}
        canSendSelection={canSendSelection}
        frontmatter={parsedMarkdown.frontmatter}
        headings={parsedMarkdown.headings}
        words={parsedMarkdown.words}
        readingMinutes={parsedMarkdown.readingMinutes}
        onToggleTask={handleToggleTask}
        scrollSyncRef={mode === "split" ? previewScrollSyncRef : undefined}
        pendingAnchor={pendingAnchor}
        onAnchorConsumed={onLineConsumed}
      />
    ) : markup ? (
      <HtmlPreview
        html={liveHtml}
        ws={ws}
        path={path}
        paneId={paneId}
        fullPath={fullPath}
        sourceBranch={sourceBranch}
        canSendSelection={canSendSelection}
      />
    ) : svg && liveSvgBlob ? (
      <MediaPreview
        key={`${ws}:${path}:${svgRetrySeq}`}
        blob={liveSvgBlob}
        rawBlob={activeText !== null ? new Blob([activeText], { type: "image/svg+xml;charset=utf-8" }) : liveSvgBlob}
        localPath={!dirty ? localPath : null}
        onDownload={onDownload}
        mime="image/svg+xml"
        kind="image"
        name={name}
        retry={retry ? handleSvgRetry : undefined}
        cacheKey={`${ws}:${path}`}
        siblingImages={siblingImages}
        currentPath={path}
        onSelectSibling={onSelectSiblingImage}
        onPrefetchSibling={onPrefetchSiblingImage}
        onOpenLightbox={onOpenImageLightbox}
        keyboardActive={keyboardActive && mode === "preview"}
      />
    ) : null;

  return (
    <PreviewFileContext.Provider value={previewFile}>
      {file.truncated ? (
        <div className="preview-notice" role="status">
          {t("file.truncated", { size: formatSize(file.size) })}
        </div>
      ) : null}

      {supportsSplit ? (
        <PreviewSplit
          layout={mode === "split" ? "split" : mode === "source" ? "primary" : "secondary"}
          primary={visitedSource ? editorNode(mode === "split") : null}
          secondary={visitedPreview ? secondaryPreviewNode : null}
        />
      ) : delimited && mode === "preview" ? (
        <CsvPreview text={activeText} path={path} editable={editable} onChange={onChangeSync} />
      ) : jsonValidation && mode === "preview" ? (
        <JsonPreview validation={jsonValidation} onJumpToLine={onJumpToLine} onSendNode={onSendJsonNode} />
      ) : (
        editorNode(false)
      )}
    </PreviewFileContext.Provider>
  );
}
