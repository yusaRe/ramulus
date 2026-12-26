// New-Agent draft Project & Workspace target switchers:
// Unified concentric Location Capsule trigger + Tier-4 frosted-glass Project & Workspace pickers
// (auto-upgraded to GPU-composited BottomSheets on mobile) with ProjectAvatar & WorkspaceAvatar icons,
// worktree-family grouping, compact paths, branch & remote Host badges, instant search, and keyboard nav.
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./new-agent-orchestration.css";
import type { HostSourceSummary } from "@ramulus/client";
import type { Agent, Host, Project, Workspace } from "@ramulus/core";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { NativeHistoryImport } from "../destinations/history/native-import.ts";
import { openLocalSessionImportDialog } from "../destinations/history/QuickHistoryImport.tsx";
import { WorkspaceHistoryDialog } from "../destinations/history/WorkspaceHistoryDialog.tsx";
import { formatUserError } from "../errors.ts";
import { buildHostLabels, type HostLabels, sourceDisplayName } from "../host/display-names.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import {
  buildWorktreeForest,
  formatWorkspacePath,
  indexAgents,
  isRemote,
  sortProjects,
  workspaceSignals,
} from "../model/tree.ts";
import { ShellContext, useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import { defaultWorktreeBaseRef, useWorkspaceGitBranches } from "./model/worktree-telemetry.ts";
import { useListScrollFade } from "./use-list-scroll-fade.ts";

const WS_SEARCH_THRESHOLD = 5;
const PROJECT_FILTER_WS_THRESHOLD = 6;
const PROJECT_SEARCH_THRESHOLD = 5;

export interface OrderedWorkspaceItem {
  workspace: Workspace;
  isWorktreeChild: boolean;
  depth?: number;
  parentBranch?: string | null;
}

export interface WorkspaceTargetSection {
  project: Project;
  items: OrderedWorkspaceItem[];
}

export interface ProjectSummaryItem {
  displayName: string;
  project: Project;
  workspaces: OrderedWorkspaceItem[];
  availableWorkspace: Workspace | null;
  activeCount: number;
  unavailableCount: number;
  remoteHostNames: string[];
  previewLine: string;
}

export interface DraftTargetBarProps {
  hostLabels?: HostLabels;
  project: Project | undefined;
  workspace: Workspace;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  agents: readonly Agent[];
  host: Host | null;
  hostSources?: readonly HostSourceSummary[] | undefined;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  disabled?: boolean;
  onSelectWorkspace: (workspaceId: string) => void;
  onAddWorkspace?: ((projectId?: string | null) => void) | undefined;
  onCreateProject?: (() => void) | undefined;
  worktreeEnabled?: boolean | undefined;
  worktreeActive?: boolean | undefined;
  onToggleWorktree?: (() => void) | undefined;
  worktreePanel?: ReactNode;
  showHistory?: boolean | undefined;
}

/**
 * Orders a project's non-archived workspaces cleanly:
 * system spaces (`home`, `companion`) first, then primary repositories paired immediately with their child
 * Git worktrees (marked `isWorktreeChild`), then any remaining standalone workspaces.
 */
export function orderProjectWorkspaces(projectWorkspaces: readonly Workspace[]): OrderedWorkspaceItem[] {
  const active = projectWorkspaces.filter((w) => !w.archived);
  if (active.length === 0) return [];

  const systemRank = (w: Workspace) => (w.role === "home" ? 0 : w.role === "companion" ? 1 : 2);
  const sorted = [...active].sort((a, b) => {
    const sr = systemRank(a) - systemRank(b);
    if (sr !== 0) return sr;
    const pr = Number(Boolean(b.primary)) - Number(Boolean(a.primary));
    if (pr !== 0) return pr;
    const wt = Number(Boolean(a.worktree)) - Number(Boolean(b.worktree));
    if (wt !== 0) return wt;
    return a.createdAt - b.createdAt || a.name.localeCompare(b.name);
  });

  return buildWorktreeForest(sorted).map((node) => ({
    workspace: node.ws,
    isWorktreeChild: node.isFamilyChild,
    depth: node.depth,
    parentBranch: node.parentBranch,
  }));
}

/** Picks the best workspace when switching to a Project (current if already inside, else primary available, else first available). */
export function pickDefaultWorkspaceForProject(
  ordered: readonly OrderedWorkspaceItem[],
  currentWorkspaceId: string,
): Workspace | null {
  const current = ordered.find((x) => x.workspace.id === currentWorkspaceId && !x.workspace.unavailable);
  if (current) return current.workspace;
  const primary = ordered.find((x) => x.workspace.primary && !x.workspace.unavailable);
  if (primary) return primary.workspace;
  const firstAvailable = ordered.find((x) => !x.workspace.unavailable);
  return firstAvailable?.workspace ?? null;
}

export function buildWorkspaceTargetSections(opts: {
  hostLabels?: HostLabels;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  host: Host | null;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  query: string;
  filterProjectId: string | null;
}): WorkspaceTargetSection[] {
  const needle = opts.query.trim().toLowerCase();
  const sortedProjects = sortProjects(opts.projects);
  const filterProj = opts.filterProjectId ? sortedProjects.find((p) => p.id === opts.filterProjectId) : undefined;
  const filterGroupKey = filterProj && !filterProj.personal ? filterProj.groupKey?.trim() || null : null;

  // Merge non-personal Projects sharing a canonical `groupKey` so cross-Host CompositeProjects appear once.
  const mergedBuckets: { project: Project; memberIds: string[] }[] = [];
  const byGroupKey = new Map<string, { project: Project; memberIds: string[] }>();
  for (const project of sortedProjects) {
    const gk = !project.personal ? project.groupKey?.trim() || null : null;
    if (opts.filterProjectId) {
      const matchesFilter = project.id === opts.filterProjectId || (Boolean(filterGroupKey) && gk === filterGroupKey);
      if (!matchesFilter) continue;
    }
    if (gk) {
      const existing = byGroupKey.get(gk);
      if (existing) {
        existing.memberIds.push(project.id);
        continue;
      }
      const bucket = { project, memberIds: [project.id] };
      byGroupKey.set(gk, bucket);
      mergedBuckets.push(bucket);
    } else {
      mergedBuckets.push({ project, memberIds: [project.id] });
    }
  }

  const sections: WorkspaceTargetSection[] = [];
  for (const { project, memberIds } of mergedBuckets) {
    const idSet = new Set(memberIds);
    const ordered = orderProjectWorkspaces(opts.workspaces.filter((w) => idSet.has(w.projectId)));
    if (ordered.length === 0) continue;

    const matched = needle
      ? ordered.filter(({ workspace: w }) => {
          const src = opts.sourceForWorkspace?.(w.id);
          const hostName =
            opts.hostLabels?.name(src) || sourceDisplayName(src) || (isRemote(w, opts.host) ? w.hostId : "");
          const haystack = [
            project.name,
            w.name,
            opts.hostLabels?.workspace(w),
            w.branch ?? "",
            w.path,
            formatWorkspacePath(w.path),
            hostName,
            src?.name,
            w.worktree ? "worktree" : "",
            w.role ?? "",
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(needle);
        })
      : ordered;

    if (matched.length > 0) {
      sections.push({ project, items: matched });
    }
  }
  return sections;
}

export function buildProjectSummaries(opts: {
  hostLabels?: HostLabels;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  host: Host | null;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  currentWorkspaceId: string;
  query: string;
}): ProjectSummaryItem[] {
  const needle = opts.query.trim().toLowerCase();
  const sortedProjects = sortProjects(opts.projects);
  const buckets: { project: Project; memberIds: string[] }[] = [];
  const byGroupKey = new Map<string, { project: Project; memberIds: string[] }>();
  for (const project of sortedProjects) {
    const gk = !project.personal ? project.groupKey?.trim() || null : null;
    if (gk) {
      const existing = byGroupKey.get(gk);
      if (existing) {
        existing.memberIds.push(project.id);
        continue;
      }
      const bucket = { project, memberIds: [project.id] };
      byGroupKey.set(gk, bucket);
      buckets.push(bucket);
    } else {
      buckets.push({ project, memberIds: [project.id] });
    }
  }
  const out: ProjectSummaryItem[] = [];

  for (const { project, memberIds } of buckets) {
    const idSet = new Set(memberIds);
    const ordered = orderProjectWorkspaces(opts.workspaces.filter((w) => idSet.has(w.projectId)));
    const remoteNames = new Set<string>();
    let personalName: string | undefined;
    let unavailableCount = 0;
    for (const { workspace: w } of ordered) {
      if (w.unavailable) unavailableCount++;
      const src = opts.sourceForWorkspace?.(w.id);
      const remote = src ? !src.local : isRemote(w, opts.host);
      const name = opts.hostLabels?.name(src) || sourceDisplayName(src);
      personalName ??= opts.hostLabels?.personal(project, src);
      if (remote || (memberIds.length > 1 && src)) remoteNames.add(name || w.hostId);
    }

    if (needle) {
      const haystack = [
        project.name,
        project.personal ? "personal" : "",
        personalName,
        ...ordered.flatMap(({ workspace: w }) => [
          w.name,
          opts.hostLabels?.workspace(w),
          w.branch ?? "",
          formatWorkspacePath(w.path),
        ]),
        ...remoteNames,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
    }

    const previewParts = ordered.slice(0, 3).map(({ workspace: w }) => {
      const name = opts.hostLabels?.workspace(w) ?? w.name;
      if (ordered.length === 1 && w.branch) return `${name} · ${w.branch}`;
      return name;
    });
    const extraCount = ordered.length - previewParts.length;
    const previewLine = extraCount > 0 ? `${previewParts.join(" · ")} +${extraCount}` : previewParts.join(" · ");

    out.push({
      project,
      displayName: personalName ?? project.name,
      workspaces: ordered,
      availableWorkspace: pickDefaultWorkspaceForProject(ordered, opts.currentWorkspaceId),
      activeCount: ordered.length,
      unavailableCount,
      remoteHostNames: personalName ? [] : [...remoteNames],
      previewLine,
    });
  }
  return out;
}

/* ── Workspace Picker Popover ────────────────────────────────────────────── */

interface WorkspacePickerPopoverProps {
  labels: HostLabels;
  currentWorkspace: Workspace;
  currentProject: Project | undefined;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  agents: readonly Agent[];
  host: Host | null;
  hostSources?: readonly HostSourceSummary[] | undefined;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  onSelectWorkspace: (workspaceId: string) => void;
  onAddWorkspace?: ((projectId?: string | null) => void) | undefined;
  close: () => void;
}

function WorkspacePickerPopover({
  labels,
  currentWorkspace,
  currentProject,
  projects,
  workspaces,
  agents,
  host,
  hostSources,
  sourceForWorkspace,
  onSelectWorkspace,
  onAddWorkspace,
  close,
}: WorkspacePickerPopoverProps) {
  const t = useT();
  const api = useContext(ShellContext);
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";

  const [q, setQ] = useState("");
  const [filterProjectId, setFilterProjectId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archived), [workspaces]);
  const nonEmptyProjects = useMemo(() => {
    const projectIdsWithWs = new Set(activeWorkspaces.map((w) => w.projectId));
    return sortProjects(projects).filter((p) => projectIdsWithWs.has(p.id));
  }, [projects, activeWorkspaces]);

  const personalNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const p of nonEmptyProjects) {
      if (!p.personal) continue;
      const ws = activeWorkspaces.find((w) => w.projectId === p.id);
      const name = ws && labels.personal(p, sourceForWorkspace?.(ws.id));
      if (name) names.set(p.id, name);
    }
    return names;
  }, [labels, nonEmptyProjects, activeWorkspaces, sourceForWorkspace]);

  const isMultiHost = useMemo(() => {
    if ((hostSources?.length ?? 0) > 1) return true;
    return activeWorkspaces.some((w) => {
      const src = sourceForWorkspace?.(w.id);
      return src ? !src.local : isRemote(w, host);
    });
  }, [hostSources, activeWorkspaces, sourceForWorkspace, host]);

  const agentIdx = useMemo(() => indexAgents(agents), [agents]);

  const showSearch = activeWorkspaces.length >= WS_SEARCH_THRESHOLD;
  const showProjectFilters = nonEmptyProjects.length >= 2 && activeWorkspaces.length >= PROJECT_FILTER_WS_THRESHOLD;

  const sections = useMemo(
    () =>
      buildWorkspaceTargetSections({
        hostLabels: labels,
        projects,
        workspaces,
        host,
        sourceForWorkspace,
        query: q,
        filterProjectId,
      }),
    [labels, projects, workspaces, host, sourceForWorkspace, q, filterProjectId],
  );

  const flatRows = useMemo(
    () => sections.flatMap((sec) => sec.items.map((item) => ({ ...item, project: sec.project }))),
    [sections],
  );

  const defaultFocusIdx = useMemo(() => {
    const checkedIdx = flatRows.findIndex((r) => r.workspace.id === currentWorkspace.id && !r.workspace.unavailable);
    if (checkedIdx >= 0) return checkedIdx;
    const firstEnabled = flatRows.findIndex((r) => !r.workspace.unavailable);
    return firstEnabled >= 0 ? firstEnabled : -1;
  }, [flatRows, currentWorkspace.id]);

  const [focusIdx, setFocusIdx] = usePickerCursor(defaultFocusIdx, -1);

  const { fade, onScroll } = useListScrollFade(listRef, `${flatRows.length}:${q}:${filterProjectId ?? ""}`);

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    if (showSearch) searchRef.current?.focus({ preventScroll: true });
    else rootRef.current?.focus({ preventScroll: true });
  }, [showSearch, isVirtualKb, isMobileTier]);

  const pick = (w: Workspace) => {
    if (w.unavailable) return;
    triggerHaptic(api?.platform, api?.ui, "selection");
    close();
    if (w.id !== currentWorkspace.id) onSelectWorkspace(w.id);
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!flatRows.length) return;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const n = flatRows.length;
        let next = focusIdx;
        for (let step = 0; step < n; step++) {
          const cand = ((((next < 0 ? (delta > 0 ? -1 : 0) : next) + delta * (step + 1)) % n) + n) % n;
          if (!flatRows[cand]?.workspace.unavailable) {
            next = cand;
            break;
          }
        }
        if (next >= 0 && next < n && !flatRows[next]?.workspace.unavailable) {
          e.preventDefault();
          setFocusIdx(next);
          listRef.current?.querySelectorAll<HTMLElement>(".tpk-row")[next]?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "Enter") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("tpk-row")) return;
        const row = flatRows[focusIdx];
        if (row && !row.workspace.unavailable) {
          e.preventDefault();
          pickRef.current(row.workspace);
        }
      } else if (e.key === "Escape") {
        if (q) {
          e.preventDefault();
          e.stopPropagation();
          setQ("");
        } else if (filterProjectId) {
          e.preventDefault();
          e.stopPropagation();
          setFilterProjectId(null);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [flatRows, focusIdx, setFocusIdx, q, filterProjectId]);

  let cursor = 0;

  return (
    <div ref={rootRef} className="tpk-view" tabIndex={-1}>
      <div className="tpk-head">
        <h3>{t("draft.target.wsTitle")}</h3>
        <span className="tpk-summary num">{t("draft.target.wsCount", { count: activeWorkspaces.length })}</span>
      </div>

      {showSearch ? (
        <div className="input-wrap tpk-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("draft.target.wsSearch")}
            aria-label={t("draft.target.wsSearch")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="tpk-clear"
              aria-label={t("model.clearSearch")}
              onClick={() => {
                setQ("");
                if (!isVirtualKb) searchRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}

      {showProjectFilters ? (
        <fieldset className="tpk-filters" aria-label={t("draft.target.projectTitle")}>
          <button
            type="button"
            className={`tpk-filter-pill${filterProjectId === null ? " is-active" : ""}`}
            aria-pressed={filterProjectId === null}
            onClick={() => setFilterProjectId(null)}
          >
            <span>{t("draft.target.allProjects")}</span>
          </button>
          {nonEmptyProjects.map((p) => {
            const active = filterProjectId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                className={`tpk-filter-pill${active ? " is-active" : ""}`}
                aria-pressed={active}
                onClick={() => setFilterProjectId(active ? null : p.id)}
              >
                <ProjectAvatar project={p} workspaces={workspaces} size="xs" />
                <span className="ell">{personalNames.get(p.id) ?? p.name}</span>
              </button>
            );
          })}
        </fieldset>
      ) : null}

      <div
        ref={listRef}
        className="tpk-list"
        data-fade-top={fade.top ? "true" : "false"}
        data-fade-bottom={fade.bottom ? "true" : "false"}
        onScroll={onScroll}
      >
        {sections.length === 0 ? (
          <div className="tpk-empty">
            <Icon name="search" cls="sm" />
            <span>{t("draft.target.wsEmpty")}</span>
          </div>
        ) : (
          sections.map((section) => (
            <div key={section.project.id} className="tpk-section" data-project-id={section.project.id}>
              <div className="tpk-group">
                <span className="tpk-group-id">
                  <ProjectAvatar project={section.project} workspaces={workspaces} size="xs" />
                  <span className="tpk-group-name ell">
                    {personalNames.get(section.project.id) ?? section.project.name}
                  </span>
                </span>
                <span className="tpk-group-count num">{section.items.length}</span>
              </div>

              {section.items.map(({ workspace: w, isWorktreeChild }) => {
                const idx = cursor++;
                const checked = w.id === currentWorkspace.id;
                const unavailable = Boolean(w.unavailable);
                const highlighted = idx === focusIdx && !unavailable;
                const src = sourceForWorkspace?.(w.id);
                const remote = src ? !src.local : isRemote(w, host);
                const hostName = labels.name(src) || (remote ? w.hostId : null);
                const hostOffline = Boolean(src && src.connection !== "live");
                const showHost = Boolean(
                  hostName && (isMultiHost || remote) && (hostOffline || !personalNames.has(section.project.id)),
                );
                const compactPath = formatWorkspacePath(w.path) || w.path;
                const unavText = w.unavailable ? formatUserError(w.unavailable, t) : "";
                const sig = workspaceSignals(agentIdx, w.id);

                return (
                  <button
                    key={w.id}
                    type="button"
                    className={`mi opt tpk-row${isWorktreeChild ? " is-wt-child" : ""}${unavailable ? " is-unav" : ""}`}
                    role="menuitemradio"
                    aria-checked={checked}
                    aria-disabled={unavailable || undefined}
                    data-active={highlighted ? "true" : undefined}
                    data-ws-id={w.id}
                    title={unavailable ? unavText : w.path}
                    onPointerMove={(e) => {
                      if (e.pointerType === "mouse" && !unavailable && focusIdx !== idx) setFocusIdx(idx);
                    }}
                    onClick={() => pick(w)}
                  >
                    <span className={`tpk-tile${checked ? " is-checked" : ""}${unavailable ? " is-unav" : ""}`}>
                      <WorkspaceAvatar workspace={w} size="lg" worktreeBadge />
                    </span>

                    <span className="ot tpk-main">
                      <span className="tpk-row-top">
                        <b>{labels.workspace(w)}</b>
                        {w.branch ? (
                          <span className="tpk-pill is-branch mono" title={w.branch}>
                            <Icon name="branch" cls="xs" />
                            <span>{w.branch}</span>
                          </span>
                        ) : w.worktree ? (
                          <span className="tpk-pill">{t("ws.worktree")}</span>
                        ) : null}
                        {w.role === "companion" ? (
                          <span className="tpk-pill is-accent">{t("ws.companionSpace")}</span>
                        ) : null}
                        {showHost && hostName ? (
                          <span className={`tpk-pill is-host${hostOffline ? " is-warn" : ""}`}>
                            <Icon name={remote ? "server" : "home"} cls="xs" />
                            <span>{hostName}</span>
                          </span>
                        ) : null}
                        {unavailable ? (
                          <span className="tpk-pill is-err">{t("draft.target.unavailableTag")}</span>
                        ) : null}
                      </span>

                      <small className={`tpk-row-sub${unavailable ? " is-err" : ""}`}>
                        {unavailable ? unavText : compactPath}
                      </small>
                    </span>

                    <span className="tpk-trail">
                      {checked ? (
                        <Icon name="check" cls="sm ck" />
                      ) : unavailable ? (
                        <Icon name="info" cls="xs tpk-unav-ic" />
                      ) : sig.attention > 0 || sig.running > 0 ? (
                        <span className="tpk-sigs" aria-hidden="true">
                          {sig.running > 0 ? <span className="tpk-sig is-run" /> : null}
                          {sig.attention > 0 ? <span className="tpk-sig is-att" /> : null}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>

      {onAddWorkspace || (currentWorkspace.git && api) ? (
        <div className="tpk-foot">
          {currentWorkspace.git && api ? (
            <button
              type="button"
              className="tpk-foot-btn"
              onClick={() => {
                close();
                void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, currentWorkspace));
              }}
            >
              <Icon name="branch" cls="xs" />
              <span className="grow ell">{t("draft.wt.pickerFooter")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
          {onAddWorkspace ? (
            <button
              type="button"
              className="tpk-foot-btn"
              onClick={() => {
                close();
                onAddWorkspace(filterProjectId ?? currentProject?.id ?? null);
              }}
            >
              <Icon name="plus" cls="xs" />
              <span className="grow ell">{t("draft.target.addWorkspace")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ── Project Picker Popover ──────────────────────────────────────────────── */

interface ProjectPickerPopoverProps {
  labels: HostLabels;
  currentProject: Project | undefined;
  currentWorkspace: Workspace;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  host: Host | null;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  onSelectWorkspace: (workspaceId: string) => void;
  onAddWorkspace?: ((projectId?: string | null) => void) | undefined;
  onCreateProject?: (() => void) | undefined;
  close: () => void;
}

function ProjectPickerPopover({
  labels,
  currentProject,
  currentWorkspace,
  projects,
  workspaces,
  host,
  sourceForWorkspace,
  onSelectWorkspace,
  onAddWorkspace,
  onCreateProject,
  close,
}: ProjectPickerPopoverProps) {
  const t = useT();
  const api = useContext(ShellContext);
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";

  const [q, setQ] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const showSearch = projects.length >= PROJECT_SEARCH_THRESHOLD;

  const summaries = useMemo(
    () =>
      buildProjectSummaries({
        hostLabels: labels,
        projects,
        workspaces,
        host,
        sourceForWorkspace,
        currentWorkspaceId: currentWorkspace.id,
        query: q,
      }),
    [labels, projects, workspaces, host, sourceForWorkspace, currentWorkspace.id, q],
  );

  const isRowDisabled = (row: ProjectSummaryItem) => {
    if (row.project.id === currentProject?.id) return false;
    if (row.availableWorkspace) return false;
    if (row.activeCount === 0 && onAddWorkspace) return false;
    return true;
  };

  const defaultFocusIdx = useMemo(() => {
    const activeIdx = summaries.findIndex((r) => r.project.id === currentProject?.id);
    if (activeIdx >= 0) return activeIdx;
    const firstEnabled = summaries.findIndex(
      (r) => Boolean(r.availableWorkspace) || (r.activeCount === 0 && Boolean(onAddWorkspace)),
    );
    return firstEnabled >= 0 ? firstEnabled : -1;
  }, [summaries, currentProject?.id, onAddWorkspace]);

  const [focusIdx, setFocusIdx] = usePickerCursor(defaultFocusIdx, -1);

  const { fade, onScroll } = useListScrollFade(listRef, `${summaries.length}:${q}`);

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    if (showSearch) searchRef.current?.focus({ preventScroll: true });
    else rootRef.current?.focus({ preventScroll: true });
  }, [showSearch, isVirtualKb, isMobileTier]);

  const activate = (row: ProjectSummaryItem) => {
    if (isRowDisabled(row)) return;
    triggerHaptic(api?.platform, api?.ui, "selection");
    close();
    if (row.project.id === currentProject?.id) return;
    if (row.availableWorkspace) {
      onSelectWorkspace(row.availableWorkspace.id);
      return;
    }
    if (row.activeCount === 0 && onAddWorkspace) {
      onAddWorkspace(row.project.id);
    }
  };
  const activateRef = useRef(activate);
  activateRef.current = activate;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!summaries.length) return;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const n = summaries.length;
        let next = focusIdx;
        for (let step = 0; step < n; step++) {
          const cand = ((((next < 0 ? (delta > 0 ? -1 : 0) : next) + delta * (step + 1)) % n) + n) % n;
          const item = summaries[cand];
          if (
            item &&
            (item.project.id === currentProject?.id ||
              item.availableWorkspace ||
              (item.activeCount === 0 && onAddWorkspace))
          ) {
            next = cand;
            break;
          }
        }
        if (next >= 0 && next < n) {
          e.preventDefault();
          setFocusIdx(next);
          listRef.current?.querySelectorAll<HTMLElement>(".tpk-row")[next]?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "Enter") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("tpk-row")) return;
        const item = summaries[focusIdx];
        if (item) {
          e.preventDefault();
          activateRef.current(item);
        }
      } else if (e.key === "Escape" && q) {
        e.preventDefault();
        e.stopPropagation();
        setQ("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [summaries, focusIdx, setFocusIdx, q, currentProject?.id, onAddWorkspace]);

  return (
    <div ref={rootRef} className="tpk-view" tabIndex={-1}>
      <div className="tpk-head">
        <h3>{t("draft.target.projectTitle")}</h3>
        <span className="tpk-summary num">{t("draft.target.projectCount", { count: projects.length })}</span>
      </div>

      {showSearch ? (
        <div className="input-wrap tpk-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("draft.target.projectSearch")}
            aria-label={t("draft.target.projectSearch")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="tpk-clear"
              aria-label={t("model.clearSearch")}
              onClick={() => {
                setQ("");
                if (!isVirtualKb) searchRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={listRef}
        className="tpk-list"
        data-fade-top={fade.top ? "true" : "false"}
        data-fade-bottom={fade.bottom ? "true" : "false"}
        onScroll={onScroll}
      >
        {summaries.length === 0 ? (
          <div className="tpk-empty">
            <Icon name="search" cls="sm" />
            <span>{t("draft.target.projectEmpty")}</span>
          </div>
        ) : (
          <div className="tpk-section">
            {summaries.map((row, idx) => {
              const checked = row.project.id === currentProject?.id;
              const disabled = isRowDisabled(row);
              const emptyActionable = row.activeCount === 0 && Boolean(onAddWorkspace);
              const allUnavailable = row.activeCount > 0 && !row.availableWorkspace;
              const highlighted = idx === focusIdx && !disabled;
              const subText =
                row.activeCount === 0
                  ? t("draft.target.noWorkspaces")
                  : allUnavailable
                    ? t("draft.target.allUnavailable")
                    : row.previewLine;

              return (
                <button
                  key={row.project.id}
                  type="button"
                  className={`mi opt tpk-row is-project${allUnavailable ? " is-unav" : ""}`}
                  role="menuitemradio"
                  aria-checked={checked}
                  aria-disabled={disabled || undefined}
                  data-active={highlighted ? "true" : undefined}
                  data-project-id={row.project.id}
                  title={subText}
                  onPointerMove={(e) => {
                    if (e.pointerType === "mouse" && !disabled && focusIdx !== idx) setFocusIdx(idx);
                  }}
                  onClick={() => activate(row)}
                >
                  <span className={`tpk-tile${checked ? " is-checked" : ""}${allUnavailable ? " is-unav" : ""}`}>
                    <ProjectAvatar project={row.project} workspaces={workspaces} size="lg" />
                  </span>

                  <span className="ot tpk-main">
                    <span className="tpk-row-top">
                      <b>{row.displayName}</b>
                      <span className="tpk-pill num">{t("draft.target.wsCount", { count: row.activeCount })}</span>
                      {row.remoteHostNames.length > 0 ? (
                        <span className="tpk-pill is-host">
                          <Icon name="server" cls="xs" />
                          <span>
                            {row.remoteHostNames.length === 1
                              ? row.remoteHostNames[0]
                              : `${row.remoteHostNames[0]} +${row.remoteHostNames.length - 1}`}
                          </span>
                        </span>
                      ) : null}
                      {allUnavailable ? (
                        <span className="tpk-pill is-err">{t("draft.target.unavailableTag")}</span>
                      ) : null}
                    </span>

                    <small className={`tpk-row-sub${allUnavailable ? " is-err" : ""}`}>{subText}</small>
                  </span>

                  <span className="tpk-trail">
                    {checked ? (
                      <Icon name="check" cls="sm ck" />
                    ) : emptyActionable ? (
                      <span className="tpk-action">{t("draft.target.addWsShort")}</span>
                    ) : allUnavailable ? (
                      <Icon name="info" cls="xs tpk-unav-ic" />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {onCreateProject ? (
        <div className="tpk-foot">
          <button
            type="button"
            className="tpk-foot-btn"
            onClick={() => {
              close();
              onCreateProject();
            }}
          >
            <Icon name="plus" cls="xs" />
            <span className="grow ell">{t("draft.target.newProject")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ── Cohesive Target Trigger Bar ─────────────────────────────────────────── */

export function DraftTargetBar({
  project,
  workspace: ws,
  projects,
  workspaces,
  agents,
  host,
  hostSources,
  hostLabels,
  sourceForWorkspace,
  disabled = false,
  onSelectWorkspace,
  onAddWorkspace,
  onCreateProject,
  worktreeEnabled = false,
  worktreeActive = false,
  onToggleWorktree,
  worktreePanel,
  showHistory = true,
}: DraftTargetBarProps) {
  const api = useShell();
  const t = useT();
  const historyImports = useRef(new Map<string, NativeHistoryImport>());

  const source = sourceForWorkspace?.(ws.id);
  const remote = source ? !source.local : isRemote(ws, host);
  const labels = hostLabels ?? buildHostLabels(hostSources, undefined, t);
  const hostName = labels.name(source) || (remote ? ws.hostId : null);
  const personalName = labels.personal(project, source);
  const projectName = personalName ?? project?.name;

  const openProjectPicker = (anchor: HTMLElement) => {
    if (disabled) return;
    api.overlays.popover(
      anchor,
      (close) => (
        <ProjectPickerPopover
          labels={labels}
          currentProject={project}
          currentWorkspace={ws}
          projects={projects}
          workspaces={workspaces}
          host={host}
          sourceForWorkspace={sourceForWorkspace}
          onSelectWorkspace={onSelectWorkspace}
          onAddWorkspace={onAddWorkspace}
          onCreateProject={onCreateProject}
          close={close}
        />
      ),
      {
        side: "bottom",
        align: "center",
        cls: "target-picker is-projects",
        role: "menu",
        focus: false,
        lockX: true,
      },
    );
  };

  const openWorkspacePicker = (anchor: HTMLElement) => {
    if (disabled) return;
    api.overlays.popover(
      anchor,
      (close) => (
        <WorkspacePickerPopover
          labels={labels}
          currentWorkspace={ws}
          currentProject={project}
          projects={projects}
          workspaces={workspaces}
          agents={agents}
          host={host}
          hostSources={hostSources}
          sourceForWorkspace={sourceForWorkspace}
          onSelectWorkspace={onSelectWorkspace}
          onAddWorkspace={onAddWorkspace}
          close={close}
        />
      ),
      {
        side: "bottom",
        align: "center",
        cls: "target-picker is-workspaces",
        role: "menu",
        focus: false,
        lockX: true,
      },
    );
  };

  return (
    <div className={`new-target-wrap${worktreeActive ? " is-wt-open" : ""}`}>
      <fieldset className="new-target-grp" aria-label={t("draft.where")}>
        <div className={`new-target-location${ws.unavailable ? " is-unav" : ""}`}>
          <button
            type="button"
            className="new-target-seg is-project"
            disabled={disabled}
            aria-haspopup="menu"
            data-tip={t("draft.changeProject")}
            aria-label={t("draft.projectAria", { name: projectName ?? "" })}
            onClick={(e) => openProjectPicker(e.currentTarget)}
          >
            {project ? (
              <ProjectAvatar project={project} workspaces={workspaces} size="sm" />
            ) : (
              <span className="nt-fallback-ic" aria-hidden="true">
                <Icon name="tree" cls="xs" />
              </span>
            )}
            <span className="nt-name ell">{projectName}</span>
            <Icon name="down" cls="xs nt-chev" />
          </button>

          <span className="nt-sep" aria-hidden="true">
            /
          </span>

          <button
            type="button"
            className="new-target-seg is-workspace"
            disabled={disabled}
            aria-haspopup="menu"
            data-tip={t("draft.changeWs")}
            aria-label={t("draft.wsAria", { name: labels.workspace(ws) })}
            onClick={(e) => openWorkspacePicker(e.currentTarget)}
          >
            <WorkspaceAvatar workspace={ws} size="sm" />
            <span className="nt-name is-primary ell">{labels.workspace(ws)}</span>
            {ws.branch ? (
              <span className="nt-pill nt-branch mono">
                <Icon name="branch" cls="xs" />
                <span>{ws.branch}</span>
              </span>
            ) : null}
            {remote && labels.multiple && !personalName && hostName ? (
              <span className="nt-pill nt-host">
                <Icon name="server" cls="xs" />
                <span>{hostName}</span>
              </span>
            ) : null}
            {ws.unavailable ? <span className="nt-unav-dot" aria-hidden="true" /> : null}
            <Icon name="down" cls="xs nt-chev" />
          </button>
        </div>

        {worktreeEnabled && onToggleWorktree ? (
          <button
            type="button"
            className={`new-target-wt${worktreeActive ? " is-active" : ""}`}
            disabled={disabled}
            aria-pressed={worktreeActive}
            data-tip={t(worktreeActive ? "draft.wt.toggleActiveTip" : "draft.wt.toggleTip")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              onToggleWorktree();
            }}
          >
            <Icon name="branch" cls="xs" />
            <span>{t("draft.wt.new")}</span>
            {worktreeActive ? <Icon name="x" cls="xs nt-wt-x" /> : null}
          </button>
        ) : null}

        {showHistory ? (
          <button
            type="button"
            className="new-target-history"
            aria-haspopup="dialog"
            disabled={disabled || !api.host?.client.history}
            onClick={() =>
              api.overlays.dialog(
                (close) => (
                  <WorkspaceHistoryDialog
                    workspace={ws}
                    close={close}
                    onOpenLocalImport={
                      api.host.client.listNativeSessions
                        ? () => {
                            close();
                            openLocalSessionImportDialog(api, {
                              workspace: ws,
                              pendingImports: historyImports.current,
                            });
                          }
                        : undefined
                    }
                  />
                ),
                { title: t("draft.history"), cls: "wiz wide whist-dialog" },
              )
            }
          >
            <Icon name="history" cls="xs" />
            <span>{t("draft.history")}</span>
          </button>
        ) : null}
      </fieldset>
      {worktreeActive && worktreePanel ? worktreePanel : null}
    </div>
  );
}

/* ── Composer Bottom Sub-Tray Worktree Popover & Workspace Actions ───────── */

export interface DraftWorktreeState {
  mode: "current" | "new";
  branch: string;
  baseRef: string | null;
  carry: "none" | "copy" | "move";
}

function WorktreeBaseOptions({
  workspace,
  selected,
  select,
}: {
  workspace: Workspace;
  selected: string;
  select: (ref: string) => void;
}) {
  const t = useT();
  const { data, loading, error, refresh } = useWorkspaceGitBranches(workspace);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const current = workspace.branch ?? "HEAD";
  const options = useMemo(() => {
    // Checked-out branches are valid starting points for a *new* branch.
    const refs = new Set([current]);
    if (data) {
      const { defaultBranch, local, remote } = data;
      if (defaultBranch && local.some((b) => b.name === defaultBranch)) refs.add(defaultBranch);
      for (const branch of local) refs.add(branch.name);
      for (const branch of remote) refs.add(branch.name);
    }
    const exact = query.trim();
    const needle = exact.toLowerCase();
    const matches = [...refs].filter((name) => name.toLowerCase().includes(needle));
    if (refs.has(exact)) return [exact, ...matches.filter((name) => name !== exact)];
    return matches;
  }, [current, data, query]);

  return (
    <>
      <div className="input-wrap tpk-search">
        <Icon name="search" cls="sm" />
        <input
          type="search"
          aria-label={t("wt.pr.baseBranch")}
          placeholder={t("wt.pr.baseBranch")}
          value={query}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setLimit(50);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && options[0]) {
              e.preventDefault();
              select(options[0]);
            }
          }}
        />
      </div>
      <div className="wt-base-options">
        {options.slice(0, limit).map((name) => (
          <button type="button" key={name} className="mi" aria-pressed={selected === name} onClick={() => select(name)}>
            <Icon name="branch" cls="sm" />
            <span className="mono grow">{name}</span>
            {selected === name ? <Icon name="check" cls="sm" /> : null}
          </button>
        ))}
        {options.length > limit ? (
          <button type="button" className="mi" onClick={() => setLimit(limit + 50)}>
            {t("files.showMore", { n: options.length - limit })}
          </button>
        ) : null}
        {error ? (
          <button type="button" className="mi" onClick={() => void refresh()} data-tip={error}>
            <Icon name="reset" cls="sm" />
            {t("common.retry")}
          </button>
        ) : loading || !options.length ? (
          <div className="mi" role="status">
            {loading ? <SurfacePending variant="inline" /> : t("composer.trigger.none")}
          </div>
        ) : null}
      </div>
    </>
  );
}

function DraftWorktreeBase({
  workspace,
  baseRef,
  defaultBaseRef,
  disabled,
  onChange,
}: {
  workspace: Workspace;
  baseRef: string | null;
  defaultBaseRef?: string | undefined;
  disabled: boolean;
  onChange: (ref: string | null) => void;
}) {
  const api = useShell();
  const t = useT();
  const current = workspace.branch ?? "HEAD";
  const selected = baseRef ?? defaultBaseRef ?? current;
  const label = t("draft.wt.fromHint", { ref: selected });
  return (
    <button
      type="button"
      className="draft-wt-from"
      aria-haspopup="dialog"
      disabled={disabled}
      data-tip={label}
      aria-label={label}
      onClick={(e) =>
        api.overlays.popover(
          e.currentTarget,
          (close) => (
            <WorktreeBaseOptions
              workspace={workspace}
              selected={selected}
              select={(name) => {
                onChange(name);
                close();
              }}
            />
          ),
          { role: "dialog", cls: "wt-base-pop", align: "end", side: "top", toggle: true },
        )
      }
    >
      <Icon name="branch" cls="sm" />
      <span className="ell">{selected}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
}

export function DraftWorktreeFields({
  workspace,
  state,
  defaultBaseRef,
  disabled,
  locked = false,
  onChange,
  close,
}: {
  workspace: Workspace;
  state: DraftWorktreeState;
  defaultBaseRef: string;
  disabled: boolean;
  locked?: boolean;
  onChange: (next: DraftWorktreeState) => void;
  close?: () => void;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  // The Inspector may never have opened, especially on a phone.
  const host = useHostStore();
  const id = workspace.id;
  const live = useHostTree((s) => (host.connectionForWorkspace?.(id) ?? s.connection) === "live");
  const dirtyCount = useHostTree((s) => s.changesByWorkspace[id]?.data?.files.length ?? 0);
  useEffect(() => {
    if (!live || locked) return;
    const release = host.watchWorkspaceChanges?.(id);
    host.loadWorkspaceChanges(id, { silent: true });
    return release;
  }, [host, id, live, locked]);

  const inputRef = useRef<HTMLInputElement>(null);
  const focusInput = !!close && env.input.keyboardMode !== "virtual";
  useEffect(() => {
    if (!focusInput) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focusInput]);

  return (
    <div className="draft-wt-fields">
      <div className="draft-wt-route">
        <DraftWorktreeBase
          workspace={workspace}
          baseRef={state.baseRef}
          defaultBaseRef={defaultBaseRef}
          disabled={disabled || locked}
          onChange={(baseRef) => onChange({ ...state, baseRef })}
        />
        <Icon name="arrowR" cls="sm" />
        <input
          ref={inputRef}
          type="text"
          className="draft-wt-branch"
          value={state.branch}
          aria-label={t("wt.wizard.branch")}
          placeholder={t("draft.wt.branchPlaceholder")}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled || locked}
          onChange={(e) => onChange({ ...state, branch: e.currentTarget.value })}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (close) close();
            else e.currentTarget.blur();
          }}
        />
        {!close ? (
          <button
            type="button"
            className="ibtn draft-wt-dismiss"
            aria-label={t("draft.wt.current")}
            disabled={disabled}
            onClick={() => onChange({ ...state, mode: "current" })}
          >
            <Icon name="x" cls="sm" />
          </button>
        ) : null}
      </div>
      {dirtyCount > 0 ? (
        <fieldset className="seg draft-wt-carry" aria-label={t("draft.wt.carryLabel")}>
          {(["none", "copy", "move"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={state.carry === m}
              disabled={disabled || locked}
              onClick={() => onChange({ ...state, carry: m })}
            >
              {t(m === "none" ? "draft.wt.carryClean" : m === "copy" ? "draft.wt.carryCopy" : "draft.wt.carryMove")}
            </button>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

function DraftWorktreePopover({
  workspace: ws,
  initial,
  disabled,
  onChange,
  close,
}: {
  workspace: Workspace;
  initial: DraftWorktreeState;
  disabled: boolean;
  onChange: (next: DraftWorktreeState) => void;
  close: () => void;
}) {
  const t = useT();
  const [st, setSt] = useState<DraftWorktreeState>(initial);
  // A portal outlives the render that opened it. Observe the same cached refs as Send.
  const branches = useWorkspaceGitBranches(ws, st.mode === "new");
  const commit = (patch: Partial<DraftWorktreeState>) => {
    const next = { ...st, ...patch };
    setSt(next);
    onChange(next);
  };

  return (
    <div className="wt-pop-body">
      <fieldset className="seg wt-pop-mode" aria-label={t("draft.wt.new")}>
        <button
          type="button"
          aria-pressed={st.mode === "current"}
          disabled={disabled}
          onClick={() => commit({ mode: "current" })}
        >
          {t("draft.wt.current")}
        </button>
        <button
          type="button"
          aria-pressed={st.mode === "new"}
          disabled={disabled}
          onClick={() => commit({ mode: "new" })}
        >
          {t("draft.wt.new")}
        </button>
      </fieldset>

      {st.mode === "new" ? (
        <DraftWorktreeFields
          workspace={ws}
          state={st}
          defaultBaseRef={defaultWorktreeBaseRef(branches.data, ws.branch)}
          disabled={disabled}
          onChange={commit}
          close={close}
        />
      ) : null}

      <div className="wt-pop-foot">
        <button type="button" className="orch-foot-done" onClick={close}>
          {t("draft.orch.done")}
        </button>
      </div>
    </div>
  );
}

export function DraftTrayActions({
  workspace: ws,
  disabled = false,
  worktreeEnabled = false,
  worktreeState,
  onChangeWorktree,
}: {
  workspace: Workspace;
  disabled?: boolean;
  worktreeEnabled?: boolean;
  worktreeState?: DraftWorktreeState | undefined;
  onChangeWorktree?: ((next: DraftWorktreeState) => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const historyImports = useRef(new Map<string, NativeHistoryImport>());
  const latestWtRef = useRef({ onChangeWorktree, disabled });
  latestWtRef.current = { onChangeWorktree, disabled };

  const wtActive = worktreeState?.mode === "new";
  const wtBranchTrim = worktreeState?.branch.trim() ?? "";

  const openWorktreePopover = (anchor: HTMLElement) => {
    if (disabled || !onChangeWorktree) return;
    triggerHaptic(api.platform, api.ui, "selection");
    const initial: DraftWorktreeState = {
      branch: "",
      baseRef: null,
      carry: "none",
      ...worktreeState,
      mode: "new",
    };
    if (!wtActive) onChangeWorktree(initial);
    api.overlays.popover(
      anchor,
      (close) => (
        <DraftWorktreePopover
          workspace={ws}
          initial={initial}
          disabled={latestWtRef.current.disabled}
          onChange={(next) => latestWtRef.current.onChangeWorktree?.(next)}
          close={close}
        />
      ),
      {
        side: "top",
        align: "end",
        cls: "orch-pop wt-draft-pop",
        role: "dialog",
        focus: false,
      },
    );
  };

  return (
    <div className="new-tray-right">
      {worktreeEnabled && onChangeWorktree ? (
        <button
          type="button"
          className={`new-target-wt${wtActive ? " is-active" : ""}`}
          disabled={disabled}
          aria-haspopup="dialog"
          aria-pressed={wtActive}
          aria-label={wtActive && wtBranchTrim ? `${t("draft.wt.new")}: ${wtBranchTrim}` : t("draft.wt.new")}
          data-tip={t(wtActive ? "draft.wt.toggleActiveTip" : "draft.wt.toggleTip")}
          onClick={(e) => openWorktreePopover(e.currentTarget)}
        >
          <Icon name="branch" cls="xs" />
          {wtActive && wtBranchTrim ? (
            <span className="tray-lbl-branch ell">{wtBranchTrim}</span>
          ) : (
            <>
              <span className="tray-lbl-full ell">{t("draft.wt.new")}</span>
              <span className="tray-lbl-short ell">{t("draft.wt.short")}</span>
              <span className="tray-lbl-tiny ell">{t("draft.wt.tiny")}</span>
            </>
          )}
        </button>
      ) : null}

      <button
        type="button"
        className="new-target-history"
        aria-haspopup="dialog"
        aria-label={t("draft.history")}
        data-tip={t("draft.history")}
        disabled={disabled || !api.host?.client.history}
        onClick={() =>
          api.overlays.dialog(
            (close) => (
              <WorkspaceHistoryDialog
                workspace={ws}
                close={close}
                onOpenLocalImport={
                  api.host.client.listNativeSessions
                    ? () => {
                        close();
                        openLocalSessionImportDialog(api, {
                          workspace: ws,
                          pendingImports: historyImports.current,
                        });
                      }
                    : undefined
                }
              />
            ),
            { title: t("draft.history"), cls: "wiz wide whist-dialog" },
          )
        }
      >
        <Icon name="history" cls="xs" />
        <span className="tray-lbl-full">{t("draft.history")}</span>
        <span className="tray-lbl-short">{t("draft.historyShort")}</span>
      </button>
    </div>
  );
}
