import { findGitCloneProgress, newCommandId } from "@ramulus/client";
import type {
  LibraryEntry,
  LibraryPluginEntry,
  LibraryPluginProbeResult,
  MarketPluginItem,
  NativeInventorySnapshot,
  NativePluginInventoryItem,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { CloneProgressCard } from "../../ui/CloneProgressCard.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../../ui/Wizard.tsx";
import { isNativePluginManaged, useUnmanagedNativeSummary } from "./bring-in.ts";
import { useInitialCatalog } from "./InitialTargets.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "./LibraryItemIcon.tsx";
import { AgentSourceCluster, LibraryTopChrome, type NativeStatusSummary, useLibraryScope } from "./shared.tsx";
import { TargetSelection } from "./TargetSelection.tsx";
import { targetEligibility } from "./target-catalog.ts";

function PluginImportModal({ onDone, close }: { onDone: () => void; close: () => void }) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const { catalog, status, initialAgent } = useInitialCatalog();
  const [executors, setExecutors] = useState<string[]>(() =>
    initialAgent && catalog.has(initialAgent) ? [initialAgent] : [],
  );
  const valid = executors.length > 0 && executors.every((id) => !targetEligibility(catalog.get(id)));
  const gitCloneProgress = useHostTree((s) => s.gitCloneProgress);
  const [tab, setTab] = useState<"source" | "market">("source");
  const [sourceInput, setSourceInput] = useState("");
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<LibraryPluginProbeResult | null>(null);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [installing, setInstalling] = useState<string | null>(null);
  const [market, setMarket] = useState<MarketPluginItem[]>([]);
  const [loadingMarket, setLoadingMarket] = useState(false);
  const [activeOp, setActiveOp] = useState<{ id: string; label: string; startedAt: number } | null>(null);
  const [cancellingOp, setCancellingOp] = useState(false);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => activeAbortRef.current?.abort(), []);

  const cancelActiveOp = () => {
    if (!activeOp || cancellingOp) return;
    setCancellingOp(true);
    activeAbortRef.current?.abort();
    void host.client.cancelGitClone?.({ operationId: activeOp.id }).catch(() => {});
  };

  const isLocalSourcePath = (src: string) =>
    src.startsWith("/") ||
    src.startsWith("./") ||
    src.startsWith("../") ||
    src.startsWith("~") ||
    /^[A-Za-z]:\\/.test(src);

  const loadMarket = useCallback(async () => {
    if (!host.client.libraryPluginsMarket) return;
    setLoadingMarket(true);
    try {
      setMarket(await host.client.libraryPluginsMarket());
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setLoadingMarket(false);
    }
  }, [host.client, api.overlays]);

  useEffect(() => {
    if (tab === "market" && market.length === 0) void loadMarket();
  }, [tab, market.length, loadMarket]);

  const runProbe = async (overrideSource?: string) => {
    const src = (overrideSource ?? sourceInput).trim();
    if (!host.client.libraryPluginsProbe || !src) return;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setProbing(true);
    setCancellingOp(false);
    setProbe(null);
    if (!isLocalSourcePath(src)) setActiveOp({ id: opId, label: src, startedAt: Date.now() });
    try {
      const res = await host.client.libraryPluginsProbe(src, { operationId: opId, signal: ac.signal });
      setProbe(res);
      setSelectedNames(new Set(res.candidates.filter((c) => !c.alreadyInstalled).map((c) => c.name)));
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeAbortRef.current === ac) activeAbortRef.current = null;
      setProbing(false);
      setActiveOp(null);
      setCancellingOp(false);
    }
  };

  const installProbed = async () => {
    if (!valid || !host.client.libraryPluginsInstall || !probe || selectedNames.size === 0) return;
    const src = sourceInput.trim();
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setInstalling("probe");
    setCancellingOp(false);
    if (!isLocalSourcePath(src)) setActiveOp({ id: opId, label: probe.label || src, startedAt: Date.now() });
    try {
      const res = await host.client.libraryPluginsInstall(
        {
          source: src,
          names: [...selectedNames],
          executors,
          replaceExisting: true,
          operationId: opId,
        },
        ac.signal,
      );
      api.overlays.toast(
        t("library.plugins.installed", { name: res.installed.map((p) => p.name).join(", ") || probe.label }),
        { kind: "ok" },
      );
      onDone();
      close();
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeAbortRef.current === ac) activeAbortRef.current = null;
      setInstalling(null);
      setActiveOp(null);
      setCancellingOp(false);
    }
  };

  const installMarketItem = async (item: MarketPluginItem) => {
    if (!valid || !host.client.libraryPluginsInstall) return;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setInstalling(item.id);
    setCancellingOp(false);
    setActiveOp({ id: opId, label: item.source, startedAt: Date.now() });
    try {
      const res = await host.client.libraryPluginsInstall(
        { source: item.source, names: [item.name], operationId: opId, executors },
        ac.signal,
      );
      api.overlays.toast(t("library.plugins.installed", { name: res.installed[0]?.name ?? item.name }), { kind: "ok" });
      onDone();
      void loadMarket();
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeAbortRef.current === ac) activeAbortRef.current = null;
      setInstalling(null);
      setActiveOp(null);
      setCancellingOp(false);
    }
  };

  const activeCloneProgress = findGitCloneProgress(gitCloneProgress, activeOp?.id);

  const canInstallProbed = tab === "source" && Boolean(probe);

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "source"}
          className={`lib-tab-btn${tab === "source" ? " is-active" : ""}`}
          onClick={() => setTab("source")}
        >
          <Icon name="folder" cls="xs" />
          <span>{t("library.plugins.import")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "market"}
          className={`lib-tab-btn${tab === "market" ? " is-active" : ""}`}
          onClick={() => setTab("market")}
        >
          <Icon name="sparkles" cls="xs" />
          <span>{t("library.plugins.discover")}</span>
        </button>
      </div>

      <div className="lib-modal-scroll">
        <div className="lib-initial-targets">
          <span className="lbl">{valid ? t("library.scope.global") : t("library.market.pluginScope")}</span>
          <TargetSelection
            label={t("library.byAgent.agentsAria")}
            executors={Array.from(new Set([...catalog.keys(), ...executors]))}
            nativeStatus={status}
            selected={executors}
            onChange={setExecutors}
            disabled={!!installing}
          />
        </div>
        <div className="notice">
          <Icon name="shield" cls="xs" />
          <span>{t("library.plugins.hookNote")}</span>
        </div>

        {activeOp ? (
          <CloneProgressCard
            compact
            progress={activeCloneProgress}
            fallbackLabel={activeOp.label}
            fallbackTitle={t("clone.libraryWorking")}
            startedAt={activeOp.startedAt}
            cancelling={cancellingOp}
            onCancel={cancelActiveOp}
          />
        ) : null}

        {tab === "source" ? (
          <div className="lib-sync-stack">
            <form
              className="lib-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runProbe();
              }}
            >
              <input
                className="input mono lib-row-copy"
                aria-label={t("library.plugins.sourcePlaceholder")}
                value={sourceInput}
                onChange={(e) => setSourceInput(e.target.value)}
                placeholder={t("library.plugins.sourcePlaceholder")}
              />
              {api.platform.pickFolder ? (
                <button
                  type="button"
                  className="btn sm"
                  aria-label={t("library.browseEllipsis")}
                  title={t("library.browseEllipsis")}
                  onClick={async () => {
                    const picked = await api.platform.pickFolder?.();
                    if (picked) {
                      setSourceInput(picked);
                      void runProbe(picked);
                    }
                  }}
                >
                  <Icon name="folder" cls="xs" />
                </button>
              ) : null}
              <button type="submit" className="btn sm primary" disabled={probing || !sourceInput.trim()}>
                {probing ? <span className="spin" /> : <Icon name="search" cls="xs" />}
                <span>{t("library.skill.probe")}</span>
              </button>
            </form>

            {probe ? (
              <div className="lib-sync-stack">
                <div className="lib-subhead">
                  <strong className="mono">{probe.label}</strong>
                  <span className="orch-pill is-muted num">
                    {t("library.plugins.count", { n: probe.candidates.length })}
                  </span>
                </div>
                <WizardOptionGroup mode="check" layout="stack" label={t("library.market.pluginCandidates")}>
                  {probe.candidates.map((cand) => {
                    const total =
                      cand.counts.skills +
                      cand.counts.mcp +
                      cand.counts.hooks +
                      cand.counts.profiles +
                      cand.counts.instructions;
                    const selected = selectedNames.has(cand.name);
                    return (
                      <WizardOptionCard
                        key={cand.name}
                        mode="check"
                        compact
                        selected={selected}
                        leading={
                          <LibraryItemIcon
                            kind="plugin"
                            name={cand.name}
                            title={cand.title}
                            description={cand.description}
                            repo={probe.repo ?? sourceInput.trim()}
                            size={32}
                          />
                        }
                        title={`${cand.title} (${cand.format})`}
                        description={cand.description || cand.subpath}
                        badge={cand.alreadyInstalled ? t("library.nativeSync.inLibraryTag") : undefined}
                        meta={t("library.plugins.itemsCount", { count: total })}
                        onSelect={() =>
                          setSelectedNames((prev) => {
                            const next = new Set(prev);
                            if (next.has(cand.name)) next.delete(cand.name);
                            else next.add(cand.name);
                            return next;
                          })
                        }
                      />
                    );
                  })}
                </WizardOptionGroup>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="lib-market-grid">
            {loadingMarket && market.length === 0 ? (
              <SurfacePending variant="lines" labelKey="library.loading" />
            ) : null}
            {market.map((item) => {
              const title = locale === "zh-CN" && item.titleZh ? item.titleZh : item.title;
              const desc = locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description;
              return (
                <div key={item.id} className="lib-market-card">
                  <div className="lib-market-head">
                    <LibraryItemIcon
                      kind="plugin"
                      name={item.name}
                      title={item.title}
                      description={item.description}
                      repo={item.source}
                      homepage={item.homepage}
                      tags={item.tags}
                      size={32}
                    />
                    <strong className="ell lib-row-copy">{title}</strong>
                    <span className="orch-pill is-muted">{item.format}</span>
                  </div>
                  <p className="dim">{desc}</p>
                  <small className="mono dim ell">{item.source}</small>
                  <div className="acts lib-card-acts">
                    {item.installed ? (
                      <span className="orch-pill is-run">{t("library.nativeSync.inLibraryTag")}</span>
                    ) : (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={!valid || installing !== null}
                        onClick={() => void installMarketItem(item)}
                      >
                        {installing === item.id ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                        <span>{t("library.plugins.import")}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        {canInstallProbed ? (
          <>
            <button type="button" className="btn" onClick={close}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={!valid || selectedNames.size === 0 || installing !== null}
              onClick={() => void installProbed()}
            >
              {installing === "probe" ? <span className="spin" /> : <Icon name="download" cls="xs" />}
              <span>{t("library.skill.installSelected", { count: selectedNames.size })}</span>
            </button>
          </>
        ) : (
          <button type="button" className="btn primary" onClick={close}>
            {t("wizard.done")}
          </button>
        )}
      </div>
    </div>
  );
}

function sectionForEntryKind(kind: LibraryEntry["resource"]["kind"]): string {
  switch (kind) {
    case "skill":
      return "skills";
    case "mcp":
      return "mcp";
    case "hook":
      return "hooks";
    case "instruction":
      return "instructions";
    case "profile":
      return "profiles";
    case "suite":
      return "suites";
  }
}

/** Dedicated Plugins Library page managing Claude Code, Codex, and Pi plugin bundles. */
export function PluginsSection({
  title,
  nativeStatus,
  onOpenNativeSync,
  onRefreshNative,
}: {
  title: string;
  lead: string;
  nativeStatus: NativeStatusSummary | null;
  onOpenNativeSync: (initialTab?: "sync" | "conflicts" | "inventory") => void;
  onRefreshNative: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const scope = useLibraryScope();
  const library = useHostTree((s) => s.library);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [expandedPlugin, setExpandedPlugin] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const unmanagedSummary = useUnmanagedNativeSummary();

  const pluginsFn = host.client.libraryPlugins;
  const pluginsRes = useHostResource<LibraryPluginEntry[]>(
    host,
    pluginsFn ? "library:plugins" : null,
    (signal) => (pluginsFn ? pluginsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 30_000, tags: ["library:plugins"], enabled: Boolean(pluginsFn) },
  );
  const invFn = host.client.libraryNativeInventory;
  const invRes = useHostResource<NativeInventorySnapshot>(
    host,
    invFn ? "library:nativeInventory" : null,
    (signal) => (invFn ? invFn(signal) : Promise.reject(new Error("libraryNativeInventory unavailable"))),
    { staleTimeMs: 15_000, tags: ["library:native"], enabled: Boolean(invFn) },
  );

  const plugins = pluginsRes.data ?? [];
  const nativePlugins = useMemo(
    () => (invRes.data?.plugins ?? []).filter((np) => !isNativePluginManaged(np, plugins)),
    [invRes.data?.plugins, plugins],
  );
  const importableNativePlugins = useMemo(
    () => (host.client.libraryPluginsInstall ? nativePlugins.filter((np) => Boolean(np.importSource)) : []),
    [host.client.libraryPluginsInstall, nativePlugins],
  );
  const loading = pluginsRes.loading;

  const entriesByPlugin = useMemo(() => {
    const map = new Map<string, LibraryEntry[]>();
    for (const entry of library) {
      const bundle =
        entry.pluginBundle ?? (entry.origin?.kind === "plugin" ? entry.origin.pluginName : undefined) ?? null;
      if (!bundle) continue;
      const list = map.get(bundle) ?? [];
      list.push(entry);
      map.set(bundle, list);
    }
    return map;
  }, [library]);

  const loadAll = useCallback(async () => {
    await Promise.all([pluginsRes.refresh(true), invRes.refresh(true)]);
  }, [invRes.refresh, pluginsRes.refresh]);

  const openPluginsMarket = () => {
    api.ui.getState().set((s) => ({
      filter: { ...s.filter, "library:sec": "market", "library:marketKind": "plugins" },
    }));
  };

  const jumpToPluginItem = (entry: LibraryEntry) => {
    const sec = sectionForEntryKind(entry.resource.kind);
    api.ui.getState().set((s) => ({
      filter: {
        ...s.filter,
        "library:sec": sec,
        ...(entry.resource.kind === "profile" ? { "library:focusProfile": entry.resource.name } : {}),
        ...(entry.resource.kind === "suite" ? { "library:focusSuite": entry.resource.name } : {}),
      },
    }));
  };

  const bringInNativePlugin = async (np: NativePluginInventoryItem) => {
    if (!scope.isGlobal) {
      api.overlays.toast(t("library.market.pluginScope"), { kind: "info" });
      return;
    }
    if (!host.client.libraryPluginsInstall || !np.importSource) return;
    const key = `native:${np.format}:${np.name}`;
    setBusyName(key);
    try {
      const res = await host.client.libraryPluginsInstall({ source: np.importSource, executors: [np.format] });
      api.overlays.toast(t("library.plugins.installed", { name: res.installed[0]?.name ?? np.name }), { kind: "ok" });
      await loadAll();
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyName(null);
    }
  };

  const bringAllNativePlugins = async () => {
    if (!scope.isGlobal) {
      api.overlays.toast(t("library.market.pluginScope"), { kind: "info" });
      return;
    }
    if (!host.client.libraryPluginsInstall || importableNativePlugins.length === 0) return;
    setBusyName("native:all");
    let count = 0;
    const errors: string[] = [];
    try {
      for (const np of importableNativePlugins) {
        if (!np.importSource) continue;
        try {
          const res = await host.client.libraryPluginsInstall({ source: np.importSource, executors: [np.format] });
          count += res.installed.length;
        } catch (err) {
          errors.push(`${np.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (count > 0) {
        api.overlays.toast(t("library.plugins.bringAllDone", { count }), { kind: "ok" });
      }
      if (errors.length > 0) {
        api.overlays.toast(errors[0] ?? t("library.plugins.importFailed"), { kind: "err" });
      }
      await loadAll();
      onRefreshNative();
    } finally {
      setBusyName(null);
    }
  };

  const openImport = () => {
    overlays.dialog(
      (close) => (
        <PluginImportModal
          onDone={() => {
            void loadAll();
            onRefreshNative();
          }}
          close={close}
        />
      ),
      { title: t("library.plugins.import"), cls: "wide library-editor-dialog" },
    );
  };

  const togglePlugin = async (p: LibraryPluginEntry) => {
    if (!host.client.libraryPluginToggle) return;
    setBusyName(p.name);
    try {
      await host.client.libraryPluginToggle(p.name, !p.disabled);
      await loadAll();
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyName(null);
    }
  };

  const updatePlugin = async (p: LibraryPluginEntry) => {
    if (!host.client.libraryPluginUpdate) return;
    setBusyName(`upd:${p.name}`);
    try {
      await host.client.libraryPluginUpdate(p.name);
      api.overlays.toast(t("library.plugins.updated", { name: p.name }), { kind: "ok" });
      await loadAll();
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyName(null);
    }
  };

  const removePlugin = async (p: LibraryPluginEntry) => {
    if (!host.client.libraryPluginRemove) return;
    const ok = await overlays.confirm({
      title: t("library.remove"),
      body: p.name,
      danger: true,
    });
    if (!ok) return;
    setBusyName(`rm:${p.name}`);
    try {
      await host.client.libraryPluginRemove(p.name);
      api.overlays.toast(t("library.plugins.removed", { name: p.name }), { kind: "ok" });
      await loadAll();
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyName(null);
    }
  };

  const q = query.trim().toLowerCase();
  const shown = plugins.filter(
    (p) => !q || `${p.name} ${p.title} ${p.description} ${p.format} ${p.source}`.toLowerCase().includes(q),
  );

  return (
    <section className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
          {plugins.length > 0 ? <span className="orch-pill is-muted num">{plugins.length}</span> : null}
          {nativePlugins.length > 0 ? (
            <span className="orch-pill is-muted lib-header-hint-pill">
              {t("library.count.discoveredHint", { count: nativePlugins.length })}
            </span>
          ) : null}
        </div>
        <div className="acts">
          <button type="button" className="btn sm" onClick={openPluginsMarket}>
            <Icon name="globe" cls="xs" />
            <span>{t("library.section.market")}</span>
          </button>
          <button type="button" className="btn primary" onClick={openImport} disabled={!scope.isGlobal}>
            <Icon name="plus" cls="sm" />
            <span>{t("library.plugins.import")}</span>
          </button>
        </div>
      </div>

      {!scope.isGlobal ? (
        <div className="notice" role="status">
          {t("library.market.pluginScope")}{" "}
          <button type="button" className="btn xs" onClick={() => scope.setScope("global")}>
            {t("library.scope.global")}
          </button>
        </div>
      ) : null}
      <LibraryTopChrome
        query={query}
        onQueryChange={setQuery}
        showScope={false}
        nativeStatus={nativeStatus}
        unmanagedCount={unmanagedSummary.totalActionable}
        onOpenBringIn={() => onOpenNativeSync("inventory")}
        onOpenNativeSync={() => onOpenNativeSync("sync")}
        onOpenBackups={() => onOpenNativeSync("conflicts")}
      />

      {loading && plugins.length === 0 ? (
        <SurfacePending variant="lines" labelKey="library.loading" />
      ) : shown.length > 0 ? (
        <ul className="library-rows">
          {shown.map((p) => {
            const total = p.counts.skills + p.counts.mcp + p.counts.hooks + p.counts.profiles + p.counts.instructions;
            const bundledEntries = entriesByPlugin.get(p.name) ?? [];
            const expanded = expandedPlugin === p.name;
            const countSummary = [
              p.description,
              p.counts.skills ? t("library.plugins.countSkills", { count: p.counts.skills }) : null,
              p.counts.mcp ? t("library.plugins.countMcp", { count: p.counts.mcp }) : null,
              p.counts.profiles ? t("library.plugins.countProfiles", { count: p.counts.profiles }) : null,
              p.counts.hooks ? t("library.plugins.countHooks", { count: p.counts.hooks }) : null,
              p.counts.instructions ? t("library.plugins.countInstructions", { count: p.counts.instructions }) : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <li key={p.name} className={`lib-expandable-item${p.disabled ? " is-paused" : ""}`}>
                <div className="lib-expandable-row">
                  <div className="lib-row-lead">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={!p.disabled}
                      aria-label={p.title}
                      className={`switch lib-row-switch${!p.disabled ? " on" : ""}`}
                      disabled={busyName !== null}
                      onClick={() => void togglePlugin(p)}
                    />
                    <button
                      type="button"
                      className="library-entry"
                      aria-expanded={bundledEntries.length > 0 ? expanded : undefined}
                      onClick={() => {
                        if (bundledEntries.length > 0) setExpandedPlugin(expanded ? null : p.name);
                      }}
                    >
                      <LibraryItemIcon
                        kind="plugin"
                        name={p.name}
                        title={p.title}
                        description={p.description}
                        repo={p.source}
                        size={34}
                      />
                      <span className="library-entry-copy lib-row-copy">
                        <strong className="lib-entry-title-wrap">
                          <span>{p.title}</span>
                          <span className="orch-pill is-muted lib-inline-pill">{p.format}</span>
                          {p.version ? (
                            <span className="orch-pill is-muted lib-inline-pill mono">v{p.version}</span>
                          ) : null}
                          <span className="orch-pill is-run lib-inline-pill num">
                            {t("library.plugins.itemsCount", { count: total })}
                          </span>
                          {p.nativeDoubleLoadWarning ? (
                            <span className="orch-pill is-warn lib-inline-pill" title={p.nativeDoubleLoadWarning}>
                              {t("library.plugins.doubleLoadWarn")}
                            </span>
                          ) : null}
                        </strong>
                        <small>{countSummary}</small>
                      </span>
                    </button>
                  </div>
                  <div className="acts lib-row-actions">
                    {bundledEntries.length > 0 ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        aria-expanded={expanded}
                        onClick={() => setExpandedPlugin(expanded ? null : p.name)}
                      >
                        <span>{t("library.plugins.inspectContents")}</span>
                        <span className={`lib-chev${expanded ? " is-open" : ""}`} aria-hidden="true">
                          <Icon name="chev" cls="xs" />
                        </span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn xs"
                      disabled={busyName !== null}
                      onClick={() => void updatePlugin(p)}
                    >
                      {busyName === `upd:${p.name}` ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                      <span>{t("library.plugins.update")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={busyName !== null}
                      aria-label={t("library.remove")}
                      onClick={() => void removePlugin(p)}
                    >
                      {busyName === `rm:${p.name}` ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
                    </button>
                  </div>
                </div>

                {expanded && bundledEntries.length > 0 ? (
                  <div className="lib-detail-drawer lib-plugin-contents">
                    <div className="lib-subhead">
                      <span className="dim">{t("library.plugins.inspectContents")}</span>
                      <span className="orch-pill is-muted num">{bundledEntries.length}</span>
                    </div>
                    <div className="lib-plugin-contents-list">
                      {bundledEntries.map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          className="lib-plugin-content-item"
                          onClick={() => jumpToPluginItem(entry)}
                        >
                          <LibraryItemIcon {...libraryEntryIconProps(entry)} size={26} />
                          <span className="mono ell">{entry.resource.name}</span>
                          <span className="orch-pill is-muted">{entry.resource.kind}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : !q && importableNativePlugins.length > 0 ? (
        <div className="lib-empty-compact">
          <div className="lib-empty-compact-lead">
            <span className="library-tile" aria-hidden="true">
              <Icon name="puzzle" cls="sm" />
            </span>
            <div className="lib-empty-compact-copy">
              <strong>{t("library.empty.foundTitle", { count: importableNativePlugins.length })}</strong>
              <p>{t("library.empty.foundBody")}</p>
            </div>
          </div>
          <div className="acts lib-empty-compact-acts">
            <button
              type="button"
              className="btn sm primary"
              disabled={busyName !== null}
              onClick={() => void bringAllNativePlugins()}
            >
              {busyName === "native:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
              <span>{t("library.found.emptyBringIn", { count: importableNativePlugins.length })}</span>
            </button>
            <button type="button" className="btn sm" onClick={openPluginsMarket}>
              <Icon name="globe" cls="xs" />
              <span>{t("library.market.browseCta")}</span>
            </button>
            <button type="button" className="btn sm ghost" onClick={openImport}>
              <Icon name="plus" cls="xs" />
              <span>{t("library.plugins.import")}</span>
            </button>
          </div>
        </div>
      ) : (
        <EmptyState
          surface="doc"
          scene={q ? "search" : "library"}
          title={q ? t("library.noMatches") : t("library.plugins.emptyTitle")}
          body={q ? undefined : t("library.plugins.emptyBody")}
          actions={
            q ? (
              <button type="button" className="btn sm" onClick={() => setQuery("")}>
                {t("right.clearFilter")}
              </button>
            ) : (
              <div className="acts">
                <button type="button" className="btn primary" onClick={openImport}>
                  <Icon name="plus" cls="sm" />
                  <span>{t("library.plugins.import")}</span>
                </button>
              </div>
            )
          }
        />
      )}

      {nativePlugins.length > 0 ? (
        <section className="lib-found-section">
          <div className="lib-subhead">
            <div className="lib-inline-title">
              <h2>{t("library.plugins.nativeSection")}</h2>
              <span className="orch-pill is-muted num">{nativePlugins.length}</span>
            </div>
            <div className="acts">
              {importableNativePlugins.length > 1 ? (
                <button
                  type="button"
                  className="btn xs lib-soft-btn"
                  disabled={busyName !== null}
                  onClick={() => void bringAllNativePlugins()}
                >
                  {busyName === "native:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                  <span>{t("library.found.bringInAll", { count: importableNativePlugins.length })}</span>
                </button>
              ) : null}
            </div>
          </div>
          <p className="dim lib-found-sub">{t("library.plugins.nativeSub")}</p>
          <ul className="library-rows lib-found-rows">
            {nativePlugins.map((np) => {
              const rowKey = `native:${np.format}:${np.name}`;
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
                    <div className="library-entry-copy lib-row-copy">
                      <strong>
                        <span className="mono">{np.name}</span>
                        <span className="orch-pill is-muted lib-inline-pill">{np.format}</span>
                        {np.version ? (
                          <span className="orch-pill is-muted lib-inline-pill mono">v{np.version}</span>
                        ) : null}
                        <span className={`orch-pill lib-inline-pill ${np.enabled ? "is-run" : "is-muted"}`}>
                          {np.enabled ? t("library.plugins.statusOn") : t("library.plugins.statusOff")}
                        </span>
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
                        disabled={busyName !== null}
                        onClick={() => void bringInNativePlugin(np)}
                      >
                        {busyName === rowKey ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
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
        </section>
      ) : null}
    </section>
  );
}
