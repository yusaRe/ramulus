import type {
  AccountPool,
  AccountPoolMemberHealth,
  Agent,
  AgentProfile,
  AgentReport,
  Assignment,
  BrowserHandoffState,
  BrowserSession,
  Command,
  CompanionArtifact,
  CompanionDelegation,
  CompanionInstanceConfig,
  CompanionMatter,
  CompanionMemoryRun,
  CompanionMemoryStat,
  CompanionNotificationDelivery,
  CompanionNotificationRule,
  CompanionPendingPermission,
  CompanionPublicMessage,
  CompanionStreamPhase,
  CompanionSummary,
  CompanionTokenPrincipal,
  CompanionTraceStreamEvent,
  CompanionTriggerRule,
  CompanionTriggerRun,
  CompanionTurn,
  CompanionWorkerSession,
  ComputerAuditEvent,
  ComputerHandoffState,
  ComputerSession,
  ComputerSettings,
  CrossAgentQuestion,
  ExecutorBinding,
  GitCloneProgressEvent,
  HistoryIndexStreamEvent,
  HostCompanionDefaults,
  HostCredential,
  HostEvent,
  HostPermissionSettings,
  HostWorktreeDiscoverySettings,
  Item,
  LibraryAdoption,
  LibraryEntry,
  LibraryResource,
  LibrarySettings,
  LibrarySyncKind,
  McpOAuthStreamEvent,
  PeerHostSummary,
  Project,
  Receipt,
  SlashCommandsStreamEvent,
  SoftwareStreamEvent,
  Spec,
  StreamDelta,
  Turn,
  TurnUsage,
  Workspace,
  WorkspaceChangesStreamEvent,
  WorktreeDiscoveryStreamEvent,
  WorktreeOperation,
} from "@ramulus/core";

import type { ParsedGitCloneProgress } from "../workspace/git-clone.ts";

export interface GitCloneRunnerOptions {
  url: string;
  targetPath: string;
  branch?: string | undefined;
  depth?: number | undefined;
  gitPrefixArgs?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
  stallTimeoutMs?: number | undefined;
  maxTotalTimeoutMs?: number | undefined;
  cleanTargetOnFailure?: boolean | undefined;
  fallbackToDefaultBranchOnMissingRef?: boolean | undefined;
  onProgress?: ((progress: ParsedGitCloneProgress) => void) | undefined;
}

export type GitCloneRunner = (options: GitCloneRunnerOptions) => Promise<void>;

export interface UnitOfWork {
  write<T>(operation: () => T): T;
}

export interface FastWorktreeScanEntry {
  path: string;
  branch: string | null;
  headCommit: string | null;
  primary: boolean;
  detached: boolean;
  locked: boolean;
  updatedAt: number | null;
}

export interface FastWorktreeScanResult {
  entries: FastWorktreeScanEntry[];
  /** All linked paths, including missing checkouts. Null means the inventory is incomplete. */
  registeredPaths: string[] | null;
  prunableCount: number;
  initializingCount: number;
  dirFingerprint: string | null;
}

export interface WorktreeFastScanner {
  readWorktreesFast(gitCommonDir: string, options?: { primaryPath?: string | null }): FastWorktreeScanResult;
  readWorktreesDirFingerprint(gitCommonDir: string): string | null;
}

interface WorkspaceReader {
  workspace(id: string): Workspace | null;
}

interface AgentRecords {
  agent(id: string): Agent | null;
  agents(): Agent[];
  agentsByWorkspace(workspaceId: string, opts?: { includeArchived?: boolean }): Agent[];
  activeAgents(): Agent[];
  activeAgentStatusRows(): Array<{ id: string; executor: string; state: string }>;
  countArchivedAgentsForScope(agentId: string, rootAgentId: string, workspaceIds: readonly string[]): number;
  agentByNativeRef?(workspaceId: string, executor: string, nativeId: string): Agent | null;
  agentsByNativeRef?(executor: string, nativeId: string): Agent[];
  nativeSubagentAgent?(ownerAgentId: string, nativeId: string): Agent | null;
  agentLastSeq(agentId: string): number;
  saveAgent(agent: Agent): void;
}

export interface NativeAppliedRecord {
  id: string;
  executor: string;
  kind: LibrarySyncKind;
  entryKey: string;
  entryId: string | null;
  path: string;
  hash: string;
  syncedAt: number;
  meta?: Record<string, string>;
}

export interface CompanionPublishOpRecord {
  companionId: string;
  opId: string;
  payloadHash: string;
  messageId: string;
  createdAt: number;
  data: Record<string, unknown>;
}

export type CompanionDelegationDirection = "local" | "outbound" | "inbound";

export interface CompanionMessagesQuery {
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  matterId?: string;
}

export interface CompanionMessagesPage {
  messages: CompanionPublicMessage[];
  hasMore: boolean;
  hasNewer: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
  seq?: number;
  unchanged?: boolean;
  incremental?: boolean;
  removedMessageIds?: string[];
}

export interface CompanionMessagesDelta {
  unchanged: boolean;
  messages: CompanionPublicMessage[];
  removedMessageIds: string[];
  seq: number;
}

interface CompanionStore extends UnitOfWork {
  afterCommit(effect: () => void): void;
  delta(
    event:
      | StreamDelta
      | SoftwareStreamEvent
      | SlashCommandsStreamEvent
      | WorkspaceChangesStreamEvent
      | WorktreeDiscoveryStreamEvent
      | HistoryIndexStreamEvent
      | McpOAuthStreamEvent
      | GitCloneProgressEvent
      | CompanionStreamPhase
      | CompanionTraceStreamEvent,
  ): void;
  companionDefaults(): HostCompanionDefaults | null;
  saveCompanionDefaults(defaults: HostCompanionDefaults): void;
  getKv?<T = unknown>(key: string): T | null;
  setKv?(key: string, value: unknown, now?: number): void;
  companions(): CompanionInstanceConfig[];
  companion(companionId: string): CompanionInstanceConfig | null;
  companionBySlug(slug: string): CompanionInstanceConfig | null;
  companionByWorkspacePath(workspacePath: string): CompanionInstanceConfig | null;
  primaryCompanion(): CompanionInstanceConfig | null;
  companionSummary(companionId: string): CompanionSummary | null;
  companionSummaries(): CompanionSummary[];
  saveCompanion(config: CompanionInstanceConfig, options?: { emit?: boolean; summary?: CompanionSummary }): void;
  deleteCompanion(companionId: string): boolean;
  lastSeq(): number;
  companionMessages(companionId: string, opts?: CompanionMessagesQuery): CompanionMessagesPage;
  companionMessagesDeltaSince(
    companionId: string,
    sinceSeq: number,
    matterId?: string,
    maxEventScan?: number,
  ): CompanionMessagesDelta | null;
  companionMessage(messageId: string): CompanionPublicMessage | null;
  latestCompanionTurnMessageId(companionId: string, turnId: string): string | null;
  nextCompanionMessageSeq(companionId: string): number;
  saveCompanionMessage(message: CompanionPublicMessage): void;
  deleteCompanionMessage(companionId: string, messageId: string): boolean;
  companionPermissionUpserted(permission: CompanionPendingPermission): void;
  companionPermissionResolved(
    companionId: string,
    turnId: string,
    requestId: string,
    decision: "allow" | "allow_always" | "deny" | "cancelled",
  ): void;
  companionArtifacts(companionId: string, opts?: { messageId?: string; turnId?: string }): CompanionArtifact[];
  companionArtifact(artifactId: string): CompanionArtifact | null;
  saveCompanionArtifact(artifact: CompanionArtifact): void;
  companionTurns(companionId: string, limit?: number): CompanionTurn[];
  companionTurn(turnId: string): CompanionTurn | null;
  runningCompanionTurns(companionId?: string): CompanionTurn[];
  saveCompanionTurn(turn: CompanionTurn, opts?: { emit?: boolean }): void;
  companionPublishOp(companionId: string, opId: string): CompanionPublishOpRecord | null;
  saveCompanionPublishOp(record: CompanionPublishOpRecord): void;
  companionWorkers(
    companionId: string,
    opts?: { matterId?: string; status?: CompanionWorkerSession["status"] },
  ): CompanionWorkerSession[];
  companionWorker(workerId: string): CompanionWorkerSession | null;
  runningCompanionWorkers(companionId?: string): CompanionWorkerSession[];
  saveCompanionWorker(worker: CompanionWorkerSession, opts?: { emit?: boolean }): void;
  companionDelegations(companionId?: string): CompanionDelegation[];
  companionDelegation(delegationId: string): CompanionDelegation | null;
  companionDelegationByOpId(fromHostId: string, fromCompanionId: string, opId: string): CompanionDelegation | null;
  saveCompanionDelegation(
    delegation: CompanionDelegation,
    meta?: { direction?: CompanionDelegationDirection; opId?: string | null },
  ): void;
  deleteCompanionDelegationsForCompanion(companionId: string): void;
  companionMatters(companionId: string): CompanionMatter[];
  companionMatter(matterId: string): CompanionMatter | null;
  companionMatterBySlug(companionId: string, slug: string): CompanionMatter | null;
  saveCompanionMatter(matter: CompanionMatter): void;
  recordCompanionMemoryAccess(companionId: string, relPath: string, accessedAt: number): void;
  companionMemoryStats(companionId: string): CompanionMemoryStat[];
  companionMemoryRuns(companionId: string, limit?: number): CompanionMemoryRun[];
  companionMemoryRun(runId: string): CompanionMemoryRun | null;
  saveCompanionMemoryRun(run: CompanionMemoryRun): void;
  emitCompanionMemoryUpdated(companionId: string, memoryRevision: string | null, changedFiles: string[]): void;
  companionTriggers(companionId?: string): CompanionTriggerRule[];
  companionTrigger(triggerId: string): CompanionTriggerRule | null;
  companionTriggerBySlug(companionId: string, slug: string): CompanionTriggerRule | null;
  companionTriggerByPublicHookId(publicHookId: string): CompanionTriggerRule | null;
  saveCompanionTrigger(trigger: CompanionTriggerRule): void;
  deleteCompanionTrigger(triggerId: string): boolean;
  companionTriggerRuns(companionId: string, opts?: { triggerId?: string; limit?: number }): CompanionTriggerRun[];
  companionTriggerRunByEvent(companionId: string, triggerId: string, eventId: string): CompanionTriggerRun | null;
  saveCompanionTriggerRun(run: CompanionTriggerRun): void;
  companionNotificationRules(companionId?: string | null): CompanionNotificationRule[];
  companionNotificationRule(ruleId: string): CompanionNotificationRule | null;
  companionNotificationRuleForCompanion(companionId: string | null): CompanionNotificationRule | null;
  saveCompanionNotificationRule(rule: CompanionNotificationRule): void;
  companionNotificationDeliveries(companionId: string, limit?: number): CompanionNotificationDelivery[];
  saveCompanionNotificationDelivery(delivery: CompanionNotificationDelivery): void;
}

export interface RelayWebhookPayload {
  deliveryId: string;
  publicHookId: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64: string;
  receivedAt: number;
  delayedDelivery: boolean;
}

export interface RelayWebhookResult {
  status: number;
  body?: unknown;
}

interface RelayWebhookHandler {
  handlePublicWebhook(payload: RelayWebhookPayload): Promise<RelayWebhookResult>;
  listPublicHooks?(): Array<{ publicHookId: string; offlinePolicy: "reject_503" | "relay_buffer" }>;
}

export interface CompanionCommandContext {
  authorityId: string | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
  now: number;
}

export interface CompanionHostModule extends RelayWebhookHandler {
  bootstrapPrimaryCompanion(): CompanionInstanceConfig | null;
  recover(): void;
  snapshotData(): {
    companionDefaults: HostCompanionDefaults;
    companions: CompanionSummary[];
    primaryCompanionId: string | null;
    companionPermissions?: CompanionPendingPermission[];
  };
  getDefaults(): HostCompanionDefaults;
  listCompanions(): CompanionSummary[];
  getCompanion(companionId: string): CompanionInstanceConfig | null;
  handleCommand(
    cmd: Command,
    ctx: CompanionCommandContext,
  ): Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  onScheduleTriggerFire?(companionId: string, triggerId: string, scheduledAt: number): Promise<void> | void;
  close(): Promise<void> | void;
}

export interface TurnUsageRecord {
  turnId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextWindow: number | null;
  costUsd: number | null;
  recordedAt: number;
}

export interface CommandStore extends UnitOfWork, WorkspaceReader, AgentRecords, CompanionStore {
  subscribe(
    listener: (
      event:
        | HostEvent
        | StreamDelta
        | SoftwareStreamEvent
        | SlashCommandsStreamEvent
        | WorkspaceChangesStreamEvent
        | WorktreeDiscoveryStreamEvent
        | HistoryIndexStreamEvent
        | McpOAuthStreamEvent
        | GitCloneProgressEvent
        | CompanionStreamPhase
        | CompanionTraceStreamEvent,
    ) => void,
  ): () => void;
  afterCommit(effect: () => void): void;
  projects(): Project[];
  project(id: string): Project | null;
  saveProject(project: Project): void;
  deleteProject(id: string): {
    deletedWorkspaceIds: string[];
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedSpecIds: string[];
  };
  workspaces(): Workspace[];
  workspaceByPath(hostId: string, path: string): Workspace | null;
  saveWorkspace(workspace: Workspace): void;
  deleteWorkspace(id: string): {
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedSpecIds: string[];
  };
  library(): LibraryEntry[];
  libraryEntry(id: string): LibraryEntry | null;
  saveLibraryEntry(entry: LibraryEntry): void;
  deleteLibraryEntry(id: string): void;
  libraryEntryRevision(entryId: string, revision: number): LibraryResource | null;
  saveLibraryEntryRevision(entryId: string, revision: number, resource: LibraryResource): void;
  librarySettings(): LibrarySettings;
  saveLibrarySettings(settings: LibrarySettings): void;
  nativeApplied(executor?: string): NativeAppliedRecord[];
  saveNativeApplied(record: NativeAppliedRecord): void;
  deleteNativeApplied(id: string): void;
  saveLibraryAdoption(agentId: string, library: LibraryAdoption): void;
  deleteLibraryAdoption?(agentId: string): void;
  libraryAdoption(agentId: string): LibraryAdoption | null;
  worktreeOps(): WorktreeOperation[];
  worktreeOp(id: string): WorktreeOperation | null;
  saveWorktreeOp(op: WorktreeOperation): void;
  worktreeDiscoverySettings(): HostWorktreeDiscoverySettings;
  saveWorktreeDiscoverySettings(settings: HostWorktreeDiscoverySettings): HostWorktreeDiscoverySettings;
  userPreferences?(): import("@ramulus/core").UserPreferencesDocument | null;
  patchUserPreferences?(
    patch: import("@ramulus/core").UserPreferencesPatch,
  ): import("@ramulus/core").UserPreferencesDocument;
  permissionSettings?(): HostPermissionSettings;
  assignments(): Assignment[];
  assignmentForTarget(hostId: string, agentId: string): Assignment | null;
  activeTurnAssignments(workspaceId: string): Assignment[];
  queuedLocalAssignments(hostId: string, workspaceId: string): Assignment[];
  assignmentsByCoordination(coordinationId: string): Assignment[];
  assignment(id: string): Assignment | null;
  assignmentCompanionOrigin(assignment: Assignment): { companionId: string; turnId: string } | null;
  saveAssignment(assignment: Assignment): void;
  reports(): AgentReport[];
  reportsByCoordination(coordinationId: string): AgentReport[];
  reportsByAgent(agentId: string): AgentReport[];
  report(id: string): AgentReport | null;
  saveReport(report: AgentReport): void;
  crossQuestions(): CrossAgentQuestion[];
  crossQuestionsByCoordination(coordinationId: string): CrossAgentQuestion[];
  crossQuestion(id: string): CrossAgentQuestion | null;
  saveCrossQuestion(question: CrossAgentQuestion): void;
  peerHosts(): PeerHostSummary[];
  peerHost(hostId: string): PeerHostSummary | null;
  savePeerHost(peer: PeerHostSummary): void;
  deletePeerHost(hostId: string): void;
  computerSessions(): ComputerSession[];
  computerSession(id: string): ComputerSession | null;
  saveComputerSession(session: ComputerSession): void;
  deleteComputerSession(id: string): void;
  computerHandoffRequested(sessionId: string, handoff: ComputerHandoffState): void;
  computerAuditEvents(sessionId?: string, limit?: number): ComputerAuditEvent[];
  saveComputerAuditEvent(event: ComputerAuditEvent): void;
  pruneComputerAuditEvents(keepCount: number): number;
  computerSettings(): ComputerSettings;
  saveComputerSettings(settings: ComputerSettings): void;
  browserSessions(): BrowserSession[];
  browserSession(id: string): BrowserSession | null;
  saveBrowserSession(session: BrowserSession): void;
  deleteBrowserSession(id: string): void;
  browserHandoffRequested(sessionId: string, handoff: BrowserHandoffState): void;
  turns(agentId: string): Turn[];
  turn(id: string): Turn | null;
  recentTurnsBefore(agentId: string, beforeIndex: number, limit: number): Turn[];
  turnUsageForAgent?(agentId: string): TurnUsageRecord[];
  latestTurn(agentId: string): Turn | null;
  runningTurns(): Turn[];
  saveTurn(turn: Turn): void;
  item(id: string): Item | null;
  items(agentId: string): Item[];
  delegationItem(agentId: string, assignmentId: string): Extract<Item, { kind: "delegation" }> | null;
  crossQuestionItem(agentId: string, questionId: string): Extract<Item, { kind: "cross_question" }> | null;
  maxItemOrder(agentId: string, turnId: string): number;
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  activeStreamingItems(): Item[];
  pendingFollowUps(agentId: string): Extract<Item, { kind: "follow_up" }>[];
  openRequests(agentId: string): Extract<Item, { kind: "permission_request" | "question" }>[];
  saveItem(item: Item): void;
  deleteItem(agentId: string, itemId: string): boolean;
  eventsSinceRaw(seq: number, limit?: number): Array<{ seq: number; data: string }>;
  receipt(commandId: string): Receipt | null;
  receiptBinding(commandId: string): { authorityId: string; digest: string } | null;
  bindReceipt(commandId: string, authorityId: string, digest: string): void;
  saveReceipt(receipt: Receipt): void;
  finishReceipt(receipt: Receipt): void;
  pruneReceipts(keepCount: number): number;
  vaultCredentials(): HostCredential[];
  vaultCredential(id: string): HostCredential | null;
  saveVaultCredential(cred: HostCredential): void;
  deleteVaultCredential(id: string): void;
  agentProfiles(executor?: string): AgentProfile[];
  agentProfile(id: string): AgentProfile | null;
  saveAgentProfile(profile: AgentProfile): void;
  deleteAgentProfile(id: string): void;
  executorBindings(executor?: string): ExecutorBinding[];
  executorBinding(id: string): ExecutorBinding | null;
  saveExecutorBinding(binding: ExecutorBinding): void;
  deleteExecutorBinding(id: string): void;
  accountPools(executor?: string): AccountPool[];
  accountPool(id: string): AccountPool | null;
  saveAccountPool(pool: AccountPool): void;
  deleteAccountPool(id: string): void;
  accountPoolHealth(poolId: string): Record<string, AccountPoolMemberHealth>;
  saveAccountPoolMemberHealth(health: AccountPoolMemberHealth, opts?: { emit?: boolean }): void;
  clearAccountPoolMemberHealth(poolId: string, memberId: string): void;
  specs(): Spec[];
  spec(id: string): Spec | null;
  saveSpec(spec: Spec): void;
  deleteSpec(id: string): void;
  workspaceEnvAssetCounts?(
    workspaceId: string,
    repoKey: string | null,
  ): {
    activeSpecCount: number;
    peerHostCount: number;
  };
}

export type WorkspaceDirectory = (
  path: string,
) => { status: "available"; path: string } | { status: "relative" | "unavailable" };

export type WorkspaceDetails = (
  path: string,
) => Pick<Workspace, "unavailable" | "branch" | "primary" | "worktree" | "git">;

export interface AgentRuntimeStore extends UnitOfWork, WorkspaceReader, AgentRecords {
  agentsToRecover(): Agent[];
  libraryAdoption(agentId: string): LibraryAdoption | null;
  saveLibraryAdoption?(agentId: string, library: LibraryAdoption): void;
  libraryEntry(id: string): LibraryEntry | null;
  libraryEntryRevision(entryId: string, revision: number): LibraryResource | null;
  librarySettings(): LibrarySettings;
  nativeApplied(executor?: string): NativeAppliedRecord[];
  afterCommit(effect: () => void): void;
  turns(agentId: string): Turn[];
  recentTurnsBefore(agentId: string, beforeIndex: number, limit: number): Turn[];
  turnUsageForAgent?(agentId: string): TurnUsageRecord[];
  latestTurn(agentId: string): Turn | null;
  turnsWithStatus(status: Turn["status"]): Turn[];
  runningTurns(): Turn[];
  saveTurn(turn: Turn): void;
  item(id: string): Item | null;
  maxItemOrder?(agentId: string, turnId: string): number;
  agentProfile?(id: string): AgentProfile | null;
  saveAgentProfile?(profile: AgentProfile): void;
  executorBindings?(executor?: string): ExecutorBinding[];
  items(agentId: string): Item[];
  firstAgentMessagePair?(agentId: string): { userText: string | null; assistantText: string | null };
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  pendingCarriedContext(agentId: string): Extract<Item, { kind: "carried_context" }> | null;
  allItems(): Item[];
  activeStreamingItems(): Item[];
  pendingFollowUps(agentId: string): Extract<Item, { kind: "follow_up" }>[];
  openRequests(agentId: string): Extract<Item, { kind: "permission_request" | "question" }>[];
  saveItem(item: Item): void;
  deleteItem(agentId: string, itemId: string): boolean;
  /** Silent durability checkpoint during streaming; updates SQLite without appending to events. */
  checkpointItem(item: Item): void;
  delta(
    event:
      | StreamDelta
      | SoftwareStreamEvent
      | SlashCommandsStreamEvent
      | WorkspaceChangesStreamEvent
      | WorktreeDiscoveryStreamEvent
      | HistoryIndexStreamEvent
      | McpOAuthStreamEvent
      | GitCloneProgressEvent
      | CompanionStreamPhase
      | CompanionTraceStreamEvent,
  ): void;
  saveTurnUsage(turnId: string, agentId: string, usage: TurnUsage): void;
}

export interface ExecutorEventStore extends UnitOfWork {
  executorsChanged(event: Omit<Extract<HostEvent, { type: "executors.updated" }>, "seq">): void;
}
