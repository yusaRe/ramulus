import {
  type ExecutorId,
  type LibrarySyncKind,
  ProjectExportBundle,
  type ProjectImportItemSpec,
  type ProjectNativeStatus,
} from "@ramulus/core";
import { type ChangeEvent, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { saveClientFile } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { type AggregatedProjectOwnItem, aggregateProjectOwnItems, canonicalAssetSlug } from "./aggregate.ts";
import { entryChunks } from "./bulk.ts";
import { ProjectWriteScope } from "./InstructionProtection.tsx";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { AgentSourceCluster, LibrarySegmentedTabs, nativeItemIconProps, useLibrarySettings } from "./shared.tsx";
import { rawLibraryId } from "./target-catalog.ts";

/**
 * Workspaces & Project Native Sync panel rendered in the Files section
 * (and optionally filtered by `filterKind` inside Workspace-scoped Skill / MCP / Hook pages).
 * Displays active workspace sync status, .git/info/exclude tracking, sibling Git Worktrees,
 * Export / Apply JSON bundles, and actionable "Project's own" discovered assets with 1-click Bring in.
 */
export function ProjectSyncSection({
  focusWorkspaceId,
  agentId,
  filterKind,
  onChanged,
  globalContext = false,
}: {
  focusWorkspaceId?: string | null | undefined;
  filterKind?: LibrarySyncKind | undefined;
  agentId?: string | undefined;
  onChanged?: (() => void) | undefined;
  globalContext?: boolean | undefined;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const entries = useHostTree((state) => state.library);
  const { nativeSync } = useLibrarySettings();
  // The primary status projection already includes per-workspace inventory.
  const primary = !!host.client.libraryNativeStatus;
  const status = useHostResource(
    host,
    primary ? "library:nativeStatus" : null,
    (signal) => host.client.libraryNativeStatus?.(signal) ?? Promise.resolve(null),
    { enabled: primary, staleTimeMs: 15_000, tags: ["library:native"] },
  );
  const fallback = useHostResource(
    host,
    !primary && host.client.libraryProjects ? "library:projects" : null,
    (signal) => host.client.libraryProjects?.(signal) ?? Promise.resolve([]),
    { enabled: !primary && !!host.client.libraryProjects, staleTimeMs: 15_000, tags: ["library:native"] },
  );
  const query = primary ? status : fallback;
  const projects = primary ? status.data?.projects : fallback.data;
  const loading = query.loading || query.refreshing;
  const loadError = query.error;
  const load = () => query.refresh(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bringScopeByWs, setBringScopeByWs] = useState<Record<string, "workspace" | "global">>({});
  const [applyTargetWs, setApplyTargetWs] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const managedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) {
      set.add(`${e.resource.kind}:${canonicalAssetSlug(e.resource.name)}`);
      set.add(`${e.resource.kind}:${e.resource.name.toLowerCase()}`);
    }
    return set;
  }, [entries]);

  const primaryId = useHostTree((state) => state.host?.id);
  const workspaces = useHostTree((state) => state.workspaces);
  const visible = useMemo(() => {
    if (!projects) return [];
    const workspace = focusWorkspaceId
      ? workspaces.find((w) => w.id === focusWorkspaceId && w.hostId === primaryId)
      : null;
    const base = focusWorkspaceId
      ? projects.filter((p) => workspace && p.workspaceId === rawLibraryId(workspace.id) && p.path === workspace.path)
      : projects;
    if (!filterKind) return base;
    return base.filter((p) =>
      p.ownItems.some((item) => item.kind === filterKind && (!agentId || item.executor === agentId)),
    );
  }, [filterKind, focusWorkspaceId, projects, agentId, primaryId, workspaces]);

  if (!primary && !host.client.libraryProjects) return null;

  const isOwnInLibrary = (p: ProjectNativeStatus, own: AggregatedProjectOwnItem): boolean => {
    if (own.kind === "instruction") {
      const displayName = `${p.name} · ${own.paths[0] ?? own.name}`;
      return (
        managedKeys.has(`instruction:${displayName.toLowerCase()}`) ||
        managedKeys.has(`instruction:${canonicalAssetSlug(displayName)}`)
      );
    }
    return managedKeys.has(`${own.kind}:${canonicalAssetSlug(own.name)}`);
  };

  const toImportSpec = (own: AggregatedProjectOwnItem): ProjectImportItemSpec => {
    const primarySource = own.sources[0] ?? "claude";
    const targetExecutors = own.sources.filter((s): s is ExecutorId => s !== "shared-agents");
    return {
      kind: own.kind,
      executor: primarySource,
      name: own.name,
      path: own.paths[0] ?? own.name,
      ...(targetExecutors.length > 0 && own.kind !== "hook" ? { targetExecutors } : {}),
    };
  };

  const bringInOwn = async (p: ProjectNativeStatus, items: AggregatedProjectOwnItem[], busyKey: string) => {
    if (!host.client.libraryProjectImportOwn || items.length === 0) return;
    const scope = bringScopeByWs[p.workspaceId] ?? "workspace";
    setBusyId(busyKey);
    let imported = 0;
    let skipped = 0;
    let reason: string | undefined;
    try {
      for (const part of entryChunks(items)) {
        const res = await host.client.libraryProjectImportOwn(p.workspaceId, { items: part.map(toImportSpec), scope });
        imported += res.imported.length;
        skipped += res.skipped.length;
        reason ??= res.skipped[0]?.reason;
      }
      if (imported)
        api.overlays.toast(
          skipped
            ? t("library.found.bringAllPartial", { imported, skipped })
            : t("library.projects.bringInDone", { count: imported }),
          { kind: "ok" },
        );
      else if (skipped) api.overlays.toast(reason ?? t("library.files.skipped"), { kind: "info" });
    } catch (err) {
      const done = imported + skipped;
      api.overlays.toast(
        [
          done ? t("library.bulk.partial", { done, left: items.length - done }) : "",
          err instanceof Error ? err.message : String(err),
        ]
          .filter(Boolean)
          .join(" · "),
        { kind: "err" },
      );
    } finally {
      if (!primary || !onChanged) void load();
      onChanged?.();
      setBusyId(null);
    }
  };

  const syncWorkspace = async (p: ProjectNativeStatus) => {
    if (!host.client.libraryProjectSync) return;
    setBusyId(p.workspaceId);
    try {
      const updated = await host.client.libraryProjectSync(p.workspaceId);
      if (!primary || !onChanged) void load();
      api.overlays.toast(t("library.projects.synced", { name: updated.name, count: updated.appliedCount }), {
        kind: "ok",
      });
      onChanged?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyId(null);
    }
  };

  const exportProject = async (p: ProjectNativeStatus) => {
    if (!host.client.libraryProjectExport) return;
    try {
      const bundle = await host.client.libraryProjectExport(p.workspaceId);
      await saveClientFile(
        {
          filename: `${p.name.replace(/[^a-zA-Z0-9_-]+/g, "-")}-library.json`,
          text: JSON.stringify(bundle, null, 2),
          mimeType: "application/json;charset=utf-8",
        },
        api.platform,
      );
      api.overlays.toast(t("library.bundle.exportDone", { count: bundle.entries.length }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const handleApplyFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    const wsId = applyTargetWs;
    setApplyTargetWs(null);
    if (!file || !wsId || !host.client.libraryProjectApply) return;
    try {
      const parsed = ProjectExportBundle.safeParse(JSON.parse(await file.text()));
      if (!parsed.success) {
        api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
        return;
      }
      setBusyId(wsId);
      const res = await host.client.libraryProjectApply(wsId, parsed.data);
      if (!primary || !onChanged) void load();
      api.overlays.toast(t("library.projects.applied", { count: res.applied + res.created }), { kind: "ok" });
      onChanged?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyId(null);
    }
  };

  if (loadError && !filterKind)
    return (
      <div role="alert" className="notice err">
        {loadError}
        {query.retryable ? (
          <button type="button" className="btn sm" disabled={loading} onClick={() => void load()}>
            {t("common.retry")}
          </button>
        ) : null}
      </div>
    );
  if ((!loading && visible.length === 0) || (filterKind && visible.length === 0)) return null;

  const localizedKind = (kind: LibrarySyncKind) =>
    t(`library.nativeSync.kind.${kind}` as "library.nativeSync.kind.skill");

  const renderOwnItemsBody = (
    p: ProjectNativeStatus,
    groupedOwn: AggregatedProjectOwnItem[],
    importableOwn: AggregatedProjectOwnItem[],
    bringScope: "workspace" | "global",
    canBringIn: boolean,
  ) => (
    <>
      {canBringIn && importableOwn.length > 0 ? (
        <div className="lib-project-own-bar">
          <LibrarySegmentedTabs
            role="radiogroup"
            ariaLabel={t("library.scope.label")}
            value={bringScope}
            onChange={(next) => setBringScopeByWs((prev) => ({ ...prev, [p.workspaceId]: next }))}
            options={[
              { value: "workspace", label: t("library.projects.bringInScopeWorkspace") },
              { value: "global", label: t("library.projects.bringInScopeGlobal") },
            ]}
          />
          {importableOwn.length > 1 ? (
            <button
              type="button"
              className="btn xs lib-soft-btn"
              disabled={busyId !== null}
              onClick={() => void bringInOwn(p, importableOwn, `own:${p.workspaceId}:all`)}
            >
              {busyId === `own:${p.workspaceId}:all` ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
              <span>{t("library.projects.bringAllOwn", { count: importableOwn.length })}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <ul className="lib-project-own-list">
        {groupedOwn.map((own) => {
          const inLib = isOwnInLibrary(p, own);
          const rowBusyKey = `own:${p.workspaceId}:${own.key}`;
          return (
            <li key={own.key} className="lib-sync-path-row lib-project-own-row">
              <LibraryItemIcon
                {...nativeItemIconProps({ kind: own.kind, name: own.name, summary: own.summary })}
                size={26}
              />
              {!filterKind ? <span className="orch-cap">{localizedKind(own.kind)}</span> : null}
              <strong className="mono">{own.name}</strong>
              <AgentSourceCluster sources={own.sources} maxVisible={4} />
              <code className="mono dim ell" title={own.paths.join("\n")}>
                {own.paths[0]}
              </code>
              {canBringIn && own.kind !== "hook" ? (
                inLib ? (
                  <span className="orch-pill is-run lib-inline-pill">{t("library.files.inLibrary")}</span>
                ) : (
                  <button
                    type="button"
                    className="btn xs lib-soft-btn"
                    title={t("library.found.importHint")}
                    disabled={busyId !== null}
                    onClick={() => void bringInOwn(p, [own], rowBusyKey)}
                  >
                    {busyId === rowBusyKey ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                    <span>{t("library.found.bringIn")}</span>
                  </button>
                )
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );

  if (filterKind) {
    return (
      <section className="lib-projects-section is-filtered" aria-label={t("library.projects.title")}>
        <div className="lib-sync-stack">
          {visible.map((p) => {
            const groupedOwn = aggregateProjectOwnItems(
              p.ownItems.filter((item) => item.kind === filterKind && (!agentId || item.executor === agentId)),
            );
            if (groupedOwn.length === 0) return null;
            const importableOwn = groupedOwn.filter((own) => own.kind !== "hook" && !isOwnInLibrary(p, own));
            const bringScope = bringScopeByWs[p.workspaceId] ?? "workspace";
            const canBringIn = Boolean(host.client.libraryProjectImportOwn);
            return (
              <div key={p.workspaceId} className="lib-project-card is-compact">
                <div className="lib-subhead">
                  <div className="lib-inline-title">
                    <h3>{t("library.projects.ownTitle", { count: groupedOwn.length })}</h3>
                    <span className="orch-pill is-muted lib-inline-pill">{p.name}</span>
                  </div>
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={loading}
                    aria-label={t("right.refresh")}
                    title={t("right.refresh")}
                    onClick={() => void load()}
                  >
                    {loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  </button>
                </div>
                {renderOwnItemsBody(p, groupedOwn, importableOwn, bringScope, canBringIn)}
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <section className={`lib-projects-section${globalContext ? " is-global-context" : ""}`}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        hidden
        className="lib-hidden-file-input"
        onChange={(e) => void handleApplyFile(e)}
      />

      <div className="lib-subhead">
        <h2 className="dsec lib-projects-heading">{t("library.projects.title")}</h2>
        <button
          type="button"
          className="btn xs ghost"
          disabled={loading}
          aria-label={t("right.refresh")}
          title={t("right.refresh")}
          onClick={() => void load()}
        >
          {loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
        </button>
      </div>
      {nativeSync.enabled && nativeSync.projectSync ? (
        <p className="dim lib-found-sub">{t("library.projects.sub")}</p>
      ) : null}

      <div className="lib-sync-stack">
        {visible.map((p) => {
          const groupedOwn = aggregateProjectOwnItems(p.ownItems);
          const importableOwn = groupedOwn.filter((own) => own.kind !== "hook" && !isOwnInLibrary(p, own));
          const bringScope = bringScopeByWs[p.workspaceId] ?? "workspace";
          const canBringIn = Boolean(host.client.libraryProjectImportOwn);

          const actions: MenuItem[] = [];
          if (host.client.libraryProjectExport)
            actions.push({ label: t("library.projects.export"), icon: "download", run: () => void exportProject(p) });
          if (host.client.libraryProjectApply)
            actions.push({
              label: t("library.projects.apply"),
              icon: "importData",
              run: () => {
                setApplyTargetWs(p.workspaceId);
                fileInputRef.current?.click();
              },
            });
          if (host.client.libraryProjectSync && nativeSync.enabled && nativeSync.projectSync)
            actions.push({ label: t("library.nativeSync.syncNow"), icon: "reload", run: () => void syncWorkspace(p) });
          return (
            <div key={p.workspaceId} className="lib-project-card">
              <div className="lib-feature-head">
                <div className="library-entry-copy">
                  <strong className="lib-entry-title-wrap">
                    <span>{p.name}</span>
                    {p.appliedCount > 0 ? (
                      <span className="orch-pill is-run lib-inline-pill">{p.appliedCount}</span>
                    ) : null}
                    {p.isGitRepo && p.excludePath ? (
                      <span className="orch-pill is-muted lib-inline-pill mono" title={p.excludePath}>
                        {t("library.projects.gitExclude")}
                        {p.excludedCount > 0 ? ` · ${p.excludedCount}` : ""}
                      </span>
                    ) : null}
                    {p.worktreeSiblings.length > 0 ? (
                      <span className="orch-pill is-muted lib-inline-pill">
                        {t("library.projects.worktrees", { count: p.worktreeSiblings.length })}
                      </span>
                    ) : null}
                  </strong>
                  <small className="mono">{p.path}</small>
                </div>
                {actions.length > 0 ? (
                  <button
                    type="button"
                    className="ibtn lib-more-btn"
                    disabled={busyId !== null}
                    aria-haspopup="menu"
                    aria-label={`${t("common.more")} · ${p.name}`}
                    onClick={(e) => api.overlays.menu(e.currentTarget, actions, { align: "end" })}
                  >
                    {busyId === p.workspaceId ? <span className="spin" /> : <Icon name="more" cls="xs" />}
                  </button>
                ) : null}
              </div>

              {status.data?.supportsInstructionProtection ? (
                <ProjectWriteScope
                  project={p}
                  changed={() => {
                    if (onChanged) onChanged();
                    else void load();
                  }}
                />
              ) : null}
              {groupedOwn.length > 0 ? (
                <Disclosure
                  className="lib-global-paths-details"
                  summary={t("library.projects.ownTitle", { count: groupedOwn.length })}
                >
                  {renderOwnItemsBody(p, groupedOwn, importableOwn, bringScope, canBringIn)}
                </Disclosure>
              ) : !p.appliedCount &&
                !nativeSync.localInstructionFiles?.some((item) => item.workspaceId === p.workspaceId) ? (
                <small className="dim">{t("library.projects.ownEmpty")}</small>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
