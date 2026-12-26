// Concentric History session card stream, search match snippets with safe <mark> highlights,
// context menus, cursor pagination, empty/loading states, and Tier 4 floating glass batch bar.

import {
  type HighlightRange,
  type HistorySearchHit,
  type HistorySessionSummary,
  parseHistoryQuery,
  parseSessionIdentifier,
} from "@ramulus/core";
import { Fragment, type MouseEvent, useCallback, useMemo, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../../icons.tsx";
import { historyCopyItems } from "../../model/entity-copy.ts";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";
import { foldSubmenu, type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { HostChip } from "../../workbench/HostChip.tsx";
import { openLocalSessionImportDialog } from "./QuickHistoryImport.tsx";
import {
  fileBasename,
  formatCostUsd,
  formatExactTimestamp,
  formatRelativeTime,
  formatTokensCompact,
  HISTORY_FIELD_LABELS,
  type HistoryPreviewJump,
  splitHighlightSegments,
  useHistoryUi,
} from "./store.ts";

export interface HistorySessionActions {
  openInWorkbench: (session: HistorySessionSummary, jump?: HistoryPreviewJump) => void;
  restoreAndOpen: (session: HistorySessionSummary, jump?: HistoryPreviewJump) => Promise<void>;
  forkSession: (session: HistorySessionSummary, fromTurnId?: string | null) => Promise<string | null | undefined>;
  copyContext: (session: HistorySessionSummary, upToTurnId?: string | null) => Promise<void>;
  handOff: (session: HistorySessionSummary, upToTurnId?: string | null) => Promise<void>;
  exportSession: (session: HistorySessionSummary, format: "markdown" | "json") => Promise<void>;
  archiveSingle: (session: HistorySessionSummary) => Promise<void>;
}

/** Safe pure-React text highlighter using exact UTF-16 ranges (never uses dangerouslySetInnerHTML). */
export function HighlightText({
  text,
  ranges,
  needles,
}: {
  text: string;
  ranges?: readonly HighlightRange[] | null | undefined;
  needles?: readonly string[] | null | undefined;
}) {
  const segments = useMemo(() => {
    const raw = splitHighlightSegments(text, ranges, needles);
    let offset = 0;
    return raw.map((seg) => {
      const start = offset;
      offset += seg.text.length;
      return { ...seg, key: `${seg.mark ? "m" : "t"}-${start}` };
    });
  }, [text, ranges, needles]);
  return (
    <>
      {segments.map((seg) =>
        seg.mark ? (
          <mark key={seg.key} className="hist-mark">
            {seg.text}
          </mark>
        ) : (
          <Fragment key={seg.key}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
}

interface RenderEntry {
  session: HistorySessionSummary;
  hit: HistorySearchHit | null;
}

function parseBatchCount(raw: string | undefined, fallbackArrayRaw: string | undefined): number {
  if (raw !== undefined) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (fallbackArrayRaw) {
    try {
      const arr = JSON.parse(fallbackArrayRaw) as unknown;
      if (Array.isArray(arr)) return arr.length;
    } catch {
      /* ignore */
    }
  }
  return 0;
}

export function HistoryList({
  items,
  hits,
  isSearchMode,
  loading,
  error,
  hasSearchHint,
  loadingMore,
  nextCursor,
  hasAnyFilter,
  onLoadMore,
  actions,
}: {
  items: readonly HistorySessionSummary[];
  hits: readonly HistorySearchHit[];
  isSearchMode: boolean;
  loading: boolean;
  error: string | null;
  hasSearchHint: boolean;
  loadingMore: boolean;
  nextCursor: string | null;
  hasAnyFilter: boolean;
  onLoadMore: () => void;
  actions: HistorySessionActions;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostStore();
  const overlays = useOverlays();
  const hostSources = useHostTree((s) => s.hostSources);

  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const selectedKey = useHistoryUi((s) => s.selectedKey);
  const selectMode = useHistoryUi((s) => s.selectMode);
  const selectedKeys = useHistoryUi((s) => s.selectedKeys);

  const selectPreview = useHistoryUi((s) => s.selectPreview);
  const toggleSelectedKey = useHistoryUi((s) => s.toggleSelectedKey);
  const setSelectMode = useHistoryUi((s) => s.setSelectMode);
  const clearSelection = useHistoryUi((s) => s.clearSelection);
  const clearFilters = useHistoryUi((s) => s.clearFilters);
  const bumpRefresh = useHistoryUi((s) => s.bumpRefresh);

  const [batchBusy, setBatchBusy] = useState(false);

  const hostSourceById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof hostSources>[number]>();
    for (const src of hostSources ?? []) {
      map.set(src.key, src);
      if (src.host?.id) map.set(src.host.id, src);
    }
    return map;
  }, [hostSources]);
  const multiHost = (hostSources?.filter((s) => s.enabled).length ?? 0) > 1;

  const highlightNeedles = useMemo(() => {
    if (!isSearchMode || !submittedQuery.trim()) return [];
    const parsed = parseHistoryQuery(submittedQuery);
    return parsed.terms;
  }, [isSearchMode, submittedQuery]);

  const entries: RenderEntry[] = useMemo(
    () =>
      isSearchMode
        ? hits.map((h) => ({ session: h.session, hit: h }))
        : items.map((session) => ({ session, hit: null })),
    [hits, isSearchMode, items],
  );

  const sessionByKey = useMemo(() => new Map(entries.map((e) => [e.session.key, e.session])), [entries]);

  const buildMenuItems = useCallback(
    (session: HistorySessionSummary): MenuItem[] => {
      const exportEntry = foldSubmenu(t("chat.export"), "download", [
        {
          label: t("history.preview.exportMd"),
          icon: "download",
          run: () => void actions.exportSession(session, "markdown"),
        },
        {
          label: t("history.preview.exportJson"),
          icon: "code",
          run: () => void actions.exportSession(session, "json"),
        },
      ]);

      const identity = historyCopyItems(api, session);
      if (session.archived) {
        return [
          {
            label: t("history.preview.restoreAndOpen"),
            icon: "reset",
            run: () => void actions.restoreAndOpen(session),
          },
          {
            label: t("history.preview.openReadOnly"),
            icon: "externalLink",
            run: () => actions.openInWorkbench(session),
          },
          {
            label: t("history.preview.fork"),
            icon: "branch",
            run: () => void actions.forkSession(session),
          },
          {
            label: t("history.preview.copyContext"),
            icon: "copy",
            run: () => void actions.copyContext(session),
          },
          {
            label: t("history.preview.handoff"),
            icon: "agent",
            run: () => void actions.handOff(session),
          },
          { sep: true },
          ...identity,
          ...exportEntry,
        ];
      }

      return [
        {
          label: t("history.preview.openWorkbench"),
          icon: "externalLink",
          run: () => actions.openInWorkbench(session),
        },
        {
          label: t("history.preview.fork"),
          icon: "branch",
          run: () => void actions.forkSession(session),
        },
        {
          label: t("history.preview.copyContext"),
          icon: "copy",
          run: () => void actions.copyContext(session),
        },
        {
          label: t("history.preview.handoff"),
          icon: "agent",
          run: () => void actions.handOff(session),
        },
        { sep: true },
        ...identity,
        ...exportEntry,
        { sep: true },
        {
          label: t("agent.archive"),
          icon: "archive",
          run: () => void actions.archiveSingle(session),
        },
      ];
    },
    [actions, api, t],
  );

  const openContextMenu = useCallback(
    (e: MouseEvent<HTMLElement>, session: HistorySessionSummary, fromPoint: boolean) => {
      e.preventDefault();
      e.stopPropagation();
      overlays.menu(
        e.currentTarget,
        buildMenuItems(session),
        fromPoint ? { point: { x: e.clientX, y: e.clientY } } : { align: "end" },
      );
    },
    [buildMenuItems, overlays],
  );

  const selectedAgentIds = useMemo(() => {
    const out: string[] = [];
    for (const k of selectedKeys) {
      const s = sessionByKey.get(k);
      if (s?.origin === "ramulus" && s.agentId) {
        out.push(s.agentId);
      } else {
        const parsed = parseSessionIdentifier(k, { allowBareAgentId: false });
        if (parsed?.kind === "ramulus") out.push(parsed.agentId);
      }
    }
    return out;
  }, [selectedKeys, sessionByKey]);

  const runBatchArchive = useCallback(
    async (archived: boolean) => {
      if (batchBusy || selectedAgentIds.length === 0) return;
      setBatchBusy(true);
      try {
        const res = await runCommand(host, "agent.archiveBatch", {
          agentIds: selectedAgentIds,
          archived,
        });
        if (res.error) {
          overlays.toast(res.error, { kind: "err" });
          return;
        }
        const okCount = parseBatchCount(res.receipt?.result?.succeededCount, res.receipt?.result?.succeeded);
        const blockedCount = parseBatchCount(res.receipt?.result?.blockedCount, res.receipt?.result?.blocked);
        if (blockedCount > 0) {
          overlays.toast(t("history.batchPartial", { ok: okCount, blocked: blockedCount }), {
            kind: okCount > 0 ? "info" : "err",
          });
        } else {
          overlays.toast(t("history.batchDone", { ok: okCount || selectedAgentIds.length }), { kind: "ok" });
        }
        clearSelection();
        bumpRefresh();
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, bumpRefresh, clearSelection, host, overlays, selectedAgentIds, t],
  );

  const showSkeleton = useDelayedPending(loading && entries.length === 0, 150);

  if (error) {
    return (
      <div className="hist-empty-wrap" role="alert">
        <EmptyState
          surface="destination"
          scene="error"
          tone="error"
          title={error}
          actions={
            <button type="button" className="btn primary" onClick={bumpRefresh}>
              {t("common.retry")}
            </button>
          }
        />
      </div>
    );
  }

  if (loading && entries.length === 0) {
    if (!showSkeleton) {
      return <section className="hist-list" aria-busy="true" aria-label={t("history.title")} />;
    }
    return (
      <section className="hist-list" aria-busy="true" aria-label={t("history.title")}>
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="hist-card hist-skeleton" aria-hidden="true">
            <div className="hist-skel-row">
              <span className="hist-skel-tile" />
              <div className="hist-skel-col">
                <span className="hist-skel-line lg" />
                <span className="hist-skel-line sm" />
              </div>
            </div>
            <span className="hist-skel-line md" />
          </div>
        ))}
      </section>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="hist-empty-wrap">
        {hasAnyFilter ? (
          <EmptyState
            surface="destination"
            scene="search"
            title={t("history.noMatchesTitle")}
            {...(hasSearchHint ? {} : { body: t("history.noMatchesBody") })}
            actions={
              <button type="button" className="btn" onClick={clearFilters}>
                <span>{t("history.clearFilters")}</span>
              </button>
            }
          />
        ) : (
          <EmptyState
            surface="destination"
            scene="history"
            title={t("history.emptyTitle")}
            body={t("history.emptyBody")}
            actions={
              api.host.client.listNativeSessions ? (
                <button
                  type="button"
                  className="btn primary"
                  aria-haspopup="dialog"
                  onClick={() => openLocalSessionImportDialog(api)}
                >
                  <Icon name="importData" cls="sm" />
                  <span>{t("history.importLocal.button")}</span>
                </button>
              ) : undefined
            }
          />
        )}
      </div>
    );
  }

  return (
    <div className="hist-list-wrap">
      <ul className="hist-list" aria-label={t("history.title")}>
        {entries.map(({ session, hit }) => {
          const isSelected = selectedKey === session.key;
          const isBatchChecked = selectedKeys.includes(session.key);
          const batchSelectable = Boolean(session.agentId);
          const tokStr = formatTokensCompact(session.inputTokens, session.outputTokens);
          const costStr = formatCostUsd(session.costUsd);
          const spaceLabel = [session.projectName, session.workspaceName].filter(Boolean).join(" / ");
          const visibleFiles = session.modifiedFiles.slice(0, 3);
          const extraFileCount = Math.max(0, session.modifiedFiles.length - 3);
          const hostSrc = hostSourceById.get(session.hostId);
          const showStateGlyph = Boolean(session.state && session.state !== "idle");

          const handleCardActivate = () => {
            if (selectMode) {
              if (batchSelectable) toggleSelectedKey(session.key);
              return;
            }
            const firstSnip = hit?.snippets[0];
            selectPreview(session, {
              turnIndex: firstSnip?.turnIndex ?? null,
              itemId: firstSnip?.itemId ?? null,
              query: isSearchMode ? submittedQuery : null,
            });
          };

          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation lives on the primary .hist-card-open button inside
            <li
              key={session.key}
              className="hist-card"
              data-origin={session.origin}
              data-archived={session.archived ? "true" : undefined}
              data-selected={isSelected ? "true" : undefined}
              data-checked={isBatchChecked ? "true" : undefined}
              onClick={(e) => {
                if ((e.target as HTMLElement | null)?.closest("button, a, input")) return;
                handleCardActivate();
              }}
              onContextMenu={(e) => openContextMenu(e, session, true)}
            >
              <div className="hist-card-row1">
                {selectMode ? (
                  // biome-ignore lint/a11y/useSemanticElements: circular selection control matching Ramulus shape language
                  <button
                    type="button"
                    role="checkbox"
                    className={`hist-check${isBatchChecked ? " is-on" : ""}`}
                    aria-checked={isBatchChecked}
                    aria-label={session.title}
                    disabled={!batchSelectable}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (batchSelectable) toggleSelectedKey(session.key);
                    }}
                  >
                    {isBatchChecked ? <Icon name="check" cls="xs" /> : null}
                  </button>
                ) : null}

                <span className="dtile hist-tile" aria-hidden="true">
                  <ExecLogo executor={session.executor} />
                  {showStateGlyph && session.state ? (
                    <span className="dbadge">
                      <Glyph state={session.state} label={session.state} />
                    </span>
                  ) : null}
                </span>

                <div className="hist-card-head">
                  <div className="hist-title-line">
                    <button
                      type="button"
                      className="hist-card-open"
                      onClick={handleCardActivate}
                      aria-current={isSelected ? "true" : undefined}
                    >
                      <span className="hist-card-title">
                        <HighlightText text={session.title} needles={highlightNeedles} />
                      </span>
                    </button>

                    <div className="hist-badges">
                      {session.archived ? (
                        <span className="tag hist-tag-archived">{t("history.badge.archived")}</span>
                      ) : null}
                      {session.nativeRef ? (
                        <span className="tag hist-tag-linked">{t("history.badge.linkedNative")}</span>
                      ) : null}
                      {session.cachedOffline ? <span className="tag att">{t("history.cachedOffline")}</span> : null}
                      {session.scheduleId ? (
                        <span className="hist-ic-tag" title={t("history.flag.schedule")}>
                          <Icon name="calendarClock" cls="xs" />
                        </span>
                      ) : null}
                      {session.forkOf ? (
                        <span className="hist-ic-tag" title={t("history.flag.fork")}>
                          <Icon name="branch" cls="xs" />
                        </span>
                      ) : null}
                      {hit && hit.matchCount > 0 ? (
                        <span className="tag ok num hist-match-badge">
                          {t("history.matchCount", { n: hit.matchCount })}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="hist-meta">
                    <span className="hist-meta-space ell" title={session.workspacePath ?? spaceLabel}>
                      {spaceLabel}
                      {session.branch ? (
                        <>
                          <span className="hist-dot" aria-hidden="true">
                            ·
                          </span>
                          <span className="mono">{session.branch}</span>
                        </>
                      ) : null}
                    </span>

                    {multiHost || (hostSrc && !hostSrc.local) ? (
                      <HostChip source={hostSrc} fallbackName={session.hostName} showLocal={multiHost} />
                    ) : null}

                    <time className="num hist-meta-item" title={formatExactTimestamp(session.updatedAt, locale)}>
                      {formatRelativeTime(session.updatedAt, t)}
                    </time>

                    <span className="num hist-meta-item">{t("history.turns", { n: session.turnCount })}</span>

                    {tokStr ? <span className="num hist-meta-item">{tokStr}</span> : null}
                    {costStr ? <span className="num hist-meta-item">{costStr}</span> : null}
                  </div>
                </div>

                <div className="hist-card-acts">
                  <button
                    type="button"
                    className="ibtn sm hist-more-btn"
                    aria-label={t("mob.moreActions")}
                    onClick={(e) => openContextMenu(e, session, false)}
                  >
                    <Icon name="more" cls="sm" />
                  </button>
                </div>
              </div>

              {visibleFiles.length > 0 ? (
                <div className="hist-files">
                  {visibleFiles.map((f) => (
                    <span key={f} className="hist-file-chip mono" title={f}>
                      <Icon name="file" cls="xs" />
                      <span className="ell">{fileBasename(f)}</span>
                    </span>
                  ))}
                  {extraFileCount > 0 ? <span className="hist-file-more num">+{extraFileCount}</span> : null}
                </div>
              ) : null}

              {(() => {
                const bodySnippets = hit ? hit.snippets.filter((sn) => sn.field !== "title").slice(0, 3) : [];
                if (bodySnippets.length > 0) {
                  const seen = new Map<string, number>();
                  return (
                    <div className="hist-snippets">
                      {bodySnippets.map((sn) => {
                        const base = `${sn.itemId ?? sn.field}:${sn.turnIndex ?? ""}:${sn.contextLabel ?? ""}:${sn.text}`;
                        const occ = (seen.get(base) ?? 0) + 1;
                        seen.set(base, occ);
                        return (
                          <button
                            key={`${base}#${occ}`}
                            type="button"
                            className="hist-snippet"
                            onClick={(e) => {
                              e.stopPropagation();
                              selectPreview(session, {
                                turnIndex: sn.turnIndex,
                                itemId: sn.itemId,
                                query: submittedQuery,
                              });
                            }}
                          >
                            <span className="hist-snippet-meta">
                              {sn.turnIndex != null ? (
                                <span className="hist-turn-pill num">#T{sn.turnIndex}</span>
                              ) : null}
                              <span className="hist-field-pill">{t(HISTORY_FIELD_LABELS[sn.field])}</span>
                              {sn.contextLabel ? (
                                <span className="hist-ctx-lbl mono ell">{fileBasename(sn.contextLabel)}</span>
                              ) : null}
                            </span>
                            <span className="hist-snippet-text">
                              <HighlightText text={sn.text} ranges={sn.highlights} />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                }
                return session.preview ? <p className="hist-preview-line clamp2">{session.preview}</p> : null;
              })()}
            </li>
          );
        })}
      </ul>

      {nextCursor ? (
        <div className="hist-load-more">
          <LoadMoreButton
            pending={loadingMore}
            disabled={loading}
            icon="down"
            label={t("history.loadMore")}
            onClick={onLoadMore}
          />
        </div>
      ) : null}

      {selectMode ? (
        <section className="hist-batch-bar" aria-label={t("history.selectedCount", { n: selectedAgentIds.length })}>
          <span className="hist-batch-count num">{t("history.selectedCount", { n: selectedAgentIds.length })}</span>
          <div className="hist-batch-acts">
            <button
              type="button"
              className="btn sm"
              disabled={batchBusy || selectedAgentIds.length === 0}
              onClick={() => void runBatchArchive(true)}
            >
              <Icon name="archive" cls="xs" />
              <span>{t("history.batchArchive")}</span>
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={batchBusy || selectedAgentIds.length === 0}
              onClick={() => void runBatchArchive(false)}
            >
              <Icon name="reset" cls="xs" />
              <span>{t("history.batchRestore")}</span>
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setSelectMode(false)}>
              {t("history.selectDone")}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
