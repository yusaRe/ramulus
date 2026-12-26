// Workbench right sidebar: 文件 (Workspace tree with animated disclosures,
// virtualized search, create/rename/duplicate/delete/context-menu + dirty & Git badges),
// 变更 and Agent 结构.

import { entityCopyItems, fileCopyItems } from "../model/entity-copy.ts";
import { fileRevealItems } from "../model/file-reveal.ts";
import "./inspector-body.css";
import "./new-agent-orchestration.css";
import { isTransientHostReadError } from "@ramulus/client";
import {
  type Agent,
  type AgentContextView,
  type Assignment,
  type FileEntry,
  formatNativeSessionUri,
} from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { AgentMark, FileIcon, Icon, ProviderLogo } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { agentNativeSessions, nativeSessionKey } from "../model/native-sessions.ts";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import {
  findWorktreeParent,
  formatWorkspacePath,
  indexAgents,
  isRemote,
  resolveLatestCoordinationAssignment,
  rootOf,
} from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import { type Seats, useFormTier, useShell, useStageSplitCapability } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { TAB_DRAG_TYPE, treeKeyDown } from "../shell/TreeRow.tsx";
import { parseTabKeyMention, useTouchDragLongPress } from "../shell/touch-drag.ts";
import { panes } from "../state/layout.ts";
import { type DestId, type UiState, useUi } from "../state/ui-store.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { PullToRefresh } from "../ui/PullToRefresh.tsx";
import { ReloadButton, useReloadFeedback } from "../ui/ReloadButton.tsx";
import {
  agentMenuItems,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  forkLineageLabel,
  killTerminalTab,
  openAgentDraftWithContext,
  switchWorkspace,
  writeClipboardText,
} from "./actions.tsx";
import { SessionIdBadge } from "./EntityIdChip.tsx";
import { HostChip, useWorkspaceHostSource } from "./HostChip.tsx";
import { InspectorLoading } from "./InspectorLoading.tsx";
import { InspectorTreeRows } from "./InspectorTreeRows.tsx";
import { agentKey, contextKey, fileKey, graphKey, keyArg, keyType, termKey, wsAndRest, wtDiffKey } from "./keys.ts";
import { attentionKey, stateKey, useAgentLabel } from "./labels.ts";
import { ChangesPanel } from "./lazy-surfaces.ts";
import {
  buildAgentAuthMenuItems,
  EMPTY_ACCOUNT_POOLS,
  EMPTY_AGENT_PROFILES,
  EMPTY_EXECUTOR_BINDINGS,
  EMPTY_VAULT_CREDENTIALS,
  resolveAgentAuth,
} from "./model/agent-auth.ts";
import { buildAgentOwnershipIndex, formatWorktreeOwnershipTooltip } from "./model/agent-ownership.ts";
import { findWorktreeFamily } from "./model/file-navigation.ts";
import { HOVER_PREFETCH_DELAY_MS, prefetchWorkspaceFile, scheduleWorkbenchIdlePrewarm } from "./model/file-preload.ts";
import {
  notifyWorkspaceFilesChanged,
  parentDirOf,
  removeFileSessions,
  renameFileSessions,
  subscribeWorkspaceFilesChanged,
  useDirtyFilePaths,
} from "./model/file-sessions.ts";
import { fileMentionToken } from "./model/mentions.ts";
import { collectAgentRuntimeSessions } from "./model/runtime-sessions.ts";
import { useProjectWorktreeDiscovery, useWorktreeFamilyTelemetry } from "./model/worktree-telemetry.ts";
import { PERM_ICON } from "./PermPicker.tsx";
import { FileActions, fileTransferMenu, workspaceFileSource } from "./rich/FileActions.tsx";
import { SessionsPanel } from "./SessionsPanel.tsx";
import { useFileTreeMotion } from "./use-file-tree-motion.ts";
import { useSidebarScroll } from "./use-sidebar-scroll.ts";

const MAX_PENDING_FILE_PATHS = 256;
const MAX_VISUAL_DEPTH = 7;
const VISUAL_GUIDE_LEVELS = [1, 2, 3, 4, 5, 6, 7] as const;
const REVEAL_REVALIDATE_DELAY_MS = 180;

function useOpenPrefix(prefix: string): Record<string, boolean> {
  const selector = useMemo(() => {
    let prevSource: Record<string, boolean> | undefined;
    let prevFiltered: Record<string, boolean> = {};
    return (s: UiState): Record<string, boolean> => {
      if (s.open === prevSource) return prevFiltered;
      prevSource = s.open;
      const next: Record<string, boolean> = {};
      let count = 0;
      for (const [k, v] of Object.entries(s.open)) {
        if (v && k.startsWith(prefix)) {
          next[k] = true;
          count += 1;
        }
      }
      const prevKeys = Object.keys(prevFiltered);
      if (prevKeys.length === count && prevKeys.every((k) => next[k] === true)) {
        return prevFiltered;
      }
      prevFiltered = next;
      return next;
    };
  }, [prefix]);
  return useUi(selector);
}

import { useWorkbenchInspectorWorkspace } from "./model/inspector-workspace.ts";

export { useWorkbenchInspectorWorkspace };

const WORKBENCH_RIGHT_TAB_ORDER = ["files", "changes", "sessions", "tree"] as const;

export const WorkbenchRight = memo(function WorkbenchRight({
  tab,
  activeKey,
  seat,
  visible = true,
}: {
  tab: string;
  activeKey: string | null;
  seat: Seats["right"];
  visible?: boolean;
}) {
  const api = useShell();
  const store = useHostStore();
  const t = useT();
  const { activeWsId, workspaces, ws, isBrowsingSibling } = useWorkbenchInspectorWorkspace(activeKey);
  const setBrowsedWsId = (id: string | null) => api.ui.getState().set(() => ({ inspectedWorktreeId: id }));
  const prevActiveWsIdRef = useRef<string | null>(activeWsId);
  useEffect(() => {
    const prev = prevActiveWsIdRef.current;
    prevActiveWsIdRef.current = activeWsId;
    if (prev !== null && activeWsId !== null && prev !== activeWsId && api.ui.getState().inspectedWorktreeId !== null) {
      api.ui.getState().set(() => ({ inspectedWorktreeId: null }));
    }
  }, [activeWsId, api.ui]);

  const workspaceId = ws?.id;
  const unavailable = ws?.unavailable;
  const connection = useHostTree((s) => (workspaceId && store.connectionForWorkspace?.(workspaceId)) || s.connection);
  const needsChanges = visible && (tab === "files" || tab === "changes");
  useEffect(() => {
    if (!needsChanges || !workspaceId || unavailable || connection !== "live") return;
    return store.watchWorkspaceChanges?.(workspaceId);
  }, [connection, needsChanges, store, unavailable, workspaceId]);
  useEffect(() => {
    // File marks, the Changes panel, and its badge share a single read and workspace watcher.
    if (!visible || (tab !== "files" && tab !== "changes") || !workspaceId || unavailable || connection !== "live")
      return;
    const hasWarmData = Boolean(store.getState().changesByWorkspace[workspaceId]?.data);
    if (!hasWarmData) {
      store.loadWorkspaceChanges(workspaceId, { silent: true });
      return;
    }
    const timer = setTimeout(() => {
      store.loadWorkspaceChanges(workspaceId, { silent: true });
    }, REVEAL_REVALIDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [connection, store, tab, unavailable, visible, workspaceId]);

  const host = useHostTree((s) => s.host);
  const wsSource = useWorkspaceHostSource(ws?.id ?? null);
  const changesBranch = useHostTree((s) => (workspaceId ? s.changesByWorkspace[workspaceId]?.data?.branch : undefined));
  const showWorkspaceCard = tab === "files" || tab === "changes";
  const [wtPrimedRepoKey, setWtPrimedRepoKey] = useState<string | null>(null);
  const wsRepoKey = ws?.git?.repoKey ?? null;
  const wtTelemetry = useWorktreeFamilyTelemetry(
    ws ?? null,
    visible && showWorkspaceCard && Boolean(wsRepoKey) && wtPrimedRepoKey === wsRepoKey,
  );
  const projDiscovery = useProjectWorktreeDiscovery(ws?.projectId, visible && showWorkspaceCard && Boolean(wsRepoKey));
  const discoveredForRepo = useMemo(() => {
    const disc = projDiscovery.discovery;
    if (!disc || !wsRepoKey) return [];
    return disc.candidates.filter((c) => c.repoKey === wsRepoKey);
  }, [projDiscovery.discovery, wsRepoKey]);
  const activeType = activeKey ? keyType(activeKey) : null;
  const contextAgentId = useHostTree((s) =>
    activeKey && activeType === "context" ? (s.agents.find((a) => a.id === keyArg(activeKey))?.id ?? null) : null,
  );
  const hasMultipleHosts = useHostTree((s) => (s.hostSources?.filter((x) => x.enabled).length ?? 0) > 1);

  if (!ws)
    return (
      <EmptyState
        surface="rail"
        scene="files"
        title={t("right.noWorkspace")}
        body={t("draft.noWorkspaceBody")}
        actions={
          <button type="button" className="btn sm" onClick={() => api.actions.addWorkspace()}>
            <Icon name="folder" cls="sm" />
            {t("wb.openFolder")}
          </button>
        }
      />
    );

  const branch = changesBranch !== undefined ? changesBranch : ws.branch;
  const hasGitTopology = Boolean(branch || ws.git?.repoKey);
  const wtFamily = findWorktreeFamily(ws, workspaces);
  const parentWs = findWorktreeParent(ws, workspaces);

  const openWtMenu = (el: HTMLElement) => {
    if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
    const hostState = api.host.getState();
    const ownership = buildAgentOwnershipIndex({
      agents: hostState.agents,
      workspaces: hostState.workspaces,
      assignments: hostState.assignments,
      t,
    });
    const items: MenuItem[] = wtFamily.map((sib) => {
      const sibCompact = formatWorkspacePath(sib.path) || sib.path;
      const sibEntry = wtTelemetry.entries?.find((e) => e.workspaceId === sib.id);
      const aheadText = sibEntry?.ahead ? ` · +${sibEntry.ahead}` : "";
      const behindText = sibEntry?.behind ? `/-${sibEntry.behind}` : "";
      const ownerSummary = formatWorktreeOwnershipTooltip(ownership.worktreeInfo.get(sib.id), t);
      return {
        label: sib.branch ? `${sib.name} (${sib.branch})` : sib.name,
        sub: `${t("wt.browseHere")} · ${sibCompact}${aheadText}${behindText}${ownerSummary ? ` · ${ownerSummary}` : ""}`,
        mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
        checked: sib.id === ws.id,
        run: () => {
          // Non-disruptively browse the sibling worktree's Files & Changes in-place without leaving the active conversation.
          if (sib.id === activeWsId) setBrowsedWsId(null);
          else setBrowsedWsId(sib.id);
        },
      };
    });
    const currentProject = hostState.projects.find((p) => p.id === ws.projectId) ?? null;
    const useDiscoveryList = projDiscovery.discovery !== null;
    if (useDiscoveryList) {
      if (discoveredForRepo.length > 3 && currentProject) {
        items.push(
          { sep: true },
          {
            label: t("wt.disc.reviewAllMenu", { n: discoveredForRepo.length }),
            icon: "branch",
            run: () =>
              void import("./WorktreeDiscoveryDialog.tsx").then((m) =>
                m.openWorktreeDiscoveryDialog(api, currentProject),
              ),
          },
        );
      } else if (discoveredForRepo.length > 0) {
        items.push({ sep: true });
        for (const cand of discoveredForRepo) {
          const labelName = cand.suggestedName || cand.branch || formatWorkspacePath(cand.path);
          items.push({
            label: `${t("wt.delivery.adopt")} ${labelName}`,
            sub: formatWorkspacePath(cand.path),
            icon: "importData",
            run: () => {
              void runCommand(api.host, "worktree.adopt", {
                sourceWorkspaceId: cand.sourceWorkspaceId,
                path: cand.path,
                name: cand.suggestedName,
                projectId: ws.projectId,
              }).then((r) => {
                if (r.error) api.overlays.toast(r.error, { kind: "err" });
                else {
                  api.overlays.toast(t("wt.delivery.adoptedToast", { name: labelName }), { kind: "ok" });
                  void projDiscovery.refresh(true);
                  void wtTelemetry.refresh(true);
                }
              });
            },
          });
        }
      }
    } else if (wtTelemetry.unmanaged.length > 0) {
      items.push({ sep: true });
      for (const unm of wtTelemetry.unmanaged) {
        const labelName = unm.branch || formatWorkspacePath(unm.path);
        items.push({
          label: `${t("wt.delivery.adopt")} ${labelName}`,
          sub: formatWorkspacePath(unm.path),
          icon: "importData",
          run: () => {
            void runCommand(api.host, "worktree.adopt", {
              sourceWorkspaceId: ws.id,
              path: unm.path,
              name: unm.branch ?? null,
              projectId: ws.projectId,
            }).then((r) => {
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else {
                api.overlays.toast(t("wt.delivery.adoptedToast", { name: labelName }), { kind: "ok" });
                void wtTelemetry.refresh(true);
              }
            });
          },
        });
      }
    }
    if (isBrowsingSibling) {
      items.push(
        { sep: true },
        {
          label: t("wt.followActiveTab"),
          icon: "reset",
          run: () => setBrowsedWsId(null),
        },
        {
          label: t("wt.switchConversation", { branch: ws.branch || ws.name }),
          icon: "agent",
          run: () => switchWorkspace(api, ws.id),
        },
      );
    }
    const compareTarget =
      parentWs ?? wtFamily.find((w) => w.primary && w.id !== ws.id) ?? wtFamily.find((w) => w.id !== ws.id);
    const wtOps: MenuItem[] = [];
    if (compareTarget) {
      if (api.host.client.worktreeDiff) {
        const baseId = ws.worktree ? compareTarget.id : ws.id;
        const targetId = ws.worktree ? ws.id : compareTarget.id;
        wtOps.push({
          label: t("wt.compareWith", { branch: compareTarget.branch || compareTarget.name }),
          icon: "compare",
          run: () => api.openTab(wtDiffKey(baseId, targetId), { dest: "workbench", beside: true }),
        });
      }
      if (api.host.client.worktreeCheckConflicts) {
        wtOps.push({
          label: t("wt.checkConflicts"),
          icon: "branch",
          run: () => {
            void api.host.client
              .worktreeCheckConflicts?.(ws.id, compareTarget.id)
              .then((res) => {
                api.overlays.toast(
                  res.clean
                    ? t("wt.conflictsClean", { branch: compareTarget.branch ?? "main" })
                    : t("wt.conflictsFound", { n: res.conflictedFiles.length, branch: compareTarget.branch ?? "main" }),
                  { kind: res.clean ? "ok" : "err" },
                );
              })
              .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
          },
        });
      }
    }
    if (!ws.archived && !ws.unavailable) {
      wtOps.push(
        { sep: true },
        {
          label: t("wt.delivery.sync"),
          icon: "reload",
          run: () =>
            void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
              m.openWorktreeSyncDialog(api, ws, () => void wtTelemetry.refresh(true)),
            ),
        },
        ...(ws.worktree
          ? [
              {
                label: t("wt.delivery.merge"),
                icon: "commit" as const,
                run: () =>
                  void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
                    m.openWorktreeMergeDialog(api, ws, () => void wtTelemetry.refresh(true)),
                  ),
              },
            ]
          : []),
        {
          label: t("wt.delivery.pushPr"),
          icon: "arrowUp",
          run: () =>
            void import("./WorktreeDeliveryDialogs.tsx").then((m) =>
              m.openWorktreePushPrDialog(api, ws, () => void wtTelemetry.refresh(true)),
            ),
        },
        ...(currentProject && !currentProject.personal
          ? [
              { sep: true as const },
              {
                label: t("wt.disc.menu"),
                icon: "sliders" as const,
                run: () => api.openSettings("general", "set.wtDisc.section"),
              },
            ]
          : []),
      );
    }
    items.push({ sep: true }, ...entityCopyItems(api, { kind: "workspace", workspaceId: ws.id }));
    if (wtOps.length > 0 || (!ws.archived && !ws.unavailable)) {
      items.push(
        { sep: true },
        ...foldSubmenu(t("ws.menu.gitWorktree"), "branch", wtOps),
        ...(!ws.archived && !ws.unavailable
          ? [
              {
                label: t("wt.new"),
                icon: "plus" as const,
                run: () => void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws)),
              },
            ]
          : []),
      );
    }
    if (ws.worktree && !ws.primary) {
      items.push(
        { sep: true },
        {
          label: t("wt.remove.action"),
          icon: "trash" as const,
          danger: true,
          disabled: deviceCapabilityReason(t, wsSource, "operate"),
          run: () => void deleteWorktreeImmediately(api, ws, () => void wtTelemetry.refresh(true)),
        },
      );
    }
    api.overlays.menu(el, items, { align: "end" });
  };

  const wsRemote = api.host.isLocalWorkspace ? !api.host.isLocalWorkspace(ws.id) : isRemote(ws, host);
  const compactPath = formatWorkspacePath(ws.path) || ws.path;

  // Narrow per-panel active primitives so switching unrelated tabs triggers zero re-renders.
  const activeFilePath =
    activeKey && activeType === "file" && wsAndRest(activeKey).ws === ws.id ? wsAndRest(activeKey).rest : null;
  const activeDiffKey = activeKey && activeType === "diff" && wsAndRest(activeKey).ws === ws.id ? activeKey : null;
  const activeAgentId = activeKey && activeType === "agent" ? keyArg(activeKey) : contextAgentId;

  const activeRightTab = (
    WORKBENCH_RIGHT_TAB_ORDER.includes(tab as (typeof WORKBENCH_RIGHT_TAB_ORDER)[number]) ? tab : "files"
  ) as (typeof WORKBENCH_RIGHT_TAB_ORDER)[number];

  return (
    <div className="rb-wb">
      <Collapsible open={showWorkspaceCard} className="rctx-collapse">
        <div className="rctx">
          <button
            type="button"
            className={`rctx-mark${ws.role === "home" ? " is-home" : wsRemote ? " is-remote" : ""}`}
            data-tip={t("avatar.customize")}
            aria-label={`${ws.name} · ${t("avatar.customize")}`}
            onClick={() => {
              void import("./IdentityPickerDialog.tsx").then((m) => m.openWorkspaceIdentityDialog(api, ws));
            }}
          >
            <WorkspaceAvatar workspace={ws} size="lg" worktreeBadge />
          </button>
          <div className="rctx-id">
            <div className="rctx-top">
              <b title={ws.name}>{ws.name}</b>
              {wsRemote && hasMultipleHosts ? <HostChip source={wsSource} fallbackName={ws.hostId} compact /> : null}
              {ws.git?.repoSubpath ? <span className="tag mono">{ws.git.repoSubpath}</span> : null}
              {hasGitTopology || (ws.worktree && !ws.primary) ? (
                wtFamily.length > 1 ||
                discoveredForRepo.length > 0 ||
                wtTelemetry.unmanaged.length > 0 ||
                (!ws.archived && !ws.unavailable) ||
                (ws.worktree && !ws.primary) ? (
                  <button
                    type="button"
                    className="ref rctx-wt-btn"
                    aria-haspopup="menu"
                    data-tip={wtFamily.length > 1 ? t("wt.familyCount", { n: wtFamily.length }) : t("wt.new")}
                    onPointerEnter={() => {
                      if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
                    }}
                    onFocus={() => {
                      if (wsRepoKey) setWtPrimedRepoKey(wsRepoKey);
                    }}
                    onClick={(e) => openWtMenu(e.currentTarget)}
                  >
                    <Icon name="branch" />
                    <span>{branch ?? "HEAD"}</span>
                    {wtFamily.length > 1 ? <span className="rctx-wt-n num">{wtFamily.length}</span> : null}
                    <Icon name="down" cls="xs" />
                  </button>
                ) : (
                  <span className="ref">
                    <Icon name="branch" />
                    <span>{branch ?? "HEAD"}</span>
                  </span>
                )
              ) : null}
            </div>
            <button
              type="button"
              className="rctx-path"
              title={ws.path}
              data-tip={`${ws.path} · ${t("file.copyFullPath")}`}
              aria-label={`${ws.path} · ${t("file.copyFullPath")}`}
              onClick={() =>
                void writeClipboardText(ws.path).then((ok) => {
                  if (ok) {
                    triggerHaptic(api.platform, api.ui, "light");
                    api.overlays.toast(t("ws.pathCopied"), { kind: "ok" });
                  } else {
                    api.overlays.toast(t("common.copyFailed"), { kind: "err" });
                  }
                })
              }
            >
              <span className="rctx-path-text">{compactPath}</span>
            </button>
          </div>
        </div>

        {isBrowsingSibling ? (
          <div className="rctx-wt-banner" role="status">
            <Icon name="branch" cls="xs" />
            <span className="ell">{t("wt.browsingSibling", { branch: ws.branch || ws.name })}</span>
            <button type="button" className="link-btn" onClick={() => setBrowsedWsId(null)}>
              {t("wt.followActiveTab")}
            </button>
          </div>
        ) : null}
      </Collapsible>

      <KeepAlivePanels
        activeKey={activeRightTab}
        order={WORKBENCH_RIGHT_TAB_ORDER}
        motion="horizontal"
        visible={visible}
        className="rb-pane-stack"
        panelClassName="rb-pane"
        entries={[
          {
            key: "files",
            render: (panelVisible) => (
              <FilesPanel
                wsId={ws.id}
                wsPath={ws.path}
                archived={ws.archived}
                unavailable={ws.unavailable}
                activeFilePath={activeFilePath}
                overlay={seat !== "dock"}
                visible={panelVisible}
              />
            ),
          },
          {
            key: "changes",
            render: (panelVisible) => (
              <ChangesPanel workspace={ws} activeKey={activeDiffKey} overlay={seat !== "dock"} visible={panelVisible} />
            ),
          },
          {
            key: "sessions",
            render: (panelVisible) => <SessionsPanel ws={ws} visible={panelVisible} />,
          },
          {
            key: "tree",
            render: (panelVisible) => <AgentStructure activeAgentId={activeAgentId} visible={panelVisible} />,
          },
        ]}
      />
    </div>
  );
});

type DirState =
  | { status: "loading" }
  | { status: "ready"; entries: FileEntry[]; refreshError?: string | null }
  | { status: "error"; message: string };

// Cache notifications and completed reads can deliver the same listing twice.
// Keep the tree (and the mounted rows) intact when a revalidation changes nothing.
function applyListing(dirs: Record<string, DirState>, path: string, entries: FileEntry[]): Record<string, DirState> {
  const current = dirs[path];
  if (current?.status === "ready" && !current.refreshError) {
    if (current.entries === entries) return dirs;
    if (
      current.entries.length === entries.length &&
      entries.every((entry, index) => {
        const old = current.entries[index];
        return (
          old?.path === entry.path && old.kind === entry.kind && old.name === entry.name && old.size === entry.size
        );
      })
    )
      return dirs;
  }
  return { ...dirs, [path]: { status: "ready", entries } };
}

type GitFileStatus = "A" | "M" | "D" | "T" | "U";

type FlatFileTreeItem =
  | {
      kind: "entry";
      key: string;
      entry: FileEntry;
      depth: number;
      expanded: boolean;
      loading: boolean;
    }
  | { kind: "error"; key: string; path: string; depth: number; message: string }
  | { kind: "refreshError"; key: string; path: string; depth: number; message: string };

function treeItemKey(item: FlatFileTreeItem) {
  return `${item.kind}:${item.key}`;
}

function searchItemKey(file: FileEntry) {
  return file.path;
}

function flattenFileTree(
  path: string,
  depth: number,
  dirs: Record<string, DirState>,
  open: Record<string, boolean>,
  dirPrefix: string,
  out: FlatFileTreeItem[],
): number {
  const st = dirs[path];
  // Loading indicators stay on the folder and never occupy a virtual row.
  if (!st || st.status === "loading") return 0;
  if (st.status === "error") {
    out.push({ kind: "error", key: `error:${path}`, path, depth, message: st.message });
    return 0;
  }
  if (st.refreshError) {
    out.push({ kind: "refreshError", key: `rerr:${path}`, path, depth, message: st.refreshError });
  }
  // The Host already returned the listing. Only the window on screen needs DOM nodes.
  let count = st.entries.length;
  for (const entry of st.entries) {
    const isDir = entry.kind === "dir";
    const expanded = isDir && !!open[dirPrefix + entry.path];
    const loading = expanded && (!dirs[entry.path] || dirs[entry.path]?.status === "loading");
    out.push({ kind: "entry", key: entry.path, entry, depth, expanded, loading });
    if (expanded) {
      count += flattenFileTree(entry.path, depth + 1, dirs, open, dirPrefix, out);
    }
  }
  return count;
}

function isExpandedPath(path: string, open: Record<string, boolean>, prefix: string): boolean {
  for (let current = path; current; current = parentDirOf(current)) {
    if (!open[prefix + current]) return false;
  }
  return true;
}

function suggestCopyPath(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${dir}${name.slice(0, dot)}-copy${name.slice(dot)}`;
  return `${dir}${name}-copy`;
}

function HighlightMatch({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="f-hit">{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

export const FilesPanel = memo(function FilesPanel({
  wsId,
  wsPath,
  archived,
  unavailable,
  activeFilePath,
  overlay,
  visible,
  openDest = "workbench",
  onSendToChat,
}: {
  wsId: string;
  wsPath: string;
  archived: boolean;
  unavailable: string | null;
  activeFilePath: string | null;
  overlay: boolean;
  visible: boolean;
  openDest?: DestId;
  onSendToChat?: ((entry: FileEntry) => void) | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const tier = useFormTier();
  const splitCap = useStageSplitCapability();
  const env = useDeviceEnvironment();
  const pullEnabled = tier === "mobile" || env.input.primaryPointer === "coarse";
  const touchMenu = !env.input.canHover || env.input.primaryPointer === "coarse";
  const dirPrefix = `f:${wsId}:`;
  const open = useOpenPrefix(dirPrefix);
  const seedCachedDirs = useCallback((): Record<string, DirState> => {
    if (unavailable) return {};
    const initial: Record<string, DirState> = {};
    const paths = new Set<string>([""]);
    const openState = api.ui.getState().open;
    for (const [k, v] of Object.entries(openState)) {
      if (!v || !k.startsWith(dirPrefix)) continue;
      const path = k.slice(dirPrefix.length);
      if (isExpandedPath(path, openState, dirPrefix)) paths.add(path);
    }
    for (const dirPath of paths) {
      const cached = host.resources?.peek<FileEntry[]>(`dir:${wsId}:${dirPath}`);
      if (cached) initial[dirPath] = { status: "ready", entries: cached.data };
    }
    return initial;
  }, [api.ui, dirPrefix, host.resources, unavailable, wsId]);
  const [dirs, setDirs] = useState<Record<string, DirState>>(() => seedCachedDirs());
  const [recheckingHost, setRecheckingHost] = useState(false);
  const [menuRowPath, setMenuRowPath] = useState<string | null>(null);
  const pendingRefresh = useRef({ all: false, paths: new Set<string>() });
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const dirScope = useRef({ host, wsId, unavailable });
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const subsRef = useRef<Map<string, () => void>>(new Map());
  const mountedRef = useRef(true);
  const [q, setQ] = useState("");
  const deferredQ = useDeferredValue(q);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const closing = useRef<{ top: number; rows: Element[] } | null>(null);
  const needle = deferredQ.trim().toLowerCase();
  const search = useWorkspaceFiles(wsId, visible && !!needle && !unavailable);
  const dirtyPaths = useDirtyFilePaths(wsId);
  const connection = useHostTree((s) => host.connectionForWorkspace?.(wsId) ?? s.connection);
  const changedFiles = useHostTree((s) => s.changesByWorkspace[wsId]?.data?.files ?? null);
  const hasWriteAccess = !unavailable && !archived && (host.canWriteWorkspace?.(wsId) ?? true);
  const canWrite = hasWriteAccess && connection === "live";

  const gitStatusByPath = useMemo(() => {
    const map = new Map<string, GitFileStatus>();
    for (const row of changedFiles ?? []) {
      if (!map.has(row.path) || row.area === "unstaged") map.set(row.path, row.status);
    }
    return map;
  }, [changedFiles]);

  useEffect(() => {
    if (visible) scheduleWorkbenchIdlePrewarm({ files: true });
  }, [visible]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const ctrl of controllersRef.current.values()) ctrl.abort();
      controllersRef.current.clear();
      for (const unsub of subsRef.current.values()) unsub();
      subsRef.current.clear();
    };
  }, []);

  const ensureDirSub = useCallback(
    (path: string) => {
      if (!host.resources || subsRef.current.has(path)) return;
      const key = `dir:${wsId}:${path}`;
      const unsub = host.resources.subscribe(key, () => {
        if (!mountedRef.current) return;
        const entry = host.resources.peek<FileEntry[]>(key);
        if (!entry) return;
        // An invalidation alone is not a successful retry.
        if (!entry.stale) setDirs((prev) => applyListing(prev, path, entry.data));
      });
      subsRef.current.set(path, unsub);
    },
    [host.resources, wsId],
  );

  const load = useCallback(
    (path: string, opts?: { force?: boolean; manual?: boolean }): Promise<boolean> => {
      controllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      controllersRef.current.set(path, controller);
      const key = `dir:${wsId}:${path}`;
      const cached = host.resources?.peek<FileEntry[]>(key);
      ensureDirSub(path);

      // True SWR: never overwrite already-loaded directory entries with a loading placeholder.
      setDirs((prev) => {
        const cur = prev[path];
        if (cur?.status === "ready") return prev;
        if (cached) return { ...prev, [path]: { status: "ready", entries: cached.data } };
        if (cur?.status === "loading") return prev;
        return { ...prev, [path]: { status: "loading" } };
      });
      const readPromise = host.resources
        ? host.resources.read(key, (signal) => host.client.listFiles(wsId, path, signal), {
            tags: ["files", `files:${wsId}`],
            staleTimeMs: 10_000,
            force: !!opts?.force,
            signal: controller.signal,
          })
        : host.client.listFiles(wsId, path, controller.signal);

      return readPromise.then(
        (entries) => {
          if (controllersRef.current.get(path) === controller) controllersRef.current.delete(path);
          if (controller.signal.aborted || !mountedRef.current) return false;
          setDirs((prev) => applyListing(prev, path, entries));
          return true;
        },
        (err: unknown) => {
          if (controllersRef.current.get(path) === controller) controllersRef.current.delete(path);
          if (controller.signal.aborted || !mountedRef.current) return false;
          const message = formatUserError(err, t);
          const transient = !opts?.manual && isTransientHostReadError(err);
          setDirs((prev) => {
            const cur = prev[path];
            if (cur?.status === "ready") {
              if (transient) return prev;
              return { ...prev, [path]: { status: "ready", entries: cur.entries, refreshError: message } };
            }
            return { ...prev, [path]: { status: "error", message } };
          });
          return false;
        },
      );
    },
    [ensureDirSub, host.client, host.resources, t, wsId],
  );

  const refreshLoadedDirs = useCallback(
    (changedPaths?: readonly string[], manual = false): Promise<boolean> => {
      if (unavailable) return Promise.resolve(false);
      const openState = api.ui.getState().open;
      const reload = (dir: string) => load(dir, { force: true, manual });
      if (changedPaths?.length) {
        const unique = new Set(changedPaths.map(parentDirOf));
        const changed = new Set(changedPaths);
        // A directory may have been replaced at the same path. Drop obsolete subtree
        // listings so reopening it reads its new contents.
        const stale = Object.keys(dirsRef.current).filter((dir) => {
          let path = dir;
          while (path) {
            if (changed.has(path)) return true;
            path = parentDirOf(path);
          }
          return false;
        });
        if (stale.length) {
          setDirs((prev) => {
            const next = { ...prev };
            for (const dir of stale) delete next[dir];
            return next;
          });
          for (const dir of stale) {
            if (openState[dirPrefix + dir]) unique.add(dir);
          }
        }
        // File creation and moves can implicitly create parent folders. Refresh the first
        // existing listing that did not yet contain the new path into the tree.
        for (const path of changedPaths.map(parentDirOf)) {
          let parent = "";
          for (const name of path.split("/").filter(Boolean)) {
            const child = parent ? `${parent}/${name}` : name;
            const listing = dirsRef.current[parent];
            if (listing?.status === "ready" && !listing.entries.some((entry) => entry.path === child)) {
              unique.add(parent);
              break;
            }
            parent = child;
          }
        }
        const reads = [...unique].filter((dir) => isExpandedPath(dir, openState, dirPrefix)).map(reload);
        return Promise.all(reads).then((results) => results.every(Boolean));
      }
      const toReload = new Set<string>([""]);
      for (const [k, v] of Object.entries(openState)) {
        if (!v || !k.startsWith(dirPrefix)) continue;
        const path = k.slice(dirPrefix.length);
        if (isExpandedPath(path, openState, dirPrefix)) toReload.add(path);
      }
      return Promise.all([...toReload].map(reload)).then((results) => results.every(Boolean));
    },
    [api.ui, dirPrefix, load, unavailable],
  );

  const flushPendingRefresh = useCallback(() => {
    const pending = pendingRefresh.current;
    if (!pending.all && !pending.paths.size) return;
    const paths = pending.all ? undefined : [...pending.paths];
    pending.all = false;
    pending.paths.clear();
    void refreshLoadedDirs(paths);
  }, [refreshLoadedDirs]);

  const isPanelActive = visible && !unavailable && connection === "live";
  const wasPanelActiveRef = useRef(isPanelActive);
  const previousOpen = useRef(open);

  useEffect(() => {
    const previous = dirScope.current;
    const sameScope = previous.host === host && previous.wsId === wsId;
    if (sameScope && previous.unavailable === unavailable) return;
    dirScope.current = { host, wsId, unavailable };
    if (!sameScope) {
      pendingRefresh.current = { all: false, paths: new Set() };
      wasPanelActiveRef.current = false;
      setQ("");
      setMenuRowPath(null);
      setRecheckingHost(false);
    }
    for (const ctrl of controllersRef.current.values()) ctrl.abort();
    controllersRef.current.clear();
    for (const unsub of subsRef.current.values()) unsub();
    subsRef.current.clear();
    // Retain the tree across a temporary outage of the same workspace.
    if (sameScope && unavailable && Object.values(dirsRef.current).some((d) => d.status === "ready")) return;
    const seeded = seedCachedDirs();
    dirsRef.current = seeded;
    setDirs(seeded);
  }, [host, seedCachedDirs, unavailable, wsId]);

  // Revalidate cached root and open folders selectively after reopening or reconnecting.
  useEffect(() => {
    if (!isPanelActive) return;
    const runRevalidate = () => {
      // Launch the remembered invalidations first so general revalidation joins the active directory reads.
      flushPendingRefresh();
      const listings = dirsRef.current;
      const expanded = api.ui.getState().open;
      const paths = ["", ...Object.keys(listings).filter((path) => path && isExpandedPath(path, expanded, dirPrefix))];
      for (const path of paths) {
        if (controllersRef.current.has(path)) continue;
        const state = listings[path];
        if (state?.status === "error" || (state?.status === "ready" && state.refreshError)) {
          void load(path, { force: true });
        } else if (state?.status !== "ready" || host.resources?.peek<FileEntry[]>(`dir:${wsId}:${path}`)?.stale) {
          void load(path);
        } else {
          ensureDirSub(path);
        }
      }
    };
    if (dirsRef.current[""]?.status !== "ready") {
      runRevalidate();
      return;
    }
    const timer = setTimeout(runRevalidate, REVEAL_REVALIDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [api.ui, dirPrefix, ensureDirSub, flushPendingRefresh, host.resources, isPanelActive, load, wsId]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pending = pendingRefresh.current;
    const schedule = (id: string, paths?: readonly string[], fileSizes?: Readonly<Record<string, number | null>>) => {
      if (id !== wsId || paths?.length === 0) return;
      if (!paths) {
        pending.all = true;
        pending.paths.clear();
      } else if (!pending.all) {
        for (const path of paths) {
          const size = fileSizes && Object.hasOwn(fileSizes, path) ? fileSizes[path] : undefined;
          const parent = parentDirOf(path);
          const listing = dirsRef.current[parent];
          if (size !== undefined && listing?.status === "ready" && !controllersRef.current.has(parent)) {
            const row = listing.entries.find((entry) => entry.path === path);
            if (size === null ? !row && !dirsRef.current[path] : row?.kind === "file" && row.size === size) continue;
          }
          pending.paths.add(path);
          if (pending.paths.size >= MAX_PENDING_FILE_PATHS) {
            // A long-hidden panel can revalidate its open folders in one batch.
            pending.all = true;
            pending.paths.clear();
            break;
          }
        }
      }
      if ((!pending.all && !pending.paths.size) || !visible || unavailable || connection !== "live" || timer !== null)
        return;
      timer = setTimeout(() => {
        timer = null;
        flushPendingRefresh();
      }, 220);
    };
    const unsub = host.subscribeWorkspaceFilesInvalidated?.(schedule);
    const unsubLocal = subscribeWorkspaceFilesChanged((event) => schedule(event.ws, event.paths));
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub?.();
      unsubLocal();
    };
  }, [connection, flushPendingRefresh, host, unavailable, visible, wsId]);

  const setFolderOpen = useCallback(
    (path: string, value: boolean) => {
      api.ui.getState().set((s) => ({ open: { ...s.open, [dirPrefix + path]: value } }));
      const state = dirsRef.current[path];
      if (value && !controllersRef.current.has(path) && (!state || state.status === "error")) void load(path);
    },
    [api.ui, dirPrefix, load],
  );

  const toggle = useCallback(
    (path: string, row: HTMLElement) => {
      const currentlyOpen = !!api.ui.getState().open[dirPrefix + path];
      closing.current = null;
      if (currentlyOpen) {
        // Retain only the mounted descendants until the next layout commit.
        const rows: Element[] = [];
        let next = row.parentElement?.nextElementSibling;
        const level = Number(row.getAttribute("aria-level"));
        while (next && Number(next.firstElementChild?.getAttribute("aria-level")) > level) {
          rows.push(next);
          next = next.nextElementSibling;
        }
        closing.current = { top: scrollRef.current?.scrollTop ?? 0, rows };
      }
      setFolderOpen(path, !currentlyOpen);
    },
    [api.ui, dirPrefix, setFolderOpen],
  );

  const hasOpenFolders = useMemo(() => Object.keys(open).length > 0, [open]);

  const collapseAll = useCallback(() => {
    api.ui.getState().set((s) => {
      const next = { ...s.open };
      let changed = false;
      for (const k of Object.keys(next)) {
        if (k.startsWith(dirPrefix) && next[k]) {
          next[k] = false;
          changed = true;
        }
      }
      return changed ? { open: next } : {};
    });
  }, [api.ui, dirPrefix]);

  useEffect(() => {
    const before = previousOpen.current;
    previousOpen.current = open;
    if (!isPanelActive) return;
    // On reveal/reconnect (`!wasPanelActiveRef.current`), let the deferred reveal revalidation
    // above deduplicate pending invalidations and stale open directories in a single pass.
    const revalidateStale = wasPanelActiveRef.current;
    for (const [k, v] of Object.entries(open)) {
      if (!v || !k.startsWith(dirPrefix)) continue;
      const dirPath = k.slice(dirPrefix.length);
      if (controllersRef.current.has(dirPath) || !isExpandedPath(dirPath, open, dirPrefix)) continue;
      const listing = dirsRef.current[dirPath];
      // Opening one branch must not refresh every expired sibling. Check the
      // full path so reopening a parent still refreshes its expanded children.
      if (
        !listing ||
        (revalidateStale &&
          listing.status === "ready" &&
          !isExpandedPath(dirPath, before, dirPrefix) &&
          host.resources?.peek<FileEntry[]>(`dir:${wsId}:${dirPath}`)?.stale)
      ) {
        void load(dirPath);
      }
    }
  }, [dirPrefix, host.resources, isPanelActive, load, open, wsId]);

  useEffect(() => {
    wasPanelActiveRef.current = isPanelActive;
  }, [isPanelActive]);

  const openFileTab = useCallback(
    (path: string, split?: "right" | "down" | "up", force = false) => {
      api.openTab(fileKey(wsId, path), {
        dest: openDest,
        ...(split ? { split } : { beside: force ? { force: true } : true }),
      });
      if (overlay) {
        api.setRight(false);
        requestAnimationFrame(() =>
          (
            document.querySelector<HTMLElement>('.topbar [data-act="toggle-right"]') ??
            document.querySelector<HTMLElement>('.mob-top [data-act="toggle-right"]')
          )?.focus(),
        );
      }
    },
    [api, openDest, overlay, wsId],
  );

  const promptCreate = useCallback(
    (kind: "file" | "dir", baseDir = "") => {
      if (!canWrite) return;
      const prefix = baseDir ? `${baseDir}/` : "";
      formDialog(api.overlays, {
        title: kind === "file" ? t("files.newFileTitle") : t("files.newFolderTitle"),
        ...(baseDir ? { sub: t("files.createInDir", { dir: baseDir }) } : {}),
        ok: t("files.createOk"),
        fields: [
          {
            id: "path",
            label: kind === "file" ? t("files.filePathLabel") : t("files.folderPathLabel"),
            value: prefix,
            placeholder: kind === "file" ? t("files.newFilePlaceholder") : t("files.newFolderPlaceholder"),
            mono: true,
          },
        ],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          try {
            const res = await host.client.createFile(wsId, target, kind);
            const parent = parentDirOf(res.entry.path);
            if (parent) {
              const parts = parent.split("/");
              let acc = "";
              for (const part of parts) {
                acc = acc ? `${acc}/${part}` : part;
                setFolderOpen(acc, true);
              }
            }
            notifyWorkspaceFilesChanged(host, wsId, [res.entry.path]);
            if (kind === "file") {
              openFileTab(res.entry.path);
              api.overlays.toast(t("files.created", { name: res.entry.name }), { kind: "ok" });
            } else {
              setFolderOpen(res.entry.path, true);
              api.overlays.toast(t("files.created", { name: res.entry.name }), { kind: "ok" });
            }
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api.overlays, canWrite, host, openFileTab, setFolderOpen, t, wsId],
  );

  const promptRename = useCallback(
    (entry: FileEntry) => {
      if (!canWrite) return;
      formDialog(api.overlays, {
        title: t("files.renameTitle"),
        ok: t("common.save"),
        fields: [{ id: "path", label: t("files.pathLabel"), value: entry.path, mono: true }],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          if (target === entry.path) return null;
          try {
            const res = await host.client.renameFile(wsId, entry.path, target);
            const isDir = res.kind === "dir";
            renameFileSessions(wsId, res.from, res.to, isDir);
            if (!isDir) api.replaceKey(fileKey(wsId, res.from), fileKey(wsId, res.to));
            notifyWorkspaceFilesChanged(host, wsId, [res.from, res.to]);
            api.overlays.toast(t("files.renamed", { name: res.to.split("/").at(-1) ?? res.to }), { kind: "ok" });
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api, canWrite, host, t, wsId],
  );

  const duplicateFile = useCallback(
    async (entry: FileEntry) => {
      if (!canWrite || entry.kind !== "file") return;
      const suggested = suggestCopyPath(entry.path);
      formDialog(api.overlays, {
        title: t("files.duplicateTitle"),
        ok: t("files.createOk"),
        fields: [{ id: "path", label: t("files.filePathLabel"), value: suggested, mono: true }],
        submit: async (v) => {
          const target = (v.path ?? "").trim().replace(/^\/+/, "");
          if (!target) return { field: "path", message: t("common.nameRequired") };
          try {
            const source = await host.client.readFile(wsId, entry.path);
            if (source.text === null || source.truncated) {
              return { field: "path", message: t("files.duplicateBinaryUnsupported") };
            }
            const created = await host.client.createFile(wsId, target, "file", { text: source.text });
            notifyWorkspaceFilesChanged(host, wsId, [created.entry.path]);
            openFileTab(created.entry.path);
            api.overlays.toast(t("files.created", { name: created.entry.name }), { kind: "ok" });
            return null;
          } catch (err: unknown) {
            return { field: "path", message: formatUserError(err, t) };
          }
        },
      });
    },
    [api.overlays, canWrite, host, openFileTab, t, wsId],
  );

  const confirmDelete = useCallback(
    async (entry: FileEntry) => {
      if (!canWrite) return;
      const isDir = entry.kind === "dir";
      const ok = await api.overlays.confirm({
        title: t("files.deleteTitle", { name: entry.name }),
        body: isDir ? t("files.deleteDirBody", { path: entry.path }) : t("files.deleteFileBody", { path: entry.path }),
        ok: t("common.delete"),
        danger: true,
      });
      if (!ok) return;
      try {
        await host.client.deleteFile(wsId, entry.path);
        removeFileSessions(wsId, entry.path, isDir);
        if (!isDir) api.closeTab(fileKey(wsId, entry.path), undefined, { silent: true });
        notifyWorkspaceFilesChanged(host, wsId, [entry.path]);
        api.overlays.toast(t("files.deleted", { name: entry.name }));
      } catch (err: unknown) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    },
    [api, canWrite, host, t, wsId],
  );

  const buildMenuItems = useCallback(
    (entry: FileEntry): MenuItem[] => {
      const isDir = entry.kind === "dir";
      const items: MenuItem[] = [];
      if (isDir) {
        if (canWrite) {
          items.push(
            { label: t("files.newFile"), icon: "filePlus", run: () => promptCreate("file", entry.path) },
            { label: t("files.newFolder"), icon: "folderPlus", run: () => promptCreate("dir", entry.path) },
            { sep: true },
          );
        }
      } else {
        items.push(
          { label: t("files.open"), icon: "file", run: () => openFileTab(entry.path) },
          ...(splitCap.mode !== "single"
            ? [
                {
                  label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
                  icon: (splitCap.allowRow ? "splitR" : "splitD") as "splitR" | "splitD",
                  run: () => openFileTab(entry.path, splitCap.allowRow ? "right" : "down"),
                },
              ]
            : []),
          ...(onSendToChat
            ? [
                {
                  label: t("companion.talk"),
                  icon: "comment" as const,
                  disabled: archived,
                  run: () => onSendToChat(entry),
                },
              ]
            : [
                {
                  label: t("file.giveToAgent"),
                  icon: "agent" as const,
                  disabled: archived,
                  run: () => openAgentDraftWithContext(api, wsId, `${fileMentionToken(entry.path)} `),
                },
              ]),
          { sep: true },
        );
      }
      items.push(...fileCopyItems(api, { kind: "file", workspaceId: wsId, path: entry.path }, wsPath, isDir));
      if (!isDir) items.push(...fileTransferMenu(workspaceFileSource(api, wsId, entry.path)));
      items.push(...fileRevealItems(api, wsId, entry.path));
      if (canWrite) {
        items.push({ sep: true });
        if (!isDir) {
          items.push({ label: t("files.duplicate"), icon: "duplicate", run: () => void duplicateFile(entry) });
        }
        items.push(
          { label: t("common.rename"), icon: "edit", run: () => promptRename(entry) },
          { label: t("common.delete"), icon: "trash", danger: true, run: () => void confirmDelete(entry) },
        );
      }
      return items;
    },
    [
      api,
      archived,
      canWrite,
      confirmDelete,
      duplicateFile,
      openFileTab,
      onSendToChat,
      promptCreate,
      promptRename,
      splitCap.allowRow,
      splitCap.mode,
      t,
      wsId,
      wsPath,
    ],
  );

  const handleActivateEntry = useCallback(
    (entry: FileEntry, row: HTMLElement, force = false) => {
      if (entry.kind === "dir") toggle(entry.path, row);
      else openFileTab(entry.path, undefined, force);
    },
    [openFileTab, toggle],
  );

  const handleCreateInDir = useCallback(
    (dirPath: string) => {
      promptCreate("file", dirPath);
    },
    [promptCreate],
  );

  const handleOpenMenu = useCallback(
    (entry: FileEntry, anchor: HTMLElement, point?: { x: number; y: number }) => {
      setMenuRowPath(entry.path);
      api.overlays.menu(anchor, buildMenuItems(entry), {
        ...(point ? { point } : { align: "end" as const }),
        onClose: () => setMenuRowPath((cur) => (cur === entry.path ? null : cur)),
      });
    },
    [api.overlays, buildMenuItems],
  );

  const retryDir = useCallback((path: string) => void load(path, { force: true, manual: true }), [load]);
  const reloadFeedback = useReloadFeedback(wsId);
  const handleManualRefresh = () => {
    triggerHaptic(api.platform, api.ui, "light");
    void reloadFeedback.run(() => (needle ? search.retry() : refreshLoadedDirs(undefined, true)));
  };

  const searchMatches = useMemo(() => {
    if (!needle || !search.files) return [];
    const out: FileEntry[] = [];
    for (const file of search.files) {
      if (file.path.toLowerCase().includes(needle)) out.push(file);
    }
    return out;
  }, [needle, search.files]);

  const { items: flatTreeItems, count } = useMemo(() => {
    const items: FlatFileTreeItem[] = [];
    const count = needle ? 0 : flattenFileTree("", 0, dirs, open, dirPrefix, items);
    return { items, count };
  }, [dirPrefix, dirs, needle, open]);
  useFileTreeMotion(tree, scrollRef, flatTreeItems, visible && !needle ? wsId : null, closing);

  const hasCachedTree = Object.values(dirs).some((d) => d.status === "ready");
  const savedTop = useSidebarScroll(scrollRef, wsId, "files", needle, visible && (!unavailable || hasCachedTree));

  const visibleTreeCount = needle ? searchMatches.length : count;

  const rootEntries = dirs[""]?.status === "ready" ? dirs[""].entries : null;
  const firstEntryPath = needle ? (searchMatches[0]?.path ?? null) : (rootEntries?.[0]?.path ?? null);
  const focusTargetPath = activeFilePath ?? firstEntryPath;

  if (unavailable && !hasCachedTree)
    return (
      <EmptyState
        surface="rail"
        scene="offline"
        tone="attention"
        title={t("right.unavailableTitle")}
        body={unavailable}
      />
    );

  const recheckFilesHost = async () => {
    if (recheckingHost) return;
    setRecheckingHost(true);
    try {
      const hostKey = host.directory?.sourceForWorkspace(wsId)?.key;
      if (host.directory && hostKey) {
        await host.directory.recheck(hostKey).catch(() => {});
      }
      await refreshLoadedDirs(undefined, true);
    } finally {
      if (mountedRef.current) setRecheckingHost(false);
    }
  };

  const rootState = dirs[""];
  const hasTreeContent = needle ? searchMatches.length > 0 : flatTreeItems.length > 0;
  const connectionLive = connection === "live";

  const renderFlatTreeItem = (item: FlatFileTreeItem) => {
    const capped = Math.min(item.depth, MAX_VISUAL_DEPTH);
    switch (item.kind) {
      case "error":
      case "refreshError":
        return (
          <div key={item.key} className="empty-note err ftree-inline-err" style={{ "--d": capped } as CSSProperties}>
            <span className="grow">{item.message}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={!connectionLive}
              onClick={() => retryDir(item.path)}
            >
              {t("common.retry")}
            </button>
          </div>
        );
      case "entry": {
        const isDir = item.entry.kind === "dir";
        return (
          <FileTreeRow
            key={item.key}
            entry={item.entry}
            depth={item.depth}
            expanded={item.expanded}
            loading={item.loading && connectionLive}
            branchActive={isDir && Boolean(activeFilePath?.startsWith(`${item.entry.path}/`))}
            tabIndex={item.entry.path === focusTargetPath ? 0 : -1}
            selected={!isDir && activeFilePath === item.entry.path}
            menuOpen={menuRowPath === item.entry.path}
            tabKey={fileKey(wsId, item.entry.path)}
            needle=""
            folder=""
            isDirty={!isDir && dirtyPaths.has(item.entry.path)}
            gitStatus={!isDir ? gitStatusByPath.get(item.entry.path) : undefined}
            canWrite={canWrite}
            t={t}
            touchMenu={touchMenu}
            onActivate={handleActivateEntry}
            onCreateFile={handleCreateInDir}
            onOpenMenu={handleOpenMenu}
          />
        );
      }
    }
  };

  return (
    <div className="fpanel">
      {unavailable || connection === "unauthorized" || (connection !== "live" && !hasCachedTree) ? (
        <div className="preview-notice fpanel-notice" role="status">
          <Icon name="info" cls="xs" />
          <span className="grow">
            {unavailable ? unavailable : hasCachedTree ? t("right.offlineCached") : t(`conn.${connection}`)}
          </span>
          <button
            type="button"
            className="btn xs ghost"
            disabled={recheckingHost}
            onClick={() => void recheckFilesHost()}
          >
            {recheckingHost ? <span className="spin" /> : null}
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <div className="fhead">
        <div className="fbar">
          <label className="ff fsearch">
            <Icon name="search" />
            <input
              ref={searchInputRef}
              placeholder={t("right.filesFilter")}
              aria-label={t("right.filesFilter")}
              value={q}
              autoComplete="off"
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  if (q) setQ("");
                  else e.currentTarget.blur();
                  e.preventDefault();
                  e.stopPropagation();
                } else if (e.key === "ArrowDown" || (e.key === "Enter" && needle)) {
                  const first = tree.current?.querySelector<HTMLElement>(".row");
                  if (!first) return;
                  e.preventDefault();
                  if (e.key === "Enter") first.click();
                  else (tree.current?.querySelector<HTMLElement>('[tabindex="0"]') ?? first).focus();
                }
              }}
            />
            {q ? (
              <button
                type="button"
                className="sb-filter-clear"
                aria-label={t("sidebar.clearFilter")}
                onClick={(e) => {
                  e.preventDefault();
                  setQ("");
                  searchInputRef.current?.focus();
                }}
              >
                <Icon name="x" cls="xs" />
              </button>
            ) : null}
          </label>
        </div>

        <div className="ftoolbar">
          <div className="ftoolbar-meta">
            {visibleTreeCount > 0 ? (
              <span className="ftoolbar-count num">{t("right.count", { n: visibleTreeCount })}</span>
            ) : null}
            {dirtyPaths.size > 0 ? (
              <span className="f-unsaved-pill" title={t("files.unsavedCount", { n: dirtyPaths.size })}>
                <span className="f-dirty-dot" aria-hidden="true" />
                <span>{t("files.unsavedCount", { n: dirtyPaths.size })}</span>
              </span>
            ) : null}
          </div>
          <div className="ftoolbar-acts">
            {hasWriteAccess ? (
              <>
                <button
                  type="button"
                  className="ibtn sm"
                  data-tip={t("files.newFile")}
                  aria-label={t("files.newFile")}
                  disabled={!canWrite}
                  onClick={() => promptCreate("file")}
                >
                  <Icon name="filePlus" cls="sm" />
                </button>
                <button
                  type="button"
                  className="ibtn sm"
                  data-tip={t("files.newFolder")}
                  aria-label={t("files.newFolder")}
                  disabled={!canWrite}
                  onClick={() => promptCreate("dir")}
                >
                  <Icon name="folderPlus" cls="sm" />
                </button>
                <span className="ftoolbar-sep" aria-hidden="true" />
              </>
            ) : null}
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("files.collapseAll")}
              aria-label={t("files.collapseAll")}
              disabled={!hasOpenFolders || Boolean(needle)}
              onClick={collapseAll}
            >
              <Icon name="collapseAll" cls="sm" />
            </button>
            <ReloadButton
              cls="sm"
              phase={reloadFeedback.phase}
              disabled={!!needle && !search.live}
              label={t("right.refresh")}
              busyLabel={t("right.refreshing")}
              doneLabel={t("right.refreshed")}
              onClick={handleManualRefresh}
            />
          </div>
        </div>
      </div>

      <PullToRefresh
        className="ftree"
        scrollRef={scrollRef}
        disabled={!pullEnabled}
        onRefresh={() => {
          if (needle) void search.retry();
          else void refreshLoadedDirs(undefined, true);
        }}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        <div
          ref={tree}
          className="ftree-inner"
          role="tree"
          aria-label={t("right.files")}
          onKeyDown={(event) => treeKeyDown(event, ".fbar input")}
        >
          {needle && search.error && searchMatches.length > 0 ? (
            <div className="empty-note err ftree-inline-err" role="status">
              <span className="grow">{search.error}</span>
              <button type="button" className="btn xs ghost" disabled={!search.live} onClick={() => search.retry()}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}

          {needle ? (
            searchMatches.length > 0 ? (
              <InspectorTreeRows
                key={`search:${wsId}:${needle}`}
                savedTop={savedTop}
                scrollRef={scrollRef}
                visible={visible}
                items={searchMatches}
                itemKey={searchItemKey}
                renderItem={(file) => (
                  <FileTreeRow
                    entry={file}
                    depth={0}
                    expanded={false}
                    tabIndex={file.path === focusTargetPath ? 0 : -1}
                    selected={activeFilePath === file.path}
                    menuOpen={menuRowPath === file.path}
                    tabKey={fileKey(wsId, file.path)}
                    needle={needle}
                    folder={parentDirOf(file.path)}
                    isDirty={dirtyPaths.has(file.path)}
                    gitStatus={gitStatusByPath.get(file.path)}
                    canWrite={canWrite}
                    t={t}
                    touchMenu={touchMenu}
                    onActivate={handleActivateEntry}
                    onCreateFile={handleCreateInDir}
                    onOpenMenu={handleOpenMenu}
                  />
                )}
              />
            ) : search.error ? (
              <EmptyState
                surface="rail"
                scene="error"
                tone="error"
                role="status"
                title={t("right.noMatch")}
                body={search.error}
                actions={
                  <button type="button" className="btn sm" disabled={!search.live} onClick={() => search.retry()}>
                    {t("common.retry")}
                  </button>
                }
              />
            ) : search.files ? (
              <EmptyState
                surface="rail"
                scene="search"
                role="status"
                title={t("right.noMatch")}
                actions={
                  <button type="button" className="btn sm" onClick={() => setQ("")}>
                    {t("right.clearFilter")}
                  </button>
                }
              />
            ) : (
              <InspectorLoading
                label={t(search.live ? "palette.loadingFiles" : "conn.reconnecting")}
                reconnecting={!search.live}
              />
            )
          ) : rootState?.status === "loading" ? (
            <InspectorLoading label={t("palette.loadingFiles")} />
          ) : hasTreeContent ? (
            <InspectorTreeRows
              key={wsId}
              savedTop={savedTop}
              scrollRef={scrollRef}
              visible={visible}
              items={flatTreeItems}
              itemKey={treeItemKey}
              renderItem={renderFlatTreeItem}
            />
          ) : rootState?.status === "ready" ? (
            <EmptyState
              surface="rail"
              scene="files"
              title={t("right.emptyDir")}
              actions={
                canWrite ? (
                  <button type="button" className="btn sm" onClick={() => promptCreate("file")}>
                    <Icon name="filePlus" cls="sm" />
                    {t("files.newFile")}
                  </button>
                ) : undefined
              }
            />
          ) : null}
        </div>
      </PullToRefresh>

      {needle && search.limited ? (
        <div className="ftree-foot is-warn" role="status">
          <Icon name="info" cls="xs" />
          <span>{t("right.searchLimited")}</span>
        </div>
      ) : null}
    </div>
  );
});

const FileTreeRow = memo(function FileTreeRow({
  entry: e,
  depth: d,
  expanded,
  loading = false,
  branchActive = false,
  tabIndex,
  selected,
  menuOpen,
  tabKey: key,
  needle,
  folder,
  isDirty,
  gitStatus,
  canWrite,
  t,
  touchMenu,
  onActivate,
  onCreateFile,
  onOpenMenu,
}: {
  entry: FileEntry;
  depth: number;
  expanded: boolean;
  loading?: boolean;
  branchActive?: boolean;
  tabIndex: number;
  selected: boolean;
  menuOpen: boolean;
  tabKey: string;
  needle: string;
  folder: string;
  isDirty: boolean;
  gitStatus: GitFileStatus | undefined;
  canWrite: boolean;
  t: T;
  touchMenu: boolean;
  onActivate: (entry: FileEntry, row: HTMLElement, force?: boolean) => void;
  onCreateFile: (dirPath: string) => void;
  onOpenMenu: (entry: FileEntry, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  const api = useShell();
  const rowRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dir = e.kind === "dir";
  const visualDepth = Math.min(d, MAX_VISUAL_DEPTH);
  const rowWsId = wsAndRest(key).ws;
  // Keep the controls mounted after the first interaction, including while a
  // download is pending. Untouched rows only need the always-visible touch menu.
  const [activated, setActivated] = useState(false);
  const actions = !touchMenu && (activated || menuOpen);
  const activate = touchMenu || activated ? undefined : () => setActivated(true);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    },
    [],
  );

  const cancelHoverPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const longPress = useTouchDragLongPress({
    ...(!dir
      ? {
          dragToward: "left" as const,
          getDragPayload: () => ({
            tabKey: key,
            title: e.name,
            fromPaneId: null,
            mention: {
              kind: "file" as const,
              ref: e.path,
              label: e.name,
              token: fileMentionToken(e.path),
            },
            origin: "right-sheet" as const,
          }),
        }
      : {}),
    onLongPress: ({ x, y }) => {
      const el = rowRef.current;
      if (!el) return;
      onOpenMenu(e, el, { x, y });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={rowRef}
      className={`row frow${dir ? " is-dir" : " is-file"}${menuOpen ? " menu-open" : ""}`}
      role="treeitem"
      tabIndex={tabIndex}
      style={{ "--d": visualDepth } as CSSProperties}
      data-d={d}
      data-branch-active={branchActive ? "true" : undefined}
      data-touch-drag={dir ? undefined : ""}
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      aria-level={d + 1}
      aria-expanded={dir ? expanded : undefined}
      aria-busy={loading || undefined}
      aria-selected={selected}
      aria-label={needle ? e.path : e.name}
      draggable={!dir || undefined}
      onDragStart={
        dir
          ? undefined
          : (ev) => {
              ev.dataTransfer.setData(TAB_DRAG_TYPE, key);
              ev.dataTransfer.setData("text/plain", e.path);
            }
      }
      onFocus={activate}
      onMouseEnter={activate}
      onPointerEnter={(ev) => {
        if (ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
        if (dir) return;
        cancelHoverPrefetch();
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null;
          prefetchWorkspaceFile(api.host, rowWsId, e.path, { priority: "hover" });
        }, HOVER_PREFETCH_DELAY_MS);
      }}
      onPointerLeave={dir ? undefined : cancelHoverPrefetch}
      onPointerDown={(ev) => {
        if ((ev.target as Element | null)?.closest(".frow-acts")) return;
        if (!dir && ev.button === 0) {
          cancelHoverPrefetch();
          prefetchWorkspaceFile(api.host, rowWsId, e.path, { priority: "commit" });
        }
        longPress.onPointerDown(ev);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        onActivate(e, ev.currentTarget, ev.altKey);
      }}
      onContextMenu={(ev) => {
        ev.preventDefault();
        onOpenMenu(e, ev.currentTarget, { x: ev.clientX, y: ev.clientY });
      }}
      onKeyDown={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        if (
          ev.key === "Enter" ||
          ev.key === " " ||
          (dir && ((!expanded && ev.key === "ArrowRight") || (expanded && ev.key === "ArrowLeft")))
        ) {
          ev.preventDefault();
          onActivate(e, ev.currentTarget, ev.key === "Enter" && ev.ctrlKey);
        }
      }}
    >
      {visualDepth > 0
        ? VISUAL_GUIDE_LEVELS.slice(0, visualDepth).map((level) => (
            <span
              key={level}
              className="guide"
              data-g={level}
              style={{ "--g": level } as CSSProperties}
              aria-hidden="true"
            />
          ))
        : null}
      <span className="row-pill">
        {dir ? (
          <>
            <span className="tw" data-open={String(expanded)} aria-hidden="true">
              <Icon name="chev" />
            </span>
            <span className="fi f-dir-ic" data-open={String(expanded)} aria-hidden="true">
              <Icon name={expanded ? "folderOpen" : "folder"} />
            </span>
          </>
        ) : (
          <>
            {!needle ? <span className="tw sp" aria-hidden="true" /> : null}
            <span className="fi" aria-hidden="true">
              <FileIcon name={e.name} />
            </span>
          </>
        )}
        <span className="lbl">
          <span className="t" title={needle ? e.path : e.name}>
            {needle ? <HighlightMatch text={e.name} needle={needle} /> : e.name}
          </span>
        </span>
        {loading ? <InspectorLoading inline label={t("palette.loadingFiles")} /> : null}
        {needle && folder ? (
          <span className="meta f-match-path" title={folder}>
            {folder}
          </span>
        ) : null}
        {isDirty ? (
          <span className="f-dirty-dot" role="img" title={t("file.unsaved")} aria-label={t("file.unsaved")} />
        ) : null}
        {gitStatus ? <span className={`fs ${gitStatus}`}>{gitStatus}</span> : null}
        <span className="frow-acts">
          {actions ? (
            <FileActions source={workspaceFileSource(api, rowWsId, e.path)} canDownload={!dir} tabIndex={-1} />
          ) : null}
          {actions && dir && canWrite ? (
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              data-tip={t("files.newFile")}
              aria-label={t("files.newFile")}
              onClick={() => onCreateFile(e.path)}
            >
              <Icon name="filePlus" cls="sm" />
            </button>
          ) : null}
          {actions || touchMenu ? (
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              aria-label={t("file.actions")}
              aria-haspopup="menu"
              onClick={(ev) => onOpenMenu(e, ev.currentTarget)}
            >
              <Icon name="more" cls="sm" />
            </button>
          ) : null}
        </span>
      </span>
    </div>
  );
});

const AgentStructure = memo(function AgentStructure({
  activeAgentId,
  visible,
}: {
  activeAgentId: string | null;
  visible: boolean;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const assignments = useHostTree((s) => s.assignments);
  const terminals = useHostTree((s) => s.terminals);
  const browserSessions = useHostTree((s) => s.browserSessions);
  const computerSessions = useHostTree((s) => s.computerSessions);
  const label = useAgentLabel();
  const [menuAgentId, setMenuAgentId] = useState<string | null>(null);
  const id = activeAgentId;
  const liveContextUsage = useHostTree((s) =>
    id ? s.agents.find((agent) => agent.id === id)?.lastContextUsage : undefined,
  );
  const liveUsage = useHostTree((s) => (id ? s.agents.find((agent) => agent.id === id)?.usage : undefined));
  const [builtinsOpen, setBuiltinsOpen] = useState(false);
  const [prevBuiltinsId, setPrevBuiltinsId] = useState(id);
  if (prevBuiltinsId !== id) {
    setPrevBuiltinsId(id);
    if (builtinsOpen) setBuiltinsOpen(false);
  }
  const ctxKey = id && host.client.agentContext ? `agentContext:${id}` : null;
  const ctxTags = useMemo(() => (id ? ["agentContext", `agent:${id}`] : undefined), [id]);
  const { data: ctx } = useHostResource<AgentContextView>(
    host,
    ctxKey,
    (signal) => {
      if (!id || !host.client.agentContext) return Promise.reject(new Error("agentContext unavailable"));
      return host.client.agentContext(id, signal);
    },
    {
      staleTimeMs: 15_000,
      ...(ctxTags ? { tags: ctxTags } : {}),
      enabled: visible && Boolean(ctxKey),
    },
  );

  const idx = useMemo(() => indexAgents(agents), [agents]);
  const a = id ? idx.byId.get(id) : undefined;
  const openAgentMenu = useCallback(
    (agent: Agent, anchor: HTMLElement, point?: { x: number; y: number }) => {
      setMenuAgentId(agent.id);
      api.overlays.menu(anchor, agentMenuItems(api, agent, { surface: "inspector" }), {
        ...(point ? { point } : { align: "end" as const }),
        onClose: () => setMenuAgentId((cur) => (cur === agent.id ? null : cur)),
      });
    },
    [api],
  );

  const hostSources = useHostTree((s) => s.hostSources);
  const peers = useHostTree((s) => s.peerHosts);
  const executors = useHostTree((s) => s.executors);
  const workspacesById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const agentWs = a ? workspacesById.get(a.workspaceId) : undefined;
  const agentHostSource = agentWs ? host.directory?.sourceForWorkspace(agentWs.id) : undefined;
  const agentHostKey = agentHostSource?.key ?? "local";
  const agentHostProfiles = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.agentProfiles ?? s.agentProfiles ?? EMPTY_AGENT_PROFILES,
  );
  const agentHostCredentials = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.vaultCredentials ?? s.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
  );
  const agentHostBindings = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.executorBindings ?? s.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
  );
  const agentHostPools = useHostTree(
    (s) => host.directory?.hostState?.(agentHostKey)?.accountPools ?? s.accountPools ?? EMPTY_ACCOUNT_POOLS,
  );
  const agentAuth = useMemo(() => {
    const canRun =
      !a?.nativeSubagent && (!agentHostSource?.capabilities || agentHostSource.capabilities.includes("operate"));
    return resolveAgentAuth({
      agent: a,
      workspace: agentWs,
      exec: a ? executors.find((e) => e.id === a.executor) : undefined,
      profiles: agentHostProfiles,
      credentials: agentHostCredentials,
      bindings: agentHostBindings,
      pools: agentHostPools,
      hostKey: agentHostKey,
      canRun,
      t,
    });
  }, [
    a,
    agentHostBindings,
    agentHostCredentials,
    agentHostKey,
    agentHostPools,
    agentHostProfiles,
    agentHostSource?.capabilities,
    agentWs,
    executors,
    t,
  ]);
  const assignmentIndexes = useMemo(() => {
    const incomingByTarget = new Map<string, Assignment>();
    const crossChildrenBySource = new Map<string, Agent[]>();
    const remoteChildrenBySource = new Map<string, Assignment[]>();
    for (const asgn of assignments ?? []) {
      const targetId = asgn.toAgent?.agentId;
      if (targetId && !incomingByTarget.has(targetId)) incomingByTarget.set(targetId, asgn);
      if (asgn.status === "cancelled") continue;
      const targetAgent = targetId ? idx.byId.get(targetId) : undefined;
      if (targetAgent) {
        const list = crossChildrenBySource.get(asgn.fromAgent.agentId);
        if (list) list.push(targetAgent);
        else crossChildrenBySource.set(asgn.fromAgent.agentId, [targetAgent]);
      } else if (asgn.scope === "cross-host") {
        // Preserve unpaired cross-Host delegated children instead of silently dropping them from AgentStructure.
        const list = remoteChildrenBySource.get(asgn.fromAgent.agentId);
        if (list) list.push(asgn);
        else remoteChildrenBySource.set(asgn.fromAgent.agentId, [asgn]);
      }
    }
    return { incomingByTarget, crossChildrenBySource, remoteChildrenBySource };
  }, [assignments, idx]);

  const relatedWorktrees = useMemo(() => {
    if (!visible || !a) return [];
    const idxOwn = buildAgentOwnershipIndex({
      agents,
      workspaces,
      assignments,
      t,
    });
    return idxOwn.relatedWorktreesByAgent.get(a.id) ?? [];
  }, [a, agents, assignments, t, visible, workspaces]);

  if (!a)
    return (
      <EmptyState
        surface="rail"
        scene="agent-tree"
        title={t("right.structureEmptyTitle")}
        body={t("right.structureEmpty")}
      />
    );
  const incomingAsgn = ctx?.assignment ?? assignmentIndexes.incomingByTarget.get(a.id) ?? null;
  const parent = a.parentId ? idx.byId.get(a.parentId) : undefined;
  const delegatedBy =
    !parent && incomingAsgn && incomingAsgn.fromAgent.agentId !== "operator"
      ? idx.byId.get(incomingAsgn.fromAgent.agentId)
      : undefined;
  const delegatedByTitle =
    delegatedBy?.title ??
    ctx?.parentAgentTitle ??
    (incomingAsgn && incomingAsgn.fromAgent.agentId !== "operator" ? incomingAsgn.fromAgent.agentId : null);

  // Anchor the tree at the topmost delegating ancestor (including cross-worktree Assignments).
  const treeRoot = (() => {
    let cur = rootOf(idx, a.id) ?? a;
    const guard = new Set<string>([cur.id]);
    while (true) {
      const inc = assignmentIndexes.incomingByTarget.get(cur.id);
      if (!inc || inc.fromAgent.agentId === "operator" || inc.status === "cancelled") break;
      const next = idx.byId.get(inc.fromAgent.agentId);
      if (!next || guard.has(next.id)) break;
      const nextRoot = rootOf(idx, next.id) ?? next;
      if (guard.has(nextRoot.id)) break;
      guard.add(nextRoot.id);
      cur = nextRoot;
    }
    return cur;
  })();

  const fork = a.forkOf ? idx.byId.get(a.forkOf) : undefined;
  const relatedAsgn =
    resolveLatestCoordinationAssignment(a, assignments) ??
    (treeRoot.id !== a.id ? resolveLatestCoordinationAssignment(treeRoot, assignments) : null);

  const remoteAssignmentStatusLabel = (status: Assignment["status"]): string => {
    switch (status) {
      case "pending_deps":
        return t("orch.status.pending_deps");
      case "queued":
        return t("orch.status.queued");
      case "pending_gate":
        return t("orch.status.pending_gate");
      case "running":
        return t("orch.status.running");
      case "blocked":
        return t("orch.status.waiting");
      case "completed":
        return t("orch.status.completed");
      case "partial":
        return t("orch.report.partial");
      case "failed":
        return t("orch.status.failed");
      case "cancelled":
        return t("orch.status.cancelled");
      default:
        return t("orch.status.unknown");
    }
  };

  const rows: ReactNode[] = [];
  const seenIds = new Set<string>();
  const node = (x: typeof a, d: number) => {
    if (seenIds.has(x.id)) return;
    seenIds.add(x.id);
    const xWs = workspacesById.get(x.workspaceId);
    const isCrossWs = x.workspaceId !== treeRoot.workspaceId;
    rows.push(
      <StructureAgentRow
        key={x.id}
        agent={x}
        depth={d}
        current={x.id === a.id}
        menuOpen={menuAgentId === x.id}
        branch={isCrossWs && xWs?.branch ? xWs.branch : null}
        label={label}
        onOpenMenu={openAgentMenu}
      />,
    );
    for (const k of idx.kids.get(x.id) ?? []) node(k, d + 1);
    for (const k of assignmentIndexes.crossChildrenBySource.get(x.id) ?? []) node(k, d + 1);
    for (const remoteAsgn of assignmentIndexes.remoteChildrenBySource.get(x.id) ?? []) {
      const peer = peers?.find((p) => p.hostId === remoteAsgn.targetHostId);
      const src = hostSources?.find((s) => s.host?.id === remoteAsgn.targetHostId || s.key === remoteAsgn.targetHostId);
      const hostLabel = peer?.alias || peer?.name || src?.alias || src?.name || remoteAsgn.targetHostId;
      rows.push(
        <button
          key={`remote:${remoteAsgn.id}`}
          type="button"
          role="treeitem"
          tabIndex={-1}
          aria-level={d + 2}
          className="struct-row struct-remote-row"
          style={{ paddingInlineStart: `${Math.min(d + 1, 5) * 14 + 8}px` }}
          onClick={() => api.openTab(graphKey(remoteAsgn.coordinationId), { dest: "workbench", beside: true })}
        >
          <Icon name="server" cls="xs" />
          <span className="ell">{remoteAsgn.title}</span>
          <HostChip source={src} fallbackName={hostLabel} />
          <span className={`tag${remoteAsgn.status === "blocked" || remoteAsgn.status === "failed" ? " err" : ""}`}>
            {remoteAssignmentStatusLabel(remoteAsgn.status)}
          </span>
        </button>,
      );
    }
  };
  node(treeRoot, 0);

  const adoption = ctx?.adoption ?? null;
  const access = ctx?.access ?? null;

  const statusTone: "running" | "attention" | "error" | "ok" | "muted" = a.archived
    ? "muted"
    : a.attention === "failure" || a.state === "failed"
      ? "error"
      : a.attention
        ? "attention"
        : a.state === "running"
          ? "running"
          : a.state === "done"
            ? "ok"
            : "muted";

  const originAgent = parent ?? delegatedBy ?? fork ?? null;
  const isForkOrigin = Boolean(!parent && !delegatedBy && fork);
  const originText = parent
    ? t(a.nativeSubagent ? "orch.subagent.spawnedBy" : "right.whyChild", { title: parent.title })
    : delegatedByTitle
      ? t("right.whyChild", { title: delegatedByTitle })
      : fork
        ? forkLineageLabel(t, a, fork.title)
        : t("right.originRoot");

  const showTreeCard = rows.length > 1 || Boolean(relatedAsgn);
  const showAccountRow =
    !a.nativeSubagent && (agentAuth.hasExplicitOverride || agentAuth.canSwitch || agentAuth.hasKnownDefaultAccount);
  const { current: currentNative, prior: priorSessions, role: nativeRole } = agentNativeSessions(a);
  const totalNativeSessions = (currentNative ? 1 : 0) + priorSessions.length;

  const owned = collectAgentRuntimeSessions({ terminals, browserSessions, computerSessions }, a.id, t);
  const forks = agents.filter((other) => !other.archived && other.forkOf === a.id);

  const execTokens = [label.execName(a.executor), a.model, a.effort].filter((v): v is string => Boolean(v));
  const execParts = execTokens.join(" · ");
  const execLead = execTokens.slice(0, -1).join(" · ");
  const execTail = execTokens[execTokens.length - 1] ?? "";

  return (
    <div className="struct-scroll">
      <section
        className="struct-card struct-hero"
        aria-label={a.title}
        draggable
        onDragStart={(ev) => ev.dataTransfer.setData(TAB_DRAG_TYPE, agentKey(a.id))}
        onContextMenu={(ev) => {
          ev.preventDefault();
          openAgentMenu(a, ev.currentTarget, { x: ev.clientX, y: ev.clientY });
        }}
      >
        <div className="struct-hero-top">
          <span className="struct-hero-mark" aria-hidden="true">
            <AgentMark agent={a} label={label.mark(a)} stateLabel={label.state(a)} />
          </span>
          <div className="struct-hero-copy">
            <h3 className="struct-hero-title" title={a.title}>
              {a.title}
            </h3>
            <div className="struct-hero-sub">
              <span className="struct-hero-exec" title={execParts}>
                {execLead ? `${execLead} · ` : ""}
                <span className="struct-hero-exec-tail">
                  {execTail}
                  {a.executor !== "ramulus" ? (
                    <span
                      className="struct-info-hint"
                      data-tip={t("right.externalNote")}
                      title={t("right.externalNote")}
                    >
                      <Icon name="info" cls="xs" />
                    </span>
                  ) : null}
                </span>
              </span>
            </div>
          </div>
          <button
            type="button"
            className="ibtn sm struct-hero-more"
            aria-label={t("agent.actions")}
            aria-haspopup="menu"
            data-tip={t("agent.actions")}
            onClick={(ev) => openAgentMenu(a, ev.currentTarget)}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>

        <div className="struct-hero-pills">
          <span className="struct-status-pill" data-tone={statusTone}>
            <span className="struct-status-dot" aria-hidden="true" />
            <span>{label.state(a)}</span>
          </span>
          {originAgent ? (
            <button
              type="button"
              className="struct-origin-pill is-link"
              title={`${originText} · ${t("right.jumpToOrigin")}`}
              onClick={() => api.openTab(agentKey(originAgent.id), { dest: "workbench", beside: true })}
            >
              <Icon name={isForkOrigin ? "branch" : "reply"} cls="xs" />
              <span className="ell">{originText}</span>
              <Icon name="chev" cls="xs struct-origin-chev" />
            </button>
          ) : (
            <span className="struct-origin-pill" title={delegatedByTitle ? originText : t("right.whyRoot")}>
              <span className="ell">{originText}</span>
            </span>
          )}
        </div>

        <div className="struct-hero-refs">
          {entityCopyItems(api, { kind: "agent", agentId: a.id }).map((item) => (
            <button
              type="button"
              key={item.label}
              aria-label={item.label}
              aria-description={item.preview}
              data-tip={item.label}
              onClick={item.run}
            >
              <Icon name={item.icon ?? "copyId"} cls="xs" />
              <code dir="ltr">{item.preview}</code>
              <Icon name="copy" cls="xs" />
            </button>
          ))}
        </div>
        <div className="struct-hero-acts">
          <button
            type="button"
            className="struct-inspect-btn"
            aria-label={t("context.inspectAction")}
            data-tip={t("context.inspectAction")}
            onClick={() => {
              const agentPane = panes(api.group().root).find((p) => p.tabs[p.act] === agentKey(a.id))?.id;
              api.openTab(contextKey(a.id), {
                dest: "workbench",
                beside: agentPane ? { paneId: agentPane } : true,
              });
            }}
          >
            <Icon name="context" cls="xs" />
            <span>{t("context.inspectAction")}</span>
            {(() => {
              const cu = liveContextUsage;
              const u = liveUsage;
              const used =
                cu?.contextTokens ?? (cu ? cu.inputTokens + cu.outputTokens : u ? u.inputTokens + u.outputTokens : 0);
              const win = cu?.contextWindow ?? u?.contextWindow ?? null;
              if (win && win > 0 && used > 0) {
                return <span className="struct-inspect-pct num">{Math.round((used / win) * 100)}%</span>;
              }
              return null;
            })()}
            <Icon name="chev" cls="xs struct-inspect-chev" />
          </button>
        </div>
      </section>

      {showTreeCard ? (
        <section className="struct-card struct-tree-card" aria-label={t("right.treeSection")}>
          <div className="struct-card-head">
            <Icon name="tree" cls="xs" />
            <strong>{t("right.treeSection")}</strong>
            <span className="struct-count-pill num">{rows.length}</span>
            {relatedAsgn ? (
              <button
                type="button"
                className="struct-head-btn"
                onClick={() => api.openTab(graphKey(relatedAsgn.coordinationId), { dest: "workbench", beside: true })}
              >
                <Icon name="diagram" cls="xs" />
                <span>{t("right.openGraph")}</span>
                <Icon name="arrowDiag" cls="xs" />
              </button>
            ) : null}
          </div>
          <div
            className="ftree struct-tree"
            role="tree"
            aria-label={t("right.structure")}
            onKeyDown={(ev) => treeKeyDown(ev)}
          >
            {rows}
          </div>
        </section>
      ) : null}

      {owned.length > 0 ? (
        <section className="struct-card" aria-label={t("sessions.agentOwned")}>
          <div className="struct-card-head">
            <Icon name="panels" cls="xs" />
            <strong>{t("sessions.agentOwned")}</strong>
            <span className="struct-count-pill num">{owned.length}</span>
          </div>
          <div className="struct-list">
            {owned.map((sess) => (
              <div key={sess.tabKey} className="struct-sess-row">
                <button
                  type="button"
                  className="struct-sess-open"
                  onClick={() => {
                    if (sess.kind === "terminal") {
                      const uiTerms = api.ui.getState().terms;
                      const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
                      api.openTab(termKey(existingLocal ?? sess.id), { dest: "workbench", beside: true });
                      return;
                    }
                    api.openTab(sess.tabKey, { dest: "workbench", beside: true });
                  }}
                >
                  <Icon name={sess.icon} cls="xs" />
                  <span className="ell grow">{sess.title}</span>
                  <span className="struct-sess-state">{sess.stateLabel}</span>
                </button>
                <button
                  type="button"
                  className="ibtn sm"
                  data-tip={t("sessions.endSession")}
                  aria-label={t("sessions.endSession")}
                  onClick={() => {
                    if (sess.kind === "terminal") {
                      const uiTerms = api.ui.getState().terms;
                      const existingLocal = Object.entries(uiTerms).find(([, tab]) => tab.terminalId === sess.id)?.[0];
                      killTerminalTab(api, existingLocal ?? sess.id);
                      return;
                    }
                    if (sess.kind === "browser") {
                      void api.host.client.browser
                        ?.closeSession(sess.id)
                        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                      return;
                    }
                    void api.host.client.computer
                      ?.closeSession(sess.id)
                      .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                  }}
                >
                  <Icon name="x" cls="xs" />
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {relatedWorktrees.length > 0 ? (
        <section className="struct-card" aria-label={t("wt.relatedWorktrees")}>
          <div className="struct-card-head">
            <Icon name="branch" cls="xs" />
            <strong>{t("wt.relatedWorktrees")}</strong>
            <span className="struct-count-pill num">{relatedWorktrees.length}</span>
          </div>
          <div className="struct-list">
            {relatedWorktrees.map((wt) => {
              const wtAgents = agents.filter((other) => !other.archived && other.workspaceId === wt.id);
              const isCreator = wt.createdByAgentId === a.id;
              return (
                <div key={wt.id} className="struct-sess-row">
                  <button
                    type="button"
                    className="struct-sess-open"
                    title={wt.path}
                    onClick={() => switchWorkspace(api, wt.id)}
                  >
                    <Icon name="branch" cls="xs" />
                    <span className="ell grow">{wt.branch || wt.name}</span>
                    <span className="struct-sess-state">
                      {wtAgents.length > 0
                        ? t("project.agentCount", { n: wtAgents.length })
                        : isCreator
                          ? t("wt.owner.createdTag")
                          : t("wt.owner.idleTag")}
                    </span>
                  </button>
                  {api.host.client.worktreeDiff && wt.id !== a.workspaceId ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      data-tip={t("wt.compareWith", { branch: wt.branch || wt.name })}
                      aria-label={t("wt.compareWith", { branch: wt.branch || wt.name })}
                      onClick={() => api.openTab(wtDiffKey(a.workspaceId, wt.id), { dest: "workbench", beside: true })}
                    >
                      <Icon name="compare" cls="xs" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {forks.length > 0 ? (
        <section className="struct-card" aria-label={t("orch.inline.transfers")}>
          <div className="struct-card-head">
            <Icon name="branch" cls="xs" />
            <strong>{t("orch.inline.transfers")}</strong>
            <span className="struct-count-pill num">{forks.length}</span>
          </div>
          <div className="struct-list">
            {forks.map((f) => {
              const fWs = workspaces.find((w) => w.id === f.workspaceId);
              return (
                <button
                  key={f.id}
                  type="button"
                  className="struct-fork-row"
                  onClick={() => api.openTab(agentKey(f.id), { dest: "workbench", beside: true })}
                >
                  <span className="ell grow">{f.title}</span>
                  {fWs?.branch ? <span className="struct-fork-branch mono">{fWs.branch}</span> : null}
                  <Icon name="chev" cls="xs struct-fork-chev" />
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="struct-card struct-runtime-card" aria-label={t("right.runtime")}>
        <div className="struct-card-head">
          <Icon name="sliders" cls="xs" />
          <strong>{t("right.runtime")}</strong>
        </div>

        <div className="struct-kv-list">
          <div className="struct-kv-row">
            <span className="struct-kv-lbl">{t("right.permission")}</span>
            <span className="struct-perm-pill" data-perm={a.permissionMode} title={t(`perm.${a.permissionMode}.desc`)}>
              <Icon name={PERM_ICON[a.permissionMode]} cls="xs" />
              <span>{t(`perm.${a.permissionMode}`)}</span>
            </span>
          </div>

          {access && (access.scopeFence || access.allowedPeerHostIds.length > 0) ? (
            <div className="struct-pill-wrap">
              {access.scopeFence ? (
                <span className="orch-chip">
                  {t(`right.scopeFence.${access.scopeFence.kind}` as "right.scopeFence.spec")}
                </span>
              ) : null}
              {access.allowedPeerHostIds.length > 0 ? (
                <span className="orch-chip">
                  {t("right.allowedPeers")} · {access.allowedPeerHostIds.length}
                </span>
              ) : null}
            </div>
          ) : null}

          {showAccountRow ? (
            <div className="struct-kv-row">
              <span className="struct-kv-lbl">{t("newAgent.authOverride")}</span>
              {agentAuth.canSwitch ? (
                <button
                  type="button"
                  className={
                    agentAuth.hasExplicitOverride
                      ? "profile-warn-pill conv-auth-pill right-auth-pill"
                      : "pill conv-auth-pill right-auth-pill"
                  }
                  aria-label={t("conv.authSwitcherAria")}
                  title={t("conv.authSwitchTitle")}
                  onClick={(ev) =>
                    api.overlays.menu(ev.currentTarget, buildAgentAuthMenuItems(api, a, agentAuth), {
                      align: "end",
                    })
                  }
                >
                  {agentAuth.isolatedProfile ? (
                    <Icon name="shield" cls="xs" />
                  ) : agentAuth.customCredential ? (
                    <span className="conv-auth-logo">
                      <ProviderLogo
                        provider={agentAuth.customCredential.provider}
                        kind={agentAuth.customCredential.kind}
                      />
                    </span>
                  ) : (
                    <Icon name="key" cls="xs" />
                  )}
                  <span className="ell">{agentAuth.activeLabel}</span>
                  <Icon name="down" cls="xs" />
                </button>
              ) : (
                <span className="struct-account-val" title={agentAuth.activeLabel}>
                  {agentAuth.isolatedProfile ? (
                    <Icon name="shield" cls="xs" />
                  ) : agentAuth.customCredential ? (
                    <span className="conv-auth-logo">
                      <ProviderLogo
                        provider={agentAuth.customCredential.provider}
                        kind={agentAuth.customCredential.kind}
                      />
                    </span>
                  ) : (
                    <Icon name="key" cls="xs" />
                  )}
                  <span className="ell">{agentAuth.activeLabel}</span>
                </span>
              )}
            </div>
          ) : null}
        </div>

        {totalNativeSessions > 0 ? (
          <div className="struct-sessions-block">
            <div className="struct-subhead">
              <span>
                {totalNativeSessions > 1
                  ? t("right.nativeSessions")
                  : currentNative
                    ? t("right.native")
                    : t("right.priorSessions")}
              </span>
              {totalNativeSessions > 1 ? <span className="struct-count-pill num">{totalNativeSessions}</span> : null}
            </div>
            <div className="struct-sessions-list">
              {currentNative ? (
                <SessionIdBadge
                  variant="row"
                  executor={currentNative.executor}
                  executorName={label.execName(currentNative.executor)}
                  nativeId={currentNative.nativeId}
                  hostId={agentWs?.hostId ?? agentHostSource?.host?.id}
                  tag={nativeRole ?? (priorSessions.length > 0 ? t("right.sessionCurrent") : undefined)}
                  tagTone={nativeRole ? "muted" : "ok"}
                  active
                />
              ) : null}
              {priorSessions.map((s) => (
                <SessionIdBadge
                  key={nativeSessionKey(s)}
                  variant="row"
                  executor={s.executor}
                  executorName={label.execName(s.executor)}
                  nativeId={s.nativeId}
                  hostId={agentWs?.hostId ?? agentHostSource?.host?.id}
                  tag={s.resumable === false ? undefined : t("companion.session.resumable")}
                  tagTone="accent"
                  openHint={t("right.sessionOpenHint")}
                  onOpen={() => {
                    openRamulusUri(
                      api,
                      formatNativeSessionUri(s.executor, s.nativeId, agentWs?.hostId ?? agentHostSource?.host?.id),
                    );
                  }}
                />
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {adoption
        ? (() => {
            const scenario = adoption.guidanceScenario ?? "default";
            const customSkills = adoption.skills.filter((sk) => sk.source !== "builtin");
            const builtinSkills = adoption.skills.filter((sk) => sk.source === "builtin");
            const hasDetails =
              Boolean(adoption.suite) ||
              Boolean(adoption.profile) ||
              customSkills.length > 0 ||
              builtinSkills.length > 0;
            const inspectSkill = (skillName: string) => {
              const openInLib = () => {
                api.ui.getState().set((s) => ({
                  filter: { ...s.filter, "library:sec": "skills", "library:focusSkill": skillName },
                }));
                api.go("library");
              };
              if (!host.client.getSkill) {
                openInLib();
                return;
              }
              void host.client
                .getSkill(skillName)
                .then((pkg) => {
                  api.overlays.dialog(
                    (close) => (
                      <div className="lib-sync-stack">
                        <div className="lib-builtin-cli-strip">
                          <span className="dim">{t("library.builtin.cliCommandLabel")}</span>
                          <code className="mono">ramulus skills get {pkg.name}</code>
                        </div>
                        <pre className="lib-code-preview">{pkg.entryMarkdown}</pre>
                        <div className="dlg-f">
                          <button
                            type="button"
                            className="btn ghost"
                            onClick={() => {
                              close();
                              openInLib();
                            }}
                          >
                            <Icon name="sparkles" cls="xs" />
                            <span>{t("right.openInLibrary")}</span>
                          </button>
                          <span className="sp" />
                          <button type="button" className="btn primary" onClick={close}>
                            {t("wizard.done")}
                          </button>
                        </div>
                      </div>
                    ),
                    { title: pkg.name, sub: pkg.description, cls: "wide library-editor-dialog" },
                  );
                })
                .catch(() => openInLib());
            };
            return (
              <section className="struct-card struct-adoption-card" aria-label={t("right.adoption")}>
                <div className="struct-card-head">
                  <Icon name="sparkles" cls="xs" />
                  <strong>{t("right.adoption")}</strong>
                  <span
                    className={`orch-pill ${scenario === "default" ? "is-muted" : "is-run"} struct-head-pill`}
                    title={t("right.guidanceScenario")}
                  >
                    {t(`right.scenario.${scenario}`)}
                  </span>
                </div>
                {!hasDetails ? (
                  <p className="struct-muted">{t("right.adoptionEmpty")}</p>
                ) : (
                  <div className="struct-adoption-body">
                    {adoption.suite || adoption.profile ? (
                      <div className="struct-kv-list is-tight">
                        {adoption.suite ? (
                          <div className="struct-kv-row">
                            <span className="struct-kv-lbl">{t("right.suite")}</span>
                            <span className="orch-chip mono" title={`${adoption.suite.name} · ${adoption.suite.mode}`}>
                              <span>
                                {adoption.suite.name} · {adoption.suite.mode}
                              </span>
                            </span>
                          </div>
                        ) : null}
                        {adoption.profile ? (
                          <div className="struct-kv-row">
                            <span className="struct-kv-lbl">{t("right.profile")}</span>
                            <span
                              className="orch-chip mono"
                              title={`${adoption.profile.name}@${adoption.profile.version}`}
                            >
                              <span>
                                {adoption.profile.name}@{adoption.profile.version}
                              </span>
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {customSkills.length > 0 ? (
                      <div className="struct-skills">
                        <div className="struct-subhead">
                          <span>{t("right.skills")}</span>
                          <span className="struct-count-pill num">{customSkills.length}</span>
                        </div>
                        <div className="struct-pill-wrap">
                          {customSkills.map((sk) => (
                            <button
                              key={sk.name}
                              type="button"
                              className={`orch-chip orch-chip-btn mono${sk.source === "library" ? " is-lib" : ""}`}
                              title={t("right.skillInspect", { name: sk.name })}
                              onClick={() => inspectSkill(sk.name)}
                            >
                              {sk.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {builtinSkills.length > 0 ? (
                      <div className="struct-router-disclosure">
                        <button
                          type="button"
                          className="struct-router-toggle"
                          aria-expanded={builtinsOpen}
                          title="ramulus-env"
                          onClick={() => setBuiltinsOpen((prev) => !prev)}
                        >
                          <Icon name="sparkles" cls="xs struct-router-ic" />
                          <span className="struct-router-label">{t("right.builtinSkills")}</span>
                          <span className="struct-count-pill num">{builtinSkills.length}</span>
                          <Icon name="chev" cls="xs struct-router-chev" />
                        </button>
                        <Collapsible open={builtinsOpen}>
                          <div className="struct-pill-wrap struct-router-list">
                            {builtinSkills.map((sk) => (
                              <button
                                key={sk.name}
                                type="button"
                                className="orch-chip orch-chip-btn mono"
                                title={t("right.skillInspect", { name: sk.name })}
                                onClick={() => inspectSkill(sk.name)}
                              >
                                {sk.name}
                              </button>
                            ))}
                          </div>
                        </Collapsible>
                      </div>
                    ) : (
                      <div className="struct-router-disclosure">
                        <div className="struct-router-toggle is-static" title="ramulus-env">
                          <Icon name="puzzle" cls="xs struct-router-ic" />
                          <span className="struct-router-label">{t("right.builtinSkills")}</span>
                          <span className="struct-count-pill">{t("context.builtinOff")}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="struct-adoption-foot is-btn"
                  title={`${t("context.inspectAction")} · ${t("right.guidanceTooltip", { n: adoption.l0Tokens })}`}
                  aria-label={`${t("context.inspectAction")} · ${t("right.guidanceTokens", { n: adoption.l0Tokens })}`}
                  onClick={() => {
                    const agentPane = panes(api.group().root).find((p) => p.tabs[p.act] === agentKey(a.id))?.id;
                    api.openTab(contextKey(a.id), {
                      dest: "workbench",
                      beside: agentPane ? { paneId: agentPane } : true,
                    });
                  }}
                >
                  <span className="struct-adoption-foot-lbl">{t("right.guidanceFootprint")}</span>
                  <span className="struct-adoption-foot-val num">
                    {t("right.guidanceTokens", { n: adoption.l0Tokens })}
                  </span>
                  <span className="struct-adoption-cta">
                    <span>{t("context.inspectShort")}</span>
                    <Icon name="chev" cls="xs struct-adoption-foot-chev" />
                  </span>
                </button>
              </section>
            );
          })()
        : null}
    </div>
  );
});

const StructureAgentRow = memo(function StructureAgentRow({
  agent: x,
  depth: d,
  current,
  menuOpen,
  branch,
  label,
  onOpenMenu,
}: {
  agent: Agent;
  depth: number;
  current: boolean;
  menuOpen: boolean;
  branch: string | null;
  label: ReturnType<typeof useAgentLabel>;
  onOpenMenu: (agent: Agent, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  const api = useShell();
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const visualDepth = Math.min(d, MAX_VISUAL_DEPTH);

  const longPress = useTouchDragLongPress({
    dragToward: "left",
    getDragPayload: () => ({
      tabKey: agentKey(x.id),
      title: x.title,
      fromPaneId: null,
      mention: parseTabKeyMention(agentKey(x.id), api.host.getState()),
      origin: "right-sheet",
    }),
    onLongPress: ({ x: px, y: py }) => {
      const el = rowRef.current;
      if (!el) return;
      onOpenMenu(x, el, { x: px, y: py });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={rowRef}
      className={`row frow struct-row${x.archived ? " archived" : ""}${menuOpen ? " menu-open" : ""}`}
      role="treeitem"
      tabIndex={current ? 0 : -1}
      style={{ "--d": visualDepth } as CSSProperties}
      data-d={d}
      data-touch-drag=""
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      aria-level={d + 1}
      aria-current={current ? true : undefined}
      draggable
      onDragStart={(ev) => ev.dataTransfer.setData(TAB_DRAG_TYPE, agentKey(x.id))}
      onPointerDown={(ev) => {
        if ((ev.target as Element | null)?.closest(".frow-acts")) return;
        longPress.onPointerDown(ev);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        api.openTab(agentKey(x.id), { dest: "workbench", beside: true });
      }}
      onContextMenu={(ev) => {
        ev.preventDefault();
        onOpenMenu(x, ev.currentTarget, { x: ev.clientX, y: ev.clientY });
      }}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          api.openTab(agentKey(x.id), { dest: "workbench", beside: true });
        }
      }}
    >
      {visualDepth > 0
        ? VISUAL_GUIDE_LEVELS.slice(0, visualDepth).map((level) => (
            <span
              key={level}
              className="guide"
              data-g={level}
              style={{ "--g": level } as CSSProperties}
              aria-hidden="true"
            />
          ))
        : null}
      <span className="row-pill">
        <span className="id">
          <AgentMark agent={x} label={label.mark(x)} stateLabel={label.state(x)} />
        </span>
        <span className="lbl">
          <span className="t" title={x.title}>
            {x.title}
          </span>
          {branch ? (
            <span className="struct-branch mono" title={branch}>
              <Icon name="branch" cls="xs" />
              <span className="ell">{branch}</span>
            </span>
          ) : null}
        </span>
        <span className="meta">
          {x.attention ? (
            <span style={{ color: "var(--status-attention)" }}>{t(attentionKey(x.attention))}</span>
          ) : (
            t(stateKey(x.state))
          )}
        </span>
        <span className="frow-acts">
          <button
            type="button"
            className="ibtn sm"
            tabIndex={-1}
            aria-label={t("agent.actions")}
            aria-haspopup="menu"
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenMenu(x, ev.currentTarget);
            }}
          >
            <Icon name="more" cls="sm" />
          </button>
        </span>
      </span>
    </div>
  );
});
