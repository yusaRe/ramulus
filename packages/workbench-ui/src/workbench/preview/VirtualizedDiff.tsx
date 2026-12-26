// Shared virtualized Git Diff surface for DiffView and WorktreeDiffView:
// - Constant-DOM @tanstack/react-virtual rendering above 60 rows (5,000+ line diffs at 120fps)
// - Lazy async Lezer syntax highlighting merged cleanly with intra-line word-diff <mark> highlights
// - Collapsible hunks, instant hunk jumping, in-diff search match navigation, and visual +/- ratio meter.
import type { LanguageSupport } from "@codemirror/language";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useTabHidden } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { observeReadingOffset } from "../../ui/virtual-scroll.ts";
import { observeNonZeroElementRect } from "./Controls.tsx";
import { buildSplitRows, type DiffHunk, type DiffLine, type ParsedDiff, type SplitDiffRow } from "./diff.ts";
import { getLoadedLanguageForPath, highlightDiffLineHtml, loadLanguageForPath } from "./source-highlight.ts";

export type DiffLayout = "unified" | "split";

export interface VirtualizedDiffHandle {
  scrollToHunk: (hunkIndex: number) => void;
  scrollToRow: (flatIndex: number) => void;
}

const VIRTUALIZE_THRESHOLD = 60;
const HUNK_HEAD_HEIGHT = 48;
const COLLAPSED_BAR_HEIGHT = 30;
const DEFAULT_VIRTUAL_RECT = { width: 960, height: 720 };

type FlatDiffRow =
  | {
      kind: "hunk";
      key: string;
      hunk: DiffHunk;
      collapsed: boolean;
      lineCount: number;
    }
  | {
      kind: "collapsed";
      key: string;
      hunkIndex: number;
      lineCount: number;
    }
  | {
      kind: "unified";
      key: string;
      hunkIndex: number;
      line: DiffLine;
      isFirst: boolean;
      isLast: boolean;
    }
  | {
      kind: "split";
      key: string;
      hunkIndex: number;
      row: SplitDiffRow;
      isFirst: boolean;
      isLast: boolean;
    }
  | {
      kind: "truncated";
      key: string;
    };

/** Parses `@@ -10,5 +12,7 @@ export function foo()` into range pill + context label. */
function splitHunkHeader(header: string): { range: string; context: string } {
  const match = /^(@@\s+[^@]+@@)(.*)$/.exec(header);
  if (!match) return { range: header, context: "" };
  return { range: match[1] ?? header, context: (match[2] ?? "").trim() };
}

function rowMatchesQuery(row: FlatDiffRow, needle: string): boolean {
  if (!needle) return false;
  if (row.kind === "unified") return row.line.text.toLowerCase().includes(needle);
  if (row.kind === "split") {
    return Boolean(
      row.row.left?.text.toLowerCase().includes(needle) || row.row.right?.text.toLowerCase().includes(needle),
    );
  }
  return false;
}

const DiffCodeSpan = memo(function DiffCodeSpan({
  line,
  langKey,
  support,
}: {
  line: DiffLine;
  langKey: string;
  support: LanguageSupport | null;
}) {
  const html = useMemo(
    () => (support ? highlightDiffLineHtml(line.text, langKey, support, line.segments) : null),
    [line.text, line.segments, langKey, support],
  );
  if (html !== null) {
    // biome-ignore lint/security/noDangerouslySetInnerHtml: highlightDiffLineHtml escapes all source text strictly
    return <span className="diff-code" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  if (!line.segments) {
    return <span className="diff-code">{line.text || " "}</span>;
  }
  const seen = new Map<string, number>();
  return (
    <span className="diff-code">
      {line.segments.map((seg) => {
        const base = `${seg.changed ? "c" : "u"}:${seg.text}`;
        const count = (seen.get(base) ?? 0) + 1;
        seen.set(base, count);
        const segKey = count === 1 ? base : `${base}#${count}`;
        return seg.changed ? (
          <mark key={segKey} className="diff-inline-mark">
            {seg.text}
          </mark>
        ) : (
          <span key={segKey}>{seg.text}</span>
        );
      })}
    </span>
  );
});

const DiffRowView = memo(function DiffRowView({
  item,
  langKey,
  support,
  isSearchMatch,
  isActiveSearchMatch,
  baseLabel,
  targetLabel,
  onToggleHunk,
  onOpenLine,
  onOpenBaseLine,
  onSendHunk,
  truncatedLabel,
}: {
  item: FlatDiffRow;
  langKey: string;
  support: LanguageSupport | null;
  isSearchMatch: boolean;
  isActiveSearchMatch: boolean;
  baseLabel?: string | undefined;
  targetLabel?: string | undefined;
  onToggleHunk: (hunkIndex: number) => void;
  onOpenLine: (line: number) => void;
  onOpenBaseLine?: ((line: number) => void) | undefined;
  onSendHunk?: ((hunk: DiffHunk, anchor: HTMLElement) => void) | undefined;
  truncatedLabel: string;
}) {
  const t = useT();

  if (item.kind === "truncated") {
    return <div className="empty-note diff-truncated-note">{truncatedLabel}</div>;
  }

  if (item.kind === "hunk") {
    const { range, context } = splitHunkHeader(item.hunk.header);
    return (
      <div className="diff-hunk-head" data-first-hunk={item.hunk.index === 0 ? "true" : undefined}>
        <button
          type="button"
          className="diff-hunk-toggle"
          aria-expanded={!item.collapsed}
          aria-label={item.collapsed ? t("diff.expandHunk") : t("diff.collapseHunk")}
          onClick={() => onToggleHunk(item.hunk.index)}
        >
          <span className="diff-hunk-chev" data-open={String(!item.collapsed)} aria-hidden="true">
            <Icon name="chev" cls="xs" />
          </span>
          <code className="diff-hunk-range">{range}</code>
          {context ? <span className="diff-hunk-ctx mono ell">{context}</span> : null}
        </button>
        <div className="diff-hunk-acts">
          {onSendHunk ? (
            <button
              type="button"
              className="btn xs ghost diff-hunk-send"
              aria-haspopup="menu"
              data-tip={t("sel.sendHunkToAgent")}
              aria-label={t("sel.sendHunkToAgent")}
              onClick={(e) => onSendHunk(item.hunk, e.currentTarget)}
            >
              <Icon name="agent" cls="xs" />
            </button>
          ) : null}
          {onOpenBaseLine && baseLabel && targetLabel ? (
            <>
              <button type="button" className="btn xs ghost" onClick={() => onOpenBaseLine(item.hunk.oldStart)}>
                {baseLabel}:{item.hunk.oldStart}
              </button>
              <button type="button" className="btn xs ghost" onClick={() => onOpenLine(item.hunk.newStart)}>
                {targetLabel}:{item.hunk.newStart}
              </button>
            </>
          ) : (
            <button type="button" className="btn xs ghost" onClick={() => onOpenLine(item.hunk.newStart)}>
              {t("diff.openAtLine", { line: item.hunk.newStart })}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === "collapsed") {
    return (
      <button type="button" className="diff-collapsed-bar" onClick={() => onToggleHunk(item.hunkIndex)}>
        <span>{t("diff.linesCollapsed", { n: item.lineCount })}</span>
      </button>
    );
  }

  if (item.kind === "split") {
    const { left, right } = item.row;
    return (
      <div
        className={`diff-split-row${item.isLast ? " is-hunk-last" : ""}`}
        data-match={isActiveSearchMatch ? "active" : isSearchMatch ? "hit" : undefined}
      >
        <div className="diff-split-cell" data-tone={left?.kind ?? "empty"} data-old-line={left?.oldLine ?? undefined}>
          {left?.oldLine && onOpenBaseLine ? (
            <button
              type="button"
              className="diff-ln diff-ln-btn num"
              title={
                baseLabel
                  ? `${baseLabel} · ${t("diff.openAtLine", { line: left.oldLine })}`
                  : t("diff.openAtLine", { line: left.oldLine })
              }
              onClick={() => onOpenBaseLine(left.oldLine as number)}
            >
              {left.oldLine}
            </button>
          ) : (
            <span className="diff-ln num">{left?.oldLine ?? ""}</span>
          )}
          <span className="diff-sig">{left?.kind === "removed" ? "−" : ""}</span>
          {left ? (
            <DiffCodeSpan line={left} langKey={langKey} support={support} />
          ) : (
            <span className="diff-code"> </span>
          )}
        </div>
        <div className="diff-split-cell" data-tone={right?.kind ?? "empty"} data-new-line={right?.newLine ?? undefined}>
          {right?.newLine ? (
            <button
              type="button"
              className="diff-ln diff-ln-btn num"
              title={
                targetLabel
                  ? `${targetLabel} · ${t("diff.openAtLine", { line: right.newLine })}`
                  : t("diff.openAtLine", { line: right.newLine })
              }
              onClick={() => onOpenLine(right.newLine as number)}
            >
              {right.newLine}
            </button>
          ) : (
            <span className="diff-ln num" />
          )}
          <span className="diff-sig">{right?.kind === "added" ? "+" : ""}</span>
          {right ? (
            <DiffCodeSpan line={right} langKey={langKey} support={support} />
          ) : (
            <span className="diff-code"> </span>
          )}
        </div>
      </div>
    );
  }

  const line = item.line;
  return (
    <div
      className={`diff-row${item.isLast ? " is-hunk-last" : ""}`}
      data-tone={line.kind}
      data-old-line={line.oldLine ?? undefined}
      data-new-line={line.newLine ?? undefined}
      data-match={isActiveSearchMatch ? "active" : isSearchMatch ? "hit" : undefined}
    >
      {line.oldLine && onOpenBaseLine ? (
        <button
          type="button"
          className="diff-ln diff-ln-btn num"
          title={
            baseLabel
              ? `${baseLabel} · ${t("diff.openAtLine", { line: line.oldLine })}`
              : t("diff.openAtLine", { line: line.oldLine })
          }
          onClick={() => onOpenBaseLine(line.oldLine as number)}
        >
          {line.oldLine}
        </button>
      ) : (
        <span className="diff-ln num">{line.oldLine ?? ""}</span>
      )}
      {line.newLine ? (
        <button
          type="button"
          className="diff-ln diff-ln-btn num"
          title={
            targetLabel
              ? `${targetLabel} · ${t("diff.openAtLine", { line: line.newLine })}`
              : t("diff.openAtLine", { line: line.newLine })
          }
          onClick={() => onOpenLine(line.newLine as number)}
        >
          {line.newLine}
        </button>
      ) : (
        <span className="diff-ln num" />
      )}
      <span className="diff-sig">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>
      <DiffCodeSpan line={line} langKey={langKey} support={support} />
    </div>
  );
});

export const VirtualizedDiff = forwardRef<
  VirtualizedDiffHandle,
  {
    parsed: ParsedDiff;
    path: string;
    layout: DiffLayout;
    wrap: boolean;
    scrollRef: React.RefObject<HTMLDivElement | null>;
    searchQuery?: string;
    activeMatchIndex?: number;
    onSearchMatchesChange?: (indices: number[]) => void;
    onActiveHunkChange?: (hunkIndex: number) => void;
    onOpenLine: (line: number) => void;
    onOpenBaseLine?: ((line: number) => void) | undefined;
    onSendHunk?: ((hunk: DiffHunk, anchor: HTMLElement) => void) | undefined;
    baseLabel?: string | undefined;
    targetLabel?: string | undefined;
    truncatedLabel: string;
  }
>(function VirtualizedDiff(
  {
    parsed,
    path,
    layout,
    wrap,
    scrollRef,
    searchQuery = "",
    activeMatchIndex = 0,
    onSearchMatchesChange,
    onActiveHunkChange,
    onOpenLine,
    onOpenBaseLine,
    onSendHunk,
    baseLabel,
    targetLabel,
    truncatedLabel,
  },
  ref,
) {
  const editorFontSize = useUi((s) => s.prefs.editor.fontSize);
  const editorLineHeight = useUi((s) => s.prefs.editor.lineHeight);
  const estimatedLineHeight = Math.max(20, Math.round(editorFontSize * editorLineHeight));

  const [collapsedHunks, setCollapsedHunks] = useState<ReadonlySet<number>>(() => new Set());
  const [support, setSupport] = useState<LanguageSupport | null>(() => getLoadedLanguageForPath(path));

  const hunkSig = useMemo(() => `${path}\0${parsed.hunks.map((h) => h.header).join("\n")}`, [parsed.hunks, path]);
  const [prevHunkSig, setPrevHunkSig] = useState(hunkSig);
  if (prevHunkSig !== hunkSig) {
    setPrevHunkSig(hunkSig);
    if (collapsedHunks.size > 0) setCollapsedHunks(new Set());
  }

  // Load Lezer grammar lazily for syntax-colored diffs without delaying initial paint.
  useEffect(() => {
    let active = true;
    const sync = getLoadedLanguageForPath(path);
    setSupport(sync);
    if (!sync) {
      void loadLanguageForPath(path).then((loaded) => {
        if (active && loaded) setSupport(loaded);
      });
    }
    return () => {
      active = false;
    };
  }, [path]);

  const toggleHunk = useCallback((hunkIndex: number) => {
    setCollapsedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(hunkIndex)) next.delete(hunkIndex);
      else next.add(hunkIndex);
      return next;
    });
  }, []);

  const { rows, hunkOffsets, maxLineChars } = useMemo(() => {
    const out: FlatDiffRow[] = [];
    const offsets = new Map<number, number>();
    let maxChars = 0;

    for (const hunk of parsed.hunks) {
      offsets.set(hunk.index, out.length);
      const collapsed = collapsedHunks.has(hunk.index);
      out.push({
        kind: "hunk",
        key: `h:${hunk.index}`,
        hunk,
        collapsed,
        lineCount: hunk.lines.length,
      });
      if (collapsed) {
        out.push({
          kind: "collapsed",
          key: `c:${hunk.index}`,
          hunkIndex: hunk.index,
          lineCount: hunk.lines.length,
        });
        continue;
      }
      if (layout === "split") {
        const splitRows = buildSplitRows(hunk.lines);
        for (let i = 0; i < splitRows.length; i++) {
          const row = splitRows[i];
          if (!row) continue;
          maxChars = Math.max(maxChars, row.left?.text.length ?? 0, row.right?.text.length ?? 0);
          out.push({
            kind: "split",
            key: `s:${hunk.index}:${i}`,
            hunkIndex: hunk.index,
            row,
            isFirst: i === 0,
            isLast: i === splitRows.length - 1,
          });
        }
      } else {
        for (let i = 0; i < hunk.lines.length; i++) {
          const line = hunk.lines[i];
          if (!line) continue;
          if (line.text.length > maxChars) maxChars = line.text.length;
          out.push({
            kind: "unified",
            key: `u:${hunk.index}:${i}`,
            hunkIndex: hunk.index,
            line,
            isFirst: i === 0,
            isLast: i === hunk.lines.length - 1,
          });
        }
      }
    }

    if (parsed.truncated) {
      out.push({ kind: "truncated", key: "truncated" });
    }
    return { rows: out, hunkOffsets: offsets, maxLineChars: maxChars };
  }, [parsed, layout, collapsedHunks]);

  // Compute matching flat row indices for in-diff search.
  const needle = searchQuery.trim().toLowerCase();
  const matchIndices = useMemo(() => {
    if (!needle) return [];
    const hits: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row && rowMatchesQuery(row, needle)) hits.push(i);
    }
    return hits;
  }, [rows, needle]);

  const matchSet = useMemo(() => new Set(matchIndices), [matchIndices]);
  const activeMatchRow = matchIndices[activeMatchIndex] ?? -1;

  const prevMatchSigRef = useRef("");
  useEffect(() => {
    const sig = `${needle}\0${matchIndices.join(",")}`;
    if (prevMatchSigRef.current === sig) return;
    prevMatchSigRef.current = sig;
    onSearchMatchesChange?.(matchIndices);
  }, [matchIndices, needle, onSearchMatchesChange]);

  const tabHidden = useTabHidden();
  // Keep one layout for the patch. Folding a hunk must not change the
  // rounding and padding of every row above its header.
  const shouldVirtualize = useMemo(
    () => parsed.hunks.reduce((count, hunk) => count + 1 + hunk.lines.length, 0) > VIRTUALIZE_THRESHOLD,
    [parsed.hunks],
  );
  const getItemKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? rows.length : 0,
    // Detach observers in hidden tabs without discarding the measured heights
    // of wrapped lines or clamping the existing scroller to an empty canvas.
    getScrollElement: () => (tabHidden ? null : scrollRef.current),
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    estimateSize: (index) => {
      const item = rows[index];
      if (!item) return estimatedLineHeight;
      if (item.kind === "hunk") return HUNK_HEAD_HEIGHT;
      if (item.kind === "collapsed") return COLLAPSED_BAR_HEIGHT;
      if (item.kind === "truncated") return 44;
      return estimatedLineHeight;
    },
    getItemKey,
    overscan: 18,
    initialRect: DEFAULT_VIRTUAL_RECT,
    observeElementRect: observeNonZeroElementRect,
    observeElementOffset: observeReadingOffset,
    enabled: shouldVirtualize,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure virtualizer when wrap, layout, or line height changes
  useEffect(() => {
    if (shouldVirtualize) virtualizer.measure();
  }, [shouldVirtualize, wrap, layout, estimatedLineHeight, virtualizer]);

  const nonVirtRowRefs = useRef<Map<number, HTMLElement>>(new Map());

  const scrollToRow = useCallback(
    (flatIndex: number) => {
      if (flatIndex < 0 || flatIndex >= rows.length) return;
      if (shouldVirtualize) {
        virtualizer.scrollToIndex(flatIndex, { align: "center" });
      } else {
        nonVirtRowRefs.current.get(flatIndex)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    },
    [rows.length, shouldVirtualize, virtualizer],
  );

  const scrollToHunk = useCallback(
    (hunkIndex: number) => {
      const flatIndex = hunkOffsets.get(hunkIndex);
      if (flatIndex === undefined) return;
      if (shouldVirtualize) {
        virtualizer.scrollToIndex(flatIndex, { align: "start" });
      } else {
        nonVirtRowRefs.current.get(flatIndex)?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    },
    [hunkOffsets, shouldVirtualize, virtualizer],
  );

  useImperativeHandle(ref, () => ({ scrollToHunk, scrollToRow }), [scrollToHunk, scrollToRow]);

  // Hiding detaches the scroll observers above. Keep the bounded row window
  // mounted so returning doesn't rebuild all its syntax-highlighted spans.
  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  // The first overscan row can belong to a different hunk.
  const firstVisibleIdx = tabHidden ? -1 : (virtualizer.range?.startIndex ?? -1);
  const lastReportedHunkRef = useRef(-1);
  useEffect(() => {
    if (!shouldVirtualize || firstVisibleIdx < 0 || !onActiveHunkChange) return;
    const item = rows[firstVisibleIdx];
    if (!item) return;
    const hIdx =
      item.kind === "hunk"
        ? item.hunk.index
        : item.kind === "unified" || item.kind === "split" || item.kind === "collapsed"
          ? item.hunkIndex
          : -1;
    if (hIdx >= 0 && hIdx !== lastReportedHunkRef.current) {
      lastReportedHunkRef.current = hIdx;
      onActiveHunkChange(hIdx);
    }
  }, [firstVisibleIdx, onActiveHunkChange, rows, shouldVirtualize]);

  const langKey = path.split(".").pop()?.toLowerCase() ?? "";
  if (!shouldVirtualize) {
    return (
      <div className="diff-hunks diff-flat-list" data-layout={layout}>
        {rows.map((item, idx) => (
          <div
            key={item.key}
            ref={(el) => {
              if (el) nonVirtRowRefs.current.set(idx, el);
              else nonVirtRowRefs.current.delete(idx);
            }}
            className={`diff-flat-item is-${item.kind}`}
          >
            <DiffRowView
              item={item}
              langKey={langKey}
              support={support}
              isSearchMatch={matchSet.has(idx)}
              isActiveSearchMatch={idx === activeMatchRow}
              baseLabel={baseLabel}
              targetLabel={targetLabel}
              onToggleHunk={toggleHunk}
              onOpenLine={onOpenLine}
              onOpenBaseLine={onOpenBaseLine}
              onSendHunk={onSendHunk}
              truncatedLabel={truncatedLabel}
            />
          </div>
        ))}
      </div>
    );
  }

  // Absolutely positioned rows cannot size the canvas. Include offscreen lines
  // in the estimate and let the pane's container queries size the columns.
  return (
    <div
      className="diff-hunks diff-virt-canvas"
      data-layout={layout}
      style={
        {
          height: virtualizer.getTotalSize(),
          "--diff-line-width": wrap ? undefined : `${Math.min(maxLineChars, 260)}ch`,
        } as CSSProperties
      }
    >
      {virtualItems.map((vRow) => {
        const item = rows[vRow.index];
        if (!item) return null;
        return (
          <div
            key={vRow.key}
            data-index={vRow.index}
            ref={virtualizer.measureElement}
            className={`diff-flat-item diff-virt-item is-${item.kind}`}
            style={{ transform: `translateY(${vRow.start}px)` }}
          >
            <DiffRowView
              item={item}
              langKey={langKey}
              support={support}
              isSearchMatch={matchSet.has(vRow.index)}
              isActiveSearchMatch={vRow.index === activeMatchRow}
              baseLabel={baseLabel}
              targetLabel={targetLabel}
              onToggleHunk={toggleHunk}
              onOpenLine={onOpenLine}
              onOpenBaseLine={onOpenBaseLine}
              onSendHunk={onSendHunk}
              truncatedLabel={truncatedLabel}
            />
          </div>
        );
      })}
    </div>
  );
});
