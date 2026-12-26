// Host composition: storage, vault, profiles, auth sessions, executors, built-in engine, runtime, terminals and access.

import { existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  findAgentBinary,
  getAgentManifest,
  getNativeSyncSpec,
  type NativeUsageRootTarget,
  stripNativeSyncPathEnv,
} from "@ramulus/agents";
import {
  type Agent,
  type AgentAdapter,
  type AttentionKind,
  type BrowserSession,
  type ComputerSession,
  createDefaultHostCompanionDefaults,
  DEFAULT_COMPUTER_SETTINGS,
  DEFAULT_LIBRARY_SETTINGS,
  type DoctorCheckItem,
  degradeRamulusMarkup,
  type ExecutorId,
  type Host,
  HostConnections,
  type HostRoute,
  type Item,
  isAllBuiltinSkillsEnabled,
  isBlockingQuestion,
  type LibraryMcp,
  libraryProfileExecutor,
  type NativeSessionSummary,
  normalizePersistedHostConnections,
  resolveLibraryTarget,
  type Snapshot,
  sortByExecutorOrder,
  type Workspace,
  type WorkspaceTree,
} from "@ramulus/core";
import {
  agentExtension,
  type ComputerExtension,
  type HostAuditSink,
  type HostExternalAuthHook,
  type HostPolicyProvider,
} from "@ramulus/extensions";
import {
  type AgentHolderConfiguredMode,
  type AgentHolderStatus,
  parseAgentHolderMode,
} from "@ramulus/host-service/agent-relay";
import { ramulusCliName, resolveRamulusDistribution } from "@ramulus/host-service/paths";
import {
  type PtyHolderConfiguredMode,
  type PtyHolderStatus,
  parsePtyHolderMode,
} from "@ramulus/host-service/pty-holder";
import { ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import { AccountPoolService } from "./agents/account-pools.ts";
import { AgentHolderClient } from "./agents/agent-holder-client.ts";
import { CommandOutputHub } from "./agents/command-output-hub.ts";
import { CustomAgentsService } from "./agents/custom-agents.ts";
import { ProfileDiscoveryService } from "./agents/profile-discovery.ts";
import { ProfileImportService } from "./agents/profile-import.ts";
import { ProfileService } from "./agents/profiles.ts";
import { AgentSoftware, type AgentSoftwareOptions, agentSoftwareRoot } from "./agents/software.ts";
import { AgentAccessService } from "./application/agents/access.ts";
import { AuthResolver } from "./application/agents/auth-resolver.ts";
import { AgentAuthService } from "./application/agents/auth-service.ts";
import { AutoResumeCoordinator, type AutoResumeOverrides } from "./application/agents/auto-resume.ts";
import { repairCodexSubagents } from "./application/agents/codex-subagent-repair.ts";
import { collectWorkspaceEnvContext } from "./application/agents/env-context.ts";
import { Executors } from "./application/agents/executors.ts";
import { OrchestrationService } from "./application/agents/orchestration.ts";
import { delegationMessage } from "./application/agents/parent-wake.ts";
import { AgentRuntime, type RuntimeOptions } from "./application/agents/runtime.ts";
import { SlashCommandCatalogService } from "./application/agents/slash-commands.ts";
import { type CompanionHostService, createCompanionHostModule } from "./application/companion/index.ts";
import { ContinuityService } from "./application/continuity.ts";
import { DataPortabilityService } from "./application/data-portability.ts";
import { ConversationSearchIndexer } from "./application/history/indexer.ts";
import { HistoryService } from "./application/history/service.ts";
import { LibraryCatalogService, resolveEntryResource, resolveInstructionText } from "./application/library/catalog.ts";
import { COMPOSIO_PROXY_ORIGINS, ComposioService } from "./application/library/composio.ts";
import { McpHealthService } from "./application/library/mcp-health.ts";
import { McpMarketService } from "./application/library/mcp-market.ts";
import { McpOAuthService } from "./application/library/mcp-oauth.ts";
import { McpRouterService } from "./application/library/mcp-router.ts";
import { libraryEnvironment } from "./application/library/native-sync/assets.ts";
import type { ProjectSyncService } from "./application/library/native-sync/project-sync.ts";
import { NativeSyncService } from "./application/library/native-sync/service.ts";
import { LibraryPluginService } from "./application/library/plugins.ts";
import { SkillStoreService } from "./application/library/skill-store.ts";
import { SkillsSourceService } from "./application/library/skills-source.ts";
import { NotificationService, type RecordNotificationInput } from "./application/notifications.ts";
import type { GitCloneRunner, WorkspaceDirectory } from "./application/ports.ts";
import { Scheduler, type SchedulerOptions } from "./application/scheduling/scheduler.ts";
import { SpecService } from "./application/spec/service.ts";
import { UsageAnalyticsService } from "./application/usage.ts";
import { WorktreeService } from "./application/worktree.ts";
import { WorktreeDiscoveryService } from "./application/worktree-discovery.ts";
import { Auth, loadToken } from "./auth.ts";
import { BrowserCoordinator } from "./browser/coordinator.ts";
import type { BrowserDriver } from "./browser/driver.ts";
import { ComputerCoordinator } from "./computer/coordinator.ts";
import { PersistentIpcClient } from "./computer/ipc-client.ts";
import { MediaBroker } from "./computer/media-broker.ts";
import { type HostConfig, type ResolvedHostConfig, resolveHostConfig } from "./config.ts";
import { CloudAccountService } from "./connections/cloud-account.ts";
import { DeviceAccess } from "./connections/devices.ts";
import { createHostIdentity } from "./connections/identity.ts";
import { PeerHostManager, type PeerHostManagerOptions } from "./connections/peers.ts";
import { buildRedactedNotificationCopy, PushNotificationService } from "./connections/push.ts";
import { RemoteAccessService, type RemoteAccessServiceOptions } from "./connections/remote-access.ts";
import { workspaceInRepoFamily } from "./connections/scope.ts";
import { HostExtensions } from "./extensions/registry.ts";
import {
  type CliInstallServiceOptions,
  inspectCliInstallStatus,
  installCliToPath,
  isSourceDevCliEntry,
  reconcileManagedCliShims,
  uninstallCliFromPath,
} from "./runtime/cli-install.ts";
import { EventLoopMonitor } from "./runtime/event-loop.ts";
import { watchLinkedInstructions } from "./runtime/linked-instructions.ts";
import { RuntimeManager, type RuntimeManagerOptions } from "./runtime/manager.ts";
import { type MemoryPressureLevel, probeMemoryPressure } from "./runtime/memory-pressure.ts";
import { formatHostError, HostHealthRegistry } from "./runtime/resilience.ts";
import { type ProcessIdentityRef, ResourceTelemetryCollector } from "./runtime/resource-telemetry.ts";
import { SecretVault } from "./security/vault.ts";
import { AttachmentStore } from "./storage/attachments.ts";
import { compactLegacyToolItemsBatch } from "./storage/compaction.ts";
import {
  countPendingAgents,
  type MigrationProgressEvent,
  openDb,
  repairFtsIndexIfCorrupt,
  runFtsAndVacuumMaintenance,
} from "./storage/db.ts";
import { DocumentExtractor } from "./storage/document-extractor.ts";
import { GenuiStore } from "./storage/genui.ts";
import { pruneAgedPreMigrationBackups } from "./storage/migrations.ts";
import { queryReadOnlySqlite } from "./storage/readonly-sqlite.ts";
import { Repo } from "./storage/repo.ts";
import { SchedulingRepo } from "./storage/scheduling.ts";
import { ToolOutputStore } from "./storage/tool-outputs.ts";
import { runMaintenanceCheckpoint, startWalCheckpoints } from "./storage/wal-checkpoints.ts";
import { studioRuntime } from "./studio/runtime.ts";
import { CachedFetcher } from "./util/cached-fetcher.ts";
import { ensureHostCliShim, resolveCliEntry } from "./util/cli-shim.ts";
import { newId } from "./util/ids.ts";
import { LocalVoiceManager, type VoiceExecFileFn } from "./voice/stt-manager.ts";
import type { EdgeSynthesizeFn } from "./voice/tts-service.ts";
import { invalidateChangesCache } from "./workspace/changes-cache.ts";
import { CheckpointService } from "./workspace/checkpoints.ts";
import {
  createWorkspaceMetadataCache,
  readWorkspaceDetails,
  resolveWorkspaceDirectory,
} from "./workspace/directory.ts";
import { GitCloneTracker, runGitClone } from "./workspace/git-clone.ts";
import { hostGitLimiter } from "./workspace/git-limiter.ts";
import { GitHubAvatarService } from "./workspace/github-avatar.ts";
import { createProxyAwareFetch } from "./workspace/proxy-fetch.ts";
import { WorkspaceServiceProxy } from "./workspace/service-proxy.ts";
import { type ResolveHostFn, SiteIconService } from "./workspace/site-icon.ts";
import { TerminalWsGateway } from "./workspace/terminal-ws.ts";
import { Terminals } from "./workspace/terminals.ts";
import { WorkspaceChangesWatcher } from "./workspace/watcher.ts";
import { probeGhCli, readGitWorktreesFast, readWorktreesDirFingerprint } from "./workspace/worktree.ts";

export const HOST_VERSION = process.env.RAMULUS_RELEASE_VERSION ?? "0.0.1";
const EVENTS_KEPT = 20_000;
const RECEIPTS_KEPT = 10_000;
const AUDIT_EVENTS_KEPT = 10_000;

interface WorkspaceScopeEntry {
  id: string;
  hostId: string;
  projectId: string;
  path: string;
  gitCommonDir: string | null;
}

interface HostScopeCache {
  workspace(id: string): WorkspaceScopeEntry | null;
  agentWorkspaceId(agentId: string): string | null;
  projectWorkspaces(projectId: string): WorkspaceScopeEntry[];
  noteWorkspace(ws: Workspace): void;
  removeWorkspace(workspaceId: string): void;
  removeProject(projectId: string): void;
  noteAgent(agent: Agent): void;
  clear(): void;
}

interface HostCaches {
  workspaceTree: CachedFetcher<string, { tree: WorkspaceTree; etag: string }>;
  nativeSessions: CachedFetcher<string, NativeSessionSummary[]>;
  workspaceMutationEpoch(path: string): number;
  invalidateWorkspace(path?: string): void;
}

export interface HostInstance {
  config: ResolvedHostConfig;
  health: HostHealthRegistry;
  hostId: string;
  hostName: string;
  companionsDir: string;
  companion: CompanionHostService;
  cliShimDir: string;
  cliVersion: string;
  cliInstallOptions(): CliInstallServiceOptions;
  getCliInstallStatus(fresh?: boolean): ReturnType<typeof inspectCliInstallStatus>;
  installCliToPath(input?: Parameters<typeof installCliToPath>[1]): ReturnType<typeof installCliToPath>;
  uninstallCliFromPath(): ReturnType<typeof uninstallCliFromPath>;
  runtimeManager: RuntimeManager;
  identity: ReturnType<typeof createHostIdentity>;
  devices: DeviceAccess;
  remoteAccess: RemoteAccessService;
  cloudAccount: CloudAccountService;
  push: PushNotificationService;
  notifications: NotificationService;
  continuity: ContinuityService;
  agentAccess: AgentAccessService;
  scopeCache: HostScopeCache;
  caches: HostCaches;
  workspaceWatcher: WorkspaceChangesWatcher;
  profileCatalog: ProfileCatalog;
  libraryCatalog: LibraryCatalogService;
  skillStore: SkillStoreService;
  projectSync: ProjectSyncService;
  libraryPlugins: LibraryPluginService;
  nativeSync: NativeSyncService;
  mcpOAuth: McpOAuthService;
  mcpHealth: McpHealthService;
  mcpRouter: McpRouterService;
  mcpMarket: McpMarketService;
  composio: ComposioService;
  skillsSource: SkillsSourceService;
  voice: LocalVoiceManager;
  usage: UsageAnalyticsService;
  dataPortability: DataPortabilityService;
  onLibraryChanged: () => void;
  onLibrarySkillSaved: (entryId: string) => void;
  onLibrarySkillRemoved: (entry: import("@ramulus/core").LibraryEntry, putBack: boolean) => void;
  worktrees: WorktreeService;
  gitClones: GitCloneTracker;
  worktreeDiscovery: WorktreeDiscoveryService;
  peers: PeerHostManager;
  orchestration: OrchestrationService;
  setBoundPort(port: number): void;
  setAgentSocketPath(path: string | null): void;
  setRelayRoute(route: Extract<HostRoute, { kind: "relay" }> | null): void;
  setRelayRoutes?(routes: readonly Extract<HostRoute, { kind: "relay" }>[]): void;
  resolveWorkspaceDirectory: WorkspaceDirectory;
  closeWorkspaceTerminals: (workspaceId: string) => void;
  closeWorkspaceRuntimeSessions: (
    workspaceId: string,
    preDeleted?: { browsers?: readonly BrowserSession[]; computers?: readonly ComputerSession[] },
  ) => void;
  closeAgentRuntimeSessions: (agentId: string) => void;
  repo: Repo;
  attachments: AttachmentStore;
  genui: GenuiStore;
  checkpoints: CheckpointService;
  toolOutputs: ToolOutputStore;
  githubAvatars: GitHubAvatarService;
  siteIcons: SiteIconService;
  vault: SecretVault;
  profiles: ProfileService;
  accountPools: AccountPoolService;
  profileDiscovery: ProfileDiscoveryService;
  profileImport: ProfileImportService;
  authResolver: AuthResolver;
  authService: AgentAuthService;
  executors: Executors;
  customAgents: CustomAgentsService;
  slashCommands: SlashCommandCatalogService;
  agentSoftware: AgentSoftware | null;
  extensions: HostExtensions;
  externalAuth?: HostExternalAuthHook | undefined;
  policyProvider?: HostPolicyProvider | undefined;
  auditSink?: HostAuditSink | undefined;
  computerIpc: PersistentIpcClient;
  computer: ComputerCoordinator;
  browser: BrowserCoordinator;
  mediaBroker: MediaBroker;
  runtime: AgentRuntime;
  autoResume: AutoResumeCoordinator;
  specs: SpecService;
  history: HistoryService;
  scheduler: Scheduler;
  terminals: Terminals;
  waitForPtyHolderReady(): Promise<PtyHolderStatus>;
  agentHolder: AgentHolderClient | null;
  waitForAgentHolderReady(): Promise<AgentHolderStatus>;
  agentHolderStatus(): AgentHolderStatus;
  agentHolderDoctorCheck(): DoctorCheckItem;
  commandOutputs: CommandOutputHub;
  serviceProxy: WorkspaceServiceProxy;
  terminalWs: TerminalWsGateway;
  eventLoopMonitor: EventLoopMonitor;
  resourceTelemetry: ResourceTelemetryCollector;
  auth: Auth;
  token: string;
  snapshot(
    reportProjection?: "latest" | "all",
    options?: {
      archivedLimit?: number;
      deferHeavy?: boolean;
      onlyDeferred?: "operator" | "scoped";
      notificationsLimit?: number;
    },
  ): Snapshot;
  observeLocalActivity(): {
    activeAgents: number;
    pendingAgents: number;
    busyJobs: number;
    activeTerminals: number;
    activeBrowsers: number;
    activeComputers: number;
    nextScheduleAt: number | null;
    activeAgentSummaries: { id: string; title: string; executor: string; state: "running" | "waiting" | "pending" }[];
  };
  /** Conversation items for an Agent, including streaming progress. */
  runtimeItems(agentId: string): Item[];
  runtimeItemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  runtimeItem(agentId: string, itemId: string): Item | null;
  runtimeLiveItems(agentId: string): Item[];
  close(): Promise<void>;
}

export interface HostOptions {
  loginSessionId?: string | undefined;
  adapters: AgentAdapter[];
  /** Environment for Vault, ProfileService, AuthService, and built-in engine. */
  env?: NodeJS.ProcessEnv;
  /** Override OS home directory scanned/written by NativeSyncService (defaults to env.HOME or os.homedir()). */
  nativeSyncHome?: string;
  /** Override target directory for operator CLI PATH installation (defaults to `~/.local/bin`). */
  cliInstallDir?: string;
  /** Optional pre-built Managed Runtime Manager (or custom options for deterministic tests). */
  runtimeManager?: RuntimeManager;
  runtimeManagerOptions?: Omit<RuntimeManagerOptions, "runtimesDir" | "env">;
  runtime?: RuntimeOptions;
  /** Optional overrides for Host-authoritative disconnect/restart auto-resume (e.g. deterministic tests). */
  autoResume?: AutoResumeOverrides;
  agentSoftware?: AgentSoftwareOptions;
  computerExtensions?:
    | readonly ComputerExtension[]
    | ((deps: { ipcClient: PersistentIpcClient }) => readonly ComputerExtension[]);
  computerIpc?: PersistentIpcClient;
  /** Optional resolved control socket path for the native `ramulus-computer` daemon. */
  computerSocketPath?: string | null;
  /** Optional resolved media socket path for the native `ramulus-computer` daemon. */
  computerMediaSocketPath?: string | null;
  /** Optional callback to start/ensure the local `ramulus-computer` daemon on demand. */
  ensureComputerDaemon?: (signal?: AbortSignal) => Promise<boolean>;
  /** Optional custom Browser drivers for deterministic tests. */
  browserDrivers?: {
    desktopBridge?: BrowserDriver | null;
    headlessDriver?: BrowserDriver | null;
  };
  /** Optional custom fetch for GitHub avatar resolution (used in deterministic tests). */
  githubAvatarFetch?: typeof fetch;
  /** Optional custom fetch / DNS resolver for site icon resolution (used in deterministic tests). */
  siteIconFetch?: typeof fetch;
  siteIconResolveHost?: ResolveHostFn;
  /** Skip the initial executor probe (tests drive it explicitly). */
  probeOnStart?: boolean;
  instanceId?: string;
  expectedHostId?: string;
  routes?: readonly HostRoute[];
  scheduling?: SchedulerOptions;
  /** Optional configuration for opt-in zero-process local native CLI usage scanning (`source=all|native`). */
  nativeUsage?: { enabled?: boolean; roots?: readonly NativeUsageRootTarget[] };
  /** Optional overrides for RemoteAccessService probes in tests. */
  remoteAccess?: Pick<
    RemoteAccessServiceOptions,
    "detectTailscale" | "execTailscale" | "listLanIps" | "provisionFetch"
  >;
  /** Optional custom fetch for redacted push gateway delivery (used in deterministic tests). */
  pushFetch?: typeof fetch;
  /** Optional persistent PTY Execution Holder configuration. */
  ptyHolder?: {
    mode?: PtyHolderConfiguredMode;
    serviceDir?: string;
    entryPath?: string;
    tmpRoot?: string;
    idleExitMs?: number;
  };
  /** Optional Phase 2 persistent Agent Process Relay Holder configuration. */
  agentHolder?: {
    mode?: AgentHolderConfiguredMode;
    serviceDir?: string;
    entryPath?: string;
    tmpRoot?: string;
    idleExitMs?: number;
  };
  /** Optional custom fetch for optional Ramulus Cloud Control Plane calls (used in deterministic tests). */
  cloudAccountFetch?: typeof fetch;
  /** Optional custom RouteFetch for PeerHostManager (used in deterministic cross-Host tests). */
  peerRouteFetch?: PeerHostManagerOptions["routeFetch"];
  /** Optional custom fetch/exec/TTS hooks for local voice tests. */
  voiceFetch?: typeof fetch;
  voiceExecFile?: VoiceExecFileFn;
  voiceEdgeSynthesize?: EdgeSynthesizeFn;
  voiceExtractArchive?: (archivePath: string, destDir: string) => Promise<void>;
  voiceAutoInstallRuntime?: boolean;
  /** Optional custom fetch for scheduled WebDAV backup tests. */
  backupFetch?: typeof fetch;
  /** Optional ACP Registry URL / fetch overrides for deterministic tests. */
  acpRegistryUrl?: string;
  acpRegistryFetch?: typeof fetch;
  /** Optional progress callback invoked when `openDb` runs automatic SQLite schema migrations. */
  onDbMigrationProgress?: (event: MigrationProgressEvent) => void;
  onUpgradeValidated?: (settle: () => void) => void;
  /** Optional shared Host health & resilience telemetry registry (e.g. shared with main.ts process guards). */
  health?: HostHealthRegistry;
  /** Optional override directory for pre-migration SQLite rolling backups. */
  dbBackupDir?: string;
  /** Explicitly enable/disable silent startup reconciliation of already-managed global CLI shims. */
  autoReconcileCli?: boolean;
  allowInsecureLocalAcpRegistry?: boolean;
  /** Optional enterprise/managed external request authentication SPI hook (default undefined in OSS). */
  externalAuth?: HostExternalAuthHook;
  /** Optional enterprise/managed Host policy baseline SPI hook (default undefined in OSS). */
  policyProvider?: HostPolicyProvider;
  /** Optional enterprise/managed non-blocking audit sink SPI hook (default undefined in OSS). */
  auditSink?: HostAuditSink;
}

/** The default personal Project and its personal space exist from the first start. */
function ensurePersonal(repo: Repo, config: HostConfig, hostId: string) {
  const existing = repo.projects().find((p) => p.personal);
  const workspace = existing && repo.workspaces().find((w) => w.projectId === existing.id && w.role === "home");
  const path = workspace?.path ?? config.personalDir;
  try {
    mkdirSync(path, { recursive: true });
  } catch (err) {
    console.error("[host] personal workspace directory unavailable:", err);
  }
  if (existing) return;
  const now = Date.now();
  const project = { id: newId("p"), name: "Personal", personal: true, createdAt: now };
  repo.write(() => {
    repo.saveProject(project);
    repo.saveWorkspace({
      id: newId("w"),
      projectId: project.id,
      hostId,
      name: "Personal Space",
      path,
      branch: null,
      primary: false,
      worktree: false,
      role: "home",
      unavailable: null,
      archived: false,
      createdAt: now,
    });
  });
}

function resolveEffectiveMcpServer(server: LibraryMcp): LibraryMcp {
  if (server.transport === "stdio") {
    if (!server.localOverride) return server;
    return {
      ...server,
      command: server.localOverride.command,
      args: server.localOverride.args,
      env: server.localOverride.env ?? server.env,
    };
  }
  const activeAcct = server.activeHeaderAccountId
    ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
    : undefined;
  if (!activeAcct) return server;
  return {
    ...server,
    headers: activeAcct.headers.length > 0 ? activeAcct.headers : server.headers,
    bearerTokenEnv: activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv,
    bearerCredentialId:
      activeAcct.bearerCredentialId !== undefined ? activeAcct.bearerCredentialId : server.bearerCredentialId,
  };
}

export function createHost(rawConfig: HostConfig, options: HostOptions): HostInstance {
  const config = resolveHostConfig(rawConfig);
  const env = options.env ?? options.agentSoftware?.env ?? process.env;
  const health =
    options.health ?? new HostHealthRegistry({ ...(options.runtime?.now ? { now: options.runtime.now } : {}) });
  let boundPort = config.port;
  let agentSocketPath: string | null = null;

  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(config.dataDir, "host.db");
  const db = openDb(dbPath, {
    env,
    ...(options.expectedHostId ? { expectedHostId: options.expectedHostId } : {}),
    ...(options.onUpgradeValidated ? { onUpgradeValidated: options.onUpgradeValidated } : {}),
    ...(options.onDbMigrationProgress ? { onMigrationProgress: options.onDbMigrationProgress } : {}),
    ...(options.dbBackupDir ? { backupDir: options.dbBackupDir } : {}),
  });
  const reportCorruptRow = (table: string, detail: string) => {
    health.record({
      subsystem: "storage",
      code: `corrupt_row_${table}`,
      severity: "warn",
      repaired: false,
      detail: `Skipped corrupt JSON row in ${table}: ${detail}`,
    });
  };
  const identity = createHostIdentity(db, options.instanceId);
  const { hostId, dataEpoch, instanceId } = identity.identity;
  if (options.expectedHostId && options.expectedHostId !== hostId) {
    db.close();
    throw new Error("Host identity does not match the reviewed local service");
  }
  const workspaceMetaCache = createWorkspaceMetadataCache(15_000, options.runtime?.now, 1_500);
  const repo = new Repo(db, workspaceMetaCache.read, reportCorruptRow, workspaceMetaCache.invalidate);
  repo.migrateLegacyPermissionSettings();

  // O(1) RAM scope cache for SSE event filtering & cache invalidation without SQLite/.git I/O.
  const workspacesById = new Map<string, WorkspaceScopeEntry>();
  const agentWorkspaceById = new Map<string, string>();
  let workspacesHydrated = false;
  const noteWorkspace = (ws: Workspace) => {
    workspacesById.set(ws.id, {
      id: ws.id,
      hostId: ws.hostId,
      projectId: ws.projectId,
      path: ws.path,
      gitCommonDir: ws.git?.gitCommonDir ?? null,
    });
  };
  const hydrateWorkspaces = () => {
    if (workspacesHydrated) return;
    workspacesHydrated = true;
    for (const ws of repo.workspaces()) noteWorkspace(ws);
  };
  const scopeCache: HostScopeCache = {
    workspace(id) {
      const cached = workspacesById.get(id);
      if (cached) return cached;
      const ws = repo.workspace(id);
      if (!ws) return null;
      noteWorkspace(ws);
      return workspacesById.get(id) ?? null;
    },
    agentWorkspaceId(agentId) {
      const cached = agentWorkspaceById.get(agentId);
      if (cached !== undefined) return cached;
      const agent = repo.agent(agentId);
      if (!agent) return null;
      agentWorkspaceById.set(agent.id, agent.workspaceId);
      return agent.workspaceId;
    },
    projectWorkspaces(projectId) {
      hydrateWorkspaces();
      const out: WorkspaceScopeEntry[] = [];
      for (const ws of workspacesById.values()) {
        if (ws.projectId === projectId) out.push(ws);
      }
      return out;
    },
    noteWorkspace,
    removeWorkspace(workspaceId) {
      workspacesById.delete(workspaceId);
      for (const [agentId, wsId] of agentWorkspaceById) {
        if (wsId === workspaceId) agentWorkspaceById.delete(agentId);
      }
    },
    removeProject(projectId) {
      for (const [wsId, entry] of workspacesById) {
        if (entry.projectId === projectId) scopeCache.removeWorkspace(wsId);
      }
    },
    noteAgent(agent) {
      if (agentWorkspaceById.size > 5_000 && !agentWorkspaceById.has(agent.id)) {
        const oldest = agentWorkspaceById.keys().next().value;
        if (oldest !== undefined) agentWorkspaceById.delete(oldest);
      }
      agentWorkspaceById.set(agent.id, agent.workspaceId);
    },
    clear() {
      workspacesById.clear();
      agentWorkspaceById.clear();
      workspacesHydrated = false;
    },
  };

  const workspaceTreeCache = new CachedFetcher<string, { tree: WorkspaceTree; etag: string }>({
    ttlMs: 3_000,
    maxEntries: 64,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const nativeSessionsCache = new CachedFetcher<string, NativeSessionSummary[]>({
    ttlMs: 15_000,
    maxEntries: 128,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  let globalWorkspaceEpoch = 0;
  const workspaceEpochs = new Map<string, number>();
  let worktreesRef: WorktreeService | null = null;
  let worktreeDiscoveryRef: WorktreeDiscoveryService | null = null;
  const invalidateWorkspaceCaches = (workspacePath?: string) => {
    if (!workspacePath) {
      globalWorkspaceEpoch += 1;
      workspaceEpochs.clear();
      workspaceMetaCache.invalidateAll();
      workspaceTreeCache.clear();
      worktreesRef?.invalidateTelemetry();
      return;
    }
    const normalized = resolve(workspacePath);
    if (workspaceEpochs.size >= 256 && !workspaceEpochs.has(normalized)) {
      globalWorkspaceEpoch += 1;
      workspaceEpochs.clear();
    }
    workspaceEpochs.set(normalized, (workspaceEpochs.get(normalized) ?? globalWorkspaceEpoch) + 1);
    workspaceMetaCache.invalidate(workspacePath);
    if (normalized !== workspacePath) workspaceMetaCache.invalidate(normalized);
    workspaceTreeCache.invalidatePrefix(`${workspacePath}\0`);
    workspaceTreeCache.invalidatePrefix(`${normalized}\0`);
    worktreesRef?.invalidateTelemetry();
  };
  const caches: HostCaches = {
    workspaceTree: workspaceTreeCache,
    nativeSessions: nativeSessionsCache,
    workspaceMutationEpoch(path) {
      return workspaceEpochs.get(resolve(path)) ?? globalWorkspaceEpoch;
    },
    invalidateWorkspace: invalidateWorkspaceCaches,
  };

  let slashCommandsRef: SlashCommandCatalogService | null = null;
  let runtimeRef: AgentRuntime | null = null;
  const lastExecutorSlashFingerprint = new Map<string, string>();
  const lastExecutorAuthFingerprint = new Map<string, string>();
  let mcpHealthRef: McpHealthService | null = null;
  const workspaceWatcher = new WorkspaceChangesWatcher({
    resolveWorkspace: (workspaceId) => repo.workspace(workspaceId),
    onDirty: (workspaceId, workspacePath, reason, paths, fileSizes) => {
      invalidateWorkspaceCaches(workspacePath);
      invalidateChangesCache(workspacePath);
      repo.delta({
        type: "workspace.changes.dirty",
        workspaceId,
        reason,
        ...(paths !== undefined ? { paths } : {}),
        ...(fileSizes ? { fileSizes } : {}),
        at: Date.now(),
      });
    },
  });
  const eventLoopMonitor = new EventLoopMonitor();
  const unsubscribeCacheSync = repo.subscribe((ev) => {
    switch (ev.type) {
      case "companion.turn.upserted":
      case "run.upserted":
        eventLoopMonitor.noteActivity();
        break;
      case "workspace.upserted":
        scopeCache.noteWorkspace(ev.workspace);
        if (ev.workspace.archived || ev.workspace.unavailable) {
          workspaceWatcher.dropWorkspace(ev.workspace.id);
        }
        worktreeDiscoveryRef?.onTopologyMutated({
          projectIds: [ev.workspace.projectId],
          repoKey: ev.workspace.git?.repoKey ?? null,
        });
        break;
      case "workspace.deleted": {
        const cachedWs = scopeCache.workspace(ev.workspaceId);
        workspaceWatcher.dropWorkspace(ev.workspaceId);
        scopeCache.removeWorkspace(ev.workspaceId);
        if (cachedWs) {
          invalidateWorkspaceCaches(cachedWs.path);
          workspaceEpochs.delete(resolve(cachedWs.path));
          invalidateChangesCache(cachedWs.path);
        }
        slashCommandsRef?.invalidateWorkspace();
        worktreeDiscoveryRef?.onTopologyMutated({
          ...(cachedWs ? { projectIds: [cachedWs.projectId] } : {}),
        });
        break;
      }
      case "project.deleted":
        scopeCache.removeProject(ev.projectId);
        slashCommandsRef?.invalidateWorkspace();
        worktreeDiscoveryRef?.onTopologyMutated();
        break;
      case "agent.upserted":
        if (ev.agent.state === "running") eventLoopMonitor.noteActivity();
        scopeCache.noteAgent(ev.agent);
        if (ev.agent.archived) slashCommandsRef?.forgetAgent(ev.agent.id);
        break;
      case "executors.updated": {
        nativeSessionsCache.clear();
        // Invalidate slash-command probes on status/version/binary change, and recycle idle sessions on auth/account/gateway change.
        for (const info of ev.executors) {
          const fp = `${info.readiness.status}\0${info.readiness.version ?? ""}\0${info.readiness.binary ?? ""}`;
          const prev = lastExecutorSlashFingerprint.get(info.id);
          if (prev !== undefined && prev !== fp) {
            slashCommandsRef?.invalidateExecutor(info.id);
          }
          lastExecutorSlashFingerprint.set(info.id, fp);

          const activeAcct = info.auth?.accounts.find((a) => a.isActive) ?? info.auth?.accounts[0] ?? null;
          const authFp = [
            info.auth?.state ?? "",
            info.auth?.activeAccountId ?? "",
            activeAcct?.id ?? "",
            activeAcct?.endpoint ?? "",
            activeAcct?.source ?? "",
            info.environment?.detectedGateway ?? "",
          ].join("\0");
          const prevAuthFp = lastExecutorAuthFingerprint.get(info.id);
          if (prevAuthFp !== undefined && prevAuthFp !== authFp) {
            runtimeRef?.invalidateIdleSessionsForExecutor(info.id);
          }
          lastExecutorAuthFingerprint.set(info.id, authFp);
        }
        break;
      }
      case "library.upserted":
        // Hook and instruction edits do not affect native slash commands.
        if (ev.entry.resource.kind !== "hook" && ev.entry.resource.kind !== "instruction") {
          slashCommandsRef?.invalidateWorkspace();
        }
        mcpHealthRef?.invalidate();
        break;
      case "library.removed":
        slashCommandsRef?.invalidateWorkspace();
        mcpHealthRef?.invalidate();
        break;
      case "profiles.updated":
      case "bindings.updated":
      case "pools.updated":
      case "vault.updated":
        slashCommandsRef?.invalidateWorkspace();
        mcpHealthRef?.invalidate();
        runtimeRef?.invalidateAllIdleSessions();
        break;
      case "worktreeOp.upserted":
        invalidateWorkspaceCaches(ev.operation.targetPath);
        if (ev.operation.sourceWorkspaceId) {
          const src = scopeCache.workspace(ev.operation.sourceWorkspaceId);
          if (src) invalidateWorkspaceCaches(src.path);
        }
        if (ev.operation.workspaceId) {
          const target = scopeCache.workspace(ev.operation.workspaceId);
          if (target) invalidateWorkspaceCaches(target.path);
        }
        break;
      case "item.upserted": {
        const item = ev.item;
        if (
          item.kind === "tool_call" &&
          item.status !== "running" &&
          (item.toolKind === "edit" ||
            item.toolKind === "write" ||
            item.toolKind === "execute" ||
            item.diffs.length > 0)
        ) {
          const wsId = scopeCache.agentWorkspaceId(item.agentId);
          const ws = wsId ? scopeCache.workspace(wsId) : null;
          if (ws) {
            // File edits/writes only change working-tree diffs, never `.git/HEAD` or sibling worktree topology.
            // Reserve git metadata invalidation for shell `execute` calls that may run git branch/worktree commands.
            if (item.toolKind === "execute") {
              invalidateWorkspaceCaches(ws.path);
            }
            invalidateChangesCache(ws.path);
            worktreesRef?.invalidateTelemetry();
          }
        }
        break;
      }
    }
  });
  const runtimeManager =
    options.runtimeManager ??
    new RuntimeManager({
      runtimesDir: config.runtimesDir,
      env,
      ...(options.runtime?.now ? { now: options.runtime.now } : {}),
      ...options.runtimeManagerOptions,
    });
  const getRuntimeEnv = () => runtimeManager.resolveEnv(env);
  const voice = new LocalVoiceManager({
    repo,
    modelsDir: join(config.modelsDir, "stt"),
    getEnv: getRuntimeEnv,
    ...(options.voiceFetch ? { fetchFn: options.voiceFetch } : {}),
    ...(options.voiceExecFile ? { execFileFn: options.voiceExecFile } : {}),
    ...(options.voiceEdgeSynthesize ? { edgeSynthesizeFn: options.voiceEdgeSynthesize } : {}),
    ...(options.voiceExtractArchive ? { extractArchiveFn: options.voiceExtractArchive } : {}),
    ...(options.voiceAutoInstallRuntime !== undefined ? { autoInstallRuntime: options.voiceAutoInstallRuntime } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const documentExtractor = new DocumentExtractor(db, {
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    transcribeAudio: async (audio) => {
      try {
        const result = await voice.transcribeAudio({
          bytes: audio.bytes,
          mime: audio.mime,
          fileName: audio.name,
        });
        return result.text || null;
      } catch {
        return null;
      }
    },
  });
  const attachments = new AttachmentStore(db, config.dataDir, options.runtime?.now, documentExtractor);
  const genui = new GenuiStore(db, config.dataDir, options.runtime?.now);
  const checkpoints = new CheckpointService(db, config.dataDir, options.runtime?.now);
  const githubAvatars = new GitHubAvatarService({
    dataDir: config.dataDir,
    getEnv: getRuntimeEnv,
    ...(options.githubAvatarFetch ? { fetch: options.githubAvatarFetch } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const siteIcons = new SiteIconService({
    dataDir: config.dataDir,
    ...(options.siteIconFetch ? { fetch: options.siteIconFetch } : {}),
    ...(options.siteIconResolveHost ? { resolveHost: options.siteIconResolveHost } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const toolOutputs = new ToolOutputStore(config.dataDir);
  const token = loadToken(config.dataDir);
  const auth = new Auth(token, db, identity.identity);
  const vault = new SecretVault(config.dataDir, hostId, repo, env);
  const authResolver = new AuthResolver(repo, vault);
  const runtimeEnv = getRuntimeEnv();
  const distribution = config.distribution ?? resolveRamulusDistribution(runtimeEnv);
  let cliShimDir = join(config.dataDir, "bin");
  health.runIsolated("startup", "cli_shim", () => {
    cliShimDir = ensureHostCliShim(config.dataDir, { env: runtimeEnv, distribution });
  });
  const cliShimPath = join(cliShimDir, `${ramulusCliName(distribution)}${process.platform === "win32" ? ".cmd" : ""}`);

  // Built-in `@ramulus/engine` harness is currently disconnected from product surfaces;
  // Host wires only external Agent adapters (and dynamically registered Custom ACP Agents).
  const allAdapters: AgentAdapter[] = sortByExecutorOrder([...options.adapters]);

  const resolvedComputerSocket = options.computerSocketPath ?? (env.RAMULUS_COMPUTER_SOCKET?.trim() || null);
  const resolvedComputerMediaSocket =
    options.computerMediaSocketPath ?? (env.RAMULUS_COMPUTER_MEDIA_SOCKET?.trim() || null);
  const shouldAutoConnectComputer = Boolean(
    resolvedComputerSocket && (process.platform === "win32" || existsSync(resolvedComputerSocket)),
  );
  const computerIpc =
    options.computerIpc ??
    new PersistentIpcClient({
      socketPath: resolvedComputerSocket,
      ...(resolvedComputerMediaSocket ? { mediaSocketPath: resolvedComputerMediaSocket } : {}),
      getSettings: () => repo.computerSettings(),
      autoConnect: shouldAutoConnectComputer,
    });
  const resolvedComputerExtensions =
    typeof options.computerExtensions === "function"
      ? options.computerExtensions({ ipcClient: computerIpc })
      : (options.computerExtensions ?? []);
  const extensions = new HostExtensions([
    ...allAdapters.map((adapter) => agentExtension(adapter, HOST_VERSION)),
    ...resolvedComputerExtensions,
  ]);

  const initialDirectRoutes = [...(options.routes ?? [])];
  let dynamicDirectRoutes: HostRoute[] = [];
  let relayRoutes: Extract<HostRoute, { kind: "relay" }>[] = [];
  const effectiveDirectRoutes = (): HostRoute[] => {
    const dynamicKinds = new Set(dynamicDirectRoutes.map((route) => route.kind));
    const merged: HostRoute[] = [];
    const seen = new Set<string>();
    const push = (route: HostRoute) => {
      const key = `${route.kind}\0${route.origin}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(route);
    };
    for (const route of initialDirectRoutes) {
      if (!dynamicKinds.has(route.kind)) push(route);
    }
    for (const route of dynamicDirectRoutes) push(route);
    return merged;
  };
  let cloudAccountRef: CloudAccountService | null = null;
  const remoteAccess = new RemoteAccessService({
    db,
    dataDir: config.dataDir,
    hostId,
    hostName: config.hostName,
    hostVersion: HOST_VERSION,
    listenHost: config.host,
    port: boundPort,
    env,
    isProRelayEntitled: () => cloudAccountRef?.isProRelayEntitled() ?? false,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    ...(options.remoteAccess ?? {}),
    onNatTraversalChanged: (enabled) => peers.setNatTraversal(enabled),
    onPeerNetworkChange: () => peers.notifyNetworkChange(),
    onRoutesChanged: (routes) => {
      dynamicDirectRoutes = [...routes];
      cloudAccountRef?.notifyRoutesChanged();
    },
  });
  dynamicDirectRoutes = remoteAccess.effectiveDirectRoutes();
  const effectiveAllRoutes = (): HostRoute[] => {
    const direct = effectiveDirectRoutes();
    return relayRoutes.length ? [...direct, ...relayRoutes] : direct;
  };
  const devices = new DeviceAccess(db, identity.identity, config.hostName, effectiveAllRoutes);
  const cloudAccount = new CloudAccountService({
    db,
    vault,
    identity,
    hostName: config.hostName,
    hostVersion: HOST_VERSION,
    getRoutes: effectiveAllRoutes,
    getRelayEdge: () => remoteAccess.getRelayStatus().edgeRegion ?? null,
    onEntitlementsChanged: () => remoteAccess.refreshRelayForEntitlements(),
    getTelemetry: () => {
      try {
        const activeRow = db
          .stmt<[], { n: number }>(
            "SELECT COUNT(*) AS n FROM agents WHERE archived = 0 AND state IN ('running', 'waiting', 'pending')",
          )
          .get();
        return {
          activeAgentCount: Number(activeRow?.n ?? 0),
          pendingApprovalCount: countPendingAgents(db),
        };
      } catch {
        return { activeAgentCount: 0, pendingApprovalCount: 0 };
      }
    },
    env,
    ...(options.cloudAccountFetch ? { fetch: options.cloudAccountFetch } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  cloudAccountRef = cloudAccount;
  const notifications = new NotificationService({
    repo,
    hostId,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const push = new PushNotificationService({
    db,
    devices,
    getPushGatewayUrl: () => remoteAccess.effectivePushGatewayUrl(),
    getGatewayAuthToken: () => env.RAMULUS_PUSH_GATEWAY_TOKEN?.trim() || null,
    resolveAgentWorkspaceId: (agentId) => scopeCache.agentWorkspaceId(agentId),
    canViewWorkspace: (grant, workspaceId) => {
      const ws = scopeCache.workspace(workspaceId);
      return (
        !!ws &&
        ws.hostId === hostId &&
        (grant.scope === "full" || grant.scope === "all_workspaces" || grant.workspaceIds.includes(workspaceId))
      );
    },
    isBrowserSessionActive: (sessionHash) => auth.checkSessionHash(sessionHash),
    getUnreadBadgeCount: () => notifications.badgeCounts().unreadCount,
    // Notification DND, quiet hours, and locale are strictly per-device (`device_push_tokens`).
    ...(options.pushFetch ? { fetch: options.pushFetch } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const publishNotification = (
    input: RecordNotificationInput,
    opts?: { hasChoices?: boolean | undefined; skipCloudPush?: boolean | undefined },
  ) => {
    const saved = notifications.record(input);
    health.runIsolatedAsync("push", "dispatch_notification", () =>
      push.dispatchNotification(saved, { hasChoices: opts?.hasChoices }),
    );
    if (!opts?.skipCloudPush && saved.kind !== "host.alert") {
      const cloudKind: "approval_needed" | "question" | "turn_done" =
        saved.kind === "agent.approval"
          ? "approval_needed"
          : saved.kind === "agent.question" || (saved.kind === "companion.message" && opts?.hasChoices)
            ? "question"
            : "turn_done";
      const redacted = buildRedactedNotificationCopy(saved.kind, { hasChoices: opts?.hasChoices });
      health.runIsolatedAsync("cloud-push", `dispatch_${cloudKind}`, () =>
        cloudAccount.dispatchPushNotification({
          kind: cloudKind,
          title: redacted.title,
          body: redacted.body,
          agentId: saved.agentId,
          companionId: saved.companionId,
          scheduleId: saved.scheduleId,
          notificationId: saved.id,
          deepLink: saved.deepLink,
        }),
      );
    }
    return saved;
  };
  const continuity = new ContinuityService(db, options.runtime?.now);
  let customAgentsRef: CustomAgentsService | null = null;
  const executors = new Executors(extensions.adapters(), repo, {
    cachePath: join(config.dataDir, "executor-cache.json"),
    loginSessionId: options.loginSessionId,
    hostId,
    cacheScope: (id) => {
      const custom = customAgentsRef?.get(id);
      const binding = repo.executorBindings(id).find((b) => b.scope.kind === "executor_default");
      if (!custom && !binding) return undefined;
      const target = binding?.target;
      const revision =
        target?.kind === "host_credential"
          ? repo.vaultCredential(target.credentialId)?.configRevision
          : target?.kind === "isolated_profile"
            ? repo.agentProfile(target.profileId)?.configRevision
            : undefined;
      return JSON.stringify([custom?.updatedAt, binding?.id, binding?.updatedAt, revision]);
    },
    managedRoot: agentSoftwareRoot(config.dataDir),
    env: getRuntimeEnv,
    hasInteractiveWork: () => runtimeRef?.hasInteractiveWork() ?? false,
    ...(options.agentSoftware && {
      locateBinary: async (id: ExecutorId) => {
        const command = customAgentsRef?.get(id)?.command ?? getAgentManifest(id)?.command;
        if (!command) return undefined;
        const binding = repo.executorBindings(id).find((b) => b.scope.kind === "executor_default");
        const env = { ...getRuntimeEnv(), ...binding?.envOverrides };
        const match = await findAgentBinary(id, command, env, agentSoftwareRoot(config.dataDir), binding?.customBinary);
        return match?.path ?? null;
      },
    }),
    resolveProbeOptions: (id) => {
      const launch = authResolver.resolveForProbe(id);
      const env = Object.keys(launch.env).length > 0 ? { ...getRuntimeEnv(), ...launch.env } : undefined;
      const extraArgs = launch.extraArgs.length > 0 ? launch.extraArgs : undefined;
      const binaryOverride = launch.binaryOverride ?? undefined;
      if (!env && !extraArgs && !binaryOverride) return undefined;
      return {
        ...(env ? { env } : {}),
        ...(extraArgs ? { extraArgs } : {}),
        ...(binaryOverride ? { binaryOverride } : {}),
      };
    },
    resolveManifest: (id) => customAgentsRef?.getManifestSummary(id),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const customAgents = new CustomAgentsService({
    dataDir: config.dataDir,
    hostVersion: HOST_VERSION,
    cliShimDir,
    managedRoot: agentSoftwareRoot(config.dataDir),
    repo,
    extensions,
    executors,
    getEnv: getRuntimeEnv,
    onExecutorChanged: (executor) => {
      runtimeRef?.invalidateIdleSessionsForExecutor(executor);
    },
    ...(options.acpRegistryUrl ? { registryUrl: options.acpRegistryUrl } : {}),
    ...(options.acpRegistryFetch ? { registryFetch: options.acpRegistryFetch } : {}),
    ...(options.allowInsecureLocalAcpRegistry ? { allowInsecureLocalRegistry: true } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  customAgentsRef = customAgents;
  authResolver.setExecutorInfo((id) => executors.info(id));
  authResolver.setCustomApiKeyEnvVarResolver((id) => customAgents.getCustomApiKeyEnvVar(id));
  health.runIsolated("startup", "custom_agents_hydrate", () => customAgents.hydrateOnStart());
  const profileCatalog = new ProfileCatalog();
  const explicitNativeSyncHome =
    options.nativeSyncHome ??
    options.env?.RAMULUS_NATIVE_SYNC_HOME?.trim() ??
    process.env.RAMULUS_NATIVE_SYNC_HOME?.trim();
  const isVitestAutoNativeHome = Boolean(process.env.VITEST) && !explicitNativeSyncHome && !options.env?.HOME?.trim();
  const nativeSyncHome =
    explicitNativeSyncHome ||
    (isVitestAutoNativeHome ? join(config.dataDir, ".test-native-home") : options.env?.HOME?.trim() || homedir());
  const nativeSyncEnv =
    (explicitNativeSyncHome || isVitestAutoNativeHome) && !options.env
      ? { ...stripNativeSyncPathEnv(runtimeEnv), HOME: nativeSyncHome }
      : runtimeEnv;
  const nativeSyncCheckPath = !explicitNativeSyncHome && !isVitestAutoNativeHome && !options.env?.HOME?.trim();
  const libraryCatalog = new LibraryCatalogService(repo, profileCatalog, {
    home: nativeSyncHome,
    env: nativeSyncEnv,
  });
  const getLocalHostBaseUrl = () =>
    boundPort > 0 ? `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${boundPort}` : null;
  const skillStore = new SkillStoreService(config.dataDir);
  const gitClones = new GitCloneTracker({
    emit: (ev) => repo.delta(ev),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const cloneRepo: GitCloneRunner = (cloneOptions) =>
    runGitClone({
      ...cloneOptions,
      isGhAuthenticated: async () =>
        (await probeGhCli(tmpdir(), cloneOptions.signal ? { signal: cloneOptions.signal } : undefined)).status ===
        "ready",
    });
  const libraryPlugins = new LibraryPluginService({
    repo,
    skillStore,
    dataDir: config.dataDir,
    home: nativeSyncHome,
    env: nativeSyncEnv,
    checkPath: nativeSyncCheckPath,
    gitClones,
    cloneRepo,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const nativeSync = new NativeSyncService({
    repo,
    dataDir: config.dataDir,
    home: nativeSyncHome,
    env: nativeSyncEnv,
    profileCatalog,
    skillStore,
    checkPath: nativeSyncCheckPath,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    getHostBaseUrl: getLocalHostBaseUrl,
  });
  const projectSync = nativeSync.projectSync;
  const mcpFetch = createProxyAwareFetch({
    getEnv: getRuntimeEnv,
    proxyOrigins: COMPOSIO_PROXY_ORIGINS,
  });
  const mcpOAuth = new McpOAuthService(repo, vault, options.runtime?.now, getRuntimeEnv, () => "system", mcpFetch);
  const mcpHealth = new McpHealthService({
    repo,
    vault,
    oauth: mcpOAuth,
    httpFetch: mcpFetch,
    env: getRuntimeEnv,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  mcpHealthRef = mcpHealth;
  const onLibraryChanged = () => {
    health.runIsolatedAsync("mcp_router", "prune", () => mcpRouter.prune());
    health.runIsolated("library", "native_sync_schedule", () => {
      const settings = repo.librarySettings();
      if (settings.nativeSync.enabled || repo.nativeApplied().length > 0) {
        nativeSync.scheduleSync("library_command");
      }
    });
  };
  const onLibrarySkillSaved = (entryId: string) => {
    const saved = repo.libraryEntry(entryId);
    if (saved && saved.resource.kind === "skill") {
      try {
        skillStore.syncFromResource(saved.resource);
      } catch {
        // non-fatal disk sync
      }
    }
  };
  const onLibrarySkillRemoved = (entry: import("@ramulus/core").LibraryEntry, putBack: boolean) => {
    void nativeSync.putBackSkillOnRemove(entry, putBack).catch(() => undefined);
  };
  const mcpRouter = new McpRouterService({
    repo,
    vault,
    oauth: mcpOAuth,
    httpFetch: mcpFetch,
    mcpHealth,
    getHostBaseUrl: getLocalHostBaseUrl,
    dataDir: config.dataDir,
    skillStore,
    onSkillSaved: onLibraryChanged,
    getNativeSyncStatus: () => nativeSync.status(),
    env: getRuntimeEnv,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const mcpMarket = new McpMarketService(repo, { getEnv: getRuntimeEnv });
  const skillsSource = new SkillsSourceService(
    repo,
    options.runtime?.now,
    getRuntimeEnv,
    skillStore,
    gitClones,
    cloneRepo,
  );
  if (!process.env.VITEST) {
    skillsSource.startUpdateScheduler(onLibraryChanged);
  }

  const stopLinkedFileWatcher = process.env.VITEST
    ? null
    : watchLinkedInstructions(repo, health, () => nativeSync.scheduleSync("linked_file_changed"));

  const companionsDir = config.companionsDir;
  const usage = new UsageAnalyticsService({
    db,
    repo,
    executors,
    vault,
    env,
    enableNativeScan: options.nativeUsage?.enabled ?? true,
    gatewayProfileRoot: join(config.dataDir, "agent-gateways"),
    queryReadOnlySqlite,
    ...(options.nativeUsage?.roots !== undefined ? { nativeRoots: options.nativeUsage.roots } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const dataPortability = new DataPortabilityService({
    repo,
    usage,
    vault,
    hostId,
    hostName: config.hostName,
    skillStore,
    onLibraryRestored: onLibraryChanged,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    ...(options.backupFetch ? { fetchFn: options.backupFetch } : {}),
  });

  const hostOrigin = () => `http://127.0.0.1:${boundPort}`;
  let schedulerRef: Scheduler | undefined;
  const agentAccess = new AgentAccessService({
    repo,
    hostId,
    hostName: config.hostName,
    hostOrigin,
    agentSocketPath: () => agentSocketPath,
    cliShimPath,
    scheduleWorkspaceId: (id) => schedulerRef?.schedule(id)?.workspaceId ?? null,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const companion = createCompanionHostModule({
    repo,
    executors,
    agentAccess,
    authResolver,
    attachments,
    profileCatalog,
    hostId,
    hostName: config.hostName,
    resolveWritableRoots: (dir) => {
      const details = readWorkspaceDetails(dir);
      return details.worktree && details.git?.gitCommonDir ? [details.git.gitCommonDir] : undefined;
    },
    dataEpoch: identity.identity.dataEpoch,
    dataDir: config.dataDir,
    companionsDir,
    vault,
    push,
    mcpOAuth,
    mcpHealth,
    mcpMarket,
    skillsSource,
    mcpRouter,
    getLocalHostBaseUrl: () => (boundPort > 0 ? hostOrigin() : null),
    ...(options.pushFetch ? { fetchImpl: options.pushFetch } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const composio = new ComposioService({
    fetchImpl: mcpFetch,
    repo,
    vault,
    mcpOAuth,
    mcpHealth,
    hostId,
    onLibraryChanged,
    defaultTargets: () =>
      executors
        .list()
        .filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial")
        .map((e) => ({ workspaceId: null, executor: e.id, mode: "enable" as const })),
    bindToCompanion: (entryId, companionId, target) =>
      companion.registry.bindLibraryEntry(entryId, companionId, target),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  mcpOAuth.onAuthUpdate((ev) => {
    const nowFn = options.runtime?.now ?? Date.now;
    mcpHealth.invalidate(ev.entryId);
    health.runIsolatedAsync("mcp_router", "prune", () => mcpRouter.prune());
    repo.delta({
      type: "mcp.oauth.updated",
      entryId: ev.entryId,
      name: ev.name,
      status: ev.status,
      accountLabel: ev.accountLabel ?? null,
      accountEmail: ev.accountEmail ?? null,
      toolCount: null,
      error: ev.error ?? null,
      at: nowFn(),
    });
    if (ev.status === "connected" && !process.env.VITEST) {
      void mcpHealth
        .checkOne(ev.entryId)
        .then((report) => {
          repo.delta({
            type: "mcp.oauth.updated",
            entryId: ev.entryId,
            name: ev.name,
            status: "connected",
            accountLabel: ev.accountLabel ?? null,
            accountEmail: ev.accountEmail ?? null,
            toolCount: report.tools.length,
            error: report.error ?? null,
            at: nowFn(),
          });
        })
        .catch(() => undefined);
    }
  });
  const commandOutputs = new CommandOutputHub({
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const runtime = new AgentRuntime(repo, executors, {
    ...options.runtime,
    attachments,
    toolOutputs,
    commandOutputs,
    checkpoints,
    libraryRoot: join(config.dataDir, "library", "agents"),
    shutdownMarkerPath: join(config.dataDir, "shutdown.json"),
  });
  runtimeRef = runtime;
  const agentSoftwareOptions = options.agentSoftware;
  const agentSoftware = agentSoftwareOptions
    ? new AgentSoftware(
        agentSoftwareRoot(config.dataDir),
        {
          cachePath: join(config.dataDir, "software-check-cache.json"),
          activeRunsFor: (id) => runtime.activeRunCountForExecutor(id),
          resolveBinaryOverride: (id) => authResolver.resolveForProbe(id).binaryOverride ?? null,
          onEvent: (ev) => repo.delta(ev),
          ...agentSoftwareOptions,
          env: runtimeManager.resolveEnv(agentSoftwareOptions.env),
          getEnv: () => runtimeManager.resolveEnv(agentSoftwareOptions.env),
        },
        (id) => executors.info(id)?.readiness ?? null,
        (executor) => {
          runtime.invalidateIdleSessionsForExecutor(executor);
          void executors
            .refreshAfterCurrent(executor)
            .catch((error) => console.error("[host] executor refresh failed:", error));
        },
      )
    : null;

  const profiles = new ProfileService(config.dataDir, repo, executors, getRuntimeEnv, vault);
  const accountPools = new AccountPoolService({
    repo,
    profiles,
    vault,
    executors,
    onNativeRateLimit: (executor, rateLimits) => usage.seedExecutorRateLimit(executor, rateLimits),
    onProbeComplete: () => usage.invalidateQuotas(),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  authResolver.setAccountPoolService(accountPools);
  const profileDiscovery = new ProfileDiscoveryService({
    repo,
    baseEnv: getRuntimeEnv,
  });
  const profileImport = new ProfileImportService({
    repo,
    profiles,
    vault,
    discovery: profileDiscovery,
    baseEnv: getRuntimeEnv,
  });
  const authService = new AgentAuthService({
    repo,
    executors,
    vault,
    profiles,
    dataDir: config.dataDir,
    env: getRuntimeEnv,
    resolveCustomLogin: (id) => customAgents.getCustomLogin(id),
    onAuthCompleted: (executor) => {
      caches.nativeSessions.clear();
      runtime.invalidateIdleSessionsForExecutor(executor);
    },
  });

  const ptyHolderMode = options.ptyHolder?.mode ?? parsePtyHolderMode(env.RAMULUS_PTY_HOLDER);
  const ptyHolderServiceDir = options.ptyHolder?.serviceDir ?? join(config.home, "host-service");
  const usePtyHolder =
    options.ptyHolder !== undefined
      ? ptyHolderMode === "auto"
      : ptyHolderMode === "auto" && !process.env.VITEST && env.NODE_ENV !== "test";
  const terminals = new Terminals({
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    getActivityBaseUrl: () => {
      if (boundPort <= 0) return null;
      const loopbackHost = config.host === "::1" ? "[::1]" : "127.0.0.1";
      return `http://${loopbackHost}:${boundPort}`;
    },
    ...(usePtyHolder || options.ptyHolder !== undefined
      ? {
          holder: {
            mode: usePtyHolder ? "auto" : "off",
            serviceDir: ptyHolderServiceDir,
            hostId,
            dataEpoch,
            instanceId,
            env,
            ...(options.ptyHolder?.entryPath ? { entryPath: options.ptyHolder.entryPath } : {}),
            ...(options.ptyHolder?.tmpRoot ? { tmpRoot: options.ptyHolder.tmpRoot } : {}),
            ...(options.ptyHolder?.idleExitMs !== undefined ? { idleExitMs: options.ptyHolder.idleExitMs } : {}),
            isWorkspaceValid: (workspaceId) => {
              const ws = repo.workspace(workspaceId);
              return Boolean(ws && !ws.archived && !ws.unavailable);
            },
          },
        }
      : {}),
  });
  let terminalWsRef: TerminalWsGateway | null = null;
  terminals.setChangeListener((ev) => {
    if (ev.kind === "removed") terminalWsRef?.closeForTerminal(ev.terminalId);
    repo.terminalChanged(
      ev.kind === "upserted"
        ? { type: "terminal.upserted", terminal: ev.terminal }
        : { type: "terminal.removed", terminalId: ev.terminalId },
    );
  });
  const ptyHolderReadyPromise = usePtyHolder
    ? terminals.initHolder().catch((error) => {
        health.record({
          subsystem: "startup",
          code: "pty_holder_adopt_failed",
          severity: "warn",
          detail: formatHostError(error),
        });
        return terminals.holderStatus();
      })
    : Promise.resolve(terminals.holderStatus());

  const agentHolderMode = options.agentHolder?.mode ?? parseAgentHolderMode(env.RAMULUS_AGENT_HOLDER);
  const agentHolderServiceDir = options.agentHolder?.serviceDir ?? ptyHolderServiceDir;
  const useAgentHolder =
    options.agentHolder !== undefined
      ? agentHolderMode === "auto"
      : agentHolderMode === "auto" && !process.env.VITEST && env.NODE_ENV !== "test";
  let agentHolderFallbackReason: string | null = useAgentHolder ? null : "disabled_by_config";
  let agentHolderAdoptedCount = 0;
  let agentHolderActiveCount = 0;
  const agentHolderClient = useAgentHolder
    ? new AgentHolderClient({
        serviceDir: agentHolderServiceDir,
        hostId,
        dataEpoch,
        instanceId,
        env,
        ...(options.agentHolder?.entryPath ? { entryPath: options.agentHolder.entryPath } : {}),
        ...(options.agentHolder?.tmpRoot ? { tmpRoot: options.agentHolder.tmpRoot } : {}),
        ...(options.agentHolder?.idleExitMs !== undefined ? { idleExitMs: options.agentHolder.idleExitMs } : {}),
      })
    : null;
  const agentHolderStatus = (): AgentHolderStatus => {
    const connected = Boolean(agentHolderClient?.isConnected());
    const activeMode = useAgentHolder && agentHolderFallbackReason === null ? "holder" : "in-process";
    return {
      mode: activeMode,
      configuredMode: useAgentHolder ? "auto" : "off",
      connected,
      holderPid: connected ? (agentHolderClient?.holderPid ?? null) : null,
      protocolVersion: connected ? (agentHolderClient?.protocolVersion ?? null) : null,
      endpointPath: agentHolderClient?.endpointPath ?? null,
      adoptedCount: agentHolderAdoptedCount,
      activeCount: agentHolderActiveCount,
      fallbackReason: agentHolderFallbackReason,
    };
  };
  const agentHolderDoctorCheck = (): DoctorCheckItem => {
    const status = agentHolderStatus();
    if (status.mode === "holder") {
      const detail = status.connected
        ? `holder v${status.protocolVersion ?? 1} · pid ${status.holderPid ?? "?"}${status.adoptedCount > 0 ? ` · adopted ${status.adoptedCount}` : ""}`
        : "holder ready (lazy start on relayed agent launch)";
      return {
        id: "runtime.agent_holder",
        category: "runtime",
        status: "ok",
        code: "runtime.agent_holder.active",
        detail,
        action: null,
        runtimeId: null,
      };
    }
    return {
      id: "runtime.agent_holder",
      category: "runtime",
      status: status.configuredMode === "off" ? "ok" : "warn",
      code: status.configuredMode === "off" ? "runtime.agent_holder.disabled" : "runtime.agent_holder.fallback",
      detail:
        status.configuredMode === "off"
          ? "in-process (RAMULUS_AGENT_HOLDER=off)"
          : `in-process fallback (${status.fallbackReason ?? "unavailable"})`,
      action: null,
      runtimeId: null,
    };
  };
  const agentHolderReadyPromise: Promise<AgentHolderStatus> = agentHolderClient
    ? (async () => {
        try {
          const attached = await agentHolderClient.connectIfRunning();
          if (attached) {
            const listed = await agentHolderClient.list();
            agentHolderAdoptedCount = listed.length;
            agentHolderActiveCount = listed.filter((p) => p.running).length;
            agentHolderFallbackReason = null;
          }
        } catch (error) {
          agentHolderFallbackReason = formatHostError(error);
          health.record({
            subsystem: "startup",
            code: "agent_holder_adopt_failed",
            severity: "warn",
            detail: agentHolderFallbackReason,
          });
        }
        return agentHolderStatus();
      })()
    : Promise.resolve(agentHolderStatus());
  agentAccess.setListTerminals(() => terminals.list());
  const browser = new BrowserCoordinator({
    watchDevice: (grant, stop) => devices.watch(grant, stop),
    repo,
    dataDir: config.dataDir,
    isAgentWorkspaceVisible: (principal, workspaceId) => agentAccess.workspaceVisible(principal, workspaceId),
    excludeServerPorts: () => (boundPort > 0 ? new Set([boundPort]) : new Set()),
    ...(options.browserDrivers?.desktopBridge !== undefined
      ? { desktopBridge: options.browserDrivers.desktopBridge }
      : {}),
    ...(options.browserDrivers?.headlessDriver !== undefined
      ? { headlessDriver: options.browserDrivers.headlessDriver }
      : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const computer = new ComputerCoordinator({
    repo,
    ipc: computerIpc,
    isAgentWorkspaceVisible: (principal, workspaceId) => agentAccess.workspaceVisible(principal, workspaceId),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    ...(options.ensureComputerDaemon ? { ensureDaemon: options.ensureComputerDaemon } : {}),
    probeFallback: async (signal, opts) => {
      const ext = extensions.computer();
      if (!ext) {
        return { status: "unavailable", version: null, message: "Computer extension is not registered." };
      }
      if (opts?.fresh) {
        extensions.invalidateProbeCache();
        return ext.probe(signal);
      }
      const listed = await extensions.list();
      const entry = listed.find((item) => item.manifest.id === ext.manifest.id && item.manifest.kind === "computer");
      if (entry?.readiness) return entry.readiness;
      return ext.probe(signal);
    },
    onAgentActivity: ({ session, agentId, actionSummary, actionDelta }) => {
      const agent = repo.agent(agentId);
      if (!agent || agent.archived) return;
      // Fast-path O(1) lookup: active Computer calls almost always belong to the latest turn.
      let turn = repo.latestTurn(agentId);
      if (turn && turn.status !== "running") {
        const recent = repo.recentTurnsBefore(agentId, turn.index, 4);
        const running = recent.find((candidate) => candidate.status === "running");
        if (running) turn = running;
      }
      if (!turn) return;
      const itemId = `comp-act-${turn.id}-${session.id}`;
      const existing = repo.item(itemId);
      const prevCount = existing && existing.kind === "computer_activity" ? existing.actionCount : 0;
      const nowMs = (options.runtime?.now ?? Date.now)();
      const existingOrder = existing ? existing.order : repo.maxItemOrder(agentId, turn.id) + 1;
      repo.write(() => {
        repo.saveItem({
          id: itemId,
          agentId,
          turnId: turn.id,
          order: existingOrder,
          createdAt: existing ? existing.createdAt : nowMs,
          kind: "computer_activity",
          sessionId: session.id,
          targetLabel: session.customTitle || session.target.label,
          appName: session.target.appName,
          actionCount: Math.max(0, prevCount + actionDelta),
          lastAction: actionSummary,
          status: session.state,
          handoff: session.handoff ?? null,
        });
      });
    },
  });
  const closeWorkspaceRuntimeSessions = (
    wsId: string,
    preDeleted?: { browsers?: readonly BrowserSession[]; computers?: readonly ComputerSession[] },
  ) => {
    workspaceWatcher.dropWorkspace(wsId);
    serviceProxy.unregisterWorkspace(wsId);
    terminals.closeByWorkspace(wsId);
    void browser.closeByWorkspace(wsId).catch(() => {});
    void computer.closeByWorkspace(wsId).catch(() => {});
    if (preDeleted?.browsers?.length) {
      void browser.cleanupDeletedSessions(preDeleted.browsers).catch(() => {});
    }
    if (preDeleted?.computers?.length) {
      void computer.cleanupDeletedSessions(preDeleted.computers).catch(() => {});
    }
  };
  const closeAgentRuntimeSessions = (agentId: string) => {
    terminals.closeByAgent(agentId, { taskOnly: true });
    void browser.closeByAgent(agentId, { taskOnly: true }).catch(() => {});
    void computer.closeByAgent(agentId, { taskOnly: true }).catch(() => {});
  };
  const schedulingRepo = new SchedulingRepo(db, repo, reportCorruptRow);
  const scheduler = new Scheduler(
    schedulingRepo,
    {
      policyProvider: options.policyProvider,
      repo,
      runtime,
      executors,
      agentAccess,
      profileCatalog,
      libraryCatalog,
      cliVersion: HOST_VERSION,
      hostName: config.hostName,
      schedules: () => schedulerRef?.schedules() ?? [],
      terminals,
      browser,
      computer,
    },
    {
      ...(options.runtime?.now ? { now: options.runtime.now } : {}),
      canDispatch: (id, workspaceId, capability, pairedDispatch) => {
        if (id === "local-operator") return true;
        if (id.startsWith("browser:")) return auth.checkSessionHash(id.slice("browser:".length));
        if (id.startsWith("agent:")) {
          const agentId = id.slice("agent:".length);
          const principal = agentAccess.principalForAgent(agentId);
          return Boolean(principal && agentAccess.workspaceVisible(principal, workspaceId));
        }
        const grant = devices.liveGrant(id);
        const ws = repo.workspace(workspaceId);
        if (!grant || !ws || ws.hostId !== hostId) {
          return false;
        }
        const dispatchFamilyRoots = grant.agentDispatchWorkspaceIds?.length
          ? grant.agentDispatchWorkspaceIds
          : grant.capabilities.includes("dispatch")
            ? grant.workspaceIds
            : undefined;
        if (pairedDispatch) {
          if (!grant.capabilities.includes("dispatch")) return false;
          if (
            grant.agentDispatchWorkspaceIds?.length &&
            !workspaceInRepoFamily((wsId) => repo.workspace(wsId), grant.agentDispatchWorkspaceIds, workspaceId)
          ) {
            return false;
          }
          if (
            grant.scope === "selected_workspaces" &&
            !grant.workspaceIds.includes(workspaceId) &&
            !workspaceInRepoFamily((wsId) => repo.workspace(wsId), dispatchFamilyRoots, workspaceId)
          ) {
            return false;
          }
        } else {
          if (!grant.capabilities.includes(capability)) return false;
          if (
            grant.scope === "selected_workspaces" &&
            !grant.workspaceIds.includes(workspaceId) &&
            !workspaceInRepoFamily((wsId) => repo.workspace(wsId), dispatchFamilyRoots, workspaceId)
          ) {
            return false;
          }
        }
        if (capability !== "operate") return true;
        const directory = resolveWorkspaceDirectory(ws.path);
        return directory.status === "available" && directory.path === ws.path;
      },
      canDispatchCompanion: (id, _companionId) => {
        if (id === "local-operator") return true;
        if (id.startsWith("browser:")) return auth.checkSessionHash(id.slice("browser:".length));
        const grant = devices.liveGrant(id);
        return Boolean(grant && grant.capabilities.includes("operate"));
      },
      onCompanionTriggerFire: (companionId, triggerId, scheduledAt) =>
        companion.onScheduleTriggerFire?.(companionId, triggerId, scheduledAt),
      ...options.scheduling,
    },
  );
  const worktrees = new WorktreeService({
    repo,
    hostId,
    worktreesRoot: config.worktreesDir,
    resolveWorkspaceDirectory,
    isAgentActive: (agentId) => runtime.isActive(agentId) || runtime.isStarting(agentId),
    closeIdleAgent: (agentId) => runtime.closeIdle(agentId),
    hasActiveRuns: (wsId) => scheduler.liveRuns().some((r) => r.workspaceId === wsId),
    liveRuns: () => scheduler.liveRuns(),
    schedules: () => scheduler.schedules(),
    hasOpenRequest: (agentId) => runtime.openRequestKind(agentId),
    closeWorkspaceTerminals: closeWorkspaceRuntimeSessions,
    runBootstrapCommand: async (wsId, cwd, command) => {
      const term = await terminals.create(wsId, cwd, {
        cols: 120,
        rows: 36,
        ownerKind: "system",
        name: "bootstrap",
        customTitle: "Bootstrap",
        command,
      });
      return term.id;
    },
    revokeAgentSession: (agentId) => agentAccess.revokeSession(agentId),
    reserveTurnOrder: (agentId, turnId, order) => runtime.reserveTurnOrder(agentId, turnId, order),
    getEnv: getRuntimeEnv,
    gitClones,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  worktreesRef = worktrees;
  const worktreeDiscovery = new WorktreeDiscoveryService({
    repo,
    hostId,
    resolveWorkspaceDirectory,
    scanner: {
      readWorktreesFast: (gitCommonDir, opts) => readGitWorktreesFast(gitCommonDir, opts),
      readWorktreesDirFingerprint: (gitCommonDir) => readWorktreesDirFingerprint(gitCommonDir),
    },
    canAutoArchive: (ws) => !terminals.list(ws.id).some((term) => term.running) && worktrees.canAutoArchive(ws),
    invalidateWorkspaceCache: (path) => invalidateWorkspaceCaches(path),
    invalidateTelemetry: (repoKey) => worktrees.invalidateTelemetry(repoKey),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  worktreeDiscoveryRef = worktreeDiscovery;
  schedulerRef = scheduler;
  const autoResume = new AutoResumeCoordinator({
    repo,
    runtime,
    scheduler,
    executors,
    notifications,
    hostId,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    ...(options.autoResume ? { overrides: options.autoResume } : {}),
  });
  const specs = new SpecService({
    repo,
    hostName: config.hostName,
    dataDir: config.dataDir,
    executors,
    runtime,
    agentAccess,
    profileCatalog,
    worktrees,
    cliVersion: HOST_VERSION,
    schedules: () => scheduler.schedules(),
    envReadiness: () => ({
      terminals: terminals.list(),
      browserReady: browser.cachedReadiness().ready,
      computerReady: computer.capacityTags().length > 0,
    }),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const mediaBroker = new MediaBroker({
    coordinator: computer,
    ipc: computerIpc,
    devices,
    allowedOrigins: () =>
      effectiveDirectRoutes().flatMap((r) => (r.kind === "lan" || r.kind === "tailscale" ? [r.origin] : [])),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  const terminalWs = new TerminalWsGateway({
    terminals,
    devices,
    allowedOrigins: () =>
      effectiveDirectRoutes().flatMap((r) => (r.kind === "lan" || r.kind === "tailscale" ? [r.origin] : [])),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  terminalWsRef = terminalWs;
  computer.attachMediaBroker(mediaBroker);
  agentAccess.setCompanionLifecycleHooks({
    onCompanionTurnInactive: (companionId) => {
      const actorId = `companion:${companionId}`;
      computer.releaseAgentLeases(actorId);
      browser.releaseAgentLeases(actorId);
    },
    onCompanionSessionsDrained: (companionId) => {
      const actorId = `companion:${companionId}`;
      computer.releaseAgentLeases(actorId);
      browser.releaseAgentLeases(actorId);
      void browser.closeByAgent(actorId, { taskOnly: true }).catch(() => {});
      void computer.closeByAgent(actorId, { taskOnly: true }).catch(() => {});
    },
  });
  let orchestrationRef: OrchestrationService | null = null;
  const peers = new PeerHostManager({
    traversal: { endpoint: env.RAMULUS_RELAY_PEER_UDP_ENDPOINT, policy: () => remoteAccess.natTraversalSignal },
    repo,
    executors,
    hostId,
    hostName: config.hostName,
    dataDir: config.dataDir,
    isAgentActive: (agentId) => runtime.isActive(agentId),
    getCompanionSlotUsage: () => companion.dispatcher.getCapacityCounts(),
    getComputerTags: () => {
      const tags = [...computer.capacityTags()];
      const br = browser.cachedReadiness();
      if (br.ready) {
        tags.push("browser:ready");
        if (br.desktopBridge) tags.push("browser:desktop-bridge");
        if (br.headless) tags.push("browser:headless");
      }
      return tags;
    },
    onRemoteAssignmentEvent: (peerHostId, remoteAgentId, state, attention) => {
      orchestrationRef?.onRemoteAgentState(peerHostId, remoteAgentId, state, attention);
    },
    onRemoteReportEvent: (peerHostId, report) => {
      orchestrationRef?.onRemoteReport(peerHostId, report);
    },
    onRemoteCompanionDelegationEvent: (peerHostId, delegation) => {
      health.runIsolatedAsync("companion", "remote_delegation_event", () =>
        companion.onRemoteCompanionDelegationEvent(peerHostId, delegation),
      );
    },
    onRemoteCompanionCatalogChanged: (peerHostId) => {
      companion.onPeerOnline(peerHostId);
    },
    ...(options.peerRouteFetch ? { routeFetch: options.peerRouteFetch } : {}),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  companion.attachStage23Services({
    hostName: config.hostName,
    vault,
    scheduler,
    peers,
    push,
    mcpOAuth,
    mcpRouter,
    ...(options.pushFetch ? { fetchImpl: options.pushFetch } : {}),
  });
  const orchestration = new OrchestrationService({
    wakeParent: (agentId, updates, active) => {
      const authority = `agent:${agentId}`;
      if (active) {
        const { itemId, updated } = runtime.enqueueDelegationUpdates(agentId, updates);
        if (!updated) scheduler.rememberFollowUp(itemId, authority);
      } else {
        scheduler.admitInteractive(
          {
            type: "agent.send",
            commandId: newId("c"),
            agentId,
            mode: "queue",
            text: delegationMessage(updates),
            mentions: [],
          },
          authority,
          null,
          { origin: "orchestration" },
        );
      }
    },
    wakeCompanion: (companionId, promptText) => {
      companion.dispatcher.enqueueMainTurn({ companionId, promptText, sourceKind: "internal_wake", priority: "P2" });
    },
    policyProvider: options.policyProvider,
    repo,
    executors,
    runtime,
    agentAccess,
    profileCatalog,
    libraryCatalog,
    mcpHealth,
    worktrees,
    peers,
    hostId,
    hostName: config.hostName,
    dataEpoch,
    cliVersion: HOST_VERSION,
    schedules: () => scheduler.schedules(),
    envReadiness: () => ({
      terminals: terminals.list(),
      browserReady: browser.cachedReadiness().ready,
      computerReady: computer.capacityTags().length > 0,
    }),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  orchestrationRef = orchestration;
  health.runIsolated("startup", "peers_start", () => {
    peers.start();
    const pairedConnections = vault.readInternalSecret("host-connections", "state");
    if (pairedConnections) {
      const normalized = normalizePersistedHostConnections(JSON.parse(pairedConnections));
      const parsed = HostConnections.safeParse(normalized.value);
      if (parsed.success) {
        if (normalized.migrated) {
          try {
            vault.setInternalSecret("host-connections", "state", JSON.stringify(parsed.data));
          } catch {
            // Non-fatal: migrated state is already applied in memory for this boot.
          }
        }
        peers.syncPairedConnections(parsed.data.hosts);
      } else {
        health.record({
          subsystem: "storage",
          code: "corrupt_host_connections",
          severity: "warn",
          detail: parsed.error.issues[0]?.message ?? "Invalid persisted host-connections state",
        });
      }
    } else {
      peers.syncPairedConnections([]);
    }
  });

  const historyIndexer = new ConversationSearchIndexer({
    db,
    repo,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
    repairFts: () => {
      const primary = repairFtsIndexIfCorrupt(db, "conv_fts");
      const aux = repairFtsIndexIfCorrupt(db, "conv_fts_aux");
      const needsReindex = Boolean(primary.needsReindex || aux.needsReindex);
      const status = primary.status !== "ok" ? primary.status : aux.status !== "ok" ? aux.status : "ok";
      const error = [primary.error, aux.error].filter(Boolean).join("; ") || undefined;
      return { status, needsReindex, ...(error ? { error } : {}) };
    },
    onIndexHealth(event) {
      if (event.code === "fts_repaired") {
        health.resolve("fts", "conv_fts_error");
        health.record({
          subsystem: "fts",
          code: "conv_fts_repaired",
          severity: "warn",
          repaired: true,
          detail: event.detail,
        });
      } else {
        health.record({
          subsystem: "fts",
          code: event.code === "fts_repair_failed" ? "conv_fts_repair_failed" : "conv_fts_error",
          severity: event.code === "fts_repair_failed" ? "error" : "warn",
          detail: event.detail,
        });
      }
    },
  });
  repo.setHistoryIndexerHook(historyIndexer.createRepoHook());
  const history = new HistoryService({
    db,
    repo,
    executors,
    agentAccess,
    indexer: historyIndexer,
    hostId,
    hostName: config.hostName,
    getRuntimeItems: (id) => runtime.items(id),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  orchestration.attachHistory(history);

  const slashCommands = new SlashCommandCatalogService({
    repo,
    executors,
    authResolver,
    cachePath: join(config.dataDir, "slash-command-cache.json"),
    onBackgroundUpdate: (ev) => repo.delta(ev),
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });
  slashCommandsRef = slashCommands;

  const lastAgentAttention = new Map<string, AttentionKind | null>();
  runtime.attachAgentHooks({
    envForAgent: (agentId) => agentAccess.envForAgent(agentId),
    launchAuthForAgent: (agent, adoption) => {
      const auth = authResolver.resolveForAgent(agent, adoption);
      const assets = repo.librarySettings().nativeAssets;
      if (!assets?.length) return auth;
      const variables = libraryEnvironment(
        assets,
        agent.workspaceId,
        agent.executor,
        auth.resolvedProfileId,
        runtimeEnv,
      );
      return { ...auth, env: { ...variables, ...auth.env } };
    },
    launchAuthForTarget: (target) => authResolver.resolveForTarget(target, null),
    accountPools,
    effectivePoolIdForAgent: (agent) => authResolver.effectivePoolIdForTarget(agent),
    onAgentImported: (agent, workspace, now) => {
      const settings = repo.librarySettings();
      if (!isAllBuiltinSkillsEnabled(settings.builtinSkills)) {
        repo.saveAgent({ ...agent, builtinSkills: settings.builtinSkills });
      }
      const resolved = resolveAgentAdoption({
        workspaceId: agent.workspaceId,
        executor: agent.executor,
        cliVersion: HOST_VERSION,
        libraryEntries: repo.library(),
        readOnly: agent.permissionMode === "read-only",
        guidanceScenario: "default",
        envContext: collectWorkspaceEnvContext(repo, config.hostName, workspace, {
          schedules: scheduler.schedules(),
          terminals: terminals.list(),
          browserReady: browser.cachedReadiness().ready,
          computerReady: computer.capacityTags().length > 0,
        }),
        activeInstructionSetId: settings.activeInstructionSetId,
        resolveRevision: (entryId, rev) => repo.libraryEntryRevision(entryId, rev),
        ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
        builtinSkillsPolicy: settings.builtinSkills,
        now,
        catalog: profileCatalog,
      });
      repo.saveLibraryAdoption(agent.id, resolved.adoption);
    },
    prepareLibraryLaunch: (agent, adoption, profileId) => {
      const settings = repo.librarySettings();
      const libraryEntries = repo.library();
      let resolvedAdoption = adoption;
      // Refresh instructions backed by live `linkedFile` paths right before launch,
      // honoring each target's pinnedRevision and only updating blocks present in this Agent's adoption.
      let nextInstructions = adoption.instructions;
      for (const entry of libraryEntries) {
        let target = resolveLibraryTarget(entry, agent.workspaceId, agent.executor);
        if (!target.enabled && profileId)
          target = resolveLibraryTarget(entry, agent.workspaceId, libraryProfileExecutor(agent.executor, profileId));
        if (!target.enabled) continue;
        const { resource } = resolveEntryResource(repo, entry, target);
        if (resource.kind !== "instruction" || !resource.linkedFile) continue;
        if ((resource.setId ?? "default") !== settings.activeInstructionSetId) continue;
        const liveText = resolveInstructionText(resource).trim();
        const storedText = resource.text.trim();
        if (!liveText || liveText === storedText) continue;
        if (storedText && nextInstructions.includes(storedText)) {
          nextInstructions = nextInstructions.replace(storedText, () => liveText);
        }
      }
      if (nextInstructions !== adoption.instructions) {
        resolvedAdoption = { ...adoption, instructions: nextInstructions };
      }

      const deduped = profileId
        ? resolvedAdoption
        : nativeSync.deduplicateLaunchAdoption(agent.executor, agent.workspaceId, resolvedAdoption, {
            settings,
            entries: libraryEntries,
          }).adoption;
      if (deduped.servers.length === 0) return deduped;

      const byName = new Map(
        libraryEntries.filter((e) => e.resource.kind === "mcp").map((e) => [`ramulus-${e.resource.name}`, e]),
      );
      const effectiveServers = deduped.servers.map((item) => ({
        name: item.name,
        server: resolveEffectiveMcpServer(item.server),
      }));

      const baseUrl = getLocalHostBaseUrl();
      if (!baseUrl) {
        return { ...deduped, servers: effectiveServers };
      }

      const rewriteOAuthProxy = (item: (typeof effectiveServers)[number]): (typeof effectiveServers)[number] => {
        const match = byName.get(item.name);
        if (match && item.server.transport !== "stdio" && item.server.oauth) {
          return {
            name: item.name,
            server: {
              transport: "http" as const,
              url: `${baseUrl}/mcp/proxy/${encodeURIComponent(match.id)}`,
              bearerTokenEnv: null,
              ...(item.server.disabledTools?.length ? { disabledTools: item.server.disabledTools } : {}),
              ...(item.server.startupTimeoutSec !== undefined
                ? { startupTimeoutSec: item.server.startupTimeoutSec }
                : {}),
              ...(item.server.routerPolicy !== undefined ? { routerPolicy: item.server.routerPolicy } : {}),
            },
          };
        }
        return item;
      };

      const probedCaps = executors.info(agent.executor)?.capabilities;
      const nativeSyncSpec = getNativeSyncSpec(agent.executor);
      const executorSupportsHttpMcp =
        probedCaps?.mcpCapabilities?.http === false
          ? false
          : nativeSyncSpec?.mcp
            ? nativeSyncSpec.mcp.supportsHttp
            : true;

      if (settings.mcpRouter.enabled && executorSupportsHttpMcp) {
        const directServers: typeof deduped.servers = [];
        let hasRouted = false;
        for (const item of effectiveServers) {
          if ((item.server.routerPolicy ?? "shared") === "direct") {
            directServers.push(rewriteOAuthProxy(item));
          } else {
            hasRouted = true;
          }
        }
        const nativeRouterSynced =
          !profileId &&
          settings.nativeSync.enabled &&
          settings.nativeSync.executors[agent.executor]?.enabled !== false &&
          repo.nativeApplied(agent.executor).some((r) => r.kind === "mcp" && r.entryKey === "ramulus");
        if (hasRouted && !nativeRouterSynced && !directServers.some((s) => s.name === "ramulus")) {
          directServers.push({
            name: "ramulus",
            server: {
              transport: "http",
              url: `${baseUrl}/mcp/router/${encodeURIComponent(agent.executor)}/${encodeURIComponent(agent.workspaceId)}`,
              bearerTokenEnv: null,
            },
          });
        }
        return { ...deduped, servers: directServers };
      }

      // Rewrite OAuth MCP servers to go through Host's authenticated local proxy
      return { ...deduped, servers: effectiveServers.map(rewriteOAuthProxy) };
    },
    onCommandsUpdated: (agent, commands) => {
      repo.delta(slashCommands.recordLive(agent, commands));
    },
    onTurnStarted: (agentId) => {
      agentAccess.renewSession(agentId);
      orchestration.onTurnStarted(agentId);
    },
    onTurnFinished: (agentId, turn) => {
      orchestration.onTurnFinished(agentId, turn);
      autoResume.onTurnFinished(agentId, turn);
      computer.releaseAgentLeases(agentId);
      browser.releaseAgentLeases(agentId);
      lastAgentAttention.delete(agentId);
      if (turn.status === "completed" || turn.status === "failed") {
        const ag = repo.agent(agentId);
        if (ag && !ag.archived) {
          const isFailed = turn.status === "failed";
          publishNotification({
            kind: isFailed ? "agent.failed" : "agent.completed",
            priority: isFailed ? "urgent" : "normal",
            title: ag.title || "Ramulus",
            body: isFailed ? turn.message || "" : "",
            workspaceId: ag.workspaceId,
            agentId,
            deepLink: `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`,
            groupKey: `${isFailed ? "agent.failed" : "agent.completed"}:${agentId}`,
          });
        }
      }
    },
    onTurnReconciled: (agentId, turn) => {
      orchestration.onTurnReconciled(agentId, turn);
    },
    onAgentStateChanged: (agentId, agent) => {
      orchestration.onAgentStateChanged(agentId, agent);
      const prevAttention = lastAgentAttention.get(agentId) ?? null;
      if (lastAgentAttention.size > 5_000 && !lastAgentAttention.has(agentId)) {
        const oldest = lastAgentAttention.keys().next().value;
        if (oldest !== undefined) lastAgentAttention.delete(oldest);
      }
      lastAgentAttention.set(agentId, agent.attention);
      if (agent.attention !== prevAttention) {
        if (prevAttention === "approval" || prevAttention === "question") {
          notifications.markAllRead({ agentId, groupKey: `agent.${prevAttention}:${agentId}` });
        }
        const blockerSummary = orchestration.describeAgentBlocker(agentId);
        if (agent.attention === "approval") {
          publishNotification({
            kind: "agent.approval",
            priority: "urgent",
            title: agent.title || "Ramulus",
            body: blockerSummary,
            workspaceId: agent.workspaceId,
            agentId,
            deepLink: `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`,
            groupKey: `agent.approval:${agentId}`,
          });
        } else if (agent.attention === "question") {
          publishNotification({
            kind: "agent.question",
            priority: "urgent",
            title: agent.title || "Ramulus",
            body: blockerSummary,
            workspaceId: agent.workspaceId,
            agentId,
            deepLink: `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`,
            groupKey: `agent.question:${agentId}`,
          });
        }
      }
    },
    onSessionClosed: (agentId) => {
      agentAccess.revokeSession(agentId);
      computer.releaseAgentLeases(agentId);
      browser.releaseAgentLeases(agentId);
      closeAgentRuntimeSessions(agentId);
    },
    onExecutorIdle: (executor) => agentSoftware?.notifyExecutorIdle(executor),
  });
  runtime.attachScheduling(scheduler);

  const recordedFailedRuns = new Set<string>();
  const recordedCompanionMessages = new Set<string>();
  const recordedGateAssignments = new Set<string>();
  const recordedCrossQuestions = new Set<string>();
  const unsubscribeNotificationFeed = repo.subscribe((ev) => {
    if (ev.type === "executors.updated") {
      autoResume.onExecutorsUpdated();
      return;
    }
    // Non-blocking questions never change Agent.attention. Surface them independently
    // so a reader in another conversation still hears about the request.
    if (ev.type === "item.upserted" && ev.item.kind === "question" && !isBlockingQuestion(ev.item)) {
      const item = ev.item;
      const groupKey = `agent.question:${item.id}`;
      if (item.status !== "pending") {
        notifications.markAllRead({ groupKey });
        return;
      }
      if (item.replyPending !== undefined) return;
      const agent = repo.agent(item.agentId);
      if (agent && !agent.archived) {
        publishNotification({
          kind: "agent.question",
          priority: "normal",
          title: agent.title || "Ramulus",
          body: item.questions[0]?.prompt.slice(0, 260) ?? "",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          deepLink: `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agent.id)}`,
          groupKey,
        });
      }
      return;
    }
    if (ev.type === "computer.handoff.requested") {
      const session = repo.computerSession(ev.sessionId);
      publishNotification({
        kind: "agent.approval",
        priority: "urgent",
        title: session?.customTitle || session?.target.label || "Computer Session",
        body: ev.handoff.reason,
        workspaceId: session?.workspaceId ?? null,
        agentId: session?.agentId ?? null,
        deepLink: `ramulus://computer/${encodeURIComponent(ev.sessionId)}`,
        groupKey: `computer.handoff:${ev.sessionId}:${ev.handoff.handoffId}`,
      });
      return;
    }
    if (ev.type === "browser.handoff.requested") {
      const session = repo.browserSession(ev.sessionId);
      publishNotification({
        kind: "agent.approval",
        priority: "urgent",
        title: session?.customTitle || session?.title || "Browser Session",
        body: ev.handoff.reason,
        workspaceId: session?.workspaceId ?? null,
        agentId: session?.agentId ?? null,
        deepLink: `ramulus://browser/${encodeURIComponent(ev.sessionId)}`,
        groupKey: `browser.handoff:${ev.sessionId}:${ev.handoff.handoffId}`,
      });
      return;
    }
    if (ev.type === "assignment.upserted") {
      const asgn = ev.assignment;
      if (asgn.status === "pending_gate" && !recordedGateAssignments.has(asgn.id)) {
        recordedGateAssignments.add(asgn.id);
        if (recordedGateAssignments.size > 500) {
          const first = recordedGateAssignments.values().next().value;
          if (first) recordedGateAssignments.delete(first);
        }
        const parentAgentId = asgn.fromAgent.agentId !== "operator" ? asgn.fromAgent.agentId : null;
        publishNotification({
          kind: "agent.approval",
          priority: "urgent",
          title: asgn.title,
          body: asgn.blockerDetail?.summary || `Awaiting ${asgn.gate} gate approval before launch`,
          workspaceId: asgn.targetHostId === hostId ? asgn.targetWorkspaceId : asgn.fromAgent.workspaceId,
          agentId: parentAgentId,
          deepLink: parentAgentId
            ? `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(parentAgentId)}`
            : null,
          groupKey: `assignment.gate:${asgn.id}`,
        });
      } else if (asgn.status !== "pending_gate") {
        notifications.markAllRead({ groupKey: `assignment.gate:${asgn.id}` });
      }
      return;
    }
    if (ev.type === "crossQuestion.upserted") {
      const q = ev.question;
      if (q.status === "open" && q.blocking && !recordedCrossQuestions.has(q.id)) {
        const targetAgent = repo.agent(q.toAgent.agentId);
        // Surface blocking questions directed at a root coordinator or idle parent so the user never misses them.
        if (!targetAgent || (!targetAgent.parentId && targetAgent.state !== "running")) {
          recordedCrossQuestions.add(q.id);
          if (recordedCrossQuestions.size > 500) {
            const first = recordedCrossQuestions.values().next().value;
            if (first) recordedCrossQuestions.delete(first);
          }
          const fromAg = repo.agent(q.fromAgent.agentId);
          publishNotification({
            kind: "agent.question",
            priority: "urgent",
            title: fromAg?.title || "Delegated Agent Question",
            body: q.question.slice(0, 260),
            workspaceId: fromAg?.workspaceId ?? q.fromAgent.workspaceId,
            agentId: fromAg?.id ?? null,
            deepLink: fromAg ? `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(fromAg.id)}` : null,
            groupKey: `cross_question:${q.id}`,
          });
        }
      } else if (q.status !== "open") {
        notifications.markAllRead({ groupKey: `cross_question:${q.id}` });
      }
      return;
    }
    if (ev.type === "companion.message.upserted") {
      const msg = ev.message;
      if (msg.role === "companion" && !recordedCompanionMessages.has(msg.messageId)) {
        recordedCompanionMessages.add(msg.messageId);
        if (recordedCompanionMessages.size > 500) {
          const first = recordedCompanionMessages.values().next().value;
          if (first) recordedCompanionMessages.delete(first);
        }
        // Honor Companion's own silent_inbox / urgent-only pace before surfacing to the unified notification pipeline.
        if (!companion.triggers.shouldNotifyMessage(msg)) return;
        const companionRecord = repo.companion(msg.companionId);
        const companionName = companionRecord?.persona.name?.trim() || "Ramulus Companion";
        const snippet = degradeRamulusMarkup(msg.text, "preview").slice(0, 220);
        publishNotification(
          {
            kind: "companion.message",
            priority: msg.urgency === "urgent" ? "urgent" : "normal",
            title: companionName,
            body: snippet,
            companionId: msg.companionId,
            deepLink: `ramulus://companion/${encodeURIComponent(hostId)}/${encodeURIComponent(msg.companionId)}`,
            groupKey: `companion.message:${msg.companionId}:${msg.messageId}`,
          },
          { hasChoices: msg.choices.length > 0 },
        );
      }
      return;
    }
    if (ev.type === "run.upserted") {
      const run = ev.run;
      if (run.scheduleId && run.status === "completed") {
        notifications.markAllRead({ scheduleId: run.scheduleId, kinds: ["plan.failed"] });
      } else if (run.scheduleId && run.status === "failed" && !recordedFailedRuns.has(run.id)) {
        recordedFailedRuns.add(run.id);
        if (recordedFailedRuns.size > 500) {
          const first = recordedFailedRuns.values().next().value;
          if (first) recordedFailedRuns.delete(first);
        }
        const sched = scheduler.schedules().find((s) => s.id === run.scheduleId);
        publishNotification({
          kind: "plan.failed",
          priority: "urgent",
          title: sched?.title || run.title || "Scheduled Plan",
          body: run.reason || "",
          workspaceId: run.workspaceId,
          agentId: run.agentId,
          scheduleId: run.scheduleId,
          runId: run.id,
          deepLink: run.agentId
            ? `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(run.agentId)}`
            : `ramulus://plans/${encodeURIComponent(run.scheduleId)}`,
          groupKey: `plan.failed:${run.scheduleId}`,
        });
      }
    }
  });

  ensurePersonal(repo, config, hostId);
  health.runIsolated("startup", "companion_bootstrap", () => companion.bootstrapPrimaryCompanion());
  health.runIsolated("startup", "companion_recover", () => companion.recover());
  health.runIsolated("startup", "companion_stage3", () => companion.startStage3());
  health.runIsolated("startup", "data_portability_scheduler", () => dataPortability.startScheduler());
  health.runIsolated("startup", "runtime_recover", () => runtime.recover());
  health.runIsolated("startup", "codex_subagent_repair", () => repairCodexSubagents(repo));
  health.runIsolated("startup", "orchestration_recover", () => orchestration.recover());
  health.runIsolated("startup", "worktrees_recover", () => worktrees.recover());
  health.runIsolated("startup", "worktrees_reconcile_missing", () => worktrees.reconcileMissingWorktrees());
  health.runIsolated("startup", "worktree_discovery_start", () => worktreeDiscovery.start());
  health.runIsolated("startup", "runtime_sessions_recover", () => {
    const activeAgentRows = db
      .stmt<[], { id: string }>(
        "SELECT id FROM agents WHERE archived = 0 AND state IN ('running', 'waiting', 'pending')",
      )
      .all();
    const activeAgentIds = new Set(activeAgentRows.map((row) => row.id));
    computer.recover({ activeAgentIds });
    browser.recover({ activeAgentIds });
    if (!process.env.VITEST) {
      // Prime cached Browser Desktop bridge and Computer daemon connectivity asynchronously
      // so the very first Agent's L0 `RamulusEnvContext` reports accurate `Ready` flags on cold start.
      void browser.status().catch(() => {});
      if (
        computerIpc.socketPath &&
        !computerIpc.isConnected() &&
        (process.platform === "win32" || existsSync(computerIpc.socketPath))
      ) {
        void computerIpc.connect().catch(() => {});
      }
    }
  });
  health.runIsolated("startup", "history_post_migration_reindex", () =>
    historyIndexer.scheduleBackgroundReindexIfNeeded(),
  );
  const pruneToolOutputs = () => {
    void toolOutputs
      .pruneScheduledOutputs()
      .catch((error: unknown) => console.error("[host] tool output cleanup failed:", error));
  };
  // Stagger startup maintenance (fast FTS5 integrity checks, retention pruning, orphan GC) across separate
  // event-loop ticks so startup never causes a multi-hundred-millisecond synchronous freeze.
  let startupGcTimer: ReturnType<typeof setTimeout> | null = null;
  let convNeedsReindex = false;
  const startupSteps: Array<() => void> = [
    ...(["conv_fts", "conv_fts_aux"] as const).map((ftsTable) => () => {
      health.runIsolated("maintenance", `startup_fts_check_${ftsTable}`, () => {
        const res = repairFtsIndexIfCorrupt(db, ftsTable, { fast: true });
        if (res.status !== "ok") {
          health.record({
            subsystem: "fts",
            code: `${ftsTable}_auto_repaired`,
            severity: "warn",
            repaired: true,
            detail: `${ftsTable} ${res.status} on startup${res.error ? ` (${res.error})` : ""}`,
          });
        }
        if (res.needsReindex && (ftsTable === "conv_fts" || ftsTable === "conv_fts_aux")) {
          convNeedsReindex = true;
        }
      });
    }),
    () => {
      if (convNeedsReindex) {
        void historyIndexer
          .reindexAll()
          .catch((error: unknown) => console.error("[host] startup conv_fts reindex failed:", error));
      }
    },
    () => {
      health.runIsolated("maintenance", "startup_prune", () => {
        repo.pruneEvents(EVENTS_KEPT);
        repo.pruneReceipts(RECEIPTS_KEPT);
        repo.pruneComputerAuditEvents(AUDIT_EVENTS_KEPT);
      });
    },
    () => {
      void genui
        .pruneOrphanFilesAsync()
        .catch((error: unknown) => console.error("[host] startup genui orphan gc failed:", error));
      health.runIsolated("maintenance", "startup_attachments_gc", () => {
        attachments.gcOrphans();
      });
      pruneToolOutputs();
    },
  ];
  let startupStepIdx = 0;
  const runNextStartupStep = () => {
    const step = startupSteps[startupStepIdx++];
    if (!step) {
      startupGcTimer = null;
      return;
    }
    step();
    if (startupStepIdx < startupSteps.length) {
      startupGcTimer = setTimeout(runNextStartupStep, 250);
      startupGcTimer.unref();
    } else {
      startupGcTimer = null;
    }
  };
  startupGcTimer = setTimeout(runNextStartupStep, 5_000);
  startupGcTimer.unref();
  const walCheckpoints = startWalCheckpoints(db, dbPath, (error) =>
    health.record({
      subsystem: "maintenance",
      code: "wal_checkpoint_worker",
      severity: "warn",
      detail: formatHostError(error),
    }),
  );
  // Stagger periodic maintenance across separate event-loop ticks so pruning, GC, FTS5 incremental merge,
  // incremental vacuum, and WAL checkpoints never stack into a single blocking burst that trips liveness probes.
  let maintenanceStepTimer: ReturnType<typeof setTimeout> | null = null;
  let maintenanceRunning = false;
  const maintenanceAbort = new AbortController();
  const runStaggeredMaintenance = () => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    const steps: Array<() => void | Promise<void>> = [
      () => {
        health.runIsolated("maintenance", "prune_events", () => {
          repo.pruneEvents(EVENTS_KEPT);
        });
      },
      () => {
        health.runIsolated("maintenance", "prune_receipts", () => {
          repo.pruneReceipts(RECEIPTS_KEPT);
        });
      },
      () => {
        health.runIsolated("maintenance", "prune_computer_audit", () => {
          repo.pruneComputerAuditEvents(AUDIT_EVENTS_KEPT);
        });
      },
      () => {
        health.runIsolated("maintenance", "prune_exited_terminals", () => {
          terminals.pruneExited();
        });
      },
      async () => {
        try {
          const activeRows = db
            .stmt<[], { id: string }>(
              "SELECT id FROM agents WHERE archived = 0 AND state IN ('running', 'waiting', 'pending')",
            )
            .all();
          const activeAgentIds = new Set(activeRows.map((row) => row.id));
          await Promise.allSettled([
            browser.sweepIdleSessions({ activeAgentIds }),
            computer.sweepIdleSessions({ activeAgentIds }),
          ]);
        } catch (error) {
          console.error("[host] idle browser/computer sweep failed:", error);
        }
      },
      async () => {
        try {
          await genui.pruneOrphanFilesAsync();
        } catch (error) {
          console.error("[host] genui orphan gc failed:", error);
        }
      },
      () => {
        health.runIsolated("maintenance", "attachments_gc", () => {
          attachments.gcOrphans();
        });
      },
      async () => {
        try {
          await browser.pruneInactiveProfileCaches();
        } catch (error) {
          console.error("[host] browser profile cache prune failed:", error);
        }
      },
      () => {
        health.runIsolated("maintenance", "compact_legacy_tool_items", () => {
          compactLegacyToolItemsBatch(db);
        });
      },
      async () => {
        const backupDir = options.dbBackupDir?.trim() || env.RAMULUS_DB_BACKUP_DIR?.trim() || dirname(dbPath);
        await pruneAgedPreMigrationBackups(backupDir, dbPath, { signal: maintenanceAbort.signal });
      },
      () => {
        health.runIsolated("maintenance", "fts_and_vacuum", () => {
          runFtsAndVacuumMaintenance(db);
        });
      },
      () => {
        if (!walCheckpoints?.active) {
          health.runIsolated("maintenance", "wal_checkpoint", () => {
            runMaintenanceCheckpoint(db, dbPath);
          });
        }
        pruneToolOutputs();
      },
    ];
    let idx = 0;
    const next = () => {
      const fn = steps[idx++];
      if (!fn) {
        maintenanceStepTimer = null;
        maintenanceRunning = false;
        return;
      }
      Promise.resolve()
        .then(fn)
        .catch((error: unknown) => console.error("[host] maintenance step failed:", error))
        .finally(() => {
          if (!maintenanceRunning) return;
          if (idx < steps.length) {
            maintenanceStepTimer = setTimeout(next, 200);
            maintenanceStepTimer.unref();
          } else {
            maintenanceStepTimer = null;
            maintenanceRunning = false;
          }
        });
    };
    next();
  };
  const prune = setInterval(runStaggeredMaintenance, 10 * 60_000);
  prune.unref();
  let lastMemoryPressure: MemoryPressureLevel = "normal";
  let memoryPressureProbeInFlight = false;
  const checkMemoryPressure = () => {
    if (memoryPressureProbeInFlight) return;
    if (runtime.warmIdleSessionCount() === 0 && lastMemoryPressure === "normal") return;
    memoryPressureProbeInFlight = true;
    void probeMemoryPressure()
      .then((snap) => {
        lastMemoryPressure = snap.level;
        runtime.applyMemoryPressure(snap.level);
      })
      .catch(() => {})
      .finally(() => {
        memoryPressureProbeInFlight = false;
      });
  };
  const memoryPressureTimer = setInterval(checkMemoryPressure, 60_000);
  memoryPressureTimer.unref();
  const startSchedulingAndRecovery = () => {
    health.runIsolated("startup", "scheduler_start", () => scheduler.start());
    health.runIsolated("startup", "auto_resume_start", () => autoResume.onHostStarted());
  };
  if (options.probeOnStart === false) startSchedulingAndRecovery();
  else if (executors.hasHydrated() && !executors.hasProbing()) {
    startSchedulingAndRecovery();
    void executors
      .refresh({ startup: true })
      .catch((error: unknown) => console.error("[host] background executor refresh failed:", error));
  } else
    void executors
      .refresh({ startup: true })
      .then(() => startSchedulingAndRecovery())
      .catch((error: unknown) => {
        console.error("[host] initial executor refresh failed:", error);
        startSchedulingAndRecovery();
      });

  const host: Host = {
    id: hostId,
    dataEpoch,
    instanceId,
    name: config.hostName,
    kind: "local",
    status: "online",
    version: HOST_VERSION,
    compatibility: {
      protocol: 1,
      minClientProtocol: 1,
      features: ["preferences-v1", "companion-model-pins-v1", "settings-v1"],
    },
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
  };

  // Pin shim ownership to this Host's resolved channel because Stable and Nightly may share PATH.
  const cliInstallOptions = (): CliInstallServiceOptions => ({
    dataDir: config.dataDir,
    home: nativeSyncHome,
    env: nativeSyncEnv,
    platform: runtimeManager.platform,
    profileCatalog,
    distribution,
    ...(options.cliInstallDir ? { installDir: options.cliInstallDir } : {}),
  });

  const defaultProductHome = resolve(nativeSyncHome, distribution === "nightly" ? ".ramulus-nightly" : ".ramulus");
  const usingDefaultProductHome =
    runtimeManager.platform === "win32" || runtimeManager.platform === "darwin"
      ? config.home.toLowerCase() === defaultProductHome.toLowerCase()
      : config.home === defaultProductHome;
  const shouldAutoReconcileCli =
    options.autoReconcileCli === true ||
    (options.autoReconcileCli !== false &&
      !process.env.VITEST &&
      env.NODE_ENV !== "test" &&
      env.RAMULUS_CLI_AUTO_RECONCILE !== "0" &&
      !options.env &&
      !explicitNativeSyncHome &&
      (usingDefaultProductHome || Boolean(options.cliInstallDir || env.RAMULUS_CLI_INSTALL_DIR?.trim())) &&
      !isSourceDevCliEntry(resolveCliEntry(nativeSyncEnv)));
  if (shouldAutoReconcileCli) {
    health.runIsolated("startup", "cli_path_reconcile", () => {
      reconcileManagedCliShims(cliInstallOptions());
    });
  }

  let cachedCliStatus: { value: ReturnType<typeof inspectCliInstallStatus>; at: number } | null = null;
  const CLI_STATUS_CACHE_TTL_MS = 15_000;
  const getCliInstallStatus = (fresh = false) => {
    const now = Date.now();
    if (!fresh && cachedCliStatus && now - cachedCliStatus.at < CLI_STATUS_CACHE_TTL_MS) {
      return cachedCliStatus.value;
    }
    const value = inspectCliInstallStatus(cliInstallOptions());
    cachedCliStatus = { value, at: now };
    return value;
  };

  const serviceProxy = new WorkspaceServiceProxy({
    publicBaseDomain: env.RAMULUS_SERVICE_PROXY_DOMAIN?.trim() || null,
    isReservedPort: (port) => (boundPort > 0 && port === boundPort) || port === config.port,
    ...(options.runtime?.now ? { now: options.runtime.now } : {}),
  });

  const resourceTelemetry = new ResourceTelemetryCollector({
    collectGroups: (): readonly ProcessIdentityRef[] => {
      const refs: ProcessIdentityRef[] = [];
      const ptyStatus = terminals.holderStatus();
      if (ptyStatus.connected && ptyStatus.holderPid) {
        refs.push({ pid: ptyStatus.holderPid, group: "pty-holder" });
      }
      const agStatus = agentHolderStatus();
      if (agStatus.connected && agStatus.holderPid) {
        refs.push({ pid: agStatus.holderPid, group: "agent-holder" });
      }
      for (const t of terminals.list()) {
        if (!t.running) continue;
        const internal = terminals.get(t.id);
        const pid = internal?.holderPid ?? internal?.pty?.pid ?? null;
        if (pid && pid > 0) refs.push({ pid, startTimeMs: t.createdAt ?? null, group: "terminals" });
      }
      return refs;
    },
    getEventLoop: () => {
      eventLoopMonitor.noteActivity();
      return eventLoopMonitor.snapshot();
    },
    getGitLimiter: () => hostGitLimiter.getMetrics(),
    getWatcher: () => workspaceWatcher.getDiagnostics(),
    getMemoryPressure: () => probeMemoryPressure().catch(() => null),
  });
  eventLoopMonitor.start(
    () =>
      resourceTelemetry.isSampling ||
      runtime.hasInteractiveWork() ||
      companion.dispatcher.getCapacityCounts().active > 0,
  );

  return {
    config,
    health,
    hostId,
    hostName: config.hostName,
    companionsDir,
    companion,
    cliShimDir,
    cliVersion: HOST_VERSION,
    cliInstallOptions,
    getCliInstallStatus,
    installCliToPath: (input) => {
      cachedCliStatus = null;
      return installCliToPath(cliInstallOptions(), input);
    },
    uninstallCliFromPath: () => {
      cachedCliStatus = null;
      return uninstallCliFromPath(cliInstallOptions());
    },
    runtimeManager,
    identity,
    devices,
    remoteAccess,
    cloudAccount,
    push,
    notifications,
    continuity,
    agentAccess,
    scopeCache,
    caches,
    workspaceWatcher,
    eventLoopMonitor,
    resourceTelemetry,
    profileCatalog,
    libraryCatalog,
    skillStore,
    projectSync,
    libraryPlugins,
    nativeSync,
    mcpOAuth,
    mcpHealth,
    mcpRouter,
    mcpMarket,
    composio,
    skillsSource,
    voice,
    usage,
    dataPortability,
    onLibraryChanged,
    onLibrarySkillSaved,
    onLibrarySkillRemoved,
    worktrees,
    gitClones,
    worktreeDiscovery,
    peers,
    orchestration,
    setBoundPort: (port) => {
      if (Number.isInteger(port) && port > 0) {
        boundPort = port;
        remoteAccess.setBoundPort(port);
      }
    },
    setAgentSocketPath: (path) => {
      agentSocketPath = path?.trim() || null;
    },
    setRelayRoute: (route) => {
      relayRoutes = route ? [route] : [];
      cloudAccount.notifyRoutesChanged();
    },
    setRelayRoutes: (routes) => {
      relayRoutes = [...routes];
      cloudAccount.notifyRoutesChanged();
    },
    resolveWorkspaceDirectory,
    closeWorkspaceTerminals: (wsId: string) => {
      terminals.closeByWorkspace(wsId);
    },
    closeWorkspaceRuntimeSessions,
    closeAgentRuntimeSessions,
    repo,
    attachments,
    genui,
    checkpoints,
    toolOutputs,
    githubAvatars,
    siteIcons,
    vault,
    profiles,
    accountPools,
    profileDiscovery,
    profileImport,
    authResolver,
    authService,
    executors,
    customAgents,
    slashCommands,
    agentSoftware,
    extensions,
    externalAuth: options.externalAuth,
    policyProvider: options.policyProvider,
    auditSink: options.auditSink,
    computerIpc,
    computer,
    browser,
    mediaBroker,
    runtime,
    autoResume,
    specs,
    history,
    scheduler,
    terminals,
    waitForPtyHolderReady: () => ptyHolderReadyPromise,
    agentHolder: agentHolderClient,
    waitForAgentHolderReady: () => agentHolderReadyPromise,
    agentHolderStatus,
    agentHolderDoctorCheck,
    commandOutputs,
    serviceProxy,
    terminalWs,
    auth,
    token,
    snapshot(
      reportProjection = "latest",
      options?: {
        archivedLimit?: number;
        deferHeavy?: boolean;
        onlyDeferred?: "operator" | "scoped";
        notificationsLimit?: number;
      },
    ) {
      // Read everything at one seq inside a transaction so the snapshot and ?since= line up.
      // Every non-core slice is isolated via `health.safeSlice` so a fault in one subsystem never 500s `/api/snapshot`.
      const archivedLimit = Math.max(0, Math.min(200, Math.trunc(options?.archivedLimit ?? 200)));
      const deferHeavy = options?.deferHeavy === true;
      const onlyDeferred = !deferHeavy && !!options?.onlyDeferred;
      const notificationsLimit = options?.notificationsLimit;
      return db.transaction(() => {
        const projects = repo.projects();
        const workspaces = repo.workspaces();
        const library = deferHeavy
          ? []
          : health.safeSlice(
              "library",
              () => repo.library(),
              () => [],
            );
        const assignments = health.safeSlice(
          "assignments",
          () => repo.snapshotAssignments(hostId, dataEpoch),
          () => [],
        );
        const reports = deferHeavy
          ? []
          : health.safeSlice(
              "reports",
              () => (reportProjection === "all" ? repo.reports() : repo.snapshotReports(assignments)),
              () => [],
            );
        // The only deferred consumers of the Agent list are the assignment and
        // report visibility predicates. Preserve all related IDs in the same read.
        const scopedIds = new Set<string>();
        if (onlyDeferred && options?.onlyDeferred === "scoped") {
          for (const assignment of assignments) {
            scopedIds.add(assignment.fromAgent.agentId);
            if (assignment.toAgent) scopedIds.add(assignment.toAgent.agentId);
          }
          for (const report of reports) scopedIds.add(report.agentId);
        }
        const agentSlice = onlyDeferred
          ? { agents: repo.activeAgentsById(scopedIds) }
          : repo.snapshotAgents(archivedLimit);
        const executorBindings = deferHeavy
          ? []
          : health.safeSlice(
              "executorBindings",
              () => repo.executorBindings(),
              () => [],
            );
        const companionSlice = onlyDeferred
          ? {
              companionDefaults: health.safeSlice(
                "companion",
                () => repo.companionDefaults() ?? createDefaultHostCompanionDefaults(hostId, 0),
                () => createDefaultHostCompanionDefaults(hostId, 0),
              ),
              companions: [],
              primaryCompanionId: null,
              companionPermissions: [],
            }
          : health.safeSlice(
              "companion",
              () => companion.snapshotData(),
              () => ({
                companionDefaults: createDefaultHostCompanionDefaults(hostId, 0),
                companions: [],
                primaryCompanionId: null,
                companionPermissions: [],
              }),
            );
        return {
          seq: repo.lastSeq(),
          host,
          executors: onlyDeferred
            ? []
            : health.safeSlice(
                "executors",
                () => executors.list(),
                () => [],
              ),
          projects,
          workspaces,
          ...agentSlice,
          library,
          librarySettings: onlyDeferred
            ? DEFAULT_LIBRARY_SETTINGS
            : health.safeSlice(
                "librarySettings",
                () => repo.librarySettings(),
                () => DEFAULT_LIBRARY_SETTINGS,
              ),
          schedules: onlyDeferred
            ? []
            : health.safeSlice(
                "schedules",
                () => scheduler.schedules(),
                () => [],
              ),
          runs: deferHeavy
            ? []
            : health.safeSlice(
                "runs",
                () => scheduler.recentRuns(),
                () => [],
              ),
          ...companionSlice,
          assignments,
          reportProjection,
          reports,
          crossQuestions: onlyDeferred
            ? []
            : health.safeSlice(
                "crossQuestions",
                () => repo.crossQuestions(),
                () => [],
              ),
          worktreeOps: onlyDeferred
            ? []
            : health.safeSlice(
                "worktreeOps",
                () => repo.worktreeOps(),
                () => [],
              ),
          peerHosts: onlyDeferred
            ? []
            : health.safeSlice(
                "peerHosts",
                () => peers.list(),
                () => [],
              ),
          computerSessions: onlyDeferred
            ? []
            : health.safeSlice(
                "computerSessions",
                () => repo.computerSessions(),
                () => [],
              ),
          terminals: onlyDeferred
            ? []
            : health.safeSlice(
                "terminals",
                () => terminals.list(),
                () => [],
              ),
          browserSessions: onlyDeferred
            ? []
            : health.safeSlice(
                "browserSessions",
                () => repo.browserSessions(),
                () => [],
              ),
          computerSettings: onlyDeferred
            ? DEFAULT_COMPUTER_SETTINGS
            : health.safeSlice(
                "computerSettings",
                () => repo.computerSettings(),
                () => DEFAULT_COMPUTER_SETTINGS,
              ),
          vaultCredentials: deferHeavy
            ? []
            : health.safeSlice(
                "vaultCredentials",
                () => vault.list({ projects, workspaces, library, executorBindings }),
                () => [],
              ),
          agentProfiles: deferHeavy
            ? []
            : health.safeSlice(
                "agentProfiles",
                () => profiles.list(),
                () => [],
              ),
          executorBindings,
          accountPools: deferHeavy
            ? []
            : health.safeSlice(
                "accountPools",
                () => accountPools.list(),
                () => [],
              ),
          specs: deferHeavy
            ? []
            : health.safeSlice(
                "specs",
                () => repo.specs(),
                () => [],
              ),
          notifications: health.safeSlice(
            "notifications",
            () => {
              if (deferHeavy && notificationsLimit !== undefined && notificationsLimit > 0) {
                const unread = notifications.list({ unreadOnly: true, limit: notificationsLimit }).notifications;
                if (unread.length >= notificationsLimit) return unread.slice(0, notificationsLimit);
                const recent = notifications.list({ limit: notificationsLimit }).notifications;
                const seen = new Set(unread.map((n) => n.id));
                const merged = [...unread];
                for (const item of recent) {
                  if (seen.has(item.id)) continue;
                  merged.push(item);
                  if (merged.length >= notificationsLimit) break;
                }
                return merged;
              }
              return notifications.list({ limit: 150 }).notifications;
            },
            () => [],
          ),
          userPreferences: onlyDeferred
            ? null
            : health.safeSlice(
                "userPreferences",
                () => repo.userPreferences(),
                () => null,
              ),
          permissionSettings: onlyDeferred
            ? undefined
            : health.safeSlice(
                "permissionSettings",
                () => repo.permissionSettings(),
                () => undefined,
              ),
          autoResumeSettings: onlyDeferred
            ? undefined
            : health.safeSlice(
                "autoResumeSettings",
                () => repo.autoResumeSettings(),
                () => undefined,
              ),
          worktreeDiscoverySettings: onlyDeferred
            ? undefined
            : health.safeSlice(
                "worktreeDiscoverySettings",
                () => repo.worktreeDiscoverySettings(),
                () => undefined,
              ),
          pendingPreviews: onlyDeferred
            ? {}
            : health.safeSlice(
                "pendingPreviews",
                () => repo.openPendingPreviews(new Set(agentSlice.agents.map((a) => a.id))),
                () => ({}),
              ),
        };
      })();
    },
    observeLocalActivity() {
      const safeNum = (label: string, fn: () => number): number => {
        try {
          return fn();
        } catch (error) {
          health.record({
            subsystem: "observation",
            code: label,
            severity: "warn",
            detail: formatHostError(error),
          });
          // Missing activity is not evidence of idleness. Fail only this observation.
          throw error;
        }
      };
      let activeList: Array<{ id: string; title: string; executor: string; state: "running" | "waiting" | "pending" }> =
        [];
      try {
        activeList = repo.db
          .stmt<[], { id: string; title: string; executor: string; state: "running" | "waiting" | "pending" }>(
            "SELECT id, title, executor, state FROM agents WHERE archived = 0 AND state IN ('running', 'waiting', 'pending')",
          )
          .all();
      } catch (error) {
        health.record({
          subsystem: "observation",
          code: "active_agents",
          severity: "warn",
          detail: formatHostError(error),
        });
        throw error;
      }
      const pendingAgents = safeNum("pending_agents", () => countPendingAgents(db));
      const activeAgentIds = new Set(activeList.map((a) => a.id));
      const companionBusy = safeNum("companion_capacity", () => {
        const companionCounts = companion.dispatcher.getCapacityCounts();
        return companionCounts.active + companionCounts.queued;
      });
      const liveRuns = safeNum(
        "live_runs",
        () =>
          schedulingRepo
            .liveRuns()
            .filter(
              (r) =>
                (r.run.status === "starting" || r.run.status === "running" || r.run.status === "stopping") &&
                (!r.run.agentId || !activeAgentIds.has(r.run.agentId)),
            ).length,
      );
      const liveComputerSessions = safeNum(
        "live_computer_sessions",
        () =>
          repo.db
            .stmt<[], { n: number }>(
              "SELECT COUNT(*) AS n FROM computer_sessions WHERE state IN ('observing', 'agent_acting', 'human_control', 'handoff_waiting')",
            )
            .get()?.n ?? 0,
      );
      const liveTerminals = safeNum("live_terminals", () => terminals.nonPersistentActiveCount());
      const liveBrowserSessions = safeNum(
        "live_browser_sessions",
        () =>
          repo.db
            .stmt<[], { n: number }>(
              "SELECT COUNT(*) AS n FROM runtime_browser_sessions WHERE state IN ('agent_acting', 'human_control', 'handoff_waiting')",
            )
            .get()?.n ?? 0,
      );
      const busyJobs = companionBusy + liveRuns + liveComputerSessions + liveTerminals + liveBrowserSessions;
      let nextScheduleAt: number | null = null;
      try {
        for (const schedule of scheduler.schedules()) {
          if (!schedule.enabled || schedule.deletedAt !== null || schedule.nextAt === null) continue;
          if (nextScheduleAt === null || schedule.nextAt < nextScheduleAt) {
            nextScheduleAt = schedule.nextAt;
          }
        }
      } catch (error) {
        health.record({
          subsystem: "observation",
          code: "next_schedule",
          severity: "warn",
          detail: formatHostError(error),
        });
      }
      return {
        activeAgents: activeList.length,
        pendingAgents,
        busyJobs,
        activeTerminals: liveTerminals,
        activeBrowsers: liveBrowserSessions,
        activeComputers: liveComputerSessions,
        nextScheduleAt,
        activeAgentSummaries: activeList.slice(0, 12).map((agent) => ({
          id: agent.id,
          title: agent.title.slice(0, 120),
          executor: agent.executor,
          state: agent.state,
        })),
      };
    },
    runtimeItems: (agentId) => runtime.items(agentId),
    runtimeItemsForTurns: (agentId, turnIds, includePendingFollowUps = true) =>
      runtime.overlayLive(repo.itemsForTurns(agentId, turnIds, includePendingFollowUps)),
    runtimeItem: (agentId, itemId) => runtime.getItem(agentId, itemId),
    runtimeLiveItems: (agentId) => runtime.liveItems(agentId),
    async close() {
      await studioRuntime(this).shutdown();
      if (startupGcTimer) {
        clearTimeout(startupGcTimer);
        startupGcTimer = null;
      }
      maintenanceRunning = false;
      maintenanceAbort.abort();
      if (maintenanceStepTimer) {
        clearTimeout(maintenanceStepTimer);
        maintenanceStepTimer = null;
      }
      clearInterval(prune);
      clearInterval(memoryPressureTimer);
      stopLinkedFileWatcher?.();
      skillsSource.stop();
      libraryPlugins.stop();
      gitClones.cancelAll();
      await dataPortability.stopScheduler();
      unsubscribeNotificationFeed();
      unsubscribeCacheSync();
      await cloudAccount.sendGracefulOffline(800);
      cloudAccount.close();
      remoteAccess.close();
      await workspaceWatcher.closeAsync();
      worktreeDiscovery.close();
      commandOutputs.clear();
      resourceTelemetry.close();
      eventLoopMonitor.stop();
      scopeCache.clear();
      workspaceMetaCache.invalidateAll();
      workspaceTreeCache.clear();
      nativeSessionsCache.clear();
      autoResume.close();
      orchestration.close();
      scheduler.close();
      mcpOAuth.closeAll();
      await mcpRouter.closeAll();
      await executors.close();
      peers.close();
      repo.setHistoryIndexerHook(null);
      history.dispose();
      agentAccess.clearSessions();
      // Shut down MediaBroker before ComputerCoordinator closes the daemon IPC channel so
      // active `stream.close` RPCs land cleanly before the socket tears down.
      terminalWs.shutdown();
      const mediaShutdown = await Promise.allSettled([mediaBroker.shutdown()]);
      const results = [
        ...mediaShutdown,
        ...(await Promise.allSettled([
          voice.close(),
          companion.close(),
          authService.close(),
          terminals.detachAll(),
          Promise.resolve(agentHolderClient?.detach()),
          runtime.closeAll(),
          agentSoftware?.close(),
          computer.shutdown(),
          browser.shutdown(),
        ])),
      ];
      await checkpoints.waitForSettled();
      vault.close();
      try {
        await extensions.close();
      } finally {
        try {
          db.close();
        } finally {
          await walCheckpoints?.close();
        }
      }
      const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failures.length) throw new AggregateError(failures, "Host resource cleanup failed");
    },
  };
}
