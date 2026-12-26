// Workspace / Project History dialog powered directly by Ramulus's fast SQLite + FTS5 History pipeline
// (`GET /api/history/sessions` & `GET /api/history/search`). Replaces external CLI scanning on the
// New Conversation composer "History" button with instant recall, search, preview snippets, and actions.
import { historyCopyItems } from "../../model/entity-copy.ts";
import "./history.css";
import {
  type HistoryLifecycleFilter,
  type HistorySearchHit,
  type HistorySessionSummary,
  parseHistoryQuery,
  type Workspace,
} from "@ramulus/core";
import { type KeyboardEvent, type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { WizardFooter, WizardHead, WizardStep } from "../../ui/Wizard.tsx";
import { copyAgentContext, forkAgentWithFeedback, handOffAgentContext } from "../../workbench/actions.tsx";
import { agentKey } from "../../workbench/keys.ts";
import { requestConversationJump, requestHistoryFocus } from "../../workbench/model/conversation-jump.ts";
import { HighlightText } from "./HistoryList.tsx";
import {
  fileBasename,
  formatExactTimestamp,
  formatRelativeTime,
  formatTokensCompact,
  HISTORY_FIELD_LABELS,
  type HistoryPreviewJump,
  useHistoryUi,
} from "./store.ts";

import { useHistoryPages } from "./use-history-pages.ts";

type PickerScope = "workspace" | "project";

interface RenderEntry {
  session: HistorySessionSummary;
  hit: HistorySearchHit | null;
}

const PAGE_LIMIT = 30;

export function WorkspaceHistoryDialog({
  workspace,
  close,
  onOpenLocalImport,
}: {
  workspace: Workspace;
  close: () => void;
  onOpenLocalImport?: (() => void) | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const locale = useLocale();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";

  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const project = useMemo(
    () => projects.find((p) => p.id === workspace.projectId) ?? null,
    [projects, workspace.projectId],
  );
  const projectWorkspaces = useMemo(
    () => workspaces.filter((w) => w.projectId === workspace.projectId && !w.archived),
    [workspaces, workspace.projectId],
  );
  const hasProjectScope = Boolean(workspace.projectId) && projectWorkspaces.length > 1;

  const [scope, setScope] = useState<PickerScope>("workspace");
  const [lifecycle, setLifecycle] = useState<HistoryLifecycleFilter>("all");
  const [queryText, setQueryText] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);
  const isSearchMode = submittedQuery.trim().length > 0;

  useEffect(() => {
    if (!isVirtualKb) {
      requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    }
  }, [isVirtualKb]);

  // 180ms debounced FTS5 search commit
  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed === submittedQuery) return;
    const timer = setTimeout(() => {
      setSubmittedQuery(trimmed);
    }, 180);
    return () => clearTimeout(timer);
  }, [queryText, submittedQuery]);

  const query = useMemo(
    () => ({
      ...(scope === "project" && workspace.projectId
        ? { projectId: workspace.projectId }
        : { workspaceId: workspace.id }),
      ...(lifecycle !== "all" ? { lifecycle } : {}),
      sort: isSearchMode ? ("relevance" as const) : ("updated" as const),
      limit: PAGE_LIMIT,
      tzOffsetMin,
      ...(isSearchMode ? { q: submittedQuery } : {}),
    }),
    [isSearchMode, lifecycle, scope, submittedQuery, tzOffsetMin, workspace.id, workspace.projectId],
  );
  const {
    first,
    items,
    hits,
    totalCount,
    nextCursor,
    hint,
    hostStates,
    loading: effectiveLoading,
    loadingMore,
    loadMore,
    error,
  } = useHistoryPages(query, refreshNonce, { picker: true });
  const lifecycleCounts = first?.facets.byLifecycle;

  const entries: RenderEntry[] = useMemo(
    () =>
      isSearchMode
        ? hits.map((h) => ({ session: h.session, hit: h }))
        : items.map((session) => ({ session, hit: null })),
    [hits, isSearchMode, items],
  );

  // Keep selectedKey valid when list updates (default to first item if previous selection vanished)
  const selectedEntry = useMemo(() => {
    if (entries.length === 0) return null;
    if (selectedKey) {
      const exact = entries.find((e) => e.session.key === selectedKey);
      if (exact) return exact;
    }
    return entries[0] ?? null;
  }, [entries, selectedKey]);

  const highlightNeedles = useMemo(() => {
    if (!isSearchMode || !submittedQuery.trim()) return [];
    return parseHistoryQuery(submittedQuery).terms;
  }, [isSearchMode, submittedQuery]);

  const resolveAgent = useCallback(
    async (agentId: string) => {
      const inStore = host.getState().agents.find((a) => a.id === agentId);
      if (inStore) return inStore;
      if (host.client.agentById) return host.client.agentById(agentId);
      return null;
    },
    [host],
  );

  const openSession = useCallback(
    (session: HistorySessionSummary, jump?: HistoryPreviewJump) => {
      if (!session.agentId) return;
      if (jump?.turnIndex != null || jump?.itemId || jump?.query) {
        requestConversationJump({
          agentId: session.agentId,
          ...(jump.turnIndex != null ? { turnIndex: jump.turnIndex } : {}),
          ...(jump.itemId ? { itemId: jump.itemId } : {}),
          ...(jump.query ? { query: jump.query } : {}),
        });
      }
      close();
      api.openTab(agentKey(session.agentId), { dest: "workbench" });
    },
    [api, close],
  );

  const openOrRestore = useCallback(
    async (session: HistorySessionSummary, jump?: HistoryPreviewJump) => {
      if (!session.agentId || actionBusy) return;
      if (!session.archived) {
        openSession(session, jump);
        return;
      }
      setActionBusy(true);
      try {
        const res = await runCommand(host, "agent.archive", { agentId: session.agentId, archived: false });
        if (res.error) {
          overlays.toast(res.error, { kind: "err" });
          return;
        }
        overlays.toast(t("agent.restored"), { kind: "ok" });
        useHistoryUi.getState().bumpRefresh();
        openSession(session, jump);
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, host, openSession, overlays, t],
  );

  const forkSession = useCallback(
    async (session: HistorySessionSummary) => {
      if (!session.agentId || actionBusy) return;
      setActionBusy(true);
      try {
        const resolved = await resolveAgent(session.agentId);
        if (resolved) {
          close();
          await forkAgentWithFeedback(api, resolved, { isHead: true, toastError: true });
          return;
        }
        const res = await runCommand(host, "agent.fork", { agentId: session.agentId });
        if (res.error) {
          overlays.toast(res.error, { kind: "err" });
          return;
        }
        const newAgentId = res.receipt?.result?.agentId;
        close();
        if (newAgentId) api.openTab(agentKey(newAgentId), { dest: "workbench" });
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, api, close, host, overlays, resolveAgent],
  );

  const copyContext = useCallback(
    async (session: HistorySessionSummary) => {
      if (!session.agentId || actionBusy) return;
      setActionBusy(true);
      try {
        const agent = await resolveAgent(session.agentId);
        if (!agent) {
          overlays.toast(t("agent.copyContextFailed", { message: t("err.notFound") }), { kind: "err" });
          return;
        }
        await copyAgentContext(api, agent);
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, api, overlays, resolveAgent, t],
  );

  const handOffSession = useCallback(
    async (session: HistorySessionSummary) => {
      if (!session.agentId || actionBusy) return;
      setActionBusy(true);
      try {
        const agent = await resolveAgent(session.agentId);
        if (!agent) return;
        close();
        await handOffAgentContext(api, agent);
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, api, close, resolveAgent],
  );

  const openInHistoryDestination = useCallback(
    (selectSessionKey?: string | null) => {
      requestHistoryFocus({
        ...(scope === "project" && workspace.projectId
          ? { projectId: workspace.projectId, seg: "project" as const }
          : { workspaceId: workspace.id, seg: "workspace" as const }),
        lifecycle,
        ...(queryText.trim() ? { query: queryText.trim() } : {}),
        ...(selectSessionKey ? { selectKey: selectSessionKey } : {}),
        focusInput: !selectSessionKey,
      });
      close();
      api.go("history");
    },
    [api, close, lifecycle, queryText, scope, workspace.id, workspace.projectId],
  );

  const openRowMenu = useCallback(
    (e: MouseEvent<HTMLElement>, entry: RenderEntry, fromPoint: boolean) => {
      e.preventDefault();
      e.stopPropagation();
      const { session, hit } = entry;
      const firstSnip = hit?.snippets[0];
      const jump: HistoryPreviewJump | undefined = isSearchMode
        ? {
            turnIndex: firstSnip?.turnIndex ?? null,
            itemId: firstSnip?.itemId ?? null,
            query: submittedQuery,
          }
        : undefined;
      const menuItems: MenuItem[] = session.archived
        ? [
            {
              label: t("history.preview.restoreAndOpen"),
              icon: "reset",
              disabled: actionBusy,
              run: () => void openOrRestore(session, jump),
            },
            {
              label: t("history.preview.openReadOnly"),
              icon: "externalLink",
              run: () => openSession(session, jump),
            },
            {
              label: t("history.picker.inspectInHistory"),
              icon: "history",
              run: () => openInHistoryDestination(session.key),
            },
            { sep: true },
            {
              label: t("history.preview.fork"),
              icon: "branch",
              disabled: actionBusy,
              run: () => void forkSession(session),
            },
            {
              label: t("history.preview.copyContext"),
              icon: "copy",
              disabled: actionBusy,
              run: () => void copyContext(session),
            },
            {
              label: t("history.preview.handoff"),
              icon: "agent",
              disabled: actionBusy,
              run: () => void handOffSession(session),
            },
          ]
        : [
            {
              label: t("history.preview.openWorkbench"),
              icon: "externalLink",
              run: () => openSession(session, jump),
            },
            {
              label: t("history.picker.inspectInHistory"),
              icon: "history",
              run: () => openInHistoryDestination(session.key),
            },
            { sep: true },
            {
              label: t("history.preview.fork"),
              icon: "branch",
              disabled: actionBusy,
              run: () => void forkSession(session),
            },
            {
              label: t("history.preview.copyContext"),
              icon: "copy",
              disabled: actionBusy,
              run: () => void copyContext(session),
            },
            {
              label: t("history.preview.handoff"),
              icon: "agent",
              disabled: actionBusy,
              run: () => void handOffSession(session),
            },
          ];
      overlays.menu(
        e.currentTarget,
        [...menuItems, { sep: true }, ...historyCopyItems(api, session)],
        fromPoint ? { point: { x: e.clientX, y: e.clientY } } : { align: "end" },
      );
    },
    [
      actionBusy,
      api,
      copyContext,
      forkSession,
      handOffSession,
      isSearchMode,
      openInHistoryDestination,
      openOrRestore,
      openSession,
      overlays,
      submittedQuery,
      t,
    ],
  );

  const moveSelection = useCallback(
    (delta: number) => {
      if (entries.length === 0) return;
      const curIdx = selectedEntry ? entries.findIndex((e) => e.session.key === selectedEntry.session.key) : -1;
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + entries.length) % entries.length;
      const target = entries[nextIdx];
      if (!target) return;
      setSelectedKey(target.session.key);
      requestAnimationFrame(() => {
        const el = listRef.current?.querySelector<HTMLElement>(`[data-whist-idx="${nextIdx}"]`);
        el?.scrollIntoView({ block: "nearest" });
      });
    },
    [entries, selectedEntry],
  );

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const trimmed = queryText.trim();
      if (trimmed !== submittedQuery) {
        setSubmittedQuery(trimmed);
      } else if (selectedEntry) {
        const firstSnip = selectedEntry.hit?.snippets[0];
        void openOrRestore(
          selectedEntry.session,
          isSearchMode
            ? {
                turnIndex: firstSnip?.turnIndex ?? null,
                itemId: firstSnip?.itemId ?? null,
                query: submittedQuery,
              }
            : undefined,
        );
      }
    } else if (e.key === "Escape" && queryText) {
      e.preventDefault();
      e.stopPropagation();
      setQueryText("");
      setSubmittedQuery("");
    }
  };

  const showSkeleton = useDelayedPending(effectiveLoading && entries.length === 0, 150);
  const offlineHosts = useMemo(() => hostStates.filter((hs) => hs.status !== "online"), [hostStates]);
  const hasFilters = submittedQuery.length > 0 || lifecycle !== "all";
  const selectedSession = selectedEntry?.session ?? null;
  const selectedJump: HistoryPreviewJump | undefined =
    selectedEntry && isSearchMode
      ? {
          turnIndex: selectedEntry.hit?.snippets[0]?.turnIndex ?? null,
          itemId: selectedEntry.hit?.snippets[0]?.itemId ?? null,
          query: submittedQuery,
        }
      : undefined;

  const headingTitle =
    scope === "project" && project
      ? t("history.picker.projectTitle", { name: project.name })
      : t("history.picker.workspaceTitle", { name: workspace.name });

  return (
    <div className="wiz-form whist-form">
      <WizardStep stepKey="workspace-history" cls="whist-step">
        <WizardHead
          title={headingTitle}
          badge={
            !effectiveLoading || entries.length > 0 ? (
              <span className="num">{t("history.countSummary", { count: totalCount })}</span>
            ) : undefined
          }
        />

        <div className="input-wrap whist-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label={t("history.search")}
            placeholder={t("history.search")}
            autoComplete="off"
            value={queryText}
            disabled={actionBusy}
            onChange={(e) => setQueryText(e.currentTarget.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {queryText ? (
            <button
              type="button"
              className="sb-filter-clear"
              aria-label={t("sidebar.clearFilter")}
              onClick={() => {
                setQueryText("");
                setSubmittedQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>

        <div className="whist-controls">
          {hasProjectScope ? (
            <fieldset className="seg whist-seg" aria-label={t("history.groupBy")}>
              <button
                type="button"
                aria-pressed={scope === "workspace"}
                onClick={() => {
                  setScope("workspace");
                  setSelectedKey(null);
                }}
              >
                {t("history.picker.scopeWorkspace")}
              </button>
              <button
                type="button"
                aria-pressed={scope === "project"}
                onClick={() => {
                  setScope("project");
                  setSelectedKey(null);
                }}
              >
                {t("history.picker.scopeProject")}
              </button>
            </fieldset>
          ) : null}

          <fieldset className="seg whist-seg" aria-label={t("dest.filter")}>
            {(["all", "active", "archived"] as const).map((mode) => {
              const labelKey =
                mode === "all"
                  ? "history.lifecycle.all"
                  : mode === "active"
                    ? "history.lifecycle.active"
                    : "history.lifecycle.archived";
              const count =
                mode === "active"
                  ? lifecycleCounts?.active
                  : mode === "archived"
                    ? lifecycleCounts?.archived
                    : undefined;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={lifecycle === mode}
                  onClick={() => {
                    setLifecycle(mode);
                    setSelectedKey(null);
                  }}
                >
                  <span>{t(labelKey)}</span>
                  {count !== undefined && count > 0 ? <span className="whist-seg-cnt num">{count}</span> : null}
                </button>
              );
            })}
          </fieldset>
        </div>

        {offlineHosts.length > 0 ? (
          <div className="hist-banner is-warn whist-banner" role="status">
            <div className="hist-banner-body">
              <Icon name="server" cls="xs" />
              <span>{t("history.offlineBanner", { names: offlineHosts.map((h) => h.hostName).join(", ") })}</span>
            </div>
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                void host.recheck?.({ resetBackoff: true });
                setRefreshNonce((n) => n + 1);
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        {hint ? (
          <div className="hist-banner is-info whist-banner" role="status">
            <div className="hist-banner-body">
              <Icon name="info" cls="xs" />
              <span>{t(hint)}</span>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="whist-empty" role="alert">
            <p className="quick-history-status">{error}</p>
            <button type="button" className="btn sm" onClick={() => setRefreshNonce((n) => n + 1)}>
              {t("common.retry")}
            </button>
          </div>
        ) : effectiveLoading && entries.length === 0 ? (
          showSkeleton ? (
            <div className="whist-scroll" aria-busy="true">
              <div className="whist-skel-list">
                {[0, 1, 2].map((idx) => (
                  <div key={idx} className="whist-row hist-skeleton" aria-hidden="true">
                    <div className="hist-skel-row">
                      <span className="hist-skel-tile" />
                      <div className="hist-skel-col">
                        <span className="hist-skel-line lg" />
                        <span className="hist-skel-line sm" />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="whist-scroll whist-scroll-placeholder" aria-busy="true" />
          )
        ) : entries.length > 0 ? (
          <div className="whist-scroll">
            <ul ref={listRef} className="whist-list" aria-label={headingTitle}>
              {entries.map((entry, idx) => {
                const { session, hit } = entry;
                const isSelected = selectedEntry?.session.key === session.key;
                const showStateGlyph = Boolean(session.state && session.state !== "idle");
                const tokStr = formatTokensCompact(session.inputTokens, session.outputTokens);
                const firstBodySnip = hit?.snippets.find((sn) => sn.field !== "title") ?? null;
                const itemJump: HistoryPreviewJump | undefined = isSearchMode
                  ? {
                      turnIndex: firstBodySnip?.turnIndex ?? hit?.snippets[0]?.turnIndex ?? null,
                      itemId: firstBodySnip?.itemId ?? hit?.snippets[0]?.itemId ?? null,
                      query: submittedQuery,
                    }
                  : undefined;

                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation lives on the primary .whist-row-open button inside
                  <li
                    key={session.key}
                    data-whist-idx={idx}
                    className="whist-row"
                    data-selected={isSelected ? "true" : undefined}
                    data-archived={session.archived ? "true" : undefined}
                    onClick={(e) => {
                      if ((e.target as HTMLElement | null)?.closest("button, a")) return;
                      setSelectedKey(session.key);
                    }}
                    onDoubleClick={(e) => {
                      if ((e.target as HTMLElement | null)?.closest("button, a")) return;
                      void openOrRestore(session, itemJump);
                    }}
                    onContextMenu={(e) => openRowMenu(e, entry, true)}
                  >
                    <div className="whist-row-top">
                      <span className="whist-tile" aria-hidden="true">
                        <ExecLogo executor={session.executor} />
                        {showStateGlyph && session.state ? (
                          <span className="whist-tile-badge">
                            <Glyph state={session.state} label={session.state} />
                          </span>
                        ) : null}
                      </span>

                      <div className="whist-row-main">
                        <div className="whist-title-line">
                          <button
                            type="button"
                            className="whist-row-open"
                            aria-pressed={isSelected}
                            onClick={() => setSelectedKey(session.key)}
                            onDoubleClick={() => void openOrRestore(session, itemJump)}
                          >
                            <span className="whist-row-title">
                              <HighlightText text={session.title} needles={highlightNeedles} />
                            </span>
                          </button>

                          <div className="hist-badges">
                            {session.archived ? (
                              <span className="tag hist-tag-archived">{t("history.badge.archived")}</span>
                            ) : null}
                            {session.cachedOffline ? (
                              <span className="tag att">{t("history.cachedOffline")}</span>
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

                        <div className="whist-meta">
                          <time className="num" title={formatExactTimestamp(session.updatedAt, locale)}>
                            {formatRelativeTime(session.updatedAt, t)}
                          </time>
                          <span className="hist-dot" aria-hidden="true">
                            ·
                          </span>
                          <span className="num">{t("history.turns", { n: session.turnCount })}</span>
                          {scope === "project" && session.workspaceName ? (
                            <>
                              <span className="hist-dot" aria-hidden="true">
                                ·
                              </span>
                              <span className="ell">{session.workspaceName}</span>
                            </>
                          ) : null}
                          {session.branch ? (
                            <>
                              <span className="hist-dot" aria-hidden="true">
                                ·
                              </span>
                              <span className="mono ell whist-branch">{session.branch}</span>
                            </>
                          ) : null}
                          {tokStr ? (
                            <>
                              <span className="hist-dot" aria-hidden="true">
                                ·
                              </span>
                              <span className="num">{tokStr}</span>
                            </>
                          ) : null}
                        </div>
                      </div>

                      <button
                        type="button"
                        className="ibtn sm whist-more-btn"
                        aria-label={t("mob.moreActions")}
                        onClick={(e) => openRowMenu(e, entry, false)}
                      >
                        <Icon name="more" cls="sm" />
                      </button>
                    </div>

                    {firstBodySnip ? (
                      <button
                        type="button"
                        className="hist-snippet whist-snippet"
                        onClick={() =>
                          void openOrRestore(session, {
                            turnIndex: firstBodySnip.turnIndex,
                            itemId: firstBodySnip.itemId,
                            query: submittedQuery,
                          })
                        }
                      >
                        <span className="hist-snippet-meta">
                          {firstBodySnip.turnIndex != null ? (
                            <span className="hist-turn-pill num">#T{firstBodySnip.turnIndex}</span>
                          ) : null}
                          <span className="hist-field-pill">{t(HISTORY_FIELD_LABELS[firstBodySnip.field])}</span>
                          {firstBodySnip.contextLabel ? (
                            <span className="hist-ctx-lbl mono ell">{fileBasename(firstBodySnip.contextLabel)}</span>
                          ) : null}
                        </span>
                        <span className="hist-snippet-text">
                          <HighlightText text={firstBodySnip.text} ranges={firstBodySnip.highlights} />
                        </span>
                      </button>
                    ) : session.preview ? (
                      <p className="whist-preview clamp2">{session.preview}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>

            {nextCursor ? (
              <div className="whist-load-more">
                <LoadMoreButton
                  className="sm"
                  pending={loadingMore}
                  disabled={effectiveLoading}
                  icon="down"
                  label={t("history.loadMore")}
                  onClick={() => void loadMore()}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="whist-empty" role="status">
            <span className="whist-empty-ic" aria-hidden="true">
              <Icon name="history" cls="md" />
            </span>
            <p className="whist-empty-title">
              {hasFilters
                ? t("history.noMatchesTitle")
                : scope === "project"
                  ? t("history.picker.emptyProject")
                  : t("history.picker.emptyWorkspace")}
            </p>
            <div className="whist-empty-acts">
              {hasFilters ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setQueryText("");
                    setSubmittedQuery("");
                    setLifecycle("all");
                  }}
                >
                  <Icon name="x" cls="xs" />
                  <span>{t("history.clearFilters")}</span>
                </button>
              ) : null}
              {!hasFilters && scope === "workspace" && hasProjectScope ? (
                <button type="button" className="btn sm" onClick={() => setScope("project")}>
                  <Icon name="tree" cls="xs" />
                  <span>{t("history.picker.scopeProject")}</span>
                </button>
              ) : null}
              {!hasFilters && onOpenLocalImport ? (
                <button type="button" className="btn sm" onClick={onOpenLocalImport}>
                  <Icon name="importData" cls="xs" />
                  <span>{t("history.importLocal.button")}</span>
                </button>
              ) : null}
            </div>
          </div>
        )}
      </WizardStep>

      <WizardFooter
        left={
          <div className="whist-foot-left">
            <button
              type="button"
              className="btn ghost sm"
              disabled={actionBusy}
              onClick={() => openInHistoryDestination(selectedSession?.key ?? null)}
            >
              <Icon name="externalLink" cls="xs" />
              <span>{t("history.picker.openFull")}</span>
            </button>
            {onOpenLocalImport ? (
              <button type="button" className="btn ghost sm" disabled={actionBusy} onClick={onOpenLocalImport}>
                <Icon name="importData" cls="xs" />
                <span>{t("history.importLocal.button")}</span>
              </button>
            ) : null}
          </div>
        }
        cancelLabel={
          selectedSession
            ? t(selectedSession.archived ? "history.preview.openReadOnly" : "history.preview.fork")
            : undefined
        }
        cancelDisabled={actionBusy || !selectedSession}
        onCancel={
          selectedSession
            ? () => {
                if (selectedSession.archived) openSession(selectedSession, selectedJump);
                else void forkSession(selectedSession);
              }
            : undefined
        }
        primaryType="button"
        primaryLabel={t(selectedSession?.archived ? "history.preview.restoreAndOpen" : "history.preview.openWorkbench")}
        primaryDisabled={actionBusy || !selectedSession}
        onPrimary={() => {
          if (selectedSession) void openOrRestore(selectedSession, selectedJump);
        }}
      />
    </div>
  );
}
