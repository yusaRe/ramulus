// Agent runtime: drives native sessions through adapters and records what happens.
//
// Turn contract with adapters: a turn ends with `turn.done`, or with an `error` event (the turn
// then fails; `transport_lost` makes it `unknown`, because the Agent may still have acted).
// Only a user-selected mode upgrade can cover pending tool approvals. Questions always wait for the user.
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join, resolve } from "node:path";
import {
  type Agent,
  type AgentAdapter,
  type AgentAutoResumeOverride,
  type AgentCapabilities,
  type AgentErrorCode,
  type AgentEvent,
  AgentFailure,
  type AgentSession,
  type AttachmentRef,
  type AttentionKind,
  type AutoResumeState,
  automaticApprovalOption,
  type CarriedContextBundle,
  type CommandOf,
  type ComputerLiveStandardStage,
  type ContextCarryPreset,
  ContextUsage,
  classifyAgentFailure,
  classifyApprovalRisk,
  collectArchivedAncestors,
  compactFileDiffs,
  compactToolInput,
  type ErrorRecoveryAction,
  type ExecutorId,
  type Item,
  type ItemOf,
  isActiveAgentState,
  isBlockingQuestion,
  isNativeSubagent,
  isRetryableAgentErrorCode,
  type LibraryAdoption,
  libraryProfileExecutor,
  type ModelSelection,
  type NativeGoal,
  type NativeRef,
  type NestedToolCall,
  nativeGoalSupportsAction,
  type PermissionMode,
  type RequestAnswer,
  type ResolvedAttachment,
  type ReviewTarget,
  recoveryActionForErrorCode,
  resolveLibraryTarget,
  type SlashCommand,
  type StartOptions,
  type StreamDelta,
  sameLibraryHook,
  sanitizeNativeTitle,
  selectLibraryAccount,
  stripInjectedPromptEnvelopes,
  stripRedundantEditToolInput,
  type ToolOutputChunk,
  type Turn,
  type TurnInput,
  type TurnInterruptionKind,
  type TurnOrigin,
  type TurnStatus,
  type TurnUsage,
  unwrapErrorPayload,
  type Workspace,
} from "@ramulus/core";
import type { AccountPoolService } from "../../agents/account-pools.ts";
import { type MemoryPressureLevel, resolveWarmIdleSessionPolicy } from "../../runtime/memory-pressure.ts";
import type { AttachmentStore } from "../../storage/attachments.ts";
import {
  INLINE_TOOL_OUTPUT_MAX_BYTES,
  ToolOutputSpill,
  type ToolOutputStore,
  truncateToolOutput,
} from "../../storage/tool-outputs.ts";
import { newId } from "../../util/ids.ts";
import type { CheckpointService, TurnCheckpointRecorder } from "../../workspace/checkpoints.ts";
import { resolveEntryResource } from "../library/catalog.ts";
import type { AgentRuntimeStore } from "../ports.ts";
import type { TurnScheduling } from "../scheduling/ports.ts";
import {
  computeAuthSessionFingerprint,
  isAccountRecoveryErrorCode,
  isCrossAccountResumeFailure,
  shouldRecycleSessionOnError,
} from "./auth-fingerprint.ts";
import type { ResolvedAgentLaunchAuth } from "./auth-resolver.ts";
import {
  buildCarriedContextBundle,
  estimateTokens,
  extractPreviewLines,
  formatCarriedContextEnvelope,
} from "./context-bundle.ts";
import {
  findResumableNativeSessionByTarget,
  markNativeSessionUnresumable,
  upsertAgentNativeSession,
} from "./executor-switch.ts";
import type { Executors } from "./executors.ts";
import { type ExecuteAgentForkResult, executeAgentFork, type ForkRequest } from "./fork.ts";
import { formatInterruptedPriorTurnsEnvelope, selectPriorInterruptedTurns } from "./interrupted-carry.ts";
import { importedPermission } from "./launch-permission.ts";
import { type DelegationUpdates, delegationMessage, delegationPrompt } from "./parent-wake.ts";
import { expireMessageQuestions, resolveQuestion, sameQuestionSession } from "./questions.ts";

function settleRunningNestedCalls(
  nestedCalls: readonly NestedToolCall[] | undefined,
  terminal: "completed" | "cancelled",
): NestedToolCall[] | undefined {
  if (!nestedCalls || nestedCalls.length === 0) return undefined;
  let changed = false;
  const next = nestedCalls.map((call) => {
    if (call.status !== "running") return call;
    changed = true;
    return { ...call, status: terminal };
  });
  return changed ? next : [...nestedCalls];
}

function toAttachmentRefs(attachments?: readonly (AttachmentRef | ResolvedAttachment)[]): AttachmentRef[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map(
    ({
      id,
      kind,
      name,
      mime,
      size,
      sha256,
      width,
      height,
      lqip,
      sourcePath,
      lineStart,
      lineEnd,
      language,
      url,
      selector,
      lineCount,
    }) => ({
      id,
      kind,
      name,
      mime,
      size,
      sha256,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(lqip !== undefined ? { lqip } : {}),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(selector !== undefined ? { selector } : {}),
      ...(lineCount !== undefined ? { lineCount } : {}),
    }),
  );
}

export class RuntimeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class SessionCleanupError extends Error {
  constructor(cause: unknown) {
    super("Unable to confirm that the native Agent session closed", { cause });
  }
}

interface ActiveTurn {
  initialGoal?: TurnStartMeta["initialGoal"];
  /** Immutable owner of the original send, independent of later steering. */
  readonly protectedInput?: TurnStartMeta["protectedInput"];
  /** At most one correction can join the initial Guide send before it leaves the Host. */
  guideCorrection?: { text: string; image: ResolvedAttachment; guard: NonNullable<TurnStartMeta["protectedInput"]> };
  liveSteers?: {
    itemId: string;
    guard: NonNullable<TurnStartMeta["protectedInput"]>;
    sentAt: number;
    echoedAt?: number;
    firstText?: boolean;
  }[];
  /** Wake only the Live corrections waiting for this exact turn's first send. */
  liveAdmission?: AbortController;
  liveSendStarted?: number;
  liveFirstText?: boolean;
  /** Only whitespace-only message starts need a pending owner. */
  liveTextStarts?: Map<string, () => void>;
  /** A native goal was accepted, but no activity confirmed that its turn started. */
  goalStartTimer?: ReturnType<typeof setTimeout> | undefined;
  turn: Turn;
  order: number;
  /** Streamed text/reasoning key → item id. */
  keys: Map<string, string>;
  /** Tool call id → item id. */
  tools: Map<string, string>;
  /** Subagent id → item id. */
  subagents: Map<string, string>;
  planItemId: string | null;
  dispatched: boolean;
  /** True once the turn prompt was actually accepted by the native runtime (not aborted pre-wire). */
  nativeDelivered?: boolean;
  /** True when the adapter explicitly signalled `turn.done` with `undelivered: true`. */
  undeliveredFromAdapter?: boolean;
  /** Snapshot of pendingExecutorSwitch before send so an undelivered turn can restore undo state. */
  committedPendingSwitch?: Agent["pendingExecutorSwitch"] | null;
  stopping?: boolean;
  stopTimer: ReturnType<typeof setTimeout> | null;
  /** Non-null during graceful Host shutdown so protocol-confirmed cancellation records the true reason. */
  shutdownMessage?: string | null;
  /** True when the turn was intentionally admitted on a hidden/ephemeral archived system agent. */
  allowArchived?: boolean;
  usage: TurnUsage | null;
  /** Context-only fallback captured from ACP `usage_update` in case the Agent never sends `PromptResponse.usage`. */
  contextUsageFallback?: TurnUsage | null;
  /** Timestamp of last persisted mid-turn context usage write (throttles rapid-fire SQLite updates). */
  lastContextPersistAt?: number;
  /** Buffered mid-turn context usage update awaiting throttle expiry or turn completion. */
  pendingContextUsage?: {
    usage: ContextUsage;
    lastContextUsage: NonNullable<Agent["lastContextUsage"]>;
  } | null;
  checkpoint: TurnCheckpointRecorder | null;
  /** Deduplicated notice texts emitted during this turn. */
  seenNotices?: Set<string>;
  /** True once an error item has been persisted for this turn. */
  hasErrorItem?: boolean;
  /** Original user turn input, retained in memory to support one-shot zero-side-effect fresh-session fallback. */
  input?: TurnInput;
  /** True when this turn resumed or reused a session attached to a pre-existing `nativeRef`. */
  resumedFromNativeRef?: boolean;
  /** True when auth/gateway changed since last success or the previous user turn failed with an account/rate-limit error. */
  authChangedBeforeTurn?: boolean;
  /** Guard ensuring speculative fresh-session fallback runs at most once per turn. */
  freshSessionRetried?: boolean;
  /** True once a speculative fresh session produced output or completed and committed its new `nativeRef`. */
  speculativeCommitted?: boolean;
  /** Carried conversation context prepared for a speculative fresh session (persisted only once committed). */
  deferredCarriedBundle?: CarriedContextBundle | null;
  /** Previous `nativeRef` replaced by a speculative fresh session (marked unresumable once committed). */
  deferredPreviousNativeRef?: NativeRef | null;
  /** New `nativeRef` from a speculative fresh session, held until first real output or turn completion. */
  pendingFreshNativeRef?: NativeRef | null;
  /** Bound account pool & active member owning this turn, when running under an `account_pool`. */
  poolId?: string | null;
  poolMemberId?: string | null;
  poolMemberLabel?: string | null;
  /** Failover hops already executed in the current turn / auto-failover continuation chain. */
  poolSwitchAttempts?: number;
  /** Member IDs already tried and failed during this turn / continuation chain. */
  poolTriedMemberIds?: string[];
}

interface ActiveSubagent {
  nativeId: string;
  childAgentId: string;
  parentAgentId: string;
  parentItemId: string | null;
  turn: ActiveTurn | null;
  background: boolean;
  hasPrompt: boolean;
  producedMessage: boolean;
}

interface PendingRequest {
  /** Keep a residual grant out of snapshots, events and attention until the adapter settles. */
  automatic?: ItemOf<"permission_request">;
  itemId: string;
  targetAgentId: string;
  kind: "approval" | "question";
  blocking?: boolean;
  answering: boolean;
}

export interface ApplyPermissionResult {
  effect: "applied" | "deferred_to_next_turn";
  autoApprovedCount: number;
}

type EffortEffect = "applied" | "deferred_to_next_turn" | "unknown";

interface Run {
  session: AgentSession | null;
  sessionExecutor: ExecutorId | null;
  sessionAuthFingerprint: string | null;
  sessionAdoptionFingerprint: string | null;
  hooks: LibraryAdoption["hooks"];
  modelSelection: ModelSelection;
  /** Serialize session-wide changes and drain them before reusing the process. */
  effortUpdate?: Promise<EffortEffect>;
  effortUnconfirmed?: boolean;
  sessionPermissionMode: PermissionMode | null;
  pendingPermissionMode: PermissionMode | null;
  permissionModeDirty: boolean;
  /** Turn ID during which the user upgraded to `full`, so residual in-flight approvals auto-approve immediately. */
  autoApproveTurnId: string | null;
  starting: Promise<AgentSession> | null;
  /** True while `starting` is exclusively a speculative background `prewarm()` (no turn/compact active). */
  prewarming: boolean;
  turn: ActiveTurn | null;
  changingGoal?: "activate" | "modify" | undefined;
  /** Short window after an explicit goal-resume command during which a `goalState` adapter may adopt its resumed turn. */
  goalResumeArmedUntil?: number | undefined;
  /** True while manual or queued `agent.compact` is running on this session. */
  compacting: boolean;
  /** Latest turn ID associated with an active compaction, allowing follow-ups to queue behind it. */
  compactingTurnId: string | null;
  /** Synchronizes `runtime.compact()` with the session event pump's `context.compacted` commit. */
  compactWaiter: {
    settled: boolean;
    result: { summary: string | null; tokensBefore: number | null; tokensAfter: number | null } | null;
    resolve: () => void;
  } | null;
  /** Projected native subagents keyed by runtime-native subagentId (persists across turns while session is open). */
  subagents: Map<string, ActiveSubagent>;
  hasNativeTasks?: boolean;
  /** Pending request id → item id and kind. */
  requests: Map<string, PendingRequest>;
  /** Whether post-turn on-demand native title generation has already been triggered for this session. */
  titleGenerateAttempted: boolean;
  /** Monotonic timestamp used for LRU eviction of idle warm sessions. */
  lastTouchedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface TurnStartMeta {
  /** Answering one message does not dismiss the other questions on the same thread. */
  messageReply?: boolean;
  /** In-memory delivery guard. Never persist callbacks or replay a retired
   * visual input when resuming a native session. */
  protectedInput?: {
    guideRunId?: string;
    admission?: { signal: AbortSignal; waitMs: number };
    context: string;
    verify: () => void;
    initialItemId?: string;
    sent: (waitForEcho?: boolean) => void;
    echoed?: () => void;
    failed: () => void;
    responded: (afterEcho?: boolean) => void;
    timing?: (stage: ComputerLiveStandardStage, elapsedMs: number) => void;
  };
  initialGoal?: { action: Extract<CommandOf<"agent.goal">["action"], { kind: "set" }>; nativeId: string | null };
  origin?: TurnOrigin;
  autoResumeOfTurnId?: string | null;
  autoResumeAttempt?: number | null;
  /** Carried failover hop count across mid-turn automatic account-pool continuation turns. */
  poolSwitchAttempts?: number;
  /** Carried member IDs already attempted in this failover chain. */
  poolTriedMemberIds?: string[];
}

export interface CommandOutputSink {
  append(agentId: string, toolUseId: string, chunk: string): unknown;
  complete(agentId: string, toolUseId: string, exitCode?: number | null): unknown;
  snapshot?(agentId: string, toolUseId: string): unknown;
}

export interface RuntimeOptions {
  libraryRoot?: string;
  /** Optional path to persist a clean-shutdown marker so restart recovery distinguishes graceful restart from crash. */
  shutdownMarkerPath?: string;
  attachments?: AttachmentStore;
  toolOutputs?: ToolOutputStore;
  commandOutputs?: CommandOutputSink;
  checkpoints?: CheckpointService;
  now?: () => number;
  /** How often streamed items are checkpointed to SQLite while they grow. */
  flushMs?: number;
  /** How long to coalesce rapid per-item deltas before publishing (ms). */
  deltaCoalesceMs?: number;
  /** Close an idle native session after this long (it is resumed on the next send). */
  idleCloseMs?: number;
  /** Maximum concurrent idle resumable sessions kept warm in memory before LRU eviction (default 6). */
  maxWarmIdleSessions?: number;
  /** How long to wait for the Agent to confirm a stop before marking the turn unknown. */
  stopTimeoutMs?: number;
  /** Maximum wait for native activity after a goal mutation was accepted. */
  goalStartTimeoutMs?: number;
  /** How long to wait for active turns to confirm protocol cancellation during graceful Host shutdown. */
  shutdownCancelTimeoutMs?: number;
}

export interface AgentRuntimeHooks {
  envForAgent?: (agentId: string) => Record<string, string> | undefined;
  launchAuthForAgent?: (agent: Agent, adoption: LibraryAdoption | null) => ResolvedAgentLaunchAuth;
  launchAuthForTarget?: (target: {
    workspaceId: string;
    executor: ExecutorId;
    authBindingOverride?: Agent["authBindingOverride"];
  }) => ResolvedAgentLaunchAuth;
  accountPools?: AccountPoolService;
  effectivePoolIdForAgent?: (agent: Agent) => string | null;
  prepareLibraryLaunch?: (agent: Agent, adoption: LibraryAdoption, profileId?: string) => LibraryAdoption;
  onAgentImported?: (agent: Agent, workspace: Workspace, now: number) => void;
  onTurnStarted?: (agentId: string) => void;
  onTurnFinished?: (agentId: string, turn: Turn) => void;
  onTurnReconciled?: (agentId: string, turn: Turn) => void;
  onAgentStateChanged?: (agentId: string, agent: Agent) => void;
  onSessionClosed?: (agentId: string) => void;
  onExecutorIdle?: (executor: ExecutorId) => void;
  onCommandsUpdated?: (agent: Agent, commands: SlashCommand[]) => void;
}

const TOOL_PREVIEW_EMIT_THROTTLE_MS = 1_000;
const MAX_IDLE_RUN_ENTRIES = 256;
const MAX_PREWARM_CONCURRENCY = 2;

interface ActiveToolSpill {
  spill: ToolOutputSpill;
  lastPreviewEmitAt: number;
}

export class AgentRuntime {
  private readonly repo: AgentRuntimeStore;
  private readonly executors: Executors;
  private readonly attachments: AttachmentStore | undefined;
  private readonly toolOutputs: ToolOutputStore | undefined;
  private readonly commandOutputs: CommandOutputSink | undefined;
  private readonly checkpoints: CheckpointService | undefined;
  private readonly runs = new Map<string, Run>();
  /** Fast lookup from projected child Agent ID → owning ActiveSubagent record. */
  private readonly subagentByChildId = new Map<string, ActiveSubagent>();
  /** Items changed in memory but not yet persisted. */
  private readonly live = new Map<string, Item>();
  private readonly inlineOutputBytes = new Map<string, number>();
  private readonly dirty = new Set<string>();
  /** Append-only rolling spill buffers for currently running tool calls exceeding 40 KiB. */
  private readonly toolSpills = new Map<string, ActiveToolSpill>();
  /** Follow-up item IDs currently being steered into an active turn (guards concurrent mutations). */
  private readonly steeringFollowUps = new Set<string>();
  /** Per-agent serialized native rename write-back chains so rapid renames execute in order. */
  private readonly titleSyncChains = new Map<string, Promise<void>>();
  /** Agents currently running an on-demand native title generation call. */
  private readonly generatingTitles = new Set<string>();
  /** Coalesced outbound stream deltas keyed by `${itemId}:${field}`. */
  private readonly pendingDeltas = new Map<string, StreamDelta>();
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDeltaFlushAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly libraryRoot: string | undefined;
  private readonly shutdownMarkerPath: string | undefined;
  private readonly now: () => number;
  private readonly flushMs: number;
  private readonly deltaCoalesceMs: number;
  private readonly idleCloseMs: number;
  private readonly maxWarmIdleSessions: number;
  private memoryPressure: MemoryPressureLevel = "normal";
  private prewarmingCount = 0;
  /** Track the entire fork operation, including a CLI still opening when shutdown begins. */
  private readonly detachedForks = new Set<Promise<NativeRef | null>>();
  private readonly stopTimeoutMs: number;
  private readonly goalStartTimeoutMs: number;
  private readonly shutdownCancelTimeoutMs: number;
  private readonly shutdownWaiters = new Map<string, (() => void)[]>();
  private readonly turnSettledWaiters = new Map<string, (() => void)[]>();
  private draining = false;
  private closing = false;
  private scheduling: TurnScheduling | null = null;
  private agentHooks: AgentRuntimeHooks | null = null;
  /** Monotonic auth epochs incremented when Host credentials, bindings, profiles, or native accounts change. */
  private globalAuthEpoch = 0;
  private readonly executorAuthEpochs = new Map<string, number>();
  /** Per-agent auth recovery metadata retained even after idle `Run` entries are pruned. */
  private readonly authRecoveryMeta = new Map<
    string,
    { lastSuccessAuthFp: string | null; lastAuthFailureAt: number | null }
  >();

  constructor(repo: AgentRuntimeStore, executors: Executors, options: RuntimeOptions = {}) {
    this.repo = repo;
    this.libraryRoot = options.libraryRoot;
    this.shutdownMarkerPath = options.shutdownMarkerPath;
    this.attachments = options.attachments;
    this.toolOutputs = options.toolOutputs;
    this.commandOutputs = options.commandOutputs;
    this.checkpoints = options.checkpoints;
    this.executors = executors;
    this.now = options.now ?? Date.now;
    this.flushMs = options.flushMs ?? 1_500;
    this.deltaCoalesceMs = options.deltaCoalesceMs ?? 16;
    const adaptiveIdlePolicy = resolveWarmIdleSessionPolicy(totalmem(), "normal");
    this.idleCloseMs = options.idleCloseMs ?? adaptiveIdlePolicy.idleCloseMs;
    this.maxWarmIdleSessions = Math.max(1, options.maxWarmIdleSessions ?? adaptiveIdlePolicy.maxWarmIdleSessions);
    this.stopTimeoutMs = options.stopTimeoutMs ?? 15_000;
    this.goalStartTimeoutMs = options.goalStartTimeoutMs ?? 30_000;
    this.shutdownCancelTimeoutMs = Math.max(0, options.shutdownCancelTimeoutMs ?? 2_000);
  }

  attachScheduling(scheduling: TurnScheduling): void {
    this.scheduling = scheduling;
  }

  attachAgentHooks(hooks: AgentRuntimeHooks): void {
    this.agentHooks = hooks;
  }

  private notifySessionClosed(agentId: string): void {
    const run = this.runs.get(agentId);
    if (run?.hasNativeTasks && !run.session) {
      run.hasNativeTasks = false;
      if (this.repo.agent(agentId)?.nativeTasks) {
        this.repo.write(() => this.updateAgent(agentId, { nativeTasks: null }, { touchUpdatedAt: false }));
      }
    }
    try {
      this.agentHooks?.onSessionClosed?.(agentId);
    } catch (err) {
      console.error("[runtime] onSessionClosed hook error:", err);
    }
  }

  private closeSessionRef(agentId: string, session: AgentSession | null): Promise<void> {
    this.notifySessionClosed(agentId);
    if (!session) return Promise.resolve();
    return session.close().catch(() => {});
  }
  private run(agentId: string): Run {
    let r = this.runs.get(agentId);
    if (!r) {
      if (this.runs.size >= MAX_IDLE_RUN_ENTRIES) {
        this.pruneIdleRuns();
      }
      r = {
        session: null,
        sessionExecutor: null,
        sessionAuthFingerprint: null,
        sessionAdoptionFingerprint: null,
        hooks: [],
        modelSelection: { model: null, effort: null },
        sessionPermissionMode: null,
        pendingPermissionMode: null,
        permissionModeDirty: false,
        autoApproveTurnId: null,
        starting: null,
        prewarming: false,
        turn: null,
        compacting: false,
        compactingTurnId: null,
        compactWaiter: null,
        subagents: new Map(),
        requests: new Map(),
        titleGenerateAttempted: false,
        lastTouchedAt: this.now(),
        idleTimer: null,
      };
      this.runs.set(agentId, r);
    }
    return r;
  }

  private hasActiveSubagents(r: Run): boolean {
    for (const sub of r.subagents.values()) {
      if (sub.turn !== null) return true;
    }
    return false;
  }

  private maybePruneRun(agentId: string): void {
    const r = this.runs.get(agentId);
    if (!r) return;
    if (
      !r.session &&
      !r.starting &&
      !r.turn &&
      !r.compacting &&
      !r.hasNativeTasks &&
      !this.hasActiveSubagents(r) &&
      r.requests.size === 0 &&
      !r.idleTimer
    ) {
      for (const sub of r.subagents.values()) this.subagentByChildId.delete(sub.childAgentId);
      r.subagents.clear();
      this.runs.delete(agentId);
    }
  }

  private pruneIdleRuns(): void {
    for (const [agentId, r] of this.runs) {
      if (
        !r.session &&
        !r.starting &&
        !r.turn &&
        !r.compacting &&
        !r.hasNativeTasks &&
        !this.hasActiveSubagents(r) &&
        r.requests.size === 0 &&
        !r.idleTimer
      ) {
        for (const sub of r.subagents.values()) this.subagentByChildId.delete(sub.childAgentId);
        r.subagents.clear();
        this.runs.delete(agentId);
      }
    }
  }

  private agent(agentId: string): Agent {
    const a = this.repo.agent(agentId);
    if (!a) throw new RuntimeError("not_found", "Agent not found");
    return a;
  }

  private updateAgent(agentId: string, patch: Partial<Agent>, opts?: { touchUpdatedAt?: boolean }): Agent {
    const a = this.agent(agentId);
    const updated: Agent = {
      ...a,
      ...patch,
      updatedAt: opts?.touchUpdatedAt === false ? a.updatedAt : this.now(),
    };
    this.repo.saveAgent(updated);
    return updated;
  }

  /** Keeps an active turn's monotonic item order counter ahead of items inserted outside AgentRuntime. */
  reserveTurnOrder(agentId: string, turnId: string, order: number): void {
    const active = this.runs.get(agentId)?.turn;
    if (active && active.turn.id === turnId && order >= active.order) {
      active.order = order + 1;
    }
  }

  /** Conversation items including in-memory streaming progress not yet persisted. */
  items(agentId: string): Item[] {
    return this.repo.items(agentId).map((i) => this.live.get(i.id) ?? i);
  }

  /** Overlay live streaming items onto an arbitrary page of items. */
  overlayLive(items: Item[]): Item[] {
    return items.map((i) => this.live.get(i.id) ?? i);
  }

  getItem(agentId: string, itemId: string): Item | null {
    return this.item(agentId, itemId);
  }

  liveItems(agentId: string): Item[] {
    const out: Item[] = [];
    for (const item of this.live.values()) {
      if (item.agentId === agentId) out.push(item);
    }
    return out;
  }

  hasLive(agentId: string): boolean {
    for (const item of this.live.values()) if (item.agentId === agentId) return true;
    return false;
  }

  /** True when the Agent has an active running/starting turn or unflushed live items/deltas. */
  hasLiveConversationState(agentId: string): boolean {
    const r = this.runs.get(agentId);
    if (r?.turn || r?.starting) return true;
    if (this.subagentByChildId.get(agentId)?.turn) return true;
    for (const item of this.live.values()) if (item.agentId === agentId) return true;
    for (const delta of this.pendingDeltas.values()) if (delta.agentId === agentId) return true;
    return false;
  }

  async readToolOutput(agentId: string, itemId: string, offset = 0, limit = 65_536): Promise<ToolOutputChunk> {
    const item = this.item(agentId, itemId);
    if (!item || item.kind !== "tool_call") throw new RuntimeError("not_found", "Tool call record not found");
    const activeSpill = this.toolSpills.get(itemId);
    if (activeSpill) {
      await activeSpill.spill.flush();
    }
    // Finished, untruncated items already contain the complete output in the projection.
    // A running item may be opening its spill while the preview is still being published.
    if (this.toolOutputs && (item.completedAt == null || item.outputTruncated || activeSpill)) {
      return this.toolOutputs.readPageAsync(agentId, itemId, offset, limit, item.output);
    }
    const buf = Buffer.from(item.output, "utf8");
    const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
    const safeLimit = Math.min(131_072, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 65_536)));
    const slice = safeOffset >= buf.length ? Buffer.alloc(0) : buf.subarray(safeOffset, safeOffset + safeLimit);
    return {
      itemId,
      offset: safeOffset,
      totalBytes: buf.length,
      text: slice.toString("utf8"),
      hasMore: safeOffset + slice.length < buf.length,
    };
  }

  isActive(agentId: string): boolean {
    const r = this.runs.get(agentId);
    return Boolean(r?.turn || r?.compacting || r?.changingGoal || this.subagentByChildId.get(agentId)?.turn);
  }

  /** Bind the optional live update before commit so a replacement turn can never receive it. */
  prepareTurnEffort(
    agentId: string,
    model: string | null,
    effort: string | null,
  ): (() => Promise<EffortEffect>) | null {
    const run = this.runs.get(agentId);
    const session = run?.session;
    const turn = run?.turn;
    const nativeId = turn?.turn.nativeTurnId;
    // Dispatch rechecks settings after opening the session. A preference saved during startup
    // can reach the first prompt, but the native side has not confirmed it yet.
    if (turn && !turn.dispatched) return async () => "unknown";
    if (!effort || !turn || !session || run?.modelSelection.model !== model) return null;
    const current = () =>
      !this.closing &&
      !this.draining &&
      run.session === session &&
      run.turn === turn &&
      !turn.stopping &&
      !turn.stopTimer &&
      run.modelSelection.model === model;
    if (session.updateTurnEffort) {
      if (!nativeId) return null;
      const update = session.updateTurnEffort.bind(session);
      return async () => {
        if (!current() || turn.turn.nativeTurnId !== nativeId) return "deferred_to_next_turn";
        return update(nativeId, effort).catch(() => "unknown" as const);
      };
    }
    if (!session.updateSessionEffort) return null;
    const update = session.updateSessionEffort.bind(session);
    return () => {
      const previous = run.effortUpdate;
      const publish = async (): Promise<EffortEffect> => {
        if (previous) await previous;
        if (!current() || run.effortUnconfirmed) return "deferred_to_next_turn";
        const saved = this.repo.agent(agentId);
        if (saved?.model !== model || saved.effort !== effort) return "deferred_to_next_turn";
        try {
          if (!(await update(effort, run.modelSelection))) return "deferred_to_next_turn";
          if (run.session !== session || run.modelSelection.model !== model) return "unknown";
          // An acknowledgement after the turn ends still changes this process's defaults.
          run.modelSelection = { ...run.modelSelection, effort };
          return current() ? "applied" : "unknown";
        } catch {
          // A lost acknowledgement can leave the process with a different default, even if
          // the user switches back to the original effort before the next prompt.
          if (run.session === session) run.effortUnconfirmed = true;
          return "unknown";
        }
      };
      const pending = publish().finally(() => {
        if (run.effortUpdate === pending) delete run.effortUpdate;
      });
      run.effortUpdate = pending;
      return pending;
    };
  }

  /** Cheap scheduling hint for background discovery. Never reads the repository. */
  hasInteractiveWork(): boolean {
    for (const run of this.runs.values()) {
      if (run.turn || run.starting || run.compacting || this.hasActiveSubagents(run)) return true;
    }
    return false;
  }

  private canJoinGuide(active: ActiveTurn, runId?: string) {
    return (
      !!runId &&
      active.protectedInput?.guideRunId === runId &&
      !active.dispatched &&
      !active.nativeDelivered &&
      !active.undeliveredFromAdapter &&
      active.liveSendStarted === undefined &&
      !active.guideCorrection
    );
  }

  /** An undispatched Guide turn can still accept a correction in its first
   * prompt. Otherwise wait outside the transaction for native steering. */
  async prepareLiveSteer(agentId: string, signal: AbortSignal, guideRunId?: string): Promise<() => void> {
    const run = this.runs.get(agentId);
    const active = run?.turn;
    if (!run || !active) throw new RuntimeError("not_running", "Agent is not currently running");
    const verify = () => {
      if (
        this.closing ||
        this.draining ||
        run.turn !== active ||
        active.stopping ||
        active.stopTimer ||
        signal.aborted
      ) {
        throw new RuntimeError("live_input_cancelled", "Live sharing or the original turn ended.");
      }
    };
    verify();
    if (active.protectedInput && !active.nativeDelivered && !this.canJoinGuide(active, guideRunId)) {
      active.liveAdmission ??= new AbortController();
      const done = AbortSignal.any([signal, active.liveAdmission.signal, AbortSignal.timeout(10_000)]);
      if (!done.aborted)
        await new Promise<void>((resolve) => done.addEventListener("abort", () => resolve(), { once: true }));
      verify();
      if (!active.nativeDelivered) throw new RuntimeError("not_running", "The original Live turn is not ready.");
    }
    return verify;
  }

  activeTurnId(agentId: string) {
    return this.runs.get(agentId)?.turn?.turn.id;
  }

  hasActiveTurn(agentId: string): boolean {
    return Boolean(this.runs.get(agentId)?.turn);
  }

  private isCompactSupported(agent: Agent): boolean {
    const adapter = this.executors.adapter(agent.executor);
    return Boolean(adapter && this.executorCapabilities(agent.executor, adapter)?.compact);
  }

  isStarting(agentId: string): boolean {
    return !!this.runs.get(agentId)?.starting;
  }

  isPrewarming(agentId: string): boolean {
    const r = this.runs.get(agentId);
    return Boolean(r?.prewarming && !r.turn && !r.compacting);
  }

  /** True when an Agent has an active or non-prewarm starting turn (blocks mutating config/switch commands). */
  isBusyForConfig(agentId: string): boolean {
    return this.isActive(agentId) || (this.isStarting(agentId) && !this.isPrewarming(agentId));
  }

  /**
   * Attempts a zero-spawn fast-path protocol fork on an already-warm (or currently prewarming) idle
   * native session. Returns `null` when no warm session is available or warm fork is unsupported.
   */
  async tryWarmFork(
    agentId: string,
    ref: NativeRef,
    opts: { cwd: string; fromNativeTurnId?: string; fromNativeEntryId?: string; fromTurnIndex?: number },
  ): Promise<NativeRef | null> {
    if (this.closing || this.draining) return null;
    const r = this.runs.get(agentId);
    if (!r || r.turn || r.compacting || this.hasActiveSubagents(r) || r.requests.size > 0) return null;
    if (!r.session && r.starting && r.prewarming) {
      await r.starting.catch(() => null);
      if (
        this.closing ||
        this.draining ||
        r.turn ||
        r.compacting ||
        this.hasActiveSubagents(r) ||
        r.requests.size > 0
      ) {
        return null;
      }
    }
    const session = r.session;
    if (!session || !session.forkSession || r.sessionExecutor !== ref.executor) return null;
    if (session.nativeRef()?.nativeId !== ref.nativeId) return null;
    try {
      const forkedRef = await session.forkSession(ref, opts);
      this.touchIdle(agentId);
      return forkedRef;
    } catch (error) {
      // Only a capability miss is safe to retry. A lost reply may already have created a child.
      if (error instanceof AgentFailure && error.code === "unsupported") return null;
      throw error;
    }
  }

  /** Follow a detached writer from launch through confirmed release, including during Host shutdown. */
  async releaseDetachedFork(opening: Promise<AgentSession>): Promise<NativeRef | null> {
    const fork = opening.then(async (session) => {
      try {
        return session.nativeRef();
      } finally {
        await this.closeForkWriter(session);
      }
    });
    this.detachedForks.add(fork);
    try {
      return await fork;
    } finally {
      this.detachedForks.delete(fork);
    }
  }

  private async closeForkWriter(session: AgentSession): Promise<void> {
    // Allow the adapter's graceful close and process kill escalation to finish. If neither
    // confirms exit, fail the command without exposing the ID to SQLite, SSE or a first send.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Fork session close timed out")), 10_000);
          timer.unref?.();
        }),
      ]);
    } catch (cause) {
      const error = new AgentFailure(
        "start_failed",
        "Could not confirm native fork session shutdown. Check the executor and retry or use context carry.",
        true,
      );
      error.cause = cause;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  isStopping(agentId: string): boolean {
    const turn = this.runs.get(agentId)?.turn;
    return Boolean(turn && (turn.stopping || turn.stopTimer !== null));
  }

  /** Count active running turns currently using a given executor (for graceful `whenIdle` updates). */
  activeRunCountForExecutor(executor: ExecutorId): number {
    let count = 0;
    for (const [agentId, r] of this.runs) {
      if (!r.turn && !r.starting && !this.hasActiveSubagents(r)) continue;
      if (this.repo.agent(agentId)?.executor === executor) count++;
    }
    return count;
  }

  /** Returns the highest-priority open native request waiting on user input, if any. */
  openRequestKind(agentId: string): "approval" | "question" | null {
    const r = this.runs.get(agentId);
    if (r?.requests.size) {
      const kinds = [...r.requests.values()].filter((p) => p.blocking !== false).map((p) => p.kind);
      if (kinds.includes("approval")) return "approval";
      if (kinds.includes("question")) return "question";
    }
    const open = this.repo.openRequests(agentId);
    if (open.some((i) => i.kind === "permission_request")) return "approval";
    if (open.some((i) => i.kind === "question" && isBlockingQuestion(i))) return "question";
    return null;
  }

  /** Closes an idle native session immediately (e.g. after archiving an Agent or Workspace). */
  closeIdle(agentId: string): void {
    const r = this.runs.get(agentId);
    if (!r || r.turn || r.compacting || this.hasActiveSubagents(r)) return;
    if (r.starting) {
      if (r.prewarming) {
        void r.starting
          .catch(() => null)
          .finally(() => {
            if (!r.turn && !r.compacting && !r.starting && !this.hasActiveSubagents(r)) {
              this.closeIdle(agentId);
            }
          });
      }
      return;
    }
    if (r.idleTimer) clearTimeout(r.idleTimer);
    r.idleTimer = null;
    const session = r.session;
    r.session = null;
    r.sessionExecutor = null;
    r.sessionAuthFingerprint = null;
    r.sessionAdoptionFingerprint = null;
    r.sessionPermissionMode = null;
    r.permissionModeDirty = false;
    r.autoApproveTurnId = null;
    this.maybePruneRun(agentId);
    if (session) void this.closeSessionRef(agentId, session);
  }

  /** Closes all idle native sessions belonging to an executor (e.g. after CLI upgrade, login, or account switch). */
  invalidateIdleSessionsForExecutor(executor: ExecutorId): void {
    this.executorAuthEpochs.set(executor, (this.executorAuthEpochs.get(executor) ?? 0) + 1);
    for (const [agentId, r] of [...this.runs.entries()]) {
      if (r.turn || r.starting || !r.session || this.hasActiveSubagents(r)) continue;
      if (this.repo.agent(agentId)?.executor !== executor) continue;
      this.closeIdle(agentId);
    }
  }

  /** Closes all idle native sessions across every executor (e.g. after Vault, profile, or global binding edits). */
  invalidateAllIdleSessions(): void {
    this.globalAuthEpoch++;
    for (const [agentId, r] of [...this.runs.entries()]) {
      if (r.turn || r.starting || !r.session || this.hasActiveSubagents(r)) continue;
      this.closeIdle(agentId);
    }
  }

  private authEpochFor(executor: ExecutorId): number {
    return this.globalAuthEpoch + (this.executorAuthEpochs.get(executor) ?? 0);
  }

  private computeAuthFingerprint(agent: Agent, adoption?: LibraryAdoption | null, authEpochOverride?: number): string {
    const resolvedAdoption = adoption !== undefined ? adoption : this.repo.libraryAdoption(agent.id);
    const launchAuth = this.agentHooks?.launchAuthForAgent?.(agent, resolvedAdoption) ?? {
      env: {},
      extraArgs: [],
      binaryOverride: null,
    };
    const baseEnv = typeof this.executors.runtimeEnv === "function" ? this.executors.runtimeEnv() : process.env;
    return computeAuthSessionFingerprint({
      executor: agent.executor,
      authBindingOverride: agent.authBindingOverride,
      launchAuth,
      baseEnv,
      authEpoch: authEpochOverride ?? this.authEpochFor(agent.executor),
    });
  }

  private computeAdoptionFingerprint(agent: Agent, adoption?: LibraryAdoption | null): string {
    const resolved = adoption !== undefined ? adoption : this.repo.libraryAdoption(agent.id);
    const suiteKey = resolved?.suite ? `${resolved.suite.name}@${resolved.suite.digest}` : (agent.suite ?? "");
    const profileKey = resolved?.profile
      ? `${resolved.profile.name}@${resolved.profile.digest}`
      : (agent.profile ?? "");
    const scenario = resolved?.guidanceScenario ?? "default";
    const adoptedAt = resolved?.adoptedAt ?? 0;
    return `${suiteKey}|${profileKey}|${scenario}|${adoptedAt}`;
  }

  private touchAuthRecoveryMeta(agentId: string): {
    lastSuccessAuthFp: string | null;
    lastAuthFailureAt: number | null;
  } {
    let meta = this.authRecoveryMeta.get(agentId);
    if (!meta) {
      if (this.authRecoveryMeta.size >= 512) {
        const oldest = this.authRecoveryMeta.keys().next().value;
        if (oldest !== undefined) this.authRecoveryMeta.delete(oldest);
      }
      meta = { lastSuccessAuthFp: null, lastAuthFailureAt: null };
      this.authRecoveryMeta.set(agentId, meta);
    }
    return meta;
  }

  private noteAuthFailure(agentId: string): void {
    const meta = this.touchAuthRecoveryMeta(agentId);
    meta.lastAuthFailureAt = this.now();
  }

  private noteAuthSuccess(agentId: string, authFp: string | null): void {
    const meta = this.touchAuthRecoveryMeta(agentId);
    meta.lastAuthFailureAt = null;
    if (authFp) meta.lastSuccessAuthFp = authFp;
  }

  private hadPriorAccountFailure(agentId: string, excludeTurnId?: string, excludeTurnIndex?: number): boolean {
    const meta = this.authRecoveryMeta.get(agentId);
    if (meta && meta.lastAuthFailureAt !== null) return true;
    let lastPrior: Turn | null = null;
    if (this.repo.recentTurnsBefore && excludeTurnIndex !== undefined) {
      if (excludeTurnIndex <= 1) return false;
      const recent = this.repo.recentTurnsBefore(agentId, excludeTurnIndex, 2);
      lastPrior = recent.find((t) => t.id !== excludeTurnId) ?? null;
    } else {
      const turns = this.repo.turns(agentId);
      for (const turn of turns) {
        if (turn.index <= 0 || turn.id === excludeTurnId) continue;
        if (!lastPrior || turn.index > lastPrior.index) lastPrior = turn;
      }
    }
    if (!lastPrior || lastPrior.status !== "failed") return false;
    const priorItems = this.repo.itemsForTurns(agentId, [lastPrior.id], false);
    return priorItems.some((item) => item.kind === "error" && isAccountRecoveryErrorCode(item.code));
  }

  private recycleSession(agentId: string, r: Run): void {
    if (r.idleTimer) {
      clearTimeout(r.idleTimer);
      r.idleTimer = null;
    }
    const session = r.session;
    r.session = null;
    r.sessionExecutor = null;
    r.sessionAuthFingerprint = null;
    r.sessionAdoptionFingerprint = null;
    r.sessionPermissionMode = null;
    void this.closeSessionRef(agentId, session);
  }

  private buildSpeculativeCarriedContext(
    agentId: string,
    latest: Agent,
    activeTurn: ActiveTurn,
    fromTurnIndex?: number | null,
  ): CarriedContextBundle | null {
    const priorRealTurns = this.repo
      .turns(agentId)
      .filter((t) => t.index > 0 && t.id !== activeTurn.turn.id)
      .sort((a, b) => a.index - b.index);
    const lastPriorTurn = priorRealTurns.at(-1) ?? null;
    if (!lastPriorTurn) return null;
    const ws = this.repo.workspace(latest.workspaceId);
    return buildCarriedContextBundle({
      agent: latest,
      workspace: ws,
      turns: priorRealTurns,
      items: this.items(agentId),
      ...(fromTurnIndex != null && fromTurnIndex > 1 ? { fromTurnIndex } : {}),
      upToTurnId: lastPriorTurn.id,
      preset: "standard",
      now: this.now(),
    });
  }

  /**
   * Commits a speculative fresh native session once it produces real output or completes,
   * updating `agent.nativeRef`, marking the superseded account-bound session unresumable,
   * and persisting the carried context record + user-visible transition note.
   */
  private commitSpeculativeFreshSession(agentId: string, active: ActiveTurn, inTransaction = false): void {
    if (!active.freshSessionRetried || active.speculativeCommitted) return;
    active.speculativeCommitted = true;
    const bundle = active.deferredCarriedBundle ?? null;
    const prevRef = active.deferredPreviousNativeRef ?? null;
    const newRef = active.pendingFreshNativeRef ?? null;
    active.deferredCarriedBundle = null;
    active.deferredPreviousNativeRef = null;
    active.pendingFreshNativeRef = null;

    const apply = () => {
      const nowTs = this.now();
      const cur = this.repo.agent(agentId);
      if (cur) {
        let nativeSessions = prevRef
          ? markNativeSessionUnresumable(cur.nativeSessions, prevRef, nowTs)
          : cur.nativeSessions;
        if (newRef) {
          nativeSessions = upsertAgentNativeSession(nativeSessions, {
            executor: newRef.executor,
            nativeId: newRef.nativeId,
            lastSyncedTurnIndex: active.turn.index,
            lastSyncedTurnId: active.turn.id,
            resumable: true,
            updatedAt: nowTs,
          });
        }
        this.updateAgent(
          agentId,
          {
            ...(newRef ? { nativeRef: newRef } : {}),
            ...(nativeSessions ? { nativeSessions } : {}),
          },
          { touchUpdatedAt: false },
        );
      }
      if (bundle && bundle.markdown.trim().length > 0) {
        this.addItem(
          agentId,
          {
            kind: "carried_context",
            bundle,
            reason: "session_expired",
            deliveryStatus: "injected",
            injectedTurnId: active.turn.id,
          },
          active,
        );
      }
      this.addItem(
        agentId,
        {
          kind: "note",
          text: "Account or gateway changed; seamlessly continued in a fresh native session with carried conversation context",
        },
        active,
      );
    };

    if (inTransaction) apply();
    else this.repo.write(apply);
  }

  /**
   * When a resumed native session fails with zero side effects after an account/gateway change
   * or prior rate-limit/auth failure, retries the active turn ONCE in a speculative fresh native
   * session carrying conversation context. Original `nativeRef` stays untouched unless the fresh
   * session actually succeeds.
   */
  private formatPoolExhaustedMessage(
    poolName: string,
    earliestRecoveryAt: number | null,
    earliestMemberLabel: string | null,
  ): string {
    if (earliestRecoveryAt !== null) {
      const timeStr = new Date(earliestRecoveryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const who = earliestMemberLabel ? ` (${earliestMemberLabel})` : "";
      return `All accounts in pool "${poolName}" are cooling down or unavailable. Earliest recovery around ${timeStr}${who}.`;
    }
    return `All accounts in pool "${poolName}" are currently unavailable or cooling down.`;
  }

  previewPoolMember(agent: Agent, poolId: string, memberId?: string) {
    const pools = this.agentHooks?.accountPools;
    const pool = pools?.get(poolId);
    if (!pools || !pool || pool.executor !== agent.executor) return null;
    const excluded = memberId ? pool.members.filter((m) => m.id !== memberId).map((m) => m.id) : [];
    return pools.selectMember(poolId, {
      currentLease: agent.poolLease,
      excludeMemberIds: excluded,
      activeLeaseCounts: this.activePoolLeaseCounts(poolId, agent.id),
      now: this.now(),
    });
  }

  private activePoolLeaseCounts(poolId: string, excludeAgentId: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [id, run] of this.runs) {
      if (id === excludeAgentId || !run.turn) continue;
      if (run.turn.poolId === poolId && run.turn.poolMemberId) {
        counts.set(run.turn.poolMemberId, (counts.get(run.turn.poolMemberId) ?? 0) + 1);
      }
    }
    return counts;
  }

  /**
   * Resolves & pins the conversation's sticky `Agent.poolLease` before opening/reusing a native session.
   * Protects Prompt Cache on healthy leases and switches seamlessly when the prior lease is cooling down or missing.
   */
  private resolvePoolLeaseBeforeTurn(agentId: string, active: ActiveTurn): void {
    const pools = this.agentHooks?.accountPools;
    const poolId = this.agentHooks?.effectivePoolIdForAgent?.(this.agent(agentId));
    if (!poolId) {
      active.poolId = null;
      active.poolMemberId = null;
      active.poolMemberLabel = null;
      return;
    }

    if (!pools) throw new AgentFailure("auth_required", "Account pool support is unavailable", false);
    const currentAgent = this.agent(agentId);
    const activeCounts = this.activePoolLeaseCounts(poolId, agentId);
    const selection = pools.selectMember(poolId, {
      currentLease: currentAgent.poolLease,
      excludeMemberIds: active.poolTriedMemberIds,
      activeLeaseCounts: activeCounts,
      now: this.now(),
    });
    if (!selection || selection.pool.executor !== currentAgent.executor)
      throw new AgentFailure("auth_required", "The bound account pool is unavailable", false);
    if (selection.kind === "exhausted") {
      const msg = this.formatPoolExhaustedMessage(
        selection.pool.name,
        selection.earliestRecoveryAt,
        selection.earliestMemberLabel,
      );
      const retrySec =
        selection.earliestRecoveryAt !== null && selection.earliestRecoveryAt > this.now()
          ? Math.max(1, Math.ceil((selection.earliestRecoveryAt - this.now()) / 1000))
          : null;
      throw new AgentFailure("rate_limited", msg, false, {
        ...(retrySec !== null ? { retryAfterSec: retrySec } : {}),
      });
    }

    const nowTs = this.now();
    const changed =
      currentAgent.poolLease?.poolId !== poolId ||
      currentAgent.poolLease?.memberId !== selection.member.id ||
      currentAgent.poolLease?.targetKey !== selection.targetKey;

    if (changed) {
      const priorRealTurns = this.repo
        .turns(agentId)
        .filter((t) => t.index > 0 && t.id !== active.turn.id)
        .sort((x, y) => x.index - y.index);
      const lastPriorTurn = priorRealTurns.at(-1) ?? null;

      this.repo.write(() => {
        const cur = this.repo.agent(agentId);
        if (!cur) return;
        let nativeSessions = cur.nativeSessions ? cur.nativeSessions.slice() : [];
        if (cur.nativeRef) {
          nativeSessions = upsertAgentNativeSession(nativeSessions, {
            executor: cur.nativeRef.executor,
            nativeId: cur.nativeRef.nativeId,
            authTargetKey: cur.poolLease?.targetKey ?? null,
            lastSyncedTurnIndex: lastPriorTurn?.index ?? 0,
            lastSyncedTurnId: lastPriorTurn?.id ?? null,
            lastContextUsage: cur.lastContextUsage ?? null,
            resumable: true,
            updatedAt: nowTs,
          });
        }
        const canResume = Boolean(this.executors.info(cur.executor)?.capabilities.resume);
        const savedTarget = canResume
          ? findResumableNativeSessionByTarget(nativeSessions, cur.executor, selection.targetKey)
          : null;
        const nextNativeRef: NativeRef | null = savedTarget
          ? { executor: cur.executor, nativeId: savedTarget.nativeId }
          : null;

        if (lastPriorTurn && !active.deferredCarriedBundle) {
          if (!nextNativeRef) {
            active.deferredCarriedBundle = this.buildSpeculativeCarriedContext(agentId, cur, active);
          } else if (savedTarget && lastPriorTurn.index > savedTarget.lastSyncedTurnIndex) {
            active.deferredCarriedBundle = this.buildSpeculativeCarriedContext(
              agentId,
              cur,
              active,
              savedTarget.lastSyncedTurnIndex + 1,
            );
          }
        }

        this.updateAgent(
          agentId,
          {
            poolLease: {
              poolId,
              memberId: selection.member.id,
              targetKey: selection.targetKey,
              label: selection.label,
              pinnedAt: nowTs,
              switchCount: cur.poolLease ? (cur.poolLease.switchCount ?? 0) + 1 : 0,
            },
            nativeRef: nextNativeRef,
            nativeSessions,
          },
          { touchUpdatedAt: false },
        );
      });
    }

    active.poolId = poolId;
    active.poolMemberId = selection.member.id;
    active.poolMemberLabel = selection.label;
  }

  /**
   * Handles automatic account-pool failover on rate_limited / billing_required / auth_required.
   * - Never triggers on `overloaded` (provider-wide 503/529), explicit stops, or pending human approvals/questions.
   * - Zero-side-effect failure: switches lease and transparently retries the same turn.
   * - Mid-turn failure (after tools/output): settles partial turn, switches lease, stages carried_context including
   *   completed tool results & modified files, and automatically dispatches a continuation turn.
   */
  private tryPoolAccountFailover(
    agentId: string,
    r: Run,
    active: ActiveTurn | null,
    code: string,
    message: string,
    retryAfterSec: number | null,
  ): { handled: boolean; exhaustedMessage?: string; exhaustedRetryAfterSec?: number | null } {
    if (!active || active.initialGoal || active.stopping || active.stopTimer) return { handled: false };
    if (this.closing || this.draining || r.turn !== active) return { handled: false };
    if (r.requests.size > 0) return { handled: false };

    const pools = this.agentHooks?.accountPools;
    const poolId = active.poolId ?? null;
    const failedMemberId = active.poolMemberId ?? null;
    if (!pools || !poolId || !failedMemberId) return { handled: false };

    const pool = pools.get(poolId);
    if (!pool) return { handled: false };

    // Strict error boundary: never failover on provider-wide `overloaded` (503/529).
    const isRateOrBilling = code === "rate_limited" || code === "billing_required";
    const isAuth = code === "auth_required";
    if (!((isRateOrBilling && pool.autoSwitchOnRateLimit) || (isAuth && pool.autoSwitchOnAuthFailure))) {
      return { handled: false };
    }

    const nowTs = this.now();
    pools.recordFailure(pool.id, failedMemberId, {
      code,
      retryAfterSec,
      message,
      now: nowTs,
    });

    const attempts = active.poolSwitchAttempts ?? 0;
    const tried = [...new Set([...(active.poolTriedMemberIds ?? []), failedMemberId])];
    if (attempts >= pool.maxSwitchesPerTurn) {
      return { handled: false };
    }

    const selection = pools.selectMember(pool.id, {
      excludeMemberIds: tried,
      activeLeaseCounts: this.activePoolLeaseCounts(pool.id, agentId),
      now: nowTs,
    });
    if (!selection) return { handled: false };
    if (selection.kind === "exhausted") {
      const exhaustedMessage = this.formatPoolExhaustedMessage(
        selection.pool.name,
        selection.earliestRecoveryAt,
        selection.earliestMemberLabel,
      );
      const exhaustedRetryAfterSec =
        selection.earliestRecoveryAt !== null && selection.earliestRecoveryAt > nowTs
          ? Math.max(1, Math.ceil((selection.earliestRecoveryAt - nowTs) / 1000))
          : retryAfterSec;
      return { handled: false, exhaustedMessage, exhaustedRetryAfterSec };
    }

    const prevLabel = active.poolMemberLabel ?? failedMemberId;
    const nextLabel = selection.label;
    const nextAttempts = attempts + 1;
    const reasonLabel = isAuth ? "authentication error" : "rate limit";
    const zeroSideEffects =
      active.keys.size === 0 && active.tools.size === 0 && active.subagents.size === 0 && Boolean(active.input);

    if (zeroSideEffects && active.input) {
      // Case A: zero side effects -> switch lease & transparently retry same turn.
      const latest = this.agent(agentId);
      const priorRealTurns = this.repo
        .turns(agentId)
        .filter((t) => t.index > 0 && t.id !== active.turn.id)
        .sort((x, y) => x.index - y.index);
      const lastPriorTurn = priorRealTurns.at(-1) ?? null;

      let targetResumableRef: NativeRef | null = null;
      let targetSavedSyncedIndex: number | null = null;
      this.repo.write(() => {
        const cur = this.repo.agent(agentId);
        if (!cur) return;
        let nativeSessions = cur.nativeSessions ? cur.nativeSessions.slice() : [];
        if (cur.nativeRef) {
          nativeSessions = upsertAgentNativeSession(nativeSessions, {
            executor: cur.nativeRef.executor,
            nativeId: cur.nativeRef.nativeId,
            authTargetKey: cur.poolLease?.targetKey ?? null,
            lastSyncedTurnIndex: lastPriorTurn?.index ?? 0,
            lastSyncedTurnId: lastPriorTurn?.id ?? null,
            lastContextUsage: cur.lastContextUsage ?? null,
            resumable: true,
            updatedAt: nowTs,
          });
        }
        const canResume = Boolean(this.executors.info(cur.executor)?.capabilities.resume);
        const savedTarget = canResume
          ? findResumableNativeSessionByTarget(nativeSessions, cur.executor, selection.targetKey)
          : null;
        targetResumableRef = savedTarget ? { executor: cur.executor, nativeId: savedTarget.nativeId } : null;
        targetSavedSyncedIndex = savedTarget?.lastSyncedTurnIndex ?? null;

        this.updateAgent(
          agentId,
          {
            poolLease: {
              poolId: pool.id,
              memberId: selection.member.id,
              targetKey: selection.targetKey,
              label: nextLabel,
              pinnedAt: nowTs,
              switchCount: (cur.poolLease?.switchCount ?? 0) + 1,
            },
            nativeRef: targetResumableRef,
            nativeSessions,
          },
          { touchUpdatedAt: false },
        );
        this.addItem(
          agentId,
          {
            kind: "note",
            text: `Account "${prevLabel}" hit ${reasonLabel}; switched to "${nextLabel}" and retried.`,
          },
          active,
        );
      });

      if (lastPriorTurn) {
        if (!targetResumableRef) {
          active.deferredCarriedBundle = this.buildSpeculativeCarriedContext(agentId, latest, active);
        } else if (targetSavedSyncedIndex !== null && lastPriorTurn.index > targetSavedSyncedIndex) {
          active.deferredCarriedBundle = this.buildSpeculativeCarriedContext(
            agentId,
            latest,
            active,
            targetSavedSyncedIndex + 1,
          );
        }
      }
      active.poolId = pool.id;
      active.poolMemberId = selection.member.id;
      active.poolMemberLabel = nextLabel;
      active.poolSwitchAttempts = nextAttempts;
      active.poolTriedMemberIds = tried;
      active.dispatched = false;
      active.hasErrorItem = false;
      this.recycleSession(agentId, r);
      const retryInput = active.input;
      queueMicrotask(() => void this.deliver(agentId, active, retryInput, { forceFreshSession: !targetResumableRef }));
      return { handled: true };
    }

    // Case B: mid-turn failure (tools/output already emitted) -> settle partial turn cleanly,
    // stage carried_context including partial tool results & modified files, and auto-continue on next member.
    this.flushLiveState();
    this.recycleSession(agentId, r);

    const partialTurnId = active.turn.id;

    this.repo.write(() => {
      this.addItem(
        agentId,
        {
          kind: "note",
          text: `Account "${prevLabel}" hit ${reasonLabel} mid-turn; switched to "${nextLabel}" and continuing with carried context.`,
        },
        active,
      );
      this.endTurn(agentId, "failed", `${prevLabel} ${reasonLabel}; switching to ${nextLabel}`);

      const cur = this.repo.agent(agentId);
      if (!cur) return;
      const allTurnsAfter = this.repo
        .turns(agentId)
        .filter((t) => t.index > 0)
        .sort((x, y) => x.index - y.index);
      let nativeSessions = cur.nativeSessions ? cur.nativeSessions.slice() : [];
      if (cur.nativeRef) {
        nativeSessions = upsertAgentNativeSession(nativeSessions, {
          executor: cur.nativeRef.executor,
          nativeId: cur.nativeRef.nativeId,
          authTargetKey: cur.poolLease?.targetKey ?? null,
          lastSyncedTurnIndex: active.turn.index,
          lastSyncedTurnId: partialTurnId,
          lastContextUsage: cur.lastContextUsage ?? null,
          resumable: true,
          updatedAt: nowTs,
        });
      }
      const canResume = Boolean(this.executors.info(cur.executor)?.capabilities.resume);
      const savedTarget = canResume
        ? findResumableNativeSessionByTarget(nativeSessions, cur.executor, selection.targetKey)
        : null;
      const nextNativeRef: NativeRef | null = savedTarget
        ? { executor: cur.executor, nativeId: savedTarget.nativeId }
        : null;

      const ws = this.repo.workspace(cur.workspaceId);
      const bundle = buildCarriedContextBundle({
        agent: cur,
        workspace: ws,
        turns: allTurnsAfter,
        items: this.items(agentId),
        upToTurnId: partialTurnId,
        ...(savedTarget && nextNativeRef && savedTarget.lastSyncedTurnIndex < active.turn.index
          ? { fromTurnIndex: savedTarget.lastSyncedTurnIndex + 1 }
          : {}),
        preset: "standard",
        now: nowTs,
      });

      if (bundle.markdown.trim().length > 0) {
        const nextOrder = (this.repo.maxItemOrder ? this.repo.maxItemOrder(agentId, partialTurnId) : active.order) + 1;
        this.repo.saveItem({
          id: newId("i"),
          agentId,
          turnId: partialTurnId,
          order: nextOrder,
          createdAt: nowTs,
          kind: "carried_context",
          bundle,
          reason: "session_expired",
          deliveryStatus: "pending",
          injectedTurnId: null,
        });
      }

      this.updateAgent(
        agentId,
        {
          poolLease: {
            poolId: pool.id,
            memberId: selection.member.id,
            targetKey: selection.targetKey,
            label: nextLabel,
            pinnedAt: nowTs,
            switchCount: (cur.poolLease?.switchCount ?? 0) + 1,
          },
          nativeRef: nextNativeRef,
          nativeSessions,
          attention: null,
        },
        { touchUpdatedAt: false },
      );
    });

    queueMicrotask(() => {
      if (this.closing || this.draining) return;
      const latestAfter = this.repo.agent(agentId);
      if (!latestAfter || latestAfter.archived || this.isActive(agentId)) return;
      this.admitTurn(
        agentId,
        {
          text: "Continue the interrupted task from where the previous account hit a rate limit. Build directly on already completed tool results and file edits without repeating them.",
          mentions: [],
        },
        {
          origin: "auto_resume",
          poolSwitchAttempts: nextAttempts,
          poolTriedMemberIds: tried,
        },
      );
    });
    return { handled: true };
  }

  /** Passively updates an isolated profile's cached rate-limit summary from runtime notices (e.g. Claude rate_limit_event). */
  private recordPassiveRateLimitOnProfile(agentId: string, retryDelayMs: number | null): void {
    if (!this.repo.agentProfile || !this.repo.saveAgentProfile) return;
    const ag = this.repo.agent(agentId);
    if (!ag) return;
    let profileId: string | null = null;
    if (ag.poolLease?.targetKey.startsWith("profile:")) {
      profileId = ag.poolLease.targetKey.slice("profile:".length);
    } else if (ag.authBindingOverride?.kind === "isolated_profile") {
      profileId = ag.authBindingOverride.profileId;
    } else if (this.repo.executorBindings) {
      const bindings = this.repo.executorBindings(ag.executor);
      const def = bindings.find((b) => b.scope.kind === "executor_default");
      if (def?.target.kind === "isolated_profile") profileId = def.target.profileId;
    }
    if (!profileId) return;
    const profile = this.repo.agentProfile(profileId);
    if (!profile) return;
    const nowTs = this.now();
    const resetsAt = retryDelayMs !== null && retryDelayMs > 0 ? nowTs + retryDelayMs : null;
    const prevAcct = profile.lastAccountSummary;
    const nextAcct = {
      id: prevAcct?.id ?? profile.id,
      provider: prevAcct?.provider ?? (ag.executor === "claude" ? "anthropic" : ag.executor),
      source: "isolated_profile" as const,
      authKind: prevAcct?.authKind ?? ("subscription_oauth" as const),
      status: "rate_limited" as const,
      email: prevAcct?.email ?? null,
      displayName: prevAcct?.displayName ?? profile.name,
      orgOrWorkspace: prevAcct?.orgOrWorkspace ?? null,
      plan: prevAcct?.plan ?? null,
      endpoint: prevAcct?.endpoint ?? null,
      expiresAt: prevAcct?.expiresAt ?? null,
      rateLimits: {
        ordinaryUsageAllowed: false,
        windows: [
          {
            id: "runtime-limit",
            label: "Subscription limit",
            usedPercent: 100,
            resetsAt,
          },
        ],
        spendControlReached: null,
        updatedAt: nowTs,
      },
      isActive: true,
    };
    this.repo.write(() => {
      const latest = this.repo.agentProfile?.(profileId);
      if (!latest) return;
      this.repo.saveAgentProfile?.({ ...latest, lastAccountSummary: nextAcct, updatedAt: nowTs });
    });
  }

  private tryFreshSessionFallback(
    agentId: string,
    r: Run,
    active: ActiveTurn | null,
    code: string,
    message: string,
  ): boolean {
    if (!active || active.initialGoal || active.freshSessionRetried || active.stopping || active.stopTimer)
      return false;
    if (this.closing || this.draining || r.turn !== active) return false;
    if (!active.resumedFromNativeRef || !active.authChangedBeforeTurn) return false;
    if (active.keys.size > 0 || active.tools.size > 0 || active.subagents.size > 0) return false;
    if (!active.input) return false;
    if (!isCrossAccountResumeFailure(code, message)) return false;

    const latest = this.repo.agent(agentId);
    if (!latest?.nativeRef) return false;

    active.freshSessionRetried = true;
    active.dispatched = false;
    active.hasErrorItem = false;
    active.deferredCarriedBundle = this.buildSpeculativeCarriedContext(agentId, latest, active);
    active.deferredPreviousNativeRef = latest.nativeRef;
    active.pendingFreshNativeRef = null;
    this.recycleSession(agentId, r);
    const retryInput = active.input;
    queueMicrotask(() => void this.deliver(agentId, active, retryInput, { forceFreshSession: true }));
    return true;
  }

  private consumeCleanShutdownMarker(): boolean {
    if (!this.shutdownMarkerPath) return false;
    try {
      if (!existsSync(this.shutdownMarkerPath)) return false;
      const raw = readFileSync(this.shutdownMarkerPath, "utf8");
      unlinkSync(this.shutdownMarkerPath);
      const parsed = JSON.parse(raw) as { cleanShutdownAt?: unknown };
      return typeof parsed.cleanShutdownAt === "number" && Number.isFinite(parsed.cleanShutdownAt);
    } catch {
      try {
        unlinkSync(this.shutdownMarkerPath);
      } catch {
        // ignore cleanup failure
      }
      return false;
    }
  }

  private writeCleanShutdownMarker(): void {
    if (!this.shutdownMarkerPath) return;
    try {
      writeFileSync(this.shutdownMarkerPath, JSON.stringify({ cleanShutdownAt: this.now() }), "utf8");
    } catch {
      // non-fatal; recovery defaults safely to host_crash classification
    }
  }

  /** Updates per-conversation auto-resume override on an Agent. */
  setAgentAutoResume(agentId: string, mode: AgentAutoResumeOverride): Agent {
    const existing = this.agent(agentId);
    return this.repo.write(() =>
      this.updateAgent(
        existing.id,
        { autoResume: mode, ...(mode === "disabled" ? { autoResumeState: null } : {}) },
        { touchUpdatedAt: false },
      ),
    );
  }

  /** Persists the current auto-resume chain state onto an Agent (projected via Snapshot & SSE). */
  setAutoResumeState(agentId: string, state: AutoResumeState | null): Agent | null {
    const existing = this.repo.agent(agentId);
    if (!existing) return null;
    return this.repo.write(() => this.updateAgent(agentId, { autoResumeState: state }, { touchUpdatedAt: false }));
  }

  /**
   * Prepares a carried-context fallback bundle and clears a stale `nativeRef` when an expired session
   * is explicitly allowed to recover via carried context.
   */
  prepareExpiredSessionCarry(agentId: string): boolean {
    const a = this.repo.agent(agentId);
    if (!a || a.archived || !a.nativeRef) return false;
    const ws = this.repo.workspace(a.workspaceId);
    if (!ws || ws.unavailable) return false;
    const allTurns = this.repo.turns(agentId);
    const allItems = this.items(agentId);
    const nowTs = this.now();
    const lastRealTurn =
      [...allTurns]
        .filter((t) => t.index > 0)
        .sort((x, y) => x.index - y.index)
        .at(-1) ?? null;
    const bundle = buildCarriedContextBundle({
      agent: a,
      workspace: ws,
      turns: allTurns,
      items: allItems,
      upToTurnId: lastRealTurn?.id ?? null,
      preset: "standard",
      targetContextWindow: a.lastContextUsage?.contextWindow ?? a.usage?.contextWindow ?? null,
      now: nowTs,
    });
    const markedSessions = markNativeSessionUnresumable(a.nativeSessions, a.nativeRef, nowTs);
    this.repo.write(() => {
      this.updateAgent(
        agentId,
        { nativeRef: null, ...(markedSessions ? { nativeSessions: markedSessions } : {}) },
        { touchUpdatedAt: false },
      );
      const existingTurn0 = allTurns.find((turn) => turn.index === 0);
      const turn0Id = existingTurn0?.id ?? newId("t");
      if (!existingTurn0) {
        this.repo.saveTurn({
          id: turn0Id,
          agentId,
          index: 0,
          status: "completed",
          startedAt: nowTs,
          endedAt: nowTs,
          message: null,
        });
      }
      for (const existing of this.repo.items(agentId)) {
        if (existing.kind === "carried_context" && existing.deliveryStatus === "pending") {
          this.repo.deleteItem(agentId, existing.id);
        }
      }
      const nextOrder = existingTurn0
        ? this.repo.itemsForTurns(agentId, [turn0Id], false).reduce((max, i) => Math.max(max, i.order), -1) + 1
        : 0;
      this.repo.saveItem({
        id: newId("i"),
        agentId,
        turnId: turn0Id,
        order: nextOrder,
        createdAt: nowTs,
        kind: "carried_context",
        bundle,
        reason: "session_expired",
        deliveryStatus: "pending",
        injectedTurnId: null,
      });
    });
    return true;
  }

  /** After a Host restart nothing is running: unsettled work becomes unknown, open requests expire. */
  recover() {
    const wasCleanShutdown = this.consumeCleanShutdownMarker();
    const interruptionKind: TurnInterruptionKind = wasCleanShutdown ? "host_restart" : "host_crash";
    this.repo.write(() => {
      for (const t of this.repo.runningTurns()) {
        const turnAgent = this.repo.agent(t.agentId);
        const subagentTurn = isNativeSubagent(turnAgent);
        const turnItems = this.repo.itemsForTurns(t.agentId, [t.id], false);
        const openToolNames = turnItems
          .filter((item): item is ItemOf<"tool_call"> => item.kind === "tool_call" && item.status === "running")
          .map((item) => item.title.trim())
          .filter(Boolean)
          .slice(0, 8);
        const waitingForHuman =
          turnAgent?.state === "waiting" ||
          turnItems.some(
            (item) =>
              (item.kind === "permission_request" || (item.kind === "question" && isBlockingQuestion(item))) &&
              item.status === "pending",
          );
        const status = subagentTurn ? "interrupted" : (this.scheduling?.recoveryStatus(t) ?? "unknown");
        const recovered: Turn = {
          ...t,
          status,
          endedAt: this.now(),
          message: subagentTurn
            ? "Host restarted while this native subagent was running"
            : status === "interrupted"
              ? "Host restarted before dispatch; task did not start"
              : "Host restarted while this turn was in progress; outcome unknown",
          interruptionKind,
          ...(openToolNames.length > 0 ? { interruptedWithOpenTool: true, interruptedToolNames: openToolNames } : {}),
          ...(waitingForHuman ? { interruptedWaitingForHuman: true } : {}),
        };
        this.repo.saveTurn(recovered);
        this.scheduling?.finish(recovered);
        if (status === "interrupted") this.updateAgent(t.agentId, { state: "interrupted", attention: null });
      }
      for (const i of this.repo.activeStreamingItems()) {
        if (i.kind === "follow_up" && i.status === "pending" && i.afterTurnId !== null) {
          this.saveFollowUp(i, { afterTurnId: null });
        } else if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending") {
          if (i.kind === "question" && i.mode === "message") {
            const agent = this.repo.agent(i.agentId);
            const latest = this.repo.latestTurn(i.agentId);
            if (
              !i.replyPending &&
              agent &&
              !agent.archived &&
              sameQuestionSession(agent, i) &&
              latest?.status === "completed"
            )
              continue;
          }
          this.repo.saveItem(
            i.kind === "question" && i.replyPending
              ? { ...i, status: "expired", replyPending: false }
              : { ...i, status: "expired" },
          );
        } else if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming) {
          this.repo.saveItem({ ...i, streaming: false });
        } else if (i.kind === "tool_call" && i.status === "running") {
          const settledNested = settleRunningNestedCalls(i.nestedCalls, "cancelled");
          this.repo.saveItem({ ...i, status: "failed", ...(settledNested ? { nestedCalls: settledNested } : {}) });
        } else if (i.kind === "subagent" && i.status === "running") {
          this.repo.saveItem({ ...i, status: "interrupted" });
        }
      }
      for (const a of this.repo.agentsToRecover()) {
        const wasActive = a.state === "running" || a.state === "waiting" || a.state === "pending";
        if (wasActive || a.compacting || a.nativeTasks) {
          this.repo.saveAgent({
            ...a,
            ...(wasActive ? { state: isNativeSubagent(a) ? "interrupted" : "unknown", attention: null } : {}),
            ...(a.compacting ? { compacting: false } : {}),
            ...(a.nativeTasks ? { nativeTasks: null } : {}),
            updatedAt: wasActive || a.compacting ? this.now() : a.updatedAt,
          });
        }
      }
    });
  }

  // ── sessions ──

  private hookEnabled(agent: Agent, { id, hook }: LibraryAdoption["hooks"][number], profileId?: string): boolean {
    const entry = this.repo.libraryEntry(id);
    if (!entry) return false;
    let target = resolveLibraryTarget(entry, agent.workspaceId, agent.executor);
    if (!target.enabled && entry.targets.some((t) => t.executor.startsWith("@profile/"))) {
      const profile = profileId ?? this.agentHooks?.launchAuthForAgent?.(agent, null).resolvedProfileId;
      if (profile)
        target = resolveLibraryTarget(entry, agent.workspaceId, libraryProfileExecutor(agent.executor, profile));
    }
    if (!target.enabled) return false;
    const { resource } = resolveEntryResource(this.repo, entry, target);
    return resource.kind === "hook" && sameLibraryHook(hook, resource);
  }

  private startOptions(agent: Agent): StartOptions {
    const ws = this.repo.workspace(agent.workspaceId);
    if (!ws) throw new RuntimeError("not_found", "Agent workspace not found");
    if (ws.unavailable) throw new RuntimeError("workspace_unavailable", ws.unavailable);
    const rawAdoption = this.repo.libraryAdoption(agent.id);
    // Select the account once, including a pool lease, before resolving its extra resources.
    const accountAuth = rawAdoption?.accountAdditions
      ? this.agentHooks?.launchAuthForAgent?.(agent, rawAdoption)
      : undefined;
    const profileId = accountAuth?.resolvedProfileId;
    const selected = rawAdoption ? selectLibraryAccount(rawAdoption, profileId) : null;
    const adoption =
      selected && this.agentHooks?.prepareLibraryLaunch
        ? this.agentHooks.prepareLibraryLaunch(agent, selected, profileId)
        : selected;
    const hooks = adoption?.hooks.filter((hook) => this.hookEnabled(agent, hook, profileId)) ?? [];
    if (adoption && !this.libraryRoot)
      throw new RuntimeError("library_configuration", "Host Library directory is not configured");
    const gitCommonDir = ws.git?.gitCommonDir;
    const writableRoots = gitCommonDir && ws.worktree ? [gitCommonDir] : undefined;
    const agentEnv = this.agentHooks?.envForAgent?.(agent.id) ?? {};
    const authLaunch = accountAuth ??
      this.agentHooks?.launchAuthForAgent?.(agent, adoption) ?? {
        env: {},
        extraArgs: [],
        binaryOverride: null,
      };
    const mergedEnv = { ...authLaunch.env, ...agentEnv };
    const turnOrigin = this.runs.get(agent.id)?.turn?.turn.origin;
    return {
      cwd: ws.path,
      ...(turnOrigin ? { turnOrigin } : {}),
      model: agent.model,
      effort: agent.effort,
      ...(agent.fast !== undefined ? { fast: agent.fast } : {}),
      permissionMode: agent.permissionMode,
      ...(writableRoots ? { writableRoots } : {}),
      ...(adoption && this.libraryRoot
        ? { library: { ...adoption, hooks, directory: join(this.libraryRoot, agent.id) } }
        : {}),
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      ...(authLaunch.extraArgs.length > 0 ? { extraArgs: authLaunch.extraArgs } : {}),
      ...(authLaunch.binaryOverride ? { binaryOverride: authLaunch.binaryOverride } : {}),
    };
  }

  private sessionNeedsUpdate(run: Run, agent: Agent): boolean {
    const canReopenForAdoption =
      !agent.nativeRef ||
      Boolean(this.executorCapabilities(agent.executor, this.executors.adapter(agent.executor))?.resume);
    const adoptionDirty =
      canReopenForAdoption &&
      run.sessionAdoptionFingerprint !== null &&
      run.sessionAdoptionFingerprint !== this.computeAdoptionFingerprint(agent);
    return (
      (run.sessionExecutor !== null && run.sessionExecutor !== agent.executor) ||
      (run.sessionAuthFingerprint !== null && run.sessionAuthFingerprint !== this.computeAuthFingerprint(agent)) ||
      adoptionDirty ||
      run.session?.needsResumeForTurn?.(run.turn?.turn.origin ?? "user", agent.permissionMode) ||
      run.permissionModeDirty ||
      run.effortUnconfirmed ||
      (run.sessionPermissionMode !== null && run.sessionPermissionMode !== agent.permissionMode) ||
      run.modelSelection.model !== agent.model ||
      run.modelSelection.effort !== agent.effort ||
      run.modelSelection.fast !== agent.fast ||
      run.hooks.some((hook) => !this.hookEnabled(agent, hook))
    );
  }

  buildStartOptions(agent: Agent): StartOptions {
    return this.startOptions(agent);
  }

  flushLiveState(): void {
    this.flushDeltas();
    this.flush();
  }

  toolOutputStore(): ToolOutputStore | undefined {
    return this.toolOutputs;
  }

  private promotePendingNativeFork(agentId: string, ref: NativeRef): void {
    const cur = this.repo.agent(agentId);
    const latestTurn = this.repo.latestTurn(agentId);
    const nativeSessions = upsertAgentNativeSession(cur?.nativeSessions, {
      executor: ref.executor,
      nativeId: ref.nativeId,
      lastSyncedTurnIndex: latestTurn && latestTurn.index > 0 ? latestTurn.index : 0,
      lastSyncedTurnId: latestTurn && latestTurn.index > 0 ? latestTurn.id : null,
      resumable: true,
      updatedAt: this.now(),
    });
    this.updateAgent(agentId, { nativeRef: ref, nativeSessions, pendingNativeFork: null }, { touchUpdatedAt: false });
    for (const item of this.repo.items(agentId)) {
      if (item.kind === "fork_marker" && item.deferred) {
        this.repo.saveItem({ ...item, deferred: false });
      }
    }
  }

  private fallbackExpiredSwitchResumeToFullContext(
    agentId: string,
    latest: Agent,
    activeTurn: ActiveTurn | null,
  ): void {
    const pending = latest.pendingExecutorSwitch;
    if (!pending) return;
    const nowTs = this.now();
    const allTurns = this.repo.turns(agentId);
    const priorRealTurns = allTurns
      .filter((t) => t.index > 0 && t.id !== activeTurn?.turn.id)
      .sort((a, b) => a.index - b.index);
    const lastPriorTurn = priorRealTurns.at(-1) ?? null;
    const existingItem = this.repo.item(pending.itemId);
    const preset: ContextCarryPreset =
      existingItem?.kind === "carried_context" ? existingItem.bundle.preset : "standard";
    const wasExactMode = existingItem?.kind === "carried_context" && existingItem.switchMeta?.mode === "resume_exact";
    const nextSkip = wasExactMode ? false : Boolean(pending.skipContext);
    const ws = this.repo.workspace(latest.workspaceId);

    const fullBundle = buildCarriedContextBundle({
      agent: latest,
      workspace: ws,
      turns: priorRealTurns,
      items: this.items(agentId),
      upToTurnId: lastPriorTurn?.id ?? null,
      preset,
      sourceAgentOverride: {
        id: latest.id,
        title: latest.title,
        executor: pending.fromExecutor,
        model: pending.fromModel,
      },
      now: nowTs,
    });

    const nextNativeSessions = latest.nativeRef
      ? markNativeSessionUnresumable(latest.nativeSessions, latest.nativeRef, nowTs)
      : latest.nativeSessions;

    this.repo.write(() => {
      if (existingItem?.kind === "carried_context" && existingItem.deliveryStatus === "pending") {
        this.repo.saveItem({
          ...existingItem,
          bundle: fullBundle,
          skipContext: nextSkip,
          switchMeta: existingItem.switchMeta
            ? { ...existingItem.switchMeta, mode: "fresh", resumedNativeId: null }
            : { fromExecutor: pending.fromExecutor, toExecutor: latest.executor, mode: "fresh", resumedNativeId: null },
        });
      }
      this.updateAgent(
        agentId,
        {
          nativeRef: null,
          ...(nextNativeSessions ? { nativeSessions: nextNativeSessions } : {}),
          pendingExecutorSwitch: {
            ...pending,
            resumeTargetRef: null,
            deltaFromTurnIndex: null,
            skipContext: nextSkip,
          },
        },
        { touchUpdatedAt: false },
      );
      if (activeTurn) {
        this.addItem(
          agentId,
          {
            kind: "note",
            text: "Previous native session expired; started a fresh session with full conversation context",
          },
          activeTurn,
        );
      }
    });
  }

  private fallbackDeferredForkToCarriedContext(agentId: string, latest: Agent): void {
    const r = this.runs.get(agentId);
    const activeTurn = r?.turn ?? null;
    const allTurns = this.repo.turns(agentId);
    const copiedTurns = allTurns.filter((turn) => turn.index > 0 && turn.id !== activeTurn?.turn.id);
    const lastCopiedTurn = copiedTurns.at(-1) ?? null;
    const srcAgent = latest.forkOf ? this.repo.agent(latest.forkOf) : null;
    const ws = this.repo.workspace(latest.workspaceId);
    const nowTs = this.now();

    const bundle = lastCopiedTurn
      ? buildCarriedContextBundle({
          agent: latest,
          workspace: ws,
          turns: copiedTurns,
          items: this.items(agentId),
          upToTurnId: lastCopiedTurn.id,
          preset: "standard",
          sourceAgentOverride: {
            id: latest.forkOf ?? latest.id,
            title: srcAgent?.title ?? latest.title,
            executor: srcAgent?.executor ?? latest.executor,
            model: srcAgent?.model ?? latest.model,
          },
          now: nowTs,
        })
      : null;

    this.repo.write(() => {
      this.updateAgent(agentId, { pendingNativeFork: null, forkMode: "context_carry" }, { touchUpdatedAt: false });
      for (const item of this.repo.items(agentId)) {
        if (item.kind === "fork_marker" && item.deferred) {
          this.repo.saveItem({
            ...item,
            forkMode: "context_carry",
            deferred: false,
            reason: "session_expired",
          });
        }
      }
      const noteText =
        "Original native session expired or became unavailable; automatically continued with carried conversation context";
      if (activeTurn) {
        this.addItem(agentId, { kind: "note", text: noteText }, activeTurn);
        if (bundle) {
          this.addItem(
            agentId,
            {
              kind: "carried_context",
              bundle,
              reason: "session_expired",
              deliveryStatus: "pending",
              injectedTurnId: null,
            },
            activeTurn,
          );
        }
      } else {
        if (lastCopiedTurn) {
          const nextOrder =
            this.repo
              .itemsForTurns(agentId, [lastCopiedTurn.id], false)
              .reduce((max, i) => Math.max(max, i.order), -1) + 1;
          this.repo.saveItem({
            id: newId("i"),
            agentId,
            turnId: lastCopiedTurn.id,
            order: nextOrder,
            createdAt: nowTs,
            kind: "note",
            text: noteText,
          });
        }
        if (bundle) {
          const existingTurn0 = allTurns.find((turn) => turn.index === 0);
          const turn0Id = existingTurn0?.id ?? newId("t");
          if (!existingTurn0) {
            this.repo.saveTurn({
              id: turn0Id,
              agentId,
              index: 0,
              status: "completed",
              startedAt: nowTs,
              endedAt: nowTs,
              message: null,
            });
          }
          const nextOrder = existingTurn0
            ? this.repo.itemsForTurns(agentId, [turn0Id], false).reduce((max, i) => Math.max(max, i.order), -1) + 1
            : 0;
          this.repo.saveItem({
            id: newId("i"),
            agentId,
            turnId: turn0Id,
            order: nextOrder,
            createdAt: nowTs,
            kind: "carried_context",
            bundle,
            reason: "session_expired",
            deliveryStatus: "pending",
            injectedTurnId: null,
          });
        }
      }
    });
  }

  private executorCapabilities(executor: ExecutorId, adapter?: AgentAdapter | null): AgentCapabilities | null {
    const info = this.executors.info(executor);
    if (info) return info.capabilities;
    const resolvedAdapter = adapter !== undefined ? adapter : this.executors.adapter(executor);
    return resolvedAdapter?.capabilities() ?? null;
  }

  /**
   * Speculatively pre-warms an idle, resumable Agent's native CLI process in the background
   * (e.g. when the user opens an idle Agent tab or focuses the composer) so the next turn
   * skips cold-start & protocol handshake latency. Strictly read-only, bounded concurrency,
   * and bounded by LRU idle-session eviction.
   */
  prewarm(agentId: string): { status: "warm" | "warming" | "skipped"; reason?: string } {
    if (this.closing || this.draining) return { status: "skipped", reason: "closing" };
    if (this.memoryPressure !== "normal") return { status: "skipped", reason: "memory_pressure" };
    const agent = this.repo.agent(agentId);
    if (!agent || agent.archived) return { status: "skipped", reason: "unavailable" };
    if (!agent.nativeRef && !agent.pendingNativeFork) {
      return { status: "skipped", reason: "no_native_session" };
    }
    const adapter = this.executors.adapter(agent.executor);
    if (!adapter || !this.executorCapabilities(agent.executor, adapter)?.resume) {
      return { status: "skipped", reason: "not_resumable" };
    }
    const execStatus = this.executors.info(agent.executor)?.readiness.status;
    if (execStatus !== "ready" && execStatus !== "partial") {
      return { status: "skipped", reason: "executor_not_ready" };
    }
    const ws = this.repo.workspace(agent.workspaceId);
    if (!ws || ws.archived || ws.unavailable) return { status: "skipped", reason: "workspace_unavailable" };

    const r = this.run(agentId);
    r.lastTouchedAt = this.now();
    if (r.session && !this.sessionNeedsUpdate(r, agent)) {
      this.touchIdle(agentId);
      return { status: "warm" };
    }
    if (r.starting || r.turn) return { status: "warming" };
    if (this.prewarmingCount >= MAX_PREWARM_CONCURRENCY) {
      return { status: "skipped", reason: "busy" };
    }

    this.evictExcessIdleSessions(agentId);
    this.prewarmingCount++;
    r.prewarming = true;
    void this.ensureSession(agentId)
      .catch(() => {
        // Speculative prewarm failures are silent; real turn delivery handles & surfaces errors authoritatively.
      })
      .finally(() => {
        r.prewarming = false;
        this.prewarmingCount = Math.max(0, this.prewarmingCount - 1);
      });
    return { status: "warming" };
  }

  private effectiveMaxWarmIdleSessions(): number {
    if (this.memoryPressure === "critical") return 0;
    if (this.memoryPressure === "warning") return Math.min(this.maxWarmIdleSessions, 1);
    return this.maxWarmIdleSessions;
  }

  private effectiveIdleCloseMs(): number {
    if (this.memoryPressure === "critical") return Math.min(this.idleCloseMs, 30_000);
    if (this.memoryPressure === "warning") return Math.min(this.idleCloseMs, 2 * 60_000);
    return this.idleCloseMs;
  }

  /** Number of currently idle, resumable ACP/native sessions held warm in memory. */
  warmIdleSessionCount(): number {
    let count = 0;
    for (const [id, r] of this.runs) {
      if (
        !r.session ||
        r.starting ||
        r.turn ||
        r.changingGoal ||
        r.compacting ||
        r.hasNativeTasks ||
        this.hasActiveSubagents(r) ||
        r.requests.size > 0
      ) {
        continue;
      }
      const agent = this.repo.agent(id);
      const adapter = agent && this.executors.adapter(agent.executor);
      if (!agent || !adapter || !this.executorCapabilities(agent.executor, adapter)?.resume) continue;
      count += 1;
    }
    return count;
  }

  /** Updates OS memory pressure level and proactively evicts excess idle resumable sessions. */
  applyMemoryPressure(level: MemoryPressureLevel): number {
    this.memoryPressure = level;
    return this.evictExcessIdleSessions(null);
  }

  private evictExcessIdleSessions(keepAgentId: string | null): number {
    const idleResumable: Array<{ agentId: string; run: Run }> = [];
    for (const [id, r] of this.runs) {
      if (keepAgentId !== null && id === keepAgentId) continue;
      if (
        !r.session ||
        r.starting ||
        r.turn ||
        r.changingGoal ||
        r.compacting ||
        r.hasNativeTasks ||
        this.hasActiveSubagents(r) ||
        r.requests.size > 0
      ) {
        continue;
      }
      const agent = this.repo.agent(id);
      const adapter = agent && this.executors.adapter(agent.executor);
      if (!agent || !adapter || !this.executorCapabilities(agent.executor, adapter)?.resume) continue;
      idleResumable.push({ agentId: id, run: r });
    }
    const effectiveCap = this.effectiveMaxWarmIdleSessions();
    const maxKept = keepAgentId === null ? effectiveCap : Math.max(0, effectiveCap - 1);
    if (idleResumable.length <= maxKept) return 0;
    idleResumable.sort((a, b) => a.run.lastTouchedAt - b.run.lastTouchedAt);
    const toEvict = idleResumable.slice(0, idleResumable.length - maxKept);
    for (const { agentId: evictId, run: evictRun } of toEvict) {
      if (evictRun.idleTimer) {
        clearTimeout(evictRun.idleTimer);
        evictRun.idleTimer = null;
      }
      const s = evictRun.session;
      evictRun.session = null;
      evictRun.sessionExecutor = null;
      evictRun.sessionAuthFingerprint = null;
      evictRun.sessionAdoptionFingerprint = null;
      evictRun.sessionPermissionMode = null;
      evictRun.pendingPermissionMode = null;
      evictRun.permissionModeDirty = false;
      evictRun.autoApproveTurnId = null;
      this.maybePruneRun(evictId);
      void this.closeSessionRef(evictId, s);
    }
    return toEvict.length;
  }

  private async ensureSession(
    agentId: string,
    sessionOpts?: { forceFreshSession?: boolean; preserveNativeRefOnOpen?: boolean; forGoal?: boolean },
  ): Promise<AgentSession> {
    if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
    const r = this.run(agentId);
    const forceFresh = Boolean(sessionOpts?.forceFreshSession);
    while (r.effortUpdate) await r.effortUpdate;
    if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
    if (r.starting) {
      if (!r.prewarming || (!forceFresh && !sessionOpts?.forGoal)) {
        return r.starting;
      }
      await r.starting.catch(() => null);
      if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
    }
    const agent = this.agent(agentId);
    if (
      !forceFresh &&
      r.session &&
      (r.turn?.dispatched ||
        (!this.sessionNeedsUpdate(r, agent) && !(sessionOpts?.forGoal && r.session.goalNeedsResume?.())))
    )
      return r.session;
    const adapter = this.executors.adapter(agent.executor);
    if (!adapter) throw new RuntimeError("executor_unavailable", "Executor for this Agent is unavailable");
    const previous = r.session;
    r.starting = (async () => {
      if (previous) {
        const selection: ModelSelection = { model: agent.model, effort: agent.effort, fast: agent.fast };
        const hooksCurrent = r.hooks.every((hook) => this.hookEnabled(agent, hook));
        const authCurrent =
          r.sessionAuthFingerprint === null || r.sessionAuthFingerprint === this.computeAuthFingerprint(agent);
        const canReopenForAdoption =
          !agent.nativeRef || Boolean(this.executorCapabilities(agent.executor, adapter)?.resume);
        const adoptionCurrent =
          !canReopenForAdoption ||
          r.sessionAdoptionFingerprint === null ||
          r.sessionAdoptionFingerprint === this.computeAdoptionFingerprint(agent);
        let configurationError: unknown;
        if (
          !forceFresh &&
          !sessionOpts?.forGoal &&
          !previous.needsResumeForTurn?.(r.turn?.turn.origin ?? "user", agent.permissionMode) &&
          authCurrent &&
          adoptionCurrent &&
          !r.permissionModeDirty &&
          !r.effortUnconfirmed &&
          (r.sessionPermissionMode === null || r.sessionPermissionMode === agent.permissionMode) &&
          hooksCurrent &&
          r.sessionExecutor === agent.executor &&
          previous.configureModel
        ) {
          try {
            if (await previous.configureModel(selection, r.modelSelection)) {
              if (this.closing || r.session !== previous) {
                throw new RuntimeError("transport_lost", "Native session closed while updating model");
              }
              r.modelSelection = selection;
              return previous;
            }
          } catch (error) {
            configurationError = error;
          }
        }
        if (r.session !== previous)
          throw configurationError ?? new RuntimeError("transport_lost", "Native session closed");
        r.session = null;
        r.sessionExecutor = null;
        r.sessionAuthFingerprint = null;
        r.sessionAdoptionFingerprint = null;
        r.sessionPermissionMode = null;
        this.notifySessionClosed(agentId);
        try {
          await previous.close();
        } catch (error) {
          throw new SessionCleanupError(error);
        }
        if (configurationError) throw configurationError;
      }
      if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");

      const openFresh = async (): Promise<{
        session: AgentSession;
        opts: StartOptions;
        executor: ExecutorId;
        authFingerprint: string;
        adoptionFingerprint: string;
        usedResume: boolean;
        openedSpeculativeFresh: boolean;
      }> => {
        const latest = this.agent(agentId);
        let opts = this.startOptions(latest);
        const authEpochAtOpen = this.authEpochFor(latest.executor);
        let adoptionFingerprint = this.computeAdoptionFingerprint(latest);
        let opened: AgentSession;
        let usedResume = false;
        let openedSpeculativeFresh = forceFresh;
        if (!forceFresh && latest.nativeRef && this.executorCapabilities(latest.executor, adapter)?.resume) {
          usedResume = true;
          try {
            opened = await adapter.resume(latest.nativeRef, opts);
          } catch (err) {
            const errCode = err instanceof AgentFailure || err instanceof RuntimeError ? err.code : null;
            const errMsg = err instanceof Error ? err.message : String(err);
            const activeTurn = r.turn;
            const isUndeliveredEmptyFirstTurnRef = Boolean(
              errCode === "session_expired" &&
                activeTurn &&
                activeTurn.turn.index === 1 &&
                !activeTurn.nativeDelivered &&
                !activeTurn.initialGoal &&
                !activeTurn.stopping &&
                !activeTurn.stopTimer &&
                !latest.forkOf &&
                !latest.pendingNativeFork &&
                latest.nativeSessions?.some(
                  (entry) =>
                    entry.executor === latest.nativeRef?.executor &&
                    entry.nativeId === latest.nativeRef?.nativeId &&
                    entry.lastSyncedTurnIndex === 1 &&
                    entry.lastSyncedTurnId === activeTurn.turn.id,
                ),
            );
            if (errCode === "session_expired" && latest.pendingExecutorSwitch?.resumeTargetRef) {
              this.fallbackExpiredSwitchResumeToFullContext(agentId, latest, r.turn);
              const refreshed = this.agent(agentId);
              opts = this.startOptions(refreshed);
              adoptionFingerprint = this.computeAdoptionFingerprint(refreshed);
              usedResume = false;
              opened = await adapter.start(opts);
            } else if (isUndeliveredEmptyFirstTurnRef) {
              // Native CLIs like Codex do not write a rollout file until turn 1 is actually delivered.
              // If the session was closed and reopened before turn 1 was sent (e.g. a raced mode/auth
              // update), falling back to a fresh `start()` is lossless because no native history exists yet.
              const deadRef = latest.nativeRef;
              this.repo.write(() => {
                const cur = this.repo.agent(agentId);
                if (!cur) return;
                const updatedSessions = markNativeSessionUnresumable(cur.nativeSessions, deadRef, this.now());
                this.updateAgent(
                  agentId,
                  { nativeRef: null, ...(updatedSessions ? { nativeSessions: updatedSessions } : {}) },
                  { touchUpdatedAt: false },
                );
              });
              usedResume = false;
              opened = await adapter.start(opts);
            } else if (
              errCode === "session_expired" &&
              latest.forkMode !== "native" &&
              !latest.pendingNativeFork &&
              !latest.pendingExecutorSwitch &&
              !this.repo.turns(agentId).some((t) => t.index > 0 && t.id !== r.turn?.turn.id) &&
              latest.nativeSessions?.some(
                (s) =>
                  s.executor === latest.nativeRef?.executor &&
                  s.nativeId === latest.nativeRef?.nativeId &&
                  s.lastSyncedTurnIndex === 0,
              ) &&
              !latest.nativeSessions?.some(
                (s) =>
                  s.executor === latest.nativeRef?.executor &&
                  s.nativeId === latest.nativeRef?.nativeId &&
                  s.lastSyncedTurnIndex > 0,
              )
            ) {
              const staleNativeId = latest.nativeRef.nativeId;
              const staleExecutor = latest.nativeRef.executor;
              const nextNativeSessions = latest.nativeSessions?.filter(
                (s) => !(s.executor === staleExecutor && s.nativeId === staleNativeId && s.lastSyncedTurnIndex === 0),
              );
              this.repo.write(() =>
                this.updateAgent(
                  agentId,
                  {
                    nativeRef: null,
                    ...(nextNativeSessions !== undefined ? { nativeSessions: nextNativeSessions } : {}),
                  },
                  { touchUpdatedAt: false },
                ),
              );
              const refreshed = this.agent(agentId);
              opts = this.startOptions(refreshed);
              adoptionFingerprint = this.computeAdoptionFingerprint(refreshed);
              usedResume = false;
              opened = await adapter.start(opts);
            } else if (
              r.turn &&
              !r.turn.initialGoal &&
              !r.turn.freshSessionRetried &&
              !r.turn.stopping &&
              !r.turn.stopTimer &&
              r.turn.authChangedBeforeTurn &&
              isCrossAccountResumeFailure(errCode ?? "", errMsg)
            ) {
              r.turn.freshSessionRetried = true;
              r.turn.deferredCarriedBundle = this.buildSpeculativeCarriedContext(agentId, latest, r.turn);
              r.turn.deferredPreviousNativeRef = latest.nativeRef;
              r.turn.pendingFreshNativeRef = null;
              usedResume = false;
              openedSpeculativeFresh = true;
              opened = await adapter.start(opts);
            } else {
              throw err;
            }
          }
        } else if (!forceFresh && !latest.nativeRef && latest.pendingNativeFork && adapter.fork) {
          const pending = latest.pendingNativeFork;
          try {
            opened = await adapter.fork(pending.sourceNativeRef, {
              ...opts,
              targetSessionId: pending.targetSessionId,
              ...(pending.fromNativeTurnId ? { fromNativeTurnId: pending.fromNativeTurnId } : {}),
              ...(pending.fromNativeEntryId ? { fromNativeEntryId: pending.fromNativeEntryId } : {}),
            });
          } catch (err) {
            const errCode = err instanceof AgentFailure || err instanceof RuntimeError ? err.code : null;
            if (errCode !== "session_expired") throw err;
            this.fallbackDeferredForkToCarriedContext(agentId, latest);
            opened = await adapter.start(opts);
          }
        } else {
          opened = await adapter.start(opts);
        }
        // Snapshot native auth/config file mtimes after the adapter finishes opening so
        // startup writes by the CLI itself (e.g. Codex adding a new [projects.<cwd>] entry
        // to config.toml) do not immediately trigger a bogus close + resume before Turn 1.
        // Keeping `authEpochAtOpen` and `latest` preserves detection of concurrent Host auth switches.
        const authFingerprint = this.computeAuthFingerprint(latest, undefined, authEpochAtOpen);
        return {
          session: opened,
          opts,
          executor: latest.executor,
          authFingerprint,
          adoptionFingerprint,
          usedResume,
          openedSpeculativeFresh,
        };
      };

      let {
        session,
        opts,
        executor: openedExecutor,
        authFingerprint: openedAuthFp,
        adoptionFingerprint: openedAdoptionFp,
        usedResume,
        openedSpeculativeFresh,
      } = await openFresh();
      let effectivePermissionMode: PermissionMode = opts.permissionMode;

      // Reconcile any permissionMode change that arrived while the session was still starting.
      const racedDesiredMode = r.pendingPermissionMode ?? this.agent(agentId).permissionMode;
      r.pendingPermissionMode = null;
      if (!this.closing && racedDesiredMode !== effectivePermissionMode) {
        let appliedLive = false;
        if (!sessionOpts?.forGoal && session.setPermissionMode) {
          const res = await session.setPermissionMode(racedDesiredMode);
          appliedLive = res !== false;
        }
        if (appliedLive) {
          effectivePermissionMode = racedDesiredMode;
        } else {
          this.notifySessionClosed(agentId);
          try {
            await session.close();
          } catch (error) {
            throw new SessionCleanupError(error);
          }
          if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
          const reopened = await openFresh();
          session = reopened.session;
          opts = reopened.opts;
          openedExecutor = reopened.executor;
          openedAuthFp = reopened.authFingerprint;
          openedAdoptionFp = reopened.adoptionFingerprint;
          usedResume = reopened.usedResume;
          openedSpeculativeFresh = reopened.openedSpeculativeFresh;
          effectivePermissionMode = opts.permissionMode;
          r.pendingPermissionMode = null;
        }
      }

      if (this.closing || this.draining) {
        this.notifySessionClosed(agentId);
        try {
          await session.close();
        } catch (error) {
          throw new SessionCleanupError(error);
        }
        throw new RuntimeError("host_closing", "Host is shutting down");
      }
      r.session = session;
      r.sessionExecutor = openedExecutor;
      r.sessionAuthFingerprint = openedAuthFp;
      r.sessionAdoptionFingerprint = openedAdoptionFp;
      r.hooks = opts.library?.hooks ?? [];
      r.modelSelection = { model: opts.model, effort: opts.effort, fast: opts.fast };
      r.effortUnconfirmed = false;
      r.sessionPermissionMode = effectivePermissionMode;
      r.permissionModeDirty = false;
      if (r.turn && usedResume) r.turn.resumedFromNativeRef = true;
      void this.pump(agentId, session);
      const ref = session.nativeRef();
      if (ref) {
        const holdSpeculative =
          (Boolean(sessionOpts?.preserveNativeRefOnOpen) || openedSpeculativeFresh) &&
          Boolean(r.turn?.freshSessionRetried && !r.turn.speculativeCommitted);
        if (holdSpeculative && r.turn) {
          r.turn.pendingFreshNativeRef = ref;
        } else {
          const current = this.agent(agentId);
          if (current.pendingNativeFork) {
            if (ref.nativeId === current.pendingNativeFork.sourceNativeRef.nativeId) {
              r.session = null;
              r.sessionExecutor = null;
              r.sessionAuthFingerprint = null;
              r.sessionAdoptionFingerprint = null;
              void this.closeSessionRef(agentId, session);
              throw new RuntimeError(
                "protocol_error",
                "Native session fork did not return a distinct new session reference",
              );
            }
            this.repo.write(() => this.promotePendingNativeFork(agentId, ref));
          } else if (ref.nativeId !== current.nativeRef?.nativeId || ref.executor !== current.nativeRef?.executor) {
            const existingSession = current.nativeSessions?.find(
              (s) => s.executor === ref.executor && s.nativeId === ref.nativeId,
            );
            const nativeSessions = upsertAgentNativeSession(current.nativeSessions, {
              executor: ref.executor,
              nativeId: ref.nativeId,
              ...(current.poolLease?.targetKey ? { authTargetKey: current.poolLease.targetKey } : {}),
              lastSyncedTurnIndex: existingSession?.lastSyncedTurnIndex ?? 0,
              lastSyncedTurnId: existingSession?.lastSyncedTurnId ?? null,
              resumable: true,
              updatedAt: this.now(),
            });
            this.repo.write(() =>
              this.updateAgent(agentId, { nativeRef: ref, nativeSessions }, { touchUpdatedAt: false }),
            );
          }
        }
      }
      const afterRef = this.repo.agent(agentId);
      if (
        afterRef?.pendingNativeTitle &&
        afterRef.pendingNativeTitle === afterRef.title &&
        !isNativeSubagent(afterRef)
      ) {
        void this.syncNativeTitle(agentId, afterRef.pendingNativeTitle, session);
      }
      this.touchIdle(agentId);
      return session;
    })().finally(() => {
      r.starting = null;
    });
    return r.starting;
  }

  private async pump(agentId: string, session: AgentSession) {
    const r = this.run(agentId);
    let failure: string | null = null;
    try {
      for await (const ev of session.events()) {
        if (r.session !== session) break;
        try {
          await this.handle(agentId, ev);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[runtime] ${agentId}: failed to record ${ev.type}:`, err);
          if (r.turn) {
            try {
              this.repo.write(() =>
                this.addItem(agentId, { kind: "note", text: `Event recording error (${ev.type}): ${msg}` }),
              );
            } catch {
              // ignore secondary logging failure
            }
          }
        }
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (r.session !== session) return;
    r.session = null;
    r.sessionExecutor = null;
    r.sessionAuthFingerprint = null;
    r.sessionAdoptionFingerprint = null;
    r.sessionPermissionMode = null;
    this.notifySessionClosed(agentId);
    if (r.turn) {
      const dispatched = r.turn.dispatched;
      try {
        this.repo.write(() => {
          this.addItem(agentId, {
            kind: "error",
            code: "transport_lost",
            message: failure ?? "Connection to Agent was lost",
            retryable: true,
          });
          this.endTurn(
            agentId,
            dispatched ? "unknown" : "failed",
            dispatched
              ? "Connection to Agent was lost; outcome of this turn is unknown"
              : (failure ?? "Connection to Agent was lost; task could not start"),
            "transport_lost",
          );
        });
      } catch (err) {
        console.error(`[runtime] ${agentId}: failed to record transport_lost cleanup:`, err);
      }
    } else {
      if (this.hasActiveSubagents(r) || r.requests.size > 0) {
        try {
          this.repo.write(() => {
            if (this.hasActiveSubagents(r)) {
              this.finalizeOpenSubagents(agentId, "interrupted", true);
            }
            if (r.requests.size > 0) {
              const affectedTargets = new Set<string>();
              for (const [reqId, pending] of [...r.requests.entries()]) {
                const cur = this.requestItem(pending);
                if (cur && (cur.kind === "permission_request" || cur.kind === "question") && cur.status === "pending") {
                  this.saveItem({ ...cur, status: "expired" });
                }
                affectedTargets.add(pending.targetAgentId);
                r.requests.delete(reqId);
              }
              for (const targetId of affectedTargets) {
                this.refreshAttention(agentId, undefined, targetId);
              }
            }
          });
        } catch (err) {
          console.error(`[runtime] ${agentId}: failed to finalize open subagents:`, err);
        }
      }
      if (r.idleTimer) {
        clearTimeout(r.idleTimer);
        r.idleTimer = null;
      }
      this.maybePruneRun(agentId);
    }
  }

  private touchIdle(agentId: string) {
    const r = this.runs.get(agentId);
    if (!r) return;
    r.lastTouchedAt = this.now();
    if (r.idleTimer) clearTimeout(r.idleTimer);
    r.idleTimer = null;
    if (
      r.turn ||
      r.changingGoal ||
      r.compacting ||
      r.hasNativeTasks ||
      this.hasActiveSubagents(r) ||
      r.requests.size > 0
    )
      return;
    if (!r.session) {
      this.maybePruneRun(agentId);
      return;
    }
    this.evictExcessIdleSessions(agentId);
    const agent = this.repo.agent(agentId);
    const adapter = agent && this.executors.adapter(agent.executor);
    if (!agent || !adapter || !this.executorCapabilities(agent.executor, adapter)?.resume) return; // keep sessions that cannot be resumed
    r.idleTimer = setTimeout(() => {
      r.idleTimer = null;
      const s = r.session;
      if (!s || r.turn || r.changingGoal || r.compacting || r.hasNativeTasks || this.hasActiveSubagents(r)) {
        this.maybePruneRun(agentId);
        return;
      }
      r.session = null;
      r.sessionExecutor = null;
      r.sessionAuthFingerprint = null;
      r.sessionAdoptionFingerprint = null;
      r.sessionPermissionMode = null;
      r.pendingPermissionMode = null;
      r.permissionModeDirty = false;
      r.autoApproveTurnId = null;
      this.maybePruneRun(agentId);
      void this.closeSessionRef(agentId, s);
    }, this.effectiveIdleCloseMs());
    r.idleTimer.unref?.();
  }

  // ── turns ──

  /**
   * Admits a turn durably and returns it; the native session work continues in the background.
   * Callers must check isActive() first.
   */
  startTurn(agentId: string, input: TurnInput, meta?: TurnStartMeta): Turn {
    this.assertOpen();
    const r = this.run(agentId);
    if (r.turn || r.changingGoal) throw new RuntimeError("busy", "Agent is currently running");
    try {
      this.agentHooks?.onTurnStarted?.(agentId);
    } catch (err) {
      console.error("[host] onTurnStarted hook error:", err);
    }
    return this.admitTurn(agentId, input, meta);
  }

  assertOpen(): void {
    if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
  }

  /**
   * Validates attachment ownership and executor multimodal capability against authoritative DB records,
   * returning sanitized DB-backed AttachmentRefs (never trusting client-supplied metadata).
   */
  validateAttachments(
    workspaceId: string,
    executor: string,
    attachments?: readonly (AttachmentRef | ResolvedAttachment)[],
  ): AttachmentRef[] | undefined {
    if (!attachments || attachments.length === 0) return undefined;
    const rawRefs = toAttachmentRefs(attachments);
    if (!rawRefs?.length) return undefined;
    const authoritative = this.attachments
      ? toAttachmentRefs(this.attachments.resolveForWorkspace(workspaceId, rawRefs))
      : rawRefs;
    const info = this.executors.info(executor);
    if (
      authoritative?.some((att) => att.kind === "image" || att.kind === "browser_capture") &&
      info?.capabilities.imageInput === false
    ) {
      throw new RuntimeError("unsupported", `${info.name} does not support image attachment input yet`);
    }
    return authoritative;
  }

  /** Records a workspace file's pre-turn state into the active turn's checkpoint recorder before a built-in Engine mutation. */
  async captureBeforeMutateFile(absPath: string, ctx: { cwd: string; sessionId: string }): Promise<void> {
    for (const [agentId, r] of this.runs) {
      const recorder = r.turn?.checkpoint;
      if (!recorder) continue;
      const liveNativeId = r.session?.nativeRef()?.nativeId ?? this.repo.agent(agentId)?.nativeRef?.nativeId;
      if (liveNativeId && liveNativeId === ctx.sessionId) {
        return recorder.captureBefore(absPath);
      }
    }
    let realCwd: string;
    try {
      realCwd = realpathSync(ctx.cwd);
    } catch {
      realCwd = resolve(ctx.cwd);
    }
    for (const r of this.runs.values()) {
      const recorder = r.turn?.checkpoint;
      if (!recorder) continue;
      if (recorder.realWorkspacePath === realCwd || resolve(recorder.workspacePath) === resolve(ctx.cwd)) {
        return recorder.captureBefore(absPath);
      }
    }
  }

  private beginTurnCheckpoint(agentId: string, workspaceId: string, turnId: string): TurnCheckpointRecorder | null {
    if (!this.checkpoints) return null;
    const ws = this.repo.workspace(workspaceId);
    if (!ws || ws.unavailable) return null;
    try {
      return this.checkpoints.beginTurn({
        agentId,
        workspaceId: ws.id,
        workspacePath: ws.path,
        turnId,
      });
    } catch {
      return null;
    }
  }

  private async resolveAttachmentsFor(
    agentId: string,
    attachments?: readonly AttachmentRef[],
  ): Promise<ResolvedAttachment[] | undefined> {
    if (!attachments || attachments.length === 0) return undefined;
    const agent = this.agent(agentId);
    if (!this.attachments) return attachments as ResolvedAttachment[];
    return this.attachments.resolveWithExtractionForWorkspace(agent.workspaceId, attachments);
  }

  private admitTurn(agentId: string, input: TurnInput, meta?: TurnStartMeta): Turn {
    const r = this.run(agentId);
    const agent = this.agent(agentId);
    const attachmentRefs = this.validateAttachments(agent.workspaceId, agent.executor, input.attachments);
    const latestTurn = this.repo.latestTurn(agentId);
    const turn: Turn = {
      id: newId("t"),
      agentId,
      index: (latestTurn?.index ?? 0) + 1,
      status: "running",
      startedAt: this.now(),
      endedAt: null,
      message: null,
      executor: agent.executor,
      model: agent.model,
      ...(meta?.origin ? { origin: meta.origin } : {}),
      ...(meta?.autoResumeOfTurnId ? { autoResumeOfTurnId: meta.autoResumeOfTurnId } : {}),
      ...(meta?.autoResumeAttempt ? { autoResumeAttempt: meta.autoResumeAttempt } : {}),
    };
    const active: ActiveTurn = {
      turn,
      order: 1,
      keys: new Map(),
      tools: new Map(),
      subagents: new Map(),
      planItemId: null,
      dispatched: false,
      stopTimer: null,
      allowArchived: agent.archived,
      usage: null,
      checkpoint: this.beginTurnCheckpoint(agentId, agent.workspaceId, turn.id),
      ...(meta?.initialGoal ? { initialGoal: meta.initialGoal } : {}),
      ...(meta?.protectedInput ? { protectedInput: meta.protectedInput } : {}),
      ...(meta?.poolSwitchAttempts !== undefined ? { poolSwitchAttempts: meta.poolSwitchAttempts } : {}),
      ...(meta?.poolTriedMemberIds !== undefined ? { poolTriedMemberIds: [...meta.poolTriedMemberIds] } : {}),
      input,
    };
    this.repo.write(() => {
      if (latestTurn && !meta?.messageReply) expireMessageQuestions(this.repo, agentId);
      this.repo.saveTurn(turn);
      this.repo.saveItem({
        id: meta?.protectedInput?.initialItemId ?? newId("i"),
        agentId,
        turnId: turn.id,
        order: 0,
        createdAt: this.now(),
        kind: "user_message",
        ...(meta?.protectedInput ? { computerLiveInput: true } : {}),
        text: input.text,
        mentions: input.mentions,
        ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
      });
      if (attachmentRefs?.length) this.attachments?.bindToAgent(agent.workspaceId, agentId, attachmentRefs);
      this.updateAgent(agentId, {
        state: "running",
        attention: null,
        ...(meta?.origin !== "auto_resume" && agent.autoResumeState ? { autoResumeState: null } : {}),
      });
      this.repo.afterCommit(() => {
        r.turn = active;
        this.touchIdle(agentId);
        queueMicrotask(() => void this.deliver(agentId, active, input));
      });
    });
    return turn;
  }

  private async deliver(
    agentId: string,
    active: ActiveTurn,
    input: TurnInput,
    options?: { forceFreshSession?: boolean },
  ) {
    const r = this.run(agentId);
    if (this.closing || this.draining || r.turn !== active) return;
    try {
      if (!options?.forceFreshSession) {
        this.resolvePoolLeaseBeforeTurn(agentId, active);
        const currentAgent = this.agent(agentId);
        const currentAuthFp = this.computeAuthFingerprint(currentAgent);
        const meta = this.authRecoveryMeta.get(agentId);
        const authFpChanged = Boolean(meta?.lastSuccessAuthFp && meta.lastSuccessAuthFp !== currentAuthFp);
        const isAutoResume = active.turn.origin === "auto_resume";
        active.authChangedBeforeTurn =
          authFpChanged || (!isAutoResume && this.hadPriorAccountFailure(agentId, active.turn.id, active.turn.index));
        if (r.session && currentAgent.nativeRef) {
          active.resumedFromNativeRef = true;
        }
      }
      if (this.scheduling) this.repo.write(() => this.scheduling?.dispatching(active.turn.id));
      // Overlap attachment extraction with native CLI boot & protocol handshake.
      const timing = active.protectedInput?.timing;
      const preparing = timing ? performance.now() : 0;
      const attachmentsPromise = this.resolveAttachmentsFor(agentId, input.attachments);
      if (timing)
        void attachmentsPromise.then(
          () => timing("attachmentResolve", performance.now() - preparing),
          () => {},
        );
      attachmentsPromise.catch(() => {});
      const sessionOpts = options?.forceFreshSession
        ? { forceFreshSession: true, preserveNativeRefOnOpen: true }
        : active.initialGoal
          ? { forGoal: true }
          : undefined;
      let session = await this.ensureSession(agentId, sessionOpts);
      if (!active.allowArchived && this.repo.agent(agentId)?.archived) {
        this.closeIdle(agentId);
        return;
      }
      if (this.closing || this.draining || r.turn !== active || r.session !== session) return;
      // Settings may have changed while the native session opened.
      while (this.sessionNeedsUpdate(r, this.agent(agentId)) || (active.initialGoal && session.goalNeedsResume?.())) {
        session = await this.ensureSession(agentId, sessionOpts);
        if (this.closing || this.draining || r.turn !== active || r.session !== session) return;
      }
      timing?.("sessionReady", performance.now() - preparing);
      const resolvedAttachments = await attachmentsPromise;
      if (!active.allowArchived && this.repo.agent(agentId)?.archived) {
        this.closeIdle(agentId);
        return;
      }
      if (this.closing || this.draining || r.turn !== active || r.session !== session || active.stopTimer) return;
      if (active.initialGoal) {
        if (!session.updateGoal) throw new RuntimeError("unsupported", "Native goals unavailable");
        // The active goal itself starts work. A second send would double-submit the prompt.
        const { nativeId, action } = active.initialGoal;
        if (nativeId && session.nativeRef()?.nativeId !== nativeId)
          throw new RuntimeError("invalid", "Native session changed");
        this.scheduling?.verifyDispatchAllowed?.(active.turn.id);
        active.dispatched = true;
        r.changingGoal = "activate";
        try {
          const goal = await session.updateGoal(action);
          if (r.turn !== active || r.session !== session) return;
          if (!active.nativeDelivered) {
            if (goal?.status !== "active" || goal.nativeId !== session.nativeRef()?.nativeId)
              throw new RuntimeError("invalid", "The native goal did not start");
            // The RPC confirms the mutation, not a running turn. Do not time out a model
            // that has already started or replay this user action on a fresh thread.
            active.goalStartTimer = setTimeout(() => {
              if (r.turn !== active || r.session !== session || active.stopping) return;
              this.recycleSession(agentId, r);
              this.repo.write(() =>
                this.endTurn(
                  agentId,
                  "unknown",
                  "The native goal was accepted but its turn did not start in time",
                  "transport_lost",
                ),
              );
            }, this.goalStartTimeoutMs);
            active.goalStartTimer.unref?.();
          }
          active.nativeDelivered = true;
        } finally {
          r.changingGoal = undefined;
          if (!r.turn) this.touchIdle(agentId);
        }
        if (!this.closing && r.turn === active && this.scheduling)
          this.repo.write(() => this.scheduling?.started(active.turn.id));
        return;
      }
      const pendingCarried = this.repo.pendingCarriedContext(agentId);
      const latestAgentBeforeSend = this.agent(agentId);
      const shouldSkipCarried = Boolean(
        pendingCarried &&
          (pendingCarried.skipContext ||
            latestAgentBeforeSend.pendingExecutorSwitch?.skipContext ||
            pendingCarried.switchMeta?.mode === "resume_exact"),
      );
      const carriedToInject =
        pendingCarried && !shouldSkipCarried && pendingCarried.bundle.markdown.trim().length > 0
          ? pendingCarried
          : null;
      const shouldInjectCarried = carriedToInject !== null;
      const speculativeBundle =
        !carriedToInject && active.deferredCarriedBundle && active.deferredCarriedBundle.markdown.trim().length > 0
          ? active.deferredCarriedBundle
          : null;
      const currentAdoption = this.repo.libraryAdoption(agentId);
      const currentAdoptionFp = this.computeAdoptionFingerprint(latestAgentBeforeSend, currentAdoption);
      const pendingAdoptionRefreshAt = currentAdoption?.promptContextRefreshPending
        ? (currentAdoption.adoptedAt ?? null)
        : null;
      const inlineAdoptionContext =
        currentAdoption?.promptContextRefreshPending &&
        r.sessionAdoptionFingerprint !== null &&
        r.sessionAdoptionFingerprint !== currentAdoptionFp &&
        currentAdoption.instructions.trim().length > 0
          ? `<ramulus-library-context>\n${currentAdoption.instructions.trim()}\n</ramulus-library-context>`
          : "";
      const carriedBoundaryTurnId = carriedToInject?.bundle.upToTurnId ?? speculativeBundle?.upToTurnId ?? null;
      const priorCarryPlan = selectPriorInterruptedTurns({
        turnsBefore: (before, limit) => this.repo.recentTurnsBefore(agentId, before, limit),
        itemsForTurn: (turnId) => this.repo.itemsForTurns(agentId, [turnId], false),
        currentTurn: active.turn,
        currentInput: input,
        executor: latestAgentBeforeSend.executor,
        carriedBoundaryTurnId,
      });
      const resolvedCarried: ResolvedAttachment[] = (
        await Promise.all(
          priorCarryPlan.attachmentsToCarry.map(async (ref) => {
            try {
              const [resolved] = (await this.resolveAttachmentsFor(agentId, [ref])) ?? [];
              return resolved ?? null;
            } catch {
              // Skip unresolvable historical attachments rather than failing the current turn.
              return null;
            }
          }),
        )
      ).filter((item): item is ResolvedAttachment => item !== null);
      if (priorCarryPlan.attachmentsToCarry.length > 0 && !active.allowArchived && this.repo.agent(agentId)?.archived) {
        this.closeIdle(agentId);
        return;
      }
      if (this.closing || this.draining || r.turn !== active || r.session !== session || active.stopTimer) return;
      const combinedAttachments: ResolvedAttachment[] = [...resolvedCarried, ...(resolvedAttachments ?? [])];
      const includedAttIds = new Set(combinedAttachments.map((a) => a.id));
      const includedAttShas = new Set(combinedAttachments.map((a) => a.sha256));
      const includedPriorAttIds = new Set<string>();
      for (const entry of priorCarryPlan.entries) {
        for (const att of entry.attachments) {
          if (includedAttIds.has(att.id) || includedAttShas.has(att.sha256)) {
            includedPriorAttIds.add(att.id);
          }
        }
      }
      const prompt = active.turn.origin === "orchestration" ? delegationPrompt(input.text) : input.text;
      const userPromptWithPrior =
        priorCarryPlan.entries.length > 0
          ? formatInterruptedPriorTurnsEnvelope(priorCarryPlan.entries, includedPriorAttIds, prompt)
          : prompt;
      const baseTurnText = carriedToInject
        ? formatCarriedContextEnvelope(carriedToInject.bundle, userPromptWithPrior)
        : speculativeBundle
          ? formatCarriedContextEnvelope(speculativeBundle, userPromptWithPrior)
          : userPromptWithPrior;
      const turnInput: TurnInput = {
        text: inlineAdoptionContext
          ? baseTurnText
            ? `${baseTurnText}\n\n${inlineAdoptionContext}`
            : inlineAdoptionContext
          : baseTurnText,
        mentions: input.mentions,
        ...(combinedAttachments.length ? { attachments: combinedAttachments } : {}),
      };
      if (this.scheduling) {
        if (this.scheduling.verifyDispatchAllowed) {
          this.scheduling.verifyDispatchAllowed(active.turn.id);
        } else {
          this.repo.write(() => this.scheduling?.dispatching(active.turn.id));
        }
      }
      active.committedPendingSwitch = latestAgentBeforeSend.pendingExecutorSwitch ?? null;
      const correction = active.guideCorrection;
      if (active.protectedInput) {
        active.protectedInput.verify();
        turnInput.text += `\n\n${active.protectedInput.context}`;
        if (correction) {
          correction.guard.verify();
          turnInput.text = [
            turnInput.text,
            "Operator update before dispatch. Follow the later instruction in case of conflict. The last image is the current view.",
            correction.text,
            correction.guard.context,
          ].join("\n\n");
          turnInput.attachments = [...combinedAttachments, correction.image];
        }
      }
      if (timing) active.liveSendStarted = performance.now();
      active.dispatched = true;
      await session.send(turnInput);
      if (this.closing) return;
      if (r.turn !== active) {
        const persisted = this.repo.turns(agentId).find((t) => t.id === active.turn.id);
        if (
          active.undeliveredFromAdapter ||
          !persisted ||
          persisted.nativeDispatched === false ||
          persisted.status === "failed"
        ) {
          return;
        }
      }
      if (!active.undeliveredFromAdapter) {
        if (active.liveSendStarted !== undefined) timing?.("nativeSend", performance.now() - active.liveSendStarted);
        active.protectedInput?.sent();
        correction?.guard.sent();
        active.nativeDelivered = true;
        active.liveAdmission?.abort();
      }
      if (inlineAdoptionContext && r.session === session) {
        r.sessionAdoptionFingerprint = currentAdoptionFp;
      }
      const markStarted = !this.closing && r.turn === active && Boolean(this.scheduling);
      const hadPendingSwitch = Boolean(this.repo.agent(agentId)?.pendingExecutorSwitch);
      if (pendingCarried || hadPendingSwitch || markStarted || pendingAdoptionRefreshAt !== null) {
        this.repo.write(() => {
          if (pendingAdoptionRefreshAt !== null) {
            const latestAdoption = this.repo.libraryAdoption(agentId);
            if (
              latestAdoption?.promptContextRefreshPending &&
              (latestAdoption.adoptedAt ?? null) === pendingAdoptionRefreshAt
            ) {
              const { promptContextRefreshPending: _cleared, ...rest } = latestAdoption;
              this.repo.saveLibraryAdoption?.(agentId, rest);
            }
          }
          if (pendingCarried) {
            const currentItem = this.repo.item(pendingCarried.id);
            if (currentItem?.kind === "carried_context" && currentItem.deliveryStatus === "pending") {
              this.repo.saveItem({
                ...currentItem,
                deliveryStatus: shouldInjectCarried ? "injected" : "skipped",
                injectedTurnId: active.turn.id,
              });
            }
          }
          const curAgent = this.repo.agent(agentId);
          if (curAgent?.pendingExecutorSwitch) {
            let convertedDeferredFork = false;
            for (const item of this.repo.items(agentId)) {
              if (item.kind === "fork_marker" && item.deferred) {
                convertedDeferredFork = true;
                this.repo.saveItem({
                  ...item,
                  deferred: false,
                  forkMode: "context_carry",
                  reason: "cross_executor",
                });
              }
            }
            const nativeSessions = curAgent.nativeRef
              ? upsertAgentNativeSession(curAgent.nativeSessions, {
                  executor: curAgent.nativeRef.executor,
                  nativeId: curAgent.nativeRef.nativeId,
                  ...(curAgent.poolLease?.targetKey ? { authTargetKey: curAgent.poolLease.targetKey } : {}),
                  lastSyncedTurnIndex:
                    curAgent.nativeSessions?.find(
                      (s) => s.executor === curAgent.nativeRef?.executor && s.nativeId === curAgent.nativeRef?.nativeId,
                    )?.lastSyncedTurnIndex ?? 0,
                  lastSyncedTurnId:
                    curAgent.nativeSessions?.find(
                      (s) => s.executor === curAgent.nativeRef?.executor && s.nativeId === curAgent.nativeRef?.nativeId,
                    )?.lastSyncedTurnId ?? null,
                  resumable: true,
                  updatedAt: this.now(),
                })
              : curAgent.nativeSessions;
            this.updateAgent(
              agentId,
              {
                pendingExecutorSwitch: null,
                ...(convertedDeferredFork ? { forkMode: "context_carry" } : {}),
                ...(nativeSessions ? { nativeSessions } : {}),
              },
              { touchUpdatedAt: false },
            );
          }
          if (markStarted) this.scheduling?.started(active.turn.id);
        });
      }
    } catch (err) {
      if (this.closing || r.turn !== active) return;
      active.protectedInput?.failed();
      active.guideCorrection?.guard.failed();
      this.handleActiveTurnError(agentId, r, active, err);
    }
  }

  private resolveRecoveryAction(agentId: string, code: string): ErrorRecoveryAction | null {
    const ag = this.repo.agent(agentId);
    const canCompact = ag ? this.executors.info(ag.executor)?.capabilities.compact === true : false;
    return recoveryActionForErrorCode(code, { canCompact });
  }

  private clearRetryNoticeIfSet(turn: ActiveTurn): void {
    if (!turn.turn.retryNotice) return;
    turn.turn = { ...turn.turn, retryNotice: null };
    this.repo.saveTurn(turn.turn);
  }

  private handleActiveTurnError(agentId: string, r: Run, active: ActiveTurn, err: unknown): void {
    let code: string;
    let message: string;
    let retryable: boolean;
    let detail: string | null = null;
    let nativeCode: string | null = null;
    let retryAfterSec: number | null = null;

    if (err instanceof AgentFailure) {
      code = err.code;
      message = err.message;
      retryable = err.retryable;
      detail = err.detail;
      nativeCode = err.nativeCode;
      retryAfterSec = err.retryAfterSec;
    } else if (err instanceof RuntimeError) {
      code = err.code;
      message = err.message;
      retryable =
        code === "transport_lost" || code === "network_error" || code === "overloaded" || code === "rate_limited";
    } else {
      const unwrapped = unwrapErrorPayload(err);
      message = unwrapped.message || (err instanceof Error ? err.message : String(err));
      const classified = classifyAgentFailure(message, "internal", {
        statusCode: unwrapped.statusCode,
        nativeCode: unwrapped.nativeCode,
      });
      code = classified === "internal" ? "start_failed" : classified;
      retryable = classified === "internal" ? true : isRetryableAgentErrorCode(classified);
      detail = unwrapped.detail;
      nativeCode = unwrapped.nativeCode ?? (unwrapped.statusCode ? `HTTP ${unwrapped.statusCode}` : null);
      retryAfterSec = unwrapped.retryAfterSec;
    }

    if (this.tryFreshSessionFallback(agentId, r, active, code, message)) {
      return;
    }

    const poolFailover = this.tryPoolAccountFailover(agentId, r, active, code, message, retryAfterSec);
    if (poolFailover.handled) {
      return;
    }
    if (poolFailover.exhaustedMessage) {
      message = poolFailover.exhaustedMessage;
      retryable = false;
      if (poolFailover.exhaustedRetryAfterSec !== undefined) {
        retryAfterSec = poolFailover.exhaustedRetryAfterSec;
      }
    }

    if (shouldRecycleSessionOnError(code)) {
      this.recycleSession(agentId, r);
    }
    if (isAccountRecoveryErrorCode(code)) {
      this.noteAuthFailure(agentId);
    }
    if (code === "auth_required") {
      this.handleRuntimeAuthRequired(agentId, message);
    }
    const recoveryAction = this.resolveRecoveryAction(agentId, code);
    active.hasErrorItem = true;
    this.repo.write(() => {
      this.addItem(agentId, {
        kind: "error",
        code,
        message,
        retryable,
        ...(recoveryAction ? { recoveryAction } : {}),
        ...(detail ? { detail } : {}),
        ...(nativeCode ? { nativeCode } : {}),
        ...(retryAfterSec !== null ? { retryAfterSec } : {}),
      });
      this.endTurn(
        agentId,
        code === "transport_lost" && active.dispatched ? "unknown" : "failed",
        message,
        code === "transport_lost" ? "transport_lost" : undefined,
      );
    });
  }

  enqueueDelegationUpdates(agentId: string, updates: DelegationUpdates) {
    const tail = this.repo.pendingFollowUps(agentId).at(-1);
    if (tail?.delegationUpdates && !this.steeringFollowUps.has(tail.id)) {
      const byId = new Map([...tail.delegationUpdates, ...updates].map((entry) => [entry.assignmentId, entry]));
      const combined = [...byId.values()];
      this.saveFollowUp(tail, { text: delegationMessage(combined), delegationUpdates: combined });
      return { itemId: tail.id, updated: true };
    }
    const itemId = this.enqueue(agentId, { text: delegationMessage(updates), mentions: [] }, updates);
    return { itemId, updated: false };
  }

  enqueue(agentId: string, input: TurnInput, delegationUpdates?: DelegationUpdates) {
    const r = this.run(agentId);
    const active = r.turn;
    const afterTurnIdBase = active?.turn.id ?? (r.compacting ? r.compactingTurnId : null);
    if (!afterTurnIdBase) throw new RuntimeError("not_running", "Agent is not currently running");
    if (active?.stopTimer) throw new RuntimeError("busy", "Agent is stopping");
    const agent = this.agent(agentId);
    const attachmentRefs = this.validateAttachments(agent.workspaceId, agent.executor, input.attachments);
    if (attachmentRefs?.length && this.attachments) {
      this.attachments.bindToAgent(agent.workspaceId, agentId, attachmentRefs);
    }
    const pending = this.repo.pendingFollowUps(agentId);
    const body = {
      kind: "follow_up" as const,
      text: input.text,
      mentions: input.mentions,
      ...(delegationUpdates ? { delegationUpdates } : {}),
      ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
      position: (pending.at(-1)?.position ?? -1) + 1,
      revision: 0,
      status: "pending" as const,
      afterTurnId: pending[0]?.afterTurnId === null ? null : afterTurnIdBase,
      admittedTurnId: null,
    };
    return (active ? this.addItem(agentId, body, active) : this.appendItemToTurn(agentId, afterTurnIdBase, body)).id;
  }

  enqueueCompact(agentId: string, instructions?: string): { followUpId: string; updated: boolean } {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (!this.isCompactSupported(agent)) {
      throw new RuntimeError("unsupported", "This Agent does not support context compaction");
    }
    const r = this.run(agentId);
    const active = r.turn;
    if (!active) throw new RuntimeError("not_running", "Agent is not currently running");
    if (active.stopTimer || active.stopping) throw new RuntimeError("busy", "Agent is stopping");
    const trimmed = instructions?.trim() ?? "";
    const pending = this.repo.pendingFollowUps(agentId);
    const last = pending.at(-1);
    const desiredAfterTurnId = pending[0]?.afterTurnId === null ? null : active.turn.id;
    if (last?.action === "compact") {
      if (last.text !== trimmed || last.afterTurnId !== desiredAfterTurnId) {
        this.saveFollowUp(last, { text: trimmed, afterTurnId: desiredAfterTurnId });
      }
      return { followUpId: last.id, updated: true };
    }
    const item = this.addItem(
      agentId,
      {
        kind: "follow_up",
        action: "compact",
        text: trimmed,
        mentions: [],
        position: (last?.position ?? -1) + 1,
        revision: 0,
        status: "pending",
        afterTurnId: desiredAfterTurnId,
        admittedTurnId: null,
      },
      active,
    );
    return { followUpId: item.id, updated: false };
  }

  private saveFollowUp(item: ItemOf<"follow_up">, patch: Partial<ItemOf<"follow_up">>) {
    this.repo.saveItem({ ...item, ...patch, revision: item.revision + 1 });
  }

  updateFollowUp(cmd: CommandOf<"agent.followUp.edit" | "agent.followUp.move" | "agent.followUp.withdraw">) {
    const agent = this.agent(cmd.agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (this.steeringFollowUps.has(cmd.itemId)) {
      throw new RuntimeError("busy", "This queued follow-up is currently being injected into the active turn");
    }
    const pending = this.repo.pendingFollowUps(cmd.agentId);
    const index = pending.findIndex((i) => i.id === cmd.itemId);
    const item = pending[index];
    if (!item) throw new RuntimeError("follow_up_gone", "This queued follow-up has already been processed");
    if (cmd.type === "agent.followUp.withdraw") {
      this.saveFollowUp(item, { status: "withdrawn", afterTurnId: null });
    } else if (cmd.type === "agent.followUp.edit") {
      if (item.revision !== cmd.revision) {
        throw new RuntimeError("follow_up_changed", "This queued follow-up was modified; review and retry");
      }
      if (item.action === "compact") {
        this.saveFollowUp(item, {
          text: cmd.text.trim(),
          mentions: [],
        });
      } else {
        const nextAttachments =
          cmd.attachments !== undefined
            ? this.validateAttachments(agent.workspaceId, agent.executor, cmd.attachments)
            : item.attachments;
        if (!cmd.text.trim() && !(nextAttachments && nextAttachments.length > 0)) {
          throw new RuntimeError("invalid", "Enter message text or attach at least one file");
        }
        if (nextAttachments?.length && this.attachments) {
          this.attachments.bindToAgent(agent.workspaceId, agent.id, nextAttachments);
        }
        this.saveFollowUp(item, {
          text: cmd.text,
          mentions: cmd.mentions,
          delegationUpdates: undefined,
          ...(cmd.attachments !== undefined ? { attachments: nextAttachments ?? [] } : {}),
        });
      }
    } else {
      if (cmd.relativeToId === item.id) return;
      pending.splice(index, 1);
      const target = pending.findIndex((entry) => entry.id === cmd.relativeToId);
      if (target < 0) throw new RuntimeError("follow_up_changed", "Queue has changed; review and retry");
      pending.splice(target + Number(cmd.side === "after"), 0, item);
      pending.forEach((entry, position) => {
        if (entry.position !== position) this.saveFollowUp(entry, { position });
      });
    }
  }

  pauseFollowUps(agentId: string, paused: boolean) {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    const pending = this.repo.pendingFollowUps(agentId);
    if (pending.length === 0) return;
    if (paused) {
      for (const item of pending) {
        if (item.afterTurnId !== null) this.saveFollowUp(item, { afterTurnId: null });
      }
      return;
    }
    const r = this.run(agentId);
    const active = r.turn;
    const afterTurnIdBase = active?.turn.id ?? (r.compacting ? r.compactingTurnId : null);
    if (!afterTurnIdBase)
      throw new RuntimeError("not_running", "Agent is not currently running; resume the queue to continue sending");
    if (active?.stopTimer) throw new RuntimeError("busy", "Agent is stopping");
    for (const item of pending) {
      if (item.afterTurnId !== afterTurnIdBase) this.saveFollowUp(item, { afterTurnId: afterTurnIdBase });
    }
  }

  async steerFollowUp(
    agentId: string,
    itemId: string,
    revision: number,
    options?: { interruptIfUnsupported?: boolean | undefined },
  ): Promise<{ turnId: string } | null> {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (this.steeringFollowUps.has(itemId)) {
      throw new RuntimeError("busy", "This queued follow-up is currently being injected into the active turn");
    }
    const r = this.run(agentId);
    const active = r.turn;
    const session = r.session;
    const canNativeSteer = Boolean(active?.dispatched && session?.steer && !active.stopTimer && !active.stopping);
    if (!canNativeSteer && !options?.interruptIfUnsupported) {
      if (!active?.dispatched || !session) throw new RuntimeError("not_running", "Agent is not currently running");
      if (active.stopTimer || active.stopping) throw new RuntimeError("busy", "Agent is stopping");
      if (!session.steer) throw new RuntimeError("unsupported", "This Agent does not support mid-turn steering");
    }
    const item = this.repo.pendingFollowUps(agentId).find((entry) => entry.id === itemId);
    if (!item) throw new RuntimeError("follow_up_gone", "This queued follow-up has already been processed");
    if (item.revision !== revision) {
      throw new RuntimeError("follow_up_changed", "This queued follow-up was modified; review and retry");
    }
    if (item.action === "compact") {
      throw new RuntimeError("unsupported", "Context compaction runs after the current turn finishes");
    }
    const attachmentRefs = this.validateAttachments(agent.workspaceId, agent.executor, item.attachments);

    if (!canNativeSteer && options?.interruptIfUnsupported) {
      if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
      if (active) {
        if (active.stopTimer || active.stopping) throw new RuntimeError("busy", "Agent is stopping");
        const execInfo = this.executors.info(agent.executor);
        if (active.dispatched && session && execInfo && !execInfo.capabilities.cancel) {
          throw new RuntimeError("unsupported", "This Agent cannot be interrupted to send immediately");
        }
      }
      this.steeringFollowUps.add(itemId);
      try {
        if (active) {
          await this.stop(agentId, active.turn.id);
          await this.waitForTurnSettled(agentId, this.stopTimeoutMs + 1000);
          if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
          if (this.isActive(agentId)) {
            throw new RuntimeError("busy", "Previous turn did not stop in time; queued message kept");
          }
          const stoppedTurn = this.repo.turns(agentId).find((t) => t.id === active.turn.id);
          if (stoppedTurn?.status === "unknown") {
            throw new RuntimeError("busy", "Previous turn stop was not confirmed; queued message kept");
          }
        }
        const pending = this.repo.pendingFollowUps(agentId);
        const idx = pending.findIndex((entry) => entry.id === itemId);
        const current = idx >= 0 ? pending[idx] : undefined;
        if (!current) throw new RuntimeError("follow_up_gone", "This queued follow-up has already been processed");
        if (current.revision !== revision) {
          throw new RuntimeError("follow_up_changed", "This queued follow-up was modified; review and retry");
        }
        const ordered = idx === 0 ? pending : [current, ...pending.slice(0, idx), ...pending.slice(idx + 1)];
        const turn = this.repo.write(() => this.admitFollowUp(agentId, ordered));
        return { turnId: turn.id };
      } catch (err) {
        if (active && r.turn !== active) {
          this.repo.write(() => {
            const current = this.repo.pendingFollowUps(agentId).find((entry) => entry.id === itemId);
            if (current && current.afterTurnId === active.turn.id) {
              this.saveFollowUp(current, { afterTurnId: null });
            }
          });
        }
        throw err;
      } finally {
        this.steeringFollowUps.delete(itemId);
      }
    }

    if (!active || !session || typeof session.steer !== "function") {
      throw new RuntimeError("not_running", "Agent is not currently running");
    }
    const activeTurn = active;
    const activeSession = session;
    const steerFn = session.steer.bind(session);
    const resolvedAttachments = await this.resolveAttachmentsFor(agentId, attachmentRefs);
    if (this.closing || r.turn !== activeTurn || r.session !== activeSession || activeTurn.stopTimer) {
      throw new RuntimeError("not_running", "Agent is not currently running");
    }
    this.steeringFollowUps.add(itemId);
    try {
      await steerFn({
        text: item.delegationUpdates ? delegationPrompt(item.text) : item.text,
        mentions: item.mentions,
        ...(resolvedAttachments?.length ? { attachments: resolvedAttachments } : {}),
      });
    } catch (err) {
      if (r.turn !== activeTurn) {
        this.repo.write(() => {
          const current = this.repo.pendingFollowUps(agentId).find((entry) => entry.id === itemId);
          if (current && current.afterTurnId === activeTurn.turn.id) {
            this.saveFollowUp(current, { afterTurnId: null });
          }
        });
      }
      throw err;
    } finally {
      this.steeringFollowUps.delete(itemId);
    }
    this.repo.write(() => {
      const current = this.repo.pendingFollowUps(agentId).find((entry) => entry.id === itemId);
      if (current) {
        this.saveFollowUp(current, { status: "admitted", afterTurnId: null, admittedTurnId: activeTurn.turn.id });
      }
      if (attachmentRefs?.length) this.attachments?.bindToAgent(agent.workspaceId, agentId, attachmentRefs);
      if (r.turn === activeTurn) {
        this.addItem(
          agentId,
          {
            kind: "user_message",
            text: item.text,
            mentions: item.mentions,
            ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
          },
          activeTurn,
        );
      } else {
        const nextOrder =
          this.repo.itemsForTurns(agentId, [activeTurn.turn.id], false).reduce((max, i) => Math.max(max, i.order), -1) +
          1;
        this.repo.saveItem({
          id: newId("i"),
          agentId,
          turnId: activeTurn.turn.id,
          order: nextOrder,
          createdAt: this.now(),
          kind: "user_message",
          text: item.text,
          mentions: item.mentions,
          ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
        });
      }
    });
    return null;
  }

  continueFollowUps(agentId: string, itemId: string) {
    if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
    if (this.isActive(agentId)) throw new RuntimeError("busy", "Agent is currently running");
    if (this.steeringFollowUps.has(itemId))
      throw new RuntimeError("busy", "This queued follow-up is currently being injected into the active turn");
    const pending = this.repo.pendingFollowUps(agentId);
    const idx = pending.findIndex((entry) => entry.id === itemId);
    const target = idx >= 0 ? pending[idx] : undefined;
    if (!target) throw new RuntimeError("follow_up_changed", "Queue has changed; review before continuing");
    if (target.action === "compact") {
      throw new RuntimeError("invalid_request", "Queued compaction must continue through continueCompactFollowUp");
    }
    const ordered = idx === 0 ? pending : [target, ...pending.slice(0, idx), ...pending.slice(idx + 1)];
    return this.admitFollowUp(agentId, ordered);
  }

  private admitFollowUp(agentId: string, pending: ItemOf<"follow_up">[]) {
    const first = pending[0];
    if (!first) throw new RuntimeError("follow_up_gone", "No pending queued follow-ups");
    try {
      this.agentHooks?.onTurnStarted?.(agentId);
    } catch (err) {
      console.error("[host] onTurnStarted hook error:", err);
    }
    const turn = this.admitTurn(
      agentId,
      {
        text: first.text,
        mentions: first.mentions,
        ...(first.attachments?.length ? { attachments: first.attachments } : {}),
      },
      first.delegationUpdates ? { origin: "orchestration" } : undefined,
    );
    this.saveFollowUp(first, { status: "admitted", afterTurnId: null, admittedTurnId: turn.id });
    for (const item of pending.slice(1)) this.saveFollowUp(item, { afterTurnId: turn.id });
    return turn;
  }

  async steer(
    agentId: string,
    input: TurnInput,
    options?: { protectedInput?: TurnStartMeta["protectedInput"]; verify?: () => void; expectedTurnId?: string },
  ) {
    const { protectedInput, verify } = options ?? {};
    const r = this.run(agentId);
    const active = r.turn;
    if (!active) throw new RuntimeError("not_running", "Agent is not currently running");
    const initialSession = r.session;
    const preparingGuide =
      !!protectedInput?.guideRunId &&
      active.protectedInput?.guideRunId === protectedInput.guideRunId &&
      !active.dispatched;
    if (!preparingGuide && (!active.dispatched || !initialSession))
      throw new RuntimeError("not_running", "Agent is not currently running");
    if (options?.expectedTurnId && active.turn.id !== options.expectedTurnId)
      throw new RuntimeError("live_task_changed", "This task has moved to another turn.");
    if (active.stopTimer) throw new RuntimeError("busy", "Agent is stopping");
    if (!preparingGuide && !initialSession?.steer)
      throw new RuntimeError("unsupported", "This Agent does not support mid-turn steering");
    const agent = this.agent(agentId);
    const attachmentRefs = this.validateAttachments(agent.workspaceId, agent.executor, input.attachments);
    const resolving = protectedInput ? performance.now() : 0;
    const resolvedAttachments = await this.resolveAttachmentsFor(agentId, attachmentRefs);
    protectedInput?.timing?.("attachmentResolve", performance.now() - resolving);
    const join = preparingGuide && this.canJoinGuide(active, protectedInput?.guideRunId);
    // Native dispatch can win the race while the new frame is being
    // prepared. Keep that frame and wait for the original native turn ID.
    if (protectedInput?.admission) {
      let { waitMs } = protectedInput.admission;
      if (!join && active.protectedInput && !active.nativeDelivered) {
        protectedInput.verify();
        const start = performance.now();
        await this.prepareLiveSteer(agentId, protectedInput.admission.signal);
        waitMs += performance.now() - start;
      }
      protectedInput.timing?.("steerWait", waitMs);
    }
    const session = r.session;
    if (this.closing || r.turn !== active || (!preparingGuide && session !== initialSession) || active.stopTimer) {
      throw new RuntimeError("not_running", "Agent is not currently running");
    }
    protectedInput?.verify();
    verify?.();
    // Commit each instruction separately, even if they share one native send.
    const recordInput = () =>
      this.repo.write(() => {
        if (attachmentRefs?.length) this.attachments?.bindToAgent(agent.workspaceId, agentId, attachmentRefs);
        return this.addItem(
          agentId,
          {
            kind: "user_message",
            ...(protectedInput ? { computerLiveInput: true } : {}),
            text: input.text,
            mentions: input.mentions,
            ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
          },
          active,
        );
      });
    if (join && protectedInput) {
      const image = resolvedAttachments?.[0];
      if (!image || image.kind !== "image" || resolvedAttachments?.length !== 1)
        throw new RuntimeError("invalid", "A Live correction requires one protected image");
      active.protectedInput?.verify();
      recordInput();
      active.guideCorrection = { text: input.text, image, guard: protectedInput };
      return { agentId, turnId: active.turn.id };
    }
    if (!active.dispatched || !session) throw new RuntimeError("not_running", "Agent is not currently running");
    if (!session.steer) throw new RuntimeError("unsupported", "This Agent does not support mid-turn steering");
    const itemId = recordInput().id;
    // Register before steer(), as an adapter may emit output before its ACK.
    // Only the latest accepted steer and newer pending ones need to stay alive.
    const sentAt = protectedInput ? performance.now() : 0;
    if (protectedInput) {
      active.liveSteers ??= [];
      active.liveSteers.push({ itemId, guard: protectedInput, sentAt });
    }
    try {
      await session.steer(
        {
          text: protectedInput ? `${input.text}\n\n${protectedInput.context}` : input.text,
          mentions: input.mentions,
          ...(resolvedAttachments?.length ? { attachments: resolvedAttachments } : {}),
        },
        protectedInput ? { inputItemId: itemId } : undefined,
      );
      if (protectedInput && active.liveSteers) {
        const index = active.liveSteers.findIndex((entry) => entry.itemId === itemId);
        if (index > 0) active.liveSteers.splice(0, index);
        protectedInput.timing?.("nativeSteer", performance.now() - sentAt);
        const steer = active.liveSteers.at(-1);
        protectedInput.sent(
          session.expectsSteerEcho === true && (steer?.itemId !== itemId || steer.echoedAt === undefined),
        );
        return { agentId, turnId: active.turn.id, itemId };
      }
    } catch (err) {
      if (protectedInput && active.liveSteers) {
        const index = active.liveSteers.findIndex((entry) => entry.itemId === itemId);
        if (index >= 0) active.liveSteers.splice(index, 1);
        protectedInput.failed();
      }
      if (!this.closing && r.turn === active) {
        const msg = err instanceof Error ? err.message : String(err);
        this.repo.write(() =>
          this.addItem(agentId, { kind: "note", text: `Steering instruction could not be delivered: ${msg}` }, active),
        );
      }
      throw err;
    }
  }

  /**
   * Heals stale SQLite running state (e.g. a leftover `running` turn, open request, or active Agent state
   * when no in-memory turn or session launch is active). Returns true when stale state was reconciled.
   */
  reconcileStaleRunning(agentId: string, reason = "Stopped"): boolean {
    const r = this.runs.get(agentId);
    if (r?.turn || r?.starting || this.subagentByChildId.get(agentId)?.turn) return false;
    const agent = this.repo.agent(agentId);
    if (!agent) return false;
    const staleTurns = this.repo.runningTurns().filter((t) => t.agentId === agentId);
    const openRequests = this.repo.openRequests(agentId);
    const activeState = isActiveAgentState(agent.state);
    if (staleTurns.length === 0 && openRequests.length === 0 && !activeState) return false;
    const at = this.now();
    this.repo.write(() => {
      for (const req of openRequests) {
        if ((req.kind === "permission_request" || req.kind === "question") && req.status === "pending") {
          this.repo.saveItem({ ...req, status: "expired" });
        }
      }
      for (const t of staleTurns) {
        const turnItems = this.repo.itemsForTurns(agentId, [t.id], false);
        for (const item of turnItems) {
          if ((item.kind === "agent_message" || item.kind === "reasoning") && item.streaming) {
            this.repo.saveItem({ ...item, streaming: false });
          }
          if (item.kind === "tool_call" && item.status === "running") {
            this.repo.saveItem({ ...item, status: "failed", completedAt: at });
          }
          if (item.kind === "subagent" && item.status === "running") {
            this.repo.saveItem({ ...item, status: "interrupted" });
          }
          if ((item.kind === "permission_request" || item.kind === "question") && item.status === "pending") {
            this.repo.saveItem({ ...item, status: "expired" });
          }
        }
        const finished: Turn = {
          ...t,
          status: "interrupted",
          endedAt: at,
          message: reason,
          interruptionKind: reason.startsWith("Stopped before archiving") ? "archive" : "user_stop",
        };
        this.repo.saveTurn(finished);
        this.scheduling?.finish(finished);
      }
      const nextState = staleTurns.length > 0 ? "interrupted" : activeState ? "idle" : agent.state;
      const nextAttention = agent.attention === "approval" || agent.attention === "question" ? null : agent.attention;
      if (agent.state !== nextState || agent.attention !== nextAttention) {
        this.updateAgent(agentId, { state: nextState, attention: nextAttention });
      }
    });
    return true;
  }

  /**
   * Stops any active execution, starting session, or stale running DB state for an Agent prior to archiving,
   * and closes its native session. Returns true when active work was stopped or settled.
   */
  async stopForArchive(agentId: string, options?: { graceMs?: number }): Promise<boolean> {
    const agent = this.repo.agent(agentId);
    if (!agent) return false;
    if (isNativeSubagent(agent)) {
      return this.reconcileStaleRunning(agentId, "Stopped before archiving");
    }
    const r = this.runs.get(agentId);
    const graceMs = Math.min(this.stopTimeoutMs, options?.graceMs ?? 1_500);
    if (r?.turn) {
      const active = r.turn;
      const settled = this.waitForTurnSettled(agentId, graceMs);
      await this.stop(agentId, undefined, { forceOnCancelError: true }).catch(() => {});
      if (r.turn === active) {
        await settled;
      }
      if (r.turn === active) {
        if (active.stopTimer) {
          clearTimeout(active.stopTimer);
          active.stopTimer = null;
        }
        const session = r.session;
        r.session = null;
        r.sessionExecutor = null;
        r.sessionAuthFingerprint = null;
        r.sessionAdoptionFingerprint = null;
        void this.closeSessionRef(agentId, session);
        this.repo.write(() =>
          this.endTurn(
            agentId,
            "unknown",
            "Agent did not confirm stop before archiving; outcome of this turn is unknown",
            "archive",
          ),
        );
      }
      this.closeIdle(agentId);
      return true;
    }
    if (r?.starting) {
      await Promise.race([
        r.starting.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
      this.reconcileStaleRunning(agentId, "Stopped before archiving");
      this.closeIdle(agentId);
      return true;
    }
    const reconciled = this.reconcileStaleRunning(agentId, "Stopped before archiving");
    this.closeIdle(agentId);
    return reconciled;
  }

  async stop(agentId: string, expectedTurnId?: string, options?: { forceOnCancelError?: boolean }) {
    const r = this.run(agentId);
    const active = r.turn;
    if (!active) {
      if (!expectedTurnId && this.reconcileStaleRunning(agentId, "Stopped")) return;
      throw new RuntimeError("not_running", "Agent is not currently running");
    }
    if (expectedTurnId && active.turn.id !== expectedTurnId) {
      throw new RuntimeError("run_conflict", "Original turn has already ended");
    }
    if (active.stopping || active.stopTimer) return;
    active.stopping = true;
    active.liveAdmission?.abort();
    const session = r.session;
    if (!session || !active.dispatched) {
      this.repo.write(() => {
        this.endTurn(agentId, "interrupted", "Stopped", "user_stop");
      });
      return;
    }
    active.stopTimer = setTimeout(() => {
      if (r.turn !== active) return;
      r.session = null;
      r.sessionExecutor = null;
      r.sessionAuthFingerprint = null;
      r.sessionAdoptionFingerprint = null;
      r.sessionPermissionMode = null;
      r.pendingPermissionMode = null;
      r.permissionModeDirty = false;
      void this.closeSessionRef(agentId, session);
      this.repo.write(() =>
        this.endTurn(agentId, "unknown", "Agent did not confirm stop; outcome of this turn is unknown", "user_stop"),
      );
    }, this.stopTimeoutMs);
    try {
      await session.cancel();
    } catch (err) {
      if (active.stopTimer) {
        clearTimeout(active.stopTimer);
        active.stopTimer = null;
      }
      const errCode = err instanceof RuntimeError || err instanceof AgentFailure ? err.code : null;
      if (r.turn === active && (options?.forceOnCancelError || errCode === "transport_lost")) {
        r.session = null;
        r.sessionExecutor = null;
        r.sessionAuthFingerprint = null;
        r.sessionAdoptionFingerprint = null;
        r.sessionPermissionMode = null;
        r.pendingPermissionMode = null;
        r.permissionModeDirty = false;
        void this.closeSessionRef(agentId, session);
        this.repo.write(() =>
          this.endTurn(
            agentId,
            "unknown",
            err instanceof Error
              ? `Failed to stop native session; disconnected forcefully: ${err.message}`
              : "Failed to stop native session; disconnected forcefully",
            "user_stop",
          ),
        );
        if (options?.forceOnCancelError) return;
      }
      // A rejected interrupt left the same native turn running. Allow another explicit
      // stop or goal operation instead of permanently reporting a stop in progress.
      if (r.turn === active) active.stopping = false;
      throw err;
    }
  }

  async compact(agentId: string, instructions?: string): Promise<Record<string, string>> {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (!this.isCompactSupported(agent)) {
      throw new RuntimeError("unsupported", "This Agent does not support context compaction");
    }
    const r = this.run(agentId);
    if (r.turn) {
      const { followUpId } = this.repo.write(() => this.enqueueCompact(agentId, instructions));
      return { queued: "true", followUpId };
    }
    if (r.compacting || this.isActive(agentId)) {
      throw new RuntimeError("busy", "Context compaction is already in progress");
    }
    const lastTurn = this.repo.latestTurn(agentId);
    if (!lastTurn || lastTurn.index <= 0) {
      throw new RuntimeError("invalid_request", "No conversation history to compact yet");
    }
    r.compacting = true;
    r.compactingTurnId = lastTurn.id;
    this.repo.write(() => this.updateAgent(agentId, { compacting: true }, { touchUpdatedAt: false }));
    let succeeded = false;
    try {
      const receipt = await this.executeCompactSession(agentId, lastTurn.id, instructions);
      succeeded = true;
      return receipt;
    } finally {
      r.compacting = false;
      r.compactingTurnId = null;
      this.repo.write(() => {
        if (this.repo.agent(agentId)?.compacting) {
          this.updateAgent(agentId, { compacting: false }, { touchUpdatedAt: false });
        }
        if (!succeeded) {
          for (const item of this.repo.pendingFollowUps(agentId)) {
            if (item.afterTurnId === lastTurn.id) this.saveFollowUp(item, { afterTurnId: null });
          }
        }
      });
      if (succeeded) {
        this.drainPostCompactQueue(agentId, lastTurn.id);
      } else {
        this.touchIdle(agentId);
      }
    }
  }

  async continueCompactFollowUp(agentId: string, itemId: string): Promise<Record<string, string>> {
    if (this.closing || this.draining) throw new RuntimeError("host_closing", "Host is shutting down");
    if (this.isActive(agentId)) throw new RuntimeError("busy", "Agent is currently running");
    if (this.steeringFollowUps.has(itemId)) {
      throw new RuntimeError("busy", "This queued follow-up is currently being processed");
    }
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (!this.isCompactSupported(agent)) {
      throw new RuntimeError("unsupported", "This Agent does not support context compaction");
    }
    const lastTurn = this.repo.latestTurn(agentId);
    if (!lastTurn || lastTurn.index <= 0) {
      throw new RuntimeError("invalid_request", "No conversation history to compact yet");
    }
    const r = this.run(agentId);
    let instructions: string | undefined;
    this.repo.write(() => {
      const pending = this.repo.pendingFollowUps(agentId);
      const idx = pending.findIndex((entry) => entry.id === itemId);
      const target = idx >= 0 ? pending[idx] : undefined;
      if (!target || target.action !== "compact") {
        throw new RuntimeError("follow_up_changed", "Queue has changed; review before continuing");
      }
      instructions = target.text.trim() || undefined;
      const ordered = idx === 0 ? pending : [target, ...pending.slice(0, idx), ...pending.slice(idx + 1)];
      this.saveFollowUp(target, { status: "admitted", afterTurnId: null, admittedTurnId: lastTurn.id });
      for (const item of ordered.slice(1)) {
        this.saveFollowUp(item, { afterTurnId: lastTurn.id });
      }
      this.updateAgent(agentId, { compacting: true }, { touchUpdatedAt: false });
      r.compacting = true;
      r.compactingTurnId = lastTurn.id;
    });
    let succeeded = false;
    try {
      const receipt = await this.executeCompactSession(agentId, lastTurn.id, instructions);
      succeeded = true;
      return receipt;
    } finally {
      r.compacting = false;
      r.compactingTurnId = null;
      this.repo.write(() => {
        if (this.repo.agent(agentId)?.compacting) {
          this.updateAgent(agentId, { compacting: false }, { touchUpdatedAt: false });
        }
        if (!succeeded) {
          for (const item of this.repo.pendingFollowUps(agentId)) {
            if (item.afterTurnId === lastTurn.id) this.saveFollowUp(item, { afterTurnId: null });
          }
        }
      });
      if (succeeded) {
        this.drainPostCompactQueue(agentId, lastTurn.id);
      } else {
        this.touchIdle(agentId);
      }
    }
  }

  private applyCompactionUsage(agentId: string, tokensBefore: number | null, tokensAfter: number | null) {
    const agent = this.agent(agentId);
    const contextWindow = agent.lastContextUsage?.contextWindow ?? agent.usage?.contextWindow ?? null;
    const before =
      tokensBefore !== null && Number.isSafeInteger(tokensBefore) && tokensBefore > 0 ? tokensBefore : null;
    const after = tokensAfter !== null && Number.isSafeInteger(tokensAfter) && tokensAfter >= 0 ? tokensAfter : null;
    const usage = { inputTokens: after ?? 0, outputTokens: 0, contextWindow, updatedAt: this.now() };
    this.updateAgent(
      agentId,
      {
        usage: after === null ? null : usage,
        lastContextUsage: {
          ...usage,
          contextTokens: after,
          compaction: { tokensBefore: before },
          breakdownAvailable: false,
        },
      },
      { touchUpdatedAt: false },
    );
  }

  private async executeCompactSession(
    agentId: string,
    afterTurnId: string,
    instructions?: string,
  ): Promise<Record<string, string>> {
    const r = this.run(agentId);
    let resolveWaiter!: () => void;
    const waiterDone = new Promise<void>((resolve) => {
      resolveWaiter = resolve;
    });
    const waiter = {
      settled: false,
      result: null as { summary: string | null; tokensBefore: number | null; tokensAfter: number | null } | null,
      resolve: resolveWaiter,
    };
    r.compactWaiter = waiter;
    try {
      const session = await this.ensureSession(agentId);
      if (!session.compact) throw new RuntimeError("unsupported", "This Agent does not support context compaction");
      await session.compact(instructions);
      if (!waiter.settled) {
        await Promise.race([
          waiterDone,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_500);
            timer.unref?.();
          }),
        ]);
      }
      if (!waiter.settled) {
        const trimmed = instructions?.trim() || null;
        const text = trimmed ? `Context compacted: ${trimmed}` : "Context compacted";
        this.repo.write(() => {
          const latest = this.repo.latestTurn(agentId);
          const targetTurnId = latest?.id ?? afterTurnId;
          this.appendItemToTurn(agentId, targetTurnId, { kind: "note", text });
          this.applyCompactionUsage(agentId, null, null);
        });
        waiter.settled = true;
        waiter.result = { summary: trimmed, tokensBefore: null, tokensAfter: null };
      }
      const ev = waiter.result;
      const receipt: Record<string, string> = { compacted: "true" };
      if (ev?.tokensBefore !== null && ev?.tokensBefore !== undefined) {
        receipt.tokensBefore = String(ev.tokensBefore);
      }
      if (ev?.tokensAfter !== null && ev?.tokensAfter !== undefined) {
        receipt.tokensAfter = String(ev.tokensAfter);
      }
      if (ev?.summary) {
        receipt.summary = ev.summary.slice(0, 300);
      }
      return receipt;
    } finally {
      if (r.compactWaiter === waiter) r.compactWaiter = null;
    }
  }

  private async runQueuedCompact(agentId: string, afterTurnId: string, initialInstructions?: string): Promise<void> {
    const r = this.run(agentId);
    let curInstructions = initialInstructions;
    let succeeded = false;
    try {
      while (true) {
        await this.executeCompactSession(agentId, afterTurnId, curInstructions);
        if (this.draining || this.closing) {
          succeeded = true;
          return;
        }
        const pending = this.repo
          .pendingFollowUps(agentId)
          .filter((item) => item.afterTurnId === afterTurnId && !this.steeringFollowUps.has(item.id));
        const next = pending[0];
        if (next?.action === "compact") {
          const latestAgent = this.repo.agent(agentId);
          const canContinue =
            latestAgent &&
            !latestAgent.archived &&
            this.isCompactSupported(latestAgent) &&
            (!this.scheduling?.canContinueFollowUp ||
              this.scheduling.canContinueFollowUp(next.id, latestAgent.workspaceId));
          if (canContinue) {
            this.repo.write(() => {
              this.saveFollowUp(next, { status: "admitted", afterTurnId: null, admittedTurnId: afterTurnId });
              this.scheduling?.forgetFollowUp?.(next.id);
            });
            curInstructions = next.text.trim() || undefined;
            continue;
          }
        }
        succeeded = true;
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.repo.write(() => {
        for (const item of this.repo.pendingFollowUps(agentId)) {
          if (item.afterTurnId === afterTurnId) this.saveFollowUp(item, { afterTurnId: null });
        }
        this.appendItemToTurn(agentId, afterTurnId, { kind: "note", text: `Context compaction failed: ${msg}` });
      });
    } finally {
      r.compacting = false;
      r.compactingTurnId = null;
      this.repo.write(() => {
        if (this.repo.agent(agentId)?.compacting) {
          this.updateAgent(agentId, { compacting: false }, { touchUpdatedAt: false });
        }
      });
      if (succeeded) {
        this.drainPostCompactQueue(agentId, afterTurnId);
      } else {
        this.touchIdle(agentId);
      }
    }
  }

  private drainPostCompactQueue(agentId: string, afterTurnId: string): void {
    if (this.draining || this.closing) return;
    const pending = this.repo
      .pendingFollowUps(agentId)
      .filter((item) => item.afterTurnId === afterTurnId && !this.steeringFollowUps.has(item.id));
    const first = pending[0];
    if (!first) {
      this.touchIdle(agentId);
      return;
    }
    const agent = this.repo.agent(agentId);
    if (!agent || agent.archived) {
      this.repo.write(() => {
        for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
      });
      this.touchIdle(agentId);
      return;
    }
    if (first.action === "compact") {
      const canContinue =
        this.isCompactSupported(agent) &&
        (!this.scheduling?.canContinueFollowUp || this.scheduling.canContinueFollowUp(first.id, agent.workspaceId));
      if (!canContinue) {
        this.repo.write(() => {
          for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
        });
        this.touchIdle(agentId);
        return;
      }
      const r = this.run(agentId);
      r.compacting = true;
      r.compactingTurnId = afterTurnId;
      this.repo.write(() => {
        this.saveFollowUp(first, { status: "admitted", afterTurnId: null, admittedTurnId: afterTurnId });
        this.scheduling?.forgetFollowUp?.(first.id);
        this.updateAgent(agentId, { compacting: true }, { touchUpdatedAt: false });
      });
      void this.runQueuedCompact(agentId, afterTurnId, first.text || undefined);
      return;
    }
    this.repo.write(() => {
      if (!this.scheduling) {
        try {
          this.admitFollowUp(agentId, pending);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
          this.appendItemToTurn(agentId, afterTurnId, { kind: "note", text: `Queued follow-ups paused: ${msg}` });
        }
      } else {
        for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
        this.scheduling.continueAfterTurn(agentId, first.id, agent.workspaceId, agent.executor);
      }
    });
  }

  assertGoalAvailable({ agentId, nativeId, action }: CommandOf<"agent.goal">) {
    this.assertOpen();
    const agent = this.agent(agentId);
    const adapter = this.executors.adapter(agent.executor);
    const caps = adapter ? this.executorCapabilities(agent.executor, adapter) : undefined;
    const hasFullGoals = Boolean(caps?.goals);
    const supportsViaState =
      Boolean(caps?.goalState) &&
      action.kind !== "set" &&
      agent.nativeGoal?.nativeId === nativeId &&
      nativeGoalSupportsAction(agent.nativeGoal, action.kind, false);
    if (!adapter || (!hasFullGoals && !supportsViaState))
      throw new RuntimeError("unsupported", "This Agent does not support native goal controls");
    const run = this.run(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (
      run.changingGoal ||
      run.turn?.stopping ||
      run.compacting ||
      agent.pendingExecutorSwitch ||
      agent.pendingNativeFork ||
      (run.turn && !run.turn.dispatched)
    )
      throw new RuntimeError("busy", "Wait for the current session change to finish");
    if ((agent.nativeRef?.nativeId ?? null) !== nativeId || (!nativeId && action.kind !== "set"))
      throw new RuntimeError("invalid", "Native session changed");
    const workspace = this.repo.workspace(agent.workspaceId);
    if (!workspace || workspace.archived || workspace.unavailable)
      throw new RuntimeError("workspace_unavailable", "Workspace is unavailable");
    if (action.kind === "set" && !run.turn && this.repo.pendingCarriedContext(agentId))
      throw new RuntimeError("busy", "Send the pending conversation context before setting a goal");
  }

  async updateGoal(command: CommandOf<"agent.goal">) {
    this.assertGoalAvailable(command);
    const { agentId, nativeId, action } = command;
    const agent = this.agent(agentId);
    const run = this.run(agentId);
    if (action.kind === "set" && !run.turn) throw new RuntimeError("busy", "Native turn ended");
    const activating =
      action.kind === "set" || action.kind === "resume" || (action.kind === "budget" && action.resume === true);
    run.changingGoal = activating ? "activate" : "modify";
    if (activating) {
      run.goalResumeArmedUntil = this.now() + 15_000;
    } else if (action.kind === "pause" || action.kind === "clear") {
      run.goalResumeArmedUntil = undefined;
    }
    try {
      const session = await this.ensureSession(agentId, { forGoal: activating });
      const latest = this.agent(agentId);
      const ref = session.nativeRef();
      if (
        run.session !== session ||
        latest.archived ||
        latest.executor !== agent.executor ||
        run.turn?.stopping ||
        (activating && (session.goalNeedsResume?.() || this.sessionNeedsUpdate(run, latest))) ||
        !ref ||
        ref.executor !== latest.executor ||
        latest.nativeRef?.nativeId !== ref.nativeId ||
        (nativeId && ref.nativeId !== nativeId)
      )
        throw new RuntimeError("busy", "Native session changed");
      if (!session.updateGoal) throw new RuntimeError("unsupported", "Native goals unavailable");
      const goal = await session.updateGoal(action);
      if (
        run.session !== session ||
        session.nativeRef()?.nativeId !== ref.nativeId ||
        this.repo.agent(agentId)?.nativeRef?.nativeId !== ref.nativeId ||
        (goal && goal.nativeId !== ref.nativeId)
      )
        throw new RuntimeError("transport_lost", "Native session changed while updating its goal");
      return { agentId, hasGoal: String(goal !== null) };
    } finally {
      run.changingGoal = undefined;
      this.touchIdle(agentId);
    }
  }

  /** Adopt a native continuation without echoing a user message or sending another prompt. */
  private adoptGoalTurn(agentId: string, nativeTurnId: string) {
    const agent = this.agent(agentId);
    const r = this.run(agentId);
    const last = this.repo.latestTurn(agentId);
    if (last?.nativeTurnId === nativeTurnId && last.executor === agent.executor) return;
    const ref = r.session?.nativeRef();
    const adapter = this.executors.adapter(agent.executor);
    const caps = adapter ? this.executorCapabilities(agent.executor, adapter) : undefined;
    const goalResumeArmed = r.goalResumeArmedUntil !== undefined && r.goalResumeArmedUntil >= this.now();
    const goalContinuationAllowed =
      Boolean(caps?.goals) || Boolean(caps?.goalState && (r.changingGoal === "activate" || goalResumeArmed));
    if (
      agent.archived ||
      this.closing ||
      this.draining ||
      r.compacting ||
      !adapter ||
      !goalContinuationAllowed ||
      !ref ||
      ref.executor !== agent.executor ||
      ref.nativeId !== agent.nativeRef?.nativeId ||
      (r.changingGoal !== "activate" &&
        !goalResumeArmed &&
        (agent.nativeGoal?.status !== "active" || agent.nativeGoal.nativeId !== ref.nativeId)) ||
      r.session?.goalNeedsResume?.() ||
      this.sessionNeedsUpdate(r, agent)
    ) {
      void r.session?.cancel().catch(() => {});
      return;
    }
    r.goalResumeArmedUntil = undefined;
    const turn: Turn = {
      id: newId("t"),
      agentId,
      nativeTurnId,
      index: (last?.index ?? 0) + 1,
      status: "running",
      startedAt: this.now(),
      endedAt: null,
      message: null,
      executor: agent.executor,
      model: agent.model,
    };
    const active: ActiveTurn = {
      turn,
      order: 1,
      keys: new Map(),
      tools: new Map(),
      subagents: new Map(),
      planItemId: null,
      dispatched: true,
      nativeDelivered: true,
      stopTimer: null,
      usage: null,
      checkpoint: this.beginTurnCheckpoint(agentId, agent.workspaceId, turn.id),
    };
    this.repo.write(() => {
      expireMessageQuestions(this.repo, agentId);
      this.repo.saveTurn(turn);
      this.updateAgent(agentId, { state: "running", attention: null });
      this.repo.afterCommit(() => {
        r.turn = active;
        this.touchIdle(agentId);
        this.agentHooks?.onTurnStarted?.(agentId);
      });
    });
  }

  startReview(agentId: string, target: ReviewTarget): Turn {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (this.isActive(agentId))
      throw new RuntimeError("busy", "Agent is running; wait for this turn to finish before starting a review");
    const adapter = this.executors.adapter(agent.executor);
    if (!adapter || !this.executorCapabilities(agent.executor, adapter)?.review) {
      throw new RuntimeError("unsupported", "This Agent does not support native code review");
    }
    const r = this.run(agentId);
    const index = (this.repo.latestTurn(agentId)?.index ?? 0) + 1;
    const turn: Turn = {
      id: newId("t"),
      agentId,
      index,
      status: "running",
      startedAt: this.now(),
      endedAt: null,
      message: null,
      executor: agent.executor,
      model: agent.model,
    };
    const active: ActiveTurn = {
      turn,
      order: 1,
      keys: new Map(),
      tools: new Map(),
      subagents: new Map(),
      planItemId: null,
      dispatched: false,
      stopTimer: null,
      allowArchived: agent.archived,
      usage: null,
      checkpoint: this.beginTurnCheckpoint(agentId, agent.workspaceId, turn.id),
    };
    const displayText =
      target.type === "uncommittedChanges"
        ? "/review"
        : target.type === "baseBranch"
          ? `/review base ${target.branch}`
          : target.type === "commit"
            ? `/review commit ${target.sha}`
            : `/review ${target.instructions}`;
    this.repo.write(() => {
      expireMessageQuestions(this.repo, agentId);
      this.repo.saveTurn(turn);
      this.repo.saveItem({
        id: newId("i"),
        agentId,
        turnId: turn.id,
        order: 0,
        createdAt: this.now(),
        kind: "user_message",
        text: displayText,
        mentions: [{ kind: "command", ref: "review", label: "review" }],
      });
      this.updateAgent(agentId, { state: "running", attention: null });
      this.repo.afterCommit(() => {
        r.turn = active;
        this.touchIdle(agentId);
        queueMicrotask(() => void this.deliverReview(agentId, active, target));
      });
    });
    return turn;
  }

  private async deliverReview(agentId: string, active: ActiveTurn, target: ReviewTarget) {
    const r = this.run(agentId);
    if (this.closing || this.draining || r.turn !== active) return;
    try {
      let session = await this.ensureSession(agentId);
      if (this.repo.agent(agentId)?.archived) {
        this.closeIdle(agentId);
        return;
      }
      if (this.closing || this.draining || r.turn !== active || r.session !== session) return;
      while (this.sessionNeedsUpdate(r, this.agent(agentId))) {
        session = await this.ensureSession(agentId);
        if (this.repo.agent(agentId)?.archived) {
          this.closeIdle(agentId);
          return;
        }
        if (this.closing || this.draining || r.turn !== active || r.session !== session) return;
      }
      if (active.stopTimer) return;
      if (!session.review) throw new RuntimeError("unsupported", "This Agent does not support native code review");
      active.dispatched = true;
      await session.review(target);
      if (r.turn === active && r.session === session) {
        active.nativeDelivered = true;
      }
    } catch (err) {
      if (this.closing || r.turn !== active) return;
      this.handleActiveTurnError(agentId, r, active, err);
    }
  }

  async resetNativeSession(agentId: string): Promise<void> {
    if (this.isActive(agentId)) throw new RuntimeError("busy", "Stop the active turn before resetting the session");
    const prevRef = this.agent(agentId).nativeRef;
    const r = this.runs.get(agentId);
    const prev = r?.session ?? null;
    if (r) {
      if (this.hasActiveSubagents(r)) {
        this.repo.write(() => this.finalizeOpenSubagents(agentId, "interrupted", true));
      }
      for (const sub of r.subagents.values()) this.subagentByChildId.delete(sub.childAgentId);
      r.subagents.clear();
      if (r.idleTimer) {
        clearTimeout(r.idleTimer);
        r.idleTimer = null;
      }
      r.session = null;
      r.sessionExecutor = null;
      r.sessionAuthFingerprint = null;
      r.sessionAdoptionFingerprint = null;
      r.sessionPermissionMode = null;
      r.pendingPermissionMode = null;
      r.permissionModeDirty = false;
      r.autoApproveTurnId = null;
      this.maybePruneRun(agentId);
    }
    if (prev) await this.closeSessionRef(agentId, prev);
    const lastTurn = this.repo.latestTurn(agentId);
    const currentAgent = this.agent(agentId);
    const nowTs = this.now();
    this.repo.write(() => {
      expireMessageQuestions(this.repo, agentId);
      if (currentAgent.pendingExecutorSwitch) {
        this.repo.deleteItem(agentId, currentAgent.pendingExecutorSwitch.itemId);
      }
      if (lastTurn) {
        const nextOrder =
          this.repo.itemsForTurns(agentId, [lastTurn.id], false).reduce((max, i) => Math.max(max, i.order), -1) + 1;
        this.repo.saveItem({
          id: newId("i"),
          agentId,
          turnId: lastTurn.id,
          order: nextOrder,
          createdAt: nowTs,
          kind: "note",
          text: prevRef
            ? `Native session reset (previous: ${prevRef.nativeId}); the next message will start a fresh native session`
            : "Native session reset; the next message will start a fresh native session",
        });
      }
      const nativeSessions = prevRef
        ? markNativeSessionUnresumable(currentAgent.nativeSessions, prevRef, nowTs)
        : currentAgent.nativeSessions;
      this.updateAgent(agentId, {
        nativeRef: null,
        pendingExecutorSwitch: null,
        ...(nativeSessions ? { nativeSessions } : {}),
        state: "idle",
        attention: null,
      });
    });
  }

  async reconcileUnknown(
    agentId: string,
    mode: "check" | "settle" = "settle",
    opts?: { reason?: string },
  ): Promise<Record<string, string>> {
    const a = this.agent(agentId);
    if (this.isBusyForConfig(agentId)) throw new RuntimeError("busy", "Agent is running");
    const turns = this.repo.turns(agentId);
    const lastUnsettled = [...turns].reverse().find((t) => t.status === "unknown" || t.status === "running");

    let backfilledText: string | null = null;
    let backfillTargetItem: ItemOf<"agent_message"> | null = null;
    let nativeConfirmedInterrupted = false;
    if (lastUnsettled && a.nativeRef) {
      const adapter = this.executors.adapter(a.executor);
      const ws = this.repo.workspace(a.workspaceId);
      if (adapter?.readNativeHistory && ws && !ws.unavailable) {
        const adoption = this.repo.libraryAdoption(agentId);
        const agentEnv = this.agentHooks?.envForAgent?.(agentId) ?? {};
        const authLaunch = this.agentHooks?.launchAuthForAgent?.(a, adoption) ?? {
          env: {},
          extraArgs: [],
          binaryOverride: null,
        };
        const mergedEnv = { ...authLaunch.env, ...agentEnv };
        const history = await adapter
          .readNativeHistory(
            a.nativeRef,
            ws.path,
            Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
            authLaunch.extraArgs.length > 0 ? authLaunch.extraArgs : undefined,
          )
          .catch(() => []);
        const latestHistory = history.at(-1);
        const existingItems = this.repo.itemsForTurns(agentId, [lastUnsettled.id], false);
        const unknownUserText = existingItems.find((i) => i.kind === "user_message")?.text.trim() ?? "";
        const existingAssistantItems = existingItems.filter(
          (i): i is ItemOf<"agent_message"> => i.kind === "agent_message" && i.text.trim().length > 0,
        );
        const existingAssistantText = existingAssistantItems.map((i) => i.text.trim()).join("\n");
        const candidateAssistant = latestHistory?.assistantText?.trim() ?? "";
        const realTurns = turns.filter((t) => t.index !== 0);
        const matchesUser =
          !unknownUserText ||
          !latestHistory?.userText?.trim() ||
          latestHistory.userText.trim() === unknownUserText ||
          history.length >= realTurns.length;
        const canBackfillAssistant =
          candidateAssistant.length > 0 &&
          (existingAssistantText.length === 0 || candidateAssistant.length > existingAssistantText.length);
        if (canBackfillAssistant && matchesUser) {
          backfilledText = candidateAssistant;
          if (existingAssistantItems.length === 1) {
            backfillTargetItem = existingAssistantItems[0] ?? null;
          } else if (existingAssistantItems.length > 1) {
            const lastExisting = existingAssistantItems[existingAssistantItems.length - 1];
            if (lastExisting && candidateAssistant.startsWith(lastExisting.text.trim())) {
              backfillTargetItem = lastExisting;
            }
          }
        } else if (latestHistory?.status === "interrupted" && matchesUser) {
          const hadUnfinishedTool = existingItems.some(
            (i) =>
              i.kind === "tool_call" &&
              (i.status === "running" || (i.status === "failed" && i.exitCode == null && i.completedAt == null)),
          );
          if (!hadUnfinishedTool) {
            nativeConfirmedInterrupted = true;
          }
        }
      }
    }

    if (mode === "check" && !backfilledText && !nativeConfirmedInterrupted) {
      if (!lastUnsettled && a.state !== "unknown") {
        return { settledAs: a.state === "idle" ? "completed" : "interrupted", backfilled: "false" };
      }
      return { settledAs: "unknown", backfilled: "false" };
    }

    const settledAs: "completed" | "interrupted" = backfilledText ? "completed" : "interrupted";
    const reason = backfilledText
      ? "Reconciled and recovered turn reply from native session records"
      : nativeConfirmedInterrupted
        ? "Confirmed interrupted from native session records"
        : (opts?.reason ?? "Operator reviewed and cleared unknown state");

    let reconciledRunId: string | null = null;
    this.repo.write(() => {
      let reconciledTurn: Turn | null = null;
      if (lastUnsettled) {
        let nextOrder =
          this.repo.itemsForTurns(agentId, [lastUnsettled.id], false).reduce((max, i) => Math.max(max, i.order), -1) +
          1;
        if (backfilledText) {
          if (backfillTargetItem) {
            this.repo.saveItem({
              ...backfillTargetItem,
              text: backfilledText,
              streaming: false,
            });
          } else {
            this.repo.saveItem({
              id: newId("i"),
              agentId,
              turnId: lastUnsettled.id,
              order: nextOrder++,
              createdAt: this.now(),
              kind: "agent_message",
              text: backfilledText,
              streaming: false,
            });
          }
        }
        this.repo.saveItem({
          id: newId("i"),
          agentId,
          turnId: lastUnsettled.id,
          order: nextOrder,
          createdAt: this.now(),
          kind: "note",
          text: reason,
        });
        reconciledTurn = {
          ...lastUnsettled,
          status: settledAs,
          endedAt: lastUnsettled.endedAt ?? this.now(),
          message: reason,
        };
        this.repo.saveTurn(reconciledTurn);
        reconciledRunId = this.scheduling?.reconcileUnknownTurn?.(lastUnsettled.id, settledAs, reason) ?? null;
      }
      if (a.state === "unknown" || a.state === "running" || a.state === "pending" || a.state === "waiting") {
        this.updateAgent(agentId, { state: settledAs === "completed" ? "idle" : "interrupted", attention: null });
      }
      if (reconciledTurn) {
        const settledTurn = reconciledTurn;
        this.repo.afterCommit(() => {
          try {
            this.agentHooks?.onTurnReconciled?.(agentId, settledTurn);
          } catch (err) {
            console.error("[host] onTurnReconciled hook error:", err);
          }
        });
      }
    });
    return {
      settledAs,
      backfilled: backfilledText ? "true" : "false",
      ...(reconciledRunId ? { runId: reconciledRunId } : {}),
    };
  }

  async forkAgent(
    sourceAgentId: string,
    title?: string,
    opts?: Omit<ForkRequest, "agentId" | "title">,
  ): Promise<ExecuteAgentForkResult> {
    return executeAgentFork(
      {
        repo: this.repo,
        runtime: this,
        executors: this.executors,
        ...(this.toolOutputs ? { toolOutputs: this.toolOutputs } : {}),
        now: this.now,
      },
      {
        agentId: sourceAgentId,
        ...(title !== undefined ? { title } : {}),
        ...(opts ?? {}),
      },
    );
  }

  updateCarriedContext(
    agentId: string,
    itemId: string,
    patch: { preset?: ContextCarryPreset; markdown?: string; skipContext?: boolean },
  ): ItemOf<"carried_context"> {
    const agent = this.agent(agentId);
    if (agent.archived) throw new RuntimeError("archived", "Agent is archived");
    if (this.isBusyForConfig(agentId)) {
      throw new RuntimeError("busy", "Agent is running; cannot edit carried context");
    }
    const item = this.item(agentId, itemId);
    if (!item || item.kind !== "carried_context") {
      throw new RuntimeError("not_found", "Carried context record not found");
    }
    if (item.deliveryStatus !== "pending") {
      throw new RuntimeError(
        "invalid_state",
        "Carried context was already injected on the first turn and can no longer be edited",
      );
    }

    let nextBundle: CarriedContextBundle = item.bundle;
    if (patch.preset !== undefined && patch.markdown === undefined) {
      const fromTurnIndex = item.bundle.fromTurnIndex ?? agent.pendingExecutorSwitch?.deltaFromTurnIndex ?? undefined;
      if (item.switchMeta) {
        const ws = this.repo.workspace(agent.workspaceId);
        nextBundle = buildCarriedContextBundle({
          agent,
          workspace: ws,
          turns: this.repo.turns(agent.id),
          items: this.items(agent.id),
          ...(fromTurnIndex !== undefined ? { fromTurnIndex } : {}),
          upToTurnId: item.bundle.upToTurnId,
          preset: patch.preset,
          targetContextWindow: agent.lastContextUsage?.contextWindow ?? null,
          sourceAgentOverride: {
            id: agent.id,
            title: agent.title,
            executor: item.switchMeta.fromExecutor,
            model: agent.pendingExecutorSwitch?.fromModel ?? null,
          },
          now: this.now(),
        });
      } else {
        const srcAgent = this.repo.agent(item.bundle.sourceAgentId);
        if (srcAgent) {
          const ws = this.repo.workspace(srcAgent.workspaceId);
          const targetContextWindow =
            agent.executor === srcAgent.executor && agent.model === srcAgent.model
              ? (srcAgent.lastContextUsage?.contextWindow ?? srcAgent.usage?.contextWindow ?? null)
              : null;
          nextBundle = buildCarriedContextBundle({
            agent: srcAgent,
            workspace: ws,
            turns: this.repo.turns(srcAgent.id),
            items: this.items(srcAgent.id),
            ...(fromTurnIndex !== undefined ? { fromTurnIndex } : {}),
            upToTurnId: item.bundle.upToTurnId,
            preset: patch.preset,
            targetContextWindow,
            now: this.now(),
          });
        } else {
          nextBundle = { ...item.bundle, preset: patch.preset };
        }
      }
    }
    if (patch.markdown !== undefined) {
      nextBundle = {
        ...nextBundle,
        ...(patch.preset !== undefined ? { preset: patch.preset } : {}),
        markdown: patch.markdown,
        estimatedTokens: estimateTokens(patch.markdown),
        previewLines: extractPreviewLines(patch.markdown),
      };
    }

    const nextSkip = patch.skipContext !== undefined ? patch.skipContext : item.skipContext;
    const updated: ItemOf<"carried_context"> = {
      ...item,
      bundle: nextBundle,
      ...(nextSkip !== undefined ? { skipContext: nextSkip } : {}),
    };
    this.repo.write(() => {
      this.repo.saveItem(updated);
      if (patch.skipContext !== undefined && agent.pendingExecutorSwitch?.itemId === item.id) {
        this.updateAgent(
          agentId,
          { pendingExecutorSwitch: { ...agent.pendingExecutorSwitch, skipContext: patch.skipContext } },
          { touchUpdatedAt: false },
        );
      }
    });
    return updated;
  }

  async importNativeSession(
    workspaceId: string,
    executor: ExecutorId,
    nativeId: string,
    title?: string,
    permissionMode?: PermissionMode,
    options?: { restoreIfArchived?: boolean; sourceCwd?: string | null },
  ): Promise<{ agentId: string; alreadyExisted: "true" | "false"; restored: "true" | "false" }> {
    this.assertOpen();
    const ws = this.repo.workspace(workspaceId);
    if (!ws) throw new RuntimeError("not_found", "Workspace not found");
    if (ws.archived) throw new RuntimeError("archived", "Workspace is archived");
    const adapter = this.executors.adapter(executor);
    const info = this.executors.info(executor);
    if (!adapter || !info) throw new RuntimeError("not_found", "Executor not found");

    // Idempotent deduplication by (workspaceId, executor, nativeId).
    const existing = this.repo.agentByNativeRef?.(workspaceId, executor, nativeId) ?? null;
    if (existing) {
      if (!existing.archived) {
        return { agentId: existing.id, alreadyExisted: "true", restored: "false" };
      }
      const restoreIfArchived = options?.restoreIfArchived ?? true;
      if (restoreIfArchived) {
        const at = this.now();
        const ancestors = collectArchivedAncestors(existing, this.repo.agents());
        const targets = [...ancestors, existing];
        this.repo.write(() => {
          for (const target of targets) {
            this.repo.saveAgent({
              ...target,
              archived: false,
              archivedAt: null,
              updatedAt: at,
            });
          }
        });
        return { agentId: existing.id, alreadyExisted: "true", restored: "true" };
      }
      return { agentId: existing.id, alreadyExisted: "true", restored: "false" };
    }

    const cwdForRead = options?.sourceCwd?.trim() || ws.path;
    const authLaunch = this.agentHooks?.launchAuthForTarget?.({ workspaceId, executor }) ?? {
      env: {},
      extraArgs: [],
      binaryOverride: null,
    };
    const launchEnv = Object.keys(authLaunch.env).length > 0 ? authLaunch.env : undefined;
    const launchExtraArgs = authLaunch.extraArgs.length > 0 ? authLaunch.extraArgs : undefined;
    let historyPageTitle: string | null = null;
    const history = adapter.readNativeHistoryPage
      ? await adapter
          .readNativeHistoryPage({ executor, nativeId }, cwdForRead, {
            limit: 200,
            ...(launchEnv ? { env: launchEnv } : {}),
            ...(launchExtraArgs ? { extraArgs: launchExtraArgs } : {}),
          })
          .then((p) => {
            historyPageTitle = p.title ?? null;
            return p.turns;
          })
          .catch(() => [])
      : adapter.readNativeHistory
        ? await adapter
            .readNativeHistory({ executor, nativeId }, cwdForRead, launchEnv, launchExtraArgs)
            .catch(() => [])
        : [];

    const now = this.now();
    const agentId = newId("a");
    const resolvedMode = importedPermission(info, permissionMode);
    const importedNativeTitle = sanitizeNativeTitle(title) ?? sanitizeNativeTitle(historyPageTitle);
    const fallbackHistoryTitle = history[0]?.userText
      ? stripInjectedPromptEnvelopes(history[0].userText).replace(/\s+/gu, " ").trim().slice(0, 60)
      : "";
    const agent: Agent = {
      id: agentId,
      workspaceId,
      title: importedNativeTitle || fallbackHistoryTitle || `${info.name} ${nativeId.slice(0, 8)}`,
      titleSource: importedNativeTitle ? "native" : "default",
      executor,
      model: history.find((h) => h.model)?.model ?? null,
      effort: null,
      permissionMode: resolvedMode,
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor, nativeId },
      createdAt: now,
      updatedAt: now,
    };

    this.repo.write(() => {
      this.repo.saveAgent(agent);
      this.agentHooks?.onAgentImported?.(agent, ws, now);
      history.forEach((h, idx) => {
        const turnId = newId("t");
        const ts = h.timestamp ?? now;
        this.repo.saveTurn({
          id: turnId,
          agentId,
          index: idx + 1,
          executor,
          ...(h.runtimeModel ? { runtimeModel: h.runtimeModel } : {}),
          status: h.status,
          startedAt: ts,
          endedAt: ts,
          message: null,
        });
        if (h.userText) {
          this.repo.saveItem({
            id: newId("i"),
            agentId,
            turnId,
            order: 0,
            createdAt: ts,
            kind: "user_message",
            text: h.userText,
            mentions: [],
          });
        }
        if (h.assistantText) {
          this.repo.saveItem({
            id: newId("i"),
            agentId,
            turnId,
            order: 1,
            createdAt: ts,
            kind: "agent_message",
            text: h.assistantText,
            streaming: false,
          });
        }
      });
    });

    return { agentId, alreadyExisted: "false", restored: "false" };
  }

  private resolveRequestOwner(
    agentId: string,
    requestId: string,
  ): { ownerAgentId: string; run: Run; pending: PendingRequest } | null {
    const direct = this.runs.get(agentId);
    const directPending = direct?.requests.get(requestId);
    if (direct && directPending) {
      return { ownerAgentId: agentId, run: direct, pending: directPending };
    }
    const ownerId =
      this.repo.agent(agentId)?.nativeSubagent?.ownerAgentId ??
      this.subagentByChildId.get(agentId)?.parentAgentId ??
      null;
    if (ownerId) {
      const ownerRun = this.runs.get(ownerId);
      const ownerPending = ownerRun?.requests.get(requestId);
      if (ownerRun && ownerPending) {
        return { ownerAgentId: ownerId, run: ownerRun, pending: ownerPending };
      }
    }
    return null;
  }

  /** Reserve steering alongside the command receipt. An idle thread needs an ordinary scheduled turn. */
  prepareMessageReply(
    item: ItemOf<"question">,
    resolved: ItemOf<"question">,
    text: string,
  ): (() => Promise<void>) | null {
    this.assertOpen();
    const agent = this.agent(item.agentId);
    const latest = this.repo.latestTurn(item.agentId);
    if (
      item.replyPending ||
      item.status !== "pending" ||
      item.mode !== "message" ||
      !sameQuestionSession(agent, item) ||
      (latest?.status !== "completed" && latest?.status !== "running")
    )
      throw new RuntimeError("request_closed", "This question no longer belongs to the current session");
    if (latest.status === "completed") return null;

    const run = this.runs.get(item.agentId);
    const turn = run?.turn;
    const session = run?.session;
    if (
      !run ||
      !turn?.dispatched ||
      turn.turn.id !== latest.id ||
      turn.stopping ||
      turn.stopTimer ||
      !session?.steer ||
      session.nativeRef()?.nativeId !== item.replyTo?.nativeId
    ) {
      throw new RuntimeError("not_running", "The turn is no longer accepting replies");
    }
    const steer = session.steer.bind(session);
    this.saveItem({ ...item, replyPending: true });

    // A turn/completed notification may arrive before the steer acknowledgement. A later
    // cancellation or session change still wins over an in-flight answer.
    const settle = (next: ItemOf<"question">) =>
      this.repo.write(() => {
        const current = this.item(item.agentId, item.id);
        if (current?.kind === "question" && current.status === "pending" && current.replyPending) this.saveItem(next);
      });
    return async () => {
      try {
        if (run.turn !== turn || run.session !== session || turn.stopping || turn.stopTimer)
          throw new RuntimeError("not_running", "The turn is no longer accepting replies");
        await steer({ text, mentions: [] });
      } catch (err) {
        if (
          err instanceof RuntimeError ||
          (err instanceof AgentFailure &&
            (err.nativeCode !== null || err.code === "unsupported" || err.code === "invalid_request"))
        ) {
          settle({ ...item, replyPending: false });
          throw err;
        }
        settle({ ...item, status: "expired" });
        throw new RuntimeError("outcome_unknown", "Unable to confirm whether the Agent received this reply");
      }
      settle(resolved);
    };
  }

  async answer(agentId: string, requestId: string, answer: RequestAnswer) {
    const resolvedOwner = this.resolveRequestOwner(agentId, requestId);
    const ownerAgentId = resolvedOwner?.ownerAgentId ?? agentId;
    const r = resolvedOwner?.run ?? this.run(agentId);
    const pending = resolvedOwner?.pending ?? r.requests.get(requestId);
    const session = r.session;
    if (!pending || !session || pending.answering)
      throw new RuntimeError("request_closed", "This request has already been handled or closed");
    const item = this.requestItem(pending);
    if ((item?.kind !== "permission_request" && item?.kind !== "question") || item.status !== "pending")
      throw new RuntimeError("request_closed", "This request has closed and can no longer be answered");
    let resolved: Item;
    if (item.kind === "permission_request" && answer.kind === "permission") {
      const option = item.options.find((o) => o.id === answer.optionId);
      if (!option) throw new RuntimeError("invalid", "Option was not offered by the Agent");
      resolved = {
        ...item,
        status: "answered",
        decision: option.label,
        decisionId: option.id,
        decidedAt: this.now(),
      };
    } else if (item.kind === "question" && answer.kind === "question") {
      resolved = resolveQuestion(item, answer);
    } else {
      throw new RuntimeError("invalid", "Answer type mismatch");
    }
    pending.answering = true;
    try {
      await session.answer(requestId, answer);
    } catch (err) {
      // Some adapters consume the native request before writing the answer to the transport.
      // A failed acknowledgement can no longer be safely retried through this prompt.
      this.finishRequest(ownerAgentId, requestId, pending, session, { ...item, status: "expired" });
      throw err;
    }
    this.finishRequest(ownerAgentId, requestId, pending, session, resolved);
  }

  private finishRequest(
    agentId: string,
    requestId: string,
    pending: PendingRequest,
    session: AgentSession,
    item: Item,
  ) {
    const r = this.run(agentId);
    if (r.session !== session || r.requests.get(requestId) !== pending) return;
    this.repo.write(() => {
      this.saveItem(item);
      this.refreshAttention(agentId, requestId, pending.targetAgentId);
      this.repo.afterCommit(() => {
        r.requests.delete(requestId);
        if (!r.turn && !this.hasActiveSubagents(r) && r.requests.size === 0) {
          this.touchIdle(agentId);
        }
      });
    });
  }

  private requestItem(pending: PendingRequest) {
    return pending.automatic ?? this.item(pending.targetAgentId, pending.itemId);
  }

  private canAutoApprove(session: AgentSession, requestId: string, mode: PermissionMode): boolean {
    try {
      return session.shouldAutoApprovePending?.(requestId, mode) ?? mode === "full";
    } catch {
      // An adapter that cannot evaluate its rules must leave the prompt with the operator.
      return false;
    }
  }

  private async autoApproveRequest(agentId: string, requestId: string): Promise<boolean> {
    const run = this.runs.get(agentId);
    const pending = run?.requests.get(requestId);
    if (!run || !pending || pending.kind !== "approval" || pending.answering) return false;
    const item = this.requestItem(pending);
    if (!item || item.kind !== "permission_request" || item.status !== "pending") return false;
    const optionId = automaticApprovalOption(item.options)?.id;
    if (!optionId) return false;
    try {
      await this.answer(agentId, requestId, { kind: "permission", optionId });
      return true;
    } catch {
      // Request may have already closed or been answered concurrently.
      return false;
    }
  }

  private async reconcilePendingApprovals(
    agentId: string,
    session: AgentSession,
    mode: PermissionMode,
  ): Promise<number> {
    const run = this.runs.get(agentId);
    if (!run || run.session !== session || run.requests.size === 0) return 0;
    let approved = 0;
    for (const [requestId, pending] of [...run.requests.entries()]) {
      if (run.session !== session || this.agent(agentId).permissionMode !== mode) break;
      if (pending.kind !== "approval" || pending.answering) continue;
      if (!this.canAutoApprove(session, requestId, mode)) continue;
      if (await this.autoApproveRequest(agentId, requestId)) approved += 1;
    }
    return approved;
  }

  /**
   * Applies a permission mode to a live session immediately:
   * - Validates/pushes to live session BEFORE invoking `onApplied` (prevents DB / session split-brain if rejected).
   * - Captures startup-race updates when `run.starting` is in flight so `ensureSession` applies them before dispatch.
   * - Immediately recycles idle sessions when `setPermissionMode` signals a relaunch/resume is required.
   * - Immediately auto-approves qualifying pending approval requests and tracks in-flight `full` upgrade for the current turn.
   */
  async applyPermissionMode(
    agentId: string,
    mode?: PermissionMode,
    onApplied?: () => void,
  ): Promise<ApplyPermissionResult> {
    const targetMode = mode ?? this.agent(agentId).permissionMode;
    const run = this.runs.get(agentId);
    if (!run) {
      onApplied?.();
      return { effect: "applied", autoApprovedCount: 0 };
    }
    if (!run.session) {
      if (run.starting) {
        run.pendingPermissionMode = targetMode;
      }
      run.autoApproveTurnId = targetMode === "full" && run.turn ? run.turn.turn.id : null;
      onApplied?.();
      return { effect: "applied", autoApprovedCount: 0 };
    }

    const session = run.session;
    let effect: "applied" | "deferred_to_next_turn" = "applied";
    const applied = session.setPermissionMode ? await session.setPermissionMode(targetMode) : false;

    if (run.session !== session) {
      onApplied?.();
      return { effect: "applied", autoApprovedCount: 0 };
    }

    if (applied === false) {
      if (!run.turn && !run.starting) {
        // Session is idle: recycle immediately so no stale-mode process lingers and the next turn resumes cleanly.
        if (run.idleTimer) {
          clearTimeout(run.idleTimer);
          run.idleTimer = null;
        }
        run.session = null;
        run.sessionPermissionMode = null;
        run.permissionModeDirty = false;
        run.autoApproveTurnId = null;
        this.maybePruneRun(agentId);
        onApplied?.();
        await this.closeSessionRef(agentId, session);
        return { effect: "applied", autoApprovedCount: 0 };
      }
      run.permissionModeDirty = true;
      effect = "deferred_to_next_turn";
    } else {
      run.permissionModeDirty = false;
      run.sessionPermissionMode = targetMode;
    }

    run.autoApproveTurnId = targetMode === "full" && run.turn ? run.turn.turn.id : null;
    onApplied?.();
    const autoApprovedCount = await this.reconcilePendingApprovals(agentId, session, targetMode);
    return { effect, autoApprovedCount };
  }

  private resolveShutdownWaiters(agentId: string): void {
    const waiters = this.shutdownWaiters.get(agentId);
    if (!waiters) return;
    this.shutdownWaiters.delete(agentId);
    for (const resolve of waiters) resolve();
  }

  private resolveTurnSettledWaiters(agentId: string): void {
    const waiters = this.turnSettledWaiters.get(agentId);
    if (!waiters) return;
    this.turnSettledWaiters.delete(agentId);
    for (const resolve of waiters) resolve();
  }

  private waitForTurnSettled(agentId: string, timeoutMs: number): Promise<void> {
    if (!this.runs.get(agentId)?.turn) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      timer.unref?.();
      const list = this.turnSettledWaiters.get(agentId) ?? [];
      list.push(finish);
      this.turnSettledWaiters.set(agentId, list);
    });
  }

  private hasRunningToolCall(agentId: string, turnId: string): boolean {
    const byId = new Map<string, Item>();
    for (const item of this.repo.itemsForTurns(agentId, [turnId], false)) {
      byId.set(item.id, item);
    }
    for (const item of this.live.values()) {
      if (item.agentId === agentId && item.turnId === turnId) byId.set(item.id, item);
    }
    for (const item of byId.values()) {
      if (item.kind === "tool_call" && item.status === "running") return true;
    }
    return false;
  }

  async closeAll() {
    this.draining = true;
    // Phase 1: Give active turns a bounded graceful-cancel window while handleEvent can still record
    // protocol-confirmed `turn.done` (interrupted or completed). Never fabricate `interrupted` when
    // native confirmation does not arrive or when a tool call remains running.
    const activeWaiters: Promise<void>[] = [];
    for (const [agentId, r] of this.runs) {
      const active = r.turn;
      if (!active) continue;
      if (active.stopTimer) {
        clearTimeout(active.stopTimer);
        active.stopTimer = null;
      }
      if (!r.session || !active.dispatched) {
        try {
          this.repo.write(() =>
            this.endTurn(agentId, "interrupted", "Host restarted before this turn started", "host_restart"),
          );
        } catch {
          // ignore if db is unavailable during teardown
        }
        continue;
      }
      if (this.shutdownCancelTimeoutMs <= 0) continue;
      const session = r.session;
      active.shutdownMessage = "Host restarted; turn cancelled cleanly";
      const settled = new Promise<void>((resolve) => {
        const list = this.shutdownWaiters.get(agentId) ?? [];
        list.push(resolve);
        this.shutdownWaiters.set(agentId, list);
      });
      activeWaiters.push(settled);
      void session.cancel().catch(() => {
        // Native cancel rejected: leave turn unsettled so recover() honestly marks it unknown.
        this.resolveShutdownWaiters(agentId);
        this.resolveTurnSettledWaiters(agentId);
      });
    }
    if (activeWaiters.length > 0 && this.shutdownCancelTimeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(activeWaiters),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.shutdownCancelTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    for (const agentId of [...this.shutdownWaiters.keys()]) this.resolveShutdownWaiters(agentId);
    for (const agentId of [...this.turnSettledWaiters.keys()]) this.resolveTurnSettledWaiters(agentId);

    this.closing = true;
    this.writeCleanShutdownMarker();
    this.flushDeltas();
    this.flush();
    for (const entry of this.toolSpills.values()) {
      void entry.spill.finish();
    }
    this.toolSpills.clear();
    this.inlineOutputBytes.clear();
    const closing: Promise<unknown>[] = [];
    for (const [agentId, r] of this.runs) {
      if (r.idleTimer) clearTimeout(r.idleTimer);
      if (r.turn?.stopTimer) clearTimeout(r.turn.stopTimer);
      if (r.turn?.goalStartTimer) clearTimeout(r.turn.goalStartTimer);
      if (this.hasActiveSubagents(r)) {
        try {
          this.repo.write(() => this.finalizeOpenSubagents(agentId, "interrupted", true));
        } catch {
          // ignore during shutdown
        }
      }
      const session = r.session;
      r.session = null;
      if (session) {
        this.notifySessionClosed(agentId);
        closing.push(session.close());
      }
      if (r.starting) {
        closing.push(
          r.starting.catch((error: unknown) => {
            if (error instanceof SessionCleanupError) throw error;
          }),
        );
      }
    }
    this.runs.clear();
    this.subagentByChildId.clear();

    const results = await Promise.allSettled([
      ...closing,
      ...this.detachedForks,
      ...(this.toolOutputs ? [this.toolOutputs.flushAll()] : []),
    ]);
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    if (errors.length)
      throw new AggregateError(errors, "Failed to confirm closure of one or more native Agent sessions");
  }

  // ── event handling ──

  private item(agentId: string, itemId: string): Item | null {
    const live = this.live.get(itemId);
    if (live) return live.agentId === agentId ? live : null;
    const stored = this.repo.item(itemId);
    return stored && stored.agentId === agentId ? stored : null;
  }

  private saveItem(item: Item) {
    this.flushDeltas(item.id);
    this.live.delete(item.id);
    this.dirty.delete(item.id);
    this.inlineOutputBytes.delete(item.id);
    this.repo.saveItem(item);
  }

  private flushDeltas(onlyItemId?: string) {
    if (!onlyItemId && this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (!this.pendingDeltas.size) return;
    if (!onlyItemId) this.lastDeltaFlushAt = this.now();
    for (const [key, delta] of [...this.pendingDeltas.entries()]) {
      if (onlyItemId && delta.itemId !== onlyItemId) continue;
      this.pendingDeltas.delete(key);
      this.repo.delta(delta);
    }
    if (!this.pendingDeltas.size && this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
  }

  private queueDelta(delta: StreamDelta) {
    const key = `${delta.itemId}:${delta.field}`;
    const prev = this.pendingDeltas.get(key);
    if (prev && prev.offset + prev.delta.length === delta.offset) {
      prev.delta += delta.delta;
    } else {
      if (prev) {
        this.pendingDeltas.delete(key);
        this.repo.delta(prev);
      }
      this.pendingDeltas.set(key, { ...delta });
    }
    if (this.deltaCoalesceMs <= 0) {
      this.flushDeltas();
      return;
    }
    // Leading-edge + trailing-throttle: flush the first token of a burst immediately (0ms TTFT),
    // then coalesce rapid subsequent chunks within the cooldown window.
    if (!this.deltaTimer && this.now() - this.lastDeltaFlushAt >= this.deltaCoalesceMs) {
      this.flushDeltas();
      return;
    }
    this.deltaTimer ??= setTimeout(() => this.flushDeltas(), this.deltaCoalesceMs);
  }

  private appendItemToTurn<K extends Item["kind"]>(
    agentId: string,
    turnId: string,
    body: Omit<ItemOf<K>, "id" | "agentId" | "turnId" | "order" | "createdAt"> & { kind: K },
  ): Item {
    const nextOrder =
      (this.repo.maxItemOrder
        ? this.repo.maxItemOrder(agentId, turnId)
        : this.repo.itemsForTurns(agentId, [turnId], false).reduce((max, i) => Math.max(max, i.order), -1)) + 1;
    const item = {
      ...body,
      id: newId("i"),
      agentId,
      turnId,
      order: nextOrder,
      createdAt: this.now(),
    } as unknown as Item;
    this.repo.saveItem(item);
    return item;
  }

  private addItem<K extends Item["kind"]>(
    agentId: string,
    body: Omit<ItemOf<K>, "id" | "agentId" | "turnId" | "order" | "createdAt"> & { kind: K },
    t = this.run(agentId).turn,
  ): Item {
    if (!t) throw new RuntimeError("no_turn", "No active turn in progress");
    const item = { ...body, ...this.itemIdentity(agentId, t) } as unknown as Item;
    this.saveItem(item);
    return item;
  }

  private itemIdentity(agentId: string, t: ActiveTurn) {
    return { id: newId("i"), agentId, turnId: t.turn.id, order: t.order++, createdAt: this.now() };
  }

  private growInline(item: Item, field: "text" | "output", delta: string): void {
    if (!delta) return;
    const before = field === "text" && "text" in item ? item.text : item.kind === "tool_call" ? item.output : "";
    const next = { ...item, [field]: before + delta } as Item;
    this.live.set(item.id, next);
    this.dirty.add(item.id);
    this.queueDelta({
      type: "item.delta",
      agentId: item.agentId,
      itemId: item.id,
      field,
      offset: before.length,
      delta,
    });
    this.flushTimer ??= setTimeout(() => this.flush(), this.flushMs);
  }

  private async grow(item: Item, field: "text" | "output", delta: string) {
    if (!delta) return;
    if (field === "output" && item.kind === "tool_call") {
      this.commandOutputs?.append(item.agentId, item.id, delta);
      const existingSpill = this.toolSpills.get(item.id);
      if (existingSpill) {
        const totalBytes = await existingSpill.spill.append(delta);
        if (this.toolSpills.get(item.id) !== existingSpill) return;
        const now = this.now();
        if (now - existingSpill.lastPreviewEmitAt >= TOOL_PREVIEW_EMIT_THROTTLE_MS) {
          existingSpill.lastPreviewEmitAt = now;
          const preview = existingSpill.spill.preview();
          const next: Item = {
            ...item,
            output: preview,
            outputTruncated: true,
            outputTotalBytes: totalBytes,
          };
          this.flushDeltas(item.id);
          this.dirty.delete(item.id);
          this.live.set(item.id, next);
          // Checkpoint to `items` for crash recovery and broadcast an ephemeral replace delta instead
          // of durable `saveItem()` so long noisy commands never flood the SQLite `events` log.
          this.repo.checkpointItem(next);
          this.repo.delta({
            type: "item.delta",
            agentId: item.agentId,
            itemId: item.id,
            field: "output",
            offset: 0,
            delta: preview,
            replace: true,
            outputTruncated: true,
            outputTotalBytes: totalBytes,
          });
        } else {
          const next: Item = { ...item, outputTruncated: true, outputTotalBytes: totalBytes };
          this.live.set(item.id, next);
          this.dirty.add(item.id);
          this.flushTimer ??= setTimeout(() => this.flush(), this.flushMs);
        }
        return;
      }
      const prevBytes = this.inlineOutputBytes.get(item.id) ?? Buffer.byteLength(item.output, "utf8");
      const totalBytes = prevBytes + Buffer.byteLength(delta, "utf8");
      if (totalBytes > INLINE_TOOL_OUTPUT_MAX_BYTES) {
        const nextText = item.output + delta;
        this.inlineOutputBytes.delete(item.id);
        const spill = this.toolOutputs
          ? await this.toolOutputs.openSpill(item.agentId, item.id, nextText)
          : new ToolOutputSpill(null);
        if (!this.toolOutputs) await spill.append(nextText);
        const latest = this.item(item.agentId, item.id);
        if (latest?.kind !== "tool_call" || latest.status !== "running") {
          await spill.finish();
          return;
        }
        this.toolSpills.set(item.id, { spill, lastPreviewEmitAt: this.now() });
        const next: Item = {
          ...item,
          output: spill.preview(),
          outputTruncated: true,
          outputTotalBytes: spill.totalBytes,
        };
        this.flushDeltas(item.id);
        this.dirty.delete(item.id);
        this.live.set(item.id, next);
        this.repo.write(() => this.repo.saveItem(next));
        return;
      }
      this.inlineOutputBytes.set(item.id, totalBytes);
    }
    this.growInline(item, field, delta);
  }

  private flush() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.dirty.size) return;
    const items = [...this.dirty].flatMap((id) => {
      const i = this.live.get(id);
      if (!i) return [];
      if (i.kind === "tool_call" && i.outputTruncated) {
        const activeSpill = this.toolSpills.get(id);
        if (activeSpill) {
          const refreshed: Item = {
            ...i,
            output: activeSpill.spill.preview(),
            outputTotalBytes: activeSpill.spill.totalBytes,
          };
          this.live.set(id, refreshed);
          return [refreshed];
        }
      }
      return [i];
    });
    this.dirty.clear();
    // Silent SQLite checkpoint only: avoids flooding the durable `events` log during streaming.
    // Disk spill appends run asynchronously in ToolOutputSpill outside the SQLite transaction.
    try {
      this.repo.write(() => {
        for (const i of items) {
          this.repo.checkpointItem(i);
        }
      });
    } catch (err) {
      // Retry the latest live value only. A final durable write removes it from
      // the live map and must never be overwritten with a stale checkpoint.
      if (!this.closing) {
        for (const item of items) if (this.live.has(item.id)) this.dirty.add(item.id);
        if (this.dirty.size) this.flushTimer ??= setTimeout(() => this.flush(), Math.max(1000, this.flushMs));
      }
      console.error("[runtime] streaming checkpoint flush failed:", err);
    }
  }

  private liveText(turn: ActiveTurn, key: string, text: string, afterInputId?: string | null) {
    const steer = turn.liveSteers?.at(-1);
    const input = steer?.guard ?? turn.guideCorrection?.guard ?? turn.protectedInput;
    if (!input) return;
    const prior = turn.liveTextStarts?.get(key);
    if (!prior && turn.keys.has(`agent_message:${key}`)) return;
    // Preserve the owner from the first fragment, including a whitespace
    // start. An adapter with no boundary support keeps serial estimation.
    if (!prior && afterInputId !== undefined && afterInputId !== steer?.itemId) return;
    const linked = afterInputId && afterInputId === steer?.itemId ? afterInputId : undefined;
    const respond =
      prior ??
      (linked && steer
        ? () => {
            if (steer === turn.liveSteers?.at(-1) && !steer.firstText && steer.echoedAt !== undefined) {
              steer.firstText = true;
              input.timing?.("steerFirstText", performance.now() - steer.echoedAt);
            }
            input.responded(true);
          }
        : input.responded);
    if (!text.trim()) {
      turn.liveTextStarts ??= new Map();
      if (!prior) turn.liveTextStarts.set(key, respond);
      return linked;
    }
    turn.liveTextStarts?.delete(key);
    if (turn.liveSendStarted !== undefined && !turn.liveFirstText) {
      turn.liveFirstText = true;
      turn.protectedInput?.timing?.("turnFirstText", performance.now() - turn.liveSendStarted);
    }
    respond();
    return linked;
  }

  private streamed(
    agentId: string,
    turn: ActiveTurn | null,
    key: string,
    kind: "agent_message" | "reasoning",
  ): Item | null {
    const id = turn?.keys.get(`${kind}:${key}`);
    return id ? this.item(agentId, id) : null;
  }

  private resolveSubagentParent(
    ownerAgentId: string,
    parentSubagentId?: string | null,
  ): { parentAgentId: string; parentTurn: ActiveTurn | null } {
    const r = this.run(ownerAgentId);
    if (parentSubagentId) {
      const parentSub = r.subagents.get(parentSubagentId);
      if (parentSub) {
        return { parentAgentId: parentSub.childAgentId, parentTurn: parentSub.turn };
      }
    }
    return { parentAgentId: ownerAgentId, parentTurn: r.turn };
  }

  /**
   * Ensures a Host-projected child Agent, active Turn, and parent `subagent` Item exist for a
   * native subagent. Must be called inside `this.repo.write()`.
   */
  private ensureProjectedSubagent(
    ownerAgentId: string,
    subagentId: string,
    opts: {
      parentSubagentId?: string | null;
      parentToolCallId?: string | null;
      title?: string | null;
      role?: string | null;
      prompt?: string | null;
      model?: string | null;
      background?: boolean | undefined;
    },
  ): ActiveSubagent {
    const r = this.run(ownerAgentId);
    const owner = this.agent(ownerAgentId);
    const nowTs = this.now();
    const { parentAgentId, parentTurn } = this.resolveSubagentParent(ownerAgentId, opts.parentSubagentId);
    const cleanTitle = opts.title?.trim() || null;
    const cleanRole = opts.role?.trim() || null;
    const cleanModel = opts.model?.trim() || null;
    const cleanPrompt = opts.prompt?.trim() || null;

    let sub = r.subagents.get(subagentId);
    let childAgent: Agent | null = sub ? this.repo.agent(sub.childAgentId) : null;

    if (!sub) {
      const persisted =
        this.repo.nativeSubagentAgent?.(ownerAgentId, subagentId) ??
        this.repo
          .agents()
          .find((a) => a.nativeSubagent?.ownerAgentId === ownerAgentId && a.nativeSubagent.nativeId === subagentId) ??
        null;
      // An ACP child can emit content under its launch call before the session
      // announcement. Promote only that exact call's card in this parent turn.
      const callId = opts.parentToolCallId;
      const provisional = callId && !persisted && callId !== subagentId ? r.subagents.get(callId) : null;
      const previous = provisional && this.repo.agent(provisional.childAgentId);
      if (
        callId &&
        provisional?.turn &&
        previous?.nativeSubagent?.parentToolCallId === callId &&
        previous.nativeSubagent.nativeId === callId &&
        previous.nativeSubagent.ownerAgentId === ownerAgentId &&
        provisional.parentAgentId === parentAgentId &&
        provisional.parentItemId &&
        parentTurn?.subagents.get(callId) === provisional.parentItemId
      ) {
        sub = provisional;
        childAgent = previous;
        sub.nativeId = subagentId;
        r.subagents.delete(callId);
        parentTurn.subagents.delete(callId);
        parentTurn.subagents.set(subagentId, provisional.parentItemId);
      } else if (persisted) {
        childAgent = persisted;
        sub = {
          nativeId: subagentId,
          childAgentId: persisted.id,
          parentAgentId: persisted.parentId ?? parentAgentId,
          parentItemId: null,
          turn: null,
          background: Boolean(opts.background ?? persisted.nativeSubagent?.background),
          hasPrompt: false,
          producedMessage: false,
        };
      } else {
        const childAgentId = newId("a");
        const initialTitle = cleanTitle || cleanRole || `Subagent ${subagentId.slice(0, 8)}`;
        childAgent = {
          id: childAgentId,
          workspaceId: owner.workspaceId,
          title: initialTitle,
          executor: owner.executor,
          model: cleanModel ?? owner.model,
          effort: owner.effort,
          ...(owner.fast !== undefined ? { fast: owner.fast } : {}),
          permissionMode: owner.permissionMode,
          parentId: parentAgentId,
          nativeSubagent: {
            nativeId: subagentId,
            ownerAgentId,
            parentToolCallId: opts.parentToolCallId ?? null,
            role: cleanRole,
            ...(opts.background ? { background: true } : {}),
          },
          forkOf: null,
          profile: cleanRole,
          state: "running",
          attention: null,
          unread: false,
          archived: false,
          archivedAt: null,
          pinned: false,
          nativeRef: null,
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        this.repo.saveAgent(childAgent);
        sub = {
          nativeId: subagentId,
          childAgentId,
          parentAgentId,
          parentItemId: null,
          turn: null,
          background: Boolean(opts.background),
          hasPrompt: false,
          producedMessage: false,
        };
      }
      r.subagents.set(subagentId, sub);
    }

    if (opts.background !== undefined) sub.background = opts.background;

    if (!sub.turn) {
      const latestChildTurn = this.repo.latestTurn(sub.childAgentId);
      const childTurn: Turn = {
        id: newId("t"),
        agentId: sub.childAgentId,
        index: (latestChildTurn?.index ?? 0) + 1,
        status: "running",
        startedAt: nowTs,
        endedAt: null,
        message: null,
      };
      this.repo.saveTurn(childTurn);
      sub.turn = {
        turn: childTurn,
        order: 1, // order 0 reserved for delegated user_message brief
        keys: new Map(),
        tools: new Map(),
        subagents: new Map(),
        planItemId: null,
        dispatched: true,
        stopTimer: null,
        usage: null,
        checkpoint: null,
      };
      sub.hasPrompt = false;
      sub.producedMessage = false;
    }

    if (cleanPrompt && !sub.hasPrompt && sub.turn) {
      this.saveItem({
        id: newId("i"),
        agentId: sub.childAgentId,
        turnId: sub.turn.turn.id,
        order: 0,
        createdAt: nowTs,
        kind: "user_message",
        text: cleanPrompt,
        mentions: [],
      });
      sub.hasPrompt = true;
    }

    // Update child Agent metadata / running state if enriched or re-opened.
    const latestChild = childAgent ?? this.repo.agent(sub.childAgentId);
    // On session resume a follow-up may arrive before Codex reports any thread metadata.
    const keepTitle = latestChild?.titleSource === "user" || (owner.executor === "codex" && cleanTitle === "Subagent");
    const effectiveTitle =
      (keepTitle && latestChild?.title) ||
      cleanTitle ||
      latestChild?.title ||
      cleanRole ||
      `Subagent ${subagentId.slice(0, 8)}`;
    if (latestChild) {
      const prevMeta = latestChild.nativeSubagent ?? {
        nativeId: subagentId,
        ownerAgentId,
        parentToolCallId: null,
        role: null,
      };
      const nextMeta = {
        ...prevMeta,
        nativeId: subagentId,
        ...(opts.parentToolCallId !== undefined && opts.parentToolCallId !== null
          ? { parentToolCallId: opts.parentToolCallId }
          : {}),
        ...(cleanRole !== null ? { role: cleanRole } : {}),
        ...(sub.background ? { background: true } : {}),
      };
      const needsUpdate =
        latestChild.state !== "running" ||
        latestChild.archived ||
        latestChild.title !== effectiveTitle ||
        (cleanModel !== null && latestChild.model !== cleanModel) ||
        (cleanRole !== null && latestChild.profile !== cleanRole) ||
        prevMeta.nativeId !== nextMeta.nativeId ||
        prevMeta.role !== nextMeta.role ||
        prevMeta.parentToolCallId !== nextMeta.parentToolCallId ||
        Boolean(prevMeta.background) !== Boolean(nextMeta.background);
      if (needsUpdate) {
        this.updateAgent(
          sub.childAgentId,
          {
            title: effectiveTitle,
            ...(cleanModel !== null ? { model: cleanModel } : {}),
            ...(cleanRole !== null ? { profile: cleanRole } : {}),
            nativeSubagent: nextMeta,
            state: "running",
            attention: null,
            archived: false,
            archivedAt: null,
          },
          { touchUpdatedAt: latestChild.state !== "running" || latestChild.archived },
        );
      }
    }

    this.subagentByChildId.set(sub.childAgentId, sub);

    // Upsert the parent thread's `subagent` card item linked via `childAgentId`.
    if (parentTurn) {
      const existingItemId = parentTurn.subagents.get(subagentId);
      if (existingItemId) {
        sub.parentItemId = existingItemId;
        sub.parentAgentId = parentAgentId;
        const cur = this.item(parentAgentId, existingItemId);
        if (cur?.kind === "subagent") {
          this.saveItem({
            ...cur,
            subagentId,
            childAgentId: sub.childAgentId,
            parentToolCallId: opts.parentToolCallId ?? cur.parentToolCallId,
            title: effectiveTitle,
            ...(cleanRole !== null ? { role: cleanRole } : {}),
            ...(cleanModel !== null ? { model: cleanModel } : {}),
            ...(sub.background ? { background: true } : {}),
            status: "running",
          });
        }
      } else {
        const item = this.addItem(
          parentAgentId,
          {
            kind: "subagent",
            subagentId,
            childAgentId: sub.childAgentId,
            parentToolCallId: opts.parentToolCallId ?? null,
            title: effectiveTitle,
            ...(cleanRole !== null ? { role: cleanRole } : {}),
            ...(cleanModel !== null ? { model: cleanModel } : {}),
            ...(sub.background ? { background: true } : {}),
            status: "running",
            summary: null,
          },
          parentTurn,
        );
        parentTurn.subagents.set(subagentId, item.id);
        sub.parentItemId = item.id;
        sub.parentAgentId = parentAgentId;
      }
    }

    return sub;
  }

  /** Finalizes a projected native subagent's active turn, child Agent state, and parent card. Inside `repo.write()`. */
  private finalizeProjectedSubagent(
    ownerAgentId: string,
    sub: ActiveSubagent,
    status: "completed" | "failed" | "interrupted",
    summary: string | null,
    output: string | null,
    title?: string | null,
  ): void {
    const cleanTitle = title?.trim() || null;
    const cleanSummary = summary?.trim() || null;
    const cleanOutput = output?.trim() || null;

    // Flush all live streaming items and spills belonging to this child Agent.
    for (const item of [...this.live.values()]) {
      if (item.agentId !== sub.childAgentId) continue;
      if (item.kind === "tool_call") {
        const activeSpill = this.toolSpills.get(item.id);
        if (activeSpill) {
          this.toolSpills.delete(item.id);
          const finalized: Item = {
            ...item,
            output: activeSpill.spill.preview(),
            outputTruncated: true,
            outputTotalBytes: activeSpill.spill.totalBytes,
          };
          void activeSpill.spill.finish().catch(() => {});
          this.saveItem(finalized);
          continue;
        }
      }
      this.saveItem(item);
    }

    if (sub.turn) {
      this.expireAutomaticRequests(ownerAgentId, sub.childAgentId);
      const childTurn = sub.turn;
      const turnItems = this.repo.itemsForTurns(sub.childAgentId, [childTurn.turn.id], false);
      let hasAssistantMessage = sub.producedMessage;
      for (const i of turnItems) {
        if (i.kind === "agent_message" && i.text.trim().length > 0) hasAssistantMessage = true;
        if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming) {
          this.saveItem({ ...i, streaming: false });
        }
        if (i.kind === "tool_call" && i.status === "running") {
          const activeSpill = this.toolSpills.get(i.id);
          if (activeSpill) {
            this.toolSpills.delete(i.id);
            void activeSpill.spill.finish().catch(() => {});
          }
          const settledNested = settleRunningNestedCalls(
            i.nestedCalls,
            status === "completed" ? "completed" : "cancelled",
          );
          this.saveItem({
            ...i,
            status: status === "completed" ? "completed" : "failed",
            completedAt: this.now(),
            ...(settledNested ? { nestedCalls: settledNested } : {}),
          });
        }
        if (i.kind === "subagent" && i.status === "running") {
          this.saveItem({ ...i, status: status === "completed" ? "completed" : "interrupted" });
        }
        if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending") {
          this.saveItem({ ...i, status: "expired" });
        }
      }

      const fallbackText = cleanOutput ?? cleanSummary;
      if (!hasAssistantMessage && fallbackText) {
        this.addItem(
          sub.childAgentId,
          {
            kind: "agent_message",
            text: fallbackText,
            streaming: false,
          },
          childTurn,
        );
      }

      this.repo.saveTurn({
        ...childTurn.turn,
        status,
        endedAt: this.now(),
        message: status === "failed" ? cleanSummary : null,
      });
      sub.turn = null;
      sub.hasPrompt = false;
      sub.producedMessage = false;
    }

    this.subagentByChildId.delete(sub.childAgentId);

    const nextState: Agent["state"] = status === "completed" ? "done" : status === "failed" ? "failed" : "interrupted";
    const existingChild = this.repo.agent(sub.childAgentId);
    if (existingChild) {
      this.updateAgent(sub.childAgentId, {
        ...(cleanTitle && existingChild.titleSource !== "user" ? { title: cleanTitle } : {}),
        state: nextState,
        attention: status === "failed" ? "failure" : null,
        unread: true,
      });
    }

    if (sub.parentItemId) {
      const parentCard = this.item(sub.parentAgentId, sub.parentItemId);
      if (parentCard?.kind === "subagent") {
        this.saveItem({
          ...parentCard,
          title: existingChild?.titleSource === "user" ? existingChild.title : (cleanTitle ?? parentCard.title),
          status,
          summary: cleanSummary ?? parentCard.summary,
        });
      }
    }

    const r = this.runs.get(ownerAgentId);
    if (r) {
      this.repo.afterCommit(() => {
        for (const [reqId, pending] of [...r.requests.entries()]) {
          if (pending.targetAgentId === sub.childAgentId) {
            r.requests.delete(reqId);
          }
        }
        if (!r.turn && !this.hasActiveSubagents(r) && r.requests.size === 0) {
          this.touchIdle(ownerAgentId);
        }
      });
    }
  }

  /** Finalizes open projected subagents for an owning Agent run. Inside `repo.write()`. */
  private finalizeOpenSubagents(
    ownerAgentId: string,
    status: "completed" | "failed" | "interrupted",
    includeBackground: boolean,
  ): void {
    const r = this.runs.get(ownerAgentId);
    if (!r || r.subagents.size === 0) return;
    for (const sub of r.subagents.values()) {
      if (!sub.turn) continue;
      if (!includeBackground && sub.background) continue;
      this.finalizeProjectedSubagent(ownerAgentId, sub, status, null, null);
    }
  }

  /** Resolves which Agent + ActiveTurn should receive a streamed content/tool/plan event. */
  private resolveEventTarget(
    ownerAgentId: string,
    subagentId?: string | null,
  ): { targetAgentId: string; targetTurn: ActiveTurn; sub: ActiveSubagent | null } | null {
    const r = this.run(ownerAgentId);
    if (!subagentId) {
      return r.turn ? { targetAgentId: ownerAgentId, targetTurn: r.turn, sub: null } : null;
    }
    let sub = r.subagents.get(subagentId);
    if (!sub || !sub.turn) {
      if (!r.turn && !sub) return null;
      sub = this.repo.write(() => this.ensureProjectedSubagent(ownerAgentId, subagentId, {}));
    }
    return sub.turn ? { targetAgentId: sub.childAgentId, targetTurn: sub.turn, sub } : null;
  }

  /** Resolves where an approval/question request should be persisted (supporting active background subagents). */
  private resolveRequestTarget(
    ownerAgentId: string,
    subagentId?: string | null,
  ): {
    targetAgentId: string;
    targetTurn: ActiveTurn | null;
    fallbackTurnId: string | null;
    sub: ActiveSubagent | null;
  } | null {
    const r = this.run(ownerAgentId);
    if (subagentId) {
      const subTarget = this.resolveEventTarget(ownerAgentId, subagentId);
      if (subTarget) {
        return {
          targetAgentId: subTarget.targetAgentId,
          targetTurn: subTarget.targetTurn,
          fallbackTurnId: null,
          sub: subTarget.sub,
        };
      }
      if (r.turn) {
        return { targetAgentId: ownerAgentId, targetTurn: r.turn, fallbackTurnId: null, sub: null };
      }
      const latestTurn = this.repo.latestTurn(ownerAgentId);
      if (latestTurn) {
        return { targetAgentId: ownerAgentId, targetTurn: null, fallbackTurnId: latestTurn.id, sub: null };
      }
      return null;
    }
    return r.turn ? { targetAgentId: ownerAgentId, targetTurn: r.turn, fallbackTurnId: null, sub: null } : null;
  }

  /** Resolves which Agent + ActiveTurn owns an existing tool call ID (supporting child subagents). */
  private resolveToolTarget(
    ownerAgentId: string,
    callId: string,
    subagentId?: string | null,
  ): { targetAgentId: string; targetTurn: ActiveTurn; itemId: string } | null {
    const r = this.run(ownerAgentId);
    if (subagentId) {
      const sub = r.subagents.get(subagentId);
      const id = sub?.turn?.tools.get(callId);
      if (sub?.turn && id) return { targetAgentId: sub.childAgentId, targetTurn: sub.turn, itemId: id };
    }
    const parentId = r.turn?.tools.get(callId);
    if (r.turn && parentId) return { targetAgentId: ownerAgentId, targetTurn: r.turn, itemId: parentId };
    for (const sub of r.subagents.values()) {
      const id = sub.turn?.tools.get(callId);
      if (sub.turn && id) return { targetAgentId: sub.childAgentId, targetTurn: sub.turn, itemId: id };
    }
    return null;
  }

  /** Applies an incoming native title while respecting explicit user renames and preventing echo loops. */
  private applyNativeTitle(agentId: string, rawTitle: string, source: "auto" | "native" | "user"): boolean {
    const clean = sanitizeNativeTitle(rawTitle);
    if (!clean) return false;
    return this.repo.write(() => {
      const agent = this.repo.agent(agentId);
      if (!agent || agent.archived || isNativeSubagent(agent)) return false;
      if (agent.title === clean) {
        const patch: Partial<Agent> = {};
        if (agent.pendingNativeTitle === clean) patch.pendingNativeTitle = null;
        if (!agent.titleSource || agent.titleSource === "default") {
          patch.titleSource = source === "user" ? "user" : "native";
        }
        if (Object.keys(patch).length > 0) this.updateAgent(agentId, patch, { touchUpdatedAt: false });
        return false;
      }
      if (agent.titleSource === "user") {
        if (agent.pendingNativeTitle || source !== "user") return false;
      }
      this.updateAgent(
        agentId,
        {
          title: clean,
          titleSource: source === "user" ? "user" : "native",
        },
        { touchUpdatedAt: false },
      );
      return true;
    });
  }

  /** Serializes native session rename write-backs for a given Agent. */
  syncNativeTitle(agentId: string, title: string, liveSession?: AgentSession | null): Promise<void> {
    const prev = this.titleSyncChains.get(agentId) ?? Promise.resolve();
    const task = prev.catch(() => {}).then(() => this.runNativeTitleSync(agentId, title, liveSession ?? null));
    const tracked = task.finally(() => {
      if (this.titleSyncChains.get(agentId) === tracked) {
        this.titleSyncChains.delete(agentId);
      }
    });
    this.titleSyncChains.set(agentId, tracked);
    return tracked;
  }

  private async runNativeTitleSync(
    agentId: string,
    title: string,
    explicitSession: AgentSession | null,
  ): Promise<void> {
    if (this.closing || this.draining) return;
    const agent = this.repo.agent(agentId);
    if (!agent || agent.archived || isNativeSubagent(agent)) return;
    if (agent.pendingNativeTitle !== title) return;

    const clearPendingIfMatching = () => {
      if (this.closing) return;
      this.repo.write(() => {
        const latest = this.repo.agent(agentId);
        if (latest && latest.pendingNativeTitle === title) {
          this.updateAgent(agentId, { pendingNativeTitle: null }, { touchUpdatedAt: false });
        }
      });
    };

    const adapter = this.executors.adapter(agent.executor);
    const session = explicitSession ?? this.runs.get(agentId)?.session ?? null;

    if (session) {
      if (!session.setTitle) {
        if (!this.executorCapabilities(agent.executor, adapter)?.renameNativeSession) clearPendingIfMatching();
        return;
      }
      try {
        const res = await session.setTitle(title);
        if (res === false) {
          clearPendingIfMatching();
          return;
        }
        clearPendingIfMatching();
      } catch (err) {
        if (err instanceof AgentFailure && err.code === "unsupported") {
          clearPendingIfMatching();
          return;
        }
        console.warn(`[runtime] ${agentId}: failed to sync native title to live session:`, err);
      }
      return;
    }

    if (!adapter) return;
    if (adapter.renameNativeSession && agent.nativeRef) {
      const ws = this.repo.workspace(agent.workspaceId);
      if (!ws || ws.unavailable) return;
      const rawAdoption = this.repo.libraryAdoption(agent.id);
      const agentEnv = this.agentHooks?.envForAgent?.(agent.id) ?? {};
      const authLaunch = this.agentHooks?.launchAuthForAgent?.(agent, rawAdoption) ?? {
        env: {},
        extraArgs: [],
        binaryOverride: null,
      };
      const mergedEnv = { ...authLaunch.env, ...agentEnv };
      const env = Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined;
      try {
        await adapter.renameNativeSession(agent.nativeRef, title, ws.path, env);
        clearPendingIfMatching();
      } catch (err) {
        if (err instanceof AgentFailure && err.code === "unsupported") {
          clearPendingIfMatching();
          return;
        }
        console.warn(`[runtime] ${agentId}: failed to sync native title offline:`, err);
      }
      return;
    }

    if (!this.executorCapabilities(agent.executor, adapter)?.renameNativeSession) {
      clearPendingIfMatching();
    }
  }

  private async maybeGenerateNativeTitle(agentId: string, session: AgentSession): Promise<void> {
    if (this.closing || this.draining || !session.generateTitle || this.generatingTitles.has(agentId)) return;
    const initial = this.repo.agent(agentId);
    if (
      !initial ||
      initial.archived ||
      isNativeSubagent(initial) ||
      initial.titleSource === "user" ||
      initial.titleSource === "native" ||
      initial.pendingNativeTitle
    ) {
      return;
    }
    const { userText: firstUserText, assistantText: assistantPreview } = this.repo.firstAgentMessagePair
      ? this.repo.firstAgentMessagePair(agentId)
      : (() => {
          const items = this.repo.items(agentId);
          const u = items.find(
            (i): i is ItemOf<"user_message"> => i.kind === "user_message" && i.text.trim().length > 0,
          );
          const a = items.find(
            (i): i is ItemOf<"agent_message"> => i.kind === "agent_message" && i.text.trim().length > 0,
          );
          return { userText: u?.text ?? null, assistantText: a?.text ?? null };
        })();
    const cleanUserText = firstUserText ? stripInjectedPromptEnvelopes(firstUserText).trim() : "";
    if (!cleanUserText && !assistantPreview) return;

    this.generatingTitles.add(agentId);
    try {
      const generated = await session.generateTitle(cleanUserText, assistantPreview);
      if (!generated || this.closing) return;
      const latest = this.repo.agent(agentId);
      if (
        !latest ||
        latest.archived ||
        isNativeSubagent(latest) ||
        latest.titleSource === "user" ||
        latest.titleSource === "native" ||
        latest.pendingNativeTitle
      ) {
        return;
      }
      this.applyNativeTitle(agentId, generated, "auto");
    } catch (err) {
      console.warn(`[runtime] ${agentId}: native title generation failed:`, err);
    } finally {
      this.generatingTitles.delete(agentId);
    }
  }

  private async handle(agentId: string, ev: AgentEvent) {
    const r = this.run(agentId);
    const t = r.turn;
    if (ev.type === "turn.nativeAnchor" && ev.goalContinuation) {
      if (!ev.nativeTurnId) return;
      if (!t) return this.adoptGoalTurn(agentId, ev.nativeTurnId);
      // Only an explicitly dispatched initial goal can claim an existing Host turn.
      // Ignore replayed anchors without overwriting an unrelated user prompt.
      if (!t.initialGoal || !t.dispatched || t.turn.nativeTurnId) return;
    }
    if (
      t &&
      !t.undeliveredFromAdapter &&
      (ev.type === "turn.nativeAnchor" ||
        ev.type === "text.delta" ||
        ev.type === "text.done" ||
        ev.type === "reasoning.delta" ||
        ev.type === "reasoning.done" ||
        ev.type === "tool.started" ||
        ev.type === "tool.updated" ||
        ev.type === "tool.done" ||
        ev.type === "plan.updated" ||
        ev.type === "permission.requested" ||
        ev.type === "question.requested" ||
        ev.type === "subagent.started")
    ) {
      t.nativeDelivered = true;
      if (t.goalStartTimer) {
        clearTimeout(t.goalStartTimer);
        t.goalStartTimer = undefined;
      }
    }
    switch (ev.type) {
      case "session.ref": {
        if (t && t.freshSessionRetried && !t.speculativeCommitted) {
          t.pendingFreshNativeRef = ev.ref;
          return;
        }
        const current = this.repo.agent(agentId);
        if (current?.pendingNativeFork) {
          if (ev.ref.nativeId === current.pendingNativeFork.sourceNativeRef.nativeId) {
            const message =
              "Native session fork did not return a distinct new session reference; aborted to protect parent session";
            const s = r.session;
            r.session = null;
            r.sessionExecutor = null;
            r.sessionAuthFingerprint = null;
            r.sessionAdoptionFingerprint = null;
            void this.closeSessionRef(agentId, s);
            if (t) {
              this.repo.write(() => {
                this.addItem(agentId, { kind: "error", code: "protocol_error", message, retryable: false });
                this.endTurn(agentId, "failed", message);
              });
            }
            return;
          }
          this.repo.write(() => this.promotePendingNativeFork(agentId, ev.ref));
          return;
        }
        const existingSession = current?.nativeSessions?.find(
          (s) => s.executor === ev.ref.executor && s.nativeId === ev.ref.nativeId,
        );
        const nativeSessions = upsertAgentNativeSession(current?.nativeSessions, {
          executor: ev.ref.executor,
          nativeId: ev.ref.nativeId,
          ...(current?.poolLease?.targetKey ? { authTargetKey: current.poolLease.targetKey } : {}),
          lastSyncedTurnIndex: existingSession?.lastSyncedTurnIndex ?? 0,
          lastSyncedTurnId: existingSession?.lastSyncedTurnId ?? null,
          resumable: true,
          updatedAt: this.now(),
        });
        this.repo.write(() =>
          this.updateAgent(agentId, { nativeRef: ev.ref, nativeSessions }, { touchUpdatedAt: false }),
        );
        return;
      }
      case "session.title": {
        this.applyNativeTitle(agentId, ev.title, ev.source ?? "native");
        return;
      }
      case "session.mode": {
        const agent = this.repo.agent(agentId);
        if (!agent) return;
        // A native mode notification cannot authorize leaving a Host read-only fence.
        // Stop the exact turn and re-open under the persisted policy before any further work.
        if (agent.permissionMode === "read-only" && ev.mode !== "read-only") {
          r.permissionModeDirty = true;
          r.autoApproveTurnId = null;
          if (t) await this.stop(agentId, t.turn.id, { forceOnCancelError: true });
          else this.closeIdle(agentId);
          return;
        }
        // A launch-only change requested by the user wins over late mode echoes.
        if (r.permissionModeDirty) return;
        const adapter = this.executors.adapter(agent.executor);
        const caps = this.executorCapabilities(agent.executor, adapter);
        if (caps && !caps.permissionModes.includes(ev.mode)) return;
        r.sessionPermissionMode = ev.mode;
        r.permissionModeDirty = false;
        if (agent.permissionMode !== ev.mode) {
          this.repo.write(() => this.updateAgent(agentId, { permissionMode: ev.mode }, { touchUpdatedAt: false }));
        }
        return;
      }
      case "session.model": {
        const agent = this.repo.agent(agentId);
        if (!agent) return;
        // A native config notification describes the open session. It may arrive after the
        // user saved a different selection for the next prompt. Keep that selection intact.
        const pending =
          agent.model !== r.modelSelection.model ||
          agent.effort !== r.modelSelection.effort ||
          agent.fast !== r.modelSelection.fast;
        const nextSelection: ModelSelection = {
          model: ev.model !== undefined ? ev.model : r.modelSelection.model,
          effort: ev.effort !== undefined ? ev.effort : r.modelSelection.effort,
          ...(ev.fast !== undefined
            ? { fast: ev.fast }
            : r.modelSelection.fast !== undefined
              ? { fast: r.modelSelection.fast }
              : {}),
        };
        r.modelSelection = nextSelection;
        if (pending) return;
        const patch: Partial<Agent> = {};
        if (ev.model !== undefined && agent.model !== ev.model) patch.model = ev.model;
        if (ev.effort !== undefined && agent.effort !== ev.effort) patch.effort = ev.effort;
        if (ev.fast !== undefined && agent.fast !== ev.fast) patch.fast = ev.fast;
        if (Object.keys(patch).length > 0) {
          this.repo.write(() => this.updateAgent(agentId, patch, { touchUpdatedAt: false }));
        }
        return;
      }
      case "tasks.updated": {
        const agent = this.repo.agent(agentId);
        if (
          !agent?.nativeRef ||
          agent.archived ||
          agent.executor !== r.sessionExecutor ||
          agent.nativeRef.nativeId !== ev.nativeId ||
          r.session?.nativeRef()?.nativeId !== ev.nativeId
        )
          return;
        const nativeTasks = ev.tasks.length ? { nativeId: ev.nativeId, tasks: ev.tasks } : null;
        if (JSON.stringify(agent.nativeTasks ?? null) === JSON.stringify(nativeTasks)) return;
        this.repo.write(() => this.updateAgent(agentId, { nativeTasks }, { touchUpdatedAt: false }));
        r.hasNativeTasks = nativeTasks !== null;
        this.touchIdle(agentId);
        return;
      }
      case "goal.updated": {
        const agent = this.repo.agent(agentId);
        const adapter = agent && this.executors.adapter(agent.executor);
        const capabilities = agent && adapter && this.executorCapabilities(agent.executor, adapter);
        if (
          (!capabilities?.goals && !capabilities?.goalState) ||
          !agent?.nativeRef ||
          agent.executor !== agent.nativeRef.executor ||
          r.session?.nativeRef()?.nativeId !== ev.nativeId ||
          agent.nativeRef.nativeId !== ev.nativeId ||
          agent.nativeRef.executor !== r.sessionExecutor ||
          (ev.goal && ev.goal.nativeId !== ev.nativeId)
        )
          return;
        const stoppedBeforeStart = t?.goalStartTimer && ev.goal?.status !== "active";
        const prevGoal = agent.nativeGoal ?? null;
        let nextGoal: NativeGoal | null = ev.goal;
        if (nextGoal?.status === "complete" && nextGoal.completedTurnId === undefined) {
          const sameObjective = prevGoal?.nativeId === nextGoal.nativeId && prevGoal.objective === nextGoal.objective;
          const completedTurnId =
            (prevGoal?.status === "complete" && sameObjective ? prevGoal.completedTurnId : undefined) ??
            t?.turn.id ??
            this.repo.latestTurn(agentId)?.id ??
            null;
          if (completedTurnId) {
            nextGoal = { ...nextGoal, completedTurnId };
          }
        }
        const changed = JSON.stringify(prevGoal) !== JSON.stringify(nextGoal);
        if (!changed && !stoppedBeforeStart) return;
        this.repo.write(() => {
          if (changed) this.updateAgent(agentId, { nativeGoal: nextGoal }, { touchUpdatedAt: false });
          if (stoppedBeforeStart) this.endTurn(agentId, "interrupted", "Native goal stopped before its turn started");
        });
        return;
      }
      case "turn.steerEcho": {
        const steer = t?.liveSteers?.at(-1);
        if (!steer || steer.itemId !== ev.inputItemId || steer.echoedAt !== undefined) return;
        steer.echoedAt = performance.now();
        steer.guard.echoed?.();
        steer.guard.timing?.("steerEcho", steer.echoedAt - steer.sentAt);
        return;
      }
      case "turn.nativeAnchor": {
        const patch: Partial<Turn> = {};
        if (ev.runtimeModel && t && (!t.turn.nativeTurnId || t.turn.nativeTurnId === ev.nativeTurnId))
          patch.runtimeModel = ev.runtimeModel;
        if (ev.nativeTurnId !== undefined) patch.nativeTurnId = ev.nativeTurnId;
        if (ev.nativeEntryId !== undefined) patch.nativeEntryId = ev.nativeEntryId;
        if (Object.keys(patch).length === 0) return;
        if (t) {
          t.turn = { ...t.turn, ...patch };
          this.repo.write(() => this.repo.saveTurn(t.turn));
        } else {
          const lastTurn = this.repo.latestTurn(agentId);
          if (lastTurn && lastTurn.index > 0) {
            this.repo.write(() => this.repo.saveTurn({ ...lastTurn, ...patch }));
          }
        }
        return;
      }
      case "commands.updated": {
        const agent = this.repo.agent(agentId);
        if (agent) this.agentHooks?.onCommandsUpdated?.(agent, ev.commands);
        return;
      }
      case "context.compacted": {
        const cleanSummary = ev.summary?.trim() || null;
        const tokenRange =
          ev.tokensBefore !== null && ev.tokensBefore > 0 && ev.tokensAfter !== null && ev.tokensAfter >= 0
            ? `${ev.tokensBefore} → ${ev.tokensAfter} tokens`
            : ev.tokensBefore !== null && ev.tokensBefore > 0
              ? `from ${ev.tokensBefore} tokens`
              : ev.tokensAfter !== null && ev.tokensAfter > 0
                ? `to ${ev.tokensAfter} tokens`
                : null;
        const text =
          tokenRange && cleanSummary
            ? `Context compacted (${tokenRange}): ${cleanSummary}`
            : cleanSummary
              ? `Context compacted: ${cleanSummary}`
              : tokenRange
                ? `Context compacted (${tokenRange})`
                : "Context compacted";
        this.repo.write(() => {
          if (t) {
            this.addItem(agentId, { kind: "note", text });
          } else {
            const lastTurn = this.repo.latestTurn(agentId);
            if (lastTurn) {
              const nextOrder =
                (this.repo.maxItemOrder
                  ? this.repo.maxItemOrder(agentId, lastTurn.id)
                  : this.repo
                      .itemsForTurns(agentId, [lastTurn.id], false)
                      .reduce((max, i) => Math.max(max, i.order), -1)) + 1;
              this.repo.saveItem({
                id: newId("i"),
                agentId,
                turnId: lastTurn.id,
                order: nextOrder,
                createdAt: this.now(),
                kind: "note",
                text,
              });
            }
          }
          // Never flush a throttled pre-compaction sample over this boundary at turn end.
          if (t) {
            t.pendingContextUsage = null;
            t.lastContextPersistAt = 0;
          }
          this.applyCompactionUsage(agentId, ev.tokensBefore, ev.tokensAfter);
        });
        if (r.compactWaiter && !r.compactWaiter.settled) {
          r.compactWaiter.settled = true;
          r.compactWaiter.result = {
            summary: cleanSummary,
            tokensBefore: ev.tokensBefore,
            tokensAfter: ev.tokensAfter,
          };
          r.compactWaiter.resolve();
        }
        return;
      }
      case "usage": {
        const scope = ev.scope ?? "both";
        const inputTokens = Number.isFinite(ev.inputTokens) ? Math.max(0, Math.trunc(ev.inputTokens)) : 0;
        const outputTokens = Number.isFinite(ev.outputTokens) ? Math.max(0, Math.trunc(ev.outputTokens)) : 0;
        const cacheReadTokens =
          typeof ev.cacheReadTokens === "number" && Number.isFinite(ev.cacheReadTokens)
            ? Math.max(0, Math.trunc(ev.cacheReadTokens))
            : 0;
        const cacheWriteTokens =
          typeof ev.cacheWriteTokens === "number" && Number.isFinite(ev.cacheWriteTokens)
            ? Math.max(0, Math.trunc(ev.cacheWriteTokens))
            : 0;
        const reasoningTokens =
          typeof ev.reasoningTokens === "number" && Number.isFinite(ev.reasoningTokens)
            ? Math.max(0, Math.trunc(ev.reasoningTokens))
            : 0;
        const rawContextWindow =
          typeof ev.contextWindow === "number" && Number.isFinite(ev.contextWindow) && Math.trunc(ev.contextWindow) > 0
            ? Math.trunc(ev.contextWindow)
            : null;
        const rawContextTokens =
          typeof ev.contextTokens === "number" && Number.isFinite(ev.contextTokens)
            ? Math.max(0, Math.trunc(ev.contextTokens))
            : null;
        const costUsd =
          typeof ev.costUsd === "number" && Number.isFinite(ev.costUsd) && ev.costUsd >= 0 ? ev.costUsd : null;
        const nowTs = this.now();
        const curAgent = this.agent(agentId);
        const contextWindow =
          rawContextWindow ?? curAgent.lastContextUsage?.contextWindow ?? curAgent.usage?.contextWindow ?? null;

        if (scope === "context") {
          const ctxTokens = rawContextTokens ?? inputTokens;
          const parsed = ContextUsage.safeParse({
            inputTokens: ctxTokens,
            outputTokens: 0,
            contextWindow,
            updatedAt: nowTs,
          });
          if (!parsed.success) return;
          if (t && (ctxTokens > 0 || (costUsd !== null && costUsd > 0))) {
            t.contextUsageFallback = {
              turnId: t.turn.id,
              agentId,
              executor: curAgent.executor,
              model: curAgent.model,
              inputTokens: ctxTokens,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              contextWindow,
              costUsd,
              updatedAt: nowTs,
            };
          }
          // A delayed occupancy sample completes the boundary without reviving the prior turn's I/O.
          const pendingCompaction =
            curAgent.lastContextUsage?.contextTokens == null ? curAgent.lastContextUsage?.compaction : undefined;
          const existingTurnUsage = pendingCompaction ? null : (t?.usage ?? null);
          const nextLastContextUsage: NonNullable<Agent["lastContextUsage"]> = existingTurnUsage
            ? {
                inputTokens: existingTurnUsage.inputTokens,
                outputTokens: existingTurnUsage.outputTokens,
                ...(existingTurnUsage.cacheReadTokens > 0
                  ? { cacheReadTokens: existingTurnUsage.cacheReadTokens }
                  : {}),
                ...(existingTurnUsage.cacheWriteTokens > 0
                  ? { cacheWriteTokens: existingTurnUsage.cacheWriteTokens }
                  : {}),
                ...(existingTurnUsage.reasoningTokens && existingTurnUsage.reasoningTokens > 0
                  ? { reasoningTokens: existingTurnUsage.reasoningTokens }
                  : {}),
                contextTokens: ctxTokens,
                breakdownAvailable: true,
                contextWindow,
                ...(costUsd !== null
                  ? { costUsd }
                  : existingTurnUsage.costUsd !== null
                    ? { costUsd: existingTurnUsage.costUsd }
                    : {}),
                updatedAt: nowTs,
              }
            : {
                inputTokens: ctxTokens,
                outputTokens: 0,
                contextTokens: ctxTokens,
                ...(pendingCompaction ? { compaction: pendingCompaction } : {}),
                breakdownAvailable: false,
                contextWindow,
                ...(costUsd !== null ? { costUsd } : {}),
                updatedAt: nowTs,
              };
          // Persist the 1st mid-turn context usage immediately, then throttle subsequent mid-turn SQLite writes
          // to at most once every 1.5s (always flushed at turn end).
          if (t && t.lastContextPersistAt !== undefined && nowTs - t.lastContextPersistAt < 1_500) {
            t.pendingContextUsage = { usage: parsed.data, lastContextUsage: nextLastContextUsage };
            return;
          }
          if (t) {
            t.lastContextPersistAt = nowTs;
            t.pendingContextUsage = null;
          }
          this.repo.write(() => {
            this.updateAgent(
              agentId,
              { usage: parsed.data, lastContextUsage: nextLastContextUsage },
              { touchUpdatedAt: false },
            );
          });
          return;
        }

        const latestKnownCtxTokens =
          t?.pendingContextUsage?.lastContextUsage.contextTokens ?? curAgent.lastContextUsage?.contextTokens;
        const prevCtxTokens =
          scope === "turn"
            ? (rawContextTokens ??
              (typeof latestKnownCtxTokens === "number" && latestKnownCtxTokens > 0 ? latestKnownCtxTokens : null))
            : null;
        const parsed = ContextUsage.safeParse({
          inputTokens: prevCtxTokens ?? inputTokens,
          outputTokens: prevCtxTokens !== null ? 0 : outputTokens,
          contextWindow,
          updatedAt: nowTs,
        });
        if (!parsed.success) return;
        const contextUsage = parsed.data;
        this.repo.write(() => {
          if (t) {
            const usage: TurnUsage = {
              turnId: t.turn.id,
              agentId,
              executor: curAgent.executor,
              model: curAgent.model,
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
              ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
              contextWindow,
              costUsd,
              updatedAt: nowTs,
            };
            t.usage = usage;
            t.contextUsageFallback = null;
            t.pendingContextUsage = null;
            t.turn = { ...t.turn, usage };
            this.repo.saveTurn(t.turn);
            this.repo.saveTurnUsage(t.turn.id, agentId, usage);
          }
          this.updateAgent(
            agentId,
            {
              usage: contextUsage,
              lastContextUsage: {
                inputTokens,
                outputTokens,
                ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
                ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
                ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
                ...(prevCtxTokens !== null ? { contextTokens: prevCtxTokens } : {}),
                breakdownAvailable: true,
                contextWindow,
                ...(costUsd !== null ? { costUsd } : {}),
                updatedAt: nowTs,
              },
            },
            { touchUpdatedAt: false },
          );
        });
        return;
      }
      case "subagent.started": {
        const { parentTurn } = this.resolveSubagentParent(agentId, ev.parentSubagentId);
        if (!parentTurn && !r.subagents.has(ev.subagentId)) return;
        this.repo.write(() => {
          if (t && t.freshSessionRetried && !t.speculativeCommitted) {
            this.commitSpeculativeFreshSession(agentId, t, true);
          }
          this.ensureProjectedSubagent(agentId, ev.subagentId, {
            parentSubagentId: ev.parentSubagentId ?? null,
            parentToolCallId: ev.parentToolCallId,
            title: ev.title,
            role: ev.role ?? null,
            prompt: ev.prompt ?? null,
            model: ev.model ?? null,
            background: ev.background,
          });
        });
        return;
      }
      case "subagent.updated": {
        let sub = r.subagents.get(ev.subagentId);
        if (!sub && !t) return;
        this.repo.write(() => {
          if (!sub) {
            sub = this.ensureProjectedSubagent(agentId, ev.subagentId, {
              title: ev.title ?? null,
              role: ev.role ?? null,
              model: ev.model ?? null,
              background: ev.background,
            });
          }
          if (ev.background !== undefined) sub.background = ev.background;
          const cleanTitle = ev.title?.trim() || null;
          const cleanRole = ev.role?.trim() || null;
          const cleanModel = ev.model?.trim() || null;
          const child = this.repo.agent(sub.childAgentId);
          if (child) {
            const nextState =
              ev.status === "waiting"
                ? "waiting"
                : ev.status === "running"
                  ? "running"
                  : ev.status === "idle"
                    ? "idle"
                    : child.state;
            const prevMeta = child.nativeSubagent;
            const nextMeta = prevMeta
              ? {
                  ...prevMeta,
                  ...(cleanRole !== null ? { role: cleanRole } : {}),
                  ...(sub.background ? { background: true } : {}),
                }
              : prevMeta;
            this.updateAgent(
              sub.childAgentId,
              {
                ...(cleanTitle && child.titleSource !== "user" ? { title: cleanTitle } : {}),
                ...(cleanRole !== null ? { profile: cleanRole } : {}),
                ...(cleanModel !== null ? { model: cleanModel } : {}),
                ...(nextMeta !== undefined ? { nativeSubagent: nextMeta } : {}),
                state: nextState,
              },
              { touchUpdatedAt: nextState !== child.state },
            );
          }
          if (sub.parentItemId) {
            const cur = this.item(sub.parentAgentId, sub.parentItemId);
            if (cur?.kind === "subagent") {
              this.saveItem({
                ...cur,
                title: child?.titleSource === "user" ? child.title : (cleanTitle ?? cur.title),
                ...(cleanRole !== null ? { role: cleanRole } : {}),
                ...(cleanModel !== null ? { model: cleanModel } : {}),
                ...(sub.background ? { background: true } : {}),
                summary: ev.summary !== undefined ? ev.summary : cur.summary,
              });
            }
          }
        });
        return;
      }
      case "subagent.done": {
        const existing = r.subagents.get(ev.subagentId);
        if (!existing && !t) return;
        if (!existing && !ev.title && !ev.summary && !ev.output) return;
        this.repo.write(() => {
          const sub =
            existing ??
            this.ensureProjectedSubagent(agentId, ev.subagentId, {
              title: ev.title ?? null,
            });
          this.finalizeProjectedSubagent(
            agentId,
            sub,
            ev.status,
            ev.summary ?? null,
            ev.output ?? null,
            ev.title ?? null,
          );
        });
        return;
      }
      case "text.delta":
      case "reasoning.delta": {
        const target = this.resolveEventTarget(agentId, ev.subagentId);
        if (!target) return;
        if (!target.sub && target.targetTurn.freshSessionRetried && !target.targetTurn.speculativeCommitted) {
          this.commitSpeculativeFreshSession(agentId, target.targetTurn);
        }
        const kind = ev.type === "text.delta" ? "agent_message" : "reasoning";
        const computerLiveInputId =
          !target.sub && ev.type === "text.delta"
            ? this.liveText(target.targetTurn, ev.key, ev.delta, ev.afterInputId)
            : undefined;
        if (target.sub && kind === "agent_message" && ev.delta.trim().length > 0) {
          target.sub.producedMessage = true;
        }
        const cur = this.streamed(target.targetAgentId, target.targetTurn, ev.key, kind);
        if (cur) {
          if (!target.sub && target.targetTurn.turn.retryNotice) {
            this.repo.write(() => this.clearRetryNoticeIfSet(target.targetTurn));
          }
          this.growInline(cur, "text", ev.delta);
        } else
          this.repo.write(() => {
            if (!target.sub) this.clearRetryNoticeIfSet(target.targetTurn);
            const item = this.addItem(
              target.targetAgentId,
              {
                kind,
                ...(computerLiveInputId ? { computerLiveInputId } : {}),
                text: ev.delta,
                streaming: true,
              },
              target.targetTurn,
            );
            target.targetTurn.keys.set(`${kind}:${ev.key}`, item.id);
          });
        return;
      }
      case "text.done":
      case "reasoning.done": {
        const target = this.resolveEventTarget(agentId, ev.subagentId);
        if (!target) return;
        if (!target.sub && target.targetTurn.freshSessionRetried && !target.targetTurn.speculativeCommitted) {
          this.commitSpeculativeFreshSession(agentId, target.targetTurn);
        }
        const kind = ev.type === "text.done" ? "agent_message" : "reasoning";
        const computerLiveInputId =
          !target.sub && ev.type === "text.done"
            ? this.liveText(target.targetTurn, ev.key, ev.text, ev.afterInputId)
            : undefined;
        if (target.sub && kind === "agent_message" && ev.text.trim().length > 0) {
          target.sub.producedMessage = true;
        }
        const cur = this.streamed(target.targetAgentId, target.targetTurn, ev.key, kind);
        this.repo.write(() => {
          if (cur && (cur.kind === "agent_message" || cur.kind === "reasoning")) {
            this.saveItem({ ...cur, text: ev.text || cur.text, streaming: false });
          } else if (ev.text) {
            const item = this.addItem(
              target.targetAgentId,
              {
                kind,
                ...(computerLiveInputId ? { computerLiveInputId } : {}),
                text: ev.text,
                streaming: false,
              },
              target.targetTurn,
            );
            target.targetTurn.keys.set(`${kind}:${ev.key}`, item.id);
          }
        });
        return;
      }
      case "tool.started": {
        const target = this.resolveEventTarget(agentId, ev.subagentId);
        if (!target) return;
        this.repo.write(() => {
          if (!target.sub && target.targetTurn.freshSessionRetried && !target.targetTurn.speculativeCommitted) {
            this.commitSpeculativeFreshSession(agentId, target.targetTurn, true);
          }
          if (!target.sub) this.clearRetryNoticeIfSet(target.targetTurn);
          const existingId = target.targetTurn.tools.get(ev.callId);
          if (existingId) {
            const cur = this.item(target.targetAgentId, existingId);
            if (cur?.kind === "tool_call" && cur.status === "running") {
              const nextToolKind = ev.toolKind;
              const nextInput = ev.input ? compactToolInput(ev.input) : cur.input;
              this.saveItem({
                ...cur,
                toolKind: nextToolKind,
                title: ev.title || cur.title,
                input: stripRedundantEditToolInput(nextToolKind, nextInput, cur.diffs),
                locations: ev.locations.length ? ev.locations : cur.locations,
              });
            }
            return;
          }
          const item = this.addItem(
            target.targetAgentId,
            {
              kind: "tool_call",
              callId: ev.callId,
              toolKind: ev.toolKind,
              title: ev.title,
              input: compactToolInput(ev.input),
              output: "",
              status: "running",
              exitCode: null,
              locations: ev.locations,
              diffs: [],
            },
            target.targetTurn,
          );
          target.targetTurn.tools.set(ev.callId, item.id);
        });
        return;
      }
      case "tool.updated": {
        const resolved = this.resolveToolTarget(agentId, ev.callId, ev.subagentId);
        if (!resolved) return;
        const cur = this.item(resolved.targetAgentId, resolved.itemId);
        if (cur?.kind !== "tool_call") return;
        if (
          ev.toolKind !== undefined ||
          ev.title !== null ||
          ev.input !== undefined ||
          ev.diffs !== null ||
          ev.locations != null ||
          ev.nestedCalls != null
        ) {
          const nextToolKind = ev.toolKind ?? cur.toolKind;
          const nextDiffs = ev.diffs ? compactFileDiffs(ev.diffs) : cur.diffs;
          const boundedInput = ev.input !== undefined ? compactToolInput(ev.input) : cur.input;
          const nextInput = stripRedundantEditToolInput(nextToolKind, boundedInput, nextDiffs);
          this.repo.write(() =>
            this.saveItem({
              ...cur,
              toolKind: nextToolKind,
              title: ev.title || cur.title,
              input: nextInput,
              diffs: nextDiffs,
              ...(ev.locations != null ? { locations: ev.locations } : {}),
              ...(ev.nestedCalls != null ? { nestedCalls: ev.nestedCalls } : {}),
            }),
          );
        }
        if (ev.outputDelta) await this.grow(this.item(resolved.targetAgentId, cur.id) ?? cur, "output", ev.outputDelta);
        return;
      }
      case "tool.done": {
        const resolved = this.resolveToolTarget(agentId, ev.callId, ev.subagentId);
        if (!resolved) return;
        const cur = this.item(resolved.targetAgentId, resolved.itemId);
        if (cur?.kind !== "tool_call") return;
        const activeSpill = this.toolSpills.get(cur.id);
        this.toolSpills.delete(cur.id);
        let preview: string;
        let truncated: boolean;
        let totalBytes: number;
        if (activeSpill && ev.output === null) {
          preview = activeSpill.spill.preview();
          truncated = true;
          totalBytes = activeSpill.spill.totalBytes;
          void activeSpill.spill.finish().catch(() => {});
        } else {
          const rawFull = ev.output ?? cur.output;
          if (rawFull && !this.commandOutputs?.snapshot?.(resolved.targetAgentId, cur.id)) {
            this.commandOutputs?.append(resolved.targetAgentId, cur.id, rawFull);
          }
          const result = truncateToolOutput(rawFull);
          preview = result.preview;
          truncated = result.truncated;
          totalBytes = result.totalBytes;
          if (truncated) {
            await this.toolOutputs?.writeFullAsync(resolved.targetAgentId, cur.id, rawFull);
          } else if (activeSpill) {
            void activeSpill.spill.finish().catch(() => {});
          }
        }
        this.commandOutputs?.complete(resolved.targetAgentId, cur.id, ev.status === "completed" ? 0 : 1);
        const finalNestedCalls =
          ev.nestedCalls != null
            ? ev.nestedCalls
            : settleRunningNestedCalls(cur.nestedCalls, ev.status === "completed" ? "completed" : "cancelled");
        const finalDiffs = ev.diffs ? compactFileDiffs(ev.diffs) : cur.diffs;
        const finalToolKind = ev.details?.toolKind ?? cur.toolKind;
        const boundedInput = ev.details?.input !== undefined ? compactToolInput(ev.details.input) : cur.input;
        const finalInput = stripRedundantEditToolInput(finalToolKind, boundedInput, finalDiffs);
        const { outputTruncated: prevOutputTruncated, outputTotalBytes: prevOutputTotalBytes, ...curBase } = cur;
        const outputTruncationPatch = truncated
          ? { outputTruncated: true as const, outputTotalBytes: totalBytes }
          : ev.output !== null
            ? { outputTruncated: false as const }
            : {
                ...(prevOutputTruncated !== undefined ? { outputTruncated: prevOutputTruncated } : {}),
                ...(prevOutputTotalBytes !== undefined ? { outputTotalBytes: prevOutputTotalBytes } : {}),
              };
        this.repo.write(() =>
          this.saveItem({
            ...curBase,
            toolKind: finalToolKind,
            title: ev.details?.title || cur.title,
            input: finalInput,
            status: ev.status,
            output: preview,
            ...outputTruncationPatch,
            exitCode: ev.exitCode,
            completedAt: this.now(),
            diffs: finalDiffs,
            ...(ev.locations != null ? { locations: ev.locations } : {}),
            ...(finalNestedCalls !== undefined ? { nestedCalls: finalNestedCalls } : {}),
          }),
        );
        return;
      }
      case "plan.updated": {
        const target = this.resolveEventTarget(agentId, ev.subagentId);
        if (!target) return;
        this.repo.write(() => {
          const cur = target.targetTurn.planItemId
            ? this.item(target.targetAgentId, target.targetTurn.planItemId)
            : null;
          if (cur?.kind === "plan") this.saveItem({ ...cur, entries: ev.entries });
          else
            target.targetTurn.planItemId = this.addItem(
              target.targetAgentId,
              { kind: "plan", entries: ev.entries },
              target.targetTurn,
            ).id;
        });
        return;
      }
      case "permission.requested": {
        if (r.requests.has(ev.requestId)) return;
        const reqTarget = this.resolveRequestTarget(agentId, ev.subagentId);
        if (!reqTarget) return;
        const automatic =
          t &&
          !t.stopping &&
          r.autoApproveTurnId === t.turn.id &&
          this.agent(agentId).permissionMode === "full" &&
          r.session &&
          automaticApprovalOption(ev.options) &&
          this.canAutoApprove(r.session, ev.requestId, "full");
        this.repo.write(() => {
          const toolResolved = ev.toolCallId ? this.resolveToolTarget(agentId, ev.toolCallId, ev.subagentId) : null;
          const toolItem = toolResolved ? this.item(toolResolved.targetAgentId, toolResolved.itemId) : null;
          const wsPath = this.repo.workspace(this.agent(agentId).workspaceId)?.path ?? null;
          const riskView =
            ev.riskView ??
            classifyApprovalRisk({
              title: ev.title,
              detail: ev.detail,
              toolKind: toolItem?.kind === "tool_call" ? toolItem.toolKind : null,
              cwd: wsPath,
            });
          const body = {
            kind: "permission_request" as const,
            requestId: ev.requestId,
            toolCallId: ev.toolCallId,
            title: ev.title,
            detail: ev.detail,
            riskView,
            options: ev.options,
            status: "pending" as const,
            decision: null,
            decidedAt: null,
          };
          if (automatic && reqTarget.targetTurn) {
            const item = { ...body, ...this.itemIdentity(reqTarget.targetAgentId, reqTarget.targetTurn) };
            r.requests.set(ev.requestId, {
              itemId: item.id,
              targetAgentId: item.agentId,
              kind: "approval",
              answering: false,
              blocking: false,
              automatic: item,
            });
            return;
          }
          const item = reqTarget.targetTurn
            ? this.addItem(reqTarget.targetAgentId, body, reqTarget.targetTurn)
            : reqTarget.fallbackTurnId
              ? this.appendItemToTurn(reqTarget.targetAgentId, reqTarget.fallbackTurnId, body)
              : null;
          if (!item) return;
          r.requests.set(ev.requestId, {
            itemId: item.id,
            targetAgentId: reqTarget.targetAgentId,
            kind: "approval",
            answering: false,
          });
          this.refreshAttention(agentId, undefined, reqTarget.targetAgentId);
        });
        if (automatic && reqTarget.targetTurn) {
          void this.autoApproveRequest(agentId, ev.requestId);
        }
        return;
      }
      case "question.requested": {
        if (r.requests.has(ev.requestId)) return;
        const reqTarget = this.resolveRequestTarget(agentId, ev.subagentId);
        if (!reqTarget) return;
        const replyTo = ev.mode === "message" ? r.session?.nativeRef() : null;
        if (ev.mode === "message" && (!t || ev.subagentId || !replyTo)) return;
        this.repo.write(() => {
          const body = {
            kind: "question" as const,
            requestId: ev.requestId,
            questions: ev.questions,
            ...(ev.mode ? { mode: ev.mode } : {}),
            ...(ev.skipPolicy ? { skipPolicy: ev.skipPolicy } : {}),
            ...(replyTo ? { replyTo } : {}),
            status: "pending" as const,
            answers: null,
          };
          const item = reqTarget.targetTurn
            ? this.addItem(reqTarget.targetAgentId, body, reqTarget.targetTurn)
            : reqTarget.fallbackTurnId
              ? this.appendItemToTurn(reqTarget.targetAgentId, reqTarget.fallbackTurnId, body)
              : null;
          if (!item || ev.mode === "message") return;
          r.requests.set(ev.requestId, {
            itemId: item.id,
            targetAgentId: reqTarget.targetAgentId,
            kind: "question",
            blocking: isBlockingQuestion(ev),
            answering: false,
          });
          this.refreshAttention(agentId, undefined, reqTarget.targetAgentId);
        });
        return;
      }
      case "request.cancelled": {
        const p = r.requests.get(ev.requestId);
        if (!p) return;
        this.repo.write(() => {
          const cur = this.requestItem(p);
          if (cur && (cur.kind === "permission_request" || cur.kind === "question"))
            this.saveItem({ ...cur, status: "cancelled" });
          this.refreshAttention(agentId, ev.requestId, p.targetAgentId);
          this.repo.afterCommit(() => {
            r.requests.delete(ev.requestId);
            if (!r.turn && !this.hasActiveSubagents(r) && r.requests.size === 0) {
              this.touchIdle(agentId);
            }
          });
        });
        return;
      }
    }
    if (!t) {
      if (ev.type === "error") console.error(`[runtime] ${agentId}: ${ev.code}: ${ev.message}`);
      return;
    }
    switch (ev.type) {
      case "status.notice": {
        if (ev.code === "rate_limited") {
          this.recordPassiveRateLimitOnProfile(agentId, ev.retryDelayMs ?? null);
        }
        if (ev.level === "retry") {
          const cleanMsg = ev.message.trim();
          if (!cleanMsg) return;
          this.repo.write(() => {
            t.turn = {
              ...t.turn,
              retryNotice: {
                message: cleanMsg.slice(0, 320),
                code: ev.code ?? null,
                attempt: ev.attempt ?? null,
                maxAttempts: ev.maxAttempts ?? null,
                retryDelayMs: ev.retryDelayMs ?? null,
                at: this.now(),
              },
            };
            this.repo.saveTurn(t.turn);
          });
          return;
        }
        const title = ev.title?.trim() || null;
        const rawMsg = ev.message.trim();
        if (!rawMsg) return;
        const text = title && !rawMsg.startsWith(title) ? `${title}: ${rawMsg}` : rawMsg;
        const bounded = text.length > 600 ? `${text.slice(0, 600)}…` : text;
        t.seenNotices ??= new Set();
        if (t.seenNotices.has(bounded)) return;
        t.seenNotices.add(bounded);
        this.repo.write(() => {
          this.addItem(agentId, { kind: "note", text: bounded });
        });
        return;
      }
      case "turn.done": {
        const activeTurn = r.turn;
        if (activeTurn && ev.undelivered) {
          activeTurn.undeliveredFromAdapter = true;
          activeTurn.nativeDelivered = false;
        }
        let status: TurnStatus = ev.status;
        let message: string | null = ev.message;
        if (this.draining && activeTurn?.shutdownMessage && status === "interrupted") {
          if (this.hasRunningToolCall(agentId, activeTurn.turn.id)) {
            // Native session claimed interrupted while a tool call never reported completion:
            // preserve unknown outcome honestly.
            status = "unknown";
            message = "Host restarted while a tool call was still running; outcome unknown";
          } else {
            message = activeTurn.shutdownMessage;
          }
        }
        let failedCode: AgentErrorCode | null = null;
        let failedUnwrapped: ReturnType<typeof unwrapErrorPayload> | null = null;
        let failedCleanMsg = message ?? "Agent turn failed";
        if (status === "failed" && activeTurn && !activeTurn.hasErrorItem) {
          failedUnwrapped = unwrapErrorPayload(failedCleanMsg);
          failedCleanMsg = failedUnwrapped.message || "Agent turn failed";
          failedCode = classifyAgentFailure(failedCleanMsg, "internal", {
            statusCode: failedUnwrapped.statusCode,
            nativeCode: failedUnwrapped.nativeCode,
          });
          if (this.tryFreshSessionFallback(agentId, r, activeTurn, failedCode, failedCleanMsg)) {
            return;
          }
          const poolFailover = this.tryPoolAccountFailover(
            agentId,
            r,
            activeTurn,
            failedCode,
            failedCleanMsg,
            failedUnwrapped.retryAfterSec,
          );
          if (poolFailover.handled) {
            return;
          }
          if (poolFailover.exhaustedMessage) {
            failedCleanMsg = poolFailover.exhaustedMessage;
            if (poolFailover.exhaustedRetryAfterSec !== undefined) {
              failedUnwrapped = { ...failedUnwrapped, retryAfterSec: poolFailover.exhaustedRetryAfterSec };
            }
          }
        }
        this.repo.write(() => {
          if (status === "completed" && activeTurn?.freshSessionRetried && !activeTurn.speculativeCommitted) {
            this.commitSpeculativeFreshSession(agentId, activeTurn, true);
          }
          if (status === "failed" && activeTurn && !activeTurn.hasErrorItem && failedCode && failedUnwrapped) {
            const recoveryAction = this.resolveRecoveryAction(agentId, failedCode);
            activeTurn.hasErrorItem = true;
            this.addItem(agentId, {
              kind: "error",
              code: failedCode,
              message: failedCleanMsg,
              retryable: isRetryableAgentErrorCode(failedCode),
              ...(recoveryAction ? { recoveryAction } : {}),
              ...(failedUnwrapped.detail ? { detail: failedUnwrapped.detail } : {}),
              ...(failedUnwrapped.nativeCode ? { nativeCode: failedUnwrapped.nativeCode } : {}),
              ...(failedUnwrapped.retryAfterSec !== null ? { retryAfterSec: failedUnwrapped.retryAfterSec } : {}),
            });
            message = failedCleanMsg;
          }
          this.endTurn(agentId, status, message);
        });
        if (status === "completed") {
          this.noteAuthSuccess(agentId, r.sessionAuthFingerprint);
        } else if (status === "failed" && failedCode) {
          if (shouldRecycleSessionOnError(failedCode)) {
            this.recycleSession(agentId, r);
          }
          if (isAccountRecoveryErrorCode(failedCode)) {
            this.noteAuthFailure(agentId);
          }
          if (failedCode === "auth_required") {
            this.handleRuntimeAuthRequired(agentId, failedCleanMsg);
          }
        }
        return;
      }
      case "error": {
        if (this.tryFreshSessionFallback(agentId, r, t, ev.code, ev.message)) {
          return;
        }
        const poolFailover = this.tryPoolAccountFailover(agentId, r, t, ev.code, ev.message, ev.retryAfterSec ?? null);
        if (poolFailover.handled) {
          return;
        }
        const effectiveErrorMsg = poolFailover.exhaustedMessage ?? ev.message;
        const effectiveRetryable = poolFailover.exhaustedMessage ? false : ev.retryable;
        const effectiveRetryAfterSec =
          poolFailover.exhaustedRetryAfterSec !== undefined ? poolFailover.exhaustedRetryAfterSec : ev.retryAfterSec;
        const recoveryAction = this.resolveRecoveryAction(agentId, ev.code);
        if (t) t.hasErrorItem = true;
        this.repo.write(() => {
          this.addItem(agentId, {
            kind: "error",
            code: ev.code,
            message: effectiveErrorMsg,
            retryable: effectiveRetryable,
            ...(recoveryAction ? { recoveryAction } : {}),
            ...(ev.detail ? { detail: ev.detail } : {}),
            ...(ev.nativeCode ? { nativeCode: ev.nativeCode } : {}),
            ...(effectiveRetryAfterSec !== undefined && effectiveRetryAfterSec !== null
              ? { retryAfterSec: effectiveRetryAfterSec }
              : {}),
          });
          this.endTurn(
            agentId,
            ev.code === "transport_lost" ? "unknown" : "failed",
            effectiveErrorMsg,
            ev.code === "transport_lost" ? "transport_lost" : undefined,
          );
        });
        if (shouldRecycleSessionOnError(ev.code)) {
          this.recycleSession(agentId, r);
        }
        if (isAccountRecoveryErrorCode(ev.code)) {
          this.noteAuthFailure(agentId);
        }
        if (ev.code === "auth_required") {
          this.handleRuntimeAuthRequired(agentId, ev.message);
        }
        return;
      }
    }
  }

  /**
   * Reconciles a live `auth_required` turn failure with global executor readiness without falsely
   * locking out healthy executors:
   * - Skips global invalidation when the turn used an agent/workspace/project-scoped credential override.
   * - For multi-provider executors with active accounts, triggers a non-destructive re-probe instead of
   *   wiping all models/accounts on a single unconfigured provider's 401.
   */
  private handleRuntimeAuthRequired(agentId: string, message: string): void {
    const ag = this.repo.agent(agentId);
    if (!ag || ag.authBindingOverride) return;
    const launchAuth = this.agentHooks?.launchAuthForAgent?.(ag, null);
    if (launchAuth?.scopedBinding) return;
    const info = this.executors.info(ag.executor);
    if (
      info?.auth?.topology === "multi-provider" &&
      (info.auth.accounts.length > 0 || info.readiness.status === "ready")
    ) {
      void this.executors.refreshOne(ag.executor).catch(() => {});
      return;
    }
    this.executors.markNeedsLoginAndRefresh(ag.executor, message);
  }

  private expireAutomaticRequests(ownerAgentId: string, targetAgentId: string) {
    for (const pending of this.run(ownerAgentId).requests.values()) {
      if (pending.targetAgentId === targetAgentId && pending.automatic) {
        this.saveItem({ ...pending.automatic, status: "expired" });
      }
    }
  }

  private refreshAttention(agentId: string, closedRequestId?: string, targetAgentId: string = agentId) {
    const r = this.run(agentId);
    const kinds = [...r.requests]
      .filter(([id, p]) => id !== closedRequestId && p.targetAgentId === targetAgentId && p.blocking !== false)
      .map(([, p]) => p.kind);
    const attention: AttentionKind | null = kinds.includes("approval") ? "approval" : (kinds[0] ?? null);
    const a = this.repo.agent(targetAgentId);
    if (!a) return;
    const hasActiveTurn =
      targetAgentId === agentId ? Boolean(r.turn) : Boolean(this.subagentByChildId.get(targetAgentId)?.turn);
    const state = hasActiveTurn ? (attention ? "waiting" : "running") : a.state;
    if (a.attention !== attention || a.state !== state) {
      const updated = this.updateAgent(targetAgentId, { attention, state });
      this.repo.afterCommit(() => {
        try {
          this.agentHooks?.onAgentStateChanged?.(targetAgentId, updated);
        } catch (err) {
          console.error("[host] onAgentStateChanged hook error:", err);
        }
      });
    }
  }

  /** Ends the active turn (inside a Repo.write). */
  private endTurn(
    agentId: string,
    status: TurnStatus,
    message: string | null,
    explicitInterruptionKind?: TurnInterruptionKind,
  ) {
    const r = this.run(agentId);
    const t = r.turn;
    if (!t) return;
    // Finalize projected native subagents before closing the parent turn's own items.
    // Keep background subagents alive when the parent turn completed normally.
    this.finalizeOpenSubagents(agentId, status === "completed" ? "completed" : "interrupted", status !== "completed");
    this.expireAutomaticRequests(agentId, agentId);
    // Persist everything still streaming, then close open requests.
    for (const item of [...this.live.values()]) {
      if (item.agentId !== agentId) continue;
      if (item.kind === "tool_call") {
        const activeSpill = this.toolSpills.get(item.id);
        if (activeSpill) {
          this.toolSpills.delete(item.id);
          const finalized: Item = {
            ...item,
            output: activeSpill.spill.preview(),
            outputTruncated: true,
            outputTotalBytes: activeSpill.spill.totalBytes,
          };
          void activeSpill.spill.finish().catch(() => {});
          this.saveItem(finalized);
          continue;
        }
      }
      this.saveItem(item);
    }
    const currentBeforeEnd = this.repo.agent(agentId);
    const turnItems = this.repo.itemsForTurns(agentId, [t.turn.id], false);
    // An interrupted reply also closes questions still pending from an earlier message in this thread.
    if (status !== "completed") expireMessageQuestions(this.repo, agentId);
    const openToolNames: string[] = [];
    let waitingForHuman = currentBeforeEnd?.state === "waiting";
    for (const i of turnItems) {
      if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming)
        this.saveItem({ ...i, streaming: false });
      if (i.kind === "tool_call" && i.status === "running") {
        if (status !== "completed" && i.title.trim()) openToolNames.push(i.title.trim());
        const activeSpill = this.toolSpills.get(i.id);
        if (activeSpill) {
          this.toolSpills.delete(i.id);
          void activeSpill.spill.finish().catch(() => {});
        }
        const settledNested = settleRunningNestedCalls(
          i.nestedCalls,
          status === "completed" ? "completed" : "cancelled",
        );
        this.saveItem({
          ...i,
          status: status === "completed" ? "completed" : "failed",
          completedAt: this.now(),
          ...(settledNested ? { nestedCalls: settledNested } : {}),
        });
      }
      if (i.kind === "subagent" && i.status === "running" && (!i.background || status !== "completed")) {
        this.saveItem({ ...i, status: status === "completed" ? "completed" : "interrupted" });
      }
      if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending") {
        if (i.kind === "question" && i.mode === "message") continue;
        if (status !== "completed" && (i.kind === "permission_request" || isBlockingQuestion(i)))
          waitingForHuman = true;
        this.saveItem({ ...i, status: "expired" });
      }
    }
    if (!t.usage && t.contextUsageFallback) {
      t.usage = t.contextUsageFallback;
      this.repo.saveTurnUsage(t.turn.id, agentId, t.contextUsageFallback);
    }
    const effectiveInterruptionKind: TurnInterruptionKind | null =
      explicitInterruptionKind ??
      (status === "interrupted" || status === "unknown"
        ? t.shutdownMessage
          ? "host_restart"
          : t.stopping
            ? "user_stop"
            : message?.startsWith("Stopped before archiving")
              ? "archive"
              : null
        : null);
    const nativeDispatched = t.nativeDelivered === true;
    const finished: Turn = {
      ...t.turn,
      status,
      endedAt: this.now(),
      message,
      retryNotice: null,
      nativeDispatched,
      ...(t.usage ? { usage: t.usage } : {}),
      ...(effectiveInterruptionKind ? { interruptionKind: effectiveInterruptionKind } : {}),
      ...(status !== "completed" && openToolNames.length > 0
        ? { interruptedWithOpenTool: true, interruptedToolNames: openToolNames.slice(0, 8) }
        : {}),
      ...(status !== "completed" && waitingForHuman ? { interruptedWaitingForHuman: true } : {}),
    };
    this.repo.saveTurn(finished);
    if (!nativeDispatched) {
      for (const item of this.repo.items(agentId)) {
        if (
          item.kind === "carried_context" &&
          item.deliveryStatus === "injected" &&
          item.injectedTurnId === t.turn.id
        ) {
          this.repo.saveItem({
            ...item,
            deliveryStatus: "pending",
            injectedTurnId: null,
          });
        }
      }
    }
    this.scheduling?.finish(finished);
    const state =
      status === "completed"
        ? "idle"
        : status === "interrupted"
          ? "interrupted"
          : status === "failed"
            ? "failed"
            : "unknown";
    const pendingContextUsage = t.pendingContextUsage ?? null;
    t.pendingContextUsage = null;
    const effectiveLastContextUsage =
      pendingContextUsage?.lastContextUsage ?? currentBeforeEnd?.lastContextUsage ?? null;
    const shouldSyncNativeTurn =
      Boolean(currentBeforeEnd?.nativeRef) &&
      finished.index > 0 &&
      nativeDispatched &&
      status !== "failed" &&
      (status === "completed" || status === "interrupted");
    const syncedSessions =
      shouldSyncNativeTurn && currentBeforeEnd?.nativeRef
        ? upsertAgentNativeSession(currentBeforeEnd.nativeSessions, {
            executor: currentBeforeEnd.nativeRef.executor,
            nativeId: currentBeforeEnd.nativeRef.nativeId,
            ...(currentBeforeEnd.poolLease?.targetKey ? { authTargetKey: currentBeforeEnd.poolLease.targetKey } : {}),
            lastSyncedTurnIndex: finished.index,
            lastSyncedTurnId: finished.id,
            lastContextUsage: effectiveLastContextUsage,
            resumable: true,
            updatedAt: this.now(),
          })
        : undefined;
    const restoredPendingSwitch =
      !nativeDispatched && t.committedPendingSwitch && !currentBeforeEnd?.pendingExecutorSwitch
        ? t.committedPendingSwitch
        : undefined;
    if (status === "completed" && t.poolId && t.poolMemberId && this.agentHooks?.accountPools) {
      const completedPoolId = t.poolId;
      const completedMemberId = t.poolMemberId;
      this.repo.afterCommit(() => {
        this.agentHooks?.accountPools?.recordSuccess(completedPoolId, completedMemberId, this.now());
      });
    }
    const pending = this.repo
      .pendingFollowUps(agentId)
      .filter((item) => item.afterTurnId === t.turn.id && !this.steeringFollowUps.has(item.id));
    const first =
      status === "completed" && !t.stopTimer && !t.stopping && !this.draining && !this.closing ? pending[0] : undefined;
    const currentAgent = this.agent(agentId);
    const advanceCompact =
      first?.action === "compact" &&
      !currentAgent.archived &&
      this.isCompactSupported(currentAgent) &&
      (!this.scheduling?.canContinueFollowUp ||
        this.scheduling.canContinueFollowUp(first.id, currentAgent.workspaceId));
    const advanceMessage = !!first && first.action !== "compact" && !this.scheduling;
    const advance = advanceMessage || advanceCompact;
    this.updateAgent(agentId, {
      state,
      attention: status === "failed" ? "failure" : null,
      unread: true,
      ...(advanceCompact ? { compacting: true } : {}),
      ...(pendingContextUsage
        ? { usage: pendingContextUsage.usage, lastContextUsage: pendingContextUsage.lastContextUsage }
        : {}),
      ...(syncedSessions ? { nativeSessions: syncedSessions } : {}),
      ...(restoredPendingSwitch ? { pendingExecutorSwitch: restoredPendingSwitch } : {}),
    });
    const agentExecutor = currentAgent.executor;
    // Some native title generators send the entire thread (including screen
    // images) in a separate inference. Keep the local text title for Live.
    if (t.protectedInput || t.liveSteers) r.titleGenerateAttempted = true;
    const sessionForTitle =
      status === "completed" && !this.draining && !this.closing && !r.titleGenerateAttempted && r.session?.generateTitle
        ? r.session
        : null;
    const shuttingDown = this.draining || this.closing;
    const queuedCompactInstructions = advanceCompact && first ? first.text.trim() || undefined : undefined;
    this.repo.afterCommit(() => {
      if (t.stopTimer) clearTimeout(t.stopTimer);
      if (t.goalStartTimer) clearTimeout(t.goalStartTimer);
      for (const [reqId, pending] of [...r.requests.entries()]) {
        if (pending.targetAgentId === agentId) {
          r.requests.delete(reqId);
        } else {
          const sub = this.subagentByChildId.get(pending.targetAgentId);
          if (!sub?.turn) r.requests.delete(reqId);
        }
      }
      if (advanceCompact) {
        r.compacting = true;
        r.compactingTurnId = t.turn.id;
      }
      r.turn = null;
      t.liveAdmission?.abort();
      if (t.liveSendStarted !== undefined)
        t.protectedInput?.timing?.("turnElapsed", performance.now() - t.liveSendStarted);
      r.autoApproveTurnId = null;
      this.resolveShutdownWaiters(agentId);
      this.resolveTurnSettledWaiters(agentId);
      void t.checkpoint
        ?.finalize()
        .catch((err: unknown) => console.error("[runtime] turn checkpoint finalize error:", err));
      if (shuttingDown) return;
      if (!advance) this.touchIdle(agentId);
      if (sessionForTitle && !this.closing && !this.draining) {
        const latest = this.repo.agent(agentId);
        if (
          latest &&
          !latest.archived &&
          !isNativeSubagent(latest) &&
          latest.titleSource !== "user" &&
          latest.titleSource !== "native" &&
          !latest.pendingNativeTitle
        ) {
          r.titleGenerateAttempted = true;
          void this.maybeGenerateNativeTitle(agentId, sessionForTitle);
        }
      }
      try {
        this.agentHooks?.onTurnFinished?.(agentId, finished);
      } catch (err) {
        console.error("[host] onTurnFinished hook error:", err);
      }
      if (!advance && this.activeRunCountForExecutor(agentExecutor) === 0) {
        try {
          this.agentHooks?.onExecutorIdle?.(agentExecutor);
        } catch {
          // ignore
        }
      }
      if (advanceCompact) {
        void this.runQueuedCompact(agentId, t.turn.id, queuedCompactInstructions);
      }
    });
    if (advanceCompact && first) {
      this.saveFollowUp(first, { status: "admitted", afterTurnId: null, admittedTurnId: t.turn.id });
      this.scheduling?.forgetFollowUp?.(first.id);
    } else if (advanceMessage) {
      try {
        this.admitFollowUp(agentId, pending);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
        this.addItem(agentId, { kind: "note", text: `Queued follow-ups paused: ${msg}` });
      }
    } else {
      for (const item of pending) this.saveFollowUp(item, { afterTurnId: null });
      if (first && first.action !== "compact" && this.scheduling) {
        this.scheduling.continueAfterTurn(agentId, first.id, currentAgent.workspaceId, currentAgent.executor);
      }
    }
  }
}
