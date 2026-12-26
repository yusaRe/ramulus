// Polished Project & Worktree Management detail view (`project:<projectId>` tab).
// Supports single-Host and linked multi-Host CompositeProjects (Host filter pills, per-Host
// offline cached notices, cross-Host linking, clickable avatars, GitHub linkage, and nested worktree trees).
import {
  type Project,
  requiredDeviceManagementCapability,
  resolveProjectGitHub,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { type CSSProperties, useId, useMemo, useState } from "react";
import { useHostLabels } from "../host/display-names.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { buildWorktreeForest, formatWorkspacePath, isRemote } from "../model/tree.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { type AncestorGuide, buildRowRails } from "../shell/rails.ts";
import { TreeRails } from "../shell/TreeRow.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import {
  confirmAndDeleteProject,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  hostAliasEditor,
  workspaceMenuItems,
} from "./actions.tsx";
import { HostChip } from "./HostChip.tsx";
import { openProjectIdentityDialog, openWorkspaceIdentityDialog } from "./IdentityPickerDialog.tsx";
import { openLinkProjectDialog } from "./LinkProjectDialog.tsx";
import { sidebarAgentWorktrees } from "./model/agent-ownership.ts";
import { ProjectWorktreeDiscoveryCard } from "./WorktreeDiscoveryDialog.tsx";
import { openWorktreeWizard } from "./WorktreeWizard.tsx";

export function ProjectDetail({ projectId }: { projectId: string }) {
  const api = useShell();
  const t = useT();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useHostTree((s) => s.agents);
  const displayWorktrees = useMemo(() => sidebarAgentWorktrees(agents, workspaces), [agents, workspaces]);
  const host = useHostTree((s) => s.host);
  const labels = useHostLabels();
  const project = useMemo(() => projects.find((p) => p.id === projectId), [projects, projectId]);
  const source = api.host.directory?.sourceForProject(projectId);
  const renameReasonId = useId();
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [retryingHost, setRetryingHost] = useState<string | null>(null);
  const [removingWorktreeIds, setRemovingWorktreeIds] = useState<Set<string>>(() => new Set());

  // Resolve all member Projects sharing this project's `groupKey` into one CompositeProject view.
  const memberProjects = useMemo<Project[]>(() => {
    if (!project) return [];
    const gk = !project.personal ? project.groupKey?.trim() : null;
    if (!gk) return [project];
    return projects.filter((p) => !p.personal && p.groupKey?.trim() === gk);
  }, [project, projects]);

  const memberSections = useMemo(() => {
    const sections = memberProjects.map((mp) => {
      const src = api.host.directory?.sourceForProject(mp.id);
      const key = src?.key ?? mp.id;
      const label = labels.name(src) || host?.name || t("host.localService");
      const raw = workspaces.filter((w) => w.projectId === mp.id && !w.archived);
      const forest = buildWorktreeForest(raw);
      return { project: mp, source: src, hostKey: key, hostLabel: label, local: src ? src.local : true, forest };
    });
    sections.sort((a, b) => Number(b.local) - Number(a.local) || a.hostLabel.localeCompare(b.hostLabel));
    return sections;
  }, [api.host.directory, host?.name, labels, memberProjects, t, workspaces]);

  const isMultiHostComposite = memberSections.length > 1;
  const visibleSections = useMemo(
    () => (hostFilter === "all" ? memberSections : memberSections.filter((s) => s.hostKey === hostFilter)),
    [hostFilter, memberSections],
  );
  const allMemberWorkspaces = useMemo(() => memberSections.flatMap((s) => s.forest), [memberSections]);
  const visibleWorkspaces = useMemo(() => visibleSections.flatMap((s) => s.forest), [visibleSections]);

  if (!project) {
    return (
      <div className="stage-empty">
        <EmptyState surface="stage" scene="files" title={t("project.missing")} />
      </div>
    );
  }

  const personalName = labels.personal(project, source);
  const detectedGitHub = project.personal
    ? null
    : (memberProjects.map((mp) => resolveProjectGitHub(mp, workspaces)).find(Boolean) ?? null);
  const worktreeCount = allMemberWorkspaces.filter((item) => item.ws.worktree).length;
  const renameReason = deviceCapabilityReason(t, source, requiredDeviceManagementCapability("project.rename"));
  const deleteReason =
    memberProjects
      .filter((mp) => !mp.personal)
      .map((mp) =>
        deviceCapabilityReason(
          t,
          api.host.directory?.sourceForProject(mp.id),
          requiredDeviceManagementCapability("project.delete"),
        ),
      )
      .find(Boolean) || false;
  const registerReason = deviceCapabilityReason(t, source, requiredDeviceManagementCapability("workspace.add"));
  const avatarReason = !source?.capabilities?.includes("operate") && renameReason;
  const canLinkHosts = !project.personal && (Boolean(project.groupKey) || labels.multiple);

  const retryHost = (hostKey: string) => {
    if (!api.host.directory || retryingHost) return;
    setRetryingHost(hostKey);
    void api.host.directory
      .recheck(hostKey, { reason: "manual" })
      .catch(() => {})
      .finally(() => setRetryingHost((cur) => (cur === hostKey ? null : cur)));
  };

  const editAlias = project.personal && hostAliasEditor(api, source);
  const renameProject = () => {
    formDialog(api.overlays, {
      title: t("project.renameTitle"),
      ok: t("common.save"),
      fields: [{ id: "name", label: t("common.name"), value: project.name }],
      submit: async (v) => {
        const name = (v.name ?? "").trim();
        if (!name) return { field: "name", message: t("common.nameRequired") };
        const r = await runCommand(api.host, "project.rename", { projectId: project.id, name });
        return r.error ? { field: "name", message: r.error } : null;
      },
    });
  };

  const renderWorkspaceRow = (
    {
      ws,
      isFamilyChild,
      depth,
      parentBranch,
    }: {
      ws: Workspace;
      isFamilyChild: boolean;
      depth: number;
      parentBranch: string | null;
    },
    inFamilyCard = false,
  ) => {
    const wsSource = api.host.directory?.sourceForWorkspace(ws.id);
    const remote = wsSource ? !wsSource.local : isRemote(ws, host);
    const isGit = ws.branch !== null || ws.git != null;
    const activeAgents = agents.filter((a) => (displayWorktrees.get(a.id) ?? a.workspaceId) === ws.id && !a.archived);
    const linkedAgent = agents.find((agent) => agent.id === ws.linkedAgentId && !agent.archived);
    const creatorAgent = ws.createdByAgentId
      ? (agents.find((a) => a.id === ws.createdByAgentId) ??
        agents.find((a) => unscopeIdentifier(a.id) === unscopeIdentifier(ws.createdByAgentId ?? "")))
      : undefined;
    const clampedDepth = Math.min(4, depth);
    const showBranchSub = Boolean(ws.branch && (!ws.worktree || ws.name !== ws.branch));
    const isDerivedWt = Boolean(ws.worktree && !ws.primary);
    return (
      <div
        className={`proj-ws-row${inFamilyCard ? " is-in-family" : ""}${isFamilyChild ? " is-wt-child" : ""}${isDerivedWt ? " is-derived-wt" : ""}`}
        data-wt-depth={clampedDepth > 0 ? clampedDepth : undefined}
        key={ws.id}
      >
        <button
          type="button"
          className="proj-ws-av-btn"
          data-tip={t("avatar.customize")}
          aria-label={`${labels.workspace(ws)} · ${t("avatar.customize")}`}
          onClick={() => openWorkspaceIdentityDialog(api, ws)}
        >
          <WorkspaceAvatar workspace={ws} size={isFamilyChild ? "md" : "lg"} worktreeBadge={!isFamilyChild} />
          <span className="proj-ws-av-edit" aria-hidden="true">
            <Icon name="palette" cls="xs" />
          </span>
        </button>

        <div className="proj-ws-main">
          <div className="proj-ws-top">
            <b className="ell">{labels.workspace(ws)}</b>
            {ws.primary ? <span className="tag">{t("ws.primary")}</span> : null}
            {ws.worktree && !inFamilyCard ? <span className="tag">{t("ws.worktree")}</span> : null}
            {ws.git?.repoSubpath ? <span className="tag mono">{ws.git.repoSubpath}</span> : null}
            {depth >= 2 && parentBranch ? (
              <span className="tag mono wt-lineage-pill" title={parentBranch}>
                {t("wt.lineageFrom", { branch: parentBranch })}
              </span>
            ) : null}
            {ws.git?.github ? <span className="tag mono">{`${ws.git.github.owner}/${ws.git.github.repo}`}</span> : null}
            {ws.unavailable ? <span className="tag err">{t("ws.unavailableTag")}</span> : null}
          </div>
          <div className="proj-ws-sub">
            {showBranchSub ? (
              <span className="proj-ws-br mono">
                <Icon name="branch" cls="xs" />
                <span>{ws.branch}</span>
              </span>
            ) : null}
            <span className="mono ell" title={ws.path}>
              {formatWorkspacePath(ws.path)}
            </span>
            {!isMultiHostComposite && !inFamilyCard && !(personalName && wsSource?.connection === "live") ? (
              remote ? (
                <HostChip source={wsSource} displayName={labels.name(wsSource)} fallbackName={ws.hostId} />
              ) : host?.name ? (
                <span className="dim">{host.name}</span>
              ) : null
            ) : null}
            <span className="dim">{t("project.agentCount", { n: activeAgents.length })}</span>
            {linkedAgent ? (
              <span className="dim ell" title={linkedAgent.title}>
                {t("wt.owner.linked", { name: linkedAgent.title })}
              </span>
            ) : null}
            {creatorAgent && !activeAgents.some((a) => a.id === creatorAgent.id) ? (
              <span className="dim ell" title={creatorAgent.title}>
                {t("wt.owner.createdBy", { name: creatorAgent.title })}
              </span>
            ) : null}
          </div>
        </div>

        <div className="proj-ws-acts">
          <button
            type="button"
            className="ibtn proj-ws-act is-customize"
            data-tip={t("avatar.customize")}
            aria-label={t("avatar.customize")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openWorkspaceIdentityDialog(api, ws);
            }}
          >
            <Icon name="palette" cls="sm" />
            <span className="proj-ws-act-lbl">{t("mob.customizeShort")}</span>
          </button>
          {isGit && !ws.unavailable ? (
            <button
              type="button"
              className="ibtn proj-ws-act"
              data-tip={t("wt.new")}
              aria-label={t("wt.new")}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                openWorktreeWizard(api, ws);
              }}
            >
              <Icon name="branch" cls="sm" />
              <span className="proj-ws-act-lbl">{t("mob.worktreeShort")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn proj-ws-act"
            data-tip={t("wb.newAgent")}
            aria-label={t("wb.newAgent")}
            disabled={!!ws.unavailable}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.actions.newAgent(ws.id);
            }}
          >
            <Icon name="plus" cls="sm" />
            <span className="proj-ws-act-lbl">{t("mob.agentShort")}</span>
          </button>
          {ws.worktree && !ws.primary ? (
            <button
              type="button"
              className="ibtn proj-ws-act danger"
              data-tip={t("wt.remove.oneClick")}
              aria-label={t("wt.remove.oneClick")}
              disabled={Boolean(deviceCapabilityReason(t, wsSource, "operate")) || removingWorktreeIds.has(ws.id)}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                setRemovingWorktreeIds((prev) => {
                  const next = new Set(prev);
                  next.add(ws.id);
                  return next;
                });
                void deleteWorktreeImmediately(api, ws).finally(() => {
                  setRemovingWorktreeIds((prev) => {
                    if (!prev.has(ws.id)) return prev;
                    const next = new Set(prev);
                    next.delete(ws.id);
                    return next;
                  });
                });
              }}
            >
              {removingWorktreeIds.has(ws.id) ? <span className="spin" /> : <Icon name="trash" cls="sm" />}
              <span className="proj-ws-act-lbl">{t("common.delete")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn proj-ws-act is-more"
            aria-label={t("ws.actions")}
            aria-haspopup="menu"
            onClick={(ev) => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.overlays.menu(ev.currentTarget, workspaceMenuItems(api, ws), { align: "end" });
            }}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      </div>
    );
  };

  type ForestItem = {
    ws: Workspace;
    isFamilyChild: boolean;
    depth: number;
    parentBranch: string | null;
  };

  const renderForestList = (forest: ForestItem[]) => {
    const groups: Array<{ root: ForestItem; children: ForestItem[] }> = [];
    for (const item of forest) {
      const lastGroup = groups[groups.length - 1];
      if (!item.isFamilyChild || !lastGroup) {
        groups.push({ root: item, children: [] });
      } else {
        lastGroup.children.push(item);
      }
    }
    return (
      <div className="proj-ws-list">
        {groups.map(({ root, children }) => {
          if (children.length === 0) return renderWorkspaceRow(root, false);
          const familyNodes = [root, ...children];
          const hasLaterSiblingAt = (idx: number, targetDepth: number): boolean => {
            if (targetDepth <= 0) return false;
            for (let j = idx + 1; j < familyNodes.length; j++) {
              const dj = familyNodes[j]?.depth;
              if (dj === undefined || dj < targetDepth) break;
              if (dj === targetDepth) return true;
            }
            return false;
          };
          const renderFamilyNode = (item: ForestItem, idx: number) => {
            const d0 = item.depth;
            const clampedWtDepth = Math.min(4, d0);
            const rowD = 1 + clampedWtDepth;
            const nextItem = familyNodes[idx + 1];
            const hasDirectChild = nextItem !== undefined && nextItem.depth > d0;
            const hasNextSibling = hasLaterSiblingAt(idx, d0);
            const ancestors: AncestorGuide[] = [];
            for (let ancLevel = 1; ancLevel < d0; ancLevel++) {
              if (hasLaterSiblingAt(idx, ancLevel)) {
                ancestors.push({ g: 1 + Math.min(4, ancLevel), path: false });
              }
            }
            const rails = buildRowRails({
              d: rowD,
              hasNextSibling,
              isSelfOnPath: false,
              isAboveActiveSibling: false,
              hasExpandedChildren: hasDirectChild,
              childrenContainActive: false,
              ancestors,
            });
            return (
              <div
                key={item.ws.id}
                className="proj-wt-node"
                data-d={rowD}
                data-wt-depth={clampedWtDepth > 0 ? clampedWtDepth : undefined}
                style={{ "--d": rowD } as CSSProperties}
              >
                <TreeRails rails={rails} />
                {renderWorkspaceRow(item, true)}
              </div>
            );
          };
          return (
            <div key={root.ws.id} className="proj-ws-family">
              {renderFamilyNode(root, 0)}
              <div className="proj-ws-family-kids">{children.map((child, ci) => renderFamilyNode(child, ci + 1))}</div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="doc proj-detail">
      <div className="proj-hero-card">
        <div className="proj-hero-head">
          <button
            type="button"
            className="proj-hero-av-btn"
            disabled={!!avatarReason}
            data-tip={avatarReason || t("avatar.customize")}
            aria-label={t("avatar.customize")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openProjectIdentityDialog(api, project);
            }}
          >
            <ProjectAvatar project={project} workspaces={workspaces} size="xl" />
            <span className="proj-hero-av-edit" aria-hidden="true">
              <Icon name="palette" cls="xs" />
            </span>
          </button>

          <div className="proj-hero-copy">
            <div className="proj-hero-eyebrow">
              <span>{t("project.eyebrow")}</span>
              {detectedGitHub ? (
                <span className="proj-gh-pill mono">
                  <Icon name="globe" cls="xs" />
                  <span>{`${detectedGitHub.owner}/${detectedGitHub.repo}`}</span>
                </span>
              ) : null}
              {isMultiHostComposite ? (
                <span className="proj-wt-pill">
                  <Icon name="server" cls="xs" />
                  <span>
                    {t("project.summaryMultiHost", {
                      hosts: memberSections.length,
                      repos: allMemberWorkspaces.length,
                      worktrees: worktreeCount,
                    })}
                  </span>
                </span>
              ) : worktreeCount > 0 ? (
                <span className="proj-wt-pill">
                  <Icon name="branch" cls="xs" />
                  <span>{t("project.worktreeCount", { n: worktreeCount })}</span>
                </span>
              ) : null}
            </div>
            <h1>{personalName ?? project.name}</h1>
          </div>
        </div>

        <p className="proj-hero-lead">
          {project.personal
            ? t("project.leadPersonal")
            : allMemberWorkspaces.length
              ? t("project.lead")
              : t("project.leadEmpty")}
        </p>

        <div className="proj-hero-acts">
          <button
            type="button"
            className="btn sm"
            disabled={!!avatarReason}
            title={avatarReason || undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openProjectIdentityDialog(api, project);
            }}
          >
            <Icon name="palette" cls="sm" />
            <span>{t("avatar.customizeShort")}</span>
          </button>
          <button
            type="button"
            className="btn sm ghost"
            disabled={!!renameReason}
            aria-describedby={renameReason ? renameReasonId : undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              renameProject();
            }}
          >
            <Icon name="edit" cls="sm" />
            <span>{t(project.personal ? "project.renameTitle" : "project.rename")}</span>
          </button>
          {editAlias ? (
            <button type="button" className="btn sm ghost" onClick={editAlias}>
              <Icon name="server" cls="sm" />
              <span>{t("host.detail.editAlias")}</span>
            </button>
          ) : null}
          {canLinkHosts ? (
            <button
              type="button"
              className="btn sm ghost"
              disabled={!!renameReason}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                openLinkProjectDialog(api, project);
              }}
            >
              <Icon name="link" cls="sm" />
              <span>{t("project.linkHosts")}</span>
            </button>
          ) : null}
          {!project.personal ? (
            <button
              type="button"
              className="btn sm ghost danger"
              disabled={!!deleteReason}
              title={deleteReason || undefined}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                void confirmAndDeleteProject(api, project, { memberProjects });
              }}
            >
              <Icon name="trash" cls="sm" />
              <span>{t("project.delete")}</span>
            </button>
          ) : null}
          {!project.personal ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={!!registerReason}
              title={registerReason || undefined}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                const activeSection =
                  hostFilter !== "all" ? memberSections.find((s) => s.hostKey === hostFilter) : undefined;
                api.actions.addWorkspace(activeSection?.project.id ?? project.id);
              }}
            >
              <Icon name="plus" cls="sm" />
              <span>{t("project.addWorkspace")}</span>
            </button>
          ) : null}
        </div>
        {renameReason && (
          <p className="proj-hero-lead" id={renameReasonId}>
            {renameReason}
          </p>
        )}
      </div>

      {isMultiHostComposite ? (
        <div className="proj-host-filter-bar">
          <button
            type="button"
            className={`pill-filter${hostFilter === "all" ? " is-active" : ""}`}
            aria-pressed={hostFilter === "all"}
            onClick={() => setHostFilter("all")}
          >
            <span>{t("project.allHosts")}</span>
            <span className="num dim">{allMemberWorkspaces.length}</span>
          </button>
          {memberSections.map((sec) => {
            const live = !sec.source || sec.source.connection === "live";
            return (
              <button
                key={sec.hostKey}
                type="button"
                className={`pill-filter${hostFilter === sec.hostKey ? " is-active" : ""}`}
                aria-pressed={hostFilter === sec.hostKey}
                onClick={() => setHostFilter(sec.hostKey)}
              >
                <span className="host-chip-dot" data-conn={live ? "live" : "offline"} aria-hidden="true" />
                <span>{sec.hostLabel}</span>
                <span className="num dim">{sec.forest.length}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {!isMultiHostComposite && !project.personal ? (
        <ProjectWorktreeDiscoveryCard project={project} offline={Boolean(source && source.connection !== "live")} />
      ) : null}

      <h2>
        {t("project.workspaces")} <span className="n">{visibleWorkspaces.length}</span>
      </h2>
      {visibleWorkspaces.length ? (
        isMultiHostComposite ? (
          <div className="proj-host-sections">
            {visibleSections.map((sec) => {
              const offline = Boolean(sec.source && sec.source.connection !== "live");
              return (
                <section key={sec.hostKey} className="proj-host-section" data-offline={offline ? "true" : undefined}>
                  <div className="proj-host-section-h">
                    <HostChip
                      source={sec.source}
                      displayName={sec.hostLabel}
                      showLocal
                      retrying={retryingHost === sec.hostKey}
                      onRetry={offline && api.host.directory ? () => retryHost(sec.hostKey) : undefined}
                    />
                    {offline ? <span className="dim">{t("project.offlineCached")}</span> : null}
                    <span className="sp" />
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={offline}
                      onClick={() => api.actions.addWorkspace(sec.project.id)}
                    >
                      <Icon name="plus" cls="xs" />
                      <span>{t("project.addWorkspace")}</span>
                    </button>
                  </div>
                  <ProjectWorktreeDiscoveryCard project={sec.project} offline={offline} />
                  {renderForestList(sec.forest)}
                </section>
              );
            })}
          </div>
        ) : (
          renderForestList(visibleWorkspaces)
        )
      ) : (
        <EmptyState
          surface="doc"
          scene="files"
          title={t("project.noWorkspaces")}
          body={t("project.noWorkspacesBody")}
          actions={
            <button type="button" className="btn primary" onClick={() => api.actions.addWorkspace(project.id)}>
              <Icon name="plus" cls="sm" />
              {t("project.addWorkspace")}
            </button>
          }
        />
      )}

      {!project.personal ? <div className="note">{t("project.archiveNote")}</div> : null}
    </div>
  );
}
