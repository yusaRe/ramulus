// Typed transport to one Host: commands, reads and SSE observation.
import {
  type AccountChange,
  AccountImpact,
  AccountPool,
  type AccountPoolCreateInput,
  type AccountPoolUpdateInput,
  AccountReadback,
  AccountVaultRoutes,
  AcpRegistryCatalogResponse,
  type AcpRegistryInstallRequest,
  ActorContext,
  Agent,
  AgentContextDetail,
  AgentContextView,
  AgentProfile,
  type AgentProfileCreateInput,
  type AgentProfileUpdateInput,
  AgentReport,
  AgentSearchHit,
  type AgentSoftwareExecutor,
  type AgentSoftwareRequest,
  AgentSoftwareRoutes,
  AgentSoftwareStatus,
  type AttachmentKind,
  AttachmentRef,
  AuthSessionEvent,
  AuthSessionRoutes,
  type AuthSessionStartRequest,
  AuthSessionView,
  AutoResumeSettings,
  type BackupExportRequest,
  BackupExportResult,
  type BackupRestoreRequest,
  BackupRestoreResult,
  BackupReview,
  BackupScheduleConfig,
  BackupScheduleRunResult,
  type BackupScheduleUpdate,
  BrowserCursorEvent,
  BrowserDiscoveredServer,
  BrowserSessionSummary,
  binaryFilePreview,
  CapabilityRoutingRecommendResponse,
  CarriedContextBundle,
  type ChangeArea,
  ChangesCommitResult,
  type ChatImportRequest,
  ChatImportResult,
  ChatImportReview,
  type CheckpointRevertInput,
  CheckpointRevertResult,
  CheckpointRoutes,
  CliInstallActionResult,
  type CliInstallInput,
  CliInstallStatus,
  CloudAccountRoutes,
  CloudBindingStatus,
  type CloudBindRequest,
  CloudDeviceFlowPollResult,
  CloudDeviceFlowStart,
  CloudHostDirectoryEntry,
  CloudLocalAccess,
  type CloudLocalSessionRequest,
  CloudMeshSyncResult,
  CloudProvidersDiscovery,
  type CloudUnbindRequest,
  type CommandInput,
  type CommandType,
  CompanionArtifact,
  type CompanionAvatarCrop,
  type CompanionAvatarFrameMode,
  type CompanionAvatarMotionStyle,
  CompanionAvatarPackManifest,
  CompanionCapabilityStatus,
  CompanionCustomAvatar,
  type CompanionCustomAvatarKind,
  CompanionDelegation,
  CompanionInstanceConfig,
  type CompanionLayeredSvgPivots,
  CompanionMatter,
  CompanionMemoryFileContent,
  CompanionMemoryOverview,
  CompanionMemoryRun,
  type CompanionMemoryTier,
  CompanionNotificationDelivery,
  CompanionNotificationRule,
  CompanionPendingPermission,
  CompanionPublicMessage,
  CompanionRoutes,
  type CompanionSpriteSheetSpec,
  CompanionStatus as CompanionStatusSchema,
  CompanionStreamPhase,
  CompanionSummary,
  CompanionTraceStreamEvent,
  CompanionTriggerRule,
  CompanionTriggerRun,
  CompanionTriggerRunOutcome,
  CompanionTurn,
  CompanionWorkerSession,
  type ComposioApiKeyInput,
  ComposioConnectAppResult,
  ComposioConnectOAuthResult,
  type ComposioOAuthInput,
  ComposioStatus,
  ConnectivityRoutes,
  type ContextCarryPreset,
  type Conversation,
  ConversationSearchResponse,
  type ConversationSearchScope,
  CredentialUsageRef,
  CredentialVerifyResult,
  CrossAgentQuestion,
  CustomAcpAgent,
  type CustomAcpAgentCreateInput,
  type CustomAcpAgentUpdateInput,
  CustomAcpProbeResult,
  CustomAcpRoutes,
  type CustomAcpTestRequest,
  DataPortabilityRoutes,
  DeviceGrant,
  type DictationChunk,
  EffectiveLibraryPreview,
  ExecutorBinding,
  type ExecutorBindingUpsertInput,
  type ExecutorId,
  ExecutorInfo,
  ExecutorModelsCatalog,
  FileContent,
  FileCreateResult,
  FileEntry,
  FileRenameResult,
  type GenuiPublishInput,
  GenuiSurfaceDocument,
  GenuiSurfaceMeta,
  GitBranchListResult,
  GitCloneProgressEvent,
  GitHubRepoListResult,
  GitPrStatusResult,
  GlobalAgentFileContent,
  GlobalAgentFileEntry,
  type GlobalFileChange,
  GlobalFileResult,
  GraphDag,
  GraphImpact,
  GraphLineage,
  type GraphTreeNode,
  GraphTreeNodeSchema,
  HistoryExportResult,
  type HistoryHasFlag,
  HistoryIndexStatus,
  HistoryIndexStreamEvent,
  type HistoryLifecycleFilter,
  HistoryReindexResponse,
  HistorySearchResponse,
  HistorySessionsResponse,
  type HistorySortBy,
  type HistoryTimeBucket,
  HOST_MAINTENANCE_PATH,
  HookTestResult,
  HostAccessRoutes,
  HostCapacitySnapshot,
  HostCompanionDefaults,
  HostConnections,
  HostCredential,
  type HostCredentialInput,
  type HostCredentialUpdate,
  HostDirectoryListing,
  type HostEvent,
  HostExtensionInfo,
  HostExtensionsRoute,
  HostFsScanResult,
  HostInvitation,
  HostMaintenanceCommand,
  HostMaintenanceStatus,
  HostPermissionSettings,
  type HostPermissionUpdate,
  HostProof,
  HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  type IdentityRequest,
  InstructionSetPreview,
  type InviteRequest,
  Item,
  type LaunchOptions,
  LaunchResolution,
  LibraryConsumers,
  LibraryPluginEntry,
  LibraryPluginProbeResult,
  LibraryResolution,
  LibraryRevisionItem,
  type LibrarySyncKind,
  type LibraryTarget,
  type LocalSttModelId,
  LocalSttModelStatus,
  type LocalTtsModelId,
  LocalTtsModelStatus,
  LocalVoiceStatus,
  MAX_BUFFERED_DOWNLOAD_BYTES,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  type ManagementRequest,
  ManagementResult,
  type ManagementReview,
  MarketMcpItem,
  MarketMcpPage,
  MarketPluginItem,
  MarketSkillItem,
  MarketSkillPreview,
  McpHealthReport,
  McpLoginStatus,
  type McpMarketView,
  McpOAuthAccountSummary,
  McpOAuthStreamEvent,
  McpRouterConnectInfo,
  McpRouterStatus,
  MEDIA_PART_MAX_BYTES,
  MediaPlaybackInfo,
  MediaStreamTicket,
  ModelEffortOptions,
  NativeImportBatchResult,
  type NativeImportItemSpec,
  NativeInventorySnapshot,
  type NativeInventorySource,
  NativeSessionSummary,
  NativeSyncStatus,
  type NotificationClearInput,
  NotificationListResponse,
  type NotificationReadAllInput,
  NotificationRecord,
  NotificationRoutes,
  type PackageInitialTargets,
  type PackageKind,
  PackageSourceInstallResult,
  PackageSourceProbeResult,
  PairCode,
  PeerHostRoutes,
  PeerHostSummary,
  PendingSignIn,
  type PluginChange,
  PluginImpact,
  ProfileDiscoverResponse,
  type ProfileImportPreviewRequest,
  ProfileImportPreviewResponse,
  type ProfileImportRequest,
  ProfileImportResult,
  ProfilePackage,
  ProfileProbeResult,
  ProjectExportBundle,
  type ProjectImportItemSpec,
  ProjectImportResult,
  ProjectMcpPreview,
  type ProjectMcpSelection,
  ProjectNativeStatus,
  type ProtocolDecodeIssue,
  type PushTokenRegistration,
  parseConversationResilient,
  parseHostEventResilient,
  parseSnapshotResilient,
  QWEN_PCM_TYPE,
  QWEN_TTS_MODEL_ID,
  RELAY_PATH_HINT,
  RELAY_SPEECH_ACCEPT,
  ReadAnchor,
  Receipt,
  RecentTabEntry,
  type RelayProvisionInput,
  type RemoteAccessConfigUpdate,
  RemoteAccessStatus,
  type RouteKind,
  Routes,
  type RuntimeInstallInput,
  RuntimeInstallResult,
  type RuntimeSessionLifecycle,
  requiresExtendedVocabulary,
  ScheduleForecast,
  type ScheduleForecastInput,
  SchedulingRecommendation,
  SessionConfig,
  SessionIdentity,
  SettingsMessage,
  type SettingsQuery,
  SettingsReply,
  SettingsRoutes,
  SettingsTarget,
  SherpaRuntimeStatus,
  type SkillFileChange,
  SkillFileContent,
  SkillFileList,
  SkillFileResult,
  SkillPackage,
  SkillSourceProbeResult,
  SkillUpdateReport,
  SlashCommandCatalog,
  SlashCommandsStreamEvent,
  type Snapshot,
  SnapshotDeferredSlices,
  SoftwareStreamEvent,
  Spec,
  SpecFilesResponse,
  SpecRoutes,
  type SpecScope,
  SpecSearchHit,
  SpecValidationReport,
  StepUpPendingChallenge,
  StepUpStartResult,
  StepUpStatus,
  type StepUpVerifyInput,
  type StreamDelta,
  type StreamDeltaBatch,
  type StreamProfile,
  StudioAsset,
  StudioAssetList,
  type StudioRequest,
  StudioResult,
  SuitePackage,
  SuitePreview,
  SystemDoctorReport,
  SystemDoctorRoutes,
  studioAssetsRoute,
  studioRoute,
  type TailscaleServeEnableInput,
  TerminalBuffer,
  TerminalInfo,
  TerminalStreamTicket,
  ToolOutputChunk,
  TurnCheckpoint,
  type UpdateDeviceGrant,
  UsageBudgetConfig,
  UsageExecutorQuota,
  type UsageRange,
  UsageRoutes,
  type UsageSummaryQuery,
  UsageSummaryReport,
  UserPreferencesDocument,
  type UserPreferencesPatch,
  VaultStatus,
  VOICE_CATALOG_ACCEPT,
  VOICE_KOKORO_ACCEPT,
  VOICE_VOCABULARY_ACCEPT,
  VoiceConfig,
  type VoiceConfigUpdate,
  type VoiceDownloadMirror,
  VoiceRoutes,
  type VoiceSynthesizeRequest,
  VoiceTranscribeResult,
  WorkspaceChanges,
  WorkspaceChangesStreamEvent,
  WorkspaceCommitDetail,
  WorkspaceCommits,
  WorkspaceDiff,
  WorkspaceLocateResult,
  WorkspaceTree,
  WorktreeBootstrapDiscovery,
  WorktreeConflictReport,
  WorktreeDiffResult,
  WorktreeDiscoverySnapshot,
  WorktreeDiscoveryStreamEvent,
  WorktreeEntry,
  zodErrorToDecodeIssues,
} from "@ramulus/core";
import { z } from "zod";
import { type BrowserClient, createBrowserClient } from "./browser-client.ts";
import { type ComputerClient, createComputerClient } from "./computer-client.ts";
import {
  CommandOutcomeUnknownError,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
} from "./errors.ts";
import {
  computeAdaptiveReadLimit,
  computeAdaptiveTimeoutMs,
  type LinkQualitySummary,
  type LowBandwidthMode,
} from "./link-quality.ts";
import type { CacheScope, MediaFetchScheduler, MediaPriority } from "./local-cache.ts";
import { clientPerfEnd, clientPerfStart } from "./perf-instrumentation.ts";
import { readSse } from "./sse.ts";
import { createTerminalInputQueue } from "./terminal-input.ts";
import {
  connectTerminalSession,
  type TerminalConnection,
  type TerminalConnectionCallbacks,
  type TerminalConnectionOptions,
  type TerminalDuplexHandle,
} from "./terminal-socket.ts";

export interface HostClientOptions {
  /** Host origin, e.g. "http://127.0.0.1:4317". Empty string means same origin (Web/H5 served by the Host). */
  baseUrl: string;
  /** Bearer token (Desktop, CLI). Browsers use the paired session cookie instead. */
  token?: string | null;
  getToken?: () => Promise<string | null>;
  /** Agent-scoped session token (uses `Authorization: Ramulus-Agent <token>`, never operator routes). */
  agentToken?: string | null;
  device?: { token: string; hostId: string; dataEpoch: string };
  fetch?: typeof fetch;
  /** Report bytes only after the SDK has consumed a complete binary response. */
  onBinaryRead?: (response: Response, bytes: number, blob?: Blob) => void;
  /** Optional reader for full attachment and workspace preview responses. */
  readBinaryBlob?: (response: Response) => Promise<Blob>;
  /** Optional active route kind resolver (enables direct LAN/Tailscale Computer WebRTC & WS for paired Hosts). */
  getRouteKind?: () => RouteKind | null;
  /** Optional resolver for the active Relay route's request budget. */
  isRelayMetered?: () => boolean;
  /** True only while the receiver is pacing a slow legacy WebSocket download. */
  pacingLegacyDownloads?: () => boolean;
  /** Optional capability resolver indicating Host supports `POST /api/terminals/:id/stream-duplex`. */
  supportsTerminalDuplex?: () => boolean;
  /** Optional direct origin resolver when the active route is LAN or Tailscale. */
  getDirectBaseUrl?: () => string | null;
  getLanSocketOrigin?: () => string | null;
  /** Optional live RFC 6298 link-quality telemetry provider (for adaptive concurrency, timeouts & coalescing). */
  getLinkQuality?: () => LinkQualitySummary;
  /** Optional weak-network data-saver preference resolver (`"auto" | "on" | "off"`). */
  getLowBandwidthMode?: () => LowBandwidthMode;
  /** Rebind live viewers only after a verified switch on the same Host instance. */
  onRouteChange?: (restart: () => void, lifetime: AbortSignal) => void;
  /** Optional external RTT provider (e.g. active route probe RTT from remote-host transport). */
  /** Optional transient retry delays in ms for idempotent GET/HEAD requests (default: `[200, 600]` with jitter). */
  retryDelaysMs?: readonly number[];
  /** Default deadline per HTTP attempt, including the ordinary response body (30 seconds). */
  requestTimeoutMs?: number;
  /** Optional terminal keystroke coalescing delay in ms (default: 0 on local Host, 16 on remote Host). */
  terminalInputCoalesceMs?: number;
  /** Optional sink for non-fatal protocol decode diagnostics (quarantined/sanitized records or skipped events). */
  onDecodeIssues?: (issues: readonly ProtocolDecodeIssue[]) => void;
}

export {
  CommandOutcomeUnknownError,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
} from "./errors.ts";

/** Raised when saving a file whose disk content changed since it was last read or saved. */
export class FileConflictError extends HostRequestError {
  readonly current: FileContent | null;
  constructor(message: string, current: FileContent | null) {
    super(409, "file_conflict", message);
    this.name = "FileConflictError";
    this.current = current;
  }
}

export type TerminalStreamMessage =
  { type: "data"; data: string; cursor?: number } | { type: "exit"; exitCode: number | null };

export interface TerminalCreateOptions {
  cols: number;
  rows: number;
  name?: string | null;
  customTitle?: string | null;
  cwd?: string | null;
  command?: string | null;
  lifecycle?: RuntimeSessionLifecycle;
  reuse?: boolean;
}

export interface ObserveMeta {
  /** Host runtime instance ID reported on `/api/events`, when provided. */
  instanceId: string | null;
}

export interface AgentSoftwareUpdateAllResult {
  started: AgentSoftwareExecutor[];
  queued: AgentSoftwareExecutor[];
  skipped: AgentSoftwareExecutor[];
}

export interface AgentSoftwareClient {
  list(signal?: AbortSignal): Promise<AgentSoftwareStatus[]>;
  checkAll(signal?: AbortSignal): Promise<AgentSoftwareStatus[]>;
  updateAll(signal?: AbortSignal): Promise<AgentSoftwareUpdateAllResult>;
  request(
    executor: AgentSoftwareExecutor,
    operation: AgentSoftwareRequest,
    signal?: AbortSignal,
  ): Promise<AgentSoftwareStatus>;
}

export interface ConversationQueryOptions {
  beforeTurn?: number;
  aroundTurn?: number;
  afterTurn?: number;
  limit?: number;
  /** Target uncompressed size of stored turn and item rows. The requested turn always fits as a whole. */
  maxBytes?: number;
  sinceSeq?: number;
  /** Request compact projection (omits bulky settled tool_call input/output/diffs for on-demand hydration). */
  compact?: boolean;
  /** Request incremental turn/item delta since `sinceSeq` when available. */
  incremental?: boolean;
  /** Mark an idle conversation read as speculative so it yields to interactive reads on weak links. */
  prefetch?: boolean;
  signal?: AbortSignal;
  onDecodeIssues?: (issues: readonly ProtocolDecodeIssue[]) => void;
}

export interface ConversationSearchOptions {
  scope?: ConversationSearchScope;
  limit?: number;
  signal?: AbortSignal;
}

export interface HistorySessionsQuery {
  bucket?: HistoryTimeBucket;
  after?: number | string;
  before?: number | string;
  hostId?: string;
  projectId?: string;
  workspaceId?: string;
  branch?: string;
  executor?: string;
  lifecycle?: HistoryLifecycleFilter;
  state?: string;
  has?: readonly HistoryHasFlag[];
  sort?: HistorySortBy;
  limit?: number;
  cursor?: string;
  tzOffsetMin?: number;
  signal?: AbortSignal;
}

export interface HistorySearchQuery extends HistorySessionsQuery {
  q: string;
  includeReasoning?: boolean;
  includeToolOutput?: boolean;
}

export interface HistoryExportQuery {
  key: string;
  format?: "markdown" | "json";
  includeTools?: boolean;
  includeReasoning?: boolean;
  hostId?: string;
  signal?: AbortSignal;
}

export interface HistoryReindexInput {
  target?: "all" | "ramulus";
  hostId?: string;
  signal?: AbortSignal;
}

export interface NativeSessionsQueryOptions {
  executor?: ExecutorId;
  scope?: "workspace" | "all";
  refresh?: boolean;
  unimported?: boolean;
  limit?: number;
  signal?: AbortSignal;
}

export interface HistoryClient {
  sessions(query?: HistorySessionsQuery): Promise<HistorySessionsResponse>;
  search(query: string | HistorySearchQuery, opts?: Omit<HistorySearchQuery, "q">): Promise<HistorySearchResponse>;
  exportSession(query: HistoryExportQuery): Promise<HistoryExportResult>;
  status(options?: AbortSignal | { hostId?: string; signal?: AbortSignal }): Promise<HistoryIndexStatus>;
  reindex(input?: HistoryReindexInput, signal?: AbortSignal): Promise<HistoryReindexResponse>;
}

export interface ContextBundleQueryOptions {
  upToTurnId?: string | null;
  preset?: ContextCarryPreset;
  targetExecutor?: string;
  targetModel?: string | null;
  signal?: AbortSignal;
}

export type VoiceTranscribeInput =
  | {
      audioBlob: Blob;
      mime?: string;
      fileName?: string;
      language?: string;
      audioBase64?: undefined;
    }
  | {
      audioBase64: string;
      mime: string;
      fileName?: string;
      language?: string;
      audioBlob?: undefined;
    };

export interface GenuiReadOptions {
  agentId?: string | null;
  companionId?: string | null;
  resourceId?: string | null;
  signal?: AbortSignal;
}

export interface ResolvedMediaStream {
  url: string;
  size: number;
  mime: string;
  etag: string;
  expiresAt: number;
}

export interface AttachmentUploadPayload {
  kind: AttachmentKind;
  name: string;
  mime: string;
  data: Blob | Uint8Array;
  thumb?: Blob | Uint8Array | null;
  sha256?: string | null;
  width?: number | null;
  height?: number | null;
  lqip?: string | null;
  sourcePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  language?: string | null;
  url?: string | null;
  selector?: string | null;
  lineCount?: number | null;
}

export interface ObserveOptions {
  streamId?: string;
  profile?: StreamProfile;
  readTimeoutMs?: number;
  /** Initial observed agent IDs sent on `?focus=<csv>` so reconnects avoid an extra serial POST. */
  focus?: readonly string[] | null;
  /** Optional active watched workspace ID sent on `?workspaceId=<id>` so reconnects avoid an extra serial POST. */
  workspaceId?: string | null;
  /** Optional RTT-adapted SSE `item.delta` coalescing window in milliseconds (`0..250`). */
  deltaWindowMs?: number | null;
  /** Optional SSE `Last-Event-ID` cursor forwarded on reconnect. */
  lastEventId?: string | null;
  /** Invoked when the SSE stream receives an explicit `id:` field. */
  onEventId?: (id: string) => void;
  /** Invoked when `/api/events` rejects the cursor with HTTP `410` (e.g. `cursor_expired` / `resync`). */
  onCursorExpired?: (error: HostRequestError) => void;
  /** Invoked on SSE comment heartbeats (e.g. `: ping`) to keep liveness timestamps fresh while idle. */
  onHeartbeat?: () => void;
  /** Opt into advisory path changes on an authenticated Relay fallback. */
  onPathHint?: () => void;
  /** Invoked when a non-fatal durable event decode issue is quarantined/skipped without dropping the stream. */
  onDecodeIssues?: (issues: readonly ProtocolDecodeIssue[]) => void;
  /** Request combined snapshot + live SSE in 1 RTT (`GET /api/events?includeSnapshot=1`). */
  includeSnapshot?: boolean;
  snapshotCompact?: boolean;
  snapshotDeferHeavy?: boolean;
  snapshotArchivedLimit?: number;
  snapshotEtag?: string | null;
  /** Invoked when `event: snapshot` arrives on a combined `/api/events?includeSnapshot=1` stream. */
  onSnapshot?: (snapshot: Snapshot, etag: string | null) => void;
  /** Invoked when `event: snapshot.unchanged` arrives on a combined `/api/events?includeSnapshot=1` stream. */
  onSnapshotUnchanged?: (seq: number, etag: string | null) => void;
}

/** Allow a foreground probe or several automatic reconnect attempts before showing a notice. */
export const SILENT_RECONNECT_GRACE_MS = 5_000;

export function isCursorExpiredError(err: unknown): boolean {
  return err instanceof HostRequestError && err.status === 410;
}

export interface SilentReconnectGraceTracker {
  markDisconnected(now?: number): boolean;
  markConnected(): void;
  isWithinGrace(now?: number): boolean;
  disconnectedSince(): number | null;
  dispose(): void;
}

export function createSilentReconnectGraceTracker(
  graceMs = SILENT_RECONNECT_GRACE_MS,
  onGraceExpired?: () => void,
): SilentReconnectGraceTracker {
  let since: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    markDisconnected(now = Date.now()) {
      if (since === null) {
        since = now;
        clearTimer();
        if (onGraceExpired) {
          timer = setTimeout(() => {
            timer = null;
            if (since !== null) onGraceExpired();
          }, graceMs);
        }
      }
      return now - since < graceMs;
    },
    markConnected() {
      since = null;
      clearTimer();
    },
    isWithinGrace(now = Date.now()) {
      return since !== null && now - since < graceMs;
    },
    disconnectedSince() {
      return since;
    },
    dispose() {
      since = null;
      clearTimer();
    },
  };
}

export interface CompanionMessagesQuery {
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  matterId?: string;
  sinceSeq?: number;
  incremental?: boolean;
  signal?: AbortSignal;
}

export const CompanionMessagesPage = z.object({
  messages: z.array(CompanionPublicMessage),
  hasMore: z.boolean(),
  hasNewer: z.boolean().default(false),
  oldestSeq: z.number().int().nullable(),
  newestSeq: z.number().int().nullable(),
  seq: z.number().int().optional(),
  unchanged: z.boolean().optional(),
  incremental: z.boolean().optional(),
  removedMessageIds: z.array(z.string()).optional(),
});
export type CompanionMessagesPage = z.infer<typeof CompanionMessagesPage>;

export const CompanionTurnTracePage = z.object({
  turnId: z.string(),
  entries: z.array(z.record(z.string(), z.unknown())),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type CompanionTurnTracePage = z.infer<typeof CompanionTurnTracePage>;

export const CompanionTurnContext = z
  .object({
    companionId: z.string(),
    turnId: z.string(),
    role: z.enum(["main", "worker", "delegate"]),
    priority: z.string().optional(),
    sourceKind: z.string().optional(),
    grantCap: z.enum(["readonly_triage", "standard"]).nullable().optional(),
    untrustedSource: z.boolean().optional(),
    workspacePath: z.string().optional(),
    runtimeRevision: z.string().nullable().optional(),
    memoryRevision: z.string().nullable().optional(),
    outputDirectory: z.string().nullable().optional(),
    scratchRelDir: z.string().nullable().optional(),
    workerId: z.string().nullable().optional(),
    delegationId: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    brief: z.string().nullable().optional(),
    attachments: z.array(z.unknown()).optional(),
    triggerPayload: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .passthrough();
export type CompanionTurnContext = z.infer<typeof CompanionTurnContext>;

export const CompanionPublishReceipt = z.object({
  companionId: z.string(),
  opId: z.string(),
  payloadHash: z.string(),
  messageId: z.string(),
  createdAt: z.number().int(),
  data: z.record(z.string(), z.unknown()),
});
export type CompanionPublishReceipt = z.infer<typeof CompanionPublishReceipt>;

export const CompanionDelegationTarget = z.object({
  hostId: z.string(),
  hostName: z.string(),
  dataEpoch: z.string(),
  companionId: z.string(),
  slug: z.string(),
  name: z.string(),
  isPrimary: z.boolean(),
  status: CompanionStatusSchema,
  local: z.boolean(),
  transportMode: z.enum(["local", "peer_direct", "client_relay"]),
  transportModes: z.array(z.enum(["local", "peer_direct", "client_relay"])).optional(),
  eligible: z.boolean(),
  ineligibleReason: z.string().nullable(),
});
export type CompanionDelegationTarget = z.infer<typeof CompanionDelegationTarget>;

export const CompanionFilesResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dir"), path: z.string(), entries: z.array(FileEntry) }),
  z.object({ kind: z.literal("file"), path: z.string(), file: FileContent }),
]);
export type CompanionFilesResult = z.infer<typeof CompanionFilesResult>;

export const CompanionTriggerPreviewResult = z.object({
  triggerId: z.string(),
  companionId: z.string(),
  matched: z.boolean(),
  filterMatched: z.boolean(),
  extractedPayload: z.record(z.string(), z.unknown()),
  inQuietHours: z.boolean(),
  wouldOutcome: CompanionTriggerRunOutcome,
  grantCap: z.enum(["readonly_triage", "standard"]),
  untrustedSource: z.boolean(),
  reason: z.string().nullable(),
});
export type CompanionTriggerPreviewResult = z.infer<typeof CompanionTriggerPreviewResult>;

export type CompanionAvatarUploadPayload =
  | {
      pack: Blob | Uint8Array;
      name?: string;
    }
  | {
      kind: CompanionCustomAvatarKind;
      /** Reuse only this Companion's active single-image source for a new foreground. */
      sourceAssetId?: string;
      label?: string;
      frameMode?: CompanionAvatarFrameMode;
      crop?: Partial<CompanionAvatarCrop>;
      motionStyle?: CompanionAvatarMotionStyle;
      dominantGlow?: string | null;
      showEffects?: boolean;
      allowAccessories?: boolean;
      spriteSheet?: CompanionSpriteSheetSpec;
      pivots?: CompanionLayeredSvgPivots;
      patLines?: string[];
      files: Record<string, { data: Blob | Uint8Array; mime?: string; name?: string }>;
    };

export const CompanionAvatarImportResponse = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("custom"),
    customAvatar: CompanionCustomAvatar,
  }),
  z.object({
    kind: z.literal("parametric"),
    parametric: CompanionAvatarPackManifest.shape.parametric.unwrap(),
    label: z.string().optional(),
  }),
]);
export type CompanionAvatarImportResponse = z.infer<typeof CompanionAvatarImportResponse>;

export interface CompanionClient {
  list(signal?: AbortSignal): Promise<CompanionSummary[]>;
  defaults(signal?: AbortSignal): Promise<HostCompanionDefaults>;
  get(companionId: string, signal?: AbortSignal): Promise<CompanionInstanceConfig>;
  messages(companionId: string, query?: CompanionMessagesQuery): Promise<CompanionMessagesPage>;
  uploadAttachment(companionId: string, payload: AttachmentUploadPayload, signal?: AbortSignal): Promise<AttachmentRef>;
  uploadAvatar?(
    companionId: string,
    payload: CompanionAvatarUploadPayload,
    signal?: AbortSignal,
  ): Promise<CompanionAvatarImportResponse>;
  avatarAsset?(
    companionId: string,
    assetId: string,
    slot: string,
    options?: {
      signal?: AbortSignal;
      scheduler?: MediaFetchScheduler;
      scope?: CacheScope | null;
      priority?: MediaPriority;
    },
  ): Promise<Blob>;
  exportAvatar?(companionId: string, signal?: AbortSignal): Promise<{ blob: Blob; filename: string }>;
  artifacts(
    companionId: string,
    options?: { turnId?: string; messageId?: string; signal?: AbortSignal },
  ): Promise<CompanionArtifact[]>;
  permissions(companionId: string, signal?: AbortSignal): Promise<CompanionPendingPermission[]>;
  artifact(
    companionId: string,
    artifactId: string,
    options?: {
      variant?: "thumb" | "full";
      signal?: AbortSignal;
      scheduler?: MediaFetchScheduler;
      scope?: CacheScope | null;
      priority?: MediaPriority;
    },
  ): Promise<Blob>;
  artifactRange?(
    companionId: string,
    artifactId: string,
    range: { start: number; end: number },
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; etag: string | null }>;
  turns(
    companionId: string,
    options?: AbortSignal | { limit?: number; signal?: AbortSignal },
  ): Promise<CompanionTurn[]>;
  turnTrace(
    companionId: string,
    turnId: string,
    options?: { offset?: number; limit?: number; filter?: string; signal?: AbortSignal },
  ): Promise<CompanionTurnTracePage>;
  turnContext(companionId: string, signal?: AbortSignal): Promise<CompanionTurnContext>;
  publishReceipt(companionId: string, opId: string, signal?: AbortSignal): Promise<CompanionPublishReceipt | null>;
  workers(
    companionId: string,
    options?: AbortSignal | { matterId?: string; signal?: AbortSignal },
  ): Promise<CompanionWorkerSession[]>;
  matters(companionId: string, signal?: AbortSignal): Promise<CompanionMatter[]>;
  delegations(companionId: string, signal?: AbortSignal): Promise<CompanionDelegation[]>;
  delegationTargets(
    originHostIdOrSignal?: string | AbortSignal | { originHostId?: string | null; signal?: AbortSignal },
    signal?: AbortSignal,
  ): Promise<CompanionDelegationTarget[]>;
  delegationAttachment(companionId: string, delegationId: string, name: string, signal?: AbortSignal): Promise<Blob>;
  relayDelegationArtifact(delegationId: string, name: string, signal?: AbortSignal): Promise<Blob>;
  memory(
    companionId: string,
    options?: { tier?: CompanionMemoryTier; signal?: AbortSignal },
  ): Promise<CompanionMemoryOverview>;
  memoryFile(companionId: string, path: string, signal?: AbortSignal): Promise<CompanionMemoryFileContent>;
  memoryRuns(companionId: string, signal?: AbortSignal): Promise<CompanionMemoryRun[]>;
  files(companionId: string, path?: string, signal?: AbortSignal): Promise<CompanionFilesResult>;
  capabilities(companionId: string, signal?: AbortSignal): Promise<CompanionCapabilityStatus>;
  triggers(companionId: string, signal?: AbortSignal): Promise<CompanionTriggerRule[]>;
  triggerRuns(
    companionId: string,
    options?: { triggerId?: string; limit?: number; signal?: AbortSignal },
  ): Promise<CompanionTriggerRun[]>;
  triggerPreview(
    companionId: string,
    triggerId: string,
    payload?: Record<string, unknown>,
    options?: { eventId?: string; signal?: AbortSignal },
  ): Promise<CompanionTriggerPreviewResult>;
  notificationRules(companionId: string, signal?: AbortSignal): Promise<CompanionNotificationRule[]>;
  notificationDeliveries(
    companionId: string,
    options?: AbortSignal | { limit?: number; signal?: AbortSignal },
  ): Promise<CompanionNotificationDelivery[]>;
}

export interface AgentAuthClient {
  pending?(executor: ExecutorId, profile?: string, signal?: AbortSignal): Promise<{ pending: PendingSignIn | null }>;
  start(input: AuthSessionStartRequest, signal?: AbortSignal): Promise<AuthSessionView>;
  get(id: string, signal?: AbortSignal): Promise<AuthSessionView>;
  events(id: string, signal: AbortSignal): AsyncGenerator<AuthSessionEvent>;
  input(id: string, data: string): Promise<void>;
  resize(id: string, size: { cols: number; rows: number }): Promise<void>;
  callbackRelay(id: string, callbackUrl: string): Promise<{ status: number; ok: boolean }>;
  cancel(id: string): Promise<AuthSessionView>;
  switchAccount(
    executor: ExecutorId,
    input: {
      accountId: string;
      provider?: string | null;
      workspaceAccountId?: string | null;
      profileId?: string | null;
    },
  ): Promise<{ ok: boolean; executor?: ExecutorInfo; readback?: AccountReadback }>;
  logout(
    executor: ExecutorId,
    provider?: string | null,
    accountId?: string | null,
    profileId?: string | null,
  ): Promise<{ ok: boolean; executor?: ExecutorInfo; readback?: AccountReadback }>;
}

export interface VaultClient {
  status(signal?: AbortSignal): Promise<VaultStatus>;
  list(signal?: AbortSignal): Promise<HostCredential[]>;
  create(input: HostCredentialInput): Promise<HostCredential>;
  update(id: string, input: HostCredentialUpdate): Promise<HostCredential>;
  remove(id: string, options?: { force?: boolean }): Promise<void>;
  verify(id: string, signal?: AbortSignal): Promise<CredentialVerifyResult>;
}

export interface AgentProfilesClient {
  list(executor?: ExecutorId, signal?: AbortSignal): Promise<AgentProfile[]>;
  create(input: AgentProfileCreateInput): Promise<AgentProfile>;
  update(id: string, input: AgentProfileUpdateInput): Promise<AgentProfile>;
  remove(id: string): Promise<void>;
  probe(id: string, signal?: AbortSignal): Promise<ProfileProbeResult>;
  discover(signal?: AbortSignal): Promise<ProfileDiscoverResponse>;
  previewImport(input: ProfileImportPreviewRequest, signal?: AbortSignal): Promise<ProfileImportPreviewResponse>;
  import(input: ProfileImportRequest, signal?: AbortSignal): Promise<ProfileImportResult>;
}

export interface ExecutorBindingsClient {
  review?(input: AccountChange, signal?: AbortSignal): Promise<AccountImpact>;
  list(executor?: ExecutorId, signal?: AbortSignal): Promise<ExecutorBinding[]>;
  upsert(input: ExecutorBindingUpsertInput): Promise<ExecutorBinding>;
  remove(id: string): Promise<void>;
}

export interface AccountPoolsClient {
  list(executor?: ExecutorId, signal?: AbortSignal): Promise<AccountPool[]>;
  create(input: AccountPoolCreateInput): Promise<AccountPool>;
  update(id: string, input: AccountPoolUpdateInput): Promise<AccountPool>;
  remove(id: string): Promise<void>;
  probe(id: string, options?: { force?: boolean }, signal?: AbortSignal): Promise<AccountPool>;
  clearCooldown(id: string, memberId: string): Promise<AccountPool>;
}

export interface SpecsClient {
  list(signal?: AbortSignal): Promise<Spec[]>;
  get(specId: string, signal?: AbortSignal): Promise<Spec>;
  files(
    specId: string,
    options?: { workingCopyWorkspaceId?: string | null; signal?: AbortSignal },
  ): Promise<SpecFilesResponse>;
  validate(specId: string, signal?: AbortSignal): Promise<SpecValidationReport>;
  search(
    query: string,
    options?: { scope?: SpecScope; limit?: number; signal?: AbortSignal },
  ): Promise<SpecSearchHit[]>;
}

export interface CustomAgentsClient {
  list(signal?: AbortSignal): Promise<CustomAcpAgent[]>;
  create(input: CustomAcpAgentCreateInput): Promise<CustomAcpAgent>;
  update(id: string, input: CustomAcpAgentUpdateInput): Promise<CustomAcpAgent>;
  remove(id: string): Promise<void>;
  test(input: CustomAcpTestRequest, signal?: AbortSignal): Promise<CustomAcpProbeResult>;
}

export interface AcpRegistryClient {
  catalog(options?: { refresh?: boolean; query?: string; signal?: AbortSignal }): Promise<AcpRegistryCatalogResponse>;
  install(input: AcpRegistryInstallRequest, signal?: AbortSignal): Promise<{ agent: CustomAcpAgent; updated: boolean }>;
}

export type GitHubAvatarFetchResult =
  | { status: "ok"; blob: Blob; etag?: string | undefined }
  | { status: "not_modified"; etag?: string | undefined }
  | { status: "not_found" }
  | { status: "error"; retryAfterMs?: number | undefined };

export interface OriginalDownload {
  size: number;
  body: ReadableStream<Uint8Array>;
  /** Alternative to consuming body. Reads up to 1 MiB from the same revision. */
  readChunk?(offset: number, signal: AbortSignal): Promise<Uint8Array>;
}

export interface FilePlayback extends MediaPlaybackInfo {
  readPart(index: number, signal: AbortSignal): Promise<ArrayBuffer>;
}

export interface HostClient {
  readonly baseUrl: string;
  /** Updates the target origin (e.g. when the local Host switches ports) and invalidates origin-scoped token/ETag caches. */
  setBaseUrl?(nextUrl: string): void;
  /** Returns the latest Host ID and dataEpoch observed from Host HTTP response headers. */
  observedIdentity?(): { hostId: string | null; dataEpoch: string | null };
  /** Returns the active route kind (`"lan" | "tailscale" | "relay"`) when managed by a remote Host transport. */
  getRouteKind?(): RouteKind | null;
  /** Join the remote transport's authenticated route selection before assembling a cache-dependent read. */
  prepareRoute?(): Promise<void>;
  /** Whether the active Relay route requires conservative background and media request budgets. */
  isRelayMetered?(): boolean;
  /** Smoothed time to ordinary HTTP response headers, in milliseconds. */
  observedRttMs?(): number | null;
  /** Live RFC 6298 link quality snapshot (SRTT, jitter, loss rate, weak-net grade) when available. */
  getLinkQuality?(): LinkQualitySummary;
  /** Last ordinary response body consumed by the SDK, measured from the start of its HTTP attempt. */
  observedResponseTiming?(): { headersMs: number; totalMs: number; completed: boolean } | null;
  /** Time to response headers on the configured Host's identity endpoint, independent of application requests. */
  probeRttMs?(signal: AbortSignal): Promise<number | null>;
  /** Speculatively pre-warms an idle resumable Agent's native CLI process (best-effort, non-blocking). */
  warmAgent?(agentId: string, signal?: AbortSignal): Promise<void>;
  /** Available to a local Host operator or remote device with `manage_software`. */
  readonly agentSoftware?: AgentSoftwareClient;
  readonly customAgents?: CustomAgentsClient;
  readonly acpRegistry?: AcpRegistryClient;
  /** Available to a local Host operator or remote device with `manage_auth`. */
  readonly agentAuth?: AgentAuthClient;
  readonly vault?: VaultClient;
  readonly profiles?: AgentProfilesClient;
  readonly bindings?: ExecutorBindingsClient;
  readonly pools?: AccountPoolsClient;
  readonly computer: ComputerClient;
  readonly browser?: BrowserClient;
  readonly specs?: SpecsClient;
  readonly history?: HistoryClient;
  readonly companion?: CompanionClient;
  /** Machine-specific. Use directory.clientForHost(key), never the default Host of a merged directory. */
  maintenance?(command: HostMaintenanceCommand, signal?: AbortSignal): Promise<HostMaintenanceStatus>;
  deviceManagement?(input: ManagementRequest, signal?: AbortSignal): Promise<ManagementResult>;
  readonly deviceAccess?: {
    reviewManagement?(id: string, input: ManagementReview, signal?: AbortSignal): Promise<ManagementResult>;
    invite(request: InviteRequest): Promise<HostInvitation>;
    list(signal?: AbortSignal): Promise<DeviceGrant[]>;
    update?(id: string, input: UpdateDeviceGrant): Promise<DeviceGrant>;
    revoke(id: string): Promise<void>;
  };
  deviceGrant?(signal?: AbortSignal): Promise<DeviceGrant>;
  readonly hostConnections?: {
    read(signal?: AbortSignal): Promise<HostConnections>;
    update(transform: (current: HostConnections) => HostConnections): Promise<HostConnections>;
  };
  readonly peerHosts?: {
    list(signal?: AbortSignal): Promise<PeerHostSummary[]>;
    add(input: { invitation: string; alias?: string; allowedCapabilities?: string[] }): Promise<PeerHostSummary>;
    remove(hostId: string): Promise<void>;
    setEnabled(hostId: string, enabled: boolean): Promise<PeerHostSummary>;
    test(
      hostId: string,
      signal?: AbortSignal,
    ): Promise<{
      ok: boolean;
      latencyMs: number;
      capacity?: HostCapacitySnapshot | undefined;
      error?: string | undefined;
    }>;
  };
  context?(signal?: AbortSignal): Promise<ActorContext>;
  capacity?(signal?: AbortSignal): Promise<HostCapacitySnapshot>;
  listSkills?(signal?: AbortSignal): Promise<SkillPackage[]>;
  getSkill?(name: string, signal?: AbortSignal): Promise<SkillPackage>;
  listProfiles?(signal?: AbortSignal): Promise<ProfilePackage[]>;
  getProfile?(name: string, suite?: string | null, signal?: AbortSignal): Promise<ProfilePackage>;
  listSuites?(signal?: AbortSignal): Promise<SuitePackage[]>;
  getSuite?(name: string, signal?: AbortSignal): Promise<SuitePackage>;
  previewSuite?(
    name: string,
    options?: { workspaceId?: string; parentExecutor?: ExecutorId },
    signal?: AbortSignal,
  ): Promise<SuitePreview>;
  recommendCapabilityRouting?(
    options?: { overwriteExisting?: boolean },
    signal?: AbortSignal,
  ): Promise<CapabilityRoutingRecommendResponse>;
  settingsTargets?(signal?: AbortSignal): Promise<SettingsTarget[]>;
  settingsQuery?(query: SettingsQuery, signal?: AbortSignal): Promise<SettingsReply>;
  stagePhoto?(target: string, image: Blob): Promise<{ ref: string }>;
  watchSettings?(
    target: SettingsTarget,
    signal: AbortSignal,
    handler: (
      message: SettingsMessage,
      photo: () => Promise<Blob>,
      authorize: () => Promise<boolean>,
    ) => Promise<SettingsReply>,
    onReady?: () => void,
  ): Promise<void>;
  resolveLaunch?(
    workspaceId: string,
    executor: string,
    surface: string,
    options?: LaunchOptions,
  ): Promise<LaunchResolution>;
  agentIdentity?(id: string, request: IdentityRequest, signal?: AbortSignal): Promise<SessionIdentity>;
  agentConfig?(id: string, signal?: AbortSignal): Promise<SessionConfig>;
  libraryConsumers?(entryId: string, signal?: AbortSignal): Promise<LibraryConsumers>;
  libraryResolution?(
    workspaceId: string,
    executor: string,
    agentId?: string,
    signal?: AbortSignal,
  ): Promise<LibraryResolution>;
  libraryEffective?(workspaceId: string, executor: ExecutorId, signal?: AbortSignal): Promise<EffectiveLibraryPreview>;
  libraryRevisions?(entryId: string, signal?: AbortSignal): Promise<LibraryRevisionItem[]>;
  getPreferences?(signal?: AbortSignal, options?: { hostId?: string }): Promise<UserPreferencesDocument | null>;
  updatePreferences?(
    doc: UserPreferencesDocument,
    signal?: AbortSignal,
    options?: { hostId?: string },
  ): Promise<UserPreferencesDocument>;
  patchPreferences?(
    patch: UserPreferencesPatch,
    signal?: AbortSignal,
    options?: { hostId?: string },
  ): Promise<UserPreferencesDocument>;
  getPermissionSettings?(signal?: AbortSignal, hostKey?: string): Promise<HostPermissionSettings>;
  updatePermissionSettings?(
    update: HostPermissionUpdate,
    signal?: AbortSignal,
    hostKey?: string,
  ): Promise<HostPermissionSettings>;
  getAutoResumeSettings?(
    signal?: AbortSignal,
    options?: { hostKey?: string; hostId?: string },
  ): Promise<AutoResumeSettings>;
  updateAutoResumeSettings?(
    settings: AutoResumeSettings,
    signal?: AbortSignal,
    options?: { hostKey?: string; hostId?: string },
  ): Promise<AutoResumeSettings>;
  getWorktreeDiscoverySettings?(
    signal?: AbortSignal,
    options?: { hostKey?: string; hostId?: string },
  ): Promise<HostWorktreeDiscoverySettings>;
  updateWorktreeDiscoverySettings?(
    settings: HostWorktreeDiscoverySettingsUpdate,
    signal?: AbortSignal,
    options?: { hostKey?: string; hostId?: string },
  ): Promise<HostWorktreeDiscoverySettings>;
  libraryNativeStatus?(signal?: AbortSignal): Promise<NativeSyncStatus>;
  libraryNativeSyncRun?(signal?: AbortSignal): Promise<NativeSyncStatus>;
  libraryNativeSyncResolve?(
    problemId: string,
    action: "use_ramulus" | "keep_mine" | "import" | "take_edits",
    signal?: AbortSignal,
  ): Promise<NativeSyncStatus>;
  libraryNativeSyncTakeEdits?(problemId: string, signal?: AbortSignal): Promise<NativeSyncStatus>;
  libraryNativeSyncRestore?(backupId: string, signal?: AbortSignal): Promise<NativeSyncStatus>;
  libraryNativeInventory?(signal?: AbortSignal): Promise<NativeInventorySnapshot>;
  libraryNativeImport?(
    executor: NativeInventorySource,
    kind: LibrarySyncKind,
    name: string,
    signal?: AbortSignal,
    options?: { targetExecutors?: readonly ExecutorId[] | undefined },
  ): Promise<{ entryId: string }>;
  libraryNativeImportBatch?(
    items: readonly NativeImportItemSpec[],
    signal?: AbortSignal,
  ): Promise<NativeImportBatchResult>;
  libraryNativeHandOver?(
    items: ReadonlyArray<{ executor: NativeInventorySource; name: string }>,
    signal?: AbortSignal,
  ): Promise<{ handedOver: Array<{ entryId: string; name: string; homeOrigin: string }>; status: NativeSyncStatus }>;
  libraryNativeRemoveFound?(
    items: ReadonlyArray<{ executor: NativeInventorySource; kind: LibrarySyncKind; name: string }>,
    signal?: AbortSignal,
  ): Promise<{ removed: number; skipped: number }>;
  libraryGlobalFileChange?(
    executor: ExecutorId,
    change: GlobalFileChange,
    signal?: AbortSignal,
  ): Promise<GlobalFileResult>;
  libraryGlobalFiles?(signal?: AbortSignal): Promise<GlobalAgentFileEntry[]>;
  libraryGlobalFileRead?(executor: ExecutorId, signal?: AbortSignal): Promise<GlobalAgentFileContent>;
  libraryGlobalFileWrite?(executor: ExecutorId, text: string, signal?: AbortSignal): Promise<GlobalAgentFileContent>;
  libraryGlobalFileWriteBlock?(executor: ExecutorId, signal?: AbortSignal): Promise<GlobalAgentFileContent>;
  libraryMcpHealth?(signal?: AbortSignal): Promise<McpHealthReport[]>;
  libraryProjectMcpPreview?(input: ProjectMcpSelection, signal?: AbortSignal): Promise<ProjectMcpPreview>;
  libraryInstructionSetPreview?(setId: string, signal?: AbortSignal): Promise<InstructionSetPreview>;
  libraryMcpCheck?(entryIds?: readonly string[], signal?: AbortSignal): Promise<McpHealthReport[]>;
  libraryMcpMarket?(
    query?: string,
    signal?: AbortSignal,
    options?: { view?: McpMarketView | undefined },
  ): Promise<MarketMcpItem[]>;
  libraryMcpMarketPage?(
    query?: string,
    signal?: AbortSignal,
    options?: { view?: McpMarketView | undefined; cursor?: string | undefined },
  ): Promise<MarketMcpPage>;
  libraryComposioStatus?(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<ComposioStatus>;
  libraryComposioConnectOAuth?(input?: ComposioOAuthInput, signal?: AbortSignal): Promise<ComposioConnectOAuthResult>;
  libraryComposioConnectApiKey?(input: ComposioApiKeyInput, signal?: AbortSignal): Promise<ComposioStatus>;
  libraryComposioDisconnect?(input?: { removeEntry?: boolean }, signal?: AbortSignal): Promise<ComposioStatus>;
  libraryComposioAppConnect?(
    input: { toolkit: string; callbackUrl?: string },
    signal?: AbortSignal,
  ): Promise<ComposioConnectAppResult>;
  libraryComposioAppRefresh?(input?: { toolkits?: string[] }, signal?: AbortSignal): Promise<ComposioStatus>;
  libraryMcpRouterStatus?(signal?: AbortSignal): Promise<McpRouterStatus>;
  libraryMcpRouterConnect?(signal?: AbortSignal): Promise<McpRouterConnectInfo>;
  libraryMcpPreinstall?(
    entryId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; packageSpec: string | null; binPath: string | null; message: string }>;
  libraryMcpOAuthStatus?(entryId: string, flowId: string, signal?: AbortSignal): Promise<McpLoginStatus>;
  libraryMcpOAuthCancel?(entryId: string, flowId: string): Promise<{ cancelled: boolean }>;
  libraryMcpOAuthStart?(
    entryId: string,
    label?: string,
    signal?: AbortSignal,
  ): Promise<{ authUrl: string; state: string; flowId?: string | undefined; expiresAt: number; redirectUri: string }>;
  libraryMcpOAuthAccounts?(entryId: string, signal?: AbortSignal): Promise<McpOAuthAccountSummary[]>;
  libraryMcpOAuthUseAccount?(
    entryId: string,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<McpOAuthAccountSummary[]>;
  libraryMcpOAuthRemoveAccount?(
    entryId: string,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<McpOAuthAccountSummary[]>;
  librarySkillsMarket?(
    query?: string,
    signal?: AbortSignal,
    options?: { tab?: "popular" | "trending" | "hot" | "official" | undefined; page?: number | undefined },
  ): Promise<MarketSkillItem[]>;
  librarySkillsMarketPreview?(
    input: { repo: string; name: string; ref?: string | undefined; subpath?: string | undefined },
    signal?: AbortSignal,
  ): Promise<MarketSkillPreview>;
  librarySkillsProbe?(
    source: string,
    options?: AbortSignal | { signal?: AbortSignal; operationId?: string },
  ): Promise<SkillSourceProbeResult>;
  librarySkillsInstall?(
    input: {
      source: string;
      subpaths?: string[];
      skillName?: string;
      targets?: LibraryTarget[];
      replaceExisting?: boolean;
      linkLocal?: boolean;
      coexistOnConflict?: boolean;
      operationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ installed: Array<{ entryId: string; name: string }>; skipped: string[] }>;
  librarySkillsUpdates?(signal?: AbortSignal): Promise<SkillUpdateReport>;
  librarySkillsUpdate?(
    entryId: string,
    options?: { replaceEdits?: boolean; operationId?: string; signal?: AbortSignal },
  ): Promise<{ updated: boolean; reason?: string | undefined }>;
  librarySkillsRemoveGone?(signal?: AbortSignal): Promise<{ removed: Array<{ entryId: string; name: string }> }>;
  librarySkillFiles?(entryId: string, signal?: AbortSignal): Promise<SkillFileList>;
  librarySkillFileRead?(entryId: string, path: string, signal?: AbortSignal): Promise<SkillFileContent>;
  librarySkillFileWrite?(
    entryId: string,
    input: { path: string; text: string; expectedHash?: string },
    signal?: AbortSignal,
  ): Promise<SkillFileContent>;
  librarySkillFileDelete?(entryId: string, path: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  librarySkillFileChange?(entryId: string, change: SkillFileChange, signal?: AbortSignal): Promise<SkillFileResult>;
  libraryProjects?(signal?: AbortSignal): Promise<ProjectNativeStatus[]>;
  libraryProjectSync?(workspaceId: string, signal?: AbortSignal): Promise<ProjectNativeStatus>;
  libraryProjectExport?(workspaceId: string, signal?: AbortSignal): Promise<ProjectExportBundle>;
  libraryProjectApply?(
    workspaceId: string,
    bundle: ProjectExportBundle,
    signal?: AbortSignal,
  ): Promise<{ applied: number; created: number; status: ProjectNativeStatus }>;
  libraryProjectImportOwn?(
    workspaceId: string,
    input: { items: readonly ProjectImportItemSpec[]; scope: "workspace" | "global" },
    signal?: AbortSignal,
  ): Promise<ProjectImportResult>;
  libraryPluginChange?(change: PluginChange, signal?: AbortSignal): Promise<PluginImpact>;
  libraryPlugins?(signal?: AbortSignal): Promise<LibraryPluginEntry[]>;
  libraryPluginsMarket?(signal?: AbortSignal): Promise<MarketPluginItem[]>;
  libraryPluginsProbe?(
    source: string,
    options?: AbortSignal | { signal?: AbortSignal; operationId?: string },
  ): Promise<LibraryPluginProbeResult>;
  libraryPluginsInstall?(
    input: {
      source: string;
      names?: string[];
      executors?: ExecutorId[];
      replaceExisting?: boolean;
      operationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ installed: LibraryPluginEntry[]; skipped: string[] }>;
  libraryPluginUpdate?(
    name: string,
    options?: AbortSignal | { signal?: AbortSignal; operationId?: string },
  ): Promise<LibraryPluginEntry>;
  libraryPluginToggle?(name: string, disabled: boolean, signal?: AbortSignal): Promise<LibraryPluginEntry>;
  libraryPluginRemove?(name: string, signal?: AbortSignal): Promise<{ removedEntries: number }>;
  libraryPackageExport?(
    entryId: string,
    outDir: string,
    options?: AbortSignal | { bundleDependencies?: boolean; signal?: AbortSignal },
  ): Promise<{ path: string; digest: string; files?: string[] }>;
  libraryPackageExportCatalog?(
    input: { kind: PackageKind; name: string; outDir: string; bundleDependencies?: boolean },
    signal?: AbortSignal,
  ): Promise<{ path: string; digest: string }>;
  libraryPackageImport?(
    dirPath: string,
    signal?: AbortSignal,
  ): Promise<{ entryId: string; kind: "skill" | "profile" | "suite"; name: string }>;
  libraryPackagesProbe?(
    source: string,
    options?: AbortSignal | { kinds?: PackageKind[]; operationId?: string; signal?: AbortSignal },
  ): Promise<PackageSourceProbeResult>;
  libraryPackagesInstall?(
    input: {
      source: string;
      initialTargets?: PackageInitialTargets[];
      kinds?: PackageKind[];
      subpaths?: string[];
      replaceExisting?: boolean;
      skipCache?: boolean;
      operationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<PackageSourceInstallResult>;
  libraryHookTest?(entryId: string, workspaceId?: string, signal?: AbortSignal): Promise<HookTestResult>;
  libraryAgentFilesPreviewBlock?(
    workspaceId: string,
    input: { file: string; executor: ExecutorId },
    signal?: AbortSignal,
  ): Promise<{ version: string; preview: EffectiveLibraryPreview; local: boolean }>;
  libraryAgentFilesWriteBlock?(
    workspaceId: string,
    input: { file: string; executor: ExecutorId; addToGitExclude?: boolean; version?: string },
    signal?: AbortSignal,
  ): Promise<{ path: string; existed: boolean; excluded: boolean; bytes: number }>;
  workspaceLocate?(
    path: string,
    options?: AbortSignal | { signal?: AbortSignal; workspaceId?: string },
  ): Promise<WorkspaceLocateResult>;
  listDirectories?(
    path?: string,
    options?: { showHidden?: boolean; signal?: AbortSignal },
  ): Promise<HostDirectoryListing>;
  fsScan?(
    path: string,
    options?: { maxDepth?: 1 | 2; includeHidden?: boolean; hostKey?: string; signal?: AbortSignal },
  ): Promise<HostFsScanResult>;
  githubRepos?(options?: {
    query?: string;
    limit?: number;
    hostKey?: string;
    signal?: AbortSignal;
  }): Promise<GitHubRepoListResult>;
  gitCloneStatus?(signal?: AbortSignal): Promise<{ operations: GitCloneProgressEvent[] }>;
  cancelGitClone?(
    input: { operationId?: string; commandId?: string; hostKey?: string },
    signal?: AbortSignal,
  ): Promise<{ cancelled: boolean }>;
  workspaceWorktrees?(workspaceId: string, signal?: AbortSignal): Promise<WorktreeEntry[]>;
  worktreeDiscovery?(options?: {
    projectId?: string;
    refresh?: boolean;
    hostKey?: string;
    signal?: AbortSignal;
  }): Promise<WorktreeDiscoverySnapshot>;
  worktreeBootstrap?(workspaceId: string, signal?: AbortSignal): Promise<WorktreeBootstrapDiscovery>;
  gitBranches?(workspaceId: string, signal?: AbortSignal): Promise<GitBranchListResult>;
  gitPrStatus?(workspaceId: string, options?: { refresh?: boolean; signal?: AbortSignal }): Promise<GitPrStatusResult>;
  worktreeDiff?(
    baseWorkspaceId: string,
    targetWorkspaceId: string,
    options?: {
      mode?: "three-dot" | "two-dot";
      stat?: boolean;
      includeFirstPatch?: boolean;
      path?: string;
      signal?: AbortSignal;
    },
  ): Promise<WorktreeDiffResult>;
  worktreeCheckConflicts?(
    sourceWorkspaceId: string,
    targetWorkspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorktreeConflictReport>;
  listAllTerminals?(options?: { running?: boolean; signal?: AbortSignal }): Promise<TerminalInfo[]>;
  listTerminals?(workspaceId: string, signal?: AbortSignal): Promise<TerminalInfo[]>;
  getTerminal?(terminalId: string, signal?: AbortSignal): Promise<TerminalInfo>;
  renameTerminal?(
    terminalId: string,
    patch: { customTitle?: string | null; name?: string | null },
    signal?: AbortSignal,
  ): Promise<TerminalInfo>;
  restartTerminal?(
    terminalId: string,
    options?: { cols?: number; rows?: number; command?: string | null },
    signal?: AbortSignal,
  ): Promise<TerminalInfo>;
  signalTerminal?(
    terminalId: string,
    signalName: "SIGINT" | "SIGTERM" | "SIGKILL",
    signal?: AbortSignal,
  ): Promise<void>;
  terminalBuffer?(
    terminalId: string,
    options?: { tailLines?: number; stripAnsi?: boolean; since?: number; signal?: AbortSignal },
  ): Promise<TerminalBuffer>;
  discoverDevServers?(workspaceId: string, signal?: AbortSignal): Promise<BrowserDiscoveredServer[]>;
  agentContext?(agentId: string, signal?: AbortSignal): Promise<AgentContextView>;
  agentContextDetail?(agentId: string, signal?: AbortSignal): Promise<AgentContextDetail>;
  readAgentContextBundle?(agentId: string, opts?: ContextBundleQueryOptions): Promise<CarriedContextBundle>;
  graphTree?(options?: {
    root?: string;
    depth?: number;
    includeArchived?: boolean;
    signal?: AbortSignal;
  }): Promise<GraphTreeNode>;
  graphDag?(coordinationId: string, signal?: AbortSignal): Promise<GraphDag>;
  graphLineage?(agentId: string, signal?: AbortSignal): Promise<GraphLineage>;
  graphImpact?(targetKind: "agent" | "workspace", targetId: string, signal?: AbortSignal): Promise<GraphImpact>;
  listReports?(options?: {
    reportId?: string;
    agentId?: string;
    assignmentId?: string;
    coordinationId?: string;
    recursive?: boolean;
    signal?: AbortSignal;
  }): Promise<AgentReport[]>;
  listCrossQuestions?(options?: {
    agentId?: string;
    coordinationId?: string;
    status?: "open" | "answered" | "cancelled" | "expired";
    signal?: AbortSignal;
  }): Promise<CrossAgentQuestion[]>;
  searchAgents?(
    query: string,
    options?: {
      workspaceId?: string;
      projectId?: string;
      state?: string;
      attention?: string;
      executor?: string;
      limit?: number;
      includeArchived?: boolean;
      includeMessages?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<AgentSearchHit[]>;
  searchConversation?(
    agentId: string,
    query: string,
    options?: ConversationSearchOptions,
  ): Promise<ConversationSearchResponse>;
  agentById?(agentId: string, signal?: AbortSignal): Promise<Agent>;
  schedulingRecommend?(
    input: {
      executor?: string;
      repoKey?: string;
      workspaceId?: string;
      preferredHostId?: string;
      tags?: readonly string[];
      allowedPeerHostIds?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<SchedulingRecommendation>;
  getReceipt?(commandId: string, signal?: AbortSignal): Promise<Receipt | null>;
  listHostExtensions?(signal?: AbortSignal): Promise<HostExtensionInfo[]>;
  getSystemDoctor(options?: AbortSignal | { fresh?: boolean; signal?: AbortSignal }): Promise<SystemDoctorReport>;
  installManagedRuntime(input: RuntimeInstallInput, signal?: AbortSignal): Promise<RuntimeInstallResult>;
  getCliInstallStatus?(signal?: AbortSignal): Promise<CliInstallStatus>;
  installCliToPath?(input?: CliInstallInput, signal?: AbortSignal): Promise<CliInstallActionResult>;
  uninstallCliFromPath?(signal?: AbortSignal): Promise<CliInstallActionResult>;
  getRemoteAccess?(signal?: AbortSignal, options?: { fresh?: boolean }): Promise<RemoteAccessStatus>;
  getCloudAccount?(signal?: AbortSignal): Promise<CloudBindingStatus>;
  getCloudAccountProviders?(signal?: AbortSignal): Promise<CloudProvidersDiscovery>;
  bindCloudAccount?(input: CloudBindRequest, signal?: AbortSignal): Promise<CloudBindingStatus>;
  unbindCloudAccount?(input?: CloudUnbindRequest, signal?: AbortSignal): Promise<CloudBindingStatus>;
  localCloudAccess?(input: CloudLocalSessionRequest, signal?: AbortSignal): Promise<CloudLocalAccess | null>;
  refreshCloudAccount?(signal?: AbortSignal): Promise<CloudBindingStatus>;
  listCloudAccountHosts?(signal?: AbortSignal): Promise<CloudHostDirectoryEntry[]>;
  setCloudMeshOptIn?(
    meshOptIn: boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; hostId: string; meshOptIn: boolean }>;
  syncCloudMeshPeers?(signal?: AbortSignal): Promise<CloudMeshSyncResult>;
  startCloudDeviceAuth?(signal?: AbortSignal): Promise<CloudDeviceFlowStart>;
  pollCloudDeviceAuth?(
    deviceCode: string,
    signal?: AbortSignal,
  ): Promise<{ poll: CloudDeviceFlowPollResult; status: CloudBindingStatus }>;
  updateRemoteAccess?(patch: RemoteAccessConfigUpdate, signal?: AbortSignal): Promise<RemoteAccessStatus>;
  provisionRelay?(input: RelayProvisionInput, signal?: AbortSignal): Promise<RemoteAccessStatus>;
  enableTailscaleServe?(input?: TailscaleServeEnableInput, signal?: AbortSignal): Promise<RemoteAccessStatus>;
  registerPushToken?(reg: PushTokenRegistration, signal?: AbortSignal): Promise<{ ok: boolean }>;
  unregisterPushToken?(token: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  listNotifications?(
    opts?: { limit?: number; unreadOnly?: boolean; includeDismissed?: boolean },
    signal?: AbortSignal,
  ): Promise<NotificationListResponse>;
  markNotificationRead?(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; notification: NotificationRecord | null }>;
  markAllNotificationsRead?(
    input?: NotificationReadAllInput,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; updated: number }>;
  dismissNotification?(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; notification: NotificationRecord | null }>;
  clearNotifications?(
    input?: NotificationClearInput,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; cleared: number; ids: string[] }>;
  getReadAnchor?(agentId: string, signal?: AbortSignal): Promise<ReadAnchor | null>;
  saveReadAnchor?(agentId: string, lastReadTurnId: string | null, signal?: AbortSignal): Promise<ReadAnchor>;
  getRecentTabs?(signal?: AbortSignal): Promise<RecentTabEntry[]>;
  saveRecentTabs?(tabs: RecentTabEntry[], signal?: AbortSignal): Promise<RecentTabEntry[]>;
  getStepUpStatus?(signal?: AbortSignal): Promise<StepUpStatus>;
  startStepUp?(signal?: AbortSignal): Promise<StepUpStartResult>;
  verifyStepUp?(input: StepUpVerifyInput, signal?: AbortSignal): Promise<StepUpStatus>;
  listPendingStepUpChallenges?(signal?: AbortSignal): Promise<StepUpPendingChallenge[]>;
  logoutBrowser?(signal?: AbortSignal): Promise<{ ok: boolean; revoked: boolean }>;
  listBrowserSessions?(signal?: AbortSignal): Promise<BrowserSessionSummary[]>;
  revokeBrowserSession?(id: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  listAgentCheckpoints?(
    agentId: string,
    signal?: AbortSignal,
    range?: { fromTurn: number; toTurn: number },
  ): Promise<TurnCheckpoint[]>;
  revertTurnCheckpoint?(
    checkpointId: string,
    input?: CheckpointRevertInput,
    signal?: AbortSignal,
  ): Promise<CheckpointRevertResult>;
  // Wave 5 — Local Offline Voice, .mcpb Bundles, Usage & Data Portability
  getVoiceStatus?(signal?: AbortSignal): Promise<LocalVoiceStatus>;
  previewVoiceDictation?(
    input: Omit<DictationChunk, "pcm"> & { pcm: Uint8Array },
    signal: AbortSignal,
  ): Promise<string>;
  prepareVoiceDictation?(signal?: AbortSignal): Promise<boolean>;
  updateVoiceConfig?(patch: VoiceConfigUpdate, signal?: AbortSignal): Promise<VoiceConfig>;
  installVoiceRuntime?(
    mirror?: VoiceDownloadMirror,
    signal?: AbortSignal,
    options?: { background?: boolean },
  ): Promise<SherpaRuntimeStatus>;
  downloadVoiceModel?(
    id: LocalSttModelId,
    mirror?: VoiceDownloadMirror,
    signal?: AbortSignal,
    options?: { background?: boolean },
  ): Promise<LocalSttModelStatus>;
  deleteVoiceModel?(id: LocalSttModelId, signal?: AbortSignal): Promise<{ ok: boolean }>;
  downloadTtsModel?(
    id: LocalTtsModelId,
    mirror?: VoiceDownloadMirror,
    signal?: AbortSignal,
    options?: { background?: boolean },
  ): Promise<LocalTtsModelStatus>;
  deleteTtsModel?(id: LocalTtsModelId, signal?: AbortSignal): Promise<{ ok: boolean }>;
  transcribeVoiceAudio?(input: VoiceTranscribeInput, signal?: AbortSignal): Promise<VoiceTranscribeResult>;
  synthesizeVoiceSpeech?(
    input: VoiceSynthesizeRequest,
    signal?: AbortSignal,
    playback?: { preferCompact: boolean },
  ): Promise<{ blob: Blob; mime: string; provider: string; voice: string }>;
  streamQwenSpeech?(input: VoiceSynthesizeRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  getUsageSummary?(query?: UsageRange | UsageSummaryQuery, signal?: AbortSignal): Promise<UsageSummaryReport>;
  getUsageQuotas?(signal?: AbortSignal): Promise<UsageExecutorQuota[]>;
  updateUsageBudget?(config: UsageBudgetConfig, signal?: AbortSignal): Promise<UsageBudgetConfig>;
  previewChats?(input: ChatImportRequest, signal?: AbortSignal): Promise<ChatImportReview>;
  previewBackup?(input: BackupRestoreRequest, signal?: AbortSignal): Promise<BackupReview>;
  restoreReviewed?(input: BackupRestoreRequest, version: string, signal?: AbortSignal): Promise<BackupRestoreResult>;
  importChats?(input: ChatImportRequest, signal?: AbortSignal): Promise<ChatImportResult>;
  exportBackup?(input: BackupExportRequest, signal?: AbortSignal): Promise<BackupExportResult>;
  restoreBackup?(input: BackupRestoreRequest, signal?: AbortSignal): Promise<BackupRestoreResult>;
  getBackupSchedule?(signal?: AbortSignal): Promise<BackupScheduleConfig>;
  updateBackupSchedule?(patch: BackupScheduleUpdate, signal?: AbortSignal): Promise<BackupScheduleConfig>;
  runBackupSchedule?(signal?: AbortSignal): Promise<BackupScheduleRunResult>;
  snapshot(
    signal?: AbortSignal,
    options?: {
      reports?: "latest" | "all";
      compact?: boolean;
      deferHeavy?: boolean;
      archivedLimit?: number;
      initialEtag?: string;
      initialValue?: Snapshot;
      /** Join the store's single ongoing cold read only when a body is needed. */
      readInitialSnapshot?: (budgetMs: number) => Promise<{ etag: string; value: Snapshot } | null>;
      treeCacheKey?: string;
      isCurrentCacheScope?: () => boolean;
      skipEarlySnapshot?: boolean;
      onEtag?: (etag: string, path: string) => void;
      onDecodeIssues?: (issues: readonly ProtocolDecodeIssue[]) => void;
    },
  ): Promise<Snapshot>;
  /** Fetch secondary heavy/churny snapshot slices deferred by `?deferHeavy=1` (`GET /api/snapshot/deferred`). */
  snapshotDeferred?(
    signal?: AbortSignal,
    options?: {
      reports?: "latest" | "all";
      onSeq?: (seq: number) => void;
      expectedHost?: Snapshot["host"];
    },
  ): Promise<SnapshotDeferredSlices>;
  /** Fetch the full model catalog for all executors on demand (hydrates `modelsOmitted` compact snapshots). */
  executorModels?(executor?: string, signal?: AbortSignal): Promise<ExecutorModelsCatalog>;
  /** Sends one command. A supplied commandId belongs to this same command and input only. */
  command<T extends CommandType>(type: T, input: CommandInput<T>, commandId?: string): Promise<Receipt>;
  conversation(agentId: string, options?: AbortSignal | ConversationQueryOptions): Promise<Conversation>;
  /** Fetch a single full conversation item on demand (hydrates `detailOmitted` tool_call diffs/output/input). */
  conversationItem?(agentId: string, itemId: string, signal?: AbortSignal): Promise<Item>;
  readToolOutput?(
    agentId: string,
    itemId: string,
    options?: { offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<ToolOutputChunk>;
  checkAttachmentByHash?(workspaceId: string, sha256: string, signal?: AbortSignal): Promise<AttachmentRef | null>;
  uploadAttachment?(
    workspaceId: string,
    payload: AttachmentUploadPayload,
    signal?: AbortSignal,
  ): Promise<AttachmentRef>;
  readAttachment?(attachmentId: string, options?: { variant?: "thumb" | "full"; signal?: AbortSignal }): Promise<Blob>;
  probeAttachment?(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<{ size: number; mime: string | null; etag: string | null; acceptRanges: boolean } | null>;
  readAttachmentRange?(
    attachmentId: string,
    range: { start: number; end: number },
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; etag: string | null }>;
  createAttachmentStreamTicket?(
    attachmentId: string,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; download?: boolean },
  ): Promise<ResolvedMediaStream | null>;
  publishAgentGenui?(agentId: string, input: GenuiPublishInput, signal?: AbortSignal): Promise<GenuiSurfaceMeta>;
  listAgentGenui?(agentId: string, options?: { limit?: number; signal?: AbortSignal }): Promise<GenuiSurfaceMeta[]>;
  publishCompanionGenui?(
    companionId: string,
    input: GenuiPublishInput,
    signal?: AbortSignal,
  ): Promise<GenuiSurfaceMeta>;
  listCompanionGenui?(
    companionId: string,
    options?: { limit?: number; signal?: AbortSignal },
  ): Promise<GenuiSurfaceMeta[]>;
  getGenui?(genuiId: string, options?: GenuiReadOptions): Promise<GenuiSurfaceDocument>;
  getGenuiAsset?(genuiId: string, assetKey: string, options?: GenuiReadOptions): Promise<Blob>;
  createGenuiAssetDownloadTicket?(
    genuiId: string,
    assetKey: string,
    filename: string,
    options?: GenuiReadOptions,
  ): Promise<ResolvedMediaStream | null>;
  openGenuiAssetDownload?(genuiId: string, assetKey: string, options?: GenuiReadOptions): Promise<OriginalDownload>;
  openGenuiAssetPlayback?(
    genuiId: string,
    assetKey: string,
    options: {
      agentId?: string | null;
      companionId?: string | null;
      resourceId?: string | null;
      largeOnly: boolean;
      allowLarge: boolean;
      signal: AbortSignal;
    },
  ): Promise<FilePlayback | null>;
  updateEventFocus?(
    streamId: string,
    agentIds: readonly string[] | null,
    profile?: StreamProfile,
    signal?: AbortSignal,
    workspaceId?: string | null,
    deltaWindowMs?: number | null,
  ): Promise<void>;
  listFiles(workspaceId: string, path: string, signal?: AbortSignal): Promise<FileEntry[]>;
  workspaceTree?(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceTree>;
  studio(workspaceId: string, input: StudioRequest, signal?: AbortSignal): Promise<StudioResult>;
  studioAssets(workspaceId: string, signal?: AbortSignal): Promise<StudioAsset[]>;
  studioImportAsset(workspaceId: string, file: Blob, name: string, signal?: AbortSignal): Promise<StudioAsset>;
  studioDeleteAsset(workspaceId: string, assetId: string, signal?: AbortSignal): Promise<void>;
  studioWallpaper(workspaceId: string, projectId: string, file: Blob, signal?: AbortSignal): Promise<{ path: string }>;
  studioCamera(
    workspaceId: string,
    id: string,
    takeId: string,
    blob: Blob,
    offsetMs: number,
    signal?: AbortSignal,
  ): Promise<StudioResult>;
  readFile(workspaceId: string, path: string, signal?: AbortSignal): Promise<FileContent>;
  writeFile(
    workspaceId: string,
    path: string,
    text: string,
    options?: { expectedVersion?: string; signal?: AbortSignal },
  ): Promise<FileContent>;
  createFile(
    workspaceId: string,
    path: string,
    kind: "file" | "dir",
    options?: { text?: string; signal?: AbortSignal },
  ): Promise<FileCreateResult>;
  renameFile(workspaceId: string, from: string, to: string, signal?: AbortSignal): Promise<FileRenameResult>;
  deleteFile(workspaceId: string, path: string, signal?: AbortSignal): Promise<{ path: string; kind: "file" | "dir" }>;
  readFilePreview(
    workspaceId: string,
    path: string,
    signal?: AbortSignal,
    previous?: Blob,
    opts?: { allowLarge?: boolean; download?: boolean },
  ): Promise<Blob>;
  /** Authenticated, bounded reads for original files when a direct download ticket is unavailable. */
  openFileDownload?(workspaceId: string, path: string, signal?: AbortSignal): Promise<OriginalDownload>;
  openFilePlayback?(
    workspaceId: string,
    path: string,
    options: { largeOnly: boolean; allowLarge: boolean; signal: AbortSignal },
  ): Promise<FilePlayback | null>;
  probeFilePreview?(
    workspaceId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ size: number; mime: string; etag: string | null; acceptRanges: boolean } | null>;
  createFileStreamTicket?(
    workspaceId: string,
    path: string,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; download?: boolean },
  ): Promise<ResolvedMediaStream | null>;
  readFilePreviewRange?(
    workspaceId: string,
    path: string,
    range: { start: number; end: number },
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; etag: string | null }>;
  readFileThumbnail?(
    workspaceId: string,
    path: string,
    opts?: { maxEdge?: number; signal?: AbortSignal; previous?: Blob; allowLarge?: boolean },
  ): Promise<Blob>;
  /** Fetches a GitHub user/organization avatar via the Host's cached proxy, supporting ETag 304 revalidation. */
  fetchGitHubAvatar?(
    owner: string,
    options?: {
      refresh?: boolean;
      ifNoneMatch?: string | null;
      resourceId?: string;
      signal?: AbortSignal;
    },
  ): Promise<GitHubAvatarFetchResult>;
  /** Fetches a site/service icon via the Host's SSRF-safe cached proxy, returning `null` if unavailable. */
  fetchSiteIcon?(params: {
    url?: string | null;
    domain?: string | null;
    refresh?: boolean;
    resourceId?: string;
    signal?: AbortSignal;
  }): Promise<Blob | null>;
  workspaceChanges(workspaceId: string, signal?: AbortSignal, options?: { fresh?: boolean }): Promise<WorkspaceChanges>;
  stageChanges?(workspaceId: string, paths?: readonly string[], signal?: AbortSignal): Promise<WorkspaceChanges>;
  unstageChanges?(workspaceId: string, paths?: readonly string[], signal?: AbortSignal): Promise<WorkspaceChanges>;
  discardChanges?(
    workspaceId: string,
    input: { paths?: readonly string[]; all?: boolean },
    signal?: AbortSignal,
  ): Promise<WorkspaceChanges>;
  commitChanges?(
    workspaceId: string,
    message: string,
    signal?: AbortSignal,
    options?: { stageAll?: boolean },
  ): Promise<ChangesCommitResult>;
  workspaceCommits?(
    workspaceId: string,
    options?: { limit?: number; skip?: number },
    signal?: AbortSignal,
  ): Promise<WorkspaceCommits>;
  workspaceCommitDetail?(workspaceId: string, hash: string, signal?: AbortSignal): Promise<WorkspaceCommitDetail>;
  workspaceCommitDiff?(workspaceId: string, hash: string, path: string, signal?: AbortSignal): Promise<WorkspaceDiff>;
  workspaceDiff(workspaceId: string, path: string, area: ChangeArea, signal?: AbortSignal): Promise<WorkspaceDiff>;
  scheduleForecast?(workspaceId: string, input: ScheduleForecastInput, signal?: AbortSignal): Promise<ScheduleForecast>;
  modelEffortOptions?(
    workspaceId: string,
    executor: string,
    model: string,
    signal?: AbortSignal,
    refresh?: boolean,
  ): Promise<ModelEffortOptions>;
  slashCommands?(
    workspaceId: string,
    options: { executor: string; agentId?: string | null; refresh?: boolean },
    signal?: AbortSignal,
  ): Promise<SlashCommandCatalog>;
  refreshExecutors(): Promise<void>;
  checkExecutorChanges?(): Promise<void>;
  refreshExecutor?(
    executor: ExecutorId,
    signal?: AbortSignal,
    onSeq?: (seq: number) => void,
    mode?: "auto" | "manual",
  ): Promise<ExecutorInfo | null>;
  notifyPowerResume?(signal?: AbortSignal): Promise<{ ok: boolean; woken: number; scheduled: number }>;
  clearConditionalCaches?(): void;
  listNativeSessions?(
    workspaceId: string,
    executorOrOpts?: ExecutorId | NativeSessionsQueryOptions,
    signal?: AbortSignal,
  ): Promise<NativeSessionSummary[]>;
  pair(code: string): Promise<void>;
  /** Requires the bearer token (CLI/Desktop on the Host machine). */
  createPairCode(): Promise<PairCode>;
  createTerminal(workspaceId: string, options: TerminalCreateOptions, signal?: AbortSignal): Promise<TerminalInfo>;
  closeTerminal(terminalId: string): Promise<void>;
  terminalInput(terminalId: string, data: string): Promise<void>;
  terminalResize(
    terminalId: string,
    size: { cols: number; rows: number; claim?: boolean; clientId?: string },
  ): Promise<void>;
  reportTerminalActivity?(
    terminalId: string,
    input: { state: "idle" | "running" | "needs-input"; source?: string | null; summary?: string | null },
  ): Promise<void>;
  markTerminalActivityRead?(terminalId: string): Promise<void>;
  /** Lightweight foreground liveness probe (`GET /api/health`); returns false when unreachable or stalled. */
  probeLiveness?(signal?: AbortSignal): Promise<boolean>;
  createTerminalStreamTicket?(terminalId: string, signal?: AbortSignal): Promise<TerminalStreamTicket>;
  connectTerminal?(
    terminalId: string,
    callbacks: TerminalConnectionCallbacks,
    options?: TerminalConnectionOptions,
  ): TerminalConnection;
  streamTerminal(
    terminalId: string,
    signal: AbortSignal,
    options?: { since?: number; onOpen?: () => void },
  ): AsyncGenerator<TerminalStreamMessage>;
  /** Streams events after `since`; calls onOpen when the Host has accepted the cursor. */
  observe(
    since: number,
    signal: AbortSignal,
    onOpen?: (meta?: ObserveMeta) => void,
    options?: ObserveOptions,
  ): AsyncGenerator<
    | HostEvent
    | StreamDelta
    | StreamDeltaBatch
    | CompanionStreamPhase
    | CompanionTraceStreamEvent
    | SoftwareStreamEvent
    | BrowserCursorEvent
    | SlashCommandsStreamEvent
    | WorkspaceChangesStreamEvent
    | WorktreeDiscoveryStreamEvent
    | HistoryIndexStreamEvent
    | McpOAuthStreamEvent
    | GitCloneProgressEvent
  >;
}

export function newCommandId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto.randomUUID === "function") return `c-${crypto.randomUUID()}`;
  // Web/H5 can be served over LAN HTTP, where getRandomValues is available without randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `c-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    detail: z.record(z.string(), z.unknown()).optional(),
    nextAction: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  }),
  current: FileContent.optional(),
  usedBy: z.array(CredentialUsageRef).optional(),
});
const FileDeleteResult = z.object({ path: z.string(), kind: z.enum(["file", "dir"]) });
const UpdateAllResponse = z.object({
  started: z.array(z.string()),
  queued: z.array(z.string()),
  skipped: z.array(z.string()),
});
const CallbackRelayResponse = z.object({ status: z.number().int(), ok: z.boolean() });
const OkResponse = z.object({ ok: z.boolean() });
const ReadAnchorResponse = z.union([
  ReadAnchor.nullable(),
  z.object({ anchor: ReadAnchor.nullable() }).transform((res) => res.anchor),
]);
const RecentTabsResponse = z.union([
  z.array(RecentTabEntry),
  z.object({ tabs: z.array(RecentTabEntry) }).transform((res) => res.tabs),
]);
const VoiceConfigResponse = z.union([z.object({ config: VoiceConfig }).transform((res) => res.config), VoiceConfig]);
const UsageBudgetResponse = z.union([
  z.object({ budget: UsageBudgetConfig }).transform((res) => res.budget),
  UsageBudgetConfig,
]);
const BackupScheduleConfigResponse = z.union([
  z.object({ schedule: BackupScheduleConfig }).transform((res) => res.schedule),
  z.object({ config: BackupScheduleConfig }).transform((res) => res.config),
  BackupScheduleConfig,
]);
const BackupScheduleRunResultResponse = z.union([
  z.object({ result: BackupScheduleRunResult }).transform((res) => res.result),
  BackupScheduleRunResult,
]);
const AccountActionResponse = z.object({
  ok: z.boolean(),
  executor: ExecutorInfo.optional(),
  readback: AccountReadback.optional(),
});
const TerminalExit = z.number().int().nullable();
type AccessInit = RequestInit & {
  operator?: boolean;
  allowNotModified?: boolean;
  timeoutMs?: number;
  retry?: boolean;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const AGENT_FORK_COMMAND_TIMEOUT_MS = 60_000;
const GIT_COMMAND_TIMEOUT_MS = 180_000;
const WORKSPACE_CLONE_COMMAND_TIMEOUT_MS = 15 * 60_000;
const LIBRARY_CLONE_TIMEOUT_MS = 5 * 60_000;
const LONG_OP_HEADERS = { "x-ramulus-long-op": "1" } as const;

function commandRequestBudget(type: CommandType, input: unknown): { timeoutMs: number; longOp: boolean } {
  if (type === "settings.apply") return { timeoutMs: 50000, longOp: true };
  if (type === "workspace.create") {
    const mode = (input as { mode?: { kind?: string } } | null | undefined)?.mode;
    if (mode?.kind === "clone") {
      return { timeoutMs: WORKSPACE_CLONE_COMMAND_TIMEOUT_MS, longOp: true };
    }
    return { timeoutMs: GIT_COMMAND_TIMEOUT_MS, longOp: true };
  }
  if (
    type === "worktree.create" ||
    type === "worktree.transfer" ||
    type === "agent.delegate" ||
    type === "assignment.apply" ||
    type === "git.fetch" ||
    type === "git.push" ||
    type === "git.pr.create"
  ) {
    return { timeoutMs: GIT_COMMAND_TIMEOUT_MS, longOp: true };
  }
  if (type === "agent.fork") {
    const targetWorkspaceId = (input as { targetWorkspaceId?: string | null } | null | undefined)?.targetWorkspaceId;
    return {
      timeoutMs: targetWorkspaceId ? GIT_COMMAND_TIMEOUT_MS : AGENT_FORK_COMMAND_TIMEOUT_MS,
      longOp: true,
    };
  }
  return { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS, longOp: false };
}
// Local loopback binary transfers fail fast (30s) instead of silently hanging 3 minutes if a local Host stalls;
// remote/Relay transfers retain a generous 180s budget while caller AbortSignal and Relay watchdogs still cancel stalls.
const LOCAL_BINARY_TRANSFER_TIMEOUT_MS = 30_000;
const BINARY_TRANSFER_TIMEOUT_MS = 180_000;
const LOCAL_HASH_PROBE_TIMEOUT_MS = 3_000;
const REMOTE_HASH_PROBE_TIMEOUT_MS = 8_000;
const SSE_ACTIVITY_TIMEOUT_MS = 35_000;
// Matches Host's 110s Relay SSE heartbeat (outer WS handles 55s zero-wake liveness).
const RELAY_SSE_ACTIVITY_TIMEOUT_MS = 150_000;
const MAX_ETAG_CACHE_ENTRIES = 128;
const MAX_ETAG_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_RETRY_DELAYS_MS = [200, 600] as const;

function bytesToBase64(bytes: Uint8Array): string {
  const nativeToBase64 = (Uint8Array.prototype as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof nativeToBase64 === "function") {
    return nativeToBase64.call(bytes);
  }
  const chunkSize = 0x6000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) chunk += String.fromCharCode(slice[j] ?? 0);
    out += btoa(chunk);
  }
  return out;
}

function isVirtualHostOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === "ramulus-host.invalid" || host === "ramulus-relay.invalid" || host.endsWith(".invalid");
  } catch {
    return true;
  }
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename="..."
    }
  }
  const quoted = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quoted?.[1]) return quoted[1];
  const bare = /filename\s*=\s*([^;\s]+)/i.exec(header);
  return bare?.[1] ?? null;
}

function isLoopbackOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

function isRemoteHostOrigin(options: HostClientOptions, base: string): boolean {
  if (options.device) return true;
  if (options.getRouteKind) return true;
  if (!base) {
    const host = typeof globalThis.location?.hostname === "string" ? globalThis.location.hostname : "";
    return Boolean(host && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host));
  }
  if (isLoopbackOrigin(base)) return false;
  try {
    const url = new URL(base);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

function isRelayTransportMessage(message: string): boolean {
  return (
    message === "Relay path unavailable" ||
    message === "Relay channel closed" ||
    message === "Relay channel disconnected" ||
    message === "Relay channel cancelled" ||
    message === "Relay HTTP channel timed out" ||
    message.startsWith("Relay HTTP channel closed") ||
    message === "Relay output buffer full" ||
    message === "Relay input buffer full" ||
    message === "Relay virtual channel buffer overflow" ||
    message === "Relay device disconnected"
  );
}

function isTransientGetError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  let retryable = false;
  while (cur && typeof cur === "object" && !seen.has(cur) && seen.size < 8) {
    seen.add(cur);
    if (cur instanceof Error && cur.name === "RelayIdentityError") return false;
    if ("code" in cur && typeof cur.code === "string" && /CERT|TLS|SSL/.test(cur.code)) return false;
    if (cur instanceof TypeError) retryable = true;
    else if (cur instanceof Error && isRelayTransportMessage(cur.message)) retryable = true;
    else if (cur instanceof HostRequestError && cur.status >= 502 && cur.status <= 504) retryable = true;
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return retryable;
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isValidStreamDelta(value: unknown): value is StreamDelta {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    r.type === "item.delta" &&
    typeof r.agentId === "string" &&
    r.agentId.length > 0 &&
    typeof r.itemId === "string" &&
    r.itemId.length > 0 &&
    (r.field === "text" || r.field === "output") &&
    typeof r.offset === "number" &&
    Number.isInteger(r.offset) &&
    typeof r.delta === "string"
  );
}

function isValidStreamDeltaBatch(value: unknown): value is StreamDeltaBatch {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (r.type !== "item.deltas" || !Array.isArray(r.deltas)) return false;
  for (let i = 0; i < r.deltas.length; i++) {
    if (!isValidStreamDelta(r.deltas[i])) return false;
  }
  return true;
}

export function createHostClient(options: HostClientOptions): HostClient {
  let settingsWindowKey: string | undefined;
  let nextExecutorCheck = 0;
  const stripSlashes = (value: string) => {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
    return end === value.length ? value : value.slice(0, end);
  };
  let base = stripSlashes(options.baseUrl);
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  let observedHostId: string | null = options.device?.hostId ?? null;
  let observedDataEpoch: string | null = options.device?.dataEpoch ?? null;
  let observedInstanceId: string | null = null;
  let ewmaRttMs: number | null = null;
  let cachedToken: string | null = null;
  let tokenFlight: Promise<string | null> | null = null;
  const etagCache = new Map<string, { etag: string; value: unknown; bytes: number; immutable?: boolean }>();
  let conditionalGeneration = 0;
  let etagBytes = 0;
  let previewEtags = new WeakMap<Blob, { url: string; etag: string }>();
  const responseStarts = new WeakMap<Response, { start: number; headersMs: number }>();
  let responseTiming: { headersMs: number; totalMs: number; completed: boolean } | null = null;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const useRetryJitter = options.retryDelaysMs === undefined;

  const observedRttMs = (): number | null => (ewmaRttMs === null ? null : Math.round(ewmaRttMs));

  function recordRttSample(sampleMs: number): void {
    if (!Number.isFinite(sampleMs) || sampleMs < 0) return;
    const clamped = Math.min(30_000, sampleMs);
    ewmaRttMs = ewmaRttMs === null ? clamped : ewmaRttMs * 0.7 + clamped * 0.3;
  }

  function etagScopePrefix(): string {
    return `${observedHostId ?? ""}|${observedDataEpoch ?? ""}|`;
  }

  function etagKey(path: string): string {
    return `${etagScopePrefix()}${path}`;
  }

  function clearConditionalCaches(): void {
    conditionalGeneration++;
    etagCache.clear();
    etagBytes = 0;
    previewEtags = new WeakMap();
  }

  function evictEtagPathPrefix(pathPrefix: string): void {
    const scopedPrefix = `${etagScopePrefix()}${pathPrefix}`;
    for (const key of etagCache.keys()) {
      if (key.startsWith(scopedPrefix)) dropEtag(key);
    }
  }

  function dropEtag(key: string): void {
    etagBytes -= etagCache.get(key)?.bytes ?? 0;
    etagCache.delete(key);
  }

  function setEtagCache(key: string, etag: string, value: unknown, bytes: number): void {
    dropEtag(key);
    if (bytes > MAX_ETAG_CACHE_BYTES) return;
    etagCache.set(key, { etag, value, bytes });
    etagBytes += bytes;
    for (const oldest of etagCache.keys()) {
      if (etagBytes <= MAX_ETAG_CACHE_BYTES && etagCache.size <= MAX_ETAG_CACHE_ENTRIES) break;
      dropEtag(oldest);
    }
  }

  function touchEtag(key: string): void {
    const entry = etagCache.get(key);
    if (!entry) return;
    etagCache.delete(key);
    etagCache.set(key, entry);
  }

  // 4-lane priority concurrency limiter for non-streaming HTTP reads (P0 mutations/proof/snapshot never wait;
  // P1 interactive > P2 deferred slices > P3 prefetch; adapts cleanly from 8 down to 2 under weak/poor links).
  let activeReadSlots = 0;
  const readWaiters: Array<{ priority: 1 | 2 | 3; interactive: boolean; grant: () => void; cancel: () => void }> = [];
  function readLimits() {
    const route = options.getRouteKind?.();
    const quality = options.getLinkQuality?.();
    const mode = options.getLowBandwidthMode?.() ?? "auto";
    const normal = computeAdaptiveReadLimit(route, quality, mode);
    // A full legacy sender window delays all replies. Avoid compounding
    // that wait in the SDK when the receiver is already limiting the pipe.
    const allowControl =
      route === "relay" &&
      normal < 6 &&
      mode !== "on" &&
      quality?.lossRate === 0 &&
      (quality.reason === "high_rtt" || quality.reason === "high_jitter") &&
      options.pacingLegacyDownloads?.();
    // On a constrained link leave one slot for the next user action.
    // Keep the total cap even if background reads never return headers.
    const reserve = mode === "on" || quality?.grade === "poor" || quality?.grade === "degraded";
    return { normal: reserve ? normal - 1 : normal, interactive: allowControl ? 6 : normal };
  }

  function classifyRequestPriority(method: string, path: string, headers: Headers): 0 | 1 | 2 | 3 {
    if (
      method !== "GET" ||
      path.startsWith(HostAccessRoutes.proof) ||
      (path.startsWith(Routes.snapshot) && !path.startsWith(Routes.snapshotDeferred))
    ) {
      return 0;
    }
    if (headers.get("x-ramulus-prefetch") === "1") return 3;
    if (
      path.startsWith(Routes.snapshotDeferred) ||
      path.startsWith("/api/notifications") ||
      path.startsWith("/api/library") ||
      path.startsWith("/api/plans") ||
      path.startsWith("/api/history") ||
      path.startsWith("/api/executors") ||
      path.startsWith("/api/worktrees/discovery")
    ) {
      return 2;
    }
    return 1;
  }

  function releaseReadSlot(): void {
    activeReadSlots = Math.max(0, activeReadSlots - 1);
    if (!readWaiters.length) return;
    const limits = readLimits();
    while (activeReadSlots < limits.interactive && readWaiters.length > 0) {
      let bestIdx = -1;
      for (let i = 0; i < readWaiters.length; i++) {
        const waiter = readWaiters[i];
        if (!waiter || (!waiter.interactive && activeReadSlots >= limits.normal)) continue;
        const best = readWaiters[bestIdx];
        if (!best || waiter.priority < best.priority || (waiter.interactive && !best.interactive)) bestIdx = i;
        if (waiter.interactive) break;
      }
      if (bestIdx < 0) break;
      const next = readWaiters.splice(bestIdx, 1)[0];
      if (next) {
        activeReadSlots++;
        next.grant();
      }
    }
  }

  function acquireReadSlotSync(priority: 0 | 1 | 2 | 3, interactive: boolean): (() => void) | null | "wait" {
    if (priority === 0) return null;
    const limits = readLimits();
    if (activeReadSlots < (interactive ? limits.interactive : limits.normal)) {
      activeReadSlots++;
      return releaseReadSlot;
    }
    return "wait";
  }

  function waitForReadSlot(
    priority: 1 | 2 | 3,
    interactive: boolean,
    signal?: AbortSignal | null,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        priority,
        interactive,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(releaseReadSlot);
        },
        cancel: () => {
          signal?.removeEventListener("abort", onAbort);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        },
      };
      const onAbort = () => {
        const idx = readWaiters.indexOf(waiter);
        if (idx >= 0) readWaiters.splice(idx, 1);
        waiter.cancel();
      };
      readWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function resolveToken(): Promise<string | null> {
    if (!options.getToken) return options.token ?? null;
    if (cachedToken) return cachedToken;
    if (!tokenFlight) {
      const flight = options
        .getToken()
        .then((tok) => {
          if (tok) cachedToken = tok;
          return tok || null;
        })
        .finally(() => {
          if (tokenFlight === flight) tokenFlight = null;
        });
      tokenFlight = flight;
    }
    return tokenFlight;
  }

  async function request(path: string, init: AccessInit = {}, retried = false): Promise<Response> {
    const perfStartedAt = clientPerfStart();
    const finishResponse = (response: Response): Response => {
      const route = options.getRouteKind?.();
      clientPerfEnd("hostClient.request", perfStartedAt, {
        count: 1,
        ...(route ? { profile: route } : {}),
      });
      return response;
    };
    const {
      operator,
      allowNotModified,
      timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      retry,
      ...requestInit
    } = init;
    const headers = new Headers(init.headers);
    const hasExplicitAuth = headers.has("authorization");
    let usedToken: string | null = null;
    if (options.agentToken) {
      headers.set("authorization", `Ramulus-Agent ${options.agentToken}`);
    } else {
      usedToken = options.getToken ? await resolveToken() : (options.token ?? null);
      if (usedToken && !hasExplicitAuth) {
        headers.set("authorization", `${operator ? "Ramulus-Host" : "Bearer"} ${usedToken}`);
      }
      if (options.device) {
        headers.set("authorization", `Ramulus-Device ${options.device.token}`);
        headers.set("x-ramulus-host", options.device.hostId);
        headers.set("x-ramulus-epoch", options.device.dataEpoch);
      }
    }
    if (
      init.body !== undefined &&
      !headers.has("content-type") &&
      !(typeof FormData !== "undefined" && init.body instanceof FormData)
    ) {
      headers.set("content-type", "application/json");
    }
    // Token clients (Desktop, CLI, Agent) never send cookies; browsers served by the Host use its session cookie.
    const credentials: RequestInit["credentials"] =
      options.agentToken || options.token || options.getToken || options.device ? "omit" : "same-origin";

    const method = (requestInit.method ?? "GET").toUpperCase();
    const isSse = headers.get("accept")?.toLowerCase().includes("text/event-stream") === true;
    const isDuplex = headers.get("accept")?.toLowerCase() === "application/x-ramulus-terminal-v1";
    const isStreamingRead =
      isSse || isDuplex || headers.get("accept") === QWEN_PCM_TYPE || path.includes("/stream-http");
    const isRead = method === "GET" || method === "HEAD";
    const canRetry = isRead && retry !== false && !isStreamingRead;
    const priority = isStreamingRead ? 0 : classifyRequestPriority(method, path, headers);
    const linkQuality = options.getLinkQuality?.();
    const lowBwMode = options.getLowBandwidthMode?.() ?? "auto";
    // Weak-network load shedding: drop speculative P3 prefetches immediately on poor links or manual data-saver.
    if (priority === 3 && (lowBwMode === "on" || linkQuality?.grade === "poor")) {
      throw new DOMException("Prefetch deferred in low-bandwidth mode", "AbortError");
    }
    const effectiveTimeoutMs =
      init.timeoutMs === undefined && timeoutMs > 0 ? computeAdaptiveTimeoutMs(timeoutMs, linkQuality) : timeoutMs;

    const instanceAtStart = observedInstanceId;
    let res!: Response;
    for (let attempt = 0; ; attempt++) {
      requestInit.signal?.throwIfAborted();
      const interactive =
        priority === 1 &&
        timeoutMs !== BINARY_TRANSFER_TIMEOUT_MS &&
        !path.startsWith("/api/attachments/") &&
        !path.includes("/file-preview");
      const syncSlot = acquireReadSlotSync(priority, interactive);
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let fetchSignal: AbortSignal | null = requestInit.signal ?? null;
      if (effectiveTimeoutMs > 0 && !isStreamingRead) {
        // Fetch resolves at response headers. Keep the deadline on its signal while
        // JSON, text and Blob readers consume the body, including through Relay.
        const deadline = AbortSignal.timeout(effectiveTimeoutMs);
        fetchSignal = requestInit.signal ? AbortSignal.any([requestInit.signal, deadline]) : deadline;
      } else if (effectiveTimeoutMs > 0) {
        const timeoutController = new AbortController();
        timeoutTimer = setTimeout(
          () => timeoutController.abort(new DOMException("Host request timed out", "TimeoutError")),
          effectiveTimeoutMs,
        );
        fetchSignal = requestInit.signal
          ? AbortSignal.any([requestInit.signal, timeoutController.signal])
          : timeoutController.signal;
      }

      // A queued read spends the same deadline as the subsequent fetch.
      // Start measuring transport RTT only once admitted.
      let releaseSlot =
        syncSlot === "wait" ? await waitForReadSlot(priority as 1 | 2 | 3, interactive, fetchSignal) : syncSlot;
      const t0 = performance.now();
      try {
        fetchSignal?.throwIfAborted();
        if (
          syncSlot === "wait" &&
          priority === 3 &&
          (options.getLowBandwidthMode?.() === "on" || options.getLinkQuality?.()?.grade === "poor")
        )
          throw new DOMException("Prefetch deferred in low-bandwidth mode", "AbortError");
        res = await doFetch(base + path, {
          redirect: "error",
          ...requestInit,
          signal: fetchSignal,
          headers,
          credentials,
        });
      } catch (err) {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (err instanceof HostRequestError && err.status === 401) {
          clearConditionalCaches();
        }
        const baseDelay = retryDelays[attempt];
        if (canRetry && !requestInit.signal?.aborted && baseDelay !== undefined && isTransientGetError(err)) {
          releaseSlot?.();
          releaseSlot = null;
          const waitMs = useRetryJitter ? Math.round(baseDelay * (0.8 + Math.random() * 0.4)) : baseDelay;
          await sleepWithAbort(waitMs, requestInit.signal);
          continue;
        }
        throw err;
      } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        releaseSlot?.();
      }

      const retryBaseDelay = retryDelays[attempt];
      const retryAfter = res.headers.get("retry-after");
      if (
        canRetry &&
        !retryAfter &&
        res.status >= 502 &&
        res.status <= 504 &&
        !requestInit.signal?.aborted &&
        retryBaseDelay !== undefined
      ) {
        void res.body?.cancel().catch(() => {});
        const waitMs = useRetryJitter ? Math.round(retryBaseDelay * (0.8 + Math.random() * 0.4)) : retryBaseDelay;
        await sleepWithAbort(waitMs, requestInit.signal);
        continue;
      }

      if (!isStreamingRead && (res.ok || res.status === 304)) {
        const headersMs = performance.now() - t0;
        recordRttSample(headersMs);
        responseStarts.set(res, { start: t0, headersMs });
        if (res.status === 304) responseTiming = { headersMs, totalMs: headersMs, completed: true };
      }
      break;
    }

    const respHostId = res.headers.get("x-ramulus-host-id");
    const respDataEpoch = res.headers.get("x-ramulus-data-epoch");
    const respInstanceId = res.headers.get("x-ramulus-instance-id");
    // A slow reply from a retired instance must not roll credentials or validators back.
    if (
      requestInit.signal?.aborted ||
      (observedInstanceId !== instanceAtStart && respInstanceId && respInstanceId !== observedInstanceId)
    ) {
      if (!requestInit.signal?.aborted && !isRead) return requireSuccessfulResponse(res);
      void res.body?.cancel().catch(() => {});
      throw new DOMException("Superseded Host response", "AbortError");
    }
    if (respHostId && respHostId !== observedHostId) {
      if (observedHostId !== null) {
        clearConditionalCaches();
      }
      observedHostId = respHostId;
    }
    if (respDataEpoch && respDataEpoch !== observedDataEpoch) {
      if (observedDataEpoch !== null) {
        clearConditionalCaches();
      }
      observedDataEpoch = respDataEpoch;
    }

    let instanceChanged = false;
    if (respInstanceId) {
      if (observedInstanceId !== null && respInstanceId !== observedInstanceId) {
        instanceChanged = true;
        cachedToken = null;
        clearConditionalCaches();
      }
      observedInstanceId = respInstanceId;
    }

    if (allowNotModified && res.status === 304) {
      return finishResponse(res);
    }

    if (res.status === 401) {
      clearConditionalCaches();
      const operatorToken = options.getToken && !options.agentToken && !options.device && !hasExplicitAuth;
      // A rejected write invalidates its token without replay. A read (including an
      // unopened SSE stream) can safely reauthenticate once with the original cursor.
      if (operatorToken && cachedToken === usedToken) cachedToken = null;
      if (operatorToken && isRead && !retried) {
        const refreshed = await resolveToken();
        if (refreshed && (refreshed !== usedToken || instanceChanged)) {
          void res.body?.cancel().catch(() => {});
          return request(path, init, true);
        }
      }
    }

    return finishResponse(await requireSuccessfulResponse(res));
  }

  async function requireSuccessfulResponse(res: Response): Promise<Response> {
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const parsed = ErrorBody.safeParse(body);
      if (parsed.success) {
        if (res.status === 409 && parsed.data.error.code === "file_conflict") {
          throw new FileConflictError(parsed.data.error.message, parsed.data.current ?? null);
        }
        throw new HostRequestError(
          res.status,
          parsed.data.error.code,
          parsed.data.error.message,
          parsed.data.usedBy,
          parsed.data.error.detail,
          parsed.data.error.nextAction,
        );
      }
      throw new HostRequestError(res.status, "http_error", `Host responded ${res.status}`);
    }
    return res;
  }

  async function measureBody<T>(res: Response, body: Promise<T>): Promise<T> {
    const timing = responseStarts.get(res);
    let completed = false;
    try {
      const result = await body;
      completed = true;
      if (options.onBinaryRead) {
        const bytes =
          result instanceof ArrayBuffer
            ? result.byteLength
            : typeof Blob !== "undefined" && result instanceof Blob
              ? result.size
              : undefined;
        if (bytes !== undefined && bytes === Number(res.headers.get("content-length")))
          options.onBinaryRead(res, bytes, typeof Blob !== "undefined" && result instanceof Blob ? result : undefined);
      }
      return result;
    } finally {
      if (timing)
        responseTiming = { headersMs: timing.headersMs, totalMs: performance.now() - timing.start, completed };
    }
  }

  const loggedDecodeKeys = new Set<string>();
  function reportDecodeIssues(
    issues: readonly ProtocolDecodeIssue[],
    extraSink?: (issues: readonly ProtocolDecodeIssue[]) => void,
  ): void {
    if (issues.length === 0) return;
    for (const issue of issues) {
      const key = `${issue.scope}:${issue.slice}:${issue.path}:${issue.action}`;
      if (loggedDecodeKeys.has(key)) continue;
      if (loggedDecodeKeys.size >= 64) loggedDecodeKeys.clear();
      loggedDecodeKeys.add(key);
      console.warn(
        `[ramulus/client] protocol ${issue.action} (${issue.scope} · ${issue.slice}${issue.path && issue.path !== "(root)" ? `.${issue.path}` : ""}${issue.recordId ? ` · id=${issue.recordId}` : ""}): ${issue.message}`,
      );
    }
    try {
      extraSink?.(issues);
    } catch {
      // ignore diagnostic sink errors
    }
    try {
      options.onDecodeIssues?.(issues);
    } catch {
      // ignore diagnostic sink errors
    }
  }

  function parseResponseSchema<S extends z.ZodType>(schema: S, path: string, raw: unknown): z.infer<S> {
    try {
      return schema.parse(raw);
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new HostProtocolDecodeError(
          "response",
          zodErrorToDecodeIssues(err, { scope: "response", slice: path, action: "fatal_core" }),
          err,
        );
      }
      throw err;
    }
  }

  async function json<S extends z.ZodType>(schema: S, path: string, init?: AccessInit): Promise<z.infer<S>> {
    const res = await request(path, init);
    return parseResponseSchema(schema, path, await measureBody(res, res.json()));
  }

  async function jsonConditional<S extends z.ZodType>(
    schema: S,
    path: string,
    init?: AccessInit & { cacheKeyPath?: string; onSeq?: (seq: number) => void; expectedHost?: Snapshot["host"] },
  ): Promise<z.infer<S>> {
    const generation = conditionalGeneration;
    const keyPath = init?.cacheKeyPath ?? path;
    const key = etagKey(keyPath);
    const cached = etagCache.get(key);
    if (cached?.immutable) {
      touchEtag(key);
      return cached.value as z.infer<S>;
    }
    const headers = new Headers(init?.headers);
    if (cached?.etag && !headers.has("if-none-match")) {
      headers.set("if-none-match", cached.etag);
    }
    const res = await request(path, {
      ...init,
      headers,
      allowNotModified: Boolean(cached?.etag),
    });
    const expected = init?.expectedHost;
    if (expected) {
      const hostId = res.headers.get("x-ramulus-host-id");
      const epoch = res.headers.get("x-ramulus-data-epoch");
      const instance = res.headers.get("x-ramulus-instance-id");
      if (
        (hostId && hostId !== expected.id) ||
        (epoch && expected.dataEpoch && epoch !== expected.dataEpoch) ||
        (instance && expected.instanceId && instance !== expected.instanceId)
      ) {
        void res.body?.cancel().catch(() => {});
        throw new HostRequestError(409, "snapshot_instance_changed", "Host changed during snapshot hydration");
      }
    }
    if (init?.onSeq) {
      const rawSeq = res.headers.get("x-ramulus-seq");
      const seq = rawSeq ? Number(rawSeq) : Number.NaN;
      if (Number.isSafeInteger(seq) && seq >= 0) init.onSeq(seq);
    }
    if (res.status === 304 && cached) {
      touchEtag(key);
      const seqHeader = res.headers.get("x-ramulus-seq");
      const nextSeq = seqHeader !== null ? Number.parseInt(seqHeader, 10) : Number.NaN;
      if (
        Number.isSafeInteger(nextSeq) &&
        nextSeq >= 0 &&
        cached.value &&
        typeof cached.value === "object" &&
        !Array.isArray(cached.value) &&
        "seq" in (cached.value as Record<string, unknown>) &&
        typeof (cached.value as { seq?: unknown }).seq === "number"
      ) {
        const updated = { ...(cached.value as Record<string, unknown>), seq: nextSeq };
        cached.value = updated;
        return updated as z.infer<S>;
      }
      return cached.value as z.infer<S>;
    }
    const etag = res.headers.get("etag");
    if (!etag) return parseResponseSchema(schema, path, await measureBody(res, res.json()));
    const text = await measureBody(res, res.text());
    const parsed = parseResponseSchema(schema, path, JSON.parse(text));
    if (init?.signal?.aborted || generation !== conditionalGeneration) return parsed;
    const cacheControl = res.headers.get("cache-control")?.toLowerCase() ?? "";
    const immutable = cacheControl.includes("immutable");
    const targetKey = etagKey(keyPath);
    setEtagCache(targetKey, etag, parsed, text.length * 2);
    if (immutable) {
      const saved = etagCache.get(targetKey);
      if (saved) saved.immutable = true;
    }
    return parsed;
  }

  async function jsonConditionalResilient<T>(
    path: string,
    decode: (
      raw: unknown,
    ) => { ok: true; value: T; issues: ProtocolDecodeIssue[] } | { ok: false; issues: ProtocolDecodeIssue[] },
    scope: "snapshot" | "conversation",
    init?: Pick<AccessInit, "signal" | "headers"> & {
      cacheKeyPath?: string;
      initialEtag?: string;
      initialValue?: T;
      earlyResponse?: Response;
      earlyEtag?: string | null;
      bypassCache?: boolean;
      isCurrentCacheScope?: () => boolean;
      onNotModified?: (res: Response, cachedValue: T) => T | null;
      onResponse?: (res: Response, value: T) => T;
      onEtag?: (etag: string, keyPath: string) => void;
      onDecodeIssues?: (issues: readonly ProtocolDecodeIssue[]) => void;
    },
  ): Promise<T> {
    const generation = conditionalGeneration;
    const keyPath = init?.cacheKeyPath ?? path;
    const key = etagKey(keyPath);
    const cached = init?.bypassCache ? undefined : etagCache.get(key);
    const snapshotScopeChanged = () =>
      scope === "snapshot" &&
      !init?.bypassCache &&
      (generation !== conditionalGeneration || init?.isCurrentCacheScope?.() === false);
    // A different tab can pair between receiving the headers and reading the
    // body. Reissue once, without a validator or a previous session's callbacks.
    const retryFresh = () => {
      init?.signal?.throwIfAborted();
      return jsonConditionalResilient(path, decode, scope, {
        signal: init?.signal ?? null,
        ...(init?.headers ? { headers: init.headers } : {}),
        bypassCache: true,
        ...(init?.onDecodeIssues ? { onDecodeIssues: init.onDecodeIssues } : {}),
      });
    };
    if (cached?.immutable) {
      touchEtag(key);
      return cached.value as T;
    }
    let effective =
      cached ??
      (init?.initialEtag && init.initialValue !== undefined
        ? { etag: init.initialEtag, value: init.initialValue, bytes: 0 }
        : undefined);
    let res = init?.earlyResponse;
    if (res?.status === 304 && (!effective || !init?.earlyEtag || init.earlyEtag !== effective.etag)) {
      // The hint and the durable body can be evicted independently. In this case
      // fetch exactly one complete response, without sending a second validator.
      res = undefined;
      effective = undefined;
    }
    if (!res) {
      const headers = new Headers(init?.headers);
      if (effective?.etag && !headers.has("if-none-match")) {
        headers.set("if-none-match", effective.etag);
      }
      res = await request(path, {
        signal: init?.signal ?? null,
        headers,
        allowNotModified: Boolean(effective?.etag),
      });
    }
    if (res.status === 304 && effective) {
      if (snapshotScopeChanged()) return retryFresh();
      const validator = res.headers.get("etag");
      const nextVal =
        validator && validator !== effective.etag
          ? null
          : init?.onNotModified
            ? init.onNotModified(res, effective.value as T)
            : (effective.value as T);
      if (nextVal !== null) {
        const resEtag = res.headers.get("etag") ?? effective.etag;
        if (generation === conditionalGeneration && !init?.signal?.aborted) {
          setEtagCache(etagKey(keyPath), resEtag, nextVal, effective.bytes);
        }
        init?.onEtag?.(resEtag, path);
        return nextVal;
      }
      // Cached identity header disagreed (e.g. Host epoch rotated); fall back to an unconditional fetch.
      dropEtag(key);
      const freshHeaders = new Headers(init?.headers);
      freshHeaders.delete("if-none-match");
      res = await request(path, {
        signal: init?.signal ?? null,
        headers: freshHeaders,
        allowNotModified: false,
      });
    }
    const etag = res.headers.get("etag");
    let raw: unknown;
    let rawBytes = 0;
    if (!etag) {
      raw = await measureBody(res, res.json());
      if (snapshotScopeChanged()) return retryFresh();
    } else {
      const text = await measureBody(res, res.text());
      if (snapshotScopeChanged()) return retryFresh();
      rawBytes = text.length * 2;
      raw = JSON.parse(text);
    }
    const decoded = decode(raw);
    if (!decoded.ok) {
      throw new HostProtocolDecodeError(scope, decoded.issues);
    }
    if (decoded.issues.length > 0) {
      reportDecodeIssues(decoded.issues, init?.onDecodeIssues);
      // Do not pin a degraded snapshot in ETag cache so a fixed Host payload is picked up immediately.
      dropEtag(etagKey(keyPath));
      return init?.onResponse ? init.onResponse(res, decoded.value) : decoded.value;
    }
    const finalValue = init?.onResponse ? init.onResponse(res, decoded.value) : decoded.value;
    if (etag && !init?.bypassCache && generation === conditionalGeneration && !init?.signal?.aborted) {
      const cacheControl = res.headers.get("cache-control")?.toLowerCase() ?? "";
      const immutable = cacheControl.includes("immutable");
      const targetKey = etagKey(keyPath);
      setEtagCache(targetKey, etag, finalValue, rawBytes);
      if (immutable) {
        const saved = etagCache.get(targetKey);
        if (saved) saved.immutable = true;
      }
      init?.onEtag?.(etag, path);
    }
    return finalValue;
  }

  async function openStreamWithMeta(
    path: string,
    signal: AbortSignal,
    init: AccessInit = {},
  ): Promise<{ body: ReadableStream<Uint8Array>; instanceId: string | null }> {
    const headers = new Headers(init.headers);
    headers.set("accept", "text/event-stream");
    const res = await request(path, { ...init, signal, headers, retry: false });
    const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (res.body && type === "text/event-stream") {
      return { body: res.body, instanceId: res.headers.get("x-ramulus-instance-id") };
    }
    void res.body?.cancel().catch(() => {});
    throw new HostRequestError(res.status, "invalid_stream", "Host did not return an event stream");
  }

  async function openStream(
    path: string,
    signal: AbortSignal,
    init: AccessInit = {},
  ): Promise<ReadableStream<Uint8Array>> {
    return (await openStreamWithMeta(path, signal, init)).body;
  }

  const q = (path: string) => `?path=${encodeURIComponent(path)}`;
  const remoteClient = isRemoteHostOrigin(options, base);
  const terminalInput = createTerminalInputQueue(
    async (id, data) => {
      const res = await request(Routes.terminalInput(id), {
        method: "POST",
        body: JSON.stringify({ data }),
        signal: AbortSignal.timeout(15_000),
      });
      void res.body?.cancel().catch(() => {});
    },
    {
      coalesceMs:
        options.terminalInputCoalesceMs !== undefined
          ? options.terminalInputCoalesceMs
          : () => {
              if (!remoteClient) return 0;
              const q = options.getLinkQuality?.();
              if (q?.grade === "poor" || q?.grade === "degraded" || options.getLowBandwidthMode?.() === "on") {
                return 32;
              }
              return 16;
            },
    },
  );
  async function requestMediaTicket(
    route: string,
    body: { download?: boolean; filename?: string; path?: string },
    signal?: AbortSignal,
  ) {
    const routeKind = options.getRouteKind?.();
    if (routeKind === "relay") return null;
    const rawDirect = options.getDirectBaseUrl?.();
    const direct = rawDirect ? stripSlashes(rawDirect) : undefined;
    const origin =
      direct ||
      base ||
      (typeof globalThis.location?.origin === "string" && /^https?:\/\//i.test(globalThis.location.origin)
        ? globalThis.location.origin
        : "");
    if (!origin || !/^https?:\/\//i.test(origin) || isVirtualHostOrigin(origin)) return null;
    try {
      const ticket = await json(MediaStreamTicket, route, {
        method: "POST",
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
      const url = /^https?:\/\//i.test(ticket.path)
        ? ticket.path
        : `${origin}${ticket.path.startsWith("/") ? ticket.path : `/${ticket.path}`}`;
      return {
        url,
        size: ticket.size,
        mime: ticket.mime,
        etag: ticket.etag,
        expiresAt: ticket.expiresAt,
      };
    } catch (err) {
      if (
        err instanceof HostRequestError &&
        (err.status === 404 || err.status === 405 || (body.download && err.status === 400))
      ) {
        return null;
      }
      throw err;
    }
  }

  async function openOriginalDownload(url: string, signal?: AbortSignal, media = false) {
    const head = await request(url, { method: "HEAD", signal: signal ?? null, cache: "no-store" });
    const mime = head.headers.get("content-type");
    const length = head.headers.get("content-length");
    const etag = head.headers.get("etag");
    if (
      head.status !== 200 ||
      !etag ||
      !length ||
      !/^\d+$/.test(length) ||
      Number(length) > MAX_WORKSPACE_DOWNLOAD_BYTES ||
      (media ? !mime || !/^(audio|video)\//.test(mime) : mime !== "application/octet-stream")
    ) {
      throw new HostRequestError(400, "invalid_preview", "Invalid file download metadata");
    }
    const size = Number(length);
    const read = async (offset: number, limit: number, partSignal: AbortSignal) => {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size)
        throw new RangeError("Invalid download offset");
      const readSignal = signal ? AbortSignal.any([signal, partSignal]) : partSignal;
      const end = Math.min(offset + limit, size) - 1;
      const res = await request(url, {
        signal: readSignal,
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        headers: { range: `bytes=${offset}-${end}` },
      });
      const count = end - offset + 1;
      if (
        res.status !== 206 ||
        res.headers.get("etag") !== etag ||
        res.headers.get("content-type") !== mime ||
        res.headers.get("content-length") !== String(count) ||
        res.headers.get("content-range") !== `bytes ${offset}-${end}/${size}`
      ) {
        await res.body?.cancel().catch(() => {});
        throw new HostRequestError(409, "file_changed", "Invalid range or file changed during download");
      }
      const data = await measureBody(res, res.arrayBuffer());
      if (data.byteLength !== count) throw new HostRequestError(502, "invalid_preview", "Incomplete download");

      return new Uint8Array(data);
    };
    const abort = new AbortController();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (offset === size) return controller.close();
          const bytes = await read(offset, 4 * 1024 * 1024, abort.signal);
          offset += bytes.byteLength;
          controller.enqueue(bytes);
          if (offset === size) controller.close();
        },
        cancel() {
          abort.abort();
        },
      },
      { highWaterMark: 0 },
    );
    return { size, body, readChunk: (start: number, partSignal: AbortSignal) => read(start, 1024 * 1024, partSignal) };
  }

  function genuiReadUrl(route: string, opts?: GenuiReadOptions) {
    const params = new URLSearchParams();
    if (opts?.agentId) params.set("agentId", opts.agentId);
    if (opts?.companionId) params.set("companionId", opts.companionId);
    return params.size ? `${route}?${params}` : route;
  }

  const operatorAvailable = !options.agentToken && (options.token || options.getToken) && isLoopbackOrigin(base);
  const browserStepUpCapable = !options.agentToken && !options.device && !options.token && !options.getToken;
  const adminAvailable = Boolean(!options.agentToken && (operatorAvailable || options.device || browserStepUpCapable));
  const operator = (signal?: AbortSignal, method?: "POST" | "PUT" | "DELETE", body?: unknown): AccessInit => ({
    operator: Boolean(operatorAvailable),
    redirect: "error",
    signal: signal ?? null,
    ...(method ? { method } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const voiceOperator = (signal?: AbortSignal, method?: "POST" | "PUT", body?: unknown) => ({
    ...operator(signal, method, body),
    headers: {
      // Stay within the 128-byte CORS safelist limit for older Hosts that do not allow Accept in preflights.
      accept: `${VOICE_VOCABULARY_ACCEPT},${VOICE_KOKORO_ACCEPT},${VOICE_CATALOG_ACCEPT},application/*`,
    },
  });
  let extendedVocabulary = false;
  const getVoiceStatus = async (signal?: AbortSignal) => {
    const status = await json(LocalVoiceStatus, VoiceRoutes.status, voiceOperator(signal));
    extendedVocabulary = status.extendedVocabulary === true;
    return status;
  };
  const readConnections = (signal?: AbortSignal) =>
    json(HostConnections, HostAccessRoutes.connections, operator(signal));

  return {
    get baseUrl() {
      return base;
    },
    setBaseUrl(nextUrl: string) {
      const normalized = stripSlashes(nextUrl);
      if (normalized === base) return;
      base = normalized;
      cachedToken = null;
      tokenFlight = null;
      observedInstanceId = null;
      clearConditionalCaches();
    },
    observedIdentity: () => ({ hostId: observedHostId, dataEpoch: observedDataEpoch }),
    getRouteKind: () => options.getRouteKind?.() ?? null,
    ...(options.isRelayMetered ? { isRelayMetered: options.isRelayMetered } : {}),
    observedRttMs,
    ...(options.getLinkQuality ? { getLinkQuality: options.getLinkQuality } : {}),
    observedResponseTiming: () => responseTiming,
    async probeRttMs(signal) {
      const origin = base;
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .slice(0, 43);
      const startedAt = performance.now();
      const response = await doFetch(`${origin}${HostAccessRoutes.proof}?nonce=${nonce}`, {
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
      });
      const elapsed = performance.now() - startedAt;
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const proof = HostProof.safeParse(await response.json());
      return !signal.aborted &&
        base === origin &&
        proof.success &&
        proof.data.nonce === nonce &&
        (observedHostId === null || proof.data.hostId === observedHostId) &&
        (observedDataEpoch === null || proof.data.dataEpoch === observedDataEpoch)
        ? Math.round(elapsed)
        : null;
    },
    ...(adminAvailable && {
      maintenance(command: HostMaintenanceCommand, signal?: AbortSignal) {
        const input = HostMaintenanceCommand.parse(command);
        if (input.type === "status") {
          const query = input.id ? `?id=${encodeURIComponent(input.id)}` : "";
          return json(HostMaintenanceStatus, HOST_MAINTENANCE_PATH + query, { ...operator(signal), retry: false });
        }
        return json(HostMaintenanceStatus, HOST_MAINTENANCE_PATH, {
          ...operator(signal, "POST", input),
          retry: false,
          timeoutMs: 25_000,
        });
      },
    }),
    ...(options.device && {
      deviceManagement: (input: ManagementRequest, signal?: AbortSignal) =>
        json(ManagementResult, HostAccessRoutes.management, {
          ...operator(signal, "POST", input),
          retry: false,
          timeoutMs: 60_000,
        }),
      deviceGrant: (signal?: AbortSignal) =>
        json(DeviceGrant, HostAccessRoutes.sessionGrant, { signal: signal ?? null }),
    }),
    ...((operatorAvailable || browserStepUpCapable) && {
      deviceAccess: {
        reviewManagement: (id, input, signal) =>
          json(ManagementResult, HostAccessRoutes.managementReview(id), {
            ...operator(signal, "POST", input),
            retry: false,
          }),
        invite: (input) => json(HostInvitation, HostAccessRoutes.invitations, operator(undefined, "POST", input)),
        list: (signal) => json(z.array(DeviceGrant), HostAccessRoutes.devices, operator(signal)),
        update: (id, input) => json(DeviceGrant, HostAccessRoutes.device(id), operator(undefined, "PUT", input)),
        async revoke(id) {
          await request(HostAccessRoutes.device(id), operator(undefined, "DELETE"));
        },
      },
    }),
    ...(operatorAvailable && {
      hostConnections: {
        read: readConnections,
        async update(transform) {
          for (let attempt = 0; ; attempt++) {
            const current = await readConnections();
            const candidate = transform(current);
            if (candidate === current) return current;
            try {
              return await json(
                HostConnections,
                HostAccessRoutes.connections,
                operator(undefined, "PUT", { ...candidate, revision: current.revision }),
              );
            } catch (error) {
              if (!(error instanceof HostRequestError) || error.code !== "host_connections_changed" || attempt >= 3) {
                throw error;
              }
            }
          }
        },
      },
      peerHosts: {
        list: (signal) => json(z.array(PeerHostSummary), PeerHostRoutes.list, operator(signal)),
        add: (input) => json(PeerHostSummary, PeerHostRoutes.list, operator(undefined, "POST", input)),
        async remove(hostId) {
          await request(PeerHostRoutes.peer(hostId), operator(undefined, "DELETE"));
        },
        setEnabled: (hostId, enabled) =>
          json(PeerHostSummary, PeerHostRoutes.enable(hostId), operator(undefined, "POST", { enabled })),
        test: (hostId, signal) =>
          json(
            z.object({
              ok: z.boolean(),
              latencyMs: z.number(),
              capacity: HostCapacitySnapshot.optional(),
              error: z.string().optional(),
            }),
            PeerHostRoutes.test(hostId),
            operator(signal, "POST", {}),
          ),
      },
    }),
    context: (signal) => json(ActorContext, Routes.context, { signal: signal ?? null }),
    specs: {
      list: (signal) => json(z.array(Spec), SpecRoutes.specs, { signal: signal ?? null }),
      get: (specId, signal) => json(Spec, SpecRoutes.spec(specId), { signal: signal ?? null }),
      files: (specId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.workingCopyWorkspaceId) qs.set("workingCopyWorkspaceId", opts.workingCopyWorkspaceId);
        const suffix = qs.toString();
        return json(
          SpecFilesResponse,
          suffix ? `${SpecRoutes.specFiles(specId)}?${suffix}` : SpecRoutes.specFiles(specId),
          {
            signal: opts?.signal ?? null,
          },
        );
      },
      validate: (specId, signal) =>
        json(SpecValidationReport, SpecRoutes.specValidate(specId), { signal: signal ?? null }),
      search: (query, opts) => {
        const qs = new URLSearchParams({ q: query });
        if (opts?.scope) qs.set("scope", opts.scope);
        if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
        return json(z.array(SpecSearchHit), `${SpecRoutes.specSearch}?${qs.toString()}`, {
          signal: opts?.signal ?? null,
        });
      },
    },
    history: (() => {
      const buildHistoryParams = (query?: HistorySessionsQuery): URLSearchParams => {
        const qs = new URLSearchParams();
        if (!query) return qs;
        if (query.bucket) qs.set("bucket", query.bucket);
        if (query.after !== undefined) qs.set("after", String(query.after));
        if (query.before !== undefined) qs.set("before", String(query.before));
        if (query.hostId) qs.set("hostId", query.hostId);
        if (query.projectId) qs.set("projectId", query.projectId);
        if (query.workspaceId) qs.set("workspaceId", query.workspaceId);
        if (query.branch) qs.set("branch", query.branch);
        if (query.executor) qs.set("executor", query.executor);
        if (query.lifecycle) qs.set("lifecycle", query.lifecycle);
        if (query.state) qs.set("state", query.state);
        if (query.has && query.has.length > 0) qs.set("has", query.has.join(","));
        if (query.sort) qs.set("sort", query.sort);
        if (query.limit !== undefined) qs.set("limit", String(query.limit));
        if (query.cursor) qs.set("cursor", query.cursor);
        if (query.tzOffsetMin !== undefined) qs.set("tzOffsetMin", String(query.tzOffsetMin));
        return qs;
      };
      return {
        sessions: (query) => {
          const qs = buildHistoryParams(query);
          const suffix = qs.size ? `?${qs.toString()}` : "";
          return jsonConditional(HistorySessionsResponse, `${Routes.historySessions}${suffix}`, {
            signal: query?.signal ?? null,
          });
        },
        search: (query, opts) => {
          const normalized: HistorySearchQuery =
            typeof query === "string" ? { ...opts, q: query } : { ...opts, ...query };
          const qs = buildHistoryParams(normalized);
          qs.set("q", normalized.q);
          if (normalized.includeReasoning !== undefined) {
            qs.set("includeReasoning", normalized.includeReasoning ? "1" : "0");
          }
          if (normalized.includeToolOutput !== undefined) {
            qs.set("includeToolOutput", normalized.includeToolOutput ? "1" : "0");
          }
          return json(HistorySearchResponse, `${Routes.historySearch}?${qs.toString()}`, {
            signal: normalized.signal ?? opts?.signal ?? null,
          });
        },
        exportSession: async (query) => {
          const qs = new URLSearchParams({ key: query.key });
          if (query.format) qs.set("format", query.format);
          if (query.includeTools !== undefined) qs.set("includeTools", query.includeTools ? "1" : "0");
          if (query.includeReasoning !== undefined) qs.set("includeReasoning", query.includeReasoning ? "1" : "0");
          const res = await request(`${Routes.historyExport}?${qs.toString()}`, {
            signal: query.signal ?? null,
          });
          const ct = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
          const text = await measureBody(res, res.text());
          if (ct === "application/json") {
            try {
              const parsed = HistoryExportResult.safeParse(JSON.parse(text));
              if (parsed.success) return parsed.data;
            } catch {
              /* fall through to raw attachment payload */
            }
          }
          const disp = res.headers.get("content-disposition") ?? "";
          const fallbackExt = query.format === "json" ? "json" : "md";
          const filename = disp.match(/filename="([^"]+)"/)?.[1] ?? `history-export.${fallbackExt}`;
          const mime =
            res.headers.get("content-type") ||
            (query.format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8");
          return HistoryExportResult.parse({ filename, mime, content: text });
        },
        status: (opts) => {
          const signal = opts instanceof AbortSignal ? opts : (opts?.signal ?? null);
          return jsonConditional(HistoryIndexStatus, Routes.historyStatus, { signal });
        },
        reindex: (input, signal) => {
          const body = {
            ...(input?.target ? { target: input.target } : {}),
          };
          return json(HistoryReindexResponse, Routes.historyReindex, {
            method: "POST",
            body: JSON.stringify(body),
            signal: signal ?? input?.signal ?? null,
          });
        },
      } satisfies HistoryClient;
    })(),
    companion: {
      list: (signal) =>
        jsonConditional(z.array(CompanionSummary), CompanionRoutes.companions, { signal: signal ?? null }),
      defaults: (signal) =>
        jsonConditional(HostCompanionDefaults, CompanionRoutes.companionDefaults, { signal: signal ?? null }),
      get: (companionId, signal) =>
        jsonConditional(CompanionInstanceConfig, CompanionRoutes.companion(companionId), { signal: signal ?? null }),
      messages: (companionId, query) => {
        const qs = new URLSearchParams();
        if (query?.beforeSeq !== undefined) qs.set("beforeSeq", String(query.beforeSeq));
        if (query?.afterSeq !== undefined) qs.set("afterSeq", String(query.afterSeq));
        if (query?.limit !== undefined) qs.set("limit", String(query.limit));
        if (query?.matterId) qs.set("matterId", query.matterId);
        if (query?.sinceSeq !== undefined) qs.set("sinceSeq", String(query.sinceSeq));
        if (query?.incremental) qs.set("incremental", "1");
        const suffix = qs.size ? `?${qs.toString()}` : "";
        const path = `${CompanionRoutes.companionMessages(companionId)}${suffix}`;
        if (query?.sinceSeq === undefined) {
          return jsonConditional(CompanionMessagesPage, path, { signal: query?.signal ?? null });
        }
        return json(CompanionMessagesPage, path, { signal: query?.signal ?? null });
      },
      async uploadAttachment(companionId, payload, signal) {
        const meta = {
          kind: payload.kind,
          name: payload.name,
          mime: payload.mime,
          ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
          ...(payload.width != null ? { width: payload.width } : {}),
          ...(payload.height != null ? { height: payload.height } : {}),
          ...(payload.lqip != null ? { lqip: payload.lqip } : {}),
          ...(payload.sourcePath != null ? { sourcePath: payload.sourcePath } : {}),
          ...(payload.lineStart != null ? { lineStart: payload.lineStart } : {}),
          ...(payload.lineEnd != null ? { lineEnd: payload.lineEnd } : {}),
          ...(payload.language != null ? { language: payload.language } : {}),
          ...(payload.url != null ? { url: payload.url } : {}),
          ...(payload.selector != null ? { selector: payload.selector } : {}),
          ...(payload.lineCount != null ? { lineCount: payload.lineCount } : {}),
        };
        if (typeof FormData !== "undefined") {
          const form = new FormData();
          const fileBlob =
            payload.data instanceof Blob
              ? payload.data
              : new Blob([new Uint8Array(payload.data)], { type: payload.mime });
          form.append("file", fileBlob, payload.name);
          if (payload.thumb) {
            const thumbBlob =
              payload.thumb instanceof Blob
                ? payload.thumb
                : new Blob([new Uint8Array(payload.thumb)], { type: "image/webp" });
            form.append("thumb", thumbBlob, "thumb.webp");
          }
          form.append("meta", JSON.stringify(meta));
          return json(AttachmentRef, CompanionRoutes.companionAttachments(companionId), {
            method: "POST",
            body: form,
            signal: signal ?? null,
            timeoutMs: isRemoteHostOrigin(options, base)
              ? BINARY_TRANSFER_TIMEOUT_MS
              : LOCAL_BINARY_TRANSFER_TIMEOUT_MS,
          });
        }
        const bytes = payload.data instanceof Blob ? new Uint8Array(await payload.data.arrayBuffer()) : payload.data;
        const thumbBytes = payload.thumb
          ? payload.thumb instanceof Blob
            ? new Uint8Array(await payload.thumb.arrayBuffer())
            : payload.thumb
          : null;
        return json(AttachmentRef, CompanionRoutes.companionAttachments(companionId), {
          method: "POST",
          body: JSON.stringify({
            ...meta,
            dataBase64: bytesToBase64(bytes),
            ...(thumbBytes ? { thumbBase64: bytesToBase64(thumbBytes) } : {}),
          }),
          signal: signal ?? null,
          timeoutMs: isRemoteHostOrigin(options, base) ? BINARY_TRANSFER_TIMEOUT_MS : LOCAL_BINARY_TRANSFER_TIMEOUT_MS,
        });
      },
      artifacts: (companionId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.turnId) qs.set("turnId", opts.turnId);
        if (opts?.messageId) qs.set("messageId", opts.messageId);
        const suffix = qs.size ? `?${qs.toString()}` : "";
        return jsonConditional(
          z.array(CompanionArtifact),
          `${CompanionRoutes.companionArtifacts(companionId)}${suffix}`,
          {
            signal: opts?.signal ?? null,
          },
        );
      },
      permissions: (companionId, signal) =>
        json(z.array(CompanionPendingPermission), CompanionRoutes.companionPermissions(companionId), {
          signal: signal ?? null,
        }),
      async artifact(companionId, artifactId, opts) {
        const variant = opts?.variant === "thumb" ? "thumb" : "full";
        const path = `${CompanionRoutes.companionArtifact(companionId, artifactId)}?variant=${variant}`;
        const fetchBlob = async (sig?: AbortSignal): Promise<Blob> => {
          const cacheKey = etagKey(path);
          const cached = etagCache.get(cacheKey);
          const headers = new Headers();
          if (cached?.etag) headers.set("if-none-match", cached.etag);
          const res = await request(path, {
            headers,
            allowNotModified: Boolean(cached?.etag),
            signal: sig ?? null,
            redirect: "error",
            cache: "no-store",
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
          if (res.status === 304 && cached?.value instanceof Blob) {
            touchEtag(cacheKey);
            return cached.value;
          }
          const blob = await measureBody(res, res.blob());
          const etag = res.headers.get("etag");
          if (etag) setEtagCache(etagKey(path), etag, blob, blob.size);
          return blob;
        };
        if (opts?.scheduler) {
          return opts.scheduler.load({
            scope: opts.scope ?? null,
            key: `companion-artifact:${companionId}:${artifactId}:${variant}`,
            priority: opts.priority ?? (variant === "thumb" ? 1 : 0),
            fetcher: (sig) => fetchBlob(sig),
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
        }
        return fetchBlob(opts?.signal);
      },
      async artifactRange(companionId, artifactId, range, signal) {
        const start = Math.max(0, Math.trunc(range.start));
        const end = Math.max(start, Math.trunc(range.end));
        const path = `${CompanionRoutes.companionArtifact(companionId, artifactId)}?variant=full`;
        const res = await request(path, {
          signal: signal ?? null,
          redirect: "error",
          cache: "no-store",
          headers: { range: `bytes=${start}-${end}` },
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        });
        const buf = await measureBody(res, res.arrayBuffer());
        let bytes = new Uint8Array(buf);
        const contentRange = res.headers.get("content-range");
        const rangeMatch = contentRange ? /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim()) : null;
        const cl = res.headers.get("content-length");
        const totalSize = rangeMatch?.[1]
          ? Number(rangeMatch[1])
          : cl && /^\d+$/.test(cl)
            ? Number(cl)
            : bytes.byteLength;
        if (res.status === 200 && (start > 0 || end < bytes.byteLength - 1)) {
          bytes = bytes.slice(start, Math.min(bytes.byteLength, end + 1));
        }
        return { bytes, totalSize, etag: res.headers.get("etag") };
      },
      async uploadAvatar(companionId, payload, signal) {
        if ("pack" in payload) {
          const packBytes =
            payload.pack instanceof Blob ? new Uint8Array(await payload.pack.arrayBuffer()) : payload.pack;
          if (typeof FormData !== "undefined") {
            const form = new FormData();
            form.append(
              "pack",
              new Blob([new Uint8Array(packBytes)], { type: "application/zip" }),
              payload.name ?? "avatar.rmcompanion",
            );
            return json(CompanionAvatarImportResponse, CompanionRoutes.companionAvatarUpload(companionId), {
              method: "POST",
              body: form,
              signal: signal ?? null,
              timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
            });
          }
          return json(CompanionAvatarImportResponse, CompanionRoutes.companionAvatarUpload(companionId), {
            method: "POST",
            body: JSON.stringify({ packBase64: bytesToBase64(packBytes) }),
            signal: signal ?? null,
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
        }

        const meta = {
          kind: payload.kind,
          ...(payload.sourceAssetId !== undefined ? { sourceAssetId: payload.sourceAssetId } : {}),
          ...(payload.label !== undefined ? { label: payload.label } : {}),
          ...(payload.frameMode !== undefined ? { frameMode: payload.frameMode } : {}),
          ...(payload.crop !== undefined ? { crop: payload.crop } : {}),
          ...(payload.motionStyle !== undefined ? { motionStyle: payload.motionStyle } : {}),
          ...(payload.dominantGlow !== undefined ? { dominantGlow: payload.dominantGlow } : {}),
          ...(payload.showEffects !== undefined ? { showEffects: payload.showEffects } : {}),
          ...(payload.allowAccessories !== undefined ? { allowAccessories: payload.allowAccessories } : {}),
          ...(payload.spriteSheet !== undefined ? { spriteSheet: payload.spriteSheet } : {}),
          ...(payload.pivots !== undefined ? { pivots: payload.pivots } : {}),
          ...(payload.patLines !== undefined ? { patLines: payload.patLines } : {}),
        };

        if (typeof FormData !== "undefined") {
          const form = new FormData();
          form.append("meta", JSON.stringify(meta));
          for (const [slot, item] of Object.entries(payload.files)) {
            const blob =
              item.data instanceof Blob
                ? item.data
                : new Blob([new Uint8Array(item.data)], { type: item.mime || "application/octet-stream" });
            form.append(`slot:${slot}`, blob, item.name ?? slot);
          }
          return json(CompanionAvatarImportResponse, CompanionRoutes.companionAvatarUpload(companionId), {
            method: "POST",
            body: form,
            signal: signal ?? null,
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
        }

        const encodedFiles: Record<string, { dataBase64: string; mime?: string; name?: string }> = {};
        for (const [slot, item] of Object.entries(payload.files)) {
          const bytes = item.data instanceof Blob ? new Uint8Array(await item.data.arrayBuffer()) : item.data;
          encodedFiles[slot] = {
            dataBase64: bytesToBase64(bytes),
            ...(item.mime ? { mime: item.mime } : {}),
            ...(item.name ? { name: item.name } : {}),
          };
        }
        return json(CompanionAvatarImportResponse, CompanionRoutes.companionAvatarUpload(companionId), {
          method: "POST",
          body: JSON.stringify({ ...meta, files: encodedFiles }),
          signal: signal ?? null,
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        });
      },
      async avatarAsset(companionId, assetId, slot, opts) {
        const path = CompanionRoutes.companionAvatarAsset(companionId, assetId, slot);
        const fetchBlob = async (sig?: AbortSignal): Promise<Blob> => {
          const cacheKey = etagKey(path);
          const cached = etagCache.get(cacheKey);
          const headers = new Headers();
          if (cached?.etag) headers.set("if-none-match", cached.etag);
          const res = await request(path, {
            headers,
            allowNotModified: Boolean(cached?.etag),
            signal: sig ?? null,
            redirect: "error",
            cache: "no-store",
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
          if (res.status === 304 && cached?.value instanceof Blob) {
            touchEtag(cacheKey);
            return cached.value;
          }
          const blob = await measureBody(res, res.blob());
          const etag = res.headers.get("etag");
          if (etag) setEtagCache(cacheKey, etag, blob, blob.size);
          return blob;
        };
        if (opts?.scheduler) {
          return opts.scheduler.load({
            scope: opts.scope ?? null,
            key: `companion-avatar:${companionId}:${assetId}:${slot}`,
            priority: opts.priority ?? (slot === "thumb" ? 1 : 0),
            fetcher: (sig) => fetchBlob(sig),
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
        }
        return fetchBlob(opts?.signal);
      },
      async exportAvatar(companionId, signal) {
        const res = await request(CompanionRoutes.companionAvatarExport(companionId), {
          signal: signal ?? null,
          redirect: "error",
          cache: "no-store",
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        });
        const blob = await measureBody(res, res.blob());
        const filename = parseContentDispositionFilename(res.headers.get("content-disposition"));
        return { blob, filename: filename ?? "companion-avatar.rmcompanion" };
      },
      turns: (companionId, opts) => {
        const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
        const signal = isSignal ? (opts as AbortSignal) : (opts as { signal?: AbortSignal } | undefined)?.signal;
        const limit = isSignal ? undefined : (opts as { limit?: number } | undefined)?.limit;
        const suffix = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
        return jsonConditional(z.array(CompanionTurn), `${CompanionRoutes.companionTurns(companionId)}${suffix}`, {
          signal: signal ?? null,
        });
      },
      turnTrace: (companionId, turnId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.offset !== undefined) qs.set("offset", String(opts.offset));
        if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
        if (opts?.filter) qs.set("filter", opts.filter);
        const suffix = qs.size ? `?${qs.toString()}` : "";
        return json(CompanionTurnTracePage, `${CompanionRoutes.companionTurnTrace(companionId, turnId)}${suffix}`, {
          signal: opts?.signal ?? null,
        });
      },
      turnContext: (companionId, signal) =>
        json(CompanionTurnContext, CompanionRoutes.companionTurnContext(companionId), { signal: signal ?? null }),
      async publishReceipt(companionId, opId, signal) {
        try {
          return await json(CompanionPublishReceipt, CompanionRoutes.companionPublishReceipt(companionId, opId), {
            signal: signal ?? null,
          });
        } catch (err) {
          if (err instanceof HostRequestError && err.status === 404) return null;
          throw err;
        }
      },
      workers: (companionId, opts) => {
        const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
        const signal = isSignal ? (opts as AbortSignal) : (opts as { signal?: AbortSignal } | undefined)?.signal;
        const matterId = isSignal ? undefined : (opts as { matterId?: string } | undefined)?.matterId;
        const suffix = matterId ? `?matterId=${encodeURIComponent(matterId)}` : "";
        return jsonConditional(
          z.array(CompanionWorkerSession),
          `${CompanionRoutes.companionWorkers(companionId)}${suffix}`,
          {
            signal: signal ?? null,
          },
        );
      },
      matters: (companionId, signal) =>
        jsonConditional(z.array(CompanionMatter), CompanionRoutes.companionMatters(companionId), {
          signal: signal ?? null,
        }),
      delegations: (companionId, signal) =>
        jsonConditional(z.array(CompanionDelegation), CompanionRoutes.companionDelegations(companionId), {
          signal: signal ?? null,
        }),
      delegationTargets: (originHostIdOrSignal, maybeSignal) => {
        const signal =
          originHostIdOrSignal instanceof AbortSignal
            ? originHostIdOrSignal
            : originHostIdOrSignal && typeof originHostIdOrSignal === "object" && "signal" in originHostIdOrSignal
              ? originHostIdOrSignal.signal
              : maybeSignal;
        return json(z.array(CompanionDelegationTarget), CompanionRoutes.companionDelegationTargets, {
          signal: signal ?? null,
        });
      },
      async delegationAttachment(companionId, delegationId, name, signal) {
        const res = await request(CompanionRoutes.companionDelegationAttachment(companionId, delegationId, name), {
          signal: signal ?? null,
          redirect: "error",
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        });
        return measureBody(res, res.blob());
      },
      async relayDelegationArtifact(delegationId, name, signal) {
        const res = await request(CompanionRoutes.companionRelayDelegationArtifact(delegationId, name), {
          signal: signal ?? null,
          redirect: "error",
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        });
        return measureBody(res, res.blob());
      },
      memory: (companionId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.tier) qs.set("tier", opts.tier);
        const suffix = qs.size ? `?${qs.toString()}` : "";
        return jsonConditional(CompanionMemoryOverview, `${CompanionRoutes.companionMemory(companionId)}${suffix}`, {
          signal: opts?.signal ?? null,
        });
      },
      memoryFile: (companionId, path, signal) =>
        json(
          CompanionMemoryFileContent,
          `${CompanionRoutes.companionMemoryFile(companionId)}?path=${encodeURIComponent(path)}`,
          { signal: signal ?? null },
        ),
      memoryRuns: (companionId, signal) =>
        json(z.array(CompanionMemoryRun), CompanionRoutes.companionMemoryRuns(companionId), { signal: signal ?? null }),
      files: (companionId, path, signal) => {
        const suffix = path !== undefined && path !== "" ? `?path=${encodeURIComponent(path)}` : "";
        return json(CompanionFilesResult, `${CompanionRoutes.companionFiles(companionId)}${suffix}`, {
          signal: signal ?? null,
        });
      },
      capabilities: (companionId, signal) =>
        json(CompanionCapabilityStatus, CompanionRoutes.companionCapabilities(companionId), { signal: signal ?? null }),
      triggers: (companionId, signal) =>
        jsonConditional(z.array(CompanionTriggerRule), CompanionRoutes.companionTriggers(companionId), {
          signal: signal ?? null,
        }),
      triggerRuns: (companionId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.triggerId) qs.set("triggerId", opts.triggerId);
        if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
        const suffix = qs.size ? `?${qs.toString()}` : "";
        return jsonConditional(
          z.array(CompanionTriggerRun),
          `${CompanionRoutes.companionTriggerRuns(companionId)}${suffix}`,
          {
            signal: opts?.signal ?? null,
          },
        );
      },
      triggerPreview: (companionId, triggerId, payload = {}, opts) =>
        json(CompanionTriggerPreviewResult, CompanionRoutes.companionTriggerPreview(companionId, triggerId), {
          method: "POST",
          body: JSON.stringify({
            payload,
            ...(opts?.eventId !== undefined ? { eventId: opts.eventId } : {}),
          }),
          signal: opts?.signal ?? null,
        }),
      notificationRules: (companionId, signal) =>
        jsonConditional(z.array(CompanionNotificationRule), CompanionRoutes.companionNotificationRules(companionId), {
          signal: signal ?? null,
        }),
      notificationDeliveries: (companionId, opts) => {
        const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
        const signal = isSignal ? (opts as AbortSignal) : (opts as { signal?: AbortSignal } | undefined)?.signal;
        const limit = isSignal ? undefined : (opts as { limit?: number } | undefined)?.limit;
        const suffix = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
        return json(
          z.array(CompanionNotificationDelivery),
          `${CompanionRoutes.companionNotificationDeliveries(companionId)}${suffix}`,
          {
            signal: signal ?? null,
          },
        );
      },
    },
    capacity: (signal) => json(HostCapacitySnapshot, Routes.capacity, { signal: signal ?? null }),
    listSkills: (signal) => json(z.array(SkillPackage), Routes.skills, { signal: signal ?? null }),
    getSkill: (name, signal) => json(SkillPackage, Routes.skill(name), { signal: signal ?? null }),
    listProfiles: (signal) => json(z.array(ProfilePackage), Routes.profiles, { signal: signal ?? null }),
    getProfile: (name, suite, signal) =>
      json(
        ProfilePackage,
        suite ? `${Routes.profile(name)}?suite=${encodeURIComponent(suite)}` : Routes.profile(name),
        { signal: signal ?? null },
      ),
    listSuites: (signal) => json(z.array(SuitePackage), Routes.suites, { signal: signal ?? null }),
    getSuite: (name, signal) => json(SuitePackage, Routes.suite(name), { signal: signal ?? null }),
    previewSuite: (name, opts, signal) => {
      const qs = new URLSearchParams();
      if (opts?.workspaceId) qs.set("workspaceId", opts.workspaceId);
      if (opts?.parentExecutor) qs.set("parentExecutor", opts.parentExecutor);
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(SuitePreview, `${Routes.suitePreview(name)}${suffix}`, { signal: signal ?? null });
    },
    recommendCapabilityRouting: (opts, signal) =>
      json(CapabilityRoutingRecommendResponse, Routes.libraryRoutingRecommend, {
        method: "POST",
        body: JSON.stringify({ overwriteExisting: Boolean(opts?.overwriteExisting) }),
        signal: signal ?? null,
      }),
    settingsTargets: (signal) => json(z.array(SettingsTarget), SettingsRoutes.list, { signal: signal ?? null }),
    settingsQuery: (query, signal) =>
      json(SettingsReply, SettingsRoutes.query, {
        method: "POST",
        body: JSON.stringify(query),
        signal: signal ?? null,
      }),
    stagePhoto: (target, image) =>
      json(z.object({ ref: z.string() }), `${SettingsRoutes.photo}?target=${encodeURIComponent(target)}`, {
        method: "POST",
        body: image,
        headers: { "content-type": image.type },
      }),
    async watchSettings(target, signal, handler, onReady) {
      const key = `${newCommandId()}-${newCommandId()}`;
      const stream = await openStream(SettingsRoutes.stream, signal, {
        method: "POST",
        body: JSON.stringify({ key, target }),
        timeoutMs: 0,
      });
      try {
        for await (const frame of readSse(stream, signal, { readTimeoutMs: 60000 })) {
          if (frame.data === "ready") {
            settingsWindowKey = key;
            onReady?.();
            continue;
          }
          const requestData = SettingsMessage.parse(JSON.parse(frame.data));
          const { requestId, query } = requestData;
          const reply = await handler(
            requestData,
            async () => {
              const response = await request(`${SettingsRoutes.photo}/take`, {
                method: "POST",
                body: JSON.stringify({ requestId, key, ref: query.ref }),
                signal,
              });
              if (!response.ok) throw new Error("Photo unavailable");
              return response.blob();
            },
            async () =>
              (
                await json(z.object({ ok: z.boolean() }), SettingsRoutes.authorize, {
                  method: "POST",
                  body: JSON.stringify({ key, requestId }),
                  signal,
                })
              ).ok,
          ).catch((): SettingsReply => ({ result: "outcome_unknown" }));
          await json(z.object({ ok: z.boolean() }), SettingsRoutes.reply, {
            method: "POST",
            body: JSON.stringify({ requestId, key, reply }),
            signal,
          });
        }
      } finally {
        if (settingsWindowKey === key) settingsWindowKey = undefined;
      }
    },
    resolveLaunch: (workspaceId, executor, surface, options) => {
      const params = new URLSearchParams({ workspaceId, executor, surface });
      for (const [key, value] of Object.entries(options ?? {})) if (value !== undefined) params.set(key, value);
      return json(LaunchResolution, `${Routes.launchResolution}?${params}`);
    },
    agentIdentity: (id, input, signal) =>
      json(SessionIdentity, Routes.agentIdentity(id), {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    agentConfig: (id, signal) => json(SessionConfig, Routes.agentConfig(id), { signal: signal ?? null }),
    libraryConsumers: (entryId, signal) =>
      json(LibraryConsumers, Routes.libraryConsumers(entryId), { signal: signal ?? null, cache: "no-store" }),
    libraryResolution: (workspaceId, executor, agentId, signal) =>
      json(
        LibraryResolution,
        Routes.libraryResolution +
          "?" +
          new URLSearchParams({ workspaceId, executor, ...(agentId ? { agentId } : {}) }),
        { signal: signal ?? null },
      ),
    libraryEffective: (workspaceId, executor, signal) =>
      json(
        EffectiveLibraryPreview,
        `${Routes.libraryEffective}?workspaceId=${encodeURIComponent(workspaceId)}&executor=${encodeURIComponent(executor)}`,
        { signal: signal ?? null },
      ),
    libraryRevisions: (entryId, signal) =>
      json(z.array(LibraryRevisionItem), Routes.libraryRevisions(entryId), { signal: signal ?? null }),
    getPreferences: (signal) =>
      json(UserPreferencesDocument.nullable(), Routes.preferences, { signal: signal ?? null }),
    updatePreferences: (doc, signal) =>
      json(UserPreferencesDocument, Routes.preferences, {
        method: "PUT",
        body: JSON.stringify(doc),
        signal: signal ?? null,
      }),
    patchPreferences: (patch, signal) =>
      json(UserPreferencesDocument, Routes.preferences, {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: signal ?? null,
      }),
    getPermissionSettings: (signal) =>
      json(HostPermissionSettings, Routes.hostPermissionSettings, { signal: signal ?? null }),
    updatePermissionSettings: (update, signal) =>
      json(HostPermissionSettings, Routes.hostPermissionSettings, {
        method: "PUT",
        signal: signal ?? null,
        body: JSON.stringify(update),
      }),
    getAutoResumeSettings: (signal) => json(AutoResumeSettings, Routes.hostAutoResume, { signal: signal ?? null }),
    updateAutoResumeSettings: (settings, signal) =>
      json(AutoResumeSettings, Routes.hostAutoResume, {
        method: "PUT",
        body: JSON.stringify(settings),
        signal: signal ?? null,
      }),
    getWorktreeDiscoverySettings: (signal) =>
      json(HostWorktreeDiscoverySettings, Routes.hostWorktreeDiscovery, { signal: signal ?? null }),
    updateWorktreeDiscoverySettings: (settings, signal) =>
      json(HostWorktreeDiscoverySettings, Routes.hostWorktreeDiscovery, {
        method: "PUT",
        body: JSON.stringify(settings),
        signal: signal ?? null,
      }),
    libraryNativeStatus: (signal) => json(NativeSyncStatus, Routes.libraryNativeStatus, { signal: signal ?? null }),
    libraryNativeSyncRun: (signal) =>
      json(NativeSyncStatus, Routes.libraryNativeSyncRun, { method: "POST", body: "{}", signal: signal ?? null }),
    libraryNativeSyncResolve: (problemId, action, signal) =>
      json(NativeSyncStatus, Routes.libraryNativeSyncResolve, {
        method: "POST",
        body: JSON.stringify({ problemId, action }),
        signal: signal ?? null,
      }),
    libraryNativeSyncTakeEdits: (problemId, signal) =>
      json(NativeSyncStatus, Routes.libraryNativeSyncTakeEdits, {
        method: "POST",
        body: JSON.stringify({ problemId }),
        signal: signal ?? null,
      }),
    libraryNativeSyncRestore: (backupId, signal) =>
      json(NativeSyncStatus, Routes.libraryNativeSyncRestore, {
        method: "POST",
        body: JSON.stringify({ backupId }),
        signal: signal ?? null,
      }),
    libraryNativeInventory: (signal) =>
      json(NativeInventorySnapshot, Routes.libraryNativeInventory, { signal: signal ?? null }),
    libraryNativeImport: (executor, kind, name, signal, options) =>
      json(z.object({ entryId: z.string() }), Routes.libraryNativeImport, {
        method: "POST",
        body: JSON.stringify({
          executor,
          kind,
          name,
          ...(options?.targetExecutors?.length ? { targetExecutors: [...options.targetExecutors] } : {}),
        }),
        signal: signal ?? null,
      }),
    libraryNativeImportBatch: (items, signal) =>
      json(NativeImportBatchResult, Routes.libraryNativeImportBatch, {
        method: "POST",
        body: JSON.stringify({ items }),
        signal: signal ?? null,
      }),
    libraryNativeHandOver: (items, signal) =>
      json(
        z.object({
          handedOver: z.array(z.object({ entryId: z.string(), name: z.string(), homeOrigin: z.string() })),
          status: NativeSyncStatus,
        }),
        Routes.libraryNativeHandOver,
        { method: "POST", body: JSON.stringify({ items }), signal: signal ?? null },
      ),
    libraryNativeRemoveFound: (items, signal) =>
      json(z.object({ removed: z.number(), skipped: z.number() }), Routes.libraryNativeRemoveFound, {
        method: "POST",
        body: JSON.stringify({ items }),
        signal: signal ?? null,
      }),
    libraryGlobalFiles: (signal) =>
      json(z.array(GlobalAgentFileEntry), Routes.libraryGlobalFiles, { signal: signal ?? null }),
    libraryGlobalFileChange: (executor, change, signal) =>
      json(GlobalFileResult, Routes.libraryGlobalFileChange(executor), {
        method: "POST",
        body: JSON.stringify(change),
        signal: signal ?? null,
      }),
    libraryGlobalFileRead: (executor, signal) =>
      json(GlobalAgentFileContent, Routes.libraryGlobalFile(executor), { signal: signal ?? null }),
    libraryGlobalFileWrite: (executor, text, signal) =>
      json(GlobalAgentFileContent, Routes.libraryGlobalFile(executor), {
        method: "PUT",
        body: JSON.stringify({ text }),
        signal: signal ?? null,
      }),
    libraryGlobalFileWriteBlock: (executor, signal) =>
      json(GlobalAgentFileContent, Routes.libraryGlobalFileWriteBlock(executor), {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    libraryMcpHealth: (signal) => json(z.array(McpHealthReport), Routes.libraryMcpHealth, { signal: signal ?? null }),
    libraryProjectMcpPreview: (input, signal) =>
      json(ProjectMcpPreview, Routes.libraryProjectMcpPreview, {
        method: "POST",
        body: JSON.stringify(input),
        cache: "no-store",
        signal: signal ?? null,
      }),
    libraryInstructionSetPreview: (setId, signal) =>
      json(InstructionSetPreview, Routes.libraryInstructionSetPreview, {
        method: "POST",
        body: JSON.stringify({ setId }),
        cache: "no-store",
        signal: signal ?? null,
      }),
    libraryMcpCheck: (entryIds, signal) =>
      json(z.array(McpHealthReport), Routes.libraryMcpCheck, {
        method: "POST",
        body: JSON.stringify(entryIds ? { entryIds } : {}),
        signal: signal ?? null,
      }),
    libraryMcpMarket: (query, signal, options) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (options?.view) params.set("view", options.view);
      const qs = params.toString();
      return json(z.array(MarketMcpItem), qs ? `${Routes.libraryMcpMarket}?${qs}` : Routes.libraryMcpMarket, {
        signal: signal ?? null,
      });
    },
    libraryMcpMarketPage: (query, signal, options) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (options?.view) params.set("view", options.view);
      if (options?.cursor) params.set("cursor", options.cursor);
      const qs = params.toString();
      return json(MarketMcpPage, qs ? `${Routes.libraryMcpMarketPage}?${qs}` : Routes.libraryMcpMarketPage, {
        signal: signal ?? null,
      });
    },
    libraryComposioStatus: (options) => {
      const qs = options?.refresh ? "?refresh=1" : "";
      return json(ComposioStatus, `${Routes.libraryComposioStatus}${qs}`, { signal: options?.signal ?? null });
    },
    libraryComposioConnectOAuth: (input, signal) =>
      json(ComposioConnectOAuthResult, Routes.libraryComposioConnectOAuth, {
        method: "POST",
        body: JSON.stringify(input ?? {}),
        signal: signal ?? null,
      }),
    libraryComposioConnectApiKey: (input, signal) =>
      json(ComposioStatus, Routes.libraryComposioConnectApiKey, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    libraryComposioDisconnect: (input, signal) =>
      json(ComposioStatus, Routes.libraryComposioDisconnect, {
        method: "POST",
        body: JSON.stringify(input ?? {}),
        signal: signal ?? null,
      }),
    libraryComposioAppConnect: (input, signal) =>
      json(ComposioConnectAppResult, Routes.libraryComposioAppConnect, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    libraryComposioAppRefresh: (input, signal) =>
      json(ComposioStatus, Routes.libraryComposioAppRefresh, {
        method: "POST",
        body: JSON.stringify(input ?? {}),
        signal: signal ?? null,
      }),
    libraryMcpRouterStatus: (signal) =>
      json(McpRouterStatus, Routes.libraryMcpRouterStatus, { signal: signal ?? null }),
    libraryMcpRouterConnect: (signal) =>
      json(McpRouterConnectInfo, Routes.libraryMcpRouterConnect, { signal: signal ?? null }),
    libraryMcpPreinstall: (entryId, signal) =>
      json(
        z.object({
          ok: z.boolean(),
          packageSpec: z.string().nullable(),
          binPath: z.string().nullable(),
          message: z.string(),
        }),
        Routes.libraryMcpPreinstall(entryId),
        { method: "POST", body: "{}", signal: signal ?? null },
      ),
    libraryMcpOAuthStatus: (entryId, flowId, signal) =>
      json(McpLoginStatus, Routes.libraryMcpOAuthStatus(entryId, flowId), {
        signal: signal ?? null,
        cache: "no-store",
      }),
    libraryMcpOAuthCancel: (entryId, flowId) =>
      json(z.object({ cancelled: z.boolean() }), Routes.libraryMcpOAuthCancel(entryId), {
        method: "POST",
        body: JSON.stringify({ flowId }),
      }),
    libraryMcpOAuthStart: (entryId, label, signal) =>
      json(
        z.object({
          authUrl: z.string(),
          state: z.string(),
          flowId: z.string().optional(),
          expiresAt: z.number(),
          redirectUri: z.string(),
        }),
        Routes.libraryMcpOAuthStart(entryId),
        { method: "POST", body: JSON.stringify(label ? { label } : {}), signal: signal ?? null },
      ),
    libraryMcpOAuthAccounts: (entryId, signal) =>
      json(z.array(McpOAuthAccountSummary), Routes.libraryMcpOAuthAccounts(entryId), { signal: signal ?? null }),
    libraryMcpOAuthUseAccount: (entryId, accountId, signal) =>
      json(z.array(McpOAuthAccountSummary), Routes.libraryMcpOAuthUseAccount(entryId), {
        method: "POST",
        body: JSON.stringify({ accountId }),
        signal: signal ?? null,
      }),
    libraryMcpOAuthRemoveAccount: (entryId, accountId, signal) =>
      json(z.array(McpOAuthAccountSummary), Routes.libraryMcpOAuthRemoveAccount(entryId), {
        method: "POST",
        body: JSON.stringify({ accountId }),
        signal: signal ?? null,
      }),
    librarySkillsMarket: (query, signal, options) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (options?.tab) params.set("tab", options.tab);
      if (options?.page != null && options.page > 0) params.set("page", String(options.page));
      const qs = params.toString();
      return json(z.array(MarketSkillItem), qs ? `${Routes.librarySkillsMarket}?${qs}` : Routes.librarySkillsMarket, {
        signal: signal ?? null,
      });
    },
    librarySkillsMarketPreview: (input, signal) => {
      const params = new URLSearchParams({ repo: input.repo, name: input.name });
      if (input.ref) params.set("ref", input.ref);
      if (input.subpath) params.set("subpath", input.subpath);
      return json(MarketSkillPreview, `${Routes.librarySkillsMarketPreview}?${params.toString()}`, {
        signal: signal ?? null,
      });
    },
    librarySkillsProbe: (source, options) => {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : (options?.signal ?? null);
      const operationId = !isSignal ? options?.operationId : undefined;
      return json(SkillSourceProbeResult, Routes.librarySkillsProbe, {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify({ source, ...(operationId ? { operationId } : {}) }),
        signal,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      });
    },
    librarySkillsInstall: (input, signal) =>
      json(
        z.object({
          installed: z.array(z.object({ entryId: z.string(), name: z.string() })),
          skipped: z.array(z.string()),
        }),
        Routes.librarySkillsInstall,
        {
          method: "POST",
          headers: LONG_OP_HEADERS,
          body: JSON.stringify(input),
          signal: signal ?? null,
          timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
        },
      ),
    librarySkillsUpdates: (signal) => json(SkillUpdateReport, Routes.librarySkillsUpdates, { signal: signal ?? null }),
    librarySkillsUpdate: (entryId, opts) =>
      json(z.object({ updated: z.boolean(), reason: z.string().optional() }), Routes.librarySkillsUpdate, {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify({
          entryId,
          ...(opts?.replaceEdits ? { replaceEdits: true } : {}),
          ...(opts?.operationId ? { operationId: opts.operationId } : {}),
        }),
        signal: opts?.signal ?? null,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      }),
    librarySkillsRemoveGone: (signal) =>
      json(
        z.object({ removed: z.array(z.object({ entryId: z.string(), name: z.string() })) }),
        Routes.librarySkillsRemoveGone,
        { method: "POST", body: "{}", signal: signal ?? null },
      ),
    librarySkillFiles: (entryId, signal) =>
      json(SkillFileList, Routes.librarySkillFiles(entryId), { signal: signal ?? null }),
    librarySkillFileRead: (entryId, path, signal) =>
      json(SkillFileContent, `${Routes.librarySkillFile(entryId)}?path=${encodeURIComponent(path)}`, {
        signal: signal ?? null,
      }),
    librarySkillFileChange: (entryId, change, signal) =>
      json(SkillFileResult, Routes.librarySkillFileChange(entryId), {
        method: "POST",
        body: JSON.stringify(change),
        signal: signal ?? null,
      }),
    librarySkillFileWrite: (entryId, input, signal) =>
      json(SkillFileContent, Routes.librarySkillFile(entryId), {
        method: "PUT",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    librarySkillFileDelete: (entryId, path, signal) =>
      json(z.object({ ok: z.boolean() }), `${Routes.librarySkillFile(entryId)}?path=${encodeURIComponent(path)}`, {
        method: "DELETE",
        signal: signal ?? null,
      }),
    libraryProjects: (signal) => json(z.array(ProjectNativeStatus), Routes.libraryProjects, { signal: signal ?? null }),
    libraryProjectSync: (workspaceId, signal) =>
      json(ProjectNativeStatus, Routes.libraryProjectSync(workspaceId), {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    libraryProjectExport: (workspaceId, signal) =>
      json(ProjectExportBundle, Routes.libraryProjectExport(workspaceId), { signal: signal ?? null }),
    libraryProjectApply: (workspaceId, bundle, signal) =>
      json(
        z.object({ applied: z.number(), created: z.number(), status: ProjectNativeStatus }),
        Routes.libraryProjectApply(workspaceId),
        { method: "POST", body: JSON.stringify(bundle), signal: signal ?? null },
      ),
    libraryProjectImportOwn: (workspaceId, input, signal) =>
      json(ProjectImportResult, Routes.libraryProjectImportOwn(workspaceId), {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    libraryPluginChange: (change, signal) =>
      json(PluginImpact, Routes.libraryPluginChange, {
        method: "POST",
        body: JSON.stringify(change),
        headers: LONG_OP_HEADERS,
        signal: signal ?? null,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      }),
    libraryPlugins: (signal) => json(z.array(LibraryPluginEntry), Routes.libraryPlugins, { signal: signal ?? null }),
    libraryPluginsMarket: (signal) =>
      json(z.array(MarketPluginItem), Routes.libraryPluginsMarket, { signal: signal ?? null }),
    libraryPluginsProbe: (source, options) => {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : (options?.signal ?? null);
      const operationId = !isSignal ? options?.operationId : undefined;
      return json(LibraryPluginProbeResult, Routes.libraryPluginsProbe, {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify({ source, ...(operationId ? { operationId } : {}) }),
        signal,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      });
    },
    libraryPluginsInstall: (input, signal) =>
      json(
        z.object({ installed: z.array(LibraryPluginEntry), skipped: z.array(z.string()) }),
        Routes.libraryPluginsInstall,
        {
          method: "POST",
          headers: LONG_OP_HEADERS,
          body: JSON.stringify(input),
          signal: signal ?? null,
          timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
        },
      ),
    libraryPluginUpdate: (name, options) => {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : (options?.signal ?? null);
      const operationId = !isSignal ? options?.operationId : undefined;
      return json(LibraryPluginEntry, Routes.libraryPluginUpdate(name), {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify(operationId ? { operationId } : {}),
        signal,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      });
    },
    libraryPluginToggle: (name, disabled, signal) =>
      json(LibraryPluginEntry, Routes.libraryPluginToggle(name), {
        method: "POST",
        body: JSON.stringify({ disabled }),
        signal: signal ?? null,
      }),
    libraryPluginRemove: (name, signal) =>
      json(z.object({ removedEntries: z.number() }), Routes.libraryPluginRemove(name), {
        method: "DELETE",
        signal: signal ?? null,
      }),
    libraryPackageExport: (entryId, outDir, options) => {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : (options?.signal ?? null);
      const bundleDependencies = !isSignal ? options?.bundleDependencies : undefined;
      return json(
        z.object({ path: z.string(), digest: z.string(), files: z.array(z.string()).default([]) }),
        Routes.libraryPackageExport(entryId),
        {
          method: "POST",
          body: JSON.stringify({
            outDir,
            ...(bundleDependencies !== undefined ? { bundleDependencies } : {}),
          }),
          signal,
        },
      );
    },
    libraryPackageExportCatalog: (input, signal) =>
      json(z.object({ path: z.string(), digest: z.string() }), Routes.libraryPackageExportCatalog, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    libraryPackageImport: (dirPath, signal) =>
      json(
        z.object({ entryId: z.string(), kind: z.enum(["skill", "profile", "suite"]), name: z.string() }),
        Routes.libraryPackageImport,
        { method: "POST", body: JSON.stringify({ dirPath }), signal: signal ?? null },
      ),
    libraryPackagesProbe: (source, options) => {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : (options?.signal ?? null);
      const kinds = !isSignal ? options?.kinds : undefined;
      const operationId = !isSignal ? options?.operationId : undefined;
      return json(PackageSourceProbeResult, Routes.libraryPackagesProbe, {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify({
          source,
          ...(kinds?.length ? { kinds } : {}),
          ...(operationId ? { operationId } : {}),
        }),
        signal,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      });
    },
    libraryPackagesInstall: (input, signal) =>
      json(PackageSourceInstallResult, Routes.libraryPackagesInstall, {
        method: "POST",
        headers: LONG_OP_HEADERS,
        body: JSON.stringify(input),
        signal: signal ?? null,
        timeoutMs: LIBRARY_CLONE_TIMEOUT_MS,
      }),
    libraryHookTest: (entryId, workspaceId, signal) =>
      json(HookTestResult, Routes.libraryHookTest(entryId), {
        method: "POST",
        body: JSON.stringify(workspaceId ? { workspaceId } : {}),
        signal: signal ?? null,
      }),
    libraryAgentFilesPreviewBlock: (workspaceId, input, signal) =>
      json(
        z.object({
          version: z.string().regex(/^sha256:[0-9a-f]{64}$/),
          preview: EffectiveLibraryPreview,
          local: z.boolean(),
        }),
        `${Routes.libraryAgentFilesWriteBlock(workspaceId)}?${new URLSearchParams(input).toString()}`,
        { signal: signal ?? null, cache: "no-store" },
      ),
    libraryAgentFilesWriteBlock: (workspaceId, input, signal) =>
      json(
        z.object({ path: z.string(), existed: z.boolean(), excluded: z.boolean(), bytes: z.number() }),
        Routes.libraryAgentFilesWriteBlock(workspaceId),
        { method: "POST", body: JSON.stringify(input), signal: signal ?? null },
      ),
    workspaceLocate: (path, options) => {
      const signal = options instanceof AbortSignal ? options : options?.signal;
      return json(WorkspaceLocateResult, `${Routes.workspaceLocate}?path=${encodeURIComponent(path)}`, {
        signal: signal ?? null,
      });
    },
    listDirectories: (path, opts) => {
      const qs = new URLSearchParams();
      if (path) qs.set("path", path);
      if (opts?.showHidden) qs.set("showHidden", "1");
      const query = qs.toString();
      return json(HostDirectoryListing, query ? `${Routes.hostDirs}?${query}` : Routes.hostDirs, {
        signal: opts?.signal ?? null,
      });
    },
    fsScan: (path, opts) =>
      json(HostFsScanResult, Routes.hostFsScan, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path,
          ...(opts?.maxDepth ? { maxDepth: opts.maxDepth } : {}),
          ...(opts?.includeHidden !== undefined ? { includeHidden: opts.includeHidden } : {}),
        }),
        signal: opts?.signal ?? null,
      }),
    githubRepos: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.query) qs.set("query", opts.query);
      if (opts?.limit) qs.set("limit", String(opts.limit));
      const q = qs.toString();
      return json(GitHubRepoListResult, q ? `${Routes.githubRepos}?${q}` : Routes.githubRepos, {
        signal: opts?.signal ?? null,
      });
    },
    gitCloneStatus: (signal) =>
      json(z.object({ operations: z.array(GitCloneProgressEvent) }), Routes.gitCloneStatus, {
        signal: signal ?? null,
      }),
    cancelGitClone: (input, signal) =>
      json(z.object({ cancelled: z.boolean() }), Routes.gitCloneCancel, {
        method: "POST",
        body: JSON.stringify({
          ...(input.operationId ? { operationId: input.operationId } : {}),
          ...(input.commandId ? { commandId: input.commandId } : {}),
        }),
        signal: signal ?? null,
      }),
    workspaceWorktrees: (ws, signal) =>
      json(z.array(WorktreeEntry), Routes.workspaceWorktrees(ws), { signal: signal ?? null }),
    worktreeDiscovery: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.projectId) qs.set("projectId", opts.projectId);
      if (opts?.refresh) qs.set("refresh", "1");
      const q = qs.toString();
      const url = q ? `${Routes.worktreeDiscovery}?${q}` : Routes.worktreeDiscovery;
      return opts?.refresh
        ? json(WorktreeDiscoverySnapshot, url, { signal: opts?.signal ?? null })
        : jsonConditional(WorktreeDiscoverySnapshot, url, { signal: opts?.signal ?? null });
    },
    worktreeBootstrap: (ws, signal) =>
      json(WorktreeBootstrapDiscovery, Routes.workspaceBootstrap(ws), { signal: signal ?? null }),
    gitBranches: (ws, signal) => json(GitBranchListResult, Routes.workspaceGitBranches(ws), { signal: signal ?? null }),
    gitPrStatus: (ws, opts) => {
      const url = opts?.refresh ? `${Routes.workspaceGitPrStatus(ws)}?refresh=1` : Routes.workspaceGitPrStatus(ws);
      return json(GitPrStatusResult, url, { signal: opts?.signal ?? null });
    },
    worktreeDiff: (baseWs, targetWs, opts) => {
      const qs = new URLSearchParams({ base: baseWs, target: targetWs });
      if (opts?.mode) qs.set("mode", opts.mode);
      if (opts?.stat) qs.set("statOnly", "1");
      if (opts?.includeFirstPatch) qs.set("includeFirstPatch", "1");
      if (opts?.path) qs.set("path", opts.path);
      return json(WorktreeDiffResult, `${Routes.worktreeDiff}?${qs.toString()}`, { signal: opts?.signal ?? null });
    },
    worktreeCheckConflicts: (sourceWorkspaceId, targetWorkspaceId, signal) =>
      json(WorktreeConflictReport, Routes.worktreeCheckConflicts, {
        method: "POST",
        body: JSON.stringify({ sourceWorkspaceId, targetWorkspaceId }),
        signal: signal ?? null,
      }),
    listAllTerminals: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.running) qs.set("running", "1");
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(z.array(TerminalInfo), `${Routes.allTerminals}${suffix}`, { signal: opts?.signal ?? null });
    },
    listTerminals: (ws, signal) => json(z.array(TerminalInfo), Routes.terminals(ws), { signal: signal ?? null }),
    getTerminal: (id, signal) => json(TerminalInfo, Routes.terminal(id), { signal: signal ?? null }),
    renameTerminal: (id, patch, signal) =>
      json(TerminalInfo, Routes.terminal(id), {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: signal ?? null,
      }),
    restartTerminal: (id, opts = {}, signal) =>
      json(TerminalInfo, Routes.terminalRestart(id), {
        method: "POST",
        body: JSON.stringify(opts),
        signal: signal ?? null,
      }),
    async signalTerminal(id, signalName, signal) {
      await request(Routes.terminalSignal(id), {
        method: "POST",
        body: JSON.stringify({ signal: signalName }),
        signal: signal ?? null,
      });
    },
    terminalBuffer: (id, opts) => {
      const qs = new URLSearchParams();
      if (opts?.tailLines != null) qs.set("tailLines", String(opts.tailLines));
      if (opts?.stripAnsi) qs.set("stripAnsi", "1");
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(TerminalBuffer, `${Routes.terminalBuffer(id)}${suffix}`, { signal: opts?.signal ?? null });
    },
    async discoverDevServers(ws, signal) {
      const res = await json(z.object({ servers: z.array(BrowserDiscoveredServer) }), Routes.workspaceDevServers(ws), {
        signal: signal ?? null,
      });
      return res.servers;
    },
    agentContext: (id, signal) => json(AgentContextView, Routes.agentContext(id), { signal: signal ?? null }),
    agentContextDetail: (id, signal) =>
      json(AgentContextDetail, Routes.agentContextDetail(id), { signal: signal ?? null }),
    warmAgent: async (id, signal) => {
      try {
        const res = await request(Routes.agentWarm(id), { method: "POST", body: "{}", signal: signal ?? null });
        void res.body?.cancel();
      } catch {
        /* Best-effort speculative prewarm; never surface network/404 errors to callers. */
      }
    },
    readAgentContextBundle: (agentId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.upToTurnId) qs.set("upToTurnId", opts.upToTurnId);
      if (opts?.preset) qs.set("preset", opts.preset);
      if (opts?.targetExecutor) qs.set("targetExecutor", opts.targetExecutor);
      if (opts?.targetModel) qs.set("targetModel", opts.targetModel);
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(CarriedContextBundle, `/api/agents/${encodeURIComponent(agentId)}/context-bundle${suffix}`, {
        signal: opts?.signal ?? null,
      });
    },
    graphTree: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.root) qs.set("root", opts.root);
      if (opts?.depth != null) qs.set("depth", String(opts.depth));
      if (opts?.includeArchived) qs.set("includeArchived", "1");
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(GraphTreeNodeSchema, `${Routes.graphTree}${suffix}`, { signal: opts?.signal ?? null });
    },
    graphDag: (cordId, signal) => json(GraphDag, Routes.graphDag(cordId), { signal: signal ?? null }),
    graphLineage: (id, signal) => json(GraphLineage, Routes.graphLineage(id), { signal: signal ?? null }),
    graphImpact: (targetKind, targetId, signal) => {
      const qs = new URLSearchParams({ targetKind, targetId });
      return json(GraphImpact, `${Routes.graphImpact}?${qs.toString()}`, { signal: signal ?? null });
    },
    listReports: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.reportId) qs.set("reportId", opts.reportId);
      if (opts?.agentId) qs.set("agentId", opts.agentId);
      if (opts?.assignmentId) qs.set("assignmentId", opts.assignmentId);
      if (opts?.coordinationId) qs.set("coordinationId", opts.coordinationId);
      if (opts?.recursive) qs.set("recursive", "1");
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(z.array(AgentReport), `${Routes.orchestrationReports}${suffix}`, { signal: opts?.signal ?? null });
    },
    listCrossQuestions: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.agentId) qs.set("agentId", opts.agentId);
      if (opts?.coordinationId) qs.set("coordinationId", opts.coordinationId);
      if (opts?.status) qs.set("status", opts.status);
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(z.array(CrossAgentQuestion), `${Routes.orchestrationQuestions}${suffix}`, {
        signal: opts?.signal ?? null,
      });
    },
    searchAgents: (query, opts) => {
      const qs = new URLSearchParams({ q: query });
      if (opts?.workspaceId) qs.set("workspaceId", opts.workspaceId);
      if (opts?.projectId) qs.set("projectId", opts.projectId);
      if (opts?.state) qs.set("state", opts.state);
      if (opts?.attention) qs.set("attention", opts.attention);
      if (opts?.executor) qs.set("executor", opts.executor);
      if (opts?.limit != null) qs.set("limit", String(opts.limit));
      if (opts?.includeArchived !== undefined) qs.set("includeArchived", opts.includeArchived ? "1" : "0");
      if (opts?.includeMessages !== undefined) qs.set("includeMessages", opts.includeMessages ? "1" : "0");
      return json(z.array(AgentSearchHit), `${Routes.searchAgents}?${qs.toString()}`, { signal: opts?.signal ?? null });
    },
    searchConversation: async (agentId, query, opts) => {
      const qs = new URLSearchParams({ q: query });
      if (opts?.scope) qs.set("scope", opts.scope);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const res = await json(ConversationSearchResponse, `${Routes.agentSearch(agentId)}?${qs.toString()}`, {
        signal: opts?.signal ?? null,
      });
      if (res.agentId !== agentId) throw new Error("Host conversation search agentId does not match");
      return res;
    },
    agentById: (agentId, signal) => json(Agent, Routes.agentById(agentId), { signal: signal ?? null }),
    schedulingRecommend: (input, signal) =>
      json(SchedulingRecommendation, Routes.schedulingRecommend, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    async getReceipt(id, signal) {
      try {
        const receipt = await json(Receipt, HostAccessRoutes.receipt(id), { signal: signal ?? null });
        if (receipt.commandId !== id) throw new Error("Host receipt commandId does not match");
        return receipt;
      } catch (error) {
        if (error instanceof HostRequestError && error.status === 404 && error.code === "receipt_not_found")
          return null;
        throw error;
      }
    },
    listHostExtensions: (signal) => json(z.array(HostExtensionInfo), HostExtensionsRoute, { signal: signal ?? null }),
    getSystemDoctor: (opts) => {
      const isSignal = opts !== undefined && "aborted" in opts;
      const signal = isSignal ? opts : opts?.signal;
      const fresh = !isSignal && Boolean(opts?.fresh);
      const url = fresh ? `${SystemDoctorRoutes.doctor}?fresh=1` : SystemDoctorRoutes.doctor;
      return json(SystemDoctorReport, url, operator(signal));
    },
    installManagedRuntime: (input, signal) =>
      json(RuntimeInstallResult, SystemDoctorRoutes.installRuntime, {
        ...operator(signal, "POST", input),
        timeoutMs: 300_000,
      }),
    getCliInstallStatus: (signal) => json(CliInstallStatus, SystemDoctorRoutes.cliStatus, operator(signal)),
    installCliToPath: (input, signal) =>
      json(CliInstallActionResult, SystemDoctorRoutes.cliInstall, operator(signal, "POST", input ?? {})),
    uninstallCliFromPath: (signal) =>
      json(CliInstallActionResult, SystemDoctorRoutes.cliUninstall, operator(signal, "POST", {})),
    getRemoteAccess: (signal, options) =>
      json(
        RemoteAccessStatus,
        options?.fresh ? `${ConnectivityRoutes.remoteAccess}?fresh=1` : ConnectivityRoutes.remoteAccess,
        operator(signal),
      ),
    getCloudAccount: (signal) => json(CloudBindingStatus, CloudAccountRoutes.status, operator(signal)),
    getCloudAccountProviders: (signal) => json(CloudProvidersDiscovery, CloudAccountRoutes.providers, operator(signal)),
    bindCloudAccount: (input, signal) =>
      json(CloudBindingStatus, CloudAccountRoutes.bind, operator(signal, "POST", input)),
    unbindCloudAccount: (input, signal) =>
      json(CloudBindingStatus, CloudAccountRoutes.unbind, operator(signal, "POST", input ?? {})),
    ...(operatorAvailable &&
      !options.device && {
        localCloudAccess: (input: CloudLocalSessionRequest, signal?: AbortSignal) =>
          json(CloudLocalAccess.nullable(), CloudAccountRoutes.localAccess, operator(signal, "POST", input)),
      }),
    refreshCloudAccount: (signal) => json(CloudBindingStatus, CloudAccountRoutes.refresh, operator(signal, "POST", {})),
    listCloudAccountHosts: async (signal) => {
      const payload = await json(
        z.object({ hosts: z.array(CloudHostDirectoryEntry) }),
        CloudAccountRoutes.hosts,
        operator(signal),
      );
      return payload.hosts;
    },
    setCloudMeshOptIn: (meshOptIn, signal) =>
      json(
        z.object({ ok: z.boolean(), hostId: z.string(), meshOptIn: z.boolean() }),
        CloudAccountRoutes.mesh,
        operator(signal, "POST", { meshOptIn }),
      ),
    syncCloudMeshPeers: (signal) =>
      json(CloudMeshSyncResult, CloudAccountRoutes.meshSync, operator(signal, "POST", {})),
    startCloudDeviceAuth: (signal) =>
      json(CloudDeviceFlowStart, CloudAccountRoutes.deviceStart, operator(signal, "POST", {})),
    pollCloudDeviceAuth: (deviceCode, signal) =>
      json(
        z.object({ poll: CloudDeviceFlowPollResult, status: CloudBindingStatus }),
        CloudAccountRoutes.devicePoll,
        operator(signal, "POST", { deviceCode }),
      ),
    updateRemoteAccess: (patch, signal) =>
      json(RemoteAccessStatus, ConnectivityRoutes.remoteAccess, operator(signal, "PUT", patch)),
    provisionRelay: (input, signal) =>
      json(RemoteAccessStatus, ConnectivityRoutes.relayProvision, {
        ...operator(signal, "POST", input),
        timeoutMs: 20_000,
      }),
    enableTailscaleServe: (input, signal) =>
      json(RemoteAccessStatus, ConnectivityRoutes.tailscaleServe, {
        ...operator(signal, "POST", input ?? {}),
        timeoutMs: 20_000,
      }),
    registerPushToken: (reg, signal) =>
      json(OkResponse, ConnectivityRoutes.pushToken, {
        method: "POST",
        body: JSON.stringify(reg),
        signal: signal ?? null,
      }),
    async unregisterPushToken(token, signal) {
      const res = await request(`${ConnectivityRoutes.pushToken}?token=${encodeURIComponent(token)}`, {
        method: "DELETE",
        body: JSON.stringify({ token }),
        signal: signal ?? null,
      });
      if (res.status === 204) return { ok: true };
      return OkResponse.parse(await measureBody(res, res.json()));
    },
    listNotifications: (opts, signal) => {
      const params = new URLSearchParams();
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      if (opts?.unreadOnly) params.set("unreadOnly", "1");
      if (opts?.includeDismissed) params.set("includeDismissed", "1");
      const qs = params.toString();
      return jsonConditional(NotificationListResponse, `${NotificationRoutes.notifications}${qs ? `?${qs}` : ""}`, {
        signal: signal ?? null,
      });
    },
    markNotificationRead: (id, signal) =>
      json(
        z.object({ ok: z.boolean(), notification: NotificationRecord.nullable() }),
        NotificationRoutes.notificationRead(id),
        { method: "POST", body: "{}", signal: signal ?? null },
      ),
    markAllNotificationsRead: (input, signal) =>
      json(
        z.object({ ok: z.boolean(), updated: z.number().int().nonnegative() }),
        NotificationRoutes.notificationsReadAll,
        {
          method: "POST",
          body: JSON.stringify(input ?? {}),
          signal: signal ?? null,
        },
      ),
    dismissNotification: (id, signal) =>
      json(
        z.object({ ok: z.boolean(), notification: NotificationRecord.nullable() }),
        NotificationRoutes.notificationDismiss(id),
        { method: "POST", body: "{}", signal: signal ?? null },
      ),
    clearNotifications: (input, signal) =>
      json(
        z.object({ ok: z.boolean(), cleared: z.number().int().nonnegative(), ids: z.array(z.string()) }),
        NotificationRoutes.notificationsClear,
        {
          method: "POST",
          body: JSON.stringify(input ?? {}),
          signal: signal ?? null,
        },
      ),
    async getReadAnchor(agentId, signal) {
      try {
        return await json(ReadAnchorResponse, ConnectivityRoutes.readAnchor(agentId), { signal: signal ?? null });
      } catch (err) {
        if (err instanceof HostRequestError && err.status === 404) return null;
        throw err;
      }
    },
    saveReadAnchor: (agentId, lastReadTurnId, signal) =>
      json(ReadAnchor, ConnectivityRoutes.readAnchor(agentId), {
        method: "PUT",
        body: JSON.stringify({ lastReadTurnId }),
        signal: signal ?? null,
      }),
    getRecentTabs: (signal) =>
      jsonConditional(RecentTabsResponse, ConnectivityRoutes.recentTabs, { signal: signal ?? null }),
    saveRecentTabs: (tabs, signal) =>
      json(RecentTabsResponse, ConnectivityRoutes.recentTabs, {
        method: "PUT",
        body: JSON.stringify({ tabs }),
        signal: signal ?? null,
      }),
    getStepUpStatus: (signal) => json(StepUpStatus, ConnectivityRoutes.stepUpStatus, { signal: signal ?? null }),
    startStepUp: (signal) =>
      json(StepUpStartResult, ConnectivityRoutes.stepUpStart, {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    verifyStepUp: (input, signal) =>
      json(StepUpStatus, ConnectivityRoutes.stepUpVerify, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      }),
    ...(operatorAvailable && {
      listPendingStepUpChallenges: (signal) =>
        json(z.array(StepUpPendingChallenge), ConnectivityRoutes.stepUpPending, operator(signal)),
    }),
    logoutBrowser: (signal) =>
      json(z.object({ ok: z.boolean(), revoked: z.boolean() }), ConnectivityRoutes.browserLogout, {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    ...((operatorAvailable || browserStepUpCapable) && {
      listBrowserSessions: (signal) =>
        json(z.array(BrowserSessionSummary), ConnectivityRoutes.browserSessions, operator(signal)),
      revokeBrowserSession: (id, signal) =>
        json(OkResponse, ConnectivityRoutes.browserSession(id), operator(signal, "DELETE")),
    }),
    listAgentCheckpoints: (agentId, signal, range) => {
      const path = CheckpointRoutes.agentCheckpoints(agentId);
      return json(z.array(TurnCheckpoint), range ? `${path}?fromTurn=${range.fromTurn}&toTurn=${range.toTurn}` : path, {
        signal: signal ?? null,
      });
    },
    revertTurnCheckpoint: (checkpointId, input, signal) =>
      json(CheckpointRevertResult, CheckpointRoutes.revertCheckpoint(checkpointId), {
        method: "POST",
        body: JSON.stringify(input ?? {}),
        signal: signal ?? null,
      }),
    getVoiceStatus,
    previewVoiceDictation: async (input, signal) =>
      (
        await json(z.object({ text: z.string() }), VoiceRoutes.preview, {
          ...voiceOperator(signal, "POST", { ...input, pcm: bytesToBase64(input.pcm) }),
          retry: false,
          timeoutMs: 30_000,
        })
      ).text,
    prepareVoiceDictation: async (signal) =>
      (await json(OkResponse, VoiceRoutes.prepare, operator(signal, "POST", {}))).ok,
    updateVoiceConfig: async (patch, signal) => {
      // Old Hosts strip unknown alias fields. Check support before writing, including
      // for SDK callers that have not loaded the settings page.
      if (patch.terms && requiresExtendedVocabulary(patch.terms) && !extendedVocabulary) {
        if (!(await getVoiceStatus(signal)).extendedVocabulary) {
          throw new HostRequestError(
            409,
            "voice_vocabulary_upgrade_required",
            "Update the Host to use this vocabulary",
          );
        }
      }
      return json(VoiceConfigResponse, VoiceRoutes.config, voiceOperator(signal, "PUT", patch));
    },
    installVoiceRuntime: (mirror, signal, opts) =>
      json(SherpaRuntimeStatus, VoiceRoutes.installRuntime, {
        ...operator(signal, "POST", {
          ...(mirror ? { mirror } : {}),
          ...(opts?.background ? { background: true } : {}),
        }),
        timeoutMs: opts?.background ? 30_000 : 300_000,
      }),
    downloadVoiceModel: async (id, mirror, signal, opts) => {
      const schema = z.union([
        LocalSttModelStatus,
        z.object({ model: LocalSttModelStatus }).transform((res) => res.model),
        LocalVoiceStatus.transform((status) => {
          const found = status.models.find((m) => m.id === id);
          if (!found) throw new Error(`Voice model ${id} missing from status response`);
          return found;
        }),
      ]);
      return json(schema, VoiceRoutes.downloadModel(id), {
        ...operator(signal, "POST", {
          ...(mirror ? { mirror } : {}),
          ...(opts?.background ? { background: true } : {}),
        }),
        timeoutMs: opts?.background ? 30_000 : 600_000,
      });
    },
    async deleteVoiceModel(id, signal) {
      const res = await request(VoiceRoutes.deleteModel(id), operator(signal, "DELETE"));
      if (res.status === 204) return { ok: true };
      const parsed = OkResponse.safeParse(await measureBody(res, res.json()));
      return parsed.success ? parsed.data : { ok: true };
    },
    downloadTtsModel: async (id, mirror, signal, opts) => {
      const schema = z.union([
        LocalTtsModelStatus,
        z.object({ model: LocalTtsModelStatus }).transform((res) => res.model),
        LocalVoiceStatus.transform((status) => {
          const found = status.ttsModels.find((m) => m.id === id);
          if (!found) throw new Error(`TTS model ${id} missing from status response`);
          return found;
        }),
      ]);
      return json(schema, VoiceRoutes.downloadTtsModel(id), {
        ...operator(signal, "POST", {
          ...(mirror ? { mirror } : {}),
          ...(opts?.background ? { background: true } : {}),
        }),
        timeoutMs: opts?.background ? 30_000 : id === QWEN_TTS_MODEL_ID ? 3_600_000 : 600_000,
      });
    },
    async deleteTtsModel(id, signal) {
      const res = await request(VoiceRoutes.deleteTtsModel(id), operator(signal, "DELETE"));
      if (res.status === 204) return { ok: true };
      const parsed = OkResponse.safeParse(await measureBody(res, res.json()));
      return parsed.success ? parsed.data : { ok: true };
    },
    transcribeVoiceAudio: (input, signal) => {
      if ("audioBlob" in input && input.audioBlob instanceof Blob && typeof FormData !== "undefined") {
        const form = new FormData();
        const mime = input.mime || input.audioBlob.type || "audio/wav";
        const fileName = input.fileName || "recording.wav";
        const uploadBlob =
          input.audioBlob.type === mime ? input.audioBlob : new Blob([input.audioBlob], { type: mime });
        form.append("file", uploadBlob, fileName);
        if (input.language) form.append("language", input.language);
        return json(VoiceTranscribeResult, VoiceRoutes.transcribe, {
          ...voiceOperator(signal),
          method: "POST",
          body: form,
          timeoutMs: 120_000,
        });
      }
      return json(VoiceTranscribeResult, VoiceRoutes.transcribe, {
        ...voiceOperator(signal, "POST", input),
        timeoutMs: 120_000,
      });
    },
    async streamQwenSpeech(input, signal) {
      const res = await request(VoiceRoutes.synthesize, {
        ...operator(signal, "POST", input),
        headers: { accept: QWEN_PCM_TYPE },
        timeoutMs: 185_000,
      });
      if (!res.body || res.headers.get("content-type")?.toLowerCase() !== QWEN_PCM_TYPE.toLowerCase()) {
        await res.body?.cancel();
        throw new Error("The Host did not return a Qwen PCM stream.");
      }
      return res.body;
    },
    async synthesizeVoiceSpeech(input, signal, playback) {
      const res = await request(VoiceRoutes.synthesize, {
        ...operator(signal, "POST", input),
        ...(playback?.preferCompact && options.getRouteKind?.() === "relay"
          ? { headers: { accept: RELAY_SPEECH_ACCEPT } }
          : {}),
        timeoutMs:
          input.modelId === QWEN_TTS_MODEL_ID || (!input.modelId && input.provider !== "edge_neural")
            ? 185_000
            : 65_000,
      });
      const mime = res.headers.get("content-type")?.split(";", 1)[0]?.trim() || "audio/mpeg";
      const provider = res.headers.get("x-ramulus-tts-provider") || input.provider || "edge_neural";
      const voice = res.headers.get("x-ramulus-tts-voice") || input.voice || "";
      const blob = await measureBody(res, res.blob());
      return { blob, mime, provider, voice };
    },
    getUsageSummary: (query, signal) => {
      let url: string = UsageRoutes.summary;
      if (typeof query === "string") {
        url = `${UsageRoutes.summary}?range=${encodeURIComponent(query)}`;
      } else if (query && typeof query === "object") {
        const qs = new URLSearchParams();
        if (query.range) qs.set("range", query.range);
        if (query.source) qs.set("source", query.source);
        if (typeof query.tzOffsetMinutes === "number" && Number.isFinite(query.tzOffsetMinutes)) {
          qs.set("tzOffset", String(Math.trunc(query.tzOffsetMinutes)));
        }
        if (query.refresh) qs.set("refresh", "1");
        const encoded = qs.toString();
        if (encoded) url = `${UsageRoutes.summary}?${encoded}`;
      }
      return json(UsageSummaryReport, url, operator(signal));
    },
    getUsageQuotas: (signal) => json(z.array(UsageExecutorQuota), UsageRoutes.quotas, operator(signal)),
    updateUsageBudget: (config, signal) =>
      json(UsageBudgetResponse, UsageRoutes.budget, operator(signal, "PUT", config)),
    previewChats: (input, signal) =>
      json(ChatImportReview, DataPortabilityRoutes.previewChats, {
        ...operator(signal, "POST", input),
        timeoutMs: 120000,
      }),
    previewBackup: (input, signal) =>
      json(BackupReview, DataPortabilityRoutes.previewBackup, {
        ...operator(signal, "POST", input),
        timeoutMs: 120000,
      }),
    restoreReviewed: (input, version, signal) =>
      json(BackupRestoreResult, DataPortabilityRoutes.restoreReviewed, {
        ...operator(signal, "POST", { ...input, version }),
        timeoutMs: 120000,
      }),
    importChats: (input, signal) =>
      json(ChatImportResult, DataPortabilityRoutes.importChats, {
        ...operator(signal, "POST", input),
        timeoutMs: 120_000,
      }),
    exportBackup: (input, signal) =>
      json(BackupExportResult, DataPortabilityRoutes.exportBackup, {
        ...operator(signal, "POST", input),
        timeoutMs: 120_000,
      }),
    restoreBackup: (input, signal) =>
      json(BackupRestoreResult, DataPortabilityRoutes.restoreBackup, {
        ...operator(signal, "POST", input),
        timeoutMs: 120_000,
      }),
    getBackupSchedule: (signal) =>
      json(BackupScheduleConfigResponse, DataPortabilityRoutes.backupSchedule, operator(signal)),
    updateBackupSchedule: (patch, signal) =>
      json(BackupScheduleConfigResponse, DataPortabilityRoutes.backupSchedule, operator(signal, "PUT", patch)),
    runBackupSchedule: (signal) =>
      json(BackupScheduleRunResultResponse, DataPortabilityRoutes.runBackupSchedule, {
        ...operator(signal, "POST", {}),
        timeoutMs: 120_000,
      }),
    computer: createComputerClient({
      baseUrl: base,
      getBaseUrl: () => base,
      request,
      ...(options.getRouteKind ? { getRouteKind: options.getRouteKind } : {}),
      ...(options.onRouteChange ? { onRouteChange: options.onRouteChange } : {}),
      ...(options.getDirectBaseUrl ? { getDirectBaseUrl: options.getDirectBaseUrl } : {}),
      ...(options.getLanSocketOrigin ? { getLanSocketOrigin: options.getLanSocketOrigin } : {}),
    }),
    browser: createBrowserClient({
      baseUrl: base,
      getBaseUrl: () => base,
      request,
      ...(options.getRouteKind ? { getRouteKind: options.getRouteKind } : {}),
      ...(options.isRelayMetered ? { isRelayMetered: options.isRelayMetered } : {}),
      ...(options.onRouteChange ? { onRouteChange: options.onRouteChange } : {}),
      ...(options.getDirectBaseUrl ? { getDirectBaseUrl: options.getDirectBaseUrl } : {}),
      ...(options.getLanSocketOrigin ? { getLanSocketOrigin: options.getLanSocketOrigin } : {}),
    }),
    ...(adminAvailable && {
      agentSoftware: {
        list: (signal) => json(z.array(AgentSoftwareStatus), AgentSoftwareRoutes.list, operator(signal)),
        checkAll: (signal) =>
          json(z.array(AgentSoftwareStatus), AgentSoftwareRoutes.checkAll, operator(signal, "POST", {})),
        updateAll: async (signal) => {
          const parsed = await json(UpdateAllResponse, AgentSoftwareRoutes.updateAll, operator(signal, "POST", {}));
          return {
            started: parsed.started as AgentSoftwareExecutor[],
            queued: parsed.queued as AgentSoftwareExecutor[],
            skipped: parsed.skipped as AgentSoftwareExecutor[],
          };
        },
        request: (executor, operation, signal) =>
          json(AgentSoftwareStatus, AgentSoftwareRoutes.request(executor), operator(signal, "POST", operation)),
      },
      customAgents: {
        list: async (signal) => {
          const parsed = await json(
            z.object({ agents: z.array(CustomAcpAgent) }),
            CustomAcpRoutes.list,
            operator(signal),
          );
          return parsed.agents;
        },
        create: async (input) => {
          const parsed = await json(
            z.object({ agent: CustomAcpAgent }),
            CustomAcpRoutes.list,
            operator(undefined, "POST", input),
          );
          return parsed.agent;
        },
        update: async (id, input) => {
          const parsed = await json(
            z.object({ agent: CustomAcpAgent }),
            CustomAcpRoutes.item(id),
            operator(undefined, "PUT", input),
          );
          return parsed.agent;
        },
        async remove(id) {
          await request(CustomAcpRoutes.item(id), operator(undefined, "DELETE"));
        },
        test: (input, signal) => json(CustomAcpProbeResult, CustomAcpRoutes.test, operator(signal, "POST", input)),
      },
      acpRegistry: {
        catalog: (opts = {}) => {
          const params = new URLSearchParams();
          if (opts.refresh) params.set("refresh", "1");
          if (opts.query?.trim()) params.set("q", opts.query.trim());
          const qs = params.toString();
          return json(
            AcpRegistryCatalogResponse,
            qs ? `${CustomAcpRoutes.registry}?${qs}` : CustomAcpRoutes.registry,
            operator(opts.signal),
          );
        },
        install: (input, signal) =>
          json(
            z.object({ agent: CustomAcpAgent, updated: z.boolean() }),
            CustomAcpRoutes.registryInstall,
            operator(signal, "POST", input),
          ),
      },
      agentAuth: {
        pending: (executor, profile, signal) =>
          json(
            z.object({ pending: PendingSignIn.nullable() }),
            `${AuthSessionRoutes.pending}?${new URLSearchParams({ executor, ...(profile ? { profile } : {}) })}`,
            operator(signal),
          ),
        start: (input, signal) => json(AuthSessionView, AuthSessionRoutes.create, operator(signal, "POST", input)),
        get: (id, signal) => json(AuthSessionView, AuthSessionRoutes.get(id), operator(signal)),
        async *events(id, signal) {
          const stream = await openStream(AuthSessionRoutes.events(id), signal, operator(signal));
          for await (const m of readSse(stream, signal, {
            readTimeoutMs:
              options.getRouteKind?.() === "relay" ? RELAY_SSE_ACTIVITY_TIMEOUT_MS : SSE_ACTIVITY_TIMEOUT_MS,
          })) {
            if (m.event === "auth") {
              const parsed = AuthSessionEvent.safeParse(JSON.parse(m.data));
              if (parsed.success) yield parsed.data;
            }
          }
        },
        async input(id, data) {
          await request(AuthSessionRoutes.input(id), operator(undefined, "POST", { data }));
        },
        async resize(id, size) {
          await request(AuthSessionRoutes.resize(id), operator(undefined, "POST", size));
        },
        callbackRelay: (id, callbackUrl) =>
          json(
            CallbackRelayResponse,
            AuthSessionRoutes.callbackRelay(id),
            operator(undefined, "POST", { callbackUrl }),
          ),
        cancel: (id) => json(AuthSessionView, AuthSessionRoutes.cancel(id), operator(undefined, "POST", {})),
        switchAccount: async (executor, input) => {
          const payload: {
            accountId: string;
            provider?: string | null;
            workspaceAccountId?: string | null;
            profileId?: string | null;
          } = { accountId: input.accountId };
          if (input.provider !== undefined) payload.provider = input.provider;
          if (input.workspaceAccountId !== undefined) payload.workspaceAccountId = input.workspaceAccountId;
          if (input.profileId !== undefined) payload.profileId = input.profileId;
          const res = await json(
            AccountActionResponse,
            AccountVaultRoutes.executorAccountSwitch(executor),
            operator(undefined, "POST", payload),
          );
          return {
            ok: res.ok,
            ...(res.executor ? { executor: res.executor } : {}),
            ...(res.readback ? { readback: res.readback } : {}),
          };
        },
        logout: async (executor, provider, accountId, profileId) => {
          const payload: { provider?: string; accountId?: string; profileId?: string } = {};
          if (provider) payload.provider = provider;
          if (accountId) payload.accountId = accountId;
          if (profileId) payload.profileId = profileId;
          const res = await json(
            AccountActionResponse,
            AccountVaultRoutes.executorAccountLogout(executor),
            operator(undefined, "POST", payload),
          );
          return {
            ok: res.ok,
            ...(res.executor ? { executor: res.executor } : {}),
            ...(res.readback ? { readback: res.readback } : {}),
          };
        },
      },
      vault: {
        status: (signal) => json(VaultStatus, AccountVaultRoutes.vaultStatus, operator(signal)),
        list: (signal) => json(z.array(HostCredential), AccountVaultRoutes.vaultCredentials, operator(signal)),
        create: (input) =>
          json(HostCredential, AccountVaultRoutes.vaultCredentials, operator(undefined, "POST", input)),
        update: (id, input) =>
          json(HostCredential, AccountVaultRoutes.vaultCredential(id), operator(undefined, "PUT", input)),
        async remove(id, options) {
          const path = options?.force
            ? `${AccountVaultRoutes.vaultCredential(id)}?force=true`
            : AccountVaultRoutes.vaultCredential(id);
          await request(path, operator(undefined, "DELETE"));
        },
        verify: (id, signal) =>
          json(CredentialVerifyResult, AccountVaultRoutes.vaultVerify(id), operator(signal, "POST", {})),
      },
      profiles: {
        list: (executor, signal) =>
          json(
            z.array(AgentProfile),
            executor
              ? `${AccountVaultRoutes.profiles}?executor=${encodeURIComponent(executor)}`
              : AccountVaultRoutes.profiles,
            operator(signal),
          ),
        create: (input) => json(AgentProfile, AccountVaultRoutes.profiles, operator(undefined, "POST", input)),
        update: (id, input) => json(AgentProfile, AccountVaultRoutes.profile(id), operator(undefined, "PUT", input)),
        async remove(id) {
          await request(AccountVaultRoutes.profile(id), operator(undefined, "DELETE"));
        },
        probe: (id, signal) =>
          json(ProfileProbeResult, AccountVaultRoutes.profileProbe(id), operator(signal, "POST", {})),
        discover: (signal) =>
          json(ProfileDiscoverResponse, AccountVaultRoutes.profileDiscover, operator(signal, "POST", {})),
        previewImport: (input, signal) =>
          json(ProfileImportPreviewResponse, AccountVaultRoutes.profileImportPreview, operator(signal, "POST", input)),
        import: (input, signal) =>
          json(ProfileImportResult, AccountVaultRoutes.profileImport, operator(signal, "POST", input)),
      },
      bindings: {
        review: (input, signal) =>
          json(AccountImpact, AccountVaultRoutes.accountChange, operator(signal, "POST", input)),
        list: (executor, signal) =>
          json(
            z.array(ExecutorBinding),
            executor
              ? `${AccountVaultRoutes.bindings}?executor=${encodeURIComponent(executor)}`
              : AccountVaultRoutes.bindings,
            operator(signal),
          ),
        upsert: (input) => json(ExecutorBinding, AccountVaultRoutes.bindings, operator(undefined, "POST", input)),
        async remove(id) {
          await request(AccountVaultRoutes.binding(id), operator(undefined, "DELETE"));
        },
      },
      pools: {
        list: (executor, signal) =>
          json(
            z.array(AccountPool),
            executor
              ? `${AccountVaultRoutes.pools}?executor=${encodeURIComponent(executor)}`
              : AccountVaultRoutes.pools,
            operator(signal),
          ),
        create: (input) => json(AccountPool, AccountVaultRoutes.pools, operator(undefined, "POST", input)),
        update: (id, input) => json(AccountPool, AccountVaultRoutes.pool(id), operator(undefined, "PUT", input)),
        async remove(id) {
          await request(AccountVaultRoutes.pool(id), operator(undefined, "DELETE"));
        },
        probe: (id, options, signal) =>
          json(
            AccountPool,
            options?.force ? `${AccountVaultRoutes.poolProbe(id)}?force=true` : AccountVaultRoutes.poolProbe(id),
            operator(signal, "POST", {}),
          ),
        clearCooldown: (id, memberId) =>
          json(AccountPool, AccountVaultRoutes.poolClearCooldown(id, memberId), operator(undefined, "POST", {})),
      },
    }),
    async snapshot(signal, opts) {
      const params = new URLSearchParams();
      if (opts?.reports === "all") params.set("reports", "all");
      if (opts?.compact) params.set("compact", "1");
      if (opts?.deferHeavy) params.set("deferHeavy", "1");
      if (opts?.archivedLimit !== undefined) params.set("archivedLimit", String(opts.archivedLimit));
      const qs = params.toString();
      const path = qs ? `${Routes.snapshot}?${qs}` : Routes.snapshot;
      const generation = conditionalGeneration;
      let earlyResponse: Response | null = null;
      let earlyEtag: string | null = null;
      if (base === "" && typeof globalThis !== "undefined") {
        const g = globalThis as {
          __ramulusEarlySnapshot?: {
            path?: string;
            treeCacheKey?: string;
            etag?: string | null;
            promise?: Promise<Response | null>;
          };
        };
        const early = g.__ramulusEarlySnapshot;
        // An HTML preload has only same-origin cookies. It cannot speak for
        // a token-bearing client or for a newly paired identity.
        if (early) delete g.__ramulusEarlySnapshot;
        if (
          early?.promise &&
          early.path === path &&
          early.treeCacheKey === opts?.treeCacheKey &&
          !opts?.skipEarlySnapshot &&
          !options.token &&
          !options.agentToken &&
          !options.getToken &&
          !options.device &&
          opts?.isCurrentCacheScope?.() !== false
        ) {
          earlyResponse = await early.promise.catch(() => null);
          earlyEtag = typeof early.etag === "string" ? early.etag : null;
          signal?.throwIfAborted();
          if (
            earlyResponse &&
            (earlyResponse.status === 401 || earlyResponse.status === 403) &&
            generation === conditionalGeneration &&
            opts?.isCurrentCacheScope?.() !== false
          ) {
            clearConditionalCaches();
            await requireSuccessfulResponse(earlyResponse);
          }
          if (earlyResponse?.status !== 200 && earlyResponse?.status !== 304) earlyResponse = null;
        }
      }
      // A 200 already contains a complete body. For a 304 only, allow the existing
      // local read a longer bounded window before paying for a second round trip.
      let seed = opts?.initialEtag && opts.initialValue ? { etag: opts.initialEtag, value: opts.initialValue } : null;
      if (!seed && opts?.readInitialSnapshot && earlyResponse?.status !== 200 && generation === conditionalGeneration) {
        seed = await opts.readInitialSnapshot(earlyResponse?.status === 304 ? 120 : 60);
      }
      signal?.throwIfAborted();
      const bypassCache = generation !== conditionalGeneration || opts?.isCurrentCacheScope?.() === false;
      if (bypassCache) {
        earlyResponse = null;
        seed = null;
      }
      return jsonConditionalResilient(
        path,
        (raw) => {
          const parsed = parseSnapshotResilient(raw);
          return parsed.ok
            ? { ok: true, value: parsed.snapshot, issues: parsed.issues }
            : { ok: false, issues: parsed.issues };
        },
        "snapshot",
        {
          signal: signal ?? null,
          ...(opts?.treeCacheKey ? { cacheKeyPath: JSON.stringify([opts.treeCacheKey, path]) } : {}),
          ...(seed ? { initialEtag: seed.etag, initialValue: seed.value } : {}),
          ...(bypassCache ? { bypassCache } : {}),
          ...(opts?.isCurrentCacheScope ? { isCurrentCacheScope: opts.isCurrentCacheScope } : {}),
          ...(earlyResponse ? { earlyResponse, earlyEtag } : {}),
          ...(opts?.onEtag ? { onEtag: opts.onEtag } : {}),
          onResponse: (res, snap) => {
            const seqRaw = res.headers.get("x-ramulus-seq");
            if (seqRaw !== null) {
              const parsedSeq = Number.parseInt(seqRaw, 10);
              if (Number.isSafeInteger(parsedSeq) && parsedSeq > snap.seq) {
                return { ...snap, seq: parsedSeq };
              }
            }
            return snap;
          },
          onNotModified: (res, cachedSnap) => {
            const hostIdHeader = res.headers.get("x-ramulus-host-id");
            const epochHeader = res.headers.get("x-ramulus-data-epoch");
            const instanceHeader = res.headers.get("x-ramulus-instance-id");
            if (res === earlyResponse && opts?.treeCacheKey && (!hostIdHeader || !epochHeader)) return null;
            if (hostIdHeader && hostIdHeader !== cachedSnap.host.id) return null;
            if (epochHeader && epochHeader !== cachedSnap.host.dataEpoch) return null;
            if (instanceHeader && cachedSnap.host.instanceId && instanceHeader !== cachedSnap.host.instanceId)
              return null;
            const seqRaw = res.headers.get("x-ramulus-seq");
            if (seqRaw !== null) {
              const parsedSeq = Number.parseInt(seqRaw, 10);
              if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 && parsedSeq !== cachedSnap.seq) {
                return { ...cachedSnap, seq: parsedSeq };
              }
            }
            return cachedSnap;
          },
          ...(opts?.onDecodeIssues ? { onDecodeIssues: opts.onDecodeIssues } : {}),
        },
      );
    },
    snapshotDeferred: (signal, opts) => {
      const path = opts?.reports === "all" ? `${Routes.snapshotDeferred}?reports=all` : Routes.snapshotDeferred;
      return jsonConditional(SnapshotDeferredSlices, path, {
        signal: signal ?? null,
        ...(opts?.onSeq ? { onSeq: opts.onSeq } : {}),
        ...(opts?.expectedHost ? { expectedHost: opts.expectedHost } : {}),
      });
    },
    executorModels: (executor, signal) => {
      const path =
        executor === undefined
          ? Routes.executorModels
          : `${Routes.executorModels}?executor=${encodeURIComponent(executor)}`;
      return jsonConditional(ExecutorModelsCatalog, path, { signal: signal ?? null });
    },
    async command(type, input, commandId = newCommandId()) {
      const body = JSON.stringify({ ...input, type, commandId });
      const { timeoutMs, longOp } = commandRequestBudget(type, input);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("Host command timed out")), timeoutMs);
      try {
        const receipt = await json(Receipt, Routes.commands, {
          method: "POST",
          ...(longOp ? { headers: LONG_OP_HEADERS } : {}),
          ...(settingsWindowKey && (type === "agent.create" || type === "agent.send")
            ? { headers: { ...(longOp ? LONG_OP_HEADERS : {}), "x-ramulus-window": settingsWindowKey } }
            : {}),
          body,
          signal: controller.signal,
          timeoutMs: 0,
        });
        if (receipt.commandId !== commandId) throw new Error("Host receipt commandId does not match");
        return receipt;
      } catch (err) {
        // These Host HTTP statuses are deterministic rejections before command execution.
        if (err instanceof HostRequestError && [400, 401, 403, 404, 409, 413, 422, 429].includes(err.status)) {
          throw err;
        }
        throw new CommandOutcomeUnknownError(commandId, err);
      } finally {
        clearTimeout(timer);
      }
    },
    async conversation(agentId, opts) {
      const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
      const signal = isSignal ? (opts as AbortSignal) : (opts as ConversationQueryOptions | undefined)?.signal;
      const query = isSignal ? undefined : (opts as ConversationQueryOptions | undefined);
      const qs = new URLSearchParams();
      if (query?.beforeTurn !== undefined) qs.set("beforeTurn", String(query.beforeTurn));
      if (query?.aroundTurn !== undefined) qs.set("aroundTurn", String(query.aroundTurn));
      if (query?.afterTurn !== undefined) qs.set("afterTurn", String(query.afterTurn));
      if (query?.limit !== undefined) qs.set("limit", String(query.limit));
      if (query?.maxBytes !== undefined) qs.set("maxBytes", String(query.maxBytes));
      if (query?.sinceSeq !== undefined) qs.set("sinceSeq", String(query.sinceSeq));
      if (query?.compact) qs.set("compact", "1");
      if (query?.incremental) qs.set("incremental", "1");
      const requestHeaders = query?.prefetch ? { "x-ramulus-prefetch": "1" } : undefined;
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const path = `${Routes.conversation(agentId)}${suffix}`;
      if (query?.sinceSeq === undefined) {
        const conv = await jsonConditionalResilient(
          path,
          (raw) => {
            const decoded = parseConversationResilient(raw);
            return decoded.ok
              ? { ok: true, value: decoded.conversation, issues: decoded.issues }
              : { ok: false, issues: decoded.issues };
          },
          "conversation",
          {
            signal: signal ?? null,
            ...(requestHeaders ? { headers: requestHeaders } : {}),
            onNotModified: (res, cachedConv) => {
              const seqRaw = res.headers.get("x-ramulus-seq");
              if (seqRaw !== null) {
                const parsedSeq = Number.parseInt(seqRaw, 10);
                if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 && parsedSeq !== cachedConv.seq) {
                  return { ...cachedConv, seq: parsedSeq };
                }
              }
              return cachedConv;
            },
            ...(query?.onDecodeIssues ? { onDecodeIssues: query.onDecodeIssues } : {}),
          },
        );
        if (conv.agentId !== agentId) throw new Error("Host conversation agentId does not match");
        return conv;
      }
      const res = await request(path, {
        signal: signal ?? null,
        ...(requestHeaders ? { headers: requestHeaders } : {}),
      });
      const raw = await measureBody(res, res.json());
      const decoded = parseConversationResilient(raw);
      if (!decoded.ok) {
        throw new HostProtocolDecodeError("conversation", decoded.issues);
      }
      if (decoded.issues.length > 0) {
        reportDecodeIssues(decoded.issues, query?.onDecodeIssues);
      }
      const conv = decoded.conversation;
      if (conv.agentId !== agentId) throw new Error("Host conversation agentId does not match");
      return conv;
    },
    conversationItem: (agentId, itemId, signal) =>
      json(Item, Routes.conversationItem(agentId, itemId), { signal: signal ?? null }),
    readToolOutput: (agentId, itemId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.offset !== undefined) qs.set("offset", String(opts.offset));
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(ToolOutputChunk, `${Routes.toolOutput(agentId, itemId)}${suffix}`, { signal: opts?.signal ?? null });
    },
    async checkAttachmentByHash(workspaceId, sha256, signal) {
      try {
        return await json(AttachmentRef, Routes.workspaceAttachmentByHash(workspaceId, sha256), {
          signal: signal ?? null,
          retry: false,
          timeoutMs: isRemoteHostOrigin(options, base) ? REMOTE_HASH_PROBE_TIMEOUT_MS : LOCAL_HASH_PROBE_TIMEOUT_MS,
        });
      } catch (err) {
        if (err instanceof HostRequestError && err.status === 404) return null;
        throw err;
      }
    },
    async uploadAttachment(workspaceId, payload, signal) {
      const meta = {
        kind: payload.kind,
        name: payload.name,
        mime: payload.mime,
        ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
        ...(payload.width != null ? { width: payload.width } : {}),
        ...(payload.height != null ? { height: payload.height } : {}),
        ...(payload.lqip != null ? { lqip: payload.lqip } : {}),
        ...(payload.sourcePath != null ? { sourcePath: payload.sourcePath } : {}),
        ...(payload.lineStart != null ? { lineStart: payload.lineStart } : {}),
        ...(payload.lineEnd != null ? { lineEnd: payload.lineEnd } : {}),
        ...(payload.language != null ? { language: payload.language } : {}),
        ...(payload.url != null ? { url: payload.url } : {}),
        ...(payload.selector != null ? { selector: payload.selector } : {}),
        ...(payload.lineCount != null ? { lineCount: payload.lineCount } : {}),
      };
      if (typeof FormData !== "undefined") {
        const form = new FormData();
        const fileBlob =
          payload.data instanceof Blob
            ? payload.data
            : new Blob([new Uint8Array(payload.data)], { type: payload.mime });
        form.append("file", fileBlob, payload.name);
        if (payload.thumb) {
          const thumbBlob =
            payload.thumb instanceof Blob
              ? payload.thumb
              : new Blob([new Uint8Array(payload.thumb)], { type: "image/webp" });
          form.append("thumb", thumbBlob, "thumb.webp");
        }
        form.append("meta", JSON.stringify(meta));
        return json(AttachmentRef, Routes.workspaceAttachments(workspaceId), {
          method: "POST",
          body: form,
          signal: signal ?? null,
          timeoutMs: isRemoteHostOrigin(options, base) ? BINARY_TRANSFER_TIMEOUT_MS : LOCAL_BINARY_TRANSFER_TIMEOUT_MS,
        });
      }
      const bytes = payload.data instanceof Blob ? new Uint8Array(await payload.data.arrayBuffer()) : payload.data;
      const thumbBytes = payload.thumb
        ? payload.thumb instanceof Blob
          ? new Uint8Array(await payload.thumb.arrayBuffer())
          : payload.thumb
        : null;
      return json(AttachmentRef, Routes.workspaceAttachments(workspaceId), {
        method: "POST",
        body: JSON.stringify({
          ...meta,
          dataBase64: bytesToBase64(bytes),
          ...(thumbBytes ? { thumbBase64: bytesToBase64(thumbBytes) } : {}),
        }),
        signal: signal ?? null,
        timeoutMs: isRemoteHostOrigin(options, base) ? BINARY_TRANSFER_TIMEOUT_MS : LOCAL_BINARY_TRANSFER_TIMEOUT_MS,
      });
    },
    async readAttachment(attachmentId, opts) {
      const variant = opts?.variant === "thumb" ? "?variant=thumb" : "";
      const res = await request(`${Routes.attachment(attachmentId)}${variant}`, {
        signal: opts?.signal ?? null,
        redirect: "error",
        cache: "no-store",
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      });
      return measureBody(res, options.readBinaryBlob?.(res) ?? res.blob());
    },
    async probeAttachment(attachmentId, signal) {
      try {
        const res = await request(Routes.attachment(attachmentId), {
          method: "HEAD",
          signal: signal ?? null,
          redirect: "error",
          cache: "no-store",
        });
        void res.body?.cancel().catch(() => {});
        const length = res.headers.get("content-length");
        if (length === null || !/^\d+$/.test(length)) return null;
        const rawMime = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null;
        return {
          size: Number(length),
          mime: rawMime,
          etag: res.headers.get("etag"),
          acceptRanges: (res.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes"),
        };
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 404 || err.status === 405)) {
          return null;
        }
        throw err;
      }
    },
    async readAttachmentRange(attachmentId, range, signal) {
      const start = Math.max(0, Math.trunc(range.start));
      const end = Math.max(start, Math.trunc(range.end));
      const res = await request(Routes.attachment(attachmentId), {
        signal: signal ?? null,
        redirect: "error",
        cache: "no-store",
        headers: { range: `bytes=${start}-${end}` },
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      });
      const buf = await measureBody(res, res.arrayBuffer());
      let bytes = new Uint8Array(buf);
      const contentRange = res.headers.get("content-range");
      const rangeMatch = contentRange ? /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim()) : null;
      const cl = res.headers.get("content-length");
      const totalSize = rangeMatch?.[1]
        ? Number(rangeMatch[1])
        : cl && /^\d+$/.test(cl)
          ? Number(cl)
          : bytes.byteLength;
      if (res.status === 200 && (start > 0 || end < bytes.byteLength - 1)) {
        bytes = bytes.slice(start, Math.min(bytes.byteLength, end + 1));
      }
      return { bytes, totalSize, etag: res.headers.get("etag") };
    },
    async createAttachmentStreamTicket(attachmentId, signalOrOptions) {
      const opts = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : signalOrOptions;
      return requestMediaTicket(
        Routes.attachmentStreamTicket(attachmentId),
        opts?.download ? { download: true } : {},
        opts?.signal,
      );
    },
    async publishAgentGenui(agentId, input, signal) {
      return json(GenuiSurfaceMeta, Routes.agentGenui(agentId), {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      });
    },
    async listAgentGenui(agentId, opts) {
      const qs = opts?.limit !== undefined ? `?limit=${encodeURIComponent(String(opts.limit))}` : "";
      const res = await json(z.object({ items: z.array(GenuiSurfaceMeta) }), `${Routes.agentGenui(agentId)}${qs}`, {
        signal: opts?.signal ?? null,
      });
      return res.items;
    },
    async publishCompanionGenui(companionId, input, signal) {
      return json(GenuiSurfaceMeta, Routes.companionGenui(companionId), {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
      });
    },
    async listCompanionGenui(companionId, opts) {
      const qs = opts?.limit !== undefined ? `?limit=${encodeURIComponent(String(opts.limit))}` : "";
      const res = await json(
        z.object({ items: z.array(GenuiSurfaceMeta) }),
        `${Routes.companionGenui(companionId)}${qs}`,
        {
          signal: opts?.signal ?? null,
        },
      );
      return res.items;
    },
    async getGenui(genuiId, opts) {
      return jsonConditional(GenuiSurfaceDocument, genuiReadUrl(Routes.genui(genuiId), opts), {
        signal: opts?.signal ?? null,
      });
    },
    async createGenuiAssetDownloadTicket(genuiId, assetKey, filename, opts) {
      return requestMediaTicket(
        genuiReadUrl(Routes.genuiAssetDownloadTicket(genuiId, assetKey), opts),
        { filename },
        opts?.signal,
      );
    },
    async openGenuiAssetDownload(genuiId, assetKey, opts) {
      return openOriginalDownload(genuiReadUrl(Routes.genuiAsset(genuiId, assetKey), opts), opts?.signal, true);
    },
    async getGenuiAsset(genuiId, assetKey, opts) {
      const res = await request(genuiReadUrl(Routes.genuiAsset(genuiId, assetKey), opts), {
        signal: opts?.signal ?? null,
        redirect: "error",
        cache: "no-store",
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      });
      return measureBody(res, res.blob());
    },
    async openGenuiAssetPlayback(genuiId, assetKey, opts) {
      const params = new URLSearchParams({ playback: "1" });
      if (opts?.agentId) params.set("agentId", opts.agentId);
      if (opts?.companionId) params.set("companionId", opts.companionId);
      if (opts?.largeOnly) params.set("largeOnly", "1");
      if (opts?.allowLarge) params.set("allowLarge", "1");
      const url = `${Routes.genuiAsset(genuiId, assetKey)}?${params.toString()}`;
      try {
        const response = await request(url, {
          signal: opts.signal,
          cache: "no-store",
        });
        if (response.status === 204) return null;
        if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return null;
        const info = MediaPlaybackInfo.parse(await response.json());
        const readPart = async (index: number, partSignal: AbortSignal) => {
          if (!Number.isInteger(index) || index < 0 || index >= Math.ceil(info.duration / info.partSeconds)) {
            throw new RangeError("Invalid media part");
          }
          const part = await request(`${url}&part=${index}&etag=${encodeURIComponent(info.etag)}`, {
            signal: partSignal,
            cache: "no-store",
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
          const length = Number(part.headers.get("content-length"));
          if (
            part.headers.get("content-type") !== "application/octet-stream" ||
            !Number.isSafeInteger(length) ||
            length <= 0 ||
            length > MEDIA_PART_MAX_BYTES
          ) {
            void part.body?.cancel().catch(() => {});
            throw new HostRequestError(400, "invalid_preview", "Invalid media part");
          }
          const bytes = await measureBody(part, part.arrayBuffer());
          if (bytes.byteLength !== length) throw new HostRequestError(400, "invalid_preview", "Incomplete media part");
          return bytes;
        };
        let first: ArrayBuffer | undefined = await readPart(0, opts.signal);
        return {
          ...info,
          async readPart(index: number, partSignal: AbortSignal) {
            partSignal.throwIfAborted();
            if (index !== 0 || !first) return readPart(index, partSignal);
            const bytes = first;
            first = undefined;
            return bytes;
          },
        };
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 404 || err.status === 405 || err.status === 501)) {
          return null;
        }
        throw err;
      }
    },
    async updateEventFocus(streamId, agentIds, profile, signal, workspaceId, deltaWindowMs) {
      const response = await request(Routes.eventsFocus, {
        method: "POST",
        // A stalled focus update blocks all subsequent tab subscriptions.
        timeoutMs: Math.min(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 5_000),
        body: JSON.stringify({
          streamId,
          agentIds,
          ...(profile ? { profile } : {}),
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          ...(deltaWindowMs !== undefined ? { deltaWindowMs } : {}),
        }),
        signal: signal ?? null,
      });
      void response.body?.cancel().catch(() => {});
    },
    listFiles: (ws, path, signal) => json(z.array(FileEntry), Routes.files(ws) + q(path), { signal: signal ?? null }),
    workspaceTree: (ws, signal) => jsonConditional(WorkspaceTree, Routes.workspaceTree(ws), { signal: signal ?? null }),
    studio: (ws, input, signal) =>
      json(StudioResult, `${studioRoute(ws)}?cursorEffects=1&fps120=1`, {
        method: "POST",
        body: JSON.stringify(input),
        signal: signal ?? null,
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      }),
    studioAssets: (ws, signal) =>
      json(StudioAssetList, studioAssetsRoute(ws), { signal: signal ?? null }).then((v) => v.assets),
    studioImportAsset: (ws, file, name, signal) => {
      const form = new FormData();
      form.append("file", file, name);
      return json(StudioAsset, studioAssetsRoute(ws), {
        method: "POST",
        body: form,
        signal: signal ?? null,
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      });
    },
    studioDeleteAsset: async (ws, assetId, signal) => {
      await request(`${studioAssetsRoute(ws)}/${encodeURIComponent(assetId)}`, {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    studioWallpaper: (ws, id, file, signal) =>
      json(z.object({ path: z.string() }), `${studioRoute(ws)}/wallpaper?${new URLSearchParams({ id })}`, {
        method: "POST",
        body: file,
        headers: { "content-type": "application/octet-stream" },
        signal: signal ?? null,
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      }),
    studioCamera: (ws, id, takeId, blob, offsetMs, signal) =>
      json(
        StudioResult,
        `${studioRoute(ws)}/camera?${new URLSearchParams({ id, takeId, cursorEffects: "1", fps120: "1", offsetMs: String(Math.round(offsetMs)) })}`,
        {
          method: "POST",
          body: blob,
          headers: { "content-type": "application/octet-stream" },
          signal: signal ?? null,
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
        },
      ),
    readFile: (ws, path, signal) => jsonConditional(FileContent, Routes.file(ws) + q(path), { signal: signal ?? null }),
    async writeFile(ws, path, text, opts) {
      const content = await json(FileContent, Routes.file(ws), {
        method: "PUT",
        signal: opts?.signal ?? null,
        body: JSON.stringify({
          path,
          text,
          ...(opts?.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
        }),
      });
      dropEtag(etagKey(Routes.file(ws) + q(path)));
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return content;
    },
    async createFile(ws, path, kind, opts) {
      const created = await json(FileCreateResult, Routes.fileCreate(ws), {
        method: "POST",
        signal: opts?.signal ?? null,
        body: JSON.stringify({
          path,
          kind,
          ...(opts?.text !== undefined ? { text: opts.text } : {}),
        }),
      });
      evictEtagPathPrefix(Routes.workspaceTree(ws));
      evictEtagPathPrefix(Routes.changes(ws));
      return created;
    },
    async renameFile(ws, from, to, signal) {
      const renamed = await json(FileRenameResult, Routes.fileRename(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify({ from, to }),
      });
      evictEtagPathPrefix(Routes.file(ws));
      evictEtagPathPrefix(Routes.workspaceTree(ws));
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return renamed;
    },
    async deleteFile(ws, path, signal) {
      const deleted = await json(FileDeleteResult, Routes.file(ws) + q(path), {
        method: "DELETE",
        signal: signal ?? null,
      });
      dropEtag(etagKey(Routes.file(ws) + q(path)));
      evictEtagPathPrefix(Routes.workspaceTree(ws));
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return deleted;
    },
    async readFilePreview(ws, path, signal, previous, opts) {
      const format = opts?.download
        ? { mime: "application/octet-stream", maxBytes: MAX_BUFFERED_DOWNLOAD_BYTES }
        : binaryFilePreview(path);
      if (!format) {
        throw new HostRequestError(400, "invalid_preview", "No dedicated preview is available for this file format");
      }
      const url =
        Routes.filePreview(ws) +
        q(path) +
        (opts?.download ? "&download=1" : "") +
        (opts?.allowLarge ? "&allowLarge=1" : "");
      const cache = previewEtags;
      const cached = previous && cache.get(previous);
      const read = (etag?: string) =>
        request(url, {
          signal: signal ?? null,
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          ...(etag ? { headers: { "if-none-match": etag }, allowNotModified: true } : {}),
        });
      let res = await read(cached?.url === url ? cached.etag : undefined);
      if (res.status === 304 && previous) {
        if (cache === previewEtags) return previous;
        res = await read();
      }
      const responseCache = previewEtags;
      const length = res.headers.get("content-length");
      if (
        res.status !== 200 ||
        res.headers.get("content-type") !== "application/octet-stream" ||
        length === null ||
        !/^\d+$/.test(length)
      ) {
        void res.body?.cancel().catch(() => {});
        throw new HostRequestError(res.status, "invalid_preview", "Host did not return valid preview content");
      }
      if (Number(length) > format.maxBytes) {
        void res.body?.cancel().catch(() => {});
        throw new HostRequestError(413, "file_access", "File exceeds the preview size limit");
      }
      const blob = await measureBody(res, options.readBinaryBlob?.(res) ?? res.blob());
      if (blob.size !== Number(length)) {
        throw new HostRequestError(res.status, "invalid_preview", "Incomplete file preview received");
      }
      const preview = blob.slice(0, blob.size, format.mime);
      const etag = res.headers.get("etag");
      if (etag) responseCache.set(preview, { url, etag });
      return preview;
    },
    async openFileDownload(ws, path, signal) {
      const url = `${Routes.filePreview(ws)}${q(path)}&download=1&allowLarge=1`;
      return openOriginalDownload(url, signal);
    },
    async openFilePlayback(ws, path, { largeOnly, allowLarge, signal }) {
      const url = Routes.filePlayback(ws) + q(path) + (allowLarge ? "&allowLarge=1" : "");
      try {
        const response = await request(url + (largeOnly ? "&largeOnly=1" : ""), { signal, cache: "no-store" });
        if (response.status === 204) return null;
        const info = MediaPlaybackInfo.parse(await response.json());
        const readPart = async (index: number, partSignal: AbortSignal) => {
          if (!Number.isInteger(index) || index < 0 || index >= Math.ceil(info.duration / info.partSeconds)) {
            throw new RangeError("Invalid media part");
          }
          const part = await request(`${url}&part=${index}&etag=${encodeURIComponent(info.etag)}`, {
            signal: partSignal,
            cache: "no-store",
            timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          });
          const length = Number(part.headers.get("content-length"));
          if (
            part.headers.get("content-type") !== "application/octet-stream" ||
            !Number.isSafeInteger(length) ||
            length <= 0 ||
            length > MEDIA_PART_MAX_BYTES
          ) {
            void part.body?.cancel().catch(() => {});
            throw new HostRequestError(400, "invalid_preview", "Invalid media part");
          }
          const bytes = await measureBody(part, part.arrayBuffer());
          if (bytes.byteLength !== length) throw new HostRequestError(400, "invalid_preview", "Incomplete media part");
          return bytes;
        };
        let first: ArrayBuffer | undefined = await readPart(0, signal);
        return {
          ...info,
          async readPart(index, partSignal) {
            partSignal.throwIfAborted();
            if (index !== 0 || !first) return readPart(index, partSignal);
            const bytes = first;
            first = undefined;
            return bytes;
          },
        };
      } catch (err) {
        if (
          err instanceof HostRequestError &&
          (err.status === 404 || err.status === 405 || err.code === "media_conversion_failed")
        ) {
          return null;
        }
        throw err;
      }
    },
    async probeFilePreview(ws, path, signal) {
      const format = binaryFilePreview(path);
      if (!format) return null;
      const url = Routes.filePreview(ws) + q(path);
      try {
        const res = await request(url, {
          method: "HEAD",
          signal: signal ?? null,
          cache: "no-store",
        });
        void res.body?.cancel().catch(() => {});
        const length = res.headers.get("content-length");
        if (length === null || !/^\d+$/.test(length)) return null;
        const headerMime = res.headers.get("x-ramulus-mime")?.split(";", 1)[0]?.trim().toLowerCase();
        const mime = headerMime && /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(headerMime) ? headerMime : format.mime;
        return {
          size: Number(length),
          mime,
          etag: res.headers.get("etag"),
          acceptRanges: (res.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes"),
        };
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 404 || err.status === 405)) {
          return null;
        }
        throw err;
      }
    },
    async createFileStreamTicket(ws, path, signalOrOptions) {
      const opts = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : signalOrOptions;
      return requestMediaTicket(
        Routes.filePreviewTicket(ws),
        opts?.download ? { path, download: true } : { path },
        opts?.signal,
      );
    },
    async readFilePreviewRange(ws, path, range, signal) {
      const format = binaryFilePreview(path);
      if (!format) {
        throw new HostRequestError(400, "invalid_preview", "No dedicated preview is available for this file format");
      }
      const start = Math.max(0, Math.trunc(range.start));
      const end = Math.max(start, Math.trunc(range.end));
      const url = Routes.filePreview(ws) + q(path);
      const res = await request(url, {
        signal: signal ?? null,
        headers: { range: `bytes=${start}-${end}` },
        timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
      });
      const buf = await measureBody(res, res.arrayBuffer());
      let bytes = new Uint8Array(buf);
      const contentRange = res.headers.get("content-range");
      const rangeMatch = contentRange ? /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim()) : null;
      const cl = res.headers.get("content-length");
      const totalSize = rangeMatch?.[1]
        ? Number(rangeMatch[1])
        : cl && /^\d+$/.test(cl)
          ? Number(cl)
          : bytes.byteLength;
      if (res.status === 200 && (start > 0 || end < bytes.byteLength - 1)) {
        bytes = bytes.slice(start, Math.min(bytes.byteLength, end + 1));
      }
      return { bytes, totalSize, etag: res.headers.get("etag") };
    },
    async readFileThumbnail(ws, path, opts) {
      const format = binaryFilePreview(path);
      if (!format) {
        throw new HostRequestError(400, "invalid_preview", "No dedicated preview is available for this file format");
      }
      const maxEdge = opts?.maxEdge !== undefined && Number.isFinite(opts.maxEdge) ? Math.round(opts.maxEdge) : 1280;
      const url = `${Routes.filePreview(ws)}${q(path)}&variant=thumb&maxEdge=${maxEdge}${opts?.allowLarge ? "&allowLarge=1" : ""}`;
      const previous = opts?.previous;
      const cache = previewEtags;
      const cached = previous && cache.get(previous);
      const read = (etag?: string) =>
        request(url, {
          signal: opts?.signal ?? null,
          cache: "no-store",
          timeoutMs: BINARY_TRANSFER_TIMEOUT_MS,
          ...(etag ? { headers: { "if-none-match": etag }, allowNotModified: true } : {}),
        });
      let res = await read(cached?.url === url ? cached.etag : undefined);
      if (res.status === 304 && previous) {
        if (cache === previewEtags) return previous;
        res = await read();
      }
      const responseCache = previewEtags;
      const length = res.headers.get("content-length");
      if (length !== null && !/^\d+$/.test(length)) {
        void res.body?.cancel().catch(() => {});
        throw new HostRequestError(res.status, "invalid_preview", "Host did not return valid thumbnail content");
      }
      const blob = await measureBody(res, res.blob());
      if (length !== null && blob.size !== Number(length)) {
        throw new HostRequestError(res.status, "invalid_preview", "Incomplete thumbnail received");
      }
      const headerMime = res.headers.get("x-ramulus-mime")?.split(";", 1)[0]?.trim().toLowerCase();
      const mime = headerMime && /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(headerMime) ? headerMime : format.mime;
      const thumb = blob.slice(0, blob.size, mime);
      const etag = res.headers.get("etag");
      if (etag) responseCache.set(thumb, { url, etag });
      return thumb;
    },
    async fetchGitHubAvatar(owner, opts) {
      const qs = opts?.refresh ? "?refresh=1" : "";
      const ifNoneMatch = !opts?.refresh ? opts?.ifNoneMatch?.trim() : "";
      try {
        const res = await request(`${Routes.githubAvatar(owner)}${qs}`, {
          signal: opts?.signal ?? null,
          redirect: "error",
          cache: "no-store",
          ...(ifNoneMatch ? { headers: { "if-none-match": ifNoneMatch }, allowNotModified: true } : {}),
        });
        if (res.status === 304) {
          const etag = res.headers.get("etag")?.trim() || ifNoneMatch || undefined;
          return { status: "not_modified", ...(etag ? { etag } : {}) };
        }
        const ct = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (!ct.startsWith("image/")) {
          void res.body?.cancel().catch(() => {});
          return { status: "not_found" };
        }
        const blob = await measureBody(res, res.blob());
        const etag = res.headers.get("etag")?.trim() || undefined;
        return { status: "ok", blob, ...(etag ? { etag } : {}) };
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 404 || err.status === 204)) {
          return { status: "not_found" };
        }
        throw err;
      }
    },
    async fetchSiteIcon(params) {
      const qs = new URLSearchParams();
      const url = params.url?.trim();
      const domain = params.domain?.trim();
      if (url) qs.set("url", url);
      if (domain) qs.set("domain", domain);
      if (params.refresh) qs.set("refresh", "1");
      if (!url && !domain) return null;
      try {
        const res = await request(`/api/avatars/site?${qs.toString()}`, {
          signal: params.signal ?? null,
          redirect: "error",
          cache: "no-store",
        });
        const ct = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (!ct.startsWith("image/")) {
          void res.body?.cancel().catch(() => {});
          return null;
        }
        return await measureBody(res, res.blob());
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 400 || err.status === 404 || err.status === 204)) {
          return null;
        }
        throw err;
      }
    },
    workspaceChanges: (ws, signal, opts) =>
      jsonConditional(WorkspaceChanges, opts?.fresh ? `${Routes.changes(ws)}?fresh=1` : Routes.changes(ws), {
        signal: signal ?? null,
        cacheKeyPath: Routes.changes(ws),
      }),
    async stageChanges(ws, paths, signal) {
      const changes = await json(WorkspaceChanges, Routes.changesStage(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify(paths && paths.length > 0 ? { paths: [...paths] } : {}),
      });
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return changes;
    },
    async unstageChanges(ws, paths, signal) {
      const changes = await json(WorkspaceChanges, Routes.changesUnstage(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify(paths && paths.length > 0 ? { paths: [...paths] } : {}),
      });
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return changes;
    },
    async discardChanges(ws, input, signal) {
      const changes = await json(WorkspaceChanges, Routes.changesDiscard(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify({
          ...(input.all ? { all: true } : {}),
          ...(input.paths && input.paths.length > 0 ? { paths: [...input.paths] } : {}),
        }),
      });
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      evictEtagPathPrefix(Routes.workspaceTree(ws));
      return changes;
    },
    async commitChanges(ws, message, signal, opts) {
      const result = await json(ChangesCommitResult, Routes.changesCommit(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify({ message, ...(opts?.stageAll ? { stageAll: true } : {}) }),
      });
      evictEtagPathPrefix(Routes.changes(ws));
      evictEtagPathPrefix(Routes.commits(ws));
      evictEtagPathPrefix(Routes.diff(ws));
      return result;
    },
    workspaceCommits: (ws, opts, signal) => {
      const params = new URLSearchParams();
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      if (opts?.skip !== undefined) params.set("skip", String(opts.skip));
      const qs = params.toString();
      const path = qs ? `${Routes.commits(ws)}?${qs}` : Routes.commits(ws);
      return jsonConditional(WorkspaceCommits, path, { signal: signal ?? null });
    },
    workspaceCommitDetail: (ws, hash, signal) =>
      jsonConditional(WorkspaceCommitDetail, Routes.commitDetail(ws, hash), { signal: signal ?? null }),
    workspaceCommitDiff: (ws, hash, path, signal) =>
      jsonConditional(WorkspaceDiff, `${Routes.commitDiff(ws, hash)}${q(path)}`, { signal: signal ?? null }),
    workspaceDiff: (ws, path, area, signal) =>
      jsonConditional(WorkspaceDiff, `${Routes.diff(ws)}${q(path)}&area=${area}`, { signal: signal ?? null }),
    scheduleForecast: (ws, input, signal) =>
      json(ScheduleForecast, Routes.scheduleForecast(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify(input),
      }),
    modelEffortOptions: (ws, executor, model, signal, refresh) =>
      json(ModelEffortOptions, Routes.modelEffortOptions(ws), {
        method: "POST",
        signal: signal ?? null,
        body: JSON.stringify({ executor, model, refresh }),
      }),
    slashCommands: (ws, opts, signal) => {
      const qs = new URLSearchParams({ executor: opts.executor });
      if (opts.agentId) qs.set("agentId", opts.agentId);
      if (opts.refresh) qs.set("refresh", "1");
      const path = `${Routes.slashCommands(ws)}?${qs.toString()}`;
      // Cold native discovery can include gateway startup and orderly process teardown.
      const init = { signal: signal ?? null, timeoutMs: 60_000 };
      if (opts.refresh) return json(SlashCommandCatalog, path, init);
      return jsonConditional(SlashCommandCatalog, path, init);
    },
    async refreshExecutors() {
      await request(Routes.executorsRefresh, { method: "POST", body: "{}", timeoutMs: 180_000 });
    },
    async checkExecutorChanges() {
      if (Date.now() < nextExecutorCheck) return;
      nextExecutorCheck = Date.now() + 2_000;
      try {
        await request(`${Routes.executorsRefresh}?changes=1`, { method: "POST", body: "{}" });
      } catch (error) {
        nextExecutorCheck = 0;
        throw error;
      }
    },
    async refreshExecutor(executor, signal, onSeq, mode) {
      const result = await json(
        z.object({ ok: z.boolean(), executor: ExecutorInfo.nullable(), seq: z.number().int().nonnegative() }),
        Routes.executorRefresh(executor) + (mode === "auto" ? "?auto=1" : ""),
        {
          method: "POST",
          // A bounded native probe can take 45 s, longer than a normal API read.
          timeoutMs: 55_000,
          body: "{}",
          signal: signal ?? null,
        },
      );
      onSeq?.(result.seq);
      return result.ok && result.executor?.id === executor ? result.executor : null;
    },
    notifyPowerResume: (signal) =>
      json(z.object({ ok: z.boolean(), woken: z.number(), scheduled: z.number() }), Routes.powerResume, {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    clearConditionalCaches,
    listNativeSessions: (ws, executorOrOpts, signal) => {
      const opts: NativeSessionsQueryOptions =
        typeof executorOrOpts === "string" ? { executor: executorOrOpts } : (executorOrOpts ?? {});
      const qs = new URLSearchParams();
      if (opts.executor) qs.set("executor", opts.executor);
      if (opts.scope && opts.scope !== "workspace") qs.set("scope", opts.scope);
      if (opts.refresh) qs.set("refresh", "1");
      if (opts.unimported) qs.set("unimported", "1");
      if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(z.array(NativeSessionSummary), `${Routes.nativeSessions(ws)}${suffix}`, {
        signal: signal ?? opts.signal ?? null,
      });
    },
    async pair(code) {
      await request(Routes.pair, { method: "POST", body: JSON.stringify({ code }) });
      clearConditionalCaches();
    },
    createPairCode: () => json(PairCode, Routes.pairCodes, { method: "POST", body: "{}" }),
    createTerminal: (ws, opts, signal) =>
      json(TerminalInfo, Routes.terminals(ws), {
        method: "POST",
        body: JSON.stringify(opts),
        signal: signal ?? null,
      }),
    async closeTerminal(id) {
      const res = await request(Routes.terminal(id), { method: "DELETE" });
      void res.body?.cancel().catch(() => {});
    },
    terminalInput,
    async terminalResize(id, size) {
      const res = await request(Routes.terminalResize(id), { method: "POST", body: JSON.stringify(size) });
      void res.body?.cancel().catch(() => {});
    },
    async reportTerminalActivity(id, input) {
      const res = await request(Routes.terminalActivity(id), { method: "POST", body: JSON.stringify(input) });
      void res.body?.cancel().catch(() => {});
    },
    async markTerminalActivityRead(id) {
      const res = await request(Routes.terminalActivityRead(id), { method: "POST", body: "{}" });
      void res.body?.cancel().catch(() => {});
    },
    async probeLiveness(signal) {
      const deadline = AbortSignal.timeout(SILENT_RECONNECT_GRACE_MS);
      try {
        const res = await request("/api/health", {
          method: "GET",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          retry: false,
          timeoutMs: 0, // The probe deadline includes time waiting for a read slot.
        });
        void res.body?.cancel().catch(() => {});
        return res.ok;
      } catch (err) {
        if (err instanceof HostRequestError) {
          if (err.status === 401 || err.code.startsWith("host_identity_")) throw err;
          // Any non-5xx gateway response (403, 404, 429) proves the Host HTTP transport is live and answering.
          if (err.status < 500 && err.status > 0) return true;
        }
        return false;
      }
    },
    createTerminalStreamTicket: (id, signal) =>
      json(TerminalStreamTicket, Routes.terminalStreamTicket(id), {
        method: "POST",
        body: "{}",
        signal: signal ?? null,
      }),
    connectTerminal(id, callbacks, connOpts) {
      const issueTicket = (termId: string, signal?: AbortSignal) =>
        json(TerminalStreamTicket, Routes.terminalStreamTicket(termId), {
          method: "POST",
          body: "{}",
          signal: signal ?? null,
        });
      const httpResize = async (
        termId: string,
        size: { cols: number; rows: number; claim?: boolean; clientId?: string },
      ) => {
        const res = await request(Routes.terminalResize(termId), { method: "POST", body: JSON.stringify(size) });
        void res.body?.cancel().catch(() => {});
      };
      const sseStream = async function* (
        termId: string,
        signal: AbortSignal,
        opts?: { since?: number; onOpen?: () => void },
      ): AsyncGenerator<TerminalStreamMessage> {
        const qs = new URLSearchParams();
        if (opts?.since != null) qs.set("since", String(opts.since));
        const suffix = qs.size ? `?${qs.toString()}` : "";
        const response = await openStream(`${Routes.terminalStream(termId)}${suffix}`, signal);
        if (!signal.aborted) opts?.onOpen?.();
        for await (const m of readSse(response, signal, {
          readTimeoutMs: options.getRouteKind?.() === "relay" ? RELAY_SSE_ACTIVITY_TIMEOUT_MS : SSE_ACTIVITY_TIMEOUT_MS,
        })) {
          if (m.event === "data") {
            const parsedCursor = m.id ? Number.parseInt(m.id, 10) : NaN;
            const parsed = JSON.parse(m.data);
            if (typeof parsed !== "string") throw new Error("Invalid terminal stream data");
            yield {
              type: "data",
              data: parsed,
              ...(Number.isFinite(parsedCursor) ? { cursor: parsedCursor } : {}),
            };
          } else if (m.event === "exit") {
            yield { type: "exit", exitCode: TerminalExit.parse(JSON.parse(m.data)) };
          }
        }
      };
      const duplexStream = async (
        termId: string,
        signal: AbortSignal,
        opts?: { since?: number },
      ): Promise<TerminalDuplexHandle | null> => {
        if (options.supportsTerminalDuplex && !options.supportsTerminalDuplex()) return null;
        if (typeof ReadableStream === "undefined") return null;
        const qs = new URLSearchParams();
        if (opts?.since != null) qs.set("since", String(opts.since));
        const suffix = qs.size ? `?${qs.toString()}` : "";
        let inputCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        let inputClosed = false;
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            inputCtrl = controller;
          },
          cancel() {
            inputClosed = true;
            inputCtrl = null;
          },
        });
        const send = (packet: Uint8Array) => {
          if (inputClosed || !inputCtrl) return;
          const framed = new Uint8Array(4 + packet.byteLength);
          new DataView(framed.buffer).setUint32(0, packet.byteLength, false);
          framed.set(packet, 4);
          try {
            inputCtrl.enqueue(framed);
          } catch {
            inputClosed = true;
          }
        };
        const closeInput = () => {
          if (inputClosed) return;
          inputClosed = true;
          try {
            inputCtrl?.close();
          } catch {
            /* ignore */
          }
          inputCtrl = null;
        };
        signal.addEventListener("abort", closeInput, { once: true });
        let response: Response;
        try {
          response = await request(`${Routes.terminalStreamDuplex(termId)}${suffix}`, {
            method: "POST",
            body: bodyStream as unknown as BodyInit,
            headers: {
              "content-type": "application/x-ramulus-terminal-v1",
              accept: "application/x-ramulus-terminal-v1",
            },
            signal,
            retry: false,
            ...({ duplex: "half" } as Record<string, unknown>),
          });
        } catch (err) {
          closeInput();
          if (err instanceof HostRequestError && (err.status === 404 || err.status === 405)) return null;
          throw err;
        }
        if (!response.body) {
          closeInput();
          return null;
        }
        const reader = response.body.getReader();
        async function* readFrames(): AsyncGenerator<Uint8Array> {
          let buf = new Uint8Array(0);
          try {
            while (!signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              if (!value?.byteLength) continue;
              const merged = new Uint8Array(buf.byteLength + value.byteLength);
              merged.set(buf, 0);
              merged.set(value, buf.byteLength);
              buf = merged;
              let offset = 0;
              while (buf.byteLength - offset >= 4) {
                const len = new DataView(buf.buffer, buf.byteOffset + offset, 4).getUint32(0, false);
                if (len === 0 || len > 4 * 1024 * 1024) {
                  throw new Error("Invalid terminal duplex frame length");
                }
                if (buf.byteLength - offset < 4 + len) break;
                yield buf.slice(offset + 4, offset + 4 + len);
                offset += 4 + len;
              }
              if (offset > 0) buf = buf.slice(offset);
            }
          } finally {
            closeInput();
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
          }
        }
        return { send, closeInput, frames: readFrames() };
      };
      return connectTerminalSession(
        id,
        callbacks,
        {
          getBaseUrl: () => base,
          ...(options.getDirectBaseUrl ? { getDirectBaseUrl: options.getDirectBaseUrl } : {}),
          ...(options.getLanSocketOrigin ? { getLanSocketOrigin: options.getLanSocketOrigin } : {}),
          ...(options.getRouteKind ? { getRouteKind: options.getRouteKind } : {}),
          ...(options.onRouteChange ? { onRouteChange: options.onRouteChange } : {}),
          issueTicket,
          duplexStream,
          sseStream,
          httpInput: terminalInput,
          httpResize,
        },
        connOpts,
      );
    },
    async *streamTerminal(id, signal, opts) {
      const qs = new URLSearchParams();
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const response = await openStream(`${Routes.terminalStream(id)}${suffix}`, signal);
      if (!signal.aborted) opts?.onOpen?.();
      for await (const m of readSse(response, signal, {
        readTimeoutMs: options.getRouteKind?.() === "relay" ? RELAY_SSE_ACTIVITY_TIMEOUT_MS : SSE_ACTIVITY_TIMEOUT_MS,
      })) {
        if (m.event === "data") {
          const parsedCursor = m.id ? Number.parseInt(m.id, 10) : NaN;
          const parsed = JSON.parse(m.data);
          if (typeof parsed !== "string") throw new Error("Invalid terminal stream data");
          yield {
            type: "data",
            data: parsed,
            ...(Number.isFinite(parsedCursor) ? { cursor: parsedCursor } : {}),
          };
        } else if (m.event === "exit") {
          yield { type: "exit", exitCode: TerminalExit.parse(JSON.parse(m.data)) };
        }
      }
    },
    async *observe(since, signal, onOpen, opts) {
      const qs = new URLSearchParams({ since: String(since) });
      if (opts?.streamId) qs.set("streamId", opts.streamId);
      if (opts?.onPathHint) qs.set("pathHints", "1");
      if (opts?.profile) qs.set("profile", opts.profile);
      if (opts?.focus !== undefined && opts.focus !== null) qs.set("focus", opts.focus.join(","));
      if (opts?.workspaceId) qs.set("workspaceId", opts.workspaceId);
      if (typeof opts?.deltaWindowMs === "number" && Number.isFinite(opts.deltaWindowMs)) {
        qs.set("deltaMs", String(Math.max(0, Math.min(250, Math.round(opts.deltaWindowMs)))));
      }
      if (opts?.includeSnapshot) {
        qs.set("includeSnapshot", "1");
        if (opts.snapshotCompact) qs.set("compact", "1");
        if (opts.snapshotDeferHeavy) qs.set("deferHeavy", "1");
        if (opts.snapshotArchivedLimit !== undefined) qs.set("archivedLimit", String(opts.snapshotArchivedLimit));
      }
      const streamHeaders = new Headers();
      if (opts?.lastEventId) streamHeaders.set("last-event-id", opts.lastEventId);
      if (opts?.includeSnapshot && opts.snapshotEtag) streamHeaders.set("if-none-match", opts.snapshotEtag);
      let opened: { body: ReadableStream<Uint8Array>; instanceId: string | null };
      try {
        opened = await openStreamWithMeta(`${Routes.events}?${qs.toString()}`, signal, {
          headers: streamHeaders,
        });
      } catch (err) {
        if (isCursorExpiredError(err)) {
          opts?.onCursorExpired?.(err as HostRequestError);
        }
        throw err;
      }
      const { body, instanceId } = opened;
      if (!signal.aborted) onOpen?.({ instanceId });
      for await (const m of readSse(body, signal, {
        readTimeoutMs:
          opts?.readTimeoutMs ??
          (options.getRouteKind?.() === "relay" ? RELAY_SSE_ACTIVITY_TIMEOUT_MS : SSE_ACTIVITY_TIMEOUT_MS),
        ...(opts?.onHeartbeat ? { onHeartbeat: opts.onHeartbeat } : {}),
        ...(opts?.onPathHint
          ? {
              onComment: (line: string) => {
                if (line === RELAY_PATH_HINT) opts.onPathHint?.();
              },
            }
          : {}),
      })) {
        if (m.id !== null) opts?.onEventId?.(m.id);
        if (m.event === "snapshot" && opts?.onSnapshot) {
          try {
            const payload = JSON.parse(m.data) as { etag?: string | null; seq?: number; snapshot?: unknown };
            const decoded = parseSnapshotResilient(payload.snapshot);
            if (decoded.ok) {
              if (decoded.issues.length > 0) reportDecodeIssues(decoded.issues, opts.onDecodeIssues);
              const snap =
                typeof payload.seq === "number" && payload.seq > decoded.snapshot.seq
                  ? { ...decoded.snapshot, seq: payload.seq }
                  : decoded.snapshot;
              opts.onSnapshot(snap, typeof payload.etag === "string" ? payload.etag : null);
            }
          } catch {
            /* ignore malformed combined snapshot frame */
          }
        } else if (m.event === "snapshot.unchanged" && opts?.onSnapshotUnchanged) {
          try {
            const payload = JSON.parse(m.data) as { seq?: number; etag?: string | null };
            if (typeof payload.seq === "number" && Number.isSafeInteger(payload.seq)) {
              opts.onSnapshotUnchanged(payload.seq, typeof payload.etag === "string" ? payload.etag : null);
            }
          } catch {
            /* ignore malformed unchanged frame */
          }
        } else if (m.event === "host") {
          let rawJson: unknown;
          try {
            rawJson = JSON.parse(m.data);
          } catch (err) {
            throw new HostEventDecodeError(err);
          }
          const decoded = parseHostEventResilient(rawJson);
          if (!decoded.ok) {
            throw new HostEventDecodeError(new HostProtocolDecodeError("event", decoded.issues), decoded.issues);
          }
          if (decoded.issues.length > 0) {
            reportDecodeIssues(decoded.issues, opts?.onDecodeIssues);
          }
          yield decoded.event;
        } else if (m.event === "companion") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          if (data && typeof data === "object" && (data as { type?: unknown }).type === "companion.trace.entry") {
            const tr = CompanionTraceStreamEvent.safeParse(data);
            if (tr.success) yield tr.data;
          } else {
            const ev = CompanionStreamPhase.safeParse(data);
            if (ev.success) yield ev.data;
          }
        } else if (m.event === "delta") {
          // Fast-path primitive validation avoids Zod safeParse overhead on 60fps streaming tokens.
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          if (isValidStreamDelta(data)) yield data;
        } else if (m.event === "deltas") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          if (isValidStreamDeltaBatch(data)) yield data;
        } else if (m.event === "browser-cursor") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const cursor = BrowserCursorEvent.safeParse(data);
          if (cursor.success) yield cursor.data;
        } else if (m.event === "software") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = SoftwareStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "commands") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = SlashCommandsStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "workspace") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = WorkspaceChangesStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "worktree_discovery") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = WorktreeDiscoveryStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "history") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = HistoryIndexStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "mcp_oauth") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = McpOAuthStreamEvent.safeParse(data);
          if (ev.success) yield ev.data;
        } else if (m.event === "git_clone") {
          let data: unknown;
          try {
            data = JSON.parse(m.data);
          } catch {
            continue;
          }
          const ev = GitCloneProgressEvent.safeParse(data);
          if (ev.success) yield ev.data;
        }
      }
    },
  };
}
