// Seamless native inline GenUI surface (`ramulus-genui`).
// Renders Host-persisted HTML visuals fetched through Client SDK (`ResourceCache` + offline IDB cache)
// inside a strict offline `sandbox="allow-scripts allow-forms"` iframe (NEVER `allow-same-origin`) with:
// - Live zero-reload synchronization of all 6 Ramulus palettes, light/dark, typography, density, 4-tier Liquid Glass & motion
// - On-demand 100% offline library injection (`chart`, `d3`, `katex`, `marked`, `react`, `three`) + Host Mermaid RPC bridge
// - Content-sized inline previews and an independent fullscreen view
// - Nonce-authenticated `window.ramulus` interactive bridge (openFile, openDiff, fillComposer, copy, toast, haptic, lightbox, Design, icon, mermaid)
import { type CacheScope, cacheScopeKey, type FilePlayback, HostRequestError } from "@ramulus/client";
import {
  checkGenuiCompleteness,
  type GenuiCompletenessResult,
  type GenuiDirective,
  type GenuiKind,
  type GenuiLib,
  type GenuiSurfaceDocument,
  GenuiSurfaceDocument as GenuiSurfaceDocumentSchema,
  hostFsLocation,
  isSafeRamulusHref,
  RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
  stabilizeStreamingHtml,
} from "@ramulus/core";
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { openRamulusUri } from "../../model/ramulus-navigation.ts";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import { ShellContext, useTabHidden } from "../../shell/context.ts";
import { popSystemChromeOverride, pushSystemChromeOverride } from "../../theme-transition.ts";
import { observeMotionVisibility } from "../../ui/motion-visibility.ts";
import { openWebLink } from "../model/web-links.ts";
import { isLocalMediaSource, knownSmallPreview, sharePlaybackParts } from "../preview/local-media.ts";
import { playbackSource } from "../preview/media-playback.ts";
import { usePageHidden, useWindowInactive } from "../use-now.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { workspaceFileSource } from "./FileActions.tsx";
import {
  buildGenuiSrcDoc,
  buildGenuiStreamingShellDoc,
  buildStandaloneGenuiExportHtml,
  GENUI_MAX_INLINE_HEIGHT,
  type GenuiStreamPatchPayload,
  inferGenuiLibs,
  postGenuiMotion,
  postGenuiStreamPatch,
  postRamulusThemeToFrame,
  type RamulusVisualSnapshot,
  readRamulusVisualSnapshot,
  rewriteRawLocalMediaTags,
  subscribeRamulusVisualTheme,
} from "./genui-kit.ts";
import { loadOfflineGenuiLibs } from "./genui-libs.ts";
import { type GenuiStatePatch, patchGenuiSurfaceState, readGenuiSurfaceState } from "./genui-state.ts";
import { type LightboxImageItem, useImageLightbox } from "./ImageLightbox.tsx";
import { sanitizeUntrustedSvg } from "./InlineHtmlCard.tsx";
import { prewarmMermaid, renderMermaidSvgForGenui } from "./InlineMermaid.tsx";
import { adjacentImagePrefetch } from "./image-policy.ts";
import { LruCache } from "./lru.ts";
import { type LoadedMediaPreviewSource, useMediaPreview, type VideoPlaybackState } from "./MediaPreviewOverlay.tsx";
import {
  copyMediaImage,
  decodeDataUrlToBlob,
  resolveDownloadFilename,
  resolveLocalWorkspaceFilePath,
  type SaveMediaFileOptions,
  saveMediaFile,
} from "./media-actions.ts";
import { MediaTransfer } from "./media-transfer.ts";
import { useSandboxedFrameSrc } from "./use-sandbox-frame.ts";
import { resolveFileTarget, type WorkspacePathCandidate } from "./workspace-href.ts";

const GENUI_MEDIA_MIME = "application/vnd.ramulus.genui+json";
const STREAM_PATCH_THROTTLE_MS = 85;
const DOUBLE_BUFFER_SWAP_TIMEOUT_MS = 550;
// Only retain geometry. Virtual rows may recycle a settled document many
// times before its sandbox can report a new intrinsic height.
const inlineSizes = new LruCache<string, { width: number; height: number }>(256);

// Ensures at most one GenUI card displays a fine-pointer hover toolbar at a time (prevents sticky hover across fast iframe transitions).
let activeGenuiHoverClear: (() => void) | null = null;

function genuiResourceKey(scopeKey: string, id: string): string {
  return `genui:${scopeKey}:${id}`;
}

function genuiMediaCacheKey(id: string): string {
  return `genui:${id}`;
}

function sanitizeExportBaseName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return cleaned || "ramulus-genui";
}

const MAX_LIGHTBOX_SRC_CHARS = 12_000_000;
const MAX_LIGHTBOX_GALLERY_ITEMS = 24;
const MAX_LIGHTBOX_GALLERY_CHARS = 24_000_000;
const MAX_GENUI_RPC_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_GENUI_RPC_IMAGES_PER_FRAME = 32;
const MAX_GENUI_RPC_MEDIA_PER_FRAME = 8;
const MAX_GENUI_RPC_TEXT_BYTES = 64 * 1024;
const MAX_GENUI_RPC_TEXT_LINES = 400;
const DEFAULT_GENUI_IMAGE_MAX_EDGE = 960;
const MIN_GENUI_IMAGE_MAX_EDGE = 240;
const MAX_GENUI_IMAGE_MAX_EDGE = 1600;
const GENUI_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i;
const GENUI_ASSET_PREFIX = "genui-asset:";
const GENUI_ASSET_KEY_RE = /^[a-f0-9]{64}\.[a-z0-9]{2,6}$/i;

function parseGenuiAssetKey(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith(GENUI_ASSET_PREFIX)) return null;
  const key = trimmed.slice(GENUI_ASSET_PREFIX.length);
  return GENUI_ASSET_KEY_RE.test(key) ? key.toLowerCase() : null;
}

function inferMediaMimeAndKind(filePath: string): { mime: string; kind: "video" | "audio" } | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return { mime: "video/mp4", kind: "video" };
  if (lower.endsWith(".webm")) return { mime: "video/webm", kind: "video" };
  if (lower.endsWith(".mov")) return { mime: "video/quicktime", kind: "video" };
  if (lower.endsWith(".ogv")) return { mime: "video/ogg", kind: "video" };
  if (lower.endsWith(".mp3")) return { mime: "audio/mpeg", kind: "audio" };
  if (lower.endsWith(".wav")) return { mime: "audio/wav", kind: "audio" };
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return { mime: "audio/ogg", kind: "audio" };
  if (lower.endsWith(".m4a")) return { mime: "audio/mp4", kind: "audio" };
  if (lower.endsWith(".aac")) return { mime: "audio/aac", kind: "audio" };
  if (lower.endsWith(".flac")) return { mime: "audio/flac", kind: "audio" };
  if (lower.endsWith(".weba")) return { mime: "audio/webm", kind: "audio" };
  return null;
}

/** An archive has a content key, not a user-facing filename. Keep the original container extension. */
function mediaFilename(title: string, ext: string, fallback: string) {
  const label =
    !title || title.startsWith("genui-asset:") || title.startsWith("data:") || GENUI_ASSET_KEY_RE.test(title)
      ? fallback
      : title;
  const stem = label
    .replace(/[\\/?:*<>|"#]/g, "-")
    .trim()
    .slice(0, 120);
  const base = inferMediaMimeAndKind(stem) ? stem.slice(0, stem.lastIndexOf(".")) : stem;
  return resolveDownloadFilename({ fileName: `${base || "media"}.${ext}` });
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
}

function formatGenuiSubmitText(payload: Record<string, unknown>, fallbackTitle?: string): string {
  if (typeof payload.text === "string" && payload.text.trim()) {
    return payload.text.trim().slice(0, 16_000);
  }
  const lines: string[] = [];
  const heading =
    typeof payload.summary === "string" && payload.summary.trim()
      ? payload.summary.trim()
      : typeof payload.title === "string" && payload.title.trim()
        ? payload.title.trim()
        : fallbackTitle?.trim() || "";
  if (heading) lines.push(heading);
  if (Array.isArray(payload.choices) && payload.choices.length > 0) {
    for (const item of payload.choices.slice(0, 40)) {
      const s = typeof item === "string" ? item.trim() : String(item ?? "").trim();
      if (s) lines.push(`- ${s}`);
    }
  }
  if (typeof payload.note === "string" && payload.note.trim()) {
    lines.push(payload.note.trim());
  }
  if (payload.data !== undefined && lines.length === 0) {
    try {
      lines.push(JSON.stringify(payload.data, null, 2));
    } catch {
      // Ignore non-serializable data
    }
  }
  return lines.join("\n").slice(0, 16_000);
}

interface ResolvedGenuiImageRef {
  workspaceId: string;
  path: string;
  crossWorkspace: boolean;
  displayPath: string;
  name: string;
  isSvg: boolean;
  assetKey?: string | undefined;
}

type ThumbnailCapableClient = {
  readFileThumbnail?: (
    workspaceId: string,
    path: string,
    opts?: { maxEdge?: number; signal?: AbortSignal; previous?: Blob; allowLarge?: boolean },
  ) => Promise<Blob>;
  getGenuiAsset?: (
    genuiId: string,
    assetKey: string,
    opts?: { agentId?: string | null; companionId?: string | null; resourceId?: string | null; signal?: AbortSignal },
  ) => Promise<Blob>;
  openGenuiAssetPlayback?: (
    genuiId: string,
    assetKey: string,
    opts: {
      agentId?: string | null;
      companionId?: string | null;
      resourceId?: string | null;
      largeOnly: boolean;
      allowLarge: boolean;
      signal: AbortSignal;
    },
  ) => Promise<FilePlayback | null>;
};

function inferImageMimeFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "image/png";
}

export function bytesToBase64(bytes: Uint8Array): string {
  const nativeToBase64 = (Uint8Array.prototype as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof nativeToBase64 === "function") {
    return nativeToBase64.call(bytes);
  }
  // 24,576 = 8,192 * 3 bytes: strictly divisible by 3 so intermediate btoa() chunks never emit '=' padding
  // mid-stream, while keeping per-chunk string concatenation bounded across all JS engines.
  const chunkSize = 0x6000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) chunk += String.fromCharCode(slice[j] ?? 0);
    out += btoa(chunk);
  }
  return out;
}

function pickHostScopeId(...candidates: Array<string | null | undefined>): string | undefined {
  for (const id of candidates) {
    if (id && id.includes("~")) return id;
  }
  for (const id of candidates) {
    if (id) return id;
  }
  return undefined;
}

async function blobToSafeGenuiDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  if (blob.size > MAX_GENUI_RPC_IMAGE_BYTES) {
    throw new Error("Image exceeds inline preview size limit");
  }
  const rawMime = (blob.type || fallbackMime || "image/png").split(";", 1)[0]?.trim().toLowerCase() || "image/png";
  if (rawMime === "image/svg+xml") {
    const rawSvg = await blob.text();
    const cleanSvg = sanitizeUntrustedSvg(rawSvg);
    if (!cleanSvg) throw new Error("SVG image could not be sanitized");
    const encoded = new TextEncoder().encode(cleanSvg);
    return `data:image/svg+xml;base64,${bytesToBase64(encoded)}`;
  }
  const spec = RASTER_MIME_EXT[rawMime];
  if (!spec) throw new Error(`Unsupported image MIME type: ${rawMime}`);
  const buf = await blob.arrayBuffer();
  return `data:${spec.mime};base64,${bytesToBase64(new Uint8Array(buf))}`;
}

function clampGenuiMaxEdge(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_GENUI_IMAGE_MAX_EDGE;
  return Math.max(MIN_GENUI_IMAGE_MAX_EDGE, Math.min(MAX_GENUI_IMAGE_MAX_EDGE, Math.round(raw)));
}

const RASTER_MIME_EXT: Record<string, { mime: string; ext: string }> = {
  "image/png": { mime: "image/png", ext: "png" },
  "image/jpeg": { mime: "image/jpeg", ext: "jpg" },
  "image/jpg": { mime: "image/jpeg", ext: "jpg" },
  "image/webp": { mime: "image/webp", ext: "webp" },
  "image/gif": { mime: "image/gif", ext: "gif" },
  "image/avif": { mime: "image/avif", ext: "avif" },
  "image/bmp": { mime: "image/bmp", ext: "bmp" },
  "image/x-icon": { mime: "image/x-icon", ext: "ico" },
  "image/vnd.microsoft.icon": { mime: "image/x-icon", ext: "ico" },
};

const HAS_IMAGE_EXT_RE = /\.(?:svg|png|jpe?g|webp|gif|avif|bmp|ico)$/i;

function normalizeLightboxName(rawName: unknown, fallbackTitle: string, ext: string): string {
  const base =
    typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 80) : sanitizeExportBaseName(fallbackTitle);
  return HAS_IMAGE_EXT_RE.test(base) ? base : `${base}.${ext}`;
}

function decodeBase64ToBytes(rawB64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const compact = rawB64.replace(/\s+/g, "");
    const bin = atob(compact);
    const bytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

interface DecodedLightboxMedia {
  blob: Blob;
  name: string;
  previewUrl?: string | undefined;
}

function decodeLightboxSource(rawSrc: string, rawName: unknown, fallbackTitle: string): DecodedLightboxMedia | null {
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.length > MAX_LIGHTBOX_SRC_CHARS) return null;

  const strippedXml = trimmed
    .replace(/^\uFEFF/, "")
    .trim()
    .replace(/^<\?xml\b[\s\S]*?\?>\s*/i, "")
    .replace(/^<!doctype\b[^>]*>\s*/i, "");
  if (/^<svg[\s>]/i.test(strippedXml)) {
    const cleanSvg = sanitizeUntrustedSvg(strippedXml);
    if (!cleanSvg) return null;
    return {
      blob: new Blob([cleanSvg], { type: "image/svg+xml;charset=utf-8" }),
      name: normalizeLightboxName(rawName, fallbackTitle, "svg"),
    };
  }

  const svgDataMatch = /^data:image\/svg\+xml((?:;[a-z0-9._-]+(?:=[^;,]+)?)*),(.*)$/is.exec(trimmed);
  if (svgDataMatch) {
    const params = (svgDataMatch[1] ?? "").toLowerCase();
    const body = svgDataMatch[2] ?? "";
    let svgText = "";
    if (/;base64(?:;|$)/.test(params)) {
      const bytes = decodeBase64ToBytes(body);
      if (!bytes) return null;
      svgText = new TextDecoder("utf-8").decode(bytes);
    } else {
      try {
        svgText = decodeURIComponent(body);
      } catch {
        if (/<svg[\s>]/i.test(body)) svgText = body;
        else return null;
      }
    }
    const cleanSvg = sanitizeUntrustedSvg(svgText);
    if (!cleanSvg) return null;
    return {
      blob: new Blob([cleanSvg], { type: "image/svg+xml;charset=utf-8" }),
      name: normalizeLightboxName(rawName, fallbackTitle, "svg"),
    };
  }

  const rasterMatch = /^data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9._-]+(?:=[^;,]+)?)*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    trimmed,
  );
  if (rasterMatch?.[1] && rasterMatch[2]) {
    const spec = RASTER_MIME_EXT[rasterMatch[1].toLowerCase()];
    if (!spec) return null;
    const compactB64 = rasterMatch[2].replace(/\s+/g, "");
    const bytes = decodeBase64ToBytes(compactB64);
    if (!bytes) return null;
    return {
      blob: new Blob([bytes], { type: spec.mime }),
      name: normalizeLightboxName(rawName, fallbackTitle, spec.ext),
      previewUrl: `data:${spec.mime};base64,${compactB64}`,
    };
  }

  return null;
}

export interface InlineGenuiProps {
  directive: GenuiDirective;
  agentId?: string | undefined;
  companionId?: string | undefined;
  /** Optional multi-Host resource scope hint (e.g. `peer~...`) when workspaceId/agentId are absent. */
  hostScopeId?: string | undefined;
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  knownFiles?: ReadonlySet<string> | null | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { endLine?: number; workspaceId?: string }) => void) | undefined;
  onOpenDiff?: ((path: string) => void) | undefined;
  onFillComposer?: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  onSendComposer?: ((text: string) => void) | undefined;
  onOpenRamulusUri?: ((uri: string) => void) | undefined;
  onCopy?: ((text: string) => void) | undefined;
  onOpenLightbox?: ((blob: Blob, name: string) => void) | undefined;
  /** True while an inline ```genui fence is still streaming; renders progressively in a persistent sandbox shell. */
  streaming?: boolean | undefined;
  /** Live partial HTML body while streaming an inline ```genui fence. */
  streamingHtml?: string | undefined;
  /** Declared libraries from a streaming ```genui fence header for parallel preloading. */
  streamingLibs?: readonly GenuiLib[] | undefined;
  /** Whether the surrounding Markdown fence received a genuine closing delimiter (defaults to `true` for persisted surfaces). */
  fenceClosed?: boolean | undefined;
  /** Optional live streaming metadata for calm progress indication while composing inline ```genui. */
  streamingMeta?: { kind?: GenuiKind; bytes?: number } | undefined;
  /** Optional direct document override for inline ```genui blocks, deterministic tests, or synthetic previews. */
  documentOverride?: GenuiSurfaceDocument | undefined;
}

export const InlineGenui = memo(function InlineGenui({
  directive,
  agentId,
  companionId,
  hostScopeId,
  workspaceId,
  workspacePath,
  workspaces,
  onOpenFile,
  onOpenDiff,
  onFillComposer,
  onSendComposer,
  onOpenRamulusUri,
  onCopy,
  onOpenLightbox,
  streaming = false,
  streamingHtml,
  streamingLibs,
  fenceClosed = true,
  streamingMeta,
  documentOverride,
}: InlineGenuiProps) {
  const t = useT();
  const api = useContext(ShellContext);
  const lightbox = useImageLightbox();
  const mediaPreview = useMediaPreview();
  // Electron only grants fullscreen to the main renderer. A sandbox request can
  // stay pending indefinitely, so advertise the restriction to the player up front.
  const desktop = api?.platform.kind === "desktop";
  const framePermissions = desktop ? "fullscreen 'none'" : "fullscreen";
  const frameId = useId();
  const nonce = useMemo(() => `rmg-${Math.random().toString(36).slice(2)}`, []);
  const streamNonce = useMemo(() => `rmgs-${Math.random().toString(36).slice(2)}`, []);
  const [videoFrame, setVideoFrame] = useState<string | null>(null);
  const modalNonce = useMemo(() => `rmgm-${Math.random().toString(36).slice(2)}`, []);

  const hostScope = pickHostScopeId(hostScopeId, workspaceId, agentId, companionId);
  const ownerHint = agentId || companionId || workspaceId || hostScopeId || directive.id;
  const scope: CacheScope | null = useMemo(() => {
    if (!api) return null;
    const resolved = api.host.scopeForResource?.(ownerHint);
    if (resolved) return resolved;
    const h = api.host.getState().host;
    return h?.id ? { hostId: h.id, dataEpoch: h.dataEpoch ?? "", grantId: null } : null;
  }, [api, ownerHint]);
  const scopeKey = scope ? cacheScopeKey(scope) : "local";
  const resKey = genuiResourceKey(scopeKey, directive.id);

  // Frame-0 synchronous warm lookup from ResourceCache so tab switches and virtual scroll remounts never flash.
  const initialWarmDoc = useMemo<GenuiSurfaceDocument | null>(() => {
    if (streaming) return null;
    if (documentOverride) return documentOverride;
    return api?.host.resources?.peek<GenuiSurfaceDocument>(resKey)?.data ?? null;
  }, [api, documentOverride, resKey, streaming]);

  const [docState, setDoc] = useState<GenuiSurfaceDocument | null>(initialWarmDoc);
  const doc = !streaming && documentOverride ? documentOverride : docState;
  const [loading, setLoading] = useState<boolean>(!streaming && !initialWarmDoc);
  const [error, setError] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [auditIssue, setAuditIssue] = useState<"empty_mount" | "empty_render" | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const surfaceStateKey = `${scopeKey}:${ownerHint}:${doc?.id ?? directive.id}`;
  const [libScripts, setLibScripts] = useState<Partial<Record<GenuiLib, string>>>({});
  const libScriptsRef = useRef(libScripts);
  libScriptsRef.current = libScripts;
  const [libsReady, setLibsReady] = useState<boolean>(() =>
    Boolean(initialWarmDoc && inferGenuiLibs(initialWarmDoc.html, initialWarmDoc.libs).length === 0),
  );
  const [libsFailed, setLibsFailed] = useState(false);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [viewEverSource, setViewEverSource] = useState(false);
  const viewStageRef = useRef<HTMLDivElement>(null);
  const viewStageHeightRef = useRef<number | null>(null);
  const viewStageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewStageHeight, setViewStageHeight] = useState<number | null>(null);
  const [viewStageTransitioning, setViewStageTransitioning] = useState(false);
  // A hint only seeds a new frame. Parent projections can supply a fresh
  // document object on every update long after the frame has measured itself.
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const sizeKey = !streaming && doc ? JSON.stringify([surfaceStateKey, doc.sha256]) : null;
  const shellRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!sizeKey || measuredHeight !== null) return;
    const cached = inlineSizes.get(sizeKey);
    if (cached && cached.width === shellRef.current?.offsetWidth) setMeasuredHeight(cached.height);
  }, [sizeKey, measuredHeight]);
  const [fullscreen, setFullscreen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copied, setCopied] = useState(false);

  // Progressive streaming shell + double-buffered atomic cutover state
  const [streamShellEverActivated, setStreamShellEverActivated] = useState(false);
  const [streamShellReady, setStreamShellReady] = useState(false);
  const [streamShellPainted, setStreamShellPainted] = useState(false);
  const [canonicalReady, setCanonicalReady] = useState(false);

  const initialSnapshotRef = useRef<RamulusVisualSnapshot | null>(null);
  if (initialSnapshotRef.current === null) {
    initialSnapshotRef.current = readRamulusVisualSnapshot();
  }
  const latestSnapshotRef = useRef<RamulusVisualSnapshot>(initialSnapshotRef.current);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const streamIframeRef = useRef<HTMLIFrameElement>(null);
  const modalIframeRef = useRef<HTMLIFrameElement>(null);
  const streamPatchSeqRef = useRef(0);
  const streamLastSentSigRef = useRef("");
  const streamLastSentAtRef = useRef(0);
  const streamPatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestStreamPatchRef = useRef<Omit<GenuiStreamPatchPayload, "seq"> | null>(null);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const mermaidSvgsRef = useRef<Map<string, string>>(new Map());
  const resolvedImagesRef = useRef<Map<string, { url: string; maxEdge: number }>>(new Map());
  const loadedMediaKeysRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resolveGenuiImageRef = useCallback(
    (rawPath: string): ResolvedGenuiImageRef | null => {
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return null;
      const assetKey = parseGenuiAssetKey(trimmed);
      if (assetKey && GENUI_IMAGE_EXT_RE.test(assetKey)) {
        return {
          workspaceId: workspaceId ?? "",
          path: assetKey,
          crossWorkspace: false,
          displayPath: trimmed,
          name: assetKey,
          isSvg: /\.svg$/i.test(assetKey),
          assetKey,
        };
      }
      if (/^(?:https?|data|blob|javascript|vbscript):/i.test(trimmed)) return null;
      const resolved = resolveFileTarget({
        href: trimmed,
        activeWorkspaceId: workspaceId,
        activeWorkspacePath: workspacePath,
        workspaces,
      });
      if (resolved.kind === "workspace" && GENUI_IMAGE_EXT_RE.test(resolved.path)) {
        const name = resolved.path.split("/").pop() || resolved.path;
        return {
          workspaceId: resolved.workspaceId,
          path: resolved.path,
          crossWorkspace: resolved.crossWorkspace,
          displayPath: resolved.path,
          name,
          isSvg: /\.svg$/i.test(resolved.path),
        };
      }
      if (resolved.kind === "external-local" && GENUI_IMAGE_EXT_RE.test(resolved.absPath)) {
        const hostFs = hostFsLocation(resolved.absPath, hostScope);
        if (!hostFs) return null;
        const name = resolved.absPath.split(/[\\/]/).pop() || resolved.absPath;
        return {
          workspaceId: hostFs.workspaceId,
          path: hostFs.path,
          crossWorkspace: true,
          displayPath: resolved.absPath,
          name,
          isSvg: /\.svg$/i.test(resolved.absPath),
        };
      }
      return null;
    },
    [hostScope, workspaceId, workspacePath, workspaces],
  );

  const assetKeyForCache = useCallback(
    (key: string) => `genuiAsset:${scopeKey}:${doc?.id ?? directive.id}:${key}`,
    [scopeKey, doc?.id, directive.id],
  );
  const fetchGenuiArchivedAsset = useCallback(
    (assetKey: string, signal?: AbortSignal): Promise<Blob> => {
      const client = api?.host.client as ThumbnailCapableClient | undefined;
      const getGenuiAsset = client?.getGenuiAsset;
      const surfaceId = doc?.id ?? directive.id;
      if (!client || !getGenuiAsset || !surfaceId || surfaceId.startsWith("inline_genui_")) {
        return Promise.reject(new Error("GenUI asset storage unavailable"));
      }
      const assetResKey = assetKeyForCache(assetKey);
      const fetcher = (sig?: AbortSignal) =>
        getGenuiAsset.call(client, surfaceId, assetKey, {
          agentId: agentId ?? null,
          companionId: companionId ?? null,
          resourceId: ownerHint,
          ...(sig ? { signal: sig } : {}),
        });
      if (api?.host.resources) {
        return api.host.resources.read(assetResKey, (sig) => fetcher(sig), {
          staleTimeMs: 300_000,
          gcTimeMs: 900_000,
          ...(signal ? { signal } : {}),
        });
      }
      return fetcher(signal);
    },
    [agentId, api, directive.id, doc?.id, ownerHint, companionId, assetKeyForCache],
  );

  const isResourceRelayRoute = useCallback(
    (resourceId?: string): boolean =>
      (api?.host.routeKindForResource?.(resourceId) ?? api?.host.client?.getRouteKind?.() ?? null) === "relay",
    [api],
  );

  const readFullGenuiImageBlob = useCallback(
    (
      ref: ResolvedGenuiImageRef,
      signal?: AbortSignal,
      opts?: { allowLarge?: boolean; force?: boolean },
    ): Promise<Blob> => {
      if (ref.assetKey) {
        return fetchGenuiArchivedAsset(ref.assetKey, signal);
      }
      const client = api?.host.client;
      if (!client?.readFilePreview) return Promise.reject(new Error("Host file preview unavailable"));
      const fileResKey = `filePreview:${ref.workspaceId}:${ref.path}`;
      const previewOpts = opts?.allowLarge ? { allowLarge: true } : undefined;
      if (api?.host.resources) {
        return api.host.resources.read(
          fileResKey,
          (sig) => {
            const prev = api.host.resources?.peek<Blob>(fileResKey)?.data;
            return prev instanceof Blob
              ? client.readFilePreview(ref.workspaceId, ref.path, sig, prev, previewOpts)
              : client.readFilePreview(ref.workspaceId, ref.path, sig, undefined, previewOpts);
          },
          {
            staleTimeMs: 30_000,
            gcTimeMs: 300_000,
            tags: [`files:${ref.workspaceId}`],
            force: Boolean(opts?.force || (opts?.allowLarge && api.host.resources.peek(fileResKey)?.stale !== false)),
            ...(signal ? { signal } : {}),
          },
        );
      }
      return client.readFilePreview(ref.workspaceId, ref.path, signal, undefined, previewOpts);
    },
    [api, fetchGenuiArchivedAsset],
  );

  const loadGenuiImageDataUrl = useCallback(
    async (
      rawPath: string,
      requestedMaxEdge?: unknown,
      opts?: { allowLarge?: boolean; force?: boolean },
    ): Promise<{ url: string; name: string; path: string }> => {
      const trimmed = rawPath.trim();
      const ref = resolveGenuiImageRef(trimmed);
      if (!ref) throw new Error("Image path not accessible");
      const client = api?.host.client;
      const isRelayRoute = isResourceRelayRoute(ref.workspaceId);
      const maxEdge = isRelayRoute
        ? Math.min(clampGenuiMaxEdge(requestedMaxEdge), 960)
        : clampGenuiMaxEdge(requestedMaxEdge);
      const warm = resolvedImagesRef.current.get(trimmed);
      if (!opts?.force && warm && (ref.isSvg || ref.assetKey || warm.maxEdge >= maxEdge)) {
        return { url: warm.url, name: ref.name, path: ref.displayPath };
      }
      if (!warm && resolvedImagesRef.current.size >= MAX_GENUI_RPC_IMAGES_PER_FRAME) {
        throw new Error("Image limit reached");
      }
      if (!ref.assetKey && !client?.readFilePreview) throw new Error("Host file preview unavailable");
      const readThumb = (client as ThumbnailCapableClient | undefined)?.readFileThumbnail;
      const allowLarge = opts?.allowLarge === true;
      let original = ref.isSvg || !!ref.assetKey;
      let blob: Blob;
      if (ref.assetKey) {
        blob = await fetchGenuiArchivedAsset(ref.assetKey);
      } else if (!ref.isSvg && typeof readThumb === "function" && client) {
        // Prefer one lossless read over multiple thumbnail sizes for small
        // local images. A file can grow between directory read and open.
        const full =
          desktop && api && !opts?.force && knownSmallPreview(api.host, ref.workspaceId, ref.path)
            ? await readFullGenuiImageBlob(ref).catch((err: unknown) => {
                if (err instanceof HostRequestError && err.status === 413 && err.code !== "relay_large_media") return;
                throw err;
              })
            : undefined;
        if (full && full.size <= MAX_GENUI_RPC_IMAGE_BYTES) {
          blob = full;
          original = true;
        } else {
          const thumbResKey = `fileThumb:${ref.workspaceId}:${ref.path}:${maxEdge}`;
          try {
            blob = await (api?.host.resources
              ? api.host.resources.read(
                  thumbResKey,
                  (sig) => {
                    const prev = api.host.resources?.peek<Blob>(thumbResKey)?.data;
                    return readThumb.call(client, ref.workspaceId, ref.path, {
                      maxEdge,
                      signal: sig,
                      ...(prev instanceof Blob ? { previous: prev } : {}),
                      ...(allowLarge ? { allowLarge: true } : {}),
                    });
                  },
                  {
                    staleTimeMs: 30_000,
                    gcTimeMs: 300_000,
                    tags: [`files:${ref.workspaceId}`],
                    ...(allowLarge || opts?.force ? { force: true } : {}),
                  },
                )
              : readThumb.call(client, ref.workspaceId, ref.path, {
                  maxEdge,
                  ...(allowLarge ? { allowLarge: true } : {}),
                }));
          } catch (err) {
            if (
              (err instanceof HostRequestError && err.code === "relay_large_media") ||
              (err instanceof DOMException && err.name === "AbortError")
            ) {
              throw err;
            }
            // Fall back to direct file preview when thumbnail generation fails or is unavailable on older Hosts.
            blob = await readFullGenuiImageBlob(ref, undefined, { allowLarge, force: Boolean(opts?.force) });
            original = true;
          }
        }
      } else {
        blob = await readFullGenuiImageBlob(ref, undefined, { allowLarge, force: Boolean(opts?.force) });
        original = true;
      }
      const url = await blobToSafeGenuiDataUrl(blob, inferImageMimeFromPath(ref.path));
      // Different gallery sizes can finish out of order. A late strip
      // thumbnail should not replace a higher-resolution lightbox preview.
      const latest = resolvedImagesRef.current.get(trimmed);
      if (!latest || maxEdge >= latest.maxEdge || opts?.force) {
        resolvedImagesRef.current.set(trimmed, {
          url,
          maxEdge: original ? MAX_GENUI_IMAGE_MAX_EDGE : maxEdge,
        });
      }
      return { url, name: ref.name, path: ref.displayPath };
    },
    [api, desktop, fetchGenuiArchivedAsset, isResourceRelayRoute, readFullGenuiImageBlob, resolveGenuiImageRef],
  );

  const resolveMediaFile = useCallback(
    (raw: string) => {
      if (
        !raw ||
        raw.length > 1024 ||
        /[\r\n\0]/.test(raw) ||
        /^(?:https?|data|blob|javascript|vbscript|genui-asset):/i.test(raw)
      )
        return null;
      const resolved = resolveFileTarget({
        href: raw,
        activeWorkspaceId: workspaceId,
        activeWorkspacePath: workspacePath,
        workspaces,
      });
      if (resolved.kind !== "workspace" && resolved.kind !== "external-local") return null;
      const displayPath = resolved.kind === "workspace" ? resolved.path : resolved.absPath;
      const inferred = inferMediaMimeAndKind(displayPath);
      if (!inferred) return null;
      const target = resolved.kind === "workspace" ? resolved : hostFsLocation(resolved.absPath, hostScope);
      if (!target) return null;
      return {
        targetWsId: target.workspaceId,
        targetPath: target.path,
        displayPath,
        fileName: displayPath.split(/[\\/]/).pop() || displayPath,
        crossWs: resolved.kind === "external-local" || Boolean(resolved.crossWorkspace),
        inferred,
      };
    },
    [hostScope, workspaceId, workspacePath, workspaces],
  );

  const archivedMediaSource = useCallback(
    (assetKey: string, title: string): SaveMediaFileOptions | null => {
      const media = inferMediaMimeAndKind(assetKey);
      if (!media || !api) return null;
      const filename = mediaFilename(title, assetKey.slice(assetKey.lastIndexOf(".") + 1), doc?.title || media.kind);
      const id = doc?.id ?? directive.id;
      const owner = { agentId: agentId ?? null, companionId: companionId ?? null, resourceId: ownerHint };
      const { createGenuiAssetDownloadTicket, openGenuiAssetDownload } = api.host.client;
      return {
        filename,
        mimeType: media.mime,
        platform: api.platform,
        overlays: api.overlays,
        t,
        loadStreamUrl: createGenuiAssetDownloadTicket
          ? async () => (await createGenuiAssetDownloadTicket(id, assetKey, filename, owner))?.url ?? null
          : undefined,
        openDownload: openGenuiAssetDownload ? () => openGenuiAssetDownload(id, assetKey, owner) : undefined,
        loadBlob: () => fetchGenuiArchivedAsset(assetKey),
      };
    },
    [api, doc?.id, doc?.title, directive.id, agentId, companionId, ownerHint, t, fetchGenuiArchivedAsset],
  );

  const downloadMedia = useCallback(
    async (path: string, title: string, saveAs: boolean, transfer: MediaTransfer) => {
      if (!api) return false;
      let source: SaveMediaFileOptions | null = null;
      const key = parseGenuiAssetKey(path);
      if (key) source = archivedMediaSource(key, title);
      else if (/^data:(?:video|audio)\//i.test(path)) {
        if (path.length > 36_000_000) return false;
        const blob = decodeDataUrlToBlob(path);
        if (!blob?.size) return false;
        const ext = resolveDownloadFilename({ mime: blob.type, fallbackBase: "media" }).split(".").at(-1);
        if (!ext || !inferMediaMimeAndKind(`media.${ext}`)) return false;
        source = {
          filename: mediaFilename(title, ext, doc?.title || "media"),
          blob,
          platform: api.platform,
          overlays: api.overlays,
          t,
        };
      } else {
        const file = resolveMediaFile(path);
        if (file) source = workspaceFileSource(api, file.targetWsId, file.targetPath);
      }
      if (!source) return false;
      const result = await saveMediaFile({ ...source, transfer, mode: saveAs ? "save-as" : "downloads" });
      return result.canceled ? "cancelled" : result.saved;
    },
    [api, archivedMediaSource, resolveMediaFile, doc?.title, t],
  );

  const loadGenuiMedia = useCallback(
    async (
      rawPath: string,
      opts: { allowLarge: boolean; segmented: boolean; convert: boolean; signal: AbortSignal },
    ) => {
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) {
        throw new Error("Invalid media path");
      }
      if (
        !loadedMediaKeysRef.current.has(trimmed) &&
        loadedMediaKeysRef.current.size >= MAX_GENUI_RPC_MEDIA_PER_FRAME
      ) {
        throw new Error("Media preview limit reached");
      }
      const allowLarge = opts.allowLarge;
      const assetKey = parseGenuiAssetKey(trimmed);
      let blob: Blob;
      let displayPath = trimmed;
      let name = trimmed.split(/[\\/]/).pop() || "media";
      let inferred = inferMediaMimeAndKind(assetKey ?? trimmed);
      let resourceScopeId: string | undefined = ownerHint;
      let canConvert = false;

      if (assetKey) {
        if (!inferred) throw new Error("Unsupported media format");
        const client = api?.host.client as ThumbnailCapableClient | undefined;
        const local = desktop && api && isLocalMediaSource(api.host, ownerHint);
        const nativeFirst = !!local && (inferred.mime === "video/mp4" || inferred.mime === "video/webm");
        if (opts.convert && !nativeFirst) throw new Error("Media conversion unavailable");
        const warm = nativeFirst && api?.host.resources?.peek<Blob>(assetKeyForCache(assetKey));
        const reuse =
          warm && !warm.stale && warm.data instanceof Blob && warm.data.size <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES;
        const segmented = opts.segmented && !!client?.openGenuiAssetPlayback && !!playbackSource(inferred.kind);
        canConvert = nativeFirst && segmented && !opts.convert;
        if (segmented && (!reuse || opts.convert) && client?.openGenuiAssetPlayback) {
          const playback = await client
            .openGenuiAssetPlayback(doc?.id ?? directive.id, assetKey, {
              agentId: agentId ?? null,
              companionId: companionId ?? null,
              resourceId: ownerHint,
              largeOnly: canConvert,
              allowLarge,
              signal: opts.signal,
            })
            .catch((err: unknown) => {
              if (err instanceof HostRequestError && (err.status === 404 || err.status === 405 || err.status === 501)) {
                return null;
              }
              throw err;
            });
          if (playback && playbackSource(inferred.kind, playback.hasAudio)) {
            loadedMediaKeysRef.current.add(trimmed);
            return {
              playback: local ? sharePlaybackParts(playback) : playback,
              name,
              path: displayPath,
              mime: inferred.mime,
              kind: inferred.kind,
              size: playback.size,
            };
          }
        }
        if (opts.convert) throw new Error("Media conversion unavailable");
        blob = await fetchGenuiArchivedAsset(assetKey, opts.signal);
      } else {
        const file = resolveMediaFile(trimmed);
        if (!file) throw new Error("Unsupported or inaccessible media path");
        const { targetWsId, targetPath } = file;
        displayPath = file.displayPath;
        name = file.fileName;
        inferred = file.inferred;
        resourceScopeId = targetWsId;
        const client = api?.host.client;
        if (!client?.readFilePreview) throw new Error("Host media preview unavailable");
        const isRelayRoute = isResourceRelayRoute(targetWsId);
        // The playback endpoint already filters small originals before probing.
        // Only preflight Relay, where we must obtain consent before a large read.
        if (isRelayRoute && !allowLarge) {
          const size = await client.probeFilePreview?.(targetWsId, targetPath, opts.signal).then(
            (info) => info?.size,
            (err: unknown) => (err instanceof HostRequestError && err.status === 413 ? Infinity : undefined),
          );
          opts.signal.throwIfAborted();
          if (size !== undefined && size > RELAY_FREE_AUTO_PREVIEW_MAX_BYTES) {
            throw new HostRequestError(413, "relay_large_media", "Large media requires confirmation over Relay");
          }
        }
        const local = desktop && !!api && isLocalMediaSource(api.host, targetWsId);
        if (opts.convert && !local) throw new Error("Media conversion unavailable");
        const segmented =
          opts.segmented && inferred.kind === "video" && !!client.openFilePlayback && !!playbackSource("video");
        canConvert = !!local && segmented && !opts.convert;
        if (
          segmented &&
          client.openFilePlayback &&
          !(canConvert && api && knownSmallPreview(api.host, targetWsId, targetPath))
        ) {
          const playback = await client
            .openFilePlayback(targetWsId, targetPath, {
              signal: opts.signal,
              largeOnly: !opts.convert,
              allowLarge,
            })
            .catch((err: unknown) => {
              if (err instanceof HostRequestError && err.status === 503) return null;
              throw err;
            });
          if (playback && playbackSource("video", playback.hasAudio)) {
            loadedMediaKeysRef.current.add(trimmed);
            return {
              playback: local ? sharePlaybackParts(playback) : playback,
              name,
              path: displayPath,
              mime: "video/mp4",
              kind: "video",
              size: playback.size,
            };
          }
        }
        if (opts.convert) throw new Error("Media conversion unavailable");
        const mediaResKey = `filePreview:${targetWsId}:${targetPath}`;
        const previewOpts = allowLarge ? { allowLarge: true } : undefined;
        blob = api?.host.resources
          ? await api.host.resources.read(
              mediaResKey,
              (sig) => {
                const prev = api.host.resources?.peek<Blob>(mediaResKey)?.data;
                return prev instanceof Blob
                  ? client.readFilePreview(targetWsId, targetPath, sig, prev, previewOpts)
                  : client.readFilePreview(targetWsId, targetPath, sig, undefined, previewOpts);
              },
              {
                staleTimeMs: 30_000,
                gcTimeMs: 300_000,
                tags: [`files:${targetWsId}`],
                signal: opts.signal,
                ...(allowLarge ? { force: true } : {}),
              },
            )
          : await client.readFilePreview(targetWsId, targetPath, opts.signal, undefined, previewOpts);
      }

      if (!inferred) throw new Error("Unsupported media format");
      const isRelayRoute = isResourceRelayRoute(resourceScopeId);
      if (isRelayRoute && !allowLarge && blob.size > RELAY_FREE_AUTO_PREVIEW_MAX_BYTES) {
        throw new HostRequestError(
          413,
          "relay_large_media",
          `Large media (${Math.max(1, Math.round(blob.size / (1024 * 1024)))} MB) requires confirmation over Relay`,
        );
      }
      loadedMediaKeysRef.current.add(trimmed);
      // Structured cloning a Blob avoids materializing a second file-sized JavaScript buffer.
      const rawMime = (blob.type || inferred.mime).split(";", 1)[0]?.trim().toLowerCase() || inferred.mime;
      const safeMime = rawMime.startsWith("video/") || rawMime.startsWith("audio/") ? rawMime : inferred.mime;
      return {
        blob: blob.type === safeMime ? blob : blob.slice(0, blob.size, safeMime),
        canConvert: canConvert && blob.size <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
        mime: safeMime,
        name,
        path: displayPath,
        kind: inferred.kind,
        size: blob.size,
      };
    },
    [
      api,
      agentId,
      companionId,
      desktop,
      assetKeyForCache,
      directive.id,
      doc?.id,
      fetchGenuiArchivedAsset,
      isResourceRelayRoute,
      ownerHint,
      resolveMediaFile,
    ],
  );

  const readWorkspaceFileForGenui = useCallback(
    async (
      rawPath: string,
      opts?: { startLine?: unknown; endLine?: unknown; maxBytes?: unknown },
    ): Promise<{
      path: string;
      content: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      truncated: boolean;
    }> => {
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
        throw new Error("Invalid file path");
      }
      const resolved = resolveFileTarget({
        href: trimmed,
        activeWorkspaceId: workspaceId,
        activeWorkspacePath: workspacePath,
        workspaces,
      });
      if (resolved.kind !== "workspace" || !resolved.path) {
        throw new Error("Only files inside the active workspace can be read");
      }
      const client = api?.host.client;
      if (!client?.readFile) throw new Error("Host file read unavailable");
      const fileResKey = `file:${resolved.workspaceId}:${resolved.path}`;
      const file = api?.host.resources
        ? await api.host.resources.read(
            fileResKey,
            (sig) => client.readFile(resolved.workspaceId, resolved.path, sig),
            {
              staleTimeMs: 15_000,
              gcTimeMs: 120_000,
              tags: [`files:${resolved.workspaceId}`],
            },
          )
        : await client.readFile(resolved.workspaceId, resolved.path);
      if (file.text === null) throw new Error("Binary or oversized file cannot be displayed as text");
      const allLines = file.text.replace(/\r\n?/g, "\n").split("\n");
      const totalLines = allLines.length;
      const reqStart =
        typeof opts?.startLine === "number" && Number.isInteger(opts.startLine) && opts.startLine > 0
          ? opts.startLine
          : 1;
      const reqEnd =
        typeof opts?.endLine === "number" && Number.isInteger(opts.endLine) && opts.endLine >= reqStart
          ? opts.endLine
          : Math.min(totalLines, reqStart + MAX_GENUI_RPC_TEXT_LINES - 1);
      const boundedEnd = Math.min(totalLines, reqEnd, reqStart + MAX_GENUI_RPC_TEXT_LINES - 1);
      const maxBytes =
        typeof opts?.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
          ? Math.min(MAX_GENUI_RPC_TEXT_BYTES, Math.floor(opts.maxBytes))
          : MAX_GENUI_RPC_TEXT_BYTES;
      let content = allLines.slice(reqStart - 1, boundedEnd).join("\n");
      let truncated = file.truncated || boundedEnd < Math.min(totalLines, reqEnd);
      if (content.length > maxBytes) {
        content = content.slice(0, maxBytes);
        truncated = true;
      }
      return {
        path: resolved.path,
        content,
        totalLines,
        startLine: reqStart,
        endLine: Math.max(reqStart, boundedEnd),
        truncated,
      };
    },
    [api, workspaceId, workspacePath, workspaces],
  );

  const readWorkspaceDiffForGenui = useCallback(
    async (
      rawPath: string,
      areaRaw?: unknown,
    ): Promise<{ path: string; area: "unstaged" | "staged"; patch: string; truncated: boolean }> => {
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
        throw new Error("Invalid diff path");
      }
      const resolved = resolveFileTarget({
        href: trimmed,
        activeWorkspaceId: workspaceId,
        activeWorkspacePath: workspacePath,
        workspaces,
      });
      const targetWsId = resolved.kind === "workspace" ? resolved.workspaceId : workspaceId;
      const targetPath =
        resolved.kind === "workspace" && resolved.path
          ? resolved.path
          : !trimmed.includes("..") && !trimmed.startsWith("/")
            ? trimmed.replace(/^\.\//, "")
            : null;
      if (!targetWsId || !targetPath) {
        throw new Error("Diff path must be inside the active workspace");
      }
      const area: "unstaged" | "staged" = areaRaw === "staged" ? "staged" : "unstaged";
      const client = api?.host.client;
      if (!client?.workspaceDiff) throw new Error("Host diff read unavailable");
      const diffResKey = `diff:${targetWsId}:${area}:${targetPath}`;
      const diff = api?.host.resources
        ? await api.host.resources.read(diffResKey, (sig) => client.workspaceDiff(targetWsId, targetPath, area, sig), {
            staleTimeMs: 10_000,
            gcTimeMs: 60_000,
            tags: [`diff:${targetWsId}`],
          })
        : await client.workspaceDiff(targetWsId, targetPath, area);
      const rawPatch = diff.patch ?? "";
      const truncated = rawPatch.length > MAX_GENUI_RPC_TEXT_BYTES;
      return {
        path: targetPath,
        area,
        patch: truncated ? rawPatch.slice(0, MAX_GENUI_RPC_TEXT_BYTES) : rawPatch,
        truncated,
      };
    },
    [api, workspaceId, workspacePath, workspaces],
  );

  const exportResolvedImageMap = useCallback((): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of resolvedImagesRef.current.entries()) out[k] = v.url;
    return out;
  }, []);

  const clearHoverSelfRef = useRef<() => void>(() => {});
  clearHoverSelfRef.current = () => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    setHovered(false);
  };
  const activateHover = useCallback(() => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    if (activeGenuiHoverClear && activeGenuiHoverClear !== clearHoverSelfRef.current) {
      activeGenuiHoverClear();
    }
    activeGenuiHoverClear = clearHoverSelfRef.current;
    setHovered(true);
  }, []);
  const scheduleHoverClear = useCallback(() => {
    if (hoverLeaveTimerRef.current) clearTimeout(hoverLeaveTimerRef.current);
    hoverLeaveTimerRef.current = setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      if (activeGenuiHoverClear === clearHoverSelfRef.current) activeGenuiHoverClear = null;
      setHovered(false);
    }, 160);
  }, []);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (hoverLeaveTimerRef.current) clearTimeout(hoverLeaveTimerRef.current);
      if (streamPatchTimerRef.current) clearTimeout(streamPatchTimerRef.current);
      if (viewStageTimerRef.current) clearTimeout(viewStageTimerRef.current);
      if (activeGenuiHoverClear === clearHoverSelfRef.current) activeGenuiHoverClear = null;
    },
    [],
  );

  // Keep Preview and Source in one layout slot. The measured height is only pinned for the
  // short hand-off so a tall source listing or a compact preview never teleports the thread.
  const transitionView = useCallback(
    (next: "preview" | "source") => {
      if (next === view) return;
      const currentHeight = viewStageRef.current?.getBoundingClientRect().height;
      if (currentHeight && Number.isFinite(currentHeight)) {
        viewStageHeightRef.current = currentHeight;
        setViewStageHeight(currentHeight);
        setViewStageTransitioning(true);
      } else {
        setViewStageHeight(null);
        setViewStageTransitioning(false);
      }
      if (viewStageTimerRef.current) clearTimeout(viewStageTimerRef.current);
      setViewEverSource(true);
      setView(next);
    },
    [view],
  );

  useLayoutEffect(() => {
    const stage = viewStageRef.current;
    if (!stage || viewStageHeightRef.current === null || (view !== "preview" && view !== "source")) return;
    const active = stage.querySelector<HTMLElement>('[data-genui-view-active="true"]');
    if (!active) return;

    const from = viewStageHeightRef.current;
    viewStageHeightRef.current = null;
    const settle = () => {
      const next = Math.max(1, Math.ceil(active.getBoundingClientRect().height));
      setViewStageHeight(next);
      viewStageTimerRef.current = setTimeout(() => {
        viewStageTimerRef.current = null;
        setViewStageHeight(null);
        setViewStageTransitioning(false);
      }, 220);
    };

    setViewStageHeight(from);
    const raf = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(raf);
  }, [view]);

  // Fetch GenUI document via Client SDK with ResourceCache dedup + offline IndexedDB fallback.
  useEffect(() => {
    if (streaming) return;
    if (documentOverride) {
      setDoc((prev) =>
        prev &&
        prev.id === documentOverride.id &&
        prev.html === documentOverride.html &&
        prev.title === documentOverride.title &&
        prev.kind === documentOverride.kind &&
        prev.libs.join(",") === documentOverride.libs.join(",")
          ? prev
          : documentOverride,
      );
      setLoading(false);
      setError(null);
      return;
    }
    const client = api?.host.client;
    const getGenui = client?.getGenui;
    if (!client || !getGenui) {
      setLoading(false);
      setError("unavailable");
      return;
    }

    const warm = api?.host.resources?.peek<GenuiSurfaceDocument>(resKey)?.data ?? null;
    if (warm && retrySeq === 0) {
      setDoc(warm);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const fetchAndCache = async (signal: AbortSignal): Promise<GenuiSurfaceDocument> => {
      try {
        const fetched = await getGenui.call(client, directive.id, {
          agentId: agentId ?? null,
          companionId: companionId ?? null,
          resourceId: ownerHint,
          signal,
        });
        if (scope && api?.host.cache) {
          void api.host.cache
            .putMedia(
              scope,
              genuiMediaCacheKey(directive.id),
              new Blob([JSON.stringify(fetched)], { type: GENUI_MEDIA_MIME }),
            )
            .catch(() => {});
        }
        return fetched;
      } catch (err) {
        if (signal.aborted) throw err;
        // Offline / weak-network fallback to scoped IndexedDB cache.
        if (scope && api?.host.cache) {
          try {
            const cachedBlob = await api.host.cache.getMedia(scope, genuiMediaCacheKey(directive.id));
            if (cachedBlob) {
              const parsed = GenuiSurfaceDocumentSchema.safeParse(JSON.parse(await cachedBlob.text()));
              if (parsed.success) return parsed.data;
            }
          } catch {
            // Fall through to original error
          }
        }
        throw err;
      }
    };

    const req = api?.host.resources
      ? api.host.resources.read(resKey, fetchAndCache, {
          staleTimeMs: 300_000,
          gcTimeMs: 900_000,
          tags: [agentId ? `genui:${agentId}` : companionId ? `genui:${companionId}` : "genui"],
          signal: controller.signal,
          ...(retrySeq > 0 ? { force: true } : {}),
        })
      : fetchAndCache(controller.signal);

    void req
      .then((loaded) => {
        if (cancelled) return;
        setDoc(loaded);
        setLoading(false);
        setError(null);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "unavailable");
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [agentId, api, directive.id, documentOverride, ownerHint, companionId, resKey, retrySeq, scope, streaming]);

  const stabilizedStream = useMemo(() => {
    if (!streaming || !streamingHtml) return null;
    return stabilizeStreamingHtml(streamingHtml, { stripScripts: true, markOpenWidgets: true });
  }, [streaming, streamingHtml]);

  const canMountStreamShell = Boolean(streaming && stabilizedStream?.hasRenderableContent);
  if (canMountStreamShell && !streamShellEverActivated) {
    setStreamShellEverActivated(true);
  }

  const completeness = useMemo<GenuiCompletenessResult | null>(() => {
    if (streaming || !doc) return null;
    return checkGenuiCompleteness(doc.html, { fenceClosed });
  }, [doc, fenceClosed, streaming]);

  // If output stopped mid-script or mid-tag, render the stabilized safe HTML so partial content still displays cleanly without SyntaxError crashes.
  const effectiveDocHtml = useMemo(() => {
    if (!doc) return "";
    if (!completeness || completeness.complete) return doc.html;
    const hasScriptOrStyleTruncation = completeness.issues.some(
      (i) =>
        i.code === "unclosed_script" ||
        i.code === "unclosed_style" ||
        i.code === "unbalanced_script_syntax" ||
        i.code === "truncated_tag" ||
        i.code === "unclosed_fence",
    );
    if (!hasScriptOrStyleTruncation) return doc.html;
    const safe = stabilizeStreamingHtml(doc.html, { stripScripts: true, markOpenWidgets: false });
    if (!safe.bodyHtml.trim() && !safe.styles.trim()) return doc.html;
    const styleBlock = safe.styles.trim() ? `<style>${safe.styles}</style>` : "";
    return `${styleBlock}${safe.bodyHtml}`;
  }, [completeness, doc]);

  const effectiveLibsKey = useMemo(() => {
    if (doc) return inferGenuiLibs(effectiveDocHtml, doc.libs).join(",");
    if (streaming && (streamingHtml || streamingLibs?.length)) {
      return inferGenuiLibs(streamingHtml ?? "", streamingLibs).join(",");
    }
    return "";
  }, [doc, effectiveDocHtml, streaming, streamingHtml, streamingLibs]);
  // Only rebuild srcdoc for changes to its content. A refresh must not
  // serialize a new theme snapshot and restart an already playing video.
  const effectiveLibs = useMemo(
    () => (effectiveLibsKey ? (effectiveLibsKey.split(",") as GenuiLib[]) : []),
    [effectiveLibsKey],
  );

  // Lazy load declared + inferred offline libraries (`chart`, `d3`, `katex`, `marked`, `react`, `three`) — starts in parallel during streaming!
  useEffect(() => {
    if (!doc && !streaming) return;
    const requested = effectiveLibs;
    if (requested.length === 0 || requested.every((lib) => typeof libScriptsRef.current[lib] === "string")) {
      setLibsFailed(false);
      setLibsReady(true);
      return;
    }
    let cancelled = false;
    setLibsFailed(false);
    setLibsReady(false);
    void loadOfflineGenuiLibs(requested)
      .then((loaded) => {
        if (cancelled) return;
        setLibScripts((prev) => ({ ...prev, ...loaded }));
        setLibsReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setLibsFailed(true);
          setLibsReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [doc, effectiveLibs, streaming]);

  // Prewarm the lazy Mermaid chunk as soon as either streaming or loaded GenUI HTML references Mermaid.
  useEffect(() => {
    const source = doc?.html ?? (streaming ? (streamingHtml ?? "") : "");
    if (!source) return;
    if (source.includes("ramulus.mermaid") || source.includes("data-rm-mermaid")) {
      prewarmMermaid();
    }
  }, [doc?.html, streaming, streamingHtml]);

  const hasRequiredLibs = Boolean(
    doc &&
      (effectiveLibs.length === 0 || libsFailed || effectiveLibs.every((lib) => typeof libScripts[lib] === "string")),
  );
  const readyToRender = Boolean(!streaming && doc && libsReady && hasRequiredLibs);

  // Track 1 (zero-reload in-place final morph) vs Track 2 (double-buffered clean canonical iframe cutover for scripted/lib cards).
  const docNeedsCanonicalSwap = Boolean(
    doc &&
      (effectiveLibs.length > 0 ||
        /<script\b/i.test(effectiveDocHtml) ||
        /\bon[a-z]+\s*=/i.test(effectiveDocHtml) ||
        /<(?:html|head|body)\b/i.test(effectiveDocHtml) ||
        !streamShellPainted ||
        viewEverSource),
  );
  const useStreamShellAsFinal = Boolean(
    !streaming && doc && view === "preview" && streamShellPainted && !docNeedsCanonicalSwap && !viewEverSource,
  );
  const keepStreamShellMounted = Boolean(
    (streaming && streamShellEverActivated) ||
      useStreamShellAsFinal ||
      (!streaming && streamShellPainted && docNeedsCanonicalSwap && !canonicalReady),
  );
  const doubleBufferHolding = Boolean(
    !streaming && doc && view === "preview" && docNeedsCanonicalSwap && streamShellPainted && !canonicalReady,
  );
  const doubleBufferStaging = Boolean(doubleBufferHolding && readyToRender);

  const runtimeErrorTemplate = useMemo(() => t("genui.runtimeError", { message: "{message}" }), [t]);
  const mermaidLoadingLabel = useMemo(() => t("genui.mermaidLoading"), [t]);
  const mermaidZoomLabel = useMemo(() => t("genui.mermaidZoom"), [t]);
  const kitLabels = useMemo<Record<string, string>>(
    () => ({
      previewUnavailable: t("genui.kit.previewUnavailable"),
      retry: t("common.retry"),
      relayLargeMediaTitle: t("preview.relayLargeMediaTitle"),
      relayLargeMediaLoad: t("preview.relayLargeMediaLoad"),
      before: t("genui.kit.before"),
      after: t("genui.kit.after"),
      wipe: t("genui.kit.wipe"),
      copyImage: t("media.lightbox.copy"),
      downloadImage: t("media.lightbox.download"),
      downloadMedia: t("preview.download"),
      downloading: t("browser.downloading"),
      saving: t("file.saving"),
      resumeDownload: t("updater.resumeDownload"),
      paused: t("state.paused"),
      cancel: t("common.cancel"),
      retrying: t("live.retrying"),
      interrupted: t("state.interrupted"),
      transferFailed: t("media.downloadFailed"),
      exitFullscreen: t("preview.exitFullscreen"),
      sideBySide: t("genui.kit.sideBySide"),
      zoom: t("genui.kit.zoom"),
      dragCompare: t("genui.kit.dragCompare"),
      spotlight: t("genui.kit.spotlight"),
      grid: t("genui.kit.grid"),
      all: t("genui.kit.all"),
      shots: t("genui.kit.shots"),
      compare: t("genui.kit.compare"),
      openFullRes: t("genui.kit.openFullRes"),
      prev: t("genui.kit.prev"),
      next: t("genui.kit.next"),
      audio: t("genui.kit.audio"),
      video: t("genui.kit.video"),
      loadingMedia: t("genui.kit.loadingMedia"),
      buffering: t("preview.buffering"),
      open: t("genui.kit.open"),
      mediaUnavailable: t("genui.kit.mediaUnavailable"),
      openMediaWorkbench: t("genui.kit.openMediaWorkbench"),
      play: t("preview.play"),
      pause: t("preview.pause"),
      playbackSpeed: t("preview.playbackSpeed"),
      more: t("common.more"),
      mute: t("preview.mute"),
      unmute: t("preview.unmute"),
      seek: t("preview.seek"),
      prevFrame: t("preview.prevFrame"),
      nextFrame: t("preview.nextFrame"),
      loop: t("preview.loop"),
      expandPreview: t("studio.edit.expand"),
      fullscreen: t("preview.fullscreen"),
      fullscreenFailed: t("fullscreen.failed"),
      openLightbox: t("preview.openLightbox"),
      details: t("genui.kit.details"),
      copy: t("genui.kit.copy"),
      loadingSnippet: t("genui.kit.loadingSnippet"),
      unableReadFile: t("genui.kit.unableReadFile"),
      diff: t("genui.kit.diff"),
      openDiff: t("genui.kit.openDiff"),
      noChanges: t("genui.kit.noChanges"),
      loadingDiff: t("genui.kit.loadingDiff"),
      unableReadDiff: t("genui.kit.unableReadDiff"),
      filterRows: t("genui.kit.filterRows"),
      noMatchingRows: t("genui.kit.noMatchingRows"),
      rows: t("genui.kit.rows"),
      clearFilter: t("genui.kit.clearFilter"),
      copyTable: t("genui.kit.copyTable"),
      tableView: t("genui.kit.tableView"),
      cardView: t("genui.kit.cardView"),
    }),
    [t],
  );

  const streamShellConfigRef = useRef({
    surfaceStateKey,
    labels: kitLabels,
    runtimeErrorTemplate,
    mermaidLoadingLabel,
    mermaidZoomLabel,
  });
  streamShellConfigRef.current = {
    surfaceStateKey,
    labels: kitLabels,
    runtimeErrorTemplate,
    mermaidLoadingLabel,
    mermaidZoomLabel,
  };

  // Persistent streaming shell built ONCE when progressive streaming activates (never rebuilt per chunk!).
  const streamShellSrcDoc = useMemo(() => {
    if (!keepStreamShellMounted) return null;
    const cfg = streamShellConfigRef.current;
    return buildGenuiStreamingShellDoc({
      inline: true,
      nonce: streamNonce,
      snapshot: latestSnapshotRef.current,
      initialState: readGenuiSurfaceState(cfg.surfaceStateKey),
      labels: cfg.labels,
      runtimeErrorTemplate: cfg.runtimeErrorTemplate,
      mermaidLoadingLabel: cfg.mermaidLoadingLabel,
      mermaidZoomLabel: cfg.mermaidZoomLabel,
    });
  }, [keepStreamShellMounted, streamNonce]);

  // Build canonical srcDoc once per loaded document + libs (NEVER rebuilt on theme changes — theme syncs live via postMessage!).
  const srcDoc = useMemo(() => {
    if (!readyToRender || useStreamShellAsFinal) return null;
    return buildGenuiSrcDoc(effectiveDocHtml, {
      inline: true,
      nonce,
      snapshot: latestSnapshotRef.current,
      initialState: readGenuiSurfaceState(surfaceStateKey),
      labels: kitLabels,
      libs: effectiveLibs,
      libScripts,
      runtimeErrorTemplate,
      mermaidLoadingLabel,
      mermaidZoomLabel,
    });
  }, [
    effectiveDocHtml,
    effectiveLibs,
    kitLabels,
    libScripts,
    mermaidLoadingLabel,
    mermaidZoomLabel,
    nonce,
    readyToRender,
    runtimeErrorTemplate,
    surfaceStateKey,
    useStreamShellAsFinal,
  ]);

  const modalSrcDoc = useMemo(() => {
    if (!readyToRender || !fullscreen) return null;
    return buildGenuiSrcDoc(effectiveDocHtml, {
      nonce: modalNonce,
      snapshot: latestSnapshotRef.current,
      initialState: readGenuiSurfaceState(surfaceStateKey),
      labels: kitLabels,
      libs: effectiveLibs,
      libScripts,
      runtimeErrorTemplate,
      mermaidLoadingLabel,
      mermaidZoomLabel,
    });
  }, [
    effectiveDocHtml,
    effectiveLibs,
    fullscreen,
    kitLabels,
    libScripts,
    mermaidLoadingLabel,
    mermaidZoomLabel,
    modalNonce,
    readyToRender,
    runtimeErrorTemplate,
    surfaceStateKey,
  ]);

  const docRevisionKey = `${doc?.id ?? ""}:${doc?.html.length ?? 0}`;
  const prevDocRevisionRef = useRef(docRevisionKey);
  if (prevDocRevisionRef.current !== docRevisionKey) {
    prevDocRevisionRef.current = docRevisionKey;
    if (runtimeError !== null) setRuntimeError(null);
    if (auditIssue !== null) setAuditIssue(null);
    if (canonicalReady) setCanonicalReady(false);
  }
  const streamFrameSource = useSandboxedFrameSrc(streamShellSrcDoc);
  const frameSource = useSandboxedFrameSrc(srcDoc);
  const modalFrameSource = useSandboxedFrameSrc(modalSrcDoc);

  // CSS in the Workbench cannot pause an isolated document. Keep each
  // frame mounted and relay visibility independently of its document/height.
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const inactive = useWindowInactive();
  const [inView, setInView] = useState(true);
  const observeCard = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node;
    if (node) return observeMotionVisibility(node, setInView);
  }, []);
  const hidden = tabHidden || pageHidden || inactive;
  const inlineHidden = hidden || fullscreen || !inView;
  const syncMotion = useCallback(() => {
    postGenuiMotion(iframeRef.current, nonce, inlineHidden || doubleBufferStaging);
    postGenuiMotion(streamIframeRef.current, streamNonce, inlineHidden);
    postGenuiMotion(modalIframeRef.current, modalNonce, hidden);
  }, [doubleBufferStaging, hidden, inlineHidden, modalNonce, nonce, streamNonce]);
  useLayoutEffect(syncMotion, [syncMotion]);

  // Dispatch throttled incremental DOM morph patches (and immediate Track 1 final commit) into the persistent streaming shell.
  const flushStreamPatchNow = useCallback(
    (force = false) => {
      if (streamPatchTimerRef.current) {
        clearTimeout(streamPatchTimerRef.current);
        streamPatchTimerRef.current = null;
      }
      const patch = latestStreamPatchRef.current;
      const frame = streamIframeRef.current;
      if (!patch || !frame) return;
      const sig = `${patch.final ? "F" : "S"}\0${patch.styles}\0${patch.bodyClass ?? ""}\0${patch.bodyStyle ?? ""}\0${patch.bodyHtml}`;
      if (!force && sig === streamLastSentSigRef.current) return;
      streamLastSentSigRef.current = sig;
      streamLastSentAtRef.current = Date.now();
      postGenuiStreamPatch(frame, streamNonce, {
        ...patch,
        seq: ++streamPatchSeqRef.current,
      });
    },
    [streamNonce],
  );

  useEffect(() => {
    if (!keepStreamShellMounted) return;
    if (streaming && stabilizedStream && stabilizedStream.hasRenderableContent) {
      latestStreamPatchRef.current = {
        styles: stabilizedStream.styles,
        bodyHtml: rewriteRawLocalMediaTags(stabilizedStream.bodyHtml),
        bodyClass: stabilizedStream.bodyClass,
        bodyStyle: stabilizedStream.bodyStyle,
        final: false,
      };
    } else if (useStreamShellAsFinal && doc) {
      const settledStabilized = stabilizeStreamingHtml(effectiveDocHtml, {
        stripScripts: true,
        markOpenWidgets: false,
      });
      latestStreamPatchRef.current = {
        styles: settledStabilized.styles,
        bodyHtml: rewriteRawLocalMediaTags(settledStabilized.bodyHtml),
        bodyClass: settledStabilized.bodyClass,
        bodyStyle: settledStabilized.bodyStyle,
        final: true,
      };
    } else {
      return;
    }

    if (!streamShellReady) return;
    if (latestStreamPatchRef.current.final) {
      flushStreamPatchNow();
      return;
    }
    const elapsed = Date.now() - streamLastSentAtRef.current;
    if (elapsed >= STREAM_PATCH_THROTTLE_MS) {
      flushStreamPatchNow();
      return;
    }
    if (!streamPatchTimerRef.current) {
      streamPatchTimerRef.current = setTimeout(() => {
        streamPatchTimerRef.current = null;
        flushStreamPatchNow();
      }, STREAM_PATCH_THROTTLE_MS - elapsed);
    }
  }, [
    doc,
    effectiveDocHtml,
    flushStreamPatchNow,
    keepStreamShellMounted,
    stabilizedStream,
    streamShellReady,
    streaming,
    useStreamShellAsFinal,
  ]);

  // Bounded safety timer for Track 2 double-buffered atomic swap in case a scripted frame loads slowly or in headless tests.
  useEffect(() => {
    if (!doubleBufferStaging || !(frameSource.src || frameSource.srcDoc)) return;
    const timer = setTimeout(() => {
      setCanonicalReady(true);
    }, DOUBLE_BUFFER_SWAP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [doubleBufferStaging, frameSource.src, frameSource.srcDoc]);

  // Live zero-reload synchronization of palette, appearance, typography, density, glass & radial transitions.
  useEffect(() => {
    return subscribeRamulusVisualTheme((snapshot) => {
      latestSnapshotRef.current = snapshot;
      postRamulusThemeToFrame(iframeRef.current, nonce, snapshot);
      postRamulusThemeToFrame(streamIframeRef.current, streamNonce, snapshot);
      if (fullscreen) {
        postRamulusThemeToFrame(modalIframeRef.current, modalNonce, snapshot);
      }
    });
  }, [fullscreen, modalNonce, nonce, streamNonce]);

  // Immersive mobile status-bar / Escape handling when Fullscreen Studio Modal is open.
  useEffect(() => {
    if (!fullscreen) return;
    const snap = readRamulusVisualSnapshot();
    pushSystemChromeOverride({
      id: `genui-modal-${frameId}`,
      appearance: snap.appearance,
      statusBarColor: snap.tokens["--surface"] || (snap.appearance === "dark" ? "#242a26" : "#fcfcf9"),
    });
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        if (
          ev.defaultPrevented ||
          api?.overlays.hasOverlay() ||
          document.querySelector(".img-lightbox") ||
          document.querySelector(".att-preview-backdrop")
        ) {
          return;
        }
        ev.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      popSystemChromeOverride(`genui-modal-${frameId}`);
    };
  }, [api, frameId, fullscreen]);

  const handleBridgeAction = useCallback(
    (
      action: string,
      payload: Record<string, unknown>,
      inlineVideo?: {
        origin: () => DOMRect | null;
        onPlaybackReturn: (state: VideoPlaybackState) => void;
        playback: FilePlayback | undefined;
      },
    ) => {
      const haptics = api?.platform.haptics;
      const toast = api?.overlays.toast;
      switch (action) {
        case "haptic": {
          const style = typeof payload.style === "string" ? payload.style : "selection";
          if (style === "light" || style === "medium" || style === "heavy") haptics?.impact(style);
          else if (style === "success" || style === "warning" || style === "error") haptics?.notify(style);
          else haptics?.selection?.();
          return;
        }
        case "toast": {
          const message = typeof payload.message === "string" ? payload.message.trim().slice(0, 180) : "";
          if (!message) return;
          const kind = payload.kind === "ok" || payload.kind === "err" ? payload.kind : "info";
          toast?.(message, { kind });
          return;
        }
        case "copy": {
          const text = typeof payload.text === "string" ? payload.text : "";
          if (!text || text.length > 200_000) return;
          if (onCopy) onCopy(text);
          else void copyClientText(text);
          haptics?.impact("light");
          const label = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : null;
          toast?.(label ? `${t("genui.copied")} · ${label}` : t("genui.copied"), { kind: "ok" });
          return;
        }
        case "openFile": {
          if (!onOpenFile) return;
          const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
          if (!rawPath || rawPath.length > 512 || /[\r\n\0]/.test(rawPath)) return;
          const resolved = resolveFileTarget({
            href: rawPath,
            activeWorkspaceId: workspaceId,
            activeWorkspacePath: workspacePath,
            workspaces,
          });
          const explicitLine =
            typeof payload.line === "number" && Number.isInteger(payload.line) && payload.line > 0
              ? payload.line
              : undefined;
          const explicitEndLine =
            typeof payload.endLine === "number" && Number.isInteger(payload.endLine) && payload.endLine > 0
              ? payload.endLine
              : undefined;
          if (resolved.kind === "workspace" && resolved.path) {
            const line = explicitLine ?? resolved.line;
            const endLine = explicitEndLine ?? resolved.endLine;
            haptics?.impact("light");
            onOpenFile(resolved.path, line, {
              ...(endLine !== undefined ? { endLine } : {}),
              ...(resolved.crossWorkspace ? { workspaceId: resolved.workspaceId } : {}),
            });
            return;
          }
          if (resolved.kind === "external-local") {
            const hostFs = hostFsLocation(resolved.absPath, hostScope);
            if (!hostFs) return;
            const line = explicitLine ?? resolved.line;
            const endLine = explicitEndLine ?? resolved.endLine;
            haptics?.impact("light");
            onOpenFile(hostFs.path, line, {
              ...(endLine !== undefined ? { endLine } : {}),
              workspaceId: hostFs.workspaceId,
            });
            return;
          }
          return;
        }
        case "openDiff": {
          if (!onOpenDiff) return;
          const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
          if (!rawPath || rawPath.length > 512 || /[\r\n\0]/.test(rawPath)) return;
          const resolved = resolveFileTarget({
            href: rawPath,
            activeWorkspaceId: workspaceId,
            activeWorkspacePath: workspacePath,
            workspaces,
          });
          const diffPath =
            resolved.kind === "workspace" && resolved.path
              ? resolved.path
              : !rawPath.includes("..") && !rawPath.startsWith("/")
                ? rawPath.replace(/^\.\//, "")
                : null;
          if (!diffPath) return;
          haptics?.impact("light");
          onOpenDiff(diffPath);
          return;
        }
        case "openUri": {
          const rawUri = typeof payload.uri === "string" ? payload.uri.trim() : "";
          if (!rawUri || rawUri.length > 1024 || !isSafeRamulusHref(rawUri)) return;
          haptics?.impact("light");
          if (onOpenRamulusUri) {
            onOpenRamulusUri(rawUri);
            return;
          }
          if (api) {
            openRamulusUri(api, rawUri, { activeWorkspaceId: workspaceId });
          }
          return;
        }
        case "openUrl": {
          const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
          if (!rawUrl || rawUrl.length > 2048 || !/^https?:\/\//i.test(rawUrl)) return;
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            return;
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
          haptics?.impact("light");
          const launch = () => (api ? openWebLink(api, parsed.href) : openExternalUrl(parsed.href));
          if (api?.overlays.confirm) {
            void api.overlays
              .confirm({
                title: t("genui.openUrlConfirmTitle"),
                body: t("genui.openUrlConfirmBody", { url: parsed.href }),
                ok: t("genui.openUrlConfirmOk"),
              })
              .then((confirmed) => {
                if (confirmed) launch();
              });
          } else {
            launch();
          }
          return;
        }
        case "submit": {
          const formatted = formatGenuiSubmitText(payload, doc?.title);
          if (!formatted.trim()) return;
          if (payload.send === true && onSendComposer) {
            haptics?.notify?.("success");
            onSendComposer(formatted);
            toast?.(t("genui.sentDecision"), { kind: "ok" });
            return;
          }
          if (!onFillComposer) {
            if (onCopy) onCopy(formatted);
            else void copyClientText(formatted);
            haptics?.impact("light");
            toast?.(t("genui.copied"), { kind: "ok" });
            return;
          }
          haptics?.impact("light");
          onFillComposer(formatted, { append: payload.append === true });
          toast?.(t("genui.filledComposer"), { kind: "ok" });
          return;
        }
        case "fillComposer": {
          const text = typeof payload.text === "string" ? payload.text.slice(0, 16_000) : "";
          if (!text.trim()) return;
          if (!onFillComposer) {
            if (onCopy) onCopy(text);
            else void copyClientText(text);
            haptics?.impact("light");
            toast?.(t("genui.copied"), { kind: "ok" });
            return;
          }
          haptics?.impact("light");
          onFillComposer(text, { append: payload.append === true });
          toast?.(t("genui.filledComposer"), { kind: "ok" });
          return;
        }
        case "openLightbox": {
          if (!onOpenLightbox && !lightbox) return;
          const fallbackTitle = doc?.title ?? "visual";
          const stamp = Date.now();
          const buildPathLightboxItem = (
            rawPath: string,
            rawName: unknown,
            previewSrc: string,
            idx: number,
          ): LightboxImageItem | null => {
            const ref = resolveGenuiImageRef(rawPath);
            if (!ref) return null;
            const realFileName = resolveDownloadFilename({
              fileName: ref.path.split("/").pop() || ref.name,
              sourcePath: ref.displayPath,
              fallbackBase: "image",
            });
            const label =
              typeof rawName === "string" && rawName.trim()
                ? rawName.trim().slice(0, 80)
                : realFileName || fallbackTitle;
            const warmPreview =
              resolvedImagesRef.current.get(rawPath.trim())?.url ??
              (previewSrc.toLowerCase().startsWith("data:image/") ? previewSrc : null);
            const localPath = !ref.assetKey
              ? resolveLocalWorkspaceFilePath(api?.host, ref.workspaceId, ref.path)
              : null;
            const createTicket = api?.host.client.createFileStreamTicket;
            const loadStreamUrl =
              !ref.assetKey && typeof createTicket === "function"
                ? () =>
                    createTicket(ref.workspaceId, ref.path, { download: true })
                      .then((ticket) => ticket?.url ?? null)
                      .catch(() => null)
                : undefined;
            return {
              id: `genui-path:${ref.workspaceId}:${ref.path}:${idx}:${stamp}`,
              name: label,
              fileName: realFileName,
              previewUrl: warmPreview,
              ...(localPath ? { localPath } : {}),
              ...(localPath && api?.platform.revealPath
                ? { onReveal: () => api.platform.revealPath?.(localPath) }
                : {}),
              loadFull: (sig) => readFullGenuiImageBlob(ref, sig, { allowLarge: true }),
              loadRawFull: (sig, retry = false) => readFullGenuiImageBlob(ref, sig, { allowLarge: true, force: retry }),
              ...(loadStreamUrl ? { loadStreamUrl } : {}),
              prefetch: adjacentImagePrefetch(api, ref.workspaceId, (sig) => readFullGenuiImageBlob(ref, sig)),
              sourcePath: ref.displayPath,
              ...(!ref.assetKey && onOpenFile
                ? {
                    onLocate: () =>
                      onOpenFile(
                        ref.path,
                        undefined,
                        ref.crossWorkspace ? { workspaceId: ref.workspaceId } : undefined,
                      ),
                  }
                : {}),
            };
          };

          const rawItems = Array.isArray(payload.items) ? payload.items : null;
          if (rawItems && rawItems.length > 0) {
            const requestedIndex =
              typeof payload.index === "number" && Number.isInteger(payload.index) ? payload.index : 0;
            const lbItems: LightboxImageItem[] = [];
            let singleFallbackBlob: { blob: Blob; name: string } | null = null;
            let activeIndex = 0;
            let totalChars = 0;
            for (let i = 0; i < rawItems.length && lbItems.length < MAX_LIGHTBOX_GALLERY_ITEMS; i++) {
              const entry = rawItems[i] as { src?: unknown; path?: unknown; name?: unknown } | null;
              const entryPath = typeof entry?.path === "string" ? entry.path.trim() : "";
              const entrySrc = typeof entry?.src === "string" ? entry.src.trim() : "";
              if (entryPath) {
                const pathItem = buildPathLightboxItem(entryPath, entry?.name, entrySrc, i);
                if (pathItem) {
                  if (i === requestedIndex) activeIndex = lbItems.length;
                  lbItems.push(pathItem);
                  continue;
                }
              }
              if (!entrySrc) continue;
              if (i !== requestedIndex && totalChars + entrySrc.length > MAX_LIGHTBOX_GALLERY_CHARS) continue;
              const decoded = decodeLightboxSource(entrySrc, entry?.name, `${fallbackTitle}-${i + 1}`);
              if (!decoded) continue;
              if (i === requestedIndex) {
                activeIndex = lbItems.length;
                singleFallbackBlob = { blob: decoded.blob, name: decoded.name };
              }
              totalChars += entrySrc.length;
              lbItems.push({
                id: `genui:${doc?.id ?? frameId}:${i}:${stamp}`,
                name: decoded.name,
                blob: decoded.blob,
                previewUrl: decoded.previewUrl ?? null,
              });
            }
            if (lbItems.length === 0) return;
            haptics?.impact("light");
            if (lightbox) {
              lightbox.open(lbItems, activeIndex);
              return;
            }
            if (onOpenLightbox && singleFallbackBlob) {
              onOpenLightbox(singleFallbackBlob.blob, singleFallbackBlob.name);
            }
            return;
          }
          const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
          const rawSrc = typeof payload.src === "string" ? payload.src.trim() : "";
          if (rawPath && lightbox) {
            const pathItem = buildPathLightboxItem(rawPath, payload.name, rawSrc, 0);
            if (pathItem) {
              haptics?.impact("light");
              lightbox.open([pathItem], 0);
              return;
            }
          }
          const decoded = decodeLightboxSource(rawSrc, payload.name, fallbackTitle);
          if (!decoded) return;
          haptics?.impact("light");
          if (onOpenLightbox) {
            onOpenLightbox(decoded.blob, decoded.name);
          } else if (lightbox) {
            lightbox.open(
              [
                {
                  id: `genui:${doc?.id ?? frameId}:${stamp}`,
                  name: decoded.name,
                  blob: decoded.blob,
                  previewUrl: decoded.previewUrl ?? null,
                },
              ],
              0,
            );
          }
          return;
        }
        case "openMedia": {
          const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
          const rawSrc = typeof payload.src === "string" ? payload.src.trim() : "";
          const primaryInput = rawPath || rawSrc;
          const dataUriInput = [primaryInput, rawSrc].find((src) => /^data:(?:video|audio)\//i.test(src));
          if (!dataUriInput && (!primaryInput || primaryInput.length > 1024 || /[\r\n\0]/.test(primaryInput))) return;
          const initialTime =
            typeof payload.currentTime === "number" && Number.isFinite(payload.currentTime) && payload.currentTime > 0
              ? payload.currentTime
              : undefined;
          const initialRate =
            typeof payload.playbackRate === "number" &&
            Number.isFinite(payload.playbackRate) &&
            payload.playbackRate >= 0.25 &&
            payload.playbackRate <= 4
              ? payload.playbackRate
              : undefined;
          const autoPlay = payload.autoPlay === true;
          const loop = payload.loop === true;
          const hasAudioHint = typeof payload.hasAudio === "boolean" ? payload.hasAudio : undefined;
          const rawPoster = typeof payload.poster === "string" ? payload.poster.trim() : "";
          const frame = payload.frame;
          const posterUrl =
            inlineVideo &&
            typeof frame === "string" &&
            frame.length < 1_500_000 &&
            /^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(frame)
              ? frame
              : resolvedImagesRef.current.get(rawPoster)?.url;
          const subtitle =
            typeof payload.caption === "string" && payload.caption.trim()
              ? payload.caption.trim().slice(0, 160)
              : undefined;
          const stamp = Date.now();
          const handoff = {
            initialTime,
            initialRate,
            autoPlay,
            loop,
            posterUrl,
            videoOrigin: inlineVideo?.origin,
            hasAudioHint,
            onPlaybackReturn: inlineVideo?.onPlaybackReturn,
            initialMuted: payload.muted === true,
            initialVolume:
              typeof payload.volume === "number" && payload.volume >= 0 && payload.volume <= 1
                ? payload.volume
                : undefined,
          };

          if (dataUriInput) {
            if (!mediaPreview || dataUriInput.length > 36_000_000) return;
            const match = /^data:(video|audio)\/([a-z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(
              dataUriInput,
            );
            if (!match) return;
            const kind = match[1]?.toLowerCase() === "audio" ? "audio" : "video";
            const mime = `${kind}/${match[2]?.toLowerCase() ?? (kind === "audio" ? "mpeg" : "mp4")}`;
            let blob: Blob;
            try {
              const bin = atob((match[3] ?? "").replace(/\s+/g, ""));
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              blob = new Blob([bytes], { type: mime });
            } catch {
              return;
            }
            const title =
              typeof payload.title === "string" && payload.title.trim()
                ? payload.title.trim().slice(0, 120)
                : doc?.title || (kind === "audio" ? t("genui.kit.audio") : t("genui.kit.video"));
            haptics?.impact("light");
            mediaPreview.open({
              id: `genui-media-data:${doc?.id ?? frameId}:${stamp}`,
              kind,
              title,
              subtitle,
              mime,
              size: blob.size,
              blob,
              ...handoff,
            });
            return;
          }

          const assetKey = parseGenuiAssetKey(primaryInput);
          if (assetKey) {
            const inferred = inferMediaMimeAndKind(assetKey);
            if (!inferred || !mediaPreview) return;
            const title =
              typeof payload.title === "string" && payload.title.trim()
                ? payload.title.trim().slice(0, 120)
                : doc?.title || inferred.kind;
            const original = archivedMediaSource(assetKey, title);
            haptics?.impact("light");
            mediaPreview.open({
              id: `genui-media-asset:${doc?.id ?? frameId}:${assetKey}:${stamp}`,
              resourceId: ownerHint,
              kind: inferred.kind,
              title,
              subtitle,
              mime: inferred.mime,
              fileName: original?.filename,
              loadOriginalUrl: original?.loadStreamUrl,
              loadOriginalBlob: original?.loadBlob,
              openDownload: original?.openDownload,
              load: async (signal) => {
                // Keep a segmented replay seekable without downloading the entire archive on expand.
                const playback = inlineVideo?.playback;
                if (playback) return { kind: "playback", playback, size: playback.size, mime: inferred.mime };
                const blob = await fetchGenuiArchivedAsset(assetKey, signal);
                return { kind: "blob", blob, mime: blob.type || inferred.mime };
              },
              ...handoff,
            });
            return;
          }

          const file = resolveMediaFile(primaryInput);
          if (!file) return;
          const { targetWsId, targetPath, displayPath, fileName, crossWs, inferred } = file;
          const openTargetFile = onOpenFile
            ? () => onOpenFile(targetPath, undefined, crossWs ? { workspaceId: targetWsId } : undefined)
            : undefined;
          if (!mediaPreview) {
            openTargetFile?.();
            return;
          }

          const client = api?.host.client;
          const original = api ? workspaceFileSource(api, targetWsId, targetPath) : null;
          const title =
            typeof payload.title === "string" && payload.title.trim() ? payload.title.trim().slice(0, 120) : fileName;
          haptics?.impact("light");
          mediaPreview.open({
            id: `genui-media-file:${targetWsId}:${targetPath}:${stamp}`,
            resourceId: targetWsId,
            kind: inferred.kind,
            title,
            subtitle,
            mime: inferred.mime,
            sourcePath: displayPath,
            fileName,
            localPath: original?.localPath,
            loadOriginalUrl: original?.loadStreamUrl,
            loadOriginalBlob: original?.loadBlob,
            openDownload: original?.openDownload,
            onOpenFile: openTargetFile,
            load: async (signal: AbortSignal): Promise<LoadedMediaPreviewSource> => {
              const existing = inlineVideo?.playback;
              if (existing) return { kind: "playback", playback: existing, size: existing.size, mime: inferred.mime };
              const mediaResKey = `filePreview:${targetWsId}:${targetPath}`;
              const cached = api?.host.resources?.peek<Blob>(mediaResKey)?.data;
              if (!(inlineVideo && cached instanceof Blob) && typeof client?.createFileStreamTicket === "function") {
                const ticket = await client.createFileStreamTicket(targetWsId, targetPath, signal).catch(() => null);
                if (signal.aborted) throw new DOMException("Aborted", "AbortError");
                if (ticket?.url) {
                  return {
                    kind: "stream",
                    url: ticket.url,
                    size: ticket.size,
                    mime: ticket.mime || inferred.mime,
                  };
                }
              }
              if (!client?.readFilePreview) throw new Error("Host media preview unavailable");
              if (cached instanceof Blob) {
                return { kind: "blob", blob: cached, mime: cached.type || inferred.mime };
              }
              if (client.openFilePlayback && playbackSource(inferred.kind)) {
                const playback = await client.openFilePlayback(targetWsId, targetPath, {
                  signal,
                  largeOnly: true,
                  allowLarge: true,
                });
                if (playback && playbackSource(inferred.kind, playback.hasAudio)) {
                  return { kind: "playback", playback, size: playback.size, mime: inferred.mime };
                }
              }
              const blob = await client.readFilePreview(targetWsId, targetPath, signal, undefined, {
                allowLarge: true,
              });
              return { kind: "blob", blob, mime: blob.type || inferred.mime };
            },
            ...handoff,
          });
          return;
        }
        case "copyImage":
        case "downloadImage": {
          const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
          const rawSrc = typeof payload.src === "string" ? payload.src.trim() : "";
          const rawName = typeof payload.name === "string" ? payload.name.trim() : "";
          const ref = rawPath ? resolveGenuiImageRef(rawPath) : null;
          const decoded = !ref && rawSrc ? decodeLightboxSource(rawSrc, rawName, doc?.title ?? "visual") : null;
          if (!ref && !decoded) return;
          const filename = ref
            ? resolveDownloadFilename({
                fileName: ref.path.split("/").pop() || ref.name,
                sourcePath: ref.displayPath,
                fallbackBase: "image",
              })
            : decoded
              ? resolveDownloadFilename({
                  fileName: decoded.name,
                  mime: decoded.blob.type,
                  fallbackBase: "image",
                })
              : "image.png";
          const localPath =
            ref && !ref.assetKey ? resolveLocalWorkspaceFilePath(api?.host, ref.workspaceId, ref.path) : null;
          const createTicket = api?.host.client.createFileStreamTicket;
          const loadStreamUrl =
            ref && !ref.assetKey && typeof createTicket === "function"
              ? () =>
                  createTicket(ref.workspaceId, ref.path, { download: true })
                    .then((ticket) => ticket?.url ?? null)
                    .catch(() => null)
              : undefined;
          const loadBlob = ref
            ? () => readFullGenuiImageBlob(ref, new AbortController().signal, { allowLarge: true })
            : undefined;
          if (action === "copyImage") {
            void copyMediaImage({
              mode: "auto",
              filename,
              mimeType: decoded?.blob.type,
              localPath,
              loadStreamUrl,
              blob: decoded?.blob ?? null,
              loadBlob,
              platform: api?.platform,
              overlays: api?.overlays,
              t,
            });
          } else {
            void saveMediaFile({
              filename,
              mimeType: decoded?.blob.type,
              mode: payload.saveAs === true ? "save-as" : "downloads",
              localPath,
              loadStreamUrl,
              blob: decoded?.blob ?? null,
              loadBlob,
              platform: api?.platform,
              overlays: api?.overlays,
              t,
            });
          }
          return;
        }
      }
    },
    [
      api,
      doc,
      fetchGenuiArchivedAsset,
      ownerHint,
      archivedMediaSource,
      resolveMediaFile,
      frameId,
      hostScope,
      lightbox,
      mediaPreview,
      onCopy,
      onFillComposer,
      onOpenDiff,
      onOpenFile,
      onOpenLightbox,
      onOpenRamulusUri,
      onSendComposer,
      readFullGenuiImageBlob,
      resolveGenuiImageRef,
      t,
      workspaceId,
      workspacePath,
      workspaces,
    ],
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const bridgeRef = useRef({
    activateHover,
    canonicalReady,
    flushStreamPatchNow,
    handleBridgeAction,
    downloadMedia,
    loadGenuiImageDataUrl,
    loadGenuiMedia,
    readWorkspaceDiffForGenui,
    readWorkspaceFileForGenui,
    scheduleHoverClear,
    sizeKey,
    surfaceStateKey,
    useStreamShellAsFinal,
  });
  bridgeRef.current = {
    activateHover,
    canonicalReady,
    flushStreamPatchNow,
    handleBridgeAction,
    downloadMedia,
    loadGenuiImageDataUrl,
    loadGenuiMedia,
    readWorkspaceDiffForGenui,
    readWorkspaceFileForGenui,
    scheduleHoverClear,
    sizeKey,
    surfaceStateKey,
    useStreamShellAsFinal,
  };

  // Nonce + source-window authenticated postMessage listener for inline, streaming, & fullscreen frames.
  // Attached via useLayoutEffect (before paint) and kept mounted across render/state updates so fast initial
  // iframe messages and in-flight async RPC replies (loadImage, loadMedia, mermaid, readFile/Diff/Json) are never dropped.
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    // Keep the authenticated reader and its credentials in the Workbench, scoped to the requesting frame.
    const readers = new Map<
      string,
      { source: Window; playback: FilePlayback; pending: Map<string, AbortController> }
    >();
    const mediaRequests = new WeakMap<Window, Set<string>>();
    const downloads = new Map<string, MediaTransfer>();
    const applyHeight = (height: number | undefined, frame: HTMLIFrameElement | null) => {
      if (typeof height !== "number" || !Number.isFinite(height)) return;
      // A narrow intermediate width can briefly wrap every word. Follow reflow in both directions, even mid-stream.
      const next = Math.min(GENUI_MAX_INLINE_HEIGHT, Math.max(80, Math.ceil(height)));
      const key = bridgeRef.current.sizeKey;
      if (key && frame && (frame === iframeRef.current || bridgeRef.current.useStreamShellAsFinal)) {
        const width = frame.offsetWidth;
        if (width > 0) inlineSizes.set(key, { width, height: next });
      }
      setMeasuredHeight(next);
    };
    const onMessage = (ev: MessageEvent) => {
      const fromInline = Boolean(iframeRef.current && ev.source === iframeRef.current.contentWindow);
      const fromStream = Boolean(streamIframeRef.current && ev.source === streamIframeRef.current.contentWindow);
      const fromModal = Boolean(modalIframeRef.current && ev.source === modalIframeRef.current.contentWindow);
      if (!fromInline && !fromStream && !fromModal) return;
      const expectedNonce = fromInline ? nonce : fromStream ? streamNonce : modalNonce;
      const sourceFrameRef = fromInline ? iframeRef : fromStream ? streamIframeRef : modalIframeRef;
      const sourceWin = sourceFrameRef.current?.contentWindow ?? null;
      const b = bridgeRef.current;
      const data = ev.data as {
        __ramulusGenuiHeight?: boolean;
        __ramulusGenuiHover?: boolean;
        __ramulusGenuiVideoOnly?: boolean;
        __ramulusGenuiAction?: boolean;
        __ramulusGenuiRpc?: boolean;
        __ramulusGenuiState?: boolean;
        __ramulusGenuiError?: boolean;
        __ramulusGenuiShellReady?: boolean;
        __ramulusGenuiStreamAck?: boolean;
        __ramulusGenuiReady?: boolean;
        __ramulusGenuiAudit?: boolean;
        nonce?: string;
        height?: number;
        hovered?: boolean;
        action?: string;
        callId?: string;
        method?: string;
        payload?: Record<string, unknown>;
        patch?: GenuiStatePatch;
        message?: string;
        issue?: "empty_mount" | "empty_render";
      } | null;
      if (!data || data.nonce !== expectedNonce) return;
      if (!fromModal && typeof data.__ramulusGenuiVideoOnly === "boolean") {
        if (data.__ramulusGenuiVideoOnly) setVideoFrame(expectedNonce);
        else setVideoFrame((prev) => (prev === expectedNonce ? null : prev));
        return;
      }
      if (data.__ramulusGenuiShellReady && fromStream) {
        setStreamShellReady(true);
        postRamulusThemeToFrame(streamIframeRef.current, streamNonce, latestSnapshotRef.current);
        b.flushStreamPatchNow(true);
        return;
      }
      if ((data.__ramulusGenuiStreamAck && fromStream) || (data.__ramulusGenuiHeight && (fromInline || fromStream))) {
        // The retiring shell can still acknowledge a patch after the canonical frame takes over.
        if (fromStream && !b.useStreamShellAsFinal && !streamingRef.current && b.canonicalReady) return;
        if (data.__ramulusGenuiStreamAck && fromStream) setStreamShellPainted(true);
        applyHeight(data.height, sourceFrameRef.current);
        return;
      }
      if (data.__ramulusGenuiReady && fromInline) {
        // A frame can load before layout, then have its animation frames
        // and timers throttled until it crosses the viewport. Ask for its
        // first size from the visible parent once it has a real width.
        if (data.height === undefined && iframeRef.current?.offsetWidth) {
          sourceWin?.postMessage({ __ramulusGenuiMeasure: true, nonce }, "*");
        }
        applyHeight(data.height, sourceFrameRef.current);
        setCanonicalReady(true);
        return;
      }
      if (data.__ramulusGenuiAudit && (fromInline || (fromStream && !streamingRef.current))) {
        if (data.issue === "empty_mount" || data.issue === "empty_render") {
          setAuditIssue(data.issue);
        }
        return;
      }
      if (data.__ramulusGenuiState && data.patch && typeof data.patch === "object") {
        if (streamingRef.current && fromStream) return;
        const nextState = patchGenuiSurfaceState(b.surfaceStateKey, data.patch);
        const siblingFrame = fromModal
          ? b.useStreamShellAsFinal
            ? streamIframeRef.current
            : iframeRef.current
          : modalIframeRef.current;
        const siblingNonce = fromModal ? (b.useStreamShellAsFinal ? streamNonce : nonce) : modalNonce;
        if (siblingFrame?.contentWindow) {
          try {
            siblingFrame.contentWindow.postMessage(
              { __ramulusGenuiStateSync: true, nonce: siblingNonce, state: nextState },
              "*",
            );
          } catch {
            // Sibling frame unavailable
          }
        }
        return;
      }
      if (data.__ramulusGenuiError && typeof data.message === "string" && data.message.trim()) {
        if (!streamingRef.current) {
          setRuntimeError(data.message.trim().slice(0, 600));
        }
        return;
      }
      if (data.__ramulusGenuiHover && (fromInline || fromStream) && typeof data.hovered === "boolean") {
        if (streamingRef.current) return;
        if (data.hovered) {
          b.activateHover();
        } else {
          b.scheduleHoverClear();
        }
        return;
      }
      if (data.__ramulusGenuiRpc && typeof data.callId === "string" && typeof data.method === "string") {
        const callId = data.callId;
        const reply = (res: Record<string, unknown>, transfer?: Transferable[]) => {
          if (!mountedRef.current || !sourceWin || sourceFrameRef.current?.contentWindow !== sourceWin) return;
          try {
            const msg = { __ramulusGenuiRpcResult: true, nonce: expectedNonce, callId, ...res };
            if (transfer && transfer.length > 0) sourceWin.postMessage(msg, "*", transfer);
            else sourceWin.postMessage(msg, "*");
          } catch {
            // Frame may have been torn down
          }
        };
        if (data.method === "mermaid") {
          const code = typeof data.payload?.code === "string" ? data.payload.code.trim() : "";
          if (!code || code.length > 64_000) {
            reply({ ok: false, error: "Invalid Mermaid diagram source" });
            return;
          }
          void renderMermaidSvgForGenui(code)
            .then((svg) => {
              mermaidSvgsRef.current.set(code, svg);
              reply({ ok: true, svg });
            })
            .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : "Mermaid render failed" }));
          return;
        }
        if (data.method === "loadImage") {
          const rawPath = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          if (!rawPath || rawPath.length > 1024) {
            reply({ ok: false, error: "Invalid image path" });
            return;
          }
          void b
            .loadGenuiImageDataUrl(rawPath, data.payload?.maxEdge, {
              allowLarge: data.payload?.allowLarge === true,
              force: data.payload?.force === true,
            })
            .then((res) => reply({ ok: true, ...res }))
            .catch((err) =>
              reply({
                ok: false,
                error: err instanceof Error ? err.message : "Image load failed",
                ...(err instanceof HostRequestError ? { code: err.code } : {}),
              }),
            );
          return;
        }
        if (data.method === "mediaPart" || data.method === "cancelMediaPart") {
          const path = data.payload?.path;
          const index = data.payload?.index;
          const player = data.payload?.player;
          const reader = typeof path === "string" ? readers.get(`${expectedNonce}:${path}`) : undefined;
          if (!reader || sourceWin !== reader.source || typeof player !== "number" || !Number.isSafeInteger(player)) {
            reply({ ok: false, error: "Invalid media part" });
            return;
          }
          if (
            typeof index !== "number" ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= Math.ceil(reader.playback.duration / reader.playback.partSeconds)
          ) {
            reply({ ok: false, error: "Invalid media part" });
            return;
          }
          // Adjacent parts can be in flight together. The player owns its
          // prefetch window and explicitly withdraws obsolete reads on seek.
          const partKey = `${player}:${index}`;
          if (data.method === "cancelMediaPart") {
            reader.pending.get(partKey)?.abort();
            reader.pending.delete(partKey);
            reply({ ok: true });
            return;
          }
          if (
            reader.pending.has(partKey) ||
            reader.pending.size >= MAX_GENUI_RPC_MEDIA_PER_FRAME * 2 ||
            [...reader.pending.keys()].filter((key) => key.startsWith(`${player}:`)).length >= 2
          ) {
            reply({ ok: false, error: "Too many media reads" });
            return;
          }
          const ac = new AbortController();
          reader.pending.set(partKey, ac);
          void reader.playback
            .readPart(index, ac.signal)
            .then(
              (buffer) => reply({ ok: true, buffer }, [buffer]),
              (error: unknown) =>
                reply({
                  ok: false,
                  error: "Media part unavailable",
                  status: error instanceof HostRequestError ? error.status : undefined,
                }),
            )
            .finally(() => {
              if (reader.pending.get(partKey) === ac) reader.pending.delete(partKey);
            });
          return;
        }
        if (data.method === "downloadMedia" || data.method === "controlDownload") {
          const path = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          const embedded = /^data:(?:video|audio)\//i.test(path);
          const key = embedded ? expectedNonce : `${expectedNonce}:${path}`;
          // Only a user gesture on this frame can save media. Never expose a signed URL or a saved path.
          if (
            streamingRef.current ||
            navigator.userActivation?.isActive === false ||
            !path ||
            !sourceWin ||
            (!embedded && !mediaRequests.get(sourceWin)?.has(path))
          ) {
            reply({ ok: false });
            return;
          }
          const active = downloads.get(key);
          if (data.method === "controlDownload") {
            if (!active) return reply({ ok: false });
            switch (data.payload?.action) {
              case "pause":
                active.pause();
                break;
              case "resume":
                active.resume();
                break;
              case "cancel":
                active.cancel();
                break;
              default:
                return reply({ ok: false });
            }
            return reply({ ok: true });
          }
          if (active) return reply({ ok: false });
          const transfer = new MediaTransfer((progress) => reply({ progress }));
          downloads.set(key, transfer);
          const title = typeof data.payload?.title === "string" ? data.payload.title.slice(0, 120) : "";
          void b
            .downloadMedia(path, title, data.payload?.saveAs === true, transfer)
            .then(
              (ok) => reply({ ok: Boolean(ok), cancelled: ok === "cancelled" }),
              () => reply({ ok: false }),
            )
            .finally(() => downloads.delete(key));
          return;
        }
        if (data.method === "loadMedia") {
          const rawPath = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          if (!rawPath || rawPath.length > 1024) {
            reply({ ok: false, error: "Invalid media path" });
            return;
          }
          if (sourceWin) {
            const requested = mediaRequests.get(sourceWin) ?? new Set<string>();
            if (requested.size < MAX_GENUI_RPC_MEDIA_PER_FRAME) requested.add(rawPath);
            mediaRequests.set(sourceWin, requested);
          }
          void b
            .loadGenuiMedia(rawPath, {
              allowLarge: data.payload?.allowLarge === true,
              segmented: data.payload?.segmented === true,
              convert: data.payload?.convert === true && desktop && loadedMediaKeysRef.current.has(rawPath),
              signal: lifetime.signal,
            })
            .then(({ playback, ...res }) => {
              if (!playback || !sourceWin) return reply({ ok: true, ...res });
              if (lifetime.signal.aborted || sourceFrameRef.current?.contentWindow !== sourceWin) return;
              const key = `${expectedNonce}:${rawPath}`;
              for (const pending of readers.get(key)?.pending.values() ?? []) pending.abort();
              readers.set(key, { source: sourceWin, playback, pending: new Map() });
              const { duration, partSeconds, hasAudio } = playback;
              reply({
                ok: true,
                ...res,
                parts: { duration, partSeconds, hasAudio, mime: playbackSource("video", hasAudio)?.mime },
              });
            })
            .catch((err) =>
              reply({
                ok: false,
                error: err instanceof Error ? err.message : "Media load failed",
                ...(err instanceof HostRequestError ? { code: err.code } : {}),
              }),
            );
          return;
        }
        if (data.method === "readFile") {
          const rawPath = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          if (!rawPath) {
            reply({ ok: false, error: "Invalid file path" });
            return;
          }
          void b
            .readWorkspaceFileForGenui(rawPath, {
              startLine: data.payload?.startLine,
              endLine: data.payload?.endLine,
              maxBytes: data.payload?.maxBytes,
            })
            .then((res) => reply({ ok: true, ...res }))
            .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : "File read failed" }));
          return;
        }
        if (data.method === "readDiff") {
          const rawPath = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          if (!rawPath) {
            reply({ ok: false, error: "Invalid diff path" });
            return;
          }
          void b
            .readWorkspaceDiffForGenui(rawPath, data.payload?.area)
            .then((res) => reply({ ok: true, ...res }))
            .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : "Diff read failed" }));
          return;
        }
        if (data.method === "readJson") {
          const rawPath = typeof data.payload?.path === "string" ? data.payload.path.trim() : "";
          if (!rawPath) {
            reply({ ok: false, error: "Invalid JSON path" });
            return;
          }
          void b
            .readWorkspaceFileForGenui(rawPath)
            .then((res) => {
              const parsed = JSON.parse(res.content);
              reply({ ok: true, path: res.path, data: parsed });
            })
            .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : "JSON read failed" }));
          return;
        }
        reply({ ok: false, error: `Unsupported RPC method: ${data.method}` });
        return;
      }
      if (data.__ramulusGenuiAction && typeof data.action === "string") {
        // Block side-effect bridge actions while still streaming so users cannot accidentally submit half-drawn cards.
        if (
          streamingRef.current &&
          (data.action === "submit" ||
            data.action === "fillComposer" ||
            data.action === "openUrl" ||
            data.action === "openFile" ||
            data.action === "openDiff" ||
            data.action === "openUri")
        ) {
          return;
        }
        const payload = data.payload && typeof data.payload === "object" ? data.payload : {};
        const playbackId = payload.playbackId;
        if (data.action === "openMedia" && Number.isSafeInteger(playbackId)) {
          const path = typeof payload.path === "string" ? payload.path.trim() : "";
          const reader = readers.get(`${expectedNonce}:${path}`);
          const bounds = payload.origin;
          b.handleBridgeAction(data.action, payload, {
            origin: () => {
              const frame = sourceFrameRef.current;
              if (
                !frame?.isConnected ||
                frame.contentWindow !== sourceWin ||
                !Array.isArray(bounds) ||
                bounds.length !== 4 ||
                !bounds.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
              )
                return null;
              const [x, y, w, h] = bounds;
              if (x + w > 1.01 || y + h > 1.01 || !w || !h) return null;
              const rect = frame.getBoundingClientRect();
              return new DOMRect(
                rect.left + x * rect.width,
                rect.top + y * rect.height,
                w * rect.width,
                h * rect.height,
              );
            },
            playback: reader?.source === sourceWin ? reader.playback : undefined,
            onPlaybackReturn: (state) => {
              if (!mountedRef.current || !sourceWin || sourceFrameRef.current?.contentWindow !== sourceWin) return;
              sourceWin.postMessage({ __ramulusGenuiPlayback: true, nonce: expectedNonce, playbackId, state }, "*");
            },
          });
        } else {
          b.handleBridgeAction(data.action, payload);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      lifetime.abort();
      for (const transfer of downloads.values()) transfer.cancel();
      for (const reader of readers.values()) {
        for (const pending of reader.pending.values()) pending.abort();
      }
      window.removeEventListener("message", onMessage);
    };
  }, [desktop, modalNonce, nonce, streamNonce]);

  const title = doc?.title ?? directive.title ?? t("genui.label");

  const handleCopyHtml = () => {
    if (!doc) return;
    if (onCopy) onCopy(doc.html);
    else void copyClientText(doc.html);
    api?.platform.haptics?.impact("light");
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  const handleDownloadHtml = () => {
    if (!doc) return;
    const standalone = buildStandaloneGenuiExportHtml(
      { ...doc, libs: effectiveLibs },
      latestSnapshotRef.current,
      libScripts,
      {
        mermaidSvgs: mermaidSvgsRef.current,
        resolvedImages: exportResolvedImageMap(),
        labels: kitLabels,
      },
    );
    void saveMediaFile({
      filename: `${sanitizeExportBaseName(doc.title)}.html`,
      mimeType: "text/html;charset=utf-8",
      text: standalone,
      platform: api?.platform,
      overlays: api?.overlays,
      t,
    }).then((res) => {
      if (res.saved) {
        api?.platform.haptics?.notify("success");
      }
    });
  };

  const streamKind = streamingMeta?.kind ?? doc?.kind ?? "custom";
  const streamBytes = streamingMeta?.bytes ?? streamingHtml?.length ?? doc?.sizeBytes ?? 0;
  const streamStatus = streaming
    ? stabilizedStream?.insideScript && !streamShellEverActivated
      ? t("genui.composingScript", { size: formatByteSize(streamBytes) })
      : streamBytes > 0
        ? t("genui.buildingDetail", {
            kind: t(`genui.kind.${streamKind}` as Parameters<typeof t>[0]),
            size: formatByteSize(streamBytes),
          })
        : t("genui.building")
    : doubleBufferHolding
      ? t("genui.finalizing")
      : t("genui.loading");
  const statusHeader = (
    <div className="genui-skel-head">
      <span className="genui-skel-dot" aria-hidden="true" />
      <span className="genui-skel-title">{title}</span>
      <span className={streaming && streamBytes > 0 ? "genui-skel-status" : "sr-only"}>{streamStatus}</span>
    </div>
  );

  // Pure loading / pre-content streaming skeleton (before first renderable DOM node arrives, or Host fetch / non-streamed lib load)
  const showPureSkeleton =
    (streaming && !streamShellEverActivated) ||
    (!streaming && loading) ||
    (!streaming && Boolean(doc) && !readyToRender && !streamShellPainted);

  if (showPureSkeleton) {
    return (
      <div
        ref={shellRef}
        className="genui-shell is-loading"
        style={{ minHeight: measuredHeight ?? undefined }}
        data-genui-streaming={streaming ? "true" : undefined}
        aria-busy="true"
      >
        {statusHeader}
      </div>
    );
  }

  // Calm error / offline-uncached recovery card
  if (!streaming && (error || !doc)) {
    return (
      <div className="genui-shell is-error" role="status">
        <div className="genui-err-row">
          <Icon name="info" cls="sm" />
          <div className="genui-err-copy">
            <div className="genui-err-title">{title}</div>
            <div className="genui-err-sub">{t("genui.unavailable")}</div>
          </div>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => {
              api?.platform.haptics?.impact("light");
              setRetrySeq((n) => n + 1);
            }}
          >
            <Icon name="reload" cls="xs" />
            <span>{t("genui.retry")}</span>
          </button>
        </div>
      </div>
    );
  }

  const isLiveStreamingChrome = streaming || doubleBufferHolding;
  const frameHeight = Math.min(measuredHeight ?? directive.height ?? doc?.heightHint ?? 240, GENUI_MAX_INLINE_HEIGHT);
  const showIncompleteBar =
    !streaming && !doubleBufferHolding && ((completeness && !completeness.complete) || auditIssue !== null);
  const incompleteDetail =
    completeness && !completeness.complete
      ? completeness.issues.map((i) => i.message).join("; ")
      : auditIssue === "empty_mount"
        ? "Interactive script did not mount visible content"
        : auditIssue === "empty_render"
          ? "Surface rendered with empty layout height"
          : "";

  const triggerAgentAssist = (promptText: string) => {
    api?.platform.haptics?.impact("light");
    if (onFillComposer) {
      onFillComposer(promptText);
      api?.overlays.toast(t("genui.filledComposer"), { kind: "ok" });
    } else if (onCopy) {
      onCopy(promptText);
      api?.overlays.toast(t("genui.copied"), { kind: "ok" });
    } else {
      void copyClientText(promptText);
      api?.overlays.toast(t("genui.copied"), { kind: "ok" });
    }
  };

  return (
    <div
      ref={observeCard}
      className={`genui-shell${isLiveStreamingChrome ? " is-streaming-live" : ""}${view === "source" ? " is-source" : ""}${hovered ? " is-hovered" : ""}`}
      data-genui-id={doc?.id ?? directive.id}
      data-genui-kind={doc?.kind ?? streamKind}
      data-genui-streaming={streaming ? "true" : undefined}
      aria-busy={isLiveStreamingChrome ? "true" : undefined}
      onPointerEnter={(ev) => {
        if (ev.pointerType === "touch" || isLiveStreamingChrome) return;
        activateHover();
      }}
      onPointerLeave={(ev) => {
        if (ev.pointerType === "touch" || isLiveStreamingChrome) return;
        scheduleHoverClear();
      }}
    >
      {isLiveStreamingChrome ? statusHeader : null}

      {/* Floating Tier-4 frosted glass pill on desktop hover/focus; quiet always-reachable bar on coarse pointers */}
      {!isLiveStreamingChrome && doc ? (
        <div className="genui-chrome">
          <div className="genui-chrome-pill">
            {view === "source" || videoFrame !== (useStreamShellAsFinal ? streamNonce : nonce) ? (
              <button
                type="button"
                className="ibtn xs genui-act-btn"
                aria-label={t("genui.fullscreen")}
                data-tip={t("genui.fullscreen")}
                onClick={() => {
                  api?.platform.haptics?.impact("light");
                  setFullscreen(true);
                }}
              >
                <Icon name="fullscreen" cls="xs" />
              </button>
            ) : null}
            <button
              type="button"
              className={`ibtn xs genui-act-btn${view === "source" ? " is-on" : ""}`}
              aria-pressed={view === "source"}
              aria-label={t(view === "source" ? "genui.preview" : "genui.source")}
              data-tip={t(view === "source" ? "genui.preview" : "genui.source")}
              onClick={() => {
                api?.platform.haptics?.selection?.();
                transitionView(view === "preview" ? "source" : "preview");
              }}
            >
              <Icon name="code" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn xs genui-act-btn copy-btn"
              data-copied={copied ? "true" : undefined}
              aria-label={t("genui.copyHtml")}
              data-tip={t("genui.copyHtml")}
              onClick={handleCopyHtml}
            >
              <span className="copy-ic is-copy" aria-hidden="true">
                <Icon name="copy" cls="xs" />
              </span>
              <span className="copy-ic is-check" aria-hidden="true">
                <Icon name="check" cls="xs" />
              </span>
            </button>
            <button
              type="button"
              className="ibtn xs genui-act-btn"
              aria-label={t("genui.download")}
              data-tip={t("genui.download")}
              onClick={handleDownloadHtml}
            >
              <Icon name="download" cls="xs" />
            </button>
          </div>
        </div>
      ) : null}

      <div
        ref={viewStageRef}
        className={`genui-view-stage${viewStageTransitioning ? " is-transitioning" : ""}`}
        style={viewStageHeight !== null ? { height: `${viewStageHeight}px` } : undefined}
      >
        <div
          className={`genui-view-surface genui-preview-surface${view === "preview" ? " is-active" : " is-inactive"}`}
          data-genui-view-active={view === "preview" ? "true" : undefined}
          aria-hidden={view !== "preview"}
        >
          {(keepStreamShellMounted && (streamFrameSource.src || streamFrameSource.srcDoc)) ||
          (srcDoc && (frameSource.src || frameSource.srcDoc)) ? (
            <>
              <div className="genui-frame-wrap">
                {keepStreamShellMounted && (streamFrameSource.src || streamFrameSource.srcDoc) ? (
                  <iframe
                    key="stream-shell"
                    ref={streamIframeRef}
                    className={`genui-frame${isLiveStreamingChrome ? " is-streaming-frame" : ""}`}
                    title={title}
                    /* SECURITY INVARIANT: NEVER grant allow-same-origin, allow-top-navigation, or allow-popups */
                    sandbox="allow-scripts allow-forms"
                    allow={framePermissions}
                    referrerPolicy="no-referrer"
                    src={streamFrameSource.src}
                    srcDoc={streamFrameSource.srcDoc}
                    style={{ height: `${frameHeight}px` }}
                    onLoad={() => {
                      postRamulusThemeToFrame(streamIframeRef.current, streamNonce, latestSnapshotRef.current);
                      syncMotion();
                      flushStreamPatchNow();
                    }}
                  />
                ) : null}
                {srcDoc && (frameSource.src || frameSource.srcDoc) ? (
                  <iframe
                    key="canonical-frame"
                    ref={iframeRef}
                    className={`genui-frame${doubleBufferStaging ? " is-double-buffer-staging" : ""}`}
                    title={title}
                    /* SECURITY INVARIANT: NEVER grant allow-same-origin, allow-top-navigation, or allow-popups */
                    sandbox="allow-scripts allow-forms"
                    allow={framePermissions}
                    referrerPolicy="no-referrer"
                    src={frameSource.src}
                    srcDoc={frameSource.srcDoc}
                    style={{ height: `${frameHeight}px` }}
                    aria-hidden={doubleBufferStaging ? "true" : undefined}
                    onLoad={() => {
                      postRamulusThemeToFrame(iframeRef.current, nonce, latestSnapshotRef.current);
                      syncMotion();
                    }}
                  />
                ) : null}
              </div>
              {!isLiveStreamingChrome && runtimeError ? (
                <div className="genui-fix-bar" role="status">
                  <span className="genui-fix-msg" title={runtimeError}>
                    <Icon name="info" cls="xs" />
                    <span>{t("genui.runtimeError", { message: runtimeError })}</span>
                  </span>
                  <div className="genui-fix-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        api?.platform.haptics?.selection?.();
                        transitionView("source");
                      }}
                    >
                      <Icon name="code" cls="xs" />
                      <span>{t("genui.source")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => triggerAgentAssist(t("genui.fixPrompt", { title, error: runtimeError }))}
                    >
                      <Icon name="spark" cls="xs" />
                      <span>{t("genui.fixWithAgent")}</span>
                    </button>
                  </div>
                </div>
              ) : showIncompleteBar ? (
                <div className="genui-fix-bar is-warn" role="status" data-genui-incomplete="true">
                  <span className="genui-fix-msg" title={incompleteDetail}>
                    <Icon name="info" cls="xs" />
                    <span>
                      {completeness && !completeness.complete
                        ? t("genui.streamInterrupted")
                        : t("genui.incompleteAudit")}
                    </span>
                  </span>
                  <div className="genui-fix-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        api?.platform.haptics?.selection?.();
                        transitionView("source");
                      }}
                    >
                      <Icon name="code" cls="xs" />
                      <span>{t("genui.source")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() =>
                        triggerAgentAssist(
                          t("genui.completePrompt", {
                            title,
                            reason: incompleteDetail || t("genui.streamInterrupted"),
                          }),
                        )
                      }
                    >
                      <Icon name="spark" cls="xs" />
                      <span>{t("genui.completeWithAgent")}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          ) : srcDoc || keepStreamShellMounted ? (
            <div className="genui-frame-wrap is-pending" style={{ minHeight: frameHeight }} aria-busy="true">
              {isLiveStreamingChrome ? null : statusHeader}
            </div>
          ) : null}
        </div>
        {doc && viewEverSource ? (
          <div
            className={`genui-view-surface genui-source-surface${view === "source" ? " is-active" : " is-inactive"}`}
            data-genui-view-active={view === "source" ? "true" : undefined}
            aria-hidden={view !== "source"}
          >
            <div className="genui-source-wrap">
              <CodeBlock code={doc.html} lang="html" onCopy={onCopy} />
            </div>
          </div>
        ) : null}
      </div>

      {/* Full-viewport Ramulus Glass Studio Modal */}
      {fullscreen && doc && modalSrcDoc && typeof document !== "undefined"
        ? createPortal(
            <div className="genui-modal" role="dialog" aria-modal="true" aria-label={title}>
              <div className="genui-modal-veil" onClick={() => setFullscreen(false)} aria-hidden="true" />
              <div className="genui-modal-sheet">
                <div className="genui-modal-head">
                  <div className="genui-modal-title-group">
                    <span className="genui-modal-title">{title}</span>
                    {doc.summary ? <span className="genui-modal-sub">{doc.summary}</span> : null}
                  </div>
                  <div className="genui-modal-actions">
                    <button type="button" className="btn xs ghost" onClick={handleDownloadHtml}>
                      <Icon name="download" cls="xs" />
                      <span>{t("genui.download")}</span>
                    </button>
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("genui.exitFullscreen")}
                      data-tip={t("genui.exitFullscreen")}
                      onClick={() => setFullscreen(false)}
                    >
                      <Icon name="x" cls="sm" />
                    </button>
                  </div>
                </div>
                <div className="genui-modal-body">
                  {modalFrameSource.src || modalFrameSource.srcDoc ? (
                    <iframe
                      ref={modalIframeRef}
                      className="genui-modal-frame"
                      title={title}
                      sandbox="allow-scripts allow-forms"
                      allow={framePermissions}
                      referrerPolicy="no-referrer"
                      src={modalFrameSource.src}
                      srcDoc={modalFrameSource.srcDoc}
                      onLoad={() => {
                        postRamulusThemeToFrame(modalIframeRef.current, modalNonce, latestSnapshotRef.current);
                        syncMotion();
                      }}
                    />
                  ) : null}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
