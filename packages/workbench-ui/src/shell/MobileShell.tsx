// Mobile-native shell (<720px or short phone landscape):
// - Master-Detail navigation stack (Hub ↔ Detail) while keeping <Stage> mounted across resizes
// - Unified 5-tab floating frosted bottom bar (Workbench · Companion · [+] Create · Computer · More)
// - Standalone Create primary page mode (target workspace header, quick-launch actions, thumb-zone composer)
// - Streamlined Mobile Workbench Hub (workspace scope sheet, calm quick-rail, segmented status filter, interactive sort)
// - Draggable two-detent Inspector Bottom Sheet (half ↔ full)
// - Clean 3-slot Detail header with Open-Tabs Bottom Sheet (no desktop split/group jargon)
import { type ConnectionStatus, type HostSourceSummary, newCommandId } from "@ramulus/client";
import {
  type Agent,
  classifyApprovalRisk,
  isBlockingQuestion,
  resolveProjectGitHub,
  titleFromText,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { formatRelativeShort, getLocaleMeta, type MessageKey } from "@ramulus/i18n/runtime";
import {
  Activity,
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { companionIdOfTabKey, openCompanionViewTab } from "../companion/keys.ts";
import { useCompanionSummary } from "../companion/use-companion.ts";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { ConnectionTag, openConnectionPopover } from "../host/ConnectionControls.tsx";
import { useHostLabels } from "../host/display-names.ts";
import { RemoteStartSurface } from "../host/RemoteStartSurface.tsx";
import {
  buildConnectionGuidance,
  connectionPath,
  isQuietReconnect,
  routeLabelKey,
  useConnectionOverview,
  useOnlineStatus,
} from "../host/use-connection-state.ts";
import { runCommand, useConversation, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, ExecMark, Icon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import {
  agentForList,
  agentStatusFilter,
  compareAgents,
  indexAgents,
  orderWorkspacesAsFamilies,
  sortProjects,
  visibleKids,
  workspacesOf,
} from "../model/tree.ts";
import {
  activeCloudUser,
  cloudUserInitials,
  unlockedCloudSyncLabel,
  useCloudAccountState,
} from "../model/use-cloud-account.ts";
import {
  GitHubMark,
  GoogleMark,
  openCloudSignInDialog,
  startCloudOAuthProvider,
} from "../settings/host/CloudSignInDialog.tsx";
import { AMBIENT_BACKDROP_META, MICA_BACKDROP_META } from "../state/ambient-backdrop.ts";
import { activeKey as activeGroupKey, panes, selectTab } from "../state/layout.ts";
import { answerScope, outboxStore, useOutboxAnswersForAgent } from "../state/outbox-store.ts";
import {
  AGENT_SORTS,
  type AgentSort,
  type CornerFit,
  composerOf,
  type DestId,
  type MobileTabId,
  mobileTabForDest,
  type StatusFilter,
  type TextScale,
  useUi,
} from "../state/ui-store.ts";
import { transitionThemePrefs } from "../theme-transition.ts";
import { BottomSheet, type SheetDetent } from "../ui/BottomSheet.tsx";
import { CoachHint } from "../ui/CoachHint.tsx";
import { Collapsible } from "../ui/Collapsible.tsx";
import { DisplayZoomControl } from "../ui/DisplayZoomControl.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { ErrorBoundary } from "../ui/errors.tsx";
import { LanguageBottomSheet } from "../ui/LanguagePicker.tsx";
import { deferredSurface, SurfacePending } from "../ui/lazy-chunk.tsx";
import { foldSubmenu, MenuBody, type MenuItem } from "../ui/overlays.tsx";
import { PullToRefresh } from "../ui/PullToRefresh.tsx";
import { type SwipeAction, SwipeableRow } from "../ui/SwipeableRow.tsx";
import { TranslucencySlider } from "../ui/TranslucencySlider.tsx";
import { useLongPress } from "../ui/use-long-press.ts";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import {
  agentMenuItems,
  archiveBlockReason,
  browserSessionMenuItems,
  computerSessionMenuItems,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  projectMenuItems,
  terminalMenuItems,
  toggleArchive,
  workspaceMenuItems,
} from "../workbench/actions.tsx";
import { answerRequest } from "../workbench/answer.ts";
import { MobileHostLabel } from "../workbench/HostChip.tsx";
import { openWorkspaceIdentityDialog } from "../workbench/IdentityPickerDialog.tsx";
import { agentKey, keyArg, keyType, termKey } from "../workbench/keys.ts";
import { useAgentLabel } from "../workbench/labels.ts";
import { NewAgentDraft } from "../workbench/lazy-surfaces.ts";
import { sidebarAgentWorktrees, summarizeOwnedSessions } from "../workbench/model/agent-ownership.ts";
import { localizePermissionOption, pendingApprovalText } from "../workbench/model/approval-guidance.ts";
import { sameCrumbName } from "../workbench/model/crumb.ts";
import {
  collectAllRuntimeSessions,
  collectWorkspaceRuntimeSessions,
  type RuntimeSessionView,
} from "../workbench/model/runtime-sessions.ts";
import { useWorktreeDiscovery } from "../workbench/model/worktree-telemetry.ts";
import { useAuthorizedSubmission } from "../workbench/use-draft-submission.ts";
import { useSettledRecentTimestamps } from "../workbench/use-settled-recent.ts";
import type { ShellApi } from "./api.ts";
import { useCssZoom, useShell, useStageSplitCapability } from "./context.ts";
import { triggerHaptic, useDeviceEnvironment } from "./environment.ts";
import { keyboardVisible, useKeyboardValue } from "./keyboard.ts";
import { SubagentList } from "./SubagentList.tsx";
import { parseTabKeyMention, useTouchDragLongPress } from "./touch-drag.ts";
import type { DestDef, TabsDef } from "./types.ts";
import { useUpdateAttention } from "./UpdateNotice.tsx";
import { useFullscreenAction } from "./window-actions.ts";

const MORE_DESTS: { id: DestId; desc: MessageKey }[] = [
  { id: "spec", desc: "mobile.destDesc.spec" },
  { id: "library", desc: "mobile.destDesc.library" },
];

const MOBILE_TEXT_SCALES: readonly { id: TextScale; label: MessageKey }[] = [
  { id: "compact", label: "set.textScale.compact" },
  { id: "standard", label: "set.textScale.standard" },
  { id: "large", label: "set.textScale.large" },
];

const MOBILE_CORNER_FITS: readonly { id: CornerFit; label: MessageKey }[] = [
  { id: "auto", label: "set.cornerFit.auto" },
  { id: "standard", label: "set.cornerFit.standard" },
  { id: "large", label: "set.cornerFit.large" },
  { id: "off", label: "set.cornerFit.off" },
];

interface FleetSummary {
  total: number;
  online: number;
  degraded: number;
  paused: number;
  unauthorized: number;
}

function resolveFleetSummary(
  conn: ReturnType<typeof useConnectionOverview> & { fleetSummary?: FleetSummary },
  sources: readonly HostSourceSummary[] | undefined,
): FleetSummary {
  if (conn.fleetSummary) return conn.fleetSummary;
  const list = sources ?? conn.hostSources ?? [];
  let online = 0;
  let degraded = 0;
  let paused = 0;
  let unauthorized = 0;
  for (const s of list) {
    if (!s.enabled) paused += 1;
    else if (s.connection === "live") online += 1;
    else if (s.connection === "unauthorized") unauthorized += 1;
    else degraded += 1;
  }
  return { total: list.length, online, degraded, paused, unauthorized };
}

import { resolveDefaultCreateWorkspace } from "../workbench/model/inspector-workspace.ts";
import { MOBILE_CREATE_TARGET, mobileHubCoversStage, mobileTopBarFloats, PLAN_DESTS } from "./mobile-shell-meta.ts";
import { ThemeSwatches } from "./ThemeSwatches.tsx";

export { MOBILE_CREATE_TARGET, mobileHubCoversStage, mobileTopBarFloats, PLAN_DESTS };

function rtabOf(dest: DestDef, stored: string | undefined): string {
  const tabs = dest.right?.tabs ?? [];
  return tabs.find((x) => x.id === stored)?.id ?? tabs[0]?.id ?? "";
}

// A retry must sit beside the Workspace or Agent button, never inside its tap target.
function MobileHostRetry({ source, name }: { source: HostSourceSummary; name: string }) {
  const api = useShell();
  const t = useT();
  if (!api.host.directory || isQuietReconnect(source)) return null;
  return (
    <button
      type="button"
      className="ibtn mob-host-retry"
      aria-label={`${name} · ${t("common.retry")}`}
      onClick={() => {
        triggerHaptic(api.platform, api.ui, "selection");
        void api.host.directory?.recheck(source.key, { reason: "manual" }).catch(() => {});
      }}
    >
      <Icon name="reload" cls="sm" />
    </button>
  );
}

function selectMobileCreateWorkspace(api: ShellApi, nextWsId: string): void {
  api.ui.getState().set((s) => {
    const cur = composerOf(s, MOBILE_CREATE_TARGET);
    return {
      ws: nextWsId,
      comp: {
        ...s.comp,
        [MOBILE_CREATE_TARGET]: cur.executorTouched
          ? { ...cur, workspaceId: nextWsId }
          : {
              ...cur,
              workspaceId: nextWsId,
              executor: null,
              model: null,
              effort: null,
              fast: false,
            },
      },
    };
  });
}

function MobileScopeSheet({ close, mode = "scope" }: { close: () => void; mode?: "scope" | "target" }) {
  const api = useShell();
  const t = useT();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useStableAgents();
  const labels = useHostLabels();
  const hostSources = useHostTree((s) => s.hostSources);
  const connection = useHostTree((s) => s.connection);
  const mobileScopeAll = useUi((s) => s.mobileScopeAll);
  const mobileView = useUi((s) => s.mobileView);
  const wsId = useUi((s) => s.ws);
  const createWsId = useUi((s) => s.comp[MOBILE_CREATE_TARGET]?.workspaceId ?? null);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);
  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [removingWorktreeIds, setRemovingWorktreeIds] = useState<Set<string>>(() => new Set());
  const worktreeDiscovery = useWorktreeDiscovery(true);
  const initialViewRef = useRef(mobileView);
  const isTargetMode = mode === "target";

  // Auto-dismiss scope sheet if a nested workspace action navigates into Detail (e.g. New Agent / Terminal).
  useEffect(() => {
    if (initialViewRef.current === "hub" && mobileView === "detail") {
      close();
    }
  }, [mobileView, close]);

  const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archived && w.role !== "companion"), [workspaces]);
  const activeWs = isTargetMode
    ? resolveDefaultCreateWorkspace(workspaces, projects, createWsId ?? wsId)
    : (workspaces.find((w) => w.id === wsId) ?? activeWorkspaces[0] ?? workspaces.find((w) => !w.archived));
  const orderedProjects = useMemo(
    () => sortProjects(projects, sidebarOrder.projects),
    [projects, sidebarOrder.projects],
  );
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const hasDegradedHost = Boolean(hostSources?.some((s) => !s.enabled || s.connection !== "live"));
  const hasMultipleHosts = (hostSources?.length ?? 0) >= 2;
  const showHostStrip = Boolean(hostSources && (hasMultipleHosts || hasDegradedHost));
  const effectiveHostFilter =
    hostFilter !== "__all__" && hostSources?.some((s) => s.key === hostFilter) ? hostFilter : "__all__";

  const visibleWorkspaces = useMemo(() => {
    if (effectiveHostFilter === "__all__") return activeWorkspaces;
    return activeWorkspaces.filter((w) => api.host.directory?.sourceForWorkspace(w.id)?.key === effectiveHostFilter);
  }, [activeWorkspaces, effectiveHostFilter, api.host.directory]);

  const agentCountByWs = useMemo(() => {
    const map = new Map<string, { total: number; att: number }>();
    const displayWorktrees = sidebarAgentWorktrees(agents, workspaces);
    for (const a of agents) {
      if (a.archived) continue;
      const displayId = displayWorktrees.get(a.id) ?? a.workspaceId;
      const cur = map.get(displayId) ?? { total: 0, att: 0 };
      cur.total += 1;
      if (a.attention !== null) cur.att += 1;
      map.set(displayId, cur);
    }
    return map;
  }, [agents, workspaces]);

  const totalAgents = useMemo(() => {
    const allowed = new Set(activeWorkspaces.map((w) => w.id));
    let n = 0;
    for (const a of agents) {
      if (!a.archived && allowed.has(a.workspaceId)) n += 1;
    }
    return n;
  }, [agents, activeWorkspaces]);

  return (
    <div className="mob-scope-sheet-body">
      <div className="mob-scope-head">
        <b>{t(isTargetMode ? "mobile.create.selectWorkspace" : "mob.scopeTitle")}</b>
        <span className="mob-scope-count num">{visibleWorkspaces.length}</span>
      </div>

      {showHostStrip && hostSources ? (
        <div className="mob-host-strip" role="tablist" aria-label={t("mob.hostConnection")}>
          <button
            type="button"
            role="tab"
            className="mob-host-pill"
            aria-selected={effectiveHostFilter === "__all__"}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setHostFilter("__all__");
            }}
          >
            <span>{t("mob.allHosts")}</span>
            <span className="num">{hostSources.length}</span>
          </button>
          {hostSources.map((src) => {
            const status = !src.enabled ? "offline" : src.connection;
            return (
              <button
                key={src.key}
                type="button"
                role="tab"
                className="mob-host-pill"
                aria-selected={effectiveHostFilter === src.key}
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setHostFilter(src.key);
                }}
              >
                <span className="mob-host-pill-dot" data-conn={status} aria-hidden="true" />
                <span className="ell">{labels.name(src)}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {!isTargetMode ? (
        <button
          type="button"
          className={`mob-scope-all${mobileScopeAll ? " is-active" : ""}`}
          aria-pressed={mobileScopeAll}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            api.ui.getState().set(() => ({ mobileScopeAll: true }));
            close();
          }}
        >
          <span className="mob-scope-all-ic" aria-hidden="true">
            <Icon name="panels" cls="sm" />
          </span>
          <span className="mob-scope-all-copy">
            <b>{t("mobile.allWorkspaces")}</b>
            <small>{t("mob.allAgentsCount", { n: totalAgents })}</small>
          </span>
          {mobileScopeAll ? <Icon name="check" cls="sm ck" /> : null}
        </button>
      ) : null}

      <div className="mob-scope-groups">
        {(() => {
          // Group linked cross-Host Projects sharing `groupKey` into unified CompositeProject sections.
          const buckets: { lead: (typeof orderedProjects)[number]; members: typeof orderedProjects }[] = [];
          const byGk = new Map<string, { lead: (typeof orderedProjects)[number]; members: typeof orderedProjects }>();
          for (const p of orderedProjects) {
            const gk = !p.personal ? p.groupKey?.trim() || null : null;
            if (gk && effectiveHostFilter === "__all__") {
              const existing = byGk.get(gk);
              if (existing) {
                existing.members.push(p);
                continue;
              }
              const b = { lead: p, members: [p] };
              byGk.set(gk, b);
              buckets.push(b);
            } else {
              buckets.push({ lead: p, members: [p] });
            }
          }
          return buckets.map(({ lead: p, members }) => {
            const projectWorkspaces = members.flatMap((mp) =>
              workspacesOf(mp.id, workspaces, sidebarOrder.workspaces[mp.id]).filter(
                (w) =>
                  !w.archived &&
                  (effectiveHostFilter === "__all__" ||
                    api.host.directory?.sourceForWorkspace(w.id)?.key === effectiveHostFilter),
              ),
            );
            const list = orderWorkspacesAsFamilies(projectWorkspaces);
            if (!list.length && (p.personal || effectiveHostFilter !== "__all__")) return null;
            const personalName = p.personal
              ? labels.personal(p, api.host.directory?.sourceForProject(p.id))
              : undefined;
            const gh = p.personal
              ? null
              : (members.map((mp) => resolveProjectGitHub(mp, workspaces)).find(Boolean) ?? null);
            const discMembers = p.personal
              ? []
              : members.filter((mp) => (worktreeDiscovery.byProject.get(mp.id)?.candidates.length ?? 0) > 0);
            const discCount = discMembers.reduce(
              (sum, mp) => sum + (worktreeDiscovery.byProject.get(mp.id)?.candidates.length ?? 0),
              0,
            );
            return (
              <section className="mob-scope-proj" key={p.id} aria-label={personalName ?? p.name}>
                <div className="mob-scope-proj-h">
                  <button
                    type="button"
                    className="mob-scope-proj-main"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      close();
                      api.openTab(`project:${p.id}`, { dest: "workbench" });
                    }}
                  >
                    <ProjectAvatar project={p} workspaces={workspaces} size="sm" />
                    <b className="ell">{personalName ?? p.name}</b>
                    {gh ? <span className="mob-scope-gh mono ell">{`${gh.owner}/${gh.repo}`}</span> : null}
                  </button>
                  <div className="mob-scope-proj-acts">
                    <button
                      type="button"
                      className="mob-scope-manage-btn"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        close();
                        api.openTab(`project:${p.id}`, { dest: "workbench" });
                      }}
                    >
                      <span>{t("mob.manageProject")}</span>
                      <Icon name="chev" cls="xs" />
                    </button>
                    {!p.personal ? (
                      <button
                        type="button"
                        className="mob-scope-mini-btn"
                        aria-label={`${p.name} · ${t("common.more")}`}
                        aria-haspopup="menu"
                        onClick={(ev) => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          api.overlays.menu(ev.currentTarget, projectMenuItems(api, p, members), {
                            align: "end",
                            stack: true,
                          });
                        }}
                      >
                        <Icon name="more" cls="xs" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {list.length ? (
                  <div className="mob-scope-ws-list">
                    {list.map(({ ws: w, isFamilyChild, depth, parentBranch }) => {
                      const selected = (isTargetMode || !mobileScopeAll) && w.id === activeWs?.id;
                      const src = api.host.directory?.sourceForWorkspace(w.id);
                      const wsConn =
                        src && !src.enabled
                          ? "offline"
                          : (api.host.connectionForWorkspace?.(w.id) ?? src?.connection ?? connection);
                      const stats = agentCountByWs.get(w.id);
                      const isRemoteWs = Boolean(src && !src.local);
                      const showRowHost = Boolean(
                        isRemoteWs && src && hasMultipleHosts && (!personalName || wsConn !== "live"),
                      );
                      const clampedDepth = Math.min(2, depth);
                      const sub =
                        depth >= 2 && parentBranch && !w.unavailable
                          ? t("wt.lineageFrom", { branch: parentBranch })
                          : (w.unavailable ??
                            (w.worktree && w.branch === w.name ? null : w.branch) ??
                            (w.worktree ? null : w.path));
                      return (
                        <div
                          className={`mob-scope-ws-row${selected ? " is-active" : ""}${isFamilyChild ? " is-wt-child" : ""}`}
                          data-wt-depth={clampedDepth > 0 ? clampedDepth : undefined}
                          key={w.id}
                        >
                          <button
                            type="button"
                            className="mob-scope-ws-main"
                            aria-pressed={selected}
                            onClick={() => {
                              triggerHaptic(api.platform, api.ui, "selection");
                              if (isTargetMode) {
                                selectMobileCreateWorkspace(api, w.id);
                              } else {
                                api.ui.getState().set(() => ({ ws: w.id, mobileScopeAll: false }));
                              }
                              close();
                            }}
                          >
                            <WorkspaceAvatar workspace={w} size="lg" worktreeBadge />
                            <span className="mob-scope-ws-copy">
                              <span className="mob-scope-ws-top">
                                <b className="ell">{labels.workspace(w)}</b>
                                {w.worktree && depth < 2 ? <span className="tag">{t("ws.worktree")}</span> : null}
                                {w.git?.repoSubpath ? <span className="tag mono">{w.git.repoSubpath}</span> : null}
                                {w.unavailable ? <span className="tag err">{t("ws.unavailableTag")}</span> : null}
                              </span>
                              {showRowHost || sub ? (
                                <span className="mob-scope-ws-sub">
                                  {showRowHost && src ? (
                                    <MobileHostLabel name={labels.name(src)} status={wsConn} />
                                  ) : null}
                                  {sub ? <small className="ell mono">{sub}</small> : null}
                                </span>
                              ) : null}
                            </span>
                            {stats && stats.total > 0 ? (
                              <span className={`mob-scope-badge num${stats.att > 0 ? " has-att" : ""}`}>
                                {stats.total}
                              </span>
                            ) : null}
                            {selected ? <Icon name="check" cls="sm ck" /> : null}
                          </button>
                          {showRowHost && src && wsConn !== "live" ? (
                            <MobileHostRetry source={src} name={labels.name(src)} />
                          ) : null}
                          {w.worktree && !w.primary ? (
                            <button
                              type="button"
                              className="mob-scope-ws-del"
                              aria-label={`${w.name} · ${t("wt.remove.oneClick")}`}
                              disabled={
                                Boolean(deviceCapabilityReason(t, src, "operate")) || removingWorktreeIds.has(w.id)
                              }
                              onClick={() => {
                                triggerHaptic(api.platform, api.ui, "warning");
                                setRemovingWorktreeIds((prev) => {
                                  const next = new Set(prev);
                                  next.add(w.id);
                                  return next;
                                });
                                void deleteWorktreeImmediately(api, w).finally(() => {
                                  setRemovingWorktreeIds((prev) => {
                                    if (!prev.has(w.id)) return prev;
                                    const next = new Set(prev);
                                    next.delete(w.id);
                                    return next;
                                  });
                                });
                              }}
                            >
                              {removingWorktreeIds.has(w.id) ? (
                                <span className="spin" />
                              ) : (
                                <Icon name="trash" cls="sm" />
                              )}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="mob-scope-ws-more"
                            aria-label={`${labels.workspace(w)} · ${t("ws.actions")}`}
                            aria-haspopup="menu"
                            onClick={(ev) => {
                              triggerHaptic(api.platform, api.ui, "selection");
                              api.overlays.menu(ev.currentTarget, workspaceMenuItems(api, w), {
                                align: "end",
                                stack: true,
                              });
                            }}
                          >
                            <Icon name="more" cls="sm" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {discCount > 0 ? (
                  <button
                    type="button"
                    className="mob-scope-wt-disc"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      close();
                      if (discMembers.length === 1 && discMembers[0]) {
                        const targetProject = discMembers[0];
                        void import("../workbench/WorktreeDiscoveryDialog.tsx").then((m) =>
                          m.openWorktreeDiscoveryDialog(api, targetProject),
                        );
                      } else {
                        api.openTab(`project:${p.id}`, { dest: "workbench" });
                      }
                    }}
                  >
                    <span className="mob-scope-wt-disc-ic" aria-hidden="true">
                      <Icon name="branch" cls="xs" />
                    </span>
                    <span className="mob-scope-wt-disc-lbl ell">{t("wt.disc.foundCount", { n: discCount })}</span>
                    <span className="mob-scope-wt-disc-act">
                      <span>{t("wt.disc.sidebarReview")}</span>
                      <Icon name="chev" cls="xs" />
                    </span>
                  </button>
                ) : null}
              </section>
            );
          });
        })()}
      </div>

      <div className="mob-scope-foot">
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            close();
            api.actions.addWorkspace();
          }}
        >
          <Icon name="folder" cls="xs" />
          <span>{t("wb.openFolder")}</span>
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            close();
            api.actions.createProject();
          }}
        >
          <Icon name="tree" cls="xs" />
          <span>{t("mob.newProject")}</span>
        </button>
        {showHostStrip ? (
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              close();
              api.openSettings("host");
            }}
          >
            <Icon name="server" cls="xs" />
            <span>{t("mob.manageHosts")}</span>
          </button>
        ) : canPairRemote ? (
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              close();
              void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
            }}
          >
            <Icon name="server" cls="xs" />
            <span>{t("mob.addHost")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function openMobileScopeSheet(api: ShellApi, anchor: HTMLElement, mode: "scope" | "target" = "scope") {
  triggerHaptic(api.platform, api.ui, "selection");
  api.overlays.popover(anchor, (close) => <MobileScopeSheet close={close} mode={mode} />, {
    role: "dialog",
    cls: "mob-scope-sheet",
    focus: false,
  });
}

const InboxCompanions = deferredSurface(
  () => import("../companion/CompanionList.tsx").then((m) => ({ default: m.CompanionList })),
  <SurfacePending variant="list" />,
);
const EmptyCompanionInbox = deferredSurface(() =>
  import("../companion/CompanionCreateWizard.tsx").then((m) => ({ default: m.CompanionEmptySanctuary })),
);

/** Keep the scroll container and its filter intact while reading a conversation or previewing Back. */
function CompanionInbox({ visible, peeking }: { visible: boolean; peeking: boolean }) {
  const t = useT();
  const { dests } = useShell();
  const count = useHostTree((s) => (s.allCompanions ?? s.companions ?? []).length);
  const conn = useConnectionOverview();
  // Warm the lazy UI while the user chooses a portrait. Thread data stays
  // unopened until they pick one.
  useEffect(() => {
    if (visible && count && conn.phase !== "no_host") dests.companion.preload?.();
  }, [count, conn.phase, dests, visible]);
  const lastFocused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!visible || !lastFocused.current?.isConnected) return;
    lastFocused.current.focus({ preventScroll: true });
    lastFocused.current = null;
  }, [visible]);
  return (
    <section
      className="mob-hub mob-companion-inbox"
      onFocusCapture={(event) => {
        const target = event.target;
        lastFocused.current = target.matches(".companion-pin-tile:focus-visible, .companion-row:focus-visible")
          ? target
          : null;
      }}
      data-alone={count === 1 || undefined}
      aria-label={t("rail.companion")}
      hidden={!visible && !peeking}
      inert={!visible}
      aria-hidden={!visible || undefined}
    >
      <div className="mob-hub-scroll mob-companion-list">
        {conn.phase === "no_host" ? (
          <RemoteStartSurface variant="mobile" />
        ) : count > 0 ? (
          <InboxCompanions inbox />
        ) : conn.isDegraded ? (
          <MobileConnectionBanner hasLocalView={false} pending={<SurfacePending variant="list" />} />
        ) : (
          <EmptyCompanionInbox inbox />
        )}
      </div>
    </section>
  );
}

function MobileDemoBadge({ synthetic }: { synthetic?: boolean | undefined }) {
  const api = useShell();
  const t = useT();
  return api.platform.demoMode?.active ? (
    <button
      type="button"
      className="btn xs primary mob-syn"
      data-act="demo-exit"
      onClick={() => {
        triggerHaptic(api.platform, api.ui, "selection");
        api.platform.demoMode?.exit();
      }}
    >
      <Icon name="sparkles" cls="xs" />
      <span>{t("remoteStart.demoExit")}</span>
    </button>
  ) : synthetic ? (
    <span className="tag syn mob-syn">{t("shell.synthetic")}</span>
  ) : null;
}

export function MobileTopBar({
  stacked,
  companionTalk,
  updateSlot,
  dest,
  activeKey,
  rightShown,
  synthetic,
  floating,
}: {
  updateSlot?: Ref<HTMLSpanElement> | undefined;
  dest: DestDef;
  activeKey: string | null;
  rightShown: boolean;
  stacked?: boolean;
  companionTalk?: boolean;
  synthetic?: boolean | undefined;
  floating?: boolean | undefined;
}) {
  const mobileView = useUi((s) => s.mobileView);
  const hub = mobileView === "hub";
  return (
    <>
      {hub || stacked ? (
        <MobileHubTopBar
          inactive={!hub}
          updateSlot={hub ? updateSlot : undefined}
          dest={dest}
          rightShown={rightShown}
          synthetic={synthetic}
          floating={floating}
        />
      ) : null}
      {(!hub && !companionTalk) || (stacked && hub && dest.id === "workbench") ? (
        <MobileDetailTopBar
          inactive={hub}
          dest={dest}
          activeKey={activeKey}
          rightShown={rightShown}
          floating={floating}
        />
      ) : null}
    </>
  );
}

function MobileHubTopBar({
  inactive,
  updateSlot,
  dest,
  rightShown,
  synthetic,
  floating,
}: {
  inactive: boolean;
  updateSlot?: Ref<HTMLSpanElement> | undefined;
  dest: DestDef;
  rightShown: boolean;
  synthetic?: boolean | undefined;
  floating?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const mobileTab = useUi((s) => s.mobileTab);
  const mobileScopeAll = useUi((s) => s.mobileScopeAll);
  const wsId = useUi((s) => s.ws);
  const submission = useAuthorizedSubmission(MOBILE_CREATE_TARGET);
  const createWsPref = useUi((s) => s.comp[MOBILE_CREATE_TARGET]?.workspaceId ?? null);
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const connection = useHostTree((s) => s.connection);
  const hostSources = useHostTree((s) => s.hostSources);
  const hasCompanions = useHostTree((s) => (s.allCompanions ?? s.companions ?? []).length > 0);
  const conn = useConnectionOverview();
  const needsHost = mobileTab === "companion" && conn.phase === "no_host";
  const fleet = resolveFleetSummary(conn, hostSources);
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const cloudDisabled = Boolean(cloudAcct.hostStatus && !cloudAcct.hostStatus.enabled);

  const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archived && w.role !== "companion"), [workspaces]);
  const activeWs = workspaces.find((w) => w.id === wsId) ?? activeWorkspaces[0] ?? workspaces.find((w) => !w.archived);
  const activeProj = projects.find((p) => p.id === activeWs?.projectId);
  const createWs = useMemo(
    () => resolveDefaultCreateWorkspace(workspaces, projects, createWsPref ?? wsId),
    [workspaces, projects, createWsPref, wsId],
  );
  const createProj = projects.find((p) => p.id === createWs?.projectId);
  const hubWs = mobileTab === "create" ? createWs : !mobileScopeAll ? activeWs : undefined;
  const hubConn: ConnectionStatus = hubWs ? (api.host.connectionForWorkspace?.(hubWs.id) ?? connection) : connection;
  const dotTone =
    conn.phase === "no_host"
      ? "setup"
      : conn.phase === "all_paused" || conn.phase === "device_offline"
        ? "off"
        : conn.phase === "unauthorized" || hubConn === "unauthorized"
          ? "err"
          : conn.phase === "live" && hubConn === "live"
            ? "ok"
            : "att";

  const openScopePicker = (anchor: HTMLElement) => openMobileScopeSheet(api, anchor, "scope");
  const openCreateTargetPicker = (anchor: HTMLElement) => openMobileScopeSheet(api, anchor, "target");

  const labels = useHostLabels();
  const activeName =
    labels.personal(activeProj, activeWs && api.host.directory?.sourceForWorkspace(activeWs.id)) ?? activeProj?.name;
  const createName =
    labels.personal(createProj, createWs && api.host.directory?.sourceForWorkspace(createWs.id)) ?? createProj?.name;
  const activeWorkspaceName = activeWs && labels.workspace(activeWs);
  const createWorkspaceName = createWs && labels.workspace(createWs);
  const scopeLabel = mobileScopeAll
    ? t("mobile.allWorkspaces")
    : activeName && activeWorkspaceName && !sameCrumbName(activeName, activeWorkspaceName)
      ? `${activeName} · ${activeWorkspaceName}`
      : (activeWorkspaceName ?? t("mobile.allWorkspaces"));
  const createBaseName =
    createName && createWorkspaceName && !sameCrumbName(createName, createWorkspaceName)
      ? `${createName} · ${createWorkspaceName}`
      : (createWorkspaceName ?? t("mobile.tab.create"));
  const createTargetLabel =
    createWs?.branch && !sameCrumbName(createWs.name, createWs.branch)
      ? `${createBaseName} · ${createWs.branch}`
      : createBaseName;
  const floatingHub = floating ?? mobileTopBarFloats("hub", mobileTab, null, false);
  if (mobileTab === "create" && submission?.sending && submission.command.type === "agent.create") {
    const { text, executor, workspaceId } = submission.command;
    const target = workspaces.find((w) => w.id === workspaceId);
    return (
      <MobileDetailTopBar
        dest={dest}
        activeKey={null}
        rightShown={rightShown}
        floating={floatingHub}
        openingTitle={
          <div className="mob-title-btn" aria-busy="true">
            <ExecMark executor={executor} />
            <span className="mob-title-copy">
              <b className="ell">{text.trim() ? titleFromText(text) : t("mobile.tab.create")}</b>
              {target ? (
                <span className="mob-title-subrow">
                  <small className="ell">
                    {target.branch && !sameCrumbName(target.name, target.branch)
                      ? `${target.name} · ${target.branch}`
                      : target.name}
                  </small>
                </span>
              ) : null}
            </span>
          </div>
        }
      />
    );
  }
  return (
    <header
      className="mob-top"
      inert={inactive}
      aria-hidden={inactive || undefined}
      data-mode="hub"
      data-floating={floatingHub ? "true" : undefined}
    >
      {mobileTab === "workbench" ? (
        <button
          type="button"
          className="mob-scope-pill"
          aria-haspopup="dialog"
          aria-label={t("mobile.switchWorkspace")}
          onClick={(e) => openScopePicker(e.currentTarget)}
        >
          {mobileScopeAll || !activeWs ? (
            <Icon name="panels" cls="sm" />
          ) : (
            <WorkspaceAvatar workspace={activeWs} size="xs" />
          )}
          <span className="ell">{scopeLabel}</span>
          <Icon name="down" cls="xs" />
        </button>
      ) : mobileTab === "create" && createWs ? (
        <button
          type="button"
          className="mob-scope-pill"
          aria-haspopup="dialog"
          aria-label={t("mobile.create.selectWorkspace")}
          onClick={(e) => openCreateTargetPicker(e.currentTarget)}
        >
          <WorkspaceAvatar workspace={createWs} size="xs" />
          <span className="ell">{createTargetLabel}</span>
          <Icon name="down" cls="xs" />
        </button>
      ) : (
        <h1 className="mob-hub-title">
          {mobileTab === "computer"
            ? t("computer.dest.title")
            : mobileTab === "companion"
              ? t("rail.companion")
              : mobileTab === "create"
                ? t("mobile.tab.create")
                : t("mobile.moreTitle")}
        </h1>
      )}
      <MobileDemoBadge synthetic={synthetic} />
      <span className="mob-top-sp" />
      <span className="update-slot" ref={updateSlot} />
      {needsHost ? <ConnectionTag compact /> : null}
      <div className="mob-gcluster">
        {mobileTab === "create" && dest.right ? (
          <button
            type="button"
            className="mob-ibtn"
            data-act="toggle-right"
            aria-pressed={rightShown}
            aria-label={t("mobile.inspector")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.setRight(!rightShown);
            }}
          >
            <Icon name="panelR" cls="sm" />
          </button>
        ) : null}
        {mobileTab === "companion" ? (
          hasCompanions &&
          (!conn.isDegraded || hostSources?.some((source) => source.connection === "live")) && (
            <button
              type="button"
              className="mob-ibtn"
              aria-label={t("companion.create.title")}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                void import("../companion/CompanionCreateWizard.tsx").then(({ openCompanionCreateWizard }) =>
                  openCompanionCreateWizard(api, {
                    onCreated: (companionId) => openCompanionViewTab(api, "talk", { companionId }),
                  }),
                );
              }}
            >
              <Icon name="newChat" cls="sm" />
            </button>
          )
        ) : (
          <button
            type="button"
            className="mob-ibtn"
            aria-label={t("shell.search")}
            onClick={() => api.openPalette("command")}
          >
            <Icon name="search" cls="sm" />
          </button>
        )}
        {mobileTab !== "more" && !needsHost ? (
          <MobileHostButton conn={conn} dotTone={dotTone} fleet={fleet.total >= 2 ? fleet : undefined} />
        ) : null}
        {mobileTab !== "companion" && !cloudDisabled ? (
          <button
            type="button"
            className={`mob-ibtn mob-acct-btn${cloudUser ? " is-signed-in" : ""}`}
            data-act="mob-account-avatar"
            aria-label={cloudUser ? `${cloudUser.displayName} · ${t("set.account")}` : t("cloudAccount.signInCta")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              if (cloudUser) {
                api.openSettings("account");
              } else {
                openCloudSignInDialog(api);
              }
            }}
          >
            {cloudUser?.avatarUrl ? (
              <img className="mob-acct-av-img" src={cloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : cloudUser ? (
              <span className="mob-acct-av-init" aria-hidden="true">
                {cloudUserInitials(cloudUser.displayName)}
              </span>
            ) : (
              <Icon name="user" cls="sm" />
            )}
          </button>
        ) : null}
      </div>
    </header>
  );
}

function MobileHostButton({
  conn,
  dotTone,
  fleet,
}: {
  conn: ReturnType<typeof useConnectionOverview>;
  dotTone: "ok" | "att" | "err" | "setup" | "off";
  fleet?: FleetSummary | undefined;
}) {
  const api = useShell();
  const t = useT();
  const pending = conn.phase === "connecting" || conn.phase === "reconnecting";
  const quiet = pending && !conn.graceElapsed && !conn.manualRetrying;
  return (
    <button
      type="button"
      className={fleet ? "mob-host-btn is-fleet" : "mob-ibtn mob-host-btn"}
      data-act="host-connection"
      data-conn={conn.dotState}
      data-phase={conn.phase}
      data-degraded={conn.isDegraded && !pending ? "true" : undefined}
      aria-haspopup="dialog"
      aria-live={quiet ? "off" : "polite"}
      aria-label={`${t("mob.hostConnection")} · ${conn.statusText}`}
      onClick={(e) => {
        triggerHaptic(api.platform, api.ui, "selection");
        openConnectionPopover(api, e.currentTarget);
      }}
    >
      {fleet ? (
        <>
          {conn.isBusy && !quiet ? (
            <span className="spin" aria-hidden="true" />
          ) : (
            <span
              className={`mob-host-btn-dot ${pending ? "off" : dotTone}`}
              data-conn={conn.dotState}
              aria-hidden="true"
            />
          )}
          <span className="mob-host-btn-meta num">
            {fleet.online}/{fleet.total}
          </span>
        </>
      ) : (
        <>
          <Icon name="server" cls="sm" />
          <span
            className={`mob-conn-dot ${pending ? "off" : dotTone}`}
            data-conn={conn.dotState}
            data-phase={conn.phase}
            aria-hidden="true"
          />
        </>
      )}
    </button>
  );
}

// Keep the connection action reachable without covering messages or moving
// the tab switcher when a transport comes and goes.
function MobileConversationHeader({
  openingTitle,
  back,
  dest,
  tabs,
  tabKey,
}: {
  openingTitle?: ReactNode;
  back: ReactNode;
  dest: DestDef;
  tabs: TabsDef;
  tabKey: string;
}) {
  const conn = useConnectionOverview();
  const pending = conn.phase === "connecting" || conn.phase === "reconnecting";
  const inlineIssue =
    conn.phase === "local_failed" && conn.localCtrl.status?.operation?.steps.some((step) => step.failure);
  const degraded =
    conn.isDegraded && !inlineIssue && conn.phase !== "local_starting" && (!pending || conn.manualRetrying);
  const tone = conn.phase === "unauthorized" ? "err" : degraded ? "att" : conn.isDegraded ? "off" : "ok";
  const active = !conn.displaySource || conn.displaySource.key === conn.activeSource?.key;
  return (
    <>
      <div className="mob-gcluster mob-conv-nav">
        {back}
        <MobileHostButton conn={conn} dotTone={tone} />
      </div>
      {openingTitle ?? (
        <MobileDetailTitle
          dest={dest}
          tabs={tabs}
          tabKey={tabKey}
          connectionLabel={degraded && active ? conn.statusText : null}
        />
      )}
    </>
  );
}

const MobileDetailTopBar = memo(function MobileDetailTopBar({
  inactive,
  openingTitle,
  dest,
  activeKey,
  rightShown,
  floating,
}: {
  inactive?: boolean;
  openingTitle?: ReactNode;
  dest: DestDef;
  activeKey: string | null;
  rightShown: boolean;
  floating?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const mobileReturnTab = useUi((s) => s.mobileReturnTab);
  const updateAttention = useUpdateAttention();
  const otherAttention = useHostTree((s) =>
    s.agents.some((a) => !a.archived && a.attention !== null && (!activeKey || activeKey !== agentKey(a.id))),
  );

  // Detail mode keeps navigation, tab switching and pane actions in three slots.
  const isPlanOverview =
    (dest.id === "plans" && (!activeKey || activeKey === "plans:overview")) || dest.id === "history";
  const isFromMore =
    (mobileReturnTab === "more" || (mobileReturnTab === null && mobileTabForDest(dest.id) === "more")) &&
    (dest.id !== "plans" ? true : isPlanOverview);
  const goBack = () => {
    triggerHaptic(api.platform, api.ui, "selection");
    api.goBackMobile();
  };

  const conversation = !!openingTitle || activeKey?.startsWith("agent:");
  const back = (
    <button
      type="button"
      className={conversation ? "mob-ibtn mob-back" : "mob-ibtn glass mob-back"}
      aria-label={isFromMore ? t("mobile.backToMore") : t("mobile.back")}
      aria-description={updateAttention ? t("updater.ready") : undefined}
      onClick={goBack}
    >
      <Icon name="back" cls="sm" />
      {otherAttention || updateAttention ? (
        <span className="mob-att-dot" data-tone={otherAttention ? "att" : "update"} aria-hidden="true" />
      ) : null}
    </button>
  );
  return (
    <header
      className="mob-top"
      inert={inactive}
      aria-hidden={inactive || undefined}
      data-mode="detail"
      data-floating={floating ? "true" : undefined}
    >
      {conversation && dest.tabs ? (
        <MobileConversationHeader
          back={back}
          dest={dest}
          tabs={dest.tabs}
          tabKey={activeKey ?? ""}
          openingTitle={openingTitle}
        />
      ) : (
        <>
          {back}
          {!dest.Single && dest.tabs ? (
            <MobileDetailTitle key={dest.id} dest={dest} tabs={dest.tabs} tabKey={activeKey ?? ""} />
          ) : (
            <div className="mob-title-static">
              <b className="ell">{t(dest.label)}</b>
            </div>
          )}
        </>
      )}
      <div className="mob-detail-acts mob-gcluster">
        {dest.right ? (
          <button
            type="button"
            className="mob-ibtn"
            data-act="toggle-right"
            aria-pressed={rightShown}
            aria-label={t("mobile.inspector")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.setRight(!rightShown);
            }}
          >
            <Icon name="panelR" cls="sm" />
            {dest.right.useCount ? (
              <MobileRightCountBadge key={dest.id} dest={dest} useCount={dest.right.useCount} />
            ) : null}
          </button>
        ) : null}
        {openingTitle ? (
          <button
            type="button"
            className="mob-ibtn"
            aria-label={t("shell.search")}
            onClick={() => api.openPalette("command")}
          >
            <Icon name="search" cls="sm" />
          </button>
        ) : dest.TopActions ? (
          <div className="mob-top-actions">
            <dest.TopActions tabKey={activeKey} />
          </div>
        ) : null}
      </div>
    </header>
  );
});

function canCloseMobileTab(destId: DestId, tabKey: string, totalTabs: number, totalPanes: number): boolean {
  if (totalTabs > 1 || totalPanes > 1) return true;
  if (destId === "workbench") return true;
  if (destId === "companion") return !tabKey.startsWith("companion-talk:") && !tabKey.startsWith("companion-empty:");
  if (destId === "plans") return tabKey !== "plans:overview";
  return false;
}

function MobileDetailTitle({
  dest,
  tabs,
  tabKey,
  connectionLabel,
}: {
  dest: DestDef;
  tabs: TabsDef;
  tabKey: string;
  connectionLabel?: string | null;
}) {
  const api = useShell();
  const t = useT();
  const info = tabs.useInfo(tabKey);
  const title = tabKey ? info.title : t("shell.emptyPane");
  const labels = useHostLabels();
  const draftWs = useUi((s) => (tabKey.startsWith("new:") ? s.comp[tabKey]?.workspaceId : undefined));
  const wsId = useHostTree((s) => draftWs ?? tabs.wsOf?.(tabKey, s, api.ui.getState())) ?? api.ui.getState().ws;
  const ws = useHostTree((s) => s.workspaces.find((w) => w.id === wsId));
  const projectId = tabKey.startsWith("project:") ? tabKey.slice(8) : null;
  const tabProject = useHostTree((s) => (projectId ? s.projects.find((p) => p.id === projectId) : undefined));
  const hostSourceCount = useHostTree((s) => s.hostSources?.length ?? 0);
  const wsSource = useHostTree((s) => {
    void s.hostSources;
    if (projectId) return api.host.directory?.sourceForProject(projectId);
    return wsId ? api.host.directory?.sourceForWorkspace(wsId) : undefined;
  });
  const wsConn = useHostTree((s) =>
    projectId
      ? (wsSource?.connection ?? s.connection)
      : wsId
        ? (api.host.connectionForWorkspace?.(wsId) ?? s.connection)
        : s.connection,
  );
  const tabCount = useUi((s) => {
    const g = s.groups[api.scope(s, dest.id)] ?? api.group(s, dest.id);
    return panes(g.root).reduce((sum, p) => sum + p.tabs.length, 0);
  });
  const isProjectTab = Boolean(projectId);
  const isCompanionDest = dest.id === "companion";
  const tabCompanionId = isCompanionDest ? companionIdOfTabKey(tabKey) : null;
  const tabCompanion = useHostTree((s) => {
    if (!isCompanionDest) return undefined;
    const companions = s.allCompanions ?? s.companions ?? [];
    if (tabCompanionId) return companions.find((p) => p.companionId === tabCompanionId);
    return companions.find((p) => p.companionId === s.primaryCompanionId) ?? companions[0];
  });
  const showSubBranch = Boolean(!isProjectTab && ws?.branch && !sameCrumbName(ws.name, ws.branch));
  const sub = isCompanionDest
    ? [tabCompanion?.name, tabCount > 1 ? t("mobile.openTabsHint", { n: tabCount }) : null].filter(Boolean).join(" · ")
    : [
        isProjectTab || !ws ? null : labels.workspace(ws),
        showSubBranch ? ws?.branch : null,
        tabCount > 1 ? t("mobile.openTabsHint", { n: tabCount }) : null,
      ]
        .filter(Boolean)
        .join(" · ");
  const showDetailHost = Boolean(
    !isCompanionDest && wsSource && !wsSource.local && hostSourceCount >= 2 && !labels.personal(tabProject, wsSource),
  );
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const openTitleMenu = useCallback(
    (anchor: HTMLElement, point?: { x: number; y: number }) => {
      const st = api.ui.getState();
      const g = st.groups[api.scope(st, dest.id)] ?? api.group(st, dest.id);
      const allPanes = panes(g.root);
      const focused = allPanes.find((p) => p.id === g.focus) ?? allPanes[0];
      const paneId = focused?.id ?? g.focus;
      const flatTabs = allPanes.flatMap((pane) => pane.tabs.map((key) => ({ paneId: pane.id, key })));
      if (!tabKey) return;
      const canClose = canCloseMobileTab(dest.id, tabKey, flatTabs.length, allPanes.length);
      const custom = info.menu?.(api, paneId) ?? [];
      const items: MenuItem[] = [
        ...custom,
        ...(custom.length ? [{ sep: true }] : []),
        {
          label: t("shell.closeTabCurrent"),
          icon: "x",
          disabled: !canClose,
          run: () => api.closeTab(tabKey, paneId),
        },
        ...(flatTabs.length > 1
          ? [
              {
                label: t("shell.closeOtherTabs"),
                icon: "x" as const,
                run: () => api.closeOtherTabs(paneId, { keepKey: tabKey, allPanes: true }),
              },
            ]
          : []),
      ];
      api.overlays.menu(anchor, items, { ...(point ? { point } : {}) });
    },
    [api, dest.id, info, t, tabKey],
  );

  const longPress = useLongPress({
    onLongPress: ({ x, y }) => {
      const el = titleBtnRef.current;
      if (!el) return;
      openTitleMenu(el, { x, y });
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
  });

  return (
    <button
      ref={titleBtnRef}
      type="button"
      className="mob-title-btn"
      data-pressing={longPress.pressing ? "true" : undefined}
      aria-haspopup="menu"
      aria-label={t("shell.switchTab", { title })}
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onContextMenu={(e) => {
        e.preventDefault();
        openTitleMenu(e.currentTarget, { x: e.clientX, y: e.clientY });
      }}
      onClick={(e) => openMobileTabs(api, tabs, tabKey, e.currentTarget)}
    >
      {tabKey && (info.mark ?? (info.icon ? <Icon name={info.icon} cls="xs" /> : null))}
      <span className="mob-title-copy">
        <b className="ell">{title}</b>
        {showDetailHost || sub || connectionLabel ? (
          <span className="mob-title-subrow">
            {showDetailHost && wsSource && !connectionLabel ? (
              <MobileHostLabel name={labels.name(wsSource)} status={wsSource.enabled ? wsConn : "offline"} />
            ) : null}
            {connectionLabel || sub ? <small className="ell">{connectionLabel || sub}</small> : null}
          </span>
        ) : null}
      </span>
      {connectionLabel === undefined && !showDetailHost && wsConn !== "live" ? (
        <span className="mob-title-conn-dot" data-conn={wsConn} aria-hidden="true" />
      ) : null}
      <Icon name="down" cls="sm" />
    </button>
  );
}

export function openMobileTabs(api: ShellApi, tabs: TabsDef, tabKey: string, anchor: HTMLElement, scrollTop = 0) {
  api.overlays.popover(
    anchor,
    (close) => (
      <MobileTabsSheet
        tabs={tabs}
        close={close}
        scrollTop={scrollTop}
        restore={(top) => {
          if (anchor.isConnected && api.activeKey() === tabKey && !api.overlays.hasOverlay())
            openMobileTabs(api, tabs, tabKey, anchor, top);
        }}
      />
    ),
    { role: "menu", cls: "mob-tabs-sheet" },
  );
}

function MobileTabsSheet({
  tabs,
  close,
  restore,
  scrollTop,
}: {
  tabs: TabsDef;
  close: () => void;
  restore: (top: number) => void;
  scrollTop: number;
}) {
  const cards = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (cards.current) cards.current.scrollTop = scrollTop;
  }, [scrollTop]);
  const api = useShell();
  const t = useT();
  const splitCap = useStageSplitCapability();
  const destId = useUi((s) => s.dest);
  const mobileView = useUi((s) => s.mobileView);
  const currentScope = useUi((s) => api.scope(s));
  const stored = useUi((s) => s.groups[api.scope(s)]);
  const hasClosedInScope = useUi((s) => s.closed.some((c) => c.scope === api.scope(s)));
  const state = api.ui.getState();
  const group = stored ?? api.group(state);
  const allPanes = panes(group.root);
  const focused = allPanes.find((p) => p.id === group.focus) ?? allPanes[0];
  const flatTabs = allPanes.flatMap((pane) =>
    pane.tabs.map((key, idx) => ({
      paneId: pane.id,
      key,
      current: pane.id === focused?.id && pane.act === idx,
    })),
  );
  const currentEntry = flatTabs.find((e) => e.current) ?? flatTabs[0];
  const create = focused ? (tabs.newTabItems?.(api, focused.id) ?? []) : [];

  // A phone Talk pane can open the switcher directly from its name capsule.
  const openedFromHub = useRef(mobileView === "hub");
  useEffect(() => {
    if (mobileView === "hub" && (!openedFromHub.current || flatTabs.length < 2)) close();
  }, [mobileView, flatTabs.length, close]);

  return (
    <div className="mob-tabs-list" data-scope={currentScope}>
      <div className="mob-tabs-head">
        <div className="mob-tabs-head-title">
          <span className="mgroup">{t("mobile.openTabs", { n: flatTabs.length })}</span>
        </div>
        {hasClosedInScope || flatTabs.length > 1 ? (
          <div className="mob-tabs-head-acts">
            {hasClosedInScope ? (
              <button
                type="button"
                className="mob-tabs-pill"
                data-act="reopen-closed"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  close();
                  api.reopenClosed();
                }}
              >
                <Icon name="reset" cls="xs" />
                <span>{t("mobile.reopenClosed")}</span>
              </button>
            ) : null}
            {flatTabs.length > 1 && currentEntry ? (
              <button
                type="button"
                className="mob-tabs-pill"
                data-act="close-others"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "light");
                  api.closeOtherTabs(currentEntry.paneId, { keepKey: currentEntry.key, allPanes: true });
                }}
              >
                <span>{t("mobile.closeOthers")}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="mob-tabs-cards" ref={cards}>
        {flatTabs.map((entry) => {
          const canClose = canCloseMobileTab(destId, entry.key, flatTabs.length, allPanes.length);
          return (
            <MobileTabRow
              key={`${entry.paneId}:${entry.key}`}
              tabs={tabs}
              paneId={entry.paneId}
              tabKey={entry.key}
              current={entry.current}
              canClose={canClose}
              hasOthers={flatTabs.length > 1}
              onSelect={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                close();
                if (destId === "companion") api.openTab(entry.key, { dest: destId, paneId: entry.paneId });
                else api.updateGroup((g) => selectTab(g, entry.paneId, entry.key));
              }}
              onClose={() => {
                triggerHaptic(api.platform, api.ui, "light");
                api.closeTab(entry.key, entry.paneId);
              }}
              onCloseOthers={() => {
                triggerHaptic(api.platform, api.ui, "light");
                api.closeOtherTabs(entry.paneId, { keepKey: entry.key, allPanes: true });
              }}
              onDismissSheet={close}
              onDragStart={() => {
                const top = cards.current?.scrollTop ?? 0;
                close();
                return () => restore(top);
              }}
            />
          );
        })}
      </div>
      {allPanes.length < splitCap.maxPanes ? (
        <MenuBody
          close={close}
          items={[
            ...(splitCap.allowRow
              ? [{ label: t("shell.splitRight"), icon: "splitR" as const, run: () => api.splitPane("right") }]
              : []),
            ...(splitCap.allowCol
              ? [{ label: t("shell.splitDown"), icon: "splitD" as const, run: () => api.splitPane("down") }]
              : []),
          ]}
        />
      ) : null}
      {create.length ? (
        <>
          <hr className="msep" />
          <div className="mgroup">{t("mobile.newSection")}</div>
          <MenuBody items={create} close={close} />
        </>
      ) : null}
    </div>
  );
}

function MobileTabRow({
  tabs,
  paneId,
  tabKey,
  current,
  canClose,
  hasOthers,
  onSelect,
  onClose,
  onCloseOthers,
  onDismissSheet,
  onDragStart,
}: {
  tabs: TabsDef;
  paneId: string;
  tabKey: string;
  current: boolean;
  canClose: boolean;
  hasOthers: boolean;
  onSelect: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onDismissSheet: () => void;
  onDragStart: () => () => void;
}) {
  const api = useShell();
  const t = useT();
  const splitCap = useStageSplitCapability();
  const info = tabs.useInfo(tabKey);
  const label = useAgentLabel();
  const rowRef = useRef<HTMLDivElement>(null);
  const agent = useHostTree((s) =>
    keyType(tabKey) === "agent" ? s.agents.find((a) => a.id === keyArg(tabKey)) : undefined,
  );
  const archiveWhy = useHostTree((s) => (agent ? archiveBlockReason(t, agent, s) : false));
  const agentSub = useMemo(() => {
    if (!agent) return null;
    const display = agentForList(agent);
    return label.state(display);
  }, [agent, label]);
  const agentTone = agent
    ? agent.attention
      ? "att"
      : agent.state === "running"
        ? "run"
        : agent.state === "failed"
          ? "err"
          : ""
    : "";

  const openTabMenu = useCallback(
    (anchor: HTMLElement, point?: { x: number; y: number }) => {
      const custom = info.menu?.(api, paneId) ?? [];
      const splitEntry = foldSubmenu(t("shell.menu.splitOpen"), "panels", [
        ...(splitCap.allowRow
          ? [
              {
                label: t("shell.openTabRight"),
                icon: "splitR" as const,
                run: () => {
                  onDismissSheet();
                  api.openTab(tabKey, { split: "right", paneId });
                },
              },
            ]
          : []),
        ...(splitCap.allowCol
          ? [
              {
                label: t("shell.openTabDown"),
                icon: "splitD" as const,
                run: () => {
                  onDismissSheet();
                  api.openTab(tabKey, { split: "down", paneId });
                },
              },
              {
                label: t("shell.openTabUp"),
                icon: "splitD" as const,
                run: () => {
                  onDismissSheet();
                  api.openTab(tabKey, { split: "up", paneId });
                },
              },
            ]
          : []),
      ]);
      const items: MenuItem[] = [
        ...custom,
        ...(custom.length ? [{ sep: true }] : []),
        ...splitEntry,
        ...(splitEntry.length ? [{ sep: true }] : []),
        {
          label: t("shell.closeTabCurrent"),
          icon: "x",
          disabled: !canClose,
          run: onClose,
        },
        ...(hasOthers
          ? [
              {
                label: t("shell.closeOtherTabs"),
                icon: "x" as const,
                run: onCloseOthers,
              },
            ]
          : []),
      ];
      api.overlays.menu(anchor, items, { ...(point ? { point } : {}), stack: true });
    },
    [
      api,
      canClose,
      hasOthers,
      info,
      onClose,
      onCloseOthers,
      onDismissSheet,
      paneId,
      splitCap.allowCol,
      splitCap.allowRow,
      t,
      tabKey,
    ],
  );

  const longPress = useTouchDragLongPress({
    getDragPayload: () => ({
      tabKey,
      title: info.title,
      fromPaneId: paneId,
      mention: parseTabKeyMention(tabKey, api.host.getState()),
      origin: "mobile-tabs",
      onEngage: onDragStart,
    }),
    onLongPress: ({ x, y }) => {
      const el = rowRef.current;
      if (!el) return;
      openTabMenu(el, { x, y });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  const rightActions = useMemo<SwipeAction[]>(() => {
    const acts: SwipeAction[] = [];
    if (agent) {
      acts.push({
        id: "archive",
        label: agent.archived ? t("agent.restore") : t("agent.archive"),
        icon: agent.archived ? "reset" : "archive",
        tone: agent.archived ? "neutral" : "accent",
        disabled: Boolean(archiveWhy),
        onTrigger: () => {
          triggerHaptic(api.platform, api.ui, agent.archived ? "light" : "warning");
          void toggleArchive(api, agent);
        },
      });
    }
    if (canClose) {
      acts.push({
        id: "close",
        label: t("common.close"),
        icon: "x",
        tone: "danger",
        onTrigger: onClose,
      });
    }
    return acts;
  }, [agent, api, archiveWhy, canClose, onClose, t]);

  return (
    <SwipeableRow
      id={`mob-tab:${paneId}:${tabKey}`}
      compact
      disabled={rightActions.length === 0}
      rightActions={rightActions}
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: long-press & context-menu wrapper around interactive row buttons */}
      <div
        ref={rowRef}
        className={`mob-tab-row${current ? " is-cur" : ""}`}
        data-pressing={longPress.pressing ? "true" : undefined}
        data-drag-armed={longPress.dragArmed ? "true" : undefined}
        onPointerDown={(e) => {
          if ((e.target as Element | null)?.closest(".mob-tab-act, .mob-tab-x")) return;
          longPress.onPointerDown(e);
        }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={(e) => {
          e.preventDefault();
          openTabMenu(e.currentTarget, { x: e.clientX, y: e.clientY });
        }}
      >
        <button type="button" className="mob-tab-main" role="menuitemradio" aria-checked={current} onClick={onSelect}>
          <span className="mob-tab-mark" aria-hidden="true">
            {info.mark ?? (info.icon ? <Icon name={info.icon} cls="sm" /> : null)}
          </span>
          <span className="mob-tab-copy">
            <span className="mob-tab-title-row">
              <span className="mob-tab-title ell">{info.title}</span>
              {current ? <span className="mob-tab-cur-pill">{t("mobile.activeTab")}</span> : null}
            </span>
            {agentSub ? <span className={`mob-tab-sub ell${agentTone ? ` ${agentTone}` : ""}`}>{agentSub}</span> : null}
          </span>
        </button>
        <div className="mob-tab-acts">
          {agent ? (
            <button
              type="button"
              className="ibtn mob-tab-act"
              data-act="tab-archive"
              aria-label={agent.archived ? t("agent.restore") : t("agent.archive")}
              aria-disabled={archiveWhy ? true : undefined}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, agent.archived ? "light" : "warning");
                void toggleArchive(api, agent);
              }}
            >
              <Icon name={agent.archived ? "reset" : "archive"} cls="xs" />
            </button>
          ) : null}
          {canClose ? (
            <button
              type="button"
              className="ibtn mob-tab-x"
              data-act="tab-close"
              aria-label={t("shell.closeTab", { title: info.title })}
              onClick={onClose}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>
    </SwipeableRow>
  );
}

export function MobileHubOverlay({ peeking = false }: { peeking?: boolean }) {
  const mobileTab = useUi((s) => s.mobileTab);
  const mobileView = useUi((s) => s.mobileView);
  const returnTab = useUi((s) => s.mobileReturnTab ?? mobileTabForDest(s.dest));
  if (mobileTab === "companion") {
    return <CompanionInbox visible={mobileView === "hub"} peeking={peeking} />;
  }
  const visibleTab = mobileView === "hub" ? mobileTab : returnTab;
  if (visibleTab === "workbench") {
    // Keep the list and its scroll position ready for the first drag frame, with effects
    // and subscriptions disconnected while the conversation covers it.
    return (
      <Activity mode={mobileView === "hub" || peeking ? "visible" : "hidden"}>
        <MobileWorkbenchHub peeking={mobileView !== "hub"} />
      </Activity>
    );
  }
  if (mobileView !== "hub" && !peeking) return null;
  if (visibleTab === "create") return <MobileCreateHub peeking={peeking && mobileView !== "hub"} />;
  if (visibleTab === "more") return <MobileMoreHub peeking={peeking && mobileView !== "hub"} />;
  return null;
}

function MobileCreateHub({ peeking = false }: { peeking?: boolean }) {
  const t = useT();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const wsId = useUi((s) => s.ws);
  const defaultWs = useMemo(
    () => resolveDefaultCreateWorkspace(workspaces, projects, wsId),
    [workspaces, projects, wsId],
  );
  return (
    <section
      className="mob-hub mob-create"
      aria-label={t("mobile.tab.create")}
      aria-hidden={peeking ? true : undefined}
      inert={peeking ? true : undefined}
    >
      <NewAgentDraft tabKey={MOBILE_CREATE_TARGET} defaultWorkspaceId={defaultWs?.id ?? null} layout="mobile-hub" />
    </section>
  );
}

export function MobileSubStrip({ activeKey }: { activeKey?: string | null }) {
  const api = useShell();
  const t = useT();
  const mobileView = useUi((s) => s.mobileView);
  const destId = useUi((s) => s.dest);
  const pillRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const isPlanOverview = (destId === "plans" && (!activeKey || activeKey === "plans:overview")) || destId === "history";
  const show = mobileView === "detail" && isPlanOverview;

  useEffect(() => {
    if (!show) return;
    pillRefs.current.get(destId)?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [show, destId]);

  if (!show) return null;

  return (
    <div className="mob-substrip" role="tablist" aria-label={t("mobile.tab.plans")}>
      {PLAN_DESTS.map((d) => (
        <button
          key={d.id}
          ref={(node) => {
            if (node) pillRefs.current.set(d.id, node);
            else pillRefs.current.delete(d.id);
          }}
          type="button"
          role="tab"
          className="mob-subpill"
          aria-selected={destId === d.id}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            api.ui
              .getState()
              .set(() => ({ dest: d.id, mobileTab: "more", mobileReturnTab: "more", mobileView: "detail" }));
          }}
        >
          <span>{t(d.label)}</span>
        </button>
      ))}
    </div>
  );
}

function MobileSubAgentRow({ sub, label }: { sub: Agent; label: ReturnType<typeof useAgentLabel> }) {
  const api = useShell();
  const rowRef = useRef<HTMLButtonElement>(null);
  const displayAgent = agentForList(sub);
  const subStatusCls = sub.attention ? "att" : sub.state === "running" ? "run" : sub.state === "failed" ? "err" : "";
  const subRole = sub.nativeSubagent?.role?.trim() || null;

  const longPress = useLongPress({
    onLongPress: ({ x, y }) => {
      const el = rowRef.current;
      if (!el) return;
      api.overlays.menu(el, agentMenuItems(api, sub, { surface: "hub" }), { point: { x, y } });
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
  });

  return (
    <button
      ref={rowRef}
      type="button"
      className="mob-subagent-row"
      data-mobile-agent-id={sub.id}
      data-native-subagent={sub.nativeSubagent ? "true" : undefined}
      data-pressing={longPress.pressing ? "true" : undefined}
      onPointerDown={(e) => {
        if (!sub.archived && e.button === 0 && !api.host.getState().conversations[sub.id]) {
          void api.host.loadConversation(sub.id, {
            silent: true,
            prefetch: true,
            intent: "commit",
          });
        }
        longPress.onPointerDown(e);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onContextMenu={(e) => {
        e.preventDefault();
        api.overlays.menu(e.currentTarget, agentMenuItems(api, sub, { surface: "hub" }), {
          point: { x: e.clientX, y: e.clientY },
        });
      }}
      onClick={() => {
        triggerHaptic(api.platform, api.ui, "selection");
        if (!sub.archived) void api.host.loadConversation(sub.id, { silent: true, reuseCurrent: true });
        api.openTab(agentKey(sub.id), { dest: "workbench" });
      }}
    >
      <span className="mob-subagent-mark">
        <AgentMark agent={displayAgent} label={label.mark(displayAgent)} stateLabel={label.state(displayAgent)} />
      </span>
      <span className="mob-subagent-copy">
        <span className="mob-subagent-title ell">{sub.title}</span>
        {subRole && subRole.toLowerCase() !== sub.title.trim().toLowerCase() ? (
          <span className="mob-subagent-role mono">{subRole}</span>
        ) : null}
      </span>
      <span className={`mob-pill ${subStatusCls}`}>{label.state(displayAgent)}</span>
      <Icon name="chev" cls="xs" />
    </button>
  );
}

const EMPTY_SUB_AGENTS: readonly Agent[] = [];

/** Compact 1-tap Approve / Deny action bar rendered directly inside attention-waiting Mobile Hub cards. */
const MobileQuickApprovalBar = memo(function MobileQuickApprovalBar({
  agentId,
  wsConn,
}: {
  agentId: string;
  wsConn: ConnectionStatus;
}) {
  const api = useShell();
  const t = useT();
  const hasSnapshotPreviewSupport = useHostTree((s) => s.pendingPreviews !== undefined);
  const preview = useHostTree((s) => s.pendingPreviews?.[agentId]);
  const conv = useConversation(hasSnapshotPreviewSupport ? null : agentId);
  const queuedAnswers = useOutboxAnswersForAgent(agentId);
  const [busyOptId, setBusyOptId] = useState<string | null>(null);
  const requestedRef = useRef(false);

  useEffect(() => {
    // Only fall back to fetching the conversation when talking to a legacy Host that omitted `pendingPreviews`.
    if (preview || conv || hasSnapshotPreviewSupport || wsConn !== "live" || requestedRef.current) return;
    requestedRef.current = true;
    void api.host.loadConversation(agentId, { silent: true });
  }, [agentId, api.host, conv, hasSnapshotPreviewSupport, preview, wsConn]);

  const pending = useMemo(() => {
    if (preview?.kind === "permission_request") return preview;
    const items = conv?.items;
    if (!items?.length) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "permission_request" && it.status === "pending") return it;
    }
    return null;
  }, [conv?.items, preview]);

  const riskView = useMemo(
    () =>
      pending ? (pending.riskView ?? classifyApprovalRisk({ title: pending.title, detail: pending.detail })) : null,
    [pending],
  );

  if (!pending || !riskView || pending.options.length === 0) return null;

  const queuedAnswer = queuedAnswers.find((a) => a.requestId === pending.requestId);

  const summaryText = pendingApprovalText(pending, t, riskView);

  const allowOpt =
    pending.options.find((o) => o.kind === "allow_once") ??
    pending.options.find((o) => o.kind === "allow_always") ??
    pending.options.find((o) => !o.kind.startsWith("reject"));
  const rejectOpt =
    pending.options.find((o) => o.kind === "reject_once") ?? pending.options.find((o) => o.kind === "reject_always");
  const quickOpts = [allowOpt, rejectOpt].filter((o): o is NonNullable<typeof o> => Boolean(o));
  const displayOpts = quickOpts.length > 0 ? quickOpts : pending.options.slice(0, 2);

  const answer = (optionId: string, optionLabel: string, isReject: boolean) => {
    if (busyOptId !== null) return;
    triggerHaptic(api.platform, api.ui, isReject ? "light" : "medium");
    const payload = { kind: "permission" as const, optionId };
    const scopeKey = answerScope(api.host, agentId);
    if (wsConn !== "live" || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      outboxStore.getState().enqueueAnswer({
        scopeKey,
        agentId,
        requestId: pending.requestId,
        answer: payload,
        summaryLabel: optionLabel,
      });
      api.overlays.toast(t("outbox.queuedToast"), { kind: "info" });
      return;
    }
    const commandId = newCommandId();
    setBusyOptId(optionId);
    void answerRequest(
      api,
      {
        agentId,
        requestId: pending.requestId,
        answer: payload,
      },
      optionLabel,
      commandId,
    )
      .then((res) => {
        if (!api.platform.desktop?.windows && res.receipt === null && res.error) {
          // Transient Tailscale/mobile disconnect mid-tap: preserve tap in idempotent offline queue.
          outboxStore.getState().enqueueAnswer({
            scopeKey,
            receiptOnly: true,
            id: commandId,
            agentId,
            requestId: pending.requestId,
            answer: payload,
            summaryLabel: optionLabel,
          });
          api.overlays.toast(t("outbox.queuedToast"), { kind: "info" });
          return;
        }
        if (res.error) api.overlays.toast(res.error, { kind: "err" });
      })
      .finally(() => {
        setBusyOptId((cur) => (cur === optionId ? null : cur));
      });
  };

  return (
    <div className="mob-quick-approval" data-risk={riskView.riskTier}>
      <div className="mob-quick-approval-summary">
        <span className="mob-quick-approval-dot" aria-hidden="true" />
        <span className="ell">{summaryText}</span>
      </div>
      {queuedAnswer ? (
        <div className="mob-quick-approval-queued">
          <span className="ell">
            {queuedAnswer.summaryLabel} · {t("outbox.banner")}
          </span>
          <button
            type="button"
            className="mob-quick-approval-cancel"
            onClick={(e) => {
              e.stopPropagation();
              outboxStore.getState().removeAnswer(agentId, queuedAnswer.id);
            }}
          >
            {t("outbox.cancel")}
          </button>
        </div>
      ) : (
        <div className="mob-quick-approval-acts">
          {displayOpts.map((opt) => {
            const presented = localizePermissionOption(opt, t);
            const isReject = opt.kind.startsWith("reject");
            const isPrimary = !isReject && opt === allowOpt;
            const busy = busyOptId === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`mob-quick-approval-btn${isPrimary ? " is-primary" : ""}${isReject ? " is-reject" : ""}`}
                disabled={busyOptId !== null}
                aria-busy={busy || undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  answer(opt.id, presented.label, isReject);
                }}
              >
                <span className="ell">{presented.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});

/** Compact 1-tap single-select Question bar rendered directly inside question-waiting Mobile Hub cards. */
const MobileQuickQuestionBar = memo(function MobileQuickQuestionBar({
  agentId,
  wsConn,
}: {
  agentId: string;
  wsConn: ConnectionStatus;
}) {
  const api = useShell();
  const t = useT();
  const hasSnapshotPreviewSupport = useHostTree((s) => s.pendingPreviews !== undefined);
  const preview = useHostTree((s) => s.pendingPreviews?.[agentId]);
  const conv = useConversation(hasSnapshotPreviewSupport ? null : agentId);
  const queuedAnswers = useOutboxAnswersForAgent(agentId);
  const [busyChoice, setBusyChoice] = useState<{ label: string | null } | null>(null);
  const connected = useOnlineStatus() && wsConn === "live";
  const requestedRef = useRef(false);

  useEffect(() => {
    if (preview || conv || hasSnapshotPreviewSupport || wsConn !== "live" || requestedRef.current) return;
    requestedRef.current = true;
    void api.host.loadConversation(agentId, { silent: true });
  }, [agentId, api.host, conv, hasSnapshotPreviewSupport, preview, wsConn]);

  const pending = useMemo(() => {
    if (preview?.kind === "question") return preview;
    const items = conv?.items;
    if (!items?.length) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "question" && it.status === "pending" && isBlockingQuestion(it)) return it;
    }
    return null;
  }, [conv?.items, preview]);

  if (!pending || pending.questions.length !== 1) return null;
  const spec = pending.questions[0];
  if (
    !spec ||
    spec.multiSelect ||
    (spec.fieldKind && spec.fieldKind !== "choice") ||
    spec.options.length === 0 ||
    spec.options.length > 4
  ) {
    return null;
  }

  const queuedAnswer = queuedAnswers.find((a) => a.requestId === pending.requestId);

  const answerChoice = (label: string | null) => {
    if (busyChoice || (label === null && (!pending.skipPolicy || !connected))) return;
    triggerHaptic(api.platform, api.ui, "medium");
    const payload = { kind: "question" as const, answers: label === null ? null : { [spec.id]: [label] } };
    const scopeKey = answerScope(api.host, agentId);
    if (label !== null && !connected) {
      outboxStore.getState().enqueueAnswer({
        scopeKey,
        agentId,
        requestId: pending.requestId,
        answer: payload,
        summaryLabel: label,
      });
      api.overlays.toast(t("outbox.queuedToast"), { kind: "info" });
      return;
    }
    const commandId = newCommandId();
    setBusyChoice({ label });
    void answerRequest(
      api,
      {
        agentId,
        requestId: pending.requestId,
        answer: payload,
      },
      label ?? t("question.title"),
      commandId,
    )
      .then((res) => {
        if (!api.platform.desktop?.windows && label !== null && res.receipt === null && res.error) {
          outboxStore.getState().enqueueAnswer({
            scopeKey,
            receiptOnly: true,
            id: commandId,
            agentId,
            requestId: pending.requestId,
            answer: payload,
            summaryLabel: label,
          });
          api.overlays.toast(t("outbox.queuedToast"), { kind: "info" });
          return;
        }
        if (res.error) api.overlays.toast(res.error, { kind: "err" });
      })
      .finally(() => {
        setBusyChoice(null);
      });
  };

  const summary = spec.prompt.replace(/\s+/g, " ").trim() || spec.header?.trim() || "";

  return (
    <div className="mob-quick-approval" data-risk="question">
      {summary || pending.skipPolicy ? (
        <div className="mob-quick-approval-summary">
          <span className="mob-quick-approval-dot" aria-hidden="true" />
          <span className="ell">{summary}</span>
          {pending.skipPolicy && !queuedAnswer ? (
            <button
              type="button"
              className="mob-quick-question-skip"
              disabled={!!busyChoice || !connected}
              aria-busy={busyChoice?.label === null || undefined}
              onClick={(e) => {
                e.stopPropagation();
                answerChoice(null);
              }}
            >
              {busyChoice?.label === null ? <span className="spin" /> : null}
              {t("question.skip")}
            </button>
          ) : null}
        </div>
      ) : null}
      {queuedAnswer ? (
        <div className="mob-quick-approval-queued">
          <span className="ell">
            {queuedAnswer.summaryLabel} · {t("outbox.banner")}
          </span>
          <button
            type="button"
            className="mob-quick-approval-cancel"
            onClick={(e) => {
              e.stopPropagation();
              outboxStore.getState().removeAnswer(agentId, queuedAnswer.id);
            }}
          >
            {t("outbox.cancel")}
          </button>
        </div>
      ) : (
        <div className={`mob-quick-approval-acts${spec.options.length > 2 ? " is-wrap" : ""}`}>
          {spec.options.map((opt, idx) => {
            const busy = busyChoice?.label === opt.label;
            return (
              <button
                key={opt.label}
                type="button"
                className={`mob-quick-approval-btn${idx === 0 ? " is-primary" : ""}`}
                disabled={!!busyChoice}
                aria-busy={busy || undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  answerChoice(opt.label);
                }}
              >
                <span className="ell">{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});

const MobileAgentCard = memo(function MobileAgentCard({
  agent,
  ws,
  wsName,
  wsBranch,
  wsSource,
  wsConn,
  subAgents,
  ownedSessions,
  hostName,
  label,
}: {
  agent: Agent;
  ws: Workspace | undefined;
  wsName: string | null;
  wsBranch: string | null;
  wsSource: HostSourceSummary | undefined;
  wsConn: ConnectionStatus;
  subAgents: readonly Agent[];
  ownedSessions?: readonly RuntimeSessionView[] | undefined;
  hostName: string | null;
  label: ReturnType<typeof useAgentLabel>;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const cardRef = useRef<HTMLDivElement>(null);
  const hasRunningSub = subAgents.some((sub) => sub.state === "running" || sub.attention !== null);
  const [subsOpen, setSubsOpen] = useState(hasRunningSub);
  const currentSub = useUi((state) => (subAgents.length ? activeGroupKey(api.group(state, "workbench")) : null));
  const subAgentCount = subAgents.length;
  const hostStatus = wsSource?.enabled ? wsConn : "offline";
  const displayAgent = agentForList(agent);
  const statusCls = agent.attention ? "att" : agent.state === "running" ? "run" : agent.state === "failed" ? "err" : "";

  const longPress = useTouchDragLongPress({
    dragToward: "right",
    getDragPayload: () => ({
      tabKey: agentKey(agent.id),
      title: agent.title,
      fromPaneId: null,
      mention: parseTabKeyMention(agentKey(agent.id), api.host.getState()),
      origin: "hub",
    }),
    onLongPress: ({ x, y }) => {
      const el = cardRef.current;
      if (!el) return;
      api.overlays.menu(el, agentMenuItems(api, agent, { surface: "hub" }), { point: { x, y } });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  const archiveWhy = useHostTree((s) => archiveBlockReason(t, agent, s));
  const rightActions = useMemo<SwipeAction[]>(
    () => [
      {
        id: "pin",
        label: agent.pinned ? t("agent.unpin") : t("agent.pin"),
        icon: "pin",
        tone: "accent",
        onTrigger: () => {
          triggerHaptic(api.platform, api.ui, "selection");
          void runCommand(api.host, "agent.pin", { agentId: agent.id, pinned: !agent.pinned }).then(
            (r) => r.error && api.overlays.toast(r.error, { kind: "err" }),
          );
        },
      },
      {
        id: "archive",
        label: agent.archived ? t("agent.restore") : t("agent.archive"),
        icon: agent.archived ? "reset" : "archive",
        tone: agent.archived ? "neutral" : "danger",
        disabled: Boolean(archiveWhy),
        onTrigger: () => {
          triggerHaptic(api.platform, api.ui, agent.archived ? "light" : "warning");
          void toggleArchive(api, agent);
        },
      },
    ],
    [agent, api, archiveWhy, t],
  );

  return (
    <SwipeableRow
      id={`mob-agent:${agent.id}`}
      rightActions={rightActions}
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: long-press & context-menu wrapper around interactive card buttons */}
      <div
        ref={cardRef}
        className={`mob-agent-card${subAgentCount > 0 ? " has-subs" : ""}`}
        data-mobile-agent-id={agent.id}
        data-state={displayAgent.state}
        data-attention={agent.attention ? "true" : undefined}
        data-touch-drag=""
        data-pressing={longPress.pressing ? "true" : undefined}
        data-drag-armed={longPress.dragArmed ? "true" : undefined}
        onPointerDown={(e) => {
          if (
            (e.target as Element | null)?.closest(
              ".mob-host-retry, .mob-agent-acts, .mob-agent-more, .mob-quick-approval, .mob-subagents-toggle, .mob-subagents-list",
            )
          ) {
            return;
          }
          longPress.onPointerDown(e);
        }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={(e) => {
          e.preventDefault();
          api.overlays.menu(e.currentTarget, agentMenuItems(api, agent, { surface: "hub" }), {
            point: { x: e.clientX, y: e.clientY },
          });
        }}
      >
        <div className="mob-agent-card-head">
          <button
            type="button"
            className="mob-agent-main"
            onPointerDown={(e) => {
              if (!agent.archived && e.button === 0 && !api.host.getState().conversations[agent.id]) {
                void api.host.loadConversation(agent.id, {
                  silent: true,
                  prefetch: true,
                  intent: "commit",
                });
              }
            }}
            onClick={() => {
              if (!agent.archived) void api.host.loadConversation(agent.id, { silent: true, reuseCurrent: true });
              api.openTab(agentKey(agent.id), { dest: "workbench" });
            }}
          >
            <span className="mob-agent-mark">
              <AgentMark agent={displayAgent} label={label.mark(displayAgent)} stateLabel={label.state(displayAgent)} />
            </span>
            <span className="mob-agent-copy">
              <span className="mob-agent-top">
                <b className="mob-agent-title">
                  {agent.pinned ? <Icon name="pin" cls="xs" /> : null}
                  <span>{agent.title}</span>
                </b>
                <time className="num">{formatRelativeShort(agent.updatedAt, locale)}</time>
              </span>
              <span className="mob-agent-meta">
                <span className={`mob-pill ${statusCls}`}>{label.state(displayAgent)}</span>
                {ownedSessions && ownedSessions.length > 0
                  ? (() => {
                      const sum = summarizeOwnedSessions(ownedSessions);
                      const toneCls = sum.error ? " is-err" : sum.attention ? " is-att" : "";
                      return (
                        <span className={`mob-agent-sess-badges${toneCls}`}>
                          {sum.terminals > 0 ? (
                            <span className="mob-agent-sess-badge num">
                              <Icon name="term" cls="xs" />
                              <span>{sum.terminals}</span>
                            </span>
                          ) : null}
                          {sum.browsers > 0 ? (
                            <span className="mob-agent-sess-badge num">
                              <Icon name="globe" cls="xs" />
                              <span>{sum.browsers}</span>
                            </span>
                          ) : null}
                          {sum.computers > 0 ? (
                            <span className="mob-agent-sess-badge num">
                              <Icon name="monitor" cls="xs" />
                              <span>{sum.computers}</span>
                            </span>
                          ) : null}
                        </span>
                      );
                    })()
                  : null}
                {hostName ? <MobileHostLabel name={hostName} status={hostStatus} /> : null}
                {wsName ? (
                  <span className="mob-ws-cap ell">
                    {ws ? <WorkspaceAvatar workspace={ws} size="xs" /> : null}
                    <span className="ell">
                      {wsName}
                      {wsBranch ? ` · ${wsBranch}` : ""}
                    </span>
                  </span>
                ) : null}
              </span>
            </span>
          </button>
          {hostName && wsSource && hostStatus !== "live" ? <MobileHostRetry source={wsSource} name={hostName} /> : null}
        </div>

        {agent.attention === "approval" && !agent.archived ? (
          <MobileQuickApprovalBar agentId={agent.id} wsConn={wsConn} />
        ) : agent.attention === "question" && !agent.archived ? (
          <MobileQuickQuestionBar agentId={agent.id} wsConn={wsConn} />
        ) : null}

        {subAgentCount > 0 ? (
          <div className="mob-subagents-wrap">
            <button
              type="button"
              className="mob-subagents-toggle"
              aria-expanded={subsOpen}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                setSubsOpen((v) => !v);
              }}
            >
              <Icon name="child" cls="xs" />
              <span>{t("mobile.subAgents", { n: subAgentCount })}</span>
              {hasRunningSub ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
              <span className="mob-subagents-sp" />
              <Icon name="chev" cls={`xs mob-subagents-chv${subsOpen ? " open" : ""}`} />
            </button>
            <Collapsible open={subsOpen}>
              <div className="mob-subagents-list">
                <SubagentList
                  agents={subAgents}
                  keepVisible={(sub) => agentKey(sub.id) === currentSub}
                  renderAgent={(sub) => <MobileSubAgentRow key={sub.id} sub={sub} label={label} />}
                />
              </div>
            </Collapsible>
          </div>
        ) : null}
      </div>
    </SwipeableRow>
  );
});

function MobileConnectionBanner({ hasLocalView, pending = null }: { hasLocalView: boolean; pending?: ReactNode }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const conn = useConnectionOverview();
  const [busy, setBusy] = useState(false);

  const { phase, isBusy, isDegraded, graceElapsed, manualRetrying, displayName, statusText, lastSyncedAt, localCtrl } =
    conn;
  if (!isDegraded) return null;
  if (phase === "local_starting") return pending;
  if (hasLocalView && (phase === "connecting" || phase === "reconnecting" || phase === "device_offline")) {
    return null;
  }
  if ((phase === "connecting" || phase === "reconnecting") && !graceElapsed && !manualRetrying) return pending;

  const storageIssue =
    phase === "local_failed" ? localCtrl.status?.operation?.steps.find((step) => step.failure)?.failure : undefined;
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const canScanQr = typeof api.platform.device?.scanQrCode === "function";
  const guidance = buildConnectionGuidance(conn, api.platform.kind, canPairRemote, t);

  const title =
    phase === "connecting" || phase === "reconnecting"
      ? `${displayName} · ${statusText}`
      : phase === "local_stopped" || phase === "local_blocked" || phase === "local_failed"
        ? `${displayName} · ${statusText}`
        : (guidance?.title ?? `${displayName} · ${statusText}`);

  const cachedFreshness =
    hasLocalView && phase === "unreachable" && lastSyncedAt
      ? t("conn.cachedFreshness", { age: formatRelativeShort(lastSyncedAt, locale) })
      : null;
  const subtitle =
    cachedFreshness ??
    (phase === "connecting" || phase === "reconnecting" ? t("conn.viewDetails") : (guidance?.body ?? statusText));

  const runRetry = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await conn.retry();
    } finally {
      setBusy(false);
    }
  };

  const runConnectPaused = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await conn.connectPausedHosts();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mob-conn-banner" data-phase={phase} data-conn={conn.dotState} role="status" aria-live="polite">
      <button
        type="button"
        className="mob-conn-banner-main"
        aria-haspopup="dialog"
        onClick={(e) => {
          triggerHaptic(api.platform, api.ui, "selection");
          openConnectionPopover(api, e.currentTarget);
        }}
      >
        <span className="mob-conn-banner-ic" aria-hidden="true">
          {isBusy ? (
            <span className="spin" />
          ) : (
            <span className="host-chip-dot" data-conn={conn.dotState} data-phase={phase} />
          )}
        </span>
        <span className="mob-conn-banner-copy">
          <b className="ell">{storageIssue ? displayName : title}</b>
          <small>
            {storageIssue ? t(storageIssue === "storage_full" ? "host.noSpace" : "host.checkData") : subtitle}
          </small>
        </span>
      </button>
      <div className="mob-conn-banner-act">
        {storageIssue ? (
          <button type="button" className="btn xs primary" onClick={() => api.openSettings("host")}>
            {t("host.spaceHelp")}
          </button>
        ) : guidance?.primaryAction === "pair" && canPairRemote ? (
          <button
            type="button"
            className="btn xs primary"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
            }}
          >
            <Icon name={canScanQr ? "camera" : "plus"} cls="xs" />
            <span>{t(phase === "unauthorized" ? "conn.repairHost" : "conn.connectHost")}</span>
          </button>
        ) : guidance?.primaryAction === "connect_paused" && api.host.directory ? (
          <button
            type="button"
            className="btn xs primary"
            disabled={busy}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              void runConnectPaused();
            }}
          >
            {busy ? <span className="spin" /> : null}
            <span>{t("conn.connectNow")}</span>
          </button>
        ) : phase === "local_blocked" && localCtrl.canRecover && localCtrl.diagnostics?.recoveryOptions[0] ? (
          <button
            type="button"
            className="btn xs primary"
            disabled={localCtrl.recovering}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              const primaryOpt = localCtrl.diagnostics?.recoveryOptions[0];
              if (primaryOpt) {
                void localCtrl.recoverNow({
                  strategy: primaryOpt.strategy,
                  ...(primaryOpt.port !== undefined ? { port: primaryOpt.port } : {}),
                  ...(primaryOpt.targetPid !== undefined ? { expectedPid: primaryOpt.targetPid } : {}),
                });
              }
            }}
          >
            {localCtrl.recovering ? <span className="spin" /> : <Icon name="wrench" cls="xs" />}
            <span>
              {localCtrl.recovering
                ? t("host.diag.recovering")
                : localCtrl.diagnostics.recoveryOptions[0].strategy === "switch_port" &&
                    localCtrl.diagnostics.recoveryOptions[0].port
                  ? t("host.diag.switchPort", { port: localCtrl.diagnostics.recoveryOptions[0].port })
                  : t("host.diag.resetAndStart")}
            </span>
          </button>
        ) : guidance?.primaryAction === "start_local" && localCtrl.canStart ? (
          <button
            type="button"
            className="btn xs primary"
            disabled={localCtrl.starting}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              void localCtrl.startNow();
            }}
          >
            {localCtrl.starting ? <span className="spin" /> : <Icon name="play" cls="xs" />}
            <span>{t(localCtrl.starting ? "host.quickStarting" : "host.quickStartShort")}</span>
          </button>
        ) : guidance?.primaryAction === "retry" || busy ? (
          <button
            type="button"
            className="btn xs ghost"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              void runRetry();
            }}
          >
            {busy ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{t(busy ? "conn.retrying" : "common.retry")}</span>
          </button>
        ) : (
          <Icon name="chev" cls="xs" />
        )}
      </div>
    </div>
  );
}

function MobileWorkbenchHub({ peeking = false }: { peeking?: boolean }) {
  const api = useShell();
  const t = useT();
  const label = useAgentLabel();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useStableAgents();
  const terminals = useHostTree((s) => s.terminals);
  const browserSessions = useHostTree((s) => s.browserSessions);
  const computerSessions = useHostTree((s) => s.computerSessions);
  const assignments = useHostTree((s) => s.assignments);
  const hostSourceCount = useHostTree((s) => s.hostSources?.length ?? 0);
  const conn = useConnectionOverview();
  const status = useUi((s) => s.wbStatus);
  const sort = useUi((s) => s.wbSort);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);
  const showArchived = useUi((s) => s.showArchived);
  const mobileScopeAll = useUi((s) => s.mobileScopeAll);
  const wsId = useUi((s) => s.ws);
  const onboarded = useUi((s) => s.onboarded);
  const welcomeDismissed = useUi((s) => Boolean(s.seenHints["mobile.welcomeBanner"]));
  const rightSheet = useUi((s) => s.rightSheet);

  const assignmentsByFromAgent = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const asgn of assignments ?? []) {
      if (asgn.status === "cancelled" || !asgn.toAgent?.agentId) continue;
      const fromId = asgn.fromAgent.agentId;
      let list = map.get(fromId);
      if (!list) {
        list = [];
        map.set(fromId, list);
      }
      list.push(asgn.toAgent.agentId);
    }
    return map;
  }, [assignments]);

  const activeWsId = wsId ?? workspaces.find((w) => !w.archived)?.id ?? null;
  const targetWsId = mobileScopeAll ? null : activeWsId;
  const wsById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const projById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const activeWs = activeWsId ? wsById.get(activeWsId) : undefined;
  const activeProj = activeWs ? projById.get(activeWs.projectId) : undefined;
  const labels = useHostLabels();
  const projectName =
    labels.personal(activeProj, activeWs && api.host.directory?.sourceForWorkspace(activeWs.id)) ?? activeProj?.name;

  const hubSessions = useMemo<RuntimeSessionView[]>(() => {
    if (mobileScopeAll || !activeWsId) {
      return collectAllRuntimeSessions({ terminals, browserSessions, computerSessions }, t);
    }
    return collectWorkspaceRuntimeSessions({ terminals, browserSessions, computerSessions }, activeWsId, t);
  }, [activeWsId, browserSessions, computerSessions, mobileScopeAll, t, terminals]);

  const openHubSession = useCallback(
    (sess: RuntimeSessionView) => {
      triggerHaptic(api.platform, api.ui, "selection");
      if (sess.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
        api.openTab(termKey(existingLocal ?? sess.id), { dest: "workbench" });
        return;
      }
      api.openTab(sess.tabKey, { dest: "workbench" });
    },
    [api],
  );

  const openHubSessionMenu = useCallback(
    (anchor: HTMLElement, sess: RuntimeSessionView) => {
      triggerHaptic(api.platform, api.ui, "medium");
      if (sess.kind === "terminal") {
        const uiTerms = api.ui.getState().terms;
        const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
        api.overlays.menu(anchor, terminalMenuItems(api, existingLocal ?? sess.id, { surface: "sidebar" }));
        return;
      }
      if (sess.kind === "browser" && sess.browser) {
        api.overlays.menu(anchor, browserSessionMenuItems(api, sess.browser, { surface: "sidebar" }));
        return;
      }
      if (sess.kind === "computer" && sess.computer) {
        api.overlays.menu(anchor, computerSessionMenuItems(api, sess.computer, { surface: "sidebar" }));
      }
    },
    [api],
  );

  const railWorkspaces = useMemo(() => {
    const nonCompanion = workspaces.filter((w) => !w.archived && w.role !== "companion");
    return sortProjects(projects, sidebarOrder.projects).flatMap((p) =>
      orderWorkspacesAsFamilies(workspacesOf(p.id, nonCompanion, sidebarOrder.workspaces[p.id])).map((item) => item.ws),
    );
  }, [projects, workspaces, sidebarOrder.projects, sidebarOrder.workspaces]);

  const displayWorktrees = useMemo(() => sidebarAgentWorktrees(agents, workspaces), [agents, workspaces]);
  const attentionWsIds = useMemo(() => {
    const set = new Set<string>();
    for (const a of agents) {
      if (!a.archived && agentStatusFilter(a) === "needs") set.add(displayWorktrees.get(a.id) ?? a.workspaceId);
    }
    return set;
  }, [agents, displayWorktrees]);

  const scopedAgents = useMemo(() => {
    const allowedWs = new Set(
      workspaces
        .filter((w) => !w.archived && w.role !== "companion" && (mobileScopeAll || w.id === activeWsId))
        .map((w) => w.id),
    );
    return agents.filter((a) => allowedWs.has(displayWorktrees.get(a.id) ?? a.workspaceId));
  }, [agents, workspaces, mobileScopeAll, activeWsId, displayWorktrees]);

  const { timestamps: recentTimestamps, flush: flushRecentSort } = useSettledRecentTimestamps(
    scopedAgents,
    sort === "recent" || sort === "attention",
  );

  const allAgentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const idx = useMemo(
    () => indexAgents(scopedAgents, sort, sidebarOrder.agents, recentTimestamps, assignments, displayWorktrees),
    [scopedAgents, sort, sidebarOrder.agents, recentTimestamps, assignments, displayWorktrees],
  );
  const rootAgents = useMemo(() => {
    const entries = [...idx.roots.entries()];
    if (sort === "manual") {
      const wsRank = new Map(railWorkspaces.map((w, i) => [w.id, i]));
      entries.sort(
        ([a], [b]) => (wsRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (wsRank.get(b) ?? Number.MAX_SAFE_INTEGER),
      );
    }
    const allRoots = entries.flatMap(([, list]) => list.filter((a) => showArchived || !a.archived));
    if (sort !== "manual") allRoots.sort((a, b) => compareAgents(a, b, sort, undefined, recentTimestamps));
    return allRoots;
  }, [idx, sort, railWorkspaces, recentTimestamps, showArchived]);

  const displayRootAgents = useMemo(() => {
    if (!mobileScopeAll || !assignments?.length) return rootAgents;
    const visibleRootIds = new Set(rootAgents.map((a) => a.id));
    const nestedCrossIds = new Set<string>();
    for (const asgn of assignments) {
      if (asgn.scope === "same-workspace" || asgn.status === "cancelled") continue;
      const fromId = asgn.fromAgent.agentId;
      const toId = asgn.toAgent?.agentId;
      if (!toId || toId === fromId || !visibleRootIds.has(fromId) || !visibleRootIds.has(toId)) continue;
      nestedCrossIds.add(toId);
    }
    if (!nestedCrossIds.size) return rootAgents;
    return rootAgents.filter((a) => !nestedCrossIds.has(a.id));
  }, [assignments, mobileScopeAll, rootAgents]);

  const { allCount, byStatus } = useMemo(() => {
    const byStatus: Record<Exclude<StatusFilter, "all">, Agent[]> = { needs: [], progress: [], done: [] };
    for (const agent of displayRootAgents) {
      const filter = agentStatusFilter(agent);
      if (filter) byStatus[filter].push(agent);
    }
    return { allCount: displayRootAgents.length, byStatus };
  }, [displayRootAgents]);

  const visible = status === "all" ? displayRootAgents : byStatus[status];

  const filters: { id: StatusFilter; label: string; count: number; att?: boolean }[] = [
    { id: "all", label: t("wb.status.all"), count: allCount },
    { id: "needs", label: t("wb.status.needs"), count: byStatus.needs.length, att: byStatus.needs.length > 0 },
    { id: "progress", label: t("wb.status.progress"), count: byStatus.progress.length },
    { id: "done", label: t("wb.status.done"), count: byStatus.done.length },
  ];

  const isNoHostEmpty = conn.phase === "no_host" && rootAgents.length === 0;
  const isDemoActive = Boolean(api.platform.demoMode?.active);
  const showWelcomeBanner = !onboarded && !welcomeDismissed && !isNoHostEmpty && !isDemoActive;
  const showFab = !isNoHostEmpty && (workspaces.length > 0 || !conn.isDegraded);

  // Mobile has no hover lead time. Warm the first four likely conversations after the Hub settles so
  // the next tap can reuse a tail while the user is still scanning the list. The store bounds the
  // speculative queue and the Client marks these reads P3, allowing an actual tap to win the slot.
  const hubScrollRef = useRef<HTMLDivElement | null>(null);
  const mobileWarmupRef = useRef<{ key: string; ids: readonly string[] } | null>(null);
  const prefetchMobileConversation = useCallback(
    (agentId: string) => {
      if (peeking || conn.phase !== "live" || document.visibilityState === "hidden") return;
      const agent = allAgentsById.get(agentId);
      if (!agent || agent.archived) return;
      void api.host.loadConversation(agentId, { silent: true, prefetch: true, intent: "hover" });
    },
    [allAgentsById, api.host, conn.phase, peeking],
  );
  useEffect(() => {
    if (peeking || conn.phase !== "live" || visible.length === 0) return;
    const candidates = visible
      .filter((agent) => !agent.archived)
      .slice(0, 4)
      .map((agent) => agent.id);
    if (candidates.length === 0) return;
    const key = `${activeWsId ?? "*"}|${candidates.join(",")}`;
    if (mobileWarmupRef.current?.key === key) return;
    mobileWarmupRef.current = { key, ids: candidates };
    let started = false;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (document.visibilityState === "hidden") return;
      const requestIdle = (
        globalThis as {
          requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
          cancelIdleCallback?: (id: number) => void;
        }
      ).requestIdleCallback;
      if (typeof requestIdle === "function") {
        idleId = requestIdle(
          () => {
            idleId = null;
            started = true;
            for (const agentId of candidates) prefetchMobileConversation(agentId);
          },
          { timeout: 900 },
        );
      } else {
        started = true;
        for (const agentId of candidates) prefetchMobileConversation(agentId);
      }
    }, 240);
    let idleId: number | null = null;
    return () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (idleId !== null) {
        (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId);
        idleId = null;
      }
      if (!started && mobileWarmupRef.current?.key === key) mobileWarmupRef.current = null;
    };
  }, [activeWsId, conn.phase, peeking, prefetchMobileConversation, visible]);

  // Keep a rolling warm window while the user scrolls through a long Hub. A generous
  // root margin gives the remote read time to finish before a card reaches the thumb
  // zone, while the store's bounded P3 queue prevents this from becoming a list-wide
  // fan-out.
  useEffect(() => {
    if (
      peeking ||
      conn.phase !== "live" ||
      visible.length === 0 ||
      !hubScrollRef.current ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const root = hubScrollRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        if (document.visibilityState === "hidden") return;
        const warmupIds = new Set(mobileWarmupRef.current?.ids ?? []);
        const nearby = entries
          .filter(
            (entry) =>
              entry.isIntersecting && !warmupIds.has((entry.target as HTMLElement).dataset.mobileAgentId ?? ""),
          )
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
          .slice(0, 2);
        for (const entry of nearby) {
          const agentId = (entry.target as HTMLElement).dataset.mobileAgentId;
          if (agentId) prefetchMobileConversation(agentId);
        }
      },
      { root, rootMargin: "420px 0px" },
    );
    for (const card of root.querySelectorAll<HTMLElement>("[data-mobile-agent-id]")) observer.observe(card);
    return () => observer.disconnect();
  }, [conn.phase, peeking, prefetchMobileConversation, visible]);

  const refreshHub = useCallback(async () => {
    if (conn.phase === "no_host") return;
    await conn.retry();
  }, [conn]);

  const subAgentsByAgent = useMemo(() => {
    const result = new Map<string, readonly Agent[]>();
    if (status !== "all") return result;
    for (const agent of visible) {
      const directKids = visibleKids(idx, agent.id, showArchived);
      const assignedIds = assignmentsByFromAgent.get(agent.id);
      if (directKids.length === 0 && !assignedIds) {
        result.set(agent.id, EMPTY_SUB_AGENTS);
        continue;
      }
      const subAgentMap = new Map<string, Agent>();
      const collectDescendants = (parentId: string) => {
        for (const k of visibleKids(idx, parentId, showArchived)) {
          if (!subAgentMap.has(k.id)) {
            subAgentMap.set(k.id, k);
            collectDescendants(k.id);
          }
        }
      };
      collectDescendants(agent.id);
      if (assignedIds) {
        for (const targetId of assignedIds) {
          const target = allAgentsById.get(targetId);
          if (target && (showArchived || !target.archived) && !subAgentMap.has(target.id)) {
            subAgentMap.set(target.id, target);
          }
        }
      }
      result.set(agent.id, subAgentMap.size > 0 ? [...subAgentMap.values()] : EMPTY_SUB_AGENTS);
    }
    return result;
  }, [status, visible, idx, showArchived, assignmentsByFromAgent, allAgentsById]);

  return (
    <section
      className="mob-hub"
      aria-label={t("rail.workbench")}
      aria-hidden={peeking ? true : undefined}
      inert={peeking ? true : undefined}
    >
      <PullToRefresh
        className="mob-hub-scroll"
        scrollRef={hubScrollRef}
        onRefresh={refreshHub}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {isDemoActive ? (
            <section className="mob-welcome-banner" data-demo-banner="true" aria-label={t("remoteStart.demoBanner")}>
              <span className="coach-hint-ic" aria-hidden="true">
                <Icon name="sparkles" cls="xs" />
              </span>
              <span className="mob-welcome-text">{t("remoteStart.demoBanner")}</span>
              <button
                type="button"
                className="btn xs primary"
                data-act="demo-exit"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  api.platform.demoMode?.exit();
                }}
              >
                {t("remoteStart.demoConnectCta")}
              </button>
            </section>
          ) : null}
          {showWelcomeBanner ? (
            <section className="mob-welcome-banner" aria-label={t("ob.triggerLabel")}>
              <span className="coach-hint-ic" aria-hidden="true">
                <Icon name="sparkles" cls="xs" />
              </span>
              <span className="mob-welcome-banner-copy">{t("mob.welcomeBanner")}</span>
              <div className="mob-welcome-banner-acts">
                <button
                  type="button"
                  className="btn xs primary"
                  data-act="open-onboarding"
                  onClick={() => api.openOnboarding()}
                >
                  {t("mob.welcomeBannerStart")}
                </button>
                <button
                  type="button"
                  className="mob-ibtn mob-banner-x"
                  aria-label={t("mob.welcomeBannerDismiss")}
                  onClick={() =>
                    api.ui.getState().set((s) => ({
                      seenHints: { ...s.seenHints, "mobile.welcomeBanner": true },
                    }))
                  }
                >
                  <Icon name="x" cls="xs" />
                </button>
              </div>
            </section>
          ) : null}

          {!isNoHostEmpty ? (
            <MobileConnectionBanner hasLocalView={workspaces.length > 0 || rootAgents.length > 0} />
          ) : null}

          {isNoHostEmpty ? (
            <RemoteStartSurface variant="mobile" />
          ) : (
            <>
              {!mobileScopeAll && activeWs ? (
                <div className="mob-ws-ctx">
                  <button
                    type="button"
                    className="mob-ws-ctx-av"
                    aria-label={`${labels.workspace(activeWs)} · ${t("avatar.customize")}`}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      openWorkspaceIdentityDialog(api, activeWs);
                    }}
                  >
                    <WorkspaceAvatar workspace={activeWs} size="lg" worktreeBadge />
                  </button>
                  <div className="mob-ws-ctx-copy">
                    <div className="mob-ws-ctx-top">
                      <b className="ell">{labels.workspace(activeWs)}</b>
                      {activeWs.worktree ? <span className="tag">{t("ws.worktree")}</span> : null}
                      {activeWs.primary && !sameCrumbName(activeWs.name, t("ws.primary")) ? (
                        <span className="tag">{t("ws.primary")}</span>
                      ) : null}
                    </div>
                    <div className="mob-ws-ctx-sub">
                      {activeWs.branch ? (
                        <span className="mob-ws-ctx-br mono">
                          <Icon name="branch" cls="xs" />
                          <span className="ell">{activeWs.branch}</span>
                        </span>
                      ) : null}
                      {activeProj ? (
                        <button
                          type="button"
                          className="mob-ws-ctx-proj ell"
                          aria-label={`${projectName} · ${t("mob.manageProject")}`}
                          onClick={() => {
                            triggerHaptic(api.platform, api.ui, "selection");
                            api.openTab(`project:${activeProj.id}`, { dest: "workbench" });
                          }}
                        >
                          <span className={activeWs.git?.github ? "mono ell" : "ell"}>
                            {activeWs.git?.github
                              ? `${activeWs.git.github.owner}/${activeWs.git.github.repo}`
                              : projectName}
                          </span>
                          <Icon name="chev" cls="xs" />
                        </button>
                      ) : activeWs.git?.github ? (
                        <span className="mono ell">{`${activeWs.git.github.owner}/${activeWs.git.github.repo}`}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="mob-ws-ctx-acts">
                    {api.dests.workbench.right ? (
                      <button
                        type="button"
                        className="mob-ibtn soft"
                        data-act="toggle-right"
                        aria-pressed={rightSheet}
                        aria-label={t("mob.filesAndChanges")}
                        onClick={() => {
                          if (activeWs.id !== wsId) {
                            api.ui.getState().set(() => ({ ws: activeWs.id }));
                          }
                          triggerHaptic(api.platform, api.ui, "selection");
                          api.setRight(!rightSheet);
                        }}
                      >
                        <Icon name="panelR" cls="sm" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="mob-ibtn soft"
                      aria-label={t("ws.actions")}
                      aria-haspopup="menu"
                      onClick={(ev) => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        api.overlays.menu(ev.currentTarget, workspaceMenuItems(api, activeWs), { align: "end" });
                      }}
                    >
                      <Icon name="more" cls="sm" />
                    </button>
                  </div>
                </div>
              ) : mobileScopeAll && railWorkspaces.length >= 2 ? (
                <nav className="mob-ws-rail" aria-label={t("mob.scopeTitle")}>
                  {railWorkspaces.map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      className="mob-ws-chip"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        api.ui.getState().set(() => ({ ws: w.id, mobileScopeAll: false }));
                      }}
                    >
                      <WorkspaceAvatar workspace={w} size="xs" />
                      <span className="ell">
                        {w.role === "home"
                          ? (labels.personal(projById.get(w.projectId), api.host.directory?.sourceForWorkspace(w.id)) ??
                            labels.workspace(w))
                          : w.name}
                      </span>
                      {w.worktree ? <Icon name="branch" cls="xs" /> : null}
                      {attentionWsIds.has(w.id) ? <span className="mob-ws-chip-dot" aria-hidden="true" /> : null}
                    </button>
                  ))}
                </nav>
              ) : null}

              {hubSessions.length > 0 ? (
                <nav className="mob-sess-strip" aria-label={t("sessions.live")}>
                  {hubSessions.map((sess) => {
                    const ownerAgent = sess.agentId
                      ? (allAgentsById.get(sess.agentId) ??
                        agents.find((a) => unscopeIdentifier(a.id) === unscopeIdentifier(sess.agentId ?? "")))
                      : undefined;
                    return (
                      <button
                        key={sess.tabKey}
                        type="button"
                        className={`mob-sess-pill${sess.needsAttention ? " is-att" : ""}`}
                        title={
                          ownerAgent
                            ? `${sess.title} · ${t("sessions.ownerBy", { name: ownerAgent.title })}`
                            : sess.title
                        }
                        onClick={() => openHubSession(sess)}
                        onContextMenu={(ev) => {
                          ev.preventDefault();
                          openHubSessionMenu(ev.currentTarget, sess);
                        }}
                      >
                        <span className="mob-sess-dot" data-tone={sess.tone} aria-hidden="true" />
                        <Icon name={sess.icon} cls="xs" />
                        <span className="ell">{sess.title}</span>
                        {ownerAgent ? (
                          <span className="mob-sess-owner-mark" aria-hidden="true">
                            <AgentMark
                              agent={ownerAgent}
                              label={label.mark(ownerAgent)}
                              stateLabel={label.state(ownerAgent)}
                            />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </nav>
              ) : null}

              <div className="mob-filter-bar">
                <div className="mob-chips" role="tablist" aria-label={t("wb.statusFilter")}>
                  {filters.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      role="tab"
                      className={`mob-chip${f.att && status !== f.id ? " has-att" : ""}`}
                      aria-selected={status === f.id}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        api.ui.getState().set(() => ({ wbStatus: f.id }));
                      }}
                    >
                      <span>{f.label}</span>
                      {f.count > 0 ? <span className="num">{f.count}</span> : null}
                    </button>
                  ))}
                </div>
              </div>

              {visible.length > 0 && !showWelcomeBanner ? (
                <CoachHint
                  hintId="mobile.longPress"
                  text={t("hint.mobile.longPress")}
                  icon="sparkles"
                  dismissLabel={t("hint.dismiss")}
                />
              ) : null}

              {visible.length ? (
                <>
                  <div className="mob-sec-h">
                    <span>{status === "progress" ? t("mobile.activeSection") : t("mobile.recentSection")}</span>
                    <button
                      type="button"
                      className={`mob-sort-trigger${showArchived ? " is-active" : ""}`}
                      aria-label={`${t("wb.sort")} · ${t(`wb.sort.${sort}`)}`}
                      aria-haspopup="menu"
                      onClick={(e) =>
                        api.overlays.menu(e.currentTarget, [
                          ...AGENT_SORTS.map((mode: AgentSort) => ({
                            label: t(`wb.sort.${mode}`),
                            checked: sort === mode,
                            run: () => {
                              api.ui.getState().set(() => ({ wbSort: mode }));
                              if (mode === "recent" || mode === "attention") flushRecentSort();
                            },
                          })),
                          { sep: true },
                          {
                            label: showArchived ? t("mob.hideArchived") : t("mob.showArchived"),
                            icon: "archive",
                            checked: showArchived,
                            run: () => api.ui.getState().set((s) => ({ showArchived: !s.showArchived })),
                          },
                        ])
                      }
                    >
                      <Icon name="sliders" cls="xs" />
                      <span>{t(`wb.sort.${sort}`)}</span>
                      {showArchived ? <span className="mob-sort-dot" aria-hidden="true" /> : null}
                    </button>
                  </div>
                  <div className="mob-card-list">
                    {visible.map((agent) => {
                      const ws = wsById.get(displayWorktrees.get(agent.id) ?? agent.workspaceId);
                      const proj = ws ? projById.get(ws.projectId) : undefined;
                      const wsSource = ws ? api.host.directory?.sourceForWorkspace(ws.id) : undefined;
                      const wsConn = ws
                        ? (api.host.connectionForWorkspace?.(ws.id) ?? wsSource?.connection ?? "live")
                        : "live";
                      const subAgents = subAgentsByAgent.get(agent.id) ?? EMPTY_SUB_AGENTS;
                      const agentOwnedSessions = hubSessions.filter(
                        (s) =>
                          s.agentId &&
                          (s.agentId === agent.id || unscopeIdentifier(s.agentId) === unscopeIdentifier(agent.id)),
                      );
                      const personalName = labels.personal(proj, wsSource);
                      const hostName =
                        wsSource && !wsSource.local && hostSourceCount >= 2 ? labels.name(wsSource) : null;
                      const projectLabel = personalName && hostName ? null : (personalName ?? proj?.name);
                      const workspaceName = ws && labels.workspace(ws);
                      const wsName =
                        mobileScopeAll && workspaceName && projectLabel && !sameCrumbName(projectLabel, workspaceName)
                          ? `${projectLabel} · ${workspaceName}`
                          : (workspaceName ?? null);
                      const wsBranch = ws?.branch && !sameCrumbName(ws.name, ws.branch) ? ws.branch : null;

                      return (
                        <MobileAgentCard
                          key={agent.id}
                          agent={agent}
                          ws={ws}
                          wsName={wsName}
                          wsBranch={wsBranch}
                          wsSource={wsSource}
                          wsConn={wsConn}
                          subAgents={subAgents}
                          ownedSessions={agentOwnedSessions}
                          hostName={hostName}
                          label={label}
                        />
                      );
                    })}
                  </div>
                </>
              ) : (
                <EmptyState
                  surface="stage"
                  scene={status !== "all" ? "search" : "stage"}
                  title={
                    status !== "all"
                      ? t("mobile.noMatchingAgents")
                      : !showFab && conn.isDegraded
                        ? t("mobile.hostWaitingTitle")
                        : t("mobile.noAgentsTitle")
                  }
                  body={
                    status !== "all"
                      ? undefined
                      : !showFab && conn.isDegraded
                        ? t("mobile.hostWaitingBody")
                        : t("mobile.noAgentsBody")
                  }
                  actions={
                    status !== "all" ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => api.ui.getState().set(() => ({ wbStatus: "all" }))}
                      >
                        {t("right.clearFilter")}
                      </button>
                    ) : showFab ? (
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          if (targetWsId) selectMobileCreateWorkspace(api, targetWsId);
                          api.ui.getState().set(() => ({
                            dest: "workbench",
                            mobileTab: "create",
                            mobileReturnTab: null,
                            mobileView: "hub",
                          }));
                        }}
                      >
                        <Icon name="plus" cls="sm" />
                        <span>{t("wb.newAgent")}</span>
                      </button>
                    ) : undefined
                  }
                />
              )}
            </>
          )}
        </div>
      </PullToRefresh>
    </section>
  );
}

function MobileMoreHub({ peeking = false }: { peeking?: boolean }) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const hostSources = useHostTree((s) => s.hostSources);
  const runs = useHostTree((s) => s.runs);
  const conn = useConnectionOverview();
  const prefs = useUi((s) => s.prefs);
  const activeWsCount = workspaces.filter((w) => !w.archived && w.role !== "companion").length;
  const heldRunCount = useMemo(
    () => runs.filter((r) => r.status === "held" || (r.status === "unknown" && r.releasedAt === null)).length,
    [runs],
  );
  const setPrefs = (p: Partial<typeof prefs>) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...p } }));
  const fullscreen = useFullscreenAction();
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const fleet = resolveFleetSummary(conn, hostSources);
  const isMultiHost = fleet.total >= 2;

  const hostDotCls =
    conn.phase === "live"
      ? "ok"
      : conn.phase === "unauthorized"
        ? "err"
        : conn.phase === "no_host"
          ? "setup"
          : conn.phase === "all_paused" || conn.phase === "device_offline"
            ? "off"
            : "att";

  const primarySource = conn.activeSource ?? conn.displaySource ?? hostSources?.[0];
  const labels = useHostLabels();
  const primaryName = primarySource ? labels.name(primarySource) : conn.displayName;
  const hostTitle =
    conn.phase === "no_host"
      ? t("mobile.hostNotConnected")
      : isMultiHost
        ? t("mob.hostFleetSummary", {
            primary: primaryName,
            more: Math.max(1, fleet.total - 1),
            online: fleet.online,
            total: fleet.total,
          })
        : primaryName;
  const displayPath = connectionPath(conn.displaySource);
  const hostSubtitle = (() => {
    if (isMultiHost) {
      return [
        t("mob.hostFleetOnline", { online: fleet.online, total: fleet.total }),
        conn.phase !== "live" ? conn.statusText : null,
        t("mobile.hostWorkspaces", { n: activeWsCount }),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    switch (conn.phase) {
      case "no_host":
        return t("mobile.hostNoHostSub");
      case "live":
        return [
          t("mobile.hostOnline"),
          displayPath ? t(routeLabelKey(displayPath)) : null,
          conn.rttMs !== null ? `${conn.rttMs}ms` : null,
          t("mobile.hostWorkspaces", { n: activeWsCount }),
        ]
          .filter(Boolean)
          .join(" · ");
      case "device_offline":
        return `${t("mobile.hostOfflineNet")} · ${t("mobile.hostWorkspaces", { n: activeWsCount })}`;
      case "unreachable":
        return `${t("mobile.hostUnreachable")} · ${t("mobile.hostWorkspaces", { n: activeWsCount })}`;
      case "unauthorized":
        return t("mobile.hostAuthExpired");
      case "all_paused":
        return `${t("mobile.hostPaused")} · ${t("mobile.hostWorkspaces", { n: activeWsCount })}`;
      case "connecting":
      case "reconnecting":
        return `${t("mobile.hostReconnecting")} · ${t("mobile.hostWorkspaces", { n: activeWsCount })}`;
      case "local_stopped":
      case "local_starting":
      case "local_failed":
      case "local_blocked":
        return `${conn.statusText} · ${t("mobile.hostWorkspaces", { n: activeWsCount })}`;
    }
  })();

  const resolvedLocale = useLocale();
  const [langSheetOpen, setLangSheetOpen] = useState(false);
  const moreCloudAcct = useCloudAccountState();
  const moreCloudUser = activeCloudUser(moreCloudAcct);
  const moreCloudDisabled = Boolean(moreCloudAcct.hostStatus && !moreCloudAcct.hostStatus.enabled);
  const updateAttention = useUpdateAttention();

  const backdrops = api.platform.window?.setMica ? MICA_BACKDROP_META : AMBIENT_BACKDROP_META;
  const activeBackdropMeta = backdrops.find((m) => m.id === prefs.backdrop) ?? backdrops[0];
  const settingsSummary = [t("set.agents"), t("set.providers"), t("set.voice"), t("set.notifications")].join(" · ");
  const activeMobileTextScale = MOBILE_TEXT_SCALES.some((s) => s.id === prefs.textScale) ? prefs.textScale : null;
  const segMeasureDeps = `${resolvedLocale}:${prefs.textScale}`;
  const modeSeg = useSlidingThumb<HTMLFieldSetElement>(prefs.appearance, {
    active: !peeking,
    measureDeps: segMeasureDeps,
  });
  const textScaleSeg = useSlidingThumb<HTMLFieldSetElement>(activeMobileTextScale, {
    active: !peeking,
    measureDeps: segMeasureDeps,
  });
  const cornerFitSeg = useSlidingThumb<HTMLFieldSetElement>(prefs.cornerFit, {
    active: !peeking,
    measureDeps: segMeasureDeps,
  });

  return (
    <section
      className="mob-hub mob-more"
      aria-label={t("mobile.moreTitle")}
      aria-hidden={peeking ? true : undefined}
      inert={peeking ? true : undefined}
    >
      <div className="mob-hub-scroll">
        <div className="mob-more-hero">
          <div className="mob-more-status-card">
            {!moreCloudDisabled ? (
              <div className={`mob-acct-card${moreCloudUser ? " is-signed-in" : ""}`}>
                <button
                  type="button"
                  className="mob-host-main"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    if (moreCloudUser) {
                      api.openSettings("account");
                    } else {
                      openCloudSignInDialog(api);
                    }
                  }}
                >
                  <span className={`mob-acct-card-av${moreCloudUser ? " is-signed-in" : ""}`} aria-hidden="true">
                    {moreCloudUser?.avatarUrl ? (
                      <img src={moreCloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
                    ) : moreCloudUser ? (
                      cloudUserInitials(moreCloudUser.displayName)
                    ) : (
                      <Icon name="user" cls="sm" />
                    )}
                  </span>
                  <span className="mob-host-copy">
                    <span className="mob-acct-name-row">
                      <b className="ell">{moreCloudUser ? moreCloudUser.displayName : t("set.account")}</b>
                      {moreCloudUser ? (
                        <span className={`mob-acct-pill${moreCloudUser.plan !== "free" ? " is-pro" : ""}`}>
                          {moreCloudUser.plan.toUpperCase()}
                        </span>
                      ) : null}
                    </span>
                    <small className="ell">
                      {moreCloudUser
                        ? moreCloudAcct.syncState === "unlocked"
                          ? `${moreCloudUser.email ?? ""} · ${t(unlockedCloudSyncLabel(moreCloudAcct))}`.replace(
                              /^\s*·\s*/,
                              "",
                            )
                          : moreCloudAcct.syncState === "locked"
                            ? t("cloudSync.lockedBadge")
                            : (moreCloudUser.email ?? t("set.rootSub.account"))
                        : t("set.account.sidebarOptionalSub")}
                    </small>
                  </span>
                  <Icon name="chev" cls="sm" />
                </button>
                {!moreCloudUser ? (
                  <div className="mob-acct-quick-acts">
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        void startCloudOAuthProvider(api, "github").catch(() => openCloudSignInDialog(api));
                      }}
                    >
                      <GitHubMark size={13} />
                      <span>GitHub</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        void startCloudOAuthProvider(api, "google").catch(() => openCloudSignInDialog(api));
                      }}
                    >
                      <GoogleMark size={13} />
                      <span>Google</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        openCloudSignInDialog(api, { initialEmailOpen: true });
                      }}
                    >
                      <Icon name="at" cls="xs" />
                      <span>{t("cloudAccount.emailShort")}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="mob-host-card" data-phase={conn.phase} data-multi-host={isMultiHost ? "true" : undefined}>
              <button
                type="button"
                className="mob-host-main"
                aria-haspopup="dialog"
                onClick={(e) => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  openConnectionPopover(api, e.currentTarget);
                }}
              >
                <span className="mob-host-av" data-tone={hostDotCls} aria-hidden="true">
                  <Icon name="server" cls="sm" />
                  <span className={`mob-host-dot ${hostDotCls}`} data-phase={conn.phase} />
                </span>
                <span className="mob-host-copy">
                  <b className="ell">{hostTitle}</b>
                  <small className="ell">{hostSubtitle}</small>
                </span>
              </button>
              {conn.phase === "no_host" && canPairRemote ? (
                <button
                  type="button"
                  className="btn sm primary mob-host-act"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
                  }}
                >
                  <Icon name="plus" cls="xs" />
                  <span>{t("conn.connectHost")}</span>
                </button>
              ) : conn.phase === "unauthorized" && canPairRemote ? (
                <button
                  type="button"
                  className="btn sm primary mob-host-act"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
                  }}
                >
                  <Icon name="key" cls="xs" />
                  <span>{t("conn.repairHost")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm mob-host-act"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.openSettings("host");
                  }}
                >
                  <span>{t("mob.manageHosts")}</span>
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            className="mob-settings-card"
            aria-label={t("avatar.settings")}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.openSettings("general");
            }}
          >
            <span className="mob-settings-ic" aria-hidden="true">
              <Icon name="gear" cls="sm" />
            </span>
            <span className="mob-settings-copy">
              <b>{t("avatar.settings")}</b>
              <small className="ell">{settingsSummary}</small>
            </span>
            {updateAttention ? <i className="mob-settings-dot" role="img" aria-label={t("updater.ready")} /> : null}
            <Icon name="chev" cls="sm" />
          </button>
        </div>

        <div className="mob-sec-h">
          <span>{t("mobile.destinations")}</span>
        </div>
        <div className="mob-dest-deck">
          <div className="mob-plan-grid">
            {PLAN_DESTS.map(({ id, label: lbl, desc }) => {
              const d = api.dests[id];
              const badge = id === "plans" ? heldRunCount : 0;
              const isAtt = id === "plans" && heldRunCount > 0;
              return (
                <button
                  key={id}
                  type="button"
                  className="mob-plan-tile"
                  data-dest={id}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.ui.getState().set(() => ({
                      dest: id,
                      mobileTab: "more",
                      mobileReturnTab: "more",
                      mobileView: "detail",
                      settings: null,
                      rightSheet: false,
                    }));
                  }}
                >
                  <span className="mob-tile-head">
                    <span className="mob-plan-ic" data-dest={id} aria-hidden="true">
                      <Icon name={d.icon} cls="sm" />
                    </span>
                    {badge > 0 ? (
                      <span className={`mob-plan-badge num${isAtt ? " is-att" : ""}`}>
                        {badge > 99 ? "99+" : badge}
                      </span>
                    ) : (
                      <Icon name="chev" cls="xs" />
                    )}
                  </span>
                  <span className="mob-dest-copy">
                    <b className="ell">{t(lbl)}</b>
                    <small>{t(desc)}</small>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mob-dest-grid">
            {MORE_DESTS.map(({ id, desc }) => {
              const d = api.dests[id];
              return (
                <button
                  key={id}
                  type="button"
                  className="mob-dest-tile"
                  data-dest={id}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.ui.getState().set(() => ({
                      dest: id,
                      mobileTab: "more",
                      mobileReturnTab: "more",
                      mobileView: "detail",
                      settings: null,
                      rightSheet: false,
                    }));
                  }}
                >
                  <span className="mob-tile-head">
                    <span className="mob-dest-ic" data-dest={id} aria-hidden="true">
                      <Icon name={d.icon} cls="sm" />
                    </span>
                    <Icon name="chev" cls="xs" />
                  </span>
                  <span className="mob-dest-copy">
                    <b className="ell">{t(d.label)}</b>
                    <small>{t(desc)}</small>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="mob-sec-h">
          <span>{t("mobile.quickAppearance")}</span>
        </div>
        <div className="mob-pref-card">
          <div className="mob-pref-row mob-mode-row">
            <fieldset ref={modeSeg.trackRef} className="seg mob-mode-seg" aria-label={t("appearance.mode")}>
              <span ref={modeSeg.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
              {(
                [
                  ["light", "sun", "appearance.light"],
                  ["dark", "moon", "appearance.dark"],
                  ["system", "monitor", "appearance.system"],
                ] as const
              ).map(([v, ic, l]) => (
                <button
                  key={v}
                  ref={modeSeg.setItemRef(v)}
                  type="button"
                  aria-pressed={prefs.appearance === v}
                  aria-label={t(l)}
                  onClick={(e) => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    transitionThemePrefs(api.ui, { appearance: v }, e, {
                      setWindowAppearance: api.platform.window?.setAppearance,
                    });
                  }}
                >
                  <Icon name={ic} cls="xs" />
                  <span className="ell">{t(l)}</span>
                </button>
              ))}
            </fieldset>
          </div>
          <ThemeSwatches mobile />
          <div className="mob-pref-row mob-pref-stack glrow">
            <div className="mob-pref-head">
              <span className="mob-pref-lbl">
                <Icon name="suites" cls="xs" />
                <span>{t("appearance.glass")}</span>
              </span>
            </div>
            <TranslucencySlider />
          </div>
          {!api.platform.window?.translucency ? (
            <div className="mob-pref-row mob-pref-stack mob-backdrop-row">
              <div className="mob-pref-head">
                <span className="mob-pref-lbl">
                  <Icon name="image" cls="xs" />
                  <span>{t("appearance.backdrop")}</span>
                </span>
                <span className="mob-pref-val ell">{activeBackdropMeta ? t(activeBackdropMeta.labelKey) : ""}</span>
              </div>
              <fieldset className="mob-backdrop-dots mob-swatch-strip" aria-label={t("appearance.backdrop")}>
                {backdrops
                  .filter((m) => m.id !== "custom")
                  .map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="mob-backdrop-dot"
                      data-preset={preset.id}
                      aria-pressed={activeBackdropMeta?.id === preset.id}
                      aria-label={t(preset.labelKey)}
                      title={t(preset.labelKey)}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setPrefs({ backdrop: preset.id });
                      }}
                    />
                  ))}
              </fieldset>
            </div>
          ) : null}
        </div>

        <div className="mob-sec-h">
          <span>{t("avatar.display")}</span>
        </div>
        <div className="mob-pref-card">
          <button
            type="button"
            className="mob-pref-row mob-pref-btn mob-lang-btn"
            aria-label={t("avatar.language")}
            aria-haspopup="dialog"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setLangSheetOpen(true);
            }}
          >
            <span className="mob-pref-lbl">
              <Icon name="globe" cls="xs" />
              <span>{t("avatar.language")}</span>
            </span>
            <span className="mob-lang-val">
              <span lang={resolvedLocale}>
                {prefs.locale === "system"
                  ? t("locale.systemResolved", { lang: getLocaleMeta(resolvedLocale).autonym })
                  : getLocaleMeta(resolvedLocale).autonym}
              </span>
              <Icon name="chev" cls="xs" />
            </span>
          </button>
          <div className="mob-pref-row mob-text-size-row">
            <span className="mob-pref-lbl">
              <Icon name="type" cls="xs" />
              <span>{t("mob.textSize")}</span>
            </span>
            <fieldset ref={textScaleSeg.trackRef} className="seg" aria-label={t("mob.textSize")}>
              <span ref={textScaleSeg.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
              {MOBILE_TEXT_SCALES.map(({ id: scale, label: labelKey }) => (
                <button
                  key={scale}
                  ref={textScaleSeg.setItemRef(scale)}
                  type="button"
                  aria-pressed={prefs.textScale === scale}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setPrefs({ textScale: scale });
                  }}
                >
                  {t(labelKey)}
                </button>
              ))}
            </fieldset>
          </div>
          <div className="mob-pref-row mob-display-size">
            <span className="mob-pref-lbl">
              <Icon name="monitor" cls="xs" />
              <span>{t("appearance.zoom")}</span>
            </span>
            <DisplayZoomControl />
          </div>
          <div className="mob-pref-row mob-pref-stack mob-corner-fit">
            <div className="mob-pref-head">
              <span className="mob-pref-lbl">
                <Icon name="square" cls="xs" />
                <span>{t("set.cornerFit")}</span>
              </span>
            </div>
            <fieldset ref={cornerFitSeg.trackRef} className="seg mob-seg-full" aria-label={t("set.cornerFit")}>
              <span ref={cornerFitSeg.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
              {MOBILE_CORNER_FITS.map(({ id: mode, label: labelKey }) => (
                <button
                  key={mode}
                  ref={cornerFitSeg.setItemRef(mode)}
                  type="button"
                  aria-pressed={prefs.cornerFit === mode}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setPrefs({ cornerFit: mode });
                  }}
                >
                  {t(labelKey)}
                </button>
              ))}
            </fieldset>
          </div>
          {fullscreen ? (
            <div className="mob-pref-row mob-fullscreen-row">
              <span className="mob-pref-lbl">
                <Icon name={fullscreen.icon} cls="xs" />
                <span>{t("fullscreen.title")}</span>
              </span>
              <button
                type="button"
                className={`btn sm mob-fs-btn${fullscreen.active ? " primary" : ""}`}
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  fullscreen.run();
                }}
              >
                {fullscreen.label}
              </button>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="mob-guide-card"
          data-act="open-onboarding"
          onClick={() => api.openOnboarding()}
        >
          <span className="mob-guide-ic" aria-hidden="true">
            <Icon name="sparkles" cls="sm" />
          </span>
          <span className="mob-guide-copy">
            <b>{t("ob.triggerLabel")}</b>
            <small>{t("ob.triggerSub")}</small>
          </span>
          <Icon name="chev" cls="sm" />
        </button>
      </div>
      <LanguageBottomSheet
        open={langSheetOpen}
        pref={prefs.locale}
        resolvedLocale={resolvedLocale}
        onSelect={(next) => setPrefs({ locale: next })}
        onClose={() => setLangSheetOpen(false)}
      />
    </section>
  );
}

export function MobileBottomNav({ hidden }: { hidden: boolean }) {
  const env = useDeviceEnvironment();
  const cssZoom = useCssZoom();
  // Subscribe only while bottom nav could actually be visible (Mobile Hub, not Detail/Settings),
  // avoiding unnecessary React updates whenever the keyboard toggles inside Conversation Detail.
  const kbVisible = useKeyboardValue(env.keyboardAware && !hidden, cssZoom, keyboardVisible);
  const mobileTab = useUi((s) => s.mobileTab);
  const submission = useAuthorizedSubmission(MOBILE_CREATE_TARGET);
  const sendingFromCreate = mobileTab === "create" && !!submission?.sending;
  // Make room for the reply composer immediately, including when the keyboard was already closed.
  const effectiveHidden = hidden || kbVisible || sendingFromCreate;
  // The selection stays with the outgoing Hub until the dock comes back into view.
  const [lastVisibleTab, setLastVisibleTab] = useState(mobileTab);
  if (!effectiveHidden && lastVisibleTab !== mobileTab) setLastVisibleTab(mobileTab);
  const selectedTab = effectiveHidden ? lastVisibleTab : mobileTab;
  useLayoutEffect(() => {
    const docEl = document.documentElement;
    if (!effectiveHidden) docEl.dataset.mobileBnav = "on";
    else delete docEl.dataset.mobileBnav;
    return () => {
      delete docEl.dataset.mobileBnav;
    };
  }, [effectiveHidden]);

  return (
    <div className={`mob-bnav-wrap${effectiveHidden ? " is-hidden" : ""}`} inert={effectiveHidden ? true : undefined}>
      <div className="mob-bnav-dock">
        <MobileNavActions selectedTab={selectedTab} />
      </div>
    </div>
  );
}

function MobileNavActions({ selectedTab }: { selectedTab: MobileTabId }) {
  const selection = useSlidingThumb(selectedTab);
  const api = useShell();
  const t = useT();
  const destId = useUi((s) => s.dest);
  const hasCreateDraft = useUi(
    (s) =>
      (s.drafts[MOBILE_CREATE_TARGET] ?? "").trim().length > 0 ||
      (s.draftMaterials[MOBILE_CREATE_TARGET]?.length ?? 0) > 0 ||
      Boolean(s.submissions[MOBILE_CREATE_TARGET]),
  );
  const companionSummary = useCompanionSummary(null);
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const updateAttention = useUpdateAttention();
  const moreHasAttention = useHostTree((s) =>
    s.runs.some((r) => r.status === "held" || (r.status === "unknown" && r.releasedAt === null)),
  );
  const computerDot = useHostTree((s) => {
    const sessions = s.computerSessions;
    if (!sessions || sessions.length === 0) return null;
    let hasLive = false;
    for (const sess of sessions) {
      if (sess.state === "closed") continue;
      if (sess.state === "handoff_waiting") return "handoff";
      hasLive = true;
    }
    return hasLive ? "live" : null;
  });

  const wbHasAttention = useMemo(() => {
    const companionWs = new Set(workspaces.filter((w) => w.role === "companion").map((w) => w.id));
    return agents.some((a) => !a.archived && !companionWs.has(a.workspaceId) && a.attention !== null);
  }, [agents, workspaces]);

  const companionPose = companionSummary.pose;
  const companionDotTone = companionSummary.allCompanions.some((item) => item.blockingCount > 0)
    ? "att"
    : companionSummary.allCompanions.some((item) => item.unreadCount > 0)
      ? "companion"
      : null;

  const selectTab = (tab: MobileTabId) => {
    triggerHaptic(api.platform, api.ui, "selection");
    const nextDest: DestId =
      tab === "workbench" || tab === "create"
        ? "workbench"
        : tab === "computer"
          ? "computer"
          : tab === "companion"
            ? "companion"
            : destId;
    if (tab === "computer") {
      useComputerDestStore.getState().showDeck();
    }
    api.ui.getState().set(() => ({
      dest: nextDest,
      mobileTab: tab,
      mobileReturnTab: null,
      mobileView: "hub",
      settings: null,
      palette: null,
      palettePaneId: null,
      sheet: false,
      rightSheet: false,
      browsing: null,
    }));
  };

  return (
    <nav ref={selection.trackRef} className="mob-bnav" aria-label={t("mobile.nav")}>
      <span ref={selection.thumbRef} className="mob-bnav-thumb" aria-hidden="true" />
      <button
        type="button"
        className="mob-btab"
        ref={selection.setItemRef("workbench")}
        aria-current={selectedTab === "workbench" ? "page" : undefined}
        onClick={() => selectTab("workbench")}
      >
        <span className="mob-btab-ic">
          <Icon name="panels" cls="sm" />
          {wbHasAttention ? <span className="mob-btab-dot" data-tone="att" aria-hidden="true" /> : null}
        </span>
        <span>{t("mobile.tab.workbench")}</span>
      </button>

      <button
        type="button"
        className="mob-btab"
        aria-label={t("mobile.tab.companion")}
        ref={selection.setItemRef("companion")}
        aria-current={selectedTab === "companion" ? "page" : undefined}
        onClick={() => api.requestCompanionPreview(() => selectTab("companion"))}
      >
        <span className="mob-btab-ic mob-btab-companion">
          {companionSummary.configured ? (
            <CompanionAvatar appearance={companionSummary.appearance} state={companionPose} size={22} />
          ) : (
            <Icon name="companion" cls="sm" />
          )}
          {companionDotTone ? <span className="mob-btab-dot" data-tone={companionDotTone} aria-hidden="true" /> : null}
        </span>
        <span className="mob-companion-label">
          <span>{t("mobile.tab.companion")}</span>
          <span>{t("rail.companion.short")}</span>
        </span>
      </button>

      <button
        type="button"
        className="mob-btab mob-btab-create"
        data-act="mobile-create-tab"
        aria-label={t("mobile.tab.create")}
        ref={selection.setItemRef("create")}
        aria-current={selectedTab === "create" ? "page" : undefined}
        onClick={() => selectTab("create")}
      >
        <span className="mob-create-orb" aria-hidden="true">
          <Icon name="plus" />
          {hasCreateDraft ? <span className="mob-btab-dot" data-tone="companion" aria-hidden="true" /> : null}
        </span>
      </button>

      <button
        type="button"
        className="mob-btab"
        ref={selection.setItemRef("computer")}
        aria-current={selectedTab === "computer" ? "page" : undefined}
        onClick={() => selectTab("computer")}
      >
        <span className="mob-btab-ic">
          <Icon name="monitor" cls="sm" />
          {computerDot ? (
            <span className="mob-btab-dot" data-tone={computerDot === "handoff" ? "att" : "live"} aria-hidden="true" />
          ) : null}
        </span>
        <span>{t("mobile.tab.computer")}</span>
      </button>

      <button
        type="button"
        className="mob-btab"
        ref={selection.setItemRef("more")}
        aria-current={selectedTab === "more" ? "page" : undefined}
        aria-description={updateAttention ? t("updater.ready") : undefined}
        onClick={() => selectTab("more")}
      >
        <span className="mob-btab-ic">
          <Icon name="more" cls="sm" />
          {moreHasAttention || updateAttention ? (
            <span className="mob-btab-dot" data-tone={moreHasAttention ? "att" : "update"} aria-hidden="true" />
          ) : null}
        </span>
        <span>{t("mobile.tab.more")}</span>
      </button>
    </nav>
  );
}

export function MobileInspectorSheet({
  dest,
  activeKey,
  open,
}: {
  dest: DestDef;
  activeKey: string | null;
  open: boolean;
}) {
  const api = useShell();
  const t = useT();
  const rtabStored = useUi((s) => s.rtab[dest.id]);
  const [detent, setDetent] = useState<SheetDetent>("half");
  const [hasOpened, setHasOpened] = useState(open);

  if (open && !hasOpened) {
    setHasOpened(true);
  }

  useEffect(() => {
    if (!open) setDetent("half");
  }, [open]);

  const right = dest.right;
  const activeTab = right ? rtabOf(dest, rtabStored) : "";
  const tabsThumb = useSlidingThumb<HTMLDivElement>(activeTab, {
    active: Boolean(right && open),
    measureDeps: `${dest.id}:${right?.tabs.length ?? 0}`,
  });

  if (!right) return null;

  const close = () => {
    setDetent("half");
    api.setRight(false);
  };

  const header = (
    <div className="mob-insp-head" style={{ flex: 1, minWidth: 0, padding: 0, borderBottom: 0 }}>
      <div ref={tabsThumb.trackRef} className="mob-insp-tabs" role="tablist">
        <span ref={tabsThumb.thumbRef} className="mob-insp-thumb" aria-hidden="true" />
        {right.tabs.map((tab) => (
          <MobileRightTabButton
            key={`${dest.id}:${tab.id}`}
            dest={dest}
            tab={tab}
            pressed={tab.id === activeTab}
            buttonRef={tabsThumb.setItemRef(tab.id)}
            onClick={() => {
              tab.preload?.();
              triggerHaptic(api.platform, api.ui, "selection");
              api.setRtab(tab.id);
            }}
          />
        ))}
      </div>
      <button type="button" className="mob-ibtn glass" aria-label={t("shell.closeRight")} onClick={close}>
        <Icon name="x" cls="sm" />
      </button>
    </div>
  );

  return (
    <BottomSheet
      open={open}
      keepMounted={hasOpened}
      onClose={close}
      layer="sheet"
      ariaLabel={t("mobile.inspector")}
      cls="mob-insp-sheet"
      detents={["half", "full"]}
      initialDetent="half"
      detent={detent}
      onDetentChange={setDetent}
      header={header}
      closeLabel={t("common.close")}
      grabberLabel={t("mobile.sheetResize")}
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
    >
      <div className="mob-insp-body rbody">
        <CoachHint
          hintId="mobile.sheetPull"
          text={t("hint.mobile.sheetPull")}
          icon="sparkles"
          dismissLabel={t("hint.dismiss")}
        />
        {hasOpened ? (
          <ErrorBoundary label={t("error.surface")} retry={t("common.retry")} resetKey={dest.id}>
            <right.Render tab={activeTab} activeKey={activeKey} seat="bottom-sheet" visible={open} />
          </ErrorBoundary>
        ) : null}
      </div>
    </BottomSheet>
  );
}

function MobileRightCountBadge({ dest, useCount }: { dest: DestDef; useCount: (tab: string) => number }) {
  const rtabStored = useUi((s) => s.rtab[dest.id]);
  const activeTab = rtabOf(dest, rtabStored);
  const hasChangesTab = Boolean(dest.right?.tabs.some((tab) => tab.id === "changes"));
  const badgeTab = hasChangesTab ? "changes" : activeTab;
  const count = useCount(badgeTab);
  return count > 0 ? <span className="mob-badge">{count > 99 ? "99+" : count}</span> : null;
}

function MobileRightTabButton({
  dest,
  tab,
  pressed,
  buttonRef,
  onClick,
}: {
  dest: DestDef;
  tab: NonNullable<DestDef["right"]>["tabs"][number];
  pressed: boolean;
  buttonRef: (node: HTMLButtonElement | null) => void;
  onClick: () => void;
}) {
  const t = useT();
  const count = dest.right?.useCount?.(tab.id) ?? 0;
  return (
    <button ref={buttonRef} type="button" className="mob-rtab" data-act="rtab" aria-pressed={pressed} onClick={onClick}>
      <span>{t(tab.title)}</span>
      {count > 0 ? <span className="num">{count}</span> : null}
    </button>
  );
}
