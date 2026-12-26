// New-Agent draft tab: nothing exists until the first send, which
// issues agent.create and turns this tab into the Agent's conversation in place.
import "./new-agent-orchestration.css";
import { cacheScopeKey, type HostStore, newCommandId } from "@ramulus/client";
import {
  type AccountPool,
  type AgentProfile,
  type BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  type CommandOf,
  type ExecutorBinding,
  type ExecutorBindingTarget,
  type HostCredential,
  isAllBuiltinSkillsEnabled,
  isExecutorCompatibleWithProvider,
  matchModelOption,
  normalizeBuiltinSkillsPolicy,
  type PeerHostSummary,
  type ProfilePackage,
  rawExecutorKey,
  type SuitePackage,
  unscopeIdentifier,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { openConnectionPopover } from "../host/ConnectionControls.tsx";
import { useHostLabels } from "../host/display-names.ts";
import { buildConnectionGuidance, useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, BrandEmblem, ExecLogo, Icon } from "../icons.tsx";
import { updateComposerMemory, useComposerMemory } from "../model/host-composer-memory.ts";
import { permissionHostKey, useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import { isRemote } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { canManageAgentAuth, canManageAgentSoftware } from "../settings/agents/use-agent-software.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { animateMobileCreate, captureMobileCreateComposer, handoffMobileCreate } from "../shell/stage-motion.ts";
import {
  forgetWorkspaceOrchDefault,
  pinWorkspaceOrchDefault,
  resolveInitialExecutor,
  resolvePreferredModelConfig,
  resolveWorkspaceOrchDefault,
} from "../state/composer-memory.ts";
import { resolvePermission } from "../state/permissions.ts";
import { composerOf, type DraftSubmission, type StashedNewDraft, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { WizardFooter, WizardHead, WizardStep, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { DraftBuiltinSkillsChip } from "./BuiltinSkillsPicker.tsx";
import { Composer } from "./Composer.tsx";
import {
  DraftOrchBar,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
} from "./DraftOrchPickers.tsx";
import {
  DraftTargetBar,
  DraftTrayActions,
  DraftWorktreeFields,
  type DraftWorktreeState,
} from "./DraftTargetPickers.tsx";
import { agentKey, wsAndRest } from "./keys.ts";
import { useAgentLabel } from "./labels.ts";
import { preloadConversation } from "./lazy-surfaces.ts";
import { type OptimisticSend, recordFirstPrompt } from "./model/entries.ts";
import { defaultWorktreeBaseRef, useWorkspaceGitBranches } from "./model/worktree-telemetry.ts";
import { OpeningPrompt } from "./Thread.tsx";
import { useAuthorizedSubmission } from "./use-draft-submission.ts";

function AgentPeerPermissions({
  peers,
  initial,
  close,
  apply,
}: {
  peers: readonly PeerHostSummary[];
  initial: readonly string[];
  close: () => void;
  apply: (ids: string[]) => void;
}) {
  const t = useT();
  const [selected, setSelected] = useState([...initial]);
  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        apply(selected);
        close();
      }}
    >
      <WizardStep stepKey="agent-peer-permissions">
        <WizardHead title={t("host.allowAgentDispatch")} sub={t("host.allowAgentDispatchDescription")} />
        <div className="wiz-scroll">
          <WizardToggleList>
            {peers.map((peer) => {
              const cap = peer.capacity;
              const loadPart = cap ? t("sb.hostLoad", { active: cap.slots.hostUsed }) : null;
              const platformPart = cap ? `${cap.platform.os}/${cap.platform.arch}` : null;
              const wsPart = peer.delegationWorkspaceIds?.length ? `${peer.delegationWorkspaceIds.length} ws` : null;
              const desc = [
                peer.connection === "live" ? t("orch.crossHost.peerOnline") : t("orch.crossHost.peerOffline"),
                loadPart,
                platformPart,
                wsPart,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <WizardToggleRow
                  key={peer.hostId}
                  icon="server"
                  title={peer.alias || peer.name}
                  description={desc}
                  checked={selected.includes(peer.hostId)}
                  onChange={(enabled) =>
                    setSelected((current) =>
                      enabled ? [...current, peer.hostId] : current.filter((id) => id !== peer.hostId),
                    )
                  }
                />
              );
            })}
          </WizardToggleList>
        </div>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("common.save")} />
    </form>
  );
}

type WorktreeAttempt = {
  command: CommandOf<"worktree.create">;
  scope: string | null;
};

function worktreeScope(host: HostStore, workspaceId: string) {
  const scope = host.scopeForResource?.(workspaceId);
  return scope ? cacheScopeKey(scope) : null;
}

// The checkout can already exist even when the first POST never returned to the draft.
async function createDraftWorktree(host: HostStore, attempt: WorktreeAttempt, retry: boolean) {
  const { type, commandId, ...input } = attempt.command;
  const current = () => worktreeScope(host, input.sourceWorkspaceId) === attempt.scope;
  const lookup = async () => {
    if (!current() || !host.recoverReceipt) return undefined;
    try {
      const receipt = await host.recoverReceipt(attempt.command);
      return current() ? receipt : undefined;
    } catch {
      return undefined;
    }
  };
  if (retry) {
    const receipt = await lookup();
    // Only an explicit retry after a confirmed missing receipt may repeat the original command.
    if (receipt !== null) return { receipt, error: null };
  }
  const result = await runCommand(host, type, input, commandId);
  if (!current()) return { receipt: undefined, error: null };
  if (!result.transportUnknown) return result;
  return { receipt: (await lookup()) ?? undefined, error: null };
}

type DraftFirstPrompt = OptimisticSend & { workspaceId: string };

/** A creation receipt can arrive before its tree row. Keep the draft mounted across
 * that gap, with a bounded fallback when the stream is delayed. */
function waitForCreatedRow(host: HostStore, collection: "agents" | "workspaces", id: string) {
  const present = () => host.getState()[collection].some((row) => row.id === id);
  if (present()) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, 250);
    const unsubscribe = (host.subscribeTree ?? host.subscribe)(() => {
      if (present()) finish();
    });
  });
}

function firstPromptFromSubmission(submission: DraftSubmission | undefined, tabKey: string): DraftFirstPrompt | null {
  if (submission?.command.type !== "agent.create") return null;
  const { commandId, text, mentions, attachments } = submission.command;
  return {
    agentId: tabKey,
    workspaceId: submission.command.workspaceId,
    commandId,
    text,
    mentions,
    ...(attachments ? { attachments } : {}),
    startedAt: submission.sentAt ?? Date.now(),
  };
}

const EMPTY_PROFILES: readonly AgentProfile[] = [];
const EMPTY_CREDS: readonly HostCredential[] = [];
const EMPTY_BINDINGS: readonly ExecutorBinding[] = [];
const EMPTY_POOLS: readonly AccountPool[] = [];

export function NewAgentDraft({
  tabKey,
  defaultWorkspaceId,
  layout = "tab",
}: {
  tabKey: string;
  defaultWorkspaceId?: string | null | undefined;
  layout?: "tab" | "mobile-hub";
}) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const t = useT();
  const label = useAgentLabel();
  const isMobileHub = layout === "mobile-hub";
  const keyWs = tabKey.includes(":") ? wsAndRest(tabKey).ws : "";
  const fallbackWs = defaultWorkspaceId ?? (keyWs || null);
  const prefs = useUi((s) => composerOf(s, tabKey));
  const pending = useAuthorizedSubmission(tabKey);
  const wsId = prefs.workspaceId ?? fallbackWs;
  const stashedDraft = useUi((s) => (wsId ? s.newDraftStash[wsId] : undefined));
  const ws = useHostTree((s) => {
    const exact = wsId ? s.workspaces.find((w) => w.id === wsId) : undefined;
    if (exact && (!isMobileHub || (!exact.archived && exact.role !== "companion"))) return exact;
    if (isMobileHub && fallbackWs) {
      const fb = s.workspaces.find((w) => w.id === fallbackWs && !w.archived && w.role !== "companion");
      if (fb) return fb;
    }
    return exact;
  });
  const composerMemory = useComposerMemory(ws?.id ?? wsId);
  const project = useHostTree((s) => s.projects.find((p) => p.id === ws?.projectId));
  const host = useHostTree((s) => s.host);
  const executors = useHostTree((s) => (ws ? api.host.executorsForWorkspace?.(ws.id) : null) ?? s.executors);
  const agents = useHostTree((s) => s.agents);
  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const labels = useHostLabels();
  const hostSources = useHostTree((s) => s.hostSources);
  const peers = useHostTree((s) => {
    const hostKey = permissionHostKey(api.host, { workspaceId: ws?.id ?? wsId });
    return typeof hostKey === "string" ? api.host.directory?.hostState?.(hostKey)?.peerHosts : s.peerHosts;
  });
  const draftHostKey = ws ? (api.host.directory?.sourceForWorkspace(ws.id)?.key ?? "local") : "local";
  const agentProfiles = useHostTree(
    (s) => (api.host.directory?.hostState?.(draftHostKey) ?? s).agentProfiles ?? EMPTY_PROFILES,
  );
  const vaultCredentials = useHostTree(
    (s) => (api.host.directory?.hostState?.(draftHostKey) ?? s).vaultCredentials ?? EMPTY_CREDS,
  );
  const executorBindings = useHostTree(
    (s) => (api.host.directory?.hostState?.(draftHostKey) ?? s).executorBindings ?? EMPTY_BINDINGS,
  );
  const accountPools = useHostTree(
    (s) => (api.host.directory?.hostState?.(draftHostKey) ?? s).accountPools ?? EMPTY_POOLS,
  );
  const [authOverride, setAuthOverride] = useState<{
    executor: string;
    target: Exclude<ExecutorBindingTarget, { kind: "native_default" }>;
    label: string;
    hostKey: string;
  } | null>(null);
  const requestedAccount = useUi((s) => s.draftAccountRequest);
  useLayoutEffect(() => {
    if (!requestedAccount || requestedAccount.key !== tabKey || !ws || requestedAccount.hostKey !== draftHostKey)
      return;
    const { executor, profileId } = requestedAccount;
    const profile = agentProfiles.find((p) => p.id === profileId && p.executor === executor);
    setAuthOverride(
      profileId
        ? {
            executor,
            hostKey: draftHostKey,
            target: { kind: "isolated_profile", profileId },
            label: t("newAgent.authOverrideProfile", { name: profile?.name ?? profileId }),
          }
        : null,
    );
    api.ui.getState().set((s) => (s.draftAccountRequest === requestedAccount ? { draftAccountRequest: null } : {}));
  }, [agentProfiles, api.ui, draftHostKey, requestedAccount, t, tabKey, ws]);
  const [dispatchScope, setDispatchScope] = useState<{ workspaceId: string; peerIds: string[] } | null>(null);
  const library = useHostTree((s) => s.library);
  const librarySettings = useHostTree((s) => s.librarySettings);
  const globalBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(librarySettings?.builtinSkills),
    [librarySettings?.builtinSkills],
  );
  const effectiveBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(prefs.builtinSkills ?? globalBuiltinSkills),
    [prefs.builtinSkills, globalBuiltinSkills],
  );
  const localCtrl = useLocalHostControl({
    enabled: Boolean(ws?.unavailable && (!ws.hostId || !host || ws.hostId === host.id)),
  });
  const conn = useConnectionOverview();
  const [acceptedRun, setAcceptedRun] = useState<{ id: string; prompt: DraftFirstPrompt } | null>(null);
  const waitingRunId = acceptedRun?.id ?? null;
  const waitingRun = useHostTree((s) => (waitingRunId ? s.runs.find((r) => r.id === waitingRunId) : undefined));
  const openingPrompt = firstPromptFromSubmission(pending, tabKey) ?? acceptedRun?.prompt ?? null;
  const wsOrchDefault = resolveWorkspaceOrchDefault(composerMemory, ws?.id ?? wsId);
  const suite = prefs.orchTouched ? (prefs.suite ?? null) : wsOrchDefault.suite;
  const profile = prefs.orchTouched ? (prefs.profile ?? null) : wsOrchDefault.profile;
  const autoSyncedReadOnlyRef = useRef(false);
  useEffect(() => {
    if (prefs.perm !== "read-only") autoSyncedReadOnlyRef.current = false;
  }, [prefs.perm]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sendOrigin = useRef<ReturnType<typeof captureMobileCreateComposer>>(null);
  const sendMotion = useRef<ReturnType<typeof animateMobileCreate>>(undefined);
  const sendingFromHub = isMobileHub && !!pending?.sending;
  useLayoutEffect(() => {
    if (!sendingFromHub || !sendOrigin.current) return;
    let mounted = true;
    // Wait for the compact composer to settle its layout effects before measuring.
    queueMicrotask(() => {
      if (mounted && wrapRef.current) sendMotion.current = animateMobileCreate(wrapRef.current, sendOrigin.current);
    });
    return () => {
      mounted = false;
      sendMotion.current?.cancel();
      sendMotion.current = undefined;
    };
  }, [sendingFromHub]);
  const openCreatedConversation = useCallback(
    (agentId: string) => {
      const key = agentKey(agentId);
      if (isMobileHub) {
        // A late receipt must not pull the user back from a different screen.
        if (!wrapRef.current) return key;
        handoffMobileCreate(wrapRef.current, key);
        api.openTab(key, { dest: "workbench" });
      } else {
        // Carry keyboard focus across the swap only if the user stayed in this editor.
        const editor = wrapRef.current?.querySelector<HTMLElement>(".composer-editor");
        const pane = !env.keyboardAware && editor && editor === document.activeElement && editor.closest(".pane-body");
        api.replaceKey(tabKey, key);
        if (pane) {
          requestAnimationFrame(() => {
            if (!pane.isConnected || document.activeElement !== document.body) return;
            const reply = pane.querySelector<HTMLElement>(`.dock[data-target="${CSS.escape(key)}"] .composer-editor`);
            if (reply && !reply.closest("[inert]")) reply.focus({ preventScroll: true });
          });
        }
      }
      return key;
    },
    [api, env.keyboardAware, isMobileHub, tabKey],
  );

  const focusNewComposer = useCallback(() => {
    requestAnimationFrame(() => {
      const el = wrapRef.current?.querySelector<HTMLElement>(".composer-editor, textarea");
      if (!el) return;
      el.focus();
      if (el instanceof HTMLTextAreaElement) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } else if (typeof window !== "undefined" && typeof document !== "undefined") {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    });
  }, []);

  const hostStore = useHostStore();
  const listSuites = hostStore.client.listSuites;
  const suitesCatalog = useHostResource<SuitePackage[]>(
    hostStore,
    listSuites ? "library:suites" : null,
    (signal) =>
      listSuites ? listSuites.call(hostStore.client, signal) : Promise.reject(new Error("listSuites unavailable")),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(ws && !hidden && listSuites) },
  );
  const listProfiles = hostStore.client.listProfiles;
  const profilesCatalog = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfiles ? "library:profiles" : null,
    (signal) =>
      listProfiles
        ? listProfiles.call(hostStore.client, signal)
        : Promise.reject(new Error("listProfiles unavailable")),
    {
      staleTimeMs: 60_000,
      tags: ["library:profiles"],
      enabled: Boolean(ws && !hidden && listProfiles),
    },
  );

  const suiteChoices = useMemo(
    () => resolveSuiteChoices(suitesCatalog.data, library, profilesCatalog.data),
    [library, profilesCatalog.data, suitesCatalog.data],
  );

  const permissionPrefs = useHostPermissionPrefs(ws?.id ?? wsId);
  const draftPermission = resolvePermission({
    prefs: permissionPrefs,
    surface: "workbench",
    workspaceId: ws ? unscopeIdentifier(ws.id) : null,
    executor: executors.find((exec) => exec.id === prefs.executor),
    explicit: prefs.perm,
  }).effective;
  const dispatchPeers =
    draftPermission !== "read-only" && ws
      ? (peers ?? []).filter((peer) => peer.enabled && (!peer.paired || peer.capabilities.includes("dispatch")))
      : [];
  const allowedPeerHostIds =
    dispatchScope && dispatchScope.workspaceId === ws?.id
      ? dispatchScope.peerIds.filter((id) => dispatchPeers.some((peer) => peer.hostId === id))
      : permissionPrefs.autoDispatchPeers
        ? dispatchPeers.map((peer) => peer.hostId)
        : [];

  // Untouched, empty drafts follow Host updates. Never replace an explicit pick or a prompt in progress.
  useEffect(() => {
    if (!executors.length) return;
    const current = executors.find((e) => e.id === prefs.executor);
    const state = api.ui.getState();
    const untouched =
      !prefs.executorTouched &&
      !prefs.modelTouched &&
      !state.drafts[tabKey] &&
      !state.draftMaterials[tabKey]?.length &&
      !state.submissions[tabKey];
    if (
      current &&
      !untouched &&
      (prefs.executorTouched || current.readiness.status === "ready" || current.readiness.status === "partial")
    )
      return;
    const targetWs = ws?.id ?? wsId;
    const resolvedExec = resolveInitialExecutor({
      prefs: composerMemory,
      executors,
      workspaceId: targetWs,
      explicitExecutorId: prefs.executorTouched ? prefs.executor : null,
    });
    const e = resolvedExec.executor;
    if (!e || (!untouched && e === current)) return;
    const sameRaw = Boolean(prefs.executor && rawExecutorKey(prefs.executor) === rawExecutorKey(e.id));
    const canCarryModel =
      !untouched &&
      sameRaw &&
      prefs.model !== null &&
      (e.readiness.models.length === 0 ||
        e.readiness.modelsOmitted ||
        matchModelOption(prefs.model, e.readiness.models));
    const preferred = canCarryModel
      ? { model: prefs.model, effort: prefs.effort, fast: Boolean(prefs.fast) }
      : resolvePreferredModelConfig({ prefs: composerMemory, exec: e, workspaceId: targetWs });
    if (
      e === current &&
      prefs.model === preferred.model &&
      prefs.effort === preferred.effort &&
      Boolean(prefs.fast) === preferred.fast
    )
      return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          executor: e.id,
          model: preferred.model,
          effort: preferred.effort,
          fast: preferred.fast,
        },
      },
    }));
  }, [
    composerMemory,
    prefs.executor,
    prefs.executorTouched,
    prefs.modelTouched,
    prefs.model,
    prefs.effort,
    prefs.fast,
    executors,
    api,
    tabKey,
    ws?.id,
    wsId,
  ]);

  // If a receipt without agentId was returned (e.g. legacy remote Host or recovered run), stay in Workbench and
  // switch in place as soon as the run creates its Agent.
  useEffect(() => {
    if (!acceptedRun || !waitingRun) return;
    if (waitingRun.agentId) {
      recordFirstPrompt({
        ...acceptedRun.prompt,
        agentId: waitingRun.agentId,
        turnId: waitingRun.turnId,
      });
      setAcceptedRun(null);
      openCreatedConversation(waitingRun.agentId);
      return;
    }
    if (
      waitingRun.status === "rejected" ||
      waitingRun.status === "cancelled" ||
      waitingRun.status === "failed" ||
      waitingRun.status === "skipped"
    ) {
      setAcceptedRun(null);
      api.overlays.toast(waitingRun.reason ?? t(`plans.status.${waitingRun.status}`), { kind: "err" });
    }
  }, [acceptedRun, api, openCreatedConversation, t, waitingRun]);

  const [wtDraft, setWtDraft] = useState<{
    workspaceId: string;
    state: DraftWorktreeState;
    attempt?: WorktreeAttempt;
    error?: string;
  } | null>(null);
  const [creatingWt, setCreatingWt] = useState(false);
  const worktreeEnabled = Boolean(ws?.git && !ws.unavailable && !ws.archived);
  const wt: DraftWorktreeState =
    ws && wtDraft?.workspaceId === ws.id
      ? wtDraft.state
      : { mode: "current", branch: "", baseRef: null, carry: "none" };
  const worktreeBranches = useWorkspaceGitBranches(ws, worktreeEnabled && wt.mode === "new");
  const defaultBaseRef = defaultWorktreeBaseRef(worktreeBranches.data, ws?.branch);
  const waitingForHost = !ws && conn.phase !== "live" && conn.fleetSummary.online === 0;
  const showConnecting = useDelayedPending(waitingForHost && conn.isBusy);

  if (!ws) {
    const canPairRemote = Boolean(api.platform.remoteHosts);
    const canScanQr = typeof api.platform.device?.scanQrCode === "function";
    const guidance = buildConnectionGuidance(conn, api.platform.kind, canPairRemote, t);
    const emptyContent =
      conn.phase === "no_host" ? (
        <EmptyState
          surface="stage"
          scene="stage"
          title={t("conn.guide.noHostTitle")}
          body={t("conn.guide.noHostBody")}
          actions={
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              {canPairRemote ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() =>
                    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api))
                  }
                >
                  <Icon name={canScanQr ? "camera" : "plus"} cls="sm" />
                  {t(canScanQr ? "ob.connect.scanQr" : "host.addRemote")}
                </button>
              ) : null}
              <button type="button" className="btn ghost" onClick={() => api.openOnboarding("connect")}>
                <Icon name="sparkles" cls="sm" />
                {t("conn.openGuide")}
              </button>
            </div>
          }
        />
      ) : waitingForHost ? (
        conn.isBusy && !showConnecting ? null : (
          <EmptyState
            surface="stage"
            scene="stage"
            role="status"
            title={
              conn.phase === "local_stopped" ? t("host.diag.stageStoppedTitle") : (guidance?.title ?? conn.statusText)
            }
            body={guidance?.body}
            actions={
              conn.isBusy ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  onClick={(e) => {
                    switch (guidance?.primaryAction) {
                      case "start_local":
                        return void conn.localCtrl.startNow();
                      case "connect_paused":
                        return void conn.connectPausedHosts();
                      case "retry":
                        return void conn.retry();
                      default:
                        openConnectionPopover(api, e.currentTarget);
                    }
                  }}
                >
                  {t(
                    guidance?.primaryAction === "start_local"
                      ? "host.quickStart"
                      : guidance?.primaryAction === "connect_paused"
                        ? "conn.connectNow"
                        : guidance?.primaryAction === "retry"
                          ? "common.retry"
                          : "conn.viewDetails",
                  )}
                </button>
              )
            }
          />
        )
      ) : (
        <EmptyState
          surface="stage"
          scene="files"
          title={t("draft.noWorkspace")}
          body={t("draft.noWorkspaceBody")}
          actions={
            <button type="button" className="btn primary" onClick={() => api.actions.addWorkspace()}>
              <Icon name="folder" cls="sm" />
              {t("create.addWorkspace")}
            </button>
          }
        />
      );
    if (isMobileHub) {
      return (
        <div className="mob-create-stage">
          <div className="mob-create-scroll" data-shell-swipe="reading">
            <div className="mob-create-empty">{emptyContent}</div>
          </div>
        </div>
      );
    }
    return (
      <div className="stage-empty" data-shell-swipe="reading">
        {emptyContent}
      </div>
    );
  }

  const source = api.host.directory?.sourceForWorkspace(ws.id);
  const projectName = labels.personal(project, source) ?? project?.name;
  const workspaceName = labels.workspace(ws);
  const where =
    projectName && projectName.trim().toLowerCase() !== workspaceName.trim().toLowerCase()
      ? `${projectName} · ${workspaceName}`
      : workspaceName;
  const selectTargetWorkspace = (nextWsId: string) =>
    api.ui.getState().set((s) => {
      const cur = composerOf(s, tabKey);
      if (cur.executorTouched) {
        return { comp: { ...s.comp, [tabKey]: { ...cur, workspaceId: nextWsId } } };
      }
      return {
        comp: {
          ...s.comp,
          [tabKey]: {
            ...cur,
            workspaceId: nextWsId,
            modelTouched: false,
            executor: null,
            model: null,
            effort: null,
            fast: false,
          },
        },
      };
    });

  const applyStashedDraft = (stash: StashedNewDraft) => {
    const state = api.ui.getState();
    if (
      state.newDraftStash[ws.id] !== stash ||
      state.drafts[tabKey] ||
      state.draftMaterials[tabKey]?.length ||
      state.submissions[tabKey]
    )
      return;
    state.set((s) => {
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      const nextMaterials = { ...s.draftMaterials };
      if (stash.materials.length > 0) nextMaterials[tabKey] = stash.materials;
      return {
        newDraftStash: nextStash,
        drafts: stash.text ? { ...s.drafts, [tabKey]: stash.text } : s.drafts,
        draftMaterials: nextMaterials,
        comp: {
          ...s.comp,
          [tabKey]: {
            ...composerOf(s, tabKey),
            ...(stash.suite !== undefined || stash.profile !== undefined
              ? {
                  suite: stash.suite ?? null,
                  profile: stash.profile ?? null,
                  orchTouched: Boolean(stash.suite || stash.profile),
                }
              : {}),
          },
        },
      };
    });
    triggerHaptic(api.platform, api.ui, "selection");
    focusNewComposer();
  };

  const dismissStashedDraft = () => {
    const saved = api.ui.getState().newDraftStash[ws.id];
    if (!saved || saved !== stashedDraft) return;
    api.ui.getState().set((s) => {
      if (!s.newDraftStash[ws.id]) return {};
      const nextStash = { ...s.newDraftStash };
      delete nextStash[ws.id];
      return { newDraftStash: nextStash };
    });
    api.overlays.toast(t("draft.discardedSaved"), {
      kind: "info",
      ms: 6000,
      action: {
        label: t("common.undo"),
        run: () => {
          api.ui.getState().set((s) => ({
            newDraftStash: s.newDraftStash[ws.id] ? s.newDraftStash : { ...s.newDraftStash, [ws.id]: saved },
          }));
        },
      },
    });
  };

  // leads read from this Workspace's own state; a lead about an existing Agent opens it
  const here = agents.filter((a) => a.workspaceId === ws.id && !a.archived);
  const need = here.find((a) => a.attention);
  const idle = here.find((a) => a.state === "idle" && !a.parentId && a.id !== need?.id);
  const leads = [
    need
      ? {
          key: `n-${need.id}`,
          mark: need,
          html: t(`draft.lead.${need.attention ?? "approval"}` as "draft.lead.approval", { title: need.title }),
          open: need.id,
        }
      : null,
    idle
      ? {
          key: `i-${idle.id}`,
          mark: idle,
          html: t("draft.lead.idle", { title: idle.title, exec: label.execName(idle.executor) }),
          open: idle.id,
        }
      : null,
  ].filter((x) => x !== null);

  const remote = source ? !source.local : isRemote(ws, host);
  const hostKey = source?.key ?? "local";
  const hostKind = source ? (source.local ? "local" : "remote") : host?.kind;
  const targetClient = api.host.directory?.clientForHost?.(hostKey) ?? api.host.client;
  const canAuth = canManageAgentAuth(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const canSoftware = canManageAgentSoftware(api.platform.kind, hostKind, targetClient.baseUrl, source);
  const hasReadyExecutor = executors.some(
    (e) => e.readiness.status === "ready" || e.readiness.status === "partial" || e.readiness.status === "probing",
  );
  const needsLoginQuick = executors.filter((e) => e.readiness.status === "needs-login").slice(0, 3);
  const flagshipMissing = executors
    .filter((e) => e.kind === "external" && e.readiness.status === "not-installed")
    .sort((a, b) => {
      const rank = (id: string) => {
        const raw = api.host.directory?.unscopeExecutorId?.(id).executor ?? id;
        return raw === "codex" ? 2 : raw === "claude" ? 1 : 0;
      };
      return rank(b.id) - rank(a.id);
    })
    .slice(0, 2);

  const mascotEl = (
    <div className="newwrap-mascot">
      <span className="ramulus" aria-hidden="true">
        <BrandEmblem size={isMobileHub ? 32 : 34} variant="hero" />
      </span>
    </div>
  );

  const headingEl = (
    <h2>
      {t("draft.headPre")}
      <b>{where}</b>
      {t("draft.headPost")}
    </h2>
  );

  const zeroReadyCard =
    executors.length > 0 && !hasReadyExecutor ? (
      <section className="zero-agent-card" aria-label={t("agents.store.zeroReadyTitle")}>
        <b>{t("agents.store.zeroReadyTitle")}</b>
        <p>{t("agents.store.zeroReadyDesc")}</p>
        {needsLoginQuick.length > 0 ? (
          <div className="zero-agent-quick">
            {needsLoginQuick.map((e) => (
              <div className="zero-agent-row" key={e.id}>
                <span className="set-logo" style={{ width: 22, height: 22 }}>
                  <ExecLogo executor={e.id} />
                </span>
                <span className="ell">{e.name}</span>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => {
                    if (canAuth) {
                      void import("../settings/agents/AuthWizard.tsx").then((m) =>
                        m.openAuthWizard(api, { executor: e, hostKey, remoteHost: remote }),
                      );
                    } else {
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }
                  }}
                >
                  {t("agents.store.pill.signIn")}
                </button>
              </div>
            ))}
          </div>
        ) : flagshipMissing.length > 0 ? (
          <div className="zero-agent-quick">
            {flagshipMissing.map((e) => {
              const rawId = api.host.directory?.unscopeExecutorId?.(e.id).executor ?? e.id;
              return (
                <div className="zero-agent-row" key={e.id}>
                  <span className="set-logo" style={{ width: 22, height: 22 }}>
                    <ExecLogo executor={e.id} />
                  </span>
                  <span className="ell">{e.name}</span>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={async () => {
                      if (canSoftware && targetClient.agentSoftware) {
                        try {
                          await targetClient.agentSoftware.request(rawId as never, { action: "install" });
                          api.overlays.toast(`${e.name} · ${t("agentSoftware.phase.installing")}`, {
                            kind: "info",
                          });
                        } catch (err) {
                          api.overlays.toast(formatUserError(err, t), { kind: "err" });
                        }
                      }
                      api.ui.getState().set(() => ({ settings: "agents" }));
                    }}
                  >
                    {t("agents.store.pill.get")}
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="zero-agent-acts">
          <button
            type="button"
            className="btn sm primary"
            onClick={() => api.ui.getState().set(() => ({ settings: "agents" }))}
          >
            <Icon name="agent" cls="xs" />
            {t("agents.store.manageAgents")}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => api.ui.getState().set(() => ({ settings: "providers" }))}
          >
            <Icon name="key" cls="xs" />
            {t("accounts.title")}
          </button>
        </div>
      </section>
    ) : null;

  const welcome = openingPrompt ? null : (
    <>
      {mascotEl}
      {headingEl}
      <DraftTargetBar
        project={project}
        workspace={ws}
        projects={projects}
        workspaces={workspaces}
        agents={agents}
        host={host}
        hostSources={hostSources}
        hostLabels={labels}
        sourceForWorkspace={(id) => api.host.directory?.sourceForWorkspace(id)}
        disabled={!!pending || !!waitingRunId || creatingWt}
        onSelectWorkspace={(nextId) => {
          setWtDraft(null);
          selectTargetWorkspace(nextId);
        }}
        onAddWorkspace={(pid) => api.actions.addWorkspace(pid)}
        onCreateProject={() => api.actions.createProject()}
        worktreeEnabled={false}
        showHistory={false}
      />
      {zeroReadyCard}
    </>
  );

  const setWt = (state: DraftWorktreeState) => setWtDraft({ workspaceId: ws.id, state });
  const showWorktreeDrawer = wt.mode === "new" && worktreeEnabled;

  const wtAttempt = showWorktreeDrawer ? wtDraft?.attempt : undefined;
  const wtError = showWorktreeDrawer ? wtDraft?.error : undefined;
  const worktreeDrawerEl = showWorktreeDrawer ? (
    <div className="new-tray-drawer is-wt">
      <DraftWorktreeFields
        workspace={ws}
        state={wt}
        defaultBaseRef={defaultBaseRef}
        disabled={creatingWt}
        locked={!!wtAttempt}
        onChange={setWt}
      />
    </div>
  ) : null;

  const pinOrch = async (sel?: { suite: string | null; profile: string | null }) => {
    const nextSuite = sel ? sel.suite : suite;
    const nextProfile = sel ? sel.profile : profile;
    if (
      !(await updateComposerMemory(api, ws.id, (cur) =>
        pinWorkspaceOrchDefault(cur, { workspaceId: ws.id, suite: nextSuite, profile: nextProfile }),
      ))
    )
      return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: nextSuite,
          profile: nextProfile,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.pinnedToast"), { kind: "ok" });
  };

  const clearOrchPin = async () => {
    if (!(await updateComposerMemory(api, ws.id, (cur) => forgetWorkspaceOrchDefault(cur, ws.id)))) return;
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tabKey]: {
          ...composerOf(s, tabKey),
          suite: null,
          profile: null,
          orchTouched: false,
        },
      },
    }));
    api.overlays.toast(t("draft.orch.clearedWorkspaceDefaultToast"), { kind: "ok" });
  };

  const rawExec = rawExecutorKey(prefs.executor);
  const activeOverride = authOverride?.hostKey === hostKey && authOverride.executor === rawExec ? authOverride : null;
  const execBindings = executorBindings.filter((b) => b.executor === rawExec);
  const effBinding =
    execBindings.find(
      (b) => b.scope.kind === "workspace" && unscopeIdentifier(b.scope.workspaceId) === unscopeIdentifier(ws.id),
    ) ??
    (ws
      ? execBindings.find(
          (b) => b.scope.kind === "project" && unscopeIdentifier(b.scope.projectId) === unscopeIdentifier(ws.projectId),
        )
      : undefined) ??
    execBindings.find((b) => b.scope.kind === "executor_default");

  const effectiveTarget = activeOverride?.target ?? effBinding?.target;
  const accountProfile =
    effectiveTarget?.kind === "isolated_profile"
      ? agentProfiles.find((p) => p.executor === rawExec && p.id === effectiveTarget.profileId)
      : undefined;

  const orchBarEl = openingPrompt
    ? null
    : (() => {
        let authChip: ReactNode = null;
        if (rawExec) {
          const activeExec = executors.find((e) => rawExecutorKey(e.id) === rawExec);
          const matchingPools = accountPools.filter((p) => p.executor === rawExec);
          const matchingProfiles = agentProfiles.filter((p) => p.executor === rawExec);
          const matchingCreds = vaultCredentials.filter((c) =>
            isExecutorCompatibleWithProvider(rawExec, c.provider, c.kind),
          );
          const nativeAccounts =
            activeExec?.auth?.canSwitchAccount && activeExec.auth.accounts.length > 1 ? activeExec.auth.accounts : [];
          if (
            activeOverride ||
            matchingPools.length > 0 ||
            matchingProfiles.length > 0 ||
            matchingCreds.length > 0 ||
            nativeAccounts.length > 0
          ) {
            const activeNative = activeExec?.auth?.accounts.find((a) => a.isActive) ?? activeExec?.auth?.accounts[0];
            let defaultDetail = activeNative?.email ?? activeNative?.displayName ?? t("newAgent.authEffectiveNative");
            if (effBinding?.target.kind === "host_credential") {
              const credId = effBinding.target.credentialId;
              const cred = vaultCredentials.find((c) => c.id === credId);
              if (cred) defaultDetail = cred.label;
            } else if (effBinding?.target.kind === "isolated_profile") {
              const profId = effBinding.target.profileId;
              const prof = agentProfiles.find((p) => p.id === profId);
              if (prof) defaultDetail = prof.name;
            } else if (effBinding?.target.kind === "account_pool") {
              const poolId = effBinding.target.poolId;
              const pool = accountPools.find((p) => p.id === poolId);
              if (pool) defaultDetail = t("newAgent.authOverridePool", { name: pool.name });
            }
            const wsSourceKey = ws ? (api.host.directory?.sourceForWorkspace(ws.id)?.key ?? "local") : "local";
            const targetClient = api.host.directory?.clientForHost?.(wsSourceKey) ?? api.host.client;
            authChip = (
              <button
                type="button"
                className={`new-orch-aux${activeOverride ? " is-active" : ""}`}
                disabled={!!pending || !!waitingRunId}
                onClick={(event) =>
                  api.overlays.menu(
                    event.currentTarget,
                    [
                      {
                        label: t("newAgent.authEffectiveDefault", { detail: defaultDetail }),
                        checked: !activeOverride,
                        run: () => setAuthOverride(null),
                      },
                      ...(nativeAccounts.length && targetClient.agentAuth
                        ? [
                            { sep: true as const },
                            ...nativeAccounts.map((acct) => {
                              const acctLabel = acct.email ?? acct.displayName ?? acct.id;
                              return {
                                label: acctLabel,
                                sub:
                                  [acct.provider, acct.plan].filter(Boolean).join(" · ") ||
                                  t("newAgent.authNativeSection"),
                                checked: !activeOverride && Boolean(acct.isActive),
                                run: async () => {
                                  try {
                                    await targetClient.agentAuth?.switchAccount(rawExec, {
                                      accountId: acct.id,
                                      ...(acct.provider ? { provider: acct.provider } : {}),
                                    });
                                    setAuthOverride(null);
                                    api.overlays.toast(
                                      t("newAgent.authSwitchedNative", {
                                        name: activeExec?.name ?? rawExec,
                                        account: acctLabel,
                                      }),
                                      { kind: "ok" },
                                    );
                                  } catch (err) {
                                    api.overlays.toast(formatUserError(err, t), { kind: "err" });
                                  }
                                },
                              };
                            }),
                          ]
                        : []),
                      ...(matchingPools.length ? [{ sep: true as const }] : []),
                      ...matchingPools.map((pool) => {
                        const label = t("newAgent.authOverridePool", { name: pool.name });
                        return {
                          label,
                          sub: t("accounts.poolMemberCount", { count: pool.members.length }),
                          icon: "bolt" as const,
                          checked:
                            activeOverride?.target.kind === "account_pool" && activeOverride.target.poolId === pool.id,
                          run: () =>
                            setAuthOverride({
                              hostKey,
                              executor: rawExec,
                              target: { kind: "account_pool", poolId: pool.id },
                              label,
                            }),
                        };
                      }),
                      ...(matchingProfiles.length ? [{ sep: true as const }] : []),
                      ...matchingProfiles.map((p) => {
                        const sub = p.lastAccountSummary?.email ?? p.lastAccountSummary?.displayName ?? null;
                        return {
                          label: t("newAgent.authOverrideProfile", { name: p.name }),
                          ...(sub ? { sub } : {}),
                          checked:
                            activeOverride?.target.kind === "isolated_profile" &&
                            activeOverride.target.profileId === p.id,
                          run: () =>
                            setAuthOverride({
                              hostKey,
                              executor: rawExec,
                              target: { kind: "isolated_profile", profileId: p.id },
                              label: t("newAgent.authOverrideProfile", { name: p.name }),
                            }),
                        };
                      }),
                      ...(matchingCreds.length ? [{ sep: true as const }] : []),
                      ...matchingCreds.slice(0, 10).map((c) => ({
                        label: t("newAgent.authOverrideCred", { name: c.label }),
                        sub:
                          c.verifyStatus === "invalid"
                            ? `${c.provider} · ${t("newAgent.authCredInvalid")}`
                            : c.provider,
                        checked:
                          activeOverride?.target.kind === "host_credential" &&
                          activeOverride.target.credentialId === c.id,
                        run: () =>
                          setAuthOverride({
                            hostKey,
                            executor: rawExec,
                            target: { kind: "host_credential", credentialId: c.id },
                            label: t("newAgent.authOverrideCred", { name: c.label }),
                          }),
                      })),
                    ],
                    { align: "start", side: "top" },
                  )
                }
              >
                <Icon name="key" cls="xs" />
                {activeOverride ? (
                  <span>{activeOverride.label}</span>
                ) : (
                  <>
                    <span className="tray-lbl-full">{t("newAgent.authOverride")}</span>
                    <span className="tray-lbl-short">{t("newAgent.authShort")}</span>
                  </>
                )}
                <Icon name="down" cls="xs orch-chip-chev" />
              </button>
            );
          }
        }
        const peerChip: ReactNode =
          dispatchPeers.length > 0 ? (
            <button
              type="button"
              className={`new-orch-aux is-peer${allowedPeerHostIds.length > 0 ? " is-active" : ""}`}
              disabled={!!pending || !!waitingRunId}
              aria-label={t("host.allowAgentDispatch")}
              data-tip={t("host.allowAgentDispatch")}
              onClick={() =>
                api.overlays.dialog(
                  (close) => (
                    <AgentPeerPermissions
                      peers={dispatchPeers}
                      initial={allowedPeerHostIds}
                      apply={(peerIds) => setDispatchScope({ workspaceId: ws.id, peerIds })}
                      close={close}
                    />
                  ),
                  { title: t("host.allowAgentDispatch"), cls: "wiz" },
                )
              }
            >
              <Icon name="server" cls="xs" />
              <span className="tray-peer-lbl">{t("draft.orch.peerShort")}</span>
              {allowedPeerHostIds.length ? (
                <span className="orch-dock-count num">{allowedPeerHostIds.length}</span>
              ) : null}
            </button>
          ) : null;
        const builtinsChip: ReactNode = (
          <DraftBuiltinSkillsChip
            policy={effectiveBuiltinSkills}
            globalDefault={globalBuiltinSkills}
            disabled={!!pending || !!waitingRunId}
            onChange={(next: BuiltinSkillsPolicy) => {
              const normalized = normalizeBuiltinSkillsPolicy(next);
              const matchesGlobal = builtinSkillsPoliciesEqual(normalized, globalBuiltinSkills);
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: matchesGlobal ? null : normalized,
                  },
                },
              }));
            }}
            onResetToGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
            onSavedAsGlobal={() => {
              api.ui.getState().set((s) => ({
                comp: {
                  ...s.comp,
                  [tabKey]: {
                    ...composerOf(s, tabKey),
                    builtinSkills: null,
                  },
                },
              }));
            }}
          />
        );
        const extraAux = (
          <span className="new-orch-aux-grp">
            {builtinsChip}
            {authChip}
            {peerChip}
          </span>
        );
        return (
          <DraftOrchBar
            suite={suite}
            profile={profile}
            graphLaunchMode={prefs.graphLaunchMode}
            suitesCatalog={suitesCatalog.data}
            suitesLoading={suitesCatalog.loading}
            profilesCatalog={profilesCatalog.data}
            profilesLoading={profilesCatalog.loading}
            library={library}
            workspaceId={ws.id}
            parentExecutor={prefs.executor}
            extra={extraAux}
            disabled={!!pending || !!waitingRunId}
            workspaceDefault={wsOrchDefault}
            onPinWorkspaceDefault={pinOrch}
            onClearWorkspaceDefault={clearOrchPin}
            onSelectStarter={(_suiteName, prompt) => {
              api.ui.getState().set((s) => {
                const draftTokens = { ...s.draftTokens };
                delete draftTokens[tabKey];
                return {
                  drafts: { ...s.drafts, [tabKey]: prompt },
                  draftTokens,
                };
              });
              focusNewComposer();
            }}
            onChange={(next) => {
              const nextSuiteObj = next.suite ? (suiteChoices.find((s) => s.name === next.suite) ?? null) : null;
              const nextProfiles = resolveProfileChoices({
                activeSuite: nextSuiteObj,
                catalog: profilesCatalog.data,
                library,
              });
              const nextResolved = resolveDraftOrchState({
                selection: next,
                suites: suiteChoices,
                profiles: nextProfiles,
              });
              const nextIsReadOnly = nextResolved.effectiveProfile?.access === "read-only";
              api.ui.getState().set((s) => {
                const cur = composerOf(s, tabKey);
                let nextPerm = cur.perm;
                if (nextIsReadOnly) {
                  if (cur.perm === null || autoSyncedReadOnlyRef.current) {
                    nextPerm = "read-only";
                    autoSyncedReadOnlyRef.current = true;
                  }
                } else if (autoSyncedReadOnlyRef.current && cur.perm === "read-only") {
                  nextPerm = null;
                  autoSyncedReadOnlyRef.current = false;
                }
                return {
                  comp: {
                    ...s.comp,
                    [tabKey]: {
                      ...cur,
                      suite: next.suite,
                      profile: next.profile,
                      ...(next.graphLaunchMode ? { graphLaunchMode: next.graphLaunchMode } : {}),
                      perm: nextPerm,
                      orchTouched: true,
                    },
                  },
                };
              });
            }}
          />
        );
      })();

  const prepareWorktree = async (promptText: string) => {
    setCreatingWt(true);
    try {
      const slug = promptText
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, "-")
        .slice(0, 32)
        .replace(/^-+|-+$/g, "");
      const commandId = wtAttempt?.command.commandId ?? newCommandId();
      const automatic = slug ? `feat/${slug}` : `feat/wt-${commandId.slice(-6)}`;
      const taken = worktreeBranches.data?.local.some((ref) => ref.name === automatic);
      const branch = wt.branch.trim() || (taken ? `${automatic}-${commandId.slice(-6)}` : automatic);
      const attempt: WorktreeAttempt = wtAttempt ?? {
        scope: worktreeScope(api.host, ws.id),
        command: {
          type: "worktree.create",
          commandId,
          sourceWorkspaceId: ws.id,
          branch,
          createBranch: true,
          baseRef: wt.baseRef ?? defaultBaseRef,
          path: null,
          name: branch,
          projectId: ws.projectId,
          grantToCaller: true,
          carryChanges: api.host.getState().changesByWorkspace[ws.id]?.data?.files.length ? wt.carry : "none",
          includeUntracked: true,
          runBootstrap: true,
        },
      };
      const { receipt, error } = await createDraftWorktree(api.host, attempt, !!wtAttempt);
      if ((!receipt && !error) || receipt?.error?.code === "outcome_unknown") {
        setWtDraft({
          workspaceId: ws.id,
          state: { ...wt, branch: attempt.command.branch, baseRef: attempt.command.baseRef },
          attempt,
          error: t("draft.wt.unconfirmed"),
        });
        return { cancel: true };
      }
      const newWsId = receipt?.result?.workspaceId;
      if (receipt?.status !== "accepted" || !newWsId) {
        const message =
          receipt?.error?.code === "branch_already_exists"
            ? t("draft.wt.branchExists")
            : (error ?? (receipt?.error ? formatUserError(receipt.error, t) : t("host.operation.failed")));
        setWtDraft({ workspaceId: ws.id, state: wt, error: message });
        return { cancel: true };
      }
      await waitForCreatedRow(api.host, "workspaces", newWsId);
      setWtDraft(null);
      // Keep the draft tab mounted until the Agent receipt replaces it in its pane.
      selectTargetWorkspace(newWsId);
      return { workspaceId: newWsId };
    } finally {
      setCreatingWt(false);
    }
  };

  const worktreeControls =
    !openingPrompt && showWorktreeDrawer ? (
      <>
        {isMobileHub ? <div className="mob-create-tray has-wt">{worktreeDrawerEl}</div> : null}
        {wtError && !creatingWt ? (
          <div className="draft-wt-status" role="alert">
            <Icon name="info" cls="sm" />
            <span>{wtError}</span>
            {wtAttempt && !isMobileHub ? (
              <button
                type="button"
                className="ibtn"
                aria-label={t("draft.wt.current")}
                onClick={() => setWt({ ...wt, mode: "current" })}
              >
                <Icon name="x" cls="sm" />
              </button>
            ) : null}
          </div>
        ) : null}
      </>
    ) : null;

  const composerEl = (
    <Composer
      target={tabKey}
      accountProfile={accountProfile}
      workspaceId={ws.id}
      fixedExecutor={null}
      running={false}
      newDraft
      autoFocus={!hidden && !env.keyboardAware}
      followUps={worktreeControls}
      savedDraft={
        !openingPrompt && stashedDraft
          ? { restore: () => applyStashedDraft(stashedDraft), discard: dismissStashedDraft }
          : undefined
      }
      blocked={
        ws.unavailable
          ? {
              text: t("draft.wsUnavailable", { why: formatUserError(ws.unavailable, t) }),
              err: true,
              action: !remote
                ? localCtrl.canStart
                  ? {
                      label: localCtrl.starting ? t("host.quickStarting") : t("host.quickStart"),
                      run: () => void localCtrl.startNow(),
                    }
                  : { label: t("host.openSettings"), run: () => api.openSettings("host") }
                : {
                    label: t("common.retry"),
                    run: () => void api.host.directory?.recheck(undefined, { reason: "manual" }),
                  },
            }
          : source?.capabilities && !source.capabilities.includes("operate")
            ? { text: t("host.readOnly") }
            : waitingRunId
              ? { text: t("plans.status.starting") }
              : null
      }
      beforeSend={
        showWorktreeDrawer ? { run: prepareWorktree, icon: "branch", label: t("wt.wizard.creating") } : undefined
      }
      prepareSend={(r, commandId) => {
        if (isMobileHub) {
          const stage = wrapRef.current;
          sendOrigin.current = captureMobileCreateComposer(stage);
          // A focused Send button would immediately re-expand the new reply capsule.
          const active = document.activeElement;
          if (active instanceof HTMLElement && stage?.contains(active)) active.blur();
        }
        return {
          type: "agent.create",
          commandId,
          workspaceId: r.overrideWorkspaceId ?? ws.id,
          executor: r.prefs.executor,
          model: r.prefs.model,
          effort: r.prefs.effort,
          ...(r.prefs.fast ? { fast: true } : {}),
          permissionMode: r.prefs.perm,
          parentId: null,
          text: r.text,
          ...(r.startAsGoal ? { startAsGoal: true } : {}),
          mentions: r.mentions,
          ...(r.attachments?.length ? { attachments: r.attachments } : {}),
          ...(r.carriedContext ? { carriedContext: r.carriedContext } : {}),
          ...(suite ? { suite } : {}),
          ...(profile ? { profile } : {}),
          ...(prefs.graphLaunchMode === "confirm" ? { graphLaunchMode: "confirm" as const } : {}),
          ...(!isAllBuiltinSkillsEnabled(effectiveBuiltinSkills) || prefs.builtinSkills
            ? { builtinSkills: effectiveBuiltinSkills }
            : {}),
          ...(prefs.guidanceScenario ? { guidanceScenario: prefs.guidanceScenario } : {}),
          ...(prefs.browserSessionId ? { browserSessionId: prefs.browserSessionId } : {}),
          ...(prefs.computerSessionId ? { computerSessionId: prefs.computerSessionId } : {}),
          ...(r.prefs.perm !== "read-only" && allowedPeerHostIds.length ? { allowedPeerHostIds } : {}),
          ...(authOverride &&
          authOverride.hostKey ===
            (api.host.directory?.sourceForWorkspace(r.overrideWorkspaceId ?? ws.id)?.key ?? "local") &&
          authOverride.executor === rawExecutorKey(r.prefs.executor)
            ? { authBindingOverride: authOverride.target }
            : {}),
        };
      }}
      beforeAccept={async (receipt) => {
        const id = receipt.result?.agentId;
        if (!id) return;
        // Until the row arrives, Conversation can show the prompt but has no reply editor.
        await Promise.all([sendMotion.current?.finished, waitForCreatedRow(api.host, "agents", id)]);
      }}
      onSent={(receipt) => {
        const run = receipt.result?.runId;
        const id =
          receipt.result?.agentId ?? (run ? api.host.getState().runs.find((r) => r.id === run)?.agentId : null);
        const prompt = firstPromptFromSubmission(api.ui.getState().submissions[tabKey], tabKey);
        if (!prompt) return;
        if (!id) {
          if (run) setAcceptedRun({ id: run, prompt });
          return;
        }
        recordFirstPrompt({ ...prompt, agentId: id, turnId: receipt.result?.turnId ?? null });
        return openCreatedConversation(id);
      }}
    />
  );

  const leadsEl =
    !openingPrompt && leads.length ? (
      <fieldset className="starters" aria-label={t("draft.starters")}>
        {leads.map((l) => (
          <button key={l.key} type="button" className="starter" onClick={() => api.openTab(agentKey(l.open))}>
            <AgentMark agent={l.mark} label={label.mark(l.mark)} stateLabel={label.state(l.mark)} />
            <span className="ell">{l.html}</span>
            <Icon name="arrowDiag" cls="sm go" />
          </button>
        ))}
      </fieldset>
    ) : null;

  if (isMobileHub) {
    return (
      <div
        ref={wrapRef}
        onFocusCapture={() => void preloadConversation()}
        data-sending={sendingFromHub || undefined}
        className={`mob-create-stage${openingPrompt ? " is-sending" : ""}`}
      >
        <div className="mob-create-scroll" data-shell-swipe="reading">
          {openingPrompt ? (
            <OpeningPrompt
              prompt={openingPrompt}
              workspaceId={ws.id}
              sending={Boolean(pending?.sending || acceptedRun)}
            />
          ) : (
            <div className="mob-create-body">
              <div className="mob-create-hero">
                {mascotEl}
                {headingEl}
              </div>
              {zeroReadyCard}
              <fieldset className="mob-create-quick" aria-label={t("mobile.create.quickActions")}>
                {worktreeEnabled ? (
                  <button
                    type="button"
                    className={`mob-create-qbtn${wt.mode === "new" ? " is-active" : ""}`}
                    data-act="quick-worktree"
                    aria-pressed={wt.mode === "new"}
                    disabled={!!pending || !!waitingRunId || creatingWt}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setWt({ ...wt, mode: wt.mode === "new" ? "current" : "new" });
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="branch" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.worktree")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="mob-create-qbtn"
                    data-act="quick-project"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      api.actions.createProject();
                    }}
                  >
                    <span className="mob-create-qic" aria-hidden="true">
                      <Icon name="tree" cls="sm" />
                    </span>
                    <span className="mob-create-qlbl ell">{t("mobile.create.project")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-terminal"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newTerminal(ws.id);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="term" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.terminal")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-browser"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.newBrowser();
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="globe" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.browser")}</span>
                </button>
                <button
                  type="button"
                  className="mob-create-qbtn"
                  data-act="quick-workspace"
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    api.actions.addWorkspace(ws.projectId);
                  }}
                >
                  <span className="mob-create-qic" aria-hidden="true">
                    <Icon name="folder" cls="sm" />
                  </span>
                  <span className="mob-create-qlbl ell">{t("mobile.create.workspace")}</span>
                </button>
              </fieldset>
              {orchBarEl ? <div className="mob-create-orch-strip">{orchBarEl}</div> : null}
              {leadsEl}
            </div>
          )}
        </div>
        {composerEl}
      </div>
    );
  }

  return (
    <div className={openingPrompt ? "conv" : "scroll new-agent-scroll"}>
      <div ref={wrapRef} data-shell-swipe="reading" className={openingPrompt ? "conv" : "newwrap"}>
        {openingPrompt ? (
          <OpeningPrompt
            prompt={openingPrompt}
            workspaceId={ws.id}
            sending={Boolean(pending?.sending || acceptedRun)}
          />
        ) : (
          welcome
        )}
        {composerEl}
        {openingPrompt ? null : (
          <div className="new-composer-tray">
            <div className="new-tray-row">
              <div className="new-tray-left">{orchBarEl}</div>
              <DraftTrayActions
                workspace={ws}
                disabled={!!pending || !!waitingRunId || creatingWt || !!wtAttempt}
                worktreeEnabled={worktreeEnabled}
                worktreeState={wt}
                onChangeWorktree={setWt}
              />
            </div>
          </div>
        )}
        {leadsEl}
      </div>
    </div>
  );
}
