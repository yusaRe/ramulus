// Workbench destination: tabs are Agent conversations, New-Agent drafts, files,
// terminals and framework placeholders, in one window group per Workspace.

import type { HostState } from "@ramulus/client";
import {
  agentArchiveHasActiveWork,
  binaryFilePreview,
  hostFsAbsolutePath,
  nativeGoalSupportsAction,
  requiredDeviceManagementCapability,
  titleFromText,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { formatList, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { Suspense, useEffect } from "react";
import { formatUserError } from "../errors.ts";
import { useHostLabels } from "../host/display-names.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, FileIcon, Icon, SafeFavicon, syncCustomExecutorIcons } from "../icons.tsx";
import { useStableAgent } from "../model/agent-projection.ts";
import { agentCopyItems, entityCopyItems, fileCopyItems } from "../model/entity-copy.ts";
import { fileRevealItems } from "../model/file-reveal.ts";
import { buildWorktreeForest, findWorktreeParent, formatWorkspacePath } from "../model/tree.ts";
import { draftKey, type ShellApi } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import type { DestDef, PaletteItem, TabInfo } from "../shell/types.ts";
import { activeKey, allKeys } from "../state/layout.ts";
import { primaryChord } from "../state/shortcuts.ts";
import { type UiState, useShortcutChord, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import {
  agentMenuItems,
  archiveBlockReason,
  browserSessionMenuItems,
  computerSessionMenuItems,
  confirmAndDeleteProject,
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  openAgentDraftWithContext,
  renameTerminal,
  switchWorkspace,
  terminalMenuItems,
  toggleArchive,
} from "./actions.tsx";
import {
  agentKey,
  diffTarget,
  FLEX_TYPES,
  keyArg,
  keyType,
  termKey,
  wsAndRest,
  wtDiffKey,
  wtDiffTarget,
} from "./keys.ts";
import { useAgentLabel } from "./labels.ts";
import {
  BrowserView,
  ChangesPanel,
  ComputerTabView,
  ContextInspector,
  Conversation,
  DiffView,
  FileView,
  GoalEditorView,
  GraphView,
  NewAgentDraft,
  ProjectDetail,
  TerminalView,
  WorkbenchRight,
  WorktreeDiffView,
} from "./lazy-surfaces.ts";
import { resolveWorkbenchCrumb } from "./model/crumb.ts";
import { pendingFirstPrompt } from "./model/entries.ts";
import { findWorktreeFamily, hostFsDraftWorkspace } from "./model/file-navigation.ts";
import { prefetchWorkbenchTab, scheduleWorkbenchIdlePrewarm } from "./model/file-preload.ts";
import { clearFileSession, describeDirtyFileKey, dirtyFileKeysOf, useFileDirty } from "./model/file-sessions.ts";
import { useWorkbenchInspectorWorkspace } from "./model/inspector-workspace.ts";
import { fileMentionToken } from "./model/mentions.ts";
import {
  browserSessionTitle,
  collectAllRuntimeSessions,
  computerSessionTitle,
  terminalSessionTitle,
} from "./model/runtime-sessions.ts";
import { displayTerminalTitle, type TerminalRuntime, useTerminalRuntime } from "./model/terminal.ts";
import { WorkbenchSidebarBody, WorkbenchSidebarTop } from "./Sidebar.tsx";

function seedFor(host: HostState, ws: string | null): string[] {
  if (!ws) return [];
  const first = host.agents
    .filter((a) => a.workspaceId === ws && !a.archived && !a.parentId)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)[0];
  // Deterministic fallback key so reading an unseeded empty workspace inside useSyncExternalStore selectors stays referentially stable.
  return [first ? agentKey(first.id) : `new:${ws}:initial`];
}

function wsOfKey(key: string, host: HostState, ui?: UiState): string | null {
  const type = keyType(key);
  const arg = keyArg(key);
  if (type === "agent" || type === "goal") return host.agents.find((a) => a.id === arg)?.workspaceId ?? null;
  if (type === "context") {
    return host.agents.find((a) => a.id === arg)?.workspaceId ?? host.workspaces.find((w) => w.id === arg)?.id ?? null;
  }
  if (type === "graph") {
    const asgn = host.assignments?.find((a) => a.coordinationId === arg);
    return asgn?.rootAgent.workspaceId ?? asgn?.targetWorkspaceId ?? null;
  }
  if (type === "new") return ui?.comp[key]?.workspaceId ?? wsAndRest(key).ws;
  if (type === "file" || type === "diff") return wsAndRest(key).ws;
  if (type === "wtdiff") return wtDiffTarget(key).targetWs || wtDiffTarget(key).baseWs || null;
  if (type === "browser")
    return (
      host.browserSessions?.find((b) => b.id === arg)?.workspaceId ??
      (arg.includes(":") ? wsAndRest(key).ws || null : null)
    );
  if (type === "computer") return host.computerSessions?.find((s) => s.id === arg)?.workspaceId ?? null;
  if (type === "term")
    return ui?.terms[arg]?.workspaceId ?? host.terminals?.find((t) => t.id === arg)?.workspaceId ?? null;
  return null;
}

type TerminalMarkState = "idle" | "starting" | "running" | "working" | "unread" | "exited" | "attention" | "error";

function terminalMarkState(runtime: TerminalRuntime): TerminalMarkState {
  switch (runtime.status.kind) {
    case "running":
      return "running";
    case "starting":
      return runtime.controller ? "starting" : "idle";
    case "exited":
      return runtime.status.code ? "error" : "exited";
    case "disconnected":
      return runtime.status.message ? "attention" : "starting";
    case "gone":
      return "attention";
    case "error":
      return "error";
  }
}

function TerminalMark({ state, label }: { state: TerminalMarkState; label: string }) {
  return (
    <span className="tmark" data-state={state} role="img" aria-label={label}>
      <Icon name="term" cls="sm" />
      {state !== "idle" && state !== "exited" ? <span className="tdot" aria-hidden="true" /> : null}
    </span>
  );
}

function useTabWorkspaceId(tabKey: string | null): string | null {
  const uiWs = useUi((s) => {
    if (!tabKey) return null;
    const type = keyType(tabKey);
    if (type === "new") return s.comp[tabKey]?.workspaceId ?? wsAndRest(tabKey).ws;
    if (type === "term") return s.terms[keyArg(tabKey)]?.workspaceId ?? null;
    return null;
  });
  const hostWs = useHostTree((s) => {
    if (!tabKey) return null;
    const type = keyType(tabKey);
    if (type === "new") return null;
    return wsOfKey(tabKey, s);
  });
  return uiWs ?? hostWs;
}

const EMPTY_WORKSPACES: readonly Workspace[] = [];

export function useWorkbenchTabInfo(key: string): TabInfo {
  const api = useShell();
  const t = useT();
  const type = keyType(key);
  const arg = keyArg(key);
  const label = useAgentLabel();
  const agent = useStableAgent(type === "agent" ? arg : undefined);
  const awaitingAgentSnapshot = useHostTree(
    (s) => type === "agent" && s.connection === "connecting" && s.host === null && s.projects.length === 0,
  );
  const project = useHostTree((s) => (type === "project" ? s.projects.find((p) => p.id === arg) : undefined));
  const projectLabels = useHostLabels(Boolean(project?.personal));
  const projectTitle = project?.personal
    ? projectLabels.personal(project, api.host.directory?.sourceForProject(project.id))
    : undefined;
  const projectWorkspaces = useHostTree((s) => (type === "project" ? s.workspaces : EMPTY_WORKSPACES));
  const agentWs = useHostTree((s) =>
    type === "agent" && agent ? s.workspaces.find((w) => w.id === agent.workspaceId) : undefined,
  );
  const diffWsId = type === "diff" ? diffTarget(key).ws : "";
  const diffWsObj = useHostTree((s) => (type === "diff" ? s.workspaces.find((w) => w.id === diffWsId) : undefined));
  const wtDiffPair = type === "wtdiff" ? wtDiffTarget(key) : null;
  const wtBaseObj = useHostTree((s) => (wtDiffPair ? s.workspaces.find((w) => w.id === wtDiffPair.baseWs) : undefined));
  const wtTargetObj = useHostTree((s) =>
    wtDiffPair ? s.workspaces.find((w) => w.id === wtDiffPair.targetWs) : undefined,
  );
  const term = useUi((s) => (type === "term" ? s.terms[arg] : undefined));
  const hostTerm = useHostTree((s) =>
    type === "term"
      ? (s.terminals?.find((item) => item.id === (term?.terminalId ?? arg)) ??
        s.terminals?.find((item) => item.id === arg))
      : undefined,
  );
  const termWsId = term?.workspaceId ?? hostTerm?.workspaceId;
  const termWs = useHostTree((s) => (termWsId ? s.workspaces.find((w) => w.id === termWsId) : undefined));
  const termRuntime = useTerminalRuntime(type === "term" ? arg : null);
  const browserTab = useUi((s) => (type === "browser" ? s.browsers[key] : undefined));
  const hostBrowser = useHostTree((s) =>
    type === "browser" ? s.browserSessions?.find((sess) => sess.id === arg) : undefined,
  );
  const computerSession = useHostTree((s) =>
    type === "computer" ? s.computerSessions?.find((sess) => sess.id === arg) : undefined,
  );
  const sessionOwnerTitle = useHostTree((s) => {
    const rawOwnerId =
      type === "term"
        ? hostTerm?.agentId
        : type === "browser"
          ? hostBrowser?.agentId
          : type === "computer"
            ? computerSession?.agentId
            : null;
    if (!rawOwnerId) return null;
    const direct = s.agents.find((a) => a.id === rawOwnerId);
    if (direct) return direct.title;
    const raw = unscopeIdentifier(rawOwnerId);
    return s.agents.find((a) => unscopeIdentifier(a.id) === raw)?.title ?? null;
  });
  const graphRootTitle = useHostTree((s) => {
    if (type !== "graph") return null;
    const rootId = s.assignments?.find((a) => a.coordinationId === arg)?.rootAgent.agentId;
    return rootId ? (s.agents.find((a) => a.id === rootId)?.title ?? null) : null;
  });
  const contextAgentTitle = useHostTree((s) =>
    type === "context" ? (s.agents.find((a) => a.id === arg)?.title ?? null) : null,
  );
  const goalAgentTitle = useHostTree((s) =>
    type === "goal" ? (s.agents.find((a) => a.id === arg)?.title ?? null) : null,
  );
  const goalTabEditable = useHostTree((s) => {
    if (type !== "goal") return false;
    const target = s.agents.find((a) => a.id === arg);
    if (!target?.nativeGoal || target.nativeGoal.nativeId !== target.nativeRef?.nativeId) return false;
    const list = api.host.executorsForWorkspace?.(target.workspaceId) ?? s.executors;
    const exec = list.find((e) => e.id === target.executor);
    return nativeGoalSupportsAction(target.nativeGoal, "edit", Boolean(exec?.capabilities.goals));
  });
  const fileDirty = useFileDirty(type === "file" ? key : "");
  const activeGroupWs = useUi((s) => (type === "agent" || type === "file" || type === "diff" ? s.ws : null));
  const fileWs = type === "file" ? wsAndRest(key).ws : "";
  const isLocalFileTab = type === "file" && !hostFsAbsolutePath(fileWs, wsAndRest(key).rest);
  const fileWsObj = useHostTree((s) => (isLocalFileTab ? s.workspaces.find((w) => w.id === fileWs) : undefined));
  const fileFamilySig = useHostTree((s) => {
    if (!isLocalFileTab) return "";
    const wsObj = s.workspaces.find((w) => w.id === fileWs);
    const fam = findWorktreeFamily(wsObj, s.workspaces);
    return fam.length > 1 ? fam.map((w) => w.id).join("\0") : "";
  });
  // Select only the primitive boolean so file tabs never re-render on unrelated tab/focus/split updates.
  const hasOtherFamilyTabOpen = useUi((s) => {
    if (!fileFamilySig) return false;
    const openGroup = s.groups[api.scope(s, "workbench")];
    if (!openGroup) return false;
    const familyIds = new Set(fileFamilySig.split("\0"));
    return allKeys(openGroup).some((tk) => {
      const tt = keyType(tk);
      if (tt !== "file" && tt !== "diff") return false;
      const otherWs = wsAndRest(tk).ws;
      return Boolean(otherWs && otherWs !== fileWs && familyIds.has(otherWs));
    });
  });
  const ownerMenu = (api: ShellApi) => {
    const owner = api.host.getState().agents.find((a) => a.id === arg);
    return owner ? agentCopyItems(api, owner) : [];
  };
  switch (type) {
    case "agent": {
      if (agent) {
        const wsSrc = api.host.directory?.sourceForWorkspace(agent.workspaceId);
        const remoteTag = wsSrc && !wsSrc.local ? wsSrc.name : null;
        const showBranchBadge = Boolean(agentWs && (agentWs.worktree || agentWs.id !== activeGroupWs || remoteTag));
        const rawBadge = showBranchBadge
          ? [remoteTag, agentWs?.branch || agentWs?.name].filter(Boolean).join(" · ")
          : undefined;
        const tipParts = [agent.title, agentWs?.branch || agentWs?.name, remoteTag].filter(Boolean);
        return {
          title: agent.title,
          ...(rawBadge ? { badge: rawBadge } : {}),
          ...(tipParts.length > 1 ? { tip: tipParts.join(" · ") } : {}),
          mark: <AgentMark agent={agent} label={label.mark(agent)} stateLabel={label.state(agent)} />,
          unread: !agent.archived && agent.unread,
          menu: (api, paneId) => agentMenuItems(api, agent, { ...(paneId ? { paneId } : {}), surface: "tab" }),
        };
      }
      // A create receipt can precede the Agent row in the Host projection.
      const opening = pendingFirstPrompt(arg);
      if (opening)
        return { title: opening.text.trim() ? titleFromText(opening.text) : t("wb.newAgent"), icon: "agent" };
      if (awaitingAgentSnapshot) {
        return { title: t("history.seg.agent"), icon: "agent" };
      }
      return { title: t("tab.agentGone"), icon: "info" };
    }
    case "new":
      return { title: t("wb.newAgent"), icon: "edit" };
    case "file": {
      const { ws, rest } = wsAndRest(key);
      const name = rest.split("/").pop() ?? key;
      const hostFsPath = hostFsAbsolutePath(ws, rest);
      if (hostFsPath) {
        return {
          title: name,
          tip: fileDirty ? `${hostFsPath} · ${t("file.unsaved")}` : hostFsPath,
          dirty: fileDirty,
          mark: (
            <span className="fmark" aria-hidden="true">
              <FileIcon name={name} />
            </span>
          ),
          menu: (api, paneId) => {
            const draftWs = hostFsDraftWorkspace(api, ws);
            return [
              {
                label: t("file.giveToAgent"),
                icon: "agent",
                disabled: !draftWs,
                run: () => {
                  if (!draftWs) return;
                  openAgentDraftWithContext(
                    api,
                    draftWs,
                    `${fileMentionToken(hostFsPath)} `,
                    undefined,
                    paneId ? { paneId } : undefined,
                  );
                },
              },
              ...fileCopyItems(api, { kind: "file", workspaceId: ws, path: rest }),
              ...fileRevealItems(api, ws, rest),
            ];
          },
        };
      }
      const wsObj = fileWsObj;
      const isCrossWs = Boolean(activeGroupWs && activeGroupWs !== ws);
      const wsBadge =
        isCrossWs || (Boolean(fileFamilySig) && (!wsObj?.primary || hasOtherFamilyTabOpen))
          ? (wsObj?.branch ?? wsObj?.name)
          : undefined;
      const wsPrefix = wsObj ? `${wsObj.name}${wsObj.branch ? ` (${wsObj.branch})` : ""} · ` : "";
      const tip = fileDirty ? `${wsPrefix}${rest} · ${t("file.unsaved")}` : `${wsPrefix}${rest}`;
      return {
        title: name,
        ...(wsBadge ? { badge: wsBadge } : {}),
        tip,
        dirty: fileDirty,
        mark: (
          <span className="fmark" aria-hidden="true">
            <FileIcon name={name} />
          </span>
        ),
        menu: (api, paneId) => {
          const allWs = api.host.getState().workspaces;
          const workspace = allWs.find((w) => w.id === ws);
          const sibs = findWorktreeFamily(workspace, allWs).filter((sib) => sib.id !== ws);
          return [
            {
              label: t("file.giveToAgent"),
              icon: "agent",
              disabled: !workspace || workspace.archived,
              run: () =>
                openAgentDraftWithContext(
                  api,
                  ws,
                  `${fileMentionToken(rest)} `,
                  undefined,
                  paneId ? { paneId } : undefined,
                ),
            },
            ...(sibs.length > 0 && api.host.client.worktreeDiff
              ? foldSubmenu(
                  t("wt.menu.compareFile"),
                  "compare",
                  sibs.slice(0, 5).map((sib) => ({
                    label: t("wt.compareFileWith", { branch: sib.branch || sib.name }),
                    icon: "compare" as const,
                    run: () =>
                      api.openTab(wtDiffKey(sib.primary ? sib.id : ws, sib.primary ? ws : sib.id, rest), {
                        dest: "workbench",
                        beside: paneId ? { paneId } : true,
                      }),
                  })),
                )
              : []),
            { sep: true },
            ...fileCopyItems(api, { kind: "file", workspaceId: ws, path: rest }, workspace?.path),
            ...fileRevealItems(api, ws, rest),
          ];
        },
      };
    }
    case "diff": {
      const { ws, area, path, commit } = diffTarget(key);
      const wsObj = diffWsObj;
      const isCrossWs = Boolean(activeGroupWs && activeGroupWs !== ws);
      const wsBadge = isCrossWs ? (wsObj?.branch ?? wsObj?.name) : undefined;
      const name = path.split("/").pop() ?? path;
      const shortCommit = commit ? commit.slice(0, 7) : null;
      return {
        title: shortCommit
          ? t("tab.commitDiff", { name, commit: shortCommit })
          : t("tab.diff", { name, area: t(`changes.${area}`) }),
        ...(wsBadge ? { badge: wsBadge } : {}),
        tip: [wsObj ? `${wsObj.name}${wsObj.branch ? ` (${wsObj.branch})` : ""}` : null, shortCommit, path]
          .filter(Boolean)
          .join(" · "),
        icon: "commit",
        ...(!commit
          ? {
              menu: (api: ShellApi) => [
                ...fileCopyItems(api, { kind: "diff", workspaceId: ws, path, area }, wsObj?.path),
                ...(api.host
                  .getState()
                  .changesByWorkspace[ws]?.data?.files.some((file) => file.path === path && file.status === "D")
                  ? []
                  : fileRevealItems(api, ws, path)),
              ],
            }
          : {}),
      };
    }
    case "wtdiff": {
      const { baseWs, targetWs, path } = wtDiffPair ?? wtDiffTarget(key);
      const baseObj = wtBaseObj;
      const targetObj = wtTargetObj;
      const baseLbl = baseObj?.branch ?? baseObj?.name ?? baseWs;
      const targetLbl = targetObj?.branch ?? targetObj?.name ?? targetWs;
      const title = path
        ? t("wt.diffFileTab", { name: path.split("/").pop() ?? path, base: baseLbl, target: targetLbl })
        : t("wt.diffTab", { base: baseLbl, target: targetLbl });
      return {
        title,
        tip: path ? `${baseLbl} ↔ ${targetLbl} · ${path}` : `${baseLbl} ↔ ${targetLbl}`,
        icon: "compare",
      };
    }
    case "term": {
      const title = term
        ? displayTerminalTitle(term, hostTerm ? terminalSessionTitle(hostTerm, t("tab.terminal")) : t("tab.terminal"))
        : hostTerm
          ? terminalSessionTitle(hostTerm, t("tab.terminal"))
          : t("tab.terminal");
      const baseMarkState: TerminalMarkState = termRuntime.controller
        ? terminalMarkState(termRuntime)
        : hostTerm
          ? hostTerm.running
            ? "running"
            : hostTerm.exitCode
              ? "error"
              : "exited"
          : terminalMarkState(termRuntime);
      const activity = hostTerm?.running ? hostTerm.activity : null;
      const markState: TerminalMarkState =
        baseMarkState === "running" && activity
          ? activity.state === "needs-input"
            ? "attention"
            : activity.state === "running"
              ? "working"
              : activity.unread
                ? "unread"
                : "running"
          : baseMarkState;
      const activityText =
        markState === "attention" && activity?.state === "needs-input"
          ? activity.summary || t("term.agentNeedsInput")
          : markState === "working"
            ? activity?.summary || t("term.agentWorking")
            : markState === "unread"
              ? t("term.agentFinished")
              : null;
      const statusText =
        activityText ??
        (termRuntime.status.kind === "running" || (!termRuntime.controller && hostTerm?.running)
          ? t("term.running")
          : termRuntime.status.kind === "exited"
            ? t("term.exited", { code: termRuntime.status.code ?? "—" })
            : !termRuntime.controller && hostTerm && !hostTerm.running
              ? t("term.exited", { code: hostTerm.exitCode ?? "—" })
              : termRuntime.status.kind === "disconnected"
                ? t(termRuntime.status.message ? "term.offline" : "term.reconnecting")
                : termRuntime.status.kind === "gone"
                  ? t("term.closed")
                  : termRuntime.status.kind === "error"
                    ? t("term.error")
                    : termRuntime.controller
                      ? t("term.starting")
                      : "");
      const tip = [
        title,
        sessionOwnerTitle ? t("sessions.ownerBy", { name: sessionOwnerTitle }) : null,
        termWs?.path,
        statusText,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        title,
        tip,
        mark: <TerminalMark state={markState} label={statusText ? `${title} · ${statusText}` : title} />,
        menu: (api) => terminalMenuItems(api, arg, { surface: "tab" }),
        onDoubleClick: (api) => renameTerminal(api, arg),
      };
    }
    case "browser": {
      const title = hostBrowser
        ? browserSessionTitle(hostBrowser, browserTab?.title || t("tab.browser"))
        : browserTab?.title || (browserTab?.url ? browserTab.url : t("tab.browser"));
      const fav = hostBrowser?.favicon ?? browserTab?.favicon ?? null;
      const tip = [sessionOwnerTitle ? t("sessions.ownerBy", { name: sessionOwnerTitle }) : null, hostBrowser?.url]
        .filter(Boolean)
        .join(" · ");
      return {
        title,
        ...(tip ? { tip } : {}),
        ...(fav ? { mark: <SafeFavicon src={fav} size={14} className="tab-browser-fav" /> } : { icon: "globe" }),
        ...(hostBrowser
          ? {
              menu: (api, paneId) =>
                browserSessionMenuItems(api, hostBrowser, { ...(paneId ? { paneId } : {}), surface: "tab" }),
            }
          : {}),
      };
    }
    case "computer": {
      const compTitle = computerSession ? computerSessionTitle(computerSession, t("tab.computer")) : t("tab.computer");
      const compTip = [compTitle, sessionOwnerTitle ? t("sessions.ownerBy", { name: sessionOwnerTitle }) : null]
        .filter(Boolean)
        .join(" · ");
      return {
        title: compTitle,
        ...(sessionOwnerTitle ? { tip: compTip } : {}),
        icon: "monitor",
        ...(computerSession
          ? {
              menu: (api, paneId) =>
                computerSessionMenuItems(api, computerSession, { ...(paneId ? { paneId } : {}), surface: "tab" }),
            }
          : {}),
      };
    }
    case "context": {
      return {
        title: contextAgentTitle ? t("context.tabFor", { title: contextAgentTitle }) : t("tab.context"),
        ...(contextAgentTitle ? { tip: t("context.tabFor", { title: contextAgentTitle }) } : {}),
        icon: "context",
        menu: ownerMenu,
      };
    }
    case "goal": {
      const title = goalTabEditable ? t("goal.editTitle") : t("goal.inspectTitle");
      return {
        title,
        tip: goalAgentTitle ? `${title} · ${goalAgentTitle}` : title,
        icon: "goal",
        menu: ownerMenu,
      };
    }
    case "graph":
      return {
        title: graphRootTitle ? `${t("tab.graph")} · ${graphRootTitle}` : t("tab.graph"),
        ...(graphRootTitle ? { tip: t("tab.graphFor", { title: graphRootTitle }) } : {}),
        icon: "diagram",
        menu: (api) => entityCopyItems(api, { kind: "coordination", coordinationId: arg }),
      };
    case "project":
      return {
        title: t("tab.project", { name: projectTitle ?? project?.name ?? "" }),
        menu: (api) => (project ? entityCopyItems(api, { kind: "project", projectId: project.id }) : []),
        ...(project
          ? { mark: <ProjectAvatar project={project} workspaces={projectWorkspaces} size="xs" /> }
          : { icon: "tree" }),
      };
    default:
      return { title: key, icon: "info" };
  }
}

export function WorkbenchTabRender({ tabKey, paneId, hidden }: { tabKey: string; paneId: string; hidden?: boolean }) {
  const t = useT();
  const type = keyType(tabKey);
  const arg = keyArg(tabKey);
  const contextAgent = useStableAgent(type === "context" ? arg : undefined);
  const contextDirectWs = useHostTree((s) => (type === "context" ? s.workspaces.find((w) => w.id === arg) : undefined));
  const activeUiWs = useUi((s) => (type === "context" ? s.ws : null));
  switch (type) {
    case "agent":
      return <Conversation agentId={arg} paneId={paneId} />;
    case "new":
      return <NewAgentDraft key={tabKey} tabKey={tabKey} />;
    case "file": {
      const { ws, rest } = wsAndRest(tabKey);
      const isImg = binaryFilePreview(rest)?.kind === "image";
      return <FileView key={isImg ? `file-img:${ws}` : tabKey} ws={ws} path={rest} paneId={paneId} />;
    }
    case "diff": {
      const target = diffTarget(tabKey);
      return <DiffView key={`diff:${target.ws}`} {...target} paneId={paneId} hidden={hidden ?? false} />;
    }
    case "wtdiff": {
      const { baseWs, targetWs, path } = wtDiffTarget(tabKey);
      return <WorktreeDiffView key={tabKey} baseWs={baseWs} targetWs={targetWs} path={path} paneId={paneId} />;
    }
    case "term":
      return (
        <Suspense
          fallback={
            <div className="term term-loading" role="status">
              <SurfacePending variant="inline" labelKey="term.starting" />
            </div>
          }
        >
          <TerminalView localId={arg} paneId={paneId} />
        </Suspense>
      );
    case "browser":
      return <BrowserView tabKey={tabKey} hidden={!!hidden} paneId={paneId} />;
    case "computer":
      return <ComputerTabView sessionId={arg} hidden={!!hidden} paneId={paneId} />;
    case "context": {
      const wsId = contextAgent?.workspaceId ?? contextDirectWs?.id ?? activeUiWs;
      return <ContextInspector wsId={wsId} agentId={contextAgent?.id ?? null} />;
    }
    case "goal":
      return <GoalEditorView agentId={arg} paneId={paneId} />;
    case "graph":
      return <GraphView coordinationId={arg} paneId={paneId} />;
    case "project":
      return <ProjectDetail projectId={arg} />;
    default:
      return (
        <div className="stage-empty">
          <EmptyState surface="stage" scene="error" tone="attention" title={t("tab.cannotOpen")} />
        </div>
      );
  }
}

export function workbenchTabSlotFamily(key: string): string | null {
  const type = keyType(key);
  if (type === "file") {
    const { ws, rest } = wsAndRest(key);
    return binaryFilePreview(rest)?.kind === "image" ? `file-img:${ws}` : null;
  }
  if (type === "diff") {
    return `diff:${diffTarget(key).ws}`;
  }
  return null;
}

function Crumb({ tabKey }: { tabKey: string | null }) {
  const api = useShell();
  const t = useT();
  const executors = useHostTree((s) => s.executors);
  useEffect(() => {
    syncCustomExecutorIcons(executors);
  }, [executors]);
  useEffect(() => {
    scheduleWorkbenchIdlePrewarm();
  }, []);
  const info = useWorkbenchTabInfo(tabKey ?? "");
  const tabWsId = useTabWorkspaceId(tabKey);
  const uiWs = useUi((s) => s.ws);
  const wsId = tabWsId ?? uiWs;
  const ws = useHostTree((s) => s.workspaces.find((w) => w.id === wsId));
  const workspaces = useHostTree((s) => s.workspaces);
  const project = useHostTree((s) => s.projects.find((p) => p.id === ws?.projectId));
  const labels = useHostLabels();
  const wsSource = ws ? api.host.directory?.sourceForWorkspace(ws.id) : undefined;
  const tabProject = useHostTree((s) =>
    tabKey && keyType(tabKey) === "project" ? s.projects.find((p) => p.id === keyArg(tabKey)) : undefined,
  );
  if (!tabKey) return null;
  if (keyType(tabKey) === "project") {
    return (
      <span className="cur crumb-cur-with-av" title={info.title}>
        {tabProject ? <ProjectAvatar project={tabProject} workspaces={workspaces} size="xs" /> : null}
        <span className="crumb-label">{info.title}</span>
      </span>
    );
  }
  if (!ws) {
    return (
      <span className="cur" title={info.title}>
        {info.title}
      </span>
    );
  }
  const personalName = labels.personal(project, wsSource);
  const wsName = labels.workspace(ws);
  const crumb = resolveWorkbenchCrumb(
    project && personalName ? { ...project, name: personalName } : project,
    wsName === ws.name ? ws : { ...ws, name: wsName },
    workspaces,
  );
  const wsPathTip = formatWorkspacePath(ws.path) || ws.path;
  const hideDupWsAvatar = crumb.duplicateWorkspaceAvatar && !crumb.foldBranchIntoWorkspace;
  const revealWs = () => {
    api.ui.getState().set((s) => ({
      left: true,
      sheet: true,
      open: { ...s.open, [`workbench:w:${ws.id}`]: true, ...(project ? { [`workbench:p:${project.id}`]: true } : {}) },
    }));
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.sbb .row[data-node="w:${ws.id}"]`)?.focus());
  };
  return (
    <>
      {crumb.showProject && project ? (
        <>
          <button
            type="button"
            className="crumb-btn crumb-with-av"
            data-act="crumb-project"
            data-personal-host={personalName && ws.role === "home" ? "true" : undefined}
            data-tip={t("project.detail")}
            onClick={() => api.openTab(`project:${project.id}`, { dest: "workbench", beside: true })}
          >
            <ProjectAvatar project={project} workspaces={workspaces} size="xs" />
            <span className="crumb-label">{personalName ?? project.name}</span>
          </button>
          <span className="sep" data-sep="project" aria-hidden="true">
            <Icon name="chev" />
          </span>
        </>
      ) : null}
      <button
        type="button"
        className={`crumb-btn crumb-with-av${hideDupWsAvatar ? " is-dup-av" : ""}${crumb.foldBranchIntoWorkspace ? " is-branch-ws" : ""}`}
        data-act="crumb-ws"
        data-tip={wsPathTip}
        onClick={revealWs}
      >
        {crumb.foldBranchIntoWorkspace ? (
          <Icon name="branch" cls="crumb-wt-ic" />
        ) : crumb.preferProjectAvatarWhenCollapsed && project ? (
          <ProjectAvatar project={project} workspaces={workspaces} size="xs" />
        ) : (
          <WorkspaceAvatar workspace={ws} size="xs" className={hideDupWsAvatar ? "crumb-av-dup" : ""} />
        )}
        <span className="crumb-label">{wsName}</span>
      </button>
      {crumb.showBranchPill && ws.branch ? (
        <button
          type="button"
          className="br br-btn"
          data-worktree={ws.worktree ? "true" : undefined}
          data-tip={`${t("crumb.branch")} · ${ws.branch}`}
          aria-haspopup={ws.git ? "menu" : undefined}
          onClick={(e) => {
            if (!ws.git) return;
            const fam = findWorktreeFamily(ws, workspaces).filter((w) => !w.archived);
            const forest = buildWorktreeForest(fam);
            const items: MenuItem[] = forest.map(({ ws: sib, depth, parentBranch }) => {
              const sub =
                depth >= 2 && parentBranch
                  ? `${sib.name} · ${t("wt.lineageFrom", { branch: parentBranch })}`
                  : sib.name !== sib.branch
                    ? sib.name
                    : undefined;
              return {
                label: `${depth > 0 ? `${"  ".repeat(Math.min(depth, 3))}↳ ` : ""}${sib.branch || sib.name}`,
                ...(sub ? { sub } : {}),
                mark: <WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />,
                checked: sib.id === ws.id,
                run: () => {
                  if (sib.id === ws.id) return;
                  switchWorkspace(api, sib.id);
                },
              };
            });
            items.push({
              label: t("wt.new"),
              mark: <Icon name="plus" cls="sm" />,
              checked: false,
              run: () => void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, ws)),
            });
            if (ws.worktree && !ws.primary) {
              items.push(
                { sep: true },
                {
                  label: t("wt.remove.action"),
                  icon: "trash",
                  danger: true,
                  disabled: deviceCapabilityReason(t, wsSource, "operate"),
                  run: () => void deleteWorktreeImmediately(api, ws),
                },
              );
            }
            api.overlays.menu(e.currentTarget, items, { align: "start" });
          }}
        >
          <Icon name="branch" />
          <span className="br-name">{ws.branch}</span>
        </button>
      ) : null}
      <span className="sep" data-sep="ws" aria-hidden="true">
        <Icon name="chev" />
      </span>
      <span className="cur" title={info.title}>
        {info.title}
      </span>
    </>
  );
}

function TerminalTopActions({ localId }: { localId: string }) {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const isMobile = tier === "mobile";
  const term = useUi((s) => s.terms[localId]);
  const ws = useHostTree((s) => (term ? s.workspaces.find((w) => w.id === term.workspaceId) : undefined));
  const runtime = useTerminalRuntime(localId);
  const ctrl = runtime.controller;
  const canGive = !!ctrl && (runtime.hasSelection || runtime.hasOutput) && !!ws && !ws.archived;
  const giveTip = runtime.hasSelection ? t("term.giveSelection") : t("term.giveOutput");
  return (
    <>
      {runtime.hasSelection ? (
        <button
          type="button"
          className="ibtn"
          aria-label={t("term.copy")}
          data-tip={t("term.copy")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => ctrl?.copy()}
        >
          <Icon name="copy" cls="sm" />
        </button>
      ) : null}
      {!isMobile ? (
        <button
          type="button"
          className="btn sm ghost term-top-give"
          aria-label={giveTip}
          data-tip={giveTip}
          disabled={!canGive}
          onClick={() => ctrl?.giveToAgent()}
        >
          <Icon name="agent" cls="sm" />
          <span className="term-give-label">{t("wb.giveToAgent")}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="ibtn"
        aria-label={t("term.search")}
        data-tip={t("term.search")}
        data-kbd="⌘F"
        disabled={!ctrl}
        onClick={() => ctrl?.openSearch()}
      >
        <Icon name="search" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-label={t("term.actions")}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(
            e.currentTarget,
            terminalMenuItems(api, localId, {
              includeClipboard: true,
              surface: "topbar",
              hideGive: !isMobile,
              hideSearch: true,
            }),
            {
              align: "end",
            },
          )
        }
      >
        <Icon name="more" cls="sm" />
      </button>
    </>
  );
}

function BrowserTopActions({ sessionId }: { sessionId: string }) {
  const api = useShell();
  const t = useT();
  const session = useHostTree((s) => s.browserSessions?.find((b) => b.id === sessionId));
  if (!session) return null;
  return (
    <>
      <button
        type="button"
        className="ibtn"
        aria-label={t("sessions.endSession")}
        data-tip={t("sessions.endSession")}
        onClick={() =>
          void api.host.client.browser
            ?.closeSession(session.id)
            .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
        }
      >
        <Icon name="stop" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-label={t("common.more")}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(e.currentTarget, browserSessionMenuItems(api, session, { surface: "topbar" }), {
            align: "end",
          })
        }
      >
        <Icon name="more" cls="sm" />
      </button>
    </>
  );
}

function ComputerInlineTopActions({ sessionId }: { sessionId: string }) {
  const api = useShell();
  const t = useT();
  const session = useHostTree((s) => s.computerSessions?.find((c) => c.id === sessionId));
  if (!session) return null;
  return (
    <>
      <button
        type="button"
        className="ibtn"
        aria-label={t("sessions.endSession")}
        data-tip={t("sessions.endSession")}
        onClick={() =>
          void api.host.client.computer
            ?.closeSession(session.id)
            .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
        }
      >
        <Icon name="stop" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-label={t("common.more")}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(e.currentTarget, computerSessionMenuItems(api, session, { surface: "topbar" }), {
            align: "end",
          })
        }
      >
        <Icon name="more" cls="sm" />
      </button>
    </>
  );
}

function TopActions({ tabKey }: { tabKey: string | null }) {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const hideInlineArchive = tier === "mobile" || tier === "medium-sheet";
  const archiveKbd = useShortcutChord("archive-agent");
  const agent = useStableAgent(tabKey && keyType(tabKey) === "agent" ? keyArg(tabKey) : undefined);
  const archiveWhy = useHostTree((s) => (agent ? archiveBlockReason(t, agent, s) : false));
  const archiveWillStop = useHostTree((s) => (agent && !agent.archived ? agentArchiveHasActiveWork(agent, s) : false));
  if (tabKey && keyType(tabKey) === "term") return <TerminalTopActions localId={keyArg(tabKey)} />;
  if (tabKey && keyType(tabKey) === "browser") return <BrowserTopActions sessionId={keyArg(tabKey)} />;
  if (tabKey && keyType(tabKey) === "computer") return <ComputerInlineTopActions sessionId={keyArg(tabKey)} />;
  if (!agent) return null;
  const archiveLabel = agent.archived ? t("agent.restore") : t("agent.archive");
  const archiveTip =
    archiveWhy || (archiveWillStop ? `${archiveLabel} · ${t("agent.archiveSubActive")}` : archiveLabel);
  return (
    <>
      {!hideInlineArchive ? (
        <button
          type="button"
          className="ibtn"
          data-act="agent-archive"
          aria-label={archiveLabel}
          data-tip={archiveTip}
          data-kbd={agent.archived || archiveWhy ? undefined : archiveKbd}
          aria-disabled={archiveWhy ? true : undefined}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, agent.archived ? "light" : "warning");
            void toggleArchive(api, agent);
          }}
        >
          <Icon name={agent.archived ? "reset" : "archive"} cls="sm" />
        </button>
      ) : null}
      <button
        type="button"
        className="ibtn"
        aria-label={t("agent.actions")}
        aria-haspopup="menu"
        onClick={(e) =>
          api.overlays.menu(e.currentTarget, agentMenuItems(api, agent, { surface: "topbar" }), { align: "end" })
        }
      >
        <Icon name="more" cls="sm" />
      </button>
    </>
  );
}

function HeaderAction() {
  const api = useShell();
  const t = useT();
  const paletteKbd = useShortcutChord("command-palette");
  return (
    <button
      type="button"
      className="ibtn"
      data-dest-act=""
      data-tip={t("shell.search")}
      data-kbd={paletteKbd}
      aria-label={t("shell.search")}
      onClick={() => api.openPalette("command")}
    >
      <Icon name="search" cls="sm" />
    </button>
  );
}

function useCount(tab: string): number {
  const enabled = tab === "changes" || tab === "sessions";
  const api = useShell();
  const focusedTabKey = useUi((s) => (enabled && s.dest === "workbench" ? activeKey(api.group(s)) : null));
  const workspaceId = useWorkbenchInspectorWorkspace(focusedTabKey, enabled).ws?.id;
  return useHostTree((s) => {
    if (!enabled) return 0;
    if (tab === "changes") {
      const files = workspaceId ? s.changesByWorkspace[workspaceId]?.data?.files : undefined;
      if (!files?.length) return 0;
      const unique = new Set<string>();
      for (const f of files) unique.add(f.path);
      return unique.size;
    }
    const termCount = (s.terminals ?? []).filter((term) => !workspaceId || term.workspaceId === workspaceId).length;
    const browserCount = (s.browserSessions ?? []).filter(
      (b) => !workspaceId || b.workspaceId === workspaceId || !b.workspaceId,
    ).length;
    const compCount = (s.computerSessions ?? []).filter(
      (c) => c.state !== "closed" && (!workspaceId || c.workspaceId === workspaceId || !c.workspaceId),
    ).length;
    return termCount + browserCount + compCount;
  });
}

function useTerminalCommands() {
  const api = useShell();
  const t = useT();
  const workspaceId = useUi((s) => s.ws);
  const terminals = useUi((s) => s.terms);
  const curTab = useUi((s) => activeKey(api.group(s)));
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const activeAgent = useStableAgent(curTab?.startsWith("agent:") ? curTab.slice(6) : undefined);
  const hostTerminals = useHostTree((s) => s.terminals);
  const browserSessions = useHostTree((s) => s.browserSessions);
  const computerSessions = useHostTree((s) => s.computerSessions);

  const sessionItems = collectAllRuntimeSessions(
    { terminals: hostTerminals, browserSessions, computerSessions },
    t,
  ).map((sess) => {
    const wsName = sess.workspaceId ? workspaces.find((w) => w.id === sess.workspaceId)?.name : null;
    return {
      group: "sessions.live" as const,
      label: wsName ? `${sess.title} · ${wsName}` : sess.title,
      icon: sess.icon,
      run: () => {
        if (sess.kind === "terminal") {
          const existingLocal = Object.entries(terminals).find(([, tab]) => tab.terminalId === sess.id)?.[0];
          api.openTab(termKey(existingLocal ?? sess.id), { dest: "workbench", beside: true });
          return;
        }
        api.openTab(sess.tabKey, { dest: "workbench", beside: true });
      },
    };
  });

  const activeWs = workspaces.find((w) => w.id === (activeAgent?.workspaceId ?? workspaceId));
  const activeProject = curTab?.startsWith("project:")
    ? projects.find((p) => p.id === curTab.slice(8))
    : activeWs
      ? projects.find((p) => p.id === activeWs.projectId)
      : undefined;
  const wtCommands: PaletteItem[] = [];

  if (activeAgent && activeWs?.git && !activeWs.unavailable) {
    wtCommands.push({
      group: "palette.groupCommands",
      label: t("palette.wt.transfer"),
      icon: "fwd",
      run: () =>
        void import("./WorktreeTransferWizard.tsx").then((m) => m.openWorktreeTransferWizard(api, activeAgent)),
    });
  }
  if (activeWs?.git && !activeWs.unavailable && !activeWs.archived) {
    wtCommands.push({
      group: "palette.groupCommands",
      label: t("palette.wt.new"),
      icon: "branch",
      run: () => void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, activeWs)),
    });
    const parentWs = findWorktreeParent(activeWs, workspaces);
    if (parentWs && activeWs.id !== parentWs.id) {
      wtCommands.push({
        group: "palette.groupCommands",
        label: t("palette.wt.diff"),
        icon: "compare",
        run: () => api.openTab(wtDiffKey(parentWs.id, activeWs.id), { dest: "workbench", beside: true }),
      });
    }
    if (activeWs.worktree) {
      wtCommands.push(
        {
          group: "palette.groupCommands",
          label: t("palette.wt.sync"),
          icon: "reload",
          run: () => void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeSyncDialog(api, activeWs)),
        },
        {
          group: "palette.groupCommands",
          label: t("palette.wt.merge"),
          icon: "commit",
          run: () => void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeMergeDialog(api, activeWs)),
        },
      );
    }
    wtCommands.push({
      group: "palette.groupCommands",
      label: t("palette.wt.pushPr"),
      icon: "arrowUp",
      run: () => void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreePushPrDialog(api, activeWs)),
    });
  }
  if (
    activeWs?.worktree &&
    !activeWs.primary &&
    !deviceCapabilityReason(t, api.host.directory?.sourceForWorkspace(activeWs.id), "operate")
  ) {
    wtCommands.push({
      group: "palette.groupCommands",
      label: t("wt.remove.action"),
      sub: activeWs.branch || activeWs.name,
      icon: "trash",
      run: () => void deleteWorktreeImmediately(api, activeWs),
    });
  }
  if (activeProject && !activeProject.personal) {
    const gk = activeProject.groupKey?.trim() || null;
    const memberProjects = gk ? projects.filter((p) => !p.personal && p.groupKey?.trim() === gk) : [activeProject];
    const deleteBlocked = memberProjects.some((mp) =>
      Boolean(
        deviceCapabilityReason(
          t,
          api.host.directory?.sourceForProject(mp.id),
          requiredDeviceManagementCapability("project.delete"),
        ),
      ),
    );
    if (!deleteBlocked) {
      wtCommands.push({
        group: "palette.groupCommands",
        label: t("project.delete"),
        sub: activeProject.name,
        icon: "trash",
        run: () => void confirmAndDeleteProject(api, activeProject, { memberProjects }),
      });
    }
  }
  return [...sessionItems, ...wtCommands];
}

export function workbenchDest(): DestDef {
  return {
    id: "workbench",
    label: "rail.workbench",
    railLabel: "rail.workbench.short",
    icon: "panels",
    tree: "rails",
    SidebarTop: WorkbenchSidebarTop,
    SidebarBody: WorkbenchSidebarBody,
    tabs: {
      seed: seedFor,
      fill: (_host, ws) => (ws ? draftKey(ws) : null),
      useInfo: useWorkbenchTabInfo,
      Render: WorkbenchTabRender,
      bodyFlex: (key) => FLEX_TYPES.has(keyType(key)),
      wsOf: wsOfKey,
      prefetch: prefetchWorkbenchTab,
      slotFamily: workbenchTabSlotFamily,
      beforeClose: (api, keys) => {
        const dirtyKeys = dirtyFileKeysOf(keys);
        if (!dirtyKeys.length) return true;
        const names = dirtyKeys.map((k) => describeDirtyFileKey(k));
        return api.overlays
          .confirm({
            title: api.t("file.unsavedCloseTitle"),
            body:
              names.length === 1
                ? api.t("file.unsavedCloseOne", { path: names[0] ?? "" })
                : api.t("file.unsavedCloseMany", {
                    n: names.length,
                    list: formatList(names.slice(0, 4), resolveLocalePreference(api.ui.getState().prefs.locale)),
                  }),
            ok: api.t("file.discardAndClose"),
            danger: true,
          })
          .then((ok) => {
            if (ok) {
              for (const k of dirtyKeys) clearFileSession(k);
            }
            return ok;
          });
      },
      newTabItems: (api: ShellApi, paneId: string) => {
        const t = api.t;
        const shortcuts = api.ui.getState().prefs.shortcuts;
        // Also used by the phone tab switcher. Each action opens content in this pane.
        return [
          {
            label: t("wb.newAgent"),
            icon: "edit",
            kbd: primaryChord("new-agent", shortcuts),
            run: () => api.actions.newAgent(undefined, { paneId }),
          },
          {
            label: t("tab.browser"),
            icon: "globe",
            kbd: primaryChord("new-browser", shortcuts),
            run: () => api.actions.newBrowser(undefined, { paneId }),
          },
          {
            label: t("wb.newComputer"),
            icon: "monitor",
            run: () => void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api, { paneId })),
          },
          {
            label: t("wb.newTerminal"),
            icon: "term",
            kbd: primaryChord("new-terminal", shortcuts),
            run: () => api.actions.newTerminal(undefined, { paneId }),
          },
          { sep: true },
          {
            label: t("wb.openFile"),
            icon: "file",
            kbd: primaryChord("quick-open", shortcuts),
            run: () => api.openPalette("file", { paneId }),
          },
        ];
      },
    },
    right: {
      tabs: [
        { id: "files", icon: "file", title: "right.files" },
        { id: "changes", icon: "commit", title: "right.changes", preload: () => void ChangesPanel.preload() },
        { id: "sessions", icon: "panels", title: "right.sessions" },
        { id: "tree", icon: "tree", title: "right.structure" },
      ],
      Render: WorkbenchRight,
      useCount,
    },
    Crumb,
    TopActions,
    HeaderAction,
    preload: () => scheduleWorkbenchIdlePrewarm(),
    useCommands: useTerminalCommands,
  };
}
