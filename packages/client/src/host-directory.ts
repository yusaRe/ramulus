import {
  type Agent,
  type AgentContextDetail,
  type AgentContextView,
  type AgentPendingPreview,
  type AgentRef,
  type AgentReport,
  type AgentSearchHit,
  type Assignment,
  type AutoResumeSettings,
  type BrowserSession,
  type BrowserSessionSummary,
  type CachedHostTree,
  type CarriedContextBundle,
  type CloudBindingStatus,
  type CloudBindRequest,
  type CloudDeviceFlowPollResult,
  type CloudDeviceFlowStart,
  type CloudHostDirectoryEntry,
  type CloudProvidersDiscovery,
  type CloudUnbindRequest,
  type CommandInput,
  type CommandType,
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryRun,
  type CompanionNotificationDelivery,
  type CompanionPendingPermission,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTraceEntry,
  type CompanionTriggerRule,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  type CompositeProject,
  type ComputerSession,
  type ConversationSearchResponse,
  type CrossAgentQuestion,
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type DeviceAccessScope,
  type DeviceCapability,
  type DeviceGrant,
  type ExecutorId,
  type ExecutorInfo,
  type GitCloneProgressEvent,
  type GraphDag,
  type GraphImpact,
  type GraphLineage,
  type GraphNodeSummary,
  type GraphTreeNode,
  type HistoryHostState,
  type HistoryIndexStatus,
  type HistoryReindexResponse,
  type HistorySearchHit,
  type HistorySearchResponse,
  type HistorySessionSummary,
  type HistorySessionsResponse,
  type Host,
  type HostBindingsDocument,
  type HostCapacitySnapshot,
  type HostPermissionSettings,
  type HostRoute,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  type Item,
  isCompanionFsWorkspaceId,
  isHostFsWorkspaceId,
  isSpecFsWorkspaceId,
  type NativeRef,
  type NotificationClearInput,
  type NotificationListResponse,
  type NotificationReadAllInput,
  type NotificationRecord,
  type PendingNativeFork,
  type PerformanceFlags,
  type Project,
  type ProjectWorktreeDiscovery,
  type PushTokenRegistration,
  parseCloudHostRoutes,
  parseHistoryQuery,
  parseSessionIdentifier,
  projectCompactExecutor,
  type ReadAnchor,
  type Receipt,
  type RecentTabEntry,
  type RelayProvisionInput,
  type RemoteAccessConfigUpdate,
  type RemoteAccessStatus,
  type RouteKind,
  resolveProjectGitHub,
  type Schedule,
  type SlashCommand,
  type Spec,
  type StepUpPendingChallenge,
  type StepUpStartResult,
  type StepUpStatus,
  type StepUpVerifyInput,
  type StreamProfile,
  type TailscaleServeEnableInput,
  type TerminalInfo,
  type Turn,
  type UserPreferencesDocument,
  type Workspace,
  type WorktreeDiscoverySnapshot,
  type WorktreeEntry,
} from "@ramulus/core";
import type { BrowserClient } from "./browser-client.ts";
import type { ComputerClient } from "./computer-client.ts";
import {
  aggregateHistoryFacets,
  aggregateHistoryStatus,
  buildProjectFacetResolver,
  compareHistoryHits,
  compareHistorySessions,
  emptyHistoryFacets,
  federatedHistoryPage,
  HOST_HISTORY_FANOUT_TIMEOUT_MS,
  offlineFallbackSearch,
  offlineFallbackSessions,
  scopeHistorySearchHit,
  scopeHistorySession,
  withTimeoutSignal,
} from "./history-federation.ts";
import {
  type CompanionClient,
  type CompanionDelegationTarget,
  type ContextBundleQueryOptions,
  type GenuiReadOptions,
  type HistoryClient,
  type HistorySearchQuery,
  type HistorySessionsQuery,
  type HostClient,
  HostRequestError,
  newCommandId,
} from "./host-client.ts";
import type { LinkQualitySummary, LowBandwidthMode } from "./link-quality.ts";
import {
  type CachedCompanionHotMemoryRecord,
  type CompanionLocalDraft,
  type CompanionOutboxItem,
  createClientCacheStorage,
  detectStreamProfile,
  inferDirectRouteKind,
  isLoopbackUrl,
} from "./local-cache.ts";
import { clientPerfEnd, clientPerfStart } from "./perf-instrumentation.ts";
import {
  createRemoteHostConnection,
  type DirectPathDiagnostics,
  type RemoteHostBinding,
  type RouteFetch,
  type RouteObservation,
} from "./remote-host.ts";
import { createResourceCache, type ResourceInvalidationOptions } from "./resource-cache.ts";
import {
  COMPANION_DETAIL_KEYS,
  type CompanionConversationState,
  type ConnectionStatus,
  type ConversationState,
  conversationLayout,
  createHostStore,
  type HostState,
  type HostStore,
  type HostSyncWarning,
  RELAY_STALE_IDLE_MS,
  retainConversationLayout,
} from "./store.ts";
import { connectTerminalSession } from "./terminal-socket.ts";
import type { WorkspaceFileIndex, WorkspaceFilesInvalidatedListener } from "./workspace-files.ts";

type RemoteTransport = ReturnType<typeof createRemoteHostConnection>;
type Entry = {
  key: string;
  store: HostStore;
  binding?: RemoteHostBinding;
  transport?: RemoteTransport;
  /** The live Host's signed answer takes priority over a delayed directory heartbeat. */
  liveTailscaleOrigin?: string | null;
  cached?: CachedHostTree;
  enabled: boolean;
  dispose: () => void;
};

interface EntryProjection {
  source: string;
  state: HostState;
  enabled: boolean;
  ready: boolean;
  workspaceUnavailable: string | null;
  projected: HostState;
  itemCache: WeakMap<Item, Item>;
  turnCache: WeakMap<Turn, Turn>;
  agentCache: WeakMap<Agent, Agent>;
  projectCache: WeakMap<Project, Project>;
  workspaceCache: WeakMap<Workspace, Workspace>;
  executorCache: WeakMap<ExecutorInfo, ExecutorInfo>;
}

export interface HostSourceSummary {
  key: string;
  reference: string | null;
  host: Host | null;
  name: string | null;
  alias?: string | undefined;
  publicKey?: string | undefined;
  routeEndpoints?: readonly { kind: RouteKind; origin: string }[] | undefined;
  local: boolean;
  enabled: boolean;
  path: RouteKind | null;
  /** Only "active" moves application traffic off the authorized Relay path. */
  directState?: "checking" | "active" | "retrying" | "unavailable";
  /** Structured Direct P2P diagnostics (failure reason, transport mode, RTT comparison, retry countdown). */
  directDiagnostics?: DirectPathDiagnostics | undefined;
  allowNatTraversal?: boolean;
  observations: RouteObservation[];
  observedAt: number | null;
  capabilities: readonly DeviceCapability[] | null;
  authorization: {
    device: string;
    expiresAt: number;
    scope: DeviceAccessScope;
    workspaces: number;
  } | null;
  paths: readonly RouteKind[];
  /** LAN is authorized separately from the availability of a published address. */
  lanAccess?: "allowed" | "not_granted" | "disabled";
  mode: RouteKind | "auto";
  connection: ConnectionStatus;
  silentReconnectGrace?: boolean;
  error: string | null;
  syncWarnings?: readonly HostSyncWarning[];
  rttMs?: number | null;
  /** RFC 6298 link quality snapshot (SRTT, jitter, loss rate, weak-net grade, hedged rescue count). */
  linkQuality?: LinkQualitySummary | undefined;
  /** Epoch timestamp of the most recent live Host response or SSE event for this Host. */
  lastSyncedAt?: number | null | undefined;
}

export interface HostDirectory {
  add(binding: RemoteHostBinding, enabled?: boolean): Promise<void>;
  replaceBindings?(rows: HostRows): Promise<void>;
  remove(key: string): Promise<void>;
  connect(key: string, enabled: boolean): Promise<void>;
  setMode(key: string, mode: RouteKind | "auto"): Promise<void>;
  setNatTraversal?(key: string, enabled: boolean): Promise<void>;
  /** Triggers an immediate Direct P2P upgrade retry on a Relay-connected Host. */
  retryDirect?(key: string): Promise<void>;
  /** Marks which Host keys currently have visible foreground tabs; idle sibling Hosts pause DirectPath punches after 60s. */
  setActiveHostKeys?(keys: readonly string[]): void;
  /** Hints which Host key should occupy slot #0 during cold-boot/resume staggering (e.g. saved active tab's Host). */
  setPriorityHostKey?(key: string | null): void;
  setAlias(key: string, alias: string | null): Promise<void>;
  /** Auto-heals stale LAN/Tailscale/Relay routes for already-paired Hosts whose Ed25519 identity matches the Cloud Host Directory. */
  reconcileCloudHostRoutes?(cloudHosts: readonly CloudHostDirectoryEntry[]): Promise<number>;
  recheck(key?: string, options?: { reason?: "periodic" | "network" | "manual" }): Promise<void>;
  /** Suspends active SSE streams and timers while backgrounded (e.g. mobile OS background grace expiry). */
  suspend?(): void;
  /** Resumes previously suspended streams cleanly from their last durable cursor. Returns true when resuming from suspended state. */
  resume?(): boolean | void;
  /** Notifies remote transports of native connection type (e.g. cellular skips doomed LAN upgrade probes). */
  setNetworkType?(type: "wifi" | "cellular" | "none" | "unknown"): void;
  /** Applies weak-network data-saver preference across all connected remote Hosts and stores. */
  setLowBandwidthMode?(mode: LowBandwidthMode): void;
  lastActivityAt?(key: string): number | null;
  commandOn<T extends CommandType>(
    key: string,
    type: T,
    input: CommandInput<T>,
    commandId?: string,
    reference?: string,
  ): Promise<Receipt>;
  recoverOn(key: string, reference: string, commandId: string): Promise<Receipt | null>;
  executors(key: string): ExecutorInfo[];
  clientForHost?(key: string): HostClient | undefined;
  /** Returns a Host-scoped ComputerClient (targeting `key` for status/targets/displays/openSession while preserving scoped session IDs). */
  computerForHost?(key: string): ComputerClient | undefined;
  hostState?(key: string): HostState | undefined;
  refreshExecutors?(key?: string): Promise<void>;
  refreshExecutor?(
    key: string,
    executor: string,
    signal?: AbortSignal,
    mode?: "auto" | "manual",
  ): Promise<ExecutorInfo | null>;
  unscopeExecutorId?(id: string): { hostKey: string; executor: string };
  sourceForWorkspace(id: string): HostSourceSummary | undefined;
  sourceForProject(id: string): HostSourceSummary | undefined;
  sourceForComputerSession?(sessionId: string): HostSourceSummary | undefined;
  readAgentContextBundle?: HostClient["readAgentContextBundle"];
  readonly companionsByHost?: Readonly<Record<string, readonly CompanionSummary[]>>;
  readonly allCompanions?: readonly CompanionSummary[];
  readonly primaryCompanion?: CompanionSummary | null;
  readonly capacityByHost?: Readonly<Record<string, HostCapacitySnapshot | null>>;
  refreshCapacity?(
    key?: string,
    signal?: AbortSignal,
    options?: { force?: boolean; minIntervalMs?: number },
  ): Promise<Record<string, HostCapacitySnapshot | null>>;
}

const sourceIdCache = new Map<string, string>();
function sourceId(state: HostState, binding?: RemoteHostBinding): string | null {
  const hostId = binding?.hostId ?? state.host?.id;
  if (!hostId) return null;
  const epoch = binding?.dataEpoch ?? state.host?.dataEpoch ?? "";
  const grantId = binding?.grant.id ?? null;
  const cacheKey = `${hostId}\0${epoch}\0${grantId ?? ""}`;
  let hit = sourceIdCache.get(cacheKey);
  if (hit !== undefined) return hit;
  hit = encodeURIComponent(JSON.stringify([hostId, epoch, grantId])).replaceAll("~", "%7E");
  if (sourceIdCache.size > 128) sourceIdCache.clear();
  sourceIdCache.set(cacheKey, hit);
  return hit;
}

type HostRows = HostBindingsDocument["hosts"];
const MAX_TREE_AGE_MS = 24 * 60 * 60_000;
const LOCAL_LATENCY_INTERVAL_MS = 30_000;
const LOCAL_LATENCY_MAX_AGE_MS = 65_000;
const HOST_BATCH_CONCURRENCY = 3;

function validCache(binding: RemoteHostBinding, cached?: CachedHostTree): CachedHostTree | undefined {
  const now = Date.now();
  return cached &&
    cached.grantId === binding.grant.id &&
    cached.tree.host.id === binding.hostId &&
    cached.tree.host.dataEpoch === binding.dataEpoch &&
    now - cached.observedAt <= MAX_TREE_AGE_MS &&
    !binding.grant.revokedAt &&
    now < binding.grant.expiresAt
    ? cached
    : undefined;
}

/** Strips large/duplicated static metadata so CachedHostTree fits comfortably inside host-bindings.enc (384 KiB cap). */
function slimExecutorForCache(info: ExecutorInfo): ExecutorInfo {
  const {
    auth: _rAuth,
    environment: _rEnv,
    capabilities: _rCaps,
    provenance: _rProv,
    ...slimReadiness
  } = info.readiness;
  return projectCompactExecutor({
    id: info.id,
    name: info.name,
    kind: info.kind,
    protocol: info.protocol,
    readiness: slimReadiness,
    capabilities: info.capabilities,
  });
}

function focusKey(ids: readonly string[] | null): string {
  if (ids === null) return "*";
  if (ids.length === 0) return "";
  return [...new Set(ids)].sort().join(",");
}

function scoped(source: string, id: string): string {
  return `${source}~${encodeURIComponent(id)}`;
}

function sameInputs(prev: readonly unknown[] | null, next: readonly unknown[]): boolean {
  if (!prev || prev.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createMemo<T>() {
  let prevInputs: readonly unknown[] | null = null;
  let prevValue!: T;
  return (inputs: readonly unknown[], compute: () => T): T => {
    if (sameInputs(prevInputs, inputs)) return prevValue;
    prevInputs = inputs;
    prevValue = compute();
    return prevValue;
  };
}

// Graph, permissions and settings also read workers, delegations, matters and configs via the tree.
const NON_TREE_STATE_KEYS = new Set<string>([
  "conversations",
  "seq",
  "companionConversations",
  "companionPhases",
  "companionOutbox",
  "companionDrafts",
  "companionTurns",
  "companionPermissions",
  "companionArtifacts",
  "companionLiveTraces",
  "companionTriggers",
  "companionTriggerRuns",
  "companionMemoryRuns",
  "companionHotMemory",
  "companionNotifications",
] satisfies (keyof HostState)[]);

function scopeCompanionValue<T extends { companionId: string }>(value: T, scopeId: (id: string) => string): T {
  return { ...value, companionId: scopeId(value.companionId) };
}

function scopeCompanionList<T extends { companionId: string }>(
  list: readonly T[],
  scopeId: (id: string) => string,
): T[] {
  return list.map((item) => scopeCompanionValue(item, scopeId));
}

function scopeCompanionConversation(
  value: CompanionConversationState,
  scopeId: (id: string) => string,
  previous?: CompanionConversationState,
  projected?: CompanionConversationState,
): CompanionConversationState {
  if (projected && previous?.messages === value.messages) return { ...value, messages: projected.messages };

  const previousMessages = previous?.messages;
  const projectedMessages = projected?.messages;
  if (previous && projected && previousMessages && projectedMessages) {
    if (previousMessages.length === value.messages.length) {
      let changedAt = value.messages.length - 1;
      while (changedAt >= 0 && previousMessages[changedAt] === value.messages[changedAt]) changedAt--;
      if (changedAt < 0) return { ...value, messages: projectedMessages };
      const messages = projectedMessages.slice();
      for (let i = changedAt; i < value.messages.length; i++) {
        const message = value.messages[i];
        if (message) messages[i] = scopeCompanionValue(message, scopeId);
      }
      return { ...value, messages };
    }

    // Only patch an appended tail when the prior tail remains in place. A prepend or
    // reorder must rebuild because positional identity is no longer aligned.
    if (
      previousMessages.length + 1 === value.messages.length &&
      previousMessages.at(-1) === value.messages[previousMessages.length - 1]
    ) {
      const message = value.messages.at(-1);
      if (message) return { ...value, messages: [...projectedMessages, scopeCompanionValue(message, scopeId)] };
    }
  }

  return { ...value, messages: scopeCompanionList(value.messages, scopeId) };
}

function projectCompanionRecords<T extends object>(
  current: Readonly<Record<string, T>> | undefined,
  previous: Readonly<Record<string, T>> | undefined,
  cached: Readonly<Record<string, T>> | undefined,
  scopeId: (id: string) => string,
  projectValue?: (value: T, scopeId: (id: string) => string, previousValue?: T, projectedValue?: T) => T,
): Readonly<Record<string, T>> {
  if (cached && current === previous) return cached;
  const result: Record<string, T> = {};
  for (const [companionId, value] of Object.entries(current ?? {})) {
    const scopedId = scopeId(companionId);
    const projected = cached?.[scopedId];
    result[scopedId] =
      projected && previous?.[companionId] === value
        ? projected
        : (projectValue?.(value, scopeId, previous?.[companionId], projected) ?? value);
  }
  return result;
}

function hasTreeChanged(prev: HostState, next: HostState): boolean {
  for (const key in next) {
    if (NON_TREE_STATE_KEYS.has(key)) continue;
    if (!Object.is(prev[key as keyof HostState], next[key as keyof HostState])) return true;
  }
  for (const key in prev) {
    if (NON_TREE_STATE_KEYS.has(key) || key in next) continue;
    return true;
  }
  return false;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    bin += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  return btoa(bin);
}

/** Aggregates multi-Host Projects sharing a canonical `groupKey` (or client link map) into logical CompositeProjects. */
export function buildCompositeProjects(
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  linkMap?: Readonly<Record<string, string>>,
  sourceForProject?: (projectId: string) => { hostId?: string; key: string } | undefined,
): CompositeProject[] {
  const groups = new Map<string, CompositeProject>();
  const wsByProject = new Map<string, Workspace[]>();
  for (const ws of workspaces) {
    const arr = wsByProject.get(ws.projectId) ?? [];
    arr.push(ws);
    wsByProject.set(ws.projectId, arr);
  }
  for (const p of projects) {
    const groupKey = p.groupKey?.trim() || linkMap?.[p.id]?.trim() || null;
    const key = p.personal ? `personal:${p.id}` : groupKey ? `group:${groupKey}` : `project:${p.id}`;
    const pWorkspaces = wsByProject.get(p.id) ?? [];
    const ownerSource = sourceForProject?.(p.id);
    const ownerHostId = ownerSource?.hostId ?? ownerSource?.key ?? null;
    const derivedHostIds = [...new Set([...pWorkspaces.map((w) => w.hostId), ...(ownerHostId ? [ownerHostId] : [])])];
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        key,
        name: p.name,
        personal: p.personal,
        groupKey,
        projectIds: [p.id],
        workspaceIds: pWorkspaces.map((w) => w.id),
        hostIds: derivedHostIds,
      });
    } else {
      existing.projectIds.push(p.id);
      for (const w of pWorkspaces) {
        if (!existing.workspaceIds.includes(w.id)) existing.workspaceIds.push(w.id);
      }
      for (const hid of derivedHostIds) {
        if (!existing.hostIds.includes(hid)) existing.hostIds.push(hid);
      }
    }
  }
  return [...groups.values()];
}

export interface SuggestedCompositeProjectLink {
  slug: string;
  groupKey: string;
  projects: { project: Project; hostKey: string; hostName: string }[];
}

/** Suggests cross-Host Project links when unlinked Projects on different Hosts share a GitHub `owner/repo`. */
export function suggestCompositeProjectLinks(
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  sourceForProject?: (projectId: string) => HostSourceSummary | undefined,
): SuggestedCompositeProjectLink[] {
  const bySlug = new Map<string, { project: Project; hostKey: string; hostName: string }[]>();
  for (const project of projects) {
    if (project.personal) continue;
    const gh = resolveProjectGitHub(project, workspaces);
    if (!gh) continue;
    const slug = `${gh.owner}/${gh.repo}`.toLowerCase();
    const src = sourceForProject?.(project.id);
    const hostKey = src?.key ?? workspaces.find((w) => w.projectId === project.id)?.hostId ?? "local";
    const hostName = src?.alias || src?.name || hostKey;
    const bucket = bySlug.get(slug) ?? [];
    bucket.push({ project, hostKey, hostName });
    bySlug.set(slug, bucket);
  }
  const suggestions: SuggestedCompositeProjectLink[] = [];
  for (const [slug, members] of bySlug) {
    const distinctHosts = new Set(members.map((m) => m.hostKey));
    if (distinctHosts.size < 2) continue;
    const existingKeys = new Set(members.map((m) => m.project.groupKey?.trim() || null).filter(Boolean));
    if (existingKeys.size === 1 && members.every((m) => m.project.groupKey?.trim())) continue;
    const existingGroupKey = [...existingKeys][0] ?? `github:${slug}`;
    suggestions.push({ slug, groupKey: existingGroupKey, projects: members });
  }
  return suggestions;
}

const resourceKeys = new Set([
  "workspaceId",
  "sourceWorkspaceId",
  "targetWorkspaceId",
  "baseWorkspaceId",
  "agentId",
  "sourceAgentId",
  "targetAgentId",
  "fromAgentId",
  "toAgentId",
  "childAgentId",
  "ownerAgentId",
  "parentId",
  "forkOf",
  "primaryAgentId",
  "projectId",
  "executor",
  "targetExecutor",
  "mainExecutor",
  "matterExecutor",
  "entryId",
  "scheduleId",
  "runId",
  "sessionId",
  "assignmentId",
  "parentAssignmentId",
  "coordinationId",
  "questionId",
  "reportId",
  "operationId",
  "terminalId",
  "sourceId",
  "changeId",
  "bookId",
  "jobId",
  "threadId",
  "linkedWorkspaceId",
  "workingCopyWorkspaceId",
  "companionId",
  "fromCompanionId",
  "scopeId",
]);

const ownerKeys = [
  "fromAgentId",
  "sourceAgentId",
  "agentId",
  "workspaceId",
  "sourceWorkspaceId",
  "targetWorkspaceId",
  "toAgentId",
  "childAgentId",
  "ownerAgentId",
  "parentId",
  "primaryAgentId",
  "projectId",
  "entryId",
  "scheduleId",
  "runId",
  "sessionId",
  "assignmentId",
  "parentAssignmentId",
  "coordinationId",
  "questionId",
  "operationId",
  "sourceId",
  "changeId",
  "bookId",
  "jobId",
  "threadId",
  "companionId",
  "fromCompanionId",
  "scopeId",
] as const;

const inputResourceKeys = new Set([
  ...resourceKeys,
  "fromTurnId",
  "upToTurnId",
  "itemId",
  "computerSessionId",
  "computerBackgroundTurnId",
]);

function mapResourceFields(
  value: Record<string, unknown>,
  map: (id: string, field: string, container: Record<string, unknown>, inheritedTargetHostId?: string | null) => string,
  inheritedTargetHostId: string | null = null,
): Record<string, unknown> {
  const effectiveTargetHostId = typeof value.targetHostId === "string" ? value.targetHostId : inheritedTargetHostId;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (inputResourceKeys.has(key) && typeof field === "string") {
        return [key, map(field, key, value, effectiveTargetHostId)];
      }
      if (key === "dependsOn" && Array.isArray(field)) {
        return [
          key,
          field.map((item) =>
            typeof item === "string" ? map(item, "assignmentId", value, effectiveTargetHostId) : item,
          ),
        ];
      }
      if ((key === "nodes" || key === "items" || key === "refs") && Array.isArray(field)) {
        return [
          key,
          field.map((item) =>
            item !== null && typeof item === "object" && !Array.isArray(item)
              ? mapResourceFields(item as Record<string, unknown>, map, effectiveTargetHostId)
              : item,
          ),
        ];
      }
      if (
        (key === "spec" ||
          key === "target" ||
          key === "patch" ||
          key === "behavior" ||
          key === "nativeRef" ||
          key === "carriedContext" ||
          key === "createWorktree" ||
          key === "context" ||
          key === "agentRef") &&
        field !== null &&
        typeof field === "object" &&
        !Array.isArray(field)
      ) {
        return [key, mapResourceFields(field as Record<string, unknown>, map, effectiveTargetHostId)];
      }
      return [key, field];
    }),
  );
}

/** Invoked on the final remote client before send, including queued Companion commands. */
export interface RemoteCommandReview {
  command: { [K in CommandType]: { type: K } & CommandInput<K> }[CommandType];
  getState(): HostState;
}

export function createHostDirectoryStore(
  localClient: HostClient,
  fetchRoute: RouteFetch,
  options: {
    initialHosts?: HostRows;
    saveBindings?: (rows: HostRows) => Promise<void>;
    saveBinding?: (key: string, row?: HostRows[number]) => Promise<void>;
    saveTree?: (binding: RemoteHostBinding, cached: CachedHostTree | undefined) => void;
    remoteOnly?: boolean;
    beforeRemoteCommand?: (review: RemoteCommandReview) => void | Promise<void>;
    sharedSse?: boolean;
    /** Runtime rollout switches passed to every local and paired Host Store. */
    performanceFlags?: Partial<PerformanceFlags>;
  } = {},
): HostStore & { directory: HostDirectory } {
  const remoteOnly = Boolean(options.remoteOnly);
  const cache = createClientCacheStorage();
  const resources = createResourceCache();
  const entries = new Map<string, Entry>();
  const wsFilesInvalidatedListeners = new Set<WorkspaceFilesInvalidatedListener>();

  function forwardResourceInvalidation(entry: Entry, prefixOrTag: string, invOpts?: ResourceInvalidationOptions) {
    if (prefixOrTag === "accountQuotas:") {
      const scope = sourceId(entry.store.getState(), entry.binding) ?? entry.key;
      resources.invalidate(`accountQuotas:${scope}`, { ...invOpts, exact: true });
      return;
    }
    const colon = prefixOrTag.indexOf(":");
    if (colon > 0 && colon < prefixOrTag.length - 1) {
      const prefix = prefixOrTag.slice(0, colon);
      const rest = prefixOrTag.slice(colon + 1);
      if (prefix !== "vault") {
        const src = sourceId(entry.store.getState(), entry.binding);
        if (src) {
          // Scope only the resource-ID segment between the first and second `:` so trailing `:` prefixes
          // (like `diff:<wsId>:`) are not URL-encoded into `%3A` and always match scoped keys.
          const secondColon = rest.indexOf(":");
          if (secondColon > 0) {
            const idPart = rest.slice(0, secondColon);
            const suffix = rest.slice(secondColon);
            resources.invalidate(`${prefix}:${scoped(src, idPart)}${suffix}`, invOpts);
          } else {
            resources.invalidate(`${prefix}:${scoped(src, rest)}`, invOpts);
          }
          return;
        }
      }
    }
    resources.invalidate(prefixOrTag, invOpts);
  }

  function forwardSlashCommandsPrimed(
    entry: Entry,
    event: {
      workspaceId: string;
      executor: string;
      agentId: string | null;
      commands: SlashCommand[];
      origin: "live_session" | "workspace_probe" | "static";
      probedAt: number;
    },
  ) {
    const src = sourceId(entry.store.getState(), entry.binding);
    if (!src) return;
    const wsId = scoped(src, event.workspaceId);
    const execId = scoped(src, event.executor);
    const agId = event.agentId ? scoped(src, event.agentId) : null;
    const tags = ["slashCommands", `slashCommands:${wsId}`];
    if (agId) tags.push(`agentCommands:${agId}`);
    const projected = {
      workspaceId: wsId,
      executor: execId,
      agentId: agId,
      commands: event.commands,
      origin: event.origin,
      probedAt: event.probedAt,
    };
    resources.prime(`slashCommands:${wsId}:${execId}:${agId ?? "draft"}`, projected, { staleTimeMs: 300_000, tags });
  }

  function invalidateEntryResources(entry: Entry, hard = true): void {
    if (remoteOnly && entries.size <= 1) {
      resources.clear();
      return;
    }
    const src = sourceId(entry.store.getState(), entry.binding);
    const hostId = entry.binding?.hostId ?? null;
    if (!src && !hostId) {
      resources.clear();
      return;
    }
    const needles = [src, hostId].filter((v): v is string => Boolean(v));
    const matchesToken = (value: string) =>
      needles.some((id) => value.includes(`${id}~`) || value.endsWith(`:${id}`) || value === id);
    const isPrimary = activePrimaryEntry() === entry;
    resources.invalidateWhere(
      (key, tags) => {
        if (matchesToken(key)) return true;
        for (const tag of tags) {
          if (matchesToken(tag)) return true;
        }
        if (remoteOnly && isPrimary) {
          return (
            key.startsWith("host:") ||
            key.startsWith("vault:") ||
            key.startsWith("skills:") ||
            key.startsWith("profiles:") ||
            key.startsWith("suites:")
          );
        }
        return false;
      },
      { hard },
    );
  }

  const localLoopback = isLoopbackUrl(localClient.baseUrl);
  const localDirectRouteKind = inferDirectRouteKind(localClient.baseUrl);
  let localProfile: StreamProfile = detectStreamProfile(localDirectRouteKind, null, null, {
    loopback: localLoopback,
  });
  const local: Entry = {
    key: "local",
    store: createHostStore(localClient, {
      isCompanionObserved: (id) =>
        observedCompanionWindows.has(scoped(sourceId(local.store.getState()) ?? "local", id)),
      cache,
      ...(options.performanceFlags ? { performanceFlags: options.performanceFlags } : {}),
      ...(remoteOnly ? { treeCacheKey: null } : {}),
      ...(options.sharedSse && !remoteOnly ? { sharedSseKey: "directory:local" } : {}),
      getProfile: () => {
        localProfile = detectStreamProfile(localDirectRouteKind, localClient.observedRttMs?.() ?? null, localProfile, {
          loopback: localLoopback,
        });
        return localProfile;
      },
      onResourceInvalidated: (prefixOrTag, invOpts) => forwardResourceInvalidation(local, prefixOrTag, invOpts),
      onSlashCommandsPrimed: (ev) => forwardSlashCommandsPrimed(local, ev),
    }),
    enabled: !remoteOnly,
    dispose: () => {},
  };
  if (!remoteOnly) entries.set(local.key, local);

  function activePrimaryEntry(): Entry | null {
    if (!remoteOnly) return local;
    let firstEnabled: Entry | undefined;
    for (const entry of entries.values()) {
      if (!entry.enabled) continue;
      if (entry.store.getState().connection === "live") return entry;
      firstEnabled ??= entry;
    }
    return firstEnabled ?? null;
  }

  function findHostEntryById(hostId: string): Entry | undefined {
    for (const entry of entries.values()) {
      if (entry.key === hostId || entry.binding?.hostId === hostId || entry.store.getState().host?.id === hostId) {
        return entry;
      }
    }
    return undefined;
  }

  function primaryEntry(): Entry {
    return activePrimaryEntry() ?? local;
  }

  const listeners = new Set<() => void>();
  const treeListeners = new Set<() => void>();
  const convListeners = new Map<string, Set<() => void>>();
  const observedCompanionWindows = new Map<string, number>();
  const companionListeners = new Map<string, Set<() => void>>();
  const projections = new WeakMap<Entry, EntryProjection>();
  const summaryMemos = new WeakMap<Entry, ReturnType<typeof createMemo<HostSourceSummary>>>();
  const lastObservedByEntry = new WeakMap<Entry, string>();
  let directoryObservedIds: readonly string[] | null = null;
  let hasDirectoryFocus = false;

  // Top-level compose() slice memoizers so streaming deltas churn ZERO non-conversation slice identities.
  const memoHostSources = createMemo<HostSourceSummary[]>();
  const memoExecutors = createMemo<ExecutorInfo[]>();
  const memoProjects = createMemo<Project[]>();
  const memoWorkspaces = createMemo<Workspace[]>();
  const memoCompositeProjects = createMemo<CompositeProject[]>();
  const memoAgents = createMemo<HostState["agents"]>();
  const memoLibrary = createMemo<HostState["library"]>();
  const memoSchedules = createMemo<HostState["schedules"]>();
  const memoRuns = createMemo<HostState["runs"]>();
  const memoAssignments = createMemo<Assignment[]>();
  const memoReports = createMemo<AgentReport[]>();
  const memoCrossQuestions = createMemo<CrossAgentQuestion[]>();
  const memoWorktreeOps = createMemo<NonNullable<HostState["worktreeOps"]>>();
  const memoGitCloneProgress = createMemo<Readonly<Record<string, GitCloneProgressEvent>>>();
  const memoCompanions = createMemo<readonly CompanionSummary[]>();
  const memoCompanionsByHost = createMemo<Readonly<Record<string, readonly CompanionSummary[]>>>();
  const memoCapacityByHost = createMemo<Readonly<Record<string, HostCapacitySnapshot | null>>>();
  const memoUserPrefsByHost = createMemo<Readonly<Record<string, UserPreferencesDocument | null>>>();
  const memoPermissionSettingsByHost = createMemo<Readonly<Record<string, HostPermissionSettings | undefined>>>();
  const memoAutoResumeByHost = createMemo<Readonly<Record<string, AutoResumeSettings | undefined>>>();
  const memoWorktreeDiscoveryByHost = createMemo<Readonly<Record<string, HostWorktreeDiscoverySettings | undefined>>>();
  const refreshedCapacityByHost = new Map<string, HostCapacitySnapshot>();
  let refreshedCapacityVersion = 0;
  const memoCompanionConfigs = createMemo<Readonly<Record<string, CompanionInstanceConfig>>>();
  const memoCompanionConversations = createMemo<Readonly<Record<string, CompanionConversationState>>>();
  const memoCompanionPhases = createMemo<Readonly<Record<string, CompanionStreamPhase>>>();
  const memoCompanionTurns = createMemo<Readonly<Record<string, readonly CompanionTurn[]>>>();
  const memoCompanionPermissions = createMemo<Readonly<Record<string, readonly CompanionPendingPermission[]>>>();
  const memoCompanionArtifacts = createMemo<Readonly<Record<string, readonly CompanionArtifact[]>>>();
  const memoCompanionLiveTraces = createMemo<Readonly<Record<string, readonly CompanionTraceEntry[]>>>();
  const memoCompanionWorkers = createMemo<Readonly<Record<string, readonly CompanionWorkerSession[]>>>();
  const memoCompanionDelegations = createMemo<Readonly<Record<string, readonly CompanionDelegation[]>>>();
  const memoCompanionMatters = createMemo<Readonly<Record<string, readonly CompanionMatter[]>>>();
  const memoCompanionTriggers = createMemo<Readonly<Record<string, readonly CompanionTriggerRule[]>>>();
  const memoCompanionTriggerRuns = createMemo<Readonly<Record<string, readonly CompanionTriggerRun[]>>>();
  const memoCompanionMemoryRuns = createMemo<Readonly<Record<string, readonly CompanionMemoryRun[]>>>();
  const memoCompanionNotifications = createMemo<Readonly<Record<string, readonly CompanionNotificationDelivery[]>>>();
  const memoCompanionOutbox = createMemo<Readonly<Record<string, readonly CompanionOutboxItem[]>>>();
  const memoCompanionDrafts = createMemo<Readonly<Record<string, CompanionLocalDraft>>>();
  const memoCompanionHotMemory = createMemo<Readonly<Record<string, CachedCompanionHotMemoryRecord>>>();
  const memoSpecs = createMemo<Spec[]>();
  const memoNotifications = createMemo<NotificationRecord[]>();
  const memoPendingPreviews = createMemo<Readonly<Record<string, AgentPendingPreview>>>();
  const memoComputerSessions = createMemo<ComputerSession[]>();
  const memoTerminals = createMemo<TerminalInfo[]>();
  const memoBrowserSessions = createMemo<BrowserSession[]>();
  const memoComputerSettings = createMemo<HostState["computerSettings"]>();
  const memoVaultCredentials = createMemo<HostState["vaultCredentials"]>();
  const memoAgentProfiles = createMemo<HostState["agentProfiles"]>();
  const memoExecutorBindings = createMemo<HostState["executorBindings"]>();
  const memoAccountPools = createMemo<HostState["accountPools"]>();
  const memoAgentSoftware = createMemo<HostState["agentSoftware"]>();
  const memoAgentSoftwareLogs = createMemo<HostState["agentSoftwareLogs"]>();
  const memoCapacity = createMemo<HostState["capacity"]>();
  const memoPeerHosts = createMemo<NonNullable<HostState["peerHosts"]>>();
  const memoConversations = createMemo<HostState["conversations"]>();
  const memoChanges = createMemo<HostState["changesByWorkspace"]>();
  const memoSyncWarnings = createMemo<readonly HostSyncWarning[]>();

  const NO_EXECUTORS: ExecutorInfo[] = [];
  const NO_OBSERVATIONS: RouteObservation[] = [];
  const NO_SYNC_WARNINGS: readonly HostSyncWarning[] = [];
  let running = false;
  let suspended = false;
  let disposed = false;
  let currentNetworkType: "wifi" | "cellular" | "none" | "unknown" = "unknown";
  let currentLowBandwidthMode: LowBandwidthMode = "auto";
  let priorityHostKey: string | null = null;
  let activeHostKeys: ReadonlySet<string> | null = null;
  const idleBgTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const IDLE_SIBLING_BG_MS = 60_000;
  let bindingChanges = Promise.resolve();
  let localLatency: { origin: string; at: number; ms: number; samples: number[] } | null = null;
  let localLatencyTimer: ReturnType<typeof setInterval> | undefined;
  let localLatencyProbe: AbortController | undefined;
  let state = compose();

  // Prefer the primary and visible Hosts. Re-evaluate focus between requests so a
  // newly selected tab does not wait behind the rest of a large directory.
  const recovery = new WeakMap<Entry, Promise<void>>();
  function recoverSource(entry: Entry, work: () => Promise<void>) {
    const existing = recovery.get(entry);
    if (existing) return existing;
    const flight = Promise.resolve()
      .then(() => {
        if (!disposed && !suspended && entries.get(entry.key) === entry && entry.enabled) return work();
      })
      .finally(() => recovery.delete(entry));
    recovery.set(entry, flight);
    return flight;
  }

  async function forEachEnabledHost(
    task: (entry: Entry) => Promise<void>,
    options: { key?: string; tolerateErrors?: boolean; signal?: AbortSignal } = {},
  ) {
    const chosen = [...entries.values()].filter(
      (entry) => entry.enabled && (!options.key || options.key === entry.key),
    );
    const drain = async () => {
      while (chosen.length > 0 && !disposed && !suspended && !options.signal?.aborted) {
        const primary = activePrimaryEntry();
        const preferred =
          (priorityHostKey ? chosen.findIndex((entry) => entry.key === priorityHostKey) : -1) >= 0
            ? chosen.findIndex((entry) => entry.key === priorityHostKey)
            : chosen.findIndex((entry) => entry === primary || Boolean(lastObservedByEntry.get(entry)));
        const [entry] = chosen.splice(Math.max(0, preferred), 1);
        if (!entry?.enabled || entries.get(entry.key) !== entry) continue;
        try {
          await task(entry);
        } catch (error) {
          if (!options.tolerateErrors) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(HOST_BATCH_CONCURRENCY, chosen.length) }, drain));
  }

  let startupGeneration = 0;
  function startEnabledHosts(resume: boolean) {
    const generation = ++startupGeneration;
    const stagger = entries.size > HOST_BATCH_CONCURRENCY;
    void forEachEnabledHost(
      async (entry) => {
        if (generation !== startupGeneration || !running || entry.store.getState().connection === "unauthorized")
          return;
        entry.transport?.start();
        if (resume && entry.store.resume) entry.store.resume();
        else entry.store.start();
        if (stagger && entry.store.getState().connection === "connecting") {
          // Join the first attempt without waking a failed Host's retry timer. The
          // store releases waiters on open, failure, stop or its bounded deadline.
          await entry.store.recheck?.({ resetBackoff: false, waitForAttempt: true });
        }
      },
      { tolerateErrors: true },
    );
  }

  async function refreshLocalLatency() {
    if (
      !running ||
      suspended ||
      localLatencyProbe ||
      !localClient.probeRttMs ||
      local.store.getState().connection !== "live"
    )
      return;
    if (globalThis.document?.visibilityState === "hidden" || globalThis.navigator?.onLine === false) return;
    const origin = localClient.baseUrl;
    if (localLatency && (localLatency.origin !== origin || Date.now() - localLatency.at >= LOCAL_LATENCY_MAX_AGE_MS)) {
      localLatency = null;
      publish();
    }
    const controller = new AbortController();
    localLatencyProbe = controller;
    try {
      const sample = await localClient.probeRttMs(controller.signal);
      if (controller.signal.aborted || origin !== localClient.baseUrl || sample === null) return;
      const samples = [...(localLatency?.samples.slice(-2) ?? []), sample];
      const ms = samples.length === 3 ? ([...samples].sort((a, b) => a - b)[1] ?? sample) : sample;
      const prevMs = localLatency?.ms;
      const changed =
        prevMs === undefined || (prevMs !== ms && (Math.abs(prevMs - ms) >= 3 || prevMs < 50 !== ms < 50));
      localLatency = { origin, at: Date.now(), ms, samples };
      if (changed) publish();
    } catch {
      // A latency probe does not determine the connection state. Keep any recent successful sample.
    } finally {
      if (localLatencyProbe === controller) localLatencyProbe = undefined;
    }
  }

  function clearLocalLatency() {
    localLatencyProbe?.abort();
    localLatencyProbe = undefined;
    localLatency = null;
  }

  function sourceForHostId(hostId: string, fallbackSource: string): string {
    for (const candidate of entries.values()) {
      const candidateHostId = candidate.binding?.hostId ?? candidate.store.getState().host?.id;
      if (candidateHostId === hostId) {
        return sourceId(candidate.store.getState(), candidate.binding) ?? fallbackSource;
      }
    }
    for (const candidate of entries.values()) {
      if (sourceId(candidate.store.getState(), candidate.binding) === fallbackSource) {
        const fbHostId = candidate.binding?.hostId ?? candidate.store.getState().host?.id;
        if (hostId && fbHostId && hostId !== fbHostId) return `peer:${hostId}`;
        break;
      }
    }
    return fallbackSource;
  }

  function scopeAgentRef(ref: AgentRef, fallbackSource: string): AgentRef {
    const src = sourceForHostId(ref.hostId, fallbackSource);
    return {
      ...ref,
      agentId: scoped(src, ref.agentId),
      workspaceId: scoped(src, ref.workspaceId),
    };
  }

  function scopeAssignment(a: Assignment, source: string): Assignment {
    const id = (v: string) => scoped(source, v);
    const targetSrc = sourceForHostId(a.targetHostId, source);
    return {
      ...a,
      id: id(a.id),
      coordinationId: id(a.coordinationId),
      parentAssignmentId: a.parentAssignmentId && id(a.parentAssignmentId),
      rootAgent: scopeAgentRef(a.rootAgent, source),
      fromAgent: scopeAgentRef(a.fromAgent, source),
      toAgent: a.toAgent && scopeAgentRef(a.toAgent, source),
      targetWorkspaceId: scoped(targetSrc, a.targetWorkspaceId),
      executor: scoped(targetSrc, a.executor),
      runId: a.runId && id(a.runId),
      latestReportId: a.latestReportId && id(a.latestReportId),
      dependsOn: a.dependsOn.map(id),
    };
  }

  function scopeReport(r: AgentReport, source: string): AgentReport {
    const id = (v: string) => scoped(source, v);
    return {
      ...r,
      id: id(r.id),
      coordinationId: r.coordinationId && id(r.coordinationId),
      assignmentId: r.assignmentId && id(r.assignmentId),
      agentId: id(r.agentId),
    };
  }

  function scopeCrossQuestion(q: CrossAgentQuestion, source: string): CrossAgentQuestion {
    const id = (v: string) => scoped(source, v);
    return {
      ...q,
      id: id(q.id),
      coordinationId: q.coordinationId && id(q.coordinationId),
      assignmentId: q.assignmentId && id(q.assignmentId),
      fromAgent: scopeAgentRef(q.fromAgent, source),
      toAgent: scopeAgentRef(q.toAgent, source),
    };
  }

  function scopeComputerSession(sess: ComputerSession, source: string): ComputerSession {
    const id = (v: string) => scoped(source, v);
    return {
      ...sess,
      id: id(sess.id),
      workspaceId: sess.workspaceId && id(sess.workspaceId),
      agentId: sess.agentId && id(sess.agentId),
      ...(sess.attachedBrowserSessionId ? { attachedBrowserSessionId: id(sess.attachedBrowserSessionId) } : {}),
      handoff: sess.handoff ? { ...sess.handoff, agentId: id(sess.handoff.agentId) } : null,
    };
  }

  function scopeTerminal(term: TerminalInfo, source: string): TerminalInfo {
    const id = (v: string) => scoped(source, v);
    return {
      ...term,
      id: id(term.id),
      workspaceId: id(term.workspaceId),
      ...(term.agentId ? { agentId: id(term.agentId) } : {}),
    };
  }

  function scopeBrowserSession(sess: BrowserSession, source: string): BrowserSession {
    const id = (v: string) => scoped(source, v);
    return {
      ...sess,
      id: id(sess.id),
      workspaceId: sess.workspaceId && id(sess.workspaceId),
      agentId: sess.agentId && id(sess.agentId),
      handoff: sess.handoff ? { ...sess.handoff, agentId: id(sess.handoff.agentId) } : null,
    };
  }

  function scopeGraphNode(node: GraphNodeSummary, source: string): GraphNodeSummary {
    const src = sourceForHostId(node.hostId, source);
    return {
      ...node,
      id: scoped(source, node.id),
      assignmentId: node.assignmentId && scoped(source, node.assignmentId),
      agentId: node.agentId && scoped(src, node.agentId),
      workspaceId: scoped(src, node.workspaceId),
      executor: scoped(src, node.executor),
    };
  }

  function scopeGraphTree(node: GraphTreeNode, source: string): GraphTreeNode {
    return {
      ...scopeGraphNode(node, source),
      children: node.children.map((child) => scopeGraphTree(child, source)),
    };
  }

  function scopeCarriedContextBundle(bundle: CarriedContextBundle, source: string): CarriedContextBundle {
    const id = (v: string) => scoped(source, v);
    return {
      ...bundle,
      sourceAgentId: id(bundle.sourceAgentId),
      sourceWorkspaceId: id(bundle.sourceWorkspaceId),
      upToTurnId: bundle.upToTurnId ? id(bundle.upToTurnId) : null,
    };
  }

  // Keep runtime-owned IDs opaque. Only the executor belongs to the directory namespace.
  function scopeNativeRef<T extends NativeRef>(ref: T, source: string): T {
    return { ...ref, executor: scoped(source, ref.executor) };
  }

  function scopeNativeFork(fork: PendingNativeFork, source: string): PendingNativeFork {
    return { ...fork, sourceNativeRef: scopeNativeRef(fork.sourceNativeRef, source) };
  }

  function scopeAgent(a: Agent, source: string): Agent {
    const id = (v: string) => scoped(source, v);
    const pending = a.pendingExecutorSwitch;
    return {
      ...a,
      id: id(a.id),
      workspaceId: id(a.workspaceId),
      executor: id(a.executor),
      parentId: a.parentId && id(a.parentId),
      ...(a.spawnedByAgentId !== undefined ? { spawnedByAgentId: a.spawnedByAgentId && id(a.spawnedByAgentId) } : {}),
      nativeRef: a.nativeRef && scopeNativeRef(a.nativeRef, source),
      ...(a.nativeSessions ? { nativeSessions: a.nativeSessions.map((s) => scopeNativeRef(s, source)) } : {}),
      ...(a.pendingNativeFork ? { pendingNativeFork: scopeNativeFork(a.pendingNativeFork, source) } : {}),
      ...(pending
        ? {
            pendingExecutorSwitch: {
              ...pending,
              fromExecutor: id(pending.fromExecutor),
              fromNativeRef: pending.fromNativeRef && scopeNativeRef(pending.fromNativeRef, source),
              ...(pending.fromPendingNativeFork
                ? { fromPendingNativeFork: scopeNativeFork(pending.fromPendingNativeFork, source) }
                : {}),
              ...(pending.resumeTargetRef ? { resumeTargetRef: scopeNativeRef(pending.resumeTargetRef, source) } : {}),
            },
          }
        : {}),
      ...(a.nativeSubagent
        ? { nativeSubagent: { ...a.nativeSubagent, ownerAgentId: id(a.nativeSubagent.ownerAgentId) } }
        : {}),
      forkOf: a.forkOf && id(a.forkOf),
      ...(a.forkSourceTurnId ? { forkSourceTurnId: id(a.forkSourceTurnId) } : {}),
      ...(a.autoResumeState
        ? { autoResumeState: { ...a.autoResumeState, rootTurnId: id(a.autoResumeState.rootTurnId) } }
        : {}),
      ...(a.coordinationId ? { coordinationId: id(a.coordinationId) } : {}),
      ...(a.assignmentId ? { assignmentId: id(a.assignmentId) } : {}),
    };
  }

  function scopeItemWithSource(item: Item, source: string): Item {
    const id = (v: string) => scoped(source, v);
    switch (item.kind) {
      case "user_message":
      case "follow_up": {
        const hasScopableMention = item.mentions.some(
          (m) => (m.kind === "agent" || m.kind === "worktree") && Boolean(m.ref) && !m.ref.includes("~"),
        );
        return {
          ...item,
          agentId: id(item.agentId),
          ...(hasScopableMention
            ? {
                mentions: item.mentions.map((m) =>
                  (m.kind === "agent" || m.kind === "worktree") && m.ref && !m.ref.includes("~")
                    ? { ...m, ref: id(m.ref) }
                    : m,
                ),
              }
            : {}),
          ...(item.attachments?.length
            ? { attachments: item.attachments.map((att) => ({ ...att, id: id(att.id) })) }
            : {}),
        };
      }
      case "delegation": {
        const targetSrc = sourceForHostId(item.targetHostId, source);
        return {
          ...item,
          agentId: id(item.agentId),
          assignmentId: id(item.assignmentId),
          coordinationId: id(item.coordinationId),
          targetAgentId: item.targetAgentId && scoped(targetSrc, item.targetAgentId),
          targetWorkspaceId: scoped(targetSrc, item.targetWorkspaceId),
          executor: scoped(targetSrc, item.executor),
        };
      }
      case "agent_report":
        return {
          ...item,
          agentId: id(item.agentId),
          reportId: id(item.reportId),
          assignmentId: item.assignmentId && id(item.assignmentId),
        };
      case "cross_question":
        return {
          ...item,
          agentId: id(item.agentId),
          questionId: id(item.questionId),
          coordinationId: item.coordinationId && id(item.coordinationId),
          fromAgentId: id(item.fromAgentId),
          toAgentId: id(item.toAgentId),
        };
      case "worktree_op":
        return {
          ...item,
          agentId: id(item.agentId),
          operationId: id(item.operationId),
          sourceWorkspaceId: item.sourceWorkspaceId && id(item.sourceWorkspaceId),
          targetWorkspaceId: item.targetWorkspaceId && id(item.targetWorkspaceId),
          ...(item.targetAgentId ? { targetAgentId: id(item.targetAgentId) } : {}),
        };
      case "computer_activity":
        return {
          ...item,
          agentId: id(item.agentId),
          sessionId: id(item.sessionId),
          ...(item.handoff ? { handoff: { ...item.handoff, agentId: id(item.handoff.agentId) } } : {}),
          ...(item.previewAttachmentId ? { previewAttachmentId: id(item.previewAttachmentId) } : {}),
          ...(item.recordingAttachmentId ? { recordingAttachmentId: id(item.recordingAttachmentId) } : {}),
        };
      case "fork_marker":
        return {
          ...item,
          agentId: id(item.agentId),
          sourceAgentId: id(item.sourceAgentId),
        };
      case "subagent":
        return {
          ...item,
          agentId: id(item.agentId),
          ...(item.childAgentId ? { childAgentId: id(item.childAgentId) } : {}),
        };
      case "carried_context":
        return {
          ...item,
          agentId: id(item.agentId),
          bundle: scopeCarriedContextBundle(item.bundle, source),
          injectedTurnId: item.injectedTurnId ? id(item.injectedTurnId) : null,
          ...(item.switchMeta
            ? {
                switchMeta: {
                  ...item.switchMeta,
                  fromExecutor: id(item.switchMeta.fromExecutor),
                  toExecutor: id(item.switchMeta.toExecutor),
                },
              }
            : {}),
        };
      default:
        return { ...item, agentId: id(item.agentId) };
    }
  }

  function project(entry: Entry): HostState {
    const raw = entry.store.getState();
    const source = sourceId(raw, entry.binding);
    if (!source) return raw;
    const oldProjection = projections.get(entry);
    const previous = oldProjection?.source === source ? oldProjection : undefined;
    const ready = entry.enabled && raw.connection === "live";
    // A transport outage says nothing about individual workspace directories.
    // Retain their reported availability and gate writes on the source connection.
    const workspaceUnavailable =
      entry.enabled && raw.connection !== "unauthorized" ? null : (raw.connectionError ?? "Disconnected from Host");
    if (previous && previous.state === raw && previous.enabled === entry.enabled) return previous.projected;

    const id = (value: string) => scoped(source, value);
    const old = previous?.state;
    const cached = previous?.projected;
    const itemCache = previous?.itemCache ?? new WeakMap<Item, Item>();
    const turnCache = previous?.turnCache ?? new WeakMap<Turn, Turn>();
    const agentCache = previous?.agentCache ?? new WeakMap<Agent, Agent>();
    const projectCache = previous?.projectCache ?? new WeakMap<Project, Project>();
    const workspaceCache =
      previous && previous.workspaceUnavailable === workspaceUnavailable
        ? previous.workspaceCache
        : new WeakMap<Workspace, Workspace>();
    const executorCache = previous?.executorCache ?? new WeakMap<ExecutorInfo, ExecutorInfo>();

    const projectExecutor = (info: ExecutorInfo): ExecutorInfo => {
      const hit = executorCache.get(info);
      if (hit) return hit;
      const next: ExecutorInfo = { ...info, id: id(info.id) };
      executorCache.set(info, next);
      return next;
    };

    const projectProject = (p: Project): Project => {
      const hit = projectCache.get(p);
      if (hit) return hit;
      const next: Project = { ...p, id: id(p.id) };
      projectCache.set(p, next);
      return next;
    };

    const projectWorkspace = (ws: Workspace): Workspace => {
      const hit = workspaceCache.get(ws);
      if (hit) return hit;
      const next: Workspace = {
        ...ws,
        id: id(ws.id),
        projectId: id(ws.projectId),
        ...(ws.originWorkspaceId ? { originWorkspaceId: id(ws.originWorkspaceId) } : {}),
        ...(ws.createdByAgentId ? { createdByAgentId: id(ws.createdByAgentId) } : {}),
        ...(ws.linkedAgentId ? { linkedAgentId: id(ws.linkedAgentId) } : {}),
        unavailable: ws.unavailable ?? workspaceUnavailable,
      };
      workspaceCache.set(ws, next);
      return next;
    };

    const projectAgent = (a: Agent): Agent => {
      const hit = agentCache.get(a);
      if (hit) return hit;
      const next = scopeAgent(a, source);
      agentCache.set(a, next);
      return next;
    };

    const projectTurn = (turn: Turn): Turn => {
      const hit = turnCache.get(turn);
      if (hit) return hit;
      const next: Turn = {
        ...turn,
        agentId: id(turn.agentId),
        ...(turn.executor ? { executor: id(turn.executor) } : {}),
        ...(turn.autoResumeOfTurnId ? { autoResumeOfTurnId: id(turn.autoResumeOfTurnId) } : {}),
        ...(turn.usage
          ? { usage: { ...turn.usage, agentId: id(turn.usage.agentId), executor: id(turn.usage.executor) } }
          : {}),
      };
      turnCache.set(turn, next);
      return next;
    };

    const projectItem = (item: Item): Item => {
      const hit = itemCache.get(item);
      if (hit) return hit;
      const next = scopeItemWithSource(item, source);
      itemCache.set(item, next);
      return next;
    };

    const schedule = (row: Schedule): Schedule => ({
      ...row,
      id: id(row.id),
      workspaceId: row.workspaceId === null ? null : id(row.workspaceId),
      ...(row.companionId !== undefined ? { companionId: row.companionId === null ? null : id(row.companionId) } : {}),
      ...(row.triggerId !== undefined ? { triggerId: row.triggerId === null ? null : id(row.triggerId) } : {}),
      target:
        row.target.kind === "agent"
          ? { ...row.target, agentId: id(row.target.agentId) }
          : row.target.kind === "companion_trigger"
            ? { ...row.target, companionId: id(row.target.companionId), triggerId: id(row.target.triggerId) }
            : { ...row.target, executor: id(row.target.executor) },
    });

    const projectItemsIncremental = (
      items: readonly Item[],
      priorRawItems: readonly Item[] | undefined,
      priorProjItems: readonly Item[] | undefined,
    ): Item[] => {
      if (priorProjItems && priorRawItems === items) return priorProjItems as Item[];
      if (priorProjItems && priorRawItems && priorRawItems.length === items.length) {
        let changedAt = items.length - 1;
        while (changedAt >= 0 && items[changedAt] === priorRawItems[changedAt]) changedAt--;
        if (changedAt < 0) return priorProjItems as Item[];
        const copy = priorProjItems.slice();
        for (let i = changedAt; i < items.length; i++) {
          const item = items[i];
          if (item) copy[i] = projectItem(item);
        }
        return copy;
      }
      return items.map(projectItem);
    };

    const projectedConversations: HostState["conversations"] =
      cached && old?.conversations === raw.conversations
        ? cached.conversations
        : Object.fromEntries(
            Object.entries(raw.conversations).map(([agentId, conversation]) => {
              const scopedId = id(agentId);
              const priorProj = cached?.conversations[scopedId];
              const priorRaw = old?.conversations[agentId];
              if (priorProj && priorRaw === conversation) {
                return [scopedId, priorProj];
              }
              const projected = {
                ...conversation,
                turns:
                  priorProj && priorRaw?.turns === conversation.turns
                    ? priorProj.turns
                    : conversation.turns.map(projectTurn),
                items: projectItemsIncremental(conversation.items, priorRaw?.items, priorProj?.items),
              };
              if (priorProj && priorRaw && conversationLayout(priorRaw) === conversationLayout(conversation)) {
                retainConversationLayout(projected, priorProj);
              }
              return [scopedId, projected];
            }),
          );

    const projected: HostState = {
      ...raw,
      host:
        cached && old?.host === raw.host && previous?.ready === ready
          ? cached.host
          : raw.host && { ...raw.host, kind: entry.binding ? "remote" : "local", status: ready ? "online" : "offline" },
      executors: cached && old?.executors === raw.executors ? cached.executors : raw.executors.map(projectExecutor),
      projects: cached && old?.projects === raw.projects ? cached.projects : raw.projects.map(projectProject),
      workspaces:
        cached && old?.workspaces === raw.workspaces && previous?.workspaceUnavailable === workspaceUnavailable
          ? cached.workspaces
          : raw.workspaces.map(projectWorkspace),
      agents: cached && old?.agents === raw.agents ? cached.agents : raw.agents.map(projectAgent),
      library:
        cached && old?.library === raw.library
          ? cached.library
          : raw.library.map((item) => ({
              ...item,
              id: id(item.id),
              targets: item.targets.map((target) => ({
                ...target,
                workspaceId: target.workspaceId === null ? null : id(target.workspaceId),
              })),
            })),
      conversations: projectedConversations,
      schedules: cached && old?.schedules === raw.schedules ? cached.schedules : raw.schedules.map(schedule),
      runs:
        cached && old?.runs === raw.runs
          ? cached.runs
          : raw.runs.map((run) => ({
              ...run,
              id: id(run.id),
              workspaceId: run.workspaceId === null ? null : id(run.workspaceId),
              ...(run.companionId !== undefined
                ? { companionId: run.companionId === null ? null : id(run.companionId) }
                : {}),
              ...(run.triggerId !== undefined ? { triggerId: run.triggerId === null ? null : id(run.triggerId) } : {}),
              scheduleId: run.scheduleId && id(run.scheduleId),
              agentId: run.agentId && id(run.agentId),
            })),
      companionDefaults:
        cached && old?.companionDefaults === raw.companionDefaults
          ? cached.companionDefaults
          : raw.companionDefaults
            ? {
                ...raw.companionDefaults,
                mainExecutor: raw.companionDefaults.mainExecutor && id(raw.companionDefaults.mainExecutor),
                workerExecutor: raw.companionDefaults.workerExecutor && id(raw.companionDefaults.workerExecutor),
              }
            : null,
      companions:
        cached && old?.companions === raw.companions
          ? cached.companions
          : raw.companions.map((p) => ({
              ...p,
              companionId: id(p.companionId),
            })),
      primaryCompanionId: raw.primaryCompanionId ? id(raw.primaryCompanionId) : null,
      companionConfigs: projectCompanionRecords(
        raw.companionConfigs,
        old?.companionConfigs,
        cached?.companionConfigs,
        id,
        scopeCompanionValue,
      ),
      companionConversations: projectCompanionRecords(
        raw.companionConversations,
        old?.companionConversations,
        cached?.companionConversations,
        id,
        scopeCompanionConversation,
      ),
      companionPhases: projectCompanionRecords(
        raw.companionPhases,
        old?.companionPhases,
        cached?.companionPhases,
        id,
        scopeCompanionValue,
      ),
      companionTurns: projectCompanionRecords(
        raw.companionTurns,
        old?.companionTurns,
        cached?.companionTurns,
        id,
        scopeCompanionList,
      ),
      companionPermissions: projectCompanionRecords(
        raw.companionPermissions,
        old?.companionPermissions,
        cached?.companionPermissions,
        id,
        scopeCompanionList,
      ),
      companionArtifacts: projectCompanionRecords(
        raw.companionArtifacts,
        old?.companionArtifacts,
        cached?.companionArtifacts,
        id,
        scopeCompanionList,
      ),
      companionLiveTraces: raw.companionLiveTraces ?? {},
      companionWorkers: projectCompanionRecords(
        raw.companionWorkers,
        old?.companionWorkers,
        cached?.companionWorkers,
        id,
        scopeCompanionList,
      ),
      companionDelegations: projectCompanionRecords(
        raw.companionDelegations,
        old?.companionDelegations,
        cached?.companionDelegations,
        id,
      ),
      companionMatters: projectCompanionRecords(
        raw.companionMatters,
        old?.companionMatters,
        cached?.companionMatters,
        id,
        scopeCompanionList,
      ),
      companionTriggers: projectCompanionRecords(
        raw.companionTriggers,
        old?.companionTriggers,
        cached?.companionTriggers,
        id,
        scopeCompanionList,
      ),
      companionTriggerRuns: projectCompanionRecords(
        raw.companionTriggerRuns,
        old?.companionTriggerRuns,
        cached?.companionTriggerRuns,
        id,
        scopeCompanionList,
      ),
      companionMemoryRuns: projectCompanionRecords(
        raw.companionMemoryRuns,
        old?.companionMemoryRuns,
        cached?.companionMemoryRuns,
        id,
        scopeCompanionList,
      ),
      companionNotifications: projectCompanionRecords(
        raw.companionNotifications,
        old?.companionNotifications,
        cached?.companionNotifications,
        id,
        scopeCompanionList,
      ),
      companionOutbox: projectCompanionRecords(
        raw.companionOutbox,
        old?.companionOutbox,
        cached?.companionOutbox,
        id,
        scopeCompanionList,
      ),
      companionDrafts: projectCompanionRecords(
        raw.companionDrafts,
        old?.companionDrafts,
        cached?.companionDrafts,
        id,
        scopeCompanionValue,
      ),
      companionHotMemory: projectCompanionRecords(
        raw.companionHotMemory,
        old?.companionHotMemory,
        cached?.companionHotMemory,
        id,
        scopeCompanionValue,
      ),
      assignments:
        cached && old?.assignments === raw.assignments
          ? (cached.assignments ?? [])
          : (raw.assignments ?? []).map((a) => scopeAssignment(a, source)),
      reports:
        cached && old?.reports === raw.reports
          ? (cached.reports ?? [])
          : (raw.reports ?? []).map((r) => scopeReport(r, source)),
      crossQuestions:
        cached && old?.crossQuestions === raw.crossQuestions
          ? (cached.crossQuestions ?? [])
          : (raw.crossQuestions ?? []).map((q) => scopeCrossQuestion(q, source)),
      worktreeOps:
        cached && old?.worktreeOps === raw.worktreeOps
          ? (cached.worktreeOps ?? [])
          : (raw.worktreeOps ?? []).map((op) => ({
              ...op,
              id: id(op.id),
              sourceWorkspaceId: op.sourceWorkspaceId ? id(op.sourceWorkspaceId) : null,
              workspaceId: op.workspaceId ? id(op.workspaceId) : null,
              projectId: op.projectId ? id(op.projectId) : null,
            })),
      computerSessions:
        cached && old?.computerSessions === raw.computerSessions
          ? (cached.computerSessions ?? [])
          : (raw.computerSessions ?? []).map((sess) => scopeComputerSession(sess, source)),
      terminals:
        cached && old?.terminals === raw.terminals
          ? (cached.terminals ?? [])
          : (raw.terminals ?? []).map((t) => scopeTerminal(t, source)),
      browserSessions:
        cached && old?.browserSessions === raw.browserSessions
          ? (cached.browserSessions ?? [])
          : (raw.browserSessions ?? []).map((sess) => scopeBrowserSession(sess, source)),
      specs:
        cached && old?.specs === raw.specs
          ? (cached.specs ?? [])
          : (raw.specs ?? []).map((sp) => ({
              ...sp,
              id: id(sp.id),
              projectId: sp.projectId ? id(sp.projectId) : null,
              workspaceId: sp.workspaceId ? id(sp.workspaceId) : null,
              linkedAgentIds: sp.linkedAgentIds.map(id),
              coordinationId: sp.coordinationId ? id(sp.coordinationId) : null,
              lastVerify: sp.lastVerify
                ? { ...sp.lastVerify, agentId: sp.lastVerify.agentId ? id(sp.lastVerify.agentId) : null }
                : null,
            })),
      notifications:
        cached && old?.notifications === raw.notifications
          ? (cached.notifications ?? [])
          : (raw.notifications ?? []).map((n) => ({
              ...n,
              id: id(n.id),
              workspaceId: n.workspaceId ? id(n.workspaceId) : null,
              agentId: n.agentId ? id(n.agentId) : null,
              companionId: n.companionId ? id(n.companionId) : null,
              scheduleId: n.scheduleId ? id(n.scheduleId) : null,
              runId: n.runId ? id(n.runId) : null,
            })),
      pendingPreviews:
        cached && old?.pendingPreviews === raw.pendingPreviews
          ? (cached.pendingPreviews ?? {})
          : Object.fromEntries(
              Object.entries(raw.pendingPreviews ?? {}).map(([agentId, preview]) => [id(agentId), preview]),
            ),
      peerHosts: raw.peerHosts ?? [],
      changesByWorkspace:
        cached && old?.changesByWorkspace === raw.changesByWorkspace
          ? cached.changesByWorkspace
          : Object.fromEntries(
              Object.entries(raw.changesByWorkspace).map(([workspaceId, row]) => [id(workspaceId), row]),
            ),
    };
    projections.set(entry, {
      source,
      state: raw,
      enabled: entry.enabled,
      ready,
      workspaceUnavailable,
      projected,
      itemCache,
      turnCache,
      agentCache,
      projectCache,
      workspaceCache,
      executorCache,
    });
    return projected;
  }

  function summary(entry: Entry): HostSourceSummary {
    let memo = summaryMemos.get(entry);
    if (!memo) {
      memo = createMemo<HostSourceSummary>();
      summaryMemos.set(entry, memo);
    }
    const raw = entry.store.getState();
    const ref = sourceId(raw, entry.binding);
    const host = project(entry).host;
    const path = entry.transport?.path() ?? null;
    const directState = entry.transport?.directState();
    const directDiagnostics = entry.transport?.directDiagnostics?.();
    const observations = entry.transport?.observations() ?? NO_OBSERVATIONS;
    const observedAt = entry.cached?.observedAt ?? null;
    const connection = entry.enabled
      ? raw.connection
      : raw.connection === "unauthorized"
        ? "unauthorized"
        : "reconnecting";
    const silentReconnectGrace = entry.enabled && Boolean(raw.silentReconnectGrace);
    const error = raw.connectionError;
    const syncWarnings = raw.syncWarnings;
    const rttMs = entry.transport
      ? entry.transport.activeRttMs()
      : connection === "live" && localLatency?.origin === localClient.baseUrl
        ? localLatency.ms
        : null;
    const linkQuality = entry.transport?.linkQuality?.();
    const storeLastActivity = entry.store.lastActivityAt?.() ?? 0;
    const transportLastActivity = entry.transport?.lastActivityAt?.() ?? 0;
    const syncedCandidate = Math.max(storeLastActivity, transportLastActivity, linkQuality?.lastSyncedAt ?? 0);
    const lastSyncedAt = syncedCandidate > 0 ? syncedCandidate : observedAt;
    return memo(
      [
        entry.key,
        ref,
        host,
        entry.enabled,
        entry.binding,
        path,
        directState,
        directDiagnostics?.state,
        directDiagnostics?.reason,
        directDiagnostics?.natProfile,
        directDiagnostics?.transportMode,
        directDiagnostics?.directRttMs,
        directDiagnostics?.jitterMs,
        directDiagnostics?.discoLossRate,
        directDiagnostics?.hedgedFallbackCount,
        directDiagnostics?.retryAt,
        directDiagnostics?.attemptCount,
        linkQuality?.grade,
        linkQuality?.srttMs,
        linkQuality?.jitterMs,
        linkQuality?.lossRate,
        linkQuality?.constrained,
        linkQuality?.reason,
        linkQuality?.hedgedFallbacks,
        observations,
        observedAt,
        connection,
        silentReconnectGrace,
        error,
        syncWarnings,
        rttMs,
      ],
      () => ({
        key: entry.key,
        reference: ref,
        host,
        local: !entry.binding,
        enabled: entry.enabled,
        name: raw.host?.name ?? entry.binding?.name ?? null,
        ...(entry.binding?.alias ? { alias: entry.binding.alias } : {}),
        ...(entry.binding?.publicKey ? { publicKey: entry.binding.publicKey } : {}),
        ...(entry.binding
          ? {
              routeEndpoints: entry.binding.routes.map((route) => ({ kind: route.kind, origin: route.origin })),
              lanAccess: !entry.binding.grant.paths.includes("lan")
                ? ("not_granted" as const)
                : entry.binding.syncedLanOrigins === null
                  ? ("disabled" as const)
                  : ("allowed" as const),
            }
          : {}),
        paths: [...new Set(entry.binding?.routes.map((p) => p.kind) ?? [])],
        mode: entry.binding?.mode ?? "auto",
        path,
        ...(directState ? { directState } : {}),
        ...(directDiagnostics ? { directDiagnostics } : {}),
        ...(linkQuality ? { linkQuality } : {}),
        ...(lastSyncedAt !== null ? { lastSyncedAt } : {}),
        ...(entry.binding?.routes.some((r) => r.kind === "relay") && {
          allowNatTraversal: entry.binding.allowNatTraversal !== false,
        }),
        observations,
        observedAt,
        capabilities: entry.binding?.grant.capabilities ?? null,
        authorization: entry.binding
          ? {
              device: entry.binding.grant.name,
              expiresAt: entry.binding.grant.expiresAt,
              scope: entry.binding.grant.scope,
              workspaces: entry.binding.grant.workspaceIds.length,
            }
          : null,
        connection,
        ...(silentReconnectGrace ? { silentReconnectGrace: true } : {}),
        error,
        ...(syncWarnings && syncWarnings.length > 0 ? { syncWarnings } : {}),
        rttMs,
      }),
    );
  }

  function compose(): HostState {
    const values = [...entries.values()];
    const many = values.map(project);
    const base = project(primaryEntry());
    const rawSummaries = values.map(summary);
    const hostSources = memoHostSources(rawSummaries, () => {
      const names = new Map<string, number>();
      for (const { name } of rawSummaries) if (name) names.set(name, (names.get(name) ?? 0) + 1);
      return rawSummaries.map((src) =>
        src.name && (names.get(src.name) ?? 0) > 1
          ? { ...src, name: `${src.name} · ${(src.host?.id ?? src.key).slice(0, 8)}` }
          : src,
      );
    });

    const only = many.length === 1 ? many[0] : undefined;
    const online = many.some((s, index) => s.connection === "live" && values[index]?.enabled);
    const executors = memoExecutors(
      many.map((s) => s.executors),
      () => (only ? only.executors : many.flatMap((s) => s.executors)),
    );
    const projects = memoProjects(
      many.map((s) => s.projects),
      () => (only ? only.projects : many.flatMap((s) => s.projects)),
    );
    const workspaces = memoWorkspaces(
      many.map((s) => s.workspaces),
      () => (only ? only.workspaces : many.flatMap((s) => s.workspaces)),
    );
    const compositeProjects = memoCompositeProjects(
      [
        projects,
        workspaces,
        ...values.map((v) => v.key),
        ...values.map((v) => v.store.getState().host?.id ?? v.binding?.hostId ?? ""),
      ],
      () =>
        buildCompositeProjects(projects, workspaces, undefined, (projectId) => {
          const idx = projectId.indexOf("~");
          const src =
            idx > 0
              ? hostSources.find(
                  (s) =>
                    s.reference === projectId.slice(0, idx) ||
                    s.key === projectId.slice(0, idx) ||
                    s.host?.id === projectId.slice(0, idx),
                )
              : (hostSources.find((s) => s.local) ?? hostSources[0]);
          return src ? { ...(src.host?.id ? { hostId: src.host.id } : {}), key: src.key } : undefined;
        }),
    );
    const agents = memoAgents(
      many.map((s) => s.agents),
      () => (only ? only.agents : many.flatMap((s) => s.agents)),
    );
    const library = memoLibrary(
      many.map((s) => s.library),
      () => (only ? only.library : many.flatMap((s) => s.library)),
    );
    const schedules = memoSchedules(
      many.map((s) => s.schedules),
      () => (only ? only.schedules : many.flatMap((s) => s.schedules)),
    );
    const runs = memoRuns(
      many.map((s) => s.runs),
      () => (only ? only.runs : many.flatMap((s) => s.runs)),
    );
    const assignments = memoAssignments(
      many.map((s) => s.assignments),
      () => (only ? (only.assignments ?? []) : many.flatMap((s) => s.assignments ?? [])),
    );
    const reports = memoReports(
      many.map((s) => s.reports),
      () => (only ? (only.reports ?? []) : many.flatMap((s) => s.reports ?? [])),
    );
    const crossQuestions = memoCrossQuestions(
      many.map((s) => s.crossQuestions),
      () => (only ? (only.crossQuestions ?? []) : many.flatMap((s) => s.crossQuestions ?? [])),
    );
    const worktreeOps = memoWorktreeOps(
      many.map((s) => s.worktreeOps),
      () => (only ? (only.worktreeOps ?? []) : many.flatMap((s) => s.worktreeOps ?? [])),
    );
    const gitCloneProgress = memoGitCloneProgress(
      many.map((s) => s.gitCloneProgress),
      () => {
        if (only) return only.gitCloneProgress ?? {};
        const merged: Record<string, GitCloneProgressEvent> = {};
        for (let i = 0; i < many.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!s?.gitCloneProgress) continue;
          const src = entry ? sourceId(entry.store.getState(), entry.binding) : null;
          for (const [opId, ev] of Object.entries(s.gitCloneProgress)) {
            merged[opId] =
              src && ev.scope === "workspace"
                ? {
                    ...ev,
                    ...(ev.workspaceId ? { workspaceId: scoped(src, ev.workspaceId) } : {}),
                    ...(ev.projectId ? { projectId: scoped(src, ev.projectId) } : {}),
                  }
                : ev;
          }
        }
        return merged;
      },
    );
    const companions = memoCompanions(
      many.map((s) => s.companions),
      () => (only ? only.companions : many.flatMap((s) => s.companions)),
    );
    const companionsByHost = memoCompanionsByHost(
      [
        ...values.map((v) => v.binding?.hostId ?? v.store.getState().host?.id ?? v.key),
        ...many.map((s) => s.companions),
      ],
      () => {
        const map: Record<string, readonly CompanionSummary[]> = {};
        for (let i = 0; i < values.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!entry || !s) continue;
          const hid = s.host?.id ?? entry.binding?.hostId ?? entry.key;
          map[hid] = s.companions;
        }
        return map;
      },
    );
    const primaryCompanion =
      base.companions.find((p) => p.companionId === base.primaryCompanionId && p.status !== "archived") ??
      base.companions.find((p) => p.isPrimary && p.status !== "archived") ??
      companions.find((p) => p.isPrimary && p.status !== "archived") ??
      companions.find((p) => p.status !== "archived") ??
      companions[0] ??
      null;
    const capacityByHost = memoCapacityByHost(
      [
        ...values.map((v) => v.binding?.hostId ?? v.store.getState().host?.id ?? v.key),
        ...many.map((s) => s.capacity),
        refreshedCapacityVersion,
      ],
      () => {
        const map: Record<string, HostCapacitySnapshot | null> = {};
        for (let i = 0; i < values.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!entry || !s) continue;
          const hid = s.host?.id ?? entry.binding?.hostId ?? entry.key;
          map[hid] = refreshedCapacityByHost.get(hid) ?? s.capacity ?? null;
        }
        return map;
      },
    );
    const companionConfigs = memoCompanionConfigs(
      many.map((s) => s.companionConfigs),
      () => (only ? (only.companionConfigs ?? {}) : Object.assign({}, ...many.map((s) => s.companionConfigs ?? {}))),
    );
    const companionConversations = memoCompanionConversations(
      many.map((s) => s.companionConversations),
      () =>
        only
          ? (only.companionConversations ?? {})
          : Object.assign({}, ...many.map((s) => s.companionConversations ?? {})),
    );
    const companionPhases = memoCompanionPhases(
      many.map((s) => s.companionPhases),
      () => (only ? (only.companionPhases ?? {}) : Object.assign({}, ...many.map((s) => s.companionPhases ?? {}))),
    );
    const companionTurns = memoCompanionTurns(
      many.map((s) => s.companionTurns),
      () => (only ? (only.companionTurns ?? {}) : Object.assign({}, ...many.map((s) => s.companionTurns ?? {}))),
    );
    const companionPermissions = memoCompanionPermissions(
      many.map((s) => s.companionPermissions),
      () =>
        only ? (only.companionPermissions ?? {}) : Object.assign({}, ...many.map((s) => s.companionPermissions ?? {})),
    );
    const companionArtifacts = memoCompanionArtifacts(
      many.map((s) => s.companionArtifacts),
      () =>
        only ? (only.companionArtifacts ?? {}) : Object.assign({}, ...many.map((s) => s.companionArtifacts ?? {})),
    );
    const companionLiveTraces = memoCompanionLiveTraces(
      many.map((s) => s.companionLiveTraces),
      () =>
        only ? (only.companionLiveTraces ?? {}) : Object.assign({}, ...many.map((s) => s.companionLiveTraces ?? {})),
    );
    const companionWorkers = memoCompanionWorkers(
      many.map((s) => s.companionWorkers),
      () => (only ? (only.companionWorkers ?? {}) : Object.assign({}, ...many.map((s) => s.companionWorkers ?? {}))),
    );
    const companionDelegations = memoCompanionDelegations(
      many.map((s) => s.companionDelegations),
      () =>
        only ? (only.companionDelegations ?? {}) : Object.assign({}, ...many.map((s) => s.companionDelegations ?? {})),
    );
    const companionMatters = memoCompanionMatters(
      many.map((s) => s.companionMatters),
      () => (only ? (only.companionMatters ?? {}) : Object.assign({}, ...many.map((s) => s.companionMatters ?? {}))),
    );
    const companionTriggers = memoCompanionTriggers(
      many.map((s) => s.companionTriggers),
      () => (only ? (only.companionTriggers ?? {}) : Object.assign({}, ...many.map((s) => s.companionTriggers ?? {}))),
    );
    const companionTriggerRuns = memoCompanionTriggerRuns(
      many.map((s) => s.companionTriggerRuns),
      () =>
        only ? (only.companionTriggerRuns ?? {}) : Object.assign({}, ...many.map((s) => s.companionTriggerRuns ?? {})),
    );
    const companionMemoryRuns = memoCompanionMemoryRuns(
      many.map((s) => s.companionMemoryRuns),
      () =>
        only ? (only.companionMemoryRuns ?? {}) : Object.assign({}, ...many.map((s) => s.companionMemoryRuns ?? {})),
    );
    const companionNotifications = memoCompanionNotifications(
      many.map((s) => s.companionNotifications),
      () =>
        only
          ? (only.companionNotifications ?? {})
          : Object.assign({}, ...many.map((s) => s.companionNotifications ?? {})),
    );
    const companionOutbox = memoCompanionOutbox(
      many.map((s) => s.companionOutbox),
      () => (only ? (only.companionOutbox ?? {}) : Object.assign({}, ...many.map((s) => s.companionOutbox ?? {}))),
    );
    const companionDrafts = memoCompanionDrafts(
      many.map((s) => s.companionDrafts),
      () => (only ? (only.companionDrafts ?? {}) : Object.assign({}, ...many.map((s) => s.companionDrafts ?? {}))),
    );
    const companionHotMemory = memoCompanionHotMemory(
      many.map((s) => s.companionHotMemory),
      () =>
        only ? (only.companionHotMemory ?? {}) : Object.assign({}, ...many.map((s) => s.companionHotMemory ?? {})),
    );
    const specs = memoSpecs(
      many.map((s) => s.specs),
      () => (only ? (only.specs ?? []) : many.flatMap((s) => s.specs ?? []).sort((a, b) => b.updatedAt - a.updatedAt)),
    );
    const notifications = memoNotifications(
      many.map((s) => s.notifications),
      () =>
        only
          ? (only.notifications ?? [])
          : many
              .flatMap((s) => s.notifications ?? [])
              .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
              .slice(0, 200),
    );
    const pendingPreviews = memoPendingPreviews(
      many.map((s) => s.pendingPreviews),
      () => (only ? (only.pendingPreviews ?? {}) : Object.assign({}, ...many.map((s) => s.pendingPreviews ?? {}))),
    );
    const computerSessions = memoComputerSessions(
      many.map((s) => s.computerSessions),
      () => (only ? (only.computerSessions ?? []) : many.flatMap((s) => s.computerSessions ?? [])),
    );
    const terminals = memoTerminals(
      many.map((s) => s.terminals),
      () => (only ? (only.terminals ?? []) : many.flatMap((s) => s.terminals ?? [])),
    );
    const browserSessions = memoBrowserSessions(
      many.map((s) => s.browserSessions),
      () => (only ? (only.browserSessions ?? []) : many.flatMap((s) => s.browserSessions ?? [])),
    );
    const computerSettings = memoComputerSettings([base.computerSettings], () => base.computerSettings);
    const userPreferencesByHost = memoUserPrefsByHost(
      [
        ...values.map((v) => v.binding?.hostId ?? v.store.getState().host?.id ?? v.key),
        ...many.map((s) => s.userPreferences ?? null),
      ],
      () => {
        const map: Record<string, UserPreferencesDocument | null> = {};
        for (let i = 0; i < values.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!entry || !s) continue;
          const hid = s.host?.id ?? entry.binding?.hostId ?? entry.key;
          map[hid] = s.userPreferences ?? null;
        }
        return map;
      },
    );
    const permissionSettingsByHost = memoPermissionSettingsByHost(
      [...values.map((entry) => entry.key), ...many.map((s) => s.permissionSettings)],
      () => Object.fromEntries(values.map((entry, index) => [entry.key, many[index]?.permissionSettings])),
    );
    const autoResumeSettingsByHost = memoAutoResumeByHost(
      [
        ...values.map((v) => v.binding?.hostId ?? v.store.getState().host?.id ?? v.key),
        ...many.map((s) => s.autoResumeSettings),
      ],
      () => {
        const map: Record<string, AutoResumeSettings | undefined> = {};
        for (let i = 0; i < values.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!entry || !s) continue;
          const hid = s.host?.id ?? entry.binding?.hostId ?? entry.key;
          map[hid] = s.autoResumeSettings;
          map[entry.key] = s.autoResumeSettings;
        }
        return map;
      },
    );
    const worktreeDiscoverySettingsByHost = memoWorktreeDiscoveryByHost(
      [
        ...values.map((v) => v.binding?.hostId ?? v.store.getState().host?.id ?? v.key),
        ...many.map((s) => s.worktreeDiscoverySettings),
      ],
      () => {
        const map: Record<string, HostWorktreeDiscoverySettings | undefined> = {};
        for (let i = 0; i < values.length; i++) {
          const entry = values[i];
          const s = many[i];
          if (!entry || !s) continue;
          const hid = s.host?.id ?? entry.binding?.hostId ?? entry.key;
          map[hid] = s.worktreeDiscoverySettings;
          map[entry.key] = s.worktreeDiscoverySettings;
        }
        return map;
      },
    );
    const vaultCredentials = memoVaultCredentials([base.vaultCredentials], () => base.vaultCredentials);
    const agentProfiles = memoAgentProfiles([base.agentProfiles], () => base.agentProfiles);
    const executorBindings = memoExecutorBindings([base.executorBindings], () => base.executorBindings);
    const accountPools = memoAccountPools([base.accountPools], () => base.accountPools);
    const agentSoftware = memoAgentSoftware([base.agentSoftware], () => base.agentSoftware);
    const agentSoftwareLogs = memoAgentSoftwareLogs([base.agentSoftwareLogs], () => base.agentSoftwareLogs);
    const capacity = memoCapacity([base.capacity], () => base.capacity);
    const peerHosts = memoPeerHosts([base.peerHosts], () => base.peerHosts ?? []);
    const conversations = memoConversations(
      many.map((s) => s.conversations),
      () => only?.conversations ?? Object.assign({}, ...many.map((s) => s.conversations)),
    );
    const changesByWorkspace = memoChanges(
      many.map((s) => s.changesByWorkspace),
      () => only?.changesByWorkspace ?? Object.assign({}, ...many.map((s) => s.changesByWorkspace)),
    );

    const enabledEntries = values.filter((entry) => entry.enabled);
    const allUnauthorized =
      enabledEntries.length > 0 &&
      enabledEntries.every((entry) => entry.store.getState().connection === "unauthorized");
    const firstEnabledError =
      enabledEntries.find((entry) => entry.store.getState().connectionError)?.store.getState().connectionError ?? null;
    const aggregatedSyncWarnings = memoSyncWarnings(
      enabledEntries.map((entry) => entry.store.getState().syncWarnings ?? NO_SYNC_WARNINGS),
      () => {
        if (enabledEntries.length === 0) return NO_SYNC_WARNINGS;
        if (enabledEntries.length === 1) {
          return enabledEntries[0]?.store.getState().syncWarnings ?? NO_SYNC_WARNINGS;
        }
        const merged = enabledEntries.flatMap((entry) => entry.store.getState().syncWarnings ?? NO_SYNC_WARNINGS);
        return merged.length === 0 ? NO_SYNC_WARNINGS : merged;
      },
    );
    const hasArchivedTotal = many.some((s) => s.archivedAgentTotal !== undefined);
    const archivedAgentTotal = hasArchivedTotal
      ? many.reduce((sum, s) => sum + (s.archivedAgentTotal ?? s.agents.filter((a) => a.archived).length), 0)
      : undefined;

    return {
      ...base,
      host:
        base.host ??
        many.find((s, index) => values[index]?.enabled && s.host)?.host ??
        many.find((s) => s.host)?.host ??
        null,
      connection: online
        ? "live"
        : enabledEntries.some((entry) => entry.store.getState().connection === "connecting")
          ? "connecting"
          : allUnauthorized
            ? "unauthorized"
            : "reconnecting",
      connectionError: online
        ? null
        : remoteOnly
          ? values.length > 0
            ? firstEnabledError
            : null
          : base.connectionError,
      syncWarnings: aggregatedSyncWarnings,
      hostSources,
      executors,
      projects,
      workspaces,
      compositeProjects,
      agents,
      ...(archivedAgentTotal !== undefined ? { archivedAgentTotal } : {}),
      library,
      conversations,
      schedules,
      runs,
      assignments,
      reports,
      crossQuestions,
      worktreeOps,
      gitCloneProgress,
      peerHosts,
      companionDefaults: base.companionDefaults ?? null,
      companions,
      allCompanions: companions,
      companionsByHost,
      primaryCompanionId: base.primaryCompanionId ?? null,
      primaryCompanion,
      capacityByHost,
      userPreferencesByHost,
      permissionSettingsByHost,
      autoResumeSettingsByHost,
      worktreeDiscoverySettingsByHost,
      companionConfigs,
      companionConversations,
      companionPhases,
      companionTurns,
      companionPermissions,
      companionArtifacts,
      companionLiveTraces,
      companionWorkers,
      companionDelegations,
      companionMatters,
      companionTriggers,
      companionTriggerRuns,
      companionMemoryRuns,
      companionNotifications,
      companionOutbox,
      companionDrafts,
      companionHotMemory,
      silentReconnectGrace: enabledEntries.some((entry) => entry.store.getState().silentReconnectGrace),
      disconnectNoticeVisible:
        !online && enabledEntries.some((entry) => entry.store.getState().disconnectNoticeVisible),
      specs,
      notifications,
      pendingPreviews,
      deferredSlicesHydrated:
        enabledEntries.length > 0 &&
        enabledEntries.every((entry) => entry.store.getState().deferredSlicesHydrated !== false),
      computerSessions,
      terminals,
      browserSessions,
      ...(computerSettings !== undefined ? { computerSettings } : {}),
      ...(vaultCredentials !== undefined ? { vaultCredentials } : {}),
      ...(agentProfiles !== undefined ? { agentProfiles } : {}),
      ...(executorBindings !== undefined ? { executorBindings } : {}),
      ...(accountPools !== undefined ? { accountPools } : {}),
      ...(agentSoftware !== undefined ? { agentSoftware } : {}),
      ...(agentSoftwareLogs !== undefined ? { agentSoftwareLogs } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
      changesByWorkspace,
    };
  }

  function publish(treeChanged = true) {
    if (disposed) return;
    const prevConvs = state.conversations;
    const previous = state;
    state = compose();
    if (treeChanged) {
      for (const listener of treeListeners) listener();
    }
    if (state.conversations !== prevConvs) {
      for (const [agentId, set] of convListeners) {
        if (state.conversations[agentId] !== prevConvs[agentId]) {
          for (const listener of set) listener();
        }
      }
    }
    if (companionListeners.size && COMPANION_DETAIL_KEYS.some((key) => state[key] !== previous[key])) {
      for (const [companionId, set] of companionListeners) {
        if (COMPANION_DETAIL_KEYS.some((key) => state[key]?.[companionId] !== previous[key]?.[companionId])) {
          for (const listener of set) listener();
        }
      }
    }
    for (const listener of listeners) listener();
  }

  // ── Client Secure Relay (cross-Host CompanionDelegation with zero third-Host transitive hop) ──
  const relayedAcceptIds = new Set<string>();
  const relayedCancelIds = new Set<string>();
  const relayedReplyVersion = new Map<string, number>();
  const relayedResultVersion = new Map<string, number>();
  const sourceDelegations = new Map<string, { entry: Entry; delegation: CompanionDelegation }>();
  const targetDelegations = new Map<string, { entry: Entry; delegation: CompanionDelegation }>();
  const inflightRelayOps = new Map<string, Promise<void>>();

  function entryRealHostId(entry: Entry): string | null {
    return entry.store.getState().host?.id ?? entry.binding?.hostId ?? null;
  }

  function entryRealDataEpoch(entry: Entry): string | null {
    return entry.store.getState().host?.dataEpoch ?? entry.binding?.dataEpoch ?? null;
  }

  function entryHasCompanionCap(entry: Entry): boolean {
    if (!entry.binding) return true;
    return entry.binding.grant.capabilities.includes("operate");
  }

  function isEntryRelayAuthorized(entry: Entry): boolean {
    if (!entry.enabled) return false;
    const st = entry.store.getState();
    if (st.connection !== "live") return false;
    if (!entryHasCompanionCap(entry)) return false;
    return st.companionDefaults?.allowCrossHostDelegation === true;
  }

  function findLiveEntryByHostId(hostId: string): Entry | undefined {
    for (const candidate of entries.values()) {
      if (entryRealHostId(candidate) === hostId) return candidate;
    }
    return undefined;
  }

  function runRelayTask(opKey: string, fn: () => Promise<void>) {
    if (inflightRelayOps.has(opKey) || !running || disposed) return;
    const p = fn()
      .catch(() => {
        /* transient relay failure: retried on reconnect or next event */
      })
      .finally(() => {
        if (inflightRelayOps.get(opKey) === p) inflightRelayOps.delete(opKey);
      });
    inflightRelayOps.set(opKey, p);
  }

  function dispatchRelayReply(
    delegationId: string,
    targetEntry: Entry,
    toCompanionId: string,
    text: string,
    replyVersion: number,
    explicitCommandId?: string,
  ) {
    if ((relayedReplyVersion.get(delegationId) ?? 0) >= replyVersion) return;
    const opKey = `reply:${delegationId}:${replyVersion}`;
    if (inflightRelayOps.has(opKey) || !running || disposed) return;
    relayedReplyVersion.set(delegationId, replyVersion);
    runRelayTask(opKey, async () => {
      try {
        const receipt = await targetEntry.store.client.command(
          "companion.delegate.reply",
          { companionId: toCompanionId, delegationId, text },
          explicitCommandId ?? `relay-reply-${delegationId}-${replyVersion}`,
        );
        if (receipt.status !== "accepted") {
          if (relayedReplyVersion.get(delegationId) === replyVersion) {
            relayedReplyVersion.delete(delegationId);
          }
          return;
        }
        const existingTarget = targetDelegations.get(delegationId);
        if (existingTarget && existingTarget.delegation.status === "needs_input") {
          targetDelegations.set(delegationId, {
            entry: existingTarget.entry,
            delegation: { ...existingTarget.delegation, status: "running" },
          });
        }
      } catch (err) {
        if (relayedReplyVersion.get(delegationId) === replyVersion) {
          relayedReplyVersion.delete(delegationId);
        }
        throw err;
      }
    });
  }

  function maybeRelayReply(delegationId: string) {
    const src = sourceDelegations.get(delegationId);
    const tgt = targetDelegations.get(delegationId);
    if (!src || !tgt || src.entry === tgt.entry) return;
    if (!isEntryRelayAuthorized(src.entry) || !isEntryRelayAuthorized(tgt.entry)) return;
    const fromDel = src.delegation;
    const toDel = tgt.delegation;
    const sourceHostId = entryRealHostId(src.entry);
    const targetHostId = entryRealHostId(tgt.entry);
    if (!sourceHostId || !targetHostId) return;
    if (fromDel.fromCompanion.hostId !== sourceHostId || fromDel.toCompanion.hostId !== targetHostId) return;
    if (toDel.fromCompanion.hostId !== sourceHostId || toDel.toCompanion.hostId !== targetHostId) return;
    const sourceEpoch = entryRealDataEpoch(src.entry);
    const targetEpoch = entryRealDataEpoch(tgt.entry);
    if (sourceEpoch && fromDel.fromCompanion.dataEpoch && sourceEpoch !== fromDel.fromCompanion.dataEpoch) return;
    if (targetEpoch && fromDel.toCompanion.dataEpoch && targetEpoch !== fromDel.toCompanion.dataEpoch) return;

    if (
      fromDel.status === "running" &&
      fromDel.needsInputPrompt &&
      toDel.status === "needs_input" &&
      fromDel.version > toDel.version &&
      (relayedReplyVersion.get(delegationId) ?? 0) < fromDel.version
    ) {
      dispatchRelayReply(
        delegationId,
        tgt.entry,
        fromDel.toCompanion.companionId,
        fromDel.needsInputPrompt,
        fromDel.version,
      );
    }
  }

  const MAX_RELAY_TRACKED = 256;
  const trimRelaySet = (s: Set<string>) => {
    while (s.size > MAX_RELAY_TRACKED) {
      const oldest = s.values().next().value;
      if (oldest === undefined) break;
      s.delete(oldest);
    }
  };
  const trimRelayMap = <V>(m: Map<string, V>) => {
    while (m.size > MAX_RELAY_TRACKED) {
      const oldest = m.keys().next().value;
      if (oldest === undefined) break;
      m.delete(oldest);
    }
  };

  function recordObservedRelayDelegation(observerEntry: Entry, d: CompanionDelegation) {
    if (d.transportMode !== "client_relay") return;
    const observerHostId = entryRealHostId(observerEntry);
    if (!observerHostId) return;
    if (observerHostId === d.fromCompanion.hostId) {
      const prev = sourceDelegations.get(d.delegationId);
      if (!prev || prev.entry !== observerEntry || d.version >= prev.delegation.version) {
        sourceDelegations.delete(d.delegationId);
        sourceDelegations.set(d.delegationId, { entry: observerEntry, delegation: d });
        trimRelayMap(sourceDelegations);
      }
    } else if (observerHostId === d.toCompanion.hostId) {
      const prev = targetDelegations.get(d.delegationId);
      if (!prev || prev.entry !== observerEntry || d.version >= prev.delegation.version) {
        targetDelegations.delete(d.delegationId);
        targetDelegations.set(d.delegationId, { entry: observerEntry, delegation: d });
        trimRelayMap(targetDelegations);
      }
    }
  }

  function processRelayDelegation(observerEntry: Entry, d: CompanionDelegation) {
    if (!running || disposed || d.transportMode !== "client_relay") return;
    const observerHostId = entryRealHostId(observerEntry);
    if (!observerHostId) return;
    recordObservedRelayDelegation(observerEntry, d);

    // Zero third-Host transitive hop: observer MUST be either the originating Host or the target Host.
    if (observerHostId === d.fromCompanion.hostId) {
      const targetEntry = findLiveEntryByHostId(d.toCompanion.hostId);
      if (!targetEntry || targetEntry === observerEntry) return;
      if (!isEntryRelayAuthorized(observerEntry) || !isEntryRelayAuthorized(targetEntry)) return;
      const targetEpoch = entryRealDataEpoch(targetEntry);
      if (targetEpoch && d.toCompanion.dataEpoch && targetEpoch !== d.toCompanion.dataEpoch) return;

      if (d.status === "pending_delivery" && !relayedAcceptIds.has(d.delegationId)) {
        runRelayTask(`accept:${d.delegationId}`, async () => {
          const attachments: Array<{
            name: string;
            mime: string;
            sizeBytes: number;
            sha256: string;
            contentBase64: string;
          }> = [];
          if (!d.cancelRequested && d.attachments.length > 0 && observerEntry.store.client.companion) {
            for (const att of d.attachments) {
              const blob = await observerEntry.store.client.companion.delegationAttachment(
                d.fromCompanion.companionId,
                d.delegationId,
                att.name,
              );
              const bytes = new Uint8Array(await blob.arrayBuffer());
              attachments.push({
                name: att.name,
                mime: att.mime,
                sizeBytes: bytes.byteLength,
                sha256: att.sha256,
                contentBase64: bytesToBase64(bytes),
              });
            }
          }
          const receipt = await targetEntry.store.client.command(
            "companion.delegate.relayAccept",
            {
              delegation: d,
              ...(attachments.length > 0
                ? { attachments: attachments as CommandInput<"companion.delegate.relayAccept">["attachments"] }
                : {}),
            },
            `relay-accept-${d.delegationId}`,
          );
          if (receipt.status === "accepted") {
            relayedAcceptIds.add(d.delegationId);
            trimRelaySet(relayedAcceptIds);
          }
        });
      }

      if (
        d.cancelRequested &&
        !relayedCancelIds.has(d.delegationId) &&
        d.status !== "completed" &&
        d.status !== "failed"
      ) {
        runRelayTask(`cancel:${d.delegationId}`, async () => {
          const receipt = await targetEntry.store.client.command(
            "companion.delegate.cancel",
            { companionId: d.toCompanion.companionId, delegationId: d.delegationId },
            `relay-cancel-${d.delegationId}`,
          );
          if (receipt.status === "accepted") {
            relayedCancelIds.add(d.delegationId);
            trimRelaySet(relayedCancelIds);
          }
        });
      }

      if (d.status === "running" && d.needsInputPrompt) {
        if (targetDelegations.has(d.delegationId)) {
          maybeRelayReply(d.delegationId);
        } else {
          void syncRelayDelegationsForEntry(targetEntry);
        }
      }
      return;
    }

    if (observerHostId === d.toCompanion.hostId) {
      const sourceEntry = findLiveEntryByHostId(d.fromCompanion.hostId);
      if (!sourceEntry || sourceEntry === observerEntry) return;
      if (!isEntryRelayAuthorized(observerEntry) || !isEntryRelayAuthorized(sourceEntry)) return;
      const sourceEpoch = entryRealDataEpoch(sourceEntry);
      if (sourceEpoch && d.fromCompanion.dataEpoch && sourceEpoch !== d.fromCompanion.dataEpoch) return;

      if (d.status === "needs_input") {
        if (sourceDelegations.has(d.delegationId)) {
          maybeRelayReply(d.delegationId);
        } else {
          void syncRelayDelegationsForEntry(sourceEntry);
        }
      }
      if (
        (d.status === "completed" || d.status === "failed" || d.status === "needs_input" || d.status === "cancelled") &&
        (relayedResultVersion.get(d.delegationId) ?? -1) < d.version
      ) {
        const ver = d.version;
        runRelayTask(`result:${d.delegationId}:${ver}`, async () => {
          const resultArtifacts: Array<{
            name: string;
            mime: string;
            sizeBytes: number;
            sha256: string;
            immutableRelPath: string;
            contentBase64: string;
          }> = [];
          if (d.resultArtifacts.length > 0 && observerEntry.store.client.companion) {
            for (const art of d.resultArtifacts) {
              const blob = await observerEntry.store.client.companion.relayDelegationArtifact(d.delegationId, art.name);
              const bytes = new Uint8Array(await blob.arrayBuffer());
              resultArtifacts.push({
                name: art.name,
                mime: art.mime,
                sizeBytes: bytes.byteLength,
                sha256: art.sha256,
                immutableRelPath: art.immutableRelPath,
                contentBase64: bytesToBase64(bytes),
              });
            }
          }
          const receipt = await sourceEntry.store.client.command(
            "companion.delegate.relayDeliverResult",
            {
              delegationId: d.delegationId,
              version: ver,
              status: d.status as "completed" | "failed" | "needs_input" | "cancelled",
              resultSummary: d.resultSummary,
              needsInputPrompt: d.needsInputPrompt,
              ...(resultArtifacts.length > 0 ? { resultArtifacts } : {}),
            },
            `relay-result-${d.delegationId}-${ver}`,
          );
          if (receipt.status === "accepted") {
            relayedResultVersion.set(d.delegationId, ver);
            trimRelayMap(relayedResultVersion);
          }
        });
      }
    }
  }

  async function fetchRelayDelegationsForEntry(entry: Entry): Promise<CompanionDelegation[]> {
    if (!running || disposed || !isEntryRelayAuthorized(entry) || !entry.store.client.companion) return [];
    const companions = entry.store.getState().companions;
    const out: CompanionDelegation[] = [];
    for (const p of companions) {
      try {
        const list = await entry.store.client.companion.delegations(p.companionId);
        if (!running || disposed) return out;
        for (const d of list) {
          if (d.transportMode === "client_relay") {
            recordObservedRelayDelegation(entry, d);
            out.push(d);
          }
        }
      } catch {
        /* ignore transient fetch failure */
      }
    }
    return out;
  }

  function syncRelayDelegationsForEntry(entry: Entry) {
    return fetchRelayDelegationsForEntry(entry).then((list) => {
      if (!running || disposed) return;
      for (const d of list) {
        processRelayDelegation(entry, d);
      }
    });
  }

  let relaySyncTimer: ReturnType<typeof setTimeout> | null = null;
  let relaySyncInFlight = false;
  let relaySyncQueued = false;

  function syncAllRelayDelegations() {
    if (!running || disposed) return;
    // Client-side Companion delegation relay requires at least 2 live relay-authorized Hosts.
    let relayCapableHosts = 0;
    for (const entry of entries.values()) {
      if (isEntryRelayAuthorized(entry)) relayCapableHosts++;
      if (relayCapableHosts >= 2) break;
    }
    if (relayCapableHosts < 2) return;
    if (relaySyncInFlight) {
      relaySyncQueued = true;
      return;
    }
    if (relaySyncTimer !== null) return;
    relaySyncTimer = setTimeout(() => {
      relaySyncTimer = null;
      if (!running || disposed) return;
      relaySyncInFlight = true;
      relaySyncQueued = false;
      const liveEntries = [...entries.values()];
      void Promise.all(liveEntries.map(async (entry) => ({ entry, list: await fetchRelayDelegationsForEntry(entry) })))
        .then((results) => {
          if (!running || disposed) return;
          for (const { entry, list } of results) {
            for (const d of list) {
              processRelayDelegation(entry, d);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          relaySyncInFlight = false;
          if (relaySyncQueued && running && !disposed) {
            relaySyncQueued = false;
            syncAllRelayDelegations();
          }
        });
    }, 250);
  }

  function changeBindings(update: () => Promise<void>): Promise<void> {
    const current = bindingChanges.then(update);
    bindingChanges = current.catch(() => {});
    return current;
  }

  function persist(key: string, row?: HostRows[number]) {
    if (options.saveBinding) return options.saveBinding(key, row);
    const bindings: HostRows = [...entries.values()].flatMap((entry) =>
      entry.binding && entry.key !== key
        ? [{ binding: entry.binding, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) }]
        : [],
    );
    if (row) bindings.push(row);
    return options.saveBindings?.(bindings);
  }

  function publishConvFastPath(entry: Entry, raw: HostState, convIds: readonly string[]): boolean {
    const startedAt = clientPerfStart();
    const finish = (result: boolean, changed = 0): boolean => {
      clientPerfEnd("hostDirectory.projection", startedAt, { count: convIds.length, changed });
      return result;
    };
    if (disposed || convIds.length === 0) return finish(false);
    const source = sourceId(raw, entry.binding);
    const touchedScopedIds: string[] = [];
    let nextStateConvs: Record<string, ConversationState> | null = null;

    if (!source) {
      for (const agentId of convIds) {
        const nextConv = raw.conversations[agentId];
        if (state.conversations[agentId] === nextConv) continue;
        if (!nextStateConvs) nextStateConvs = { ...state.conversations };
        if (nextConv) nextStateConvs[agentId] = nextConv;
        else delete nextStateConvs[agentId];
        touchedScopedIds.push(agentId);
      }
      if (!nextStateConvs) {
        if (entry === primaryEntry() && raw.seq !== state.seq) {
          state = { ...state, seq: raw.seq };
          for (const listener of listeners) listener();
        }
        return finish(true);
      }
    } else {
      const prev = projections.get(entry);
      if (!prev || prev.source !== source || prev.enabled !== entry.enabled) return finish(false);
      const id = (value: string) => scoped(source, value);
      let nextProjConvs: Record<string, ConversationState> | null = null;
      for (const agentId of convIds) {
        const scopedId = id(agentId);
        const conversation = raw.conversations[agentId];
        const priorRaw = prev.state.conversations[agentId];
        const priorProj = prev.projected.conversations[scopedId];
        if (!conversation) {
          if (scopedId in prev.projected.conversations) {
            if (!nextProjConvs) nextProjConvs = { ...prev.projected.conversations };
            delete nextProjConvs[scopedId];
            if (!nextStateConvs) nextStateConvs = { ...state.conversations };
            delete nextStateConvs[scopedId];
            touchedScopedIds.push(scopedId);
          }
          continue;
        }
        if (priorProj && priorRaw === conversation) continue;
        const turns =
          priorProj && priorRaw?.turns === conversation.turns
            ? priorProj.turns
            : conversation.turns.map((turn) => {
                const hit = prev.turnCache.get(turn);
                if (hit) return hit;
                const nextTurn: Turn = {
                  ...turn,
                  agentId: id(turn.agentId),
                  ...(turn.executor ? { executor: id(turn.executor) } : {}),
                  ...(turn.autoResumeOfTurnId ? { autoResumeOfTurnId: id(turn.autoResumeOfTurnId) } : {}),
                  ...(turn.usage
                    ? { usage: { ...turn.usage, agentId: id(turn.usage.agentId), executor: id(turn.usage.executor) } }
                    : {}),
                };
                prev.turnCache.set(turn, nextTurn);
                return nextTurn;
              });
        let items: Item[];
        if (priorProj && priorRaw?.items === conversation.items) {
          items = priorProj.items;
        } else if (priorProj && priorRaw && priorRaw.items.length === conversation.items.length) {
          // Delta snapshots usually replace one tail item. Find the changed suffix
          // from the end so a 50k-item conversation does not scan its whole prefix
          // before projecting the single new object.
          let changedAt = conversation.items.length - 1;
          while (changedAt >= 0 && conversation.items[changedAt] === priorRaw.items[changedAt]) changedAt--;
          if (changedAt < 0) {
            items = priorProj.items;
          } else {
            const copy = priorProj.items.slice();
            for (let i = changedAt; i < conversation.items.length; i++) {
              const rawItem = conversation.items[i];
              if (!rawItem) continue;
              let hit = prev.itemCache.get(rawItem);
              if (!hit) {
                hit = scopeItemWithSource(rawItem, source);
                prev.itemCache.set(rawItem, hit);
              }
              copy[i] = hit;
            }
            items = copy;
          }
        } else {
          items = conversation.items.map((rawItem) => {
            let hit = prev.itemCache.get(rawItem);
            if (!hit) {
              hit = scopeItemWithSource(rawItem, source);
              prev.itemCache.set(rawItem, hit);
            }
            return hit;
          });
        }
        const projectedConv: ConversationState = { ...conversation, turns, items };
        if (priorProj && priorRaw && conversationLayout(priorRaw) === conversationLayout(conversation)) {
          retainConversationLayout(projectedConv, priorProj);
        }
        if (!nextProjConvs) nextProjConvs = { ...prev.projected.conversations };
        nextProjConvs[scopedId] = projectedConv;
        if (!nextStateConvs) nextStateConvs = { ...state.conversations };
        nextStateConvs[scopedId] = projectedConv;
        touchedScopedIds.push(scopedId);
      }
      const updatedProjected: HostState = {
        ...prev.projected,
        seq: raw.seq,
        ...(nextProjConvs ? { conversations: nextProjConvs } : {}),
      };
      projections.set(entry, { ...prev, state: raw, projected: updatedProjected });
      if (!nextStateConvs) {
        if (entry === primaryEntry() && raw.seq !== state.seq) {
          state = { ...state, seq: raw.seq };
          for (const listener of listeners) listener();
        }
        return finish(true);
      }
    }

    state = {
      ...state,
      ...(entry === primaryEntry() ? { seq: raw.seq } : {}),
      conversations: nextStateConvs,
    };
    for (const scopedId of touchedScopedIds) {
      const set = convListeners.get(scopedId);
      if (set) for (const listener of set) listener();
    }
    for (const listener of listeners) listener();
    return finish(true, touchedScopedIds.length);
  }

  function wire(entry: Entry) {
    let lastRawTree = entry.store.getState();
    const handleStoreUpdate = (change?: {
      treeChanged: boolean;
      convIds?: readonly string[];
      companionIds?: readonly string[];
    }) => {
      const next = entry.store.getState();
      // Skip composition for cursor-only heartbeats.
      if (
        change &&
        !change.treeChanged &&
        (!change.convIds || change.convIds.length === 0) &&
        (!change.companionIds || change.companionIds.length === 0) &&
        lastRawTree.connection === next.connection &&
        lastRawTree.seq !== next.seq &&
        lastRawTree.conversations === next.conversations &&
        lastRawTree.changesByWorkspace === next.changesByWorkspace
      ) {
        const prevProj = projections.get(entry);
        if (prevProj) {
          projections.set(entry, { ...prevProj, state: next, projected: { ...prevProj.projected, seq: next.seq } });
          lastRawTree = next;
          if (entry === primaryEntry() && state.seq !== next.seq) {
            state = { ...state, seq: next.seq };
            for (const listener of listeners) listener();
          }
          return;
        }
      }
      // Fast path for 60Hz streaming deltas & single-conversation updates: bypass hasTreeChanged and full compose().
      if (
        change &&
        !change.treeChanged &&
        change.convIds &&
        change.convIds.length > 0 &&
        (!change.companionIds || change.companionIds.length === 0) &&
        lastRawTree.connection === next.connection &&
        lastRawTree.companions === next.companions &&
        lastRawTree.companionDelegations === next.companionDelegations &&
        publishConvFastPath(entry, next, change.convIds)
      ) {
        lastRawTree = next;
        return;
      }
      const prevConn = lastRawTree.connection;
      const prevAllowRelay = lastRawTree.companionDefaults?.allowCrossHostDelegation;
      const prevDelegations = lastRawTree.companionDelegations;
      const prevCompanions = lastRawTree.companions;
      const treeChanged = change?.treeChanged === false ? false : hasTreeChanged(lastRawTree, next);
      lastRawTree = next;
      if (entry === local && prevConn !== next.connection) {
        if (next.connection === "live") void refreshLocalLatency();
        else clearLocalLatency();
      }
      publish(treeChanged);
      const companionsRosterChanged =
        next.companions !== prevCompanions &&
        (next.companions.length !== prevCompanions.length ||
          next.companions.some((p, i) => {
            const prev = prevCompanions[i];
            return !prev || prev.companionId !== p.companionId || prev.status !== p.status;
          }));
      if (
        (next.connection === "live" && prevConn !== "live") ||
        (next.companionDefaults?.allowCrossHostDelegation === true && prevAllowRelay !== true) ||
        (next.connection === "live" && companionsRosterChanged)
      ) {
        syncAllRelayDelegations();
      }
      if (next.companionDelegations !== prevDelegations) {
        const seen = new Set<string>();
        for (const list of Object.values(next.companionDelegations ?? {})) {
          for (const d of list) {
            if (d.transportMode !== "client_relay" || seen.has(d.delegationId)) continue;
            seen.add(d.delegationId);
            processRelayDelegation(entry, d);
          }
        }
      }
    };
    const unobserve = entry.store.subscribeChange
      ? entry.store.subscribeChange(handleStoreUpdate)
      : entry.store.subscribe(() => handleStoreUpdate());
    const unfiles = entry.store.subscribeWorkspaceFilesInvalidated?.((wsId, paths, fileSizes, pathIndexChanged) => {
      const src = sourceId(entry.store.getState(), entry.binding);
      const targetId = src ? scoped(src, wsId) : wsId;
      for (const listener of wsFilesInvalidatedListeners) listener(targetId, paths, fileSizes, pathIndexChanged);
    });
    let lastTransportSig = "";
    let lastTransportRtt: number | null = entry.transport?.activeRttMs() ?? null;
    const unpaths = entry.transport?.subscribe((handoff) => {
      const t = entry.transport;
      if (!t) return;
      if (handoff) void entry.store.recheck?.({ routeChanged: true });
      const obs = t.observations();
      const diag = t.directDiagnostics?.();
      const quality = t.linkQuality();
      const healthSig = [
        t.path(),
        t.directState(),
        diag?.reason,
        diag?.transportMode,
        diag?.retryAt,
        diag?.attemptCount,
        quality.grade,
        quality.reason,
        quality.lossRate,
        quality.jitterMs == null ? null : Math.round(quality.jitterMs / 25),
        obs.map((o) => `${o.kind}:${o.status}:${o.localNetworkDenied ?? false}:${o.error ?? ""}`).join(","),
      ].join("|");
      const rtt = t.activeRttMs();
      const rttChanged =
        (rtt === null) !== (lastTransportRtt === null) ||
        (rtt !== null && lastTransportRtt !== null && Math.abs(rtt - lastTransportRtt) >= 3);
      if (healthSig === lastTransportSig && !rttChanged) return;
      lastTransportSig = healthSig;
      lastTransportRtt = rtt;
      publish(true);
    });
    entry.dispose = () => {
      unobserve();
      unfiles?.();
      unpaths?.();
      entry.store.dispose?.();
      entry.transport?.stop();
      projections.delete(entry);
      summaryMemos.delete(entry);
    };
  }
  if (!remoteOnly) wire(local);

  function restore(binding: RemoteHostBinding, enabled: boolean, cached?: CachedHostTree) {
    const key = binding.hostId;
    const old = entries.get(key);
    old?.dispose();
    const transport = createRemoteHostConnection(
      binding,
      fetchRoute,
      (origin) => {
        void changeBindings(async () => {
          if (disposed || entries.get(key) !== entry || !entry.enabled || !entry.binding) return;
          const current = entry.binding;
          const { syncedTailscaleOrigin: prior, ...rest } = current;
          if ((prior ?? null) === origin) {
            entry.liveTailscaleOrigin = origin;
            return;
          }
          const routes = current.routes.filter((r) => r.kind !== "tailscale" || r.origin !== prior);
          const known = routes.some((r) => r.kind === "tailscale" && r.origin === origin);
          if (origin && !known) routes.unshift({ kind: "tailscale", origin });
          // Never displace a manual route, strand a pinned mode, or discard the only recovery path.
          if (
            !routes.length ||
            routes.length > 8 ||
            (current.mode === "tailscale" && !routes.some((r) => r.kind === "tailscale"))
          )
            return;
          if (known && !prior) {
            entry.liveTailscaleOrigin = origin;
            return;
          }
          const next: RemoteHostBinding = {
            ...rest,
            routes,
            ...(origin && !known && { syncedTailscaleOrigin: origin }),
            // Only a signed response scoped to this grant can confirm an operator's new approval.
            ...(origin &&
              !current.grant.paths.includes("tailscale") && {
                grant: { ...current.grant, paths: [...current.grant.paths, "tailscale"] },
              }),
          };
          await persist(key, { binding: next, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) });
          if (disposed || entries.get(key) !== entry) return;
          entry.liveTailscaleOrigin = origin;
          entry.binding = next;
          transport.updateRoutes(routes, next.syncedTailscaleOrigin, next.syncedLanOrigins);
          publish();
        }).catch(() => {}); // Keep the live binding on a storage failure and retry on the next proof.
      },
      (origins) => {
        void changeBindings(async () => {
          if (disposed || entries.get(key) !== entry || !entry.enabled || !entry.binding?.grant.paths.includes("lan"))
            return;
          const current = entry.binding;
          const previous = current.syncedLanOrigins;
          const advertised = origins && [...new Set(origins)];
          // Replace only addresses this Host previously advertised. Invitation overrides
          // and warm fallback transports retain their route objects and their slots.
          const keep = current.routes.filter(
            (r) => r.kind !== "lan" || (!previous?.includes(r.origin) && !advertised?.includes(r.origin)),
          );
          const learned = advertised?.slice(0, 8 - keep.length) ?? [];
          if (advertised && !learned.length) return;
          const syncedLanOrigins = advertised ? learned : null;
          if (JSON.stringify(previous) === JSON.stringify(syncedLanOrigins)) return;
          const routes: HostRoute[] = [
            ...learned.map(
              (origin) =>
                current.routes.find((r) => r.kind === "lan" && r.origin === origin) ?? { kind: "lan" as const, origin },
            ),
            ...keep,
          ];
          if (!routes.length || (current.mode === "lan" && !routes.some((r) => r.kind === "lan"))) return;
          const next = { ...current, routes, syncedLanOrigins };
          await persist(key, { binding: next, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) });
          if (disposed || entries.get(key) !== entry) return;
          entry.binding = next;
          transport.updateRoutes(routes, next.syncedTailscaleOrigin, next.syncedLanOrigins);
          publish();
        }).catch(() => {}); // Retry on the next authenticated proof if persistence failed.
      },
    );
    const review = options.beforeRemoteCommand;
    const client: HostClient = review
      ? {
          ...transport.client,
          async command(type, input, commandId) {
            await review({
              command: { ...input, type } as RemoteCommandReview["command"],
              getState: () => entry.store.getState(),
            });
            if (disposed || entries.get(key) !== entry || !entry.enabled) {
              throw new HostRequestError(409, "host_connections_changed", "Host connection changed during review");
            }
            return transport.client.command(type, input, commandId);
          },
        }
      : transport.client;
    if (currentNetworkType !== "unknown") transport.setNetworkType?.(currentNetworkType);
    if (currentLowBandwidthMode !== "auto") transport.setLowBandwidthMode?.(currentLowBandwidthMode);
    const prior = validCache(binding, cached);
    const defaultColdKind = (): RouteKind =>
      binding.routes.length > 0 && binding.routes.every((r) => r.kind === "relay") ? "relay" : "lan";
    let remoteProfile: StreamProfile = detectStreamProfile(transport.path() ?? defaultColdKind(), null, null, {
      loopback: false,
    });
    const entry: Entry = {
      key,
      binding,
      transport,
      enabled,
      ...(prior && { cached: prior }),
      store: createHostStore(client, {
        isCompanionObserved: (id) => {
          const source = sourceId(entry.store.getState(), binding);
          return source !== null && observedCompanionWindows.has(scoped(source, id));
        },
        ...(prior && { cachedTree: prior.tree }),
        treeCacheKey: `remote:${binding.hostId}|${binding.grant.id}`,
        acceptCachedTree: (tree) => validCache(binding, tree) !== undefined,
        ...(options.sharedSse ? { sharedSseKey: `remote:${binding.hostId}|${binding.grant.id}` } : {}),
        cache,
        ...(options.performanceFlags ? { performanceFlags: options.performanceFlags } : {}),
        grantId: binding.grant.id,
        initialScope: { hostId: binding.hostId, dataEpoch: binding.dataEpoch, grantId: binding.grant.id },
        getProfile: () => {
          if (currentLowBandwidthMode === "on") {
            remoteProfile = "constrained";
            return remoteProfile;
          }
          if (currentLowBandwidthMode === "off") {
            remoteProfile = "lan";
            return remoteProfile;
          }
          const q = transport.linkQuality?.();
          if (q?.constrained) {
            remoteProfile = "constrained";
            return remoteProfile;
          }
          remoteProfile = detectStreamProfile(
            transport.path() ?? defaultColdKind(),
            transport.client.observedRttMs(),
            remoteProfile,
            {
              loopback: false,
            },
          );
          return remoteProfile;
        },
        onResourceInvalidated: (prefixOrTag, invOpts) => forwardResourceInvalidation(entry, prefixOrTag, invOpts),
        onSlashCommandsPrimed: (ev) => forwardSlashCommandsPrimed(entry, ev),
        onInvalidated() {
          delete entry.cached;
          options.saveTree?.(binding, undefined);
          invalidateEntryResources(entry, true);
        },
      }),
      dispose: () => {},
    };
    entries.set(key, entry);
    wire(entry);
    if (hasDirectoryFocus) {
      const initialIds =
        directoryObservedIds === null
          ? null
          : directoryObservedIds.flatMap((id) => {
              try {
                const resolved = resolve(id);
                return resolved.entry === entry ? [resolved.value] : [];
              } catch {
                return [];
              }
            });
      lastObservedByEntry.set(entry, focusKey(initialIds));
      entry.store.setObservedAgents?.(initialIds);
    }
    let captured: HostState | null = null;
    let saveTreeTimer: ReturnType<typeof setTimeout> | null = null;
    const unobserve = options.saveTree
      ? (entry.store.subscribeTree ?? entry.store.subscribe)(() => {
          const rawState = entry.store.getState();
          if (rawState.connection !== "live" || !rawState.host) return;
          if (
            rawState.host === captured?.host &&
            rawState.projects === captured.projects &&
            rawState.workspaces === captured.workspaces &&
            rawState.agents === captured.agents &&
            rawState.executors === captured.executors
          )
            return;
          captured = rawState;
          if (saveTreeTimer !== null) return;
          saveTreeTimer = setTimeout(() => {
            saveTreeTimer = null;
            const latest = entry.store.getState();
            if (disposed || latest.connection !== "live" || !latest.host) return;
            const { host, projects, workspaces, agents, executors } = latest;
            entry.cached = {
              observedAt: Date.now(),
              grantId: binding.grant.id,
              tree: { host, projects, workspaces, agents, executors: executors.map(slimExecutorForCache) },
            };
            options.saveTree?.(binding, entry.cached);
          }, 500);
        })
      : () => {};
    const disposeBase = entry.dispose;
    let expiry: ReturnType<typeof setTimeout>;
    function checkExpiry() {
      const remaining = binding.grant.expiresAt - Date.now();
      if (remaining > 0) {
        expiry = setTimeout(checkExpiry, Math.min(remaining, 0x7fff_ffff));
        return;
      }
      delete entry.cached;
      options.saveTree?.(binding, undefined);
      entry.store.invalidate?.("Device authorization expired");
      entry.transport?.stop();
    }
    entry.dispose = () => {
      if (saveTreeTimer !== null) {
        clearTimeout(saveTreeTimer);
        saveTreeTimer = null;
      }
      clearTimeout(expiry);
      unobserve();
      disposeBase();
    };
    checkExpiry();
    if (enabled && running && !suspended) {
      transport.start();
      entry.store.start();
    }
  }
  for (const { binding, enabled, cached } of options.initialHosts ?? []) {
    if (binding.hostId !== local.key) restore(binding, enabled, cached);
  }
  state = compose();

  function resolve(value: string) {
    const split = value.indexOf("~");
    if (split < 0) {
      if (isHostFsWorkspaceId(value)) {
        const target = primaryEntry();
        return { entry: target, source: sourceId(target.store.getState(), target.binding) ?? target.key, value };
      }
      throw new HostRequestError(404, "host_resource_missing", "Please reopen this Host resource");
    }
    const source = value.slice(0, split);
    const entry = [...entries.values()].find(
      (candidate) => sourceId(candidate.store.getState(), candidate.binding) === source,
    );
    if (!entry) throw new HostRequestError(404, "host_resource_missing", "Owning Host for this resource was not found");
    return { entry, source, value: decodeURIComponent(value.slice(split + 1)) };
  }

  function assertConnected(entry: Entry) {
    if (!entry.enabled) throw new HostRequestError(503, "host_disconnected", "This Host is disconnected");
  }

  function route(id: string) {
    const selected = resolve(id);
    assertConnected(selected.entry);
    return selected;
  }

  function localTargets<T extends { workspaceId: string | null }>(target: Entry, targets: readonly T[]) {
    return targets.map((assignment) => {
      if (assignment.workspaceId === null) return assignment;
      const workspace = route(assignment.workspaceId);
      if (workspace.entry !== target)
        throw new HostRequestError(400, "host_mismatch", "Library and workspace must share the same Host");
      return { ...assignment, workspaceId: workspace.value };
    });
  }

  function onSameHost(entry: Entry, id: string) {
    if (!id.includes("~")) return id;
    const ref = route(id);
    if (ref.entry !== entry)
      throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
    return ref.value;
  }

  function routeMaybeScoped(id: string | undefined) {
    if (id?.includes("~")) return route(id);
    const target = primaryEntry();
    const src = sourceId(target.store.getState(), target.binding);
    return { entry: target, source: src, value: id ?? "" };
  }

  function libraryOwner(refs: readonly unknown[]) {
    let selected: Entry | undefined;
    for (const ref of refs) {
      if (typeof ref !== "string" || !ref.includes("~")) continue;
      const next = resolve(ref).entry;
      if (selected && selected !== next)
        throw new HostRequestError(400, "cross_host_resource", "Library resources belong to different Hosts");
      selected = next;
    }
    const target = selected ?? activePrimaryEntry();
    if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
    return target;
  }

  function routeLibraryEntry(id: string) {
    if (id.includes("~")) return route(id);
    return { entry: libraryOwner([id]), value: id };
  }

  function scopeLibraryItems<T extends { entryId: string }>(entry: Entry, items: T[]) {
    const source = sourceId(entry.store.getState(), entry.binding);
    return source ? items.map((item) => ({ ...item, entryId: scoped(source, item.entryId) })) : items;
  }

  function owner(command: Record<string, unknown>): Entry {
    // Route both initial writes and receipt recovery from the entries themselves.
    // Global batches have no workspace and scoped ids can appear in a revision map.
    if (Array.isArray(command.entries)) return libraryOwner(command.entries.map((item) => item.entryId));
    if (Array.isArray(command.entryIds)) {
      return libraryOwner([command.workspaceId, ...command.entryIds, ...Object.keys(command.revisions ?? {})]);
    }
    if (typeof command.entryId === "string") {
      const target = command.target as { workspaceId?: string } | undefined;
      return libraryOwner([command.entryId, command.workspaceId, target?.workspaceId]);
    }
    for (const key of ownerKeys) {
      const value = command[key];
      if (typeof value === "string" && value.includes("~")) return resolve(value).entry;
    }
    if (Array.isArray(command.targets)) {
      for (const target of command.targets) {
        const ws = target?.workspaceId;
        if (typeof ws === "string" && ws.includes("~")) return resolve(ws).entry;
      }
    }
    if (Array.isArray(command.agentIds)) {
      for (const id of command.agentIds) {
        if (typeof id === "string" && id.includes("~")) return resolve(id).entry;
      }
    }
    if (Array.isArray(command.nodes)) {
      for (const node of command.nodes) {
        if (node && typeof node === "object") {
          const ws = (node as Record<string, unknown>).targetWorkspaceId;
          if (typeof ws === "string" && ws.includes("~")) return resolve(ws).entry;
        }
      }
    }
    return primaryEntry();
  }

  function scopeBatchJsonValue(raw: string, source: string): string {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("[")) return raw;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return raw;
      const mapped = parsed.map((item) => {
        if (typeof item === "string") return scoped(source, item);
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (typeof rec.agentId === "string") {
            return { ...rec, agentId: scoped(source, rec.agentId) };
          }
        }
        return item;
      });
      return JSON.stringify(mapped);
    } catch {
      return raw;
    }
  }

  async function send<T extends CommandType>(entry: Entry, type: T, input: CommandInput<T>, commandId?: string) {
    assertConnected(entry);
    const entryHostId = entry.binding?.hostId ?? entry.store.getState().host?.id;
    const topTargetHostId =
      typeof (input as Record<string, unknown>).targetHostId === "string"
        ? ((input as Record<string, unknown>).targetHostId as string)
        : null;
    const isCrossHostDelegation =
      (type === "agent.delegate" || type === "assignment.apply") &&
      topTargetHostId !== null &&
      topTargetHostId !== entryHostId;
    const mapped = mapResourceFields(input, (ref, field, container, inheritedTargetHostId) => {
      if (
        (type === "library.target" || type === "library.assign" || type === "library.targetBatch") &&
        field === "executor"
      )
        return ref;
      if ((field === "mainExecutor" || field === "matterExecutor") && !ref.includes("~")) return ref;
      if (!ref.includes("~")) return ref;
      const containerTargetHost =
        typeof container.targetHostId === "string"
          ? (container.targetHostId as string)
          : (inheritedTargetHostId ?? topTargetHostId);
      const nodeCrossHost =
        (type === "agent.delegate" || type === "assignment.apply") &&
        containerTargetHost !== null &&
        containerTargetHost !== entryHostId;
      if (
        (isCrossHostDelegation || nodeCrossHost) &&
        (field === "targetWorkspaceId" ||
          field === "sourceWorkspaceId" ||
          field === "baseWorkspaceId" ||
          field === "workspaceId" ||
          field === "projectId" ||
          field === "executor" ||
          field === "agentId")
      ) {
        return resolve(ref).value;
      }
      // AgentRef objects inside context.refs carry their own hostId + dataEpoch and may point to a peer Host.
      if (
        (type === "agent.delegate" || type === "assignment.apply") &&
        typeof container.hostId === "string" &&
        typeof container.dataEpoch === "string" &&
        (field === "agentId" || field === "workspaceId")
      ) {
        return resolve(ref).value;
      }
      const resource = resolve(ref);
      if (resource.entry !== entry)
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      return resource.value;
    });
    const localLibraryId = (ref: string) => {
      if (!ref.includes("~")) return ref;
      const selected = resolve(ref);
      if (selected.entry !== entry)
        throw new HostRequestError(400, "cross_host_resource", "Library resources belong to different Hosts");
      return selected.value;
    };
    if (type === "library.editBatch" || type === "library.removeBatch") {
      const batch = input as unknown as CommandInput<"library.removeBatch"> | CommandInput<"library.editBatch">;
      mapped.entries = batch.entries.map((item) => ({ ...item, entryId: localLibraryId(item.entryId) }));
    }
    if (type === "library.targetBatch") {
      const batch = input as unknown as CommandInput<"library.targetBatch">;
      mapped.entryIds = batch.entryIds.map(localLibraryId);
      if (batch.revisions)
        mapped.revisions = Object.fromEntries(
          Object.entries(batch.revisions).map(([id, rev]) => [localLibraryId(id), rev]),
        );
    }
    if (type === "library.add") {
      const add = input as unknown as CommandInput<"library.add">;
      if (add.targets)
        mapped.targets = add.targets.map((t) => ({
          ...t,
          workspaceId: t.workspaceId === null ? null : localLibraryId(t.workspaceId),
        }));
    }
    if (type === "library.settings.update") {
      const { settings } = input as unknown as CommandInput<"library.settings.update">;
      if (settings.nativeAssets)
        mapped.settings = {
          ...settings,
          nativeAssets: settings.nativeAssets.map((asset) => ({
            ...asset,
            workspaceId: asset.workspaceId === null ? null : localLibraryId(asset.workspaceId),
          })),
        };
    }
    if (type === "companion.delegate.start" && mapped.toCompanion && typeof mapped.toCompanion === "object") {
      const toCompanion = mapped.toCompanion as { hostId: string; dataEpoch: string; companionId: string };
      if (typeof toCompanion.companionId === "string" && toCompanion.companionId.includes("~")) {
        mapped.toCompanion = { ...toCompanion, companionId: resolve(toCompanion.companionId).value };
      }
    }
    if (Array.isArray(mapped.agentIds)) {
      mapped.agentIds = (mapped.agentIds as unknown[]).map((rawId) => {
        if (typeof rawId !== "string" || !rawId.includes("~")) return rawId;
        const resource = resolve(rawId);
        if (resource.entry !== entry)
          throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
        return resource.value;
      });
    }
    if (Array.isArray(mapped.attachments)) {
      mapped.attachments = (mapped.attachments as { id?: string }[]).map((att) => {
        if (!att?.id || !att.id.includes("~")) return att;
        const res = resolve(att.id);
        if (res.entry !== entry)
          throw new HostRequestError(400, "cross_host_resource", "Attachment belongs to a different Host");
        return { ...att, id: res.value };
      });
    }
    const unscopeMentions = (
      list: unknown[],
      textHolder?: Record<string, unknown>,
    ): { kind?: string; ref?: string; label?: string }[] =>
      (list as { kind?: string; ref?: string; label?: string }[]).map((m) => {
        if ((m?.kind !== "agent" && m?.kind !== "worktree") || !m.ref || !m.ref.includes("~")) return m;
        try {
          const res = resolve(m.ref);
          if (textHolder && typeof textHolder.text === "string" && textHolder.text.includes(`@${m.ref}`)) {
            textHolder.text = textHolder.text.replaceAll(`@${m.ref}`, `@${res.value}`);
          }
          return { ...m, ref: res.value };
        } catch {
          return m;
        }
      });
    if (Array.isArray(mapped.mentions)) {
      mapped.mentions = unscopeMentions(mapped.mentions, mapped);
    }
    if (Array.isArray(mapped.nodes)) {
      mapped.nodes = mapped.nodes.map((node) => {
        if (!node || typeof node !== "object" || Array.isArray(node)) return node;
        const rec = node as Record<string, unknown>;
        return Array.isArray(rec.mentions) ? { ...rec, mentions: unscopeMentions(rec.mentions) } : node;
      });
    }
    const source = sourceId(entry.store.getState(), entry.binding);
    const findDelegationInEntry = (target: Entry, delegationId: string): CompanionDelegation | undefined =>
      Object.values(target.store.getState().companionDelegations ?? {})
        .flat()
        .find((d) => d.delegationId === delegationId) ?? sourceDelegations.get(delegationId)?.delegation;
    const preReplyDelegation =
      type === "companion.delegate.reply"
        ? findDelegationInEntry(entry, (mapped as CommandInput<"companion.delegate.reply">).delegationId)
        : undefined;
    const receipt = await entry.store.command(type, mapped as CommandInput<T>, commandId);
    if (type === "companion.delegate.reply" && receipt.status === "accepted") {
      const replyInput = mapped as CommandInput<"companion.delegate.reply">;
      const postReplyDelegation = findDelegationInEntry(entry, replyInput.delegationId);
      const matched = postReplyDelegation ?? preReplyDelegation;
      if (
        matched &&
        matched.transportMode === "client_relay" &&
        entryRealHostId(entry) === matched.fromCompanion.hostId
      ) {
        const replyVersion =
          postReplyDelegation &&
          postReplyDelegation.status === "running" &&
          postReplyDelegation.version > (preReplyDelegation?.version ?? 0)
            ? postReplyDelegation.version
            : (preReplyDelegation?.version ?? matched.version) + 1;
        sourceDelegations.set(matched.delegationId, {
          entry,
          delegation: {
            ...matched,
            status: "running",
            version: replyVersion,
            needsInputPrompt: replyInput.text,
          },
        });
        const targetEntry = findLiveEntryByHostId(matched.toCompanion.hostId);
        if (targetEntry && isEntryRelayAuthorized(entry) && isEntryRelayAuthorized(targetEntry)) {
          dispatchRelayReply(
            matched.delegationId,
            targetEntry,
            matched.toCompanion.companionId,
            replyInput.text,
            replyVersion,
            commandId ? `relay-${commandId}` : undefined,
          );
        }
      }
    }
    const targetAgentSource =
      isCrossHostDelegation && topTargetHostId && source ? sourceForHostId(topTargetHostId, source) : source;
    return scopeReceipt(receipt, source, targetAgentSource);
  }

  function scopeReceipt(receipt: Receipt, source: string | null, targetAgentSource: string | null = source) {
    if (!source || !receipt.result) return receipt;
    return {
      ...receipt,
      result: Object.fromEntries(
        Object.entries(receipt.result).map(([key, value]) => {
          if (key === "agentId" && targetAgentSource) return [key, scoped(targetAgentSource, value)];
          if (resourceKeys.has(key)) return [key, scoped(source, value)];
          if (
            (key === "removedWorkspaceIds" ||
              key === "reparentedWorkspaceIds" ||
              key === "deletedWorkspaceIds" ||
              key === "adoptedWorkspaceIds" ||
              key === "skippedAlreadyRegistered") &&
            value
          ) {
            return [
              key,
              value
                .split(",")
                .map((part) => part.trim())
                .filter(Boolean)
                .map((part) => scoped(source, part))
                .join(","),
            ];
          }
          if (key === "succeeded" || key === "succeededIds" || key === "blocked" || key === "blockedIds") {
            return [key, scopeBatchJsonValue(value, source)];
          }
          return [key, value];
        }),
      ),
    };
  }

  async function sendArchiveBatch(input: CommandInput<"agent.archiveBatch">, commandId?: string): Promise<Receipt> {
    const groups = new Map<Entry, string[]>();
    for (const id of input.agentIds) {
      const targetEntry = id.includes("~") ? resolve(id).entry : primaryEntry();
      const bucket = groups.get(targetEntry) ?? [];
      bucket.push(id);
      groups.set(targetEntry, bucket);
    }
    if (groups.size <= 1) {
      const onlyEntry = groups.keys().next().value ?? primaryEntry();
      return send(onlyEntry, "agent.archiveBatch", input, commandId);
    }
    for (const entry of groups.keys()) assertConnected(entry);
    const baseCid = commandId ?? newCommandId();
    const entriesList = [...groups.entries()];
    const subResults = await Promise.all(
      entriesList.map(async ([entry, scopedIds], idx) => {
        const subReceipt = await send(
          entry,
          "agent.archiveBatch",
          { agentIds: scopedIds, archived: input.archived },
          `${baseCid}-${idx}`,
        );
        return { scopedIds, subReceipt };
      }),
    );

    const allSucceeded: string[] = [];
    const allBlocked: Array<Record<string, unknown>> = [];
    let anyAccepted = false;
    let firstError: Receipt["error"] = null;

    const parseJsonArray = (raw: string | undefined): unknown[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    for (const { scopedIds, subReceipt } of subResults) {
      if (subReceipt.status === "accepted") {
        anyAccepted = true;
        for (const id of parseJsonArray(subReceipt.result?.succeeded)) {
          if (typeof id === "string") allSucceeded.push(id);
        }
        for (const item of parseJsonArray(subReceipt.result?.blocked)) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            allBlocked.push(item as Record<string, unknown>);
          }
        }
      } else {
        if (!firstError && subReceipt.error) firstError = subReceipt.error;
        for (const id of scopedIds) {
          allBlocked.push({
            agentId: id,
            code: subReceipt.error?.code ?? "rejected",
            message: subReceipt.error?.message ?? "Batch archive failed",
          });
        }
      }
    }

    const status: Receipt["status"] = anyAccepted || allSucceeded.length > 0 ? "accepted" : "rejected";
    return {
      commandId: baseCid,
      status,
      result: {
        succeeded: JSON.stringify(allSucceeded),
        blocked: JSON.stringify(allBlocked),
        succeededCount: String(allSucceeded.length),
        blockedCount: String(allBlocked.length),
      },
      error: status === "rejected" ? firstError : null,
      at: Date.now(),
    };
  }

  function sameBindingAuthority(a: RemoteHostBinding, b: RemoteHostBinding): boolean {
    if (
      a.hostId !== b.hostId ||
      a.dataEpoch !== b.dataEpoch ||
      a.publicKey !== b.publicKey ||
      a.token !== b.token ||
      a.grant.id !== b.grant.id ||
      a.grant.scope !== b.grant.scope ||
      a.grant.revokedAt !== b.grant.revokedAt ||
      b.grant.revokedAt !== null
    ) {
      return false;
    }
    return (
      JSON.stringify(a.grant.workspaceIds) === JSON.stringify(b.grant.workspaceIds) &&
      JSON.stringify(a.grant.capabilities) === JSON.stringify(b.grant.capabilities) &&
      JSON.stringify(a.grant.paths) === JSON.stringify(b.grant.paths)
    );
  }

  function syncBackgroundIdleTimers(): void {
    for (const [key, entry] of entries) {
      if (!entry.transport) continue;
      const isActive = activeHostKeys === null || activeHostKeys.has(key) || Boolean(lastObservedByEntry.get(entry));
      const existingTimer = idleBgTimers.get(key);
      if (isActive) {
        if (existingTimer !== undefined) {
          clearTimeout(existingTimer);
          idleBgTimers.delete(key);
        }
        entry.transport.setBackgroundIdle?.(false);
      } else if (existingTimer === undefined && !disposed) {
        idleBgTimers.set(
          key,
          setTimeout(() => {
            idleBgTimers.delete(key);
            if (!disposed && entries.get(key) === entry) {
              entry.transport?.setBackgroundIdle?.(true);
            }
          }, IDLE_SIBLING_BG_MS),
        );
      }
    }
  }

  const directory: HostDirectory = {
    replaceBindings(rows) {
      return changeBindings(async () => {
        let mutated = false;
        const next = new Map(rows.map((row) => [row.binding.hostId, row]));
        for (const [key, entry] of entries) {
          if (!entry.binding) continue;
          const row = next.get(key);
          if (row && sameBindingAuthority(entry.binding, row.binding)) {
            continue;
          }
          mutated = true;
          entries.delete(key);
          entry.dispose();
          await cache.purgeScope({
            hostId: entry.binding.hostId,
            dataEpoch: entry.binding.dataEpoch,
            grantId: entry.binding.grant.id,
          });
        }
        for (const [key, row] of next) {
          if (key === local.key || key === local.store.getState().host?.id) continue;
          const entry = entries.get(key);
          if (entry?.enabled === row.enabled && JSON.stringify(entry.binding) === JSON.stringify(row.binding)) continue;
          // In-place update when Host identity, token, and grant authority are unchanged:
          // preserves live Noise/SSE sessions and IndexedDB cache across alias, route, mode, or sliding expiresAt updates!
          if (entry?.binding && entry.transport && sameBindingAuthority(entry.binding, row.binding)) {
            mutated = true;
            const prev = entry.binding;
            entry.binding = row.binding;
            if (prev.allowNatTraversal !== row.binding.allowNatTraversal) {
              entry.transport.setNatTraversal(row.binding.allowNatTraversal !== false);
            }
            if (
              JSON.stringify(prev.routes) !== JSON.stringify(row.binding.routes) ||
              JSON.stringify(prev.syncedLanOrigins) !== JSON.stringify(row.binding.syncedLanOrigins)
            ) {
              entry.transport.updateRoutes(
                row.binding.routes,
                row.binding.syncedTailscaleOrigin,
                row.binding.syncedLanOrigins,
              );
            }
            if (prev.mode !== row.binding.mode) {
              void entry.transport.setMode(row.binding.mode).catch(() => {});
            }
            if (entry.enabled !== row.enabled) {
              entry.enabled = row.enabled;
              entry.store.stop();
              entry.transport.stop();
              if (running && row.enabled && !suspended) {
                entry.transport.start();
                entry.store.start();
              }
            }
            continue;
          }
          mutated = true;
          restore(row.binding, row.enabled, row.cached ?? entry?.cached);
        }
        if (mutated) publish();
      });
    },
    add(binding, enabled = true) {
      return changeBindings(async () => {
        const key = binding.hostId;
        if (!remoteOnly && (key === local.key || key === local.store.getState().host?.id)) {
          throw new HostRequestError(400, "duplicate_host", "This Host is already connected locally");
        }
        const current = entries.get(key);
        if (current?.binding?.grant.id === binding.grant.id && current.binding.token === binding.token) return;
        let nextBinding = binding;
        if (current?.binding) {
          const preservedAlias = !binding.alias && current.binding.alias ? current.binding.alias : undefined;
          const oldMode = current.binding.mode;
          const preservedMode =
            binding.mode === "auto" && oldMode !== "auto" && binding.routes.some((path) => path.kind === oldMode)
              ? oldMode
              : undefined;
          const preserveOptOut = binding.allowNatTraversal === undefined && current.binding.allowNatTraversal === false;
          if (preservedAlias !== undefined || preservedMode !== undefined || preserveOptOut) {
            nextBinding = {
              ...binding,
              ...(preservedAlias !== undefined ? { alias: preservedAlias } : {}),
              ...(preservedMode !== undefined ? { mode: preservedMode } : {}),
              ...(preserveOptOut && { allowNatTraversal: false }),
            };
          }
        }
        await persist(key, { binding: nextBinding, enabled });
        restore(nextBinding, enabled);
        publish();
      });
    },
    remove(key) {
      return changeBindings(async () => {
        const entry = entries.get(key);
        if (!entry?.binding) return;
        await cache.purgeScope({
          hostId: entry.binding.hostId,
          dataEpoch: entry.binding.dataEpoch,
          grantId: entry.binding.grant.id,
        });
        await persist(key);
        entries.delete(key);
        entry.dispose();
        publish();
      });
    },
    connect(key, enabled) {
      return changeBindings(async () => {
        const entry = entries.get(key);
        if (!entry?.binding || entry.enabled === enabled) return;
        await persist(key, { binding: entry.binding, enabled, ...(entry.cached && { cached: entry.cached }) });
        entry.enabled = enabled;
        entry.store.stop();
        entry.transport?.stop();
        if (running && enabled && !suspended) {
          entry.transport?.start();
          entry.store.start();
        }
        publish();
      });
    },
    async setMode(key, mode) {
      await bindingChanges;
      const entry = entries.get(key);
      if (
        !entry?.binding ||
        !entry.transport ||
        (mode !== "auto" && !entry.binding.routes.some((path) => path.kind === mode))
      )
        return;
      // Network checks are per Host. Serialize only changes to the saved directory.
      await entry.transport.setMode(mode, (validate) =>
        changeBindings(async () => {
          validate();
          if (disposed || entries.get(key) !== entry || !entry.binding)
            throw new DOMException("Host binding changed", "AbortError");
          const binding = { ...entry.binding, mode };
          await persist(key, { binding, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) });
          entry.binding = binding;
        }),
      );
      if (disposed || entries.get(key) !== entry) return;
      publish();
      if (running && !suspended && entry.enabled && !entry.transport.path()) {
        // An offline Host may be sleeping in backoff for its previous mode.
        entry.transport.resetCooldowns();
        await entry.store.recheck?.({ resetBackoff: true });
      }
    },
    setNatTraversal(key, enabled) {
      return changeBindings(async () => {
        const entry = entries.get(key);
        if (!entry?.binding || !entry.transport || (entry.binding.allowNatTraversal !== false) === enabled) return;
        const binding = { ...entry.binding, allowNatTraversal: enabled };
        await persist(key, { binding, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) });
        entry.binding = binding;
        entry.transport.setNatTraversal(enabled);
        publish();
      });
    },
    async retryDirect(key) {
      const entry = entries.get(key);
      await entry?.transport?.retryDirect?.();
      publish();
    },
    setActiveHostKeys(keys) {
      activeHostKeys = new Set(keys);
      syncBackgroundIdleTimers();
    },
    setLowBandwidthMode(mode) {
      if (currentLowBandwidthMode === mode) return;
      currentLowBandwidthMode = mode;
      for (const entry of entries.values()) {
        entry.transport?.setLowBandwidthMode?.(mode);
        entry.store.setLowBandwidthMode?.(mode);
      }
      publish();
    },
    setPriorityHostKey(key) {
      priorityHostKey = key;
    },
    setAlias(key, alias) {
      return changeBindings(async () => {
        const entry = entries.get(key);
        if (!entry?.binding) return;
        const trimmed = alias?.trim() ?? "";
        const nextAlias = trimmed.length > 0 ? trimmed.slice(0, 120) : undefined;
        if (entry.binding.alias === nextAlias) return;
        const { alias: _prevAlias, ...restBinding } = entry.binding;
        const binding: RemoteHostBinding = nextAlias !== undefined ? { ...restBinding, alias: nextAlias } : restBinding;
        await persist(key, { binding, enabled: entry.enabled, ...(entry.cached && { cached: entry.cached }) });
        entry.binding = binding;
        publish();
      });
    },
    async reconcileCloudHostRoutes(cloudHosts) {
      let updatedCount = 0;
      await changeBindings(async () => {
        if (!cloudHosts.length) return;
        const byHostId = new Map(cloudHosts.map((h) => [h.hostId, h]));
        const toRecheck: string[] = [];
        for (const [key, entry] of entries) {
          if (!entry.binding) continue;
          const cloud = byHostId.get(entry.binding.hostId);
          // Zero-trust identity pin: only heal routes when Ed25519 publicKey AND dataEpoch match exactly.
          if (
            !cloud ||
            cloud.hostPublicKey !== entry.binding.publicKey ||
            cloud.dataEpoch !== entry.binding.dataEpoch
          ) {
            continue;
          }
          const allowedPaths = new Set(entry.binding.grant.paths);
          const synced =
            entry.store.getState().connection === "live" && entry.liveTailscaleOrigin !== undefined
              ? entry.liveTailscaleOrigin
              : entry.binding.syncedTailscaleOrigin;
          // A directory heartbeat can omit Wi-Fi addresses or predate a signed
          // refresh. A disconnected client may still need a new cloud IP to recover.
          const lan = entry.binding.syncedLanOrigins;
          const authoritativeLan = lan === null || (lan !== undefined && entry.store.getState().connection === "live");
          const published = parseCloudHostRoutes(cloud.routes).filter(
            (r) =>
              allowedPaths.has(r.kind) &&
              !(r.kind === "lan" && authoritativeLan) &&
              !(r.kind === "tailscale" && synced !== undefined && r.origin.startsWith("https://")),
          );
          if (!published.length) continue;
          // An offline account heartbeat can predate the current pairing. Never let it
          // roll back the live Host's signed address or erase the last working fallback.
          const freshRoutes: HostRoute[] = [];
          const append = (route: HostRoute) => {
            if (freshRoutes.length >= 8 || freshRoutes.some((r) => r.kind === route.kind && r.origin === route.origin))
              return;
            freshRoutes.push(route);
          };
          const keepLan = allowedPaths.has("lan") && (lan !== undefined || !published.some((r) => r.kind === "lan"));
          for (const route of entry.binding.routes) {
            if (
              !cloud.online ||
              (route.kind === "lan" && keepLan) ||
              (route.kind === "tailscale" && route.origin === synced)
            )
              append(route);
          }
          for (const route of published) {
            // Keep the current route object (and its warm transport) unless credentials changed.
            const existing = entry.binding.routes.find((r) => JSON.stringify(r) === JSON.stringify(route));
            append(existing ?? route);
          }
          const mode = entry.binding.mode;
          if (mode !== "auto" && !freshRoutes.some((r) => r.kind === mode)) continue;
          if (JSON.stringify(entry.binding.routes) === JSON.stringify(freshRoutes)) continue;
          const nextBinding: RemoteHostBinding = { ...entry.binding, routes: freshRoutes };
          await persist(key, {
            binding: nextBinding,
            enabled: entry.enabled,
            ...(entry.cached && { cached: entry.cached }),
          });
          entry.binding = nextBinding;
          entry.transport?.updateRoutes?.(freshRoutes, nextBinding.syncedTailscaleOrigin, nextBinding.syncedLanOrigins);
          updatedCount += 1;
          if (entry.enabled) toRecheck.push(key);
        }
        if (updatedCount > 0) {
          publish();
          for (const key of toRecheck) {
            void entries
              .get(key)
              ?.transport?.recheck(true, { resetCooldowns: true })
              .catch(() => {});
          }
        }
      });
      return updatedCount;
    },
    async recheck(key, recheckOptions) {
      const reason = recheckOptions?.reason ?? (key ? "manual" : "periodic");
      if (reason === "periodic" && typeof navigator !== "undefined" && navigator.onLine === false) {
        return;
      }
      // A key scopes the check. Mobile also supplies one for its periodic timer.
      const force = reason === "manual";
      const resetCooldowns = force || reason === "network";
      const resetBackoff = reason !== "periodic";
      const skipCurrentIfActiveWithinMs = reason === "periodic" ? 25_000 : reason === "network" ? 8_000 : undefined;
      await forEachEnabledHost(
        (entry) =>
          recoverSource(entry, async () => {
            const current = entry.store.getState();
            if (current.connection === "unauthorized") return;
            if (reason === "periodic" && current.connection === "reconnecting") {
              // Preserve the store's own capped exponential backoff instead of resetting it to 150ms every 30s.
              return;
            }
            if (!entry.binding || !entry.transport) {
              await entry.store.recheck?.({ resetBackoff, force, waitForAttempt: force });
              if (force || resetCooldowns) void refreshLocalLatency();
              return;
            }
            if (running && force && !entry.transport.path() && current.connection === "reconnecting") {
              // Clear route cooldowns and wake the reconnect loop in place so warm caches stay intact
              // and manual retry awaits the real connection probe instead of resolving in 0ms.
              entry.transport.resetCooldowns();
              await entry.store.recheck?.({ resetBackoff: true, force: true, waitForAttempt: true });
            } else {
              await entry.transport.recheck(force, {
                ...(skipCurrentIfActiveWithinMs !== undefined
                  ? {
                      skipCurrentIfActiveWithinMs:
                        reason === "periodic" && entry.transport.path() === "relay"
                          ? RELAY_STALE_IDLE_MS
                          : skipCurrentIfActiveWithinMs,
                    }
                  : {}),
                ...(resetCooldowns ? { resetCooldowns: true } : {}),
                ...(reason === "network" && { refreshRoutes: true }),
              });
              if (entries.get(entry.key) === entry && entry.enabled && !disposed && !suspended)
                await entry.store.recheck?.({ resetBackoff, force, waitForAttempt: force });
            }
          }),
        key ? { key } : { tolerateErrors: true },
      );
    },
    suspend() {
      if (!running || suspended || disposed) return;
      suspended = true;
      startupGeneration++;
      clearLocalLatency();
      for (const entry of entries.values()) {
        if (!entry.enabled) continue;
        if (entry.store.suspend) entry.store.suspend();
        else entry.store.stop();
        entry.transport?.suspend();
      }
    },
    resume() {
      if (!running || !suspended || disposed) return false;
      suspended = false;
      startEnabledHosts(true);
      return true;
    },
    setNetworkType(nextType) {
      if (nextType === currentNetworkType) return;
      currentNetworkType = nextType;
      for (const entry of entries.values()) {
        entry.transport?.setNetworkType?.(nextType);
      }
    },
    lastActivityAt(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      const transportAt = entry.transport?.lastActivityAt() ?? 0;
      const storeAt = entry.store.lastActivityAt?.() ?? 0;
      const latest = Math.max(transportAt, storeAt);
      return latest > 0 ? latest : null;
    },
    commandOn: (key, type, input, commandId, reference) => {
      const entry = entries.get(key);
      if (!entry || (reference && reference !== sourceId(entry.store.getState(), entry.binding))) {
        return Promise.reject(
          new HostRequestError(404, "host_resource_missing", "Original Host or device authorization was not found"),
        );
      }
      return send(entry, type, input, commandId);
    },
    async recoverOn(key, reference, commandId) {
      const entry = entries.get(key);
      if (!entry || sourceId(entry.store.getState(), entry.binding) !== reference) {
        throw new HostRequestError(404, "host_resource_missing", "Original Host or device authorization was not found");
      }
      assertConnected(entry);
      const receipt = await entry.store.client.getReceipt?.(commandId);
      if (
        entries.get(key) !== entry ||
        !entry.enabled ||
        sourceId(entry.store.getState(), entry.binding) !== reference ||
        entry.store.getState().connection === "unauthorized"
      )
        return null;
      return receipt ? scopeReceipt(receipt, reference) : null;
    },
    executors: (key) => {
      const entry = entries.get(key);
      return entry ? project(entry).executors : NO_EXECUTORS;
    },
    clientForHost: (key) => entries.get(key)?.store.client,
    hostState: (key) => entries.get(key)?.store.getState(),
    async refreshExecutors(key) {
      const chosen = key ? [entries.get(key)] : [...entries.values()];
      await Promise.all(
        chosen.map(async (entry) => {
          if (!entry?.enabled) return;
          if (entry.store.getState().connection !== "live") return;
          await entry.store.client.refreshExecutors();
        }),
      );
    },
    async refreshExecutor(key, executor, signal, mode) {
      const entry = entries.get(key);
      if (!entry) return null;
      assertConnected(entry);
      const target = executor.includes("~") ? resolve(executor) : { entry, value: executor };
      if (target.entry !== entry) return null;
      return (await entry.store.refreshExecutorModels?.(target.value, signal, mode)) ?? null;
    },
    unscopeExecutorId(id) {
      try {
        const { entry, value } = resolve(id);
        return { hostKey: entry.key, executor: value };
      } catch {
        return { hostKey: primaryEntry().key, executor: id };
      }
    },
    sourceForWorkspace: (id) => {
      try {
        return state.hostSources?.find((row) => row.key === resolve(id).entry.key);
      } catch {
        return undefined;
      }
    },
    sourceForProject: (id) => directory.sourceForWorkspace(id),
    sourceForComputerSession: (sessionId) => {
      try {
        if (sessionId.includes("~")) {
          return state.hostSources?.find((row) => row.key === route(sessionId).entry.key);
        }
        return state.hostSources?.find((row) => row.key === primaryEntry().key) ?? state.hostSources?.[0];
      } catch {
        return undefined;
      }
    },
    computerForHost: (key) => {
      const entry = entries.get(key) ?? (!remoteOnly && key === "local" ? local : undefined);
      if (!entry) return undefined;
      return scopedComputerForEntry(entry);
    },
    readAgentContextBundle: (agentId, opts) => {
      if (!client.readAgentContextBundle) {
        return Promise.reject(
          new HostRequestError(404, "context_bundle_unavailable", "Context bundle reads are unavailable on this Host"),
        );
      }
      return client.readAgentContextBundle(agentId, opts);
    },
    get companionsByHost() {
      return state.companionsByHost ?? {};
    },
    get allCompanions() {
      return state.allCompanions ?? state.companions;
    },
    get primaryCompanion() {
      return state.primaryCompanion ?? null;
    },
    get capacityByHost() {
      return state.capacityByHost ?? {};
    },
    async refreshCapacity(key, signal, options) {
      const minIntervalMs = options?.force ? 0 : (options?.minIntervalMs ?? 30_000);
      const now = Date.now();
      const chosen = key ? [entries.get(key)] : [...entries.values()];
      const out: Record<string, HostCapacitySnapshot | null> = { ...(state.capacityByHost ?? {}) };
      let changed = false;
      await Promise.all(
        chosen.map(async (entry) => {
          if (!entry?.enabled || !entry.store.client.capacity) return;
          const hid = entryRealHostId(entry) ?? entry.key;
          const existing = refreshedCapacityByHost.get(hid) ?? out[hid] ?? null;
          if (minIntervalMs > 0 && existing && now - existing.observedAt < minIntervalMs) return;
          try {
            const snap = await entry.store.client.capacity(signal);
            out[hid] = snap;
            refreshedCapacityByHost.set(hid, snap);
            changed = true;
          } catch {
            out[hid] = existing ?? entry.store.getState().capacity ?? null;
          }
        }),
      );
      if (changed && !disposed) {
        refreshedCapacityVersion++;
        publish();
      }
      return out;
    },
  };

  const entryComputerCache = new WeakMap<Entry, ComputerClient>();

  function resolveComputerSession(sessionId: string) {
    if (sessionId.includes("~")) {
      const { entry, source, value } = route(sessionId);
      return { computer: entry.store.client.computer, source, sessionId: value, entry };
    }
    const target = primaryEntry();
    return {
      computer: target.store.client.computer,
      source: sourceId(target.store.getState(), target.binding),
      sessionId,
      entry: target,
    };
  }

  // A scoped ID must never turn into a Host-wide command, even if its
  // decoded local component happens to be the reserved "all" route.
  async function stopOneComputerSession(
    sessionId: string,
    reason: string | undefined,
    signal: AbortSignal | undefined,
    requestId: string | undefined,
    owner?: Entry,
  ) {
    const resolved =
      owner && !sessionId.includes("~")
        ? { entry: owner, computer: owner.store.client.computer, sessionId }
        : resolveComputerSession(sessionId);
    const raw = resolved.sessionId;
    if (
      !raw ||
      raw === "all" ||
      (owner && owner !== resolved.entry) ||
      !resolved.entry.enabled ||
      entries.get(resolved.entry.key) !== resolved.entry
    ) {
      throw new HostRequestError(404, "host_resource_missing", "Original Host or device authorization was not found");
    }
    const result = await resolved.computer.emergencyStop(raw, reason, signal, requestId);
    if (!requestId) return result;
    if (
      result.sessionId !== raw ||
      entries.get(resolved.entry.key) !== resolved.entry ||
      !resolved.entry.enabled ||
      (sessionId.includes("~") &&
        sourceId(resolved.entry.store.getState(), resolved.entry.binding) !== sessionId.split("~")[0])
    ) {
      return { stoppedCount: result.stoppedCount, state: "unconfirmed" as const };
    }
    return { ...result, sessionId };
  }

  function scopedComputerForEntry(entry: Entry): ComputerClient {
    const cached = entryComputerCache.get(entry);
    if (cached) return cached;
    const raw = entry.store.client.computer;
    const unwrapForEntry = (sessionId: string): { target: ComputerClient; rawId: string; src: string | null } => {
      if (sessionId.includes("~")) {
        const res = resolveComputerSession(sessionId);
        return { target: res.computer, rawId: res.sessionId, src: res.source };
      }
      return {
        target: raw,
        rawId: sessionId,
        src: sourceId(entry.store.getState(), entry.binding),
      };
    };
    const wrapped: ComputerClient = {
      status: (signal, options) => raw.status(signal, options),
      reconnect: (signal) => (raw.reconnect ? raw.reconnect(signal) : raw.status(signal, { fresh: true })),
      listTargets: (opts) => raw.listTargets(opts),
      displays: raw.displays,
      async listSessions(signal) {
        const list = await raw.listSessions(signal);
        const src = sourceId(entry.store.getState(), entry.binding);
        return src ? list.map((s) => scopeComputerSession(s, src)) : list;
      },
      async getSession(sessionId, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        const sess = await target.getSession(rawId, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async openSession(targetId, opts, signal) {
        // A picker can outlive a pairing. The same key can now identify a new grant.
        if (entries.get(entry.key) !== entry) {
          throw new HostRequestError(404, "host_resource_missing", "Please reopen this Host resource");
        }
        if (opts?.hostKey != null && opts.hostKey !== entry.key) {
          throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
        }
        return computerClient.openSession(targetId, { ...opts, hostKey: entry.key }, signal);
      },
      async updateSession(sessionId, patch, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.updateSession) return this.getSession(sessionId, signal);
        const rawWs =
          typeof patch.workspaceId === "string" && patch.workspaceId.includes("~")
            ? route(patch.workspaceId).value
            : patch.workspaceId;
        const sess = await target.updateSession(
          rawId,
          { ...patch, ...(patch.workspaceId !== undefined ? { workspaceId: rawWs ?? null } : {}) },
          signal,
        );
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async resumeSession(sessionId, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.resumeSession) return this.getSession(sessionId, signal);
        const sess = await target.resumeSession(rawId, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async closeSession(sessionId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        await target.closeSession(rawId, signal);
      },
      async takeControl(sessionId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.takeControl(rawId, signal);
      },
      async renewLease(sessionId, leaseId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.renewLease) return target.takeControl(rawId, signal);
        return target.renewLease(rawId, leaseId, signal);
      },
      async releaseControl(sessionId, leaseId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        await target.releaseControl(rawId, leaseId, signal);
      },
      async emergencyStop(sessionId = "all", reason, signal, requestId) {
        if (sessionId === "all") return raw.emergencyStop("all", reason, signal, requestId);
        return stopOneComputerSession(sessionId, reason, signal, requestId, entry);
      },
      async inspect(sessionId, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.inspect(rawId, opts, signal);
      },
      async act(sessionId, input, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.act(rawId, input, signal);
      },
      async input(sessionId, body, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.input(rawId, body, signal);
      },
      async sendInput(sessionId, body, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.sendInput(rawId, body, signal);
      },
      async batch(sessionId, steps, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.batch(rawId, steps, signal);
      },
      async script(sessionId, code, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.script(rawId, code, opts, signal);
      },
      async wait(sessionId, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.wait(rawId, opts, signal);
      },
      async handoff(sessionId, input, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.handoff(rawId, input, signal);
      },
      async resumeHandoff(sessionId, input, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        const sess = await target.resumeHandoff(rawId, input, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async cancelHandoff(sessionId, input, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.cancelHandoff) return this.getSession(sessionId, signal);
        const sess = await target.cancelHandoff(rawId, input, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async recordStart(sessionId, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.recordStart(rawId, opts, signal);
      },
      async recordStop(sessionId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.recordStop(rawId, signal);
      },
      async readClipboard(sessionId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.readClipboard) return { supported: false, text: null, concealed: false, types: [] };
        return target.readClipboard(rawId, signal);
      },
      async writeClipboard(sessionId, payload, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.writeClipboard) return { supported: false, writtenType: "text", types: [] };
        return target.writeClipboard(rawId, payload, signal);
      },
      async uploadFile(sessionId, input, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.uploadFile) {
          throw new HostRequestError(404, "computer_unavailable", "File upload unavailable on this Host");
        }
        return target.uploadFile(rawId, input, signal);
      },
      async listFiles(sessionId, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.listFiles) return [];
        return target.listFiles(rawId, signal);
      },
      async listAudit(sessionId, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        if (!target.listAudit) return [];
        return target.listAudit(rawId, opts, signal);
      },
      async respondApproval(sessionId, input, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.respondApproval) {
          throw new HostRequestError(404, "computer_unavailable", "Approval API unavailable on this Host");
        }
        const sess = await target.respondApproval(rawId, input, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async attachBrowser(sessionId, browserSessionId, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.attachBrowser) {
          throw new HostRequestError(404, "computer_unavailable", "Browser attach unavailable on this Host");
        }
        const rawBrowserId =
          typeof browserSessionId === "string" && browserSessionId.includes("~")
            ? route(browserSessionId).value
            : browserSessionId;
        const res = await target.attachBrowser(rawId, rawBrowserId, signal);
        return src
          ? {
              ...res,
              computerSessionId: scoped(src, res.computerSessionId),
              browserSessionId: scoped(src, res.browserSessionId),
            }
          : res;
      },
      async upsertAnnotations(sessionId, body, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.upsertAnnotations(rawId, body, signal);
      },
      async clearAnnotations(sessionId, ids, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.clearAnnotations(rawId, ids, signal);
      },
      async transferMode(sessionId, req, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        const sess = await target.transferMode(rawId, req, signal);
        return src ? scopeComputerSession(sess, src) : sess;
      },
      async triggerBargeIn(sessionId, reason, signal, speech) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        const res = await target.triggerBargeIn(rawId, reason, signal, speech);
        return src ? { ...res, sessionId: scoped(src, res.sessionId) } : res;
      },
      async getAiVisionFrame(sessionId, opts, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.getAiVisionFrame(rawId, opts, signal);
      },
      async startLiveLoop(sessionId, req, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.startLiveLoop) {
          throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
        }
        const res = await target.startLiveLoop(rawId, req, signal);
        return src ? { ...res, sessionId: scoped(src, res.sessionId) } : res;
      },
      async sendLiveInstruction(sessionId, input, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.sendLiveInstruction) throw new HostRequestError(501, "unsupported", "Live text is unavailable.");
        const res = await target.sendLiveInstruction(rawId, input, signal);
        return src ? { ...res, sessionId: scoped(src, res.sessionId) } : res;
      },
      async stopLiveLoop(sessionId, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.stopLiveLoop) {
          throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
        }
        const res = await target.stopLiveLoop(rawId, signal);
        return src ? { ...res, sessionId: scoped(src, res.sessionId) } : res;
      },
      async getLiveLoopStatus(sessionId, signal) {
        const { target, rawId, src } = unwrapForEntry(sessionId);
        if (!target.getLiveLoopStatus) {
          throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
        }
        const res = await target.getLiveLoopStatus(rawId, signal);
        return src ? { ...res, sessionId: scoped(src, res.sessionId) } : res;
      },
      async getLiveCredentials(signal) {
        if (!raw.getLiveCredentials) {
          throw new HostRequestError(501, "unsupported", "Live credentials status is not supported by this Host");
        }
        return raw.getLiveCredentials(signal);
      },
      async updateLiveCredentials(patch, signal) {
        if (!raw.updateLiveCredentials) {
          throw new HostRequestError(501, "unsupported", "Updating live credentials is not supported by this Host");
        }
        return raw.updateLiveCredentials(patch, signal);
      },
      async getLoopTelemetry(opts, signal) {
        if (opts?.sessionId) {
          const { target, rawId, src } = unwrapForEntry(opts.sessionId);
          const res = await target.getLoopTelemetry({ ...opts, sessionId: rawId }, signal);
          return src
            ? {
                ...res,
                entries: res.entries.map((e) => ({
                  ...e,
                  sessionId: scoped(src, e.sessionId),
                  agentId: e.agentId ? scoped(src, e.agentId) : null,
                })),
              }
            : res;
        }
        const res = await raw.getLoopTelemetry(opts, signal);
        const src = sourceId(entry.store.getState(), entry.binding);
        return src
          ? {
              ...res,
              entries: res.entries.map((e) => ({
                ...e,
                sessionId: scoped(src, e.sessionId),
                agentId: e.agentId ? scoped(src, e.agentId) : null,
              })),
            }
          : res;
      },
      async recordLoopTelemetry(sessionId, telemetryEntry, signal) {
        const { target, rawId } = unwrapForEntry(sessionId);
        const rawAgentId =
          typeof telemetryEntry.agentId === "string" && telemetryEntry.agentId.includes("~")
            ? route(telemetryEntry.agentId).value
            : telemetryEntry.agentId;
        return target.recordLoopTelemetry(rawId, { ...telemetryEntry, sessionId: rawId, agentId: rawAgentId }, signal);
      },
      getSettings: (signal) => raw.getSettings(signal),
      updateSettings: (settings, signal) => raw.updateSettings(settings, signal),
      connectStream(sessionId, callbacks, streamOpts) {
        const { target, rawId } = unwrapForEntry(sessionId);
        return target.connectStream(rawId, callbacks, streamOpts);
      },
    };
    entryComputerCache.set(entry, wrapped);
    return wrapped;
  }

  const computerClient: ComputerClient = {
    status: (signal, options) => primaryEntry().store.client.computer.status(signal, options),
    reconnect: (signal) => {
      const comp = primaryEntry().store.client.computer;
      return comp.reconnect ? comp.reconnect(signal) : comp.status(signal, { fresh: true });
    },
    listTargets: (opts) => primaryEntry().store.client.computer.listTargets(opts),
    displays: {
      windows: (displayId, signal) => {
        const fn = primaryEntry().store.client.computer.displays.windows;
        return fn ? fn(displayId, signal) : Promise.resolve([]);
      },
      moveWindow: (displayId, input, signal) => {
        const fn = primaryEntry().store.client.computer.displays.moveWindow;
        if (!fn) {
          return Promise.reject(
            new HostRequestError(404, "computer_unavailable", "Display window move unavailable on this Host"),
          );
        }
        return fn(displayId, input, signal);
      },
      launch: (displayId, input, signal) => {
        const fn = primaryEntry().store.client.computer.displays.launch;
        if (!fn) {
          return Promise.reject(
            new HostRequestError(404, "computer_unavailable", "Display app launcher unavailable on this Host"),
          );
        }
        return fn(displayId, input, signal);
      },
      setCurtain: (displayId, active, signal) => {
        const fn = primaryEntry().store.client.computer.displays.setCurtain;
        if (!fn) {
          return Promise.resolve({ displayId, active: false, supported: false });
        }
        return fn(displayId, active, signal);
      },
    },
    async listSessions(signal) {
      const liveEntries = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const lists = await Promise.all(
        liveEntries.map(async (entry) => {
          try {
            const list = await entry.store.client.computer.listSessions(signal);
            const src = sourceId(entry.store.getState(), entry.binding);
            return src ? list.map((s) => scopeComputerSession(s, src)) : list;
          } catch {
            return [];
          }
        }),
      );
      return lists.flat();
    },
    async getSession(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      const sess = await resolved.computer.getSession(resolved.sessionId, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async openSession(targetId, opts, signal) {
      const { hostKey, ...restOpts } = opts ?? {};
      const selected = hostKey == null ? undefined : entries.get(hostKey);
      if (hostKey != null && !selected) {
        throw new HostRequestError(404, "host_resource_missing", "Please reopen this Host resource");
      }
      const workspace = opts?.workspaceId?.includes("~") ? route(opts.workspaceId) : undefined;
      const agent = opts?.agentId?.includes("~") ? route(opts.agentId) : undefined;
      const targetEntry = selected ?? workspace?.entry ?? agent?.entry ?? primaryEntry();
      if ((workspace && workspace.entry !== targetEntry) || (agent && agent.entry !== targetEntry)) {
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      }
      assertConnected(targetEntry);
      const sess = await targetEntry.store.client.computer.openSession(
        targetId,
        {
          ...restOpts,
          ...(workspace && { workspaceId: workspace.value }),
          ...(agent && { agentId: agent.value }),
        },
        signal,
      );
      const src = sourceId(targetEntry.store.getState(), targetEntry.binding);
      return src ? scopeComputerSession(sess, src) : sess;
    },
    async updateSession(sessionId, patch, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.updateSession) return this.getSession(sessionId, signal);
      const rawWs =
        typeof patch.workspaceId === "string" && patch.workspaceId.includes("~")
          ? route(patch.workspaceId).value
          : patch.workspaceId;
      const sess = await resolved.computer.updateSession(
        resolved.sessionId,
        { ...patch, ...(patch.workspaceId !== undefined ? { workspaceId: rawWs ?? null } : {}) },
        signal,
      );
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async resumeSession(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.resumeSession) return this.getSession(sessionId, signal);
      const sess = await resolved.computer.resumeSession(resolved.sessionId, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async closeSession(sessionId, signal) {
      if (sessionId === "all") {
        const liveEntries = [...entries.values()].filter(
          (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
        );
        await Promise.allSettled(liveEntries.map((e) => e.store.client.computer.closeSession("all", signal)));
        return;
      }
      const resolved = resolveComputerSession(sessionId);
      await resolved.computer.closeSession(resolved.sessionId, signal);
    },
    async takeControl(sessionId, signal, options) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.takeControl(resolved.sessionId, signal, options);
    },
    async renewLease(sessionId, leaseId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.renewLease) return resolved.computer.takeControl(resolved.sessionId, signal);
      return resolved.computer.renewLease(resolved.sessionId, leaseId, signal);
    },
    async releaseControl(sessionId, leaseId, signal) {
      const resolved = resolveComputerSession(sessionId);
      await resolved.computer.releaseControl(resolved.sessionId, leaseId, signal);
    },
    async emergencyStop(sessionId = "all", reason, signal, requestId) {
      if (sessionId !== "all") return stopOneComputerSession(sessionId, reason, signal, requestId);
      // A per-Host receipt has no valid combined scope. Callers requesting
      // one must use the intended Host's directory client.
      if (requestId) throw new HostRequestError(400, "invalid_input", "Choose a Host for this stop request");
      const liveEntries = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const results = await Promise.allSettled(
        liveEntries.map((e) => e.store.client.computer.emergencyStop("all", reason, signal)),
      );
      const stoppedCount = results.reduce((sum, r) => sum + (r.status === "fulfilled" ? r.value.stoppedCount : 0), 0);
      return { stoppedCount };
    },
    async inspect(sessionId, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.inspect(resolved.sessionId, opts, signal);
    },
    async act(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.act(resolved.sessionId, input, signal);
    },
    async input(sessionId, body, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.input(resolved.sessionId, body, signal);
    },
    async sendInput(sessionId, body, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.sendInput(resolved.sessionId, body, signal);
    },
    async batch(sessionId, steps, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.batch(resolved.sessionId, steps, signal);
    },
    async script(sessionId, code, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.script(resolved.sessionId, code, opts, signal);
    },
    async wait(sessionId, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.wait(resolved.sessionId, opts, signal);
    },
    async handoff(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.handoff(resolved.sessionId, input, signal);
    },
    async resumeHandoff(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      const sess = await resolved.computer.resumeHandoff(resolved.sessionId, input, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async cancelHandoff(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.cancelHandoff) return this.getSession(sessionId, signal);
      const sess = await resolved.computer.cancelHandoff(resolved.sessionId, input, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async recordStart(sessionId, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.recordStart(resolved.sessionId, opts, signal);
    },
    async recordStop(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.recordStop(resolved.sessionId, signal);
    },
    async readClipboard(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.readClipboard) return { supported: false, text: null, concealed: false, types: [] };
      return resolved.computer.readClipboard(resolved.sessionId, signal);
    },
    async writeClipboard(sessionId, payload, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.writeClipboard) return { supported: false, writtenType: "text", types: [] };
      return resolved.computer.writeClipboard(resolved.sessionId, payload, signal);
    },
    async uploadFile(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.uploadFile) {
        throw new HostRequestError(404, "computer_unavailable", "File upload unavailable on this Host");
      }
      return resolved.computer.uploadFile(resolved.sessionId, input, signal);
    },
    async listFiles(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.listFiles) return [];
      return resolved.computer.listFiles(resolved.sessionId, signal);
    },
    async listAudit(sessionId, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.listAudit) return [];
      return resolved.computer.listAudit(resolved.sessionId, opts, signal);
    },
    async respondApproval(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.respondApproval) {
        throw new HostRequestError(404, "computer_unavailable", "Approval API unavailable on this Host");
      }
      const sess = await resolved.computer.respondApproval(resolved.sessionId, input, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async attachBrowser(sessionId, browserSessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.attachBrowser) {
        throw new HostRequestError(404, "computer_unavailable", "Browser attach unavailable on this Host");
      }
      const rawBrowserId =
        typeof browserSessionId === "string" && browserSessionId.includes("~")
          ? route(browserSessionId).value
          : browserSessionId;
      const res = await resolved.computer.attachBrowser(resolved.sessionId, rawBrowserId, signal);
      return resolved.source
        ? {
            ...res,
            computerSessionId: scoped(resolved.source, res.computerSessionId),
            browserSessionId: scoped(resolved.source, res.browserSessionId),
          }
        : res;
    },
    async upsertAnnotations(sessionId, body, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.upsertAnnotations(resolved.sessionId, body, signal);
    },
    async clearAnnotations(sessionId, ids, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.clearAnnotations(resolved.sessionId, ids, signal);
    },
    async transferMode(sessionId, req, signal) {
      const resolved = resolveComputerSession(sessionId);
      const sess = await resolved.computer.transferMode(resolved.sessionId, req, signal);
      return resolved.source ? scopeComputerSession(sess, resolved.source) : sess;
    },
    async triggerBargeIn(sessionId, reason, signal, speech) {
      const resolved = resolveComputerSession(sessionId);
      const res = await resolved.computer.triggerBargeIn(resolved.sessionId, reason, signal, speech);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async getAiVisionFrame(sessionId, opts, signal) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.getAiVisionFrame(resolved.sessionId, opts, signal);
    },
    async startLiveLoop(sessionId, req, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.startLiveLoop) {
        throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
      }
      const res = await resolved.computer.startLiveLoop(resolved.sessionId, req, signal);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async sendLiveInstruction(sessionId, input, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.sendLiveInstruction)
        throw new HostRequestError(501, "unsupported", "Live text is unavailable.");
      const res = await resolved.computer.sendLiveInstruction(resolved.sessionId, input, signal);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async stopLiveLoop(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.stopLiveLoop) {
        throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
      }
      const res = await resolved.computer.stopLiveLoop(resolved.sessionId, signal);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async getLiveLoopStatus(sessionId, signal) {
      const resolved = resolveComputerSession(sessionId);
      if (!resolved.computer.getLiveLoopStatus) {
        throw new HostRequestError(501, "unsupported", "Live runner loop is not supported by this Host");
      }
      const res = await resolved.computer.getLiveLoopStatus(resolved.sessionId, signal);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async getLiveCredentials(signal) {
      const comp = primaryEntry().store.client.computer;
      if (!comp.getLiveCredentials) {
        throw new HostRequestError(501, "unsupported", "Live credentials status is not supported by this Host");
      }
      return comp.getLiveCredentials(signal);
    },
    async updateLiveCredentials(patch, signal) {
      const comp = primaryEntry().store.client.computer;
      if (!comp.updateLiveCredentials) {
        throw new HostRequestError(501, "unsupported", "Updating live credentials is not supported by this Host");
      }
      return comp.updateLiveCredentials(patch, signal);
    },
    async getLoopTelemetry(opts, signal) {
      if (opts?.sessionId) {
        const resolved = resolveComputerSession(opts.sessionId);
        const res = await resolved.computer.getLoopTelemetry({ ...opts, sessionId: resolved.sessionId }, signal);
        const src = resolved.source;
        return src
          ? {
              ...res,
              entries: res.entries.map((e) => ({
                ...e,
                sessionId: scoped(src, e.sessionId),
                agentId: e.agentId ? scoped(src, e.agentId) : null,
              })),
            }
          : res;
      }
      const primary = primaryEntry();
      const res = await primary.store.client.computer.getLoopTelemetry(opts, signal);
      const src = sourceId(primary.store.getState(), primary.binding);
      return src
        ? {
            ...res,
            entries: res.entries.map((e) => ({
              ...e,
              sessionId: scoped(src, e.sessionId),
              agentId: e.agentId ? scoped(src, e.agentId) : null,
            })),
          }
        : res;
    },
    async recordLoopTelemetry(sessionId, telemetryEntry, signal) {
      const resolved = resolveComputerSession(sessionId);
      const rawAgentId =
        typeof telemetryEntry.agentId === "string" && telemetryEntry.agentId.includes("~")
          ? route(telemetryEntry.agentId).value
          : telemetryEntry.agentId;
      return resolved.computer.recordLoopTelemetry(
        resolved.sessionId,
        { ...telemetryEntry, sessionId: resolved.sessionId, agentId: rawAgentId },
        signal,
      );
    },
    getSettings: (signal) => primaryEntry().store.client.computer.getSettings(signal),
    updateSettings: (settings, signal) => primaryEntry().store.client.computer.updateSettings(settings, signal),
    connectStream(sessionId, callbacks, streamOpts) {
      const resolved = resolveComputerSession(sessionId);
      return resolved.computer.connectStream(resolved.sessionId, callbacks, streamOpts);
    },
  };

  const { deviceAccess: localAccess, ...baseLocalClient } = localClient;
  const access = remoteOnly ? undefined : localAccess;
  const accessUpdate = access?.update;
  const localWorkspaceId = (id: string) => {
    const resource = resolve(id);
    if (resource.entry !== local) {
      throw new HostRequestError(400, "cross_host_resource", "Device grants can only authorize local workspaces");
    }
    return resource.value;
  };
  const projectDeviceGrant = (grant: DeviceGrant): DeviceGrant => {
    const source = sourceId(local.store.getState());
    if (!source) return grant;
    return {
      ...grant,
      workspaceIds: grant.workspaceIds.map((id) => scoped(source, id)),
      ...(grant.agentDispatchWorkspaceIds && {
        agentDispatchWorkspaceIds: grant.agentDispatchWorkspaceIds.map((id) => scoped(source, id)),
      }),
    };
  };
  const resolveBrowserSession = (sessionId: string) => {
    if (sessionId.includes("~")) {
      const { entry, source, value } = route(sessionId);
      const br = entry.store.client.browser;
      if (!br) throw new HostRequestError(404, "browser_unavailable", "Browser API unavailable on this Host");
      return { browser: br, source, sessionId: value, entry };
    }
    const target = primaryEntry();
    const br = target.store.client.browser;
    if (!br) throw new HostRequestError(404, "browser_unavailable", "Browser API unavailable on this Host");
    return {
      browser: br,
      source: sourceId(target.store.getState(), target.binding),
      sessionId,
      entry: target,
    };
  };

  const browserClient: BrowserClient = {
    async status(signal) {
      const br = primaryEntry().store.client.browser;
      if (!br) {
        return {
          ready: false,
          backend: "unavailable",
          desktopBridgeConnected: false,
          headlessAvailable: false,
          headlessExecutable: null,
          activeSessions: 0,
          message: "Browser API unavailable on this Host",
        };
      }
      return br.status(signal);
    },
    async listProfiles(signal) {
      const br = primaryEntry().store.client.browser;
      if (!br?.listProfiles) return [];
      return br.listProfiles(signal);
    },
    async createProfile(input, signal) {
      const br = primaryEntry().store.client.browser;
      if (!br?.createProfile) {
        throw new HostRequestError(404, "browser_unavailable", "Browser profiles unavailable on this Host");
      }
      return br.createProfile(input, signal);
    },
    async deleteProfile(profileId, signal) {
      const br = primaryEntry().store.client.browser;
      if (!br?.deleteProfile) {
        throw new HostRequestError(404, "browser_unavailable", "Browser profiles unavailable on this Host");
      }
      await br.deleteProfile(profileId, signal);
    },
    async listSessions(workspaceId, signal) {
      if (workspaceId && workspaceId.includes("~")) {
        const { entry, source, value } = route(workspaceId);
        const br = entry.store.client.browser;
        if (!br) return [];
        const list = await br.listSessions(value, signal);
        return list.map((s) => scopeBrowserSession(s, source));
      }
      const liveEntries = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const lists = await Promise.all(
        liveEntries.map(async (entry) => {
          const br = entry.store.client.browser;
          if (!br) return [];
          try {
            const list = await br.listSessions(workspaceId ?? undefined, signal);
            const src = sourceId(entry.store.getState(), entry.binding);
            return src ? list.map((s) => scopeBrowserSession(s, src)) : list;
          } catch {
            return [];
          }
        }),
      );
      return lists.flat();
    },
    async getSession(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.getSession(resolved.sessionId, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async openSession(opts, signal) {
      const defaultEntry = primaryEntry();
      let targetEntry = opts?.hostKey ? (entries.get(opts.hostKey) ?? defaultEntry) : defaultEntry;
      let rawWsId = opts?.workspaceId;
      let rawAgentId = opts?.agentId;
      if (typeof rawWsId === "string" && rawWsId.includes("~")) {
        const res = route(rawWsId);
        targetEntry = res.entry;
        rawWsId = res.value;
      }
      if (typeof rawAgentId === "string" && rawAgentId.includes("~")) {
        const res = route(rawAgentId);
        targetEntry = res.entry;
        rawAgentId = res.value;
      }
      const br = targetEntry.store.client.browser;
      if (!br) throw new HostRequestError(404, "browser_unavailable", "Browser API unavailable on this Host");
      const { hostKey: _hostKey, ...rest } = opts ?? {};
      const sess = await br.openSession(
        {
          ...rest,
          ...(rawWsId !== undefined ? { workspaceId: rawWsId } : {}),
          ...(rawAgentId !== undefined ? { agentId: rawAgentId } : {}),
        },
        signal,
      );
      const src = sourceId(targetEntry.store.getState(), targetEntry.binding);
      return src ? scopeBrowserSession(sess, src) : sess;
    },
    async updateSession(sessionId, patch, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const rawWs =
        typeof patch.workspaceId === "string" && patch.workspaceId.includes("~")
          ? route(patch.workspaceId).value
          : patch.workspaceId;
      const sess = await resolved.browser.updateSession(
        resolved.sessionId,
        { ...patch, ...(patch.workspaceId !== undefined ? { workspaceId: rawWs ?? null } : {}) },
        signal,
      );
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async syncState(sessionId, patch, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.syncState(resolved.sessionId, patch, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async closeSession(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      await resolved.browser.closeSession(resolved.sessionId, signal);
    },
    async navigate(sessionId, url, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.navigate(resolved.sessionId, url, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async back(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.back(resolved.sessionId, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async forward(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.forward(resolved.sessionId, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async reload(sessionId, opts, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.reload(resolved.sessionId, opts, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async snapshot(sessionId, opts, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const snap = await resolved.browser.snapshot(resolved.sessionId, opts, signal);
      return resolved.source ? { ...snap, sessionId: scoped(resolved.source, snap.sessionId) } : snap;
    },
    async act(sessionId, input, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const res = await resolved.browser.act(resolved.sessionId, input, signal);
      return resolved.source ? { ...res, sessionId: scoped(resolved.source, res.sessionId) } : res;
    },
    async batch(sessionId, steps, opts, signal) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.batch) {
        throw new HostRequestError(404, "browser_unavailable", "Browser batch unavailable on this Host");
      }
      const res = await resolved.browser.batch(resolved.sessionId, steps, opts, signal);
      return resolved.source
        ? {
            ...res,
            sessionId: scoped(resolved.source, res.sessionId),
            ...(res.snapshot
              ? { snapshot: { ...res.snapshot, sessionId: scoped(resolved.source, res.snapshot.sessionId) } }
              : {}),
          }
        : res;
    },
    async rawInput(sessionId, action, signal) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.rawInput) {
        throw new HostRequestError(404, "browser_unavailable", "Browser raw input unavailable on this Host");
      }
      return resolved.browser.rawInput(resolved.sessionId, action, signal);
    },
    async eval(sessionId, expression, signal) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.eval(resolved.sessionId, expression, signal);
    },
    async console(sessionId, opts) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.console(resolved.sessionId, opts);
    },
    async network(sessionId, opts) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.network(resolved.sessionId, opts);
    },
    async har(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.har) {
        throw new HostRequestError(404, "browser_unavailable", "Browser HAR export unavailable on this Host");
      }
      return resolved.browser.har(resolved.sessionId, signal);
    },
    async setViewport(sessionId, spec, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.setViewport(resolved.sessionId, spec, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async screenshot(sessionId, opts) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.screenshot(resolved.sessionId, opts);
    },
    async wait(sessionId, input, signal) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.wait(resolved.sessionId, input, signal);
    },
    async emergencyStop(sessionId, reason, signal) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.emergencyStop) {
        throw new HostRequestError(404, "browser_unavailable", "Browser emergency stop unavailable on this Host");
      }
      const sess = await resolved.browser.emergencyStop(resolved.sessionId, reason, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async issueStreamTicket(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.issueStreamTicket) {
        throw new HostRequestError(404, "browser_unavailable", "Browser live stream unavailable on this Host");
      }
      return resolved.browser.issueStreamTicket(resolved.sessionId, signal);
    },
    connectStream(sessionId, callbacks, streamOpts) {
      const resolved = resolveBrowserSession(sessionId);
      if (!resolved.browser.connectStream) {
        throw new HostRequestError(404, "browser_unavailable", "Browser live stream unavailable on this Host");
      }
      return resolved.browser.connectStream(resolved.sessionId, callbacks, streamOpts);
    },
    async takeControl(sessionId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.takeControl(resolved.sessionId, signal);
    },
    async renewLease(sessionId, leaseId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.renewLease(resolved.sessionId, leaseId, signal);
    },
    async releaseControl(sessionId, leaseId, signal) {
      const resolved = resolveBrowserSession(sessionId);
      await resolved.browser.releaseControl(resolved.sessionId, leaseId, signal);
    },
    async requestHandoff(sessionId, input, signal) {
      const resolved = resolveBrowserSession(sessionId);
      return resolved.browser.requestHandoff(resolved.sessionId, input, signal);
    },
    async resumeHandoff(sessionId, input, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.resumeHandoff(resolved.sessionId, input, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
    async cancelHandoff(sessionId, input, signal) {
      const resolved = resolveBrowserSession(sessionId);
      const sess = await resolved.browser.cancelHandoff(resolved.sessionId, input, signal);
      return resolved.source ? scopeBrowserSession(sess, resolved.source) : sess;
    },
  };

  async function refreshExecutorModels(executor: string, signal?: AbortSignal, mode?: "auto" | "manual") {
    const { entry, value } = routeMaybeScoped(executor);
    const info = await directory.refreshExecutor?.(entry.key, value, signal, mode);
    return info ? { ...info, id: executor } : null;
  }

  function genuiRoute(genuiId: string, opts?: GenuiReadOptions) {
    const { entry } = route(opts?.agentId || opts?.companionId || opts?.resourceId || genuiId);
    const unscope = (raw: string) => (raw.includes("~") ? resolve(raw).value : raw);
    return {
      client: entry.store.client,
      id: unscope(genuiId),
      owner: {
        ...(opts?.agentId ? { agentId: unscope(opts.agentId) } : {}),
        ...(opts?.companionId ? { companionId: unscope(opts.companionId) } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    };
  }

  const client: HostClient = {
    ...baseLocalClient,
    getRouteKind: () => {
      const target = activePrimaryEntry();
      return target?.transport?.path() ?? target?.store.client.getRouteKind?.() ?? null;
    },
    computer: computerClient,
    browser: browserClient,
    specs: (() => {
      const sc = (src: string | null, val: string) => (src ? scoped(src, val) : val);
      const scopeSpec = (src: string | null, sp: Spec): Spec => ({
        ...sp,
        id: sc(src, sp.id),
        projectId: sp.projectId ? sc(src, sp.projectId) : null,
        workspaceId: sp.workspaceId ? sc(src, sp.workspaceId) : null,
        linkedAgentIds: sp.linkedAgentIds.map((a) => sc(src, a)),
        coordinationId: sp.coordinationId ? sc(src, sp.coordinationId) : null,
        lastVerify: sp.lastVerify
          ? { ...sp.lastVerify, agentId: sp.lastVerify.agentId ? sc(src, sp.lastVerify.agentId) : null }
          : null,
      });
      const requireSpecs = (entry: Entry) => {
        const s = entry.store.client.specs;
        if (!s) {
          throw new HostRequestError(404, "specs_unavailable", "Spec endpoints are unavailable on this Host");
        }
        return s;
      };
      return {
        async list(signal) {
          const active = [...entries.values()].filter((e) => e.enabled && e.store.client.specs);
          const batches = await Promise.all(
            active.map(async (e) => {
              const s = e.store.client.specs;
              if (!s) return [];
              try {
                const src = sourceId(e.store.getState(), e.binding);
                return (await s.list(signal)).map((sp) => scopeSpec(src, sp));
              } catch {
                return [];
              }
            }),
          );
          return batches.flat().sort((a, b) => b.updatedAt - a.updatedAt);
        },
        async get(specIdInput, signal) {
          const res = resolve(specIdInput);
          const sp = await requireSpecs(res.entry).get(res.value, signal);
          return scopeSpec(res.source, sp);
        },
        async files(specIdInput, opts) {
          const res = resolve(specIdInput);
          const src = res.source;
          const wc = opts?.workingCopyWorkspaceId ? resolve(opts.workingCopyWorkspaceId).value : null;
          const out = await requireSpecs(res.entry).files(res.value, {
            ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
            workingCopyWorkspaceId: wc,
          });
          return {
            ...out,
            spec: scopeSpec(src, out.spec),
            fileWorkspaceId: sc(src, out.fileWorkspaceId),
            workingCopies: out.workingCopies.map((w) => ({
              ...w,
              workspaceId: sc(src, w.workspaceId),
            })),
          };
        },
        async validate(specIdInput, signal) {
          const res = resolve(specIdInput);
          const rep = await requireSpecs(res.entry).validate(res.value, signal);
          return { ...rep, specId: sc(res.source, rep.specId) };
        },
        async search(query, opts) {
          const active = [...entries.values()].filter((e) => e.enabled && e.store.client.specs);
          const batches = await Promise.all(
            active.map(async (e) => {
              const s = e.store.client.specs;
              if (!s) return [];
              try {
                const src = sourceId(e.store.getState(), e.binding);
                return (await s.search(query, opts)).map((h) => ({ ...h, specId: sc(src, h.specId) }));
              } catch {
                return [];
              }
            }),
          );
          return batches.flat().slice(0, opts?.limit ?? 30);
        },
      };
    })(),
    history: (() => {
      const findEntryByHostId = (hostId: string): Entry | undefined => {
        for (const entry of entries.values()) {
          if (entry.key === hostId || entry.binding?.hostId === hostId || entry.store.getState().host?.id === hostId) {
            return entry;
          }
        }
        return undefined;
      };

      const entryHostId = (entry: Entry): string =>
        entry.store.getState().host?.id ?? entry.binding?.hostId ?? entry.key;

      const entryHostName = (entry: Entry): string =>
        entry.binding?.alias ?? entry.store.getState().host?.name ?? entry.binding?.name ?? entry.key;

      const isEntryLive = (entry: Entry): boolean => {
        if (!entry.enabled) return false;
        const conn = entry.store.getState().connection;
        if (conn === "live") return true;
        if (entry === local && conn === "connecting" && !entry.store.getState().connectionError) return true;
        return false;
      };

      const fallbackContextFor = (entry: Entry) => {
        const storeState = entry.store.getState();
        const cachedTree = entry.cached?.tree;
        const rawState: HostState =
          storeState.agents.length > 0 || !cachedTree
            ? storeState
            : {
                ...storeState,
                host: storeState.host ?? cachedTree.host,
                projects: storeState.projects.length ? storeState.projects : cachedTree.projects,
                workspaces: storeState.workspaces.length ? storeState.workspaces : cachedTree.workspaces,
                agents: cachedTree.agents,
              };
        const cacheScope =
          entry.store.scopeForResource?.() ??
          (entry.binding
            ? { hostId: entry.binding.hostId, dataEpoch: entry.binding.dataEpoch, grantId: entry.binding.grant.id }
            : rawState.host?.id
              ? { hostId: rawState.host.id, dataEpoch: rawState.host.dataEpoch ?? "", grantId: null }
              : null);
        return {
          hostId: entryHostId(entry),
          hostName: entryHostName(entry),
          rawState,
          cacheScope,
          cache,
        };
      };

      const unscopeExecutorOpt = (executor: string | undefined): string | undefined => {
        if (!executor) return undefined;
        if (!executor.includes("~")) return executor;
        try {
          return resolve(executor).value;
        } catch {
          return executor;
        }
      };

      type ResolvedTargets =
        | {
            mode: "single";
            entry: Entry;
            baseQuery: HistorySessionsQuery;
          }
        | {
            mode: "fanout";
            targets: Array<{ entry: Entry; projectId?: string }>;
            baseQuery: HistorySessionsQuery;
          };

      const resolveQueryTargets = (query: HistorySessionsQuery): ResolvedTargets => {
        const {
          hostId: reqHostId,
          projectId: reqProjectId,
          workspaceId: reqWorkspaceId,
          executor: reqExec,
          ...rest
        } = query;
        const rawExecutor = unscopeExecutorOpt(reqExec);

        let pinnedEntry: Entry | null = null;
        let rawWorkspaceId: string | undefined = reqWorkspaceId;
        let rawProjectId: string | undefined = reqProjectId;
        let projectByEntry: Map<Entry, string> | null = null;

        const pin = (entry: Entry) => {
          if (pinnedEntry && pinnedEntry !== entry) {
            throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
          }
          pinnedEntry = entry;
        };

        if (reqHostId) {
          const matched = findEntryByHostId(reqHostId);
          if (!matched) throw new HostRequestError(404, "host_resource_missing", "Specified Host was not found");
          pin(matched);
        }

        if (reqWorkspaceId?.includes("~")) {
          const wsRes = resolve(reqWorkspaceId);
          pin(wsRes.entry);
          rawWorkspaceId = wsRes.value;
        }

        if (reqProjectId) {
          if (
            reqProjectId.startsWith("group:") ||
            reqProjectId.startsWith("project:") ||
            reqProjectId.startsWith("personal:")
          ) {
            const cp = (state.compositeProjects ?? []).find((c) => c.key === reqProjectId);
            if (cp && cp.projectIds.length > 0) {
              const map = new Map<Entry, string>();
              for (const pid of cp.projectIds) {
                try {
                  const r = resolve(pid);
                  if (!map.has(r.entry)) map.set(r.entry, r.value);
                } catch {
                  /* skip unresolved */
                }
              }
              if (map.size === 1) {
                const [only] = map.entries();
                if (only) {
                  pin(only[0]);
                  rawProjectId = only[1];
                }
              } else if (map.size > 1) {
                projectByEntry = map;
                rawProjectId = undefined;
              }
            }
          } else if (reqProjectId.startsWith("repo:")) {
            const repoKey = reqProjectId.slice("repo:".length);
            const map = new Map<Entry, string>();
            for (const ws of state.workspaces) {
              if (ws.git?.repoKey !== repoKey) continue;
              try {
                const r = resolve(ws.projectId);
                if (!map.has(r.entry)) map.set(r.entry, r.value);
              } catch {
                /* skip */
              }
            }
            if (map.size === 1) {
              const [only] = map.entries();
              if (only) {
                pin(only[0]);
                rawProjectId = only[1];
              }
            } else if (map.size > 1) {
              projectByEntry = map;
              rawProjectId = undefined;
            }
          } else if (reqProjectId.includes("~")) {
            const pRes = resolve(reqProjectId);
            pin(pRes.entry);
            rawProjectId = pRes.value;
          }
        }

        const cleanBase: HistorySessionsQuery = {
          ...rest,
          ...(rawWorkspaceId !== undefined ? { workspaceId: rawWorkspaceId } : {}),
          ...(rawProjectId !== undefined ? { projectId: rawProjectId } : {}),
          ...(rawExecutor !== undefined ? { executor: rawExecutor } : {}),
        };

        if (pinnedEntry) {
          const singleEntry: Entry = pinnedEntry;
          const mappedProj = projectByEntry?.get(singleEntry);
          return {
            mode: "single",
            entry: singleEntry,
            baseQuery: {
              ...cleanBase,
              ...(mappedProj !== undefined ? { projectId: mappedProj } : {}),
            },
          };
        }

        const enabledEntries = [...entries.values()].filter((e) => e.enabled);
        const mappedProjects = projectByEntry;
        const targets = mappedProjects
          ? enabledEntries.flatMap((entry) => {
              const projectId = mappedProjects.get(entry);
              return projectId !== undefined ? [{ entry, projectId }] : [];
            })
          : enabledEntries.map((entry) => ({ entry }));
        return { mode: "fanout", targets, baseQuery: cleanBase };
      };

      const querySingleSessions = async (
        entry: Entry,
        entryQuery: HistorySessionsQuery,
        isSingleHostRoute: boolean,
      ): Promise<{
        items: HistorySessionSummary[];
        nextCursor: string | null;
        facets: HistorySessionsResponse["facets"];
        hostStates: HistoryHostState[];
        src: string | null;
      }> => {
        const src = sourceId(entry.store.getState(), entry.binding);
        const hId = entryHostId(entry);
        const hName = entryHostName(entry);

        const runOffline = async (status: "offline" | "degraded", error: string | null) => {
          const fb = await offlineFallbackSessions(fallbackContextFor(entry), entryQuery);
          const scopedItems = fb.items.map((item) => scopeHistorySession(item, src, scoped));
          const sliced =
            isSingleHostRoute && entryQuery.limit !== undefined ? scopedItems.slice(0, entryQuery.limit) : scopedItems;
          return {
            items: sliced,
            nextCursor: null,
            facets: fb.facets,
            hostStates: [{ hostId: hId, hostName: hName, status, cachedFallbackCount: fb.cachedFallbackCount, error }],
            src,
          };
        };

        if (!isEntryLive(entry) || !entry.store.client.history) {
          return runOffline("offline", entry.store.getState().connectionError ?? null);
        }

        const bounded = isSingleHostRoute ? null : withTimeoutSignal(entryQuery.signal, HOST_HISTORY_FANOUT_TIMEOUT_MS);
        try {
          const res = await entry.store.client.history.sessions({
            ...entryQuery,
            ...(bounded ? { signal: bounded.signal } : {}),
          });
          const scopedItems = res.items.map((item) => scopeHistorySession(item, src, scoped));
          const hostStates: HistoryHostState[] =
            res.hostStates.length > 0 ? res.hostStates : [{ hostId: hId, hostName: hName, status: "online" }];
          return {
            items: scopedItems,
            nextCursor: res.nextCursor,
            facets: res.facets,
            hostStates,
            src,
          };
        } catch (err) {
          if (entryQuery.signal?.aborted) throw err;
          const status: "offline" | "degraded" = bounded?.didTimeout() ? "offline" : "degraded";
          return runOffline(status, err instanceof Error ? err.message : String(err));
        } finally {
          bounded?.cleanup();
        }
      };

      const querySingleSearch = async (
        entry: Entry,
        entryQuery: HistorySearchQuery,
        isSingleHostRoute: boolean,
      ): Promise<{
        hits: HistorySearchHit[];
        nextCursor: string | null;
        totalHits: number;
        truncated: boolean;
        shortQueryFallback?: boolean;
        normalizedQuery?: string;
        facets: HistorySearchResponse["facets"];
        hostStates: HistoryHostState[];
        src: string | null;
      }> => {
        const src = sourceId(entry.store.getState(), entry.binding);
        const hId = entryHostId(entry);
        const hName = entryHostName(entry);

        const runOffline = async (status: "offline" | "degraded", error: string | null) => {
          const fb = await offlineFallbackSearch(fallbackContextFor(entry), entryQuery);
          const scopedHits = fb.hits.map((hit) => scopeHistorySearchHit(hit, src, scoped));
          const sliced =
            isSingleHostRoute && entryQuery.limit !== undefined ? scopedHits.slice(0, entryQuery.limit) : scopedHits;
          return {
            hits: sliced,
            nextCursor: null,
            totalHits: fb.totalHits,
            truncated: false,
            facets: fb.facets,
            hostStates: [{ hostId: hId, hostName: hName, status, cachedFallbackCount: fb.cachedFallbackCount, error }],
            src,
          };
        };

        if (!isEntryLive(entry) || !entry.store.client.history) {
          return runOffline("offline", entry.store.getState().connectionError ?? null);
        }

        const bounded = isSingleHostRoute ? null : withTimeoutSignal(entryQuery.signal, HOST_HISTORY_FANOUT_TIMEOUT_MS);
        try {
          const res = await entry.store.client.history.search({
            ...entryQuery,
            ...(bounded ? { signal: bounded.signal } : {}),
          });
          const scopedHits = res.hits.map((hit) => scopeHistorySearchHit(hit, src, scoped));
          const hostStates: HistoryHostState[] =
            res.hostStates.length > 0 ? res.hostStates : [{ hostId: hId, hostName: hName, status: "online" }];
          return {
            hits: scopedHits,
            nextCursor: res.nextCursor,
            totalHits: res.totalHits,
            truncated: res.truncated,
            ...(res.shortQueryFallback !== undefined ? { shortQueryFallback: res.shortQueryFallback } : {}),
            normalizedQuery: res.normalizedQuery,
            facets: res.facets,
            hostStates,
            src,
          };
        } catch (err) {
          if (entryQuery.signal?.aborted) throw err;
          const status: "offline" | "degraded" = bounded?.didTimeout() ? "offline" : "degraded";
          return runOffline(status, err instanceof Error ? err.message : String(err));
        } finally {
          bounded?.cleanup();
        }
      };

      // Each source retains at most two adjacent native pages per operation. The existing
      // Host cache invalidates them on history index events, grant loss and data-epoch changes.
      function bufferedPage<Q extends HistorySessionsQuery, R extends { hostStates: HistoryHostState[] }>(
        kind: string,
        fetchPage: (entry: Entry, query: Q, single: boolean) => Promise<R>,
      ) {
        return async (entry: Entry, query: Q, firstPage: boolean): Promise<R> => {
          query.signal?.throwIfAborted();
          if (!isEntryLive(entry) || (entry.binding && entry.binding.grant.expiresAt <= Date.now())) {
            return fetchPage(entry, query, false);
          }
          const key = `history:federation:${kind}`;
          const cache = entry.store.resources;
          const snapshot = cache.peek<Map<string, R>>(key);
          const { signal: _signal, ...params } = query;
          const fingerprint = JSON.stringify(params);
          let pages = snapshot?.data;
          if (firstPage || !pages || snapshot?.stale) {
            pages = new Map();
            cache.prime(key, pages, { staleTimeMs: 60_000, gcTimeMs: 60_000 });
          }
          const hit = pages.get(fingerprint);
          if (hit) return hit;
          const result = await fetchPage(entry, query, false);
          if (result.hostStates.every((host) => host.status === "online")) {
            pages.set(fingerprint, result);
            for (const key of pages.keys()) {
              if (pages.size <= 2) break;
              pages.delete(key);
            }
          }
          return result;
        };
      }
      const sessionPage = bufferedPage("sessions", querySingleSessions);
      const searchPage = bufferedPage("search", querySingleSearch);

      const historyClient: HistoryClient = {
        async sessions(query = {}): Promise<HistorySessionsResponse> {
          const resolved = resolveQueryTargets(query);
          if (resolved.mode === "single") {
            const single = await querySingleSessions(resolved.entry, resolved.baseQuery, true);
            const resolver = buildProjectFacetResolver(
              state.compositeProjects ?? [],
              state.workspaces,
              single.items,
              scoped,
            );
            return {
              items: single.items,
              nextCursor: single.nextCursor,
              facets: aggregateHistoryFacets([{ src: single.src, facets: single.facets }], resolver, scoped),
              hostStates: single.hostStates,
            };
          }

          if (resolved.targets.length === 0) {
            return { items: [], nextCursor: null, facets: emptyHistoryFacets(), hostStates: [] };
          }

          const { cursor, ...base } = resolved.baseQuery;
          const {
            selected: pageItems,
            candidates: allItems,
            results: batchResults,
            nextCursor,
          } = await federatedHistoryPage(
            resolved.targets.map((target) => ({
              ...target,
              key: sourceId(target.entry.store.getState(), target.entry.binding) ?? target.entry.key,
            })),
            cursor,
            base.limit ?? 40,
            ({ entry, projectId }, anchor, limit) => {
              return sessionPage(
                entry,
                {
                  ...base,
                  limit,
                  ...(anchor !== undefined ? { cursor: anchor } : {}),
                  ...(projectId !== undefined ? { projectId } : {}),
                },
                !cursor && anchor === undefined,
              );
            },
            (result) => result.items,
            (a, b) => compareHistorySessions(a, b, query.sort ?? "updated"),
          );
          const resolver = buildProjectFacetResolver(state.compositeProjects ?? [], state.workspaces, allItems, scoped);
          const facets = aggregateHistoryFacets(
            batchResults.map((r) => ({ src: r.src, facets: r.facets })),
            resolver,
            scoped,
          );
          const hostStates = batchResults.flatMap((r) => r.hostStates);

          return {
            items: pageItems,
            nextCursor,
            facets,
            hostStates,
          };
        },

        async search(queryInput, opts): Promise<HistorySearchResponse> {
          const normalizedInput: HistorySearchQuery =
            typeof queryInput === "string" ? { ...opts, q: queryInput } : { ...opts, ...queryInput };
          const { q, includeReasoning, includeToolOutput, ...sessionsPart } = normalizedInput;
          const resolved = resolveQueryTargets(sessionsPart);
          const fallbackNormalizedQuery = parseHistoryQuery(q, Date.now(), normalizedInput.tzOffsetMin ?? 0).normalized;

          if (resolved.mode === "single") {
            const singleQuery: HistorySearchQuery = {
              ...resolved.baseQuery,
              q,
              ...(includeReasoning !== undefined ? { includeReasoning } : {}),
              ...(includeToolOutput !== undefined ? { includeToolOutput } : {}),
            };
            const single = await querySingleSearch(resolved.entry, singleQuery, true);
            const resolver = buildProjectFacetResolver(
              state.compositeProjects ?? [],
              state.workspaces,
              single.hits.map((h) => h.session),
              scoped,
            );
            return {
              query: q,
              normalizedQuery: single.normalizedQuery ?? fallbackNormalizedQuery,
              hits: single.hits,
              nextCursor: single.nextCursor,
              totalHits: single.totalHits,
              truncated: single.truncated,
              ...(single.shortQueryFallback !== undefined ? { shortQueryFallback: single.shortQueryFallback } : {}),
              facets: aggregateHistoryFacets([{ src: single.src, facets: single.facets }], resolver, scoped),
              hostStates: single.hostStates,
            };
          }

          if (resolved.targets.length === 0) {
            return {
              query: q,
              normalizedQuery: fallbackNormalizedQuery,
              hits: [],
              nextCursor: null,
              totalHits: 0,
              truncated: false,
              facets: emptyHistoryFacets(),
              hostStates: [],
            };
          }

          const { cursor, ...base } = resolved.baseQuery;
          const {
            selected: pageHits,
            candidates: allHits,
            results: batchResults,
            nextCursor,
          } = await federatedHistoryPage(
            resolved.targets.map((target) => ({
              ...target,
              key: sourceId(target.entry.store.getState(), target.entry.binding) ?? target.entry.key,
            })),
            cursor,
            base.limit ?? 30,
            ({ entry, projectId }, anchor, limit) => {
              return searchPage(
                entry,
                {
                  ...base,
                  limit,
                  ...(anchor !== undefined ? { cursor: anchor } : {}),
                  ...(projectId !== undefined ? { projectId } : {}),
                  q,
                  ...(includeReasoning !== undefined ? { includeReasoning } : {}),
                  ...(includeToolOutput !== undefined ? { includeToolOutput } : {}),
                },
                !cursor && anchor === undefined,
              );
            },
            (result) => result.hits,
            (a, b) => compareHistoryHits(a, b, normalizedInput.sort ?? "relevance"),
          );
          const totalHits = batchResults.reduce((sum, r) => sum + r.totalHits, 0);
          const truncated = batchResults.some((r) => r.truncated);
          const shortQueryFallback = batchResults.some((r) => r.shortQueryFallback === true);
          const normalizedQuery =
            batchResults.find((r) => r.normalizedQuery)?.normalizedQuery ?? fallbackNormalizedQuery;

          const resolver = buildProjectFacetResolver(
            state.compositeProjects ?? [],
            state.workspaces,
            allHits.map((h) => h.session),
            scoped,
          );
          const facets = aggregateHistoryFacets(
            batchResults.map((r) => ({ src: r.src, facets: r.facets })),
            resolver,
            scoped,
          );
          const hostStates = batchResults.flatMap((r) => r.hostStates);

          return {
            query: q,
            normalizedQuery,
            hits: pageHits,
            nextCursor,
            totalHits,
            truncated,
            ...(shortQueryFallback ? { shortQueryFallback: true } : {}),
            facets,
            hostStates,
          };
        },

        async exportSession(query) {
          let target: Entry | undefined;
          let rawKey = query.key;
          const parsedKey = parseSessionIdentifier(query.key, {
            allowBareAgentId: false,
            allowUnknownExecutorPrefix: false,
          });
          if (parsedKey?.kind === "ramulus" && parsedKey.sourceScope) {
            const res = route(parsedKey.agentId);
            target = res.entry;
            rawKey = `ramulus:${res.value}`;
          } else if (query.key.includes("~")) {
            const res = route(query.key);
            target = res.entry;
            rawKey = res.value;
          }

          if (query.hostId) {
            const explicit = findEntryByHostId(query.hostId);
            if (!explicit) throw new HostRequestError(404, "host_resource_missing", "Specified Host was not found");
            if (target && target !== explicit) {
              throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
            }
            target = explicit;
          }

          const resolvedEntry = target ?? activePrimaryEntry() ?? primaryEntry();
          assertConnected(resolvedEntry);
          if (!resolvedEntry.store.client.history) {
            throw new HostRequestError(404, "history_unavailable", "History export is unavailable on this Host");
          }
          const { hostId: _hostId, ...forwarded } = query;
          return resolvedEntry.store.client.history.exportSession({ ...forwarded, key: rawKey });
        },

        async status(opts): Promise<HistoryIndexStatus> {
          const signal = opts instanceof AbortSignal ? opts : opts?.signal;
          const requestedHostId = opts instanceof AbortSignal ? undefined : opts?.hostId;
          if (requestedHostId) {
            const entry = findEntryByHostId(requestedHostId);
            if (!entry) throw new HostRequestError(404, "host_resource_missing", "Specified Host was not found");
            assertConnected(entry);
            if (!entry.store.client.history) {
              throw new HostRequestError(
                404,
                "history_unavailable",
                "History index status is unavailable on this Host",
              );
            }
            return entry.store.client.history.status(signal);
          }
          const liveEntries = [...entries.values()].filter((e) => isEntryLive(e) && e.store.client.history);
          const statuses = await Promise.all(
            liveEntries.map(async (entry) => {
              const history = entry.store.client.history;
              if (!history) return null;
              const bounded = withTimeoutSignal(signal, HOST_HISTORY_FANOUT_TIMEOUT_MS);
              try {
                return await history.status(bounded.signal);
              } catch (err) {
                if (signal?.aborted) throw err;
                return null;
              } finally {
                bounded.cleanup();
              }
            }),
          );
          return aggregateHistoryStatus(statuses.filter((s): s is HistoryIndexStatus => s !== null));
        },

        async reindex(input, signal): Promise<HistoryReindexResponse> {
          const sig = signal ?? input?.signal;
          const target = input?.hostId ? findEntryByHostId(input.hostId) : (activePrimaryEntry() ?? primaryEntry());
          if (!target) throw new HostRequestError(404, "host_resource_missing", "Specified Host was not found");
          assertConnected(target);
          if (!target.store.client.history) {
            throw new HostRequestError(404, "history_unavailable", "History reindexing is unavailable on this Host");
          }
          return target.store.client.history.reindex(
            { ...(input?.target !== undefined ? { target: input.target } : {}) },
            sig,
          );
        },
      };
      return historyClient;
    })(),
    companion: (() => {
      const sc = (src: string | null, val: string) => (src ? scoped(src, val) : val);
      const resolveCompanionTarget = (companionId: string) => {
        if (companionId.includes("~")) return route(companionId);
        const target = primaryEntry();
        assertConnected(target);
        return {
          entry: target,
          source: sourceId(target.store.getState(), target.binding),
          value: companionId,
        };
      };
      const requireCompanionClient = (entry: Entry): CompanionClient => {
        if (!entry.store.client.companion) {
          throw new HostRequestError(404, "companion_unavailable", "Companion endpoints are unavailable on this Host");
        }
        return entry.store.client.companion;
      };
      return {
        async list(signal) {
          const liveEntries = [...entries.values()].filter(
            (e) =>
              e.enabled &&
              entryHasCompanionCap(e) &&
              e.store.client.companion &&
              (e === local || e.store.getState().connection === "live"),
          );
          const batches = await Promise.all(
            liveEntries.map(async (entry) => {
              const companionClient = entry.store.client.companion;
              if (!companionClient) return [];
              try {
                const src = sourceId(entry.store.getState(), entry.binding);
                const rows = await companionClient.list(signal);
                return rows.map((p) => ({ ...p, companionId: sc(src, p.companionId) }));
              } catch {
                return [];
              }
            }),
          );
          return batches.flat();
        },
        async defaults(signal) {
          const target = activePrimaryEntry();
          if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
          return requireCompanionClient(target).defaults(signal);
        },
        async get(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const cfg = await requireCompanionClient(entry).get(value, signal);
          return { ...cfg, companionId: sc(source, cfg.companionId) };
        },
        async messages(companionId, query) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const page = await requireCompanionClient(entry).messages(value, query);
          return {
            ...page,
            messages: page.messages.map((m) => ({ ...m, companionId: sc(source, m.companionId) })),
          };
        },
        async uploadAttachment(companionId, payload, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).uploadAttachment(value, payload, signal);
        },
        async artifacts(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).artifacts(value, opts);
          return list.map((a) => ({ ...a, companionId: sc(source, a.companionId) }));
        },
        async permissions(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).permissions(value, signal);
          return list.map((p) => ({ ...p, companionId: sc(source, p.companionId) }));
        },
        async artifact(companionId, artifactId, opts) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).artifact(value, artifactId, {
            ...opts,
            ...(opts?.scheduler === undefined && entry.store.mediaScheduler
              ? { scheduler: entry.store.mediaScheduler }
              : {}),
            ...(opts?.scope === undefined ? { scope: entry.store.scopeForResource?.() ?? null } : {}),
          });
        },
        async artifactRange(companionId, artifactId, range, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          const readRange = requireCompanionClient(entry).artifactRange;
          if (!readRange) {
            throw new HostRequestError(
              404,
              "range_preview_unavailable",
              "Range artifact preview is unavailable on this Host",
            );
          }
          return readRange(value, artifactId, range, signal);
        },
        async uploadAvatar(companionId, payload, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          const companionClient = requireCompanionClient(entry);
          if (!companionClient.uploadAvatar) {
            throw new Error("Connected Host client does not support Companion avatar uploads");
          }
          return companionClient.uploadAvatar(value, payload, signal);
        },
        async avatarAsset(companionId, assetId, slot, opts) {
          const { entry, value } = resolveCompanionTarget(companionId);
          const companionClient = requireCompanionClient(entry);
          if (!companionClient.avatarAsset) {
            throw new Error("Connected Host client does not support Companion avatar assets");
          }
          return companionClient.avatarAsset(value, assetId, slot, {
            ...opts,
            ...(opts?.scheduler === undefined && entry.store.mediaScheduler
              ? { scheduler: entry.store.mediaScheduler }
              : {}),
            ...(opts?.scope === undefined ? { scope: entry.store.scopeForResource?.() ?? null } : {}),
          });
        },
        async exportAvatar(companionId, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          const companionClient = requireCompanionClient(entry);
          if (!companionClient.exportAvatar) {
            throw new Error("Connected Host client does not support Companion avatar export");
          }
          return companionClient.exportAvatar(value, signal);
        },
        async turns(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).turns(value, opts);
          return list.map((t) => ({ ...t, companionId: sc(source, t.companionId) }));
        },
        async turnTrace(companionId, turnId, opts) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).turnTrace(value, turnId, opts);
        },
        async turnContext(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const ctx = await requireCompanionClient(entry).turnContext(value, signal);
          return { ...ctx, companionId: sc(source, ctx.companionId) };
        },
        async publishReceipt(companionId, opId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const rec = await requireCompanionClient(entry).publishReceipt(value, opId, signal);
          return rec ? { ...rec, companionId: sc(source, rec.companionId) } : null;
        },
        async workers(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).workers(value, opts);
          return list.map((w) => ({ ...w, companionId: sc(source, w.companionId) }));
        },
        async matters(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).matters(value, signal);
          return list.map((m) => ({ ...m, companionId: sc(source, m.companionId) }));
        },
        async delegations(companionId, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).delegations(value, signal);
        },
        async delegationTargets(originHostIdOrSignal, maybeSignal) {
          const originHostId =
            typeof originHostIdOrSignal === "string"
              ? originHostIdOrSignal
              : originHostIdOrSignal &&
                  typeof originHostIdOrSignal === "object" &&
                  !(originHostIdOrSignal instanceof AbortSignal)
                ? (originHostIdOrSignal.originHostId ?? undefined)
                : undefined;
          const signal =
            originHostIdOrSignal instanceof AbortSignal
              ? originHostIdOrSignal
              : originHostIdOrSignal && typeof originHostIdOrSignal === "object" && "signal" in originHostIdOrSignal
                ? originHostIdOrSignal.signal
                : maybeSignal;
          const liveEntries = [...entries.values()].filter(
            (e) => e.enabled && entryHasCompanionCap(e) && e.store.getState().connection === "live",
          );
          const byKey = new Map<string, CompanionDelegationTarget>();
          const origin = originHostId
            ? (findLiveEntryByHostId(originHostId) ?? findHostEntryById(originHostId) ?? null)
            : activePrimaryEntry();
          const originRealHostId = origin ? entryRealHostId(origin) : (originHostId ?? null);
          const originAllowsRelay = Boolean(origin && isEntryRelayAuthorized(origin));

          if (origin?.store.client.companion) {
            try {
              const directTargets = await origin.store.client.companion.delegationTargets(signal);
              for (const t of directTargets) {
                const key = `${t.hostId}:${t.companionId}`;
                byKey.set(key, t);
              }
            } catch {
              /* fall through to directory synthesis */
            }
          }

          for (const entry of liveEntries) {
            const st = entry.store.getState();
            const hostId = entryRealHostId(entry);
            if (!hostId) continue;
            const hostName = entry.binding?.alias ?? st.host?.name ?? entry.binding?.name ?? entry.key;
            const dataEpoch = entryRealDataEpoch(entry) ?? "";
            const isLocalToOrigin = hostId === originRealHostId;
            const relayEligible = isEntryRelayAuthorized(entry) && originAllowsRelay;
            for (const p of st.companions) {
              const key = `${hostId}:${p.companionId}`;
              const existing = byKey.get(key);
              if (existing) {
                if (!isLocalToOrigin && relayEligible) {
                  const modes = new Set(existing.transportModes ?? [existing.transportMode]);
                  modes.add("client_relay");
                  byKey.set(key, { ...existing, transportModes: [...modes] });
                }
                continue;
              }
              const mode: CompanionDelegationTarget["transportMode"] = isLocalToOrigin ? "local" : "client_relay";
              const eligible = isLocalToOrigin ? p.status === "active" : relayEligible && p.status === "active";
              const ineligibleReason = eligible
                ? null
                : p.status !== "active"
                  ? `Companion status is ${p.status}`
                  : "Cross-Host delegation is disabled on one or both Hosts";
              byKey.set(key, {
                hostId,
                hostName,
                dataEpoch,
                companionId: p.companionId,
                slug: p.slug,
                name: p.name,
                isPrimary: p.isPrimary,
                status: p.status,
                local: isLocalToOrigin,
                transportMode: mode,
                transportModes: [mode],
                eligible,
                ineligibleReason,
              });
            }
          }
          return [...byKey.values()];
        },
        async delegationAttachment(companionId, delegationId, name, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).delegationAttachment(value, delegationId, name, signal);
        },
        async relayDelegationArtifact(delegationId, name, signal) {
          const target = activePrimaryEntry();
          if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
          return requireCompanionClient(target).relayDelegationArtifact(delegationId, name, signal);
        },
        async memory(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const ov = await requireCompanionClient(entry).memory(value, opts);
          return {
            ...ov,
            companionId: sc(source, ov.companionId),
            recentRuns: ov.recentRuns.map((r) => ({ ...r, companionId: sc(source, r.companionId) })),
          };
        },
        async memoryFile(companionId, path, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const file = await requireCompanionClient(entry).memoryFile(value, path, signal);
          return { ...file, companionId: sc(source, file.companionId) };
        },
        async memoryRuns(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).memoryRuns(value, signal);
          return list.map((r) => ({ ...r, companionId: sc(source, r.companionId) }));
        },
        async files(companionId, path, signal) {
          const { entry, value } = resolveCompanionTarget(companionId);
          return requireCompanionClient(entry).files(value, path, signal);
        },
        async capabilities(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const cap = await requireCompanionClient(entry).capabilities(value, signal);
          return { ...cap, companionId: sc(source, cap.companionId) };
        },
        async triggers(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).triggers(value, signal);
          return list.map((t) => ({ ...t, companionId: sc(source, t.companionId) }));
        },
        async triggerRuns(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).triggerRuns(value, opts);
          return list.map((r) => ({ ...r, companionId: sc(source, r.companionId) }));
        },
        async triggerPreview(companionId, triggerId, payload, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const res = await requireCompanionClient(entry).triggerPreview(value, triggerId, payload, opts);
          return { ...res, companionId: sc(source, res.companionId) };
        },
        async notificationRules(companionId, signal) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).notificationRules(value, signal);
          return list.map((r) => ({ ...r, companionId: r.companionId ? sc(source, r.companionId) : null }));
        },
        async notificationDeliveries(companionId, opts) {
          const { entry, source, value } = resolveCompanionTarget(companionId);
          const list = await requireCompanionClient(entry).notificationDeliveries(value, opts);
          return list.map((d) => ({ ...d, companionId: sc(source, d.companionId) }));
        },
      } satisfies CompanionClient;
    })(),
    ...(access && {
      deviceAccess: {
        ...access,
        list: async (signal) => (await access.list(signal)).map(projectDeviceGrant),
        invite: (input) =>
          access.invite({
            ...input,
            workspaceIds: (input.workspaceIds ?? []).map(localWorkspaceId),
            ...(input.agentDispatchWorkspaceIds && {
              agentDispatchWorkspaceIds: input.agentDispatchWorkspaceIds.map(localWorkspaceId),
            }),
          }),
        ...(accessUpdate && {
          update: async (id, input) =>
            projectDeviceGrant(
              await accessUpdate.call(access, id, {
                ...input,
                ...(input.agentDispatchWorkspaceIds && {
                  agentDispatchWorkspaceIds: input.agentDispatchWorkspaceIds.map(localWorkspaceId),
                }),
              }),
            ),
        }),
      },
    }),
    async context(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.context) {
        throw new HostRequestError(404, "context_unavailable", "Context inspection is unavailable on this Host");
      }
      return target.store.client.context(signal);
    },
    async capacity(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.capacity) {
        throw new HostRequestError(404, "capacity_unavailable", "Capacity inspection is unavailable on this Host");
      }
      return target.store.client.capacity(signal);
    },
    async listSkills(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.listSkills) return [];
      return target.store.client.listSkills(signal);
    },
    async getSkill(name, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getSkill) {
        throw new HostRequestError(404, "skills_unavailable", "Skills catalog is unavailable on this Host");
      }
      return target.store.client.getSkill(name, signal);
    },
    async listProfiles(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.listProfiles) return [];
      return target.store.client.listProfiles(signal);
    },
    async getProfile(name, suite, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getProfile) {
        throw new HostRequestError(404, "profiles_unavailable", "Profiles are unavailable on this Host");
      }
      return target.store.client.getProfile(name, suite, signal);
    },
    async listSuites(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.listSuites) return [];
      return target.store.client.listSuites(signal);
    },
    async getSuite(name, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getSuite) {
        throw new HostRequestError(404, "suites_unavailable", "Suites are unavailable on this Host");
      }
      return target.store.client.getSuite(name, signal);
    },
    async previewSuite(name, options, signal) {
      let target: Entry | undefined;
      let rawWorkspaceId = options?.workspaceId;
      let rawParentExecutor = options?.parentExecutor;
      if (rawWorkspaceId?.includes("~")) {
        const wsRes = route(rawWorkspaceId);
        target = wsRes.entry;
        rawWorkspaceId = wsRes.value;
      }
      if (rawParentExecutor?.includes("~")) {
        const execRes = route(rawParentExecutor);
        if (target && execRes.entry !== target) {
          throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
        }
        target ??= execRes.entry;
        rawParentExecutor = execRes.value;
      }
      target ??= activePrimaryEntry() ?? undefined;
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.previewSuite) {
        throw new HostRequestError(404, "suite_preview_unavailable", "Suite preview is unavailable on this Host");
      }
      const nextOpts: { workspaceId?: string; parentExecutor?: ExecutorId } = {};
      if (rawWorkspaceId !== undefined) nextOpts.workspaceId = rawWorkspaceId;
      if (rawParentExecutor !== undefined) nextOpts.parentExecutor = rawParentExecutor;
      return target.store.client.previewSuite(name, Object.keys(nextOpts).length > 0 ? nextOpts : undefined, signal);
    },
    async recommendCapabilityRouting(options, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.recommendCapabilityRouting) {
        throw new HostRequestError(
          404,
          "library_routing_unavailable",
          "Capability routing recommendation is unavailable on this Host",
        );
      }
      return target.store.client.recommendCapabilityRouting(options, signal);
    },
    async resolveLaunch(workspaceId, executor, surface, options) {
      const { entry, source, value } = route(workspaceId);
      if (!entry.store.client.resolveLaunch)
        throw new HostRequestError(404, "unsupported", "Launch resolution unavailable");
      const input = options?.fromAgent ? { ...options, fromAgent: onSameHost(entry, options.fromAgent) } : options;
      const result = await entry.store.client.resolveLaunch(value, onSameHost(entry, executor), surface, input);
      return { ...result, workspaceId: scoped(source, result.workspaceId), executor: scoped(source, result.executor) };
    },
    async agentIdentity(agentId, request, signal) {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.agentIdentity)
        throw new HostRequestError(404, "unsupported", "Session identity unavailable");
      // Account references use Host-local IDs, as in scopeAgent. Only session and executor IDs are directory resources.
      const result = await entry.store.client.agentIdentity(value, request, signal);
      return {
        ...result,
        agentId: scoped(source, result.agentId),
        workspaceId: scoped(source, result.workspaceId),
        executor: scoped(source, result.executor),
      };
    },
    async agentConfig(agentId, signal) {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.agentConfig)
        throw new HostRequestError(404, "unsupported", "Session configuration unavailable");
      const result = await entry.store.client.agentConfig(value, signal);
      const id = (s: string) => scoped(source, s);
      const turn = result.observedTurn,
        pending = result.pendingSwitch;
      return {
        ...result,
        agentId: id(result.agentId),
        workspaceId: id(result.workspaceId),
        executor: id(result.executor),
        ...(turn ? { observedTurn: { ...turn, id: id(turn.id), executor: turn.executor && id(turn.executor) } } : {}),
        ...(pending
          ? { pendingSwitch: { ...pending, fromExecutor: id(pending.fromExecutor), itemId: id(pending.itemId) } }
          : {}),
      };
    },
    async libraryConsumers(entryId, signal) {
      const { entry, value } = routeLibraryEntry(entryId);
      if (!entry.store.client.libraryConsumers)
        throw new HostRequestError(404, "unsupported", "Library consumer data unavailable");
      const source = sourceId(entry.store.getState(), entry.binding);
      const id = (s: string) => (source ? scoped(source, s) : s);
      const result = await entry.store.client.libraryConsumers(value, signal);
      return {
        ...result,
        entryId: id(result.entryId),
        sessions: result.sessions.map((s) => ({
          ...s,
          agentId: id(s.agentId),
          workspaceId: id(s.workspaceId),
          executor: id(s.executor),
        })),
        companions: result.companions.map((c) => ({ ...c, companionId: id(c.companionId) })),
        schedules: result.schedules.map((p) => ({ ...p, id: id(p.id) })),
      };
    },
    async libraryResolution(workspaceId, executor, agentId, signal) {
      const { entry, source, value } = route(workspaceId);
      if (!entry.store.client.libraryResolution)
        throw new HostRequestError(404, "unsupported", "Library resolution unavailable");
      const result = await entry.store.client.libraryResolution(
        value,
        onSameHost(entry, executor),
        agentId && onSameHost(entry, agentId),
        signal,
      );
      return {
        ...result,
        workspaceId: scoped(source, result.workspaceId),
        executor: scoped(source, result.executor),
        entries: scopeLibraryItems(entry, result.entries),
      };
    },
    async libraryEffective(workspaceId, executor, signal) {
      const resource = resolve(workspaceId);
      if (!resource.entry.store.client.libraryEffective) {
        throw new HostRequestError(
          404,
          "library_effective_unavailable",
          "Effective library preview is unavailable on this Host",
        );
      }
      return resource.entry.store.client.libraryEffective(resource.value, executor, signal);
    },
    async libraryRevisions(entryId, signal) {
      const resource = routeMaybeScoped(entryId);
      if (!resource.entry.store.client.libraryRevisions) {
        return [];
      }
      return resource.entry.store.client.libraryRevisions(resource.value, signal);
    },
    async getPreferences(signal, options) {
      const target = options?.hostId ? findHostEntryById(options.hostId) : activePrimaryEntry();
      if (!target?.store.client.getPreferences) return null;
      return target.store.client.getPreferences(signal);
    },
    async updatePreferences(doc, signal, options) {
      const target = options?.hostId ? findHostEntryById(options.hostId) : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updatePreferences) {
        throw new HostRequestError(404, "preferences_unavailable", "Preferences sync is unavailable on this Host");
      }
      return target.store.client.updatePreferences(doc, signal);
    },
    async patchPreferences(patch, signal, options) {
      const target = options?.hostId ? findHostEntryById(options.hostId) : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (target.store.client.patchPreferences) {
        return target.store.client.patchPreferences(patch, signal);
      }
      // A conditional write may never be downgraded to an unconditional PUT.
      if (patch.baseRevision !== undefined || !target.store.client.updatePreferences) {
        throw new HostRequestError(404, "preferences_unavailable", "Preferences sync is unavailable on this Host");
      }
      const existing = target.store.getState().userPreferences;
      return target.store.client.updatePreferences(
        {
          version: 1,
          updatedAt: Math.max(patch.updatedAt, existing?.updatedAt ?? 0),
          data: { ...(existing?.data ?? {}), ...patch.data },
        },
        signal,
      );
    },
    async getPermissionSettings(signal, hostKey) {
      const target = hostKey ? entries.get(hostKey) : activePrimaryEntry();
      if (!target?.enabled || !target.store.client.getPermissionSettings) {
        throw new HostRequestError(503, "host_disconnected", "Host permission settings are unavailable");
      }
      return target.store.client.getPermissionSettings(signal);
    },
    async updatePermissionSettings(update, signal, hostKey) {
      const target = hostKey ? entries.get(hostKey) : activePrimaryEntry();
      if (!target?.enabled || !target.store.client.updatePermissionSettings) {
        throw new HostRequestError(503, "host_disconnected", "Host permission settings are unavailable");
      }
      return target.store.client.updatePermissionSettings(update, signal);
    },
    async getAutoResumeSettings(signal, options) {
      const target = options?.hostKey
        ? (entries.get(options.hostKey) ?? null)
        : options?.hostId
          ? findHostEntryById(options.hostId)
          : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getAutoResumeSettings) {
        throw new HostRequestError(404, "auto_resume_unavailable", "Host auto-resume settings unavailable");
      }
      return target.store.client.getAutoResumeSettings(signal);
    },
    async updateAutoResumeSettings(settings, signal, options) {
      const target = options?.hostKey
        ? (entries.get(options.hostKey) ?? null)
        : options?.hostId
          ? findHostEntryById(options.hostId)
          : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateAutoResumeSettings) {
        throw new HostRequestError(404, "auto_resume_unavailable", "Host auto-resume settings unavailable");
      }
      return target.store.client.updateAutoResumeSettings(settings, signal);
    },
    async getWorktreeDiscoverySettings(signal, options): Promise<HostWorktreeDiscoverySettings> {
      const target = options?.hostKey
        ? (entries.get(options.hostKey) ?? null)
        : options?.hostId
          ? findHostEntryById(options.hostId)
          : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getWorktreeDiscoverySettings) {
        throw new HostRequestError(
          404,
          "worktree_discovery_unavailable",
          "Host worktree discovery settings unavailable",
        );
      }
      return target.store.client.getWorktreeDiscoverySettings(signal);
    },
    async updateWorktreeDiscoverySettings(
      settings: HostWorktreeDiscoverySettingsUpdate,
      signal,
      options,
    ): Promise<HostWorktreeDiscoverySettings> {
      const target = options?.hostKey
        ? (entries.get(options.hostKey) ?? null)
        : options?.hostId
          ? findHostEntryById(options.hostId)
          : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateWorktreeDiscoverySettings) {
        throw new HostRequestError(
          404,
          "worktree_discovery_unavailable",
          "Host worktree discovery settings unavailable",
        );
      }
      return target.store.client.updateWorktreeDiscoverySettings(settings, signal);
    },
    async getRemoteAccess(signal, options): Promise<RemoteAccessStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getRemoteAccess) {
        throw new HostRequestError(
          404,
          "remote_access_unavailable",
          "Remote access configuration is unavailable on this Host",
        );
      }
      return target.store.client.getRemoteAccess(signal, options);
    },
    async getCloudAccount(signal): Promise<CloudBindingStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getCloudAccount) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.getCloudAccount(signal);
    },
    async getCloudAccountProviders(signal): Promise<CloudProvidersDiscovery> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getCloudAccountProviders) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.getCloudAccountProviders(signal);
    },
    async bindCloudAccount(input: CloudBindRequest, signal): Promise<CloudBindingStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.bindCloudAccount) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.bindCloudAccount(input, signal);
    },
    async unbindCloudAccount(input?: CloudUnbindRequest, signal?: AbortSignal): Promise<CloudBindingStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.unbindCloudAccount) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.unbindCloudAccount(input, signal);
    },
    async refreshCloudAccount(signal): Promise<CloudBindingStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.refreshCloudAccount) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.refreshCloudAccount(signal);
    },
    async listCloudAccountHosts(signal): Promise<CloudHostDirectoryEntry[]> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.listCloudAccountHosts) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.listCloudAccountHosts(signal);
    },
    async startCloudDeviceAuth(signal): Promise<CloudDeviceFlowStart> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.startCloudDeviceAuth) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.startCloudDeviceAuth(signal);
    },
    async pollCloudDeviceAuth(
      deviceCode: string,
      signal?: AbortSignal,
    ): Promise<{ poll: CloudDeviceFlowPollResult; status: CloudBindingStatus }> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.pollCloudDeviceAuth) {
        throw new HostRequestError(
          404,
          "cloud_account_unavailable",
          "Ramulus Cloud Account is unavailable on this Host",
        );
      }
      return target.store.client.pollCloudDeviceAuth(deviceCode, signal);
    },
    async updateRemoteAccess(patch: RemoteAccessConfigUpdate, signal): Promise<RemoteAccessStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateRemoteAccess) {
        throw new HostRequestError(
          404,
          "remote_access_unavailable",
          "Remote access configuration is unavailable on this Host",
        );
      }
      return target.store.client.updateRemoteAccess(patch, signal);
    },
    async provisionRelay(input: RelayProvisionInput, signal): Promise<RemoteAccessStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.provisionRelay) {
        throw new HostRequestError(
          404,
          "relay_provision_unavailable",
          "Relay auto-provisioning is unavailable on this Host",
        );
      }
      return target.store.client.provisionRelay(input, signal);
    },
    async enableTailscaleServe(input?: TailscaleServeEnableInput, signal?: AbortSignal): Promise<RemoteAccessStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.enableTailscaleServe) {
        throw new HostRequestError(
          404,
          "tailscale_serve_unavailable",
          "Tailscale HTTPS Serve activation is unavailable on this Host",
        );
      }
      return target.store.client.enableTailscaleServe(input, signal);
    },
    async registerPushToken(reg: PushTokenRegistration, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.registerPushToken) {
        throw new HostRequestError(404, "push_unavailable", "Push token registration is unavailable on this Host");
      }
      return target.store.client.registerPushToken(reg, signal);
    },
    async unregisterPushToken(token: string, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.unregisterPushToken) {
        throw new HostRequestError(404, "push_unavailable", "Push token unregistration is unavailable on this Host");
      }
      return target.store.client.unregisterPushToken(token, signal);
    },
    async listNotifications(opts, signal): Promise<NotificationListResponse> {
      const liveEntries = [...entries.values()].filter((e) => e.enabled && e.store.getState().connection === "live");
      if (liveEntries.length === 0) {
        return { notifications: [], unreadCount: 0, urgentUnreadCount: 0 };
      }
      const results = await Promise.all(
        liveEntries.map(async (entry) => {
          const fn = entry.store.client.listNotifications;
          if (!fn) return null;
          const source = sourceId(entry.store.getState(), entry.binding);
          const wrap = (v: string) => (source ? scoped(source, v) : v);
          try {
            const res = await fn(opts, signal);
            return {
              ...res,
              notifications: res.notifications.map((n) => ({
                ...n,
                id: wrap(n.id),
                workspaceId: n.workspaceId ? wrap(n.workspaceId) : null,
                agentId: n.agentId ? wrap(n.agentId) : null,
                companionId: n.companionId ? wrap(n.companionId) : null,
                scheduleId: n.scheduleId ? wrap(n.scheduleId) : null,
                runId: n.runId ? wrap(n.runId) : null,
              })),
            };
          } catch {
            return null;
          }
        }),
      );
      const merged = results
        .flatMap((r) => r?.notifications ?? [])
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
        .slice(0, opts?.limit ?? 200);
      let unreadCount = 0;
      let urgentUnreadCount = 0;
      for (const item of merged) {
        if (item.dismissedAt === null && item.readAt === null) {
          unreadCount += 1;
          if (item.priority === "urgent") urgentUnreadCount += 1;
        }
      }
      return { notifications: merged, unreadCount, urgentUnreadCount };
    },
    async markNotificationRead(notificationId: string, signal) {
      const { entry, source, value } = route(notificationId);
      if (!entry.store.client.markNotificationRead) return { ok: false, notification: null };
      const res = await entry.store.client.markNotificationRead(value, signal);
      return {
        ok: res.ok,
        notification: res.notification
          ? {
              ...res.notification,
              id: scoped(source, res.notification.id),
              workspaceId: res.notification.workspaceId ? scoped(source, res.notification.workspaceId) : null,
              agentId: res.notification.agentId ? scoped(source, res.notification.agentId) : null,
              companionId: res.notification.companionId ? scoped(source, res.notification.companionId) : null,
              scheduleId: res.notification.scheduleId ? scoped(source, res.notification.scheduleId) : null,
              runId: res.notification.runId ? scoped(source, res.notification.runId) : null,
            }
          : null,
      };
    },
    async markAllNotificationsRead(input: NotificationReadAllInput = {}, signal) {
      if (input.agentId) {
        const { entry, value } = route(input.agentId);
        if (!entry.store.client.markAllNotificationsRead) return { ok: true, updated: 0 };
        return entry.store.client.markAllNotificationsRead({ ...input, agentId: value }, signal);
      }
      if (input.companionId) {
        const { entry, value } = route(input.companionId);
        if (!entry.store.client.markAllNotificationsRead) return { ok: true, updated: 0 };
        return entry.store.client.markAllNotificationsRead({ ...input, companionId: value }, signal);
      }
      if (input.scheduleId) {
        const { entry, value } = route(input.scheduleId);
        if (!entry.store.client.markAllNotificationsRead) return { ok: true, updated: 0 };
        return entry.store.client.markAllNotificationsRead({ ...input, scheduleId: value }, signal);
      }
      const liveEntries = [...entries.values()].filter((e) => e.enabled && e.store.getState().connection === "live");
      const results = await Promise.all(
        liveEntries.map((e) =>
          e.store.client.markAllNotificationsRead
            ? e.store.client.markAllNotificationsRead(input, signal).catch(() => ({ ok: false, updated: 0 }))
            : Promise.resolve({ ok: true, updated: 0 }),
        ),
      );
      return { ok: true, updated: results.reduce((sum, r) => sum + r.updated, 0) };
    },
    async dismissNotification(notificationId: string, signal) {
      const { entry, source, value } = route(notificationId);
      if (!entry.store.client.dismissNotification) return { ok: false, notification: null };
      const res = await entry.store.client.dismissNotification(value, signal);
      return {
        ok: res.ok,
        notification: res.notification
          ? {
              ...res.notification,
              id: scoped(source, res.notification.id),
              workspaceId: res.notification.workspaceId ? scoped(source, res.notification.workspaceId) : null,
              agentId: res.notification.agentId ? scoped(source, res.notification.agentId) : null,
              companionId: res.notification.companionId ? scoped(source, res.notification.companionId) : null,
              scheduleId: res.notification.scheduleId ? scoped(source, res.notification.scheduleId) : null,
              runId: res.notification.runId ? scoped(source, res.notification.runId) : null,
            }
          : null,
      };
    },
    async clearNotifications(input: NotificationClearInput = {}, signal) {
      const liveEntries = [...entries.values()].filter((e) => e.enabled && e.store.getState().connection === "live");
      const results = await Promise.all(
        liveEntries.map(async (e) => {
          if (!e.store.client.clearNotifications) return { ok: true, cleared: 0, ids: [] as string[] };
          const source = sourceId(e.store.getState(), e.binding);
          const wrap = (v: string) => (source ? scoped(source, v) : v);
          try {
            const r = await e.store.client.clearNotifications(input, signal);
            return { ok: r.ok, cleared: r.cleared, ids: r.ids.map((i) => wrap(i)) };
          } catch {
            return { ok: false, cleared: 0, ids: [] as string[] };
          }
        }),
      );
      return {
        ok: true,
        cleared: results.reduce((sum, r) => sum + r.cleared, 0),
        ids: results.flatMap((r) => r.ids),
      };
    },
    async getReadAnchor(agentId: string, signal): Promise<ReadAnchor | null> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.getReadAnchor) return null;
      const anchor = await entry.store.client.getReadAnchor(value, signal);
      return anchor ? { ...anchor, agentId: scoped(source, anchor.agentId) } : null;
    },
    async saveReadAnchor(agentId: string, lastReadTurnId: string | null, signal): Promise<ReadAnchor> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.saveReadAnchor) {
        throw new HostRequestError(404, "continuity_unavailable", "Read-anchor sync is unavailable on this Host");
      }
      const rawTurnId =
        typeof lastReadTurnId === "string" && lastReadTurnId.includes("~")
          ? resolve(lastReadTurnId).value
          : lastReadTurnId;
      const saved = await entry.store.client.saveReadAnchor(value, rawTurnId, signal);
      return { ...saved, agentId: scoped(source, saved.agentId) };
    },
    async getRecentTabs(signal): Promise<RecentTabEntry[]> {
      const target = activePrimaryEntry();
      if (!target?.store.client.getRecentTabs) return [];
      const rows = await target.store.client.getRecentTabs(signal);
      const src = sourceId(target.store.getState(), target.binding);
      if (!src) return rows;
      return rows.map((row) => ({
        ...row,
        workspaceId: row.workspaceId ? scoped(src, row.workspaceId) : null,
      }));
    },
    async saveRecentTabs(tabs: RecentTabEntry[], signal): Promise<RecentTabEntry[]> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.saveRecentTabs) {
        throw new HostRequestError(404, "continuity_unavailable", "Recent tabs sync is unavailable on this Host");
      }
      const unscoped = tabs.map((row) => ({
        ...row,
        workspaceId:
          row.workspaceId && row.workspaceId.includes("~") ? resolve(row.workspaceId).value : row.workspaceId,
      }));
      const saved = await target.store.client.saveRecentTabs(unscoped, signal);
      const src = sourceId(target.store.getState(), target.binding);
      if (!src) return saved;
      return saved.map((row) => ({
        ...row,
        workspaceId: row.workspaceId ? scoped(src, row.workspaceId) : null,
      }));
    },
    async getStepUpStatus(signal): Promise<StepUpStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getStepUpStatus) {
        throw new HostRequestError(
          404,
          "step_up_unavailable",
          "Admin step-up verification is unavailable on this Host",
        );
      }
      return target.store.client.getStepUpStatus(signal);
    },
    async startStepUp(signal): Promise<StepUpStartResult> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.startStepUp) {
        throw new HostRequestError(
          404,
          "step_up_unavailable",
          "Admin step-up verification is unavailable on this Host",
        );
      }
      return target.store.client.startStepUp(signal);
    },
    async verifyStepUp(input: StepUpVerifyInput, signal): Promise<StepUpStatus> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.verifyStepUp) {
        throw new HostRequestError(
          404,
          "step_up_unavailable",
          "Admin step-up verification is unavailable on this Host",
        );
      }
      return target.store.client.verifyStepUp(input, signal);
    },
    async listPendingStepUpChallenges(signal): Promise<StepUpPendingChallenge[]> {
      const target = activePrimaryEntry();
      if (!target?.store.client.listPendingStepUpChallenges) return [];
      return target.store.client.listPendingStepUpChallenges(signal);
    },
    async logoutBrowser(signal): Promise<{ ok: boolean; revoked: boolean }> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.logoutBrowser) {
        throw new HostRequestError(404, "logout_unavailable", "Browser sign-out is unavailable on this Host");
      }
      return target.store.client.logoutBrowser(signal);
    },
    async listBrowserSessions(signal): Promise<BrowserSessionSummary[]> {
      const target = activePrimaryEntry();
      if (!target?.store.client.listBrowserSessions) return [];
      return target.store.client.listBrowserSessions(signal);
    },
    async revokeBrowserSession(id: string, signal): Promise<{ ok: boolean }> {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.revokeBrowserSession) {
        throw new HostRequestError(
          404,
          "sessions_unavailable",
          "Browser session management is unavailable on this Host",
        );
      }
      return target.store.client.revokeBrowserSession(id, signal);
    },
    async libraryNativeStatus(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeStatus) {
        throw new HostRequestError(404, "native_sync_unavailable", "Host native sync is unavailable on this Host");
      }
      return target.store.client.libraryNativeStatus(signal);
    },
    async libraryNativeSyncRun(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeSyncRun) {
        throw new HostRequestError(404, "native_sync_unavailable", "Host native sync is unavailable on this Host");
      }
      return target.store.client.libraryNativeSyncRun(signal);
    },
    async libraryNativeSyncResolve(problemId, action, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeSyncResolve) {
        throw new HostRequestError(404, "native_sync_unavailable", "Host native sync is unavailable on this Host");
      }
      return target.store.client.libraryNativeSyncResolve(problemId, action, signal);
    },
    async libraryNativeSyncTakeEdits(problemId, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeSyncTakeEdits) {
        throw new HostRequestError(404, "native_sync_unavailable", "Host native sync is unavailable on this Host");
      }
      return target.store.client.libraryNativeSyncTakeEdits(problemId, signal);
    },
    async libraryNativeSyncRestore(backupId, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeSyncRestore) {
        throw new HostRequestError(404, "native_sync_unavailable", "Host native sync is unavailable on this Host");
      }
      return target.store.client.libraryNativeSyncRestore(backupId, signal);
    },
    async libraryNativeInventory(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeInventory) {
        throw new HostRequestError(
          404,
          "native_inventory_unavailable",
          "Host native inventory scan is unavailable on this Host",
        );
      }
      return target.store.client.libraryNativeInventory(signal);
    },
    async libraryNativeImport(executor, kind, name, signal, options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeImport) {
        throw new HostRequestError(
          404,
          "native_inventory_unavailable",
          "Host native inventory import is unavailable on this Host",
        );
      }
      return target.store.client.libraryNativeImport(executor, kind, name, signal, options);
    },
    async libraryNativeImportBatch(items, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeImportBatch) {
        throw new HostRequestError(
          404,
          "native_inventory_unavailable",
          "Host native batch import is unavailable on this Host",
        );
      }
      return target.store.client.libraryNativeImportBatch(items, signal);
    },
    async libraryNativeHandOver(items, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeHandOver) {
        throw new HostRequestError(404, "native_sync_unavailable", "Hand-over is unavailable on this Host");
      }
      return target.store.client.libraryNativeHandOver(items, signal);
    },
    async libraryNativeRemoveFound(items, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryNativeRemoveFound) {
        throw new HostRequestError(404, "native_sync_unavailable", "Native item removal is unavailable on this Host");
      }
      return target.store.client.libraryNativeRemoveFound(items, signal);
    },
    async libraryGlobalFiles(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryGlobalFiles) {
        throw new HostRequestError(
          404,
          "global_files_unavailable",
          "Global native Agent files are unavailable on this Host",
        );
      }
      return target.store.client.libraryGlobalFiles(signal);
    },
    async libraryGlobalFileChange(executor, change, signal) {
      const target = executor.includes("~") ? route(executor).entry : libraryOwner([]);
      if (!target.store.client.libraryGlobalFileChange)
        throw new HostRequestError(
          404,
          "global_files_unavailable",
          "Global native Agent files are unavailable on this Host",
        );
      const result = await target.store.client.libraryGlobalFileChange(onSameHost(target, executor), change, signal);
      return { ...result, before: { ...result.before, executor }, after: { ...result.after, executor } };
    },
    async libraryGlobalFileRead(executor, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryGlobalFileRead) {
        throw new HostRequestError(
          404,
          "global_files_unavailable",
          "Global native Agent files are unavailable on this Host",
        );
      }
      return target.store.client.libraryGlobalFileRead(executor, signal);
    },
    async libraryGlobalFileWrite(executor, text, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryGlobalFileWrite) {
        throw new HostRequestError(
          404,
          "global_files_unavailable",
          "Global native Agent files are unavailable on this Host",
        );
      }
      return target.store.client.libraryGlobalFileWrite(executor, text, signal);
    },
    async libraryGlobalFileWriteBlock(executor, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryGlobalFileWriteBlock) {
        throw new HostRequestError(
          404,
          "global_files_unavailable",
          "Global native Agent files are unavailable on this Host",
        );
      }
      return target.store.client.libraryGlobalFileWriteBlock(executor, signal);
    },
    async libraryMcpHealth(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryMcpHealth) return [];
      return scopeLibraryItems(target, await target.store.client.libraryMcpHealth(signal));
    },
    async libraryProjectMcpPreview(input, signal) {
      const target = libraryOwner(input.entries.map((e) => e.entryId));
      if (!target?.store.client.libraryProjectMcpPreview)
        throw new HostRequestError(404, "unsupported", "MCP project preview unavailable");
      assertConnected(target);
      return target.store.client.libraryProjectMcpPreview(
        {
          ...input,
          entries: input.entries.map((e) => ({
            ...e,
            entryId: e.entryId.includes("~") ? resolve(e.entryId).value : e.entryId,
          })),
        },
        signal,
      );
    },
    async libraryInstructionSetPreview(setId, signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryInstructionSetPreview)
        throw new HostRequestError(404, "unsupported", "Instruction set preview unavailable");
      assertConnected(target);
      return target.store.client.libraryInstructionSetPreview(setId, signal);
    },
    async libraryMcpCheck(entryIds, signal) {
      const target = entryIds?.length ? libraryOwner(entryIds) : activePrimaryEntry();
      if (!target?.store.client.libraryMcpCheck) return [];
      assertConnected(target);
      const ids = entryIds?.map((id) => (id.includes("~") ? resolve(id).value : id));
      return scopeLibraryItems(target, await target.store.client.libraryMcpCheck(ids, signal));
    },
    async libraryMcpMarket(query, signal, options) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryMcpMarket) return [];
      return target.store.client.libraryMcpMarket(query, signal, options);
    },
    async libraryMcpMarketPage(query, signal, options) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryMcpMarketPage) {
        const items = target?.store.client.libraryMcpMarket
          ? await target.store.client.libraryMcpMarket(query, signal, options)
          : [];
        return { items, nextCursor: null };
      }
      return target.store.client.libraryMcpMarketPage(query, signal, options);
    },
    async libraryComposioStatus(options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioStatus) {
        throw new HostRequestError(404, "composio_unavailable", "Composio connectors are unavailable on this Host");
      }
      return target.store.client.libraryComposioStatus(options);
    },
    async libraryComposioConnectOAuth(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioConnectOAuth) {
        throw new HostRequestError(404, "composio_unavailable", "Composio OAuth is unavailable on this Host");
      }
      return target.store.client.libraryComposioConnectOAuth(
        input?.targets?.length ? { ...input, targets: localTargets(target, input.targets) } : input,
        signal,
      );
    },
    async libraryComposioConnectApiKey(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioConnectApiKey) {
        throw new HostRequestError(404, "composio_unavailable", "Composio API key setup is unavailable on this Host");
      }
      return target.store.client.libraryComposioConnectApiKey(
        input?.targets?.length ? { ...input, targets: localTargets(target, input.targets) } : input,
        signal,
      );
    },
    async libraryComposioDisconnect(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioDisconnect) {
        throw new HostRequestError(404, "composio_unavailable", "Composio disconnect is unavailable on this Host");
      }
      return target.store.client.libraryComposioDisconnect(input, signal);
    },
    async libraryComposioAppConnect(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioAppConnect) {
        throw new HostRequestError(404, "composio_unavailable", "Composio app connect is unavailable on this Host");
      }
      return target.store.client.libraryComposioAppConnect(input, signal);
    },
    async libraryComposioAppRefresh(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryComposioAppRefresh) {
        throw new HostRequestError(404, "composio_unavailable", "Composio refresh is unavailable on this Host");
      }
      return target.store.client.libraryComposioAppRefresh(input, signal);
    },
    async libraryMcpRouterStatus(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryMcpRouterStatus) {
        throw new HostRequestError(404, "mcp_router_unavailable", "MCP Router is unavailable on this Host");
      }
      return target.store.client.libraryMcpRouterStatus(signal);
    },
    async libraryMcpRouterConnect(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryMcpRouterConnect) {
        throw new HostRequestError(404, "mcp_router_unavailable", "MCP Router connect info is unavailable");
      }
      return target.store.client.libraryMcpRouterConnect(signal);
    },
    async libraryMcpPreinstall(entryId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpPreinstall) {
        throw new HostRequestError(404, "mcp_preinstall_unavailable", "MCP preinstall is unavailable");
      }
      return target.store.client.libraryMcpPreinstall(value, signal);
    },
    async libraryMcpOAuthStatus(entryId, flowId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthStatus)
        throw new HostRequestError(404, "mcp_oauth_unavailable", "MCP OAuth is unavailable on this Host");
      return target.store.client.libraryMcpOAuthStatus(value, flowId, signal);
    },
    async libraryMcpOAuthCancel(entryId, flowId) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthCancel)
        throw new HostRequestError(404, "mcp_oauth_unavailable", "MCP OAuth is unavailable on this Host");
      return target.store.client.libraryMcpOAuthCancel(value, flowId);
    },
    async libraryMcpOAuthStart(entryId, label, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthStart) {
        throw new HostRequestError(404, "mcp_oauth_unavailable", "MCP OAuth is unavailable on this Host");
      }
      return target.store.client.libraryMcpOAuthStart(value, label, signal);
    },
    async libraryMcpOAuthAccounts(entryId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthAccounts) return [];
      return target.store.client.libraryMcpOAuthAccounts(value, signal);
    },
    async libraryMcpOAuthUseAccount(entryId, accountId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthUseAccount) return [];
      return target.store.client.libraryMcpOAuthUseAccount(value, accountId, signal);
    },
    async libraryMcpOAuthRemoveAccount(entryId, accountId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryMcpOAuthRemoveAccount) return [];
      return target.store.client.libraryMcpOAuthRemoveAccount(value, accountId, signal);
    },
    async librarySkillsMarket(query, signal, options) {
      const target = activePrimaryEntry();
      if (!target?.store.client.librarySkillsMarket) return [];
      return target.store.client.librarySkillsMarket(query, signal, options);
    },
    async librarySkillsMarketPreview(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.librarySkillsMarketPreview) {
        throw new HostRequestError(404, "skills_preview_unavailable", "Skill preview is unavailable on this Host");
      }
      return target.store.client.librarySkillsMarketPreview(input, signal);
    },
    async librarySkillsProbe(source, options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.librarySkillsProbe) {
        throw new HostRequestError(404, "skills_probe_unavailable", "Skill source probing is unavailable on this Host");
      }
      return target.store.client.librarySkillsProbe(source, options);
    },
    async librarySkillsInstall(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.librarySkillsInstall) {
        throw new HostRequestError(404, "skills_install_unavailable", "Skill installation is unavailable on this Host");
      }

      if (!input.targets?.length) return target.store.client.librarySkillsInstall(input, signal);
      const targets = localTargets(target, input.targets);
      return target.store.client.librarySkillsInstall({ ...input, targets }, signal);
    },
    async librarySkillsUpdates(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.librarySkillsUpdates) {
        return { checkedAt: Date.now(), items: [], discoveredNew: [] };
      }
      const report = await target.store.client.librarySkillsUpdates(signal);
      return { ...report, items: scopeLibraryItems(target, report.items) };
    },
    async librarySkillsUpdate(entryId, opts) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillsUpdate) {
        throw new HostRequestError(404, "skills_update_unavailable", "Skill updates are unavailable on this Host");
      }
      return target.store.client.librarySkillsUpdate(value, opts);
    },
    async librarySkillsRemoveGone(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.librarySkillsRemoveGone) return { removed: [] };
      const result = await target.store.client.librarySkillsRemoveGone(signal);
      return { ...result, removed: scopeLibraryItems(target, result.removed) };
    },
    async librarySkillFiles(entryId, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillFiles) {
        throw new HostRequestError(404, "skill_files_unavailable", "Skill file store is unavailable on this Host");
      }
      return { ...(await target.store.client.librarySkillFiles(value, signal)), entryId };
    },
    async librarySkillFileRead(entryId, path, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillFileRead) {
        throw new HostRequestError(404, "skill_files_unavailable", "Skill file store is unavailable on this Host");
      }
      return { ...(await target.store.client.librarySkillFileRead(value, path, signal)), entryId };
    },
    async librarySkillFileChange(entryId, change, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillFileChange) {
        throw new HostRequestError(404, "skill_files_unavailable", "Reviewed Skill edits are unavailable on this Host");
      }
      return { ...(await target.store.client.librarySkillFileChange(value, change, signal)), entryId };
    },
    async librarySkillFileWrite(entryId, input, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillFileWrite) {
        throw new HostRequestError(404, "skill_files_unavailable", "Skill file store is unavailable on this Host");
      }
      return { ...(await target.store.client.librarySkillFileWrite(value, input, signal)), entryId };
    },
    async librarySkillFileDelete(entryId, path, signal) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.librarySkillFileDelete) {
        throw new HostRequestError(404, "skill_files_unavailable", "Skill file store is unavailable on this Host");
      }
      return target.store.client.librarySkillFileDelete(value, path, signal);
    },
    async libraryProjects(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryProjects) return [];
      return target.store.client.libraryProjects(signal);
    },
    async libraryProjectSync(workspaceId, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryProjectSync) {
        throw new HostRequestError(404, "project_sync_unavailable", "Project native sync is unavailable on this Host");
      }
      return target.store.client.libraryProjectSync(workspaceId, signal);
    },
    async libraryProjectExport(workspaceId, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryProjectExport) {
        throw new HostRequestError(404, "project_sync_unavailable", "Project export is unavailable on this Host");
      }
      return target.store.client.libraryProjectExport(workspaceId, signal);
    },
    async libraryProjectApply(workspaceId, bundle, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryProjectApply) {
        throw new HostRequestError(404, "project_sync_unavailable", "Project apply is unavailable on this Host");
      }
      return target.store.client.libraryProjectApply(workspaceId, bundle, signal);
    },
    async libraryProjectImportOwn(workspaceId, input, signal) {
      if (workspaceId.includes("~")) {
        const resource = resolve(workspaceId);
        if (!resource.entry.store.client.libraryProjectImportOwn) {
          throw new HostRequestError(
            404,
            "project_sync_unavailable",
            "Project native asset import is unavailable on this Host",
          );
        }
        return resource.entry.store.client.libraryProjectImportOwn(resource.value, input, signal);
      }
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryProjectImportOwn) {
        throw new HostRequestError(
          404,
          "project_sync_unavailable",
          "Project native asset import is unavailable on this Host",
        );
      }
      return target.store.client.libraryProjectImportOwn(workspaceId, input, signal);
    },
    async libraryPluginChange(change, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginChange)
        throw new HostRequestError(404, "plugins_unavailable", "Reviewed plugin changes are unavailable on this Host");
      const source = sourceId(target.store.getState(), target.binding);
      const result = await target.store.client.libraryPluginChange(change, signal);
      if (!source) return result;
      return {
        ...result,
        changes: result.changes.map((c) => ({
          ...c,
          id: c.id && scoped(source, c.id),
          targets: c.targets.map((t) => ({ ...t, workspaceId: t.workspaceId && scoped(source, t.workspaceId) })),
        })),
      };
    },
    async libraryPlugins(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryPlugins) return [];
      return target.store.client.libraryPlugins(signal);
    },
    async libraryPluginsMarket(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.libraryPluginsMarket) return [];
      return target.store.client.libraryPluginsMarket(signal);
    },
    async libraryPluginsProbe(source, options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginsProbe) {
        throw new HostRequestError(404, "plugins_unavailable", "Plugin bundles are unavailable on this Host");
      }
      return target.store.client.libraryPluginsProbe(source, options);
    },
    async libraryPluginsInstall(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginsInstall) {
        throw new HostRequestError(404, "plugins_unavailable", "Plugin bundles are unavailable on this Host");
      }
      return target.store.client.libraryPluginsInstall(input, signal);
    },
    async libraryPluginUpdate(name, options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginUpdate) {
        throw new HostRequestError(404, "plugins_unavailable", "Plugin bundles are unavailable on this Host");
      }
      return target.store.client.libraryPluginUpdate(name, options);
    },
    async libraryPluginToggle(name, disabled, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginToggle) {
        throw new HostRequestError(404, "plugins_unavailable", "Plugin bundles are unavailable on this Host");
      }
      return target.store.client.libraryPluginToggle(name, disabled, signal);
    },
    async libraryPluginRemove(name, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPluginRemove) {
        throw new HostRequestError(404, "plugins_unavailable", "Plugin bundles are unavailable on this Host");
      }
      return target.store.client.libraryPluginRemove(name, signal);
    },
    async libraryPackageExport(entryId, outDir, options) {
      const { entry: target, value } = routeLibraryEntry(entryId);
      if (!target.store.client.libraryPackageExport) {
        throw new HostRequestError(404, "pkg_export_unavailable", "Package export is unavailable on this Host");
      }
      return target.store.client.libraryPackageExport(value, outDir, options);
    },
    async libraryPackageExportCatalog(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPackageExportCatalog) {
        throw new HostRequestError(404, "pkg_export_unavailable", "Catalog package export is unavailable on this Host");
      }
      return target.store.client.libraryPackageExportCatalog(input, signal);
    },
    async libraryPackageImport(dirPath, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPackageImport) {
        throw new HostRequestError(404, "pkg_import_unavailable", "Package import is unavailable on this Host");
      }
      return target.store.client.libraryPackageImport(dirPath, signal);
    },
    async libraryPackagesProbe(source, options) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPackagesProbe) {
        throw new HostRequestError(404, "pkg_probe_unavailable", "Package source probing is unavailable on this Host");
      }
      return target.store.client.libraryPackagesProbe(source, options);
    },
    async libraryPackagesInstall(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.libraryPackagesInstall) {
        throw new HostRequestError(
          404,
          "pkg_install_unavailable",
          "Package source installation is unavailable on this Host",
        );
      }
      if (!input.initialTargets?.length) return target.store.client.libraryPackagesInstall(input, signal);
      const initialTargets = input.initialTargets.map((group) => ({
        ...group,
        targets: group.targets.map((assignment) => {
          if (assignment.workspaceId === null) return assignment;
          const workspace = route(assignment.workspaceId);
          if (workspace.entry !== target) {
            throw new HostRequestError(400, "host_mismatch", "Package and workspace must share the same Host");
          }
          return { ...assignment, workspaceId: workspace.value };
        }),
      }));
      return target.store.client.libraryPackagesInstall({ ...input, initialTargets }, signal);
    },
    async libraryHookTest(entryId, workspaceId, signal) {
      const target = libraryOwner([entryId, workspaceId]);
      assertConnected(target);
      if (!target.store.client.libraryHookTest) {
        throw new HostRequestError(404, "hook_test_unavailable", "Hook dry-run testing is unavailable on this Host");
      }
      const ws = workspaceId?.includes("~") ? resolve(workspaceId).value : workspaceId;
      return target.store.client.libraryHookTest(entryId.includes("~") ? resolve(entryId).value : entryId, ws, signal);
    },
    async libraryAgentFilesPreviewBlock(workspaceId, input, signal) {
      const resource = resolve(workspaceId);
      if (!resource.entry.store.client.libraryAgentFilesPreviewBlock)
        throw new HostRequestError(
          404,
          "agent_files_preview_unavailable",
          "Previewing workspace instruction blocks is unavailable on this Host",
        );
      return resource.entry.store.client.libraryAgentFilesPreviewBlock(resource.value, input, signal);
    },
    async libraryAgentFilesWriteBlock(workspaceId, input, signal) {
      const resource = resolve(workspaceId);
      if (!resource.entry.store.client.libraryAgentFilesWriteBlock) {
        throw new HostRequestError(
          404,
          "agent_files_write_unavailable",
          "Writing workspace instruction blocks is unavailable on this Host",
        );
      }
      return resource.entry.store.client.libraryAgentFilesWriteBlock(resource.value, input, signal);
    },
    async listHostExtensions(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.listHostExtensions) return [];
      return target.store.client.listHostExtensions(signal);
    },
    async getReceipt(commandId, signal) {
      const target = activePrimaryEntry();
      if (!target) return null;
      const receipt = await target.store.client.getReceipt?.(commandId, signal);
      if (!receipt) return null;
      return scopeReceipt(receipt, sourceId(target.store.getState(), target.binding));
    },
    async listDirectories(path, opts) {
      const requestedHostKey = (opts as { hostKey?: string } | undefined)?.hostKey;
      const target = requestedHostKey ? entries.get(requestedHostKey) : activePrimaryEntry();
      if (!target) {
        throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      }
      if (!target.store.client.listDirectories) {
        throw new HostRequestError(
          404,
          "host_dirs_unavailable",
          "Remote directory browsing is unavailable on this Host",
        );
      }
      return target.store.client.listDirectories(path, opts);
    },
    async fsScan(path, opts) {
      const target = opts?.hostKey ? entries.get(opts.hostKey) : activePrimaryEntry();
      if (!target) {
        throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      }
      if (!target.store.client.fsScan) {
        throw new HostRequestError(404, "host_fs_scan_unavailable", "Root folder scanning is unavailable on this Host");
      }
      const res = await target.store.client.fsScan(path, opts);
      const source = sourceId(target.store.getState(), target.binding);
      return {
        ...res,
        entries: res.entries.map((e) => ({
          ...e,
          registeredWorkspaceId: e.registeredWorkspaceId
            ? source
              ? scoped(source, e.registeredWorkspaceId)
              : e.registeredWorkspaceId
            : null,
          registeredProjectId: e.registeredProjectId
            ? source
              ? scoped(source, e.registeredProjectId)
              : e.registeredProjectId
            : null,
        })),
      };
    },
    async githubRepos(opts) {
      const target = opts?.hostKey ? entries.get(opts.hostKey) : activePrimaryEntry();
      if (!target) {
        throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      }
      if (!target.store.client.githubRepos) {
        return { available: false, reason: "unsupported", repos: [] };
      }
      return target.store.client.githubRepos(opts);
    },
    async gitCloneStatus(signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.gitCloneStatus) return { operations: [] };
      return target.store.client.gitCloneStatus(signal);
    },
    async cancelGitClone(input, signal) {
      const target = input.hostKey ? entries.get(input.hostKey) : activePrimaryEntry();
      if (!target?.store.client.cancelGitClone) return { cancelled: false };
      return target.store.client.cancelGitClone(input, signal);
    },
    async workspaceLocate(path, options) {
      const signal = options instanceof AbortSignal ? options : options?.signal;
      const wsId = options instanceof AbortSignal ? undefined : options?.workspaceId;
      const target = wsId ? route(wsId).entry : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.workspaceLocate) {
        throw new HostRequestError(404, "workspace_locate_unavailable", "Workspace lookup is unavailable on this Host");
      }
      const located = await target.store.client.workspaceLocate(path, signal);
      const src = sourceId(target.store.getState(), target.binding);
      if (!src) return located;
      return {
        ...located,
        matchedWorkspace: located.matchedWorkspace
          ? {
              ...located.matchedWorkspace,
              id: scoped(src, located.matchedWorkspace.id),
              projectId: scoped(src, located.matchedWorkspace.projectId),
            }
          : null,
        ...(located.unregisteredWorktree !== undefined
          ? {
              unregisteredWorktree: located.unregisteredWorktree
                ? {
                    ...located.unregisteredWorktree,
                    projectId: scoped(src, located.unregisteredWorktree.projectId),
                    primaryWorkspaceId: scoped(src, located.unregisteredWorktree.primaryWorkspaceId),
                  }
                : null,
            }
          : {}),
        siblingWorktrees: located.siblingWorktrees.map((w) => ({
          ...w,
          workspaceId: w.workspaceId ? scoped(src, w.workspaceId) : null,
        })),
      };
    },
    async workspaceTree(id, signal) {
      const { entry, value } = route(id);
      if (!entry.store.client.workspaceTree) {
        throw new HostRequestError(
          404,
          "workspace_tree_unavailable",
          "Workspace file tree index is unavailable on this Host",
        );
      }
      return entry.store.client.workspaceTree(value, signal);
    },
    async workspaceWorktrees(id, signal): Promise<WorktreeEntry[]> {
      const { entry, source, value } = route(id);
      if (!entry.store.client.workspaceWorktrees) {
        throw new HostRequestError(404, "worktrees_unavailable", "Worktree listing is unavailable on this Host");
      }
      const list = await entry.store.client.workspaceWorktrees(value, signal);
      return list.map((wt) => ({
        ...wt,
        workspaceId: wt.workspaceId ? scoped(source, wt.workspaceId) : null,
        projectId: wt.projectId ? scoped(source, wt.projectId) : null,
        originWorkspaceId: wt.originWorkspaceId ? scoped(source, wt.originWorkspaceId) : null,
        ...(wt.createdByAgentId !== undefined
          ? { createdByAgentId: wt.createdByAgentId ? scoped(source, wt.createdByAgentId) : null }
          : {}),
        ...(wt.linkedAgentId !== undefined
          ? { linkedAgentId: wt.linkedAgentId ? scoped(source, wt.linkedAgentId) : null }
          : {}),
        activeAgents: wt.activeAgents.map((a) => ({ ...a, id: scoped(source, a.id) })),
      }));
    },
    async worktreeDiscovery(opts): Promise<WorktreeDiscoverySnapshot> {
      const scopeProjectDiscovery = (
        source: string | null,
        item: ProjectWorktreeDiscovery,
      ): ProjectWorktreeDiscovery => {
        if (!source) return item;
        return {
          ...item,
          projectId: scoped(source, item.projectId),
          candidates: item.candidates.map((c) => ({ ...c, sourceWorkspaceId: scoped(source, c.sourceWorkspaceId) })),
          ignored: item.ignored.map((i) => ({ ...i, sourceWorkspaceId: scoped(source, i.sourceWorkspaceId) })),
        };
      };
      if (opts?.projectId) {
        const { entry, source, value } = route(opts.projectId);
        if (!entry.store.client.worktreeDiscovery) {
          throw new HostRequestError(
            404,
            "worktree_discovery_unavailable",
            "Worktree auto-discovery is unavailable on this Host",
          );
        }
        const snap = await entry.store.client.worktreeDiscovery({
          projectId: value,
          ...(opts.refresh ? { refresh: true } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        return {
          ...snap,
          projects: snap.projects.map((p) => scopeProjectDiscovery(source, p)),
        };
      }
      if (opts?.hostKey) {
        const target = entries.get(opts.hostKey);
        if (!target || !target.enabled || !target.store.client.worktreeDiscovery) {
          return {
            settings: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
            projects: [],
            scannedAt: Date.now(),
            scanDurationMs: 0,
          };
        }
        const src = sourceId(target.store.getState(), target.binding);
        const snap = await target.store.client.worktreeDiscovery({
          ...(opts.refresh ? { refresh: true } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        return {
          ...snap,
          projects: snap.projects.map((p) => scopeProjectDiscovery(src, p)),
        };
      }
      const liveEntries = [...entries.values()].filter(
        (e) => e.enabled && e.store.getState().connection === "live" && Boolean(e.store.client.worktreeDiscovery),
      );
      if (liveEntries.length === 0) {
        return {
          settings: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
          projects: [],
          scannedAt: Date.now(),
          scanDurationMs: 0,
        };
      }
      const settled = await Promise.allSettled(
        liveEntries.map(async (entry) => {
          const discoverFn = entry.store.client.worktreeDiscovery;
          if (!discoverFn) return null;
          const src = sourceId(entry.store.getState(), entry.binding);
          const snap = await discoverFn({
            ...(opts?.refresh ? { refresh: true } : {}),
            ...(opts?.signal ? { signal: opts.signal } : {}),
          });
          return {
            entry,
            snap: {
              ...snap,
              projects: snap.projects.map((p) => scopeProjectDiscovery(src, p)),
            },
          };
        }),
      );
      const mergedProjects: ProjectWorktreeDiscovery[] = [];
      let settings = DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS;
      let scannedAt = 0;
      let scanDurationMs = 0;
      const primary = activePrimaryEntry();
      for (const res of settled) {
        if (res.status !== "fulfilled" || !res.value) continue;
        if (res.value.entry === primary || mergedProjects.length === 0) {
          settings = res.value.snap.settings;
        }
        mergedProjects.push(...res.value.snap.projects);
        scannedAt = Math.max(scannedAt, res.value.snap.scannedAt);
        scanDurationMs = Math.max(scanDurationMs, res.value.snap.scanDurationMs);
      }
      return {
        settings,
        projects: mergedProjects,
        scannedAt: scannedAt || Date.now(),
        scanDurationMs,
      };
    },
    async worktreeBootstrap(id, signal) {
      const { entry, value } = route(id);
      if (!entry.store.client.worktreeBootstrap) {
        throw new HostRequestError(
          404,
          "worktree_bootstrap_unavailable",
          "Worktree bootstrap inspection is unavailable on this Host",
        );
      }
      return entry.store.client.worktreeBootstrap(value, signal);
    },
    async gitBranches(id, signal) {
      const { entry, value } = route(id);
      if (!entry.store.client.gitBranches) {
        throw new HostRequestError(404, "git_branches_unavailable", "Git branch listing is unavailable on this Host");
      }
      return entry.store.client.gitBranches(value, signal);
    },
    async gitPrStatus(id, opts) {
      const { entry, value } = route(id);
      if (!entry.store.client.gitPrStatus) {
        throw new HostRequestError(404, "git_pr_status_unavailable", "Git PR status is unavailable on this Host");
      }
      return entry.store.client.gitPrStatus(value, opts);
    },
    async worktreeDiff(baseWorkspaceId, targetWorkspaceId, opts) {
      const base = route(baseWorkspaceId);
      const target = route(targetWorkspaceId);
      if (base.entry !== target.entry) {
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      }
      if (!base.entry.store.client.worktreeDiff) {
        throw new HostRequestError(
          404,
          "worktree_diff_unavailable",
          "Worktree diff comparison is unavailable on this Host",
        );
      }
      const diff = await base.entry.store.client.worktreeDiff(base.value, target.value, opts);
      return {
        ...diff,
        baseWorkspaceId: scoped(base.source, diff.baseWorkspaceId),
        targetWorkspaceId: scoped(base.source, diff.targetWorkspaceId),
      };
    },
    async worktreeCheckConflicts(sourceWorkspaceId, targetWorkspaceId, signal) {
      const src = route(sourceWorkspaceId);
      const target = route(targetWorkspaceId);
      if (src.entry !== target.entry) {
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      }
      if (!src.entry.store.client.worktreeCheckConflicts) {
        throw new HostRequestError(
          404,
          "worktree_conflicts_unavailable",
          "Worktree conflict checking is unavailable on this Host",
        );
      }
      const report = await src.entry.store.client.worktreeCheckConflicts(src.value, target.value, signal);
      return {
        ...report,
        sourceWorkspaceId: scoped(src.source, report.sourceWorkspaceId),
        targetWorkspaceId: scoped(src.source, report.targetWorkspaceId),
      };
    },
    async listAllTerminals(opts): Promise<TerminalInfo[]> {
      const liveEntries = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const lists = await Promise.all(
        liveEntries.map(async (entry) => {
          if (!entry.store.client.listAllTerminals) return [];
          try {
            const list = await entry.store.client.listAllTerminals(opts);
            const src = sourceId(entry.store.getState(), entry.binding);
            return src ? list.map((t) => scopeTerminal(t, src)) : list;
          } catch {
            return [];
          }
        }),
      );
      return lists.flat();
    },
    async listTerminals(id, signal): Promise<TerminalInfo[]> {
      const { entry, source, value } = route(id);
      if (!entry.store.client.listTerminals) return [];
      const list = await entry.store.client.listTerminals(value, signal);
      return list.map((t) => scopeTerminal(t, source));
    },
    async getTerminal(id, signal): Promise<TerminalInfo> {
      const { entry, source, value } = route(id);
      if (!entry.store.client.getTerminal) {
        throw new HostRequestError(404, "terminal_unavailable", "Terminal API unavailable on this Host");
      }
      const term = await entry.store.client.getTerminal(value, signal);
      return scopeTerminal(term, source);
    },
    async renameTerminal(id, patch, signal): Promise<TerminalInfo> {
      const { entry, source, value } = route(id);
      if (!entry.store.client.renameTerminal) {
        throw new HostRequestError(404, "terminal_unavailable", "Terminal rename unavailable on this Host");
      }
      const term = await entry.store.client.renameTerminal(value, patch, signal);
      return scopeTerminal(term, source);
    },
    async restartTerminal(id, opts, signal): Promise<TerminalInfo> {
      const { entry, source, value } = route(id);
      if (!entry.store.client.restartTerminal) {
        throw new HostRequestError(404, "terminal_unavailable", "Terminal restart unavailable on this Host");
      }
      const term = await entry.store.client.restartTerminal(value, opts, signal);
      return scopeTerminal(term, source);
    },
    async signalTerminal(id, signalName, signal): Promise<void> {
      const { entry, value } = route(id);
      if (!entry.store.client.signalTerminal) return;
      await entry.store.client.signalTerminal(value, signalName, signal);
    },
    async discoverDevServers(id, signal) {
      const { entry, value } = route(id);
      if (!entry.store.client.discoverDevServers) return [];
      return entry.store.client.discoverDevServers(value, signal);
    },
    async terminalBuffer(terminalId, opts) {
      const { entry, source, value } = route(terminalId);
      if (!entry.store.client.terminalBuffer) {
        throw new HostRequestError(
          404,
          "terminal_buffer_unavailable",
          "Terminal buffer reads are unavailable on this Host",
        );
      }
      const buf = await entry.store.client.terminalBuffer(value, opts);
      return {
        ...buf,
        info: {
          ...buf.info,
          id: scoped(source, buf.info.id),
          workspaceId: scoped(source, buf.info.workspaceId),
        },
      };
    },
    async agentContext(agentId, signal): Promise<AgentContextView> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.agentContext) {
        throw new HostRequestError(
          404,
          "agent_context_unavailable",
          "Agent context reads are unavailable on this Host",
        );
      }
      const ctx = await entry.store.client.agentContext(value, signal);
      return {
        ...ctx,
        projectId: scoped(source, ctx.projectId),
        workspaceId: scoped(source, ctx.workspaceId),
        agentId: scoped(source, ctx.agentId),
        executor: scoped(source, ctx.executor),
        assignment: ctx.assignment ? scopeAssignment(ctx.assignment, source) : null,
        latestReport: ctx.latestReport ? scopeReport(ctx.latestReport, source) : null,
      };
    },
    async agentContextDetail(agentId, signal): Promise<AgentContextDetail> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.agentContextDetail) {
        throw new HostRequestError(
          404,
          "agent_context_detail_unavailable",
          "Detailed Agent context reads are unavailable on this Host",
        );
      }
      const detail = await entry.store.client.agentContextDetail(value, signal);
      return {
        ...detail,
        base: {
          ...detail.base,
          projectId: scoped(source, detail.base.projectId),
          workspaceId: scoped(source, detail.base.workspaceId),
          agentId: scoped(source, detail.base.agentId),
          executor: scoped(source, detail.base.executor),
          assignment: detail.base.assignment ? scopeAssignment(detail.base.assignment, source) : null,
          latestReport: detail.base.latestReport ? scopeReport(detail.base.latestReport, source) : null,
        },
        carriedEvents: detail.carriedEvents.map((ev) => ({
          ...ev,
          ...(ev.sourceAgentId ? { sourceAgentId: scoped(source, ev.sourceAgentId) } : {}),
        })),
      };
    },
    async readAgentContextBundle(agentId, opts): Promise<CarriedContextBundle> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.readAgentContextBundle) {
        throw new HostRequestError(
          404,
          "context_bundle_unavailable",
          "Context bundle reads are unavailable on this Host",
        );
      }
      let rawUpToTurnId = opts?.upToTurnId;
      if (typeof rawUpToTurnId === "string" && rawUpToTurnId.includes("~")) {
        const turnRes = resolve(rawUpToTurnId);
        if (turnRes.entry !== entry) {
          throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
        }
        rawUpToTurnId = turnRes.value;
      }
      let rawTargetExecutor = opts?.targetExecutor;
      if (typeof rawTargetExecutor === "string" && rawTargetExecutor.includes("~")) {
        rawTargetExecutor = resolve(rawTargetExecutor).value;
      }
      const nextOpts: ContextBundleQueryOptions = {};
      if (rawUpToTurnId !== undefined) nextOpts.upToTurnId = rawUpToTurnId;
      if (opts?.preset !== undefined) nextOpts.preset = opts.preset;
      if (rawTargetExecutor !== undefined) nextOpts.targetExecutor = rawTargetExecutor;
      if (opts?.targetModel !== undefined) nextOpts.targetModel = opts.targetModel;
      if (opts?.signal !== undefined) nextOpts.signal = opts.signal;
      const bundle = await entry.store.client.readAgentContextBundle(value, nextOpts);
      return scopeCarriedContextBundle(bundle, source);
    },
    async graphTree(opts) {
      const target = routeMaybeScoped(opts?.root);
      if (!target.entry.store.client.graphTree) {
        throw new HostRequestError(404, "graph_unavailable", "Orchestration graph is unavailable on this Host");
      }
      const tree = await target.entry.store.client.graphTree({
        ...opts,
        ...(opts?.root ? { root: target.value } : {}),
      });
      return target.source ? scopeGraphTree(tree, target.source) : tree;
    },
    async graphDag(coordinationId, signal): Promise<GraphDag> {
      const target = routeMaybeScoped(coordinationId);
      if (!target.entry.store.client.graphDag) {
        throw new HostRequestError(404, "graph_unavailable", "Orchestration graph is unavailable on this Host");
      }
      const dag = await target.entry.store.client.graphDag(target.value, signal);
      const src = target.source;
      if (!src) return dag;
      return {
        ...dag,
        coordinationId: scoped(src, dag.coordinationId),
        nodes: dag.nodes.map((n) => scopeGraphNode(n, src)),
        edges: dag.edges.map((e) => ({ ...e, from: scoped(src, e.from), to: scoped(src, e.to) })),
        criticalPathIds: dag.criticalPathIds.map((x) => scoped(src, x)),
        blockingNodeIds: dag.blockingNodeIds.map((x) => scoped(src, x)),
      };
    },
    async graphLineage(agentId, signal): Promise<GraphLineage> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.graphLineage) {
        throw new HostRequestError(404, "graph_unavailable", "Orchestration graph is unavailable on this Host");
      }
      const lineage = await entry.store.client.graphLineage(value, signal);
      return {
        ...lineage,
        self: scopeGraphNode(lineage.self, source),
        coordinationId: lineage.coordinationId && scoped(source, lineage.coordinationId),
        ancestors: lineage.ancestors.map((n) => scopeGraphNode(n, source)),
        siblings: lineage.siblings.map((n) => scopeGraphNode(n, source)),
        descendants: lineage.descendants.map((n) => scopeGraphNode(n, source)),
        assignment: lineage.assignment ? scopeAssignment(lineage.assignment, source) : null,
        openQuestions: lineage.openQuestions.map((q) => scopeCrossQuestion(q, source)),
      };
    },
    async graphImpact(targetKind, targetId, signal): Promise<GraphImpact> {
      const { entry, source, value } = route(targetId);
      if (!entry.store.client.graphImpact) {
        throw new HostRequestError(404, "graph_unavailable", "Impact analysis is unavailable on this Host");
      }
      const impact = await entry.store.client.graphImpact(targetKind, value, signal);
      return {
        ...impact,
        targetId: scoped(source, impact.targetId),
        activeAgents: impact.activeAgents.map((n) => scopeGraphNode(n, source)),
        activeAssignments: impact.activeAssignments.map((a) => scopeAssignment(a, source)),
        waitingDownstream: impact.waitingDownstream.map((a) => scopeAssignment(a, source)),
        blockingRunIds: impact.blockingRunIds.map((r) => scoped(source, r)),
        enabledScheduleIds: impact.enabledScheduleIds.map((s) => scoped(source, s)),
      };
    },
    async listReports(opts): Promise<AgentReport[]> {
      const scopedFilter = opts?.agentId ?? opts?.assignmentId ?? opts?.coordinationId;
      if (scopedFilter?.includes("~")) {
        const primary = route(scopedFilter);
        const unscopeSame = (val: string): string => {
          if (!val.includes("~")) return val;
          const r = route(val);
          if (r.entry !== primary.entry)
            throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
          return r.value;
        };
        if (!primary.entry.store.client.listReports) return [];
        const list = await primary.entry.store.client.listReports({
          ...opts,
          ...(opts?.agentId ? { agentId: unscopeSame(opts.agentId) } : {}),
          ...(opts?.assignmentId ? { assignmentId: unscopeSame(opts.assignmentId) } : {}),
          ...(opts?.coordinationId ? { coordinationId: unscopeSame(opts.coordinationId) } : {}),
        });
        return list.map((r) => scopeReport(r, primary.source));
      }
      const targets = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const results = await Promise.all(
        targets.map(async (entry) => {
          if (!entry.store.client.listReports) return [];
          try {
            const list = await entry.store.client.listReports(opts);
            const src = sourceId(entry.store.getState(), entry.binding);
            return src ? list.map((r) => scopeReport(r, src)) : list;
          } catch {
            return [];
          }
        }),
      );
      return results.flat();
    },
    async listCrossQuestions(opts): Promise<CrossAgentQuestion[]> {
      const scopedFilter = opts?.agentId ?? opts?.coordinationId;
      if (scopedFilter?.includes("~")) {
        const primary = route(scopedFilter);
        const unscopeSame = (val: string): string => {
          if (!val.includes("~")) return val;
          const r = route(val);
          if (r.entry !== primary.entry)
            throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
          return r.value;
        };
        if (!primary.entry.store.client.listCrossQuestions) return [];
        const list = await primary.entry.store.client.listCrossQuestions({
          ...opts,
          ...(opts?.agentId ? { agentId: unscopeSame(opts.agentId) } : {}),
          ...(opts?.coordinationId ? { coordinationId: unscopeSame(opts.coordinationId) } : {}),
        });
        return list.map((q) => scopeCrossQuestion(q, primary.source));
      }
      const targets = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const results = await Promise.all(
        targets.map(async (entry) => {
          if (!entry.store.client.listCrossQuestions) return [];
          try {
            const list = await entry.store.client.listCrossQuestions(opts);
            const src = sourceId(entry.store.getState(), entry.binding);
            return src ? list.map((q) => scopeCrossQuestion(q, src)) : list;
          } catch {
            return [];
          }
        }),
      );
      return results.flat();
    },
    async searchAgents(query, opts): Promise<AgentSearchHit[]> {
      const scopeHit = (hit: AgentSearchHit, src: string | null): AgentSearchHit =>
        src
          ? {
              ...hit,
              projectId: scoped(src, hit.projectId),
              workspaceId: scoped(src, hit.workspaceId),
              agentId: scoped(src, hit.agentId),
              executor: scoped(src, hit.executor),
              assignmentId: hit.assignmentId && scoped(src, hit.assignmentId),
            }
          : hit;

      const scopedFilter = opts?.workspaceId ?? opts?.projectId ?? opts?.executor;
      if (scopedFilter?.includes("~")) {
        const primary = route(scopedFilter);
        const unscopeSame = (val: string): string => {
          if (!val.includes("~")) return val;
          const r = route(val);
          if (r.entry !== primary.entry)
            throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
          return r.value;
        };
        if (!primary.entry.store.client.searchAgents) return [];
        const hits = await primary.entry.store.client.searchAgents(query, {
          ...opts,
          ...(opts?.workspaceId ? { workspaceId: unscopeSame(opts.workspaceId) } : {}),
          ...(opts?.projectId ? { projectId: unscopeSame(opts.projectId) } : {}),
          ...(opts?.executor ? { executor: unscopeSame(opts.executor) } : {}),
        });
        return hits.map((h) => scopeHit(h, primary.source));
      }
      const targets = [...entries.values()].filter(
        (e) => e.enabled && (e === local || e.store.getState().connection === "live"),
      );
      const lists = await Promise.all(
        targets.map(async (entry) => {
          if (!entry.store.client.searchAgents) return [];
          try {
            const hits = await entry.store.client.searchAgents(query, opts);
            const src = sourceId(entry.store.getState(), entry.binding);
            return hits.map((h) => scopeHit(h, src));
          } catch {
            return [];
          }
        }),
      );
      const merged = lists.flat().sort((a, b) => b.updatedAt - a.updatedAt);
      return opts?.limit != null ? merged.slice(0, opts.limit) : merged;
    },
    async searchConversation(agentId, query, opts): Promise<ConversationSearchResponse> {
      const { entry, value } = route(agentId);
      if (!entry.store.client.searchConversation) {
        throw new HostRequestError(
          404,
          "conversation_search_unavailable",
          "In-conversation search is unavailable on this Host",
        );
      }
      const res = await entry.store.client.searchConversation(value, query, opts);
      return { ...res, agentId };
    },
    async agentById(agentId, signal): Promise<Agent> {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.agentById) {
        throw new HostRequestError(404, "agent_read_unavailable", "Reading an Agent by ID is unavailable on this Host");
      }
      const agent = await entry.store.client.agentById(value, signal);
      return scopeAgent(agent, source);
    },
    async schedulingRecommend(input, signal) {
      const target = input.workspaceId?.includes("~")
        ? route(input.workspaceId)
        : { entry: primaryEntry(), value: input.workspaceId };
      if (!target.entry.store.client.schedulingRecommend) {
        throw new HostRequestError(
          404,
          "scheduling_unavailable",
          "Scheduling recommendations are unavailable on this Host",
        );
      }
      const rawExecutor =
        input.executor && input.executor.includes("~") ? resolve(input.executor).value : input.executor;
      return target.entry.store.client.schedulingRecommend(
        {
          ...input,
          ...(target.value !== undefined ? { workspaceId: target.value } : {}),
          ...(rawExecutor !== undefined ? { executor: rawExecutor } : {}),
        },
        signal,
      );
    },
    async conversation(agentId, opts) {
      const { entry, source, value } = route(agentId);
      const conv = await entry.store.client.conversation(value, opts);
      return {
        ...conv,
        agentId,
        ...(conv.agent ? { agent: scopeAgent(conv.agent, source) } : {}),
        turns: conv.turns.map((turn) => ({
          ...turn,
          agentId,
          ...(turn.autoResumeOfTurnId ? { autoResumeOfTurnId: scoped(source, turn.autoResumeOfTurnId) } : {}),
        })),
        items: conv.items.map((item) => scopeItemWithSource(item, source)),
      };
    },
    async conversationItem(agentId, itemId, signal) {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.conversationItem) {
        throw new HostRequestError(
          404,
          "conversation_item_unavailable",
          "Single conversation item reads are unavailable on this Host",
        );
      }
      const item = await entry.store.client.conversationItem(value, itemId, signal);
      return scopeItemWithSource(item, source);
    },
    async readToolOutput(agentId, itemId, opts) {
      const { entry, value } = route(agentId);
      if (!entry.store.client.readToolOutput) {
        throw new HostRequestError(
          404,
          "tool_output_unavailable",
          "Paginated tool output reads are unavailable on this Host",
        );
      }
      return entry.store.client.readToolOutput(value, itemId, opts);
    },
    async listAgentCheckpoints(agentId, signal, range) {
      const { entry, source, value } = route(agentId);
      if (!entry.store.client.listAgentCheckpoints) return [];
      const rows = await entry.store.client.listAgentCheckpoints(value, signal, range);
      return rows.map((cp) => ({
        ...cp,
        id: scoped(source, cp.id),
        agentId: scoped(source, cp.agentId),
        workspaceId: scoped(source, cp.workspaceId),
      }));
    },
    async revertTurnCheckpoint(checkpointId, input, signal) {
      const { entry, source, value } = route(checkpointId);
      if (!entry.store.client.revertTurnCheckpoint) {
        throw new HostRequestError(404, "checkpoints_unavailable", "Turn checkpoints are unavailable on this Host");
      }
      const res = await entry.store.client.revertTurnCheckpoint(value, input, signal);
      return { ...res, checkpointId: scoped(source, res.checkpointId) };
    },
    async getVoiceStatus(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getVoiceStatus) {
        throw new HostRequestError(404, "voice_unavailable", "Voice is unavailable on this Host");
      }
      return target.store.client.getVoiceStatus(signal);
    },
    async updateVoiceConfig(patch, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateVoiceConfig) {
        throw new HostRequestError(404, "voice_unavailable", "Voice is unavailable on this Host");
      }
      return target.store.client.updateVoiceConfig(patch, signal);
    },
    async installVoiceRuntime(mirror, signal, opts) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.installVoiceRuntime) {
        throw new HostRequestError(404, "voice_unavailable", "Voice runtime installation is unavailable on this Host");
      }
      return target.store.client.installVoiceRuntime(mirror, signal, opts);
    },
    async downloadVoiceModel(id, mirror, signal, opts) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.downloadVoiceModel) {
        throw new HostRequestError(404, "voice_unavailable", "Voice is unavailable on this Host");
      }
      return target.store.client.downloadVoiceModel(id, mirror, signal, opts);
    },
    async deleteVoiceModel(id, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.deleteVoiceModel) {
        throw new HostRequestError(404, "voice_unavailable", "Voice is unavailable on this Host");
      }
      return target.store.client.deleteVoiceModel(id, signal);
    },
    async downloadTtsModel(id, mirror, signal, opts) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.downloadTtsModel) {
        throw new HostRequestError(404, "voice_unavailable", "Local TTS models are unavailable on this Host");
      }
      return target.store.client.downloadTtsModel(id, mirror, signal, opts);
    },
    async deleteTtsModel(id, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.deleteTtsModel) {
        throw new HostRequestError(404, "voice_unavailable", "Local TTS models are unavailable on this Host");
      }
      return target.store.client.deleteTtsModel(id, signal);
    },
    async prepareVoiceDictation(signal) {
      return (await activePrimaryEntry()?.store.client.prepareVoiceDictation?.(signal)) ?? false;
    },
    async transcribeVoiceAudio(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.transcribeVoiceAudio) {
        throw new HostRequestError(404, "voice_unavailable", "Voice is unavailable on this Host");
      }
      return target.store.client.transcribeVoiceAudio(input, signal);
    },
    async synthesizeVoiceSpeech(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.synthesizeVoiceSpeech) {
        throw new HostRequestError(404, "voice_unavailable", "Neural speech synthesis is unavailable on this Host");
      }
      return target.store.client.synthesizeVoiceSpeech(input, signal);
    },
    async getUsageSummary(query, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getUsageSummary) {
        throw new HostRequestError(404, "usage_unavailable", "Usage analytics are unavailable on this Host");
      }
      return target.store.client.getUsageSummary(query, signal);
    },
    async getUsageQuotas(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getUsageQuotas) {
        throw new HostRequestError(404, "usage_unavailable", "Account quotas are unavailable on this Host");
      }
      return target.store.client.getUsageQuotas(signal);
    },
    async updateUsageBudget(config, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateUsageBudget) {
        throw new HostRequestError(404, "usage_unavailable", "Usage analytics are unavailable on this Host");
      }
      return target.store.client.updateUsageBudget(config, signal);
    },
    async previewChats(input, signal) {
      const routed = input.workspaceId ? route(input.workspaceId) : null;
      const target = routed ? routed.entry : activePrimaryEntry();
      if (!target?.store.client.previewChats)
        throw new HostRequestError(404, "import_unavailable", "Chat import review is unavailable");
      const result = await target.store.client.previewChats(
        routed ? { ...input, workspaceId: routed.value } : input,
        signal,
      );
      const src = routed ? routed.source : sourceId(target.store.getState(), target.binding);
      return { ...result, workspaceId: src ? scoped(src, result.workspaceId) : result.workspaceId };
    },
    async previewBackup(input, signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.previewBackup)
        throw new HostRequestError(404, "backup_unavailable", "Backup preview is unavailable");
      return target.store.client.previewBackup(input, signal);
    },
    async restoreReviewed(input, version, signal) {
      const target = activePrimaryEntry();
      if (!target?.store.client.restoreReviewed)
        throw new HostRequestError(404, "backup_unavailable", "Reviewed restore is unavailable");
      return target.store.client.restoreReviewed(input, version, signal);
    },
    async importChats(input, signal) {
      const routed = input.workspaceId ? route(input.workspaceId) : null;
      const target = routed ? routed.entry : activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.importChats) {
        throw new HostRequestError(404, "import_unavailable", "Chat import is unavailable on this Host");
      }
      const res = await target.store.client.importChats(
        routed ? { ...input, workspaceId: routed.value } : input,
        signal,
      );
      const src = routed ? routed.source : sourceId(target.store.getState(), target.binding);
      return src ? { ...res, agentIds: res.agentIds.map((id) => scoped(src, id)) } : res;
    },
    async exportBackup(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.exportBackup) {
        throw new HostRequestError(404, "backup_unavailable", "Encrypted backup is unavailable on this Host");
      }
      return target.store.client.exportBackup(input, signal);
    },
    async restoreBackup(input, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.restoreBackup) {
        throw new HostRequestError(404, "backup_unavailable", "Encrypted backup is unavailable on this Host");
      }
      return target.store.client.restoreBackup(input, signal);
    },
    async getBackupSchedule(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.getBackupSchedule) {
        throw new HostRequestError(
          404,
          "backup_schedule_unavailable",
          "Scheduled backups are unavailable on this Host",
        );
      }
      return target.store.client.getBackupSchedule(signal);
    },
    async updateBackupSchedule(patch, signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.updateBackupSchedule) {
        throw new HostRequestError(
          404,
          "backup_schedule_unavailable",
          "Scheduled backups are unavailable on this Host",
        );
      }
      return target.store.client.updateBackupSchedule(patch, signal);
    },
    async runBackupSchedule(signal) {
      const target = activePrimaryEntry();
      if (!target) throw new HostRequestError(503, "host_disconnected", "No connected Host is currently available");
      if (!target.store.client.runBackupSchedule) {
        throw new HostRequestError(
          404,
          "backup_schedule_unavailable",
          "Scheduled backups are unavailable on this Host",
        );
      }
      return target.store.client.runBackupSchedule(signal);
    },
    async checkAttachmentByHash(wsId, sha256, signal) {
      const { entry, source, value } = route(wsId);
      if (!entry.store.client.checkAttachmentByHash) return null;
      const found = await entry.store.client.checkAttachmentByHash(value, sha256, signal);
      return found ? { ...found, id: scoped(source, found.id) } : null;
    },
    async uploadAttachment(wsId, payload, signal) {
      const { entry, source, value } = route(wsId);
      if (!entry.store.client.uploadAttachment) {
        throw new HostRequestError(404, "attachments_unavailable", "Attachment uploads are unavailable on this Host");
      }
      const ref = await entry.store.client.uploadAttachment(value, payload, signal);
      return { ...ref, id: scoped(source, ref.id) };
    },
    async readAttachment(attachmentId, opts) {
      const { entry, value } = route(attachmentId);
      if (!entry.store.client.readAttachment) {
        throw new HostRequestError(404, "attachments_unavailable", "Attachment reads are unavailable on this Host");
      }
      return entry.store.client.readAttachment(value, opts);
    },
    async probeAttachment(attachmentId, signal) {
      const { entry, value } = route(attachmentId);
      const probe = entry.store.client.probeAttachment;
      if (!probe) return null;
      return probe(value, signal);
    },
    async readAttachmentRange(attachmentId, range, signal) {
      const { entry, value } = route(attachmentId);
      const readRange = entry.store.client.readAttachmentRange;
      if (!readRange) {
        throw new HostRequestError(
          404,
          "range_preview_unavailable",
          "Range attachment preview is unavailable on this Host",
        );
      }
      return readRange(value, range, signal);
    },
    async createAttachmentStreamTicket(attachmentId, signalOrOptions) {
      const { entry, value } = route(attachmentId);
      const create = entry.store.client.createAttachmentStreamTicket;
      if (!create) return null;
      return create(value, signalOrOptions);
    },
    async publishAgentGenui(agentId, input, signal) {
      const { entry, value } = route(agentId);
      if (!entry.store.client.publishAgentGenui) {
        throw new HostRequestError(404, "genui_unavailable", "GenUI is unavailable on this Host");
      }
      return entry.store.client.publishAgentGenui(value, input, signal);
    },
    async listAgentGenui(agentId, opts) {
      const { entry, value } = route(agentId);
      if (!entry.store.client.listAgentGenui) return [];
      return entry.store.client.listAgentGenui(value, opts);
    },
    async publishCompanionGenui(companionId, input, signal) {
      const { entry, value } = route(companionId);
      if (!entry.store.client.publishCompanionGenui) {
        throw new HostRequestError(404, "genui_unavailable", "GenUI is unavailable on this Host");
      }
      return entry.store.client.publishCompanionGenui(value, input, signal);
    },
    async listCompanionGenui(companionId, opts) {
      const { entry, value } = route(companionId);
      if (!entry.store.client.listCompanionGenui) return [];
      return entry.store.client.listCompanionGenui(value, opts);
    },
    async getGenui(genuiId, opts) {
      const { client, id, owner } = genuiRoute(genuiId, opts);
      if (!client.getGenui) throw new HostRequestError(404, "genui_unavailable", "GenUI is unavailable on this Host");
      return client.getGenui(id, owner);
    },
    async getGenuiAsset(genuiId, assetKey, opts) {
      const { client, id, owner } = genuiRoute(genuiId, opts);
      if (!client.getGenuiAsset)
        throw new HostRequestError(404, "genui_unavailable", "GenUI asset reads are unavailable on this Host");
      return client.getGenuiAsset(id, assetKey, owner);
    },
    async createGenuiAssetDownloadTicket(genuiId, assetKey, filename, opts) {
      const { client, id, owner } = genuiRoute(genuiId, opts);
      return client.createGenuiAssetDownloadTicket?.(id, assetKey, filename, owner) ?? null;
    },
    async openGenuiAssetDownload(genuiId, assetKey, opts) {
      const { client, id, owner } = genuiRoute(genuiId, opts);
      if (!client.openGenuiAssetDownload)
        throw new HostRequestError(404, "genui_unavailable", "GenUI asset downloads are unavailable on this Host");
      return client.openGenuiAssetDownload(id, assetKey, owner);
    },
    async openGenuiAssetPlayback(genuiId, assetKey, opts) {
      const { client, id, owner } = genuiRoute(genuiId, opts);
      return (
        client.openGenuiAssetPlayback?.(id, assetKey, {
          ...owner,
          largeOnly: opts.largeOnly,
          allowLarge: opts.allowLarge,
          signal: opts.signal,
          ...(opts.resourceId ? { resourceId: opts.resourceId } : {}),
        }) ?? null
      );
    },
    async listFiles(id, path, signal) {
      const { entry, value } = route(id);
      return entry.store.client.listFiles(value, path, signal);
    },
    async studio(id, input, signal) {
      const { entry, value } = route(id);
      const local = (raw: string) => {
        if (!raw.includes("~")) return raw;
        const target = resolve(raw);
        if (target.entry !== entry)
          throw new HostRequestError(400, "studio_host_mismatch", "Studio resources must share a Host");
        return target.value;
      };
      const req =
        "capture" in input
          ? { ...input, capture: { ...input.capture, targetId: local(input.capture.targetId) } }
          : input;
      const result = await entry.store.client.studio(
        value,
        "agentId" in req && req.agentId ? { ...req, agentId: local(req.agentId) } : req,
        signal,
      );
      return { ...result, projects: result.projects.map((p) => ({ ...p, workspaceId: id })) };
    },
    async studioAssets(id, signal) {
      const { entry, value } = route(id);
      return entry.store.client.studioAssets(value, signal);
    },
    async studioImportAsset(id, file, name, signal) {
      const { entry, value } = route(id);
      return entry.store.client.studioImportAsset(value, file, name, signal);
    },
    async studioDeleteAsset(id, assetId, signal) {
      const { entry, value } = route(id);
      return entry.store.client.studioDeleteAsset(value, assetId, signal);
    },
    async studioWallpaper(ws, id, file, signal) {
      const { entry, value } = route(ws);
      return entry.store.client.studioWallpaper(value, id, file, signal);
    },
    async studioCamera(id, project, take, blob, offset, signal) {
      const { entry, value } = route(id);
      const result = await entry.store.client.studioCamera(value, project, take, blob, offset, signal);
      return { ...result, projects: result.projects.map((p) => ({ ...p, workspaceId: id })) };
    },
    async readFile(id, path, signal) {
      const { entry, value } = route(id);
      return entry.store.client.readFile(value, path, signal);
    },
    async writeFile(id, path, text, writeOptions) {
      const { entry, value } = route(id);
      return entry.store.client.writeFile(value, path, text, writeOptions);
    },
    async createFile(id, path, kind, createOptions) {
      const { entry, value } = route(id);
      return entry.store.client.createFile(value, path, kind, createOptions);
    },
    async renameFile(id, from, to, signal) {
      const { entry, value } = route(id);
      return entry.store.client.renameFile(value, from, to, signal);
    },
    async deleteFile(id, path, signal) {
      const { entry, value } = route(id);
      return entry.store.client.deleteFile(value, path, signal);
    },
    async readFilePreview(id, path, signal, previous, opts) {
      const { entry, value } = route(id);
      return entry.store.client.readFilePreview(value, path, signal, previous, opts);
    },
    async openFileDownload(id, path, signal) {
      const { entry, value } = route(id);
      const open = entry.store.client.openFileDownload;
      if (!open) throw new HostRequestError(404, "download_unavailable", "File download is unavailable");
      return open(value, path, signal);
    },
    async openFilePlayback(id, path, options) {
      const { entry, value } = route(id);
      return entry.store.client.openFilePlayback?.(value, path, options) ?? null;
    },
    async probeFilePreview(id, path, signal) {
      const { entry, value } = route(id);
      const probe = entry.store.client.probeFilePreview;
      if (!probe) return null;
      return probe(value, path, signal);
    },
    async createFileStreamTicket(id, path, signalOrOptions) {
      const { entry, value } = route(id);
      const create = entry.store.client.createFileStreamTicket;
      if (!create) return null;
      return create(value, path, signalOrOptions);
    },
    async readFilePreviewRange(id, path, range, signal) {
      const { entry, value } = route(id);
      const readRange = entry.store.client.readFilePreviewRange;
      if (!readRange) {
        throw new HostRequestError(404, "range_preview_unavailable", "Range file preview is unavailable on this Host");
      }
      return readRange(value, path, range, signal);
    },
    async readFileThumbnail(id, path, opts) {
      const { entry, value } = route(id);
      const readThumb = entry.store.client.readFileThumbnail;
      if (!readThumb) return entry.store.client.readFilePreview(value, path, opts?.signal);
      return readThumb(value, path, opts);
    },
    async fetchGitHubAvatar(owner, opts) {
      let targetEntry = primaryEntry();
      if (opts?.resourceId) {
        try {
          targetEntry = route(opts.resourceId).entry;
        } catch {
          targetEntry = primaryEntry();
        }
      }
      if (!targetEntry.enabled || targetEntry.store.getState().connection !== "live") {
        const liveFallback = [...entries.values()].find(
          (entry) =>
            entry.enabled && entry.store.getState().connection === "live" && entry.store.client.fetchGitHubAvatar,
        );
        if (liveFallback) targetEntry = liveFallback;
      }
      const reader = targetEntry.store.client.fetchGitHubAvatar;
      if (!reader) return { status: "not_found" };
      return reader(owner, opts);
    },
    async fetchSiteIcon(params) {
      let targetEntry = primaryEntry();
      if (params.resourceId) {
        try {
          targetEntry = route(params.resourceId).entry;
        } catch {
          targetEntry = primaryEntry();
        }
      }
      if (!targetEntry.enabled || targetEntry.store.getState().connection !== "live") {
        const liveFallback = [...entries.values()].find(
          (entry) => entry.enabled && entry.store.getState().connection === "live" && entry.store.client.fetchSiteIcon,
        );
        if (liveFallback) targetEntry = liveFallback;
      }
      const reader = targetEntry.store.client.fetchSiteIcon;
      if (!reader) return null;
      return reader(params);
    },
    async workspaceChanges(id, signal, opts) {
      const { entry, value } = route(id);
      return entry.store.client.workspaceChanges(value, signal, opts);
    },
    async stageChanges(id, paths, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.stageChanges;
      if (!fn)
        throw new HostRequestError(404, "changes_write_unavailable", "Staging changes is unavailable on this Host");
      return fn(value, paths, signal);
    },
    async unstageChanges(id, paths, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.unstageChanges;
      if (!fn)
        throw new HostRequestError(404, "changes_write_unavailable", "Unstaging changes is unavailable on this Host");
      return fn(value, paths, signal);
    },
    async discardChanges(id, input, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.discardChanges;
      if (!fn)
        throw new HostRequestError(404, "changes_write_unavailable", "Discarding changes is unavailable on this Host");
      return fn(value, input, signal);
    },
    async commitChanges(id, message, signal, opts) {
      const { entry, value } = route(id);
      const fn = entry.store.client.commitChanges;
      if (!fn)
        throw new HostRequestError(404, "changes_write_unavailable", "Committing changes is unavailable on this Host");
      return fn(value, message, signal, opts);
    },
    async workspaceCommits(id, opts, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.workspaceCommits;
      if (!fn) throw new HostRequestError(404, "commits_unavailable", "Commit history is unavailable on this Host");
      return fn(value, opts, signal);
    },
    async workspaceCommitDetail(id, hash, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.workspaceCommitDetail;
      if (!fn) throw new HostRequestError(404, "commits_unavailable", "Commit history is unavailable on this Host");
      return fn(value, hash, signal);
    },
    async workspaceCommitDiff(id, hash, path, signal) {
      const { entry, value } = route(id);
      const fn = entry.store.client.workspaceCommitDiff;
      if (!fn) throw new HostRequestError(404, "commits_unavailable", "Commit diff is unavailable on this Host");
      return fn(value, hash, path, signal);
    },
    async workspaceDiff(id, path, area, signal) {
      const { entry, value } = route(id);
      return entry.store.client.workspaceDiff(value, path, area, signal);
    },
    async scheduleForecast(id, input, signal) {
      const { entry, value } = route(id);
      const forecast = entry.store.client.scheduleForecast;
      if (!forecast)
        throw new HostRequestError(
          404,
          "schedule_forecast_unavailable",
          "Schedule forecast is unavailable on this Host",
        );
      return forecast(value, input, signal);
    },
    async modelEffortOptions(id, executor, model, signal, refresh) {
      const { entry, value } = route(id);
      const selected = resolve(executor);
      if (selected.entry !== entry)
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      const read = entry.store.client.modelEffortOptions;
      if (!read)
        throw new HostRequestError(
          404,
          "model_effort_options_unavailable",
          "Model effort options are unavailable on this Host",
        );
      return read(value, selected.value, model, signal, refresh);
    },
    async slashCommands(id, opts, signal) {
      const { entry, source, value } = route(id);
      const selectedExec = opts.executor.includes("~") ? resolve(opts.executor) : { entry, value: opts.executor };
      if (selectedExec.entry !== entry) {
        throw new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts");
      }
      const rawAgentId = opts.agentId ? resolve(opts.agentId).value : null;
      const read = entry.store.client.slashCommands;
      if (!read) {
        return {
          workspaceId: id,
          executor: opts.executor,
          agentId: opts.agentId ?? null,
          commands: [],
          origin: "static",
          probedAt: Date.now(),
        };
      }
      const catalog = await read(
        value,
        { executor: selectedExec.value, agentId: rawAgentId, ...(opts.refresh ? { refresh: true } : {}) },
        signal,
      );
      return {
        ...catalog,
        workspaceId: id,
        executor: opts.executor,
        agentId: catalog.agentId ? scoped(source, catalog.agentId) : null,
      };
    },
    async refreshExecutors() {
      await directory.refreshExecutors?.();
    },
    async checkExecutorChanges() {
      await primaryEntry().store.client.checkExecutorChanges?.();
    },
    refreshExecutor: (executor, signal, _onSeq, mode) => refreshExecutorModels(executor, signal, mode),
    async listNativeSessions(workspaceId, executorOrOpts, signal) {
      const { entry, value } = route(workspaceId);
      const list = entry.store.client.listNativeSessions;
      if (!list) return [];
      if (typeof executorOrOpts === "string") {
        const rawExecutor = executorOrOpts.includes("~") ? resolve(executorOrOpts).value : executorOrOpts;
        return list(value, rawExecutor, signal);
      }
      if (executorOrOpts) {
        const rawExecutor = executorOrOpts.executor
          ? executorOrOpts.executor.includes("~")
            ? resolve(executorOrOpts.executor).value
            : executorOrOpts.executor
          : undefined;
        return list(
          value,
          { ...executorOrOpts, ...(rawExecutor !== undefined ? { executor: rawExecutor } : {}) },
          signal,
        );
      }
      return list(value, undefined, signal);
    },
    async createTerminal(id, opts, signal) {
      const { entry, source, value } = route(id);
      const terminal = await entry.store.client.createTerminal(value, opts, signal);
      return scopeTerminal(terminal, source);
    },
    async closeTerminal(id) {
      const { entry, value } = route(id);
      return entry.store.client.closeTerminal(value);
    },
    async terminalInput(id, data) {
      const { entry, value } = route(id);
      return entry.store.client.terminalInput(value, data);
    },
    async terminalResize(id, size) {
      const { entry, value } = route(id);
      return entry.store.client.terminalResize(value, size);
    },
    async createTerminalStreamTicket(id, signal) {
      const { entry, value } = route(id);
      if (!entry.store.client.createTerminalStreamTicket) {
        throw new HostRequestError(404, "terminal_stream_ticket_unavailable", "Terminal WebSocket stream unavailable");
      }
      return entry.store.client.createTerminalStreamTicket(value, signal);
    },
    connectTerminal(id, callbacks, opts) {
      const { entry, value } = route(id);
      const target = entry.store.client;
      if (target.connectTerminal) {
        return target.connectTerminal(value, callbacks, opts);
      }
      return connectTerminalSession(
        value,
        callbacks,
        {
          getBaseUrl: () => "",
          getRouteKind: () => "relay",
          issueTicket: () =>
            Promise.reject(new HostRequestError(404, "terminal_connect_unavailable", "Terminal WebSocket unavailable")),
          sseStream: (termId, signal, streamOpts) => target.streamTerminal(termId, signal, streamOpts),
          httpInput: (termId, data) => target.terminalInput(termId, data),
          httpResize: (termId, size) => target.terminalResize(termId, size),
        },
        opts,
      );
    },
    async *streamTerminal(id, signal, opts) {
      const { entry, value } = route(id);
      yield* entry.store.client.streamTerminal(value, signal, opts);
    },
  };

  function stop() {
    running = false;
    suspended = false;
    startupGeneration++;
    clearInterval(localLatencyTimer);
    localLatencyTimer = undefined;
    globalThis.document?.removeEventListener("visibilitychange", refreshLocalLatency);
    clearLocalLatency();
    resources.clear();
    for (const entry of entries.values()) {
      entry.store.stop();
      entry.transport?.stop();
    }
  }

  return {
    client,
    directory,
    refreshExecutorModels,
    performanceFlags: local.store.performanceFlags,
    cache,
    resources,
    ...(local.store.mediaScheduler ? { mediaScheduler: local.store.mediaScheduler } : {}),
    scopeForResource(id) {
      try {
        const entry = id ? resolve(id).entry : primaryEntry();
        return entry.store.scopeForResource?.() ?? null;
      } catch {
        return primaryEntry().store.scopeForResource?.() ?? null;
      }
    },
    mediaSchedulerForResource(id) {
      try {
        const entry = id ? resolve(id).entry : primaryEntry();
        return entry.store.mediaScheduler ?? local.store.mediaScheduler;
      } catch {
        return primaryEntry().store.mediaScheduler ?? local.store.mediaScheduler;
      }
    },
    isLocalResource(id) {
      try {
        const entry = id ? resolve(id).entry : primaryEntry();
        return !entry.binding && (entry.store.isLocalResource?.() ?? localLoopback);
      } catch {
        return false;
      }
    },
    routeKindForResource(id) {
      try {
        const entry = id ? resolve(id).entry : primaryEntry();
        return (
          entry.transport?.path() ?? entry.store.routeKindForResource?.() ?? entry.store.client.getRouteKind?.() ?? null
        );
      } catch {
        const primary = primaryEntry();
        return (
          primary.transport?.path() ??
          primary.store.routeKindForResource?.() ??
          primary.store.client.getRouteKind?.() ??
          null
        );
      }
    },
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeBrowserCursor(sessionId, listener) {
      const { entry, value } = sessionId.includes("~")
        ? resolve(sessionId)
        : { entry: primaryEntry(), value: sessionId };
      return (
        entry.store.subscribeBrowserCursor?.(value, (event, age) => listener({ ...event, sessionId }, age)) ??
        (() => {})
      );
    },
    subscribeTree(listener) {
      treeListeners.add(listener);
      return () => treeListeners.delete(listener);
    },
    subscribeConversation(agentId, listener) {
      let set = convListeners.get(agentId);
      if (!set) {
        set = new Set();
        convListeners.set(agentId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) convListeners.delete(agentId);
      };
    },
    getConversation: (agentId) => state.conversations[agentId],
    subscribeCompanion(companionId, listener, observeMessages = true) {
      let set = companionListeners.get(companionId);
      if (!set) {
        set = new Set();
        companionListeners.set(companionId, set);
      }
      set.add(listener);
      if (observeMessages)
        observedCompanionWindows.set(companionId, (observedCompanionWindows.get(companionId) ?? 0) + 1);
      if (observeMessages && observedCompanionWindows.get(companionId) === 1) {
        const source = companionId.split("~", 1)[0];
        const owner = [...entries.values()].find((entry) => sourceId(entry.store.getState(), entry.binding) === source);
        owner?.store.revalidateObservedCompanionMessages?.();
      }
      return () => {
        if (observeMessages) {
          const n = observedCompanionWindows.get(companionId) ?? 0;
          if (n <= 1) observedCompanionWindows.delete(companionId);
          else observedCompanionWindows.set(companionId, n - 1);
        }
        set?.delete(listener);
        if (set?.size === 0) companionListeners.delete(companionId);
      };
    },
    getCompanionConversation: (companionId) => state.companionConversations?.[companionId],
    setCompanionScrollAnchor(companionId, seq) {
      try {
        const { entry, value } = resolve(companionId);
        entry.store.setCompanionScrollAnchor?.(value, seq);
      } catch {
        /* ignore unresolved */
      }
    },
    getCompanionScrollAnchor(companionId) {
      try {
        const { entry, value } = resolve(companionId);
        return entry.store.getCompanionScrollAnchor?.(value) ?? null;
      } catch {
        return null;
      }
    },
    async loadCompanionMessages(companionId, loadOpts) {
      try {
        const { entry, value } = resolve(companionId);
        if (!entry.enabled) return;
        await entry.store.loadCompanionMessages?.(value, loadOpts);
      } catch {
        /* unresolved host */
      }
    },
    async loadOlderCompanionMessages(companionId, limit) {
      const { entry, value } = route(companionId);
      await entry.store.loadOlderCompanionMessages?.(value, limit);
    },
    async loadNewerCompanionMessages(companionId, limit) {
      const { entry, value } = route(companionId);
      await entry.store.loadNewerCompanionMessages?.(value, limit);
    },
    async loadCompanionConfig(companionId) {
      const { entry, source, value } = route(companionId);
      const cfg = await entry.store.loadCompanionConfig?.(value);
      return cfg ? { ...cfg, companionId: scoped(source, cfg.companionId) } : null;
    },
    async loadCompanionMatters(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionMatters?.(value)) ?? [];
      return list.map((m) => ({ ...m, companionId: scoped(source, m.companionId) }));
    },
    async loadCompanionHotMemory(companionId) {
      const { entry, source, value } = route(companionId);
      const ov = (await entry.store.loadCompanionHotMemory?.(value)) ?? null;
      return ov
        ? {
            ...ov,
            companionId: scoped(source, ov.companionId),
            recentRuns: ov.recentRuns.map((r) => ({ ...r, companionId: scoped(source, r.companionId) })),
          }
        : null;
    },
    async loadCompanionDelegations(companionId) {
      const { entry, value } = route(companionId);
      return (await entry.store.loadCompanionDelegations?.(value)) ?? [];
    },
    async loadCompanionWorkers(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionWorkers?.(value)) ?? [];
      return list.map((w) => ({ ...w, companionId: scoped(source, w.companionId) }));
    },
    async loadCompanionTurns(companionId, limit) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionTurns?.(value, limit)) ?? [];
      return list.map((t) => ({ ...t, companionId: scoped(source, t.companionId) }));
    },
    async loadCompanionArtifacts(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionArtifacts?.(value)) ?? [];
      return list.map((a) => ({ ...a, companionId: scoped(source, a.companionId) }));
    },
    async loadCompanionPermissions(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionPermissions?.(value)) ?? [];
      return list.map((p) => ({ ...p, companionId: scoped(source, p.companionId) }));
    },
    async loadCompanionTriggers(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionTriggers?.(value)) ?? [];
      return list.map((t) => ({ ...t, companionId: scoped(source, t.companionId) }));
    },
    async loadCompanionTriggerRuns(companionId, opts) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionTriggerRuns?.(value, opts)) ?? [];
      return list.map((r) => ({ ...r, companionId: scoped(source, r.companionId) }));
    },
    async loadCompanionMemoryRuns(companionId) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionMemoryRuns?.(value)) ?? [];
      return list.map((r) => ({ ...r, companionId: scoped(source, r.companionId) }));
    },
    async loadCompanionNotificationDeliveries(companionId, limit) {
      const { entry, source, value } = route(companionId);
      const list = (await entry.store.loadCompanionNotificationDeliveries?.(value, limit)) ?? [];
      return list.map((n) => ({ ...n, companionId: scoped(source, n.companionId) }));
    },
    async sendCompanionOutbox(companionId, input, commandId, upload) {
      const { entry, source, value } = resolve(companionId);
      if (!entry.store.sendCompanionOutbox) {
        throw new HostRequestError(501, "unsupported", "Companion outbox unavailable");
      }
      const item = await entry.store.sendCompanionOutbox(value, input, commandId, upload);
      return { ...item, companionId: scoped(source, item.companionId) };
    },
    async reconcileCompanionOutbox(companionId, commandId) {
      const { entry, source, value } = resolve(companionId);
      const list = (await entry.store.reconcileCompanionOutbox?.(value, commandId)) ?? [];
      return list.map((o) => ({ ...o, companionId: scoped(source, o.companionId) }));
    },
    async retryCompanionOutboxItem(companionId, commandId, options) {
      const { entry, source, value } = resolve(companionId);
      if (!entry.store.retryCompanionOutboxItem) {
        throw new HostRequestError(501, "unsupported", "Companion outbox unavailable");
      }
      const item = await entry.store.retryCompanionOutboxItem(value, commandId, options);
      return { ...item, companionId: scoped(source, item.companionId) };
    },
    async dismissCompanionOutboxItem(companionId, commandId) {
      const { entry, value } = resolve(companionId);
      await entry.store.dismissCompanionOutboxItem?.(value, commandId);
    },
    restoreCachedCompanionDraft(companionId) {
      try {
        const { entry, value } = resolve(companionId);
        if (entry.enabled) entry.store.restoreCachedCompanionDraft?.(value);
      } catch {
        // The owning Host may have been removed between render and subscription.
      }
    },
    async saveCompanionDraft(companionId, draft) {
      const { entry, source, value } = resolve(companionId);
      if (!entry.store.saveCompanionDraft) {
        throw new HostRequestError(501, "unsupported", "Companion draft storage unavailable");
      }
      const saved = await entry.store.saveCompanionDraft(value, draft);
      return { ...saved, companionId: scoped(source, saved.companionId) };
    },
    async clearCompanionDraft(companionId) {
      const { entry, value } = resolve(companionId);
      await entry.store.clearCompanionDraft?.(value);
    },
    activeConversationProgressAt() {
      let latest: number | null = null;
      for (const entry of entries.values()) {
        if (!entry.enabled) continue;
        const at = entry.store.activeConversationProgressAt?.();
        if (at != null) latest = Math.max(latest ?? 0, at);
      }
      return latest;
    },
    setObservedAgents(agentIds) {
      hasDirectoryFocus = true;
      directoryObservedIds = agentIds ? [...agentIds] : null;
      if (agentIds === null) {
        for (const entry of entries.values()) {
          if (lastObservedByEntry.get(entry) === "*") continue;
          lastObservedByEntry.set(entry, "*");
          entry.store.setObservedAgents?.(null);
        }
        return;
      }
      const grouped = new Map<Entry, string[]>();
      for (const entry of entries.values()) grouped.set(entry, []);
      for (const id of agentIds) {
        try {
          const { entry, value } = resolve(id);
          grouped.get(entry)?.push(value);
        } catch {
          /* ignore unresolved */
        }
      }
      for (const [entry, ids] of grouped) {
        const nextKey = focusKey(ids);
        if (lastObservedByEntry.get(entry) === nextKey) continue;
        lastObservedByEntry.set(entry, nextKey);
        entry.store.setObservedAgents?.(ids);
      }
    },
    start() {
      if (running || disposed) return;
      running = true;
      if (!remoteOnly && localClient.probeRttMs) {
        localLatencyTimer = setInterval(refreshLocalLatency, LOCAL_LATENCY_INTERVAL_MS);
        globalThis.document?.addEventListener("visibilitychange", refreshLocalLatency);
      }
      startEnabledHosts(false);
    },
    stop,
    recheck: (recheckOpts?: { resetBackoff?: boolean }) =>
      directory.recheck(undefined, recheckOpts?.resetBackoff === false ? { reason: "periodic" } : undefined),
    dispose() {
      if (disposed) return;
      disposed = true;
      suspended = false;
      for (const timer of idleBgTimers.values()) clearTimeout(timer);
      idleBgTimers.clear();
      stop();
      for (const entry of [...entries.values()]) {
        entry.dispose();
      }
      if (remoteOnly) local.store.dispose?.();
      if (relaySyncTimer !== null) {
        clearTimeout(relaySyncTimer);
        relaySyncTimer = null;
      }
      entries.clear();
      listeners.clear();
      treeListeners.clear();
      convListeners.clear();
      companionListeners.clear();
      observedCompanionWindows.clear();
      wsFilesInvalidatedListeners.clear();
      refreshedCapacityByHost.clear();
      relayedAcceptIds.clear();
      relayedCancelIds.clear();
      relayedReplyVersion.clear();
      relayedResultVersion.clear();
      sourceDelegations.clear();
      targetDelegations.clear();
      inflightRelayOps.clear();
      resources.clear();
      cache.close();
    },
    dismissSyncWarnings(hostKey?: string) {
      if (hostKey) {
        entries.get(hostKey)?.store.dismissSyncWarnings?.();
        return;
      }
      for (const entry of entries.values()) {
        entry.store.dismissSyncWarnings?.();
      }
    },
    async loadConversation(id, loadOpts) {
      const source = directory.sourceForWorkspace(id);
      if (source && !source.enabled) return;
      try {
        const { entry, value } = resolve(id);
        await entry.store.loadConversation(value, loadOpts);
      } catch {
        /* unresolved host */
      }
    },
    async loadConversationItem(id, itemId, signal) {
      const source = directory.sourceForWorkspace(id);
      if (source && !source.enabled) return null;
      // Keep the row's retry action available when the owning Host cannot serve the detail.
      const { entry, source: sourceKey, value } = resolve(id);
      const raw = await entry.store.loadConversationItem?.(value, itemId, signal);
      return raw ? scopeItemWithSource(raw, sourceKey) : null;
    },
    async ensureExecutorModels(executor, signal) {
      if (executor !== undefined) {
        const { entry, value } = routeMaybeScoped(executor);
        assertConnected(entry);
        return entry.store.ensureExecutorModels?.(value, signal);
      }
      await forEachEnabledHost(
        async (entry) => {
          if (!entry.store.getState().executors.some((e) => e.readiness.modelsOmitted)) return;
          await entry.store.ensureExecutorModels?.(undefined, signal);
        },
        { tolerateErrors: true, ...(signal ? { signal } : {}) },
      );
    },
    async ensureDeferredSnapshot(signal) {
      await forEachEnabledHost(
        async (entry) => {
          if (entry.store.getState().deferredSlicesHydrated !== false) return;
          await entry.store.ensureDeferredSnapshot?.(signal);
        },
        { tolerateErrors: true, ...(signal ? { signal } : {}) },
      );
    },
    warmAgent(id) {
      const source = directory.sourceForWorkspace(id);
      if (source && (!source.enabled || source.connection !== "live")) return;
      try {
        const { entry, value } = resolve(id);
        entry.store.warmAgent?.(value);
      } catch {
        /* unresolved host */
      }
    },
    async loadOlderTurns(id) {
      const source = directory.sourceForWorkspace(id);
      if (source?.connection !== "live") return;
      const { entry, value } = route(id);
      await entry.store.loadOlderTurns?.(value);
    },
    setConversationReadAnchor(id, turnIndex) {
      try {
        const { entry, value } = resolve(id);
        entry.store.setConversationReadAnchor?.(value, turnIndex);
      } catch {
        /* The conversation's source was removed. */
      }
    },
    setConversationSelection(id, active) {
      try {
        const { entry, value } = resolve(id);
        entry.store.setConversationSelection?.(value, active);
      } catch {
        /* The conversation's source was removed. */
      }
    },
    prefetchOlderTurns(id) {
      if (directory.sourceForWorkspace(id)?.connection !== "live") return;
      const { entry, value } = route(id);
      entry.store.prefetchOlderTurns?.(value);
    },
    async loadConversationAroundTurn(id, turnIndex, signal) {
      const source = directory.sourceForWorkspace(id);
      if (source?.connection !== "live") return;
      const { entry, value } = route(id);
      await entry.store.loadConversationAroundTurn?.(value, turnIndex, signal);
    },
    async loadNewerTurns(id) {
      const source = directory.sourceForWorkspace(id);
      if (source?.connection !== "live") return;
      const { entry, value } = route(id);
      await entry.store.loadNewerTurns?.(value);
    },
    async returnToLatestTurns(id) {
      const source = directory.sourceForWorkspace(id);
      if (source?.connection !== "live") return;
      const { entry, value } = route(id);
      await entry.store.returnToLatestTurns?.(value);
    },
    peekWorkspaceFiles(id): WorkspaceFileIndex | null {
      try {
        const { entry, value } = resolve(id);
        if (!entry.enabled) return null;
        return entry.store.peekWorkspaceFiles?.(value) ?? null;
      } catch {
        return null;
      }
    },
    async workspaceFiles(id, refresh) {
      const { entry, value } = resolve(id);
      assertConnected(entry);
      return entry.store.workspaceFiles(value, refresh);
    },
    invalidateWorkspaceFiles(id, paths) {
      try {
        const { entry, value } = resolve(id);
        entry.store.invalidateWorkspaceFiles?.(value, paths);
      } catch {}
    },
    subscribeWorkspaceFilesInvalidated(listener) {
      wsFilesInvalidatedListeners.add(listener);
      return () => wsFilesInvalidatedListeners.delete(listener);
    },
    loadWorkspaceChanges(id, loadOpts) {
      if (!directory.sourceForWorkspace(id)?.enabled) return;
      const { entry, value } = resolve(id);
      if (!entry.enabled) return;
      entry.store.loadWorkspaceChanges(value, loadOpts);
    },
    primeWorkspaceChanges(id, data) {
      try {
        const { entry, value } = resolve(id);
        if (!entry.enabled) return;
        entry.store.primeWorkspaceChanges?.(value, data);
      } catch {}
    },
    watchWorkspaceChanges(id) {
      try {
        const { entry, value } = resolve(id);
        return (entry.enabled && entry.store.watchWorkspaceChanges?.(value)) || (() => {});
      } catch {
        return () => {};
      }
    },
    async command(type, input, id) {
      if (type === "agent.archiveBatch") {
        return sendArchiveBatch(input as unknown as CommandInput<"agent.archiveBatch">, id);
      }
      return send(owner(input), type, input, id);
    },
    async recoverReceipt(command, signal) {
      const entry = owner(command);
      assertConnected(entry);
      const reference = sourceId(entry.store.getState(), entry.binding);
      if (!reference) return null;
      const receipt = await entry.store.client.getReceipt?.(command.commandId, signal);
      if (
        signal?.aborted ||
        entries.get(entry.key) !== entry ||
        !entry.enabled ||
        sourceId(entry.store.getState(), entry.binding) !== reference ||
        entry.store.getState().connection === "unauthorized"
      )
        return null;
      return receipt ? scopeReceipt(receipt, reference) : null;
    },
    connectionForWorkspace: (id) => {
      if (!id) {
        const target = activePrimaryEntry();
        if (!target) return "reconnecting";
        const conn = target.store.getState().connection;
        return target.enabled ? conn : conn === "unauthorized" ? "unauthorized" : "reconnecting";
      }
      try {
        const { entry } = resolve(id);
        const conn = entry.store.getState().connection;
        return entry.enabled ? conn : conn === "unauthorized" ? "unauthorized" : "reconnecting";
      } catch {
        return "unauthorized";
      }
    },
    executorsForWorkspace: (id) => {
      if (!id) return directory.executors(primaryEntry().key);
      try {
        return directory.executors(resolve(id).entry.key);
      } catch {
        return NO_EXECUTORS;
      }
    },
    isLocalWorkspace: (id) => directory.sourceForWorkspace(id)?.local ?? false,
    canWriteWorkspace: (id) => {
      const source = directory.sourceForWorkspace(id);
      if (!source) return false;
      if (source.local || !source.capabilities) return true;
      if (isCompanionFsWorkspaceId(id) || isSpecFsWorkspaceId(id)) return source.capabilities.includes("operate");
      if (isHostFsWorkspaceId(id)) {
        const caps = source.capabilities;
        return caps.includes("admin") && caps.includes("operate");
      }
      return source.capabilities.includes("operate");
    },
  };
}
