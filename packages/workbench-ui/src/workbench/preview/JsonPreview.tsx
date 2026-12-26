// Virtualized interactive JSON tree explorer with O(N) deferred search, match jumping,
// inline collapsed summaries, JSONPath inspector bar, full keyboard navigation and copy path/value.
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import { observeNonZeroElementRect } from "./Controls.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";
import { type JsonValidation, validateJson } from "./json-model.ts";
import { usePreviewPosition } from "./preview-position.ts";

function formatJsonPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return parent === "$" ? `$.${key}` : `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

type JsonKind = "object" | "array" | "string" | "number" | "bool" | "null";

interface FlatJsonRow {
  path: string;
  parentPath: string | null;
  label: string | number | null;
  value: unknown;
  depth: number;
  kind: JsonKind;
  isContainer: boolean;
  childCount: number;
  expanded: boolean;
  directMatch: boolean;
}

const VIRTUALIZE_THRESHOLD = 60;
const JSON_ROW_HEIGHT = 28;
const MAX_FLAT_ROWS = 100_000;
const MAX_TREE_DEPTH = 32;
const DEFAULT_VIRTUAL_RECT = { width: 960, height: 720 };

function kindOf(value: unknown): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "object") return "object";
  if (t === "string") return "string";
  if (t === "number") return "number";
  return "bool";
}

function shortValueToken(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).length}}`;
  if (typeof value === "string") {
    const clean = value.length > 26 ? `${value.slice(0, 25)}…` : value;
    return JSON.stringify(clean);
  }
  return String(value);
}

function collapsedSummary(value: unknown, isArray: boolean): string {
  if (isArray) {
    const arr = value as unknown[];
    if (arr.length === 0) return "[]";
    const limit = Math.min(arr.length, 3);
    const parts: string[] = [];
    for (let i = 0; i < limit; i++) {
      parts.push(shortValueToken(arr[i]));
    }
    return arr.length > 3 ? `[ ${parts.join(", ")}, … ]` : `[ ${parts.join(", ")} ]`;
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  let hasMore = false;
  for (const k in obj) {
    if (!Object.hasOwn(obj, k)) continue;
    if (parts.length === 3) {
      hasMore = true;
      break;
    }
    parts.push(`${k}: ${shortValueToken(obj[k])}`);
  }
  if (parts.length === 0) return "{}";
  return hasMore ? `{ ${parts.join(", ")}, … }` : `{ ${parts.join(", ")} }`;
}

/**
 * Single-pass O(N) tree flattener with optional bottom-up search pruning.
 * Never truncates at 500 items; bounded only by MAX_FLAT_ROWS for safety on huge payloads.
 * Collapsed preview summaries are computed lazily per visible row in `JsonTreeRow`.
 */
function flattenJsonTree(
  root: unknown,
  defaultExpandDepth: number,
  overrides: ReadonlyMap<string, boolean>,
  needle: string,
): { rows: FlatJsonRow[]; matchIndices: number[]; totalVisible: number; truncated: boolean } {
  const rows: FlatJsonRow[] = [];
  const matchIndices: number[] = [];
  let truncated = false;

  const visit = (
    value: unknown,
    label: string | number | null,
    path: string,
    parentPath: string | null,
    depth: number,
  ): boolean => {
    if (rows.length >= MAX_FLAT_ROWS) {
      truncated = true;
      return false;
    }
    const kind = kindOf(value);
    const isContainer = kind === "object" || kind === "array";
    const isArray = kind === "array";

    const keyHit = needle !== "" && label !== null && String(label).toLowerCase().includes(needle);
    const primHit = needle !== "" && !isContainer && String(value).toLowerCase().includes(needle);
    const directMatch = keyHit || primHit;

    if (!isContainer) {
      if (needle && !directMatch) return false;
      const idx = rows.length;
      rows.push({
        path,
        parentPath,
        label,
        value,
        depth,
        kind,
        isContainer: false,
        childCount: 0,
        expanded: false,
        directMatch,
      });
      if (directMatch) matchIndices.push(idx);
      return true;
    }

    const override = overrides.get(path);
    const expanded = needle ? true : (override ?? depth < defaultExpandDepth);
    const rowIndex = rows.length;
    let childMatched = false;

    if (isArray) {
      const arr = value as unknown[];
      const childCount = arr.length;
      rows.push({
        path,
        parentPath,
        label,
        value,
        depth,
        kind,
        isContainer: true,
        childCount,
        expanded,
        directMatch,
      });
      if (expanded && depth < MAX_TREE_DEPTH && childCount > 0) {
        for (let i = 0; i < childCount; i++) {
          const childPath = formatJsonPath(path, i);
          if (visit(arr[i], i, childPath, path, depth + 1)) {
            childMatched = true;
          }
          if (truncated) break;
        }
      }
    } else {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      const childCount = keys.length;
      rows.push({
        path,
        parentPath,
        label,
        value,
        depth,
        kind,
        isContainer: true,
        childCount,
        expanded,
        directMatch,
      });
      if (expanded && depth < MAX_TREE_DEPTH && childCount > 0) {
        for (const k of keys) {
          const childPath = formatJsonPath(path, k);
          if (visit(obj[k], k, childPath, path, depth + 1)) {
            childMatched = true;
          }
          if (truncated) break;
        }
      }
    }

    if (needle && !directMatch && !childMatched) {
      // Prune non-matching branch (it was pushed at rowIndex with no surviving children).
      rows.length = rowIndex;
      return false;
    }

    if (directMatch) {
      matchIndices.push(rowIndex);
    }
    return true;
  };

  visit(root, null, "$", null, 0);
  if (needle && matchIndices.length > 1) {
    matchIndices.sort((a, b) => a - b);
  }
  return { rows, matchIndices, totalVisible: rows.length, truncated };
}

const JsonTreeRow = memo(function JsonTreeRow({
  row,
  selected,
  isActiveMatch,
  onSelect,
  onToggle,
  onCopyPath,
  onCopyValue,
  onSendNode,
}: {
  row: FlatJsonRow;
  selected: boolean;
  isActiveMatch: boolean;
  onSelect: (path: string) => void;
  onToggle: (path: string, currentlyExpanded: boolean) => void;
  onCopyPath: (path: string) => void;
  onCopyValue: (val: string) => void;
  onSendNode?: ((path: string, val: unknown, anchor: HTMLElement) => void) | undefined;
}) {
  const t = useT();
  const guides = row.depth > 0 ? Array.from({ length: Math.min(row.depth, 10) }, (_, i) => i) : null;
  const indentPx = row.depth * 18;
  const collapsedPreview = useMemo(
    () => (row.isContainer && !row.expanded ? collapsedSummary(row.value, row.kind === "array") : ""),
    [row.isContainer, row.expanded, row.value, row.kind],
  );

  const copyActions = (
    <span className="json-acts">
      {onSendNode ? (
        <button
          type="button"
          className="btn xs ghost"
          title={t("sel.sendNodeToAgent")}
          aria-label={t("sel.sendNodeToAgent")}
          onClick={(e) => {
            e.stopPropagation();
            onSendNode(row.path, row.value, e.currentTarget);
          }}
        >
          <Icon name="agent" cls="xs" />
        </button>
      ) : null}
      <button
        type="button"
        className="btn xs ghost"
        onClick={(e) => {
          e.stopPropagation();
          onCopyPath(row.path);
        }}
      >
        {t("preview.copyKeyPath")}
      </button>
      <button
        type="button"
        className="btn xs ghost"
        onClick={(e) => {
          e.stopPropagation();
          onCopyValue(typeof row.value === "string" ? row.value : JSON.stringify(row.value, null, 2));
        }}
      >
        {t("common.copy")}
      </button>
    </span>
  );

  const primitiveDisplay = !row.isContainer
    ? typeof row.value === "string"
      ? JSON.stringify(row.value)
      : String(row.value)
    : "";

  return (
    // biome-ignore lint/a11y/useFocusableInteractive: tree container manages roving keyboard focus
    // biome-ignore lint/a11y/useKeyWithClickEvents: parent role="tree" handles keyboard navigation
    <div
      className="json-row"
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={row.isContainer ? row.expanded : undefined}
      data-selected={selected ? "true" : undefined}
      data-match={isActiveMatch ? "active" : row.directMatch ? "hit" : undefined}
      style={{ paddingLeft: indentPx + 6 } as CSSProperties}
      onClick={() => onSelect(row.path)}
    >
      {guides
        ? guides.map((g) => <span key={g} className="json-guide" style={{ left: g * 18 + 13 }} aria-hidden="true" />)
        : null}

      {row.isContainer ? (
        <button
          type="button"
          className="json-toggle-btn"
          aria-expanded={row.expanded}
          onClick={(e) => {
            e.stopPropagation();
            onSelect(row.path);
            onToggle(row.path, row.expanded);
          }}
        >
          <span className="json-tw" data-open={String(row.expanded)}>
            <Icon name="chev" cls="xs" />
          </span>
          {row.label !== null ? (
            <span className={typeof row.label === "number" ? "json-idx num" : "json-key"}>
              {typeof row.label === "number" ? `[${row.label}]` : `${row.label}:`}
            </span>
          ) : (
            <span className="json-root-lbl">$</span>
          )}
          <span className="json-type-pill num">
            {row.kind === "array" ? `[${row.childCount}]` : `{${row.childCount}}`}
          </span>
          {!row.expanded && collapsedPreview ? <span className="json-preview ell">{collapsedPreview}</span> : null}
        </button>
      ) : (
        <div className="json-leaf-main">
          <span className="json-tw sp" aria-hidden="true" />
          {row.label !== null ? (
            <span className={typeof row.label === "number" ? "json-idx num" : "json-key"}>
              {typeof row.label === "number" ? `[${row.label}]` : `${row.label}:`}
            </span>
          ) : null}
          <span className={`json-val json-${row.kind} ell`} title={primitiveDisplay}>
            {primitiveDisplay}
          </span>
        </div>
      )}
      {copyActions}
    </div>
  );
});

export default function JsonPreview({
  text,
  validation,
  onJumpToLine,
  onSendNode,
}: ({ text: string; validation?: never } | { text?: never; validation: JsonValidation }) & {
  onJumpToLine?: ((line: number) => void) | undefined;
  onSendNode?: ((jsonPath: string, value: unknown, anchor: HTMLElement) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [expandDepth, setExpandDepth] = useState(2);
  const [overrides, setOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [selectedPath, setSelectedPath] = useState<string>("$");
  const [matchCursor, setMatchCursor] = useState(0);

  const parsed = useMemo(() => validation ?? validateJson(text), [validation, text]);
  const needle = deferredQuery.trim().toLowerCase();

  const { rows, matchIndices, truncated } = useMemo(() => {
    if (!parsed.valid) return { rows: [], matchIndices: [], totalVisible: 0, truncated: false };
    return flattenJsonTree(parsed.value, expandDepth, overrides, needle);
  }, [parsed, expandDepth, overrides, needle]);

  const rowByPath = useMemo(() => {
    const map = new Map<string, { row: FlatJsonRow; index: number }>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r) map.set(r.path, { row: r, index: i });
    }
    return map;
  }, [rows]);

  const selectedEntry = rowByPath.get(selectedPath) ?? (rows[0] ? { row: rows[0], index: 0 } : null);

  const [prevNeedle, setPrevNeedle] = useState(needle);
  if (prevNeedle !== needle) {
    setPrevNeedle(needle);
    if (matchCursor !== 0) setMatchCursor(0);
  }

  const shouldVirtualize = rows.length > VIRTUALIZE_THRESHOLD;
  const saved = usePreviewPosition(scrollRef, {
    ready: parsed.valid,
    remember: !needle && expandDepth === 2 && overrides.size === 0,
  });
  const getItemKey = useCallback((index: number) => rows[index]?.path ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    initialOffset: () => scrollRef.current?.scrollTop ?? saved?.top ?? 0,
    estimateSize: () => JSON_ROW_HEIGHT,
    getItemKey,
    overscan: 20,
    initialRect: DEFAULT_VIRTUAL_RECT,
    observeElementRect: observeNonZeroElementRect,
    enabled: shouldVirtualize,
  });

  const scrollToRowIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= rows.length) return;
      if (shouldVirtualize) {
        virtualizer.scrollToIndex(index, { align: "auto" });
      }
    },
    [rows.length, shouldVirtualize, virtualizer],
  );

  const stepMatch = (dir: -1 | 1) => {
    if (!matchIndices.length) return;
    const next = (matchCursor + dir + matchIndices.length) % matchIndices.length;
    setMatchCursor(next);
    const rowIdx = matchIndices[next];
    const targetRow = rowIdx !== undefined ? rows[rowIdx] : undefined;
    if (rowIdx !== undefined && targetRow) {
      setSelectedPath(targetRow.path);
      scrollToRowIndex(rowIdx);
    }
  };

  const handleToggle = useCallback((path: string, currentlyExpanded: boolean) => {
    setOverrides((prev) => {
      const next = new Map(prev);
      next.set(path, !currentlyExpanded);
      return next;
    });
  }, []);

  const copyText = useCallback(
    (value: string, label: string) => {
      void writeClipboardText(value).then((ok) => {
        api.overlays.toast(ok ? label : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
      });
    },
    [api.overlays, t],
  );

  const handleCopyPath = useCallback((p: string) => copyText(p, t("preview.jsonPathCopied")), [copyText, t]);
  const handleCopyValue = useCallback((v: string) => copyText(v, t("preview.copied")), [copyText, t]);

  const activeMatchRowIdx = matchIndices[matchCursor] ?? -1;
  const selectedRow = selectedEntry?.row ?? null;

  const buildJsonMenu = (): MenuItem[] => [
    {
      label: t("preview.expandAll"),
      icon: "plus",
      run: () => {
        startTransition(() => {
          setExpandDepth(MAX_TREE_DEPTH);
          setOverrides(new Map());
        });
      },
    },
    {
      label: t("preview.collapseAll"),
      icon: "collapseAll",
      run: () => {
        startTransition(() => {
          setExpandDepth(1);
          setOverrides(new Map());
        });
      },
    },
    ...(selectedRow
      ? [
          { sep: true as const },
          {
            label: t("preview.copyKeyPath"),
            sub: selectedRow.path,
            icon: "copyPath" as const,
            run: () => handleCopyPath(selectedRow.path),
          },
          {
            label: t("common.copy"),
            icon: "copy" as const,
            run: () =>
              handleCopyValue(
                typeof selectedRow.value === "string" ? selectedRow.value : JSON.stringify(selectedRow.value, null, 2),
              ),
          },
        ]
      : []),
  ];

  usePreviewHeaderMenu("json", parsed.valid ? buildJsonMenu : null);

  if (!parsed.valid) {
    return (
      <div className="preview-body">
        <div className="empty preview-status" role="status">
          <h3>{t("preview.jsonInvalid")}</h3>
          <p className="mono">{parsed.error}</p>
          {parsed.line && onJumpToLine ? (
            <div className="acts">
              <button type="button" className="btn sm" onClick={() => onJumpToLine(parsed.line as number)}>
                {t("editor.jumpToError", { line: parsed.line })}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // Keep the focused disclosure mounted when the tree crosses the threshold.
  const visibleRows = shouldVirtualize ? virtualizer.getVirtualItems() : rows.map((_, index) => ({ index, start: 0 }));
  return (
    <div className="preview-body json-viewer">
      <PreviewHeaderControls standaloneMenu={buildJsonMenu}>
        <label className="preview-search-box is-inline">
          <Icon name="search" cls="sm" />
          <input
            value={query}
            placeholder={t("preview.jsonFilter")}
            aria-label={t("preview.jsonFilter")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matchIndices.length) {
                e.preventDefault();
                stepMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape" && query) {
                setQuery("");
              }
            }}
          />
          {query ? (
            <button type="button" className="ibtn xs" aria-label={t("common.clear")} onClick={() => setQuery("")}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </label>
        {needle ? (
          <div className="preview-inline-pager">
            <span className="preview-meta num">
              {matchIndices.length > 0
                ? t("preview.jsonMatches", { current: matchCursor + 1, total: matchIndices.length })
                : t("right.noMatch")}
            </span>
            <button
              type="button"
              className="ibtn sm"
              disabled={matchIndices.length <= 1}
              aria-label={t("preview.findPrevious")}
              onClick={() => stepMatch(-1)}
            >
              <Icon name="chev" cls="sm preview-prev" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              disabled={matchIndices.length <= 1}
              aria-label={t("preview.findNext")}
              onClick={() => stepMatch(1)}
            >
              <Icon name="chev" cls="sm" />
            </button>
          </div>
        ) : null}
      </PreviewHeaderControls>

      <div
        ref={scrollRef}
        className="preview-scroll preview-json"
        role="tree"
        tabIndex={0}
        aria-label={t("preview.tree")}
        onKeyDown={(e) => {
          if (!selectedEntry) return;
          const { row, index } = selectedEntry;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            const nextIdx = Math.min(rows.length - 1, index + 1);
            const nextRow = rows[nextIdx];
            if (nextRow) {
              setSelectedPath(nextRow.path);
              scrollToRowIndex(nextIdx);
            }
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            const prevIdx = Math.max(0, index - 1);
            const prevRow = rows[prevIdx];
            if (prevRow) {
              setSelectedPath(prevRow.path);
              scrollToRowIndex(prevIdx);
            }
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            const nextRow = rows[index + 1];
            if (row.isContainer && !row.expanded) {
              handleToggle(row.path, false);
            } else if (nextRow && nextRow.parentPath === row.path) {
              setSelectedPath(nextRow.path);
              scrollToRowIndex(index + 1);
            }
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (row.isContainer && row.expanded) {
              handleToggle(row.path, true);
            } else if (row.parentPath) {
              const parent = rowByPath.get(row.parentPath);
              if (parent) {
                setSelectedPath(parent.row.path);
                scrollToRowIndex(parent.index);
              }
            }
          } else if ((e.key === "Enter" || e.key === " ") && row.isContainer) {
            e.preventDefault();
            handleToggle(row.path, row.expanded);
          }
        }}
      >
        {rows.length === 0 ? (
          <div className="empty-note">{t("preview.jsonEmpty")}</div>
        ) : (
          <div
            className={shouldVirtualize ? "json-virt-canvas" : undefined}
            style={shouldVirtualize ? { height: virtualizer.getTotalSize() } : undefined}
          >
            {visibleRows.map(({ index, start }) => {
              const row = rows[index];
              if (!row) return null;
              return (
                <div
                  key={row.path}
                  className={shouldVirtualize ? "json-virt-item" : undefined}
                  style={shouldVirtualize ? { transform: `translateY(${start}px)` } : undefined}
                >
                  <JsonTreeRow
                    row={row}
                    selected={row.path === selectedRow?.path}
                    isActiveMatch={index === activeMatchRowIdx}
                    onSelect={setSelectedPath}
                    onToggle={handleToggle}
                    onCopyPath={handleCopyPath}
                    onCopyValue={handleCopyValue}
                    onSendNode={onSendNode}
                  />
                </div>
              );
            })}
          </div>
        )}
        {truncated ? (
          <div className="json-row preview-meta">{t("preview.jsonMoreItems", { n: MAX_FLAT_ROWS })}</div>
        ) : null}
      </div>
    </div>
  );
}
