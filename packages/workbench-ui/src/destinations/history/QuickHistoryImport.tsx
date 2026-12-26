// On-demand local external CLI session importer for History Destination and New Agent composer.
// Supports both fast disk-first discovery (scoped to one Workspace or across all local folders)
// and manual import by Executor + Native Session ID, with durable `outcome_unknown` receipt recovery.
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "./history.css";
import {
  type ExecutorInfo,
  type NativeSessionSummary,
  splitHostScope,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { runCommand, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, ExecMark, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, useShell } from "../../shell/context.ts";
import { WorkspaceAvatar } from "../../ui/EntityAvatar.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardStep } from "../../ui/Wizard.tsx";
import { type NativeHistoryImport, nativeSessionImport, openImportedHistorySession } from "./native-import.ts";
import { fileBasename, formatRelativeTime } from "./store.ts";

const PAGE_SIZE = 20;

type ImportMode = "browse" | "manual";
type DiscoveryScope = "workspace" | "all";

const sharedPendingImports = new Map<string, NativeHistoryImport>();

function nativeSessionKey(session: NativeSessionSummary): string {
  return `${session.executor}:${session.nativeId}`;
}

function compactFolderPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join("/")}`;
}

function sameWorkspacePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  );
}

export function openLocalSessionImportDialog(
  api: ShellApi,
  opts?: {
    workspace?: Workspace | null | undefined;
    initialWorkspaceId?: string | null | undefined;
    pendingImports?: Map<string, NativeHistoryImport> | undefined;
  },
): void {
  api.overlays.dialog(
    (close) => (
      <ShellContext.Provider value={api}>
        <QuickHistoryImport
          workspace={opts?.workspace ?? null}
          initialWorkspaceId={opts?.initialWorkspaceId ?? null}
          pendingImports={opts?.pendingImports ?? sharedPendingImports}
          close={close}
        />
      </ShellContext.Provider>
    ),
    { title: api.t("history.importLocal.title"), cls: "wiz wide quick-history-dialog" },
  );
}

export function QuickHistoryImport({
  workspace: lockedWorkspace = null,
  initialWorkspaceId = null,
  pendingImports = sharedPendingImports,
  close,
}: {
  workspace?: Workspace | null | undefined;
  initialWorkspaceId?: string | null | undefined;
  pendingImports?: Map<string, NativeHistoryImport> | undefined;
  close: () => void;
}) {
  const api = useShell();
  const overlays = useOverlays();
  const t = useT();
  const listNativeSessions = api.host.client.listNativeSessions;

  const allWorkspaces = useHostTree((s) => s.workspaces);
  const allExecutors = useHostTree((s) => s.executors);
  const hostSources = useHostTree((s) => s.hostSources);
  const defaultConnection = useHostTree((s) => s.connection);

  const availableWorkspaces = useMemo(
    () => allWorkspaces.filter((w) => !w.archived && !w.unavailable),
    [allWorkspaces],
  );

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(() => {
    if (lockedWorkspace) return lockedWorkspace.id;
    if (initialWorkspaceId && availableWorkspaces.some((w) => w.id === initialWorkspaceId)) {
      return initialWorkspaceId;
    }
    const preferred = availableWorkspaces.find((w) => w.role !== "home" && w.role !== "companion");
    return (preferred ?? availableWorkspaces[0])?.id ?? null;
  });

  const workspace = useMemo<Workspace | null>(() => {
    if (lockedWorkspace) return lockedWorkspace;
    if (selectedWorkspaceId) {
      const exact = availableWorkspaces.find((w) => w.id === selectedWorkspaceId);
      if (exact) return exact;
    }
    return (
      availableWorkspaces.find((w) => w.role !== "home" && w.role !== "companion") ?? availableWorkspaces[0] ?? null
    );
  }, [availableWorkspaces, lockedWorkspace, selectedWorkspaceId]);

  const connection = useMemo(() => {
    if (!workspace) return defaultConnection;
    if (!hostSources) return defaultConnection;
    const src = hostSources.find((entry) => entry.key === workspace.hostId || entry.host?.id === workspace.hostId);
    return src ? (src.enabled ? src.connection : "reconnecting") : defaultConnection;
  }, [defaultConnection, hostSources, workspace]);

  // Filter executors belonging to the target workspace's Host
  const hostExecutors = useMemo<ExecutorInfo[]>(() => {
    if (!workspace) return [];
    const wsScope = splitHostScope(workspace.id).sourceKey;
    return allExecutors.filter((ex) => {
      if (ex.readiness.status !== "ready" && ex.readiness.status !== "partial") return false;
      const exScope = splitHostScope(ex.id).sourceKey;
      if (wsScope || exScope) return wsScope === exScope;
      return true;
    });
  }, [allExecutors, workspace]);

  const discoverableExecutors = useMemo(
    () => hostExecutors.filter((ex) => ex.capabilities.nativeSessions === true),
    [hostExecutors],
  );
  const manualExecutors = useMemo(
    () => hostExecutors.filter((ex) => ex.capabilities.nativeSessions === true || ex.capabilities.resume === true),
    [hostExecutors],
  );

  const [mode, setMode] = useState<ImportMode>("browse");
  const [scope, setScope] = useState<DiscoveryScope>(() =>
    lockedWorkspace || initialWorkspaceId ? "workspace" : "all",
  );
  const [executorFilter, setExecutorFilter] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  // Manual session ID import fields
  const [manualExecutor, setManualExecutor] = useState<string>("");
  const [manualNativeId, setManualNativeId] = useState("");
  const [manualTitle, setManualTitle] = useState("");
  const [manualSourceCwd, setManualSourceCwd] = useState("");

  useEffect(() => {
    const firstId = manualExecutors[0] ? unscopeIdentifier(manualExecutors[0].id) : "";
    if (!manualExecutor && firstId) {
      setManualExecutor(firstId);
    } else if (manualExecutor && manualExecutors.length > 0) {
      const stillValid = manualExecutors.some((ex) => unscopeIdentifier(ex.id) === manualExecutor);
      if (!stillValid && firstId) setManualExecutor(firstId);
    }
  }, [manualExecutor, manualExecutors]);

  // Reset executor filter if workspace Host changes and selected filter isn't present
  useEffect(() => {
    if (!executorFilter) return;
    const present = discoverableExecutors.some((ex) => unscopeIdentifier(ex.id) === executorFilter);
    if (!present) setExecutorFilter(null);
  }, [discoverableExecutors, executorFilter]);

  const [activity, setActivity] = useState<"import" | "refresh" | null>(null);
  const busy = activity !== null;
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const original = workspace ? pendingImports.get(workspace.id) : undefined;
  const hostOffline = connection !== "live";
  const canBrowse = Boolean(workspace && listNativeSessions && !hostOffline && mode === "browse");

  const result = useHostResource(
    api.host,
    canBrowse && workspace
      ? `native-sessions:quick-import:${JSON.stringify([workspace.hostId, workspace.id, scope, executorFilter ?? "*", refreshNonce])}`
      : null,
    async (signal) => {
      if (!listNativeSessions || !workspace) throw new Error(t("err.notFound"));
      return listNativeSessions(workspace.id, {
        ...(executorFilter ? { executor: executorFilter } : {}),
        ...(scope === "all" ? { scope: "all" } : {}),
        unimported: true,
        refresh: refreshNonce > 0,
        limit: 80,
        signal,
      });
    },
    { staleTimeMs: 15_000, gcTimeMs: 60_000, tags: workspace ? [`native-sessions:${workspace.id}`] : [] },
  );

  const query = text.trim().toLowerCase();
  const filteredSessions = useMemo(() => {
    const all = result.data ?? [];
    if (!query) return all;
    return all.filter((session) => {
      const hay =
        `${session.title} ${session.preview ?? ""} ${session.cwd ?? ""} ${session.executor} ${session.nativeId}`.toLowerCase();
      return hay.includes(query);
    });
  }, [query, result.data]);

  const visibleSessions = useMemo(() => filteredSessions.slice(0, visibleCount), [filteredSessions, visibleCount]);
  const remainingCount = Math.max(0, filteredSessions.length - visibleSessions.length);
  const selected = filteredSessions.find((session) => nativeSessionKey(session) === selectedKey);
  const blocked = Boolean(!workspace || workspace.unavailable || hostOffline || (mode === "browse" && result.error));
  const awaitingResults = mode === "browse" && result.loading;
  const showSkeleton = useDelayedPending(awaitingResults && visibleSessions.length === 0, 150);

  async function runAction(kind: NonNullable<typeof activity>, action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setActivity(kind);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      busyRef.current = false;
      setActivity(null);
    }
  }

  async function importCommand(command: NativeHistoryImport) {
    if (!workspace) return;
    await runAction("import", async () => {
      const existingPending = pendingImports.get(workspace.id);
      if (existingPending) {
        const receipt = await api.host.recoverReceipt?.(existingPending);
        if (receipt) {
          pendingImports.delete(workspace.id);
          if (!openImportedHistorySession(api, receipt, close)) {
            setError(formatUserError(receipt.error ?? "not_found", t));
          }
          return;
        }
        if (
          !(await api.overlays.confirm({
            title: t("host.sendOriginal"),
            body: t("host.sendOriginalBody"),
            ok: t("host.sendOriginal"),
          }))
        ) {
          return;
        }
      }
      const toSend = existingPending ?? command;
      pendingImports.set(workspace.id, toSend);
      const { type, commandId, ...input } = toSend;
      const response = await runCommand(api.host, type, input, commandId);
      if (response.transportUnknown) return;
      pendingImports.delete(workspace.id);
      if (!openImportedHistorySession(api, response.receipt, close)) {
        setError(response.error ?? t("err.notFound"));
      }
    });
  }

  async function submitPrimary() {
    if (!workspace) return;
    if (original) {
      await importCommand(original);
      return;
    }
    if (mode === "manual") {
      const trimmedId = manualNativeId.trim();
      if (!manualExecutor || !trimmedId) return;
      const trimmedTitle = manualTitle.trim();
      const trimmedCwd = manualSourceCwd.trim();
      const synthetic: NativeSessionSummary = {
        executor: manualExecutor,
        nativeId: trimmedId,
        title: trimmedTitle || `${manualExecutor} ${trimmedId.slice(0, 8)}`,
        cwd: trimmedCwd || workspace.path,
        updatedAt: null,
        turnCount: null,
        preview: null,
      };
      await importCommand(nativeSessionImport(synthetic, workspace.id, workspace.path));
      return;
    }
    if (!selected) return;
    await importCommand(nativeSessionImport(selected, workspace.id, workspace.path));
  }

  const refresh = () => {
    if (!workspace) return;
    void runAction("refresh", async () => {
      setVisibleCount(PAGE_SIZE);
      setSelectedKey(null);
      api.host.resources.invalidate(`native-sessions:${workspace.id}`);
      setRefreshNonce((n) => n + 1);
    });
  };

  const openWorkspaceMenu = (anchor: HTMLElement) => {
    if (availableWorkspaces.length < 2) return;
    const menuItems: MenuItem[] = availableWorkspaces.map((ws) => ({
      label: ws.branch ? `${ws.name} (${ws.branch})` : ws.name,
      icon: "folder",
      checked: ws.id === workspace?.id,
      run: () => {
        setSelectedWorkspaceId(ws.id);
        setSelectedKey(null);
        setVisibleCount(PAGE_SIZE);
        setError(null);
      },
    }));
    overlays.menu(anchor, menuItems, { align: "start" });
  };

  if (!workspace) {
    return (
      <div className="wiz-form">
        <WizardStep stepKey="no-workspace">
          <WizardHead title={t("history.importLocal.title")} />
          <div className="whist-empty" role="status">
            <span className="whist-empty-ic" aria-hidden="true">
              <Icon name="folder" cls="md" />
            </span>
            <p className="whist-empty-title">{t("history.importNoWorkspace")}</p>
            <div className="whist-empty-acts">
              <button
                type="button"
                className="btn primary sm"
                onClick={() => {
                  close();
                  api.actions.addWorkspace();
                }}
              >
                <Icon name="folderPlus" cls="xs" />
                <span>{t("history.importLocal.addWorkspace")}</span>
              </button>
            </div>
          </div>
        </WizardStep>
      </div>
    );
  }

  const manualCanSubmit = Boolean(
    manualExecutor && manualNativeId.trim().length > 0 && !hostOffline && !workspace.unavailable,
  );
  const primaryDisabled =
    busy || (!original && (mode === "manual" ? !manualCanSubmit : !selected || awaitingResults || blocked));

  return (
    <div className="wiz-form qimp-form">
      <WizardStep stepKey="import-sessions" cls="qimp-step">
        <div className="qimp-head-row">
          <WizardHead title={t("history.quick.workspace", { name: workspace.name })} />
          {!lockedWorkspace && availableWorkspaces.length > 1 ? (
            <button
              type="button"
              className="pill qimp-ws-pill"
              aria-haspopup="menu"
              aria-label={t("history.importLocal.targetWorkspace")}
              disabled={busy || !!original}
              onClick={(e) => openWorkspaceMenu(e.currentTarget)}
            >
              <span className="qimp-ws-av" aria-hidden="true">
                <WorkspaceAvatar workspace={workspace} size="xs" />
              </span>
              <span className="ell">{workspace.name}</span>
              <Icon name="down" cls="xs" />
            </button>
          ) : null}
        </div>

        <div className="qimp-toolbar">
          <fieldset className="seg whist-seg" aria-label={t("history.importLocal.title")}>
            <button
              type="button"
              aria-pressed={mode === "browse"}
              disabled={busy || !!original}
              onClick={() => {
                setMode("browse");
                setError(null);
              }}
            >
              {t("history.importLocal.modeBrowse")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "manual"}
              disabled={busy || !!original}
              onClick={() => {
                setMode("manual");
                setError(null);
              }}
            >
              {t("history.importLocal.modeManual")}
            </button>
          </fieldset>

          {mode === "browse" ? (
            <fieldset className="seg whist-seg" aria-label={t("dest.filter")}>
              <button
                type="button"
                aria-pressed={scope === "workspace"}
                disabled={busy || !!original}
                onClick={() => {
                  setScope("workspace");
                  setSelectedKey(null);
                  setVisibleCount(PAGE_SIZE);
                }}
              >
                {t("history.importLocal.scopeWorkspace")}
              </button>
              <button
                type="button"
                aria-pressed={scope === "all"}
                disabled={busy || !!original}
                onClick={() => {
                  setScope("all");
                  setSelectedKey(null);
                  setVisibleCount(PAGE_SIZE);
                }}
              >
                {t("history.importLocal.scopeAll")}
              </button>
            </fieldset>
          ) : null}
        </div>

        {activity ? (
          <p className="quick-history-status" role="status">
            {activity === "refresh" ? (
              <SurfacePending variant="inline" labelKey="history.quick.loading" />
            ) : (
              <>
                <span className="spin" aria-hidden="true" /> {t("history.quick.importing")}
              </>
            )}
          </p>
        ) : original ? (
          <p className="quick-history-status" role="status">
            {t("history.quick.importUnknown")}
          </p>
        ) : null}
        {error ? (
          <p className="quick-history-status" role="alert">
            {error}
          </p>
        ) : null}
        {hostOffline ? (
          <p className="quick-history-status" role="status">
            {t("err.hostDisconnected")}
          </p>
        ) : null}

        {mode === "browse" ? (
          <>
            <div className="input-wrap quick-history-search">
              <Icon name="search" cls="sm" />
              <input
                type="search"
                aria-label={t("history.importLocal.searchPlaceholder")}
                placeholder={t("history.importLocal.searchPlaceholder")}
                value={text}
                disabled={busy || !!original}
                onChange={(event) => {
                  setText(event.currentTarget.value);
                  setVisibleCount(PAGE_SIZE);
                  setSelectedKey(null);
                }}
              />
              {text ? (
                <button
                  type="button"
                  className="sb-filter-clear"
                  aria-label={t("sidebar.clearFilter")}
                  onClick={() => {
                    setText("");
                    setVisibleCount(PAGE_SIZE);
                    setSelectedKey(null);
                  }}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
            </div>

            {discoverableExecutors.length > 1 ? (
              <fieldset className="qimp-exec-pills is-strip" aria-label={t("history.seg.agent")}>
                <button
                  type="button"
                  className="pill hist-qpill"
                  aria-pressed={executorFilter === null}
                  disabled={busy || !!original}
                  onClick={() => {
                    setExecutorFilter(null);
                    setSelectedKey(null);
                    setVisibleCount(PAGE_SIZE);
                  }}
                >
                  <span>{t("history.allAgents")}</span>
                </button>
                {discoverableExecutors.map((ex) => {
                  const rawId = unscopeIdentifier(ex.id);
                  return (
                    <button
                      key={ex.id}
                      type="button"
                      className="pill hist-qpill qimp-exec-chip"
                      aria-pressed={executorFilter === rawId}
                      disabled={busy || !!original}
                      onClick={() => {
                        setExecutorFilter(executorFilter === rawId ? null : rawId);
                        setSelectedKey(null);
                        setVisibleCount(PAGE_SIZE);
                      }}
                    >
                      <span className="qimp-exec-ic" aria-hidden="true">
                        <ExecLogo executor={rawId} />
                      </span>
                      <span>{ex.name}</span>
                    </button>
                  );
                })}
              </fieldset>
            ) : null}

            {result.error ? (
              <div className="quick-history-status" role="alert">
                {result.error}
                <button type="button" className="btn sm" onClick={() => void result.refresh()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : awaitingResults && visibleSessions.length === 0 ? (
              showSkeleton ? (
                <div
                  className="whist-scroll qimp-scroll"
                  role="status"
                  aria-label={t("history.quick.loading")}
                  aria-busy="true"
                >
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
                <div className="whist-scroll qimp-scroll whist-scroll-placeholder" aria-busy="true" />
              )
            ) : visibleSessions.length > 0 ? (
              <div className="whist-scroll qimp-scroll">
                <WizardOptionGroup label={t("history.importLocal.title")}>
                  {visibleSessions.map((session) => {
                    const key = nativeSessionKey(session);
                    const otherFolder =
                      session.cwd && (scope === "all" || !sameWorkspacePath(session.cwd, workspace.path))
                        ? compactFolderPath(session.cwd)
                        : null;
                    const descParts: string[] = [];
                    if (session.preview) descParts.push(session.preview);
                    const folderBadge = otherFolder ? (
                      <span className="mono qimp-folder-badge" title={session.cwd ?? undefined}>
                        {fileBasename(session.cwd ?? otherFolder)}
                      </span>
                    ) : undefined;
                    const metaParts: string[] = [];
                    if (session.turnCount != null && session.turnCount > 0) {
                      metaParts.push(t("history.turns", { n: session.turnCount }));
                    }
                    if (session.updatedAt != null) {
                      metaParts.push(formatRelativeTime(session.updatedAt, t));
                    }
                    return (
                      <WizardOptionCard
                        key={key}
                        compact
                        selected={key === selectedKey}
                        disabled={busy || !!original || blocked}
                        onSelect={() => {
                          setSelectedKey(key);
                          setError(null);
                        }}
                        leading={<ExecMark executor={session.executor} />}
                        title={session.title}
                        badge={folderBadge}
                        description={
                          descParts.length > 0
                            ? descParts.join(" ")
                            : otherFolder
                              ? (session.cwd ?? otherFolder)
                              : session.nativeId
                        }
                        {...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {})}
                      />
                    );
                  })}
                </WizardOptionGroup>
                {remainingCount > 0 ? (
                  <div className="whist-load-more">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy || !!original}
                      onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                    >
                      <Icon name="down" cls="xs" />
                      <span>{t("history.importLocal.showMore", { n: remainingCount })}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : !hostOffline ? (
              <div className="whist-empty" role="status">
                <span className="whist-empty-ic" aria-hidden="true">
                  <Icon name="importData" cls="md" />
                </span>
                <p className="whist-empty-title">
                  {t(
                    query
                      ? "history.noMatchesTitle"
                      : scope === "all"
                        ? "history.importLocal.emptyAll"
                        : "history.quick.empty",
                  )}
                </p>
                <div className="whist-empty-acts">
                  {query ? (
                    <button type="button" className="btn sm" onClick={() => setText("")}>
                      <Icon name="x" cls="xs" />
                      <span>{t("history.clearFilters")}</span>
                    </button>
                  ) : null}
                  {!query && scope === "workspace" ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setScope("all");
                        setSelectedKey(null);
                      }}
                    >
                      <Icon name="folder" cls="xs" />
                      <span>{t("history.importLocal.browseAllFolders")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setMode("manual");
                      setError(null);
                    }}
                  >
                    <Icon name="key" cls="xs" />
                    <span>{t("history.importLocal.enterIdManually")}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="qimp-manual">
            {manualExecutors.length === 0 ? (
              <p className="quick-history-status" role="status">
                {t("history.importLocal.manualNoExecutors")}
              </p>
            ) : (
              <>
                <div className="field">
                  <span className="qimp-field-lbl">{t("history.importLocal.manualExecutor")}</span>
                  <fieldset className="qimp-exec-pills" aria-label={t("history.importLocal.manualExecutor")}>
                    {manualExecutors.map((ex) => {
                      const rawId = unscopeIdentifier(ex.id);
                      const checked = manualExecutor === rawId;
                      return (
                        <button
                          key={ex.id}
                          type="button"
                          aria-pressed={checked}
                          className={`pill hist-qpill qimp-exec-chip${checked ? " is-selected" : ""}`}
                          disabled={busy || !!original}
                          onClick={() => setManualExecutor(rawId)}
                        >
                          <span className="qimp-exec-ic" aria-hidden="true">
                            <ExecLogo executor={rawId} />
                          </span>
                          <span>{ex.name}</span>
                        </button>
                      );
                    })}
                  </fieldset>
                </div>

                <label className="field">
                  <span className="qimp-field-lbl">{t("history.importLocal.manualSessionId")}</span>
                  <input
                    type="text"
                    className="input mono"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("history.importLocal.manualSessionIdPlaceholder")}
                    value={manualNativeId}
                    disabled={busy || !!original}
                    onChange={(e) => {
                      setManualNativeId(e.currentTarget.value);
                      setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && manualCanSubmit && !busy) {
                        e.preventDefault();
                        void submitPrimary();
                      }
                    }}
                  />
                </label>

                <label className="field">
                  <span className="qimp-field-lbl">{t("history.importLocal.manualTitle")}</span>
                  <input
                    type="text"
                    className="input"
                    autoComplete="off"
                    placeholder={t("history.importLocal.manualTitlePlaceholder")}
                    value={manualTitle}
                    disabled={busy || !!original}
                    onChange={(e) => setManualTitle(e.currentTarget.value)}
                  />
                </label>

                <div className="field">
                  <label className="qimp-field-wrap">
                    <span className="qimp-field-lbl">{t("history.importLocal.manualSourceCwd")}</span>
                    <input
                      type="text"
                      className="input mono"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={workspace.path}
                      value={manualSourceCwd}
                      disabled={busy || !!original}
                      onChange={(e) => setManualSourceCwd(e.currentTarget.value)}
                    />
                  </label>
                  <span className="qimp-field-hint">
                    {t("history.importLocal.manualSourceCwdHint", { path: workspace.path })}
                  </span>
                </div>
              </>
            )}
          </div>
        )}
      </WizardStep>

      <WizardFooter
        left={
          mode === "browse" ? (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy || !!original || hostOffline}
              onClick={refresh}
            >
              <Icon name="reload" cls="xs" />
              <span>{t("usage.refresh")}</span>
            </button>
          ) : undefined
        }
        primaryType="button"
        primaryLabel={t(original ? "history.quick.checkImport" : "history.preview.importAndOpen")}
        primaryDisabled={primaryDisabled}
        onPrimary={() => void submitPrimary()}
      />
    </div>
  );
}
