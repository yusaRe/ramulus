import { newCommandId } from "@ramulus/client";
import type {
  CliInstallStatus,
  ExecutorId,
  LibraryPluginEntry,
  LibrarySyncKind,
  McpRouterStatus,
  NativeInventorySnapshot,
  NativePluginInventoryItem,
  NativeSyncProblem,
  NativeSyncStatus,
} from "@ramulus/core";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { type AggregatedNativeItem, aggregateNativeInventory } from "./aggregate.ts";
import {
  describeBringInOutcome,
  executeNativeBringIn,
  isNativePluginManaged,
  partitionBringInGroups,
} from "./bring-in.ts";
import { InstructionConflict } from "./InstructionProtection.tsx";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { McpConnectModal } from "./McpConnectModal.tsx";
import { SkillVariantReview } from "./SkillVariantReview.tsx";
import {
  AgentSourceCluster,
  EXECUTOR_NAMES,
  LibraryError,
  LibrarySegmentedTabs,
  nativeItemIconProps,
  useLibraryMutation,
  useLibrarySettings,
} from "./shared.tsx";
import { useTargetCatalog } from "./TargetSelection.tsx";

const ALL_SYNC_KINDS: readonly LibrarySyncKind[] = ["instruction", "mcp", "skill", "hook", "profile"];

function handleTablistArrows(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')];
  if (tabs.length < 2) return;
  const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (idx < 0) return;
  event.preventDefault();
  let nextIdx = idx;
  if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIdx = 0;
  else if (event.key === "End") nextIdx = tabs.length - 1;
  const next = tabs[nextIdx];
  next?.focus();
  next?.click();
}

function problemCodeLabel(code: NativeSyncProblem["code"], t: ReturnType<typeof useT>): string {
  switch (code) {
    case "user_modified":
      return t("library.skill.localModified");
    case "user_owned_clash":
      return t("library.plugins.nativeReadOnlyTag");
    case "unsupported_format":
    case "unsupported_transport":
      return t("library.mcp.connectUnsupported");
    case "missing_env_syntax":
      return t("library.market.envModeEnvVar");
    case "io_error":
      return t("library.mcp.status.error");
  }
}

function backupReasonLabel(reason: string, t: ReturnType<typeof useT>): string {
  const trimmed = reason.trim();
  if (trimmed === "before-restore") return t("library.nativeSync.restore");
  if (trimmed === "workspace-write-block") return t("library.files.writeBlock");
  if (trimmed === "project_write") return t("library.projects.title");
  if (trimmed === "library_command" || trimmed.startsWith("startup") || trimmed.startsWith("auto"))
    return t("library.files.globalSyncing");
  if (!trimmed) return t("library.files.globalSyncing");
  if (trimmed === "manual_sync" || trimmed === "manual-sync") return t("library.nativeSync.syncNow");
  if (trimmed === "sync" || trimmed === "auto_sync" || trimmed === "auto-sync" || trimmed === "settings_change") {
    return t("library.files.globalSyncing");
  }
  if (trimmed === "withdraw" || trimmed === "disable" || trimmed === "turn_off") {
    return t("library.nativeSync.turnOff");
  }
  if (trimmed === "handover" || trimmed === "hand_over" || trimmed === "hand-over") {
    return t("library.found.handOver");
  }
  if (trimmed.startsWith("global-file-edit:") || trimmed.startsWith("global-write-block:")) {
    const exec = trimmed.split(":")[1] ?? "";
    const execName = EXECUTOR_NAMES[exec] ?? exec;
    return execName ? `${t("common.edit")} · ${execName}` : t("common.edit");
  }
  if (trimmed.startsWith("remove-found:")) {
    const [, exec = "", ...nameParts] = trimmed.split(":");
    const execName = EXECUTOR_NAMES[exec] ?? exec;
    const itemName = nameParts.join(":");
    return [t("library.found.removeNative"), execName, itemName].filter(Boolean).join(" · ");
  }
  if (trimmed.startsWith("resolve:")) {
    return t("library.nativeSync.tab.conflicts");
  }
  return trimmed.replace(/[_-]+/g, " ");
}

function inventoryItemPriority(group: AggregatedNativeItem): number {
  const unmanaged = !group.anyManaged && !group.libraryEntryId;
  if (unmanaged && !group.isLegacy && !group.hookUnmapped) return 0;
  if (unmanaged) return 1;
  return 2;
}

/**
 * Streamlined Library Settings & Native Sync modal:
 * - Tab 1 ("Sync & Agents"): Native Sync, all registered native targets, Skill delivery/router, MCP Router.
 * - Tab 2 ("Conflicts & Backups"): Conflict resolution with explicit impact descriptions & rolling backups.
 * - Tab 3 ("Native Inventory"): Aggregated scan of unmanaged & managed native items across all agents.
 */
export function NativeSyncModal({
  initialTab = "sync",
  focusBuiltins = false,
  close,
}: {
  initialTab?: "sync" | "conflicts" | "inventory" | undefined;
  focusBuiltins?: boolean | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const settings = useLibrarySettings();
  const mutation = useLibraryMutation(null);

  const [tab, setTab] = useState<"sync" | "conflicts" | "inventory">(initialTab);
  const [status, setStatus] = useState<NativeSyncStatus | null>(null);
  const [mcpRouterStatus, setMcpRouterStatus] = useState<McpRouterStatus | null>(null);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [installingCli, setInstallingCli] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [invFilter, setInvFilter] = useState<"all" | LibrarySyncKind | "plugin">("all");
  const [unmanagedOnly, setUnmanagedOnly] = useState(initialTab === "inventory");
  const [mcpThreshold, setMcpThreshold] = useState(settings.mcpRouter.onDemandOver);

  // Share the Host SWR resources so Tab 3 badge counts appear immediately with zero duplicate fetches.
  const invFn = host.client.libraryNativeInventory;
  const invRes = useHostResource<NativeInventorySnapshot>(
    host,
    invFn ? "library:nativeInventory" : null,
    (signal) => (invFn ? invFn(signal) : Promise.reject(new Error("libraryNativeInventory unavailable"))),
    { staleTimeMs: 15_000, tags: ["library:native"], enabled: Boolean(invFn) },
  );
  const pluginsFn = host.client.libraryPlugins;
  const pluginsRes = useHostResource<LibraryPluginEntry[]>(
    host,
    pluginsFn ? "library:plugins" : null,
    (signal) => (pluginsFn ? pluginsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 30_000, tags: ["library:plugins"], enabled: Boolean(pluginsFn) },
  );

  const inventory = invRes.data ?? null;
  const managedPlugins = pluginsRes.data ?? [];
  const loadingInv = invRes.loading || invRes.refreshing;

  const kindLabel = useCallback(
    (k: LibrarySyncKind) => t(`library.nativeSync.kind.${k}` as "library.nativeSync.kind.skill"),
    [t],
  );

  useEffect(() => {
    setMcpThreshold(settings.mcpRouter.onDemandOver);
  }, [settings.mcpRouter.onDemandOver]);

  const refreshCliStatus = useCallback(async () => {
    if (!host.client.getCliInstallStatus) return;
    try {
      setCliStatus(await host.client.getCliInstallStatus());
    } catch {
      // Optional on non-operator or remote devices
    }
  }, [host.client]);

  const handleInstallCliInline = async () => {
    if (!host.client.installCliToPath || installingCli) return;
    let force = false;
    if (cliStatus?.ramulus.status === "conflict") {
      const ok = await overlays.confirm({
        title: t("sys.cli.replaceConfirmTitle"),
        body: t("sys.cli.replaceConfirmBody", { path: cliStatus.ramulus.targetPath }),
        ok: t("sys.cli.action.replace"),
        danger: true,
      });
      if (!ok) return;
      force = true;
    }
    setInstallingCli(true);
    try {
      const res = await host.client.installCliToPath({ force, includeComputer: true });
      setCliStatus(res.status);
      api.overlays.toast(res.message, { kind: res.ok ? "ok" : "err" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setInstallingCli(false);
    }
  };

  const refreshStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const [ns, mr] = await Promise.all([
        host.client.libraryNativeStatus ? host.client.libraryNativeStatus() : Promise.resolve(null),
        host.client.libraryMcpRouterStatus
          ? host.client.libraryMcpRouterStatus().catch(() => null)
          : Promise.resolve(null),
      ]);
      setStatusError(null);
      if (ns) setStatus(ns);
      if (mr) setMcpRouterStatus(mr);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingStatus(false);
    }
  }, [host.client]);

  const refreshInventory = useCallback(async () => {
    if (!host.client.libraryNativeInventory) return;
    try {
      await Promise.all([invRes.refresh(true), pluginsFn ? pluginsRes.refresh(true) : Promise.resolve()]);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  }, [api.overlays, host.client.libraryNativeInventory, invRes.refresh, pluginsFn, pluginsRes.refresh]);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const mutationPerformRef = useRef(mutation.perform);
  mutationPerformRef.current = mutation.perform;

  const updateSettings = useCallback(
    async (next: Partial<typeof settings>) => {
      const currentSettings = settingsRef.current;
      const ok = await mutationPerformRef.current({
        type: "library.settings.update",
        commandId: newCommandId(),
        settings: { ...currentSettings, ...next },
      });
      // The Host schedules native writes after committing Library settings.
      // Read the resulting status without issuing a second write command.
      if (ok) await refreshStatus();
    },
    [refreshStatus],
  );

  const updateNativeSync = useCallback(
    (patch: Partial<typeof settings.nativeSync>) =>
      updateSettings({ nativeSync: { ...settingsRef.current.nativeSync, ...patch } }),
    [updateSettings],
  );

  const commitMcpThreshold = useCallback(() => {
    const clamped = Math.max(1, Math.min(200, Math.round(mcpThreshold || 12)));
    setMcpThreshold(clamped);
    if (clamped !== settingsRef.current.mcpRouter.onDemandOver) {
      void updateSettings({ mcpRouter: { ...settingsRef.current.mcpRouter, onDemandOver: clamped } });
    }
  }, [mcpThreshold, updateSettings]);

  useEffect(() => {
    void refreshStatus();
    void refreshCliStatus();
  }, [refreshCliStatus, refreshStatus]);

  const catalog = useTargetCatalog(status);
  const executorStatusById = useMemo(() => new Map((status?.executors ?? []).map((e) => [e.executor, e])), [status]);

  const syncTargets = Array.from(catalog.keys()).filter((id) => executorStatusById.has(id));
  // When no explicit preferences exist, use the same effective defaults as the Host.
  const configuredKinds = (id: ExecutorId) => {
    const info = executorStatusById.get(id);
    return settings.nativeSync.executors[id]?.kinds ?? info?.enabledKinds ?? info?.supportedKinds ?? ALL_SYNC_KINDS;
  };
  const toggleExecutorSync = async (executor: ExecutorId, enabled: boolean) => {
    const existing = settings.nativeSync.executors[executor];
    const supported = executorStatusById.get(executor)?.supportedKinds ?? ALL_SYNC_KINDS;
    const nextExecutors = {
      ...settings.nativeSync.executors,
      [executor]: {
        enabled,
        kinds: existing?.kinds ?? (enabled ? supported.filter((k) => k !== "hook") : [...configuredKinds(executor)]),
        skillDelivery: existing?.skillDelivery ?? "inherit",
      },
    };
    await updateNativeSync({ executors: nextExecutors });
  };

  const toggleExecutorKind = async (executor: ExecutorId, kind: LibrarySyncKind) => {
    const existing = settings.nativeSync.executors[executor];
    const cur = new Set<LibrarySyncKind>(configuredKinds(executor));
    if (cur.has(kind)) cur.delete(kind);
    else cur.add(kind);
    await updateNativeSync({
      executors: {
        ...settings.nativeSync.executors,
        [executor]: {
          enabled: existing?.enabled ?? true,
          kinds: [...cur],
          skillDelivery: existing?.skillDelivery ?? "inherit",
        },
      },
    });
  };

  const handleManualSync = async () => {
    if (!host.client.libraryNativeSyncRun) return;
    setSyncing(true);
    try {
      const result = await host.client.libraryNativeSyncRun();
      setStatus(result);
      if (result.problems.length) setTab("conflicts");
      else api.overlays.toast(t("library.assignment.applied"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSyncing(false);
    }
  };

  const resolveProblem = async (
    problemId: string,
    action: "use_ramulus" | "keep_mine" | "import" | "take_edits",
    name?: string,
  ) => {
    if (!host.client.libraryNativeSyncResolve) return;
    setSyncing(true);
    try {
      if (action === "take_edits" && host.client.libraryNativeSyncTakeEdits) {
        setStatus(await host.client.libraryNativeSyncTakeEdits(problemId));
        api.overlays.toast(t("library.nativeSync.takeEditsDone", { name: name ?? "" }), { kind: "ok" });
      } else {
        const outcome = await host.client.libraryNativeSyncResolve(problemId, action);
        setStatus(outcome);
        const original = status?.problems.find((problem) => problem.id === problemId);
        const unresolved = outcome.problems.some(
          (problem) =>
            problem.id === problemId ||
            (original?.instructionIssue &&
              problem.workspaceId === original.workspaceId &&
              problem.path === original.path),
        );
        api.overlays.toast(t(unresolved ? "library.protect.unresolved" : "set.saved"), {
          kind: unresolved ? "err" : "ok",
        });
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSyncing(false);
    }
  };

  const restoreBackup = async (backupId: string, createdAt: number, paths: string[]) => {
    if (!host.client.libraryNativeSyncRestore) return;
    const ok = await overlays.confirm({
      title: t("library.nativeSync.restore"),
      ok: t("library.nativeSync.restore"),
      body: (
        <>
          {t("library.nativeSync.restoreConfirm", { time: new Date(createdAt).toLocaleString(locale) })}
          <ul className="lib-protect-paths">
            {paths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </>
      ),
      danger: true,
    });
    if (!ok) return;
    setSyncing(true);
    try {
      setStatus(await host.client.libraryNativeSyncRestore(backupId));
      api.overlays.toast(t("set.saved"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setSyncing(false);
    }
  };

  const importGroup = async (group: AggregatedNativeItem) => {
    if (!host.client.libraryNativeImport) return;
    setBusyKey(group.key);
    try {
      await host.client.libraryNativeImport(
        group.primary.executor,
        group.kind,
        group.primary.name,
        undefined,
        group.targetExecutors.length > 0 && group.kind !== "hook"
          ? { targetExecutors: group.targetExecutors }
          : undefined,
      );
      api.overlays.toast(
        group.kind === "hook"
          ? t("library.nativeSync.hookImportHint")
          : t("library.nativeSync.imported", { name: group.name }),
        { kind: "ok" },
      );
      await refreshInventory();
      await refreshStatus();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const handOverGroup = async (group: AggregatedNativeItem) => {
    if (!host.client.libraryNativeHandOver) return;
    setBusyKey(`ho:${group.key}`);
    try {
      const res = await host.client.libraryNativeHandOver(
        group.occurrences.map((occ) => ({ executor: occ.executor, name: occ.name })),
      );
      setStatus(res.status);
      api.overlays.toast(t("library.found.handOverDone", { count: res.handedOver.length }), { kind: "ok" });
      await refreshInventory();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const removeGroup = async (group: AggregatedNativeItem) => {
    if (!host.client.libraryNativeRemoveFound) return;
    const ok = await overlays.confirm({
      title: t("library.found.removeNative"),
      body: `${group.name} — ${t("library.found.removeConfirm", { count: group.occurrences.length })}`,
      danger: true,
    });
    if (!ok) return;
    setBusyKey(`rm:${group.key}`);
    try {
      const res = await host.client.libraryNativeRemoveFound(
        group.occurrences
          .filter((occ) => !occ.managedByRamulus)
          .map((occ) => ({ executor: occ.executor, kind: occ.kind, name: occ.name })),
      );
      api.overlays.toast(t("library.found.removedDone", { count: res.removed }), { kind: "ok" });
      await refreshInventory();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const aggregatedInventory = useMemo(() => {
    const raw = (inventory?.items ?? []).filter((item) => item.meta?.builtinSkill !== "true");
    return aggregateNativeInventory(raw).sort(
      (a, b) => inventoryItemPriority(a) - inventoryItemPriority(b) || a.name.localeCompare(b.name),
    );
  }, [inventory]);

  const unmanagedPlugins = useMemo(
    () => (inventory?.plugins ?? []).filter((np) => !isNativePluginManaged(np, managedPlugins)),
    [inventory?.plugins, managedPlugins],
  );

  const unmanagedInventoryCount = useMemo(
    () =>
      aggregatedInventory.filter(
        (item) => !item.anyManaged && (!item.libraryEntryId || item.primary.meta?.skillVariant),
      ).length,
    [aggregatedInventory],
  );

  const visibleInventoryPool = useMemo(
    () =>
      unmanagedOnly
        ? aggregatedInventory.filter(
            (item) => !item.anyManaged && (!item.libraryEntryId || item.primary.meta?.skillVariant),
          )
        : aggregatedInventory,
    [aggregatedInventory, unmanagedOnly],
  );

  const filteredInventory = useMemo(() => {
    if (invFilter === "plugin") return [];
    if (invFilter === "all") return visibleInventoryPool;
    return visibleInventoryPool.filter((item) => item.kind === invFilter);
  }, [invFilter, visibleInventoryPool]);

  const filteredPlugins = useMemo(
    () => (invFilter === "all" || invFilter === "plugin" ? unmanagedPlugins : []),
    [invFilter, unmanagedPlugins],
  );

  const inventoryBulkPartition = useMemo(
    () => partitionBringInGroups(filteredInventory, host.client),
    [filteredInventory, host.client],
  );
  const importableFilteredPlugins = useMemo(
    () => (host.client.libraryPluginsInstall ? filteredPlugins.filter((np) => Boolean(np.importSource)) : []),
    [filteredPlugins, host.client.libraryPluginsInstall],
  );
  const inventoryBulkCount = inventoryBulkPartition.actionableCount + importableFilteredPlugins.length;

  const tabInventoryBadgeCount = unmanagedOnly
    ? unmanagedInventoryCount + unmanagedPlugins.length
    : aggregatedInventory.length + unmanagedPlugins.length;

  const bringAllFilteredIn = async () => {
    if (inventoryBulkCount === 0) return;
    setBusyKey("inv:all");
    try {
      const res = await executeNativeBringIn({
        client: host.client,
        groups: filteredInventory,
        plugins: importableFilteredPlugins,
      });
      const { okMessage, errMessage } = describeBringInOutcome(res, t);
      if (okMessage) api.overlays.toast(okMessage, { kind: "ok" });
      if (errMessage) api.overlays.toast(errMessage, { kind: "err" });
      await refreshInventory();
      await refreshStatus();
      host.resources?.invalidate("library:native");
      host.resources?.invalidate("library:plugins", { exact: true });
    } finally {
      setBusyKey(null);
    }
  };

  const bringInPlugin = async (np: NativePluginInventoryItem) => {
    if (!host.client.libraryPluginsInstall || !np.importSource) return;
    setBusyKey(`plug:${np.format}:${np.name}`);
    try {
      const res = await host.client.libraryPluginsInstall({ source: np.importSource, executors: [np.format] });
      api.overlays.toast(t("library.plugins.installed", { name: res.installed[0]?.name ?? np.name }), { kind: "ok" });
      await refreshInventory();
      await refreshStatus();
      host.resources?.invalidate("library:native");
      host.resources?.invalidate("library:plugins", { exact: true });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const problems = status?.problems ?? [];
  const backups = status?.backups ?? [];
  function backupPath(path: string) {
    const normalized = path.replaceAll("\\", "/");
    const project = status?.projects.find((p) =>
      normalized.startsWith(`${p.path.replaceAll("\\", "/").replace(/\/$/, "")}/`),
    );
    return project ? `${project.name} / ${normalized.slice(project.path.replace(/[/\\]$/, "").length + 1)}` : path;
  }
  const builtinCount = cliStatus?.builtins.skills || 16;

  const renderExecutorCard = (ex: ExecutorId) => {
    const info = executorStatusById.get(ex);
    const cfg = settings.nativeSync.executors[ex];
    const enabled = settings.nativeSync.enabled && Boolean(cfg?.enabled ?? info?.enabled);
    const supported = info?.supportedKinds ?? ALL_SYNC_KINDS;
    const activeKinds = new Set<LibrarySyncKind>(configuredKinds(ex));
    return (
      <div key={ex} className={`lib-sync-agent-card${enabled ? " is-on" : ""}`}>
        <div className="lib-sync-agent-head">
          <span className="lib-sync-agent-id">
            <ExecLogo executor={ex} />
            <strong>{catalog.get(ex)?.name ?? EXECUTOR_NAMES[ex] ?? ex}</strong>
            {!catalog.get(ex)?.installed ? <span className="dim">{t("set.agents.notInstalled")}</span> : null}
            {info?.appliedCount ? <span className="orch-pill is-muted num">{info.appliedCount}</span> : null}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={catalog.get(ex)?.name ?? EXECUTOR_NAMES[ex] ?? ex}
            className={`switch${enabled ? " on" : ""}`}
            disabled={
              mutation.locked || syncing || !settings.nativeSync.enabled || (!enabled && !catalog.get(ex)?.installed)
            }
            onClick={() => void toggleExecutorSync(ex, !enabled)}
          />
        </div>
        {info?.hooksDisabled ? <small className="lib-legacy-hint">{info.hooksDisabled}</small> : null}
        {enabled ? (
          <div className="lib-pill-checks">
            {supported.map((k) => {
              const on = activeKinds.has(k);
              return (
                <button
                  key={k}
                  type="button"
                  className={`lib-mini-pill${on ? " is-on" : ""}`}
                  aria-pressed={on}
                  aria-label={`${catalog.get(ex)?.name ?? ex} · ${kindLabel(k)}`}
                  disabled={mutation.locked || syncing}
                  onClick={() => void toggleExecutorKind(ex, k)}
                >
                  {kindLabel(k)}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  };

  const renderCliPrereqBanner = (show: boolean) => {
    if (!show || !cliStatus) return null;
    const ready = cliStatus.ramulus.status === "installed" && cliStatus.installDirOnPath;
    if (ready) {
      return (
        <div className="lib-cli-prereq is-ok" role="status">
          <Icon name="check" cls="xs" />
          <span>{t("library.nativeSync.cliPrereqInstalled")}</span>
        </div>
      );
    }
    if (cliStatus.ramulus.status === "installed" && cliStatus.pathHint) {
      const hintText = cliStatus.pathHint;
      return (
        <div className="lib-cli-prereq is-warn" role="status">
          <Icon name="info" cls="sm" />
          <div className="lib-cli-prereq-copy">
            <strong>{t("library.nativeSync.cliPrereqPathHint", { dir: cliStatus.installDir })}</strong>
            <code className="mono">{hintText}</code>
          </div>
          <button
            type="button"
            className="btn xs"
            onClick={() =>
              void copyClientText(hintText, api.platform).then((ok) => {
                if (ok) api.overlays.toast(t("sys.cli.action.copied"), { kind: "ok" });
              })
            }
          >
            <Icon name="copy" cls="xs" />
            <span>{t("common.copy")}</span>
          </button>
        </div>
      );
    }
    if (cliStatus.ramulus.status === "shadowed") {
      const hintText = cliStatus.pathHint;
      return (
        <div className="lib-cli-prereq is-warn" role="status">
          <Icon name="info" cls="sm" />
          <div className="lib-cli-prereq-copy">
            <strong>{t("sys.cli.banner.shadowedTitle")}</strong>
            {cliStatus.ramulus.resolvedPath ? <small className="dim">{cliStatus.ramulus.resolvedPath}</small> : null}
            {hintText ? <code className="mono">{hintText}</code> : null}
          </div>
          {hintText ? (
            <button
              type="button"
              className="btn xs"
              onClick={() =>
                void copyClientText(hintText, api.platform).then((ok) => {
                  if (ok) api.overlays.toast(t("sys.cli.action.copied"), { kind: "ok" });
                })
              }
            >
              <Icon name="copy" cls="xs" />
              <span>{t("common.copy")}</span>
            </button>
          ) : null}
        </div>
      );
    }
    return (
      <div className="lib-cli-prereq is-warn" role="status">
        <Icon name="term" cls="sm" />
        <div className="lib-cli-prereq-copy">
          <strong>{t("library.nativeSync.cliPrereqTitle")}</strong>
          <small className="dim">{t("library.nativeSync.cliPrereqDesc")}</small>
        </div>
        {host.client.installCliToPath ? (
          <button
            type="button"
            className="btn xs primary"
            disabled={installingCli}
            onClick={() => void handleInstallCliInline()}
          >
            {installingCli ? <span className="spin" /> : <Icon name="download" cls="xs" />}
            <span>
              {installingCli
                ? t("sys.cli.action.installing")
                : cliStatus.ramulus.status === "missing"
                  ? t("sys.cli.action.install")
                  : t("sys.cli.action.repair")}
            </span>
          </button>
        ) : null}
      </div>
    );
  };

  const builtinToggle = (
    <WizardToggleRow
      icon="term"
      title={t("library.nativeSync.includeBuiltins", { count: builtinCount })}
      description={t("library.nativeSync.includeBuiltinsDesc")}
      checked={settings.nativeSync.includeBuiltinSkills}
      disabled={mutation.locked || syncing || !settings.nativeSync.enabled}
      onChange={(checked) => void updateNativeSync({ includeBuiltinSkills: checked })}
    />
  );
  return (
    <div className="lib-modal-shell">
      <div
        className="lib-modal-tabs"
        role="tablist"
        aria-label={t("library.nativeSync.title")}
        onKeyDown={handleTablistArrows}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "sync"}
          tabIndex={tab === "sync" ? 0 : -1}
          className={`lib-tab-btn${tab === "sync" ? " is-active" : ""}`}
          onClick={() => setTab("sync")}
        >
          <Icon name="sliders" cls="xs" />
          <span>{t("library.nativeSync.tab.sync")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "conflicts"}
          tabIndex={tab === "conflicts" ? 0 : -1}
          className={`lib-tab-btn${tab === "conflicts" ? " is-active" : ""}`}
          onClick={() => setTab("conflicts")}
        >
          <Icon name="history" cls="xs" />
          <span>{t("library.nativeSync.tab.conflicts")}</span>
          {problems.length > 0 ? <span className="lib-count-badge is-warn">{problems.length}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "inventory"}
          tabIndex={tab === "inventory" ? 0 : -1}
          className={`lib-tab-btn${tab === "inventory" ? " is-active" : ""}`}
          onClick={() => setTab("inventory")}
        >
          <Icon name="importData" cls="xs" />
          <span>{t("library.nativeSync.tab.inventory")}</span>
          {tabInventoryBadgeCount > 0 ? <span className="lib-count-badge">{tabInventoryBadgeCount}</span> : null}
        </button>
      </div>

      <div className="lib-modal-scroll">
        <LibraryError mutation={mutation} done={() => void refreshStatus()} />
        {statusError && tab !== "inventory" ? (
          <div className="notice err" role="alert">
            {statusError}{" "}
            <button type="button" className="btn sm" disabled={loadingStatus} onClick={() => void refreshStatus()}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        {tab === "sync" ? (
          <div key="sync" className="lib-sync-active lib-tab-panel">
            {/* Group 1: Sync & Agents */}
            <section className="lib-sync-card-group">
              <WizardToggleList>
                <WizardToggleRow
                  icon="sliders"
                  title={t("library.nativeSync.masterSwitch")}
                  description={t("library.nativeSync.masterSwitchDesc")}
                  checked={settings.nativeSync.enabled}
                  disabled={syncing || mutation.locked || loadingStatus || !!statusError}
                  onChange={(enabled) => void updateNativeSync({ enabled })}
                />
              </WizardToggleList>
              {settings.nativeSync.enabled ? (
                <div className="lib-native-last">
                  <span>
                    {status?.lastSyncedAt
                      ? [
                          t("library.nativeSync.lastSynced"),
                          new Date(status.lastSyncedAt).toLocaleString(locale, {
                            dateStyle: "short",
                            timeStyle: "short",
                          }),
                        ].join(" ")
                      : null}
                  </span>
                  {host.client.libraryNativeSyncRun ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={syncing || mutation.locked || loadingStatus || !!statusError}
                      onClick={() => void handleManualSync()}
                    >
                      {syncing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                      {t("library.nativeSync.syncNow")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {focusBuiltins ? <WizardToggleList>{builtinToggle}</WizardToggleList> : null}
              {focusBuiltins ? renderCliPrereqBanner(settings.nativeSync.includeBuiltinSkills) : null}
              {settings.nativeSync.enabled && syncTargets.length > 0 ? (
                <div className="lib-sync-agent-grid">{syncTargets.map(renderExecutorCard)}</div>
              ) : null}
            </section>

            {/* Group 2: Skills delivery & discovery */}
            <section className="lib-sync-card-group">
              <h4 className="dsec lib-sync-group-title">{t("library.nativeSync.sectionSkills")}</h4>
              <div className="lib-settings-inline-row">
                <div className="lib-settings-control-pair">
                  <span className="dim">{t("library.nativeSync.placement")}</span>
                  <LibrarySegmentedTabs
                    role="radiogroup"
                    ariaLabel={t("library.nativeSync.placement")}
                    disabled={mutation.locked || syncing}
                    value={settings.nativeSync.sharedAgentsSkillsDir ? "shared" : "agents"}
                    onChange={(next) => void updateNativeSync({ sharedAgentsSkillsDir: next === "shared" })}
                    options={[
                      { value: "agents", label: t("library.nativeSync.placementAgents") },
                      { value: "shared", label: t("library.nativeSync.placementShared") },
                    ]}
                  />
                </div>
                <div className="lib-settings-control-pair">
                  <span className="dim">{t("library.nativeSync.skillDelivery")}</span>
                  <LibrarySegmentedTabs
                    role="radiogroup"
                    ariaLabel={t("library.nativeSync.skillDelivery")}
                    disabled={mutation.locked || syncing}
                    value={settings.nativeSync.skillDelivery}
                    onChange={(next) => void updateNativeSync({ skillDelivery: next })}
                    options={[
                      { value: "link", label: t("library.nativeSync.deliveryLink") },
                      { value: "copy", label: t("library.nativeSync.deliveryCopy") },
                    ]}
                  />
                </div>
              </div>

              <WizardToggleList>
                <WizardToggleRow
                  icon="reload"
                  title={t("library.nativeSync.skillAutoUpdate")}
                  description={t("library.nativeSync.skillAutoUpdateDesc")}
                  checked={settings.nativeSync.skillAutoUpdate}
                  disabled={mutation.locked || syncing}
                  onChange={(checked) => void updateNativeSync({ skillAutoUpdate: checked })}
                />
                <WizardToggleRow
                  icon="sparkles"
                  title={t("library.skill.routerTitle")}
                  description={t("library.skill.routerDesc")}
                  checked={settings.skillRouter.enabled}
                  disabled={mutation.locked || syncing}
                  onChange={(checked) =>
                    void updateSettings({ skillRouter: { ...settings.skillRouter, enabled: checked } })
                  }
                />
                {settings.skillRouter.enabled ? (
                  <WizardToggleRow
                    icon="code"
                    title={t("library.skill.routerStubs")}
                    description={t("library.skill.routerStubsDesc")}
                    checked={settings.skillRouter.generateSlashStubs}
                    disabled={mutation.locked || syncing}
                    onChange={(checked) =>
                      void updateSettings({ skillRouter: { ...settings.skillRouter, generateSlashStubs: checked } })
                    }
                  />
                ) : null}
                <WizardToggleRow
                  icon="work"
                  title={t("library.nativeSync.projectSync")}
                  description={t("library.nativeSync.projectSyncDesc")}
                  checked={settings.nativeSync.projectSync}
                  disabled={mutation.locked || syncing}
                  onChange={(checked) => void updateNativeSync({ projectSync: checked })}
                />
                {!focusBuiltins ? builtinToggle : null}
              </WizardToggleList>

              {!focusBuiltins ? renderCliPrereqBanner(settings.nativeSync.includeBuiltinSkills) : null}
            </section>

            {/* Group 3: MCP Router & Library Storage */}
            <section className="lib-sync-card-group">
              <h4 className="dsec lib-sync-group-title">{t("library.nativeSync.sectionMcp")}</h4>
              <WizardToggleList>
                <WizardToggleRow
                  icon="server"
                  title={t("library.mcp.routerTitle")}
                  description={t("library.mcp.routerDesc")}
                  checked={settings.mcpRouter.enabled}
                  disabled={mutation.locked || syncing}
                  onChange={(checked) =>
                    void updateSettings({ mcpRouter: { ...settings.mcpRouter, enabled: checked } })
                  }
                />
                {settings.mcpRouter.enabled ? (
                  <>
                    <WizardToggleRow
                      icon="code"
                      title={t("library.mcp.routerCodeMode")}
                      description={t("library.mcp.routerCodeModeDesc")}
                      checked={settings.mcpRouter.codeMode}
                      disabled={mutation.locked || syncing}
                      onChange={(checked) =>
                        void updateSettings({ mcpRouter: { ...settings.mcpRouter, codeMode: checked } })
                      }
                    />
                    <WizardToggleRow
                      icon="sliders"
                      title={t("library.mcp.routerAllTools")}
                      description={t("library.nativeSync.mcpAllToolsDesc")}
                      checked={settings.mcpRouter.allTools}
                      disabled={mutation.locked || syncing}
                      onChange={(checked) =>
                        void updateSettings({ mcpRouter: { ...settings.mcpRouter, allTools: checked } })
                      }
                    />
                  </>
                ) : null}
              </WizardToggleList>

              {settings.mcpRouter.enabled ? (
                <div className="lib-sync-stack">
                  {mcpRouterStatus?.sharedEndpointPath ? (
                    <div className="lib-endpoint-row">
                      <span className="dim">{t("library.mcp.routerEndpoint")}:</span>
                      <code className="mono ell">{mcpRouterStatus.sharedEndpointPath}</code>
                      <button
                        type="button"
                        className="btn xs ghost"
                        aria-label={t("common.copy")}
                        title={t("common.copy")}
                        onClick={() =>
                          void copyClientText(mcpRouterStatus.sharedEndpointPath, api.platform).then((ok) => {
                            if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
                          })
                        }
                      >
                        <Icon name="copy" cls="xs" />
                      </button>
                      {host.client.libraryMcpRouterConnect ? (
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() =>
                            overlays.dialog((closeConnect) => <McpConnectModal close={closeConnect} />, {
                              title: t("library.mcp.connectTitle"),
                              sub: t("library.mcp.connectSub"),
                              cls: "wide library-editor-dialog",
                            })
                          }
                        >
                          <Icon name="link" cls="xs" />
                          <span>{t("library.mcp.connect")}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <label className="field lib-mcp-threshold-field">
                    <span className="lbl">{t("library.mcp.routerOnDemand")}</span>
                    <input
                      className="input sm"
                      type="number"
                      min={1}
                      max={200}
                      value={mcpThreshold}
                      onChange={(e) => setMcpThreshold(Number(e.target.value))}
                      onBlur={commitMcpThreshold}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitMcpThreshold();
                        }
                      }}
                    />
                  </label>
                </div>
              ) : null}

              {status?.libraryDir ? (
                <div className="lib-endpoint-row">
                  <span className="dim">{t("library.wysiwyg.folder")}:</span>
                  <code className="mono ell">{status.libraryDir}</code>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-label={t("common.copy")}
                    title={t("common.copy")}
                    onClick={() =>
                      void copyClientText(status.libraryDir, api.platform).then((ok) => {
                        if (ok) api.overlays.toast(t("library.wysiwyg.folderCopied"), { kind: "ok" });
                      })
                    }
                  >
                    <Icon name="copy" cls="xs" />
                  </button>
                </div>
              ) : null}
            </section>
          </div>
        ) : null}

        {tab === "conflicts" ? (
          <div key="conflicts" className="lib-sync-stack lib-tab-panel">
            <h4 className="dsec">{t("library.nativeSync.conflictsTitle")}</h4>
            {problems.length === 0 ? (
              <p className="empty-note">{t("library.nativeSync.noConflicts")}</p>
            ) : (
              <div className="lib-sync-stack">
                {problems.map((p) => {
                  if (p.workspaceId && p.instructionIssue)
                    return (
                      <InstructionConflict
                        key={p.id}
                        status={status}
                        problem={p}
                        disabled={syncing || mutation.locked || loadingStatus || !!statusError}
                        onResolve={(action) => void resolveProblem(p.id, action, p.name)}
                        onRetry={() => void handleManualSync()}
                        onChanged={() => void refreshStatus()}
                        onEdit={close}
                      />
                    );
                  const isSkillUserEdit =
                    !p.workspaceId && !p.nativeAsset && p.kind === "skill" && p.code === "user_modified";
                  return (
                    <div key={p.id} className="lib-conflict-card">
                      <div className="lib-conflict-head">
                        <span className="lib-sync-agent-id">
                          <ExecLogo executor={p.executor} />
                          <strong>{p.name}</strong>
                          <span className="orch-pill is-warn" title={p.code}>
                            {problemCodeLabel(p.code, t)}
                          </span>
                        </span>
                        <code className="mono dim ell">{p.path}</code>
                      </div>
                      <p>{p.message}</p>
                      <dl className="lib-conflict-impacts">
                        {isSkillUserEdit ? (
                          <div>
                            <dt>{t("library.nativeSync.takeEdits")}</dt>
                            <dd>{t("library.nativeSync.conflictImpactTake")}</dd>
                          </div>
                        ) : null}
                        <div>
                          <dt>{t("library.nativeSync.useRamulus")}</dt>
                          <dd>{t("library.nativeSync.conflictImpactRamulus")}</dd>
                        </div>
                        <div>
                          <dt>{t("library.nativeSync.keepMine")}</dt>
                          <dd>{t("library.nativeSync.conflictImpactMine")}</dd>
                        </div>
                      </dl>
                      <div className="acts">
                        {isSkillUserEdit ? (
                          <button
                            type="button"
                            className="btn xs primary"
                            title={t("library.nativeSync.conflictImpactTake")}
                            disabled={syncing}
                            onClick={() => void resolveProblem(p.id, "take_edits", p.name)}
                          >
                            <Icon name="importData" cls="xs" />
                            <span>{t("library.nativeSync.takeEdits")}</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={`btn xs${isSkillUserEdit ? "" : " primary"}`}
                          title={t("library.nativeSync.conflictImpactRamulus")}
                          disabled={syncing}
                          onClick={() => void resolveProblem(p.id, "use_ramulus", p.name)}
                        >
                          {t("library.nativeSync.useRamulus")}
                        </button>
                        <button
                          type="button"
                          className="btn xs"
                          title={t("library.nativeSync.conflictImpactMine")}
                          disabled={syncing}
                          onClick={() => void resolveProblem(p.id, "keep_mine", p.name)}
                        >
                          {t("library.nativeSync.keepMine")}
                        </button>
                        {!p.workspaceId && !p.nativeAsset && p.kind !== "hook" && !isSkillUserEdit ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={syncing}
                            onClick={() => void resolveProblem(p.id, "import", p.name)}
                          >
                            {t("library.nativeSync.importConflict")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <h4 className="dsec">{t("library.nativeSync.backupsTitle")}</h4>
            {backups.length === 0 ? (
              <p className="empty-note">{t("library.nativeSync.noBackups")}</p>
            ) : (
              <ul className="library-rows">
                {backups.map((b) => (
                  <li key={b.id} className="lib-flat-row">
                    <div className="library-entry-copy lib-entry-grow">
                      <strong>{new Date(b.createdAt).toLocaleString(locale)}</strong>
                      {b.paths.length ? (
                        <code className="lib-protect-path" title={b.paths[0]}>
                          {backupPath(b.paths[0] ?? "")}
                        </code>
                      ) : null}
                      <small title={b.reason}>
                        {backupReasonLabel(b.reason, t)} · {t("library.nativeSync.filesCount", { n: b.fileCount })}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={syncing}
                      onClick={() => void restoreBackup(b.id, b.createdAt, b.paths)}
                    >
                      <Icon name="undo" cls="xs" />
                      <span>{t("library.nativeSync.restore")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {tab === "inventory" ? (
          <div key="inventory" className="lib-sync-stack lib-tab-panel">
            <div className="lib-subhead">
              <h4>{t("library.nativeSync.inventoryTitle")}</h4>
              <div className="acts">
                {inventoryBulkCount > 0 ? (
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={busyKey !== null}
                    onClick={() => void bringAllFilteredIn()}
                  >
                    {busyKey === "inv:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                    <span>
                      {inventoryBulkPartition.handOverGroups.length > 0 &&
                      inventoryBulkPartition.importGroups.length === 0 &&
                      importableFilteredPlugins.length === 0
                        ? t("library.found.handOverAll", { count: inventoryBulkCount })
                        : t("library.found.bringInAll", { count: inventoryBulkCount })}
                    </span>
                  </button>
                ) : null}
                <button type="button" className="btn xs" disabled={loadingInv} onClick={() => void refreshInventory()}>
                  {loadingInv ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{t("library.nativeSync.inventoryScan")}</span>
                </button>
              </div>
            </div>
            {aggregatedInventory.length + unmanagedPlugins.length > 0 ? (
              <div className="lib-inv-filters-row">
                <div
                  className="lib-inv-filters"
                  role="tablist"
                  aria-label={t("library.nativeSync.inventoryTitle")}
                  onKeyDown={handleTablistArrows}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={invFilter === "all"}
                    tabIndex={invFilter === "all" ? 0 : -1}
                    className={`lib-mini-pill${invFilter === "all" ? " is-on" : ""}`}
                    onClick={() => setInvFilter("all")}
                  >
                    {t("library.nativeSync.filterAll")} ({visibleInventoryPool.length + unmanagedPlugins.length})
                  </button>
                  {ALL_SYNC_KINDS.map((k) => {
                    const count = visibleInventoryPool.filter((i) => i.kind === k).length;
                    if (count === 0) return null;
                    return (
                      <button
                        key={k}
                        type="button"
                        role="tab"
                        aria-selected={invFilter === k}
                        tabIndex={invFilter === k ? 0 : -1}
                        className={`lib-mini-pill${invFilter === k ? " is-on" : ""}`}
                        onClick={() => setInvFilter(k)}
                      >
                        {kindLabel(k)} ({count})
                      </button>
                    );
                  })}
                  {unmanagedPlugins.length > 0 ? (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={invFilter === "plugin"}
                      tabIndex={invFilter === "plugin" ? 0 : -1}
                      className={`lib-mini-pill${invFilter === "plugin" ? " is-on" : ""}`}
                      onClick={() => setInvFilter("plugin")}
                    >
                      {t("library.nativeSync.filterPlugins")} ({unmanagedPlugins.length})
                    </button>
                  ) : null}
                </div>
                <button
                  type="button"
                  className={`lib-mini-pill lib-inv-unmanaged-toggle${unmanagedOnly ? " is-on" : ""}`}
                  aria-pressed={unmanagedOnly}
                  onClick={() => setUnmanagedOnly((v) => !v)}
                >
                  {t("library.nativeSync.unmanagedOnly")}
                </button>
              </div>
            ) : null}
            {loadingInv && !inventory ? (
              <SurfacePending variant="lines" labelKey="library.loading" />
            ) : !filteredInventory.length && !filteredPlugins.length ? (
              <p className="empty-note">{t("library.nativeSync.inventoryEmpty")}</p>
            ) : (
              <ul className="library-rows">
                {filteredInventory.map((group) => {
                  const canHandOver =
                    group.canHandOver &&
                    !group.anyManaged &&
                    !group.libraryEntryId &&
                    Boolean(host.client.libraryNativeHandOver);
                  const canRemove =
                    !group.primary.meta?.skillVariant &&
                    group.occurrences.some((o) => !o.managedByRamulus) &&
                    Boolean(host.client.libraryNativeRemoveFound);

                  return (
                    <li key={group.key} className="lib-flat-row">
                      <div className="lib-row-lead">
                        <LibraryItemIcon {...nativeItemIconProps(group)} size={34} />
                        <div className="library-entry-copy lib-entry-grow">
                          <strong>
                            <span className="mono">{group.name}</span>
                            {group.primary.meta?.skillVariant ? (
                              <span className="orch-pill is-warn">{t("library.variant.tag")}</span>
                            ) : null}
                            <span className="orch-pill is-muted lib-inline-pill">{kindLabel(group.kind)}</span>
                            {group.isLegacy ? (
                              <span className="orch-pill is-warn lib-inline-pill">
                                {t("library.nativeSync.legacyTag")}
                              </span>
                            ) : null}
                            {group.anyManaged ? (
                              <span className="orch-pill is-run lib-inline-pill">
                                {t("library.nativeSync.managedTag")}
                              </span>
                            ) : group.libraryEntryId ? (
                              <span className="orch-pill is-muted lib-inline-pill">
                                {t("library.nativeSync.inLibraryTag")}
                              </span>
                            ) : null}
                          </strong>
                          <small>{group.isLegacy ? t("library.nativeSync.legacyHint") : group.summary}</small>
                        </div>
                      </div>
                      <div className="acts lib-row-actions">
                        <AgentSourceCluster sources={group.sources} />
                        {group.primary.meta?.skillVariant ? (
                          <SkillVariantReview
                            group={group}
                            disabled={busyKey !== null}
                            changed={() => {
                              void refreshInventory();
                            }}
                          />
                        ) : canHandOver ? (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            title={t("library.found.handOverHint")}
                            disabled={busyKey !== null}
                            onClick={() => void handOverGroup(group)}
                          >
                            {busyKey === `ho:${group.key}` ? (
                              <span className="spin" />
                            ) : (
                              <Icon name="importData" cls="xs" />
                            )}
                            <span>{t("library.found.handOver")}</span>
                          </button>
                        ) : !group.libraryEntryId && !group.anyManaged && !group.isLegacy ? (
                          group.hookUnmapped ? (
                            <span className="orch-pill is-muted lib-inline-pill">
                              {t("library.nativeSync.hookUnmapped")}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn xs lib-soft-btn"
                              title={t("library.found.importHint")}
                              disabled={busyKey !== null}
                              onClick={() => void importGroup(group)}
                            >
                              {busyKey === group.key ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                              <span>{t("library.found.bringIn")}</span>
                            </button>
                          )
                        ) : null}
                        {canRemove ? (
                          <button
                            type="button"
                            className="ibtn sm lib-found-remove-btn"
                            disabled={busyKey !== null}
                            aria-label={t("library.remove")}
                            title={t("library.found.removeNative")}
                            onClick={() => void removeGroup(group)}
                          >
                            {busyKey === `rm:${group.key}` ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
                {filteredPlugins.map((np) => {
                  const plugKey = `plug:${np.format}:${np.name}`;
                  return (
                    <li key={`${np.format}:${np.name}:${np.path}`} className="lib-flat-row">
                      <div className="lib-row-lead">
                        <LibraryItemIcon
                          kind="plugin"
                          name={np.name}
                          description={np.description}
                          repo={np.importSource}
                          size={34}
                        />
                        <div className="library-entry-copy lib-entry-grow">
                          <strong>
                            <span className="mono">{np.name}</span>
                            <span className="orch-pill is-muted lib-inline-pill">
                              {t("library.nativeSync.filterPlugins")}
                            </span>
                            {np.version ? (
                              <span className="orch-pill is-muted lib-inline-pill mono">v{np.version}</span>
                            ) : null}
                          </strong>
                          <small className="mono">{np.description || np.path}</small>
                        </div>
                      </div>
                      <div className="acts lib-row-actions">
                        <AgentSourceCluster sources={[np.format]} />
                        {np.importSource && host.client.libraryPluginsInstall ? (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            disabled={busyKey !== null}
                            onClick={() => void bringInPlugin(np)}
                          >
                            {busyKey === plugKey ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                            <span>{t("library.found.bringIn")}</span>
                          </button>
                        ) : (
                          <span
                            className="orch-pill is-muted lib-inline-pill"
                            title={t("library.plugins.nativeReadOnlyHint")}
                          >
                            {t("library.plugins.nativeReadOnlyTag")}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn primary" onClick={close}>
          {t("wizard.done")}
        </button>
      </div>
    </div>
  );
}
