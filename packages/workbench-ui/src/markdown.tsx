// Incremental Markdown renderer:
// - Prefix-stable block lexing + LRU block cache + streaming unclosed-syntax stabilizer.
// - Unified MarkdownBlock (zero unmount on streaming -> static transition, preserves selection).
// - Rich inline surfaces: Lezer CodeBlock, scrollable RichTable, GitHub Alerts, lazy Mermaid,
//   lazy KaTeX math (with currency/env-var guard), zero-script sandboxed HTML/SVG card,
//   zero-CLS InlineImage (all 4 sources) and workspace clickable file:line links.

import {
  extractProtocolEnvelopes,
  formatRamulusUri,
  type GenuiDirective,
  type GenuiSurfaceDocument,
  hostFsLocation,
  inferGenuiTitleFromHtml,
  isGenuiFenceLang,
  isGenuiHtmlWithinLimit,
  isIncompleteRamulusDirectiveLine,
  isSafeRamulusHref,
  MAX_GENUI_PER_MESSAGE,
  parseGenuiDirectiveLine,
  parseGenuiFenceHeader,
  parseRamulusUri,
  unscopeIdentifier,
} from "@ramulus/core";
import DOMPurify from "dompurify";
import type { Token, TokenizerExtension, Tokens, TokensList } from "marked";
import {
  type ClipboardEvent,
  lazy,
  type MouseEvent,
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { type T, useOptionalT } from "./i18n.tsx";
import { createInlineMathExtension, createRamulusMarked, matchInlineMathAtStart } from "./markdown-extensions.ts";
import { type MarkdownMedia, placeMarkdownMedia } from "./markdown-media.ts";
import { copyIdItem, copyUriItem, fileCopyItems, pathCopyItem } from "./model/entity-copy.ts";
import { fileReferenceUri, referenceRoot, resolveReferenceWorkspace } from "./model/file-reference.ts";
import { fileRevealItems } from "./model/file-reveal.ts";
import {
  buildEntityChipHtml,
  computeScopedEntitySignature,
  EMPTY_ENTITY_INDEX,
  extractRamulusEntityCandidates,
  proseTokenMatches,
  type RamulusEntityIndex,
  resolveInlineRamulusIdentifier,
  resolveRamulusUriTarget,
  trimEntityPunctuation,
  useScopedRamulusEntityIndex,
} from "./model/ramulus-entities.ts";
import { openRamulusUri } from "./model/ramulus-navigation.ts";
import { WorkspaceFileLookupContext } from "./model/workspace-files.ts";
import { workbenchPerfEnd, workbenchPerfStart } from "./perf-instrumentation.ts";
import type { ShellApi } from "./shell/api.ts";
import { ShellContext } from "./shell/context.ts";
import { hoverCard } from "./ui/HoverCard.tsx";
import { FileChipHoverPeek } from "./workbench/FileChipPeek.tsx";
import { renderInlineTokenSvgHtml } from "./workbench/inline-token-icons.tsx";
import { CodeBlock } from "./workbench/rich/CodeBlock.tsx";
import { useImageLightbox } from "./workbench/rich/ImageLightbox.tsx";
import { ImageGallery, InlineImage, type InlineImageSource } from "./workbench/rich/InlineImage.tsx";
import { ProtocolEnvelopeBlock } from "./workbench/rich/ProtocolEnvelopeBlock.tsx";

const LazyInlineGenui = lazy(() =>
  import("./workbench/rich/InlineGenui.tsx").then((m) => ({ default: m.InlineGenui })),
);
const LazyInlineHtmlCard = lazy(() =>
  import("./workbench/rich/InlineHtmlCard.tsx").then((m) => ({ default: m.InlineHtmlCard })),
);

import { InlineMath, isKatexLoaded, renderKatexSync, useKatexReady } from "./workbench/rich/InlineMath.tsx";
import { LruCache, textRenderCache } from "./workbench/rich/lru.ts";
import { MermaidDiagram } from "./workbench/rich/MermaidDiagram.tsx";
import { RichTable } from "./workbench/rich/RichTable.tsx";
import { isRenderableReactFence } from "./workbench/rich/react-fence-check.ts";
import { VisualizationReference, visualizationTokenizer } from "./workbench/rich/VisualizationReference.tsx";
import {
  type FileLocationRange,
  isNonFileUriScheme,
  isSafeLocalFileHref,
  resolveFileTarget,
  resolveWorkspaceHref,
  type WorkspacePathCandidate,
} from "./workbench/rich/workspace-href.ts";
import { useSmoothStreamFrame } from "./workbench/use-smooth-stream.ts";

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const genuiTokenizer: TokenizerExtension = {
  name: "genuiDirective",
  level: "block",
  start(src) {
    const m = /(?:^|\n)[ \t]*::genui\{/.exec(src);
    if (!m || m.index === undefined) return undefined;
    return src[m.index] === "\n" ? m.index + 1 : m.index;
  },
  tokenizer(src, tokens) {
    if (tokens !== this.lexer.tokens) return;
    const newline = src.indexOf("\n");
    const line = newline < 0 ? src : src.slice(0, newline);
    const directive = parseGenuiDirectiveLine(line);
    if (!directive) return;
    const raw = newline < 0 ? src : src.slice(0, newline + 1);
    return { type: "genuiDirective", raw, directive };
  },
};

const INLINE_MATH_START = "\uE012";
const INLINE_MATH_END = "\uE013";
let nextInlineMathPassId = 1;
let activeInlineMathCollection: { passId: number; slots: string[] } | null = null;

const inlineMathExt = createInlineMathExtension((tex) => {
  if (!activeInlineMathCollection) return null;
  const idx = activeInlineMathCollection.slots.length;
  activeInlineMathCollection.slots.push(tex);
  return `${INLINE_MATH_START}${activeInlineMathCollection.passId}:${idx}${INLINE_MATH_END}`;
});

const marked = createRamulusMarked({ gfm: true, breaks: false, async: false }, inlineMathExt);
const genuiMarkdown = createRamulusMarked({ gfm: true, breaks: false, async: false }, inlineMathExt, {
  extensions: [genuiTokenizer],
});
const conversationMarkdown = createRamulusMarked({ gfm: true, breaks: false, async: false }, inlineMathExt, {
  extensions: [visualizationTokenizer, genuiTokenizer],
});
const blockHtmlCache = textRenderCache(500, 4 * 1024 * 1024);
const alertHtmlCache = new LruCache<string, { kind: string; title: string; bodyHtml: string }>(
  200,
  1024 * 1024,
  (key, value) => 2 * (key.length + value.kind.length + value.title.length + value.bodyHtml.length),
);
const cellHtmlCache = textRenderCache(500, 512 * 1024);

type MarkdownLinks = TokensList["links"];
const EMPTY_LINKS: MarkdownLinks = Object.create(null);

const MAX_LIVE_INK_SPANS = 48;
const INK_SETTLE_FALLBACK_MS = 320;
// Share the very beginning of a fade across adjacent deliveries. The text
// still updates on every reveal, including on high-refresh-rate displays.
const INK_JOIN_MS = 40;
const inkStartedAt = new WeakMap<Node, number>();
const ALERT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;
const ALERT_LABELS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

export interface MarkdownBlockToken {
  raw: string;
  token: Token;
}

/** Use renderMarkdown unless the caller supplies its own sanitizer. */
export function parseMarkdown(src: string): string {
  return marked.parse(src) as string;
}

export interface FileOpenTargetOptions extends FileLocationRange {
  workspaceId?: string | undefined;
}

const knownFilesIds = new WeakMap<ReadonlySet<string>, number>();
let nextKnownFilesId = 1;
function knownFilesTag(knownFiles?: ReadonlySet<string> | null): string {
  if (!knownFiles) return "a";
  let id = knownFilesIds.get(knownFiles);
  if (!id) {
    id = nextKnownFilesId++;
    knownFilesIds.set(knownFiles, id);
  }
  return `k${id}:${knownFiles.size}`;
}

const workspacesIds = new WeakMap<readonly WorkspacePathCandidate[], number>();
let nextWorkspacesId = 1;
function workspacesTag(workspaces?: readonly WorkspacePathCandidate[] | null): string {
  if (!workspaces?.length) return "w0";
  let id = workspacesIds.get(workspaces);
  if (!id) {
    id = nextWorkspacesId++;
    workspacesIds.set(workspaces, id);
  }
  return `w${id}:${workspaces.length}`;
}

export interface InlineFileContext {
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  /** Optional multi-Host resource scope hint (e.g. `peer~...`) when `workspaceId` is absent or unscoped. */
  hostScopeId?: string | undefined;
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

function fileContextTag(ctx?: InlineFileContext): string {
  if (!ctx) return "";
  return `${ctx.workspaceId ?? ""}|${ctx.workspacePath ?? ""}|${ctx.hostScopeId ?? ""}|${workspacesTag(ctx.workspaces)}`;
}

export function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function decodeBasicHtmlEntities(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => {
    switch (match) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return '"';
      default:
        return "'";
    }
  });
}

const preservedMarkdownFileHrefs = new WeakMap<Element, string>();
const preservedMarkdownRamulusHrefs = new WeakMap<Element, string>();
let markdownSanitizeDepth = 0;
let markdownPurifyHooksInstalled = false;

function fileTipLocation({ line, col, endLine, anchor }: FileLocationRange): string {
  if (!line) return anchor ? `#${anchor}` : "";
  return `L${line}${col ? `:${col}` : ""}${endLine && endLine !== line ? `–${endLine}` : ""}`;
}

function ensureMarkdownPurifyHooks(): void {
  if (markdownPurifyHooksInstalled) return;
  markdownPurifyHooksInstalled = true;
  DOMPurify.addHook("uponSanitizeAttribute", (node: Element, data: { attrName: string; attrValue: string }) => {
    if (markdownSanitizeDepth === 0) return;
    if (node.tagName === "A" && data.attrName === "href") {
      const raw = data.attrValue.trim();
      if (isSafeRamulusHref(raw)) {
        preservedMarkdownRamulusHrefs.set(node, raw);
      } else if (isSafeLocalFileHref(raw)) {
        preservedMarkdownFileHrefs.set(node, raw);
      }
    }
  });
  DOMPurify.addHook("afterSanitizeAttributes", (node: Element) => {
    if (markdownSanitizeDepth === 0) return;
    if (node.tagName === "IMG") {
      const src = (node.getAttribute("src") ?? "").trim();
      // Block automatic external/local-network requests or SVG data URIs from raw HTML <img>;
      // standalone Markdown images render safely via <InlineImage>. Replace stripped <img>
      // with its plain alt text (or remove if empty) so Chromium never renders broken-image icons.
      if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(src)) {
        const alt = (node.getAttribute("alt") ?? "").trim();
        if (alt && node.ownerDocument) {
          node.replaceWith(node.ownerDocument.createTextNode(alt));
        } else {
          node.remove();
        }
      }
      return;
    }
    if (node.tagName === "A") {
      const preservedRamulus = preservedMarkdownRamulusHrefs.get(node);
      if (preservedRamulus) {
        node.setAttribute("data-ramulus-href", preservedRamulus);
        node.setAttribute("href", "#");
        return;
      }
      const preserved = preservedMarkdownFileHrefs.get(node);
      if (preserved) {
        node.setAttribute("data-file-href", preserved);
        // Keep the anchor keyboard-focusable without triggering browser `file://` navigation.
        node.setAttribute("href", "#");
      }
      // Use only the surviving destination. Hover must never fetch a file or follow a URL.
      const href = preserved ?? node.getAttribute("href");
      if (!href || href.endsWith("/")) return;
      const target = resolveWorkspaceHref(href);
      if (target.kind === "none") return;
      const path = href.startsWith("/") && target.kind === "relative" ? `/${target.path}` : target.path;
      node.setAttribute("data-tip-file", path);
      const location = fileTipLocation(target);
      if (location) node.setAttribute("data-tip-location", location);
      const title = node.getAttribute("title");
      if (title) {
        node.setAttribute("data-tip", title);
        node.removeAttribute("title");
      }
    }
  });
}

const SANITIZE_MARKDOWN_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "input", "button", "iframe", "audio", "video", "source", "picture"],
  FORBID_ATTR: ["style"],
  ALLOW_DATA_ATTR: false,
};

const RAW_IMG_TAG_RE = /<img\b([^>]*)>/gi;
const RAW_A_TAG_RE = /<a\b([^>]*)>/gi;
const RAW_A_HREF_RE =
  /\s+href\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*'|\s*(?:javascript|vbscript|data):[^\s>]+)/gi;

export function sanitizeMarkdownHtml(html: string): string {
  ensureMarkdownPurifyHooks();
  markdownSanitizeDepth++;
  let clean: string;
  try {
    clean = DOMPurify.sanitize(html, SANITIZE_MARKDOWN_CONFIG);
  } finally {
    markdownSanitizeDepth--;
  }
  // Defense-in-depth: remove any remaining raw <img> without an allowed base64 raster data URI
  // (replacing with plain alt text if present) so bare <img alt="..."> never renders a broken-image icon.
  if (clean.includes("<img") || clean.includes("<IMG")) {
    clean = clean.replace(RAW_IMG_TAG_RE, (full, attrs: string) => {
      if (
        /\bsrc\s*=\s*(?:"data:image\/(?:png|jpeg|webp|gif);base64,|'data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(
          attrs,
        )
      ) {
        return full;
      }
      const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
      return alt ? escapeHtmlContent(decodeBasicHtmlEntities(alt)) : "";
    });
  }
  if (clean.includes("<a") || clean.includes("<A")) {
    clean = clean.replace(RAW_A_TAG_RE, (_full, attrs: string) => {
      let nextAttrs = attrs.replace(RAW_A_HREF_RE, "");
      if (!/\bdata-ramulus-href=/i.test(nextAttrs)) {
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(nextAttrs);
        const rawHref = decodeBasicHtmlEntities((hrefMatch?.[1] ?? hrefMatch?.[2] ?? "").trim());
        if (rawHref && isSafeRamulusHref(rawHref)) {
          nextAttrs = nextAttrs.replace(
            /\bhref\s*=\s*(?:"[^"]*"|'[^']*')/i,
            `href="#" data-ramulus-href="${escapeHtmlAttr(rawHref)}"`,
          );
        }
      }
      return `<a${nextAttrs}>`;
    });
  }
  return clean;
}

export function sanitizeInlineMarkdownHtml(html: string): string {
  if (!html) return "";
  // Wrap bare inline fragments before DOMPurify so leading text nodes before inline elements are never dropped.
  const clean = sanitizeMarkdownHtml(`<span>${html}</span>`);
  return clean.startsWith("<span>") && clean.endsWith("</span>") ? clean.slice(6, -7) : clean;
}

export function renderMarkdown(src: string): string {
  return sanitizeMarkdownHtml(parseMarkdown(src));
}

function escapeHtmlContent(value: string): string {
  return value.replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

function withInlineMathHydration(
  renderMath: boolean,
  renderRawHtml: () => string,
  transformHtml: (rawHtml: string) => string,
): { html: string; pendingMath: boolean } {
  if (!renderMath) {
    return { html: transformHtml(renderRawHtml()), pendingMath: false };
  }
  const passId = nextInlineMathPassId++;
  const slots: string[] = [];
  const prev = activeInlineMathCollection;
  activeInlineMathCollection = { passId, slots };
  let rawHtml: string;
  try {
    rawHtml = renderRawHtml();
  } finally {
    activeInlineMathCollection = prev;
  }
  const transformed = transformHtml(rawHtml);
  if (slots.length === 0) return { html: transformed, pendingMath: false };

  let pendingMath = false;
  const re = new RegExp(`\\uE012${passId}:(\\d+)\\uE013`, "g");
  const hydrated = transformed.replace(re, (full, idxStr: string) => {
    const tex = slots[Number(idxStr)];
    if (tex === undefined) return full;
    const katexHtml = renderKatexSync(tex, false);
    if (katexHtml !== null) {
      return `<span class="math-inline" title="${escapeHtmlAttr(tex)}">${katexHtml}</span>`;
    }
    pendingMath = true;
    return `<code class="math-fallback">$${escapeHtmlContent(tex)}$</code>`;
  });
  return { html: hydrated, pendingMath };
}

function tokenHasInlineMath(token: Token): boolean {
  if (!token.raw || (!token.raw.includes("$") && !token.raw.includes("\\("))) return false;
  let found = false;
  void marked.walkTokens([token], (child) => {
    if (child.type === "mathInline") found = true;
  });
  return found;
}

const SINGLE_STAR_BEFORE_RE = /[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef（([【「『]/;

/**
 * Finds the start index of the active inline-formatting block at the tail of `out`:
 * - For GFM table rows (`| ...`), restricts stabilization to the active trailing cell after the last `|`
 *   so an unclosed `**` never leaks across cell boundaries.
 * - For paragraphs, list items, and blockquotes, walks back across single-newline soft wraps while
 *   stopping at blank lines, fenced blocks, headings, HRs, list starts, or preceding table rows.
 */
function findActiveInlineStart(out: string): number {
  const lastNl = out.lastIndexOf("\n");
  const lastLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;
  if (/^[ \t]{0,3}\|/.test(lastLine)) {
    const lineStart = lastNl + 1;
    let lastPipe = -1;
    for (let i = out.length - 1; i >= lineStart; i--) {
      if (out[i] === "|" && (i === lineStart || out[i - 1] !== "\\")) {
        lastPipe = i;
        break;
      }
    }
    return lastPipe >= 0 ? lastPipe + 1 : lineStart;
  }

  let blockStart = lastNl >= 0 ? lastNl + 1 : 0;
  let cursor = lastNl;
  while (cursor > 0) {
    const prevNl = out.lastIndexOf("\n", cursor - 1);
    const line = out.slice(prevNl + 1, cursor);
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (!trimmed) break;
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) break;
    if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) break;
    if (/^(?:[-*_][ \t]*){3,}$/.test(trimmed)) break;
    if (/^\|/.test(trimmed)) break;
    blockStart = prevNl + 1;
    if (/^(?:[*+-]|\d+[.)])[ \t]+/.test(trimmed)) break;
    cursor = prevNl;
  }
  return blockStart;
}

function stabilizeInlineSegment(segment: string): string {
  if (!segment) return segment;

  // 1. Pair multi-backtick inline code spans per CommonMark (respecting `\` escapes outside code).
  let seg = segment;
  const protectedRanges: Array<[number, number]> = [];
  {
    let i = 0;
    while (i < seg.length) {
      if (seg[i] === "\\") {
        i += 2;
        continue;
      }
      if (seg[i] !== "`") {
        i++;
        continue;
      }
      let ticks = 0;
      while (i + ticks < seg.length && seg[i + ticks] === "`") ticks++;
      const closer = "`".repeat(ticks);
      let scan = i + ticks;
      let closeIdx = -1;
      while (scan < seg.length) {
        const hit = seg.indexOf(closer, scan);
        if (hit < 0) break;
        const beforeTick = hit > 0 && seg[hit - 1] === "`";
        const afterTick = seg[hit + ticks] === "`";
        if (!beforeTick && !afterTick) {
          closeIdx = hit;
          break;
        }
        scan = hit + 1;
      }
      if (closeIdx >= 0) {
        protectedRanges.push([i, closeIdx + ticks]);
        i = closeIdx + ticks;
      } else {
        // Unclosed inline code span: avoid emitting empty `` (literal backticks in CommonMark).
        const afterOpen = seg.slice(i + ticks);
        if (!afterOpen) {
          seg = seg.slice(0, i);
        } else {
          let trailingTicks = 0;
          while (trailingTicks < afterOpen.length && afterOpen[afterOpen.length - 1 - trailingTicks] === "`") {
            trailingTicks++;
          }
          if (trailingTicks > 0 && trailingTicks < ticks) {
            seg = `${seg}${"`".repeat(ticks - trailingTicks)}`;
          } else {
            seg = `${seg}${closer}`;
          }
          protectedRanges.push([i, seg.length]);
        }
        break;
      }
    }
  }

  const findProtectedRange = (idx: number): [number, number] | undefined =>
    protectedRanges.find(([s, e]) => idx >= s && idx < e);

  // Also protect completed inline `$...$` / `\(...\)` math spans so `*` inside math never trips emphasis balancing.
  if (seg.includes("$") || seg.includes("\\(")) {
    for (let i = 0; i < seg.length; ) {
      const existing = findProtectedRange(i);
      if (existing) {
        i = existing[1];
        continue;
      }
      if (seg[i] === "\\") {
        if (seg[i + 1] === "(") {
          const prevCh = i > 0 ? (seg[i - 1] ?? "") : "";
          const hit = matchInlineMathAtStart(seg.slice(i), prevCh);
          if (hit) {
            protectedRanges.push([i, i + hit.raw.length]);
            i += hit.raw.length;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (seg[i] === "$") {
        const prevCh = i > 0 ? (seg[i - 1] ?? "") : "";
        const hit = matchInlineMathAtStart(seg.slice(i), prevCh);
        if (hit) {
          protectedRanges.push([i, i + hit.raw.length]);
          i += hit.raw.length;
          continue;
        }
      }
      i++;
    }
  }

  // 2. Incomplete markdown link/image `[label](https://...` outside protected spans -> close paren linearly.
  const openLinkIdx = seg.lastIndexOf("](");
  if (openLinkIdx > 0 && !findProtectedRange(openLinkIdx)) {
    const openBracket = seg.lastIndexOf("[", openLinkIdx - 1);
    if (
      openBracket >= 0 &&
      !findProtectedRange(openBracket) &&
      !seg.slice(openBracket + 1, openLinkIdx).includes("]") &&
      !/[)\s]/.test(seg.slice(openLinkIdx + 2))
    ) {
      seg = `${seg})`;
    }
  }

  // 3. Linear delimiter-stack scan for `*` / `**` / `***` and `~~` outside code/math/escapes/list-markers.
  // Preserve trailing whitespace so synthetic closers insert right before spaces/newlines (CommonMark rule).
  const wsMatch = /([ \t\n]+)$/.exec(seg);
  const trailingWs = wsMatch?.[1] ?? "";
  let body = trailingWs ? seg.slice(0, -trailingWs.length) : seg;

  const bulletStarIndices = new Set<number>();
  {
    let lineStart = 0;
    while (lineStart < body.length) {
      const nl = body.indexOf("\n", lineStart);
      const lineEnd = nl < 0 ? body.length : nl;
      const line = body.slice(lineStart, lineEnd);
      const m = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(\*)[ \t]+/.exec(line);
      if (m) {
        bulletStarIndices.add(lineStart + m[0].indexOf("*"));
      }
      if (nl < 0) break;
      lineStart = nl + 1;
    }
  }

  const starStack: Array<{ len: number; pos: number }> = [];
  let strikeOpenPos = -1;

  for (let i = 0; i < body.length; ) {
    const range = findProtectedRange(i);
    if (range) {
      i = range[1];
      continue;
    }
    if (body[i] === "\\") {
      i += 2;
      continue;
    }
    if (body[i] === "~" && body[i + 1] === "~") {
      let run = 0;
      while (i + run < body.length && body[i + run] === "~") run++;
      if (run === 2) {
        const prev = i > 0 ? (body[i - 1] ?? "") : "";
        const next = i + 2 < body.length ? (body[i + 2] ?? "") : "";
        if (strikeOpenPos >= 0 && prev && !/\s/.test(prev)) {
          strikeOpenPos = -1;
        } else if (strikeOpenPos < 0 && (!next || !/\s/.test(next))) {
          strikeOpenPos = i;
        }
      }
      i += run;
      continue;
    }
    if (body[i] === "*") {
      let run = 0;
      while (i + run < body.length && body[i + run] === "*") run++;
      if (run === 1 && bulletStarIndices.has(i)) {
        i += 1;
        continue;
      }
      if (run >= 1 && run <= 3) {
        const prev = i > 0 ? (body[i - 1] ?? "") : "";
        const next = i + run < body.length ? (body[i + run] ?? "") : "";
        const atEnd = i + run === body.length;
        const prevIsWs = !prev || /\s/.test(prev);
        const nextIsWs = !next || /\s/.test(next);

        if (atEnd) {
          if (starStack.length === 0) {
            if (run >= 2 || !prev || SINGLE_STAR_BEFORE_RE.test(prev)) {
              body = body.slice(0, i);
              break;
            }
          } else {
            const top = starStack[starStack.length - 1];
            if (prevIsWs) {
              body = body.slice(0, i);
              break;
            }
            if (top && top.len === run) {
              starStack.pop();
            } else if (top && top.len > run) {
              body = `${body}${"*".repeat(top.len - run)}`;
              starStack.pop();
              break;
            } else {
              let rem = run;
              while (rem > 0 && starStack.length > 0) {
                const peek = starStack[starStack.length - 1];
                if (!peek || peek.len > rem) break;
                rem -= peek.len;
                starStack.pop();
              }
              const cur = starStack[starStack.length - 1];
              if (rem > 0 && cur) {
                body = `${body}${"*".repeat(cur.len - rem)}`;
                starStack.pop();
                break;
              }
            }
          }
          i += run;
          continue;
        }

        const canClose = !prevIsWs;
        const canOpen = !nextIsWs && (run >= 2 || !prev || SINGLE_STAR_BEFORE_RE.test(prev));

        let rem = run;
        if (canClose && starStack.length > 0) {
          const top = starStack[starStack.length - 1];
          const second = starStack[starStack.length - 2];
          if (top && top.len === rem) {
            starStack.pop();
            rem = 0;
          } else if (rem === 3 && top && second && top.len + second.len === 3) {
            starStack.pop();
            starStack.pop();
            rem = 0;
          } else if (top && top.len === 3 && (rem === 1 || rem === 2)) {
            top.len -= rem;
            rem = 0;
          }
        }
        if (rem > 0 && canOpen) {
          starStack.push({ len: rem, pos: i });
        }
      }
      i += run;
      continue;
    }
    i++;
  }

  if (strikeOpenPos >= 0) {
    if (strikeOpenPos + 2 === body.length) {
      body = body.slice(0, strikeOpenPos);
    } else if (body.endsWith("~") && !body.endsWith("~~")) {
      body = `${body}~`;
    } else {
      body = `${body}~~`;
    }
  }

  while (starStack.length > 0) {
    const top = starStack.pop();
    if (!top) break;
    if (top.pos + top.len === body.length) {
      body = body.slice(0, top.pos);
    } else {
      body = `${body}${"*".repeat(top.len)}`;
    }
  }

  return body + trailingWs;
}

/**
 * Returns true when a fenced Markdown code block's raw source ends with a real matching closing fence
 * (as opposed to hitting EOF without a closing fence). Indented code blocks return true.
 */
export function hasClosingFence(rawBlock: string): boolean {
  if (!rawBlock) return false;
  const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(rawBlock);
  if (!open?.[1]) return true;
  // Only the last nonblank line can close the block. Avoid allocating a
  // string per line for the entire body just to compare the two delimiters.
  let end = rawBlock.length;
  while (end > 0) {
    let start = end;
    while (start > 0 && rawBlock[start - 1] !== "\n" && rawBlock[start - 1] !== "\r") start--;
    if (start === 0) return false;
    const line = rawBlock.slice(start, end);
    if (line.trim()) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      return !!close?.[1] && close[1].startsWith(open[1]);
    }
    end = start - 1;
  }
  return false;
}

interface StreamingBlockState {
  source: string;
  openFenceChar: "`" | "~" | null;
  openFenceLen: number;
  mathOpen: boolean;
  bracketMathOpen: boolean;
}

/**
 * Stabilizes streaming Markdown and reports whether an open trailing code fence was synthetically closed.
 */
export function stabilizeStreamingMarkdownWithMeta(
  src: string,
  cursor?: { current: StreamingBlockState | null },
): {
  text: string;
  syntheticFenceClosed: boolean;
} {
  if (!src) return { text: src, syntheticFenceClosed: false };
  const out = src;

  // 1. Scan lines tracking exact CommonMark fence char & length AND display math (`$$` / `\[`) outside fences.
  const prior = cursor?.current && out.startsWith(cursor.current.source) ? cursor.current : null;
  let openFenceChar = prior?.openFenceChar ?? null;
  let openFenceLen = prior?.openFenceLen ?? 0;
  let mathOpen = prior?.mathOpen ?? false;
  let bracketMathOpen = prior?.bracketMathOpen ?? false;
  const rest = out.slice(prior?.source.length ?? 0);
  const lines = openFenceChar || /`{3}|~{3}|\$\$|\\[[\]]/.test(rest) ? rest.split("\n") : [];
  for (const [index, line] of lines.entries()) {
    if (cursor && index === lines.length - 1) {
      cursor.current = {
        source: out.slice(0, out.length - line.length),
        openFenceChar,
        openFenceLen,
        mathOpen,
        bracketMathOpen,
      };
    }
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (openFenceChar) {
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openFenceLen) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      // Backtick fences cannot contain backticks in their info string (CommonMark rule).
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = openMatch[1].length;
        continue;
      }
    }
    if (/^\$\$[ \t]*$/.test(trimmed)) {
      mathOpen = !mathOpen;
    } else if (!mathOpen) {
      if (/^\\\[[ \t]*$/.test(trimmed)) bracketMathOpen = true;
      else if (bracketMathOpen && /^\\\][ \t]*$/.test(trimmed)) bracketMathOpen = false;
    }
  }
  if (openFenceChar) {
    // A closing fence may arrive a character at a time. Complete its prefix
    // in place so it never flashes as an extra line of code before disappearing.
    const fence = openFenceChar.repeat(openFenceLen);
    const last = lines.at(-1) ?? "";
    const marker = last.replace(/^[ \t]{0,3}/, "");
    const partial = marker.length < openFenceLen && fence.startsWith(marker);
    const body = partial ? out.slice(0, out.length - last.length) : `${out}\n`;
    return { text: body + fence, syntheticFenceClosed: true };
  }
  if (mathOpen) {
    return { text: `${out}\n$$`, syntheticFenceClosed: false };
  }
  if (bracketMathOpen) {
    return { text: `${out}\n\\]`, syntheticFenceClosed: false };
  }

  // 2. Guard block-prefix flickers on the trailing line (fences, Setext underlines, empty headings/HRs, directives).
  const lastNl = out.lastIndexOf("\n");
  const head = lastNl >= 0 ? out.slice(0, lastNl + 1) : "";
  const tailLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;

  if (/^[ \t]{0,3}(?:`{1,2}|~{1,2})$/.test(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  const hasPrevNonBlankLine = head.length > 0 && !/\n[ \t]*\n$/.test(head);
  if (hasPrevNonBlankLine && /^[ \t]{0,3}(?:[-=]+[ \t]*|-[ \t]+)$/.test(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  const isFreshBlockLine = head === "" || /\n[ \t]*\n$/.test(head);
  if (
    isFreshBlockLine &&
    (/^[ \t]{0,3}#{1,6}[ \t]*$/.test(tailLine) || /^[ \t]{0,3}(?:[-*_][ \t]*){1,2}$/.test(tailLine))
  ) {
    return { text: head, syntheticFenceClosed: false };
  }

  if (isIncompleteRamulusDirectiveLine(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  // 3. Stabilize inline delimiters across the active paragraph/list-item/table-cell segment (linear-time, no ReDoS).
  const inlineStart = findActiveInlineStart(out);
  return {
    text: out.slice(0, inlineStart) + stabilizeInlineSegment(out.slice(inlineStart)),
    syntheticFenceClosed: false,
  };
}

/**
 * Gracefully auto-closes dangling streaming syntax (fences, `$$` math blocks, inline backticks,
 * bold `**` / `***`, italic `*`, strikethrough `~~`, incomplete links) so mid-token streaming
 * never flashes raw syntax across soft line wraps, lists, or table cells.
 */
export function stabilizeStreamingMarkdown(src: string): string {
  return stabilizeStreamingMarkdownWithMeta(src).text;
}

interface MarkdownPrefix {
  source: string;
  blocks: MarkdownBlockToken[];
}

/** Splits Markdown into top-level renderable blocks while preserving reference-link definitions. */
export function lexMarkdownBlocks(
  src: string,
  prefix?: MarkdownPrefix,
  renderVisualizations = false,
): {
  blocks: MarkdownBlockToken[];
  links: MarkdownLinks;
  linksKey: string;
} {
  if (!src) {
    if (prefix) {
      prefix.source = "";
      prefix.blocks = [];
    }
    return { blocks: [], links: EMPTY_LINKS, linksKey: "" };
  }
  const mayDefineLinks = prefix && src.includes("]:");
  const reuse = prefix && src.startsWith(prefix.source) && !(mayDefineLinks && prefix.source.includes("["));
  let offset = reuse ? prefix.source.length : 0;
  const tail = src.slice(offset);
  const hasVis = renderVisualizations && tail.includes("\uE200");
  const hasGenui = tail.includes("::genui{");
  const lexer = hasVis ? conversationMarkdown : hasGenui ? genuiMarkdown : marked;
  const tokens = lexer.lexer(tail);
  const blocks: MarkdownBlockToken[] = reuse ? prefix.blocks.slice() : [];
  let cacheable = Boolean(prefix);
  let closedBlock = false;
  let boundary = offset;
  let blockCount = blocks.length;
  for (const token of tokens) {
    // Only checkpoint source-aligned top-level blocks separated by a real blank line.
    // A list or indented code can continue across blank lines. HTML and reference
    // syntax can carry lexer state into other blocks. Leave those to the full lexer.
    if (cacheable && !src.startsWith(token.raw, offset)) cacheable = false;
    if (cacheable) {
      offset += token.raw.length;
      if (token.type === "space") {
        if (closedBlock && /^\n{2,}$/.test(token.raw)) {
          boundary = offset;
          blockCount = blocks.length;
        }
      } else {
        const fenced = token.type === "code" && /^ {0,3}(?:`{3,}|~{3,})/.test(token.raw);
        closedBlock =
          fenced || ["paragraph", "heading", "hr", "table", "blockquote", "genuiDirective"].includes(token.type);
        cacheable =
          fenced || (token.type !== "html" && !/\r/.test(token.raw) && !(mayDefineLinks && token.raw.includes("[")));
      }
    }
    if (token.type === "space" || token.type === "def") continue;
    blocks.push({ raw: token.raw, token });
  }
  if (prefix && (!reuse || boundary !== prefix.source.length)) {
    prefix.source = src.slice(0, boundary);
    prefix.blocks = blocks.slice(0, blockCount);
  }
  const links = tokens.links;
  const linkKeys = Object.keys(links);
  const linksKey = linkKeys.length
    ? linkKeys.map((k) => `${k}=${links[k]?.href ?? ""}:${links[k]?.title ?? ""}`).join("|")
    : "";
  return { blocks, links: linkKeys.length ? links : EMPTY_LINKS, linksKey };
}

/** Detect standalone display math (`$$ ... $$` or `\[ ... \]`) inside a paragraph token. */
function extractBlockMath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
    const inner = trimmed.slice(2, -2);
    if (!inner.includes("$$")) return inner.trim() || null;
  }
  if (trimmed.startsWith("\\[") && trimmed.endsWith("\\]") && trimmed.length > 4) {
    const inner = trimmed.slice(2, -2);
    if (!inner.includes("\\[") && !inner.includes("\\]")) return inner.trim() || null;
  }
  return null;
}

const EMBEDDED_DISPLAY_MATH_RE = /(?:^|\n)[ \t]*(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?=\n|$)/g;

/** Split a paragraph that mixes prose with single-newline `$$...$$` or `\[...\]` display math blocks. */
function splitEmbeddedDisplayMath(
  raw: string,
): ({ kind: "md"; value: string } | { kind: "math"; value: string })[] | null {
  if (!raw.includes("$$") && !raw.includes("\\[")) return null;
  const parts: ({ kind: "md"; value: string } | { kind: "math"; value: string })[] = [];
  let last = 0;
  let found = false;
  for (const m of raw.matchAll(EMBEDDED_DISPLAY_MATH_RE)) {
    const body = (m[1] ?? m[2] ?? "").trim();
    if (!body) continue;
    const idx = m.index ?? 0;
    const before = raw.slice(last, idx).trim();
    if (before) parts.push({ kind: "md", value: before });
    parts.push({ kind: "math", value: body });
    last = idx + m[0].length;
    found = true;
  }
  if (!found) return null;
  const after = raw.slice(last).trim();
  if (after) parts.push({ kind: "md", value: after });
  return parts;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|svg|ico|bmp)$/i;

interface ExtractedImageRef {
  alt: string;
  href: string;
}

function extractImageFromInlineToken(tok: Token): ExtractedImageRef | null {
  if (tok.type === "image") {
    const img = tok as Tokens.Image;
    return { alt: img.text || "", href: img.href || "" };
  }
  if (tok.type === "link") {
    const link = tok as Tokens.Link;
    const children = (link.tokens ?? []).filter((t) => !(t.type === "text" && !t.raw.trim()));
    if (children.length === 1 && children[0]?.type === "image") {
      const img = children[0] as Tokens.Image;
      return { alt: img.text || link.text || "", href: img.href || "" };
    }
  }
  return null;
}

type ParagraphImageSegment = { kind: "images"; items: ExtractedImageRef[] } | { kind: "tokens"; tokens: Token[] };

/**
 * Inspects a paragraph token for Markdown images (standalone, multi-image gallery, linked images,
 * or text + single-newline images) so valid images render via `<InlineImage>` / `<ImageGallery>`
 * instead of having `src` stripped by `sanitizeMarkdownHtml`.
 */
function extractParagraphImageSegments(
  token: Token,
  workspaceId?: string,
  workspacePath?: string | null,
  workspaces?: readonly WorkspacePathCandidate[] | null,
): { pureImages: boolean; segments: ParagraphImageSegment[] } | null {
  if (token.type !== "paragraph") return null;
  const para = token as Tokens.Paragraph;
  const children = para.tokens ?? [];
  if (children.length === 0) return null;

  let hasClassifiableImage = false;
  let hasNonImageContent = false;
  const segments: ParagraphImageSegment[] = [];

  for (const child of children) {
    if (child.type === "br" || (child.type === "text" && !child.raw.trim())) {
      const prev = segments[segments.length - 1];
      if (prev?.kind === "tokens") prev.tokens.push(child);
      continue;
    }
    const img = extractImageFromInlineToken(child);
    if (img && canClassifyImageHref(img.href, workspaceId, workspacePath, workspaces)) {
      hasClassifiableImage = true;
      const prev = segments[segments.length - 1];
      if (prev?.kind === "images") prev.items.push(img);
      else segments.push({ kind: "images", items: [img] });
    } else {
      hasNonImageContent = true;
      const prev = segments[segments.length - 1];
      if (prev?.kind === "tokens") prev.tokens.push(child);
      else segments.push({ kind: "tokens", tokens: [child] });
    }
  }

  if (!hasClassifiableImage) return null;
  return { pureImages: !hasNonImageContent, segments };
}

function canClassifyImageHref(
  href: string,
  workspaceId?: string,
  workspacePath?: string | null,
  workspaces?: readonly WorkspacePathCandidate[] | null,
): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif|svg\+xml);/i.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  const resolved = resolveFileTarget({
    href: trimmed,
    activeWorkspaceId: workspaceId,
    activeWorkspacePath: workspacePath,
    workspaces,
  });
  if (resolved.kind === "workspace") {
    return IMAGE_EXT_RE.test(resolved.path);
  }
  if (resolved.kind === "external-local") {
    return IMAGE_EXT_RE.test(resolved.absPath);
  }
  return false;
}

function classifyImageHref(
  href: string,
  alt: string,
  workspaceId?: string,
  workspacePath?: string | null,
  workspaces?: readonly WorkspacePathCandidate[] | null,
  onLocate?: (path: string, workspaceId?: string) => void,
  hostScopeId?: string,
): InlineImageSource | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif|svg\+xml);/i.test(trimmed)) {
    return { kind: "data", url: trimmed, alt };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: "url", url: trimmed, alt };
  }
  const resolved = resolveFileTarget({
    href: trimmed,
    activeWorkspaceId: workspaceId,
    activeWorkspacePath: workspacePath,
    workspaces,
  });
  if (resolved.kind === "workspace" && IMAGE_EXT_RE.test(resolved.path)) {
    return {
      kind: "workspace",
      workspaceId: resolved.workspaceId,
      path: resolved.path,
      alt,
      ...(onLocate
        ? {
            onLocate: () => onLocate(resolved.path, resolved.crossWorkspace ? resolved.workspaceId : undefined),
          }
        : {}),
    };
  }
  if (resolved.kind === "external-local" && IMAGE_EXT_RE.test(resolved.absPath)) {
    const hostFs = hostFsLocation(resolved.absPath, pickHostScopeId(hostScopeId, workspaceId));
    if (hostFs) {
      return {
        kind: "workspace",
        workspaceId: hostFs.workspaceId,
        path: hostFs.path,
        alt,
        ...(onLocate ? { onLocate: () => onLocate(hostFs.path, hostFs.workspaceId) } : {}),
      };
    }
    return { kind: "unavailable", path: resolved.absPath, alt };
  }
  return null;
}

function isRenderableHtmlFence(lang: string, code: string): boolean {
  const l = lang.trim().toLowerCase().split(/[\s:]/, 1)[0] ?? "";
  if (l === "svg") return /<svg[\s>]/i.test(code);
  if (l === "html" || l === "htm") {
    const trimmed = code.trim();
    return trimmed.length > 0 && /<[a-z][\s\S]*>/i.test(trimmed);
  }
  return false;
}

function parseAlertBlockquote(
  token: Tokens.Blockquote,
  links: MarkdownLinks,
  linksKey: string,
  allowFileLinks: boolean,
  knownFiles?: ReadonlySet<string> | null,
  fileCtx?: InlineFileContext,
  cacheable = true,
  entityIndex?: RamulusEntityIndex | null,
  renderMath = true,
): { kind: string; title: string; bodyHtml: string } | null {
  const first = token.tokens?.[0];
  if (!first || first.type !== "paragraph") return null;
  const match = ALERT_RE.exec(first.text);
  if (!match?.[1]) return null;
  const filesTag = knownFilesTag(knownFiles);
  const ctxTag = fileContextTag(fileCtx);
  const entTag = entityTagForRaw(token.raw, entityIndex);
  const mathTag = renderMath ? (isKatexLoaded() ? "m1" : "m0") : "m-";
  const cacheKey = `${allowFileLinks ? "1" : "0"}:${mathTag}:${filesTag}:${ctxTag}:${entTag}\0${linksKey}\0${token.raw}`;
  const cached = alertHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const kind = match[1].toLowerCase();
  const title = ALERT_LABELS[kind] ?? match[1];
  const restFirst = first.text.slice(match[0].length);
  const restTokens = token.tokens.slice(1);
  const { html: bodyHtml, pendingMath } = withInlineMathHydration(
    renderMath,
    () => {
      const bodyParts: string[] = [];
      if (restFirst.trim()) bodyParts.push(parseMarkdown(restFirst));
      if (restTokens.length) {
        bodyParts.push(marked.parser(Object.assign([...restTokens], { links })));
      }
      return bodyParts.join("");
    },
    (rawHtml) => enhanceRenderedHtml(sanitizeMarkdownHtml(rawHtml), allowFileLinks, knownFiles, fileCtx, entityIndex),
  );
  const result = { kind, title, bodyHtml };
  if (cacheable && !pendingMath) alertHtmlCache.set(cacheKey, result);
  return result;
}

/** Strict fallback pattern when `knownFiles` is unavailable: requires a path separator and file extension. */
const UNVERIFIED_FILE_PATH_RE = /^[A-Za-z0-9_.@[\]()+-]+(?:\/[A-Za-z0-9_.@[\]()+-]+)+\.[A-Za-z0-9]{1,10}$/;
const NUMERIC_OR_VERSION_RE = /^(?:v?\d+(?:\.\d+)+(?::\d+)?|\d+(?::\d+)+)$/i;

function canLinkInlineCode(value: string): boolean {
  return (
    value.length > 0 &&
    !/[\r\n\t]/.test(value) &&
    (!/\s/.test(value) || /^file:\/\//i.test(value)) &&
    !NUMERIC_OR_VERSION_RE.test(value) &&
    !isNonFileUriScheme(value)
  );
}

function mayNeedWorkspaceFiles({ raw, token }: MarkdownBlockToken): boolean {
  if (token.type === "code") return false;
  if (/<code>/i.test(raw)) {
    for (const match of raw.matchAll(/<code>([^<]{2,260})<\/code>/gi)) {
      if (canLinkInlineCode(decodeBasicHtmlEntities(match[1] ?? "").trim())) return true;
    }
  }
  if (!raw.includes("`")) return false;
  let found = false;
  void marked.walkTokens([token], (child) => {
    if (child.type === "codespan" && child.text.length >= 2 && child.text.length <= 260) {
      found ||= canLinkInlineCode(child.text.trim());
    }
  });
  return found;
}

const RAMULUS_ANCHOR_RE = /<a\b([^>]*\bdata-ramulus-href="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/gi;
const PROSE_PROTECTED_OR_TAG_RE =
  /<a\b[^>]*>[\s\S]*?<\/a>|<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>/gi;

/**
 * Returns the scoped entity cache tag for a specific Markdown raw block/cell.
 * Blocks without any Ramulus entity/URI candidates always return `""` so sibling entity updates
 * never invalidate `blockHtmlCache`, `alertHtmlCache`, `cellHtmlCache`, or `UnifiedHtmlBlock` memoization.
 */
function entityTagForRaw(raw: string, entityIndex?: RamulusEntityIndex | null): string {
  if (!entityIndex || entityIndex === EMPTY_ENTITY_INDEX) return "";
  const candidates = extractRamulusEntityCandidates(raw);
  if (candidates.length === 0) return "";
  return computeScopedEntitySignature(candidates, entityIndex);
}

/**
 * Opens the shared Ramulus context menu (Open / Open beside / Copy ID / Copy ramulus:// URI)
 * when right-clicking an inline `.inline-material.is-entity` chip.
 */
export function openEntityChipContextMenu(
  e: MouseEvent,
  shellApi: ShellApi | null,
  activeWorkspaceId?: string | null,
  t?: T | null,
  baseFilePath?: string,
): boolean {
  if (!shellApi) return false;
  const anchor = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
    "a[data-ramulus-href], a[data-file-path], a[data-tip-file], a[data-file-href], a[data-preview-link]",
  );
  if (!anchor) return false;
  let rawHref = anchor.getAttribute("data-ramulus-href");
  if (!rawHref && activeWorkspaceId) {
    const data = anchor.dataset;
    if (data.filePath) {
      rawHref = fileReferenceUri({
        kind: "file",
        workspaceId: data.fileWs || activeWorkspaceId,
        path: data.filePath,
        line: Number(data.fileLine) || undefined,
        col: Number(data.fileCol) || undefined,
        endLine: Number(data.fileEndLine) || undefined,
        anchor: data.fileAnchor,
      });
    } else {
      const state = shellApi.host.getState();
      const target = resolveFileTarget({
        href: data.fileHref || data.previewLink || anchor.getAttribute("href") || "",
        activeWorkspaceId,
        activeWorkspacePath: referenceRoot(state, activeWorkspaceId),
        baseFilePath,
        workspaces: state.workspaces,
      });
      if (target.kind === "workspace") {
        rawHref = fileReferenceUri({ ...target, kind: "file" });
      } else if (target.kind === "external-local") {
        const located = hostFsLocation(target.absPath, activeWorkspaceId);
        if (located)
          rawHref = fileReferenceUri({
            kind: "file",
            ...located,
            line: target.line,
            col: target.col,
            endLine: target.endLine,
            anchor: target.anchor,
          });
      }
    }
  }
  if (!rawHref) return false;
  const parsedHref = parseRamulusUri(rawHref);
  const ramulusHref = parsedHref ? formatRamulusUri(parsedHref) : rawHref;
  e.preventDefault();
  e.stopPropagation();
  const rawAttr = anchor.getAttribute("data-ramulus-id") || "";
  const kind = anchor.getAttribute("data-ramulus-kind") || "";
  const copyItems = () => {
    if (parsedHref?.kind === "file" || parsedHref?.kind === "diff") {
      const state = shellApi.host.getState();
      const ws = parsedHref.workspaceId
        ? resolveReferenceWorkspace(state, parsedHref.workspaceId, parsedHref.hostId)
        : activeWorkspaceId;
      return [
        ...fileCopyItems(
          shellApi,
          ws ? { ...parsedHref, workspaceId: ws } : parsedHref,
          ws ? referenceRoot(state, ws) : undefined,
        ),
        ...(ws && parsedHref.path ? fileRevealItems(shellApi, ws, parsedHref.path) : []),
      ];
    }
    if (parsedHref?.kind === "artifact") {
      return [pathCopyItem(shellApi, parsedHref.target, false, ramulusHref), copyUriItem(shellApi, ramulusHref)];
    }
    const sensitive = parsedHref?.kind === "invite" || parsedHref?.kind === "pair" || parsedHref?.kind === "share";
    const native = parsedHref?.kind === "session" && parsedHref.session.kind === "native";
    const entityId =
      parsedHref?.kind === "agent"
        ? parsedHref.agentId
        : parsedHref?.kind === "companion"
          ? parsedHref.companionId
          : null;
    const nativeId =
      native || (entityId && rawAttr !== entityId && (kind === "agent" || kind === "companion")) ? rawAttr : null;
    const rawId = sensitive ? "" : nativeId ? entityId : rawAttr || entityId;
    return [
      ...(rawId ? [copyIdItem(shellApi, rawId, kind, ramulusHref)] : []),
      copyUriItem(shellApi, ramulusHref),
      ...(nativeId ? [copyIdItem(shellApi, nativeId, "native", native ? ramulusHref : undefined)] : []),
    ];
  };
  shellApi.overlays.menu(
    anchor,
    [
      {
        label: t ? t("entityChip.open") : "Open",
        icon: "externalLink",
        run: () => {
          openRamulusUri(shellApi, ramulusHref, { activeWorkspaceId, beside: false });
        },
      },
      {
        label: t ? t("entityChip.openBeside") : "Open beside",
        icon: "splitR",
        run: () => {
          openRamulusUri(shellApi, ramulusHref, { activeWorkspaceId, beside: { force: true } });
        },
      },
      { sep: true },
      ...copyItems(),
    ],
    e.clientX || e.clientY ? { point: { x: e.clientX, y: e.clientY } } : {},
  );
  return true;
}

const BLOCK_COPY_TAGS = new Set([
  "p",
  "div",
  "li",
  "pre",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "hr",
]);

function serializeFragmentToPlainText(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      parts.push("\n");
      return;
    }
    if (tag === "style" || tag === "script" || tag === "svg") return;
    const isBlock = BLOCK_COPY_TAGS.has(tag);
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]?.endsWith("\n")) {
      parts.push("\n");
    }
    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]?.endsWith("\n")) {
      parts.push("\n");
    }
  };
  walk(root);
  return parts
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

function normalizeChipForCopy(chip: Element): { plain: string; htmlReplacement: Node } {
  const doc = chip.ownerDocument;
  const mentionToken = chip.getAttribute("data-mention-token")?.trim();
  if (mentionToken) {
    return { plain: mentionToken, htmlReplacement: doc.createTextNode(mentionToken) };
  }
  const rawHref = chip.getAttribute("data-ramulus-href")?.trim() || "";
  const kind = chip.getAttribute("data-ramulus-kind")?.trim() || "";
  const rawIdAttr = chip.getAttribute("data-ramulus-id")?.trim() || "";
  const lbl = chip.querySelector(".im-lbl")?.textContent?.trim() || "";
  if (rawHref) {
    const parsed = parseRamulusUri(rawHref);
    const cleanHref = parsed ? formatRamulusUri(parsed) : rawHref;
    const label = lbl || (kind !== "file" && kind !== "diff" ? unscopeIdentifier(rawIdAttr) : rawIdAttr) || cleanHref;
    const a = doc.createElement("a");
    a.setAttribute("href", cleanHref);
    a.setAttribute("data-ramulus-href", cleanHref);
    a.textContent = label;
    const plain = label === cleanHref ? cleanHref : `[${label}](${cleanHref})`;
    return { plain, htmlReplacement: a };
  }
  const fileHref = chip.getAttribute("data-file-href")?.trim() || "";
  const filePath = chip.getAttribute("data-file-path")?.trim() || "";
  if (fileHref || filePath) {
    const label = lbl || chip.textContent?.trim() || fileHref || filePath;
    const code = doc.createElement("code");
    code.textContent = label;
    return { plain: label, htmlReplacement: code };
  }
  const fallback = lbl || chip.textContent?.trim() || "";
  return { plain: fallback, htmlReplacement: doc.createTextNode(fallback) };
}

const RENDERED_CHIP_SELECTOR =
  "a[data-ramulus-href], [data-mention-token], a[data-file-path], a[data-file-href], .inline-material";

/**
 * Extracts clean plain text from a DOM Range, normalizing rendered Ramulus entity/mention/file chips
 * and stripping decorative chip chrome (`.im-ico`, `.im-badge`, status dots) so selections across
 * inline chips never yield mashed badge text or broken links.
 */
export function extractCleanTextFromRange(range: Range): string {
  if (typeof document === "undefined") return range.toString();
  const box = document.createElement("div");
  box.appendChild(range.cloneContents());
  const chips = Array.from(box.querySelectorAll(RENDERED_CHIP_SELECTOR));

  if (chips.length === 0) {
    const ancEl =
      range.commonAncestorContainer.nodeType === 1
        ? (range.commonAncestorContainer as Element)
        : range.commonAncestorContainer.parentElement;
    const singleChip = ancEl?.closest(RENDERED_CHIP_SELECTOR);
    if (singleChip) {
      const selectedText = range.toString().trim();
      const chipLabel = singleChip.querySelector(".im-lbl")?.textContent?.trim() || "";
      const chipFull = singleChip.textContent?.trim() || "";
      if (selectedText && (selectedText === chipLabel || selectedText === chipFull)) {
        return normalizeChipForCopy(singleChip).plain;
      }
    }
    for (const noise of Array.from(box.querySelectorAll(".im-ico, .im-badge, .im-status-dot, .im-git-dot"))) {
      noise.remove();
    }
    return serializeFragmentToPlainText(box) || range.toString();
  }

  for (const chip of chips) {
    if (!chip.parentNode) continue;
    const { plain } = normalizeChipForCopy(chip);
    chip.parentNode.replaceChild(document.createTextNode(plain), chip);
  }
  for (const noise of Array.from(box.querySelectorAll(".im-ico, .im-badge, .im-status-dot, .im-git-dot"))) {
    noise.remove();
  }
  return serializeFragmentToPlainText(box) || range.toString();
}

/**
 * Delegated `onCopy` handler for rendered `.md` / `.prose-u` containers.
 * Only intervenes when the active selection contains rendered Ramulus entity/mention/file chips,
 * replacing `href="#"`, local `file://` SVGs, and glued `.im-badge` labels with clean cross-device
 * plain text and semantic HTML.
 */
export function handleRenderedMarkdownCopy(e: ClipboardEvent<HTMLElement>): void {
  if (typeof window === "undefined" || !e.clipboardData) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  const hostEl = e.currentTarget;
  if (!hostEl.contains(range.commonAncestorContainer)) return;

  const CHIP_SEL = RENDERED_CHIP_SELECTOR;
  const htmlBox = document.createElement("div");
  htmlBox.appendChild(range.cloneContents());
  const chipsInSelection = htmlBox.querySelectorAll(CHIP_SEL);

  if (chipsInSelection.length === 0) {
    // Check whether the entire selection falls cleanly inside a single chip (e.g. double-clicking a pill).
    const ancEl =
      range.commonAncestorContainer.nodeType === 1
        ? (range.commonAncestorContainer as Element)
        : range.commonAncestorContainer.parentElement;
    const singleChip = ancEl?.closest(CHIP_SEL);
    if (!singleChip) return;
    const selectedText = sel.toString().trim();
    const chipLabel = singleChip.querySelector(".im-lbl")?.textContent?.trim() || "";
    const chipFull = singleChip.textContent?.trim() || "";
    if (!selectedText || (selectedText !== chipLabel && selectedText !== chipFull)) return;
    const { plain, htmlReplacement } = normalizeChipForCopy(singleChip);
    const wrap = document.createElement("div");
    wrap.appendChild(htmlReplacement);
    e.clipboardData.setData("text/plain", plain);
    e.clipboardData.setData("text/html", wrap.innerHTML);
    e.preventDefault();
    return;
  }

  const plainBox = htmlBox.cloneNode(true) as HTMLDivElement;

  const replaceChips = (root: Element, mode: "plain" | "html") => {
    const matches = Array.from(root.querySelectorAll(CHIP_SEL));
    for (const chip of matches) {
      if (!chip.parentNode) continue;
      const { plain, htmlReplacement } = normalizeChipForCopy(chip);
      chip.parentNode.replaceChild(mode === "plain" ? root.ownerDocument.createTextNode(plain) : htmlReplacement, chip);
    }
    // Strip any leftover decorative chip icons/badges if a partial chip boundary was cloned.
    for (const noise of Array.from(root.querySelectorAll(".im-ico, .im-badge, .im-status-dot, .im-git-dot"))) {
      noise.remove();
    }
  };

  replaceChips(plainBox, "plain");
  replaceChips(htmlBox, "html");

  const plain = serializeFragmentToPlainText(plainBox);
  if (!plain) return;
  e.clipboardData.setData("text/plain", plain);
  e.clipboardData.setData("text/html", htmlBox.innerHTML);
  e.preventDefault();
}

function isProseBoundaryBefore(full: string, offset: number): boolean {
  if (offset <= 0) return true;
  const ch = full[offset - 1];
  if (!ch) return true;
  if (ch === ":") {
    return full[offset] !== "/";
  }
  return !/[A-Za-z0-9_./%-]/.test(ch);
}

function isProseBoundaryAfter(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_/@-]/.test(ch);
}

function enhanceProseTextSegment(text: string, entityIndex: RamulusEntityIndex): string {
  if (!text) return text;
  if (!text.includes("-") && !text.includes(":") && !text.includes("_") && !text.includes("~") && !text.includes("@")) {
    return text;
  }
  let out = "";
  let cursor = 0;
  for (const match of proseTokenMatches(text)) {
    const offset = match.index;
    if (!isProseBoundaryBefore(text, offset)) continue;
    // Strip trailing sentence punctuation cleanly so `See a-123.` links `a-123` and preserves `.`.
    const candidate = trimEntityPunctuation(match[0]);
    const stop = offset + candidate.length;
    if (!candidate || (candidate === match[0] && !isProseBoundaryAfter(text[stop]))) continue;
    const resolved = resolveInlineRamulusIdentifier(decodeBasicHtmlEntities(candidate), entityIndex);
    if (!resolved) continue;
    out += text.slice(cursor, offset) + buildEntityChipHtml(resolved, renderInlineTokenSvgHtml(resolved.icon));
    cursor = stop;
  }
  return cursor ? out + text.slice(cursor) : text;
}

function enhanceProseOutsideTags(html: string, entityIndex: RamulusEntityIndex): string {
  let out = "";
  let cursor = 0;
  PROSE_PROTECTED_OR_TAG_RE.lastIndex = 0;
  for (const m of html.matchAll(PROSE_PROTECTED_OR_TAG_RE)) {
    const idx = m.index ?? 0;
    if (idx > cursor) {
      out += enhanceProseTextSegment(html.slice(cursor, idx), entityIndex);
    }
    out += m[0];
    cursor = idx + m[0].length;
  }
  if (cursor < html.length) {
    out += enhanceProseTextSegment(html.slice(cursor), entityIndex);
  }
  return out;
}

/**
 * Linkify explicit `ramulus://` / `artifact:` links, Ramulus entity & Native Session IDs
 * (store-verified for zero false positives), and inline `path/to/file.ts:42` code references.
 */
export function enhanceRenderedHtml(
  html: string,
  allowFileLinks: boolean,
  knownFiles?: ReadonlySet<string> | null,
  fileCtx?: InlineFileContext,
  entityIndex?: RamulusEntityIndex | null,
): string {
  if (!html) return html;
  const idx = entityIndex ?? EMPTY_ENTITY_INDEX;
  let out = html;

  // 1. Upgrade explicit sanitized `[Label](ramulus://...)` / `[Report](artifact:...)` anchors into capsule chips.
  if (out.includes("data-ramulus-href=")) {
    out = out.replace(RAMULUS_ANCHOR_RE, (full, attrs: string, encodedHref: string, inner: string) => {
      if (attrs.includes("inline-material")) return full;
      const rawHref = decodeBasicHtmlEntities(encodedHref).trim();
      const target = parseRamulusUri(rawHref);
      if (!target) return full;
      let strippedInner = inner;
      let prevInner: string;
      do {
        prevInner = strippedInner;
        strippedInner = strippedInner.replace(/<[^<>]+>/g, "");
      } while (strippedInner !== prevInner);
      const plainLabel = decodeBasicHtmlEntities(strippedInner).trim();
      const resolved = resolveRamulusUriTarget(target, idx, plainLabel || undefined);
      return buildEntityChipHtml(resolved, renderInlineTokenSvgHtml(resolved.icon), { rawHref });
    });
  }

  // 2. Upgrade inline `<code>` spans (Ramulus entity / Native Session IDs first, then workspace file paths).
  if (out.includes("<code>")) {
    const effectiveWsId = fileCtx?.workspaceId ?? "__inline__";
    // Skip <code> inside existing <a>...</a> or <pre>...</pre> so we never emit invalid nested <a> tags.
    out = out.replace(
      /(<a\b[^>]*>[\s\S]*?<\/a>|<pre\b[^>]*>[\s\S]*?<\/pre>)|<code>([^<]{2,360})<\/code>/gi,
      (full, skipped: string | undefined, inner: string | undefined) => {
        if (skipped || !inner) return full;
        const decoded = decodeBasicHtmlEntities(inner).trim();

        const resolvedEntity = resolveInlineRamulusIdentifier(decoded, idx);
        if (resolvedEntity) {
          return buildEntityChipHtml(resolvedEntity, renderInlineTokenSvgHtml(resolvedEntity.icon));
        }

        if (!allowFileLinks || !canLinkInlineCode(decoded)) return full;

        const target = resolveFileTarget({
          href: decoded,
          activeWorkspaceId: effectiveWsId,
          activeWorkspacePath: fileCtx?.workspacePath,
          workspaces: fileCtx?.workspaces,
        });
        if (target.kind === "external-local") {
          const abs = target.absPath;
          if (!abs || abs.endsWith("/")) return full;
          const explicitScheme = /^file:\/\//i.test(decoded);
          const hasExt = /\/[^/\s]+\.[A-Za-z0-9]{1,10}$/.test(abs);
          if (!explicitScheme && !hasExt && target.line === undefined) return full;
          const hostFs = hostFsLocation(abs, pickHostScopeId(fileCtx?.hostScopeId, fileCtx?.workspaceId));
          const attrs: string[] = [
            `href="#file"`,
            `class="md-file-ref is-cross-ws"`,
            `data-file-href="${escapeHtmlAttr(decoded)}"`,
            `data-tip-file="${escapeHtmlAttr(abs)}"`,
          ];
          const location = fileTipLocation(target);
          if (location) attrs.push(`data-tip-location="${escapeHtmlAttr(location)}"`);
          if (hostFs) {
            attrs.push(`data-file-path="${escapeHtmlAttr(hostFs.path)}"`);
            attrs.push(`data-file-ws="${escapeHtmlAttr(hostFs.workspaceId)}"`);
          }
          if (target.line !== undefined) attrs.push(`data-file-line="${target.line}"`);
          if (target.col !== undefined) attrs.push(`data-file-col="${target.col}"`);
          if (target.endLine !== undefined) attrs.push(`data-file-end-line="${target.endLine}"`);
          if (target.anchor) attrs.push(`data-file-anchor="${escapeHtmlAttr(target.anchor)}"`);
          return `<a ${attrs.join(" ")}><code>${inner}</code></a>`;
        }
        if (target.kind !== "workspace" || !target.path || target.path.endsWith("/")) return full;

        if (!target.crossWorkspace) {
          if (knownFiles) {
            if (!knownFiles.has(target.path)) return full;
          } else if (!UNVERIFIED_FILE_PATH_RE.test(target.path)) {
            return full;
          }
        } else {
          // Cross-workspace / cross-worktree inline path: require a concrete file-like path.
          if (!target.path.includes("/") && !target.path.includes(".") && target.line === undefined) return full;
        }

        const attrs: string[] = [
          `href="#file"`,
          `class="md-file-ref${target.crossWorkspace ? " is-cross-ws" : ""}"`,
          `data-file-path="${escapeHtmlAttr(target.path)}"`,
          `data-tip-file="${escapeHtmlAttr(target.path)}"`,
        ];
        const location = fileTipLocation(target);
        if (location) attrs.push(`data-tip-location="${escapeHtmlAttr(location)}"`);
        if (target.crossWorkspace) {
          attrs.push(`data-file-ws="${escapeHtmlAttr(target.workspaceId)}"`);
          const targetWs = fileCtx?.workspaces?.find((w) => w.id === target.workspaceId);
          const wsLabel = targetWs?.branch || targetWs?.name;
          if (wsLabel) attrs.push(`data-tip="${escapeHtmlAttr(wsLabel)}"`);
        }
        if (target.line !== undefined) attrs.push(`data-file-line="${target.line}"`);
        if (target.col !== undefined) attrs.push(`data-file-col="${target.col}"`);
        if (target.endLine !== undefined) attrs.push(`data-file-end-line="${target.endLine}"`);
        if (target.anchor) attrs.push(`data-file-anchor="${escapeHtmlAttr(target.anchor)}"`);
        return `<a ${attrs.join(" ")}><code>${inner}</code></a>`;
      },
    );
  }

  // 3. Upgrade bare Ramulus URIs, explicit session keys, and HostStore-verified entity/session IDs in prose.
  out = enhanceProseOutsideTags(out, idx);

  // 4. Mark entity chips positioned flush at the start of a block/line so CSS drops their leading inline margin.
  if (out.includes("inline-material")) {
    out = out.replace(
      /(^|<(?:p|li|br\s*\/?|h[1-6]|td|th|blockquote|div)(?:\s[^>]*)?>)((?:\s|<(?:strong|b|em|i|del|s|mark)(?:\s[^>]*)?>)*)(<a\b[^>]*\bclass=")([^"]*\binline-material\b[^"]*)(")/gi,
      (full, boundary: string, prefix: string, open: string, cls: string, close: string) =>
        cls.includes("is-leading") ? full : `${boundary}${prefix}${open}${cls} is-leading${close}`,
    );
    // An inline-flex chip is an atomic line break opportunity. Keep its trailing punctuation with it.
    out = out.replace(
      /(<a\b[^>]*\bdata-ramulus-href="[^"]+"[^>]*>(?:[^<]|<(?!\/a>))*<\/a>)([。，、；：！？,.!?;:])/gi,
      '<span class="im-tail">$1$2</span>',
    );
  }

  return out;
}

const PLAIN_CELL_TEXT_RE = /^[\p{L}\p{M}\p{N} ,%()+/]+$/u;

function renderInlineCellHtml(
  raw: string,
  allowFileLinks: boolean,
  knownFiles?: ReadonlySet<string> | null,
  fileCtx?: InlineFileContext,
  entityIndex?: RamulusEntityIndex | null,
  renderMath = true,
): string {
  if (!raw) return "";
  // Common labels and counts contain no HTML syntax, GFM autolinks, or entity IDs.
  if (PLAIN_CELL_TEXT_RE.test(raw)) return raw;
  const mathTag = renderMath ? (isKatexLoaded() ? "m1" : "m0") : "m-";
  const cacheKey = `${allowFileLinks ? "1" : "0"}:${mathTag}:${knownFilesTag(knownFiles)}:${fileContextTag(fileCtx)}:${entityTagForRaw(raw, entityIndex)}\0${raw}`;
  const cached = cellHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const { html, pendingMath } = withInlineMathHydration(
    renderMath,
    () => marked.parseInline(raw) as string,
    (rawHtml) =>
      enhanceRenderedHtml(sanitizeInlineMarkdownHtml(rawHtml), allowFileLinks, knownFiles, fileCtx, entityIndex),
  );
  if (renderMath && !pendingMath) cellHtmlCache.set(cacheKey, html);
  return html;
}

function renderTokenHtml(
  token: Token,
  links: MarkdownLinks,
  linksKey: string,
  allowFileLinks: boolean,
  knownFiles?: ReadonlySet<string> | null,
  fileCtx?: InlineFileContext,
  cacheable = true,
  entityIndex?: RamulusEntityIndex | null,
  renderMath = true,
): string {
  const filesTag = knownFilesTag(knownFiles);
  const ctxTag = fileContextTag(fileCtx);
  const entTag = entityTagForRaw(token.raw, entityIndex);
  const mathTag = renderMath ? (isKatexLoaded() ? "m1" : "m0") : "m-";
  const cacheKey = `${allowFileLinks ? "1" : "0"}:${mathTag}:${filesTag}:${ctxTag}:${entTag}\0${linksKey}\0${token.raw}`;
  const cached = blockHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const list = Object.assign([token], { links });
  const { html, pendingMath } = withInlineMathHydration(
    renderMath,
    () => marked.parser(list),
    (rawHtml) => enhanceRenderedHtml(sanitizeMarkdownHtml(rawHtml), allowFileLinks, knownFiles, fileCtx, entityIndex),
  );
  if (cacheable && !pendingMath) blockHtmlCache.set(cacheKey, html);
  return html;
}

function isInkSpan(node: Node): node is HTMLSpanElement {
  return (
    node.nodeType === 1 && (node as Element).tagName === "SPAN" && (node as Element).classList.contains("stream-ink")
  );
}

function isTextOrInk(node: Node): boolean {
  return node.nodeType === 3 || isInkSpan(node);
}

function createInkSpan(doc: Document, delta: string): HTMLSpanElement {
  const span = doc.createElement("span");
  span.className = "stream-ink";
  inkStartedAt.set(span, Date.now());
  span.textContent = delta;
  span.addEventListener(
    "animationend",
    (ev) => {
      if (ev.target === span) inkStartedAt.delete(span);
    },
    { once: true },
  );
  return span;
}

function markInkElement(el: Element): void {
  el.classList.add("stream-ink-el");
  const onEnd = (ev: Event) => {
    if (ev.target !== el) return;
    el.removeEventListener("animationend", onEnd);
    el.classList.remove("stream-ink-el");
  };
  el.addEventListener("animationend", onEnd);
}

function hasActiveSelectionIn(node: Node): boolean {
  const sel = node.ownerDocument?.defaultView?.getSelection?.();
  if (!sel) return false;
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (!range.collapsed && range.intersectsNode(node)) return true;
  }
  return false;
}

/** Collapses settled or excess `.stream-ink` spans in a contiguous run back into a base Text node. */
function compactTextRun(parent: Node, run: Node[], forceSettled = false): Node[] {
  const out = run.slice();
  const doc = parent.ownerDocument ?? document;
  const now = Date.now();
  let selActive: boolean | undefined;
  let inkCount = 0;
  for (const n of out) {
    if (isInkSpan(n)) inkCount++;
  }

  let i = 0;
  while (i < out.length) {
    const node = out[i] as Node;
    if (!isInkSpan(node)) {
      i++;
      continue;
    }
    const bornAt = inkStartedAt.get(node);
    const isSettled =
      forceSettled || bornAt === undefined || node.dataset.settled === "1" || now - bornAt >= INK_SETTLE_FALLBACK_MS;
    if (!isSettled && inkCount <= MAX_LIVE_INK_SPANS) {
      i++;
      continue;
    }
    // Selection queries can force layout. Only inspect it when this run has
    // a span to compact, before changing the first node in the run.
    selActive ??= hasActiveSelectionIn(parent);
    // Even when a long paragraph exceeds the normal ink budget, never
    // detach a node holding a native selection endpoint.
    if (selActive && (inkCount <= MAX_LIVE_INK_SPANS || hasActiveSelectionIn(node))) {
      i++;
      continue;
    }
    const text = node.textContent ?? "";
    const prev = i > 0 ? out[i - 1] : null;
    if (prev && prev.nodeType === 3) {
      (prev as Text).appendData(text);
      parent.removeChild(node);
      out.splice(i, 1);
    } else {
      const replacement = doc.createTextNode(text);
      parent.replaceChild(replacement, node);
      out[i] = replacement;
      i++;
    }
    inkCount--;
  }
  return out;
}

/** Gently consolidates settled `.stream-ink` spans across a finished block without disturbing text selection. */
function flattenSettledInkTree(root: Node): void {
  if (hasActiveSelectionIn(root)) return;
  let run: Node[] = [];
  const flushRun = () => {
    if (run.length > 0) {
      compactTextRun(root, run, true);
      run = [];
    }
  };
  for (const child of Array.from(root.childNodes)) {
    if (isTextOrInk(child)) {
      run.push(child);
    } else {
      flushRun();
      if (child.nodeType === 1) flattenSettledInkTree(child);
    }
  }
  flushRun();
}

function syncAttributes(target: Element, source: Element) {
  for (const attr of Array.from(target.attributes)) {
    if (attr.name === "class") continue;
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  }
  for (const attr of Array.from(source.attributes)) {
    if (attr.name === "class") continue;
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  }
  const sourceCls = source.getAttribute("class") ?? "";
  const keepInkEl = target.classList.contains("stream-ink-el");
  const nextCls = keepInkEl ? (sourceCls ? `${sourceCls} stream-ink-el` : "stream-ink-el") : sourceCls;
  if ((target.getAttribute("class") ?? "") !== nextCls) {
    if (nextCls) target.setAttribute("class", nextCls);
    else target.removeAttribute("class");
  }
}

// Compare the sanitized output, never the raw Markdown. For a literal
// paragraph append we can keep the entire formatted prefix and any selection
// intact without parsing a second HTML tree or walking all its descendants.
export function appendParagraphText(host: HTMLElement, previous: string, html: string, animate: boolean): boolean {
  const end = "</p>\n";
  if (html.length <= previous.length || !previous.endsWith(end) || !html.endsWith(end)) return false;
  const prefix = previous.slice(0, -end.length);
  if (!html.startsWith(prefix)) return false;
  const delta = html.slice(prefix.length, -end.length);
  if (/[<&\r]/.test(delta)) return false;
  const paragraph = host.firstElementChild;
  if (host.childElementCount !== 1 || paragraph?.tagName !== "P") return false;

  const last = paragraph.lastChild;
  const start = last && animate ? inkStartedAt.get(last) : undefined;
  if (start !== undefined && last && isInkSpan(last) && last.dataset.settled !== "1") {
    const age = Date.now() - start;
    const text = last.firstChild;
    // Keep the existing Text (including any selection endpoints) alive.
    if (age >= 0 && age < INK_JOIN_MS && text?.nodeType === 3 && text === last.lastChild) {
      (text as Text).appendData(delta);
      return true;
    }
  }
  const run: Node[] = [];
  for (let node = paragraph.lastChild; node && isTextOrInk(node); node = node.previousSibling) run.push(node);
  if (run.length) compactTextRun(paragraph, run.reverse());
  appendTextSlice(paragraph, paragraph.lastChild, delta, animate);
  return true;
}

function appendTextSlice(parent: Node, last: Node | null, delta: string, animate: boolean) {
  const doc = parent.ownerDocument ?? document;
  if (animate && /\S/.test(delta)) parent.insertBefore(createInkSpan(doc, delta), last?.nextSibling ?? null);
  else if (last?.nodeType === 3) (last as Text).appendData(delta);
  else parent.insertBefore(doc.createTextNode(delta), last?.nextSibling ?? null);
}

/**
 * Reconciles `targetParent` to match sanitized `sourceParent` while keeping existing DOM nodes alive
 * and wrapping newly appended trailing text slices in `.stream-ink` for soft ink-dissolve motion.
 */
export function morphStreamingTree(targetParent: Node, sourceParent: Node, animate: boolean): void {
  // A parser correction can split a single text run into several siblings
  // (e.g. closing a link after a prefix). From that point their slot indices
  // no longer identify new content. Resume ink on the next append.
  let animateInk = animate;
  const doc = targetParent.ownerDocument ?? document;
  const sourceChildren = Array.from(sourceParent.childNodes);

  type Slot = { kind: "text"; nodes: Node[] } | { kind: "el"; node: Element } | { kind: "other"; node: Node };
  const slots: Slot[] = [];
  for (const child of Array.from(targetParent.childNodes)) {
    if (isTextOrInk(child)) {
      const prev = slots[slots.length - 1];
      if (prev?.kind === "text") prev.nodes.push(child);
      else slots.push({ kind: "text", nodes: [child] });
    } else if (child.nodeType === 1) {
      slots.push({ kind: "el", node: child as Element });
    } else {
      slots.push({ kind: "other", node: child });
    }
  }

  let slotIdx = 0;

  const insertBeforeAnchor = (node: Node, afterSlotIndex: number) => {
    const nextSlot = slots[afterSlotIndex];
    const anchor = !nextSlot ? null : nextSlot.kind === "text" ? (nextSlot.nodes[0] ?? null) : nextSlot.node;
    targetParent.insertBefore(node, anchor);
  };

  for (const src of sourceChildren) {
    const slot = slots[slotIdx];

    if (src.nodeType === 3) {
      const nextText = src.textContent ?? "";
      if (slot?.kind === "text") {
        const compacted = compactTextRun(targetParent, slot.nodes);
        slot.nodes = compacted;
        const prevText = compacted.map((n) => n.textContent ?? "").join("");
        if (nextText !== prevText) {
          if (nextText.startsWith(prevText)) {
            appendTextSlice(targetParent, compacted.at(-1) ?? null, nextText.slice(prevText.length), animateInk);
          } else if (animateInk && !/\S/.test(prevText) && /\S/.test(nextText)) {
            const fresh = createInkSpan(doc, nextText);
            targetParent.insertBefore(fresh, compacted[0] ?? null);
            for (const old of compacted) targetParent.removeChild(old);
            slot.nodes = [fresh];
          } else if (
            animateInk &&
            prevText.endsWith("\n") &&
            nextText.endsWith("\n") &&
            nextText.length > prevText.length &&
            nextText.slice(0, -1).startsWith(prevText.slice(0, -1))
          ) {
            const delta = nextText.slice(prevText.length - 1, -1);
            const last = compacted[compacted.length - 1] as Node;
            if (last.textContent?.endsWith("\n")) {
              last.textContent = last.textContent.slice(0, -1);
            }
            const nodeToInsert = /\S/.test(delta) ? createInkSpan(doc, delta) : doc.createTextNode(delta);
            const trailingNl = doc.createTextNode("\n");
            targetParent.insertBefore(nodeToInsert, last.nextSibling);
            targetParent.insertBefore(trailingNl, nodeToInsert.nextSibling);
            compacted.push(nodeToInsert, trailingNl);
          } else {
            animateInk = false;
            const fresh = doc.createTextNode(nextText);
            targetParent.insertBefore(fresh, compacted[0] ?? null);
            for (const old of compacted) targetParent.removeChild(old);
            slot.nodes = [fresh];
          }
        }
        slotIdx++;
        continue;
      }

      if (slot) animateInk = false;
      const fresh = animateInk && /\S/.test(nextText) ? createInkSpan(doc, nextText) : doc.createTextNode(nextText);
      if (slot) {
        targetParent.replaceChild(fresh, slot.node);
        slotIdx++;
      } else {
        targetParent.appendChild(fresh);
      }
      continue;
    }

    if (src.nodeType === 1) {
      const srcEl = src as Element;
      if (slot?.kind === "el" && slot.node.tagName === srcEl.tagName) {
        syncAttributes(slot.node, srcEl);
        // An inline element already fading in must not fade its children a second time.
        morphStreamingTree(slot.node, srcEl, animateInk && !slot.node.classList.contains("stream-ink-el"));
        slotIdx++;
        continue;
      }

      const imported = doc.importNode(srcEl, true);
      if (slot) animateInk = false;
      if (animateInk) {
        markInkElement(imported as Element);
      }
      if (slot) {
        const firstNode = slot.kind === "text" ? (slot.nodes[0] as Node) : slot.node;
        targetParent.insertBefore(imported, firstNode);
        if (slot.kind === "text") {
          for (const old of slot.nodes) targetParent.removeChild(old);
        } else {
          targetParent.removeChild(slot.node);
        }
        slotIdx++;
      } else {
        insertBeforeAnchor(imported, slotIdx);
      }
      continue;
    }

    const imported = doc.importNode(src, true);
    if (slot) {
      const firstNode = slot.kind === "text" ? (slot.nodes[0] as Node) : slot.node;
      targetParent.insertBefore(imported, firstNode);
      if (slot.kind === "text") {
        for (const old of slot.nodes) targetParent.removeChild(old);
      } else {
        targetParent.removeChild(slot.node);
      }
      slotIdx++;
    } else {
      targetParent.appendChild(imported);
    }
  }

  for (let i = slotIdx; i < slots.length; i++) {
    const leftover = slots[i] as Slot;
    if (leftover.kind === "text") {
      for (const old of leftover.nodes) targetParent.removeChild(old);
    } else {
      targetParent.removeChild(leftover.node);
    }
  }
}

/**
 * Unified Markdown block: preserves its DOM host across `streaming: true -> false`
 * transitions (including inline KaTeX math hydration) so there is zero flash and active text selection is never lost.
 */
const UnifiedHtmlBlock = memo(
  function UnifiedHtmlBlock({
    token,
    links,
    linksKey,
    enter,
    isLiveTail,
    instant,
    katexReady,
    allowFileLinks,
    knownFiles,
    fileCtx,
    entityIndex,
  }: {
    raw: string;
    token: Token;
    links: MarkdownLinks;
    linksKey: string;
    enter: boolean;
    isLiveTail: boolean;
    instant: boolean;
    katexReady: boolean;
    allowFileLinks: boolean;
    knownFiles?: ReadonlySet<string> | null | undefined;
    fileCtx?: InlineFileContext | undefined;
    entityIndex?: RamulusEntityIndex | null | undefined;
  }) {
    const hostRef = useRef<HTMLDivElement>(null);
    const prevHtmlRef = useRef<string | null>(null);
    const wasLiveTailRef = useRef(isLiveTail);
    const needsInkFlattenRef = useRef(isLiveTail);
    if (isLiveTail) {
      wasLiveTailRef.current = true;
      needsInkFlattenRef.current = true;
    }
    const enterOnce = useRef(enter);
    if (instant) enterOnce.current = false;

    // Include `katexReady` in deps so inline math smoothly morphs from fallback to KaTeX once loaded.
    const html = useMemo(() => {
      void katexReady;
      return renderTokenHtml(
        token,
        links,
        linksKey,
        allowFileLinks,
        knownFiles,
        fileCtx,
        !isLiveTail,
        entityIndex,
        !isLiveTail,
      );
    }, [allowFileLinks, entityIndex, fileCtx, isLiveTail, katexReady, knownFiles, links, linksKey, token]);

    useLayoutEffect(() => {
      const host = hostRef.current;
      if (!host) return;
      if (instant && needsInkFlattenRef.current) {
        // The shell pauses CSS animations on hidden surfaces. Retire the
        // interrupted ink in place, including text covered by a selection.
        for (const span of host.querySelectorAll<HTMLElement>(".stream-ink")) {
          span.dataset.settled = "1";
          span.style.animation = "none";
        }
        for (const el of host.querySelectorAll(".stream-ink-el")) el.classList.remove("stream-ink-el");
      }
      if (prevHtmlRef.current === html) {
        if (!isLiveTail) wasLiveTailRef.current = false;
        return;
      }
      // Keep animated ink morphing ONLY while live or on the immediate `isLiveTail: true -> false` handoff.
      // Subsequent post-stream hydration (`knownFiles` / `entityIndex` / KaTeX) morphs silently (`animateInk = false`)
      // to preserve DOM stability and active text selection without blinking settled prose out to opacity: 0.
      const animateInk = !instant && (isLiveTail || wasLiveTailRef.current);
      if (!isLiveTail) wasLiveTailRef.current = false;
      if (prevHtmlRef.current === null) {
        host.innerHTML = html;
      } else if (!appendParagraphText(host, prevHtmlRef.current, html, animateInk)) {
        const tpl = host.ownerDocument.createElement("template");
        tpl.innerHTML = html;
        morphStreamingTree(host, tpl.content, animateInk);
      }
      prevHtmlRef.current = html;
    }, [html, instant, isLiveTail]);

    useEffect(() => {
      if (isLiveTail || !needsInkFlattenRef.current || !html) return;
      const host = hostRef.current;
      if (!host) return;
      const timer = setTimeout(() => {
        if (hostRef.current === host) {
          flattenSettledInkTree(host);
          needsInkFlattenRef.current = false;
        }
      }, INK_SETTLE_FALLBACK_MS + 40);
      return () => clearTimeout(timer);
    }, [html, isLiveTail]);

    const cls = `md-block${isLiveTail ? " md-tail" : ""}${enterOnce.current ? " md-block-enter" : ""}`;
    const isHeading = token.type === "heading" && (token as Tokens.Heading).depth <= 4;
    const flowingText = isLiveTail && (token.type === "paragraph" || token.type === "list" || token.type === "text");
    return (
      <div
        ref={hostRef}
        className={cls}
        data-heading={isHeading ? "true" : undefined}
        data-flow-text={flowingText || undefined}
      />
    );
  },
  (prev, next) =>
    prev.raw === next.raw &&
    prev.linksKey === next.linksKey &&
    prev.isLiveTail === next.isLiveTail &&
    prev.instant === next.instant &&
    prev.katexReady === next.katexReady &&
    prev.allowFileLinks === next.allowFileLinks &&
    prev.knownFiles === next.knownFiles &&
    prev.fileCtx === next.fileCtx &&
    (prev.entityIndex === next.entityIndex ||
      entityTagForRaw(prev.raw, prev.entityIndex) === entityTagForRaw(next.raw, next.entityIndex)),
);

const MarkdownImageBlock = memo(
  function MarkdownImageBlock({
    items,
    workspaceId,
    workspacePath,
    workspaces,
    hostScopeId,
    onOpenFile,
    enter,
  }: {
    items: readonly ExtractedImageRef[];
    workspaceId?: string | undefined;
    workspacePath?: string | null | undefined;
    workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
    hostScopeId?: string | undefined;
    onOpenFile?: ((path: string, workspaceId?: string) => void) | undefined;
    enter: boolean;
  }) {
    const enterOnce = useRef(enter).current;
    const sources = useMemo(() => {
      const out: InlineImageSource[] = [];
      for (const item of items) {
        const src = classifyImageHref(
          item.href,
          item.alt,
          workspaceId,
          workspacePath,
          workspaces,
          onOpenFile,
          hostScopeId,
        );
        if (src) out.push(src);
      }
      return out;
    }, [hostScopeId, items, onOpenFile, workspaceId, workspacePath, workspaces]);
    const first = sources[0];
    if (!first) return null;
    return (
      <div className={enterOnce ? "md-block md-block-enter" : "md-block"}>
        {sources.length === 1 ? <InlineImage source={first} /> : <ImageGallery sources={sources} />}
      </div>
    );
  },
  (prev, next) =>
    prev.workspaceId === next.workspaceId &&
    prev.workspacePath === next.workspacePath &&
    prev.workspaces === next.workspaces &&
    prev.hostScopeId === next.hostScopeId &&
    prev.onOpenFile === next.onOpenFile &&
    prev.items.length === next.items.length &&
    prev.items.every((it, i) => it.href === next.items[i]?.href && it.alt === next.items[i]?.alt),
);

const MarkdownMixedImageParagraph = memo(
  function MarkdownMixedImageParagraph({
    segments,
    links,
    workspaceId,
    workspacePath,
    workspaces,
    hostScopeId,
    allowFileLinks,
    knownFiles,
    fileCtx,
    entityIndex,
    onOpenFile,
    enter,
    katexReady,
  }: {
    segments: readonly ParagraphImageSegment[];
    links: MarkdownLinks;
    workspaceId?: string | undefined;
    workspacePath?: string | null | undefined;
    workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
    hostScopeId?: string | undefined;
    allowFileLinks: boolean;
    knownFiles?: ReadonlySet<string> | null | undefined;
    fileCtx?: InlineFileContext | undefined;
    entityIndex?: RamulusEntityIndex | null | undefined;
    onOpenFile?: ((path: string, workspaceId?: string) => void) | undefined;
    enter: boolean;
    katexReady: boolean;
  }) {
    void katexReady;
    const enterOnce = useRef(enter).current;
    const seen = new Map<string, number>();
    return (
      <div className={enterOnce ? "md-block md-block-enter" : "md-block"}>
        {segments.map((seg) => {
          if (seg.kind === "images") {
            const sources = seg.items
              .map((it) =>
                classifyImageHref(it.href, it.alt, workspaceId, workspacePath, workspaces, onOpenFile, hostScopeId),
              )
              .filter((s): s is InlineImageSource => s !== null);
            const first = sources[0];
            if (!first) return null;
            const base = `images:${seg.items
              .map((it) => it.href)
              .join("|")
              .slice(0, 128)}`;
            const occ = (seen.get(base) ?? 0) + 1;
            seen.set(base, occ);
            const segKey = `${base}#${occ}`;
            return sources.length === 1 ? (
              <InlineImage key={segKey} source={first} />
            ) : (
              <ImageGallery key={segKey} sources={sources} />
            );
          }
          const rawText = seg.tokens.map((t) => t.raw).join("");
          const syntheticPara: Tokens.Paragraph = {
            type: "paragraph",
            raw: rawText,
            text: rawText,
            tokens: seg.tokens,
          };
          const { html } = withInlineMathHydration(
            true,
            () => marked.parser(Object.assign([syntheticPara], { links })),
            (rawHtml) =>
              enhanceRenderedHtml(sanitizeMarkdownHtml(rawHtml), allowFileLinks, knownFiles, fileCtx, entityIndex),
          );
          if (!html.trim()) return null;
          const base = `text:${rawText.slice(0, 64)}`;
          const occ = (seen.get(base) ?? 0) + 1;
          seen.set(base, occ);
          return (
            <div
              key={`${base}#${occ}`}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized markdown paragraph segment
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        })}
      </div>
    );
  },
  (prev, next) =>
    prev.segments === next.segments &&
    prev.links === next.links &&
    prev.workspaceId === next.workspaceId &&
    prev.workspacePath === next.workspacePath &&
    prev.workspaces === next.workspaces &&
    prev.hostScopeId === next.hostScopeId &&
    prev.allowFileLinks === next.allowFileLinks &&
    prev.knownFiles === next.knownFiles &&
    prev.fileCtx === next.fileCtx &&
    prev.onOpenFile === next.onOpenFile &&
    prev.enter === next.enter &&
    prev.katexReady === next.katexReady &&
    prev.entityIndex?.tag === next.entityIndex?.tag,
);

/** Latches entrance animation class at mount so subsequent streaming frames never abort it mid-flight. */
function StableMdBlock({ enter, children }: { enter: boolean; children: ReactNode }) {
  const enterOnce = useRef(enter).current;
  return <div className={enterOnce ? "md-block md-block-enter" : "md-block"}>{children}</div>;
}

interface BlockOptions {
  instant: boolean;
  fileCtx: InlineFileContext | undefined;
  entityIndex: RamulusEntityIndex | null | undefined;
  agentId: string | undefined;
  companionId: string | undefined;
  knownFiles: ReadonlySet<string> | null | undefined;
  allowFileLinks: boolean;
  onOpenFile: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onOpenDiff: ((path: string) => void) | undefined;
  onFillComposer: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  onSendComposer: ((text: string) => void) | undefined;
  onRamulusLink: ((href: string) => void) | undefined;
  onCopy: ((text: string) => void) | undefined;
  openRichBlobLightbox: ((blob: Blob, name: string) => void) | undefined;
  openImageFile: ((path: string, workspaceId?: string) => void) | undefined;
}

const MarkdownBlock = memo(
  function MarkdownBlock({
    block,
    blockIndex,
    links,
    linksKey,
    isBlockStreaming,
    fenceClosed,
    enter,
    options,
  }: {
    block: MarkdownBlockToken;
    blockIndex: number;
    links: MarkdownLinks;
    linksKey: string;
    isBlockStreaming: boolean;
    fenceClosed: boolean;
    enter: boolean;
    options: BlockOptions;
  }) {
    const {
      fileCtx,
      entityIndex,
      agentId,
      companionId,
      knownFiles,
      allowFileLinks,
      onOpenFile,
      onOpenDiff,
      onFillComposer,
      onSendComposer,
      onRamulusLink,
      onCopy,
      openRichBlobLightbox,
      openImageFile,
    } = options;
    const { workspaceId, workspacePath, workspaces, hostScopeId } = fileCtx ?? {};
    const token = block.token;
    const blockHasInlineMath = useMemo(
      () => !isBlockStreaming && token.type !== "code" && tokenHasInlineMath(token),
      [isBlockStreaming, token],
    );
    const katexReady = useKatexReady(blockHasInlineMath);
    const renderTableCellHtml = useCallback(
      (raw: string) => {
        void katexReady;
        return renderInlineCellHtml(raw, allowFileLinks, knownFiles, fileCtx, entityIndex, !isBlockStreaming);
      },
      [allowFileLinks, entityIndex, fileCtx, isBlockStreaming, katexReady, knownFiles],
    );
    const requestFiles = useContext(WorkspaceFileLookupContext);
    useEffect(() => {
      if (requestFiles && onOpenFile && mayNeedWorkspaceFiles(block)) requestFiles();
    }, [block, onOpenFile, requestFiles]);

    // A visual fence settles immediately as soon as its real closing fence arrives, even if trailing prose is still streaming.
    const isVisualStreaming = isBlockStreaming && !fenceClosed;

    const inlineGenuiSpec = useMemo(() => {
      if (token.type !== "code") return null;
      const codeTok = token as Tokens.Code;
      const langRaw = (codeTok.lang ?? "").trim();
      const meta = parseGenuiFenceHeader(langRaw);
      if (!meta) return null;
      const html = codeTok.text;
      if (!isVisualStreaming && (!html.trim() || !isGenuiHtmlWithinLimit(html))) return null;
      const resolvedTitle = meta.title ?? inferGenuiTitleFromHtml(html) ?? undefined;
      // Keep a position-stable ID while streaming so InlineGenui never tears down its persistent shell on every chunk.
      const inlineId = isVisualStreaming
        ? `inline_genui_stream_${blockIndex}`
        : `inline_genui_${fnv1aHex(`${langRaw}\0${html}`)}`;
      const directive: GenuiDirective = {
        id: inlineId,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(meta.height !== undefined ? { height: meta.height } : {}),
      };
      const documentOverride: GenuiSurfaceDocument | undefined = isVisualStreaming
        ? undefined
        : {
            id: inlineId,
            ownerKind: companionId ? "companion" : "agent",
            ownerId: companionId ?? agentId ?? "inline",
            workspaceId: workspaceId ?? null,
            turnId: null,
            title: resolvedTitle ?? "Interactive view",
            summary: meta.summary ?? null,
            kind: meta.kind,
            libs: meta.libs,
            heightHint: meta.height ?? null,
            sha256: inlineId,
            sizeBytes: html.length,
            createdAt: 0,
            ref: "",
            html,
          };
      return {
        directive,
        documentOverride,
        streamingHtml: isVisualStreaming ? html : undefined,
        streamingLibs: meta.libs,
        streamingMeta: isVisualStreaming ? { kind: meta.kind, bytes: html.length } : undefined,
      };
    }, [agentId, blockIndex, isVisualStreaming, companionId, token, workspaceId]);

    if (token.type === "genuiDirective") {
      const directive =
        (token as Token & { directive?: GenuiDirective }).directive ?? parseGenuiDirectiveLine(block.raw);
      if (directive) {
        return (
          <StableMdBlock enter={enter}>
            <Suspense
              fallback={
                <div
                  className="genui-shell is-loading"
                  style={{ minHeight: `${Math.min(directive.height ?? 180, 320)}px` }}
                  aria-busy="true"
                />
              }
            >
              <LazyInlineGenui
                directive={directive}
                agentId={agentId}
                companionId={companionId}
                hostScopeId={hostScopeId}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                workspaces={workspaces}
                knownFiles={knownFiles}
                onOpenFile={onOpenFile}
                onOpenDiff={onOpenDiff}
                onFillComposer={onFillComposer}
                onSendComposer={onSendComposer}
                onOpenRamulusUri={onRamulusLink}
                onCopy={onCopy}
                onOpenLightbox={openRichBlobLightbox}
              />
            </Suspense>
          </StableMdBlock>
        );
      }
    }

    if (token.type === "visualizationReference") {
      return (
        <StableMdBlock enter={enter}>
          <VisualizationReference
            raw={block.raw}
            streaming={isBlockStreaming}
            workspaceId={workspaceId}
            workspacePath={workspacePath}
            workspaces={workspaces}
          />
        </StableMdBlock>
      );
    }

    // 1. Fenced code block dispatch: Inline GenUI / Mermaid / HTML & SVG / Math / Lezer CodeBlock
    if (token.type === "code") {
      if (inlineGenuiSpec) {
        return (
          <StableMdBlock enter={enter}>
            <Suspense
              fallback={
                <div
                  className="genui-shell is-loading"
                  style={{ minHeight: `${Math.min(inlineGenuiSpec.directive.height ?? 180, 320)}px` }}
                  aria-busy="true"
                />
              }
            >
              <LazyInlineGenui
                directive={inlineGenuiSpec.directive}
                streaming={isVisualStreaming}
                streamingHtml={inlineGenuiSpec.streamingHtml}
                streamingLibs={inlineGenuiSpec.streamingLibs}
                streamingMeta={inlineGenuiSpec.streamingMeta}
                fenceClosed={fenceClosed}
                documentOverride={inlineGenuiSpec.documentOverride}
                agentId={agentId}
                companionId={companionId}
                hostScopeId={hostScopeId}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                workspaces={workspaces}
                knownFiles={knownFiles}
                onOpenFile={onOpenFile}
                onOpenDiff={onOpenDiff}
                onFillComposer={onFillComposer}
                onSendComposer={onSendComposer}
                onOpenRamulusUri={onRamulusLink}
                onCopy={onCopy}
                onOpenLightbox={openRichBlobLightbox}
              />
            </Suspense>
          </StableMdBlock>
        );
      }
      const codeTok = token as Tokens.Code;
      const langRaw = (codeTok.lang ?? "").trim();
      const langId = langRaw.toLowerCase().split(/[\s:]/, 1)[0] ?? "";
      if (langId === "mermaid") {
        return (
          <StableMdBlock enter={enter}>
            {isBlockStreaming ? (
              <CodeBlock code={codeTok.text} lang={langRaw} streaming onCopy={onCopy} />
            ) : (
              <MermaidDiagram code={codeTok.text} onCopy={onCopy} onOpenLightbox={openRichBlobLightbox} />
            )}
          </StableMdBlock>
        );
      }
      if (langId === "math" || langId === "latex" || langId === "tex") {
        return (
          <StableMdBlock enter={enter}>
            {isBlockStreaming ? (
              <CodeBlock code={codeTok.text} lang={langRaw} streaming onCopy={onCopy} />
            ) : (
              <InlineMath tex={codeTok.text} displayMode onCopy={onCopy} />
            )}
          </StableMdBlock>
        );
      }
      if (isRenderableHtmlFence(langRaw, codeTok.text) || isRenderableReactFence(langRaw, codeTok.text)) {
        return (
          <StableMdBlock enter={enter}>
            <Suspense
              fallback={
                <CodeBlock code={codeTok.text} lang={langRaw || "html"} streaming={isVisualStreaming} onCopy={onCopy} />
              }
            >
              <LazyInlineHtmlCard
                code={codeTok.text}
                lang={langRaw || "html"}
                streaming={isVisualStreaming}
                fenceClosed={fenceClosed}
                onFillComposer={onFillComposer}
                onCopy={onCopy}
                onOpenLightbox={openRichBlobLightbox}
              />
            </Suspense>
          </StableMdBlock>
        );
      }
      return (
        <StableMdBlock enter={enter}>
          <CodeBlock code={codeTok.text} lang={langRaw} streaming={isBlockStreaming} onCopy={onCopy} />
        </StableMdBlock>
      );
    }

    // 2. Display math (`$...$` / `\[...\]`) & Markdown images (standalone, gallery, or mixed paragraph)
    if (token.type === "paragraph" && !isBlockStreaming) {
      const displayMath = extractBlockMath(block.raw);
      if (displayMath) {
        return (
          <StableMdBlock enter={enter}>
            <InlineMath tex={displayMath} displayMode onCopy={onCopy} />
          </StableMdBlock>
        );
      }
      const embeddedMath = splitEmbeddedDisplayMath(block.raw);
      if (embeddedMath) {
        const seen = new Map<string, number>();
        return (
          <StableMdBlock enter={enter}>
            {embeddedMath.map((seg) => {
              const base = `${seg.kind}:${seg.value.slice(0, 64)}`;
              const occ = (seen.get(base) ?? 0) + 1;
              seen.set(base, occ);
              const segKey = `${base}#${occ}`;
              return seg.kind === "math" ? (
                <InlineMath key={segKey} tex={seg.value} displayMode onCopy={onCopy} />
              ) : (
                <div
                  key={segKey}
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized prose segment beside display math
                  dangerouslySetInnerHTML={{
                    __html: withInlineMathHydration(
                      true,
                      () => parseMarkdown(seg.value),
                      (rawHtml) =>
                        enhanceRenderedHtml(
                          sanitizeMarkdownHtml(rawHtml),
                          allowFileLinks,
                          knownFiles,
                          fileCtx,
                          entityIndex,
                        ),
                    ).html,
                  }}
                />
              );
            })}
          </StableMdBlock>
        );
      }
      const imgSegs = extractParagraphImageSegments(token, workspaceId, workspacePath, workspaces);
      if (imgSegs) {
        if (imgSegs.pureImages && imgSegs.segments.length === 1 && imgSegs.segments[0]?.kind === "images") {
          return (
            <MarkdownImageBlock
              items={imgSegs.segments[0].items}
              workspaceId={workspaceId}
              workspacePath={workspacePath}
              workspaces={workspaces}
              hostScopeId={hostScopeId}
              onOpenFile={openImageFile}
              enter={enter}
            />
          );
        }
        return (
          <MarkdownMixedImageParagraph
            segments={imgSegs.segments}
            links={links}
            workspaceId={workspaceId}
            workspacePath={workspacePath}
            workspaces={workspaces}
            hostScopeId={hostScopeId}
            allowFileLinks={allowFileLinks}
            knownFiles={knownFiles}
            fileCtx={fileCtx}
            entityIndex={entityIndex}
            onOpenFile={openImageFile}
            enter={enter}
            katexReady={blockHasInlineMath ? katexReady : false}
          />
        );
      }
    }

    // 3. GitHub Alert callout blockquotes (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`)
    if (token.type === "blockquote") {
      void katexReady;
      const alert = parseAlertBlockquote(
        token as Tokens.Blockquote,
        links,
        linksKey,
        allowFileLinks,
        knownFiles,
        fileCtx,
        !isBlockStreaming,
        entityIndex,
        !isBlockStreaming,
      );
      if (alert) {
        return (
          <StableMdBlock enter={enter}>
            <div className={`md-alert is-${alert.kind}`}>
              <div className="md-alert-title">{alert.title}</div>
              <div
                className="md-alert-body"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized alert body html
                dangerouslySetInnerHTML={{ __html: alert.bodyHtml }}
              />
            </div>
          </StableMdBlock>
        );
      }
    }

    // 4. Scrollable GFM table with Markdown & TSV copy
    if (token.type === "table") {
      return (
        <StableMdBlock enter={enter}>
          <RichTable token={token as Tokens.Table} renderCellHtml={renderTableCellHtml} onCopy={onCopy} />
        </StableMdBlock>
      );
    }

    // 5. Unified HTML block (never unmounts on streaming -> static!)
    return (
      <UnifiedHtmlBlock
        raw={block.raw}
        token={token}
        links={links}
        linksKey={linksKey}
        enter={enter}
        isLiveTail={isBlockStreaming}
        instant={options.instant}
        katexReady={blockHasInlineMath ? katexReady : false}
        allowFileLinks={allowFileLinks}
        knownFiles={knownFiles}
        fileCtx={fileCtx}
        entityIndex={entityIndex}
      />
    );
  },
  (prev, next) =>
    prev.options === next.options &&
    prev.blockIndex === next.blockIndex &&
    prev.isBlockStreaming === next.isBlockStreaming &&
    prev.fenceClosed === next.fenceClosed &&
    prev.linksKey === next.linksKey &&
    prev.block === next.block &&
    prev.enter === next.enter,
);

interface MarkdownProps {
  /** Message-local media for static replies. Keep unmatched items in a final gallery. */
  media?: MarkdownMedia | undefined;
  text: string;
  cls?: string;
  streaming?: boolean;
  renderVisualizations?: boolean;
  /** When true on a newly arrived live stream, also gently dissolves the initial block on mount. */
  animateInitial?: boolean | undefined;
  workspaceId?: string | undefined;
  /** Optional local filesystem root of the active workspace so workspace-internal absolute / `file://` image paths resolve cleanly. */
  workspacePath?: string | null | undefined;
  /** Optional same-Host workspace candidates for resolving cross-worktree / cross-workspace links and images. */
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  /** Active Agent ID for scoping `::genui{...}` surface reads across multi-Host & fork ancestry. */
  agentId?: string | undefined;
  /** Active Companion ID for scoping Companion `::genui{...}` surface reads. */
  companionId?: string | undefined;
  /** Optional multi-Host resource scope hint (e.g. `peer~...`) when workspaceId/agentId are absent. */
  hostScopeId?: string | undefined;
  /** Optional complete set of workspace relative file paths used to validate `file:line` / `file#Lline` links. */
  knownFiles?: ReadonlySet<string> | null | undefined;
  /** Optional explicit entity/session index override (defaults to live HostStore projection via `useOptionalRamulusEntityIndex`). */
  entityIndex?: RamulusEntityIndex | null | undefined;
  onLink?: ((href: string) => void) | undefined;
  onRamulusLink?: ((href: string) => void) | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onOpenDiff?: ((path: string) => void) | undefined;
  onFillComposer?: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  onSendComposer?: ((text: string) => void) | undefined;
  onCopy?: ((text: string) => void) | undefined;
}

/**
 * Splits static historical Markdown from streaming Markdown so completed history never subscribes
 * to `TabVisibilityContext`, `DeviceEnvironmentContext`, or `prefers-reduced-motion` via `useSmoothStream`.
 */
export const Markdown = memo(function Markdown(props: MarkdownProps) {
  const everStreamedRef = useRef(Boolean(props.streaming));
  if (props.streaming) everStreamedRef.current = true;
  if (everStreamedRef.current) return <StreamingMarkdownShell {...props} />;
  return <MarkdownBody {...props} />;
});

function StreamingMarkdownShell(props: MarkdownProps) {
  const streaming = Boolean(props.streaming);
  const { text: smoothed, instant } = useSmoothStreamFrame(props.text, streaming, props.animateInitial);
  // Treat the short post-stream smooth-reveal drain as still streaming so fences/Mermaid/HTML/Math/Images
  // never flash broken half-typed markup or churn iframes/fetches while draining.
  const effectiveStreaming = streaming || smoothed !== props.text;
  return <MarkdownBody {...props} text={smoothed} streaming={effectiveStreaming} instant={instant} />;
}

const MarkdownBody = memo(function MarkdownBody({
  text: smoothed,
  media,
  instant = false,
  streaming: effectiveStreaming = false,
  cls = "",
  animateInitial = false,
  renderVisualizations = false,
  workspaceId,
  workspacePath,
  workspaces,
  agentId,
  companionId,
  hostScopeId,
  knownFiles,
  entityIndex: explicitEntityIndex,
  onLink,
  onRamulusLink,
  onOpenFile,
  onOpenDiff,
  onFillComposer,
  onSendComposer,
  onCopy,
}: MarkdownProps & { instant?: boolean }) {
  const lightbox = useImageLightbox();
  const shellApi = useContext(ShellContext);
  const t = useOptionalT();
  const entityIndex = useScopedRamulusEntityIndex(
    explicitEntityIndex !== undefined ? null : smoothed,
    explicitEntityIndex,
  );
  const prefix = useRef<MarkdownPrefix>({ source: "", blocks: [] });
  const blockScan = useRef<StreamingBlockState | null>(null);
  const envelopeScanRef = useRef<{ source: string; hadEnvelope: boolean } | null>(null);

  const envelopeSplit = useMemo(() => {
    const raw = smoothed;
    if (!raw || (!raw.includes("<") && !raw.includes("ramulus:human:"))) {
      envelopeScanRef.current = { source: raw, hadEnvelope: false };
      return null;
    }
    const prev = envelopeScanRef.current;
    // Incremental O(1) check during streaming appends: if the prior prefix had zero protocol envelopes,
    // only check the newly appended tail (+ 64-char overlap covering all opener tags) before scanning full text.
    if (prev && !prev.hadEnvelope && raw.length >= prev.source.length && raw.startsWith(prev.source)) {
      if (raw.length === prev.source.length) return null;
      const tail = raw.slice(Math.max(0, prev.source.length - 64));
      if (!tail.includes("<") && !tail.includes("ramulus:human:")) {
        prev.source = raw;
        return null;
      }
      const tailSegs = extractProtocolEnvelopes(tail);
      if (!tailSegs.some((s) => s.kind === "envelope")) {
        prev.source = raw;
        return null;
      }
    }
    const segs = extractProtocolEnvelopes(raw);
    const hasEnvelope = segs.some((s) => s.kind === "envelope");
    envelopeScanRef.current = { source: raw, hadEnvelope: hasEnvelope };
    return hasEnvelope ? segs : null;
  }, [smoothed]);

  const { blocks, links, linksKey, settled, tailFenceSyntheticallyClosed } = useMemo(() => {
    const startedAt = workbenchPerfStart();
    if (!effectiveStreaming || envelopeSplit) blockScan.current = null;
    if (envelopeSplit) {
      prefix.current = { source: "", blocks: [] };
      const result = {
        blocks: [] as MarkdownBlockToken[],
        links: EMPTY_LINKS,
        linksKey: "",
        settled: [] as MarkdownBlockToken[],
        tailFenceSyntheticallyClosed: false,
      };
      workbenchPerfEnd("markdownRender", startedAt, { count: smoothed.length, changed: 0 });
      return result;
    }
    let visibleText: string;
    let syntheticFenceClosed = false;
    if (!effectiveStreaming) {
      visibleText = smoothed;
    } else {
      const settledPrefix = prefix.current.source;
      if (settledPrefix && smoothed.startsWith(settledPrefix)) {
        const res = stabilizeStreamingMarkdownWithMeta(smoothed.slice(settledPrefix.length), blockScan);
        visibleText = settledPrefix + res.text;
        syntheticFenceClosed = res.syntheticFenceClosed;
      } else {
        const res = stabilizeStreamingMarkdownWithMeta(smoothed, blockScan);
        visibleText = res.text;
        syntheticFenceClosed = res.syntheticFenceClosed;
      }
    }
    // On completion the settled prefix has already been lexed. The lexer
    // validates the source and reference definitions before reusing it.
    const checkpoint = effectiveStreaming || prefix.current.source ? prefix.current : undefined;
    const parsed = lexMarkdownBlocks(visibleText, checkpoint, renderVisualizations);
    const result = { ...parsed, settled: prefix.current.blocks, tailFenceSyntheticallyClosed: syntheticFenceClosed };
    workbenchPerfEnd("markdownRender", startedAt, { count: smoothed.length, changed: result.blocks.length });
    return result;
  }, [effectiveStreaming, envelopeSplit, smoothed, renderVisualizations]);

  // Remember how many blocks were already present on mount so history and mid-stream tab switches
  // render steadily while genuinely newly spawned blocks (and fresh live arrivals) glide in cleanly.
  const initialCountRef = useRef<number | null>(null);
  if (initialCountRef.current === null) {
    initialCountRef.current = animateInitial && effectiveStreaming ? 0 : blocks.length;
  }
  const settledCountRef = useRef(initialCountRef.current);
  useEffect(() => {
    if (blocks.length > settledCountRef.current) settledCountRef.current = blocks.length;
  }, [blocks.length]);

  const effectiveHostScope = pickHostScopeId(hostScopeId, workspaceId, agentId, companionId);
  const fileCtx = useMemo<InlineFileContext | undefined>(
    () =>
      workspaceId || workspacePath || workspaces?.length || effectiveHostScope
        ? { workspaceId, workspacePath, workspaces, hostScopeId: effectiveHostScope }
        : undefined,
    [effectiveHostScope, workspaceId, workspacePath, workspaces],
  );

  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    const ramulusHref = a.getAttribute("data-ramulus-href");
    if (ramulusHref) {
      e.preventDefault();
      if (onRamulusLink) {
        onRamulusLink(ramulusHref);
      } else if (
        shellApi &&
        openRamulusUri(shellApi, ramulusHref, {
          activeWorkspaceId: workspaceId,
          ...(e.metaKey || e.ctrlKey ? { beside: true } : {}),
        })
      ) {
        return;
      } else if (onLink) {
        onLink(ramulusHref);
      }
      return;
    }
    const preservedHref = a.getAttribute("data-file-href");
    if (preservedHref && onLink) {
      e.preventDefault();
      onLink(preservedHref);
      return;
    }
    const filePath = a.getAttribute("data-file-path");
    if (filePath && onOpenFile) {
      e.preventDefault();
      const rawLine = a.getAttribute("data-file-line");
      const rawCol = a.getAttribute("data-file-col");
      const rawEndLine = a.getAttribute("data-file-end-line");
      const rawWs = a.getAttribute("data-file-ws");
      const rawAnchor = a.getAttribute("data-file-anchor");
      const line = rawLine ? Number.parseInt(rawLine, 10) : undefined;
      const opts: FileOpenTargetOptions = {};
      if (rawWs) opts.workspaceId = rawWs;
      if (rawCol) {
        const c = Number.parseInt(rawCol, 10);
        if (Number.isFinite(c) && c > 0) opts.col = c;
      }
      if (rawEndLine) {
        const el = Number.parseInt(rawEndLine, 10);
        if (Number.isFinite(el) && el > 0) opts.endLine = el;
      }
      if (rawAnchor) opts.anchor = rawAnchor;
      if (Object.keys(opts).length > 0) {
        onOpenFile(filePath, line, opts);
      } else {
        onOpenFile(filePath, line);
      }
      return;
    }
    const href = a.getAttribute("data-file-href") ?? a.getAttribute("href");
    if (!href) return;
    e.preventDefault();
    onLink?.(href);
  };

  const resolveHoverFileTarget = useCallback(
    (a: HTMLAnchorElement): { filePath: string; targetWs: string; line?: number; endLine?: number } | null => {
      const directPath = a.getAttribute("data-file-path");
      if (directPath && !directPath.startsWith("/")) {
        const targetWs = a.getAttribute("data-file-ws") || workspaceId;
        if (!targetWs) return null;
        const rawLine = a.getAttribute("data-file-line");
        const rawEndLine = a.getAttribute("data-file-end-line");
        const line = rawLine ? Number.parseInt(rawLine, 10) : undefined;
        const endLine = rawEndLine ? Number.parseInt(rawEndLine, 10) : undefined;
        return {
          filePath: directPath,
          targetWs,
          ...(line && Number.isFinite(line) && line > 0 ? { line } : {}),
          ...(endLine && Number.isFinite(endLine) && endLine > 0 ? { endLine } : {}),
        };
      }
      const href = a.getAttribute("data-file-href");
      if (!href) return null;
      const resolved = resolveFileTarget({
        href,
        activeWorkspaceId: workspaceId ?? "__inline__",
        activeWorkspacePath: fileCtx?.workspacePath,
        workspaces: fileCtx?.workspaces,
      });
      if (resolved.kind === "workspace" && resolved.path && !resolved.path.endsWith("/")) {
        if (!resolved.workspaceId || resolved.workspaceId === "__inline__") return null;
        return {
          filePath: resolved.path,
          targetWs: resolved.workspaceId,
          ...(resolved.line ? { line: resolved.line } : {}),
          ...(resolved.endLine ? { endLine: resolved.endLine } : {}),
        };
      }
      if (resolved.kind === "external-local" && resolved.absPath && !resolved.absPath.endsWith("/")) {
        const hostFs = hostFsLocation(resolved.absPath, pickHostScopeId(fileCtx?.hostScopeId, workspaceId));
        if (!hostFs) return null;
        return {
          filePath: hostFs.path,
          targetWs: hostFs.workspaceId,
          ...(resolved.line ? { line: resolved.line } : {}),
          ...(resolved.endLine ? { endLine: resolved.endLine } : {}),
        };
      }
      return null;
    },
    [fileCtx?.hostScopeId, fileCtx?.workspacePath, fileCtx?.workspaces, workspaceId],
  );

  const onPointerOver = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch" || !onOpenFile) return;
      const a = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>("a[data-file-path], a[data-file-href]");
      if (!a || (e.relatedTarget instanceof Node && a.contains(e.relatedTarget))) return;
      const target = resolveHoverFileTarget(a);
      if (!target) return;
      const key = `file-chip:${target.targetWs}:${target.filePath}:${target.line ?? ""}`;
      hoverCard.schedule({
        pointer: e,
        key,
        anchor: a,
        side: "auto",
        size: "default",
        ariaLabel: target.filePath,
        group: "reading",
        render: (ctx) => (
          <FileChipHoverPeek
            path={target.filePath}
            line={target.line}
            endLine={target.endLine}
            workspaceId={target.targetWs}
            onOpenFile={onOpenFile}
            ctx={ctx}
          />
        ),
      });
    },
    [onOpenFile, resolveHoverFileTarget],
  );

  const onPointerOut = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      const a = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>("a[data-file-path], a[data-file-href]");
      if (!a) return;
      const rel = e.relatedTarget as Node | null;
      if (rel && a.contains(rel)) return;
      const target = resolveHoverFileTarget(a);
      if (!target) return;
      hoverCard.scheduleClose(`file-chip:${target.targetWs}:${target.filePath}:${target.line ?? ""}`);
    },
    [resolveHoverFileTarget],
  );

  const openRichBlobLightbox = useMemo(
    () =>
      lightbox
        ? (blob: Blob, name: string) => lightbox.open([{ id: `rich:${name}:${Date.now()}`, name, blob }], 0)
        : undefined,
    [lightbox],
  );

  const allowFileLinks = !!onOpenFile;
  const openImageFile = useMemo(
    () =>
      onOpenFile
        ? (path: string, targetWsId?: string) =>
            targetWsId ? onOpenFile(path, undefined, { workspaceId: targetWsId }) : onOpenFile(path)
        : undefined,
    [onOpenFile],
  );

  const options = useMemo<BlockOptions>(
    () => ({
      instant,
      fileCtx,
      entityIndex,
      agentId,
      companionId,
      knownFiles,
      allowFileLinks,
      onOpenFile,
      onOpenDiff,
      onFillComposer,
      onSendComposer,
      onRamulusLink,
      onCopy,
      openRichBlobLightbox,
      openImageFile,
    }),
    [
      instant,
      fileCtx,
      entityIndex,
      agentId,
      companionId,
      knownFiles,
      allowFileLinks,
      onOpenFile,
      onOpenDiff,
      onFillComposer,
      onSendComposer,
      onRamulusLink,
      onCopy,
      openRichBlobLightbox,
      openImageFile,
    ],
  );

  // Enforce MAX_GENUI_PER_MESSAGE ceiling cleanly so overly noisy replies stay bounded.
  const boundedBlocks = useMemo(() => {
    let genuiCount = 0;
    let out: MarkdownBlockToken[] | undefined;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b) continue;
      const isGenuiBlock =
        b.token.type === "genuiDirective" ||
        (b.token.type === "code" && isGenuiFenceLang(((b.token as Tokens.Code).lang ?? "").trim()));
      if (isGenuiBlock) {
        genuiCount++;
        if (genuiCount > MAX_GENUI_PER_MESSAGE) {
          out ??= blocks.slice(0, i);
          continue;
        }
      }
      out?.push(b);
    }
    return out ?? blocks;
  }, [blocks]);

  const renderBlock = useCallback(
    (block: MarkdownBlockToken, index: number, live: boolean, syntheticOpen: boolean) => {
      const blockFenceClosed = block.token.type !== "code" ? true : syntheticOpen ? false : hasClosingFence(block.raw);
      return (
        <MarkdownBlock
          key={index}
          block={block}
          blockIndex={index}
          links={links}
          linksKey={linksKey}
          isBlockStreaming={live}
          fenceClosed={blockFenceClosed}
          enter={!options.instant && effectiveStreaming && index >= settledCountRef.current}
          options={options}
        />
      );
    },
    [effectiveStreaming, links, linksKey, options],
  );
  // Media placement walks the whole message and may split a settled paragraph.
  // Don't prepend the streaming prefix again when that message completes.
  const placeMedia = !!media && !effectiveStreaming;
  const settledElements = useMemo(
    () => (placeMedia ? [] : settled.map((b, i) => renderBlock(b, i, false, false))),
    [placeMedia, renderBlock, settled],
  );

  if (envelopeSplit) {
    let genuiCount = 0;
    let charCursor = 0;
    const envelopeChildren: ReactNode[] = [];
    const lastSegIdx = envelopeSplit.length - 1;
    for (let segIdx = 0; segIdx < envelopeSplit.length; segIdx++) {
      const seg = envelopeSplit[segIdx];
      if (!seg) continue;
      if (seg.kind === "envelope") {
        const envOffset = charCursor;
        charCursor += seg.envelope.raw.length + 1;
        if (seg.envelope.policy !== "hide") {
          const renderedBodyHtml =
            seg.envelope.policy === "callout" && seg.envelope.body
              ? enhanceRenderedHtml(
                  sanitizeMarkdownHtml(parseMarkdown(seg.envelope.body)),
                  Boolean(onOpenFile),
                  knownFiles,
                  fileCtx,
                  entityIndex,
                )
              : undefined;
          envelopeChildren.push(
            <ProtocolEnvelopeBlock
              key={`env-${seg.envelope.tag}-${envOffset}`}
              envelope={seg.envelope}
              renderedBodyHtml={renderedBodyHtml}
            />,
          );
        }
        continue;
      }
      const segOffset = charCursor;
      charCursor += seg.text.length;
      const segStabilized =
        effectiveStreaming && segIdx === lastSegIdx
          ? stabilizeStreamingMarkdownWithMeta(seg.text)
          : { text: seg.text, syntheticFenceClosed: false };
      const parsed = lexMarkdownBlocks(segStabilized.text, undefined, renderVisualizations);
      let blockCursor = 0;
      const lastBlockIdx = parsed.blocks.length - 1;
      for (let bIdx = 0; bIdx < parsed.blocks.length; bIdx++) {
        const b = parsed.blocks[bIdx];
        if (!b) continue;
        const blockOffset = blockCursor;
        blockCursor += (b.raw?.length ?? 0) + 1;
        const isGenuiBlock =
          b.token.type === "genuiDirective" ||
          (b.token.type === "code" && isGenuiFenceLang(((b.token as Tokens.Code).lang ?? "").trim()));
        if (isGenuiBlock) {
          genuiCount++;
          if (genuiCount > MAX_GENUI_PER_MESSAGE) continue;
        }
        const isLastBlock = effectiveStreaming && segIdx === lastSegIdx && bIdx === lastBlockIdx;
        const syntheticOpen = isLastBlock && segStabilized.syntheticFenceClosed;
        const blockFenceClosed = b.token.type !== "code" ? true : syntheticOpen ? false : hasClosingFence(b.raw);
        envelopeChildren.push(
          <MarkdownBlock
            key={`seg-${segOffset}-b-${blockOffset}`}
            block={b}
            blockIndex={bIdx}
            links={parsed.links}
            linksKey={parsed.linksKey}
            isBlockStreaming={isLastBlock}
            fenceClosed={blockFenceClosed}
            enter={false}
            options={options}
          />,
        );
      }
    }
    return (
      /* biome-ignore lint/a11y/noStaticElementInteractions: delegates anchor clicks inside rendered markdown */
      /* biome-ignore lint/a11y/useKeyWithClickEvents: anchors inside receive native keyboard Enter activation */
      <div
        className={`md ${cls}`}
        data-streaming={effectiveStreaming ? "true" : undefined}
        onClick={onClick}
        onCopy={handleRenderedMarkdownCopy}
        onPointerOver={onPointerOver}
        onPointerOut={onPointerOut}
        onContextMenu={(e) => {
          openEntityChipContextMenu(e, shellApi, workspaceId, t);
        }}
      >
        {envelopeChildren}
        {media?.render(media.ids)}
      </div>
    );
  }

  // Keep a flat keyed list when a tail settles so selection and rich-card state survive the boundary.
  const settledCap = boundedBlocks === blocks ? Math.max(0, boundedBlocks.length - 1) : 0;
  const children: ReactNode[] = settledElements.slice(0, settledCap);
  if (placeMedia) {
    for (const [i, item] of placeMarkdownMedia(boundedBlocks, media).entries()) {
      children.push("ids" in item ? media.render(item.ids) : renderBlock(item, i, false, false));
    }
  } else {
    for (let i = children.length; i < boundedBlocks.length; i++) {
      const isTail = i === boundedBlocks.length - 1;
      children.push(
        renderBlock(
          boundedBlocks[i] as MarkdownBlockToken,
          i,
          effectiveStreaming && isTail,
          effectiveStreaming && isTail && tailFenceSyntheticallyClosed,
        ),
      );
    }
  }
  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: delegates anchor clicks inside rendered markdown */
    /* biome-ignore lint/a11y/useKeyWithClickEvents: anchors inside receive native keyboard Enter activation */
    <div
      className={`md ${cls}`}
      data-streaming={effectiveStreaming ? "true" : undefined}
      onClick={onClick}
      onCopy={handleRenderedMarkdownCopy}
      onPointerOver={onPointerOver}
      onPointerOut={onPointerOut}
      onContextMenu={(e) => {
        openEntityChipContextMenu(e, shellApi, workspaceId, t);
      }}
    >
      {children}
    </div>
  );
});
