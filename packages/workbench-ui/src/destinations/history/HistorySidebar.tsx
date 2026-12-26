import { useDeviceAccess } from "../../device-management/access.ts";
import { openManagement } from "../../device-management/DevicePanel.tsx";
// History destination left sidebar: active search capsule with syntax hints & recent searches,
// 4-dimension live facet buckets (Time / Project / Workspace / Executor), and Host Sources.
import "./history.css";
import type { HistoryTimeBucket } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { type SegmentOption, SidebarSegment } from "../../shell/SidebarPrimitives.tsx";
import { TreeRow } from "../../shell/TreeRow.tsx";
import { EntityAvatar, ProjectAvatar, WorkspaceAvatar } from "../../ui/EntityAvatar.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { Section, StaticRow } from "../common.tsx";
import { openLocalSessionImportDialog } from "./QuickHistoryImport.tsx";
import {
  HISTORY_BUCKET_LABELS,
  type HistorySeg,
  type HistoryUiState,
  hasHistoryFilters,
  useHistoryUi,
} from "./store.ts";

const TIME_ROWS: readonly [HistoryTimeBucket, IconName][] = [
  ["all", "history"],
  ["day", "clock"],
  ["yesterday", "sun"],
  ["week", "calendar"],
  ["month", "calendarClock"],
  ["older", "hourglass"],
];

const SYNTAX_EXAMPLES: readonly { sample: string; labelKey: MessageKey }[] = [
  { sample: "sqlite wal", labelKey: "history.syntaxMulti" },
  { sample: '"outcome_unknown"', labelKey: "history.syntaxPhrase" },
  { sample: "-merge", labelKey: "history.syntaxExclude" },
  { sample: "branch:main", labelKey: "history.syntaxBranch" },
  { sample: "file:repo.ts", labelKey: "history.syntaxFile" },
  { sample: "exec:claude", labelKey: "history.syntaxExec" },
  { sample: "has:diff", labelKey: "history.syntaxHas" },
  { sample: "after:7d", labelKey: "history.syntaxTime" },
];

export function HistorySearchBox({
  cls = "lead",
  autoRegisterFocus = true,
}: {
  cls?: string;
  autoRegisterFocus?: boolean;
}) {
  const t = useT();
  const overlays = useOverlays();
  const query = useHistoryUi((s) => s.query);
  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const recentSearches = useHistoryUi((s) => s.recentSearches);
  const focusInputSeq = useHistoryUi((s) => s.focusInputSeq);
  const setQuery = useHistoryUi((s) => s.setQuery);
  const commitQuery = useHistoryUi((s) => s.commitQuery);
  const removeRecentSearch = useHistoryUi((s) => s.removeRecentSearch);
  const clearRecentSearches = useHistoryUi((s) => s.clearRecentSearches);

  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);

  // 180ms debounced search commit while typing
  useEffect(() => {
    if (query.trim() === submittedQuery.trim()) return;
    const timer = setTimeout(() => {
      commitQuery(query, false);
    }, 180);
    return () => clearTimeout(timer);
  }, [query, submittedQuery, commitQuery]);

  // Honor programmatic focus requests from ⇧⌘F / ⌘K -> Search History
  useEffect(() => {
    if (!autoRegisterFocus || focusInputSeq <= 0) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      /* ignore */
    }
  }, [focusInputSeq, autoRegisterFocus]);

  const appendToken = useCallback(
    (token: string) => {
      const cur = useHistoryUi.getState().query.trim();
      const next = cur ? `${cur} ${token}` : token;
      setQuery(next);
      commitQuery(next, false);
      inputRef.current?.focus();
    },
    [commitQuery, setQuery],
  );

  const openSyntaxPopover = useCallback(
    (anchor: HTMLElement) => {
      overlays.popover(
        anchor,
        (close) => (
          <div className="hist-syntax-pop">
            <div className="hist-syntax-h">
              <strong>{t("history.syntaxTitle")}</strong>
            </div>
            <div className="hist-syntax-list">
              {SYNTAX_EXAMPLES.map((ex) => (
                <button
                  key={ex.sample}
                  type="button"
                  className="hist-syntax-row"
                  onClick={() => {
                    close();
                    appendToken(ex.sample);
                  }}
                >
                  <code>{ex.sample}</code>
                  <span>{t(ex.labelKey)}</span>
                </button>
              ))}
            </div>
          </div>
        ),
        { side: "bottom", align: "end", cls: "hist-syntax-wrap" },
      );
    },
    [appendToken, overlays, t],
  );

  const showRecent = focused && query.trim().length === 0 && recentSearches.length > 0;

  return (
    <div ref={wrapRef} className="hist-search-wrap">
      <label className={`sb-filter hist-search-field${cls ? ` ${cls}` : ""}`} title={t("history.searchHint")}>
        <Icon name="search" />
        <input
          ref={inputRef}
          type="search"
          placeholder={t("history.search")}
          aria-label={t("history.search")}
          autoComplete="off"
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            if (!wrapRef.current?.contains(e.relatedTarget as Node | null)) {
              setFocused(false);
            }
          }}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitQuery(query, true);
              setFocused(false);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (query) {
                setQuery("");
                commitQuery("", false);
              } else {
                setFocused(false);
                e.currentTarget.blur();
              }
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className="sb-filter-clear"
            aria-label={t("sidebar.clearFilter")}
            onClick={(e) => {
              e.preventDefault();
              setQuery("");
              commitQuery("", false);
              inputRef.current?.focus();
            }}
          >
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
        <button
          type="button"
          className="hist-syntax-btn"
          aria-label={t("history.syntaxTitle")}
          data-tip={t("history.syntaxTitle")}
          onClick={(e) => {
            e.preventDefault();
            openSyntaxPopover(e.currentTarget);
          }}
        >
          <Icon name="info" cls="xs" />
        </button>
      </label>

      {showRecent ? (
        <div className="hist-recent-pop" role="listbox" aria-label={t("history.recentSearches")}>
          <div className="hist-recent-h">
            <span>{t("history.recentSearches")}</span>
            <button
              type="button"
              className="link-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => clearRecentSearches()}
            >
              {t("history.clearRecent")}
            </button>
          </div>
          {recentSearches.map((item) => (
            <div key={item} className="hist-recent-row">
              <button
                type="button"
                className="hist-recent-pick ell"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setQuery(item);
                  commitQuery(item, true);
                  setFocused(false);
                }}
              >
                <Icon name="history" cls="xs" />
                <span className="ell">{item}</span>
              </button>
              <button
                type="button"
                className="hist-recent-del"
                aria-label={t("common.close")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => removeRecentSearch(item)}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function hasEmptyHistory(s: HistoryUiState) {
  return s.facets?.total === 0 && !hasHistoryFilters(s);
}

export function HistoryGroupBy() {
  const empty = useHistoryUi(hasEmptyHistory);
  const t = useT();
  const seg = useHistoryUi((s) => s.seg);
  const setSeg = useHistoryUi((s) => s.setSeg);

  const options: SegmentOption<HistorySeg>[] = useMemo(
    () => [
      { id: "time", label: t("history.seg.time") },
      { id: "project", label: t("history.seg.project") },
      { id: "workspace", label: t("history.seg.workspace") },
      { id: "agent", label: t("history.seg.agent") },
    ],
    [t],
  );

  if (empty) return null;
  return <SidebarSegment ariaLabel={t("history.groupBy")} value={seg} options={options} onChange={setSeg} />;
}

export function HistoryTop() {
  return (
    <>
      <HistorySearchBox cls="lead" />
      <HistoryGroupBy />
    </>
  );
}

export function HistoryBody({ onSelectMobileFilter }: { onSelectMobileFilter?: () => void } = {}) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const overlays = useOverlays();
  const localHost = useHostTree((s) => s.host);
  const hostSources = useHostTree((s) => s.hostSources);
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);

  const seg = useHistoryUi((s) => s.seg);
  const bucket = useHistoryUi((s) => s.bucket);
  const projectId = useHistoryUi((s) => s.projectId);
  const workspaceId = useHistoryUi((s) => s.workspaceId);
  const executor = useHistoryUi((s) => s.executor);
  const hostId = useHistoryUi((s) => s.hostId);
  const facets = useHistoryUi((s) => s.facets);
  const empty = useHistoryUi(hasEmptyHistory);
  const hostStates = useHistoryUi((s) => s.hostStates);
  const reindexing = useHistoryUi((s) => s.reindexing);

  const setBucket = useHistoryUi((s) => s.setBucket);
  const setProjectId = useHistoryUi((s) => s.setProjectId);
  const setWorkspaceId = useHistoryUi((s) => s.setWorkspaceId);
  const setExecutor = useHistoryUi((s) => s.setExecutor);
  const setHostId = useHistoryUi((s) => s.setHostId);
  const setReindexing = useHistoryUi((s) => s.setReindexing);
  const bumpRefresh = useHistoryUi((s) => s.bumpRefresh);

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const workspaceById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const executorById = useMemo(() => new Map(executors.map((e) => [e.id, e])), [executors]);

  const chooseHost = hostId === "all" && (hostSources?.filter((s) => s.enabled).length ?? 0) > 1;
  const selectedHost = hostId === "all" ? hostSources?.find((s) => s.enabled)?.key : hostId;
  const management = useDeviceAccess(selectedHost);
  const runReindex = useCallback(async () => {
    const api = host.client.history;
    if (!api || useHistoryUi.getState().reindexing) return;
    setReindexing(true);
    try {
      const res = await api.reindex({
        target: "ramulus",
        ...(hostId !== "all" ? { hostId } : {}),
      });
      overlays.toast(t("history.reindexDone", { agents: res.status.ramulusIndexedAgents }), { kind: "ok" });
      bumpRefresh();
    } catch (err) {
      overlays.toast(t("history.reindexFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setReindexing(false);
    }
  }, [bumpRefresh, host.client.history, hostId, overlays, setReindexing, t]);

  const openSourcesMenu = useCallback(
    (anchor: HTMLElement) => {
      const targetWsId =
        workspaceId ??
        (projectId ? (workspaces.find((w) => w.projectId === projectId && !w.archived)?.id ?? null) : null);
      const items: MenuItem[] = [
        ...(api.host.client.listNativeSessions
          ? [
              {
                label: t("history.importLocal.action"),
                icon: "importData" as const,
                run: () => {
                  onSelectMobileFilter?.();
                  openLocalSessionImportDialog(api, { initialWorkspaceId: targetWsId });
                },
              },
              { sep: true as const },
            ]
          : []),
        {
          label: chooseHost ? t("management.selectHost") : reindexing ? t("history.reindexing") : t("history.reindex"),
          icon: "sparkles",
          disabled: reindexing || chooseHost,
          run: () =>
            management.remote
              ? openManagement(api, { hostId: selectedHost, task: { kind: "history" }, saved: bumpRefresh })
              : void runReindex(),
        },
      ];
      overlays.menu(anchor, items, { align: "end" });
    },
    [
      api,
      chooseHost,
      management.remote,
      selectedHost,
      bumpRefresh,
      onSelectMobileFilter,
      overlays,
      projectId,
      reindexing,
      runReindex,
      t,
      workspaceId,
      workspaces,
    ],
  );

  // Merge real Host sources with facet counts & HostStates
  const resolvedHosts = useMemo(() => {
    const countByHost = new Map((facets?.byHost ?? []).map((h) => [h.id, h.count]));
    const stateByHost = new Map(hostStates.map((hs) => [hs.hostId, hs]));
    const list: Array<{ id: string; name: string; status: "online" | "offline" | "degraded"; count: number }> = [];
    const seen = new Set<string>();

    if (hostSources && hostSources.length > 0) {
      for (const src of hostSources) {
        if (!src.enabled) continue;
        const sid = src.host?.id ?? src.key;
        const sname = src.name ?? src.alias ?? src.host?.name ?? src.key;
        seen.add(sid);
        const hs = stateByHost.get(sid) ?? stateByHost.get(src.key);
        const status = hs?.status ?? (src.connection === "live" ? "online" : "offline");
        const cnt = countByHost.get(sid) ?? countByHost.get(src.key) ?? 0;
        list.push({ id: sid, name: sname, status, count: cnt });
      }
    } else if (localHost) {
      seen.add(localHost.id);
      const hs = stateByHost.get(localHost.id);
      list.push({
        id: localHost.id,
        name: localHost.name,
        status: hs?.status ?? "online",
        count: countByHost.get(localHost.id) ?? facets?.total ?? 0,
      });
    }

    for (const f of facets?.byHost ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const hs = stateByHost.get(f.id);
      list.push({
        id: f.id,
        name: f.label,
        status: hs?.status ?? (f.sub === "offline" ? "offline" : "online"),
        count: f.count,
      });
    }
    return list;
  }, [facets?.byHost, facets?.total, hostSources, hostStates, localHost]);

  const totalCount = facets?.byTime.all ?? facets?.total;
  const countMeta = (count: number | undefined) =>
    count === undefined ? {} : { meta: String(count), metaMuted: count === 0 };

  const projectFacets = facets?.byProject ?? [];
  const workspaceFacets = facets?.byWorkspace ?? [];
  const executorFacets = facets?.byExecutor ?? [];

  const doneSelect = () => onSelectMobileFilter?.();

  return (
    <>
      <div className="sb-section" hidden={empty}>
        {seg === "time" ? (
          TIME_ROWS.map(([b, ic]) => {
            const count = facets?.byTime[b];
            return (
              <StaticRow
                key={b}
                icon={ic}
                title={t(HISTORY_BUCKET_LABELS[b])}
                {...countMeta(count)}
                current={bucket === b}
                onOpen={() => {
                  setBucket(b);
                  doneSelect();
                }}
              />
            );
          })
        ) : seg === "project" ? (
          <>
            <StaticRow
              icon="tree"
              title={t("history.allProjects")}
              {...countMeta(totalCount)}
              current={projectId === null}
              onOpen={() => {
                setProjectId(null);
                doneSelect();
              }}
            />
            {projectFacets.map((pf) => {
              const proj = projectById.get(pf.id);
              return (
                <TreeRow
                  key={pf.id}
                  d={0}
                  folder
                  leaf
                  title={proj?.name ?? pf.label}
                  id={
                    <span className="sb-ic-badge proj-badge" aria-hidden="true">
                      {proj ? (
                        <ProjectAvatar project={proj} workspaces={workspaces} size="xs" />
                      ) : (
                        <EntityAvatar name={pf.label} seed={pf.id} size="xs" />
                      )}
                    </span>
                  }
                  meta={String(pf.count)}
                  metaCls={pf.count === 0 ? "ws-count is-zero" : "ws-count"}
                  current={projectId === pf.id}
                  onOpen={() => {
                    setProjectId(pf.id);
                    doneSelect();
                  }}
                />
              );
            })}
          </>
        ) : seg === "workspace" ? (
          <>
            <StaticRow
              icon="folder"
              title={t("history.allWorkspaces")}
              {...countMeta(totalCount)}
              current={workspaceId === null}
              onOpen={() => {
                setWorkspaceId(null);
                doneSelect();
              }}
            />
            {workspaceFacets.map((wf) => {
              const ws = workspaceById.get(wf.id);
              const sub = ws?.branch ?? wf.sub ?? undefined;
              return (
                <TreeRow
                  key={wf.id}
                  d={0}
                  folder
                  leaf
                  title={ws?.name ?? wf.label}
                  {...(sub ? { sub } : {})}
                  id={
                    <span
                      className={`sb-ic-badge ws-badge${ws?.role === "home" ? " is-home" : ws?.role === "companion" ? " is-companion" : ""}`}
                      aria-hidden="true"
                    >
                      {ws ? (
                        <WorkspaceAvatar workspace={ws} size="xs" />
                      ) : (
                        <EntityAvatar name={wf.label} seed={wf.id} size="xs" />
                      )}
                    </span>
                  }
                  meta={String(wf.count)}
                  metaCls={wf.count === 0 ? "ws-count is-zero" : "ws-count"}
                  current={workspaceId === wf.id}
                  onOpen={() => {
                    setWorkspaceId(wf.id);
                    doneSelect();
                  }}
                />
              );
            })}
          </>
        ) : (
          <>
            <StaticRow
              icon="agent"
              title={t("history.allAgents")}
              {...countMeta(totalCount)}
              current={executor === null}
              onOpen={() => {
                setExecutor(null);
                doneSelect();
              }}
            />
            {executorFacets.map((ef) => {
              const info = executorById.get(ef.id);
              return (
                <TreeRow
                  key={ef.id}
                  d={0}
                  folder
                  leaf
                  title={info?.name ?? ef.label}
                  id={
                    <span className="sb-ic-badge hist-sb-exec" aria-hidden="true">
                      <ExecLogo executor={ef.id} />
                    </span>
                  }
                  meta={String(ef.count)}
                  metaCls={ef.count === 0 ? "ws-count is-zero" : "ws-count"}
                  current={executor === ef.id}
                  onOpen={() => {
                    setExecutor(ef.id);
                    doneSelect();
                  }}
                />
              );
            })}
          </>
        )}
      </div>

      <Section
        title={t("history.sources")}
        action={
          <div className="hist-sb-sync-acts">
            <button
              type="button"
              className={`ibtn sm hist-sync-btn${reindexing ? " is-syncing" : ""}`}
              aria-label={t("usage.refresh")}
              data-tip={t("usage.refresh")}
              disabled={reindexing}
              onClick={() => bumpRefresh()}
              onContextMenu={(e) => {
                e.preventDefault();
                openSourcesMenu(e.currentTarget);
              }}
            >
              <Icon name="reload" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("mob.moreActions")}
              onClick={(e) => openSourcesMenu(e.currentTarget)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </div>
        }
      >
        <StaticRow
          icon="server"
          title={t("history.allHosts")}
          {...countMeta(totalCount)}
          cls="sb-source-row"
          current={hostId === "all"}
          onOpen={() => {
            setHostId("all");
            doneSelect();
          }}
        />
        {resolvedHosts.map((h) => (
          <TreeRow
            key={h.id}
            d={0}
            folder
            leaf
            title={h.name}
            cls="sb-source-row"
            id={
              <span className="sb-ic-badge hist-host-ic" aria-hidden="true">
                <Icon name="monitor" />
                <span className={`hist-host-dot is-${h.status}`} />
              </span>
            }
            meta={String(h.count)}
            metaCls={h.count === 0 ? "ws-count is-zero" : "ws-count"}
            current={hostId === h.id}
            onOpen={() => {
              setHostId(h.id);
              doneSelect();
            }}
          />
        ))}
      </Section>
    </>
  );
}
