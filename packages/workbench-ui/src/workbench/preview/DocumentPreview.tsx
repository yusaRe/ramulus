// Rich sanitized document surface shared by Markdown, DOCX and sanitized HTML previews:
// viewport-lazy Lezer code highlighting, Mermaid diagrams, KaTeX math, thumbnail-first workspace images
// with click-to-Lightbox gallery, zero-flicker Split updates, zero-reflow TOC tracking,
// zero-DOM-mutation in-document search (⌘F), collapsible frontmatter card,
// GitHub alerts with semantic icons, scrollable GFM tables, and interactive task checkboxes.

import { cacheScopeKey } from "@ramulus/client";
import {
  binaryFilePreview,
  hostFsLocation,
  hostFsRootPath,
  isSafeRamulusHref,
  parseCompanionFsWorkspaceId,
  parseHostFsWorkspaceId,
  parseSpecFsWorkspaceId,
} from "@ramulus/core";
import createDOMPurify from "dompurify";
import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { enhanceRenderedHtml, openEntityChipContextMenu } from "../../markdown.tsx";
import { useScopedRamulusEntityIndex } from "../../model/ramulus-entities.ts";
import { useResolvedTheme } from "../../model/use-resolved-theme.ts";
import { useShell } from "../../shell/context.ts";
import { resolveShortcutEvent } from "../../state/shortcuts.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import { openWorkspaceFileLink, toWorkspaceCandidates } from "../model/file-navigation.ts";
import {
  deliverSelectionToTarget,
  type FileSelectionPayload,
  findMarkdownSelectionLines,
  formatSelectionCopyRef,
  LARGE_SELECTION_INLINE_CHARS,
  MAX_STORED_SNIPPET_CHARS,
  resolveHandoffTargets,
  shortTargetLabel,
} from "../model/selection-handoff.ts";
import { type LightboxImageItem, useImageLightbox } from "../rich/ImageLightbox.tsx";
import { renderKatexSync, renderKatexToHtml } from "../rich/InlineMath.tsx";
import { renderMermaidSvgForGenui } from "../rich/InlineMermaid.tsx";
import { isUrlDecoded, markUrlDecoded } from "../rich/image-decode-cache.ts";
import {
  adjacentImagePrefetch,
  desiredWorkspaceThumbEdge,
  isLocalMediaHost,
  isSaveDataEnabled,
  shouldLoadFullWorkspaceImage,
} from "../rich/image-policy.ts";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaImage,
  isSvgMedia,
  resolveDownloadFilename,
  resolveLocalWorkspaceFilePath,
  saveMediaFile,
} from "../rich/media-actions.ts";
import { mediaUrlPool } from "../rich/media-pool.ts";
import { ensureSvgStandaloneMarkup, isSvgBlob, prepareImageBlobForImg } from "../rich/svg-utils.ts";
import { isSafeLocalFileHref, resolveFileTarget } from "../rich/workspace-href.ts";
import { PreviewHeaderControls, usePreviewHeaderMenu, usePreviewHeaderState } from "./header-slot.tsx";
import type { FrontmatterEntry, TocHeading } from "./markdown-doc.ts";
import { countDocumentWords } from "./markdown-doc.ts";
import { type PreviewSection, usePreviewPosition } from "./preview-position.ts";
import {
  buildSelectionTargetMenuItems,
  type SelectionAnchorRect,
  SelectionHandoffBar,
  selectionCopyItems,
} from "./SelectionHandoffBar.tsx";
import { highlightCodeToHtml, highlightCodeToHtmlSync } from "./source-highlight.ts";

const docMermaidHeightCache = new Map<string, number>();

const ALLOWED_CLASS_RE =
  /^(?:language-[a-z0-9_+#.-]+|md-alert|md-alert-title|tok-[a-z0-9-]+|doc-math-block|doc-math-inline)$/i;
const DOC_FIND_HIGHLIGHT_NAME = "ramulus-doc-find";
const DOC_FIND_ACTIVE_NAME = "ramulus-doc-find-active";

const ALERT_ICONS: Record<string, string> = {
  note: '<svg class="doc-alert-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 16v-4M12 8h.01"/></svg>',
  tip: '<svg class="doc-alert-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg>',
  important:
    '<svg class="doc-alert-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 16.8l-6.2 4.5 2.4-7.4L2 9.4h7.6z"/></svg>',
  warning:
    '<svg class="doc-alert-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/></svg>',
  caution:
    '<svg class="doc-alert-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><path d="M12 8v4M12 16h.01"/></svg>',
};

const ALERT_LABEL_KEYS: Record<string, string> = {
  note: "preview.alertNote",
  tip: "preview.alertTip",
  important: "preview.alertImportant",
  warning: "preview.alertWarning",
  caution: "preview.alertCaution",
};

/** Each instance keeps the resource policy local to file previews. */
const purifier = createDOMPurify();
const preservedPreviewLinks = new WeakMap<Element, string>();
purifier.addHook("uponSanitizeAttribute", (element, attribute) => {
  if (attribute.attrName === "href") {
    if (element.nodeName.toUpperCase() !== "A") {
      attribute.keepAttr = false;
      return;
    }
    const raw = attribute.attrValue.trim();
    if (isSafeLocalFileHref(raw) || isSafeRamulusHref(raw)) {
      preservedPreviewLinks.set(element, raw);
    }
    return;
  }
  if (attribute.attrName === "class") {
    const kept = attribute.attrValue
      .split(/\s+/)
      .filter((token) => ALLOWED_CLASS_RE.test(token))
      .join(" ");
    if (kept) attribute.attrValue = kept;
    else attribute.keepAttr = false;
    return;
  }
  if (attribute.attrName === "src") {
    if (/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/=]+$/i.test(attribute.attrValue)) {
      return;
    }
    // Preserve workspace-relative, workspace-absolute, `file://`, and cross-worktree image paths
    // in a separate marker so we can resolve and load them safely through HostClient.
    if (
      element.nodeName.toUpperCase() === "IMG" &&
      (!/^[a-z][a-z0-9+.-]*:/i.test(attribute.attrValue) ||
        /^file:\/\//i.test(attribute.attrValue) ||
        /^[A-Za-z]:[\\/]/.test(attribute.attrValue))
    ) {
      element.setAttribute("data-preview-img", attribute.attrValue);
    }
    attribute.keepAttr = false;
  }
});
purifier.addHook("afterSanitizeAttributes", (element) => {
  const tag = element.nodeName.toUpperCase();
  if (tag === "INPUT") {
    if (element.getAttribute("type")?.toLowerCase() !== "checkbox") {
      element.remove();
    }
    return;
  }
  if (tag !== "A") return;
  const href = preservedPreviewLinks.get(element) ?? element.getAttribute("href");
  if (!href) return;
  if (isSafeRamulusHref(href)) {
    element.setAttribute("data-ramulus-href", href);
  } else {
    element.setAttribute("data-preview-link", href);
  }
  element.setAttribute("href", "#");
});

function sanitizeDocumentHtml(html: string): string {
  const clean = purifier.sanitize(html, {
    ALLOWED_TAGS: [
      "a",
      "abbr",
      "article",
      "b",
      "blockquote",
      "br",
      "caption",
      "code",
      "dd",
      "del",
      "details",
      "div",
      "dl",
      "dt",
      "em",
      "figcaption",
      "figure",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
      "i",
      "img",
      "input",
      "ins",
      "kbd",
      "li",
      "main",
      "mark",
      "ol",
      "p",
      "pre",
      "s",
      "section",
      "small",
      "span",
      "strong",
      "sub",
      "summary",
      "sup",
      "table",
      "tbody",
      "td",
      "tfoot",
      "th",
      "thead",
      "tr",
      "u",
      "ul",
    ],
    ALLOWED_ATTR: [
      "alt",
      "checked",
      "class",
      "colspan",
      "data-alert",
      "data-math-tex",
      "data-preview-img",
      "data-task-index",
      "dir",
      "href",
      "id",
      "open",
      "rowspan",
      "scope",
      "src",
      "start",
      "title",
      "type",
    ],
    ALLOW_DATA_ATTR: false,
  });
  return clean.replace(
    /<a\b([^>]*)>/gi,
    (_full, attrs: string) =>
      `<a${attrs.replace(/\s+href\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*'|\s*(?:javascript|vbscript|data):[^\s>]+)/gi, "")}>`,
  );
}

interface TextMatchRange {
  node: Text;
  start: number;
  end: number;
}

function collectTextMatches(root: HTMLElement, needle: string, limit = 500): TextMatchRange[] {
  if (!needle) return [];
  const out: TextMatchRange[] = [];
  const lowerNeedle = needle.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cur = walker.nextNode();
  while (cur && out.length < limit) {
    const textNode = cur as Text;
    const raw = textNode.nodeValue;
    if (raw && raw.length >= lowerNeedle.length) {
      const parentTag = textNode.parentElement?.tagName;
      if (parentTag !== "BUTTON" && !textNode.parentElement?.closest(".doc-code-bar")) {
        const lower = raw.toLowerCase();
        let idx = lower.indexOf(lowerNeedle);
        while (idx !== -1 && out.length < limit) {
          out.push({ node: textNode, start: idx, end: idx + lowerNeedle.length });
          idx = lower.indexOf(lowerNeedle, idx + lowerNeedle.length);
        }
      }
    }
    cur = walker.nextNode();
  }
  return out;
}

function applyCssHighlights(matches: TextMatchRange[], activeIdx: number) {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  if (!matches.length) {
    registry.delete(DOC_FIND_HIGHLIGHT_NAME);
    registry.delete(DOC_FIND_ACTIVE_NAME);
    return;
  }
  const allRanges: Range[] = [];
  let activeRange: Range | null = null;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (!m || !m.node.isConnected) continue;
    const range = document.createRange();
    try {
      range.setStart(m.node, m.start);
      range.setEnd(m.node, m.end);
      allRanges.push(range);
      if (i === activeIdx) activeRange = range;
    } catch {}
  }
  if (allRanges.length) registry.set(DOC_FIND_HIGHLIGHT_NAME, new HighlightCtor(...allRanges));
  else registry.delete(DOC_FIND_HIGHLIGHT_NAME);
  if (activeRange) registry.set(DOC_FIND_ACTIVE_NAME, new HighlightCtor(activeRange));
  else registry.delete(DOC_FIND_ACTIVE_NAME);
}

function clearCssHighlights() {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  if (!registry) return;
  registry.delete(DOC_FIND_HIGHLIGHT_NAME);
  registry.delete(DOC_FIND_ACTIVE_NAME);
}

export default function DocumentPreview({
  html,
  ws,
  path,
  paneId,
  rawSource,
  fullPath,
  sourceBranch,
  canSendSelection = true,
  frontmatter,
  headings: suppliedHeadings,
  words: suppliedWords,
  readingMinutes: suppliedMinutes,
  onToggleTask,
  scrollRatio,
  scrollSyncRef,
  pendingAnchor,
  onAnchorConsumed,
  compactToolbar = false,
}: {
  html: string;
  ws: string;
  path: string;
  paneId?: string | undefined;
  rawSource?: string | undefined;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection?: boolean | undefined;
  frontmatter?: FrontmatterEntry[] | undefined;
  headings?: TocHeading[] | undefined;
  words?: number | undefined;
  readingMinutes?: number | undefined;
  onToggleTask?: ((taskIndex: number) => void) | undefined;
  scrollRatio?: number | undefined;
  scrollSyncRef?: MutableRefObject<((ratio: number) => void) | null> | undefined;
  pendingAnchor?: { anchor: string; seq: number } | null | undefined;
  onAnchorConsumed?: ((seq: number) => void) | undefined;
  compactToolbar?: boolean | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const lightbox = useImageLightbox();
  const lightboxRef = useRef(lightbox);
  lightboxRef.current = lightbox;
  const resolvedTheme = useResolvedTheme();
  const themeKey = `${resolvedTheme.theme}:${resolvedTheme.appearance}`;
  const workspaces = useHostTree((s) => s.workspaces);
  const hostFs = parseHostFsWorkspaceId(ws);
  const companionId = parseCompanionFsWorkspaceId(ws);
  const specId = parseSpecFsWorkspaceId(ws);
  const companionOwner = useHostTree((s) =>
    companionId ? (s.allCompanions ?? s.companions ?? []).find((p) => p.companionId === companionId) : undefined,
  );
  const specOwner = useHostTree((s) => (specId ? (s.specs ?? []).find((sp) => sp.id === specId) : undefined));
  const wsPath = hostFs
    ? hostFsRootPath(hostFs.root)
    : companionId
      ? companionOwner?.workspacePath
      : specId
        ? specOwner?.rootPath
        : workspaces.find((w) => w.id === ws)?.path;
  const workspaceCandidates = useMemo(() => toWorkspaceCandidates(workspaces), [workspaces]);
  const workspaceCandidatesKey = useMemo(
    () => workspaceCandidates.map((w) => `${w.id}:${w.path}`).join("\0"),
    [workspaceCandidates],
  );
  const workspaceCandidatesRef = useRef(workspaceCandidates);
  workspaceCandidatesRef.current = workspaceCandidates;
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const overlaysRef = useRef(api.overlays);
  overlaysRef.current = api.overlays;
  const onToggleTaskRef = useRef(onToggleTask);
  onToggleTaskRef.current = onToggleTask;

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const docImagesRef = useRef<Array<{ el: HTMLImageElement; item: LightboxImageItem }>>([]);
  const headingNodesRef = useRef<Array<{ id: string; el: HTMLElement }>>([]);
  const activeHeadingRef = useRef<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [tocOpen, setTocOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [fmExpanded, setFmExpanded] = useState(false);
  const [activeHeading, setActiveHeading] = useState<string | null>(null);
  const [domHeadings, setDomHeadings] = useState<TocHeading[]>([]);
  const [fallbackStats, setFallbackStats] = useState<{ words: number; readingMinutes: number } | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  const matchesRef = useRef<TextMatchRange[]>([]);
  const [docSelection, setDocSelection] = useState<{
    payload: FileSelectionPayload;
    rect: SelectionAnchorRect | null;
  } | null>(null);
  const [quickAskSeq, setQuickAskSeq] = useState(0);
  const [annotateSeq, setAnnotateSeq] = useState(0);
  const fileName = useMemo(() => path.split("/").at(-1) ?? path, [path]);

  const syncDocumentSelection = useCallback(() => {
    if (!canSendSelection || !ws) {
      setDocSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const container = docRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setDocSelection((prev) => (prev === null ? prev : null));
      return;
    }
    if (!container.contains(sel.anchorNode) || !container.contains(sel.focusNode)) {
      setDocSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const text = sel.toString().replace(/\r\n?/g, "\n").trim();
    if (text.length < 2) {
      setDocSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const lines = rawSource ? findMarkdownSelectionLines(rawSource, text) : null;
    const charCount = text.length;
    const payload: FileSelectionPayload = {
      sourceWorkspaceId: ws,
      path,
      fullPath,
      name: fileName,
      ...(lines ? { fromLine: lines.fromLine, toLine: lines.toLine } : {}),
      text: text.slice(0, MAX_STORED_SNIPPET_CHARS),
      charCount,
      lang: "md",
      referenceOnly: charCount > LARGE_SELECTION_INLINE_CHARS,
      sourceBranch: sourceBranch ?? null,
      origin: "markdown",
    };
    const nextRect: SelectionAnchorRect | null =
      rect.width > 0 || rect.height > 0
        ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
        : null;
    setDocSelection({ payload, rect: nextRect });
  }, [canSendSelection, fileName, fullPath, path, rawSource, sourceBranch, ws]);

  useEffect(() => {
    if (!canSendSelection || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (rootRef.current?.querySelector(".sel-ask-card")) return;
        const container = docRef.current;
        const sel = window.getSelection();
        if (!container || !sel || sel.isCollapsed) {
          setDocSelection((prev) => (prev === null ? prev : null));
          return;
        }
        if (container.contains(sel.anchorNode) && container.contains(sel.focusNode)) {
          syncDocumentSelection();
        }
      }, 90);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      if (timer) clearTimeout(timer);
    };
  }, [canSendSelection, syncDocumentSelection]);

  useEffect(() => {
    if (!docSelection) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".sel-handoff-float, .sel-handoff-dock, .pop, .menu")) return;
      if (!docRef.current?.contains(target)) {
        setDocSelection(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [docSelection]);

  const entityIndex = useScopedRamulusEntityIndex(html);
  const safeHtml = useMemo(
    () => enhanceRenderedHtml(sanitizeDocumentHtml(html), false, null, undefined, entityIndex),
    [entityIndex, html],
  );
  const headings = suppliedHeadings ?? domHeadings;
  const stats = useMemo(
    () =>
      suppliedWords !== undefined && suppliedMinutes !== undefined
        ? { words: suppliedWords, readingMinutes: suppliedMinutes }
        : fallbackStats,
    [suppliedWords, suppliedMinutes, fallbackStats],
  );

  // Register zero-rerender imperative scroll sync handler for Split mode.
  useEffect(() => {
    if (!scrollSyncRef) return;
    scrollSyncRef.current = (ratio: number) => {
      const node = scrollRef.current;
      if (!node) return;
      const max = node.scrollHeight - node.clientHeight;
      if (max > 0) node.scrollTop = Math.round(max * ratio);
    };
    return () => {
      scrollSyncRef.current = null;
    };
  }, [scrollSyncRef]);

  // Backward-compatible prop-driven scroll sync if a caller passes scrollRatio directly.
  useEffect(() => {
    if (scrollRatio === undefined || !scrollRef.current) return;
    const node = scrollRef.current;
    const max = node.scrollHeight - node.clientHeight;
    if (max > 0) node.scrollTop = Math.round(max * scrollRatio);
  }, [scrollRatio]);

  // Lightweight checkbox interactivity sync (never tears down images/code blocks when editability flips).
  const hasTaskToggle = Boolean(onToggleTask);
  useEffect(() => {
    const container = docRef.current;
    if (!container || !safeHtml) return;
    for (const box of container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      if (hasTaskToggle && box.hasAttribute("data-task-index")) {
        box.disabled = false;
        box.classList.add("doc-task-interactive");
      } else {
        box.disabled = true;
        box.classList.remove("doc-task-interactive");
      }
    }
  }, [hasTaskToggle, safeHtml]);

  // Enhance rendered DOM synchronously before paint (useLayoutEffect avoids blank image flicker during Split edits):
  // - wrap GFM tables in scrollable rounded containers
  // - inject icons + localized titles into GitHub alerts
  // - wrap fenced code blocks and lazily Lezer-highlight or Mermaid-render near-viewport blocks (frame-budgeted!)
  // - lazily KaTeX-render block & inline math expressions
  // - lazily load workspace-relative images (thumbnail-first when available) via ResourceCache + ref-counted mediaUrlPool
  // - register click-to-Lightbox gallery entries for all document images
  // - cache heading elements for zero-reflow active TOC tracking
  // biome-ignore lint/correctness/useExhaustiveDependencies: safeHtml replaces dangerouslySetInnerHTML DOM; themeKey re-renders themed Mermaid diagrams
  useLayoutEffect(() => {
    const container = docRef.current;
    const scroller = scrollRef.current;
    if (!container) return;
    let cancelled = false;
    const translate = tRef.current;
    const scope = host.scopeForResource?.(ws);
    const hostSnap = host.getState().host;
    const scopeKey = scope
      ? cacheScopeKey(scope)
      : hostSnap?.id
        ? cacheScopeKey({ hostId: hostSnap.id, dataEpoch: hostSnap.dataEpoch ?? "", grantId: null })
        : "anon";
    const acquiredUrls = new Map<string, string>();
    const acquireLatest = (imgKey: string, blob: Blob): string => {
      const previous = acquiredUrls.get(imgKey);
      const url = mediaUrlPool.acquire(scopeKey, imgKey, blob);
      if (previous) mediaUrlPool.release(previous);
      acquiredUrls.set(imgKey, url);
      return url;
    };

    // 1. Collect & cache headings for TOC tracking without per-scroll DOM queries.
    const headingNodes: Array<{ id: string; el: HTMLElement }> = [];
    const found: TocHeading[] = [];
    const seen = new Map<string, number>();
    for (const el of container.querySelectorAll<HTMLElement>("h1, h2, h3, h4")) {
      const text = (el.textContent ?? "").trim();
      if (!text) continue;
      let id = el.getAttribute("id") ?? "";
      if (!id) {
        const base =
          text
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
            .replace(/\s+/g, "-") || "section";
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        id = n === 0 ? base : `${base}-${n}`;
        el.setAttribute("id", id);
      }
      headingNodes.push({ id, el });
      if (!suppliedHeadings) {
        found.push({ id, level: Number(el.tagName[1]) || 1, text });
      }
    }
    headingNodesRef.current = headingNodes;
    if (!suppliedHeadings) setDomHeadings(found);

    if (suppliedWords === undefined) {
      const plain = container.textContent ?? "";
      setFallbackStats(plain.trim() ? countDocumentWords(plain) : null);
    }

    // 2. Wrap GFM tables in clean horizontal-scroll rounded card containers.
    for (const table of container.querySelectorAll("table")) {
      if (table.parentElement?.classList.contains("doc-table-wrap")) continue;
      const wrap = document.createElement("div");
      wrap.className = "doc-table-wrap";
      table.parentNode?.insertBefore(wrap, table);
      wrap.append(table);
    }

    // 3. Upgrade GitHub alert titles with semantic icons and localized labels.
    for (const alertEl of container.querySelectorAll<HTMLElement>(".md-alert[data-alert]")) {
      const kind = alertEl.getAttribute("data-alert") ?? "note";
      const titleEl = alertEl.querySelector<HTMLElement>(".md-alert-title");
      if (!titleEl || titleEl.dataset.enhanced === "true") continue;
      titleEl.dataset.enhanced = "true";
      const labelKey = ALERT_LABEL_KEYS[kind];
      const labelText = labelKey
        ? translate(labelKey as Parameters<typeof translate>[0])
        : (titleEl.textContent ?? kind);
      const iconMarkup = ALERT_ICONS[kind] ?? ALERT_ICONS.note ?? "";
      titleEl.innerHTML = iconMarkup;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = labelText;
      titleEl.appendChild(labelSpan);
    }

    // 4. Frame-budgeted lazy syntax highlighting queue (at most 2 blocks per animation frame).
    const pendingHighlightTasks = new Map<Element, () => void>();
    const highlightQueue: Array<() => void> = [];
    let highlightRaf: number | null = null;

    const drainHighlightQueue = () => {
      highlightRaf = null;
      if (cancelled) return;
      let budget = 2;
      while (budget > 0 && highlightQueue.length > 0) {
        const job = highlightQueue.shift();
        job?.();
        budget--;
      }
      if (highlightQueue.length > 0 && typeof requestAnimationFrame === "function") {
        highlightRaf = requestAnimationFrame(drainHighlightQueue);
      }
    };

    const enqueueHighlight = (job: () => void) => {
      highlightQueue.push(job);
      if (highlightRaf === null) {
        if (typeof requestAnimationFrame === "function") {
          highlightRaf = requestAnimationFrame(drainHighlightQueue);
        } else {
          drainHighlightQueue();
        }
      }
    };

    const codeBlocks = Array.from(container.querySelectorAll("pre > code"));
    for (const codeEl of codeBlocks) {
      const pre = codeEl.parentElement;
      if (!pre) continue;
      const rawCode = codeEl.textContent ?? "";
      const langClass = Array.from(codeEl.classList).find((cls) => cls.startsWith("language-"));
      const lang = langClass ? langClass.slice("language-".length) : "";
      let frame: HTMLElement;

      if (pre.parentElement?.classList.contains("doc-code-frame")) {
        frame = pre.parentElement;
      } else {
        const lineCount = rawCode ? rawCode.replace(/\n$/, "").split("\n").length : 0;
        frame = document.createElement("div");
        frame.className = "doc-code-frame";
        const bar = document.createElement("div");
        bar.className = "doc-code-bar";

        const metaLeft = document.createElement("div");
        metaLeft.className = "doc-code-meta";
        const langLabel = document.createElement("span");
        langLabel.className = "doc-code-lang";
        langLabel.textContent = lang || "code";
        metaLeft.append(langLabel);
        if (lineCount > 1) {
          const linesEl = document.createElement("span");
          linesEl.className = "doc-code-lines num";
          linesEl.textContent = translate("preview.codeLines", { n: lineCount });
          metaLeft.append(linesEl);
        }

        const actsRight = document.createElement("div");
        actsRight.className = "doc-code-acts";

        const wrapBtn = document.createElement("button");
        wrapBtn.type = "button";
        wrapBtn.className = "btn xs ghost doc-code-wrap";
        wrapBtn.setAttribute("aria-pressed", "false");
        wrapBtn.textContent = translate("preview.wrap");
        wrapBtn.addEventListener("click", () => {
          const next = frame.dataset.wrap !== "true";
          frame.dataset.wrap = next ? "true" : "false";
          wrapBtn.setAttribute("aria-pressed", String(next));
        });

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "btn xs ghost doc-code-copy";
        copyBtn.textContent = translate("common.copy");
        copyBtn.addEventListener("click", () => {
          void writeClipboardText(rawCode).then((ok) => {
            if (ok) {
              copyBtn.dataset.copied = "true";
              copyBtn.textContent = translate("preview.copied");
              setTimeout(() => {
                if (!cancelled) {
                  delete copyBtn.dataset.copied;
                  copyBtn.textContent = translate("common.copy");
                }
              }, 1400);
            } else {
              overlaysRef.current.toast(translate("common.copyFailed"), { kind: "err" });
            }
          });
        });

        actsRight.append(wrapBtn, copyBtn);
        bar.append(metaLeft, actsRight);
        pre.parentNode?.insertBefore(frame, pre);
        frame.append(bar, pre);
      }

      if (lang.toLowerCase() === "mermaid" && rawCode.trim()) {
        frame.dataset.mermaid = "true";
        let stage = frame.querySelector<HTMLButtonElement>(".doc-mermaid-stage");
        let toggleBtn = frame.querySelector<HTMLButtonElement>(".doc-mermaid-toggle");
        const wrapBtn = frame.querySelector<HTMLButtonElement>(".doc-code-wrap");

        const cachedH = docMermaidHeightCache.get(rawCode);
        const estH = cachedH ?? Math.min(380, Math.max(180, rawCode.split(/\r?\n/).length * 22));

        if (!stage || !toggleBtn) {
          stage?.remove();
          toggleBtn?.remove();

          stage = document.createElement("button");
          stage.type = "button";
          stage.className = "doc-mermaid-stage";
          stage.setAttribute("aria-label", translate("genui.mermaidZoom"));
          stage.dataset.state = "loading";
          stage.style.minHeight = `${estH}px`;

          toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "btn xs ghost doc-mermaid-toggle";
          toggleBtn.textContent = translate("file.source");

          const syncMermaidMode = (showSrc: boolean) => {
            frame.dataset.mermaidSource = showSrc ? "true" : "false";
            if (stage) stage.style.display = showSrc ? "none" : "";
            pre.style.display = showSrc ? "" : "none";
            if (wrapBtn) wrapBtn.hidden = !showSrc;
            if (toggleBtn) toggleBtn.textContent = translate(showSrc ? "file.preview" : "file.source");
          };

          toggleBtn.addEventListener("click", () => {
            syncMermaidMode(frame.dataset.mermaidSource !== "true");
          });
          stage.addEventListener("click", () => {
            const markup = stage?.dataset.svgMarkup ?? "";
            if (!markup || !lightboxRef.current) return;
            const standalone = ensureSvgStandaloneMarkup(markup);
            const blob = new Blob([standalone || markup], { type: "image/svg+xml;charset=utf-8" });
            lightboxRef.current.open(
              [{ id: `doc-mmd:${rawCode.length}:${rawCode.slice(0, 32)}`, name: "diagram.svg", blob }],
              0,
            );
          });
          const acts = frame.querySelector(".doc-code-acts");
          const copyBtnEl = acts?.querySelector(".doc-code-copy") ?? null;
          if (acts) acts.insertBefore(toggleBtn, copyBtnEl);
          frame.insertBefore(stage, pre);
          syncMermaidMode(false);
        }

        const activeStage = stage;
        const activeToggle = toggleBtn;
        pendingHighlightTasks.set(frame, () => {
          void renderMermaidSvgForGenui(rawCode)
            .then((cleanSvg) => {
              if (cancelled || !activeStage.isConnected) return;
              activeStage.dataset.svgMarkup = cleanSvg;
              activeStage.innerHTML = cleanSvg;
              activeStage.style.minHeight = "";
              activeStage.dataset.state = "ready";
              activeToggle.style.display = "";
              const h = Math.round(activeStage.getBoundingClientRect().height);
              if (h > 40) {
                if (docMermaidHeightCache.size >= 80) {
                  const first = docMermaidHeightCache.keys().next().value;
                  if (first !== undefined) docMermaidHeightCache.delete(first);
                }
                docMermaidHeightCache.set(rawCode, h);
              }
            })
            .catch(() => {
              if (cancelled || !activeStage.isConnected) return;
              // Graceful fallback to highlighted source if diagram syntax is incomplete while editing.
              activeStage.style.display = "none";
              pre.style.display = "";
              if (wrapBtn) wrapBtn.hidden = false;
              activeToggle.style.display = "none";
            });
        });
      } else if (lang && (codeEl as HTMLElement).dataset.highlighted !== "true") {
        const syncHighlighted = highlightCodeToHtmlSync(rawCode, lang);
        if (syncHighlighted !== null) {
          codeEl.innerHTML = syncHighlighted;
          (codeEl as HTMLElement).dataset.highlighted = "true";
        } else {
          pendingHighlightTasks.set(frame, () => {
            void highlightCodeToHtml(rawCode, lang).then((highlighted) => {
              if (!cancelled && highlighted !== null && codeEl.isConnected) {
                codeEl.innerHTML = highlighted;
                (codeEl as HTMLElement).dataset.highlighted = "true";
              }
            });
          });
        }
      }
    }

    // 4b. Synchronous cached KaTeX + lazy rendering for block & inline math nodes.
    const pendingMathTasks = new Map<Element, () => void>();
    for (const mathEl of container.querySelectorAll<HTMLElement>("[data-math-tex]")) {
      const tex = mathEl.getAttribute("data-math-tex") ?? "";
      if (!tex || mathEl.dataset.mathRendered === "true") continue;
      const isBlock = mathEl.classList.contains("doc-math-block");
      const syncMath = renderKatexSync(tex, isBlock);
      if (syncMath !== null) {
        mathEl.innerHTML = syncMath;
        mathEl.dataset.mathRendered = "true";
      } else {
        pendingMathTasks.set(mathEl, () => {
          void renderKatexToHtml(tex, isBlock)
            .then((rendered) => {
              if (!cancelled && mathEl.isConnected) {
                mathEl.innerHTML = rendered;
                mathEl.dataset.mathRendered = "true";
              }
            })
            .catch(() => {});
        });
      }
    }

    // 5. Lazy workspace-relative image resolution via ResourceCache + ref-counted mediaUrlPool + click-to-Lightbox gallery.
    const pendingImageTasks = new Map<Element, () => void>();
    const urlByTarget = new Map<string, Promise<string | null>>();
    const controller = new AbortController();
    const galleryEntries: Array<{ el: HTMLImageElement; item: LightboxImageItem }> = [];
    const allImgs = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
    const thumbReader = host.client.readFileThumbnail;

    const applyDecodedSrc = (img: HTMLImageElement, url: string, instant: boolean) => {
      const alreadyReady = instant || isUrlDecoded(url);
      img.loading = url.startsWith("blob:") || url.startsWith("data:") ? "eager" : "lazy";
      if (alreadyReady) {
        img.dataset.imgInstant = "true";
      } else {
        delete img.dataset.imgInstant;
      }
      const markReady = () => {
        if (cancelled || !img.isConnected) return;
        markUrlDecoded(
          url,
          img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null,
        );
        img.dataset.imgState = "loaded";
        img.dataset.lightboxReady = "true";
      };
      const markError = () => {
        if (cancelled || !img.isConnected) return;
        img.dataset.imgState = "error";
        delete img.dataset.lightboxReady;
      };
      img.src = url;
      if (alreadyReady) {
        img.dataset.imgState = "loaded";
        img.dataset.lightboxReady = "true";
        return;
      }
      if (typeof img.decode === "function") {
        void img.decode().then(markReady, () => {
          if (cancelled || !img.isConnected) return;
          if (img.complete && img.naturalWidth > 0) markReady();
          else markError();
        });
      } else if (img.complete) {
        if (img.naturalWidth > 0) markReady();
        else markError();
      } else {
        img.addEventListener("load", markReady, { once: true, signal: controller.signal });
        img.addEventListener("error", markError, { once: true, signal: controller.signal });
      }
    };

    for (const img of allImgs) {
      img.decoding = "async";
      img.loading = "lazy";
      const rawSrc = img.getAttribute("data-preview-img");
      if (!rawSrc) {
        const inlineSrc = img.getAttribute("src");
        if (inlineSrc) {
          img.loading = inlineSrc.startsWith("data:") || inlineSrc.startsWith("blob:") ? "eager" : "lazy";
          img.dataset.imgState = "loaded";
          img.dataset.lightboxReady = "true";
          galleryEntries.push({
            el: img,
            item: {
              id: `doc-data:${galleryEntries.length}:${inlineSrc.slice(0, 32)}`,
              name: img.alt || "image",
              previewUrl: inlineSrc,
            },
          });
        } else {
          img.dataset.imgState = "missing";
        }
        continue;
      }

      const target = resolveFileTarget({
        href: rawSrc,
        activeWorkspaceId: ws,
        activeWorkspacePath: wsPath,
        baseFilePath: path,
        workspaces: workspaceCandidatesRef.current,
      });
      const resolvedImg =
        target.kind === "workspace"
          ? { workspaceId: target.workspaceId, path: target.path }
          : target.kind === "external-local"
            ? hostFsLocation(target.absPath, ws)
            : null;
      if (!resolvedImg || binaryFilePreview(resolvedImg.path)?.kind !== "image") {
        img.dataset.imgState = "missing";
        continue;
      }
      const targetWs = resolvedImg.workspaceId;
      const rel = resolvedImg.path;
      const preferFull = shouldLoadFullWorkspaceImage({
        isLocalHost: isLocalMediaHost(host, targetWs),
        saveData: isSaveDataEnabled(),
      });
      const useThumb = !preferFull && Boolean(thumbReader);
      const docThumbMaxEdge = useThumb ? desiredWorkspaceThumbEdge("document") : 0;
      const thumbKey = useThumb ? `previewImgThumb:${targetWs}:${rel}` : `previewImg:${targetWs}:${rel}`;
      const fullKey = `previewImg:${targetWs}:${rel}`;
      const imgTags = ["files", `files:${targetWs}`];
      const imgName = img.alt || rel.split("/").pop() || rel;

      const readRawWorkspaceImg = (sig: AbortSignal, allowLarge: boolean): Promise<Blob> => {
        const previewOpts = allowLarge ? { allowLarge: true } : undefined;
        return host.resources
          ? host.resources.read(
              fullKey,
              (s) => {
                const prev = host.resources?.peek<Blob>(fullKey)?.data;
                return prev instanceof Blob
                  ? host.client.readFilePreview(targetWs, rel, s, prev, previewOpts)
                  : host.client.readFilePreview(targetWs, rel, s, undefined, previewOpts);
              },
              {
                tags: imgTags,
                staleTimeMs: 30_000,
                ...(allowLarge ? { force: true } : {}),
                signal: sig,
              },
            )
          : host.client.readFilePreview(targetWs, rel, sig, undefined, previewOpts);
      };
      const readFullWorkspaceImg = async (sig: AbortSignal, allowLarge: boolean) =>
        prepareImageBlobForImg(await readRawWorkspaceImg(sig, allowLarge));
      const realFileName = rel.split("/").pop() || imgName;
      const localPath = resolveLocalWorkspaceFilePath(host, targetWs, rel);
      const createTicket = host.client.createFileStreamTicket;
      const loadStreamUrl =
        typeof createTicket === "function"
          ? () =>
              createTicket(targetWs, rel, { download: true })
                .then((ticket) => ticket?.url ?? null)
                .catch(() => null)
          : undefined;

      const entryItem: LightboxImageItem = {
        id: `doc-ws:${targetWs}:${rel}`,
        name: imgName,
        fileName: realFileName,
        mime: binaryFilePreview(rel)?.mime ?? null,
        sourcePath: rel,
        ...(localPath ? { localPath } : {}),
        ...(localPath && api.platform.revealPath ? { onReveal: () => api.platform.revealPath?.(localPath) } : {}),
        previewUrl: mediaUrlPool.peek(scopeKey, fullKey) ?? mediaUrlPool.peek(scopeKey, thumbKey),
        loadFull: (sig) => readFullWorkspaceImg(sig, true),
        loadRawFull: (sig) => readRawWorkspaceImg(sig, true),
        ...(loadStreamUrl ? { loadStreamUrl } : {}),
        prefetch: adjacentImagePrefetch(api, targetWs, (sig) => readFullWorkspaceImg(sig, false)),
        onLocate: () =>
          openWorkspaceFileLink(api, {
            href: rawSrc,
            activeWorkspaceId: ws,
            activeWorkspacePath: wsPath,
            baseFilePath: path,
            paneId,
          }),
      };
      galleryEntries.push({ el: img, item: entryItem });

      const loadImg = () => {
        // First try warm pooled ObjectURL (prefer full-res when already cached; zero decode flicker on Split edits!).
        const retainedFull = mediaUrlPool.retain(scopeKey, fullKey);
        const retained = retainedFull ?? (useThumb ? mediaUrlPool.retain(scopeKey, thumbKey) : null);
        const retainedKey = retainedFull ? fullKey : thumbKey;
        if (retained) {
          const prev = acquiredUrls.get(retainedKey);
          if (prev) mediaUrlPool.release(prev);
          acquiredUrls.set(retainedKey, retained);
          entryItem.previewUrl = retained;
          applyDecodedSrc(img, retained, true);
          const warmRes = retainedFull
            ? host.resources?.peek<Blob>(fullKey)
            : ((useThumb ? host.resources?.peek<Blob>(thumbKey) : null) ?? host.resources?.peek<Blob>(fullKey));
          if (warmRes && !warmRes.stale) return;
        }
        const cachedFull = host.resources?.peek<Blob>(fullKey);
        const cachedThumb = useThumb ? host.resources?.peek<Blob>(thumbKey) : null;
        const cached = cachedFull && !cachedFull.stale ? cachedFull : (cachedThumb ?? cachedFull);
        if (cached && !isSvgBlob(cached.data)) {
          const warmKey = cached === cachedFull ? fullKey : thumbKey;
          const url = acquireLatest(warmKey, cached.data);
          entryItem.previewUrl = url;
          applyDecodedSrc(img, url, true);
          if (!cached.stale) return;
        }
        let load = urlByTarget.get(thumbKey);
        if (!load) {
          const fetchImg = (signal: AbortSignal) => {
            const prevFull = host.resources?.peek<Blob>(fullKey)?.data;
            const prevThumb = host.resources?.peek<Blob>(thumbKey)?.data;
            const readFull = () =>
              prevFull instanceof Blob
                ? host.client.readFilePreview(targetWs, rel, signal, prevFull)
                : host.client.readFilePreview(targetWs, rel, signal);
            return useThumb && thumbReader
              ? thumbReader(targetWs, rel, {
                  maxEdge: docThumbMaxEdge,
                  signal,
                  ...(prevThumb instanceof Blob ? { previous: prevThumb } : {}),
                }).catch(readFull)
              : readFull();
          };
          const readBlob = host.resources
            ? host.resources.read(thumbKey, fetchImg, {
                tags: imgTags,
                staleTimeMs: 30_000,
                signal: controller.signal,
              })
            : fetchImg(controller.signal);
          load = readBlob
            .then((blob) => prepareImageBlobForImg(blob))
            .then((blob) => {
              if (cancelled) return null;
              return acquireLatest(thumbKey, blob);
            })
            .catch(() => null);
          urlByTarget.set(thumbKey, load);
        }
        void load.then((url) => {
          if (!cancelled && url && img.isConnected) {
            entryItem.previewUrl = url;
            applyDecodedSrc(img, url, false);
          } else if (!cancelled && !url && img.isConnected && !img.src) {
            img.dataset.imgState = "error";
            delete img.dataset.lightboxReady;
          }
        });
      };

      // If already cached locally or warm in mediaUrlPool, apply synchronously before paint!
      const warmPoolUrl = mediaUrlPool.peek(scopeKey, thumbKey) ?? mediaUrlPool.peek(scopeKey, fullKey);
      const cached = host.resources?.peek<Blob>(thumbKey) ?? host.resources?.peek<Blob>(fullKey);
      if (warmPoolUrl || (cached && !isSvgBlob(cached.data))) {
        loadImg();
      } else {
        img.dataset.imgState = "loading";
        pendingImageTasks.set(img, loadImg);
      }
    }
    docImagesRef.current = galleryEntries;

    // Observe code blocks, math expressions & uncached images with a single viewport IntersectionObserver.
    let io: IntersectionObserver | null = null;
    if (
      typeof IntersectionObserver !== "undefined" &&
      scroller &&
      (pendingHighlightTasks.size > 0 || pendingMathTasks.size > 0 || pendingImageTasks.size > 0)
    ) {
      io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const hl = pendingHighlightTasks.get(entry.target);
            if (hl) {
              pendingHighlightTasks.delete(entry.target);
              io?.unobserve(entry.target);
              enqueueHighlight(hl);
            }
            const mathTask = pendingMathTasks.get(entry.target);
            if (mathTask) {
              pendingMathTasks.delete(entry.target);
              io?.unobserve(entry.target);
              enqueueHighlight(mathTask);
            }
            const imgTask = pendingImageTasks.get(entry.target);
            if (imgTask) {
              pendingImageTasks.delete(entry.target);
              io?.unobserve(entry.target);
              imgTask();
            }
          }
        },
        { root: scroller, rootMargin: "450px 0px" },
      );
      for (const el of pendingHighlightTasks.keys()) io.observe(el);
      for (const el of pendingMathTasks.keys()) io.observe(el);
      for (const el of pendingImageTasks.keys()) io.observe(el);
    } else {
      for (const hl of pendingHighlightTasks.values()) enqueueHighlight(hl);
      for (const mathTask of pendingMathTasks.values()) enqueueHighlight(mathTask);
      for (const imgTask of pendingImageTasks.values()) imgTask();
    }

    return () => {
      cancelled = true;
      io?.disconnect();
      controller.abort();
      if (highlightRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(highlightRaf);
      }
      for (const url of acquiredUrls.values()) {
        mediaUrlPool.release(url);
      }
    };
  }, [
    safeHtml,
    ws,
    wsPath,
    workspaceCandidatesKey,
    path,
    paneId,
    host,
    api,
    suppliedHeadings,
    suppliedWords,
    themeKey,
  ]);

  const section = useRef<PreviewSection | null>(null);
  const saved = usePreviewPosition(scrollRef, { section });
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const body = docRef.current;
    if (!scroller || !body) return;
    const restore = (anchor: Pick<PreviewSection, "index" | "offset">) => {
      const heading = headingNodesRef.current[anchor.index];
      if (!heading) return;
      const target = heading.el.offsetTop - anchor.offset;
      if (Math.abs(scroller.scrollTop - target) > 0.5) scroller.scrollTop = target;
      section.current = { ...anchor, scrollTop: scroller.scrollTop };
    };
    if (saved?.section) restore(saved.section);
    if (typeof ResizeObserver === "undefined") return;
    // A narrower column wraps the earlier paragraphs. Only move a settled
    // reader whose scroll position still belongs to the measured heading.
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry?.contentRect.width;
      if (!next || width === next) return;
      const previous = width;
      width = next;
      const anchor = section.current;
      if (previous && anchor && Math.abs(scroller.scrollTop - anchor.scrollTop) <= 0.5) restore(anchor);
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [saved]);

  // With the outline closed, only capture a section after scrolling stops.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !safeHtml) return;
    let rafId: number | null = null;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const useScrollEnd = !tocOpen && "onscrollend" in scroller;

    const update = () => {
      rafId = null;
      const nodes = headingNodesRef.current;
      if (nodes.length === 0) return;
      const scrollTop = scroller.scrollTop;
      const threshold = scrollTop + 64;
      // Headings are in document order. Find the last one above the
      // reading line without measuring every earlier section on each frame.
      let start = 0;
      let end = nodes.length;
      let headingTop = 0;
      while (start < end) {
        const mid = (start + end) >>> 1;
        const top = nodes[mid]?.el.offsetTop;
        if (top !== undefined && top <= threshold) {
          headingTop = top;
          start = mid + 1;
        } else end = mid;
      }
      section.current = start > 0 ? { index: start - 1, offset: headingTop - scrollTop, scrollTop } : null;
      if (!tocOpen) return;
      const current = nodes[Math.max(0, start - 1)]?.id ?? null;
      if (current !== activeHeadingRef.current) {
        activeHeadingRef.current = current;
        setActiveHeading(current);
      }
    };

    const onScroll = () => {
      if (!tocOpen && !useScrollEnd) {
        // Older WebViews may not deliver scrollend.
        clearTimeout(idle);
        idle = setTimeout(update, 120);
        return;
      }
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(update);
      } else {
        update();
      }
    };

    if (tocOpen) update();
    const event = useScrollEnd ? "scrollend" : "scroll";
    scroller.addEventListener(event, onScroll, { passive: true });
    return () => {
      clearTimeout(idle);
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      scroller.removeEventListener(event, onScroll);
    };
  }, [tocOpen, safeHtml]);

  const scrollToHeading = useCallback((id: string) => {
    const container = docRef.current;
    if (!container) return;
    let el = headingNodesRef.current.find((h) => h.id === id)?.el ?? null;
    if (!el) el = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (!el) {
      const targetLower = id.toLowerCase();
      for (const cand of container.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]")) {
        if ((cand.getAttribute("id") ?? "").toLowerCase() === targetLower) {
          el = cand;
          break;
        }
      }
    }
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.remove("doc-heading-flash");
    void el.offsetWidth;
    el.classList.add("doc-heading-flash");
    const resolvedId = el.getAttribute("id") ?? id;
    activeHeadingRef.current = resolvedId;
    setActiveHeading(resolvedId);
  }, []);

  // Scroll to deep-linked heading anchors (e.g. `DESIGN.md#visual-language-and-craft`).
  useEffect(() => {
    if (!pendingAnchor?.anchor || !safeHtml) return;
    const targetId = pendingAnchor.anchor;
    const raf = requestAnimationFrame(() => {
      scrollToHeading(targetId);
      onAnchorConsumed?.(pendingAnchor.seq);
    });
    return () => cancelAnimationFrame(raf);
  }, [pendingAnchor, safeHtml, onAnchorConsumed, scrollToHeading]);

  // Zero-DOM-mutation in-document search (CSS.highlights + scroll-to-match).
  useEffect(() => {
    const container = docRef.current;
    const needle = findOpen ? findQuery.trim() : "";
    if (!container || !needle || !safeHtml) {
      matchesRef.current = [];
      setFindTotal(0);
      setFindIndex(0);
      clearCssHighlights();
      return;
    }
    const timer = setTimeout(() => {
      const matches = collectTextMatches(container, needle);
      matchesRef.current = matches;
      setFindTotal(matches.length);
      setFindIndex(0);
      applyCssHighlights(matches, 0);
      matches[0]?.node.parentElement?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 120);
    return () => {
      clearTimeout(timer);
    };
  }, [findOpen, findQuery, safeHtml]);

  useEffect(() => () => clearCssHighlights(), []);

  const stepFind = (dir: -1 | 1) => {
    const matches = matchesRef.current;
    if (!matches.length) return;
    const next = (findIndex + dir + matches.length) % matches.length;
    setFindIndex(next);
    applyCssHighlights(matches, next);
    matches[next]?.node.parentElement?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const { inSplit } = usePreviewHeaderState();
  const showBar = !compactToolbar;
  const visibleFrontmatter =
    frontmatter && frontmatter.length > 6 && !fmExpanded ? frontmatter.slice(0, 6) : (frontmatter ?? []);

  const buildDocMenu = () => [
    {
      label: wide ? t("preview.widthFocused") : t("preview.widthWide"),
      checked: wide,
      run: () => setWide((v) => !v),
    },
  ];
  usePreviewHeaderMenu("doc", showBar ? buildDocMenu : null);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: handles ⌘F find and editor selection handoff shortcuts
    <div
      ref={rootRef}
      className="preview-body doc-viewer"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          e.stopPropagation();
          setFindOpen(true);
          requestAnimationFrame(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          });
          return;
        }
        if (docSelection?.payload) {
          const action = resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["editor"] });
          if (action === "file-send-selection") {
            e.preventDefault();
            e.stopPropagation();
            const resolved = resolveHandoffTargets(api, docSelection.payload.sourceWorkspaceId, paneId);
            if (resolved.defaultTarget) {
              deliverSelectionToTarget(api, docSelection.payload, resolved.defaultTarget, {
                paneId,
                adjacentTabKey: resolved.adjacentTabKey,
              });
            }
            return;
          }
          if (action === "file-quick-ask") {
            e.preventDefault();
            e.stopPropagation();
            setQuickAskSeq((n) => n + 1);
          }
        }
      }}
    >
      {showBar ? (
        <PreviewHeaderControls standaloneMenu={buildDocMenu}>
          {headings.length > 0 ? (
            <button
              type="button"
              className="ibtn sm"
              aria-pressed={tocOpen}
              data-tip={t("preview.outline")}
              aria-label={t("preview.outline")}
              onClick={() => setTocOpen((v) => !v)}
            >
              <Icon name="list" cls="sm" />
            </button>
          ) : null}
          {!inSplit ? (
            <button
              type="button"
              className="ibtn sm"
              aria-pressed={findOpen}
              data-tip={t("preview.find")}
              aria-label={t("preview.find")}
              onClick={() => {
                setFindOpen((v) => !v);
                requestAnimationFrame(() => searchInputRef.current?.focus());
              }}
            >
              <Icon name="search" cls="sm" />
            </button>
          ) : null}
        </PreviewHeaderControls>
      ) : null}

      {findOpen ? (
        <div className="preview-subbar">
          <label className="preview-search-box">
            <Icon name="search" cls="sm" />
            <input
              ref={searchInputRef}
              value={findQuery}
              placeholder={t("preview.docSearchPlaceholder")}
              aria-label={t("preview.find")}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepFind(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setFindOpen(false);
                  setFindQuery("");
                }
              }}
            />
          </label>
          <span className="preview-meta num">
            {findQuery.trim()
              ? findTotal > 0
                ? t("preview.docMatches", { current: findIndex + 1, total: findTotal })
                : t("right.noMatch")
              : ""}
          </span>
          <button
            type="button"
            className="ibtn sm"
            disabled={findTotal === 0}
            aria-label={t("preview.findPrevious")}
            onClick={() => stepFind(-1)}
          >
            <Icon name="chev" cls="sm preview-prev" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            disabled={findTotal === 0}
            aria-label={t("preview.findNext")}
            onClick={() => stepFind(1)}
          >
            <Icon name="chev" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.close")}
            onClick={() => {
              setFindOpen(false);
              setFindQuery("");
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      ) : null}

      <div className="doc-stage" data-toc={tocOpen && headings.length > 0 ? "open" : "closed"}>
        {tocOpen && headings.length > 0 ? (
          <nav className="doc-toc" aria-label={t("preview.outline")}>
            <div className="doc-toc-head">
              <span>{t("preview.outline")}</span>
              {stats && stats.words > 0 ? (
                <span className="preview-meta num">
                  {t("preview.wordStats", { words: stats.words, minutes: stats.readingMinutes })}
                </span>
              ) : (
                <span className="preview-meta num">{headings.length}</span>
              )}
            </div>
            <ul>
              {headings.map((h) => (
                <li key={h.id} data-level={h.level}>
                  <button
                    type="button"
                    aria-current={activeHeading === h.id ? "location" : undefined}
                    onClick={() => scrollToHeading(h.id)}
                  >
                    <span>{h.text}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}

        <div className="preview-scroll doc-scroll" ref={scrollRef}>
          <div className="fv-md prose preview-document" data-wide={wide ? "true" : undefined}>
            {frontmatter && frontmatter.length > 0 ? (
              <section className="doc-frontmatter-card" aria-label={t("preview.frontmatter")}>
                <div className="doc-fm-head">
                  <span className="doc-fm-title">{t("preview.frontmatter")}</span>
                  {frontmatter.length > 6 ? (
                    <button type="button" className="btn xs ghost" onClick={() => setFmExpanded((v) => !v)}>
                      {fmExpanded ? t("preview.hideExtraMeta") : t("preview.showAllMeta", { n: frontmatter.length })}
                    </button>
                  ) : null}
                </div>
                <dl className="doc-frontmatter">
                  {visibleFrontmatter.map((item) => (
                    <div key={item.key} className="doc-fm-item">
                      <dt>{item.key}</dt>
                      <dd>{item.value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: delegated clicks on sanitized links and task checkboxes */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: native anchors and checkboxes stay keyboard-activatable */}
            <div
              ref={docRef}
              className="doc-content-body"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: safeHtml is produced by sanitizeDocumentHtml
              dangerouslySetInnerHTML={{ __html: safeHtml }}
              onMouseUp={syncDocumentSelection}
              onContextMenu={(event) => {
                if (openEntityChipContextMenu(event, api, ws, t, path)) return;
                const targetEl = event.target instanceof Element ? event.target : null;
                const imgEl = targetEl?.closest<HTMLImageElement>('img[data-lightbox-ready="true"]');
                if (imgEl && !docSelection?.payload) {
                  const list = docImagesRef.current;
                  const idx = list.findIndex((entry) => entry.el === imgEl);
                  const entry = idx >= 0 ? list[idx] : null;
                  if (entry) {
                    event.preventDefault();
                    event.stopPropagation();
                    const item = entry.item;
                    const filename = resolveDownloadFilename({
                      fileName: item.fileName,
                      name: item.name,
                      sourcePath: item.sourcePath,
                      mime: item.mime,
                      url: item.previewUrl,
                      fallbackBase: "image",
                    });
                    const loadRaw = async (): Promise<Blob | null> => {
                      if (item.rawBlob) return item.rawBlob;
                      if (item.loadRawFull) return item.loadRawFull(new AbortController().signal);
                      if (item.blob) return item.blob;
                      if (item.loadFull) return item.loadFull(new AbortController().signal);
                      if (item.previewUrl) {
                        const res = await fetch(item.previewUrl);
                        if (res.ok) return res.blob();
                      }
                      return null;
                    };
                    const imgItems: MenuItem[] = [
                      {
                        label: t("media.lightbox.copy"),
                        icon: "copy",
                        run: () =>
                          void copyMediaImage({
                            mode: "image",
                            filename,
                            mimeType: item.mime,
                            localPath: item.localPath,
                            loadStreamUrl: item.loadStreamUrl,
                            loadBlob: loadRaw,
                            platform: api.platform,
                            overlays: api.overlays,
                            t,
                          }),
                      },
                    ];
                    if (canCopyFileNatively(api.platform)) {
                      imgItems.push({
                        label: t("media.copyOriginalImage"),
                        icon: "file",
                        run: () =>
                          void copyMediaImage({
                            mode: "file",
                            filename,
                            mimeType: item.mime,
                            localPath: item.localPath,
                            loadStreamUrl: item.loadStreamUrl,
                            loadBlob: loadRaw,
                            platform: api.platform,
                            overlays: api.overlays,
                            t,
                          }),
                      });
                    }
                    if (isSvgMedia(item.mime, filename)) {
                      imgItems.push({
                        label: t("media.copySvgSource"),
                        icon: "code",
                        run: () =>
                          void copyMediaImage({
                            mode: "svg-source",
                            filename,
                            mimeType: item.mime,
                            loadBlob: loadRaw,
                            platform: api.platform,
                            overlays: api.overlays,
                            t,
                          }),
                      });
                    }
                    imgItems.push({
                      label: t("media.lightbox.download"),
                      icon: "download",
                      run: () =>
                        void saveMediaFile({
                          filename,
                          mimeType: item.mime,
                          mode: "downloads",
                          localPath: item.localPath,
                          loadStreamUrl: item.loadStreamUrl,
                          loadBlob: loadRaw,
                          platform: api.platform,
                          overlays: api.overlays,
                          t,
                        }),
                    });
                    if (canSaveAsNatively(api.platform)) {
                      imgItems.push({
                        label: t("media.saveAs"),
                        icon: "download",
                        run: () =>
                          void saveMediaFile({
                            filename,
                            mimeType: item.mime,
                            mode: "save-as",
                            localPath: item.localPath,
                            loadStreamUrl: item.loadStreamUrl,
                            loadBlob: loadRaw,
                            platform: api.platform,
                            overlays: api.overlays,
                            t,
                          }),
                      });
                    }
                    if (item.onReveal) {
                      const onReveal = item.onReveal;
                      imgItems.push({ label: t("ws.reveal"), icon: "folder", run: () => onReveal() });
                    }
                    if (item.onLocate) {
                      const onLocate = item.onLocate;
                      imgItems.push({ label: t("media.lightbox.locate"), icon: "file", run: () => onLocate() });
                    }
                    if (lightboxRef.current) {
                      imgItems.push(
                        { sep: true },
                        {
                          label: t("preview.openLightbox"),
                          icon: "fullscreen",
                          run: () =>
                            lightboxRef.current?.open(
                              list.map((e) => e.item),
                              idx,
                            ),
                        },
                      );
                    }
                    api.overlays.menu(event.currentTarget, imgItems, { point: { x: event.clientX, y: event.clientY } });
                    return;
                  }
                }
                if (!docSelection?.payload) return;
                const resolved = resolveHandoffTargets(api, docSelection.payload.sourceWorkspaceId, paneId);
                if (!resolved.defaultTarget) return;
                event.preventDefault();
                const payload = docSelection.payload;
                const copyRef = formatSelectionCopyRef(payload);
                const targetItems = buildSelectionTargetMenuItems({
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
                  onOpenAnnotate: () => setAnnotateSeq((n) => n + 1),
                  onOpenQuickAsk: () => setQuickAskSeq((n) => n + 1),
                  includeAuxiliary: true,
                });
                const defTarget = resolved.defaultTarget;
                const items: MenuItem[] = [
                  {
                    label: t("common.copy"),
                    icon: "copy",
                    run: () => {
                      void writeClipboardText(payload.text).then((ok) => {
                        if (ok) api.overlays.toast(t("preview.copied"), { kind: "ok", ms: 1600 });
                      });
                    },
                  },
                  ...selectionCopyItems(api, payload),
                  { sep: true },
                  {
                    label: t("sel.addTo", { target: shortTargetLabel(defTarget, t) }),
                    sub: copyRef,
                    icon: "agent",
                    run: () => {
                      deliverSelectionToTarget(api, payload, defTarget, {
                        paneId,
                        adjacentTabKey: resolved.adjacentTabKey,
                      });
                    },
                  },
                  {
                    label: t("sel.annotate"),
                    icon: "annotate",
                    run: () => setAnnotateSeq((n) => n + 1),
                  },
                  ...foldSubmenu(t("sel.pickTarget"), "target", targetItems),
                ];
                api.overlays.menu(event.currentTarget, items, { point: { x: event.clientX, y: event.clientY } });
              }}
              onClick={(event) => {
                const target = event.target as Element;
                const checkbox = target.closest<HTMLInputElement>('input[type="checkbox"][data-task-index]');
                if (checkbox && onToggleTaskRef.current) {
                  const idx = Number(checkbox.getAttribute("data-task-index"));
                  if (Number.isInteger(idx)) onToggleTaskRef.current(idx);
                  return;
                }
                const imgEl = target.closest<HTMLImageElement>('img[data-lightbox-ready="true"]');
                if (imgEl && !imgEl.closest("a") && lightboxRef.current) {
                  const list = docImagesRef.current;
                  const idx = list.findIndex((entry) => entry.el === imgEl);
                  if (idx >= 0) {
                    event.preventDefault();
                    lightboxRef.current.open(
                      list.map((entry) => entry.item),
                      idx,
                    );
                    return;
                  }
                }
                const anchor = target.closest("a[data-ramulus-href], a[data-preview-link], a[href]");
                if (!anchor) return;
                event.preventDefault();
                const href =
                  anchor.getAttribute("data-ramulus-href") ??
                  anchor.getAttribute("data-preview-link") ??
                  anchor.getAttribute("href") ??
                  "";
                if (!href) return;
                if (href.startsWith("#")) {
                  try {
                    const id = decodeURIComponent(href.slice(1));
                    scrollToHeading(id);
                  } catch {}
                  return;
                }
                openWorkspaceFileLink(api, {
                  href,
                  activeWorkspaceId: ws,
                  activeWorkspacePath: wsPath,
                  baseFilePath: path,
                  paneId,
                });
              }}
            />
          </div>
        </div>
      </div>

      {canSendSelection ? (
        <SelectionHandoffBar
          selection={docSelection?.payload ?? null}
          anchorRect={docSelection?.rect ?? null}
          containerRef={rootRef}
          paneId={paneId}
          quickAskSeq={quickAskSeq}
          annotateSeq={annotateSeq}
          onDelivered={() => {
            setDocSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
          onDismiss={() => {
            setDocSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}
