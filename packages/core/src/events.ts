// Host → client observation over SSE, and the HTTP read/route contract.
import { z } from "zod";
import { AccountPool, AgentProfile, ExecutorBinding, HostCredential } from "./accounts.ts";
import { HostCapacitySnapshot, PeerHostSummary } from "./agent-access.ts";
import {
  ExecutorInfo,
  isBlockingQuestion,
  ModelOption,
  PermissionOption,
  QuestionSkipPolicy,
  QuestionSpec,
  SlashCommand,
} from "./agent-protocol.ts";
import { AgentSoftwareStatus } from "./agent-software.ts";
import { ApprovalRiskView } from "./approval.ts";
import { AutoResumeSettings } from "./auto-resume.ts";
import {
  BrowserHandoffState,
  BrowserRoutes,
  BrowserSession,
  RuntimeSessionLifecycle,
  RuntimeSessionOwnerKind,
} from "./browser.ts";
import {
  CompanionDelegation,
  CompanionInstanceConfig,
  CompanionMatter,
  CompanionMemoryRun,
  CompanionNotificationDelivery,
  CompanionPendingPermission,
  CompanionPlanStep,
  CompanionPublicMessage,
  CompanionRoutes,
  CompanionSummary,
  CompanionTraceEntry,
  CompanionTriggerRule,
  CompanionTriggerRun,
  CompanionTurn,
  CompanionWorkerSession,
  HostCompanionDefaults,
} from "./companion.ts";
import { ComputerHandoffState, ComputerSession, ComputerSettings } from "./computer.ts";
import { HistoryRoutes } from "./history.ts";
import { Item, Turn } from "./items.ts";
import { LibraryEntry, LibraryResource } from "./library.ts";
import { LibrarySettings } from "./library-ops.ts";
import { Agent, ExecutorId, Host, Id, Project, TurnUsage, Workspace } from "./model.ts";
import { NotificationRecord, NotificationRoutes } from "./notifications.ts";
import { AgentReport, Assignment, CrossAgentQuestion } from "./orchestration.ts";
import { HostPermissionSettings } from "./permission-settings.ts";
import { Schedule, WorkRun } from "./scheduling.ts";
import { Spec, SpecRoutes } from "./spec.ts";
import { boundedTrimmedNullableString } from "./text-bounds.ts";
import { WorktreeOperation } from "./worktree.ts";
import { HostWorktreeDiscoverySettings } from "./worktree-discovery.ts";

export const UserPreferencesDocument = z.object({
  version: z.literal(1),
  updatedAt: z.number().int().nonnegative(),
  /** Host-assigned monotonic revision (immune to client clock skew). */
  revision: z.number().int().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()),
});
export type UserPreferencesDocument = z.infer<typeof UserPreferencesDocument>;

export const UserPreferencesPatch = z.object({
  /** Refuse to merge if the Host has moved on since the user reviewed these settings. */
  baseRevision: z.number().int().nonnegative().optional(),
  version: z.literal(1),
  updatedAt: z.number().int().nonnegative(),
  data: z.record(z.string(), z.unknown()),
});
export type UserPreferencesPatch = z.infer<typeof UserPreferencesPatch>;

export const LibraryRevisionItem = z.object({
  revision: z.number().int().positive(),
  resource: LibraryResource,
});
export type LibraryRevisionItem = z.infer<typeof LibraryRevisionItem>;

/** Compact pending approval or question preview projected onto Snapshot so Mobile Hub renders 1-tap actions in 0 extra HTTP requests. */
export const AgentPendingPreview = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("permission_request"),
    requestId: z.string(),
    title: z.string(),
    detail: z.string().nullable(),
    riskView: ApprovalRiskView.nullable().optional(),
    options: z.array(PermissionOption),
  }),
  z.object({
    kind: z.literal("question"),
    requestId: z.string(),
    questions: z.array(QuestionSpec),
    skipPolicy: QuestionSkipPolicy.optional(),
  }),
]);
export type AgentPendingPreview = z.infer<typeof AgentPendingPreview>;

const PENDING_PREVIEW_DETAIL_LIMIT = 320;

/** Projects a pending `permission_request` or `question` Item into a tiny preview safe to embed in Snapshot/state. */
export function projectAgentPendingPreview(item: Item): AgentPendingPreview | null {
  if (item.kind === "permission_request" && item.status === "pending") {
    return {
      kind: "permission_request",
      requestId: item.requestId,
      title: item.title,
      detail: item.detail ? item.detail.slice(0, PENDING_PREVIEW_DETAIL_LIMIT) : null,
      ...(item.riskView !== undefined ? { riskView: item.riskView } : {}),
      options: item.options,
    };
  }
  if (item.kind === "question" && item.status === "pending" && isBlockingQuestion(item)) {
    return {
      kind: "question",
      requestId: item.requestId,
      questions: item.questions,
      ...(item.skipPolicy ? { skipPolicy: item.skipPolicy } : {}),
    };
  }
  return null;
}

export const Snapshot = z.object({
  /** Last event sequence included; subscribe with ?since=seq. */
  seq: z.number().int(),
  host: Host,
  executors: z.array(ExecutorInfo),
  projects: z.array(Project),
  workspaces: z.array(Workspace),
  agents: z.array(Agent),
  /** Total archived Agent count on this Host (may exceed agents.filter(archived).length when windowed). */
  archivedAgentTotal: z.number().int().nonnegative().optional(),
  library: z.array(LibraryEntry),
  librarySettings: LibrarySettings.optional(),
  schedules: z.array(Schedule).optional(),
  runs: z.array(WorkRun).optional(),
  companionDefaults: HostCompanionDefaults.optional(),
  companions: z.array(CompanionSummary).optional(),
  primaryCompanionId: Id.nullable().optional(),
  companionPermissions: z.array(CompanionPendingPermission).optional(),
  assignments: z.array(Assignment).optional(),
  /** The live projection contains latest reports and referenced handoffs. History reads can request all reports. */
  reportProjection: z.enum(["latest", "all"]).optional(),
  reports: z.array(AgentReport).optional(),
  crossQuestions: z.array(CrossAgentQuestion).optional(),
  worktreeOps: z.array(WorktreeOperation).optional(),
  peerHosts: z.array(PeerHostSummary).optional(),
  capacity: HostCapacitySnapshot.optional(),
  computerSessions: z.array(ComputerSession).optional(),
  computerSettings: ComputerSettings.optional(),
  terminals: z.array(z.lazy(() => TerminalInfo)).optional(),
  browserSessions: z.array(BrowserSession).optional(),
  vaultCredentials: z.array(HostCredential).optional(),
  agentProfiles: z.array(AgentProfile).optional(),
  executorBindings: z.array(ExecutorBinding).optional(),
  accountPools: z.array(AccountPool).optional(),
  specs: z.array(Spec).optional(),
  notifications: z.array(NotificationRecord).optional(),
  userPreferences: UserPreferencesDocument.nullable().optional(),
  autoResumeSettings: AutoResumeSettings.optional(),
  permissionSettings: HostPermissionSettings.optional(),
  worktreeDiscoverySettings: HostWorktreeDiscoverySettings.optional(),
  /** True when non-critical heavy slices (`library`, `reports`, `runs`, `specs`, etc.) were deferred to `GET /api/snapshot/deferred`. */
  deferredSlices: z.boolean().optional(),
  /** Lightweight pending permission/question previews keyed by agentId so Mobile Hub renders 1-tap actions with zero N+1 conversation fetches. */
  pendingPreviews: z.record(Id, AgentPendingPreview).optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

/** Secondary heavy/churny snapshot slices hydrated lazily after first paint or on demand (`GET /api/snapshot/deferred`). */
export const SnapshotDeferredSlices = z.object({
  library: z.array(LibraryEntry),
  reports: z.array(AgentReport),
  runs: z.array(WorkRun),
  vaultCredentials: z.array(HostCredential),
  agentProfiles: z.array(AgentProfile),
  executorBindings: z.array(ExecutorBinding),
  accountPools: z.array(AccountPool).optional(),
  specs: z.array(Spec),
  notifications: z.array(NotificationRecord),
});
export type SnapshotDeferredSlices = z.infer<typeof SnapshotDeferredSlices>;

/** Full model catalogs for all executors, fetched lazily when pickers or settings views need the complete list. */
export const ExecutorModelsCatalog = z.object({
  catalogs: z
    .record(
      z.string(),
      z.object({
        supported: z.boolean(),
        readiness: z.string(),
        fallback: z.string().optional(),
        verifiedAt: z.number().optional(),
        expiresAt: z.number().optional(),
      }),
    )
    .optional(),
  executors: z.record(z.string(), z.array(ModelOption)),
  revisions: z.record(z.string(), z.string()).optional(),
});
export type ExecutorModelsCatalog = z.infer<typeof ExecutorModelsCatalog>;

export const Conversation = z.object({
  agentId: Id,
  turns: z.array(Turn),
  items: z.array(Item),
  /** Optional Agent summary hydrated on demand (e.g. archived agents outside initial snapshot window). */
  agent: Agent.optional(),
  /** True when older turns exist before `oldestTurnIndex`. */
  hasMore: z.boolean().optional(),
  /** Lowest turn index included in this payload (null when conversation has no turns). */
  oldestTurnIndex: z.number().int().nullable().optional(),
  /** True when newer turns exist after `newestTurnIndex` (e.g. when viewing an `aroundTurn` jump window). */
  hasNewer: z.boolean().optional(),
  /** Highest turn index included in this payload (null when conversation has no turns). */
  newestTurnIndex: z.number().int().nullable().optional(),
  /** Host durable event sequence at read time for SWR revalidation. */
  seq: z.number().int().optional(),
  /** True when caller supplied `sinceSeq` and no turns/items changed since then. */
  unchanged: z.boolean().optional(),
  /** True when caller supplied `sinceSeq` + `incremental=1` and only changed turns/items are returned. */
  incremental: z.boolean().optional(),
  /** Item IDs removed since `sinceSeq` when `incremental` is true. */
  removedItemIds: z.array(Id).optional(),
});
export type Conversation = z.infer<typeof Conversation>;

export const ToolOutputChunk = z.object({
  itemId: Id,
  offset: z.number().int().nonnegative(),
  text: z.string(),
  totalBytes: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type ToolOutputChunk = z.infer<typeof ToolOutputChunk>;

/** Durable events carry a seq and can be replayed with ?since=. */
export const HostEvent = z.discriminatedUnion("type", [
  z.object({ seq: z.number().int(), type: z.literal("host.cursor") }),
  z.object({ seq: z.number().int(), type: z.literal("library.upserted"), entry: LibraryEntry }),
  z.object({ seq: z.number().int(), type: z.literal("library.removed"), entryId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("library.settings.updated"), settings: LibrarySettings }),
  z.object({ seq: z.number().int(), type: z.literal("preferences.updated"), preferences: UserPreferencesDocument }),
  z.object({ seq: z.number().int(), type: z.literal("host.autoResume.updated"), settings: AutoResumeSettings }),
  z.object({ seq: z.number().int(), type: z.literal("host.permissions.updated"), settings: HostPermissionSettings }),
  z.object({
    seq: z.number().int(),
    type: z.literal("host.worktreeDiscovery.updated"),
    settings: HostWorktreeDiscoverySettings,
  }),
  z.object({ seq: z.number().int(), type: z.literal("executors.updated"), executors: z.array(ExecutorInfo) }),
  z.object({ seq: z.number().int(), type: z.literal("project.upserted"), project: Project }),
  z.object({ seq: z.number().int(), type: z.literal("project.deleted"), projectId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("workspace.upserted"), workspace: Workspace }),
  z.object({ seq: z.number().int(), type: z.literal("workspace.deleted"), workspaceId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("agent.upserted"), agent: Agent }),
  z.object({ seq: z.number().int(), type: z.literal("turn.upserted"), turn: Turn }),
  z.object({ seq: z.number().int(), type: z.literal("item.upserted"), item: Item }),
  z.object({ seq: z.number().int(), type: z.literal("item.removed"), agentId: Id, itemId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("schedule.upserted"), schedule: Schedule }),
  z.object({ seq: z.number().int(), type: z.literal("run.upserted"), run: WorkRun }),
  z.object({ seq: z.number().int(), type: z.literal("companion.defaults.updated"), defaults: HostCompanionDefaults }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.upserted"),
    companion: CompanionSummary,
    config: CompanionInstanceConfig.optional(),
  }),
  z.object({ seq: z.number().int(), type: z.literal("companion.removed"), companionId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("companion.message.upserted"), message: CompanionPublicMessage }),
  z.object({ seq: z.number().int(), type: z.literal("companion.message.removed"), companionId: Id, messageId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("companion.turn.upserted"), turn: CompanionTurn }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.permission.upserted"),
    permission: CompanionPendingPermission,
  }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.permission.resolved"),
    companionId: Id,
    turnId: Id,
    requestId: Id,
    decision: z.enum(["allow", "allow_always", "deny", "cancelled"]),
  }),
  z.object({ seq: z.number().int(), type: z.literal("companion.worker.upserted"), worker: CompanionWorkerSession }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.delegation.upserted"),
    delegation: CompanionDelegation,
  }),
  z.object({ seq: z.number().int(), type: z.literal("companion.matter.upserted"), matter: CompanionMatter }),
  z.object({ seq: z.number().int(), type: z.literal("companion.trigger.upserted"), trigger: CompanionTriggerRule }),
  z.object({ seq: z.number().int(), type: z.literal("companion.triggerRun.created"), run: CompanionTriggerRun }),
  z.object({ seq: z.number().int(), type: z.literal("companion.memory.run.upserted"), run: CompanionMemoryRun }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.memory.updated"),
    companionId: Id,
    memoryRevision: z.string().nullable(),
    changedFiles: z.array(z.string()),
  }),
  z.object({
    seq: z.number().int(),
    type: z.literal("companion.notification.delivered"),
    delivery: CompanionNotificationDelivery,
  }),
  z.object({ seq: z.number().int(), type: z.literal("assignment.upserted"), assignment: Assignment }),
  z.object({ seq: z.number().int(), type: z.literal("report.created"), report: AgentReport }),
  z.object({ seq: z.number().int(), type: z.literal("crossQuestion.upserted"), question: CrossAgentQuestion }),
  z.object({ seq: z.number().int(), type: z.literal("worktreeOp.upserted"), operation: WorktreeOperation }),
  z.object({ seq: z.number().int(), type: z.literal("peer.upserted"), peer: PeerHostSummary }),
  z.object({ seq: z.number().int(), type: z.literal("peer.removed"), hostId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("computer.session.upserted"), session: ComputerSession }),
  z.object({ seq: z.number().int(), type: z.literal("computer.session.removed"), sessionId: Id }),
  z.object({
    seq: z.number().int(),
    type: z.literal("computer.handoff.requested"),
    sessionId: Id,
    handoff: ComputerHandoffState,
  }),
  z.object({ seq: z.number().int(), type: z.literal("computer.settings.upserted"), settings: ComputerSettings }),
  z.object({ seq: z.number().int(), type: z.literal("terminal.upserted"), terminal: z.lazy(() => TerminalInfo) }),
  z.object({ seq: z.number().int(), type: z.literal("terminal.removed"), terminalId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("browser.session.upserted"), session: BrowserSession }),
  z.object({ seq: z.number().int(), type: z.literal("browser.session.removed"), sessionId: Id }),
  z.object({
    seq: z.number().int(),
    type: z.literal("browser.handoff.requested"),
    sessionId: Id,
    handoff: BrowserHandoffState,
  }),
  z.object({ seq: z.number().int(), type: z.literal("vault.updated"), credentials: z.array(HostCredential) }),
  z.object({ seq: z.number().int(), type: z.literal("profiles.updated"), profiles: z.array(AgentProfile) }),
  z.object({ seq: z.number().int(), type: z.literal("bindings.updated"), bindings: z.array(ExecutorBinding) }),
  z.object({ seq: z.number().int(), type: z.literal("pools.updated"), pools: z.array(AccountPool) }),
  z.object({ seq: z.number().int(), type: z.literal("turn.usage.updated"), usage: TurnUsage }),
  z.object({ seq: z.number().int(), type: z.literal("spec.upserted"), spec: Spec }),
  z.object({ seq: z.number().int(), type: z.literal("spec.removed"), specId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("notification.upserted"), notification: NotificationRecord }),
  z.object({ seq: z.number().int(), type: z.literal("notification.removed"), notificationId: Id }),
  z.object({ seq: z.number().int(), type: z.literal("notifications.cleared"), ids: z.array(Id) }),
]);
export type HostEvent = z.infer<typeof HostEvent>;
export type HostEventOf<T extends HostEvent["type"]> = Extract<HostEvent, { type: T }>;

/** Ephemeral streaming deltas (no seq). A reconnecting client relies on item.upserted instead. */
export const StreamDelta = z.object({
  type: z.literal("item.delta"),
  agentId: Id,
  itemId: Id,
  field: z.enum(["text", "output"]),
  /** Length of the field before this delta; clients apply it only when their copy has that length. */
  offset: z.number().int(),
  delta: z.string(),
  /** When true, replaces the target field wholesale (used for rolling spilled tool-output previews without durable event bloat). */
  replace: z.boolean().optional(),
  outputTruncated: z.boolean().optional(),
  outputTotalBytes: z.number().int().nonnegative().optional(),
});
export type StreamDelta = z.infer<typeof StreamDelta>;

export const StreamDeltaBatch = z.object({
  type: z.literal("item.deltas"),
  deltas: z.array(StreamDelta),
});
export type StreamDeltaBatch = z.infer<typeof StreamDeltaBatch>;

export const StreamProfile = z.enum(["local", "lan", "constrained"]);
export type StreamProfile = z.infer<typeof StreamProfile>;

/** Ephemeral software progress & log frames sent over SSE without bloating the durable SQLite event log. */
export const SoftwareStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agentSoftware.updated"), status: AgentSoftwareStatus }),
  z.object({
    type: z.literal("agentSoftware.log"),
    executor: z.string().min(1),
    operationId: z.string().min(1),
    line: z.string(),
  }),
]);
export type SoftwareStreamEvent = z.infer<typeof SoftwareStreamEvent>;

/** Ephemeral live slash-command catalog updates pushed over SSE without bloating SQLite event logs. */
export const SlashCommandsStreamEvent = z.object({
  type: z.literal("agent.commands.updated"),
  workspaceId: Id,
  executor: ExecutorId,
  agentId: Id.nullable(),
  commands: z.array(SlashCommand),
  origin: z.enum(["live_session", "workspace_probe"]),
  probedAt: z.number().int(),
});
export type SlashCommandsStreamEvent = z.infer<typeof SlashCommandsStreamEvent>;

/** Ephemeral workspace filesystem / Git change signal pushed over SSE without bloating SQLite event logs. */
export const WorkspaceChangesStreamEvent = z.object({
  type: z.literal("workspace.changes.dirty"),
  workspaceId: Id,
  reason: z.enum(["fs", "git", "file_api", "agent", "worktree"]),
  /** Affected workspace-relative paths. Omitted when the changed paths are unknown. */
  paths: z.array(z.string()).optional(),
  /** Observed regular-file sizes, or null for absent paths, for reconciling directory listings. */
  fileSizes: z.record(z.string(), z.number().nonnegative().nullable()).optional(),
  at: z.number().int(),
});
export type WorkspaceChangesStreamEvent = z.infer<typeof WorkspaceChangesStreamEvent>;

/** Ephemeral signal emitted when Git worktree discovery inventory changes on disk or via policy updates. */
export const WorktreeDiscoveryStreamEvent = z.object({
  type: z.literal("worktree.discovery.updated"),
  projectIds: z.array(Id),
  repoKey: z.string().nullable().optional(),
  at: z.number().int(),
});
export type WorktreeDiscoveryStreamEvent = z.infer<typeof WorktreeDiscoveryStreamEvent>;

/** Ephemeral pre-publish phase signal pushed over SSE for Companion turns without inflating durable SQLite event logs. */
export const CompanionStreamPhase = z.object({
  type: z.literal("companion.phase"),
  companionId: Id,
  turnId: Id,
  phase: z.enum(["queued", "preparing", "thinking", "reading_memory", "working", "waiting", "publishing"]),
  startedAt: z.number().int(),
  toolTitle: boundedTrimmedNullableString(160).optional(),
  toolKind: boundedTrimmedNullableString(48).optional(),
  detail: boundedTrimmedNullableString(240).optional(),
  plan: z
    .array(CompanionPlanStep)
    .transform((steps) => steps.slice(0, 64))
    .optional(),
  thoughtDurationMs: z.number().int().nonnegative().nullable().optional(),
  lastEventAt: z.number().int().optional(),
});
export type CompanionStreamPhase = z.infer<typeof CompanionStreamPhase>;

/** Ephemeral live MCP OAuth / Composio authorization completion signal pushed over SSE. */
export const McpOAuthStreamEvent = z.object({
  type: z.literal("mcp.oauth.updated"),
  entryId: Id,
  name: z.string(),
  status: z.enum(["connected", "error", "disconnected"]),
  accountLabel: z.string().nullable().optional(),
  accountEmail: z.string().nullable().optional(),
  toolCount: z.number().int().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
  at: z.number().int(),
});
export type McpOAuthStreamEvent = z.infer<typeof McpOAuthStreamEvent>;

/** Canonical phases emitted during a streaming Git clone operation. */
export const GitClonePhase = z.enum([
  "preparing",
  "connecting",
  "counting",
  "compressing",
  "receiving",
  "resolving",
  "checking_out",
  "registering",
  "completed",
  "failed",
  "cancelled",
]);
export type GitClonePhase = z.infer<typeof GitClonePhase>;

export const GitCloneScope = z.enum(["workspace", "library_skill", "library_package", "library_plugin"]);
export type GitCloneScope = z.infer<typeof GitCloneScope>;

/** Ephemeral live Git clone progress frame pushed over SSE without bloating SQLite event logs. */
export const GitCloneProgressEvent = z.object({
  type: z.literal("git.clone.progress"),
  operationId: z.string().min(1),
  commandId: Id.optional(),
  scope: GitCloneScope,
  label: z.string(),
  targetPath: z.string().nullable().optional(),
  phase: GitClonePhase,
  percent: z.number().min(0).max(100).nullable(),
  stagePercent: z.number().min(0).max(100).nullable().optional(),
  current: z.number().int().nonnegative().nullable().optional(),
  total: z.number().int().nonnegative().nullable().optional(),
  transferred: z.string().nullable().optional(),
  speed: z.string().nullable().optional(),
  detail: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  workspaceId: Id.nullable().optional(),
  projectId: Id.nullable().optional(),
  startedAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type GitCloneProgressEvent = z.infer<typeof GitCloneProgressEvent>;

/** Ephemeral live trace entry streamed over SSE while a Companion turn is running. */
export const CompanionTraceStreamEvent = z.object({
  type: z.literal("companion.trace.entry"),
  companionId: Id,
  turnId: Id,
  entry: CompanionTraceEntry,
});
export type CompanionTraceStreamEvent = z.infer<typeof CompanionTraceStreamEvent>;

export const FileEntry = z.object({
  name: z.string(),
  /** Workspace-relative path with "/" separators. */
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  size: z.number().nullable(),
});
export type FileEntry = z.infer<typeof FileEntry>;

export const FileContent = z.object({
  path: z.string(),
  size: z.number(),
  /** Null when the file is binary or larger than the read limit. */
  text: z.string().nullable(),
  truncated: z.boolean(),
  /** Content/stat fingerprint used for optimistic concurrency on writes. */
  version: z.string(),
});
export type FileContent = z.infer<typeof FileContent>;

export const FileWriteInput = z.object({
  path: z.string().min(1),
  text: z.string(),
  /** When supplied, the Host rejects the write with 409 file_conflict if the file changed on disk. */
  expectedVersion: z.string().optional(),
});
export type FileWriteInput = z.infer<typeof FileWriteInput>;

export const FileCreateInput = z.object({
  path: z.string().min(1),
  kind: z.enum(["file", "dir"]),
  text: z.string().optional(),
});
export type FileCreateInput = z.infer<typeof FileCreateInput>;

export const FileRenameInput = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
});
export type FileRenameInput = z.infer<typeof FileRenameInput>;

export const FileCreateResult = z.object({
  entry: FileEntry,
  content: FileContent.nullable(),
});
export type FileCreateResult = z.infer<typeof FileCreateResult>;

export const FileRenameResult = z.object({
  from: z.string(),
  to: z.string(),
  kind: z.enum(["file", "dir"]),
});
export type FileRenameResult = z.infer<typeof FileRenameResult>;

export const ChangeArea = z.enum(["staged", "unstaged"]);
export type ChangeArea = z.infer<typeof ChangeArea>;

export const ChangedFile = z.object({
  path: z.string(),
  area: ChangeArea,
  status: z.enum(["A", "M", "D", "T", "U"]),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  untracked: z.boolean().optional(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

export const WorkspaceChanges = z.object({ branch: z.string().nullable(), files: z.array(ChangedFile) });
export type WorkspaceChanges = z.infer<typeof WorkspaceChanges>;

export const ChangesPathsInput = z.object({
  /** Specific workspace-relative paths to stage/unstage. When omitted or empty, applies to all eligible changes. */
  paths: z.array(z.string().min(1)).max(2000).optional(),
});
export type ChangesPathsInput = z.infer<typeof ChangesPathsInput>;

export const ChangesDiscardInput = z.object({
  /** Specific workspace-relative paths to discard, or `all: true` to discard all unstaged changes. */
  paths: z.array(z.string().min(1)).max(2000).optional(),
  all: z.boolean().optional(),
});
export type ChangesDiscardInput = z.infer<typeof ChangesDiscardInput>;

export const ChangesCommitInput = z.object({
  message: z.string().trim().min(1).max(16_384),
  /** When true and no files are staged, atomically stages all working-tree changes before committing. */
  stageAll: z.boolean().optional(),
});
export type ChangesCommitInput = z.infer<typeof ChangesCommitInput>;

export const ChangesCommitResult = z.object({
  commit: z.string(),
  summary: z.string(),
  changes: WorkspaceChanges,
});
export type ChangesCommitResult = z.infer<typeof ChangesCommitResult>;

export const WorkspaceCommitFile = z.object({
  path: z.string(),
  status: z.enum(["A", "M", "D", "T", "U"]),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
});
export type WorkspaceCommitFile = z.infer<typeof WorkspaceCommitFile>;

export const WorkspaceCommit = z.object({
  hash: z.string(),
  shortHash: z.string(),
  subject: z.string(),
  authorName: z.string(),
  authoredAt: z.number().int(),
});
export type WorkspaceCommit = z.infer<typeof WorkspaceCommit>;

export const WorkspaceCommits = z.object({
  branch: z.string().nullable(),
  commits: z.array(WorkspaceCommit),
  hasMore: z.boolean(),
});
export type WorkspaceCommits = z.infer<typeof WorkspaceCommits>;

export const WorkspaceCommitDetail = WorkspaceCommit.extend({
  body: z.string(),
  files: z.array(WorkspaceCommitFile),
});
export type WorkspaceCommitDetail = z.infer<typeof WorkspaceCommitDetail>;

export const WorkspaceTree = z.object({
  files: z.array(z.string()),
  truncated: z.boolean(),
  scannedAt: z.number().int(),
});
export type WorkspaceTree = z.infer<typeof WorkspaceTree>;

export const WorkspaceDiff = z.object({ patch: z.string().nullable() });
export type WorkspaceDiff = z.infer<typeof WorkspaceDiff>;

export const HostDirectoryEntry = z.object({
  name: z.string(),
  path: z.string(),
  isGitRepo: z.boolean(),
});
export type HostDirectoryEntry = z.infer<typeof HostDirectoryEntry>;

export const HostDirectoryListing = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  home: z.string().nullable(),
  entries: z.array(HostDirectoryEntry),
  truncated: z.boolean().optional(),
});
export type HostDirectoryListing = z.infer<typeof HostDirectoryListing>;

export const TERMINAL_INPUT_MAX_LENGTH = 64 * 1024;

export const TerminalActivityState = z.enum(["idle", "running", "needs-input"]);
export type TerminalActivityState = z.infer<typeof TerminalActivityState>;

export const TerminalActivity = z.object({
  state: TerminalActivityState,
  source: z.string().max(40).nullable().optional(),
  summary: z.string().max(160).nullable().optional(),
  updatedAt: z.number().int(),
  unread: z.boolean().optional(),
});
export type TerminalActivity = z.infer<typeof TerminalActivity>;

export const TerminalInfo = z.object({
  id: Id,
  workspaceId: Id,
  title: z.string(),
  customTitle: z.string().nullable().optional(),
  oscTitle: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  ownerKind: RuntimeSessionOwnerKind.optional(),
  agentId: Id.nullable().optional(),
  lifecycle: RuntimeSessionLifecycle.optional(),
  running: z.boolean(),
  exitCode: z.number().int().nullable(),
  cols: z.number().int().positive().optional(),
  rows: z.number().int().positive().optional(),
  cursor: z.number().int().nonnegative().optional(),
  activity: TerminalActivity.nullable().optional(),
  createdAt: z.number().int().optional(),
  updatedAt: z.number().int().optional(),
  lastActivityAt: z.number().int().optional(),
  exitedAt: z.number().int().nullable().optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfo>;

export const TerminalBuffer = z.object({
  info: TerminalInfo,
  text: z.string(),
  truncated: z.boolean(),
  cursor: z.number().int().nonnegative().optional(),
});
export type TerminalBuffer = z.infer<typeof TerminalBuffer>;

export const TerminalStreamTicket = z.object({
  ticket: z.string(),
  expiresAt: z.number(),
  wsPath: z.string(),
  writable: z.boolean().optional(),
});
export type TerminalStreamTicket = z.infer<typeof TerminalStreamTicket>;

/** One-time browser pairing code; open `/pair#<code>` on the Host's address. */
export const PairCode = z.object({ code: z.string(), expiresAt: z.number() });
export type PairCode = z.infer<typeof PairCode>;

/** HTTP routes served by the Host. All require auth (bearer token, device grant, agent grant, or paired session cookie). */
export const Routes = {
  snapshot: "/api/snapshot",
  snapshotDeferred: "/api/snapshot/deferred",
  executorModels: "/api/executors/models",
  context: "/api/context",
  capacity: "/api/capacity",
  skills: "/api/skills",
  skill: (name: string) => `/api/skills/${encodeURIComponent(name)}`,
  profiles: "/api/profiles",
  profile: (name: string) => `/api/profiles/${encodeURIComponent(name)}`,
  suites: "/api/suites",
  suite: (name: string) => `/api/suites/${encodeURIComponent(name)}`,
  suitePreview: (name: string) => `/api/suites/${encodeURIComponent(name)}/preview`,
  launchResolution: "/api/agents/launch-resolution",
  libraryConsumers: (entryId: string) => `/api/library/consumers/${encodeURIComponent(entryId)}`,
  libraryResolution: "/api/library/resolution",
  agentIdentity: (id: string) => `/api/agents/${encodeURIComponent(id)}/identity`,
  agentConfig: (id: string) => `/api/agents/${encodeURIComponent(id)}/config`,
  libraryEffective: "/api/library/effective",
  libraryRoutingRecommend: "/api/library/routing/recommend",
  libraryRevisions: (entryId: string) => `/api/library/entries/${encodeURIComponent(entryId)}/revisions`,
  preferences: "/api/preferences",
  hostAutoResume: "/api/host/auto-resume",
  hostPermissionSettings: "/api/host/permission-settings",
  hostWorktreeDiscovery: "/api/host/worktree-discovery",
  libraryNativeStatus: "/api/library/native-sync/status",
  libraryNativeSyncRun: "/api/library/native-sync/run",
  libraryNativeSyncResolve: "/api/library/native-sync/resolve",
  libraryNativeSyncRestore: "/api/library/native-sync/restore",
  libraryNativeSyncTakeEdits: "/api/library/native-sync/take-edits",
  libraryNativeInventory: "/api/library/native-inventory",
  libraryNativeImport: "/api/library/native-inventory/import",
  libraryNativeImportBatch: "/api/library/native-inventory/import-batch",
  libraryNativeHandOver: "/api/library/native-inventory/hand-over",
  libraryNativeRemoveFound: "/api/library/native-inventory/remove",
  libraryMcpHealth: "/api/library/mcp/health",
  libraryProjectMcpPreview: "/api/library/mcp/project-preview",
  libraryInstructionSetPreview: "/api/library/instruction-sets/preview",
  libraryMcpCheck: "/api/library/mcp/check",
  libraryMcpMarket: "/api/library/mcp/market",
  libraryMcpMarketPage: "/api/library/mcp/market/page",
  libraryComposioStatus: "/api/library/composio/status",
  libraryComposioConnectOAuth: "/api/library/composio/connect/oauth",
  libraryComposioConnectApiKey: "/api/library/composio/connect/api-key",
  libraryComposioDisconnect: "/api/library/composio/disconnect",
  libraryComposioAppConnect: "/api/library/composio/apps/connect",
  libraryComposioAppRefresh: "/api/library/composio/apps/refresh",
  libraryMcpRouterStatus: "/api/library/mcp/router",
  libraryMcpRouterConnect: "/api/library/mcp/router/connect",
  libraryMcpPreinstall: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/preinstall`,
  libraryMcpOAuthStatus: (entryId: string, flowId: string) =>
    `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/status/${encodeURIComponent(flowId)}`,
  libraryMcpOAuthCancel: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/cancel`,
  libraryMcpOAuthStart: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/start`,
  libraryMcpOAuthAccounts: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/accounts`,
  libraryMcpOAuthUseAccount: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/use`,
  libraryMcpOAuthRemoveAccount: (entryId: string) => `/api/library/mcp/${encodeURIComponent(entryId)}/oauth/remove`,
  librarySkillsMarket: "/api/library/skills/market",
  librarySkillsMarketPreview: "/api/library/skills/market/preview",
  librarySkillsProbe: "/api/library/skills/probe",
  librarySkillsInstall: "/api/library/skills/install",
  librarySkillsUpdates: "/api/library/skills/updates",
  librarySkillsUpdate: "/api/library/skills/update",
  librarySkillsRemoveGone: "/api/library/skills/remove-gone",
  librarySkillFiles: (entryId: string) => `/api/library/skills/${encodeURIComponent(entryId)}/files`,
  librarySkillFile: (entryId: string) => `/api/library/skills/${encodeURIComponent(entryId)}/file`,
  librarySkillFileChange: (entryId: string) => `/api/library/skills/${encodeURIComponent(entryId)}/file/review`,
  libraryProjects: "/api/library/projects",
  libraryProjectSync: (workspaceId: string) => `/api/library/projects/${encodeURIComponent(workspaceId)}/sync`,
  libraryProjectExport: (workspaceId: string) => `/api/library/projects/${encodeURIComponent(workspaceId)}/export`,
  libraryProjectApply: (workspaceId: string) => `/api/library/projects/${encodeURIComponent(workspaceId)}/apply`,
  libraryProjectImportOwn: (workspaceId: string) =>
    `/api/library/projects/${encodeURIComponent(workspaceId)}/import-own`,
  libraryPlugins: "/api/library/plugins",
  libraryPluginChange: "/api/library/plugins/change",
  libraryPluginsMarket: "/api/library/plugins/market",
  libraryPluginsProbe: "/api/library/plugins/probe",
  libraryPluginsInstall: "/api/library/plugins/install",
  libraryPluginUpdate: (name: string) => `/api/library/plugins/${encodeURIComponent(name)}/update`,
  libraryPluginToggle: (name: string) => `/api/library/plugins/${encodeURIComponent(name)}/toggle`,
  libraryPluginRemove: (name: string) => `/api/library/plugins/${encodeURIComponent(name)}`,
  libraryPackageExport: (entryId: string) => `/api/library/packages/${encodeURIComponent(entryId)}/export`,
  libraryPackageExportCatalog: "/api/library/packages/export",
  libraryPackageImport: "/api/library/packages/import",
  libraryPackagesProbe: "/api/library/packages/probe",
  libraryPackagesInstall: "/api/library/packages/install",
  libraryHookTest: (entryId: string) => `/api/library/hooks/${encodeURIComponent(entryId)}/test`,
  libraryAgentFilesWriteBlock: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-files/write-block`,
  libraryGlobalFileChange: (executor: string) => `/api/library/global-files/${encodeURIComponent(executor)}/review`,
  libraryGlobalFiles: "/api/library/global-files",
  libraryGlobalFile: (executor: string) => `/api/library/global-files/${encodeURIComponent(executor)}`,
  libraryGlobalFileWriteBlock: (executor: string) =>
    `/api/library/global-files/${encodeURIComponent(executor)}/write-block`,
  events: "/api/events", // SSE; ?since=<seq>&profile=local|lan|constrained&streamId=
  eventsFocus: "/api/events/focus", // POST { streamId, agentIds, profile? }
  commands: "/api/commands", // POST Command → Receipt
  conversation: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/conversation`,
  conversationItem: (agentId: string, itemId: string) =>
    `/api/agents/${encodeURIComponent(agentId)}/items/${encodeURIComponent(itemId)}`,
  toolOutput: (agentId: string, itemId: string) =>
    `/api/agents/${encodeURIComponent(agentId)}/items/${encodeURIComponent(itemId)}/output`,
  workspaceAttachments: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments`,
  workspaceAttachmentByHash: (workspaceId: string, sha256: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments/hash/${encodeURIComponent(sha256)}`,
  attachment: (attachmentId: string) => `/api/attachments/${encodeURIComponent(attachmentId)}`,
  attachmentStreamTicket: (attachmentId: string) =>
    `/api/attachments/${encodeURIComponent(attachmentId)}/stream-ticket`,
  agentGenui: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/genui`,
  companionGenui: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/genui`,
  genui: (genuiId: string) => `/api/genui/${encodeURIComponent(genuiId)}`,
  genuiAsset: (genuiId: string, assetKey: string) =>
    `/api/genui/${encodeURIComponent(genuiId)}/assets/${encodeURIComponent(assetKey)}`,
  genuiAssetDownloadTicket: (genuiId: string, assetKey: string) =>
    `/api/genui/${encodeURIComponent(genuiId)}/assets/${encodeURIComponent(assetKey)}/download-ticket`,
  githubAvatar: (owner: string) => `/api/avatars/github/${encodeURIComponent(owner)}`,
  agentContext: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/context`,
  agentContextDetail: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/context-detail`,
  agentWarm: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/warm`,
  workspaceLocate: "/api/workspaces/locate", // ?path=
  hostDirs: "/api/host/fs/list", // ?path=&showHidden=
  hostFsScan: "/api/host/fs/scan", // POST { path, maxDepth?, includeHidden? }
  githubRepos: "/api/github/repos", // GET ?query=&limit=30
  gitCloneCancel: "/api/git/clone/cancel", // POST { operationId?, commandId? }
  gitCloneStatus: "/api/git/clone/status", // GET → { operations: GitCloneProgressEvent[] }
  workspaceWorktrees: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
  worktreeDiscovery: "/api/worktrees/discovery", // GET ?projectId=&refresh=1
  workspaceBootstrap: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/worktree-bootstrap`,
  workspaceGitBranches: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/git/branches`,
  workspaceGitPrStatus: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/git/pr-status`,
  worktreeDiff: "/api/worktrees/diff", // ?base=&target=&mode=&statOnly=&path=
  worktreeCheckConflicts: "/api/worktrees/check-conflicts", // POST {sourceWorkspaceId,targetWorkspaceId}
  graphTree: "/api/orchestration/graph/tree", // ?root=&depth=&includeArchived=
  graphDag: (coordinationId: string) => `/api/orchestration/graph/dag/${encodeURIComponent(coordinationId)}`,
  graphLineage: (agentId: string) => `/api/orchestration/graph/lineage/${encodeURIComponent(agentId)}`,
  graphImpact: "/api/orchestration/graph/impact", // ?targetKind=&targetId=
  orchestrationReports: "/api/orchestration/reports", // ?agentId=&assignmentId=&coordinationId=&recursive=
  orchestrationQuestions: "/api/orchestration/questions", // ?agentId=&status=
  searchAgents: "/api/search/agents", // ?q=&workspaceId=&projectId=&state=&attention=&executor=&limit=
  schedulingRecommend: "/api/scheduling/recommend", // POST {executor,tags}
  files: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/files`, // ?path=
  workspaceTree: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/tree`, // GET recursive file index
  file: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/file`, // ?path= (GET/PUT/DELETE)
  fileCreate: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/files/create`, // POST
  fileRename: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/files/rename`, // POST
  filePreview: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/file-preview`, // ?path=
  filePreviewTicket: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/file-preview/ticket`,
  filePlayback: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/file-preview/playback`,
  mediaStream: (ticket: string) => `/media-stream/${encodeURIComponent(ticket)}`,
  changes: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/changes`,
  changesStage: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/changes/stage`,
  changesUnstage: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/changes/unstage`,
  changesDiscard: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/changes/discard`,
  changesCommit: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/changes/commit`,
  commits: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/commits`, // ?limit=&skip=
  commitDetail: (workspaceId: string, hash: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/commits/${encodeURIComponent(hash)}`,
  commitDiff: (workspaceId: string, hash: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/commits/${encodeURIComponent(hash)}/diff`, // ?path=
  diff: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/diff`, // ?path=&area=
  scheduleForecast: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/schedule-forecast`,
  modelEffortOptions: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/model-effort-options`,
  slashCommands: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/slash-commands`,
  allTerminals: "/api/terminals", // GET list across all visible workspaces
  terminals: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/terminals`, // GET list / POST create
  terminal: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}`, // GET / PATCH / DELETE
  terminalBuffer: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/buffer`, // GET ?tailLines=&stripAnsi=&since=
  terminalStream: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/stream`, // SSE ?since=
  terminalStreamDuplex: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/stream-duplex`, // Full-duplex RelayMux stream
  terminalStreamTicket: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/stream-ticket`, // POST -> single-use WS ticket
  terminalWs: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/ws`, // WS ?since=
  terminalInput: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/input`, // POST {data}
  terminalResize: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/resize`, // POST {cols,rows}
  terminalRestart: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/restart`, // POST
  terminalSignal: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/signal`, // POST {signal}
  terminalActivity: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/activity`, // POST {state,source?,summary?}
  terminalActivityRead: (terminalId: string) => `/api/terminals/${encodeURIComponent(terminalId)}/activity/read`, // POST -> clear unread dot
  workspaceDevServers: (workspaceId: string) => BrowserRoutes.devServers(workspaceId),
  pair: "/api/pair", // POST {code} → sets session cookie
  pairCodes: "/api/pair-codes", // POST (bearer token only) → PairCode
  powerResume: "/api/host/power-resume", // POST (loopback operator) → wake live disconnect recovery
  powerSuspend: "/api/host/power-suspend", // POST (loopback operator) → report host sleep before OS suspend
  executorsRefresh: "/api/executors/refresh", // POST
  executorRefresh: (executor: string) => `/api/executors/${encodeURIComponent(executor)}/refresh`, // POST
  attachments: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments`, // POST upload
  nativeSessions: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/native-sessions`, // GET ?executor=
  ...SpecRoutes,
  ...HistoryRoutes,
  ...CompanionRoutes,
  ...NotificationRoutes,
} as const;
