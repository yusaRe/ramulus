// Virtualized interactive Table / Spreadsheet preview & CSV/TSV inline editor:
// continuous @tanstack/react-virtual scrolling across 10,000 rows, auto-sized fixed columns,
// deferred search filtering, numeric-aware column sorting, keyboard cell navigation,
// live numeric column summary stats (Count / Sum / Avg / Min / Max), inline editing, and Markdown/CSV export.
import { useVirtualizer } from "@tanstack/react-virtual";
import Papa from "papaparse";
import { type CSSProperties, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { clipTableBody } from "../../ui/table-scroll.ts";
import { writeClipboardText } from "../actions.tsx";
import { observeNonZeroElementRect, PreviewSkeleton, triggerBlobDownload } from "./Controls.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";
import {
  buildSearchCorpus,
  CSV_WORKER_THRESHOLD,
  estimateColumnWidths,
  type ParsedCsvResult,
  parseCsvInWorker,
  parseCsvSync,
} from "./parse-client.ts";
import { usePreviewPosition } from "./preview-position.ts";
import type { PreviewSheet, TableCell } from "./table.ts";

const VIRTUALIZE_THRESHOLD = 60;
const HORIZONTAL_VIRTUALIZE_THRESHOLD = 24;
const COLUMNS_PER_PAGE = 32;
const ROW_NUM_COL_WIDTH = 52;
const TABLE_ROW_HEIGHT = 32;
const DEFAULT_VIRTUAL_RECT = { width: 960, height: 720 };

const COL_SPACER_TH_STYLE: CSSProperties = {
  padding: 0,
  borderRight: 0,
  background: "transparent",
  pointerEvents: "none",
};

const COL_SPACER_TD_STYLE: CSSProperties = {
  padding: 0,
  borderRight: 0,
  borderBottom: 0,
  background: "transparent",
  pointerEvents: "none",
};

const PARSING_PILL_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

function columnName(index: number) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function cellText(value: TableCell | undefined): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function looksLikeNumeric(value: TableCell | undefined): boolean {
  if (typeof value === "number") return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && /^-?\d+(?:,\d{3})*(?:\.\d+)?%?$/.test(trimmed);
}

function numericValue(value: TableCell | undefined): number | null {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/,/g, "").replace(/%$/, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatStatNumber(n: number, locale?: string): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1_000_000) return n.toLocaleString(locale, { maximumFractionDigits: 1 });
  return Number.isInteger(n) ? n.toLocaleString(locale) : n.toLocaleString(locale, { maximumFractionDigits: 2 });
}

function detectHeaderRow(rows: TableCell[][]): boolean {
  if (rows.length < 2) return false;
  const first = rows[0] ?? [];
  const nonEmpty = first.filter((cell) => cellText(cell).trim().length > 0);
  if (!nonEmpty.length) return false;
  return nonEmpty.every((cell) => !looksLikeNumeric(cell));
}

function serializeMarkdownTable(headers: string[], rows: TableCell[][], colCount: number): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const cols = Array.from({ length: colCount }, (_, i) => esc(headers[i] ?? columnName(i)));
  const sep = cols.map(() => "---");
  const lines = [`| ${cols.join(" | ")} |`, `| ${sep.join(" | ")} |`];
  for (const row of rows.slice(0, 500)) {
    lines.push(`| ${Array.from({ length: colCount }, (_, i) => esc(cellText(row[i]))).join(" | ")} |`);
  }
  return lines.join("\n");
}

interface PrecomputedSheetMetrics {
  sheet: PreviewSheet;
  searchCorpus: string[];
  colWidths: number[];
}

export function CsvPreview({
  text,
  path,
  editable = false,
  onChange,
}: {
  text: string;
  path: string;
  editable?: boolean;
  onChange?: ((next: string) => void) | undefined;
}) {
  const t = useT();
  const isTsv = /\.tsv$/i.test(path);
  const useSync = text.length <= CSV_WORKER_THRESHOLD || typeof Worker === "undefined";

  const syncParsed = useMemo<ParsedCsvResult | null>(
    () => (useSync ? parseCsvSync(text, path, isTsv) : null),
    [useSync, text, path, isTsv],
  );

  const [asyncParsed, setAsyncParsed] = useState<{ path: string; text: string; result: ParsedCsvResult } | null>(null);
  const [parsing, setParsing] = useState(false);

  useEffect(() => {
    if (useSync) {
      setParsing(false);
      return;
    }
    const controller = new AbortController();
    setParsing(true);
    void parseCsvInWorker(text, path, isTsv, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setAsyncParsed({ path, text, result: res });
        setParsing(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setAsyncParsed({ path, text, result: parseCsvSync(text, path, isTsv) });
        setParsing(false);
      });
    return () => controller.abort();
  }, [useSync, text, path, isTsv]);

  const activeParsed = useSync ? syncParsed : asyncParsed && asyncParsed.path === path ? asyncParsed.result : null;
  const isParsing = !useSync && (parsing || !activeParsed || asyncParsed?.text !== text);

  const precomputed = useMemo<PrecomputedSheetMetrics | undefined>(
    () =>
      activeParsed
        ? {
            sheet: activeParsed.sheet,
            searchCorpus: activeParsed.searchCorpus,
            colWidths: activeParsed.colWidths,
          }
        : undefined,
    [activeParsed],
  );

  if (!activeParsed) {
    return (
      <div className="preview-body table-viewer">
        <PreviewSkeleton kind="table" label={t("preview.parsing")} />
      </div>
    );
  }

  const { sheet, delimiter, hasQuoteWarning } = activeParsed;

  const commitRows =
    editable && onChange && !sheet.limited
      ? (nextRows: TableCell[][]) => {
          const serialized = `${Papa.unparse(
            nextRows.map((row) => row.map((cell) => cellText(cell))),
            { delimiter },
          )}\n`;
          onChange(serialized);
        }
      : undefined;

  return (
    <TablePreview
      sheets={[sheet]}
      notice={hasQuoteWarning ? t("preview.csvWarning") : undefined}
      onEditRows={commitRows}
      exportName={path.split("/").at(-1) ?? "table.csv"}
      precomputed={precomputed}
      parsing={isParsing}
    />
  );
}

export function TablePreview({
  sheets,
  notice,
  onEditRows,
  exportName = "sheet.csv",
  precomputed,
  parsing = false,
}: {
  sheets: PreviewSheet[];
  notice?: string | undefined;
  onEditRows?: ((rows: TableCell[][]) => void) | undefined;
  exportName?: string;
  precomputed?: PrecomputedSheetMetrics | undefined;
  parsing?: boolean | undefined;
}) {
  const t = useT();
  const [selected, setSelected] = useState(0);
  const keyedSheets = useMemo(() => {
    const seen = new Map<string, number>();
    return sheets.map((item, sheetPos) => {
      const count = (seen.get(item.name) ?? 0) + 1;
      seen.set(item.name, count);
      return { key: count === 1 ? item.name : `${item.name}#${count}`, item, sheetPos };
    });
  }, [sheets]);
  const sheet = sheets[selected];
  if (!sheet) return <EmptyState surface="stage" scene="files" title={t("preview.sheetEmpty")} />;
  const sheetTabsNode =
    sheets.length > 1 ? (
      <div className="preview-sheet-tabs" role="tablist" aria-label={t("preview.sheet")}>
        {keyedSheets.map(({ key: sheetKey, item, sheetPos }) => (
          <button
            key={sheetKey}
            type="button"
            role="tab"
            aria-selected={sheetPos === selected}
            className="preview-sheet-tab"
            onClick={() => setSelected(sheetPos)}
          >
            <span>{item.name}</span>
            <span className="preview-meta num">{item.rows.length}</span>
          </button>
        ))}
      </div>
    ) : null;
  return (
    <div className="preview-body table-viewer">
      <SheetGrid
        key={selected}
        sheet={sheet}
        notice={notice}
        onEditRows={onEditRows}
        exportName={exportName}
        precomputed={precomputed?.sheet === sheet ? precomputed : undefined}
        parsing={parsing}
        sheetTabs={sheetTabsNode}
      />
    </div>
  );
}

interface SortState {
  col: number;
  dir: "asc" | "desc";
}

interface IndexedRow {
  origRow: number;
  cells: TableCell[];
}

interface VisibleColumn {
  col: number;
  style: CSSProperties;
}

const SheetRow = memo(function SheetRow({
  rowIndex,
  origRow,
  cells,
  visibleColumns,
  hasLeftSpacer,
  hasRightSpacer,
  selectedCol,
  editingCol,
  editingDraft,
  needle,
  canEdit,
  onSelectCell,
  onStartEdit,
  onDraftChange,
  onCommitEdit,
  onCancelEdit,
}: {
  rowIndex: number;
  origRow: number;
  cells: TableCell[];
  visibleColumns: readonly VisibleColumn[];
  hasLeftSpacer: boolean;
  hasRightSpacer: boolean;
  selectedCol: number | null;
  editingCol: number | null;
  editingDraft: string;
  needle: string;
  canEdit: boolean;
  onSelectCell: (origRow: number, col: number) => void;
  onStartEdit: (origRow: number, col: number, initial: string) => void;
  onDraftChange: (origRow: number, col: number, draft: string) => void;
  onCommitEdit: (origRow: number, col: number, value: string) => void;
  onCancelEdit: () => void;
}) {
  return (
    <tr className={rowIndex % 2 === 1 ? "is-alt" : undefined}>
      <th scope="row" className="num">
        {origRow + 1}
      </th>
      {hasLeftSpacer ? <td role="presentation" style={COL_SPACER_TD_STYLE} /> : null}
      {visibleColumns.map(({ col, style }) => {
        const value = cells[col];
        const label = cellText(value);
        const isSel = selectedCol === col;
        const isEdit = editingCol === col;
        const isMatch = !!needle && label.toLowerCase().includes(needle);
        return (
          <td
            key={col}
            style={style}
            data-number={looksLikeNumeric(value)}
            data-selected={isSel ? "true" : undefined}
            data-match={isMatch ? "true" : undefined}
          >
            {isEdit ? (
              <input
                className="preview-grid-edit"
                // biome-ignore lint/a11y/noAutofocus: explicit inline cell edit triggered by user
                autoFocus
                value={editingDraft}
                onChange={(e) => onDraftChange(origRow, col, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCommitEdit(origRow, col, editingDraft);
                  } else if (e.key === "Escape") {
                    onCancelEdit();
                  }
                }}
                onBlur={() => onCommitEdit(origRow, col, editingDraft)}
              />
            ) : (
              <button
                type="button"
                className="preview-cell-btn"
                title={label.length > 36 ? label : undefined}
                onClick={() => onSelectCell(origRow, col)}
                onDoubleClick={() => {
                  onSelectCell(origRow, col);
                  if (canEdit) onStartEdit(origRow, col, label);
                }}
                onKeyDown={(e) => {
                  if (e.key === "F2" && canEdit) {
                    e.preventDefault();
                    onSelectCell(origRow, col);
                    onStartEdit(origRow, col, label);
                  }
                }}
              >
                {label || "\u00A0"}
              </button>
            )}
          </td>
        );
      })}
      {hasRightSpacer ? <td role="presentation" style={COL_SPACER_TD_STYLE} /> : null}
    </tr>
  );
});

function SheetGrid({
  sheet,
  notice,
  onEditRows,
  exportName,
  precomputed,
  parsing = false,
  sheetTabs,
}: {
  sheet: PreviewSheet;
  notice?: string | undefined;
  onEditRows?: ((rows: TableCell[][]) => void) | undefined;
  exportName: string;
  precomputed?: PrecomputedSheetMetrics | undefined;
  parsing?: boolean | undefined;
  sheetTabs?: React.ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const [useHeader, setUseHeader] = useState(() => detectHeaderRow(sheet.rows));
  const [sort, setSort] = useState<SortState | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ origRow: number; col: number } | null>(null);
  const [editingCell, setEditingCell] = useState<{ origRow: number; col: number; draft: string } | null>(null);

  const needle = deferredFilter.trim().toLowerCase();
  const headerRow = useHeader ? sheet.rows[0] : undefined;
  const dataStartIndex = useHeader ? 1 : 0;

  // Reuse worker-precomputed search corpus & column widths when available; otherwise compute once per sheet revision.
  const searchCorpus = useMemo(
    () => (precomputed?.sheet === sheet ? precomputed.searchCorpus : buildSearchCorpus(sheet.rows)),
    [precomputed, sheet],
  );

  const colWidths = useMemo(
    () => (precomputed?.sheet === sheet ? precomputed.colWidths : estimateColumnWidths(sheet.rows, sheet.columns)),
    [precomputed, sheet],
  );

  // Cumulative horizontal column offsets (relative to the right edge of the sticky `#` column).
  const colOffsets = useMemo(() => {
    const offsets = new Array<number>(sheet.columns + 1);
    offsets[0] = 0;
    for (let c = 0; c < sheet.columns; c++) {
      offsets[c + 1] = (offsets[c] ?? 0) + (colWidths[c] ?? 130);
    }
    return offsets;
  }, [sheet.columns, colWidths]);

  const indexedRows = useMemo<IndexedRow[]>(() => {
    const out: IndexedRow[] = [];
    for (let i = dataStartIndex; i < sheet.rows.length; i++) {
      if (needle && !(searchCorpus[i]?.includes(needle) ?? false)) continue;
      out.push({ origRow: i, cells: sheet.rows[i] as TableCell[] });
    }
    if (sort) {
      const { col, dir } = sort;
      const mult = dir === "asc" ? 1 : -1;
      out.sort((a, b) => {
        const av = a.cells[col];
        const bv = b.cells[col];
        const an = numericValue(av);
        const bn = numericValue(bv);
        if (an !== null && bn !== null) return (an - bn) * mult;
        return cellText(av).localeCompare(cellText(bv), undefined, { numeric: true, sensitivity: "base" }) * mult;
      });
    }
    return out;
  }, [sheet.rows, dataStartIndex, needle, searchCorpus, sort]);

  // O(1) lookup from original sheet row index -> current filtered/sorted row index for keyboard navigation.
  const origRowToIndex = useMemo(() => {
    const m = new Map<number, number>();
    for (let i = 0; i < indexedRows.length; i++) {
      const r = indexedRows[i];
      if (r) m.set(r.origRow, i);
    }
    return m;
  }, [indexedRows]);

  // Compute live numeric summary stats for the active column when a cell is selected.
  const columnStats = useMemo(() => {
    if (!selectedCell) return null;
    const col = selectedCell.col;
    let count = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < indexedRows.length; i++) {
      const n = numericValue(indexedRows[i]?.cells[col]);
      if (n !== null) {
        count++;
        sum += n;
        if (n < min) min = n;
        if (n > max) max = n;
      }
    }
    if (count < 2) return null;
    return {
      colLabel: headerRow ? cellText(headerRow[col]) || columnName(col) : columnName(col),
      count,
      sum,
      avg: sum / count,
      min,
      max,
    };
  }, [selectedCell, indexedRows, headerRow]);

  const shouldVirtualizeCols = sheet.columns > HORIZONTAL_VIRTUALIZE_THRESHOLD;
  const saved = usePreviewPosition(scrollRef, { remember: !needle && !sort });
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: shouldVirtualizeCols ? sheet.columns : 0,
    getScrollElement: () => scrollRef.current,
    initialOffset: () => scrollRef.current?.scrollLeft ?? saved?.left ?? 0,
    estimateSize: (index) => colWidths[index] ?? 130,
    overscan: 6,
    paddingStart: ROW_NUM_COL_WIDTH,
    initialRect: DEFAULT_VIRTUAL_RECT,
    observeElementRect: observeNonZeroElementRect,
    enabled: shouldVirtualizeCols,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure column virtualizer whenever column widths change
  useEffect(() => {
    if (shouldVirtualizeCols) colVirtualizer.measure();
  }, [shouldVirtualizeCols, colWidths, colVirtualizer]);

  const virtualCols = shouldVirtualizeCols ? colVirtualizer.getVirtualItems() : [];
  const firstVCol = virtualCols[0];
  const lastVCol = virtualCols[virtualCols.length - 1];
  const firstColIdx = firstVCol?.index ?? 0;
  const lastColIdx = lastVCol?.index ?? -1;
  const leftColPad = shouldVirtualizeCols && firstVCol ? Math.max(0, firstVCol.start - ROW_NUM_COL_WIDTH) : 0;
  const rightColPad = shouldVirtualizeCols && lastVCol ? Math.max(0, colVirtualizer.getTotalSize() - lastVCol.end) : 0;

  const visibleColumns = useMemo(() => {
    const count = !shouldVirtualizeCols
      ? sheet.columns
      : lastColIdx < firstColIdx
        ? Math.min(sheet.columns, 16)
        : lastColIdx - firstColIdx + 1;
    return Array.from({ length: count }, (_, index) => {
      const col = firstColIdx + index;
      return { col, style: { "--column-start": `${colOffsets[col]}px` } as CSSProperties };
    });
  }, [shouldVirtualizeCols, sheet.columns, firstColIdx, lastColIdx, colOffsets]);

  const scrollToColumn = useCallback(
    (col: number, align: "start" | "auto") => {
      const el = scrollRef.current;
      if (!el || col < 0 || col >= sheet.columns) return;
      const colStart = colOffsets[col] ?? 0;
      const colEnd = colOffsets[col + 1] ?? colStart + (colWidths[col] ?? 130);
      if (align === "start") {
        el.scrollLeft = colStart;
        return;
      }
      const viewportW = Math.max(0, el.clientWidth - ROW_NUM_COL_WIDTH);
      if (colStart < el.scrollLeft) {
        el.scrollLeft = colStart;
      } else if (viewportW > 0 && colEnd > el.scrollLeft + viewportW) {
        el.scrollLeft = Math.max(0, colEnd - viewportW);
      }
    },
    [colOffsets, colWidths, sheet.columns],
  );

  // Track the leading visible column group for the wide-table quick-jump picker (> 32 columns).
  const activeColRange = useMemo(() => {
    if (sheet.columns <= COLUMNS_PER_PAGE) return 0;
    const scrollX = shouldVirtualizeCols ? (colVirtualizer.scrollOffset ?? 0) : 0;
    let lead = 0;
    for (let c = 0; c < sheet.columns; c++) {
      if ((colOffsets[c + 1] ?? 0) > scrollX + 4) {
        lead = c;
        break;
      }
    }
    return Math.floor(lead / COLUMNS_PER_PAGE);
  }, [sheet.columns, shouldVirtualizeCols, colVirtualizer.scrollOffset, colOffsets]);

  const shouldVirtualize = indexedRows.length > VIRTUALIZE_THRESHOLD;
  const getItemKey = useCallback((index: number) => indexedRows[index]?.origRow ?? index, [indexedRows]);
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? indexedRows.length : 0,
    getScrollElement: () => scrollRef.current,
    initialOffset: () => scrollRef.current?.scrollTop ?? saved?.top ?? 0,
    estimateSize: () => TABLE_ROW_HEIGHT,
    getItemKey,
    overscan: 16,
    initialRect: DEFAULT_VIRTUAL_RECT,
    observeElementRect: observeNonZeroElementRect,
    enabled: shouldVirtualize,
  });

  const prevScrollKeyRef = useRef({ needle, sort });
  useEffect(() => {
    const prev = prevScrollKeyRef.current;
    prevScrollKeyRef.current = { needle, sort };
    if (prev.needle === needle && prev.sort === sort) return;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [needle, sort]);

  const toggleSort = useCallback((col: number) => {
    setSort((cur) => {
      if (!cur || cur.col !== col) return { col, dir: "asc" };
      if (cur.dir === "asc") return { col, dir: "desc" };
      return null;
    });
  }, []);

  const commitCellEdit = useCallback(
    (origRow: number, col: number, value: string) => {
      if (!onEditRows) return;
      const nextRows = sheet.rows.map((row, idx) => {
        if (idx !== origRow) return row;
        const copy = row.slice();
        while (copy.length <= col) copy.push("");
        copy[col] = value;
        return copy;
      });
      setEditingCell(null);
      onEditRows(nextRows);
    },
    [onEditRows, sheet.rows],
  );

  const handleSelectCell = useCallback((origRow: number, col: number) => {
    setSelectedCell({ origRow, col });
  }, []);
  const handleStartEdit = useCallback((origRow: number, col: number, draft: string) => {
    setEditingCell({ origRow, col, draft });
  }, []);
  const handleDraftChange = useCallback((origRow: number, col: number, draft: string) => {
    setEditingCell({ origRow, col, draft });
  }, []);
  const handleCancelEdit = useCallback(() => setEditingCell(null), []);

  const hasGridData = sheet.rows.length > 0 && sheet.columns > 0;

  const addRow = () => {
    if (!onEditRows) return;
    const blank = Array.from({ length: sheet.columns }, () => "");
    const nextRows = [...sheet.rows, blank];
    onEditRows(nextRows);
    setSelectedCell({ origRow: nextRows.length - 1, col: 0 });
    setEditingCell({ origRow: nextRows.length - 1, col: 0, draft: "" });
    scrollToColumn(0, "start");
  };

  const deleteSelectedRow = () => {
    if (!onEditRows || !selectedCell) return;
    if (useHeader && selectedCell.origRow === 0) return;
    const nextRows = sheet.rows.filter((_, idx) => idx !== selectedCell.origRow);
    setSelectedCell(null);
    setEditingCell(null);
    onEditRows(nextRows);
  };

  const activeCellValue = selectedCell ? cellText(sheet.rows[selectedCell.origRow]?.[selectedCell.col]) : "";
  const activeCellCoord = selectedCell ? `${columnName(selectedCell.col)}${selectedCell.origRow + 1}` : "";
  const activeCellHeader = selectedCell && headerRow ? cellText(headerRow[selectedCell.col]) : "";

  const copyMarkdown = () => {
    const headers = Array.from({ length: sheet.columns }, (_, i) =>
      headerRow ? cellText(headerRow[i]) || columnName(i) : columnName(i),
    );
    const md = serializeMarkdownTable(
      headers,
      indexedRows.map((r) => r.cells),
      sheet.columns,
    );
    void writeClipboardText(md).then((ok) => {
      api.overlays.toast(ok ? t("preview.copied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
    });
  };

  const exportCsv = () => {
    const csv = Papa.unparse(sheet.rows.map((row) => row.map((cell) => cellText(cell))));
    const baseName = exportName.replace(/\.[^.]+$/, "") || "sheet";
    triggerBlobDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${baseName}.csv`);
  };

  const buildTableMenu = (): MenuItem[] => [
    {
      label: t("preview.headerRow"),
      checked: useHeader,
      run: () => setUseHeader((v) => !v),
    },
    ...(onEditRows
      ? [
          { sep: true as const },
          {
            label: t("preview.addRow"),
            icon: "plus" as const,
            run: addRow,
          },
          {
            label: t("preview.deleteRow"),
            icon: "trash" as const,
            danger: true,
            disabled: !selectedCell || (useHeader && selectedCell.origRow === 0),
            run: deleteSelectedRow,
          },
        ]
      : []),
    { sep: true },
    {
      label: t("preview.copyMarkdown"),
      icon: "copy",
      run: copyMarkdown,
    },
    {
      label: t("preview.downloadCsv"),
      icon: "download",
      run: exportCsv,
    },
  ];

  usePreviewHeaderMenu("table", hasGridData ? buildTableMenu : null);

  if (!hasGridData) return <EmptyState surface="stage" scene="files" title={t("preview.sheetEmpty")} />;

  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  const topPad = shouldVirtualize && virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0;
  const bottomPad =
    shouldVirtualize && virtualItems.length > 0
      ? Math.max(0, virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]?.end ?? 0))
      : 0;

  return (
    <>
      <PreviewHeaderControls standaloneMenu={buildTableMenu}>
        <label className="preview-search-box is-inline">
          <Icon name="search" cls="sm" />
          <input
            value={filter}
            placeholder={t("preview.tableFilter")}
            aria-label={t("preview.tableFilter")}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) setFilter("");
            }}
          />
          {filter ? (
            <button type="button" className="ibtn xs" aria-label={t("common.clear")} onClick={() => setFilter("")}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </label>
        {sheet.columns > COLUMNS_PER_PAGE ? (
          <button
            type="button"
            className="btn xs ghost preview-col-picker"
            aria-label={t("preview.columns")}
            aria-haspopup="menu"
            onClick={(e) => {
              const totalColPages = Math.ceil(sheet.columns / COLUMNS_PER_PAGE);
              api.overlays.menu(
                e.currentTarget,
                Array.from({ length: totalColPages }, (_, index) => ({
                  label: `${columnName(index * COLUMNS_PER_PAGE)}–${columnName(Math.min((index + 1) * COLUMNS_PER_PAGE, sheet.columns) - 1)}`,
                  checked: index === activeColRange,
                  run: () => scrollToColumn(index * COLUMNS_PER_PAGE, "start"),
                })),
              );
            }}
          >
            <span>
              {columnName(activeColRange * COLUMNS_PER_PAGE)}–
              {columnName(Math.min((activeColRange + 1) * COLUMNS_PER_PAGE, sheet.columns) - 1)}
            </span>
            <Icon name="down" cls="xs" />
          </button>
        ) : null}
        {parsing ? (
          <span className="preview-meta" role="status" aria-label={t("preview.parsing")} style={PARSING_PILL_STYLE}>
            <span className="spin" aria-hidden="true" />
          </span>
        ) : null}
      </PreviewHeaderControls>

      {selectedCell ? (
        <div className="preview-cell-bar">
          <span className="preview-cell-coord mono">{activeCellCoord}</span>
          {activeCellHeader ? <span className="preview-cell-col-lbl ell">{activeCellHeader}</span> : null}
          {onEditRows ? (
            <input
              className="preview-cell-input"
              aria-label={t("preview.editCell")}
              value={
                editingCell && editingCell.origRow === selectedCell.origRow && editingCell.col === selectedCell.col
                  ? editingCell.draft
                  : activeCellValue
              }
              onFocus={() =>
                setEditingCell({ origRow: selectedCell.origRow, col: selectedCell.col, draft: activeCellValue })
              }
              onChange={(e) =>
                setEditingCell({ origRow: selectedCell.origRow, col: selectedCell.col, draft: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && editingCell) {
                  e.preventDefault();
                  commitCellEdit(editingCell.origRow, editingCell.col, editingCell.draft);
                } else if (e.key === "Escape") {
                  setEditingCell(null);
                }
              }}
              onBlur={() => {
                if (
                  editingCell &&
                  editingCell.origRow === selectedCell.origRow &&
                  editingCell.col === selectedCell.col &&
                  editingCell.draft !== activeCellValue
                ) {
                  commitCellEdit(editingCell.origRow, editingCell.col, editingCell.draft);
                } else {
                  setEditingCell(null);
                }
              }}
            />
          ) : (
            <span className="preview-cell-text">{activeCellValue || "—"}</span>
          )}
          <button
            type="button"
            className="ibtn xs"
            data-tip={t("common.copy")}
            aria-label={t("common.copy")}
            onClick={() => {
              void writeClipboardText(activeCellValue).then((ok) => {
                api.overlays.toast(ok ? t("preview.copied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
              });
            }}
          >
            <Icon name="copy" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn xs"
            aria-label={t("common.close")}
            onClick={() => {
              setEditingCell(null);
              setSelectedCell(null);
            }}
          >
            <Icon name="x" cls="xs" />
          </button>
        </div>
      ) : null}

      {notice || sheet.limited ? (
        <div className="preview-notice">
          {notice}
          {notice && sheet.limited ? " " : ""}
          {sheet.limited ? t("preview.tableLimited") : ""}
        </div>
      ) : null}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: spreadsheet arrow-key navigation across cells */}
      <div
        ref={scrollRef}
        className="preview-scroll preview-grid"
        onScroll={(event) => {
          const grid = event.currentTarget;
          const left = Math.max(0, grid.scrollLeft);
          clipTableBody(event);
          grid.toggleAttribute("data-scrolled-x", left > 0);
          grid.style.setProperty("--grid-scroll-x", `${left}px`);
        }}
        onKeyDown={(e) => {
          if (editingCell || !selectedCell || (e.target as HTMLElement).tagName === "INPUT") return;
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
            e.preventDefault();
            void writeClipboardText(activeCellValue).then((ok) => {
              if (ok) api.overlays.toast(t("preview.copied"), { kind: "ok" });
            });
            return;
          }
          // Leave tab navigation to the shell while keeping plain Tab and Shift+Tab for cells.
          if ((e.key === "Tab" || e.key.startsWith("Arrow")) && (e.ctrlKey || e.metaKey || e.altKey)) return;
          const curIdx = origRowToIndex.get(selectedCell.origRow);
          if (curIdx === undefined) return;
          let nextIdx = curIdx;
          let nextCol = selectedCell.col;
          if (e.key === "ArrowDown") nextIdx = Math.min(indexedRows.length - 1, curIdx + 1);
          else if (e.key === "ArrowUp") nextIdx = Math.max(0, curIdx - 1);
          else if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey))
            nextCol = Math.min(sheet.columns - 1, selectedCell.col + 1);
          else if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey))
            nextCol = Math.max(0, selectedCell.col - 1);
          else if (e.key === "Enter" && onEditRows) {
            e.preventDefault();
            setEditingCell({ origRow: selectedCell.origRow, col: selectedCell.col, draft: activeCellValue });
            return;
          } else {
            return;
          }
          e.preventDefault();
          const targetRow = indexedRows[nextIdx];
          if (!targetRow) return;
          setSelectedCell({ origRow: targetRow.origRow, col: nextCol });
          if (shouldVirtualize && nextIdx !== curIdx) virtualizer.scrollToIndex(nextIdx, { align: "auto" });
          if (nextCol !== selectedCell.col) scrollToColumn(nextCol, "auto");
        }}
      >
        {indexedRows.length === 0 && needle ? (
          <div className="preview-grid-empty">
            <p className="preview-meta">{t("preview.tableNoMatches")}</p>
            <button type="button" className="btn sm ghost" onClick={() => setFilter("")}>
              {t("preview.tableClearFilter")}
            </button>
          </div>
        ) : (
          <table
            aria-label={sheet.name || t("preview.sheet")}
            style={{ width: ROW_NUM_COL_WIDTH + (colOffsets[sheet.columns] ?? 0) }}
          >
            <colgroup>
              <col style={{ width: ROW_NUM_COL_WIDTH }} />
              {leftColPad > 0 ? <col style={{ width: leftColPad }} /> : null}
              {visibleColumns.map(({ col }) => (
                <col key={col} style={{ width: colWidths[col] ?? 130 }} />
              ))}
              {rightColPad > 0 ? <col style={{ width: rightColPad }} /> : null}
            </colgroup>
            <thead>
              <tr>
                <th scope="col">#</th>
                {leftColPad > 0 ? <th style={COL_SPACER_TH_STYLE} /> : null}
                {visibleColumns.map(({ col, style }) => {
                  const headerLabel = headerRow ? cellText(headerRow[col]) : "";
                  const activeSort = sort?.col === col ? sort.dir : null;
                  return (
                    <th
                      scope="col"
                      key={col}
                      className="preview-col-th"
                      style={style}
                      aria-sort={activeSort === "asc" ? "ascending" : activeSort === "desc" ? "descending" : "none"}
                    >
                      <button type="button" className="preview-col-sort" onClick={() => toggleSort(col)}>
                        <span className="preview-col-letter">{columnName(col)}</span>
                        {headerLabel ? <span className="preview-col-name">{headerLabel}</span> : null}
                        {activeSort ? (
                          <span className="preview-sort-arrow" aria-hidden="true">
                            {activeSort === "asc" ? "↑" : "↓"}
                          </span>
                        ) : null}
                      </button>
                    </th>
                  );
                })}
                {rightColPad > 0 ? <th style={COL_SPACER_TH_STYLE} /> : null}
              </tr>
            </thead>
            <tbody>
              {shouldVirtualize ? (
                <>
                  {topPad > 0 ? (
                    <tr className="preview-grid-spacer">
                      <td
                        colSpan={visibleColumns.length + 1 + (leftColPad > 0 ? 1 : 0) + (rightColPad > 0 ? 1 : 0)}
                        style={{ height: topPad }}
                      />
                    </tr>
                  ) : null}
                  {virtualItems.map((vRow) => {
                    const row = indexedRows[vRow.index];
                    if (!row) return null;
                    const isRowSelected = selectedCell?.origRow === row.origRow;
                    const isRowEditing = editingCell?.origRow === row.origRow;
                    return (
                      <SheetRow
                        key={row.origRow}
                        rowIndex={vRow.index}
                        origRow={row.origRow}
                        cells={row.cells}
                        visibleColumns={visibleColumns}
                        hasLeftSpacer={leftColPad > 0}
                        hasRightSpacer={rightColPad > 0}
                        selectedCol={isRowSelected ? selectedCell.col : null}
                        editingCol={isRowEditing ? editingCell.col : null}
                        editingDraft={isRowEditing ? editingCell.draft : ""}
                        needle={needle}
                        canEdit={Boolean(onEditRows)}
                        onSelectCell={handleSelectCell}
                        onStartEdit={handleStartEdit}
                        onDraftChange={handleDraftChange}
                        onCommitEdit={commitCellEdit}
                        onCancelEdit={handleCancelEdit}
                      />
                    );
                  })}
                  {bottomPad > 0 ? (
                    <tr className="preview-grid-spacer">
                      <td
                        colSpan={visibleColumns.length + 1 + (leftColPad > 0 ? 1 : 0) + (rightColPad > 0 ? 1 : 0)}
                        style={{ height: bottomPad }}
                      />
                    </tr>
                  ) : null}
                </>
              ) : (
                indexedRows.map(({ origRow, cells }, idx) => {
                  const isRowSelected = selectedCell?.origRow === origRow;
                  const isRowEditing = editingCell?.origRow === origRow;
                  return (
                    <SheetRow
                      key={origRow}
                      rowIndex={idx}
                      origRow={origRow}
                      cells={cells}
                      visibleColumns={visibleColumns}
                      hasLeftSpacer={leftColPad > 0}
                      hasRightSpacer={rightColPad > 0}
                      selectedCol={isRowSelected ? selectedCell.col : null}
                      editingCol={isRowEditing ? editingCell.col : null}
                      editingDraft={isRowEditing ? editingCell.draft : ""}
                      needle={needle}
                      canEdit={Boolean(onEditRows)}
                      onSelectCell={handleSelectCell}
                      onStartEdit={handleStartEdit}
                      onDraftChange={handleDraftChange}
                      onCommitEdit={commitCellEdit}
                      onCancelEdit={handleCancelEdit}
                    />
                  );
                })
              )}
            </tbody>
          </table>
        )}
      </div>

      <div className="table-status" role="status" aria-live="off">
        {sheetTabs}
        <span className="num table-status-size">
          {needle
            ? t("preview.tableFiltered", { shown: indexedRows.length, total: sheet.rows.length - dataStartIndex })
            : t("preview.tableSize", { rows: sheet.rows.length, cols: sheet.columns })}
        </span>
        {columnStats ? (
          <>
            <span className="editor-status-sep" aria-hidden="true" />
            <span className="table-stats-col">{columnStats.colLabel}</span>
            <span className="num">{t("preview.tableCount", { n: columnStats.count })}</span>
            <span className="num">
              {t("preview.tableStats", {
                sum: formatStatNumber(columnStats.sum, locale),
                avg: formatStatNumber(columnStats.avg, locale),
              })}
            </span>
            <span className="table-stats-range num">
              {t("preview.tableRange", {
                min: formatStatNumber(columnStats.min, locale),
                max: formatStatNumber(columnStats.max, locale),
              })}
            </span>
          </>
        ) : null}
      </div>
    </>
  );
}
