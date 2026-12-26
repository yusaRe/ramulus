// Workbench creation flows and object menus.

import { type HostSourceSummary, type HostState, newCommandId } from "@ramulus/client";
import {
  type Agent,
  type AgentArchiveBlocker,
  agentArchiveHasActiveWork,
  type BrowserSession,
  type ComputerSession,
  type ContextCarryPreset,
  canLinkWorktreeAgent,
  type DeviceCapability,
  type ExecutorInfo,
  extractGenuiDirectives,
  type GenuiSurfaceDocument,
  type GuidanceScenario,
  getAgentArchiveBlocker,
  getWorkspaceArchiveBlocker,
  isActiveAgentState,
  type Project,
  requiredDeviceManagementCapability,
  type TerminalInfo,
  unscopeIdentifier,
  type Workspace,
  type WorkspaceArchiveBlocker,
} from "@ramulus/core";
import { resolveLocalePreference } from "@ramulus/i18n/runtime";
import { formatUserError } from "../errors.ts";
import { runCommand } from "../host.tsx";
import type { T } from "../i18n.tsx";
import { agentCopyItems, agentNativeCopyItem, entityCopyItems, entityUri } from "../model/entity-copy.ts";
import { readComposerMemory } from "../model/host-composer-memory.ts";
import { findWorktreeParent, resolveLatestCoordinationId, resolveParentAgentId } from "../model/tree.ts";
import { copyClientText } from "../platform-io.ts";
import {
  DRAFT_PREFIX,
  draftKey,
  resolveCreationTargetPaneId,
  type ShellApi,
  type WorkbenchActions,
} from "../shell/api.ts";
import { currentFormTier, currentStageSplitCapability, getShellFormTier } from "../shell/context.ts";
import { buildDeviceEnvironment, getInputModality } from "../shell/environment.ts";
import { findExecutorByRawKey, resolvePreferredModelConfig } from "../state/composer-memory.ts";
import { type DraftMaterial, revokeDraftMaterialUrls } from "../state/draft-store.ts";
import { NATIVE_EXECUTOR_NAMES } from "../state/executor-names.ts";
import { allKeys, findPane, focusedPane, panes } from "../state/layout.ts";
import { primaryChord } from "../state/shortcuts.ts";
import { composerOf, defaultBrowserTab, newId } from "../state/ui-store.ts";
import { formDialog } from "../ui/form-dialog.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { canSwitchAgentExecutor, triggerSwitchAgentForConversation } from "./AgentPicker.tsx";
import { formatContextTokens } from "./CarriedContextCard.tsx";
import type { ChatExportFormat } from "./export-chat.ts";
import { agentKey, browserKey, computerKey, contextKey, graphKey, termKey, wsAndRest, wtDiffKey } from "./keys.ts";
import { openLinkProjectDialog } from "./LinkProjectDialog.tsx";
import { buildAgentAuthMenuItems, resolveAgentAuthFromApi } from "./model/agent-auth.ts";
import { usePendingForks } from "./model/pending-forks.ts";
import { agentContainerKey, promoteIdInOrder } from "./model/sidebar-order.ts";
import { displayTerminalTitle, getTerminalRuntime } from "./model/terminal.ts";
import { browserLocation } from "./model/web-links.ts";

// Per-entity in-flight guards prevent duplicate menu/shortcut mutations on high-RTT remote links.
const inFlightAgentStop = new Set<string>();
const inFlightAgentPin = new Set<string>();
const inFlightAgentFork = new Set<string>();
const inFlightAgentArchive = new Set<string>();
const inFlightWorkspaceArchive = new Set<string>();
const inFlightWorktreeRemove = new Set<string>();
const inFlightProjectDelete = new Set<string>();

export function currentWs(api: ShellApi, paneId?: string): string | null {
  const s = api.host.getState();
  const ui = api.ui.getState();
  const active =
    ui.dest === "workbench"
      ? paneId
        ? (() => {
            const p = findPane(api.group(ui, "workbench"), paneId);
            return p ? (p.tabs[p.act] ?? null) : api.activeKey();
          })()
        : api.activeKey()
      : null;
  const focused = active ? api.dests.workbench.tabs?.wsOf?.(active, s, ui) : null;
  if (focused && s.workspaces.some((workspace) => workspace.id === focused && !workspace.archived)) return focused;
  const ws = ui.ws;
  if (ws && s.workspaces.some((w) => w.id === ws && !w.archived)) return ws;
  const usable = s.workspaces.filter((w) => !w.archived && !w.unavailable);
  const personal = new Set(s.projects.filter((p) => p.personal).map((p) => p.id));
  const work = usable.filter((w) => !personal.has(w.projectId));
  return work.find((w) => w.primary)?.id ?? work[0]?.id ?? usable[0]?.id ?? s.workspaces[0]?.id ?? null;
}

/**
 * Deterministically switches the Workbench to `workspaceId`:
 * 1. Restores the workspace's focused (or first) usable tab belonging to `workspaceId`,
 * 2. Otherwise opens its primary non-archived root Agent,
 * 3. Otherwise opens/reuses a New Agent draft for `workspaceId`.
 * Always switches `dest` and `ws` via `forceWorkspace: true` and clears any sibling inspector override.
 */
export function switchWorkspace(api: ShellApi, workspaceId: string): void {
  const uiState = api.ui.getState();
  const hostState = api.host.getState();
  const tabsDef = api.dests.workbench.tabs;
  const storedGroup = uiState.groups[`workbench@${workspaceId}`];
  const wsOf = (k: string) => tabsDef?.wsOf?.(k, hostState, uiState) ?? null;

  const isUsableTabForTarget = (k: string | null | undefined): k is string => {
    if (!k || wsOf(k) !== workspaceId) return false;
    if (k.startsWith("agent:")) {
      const ag = hostState.agents.find((a) => a.id === k.slice(6));
      return Boolean(ag && !ag.archived);
    }
    return true;
  };

  if (uiState.inspectedWorktreeId !== null) {
    api.ui.getState().set(() => ({ inspectedWorktreeId: null }));
  }

  if (storedGroup) {
    const focused = focusedPane(storedGroup);
    const focusedKey = focused.tabs[focused.act] ?? null;
    if (isUsableTabForTarget(focusedKey)) {
      api.openTab(focusedKey, { dest: "workbench", forceWorkspace: true });
      return;
    }
    const ownTab = allKeys(storedGroup).find(isUsableTabForTarget);
    if (ownTab) {
      api.openTab(ownTab, { dest: "workbench", forceWorkspace: true });
      return;
    }
  }

  const primaryAgent = hostState.agents
    .filter((a) => a.workspaceId === workspaceId && !a.archived && !a.parentId)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)[0];
  if (primaryAgent) {
    api.openTab(agentKey(primaryAgent.id), { dest: "workbench", forceWorkspace: true });
    return;
  }

  api.actions.newAgent(workspaceId);
}

export function createWorkbenchActions(api: ShellApi): WorkbenchActions {
  const t = api.t;
  const openingLinks = new Set<string>();
  function focusOpenedDraft(tab: string) {
    const env = buildDeviceEnvironment(getShellFormTier(api) ?? "wide", api.platform.kind, getInputModality());
    if (env.keyboardAware || env.input.keyboardMode === "virtual") return;
    requestAnimationFrame(() => {
      if (api.activeKey() === tab) api.focusComposer();
    });
  }

  return {
    newAgent(ws, opts) {
      const explicitPaneId = opts?.paneId;
      const target = ws ?? currentWs(api, explicitPaneId);
      if (!target) {
        api.actions.addWorkspace();
        return;
      }
      const uiState = api.ui.getState();
      const hostState = api.host.getState();
      const mountedGroup = uiState.groups[`workbench@${uiState.ws ?? "-"}`];
      const explicitPane =
        uiState.dest === "workbench" && explicitPaneId && mountedGroup
          ? findPane(mountedGroup, explicitPaneId)
          : undefined;
      const focusedInMounted = uiState.dest === "workbench" && mountedGroup ? focusedPane(mountedGroup) : undefined;
      const focusedKey = focusedInMounted ? (focusedInMounted.tabs[focusedInMounted.act] ?? null) : null;
      const focusedWs = focusedKey ? api.dests.workbench.tabs?.wsOf?.(focusedKey, hostState, uiState) : null;
      const stayInMountedGroup =
        uiState.dest === "workbench" &&
        Boolean(
          explicitPane ||
            target === uiState.ws ||
            focusedInMounted?.keepEmpty ||
            (ws === undefined && target === focusedWs),
        );
      const existingGroup = stayInMountedGroup ? mountedGroup : uiState.groups[`workbench@${target}`];
      const targetPane = explicitPane ?? (existingGroup ? focusedPane(existingGroup) : undefined);
      const activeTab = targetPane ? (targetPane.tabs[targetPane.act] ?? null) : null;
      const openOpts =
        stayInMountedGroup && targetPane
          ? { dest: "workbench" as const, paneId: targetPane.id }
          : { dest: "workbench" as const, forceWorkspace: true };
      const isNonEmptyNewDraft = (key: string) =>
        key.startsWith(DRAFT_PREFIX) &&
        ((uiState.drafts[key] ?? "").trim().length > 0 ||
          (uiState.draftMaterials[key]?.length ?? 0) > 0 ||
          Boolean(uiState.submissions[key]));
      const matchesTargetDraft = (k: string) => {
        if (!k.startsWith(DRAFT_PREFIX)) return false;
        const effectiveWs = uiState.comp[k]?.workspaceId ?? wsAndRest(k).ws;
        return effectiveWs === target;
      };
      // Only reuse an existing draft tab that already belongs to the target pane — never jump focus back
      // to a different split pane or clone another pane's draft key into an empty split pane.
      const paneNewTabs = targetPane ? targetPane.tabs.filter(matchesTargetDraft) : [];
      const groupNewTabs = existingGroup ? allKeys(existingGroup).filter(matchesTargetDraft) : [];

      if (opts?.executor) {
        const exec = findExecutorByRawKey(
          api.host.executorsForWorkspace?.(target) ?? hostState.executors,
          opts.executor,
        );
        if (!exec) {
          api.overlays.toast(t("keys.agentUnavailable", { name: NATIVE_EXECUTOR_NAMES[opts.executor] }), {
            kind: "err",
          });
          return;
        }
        // Never retarget another draft or restore an unrelated stashed prompt into this one.
        const existing = paneNewTabs.find((key) => uiState.comp[key]?.executor === exec.id && !isNonEmptyNewDraft(key));
        if (existing) {
          api.openTab(existing, openOpts);
          focusOpenedDraft(existing);
          return;
        }
        const key = draftKey(target);
        const { model, effort, fast } = resolvePreferredModelConfig({
          prefs: readComposerMemory(api, target),
          exec,
          workspaceId: target,
        });
        uiState.set((s) => ({
          comp: {
            ...s.comp,
            [key]: {
              ...composerOf(s, key),
              workspaceId: target,
              executor: exec.id,
              executorTouched: true,
              model,
              effort,
              fast,
            },
          },
        }));
        api.openTab(key, openOpts);
        focusOpenedDraft(key);
        return;
      }

      // Already focused on an empty New Agent draft in the target pane -> focus composer instead of spawning clutter.
      // When switching from another workspace or destination (`!stayInMountedGroup`), always commit `openTab` so `ws`/`dest` actually switch.
      if (activeTab && paneNewTabs.includes(activeTab) && !isNonEmptyNewDraft(activeTab)) {
        if (explicitPane || !stayInMountedGroup) api.openTab(activeTab, openOpts);
        focusOpenedDraft(activeTab);
        return;
      }

      // When another New Agent draft is already open in this target pane (and user isn't explicitly opening a
      // second parallel draft from an active non-empty draft), jump straight back to it inside this pane.
      if (!activeTab || !paneNewTabs.includes(activeTab)) {
        const existingDraft = paneNewTabs.find(isNonEmptyNewDraft) ?? paneNewTabs[0];
        if (existingDraft) {
          api.openTab(existingDraft, openOpts);
          focusOpenedDraft(existingDraft);
          return;
        }
      }

      const key = draftKey(target);
      const stash = uiState.newDraftStash[target];
      const shouldAutoRestore = Boolean(
        stash &&
          !stash.requirePrompt &&
          (stash.text.trim().length > 0 || stash.materials.length > 0) &&
          !groupNewTabs.some(isNonEmptyNewDraft),
      );
      if (shouldAutoRestore && stash) {
        api.ui.getState().set((s) => {
          const nextStash = { ...s.newDraftStash };
          delete nextStash[target];
          return {
            newDraftStash: nextStash,
            drafts: stash.text ? { ...s.drafts, [key]: stash.text } : s.drafts,
            ...(stash.materials.length > 0 ? { draftMaterials: { ...s.draftMaterials, [key]: stash.materials } } : {}),
            comp: {
              ...s.comp,
              [key]: {
                ...composerOf(s, key),
                workspaceId: target,
                suite: stash.suite ?? null,
                profile: stash.profile ?? null,
                orchTouched: Boolean(stash.suite || stash.profile),
              },
            },
          };
        });
        api.overlays.toast(t("draft.restoredToast"), {
          kind: "info",
          ms: 4500,
          action: {
            label: t("common.clear"),
            run: () => {
              api.ui.getState().set((s) => {
                const drafts = { ...s.drafts };
                delete drafts[key];
                const draftMaterials = { ...s.draftMaterials };
                revokeDraftMaterialUrls(draftMaterials[key]);
                delete draftMaterials[key];
                const curComp = composerOf(s, key);
                return {
                  drafts,
                  draftMaterials,
                  comp: {
                    ...s.comp,
                    [key]: {
                      ...curComp,
                      mode: "agent",
                      suite: null,
                      profile: null,
                      orchTouched: false,
                    },
                  },
                };
              });
            },
          },
        });
      }
      api.openTab(key, openOpts);
    },
    newTerminal(ws, opts) {
      const target = ws ?? currentWs(api, opts?.paneId);
      if (!target) {
        api.actions.addWorkspace();
        return;
      }
      const source = api.host.directory?.sourceForWorkspace(target);
      if (
        source &&
        (source.connection !== "live" || (source.capabilities && !source.capabilities.includes("operate")))
      ) {
        api.overlays.toast(t("host.terminalUnavailable"), { kind: "err" });
        return;
      }
      const id = newId("t");
      api.ui
        .getState()
        .set((s) => ({ terms: { ...s.terms, [id]: { workspaceId: target, title: null, terminalId: null } } }));
      const targetPaneId = resolveCreationTargetPaneId(api, opts?.paneId);
      api.openTab(`term:${id}`, {
        dest: "workbench",
        ...(targetPaneId ? { paneId: targetPaneId } : { beside: true }),
      });
    },
    newBrowser(ws, opts) {
      const origin = api.ui.getState();
      const dest = opts?.dest ?? (origin.dest === "companion" ? "companion" : "workbench");
      const location = ws === undefined && dest === "companion" ? browserLocation(api, opts ?? {}) : null;
      const target = location ? location.ws : ws === undefined ? currentWs(api, opts?.paneId) : ws;
      const hostKey = opts?.hostKey ?? location?.source?.key;
      const scope = api.scope(origin, dest);
      const targetPaneId =
        opts?.paneId ?? (!opts?.beside && dest === "workbench" ? resolveCreationTargetPaneId(api) : undefined);
      const openOpts = { dest, ...(targetPaneId ? { paneId: targetPaneId } : { beside: opts?.beside ?? true }) };
      const show = (key: string) => {
        const current = api.ui.getState();
        if (current.dest !== origin.dest || api.scope(current, dest) !== scope) return;
        api.openTab(key, openOpts);
      };
      const browserClient = api.host.client.browser;
      const url = opts?.url?.trim();
      const profileId = origin.browserData.activeProfileId;
      if (browserClient) {
        // A repeated click can arrive before the Host publishes the new session.
        const request = url && JSON.stringify([scope, target, hostKey, profileId, url]);
        if (request && openingLinks.has(request)) return;
        if (request) openingLinks.add(request);
        void browserClient
          .openSession({
            profileId,
            ...(target ? { workspaceId: target } : hostKey ? { hostKey } : {}),
            ...(url ? { url } : {}),
            ...(opts?.name ? { name: opts.name } : {}),
            lazy: !url || Boolean(api.platform.browser?.nativeWebview),
          })
          .then((session) => show(browserKey(session.id)))
          .catch((err) => {
            api.overlays.toast(formatUserError(err, t), { kind: "err" });
          })
          .finally(() => {
            if (request) openingLinks.delete(request);
          });
        return;
      }
      const key = `browser:${target ?? ""}:${newId("b")}`;
      if (url)
        origin.set((s) => ({
          browsers: {
            ...s.browsers,
            [key]: { ...defaultBrowserTab(profileId, s.browserData.settings), url, title: url },
          },
        }));
      show(key);
    },
    createProject() {
      void import("./CreationDialogs.tsx").then((m) => m.openCreateProjectDialog(api));
    },
    addWorkspace(projectId, opts) {
      void import("./CreationDialogs.tsx").then((m) => m.openAddWorkspaceDialog(api, projectId, opts));
    },
  };
}

export function writeClipboardText(text: string): Promise<boolean> {
  return copyClientText(text);
}

export function willUseNativeFork(
  exec: ExecutorInfo | undefined,
  agent: Pick<Agent, "nativeRef" | "pendingNativeFork" | "state" | "nativeSubagent">,
  opts?: { isHead?: boolean },
): boolean {
  if (agent.nativeSubagent) return false;
  if (!exec?.capabilities.fork) return false;
  if (!agent.nativeRef && !agent.pendingNativeFork) return false;
  if (isActiveAgentState(agent.state)) return false;
  if (opts?.isHead === false && !exec.capabilities.forkFromTurn) return false;
  return true;
}

export async function forkAgentWithFeedback(
  api: ShellApi,
  agent: Pick<
    Agent,
    | "id"
    | "title"
    | "workspaceId"
    | "parentId"
    | "executor"
    | "nativeRef"
    | "pendingNativeFork"
    | "state"
    | "nativeSubagent"
  >,
  opts?: {
    title?: string | null;
    fromTurnId?: string | null;
    fromTurnIndex?: number | null;
    isHead?: boolean;
    reason?: "fork" | "edit_resend";
    beside?: boolean | { paneId: string };
    openTab?: boolean;
    toastError?: boolean;
  },
): Promise<{ agentId: string | null; error: string | null }> {
  const flightKey = opts?.fromTurnId ? `${agent.id}:${opts.fromTurnId}` : agent.id;
  if (inFlightAgentFork.has(flightKey)) return { agentId: null, error: null };
  inFlightAgentFork.add(flightKey);
  const exec = api.host.getState().executors.find((e) => e.id === agent.executor);
  const strategyHint = willUseNativeFork(exec, agent, opts?.isHead !== undefined ? { isHead: opts.isHead } : undefined)
    ? "native"
    : "context_carry";
  const pendingId = usePendingForks.getState().begin({
    sourceAgentId: agent.id,
    sourceTitle: agent.title,
    title: opts?.title?.trim() || `${agent.title} (Fork)`,
    workspaceId: agent.workspaceId,
    parentId: agent.nativeSubagent ? null : agent.parentId,
    executor: agent.executor,
    fromTurnId: opts?.fromTurnId ?? null,
    fromTurnIndex: opts?.fromTurnIndex ?? null,
    strategyHint,
    reason: opts?.reason ?? "fork",
  });
  try {
    const r = await runCommand(api.host, "agent.fork", {
      agentId: agent.id,
      ...(opts?.fromTurnId ? { fromTurnId: opts.fromTurnId } : {}),
      ...(opts?.title ? { title: opts.title } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
    });
    if (r.error) {
      if (opts?.toastError !== false) api.overlays.toast(r.error, { kind: "err" });
      return { agentId: null, error: r.error };
    }
    const newAgentId = r.receipt?.result?.agentId ?? null;
    if (newAgentId) {
      usePendingForks.getState().markRecent(newAgentId);
      void api.host.loadConversation(newAgentId, { silent: true, prefetch: true });
      if (opts?.openTab !== false) {
        api.openTab(agentKey(newAgentId), {
          dest: "workbench",
          ...(opts?.beside !== undefined ? { beside: opts.beside } : {}),
        });
      }
    }
    return { agentId: newAgentId, error: null };
  } finally {
    usePendingForks.getState().end(pendingId);
    inFlightAgentFork.delete(flightKey);
  }
}

export function forkStrategyLabel(
  t: T,
  exec: ExecutorInfo | undefined,
  agent: Pick<Agent, "nativeRef" | "pendingNativeFork" | "state" | "nativeSubagent">,
  opts?: { isHead?: boolean; turnIndex?: number | null },
): string {
  const native = willUseNativeFork(exec, agent, opts?.isHead !== undefined ? { isHead: opts.isHead } : undefined);
  if (opts?.turnIndex != null && opts.turnIndex > 0) {
    return native
      ? t("msg.forkHereNative", { turn: opts.turnIndex })
      : t("msg.forkHereCarry", { turn: opts.turnIndex });
  }
  return native ? t("agent.forkNativeSub") : t("agent.forkCarrySub");
}

export function forkLineageLabel(t: T, agent: Pick<Agent, "forkMode">, sourceTitle: string): string {
  if (agent.forkMode === "native") return t("agent.forkOfNative", { title: sourceTitle });
  if (agent.forkMode === "context_carry") return t("agent.forkOfCarry", { title: sourceTitle });
  return t("agent.forkOf", { title: sourceTitle });
}

export async function copyAgentContext(
  api: ShellApi,
  agent: Agent,
  opts?: { upToTurnId?: string | null; preset?: ContextCarryPreset },
): Promise<boolean> {
  const t = api.t;
  const read = api.host.client.readAgentContextBundle;
  if (!read) {
    api.overlays.toast(t("agent.copyContextFailed", { message: t("error.unsupported") }), { kind: "err" });
    return false;
  }
  try {
    const bundle = await read(agent.id, opts);
    const copied = await writeClipboardText(bundle.markdown);
    if (!copied) {
      api.overlays.toast(t("agent.copyContextFailed", { message: t("err.clipboardUnavailable") }), { kind: "err" });
      return false;
    }
    api.overlays.toast(
      bundle.turnCount > 0
        ? t("agent.copiedContext", {
            turns: bundle.turnCount,
            tokens: formatContextTokens(bundle.estimatedTokens),
          })
        : t("agent.copiedContextEmpty"),
      { kind: "ok" },
    );
    return true;
  } catch (err) {
    api.overlays.toast(t("agent.copyContextFailed", { message: formatUserError(err, t) }), { kind: "err" });
    return false;
  }
}

export async function handOffAgentContext(
  api: ShellApi,
  agent: Agent,
  opts?: { upToTurnId?: string | null; preset?: ContextCarryPreset; paneId?: string },
): Promise<boolean> {
  const t = api.t;
  const read = api.host.client.readAgentContextBundle;
  if (!read) {
    api.overlays.toast(t("agent.copyContextFailed", { message: t("error.unsupported") }), { kind: "err" });
    return false;
  }
  try {
    const bundle = await read(agent.id, {
      ...(opts?.upToTurnId !== undefined ? { upToTurnId: opts.upToTurnId } : {}),
      ...(opts?.preset ? { preset: opts.preset } : {}),
    });
    const material: DraftMaterial = {
      id: newId("ctx"),
      kind: "context_bundle",
      sourceAgentId: bundle.sourceAgentId,
      sourceTitle: bundle.sourceTitle,
      upToTurnId: bundle.upToTurnId,
      upToTurnIndex: bundle.upToTurnIndex,
      turnCount: bundle.turnCount,
      preset: bundle.preset,
      estimatedTokens: bundle.estimatedTokens,
      truncated: bundle.truncated,
      markdown: bundle.markdown,
    };
    openAgentDraftWithContext(api, agent.workspaceId, "", material, opts?.paneId ? { paneId: opts.paneId } : undefined);
    return true;
  } catch (err) {
    api.overlays.toast(t("agent.copyContextFailed", { message: formatUserError(err, t) }), { kind: "err" });
    return false;
  }
}

async function exportAgentConversation(api: ShellApi, agent: Agent, format: ChatExportFormat): Promise<boolean> {
  const t = api.t;
  try {
    let hostState = api.host.getState();
    let conv = hostState.conversations[agent.id];
    if (!conv || conv.status !== "ready") {
      await api.host.loadConversation(agent.id);
      hostState = api.host.getState();
      conv = hostState.conversations[agent.id];
    }
    if (!conv || conv.status !== "ready") {
      const msg = conv?.error ?? t("error.generic");
      api.overlays.toast(t("chat.exportFailed", { message: msg }), { kind: "err" });
      return false;
    }
    const latestAgent = hostState.agents.find((x) => x.id === agent.id) ?? agent;
    const ws = hostState.workspaces.find((w) => w.id === latestAgent.workspaceId);
    const genuiDocs = new Map<string, GenuiSurfaceDocument>();
    const getGenui = api.host.client.getGenui;
    if (format !== "json" && getGenui) {
      const ids = new Set<string>();
      for (const item of conv.items) {
        if (item.kind !== "agent_message" || !item.text.includes("::genui{")) continue;
        for (const d of extractGenuiDirectives(item.text)) {
          ids.add(d.id);
          if (ids.size >= 32) break;
        }
        if (ids.size >= 32) break;
      }
      if (ids.size > 0) {
        await Promise.all(
          Array.from(ids, async (id) => {
            try {
              const doc = await getGenui.call(api.host.client, id, {
                agentId: latestAgent.id,
                resourceId: latestAgent.id,
              });
              genuiDocs.set(id, doc);
            } catch {
              // Best-effort export enrichment; unresolved surfaces degrade gracefully.
            }
          }),
        );
      }
    }
    const { exportConversation } = await import("./export-chat.ts");
    const { file } = await exportConversation(format, {
      agent: latestAgent,
      workspaceName: ws?.name ?? null,
      turns: conv.turns,
      items: conv.items,
      locale: resolveLocalePreference(api.ui.getState().prefs.locale),
      ...(genuiDocs.size > 0 ? { genuiDocs } : {}),
    });
    api.overlays.toast(t("chat.exportDone", { file }), { kind: "ok" });
    return true;
  } catch (err) {
    api.overlays.toast(t("chat.exportFailed", { message: formatUserError(err, t) }), { kind: "err" });
    return false;
  }
}

function exportAgentMenuItems(api: ShellApi, agent: Agent): MenuItem[] {
  const t = api.t;
  return [
    { label: t("chat.export.md"), icon: "file", run: () => void exportAgentConversation(api, agent, "md") },
    { label: t("chat.export.html"), icon: "globe", run: () => void exportAgentConversation(api, agent, "html") },
    { label: t("chat.export.pdf"), icon: "article", run: () => void exportAgentConversation(api, agent, "pdf") },
    { label: t("chat.export.json"), icon: "code", run: () => void exportAgentConversation(api, agent, "json") },
  ];
}

function agentExportMenuItem(api: ShellApi, agent: Agent, nativeAction?: MenuItem): MenuItem {
  const t = api.t;
  return {
    label: t(nativeAction ? "agent.menu.exportCopy" : "chat.export"),
    icon: "download",
    submenu: () => [...exportAgentMenuItems(api, agent), ...(nativeAction ? [{ sep: true }, nativeAction] : [])],
  };
}

export function agentContextAndExportMenuItems(
  api: ShellApi,
  agent: Agent,
  opts?: { paneId?: string; foldedNativeAction?: MenuItem | undefined },
): MenuItem[] {
  const t = api.t;
  return [
    {
      label: t("context.inspectAction"),
      icon: "context",
      run: () => {
        const agentPane = opts?.paneId ?? panes(api.group().root).find((p) => p.tabs[p.act] === agentKey(agent.id))?.id;
        api.openTab(contextKey(agent.id), {
          dest: "workbench",
          beside: agentPane ? { paneId: agentPane } : true,
        });
      },
    },
    {
      label: t("agent.copyContext"),
      icon: "copyContext",
      run: () => void copyAgentContext(api, agent),
    },
    agentExportMenuItem(api, agent, opts?.foldedNativeAction),
  ];
}

export function focusComposerForTarget(api: ShellApi, targetKey?: string): void {
  const env = buildDeviceEnvironment(getShellFormTier(api) ?? "wide", api.platform.kind, getInputModality());
  if (env.keyboardAware || env.input.keyboardMode === "virtual") return;
  const attemptFocus = () => {
    if (typeof document !== "undefined" && targetKey) {
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetKey) : targetKey;
      const el = document.querySelector<HTMLElement>(
        `.dock[data-target="${escaped}"] .ProseMirror, .dock[data-target="${escaped}"] [contenteditable="true"], .dock[data-target="${escaped}"] textarea`,
      );
      if (el) {
        el.focus({ preventScroll: true });
        if (el instanceof HTMLTextAreaElement) {
          const len = el.value.length;
          el.setSelectionRange(len, len);
        } else if (typeof window !== "undefined") {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        return true;
      }
    }
    return api.focusComposer();
  };
  requestAnimationFrame(() => {
    if (!attemptFocus()) {
      requestAnimationFrame(() => {
        attemptFocus();
      });
    }
  });
}

/**
 * Finds an already-open New Agent draft tab for `workspaceId` inside the relevant Workbench group
 * so consecutive context handoffs accumulate into the same draft rather than spawning duplicate tabs.
 */
export function findReusableOpenDraftKey(
  api: ShellApi,
  workspaceId: string,
  opts?: {
    paneId?: string;
    guidanceScenario?: GuidanceScenario | null;
    browserSessionId?: string | null;
    computerSessionId?: string | null;
  },
): string | null {
  const uiState = api.ui.getState();
  const group =
    uiState.dest === "workbench"
      ? (uiState.groups[`workbench@${uiState.ws ?? "-"}`] ?? uiState.groups[`workbench@${workspaceId}`])
      : uiState.groups[`workbench@${workspaceId}`];
  if (!group) return null;

  const matchesWs = (k: string): boolean => {
    if (!k.startsWith(DRAFT_PREFIX)) return false;
    if (uiState.submissions[k]) return false;
    const comp = uiState.comp[k];
    const effectiveWs = comp?.workspaceId ?? wsAndRest(k).ws;
    if (effectiveWs !== workspaceId) return false;
    if (
      opts?.guidanceScenario !== undefined &&
      comp?.guidanceScenario &&
      comp.guidanceScenario !== opts.guidanceScenario
    ) {
      return false;
    }
    if (opts?.browserSessionId && comp?.browserSessionId && comp.browserSessionId !== opts.browserSessionId) {
      return false;
    }
    if (opts?.computerSessionId && comp?.computerSessionId && comp.computerSessionId !== opts.computerSessionId) {
      return false;
    }
    return true;
  };

  const allPanes = panes(group.root);
  // 1. Prefer an active draft tab visible in an adjacent pane.
  if (opts?.paneId) {
    for (const p of allPanes) {
      if (p.id === opts.paneId) continue;
      const actKey = p.tabs[p.act];
      if (actKey && matchesWs(actKey)) return actKey;
    }
  }
  // 2. Otherwise prefer any active draft tab across panes, then any open draft tab.
  for (const p of allPanes) {
    const actKey = p.tabs[p.act];
    if (actKey && matchesWs(actKey)) return actKey;
  }
  for (const k of allKeys(group)) {
    if (matchesWs(k)) return k;
  }
  return null;
}

/**
 * Opens or focuses a workspace Agent draft and appends context text and/or a structured material chip
 * WITHOUT ever overwriting an existing unsent user draft.
 * Reuses an already-open draft tab for `workspaceId` unless `opts.forceNew` is set.
 */
export function openAgentDraftWithContext(
  api: ShellApi,
  workspaceId: string,
  text: string,
  material?: DraftMaterial,
  opts?: {
    paneId?: string;
    forceNew?: boolean;
    stayInPlace?: boolean;
    focus?: boolean;
    guidanceScenario?: GuidanceScenario | null;
    browserSessionId?: string | null;
    computerSessionId?: string | null;
  },
): string {
  const reusable = opts?.forceNew ? null : findReusableOpenDraftKey(api, workspaceId, opts);
  const key = reusable ?? draftKey(workspaceId);
  api.ui.getState().set((s) => {
    const existingText = s.drafts[key] ?? "";
    const trimmedIncoming = text.trim();
    const nextText = !trimmedIncoming
      ? existingText
      : existingText.trim()
        ? `${existingText.trimEnd()}\n\n${text}`
        : text;
    const prevMaterials = s.draftMaterials[key] ?? [];
    const nextMaterials = material
      ? {
          ...s.draftMaterials,
          [key]: [
            ...(material.kind === "context_bundle"
              ? prevMaterials.filter((m) => m.kind !== "context_bundle")
              : prevMaterials),
            material,
          ],
        }
      : s.draftMaterials;
    const hasBinding =
      opts?.guidanceScenario !== undefined ||
      opts?.browserSessionId !== undefined ||
      opts?.computerSessionId !== undefined;
    const nextComp = hasBinding
      ? {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId,
            ...(opts?.guidanceScenario !== undefined ? { guidanceScenario: opts.guidanceScenario } : {}),
            ...(opts?.browserSessionId !== undefined ? { browserSessionId: opts.browserSessionId } : {}),
            ...(opts?.computerSessionId !== undefined ? { computerSessionId: opts.computerSessionId } : {}),
          },
        }
      : s.comp;
    return {
      drafts: nextText !== existingText ? { ...s.drafts, [key]: nextText } : s.drafts,
      ...(material ? { draftMaterials: nextMaterials } : {}),
      ...(hasBinding ? { comp: nextComp } : {}),
    };
  });
  if (!opts?.stayInPlace) {
    api.openTab(key, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
    if (opts?.focus !== false) {
      focusComposerForTarget(api, key);
    }
  }
  return key;
}

function rename(
  api: ShellApi,
  title: string,
  value: string,
  run: (name: string) => Promise<string | null>,
  sub?: string,
) {
  const t = api.t;
  formDialog(api.overlays, {
    title,
    ...(sub ? { sub } : {}),
    ok: t("common.save"),
    fields: [{ id: "name", label: t("common.name"), value }],
    submit: async (v) => {
      const name = (v.name ?? "").trim();
      if (!name) return { field: "name", message: t("common.nameRequired") };
      const err = await run(name);
      return err ? { field: "name", message: err } : null;
    },
  });
}

export type ArchiveHostState = Pick<HostState, "agents" | "runs" | "schedules" | "workspaces">;

export function formatAgentArchiveBlocker(t: T, blocker: AgentArchiveBlocker): string {
  return t(blocker.descendant ? "agent.archiveBlocked.childSchedule" : "agent.archiveBlocked.schedule", {
    title: blocker.scheduleTitle,
  });
}

function formatWorkspaceArchiveBlocker(t: T, blocker: WorkspaceArchiveBlocker): string {
  switch (blocker.kind) {
    case "system_workspace":
      return t("ws.archiveBlocked.system");
    case "approval":
      return t("ws.archiveBlocked.approval");
    case "question":
      return t("ws.archiveBlocked.question");
    case "running":
      return t("ws.archiveBlocked.running");
    case "queued_run":
      return t("ws.archiveBlocked.queuedRun");
    case "schedule":
      return t("ws.archiveBlocked.schedule", { title: blocker.scheduleTitle });
  }
}

export function archiveBlockReason(t: T, a: Agent, state?: Partial<ArchiveHostState>): string | false {
  if (a.archived) {
    const ws = state?.workspaces?.find((w) => w.id === a.workspaceId);
    return ws?.archived ? t("agent.restoreBlocked.workspace") : false;
  }
  const blocker = getAgentArchiveBlocker(a, {
    ...(state?.agents ? { agents: state.agents } : {}),
    ...(state?.runs ? { runs: state.runs } : {}),
    ...(state?.schedules ? { schedules: state.schedules } : {}),
  });
  return blocker ? formatAgentArchiveBlocker(t, blocker) : false;
}

function workspaceArchiveBlockReason(t: T, w: Workspace, state?: Partial<ArchiveHostState>): string | false {
  if (w.archived) return false;
  const blocker = getWorkspaceArchiveBlocker(w, {
    ...(state?.agents ? { agents: state.agents } : {}),
    ...(state?.runs ? { runs: state.runs } : {}),
    ...(state?.schedules ? { schedules: state.schedules } : {}),
  });
  return blocker ? formatWorkspaceArchiveBlocker(t, blocker) : false;
}

function blockerToastAction(
  api: ShellApi,
  _a: Agent,
  blocker: AgentArchiveBlocker,
): { label: string; run: () => void } | undefined {
  return {
    label: api.t("agent.archiveAction.viewPlan"),
    run: () => api.openTab(`schedule:${blocker.scheduleId}`, { dest: "plans" }),
  };
}

export async function toggleWorkspaceArchive(api: ShellApi, w: Workspace) {
  if (inFlightWorkspaceArchive.has(w.id)) return;
  const t = api.t;
  const state = api.host.getState();
  const archived = !w.archived;
  if (archived) {
    const blocker = getWorkspaceArchiveBlocker(w, state);
    if (blocker) {
      const blockingAgentId =
        blocker.kind !== "system_workspace" && blocker.kind !== "schedule" ? blocker.agentId : undefined;
      const action =
        blocker.kind === "schedule"
          ? {
              label: t("agent.archiveAction.viewPlan"),
              run: () => api.openTab(`schedule:${blocker.scheduleId}`, { dest: "plans" }),
            }
          : blocker.kind === "queued_run"
            ? {
                label: t("agent.archiveAction.viewRun"),
                run: () => api.openTab(`run:${blocker.runId}`, { dest: "plans" }),
              }
            : blockingAgentId
              ? {
                  label: t("agent.archiveAction.open"),
                  run: () => api.openTab(agentKey(blockingAgentId), { dest: "workbench", beside: true }),
                }
              : undefined;
      api.overlays.toast(formatWorkspaceArchiveBlocker(t, blocker), action ? { action } : {});
      return;
    }
  }
  inFlightWorkspaceArchive.add(w.id);
  let r: Awaited<ReturnType<typeof runCommand<"workspace.archive">>>;
  try {
    r = await runCommand(api.host, "workspace.archive", { workspaceId: w.id, archived });
  } finally {
    inFlightWorkspaceArchive.delete(w.id);
  }
  if (r.error) {
    api.overlays.toast(r.error, { kind: "err" });
    return;
  }
  api.overlays.toast(archived ? t("ws.archived", { name: w.name }) : t("ws.restored", { name: w.name }), {
    action: {
      label: t("common.undo"),
      run: () => {
        if (inFlightWorkspaceArchive.has(w.id)) return;
        inFlightWorkspaceArchive.add(w.id);
        void runCommand(api.host, "workspace.archive", { workspaceId: w.id, archived: !archived })
          .then((undo) => undo.error && api.overlays.toast(undo.error, { kind: "err" }))
          .finally(() => inFlightWorkspaceArchive.delete(w.id));
      },
    },
  });
}

export async function toggleArchive(api: ShellApi, a: Agent) {
  if (inFlightAgentArchive.has(a.id)) return;
  const t = api.t;
  const state = api.host.getState();
  if (a.archived) {
    const ws = state.workspaces.find((w) => w.id === a.workspaceId);
    if (ws?.archived) {
      api.overlays.toast(t("agent.restoreBlocked.workspace"), {
        action: {
          label: t("agent.archiveAction.restoreWs"),
          run: () => void toggleWorkspaceArchive(api, ws),
        },
      });
      return;
    }
  } else {
    const blocker = getAgentArchiveBlocker(a, state);
    if (blocker) {
      const action = blockerToastAction(api, a, blocker);
      api.overlays.toast(formatAgentArchiveBlocker(t, blocker), action ? { action } : {});
      return;
    }
  }
  const archived = !a.archived;
  const uiBefore = api.ui.getState();
  const reopenOnMobileUndo =
    archived &&
    uiBefore.prefs.closeTabsOnArchive &&
    currentFormTier(undefined, api) === "mobile" &&
    uiBefore.dest === "workbench" &&
    uiBefore.mobileView === "detail" &&
    api.activeKey() === agentKey(a.id);
  inFlightAgentArchive.add(a.id);
  let r: Awaited<ReturnType<typeof runCommand<"agent.archive">>>;
  try {
    r = await runCommand(api.host, "agent.archive", { agentId: a.id, archived });
  } finally {
    inFlightAgentArchive.delete(a.id);
  }
  if (r.error) {
    api.overlays.toast(r.error, { kind: "err" });
    return;
  }
  const affectedIds = (r.receipt?.result?.affectedIds ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const extraCount = Math.max(0, affectedIds.length - 1);
  const message = archived
    ? extraCount > 0
      ? t("agent.archivedWithChildren", { title: a.title, n: extraCount })
      : t("agent.archived", { title: a.title })
    : extraCount > 0
      ? t("agent.restoredWithAncestors", { title: a.title })
      : t("agent.restored");

  api.overlays.toast(message, {
    action: {
      label: t("common.undo"),
      run: () => {
        if (inFlightAgentArchive.has(a.id)) return;
        inFlightAgentArchive.add(a.id);
        void (async () => {
          try {
            if (archived) {
              const ids = affectedIds.length ? affectedIds : [a.id];
              // Restore all affected agents in parallel (1 RTT instead of N×RTT on remote links).
              const results = await Promise.allSettled(
                ids.map((id) => runCommand(api.host, "agent.archive", { agentId: id, archived: false })),
              );
              const firstErr = results
                .map((res) =>
                  res.status === "rejected"
                    ? res.reason instanceof Error
                      ? res.reason.message
                      : String(res.reason)
                    : res.value.error,
                )
                .find(Boolean);
              if (firstErr) {
                api.overlays.toast(firstErr, { kind: "err" });
              } else if (reopenOnMobileUndo) {
                const st = api.ui.getState();
                if (st.dest === "workbench" && st.settings === null && st.palette === null) {
                  api.openTab(agentKey(a.id), { dest: "workbench" });
                }
              }
            } else {
              const rootId = affectedIds[0] ?? a.id;
              const undo = await runCommand(api.host, "agent.archive", { agentId: rootId, archived: true });
              if (undo.error) api.overlays.toast(undo.error, { kind: "err" });
            }
          } finally {
            inFlightAgentArchive.delete(a.id);
          }
        })();
      },
    },
  });
}

export type AgentMenuSurface = "sidebar" | "topbar" | "tab" | "hub" | "inspector";

function bringToCompanionMenuItems(
  api: ShellApi,
  opts: {
    hostId?: string | null;
    onPick: (companionId: string) => void;
  },
): MenuItem[] {
  const hostState = api.host.getState();
  const all = (hostState.allCompanions ?? hostState.companions ?? []).filter((c) => c.status !== "archived");
  const eligible = opts.hostId ? all.filter((c) => c.hostId === opts.hostId) : all;
  const list = eligible.length > 0 ? eligible : all;
  if (list.length === 0) return [];
  const selectedId = api.ui.getState().selectedCompanionRef?.companionId ?? null;
  const sorted = [...list].sort((a, b) => {
    if (a.companionId === selectedId) return -1;
    if (b.companionId === selectedId) return 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const only = sorted.length === 1 ? sorted[0] : undefined;
  if (only) {
    return [
      {
        label: `${api.t("companion.ws.mention")} · ${only.name}`,
        icon: "companion",
        run: () => api.requestCompanionPreview(() => opts.onPick(only.companionId)),
      },
    ];
  }
  return foldSubmenu(
    api.t("companion.ws.mention"),
    "companion",
    sorted.map((c) => ({
      label: c.name,
      icon: "companion" as const,
      run: () => api.requestCompanionPreview(() => opts.onPick(c.companionId)),
    })),
  );
}

export function agentMenuItems(
  api: ShellApi,
  a: Agent,
  from?: { paneId?: string; surface?: AgentMenuSurface },
): MenuItem[] {
  const t = api.t;
  const surface = from?.surface ?? "sidebar";
  const isSidebar = surface === "sidebar";
  const hostState = api.host.getState();
  const exec = hostState.executors.find((e) => e.id === a.executor);
  const archiveWhy = archiveBlockReason(t, a, hostState);
  const archiveWillStop = !a.archived && agentArchiveHasActiveWork(a, hostState);
  const splitCap = currentStageSplitCapability(undefined, api);
  const isSubagent = Boolean(a.nativeSubagent);
  const parentId = resolveParentAgentId(a, hostState.assignments);
  const ws = hostState.workspaces.find((w) => w.id === a.workspaceId);
  const coordId = resolveLatestCoordinationId(a, hostState.assignments);
  const besideOpt = from?.paneId ? { paneId: from.paneId } : true;
  const switchAgentItem: MenuItem | null = canSwitchAgentExecutor(api, a, ws)
    ? {
        label: t("palette.switchAgent"),
        icon: "agent",
        run: () => triggerSwitchAgentForConversation(api, a),
      }
    : null;

  const openBesideItem: MenuItem | null =
    surface !== "topbar" && surface !== "tab" && splitCap.mode !== "single"
      ? {
          label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          run: () =>
            api.openTab(agentKey(a.id), {
              dest: "workbench",
              beside: { ...(from?.paneId ? { paneId: from.paneId } : {}), force: true },
            }),
        }
      : null;

  const parentItem: MenuItem | null = parentId
    ? {
        label: t("orch.subagent.openParent"),
        icon: "tree",
        run: () => api.openTab(agentKey(parentId), { dest: "workbench", beside: besideOpt }),
      }
    : null;

  const pinItem: MenuItem = {
    label: a.pinned ? t("agent.unpin") : t("agent.pin"),
    icon: "pin",
    disabled: inFlightAgentPin.has(a.id),
    run: () => {
      if (inFlightAgentPin.has(a.id)) return;
      inFlightAgentPin.add(a.id);
      const nextPinned = !a.pinned;
      void runCommand(api.host, "agent.pin", { agentId: a.id, pinned: nextPinned })
        .then((r) => {
          if (r.error) {
            api.overlays.toast(r.error, { kind: "err" });
            return;
          }
          if (nextPinned) {
            const allAgents = api.host.getState().agents;
            const hasParentInTree = Boolean(a.parentId && allAgents.some((x) => x.id === a.parentId));
            const ck = agentContainerKey(a.workspaceId, a.parentId, hasParentInTree);
            api.ui.getState().set((s) => {
              const promoted = promoteIdInOrder(s.prefs.sidebarOrder.agents[ck], a.id);
              if (!promoted) return {};
              return {
                prefs: {
                  ...s.prefs,
                  sidebarOrder: {
                    ...s.prefs.sidebarOrder,
                    agents: { ...s.prefs.sidebarOrder.agents, [ck]: promoted },
                  },
                },
              };
            });
          }
        })
        .finally(() => inFlightAgentPin.delete(a.id));
    },
  };

  const renameItem: MenuItem = {
    label: t("agent.rename"),
    icon: "edit",
    run: () =>
      rename(
        api,
        t("agent.renameTitle"),
        a.title,
        async (title) => (await runCommand(api.host, "agent.rename", { agentId: a.id, title })).error,
      ),
  };

  const forkItem: MenuItem = {
    label: isSubagent ? t("orch.subagent.continueNew") : t("agent.fork"),
    icon: "fork",
    sub: forkStrategyLabel(t, exec, a, { isHead: true }),
    disabled: inFlightAgentFork.has(a.id),
    run: () => {
      void forkAgentWithFeedback(api, a, { isHead: true, beside: besideOpt });
    },
  };

  const collaborateEntry = foldSubmenu(t("agent.menu.collaborate"), "child", [
    ...(surface !== "tab" && switchAgentItem ? [switchAgentItem] : []),
    {
      label: t("agent.handOffToAgent"),
      icon: "agent",
      run: () => void handOffAgentContext(api, a, from?.paneId ? { paneId: from.paneId } : undefined),
    },
    ...(!isSubagent
      ? [
          {
            label: t("agent.delegate"),
            icon: "child" as const,
            sub: t("agent.delegateSub"),
            run: () =>
              void import("./WorktreeTransferWizard.tsx").then((m) =>
                m.openDelegateWizard(api, a, { fromPaneId: from?.paneId }),
              ),
          },
          ...(ws?.git && !ws.unavailable
            ? [
                {
                  label: t("wt.transfer.menu"),
                  icon: "fwd" as const,
                  sub: t("wt.transfer.menuSub"),
                  run: () =>
                    void import("./WorktreeTransferWizard.tsx").then((m) =>
                      m.openWorktreeTransferWizard(api, a, { fromPaneId: from?.paneId }),
                    ),
                },
              ]
            : []),
        ]
      : []),
    ...(coordId
      ? [
          { sep: true as const },
          {
            label: t("orch.openGraph"),
            icon: "diagram" as const,
            run: () => api.openTab(graphKey(coordId), { dest: "workbench", beside: besideOpt }),
          },
        ]
      : []),
  ]);

  const isDetailedSurface = surface === "topbar" || surface === "inspector";

  const autoResumeItem: MenuItem | null = !isSubagent
    ? {
        label: t("autoResume.menu"),
        icon: "reload",
        r: t(`autoResume.override.${a.autoResume ?? "inherit"}`),
        submenu: (["inherit", "enabled", "disabled"] as const).map((mode) => ({
          label: t(`autoResume.override.${mode}`),
          checked: (a.autoResume ?? "inherit") === mode,
          run: () => {
            void runCommand(api.host, "agent.setAutoResume", { agentId: a.id, mode }).then((r) => {
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else
                api.overlays.toast(t("autoResume.override.saved", { mode: t(`autoResume.override.${mode}`) }), {
                  kind: "ok",
                });
            });
          },
        })),
      }
    : null;

  const agentAuth = !isSubagent ? resolveAgentAuthFromApi(api, a) : null;
  const authItem: MenuItem | null = agentAuth?.canSwitch
    ? {
        label: t("newAgent.authOverride"),
        icon: "key",
        r: agentAuth.menuSummary,
        submenu: () => buildAgentAuthMenuItems(api, a, agentAuth),
      }
    : null;

  const stopItem: MenuItem | null =
    !isSidebar && !isSubagent && isActiveAgentState(a.state)
      ? {
          label: t("agent.stop"),
          icon: "stop",
          disabled: exec?.capabilities.cancel === false ? t("composer.stop.unsupported") : inFlightAgentStop.has(a.id),
          run: () => {
            if (inFlightAgentStop.has(a.id)) return;
            inFlightAgentStop.add(a.id);
            void runCommand(api.host, "agent.stop", { agentId: a.id })
              .then((r) => {
                if (!r.error) return;
                if (r.receipt?.error?.code === "not_running") {
                  api.overlays.toast(t("agent.notRunningSynced"), { kind: "info" });
                } else {
                  api.overlays.toast(r.error, { kind: "err" });
                }
              })
              .finally(() => inFlightAgentStop.delete(a.id));
          },
        }
      : null;

  const archiveItem: MenuItem = {
    label: a.archived ? t("agent.restore") : t("agent.archive"),
    icon: a.archived ? "reset" : "archive",
    ...(archiveWillStop ? { sub: t("agent.archiveSubActive") } : {}),
    disabled: archiveWhy || inFlightAgentArchive.has(a.id),
    run: () => void toggleArchive(api, a),
  };

  const identity = agentCopyItems(api, a, !isSidebar);
  if (surface === "tab") {
    return [
      ...(parentItem ? [parentItem] : []),
      renameItem,
      pinItem,
      { sep: true },
      ...identity,
      { sep: true },
      ...(switchAgentItem ? [switchAgentItem] : []),
      forkItem,
      {
        label: t("agent.copyContext"),
        icon: "copyContext",
        run: () => void copyAgentContext(api, a),
      },
      agentExportMenuItem(api, a),
      { sep: true },
      ...(stopItem ? [stopItem] : []),
      archiveItem,
    ];
  }

  const bringToCompanionEntry =
    !isSidebar && !a.archived
      ? bringToCompanionMenuItems(api, {
          hostId: ws?.hostId ?? null,
          onPick: (companionId) => {
            api.openTab(`companion-talk:${companionId}`, { dest: "companion" });
            api.openTab(agentKey(a.id), { dest: "companion", beside: true });
            void import("../companion/companion-composer-refs.ts").then(({ attachRefToCompanionComposer }) => {
              attachRefToCompanionComposer(api, companionId, {
                ref: {
                  kind: "agent",
                  hostId: ws?.hostId ?? hostState.host?.id ?? "local",
                  agentId: unscopeIdentifier(a.id),
                  workspaceId: a.workspaceId,
                  title: a.title,
                },
                label: a.title,
                sub: ws?.branch ? `${ws.name} (${ws.branch})` : ws?.name,
                icon: "agent",
                workspaceId: a.workspaceId,
              });
            });
          },
        })
      : [];

  return [
    ...(openBesideItem ? [openBesideItem] : []),
    ...(api.platform.desktop?.windows && isSidebar
      ? [{ label: t("window.open"), run: () => moveView(api, { key: agentKey(a.id), ws: a.workspaceId, copy: true }) }]
      : []),
    ...(parentItem ? [parentItem] : []),
    pinItem,
    renameItem,
    { sep: true },
    ...identity,
    { sep: true },
    forkItem,
    ...collaborateEntry,
    ...(isDetailedSurface && authItem ? [authItem] : []),
    ...(isDetailedSurface && autoResumeItem ? [autoResumeItem] : []),
    ...bringToCompanionEntry,
    { sep: true },
    ...agentContextAndExportMenuItems(api, a, {
      ...(from?.paneId ? { paneId: from.paneId } : {}),
      foldedNativeAction: isSidebar ? agentNativeCopyItem(api, a) : undefined,
    }),
    { sep: true },
    ...(stopItem ? [stopItem] : []),
    archiveItem,
  ];
}

export function workspaceMenuItems(api: ShellApi, w: Workspace): MenuItem[] {
  const t = api.t;
  const hostState = api.host.getState();
  const source = api.host.directory?.sourceForWorkspace(w.id);
  const noManagement = deviceCapabilityReason(t, source, requiredDeviceManagementCapability("workspace.rename"));
  const shortcuts = api.ui.getState().prefs.shortcuts;
  const reveal = api.host.isLocalWorkspace?.(w.id) === false ? undefined : api.platform.revealPath;
  const wsArchiveWhy = workspaceArchiveBlockReason(t, w, hostState);
  const isGit = w.branch !== null || w.git != null;
  const parentSibling = findWorktreeParent(w, hostState.workspaces);
  const noWorktreesCap = deviceCapabilityReason(t, source, "operate");

  const gitWorktreeEntry =
    isGit && !w.archived && !w.unavailable
      ? foldSubmenu(t("ws.menu.gitWorktree"), "branch", [
          ...(parentSibling && api.host.client.worktreeDiff
            ? [
                {
                  label: t("wt.compareWith", { branch: parentSibling.branch ?? parentSibling.name }),
                  icon: "compare" as const,
                  run: () => api.openTab(wtDiffKey(parentSibling.id, w.id), { dest: "workbench", beside: true }),
                },
              ]
            : []),
          ...(parentSibling && api.host.client.worktreeCheckConflicts
            ? [
                {
                  label: t("wt.checkConflicts"),
                  icon: "checks" as const,
                  run: () => {
                    void api.host.client
                      .worktreeCheckConflicts?.(w.id, parentSibling.id)
                      .then((res) => {
                        if (res.clean) {
                          api.overlays.toast(t("wt.conflictsClean", { branch: parentSibling.branch ?? "main" }), {
                            kind: "ok",
                          });
                        } else {
                          api.overlays.toast(
                            t("wt.conflictsFound", {
                              n: res.conflictedFiles.length,
                              branch: parentSibling.branch ?? "main",
                            }),
                            { kind: "err" },
                          );
                        }
                      })
                      .catch((err) =>
                        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }),
                      );
                  },
                },
              ]
            : []),
          { sep: true },
          {
            label: t("wt.delivery.sync"),
            icon: "reload",
            disabled: noWorktreesCap,
            run: () => void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeSyncDialog(api, w)),
          },
          ...(w.worktree
            ? [
                {
                  label: t("wt.delivery.merge"),
                  icon: "commit" as const,
                  disabled: noWorktreesCap,
                  run: () =>
                    void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeMergeDialog(api, w)),
                },
              ]
            : []),
          {
            label: t("wt.delivery.pushPr"),
            icon: "arrowUp",
            disabled: noWorktreesCap,
            run: () => void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreePushPrDialog(api, w)),
          },
          { sep: true },
          {
            label: t("wt.new"),
            icon: "plus",
            disabled: noWorktreesCap,
            run: () => void import("./WorktreeWizard.tsx").then((m) => m.openWorktreeWizard(api, w)),
          },
        ])
      : [];

  const isDerivedWorktree = Boolean(w.worktree && !w.primary);
  const linkItems: MenuItem[] = [];
  if (isDerivedWorktree && !w.archived && !w.unavailable) {
    const homes = new Map(hostState.workspaces.map((home) => [home.id, home]));
    const link = async (agentId: string | null) => {
      const result = await runCommand(api.host, "worktree.linkAgent", { workspaceId: w.id, agentId });
      if (result.error) api.overlays.toast(result.error, { kind: "err" });
    };
    const candidates = hostState.agents
      .filter((agent) => canLinkWorktreeAgent(w, agent, homes.get(agent.workspaceId)))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    if (w.linkedAgentId) {
      linkItems.push({ label: t("wt.owner.unlink"), icon: "reset", run: () => void link(null) });
    }
    for (const agent of candidates) {
      linkItems.push({
        label: agent.title,
        sub: homes.get(agent.workspaceId)?.name ?? "",
        checked: agent.id === w.linkedAgentId,
        run: () => void link(agent.id),
      });
    }
  }
  const archiveRow: MenuItem | null = !w.role
    ? {
        label: w.archived ? t("ws.restore") : t("ws.archive"),
        icon: (w.archived ? "reset" : "archive") as "reset" | "archive",
        disabled: noManagement || wsArchiveWhy,
        run: () => void toggleWorkspaceArchive(api, w),
      }
    : null;

  const renameWsItem: MenuItem = {
    label: t("common.rename"),
    icon: "edit",
    disabled: noManagement,
    run: () =>
      rename(
        api,
        t("ws.renameTitle"),
        w.name,
        async (name) => (await runCommand(api.host, "workspace.rename", { workspaceId: w.id, name })).error,
        t("ws.renameSub"),
      ),
  };

  const mentionWsInCompanion =
    w.role !== "companion" && !w.archived
      ? bringToCompanionMenuItems(api, {
          hostId: w.hostId ?? null,
          onPick: (companionId) => {
            api.openTab(`companion-talk:${companionId}`, { dest: "companion" });
            void import("../companion/companion-composer-refs.ts").then(({ attachRefToCompanionComposer }) => {
              attachRefToCompanionComposer(api, companionId, {
                ref: { kind: "file", workspaceId: w.id, path: "" },
                label: w.branch ? `${w.name} (${w.branch})` : w.name,
                sub: w.path,
                icon: w.worktree ? "branch" : "folder",
                workspaceId: w.id,
              });
            });
          },
        })
      : [];

  const manageEntry = foldSubmenu(t("ws.menu.manage"), "sliders", [
    {
      label: t("avatar.customize"),
      icon: "palette",
      disabled: deviceCapabilityReason(t, source, requiredDeviceManagementCapability("workspace.setAvatar")),
      run: () => {
        void import("./IdentityPickerDialog.tsx").then((m) => m.openWorkspaceIdentityDialog(api, w));
      },
    },
    ...(!w.role
      ? [
          {
            label: t("ws.move"),
            icon: "arrowR" as const,
            disabled: noManagement,
            run: () => void import("./CreationDialogs.tsx").then((m) => m.openMoveWorkspaceDialog(api, w)),
          },
        ]
      : []),
    ...(mentionWsInCompanion.length ? [{ sep: true as const }, ...mentionWsInCompanion] : []),
    ...(isDerivedWorktree && archiveRow ? [{ sep: true as const }, archiveRow] : []),
  ]);

  return [
    ...(api.platform.desktop?.windows
      ? [
          {
            label: t("window.open"),
            run: () => void api.platform.desktop?.windows?.send({ type: "new", workspace: w.id }),
          },
        ]
      : []),
    {
      label: t("wb.newAgent"),
      icon: "newChat",
      kbd: primaryChord("new-agent", shortcuts),
      disabled: deviceCapabilityReason(t, source, "operate"),
      run: () => api.actions.newAgent(w.id),
    },
    {
      label: t("wb.newTerminal"),
      icon: "term",
      kbd: primaryChord("new-terminal", shortcuts),
      run: () => api.actions.newTerminal(w.id),
      disabled: w.unavailable || deviceCapabilityReason(t, source, "operate"),
    },
    {
      label: t("wb.newBrowser"),
      icon: "globe",
      run: () => api.actions.newBrowser(w.id),
    },
    {
      label: t("wb.newComputer"),
      icon: "monitor",
      run: () =>
        void import("../computer/ComputerWizard.tsx").then((m) => m.openComputerWizard(api, { workspaceId: w.id })),
    },
    { sep: true },
    ...(linkItems.length
      ? [
          {
            label: t("wt.owner.link"),
            icon: "link" as const,
            disabled: noWorktreesCap,
            submenu: linkItems,
            sub: t("wt.owner.linkHint"),
          },
        ]
      : []),
    ...entityCopyItems(api, { kind: "workspace", workspaceId: w.id }),
    {
      label: t("ws.copyPath"),
      preview: w.path,
      icon: "copyFullPath",
      run: () => {
        void copyClientText(w.path, api.platform).then((ok) => {
          api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
        });
      },
    },
    ...(reveal
      ? [
          {
            label: t("ws.reveal"),
            icon: "revealFolder" as const,
            run: () => reveal(w.path),
          },
        ]
      : []),
    { sep: true },
    ...gitWorktreeEntry,
    renameWsItem,
    ...manageEntry,
    ...(isDerivedWorktree
      ? [
          {
            label: t("wt.remove.action"),
            icon: "trash" as const,
            danger: true,
            disabled: noWorktreesCap || inFlightWorktreeRemove.has(w.id),
            run: () => void deleteWorktreeImmediately(api, w),
          },
        ]
      : archiveRow
        ? [archiveRow]
        : []),
  ];
}

export async function deleteWorktreeImmediately(api: ShellApi, ws: Workspace, onDone?: () => void): Promise<boolean> {
  if (!ws.worktree || ws.primary) return false;
  if (inFlightWorktreeRemove.has(ws.id)) return false;
  const t = api.t;
  inFlightWorktreeRemove.add(ws.id);
  try {
    const res = await runCommand(
      api.host,
      "worktree.remove",
      {
        workspaceId: ws.id,
        deleteBranch: true,
        forceDirty: true,
        forceUnmerged: true,
        childWorktreePolicy: "cascade",
      },
      newCommandId(),
    );
    if (res.error) {
      api.overlays.toast(res.error, { kind: "err" });
      return false;
    }
    const removedCount = Number(res.receipt?.result?.removedCount ?? "1");
    const childCount = Number.isFinite(removedCount) && removedCount > 1 ? removedCount - 1 : 0;
    api.overlays.toast(
      childCount > 0
        ? t("wt.remove.doneCascade", { name: ws.name, n: childCount })
        : t("wt.remove.done", { name: ws.name }),
      { kind: "ok" },
    );
    onDone?.();
    return true;
  } finally {
    inFlightWorktreeRemove.delete(ws.id);
  }
}

export async function confirmAndDeleteProject(
  api: ShellApi,
  p: Project,
  opts?: { memberProjects?: readonly Project[] },
): Promise<boolean> {
  const targets = (opts?.memberProjects?.length ? opts.memberProjects : [p]).filter((mp) => !mp.personal);
  if (targets.length === 0) return false;
  if (targets.some((mp) => inFlightProjectDelete.has(mp.id))) return false;

  const t = api.t;
  const hostState = api.host.getState();
  const targetIds = new Set(targets.map((mp) => mp.id));
  const projectWorkspaces = hostState.workspaces.filter((w) => targetIds.has(w.projectId));
  const wsIds = new Set(projectWorkspaces.map((w) => w.id));
  const wsCount = projectWorkspaces.length;
  const worktreeCount = projectWorkspaces.filter((w) => w.worktree && !w.primary).length;
  const agentCount = hostState.agents.filter((a) => wsIds.has(a.workspaceId)).length;
  const scheduleCount = hostState.schedules.filter(
    (sc) => sc.workspaceId !== null && wsIds.has(sc.workspaceId) && sc.deletedAt === null,
  ).length;

  let body: string;
  if (wsCount === 0) {
    body = t("project.deleteBody");
  } else {
    const parts: string[] = [t("project.deleteSummaryWorkspaces", { n: wsCount })];
    if (agentCount > 0) parts.push(t("project.deleteSummaryAgents", { n: agentCount }));
    if (scheduleCount > 0) parts.push(t("project.deleteSummarySchedules", { n: scheduleCount }));
    const summary = parts.join(t("project.deleteSummarySep"));
    body =
      worktreeCount > 0
        ? t("project.deleteBodyCascadeWithWorktrees", { summary, worktrees: worktreeCount })
        : t("project.deleteBodyCascade", { summary });
  }

  const ok = await api.overlays.confirm({
    title: t("project.deleteTitle", { name: p.name }),
    body,
    ok: t("common.delete"),
    danger: true,
  });
  if (!ok) return false;

  for (const mp of targets) inFlightProjectDelete.add(mp.id);
  try {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const mp of targets) {
      const r = await runCommand(
        api.host,
        "project.delete",
        { projectId: mp.id, removeWorktrees: true },
        newCommandId(),
      );
      if (r.error) {
        errors.push(r.error);
      } else if (r.receipt?.result?.worktreeCleanupWarning) {
        warnings.push(r.receipt.result.worktreeCleanupWarning);
      }
    }
    const firstError = errors[0];
    if (firstError) {
      api.overlays.toast(firstError, { kind: "err" });
      return false;
    }
    api.overlays.toast(t("project.deleted", { name: p.name }), { kind: "ok" });
    if (warnings.length > 0) {
      api.overlays.toast(warnings[0] ?? "", { kind: "info", ms: 5200 });
    }
    return true;
  } finally {
    for (const mp of targets) inFlightProjectDelete.delete(mp.id);
  }
}

export function deviceCapabilityReason(
  t: T,
  source: HostSourceSummary | undefined,
  capability: DeviceCapability | undefined,
) {
  return capability && source?.capabilities && !source.capabilities.includes(capability)
    ? t("host.operationNeedsCapability", { capability: t(`host.cap.${capability}`) })
    : false;
}

export function hostAliasEditor(api: ShellApi, source: HostSourceSummary | undefined) {
  if (!source || source.local) return null;
  const t = api.t;
  const setAlias =
    api.host.directory?.setAlias?.bind(api.host.directory) ??
    api.platform.remoteHosts?.setAlias?.bind(api.platform.remoteHosts);
  if (!setAlias) return null;
  return () =>
    formDialog(api.overlays, {
      title: t("host.detail.editAlias"),
      sub: source.name,
      ok: t("common.save"),
      fields: [
        {
          id: "alias",
          label: t("host.detail.aliasLabel"),
          placeholder: t("host.detail.aliasPlaceholder"),
          value: source.alias ?? "",
          maxLength: 80,
          optional: true,
          help: t("host.detail.aliasResetHint"),
        },
      ],
      submit: async ({ alias }) => {
        const next = alias?.trim() || null;
        if (next === (source.alias ?? null)) return null;
        await setAlias(source.key, next);
        api.overlays.toast(t(next ? "host.detail.aliasSaved" : "host.detail.aliasCleared"), { kind: "ok" });
        return null;
      },
    });
}

export function projectMenuItems(api: ShellApi, p: Project, memberProjects?: readonly Project[]): MenuItem[] {
  const t = api.t;
  const source = api.host.directory?.sourceForProject(p.id);
  const noManagement = deviceCapabilityReason(t, source, requiredDeviceManagementCapability("project.rename"));
  const editAlias = p.personal && hostAliasEditor(api, source);
  const deleteTargets = (memberProjects?.length ? memberProjects : [p]).filter((mp) => !mp.personal);
  const deleteBlocked =
    deleteTargets
      .map((mp) =>
        deviceCapabilityReason(
          t,
          api.host.directory?.sourceForProject(mp.id),
          requiredDeviceManagementCapability("project.delete"),
        ),
      )
      .find(Boolean) || false;
  return [
    ...(api.platform.desktop?.windows
      ? [
          {
            label: t("window.open"),
            run: () => void api.platform.desktop?.windows?.send({ type: "new", project: p.id }),
          },
        ]
      : []),
    {
      label: t("project.addWorkspace"),
      icon: "plus",
      disabled: deviceCapabilityReason(t, source, requiredDeviceManagementCapability("workspace.add")),
      run: () => api.actions.addWorkspace(p.id),
    },
    {
      label: t("project.detail"),
      icon: "info",
      run: () => api.openTab(`project:${p.id}`, { dest: "workbench", beside: true }),
    },
    ...(editAlias ? [{ label: t("host.detail.editAlias"), icon: "server" as const, run: editAlias }] : []),
    { sep: true },
    ...entityCopyItems(api, { kind: "project", projectId: p.id }),
    { sep: true },
    ...(!p.personal &&
    (Boolean(p.groupKey) || (api.host.getState().hostSources?.filter((s) => s.enabled).length ?? 0) > 1)
      ? [
          {
            label: t("project.linkHosts"),
            icon: "link" as const,
            disabled: noManagement,
            run: () => openLinkProjectDialog(api, p),
          },
        ]
      : []),
    {
      label: t("avatar.customize"),
      icon: "palette",
      disabled: !source?.capabilities?.includes("operate") && noManagement,
      run: () => {
        void import("./IdentityPickerDialog.tsx").then((m) => m.openProjectIdentityDialog(api, p));
      },
    },
    {
      label: t(p.personal ? "project.renameTitle" : "common.rename"),
      icon: "edit",
      disabled: noManagement,
      run: () =>
        rename(
          api,
          t("project.renameTitle"),
          p.name,
          async (name) => (await runCommand(api.host, "project.rename", { projectId: p.id, name })).error,
        ),
    },
    ...(!p.personal
      ? [
          { sep: true as const },
          {
            label: t("project.delete"),
            icon: "trash" as const,
            danger: true,
            disabled: deleteBlocked || deleteTargets.some((mp) => inFlightProjectDelete.has(mp.id)),
            run: () => void confirmAndDeleteProject(api, p, memberProjects ? { memberProjects } : undefined),
          },
        ]
      : []),
  ];
}

import { moveView } from "../shell/desktop-windows.tsx";

function resolveTerminalRecord(
  api: ShellApi,
  localId: string,
): {
  tab: ReturnType<ShellApi["ui"]["getState"]>["terms"][string] | undefined;
  hostTerm: TerminalInfo | undefined;
  terminalId: string | null;
  workspaceId: string | null;
} {
  const tab = api.ui.getState().terms[localId];
  const hostTerms = api.host.getState().terminals ?? [];
  const hostTerm =
    hostTerms.find((x) => x.id === (tab?.terminalId ?? localId)) ?? hostTerms.find((x) => x.id === localId);
  const terminalId = tab?.terminalId ?? hostTerm?.id ?? null;
  const workspaceId = tab?.workspaceId ?? hostTerm?.workspaceId ?? null;
  return { tab, hostTerm, terminalId, workspaceId };
}

export function renameTerminal(api: ShellApi, localId: string) {
  const { tab, hostTerm, terminalId } = resolveTerminalRecord(api, localId);
  if (!tab && !hostTerm) return;
  const t = api.t;
  formDialog(api.overlays, {
    title: t("term.renameTitle"),
    sub: t("term.renameSub"),
    ok: t("common.save"),
    fields: [
      {
        id: "name",
        label: t("common.name"),
        value: tab?.customTitle ?? hostTerm?.customTitle ?? hostTerm?.name ?? "",
        placeholder: t("term.renamePlaceholder"),
        optional: true,
      },
    ],
    submit: async (v) => {
      const next = (v.name ?? "").trim() || null;
      if (tab) {
        api.ui.getState().set((s) => {
          const cur = s.terms[localId];
          return cur ? { terms: { ...s.terms, [localId]: { ...cur, customTitle: next } } } : {};
        });
      }
      if (terminalId && api.host.client.renameTerminal) {
        try {
          await api.host.client.renameTerminal(terminalId, { customTitle: next });
        } catch (err) {
          return { field: "name", message: formatUserError(err, t) };
        }
      }
      return null;
    },
  });
}

function splitNewTerminal(api: ShellApi, workspaceId?: string | null) {
  const target = workspaceId ?? currentWs(api);
  if (!target) {
    api.actions.addWorkspace();
    return;
  }
  const source = api.host.directory?.sourceForWorkspace(target);
  if (source && (source.connection !== "live" || (source.capabilities && !source.capabilities.includes("operate")))) {
    api.overlays.toast(api.t("host.terminalUnavailable"), { kind: "err" });
    return;
  }
  const id = newId("t");
  api.ui
    .getState()
    .set((s) => ({ terms: { ...s.terms, [id]: { workspaceId: target, title: null, terminalId: null } } }));
  api.openTab(`term:${id}`, { dest: "workbench", split: "right" });
}

export function restartTerminalTab(api: ShellApi, localId: string) {
  const { tab, terminalId } = resolveTerminalRecord(api, localId);
  if (terminalId && api.host.client.restartTerminal) {
    void api.host.client
      .restartTerminal(terminalId)
      .then(() => {
        if (tab) {
          api.ui.getState().set((s) => {
            const cur = s.terms[localId];
            return cur
              ? { terms: { ...s.terms, [localId]: { ...cur, oscTitle: null, generation: (cur.generation ?? 0) + 1 } } }
              : {};
          });
        }
      })
      .catch((err) => {
        api.overlays.toast(formatUserError(err, api.t), { kind: "err" });
      });
    return;
  }
  if (terminalId) {
    void api.host.client.closeTerminal(terminalId).catch(() => {});
  }
  api.ui.getState().set((s) => {
    const cur = s.terms[localId];
    return cur
      ? {
          terms: {
            ...s.terms,
            [localId]: {
              ...cur,
              terminalId: null,
              oscTitle: null,
              generation: (cur.generation ?? 0) + 1,
            },
          },
        }
      : {};
  });
}

function findOwningAgent(api: ShellApi, agentId: string | null | undefined): Agent | null {
  if (!agentId) return null;
  const agents = api.host.getState().agents;
  const direct = agents.find((a) => a.id === agentId);
  if (direct) return direct;
  const raw = unscopeIdentifier(agentId);
  return agents.find((a) => unscopeIdentifier(a.id) === raw) ?? null;
}

function ownerAgentMenuItem(api: ShellApi, agentId: string | null | undefined, paneId?: string): MenuItem | null {
  const owner = findOwningAgent(api, agentId);
  if (!owner) return null;
  return {
    label: api.t("sessions.openOwnerAgent", { title: owner.title }),
    icon: "agent",
    run: () =>
      api.openTab(agentKey(owner.id), {
        dest: "workbench",
        beside: paneId ? { paneId } : true,
      }),
  };
}

export function killTerminalTab(api: ShellApi, localId: string) {
  const { tab, hostTerm, terminalId } = resolveTerminalRecord(api, localId);
  if (!terminalId) return;
  const t = api.t;
  const doClose = async () => {
    try {
      await api.host.client.closeTerminal(terminalId);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };
  if (!api.ui.getState().prefs.terminal.confirmClose) {
    void doClose();
    return;
  }
  const title = tab
    ? displayTerminalTitle(tab, t("tab.terminal"))
    : hostTerm?.customTitle || hostTerm?.name || hostTerm?.title || t("tab.terminal");
  void api.overlays
    .confirm({
      title: t("term.killTitle", { title }),
      body: t("term.killBody"),
      ok: t("term.kill"),
      danger: true,
      dontAskAgain: {
        label: t("common.dontAskAgain"),
        onConfirmSkip: () => {
          api.ui.getState().set((s) => ({
            prefs: { ...s.prefs, terminal: { ...s.prefs.terminal, confirmClose: false } },
          }));
        },
      },
    })
    .then((ok) => {
      if (!ok) return;
      void doClose();
    });
}

export type TerminalMenuSurface = "canvas" | "topbar" | "tab" | "sidebar";

export function terminalMenuItems(
  api: ShellApi,
  localId: string,
  opts?: {
    includeClipboard?: boolean;
    surface?: TerminalMenuSurface;
    hideGive?: boolean;
    hideSearch?: boolean;
    paneId?: string;
  },
): MenuItem[] {
  const t = api.t;
  const surface = opts?.surface ?? "canvas";
  const { tab, hostTerm, terminalId, workspaceId } = resolveTerminalRecord(api, localId);
  const runtime = getTerminalRuntime(localId);
  const ws = workspaceId ? api.host.getState().workspaces.find((w) => w.id === workspaceId) : undefined;
  const ctrl = runtime.controller;
  const running = ctrl ? runtime.status.kind === "running" : Boolean(hostTerm?.running);
  const canGive = !!ctrl && (runtime.hasSelection || runtime.hasOutput) && !!ws && !ws.archived;
  const splitCap = currentStageSplitCapability(undefined, api);
  const terminalUri = terminalId ? entityUri({ kind: "terminal", terminalId: terminalId }) : null;

  const openOwnerItem = ownerAgentMenuItem(api, hostTerm?.agentId, opts?.paneId);

  const openBesideItem: MenuItem | null =
    surface === "sidebar" && splitCap.mode !== "single"
      ? {
          label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          run: () =>
            api.openTab(termKey(localId), {
              dest: "workbench",
              beside: { ...(opts?.paneId ? { paneId: opts.paneId } : {}), force: true },
            }),
        }
      : null;

  const renameItem: MenuItem = {
    label: t("term.rename"),
    icon: "edit",
    disabled: !tab && !hostTerm,
    run: () => renameTerminal(api, localId),
  };
  const identity = terminalId ? entityCopyItems(api, { kind: "terminal", terminalId }) : [];
  const refInAgentItem: MenuItem | null =
    terminalUri && ws && !ws.archived
      ? {
          label: t("sessions.mentionAgent"),
          icon: "agent",
          run: () =>
            openAgentDraftWithContext(
              api,
              ws.id,
              `${terminalUri} `,
              undefined,
              opts?.paneId ? { paneId: opts.paneId } : undefined,
            ),
        }
      : null;
  const clearItem: MenuItem = {
    label: t("term.clear"),
    icon: "reset",
    kbd: "⇧⌘K",
    disabled: !ctrl,
    run: () => ctrl?.clear(),
  };
  const splitNewItem: MenuItem | null =
    splitCap.mode !== "single"
      ? {
          label: t("term.splitNew"),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          disabled: !workspaceId || !!ws?.unavailable,
          run: () => splitNewTerminal(api, workspaceId),
        }
      : null;
  const restartItem: MenuItem = {
    label: t("term.restartSession"),
    icon: "play",
    disabled: !tab && !hostTerm,
    run: () => (ctrl ? ctrl.restart() : restartTerminalTab(api, localId)),
  };
  const killItem: MenuItem = {
    label: t("sessions.endSession"),
    icon: "stop",
    danger: true,
    disabled: !terminalId,
    run: () => (ctrl ? ctrl.kill() : killTerminalTab(api, localId)),
  };

  if (surface === "sidebar") {
    return [
      ...(openBesideItem ? [openBesideItem] : []),
      ...(openOwnerItem ? [openOwnerItem] : []),
      renameItem,
      ...identity,
      ...(refInAgentItem ? [refInAgentItem] : []),
      { sep: true },
      restartItem,
      killItem,
    ];
  }

  if (surface === "tab") {
    return [
      ...(openOwnerItem ? [openOwnerItem] : []),
      renameItem,
      clearItem,
      { sep: true },
      ...identity,
      { sep: true },
      restartItem,
      killItem,
    ];
  }

  const items: MenuItem[] = [];
  if (opts?.includeClipboard && ctrl) {
    items.push(
      { label: t("term.copy"), icon: "copy", kbd: "⌘C", disabled: !runtime.hasSelection, run: () => ctrl.copy() },
      { label: t("term.paste"), icon: "paste", kbd: "⌘V", disabled: !running, run: () => ctrl.paste() },
      ...(surface === "canvas"
        ? [{ label: t("term.selectAll"), icon: "type" as const, run: () => ctrl.selectAll() }]
        : []),
      { sep: true },
    );
  }
  if (!opts?.hideGive) {
    items.push({
      label: runtime.hasSelection ? t("term.giveSelection") : t("term.giveOutput"),
      icon: "agent",
      disabled: !canGive,
      run: () => ctrl?.giveToAgent(),
    });
  }
  if (!opts?.hideSearch) {
    items.push({ label: t("term.search"), icon: "search", kbd: "⌘F", disabled: !ctrl, run: () => ctrl?.openSearch() });
  }
  items.push(clearItem, { sep: true });

  if (surface === "canvas") {
    items.push(
      ...identity,
      ...foldSubmenu(t("term.menu.session"), "term", [
        renameItem,
        ...(splitNewItem ? [splitNewItem] : []),
        { sep: true },
        restartItem,
        killItem,
      ]),
    );
    return items;
  }

  items.push(renameItem, ...identity, ...(splitNewItem ? [splitNewItem] : []), { sep: true }, restartItem, killItem);
  return items;
}

export function browserSessionMenuItems(
  api: ShellApi,
  session: BrowserSession,
  opts?: { paneId?: string; surface?: "sidebar" | "topbar" | "tab" },
): MenuItem[] {
  const t = api.t;
  const surface = opts?.surface ?? "sidebar";
  const splitCap = currentStageSplitCapability(undefined, api);
  const hostState = api.host.getState();
  const activeWorkspaces = hostState.workspaces.filter((w) => !w.archived && !w.unavailable);
  const uri = entityUri({ kind: "browser", sessionId: session.id });
  const targetWs = session.workspaceId ?? currentWs(api);

  const openBesideItem: MenuItem | null =
    surface === "sidebar" && splitCap.mode !== "single"
      ? {
          label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          run: () =>
            api.openTab(browserKey(session.id), {
              dest: "workbench",
              beside: { ...(opts?.paneId ? { paneId: opts.paneId } : {}), force: true },
            }),
        }
      : null;

  const handoffItem: MenuItem | null =
    session.handoff && (session.handoff.status === "waiting" || session.handoff.status === "human_taking_over")
      ? {
          label: t("sessions.handoffResume"),
          icon: "play",
          run: () => {
            void api.host.client.browser
              ?.resumeHandoff(session.id)
              .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
          },
        }
      : null;

  const renameItem: MenuItem = {
    label: t("sessions.rename"),
    icon: "edit",
    run: () =>
      rename(
        api,
        t("sessions.renameTitle"),
        session.customTitle ?? session.name ?? session.title ?? "",
        async (name) => {
          try {
            await api.host.client.browser?.updateSession(session.id, { customTitle: name });
            return null;
          } catch (err) {
            return formatUserError(err, t);
          }
        },
      ),
  };

  const bindWorkspaceItems: MenuItem[] = activeWorkspaces.map((w) => ({
    label: w.branch ? `${w.name} (${w.branch})` : w.name,
    checked: session.workspaceId === w.id,
    run: () => {
      void api.host.client.browser
        ?.updateSession(session.id, { workspaceId: w.id })
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    },
  }));
  if (session.workspaceId) {
    bindWorkspaceItems.push(
      { sep: true },
      {
        label: t("sessions.unbindWorkspace"),
        icon: "x",
        run: () => {
          void api.host.client.browser
            ?.updateSession(session.id, { workspaceId: null })
            .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
        },
      },
    );
  }

  const openOwnerItem = ownerAgentMenuItem(api, session.agentId, opts?.paneId);
  return [
    ...(openBesideItem ? [openBesideItem] : []),
    ...(openOwnerItem ? [openOwnerItem] : []),
    ...(handoffItem ? [handoffItem] : []),
    renameItem,
    ...(activeWorkspaces.length > 0
      ? [
          {
            label: t("sessions.bindWorkspace"),
            icon: "folder" as const,
            submenu: bindWorkspaceItems,
          },
        ]
      : []),
    ...(targetWs
      ? [
          {
            label: t("sessions.mentionAgent"),
            icon: "agent" as const,
            run: () =>
              openAgentDraftWithContext(
                api,
                targetWs,
                `${uri} `,
                undefined,
                opts?.paneId ? { paneId: opts.paneId } : undefined,
              ),
          },
        ]
      : []),
    { sep: true },
    ...entityCopyItems(api, { kind: "browser", sessionId: session.id }),
    { sep: true },
    {
      label: t("sessions.endSession"),
      icon: "stop",
      danger: true,
      run: () => {
        void api.host.client.browser
          ?.closeSession(session.id)
          .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
      },
    },
  ];
}

export function computerSessionMenuItems(
  api: ShellApi,
  session: ComputerSession,
  opts?: { paneId?: string; surface?: "sidebar" | "topbar" | "tab" },
): MenuItem[] {
  const t = api.t;
  const surface = opts?.surface ?? "sidebar";
  const splitCap = currentStageSplitCapability(undefined, api);
  const hostState = api.host.getState();
  const activeWorkspaces = hostState.workspaces.filter((w) => !w.archived && !w.unavailable);
  const uri = entityUri({ kind: "computer", sessionId: session.id });
  const targetWs = session.workspaceId ?? currentWs(api);

  const openBesideItem: MenuItem | null =
    surface === "sidebar" && splitCap.mode !== "single"
      ? {
          label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
          icon: splitCap.allowRow ? "splitR" : "splitD",
          run: () =>
            api.openTab(computerKey(session.id), {
              dest: "workbench",
              beside: { ...(opts?.paneId ? { paneId: opts.paneId } : {}), force: true },
            }),
        }
      : null;

  const resumeStoppedItem: MenuItem | null =
    session.state === "stopped"
      ? {
          label: t("sessions.resumeSession"),
          icon: "play",
          run: () => {
            void api.host.client.computer
              ?.resumeSession?.(session.id)
              .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
          },
        }
      : null;

  const resumeHandoffItem: MenuItem | null =
    session.state === "handoff_waiting"
      ? {
          label: t("sessions.handoffResume"),
          icon: "play",
          run: () => {
            void api.host.client.computer
              ?.resumeHandoff(session.id)
              .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
          },
        }
      : null;

  const renameItem: MenuItem = {
    label: t("sessions.rename"),
    icon: "edit",
    run: () =>
      rename(
        api,
        t("sessions.renameTitle"),
        session.customTitle ?? session.name ?? session.target.label ?? "",
        async (name) => {
          try {
            await api.host.client.computer?.updateSession?.(session.id, { customTitle: name });
            return null;
          } catch (err) {
            return formatUserError(err, t);
          }
        },
      ),
  };

  const bindWorkspaceItems: MenuItem[] = activeWorkspaces.map((w) => ({
    label: w.branch ? `${w.name} (${w.branch})` : w.name,
    checked: session.workspaceId === w.id,
    run: () => {
      void api.host.client.computer
        ?.updateSession?.(session.id, { workspaceId: w.id })
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    },
  }));
  if (session.workspaceId) {
    bindWorkspaceItems.push(
      { sep: true },
      {
        label: t("sessions.unbindWorkspace"),
        icon: "x",
        run: () => {
          void api.host.client.computer
            ?.updateSession?.(session.id, { workspaceId: null })
            .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
        },
      },
    );
  }

  const openOwnerItem = ownerAgentMenuItem(api, session.agentId, opts?.paneId);
  return [
    ...(openBesideItem ? [openBesideItem] : []),
    ...(openOwnerItem ? [openOwnerItem] : []),
    ...(resumeStoppedItem ? [resumeStoppedItem] : []),
    ...(resumeHandoffItem ? [resumeHandoffItem] : []),
    renameItem,
    ...(activeWorkspaces.length > 0
      ? [
          {
            label: t("sessions.bindWorkspace"),
            icon: "folder" as const,
            submenu: bindWorkspaceItems,
          },
        ]
      : []),
    ...(targetWs
      ? [
          {
            label: t("sessions.mentionAgent"),
            icon: "agent" as const,
            run: () =>
              openAgentDraftWithContext(
                api,
                targetWs,
                `${uri} `,
                undefined,
                opts?.paneId ? { paneId: opts.paneId } : undefined,
              ),
          },
        ]
      : []),
    { sep: true },
    ...entityCopyItems(api, { kind: "computer", sessionId: session.id }),
    { sep: true },
    {
      label: t("sessions.endSession"),
      icon: "stop",
      danger: true,
      run: () => {
        void api.host.client.computer
          ?.closeSession(session.id)
          .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
      },
    },
  ];
}
