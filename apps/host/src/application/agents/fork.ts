// Unified Conversation Fork resolver & single-transaction execution service.
// Consolidates native head fork, native turn-level fork, deferred UUID-anchored native fork
// (Claude Code), and universal context-carried fork across all 19 built-in executors + Custom ACP.
// See docs/en/architecture/fork-and-context-carry.md.
import { randomUUID } from "node:crypto";
import {
  type Agent,
  AgentFailure,
  type ContextCarryPreset,
  type ExecutorId,
  type ExecutorInfo,
  type ForkFallbackReason,
  type ForkMode,
  type ForkReason,
  type ForkStrategy,
  type Item,
  isNativeSubagent,
  type LibraryAdoption,
  type LibraryEntry,
  type LibraryResource,
  type LibrarySettings,
  type NativeRef,
  PERMISSION_MODE_RANK,
  type PendingNativeFork,
  permissionModeAvailable,
  type Schedule,
  type StartOptions,
  type Turn,
  type Workspace,
} from "@ramulus/core";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import type { ToolOutputStore } from "../../storage/tool-outputs.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { LibraryCatalogService } from "../library/catalog.ts";
import type { AgentAccessService, AgentPrincipal } from "./access.ts";
import { buildCarriedContextBundle } from "./context-bundle.ts";
import { collectWorkspaceEnvContext, type EnvContextStore } from "./env-context.ts";
import { readComposerMemory, resolveSuitePreview } from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";
import { RuntimeError } from "./runtime.ts";

type ForkRequestMode = "auto" | "native" | "context_carry";

export interface ForkRequest {
  agentId: string;
  targetWorkspaceId?: string | null | undefined;
  title?: string | null | undefined;
  fromTurnId?: string | null | undefined;
  mode?: ForkRequestMode | undefined;
  reason?: ForkReason | undefined;
  contextPreset?: ContextCarryPreset | undefined;
  targetExecutor?: ExecutorId | undefined;
  targetModel?: string | null | undefined;
}

interface ForkStore extends EnvContextStore {
  write<T>(operation: () => T): T;
  agent(id: string): Agent | null;
  saveAgent(agent: Agent): void;
  workspace(id: string): Workspace | null;
  turns(agentId: string): Turn[];
  saveTurn(turn: Turn): void;
  items(agentId: string): Item[];
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  saveItem(item: Item): void;
  saveForkedHistory?(agentId: string, turns: readonly Turn[], items: readonly Item[]): void;
  libraryAdoption(agentId: string): LibraryAdoption | null;
  saveLibraryAdoption?(agentId: string, library: LibraryAdoption): void;
  library?(): LibraryEntry[];
  libraryEntryRevision?(entryId: string, revision: number): LibraryResource | null;
  librarySettings?(): LibrarySettings;
}

interface ForkRuntimeAdapter {
  assertOpen(): void;
  isActive(agentId: string): boolean;
  isStarting(agentId: string): boolean;
  isPrewarming?(agentId: string): boolean;
  tryWarmFork?(
    agentId: string,
    ref: NativeRef,
    opts: { cwd: string; fromNativeTurnId?: string; fromNativeEntryId?: string; fromTurnIndex?: number },
  ): Promise<NativeRef | null>;
  items(agentId: string): Item[];
  flushLiveState(): void;
  buildStartOptions(agent: Agent): StartOptions;
  toolOutputStore?(): ToolOutputStore | undefined;
}

export interface ForkDependencies {
  repo: ForkStore;
  runtime: ForkRuntimeAdapter;
  executors: Executors;
  toolOutputs?: ToolOutputStore;
  agentAccess?: AgentAccessService;
  libraryCatalog?: LibraryCatalogService;
  profileCatalog?: ProfileCatalog;
  cliVersion?: string;
  hostName?: string;
  schedules?: () => Schedule[];
  envReadiness?: () => {
    terminals?: readonly import("@ramulus/core").TerminalInfo[];
    browserReady?: boolean;
    computerReady?: boolean;
    computerLiveReady?: boolean;
  };
  now?: () => number;
}

export interface ResolveForkPlanParams {
  src: Agent;
  turns: readonly Turn[];
  request: Pick<
    ForkRequest,
    "targetWorkspaceId" | "fromTurnId" | "mode" | "contextPreset" | "targetExecutor" | "targetModel"
  >;
  runtimeActive: boolean;
  executorInfo: ExecutorInfo | null | undefined;
  hasAdapterFork: boolean;
  generateSessionId?: () => string;
}

export type ForkPlan =
  | {
      strategy: "native_head";
      forkMode: "native";
      effectiveExecutor: ExecutorId;
      targetTurn: Turn;
      targetIdx: number;
      isHead: true;
      sourceNativeRef: NativeRef;
    }
  | {
      strategy: "native_turn";
      forkMode: "native";
      effectiveExecutor: ExecutorId;
      targetTurn: Turn;
      targetIdx: number;
      isHead: false;
      sourceNativeRef: NativeRef;
      fromNativeTurnId?: string;
      fromNativeEntryId?: string;
      fromTurnIndex?: number;
    }
  | {
      strategy: "native_deferred";
      forkMode: "native";
      effectiveExecutor: ExecutorId;
      targetTurn: Turn;
      targetIdx: number;
      isHead: boolean;
      sourceNativeRef: NativeRef;
      targetSessionId: string;
      fromNativeTurnId: string | null;
      fromNativeEntryId: string | null;
    }
  | {
      strategy: "context_carry";
      forkMode: "context_carry";
      reason: ForkFallbackReason;
      effectiveExecutor: ExecutorId;
      targetTurn: Turn | null;
      targetIdx: number;
      isHead: boolean;
    };

export type ExecuteAgentForkResult = {
  agentId: string;
  forkOf: string;
  forkMode: ForkMode;
  strategy: ForkStrategy;
};

/** Deterministic ForkResolver matching docs/en/architecture/fork-and-context-carry.md. */
export function resolveForkPlan(params: ResolveForkPlanParams): ForkPlan {
  const { src, turns, request, runtimeActive, executorInfo, hasAdapterFork } = params;
  const mode: ForkRequestMode = request.mode ?? "auto";
  const effectiveExecutor: ExecutorId = request.targetExecutor ?? src.executor;

  const realTurns = turns.filter((t) => t.index > 0).sort((a, b) => a.index - b.index);
  let targetIdx = -1;
  let targetTurn: Turn | null = null;

  if (request.fromTurnId) {
    targetIdx = realTurns.findIndex((t) => t.id === request.fromTurnId);
    const foundTurn = targetIdx >= 0 ? realTurns[targetIdx] : undefined;
    if (!foundTurn) {
      throw new CommandError("not_found", "Specified fork turn not found");
    }
    targetTurn = foundTurn;
  } else if (runtimeActive) {
    for (let i = realTurns.length - 1; i >= 0; i--) {
      const candidate = realTurns[i];
      if (candidate && candidate.status !== "running") {
        targetIdx = i;
        targetTurn = candidate;
        break;
      }
    }
  } else if (realTurns.length > 0) {
    const lastIdx = realTurns.length - 1;
    const lastTurn = realTurns[lastIdx];
    if (lastTurn) {
      targetIdx = lastIdx;
      targetTurn = lastTurn;
    }
  }

  const isHead = targetTurn !== null && targetIdx === realTurns.length - 1;
  const completedTurns = realTurns.filter((t) => t.status === "completed");
  const isEmptySession = realTurns.length === 0 || (!request.fromTurnId && completedTurns.length === 0);

  const carry = (reason: ForkFallbackReason): ForkPlan => ({
    strategy: "context_carry",
    forkMode: "context_carry",
    reason,
    effectiveExecutor,
    targetTurn,
    targetIdx,
    isHead,
  });

  // 1. Explicit context_carry mode
  if (mode === "context_carry") {
    return carry("user_selected");
  }

  // 1b. Native subagents are owned by their parent Agent's session and cannot be natively forked.
  if (isNativeSubagent(src)) {
    if (mode === "native") {
      throw new CommandError(
        "unsupported",
        "Native subagents do not own an independent native session; use context-carried fork",
      );
    }
    return carry("no_native_session");
  }

  // 2. Cross-executor fork
  if (request.targetExecutor && request.targetExecutor !== src.executor) {
    if (mode === "native") {
      throw new CommandError("unsupported", "Cross-executor fork does not support native session forking");
    }
    return carry("cross_executor");
  }

  // 3. Running source Agent
  if (runtimeActive) {
    if (mode === "native") {
      throw new CommandError("busy", "Agent is currently running; wait for this turn to finish before native forking");
    }
    return carry("running_source");
  }

  // 4. Zero real turns or zero completed turns when fromTurnId is omitted
  if (isEmptySession || !targetTurn) {
    if (mode === "native") {
      throw new CommandError("invalid_state", "Source Agent has no completed turns yet; cannot perform native fork");
    }
    return carry("empty_session");
  }

  // 4b. Uncommitted mid-conversation executor switch — target executor has no active synced session at head yet.
  if (src.pendingExecutorSwitch) {
    if (mode === "native") {
      throw new CommandError(
        "unsupported",
        "An executor switch is pending on this Agent; send a turn first or use context-carried fork",
      );
    }
    return carry("executor_switch");
  }

  // 4c. Mid-thread turn belongs to a prior executor segment (or an executor switch happened after targetTurn).
  const hasInterveningSwitch =
    !isHead &&
    realTurns.slice(targetIdx).some((turn) => {
      const turnExec = turn.executor ?? turn.usage?.executor ?? null;
      return turnExec !== null && turnExec !== src.executor;
    });
  if (hasInterveningSwitch) {
    if (mode === "native") {
      throw new CommandError(
        "unsupported",
        "Target turn belongs to a different executor segment; cannot perform native turn fork",
      );
    }
    return carry("unsupported_turn_fork");
  }

  // 5. No established native session or pending deferred fork
  if (!src.nativeRef && !src.pendingNativeFork) {
    if (mode === "native") {
      throw new CommandError("unsupported", "Source Agent has no native session yet; cannot perform native fork");
    }
    return carry("no_native_session");
  }

  // 6. Inspect live-probed executor capabilities (not just whether adapter.fork exists)
  const caps = executorInfo?.capabilities;
  if (!caps?.fork || !hasAdapterFork) {
    if (mode === "native") {
      throw new CommandError("unsupported", "This executor does not support native session forking");
    }
    return carry("unsupported_executor");
  }

  // 6b. Cross-workspace fork requires verified cwd-portable native session support (Built-in Engine / Codex).
  const isCrossWorkspace = Boolean(request.targetWorkspaceId && request.targetWorkspaceId !== src.workspaceId);
  if (isCrossWorkspace && !caps.portableCwdFork) {
    if (mode === "native") {
      throw new CommandError(
        "unsupported",
        "This executor binds native sessions to the original working directory; use context-carried fork across worktrees",
      );
    }
    return carry("cross_workspace");
  }

  // 7. Deferred materialization (Claude Code: `--resume --fork-session --resume-session-at --session-id`)
  if (caps.forkMaterialization === "deferred") {
    const sourceNativeRef = src.nativeRef ?? src.pendingNativeFork?.sourceNativeRef;
    if (!sourceNativeRef) {
      if (mode === "native") {
        throw new CommandError("unsupported", "Source Agent has no native session yet; cannot perform native fork");
      }
      return carry("no_native_session");
    }
    const anchorTurnId =
      targetTurn.nativeTurnId ??
      (isHead && src.pendingNativeFork ? (src.pendingNativeFork.fromNativeTurnId ?? null) : null);
    const anchorEntryId = isHead && src.pendingNativeFork ? (src.pendingNativeFork.fromNativeEntryId ?? null) : null;
    if (!isHead && !anchorTurnId) {
      if (mode === "native") {
        throw new CommandError(
          "unsupported",
          "Target turn lacks a native fork anchor; cannot perform native turn fork",
        );
      }
      return carry("unsupported_turn_fork");
    }
    return {
      strategy: "native_deferred",
      forkMode: "native",
      effectiveExecutor,
      targetTurn,
      targetIdx,
      isHead,
      sourceNativeRef,
      targetSessionId: (params.generateSessionId ?? randomUUID)(),
      fromNativeTurnId: anchorTurnId ?? null,
      fromNativeEntryId: anchorEntryId,
    };
  }

  // 8. Eager materialization (Codex, Pi, Built-in Engine, ACP session/fork)
  if (!src.nativeRef) {
    if (mode === "native") {
      throw new CommandError("unsupported", "Source Agent has no native session yet; cannot perform native fork");
    }
    return carry("no_native_session");
  }

  if (!isHead) {
    if (!caps.forkFromTurn) {
      if (mode === "native") {
        throw new CommandError("unsupported", "This executor does not support native forking from a specific turn");
      }
      return carry("unsupported_turn_fork");
    }

    if (src.executor === "pi") {
      // Pi `fork(entryId)` cuts strictly BEFORE the given user entry, so keeping turns 1..k
      // requires passing turn k+1's user `nativeEntryId`.
      const nextTurn = realTurns[targetIdx + 1];
      const nextTurnExec = nextTurn?.executor ?? nextTurn?.usage?.executor ?? null;
      const nextEntryId = !nextTurnExec || nextTurnExec === src.executor ? (nextTurn?.nativeEntryId ?? null) : null;
      if (!nextEntryId) {
        if (mode === "native") {
          throw new CommandError("unsupported", "Target turn lacks a Pi native fork anchor");
        }
        return carry("unsupported_turn_fork");
      }
      return {
        strategy: "native_turn",
        forkMode: "native",
        effectiveExecutor,
        targetTurn,
        targetIdx,
        isHead: false,
        sourceNativeRef: src.nativeRef,
        fromNativeEntryId: nextEntryId,
      };
    }

    if (src.executor === "ramulus") {
      const hasMixedExecutorHistory = realTurns.some((t) => {
        const exec = t.executor ?? t.usage?.executor ?? null;
        return exec !== null && exec !== "ramulus";
      });
      if (hasMixedExecutorHistory) {
        if (mode === "native") {
          throw new CommandError(
            "unsupported",
            "Built-in turn index fork is unavailable after mid-conversation executor switches",
          );
        }
        return carry("unsupported_turn_fork");
      }
      return {
        strategy: "native_turn",
        forkMode: "native",
        effectiveExecutor,
        targetTurn,
        targetIdx,
        isHead: false,
        sourceNativeRef: src.nativeRef,
        fromTurnIndex: targetTurn.index,
      };
    }

    const fromNativeTurnId = targetTurn.nativeTurnId ?? null;
    if (!fromNativeTurnId) {
      if (mode === "native") {
        throw new CommandError("unsupported", "Target turn lacks a native fork anchor");
      }
      return carry("unsupported_turn_fork");
    }
    return {
      strategy: "native_turn",
      forkMode: "native",
      effectiveExecutor,
      targetTurn,
      targetIdx,
      isHead: false,
      sourceNativeRef: src.nativeRef,
      fromNativeTurnId,
    };
  }

  return {
    strategy: "native_head",
    forkMode: "native",
    effectiveExecutor,
    targetTurn,
    targetIdx,
    isHead: true,
    sourceNativeRef: src.nativeRef,
  };
}

function resolvePermissionModeForTarget(
  src: Agent,
  targetInfo: ExecutorInfo | null | undefined,
): Agent["permissionMode"] {
  if (!targetInfo) return src.permissionMode;
  if (permissionModeAvailable(targetInfo.capabilities, src.permissionMode)) {
    return src.permissionMode;
  }
  if (src.permissionMode === "read-only") {
    throw new CommandError("unsupported", `${targetInfo.name} does not support read-only permission mode`);
  }
  const order = ["auto", "ask", "full", "read-only"] as const;
  for (const fallback of order) {
    if (permissionModeAvailable(targetInfo.capabilities, fallback)) return fallback;
  }
  return targetInfo.capabilities.permissionModes[0] ?? "ask";
}

function isSessionExpiredError(err: unknown): boolean {
  return (err instanceof AgentFailure || err instanceof RuntimeError) && err.code === "session_expired";
}

/**
 * Executes a unified conversation fork: resolves strategy, performs any eager native protocol
 * fork outside SQLite, flushes pending streaming/spill state, and commits Agent + history/marker
 * or carried_context + libraryAdoption in one atomic `repo.write()` transaction.
 */
export async function executeAgentFork(
  deps: ForkDependencies,
  cmd: ForkRequest,
  callerPrincipal: AgentPrincipal | null = null,
): Promise<ExecuteAgentForkResult> {
  const { repo, runtime, executors, agentAccess, libraryCatalog, profileCatalog } = deps;
  const nowFn = deps.now ?? Date.now;
  const toolOutputs = deps.toolOutputs ?? runtime.toolOutputStore?.();

  runtime.assertOpen();
  const src = repo.agent(cmd.agentId);
  if (!src) throw new CommandError("not_found", "Source Agent not found");
  const ws = repo.workspace(src.workspaceId);
  if (!ws) throw new CommandError("not_found", "Source Agent workspace not found");
  const targetWs = cmd.targetWorkspaceId ? repo.workspace(cmd.targetWorkspaceId) : ws;
  if (!targetWs) throw new CommandError("not_found", "Target workspace not found");
  if (targetWs.archived) throw new CommandError("archived", "Target workspace is archived");
  if (targetWs.unavailable) throw new CommandError("workspace_unavailable", targetWs.unavailable);
  const crossWorkspace = targetWs.id !== ws.id;
  if (crossWorkspace && callerPrincipal && agentAccess && !agentAccess.workspaceVisible(callerPrincipal, targetWs.id)) {
    throw new CommandError("forbidden", "Target workspace is outside this Agent's visibility scope");
  }

  const effectiveExecutor = cmd.targetExecutor ?? src.executor;
  const targetExecutorInfo = executors.info(effectiveExecutor);
  if (cmd.targetExecutor && !targetExecutorInfo && !executors.adapter(effectiveExecutor)) {
    throw new CommandError("not_found", "Target executor not found");
  }

  // Flush any buffered streaming deltas and live item checkpoints before inspecting source history.
  runtime.flushLiveState();

  const preTurns = repo.turns(src.id);
  const srcExecutorInfo = executors.info(src.executor);
  const srcAdapter = executors.adapter(src.executor);
  const runtimeActive = runtime.isActive(src.id) || (runtime.isStarting(src.id) && !runtime.isPrewarming?.(src.id));

  let plan = resolveForkPlan({
    src,
    turns: preTurns,
    request: cmd,
    runtimeActive,
    executorInfo: srcExecutorInfo,
    hasAdapterFork: Boolean(srcAdapter?.fork),
  });

  // Perform eager native protocol fork outside the SQLite write transaction.
  let forkedRef: NativeRef | null = null;
  if (plan.strategy === "native_head" || plan.strategy === "native_turn") {
    if (!srcAdapter?.fork) {
      throw new RuntimeError("unsupported", "This executor does not support native session forking");
    }
    const turnForkAnchors = {
      ...(plan.strategy === "native_turn" && plan.fromNativeTurnId ? { fromNativeTurnId: plan.fromNativeTurnId } : {}),
      ...(plan.strategy === "native_turn" && plan.fromNativeEntryId
        ? { fromNativeEntryId: plan.fromNativeEntryId }
        : {}),
      ...(plan.strategy === "native_turn" && plan.fromTurnIndex !== undefined
        ? { fromTurnIndex: plan.fromTurnIndex }
        : {}),
    };
    try {
      // Fast-path: reuse an already-warm (or prewarming) idle native session process with zero cold spawn.
      if (!crossWorkspace && runtime.tryWarmFork) {
        forkedRef = await runtime.tryWarmFork(src.id, plan.sourceNativeRef, {
          cwd: targetWs.path,
          ...(plan.strategy === "native_turn" && plan.fromNativeTurnId
            ? { fromNativeTurnId: plan.fromNativeTurnId }
            : {}),
          ...(plan.strategy === "native_turn" && plan.fromNativeEntryId
            ? { fromNativeEntryId: plan.fromNativeEntryId }
            : {}),
          ...(plan.strategy === "native_turn" && plan.fromTurnIndex !== undefined
            ? { fromTurnIndex: plan.fromTurnIndex }
            : {}),
        });
      }
      if (!forkedRef) {
        const startOpts = runtime.buildStartOptions(crossWorkspace ? { ...src, workspaceId: targetWs.id } : src);
        const forkOpts = {
          ...startOpts,
          ...(crossWorkspace ? { cwd: targetWs.path } : {}),
          ...turnForkAnchors,
          forkOnly: true,
        };
        const forkedSession = await srcAdapter.fork(plan.sourceNativeRef, forkOpts);
        forkedRef = forkedSession.nativeRef();
        // The child Agent will resume this native thread in another session. Wait for the
        // creating process to release its writer before committing the child Agent, otherwise
        // Codex rejects the first child turn with "already has an active writer".
        await forkedSession.close();
      }
      // Hard invariant: native fork MUST yield a distinct new session ID to protect parent isolation.
      if (!forkedRef || !forkedRef.nativeId || forkedRef.nativeId === plan.sourceNativeRef.nativeId) {
        throw new RuntimeError("protocol_error", "Native session fork did not return a distinct new session reference");
      }
    } catch (err) {
      if (isSessionExpiredError(err) && (cmd.mode ?? "auto") === "auto") {
        forkedRef = null;
        plan = {
          strategy: "context_carry",
          forkMode: "context_carry",
          reason: "session_expired",
          effectiveExecutor: plan.effectiveExecutor,
          targetTurn: plan.targetTurn,
          targetIdx: plan.targetIdx,
          isHead: plan.isHead,
        };
      } else {
        throw err;
      }
    }
  }

  // Flush spilled tool outputs in parallel before entering the SQLite write transaction for native copies.
  if (plan.forkMode === "native" && toolOutputs) {
    const cutoffIdx = plan.targetTurn.index;
    const turnsToFlush = preTurns.filter((t) => t.index > 0 && t.index <= cutoffIdx);
    if (turnsToFlush.length > 0) {
      const preItems = repo.itemsForTurns(
        src.id,
        turnsToFlush.map((t) => t.id),
        false,
      );
      const flushTasks = preItems
        .filter((item) => item.kind === "tool_call" && item.outputTruncated)
        .map((item) => toolOutputs.flushItem(src.id, item.id));
      if (flushTasks.length > 0) {
        await Promise.all(flushTasks);
      }
    }
  }

  const nowTs = nowFn();
  const newAgentId = newId("a");
  const crossExecutor = plan.effectiveExecutor !== src.executor;
  const effectiveModel = cmd.targetModel !== undefined ? cmd.targetModel : crossExecutor ? null : src.model;
  const effectiveEffort = crossExecutor
    ? null
    : effectiveModel === src.model
      ? src.effort
      : effectiveModel &&
          src.effort &&
          targetExecutorInfo?.readiness.models.find((m) => m.id === effectiveModel)?.efforts.includes(src.effort)
        ? src.effort
        : null;
  const effectiveFast = !crossExecutor && effectiveModel === src.model ? src.fast : undefined;
  const effectiveAuthBindingOverride = crossExecutor ? null : src.authBindingOverride;
  const rawPermissionMode = crossExecutor
    ? resolvePermissionModeForTarget(src, targetExecutorInfo)
    : src.permissionMode;
  const effectivePermissionMode =
    callerPrincipal && PERMISSION_MODE_RANK[rawPermissionMode] > PERMISSION_MODE_RANK[callerPrincipal.permissionMode]
      ? callerPrincipal.permissionMode
      : rawPermissionMode;
  const forkedAllowedPeers =
    effectivePermissionMode === "read-only"
      ? undefined
      : callerPrincipal
        ? (src.allowedPeerHostIds ?? []).filter((id) => callerPrincipal.allowedPeerHostIds.includes(id))
        : src.allowedPeerHostIds;

  const finalPlan = plan;

  return repo.write(() => {
    const allSourceTurns = repo.turns(src.id);
    const sourceRealTurns = allSourceTurns.filter((t) => t.index > 0).sort((a, b) => a.index - b.index);
    const cutoffIndex = finalPlan.targetTurn?.index ?? null;
    const copiedTurns = cutoffIndex !== null ? sourceRealTurns.filter((t) => t.index <= cutoffIndex) : [];

    const pendingNativeFork: PendingNativeFork | null =
      finalPlan.strategy === "native_deferred"
        ? {
            sourceNativeRef: finalPlan.sourceNativeRef,
            targetSessionId: finalPlan.targetSessionId,
            ...(finalPlan.fromNativeTurnId ? { fromNativeTurnId: finalPlan.fromNativeTurnId } : {}),
            ...(finalPlan.fromNativeEntryId ? { fromNativeEntryId: finalPlan.fromNativeEntryId } : {}),
            capturedTurnCount: copiedTurns.length,
            createdAt: nowTs,
          }
        : null;

    const explicitTitle = cmd.title?.trim() || null;
    const forked: Agent = {
      ...src,
      id: newAgentId,
      workspaceId: targetWs.id,
      title:
        explicitTitle ||
        (crossWorkspace && targetWs.branch ? `${src.title} (${targetWs.branch})` : `${src.title} (Fork)`),
      titleSource: explicitTitle ? "user" : "default",
      pendingNativeTitle: null,
      executor: finalPlan.effectiveExecutor,
      model: effectiveModel,
      effort: effectiveEffort,
      ...(effectiveFast !== undefined ? { fast: effectiveFast } : { fast: undefined }),
      ...(effectiveAuthBindingOverride !== undefined ? { authBindingOverride: effectiveAuthBindingOverride } : {}),
      poolLease: finalPlan.forkMode === "native" && !crossExecutor ? (src.poolLease ?? null) : null,
      permissionMode: effectivePermissionMode,
      allowedPeerHostIds: forkedAllowedPeers && forkedAllowedPeers.length > 0 ? forkedAllowedPeers : undefined,
      parentId: crossWorkspace || isNativeSubagent(src) ? null : src.parentId,
      ...(callerPrincipal && (crossWorkspace || isNativeSubagent(src) || !src.parentId)
        ? { spawnedByAgentId: callerPrincipal.agentId }
        : {}),
      nativeSubagent: null,
      forkOf: src.id,
      forkMode: finalPlan.forkMode,
      forkReason: cmd.reason ?? "fork",
      forkSourceTurnId: finalPlan.targetTurn?.id ?? null,
      pendingNativeFork,
      assignmentId: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: finalPlan.strategy === "native_head" || finalPlan.strategy === "native_turn" ? forkedRef : null,
      nativeGoal: null,
      nativeSessions: [],
      pendingExecutorSwitch: null,
      autoResumeState: null,
      compacting: false,
      usage: null,
      lastContextUsage: null,
      createdAt: nowTs,
      updatedAt: nowTs,
    };

    repo.saveAgent(forked);

    if (finalPlan.forkMode === "native") {
      const turnIdMap = new Map<string, string>();
      for (const srcTurn of copiedTurns) {
        turnIdMap.set(srcTurn.id, newId("t"));
      }
      const sourceItems =
        copiedTurns.length > 0
          ? repo.itemsForTurns(
              src.id,
              copiedTurns.map((t) => t.id),
              false,
            )
          : [];
      const itemsByTurn = new Map<string, Item[]>();
      for (const item of sourceItems) {
        const list = itemsByTurn.get(item.turnId) ?? [];
        list.push(item);
        itemsByTurn.set(item.turnId, list);
      }

      let lastCopiedTurnId: string | null = null;
      let lastCopiedTurnMaxOrder = -1;
      const copiedTurnRows: Turn[] = [];
      const copiedItemRows: Item[] = [];

      for (const srcTurn of copiedTurns) {
        const newTurnId = turnIdMap.get(srcTurn.id);
        if (!newTurnId) continue;
        lastCopiedTurnId = newTurnId;
        lastCopiedTurnMaxOrder = -1;

        const status: Turn["status"] = srcTurn.status === "running" ? "interrupted" : srcTurn.status;
        const endedAt = status === "interrupted" && srcTurn.endedAt === null ? nowTs : srcTurn.endedAt;
        const usage = srcTurn.usage ? { ...srcTurn.usage, turnId: newTurnId, agentId: newAgentId } : srcTurn.usage;
        // Copy turn record (NEVER inserting duplicate rows into `turn_usage`).
        copiedTurnRows.push({
          ...srcTurn,
          id: newTurnId,
          agentId: newAgentId,
          status,
          endedAt,
          ...(usage !== undefined ? { usage } : {}),
        });

        const turnItems = (itemsByTurn.get(srcTurn.id) ?? []).sort((a, b) => a.order - b.order);
        for (const srcItem of turnItems) {
          if (srcItem.kind === "follow_up" && srcItem.status === "pending") continue;
          const newItemId = newId("i");
          let copied: Item;
          switch (srcItem.kind) {
            case "agent_message":
            case "reasoning":
              copied = { ...srcItem, id: newItemId, agentId: newAgentId, turnId: newTurnId, streaming: false };
              break;
            case "tool_call":
              if (srcItem.outputTruncated) {
                toolOutputs?.copySpill(src.id, srcItem.id, newAgentId, newItemId);
              }
              copied = {
                ...srcItem,
                id: newItemId,
                agentId: newAgentId,
                turnId: newTurnId,
                status: srcItem.status === "running" ? "failed" : srcItem.status,
                completedAt: srcItem.status === "running" ? (srcItem.completedAt ?? nowTs) : srcItem.completedAt,
                ...(srcItem.nestedCalls?.some((c) => c.status === "running")
                  ? {
                      nestedCalls: srcItem.nestedCalls.map((c) =>
                        c.status === "running" ? { ...c, status: "cancelled" as const } : c,
                      ),
                    }
                  : {}),
              };
              break;
            case "subagent":
              copied = {
                ...srcItem,
                id: newItemId,
                agentId: newAgentId,
                turnId: newTurnId,
                status: srcItem.status === "running" ? "interrupted" : srcItem.status,
              };
              break;
            case "permission_request":
              copied = {
                ...srcItem,
                id: newItemId,
                agentId: newAgentId,
                turnId: newTurnId,
                status: srcItem.status === "pending" ? "cancelled" : srcItem.status,
                decidedAt: srcItem.status === "pending" ? (srcItem.decidedAt ?? nowTs) : srcItem.decidedAt,
              };
              break;
            case "question":
              copied = {
                ...srcItem,
                id: newItemId,
                agentId: newAgentId,
                turnId: newTurnId,
                status: srcItem.status === "pending" ? "cancelled" : srcItem.status,
              };
              break;
            case "follow_up":
              copied = {
                ...srcItem,
                id: newItemId,
                agentId: newAgentId,
                turnId: newTurnId,
                afterTurnId: srcItem.afterTurnId ? (turnIdMap.get(srcItem.afterTurnId) ?? null) : null,
                admittedTurnId: srcItem.admittedTurnId ? (turnIdMap.get(srcItem.admittedTurnId) ?? null) : null,
              };
              break;
            default:
              copied = { ...srcItem, id: newItemId, agentId: newAgentId, turnId: newTurnId };
              break;
          }
          if (copied.order > lastCopiedTurnMaxOrder) lastCopiedTurnMaxOrder = copied.order;
          copiedItemRows.push(copied);
        }
      }

      if (lastCopiedTurnId) {
        copiedItemRows.push({
          id: newId("i"),
          agentId: newAgentId,
          turnId: lastCopiedTurnId,
          order: lastCopiedTurnMaxOrder + 1,
          createdAt: nowTs,
          kind: "fork_marker",
          sourceAgentId: src.id,
          sourceTitle: src.title,
          sourceTurnIndex: finalPlan.targetTurn.index,
          forkMode: "native",
          deferred: finalPlan.strategy === "native_deferred",
          reason: null,
        });
      }

      if (repo.saveForkedHistory) {
        repo.saveForkedHistory(newAgentId, copiedTurnRows, copiedItemRows);
      } else {
        for (const t of copiedTurnRows) repo.saveTurn(t);
        for (const item of copiedItemRows) repo.saveItem(item);
      }
    } else {
      // Context-carried fork: card-only (no duplicated parent turns/bubbles).
      if (sourceRealTurns.length > 0 && finalPlan.targetTurn !== null) {
        const allSourceItems = runtime.items(src.id);
        const targetContextWindow =
          !crossExecutor && (cmd.targetModel === undefined || cmd.targetModel === src.model)
            ? (src.lastContextUsage?.contextWindow ?? src.usage?.contextWindow ?? null)
            : null;
        const bundle = buildCarriedContextBundle({
          agent: src,
          workspace: ws,
          turns: allSourceTurns,
          items: allSourceItems,
          upToTurnId: finalPlan.targetTurn.id,
          preset: cmd.contextPreset ?? "standard",
          targetContextWindow,
          now: nowTs,
        });
        const turn0Id = newId("t");
        repo.saveTurn({
          id: turn0Id,
          agentId: newAgentId,
          index: 0,
          status: "completed",
          startedAt: nowTs,
          endedAt: nowTs,
          message: null,
        });
        repo.saveItem({
          id: newId("i"),
          agentId: newAgentId,
          turnId: turn0Id,
          order: 0,
          createdAt: nowTs,
          kind: "carried_context",
          bundle,
          reason: finalPlan.reason,
          deliveryStatus: "pending",
          injectedTurnId: null,
        });
      }
    }

    // Copy or re-resolve Library adoption in the exact same transaction (always re-resolve when crossing workspaces!).
    if (repo.saveLibraryAdoption) {
      if (!crossExecutor && !crossWorkspace) {
        const adoption = repo.libraryAdoption(src.id);
        if (adoption) repo.saveLibraryAdoption(forked.id, adoption);
      } else if (repo.library && repo.librarySettings && repo.libraryEntryRevision) {
        const settings = repo.librarySettings();
        const lookupCatalog = libraryCatalog ?? profileCatalog;
        const suite = forked.suite ? (lookupCatalog?.getSuite(forked.suite) ?? null) : null;
        const resolvedRosterSummary = suite
          ? resolveSuitePreview({
              suite,
              getProfile: (name, suiteName) => lookupCatalog?.getProfile(name, suiteName) ?? null,
              executors,
              capabilityRouting: settings.capabilityRouting,
              composerMemory: readComposerMemory(repo),
              workspaceId: forked.workspaceId,
              parentExecutor: forked.executor,
            }).roles.flatMap((r) =>
              r.resolvedExecutor !== null
                ? [{ role: r.role, archetype: r.archetype, executor: r.resolvedExecutor }]
                : [],
            )
          : undefined;
        const resolved = resolveAgentAdoption({
          workspaceId: forked.workspaceId,
          executor: forked.executor,
          cliVersion: deps.cliVersion ?? "0.0.1",
          libraryEntries: repo.library(),
          readOnly: forked.permissionMode === "read-only",
          guidanceScenario: forked.suite || forked.profile ? "orchestration" : "default",
          envContext: collectWorkspaceEnvContext(repo, deps.hostName, targetWs, {
            schedules: deps.schedules?.(),
            ...deps.envReadiness?.(),
          }),
          suiteName: forked.suite ?? null,
          profileName: forked.profile ?? null,
          ...(forked.graphLaunchMode ? { graphLaunchMode: forked.graphLaunchMode } : {}),
          ...(resolvedRosterSummary ? { resolvedRosterSummary } : {}),
          activeInstructionSetId: settings.activeInstructionSetId,
          resolveRevision: (entryId, rev) => repo.libraryEntryRevision?.(entryId, rev) ?? null,
          ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
          ...(forked.builtinSkills ? { builtinSkillsPolicy: forked.builtinSkills } : {}),
          now: nowTs,
          ...(profileCatalog ? { catalog: profileCatalog } : {}),
        });
        repo.saveLibraryAdoption(forked.id, resolved.adoption);
      }
    }

    return {
      agentId: forked.id,
      forkOf: src.id,
      forkMode: finalPlan.forkMode,
      strategy: finalPlan.strategy,
    };
  });
}
