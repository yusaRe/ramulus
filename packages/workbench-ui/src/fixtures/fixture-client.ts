// In-memory fake HostClient over SYNTHETIC fixture data (fixture-data.ts). It lets the Workbench run in
// Web and Desktop without a Host. Nothing here contacts an Agent, a Host or the file system; replies,
// files and terminal output are illustrative stand-ins, never product facts. Platform-neutral (no Node APIs).

import {
  type BrowserClient,
  type CompanionAvatarImportResponse,
  type CompanionAvatarUploadPayload,
  type CompanionFilesResult,
  type ComputerClient,
  type ComputerStreamConnection,
  type ContextBundleQueryOptions,
  type ConversationSearchOptions,
  FileConflictError,
  type HistoryClient,
  type HistorySearchQuery,
  type HistorySessionsQuery,
  type HostClient,
  HostRequestError,
  type TerminalStreamMessage,
} from "@ramulus/client";
import {
  getCompanionAccessory,
  getCompanionColorway,
  getCompanionSpecies,
  sanitizeCompanionSlug,
  scanMemorySecrets,
} from "@ramulus/companion";
import {
  type AccountPool,
  type AcpRegistryAgent,
  type AcpRegistryChannel,
  type Agent,
  type AgentContextDetail,
  type AgentContextView,
  type AgentProfile,
  type AgentSoftwareStatus,
  type AttachmentRef,
  type AuthSessionEvent,
  type AuthSessionView,
  type AutoResumeSettings,
  automaticApprovalOption,
  type BackupExportRequest,
  type BackupExportResult,
  type BackupRestoreRequest,
  type BackupRestoreResult,
  type BackupScheduleConfig,
  type BackupScheduleRunResult,
  type BackupScheduleUpdate,
  type BrowserProfileInfo,
  type BrowserSession,
  binaryFilePreview,
  toCompanionSummary as buildCompanionSummary,
  builtinSkillsPoliciesEqual,
  type CapabilityRoutingRecommendResponse,
  type CapabilityRoutingSettings,
  type CapabilitySlotBinding,
  type CarriedContextBundle,
  type ChangedFile,
  type ChatImportRequest,
  type ChatImportResult,
  type CliInstallActionResult,
  type CliInstallInput,
  type CliInstallStatus,
  Command,
  type CommandInput,
  type CommandType,
  CompanionAvatarPackManifest,
  CompanionCustomAvatar,
  type CompanionDelegation,
  CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryFileContent,
  type CompanionMemoryOverview,
  type CompanionMemoryRun,
  type CompanionMemoryTopicFile,
  type CompanionNotificationDelivery,
  type CompanionNotificationRule,
  type CompanionPublicMessage,
  type CompanionSummary,
  type CompanionTriggerRule,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  type ComposioStatus,
  type ComposioToolkitStatus,
  type ComputerAuditEvent,
  type ComputerFileTransferRecord,
  type ComputerLiveAnnotation,
  type ComputerLiveCredentialsStatus,
  type ComputerLiveCredentialsUpdateRequest,
  type ComputerLiveModeTransferRequest,
  type ComputerLiveOverlayUpsertRequest,
  type ComputerLiveRunnerStartRequest,
  type ComputerLiveRunnerStatus,
  type ComputerLoopTelemetryEntry,
  type ContextCarryPreset,
  type Conversation,
  type ConversationSearchHit,
  type ConversationSearchResponse,
  type CustomAcpAgent,
  type CustomAcpProbeResult,
  changeLibraryTarget,
  classifyDiscoveredWorktrees,
  collectArchivedAncestors,
  collectUnarchivedSubtree,
  companionExecutorSettings,
  companionMessagePreview,
  createDefaultCompanionInstanceConfig,
  DEFAULT_AUTO_RESUME_SETTINGS,
  DEFAULT_COMPANION_AVATAR_STYLE,
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  DEFAULT_LIBRARY_SETTINGS,
  DEFAULT_VOICE_TERMS,
  type DeviceCapability,
  type DeviceGrant,
  type DiscoveredWorktree,
  defaultPermissionPrefs,
  EXECUTOR_DISPLAY_ORDER,
  type ExecutorBinding,
  type ExecutorId,
  type ExecutorInfo,
  editLibraryEntry,
  executorDisplayRank,
  extractSnippetWithHighlights,
  type FacetCount,
  type FileContent,
  type FileCreateResult,
  type FileEntry,
  type FileRenameResult,
  type ForkFallbackReason,
  type ForkMode,
  formatGenuiDirective,
  type GenuiPublishInput,
  type GenuiSurfaceDocument,
  type GenuiSurfaceMeta,
  type GitCloneProgressEvent,
  type GlobalAgentFileContent,
  type GlobalAgentFileEntry,
  type GraphDag,
  type GraphImpact,
  type GraphLineage,
  type GraphTreeNode,
  getAgentArchiveBlocker,
  getWorkspaceArchiveBlocker,
  type HistoryExportResult,
  type HistoryFacets,
  type HistoryHasFlag,
  type HistoryHostState,
  type HistoryIndexStatus,
  type HistoryIndexStreamEvent,
  type HistoryMatchField,
  type HistoryMatchSnippet,
  type HistoryReindexResponse,
  type HistorySearchHit,
  type HistorySearchResponse,
  type HistorySessionSummary,
  type HistorySessionsResponse,
  type HistorySortBy,
  type HistoryTimeBucket,
  HostCompanionDefaults,
  type HostCredential,
  type HostEvent,
  type HostInvitation,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  type InviteRequest,
  type Item,
  type ItemOf,
  isActiveAgentState,
  isAllBuiltinSkillsEnabled,
  isBuiltinSkillEnabled,
  isLocalTtsActive,
  type LibraryEntry,
  type LibraryPluginEntry,
  type LibraryRevisionItem,
  type LibrarySyncKind,
  LOCAL_STT_MODELS,
  LOCAL_TTS_MODELS,
  type LocalSttModelId,
  type LocalSttModelStatus,
  type LocalTtsModelId,
  type LocalTtsModelStatus,
  type LocalVoiceStatus,
  libraryNativeHookEvent,
  libraryProfileAddress,
  type MarketMcpItem,
  type MarketPluginItem,
  type McpHealthReport,
  type McpMarketView,
  type McpOAuthStreamEvent,
  type ModelPreferences,
  matchingTimeBuckets,
  NativeSyncStatus,
  type NotificationClearInput,
  type NotificationListResponse,
  type NotificationReadAllInput,
  type NotificationRecord,
  normalizeBuiltinSkillsPolicy,
  normalizeRelativePath,
  type PairCode,
  type ProfilePackage,
  type ProjectWorktreeDiscovery,
  type PushTokenRegistration,
  parseCompanionFsWorkspaceId,
  parseHistoryQuery,
  parseSpecFsWorkspaceId,
  parseTimeSpec,
  patchCompanionExecutor,
  patchCompanionRoleDefaults,
  pendingFollowUps,
  permissionModeAvailable,
  presetCompanionDefaultsPatch,
  type ReadAnchor,
  type Receipt,
  type RecentTabEntry,
  type RemoteAccessConfigUpdate,
  type RemoteAccessStatus,
  type RoleArchetype,
  type RoutingSource,
  type RuntimeInstallInput,
  type RuntimeInstallResult,
  type RuntimeStatusEntry,
  resolveLibraryTarget,
  resolvePermission,
  resolveTimeBucketRange,
  type SherpaRuntimeStatus,
  type SkillPackage,
  type SlashCommand,
  type SlashCommandCatalog,
  type Snapshot,
  type StepUpStartResult,
  type StepUpStatus,
  type StepUpVerifyInput,
  type StreamDelta,
  type SuiteCategory,
  type SuitePackage,
  type SuitePreview,
  type SuitePreviewRole,
  type SystemDoctorReport,
  sanitizeHostWorktreeDiscoverySettings,
  shouldConfirmFullAccess,
  suggestWorktreeDisplayName,
  type TerminalInfo,
  type ToolOutputChunk,
  type Turn,
  titleFromText,
  type UpdateDeviceGrant,
  type UsageBudgetConfig,
  type UsageDailyBucket,
  type UsageRange,
  type UsageSourceScope,
  type UsageSummaryQuery,
  type UsageSummaryReport,
  type UserPreferencesDocument,
  type UserPreferencesPatch,
  VoiceConfig,
  type VoiceConfigUpdate,
  type VoiceDownloadMirror,
  type VoiceTranscribeResult,
  type WorkspaceCommitDetail,
  type WorktreeConflictReport,
  type WorktreeDiscoverySnapshot,
  type WorktreeDiscoveryStreamEvent,
  type WorktreeEntry,
  workspaceNameFromPath,
} from "@ramulus/core";
import {
  createFixtureState,
  FIXTURE_READ_LIMIT,
  FIXTURE_SHOWCASE_AGENT,
  FIXTURE_TRICKLE_AGENT,
  type FixtureFile,
  type FixtureNativeSession,
  type FixtureState,
  minimalFiles,
  TOOL_TRICKLE_LINES,
  WIKI_STREAM_SCRIPT,
} from "./fixture-data.ts";
import { createFixtureSpecs } from "./fixture-specs.ts";

export interface FixtureClientOptions {
  /** Delay before each request resolves, in ms. Default 120. */
  latencyMs?: number;
  /** Run the scripted streaming turn of the showcase Agent. Default true. */
  script?: boolean;
  /** Interval between scripted stream deltas, in ms. Default 90. */
  streamIntervalMs?: number;
}

export type FixtureClient = HostClient & {
  readonly synthetic: true;
  dispose(): void;
  emitGitCloneProgress?(ev: GitCloneProgressEvent): void;
};

type Observed =
  | HostEvent
  | StreamDelta
  | HistoryIndexStreamEvent
  | McpOAuthStreamEvent
  | GitCloneProgressEvent
  | WorktreeDiscoveryStreamEvent;
type EventInput = HostEvent extends infer E ? (E extends HostEvent ? Omit<E, "seq"> : never) : never;

interface Channel<T> {
  queue: T[];
  wake: (() => void) | null;
  closed: boolean;
}

/** Async generator over a push channel; ends when the signal aborts or the channel closes. */
async function* drain<T>(ch: Channel<T>, signal: AbortSignal): AsyncGenerator<T> {
  const onAbort = () => ch.wake?.();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const next = ch.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (ch.closed) return;
      await new Promise<void>((resolve) => {
        ch.wake = resolve;
      });
      ch.wake = null;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function push<T>(ch: Channel<T>, value: T) {
  ch.queue.push(value);
  ch.wake?.();
}

class Rejection extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
const reject = (code: string, message: string): never => {
  throw new Rejection(code, message);
};

const clone = <T>(v: T): T => structuredClone(v);

function fixtureVersion(file: FixtureFile): string {
  if (file.text === null) return `fixture:bin:${file.size}`;
  let h = 2166136261;
  for (let i = 0; i < file.text.length; i++) {
    h ^= file.text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fixture:${file.size}:${(h >>> 0).toString(16)}`;
}

const mainChanges: ChangedFile[] = [
  { path: "ramulus/wiki/pages/native-core.md", area: "staged", status: "M", additions: 27, deletions: 4 },
  { path: "ramulus/wiki/pages/native-core.zh-CN.md", area: "staged", status: "M", additions: 25, deletions: 4 },
  { path: "apps/desktop/src/renderer/composer.tsx", area: "unstaged", status: "M", additions: 18, deletions: 42 },
  {
    path: "apps/desktop/src/renderer/goals/goal-row.tsx",
    area: "unstaged",
    status: "A",
    additions: null,
    deletions: null,
    untracked: true,
  },
  { path: "packages/client/src/projections.ts", area: "unstaged", status: "M", additions: 41, deletions: 18 },
  { path: "apps/desktop/test/fixtures/run-fixture.ts", area: "unstaged", status: "D", additions: 0, deletions: 34 },
  { path: "DESIGN.md", area: "unstaged", status: "M", additions: 6, deletions: 2 },
];

const FIXTURE_MARKET_PLUGINS: readonly Omit<MarketPluginItem, "installed">[] = [
  {
    id: "claude:agent-sdk-dev",
    name: "agent-sdk-dev",
    title: "Agent SDK Dev (Anthropic)",
    description: "Development kit for working with the Claude Agent SDK",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "agents"],
  },
  {
    id: "claude:frontend-design",
    name: "frontend-design",
    title: "Frontend Design (Anthropic)",
    description: "Official Anthropic Claude Code plugin for distinctive web interfaces",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "design", "ui"],
  },
  {
    id: "claude:feature-dev",
    name: "feature-dev",
    title: "Feature Dev (Anthropic)",
    description: "Guided feature development with codebase exploration, architecture design, and quality review",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "workflow"],
  },
  {
    id: "claude:code-review",
    name: "code-review",
    title: "Code Review (Anthropic)",
    description: "Structured pull-request and diff review skills, hooks, and review subagents",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "git"],
  },
  {
    id: "claude:commit-commands",
    name: "commit-commands",
    title: "Commit Commands (Anthropic)",
    description: "Commands for common Git commit, push, and pull-request workflows",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "git", "workflow"],
  },
  {
    id: "claude:hookify",
    name: "hookify",
    title: "Hookify (Anthropic)",
    description: "Create custom Claude Code hooks from conversation patterns or explicit rules",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "hooks", "automation"],
  },
  {
    id: "claude:plugin-dev",
    name: "plugin-dev",
    title: "Plugin Dev (Anthropic)",
    description: "Build and validate Claude Code plugins with guidance for hooks, MCP, commands, agents, and skills",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "plugins"],
  },
  {
    id: "claude:pr-review-toolkit",
    name: "pr-review-toolkit",
    title: "PR Review Toolkit (Anthropic)",
    description: "Specialized pull-request review agents for comments, tests, error handling, types, and code quality",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "pull-requests"],
  },
  {
    id: "claude:security-guidance",
    name: "security-guidance",
    title: "Security Guidance (Anthropic)",
    description: "Security review guidance for Claude-generated code, including injection, XSS, SSRF, and secrets",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "security", "review"],
  },
  {
    id: "claude:ralph-loop",
    name: "ralph-loop",
    title: "Ralph Loop (Anthropic)",
    description: "Iterative development loops that let Claude repeatedly inspect and improve the same task",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "workflow", "iteration"],
  },
  {
    id: "claude:github",
    name: "github",
    title: "GitHub (Anthropic)",
    description: "GitHub repository management through issues, pull requests, code review, search, and MCP",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "github", "mcp"],
  },
  {
    id: "claude:playwright",
    name: "playwright",
    title: "Playwright (Anthropic)",
    description: "Browser automation and end-to-end testing through the Microsoft Playwright MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "testing", "browser"],
  },
  {
    id: "claude:superpowers",
    name: "superpowers",
    title: "Superpowers (obra)",
    description: "Complete TDD, debugging, brainstorming, planning, and code-review skill suite",
    format: "claude",
    source: "obra/superpowers",
    homepage: "https://github.com/obra/superpowers",
    tags: ["workflow", "tdd", "planning"],
  },
  {
    id: "claude:trailofbits-security",
    name: "trailofbits-skills",
    title: "Trail of Bits Security Plugins",
    description: "Security auditing, insecure-defaults, property-based testing, and static analysis plugins",
    format: "claude",
    source: "trailofbits/skills",
    homepage: "https://github.com/trailofbits/skills",
    tags: ["security", "audit", "testing"],
  },
];

interface TerminalSession {
  info: TerminalInfo;
  path: string;
  line: string;
  buffer: string;
  channels: Set<Channel<TerminalStreamMessage>>;
}

export function createFixtureClient(options: FixtureClientOptions = {}): FixtureClient {
  const latency = options.latencyMs ?? 120;
  const interval = options.streamIntervalMs ?? 90;
  const state: FixtureState = createFixtureState();
  const fixtureAvatarBlobs = new Map<string, Blob>();
  const customAcpList: CustomAcpAgent[] = [];
  const fixturePlugins: LibraryPluginEntry[] = [];
  const fixtureRegistryBase: AcpRegistryAgent[] = [
    {
      id: "kimi",
      name: "Kimi CLI",
      version: "2.8.1",
      description: "Moonshot AI's coding agent with native ACP support and thinking modes.",
      authors: ["Moonshot AI"],
      license: "Apache-2.0",
      repository: "https://github.com/MoonshotAI/kimi-cli",
      icon: "kimi",
      distribution: { uvx: { package: "kimi-cli", args: ["acp"], env: {} } },
      builtinExecutorId: "kimi",
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["uvx"],
    },
    {
      id: "kiro",
      name: "Kiro",
      version: "3.5.0",
      description: "AWS Kiro CLI coding agent with spec-driven development and native ACP.",
      authors: ["AWS"],
      license: "Apache-2.0",
      repository: "https://kiro.dev",
      icon: "kiro",
      distribution: { binary: {} },
      builtinExecutorId: "kiro",
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: [],
    },
    {
      id: "codebuddy-code",
      name: "CodeBuddy Code",
      version: "2.62.0",
      description: "Tencent Cloud CodeBuddy CLI coding agent with ACP support.",
      authors: ["Tencent Cloud"],
      license: "Proprietary",
      repository: "https://cnb.cool/tencent/codebuddy",
      icon: "codebuddy",
      distribution: { npx: { package: "@tencent-ai/codebuddy-code@2.62.0", args: ["--acp"], env: {} } },
      builtinExecutorId: "codebuddy",
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["npx"],
    },
    {
      id: "hermes",
      name: "Hermes Agent",
      version: "0.7.0",
      description: "Nous Research self-improving AI agent with persistent memory and ACP.",
      authors: ["Nous Research"],
      license: "MIT",
      repository: "https://github.com/NousResearch/hermes-agent",
      icon: "hermes",
      distribution: { uvx: { package: "hermes-agent", args: ["acp"], env: {} } },
      builtinExecutorId: "hermes",
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["uvx"],
    },
    {
      id: "qwen-code",
      name: "Qwen Code",
      version: "0.9.4",
      description: "Alibaba Cloud's official terminal coding agent with ACP support.",
      authors: ["Qwen"],
      license: "Apache-2.0",
      repository: "https://github.com/QwenLM/qwen-code",
      icon: "qwen-code",
      distribution: { npx: { package: "@qwen-code/qwen-code@0.9.4", args: ["--acp"], env: {} } },
      builtinExecutorId: null,
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["npx"],
    },
    {
      id: "factory-droid",
      name: "Factory Droid",
      version: "1.34.0",
      description: "Factory Droid CLI",
      authors: ["Factory"],
      license: "Proprietary",
      repository: "https://factory.ai",
      icon: "factory-droid",
      distribution: { npx: { package: "droid@1.34.0", args: ["exec", "--output-format", "acp-daemon"], env: {} } },
      builtinExecutorId: "factory-droid",
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["npx"],
    },
    {
      id: "kilo",
      name: "Kilo",
      version: "7.8.32",
      description: "Kilo Code",
      authors: ["Kilo Code"],
      distribution: { npx: { package: "@kilocode/cli@7.8.32", args: ["acp"], env: {} } },
      builtinExecutorId: "kilo",
      supportedChannels: ["npx"],
    },
    {
      id: "minimax-code",
      name: "MiniMax Code",
      version: "0.8.8",
      description: "MiniMax Code CLI",
      authors: ["MiniMax"],
      distribution: { npx: { package: "@minimax-ai/code-acp@0.8.8", args: ["acp"], env: {} } },
      builtinExecutorId: "minimax-code",
      supportedChannels: ["npx"],
    },
    {
      id: "mistral-vibe",
      name: "Mistral Vibe",
      version: "1.4.2",
      description: "Mistral AI's open-source terminal coding agent running over uvx ACP.",
      authors: ["Mistral AI"],
      license: "Apache-2.0",
      repository: "https://github.com/mistralai/mistral-vibe",
      icon: "mistral-vibe",
      distribution: { uvx: { package: "mistral-vibe", args: ["acp"], env: {} } },
      builtinExecutorId: null,
      installedCustomId: null,
      installedVersion: null,
      supportedChannels: ["uvx"],
    },
  ];
  const syncCustomExecutor = (agent: CustomAcpAgent) => {
    const info: ExecutorInfo = {
      id: agent.id,
      name: agent.name,
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: agent.id,
        name: agent.name,
        tagline: agent.tagline || `Custom ACP agent (${agent.command})`,
        category: "custom",
        homepage: agent.homepage ?? null,
        docsUrl: agent.homepage ?? null,
        tier: "custom",
        authTopology: agent.authTopology,
        supportsIsolatedProfiles: agent.isolateHome === true,
        nativeConfigPaths: [],
        tags: ["ACP", agent.registryId ? "ACP Registry" : "Custom"],
        icon: agent.icon ?? null,
        registryId: agent.registryId ?? null,
        registryVersion: agent.registryVersion ?? null,
        distributionKind: agent.distribution.kind,
      },
      readiness: {
        status: "ready",
        version: agent.registryVersion ?? "1.0.0",
        binary: agent.command,
        message: null,
        loginCommand: agent.loginArgs?.length ? `${agent.command} ${agent.loginArgs.join(" ")}` : null,
        models: [],
      },
      capabilities: {
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        questions: true,
        plans: true,
        cancel: true,
        steer: false,
        resume: true,
        fork: false,
        forkFromTurn: false,
        modelCatalog: agent.modelCatalog,
        compact: false,
        attachments: { images: true, files: false },
        nativeSessions: false,
      },
    };
    const idx = state.executors.findIndex((e) => e.id === agent.id);
    if (idx >= 0) state.executors[idx] = info;
    else state.executors.push(info);
    emit({ type: "executors.updated", executors: clone(state.executors) });
  };
  state.librarySettings = clone({
    ...DEFAULT_LIBRARY_SETTINGS,
    ...(state.librarySettings ?? {}),
    capabilityRouting: {
      ...DEFAULT_LIBRARY_SETTINGS.capabilityRouting,
      ...(state.librarySettings?.capabilityRouting ?? {}),
    },
  });

  // Seed capability-routing / archetype metadata onto synthetic fixture assignments, delegation cards, and custom library items.
  const seededAsgnRouting: Record<
    string,
    {
      archetype: RoleArchetype;
      routingSource: RoutingSource;
      routingReason: string;
      heterogeneousWith: string | null;
      degradedReason: string | null;
    }
  > = {
    "asgn-cite": {
      archetype: "critic",
      routingSource: "heterogeneous-review",
      routingReason: "Heterogeneous review avoiding worker (claude)",
      heterogeneousWith: "worker",
      degradedReason: null,
    },
    "asgn-zh": {
      archetype: "builder",
      routingSource: "capability-slot",
      routingReason: "Capability slot (builder -> claude)",
      heterogeneousWith: null,
      degradedReason: null,
    },
    "asgn-scroll": {
      archetype: "scout",
      routingSource: "degraded-fallback",
      routingReason: "gemini needs sign-in; fell back to inherited executor",
      heterogeneousWith: null,
      degradedReason: "Gemini CLI requires sign-in",
    },
    "asgn-linux": {
      archetype: "critic",
      routingSource: "explicit",
      routingReason: "Explicit cross-host assignment",
      heterogeneousWith: "worker",
      degradedReason: null,
    },
  };
  for (const asgn of state.assignments) {
    const meta = seededAsgnRouting[asgn.id];
    if (meta) Object.assign(asgn, meta);
  }
  const wikiConv = state.conversations["a-wiki"];
  if (wikiConv) {
    for (const item of wikiConv.items) {
      if (item.kind === "delegation") {
        const meta = seededAsgnRouting[item.assignmentId];
        if (meta) Object.assign(item, meta);
      }
    }
  }
  for (const entry of state.library) {
    if (entry.id === "lib-profile-1" && entry.resource.kind === "profile") {
      entry.resource.archetype = entry.resource.archetype ?? "critic";
      entry.resource.preferHeterogeneousFrom = entry.resource.preferHeterogeneousFrom ?? ["worker"];
    } else if (entry.id === "lib-suite-1" && entry.resource.kind === "suite") {
      entry.resource.category = entry.resource.category ?? "delivery";
      entry.resource.whenToUse =
        entry.resource.whenToUse ?? "Structured implementation and heterogeneous verification in isolated worktrees.";
      entry.resource.starters = entry.resource.starters ?? [
        {
          label: "Build + cross-verify feature",
          prompt: "Implement the requested change in a worktree and pass independent security/lint review.",
        },
      ];
      for (const p of entry.resource.profiles) {
        if (!p.archetype) {
          if (p.name === "coordinator") p.archetype = "planner";
          else if (p.name === "security-reviewer") {
            p.archetype = "critic";
            p.preferHeterogeneousFrom = p.preferHeterogeneousFrom ?? ["worker"];
          } else if (p.name === "worker") p.archetype = "builder";
        }
      }
    }
  }

  const getReadyExecutors = (): ExecutorInfo[] =>
    state.executors
      .filter((e) => e.readiness.status === "ready")
      .slice()
      .sort((a, b) => executorDisplayRank(a.id) - executorDisplayRank(b.id));

  const executorDisplayName = (id: ExecutorId | null): string =>
    id ? (state.executors.find((e) => e.id === id)?.name ?? id) : "None";

  const isExecutorReady = (id: ExecutorId | null | undefined): id is ExecutorId =>
    !!id && state.executors.some((e) => e.id === id && e.readiness.status === "ready");

  const executorUnavailableReason = (id: ExecutorId): string => {
    const info = state.executors.find((e) => e.id === id);
    if (!info) return `${id} is not configured`;
    if (info.readiness.status === "needs-login") return `${info.name} requires sign-in`;
    if (info.readiness.status === "not-installed") return `${info.name} is not installed`;
    return `${info.name} is ${info.readiness.status}`;
  };

  const resolveRoleRoutingForFixture = (
    suite: SuitePackage,
    profile: ProfilePackage,
    cr: CapabilityRoutingSettings,
    parentExecutor: ExecutorId | null,
    resolvedByRole: Map<string, ExecutorId | null>,
  ): SuitePreviewRole => {
    const readyList = getReadyExecutors();
    const readyIds = readyList.map((e) => e.id);
    const readyFallback =
      parentExecutor && isExecutorReady(parentExecutor) ? parentExecutor : (readyIds[0] ?? parentExecutor ?? null);
    const pickFirstReady = (exclude: Set<string>): ExecutorId | null => readyIds.find((id) => !exclude.has(id)) ?? null;

    const archetype = (profile.archetype ?? null) as RoleArchetype | null;
    const isEntry = suite.orchestration.entryProfile === profile.name;
    const suiteOverride = cr.suiteOverrides?.[suite.name]?.[profile.name];
    const slot = cr.enabled && archetype ? cr.slots?.[archetype] : undefined;

    let candidateExecutor: ExecutorId | null = null;
    let candidateModel: string | null = profile.model ?? null;
    let candidateEffort: string | null = profile.effort ?? null;
    let routingSource: RoutingSource = "inherited";
    let routingReason = parentExecutor
      ? `Inherited from parent (${executorDisplayName(parentExecutor)})`
      : "Default ready Agent";
    let fallbackPolicy: "inherit" | "any-ready" = "inherit";
    let heterogeneousWith: string | null = null;
    let degradedReason: string | null = null;

    if (suiteOverride && (suiteOverride.executor || suiteOverride.model || suiteOverride.effort)) {
      candidateExecutor = suiteOverride.executor ?? parentExecutor ?? readyFallback;
      candidateModel = suiteOverride.model ?? candidateModel;
      candidateEffort = suiteOverride.effort ?? candidateEffort;
      fallbackPolicy = suiteOverride.fallback ?? "inherit";
      routingSource = "suite-override";
      routingReason = `Suite override (${executorDisplayName(candidateExecutor)})`;
    } else if (profile.executor) {
      candidateExecutor = profile.executor;
      routingSource = "profile";
      routingReason = `Profile pinned (${executorDisplayName(candidateExecutor)})`;
    } else if (slot && slot.executor) {
      candidateExecutor = slot.executor;
      candidateModel = slot.model ?? candidateModel;
      candidateEffort = slot.effort ?? candidateEffort;
      fallbackPolicy = slot.fallback ?? "inherit";
      routingSource = "capability-slot";
      routingReason = `Capability slot (${archetype} → ${executorDisplayName(candidateExecutor)})`;
    }

    const heteroTargets =
      profile.preferHeterogeneousFrom && profile.preferHeterogeneousFrom.length > 0
        ? profile.preferHeterogeneousFrom
        : cr.preferHeterogeneousReview && archetype === "critic"
          ? suite.profiles
              .filter((p) => p.archetype === "builder" || p.name === "worker" || p.name === "implementer")
              .map((p) => p.name)
          : [];

    if (
      cr.enabled &&
      cr.preferHeterogeneousReview &&
      heteroTargets.length > 0 &&
      !suiteOverride?.executor &&
      !profile.executor
    ) {
      const exclude = new Set<string>();
      const matchedRoles: string[] = [];
      for (const t of heteroTargets) {
        const execId = resolvedByRole.get(t);
        if (execId) {
          exclude.add(execId);
          matchedRoles.push(t);
        }
      }
      if (exclude.size > 0 && (!candidateExecutor || exclude.has(candidateExecutor))) {
        const alt = pickFirstReady(exclude);
        if (alt) {
          candidateExecutor = alt;
          routingSource = "heterogeneous-review";
          heterogeneousWith = matchedRoles[0] ?? heteroTargets[0] ?? null;
          routingReason = `Heterogeneous review avoiding ${heterogeneousWith} (${executorDisplayName(alt)})`;
        }
      }
    }

    if (!candidateExecutor) {
      candidateExecutor = readyFallback;
      routingSource = "inherited";
      routingReason = parentExecutor
        ? `Inherited from parent (${executorDisplayName(parentExecutor)})`
        : readyFallback
          ? `Default ready Agent (${executorDisplayName(readyFallback)})`
          : "No ready Agent detected";
    }

    if (candidateExecutor && !isExecutorReady(candidateExecutor)) {
      degradedReason = executorUnavailableReason(candidateExecutor);
      const fb =
        fallbackPolicy === "any-ready"
          ? (readyIds[0] ?? null)
          : parentExecutor && isExecutorReady(parentExecutor)
            ? parentExecutor
            : (readyIds[0] ?? null);
      candidateExecutor = fb;
      routingSource = "degraded-fallback";
      routingReason = fb
        ? `${degradedReason}; fell back to ${executorDisplayName(fb)}`
        : `${degradedReason}; no ready fallback`;
    }

    return {
      role: profile.name,
      description: profile.description,
      access: profile.access,
      archetype,
      isEntry,
      resolvedExecutor: candidateExecutor,
      resolvedModel: candidateModel,
      resolvedEffort: candidateEffort,
      routingSource,
      routingReason,
      heterogeneousWith,
      degradedReason,
      ready: isExecutorReady(candidateExecutor),
      requiredHostTags: profile.requiredHostTags ?? [],
    };
  };
  /** Mirrors the Host `buildCompanionSummary` projection over the in-memory fixture tables. */
  const toCompanionSummary = (config: CompanionInstanceConfig): CompanionSummary => {
    const companionId = config.companionId;
    const messages = state.companionMessages[companionId] ?? [];
    const delegations = (state.companionDelegations[companionId] ?? []).filter(
      (d) => d.fromCompanion.companionId === companionId || d.toCompanion.companionId === companionId,
    );
    let latestMessage: CompanionSummary["latestMessage"] = null;
    for (const msg of [...messages].sort((a, b) => b.seq - a.seq)) {
      latestMessage = companionMessagePreview(msg);
      if (latestMessage) break;
    }
    return buildCompanionSummary(config, {
      activeWorkerCount: (state.companionWorkers[companionId] ?? []).filter((w) =>
        ["queued", "running", "idle"].includes(w.status),
      ).length,
      activeDelegationCount: delegations.filter((d) =>
        ["pending_delivery", "accepted", "running", "needs_input"].includes(d.status),
      ).length,
      unreadCount: 0,
      blockingCount:
        delegations.filter((d) => d.status === "needs_input").length +
        messages.filter((m) => m.intent === "question" && m.choices.length > 0 && !m.choices.some((c) => c.chosen))
          .length,
      latestActivityAt: messages.reduce<number | null>(
        (max, m) => (max === null || m.createdAt > max ? m.createdAt : max),
        null,
      ),
      latestMessage,
    });
  };
  const log: HostEvent[] = [];
  const observers = new Set<Channel<Observed>>();
  const receipts = new Map<string, Promise<Receipt>>();
  const terminals = new Map<string, TerminalSession>();
  for (const info of state.terminals ?? []) {
    const wsObj = state.workspaces.find((w) => w.id === info.workspaceId);
    terminals.set(info.id, {
      info: clone(info),
      path: info.cwd ?? wsObj?.path ?? "/workspace",
      line: "",
      buffer: `$ ${info.command ?? "zsh"}\r\n[${info.name ?? info.title}] ready\r\n$ `,
      channels: new Set(),
    });
  }
  const attachments = new Map<
    string,
    { workspaceId: string; ref: AttachmentRef; blob: Blob; thumbBlob?: Blob; etag: string }
  >();
  const genuiSurfaces = new Map<string, GenuiSurfaceDocument>();
  let genuiSeq = 1;
  const changesByWorkspace = new Map<string, ChangedFile[]>([["w-main", clone(mainChanges)]]);
  const commitsByWorkspace = new Map<string, WorkspaceCommitDetail[]>([
    [
      "w-main",
      [
        {
          hash: "bf5f6ff4e2a198c0b3a4d1122e33445566778899",
          shortHash: "bf5f6ff",
          subject: "feat: simplify workspace changes and add commit history",
          body: "Unifies staged and unstaged views into one streamlined Changes list with inline Commits browsing.",
          authorName: "Ramulus",
          authoredAt: Date.now() - 42 * 60_000,
          files: [
            { path: "packages/workbench-ui/src/workbench/ChangesPanel.tsx", status: "M", additions: 84, deletions: 41 },
            { path: "packages/workbench-ui/src/workbench/changes.css", status: "M", additions: 38, deletions: 19 },
          ],
        },
        {
          hash: "1f8a0a6c7b5d34210099887766554433221100aa",
          shortHash: "1f8a0a6",
          subject: "feat: expand Ramulus workflows and refine native clients",
          body: "",
          authorName: "Ramulus",
          authoredAt: Date.now() - 6 * 3_600_000,
          files: [
            { path: "apps/host/src/workspace/changes.ts", status: "M", additions: 62, deletions: 8 },
            { path: "packages/client/src/host-client.ts", status: "M", additions: 24, deletions: 4 },
            { path: "docs/en/product/phase-1.md", status: "A", additions: 45, deletions: 0 },
          ],
        },
        {
          hash: "a63bba8091f2e3d4c5b6a7890123456789abcdef",
          shortHash: "a63bba8",
          subject: "refactor: polish responsive sidebar transitions",
          body: "",
          authorName: "Ramulus",
          authoredAt: Date.now() - 28 * 3_600_000,
          files: [{ path: "packages/workbench-ui/src/styles/shell.css", status: "M", additions: 19, deletions: 12 }],
        },
      ],
    ],
  ]);
  let commitCounter = 1;
  let userPreferences: UserPreferencesDocument | null = null;
  let permissionSettings = { revision: 0, prefs: defaultPermissionPrefs() };
  function defaultMode(workspaceId: string, executorId: string) {
    const { prefs } = permissionSettings;
    const { desired } = resolvePermission({ prefs, workspaceId, executorId, surface: "workbench" });
    return desired === "full" && shouldConfirmFullAccess(prefs, workspaceId) ? "ask" : desired;
  }
  let autoResumeSettings: AutoResumeSettings = { ...DEFAULT_AUTO_RESUME_SETTINGS };
  let worktreeDiscoverySettings: HostWorktreeDiscoverySettings = clone(DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS);
  const fixturePrimaryRepoKey = state.workspaces.find((w) => w.id === "w-main")?.git?.repoKey ?? "aaaa1111bbbb2222";
  const fixtureDiskWorktrees: DiscoveredWorktree[] = [
    {
      path: "~/dev/ramulus-hotfix-auth",
      branch: "fix/session-timeout",
      headCommit: "c7e912a",
      primary: false,
      detached: false,
      locked: false,
      repoKey: fixturePrimaryRepoKey,
      sourceWorkspaceId: "w-main",
      sourceWorkspaceName: "主检出",
      suggestedName: "fix/session-timeout",
      updatedAt: Date.now() - 15 * 60_000,
    },
    {
      path: "~/dev/ramulus-verification/smoke-run/wt",
      branch: "verify/smoke-run",
      headCommit: "4f21d0b",
      primary: false,
      detached: false,
      locked: false,
      repoKey: fixturePrimaryRepoKey,
      sourceWorkspaceId: "w-main",
      sourceWorkspaceName: "主检出",
      suggestedName: "verify/smoke-run",
      updatedAt: Date.now() - 42 * 60_000,
    },
    {
      path: "~/dev/ramulus-bisect",
      branch: null,
      headCommit: "a4b82c1",
      primary: false,
      detached: true,
      locked: false,
      repoKey: fixturePrimaryRepoKey,
      sourceWorkspaceId: "w-main",
      sourceWorkspaceName: "主检出",
      suggestedName: "ramulus-bisect",
      updatedAt: Date.now() - 90 * 60_000,
    },
  ];

  const adoptFixtureWorktree = (
    projectId: string,
    path: string,
    name: string | null | undefined,
    sourceWorkspaceId: string,
    now: number,
  ) => {
    const existing = state.workspaces.find((w) => w.path === path && !w.archived);
    if (existing) return existing;
    const disk = fixtureDiskWorktrees.find((d) => d.path === path);
    const source = state.workspaces.find((w) => w.id === sourceWorkspaceId) ?? state.workspaces[0];
    const id = uid("w-wt");
    const displayName = name?.trim() || disk?.suggestedName || suggestWorktreeDisplayName(disk?.branch ?? null, path);
    const w = {
      id,
      projectId,
      hostId: state.host.id,
      name: displayName,
      path,
      branch: disk?.branch ?? "adopted",
      primary: false,
      worktree: true,
      originWorkspaceId: source?.id ?? null,
      role: null,
      unavailable: null,
      archived: false,
      createdAt: now,
      ...(source?.git
        ? {
            git: {
              ...source.git,
              headCommit: disk?.headCommit ?? source.git.headCommit,
              detached: disk?.detached ?? false,
            },
          }
        : {}),
    };
    state.workspaces.push(w);
    state.files[id] = minimalFiles(displayName);
    emit({ type: "workspace.upserted", workspace: clone(w) });
    return w;
  };

  const computeFixtureDiscovery = (opts?: { projectId?: string; autoAdopt?: boolean }): WorktreeDiscoverySnapshot => {
    const now = Date.now();
    const targetProjects = state.projects.filter((p) => !p.personal && (!opts?.projectId || p.id === opts.projectId));
    const projects: ProjectWorktreeDiscovery[] = [];
    for (const project of targetProjects) {
      const projectWs = state.workspaces.filter(
        (w) => w.projectId === project.id && !w.archived && !w.unavailable && w.hostId === state.host.id,
      );
      const repoKeys = new Set(projectWs.map((w) => w.git?.repoKey).filter((k): k is string => Boolean(k)));
      if (repoKeys.size === 0) continue;
      if (worktreeDiscoverySettings.mode === "off") {
        projects.push({
          projectId: project.id,
          hostId: state.host.id,
          candidates: [],
          ignored: [],
          prunableCount: 0,
          repoCount: repoKeys.size,
          watchingCount: 0,
          autoAdoptedCount: 0,
          autoAdoptCapped: false,
          scannedAt: now,
          scanDurationMs: 0.2,
        });
        continue;
      }
      const knownPaths = new Set(state.workspaces.filter((w) => w.hostId === state.host.id).map((w) => w.path));
      const unmanaged = fixtureDiskWorktrees.filter((d) => repoKeys.has(d.repoKey) && !knownPaths.has(d.path));
      const classified = classifyDiscoveredWorktrees(unmanaged, worktreeDiscoverySettings);
      let autoAdoptedCount = 0;
      let candidates = classified.candidates;
      if (opts?.autoAdopt && worktreeDiscoverySettings.mode === "auto" && candidates.length > 0) {
        for (const item of candidates) {
          adoptFixtureWorktree(project.id, item.path, item.suggestedName, item.sourceWorkspaceId, now);
          autoAdoptedCount += 1;
        }
        candidates = [];
      }
      projects.push({
        projectId: project.id,
        hostId: state.host.id,
        candidates,
        ignored: classified.ignored,
        prunableCount: 0,
        repoCount: repoKeys.size,
        watchingCount: worktreeDiscoverySettings.watchLive ? repoKeys.size : 0,
        autoAdoptedCount,
        autoAdoptCapped: false,
        scannedAt: now,
        scanDurationMs: 0.4,
      });
    }
    return {
      settings: clone(worktreeDiscoverySettings),
      projects,
      scannedAt: now,
      scanDurationMs: 0.4,
    };
  };
  const libraryRevisionMap = new Map<string, LibraryRevisionItem[]>();
  const recordLibraryRevision = (entry: LibraryEntry) => {
    const list = libraryRevisionMap.get(entry.id) ?? [];
    const filtered = list.filter((item) => item.revision !== entry.revision);
    filtered.unshift({ revision: entry.revision, resource: clone(entry.resource) });
    filtered.sort((a, b) => b.revision - a.revision);
    libraryRevisionMap.set(entry.id, filtered);
  };
  for (const entry of state.library) {
    if (entry.revision > 1 && (entry.resource.kind === "instruction" || entry.resource.kind === "skill")) {
      const priorText = entry.resource.text
        .split("\n")
        .slice(0, Math.max(1, entry.resource.text.split("\n").length - 2))
        .join("\n");
      libraryRevisionMap.set(entry.id, [
        { revision: entry.revision, resource: clone(entry.resource) },
        {
          revision: entry.revision - 1,
          resource: clone({ ...entry.resource, text: `${priorText}\n\n(earlier draft)` }),
        },
      ]);
    } else {
      recordLibraryRevision(entry);
    }
  }
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // Seed a crisp synthetic SVG attachment for the showcase conversation gallery.
  {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2f6b55"/><stop offset="100%" stop-color="#6fa68a"/></linearGradient></defs><rect width="640" height="360" rx="24" fill="url(#g)"/><rect x="36" y="42" width="170" height="276" rx="16" fill="#fcfcf9" fill-opacity="0.18"/><rect x="228" y="42" width="376" height="176" rx="16" fill="#fcfcf9" fill-opacity="0.92"/><rect x="228" y="236" width="376" height="82" rx="20" fill="#fcfcf9" fill-opacity="0.96"/><text x="252" y="92" font-family="system-ui,sans-serif" font-size="22" font-weight="600" fill="#1e2420">Ramulus Workbench</text><text x="252" y="126" font-family="system-ui,sans-serif" font-size="15" fill="#4f5953">Concentric surface preview · 1440×900</text></svg>`;
    const blob = new Blob([svg], { type: "image/svg+xml" });
    const ref: AttachmentRef = {
      id: "att-fx-hero",
      kind: "image",
      name: "workbench-layout-preview.svg",
      mime: "image/svg+xml",
      size: blob.size,
      sha256: "f".repeat(64),
      width: 640,
      height: 360,
    };
    attachments.set(ref.id, { workspaceId: "w-main", ref, blob, etag: `"${ref.sha256}"` });
  }
  let seq = 0;
  let nextId = 1;
  let disposed = false;

  const uid = (prefix: string) => `${prefix}-fx${nextId++}`;
  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!disposed) fn();
    }, ms);
    timers.add(t);
  };
  const wait = (ms = latency) => new Promise<void>((resolve) => later(ms, resolve));

  // ── event emission ─────────────────────────────────────────────────────────
  const emit = (input: EventInput) => {
    seq += 1;
    const e = { ...input, seq } as HostEvent;
    log.push(e);
    for (const o of observers) push(o, clone(e));
  };
  const removeComputerSession = (sessionId: string) => {
    state.computerSessions = state.computerSessions.filter((session) => session.id !== sessionId);
    emit({ type: "computer.session.removed", sessionId });
  };
  const removeBrowserSession = (sessionId: string) => {
    state.browserSessions = state.browserSessions.filter((session) => session.id !== sessionId);
    emit({ type: "browser.session.removed", sessionId });
  };
  const emitDelta = (d: StreamDelta) => {
    for (const o of observers) push(o, d);
  };
  const emitMcpOAuth = (ev: McpOAuthStreamEvent) => {
    for (const o of observers) push(o, ev);
  };
  const activeFixtureClones = new Map<string, GitCloneProgressEvent>();
  const emitGitCloneProgress = (ev: GitCloneProgressEvent) => {
    activeFixtureClones.set(ev.operationId, ev);
    for (const o of observers) push(o, ev);
  };
  const fixtureComposioState: {
    connected: boolean;
    mode: "oauth" | "api_key" | null;
    entryId: string | null;
    accountLabel: string | null;
    accountEmail: string | null;
    toolCount: number;
    apps: Record<string, ComposioToolkitStatus>;
  } = {
    connected: true,
    mode: "oauth",
    entryId: "lib-composio",
    accountLabel: "alex@ramulus.dev",
    accountEmail: "alex@ramulus.dev",
    toolCount: 6,
    apps: {
      gmail: "connected",
      googlecalendar: "connected",
      github: "connected",
    },
  };
  const ensureFixtureComposioEntry = (entryId: string) => {
    if (state.library.some((e) => e.id === entryId)) return;
    const entry: LibraryEntry = {
      id: entryId,
      revision: 1,
      origin: {
        kind: "market",
        registry: "featured",
        packageId: "featured:composio",
        url: "https://composio.dev",
      },
      resource: {
        kind: "mcp",
        name: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto", scopes: ["openid", "profile", "email", "offline_access"] },
        },
      },
      targets: [
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "claude" },
      ],
      createdAt: Date.now(),
    };
    state.library.push(entry);
    emit({ type: "library.upserted", entry: clone(entry) });
  };
  const buildFixtureComposioStatus = (): ComposioStatus => {
    const catalog = [
      {
        slug: "gmail",
        name: "Gmail",
        category: "google" as const,
        description: "Read, search, draft, and send emails across your Gmail inbox",
        descriptionZh: "读取、检索、起草并发送 Gmail 邮件，支持日常收件箱摘要",
        iconRef: "gmail",
        popular: true,
      },
      {
        slug: "googlecalendar",
        name: "Google Calendar",
        category: "google" as const,
        description: "Check availability, read events, and schedule calendar reminders",
        descriptionZh: "查看日程空闲时段、读取会议安排并创建日历提醒",
        iconRef: "google-calendar",
        popular: true,
      },
      {
        slug: "googledrive",
        name: "Google Drive",
        category: "google" as const,
        description: "Search, read, and organize files and folders in Google Drive",
        descriptionZh: "检索、读取并整理 Google Drive 中的文档与文件夹",
        iconRef: "google-drive",
        popular: true,
      },
      {
        slug: "googledocs",
        name: "Google Docs",
        category: "google" as const,
        description: "Create, read, comment on, and edit Google Docs documents",
        descriptionZh: "创建、阅读、批注并编辑 Google Docs 云端文档",
        iconRef: "google-docs",
        popular: false,
      },
      {
        slug: "googlesheets",
        name: "Google Sheets",
        category: "google" as const,
        description: "Query ranges, append rows, and update spreadsheets in Google Sheets",
        descriptionZh: "读写 Google Sheets 表格区域、追加数据行并整理报表",
        iconRef: "google-sheets",
        popular: false,
      },
      {
        slug: "slack",
        name: "Slack",
        category: "communication" as const,
        description: "Read channels, summarize threads, and post workspace updates",
        descriptionZh: "读取频道消息、汇总讨论串并发送工作区动态",
        iconRef: "slack",
        popular: true,
      },
      {
        slug: "microsoft_teams",
        name: "Microsoft Teams",
        category: "communication" as const,
        description: "Read Teams channels, reply to threads, and sync meeting updates",
        descriptionZh: "读取 Microsoft Teams 频道消息、回复讨论串并同步会议动态",
        iconRef: "teams",
        popular: false,
      },
      {
        slug: "discord",
        name: "Discord",
        category: "communication" as const,
        description: "Read server channels, search messages, and send bot notifications",
        descriptionZh: "读取 Discord 频道消息、检索历史记录并发送通知",
        iconRef: "discord",
        popular: false,
      },
      {
        slug: "whatsapp",
        name: "WhatsApp",
        category: "communication" as const,
        description: "Send messages, templates, and customer replies through WhatsApp",
        descriptionZh: "通过 WhatsApp 发送消息、模板通知与客户回复",
        iconRef: "whatsapp",
        popular: false,
      },
      {
        slug: "loom",
        name: "Loom",
        category: "communication" as const,
        description: "Fetch Loom recordings, transcripts, and shareable video summaries",
        descriptionZh: "获取 Loom 录屏、转写文本与可分享的视频摘要",
        iconRef: "loom",
        popular: false,
      },
      {
        slug: "github",
        name: "GitHub",
        category: "dev" as const,
        description: "Manage issues, pull requests, branches, code search, and Actions",
        descriptionZh: "管理 GitHub Issue、PR、分支、代码检索与 Actions 状态",
        iconRef: "github",
        popular: true,
      },
      {
        slug: "gitlab",
        name: "GitLab",
        category: "dev" as const,
        description: "Inspect GitLab merge requests, pipelines, issues, and repositories",
        descriptionZh: "查看 GitLab 合并请求、CI 流水线、Issue 与仓库文件",
        iconRef: "gitlab",
        popular: false,
      },
      {
        slug: "bitbucket",
        name: "Bitbucket",
        category: "dev" as const,
        description: "Manage Bitbucket pull requests, commits, branches, and pipelines",
        descriptionZh: "管理 Bitbucket Pull Request、提交记录、分支与构建流水线",
        iconRef: "bitbucket",
        popular: false,
      },
      {
        slug: "notion",
        name: "Notion",
        category: "productivity" as const,
        description: "Search, read, and update Notion pages, wikis, and databases",
        descriptionZh: "检索、读取并更新 Notion 页面、知识库与数据库",
        iconRef: "notion",
        popular: true,
      },
      {
        slug: "linear",
        name: "Linear",
        category: "productivity" as const,
        description: "Track Linear issues, cycles, projects, and triage comments",
        descriptionZh: "追踪 Linear 需求、迭代周期、项目进度与评论分诊",
        iconRef: "linear",
        popular: true,
      },
      {
        slug: "jira",
        name: "Jira",
        category: "productivity" as const,
        description: "Search Jira tickets with JQL, update sprints, and transition issues",
        descriptionZh: "使用 JQL 检索 Jira 工单、更新迭代并流转任务状态",
        iconRef: "jira",
        popular: false,
      },
      {
        slug: "calendly",
        name: "Calendly",
        category: "productivity" as const,
        description: "Inspect upcoming bookings, event types, and invitee schedules",
        descriptionZh: "查看 Calendly 预约日程、会议类型与受邀人时间安排",
        iconRef: "calendly",
        popular: false,
      },
      {
        slug: "dropbox",
        name: "Dropbox",
        category: "productivity" as const,
        description: "Browse, search, upload, and share files stored in Dropbox",
        descriptionZh: "浏览、搜索、上传并分享 Dropbox 云端文件",
        iconRef: "dropbox",
        popular: false,
      },
      {
        slug: "onedrive",
        name: "OneDrive",
        category: "productivity" as const,
        description: "Search documents, list folders, and organize files in OneDrive",
        descriptionZh: "在 OneDrive 中搜索文档、浏览目录并整理云盘文件",
        iconRef: "onedrive",
        popular: false,
      },
      {
        slug: "figma",
        name: "Figma",
        category: "design" as const,
        description: "Inspect Figma files, components, design tokens, and comments",
        descriptionZh: "查看 Figma 设计稿、组件、设计 Token 与评论反馈",
        iconRef: "figma",
        popular: false,
      },
      {
        slug: "canva",
        name: "Canva",
        category: "design" as const,
        description: "Search Canva designs, export assets, and organize brand folders",
        descriptionZh: "搜索 Canva 设计稿、导出视觉素材并整理品牌文件夹",
        iconRef: "canva",
        popular: false,
      },
      {
        slug: "webflow",
        name: "Webflow",
        category: "design" as const,
        description: "Manage Webflow CMS collections, pages, and site publishing",
        descriptionZh: "管理 Webflow CMS 内容集合、页面结构与站点发布",
        iconRef: "webflow",
        popular: false,
      },
      {
        slug: "salesforce",
        name: "Salesforce",
        category: "crm" as const,
        description: "Query accounts, opportunities, leads, and activities in Salesforce",
        descriptionZh: "查询与更新 Salesforce 客户账户、商机、线索与跟进记录",
        iconRef: "salesforce",
        popular: false,
      },
      {
        slug: "hubspot",
        name: "HubSpot",
        category: "crm" as const,
        description: "Search contacts, companies, deals, and support tickets in HubSpot",
        descriptionZh: "检索与管理 HubSpot 联系人、企业、交易管道与工单",
        iconRef: "hubspot",
        popular: false,
      },
      {
        slug: "zendesk",
        name: "Zendesk",
        category: "crm" as const,
        description: "Triage customer support tickets, macros, and help center articles",
        descriptionZh: "分诊 Zendesk 客户支持工单、常用回复与帮助中心文档",
        iconRef: "zendesk",
        popular: false,
      },
      {
        slug: "intercom",
        name: "Intercom",
        category: "crm" as const,
        description: "Read customer conversations, contacts, and help articles in Intercom",
        descriptionZh: "查看 Intercom 客户对话、联系人属性与帮助中心文章",
        iconRef: "intercom",
        popular: false,
      },
      {
        slug: "mailchimp",
        name: "Mailchimp",
        category: "crm" as const,
        description: "Inspect audiences, email campaigns, and subscriber performance",
        descriptionZh: "查看 Mailchimp 受众列表、邮件营销活动与送达表现",
        iconRef: "mailchimp",
        popular: false,
      },
      {
        slug: "stripe",
        name: "Stripe",
        category: "other" as const,
        description: "Look up customers, invoices, subscriptions, and payment events",
        descriptionZh: "查询 Stripe 客户、账单、订阅状态与收款事件",
        iconRef: "stripe",
        popular: false,
      },
      {
        slug: "paypal",
        name: "PayPal",
        category: "other" as const,
        description: "Check PayPal transactions, invoices, and payout activity",
        descriptionZh: "查看 PayPal 交易流水、发票单据与结算动态",
        iconRef: "paypal",
        popular: false,
      },
      {
        slug: "reddit",
        name: "Reddit",
        category: "other" as const,
        description: "Search subreddits, read discussions, and monitor community threads",
        descriptionZh: "检索 Reddit 社区帖子、阅读讨论串并跟踪社区动态",
        iconRef: "reddit",
        popular: false,
      },
      {
        slug: "linkedin",
        name: "LinkedIn",
        category: "other" as const,
        description: "Draft posts, read profile context, and inspect company updates",
        descriptionZh: "起草 LinkedIn 动态、读取资料上下文并查看公司更新",
        iconRef: "linkedin",
        popular: false,
      },
    ];
    const toolkits = catalog.map((app) => ({
      ...app,
      status: fixtureComposioState.apps[app.slug] ?? ("disconnected" as const),
    }));
    return {
      connected: fixtureComposioState.connected,
      mode: fixtureComposioState.mode,
      entryId: fixtureComposioState.entryId,
      accountLabel: fixtureComposioState.accountLabel,
      accountEmail: fixtureComposioState.accountEmail,
      toolCount: fixtureComposioState.toolCount,
      healthStatus: fixtureComposioState.connected ? "ok" : "unchecked",
      error: null,
      toolkits,
      connectedCount: toolkits.filter((t) => t.status === "connected").length,
      checkedAt: Date.now(),
    };
  };
  const fixtureSpecs = createFixtureSpecs(state, emit, uid, wait);

  const replace = <T>(list: T[], value: T, same: (x: T) => boolean) => {
    const i = list.findIndex(same);
    if (i === -1) list.push(value);
    else list[i] = value;
  };
  const putAgent = (a: Agent) => {
    replace(state.agents, a, (x) => x.id === a.id);
    emit({ type: "agent.upserted", agent: clone(a) });
  };
  const putTurn = (t: Turn) => {
    const c = conv(t.agentId);
    replace(c.turns, t, (x) => x.id === t.id);
    emit({ type: "turn.upserted", turn: clone(t) });
  };
  const putItem = (item: Item) => {
    const c = conv(item.agentId);
    replace(c.items, item, (x) => x.id === item.id);
    emit({ type: "item.upserted", item: clone(item) });
  };

  // ── lookups ────────────────────────────────────────────────────────────────
  const conv = (agentId: string) => {
    let c = state.conversations[agentId];
    if (!c) {
      c = { turns: [], items: [] };
      state.conversations[agentId] = c;
    }
    return c;
  };
  const agentOf = (id: string) => state.agents.find((a) => a.id === id) ?? reject("not_found", "找不到这个 Agent");
  const executorOf = (id: string): ExecutorInfo =>
    state.executors.find((e) => e.id === id) ?? reject("executor_unknown", `未知的执行器 ${id}`);
  const projectOf = (id: string) => state.projects.find((p) => p.id === id) ?? reject("not_found", "找不到这个项目");
  const workspaceOf = (id: string) =>
    state.workspaces.find((w) => w.id === id) ?? reject("not_found", "找不到这个工作区");
  const runningTurn = (agentId: string) => conv(agentId).turns.find((t) => t.status === "running") ?? null;
  const pendingIn = (agentId: string) =>
    conv(agentId).items.filter(
      (i): i is ItemOf<"permission_request"> | ItemOf<"question"> =>
        (i.kind === "permission_request" || i.kind === "question") && i.status === "pending",
    );
  const touch = (a: Agent, patch: Partial<Agent>) => putAgent({ ...a, ...patch, updatedAt: Date.now() });
  const nextOrder = (turnId: string, agentId: string) =>
    conv(agentId)
      .items.filter((i) => i.turnId === turnId)
      .reduce((n, i) => Math.max(n, i.order + 1), 0);

  // ── simulated turns ────────────────────────────────────────────────────────
  const startTurn = (agentId: string): Turn => {
    const c = conv(agentId);
    const turn: Turn = {
      id: uid(`${agentId}-t`),
      agentId,
      index: c.turns.reduce((n, t) => Math.max(n, t.index), 0) + 1,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      message: null,
    };
    putTurn(turn);
    return turn;
  };
  const addItem = <K extends Item["kind"]>(
    turn: Turn,
    body: Omit<ItemOf<K>, "id" | "agentId" | "turnId" | "order" | "createdAt">,
  ) => {
    const item = {
      ...body,
      id: uid(`${turn.agentId}-i`),
      agentId: turn.agentId,
      turnId: turn.id,
      order: nextOrder(turn.id, turn.agentId),
      createdAt: Date.now(),
    } as unknown as Item;
    putItem(item);
    return item;
  };
  /** Appends to a streaming text/output field and emits the matching delta at the pre-append offset. */
  const append = (agentId: string, itemId: string, delta: string): boolean => {
    const item = conv(agentId).items.find((i) => i.id === itemId);
    if (!item) return false;
    if (item.kind === "agent_message" || item.kind === "reasoning") {
      emitDelta({ type: "item.delta", agentId, itemId, field: "text", offset: item.text.length, delta });
      item.text += delta;
      return true;
    }
    if (item.kind === "tool_call") {
      emitDelta({ type: "item.delta", agentId, itemId, field: "output", offset: item.output.length, delta });
      item.output += delta;
      return true;
    }
    return false;
  };
  const isRunning = (turn: Turn) => conv(turn.agentId).turns.find((t) => t.id === turn.id)?.status === "running";

  /** Streams a canned reply into `turn`, then completes it and starts any queued follow-up. */
  const simulateReply = (turn: Turn, prompt: string) => {
    const text = `收到：「${titleFromText(prompt)}」。\n\n这是**合成 Fixture** 的模拟回复，没有调用真实 Agent，也没有读取或改动任何文件。`;
    const chars = Array.from(text);
    later(300, () => {
      if (!isRunning(turn)) return;
      const msg = addItem<"agent_message">(turn, { kind: "agent_message", text: "", streaming: true });
      let at = 0;
      const step = () => {
        if (!isRunning(turn)) return;
        if (at < chars.length) {
          const n = 2 + (at % 3);
          append(turn.agentId, msg.id, chars.slice(at, at + n).join(""));
          at += n;
          later(interval, step);
          return;
        }
        const final = conv(turn.agentId).items.find((i) => i.id === msg.id);
        if (final?.kind === "agent_message") putItem({ ...final, streaming: false });
        putTurn({ ...turn, status: "completed", endedAt: Date.now() });
        const a = state.agents.find((x) => x.id === turn.agentId);
        const pending = followUps(turn.agentId).filter((item) => item.afterTurnId === turn.id);
        if (pending.length) admitFollowUp(turn.agentId, pending);
        else if (a) touch(a, { state: "idle", attention: null, unread: true });
      };
      step();
    });
  };

  const followUps = (agentId: string) => pendingFollowUps(conv(agentId).items);
  const patchFollowUp = (item: ItemOf<"follow_up">, patch: Partial<ItemOf<"follow_up">>) =>
    putItem({ ...item, ...patch, revision: item.revision + 1 });
  const runFixtureCompact = (
    a: Agent,
    instructions?: string | null,
    nowTs = Date.now(),
  ): Record<string, string> | null => {
    const lastTurn = conv(a.id).turns.at(-1);
    if (!lastTurn || lastTurn.index <= 0) {
      return reject("invalid_request", "当前还没有可压缩的对话上下文");
    }
    const cur = a.lastContextUsage ?? a.usage;
    const beforeTokens =
      (cur && "contextTokens" in cur && typeof cur.contextTokens === "number" && cur.contextTokens > 0
        ? cur.contextTokens
        : cur
          ? cur.inputTokens + cur.outputTokens
          : 0) || 0;
    const afterTokens = cur ? Math.max(1200, Math.round(cur.inputTokens * 0.35)) : 1200;
    const win = cur?.contextWindow ?? 200_000;
    const nextUsage = {
      inputTokens: afterTokens,
      outputTokens: 0,
      contextWindow: win,
      updatedAt: nowTs,
    };
    touch(a, {
      compacting: false,
      usage: nextUsage,
      lastContextUsage: { ...nextUsage, contextTokens: afterTokens, breakdownAvailable: false },
    });
    const trimmed = instructions?.trim();
    const noteText = trimmed
      ? `上下文已压缩（保留重点：${trimmed}）`
      : beforeTokens > 0
        ? `上下文已压缩（${beforeTokens} → ${afterTokens} tokens）`
        : "上下文已压缩";
    addItem<"note">(lastTurn, { kind: "note", text: noteText });
    return {
      compacted: "true",
      ...(beforeTokens > 0 ? { tokensBefore: String(beforeTokens) } : {}),
      tokensAfter: String(afterTokens),
    };
  };
  const admitFollowUp = (agentId: string, pending: ItemOf<"follow_up">[]) => {
    let queue = pending;
    while (queue[0]?.action === "compact") {
      const compactItem = queue[0];
      const latestTurn = conv(agentId).turns.at(-1);
      patchFollowUp(compactItem, {
        status: "admitted",
        afterTurnId: null,
        admittedTurnId: latestTurn?.id ?? null,
      });
      runFixtureCompact(agentOf(agentId), compactItem.text);
      queue = queue.slice(1);
    }
    const first = queue[0];
    if (!first) {
      const a = state.agents.find((x) => x.id === agentId);
      if (a) touch(a, { state: "idle", attention: null, unread: true });
      return "";
    }
    const turn = startTurn(agentId);
    touch(agentOf(agentId), { state: "running", attention: null });
    patchFollowUp(first, { status: "admitted", afterTurnId: null, admittedTurnId: turn.id });
    for (const item of queue.slice(1)) patchFollowUp(item, { afterTurnId: turn.id });
    addItem<"user_message">(turn, { kind: "user_message", text: first.text, mentions: first.mentions });
    simulateReply(turn, first.text);
    return turn.id;
  };

  // ── scripted showcase ──────────────────────────────────────────────────────
  const runScript = () => {
    const wiki = conv(FIXTURE_SHOWCASE_AGENT);
    const turn = wiki.turns.find((t) => t.status === "running");
    const msg = wiki.items.find((i) => i.turnId === turn?.id && i.kind === "agent_message");
    const thought = wiki.items.find((i) => i.turnId === turn?.id && i.kind === "reasoning");
    const rg = wiki.items.find((i) => i.turnId === turn?.id && i.kind === "tool_call" && i.status === "running");
    if (!turn || !msg) return;
    const chars = Array.from(WIKI_STREAM_SCRIPT);
    let at = 0;
    let tick = 0;
    const step = () => {
      if (!isRunning(turn)) return;
      tick += 1;
      if (at < chars.length) {
        const n = 1 + (tick % 3);
        append(turn.agentId, msg.id, chars.slice(at, at + n).join(""));
        at += n;
      } else if (at === chars.length) {
        at += 1;
        const final = conv(turn.agentId).items.find((i) => i.id === msg.id);
        if (final?.kind === "agent_message") putItem({ ...final, streaming: false });
      }
      if (tick === 12 && thought?.kind === "reasoning") {
        const t = conv(turn.agentId).items.find((i) => i.id === thought.id);
        if (t?.kind === "reasoning") putItem({ ...t, text: `${t.text}。已找到 42 条引用。`, streaming: false });
      }
      if (rg && tick % 18 === 0 && tick <= 18 * 40) {
        append(turn.agentId, rg.id, `${TOOL_TRICKLE_LINES[(tick / 18) % TOOL_TRICKLE_LINES.length]}\n`);
      }
      // After the scripted text, keep a gentle trickle only through the running tool output.
      later(at <= chars.length ? interval : interval * 6, step);
    };
    later(interval, step);

    const scroll = conv(FIXTURE_TRICKLE_AGENT);
    const st = scroll.turns.find((t) => t.status === "running");
    const tail = scroll.items.find((i) => i.turnId === st?.id && i.kind === "tool_call" && i.status === "running");
    if (!st || !tail) return;
    let n = 0;
    const trickle = () => {
      if (!isRunning(st) || n >= 60) return;
      n += 1;
      append(st.agentId, tail.id, ` ✓ virtual-list > scrolls to latest without jitter #${n} ${3 + (n % 7)}ms\n`);
      later(1600, trickle);
    };
    later(1600, trickle);
  };

  // ── commands ───────────────────────────────────────────────────────────────
  const buildFixtureContextBundle = (
    agentId: string,
    opts?: ContextBundleQueryOptions & { markdownOverride?: string | null },
  ): CarriedContextBundle => {
    const src = agentOf(agentId);
    const ws = workspaceOf(src.workspaceId);
    const c = conv(src.id);
    const exec = state.executors.find((e) => e.id === src.executor);
    const realTurns = c.turns.filter((t) => t.index > 0).sort((a, b) => a.index - b.index);
    let selectedTurns = realTurns;
    if (opts?.upToTurnId) {
      const idx = realTurns.findIndex((t) => t.id === opts.upToTurnId);
      if (idx >= 0) selectedTurns = realTurns.slice(0, idx + 1);
    }
    const turnIdSet = new Set(selectedTurns.map((t) => t.id));
    const selectedItems = c.items.filter((i) => turnIdSet.has(i.turnId));

    const modifiedFiles: string[] = [];
    const referencedFiles: string[] = [];
    const addUnique = (list: string[], value: string | undefined | null) => {
      if (!value) return;
      const clean = value.trim();
      if (clean && !list.includes(clean)) list.push(clean);
    };
    let anchoredFromCompaction = false;
    for (const item of selectedItems) {
      if (item.kind === "note" && /压缩|compact/i.test(item.text)) anchoredFromCompaction = true;
      if (item.kind === "tool_call") {
        if (item.diffs.length > 0 || item.toolKind === "edit") {
          for (const d of item.diffs) addUnique(modifiedFiles, d.path);
          for (const loc of item.locations) addUnique(modifiedFiles, loc.path);
        } else {
          for (const loc of item.locations) addUnique(referencedFiles, loc.path);
        }
      } else if (item.kind === "user_message") {
        for (const m of item.mentions) {
          if (m.kind === "file") addUnique(referencedFiles, m.ref);
        }
      }
    }
    const refFiltered = referencedFiles.filter((p) => !modifiedFiles.includes(p));

    const preset: ContextCarryPreset = opts?.preset ?? "standard";
    const presetMaxChars = preset === "compact" ? 720 : preset === "standard" ? 4200 : 18000;
    const perMsgLimit = preset === "compact" ? 120 : preset === "standard" ? 480 : 2400;
    const lastTurn = selectedTurns.at(-1) ?? null;

    const lines: string[] = [
      `# 会话上下文快照：${src.title}`,
      "",
      `- **来源工作区**：\`${ws.name}\`${ws.branch ? `（分支 \`${ws.branch}\`）` : ""}`,
      `- **来源执行器**：${exec?.name ?? src.executor}${src.model ? ` · \`${src.model}\`` : ""}`,
      `- **覆盖范围**：${selectedTurns.length} 轮对话${lastTurn ? `（截至第 ${lastTurn.index} 轮）` : ""}`,
    ];
    if (modifiedFiles.length > 0) lines.push(`- **修改文件**：${modifiedFiles.map((f) => `\`${f}\``).join("、")}`);
    if (refFiltered.length > 0) lines.push(`- **引用文件**：${refFiltered.map((f) => `\`${f}\``).join("、")}`);

    const turnExcerpts: string[] = [];
    for (const turn of selectedTurns) {
      const itemsInTurn = selectedItems.filter((i) => i.turnId === turn.id);
      const u = itemsInTurn.find((i) => i.kind === "user_message");
      const a = [...itemsInTurn].reverse().find((i) => i.kind === "agent_message");
      const uText = u && u.kind === "user_message" ? u.text.trim().replace(/\s+/g, " ") : "";
      const aText = a && a.kind === "agent_message" ? a.text.trim().replace(/\s+/g, " ") : "";
      const clip = (s: string) => (s.length > perMsgLimit ? `${s.slice(0, perMsgLimit)}…` : s);
      if (uText || aText) {
        turnExcerpts.push(`### 第 ${turn.index} 轮`);
        if (uText) turnExcerpts.push(`- **用户**：${clip(uText)}`);
        if (aText) turnExcerpts.push(`- **助手**：${clip(aText)}`);
      }
    }
    if (turnExcerpts.length > 0) {
      lines.push("", "## 对话轨迹", "", ...turnExcerpts);
    }

    const rawMarkdown = lines.join("\n");
    let markdown = rawMarkdown;
    let truncated = false;
    let omittedChars = 0;
    if (opts?.markdownOverride != null && opts.markdownOverride.trim().length > 0) {
      markdown = opts.markdownOverride;
    } else if (rawMarkdown.length > presetMaxChars) {
      truncated = true;
      omittedChars = rawMarkdown.length - presetMaxChars;
      markdown = `${rawMarkdown.slice(0, presetMaxChars)}\n\n…（已按 ${preset} 档位裁剪 ${omittedChars} 字符）`;
    }

    const previewLines = markdown
      .split("\n")
      .map((l) =>
        l
          .replace(/^#+\s*/, "")
          .replace(/^[-*]\s*/, "")
          .replace(/\*\*/g, "")
          .trim(),
      )
      .filter((l) => l.length > 0 && !l.startsWith("会话上下文快照"))
      .slice(0, 2);

    return {
      sourceAgentId: src.id,
      sourceTitle: src.title,
      sourceExecutor: src.executor,
      sourceModel: src.model,
      sourceWorkspaceId: ws.id,
      sourceWorkspaceName: ws.name,
      sourceBranch: ws.branch,
      upToTurnId: lastTurn?.id ?? null,
      upToTurnIndex: lastTurn?.index ?? 0,
      turnCount: selectedTurns.length,
      preset,
      estimatedTokens: Math.max(0, Math.ceil(markdown.length / 3.2)),
      truncated,
      omittedChars,
      ...(anchoredFromCompaction ? { anchoredFromCompaction: true } : {}),
      modifiedFiles,
      referencedFiles: refFiltered,
      previewLines,
      markdown,
      createdAt: Date.now(),
    };
  };

  const apply = (cmd: Command): Record<string, string> | null => {
    const now = Date.now();
    switch (cmd.type) {
      case "library.add": {
        const id = uid("lib");
        const entry = {
          id,
          revision: 1,
          resource: cmd.resource,
          targets: cmd.targets ?? [],
          ...(cmd.note ? { note: cmd.note } : {}),
          ...(cmd.group ? { group: cmd.group } : {}),
          ...(cmd.origin ? { origin: cmd.origin } : {}),
          createdAt: now,
          updatedAt: now,
        };
        state.library.push(entry);
        recordLibraryRevision(entry);
        emit({ type: "library.upserted", entry: clone(entry) });
        return { entryId: id };
      }
      case "library.update": {
        const idx = state.library.findIndex((e) => e.id === cmd.entryId);
        const cur = state.library[idx] ?? reject("not_found", "找不到这条 Library 资源");
        const next = {
          ...cur,
          revision: cur.revision + 1,
          resource: cmd.resource,
          updatedAt: now,
          ...(cmd.note !== undefined ? (cmd.note === null ? { note: undefined } : { note: cmd.note }) : {}),
          ...(cmd.group !== undefined ? (cmd.group === null ? { group: undefined } : { group: cmd.group }) : {}),
          ...(cmd.origin !== undefined ? { origin: cmd.origin } : {}),
        };
        state.library[idx] = next;
        recordLibraryRevision(next);
        emit({ type: "library.upserted", entry: clone(next) });
        return { entryId: next.id };
      }
      case "library.remove": {
        const idx = state.library.findIndex((e) => e.id === cmd.entryId);
        if (idx < 0) reject("not_found", "找不到这条 Library 资源");
        state.library.splice(idx, 1);
        libraryRevisionMap.delete(cmd.entryId);
        emit({ type: "library.removed", entryId: cmd.entryId });
        return null;
      }
      case "library.removeBatch":
      case "library.editBatch":
      case "library.setDisabled":
      case "library.setOffHere":
      case "library.assign":
      case "library.target":
      case "library.targetBatch": {
        // Validate and stage all entries before publishing events. The real Host
        // rolls back the entire command if even the last entry is out of date.
        const ids =
          "entries" in cmd ? cmd.entries.map((item) => item.entryId) : "entryIds" in cmd ? cmd.entryIds : [cmd.entryId];
        if (new Set(ids).size !== ids.length) reject("invalid", "Repeated Library entry");
        const byId = new Map(state.library.map((entry, index) => [entry.id, index]));
        const updates = new Map<number, LibraryEntry>();
        const removed = new Set<string>();
        for (const [position, id] of ids.entries()) {
          const index = byId.get(id);
          if (index === undefined && cmd.type === "library.removeBatch") continue;
          const idx = index ?? reject("not_found", "Library entry not found");
          const cur = state.library[idx] ?? reject("not_found", "Library entry not found");
          const revision =
            "entries" in cmd
              ? cmd.entries[position]?.revision
              : cmd.type === "library.targetBatch"
                ? cmd.revisions?.[id]
                : cmd.type === "library.target"
                  ? cmd.revision
                  : undefined;
          if (revision !== undefined && revision !== cur.revision) reject("library_changed", "Entry was modified");
          if (cmd.type === "library.removeBatch") {
            removed.add(id);
            continue;
          }
          let next: LibraryEntry;
          if (
            cmd.type === "library.editBatch" ||
            cmd.type === "library.setDisabled" ||
            cmd.type === "library.setOffHere"
          ) {
            next = editLibraryEntry(
              cur,
              cmd.type === "library.editBatch"
                ? cmd.change
                : cmd.type === "library.setDisabled"
                  ? { kind: "disabled", value: cmd.disabled }
                  : { kind: "offHere", value: cmd.offHere },
            );
            if (next === cur) continue;
          } else {
            const changes =
              cmd.type === "library.assign"
                ? cmd.changes.map((change) => ({
                    ...change,
                    target: { workspaceId: cmd.workspaceId, executor: change.executor },
                  }))
                : [
                    {
                      enabled: cmd.enabled,
                      inherit: cmd.inherit,
                      target:
                        cmd.type === "library.target"
                          ? cmd.target
                          : { workspaceId: cmd.workspaceId, executor: cmd.executor },
                    },
                  ];
            if (cmd.type === "library.assign" && (cur.resource.kind === "suite" || cur.resource.kind === "hook"))
              reject("unsupported", "This resource cannot be assigned in bulk");
            const seen = new Set<string>();
            let targets = cur.targets;
            for (const { target, enabled, inherit } of changes) {
              const { workspaceId, executor } = target;
              if (seen.has(executor)) reject("invalid", "Repeated assignment target");
              seen.add(executor);
              const activates =
                enabled ||
                (inherit &&
                  workspaceId !== null &&
                  cur.targets.some((t) => t.workspaceId === workspaceId && t.executor === executor) &&
                  resolveLibraryTarget({ targets: cur.targets }, null, executor).enabled);
              if (workspaceId !== null && workspaceOf(workspaceId).archived && activates)
                reject("not_found", "Workspace unavailable");
              if (activates && cur.resource.kind === "hook") {
                if (revision !== cur.revision) reject("library_changed", "Hook approval requires the current revision");
                if (!libraryNativeHookEvent(libraryProfileAddress(executor)?.executor ?? executor, cur.resource.event))
                  reject("unsupported", "Unsupported Hook event");
              }
              if (
                cmd.type === "library.targetBatch" &&
                !inherit &&
                resolveLibraryTarget({ targets }, workspaceId, executor).enabled === enabled
              )
                continue;
              targets = changeLibraryTarget(targets, target, enabled, inherit);
            }
            if (JSON.stringify(cur.targets) === JSON.stringify(targets)) continue;
            next = { ...cur, targets };
          }
          updates.set(idx, { ...next, updatedAt: now, revision: cur.revision + 1 });
        }
        if (cmd.type === "library.removeBatch") {
          state.library = state.library.filter((entry) => !removed.has(entry.id));
          for (const id of removed) {
            libraryRevisionMap.delete(id);
            emit({ type: "library.removed", entryId: id });
          }
          return { removedCount: String(removed.size) };
        }
        for (const [idx, next] of updates) {
          state.library[idx] = next;
          recordLibraryRevision(next);
          emit({ type: "library.upserted", entry: clone(next) });
        }
        return cmd.type === "library.editBatch" || cmd.type === "library.targetBatch"
          ? { updatedCount: String(updates.size) }
          : null;
      }
      case "library.settings.update": {
        state.librarySettings = clone(cmd.settings);
        emit({ type: "library.settings.updated", settings: clone(cmd.settings) });
        return null;
      }
      case "project.setGroupKey": {
        const p = { ...projectOf(cmd.projectId), groupKey: cmd.groupKey };
        replace(state.projects, p, (x) => x.id === p.id);
        emit({ type: "project.upserted", project: clone(p) });
        return null;
      }
      case "project.setAvatar": {
        const p = { ...projectOf(cmd.projectId), avatar: cmd.avatar };
        replace(state.projects, p, (x) => x.id === p.id);
        emit({ type: "project.upserted", project: clone(p) });
        return null;
      }
      case "workspace.setAvatar": {
        const w = { ...workspaceOf(cmd.workspaceId), avatar: cmd.avatar };
        replace(state.workspaces, w, (x) => x.id === w.id);
        emit({ type: "workspace.upserted", workspace: clone(w) });
        return null;
      }
      case "workspace.create": {
        const id = uid("w");
        const folder = workspaceNameFromPath(cmd.path);
        const project = cmd.projectId
          ? projectOf(cmd.projectId)
          : { id: uid("p"), name: folder, personal: false, createdAt: now };
        if (!cmd.projectId) {
          state.projects.push(project);
          emit({ type: "project.upserted", project: clone(project) });
        }
        const gitBranch =
          cmd.mode.kind === "empty"
            ? cmd.mode.initGit
              ? (cmd.mode.defaultBranch ?? "main")
              : null
            : (cmd.mode.branch ?? "main");
        const w = {
          id,
          projectId: project.id,
          hostId: state.host.id,
          name: cmd.name?.trim() || folder,
          path: cmd.path,
          branch: gitBranch,
          primary: gitBranch !== null,
          worktree: false,
          role: null,
          unavailable: null,
          avatar: cmd.avatar ?? null,
          archived: false,
          createdAt: now,
        };
        state.workspaces.push(w);
        state.files[id] = minimalFiles(w.name);
        emit({ type: "workspace.upserted", workspace: clone(w) });
        return { workspaceId: id, projectId: project.id };
      }
      case "workspace.reconcile":
        return { reconciled: "0" };
      case "worktree.create": {
        const src = workspaceOf(cmd.sourceWorkspaceId);
        const id = uid("w-wt");
        const safeSlug = cmd.branch.replace(/[^a-zA-Z0-9._-]+/g, "-");
        const targetPath = cmd.path?.trim() || `${src.path}-${safeSlug}`;
        const name = cmd.name?.trim() || cmd.branch;
        const gitCommonDir = src.git?.gitCommonDir ?? `${src.path}/.git`;
        const repoKey = src.git?.repoKey ?? "7a4f2c901b8d3e11";
        const w = {
          id,
          projectId: src.projectId,
          hostId: src.hostId,
          name,
          path: targetPath,
          branch: cmd.branch,
          primary: false,
          worktree: true,
          originWorkspaceId: src.id,
          baseRef: cmd.baseRef ?? src.branch ?? "main",
          git: {
            repoKey,
            gitCommonDir,
            primaryPath: src.git?.primaryPath ?? src.path,
            headCommit: src.git?.headCommit ?? "9d4f894",
            detached: false,
            ...(src.git?.github ? { github: src.git.github } : {}),
          },
          role: null,
          unavailable: null,
          avatar: cmd.avatar ?? null,
          archived: false,
          createdAt: now,
        };
        state.workspaces.push(w);
        state.files[id] = minimalFiles(name);
        emit({ type: "workspace.upserted", workspace: clone(w) });
        const op = {
          id: uid("wtop"),
          commandId: cmd.commandId,
          kind: "create" as const,
          repoKey,
          gitCommonDir,
          sourceWorkspaceId: src.id,
          targetPath,
          branch: cmd.branch,
          status: "completed" as const,
          workspaceId: w.id,
          projectId: src.projectId,
          error: null,
          createdAt: now,
          updatedAt: now,
        };
        state.worktreeOps.push(op);
        emit({ type: "worktreeOp.upserted", operation: clone(op) });
        return { workspaceId: id, operationId: op.id, path: targetPath };
      }
      case "worktree.adopt": {
        const project =
          (cmd.projectId ? projectOf(cmd.projectId) : state.projects[0]) ?? reject("not_found", "找不到这个项目");
        const w = adoptFixtureWorktree(project.id, cmd.path, cmd.name, cmd.sourceWorkspaceId, now);
        if (worktreeDiscoverySettings.ignoredPaths.includes(cmd.path)) {
          worktreeDiscoverySettings = sanitizeHostWorktreeDiscoverySettings({
            ...worktreeDiscoverySettings,
            ignoredPaths: worktreeDiscoverySettings.ignoredPaths.filter((p) => p !== cmd.path),
          });
          emit({ type: "host.worktreeDiscovery.updated", settings: clone(worktreeDiscoverySettings) });
        }
        return { workspaceId: w.id, path: w.path };
      }
      case "worktree.adoptBatch": {
        const project = projectOf(cmd.projectId);
        const adoptedWorkspaceIds: string[] = [];
        const skippedAlreadyRegistered: string[] = [];
        const adoptedPaths = new Set<string>();
        for (const item of cmd.items) {
          const already = state.workspaces.find((w) => w.path === item.path && !w.archived);
          if (already) {
            skippedAlreadyRegistered.push(already.id);
            continue;
          }
          const w = adoptFixtureWorktree(project.id, item.path, item.name, item.sourceWorkspaceId, now);
          adoptedWorkspaceIds.push(w.id);
          adoptedPaths.add(item.path);
        }
        if (adoptedPaths.size > 0) {
          const remaining = worktreeDiscoverySettings.ignoredPaths.filter((p) => !adoptedPaths.has(p));
          if (remaining.length !== worktreeDiscoverySettings.ignoredPaths.length) {
            worktreeDiscoverySettings = sanitizeHostWorktreeDiscoverySettings({
              ...worktreeDiscoverySettings,
              ignoredPaths: remaining,
            });
            emit({ type: "host.worktreeDiscovery.updated", settings: clone(worktreeDiscoverySettings) });
          }
        }
        return {
          adoptedWorkspaceIds: adoptedWorkspaceIds.join(","),
          skippedAlreadyRegistered: skippedAlreadyRegistered.join(","),
        };
      }
      case "worktree.sync":
      case "worktree.merge": {
        const ws = workspaceOf(cmd.type === "worktree.sync" ? cmd.workspaceId : cmd.sourceWorkspaceId);
        const op = {
          id: uid("wtop"),
          commandId: cmd.commandId,
          kind: cmd.type === "worktree.sync" ? ("sync" as const) : ("merge" as const),
          repoKey: ws.git?.repoKey ?? null,
          gitCommonDir: ws.git?.gitCommonDir ?? null,
          sourceWorkspaceId: ws.id,
          targetPath: ws.path,
          branch: ws.branch,
          status: "completed" as const,
          workspaceId: cmd.type === "worktree.merge" ? cmd.targetWorkspaceId : ws.id,
          projectId: ws.projectId,
          error: null,
          createdAt: now,
          updatedAt: now,
        };
        state.worktreeOps.push(op);
        emit({ type: "worktreeOp.upserted", operation: clone(op) });
        return { operationId: op.id };
      }
      case "worktree.remove": {
        const root = workspaceOf(cmd.workspaceId);
        if (root.primary) reject("forbidden", "Cannot remove primary workspace");
        const policy = cmd.childWorktreePolicy ?? "cascade";
        const childrenOf = (id: string) =>
          state.workspaces.filter((w) => !w.primary && w.originWorkspaceId === id && w.id !== id);
        if (policy === "block" && childrenOf(root.id).some((c) => !c.archived)) {
          reject("worktree_has_children", "Worktree still has child worktrees");
        }
        const targets: (typeof root)[] = [];
        const visited = new Set<string>();
        const collect = (node: typeof root) => {
          if (visited.has(node.id)) return;
          visited.add(node.id);
          if (policy === "cascade") {
            for (const ch of childrenOf(node.id)) collect(ch);
          }
          targets.push(node);
        };
        collect(root);
        const targetIds = new Set(targets.map((w) => w.id));
        if (policy === "reparent") {
          for (const ch of childrenOf(root.id)) {
            const next = { ...ch, originWorkspaceId: root.originWorkspaceId ?? null };
            replace(state.workspaces, next, (x) => x.id === next.id);
            emit({ type: "workspace.upserted", workspace: clone(next) });
          }
        }
        state.workspaces = state.workspaces.filter((w) => !targetIds.has(w.id));
        state.agents = state.agents.filter((a) => !targetIds.has(a.workspaceId));
        state.schedules = state.schedules.filter((s) => !s.workspaceId || !targetIds.has(s.workspaceId));
        state.runs = state.runs.filter((r) => !r.workspaceId || !targetIds.has(r.workspaceId));
        for (const id of targetIds) {
          emit({ type: "workspace.deleted", workspaceId: id });
        }
        return {
          workspaceId: root.id,
          removedWorkspaceIds: [...targetIds].join(","),
          removedCount: String(targetIds.size),
        };
      }
      case "worktree.reconcile": {
        const op = state.worktreeOps.find((o) => o.id === cmd.operationId);
        if (op) {
          op.status = "reconciled";
          op.updatedAt = now;
          emit({ type: "worktreeOp.upserted", operation: clone(op) });
        }
        return { operationId: cmd.operationId, status: "reconciled" };
      }
      case "agent.delegate": {
        const from =
          (cmd.fromAgentId ? agentOf(cmd.fromAgentId) : state.agents[0]) ?? reject("not_found", "找不到这个 Agent");
        const ws = workspaceOf(cmd.targetWorkspaceId);
        const id = uid("a");
        const asgnId = uid("asgn");
        const coordId = cmd.coordinationId ?? "coord-wiki";
        const executor = cmd.executor ?? from.executor;
        const sameExecutor = executor === from.executor;
        const model = cmd.model ?? (sameExecutor ? from.model : null);
        const effort = cmd.effort ?? (sameExecutor && model === from.model ? from.effort : null);
        putAgent({
          id,
          workspaceId: ws.id,
          title: cmd.title,
          executor,
          model,
          effort,
          permissionMode: cmd.permissionMode ?? defaultMode(ws.id, executor),
          parentId: from.id,
          forkOf: null,
          state: "running",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: { executor, nativeId: `native-${id}` },
          createdAt: now,
          updatedAt: now,
        });
        const fromRef = {
          hostId: state.host.id,
          dataEpoch: "epoch-fixture",
          agentId: from.id,
          workspaceId: from.workspaceId,
        };
        const toRef = { hostId: ws.hostId, dataEpoch: "epoch-fixture", agentId: id, workspaceId: ws.id };
        const assignment = {
          id: asgnId,
          coordinationId: coordId,
          suiteName: cmd.suite ?? null,
          suiteDigest: null,
          rootAgent: fromRef,
          parentAssignmentId: cmd.parentAssignmentId ?? null,
          fromAgent: fromRef,
          toAgent: toRef,
          targetHostId: cmd.targetHostId ?? ws.hostId,
          targetWorkspaceId: ws.id,
          scope:
            ws.hostId !== state.host.id
              ? ("cross-host" as const)
              : ws.id === from.workspaceId
                ? ("same-workspace" as const)
                : ("sibling-worktree" as const),
          depth: 1,
          title: cmd.title,
          profile: cmd.profile ?? null,
          executor,
          model,
          effort,
          archetype:
            cmd.profile === "reviewer"
              ? ("critic" as const)
              : cmd.profile === "researcher"
                ? ("scout" as const)
                : ("builder" as const),
          routingSource: cmd.executor ? ("explicit" as const) : ("inherited" as const),
          routingReason: cmd.executor ? `Explicit assignment (${executor})` : `Inherited from ${from.title}`,
          heterogeneousWith: null,
          degradedReason: null,
          dependsOn: cmd.dependsOn,
          gate: cmd.gate,
          context: cmd.context,
          status: "running" as const,
          runId: null,
          latestReportId: null,
          hasExplicitReport: false,
          dispatchCommandId: cmd.commandId,
          reason: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        state.assignments.push(assignment);
        emit({ type: "assignment.upserted", assignment: clone(assignment) });
        const turn = startTurn(id);
        addItem<"user_message">(turn, { kind: "user_message", text: cmd.context.objective, mentions: cmd.mentions });
        simulateReply(turn, cmd.context.objective);
        return { agentId: id, assignmentId: asgnId, coordinationId: coordId };
      }
      case "assignment.apply": {
        const from =
          (cmd.fromAgentId ? agentOf(cmd.fromAgentId) : state.agents[0]) ?? reject("not_found", "找不到这个 Agent");
        const fromRef = {
          hostId: state.host.id,
          dataEpoch: "epoch-fixture",
          agentId: from.id,
          workspaceId: from.workspaceId,
        };
        const coordId = cmd.coordinationId ?? uid("coord");
        const created: string[] = [];
        for (const node of cmd.nodes) {
          const asgnId = uid("asgn");
          created.push(asgnId);
          const executor = node.executor ?? from.executor;
          const sameExecutor = executor === from.executor;
          const model = node.model ?? (sameExecutor ? from.model : null);
          const effort = node.effort ?? (sameExecutor && model === from.model ? from.effort : null);
          const asgn = {
            id: asgnId,
            coordinationId: coordId,
            suiteName: cmd.suite ?? null,
            suiteDigest: null,
            rootAgent: fromRef,
            parentAssignmentId: null,
            fromAgent: fromRef,
            toAgent: null,
            targetHostId: node.targetHostId ?? state.host.id,
            targetWorkspaceId: node.targetWorkspaceId,
            scope: "same-workspace" as const,
            depth: 1,
            title: node.title,
            profile: node.profile ?? null,
            executor,
            model,
            effort,
            archetype:
              node.profile === "reviewer"
                ? ("critic" as const)
                : node.profile === "researcher"
                  ? ("scout" as const)
                  : ("builder" as const),
            routingSource: node.executor ? ("explicit" as const) : ("inherited" as const),
            routingReason: node.executor ? `Explicit node (${executor})` : `Inherited from ${from.title}`,
            heterogeneousWith: null,
            degradedReason: null,
            permissionMode: node.permissionMode ?? defaultMode(node.targetWorkspaceId, executor),
            dependsOn: node.dependsOnKeys,
            gate: node.gate,
            context: node.context,
            status: "queued" as const,
            runId: null,
            latestReportId: null,
            hasExplicitReport: false,
            dispatchCommandId: cmd.commandId,
            reason: null,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          state.assignments.push(asgn);
          emit({ type: "assignment.upserted", assignment: clone(asgn) });
        }
        return { coordinationId: coordId, assignmentIds: created.join(",") };
      }
      case "assignment.approve": {
        const idx = state.assignments.findIndex((a) => a.id === cmd.assignmentId);
        const cur = state.assignments[idx] ?? reject("not_found", "找不到委派任务");
        const next = { ...cur, status: "running" as const, reason: null, updatedAt: now };
        state.assignments[idx] = next;
        emit({ type: "assignment.upserted", assignment: clone(next) });
        return { assignmentId: next.id, status: next.status };
      }
      case "assignment.launchGraph": {
        const launched: string[] = [];
        for (let i = 0; i < state.assignments.length; i++) {
          const cur = state.assignments[i];
          if (!cur || cur.coordinationId !== cmd.coordinationId || cur.status !== "pending_gate") continue;
          const next = { ...cur, status: "running" as const, reason: null, blockerDetail: null, updatedAt: now };
          delete next.graphConfirmGate;
          state.assignments[i] = next;
          emit({ type: "assignment.upserted", assignment: clone(next) });
          launched.push(next.id);
        }
        return {
          coordinationId: cmd.coordinationId,
          launchedCount: String(launched.length),
          assignmentIds: launched.join(","),
        };
      }
      case "assignment.cancel": {
        const idx = state.assignments.findIndex((a) => a.id === cmd.assignmentId);
        const cur = state.assignments[idx] ?? reject("not_found", "找不到委派任务");
        const next = {
          ...cur,
          status: "cancelled" as const,
          reason: "Cancelled by coordinator/operator",
          updatedAt: now,
          completedAt: now,
        };
        state.assignments[idx] = next;
        emit({ type: "assignment.upserted", assignment: clone(next) });
        return { cancelledCount: "1" };
      }
      case "assignment.reconcile": {
        const idx = state.assignments.findIndex((a) => a.id === cmd.assignmentId);
        const cur = state.assignments[idx] ?? reject("not_found", "找不到委派任务");
        const target = cur.toAgent ? state.agents.find((a) => a.id === cur.toAgent?.agentId) : undefined;
        const nextStatus =
          cur.status === "partial" || target?.state === "idle"
            ? ("completed" as const)
            : target?.state === "failed"
              ? ("failed" as const)
              : target?.state === "interrupted"
                ? ("cancelled" as const)
                : target?.state === "running"
                  ? ("running" as const)
                  : cur.status === "unknown"
                    ? ("completed" as const)
                    : cur.status;
        const next = {
          ...cur,
          status: nextStatus,
          reason: nextStatus === "completed" || nextStatus === "running" ? null : cur.reason,
          updatedAt: now,
          completedAt:
            nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled"
              ? (cur.completedAt ?? now)
              : null,
        };
        state.assignments[idx] = next;
        emit({ type: "assignment.upserted", assignment: clone(next) });
        return { assignmentId: next.id, status: next.status };
      }
      case "assignment.update": {
        const idx = state.assignments.findIndex((a) => a.id === cmd.assignmentId);
        const cur = state.assignments[idx] ?? reject("not_found", "找不到委派任务");
        const next = {
          ...cur,
          ...(cmd.title !== undefined ? { title: cmd.title } : {}),
          ...(cmd.objective !== undefined ? { context: { ...cur.context, objective: cmd.objective } } : {}),
          ...(cmd.executor !== undefined ? { executor: cmd.executor } : {}),
          ...(cmd.model !== undefined ? { model: cmd.model } : {}),
          ...(cmd.effort !== undefined ? { effort: cmd.effort } : {}),
          ...(cmd.fast !== undefined ? { fast: cmd.fast } : {}),
          ...(cmd.permissionMode !== undefined ? { permissionMode: cmd.permissionMode } : {}),
          ...(cmd.gate !== undefined ? { gate: cmd.gate } : {}),
          ...(cmd.timeoutSec !== undefined ? { timeoutSec: cmd.timeoutSec } : {}),
          ...(cmd.retryPolicy !== undefined ? { retryPolicy: cmd.retryPolicy } : {}),
          ...(cmd.dependsOn !== undefined ? { dependsOn: cmd.dependsOn } : {}),
          updatedAt: now,
        };
        state.assignments[idx] = next;
        emit({ type: "assignment.upserted", assignment: clone(next) });
        return { assignmentId: next.id, status: next.status };
      }
      case "assignment.retry": {
        const idx = state.assignments.findIndex((a) => a.id === cmd.assignmentId);
        const cur = state.assignments[idx] ?? reject("not_found", "找不到委派任务");
        const next = {
          ...cur,
          status: "running" as const,
          reason: null,
          completedAt: null,
          updatedAt: now,
        };
        state.assignments[idx] = next;
        emit({ type: "assignment.upserted", assignment: clone(next) });
        return { assignmentId: next.id, status: next.status };
      }
      case "agent.report": {
        const id = uid("rep");
        const report = {
          id,
          agentId: cmd.agentId,
          assignmentId: cmd.assignmentId ?? null,
          coordinationId: null,
          turnId: null,
          status: cmd.status,
          summary: cmd.summary,
          findings: cmd.findings,
          artifacts: cmd.artifacts,
          nextAction: cmd.nextAction ?? null,
          createdAt: now,
        };
        state.reports.push(report);
        emit({ type: "report.created", report: clone(report) });
        return { reportId: id };
      }
      case "agent.ask": {
        const id = uid("cq");
        const from = agentOf(cmd.fromAgentId);
        const to = agentOf(cmd.toAgentId);
        const q = {
          id,
          coordinationId: cmd.coordinationId ?? null,
          assignmentId: cmd.assignmentId ?? null,
          fromAgent: {
            hostId: state.host.id,
            dataEpoch: "epoch-fixture",
            agentId: from.id,
            workspaceId: from.workspaceId,
          },
          toAgent: { hostId: state.host.id, dataEpoch: "epoch-fixture", agentId: to.id, workspaceId: to.workspaceId },
          question: cmd.question,
          options: cmd.options,
          blocking: cmd.blocking,
          status: "open" as const,
          reply: null,
          repliedBy: null,
          createdAt: now,
          answeredAt: null,
        };
        state.crossQuestions.push(q);
        emit({ type: "crossQuestion.upserted", question: clone(q) });
        return { questionId: id };
      }
      case "agent.reply": {
        const idx = state.crossQuestions.findIndex((q) => q.id === cmd.questionId);
        const cur = state.crossQuestions[idx] ?? reject("not_found", "找不到这条跨 Agent 提问");
        const next = {
          ...cur,
          status: "answered" as const,
          reply: cmd.reply,
          repliedBy: "operator",
          answeredAt: now,
        };
        state.crossQuestions[idx] = next;
        emit({ type: "crossQuestion.upserted", question: clone(next) });
        for (const c of Object.values(state.conversations)) {
          for (const it of c.items) {
            if (it.kind === "cross_question" && it.questionId === cmd.questionId) {
              putItem({ ...it, status: "answered", reply: cmd.reply });
            }
          }
        }
        return { questionId: next.id };
      }
      case "agent.handoff": {
        const from =
          (cmd.fromAgentId ? agentOf(cmd.fromAgentId) : state.agents[0]) ?? reject("not_found", "找不到这个 Agent");
        const ws = workspaceOf(cmd.targetWorkspaceId);
        const id = uid("a");
        const executor = cmd.executor ?? from.executor;
        const sameExecutor = executor === from.executor;
        const model = cmd.model ?? (sameExecutor ? from.model : null);
        const effort = cmd.effort ?? (sameExecutor && model === from.model ? from.effort : null);
        putAgent({
          id,
          workspaceId: ws.id,
          title: `${from.title} · 交接`,
          executor,
          model,
          effort,
          permissionMode: cmd.permissionMode ?? from.permissionMode,
          parentId: from.parentId,
          forkOf: from.id,
          state: "running",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: { executor, nativeId: `native-${id}` },
          createdAt: now,
          updatedAt: now,
        });
        const turn = startTurn(id);
        addItem<"user_message">(turn, { kind: "user_message", text: cmd.summary, mentions: [] });
        simulateReply(turn, cmd.summary);
        return { agentId: id };
      }
      case "agent.fork": {
        const src = agentOf(cmd.agentId);
        const targetExecutorId = cmd.targetExecutor ?? src.executor;
        const targetExec = executorOf(targetExecutorId);
        const srcConv = conv(src.id);
        const realTurns = srcConv.turns.filter((t) => t.index > 0).sort((a, b) => a.index - b.index);
        if (cmd.fromTurnId && !realTurns.some((t) => t.id === cmd.fromTurnId)) {
          reject("not_found", "找不到指定的历史回合");
        }
        const mode = cmd.mode ?? "auto";
        const preset: ContextCarryPreset = cmd.contextPreset ?? "standard";
        const lastRealTurn = realTurns.at(-1) ?? null;
        const isHead = !cmd.fromTurnId || cmd.fromTurnId === lastRealTurn?.id;

        let fallbackReason: ForkFallbackReason | null = null;
        if (mode === "context_carry") fallbackReason = "user_selected";
        else if (targetExecutorId !== src.executor) fallbackReason = "cross_executor";
        else if (!targetExec.capabilities.fork) fallbackReason = "unsupported_executor";
        else if (!src.nativeRef) fallbackReason = "no_native_session";
        else if (realTurns.length === 0) fallbackReason = "empty_session";
        else if (runningTurn(src.id) !== null) fallbackReason = "running_source";
        else if (!isHead && !targetExec.capabilities.forkFromTurn) fallbackReason = "unsupported_turn_fork";

        if (mode === "native" && fallbackReason !== null) {
          reject("native_fork_unavailable", `当前无法执行原生分叉（${fallbackReason}）`);
        }

        const id = uid("a");
        const title = cmd.title?.trim() || `${src.title} · 分支`;
        const nextModel =
          cmd.targetModel !== undefined
            ? cmd.targetModel
            : targetExecutorId === src.executor
              ? src.model
              : (targetExec.readiness.models.find((m) => m.isDefault)?.id ??
                targetExec.readiness.models[0]?.id ??
                null);
        const nextEffort =
          targetExecutorId === src.executor
            ? src.effort
            : (targetExec.readiness.models.find((m) => m.id === nextModel)?.defaultEffort ?? null);
        const nextPerm = permissionModeAvailable(targetExec.capabilities, src.permissionMode)
          ? src.permissionMode
          : (targetExec.capabilities.permissionModes[0] ?? "ask");

        state.conversations[id] = { turns: [], items: [] };

        if (fallbackReason === null) {
          const deferred = targetExec.capabilities.forkMaterialization === "deferred";
          const cutIdx = cmd.fromTurnId ? realTurns.findIndex((t) => t.id === cmd.fromTurnId) : realTurns.length - 1;
          const copiedSourceTurns = cutIdx >= 0 ? realTurns.slice(0, cutIdx + 1) : [];
          const lastCopiedSource = copiedSourceTurns.at(-1) ?? null;

          putAgent({
            id,
            workspaceId: src.workspaceId,
            title,
            executor: targetExec.id,
            model: nextModel,
            effort: nextEffort,
            permissionMode: nextPerm,
            parentId: src.parentId,
            forkOf: src.id,
            forkMode: "native",
            forkReason: cmd.reason ?? "fork",
            forkSourceTurnId: lastCopiedSource?.id ?? null,
            pendingNativeFork:
              deferred && src.nativeRef
                ? {
                    sourceNativeRef: clone(src.nativeRef),
                    targetSessionId: `native-${id}`,
                    fromNativeTurnId: cmd.fromTurnId ?? null,
                    capturedTurnCount: copiedSourceTurns.length,
                    createdAt: now,
                  }
                : null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: deferred ? null : { executor: targetExec.id, nativeId: `native-${id}` },
            createdAt: now,
            updatedAt: now,
          });

          let lastNewTurn: Turn | null = null;
          for (const st of copiedSourceTurns) {
            const nt: Turn = {
              ...clone(st),
              id: uid(`${id}-t`),
              agentId: id,
            };
            putTurn(nt);
            lastNewTurn = nt;
            const srcItems = srcConv.items.filter((it) => it.turnId === st.id);
            for (const it of srcItems) {
              putItem({
                ...clone(it),
                id: uid(`${id}-i`),
                agentId: id,
                turnId: nt.id,
              });
            }
          }
          const markerTurn: Turn =
            lastNewTurn ??
            (() => {
              const t0: Turn = {
                id: uid(`${id}-t`),
                agentId: id,
                index: 0,
                status: "completed",
                startedAt: now,
                endedAt: now,
                message: null,
              };
              putTurn(t0);
              return t0;
            })();
          addItem<"fork_marker">(markerTurn, {
            kind: "fork_marker",
            sourceAgentId: src.id,
            sourceTitle: src.title,
            sourceTurnIndex: lastCopiedSource?.index ?? null,
            forkMode: "native",
            ...(deferred ? { deferred: true } : {}),
            reason: null,
          });
          return {
            agentId: id,
            forkMode: "native",
            strategy: deferred ? "native_deferred" : isHead ? "native_head" : "native_turn",
          };
        }

        const bundle = buildFixtureContextBundle(src.id, {
          upToTurnId: cmd.fromTurnId ?? null,
          preset,
        });
        putAgent({
          id,
          workspaceId: src.workspaceId,
          title,
          executor: targetExec.id,
          model: nextModel,
          effort: nextEffort,
          permissionMode: nextPerm,
          parentId: src.parentId,
          forkOf: src.id,
          forkMode: "context_carry",
          forkReason: cmd.reason ?? "fork",
          forkSourceTurnId: bundle.upToTurnId,
          pendingNativeFork: null,
          state: "idle",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: null,
          createdAt: now,
          updatedAt: now,
        });
        const turn0: Turn = {
          id: uid(`${id}-t`),
          agentId: id,
          index: 0,
          status: "completed",
          startedAt: now,
          endedAt: now,
          message: null,
        };
        putTurn(turn0);
        addItem<"carried_context">(turn0, {
          kind: "carried_context",
          bundle,
          reason: fallbackReason,
          deliveryStatus: "pending",
          injectedTurnId: null,
        });
        return {
          agentId: id,
          forkMode: "context_carry",
          strategy: "context_carry",
          fallbackReason,
        };
      }
      case "agent.carriedContext.update": {
        const a = agentOf(cmd.agentId);
        const c = conv(a.id);
        const existing =
          c.items.find(
            (it): it is ItemOf<"carried_context"> => it.id === cmd.itemId && it.kind === "carried_context",
          ) ?? reject("not_found", "找不到携带上下文条目");
        if (existing.deliveryStatus !== "pending") {
          reject("already_injected", "上下文已随首轮消息注入，不可再修改");
        }
        let nextBundle = clone(existing.bundle);
        if (cmd.preset && cmd.markdown === undefined) {
          if (state.agents.some((src) => src.id === existing.bundle.sourceAgentId)) {
            nextBundle = buildFixtureContextBundle(existing.bundle.sourceAgentId, {
              upToTurnId: existing.bundle.upToTurnId,
              preset: cmd.preset,
            });
          } else {
            nextBundle = { ...nextBundle, preset: cmd.preset };
          }
        }
        if (cmd.markdown !== undefined) {
          const md = cmd.markdown;
          const previewLines = md
            .split("\n")
            .map((l) =>
              l
                .replace(/^#+\s*/, "")
                .replace(/^[-*]\s*/, "")
                .replace(/\*\*/g, "")
                .trim(),
            )
            .filter(Boolean)
            .slice(0, 2);
          nextBundle = {
            ...nextBundle,
            ...(cmd.preset ? { preset: cmd.preset } : {}),
            markdown: md,
            estimatedTokens: Math.max(0, Math.ceil(md.length / 3.2)),
            previewLines,
          };
        }
        const nextSkip = cmd.skipContext !== undefined ? cmd.skipContext : existing.skipContext;
        putItem({
          ...existing,
          bundle: nextBundle,
          ...(nextSkip !== undefined ? { skipContext: nextSkip } : {}),
        });
        if (cmd.skipContext !== undefined && a.pendingExecutorSwitch?.itemId === existing.id) {
          putAgent({
            ...a,
            pendingExecutorSwitch: { ...a.pendingExecutorSwitch, skipContext: cmd.skipContext },
          });
        }
        return { itemId: existing.id };
      }
      case "schedule.create":
      case "schedule.update":
      case "schedule.enable":
      case "schedule.setExecution":
      case "schedule.remove":
      case "schedule.run":
        return reject("unsupported", "Scheduling and run records require a Host");
      case "workRun.cancel":
      case "workRun.resume":
      case "workRun.release": {
        const run = state.runs.find((r) => r.id === cmd.runId);
        if (!run) return reject("not_found", "Run not found");
        if (run.revision !== cmd.revision) return reject("revision_conflict", "Run status has changed");
        if (cmd.type === "workRun.release") {
          if (run.status !== "unknown" || run.releasedAt !== null) {
            return reject("run_conflict", "Operation is not allowed in the current state");
          }
          run.releasedAt = now;
        } else if (cmd.type === "workRun.resume") {
          if (run.status !== "held") return reject("run_conflict", "Operation is not allowed in the current state");
          run.status = "queued";
          run.reason = null;
        } else {
          if (!["queued", "held", "starting", "running"].includes(run.status)) {
            return reject("run_conflict", "Operation is not allowed in the current state");
          }
          run.status = "cancelled";
          run.reason = "Cancelled before execution";
          run.endedAt = now;
        }
        run.revision += 1;
        emit({ type: "run.upserted", run: clone(run) });
        return { runId: run.id };
      }
      case "project.create": {
        const id = uid("p");
        state.projects.push({
          id,
          name: cmd.name.trim(),
          personal: false,
          avatar: cmd.avatar ?? null,
          createdAt: now,
        });
        emit({ type: "project.upserted", project: clone(projectOf(id)) });
        return { projectId: id };
      }
      case "project.rename": {
        const p = { ...projectOf(cmd.projectId), name: cmd.name.trim() };
        replace(state.projects, p, (x) => x.id === p.id);
        emit({ type: "project.upserted", project: clone(p) });
        return null;
      }
      case "project.delete": {
        const proj = projectOf(cmd.projectId);
        if (proj.personal) reject("forbidden", "Personal project cannot be deleted");
        const wsIds = state.workspaces.filter((w) => w.projectId === cmd.projectId).map((w) => w.id);
        const wsSet = new Set(wsIds);
        const deletedAgents = state.agents.filter((a) => wsSet.has(a.workspaceId)).length;
        state.workspaces = state.workspaces.filter((w) => w.projectId !== cmd.projectId);
        state.agents = state.agents.filter((a) => !wsSet.has(a.workspaceId));
        state.schedules = state.schedules.filter((s) => !s.workspaceId || !wsSet.has(s.workspaceId));
        state.runs = state.runs.filter((r) => !r.workspaceId || !wsSet.has(r.workspaceId));
        state.projects = state.projects.filter((p) => p.id !== cmd.projectId);
        for (const wsId of wsIds) emit({ type: "workspace.deleted", workspaceId: wsId });
        emit({ type: "project.deleted", projectId: cmd.projectId });
        return {
          projectId: cmd.projectId,
          deletedWorkspaces: String(wsIds.length),
          deletedWorkspaceIds: wsIds.join(","),
          deletedAgents: String(deletedAgents),
        };
      }
      case "workspace.add": {
        const path = cmd.path.trim().replace(/(.)[\\/]+$/, "$1");
        const dup = state.workspaces.find((w) => w.path === path && w.hostId === state.host.id);
        if (dup) {
          const owner = state.projects.find((p) => p.id === dup.projectId)?.name ?? "";
          reject("duplicate_path", `这个目录已经注册为「${owner} / ${dup.name}」`);
        }
        const id = uid("w");
        const folder = workspaceNameFromPath(path);
        const project = cmd.projectId
          ? projectOf(cmd.projectId)
          : { id: uid("p"), name: folder, personal: false, createdAt: now };
        if (cmd.projectId === null) {
          state.projects.push(project);
          emit({ type: "project.upserted", project: clone(project) });
        }
        const name = cmd.name?.trim() || folder;
        const w = {
          id,
          projectId: project.id,
          hostId: state.host.id,
          name,
          path,
          branch: null,
          primary: false,
          worktree: false,
          role: null,
          unavailable: null,
          avatar: cmd.avatar ?? null,
          archived: false,
          createdAt: now,
        };
        state.workspaces.push(w);
        state.files[id] = minimalFiles(name);
        emit({ type: "workspace.upserted", workspace: clone(w) });
        return { workspaceId: id, projectId: project.id };
      }
      case "worktree.linkAgent":
      case "workspace.rename":
      case "workspace.move":
      case "workspace.archive": {
        const w = { ...workspaceOf(cmd.workspaceId) };
        if (cmd.type === "worktree.linkAgent") w.linkedAgentId = cmd.agentId;
        if (cmd.type === "workspace.rename") w.name = cmd.name.trim();
        if (cmd.type === "workspace.move") w.projectId = projectOf(cmd.projectId).id;
        if (cmd.type === "workspace.archive") {
          const archived = cmd.archived ?? true;
          if (archived) {
            const blocker = getWorkspaceArchiveBlocker(w, {
              agents: state.agents,
              isRuntimeActive: (id) => !!runningTurn(id),
            });
            if (blocker) {
              reject(
                blocker.kind === "system_workspace" ? "forbidden" : "busy",
                blocker.kind === "system_workspace"
                  ? "个人项目内置空间不能归档"
                  : "工作区里还有运行中的工作或待处理请求，暂时不能归档",
              );
            }
          }
          w.archived = archived;
        }
        replace(state.workspaces, w, (x) => x.id === w.id);
        emit({ type: "workspace.upserted", workspace: clone(w) });
        return null;
      }
      case "agent.create": {
        const w = workspaceOf(cmd.workspaceId);
        if (w.unavailable) reject("workspace_unavailable", w.unavailable);
        const exec = executorOf(cmd.executor);
        if (exec.readiness.status !== "ready") reject("executor_not_ready", exec.readiness.message ?? "执行器不可用");
        const permissionMode = cmd.permissionMode ?? defaultMode(w.id, exec.id);
        if (!permissionModeAvailable(exec.capabilities, permissionMode))
          reject("permission_mode_unsupported", "此 Agent 不支持这个权限模式");
        if (cmd.parentId) agentOf(cmd.parentId);
        const carriedBundle = cmd.carriedContext
          ? buildFixtureContextBundle(cmd.carriedContext.sourceAgentId, {
              upToTurnId: cmd.carriedContext.upToTurnId ?? null,
              preset: cmd.carriedContext.preset ?? "standard",
              markdownOverride: cmd.carriedContext.markdownOverride ?? null,
            })
          : null;
        const def = exec.readiness.models.find((m) => m.isDefault) ?? exec.readiness.models[0];
        // Reloading fixtures resets the sequence but leaves the browser's conversation cache intact.
        const id = `${uid("a")}-${now.toString(36)}`;
        const effectiveBuiltinSkills = normalizeBuiltinSkillsPolicy(
          cmd.builtinSkills ?? (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).builtinSkills,
        );
        putAgent({
          id,
          workspaceId: w.id,
          title: titleFromText(cmd.text),
          executor: exec.id,
          model: cmd.model ?? def?.id ?? null,
          effort: cmd.effort ?? def?.defaultEffort ?? null,
          ...(cmd.fast !== undefined ? { fast: cmd.fast } : {}),
          ...(cmd.authBindingOverride !== undefined ? { authBindingOverride: cmd.authBindingOverride } : {}),
          permissionMode,
          parentId: cmd.parentId,
          forkOf: carriedBundle ? carriedBundle.sourceAgentId : null,
          ...(cmd.suite !== undefined ? { suite: cmd.suite } : {}),
          ...(cmd.profile !== undefined ? { profile: cmd.profile } : {}),
          ...(isAllBuiltinSkillsEnabled(effectiveBuiltinSkills) ? {} : { builtinSkills: effectiveBuiltinSkills }),
          ...(carriedBundle
            ? {
                forkMode: "context_carry" as ForkMode,
                forkSourceTurnId: carriedBundle.upToTurnId,
              }
            : {}),
          state: "running",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: { executor: exec.id, nativeId: `native-${id}` },
          createdAt: now,
          updatedAt: now,
        });
        let carryTurn0: Turn | null = null;
        if (carriedBundle) {
          carryTurn0 = {
            id: uid(`${id}-t`),
            agentId: id,
            index: 0,
            status: "completed",
            startedAt: now,
            endedAt: now,
            message: null,
          };
          putTurn(carryTurn0);
        }
        const turn = startTurn(id);
        if (carriedBundle && carryTurn0) {
          addItem<"carried_context">(carryTurn0, {
            kind: "carried_context",
            bundle: carriedBundle,
            reason: "handoff",
            deliveryStatus: "injected",
            injectedTurnId: turn.id,
          });
        }
        addItem<"user_message">(turn, {
          kind: "user_message",
          text: cmd.text,
          mentions: cmd.mentions,
          ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
        });
        simulateReply(turn, cmd.text);
        return { agentId: id };
      }
      case "agent.send": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("agent_archived", "已归档的 Agent 是只读的");
        const exec = executorOf(a.executor);
        if (exec.readiness.status !== "ready") reject("executor_not_ready", exec.readiness.message ?? "执行器不可用");
        const running = runningTurn(a.id);
        if (running) {
          if (cmd.mode === "steer") {
            if (!exec.capabilities.steer) reject("steer_unsupported", "此 Agent 不支持引导当前回合");
            addItem<"user_message">(running, {
              kind: "user_message",
              text: cmd.text,
              mentions: cmd.mentions,
              ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
            });
            return null;
          }
          const pending = followUps(a.id);
          const item = addItem<"follow_up">(running, {
            kind: "follow_up",
            text: cmd.text,
            mentions: cmd.mentions,
            ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
            position: (pending.at(-1)?.position ?? -1) + 1,
            revision: 0,
            status: "pending",
            afterTurnId: pending[0]?.afterTurnId === null ? null : running.id,
            admittedTurnId: null,
          });
          return { followUpId: item.id };
        }
        const nextNativeRef = a.pendingNativeFork
          ? { executor: a.executor, nativeId: a.pendingNativeFork.targetSessionId }
          : (a.nativeRef ?? { executor: a.executor, nativeId: `native-${a.id}` });
        touch(a, {
          state: "running",
          attention: null,
          nativeRef: nextNativeRef,
          ...(a.pendingNativeFork ? { pendingNativeFork: null } : {}),
        });
        const turn = startTurn(a.id);
        let hadPendingSwitch = Boolean(a.pendingExecutorSwitch);
        for (const item of conv(a.id).items) {
          if (item.kind === "carried_context" && item.deliveryStatus === "pending") {
            const skip = Boolean(
              item.skipContext ||
                a.pendingExecutorSwitch?.skipContext ||
                item.switchMeta?.mode === "resume_exact" ||
                !item.bundle.markdown.trim(),
            );
            putItem({ ...item, deliveryStatus: skip ? "skipped" : "injected", injectedTurnId: turn.id });
          }
        }
        if (hadPendingSwitch) {
          const curA = agentOf(a.id);
          const sessions = [...(curA.nativeSessions ?? [])];
          const curNativeRef = curA.nativeRef;
          if (curNativeRef) {
            const idx = sessions.findIndex(
              (s) => s.executor === curNativeRef.executor && s.nativeId === curNativeRef.nativeId,
            );
            const entry = {
              executor: curNativeRef.executor,
              nativeId: curNativeRef.nativeId,
              lastSyncedTurnIndex: turn.index,
              lastSyncedTurnId: turn.id,
              lastContextUsage: curA.lastContextUsage ?? null,
              resumable: true,
              updatedAt: now,
            };
            if (idx >= 0) sessions[idx] = entry;
            else sessions.push(entry);
          }
          putAgent({ ...curA, pendingExecutorSwitch: null, nativeSessions: sessions });
          hadPendingSwitch = false;
        }
        addItem<"user_message">(turn, {
          kind: "user_message",
          text: cmd.text,
          mentions: cmd.mentions,
          ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
        });
        simulateReply(turn, cmd.text);
        return { agentId: a.id, turnId: turn.id };
      }
      case "agent.followUp.continue": {
        const a = agentOf(cmd.agentId);
        if (a.archived || runningTurn(a.id)) reject("busy", "这个 Agent 暂不可继续");
        const pending = followUps(a.id);
        const idx = pending.findIndex((entry) => entry.id === cmd.itemId);
        const target = pending[idx] ?? reject("follow_up_changed", "队列已变化，请核对后继续");
        const ordered = idx === 0 ? pending : [target, ...pending.slice(0, idx), ...pending.slice(idx + 1)];
        if (target.action === "compact") {
          const latestTurn = conv(a.id).turns.at(-1);
          patchFollowUp(target, {
            status: "admitted",
            afterTurnId: null,
            admittedTurnId: latestTurn?.id ?? null,
          });
          const compactResult = runFixtureCompact(a, target.text, now);
          if (ordered.length > 1) admitFollowUp(a.id, ordered.slice(1));
          return compactResult;
        }
        return { turnId: admitFollowUp(a.id, ordered) };
      }
      case "agent.followUp.pause": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("archived", "这个 Agent 已归档");
        const pending = followUps(a.id);
        if (pending.length === 0) return null;
        if (cmd.paused) {
          for (const item of pending) {
            if (item.afterTurnId !== null) patchFollowUp(item, { afterTurnId: null });
          }
          return null;
        }
        const running = runningTurn(a.id) ?? reject("not_running", "Agent 当前没有在运行，请使用继续发送启动队列");
        for (const item of pending) {
          if (item.afterTurnId !== running.id) patchFollowUp(item, { afterTurnId: running.id });
        }
        return null;
      }
      case "agent.followUp.steer": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("archived", "这个 Agent 已归档");
        const exec = executorOf(a.executor);
        const running = runningTurn(a.id);
        const pending = followUps(a.id);
        const idx = pending.findIndex((entry) => entry.id === cmd.itemId);
        const item = pending[idx] ?? reject("follow_up_gone", "这条排队指令已被处理");
        if (item.revision !== cmd.revision) reject("follow_up_changed", "这条排队指令已被更新，请核对后重试");
        if (item.action === "compact") reject("unsupported", "上下文压缩将在当前回合结束后自动执行");
        if (exec.capabilities.steer && running) {
          patchFollowUp(item, { status: "admitted", afterTurnId: null, admittedTurnId: running.id });
          addItem<"user_message">(running, {
            kind: "user_message",
            text: item.text,
            mentions: item.mentions,
            ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          });
          return null;
        }
        if (!cmd.interruptIfUnsupported) {
          if (!exec.capabilities.steer) reject("unsupported", "这个 Agent 不支持在运行中引导");
          reject("not_running", "Agent 当前没有在运行");
        }
        if (running) {
          if (!exec.capabilities.cancel) reject("unsupported", "这个 Agent 不支持打断后立即发送");
          for (const i of conv(a.id).items.filter((x) => x.turnId === running.id)) {
            if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming)
              putItem({ ...i, streaming: false });
            if (i.kind === "tool_call" && i.status === "running") putItem({ ...i, status: "failed" });
            if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending")
              putItem({ ...i, status: "cancelled" });
          }
          putTurn({
            ...running,
            status: "interrupted",
            endedAt: now,
            message: "已停止",
            interruptionKind: "user_stop",
          });
        }
        const ordered = idx === 0 ? pending : [item, ...pending.slice(0, idx), ...pending.slice(idx + 1)];
        return { turnId: admitFollowUp(a.id, ordered) };
      }
      case "agent.followUp.edit":
      case "agent.followUp.move":
      case "agent.followUp.withdraw": {
        if (agentOf(cmd.agentId).archived) reject("archived", "这个 Agent 已归档");
        const pending = followUps(cmd.agentId);
        const index = pending.findIndex((item) => item.id === cmd.itemId);
        const item = pending[index] ?? reject("follow_up_gone", "这条排队指令已被处理");
        if (cmd.type === "agent.followUp.withdraw") patchFollowUp(item, { status: "withdrawn", afterTurnId: null });
        else if (cmd.type === "agent.followUp.edit") {
          if (item.revision !== cmd.revision) reject("follow_up_changed", "这条排队指令已被更新，请核对后重试");
          patchFollowUp(item, { text: cmd.text, mentions: cmd.mentions });
        } else if (cmd.relativeToId !== item.id) {
          pending.splice(index, 1);
          const target = pending.findIndex((row) => row.id === cmd.relativeToId);
          if (target < 0) reject("follow_up_changed", "队列已变化");
          pending.splice(target + Number(cmd.side === "after"), 0, item);
          pending.forEach((row, position) => {
            if (row.position !== position) patchFollowUp(row, { position });
          });
        }
        return null;
      }
      case "agent.stop": {
        const a = agentOf(cmd.agentId);
        const turn = runningTurn(a.id) ?? reject("not_running", "当前没有运行中的回合");
        for (const i of conv(a.id).items.filter((x) => x.turnId === turn.id)) {
          if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming)
            putItem({ ...i, streaming: false });
          if (i.kind === "tool_call" && i.status === "running") putItem({ ...i, status: "failed" });
          if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending")
            putItem({ ...i, status: "cancelled" });
        }
        putTurn({ ...turn, status: "interrupted", endedAt: now, message: "已停止", interruptionKind: "user_stop" });
        for (const item of followUps(a.id)) {
          if (item.afterTurnId === turn.id) patchFollowUp(item, { afterTurnId: null });
        }
        touch(a, { state: "interrupted", attention: null });
        return null;
      }
      case "agent.answer": {
        const a = agentOf(cmd.agentId);
        const req = pendingIn(a.id).find((i) => i.requestId === cmd.requestId);
        if (!req || req.kind !== (cmd.answer.kind === "permission" ? "permission_request" : "question"))
          return reject("request_closed", "这个请求已经处理或已撤回");
        if (req.kind === "permission_request" && cmd.answer.kind === "permission") {
          const optionId = cmd.answer.optionId;
          if (!req.options.some((o) => o.id === optionId)) reject("invalid_option", "Agent 没有提供这个选项");
          putItem({ ...req, status: "answered", decision: optionId, decidedAt: now });
        } else if (req.kind === "question" && cmd.answer.kind === "question") {
          if (cmd.answer.answers === null && !req.skipPolicy) return reject("invalid", "Question cannot be skipped");
          putItem(
            cmd.answer.answers === null
              ? { ...req, status: "cancelled", skipped: true, answers: null }
              : { ...req, status: "answered", answers: cmd.answer.answers },
          );
        }
        const left = pendingIn(a.id);
        const attention = left.some((i) => i.kind === "permission_request")
          ? "approval"
          : left.length
            ? "question"
            : a.attention === "approval" || a.attention === "question"
              ? null
              : a.attention;
        const turn = runningTurn(a.id);
        touch(a, { attention, state: turn ? "running" : a.state });
        // The scripted showcase keeps running; other Agents finish the turn once nothing is pending.
        if (turn && !left.length && a.id !== FIXTURE_SHOWCASE_AGENT) simulateReply(turn, "按你的回答继续");
        return null;
      }
      case "agent.rename":
        putAgent({ ...agentOf(cmd.agentId), title: cmd.title.trim(), titleSource: "user" });
        return null;
      case "agent.archive": {
        const a = agentOf(cmd.agentId);
        if (cmd.archived) {
          const blocker = getAgentArchiveBlocker(a, {
            agents: state.agents,
          });
          if (blocker) {
            reject(
              "busy",
              blocker.descendant
                ? `已启用的计划「${blocker.scheduleTitle}」指向下级子 Agent，请先停用或更改目标`
                : `已启用的计划「${blocker.scheduleTitle}」指向这个 Agent，请先停用或更改目标`,
            );
          }
          const targets = collectUnarchivedSubtree(a, state.agents);
          let stoppedCount = 0;
          for (const target of [...targets].reverse()) {
            const turn = runningTurn(target.id);
            const openReqs = pendingIn(target.id);
            if (turn) {
              for (const i of conv(target.id).items.filter((x) => x.turnId === turn.id)) {
                if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming)
                  putItem({ ...i, streaming: false });
                if (i.kind === "tool_call" && i.status === "running") putItem({ ...i, status: "failed" });
                if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending")
                  putItem({ ...i, status: "cancelled" });
              }
              putTurn({
                ...turn,
                status: "interrupted",
                endedAt: now,
                message: "归档前已停止",
                interruptionKind: "archive",
              });
              for (const item of followUps(target.id)) {
                if (item.afterTurnId === turn.id) patchFollowUp(item, { afterTurnId: null });
              }
              stoppedCount += 1;
            } else if (openReqs.length > 0) {
              for (const req of openReqs) putItem({ ...req, status: "cancelled" });
              stoppedCount += 1;
            }
            const nextState = turn || isActiveAgentState(target.state) ? "interrupted" : target.state;
            touch(target, { state: nextState, archived: true, archivedAt: now, unread: false, attention: null });
            for (const run of state.runs) {
              if (run.agentId === target.id && run.status === "unknown" && run.releasedAt === null) {
                run.releasedAt = now;
                run.revision += 1;
                emit({ type: "run.upserted", run: clone(run) });
              }
            }
          }
          return {
            affectedCount: String(targets.length),
            affectedIds: targets.map((t) => t.id).join(","),
            ...(stoppedCount > 0 ? { stoppedCount: String(stoppedCount) } : {}),
          };
        }
        const ws = workspaceOf(a.workspaceId);
        if (ws.archived) reject("archived", "这个 Agent 所在的工作区已归档，请先恢复工作区");
        const ancestors = collectArchivedAncestors(a, state.agents);
        const targets = [...ancestors, ...(a.archived ? [a] : [])];
        for (const target of targets) touch(target, { archived: false, archivedAt: null });
        return { affectedCount: String(targets.length), affectedIds: targets.map((t) => t.id).join(",") };
      }
      case "agent.archiveBatch": {
        const seen = new Set<string>();
        const succeeded: string[] = [];
        const blocked: Array<{ agentId: string; code: string; message: string }> = [];
        for (const rawId of cmd.agentIds) {
          if (seen.has(rawId)) continue;
          seen.add(rawId);
          const a = state.agents.find((x) => x.id === rawId);
          if (!a) {
            blocked.push({ agentId: rawId, code: "not_found", message: "找不到这个 Agent" });
            continue;
          }
          if (cmd.archived) {
            const blocker = getAgentArchiveBlocker(a, {
              agents: state.agents,
            });
            if (blocker) {
              blocked.push({
                agentId: a.id,
                code: "busy",
                message: blocker.descendant
                  ? `已启用的计划「${blocker.scheduleTitle}」指向下级子 Agent，请先停用或更改目标`
                  : `已启用的计划「${blocker.scheduleTitle}」指向这个 Agent，请先停用或更改目标`,
              });
              continue;
            }
            const targets = collectUnarchivedSubtree(a, state.agents);
            for (const target of [...targets].reverse()) {
              const turn = runningTurn(target.id);
              const openReqs = pendingIn(target.id);
              if (turn) {
                for (const i of conv(target.id).items.filter((x) => x.turnId === turn.id)) {
                  if ((i.kind === "agent_message" || i.kind === "reasoning") && i.streaming)
                    putItem({ ...i, streaming: false });
                  if (i.kind === "tool_call" && i.status === "running") putItem({ ...i, status: "failed" });
                  if ((i.kind === "permission_request" || i.kind === "question") && i.status === "pending")
                    putItem({ ...i, status: "cancelled" });
                }
                putTurn({
                  ...turn,
                  status: "interrupted",
                  endedAt: now,
                  message: "归档前已停止",
                  interruptionKind: "archive",
                });
                for (const item of followUps(target.id)) {
                  if (item.afterTurnId === turn.id) patchFollowUp(item, { afterTurnId: null });
                }
              } else if (openReqs.length > 0) {
                for (const req of openReqs) putItem({ ...req, status: "cancelled" });
              }
              const nextState = turn || isActiveAgentState(target.state) ? "interrupted" : target.state;
              touch(target, { state: nextState, archived: true, archivedAt: now, unread: false, attention: null });
              if (!succeeded.includes(target.id)) succeeded.push(target.id);
            }
          } else {
            const ws = state.workspaces.find((w) => w.id === a.workspaceId);
            if (ws?.archived) {
              blocked.push({
                agentId: a.id,
                code: "archived",
                message: "这个 Agent 所在的工作区已归档，请先恢复工作区",
              });
              continue;
            }
            const ancestors = collectArchivedAncestors(a, state.agents);
            const targets = [...ancestors, ...(a.archived ? [a] : [])];
            for (const target of targets) {
              touch(target, { archived: false, archivedAt: null });
              if (!succeeded.includes(target.id)) succeeded.push(target.id);
            }
            if (targets.length === 0 && !succeeded.includes(a.id)) succeeded.push(a.id);
          }
        }
        return {
          succeeded: JSON.stringify(succeeded),
          blocked: JSON.stringify(blocked),
          succeededCount: String(succeeded.length),
          blockedCount: String(blocked.length),
        };
      }
      case "agent.pin":
        putAgent({ ...agentOf(cmd.agentId), pinned: cmd.pinned });
        return null;
      case "agent.markRead":
        putAgent({ ...agentOf(cmd.agentId), unread: false });
        return null;
      case "agent.configure": {
        const a = agentOf(cmd.agentId);
        const switchingExecutor = cmd.executor !== undefined && cmd.executor !== a.executor;
        if (switchingExecutor) {
          if (a.nativeRef || a.pendingNativeFork || runningTurn(a.id)) {
            reject("executor_locked", "会话已建立原生上下文，无法切换执行器");
          }
        }
        const targetExec = executorOf(cmd.executor ?? a.executor);
        if (switchingExecutor && targetExec.readiness.status !== "ready") {
          reject("executor_not_ready", targetExec.readiness.message ?? "执行器不可用");
        }
        if (!permissionModeAvailable(targetExec.capabilities, cmd.permissionMode))
          reject("permission_mode_unsupported", "此 Agent 不支持这个权限模式");
        const permChanged = cmd.permissionMode !== a.permissionMode;
        const orchRequested = cmd.suite !== undefined || cmd.profile !== undefined;
        const nextSuite = cmd.suite !== undefined ? cmd.suite : (a.suite ?? null);
        const suiteEntry = nextSuite
          ? state.library.find((e) => !e.disabled && e.resource.kind === "suite" && e.resource.name === nextSuite)
          : undefined;
        const builtinEntryProfile =
          nextSuite === "goal-driven" ||
          nextSuite === "spec-driven" ||
          nextSuite === "parallel-fanout" ||
          nextSuite === "pipeline" ||
          nextSuite === "council" ||
          nextSuite === "bakeoff" ||
          nextSuite === "cross-host"
            ? "coordinator"
            : null;
        const resolvedEntryProfile =
          suiteEntry?.resource.kind === "suite" ? suiteEntry.resource.orchestration.entryProfile : builtinEntryProfile;
        const rawNextProfile =
          cmd.profile !== undefined ? cmd.profile : cmd.suite !== undefined ? null : (a.profile ?? null);
        const nextProfile = rawNextProfile ?? resolvedEntryProfile;
        const orchChanged = orchRequested && (nextSuite !== (a.suite ?? null) || nextProfile !== (a.profile ?? null));
        const builtinSkillsRequested = cmd.builtinSkills !== undefined;
        const nextBuiltinSkills = builtinSkillsRequested
          ? normalizeBuiltinSkillsPolicy(
              cmd.builtinSkills === null
                ? (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).builtinSkills
                : cmd.builtinSkills,
            )
          : normalizeBuiltinSkillsPolicy(a.builtinSkills);
        const builtinsChanged =
          builtinSkillsRequested && !builtinSkillsPoliciesEqual(a.builtinSkills, nextBuiltinSkills);
        putAgent({
          ...a,
          ...(switchingExecutor ? { executor: targetExec.id } : {}),
          model: cmd.model,
          effort: cmd.effort,
          permissionMode: cmd.permissionMode,
          ...(cmd.fast !== undefined ? { fast: cmd.fast } : {}),
          ...(cmd.authBindingOverride !== undefined ? { authBindingOverride: cmd.authBindingOverride } : {}),
          ...(orchRequested ? { suite: nextSuite, profile: nextProfile } : {}),
          ...(builtinSkillsRequested
            ? { builtinSkills: isAllBuiltinSkillsEnabled(nextBuiltinSkills) ? null : nextBuiltinSkills }
            : {}),
        });
        const orchestrationEffect = orchChanged
          ? runningTurn(a.id)
            ? ("deferred_to_next_turn" as const)
            : ("applied" as const)
          : undefined;
        const builtinSkillsEffect = builtinsChanged
          ? runningTurn(a.id)
            ? ("deferred_to_next_turn" as const)
            : ("applied" as const)
          : undefined;
        if (!permChanged) {
          if (!orchestrationEffect && !builtinSkillsEffect) return null;
          return {
            ...(orchestrationEffect ? { orchestrationEffect } : {}),
            ...(builtinSkillsEffect ? { builtinSkillsEffect } : {}),
          };
        }
        let autoApprovedCount = 0;
        if (cmd.permissionMode === "full") {
          for (const req of pendingIn(a.id)) {
            if (req.kind !== "permission_request") continue;
            const allowOpt = automaticApprovalOption(req.options);
            if (!allowOpt) continue;
            putItem({
              ...req,
              status: "answered",
              decision: allowOpt.label,
              decisionId: allowOpt.id,
              decidedAt: now,
            });
            autoApprovedCount += 1;
          }
          if (autoApprovedCount > 0) {
            const left = pendingIn(a.id);
            const nextAttention = left.some((i) => i.kind === "permission_request")
              ? "approval"
              : left.length
                ? "question"
                : a.attention === "approval" || a.attention === "question"
                  ? null
                  : a.attention;
            const latestAgent = agentOf(a.id);
            if (latestAgent.attention !== nextAttention) touch(latestAgent, { attention: nextAttention });
          }
        }
        return {
          permissionEffect: "applied",
          ...(autoApprovedCount > 0 ? { autoApprovedCount: String(autoApprovedCount) } : {}),
          ...(orchestrationEffect ? { orchestrationEffect } : {}),
          ...(builtinSkillsEffect ? { builtinSkillsEffect } : {}),
        };
      }
      case "agent.switchExecutor": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("archived", "Agent 已归档");
        if (runningTurn(a.id)) reject("busy", "等待当前回复结束后即可切换 Agent");
        const isReverting =
          cmd.revert === true ||
          (a.pendingExecutorSwitch != null &&
            cmd.executor !== undefined &&
            cmd.executor === a.pendingExecutorSwitch.fromExecutor);
        if (isReverting) {
          const staged = a.pendingExecutorSwitch;
          if (!staged) return reject("invalid_state", "没有待撤销的执行器切换");
          const c = conv(a.id);
          c.items = c.items.filter((it) => it.id !== staged.itemId);
          emit({ type: "item.removed", agentId: a.id, itemId: staged.itemId });
          const restored: Agent = {
            ...a,
            executor: staged.fromExecutor,
            model: staged.fromModel,
            effort: staged.fromEffort,
            permissionMode: staged.fromPermissionMode,
            authBindingOverride: staged.fromAuthBindingOverride ?? null,
            nativeRef: staged.fromNativeRef,
            pendingNativeFork: staged.fromPendingNativeFork ?? null,
            lastContextUsage: staged.fromLastContextUsage ?? null,
            usage: staged.fromUsage ?? null,
            pendingExecutorSwitch: null,
          };
          if (staged.fromFast !== undefined) restored.fast = staged.fromFast;
          else delete restored.fast;
          putAgent(restored);
          return { agentId: a.id, executor: restored.executor, reverted: "true" };
        }
        const targetId = cmd.executor;
        if (!targetId) return reject("invalid", "需要提供目标执行器");
        if (targetId === a.executor) return { agentId: a.id, executor: a.executor, mode: "noop" };
        const targetExec = executorOf(targetId);
        if (targetExec.readiness.status !== "ready") {
          reject("executor_not_ready", targetExec.readiness.message ?? "执行器不可用");
        }
        const nextPerm = cmd.permissionMode ?? a.permissionMode;
        const c = conv(a.id);
        const realTurns = c.turns.filter((t) => t.index > 0).sort((x, y) => x.index - y.index);
        const lastRealTurn = realTurns.at(-1) ?? null;
        const existingPending = a.pendingExecutorSwitch ?? null;
        const origin = existingPending
          ? {
              fromExecutor: existingPending.fromExecutor,
              fromModel: existingPending.fromModel,
              fromEffort: existingPending.fromEffort,
              ...(existingPending.fromFast !== undefined ? { fromFast: existingPending.fromFast } : {}),
              fromPermissionMode: existingPending.fromPermissionMode,
              fromAuthBindingOverride: existingPending.fromAuthBindingOverride ?? null,
              fromNativeRef: existingPending.fromNativeRef,
              fromPendingNativeFork: existingPending.fromPendingNativeFork ?? null,
              fromLastContextUsage: existingPending.fromLastContextUsage ?? null,
              fromUsage: existingPending.fromUsage ?? null,
            }
          : {
              fromExecutor: a.executor,
              fromModel: a.model,
              fromEffort: a.effort,
              ...(a.fast !== undefined ? { fromFast: a.fast } : {}),
              fromPermissionMode: a.permissionMode,
              fromAuthBindingOverride: a.authBindingOverride ?? null,
              fromNativeRef: a.nativeRef,
              fromPendingNativeFork: a.pendingNativeFork ?? null,
              fromLastContextUsage: a.lastContextUsage ?? null,
              fromUsage: a.usage ?? null,
            };
        const sessions = [...(a.nativeSessions ?? [])];
        const sourceNativeRef = a.nativeRef;
        if (!existingPending && sourceNativeRef) {
          const idx = sessions.findIndex(
            (s) => s.executor === sourceNativeRef.executor && s.nativeId === sourceNativeRef.nativeId,
          );
          const rec = {
            executor: sourceNativeRef.executor,
            nativeId: sourceNativeRef.nativeId,
            lastSyncedTurnIndex: lastRealTurn?.index ?? 0,
            lastSyncedTurnId: lastRealTurn?.id ?? null,
            lastContextUsage: a.lastContextUsage ?? null,
            resumable: true,
            updatedAt: now,
          };
          if (idx >= 0) sessions[idx] = rec;
          else sessions.push(rec);
        }
        const savedTarget = targetExec.capabilities.resume
          ? (sessions.find((s) => s.executor === targetExec.id && s.resumable !== false) ?? null)
          : null;
        const latestIndex = lastRealTurn?.index ?? 0;
        const mode: "fresh" | "resume_delta" | "resume_exact" = savedTarget
          ? latestIndex > savedTarget.lastSyncedTurnIndex
            ? "resume_delta"
            : "resume_exact"
          : "fresh";
        const resumeTargetRef = savedTarget ? { executor: savedTarget.executor, nativeId: savedTarget.nativeId } : null;
        const deltaFromTurnIndex = mode === "resume_delta" && savedTarget ? savedTarget.lastSyncedTurnIndex + 1 : null;
        const preset = cmd.contextPreset ?? "standard";
        const bundle = buildFixtureContextBundle(a.id, {
          upToTurnId: lastRealTurn?.id ?? null,
          preset,
        });
        const finalBundle =
          mode === "resume_exact"
            ? { ...bundle, turnCount: 0, estimatedTokens: 0, markdown: "", previewLines: [] }
            : deltaFromTurnIndex && deltaFromTurnIndex > 1
              ? {
                  ...bundle,
                  fromTurnIndex: deltaFromTurnIndex,
                  turnCount: Math.max(1, latestIndex - deltaFromTurnIndex + 1),
                }
              : bundle;
        const skipContext = cmd.skipContext ?? (mode === "resume_exact" || finalBundle.turnCount === 0);
        const existingItem = existingPending
          ? c.items.find(
              (it): it is ItemOf<"carried_context"> =>
                it.id === existingPending.itemId && it.kind === "carried_context" && it.deliveryStatus === "pending",
            )
          : null;
        const itemId = existingItem?.id ?? uid("i");
        const targetTurnId = existingItem?.turnId ?? lastRealTurn?.id ?? c.turns[0]?.id ?? startTurn(a.id).id;
        const order =
          existingItem?.order ??
          c.items.filter((it) => it.turnId === targetTurnId).reduce((m, it) => Math.max(m, it.order), -1) + 1;
        putItem({
          id: itemId,
          agentId: a.id,
          turnId: targetTurnId,
          order,
          createdAt: existingItem?.createdAt ?? now,
          kind: "carried_context",
          bundle: finalBundle,
          reason: "executor_switch",
          deliveryStatus: "pending",
          injectedTurnId: null,
          skipContext,
          switchMeta: {
            fromExecutor: origin.fromExecutor,
            toExecutor: targetExec.id,
            mode,
            resumedNativeId: resumeTargetRef?.nativeId ?? null,
          },
        });
        putAgent({
          ...a,
          executor: targetExec.id,
          model: cmd.model ?? targetExec.readiness.models[0]?.id ?? null,
          effort: cmd.effort ?? null,
          permissionMode: nextPerm,
          authBindingOverride: null,
          nativeRef: resumeTargetRef,
          pendingNativeFork: null,
          nativeSessions: sessions,
          lastContextUsage: savedTarget && resumeTargetRef ? (savedTarget.lastContextUsage ?? null) : null,
          usage: null,
          pendingExecutorSwitch: {
            ...origin,
            itemId,
            resumeTargetRef,
            deltaFromTurnIndex,
            skipContext,
            createdAt: existingPending?.createdAt ?? now,
          },
          ...(cmd.fast !== undefined ? { fast: cmd.fast } : {}),
        });
        return { agentId: a.id, executor: targetExec.id, mode, itemId };
      }
      case "companion.defaults.update": {
        const patch = cmd.patch;
        state.companionDefaults = HostCompanionDefaults.parse({
          ...state.companionDefaults,
          ...patchCompanionRoleDefaults(state.companionDefaults, patch),
          ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
          ...(patch.defaultWorkspacePolicy !== undefined
            ? { defaultWorkspacePolicy: patch.defaultWorkspacePolicy }
            : {}),
          ...(patch.defaultPace !== undefined ? { defaultPace: patch.defaultPace } : {}),
          ...(patch.maxConcurrentWorkersPerCompanion !== undefined
            ? { maxConcurrentWorkersPerCompanion: patch.maxConcurrentWorkersPerCompanion }
            : {}),
          ...(patch.maxHostCompanionSlots !== undefined ? { maxHostCompanionSlots: patch.maxHostCompanionSlots } : {}),
          ...(patch.reservedForegroundSlots !== undefined
            ? { reservedForegroundSlots: patch.reservedForegroundSlots }
            : {}),
          ...(patch.idleCloseMs !== undefined ? { idleCloseMs: patch.idleCloseMs } : {}),
          ...(patch.allowCrossHostDelegation !== undefined
            ? { allowCrossHostDelegation: patch.allowCrossHostDelegation }
            : {}),
          ...(patch.allowRelayWebhooks !== undefined ? { allowRelayWebhooks: patch.allowRelayWebhooks } : {}),
          ...(patch.libraryBindings !== undefined ? { libraryBindings: clone(patch.libraryBindings) } : {}),
          quietHours: {
            enabled: patch.quietHours?.enabled ?? state.companionDefaults.quietHours.enabled,
            start: patch.quietHours?.start ?? state.companionDefaults.quietHours.start,
            end: patch.quietHours?.end ?? state.companionDefaults.quietHours.end,
            timeZone: patch.quietHours?.timeZone ?? state.companionDefaults.quietHours.timeZone,
          },
          voice: {
            sttEnabled: patch.voice?.sttEnabled ?? state.companionDefaults.voice.sttEnabled,
            ttsEnabled: patch.voice?.ttsEnabled ?? state.companionDefaults.voice.ttsEnabled,
            autoReadReplies: patch.voice?.autoReadReplies ?? state.companionDefaults.voice.autoReadReplies,
            defaultVoiceId:
              patch.voice?.defaultVoiceId !== undefined
                ? patch.voice.defaultVoiceId
                : state.companionDefaults.voice.defaultVoiceId,
          },
          updatedAt: now,
        });
        emit({ type: "companion.defaults.updated", defaults: clone(state.companionDefaults) });
        return { hostId: state.host.id };
      }
      case "companion.create": {
        const companionId = uid("companion");
        const baseSlug = sanitizeCompanionSlug(cmd.slug ?? cmd.name, "companion");
        const slug = state.companions.some((p) => p.slug === baseSlug)
          ? `${baseSlug}-${companionId.slice(-4)}`
          : baseSlug;
        const hasActivePrimary = state.companions.some((p) => p.isPrimary && p.status !== "archived");
        const isPrimary = cmd.isPrimary === true || !hasActivePrimary;
        if (isPrimary) {
          for (let i = 0; i < state.companions.length; i++) {
            const existing = state.companions[i];
            if (existing?.isPrimary) {
              const updated = { ...existing, isPrimary: false, updatedAt: now };
              state.companions[i] = updated;
              emit({ type: "companion.upserted", companion: toCompanionSummary(updated), config: clone(updated) });
            }
          }
          state.primaryCompanionId = companionId;
        }
        const base = createDefaultCompanionInstanceConfig({
          companionId,
          hostId: state.host.id,
          dataEpoch: state.host.dataEpoch ?? "epoch-fixture",
          workspacePath: cmd.workspacePath ?? `~/.ramulus/companions/${slug}`,
          slug,
          isPrimary,
          pinned: cmd.pinned ?? false,
          configured: true,
          isCustomDirectory: Boolean(cmd.workspacePath),
          now,
        });
        const next = CompanionInstanceConfig.parse({
          ...base,
          appearance: {
            speciesId: cmd.appearance?.speciesId ?? base.appearance.speciesId,
            colorwayId: cmd.appearance?.colorwayId ?? base.appearance.colorwayId,
            accessoryId: cmd.appearance?.accessoryId ?? base.appearance.accessoryId,
            ...(cmd.appearance?.accessoryIds !== undefined ? { accessoryIds: cmd.appearance.accessoryIds } : {}),
            customCoatColor:
              cmd.appearance?.customCoatColor !== undefined
                ? cmd.appearance.customCoatColor
                : base.appearance.customCoatColor,
            ...(cmd.appearance?.customAccentColor !== undefined
              ? { customAccentColor: cmd.appearance.customAccentColor }
              : {}),
            ...(cmd.appearance?.customEyeColor !== undefined ? { customEyeColor: cmd.appearance.customEyeColor } : {}),
            ...(cmd.appearance?.eyeStyle !== undefined ? { eyeStyle: cmd.appearance.eyeStyle } : {}),
            ...(cmd.appearance?.motionStyle !== undefined ? { motionStyle: cmd.appearance.motionStyle } : {}),
            ...(cmd.appearance?.customAvatar !== undefined ? { customAvatar: cmd.appearance.customAvatar } : {}),
            customImage:
              cmd.appearance?.customImage !== undefined ? cmd.appearance.customImage : base.appearance.customImage,
            customImageKind:
              cmd.appearance?.customImageKind !== undefined
                ? cmd.appearance.customImageKind
                : base.appearance.customImageKind,
            ...(cmd.appearance?.backdropPreset !== undefined ? { backdropPreset: cmd.appearance.backdropPreset } : {}),
          },
          persona: {
            name: cmd.persona?.name ?? cmd.name,
            tone: cmd.persona?.tone ?? base.persona.tone,
            greeting: cmd.persona?.greeting ?? base.persona.greeting,
            rules: cmd.persona?.rules ? [...cmd.persona.rules] : base.persona.rules,
          },
          mainExec: patchCompanionExecutor(base.mainExec, cmd.mainExec),
          workerExec: patchCompanionExecutor(base.workerExec, cmd.workerExec),
          permissionMode: cmd.permissionMode !== undefined ? cmd.permissionMode : base.permissionMode,
          quiet: cmd.quiet ?? base.quiet,
          paceOverride: cmd.paceOverride !== undefined ? cmd.paceOverride : base.paceOverride,
          quietHoursOverride: cmd.quietHoursOverride ?? base.quietHoursOverride,
          workspaceGrants: cmd.workspaceGrants ? clone(cmd.workspaceGrants) : base.workspaceGrants,
          libraryBindings: cmd.libraryBindings ? clone(cmd.libraryBindings) : base.libraryBindings,
        });
        state.companions.push(next);
        state.companionMessages[next.companionId] = [];
        state.companionTurns[next.companionId] = [];
        state.companionWorkers[next.companionId] = [];
        state.companionDelegations[next.companionId] = [];
        state.companionMatters[next.companionId] = [];
        state.companionMemory[next.companionId] = { files: [], contents: {} };
        state.companionMemoryRuns[next.companionId] = [];
        state.companionTriggers[next.companionId] = [];
        state.companionTriggerRuns[next.companionId] = [];
        state.companionNotificationRules[next.companionId] = [
          {
            ruleId: uid("nrule"),
            companionId: next.companionId,
            mode: "inherit",
            desktopLocal: true,
            mobileRedactedPush: true,
            outboundWebhookUrl: null,
            outboundWebhookCredentialId: null,
            outboundWebhookVerified: false,
          },
        ];
        state.companionNotificationDeliveries[next.companionId] = [];
        state.companionFiles[next.companionId] = [
          {
            path: "AGENTS.md",
            size: 120,
            text: `<!-- RAMULUS COMPANION MANAGED BEGIN -->\nCompanion: ${next.persona.name}\n<!-- RAMULUS COMPANION MANAGED END -->\n`,
          },
          { path: "SOUL.md", size: 80, text: `# ${next.persona.name}\n\n${next.persona.greeting}\n` },
        ];
        state.companionCapabilities[next.companionId] = {
          companionId: next.companionId,
          runtimeRevision: next.runtimeRevision,
          memoryRevision: next.memoryRevision,
          instructionBudget: {
            usedBytes: 2400,
            limitBytes: 32768,
            ratio: 0.073,
            status: "ok",
            breakdown: [
              { label: "AGENTS.md", bytes: 1200 },
              { label: "SOUL.md", bytes: 1200 },
            ],
          },
          discoveredSkills: [
            {
              name: "ramulus-companion-main",
              source: "builtin",
              level: "prepared",
              nativePath: ".agents/skills/ramulus-companion-main/SKILL.md",
              conflictReason: null,
              lastUsedTurnId: null,
            },
          ],
          effectiveGrants: {
            permissionMode: next.permissionMode ?? state.companionDefaults.permissionMode,
            defaultWorkspacePolicy: state.companionDefaults.defaultWorkspacePolicy,
            workspaceGrants: next.workspaceGrants,
            readOnly: (next.permissionMode ?? state.companionDefaults.permissionMode) === "read-only",
          },
        };
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        return { companionId: next.companionId };
      }
      case "companion.configure": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        const p = cmd.patch;
        const nextSpecies = getCompanionSpecies(p.appearance?.speciesId ?? cur.appearance.speciesId);
        const nextColorway = getCompanionColorway(
          nextSpecies.id,
          p.appearance?.colorwayId ?? cur.appearance.colorwayId,
        );
        const nextAccessory = getCompanionAccessory(p.appearance?.accessoryId ?? cur.appearance.accessoryId);
        const next = CompanionInstanceConfig.parse({
          ...cur,
          configured: p.configured ?? true,
          pinned: p.pinned !== undefined ? p.pinned : cur.pinned,
          appearance: {
            speciesId: nextSpecies.id,
            colorwayId: nextColorway.id,
            accessoryId: nextAccessory.id,
            ...(p.appearance?.accessoryIds !== undefined
              ? { accessoryIds: p.appearance.accessoryIds }
              : cur.appearance.accessoryIds !== undefined
                ? { accessoryIds: cur.appearance.accessoryIds }
                : {}),
            customCoatColor:
              p.appearance?.customCoatColor !== undefined
                ? p.appearance.customCoatColor
                : cur.appearance.customCoatColor,
            ...(p.appearance?.customAccentColor !== undefined
              ? { customAccentColor: p.appearance.customAccentColor }
              : cur.appearance.customAccentColor !== undefined
                ? { customAccentColor: cur.appearance.customAccentColor }
                : {}),
            ...(p.appearance?.customEyeColor !== undefined
              ? { customEyeColor: p.appearance.customEyeColor }
              : cur.appearance.customEyeColor !== undefined
                ? { customEyeColor: cur.appearance.customEyeColor }
                : {}),
            frameStyle: p.appearance?.frameStyle ?? cur.appearance.frameStyle,
            ...(p.appearance?.eyeStyle !== undefined
              ? { eyeStyle: p.appearance.eyeStyle }
              : cur.appearance.eyeStyle !== undefined
                ? { eyeStyle: cur.appearance.eyeStyle }
                : {}),
            ...(p.appearance?.motionStyle !== undefined
              ? { motionStyle: p.appearance.motionStyle }
              : cur.appearance.motionStyle !== undefined
                ? { motionStyle: cur.appearance.motionStyle }
                : {}),
            ...(p.appearance?.customAvatar !== undefined
              ? { customAvatar: p.appearance.customAvatar }
              : cur.appearance.customAvatar !== undefined
                ? { customAvatar: cur.appearance.customAvatar }
                : {}),
            customImage:
              p.appearance?.customImage !== undefined ? p.appearance.customImage : cur.appearance.customImage,
            customImageKind:
              p.appearance?.customImageKind !== undefined
                ? p.appearance.customImageKind
                : cur.appearance.customImageKind,
            ...(p.appearance?.backdropPreset !== undefined
              ? { backdropPreset: p.appearance.backdropPreset }
              : cur.appearance.backdropPreset !== undefined
                ? { backdropPreset: cur.appearance.backdropPreset }
                : {}),
          },
          persona: {
            name: p.persona?.name ?? cur.persona.name,
            tone: p.persona?.tone ?? cur.persona.tone,
            greeting: p.persona?.greeting ?? cur.persona.greeting,
            rules: p.persona?.rules ? [...p.persona.rules] : cur.persona.rules,
          },
          mainExec: patchCompanionExecutor(cur.mainExec, p.mainExec),
          workerExec: patchCompanionExecutor(cur.workerExec, p.workerExec),
          permissionMode: p.permissionMode !== undefined ? p.permissionMode : cur.permissionMode,
          quiet: p.quiet ?? cur.quiet,
          paceOverride: p.paceOverride !== undefined ? p.paceOverride : cur.paceOverride,
          quietHoursOverride: p.quietHoursOverride ?? cur.quietHoursOverride,
          libraryBindings: p.libraryBindings ? clone(p.libraryBindings) : cur.libraryBindings,
          computerScope: p.computerScope !== undefined ? p.computerScope : cur.computerScope,
          ...(p.voiceOverride || cur.voiceOverride
            ? {
                voiceOverride: {
                  voiceId:
                    p.voiceOverride?.voiceId !== undefined
                      ? p.voiceOverride.voiceId
                      : (cur.voiceOverride?.voiceId ?? null),
                  autoRead: p.voiceOverride?.autoRead ?? cur.voiceOverride?.autoRead ?? "inherit",
                },
              }
            : {}),
          updatedAt: now,
        });
        state.companions[idx] = next;
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        return { companionId: next.companionId };
      }
      case "companion.setPrimary": {
        const target =
          state.companions.find((p) => p.companionId === cmd.companionId) ??
          reject("not_found", "找不到这个 Companion");
        for (let i = 0; i < state.companions.length; i++) {
          const cur = state.companions[i];
          if (!cur) continue;
          const shouldBePrimary = cur.companionId === target.companionId;
          if (cur.isPrimary !== shouldBePrimary) {
            const updated = { ...cur, isPrimary: shouldBePrimary, updatedAt: now };
            state.companions[i] = updated;
            emit({ type: "companion.upserted", companion: toCompanionSummary(updated), config: clone(updated) });
          }
        }
        state.primaryCompanionId = target.companionId;
        return { primaryCompanionId: target.companionId };
      }
      case "companion.pause":
      case "companion.resume":
      case "companion.archive": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        const status =
          cmd.type === "companion.pause"
            ? "paused"
            : cmd.type === "companion.resume"
              ? "active"
              : cmd.archived
                ? "archived"
                : "active";
        const isArchiving = cmd.type === "companion.archive" && cmd.archived;
        const isUnarchiving = cmd.type === "companion.archive" && !cmd.archived;
        const hasOtherActivePrimary = state.companions.some(
          (p) => p.companionId !== cur.companionId && p.isPrimary && p.status !== "archived",
        );
        const nextIsPrimary = isArchiving
          ? false
          : isUnarchiving
            ? cur.isPrimary || !hasOtherActivePrimary
            : cur.isPrimary;
        const next: CompanionInstanceConfig = { ...cur, status, isPrimary: nextIsPrimary, updatedAt: now };
        state.companions[idx] = next;
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        let nextPrimaryCompanionId: string | null = nextIsPrimary ? next.companionId : null;
        if (isArchiving && cur.isPrimary) {
          const candidates = state.companions.filter(
            (p) => p.companionId !== cur.companionId && p.status !== "archived",
          );
          const successor = candidates.find((p) => p.pinned) ?? candidates[0] ?? null;
          if (successor) {
            const sIdx = state.companions.findIndex((p) => p.companionId === successor.companionId);
            const promoted: CompanionInstanceConfig = { ...successor, isPrimary: true, updatedAt: now };
            if (sIdx >= 0) state.companions[sIdx] = promoted;
            state.primaryCompanionId = promoted.companionId;
            nextPrimaryCompanionId = promoted.companionId;
            emit({ type: "companion.upserted", companion: toCompanionSummary(promoted), config: clone(promoted) });
          } else {
            state.primaryCompanionId = null;
          }
        } else if (isUnarchiving && nextIsPrimary) {
          state.primaryCompanionId = next.companionId;
        }
        return { companionId: next.companionId, status, ...(nextPrimaryCompanionId ? { nextPrimaryCompanionId } : {}) };
      }
      case "companion.delete": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        state.companions.splice(idx, 1);
        emit({ type: "companion.removed", companionId: cur.companionId });
        let nextPrimaryCompanionId: string | null = null;
        if (cur.isPrimary) {
          const candidates = state.companions.filter((p) => p.status !== "archived");
          const successor = candidates.find((p) => p.pinned) ?? candidates[0] ?? null;
          if (successor) {
            const sIdx = state.companions.findIndex((p) => p.companionId === successor.companionId);
            const promoted: CompanionInstanceConfig = { ...successor, isPrimary: true, updatedAt: now };
            if (sIdx >= 0) state.companions[sIdx] = promoted;
            state.primaryCompanionId = promoted.companionId;
            nextPrimaryCompanionId = promoted.companionId;
            emit({ type: "companion.upserted", companion: toCompanionSummary(promoted), config: clone(promoted) });
          } else {
            state.primaryCompanionId = null;
          }
        }
        return {
          deletedCompanionId: cur.companionId,
          deletedFiles: "false",
          ...(nextPrimaryCompanionId ? { nextPrimaryCompanionId } : {}),
        };
      }
      case "companion.bindDirectory": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        const trimmed = cmd.path.trim();
        if (
          trimmed === "/" ||
          trimmed === "~" ||
          state.workspaces.some((w) => w.path === trimmed) ||
          state.companions.some((p) => p.companionId !== cur.companionId && p.workspacePath === trimmed)
        ) {
          reject("directory_collision", "所选目录与其他 Companion、工作区或受保护目录冲突");
        }
        const next: CompanionInstanceConfig = {
          ...cur,
          workspacePath: trimmed,
          isCustomDirectory: true,
          status: "active",
          workspaceUnavailableReason: null,
          runtimeRevision: `rev-${uid("bind").slice(-6)}`,
          updatedAt: now,
        };
        state.companions[idx] = next;
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        return { companionId: next.companionId, workspacePath: next.workspacePath };
      }
      case "companion.unbindDirectory": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        const next: CompanionInstanceConfig = {
          ...cur,
          workspacePath: `~/.ramulus/companions/${cur.slug}`,
          isCustomDirectory: false,
          status: "active",
          workspaceUnavailableReason: null,
          runtimeRevision: `rev-${uid("unbind").slice(-6)}`,
          updatedAt: now,
        };
        state.companions[idx] = next;
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        return { companionId: next.companionId, workspacePath: next.workspacePath };
      }
      case "companion.grant.workspace": {
        const idx = state.companions.findIndex((p) => p.companionId === cmd.companionId);
        const cur = state.companions[idx] ?? reject("not_found", "找不到这个 Companion");
        const filtered = cur.workspaceGrants.filter(
          (g) => !(g.scopeKind === cmd.scopeKind && g.scopeId === cmd.scopeId),
        );
        const nextGrants = cmd.access
          ? [
              ...filtered,
              {
                scopeKind: cmd.scopeKind,
                scopeId: cmd.scopeId,
                access: cmd.access,
                grantedAt: now,
                grantedBy: "local-operator",
              },
            ]
          : filtered;
        const next: CompanionInstanceConfig = { ...cur, workspaceGrants: nextGrants, updatedAt: now };
        state.companions[idx] = next;
        const cap = state.companionCapabilities[cur.companionId];
        if (cap) cap.effectiveGrants.workspaceGrants = clone(nextGrants);
        emit({ type: "companion.upserted", companion: toCompanionSummary(next), config: clone(next) });
        return { companionId: next.companionId };
      }
      case "companion.send": {
        const companion =
          state.companions.find((p) => p.companionId === cmd.companionId) ??
          reject("not_found", "找不到这个 Companion");
        if (!state.companionMessages[companion.companionId]) state.companionMessages[companion.companionId] = [];
        const msgs = state.companionMessages[companion.companionId] ?? [];
        if (!state.companionTurns[companion.companionId]) state.companionTurns[companion.companionId] = [];
        const turns = state.companionTurns[companion.companionId] ?? [];
        const nextSeq = msgs.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
        const turnId = uid("pt");
        const userMsg: CompanionPublicMessage = {
          messageId: uid("pm"),
          seq: nextSeq,
          companionId: companion.companionId,
          hostId: state.host.id,
          turnId,
          role: "user",
          intent: null,
          mood: null,
          text: cmd.text,
          sourceKind: "chat",
          sourceLabel: null,
          matterId: cmd.matterId ?? null,
          urgency: "normal",
          choices: [],
          refs: cmd.refs ? clone(cmd.refs) : [],
          artifacts: [],
          execSummary: null,
          clientCommandId: null,
          createdAt: now,
        };
        msgs.push(userMsg);
        emit({ type: "companion.message.upserted", message: clone(userMsg) });

        const selection = companionExecutorSettings(state.companionDefaults, companion, "main", {
          executors: state.executors,
          preferences: (userPreferences?.data.composer as ModelPreferences | undefined) ?? null,
        });
        const turn: CompanionTurn = {
          turnId,
          companionId: companion.companionId,
          priority: "P0",
          sourceKind: "chat",
          triggerId: null,
          triggerRunId: null,
          untrustedSource: false,
          grantCap: "standard",
          status: "running",
          publicDelivery: null,
          silenceReason: null,
          executor: selection.executor,
          model: selection.model,
          nativeSessionId: `sess-${companion.slug}`,
          sessionResetReason: null,
          runtimeRevision: companion.runtimeRevision,
          memoryRevision: companion.memoryRevision,
          inputPreview: cmd.text.slice(0, 400),
          traceRelPath: `traces/${turnId}.jsonl`,
          toolCount: 0,
          error: null,
          queuedAt: now,
          startedAt: now,
          endedAt: null,
        };
        turns.unshift(turn);
        emit({ type: "companion.turn.upserted", turn: clone(turn) });

        later(Math.max(20, Math.min(interval * 2, 160)), () => {
          const currentTurn = (state.companionTurns[companion.companionId] ?? []).find((t) => t.turnId === turnId);
          if (currentTurn?.status !== "running") return;
          const progressSeq = msgs.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
          const progMsg: CompanionPublicMessage = {
            messageId: uid("pm"),
            seq: progressSeq,
            companionId: companion.companionId,
            hostId: state.host.id,
            turnId,
            role: "companion",
            intent: "progress",
            mood: "focused",
            text: `正在检索 ${companion.persona.name} 工作区与记忆…`,
            sourceKind: "chat",
            sourceLabel: null,
            matterId: cmd.matterId ?? null,
            urgency: "normal",
            choices: [],
            refs: [],
            artifacts: [],
            execSummary: null,
            clientCommandId: null,
            createdAt: Date.now(),
          };
          msgs.push(progMsg);
          emit({ type: "companion.message.upserted", message: clone(progMsg) });

          later(Math.max(25, Math.min(interval * 3, 220)), () => {
            const t2 = (state.companionTurns[companion.companionId] ?? []).find((t) => t.turnId === turnId);
            if (t2?.status !== "running") return;
            const ansSeq = msgs.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
            const ansMsg: CompanionPublicMessage = {
              messageId: uid("pm"),
              seq: ansSeq,
              companionId: companion.companionId,
              hostId: state.host.id,
              turnId,
              role: "companion",
              intent: "answer",
              mood: "happy",
              text: `收到：「${titleFromText(cmd.text)}」。\n\n这是来自 **${companion.persona.name}**（合成 Fixture）的公开回复。`,
              sourceKind: "chat",
              sourceLabel: null,
              matterId: cmd.matterId ?? null,
              urgency: "normal",
              choices: [],
              refs: [],
              artifacts: [],
              execSummary: {
                durationMs: 320,
                toolCount: 2,
                workerCount: 0,
                delegationCount: 0,
                publicDelivery: "published",
              },
              clientCommandId: null,
              createdAt: Date.now(),
            };
            msgs.push(ansMsg);
            t2.status = "completed";
            t2.publicDelivery = "published";
            t2.toolCount = 2;
            t2.endedAt = Date.now();
            emit({ type: "companion.message.upserted", message: clone(ansMsg) });
            emit({ type: "companion.turn.upserted", turn: clone(t2) });
          });
        });
        return { messageId: userMsg.messageId, turnId };
      }
      case "companion.choice.answer": {
        const msgs = state.companionMessages[cmd.companionId] ?? [];
        const msg = msgs.find((m) => m.messageId === cmd.messageId) ?? reject("not_found", "找不到这条消息");
        const updated: CompanionPublicMessage = {
          ...msg,
          choices: msg.choices.map((c) => ({ ...c, chosen: c.id === cmd.choiceId })),
        };
        replace(msgs, updated, (x) => x.messageId === msg.messageId);
        emit({ type: "companion.message.upserted", message: clone(updated) });
        return { messageId: updated.messageId, choiceId: cmd.choiceId };
      }
      case "companion.turn.cancel": {
        const turns = state.companionTurns[cmd.companionId] ?? [];
        const turn = turns.find((t) => t.turnId === cmd.turnId) ?? reject("not_found", "找不到这个轮次");
        if (turn.status === "running" || turn.status === "queued") {
          turn.status = "cancelled";
          turn.endedAt = now;
          emit({ type: "companion.turn.upserted", turn: clone(turn) });
        }
        return { turnId: turn.turnId };
      }
      case "companion.worker.start": {
        const companion =
          state.companions.find((p) => p.companionId === cmd.companionId) ??
          reject("not_found", "找不到这个 Companion");
        if (!state.companionWorkers[companion.companionId]) state.companionWorkers[companion.companionId] = [];
        const workers = state.companionWorkers[companion.companionId] ?? [];
        const workerId = uid("wrk");
        const taskId = cmd.taskId ?? uid("task");
        const worker: CompanionWorkerSession = {
          workerId,
          companionId: companion.companionId,
          taskId,
          matterId: cmd.matterId ?? null,
          coordinationId: cmd.coordinationId ?? null,
          title: cmd.title,
          brief: cmd.brief,
          scratchRelDir: `scratch/${taskId}/${workerId}/`,
          status: "running",
          executor: cmd.executor ?? "codex",
          model: cmd.model ?? "gpt-5-codex",
          latestProgress: "Worker 已启动并写入隔离暂存区…",
          reportSummary: null,
          reportArtifacts: [],
          createdAt: now,
          updatedAt: now,
          endedAt: null,
        };
        workers.unshift(worker);
        emit({ type: "companion.worker.upserted", worker: clone(worker) });
        return { workerId };
      }
      case "companion.worker.send": {
        const workers = state.companionWorkers[cmd.companionId] ?? [];
        const worker = workers.find((w) => w.workerId === cmd.workerId) ?? reject("not_found", "找不到 Worker");
        worker.latestProgress = `已接收补充指令：${cmd.text.slice(0, 80)}`;
        worker.updatedAt = now;
        emit({ type: "companion.worker.upserted", worker: clone(worker) });
        return { workerId: worker.workerId };
      }
      case "companion.worker.stop":
      case "companion.worker.archive": {
        const workers = state.companionWorkers[cmd.companionId] ?? [];
        const worker = workers.find((w) => w.workerId === cmd.workerId) ?? reject("not_found", "找不到 Worker");
        worker.status = cmd.type === "companion.worker.stop" ? "stopped" : "archived";
        worker.endedAt = worker.endedAt ?? now;
        worker.updatedAt = now;
        emit({ type: "companion.worker.upserted", worker: clone(worker) });
        return { workerId: worker.workerId };
      }
      case "companion.matter.create": {
        if (!state.companionMatters[cmd.companionId]) state.companionMatters[cmd.companionId] = [];
        const matters = state.companionMatters[cmd.companionId] ?? [];
        const matterId = uid("mat");
        const slug = sanitizeCompanionSlug(cmd.slug ?? cmd.title, "matter");
        const matter: CompanionMatter = {
          matterId,
          companionId: cmd.companionId,
          slug,
          title: cmd.title,
          status: "active",
          coordinationId: cmd.coordinationId ?? null,
          linkedWorkerIds: [],
          linkedAgentRefs: [],
          linkedDelegationIds: [],
          fileRelPath: `matters/${slug}/MATTER.md`,
          createdAt: now,
          updatedAt: now,
        };
        state.companionFiles[cmd.companionId] ??= [];
        state.companionFiles[cmd.companionId]?.push({
          path: matter.fileRelPath,
          text: cmd.notes ?? "",
          size: (cmd.notes ?? "").length,
        });
        matters.unshift(matter);
        emit({ type: "companion.matter.upserted", matter: clone(matter) });
        return { matterId, slug };
      }
      case "companion.matter.update":
      case "companion.matter.resolve":
      case "companion.matter.archive": {
        const matters = state.companionMatters[cmd.companionId] ?? [];
        const matter = matters.find((m) => m.matterId === cmd.matterId) ?? reject("not_found", "找不到 Matter");
        if (cmd.type === "companion.matter.update" && cmd.notes !== undefined) {
          const f = state.companionFiles[cmd.companionId]?.find((x) => x.path === matter.fileRelPath);
          if (!f || (cmd.expectedVersion !== undefined && fixtureVersion(f) !== cmd.expectedVersion))
            return reject("conflict", "Matter changed");
          f.text = cmd.notes;
          f.size = cmd.notes.length;
        }
        if (cmd.type === "companion.matter.resolve") matter.status = "resolved";
        else if (cmd.type === "companion.matter.archive") matter.status = "archived";
        else {
          if (cmd.title !== undefined) matter.title = cmd.title;
          if (cmd.status !== undefined) matter.status = cmd.status;
          if (cmd.linkedWorkerIds !== undefined) matter.linkedWorkerIds = [...cmd.linkedWorkerIds];
          if (cmd.linkedAgentRefs !== undefined) matter.linkedAgentRefs = clone(cmd.linkedAgentRefs);
          if (cmd.linkedDelegationIds !== undefined) matter.linkedDelegationIds = [...cmd.linkedDelegationIds];
        }
        matter.updatedAt = now;
        emit({ type: "companion.matter.upserted", matter: clone(matter) });
        return { matterId: matter.matterId };
      }
      case "companion.delegate.start": {
        const fromCompanion =
          state.companions.find((p) => p.companionId === cmd.fromCompanionId) ??
          reject("not_found", "找不到发起方 Companion");
        if (!state.companionDelegations[fromCompanion.companionId])
          state.companionDelegations[fromCompanion.companionId] = [];
        const list = state.companionDelegations[fromCompanion.companionId] ?? [];
        const delegationId = uid("del");
        const isLocal = cmd.toCompanion.hostId === state.host.id;
        const del: CompanionDelegation = {
          delegationId,
          coordinationId: cmd.coordinationId ?? null,
          fromCompanion: {
            hostId: fromCompanion.hostId,
            dataEpoch: fromCompanion.dataEpoch,
            companionId: fromCompanion.companionId,
          },
          toCompanion: clone(cmd.toCompanion),
          transportMode: isLocal ? "local" : "peer_direct",
          title: cmd.title,
          brief: cmd.brief,
          matterId: cmd.matterId ?? null,
          attachments: (cmd.attachments ?? []).map((a) => ({
            name: a.name,
            mime: a.mime,
            sizeBytes: a.sizeBytes ?? 128,
            sha256: a.sha256 ?? "b".repeat(64),
          })),
          status: "running",
          version: 1,
          cancelRequested: false,
          resultSummary: null,
          needsInputPrompt: null,
          resultArtifacts: [],
          wakeDispatchedVersion: 0,
          createdAt: now,
          updatedAt: now,
          endedAt: null,
        };
        list.unshift(del);
        emit({ type: "companion.delegation.upserted", delegation: clone(del) });
        return { delegationId };
      }
      case "companion.delegate.reply": {
        const list = state.companionDelegations[cmd.companionId] ?? [];
        const del = list.find((d) => d.delegationId === cmd.delegationId) ?? reject("not_found", "找不到委派记录");
        del.status = "running";
        del.needsInputPrompt = null;
        del.version += 1;
        del.updatedAt = now;
        emit({ type: "companion.delegation.upserted", delegation: clone(del) });
        return { delegationId: del.delegationId };
      }
      case "companion.delegate.cancel": {
        const list = state.companionDelegations[cmd.companionId] ?? [];
        const del = list.find((d) => d.delegationId === cmd.delegationId) ?? reject("not_found", "找不到委派记录");
        del.status = "cancelled";
        del.cancelRequested = true;
        del.version += 1;
        del.endedAt = now;
        del.updatedAt = now;
        emit({ type: "companion.delegation.upserted", delegation: clone(del) });
        return { delegationId: del.delegationId };
      }
      case "companion.memory.write": {
        const secretCheck = scanMemorySecrets(cmd.content);
        if (!secretCheck.ok) {
          reject("secret_rejected", `拒绝写入包含敏感凭据的记忆 (${secretCheck.reason})`);
        }
        const bucket = state.companionMemory[cmd.companionId] ?? { files: [], contents: {} };
        state.companionMemory[cmd.companionId] = bucket;
        const today = new Date(now).toISOString().slice(0, 10);
        const relPath =
          cmd.relPath ??
          (cmd.tier === "hot" ? "MEMORY.md" : `memory/${sanitizeCompanionSlug(cmd.topic ?? "notes", "notes")}.md`);
        bucket.contents[relPath] = cmd.content;
        const sizeBytes = new TextEncoder().encode(cmd.content).byteLength;
        const existingIdx = bucket.files.findIndex((f) => f.relPath === relPath);
        const existing = existingIdx >= 0 ? bucket.files[existingIdx] : undefined;
        const nextFile: CompanionMemoryTopicFile = {
          relPath,
          tier: relPath === "MEMORY.md" ? "hot" : "warm",
          topic: relPath === "MEMORY.md" ? "core" : relPath.replace(/^memory\//, "").replace(/\.md$/, ""),
          title: cmd.title ?? existing?.title ?? relPath,
          summary: cmd.content
            .replace(/^---[\s\S]*?---/, "")
            .trim()
            .slice(0, 120),
          sizeBytes,
          updated: today,
          pinned: cmd.pinned ?? existing?.pinned ?? false,
          expires: cmd.expires ?? null,
          accessCount: existing?.accessCount ?? 0,
          lastAccessedAt: existing?.lastAccessedAt ?? null,
          secretWarning: null,
        };
        if (existingIdx >= 0) bucket.files[existingIdx] = nextFile;
        else bucket.files.unshift(nextFile);
        const run: CompanionMemoryRun = {
          runId: uid("mrun"),
          companionId: cmd.companionId,
          kind: "write",
          status: "applied",
          summary: `Updated ${relPath}`,
          changedFiles: [relPath],
          archivedFiles: [],
          snapshotId: uid("snap"),
          conflicts: [],
          createdAt: now,
        };
        state.companionMemoryRuns[cmd.companionId] = [run, ...(state.companionMemoryRuns[cmd.companionId] ?? [])];
        emit({ type: "companion.memory.run.upserted", run: clone(run) });
        return { runId: run.runId, relPath, status: "applied" };
      }
      case "companion.memory.pin": {
        const bucket = state.companionMemory[cmd.companionId];
        const file = bucket?.files.find((f) => f.relPath === cmd.relPath) ?? reject("not_found", "找不到该记忆文件");
        file.pinned = cmd.pinned;
        return { relPath: file.relPath, pinned: String(file.pinned) };
      }
      case "companion.memory.archive": {
        const bucket = state.companionMemory[cmd.companionId];
        if (bucket) {
          bucket.files = bucket.files.filter((f) => f.relPath !== cmd.relPath);
          delete bucket.contents[cmd.relPath];
        }
        const run: CompanionMemoryRun = {
          runId: uid("mrun"),
          companionId: cmd.companionId,
          kind: "archive",
          status: "applied",
          summary: `Archived ${cmd.relPath}`,
          changedFiles: [cmd.relPath],
          archivedFiles: [cmd.relPath],
          snapshotId: uid("snap"),
          conflicts: [],
          createdAt: now,
        };
        state.companionMemoryRuns[cmd.companionId] = [run, ...(state.companionMemoryRuns[cmd.companionId] ?? [])];
        emit({ type: "companion.memory.run.upserted", run: clone(run) });
        return { runId: run.runId, archivedFile: cmd.relPath };
      }
      case "companion.memory.delete": {
        const bucket = state.companionMemory[cmd.companionId];
        if (bucket) {
          bucket.files = bucket.files.filter((f) => f.relPath !== cmd.relPath);
          delete bucket.contents[cmd.relPath];
        }
        return { deleted: cmd.relPath };
      }
      case "companion.memory.organize": {
        const run: CompanionMemoryRun = {
          runId: uid("mrun"),
          companionId: cmd.companionId,
          kind: cmd.mode === "sweep" ? "expiry_sweep" : "manual_organize",
          status: "applied",
          summary: cmd.mode === "sweep" ? "已完成过期扫描与索引同步" : "已完成静默记忆整理并保存回滚快照",
          changedFiles: ["MEMORY.md"],
          archivedFiles: [],
          snapshotId: uid("snap"),
          conflicts: [],
          createdAt: now,
        };
        state.companionMemoryRuns[cmd.companionId] = [run, ...(state.companionMemoryRuns[cmd.companionId] ?? [])];
        emit({ type: "companion.memory.run.upserted", run: clone(run) });
        return { runId: run.runId, status: "applied" };
      }
      case "companion.memory.rollback": {
        const runs = state.companionMemoryRuns[cmd.companionId] ?? [];
        const run = runs.find((r) => r.runId === cmd.runId) ?? reject("not_found", "找不到该记忆变更记录");
        run.status = "rolled_back";
        emit({ type: "companion.memory.run.upserted", run: clone(run) });
        return { runId: run.runId, status: "rolled_back" };
      }
      case "companion.memory.resolve_conflict": {
        const runs = state.companionMemoryRuns[cmd.companionId] ?? [];
        const run = runs.find((r) => r.runId === cmd.runId) ?? reject("not_found", "找不到该冲突记录");
        for (const c of run.conflicts) {
          if (c.conflictId === cmd.conflictId) {
            c.status =
              cmd.decision === "accept_proposed"
                ? "accepted_proposed"
                : cmd.decision === "keep_existing"
                  ? "kept_existing"
                  : "dismissed";
          }
        }
        if (!run.conflicts.some((c) => c.status === "pending")) run.status = "applied";
        emit({ type: "companion.memory.run.upserted", run: clone(run) });
        return { runId: run.runId, conflictId: cmd.conflictId, status: run.status };
      }
      case "companion.trigger.upsert": {
        if (!state.companionTriggers[cmd.companionId]) state.companionTriggers[cmd.companionId] = [];
        const list = state.companionTriggers[cmd.companionId] ?? [];
        const input = cmd.trigger;
        const slug = sanitizeCompanionSlug(input.slug ?? input.title, "trigger");
        const existing = list.find((t) => (input.triggerId && t.triggerId === input.triggerId) || t.slug === slug);
        const triggerId = existing?.triggerId ?? input.triggerId ?? uid("trig");
        const rule: CompanionTriggerRule = {
          triggerId,
          companionId: cmd.companionId,
          slug,
          title: input.title,
          enabled: input.enabled ?? true,
          health: input.enabled === false ? "disabled" : "ready",
          healthReason: null,
          source: clone(input.source) as CompanionTriggerRule["source"],
          ...(input.filter ? { filter: clone(input.filter) } : {}),
          fields: [...(input.fields ?? [])],
          debounceMs: input.debounceMs ?? 1000,
          coalesceWindowSec: input.coalesceWindowSec ?? 0,
          cooldownSec: input.cooldownSec ?? 0,
          overlap: input.overlap ?? "merge",
          quietHoursPolicy: input.quietHoursPolicy ?? "defer_digest",
          untrustedSource: input.untrustedSource ?? true,
          grantCap: input.grantCap ?? "readonly_triage",
          notificationMode: input.notificationMode ?? "inherit",
          instructionBrief: input.instructionBrief ?? "",
          yamlRelPath: `triggers/${slug}.yaml`,
          nextRunAt: input.source.type === "schedule" ? now + 3600_000 : null,
          updatedAt: now,
        };
        replace(list, rule, (x) => x.triggerId === triggerId);
        emit({ type: "companion.trigger.upserted", trigger: clone(rule) });
        return { triggerId };
      }
      case "companion.trigger.enable": {
        const list = state.companionTriggers[cmd.companionId] ?? [];
        const rule = list.find((t) => t.triggerId === cmd.triggerId) ?? reject("not_found", "找不到触发器");
        rule.enabled = cmd.enabled;
        rule.health = cmd.enabled ? "ready" : "disabled";
        rule.updatedAt = now;
        emit({ type: "companion.trigger.upserted", trigger: clone(rule) });
        return { triggerId: rule.triggerId };
      }
      case "companion.trigger.remove": {
        const list = state.companionTriggers[cmd.companionId] ?? [];
        state.companionTriggers[cmd.companionId] = list.filter((t) => t.triggerId !== cmd.triggerId);
        return { triggerId: cmd.triggerId };
      }
      case "companion.trigger.test": {
        const list = state.companionTriggers[cmd.companionId] ?? [];
        const rule = list.find((t) => t.triggerId === cmd.triggerId) ?? reject("not_found", "找不到触发器");
        if (!state.companionTriggerRuns[cmd.companionId]) state.companionTriggerRuns[cmd.companionId] = [];
        const runs = state.companionTriggerRuns[cmd.companionId] ?? [];
        const run: CompanionTriggerRun = {
          runId: uid("trun"),
          triggerId: rule.triggerId,
          companionId: cmd.companionId,
          eventId: `test-${now}`,
          outcome: "accepted",
          turnId: null,
          extractedPayload: cmd.payload ? clone(cmd.payload) : { test: true },
          reason: "Manual dry-run test event",
          delayedDelivery: false,
          createdAt: now,
        };
        runs.unshift(run);
        emit({ type: "companion.triggerRun.created", run: clone(run) });
        return { runId: run.runId };
      }
      case "companion.webhook.rotatePublicHook": {
        const list = state.companionTriggers[cmd.companionId] ?? [];
        const rule = list.find((t) => t.triggerId === cmd.triggerId) ?? reject("not_found", "找不到触发器");
        const curSource = rule.source;
        if (curSource.type !== "webhook") return reject("invalid_input", "仅 Webhook 触发器支持轮换公网 Hook");
        const nextHookId =
          cmd.enable === false
            ? null
            : `hk_pub_${uid("rot")
                .replace(/[^a-zA-Z0-9]/g, "")
                .padEnd(32, "0")
                .slice(0, 32)}`;
        rule.source = { ...curSource, relayPublicHookId: nextHookId };
        rule.updatedAt = now;
        emit({ type: "companion.trigger.upserted", trigger: clone(rule) });
        return { triggerId: rule.triggerId, ...(nextHookId ? { relayPublicHookId: nextHookId } : {}) };
      }
      case "companion.notify.rule.update": {
        const key = cmd.companionId ?? state.primaryCompanionId ?? "host";
        if (!state.companionNotificationRules[key]) state.companionNotificationRules[key] = [];
        const rules = state.companionNotificationRules[key] ?? [];
        const existing = rules[0];
        const nextRule: CompanionNotificationRule = {
          ruleId: existing?.ruleId ?? uid("nrule"),
          companionId: cmd.companionId,
          mode: cmd.mode,
          desktopLocal: cmd.desktopLocal ?? existing?.desktopLocal ?? true,
          mobileRedactedPush: cmd.mobileRedactedPush ?? existing?.mobileRedactedPush ?? true,
          outboundWebhookUrl:
            cmd.outboundWebhookUrl !== undefined ? cmd.outboundWebhookUrl : (existing?.outboundWebhookUrl ?? null),
          outboundWebhookCredentialId:
            cmd.outboundWebhookCredentialId !== undefined
              ? cmd.outboundWebhookCredentialId
              : (existing?.outboundWebhookCredentialId ?? null),
          outboundWebhookVerified: existing?.outboundWebhookVerified ?? false,
        };
        rules[0] = nextRule;
        return { ruleId: nextRule.ruleId };
      }
      case "companion.notify.webhook.test": {
        const companionId = cmd.companionId ?? state.primaryCompanionId;
        if (!companionId) return reject("not_found", "当前没有可用 Companion");
        if (!state.companionNotificationDeliveries[companionId])
          state.companionNotificationDeliveries[companionId] = [];
        const deliveries = state.companionNotificationDeliveries[companionId] ?? [];
        const delivery: CompanionNotificationDelivery = {
          deliveryId: uid("ndel"),
          companionId,
          messageId: state.companionMessages[companionId]?.[0]?.messageId ?? "pm-test",
          channel: "outbound_webhook",
          status: "delivered",
          detail: `Test webhook delivered to ${cmd.url ?? "configured endpoint"}`,
          createdAt: now,
        };
        deliveries.unshift(delivery);
        emit({ type: "companion.notification.delivered", delivery: clone(delivery) });
        return { deliveryId: delivery.deliveryId };
      }
      case "agent.compact": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("archived", "这个 Agent 已归档");
        const exec = executorOf(a.executor);
        if (!exec.capabilities.compact) reject("unsupported", "此 Agent 不支持上下文压缩");
        const running = runningTurn(a.id);
        if (running) {
          const trimmed = cmd.instructions?.trim() ?? "";
          const pending = followUps(a.id);
          const last = pending.at(-1);
          const desiredAfterTurnId = pending[0]?.afterTurnId === null ? null : running.id;
          if (last?.action === "compact") {
            if (last.text !== trimmed || last.afterTurnId !== desiredAfterTurnId) {
              patchFollowUp(last, { text: trimmed, afterTurnId: desiredAfterTurnId });
            }
            return { queued: "true", followUpId: last.id };
          }
          const item = addItem<"follow_up">(running, {
            kind: "follow_up",
            action: "compact",
            text: trimmed,
            mentions: [],
            position: (last?.position ?? -1) + 1,
            revision: 0,
            status: "pending",
            afterTurnId: desiredAfterTurnId,
            admittedTurnId: null,
          });
          return { queued: "true", followUpId: item.id };
        }
        return runFixtureCompact(a, cmd.instructions, now);
      }
      case "agent.review": {
        const a = agentOf(cmd.agentId);
        if (a.archived) reject("archived", "这个 Agent 已归档");
        if (runningTurn(a.id)) reject("busy", "Agent 正在运行中，请等待本轮结束后再发起审查");
        const exec = executorOf(a.executor);
        if (!exec.capabilities.review) reject("unsupported", "此 Agent 不支持原生代码审查");
        const c = conv(a.id);
        const turn: Turn = {
          id: uid("t"),
          agentId: a.id,
          index: (c.turns.at(-1)?.index ?? 0) + 1,
          status: "completed",
          startedAt: now,
          endedAt: now,
          message: null,
        };
        c.turns.push(turn);
        emit({ type: "turn.upserted", turn: clone(turn) });
        const targetText =
          cmd.target.type === "uncommittedChanges"
            ? "/review"
            : cmd.target.type === "baseBranch"
              ? `/review base ${cmd.target.branch}`
              : cmd.target.type === "commit"
                ? `/review commit ${cmd.target.sha}`
                : `/review ${cmd.target.instructions}`;
        addItem<"user_message">(turn, {
          kind: "user_message",
          text: targetText,
          mentions: [{ kind: "command", ref: "review", label: "review" }],
        });
        addItem<"agent_message">(turn, {
          kind: "agent_message",
          text: `已完成原生代码审查（${targetText}）：当前工作区变更结构清晰，未发现阻断性缺陷。`,
          streaming: false,
        });
        touch(a, { state: "idle", updatedAt: now });
        return { turnId: turn.id };
      }
      case "agent.resetNativeSession": {
        agentOf(cmd.agentId);
        return null;
      }
      case "agent.reconcileUnknown": {
        const a = agentOf(cmd.agentId);
        const c = conv(a.id);
        const lastUnknown = [...c.turns].reverse().find((t) => t.status === "unknown");
        if (cmd.mode === "check") {
          return {
            settledAs: lastUnknown ? "unknown" : a.state === "idle" ? "completed" : "interrupted",
            backfilled: "false",
          };
        }
        let reconciledRunId: string | null = null;
        if (lastUnknown) {
          lastUnknown.status = "interrupted";
          lastUnknown.endedAt ??= now;
          lastUnknown.message = "Operator reviewed and cleared unknown state";
          emit({ type: "turn.upserted", turn: clone(lastUnknown) });
          for (const run of state.runs) {
            if (run.agentId === a.id && run.turnId === lastUnknown.id && run.status === "unknown") {
              run.status = "interrupted";
              run.releasedAt = now;
              run.endedAt ??= now;
              run.revision += 1;
              reconciledRunId = run.id;
              emit({ type: "run.upserted", run: clone(run) });
            }
          }
        }
        if (a.state === "unknown") touch(a, { state: "interrupted", attention: null, updatedAt: now });
        return {
          settledAs: "interrupted",
          backfilled: "false",
          ...(reconciledRunId ? { runId: reconciledRunId } : {}),
        };
      }
      case "agent.setAutoResume": {
        const a = agentOf(cmd.agentId);
        touch(a, {
          autoResume: cmd.mode,
          ...(cmd.mode === "disabled" ? { autoResumeState: null } : {}),
        });
        return { agentId: a.id, mode: cmd.mode };
      }
      case "autoResume.cancel": {
        const targets = cmd.agentId
          ? [agentOf(cmd.agentId)]
          : state.agents.filter((a) => a.autoResumeState?.status === "scheduled");
        let cancelled = 0;
        for (const a of targets) {
          if (a.autoResumeState) {
            touch(a, {
              autoResumeState: {
                ...a.autoResumeState,
                status: "cancelled",
                runAt: null,
                updatedAt: now,
                reason: "cancelled_by_user",
              },
            });
            cancelled += 1;
          }
        }
        return { cancelled: String(cancelled) };
      }
      case "autoResume.triggerNow": {
        const targets = cmd.agentId
          ? [agentOf(cmd.agentId)]
          : state.agents.filter((a) => a.autoResumeState?.status === "scheduled");
        let triggered = 0;
        for (const a of targets) {
          if (a.autoResumeState?.status === "scheduled") {
            const c = conv(a.id);
            const nextIdx = (c.turns.at(-1)?.index ?? 0) + 1;
            const turnId = `t-ar-${now}-${nextIdx}`;
            const turn: Turn = {
              id: turnId,
              agentId: a.id,
              index: nextIdx,
              status: "completed",
              startedAt: now,
              endedAt: now + 350,
              message: null,
              executor: a.executor,
              model: a.model,
              origin: "auto_resume",
              autoResumeOfTurnId: a.autoResumeState.rootTurnId,
              autoResumeAttempt: a.autoResumeState.attempt + 1,
            };
            const userItem: Item = {
              id: `i-ar-u-${now}`,
              agentId: a.id,
              turnId,
              order: 0,
              createdAt: now,
              kind: "user_message",
              text: "[Ramulus Auto-Resume] The previous turn was cleanly interrupted by a Host restart. Continue from where you left off in this conversation and complete the remaining work without repeating what was already delivered.",
              mentions: [],
            };
            const agentItem: Item = {
              id: `i-ar-a-${now}`,
              agentId: a.id,
              turnId,
              order: 1,
              createdAt: now + 150,
              kind: "agent_message",
              text: "已接续上次中断的上下文并完成剩余检查。",
              streaming: false,
            };
            c.turns.push(turn);
            c.items.push(userItem, agentItem);
            emit({ type: "turn.upserted", turn: clone(turn) });
            emit({ type: "item.upserted", item: clone(userItem) });
            emit({ type: "item.upserted", item: clone(agentItem) });
            touch(a, { state: "idle", attention: null, autoResumeState: null, updatedAt: now + 350 });
            triggered += 1;
          }
        }
        return { triggered: String(triggered) };
      }
      case "agent.importNativeSession": {
        const w = workspaceOf(cmd.workspaceId);
        if (w.archived) reject("archived", "这个工作区已归档");
        const existing = state.agents.find(
          (a) =>
            a.workspaceId === w.id &&
            a.nativeRef?.executor === cmd.nativeRef.executor &&
            a.nativeRef?.nativeId === cmd.nativeRef.nativeId,
        );
        if (existing) {
          if (existing.archived && cmd.restoreIfArchived !== false) {
            const ancestors = collectArchivedAncestors(existing, state.agents);
            for (const target of [...ancestors, existing]) {
              touch(target, { archived: false, archivedAt: null });
            }
            return { agentId: existing.id, alreadyExisted: "true", restored: "true" };
          }
          return { agentId: existing.id, alreadyExisted: "true", restored: "false" };
        }
        const sourceNative = state.nativeSessions.find(
          (ns) => ns.executor === cmd.nativeRef.executor && ns.nativeId === cmd.nativeRef.nativeId,
        );
        const id = uid("a");
        const imported: Agent = {
          id,
          workspaceId: w.id,
          title: cmd.title ?? sourceNative?.title ?? `Imported ${cmd.nativeRef.executor}`,
          executor: cmd.nativeRef.executor,
          model: sourceNative?.model ?? null,
          effort: null,
          permissionMode: cmd.permissionMode,
          parentId: null,
          forkOf: null,
          state: "idle",
          attention: null,
          unread: false,
          archived: false,
          archivedAt: null,
          pinned: false,
          nativeRef: cmd.nativeRef,
          createdAt: sourceNative?.createdAt ?? now,
          updatedAt: sourceNative?.updatedAt ?? now,
        };
        state.agents.push(imported);
        const importedTurns: Turn[] = [];
        const importedItems: Item[] = [];
        if (sourceNative) {
          sourceNative.turns.forEach((nt, idx) => {
            const turnId = `${id}-t${idx + 1}`;
            const ts = nt.timestamp ?? now;
            importedTurns.push({
              id: turnId,
              agentId: id,
              index: nt.turnIndex ?? idx + 1,
              status: nt.status === "failed" ? "failed" : nt.status === "interrupted" ? "interrupted" : "completed",
              startedAt: ts,
              endedAt: ts,
              message: null,
            });
            let order = 0;
            if (nt.userText) {
              importedItems.push({
                id: `${id}-i${importedItems.length + 1}`,
                agentId: id,
                turnId,
                order: order++,
                createdAt: ts,
                kind: "user_message",
                text: nt.userText,
                mentions: [],
              });
            }
            if (nt.reasoningText) {
              importedItems.push({
                id: `${id}-i${importedItems.length + 1}`,
                agentId: id,
                turnId,
                order: order++,
                createdAt: ts,
                kind: "reasoning",
                text: nt.reasoningText,
                streaming: false,
              });
            }
            for (const toolSum of nt.tools ?? []) {
              importedItems.push({
                id: `${id}-i${importedItems.length + 1}`,
                agentId: id,
                turnId,
                order: order++,
                createdAt: ts,
                kind: "tool_call",
                callId: `imp-${idx}-${order}`,
                toolKind: toolSum.toolKind ?? "other",
                title: toolSum.title,
                input: {},
                status: toolSum.status === "failed" ? "failed" : "completed",
                output: toolSum.outputPreview ?? "",
                exitCode: toolSum.status === "failed" ? 1 : 0,
                locations: toolSum.files.map((p) => ({ path: p, line: null })),
                diffs: [],
              });
            }
            if (nt.assistantText) {
              importedItems.push({
                id: `${id}-i${importedItems.length + 1}`,
                agentId: id,
                turnId,
                order: order++,
                createdAt: ts,
                kind: "agent_message",
                text: nt.assistantText,
                streaming: false,
              });
            }
          });
        }
        state.conversations[id] = { turns: importedTurns, items: importedItems };
        emit({ type: "agent.upserted", agent: clone(imported) });
        return { agentId: id, alreadyExisted: "false", restored: "false" };
      }
      case "computer.session.open": {
        const target =
          state.computerTargets.find((t) => t.id === cmd.targetId) ?? reject("not_found", `找不到目标 ${cmd.targetId}`);
        const id = uid("cs");
        const sess = {
          id,
          targetId: target.id,
          target,
          workspaceId: cmd.workspaceId ?? null,
          agentId: cmd.agentId ?? null,
          state: "observing" as const,
          controller: { kind: "none" as const, actorId: null, leaseId: null, expiresAt: null },
          transport: "local_ws" as const,
          qualityPreset: cmd.qualityPreset ?? "auto",
          recordingPath: null,
          handoff: null,
          createdAt: now,
          updatedAt: now,
        };
        state.computerSessions.push(sess);
        emit({ type: "computer.session.upserted", session: clone(sess) });
        return { sessionId: id };
      }
      case "computer.session.close": {
        removeComputerSession(cmd.sessionId);
        return { sessionId: cmd.sessionId };
      }
      case "browser.session.close": {
        removeBrowserSession(cmd.sessionId);
        return { sessionId: cmd.sessionId };
      }
      case "computer.handoff.request": {
        const sess =
          state.computerSessions.find((s) => s.id === cmd.sessionId) ??
          reject("not_found", `找不到电脑会话 ${cmd.sessionId}`);
        const handoff = {
          handoffId: uid("h"),
          agentId: sess.agentId ?? "a-scroll",
          reason: cmd.reason,
          kind: cmd.kind ?? ("custom" as const),
          status: "waiting" as const,
          requestedAt: now,
          resolvedAt: null,
          resolutionNote: null,
        };
        sess.state = "handoff_waiting";
        sess.handoff = handoff;
        sess.updatedAt = now;
        emit({ type: "computer.handoff.requested", sessionId: sess.id, handoff: clone(handoff) });
        emit({ type: "computer.session.upserted", session: clone(sess) });
        return { handoffId: handoff.handoffId };
      }
      case "computer.handoff.resume": {
        const sess =
          state.computerSessions.find((s) => s.id === cmd.sessionId) ??
          reject("not_found", `找不到电脑会话 ${cmd.sessionId}`);
        if (sess.handoff) {
          sess.handoff = {
            ...sess.handoff,
            status: "resumed",
            resolvedAt: now,
            resolutionNote: cmd.note ?? null,
          };
        }
        sess.state = "agent_acting";
        sess.controller = { kind: "agent", actorId: sess.agentId ?? "a-scroll", leaseId: null, expiresAt: null };
        sess.updatedAt = now;
        emit({ type: "computer.session.upserted", session: clone(sess) });
        return null;
      }
      case "computer.emergencyStop": {
        let count = 0;
        for (const sess of state.computerSessions) {
          if (cmd.sessionId === "all" || sess.id === cmd.sessionId) {
            sess.state = "stopped";
            sess.controller = { kind: "none", actorId: null, leaseId: null, expiresAt: null };
            sess.updatedAt = now;
            emit({ type: "computer.session.upserted", session: clone(sess) });
            count += 1;
          }
        }
        return { stoppedCount: String(count) };
      }
      case "computer.settings.update": {
        state.computerSettings = clone(cmd.settings);
        emit({ type: "computer.settings.upserted", settings: clone(state.computerSettings) });
        return null;
      }
      default: {
        const sRes = fixtureSpecs.handleCommand(cmd);
        if (sRes !== undefined) return sRes;
        return null;
      }
    }
  };

  const receipt = (commandId: string, body: Pick<Receipt, "status" | "result" | "error">): Receipt => ({
    commandId,
    ...body,
    at: Date.now(),
  });

  // ── files ──────────────────────────────────────────────────────────────────
  const filesOf = (workspaceId: string): FixtureFile[] => {
    const companionId = parseCompanionFsWorkspaceId(workspaceId);
    if (companionId) {
      const companion = state.companions.find((p) => p.companionId === companionId);
      if (!companion) throw new HostRequestError(404, "not_found", "找不到这个 Companion");
      if (companion.status === "workspace_unavailable") {
        throw new HostRequestError(
          503,
          "workspace_unavailable",
          companion.workspaceUnavailableReason ?? "Companion 目录不可用",
        );
      }
      let files = state.companionFiles[companionId];
      if (!files) {
        files = [];
        state.companionFiles[companionId] = files;
      }
      return files;
    }
    const specId = parseSpecFsWorkspaceId(workspaceId);
    if (specId) {
      return fixtureSpecs.getFilesForSpecId(specId);
    }
    const w = state.workspaces.find((x) => x.id === workspaceId);
    if (!w) throw new HostRequestError(404, "not_found", "找不到这个工作区");
    if (w.unavailable) throw new HostRequestError(503, "workspace_unavailable", w.unavailable);
    return state.files[workspaceId] ?? [];
  };
  const relPath = (path: string) => {
    const p = normalizeRelativePath(path);
    if (p === null) throw new HostRequestError(400, "invalid_path", "路径不能超出工作区");
    return p;
  };

  // ── terminals ──────────────────────────────────────────────────────────────
  const terminalOf = (id: string) => {
    const t = terminals.get(id);
    if (!t) throw new HostRequestError(404, "not_found", "终端会话已结束");
    return t;
  };
  const write = (t: TerminalSession, data: string) => {
    t.buffer = (t.buffer + data).slice(-256 * 1024);
    for (const channel of t.channels) push(channel, { type: "data", data });
  };
  const run = (t: TerminalSession, line: string) => {
    const cmd = line.trim();
    if (cmd === "ls")
      write(t, `${[...new Set(filesOf(t.info.workspaceId).map((f) => f.path.split("/")[0]))].sort().join("  ")}\r\n`);
    else if (cmd === "pwd") write(t, `${t.path}\r\n`);
    else if (cmd) write(t, "(合成终端：命令未执行)\r\n");
    write(t, "$ ");
  };

  if (options.script ?? true) runScript();

  // Keep top-level auth synced with readiness.auth for convenience in synthetic fixture state.
  for (const ex of state.executors) {
    if (ex.readiness.auth && !ex.auth) ex.auth = clone(ex.readiness.auth);
  }
  const authSessions = new Map<string, AuthSessionView>();

  let fixtureRuntimes: RuntimeStatusEntry[] = [
    {
      id: "bun",
      command: "bun",
      aliases: ["bunx", "npx"],
      required: true,
      status: "ready",
      source: "bundled",
      path: "/Users/ramulus/.ramulus/runtimes/bin/bun",
      version: "1.2.4",
      bundledAvailable: true,
      installable: true,
      sizeHintMb: 36,
      error: null,
    },
    {
      id: "uv",
      command: "uv",
      aliases: ["uvx"],
      required: true,
      status: "ready",
      source: "bundled",
      path: "/Users/ramulus/.ramulus/runtimes/bin/uv",
      version: "0.6.3",
      bundledAvailable: true,
      installable: true,
      sizeHintMb: 14,
      error: null,
    },
    {
      id: "rg",
      command: "rg",
      aliases: [],
      required: true,
      status: "ready",
      source: "bundled",
      path: "/Users/ramulus/.ramulus/runtimes/bin/rg",
      version: "14.1.1",
      bundledAvailable: true,
      installable: true,
      sizeHintMb: 2,
      error: null,
    },
    {
      id: "git",
      command: "git",
      aliases: [],
      required: true,
      status: "ready",
      source: "system",
      path: "/usr/bin/git",
      version: "2.47.0",
      bundledAvailable: false,
      installable: true,
      sizeHintMb: 25,
      error: null,
    },
    {
      id: "ffmpeg",
      command: "ffmpeg",
      aliases: ["ffprobe"],
      required: false,
      status: "missing",
      source: "missing",
      path: null,
      version: null,
      bundledAvailable: false,
      installable: true,
      sizeHintMb: 38,
      error: null,
    },
  ];

  let fixtureCliStatus: CliInstallStatus = {
    installDir: "/Users/ramulus/.local/bin",
    installDirOnPath: true,
    pathHint: null,
    ramulus: {
      command: "ramulus",
      status: "missing",
      targetPath: "/Users/ramulus/.local/bin/ramulus",
      resolvedPath: null,
      sourcePath: "/Applications/Ramulus.app/Contents/Resources/cli/main.mjs",
      managedByRamulus: false,
      onPath: true,
      version: null,
      detail: null,
    },
    computer: {
      command: "ramulus-computer",
      status: "missing",
      targetPath: "/Users/ramulus/.local/bin/ramulus-computer",
      resolvedPath: null,
      sourcePath: "/Applications/Ramulus.app/Contents/Resources/bin/ramulus-computer",
      managedByRamulus: false,
      onPath: true,
      version: null,
      detail: null,
    },
    builtins: {
      skills: 16,
      profiles: 3,
      suites: 3,
      topics: 10,
      dir: "/Applications/Ramulus.app/Contents/Resources/builtins",
    },
  };

  const buildSystemDoctorReport = (): SystemDoctorReport => ({
    checkedAt: Date.now(),
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v22.14.0",
    electronAsNode: true,
    vaultSecurityLevel: "os_keychain",
    managedBinDir: "/Users/ramulus/.ramulus/runtimes/bin",
    bundledRuntimesDir: "/Applications/Ramulus.app/Contents/Resources/runtimes",
    diskFreeBytes: 128_849_018_880,
    runtimes: clone(fixtureRuntimes),
    cli: clone(fixtureCliStatus),
    checks: [
      {
        id: "cli.ramulus",
        category: "cli" as const,
        status:
          fixtureCliStatus.ramulus.status === "installed" && !fixtureCliStatus.installDirOnPath
            ? ("warn" as const)
            : fixtureCliStatus.ramulus.status === "outdated" ||
                fixtureCliStatus.ramulus.status === "shadowed" ||
                fixtureCliStatus.ramulus.status === "conflict"
              ? ("warn" as const)
              : ("ok" as const),
        code:
          fixtureCliStatus.ramulus.status === "installed"
            ? fixtureCliStatus.installDirOnPath
              ? "cli_installed"
              : "cli_path_missing"
            : "cli_missing",
        detail: fixtureCliStatus.ramulus.targetPath,
        action: fixtureCliStatus.ramulus.status === "installed" ? null : ("install_cli" as const),
        runtimeId: null,
      },
      ...fixtureRuntimes.map((rt) => ({
        id: `runtime:${rt.id}`,
        category: "runtime" as const,
        status: rt.status === "ready" ? ("ok" as const) : rt.required ? ("error" as const) : ("warn" as const),
        code: rt.status === "ready" ? "runtime_ready" : "runtime_missing",
        detail: rt.version ? `${rt.source} · v${rt.version}` : null,
        action: rt.status === "ready" ? null : ("install_runtime" as const),
        runtimeId: rt.id,
      })),
      {
        id: "vault",
        category: "security" as const,
        status: "ok" as const,
        code: "vault_os_protected",
        detail: "os_keychain",
        action: null,
        runtimeId: null,
      },
      {
        id: "disk",
        category: "storage" as const,
        status: "ok" as const,
        code: "disk_ok",
        detail: "120.0 GB free",
        action: null,
        runtimeId: null,
      },
    ],
  });

  // ── History & full-stack search over synthetic Ramulus sessions ───
  let lastReindexAt: number | null = Date.now() - 12 * 60_000;

  interface FixtureSearchSegment {
    turnId: string | null;
    turnIndex: number | null;
    itemId: string | null;
    kind: string;
    field: HistoryMatchField;
    weight: number;
    text: string;
    contextLabel: string | null;
    timestamp: number | null;
  }

  interface FixtureHistoryEntry {
    summary: HistorySessionSummary;
    nativeSource?: FixtureNativeSession;
  }

  const buildAgentHistorySummary = (agent: Agent): HistorySessionSummary => {
    const ws = state.workspaces.find((w) => w.id === agent.workspaceId);
    const proj = ws ? state.projects.find((p) => p.id === ws.projectId) : undefined;
    const c = conv(agent.id);
    let preview: string | null = null;
    const modifiedFiles = new Set<string>();
    const flags = new Set<HistoryHasFlag>();
    if (agent.forkOf) flags.add("fork");
    if (agent.state === "failed") flags.add("error");
    const scheduleId: string | null = null;

    for (const item of c.items) {
      if (!preview && item.kind === "user_message" && item.text.trim()) {
        preview = item.text.replace(/\s+/g, " ").trim().slice(0, 200);
      }
      if (item.kind === "tool_call") {
        flags.add("tool");
        if (item.diffs.length > 0) {
          flags.add("diff");
          for (const d of item.diffs) {
            if (modifiedFiles.size < 16) modifiedFiles.add(d.path);
          }
        }
        if (item.toolKind === "edit") {
          for (const loc of item.locations) {
            if (modifiedFiles.size < 16) modifiedFiles.add(loc.path);
          }
        }
      } else if (item.kind === "error") {
        flags.add("error");
      } else if (item.kind === "plan") {
        flags.add("plan");
      } else if (item.kind === "agent_report") {
        flags.add("report");
      } else if (
        (item.kind === "user_message" || item.kind === "follow_up") &&
        item.attachments &&
        item.attachments.length > 0
      ) {
        flags.add("attachment");
      }
    }
    if (!preview) {
      for (let i = c.items.length - 1; i >= 0; i--) {
        const item = c.items[i];
        if (item && item.kind === "agent_message" && item.text.trim()) {
          preview = item.text.replace(/\s+/g, " ").trim().slice(0, 200);
          break;
        }
      }
    }
    const realTurns = c.turns.filter((t) => t.index > 0);
    return {
      key: `ramulus:${agent.id}`,
      origin: "ramulus",
      hostId: state.host.id,
      hostName: state.host.name,
      projectId: ws?.projectId ?? null,
      projectName: proj?.name ?? null,
      workspaceId: agent.workspaceId,
      workspaceName: ws?.name ?? null,
      workspacePath: ws?.path ?? null,
      branch: ws?.branch ?? null,
      repoKey: ws?.git?.repoKey ?? null,
      agentId: agent.id,
      nativeRef: agent.nativeRef,
      title: agent.title,
      preview,
      executor: agent.executor,
      model: agent.model,
      state: agent.state,
      attention: agent.attention,
      archived: agent.archived,
      archivedAt: agent.archivedAt ?? null,
      pinned: agent.pinned,
      parentId: agent.parentId,
      forkOf: agent.forkOf,
      forkMode: agent.forkMode ?? null,
      scheduleId,
      coordinationId: agent.coordinationId ?? null,
      profile: agent.profile ?? null,
      turnCount: realTurns.length,
      inputTokens: agent.lastContextUsage?.inputTokens ?? agent.usage?.inputTokens ?? null,
      outputTokens: agent.lastContextUsage?.outputTokens ?? agent.usage?.outputTokens ?? null,
      costUsd: agent.lastContextUsage?.costUsd ?? null,
      modifiedFiles: [...modifiedFiles],
      flags: [...flags],
      createdAt: Math.trunc(agent.createdAt),
      updatedAt: Math.trunc(agent.updatedAt),
    };
  };

  const buildUnifiedHistoryEntries = (): FixtureHistoryEntry[] => {
    const out: FixtureHistoryEntry[] = [];
    for (const agent of state.agents) {
      out.push({ summary: buildAgentHistorySummary(agent) });
    }
    return out;
  };

  const extractSegmentsForEntry = (
    entry: FixtureHistoryEntry,
    opts: { includeReasoning: boolean; includeToolOutput: boolean },
  ): FixtureSearchSegment[] => {
    const s = entry.summary;
    const segs: FixtureSearchSegment[] = [];
    if (s.title.trim()) {
      segs.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        kind: "agent_meta",
        field: "title",
        weight: 8.0,
        text: s.title,
        contextLabel: null,
        timestamp: s.updatedAt,
      });
    }
    if (s.branch) {
      segs.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        kind: "agent_meta",
        field: "branch",
        weight: 4.0,
        text: s.branch,
        contextLabel: s.branch,
        timestamp: s.updatedAt,
      });
    }
    const firstModifiedFile = s.modifiedFiles[0];
    if (firstModifiedFile !== undefined) {
      segs.push({
        turnId: null,
        turnIndex: null,
        itemId: null,
        kind: "agent_meta",
        field: "file",
        weight: 4.0,
        text: s.modifiedFiles.join(" "),
        contextLabel: firstModifiedFile,
        timestamp: s.updatedAt,
      });
    }

    if (s.origin === "ramulus" && s.agentId) {
      const c = conv(s.agentId);
      const turnIdxMap = new Map(c.turns.map((t) => [t.id, t.index]));
      for (const item of c.items) {
        const turnIndex = turnIdxMap.get(item.turnId) ?? null;
        const ts = Math.trunc(item.createdAt);
        switch (item.kind) {
          case "user_message":
            if (item.text.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "user",
                weight: 1.8,
                text: item.text,
                contextLabel: null,
                timestamp: ts,
              });
            }
            for (const m of item.mentions) {
              if (m.kind === "file") {
                segs.push({
                  turnId: item.turnId,
                  turnIndex,
                  itemId: item.id,
                  kind: item.kind,
                  field: "file",
                  weight: 4.0,
                  text: m.ref || m.label,
                  contextLabel: m.ref || m.label,
                  timestamp: ts,
                });
              }
            }
            break;
          case "follow_up":
            if (item.status !== "withdrawn" && item.text.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "user",
                weight: 1.5,
                text: item.text,
                contextLabel: null,
                timestamp: ts,
              });
            }
            break;
          case "agent_message":
            if (item.text.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "assistant",
                weight: 1.5,
                text: item.text,
                contextLabel: null,
                timestamp: ts,
              });
            }
            break;
          case "reasoning":
            if (opts.includeReasoning && item.text.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "reasoning",
                weight: 0.6,
                text: item.text,
                contextLabel: null,
                timestamp: ts,
              });
            }
            break;
          case "tool_call": {
            if (item.title.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "tool",
                weight: 3.5,
                text: item.title,
                contextLabel: item.title,
                timestamp: ts,
              });
            }
            const paths = [...item.locations.map((l) => l.path), ...item.diffs.map((d) => d.path)];
            const firstPath = paths[0];
            if (firstPath !== undefined) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "file",
                weight: 4.0,
                text: paths.join(" "),
                contextLabel: firstPath,
                timestamp: ts,
              });
            }
            if (item.diffs.length > 0) {
              const diffText = item.diffs.map((d) => `${d.path}\n${d.oldText}\n${d.newText}`).join("\n");
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "diff",
                weight: 2.2,
                text: diffText,
                contextLabel: item.diffs[0]?.path ?? null,
                timestamp: ts,
              });
            }
            if (opts.includeToolOutput && item.output.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "tool",
                weight: 0.6,
                text: item.output,
                contextLabel: item.title,
                timestamp: ts,
              });
            }
            break;
          }
          case "error":
            segs.push({
              turnId: item.turnId,
              turnIndex,
              itemId: item.id,
              kind: item.kind,
              field: "error",
              weight: 2.6,
              text: `${item.code}: ${item.message}`,
              contextLabel: item.code,
              timestamp: ts,
            });
            break;
          case "agent_report":
            segs.push({
              turnId: item.turnId,
              turnIndex,
              itemId: item.id,
              kind: item.kind,
              field: "report",
              weight: 2.2,
              text: [item.summary, ...item.findings.map((f) => `${f.title} ${f.detail}`), item.nextAction ?? ""]
                .filter(Boolean)
                .join("\n"),
              contextLabel: null,
              timestamp: ts,
            });
            break;
          case "note":
            if (item.text.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "note",
                weight: 1.5,
                text: item.text,
                contextLabel: null,
                timestamp: ts,
              });
            }
            break;
          case "plan":
            segs.push({
              turnId: item.turnId,
              turnIndex,
              itemId: item.id,
              kind: item.kind,
              field: "note",
              weight: 1.4,
              text: item.entries.map((e) => e.text).join("\n"),
              contextLabel: "plan",
              timestamp: ts,
            });
            break;
          case "delegation":
            if (item.title.trim()) {
              segs.push({
                turnId: item.turnId,
                turnIndex,
                itemId: item.id,
                kind: item.kind,
                field: "objective",
                weight: 2.4,
                text: item.title,
                contextLabel: null,
                timestamp: ts,
              });
            }
            break;
          default:
            break;
        }
      }
    } else if (entry.nativeSource) {
      entry.nativeSource.turns.forEach((nt, idx) => {
        const turnIndex = nt.turnIndex ?? idx + 1;
        const ts = nt.timestamp ?? s.updatedAt;
        if (nt.userText.trim()) {
          segs.push({
            turnId: null,
            turnIndex,
            itemId: `native-u-${turnIndex}`,
            kind: "user_message",
            field: "user",
            weight: 1.8,
            text: nt.userText,
            contextLabel: null,
            timestamp: ts,
          });
        }
        if (nt.assistantText.trim()) {
          segs.push({
            turnId: null,
            turnIndex,
            itemId: `native-a-${turnIndex}`,
            kind: "agent_message",
            field: "assistant",
            weight: 1.5,
            text: nt.assistantText,
            contextLabel: null,
            timestamp: ts,
          });
        }
        if (opts.includeReasoning && nt.reasoningText?.trim()) {
          segs.push({
            turnId: null,
            turnIndex,
            itemId: `native-r-${turnIndex}`,
            kind: "reasoning",
            field: "reasoning",
            weight: 0.6,
            text: nt.reasoningText,
            contextLabel: null,
            timestamp: ts,
          });
        }
        for (const toolSum of nt.tools ?? []) {
          segs.push({
            turnId: null,
            turnIndex,
            itemId: `native-t-${turnIndex}-${toolSum.title}`,
            kind: "tool_call",
            field: "tool",
            weight: 3.2,
            text: `${toolSum.title} ${toolSum.files.join(" ")}${opts.includeToolOutput && toolSum.outputPreview ? ` ${toolSum.outputPreview}` : ""}`,
            contextLabel: toolSum.files[0] ?? toolSum.title,
            timestamp: ts,
          });
        }
      });
    }
    return segs;
  };

  const resolveHistoryBound = (
    val: number | string | undefined,
    now: number,
    tzOffsetMin: number,
    isBefore: boolean,
  ): number | null => {
    if (val === undefined) return null;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (/^\d+$/.test(val.trim())) return Number(val.trim());
    return parseTimeSpec(val, now, tzOffsetMin, isBefore);
  };

  const decodeFixtureCursor = (cursor: string | undefined): number => {
    if (!cursor) return 0;
    const n = Number.parseInt(cursor.replace(/^fx:/, ""), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  const buildFixtureFacets = (
    allMatchingBase: readonly HistorySessionSummary[],
    fullyMatched: readonly HistorySessionSummary[],
    query: HistorySessionsQuery,
    now: number,
    tzOffsetMin: number,
    timeBounds: { afterMs: number | null; beforeMs: number | null },
  ): HistoryFacets => {
    const matchesDim = (
      s: HistorySessionSummary,
      omit?: "time" | "project" | "workspace" | "executor" | "lifecycle" | "host",
    ): boolean => {
      if (omit !== "host" && query.hostId && query.hostId !== "all" && s.hostId !== query.hostId) return false;
      if (omit !== "lifecycle") {
        if (query.lifecycle === "active" && s.archived) return false;
        if (query.lifecycle === "archived" && !s.archived) return false;
      }
      if (omit !== "project" && query.projectId && s.projectId !== query.projectId) return false;
      if (omit !== "workspace" && query.workspaceId && s.workspaceId !== query.workspaceId) return false;
      if (query.branch && !(s.branch ?? "").toLowerCase().includes(query.branch.toLowerCase())) return false;
      if (omit !== "executor" && query.executor && s.executor !== query.executor) return false;
      if (query.state && s.state !== query.state) return false;
      if (query.has?.length && !query.has.every((flag) => s.flags.includes(flag))) return false;
      if (omit !== "time") {
        if (timeBounds.afterMs !== null && s.updatedAt < timeBounds.afterMs) return false;
        if (timeBounds.beforeMs !== null && s.updatedAt > timeBounds.beforeMs) return false;
      }
      return true;
    };

    const byTime: HistoryFacets["byTime"] = { all: 0, day: 0, yesterday: 0, week: 0, month: 0, older: 0 };
    for (const s of allMatchingBase) {
      if (!matchesDim(s, "time")) continue;
      for (const b of matchingTimeBuckets(s.updatedAt, now, tzOffsetMin)) byTime[b] += 1;
    }

    const byLifecycle = { active: 0, archived: 0 };
    for (const s of allMatchingBase) {
      if (matchesDim(s, "lifecycle")) {
        if (s.archived) byLifecycle.archived += 1;
        else byLifecycle.active += 1;
      }
    }

    const projMap = new Map<string, FacetCount>();
    for (const s of allMatchingBase) {
      if (!matchesDim(s, "project") || !s.projectId) continue;
      const cur = projMap.get(s.projectId);
      if (cur) cur.count += 1;
      else projMap.set(s.projectId, { id: s.projectId, label: s.projectName ?? s.projectId, count: 1 });
    }

    const wsMap = new Map<string, FacetCount>();
    for (const s of allMatchingBase) {
      if (!matchesDim(s, "workspace") || !s.workspaceId) continue;
      const cur = wsMap.get(s.workspaceId);
      if (cur) cur.count += 1;
      else
        wsMap.set(s.workspaceId, {
          id: s.workspaceId,
          label: s.workspaceName ?? s.workspaceId,
          count: 1,
          ...(s.branch ? { sub: s.branch } : {}),
        });
    }

    const execMap = new Map<string, FacetCount>();
    for (const s of allMatchingBase) {
      if (!matchesDim(s, "executor")) continue;
      const info = state.executors.find((e) => e.id === s.executor);
      const cur = execMap.get(s.executor);
      if (cur) cur.count += 1;
      else execMap.set(s.executor, { id: s.executor, label: info?.name ?? s.executor, count: 1 });
    }

    const hostMap = new Map<string, FacetCount>();
    for (const s of allMatchingBase) {
      if (!matchesDim(s, "host")) continue;
      const cur = hostMap.get(s.hostId);
      if (cur) cur.count += 1;
      else hostMap.set(s.hostId, { id: s.hostId, label: s.hostName, count: 1, sub: "online" });
    }

    const sortF = (m: Map<string, FacetCount>) =>
      [...m.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    return {
      total: fullyMatched.length,
      byTime,
      byLifecycle,
      byProject: sortF(projMap),
      byWorkspace: sortF(wsMap),
      byExecutor: sortF(execMap),
      byHost: sortF(hostMap),
    };
  };

  const sortHistorySummaries = (list: HistorySessionSummary[], sort: HistorySortBy = "updated") =>
    list.slice().sort((a, b) => {
      switch (sort) {
        case "created":
          return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
        case "turns":
          return b.turnCount - a.turnCount || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
        case "cost":
          return (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
        default:
          return b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
      }
    });

  const fixtureHostStates = (): HistoryHostState[] => [
    {
      hostId: state.host.id,
      hostName: state.host.name,
      status: "online",
    },
  ];

  const fixtureHistoryStatus = (): HistoryIndexStatus => {
    let ramulusDocs = 0;
    for (const c of Object.values(state.conversations)) ramulusDocs += c.items.length + 1;
    return {
      ramulusIndexedDocs: ramulusDocs,
      ramulusIndexedAgents: state.agents.length,
      reindexing: false,
      lastReindexAt,
      lastError: null,
    };
  };

  const fixtureHistoryClient: HistoryClient = {
    async sessions(query: HistorySessionsQuery = {}): Promise<HistorySessionsResponse> {
      await wait();
      const now = Date.now();
      const tzOffsetMin = query.tzOffsetMin ?? 0;
      const bucket: HistoryTimeBucket = query.bucket ?? "all";
      const bRange = resolveTimeBucketRange(bucket, now, tzOffsetMin);
      const qAfter = resolveHistoryBound(query.after, now, tzOffsetMin, false);
      const qBefore = resolveHistoryBound(query.before, now, tzOffsetMin, true);
      const afterMs =
        bRange.afterMs !== null && qAfter !== null ? Math.max(bRange.afterMs, qAfter) : (bRange.afterMs ?? qAfter);
      const beforeMs =
        bRange.beforeMs !== null && qBefore !== null
          ? Math.min(bRange.beforeMs, qBefore)
          : (bRange.beforeMs ?? qBefore);

      const allSummaries = buildUnifiedHistoryEntries().map((e) => e.summary);
      const filtered = allSummaries.filter((s) => {
        if (query.hostId && query.hostId !== "all" && s.hostId !== query.hostId) return false;
        if (query.lifecycle === "active" && s.archived) return false;
        if (query.lifecycle === "archived" && !s.archived) return false;
        if (query.projectId && s.projectId !== query.projectId) return false;
        if (query.workspaceId && s.workspaceId !== query.workspaceId) return false;
        if (query.branch && !(s.branch ?? "").toLowerCase().includes(query.branch.toLowerCase())) return false;
        if (query.executor && s.executor !== query.executor) return false;
        if (query.state && s.state !== query.state) return false;
        if (query.has?.length && !query.has.every((flag) => s.flags.includes(flag))) return false;
        if (afterMs !== null && s.updatedAt < afterMs) return false;
        if (beforeMs !== null && s.updatedAt > beforeMs) return false;
        return true;
      });

      const sorted = sortHistorySummaries(filtered, query.sort ?? "updated");
      const limit = Math.max(1, Math.min(100, query.limit ?? 40));
      const offset = decodeFixtureCursor(query.cursor);
      const pageItems = sorted.slice(offset, offset + limit);
      const nextCursor = offset + limit < sorted.length ? `fx:${offset + limit}` : null;
      const facets = buildFixtureFacets(allSummaries, sorted, query, now, tzOffsetMin, { afterMs, beforeMs });

      return clone({
        items: pageItems,
        nextCursor,
        facets,
        hostStates: fixtureHostStates(),
      });
    },
    async search(
      queryOrObj: string | HistorySearchQuery,
      opts?: Omit<HistorySearchQuery, "q">,
    ): Promise<HistorySearchResponse> {
      await wait();
      const query: HistorySearchQuery =
        typeof queryOrObj === "string" ? { ...(opts ?? {}), q: queryOrObj } : queryOrObj;
      const now = Date.now();
      const tzOffsetMin = query.tzOffsetMin ?? 0;
      const parsed = parseHistoryQuery(query.q, now, tzOffsetMin);
      const bucket: HistoryTimeBucket = query.bucket ?? "all";
      const bRange = resolveTimeBucketRange(bucket, now, tzOffsetMin);
      const qAfter = resolveHistoryBound(query.after, now, tzOffsetMin, false);
      const qBefore = resolveHistoryBound(query.before, now, tzOffsetMin, true);
      const afterCands = [bRange.afterMs, qAfter, parsed.filters.afterMs].filter((v): v is number => v !== null);
      const beforeCands = [bRange.beforeMs, qBefore, parsed.filters.beforeMs].filter((v): v is number => v !== null);
      const afterMs = afterCands.length > 0 ? Math.max(...afterCands) : null;
      const beforeMs = beforeCands.length > 0 ? Math.min(...beforeCands) : null;

      const includeReasoning = query.includeReasoning ?? (parsed.filters.scopes.includes("reasoning") || true);
      const includeToolOutput = query.includeToolOutput ?? (parsed.filters.scopes.includes("tools") || true);

      const entries = buildUnifiedHistoryEntries();
      const queryMatchedBase: HistorySessionSummary[] = [];
      const hits: HistorySearchHit[] = [];

      for (const entry of entries) {
        const s = entry.summary;
        if (parsed.filters.lifecycle === "active" && s.archived) continue;
        if (parsed.filters.lifecycle === "archived" && !s.archived) continue;
        if (
          parsed.filters.branch.length &&
          !parsed.filters.branch.some((b) => (s.branch ?? "").toLowerCase().includes(b.toLowerCase()))
        )
          continue;
        if (
          parsed.filters.executor.length &&
          !parsed.filters.executor.some((e) => s.executor.toLowerCase().includes(e))
        )
          continue;
        if (parsed.filters.model.length && !parsed.filters.model.some((m) => (s.model ?? "").toLowerCase().includes(m)))
          continue;
        if (parsed.filters.state.length && !parsed.filters.state.some((st) => (s.state ?? "").toLowerCase() === st))
          continue;
        if (parsed.filters.has.length && !parsed.filters.has.every((f) => s.flags.includes(f))) continue;
        if (
          parsed.filters.host.length &&
          !parsed.filters.host.some(
            (h) => s.hostId.toLowerCase() === h.toLowerCase() || s.hostName.toLowerCase().includes(h.toLowerCase()),
          )
        )
          continue;
        if (
          parsed.filters.project.length &&
          !parsed.filters.project.some(
            (p) =>
              (s.projectId ?? "").toLowerCase() === p.toLowerCase() ||
              (s.projectName ?? "").toLowerCase().includes(p.toLowerCase()),
          )
        )
          continue;
        if (
          parsed.filters.workspace.length &&
          !parsed.filters.workspace.some(
            (w) =>
              (s.workspaceId ?? "").toLowerCase() === w.toLowerCase() ||
              (s.workspaceName ?? "").toLowerCase().includes(w.toLowerCase()),
          )
        )
          continue;
        if (parsed.filters.inSpace.length) {
          const hay =
            `${s.projectId ?? ""} ${s.projectName ?? ""} ${s.workspaceId ?? ""} ${s.workspaceName ?? ""}`.toLowerCase();
          if (!parsed.filters.inSpace.every((sp) => hay.includes(sp.toLowerCase()))) continue;
        }

        const segs = extractSegmentsForEntry(entry, { includeReasoning, includeToolOutput });
        if (parsed.filters.files.length) {
          const fileHay = [
            ...s.modifiedFiles,
            ...segs
              .filter((sg) => sg.field === "file" || sg.field === "diff" || sg.field === "tool")
              .map((sg) => sg.text),
          ]
            .join("\n")
            .toLowerCase();
          if (!parsed.filters.files.every((f) => fileHay.includes(f.toLowerCase()))) continue;
        }

        const combinedLow = segs.map((sg) => sg.text.toLowerCase()).join("\n");
        if (parsed.excludeTerms.some((ex) => combinedLow.includes(ex.toLowerCase()))) continue;
        if (parsed.terms.length > 0 && !parsed.terms.every((term) => combinedLow.includes(term.toLowerCase()))) {
          continue;
        }

        queryMatchedBase.push(s);

        // Apply UI-level structured filters
        if (query.hostId && query.hostId !== "all" && s.hostId !== query.hostId) continue;
        if (query.lifecycle === "active" && s.archived) continue;
        if (query.lifecycle === "archived" && !s.archived) continue;
        if (query.projectId && s.projectId !== query.projectId) continue;
        if (query.workspaceId && s.workspaceId !== query.workspaceId) continue;
        if (query.branch && !(s.branch ?? "").toLowerCase().includes(query.branch.toLowerCase())) continue;
        if (query.executor && s.executor !== query.executor) continue;
        if (query.state && s.state !== query.state) continue;
        if (query.has?.length && !query.has.every((flag) => s.flags.includes(flag))) continue;
        if (afterMs !== null && s.updatedAt < afterMs) continue;
        if (beforeMs !== null && s.updatedAt > beforeMs) continue;

        if (parsed.terms.length === 0) {
          hits.push({
            session: s,
            score: 1,
            matchCount: 1,
            matchedFields: parsed.filters.files.length ? ["file"] : ["title"],
            snippets: [],
          });
          continue;
        }

        let maxSegScore = 0;
        let totalMatchCount = 0;
        const matchedFields = new Set<HistoryMatchField>();
        const scoredSnippets: Array<{ score: number; snippet: HistoryMatchSnippet }> = [];

        for (const seg of segs) {
          const ex = extractSnippetWithHighlights(seg.text, parsed.terms, 220);
          if (ex.totalMatches <= 0) continue;
          matchedFields.add(seg.field);
          totalMatchCount += ex.totalMatches;
          const sc = seg.weight * (1 + 0.1 * Math.log(1 + ex.totalMatches));
          if (sc > maxSegScore) maxSegScore = sc;
          scoredSnippets.push({
            score: sc,
            snippet: {
              turnId: seg.turnId,
              turnIndex: seg.turnIndex,
              itemId: seg.itemId,
              field: seg.field,
              text: ex.text,
              highlights: ex.highlights,
              contextLabel: seg.contextLabel,
              timestamp: seg.timestamp,
            },
          });
        }

        scoredSnippets.sort((a, b) => b.score - a.score);
        const picked: HistoryMatchSnippet[] = [];
        const seenTurns = new Set<string>();
        for (const cand of scoredSnippets) {
          if (picked.length >= 3) break;
          const tKey = cand.snippet.turnIndex != null ? `t:${cand.snippet.turnIndex}` : `f:${cand.snippet.field}`;
          if (seenTurns.has(tKey) && scoredSnippets.length > 3) continue;
          seenTurns.add(tKey);
          picked.push(cand.snippet);
        }

        const ageDays = Math.max(0, (now - s.updatedAt) / 86_400_000);
        const sessionScore = maxSegScore + 0.15 * Math.log(1 + totalMatchCount);
        const finalScore = sessionScore * (1 + 0.25 / (1 + ageDays / 14));
        hits.push({
          session: s,
          score: Number(finalScore.toFixed(4)),
          matchCount: Math.max(1, totalMatchCount),
          matchedFields: [...matchedFields],
          snippets: picked,
        });
      }

      const sort = query.sort ?? "relevance";
      hits.sort((a, b) => {
        switch (sort) {
          case "updated":
            return b.session.updatedAt - a.session.updatedAt || b.score - a.score;
          case "created":
            return b.session.createdAt - a.session.createdAt || b.score - a.score;
          case "turns":
            return b.session.turnCount - a.session.turnCount || b.score - a.score;
          case "cost":
            return (b.session.costUsd ?? -1) - (a.session.costUsd ?? -1) || b.score - a.score;
          default:
            return b.score - a.score || b.session.updatedAt - a.session.updatedAt;
        }
      });

      const limit = Math.max(1, Math.min(100, query.limit ?? 40));
      const offset = decodeFixtureCursor(query.cursor);
      const pageHits = hits.slice(offset, offset + limit);
      const nextCursor = offset + limit < hits.length ? `fx:${offset + limit}` : null;
      const facets = buildFixtureFacets(
        queryMatchedBase,
        hits.map((h) => h.session),
        query,
        now,
        tzOffsetMin,
        { afterMs, beforeMs },
      );

      return clone({
        query: query.q,
        normalizedQuery: parsed.normalized,
        hits: pageHits,
        nextCursor,
        totalHits: hits.length,
        truncated: false,
        shortQueryFallback: parsed.longTerms.length === 0 && parsed.shortTerms.length > 0,
        facets,
        hostStates: fixtureHostStates(),
      });
    },
    async exportSession(query): Promise<HistoryExportResult> {
      await wait();
      const format = query.format ?? "markdown";
      if (query.key.startsWith("ramulus:")) {
        const agentId = query.key.slice("ramulus:".length);
        const a = state.agents.find((x) => x.id === agentId);
        if (!a) throw new HostRequestError(404, "not_found", "找不到这个历史会话");
        const c = conv(agentId);
        const slug =
          a.title
            .replace(/[^\p{L}\p{N}-]+/gu, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 48) || agentId;
        if (format === "json") {
          return {
            filename: `${slug}.json`,
            mime: "application/json; charset=utf-8",
            content: JSON.stringify({ session: buildAgentHistorySummary(a), turns: c.turns, items: c.items }, null, 2),
          };
        }
        const mdLines = [
          `# ${a.title}`,
          "",
          `- Executor: ${a.executor}`,
          `- Updated: ${new Date(a.updatedAt).toISOString()}`,
          "",
        ];
        for (const t of c.turns) {
          mdLines.push(`## Turn ${t.index}`, "");
          for (const it of c.items.filter((x) => x.turnId === t.id)) {
            if (it.kind === "user_message") mdLines.push(`**User:**\n\n${it.text}\n`);
            else if (it.kind === "agent_message") mdLines.push(`**Assistant:**\n\n${it.text}\n`);
            else if (it.kind === "reasoning" && query.includeReasoning) mdLines.push(`> *Thinking:* ${it.text}\n`);
            else if (it.kind === "tool_call" && query.includeTools !== false)
              mdLines.push(`- Tool \`${it.title}\` (${it.status})`);
            else if (it.kind === "error") mdLines.push(`> **Error (${it.code}):** ${it.message}\n`);
          }
        }
        return { filename: `${slug}.md`, mime: "text/markdown; charset=utf-8", content: mdLines.join("\n") };
      }
      throw new HostRequestError(400, "invalid_key", "无效的历史会话键");
    },
    async status(): Promise<HistoryIndexStatus> {
      await wait();
      return clone(fixtureHistoryStatus());
    },
    async reindex(): Promise<HistoryReindexResponse> {
      await wait();
      lastReindexAt = Date.now();
      const status = fixtureHistoryStatus();
      const evt: HistoryIndexStreamEvent = {
        type: "history.index.updated",
        scope: "ramulus",
        indexedCount: status.ramulusIndexedDocs,
        scanning: false,
        updatedAt: lastReindexAt,
      };
      for (const o of observers) push(o, evt);
      return clone({ started: true, status });
    },
  };

  let fixtureRemoteAccess: RemoteAccessStatus = {
    relaySetupPending: true,
    config: {
      lanEnabled: true,
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      allowNatTraversal: true,
      relayUrl: null,
      relayConfigured: false,
      pushGatewayUrl: null,
      pushEnabled: false,
    },
    envLocked: {
      lanOrigin: false,
      tailscaleOrigin: false,
      relay: false,
    },
    tailscale: {
      installed: true,
      running: true,
      dnsName: "mac-studio.tail1a2b.ts.net",
      suggestedOrigin: null,
      httpsServeActive: false,
      recommendedServePort: 8443,
      recommendedServeCommand: "tailscale serve --bg --https=8443 http://127.0.0.1:4317",
    },
    lan: {
      listenHost: "0.0.0.0",
      port: 4317,
      lanIps: ["192.168.1.42", "100.64.0.10"],
      suggestedHttpUrls: ["http://192.168.1.42:4317", "http://100.64.0.10:4317"],
      lanActive: true,
    },
    relay: {
      state: "off",
      connected: false,
      error: null,
      hostId: "host-fixture-local",
      hostPublicKey: null,
      webAppUrl: null,
    },
  };
  const fixturePushTokens = new Map<string, PushTokenRegistration>();
  let fixtureDeviceGrants: DeviceGrant[] =
    state.workspaces.length > 0
      ? [
          {
            id: "dev-iphone-16",
            name: "iPhone 16 Pro",
            devicePublicKey: "MCowBQYDK2VwAyEAfixtureDeviceKeyPhone00000000000000000001",
            scope: "full",
            workspaceIds: [],
            capabilities: ["read", "operate", "computer", "admin", "dispatch"],
            paths: ["lan", "tailscale"],
            expiresAt: Date.now() + 26 * 86_400_000,
            revokedAt: null,
          },
          {
            id: "dev-macbook-air",
            name: "MacBook Air",
            devicePublicKey: "MCowBQYDK2VwAyEAfixtureDeviceKeyLaptop0000000000000000002",
            scope: "selected_workspaces",
            workspaceIds: state.workspaces.slice(0, 2).map((w) => w.id),
            capabilities: ["read", "operate", "dispatch"],
            paths: ["tailscale"],
            expiresAt: Date.now() + 18 * 86_400_000,
            revokedAt: null,
          },
        ]
      : [];
  const fixtureReadAnchors = new Map<string, ReadAnchor>();
  let fixtureRecentTabs: RecentTabEntry[] = [];
  let fixtureStepUp: StepUpStatus = { elevated: true, expiresAt: null, loopback: true };
  let fixtureStepUpCode = "123456";

  // ── Wave 5 synthetic state: Local Voice (Sherpa-ONNX STT/TTS + Edge Neural TTS), Usage & Backup ──
  let fixtureVoiceConfig = VoiceConfig.parse({ terms: DEFAULT_VOICE_TERMS });
  let fixtureSherpaRuntime: SherpaRuntimeStatus = {
    installed: true,
    installing: false,
    managed: true,
    version: "2.0.3",
    asrPath: "/Users/ramulus/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline",
    ttsPath: "/Users/ramulus/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline-tts",
    progressPercent: 100,
    error: null,
  };
  let fixtureVoiceModels: LocalSttModelStatus[] = LOCAL_STT_MODELS.map((spec) => {
    const installed = spec.id === "sensevoice-small-int8";
    const totalBytes = Math.round(spec.sizeMb * 1024 * 1024);
    return {
      ...spec,
      installed,
      active: installed && fixtureVoiceConfig.activeModelId === spec.id,
      downloading: false,
      progressPercent: installed ? 100 : 0,
      downloadedBytes: installed ? totalBytes : 0,
      totalBytes,
      localPath: installed ? `/Users/ramulus/.ramulus/models/stt/${spec.dirName ?? spec.fileName}` : null,
      error: null,
    };
  });
  let fixtureTtsModels: LocalTtsModelStatus[] = LOCAL_TTS_MODELS.map((spec) => {
    const totalBytes = Math.round(spec.sizeMb * 1024 * 1024);
    return {
      ...spec,
      installed: false,
      active: false,
      downloading: false,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes,
      localPath: null,
      error: null,
    };
  });
  const syncActiveVoiceModels = () => {
    fixtureVoiceModels = fixtureVoiceModels.map((m) => ({
      ...m,
      active: m.installed && fixtureVoiceConfig.activeModelId === m.id,
    }));
    fixtureTtsModels = fixtureTtsModels.map((m) => ({
      ...m,
      active: m.installed && isLocalTtsActive(fixtureVoiceConfig, m.id),
    }));
  };

  let fixtureUsageBudget: UsageBudgetConfig = {
    monthlyLimitUsd: 50,
    warnAtPercent: 80,
  };

  let fixtureBackupSchedule: BackupScheduleConfig = {
    target: "off",
    interval: "daily",
    localDir: null,
    webdavUrl: null,
    webdavUsername: null,
    webdavPasswordConfigured: false,
    passphraseConfigured: false,
    keepLast: 7,
    lastRunAt: null,
    lastStatus: "never",
    lastError: null,
  };

  function buildFixtureUsage(range: UsageRange = "30d", source: UsageSourceScope = "ramulus"): UsageSummaryReport {
    const dayCount = range === "7d" ? 7 : range === "30d" ? 18 : range === "90d" ? 28 : 34;
    const scale = range === "7d" ? 0.35 : range === "30d" ? 1 : range === "90d" ? 2.4 : 3.2;
    const sourceFactor = source === "ramulus" ? 0.42 : source === "native" ? 0.58 : 1;
    const now = Date.now();
    const byDay: UsageDailyBucket[] = [];
    for (let i = dayCount - 1; i >= 0; i--) {
      if (range === "30d" && i % 6 === 2) continue;
      const d = new Date(now - i * 86_400_000);
      const day = d.toISOString().slice(0, 10);
      const wave = (0.55 + ((i * 7) % 10) / 11) * sourceFactor;
      const turns = Math.max(1, Math.round(8 * wave));
      const sessions = Math.max(1, Math.round(turns / 3));
      const inputTokens = Math.round(68_000 * wave);
      const outputTokens = Math.round(14_200 * wave);
      const cacheReadTokens = Math.round(46_000 * wave);
      const cacheWriteTokens = Math.round(6_400 * wave);
      const reasoningTokens = Math.round(3_800 * wave);
      const estimatedCostUsd = Number((0.68 * wave * (scale > 1 ? 1.15 : 1)).toFixed(2));
      const reportedCostUsd = Number((estimatedCostUsd * 0.45).toFixed(2));
      const estimatedCacheSavingsUsd = Number((0.24 * wave).toFixed(2));
      byDay.push({
        day,
        turns,
        sessions,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        reportedCostUsd,
        estimatedCostUsd,
        estimatedCacheSavingsUsd,
        costSource: "mixed",
      });
    }
    const totals = byDay.reduce(
      (acc, b) => ({
        turns: acc.turns + b.turns,
        sessions: acc.sessions + b.sessions,
        inputTokens: acc.inputTokens + b.inputTokens,
        outputTokens: acc.outputTokens + b.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens + b.cacheWriteTokens,
        reasoningTokens: acc.reasoningTokens + b.reasoningTokens,
        reportedCostUsd: Number((acc.reportedCostUsd + b.reportedCostUsd).toFixed(2)),
        estimatedCostUsd: Number((acc.estimatedCostUsd + b.estimatedCostUsd).toFixed(2)),
        estimatedCacheSavingsUsd: Number((acc.estimatedCacheSavingsUsd + b.estimatedCacheSavingsUsd).toFixed(2)),
        costSource: "mixed" as const,
      }),
      {
        turns: 0,
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        reportedCostUsd: 0,
        estimatedCostUsd: 0,
        estimatedCacheSavingsUsd: 0,
        costSource: "mixed" as const,
      },
    );
    const splitRow = (
      key: string,
      label: string,
      frac: number,
      extra?: {
        sublabel?: string | null;
        executor?: string | null;
        origin?: "ramulus" | "native" | "mixed";
        costSource?: "reported" | "estimated" | "mixed" | "unpriced";
      },
    ) => {
      const est = Number((totals.estimatedCostUsd * frac).toFixed(2));
      const cs = extra?.costSource ?? "mixed";
      return {
        key,
        label,
        sublabel: extra?.sublabel ?? null,
        executor: extra?.executor ?? null,
        origin: extra?.origin ?? (source === "all" ? "mixed" : source),
        turns: Math.max(1, Math.round(totals.turns * frac)),
        sessions: Math.max(1, Math.round(totals.sessions * frac)),
        inputTokens: Math.round(totals.inputTokens * frac),
        outputTokens: Math.round(totals.outputTokens * frac),
        cacheReadTokens: Math.round(totals.cacheReadTokens * frac),
        cacheWriteTokens: Math.round(totals.cacheWriteTokens * frac),
        reasoningTokens: Math.round(totals.reasoningTokens * frac),
        reportedCostUsd: cs === "reported" ? est : cs === "mixed" ? Number((est * 0.5).toFixed(2)) : 0,
        estimatedCostUsd: est,
        estimatedCacheSavingsUsd: Number((totals.estimatedCacheSavingsUsd * frac).toFixed(2)),
        costSource: cs,
      };
    };
    const currentMonthCostUsd = Number((18.4 * sourceFactor).toFixed(2));
    const currentMonthTokens = Math.round((totals.inputTokens + totals.outputTokens) * 0.72);
    const currentMonthProjectedUsd = Number((currentMonthCostUsd * 1.48).toFixed(2));
    const limit = fixtureUsageBudget.monthlyLimitUsd;
    const budgetAlert: UsageSummaryReport["budgetAlert"] =
      limit == null
        ? "none"
        : currentMonthCostUsd >= limit
          ? "exceeded"
          : currentMonthCostUsd >= (limit * fixtureUsageBudget.warnAtPercent) / 100
            ? "warning"
            : "none";
    const activeDays = byDay.length;
    const avgDailyCostUsd = activeDays > 0 ? Number((totals.estimatedCostUsd / activeDays).toFixed(2)) : 0;
    const avgDailyTokens = activeDays > 0 ? Math.round((totals.inputTokens + totals.outputTokens) / activeDays) : 0;
    const cacheHitRate = totals.inputTokens > 0 ? Math.min(1, totals.cacheReadTokens / totals.inputTokens) : 0;

    return {
      range,
      source,
      generatedAt: now,
      totals,
      currentMonthCostUsd,
      currentMonthTokens,
      currentMonthProjectedUsd,
      activeDays,
      avgDailyCostUsd,
      avgDailyTokens,
      cacheHitRate,
      budget: clone(fixtureUsageBudget),
      budgetAlert,
      sources: [
        {
          id: "ramulus",
          label: "Ramulus",
          kind: "ramulus",
          available: true,
          sessions: source === "native" ? 0 : Math.max(2, Math.round(totals.sessions * 0.4)),
          turns: source === "native" ? 0 : Math.max(4, Math.round(totals.turns * 0.42)),
          inputTokens: source === "native" ? 0 : Math.round(totals.inputTokens * 0.42),
          outputTokens: source === "native" ? 0 : Math.round(totals.outputTokens * 0.42),
          cacheReadTokens: source === "native" ? 0 : Math.round(totals.cacheReadTokens * 0.42),
          estimatedCostUsd: source === "native" ? 0 : Number((totals.estimatedCostUsd * 0.42).toFixed(2)),
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "codex",
          label: "Codex",
          kind: "native",
          available: true,
          sessions: source === "ramulus" ? 0 : Math.max(2, Math.round(totals.sessions * 0.28)),
          turns: source === "ramulus" ? 0 : Math.max(3, Math.round(totals.turns * 0.28)),
          inputTokens: source === "ramulus" ? 0 : Math.round(totals.inputTokens * 0.3),
          outputTokens: source === "ramulus" ? 0 : Math.round(totals.outputTokens * 0.25),
          cacheReadTokens: source === "ramulus" ? 0 : Math.round(totals.cacheReadTokens * 0.3),
          estimatedCostUsd: source === "ramulus" ? 0 : Number((totals.estimatedCostUsd * 0.28).toFixed(2)),
          deduplicatedSessions: source === "all" ? 3 : 0,
          truncatedFiles: 0,
        },
        {
          id: "claude",
          label: "Claude Code",
          kind: "native",
          available: true,
          sessions: source === "ramulus" ? 0 : Math.max(1, Math.round(totals.sessions * 0.18)),
          turns: source === "ramulus" ? 0 : Math.max(2, Math.round(totals.turns * 0.18)),
          inputTokens: source === "ramulus" ? 0 : Math.round(totals.inputTokens * 0.18),
          outputTokens: source === "ramulus" ? 0 : Math.round(totals.outputTokens * 0.2),
          cacheReadTokens: source === "ramulus" ? 0 : Math.round(totals.cacheReadTokens * 0.2),
          estimatedCostUsd: source === "ramulus" ? 0 : Number((totals.estimatedCostUsd * 0.19).toFixed(2)),
          deduplicatedSessions: source === "all" ? 1 : 0,
          truncatedFiles: 0,
        },
        {
          id: "opencode",
          label: "OpenCode",
          kind: "native",
          available: true,
          sessions: source === "ramulus" ? 0 : Math.max(1, Math.round(totals.sessions * 0.08)),
          turns: source === "ramulus" ? 0 : Math.max(1, Math.round(totals.turns * 0.08)),
          inputTokens: source === "ramulus" ? 0 : Math.round(totals.inputTokens * 0.06),
          outputTokens: source === "ramulus" ? 0 : Math.round(totals.outputTokens * 0.08),
          cacheReadTokens: source === "ramulus" ? 0 : Math.round(totals.cacheReadTokens * 0.05),
          estimatedCostUsd: source === "ramulus" ? 0 : Number((totals.estimatedCostUsd * 0.07).toFixed(2)),
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "pi",
          label: "Pi",
          kind: "native",
          available: true,
          sessions: source === "ramulus" ? 0 : 1,
          turns: source === "ramulus" ? 0 : Math.max(1, Math.round(totals.turns * 0.04)),
          inputTokens: source === "ramulus" ? 0 : Math.round(totals.inputTokens * 0.04),
          outputTokens: source === "ramulus" ? 0 : Math.round(totals.outputTokens * 0.05),
          cacheReadTokens: source === "ramulus" ? 0 : Math.round(totals.cacheReadTokens * 0.03),
          estimatedCostUsd: source === "ramulus" ? 0 : Number((totals.estimatedCostUsd * 0.04).toFixed(2)),
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "copilot",
          label: "GitHub Copilot",
          kind: "native",
          available: false,
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "gemini",
          label: "Gemini CLI",
          kind: "native",
          available: false,
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "qwen",
          label: "Qwen Code",
          kind: "native",
          available: false,
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
        {
          id: "agy",
          label: "Antigravity",
          kind: "native",
          available: false,
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          deduplicatedSessions: 0,
          truncatedFiles: 0,
        },
      ],
      quotas: [
        {
          id: "native:codex:alex@ramulus.dev",
          executor: "codex",
          executorLabel: "Codex",
          accountLabel: "alex@ramulus.dev",
          email: "alex@ramulus.dev",
          orgOrWorkspace: null,
          provider: "openai",
          authKind: "subscription_oauth",
          plan: "Pro",
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: true,
          status: "active",
          statusDetail: null,
          ordinaryUsageAllowed: true,
          spendControlReached: false,
          resetCreditsAvailable: 1,
          balanceDisplay: null,
          windows: [
            {
              id: "primary",
              label: "5-hour window",
              group: null,
              usedPercent: 34,
              resetsAt: now + 2 * 3_600_000 + 18 * 60_000,
              displayValue: null,
              textOnly: false,
            },
            {
              id: "secondary",
              label: "7-day window",
              group: null,
              usedPercent: 61,
              resetsAt: now + 3 * 86_400_000,
              displayValue: null,
              textOnly: false,
            },
          ],
          source: "live_probe",
          stale: false,
          updatedAt: now - 45_000,
        },
        {
          id: "native:agy:agy-account",
          executor: "agy",
          executorLabel: "Antigravity",
          accountLabel: "Antigravity Account",
          email: null,
          orgOrWorkspace: null,
          provider: "google",
          authKind: "subscription_oauth",
          plan: "Google AI Ultra",
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: true,
          status: "active",
          statusDetail: null,
          ordinaryUsageAllowed: true,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [
            {
              id: "gemini-weekly",
              label: "7-day window",
              group: "Gemini Models",
              usedPercent: 81.5,
              resetsAt: now + 4 * 86_400_000 + 6 * 3_600_000,
              displayValue: null,
              textOnly: false,
            },
            {
              id: "gemini-5h",
              label: "5-hour window",
              group: "Gemini Models",
              usedPercent: 27.4,
              resetsAt: now + 38 * 60_000,
              displayValue: null,
              textOnly: false,
            },
            {
              id: "3p-weekly",
              label: "7-day window",
              group: "Claude and GPT models",
              usedPercent: 0.2,
              resetsAt: now + 4 * 86_400_000 + 14 * 3_600_000,
              displayValue: null,
              textOnly: false,
            },
          ],
          source: "live_probe",
          stale: false,
          updatedAt: now - 30_000,
        },
        {
          id: "gateway:magpie:grok:alex@ramulus.dev:free",
          executor: "grok",
          executorLabel: "Grok Build",
          accountLabel: "alex@ramulus.dev",
          email: "alex@ramulus.dev",
          orgOrWorkspace: null,
          provider: "cursor",
          authKind: "subscription_oauth",
          plan: "Free",
          profileId: null,
          profileName: null,
          gatewayLabel: "Magpie",
          isActive: true,
          status: "active",
          statusDetail: null,
          ordinaryUsageAllowed: true,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [
            {
              id: "weekly",
              label: "7-day window",
              group: null,
              usedPercent: 0.5,
              resetsAt: now + 2 * 86_400_000,
              displayValue: null,
              textOnly: false,
            },
            {
              id: "on-demand",
              label: "On-demand",
              group: null,
              usedPercent: 0,
              resetsAt: now + 2 * 86_400_000,
              displayValue: "$0.00",
              textOnly: true,
            },
          ],
          source: "gateway_live",
          stale: false,
          updatedAt: now - 90_000,
        },
        {
          id: "gateway:magpie:devin:team@ramulus.dev",
          executor: "devin",
          executorLabel: "Devin",
          accountLabel: "team@ramulus.dev · Core Team",
          email: "team@ramulus.dev",
          orgOrWorkspace: "Core Team",
          provider: "devin",
          authKind: "subscription_oauth",
          plan: "Devin Pro",
          profileId: null,
          profileName: null,
          gatewayLabel: "Magpie",
          isActive: true,
          status: "rate_limited",
          statusDetail: null,
          ordinaryUsageAllowed: false,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [
            {
              id: "devin-1d",
              label: "24-hour window",
              group: null,
              usedPercent: 0,
              resetsAt: now + 13 * 3_600_000,
              displayValue: null,
              textOnly: false,
            },
            {
              id: "devin-7d",
              label: "7-day window",
              group: null,
              usedPercent: 100,
              resetsAt: now + 37 * 3_600_000,
              displayValue: null,
              textOnly: false,
            },
          ],
          source: "gateway_live",
          stale: false,
          updatedAt: now - 60_000,
        },
        {
          id: "native:claude:alex@ramulus.dev",
          executor: "claude",
          executorLabel: "Claude Code",
          accountLabel: "alex@ramulus.dev",
          email: "alex@ramulus.dev",
          orgOrWorkspace: "Ramulus Studio",
          provider: "anthropic",
          authKind: "subscription_oauth",
          plan: "Max 5x",
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: true,
          status: "active",
          statusDetail: null,
          ordinaryUsageAllowed: null,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [],
          source: "native_account",
          stale: false,
          updatedAt: now - 120_000,
        },
        {
          id: "vault:cred_openrouter",
          executor: "openrouter",
          executorLabel: "OpenRouter",
          accountLabel: "sk-or-...8f2a",
          email: null,
          orgOrWorkspace: null,
          provider: "openrouter",
          authKind: "api_key",
          plan: null,
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: true,
          status: "active",
          statusDetail: null,
          ordinaryUsageAllowed: null,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [],
          source: "host_vault",
          stale: false,
          updatedAt: now - 300_000,
        },
        {
          id: "gateway:magpie:agy:expired@example.com",
          executor: "agy",
          executorLabel: "Antigravity",
          accountLabel: "expired@example.com",
          email: "expired@example.com",
          orgOrWorkspace: null,
          provider: "agy-cli",
          authKind: "subscription_oauth",
          plan: null,
          profileId: null,
          profileName: null,
          gatewayLabel: "Magpie",
          isActive: false,
          status: "expired",
          statusDetail: "Antigravity sign-in has expired — sign in again",
          ordinaryUsageAllowed: false,
          spendControlReached: null,
          resetCreditsAvailable: null,
          balanceDisplay: null,
          windows: [],
          source: "gateway_live",
          stale: false,
          updatedAt: now - 3_600_000,
        },
      ],
      byDay,
      byExecutor: [
        splitRow("codex", "Codex", 0.42, { executor: "codex", costSource: "estimated" }),
        splitRow("claude", "Claude Code", 0.31, { executor: "claude", costSource: "reported" }),
        splitRow("gemini", "Gemini CLI", 0.14, { executor: "gemini", origin: "ramulus", costSource: "estimated" }),
        splitRow("opencode", "OpenCode", 0.08, { executor: "opencode", origin: "native", costSource: "estimated" }),
        splitRow("pi", "Pi", 0.05, { executor: "pi", origin: "native", costSource: "reported" }),
      ],
      byModel: [
        splitRow("gpt-6-luna", "GPT-6 Luna", 0.42, { sublabel: "Codex", executor: "codex", costSource: "estimated" }),
        splitRow("claude-sonnet-4-6", "Claude Sonnet 4.6", 0.31, {
          sublabel: "Claude Code",
          executor: "claude",
          costSource: "reported",
        }),
        splitRow("gemini-2.5-pro", "Gemini 2.5 Pro", 0.14, {
          sublabel: "Gemini CLI",
          executor: "gemini",
          costSource: "estimated",
        }),
        splitRow("qwen3-coder", "Qwen3 Coder", 0.08, {
          sublabel: "OpenCode",
          executor: "opencode",
          costSource: "estimated",
        }),
        splitRow("claude-haiku-4-5", "Claude Haiku 4.5", 0.05, {
          sublabel: "Pi",
          executor: "pi",
          costSource: "reported",
        }),
      ],
      byProject: [
        splitRow("p-ramulus", "Ramulus", 0.62),
        splitRow("p-essay", "长文写作", 0.23),
        splitRow("p-personal", "Personal", 0.15),
      ],
      byWorkspace: [
        splitRow("w-ramulus", "ramulus", 0.54, { sublabel: "Ramulus" }),
        splitRow("w-docs", "ramulus-docs", 0.18, { sublabel: "Ramulus" }),
        splitRow("w-essay", "quarterly-essay", 0.16, { sublabel: "长文写作" }),
        splitRow("w-personal", "Personal", 0.12, { sublabel: "Personal" }),
      ],
      topSessions: [
        {
          ...splitRow("ramulus:a-arch", "Usage Analytics & Native Telemetry Overhaul", 0.24, {
            executor: "codex",
            origin: "ramulus",
            costSource: "estimated",
          }),
          title: "Usage Analytics & Native Telemetry Overhaul",
          executor: "codex",
          executorLabel: "Codex",
          model: "gpt-6-luna",
          projectId: "p-ramulus",
          projectLabel: "Ramulus",
          workspaceId: "w-ramulus",
          workspaceLabel: "ramulus",
          agentId: "a1",
          nativeId: null,
          origin: "ramulus",
          updatedAt: now - 15 * 60_000,
        },
        {
          ...splitRow("native:claude:sess-91", "Refactor SQLite FTS5 trigram indexing", 0.19, {
            executor: "claude",
            origin: "native",
            costSource: "reported",
          }),
          title: "Refactor SQLite FTS5 trigram indexing",
          executor: "claude",
          executorLabel: "Claude Code",
          model: "claude-sonnet-4-6",
          projectId: "p-ramulus",
          projectLabel: "Ramulus",
          workspaceId: "w-ramulus",
          workspaceLabel: "ramulus",
          agentId: null,
          nativeId: "sess-91",
          origin: "native",
          updatedAt: now - 4 * 3_600_000,
        },
        {
          ...splitRow("ramulus:a-ui", "Responsive settings sheet & palette audit", 0.12, {
            executor: "gemini",
            origin: "ramulus",
            costSource: "estimated",
          }),
          title: "Responsive settings sheet & palette audit",
          executor: "gemini",
          executorLabel: "Gemini CLI",
          model: "gemini-2.5-pro",
          projectId: "p-ramulus",
          projectLabel: "Ramulus",
          workspaceId: "w-ramulus",
          workspaceLabel: "ramulus",
          agentId: "a2",
          nativeId: null,
          origin: "ramulus",
          updatedAt: now - 18 * 3_600_000,
        },
      ],
    };
  }

  function encodeUtf8Base64(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }

  return {
    baseUrl: "fixture://synthetic",
    synthetic: true,
    async studio(workspaceId, input) {
      workspaceOf(workspaceId);
      if (input.action !== "list")
        throw new HostRequestError(501, "unavailable", "Studio capture requires a real Host.");
      return {
        projects: [],
        capabilities: { recording: true, microphone: true, camera: false, systemAudio: true, region: true },
      };
    },
    async studioWallpaper() {
      throw new Error("studio_unavailable");
    },
    async studioAssets() {
      return [];
    },
    async studioImportAsset() {
      throw new HostRequestError(501, "unavailable", "Studio asset import requires a real Host.");
    },
    async studioDeleteAsset() {
      throw new HostRequestError(501, "unavailable", "Studio asset deletion requires a real Host.");
    },
    async studioCamera() {
      throw new HostRequestError(501, "unavailable", "Studio capture requires a real Host.");
    },
    async getSystemDoctor() {
      await wait();
      return buildSystemDoctorReport();
    },
    async getCliInstallStatus(): Promise<CliInstallStatus> {
      await wait();
      return clone(fixtureCliStatus);
    },
    async installCliToPath(input?: CliInstallInput): Promise<CliInstallActionResult> {
      await wait();
      const includeComputer = input?.includeComputer !== false;
      fixtureCliStatus = {
        ...fixtureCliStatus,
        ramulus: {
          ...fixtureCliStatus.ramulus,
          status: "installed",
          resolvedPath: fixtureCliStatus.ramulus.targetPath,
          managedByRamulus: true,
          detail: null,
        },
        computer: includeComputer
          ? {
              ...fixtureCliStatus.computer,
              status: "installed",
              resolvedPath: fixtureCliStatus.computer.targetPath,
              managedByRamulus: true,
              detail: null,
            }
          : fixtureCliStatus.computer,
      };
      return {
        ok: true,
        status: clone(fixtureCliStatus),
        message: `Installed ramulus${includeComputer ? " and ramulus-computer" : ""} in ${fixtureCliStatus.installDir}.`,
      };
    },
    async uninstallCliFromPath(): Promise<CliInstallActionResult> {
      await wait();
      fixtureCliStatus = {
        ...fixtureCliStatus,
        ramulus: {
          ...fixtureCliStatus.ramulus,
          status: "missing",
          resolvedPath: null,
          managedByRamulus: false,
          detail: null,
        },
        computer: {
          ...fixtureCliStatus.computer,
          status: "missing",
          resolvedPath: null,
          managedByRamulus: false,
          detail: null,
        },
      };
      return {
        ok: true,
        status: clone(fixtureCliStatus),
        message: `Removed ramulus and ramulus-computer from ${fixtureCliStatus.installDir}.`,
      };
    },
    async getRemoteAccess(): Promise<RemoteAccessStatus> {
      await wait();
      return clone(fixtureRemoteAccess);
    },
    async updateRemoteAccess(patch: RemoteAccessConfigUpdate): Promise<RemoteAccessStatus> {
      await wait();
      const prev = fixtureRemoteAccess.config;
      const nextRelayMode = patch.relayMode ?? prev.relayMode;
      const nextRelayUrl = patch.relayUrl !== undefined ? patch.relayUrl : prev.relayUrl;
      const nextRelayConfigured =
        nextRelayMode === "official" ||
        (nextRelayMode === "self_hosted" &&
          Boolean(nextRelayUrl || patch.relayRegistrationToken || patch.relayAccessToken || prev.relayConfigured));
      const nextLanEnabled = patch.lanEnabled ?? prev.lanEnabled;
      fixtureRemoteAccess = {
        ...fixtureRemoteAccess,
        relaySetupPending: Boolean(
          fixtureRemoteAccess.relaySetupPending &&
            !patch.declineRelaySetup &&
            patch.relayMode === undefined &&
            patch.relayUrl === undefined,
        ),
        config: {
          lanEnabled: nextLanEnabled,
          lanOrigin: patch.lanOrigin !== undefined ? patch.lanOrigin : prev.lanOrigin,
          tailscaleOrigin: patch.tailscaleOrigin !== undefined ? patch.tailscaleOrigin : prev.tailscaleOrigin,
          relayMode: nextRelayMode,
          allowNatTraversal: patch.allowNatTraversal ?? prev.allowNatTraversal ?? true,
          relayUrl: nextRelayUrl,
          relayConfigured: nextRelayMode === "off" ? false : nextRelayConfigured,
          pushGatewayUrl: patch.pushGatewayUrl !== undefined ? patch.pushGatewayUrl : prev.pushGatewayUrl,
          pushEnabled: patch.pushEnabled ?? prev.pushEnabled,
        },
        lan: {
          ...fixtureRemoteAccess.lan,
          lanActive: nextLanEnabled,
        },
        relay: {
          state: nextRelayMode === "off" ? "off" : nextRelayConfigured ? "connected" : "unconfigured",
          connected: nextRelayMode !== "off" && nextRelayConfigured,
          error: null,
          hostId: "host-fixture-local",
          hostPublicKey: nextRelayMode !== "off" && nextRelayConfigured ? "fixtureRelayPubKey" : null,
          webAppUrl: nextRelayMode !== "off" && nextRelayConfigured ? "https://relay.example.com/invite" : null,
        },
      };
      return clone(fixtureRemoteAccess);
    },
    async provisionRelay(input): Promise<RemoteAccessStatus> {
      await wait();
      const targetUrl =
        input.relayMode === "official"
          ? "wss://relay.ramulus.app"
          : input.relayUrl?.trim() || "wss://relay.example.com";
      const webOrigin = targetUrl
        .replace(/^wss:/i, "https:")
        .replace(/^ws:/i, "http:")
        .replace(/\/v1\/relay$/i, "");
      fixtureRemoteAccess = {
        ...fixtureRemoteAccess,
        relaySetupPending: false,
        config: {
          ...fixtureRemoteAccess.config,
          relayMode: input.relayMode,
          relayUrl: targetUrl,
          relayConfigured: true,
        },
        relay: {
          state: "connected",
          connected: true,
          error: null,
          hostId: "host-fixture-local",
          hostPublicKey: "fixtureRelayPubKey",
          webAppUrl: `${webOrigin}/invite`,
        },
      };
      return clone(fixtureRemoteAccess);
    },
    async enableTailscaleServe(input): Promise<RemoteAccessStatus> {
      await wait();
      const dnsName = fixtureRemoteAccess.tailscale.dnsName ?? "mac-studio.tail1a2b.ts.net";
      const port = input?.port ?? fixtureRemoteAccess.tailscale.recommendedServePort ?? 8443;
      const origin = port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`;
      fixtureRemoteAccess = {
        ...fixtureRemoteAccess,
        config: {
          ...fixtureRemoteAccess.config,
          tailscaleOrigin: origin,
        },
        tailscale: {
          installed: true,
          running: true,
          dnsName,
          suggestedOrigin: origin,
          httpsServeActive: true,
        },
      };
      return clone(fixtureRemoteAccess);
    },
    async registerPushToken(reg: PushTokenRegistration): Promise<{ ok: boolean }> {
      await wait();
      fixturePushTokens.set(reg.token, clone(reg));
      return { ok: true };
    },
    async unregisterPushToken(token: string): Promise<{ ok: boolean }> {
      await wait();
      fixturePushTokens.delete(token);
      return { ok: true };
    },
    async getReadAnchor(agentId: string): Promise<ReadAnchor | null> {
      await wait();
      const hit = fixtureReadAnchors.get(agentId);
      return hit ? clone(hit) : null;
    },
    async saveReadAnchor(agentId: string, lastReadTurnId: string | null): Promise<ReadAnchor> {
      await wait();
      const next: ReadAnchor = {
        agentId,
        lastReadTurnId,
        updatedAt: Date.now(),
      };
      fixtureReadAnchors.set(agentId, next);
      return clone(next);
    },
    async getRecentTabs(): Promise<RecentTabEntry[]> {
      await wait();
      return clone(fixtureRecentTabs);
    },
    async saveRecentTabs(tabs: RecentTabEntry[]): Promise<RecentTabEntry[]> {
      await wait();
      fixtureRecentTabs = clone(tabs);
      return clone(fixtureRecentTabs);
    },
    async getStepUpStatus(): Promise<StepUpStatus> {
      await wait();
      return clone(fixtureStepUp);
    },
    async startStepUp(): Promise<StepUpStartResult> {
      await wait();
      fixtureStepUpCode = "654321";
      return {
        challengeId: uid("stepup"),
        expiresAt: Date.now() + 5 * 60_000,
        code: fixtureStepUpCode,
      };
    },
    async verifyStepUp(input: StepUpVerifyInput): Promise<StepUpStatus> {
      await wait();
      if (input.code.trim() !== fixtureStepUpCode) {
        throw new HostRequestError(401, "invalid_step_up_code", "Invalid verification code");
      }
      fixtureStepUp = {
        elevated: true,
        expiresAt: Date.now() + 15 * 60_000,
        loopback: false,
      };
      return clone(fixtureStepUp);
    },
    async listPendingStepUpChallenges() {
      await wait();
      return fixtureStepUpCode
        ? [
            {
              challengeId: "stepup-fixture",
              code: fixtureStepUpCode,
              createdAt: Date.now() - 10_000,
              expiresAt: Date.now() + 4 * 60_000,
            },
          ]
        : [];
    },
    async logoutBrowser() {
      await wait();
      return { ok: true, revoked: true };
    },
    async listBrowserSessions() {
      await wait();
      return [
        {
          id: "a1b2c3d4e5f60708",
          label: "Chrome · macOS",
          createdAt: Date.now() - 3 * 86_400_000,
          lastSeenAt: Date.now() - 2 * 60_000,
          expiresAt: Date.now() + 362 * 86_400_000,
          elevatedUntil: fixtureStepUp.elevated ? fixtureStepUp.expiresAt : null,
          current: true,
        },
        {
          id: "9988776655443322",
          label: "Safari · iPhone",
          createdAt: Date.now() - 10 * 86_400_000,
          lastSeenAt: Date.now() - 6 * 3_600_000,
          expiresAt: Date.now() + 355 * 86_400_000,
          elevatedUntil: null,
          current: false,
        },
      ];
    },
    async revokeBrowserSession() {
      await wait();
      return { ok: true };
    },
    async listAgentCheckpoints() {
      await wait();
      return [];
    },
    async revertTurnCheckpoint(checkpointId) {
      await wait();
      return {
        ok: true,
        checkpointId,
        restoredPaths: [],
        deletedPaths: [],
        conflicts: [],
        revertedAt: Date.now(),
      };
    },
    async getVoiceStatus(): Promise<LocalVoiceStatus> {
      await wait();
      syncActiveVoiceModels();
      return {
        livePreviewReady: fixtureVoiceModels.some((m) => m.id === "x-asr-160ms" && m.installed),
        extendedVocabulary: true,
        config: clone(fixtureVoiceConfig),
        models: clone(fixtureVoiceModels),
        ttsModels: clone(fixtureTtsModels),
        sherpaRuntime: clone(fixtureSherpaRuntime),
        whisperCliAvailable: false,
        whisperCliPath: null,
        sherpaAvailable: fixtureSherpaRuntime.installed,
        sherpaTtsAvailable: Boolean(fixtureSherpaRuntime.ttsPath),
        modelsDir: "/Users/ramulus/.ramulus/models/stt",
      };
    },
    async updateVoiceConfig(patch: VoiceConfigUpdate): Promise<VoiceConfig> {
      await wait();
      fixtureVoiceConfig = {
        ...fixtureVoiceConfig,
        ...(patch.terms !== undefined ? { terms: patch.terms } : {}),
        ...(patch.livePreview !== undefined ? { livePreview: patch.livePreview } : {}),
        ...(patch.sttProvider !== undefined ? { sttProvider: patch.sttProvider } : {}),
        ...(patch.activeModelId !== undefined ? { activeModelId: patch.activeModelId } : {}),
        ...(patch.language !== undefined ? { language: patch.language } : {}),
        ...(patch.mirror !== undefined ? { mirror: patch.mirror } : {}),
        ...(patch.ttsEnabled !== undefined ? { ttsEnabled: patch.ttsEnabled } : {}),
        ...(patch.ttsProvider !== undefined ? { ttsProvider: patch.ttsProvider } : {}),
        ...(patch.ttsRate !== undefined ? { ttsRate: patch.ttsRate } : {}),
        ...(patch.ttsEdgeVoice !== undefined ? { ttsEdgeVoice: patch.ttsEdgeVoice } : {}),
        ...((patch.ttsLocalModelId !== undefined || patch.ttsLocalSpeakerId !== undefined) && { ttsKokoroAuto: false }),
        ...(patch.ttsKokoroAuto !== undefined ? { ttsKokoroAuto: patch.ttsKokoroAuto } : {}),
        ...(patch.ttsLocalModelId !== undefined ? { ttsLocalModelId: patch.ttsLocalModelId } : {}),
        ...(patch.ttsLocalSpeakerId !== undefined ? { ttsLocalSpeakerId: patch.ttsLocalSpeakerId } : {}),
        ...(patch.ttsVoice !== undefined ? { ttsVoice: patch.ttsVoice } : {}),
      };
      syncActiveVoiceModels();
      return clone(fixtureVoiceConfig);
    },
    async installVoiceRuntime(
      _mirror?: VoiceDownloadMirror,
      _signal?: AbortSignal,
      _opts?: { background?: boolean },
    ): Promise<SherpaRuntimeStatus> {
      await wait();
      fixtureSherpaRuntime = {
        ...fixtureSherpaRuntime,
        installed: true,
        installing: false,
        progressPercent: 100,
        error: null,
      };
      return clone(fixtureSherpaRuntime);
    },
    async downloadVoiceModel(
      id: LocalSttModelId,
      _mirror?: VoiceDownloadMirror,
      _signal?: AbortSignal,
      _opts?: { background?: boolean },
    ): Promise<LocalSttModelStatus> {
      await wait();
      const idx = fixtureVoiceModels.findIndex((m) => m.id === id);
      const cur = fixtureVoiceModels[idx];
      if (!cur) throw new HostRequestError(404, "not_found", `Unknown voice model ${id}`);
      const totalBytes = cur.totalBytes ?? Math.round(cur.sizeMb * 1024 * 1024);
      const updated: LocalSttModelStatus = {
        ...cur,
        installed: true,
        downloading: false,
        progressPercent: 100,
        downloadedBytes: totalBytes,
        totalBytes,
        localPath: `/Users/ramulus/.ramulus/models/stt/${cur.dirName ?? cur.fileName}`,
        error: null,
      };
      fixtureVoiceModels = fixtureVoiceModels.map((m, i) => (i === idx ? updated : m));
      if (!fixtureVoiceConfig.activeModelId) {
        fixtureVoiceConfig = { ...fixtureVoiceConfig, activeModelId: id };
      }
      syncActiveVoiceModels();
      return clone(fixtureVoiceModels[idx] ?? updated);
    },
    async deleteVoiceModel(id: LocalSttModelId): Promise<{ ok: boolean }> {
      await wait();
      fixtureVoiceModels = fixtureVoiceModels.map((m) =>
        m.id === id
          ? {
              ...m,
              installed: false,
              active: false,
              downloading: false,
              progressPercent: 0,
              downloadedBytes: 0,
              localPath: null,
              error: null,
            }
          : m,
      );
      if (fixtureVoiceConfig.activeModelId === id) {
        const nextInstalled = fixtureVoiceModels.find((m) => m.installed)?.id ?? null;
        fixtureVoiceConfig = { ...fixtureVoiceConfig, activeModelId: nextInstalled };
      }
      syncActiveVoiceModels();
      return { ok: true };
    },
    async downloadTtsModel(
      id: LocalTtsModelId,
      _mirror?: VoiceDownloadMirror,
      _signal?: AbortSignal,
      _opts?: { background?: boolean },
    ): Promise<LocalTtsModelStatus> {
      await wait();
      const idx = fixtureTtsModels.findIndex((m) => m.id === id);
      const cur = fixtureTtsModels[idx];
      if (!cur) throw new HostRequestError(404, "not_found", `Unknown TTS model ${id}`);
      const totalBytes = cur.totalBytes ?? Math.round(cur.sizeMb * 1024 * 1024);
      const updated: LocalTtsModelStatus = {
        ...cur,
        installed: true,
        downloading: false,
        progressPercent: 100,
        downloadedBytes: totalBytes,
        totalBytes,
        localPath: `/Users/ramulus/.ramulus/models/stt/tts/${cur.dirName}`,
        error: null,
      };
      fixtureTtsModels = fixtureTtsModels.map((m, i) => (i === idx ? updated : m));
      if (!fixtureTtsModels.some((model) => model.installed && model.id === fixtureVoiceConfig.ttsLocalModelId)) {
        fixtureVoiceConfig = {
          ...fixtureVoiceConfig,
          ttsLocalModelId: id,
          ttsLocalSpeakerId: cur.defaultSpeakerId,
          ttsKokoroAuto: cur.kind === "kokoro",
        };
      }
      syncActiveVoiceModels();
      return clone(fixtureTtsModels[idx] ?? updated);
    },
    async deleteTtsModel(id: LocalTtsModelId): Promise<{ ok: boolean }> {
      await wait();
      fixtureTtsModels = fixtureTtsModels.map((m) =>
        m.id === id
          ? {
              ...m,
              installed: false,
              active: false,
              downloading: false,
              progressPercent: 0,
              downloadedBytes: 0,
              localPath: null,
              error: null,
            }
          : m,
      );
      if (fixtureVoiceConfig.ttsLocalModelId === id) {
        const next = fixtureTtsModels.find((m) => m.installed);
        fixtureVoiceConfig = {
          ...fixtureVoiceConfig,
          ttsLocalModelId: next?.id ?? null,
          ttsLocalSpeakerId: next?.defaultSpeakerId ?? 0,
          ttsKokoroAuto: next?.kind === "kokoro",
        };
      }
      syncActiveVoiceModels();
      return { ok: true };
    },
    async transcribeVoiceAudio(input): Promise<VoiceTranscribeResult> {
      await wait();
      return {
        text: "Transcribed offline sample audio.",
        language: input.language ?? (fixtureVoiceConfig.language === "auto" ? "zh" : fixtureVoiceConfig.language),
        durationMs: 320,
        engine: "sherpa_onnx",
        modelId: fixtureVoiceConfig.activeModelId,
      };
    },
    async synthesizeVoiceSpeech(input) {
      await wait();
      return {
        blob: new Blob([new Uint8Array([0xff, 0xf3, 0x64, 0xc4])], { type: "audio/mpeg" }),
        mime: "audio/mpeg",
        provider: input.provider ?? fixtureVoiceConfig.ttsProvider,
        voice:
          (input.provider ?? fixtureVoiceConfig.ttsProvider) === "local_neural"
            ? `${input.modelId ?? fixtureVoiceConfig.ttsLocalModelId}#${input.speakerId ?? fixtureVoiceConfig.ttsLocalSpeakerId}`
            : (input.voice ?? "zh-CN-XiaoxiaoNeural"),
      };
    },
    async getUsageSummary(query: UsageRange | UsageSummaryQuery = "30d"): Promise<UsageSummaryReport> {
      await wait();
      const range = typeof query === "string" ? query : (query.range ?? "30d");
      const source = typeof query === "string" ? "ramulus" : (query.source ?? "ramulus");
      return buildFixtureUsage(range, source);
    },
    async getUsageQuotas() {
      await wait();
      return buildFixtureUsage().quotas;
    },
    async updateUsageBudget(config: UsageBudgetConfig): Promise<UsageBudgetConfig> {
      await wait();
      fixtureUsageBudget = {
        monthlyLimitUsd: config.monthlyLimitUsd,
        warnAtPercent: config.warnAtPercent,
      };
      return clone(fixtureUsageBudget);
    },
    async importChats(input: ChatImportRequest): Promise<ChatImportResult> {
      await wait();
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.jsonText);
      } catch {
        throw new HostRequestError(400, "invalid_json", "Invalid JSON export file");
      }
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { conversations?: unknown }).conversations)
          ? (parsed as { conversations: unknown[] }).conversations
          : [];
      const importedCount = Math.max(0, list.filter((item) => item && typeof item === "object").length);
      const skippedCount = Math.max(0, list.length - importedCount);
      return {
        source: input.source,
        importedCount,
        skippedCount,
        agentIds: Array.from({ length: importedCount }, (_, i) => uid(`imp-${i + 1}`)),
        warnings: importedCount === 0 ? ["No valid conversations found in file."] : [],
      };
    },
    async exportBackup(input: BackupExportRequest): Promise<BackupExportResult> {
      await wait();
      if (input.passphrase.length < 8) {
        throw new HostRequestError(400, "weak_passphrase", "Passphrase must be at least 8 characters");
      }
      const createdAt = Date.now();
      const meta = {
        formatVersion: 2 as const,
        createdAt,
        hostId: state.host.id,
        hostName: state.host.name,
        encrypted: true as const,
        counts: {
          agents: state.agents.length,
          preferences: 1,
        },
      };
      const payload = JSON.stringify({ meta });
      const archiveBase64 = encodeUtf8Base64(payload);
      const stamp = new Date(createdAt).toISOString().slice(0, 10);
      return {
        fileName: `ramulus-backup-${stamp}.ramulus-backup`,
        meta,
        archiveBase64,
        bytes: payload.length,
      };
    },
    async restoreBackup(input: BackupRestoreRequest): Promise<BackupRestoreResult> {
      await wait();
      if (input.passphrase.length < 8) {
        throw new HostRequestError(400, "invalid_passphrase", "Passphrase must be at least 8 characters");
      }
      const now = Date.now();
      return {
        restoredAt: now,
        meta: {
          formatVersion: 2,
          createdAt: now - 60_000,
          hostId: state.host.id,
          hostName: state.host.name,
          encrypted: true,
          counts: {
            agents: state.agents.length,
            preferences: 1,
          },
        },
        restored: {
          preferencesRestored: true,
          budgetRestored: true,
        },
      };
    },
    async getBackupSchedule(): Promise<BackupScheduleConfig> {
      await wait();
      return clone(fixtureBackupSchedule);
    },
    async updateBackupSchedule(patch: BackupScheduleUpdate): Promise<BackupScheduleConfig> {
      await wait();
      if (typeof patch.passphrase === "string" && patch.passphrase.length < 8) {
        throw new HostRequestError(400, "weak_passphrase", "Passphrase must be at least 8 characters");
      }
      const nextKeepLast =
        patch.keepLast !== undefined
          ? Math.max(1, Math.min(30, Math.round(patch.keepLast)))
          : fixtureBackupSchedule.keepLast;
      fixtureBackupSchedule = {
        ...fixtureBackupSchedule,
        ...(patch.target !== undefined ? { target: patch.target } : {}),
        ...(patch.interval !== undefined ? { interval: patch.interval } : {}),
        ...(patch.localDir !== undefined ? { localDir: patch.localDir?.trim() || null } : {}),
        ...(patch.webdavUrl !== undefined ? { webdavUrl: patch.webdavUrl?.trim() || null } : {}),
        ...(patch.webdavUsername !== undefined ? { webdavUsername: patch.webdavUsername?.trim() || null } : {}),
        ...(patch.webdavPassword !== undefined
          ? { webdavPasswordConfigured: patch.webdavPassword !== null && patch.webdavPassword.length > 0 }
          : {}),
        ...(patch.passphrase !== undefined
          ? { passphraseConfigured: patch.passphrase !== null && patch.passphrase.length >= 8 }
          : {}),
        keepLast: nextKeepLast,
      };
      return clone(fixtureBackupSchedule);
    },
    async runBackupSchedule(): Promise<BackupScheduleRunResult> {
      await wait();
      const ranAt = Date.now();
      const stamp = new Date(ranAt).toISOString().slice(0, 10);
      const fileName = `ramulus-backup-${stamp}.ramulus-backup`;
      if (fixtureBackupSchedule.target === "off") {
        throw new HostRequestError(400, "schedule_disabled", "Scheduled backup is turned off");
      }
      if (!fixtureBackupSchedule.passphraseConfigured) {
        throw new HostRequestError(
          400,
          "passphrase_required",
          "Configure an encryption passphrase before running scheduled backups",
        );
      }
      if (fixtureBackupSchedule.target === "local_dir" && !fixtureBackupSchedule.localDir) {
        throw new HostRequestError(400, "local_dir_required", "Specify a local backup folder");
      }
      if (fixtureBackupSchedule.target === "webdav" && !fixtureBackupSchedule.webdavUrl) {
        throw new HostRequestError(400, "webdav_url_required", "Specify a WebDAV URL");
      }
      const destination =
        fixtureBackupSchedule.target === "local_dir"
          ? `${fixtureBackupSchedule.localDir?.replace(/\/+$/, "")}/${fileName}`
          : `${fixtureBackupSchedule.webdavUrl?.replace(/\/+$/, "")}/${fileName}`;
      fixtureBackupSchedule = {
        ...fixtureBackupSchedule,
        lastRunAt: ranAt,
        lastStatus: "ok",
        lastError: null,
      };
      return {
        ok: true,
        ranAt,
        target: fixtureBackupSchedule.target,
        destination,
        bytes: 4096,
        prunedCount: 0,
        error: null,
      };
    },
    async installManagedRuntime(input: RuntimeInstallInput): Promise<RuntimeInstallResult> {
      await wait();
      const idx = fixtureRuntimes.findIndex((r) => r.id === input.runtimeId);
      const cur = fixtureRuntimes[idx];
      if (!cur) throw new HostRequestError(404, "not_found", `Unknown runtime ${input.runtimeId}`);
      const versions: Record<RuntimeStatusEntry["id"], string> = {
        bun: "1.2.4",
        uv: "0.6.3",
        rg: "14.1.1",
        git: "2.47.0",
        ffmpeg: "7.1.0",
      };
      const installed: RuntimeStatusEntry = {
        ...cur,
        status: "ready",
        source: "managed",
        path: `/Users/ramulus/.ramulus/runtimes/bin/${cur.command}`,
        version: cur.version ?? versions[cur.id],
        error: null,
      };
      fixtureRuntimes = fixtureRuntimes.map((r, i) => (i === idx ? installed : r));
      return {
        ok: true,
        runtime: clone(installed),
        message: `Installed ${cur.command} (${input.mirror ?? "official"})`,
      };
    },
    agentSoftware: {
      async list() {
        await wait();
        return clone(state.softwareStatuses);
      },
      async checkAll() {
        await wait();
        const now = Date.now();
        state.softwareStatuses = state.softwareStatuses.map((s) => ({
          ...s,
          checkedAt: now,
          phase: "complete",
          operation: "check",
        }));
        return clone(state.softwareStatuses);
      },
      async updateAll() {
        await wait();
        const started: string[] = [];
        const skipped: string[] = [];
        for (const s of state.softwareStatuses) {
          if (s.updateAvailable && s.canUpdate) {
            s.installedVersion = s.latestVersion ?? s.installedVersion;
            s.comparison = "current";
            s.updateAvailable = false;
            s.phase = "complete";
            s.operation = "update";
            s.checkedAt = Date.now();
            started.push(s.executor);
          } else {
            skipped.push(s.executor);
          }
        }
        return { started, queued: [], skipped };
      },
      async request(executor, op) {
        await wait();
        const idx = state.softwareStatuses.findIndex((s) => s.executor === executor);
        const cur = state.softwareStatuses[idx];
        if (!cur) throw new HostRequestError(404, "not_found", `未知的 Agent ${executor}`);
        let next: AgentSoftwareStatus = { ...cur };
        if (op.action === "check") {
          next = { ...cur, phase: "complete", operation: "check", checkedAt: Date.now(), error: null };
        } else if (op.action === "install" || op.action === "update") {
          const targetVer = op.version ?? cur.latestVersion ?? "1.0.0";
          next = {
            ...cur,
            source: cur.source === "missing" ? "managed" : cur.source,
            provenance:
              cur.provenance ??
              ({
                kind: "ramulus_managed",
                version: targetVer,
                root: `/Users/demo/.ramulus/agents/${executor}`,
                label: "Ramulus 托管",
              } as const),
            canInstall: false,
            canUpdate: true,
            installedVersion: targetVer,
            latestVersion: targetVer,
            comparison: "current",
            updateAvailable: false,
            phase: "complete",
            operation: op.action,
            progress: 100,
            stepLabel: "已完成（合成数据）",
            checkedAt: Date.now(),
            error: null,
          };
          const ex = state.executors.find((e) => e.id === executor);
          if (ex && ex.readiness.status === "not-installed") {
            ex.readiness = {
              ...ex.readiness,
              status: "needs-login",
              version: targetVer,
              binary: `/Users/demo/.ramulus/agents/${executor}/bin/${executor}`,
              message: `已完成安装，请登录 ${ex.name}`,
            };
            emit({ type: "executors.updated", executors: clone(state.executors) });
          }
        } else if (op.action === "cancel") {
          next = { ...cur, phase: "cancelled", progress: null, stepLabel: "已取消" };
        } else if (op.action === "rollback") {
          next = { ...cur, phase: "complete", operation: "rollback", stepLabel: "已回滚到上一版本" };
        } else if (op.action === "uninstall") {
          next = {
            ...cur,
            source: "missing",
            provenance: null,
            canInstall: true,
            canUpdate: false,
            canRollback: false,
            canUninstall: false,
            installedVersion: null,
            comparison: "missing",
            updateAvailable: false,
            phase: "complete",
            operation: "uninstall",
          };
        }
        state.softwareStatuses[idx] = next;
        return clone(next);
      },
    },
    customAgents: {
      async list() {
        await wait();
        return clone(customAcpList);
      },
      async create(input) {
        await wait();
        if (state.executors.some((e) => e.id === input.id)) {
          throw new HostRequestError(409, "conflict", `Executor "${input.id}" already exists.`);
        }
        const now = Date.now();
        const created: CustomAcpAgent = {
          id: input.id,
          name: input.name,
          tagline: input.tagline ?? "",
          homepage: input.homepage ?? null,
          docsUrl: input.docsUrl ?? null,
          icon: input.icon ?? null,
          command: input.command,
          args: [...(input.args ?? [])],
          env: { ...(input.env ?? {}) },
          authTopology: input.authTopology ?? "multi-provider",
          modelCatalog: input.modelCatalog ?? true,
          isolateHome: input.isolateHome ?? false,
          ...(input.permissions ? { permissions: input.permissions } : {}),
          loginArgs: input.loginArgs ?? null,
          apiKeyEnvVar: input.apiKeyEnvVar ?? null,
          registryId: null,
          registryVersion: null,
          distribution: { kind: "local" },
          tags: input.tags ? [...input.tags] : ["ACP", "Custom"],
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        };
        customAcpList.push(created);
        syncCustomExecutor(created);
        return clone(created);
      },
      async update(id, input) {
        await wait();
        const idx = customAcpList.findIndex((a) => a.id === id);
        const cur = customAcpList[idx];
        if (!cur) throw new HostRequestError(404, "not_found", `Custom agent "${id}" not found.`);
        const updated: CustomAcpAgent = {
          ...cur,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
          ...(input.homepage !== undefined ? { homepage: input.homepage } : {}),
          ...(input.docsUrl !== undefined ? { docsUrl: input.docsUrl } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.args !== undefined ? { args: [...input.args] } : {}),
          ...(input.env !== undefined ? { env: { ...input.env } } : {}),
          ...(input.authTopology !== undefined ? { authTopology: input.authTopology } : {}),
          ...(input.modelCatalog !== undefined ? { modelCatalog: input.modelCatalog } : {}),
          ...(input.isolateHome !== undefined ? { isolateHome: input.isolateHome } : {}),
          ...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
          ...(input.loginArgs !== undefined ? { loginArgs: input.loginArgs } : {}),
          ...(input.apiKeyEnvVar !== undefined ? { apiKeyEnvVar: input.apiKeyEnvVar } : {}),
          ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updatedAt: Date.now(),
        };
        customAcpList[idx] = updated;
        syncCustomExecutor(updated);
        return clone(updated);
      },
      async remove(id) {
        await wait();
        const idx = customAcpList.findIndex((a) => a.id === id);
        if (idx < 0) throw new HostRequestError(404, "not_found", `Custom agent "${id}" not found.`);
        customAcpList.splice(idx, 1);
        state.executors = state.executors.filter((e) => e.id !== id);
        emit({ type: "executors.updated", executors: clone(state.executors) });
      },
      async test(input): Promise<CustomAcpProbeResult> {
        await wait();
        if (!input.command.trim() || input.command.includes("missing-bin")) {
          return {
            ok: false,
            resolvedBinary: null,
            protocolVersion: null,
            agentName: null,
            agentTitle: null,
            version: null,
            capabilities: null,
            authMethods: [],
            error: `Command not found: ${input.command}`,
            stderrTail: null,
            durationMs: 12,
          };
        }
        return {
          ok: true,
          resolvedBinary: input.command,
          protocolVersion: 1,
          agentName: input.command,
          agentTitle: input.command,
          version: "1.0.0",
          capabilities: {
            permissionRequests: true,
            permissionModes: ["read-only", "ask", "auto", "full"],
            questions: true,
            plans: true,
            cancel: true,
            steer: false,
            resume: true,
            fork: false,
            forkFromTurn: false,
            modelCatalog: true,
            compact: false,
            attachments: { images: true, files: false },
            nativeSessions: false,
          },
          authMethods: [],
          error: null,
          stderrTail: null,
          durationMs: 38,
        };
      },
    },
    acpRegistry: {
      async catalog() {
        await wait();
        const agents = fixtureRegistryBase.map((entry) => {
          const installed = customAcpList.find((c) => c.registryId === entry.id || c.id === entry.id);
          return {
            ...entry,
            installedCustomId: installed?.id ?? null,
            installedVersion: installed?.registryVersion ?? null,
          };
        });
        return {
          version: "1.0.0",
          fetchedAt: Date.now(),
          source: "live" as const,
          registryUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
          agents: clone(agents),
        };
      },
      async install(input) {
        await wait();
        const entry = fixtureRegistryBase.find((e) => e.id === input.registryId);
        if (!entry) throw new HostRequestError(404, "not_found", `Registry agent "${input.registryId}" not found.`);
        const channel: AcpRegistryChannel = input.channel ?? entry.supportedChannels?.[0] ?? "npx";
        const id = input.customId ?? entry.id;
        const now = Date.now();
        const existingIdx = customAcpList.findIndex((c) => c.id === id);
        const existingAgent = existingIdx >= 0 ? customAcpList[existingIdx] : undefined;
        const command = channel === "npx" ? "npx" : channel === "uvx" ? "uvx" : `/Users/demo/.ramulus/custom-acp/${id}`;
        const args =
          channel === "npx" && entry.distribution.npx
            ? ["-y", entry.distribution.npx.package, ...(entry.distribution.npx.args ?? [])]
            : channel === "uvx" && entry.distribution.uvx
              ? [entry.distribution.uvx.package, ...(entry.distribution.uvx.args ?? [])]
              : [];
        const agent: CustomAcpAgent = {
          id,
          name: input.name ?? entry.name,
          tagline: entry.description,
          homepage: entry.repository ?? null,
          docsUrl: entry.repository ?? null,
          icon: entry.icon ?? null,
          command,
          args,
          env: { ...(input.env ?? {}) },
          authTopology: "multi-provider",
          modelCatalog: true,
          loginArgs: null,
          apiKeyEnvVar: null,
          registryId: entry.id,
          registryVersion: entry.version,
          distribution:
            channel === "npx" && entry.distribution.npx
              ? { kind: "npx", package: entry.distribution.npx.package, args: [...entry.distribution.npx.args] }
              : channel === "uvx" && entry.distribution.uvx
                ? { kind: "uvx", package: entry.distribution.uvx.package, args: [...entry.distribution.uvx.args] }
                : {
                    kind: "binary",
                    platform: "darwin-aarch64",
                    archive: "https://example.invalid/bin.tar.gz",
                    sha256: null,
                    cmd: `./${id}`,
                    installedDir: `/Users/demo/.ramulus/custom-acp-binaries/${id}`,
                  },
          tags: ["ACP", "ACP Registry"],
          enabled: true,
          createdAt: existingAgent ? existingAgent.createdAt : now,
          updatedAt: now,
        };
        if (existingIdx >= 0) customAcpList[existingIdx] = agent;
        else customAcpList.push(agent);
        syncCustomExecutor(agent);
        return { agent: clone(agent), channel, updated: existingIdx >= 0 };
      },
    },
    vault: {
      async status() {
        await wait();
        return {
          securityLevel: "os_keychain",
          credentialCount: state.vaultCredentials.length,
          localServices: clone(state.localServices),
        };
      },
      async list() {
        await wait();
        return clone(state.vaultCredentials);
      },
      async create(input) {
        await wait();
        const now = Date.now();
        const raw = Object.values(input.secrets)[0] ?? "";
        const masked = raw.length > 8 ? `${raw.slice(0, 4)}••••${raw.slice(-4)}` : "••••";
        const created: HostCredential = {
          id: uid("cred"),
          label: input.label,
          kind: input.kind,
          provider: input.provider,
          hint: masked,
          baseUrl: input.baseUrl ?? null,
          region: input.region ?? null,
          headerNames: Object.keys(input.headers ?? {}),
          verifyStatus: "unverified",
          lastVerifiedAt: null,
          lastVerifyError: null,
          usedBy: [],
          createdAt: now,
          updatedAt: now,
        };
        state.vaultCredentials = [...state.vaultCredentials, created];
        emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
        return clone(created);
      },
      async update(id, input) {
        await wait();
        const idx = state.vaultCredentials.findIndex((c) => c.id === id);
        const cur = state.vaultCredentials[idx];
        if (!cur) throw new HostRequestError(404, "not_found", "找不到凭据");
        const updated: HostCredential = {
          ...cur,
          label: input.label ?? cur.label,
          provider: input.provider ?? cur.provider,
          baseUrl: input.baseUrl !== undefined ? input.baseUrl : cur.baseUrl,
          region: input.region !== undefined ? input.region : cur.region,
          updatedAt: Date.now(),
        };
        state.vaultCredentials[idx] = updated;
        emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
        return clone(updated);
      },
      async remove(id, options) {
        await wait();
        const existing = state.vaultCredentials.find((c) => c.id === id);
        if (existing) {
          const blocking = existing.usedBy.filter((u) => u.kind !== "builtin_engine");
          if (blocking.length > 0 && !options?.force) {
            throw new HostRequestError(
              409,
              "credential_in_use",
              "该凭据仍被使用，请先解除引用或确认强制删除",
              blocking,
            );
          }
        }
        state.executorBindings = state.executorBindings.filter(
          (b) => !(b.target.kind === "host_credential" && b.target.credentialId === id),
        );
        state.vaultCredentials = state.vaultCredentials.filter((c) => c.id !== id);
        emit({ type: "bindings.updated", bindings: clone(state.executorBindings) });
        emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
      },
      async verify(id) {
        await wait();
        const now = Date.now();
        const idx = state.vaultCredentials.findIndex((c) => c.id === id);
        const target = idx >= 0 ? (state.vaultCredentials[idx] ?? null) : null;
        const targetBaseUrl = target?.baseUrl;
        const matchedLocal = targetBaseUrl
          ? state.localServices.find(
              (s) => s.baseUrl.replace(/\/+$/, "").toLowerCase() === targetBaseUrl.replace(/\/+$/, "").toLowerCase(),
            )
          : undefined;
        const models = matchedLocal?.models.length ? matchedLocal.models : ["codex/gpt-6-luna", "devin/swe-2-1"];
        if (idx >= 0 && target) {
          state.vaultCredentials[idx] = {
            ...target,
            verifyStatus: "ok",
            lastVerifiedAt: now,
            lastVerifyError: null,
          };
          emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
        }
        return {
          ok: true,
          status: "ok",
          message: `连接成功 · 发现 ${models.length} 个模型`,
          models,
          checkedAt: now,
        };
      },
    },
    profiles: {
      async list(executor) {
        await wait();
        return clone(executor ? state.agentProfiles.filter((p) => p.executor === executor) : state.agentProfiles);
      },
      async create(input) {
        await wait();
        const now = Date.now();
        const id = uid("prof");
        const profile: AgentProfile = {
          id,
          executor: input.executor,
          name: input.name,
          mode: input.mode,
          directory:
            input.mode === "external" ? input.directory : `/Users/demo/.ramulus/profiles/${input.executor}/${id}`,
          clonedFromDefault: input.mode === "managed" ? input.cloneBaseConfig : false,
          envOverrides: input.envOverrides ?? {},
          lastAccountSummary: null,
          createdAt: now,
          updatedAt: now,
        };
        state.agentProfiles = [...state.agentProfiles, profile];
        emit({ type: "profiles.updated", profiles: clone(state.agentProfiles) });
        return clone(profile);
      },
      async update(id, input) {
        await wait();
        const idx = state.agentProfiles.findIndex((p) => p.id === id);
        const cur = state.agentProfiles[idx];
        if (!cur) throw new HostRequestError(404, "not_found", "找不到档案");
        const updated: AgentProfile = {
          ...cur,
          name: input.name ?? cur.name,
          envOverrides: input.envOverrides ?? cur.envOverrides,
          updatedAt: Date.now(),
        };
        state.agentProfiles[idx] = updated;
        emit({ type: "profiles.updated", profiles: clone(state.agentProfiles) });
        return clone(updated);
      },
      async remove(id) {
        await wait();
        state.agentProfiles = state.agentProfiles.filter((p) => p.id !== id);
        emit({ type: "profiles.updated", profiles: clone(state.agentProfiles) });
      },
      async probe(id) {
        await wait();
        const prof = state.agentProfiles.find((p) => p.id === id);
        if (!prof) throw new HostRequestError(404, "not_found", "找不到档案");
        return {
          state: prof.lastAccountSummary ? "authenticated" : "unknown",
          account: clone(prof.lastAccountSummary),
        };
      },
      async discover() {
        await wait();
        return { candidates: [], scannedAt: Date.now() };
      },
      async previewImport(input) {
        await wait();
        const exec = input.kind === "payload" ? input.executor : "codex";
        return {
          ok: true,
          executor: exec,
          detectedFormat:
            exec === "codex" ? "codex_auth_json" : exec === "claude" ? "claude_oauth_json" : "agy_oauth_json",
          suggestedName: `${exec} (Imported)`,
          email: `demo@${exec}.test`,
          displayName: `Demo ${exec}`,
          orgOrWorkspace: null,
          plan: "Pro",
          expiresAt: Date.now() + 3600_000,
          hasRefreshToken: true,
          isSetupToken: false,
          credentialHint: "rt_…demo",
          matchedProfileId: null,
          matchedProfileName: null,
          isOlderThanExisting: false,
          warnings: ["single_use_rt_shared"],
          errorCode: null,
          errorMessage: null,
        };
      },
      async import(input) {
        await wait();
        const now = Date.now();
        const id = uid("prof");
        const exec = input.kind === "payload" ? input.executor : "codex";
        const profile: AgentProfile = {
          id,
          executor: exec,
          name: input.name ?? `${exec} (Imported)`,
          mode: "managed",
          directory: `/Users/demo/.ramulus/profiles/${exec}/${id}`,
          clonedFromDefault: true,
          envOverrides: {},
          origin: input.kind === "discovered" ? "discovered" : "imported",
          sourceHint: "imported",
          lastAccountSummary: {
            id: `${exec}-demo`,
            provider: exec === "codex" ? "openai" : exec === "claude" ? "anthropic" : "google",
            source: "isolated_profile",
            authKind: "subscription_oauth",
            status: "active",
            email: `demo@${exec}.test`,
            displayName: `Demo ${exec}`,
            orgOrWorkspace: null,
            plan: "Pro",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
          createdAt: now,
          updatedAt: now,
        };
        state.agentProfiles = [...state.agentProfiles, profile];
        emit({ type: "profiles.updated", profiles: clone(state.agentProfiles) });
        return {
          profile: clone(profile),
          probe: { state: "authenticated", account: clone(profile.lastAccountSummary) },
          warnings: [],
          updatedExisting: false,
        };
      },
    },
    bindings: {
      async list(executor) {
        await wait();
        return clone(executor ? state.executorBindings.filter((b) => b.executor === executor) : state.executorBindings);
      },
      async upsert(input) {
        await wait();
        const binding: ExecutorBinding = {
          id: uid("bind"),
          executor: input.executor,
          scope: input.scope,
          target: input.target,
          envOverrides: input.envOverrides ?? {},
          customBinary: input.customBinary ?? null,
          updatedAt: Date.now(),
        };
        state.executorBindings = [
          ...state.executorBindings.filter(
            (b) => !(b.executor === input.executor && b.scope.kind === input.scope.kind),
          ),
          binding,
        ];
        state.vaultCredentials = state.vaultCredentials.map((cred) => {
          const refs: HostCredential["usedBy"] = [];
          for (const b of state.executorBindings) {
            if (b.target.kind === "host_credential" && b.target.credentialId === cred.id) {
              refs.push({ kind: "executor", id: b.executor, label: `${b.executor} default` });
            }
          }
          return { ...cred, usedBy: refs };
        });
        emit({ type: "bindings.updated", bindings: clone(state.executorBindings) });
        emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
        return clone(binding);
      },
      async remove(id) {
        await wait();
        state.executorBindings = state.executorBindings.filter((b) => b.id !== id);
        state.vaultCredentials = state.vaultCredentials.map((cred) => {
          const refs: HostCredential["usedBy"] = [];
          for (const b of state.executorBindings) {
            if (b.target.kind === "host_credential" && b.target.credentialId === cred.id) {
              refs.push({ kind: "executor", id: b.executor, label: `${b.executor} default` });
            }
          }
          return { ...cred, usedBy: refs };
        });
        emit({ type: "bindings.updated", bindings: clone(state.executorBindings) });
        emit({ type: "vault.updated", credentials: clone(state.vaultCredentials) });
      },
    },
    pools: {
      async list(executor) {
        await wait();
        return clone(executor ? state.accountPools.filter((p) => p.executor === executor) : state.accountPools);
      },
      async create(input) {
        await wait();
        const now = Date.now();
        const pool: AccountPool = {
          id: uid("pool"),
          executor: input.executor,
          name: input.name,
          strategy: input.strategy ?? "priority",
          members: input.members.map((m, i) => ({
            id: m.id ?? uid("pm"),
            target: m.target,
            enabled: m.enabled ?? true,
            priority: m.priority ?? i,
            ...(m.label !== undefined ? { label: m.label } : {}),
          })),
          autoSwitchOnRateLimit: input.autoSwitchOnRateLimit ?? true,
          autoSwitchOnAuthFailure: input.autoSwitchOnAuthFailure ?? true,
          maxSwitchesPerTurn: input.maxSwitchesPerTurn ?? 2,
          health: {},
          createdAt: now,
          updatedAt: now,
        };
        state.accountPools = [...state.accountPools, pool];
        emit({ type: "pools.updated", pools: clone(state.accountPools) });
        return clone(pool);
      },
      async update(id, input) {
        await wait();
        const idx = state.accountPools.findIndex((p) => p.id === id);
        const cur = state.accountPools[idx];
        if (!cur) throw new HostRequestError(404, "not_found", "Pool not found");
        const updated: AccountPool = {
          ...cur,
          name: input.name ?? cur.name,
          strategy: input.strategy ?? cur.strategy,
          members: input.members
            ? input.members.map((m, i) => ({
                id: m.id ?? uid("pm"),
                target: m.target,
                enabled: m.enabled ?? true,
                priority: m.priority ?? i,
                ...(m.label !== undefined ? { label: m.label } : {}),
              }))
            : cur.members,
          autoSwitchOnRateLimit: input.autoSwitchOnRateLimit ?? cur.autoSwitchOnRateLimit,
          autoSwitchOnAuthFailure: input.autoSwitchOnAuthFailure ?? cur.autoSwitchOnAuthFailure,
          maxSwitchesPerTurn: input.maxSwitchesPerTurn ?? cur.maxSwitchesPerTurn,
          updatedAt: Date.now(),
        };
        state.accountPools[idx] = updated;
        emit({ type: "pools.updated", pools: clone(state.accountPools) });
        return clone(updated);
      },
      async remove(id) {
        await wait();
        state.accountPools = state.accountPools.filter((p) => p.id !== id);
        state.executorBindings = state.executorBindings.filter(
          (b) => !(b.target.kind === "account_pool" && b.target.poolId === id),
        );
        emit({ type: "pools.updated", pools: clone(state.accountPools) });
        emit({ type: "bindings.updated", bindings: clone(state.executorBindings) });
      },
      async probe(id) {
        await wait();
        const pool = state.accountPools.find((p) => p.id === id);
        if (!pool) throw new HostRequestError(404, "not_found", "Pool not found");
        emit({ type: "pools.updated", pools: clone(state.accountPools) });
        return clone(pool);
      },
      async clearCooldown(id, memberId) {
        await wait();
        const idx = state.accountPools.findIndex((p) => p.id === id);
        const cur = state.accountPools[idx];
        if (!cur) throw new HostRequestError(404, "not_found", "Pool not found");
        const nextHealth = { ...(cur.health ?? {}) };
        delete nextHealth[memberId];
        const updated: AccountPool = { ...cur, health: nextHealth, updatedAt: Date.now() };
        state.accountPools[idx] = updated;
        emit({ type: "pools.updated", pools: clone(state.accountPools) });
        return clone(updated);
      },
    },
    agentAuth: {
      async start(input) {
        await wait();
        const now = Date.now();
        const isApiKey = input.methodId.includes("api_key") || input.methodId.includes("apikey");
        const isDevice = input.methodId.includes("device");
        const isPty =
          input.methodId.includes("pty") || (input.methodId.includes("oauth") && input.executor === "claude");
        const session: AuthSessionView = {
          id: uid("auth"),
          executor: input.executor,
          profileId: input.profileId ?? null,
          methodId: input.methodId,
          channel: isApiKey
            ? "api_key"
            : isDevice
              ? input.methodId === "copilot_device_code" || input.methodId === "pi_device_code"
                ? "cli_device_code"
                : "protocol_device_code"
              : isPty
                ? "auth_pty"
                : "protocol_oauth",
          state: isApiKey
            ? "succeeded"
            : isDevice
              ? "awaiting_device_code"
              : isPty
                ? "awaiting_terminal"
                : "awaiting_browser",
          browserUrl: isApiKey ? null : "https://auth.example.invalid/authorize",
          deviceCode: isDevice
            ? {
                verificationUrl: "https://auth.example.invalid/device",
                userCode: "RMUL-4092",
                expiresAt: now + 10 * 60_000,
              }
            : null,
          detectedAssist: isPty
            ? {
                url: "https://auth.example.invalid/oauth/start?redirect_uri=http://127.0.0.1:1455/callback",
                code: "RMUL-4092",
                expectsLoopbackCallback: true,
              }
            : null,
          account: isApiKey
            ? {
                id: `${input.executor}-api-key`,
                provider: input.provider ?? input.inputs?.provider ?? input.executor,
                source: "host_vault",
                authKind: input.inputs?.baseUrl ? "custom_gateway" : "api_key",
                status: "active",
                email: null,
                displayName: input.vaultLabel ?? `${input.executor} API Key`,
                orgOrWorkspace: null,
                plan: null,
                endpoint: input.inputs?.baseUrl ?? null,
                expiresAt: null,
                rateLimits: null,
                isActive: true,
              }
            : null,
          modelCount: isApiKey ? 3 : null,
          warning: null,
          error: null,
          createdAt: now,
          updatedAt: now,
        };
        authSessions.set(session.id, session);
        return clone(session);
      },
      async get(id) {
        await wait();
        const s = authSessions.get(id);
        if (!s) throw new HostRequestError(404, "not_found", "找不到登录会话");
        return clone(s);
      },
      async *events(id, signal) {
        const s = authSessions.get(id);
        if (!s) return;
        const ev: AuthSessionEvent = { type: "auth.state", session: clone(s) };
        yield ev;
        if (s.channel === "auth_pty") {
          yield {
            type: "auth.pty.data",
            data: "Opening browser login...\r\nhttps://auth.example.invalid/oauth/start\r\n(Synthetic Auth PTY)\r\n",
          };
        }
        // Pending sessions stay subscribed just like a live Host. EOF indicates a lost stream.
        if (!["succeeded", "failed", "cancelled", "expired"].includes(s.state)) {
          yield* drain<AuthSessionEvent>({ queue: [], wake: null, closed: false }, signal);
        }
      },
      async input() {},
      async resize() {},
      async callbackRelay() {
        await wait();
        return { status: 200, ok: true };
      },
      async cancel(id) {
        await wait();
        const s = authSessions.get(id);
        if (!s) throw new HostRequestError(404, "not_found", "找不到登录会话");
        const cancelled: AuthSessionView = { ...s, state: "cancelled", updatedAt: Date.now() };
        authSessions.set(id, cancelled);
        return clone(cancelled);
      },
      async switchAccount(executor) {
        await wait();
        const found = state.executors.find((e) => e.id === executor);
        return found ? { ok: true, executor: clone(found) } : { ok: true };
      },
      async logout(executor) {
        await wait();
        const found = state.executors.find((e) => e.id === executor);
        return found ? { ok: true, executor: clone(found) } : { ok: true };
      },
    },
    async refreshExecutor(executor) {
      await wait();
      emit({ type: "executors.updated", executors: clone(state.executors) });
      return clone(state.executors.find((entry) => entry.id === executor) ?? null);
    },
    async listNativeSessions(workspaceId, executorOrOpts) {
      await wait();
      const opts = typeof executorOrOpts === "string" ? { executor: executorOrOpts } : (executorOrOpts ?? {});
      const linkedKeys = new Set<string>();
      for (const a of state.agents) {
        if (a.nativeRef) linkedKeys.add(`${a.nativeRef.executor}:${a.nativeRef.nativeId}`);
      }
      const matched = state.nativeSessions
        .filter((ns) => opts.scope === "all" || ns.workspaceId === workspaceId)
        .filter((ns) => !opts.executor || ns.executor === opts.executor)
        .filter((ns) => !opts.unimported || !linkedKeys.has(`${ns.executor}:${ns.nativeId}`))
        .map((ns) => ({
          executor: ns.executor,
          nativeId: ns.nativeId,
          title: ns.title,
          cwd: ns.cwd,
          updatedAt: ns.updatedAt,
          turnCount: ns.turns.length,
          preview: ns.preview,
        }));
      if (matched.length > 0) return matched.slice(0, opts.limit ?? 80);
      if (opts.executor) return [];
      return [
        {
          executor: "codex",
          nativeId: "native-demo-1",
          title: "重构设置页与认证向导（本机 CLI 会话）",
          cwd: "/Users/demo/dev/ramulus",
          updatedAt: Date.now() - 18 * 60_000,
          turnCount: 14,
          preview: "已补齐 15 个 Agent 声明式注册表与统一登录向导。",
        },
      ];
    },
    dispose() {
      disposed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const o of observers) {
        o.closed = true;
        o.wake?.();
      }
      for (const t of terminals.values()) {
        for (const channel of t.channels) {
          channel.closed = true;
          channel.wake?.();
        }
      }
    },
    async snapshot(): Promise<Snapshot> {
      await wait();
      return clone({
        seq,
        host: state.host,
        executors: state.executors,
        projects: state.projects,
        workspaces: state.workspaces,
        agents: state.agents,
        library: state.library,
        librarySettings: clone(state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS),
        schedules: state.schedules,
        runs: state.runs,
        notifications: state.notifications,
        userPreferences,
        autoResumeSettings: clone(autoResumeSettings),
        worktreeDiscoverySettings: clone(worktreeDiscoverySettings),
        permissionSettings: clone(permissionSettings),
        assignments: state.assignments,
        reports: state.reports,
        crossQuestions: state.crossQuestions,
        worktreeOps: state.worktreeOps,
        peerHosts: state.peerHosts,
        terminals: [...terminals.values()].map((t) => clone(t.info)),
        browserSessions: state.browserSessions,
        computerSessions: state.computerSessions,
        computerSettings: state.computerSettings,
        companionDefaults: clone(state.companionDefaults),
        companions: state.companions.map((p) => toCompanionSummary(p)),
        primaryCompanionId: state.primaryCompanionId,
        vaultCredentials: state.vaultCredentials,
        agentProfiles: state.agentProfiles,
        executorBindings: state.executorBindings,
        accountPools: state.accountPools,
        specs: fixtureSpecs.specs,
      });
    },
    specs: fixtureSpecs.client,
    history: fixtureHistoryClient,
    companion: {
      async list(): Promise<CompanionSummary[]> {
        await wait(20);
        return clone(state.companions.map((p) => toCompanionSummary(p)));
      },
      async defaults(): Promise<HostCompanionDefaults> {
        await wait(20);
        return clone(state.companionDefaults);
      },
      async get(companionId: string): Promise<CompanionInstanceConfig> {
        await wait(20);
        const found = state.companions.find((p) => p.companionId === companionId);
        if (!found) throw new HostRequestError(404, "not_found", `Companion not found: ${companionId}`);
        return clone(found);
      },
      async messages(companionId: string, query) {
        await wait(20);
        let list = [...(state.companionMessages[companionId] ?? [])].sort((a, b) => a.seq - b.seq);
        if (query?.matterId) list = list.filter((m) => m.matterId === query.matterId);
        const limit = query?.limit ?? 50;
        let hasMore = false;
        let hasNewer = false;
        const beforeSeq = query?.beforeSeq;
        const afterSeq = query?.afterSeq;
        if (beforeSeq !== undefined) {
          const older = list.filter((m) => m.seq < beforeSeq);
          hasMore = older.length > limit;
          list = older.slice(-limit);
          hasNewer = true;
        } else if (afterSeq !== undefined) {
          const newer = list.filter((m) => m.seq > afterSeq);
          hasNewer = newer.length > limit;
          list = newer.slice(0, limit);
          hasMore = true;
        } else {
          hasMore = list.length > limit;
          list = list.slice(-limit);
        }
        return clone({
          messages: list,
          hasMore,
          hasNewer,
          oldestSeq: list[0]?.seq ?? null,
          newestSeq: list[list.length - 1]?.seq ?? null,
        });
      },
      async uploadAttachment(_companionId: string, payload) {
        await wait(20);
        const size = payload.data instanceof Blob ? payload.data.size : payload.data.byteLength;
        return {
          id: `att_companion_${Math.random().toString(36).slice(2, 10)}`,
          kind: payload.kind,
          name: payload.name,
          mime: payload.mime,
          size,
          sha256: payload.sha256 ?? "0".repeat(64),
          width: payload.width ?? null,
          height: payload.height ?? null,
          lqip: payload.lqip ?? null,
        };
      },
      async artifacts(companionId: string, opts) {
        await wait(20);
        const list = (state.companionMessages[companionId] ?? []).flatMap((m) => m.artifacts ?? []);
        return clone(
          list.filter(
            (a) => (!opts?.turnId || a.turnId === opts.turnId) && (!opts?.messageId || a.messageId === opts.messageId),
          ),
        );
      },
      async permissions(_companionId: string) {
        await wait(20);
        return [];
      },
      async artifact(_companionId: string, artifactId: string): Promise<Blob> {
        await wait(20);
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320" viewBox="0 0 640 320"><rect width="640" height="320" rx="22" fill="#2f6b55"/><rect x="24" y="24" width="592" height="272" rx="14" fill="#fcfcf9" fill-opacity="0.94"/><text x="48" y="84" font-family="system-ui,sans-serif" font-size="22" font-weight="600" fill="#1e2420">Companion Artifact · ${artifactId}</text><text x="48" y="122" font-family="system-ui,sans-serif" font-size="14" fill="#4f5953">Synthetic SVG preview served via Fixture CompanionClient</text></svg>`;
        return new Blob([svg], { type: "image/svg+xml" });
      },
      async uploadAvatar(
        _companionId: string,
        payload: CompanionAvatarUploadPayload,
      ): Promise<CompanionAvatarImportResponse> {
        await wait(20);
        const { unzipSync } = await import("fflate");
        if ("pack" in payload) {
          const bytes = payload.pack instanceof Blob ? new Uint8Array(await payload.pack.arrayBuffer()) : payload.pack;
          const unpacked = unzipSync(bytes);
          const mBytes = unpacked["manifest.json"];
          if (!mBytes) throw new HostRequestError(400, "invalid_input", "Missing manifest.json");
          const rawManifest = JSON.parse(new TextDecoder().decode(mBytes));
          const manifest = CompanionAvatarPackManifest.parse(rawManifest);
          if (rawManifest.frameMode === undefined) manifest.crop.mask ??= DEFAULT_COMPANION_AVATAR_STYLE;
          if (manifest.kind === "parametric" && manifest.parametric) {
            return {
              kind: "parametric",
              parametric: manifest.parametric,
              ...(manifest.label ? { label: manifest.label } : {}),
            };
          }
          const assetId = `pav_fx_${Date.now().toString(36)}`;
          const slots: string[] = [];
          let hasThumb = false;
          for (const [slot, rel] of Object.entries(manifest.files)) {
            const raw = unpacked[rel] ?? unpacked[rel.split("/").pop() ?? rel];
            if (!raw) continue;
            const mime = rel.endsWith(".svg")
              ? "image/svg+xml"
              : rel.endsWith(".webp")
                ? "image/webp"
                : rel.endsWith(".gif")
                  ? "image/gif"
                  : rel.endsWith(".jpg") || rel.endsWith(".jpeg")
                    ? "image/jpeg"
                    : "image/png";
            fixtureAvatarBlobs.set(`${assetId}:${slot}`, new Blob([new Uint8Array(raw)], { type: mime }));
            if (slot === "thumb") hasThumb = true;
            else slots.push(slot);
          }
          return {
            kind: "custom",
            customAvatar: CompanionCustomAvatar.parse({
              assetId,
              rev: Date.now().toString(36),
              kind: manifest.kind,
              ...(manifest.label ? { label: manifest.label } : {}),
              slots,
              hasThumb,
              dominantGlow: manifest.dominantGlow,
              frameMode: manifest.frameMode,
              crop: manifest.crop,
              motionStyle: manifest.motionStyle,
              showEffects: manifest.showEffects,
              allowAccessories: manifest.allowAccessories,
              ...(manifest.spriteSheet ? { spriteSheet: manifest.spriteSheet } : {}),
              ...(manifest.pivots ? { pivots: manifest.pivots } : {}),
              ...(manifest.patLines ? { patLines: manifest.patLines } : {}),
            }),
          };
        }
        const assetId = `pav_fx_${Date.now().toString(36)}`;
        const slots: string[] = [];
        let hasThumb = false;
        if (payload.sourceAssetId) {
          const source = state.companions.find((c) => c.companionId === _companionId)?.appearance.customAvatar;
          const blob = fixtureAvatarBlobs.get(`${payload.sourceAssetId}:idle`);
          if (!blob || source?.assetId !== payload.sourceAssetId)
            throw new HostRequestError(409, "conflict", "Companion portrait changed");
          fixtureAvatarBlobs.set(`${assetId}:idle`, blob);
          slots.push("idle");
        }
        for (const [slot, item] of Object.entries(payload.files)) {
          const blob =
            item.data instanceof Blob
              ? item.data
              : new Blob([new Uint8Array(item.data)], { type: item.mime || "image/png" });
          fixtureAvatarBlobs.set(`${assetId}:${slot}`, blob);
          if (slot === "thumb") hasThumb = true;
          else slots.push(slot);
        }
        return {
          kind: "custom",
          customAvatar: CompanionCustomAvatar.parse({
            assetId,
            rev: Date.now().toString(36),
            kind: payload.kind,
            ...(payload.label ? { label: payload.label } : {}),
            slots,
            hasThumb,
            dominantGlow: payload.dominantGlow ?? null,
            frameMode: payload.frameMode ?? "cutout",
            crop: {
              ...(!payload.frameMode ? { mask: DEFAULT_COMPANION_AVATAR_STYLE } : {}),
              ...payload.crop,
            },
            motionStyle: payload.motionStyle ?? "poised",
            showEffects: payload.showEffects ?? true,
            allowAccessories: payload.allowAccessories ?? false,
            ...(payload.spriteSheet ? { spriteSheet: payload.spriteSheet } : {}),
            ...(payload.pivots ? { pivots: payload.pivots } : {}),
            ...(payload.patLines ? { patLines: payload.patLines } : {}),
          }),
        };
      },
      async avatarAsset(_companionId: string, assetId: string, slot: string): Promise<Blob> {
        await wait(10);
        const found = fixtureAvatarBlobs.get(`${assetId}:${slot}`);
        if (!found) throw new HostRequestError(404, "not_found", `Fixture avatar slot missing: ${assetId}/${slot}`);
        return found;
      },
      async exportAvatar(companionId: string): Promise<{ blob: Blob; filename: string }> {
        await wait(20);
        const { zipSync } = await import("fflate");
        const companion = state.companions.find((p) => p.companionId === companionId) ?? state.companions[0];
        const manifest = CompanionAvatarPackManifest.parse({
          version: 1,
          kind: "parametric",
          label: companion?.persona.name ?? "Companion",
          parametric: {
            speciesId: companion?.appearance.speciesId ?? "ramulus",
            colorwayId: companion?.appearance.colorwayId ?? "alabaster",
            accessoryId: companion?.appearance.accessoryId ?? "none",
            ...(companion?.appearance.accessoryIds ? { accessoryIds: companion.appearance.accessoryIds } : {}),
            customCoatColor: companion?.appearance.customCoatColor ?? null,
            customAccentColor: companion?.appearance.customAccentColor ?? null,
            customEyeColor: companion?.appearance.customEyeColor ?? null,
            frameStyle: companion?.appearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE,
            eyeStyle: companion?.appearance.eyeStyle ?? "default",
            motionStyle: companion?.appearance.motionStyle ?? "poised",
          },
        });
        const bytes = zipSync({ "manifest.json": new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
        return {
          blob: new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
          filename: `${companion?.slug ?? "companion"}-look.rmcompanion`,
        };
      },
      async turns(companionId: string, opts) {
        await wait(20);
        const limit = opts && !(opts instanceof AbortSignal) && opts.limit ? opts.limit : 40;
        return clone((state.companionTurns[companionId] ?? []).slice(0, limit));
      },
      async turnTrace(companionId: string, turnId: string, opts) {
        await wait(20);
        const baseTs = Date.now() - 4800;
        const allEntries: Record<string, unknown>[] = [
          { ts: baseTs, type: "turn.queued", turnId, companionId },
          { ts: baseTs + 150, type: "reasoning.delta", key: "r1", delta: "先确认工作区最近一次变更与 " },
          { ts: baseTs + 260, type: "reasoning.delta", key: "r1", delta: "Tablet E2E 超时日志，再总结结论。" },
          {
            ts: baseTs + 320,
            type: "reasoning.done",
            key: "r1",
            text: "先确认工作区最近一次变更与 Tablet E2E 超时日志，再总结结论。",
          },
          {
            ts: baseTs + 450,
            type: "tool.started",
            callId: "call-1",
            toolKind: "read",
            title: "Read DESIGN.md",
            input: { path: "DESIGN.md" },
          },
          {
            ts: baseTs + 780,
            type: "tool.done",
            callId: "call-1",
            toolKind: "read",
            title: "Read DESIGN.md",
            status: "completed",
            exitCode: 0,
            output: "# Ramulus product design\nGenerous concentric geometry & four-tier translucency…",
          },
          {
            ts: baseTs + 920,
            type: "tool.started",
            callId: "call-2",
            toolKind: "bash",
            title: "git status --short",
            input: { command: "git status --short" },
          },
          {
            ts: baseTs + 1340,
            type: "tool.done",
            callId: "call-2",
            toolKind: "bash",
            title: "git status --short",
            status: "completed",
            exitCode: 0,
            output:
              "M packages/workbench-ui/src/companion/CompanionStream.tsx\nM packages/workbench-ui/src/companion/CompanionPanel.tsx",
          },
          { ts: baseTs + 1650, type: "text.delta", key: "t1", delta: "已完成巡检：" },
          { ts: baseTs + 1820, type: "text.delta", key: "t1", delta: "工作区状态清晰，建议优先修复超时重试。" },
          {
            ts: baseTs + 1900,
            type: "text.done",
            key: "t1",
            text: "已完成巡检：工作区状态清晰，建议优先修复超时重试。",
          },
          { ts: baseTs + 2050, type: "usage", inputTokens: 1840, outputTokens: 286, costUsd: 0.0042 },
          { ts: baseTs + 2100, type: "turn.done", status: "completed", message: null },
        ];
        const filter = opts?.filter?.trim().toLowerCase();
        const filtered = filter
          ? allEntries.filter((e) => JSON.stringify(e).toLowerCase().includes(filter))
          : allEntries;
        const offset = opts?.offset ?? 0;
        const limit = opts?.limit ?? 50;
        const page = filtered.slice(offset, offset + limit);
        return {
          turnId,
          entries: page,
          total: filtered.length,
          hasMore: offset + page.length < filtered.length,
        };
      },
      async turnContext(companionId: string) {
        await wait(20);
        const companion = state.companions.find((p) => p.companionId === companionId);
        return {
          companionId,
          turnId: state.companionTurns[companionId]?.[0]?.turnId ?? "pt-ctx",
          role: "main",
          workspacePath: companion?.workspacePath ?? "~/.ramulus/companions/ramulus",
          runtimeRevision: companion?.runtimeRevision ?? null,
          memoryRevision: companion?.memoryRevision ?? null,
        };
      },
      async publishReceipt() {
        await wait(10);
        return null;
      },
      async workers(companionId: string, opts) {
        await wait(20);
        let list = state.companionWorkers[companionId] ?? [];
        if (opts && !(opts instanceof AbortSignal) && opts.matterId) {
          list = list.filter((w) => w.matterId === opts.matterId);
        }
        return clone(list);
      },
      async matters(companionId: string) {
        await wait(20);
        return clone(state.companionMatters[companionId] ?? []);
      },
      async delegations(companionId: string) {
        await wait(20);
        return clone(state.companionDelegations[companionId] ?? []);
      },
      async delegationTargets() {
        await wait(20);
        const localTargets = state.companions.map((p) => ({
          hostId: p.hostId,
          hostName: state.host.name,
          dataEpoch: p.dataEpoch,
          companionId: p.companionId,
          slug: p.slug,
          name: p.persona.name,
          isPrimary: p.isPrimary,
          status: p.status,
          local: true,
          transportMode: "local" as const,
          transportModes: ["local" as const],
          eligible: p.status === "active",
          ineligibleReason: p.status === "active" ? null : `Companion status: ${p.status}`,
        }));
        const remoteTargets = state.remoteCompanions.map((r) => ({
          hostId: r.summary.hostId,
          hostName: r.hostName,
          dataEpoch: r.summary.dataEpoch,
          companionId: r.summary.companionId,
          slug: r.summary.slug,
          name: r.summary.name,
          isPrimary: r.summary.isPrimary,
          status: r.summary.status,
          local: false,
          transportMode: r.route,
          transportModes: [r.route],
          eligible: r.eligible,
          ineligibleReason: r.ineligibleReason,
        }));
        return clone([...localTargets, ...remoteTargets]);
      },
      async delegationAttachment(_companionId, _delegationId, name) {
        await wait(15);
        return new Blob([`Fixture delegation attachment: ${name}\n`], { type: "text/plain" });
      },
      async relayDelegationArtifact(_delegationId, name) {
        await wait(15);
        return new Blob([JSON.stringify({ artifact: name, ok: true })], { type: "application/json" });
      },
      async memory(companionId: string, opts): Promise<CompanionMemoryOverview> {
        await wait(20);
        const bucket = state.companionMemory[companionId] ?? { files: [], contents: {} };
        const hotContent = bucket.contents["MEMORY.md"] ?? "";
        const runs = state.companionMemoryRuns[companionId] ?? [];
        const files = opts?.tier ? bucket.files.filter((f) => f.tier === opts.tier) : bucket.files;
        const pendingConflicts = runs
          .filter((r) => r.status === "needs_confirmation")
          .flatMap((r) => r.conflicts.filter((c) => c.status === "pending"));
        const companion = state.companions.find((c) => c.companionId === companionId);
        return clone({
          companionId,
          hotPath: "MEMORY.md",
          hotBytes: new TextEncoder().encode(hotContent).byteLength,
          hotLimitBytes: 4096,
          hotContent,
          hotSecretWarning: null,
          memoryRevision: companion?.memoryRevision ?? null,
          files,
          recentRuns: runs,
          pendingConflicts,
        });
      },
      async memoryFile(companionId: string, path: string): Promise<CompanionMemoryFileContent> {
        await wait(15);
        const bucket = state.companionMemory[companionId] ?? { files: [], contents: {} };
        const content = bucket.contents[path] ?? "";
        const meta = bucket.files.find((f) => f.relPath === path);
        if (meta) {
          meta.accessCount += 1;
          meta.lastAccessedAt = Date.now();
        }
        return clone({
          companionId,
          relPath: path,
          tier: path === "MEMORY.md" ? "hot" : path.startsWith("memory/.archive/") ? "archive" : "warm",
          frontmatter: {
            ...(meta?.title ? { title: meta.title } : {}),
            ...(meta?.updated ? { updated: meta.updated } : {}),
            ...(meta?.pinned ? { pinned: true } : {}),
            ...(meta?.expires ? { expires: meta.expires } : {}),
          },
          content,
          body: content.replace(/^---[\s\S]*?---\s*/, ""),
          sizeBytes: new TextEncoder().encode(content).byteLength,
          accessCount: meta?.accessCount ?? 1,
          lastAccessedAt: meta?.lastAccessedAt ?? Date.now(),
          secretWarning: null,
        });
      },
      async memoryRuns(companionId: string) {
        await wait(20);
        return clone(state.companionMemoryRuns[companionId] ?? []);
      },
      async files(companionId: string, path = ""): Promise<CompanionFilesResult> {
        await wait(20);
        const list = state.companionFiles[companionId] ?? [];
        const clean = path.replace(/^\/+|\/+$/g, "");
        if (!clean) {
          const seenDirs = new Set<string>();
          const entries: FileEntry[] = [];
          for (const f of list) {
            const slash = f.path.indexOf("/");
            if (slash > 0) {
              const dir = f.path.slice(0, slash);
              if (!seenDirs.has(dir)) {
                seenDirs.add(dir);
                entries.push({ name: dir, path: dir, kind: "dir", size: 0 });
              }
            } else {
              entries.push({ name: f.path, path: f.path, kind: "file", size: f.size });
            }
          }
          return { kind: "dir", path: "", entries };
        }
        const exact = list.find((f) => f.path === clean);
        if (exact) {
          return {
            kind: "file",
            path: clean,
            file: { path: clean, size: exact.size, text: exact.text, version: fixtureVersion(exact), truncated: false },
          };
        }
        const prefix = `${clean}/`;
        const entries: FileEntry[] = [];
        for (const f of list) {
          if (!f.path.startsWith(prefix)) continue;
          const rest = f.path.slice(prefix.length);
          if (!rest.includes("/")) {
            entries.push({ name: rest, path: f.path, kind: "file", size: f.size });
          }
        }
        return { kind: "dir", path: clean, entries };
      },
      async capabilities(companionId: string) {
        await wait(20);
        const cap = state.companionCapabilities[companionId];
        if (!cap) throw new HostRequestError(404, "not_found", `Capabilities not found for ${companionId}`);
        return clone(cap);
      },
      async triggers(companionId: string) {
        await wait(20);
        return clone(state.companionTriggers[companionId] ?? []);
      },
      async triggerRuns(companionId: string, opts) {
        await wait(20);
        let list = state.companionTriggerRuns[companionId] ?? [];
        if (opts?.triggerId) list = list.filter((r) => r.triggerId === opts.triggerId);
        if (opts?.limit) list = list.slice(0, opts.limit);
        return clone(list);
      },
      async triggerPreview(companionId: string, triggerId: string, payload) {
        await wait(20);
        const rule = (state.companionTriggers[companionId] ?? []).find((t) => t.triggerId === triggerId);
        if (!rule) throw new HostRequestError(404, "not_found", `Trigger not found: ${triggerId}`);
        const extracted: Record<string, unknown> = {};
        if (payload) {
          for (const f of rule.fields) {
            if (f in payload) extracted[f] = payload[f];
          }
        }
        return {
          triggerId,
          companionId,
          matched: true,
          filterMatched: true,
          extractedPayload: extracted,
          inQuietHours: false,
          wouldOutcome: "accepted" as const,
          grantCap: rule.grantCap,
          untrustedSource: rule.untrustedSource,
          reason: null,
        };
      },
      async notificationRules(companionId: string) {
        await wait(20);
        return clone(state.companionNotificationRules[companionId] ?? []);
      },
      async notificationDeliveries(companionId: string, opts) {
        await wait(20);
        const limit = opts && !(opts instanceof AbortSignal) && opts.limit ? opts.limit : 50;
        return clone((state.companionNotificationDeliveries[companionId] ?? []).slice(0, limit));
      },
    },
    async agentById(agentId): Promise<Agent> {
      await wait();
      const found = state.agents.find((a) => a.id === agentId);
      if (!found) throw new HostRequestError(404, "not_found", "找不到这个 Agent");
      return clone(found);
    },
    async searchConversation(
      agentId: string,
      query: string,
      options?: ConversationSearchOptions,
    ): Promise<ConversationSearchResponse> {
      await wait();
      const found = state.agents.find((a) => a.id === agentId);
      if (!found) throw new HostRequestError(404, "not_found", "找不到这个 Agent");
      const trimmed = query.trim();
      const scope = options?.scope ?? "all";
      const limit = Math.max(1, Math.min(500, options?.limit ?? 200));
      if (!trimmed) {
        return { agentId, query, totalItems: 0, totalOccurrences: 0, hits: [], truncated: false };
      }
      const parsed = parseHistoryQuery(trimmed);
      const needles = parsed.terms.length > 0 ? parsed.terms : [trimmed];
      const segs = extractSegmentsForEntry(
        { summary: buildAgentHistorySummary(found) },
        {
          includeReasoning: scope === "all" || scope === "reasoning",
          includeToolOutput: scope === "all" || scope === "tools",
        },
      );
      const hits: ConversationSearchHit[] = [];
      let totalOccurrences = 0;
      let truncated = false;
      for (const seg of segs) {
        if (!seg.turnId || !seg.itemId || seg.turnIndex == null) continue;
        if (scope === "messages" && seg.field !== "user" && seg.field !== "assistant") continue;
        if (scope === "tools" && seg.field !== "tool" && seg.field !== "diff" && seg.field !== "file") continue;
        if (scope === "errors" && seg.field !== "error") continue;
        if (scope === "reasoning" && seg.field !== "reasoning") continue;
        const ex = extractSnippetWithHighlights(seg.text, needles, 220);
        if (ex.totalMatches <= 0) continue;
        totalOccurrences += ex.totalMatches;
        if (hits.length < limit) {
          hits.push({
            turnId: seg.turnId,
            turnIndex: seg.turnIndex,
            itemId: seg.itemId,
            kind: seg.kind,
            field: seg.field,
            matchCountInItem: ex.totalMatches,
            snippet: ex.text,
            highlights: ex.highlights,
            timestamp: seg.timestamp ?? found.updatedAt,
          });
        } else {
          truncated = true;
        }
      }
      return clone({
        agentId,
        query,
        totalItems: hits.length,
        totalOccurrences,
        hits,
        truncated,
      });
    },
    computer: ((): ComputerClient & {
      startLiveLoop(
        sessionId: string,
        req?: ComputerLiveRunnerStartRequest,
        signal?: AbortSignal,
      ): Promise<ComputerLiveRunnerStatus>;
      stopLiveLoop(sessionId: string, signal?: AbortSignal): Promise<ComputerLiveRunnerStatus>;
      getLiveLoopStatus(sessionId: string, signal?: AbortSignal): Promise<ComputerLiveRunnerStatus>;
      getLiveCredentials(signal?: AbortSignal): Promise<ComputerLiveCredentialsStatus>;
      updateLiveCredentials(
        patch: ComputerLiveCredentialsUpdateRequest,
        signal?: AbortSignal,
      ): Promise<ComputerLiveCredentialsStatus>;
    } => {
      let fixtureClipboardText = "pnpm --filter @ramulus/workbench-ui test";
      let fixtureClipboardImage: string | null = null;
      const fixtureCurtains = new Map<number, boolean>();
      const fixtureFiles = new Map<string, ComputerFileTransferRecord[]>();
      const fixtureAudits = new Map<string, ComputerAuditEvent[]>();
      const fixtureAnnotations = new Map<string, ComputerLiveAnnotation[]>();
      const fixtureLiveLoops = new Map<string, ComputerLiveRunnerStatus>();
      let fixtureLiveCredentials: ComputerLiveCredentialsStatus = {
        preferredProvider: "auto",
        standardFallbackReady: true,
        openai: {
          configured: false,
          primaryMasked: null,
          fallbackConfigured: false,
          fallbackMasked: null,
          baseUrl: null,
          realtimeUrl: null,
          source: "none",
        },
        gemini: {
          configured: false,
          primaryMasked: null,
          source: "none",
        },
        openVlm: {
          configured: false,
          endpointUrl: null,
        },
      };
      const maskSecretKey = (raw: string): string => {
        const trimmed = raw.trim();
        if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`;
        const prefix = trimmed.startsWith("sk-") ? "sk-" : trimmed.slice(0, 3);
        return `${prefix}…${trimmed.slice(-4)}`;
      };
      const idleLiveLoopStatus = (sessionId: string): ComputerLiveRunnerStatus => ({
        sessionId,
        running: false,
        state: "idle",
        requestedProvider: null,
        effectiveProvider: null,
        degradedReason: null,
        model: null,
        activeKeySlot: "none",
        startedAt: null,
        lastFrameSeq: null,
        framesSent: 0,
        audioChunksSent: 0,
        actionsExecuted: 0,
        lastTranscript: null,
        lastError: null,
      });
      const findSess = (id: string) => {
        const s = state.computerSessions.find((x) => x.id === id);
        if (!s) throw new HostRequestError(404, "not_found", `找不到电脑会话 ${id}`);
        return s;
      };
      return {
        async status() {
          await wait(30);
          return {
            ready: true,
            status: "ready",
            version: "2.0.0-fixture",
            message: null,
            connected: true,
            platform: "darwin",
            arch: "arm64",
            encoders: ["videotoolbox", "software"],
            capabilities: { pointerShape: true, backgroundInput: true },
            permissions: { accessibility: true, screenRecording: true },
            activeSessions: state.computerSessions.length,
          };
        },
        async listTargets(opts) {
          await wait(30);
          return clone(
            state.computerTargets.filter(
              (t) =>
                (!opts?.app || t.appName === opts.app) &&
                (opts?.displayId === undefined || t.displayId === opts.displayId),
            ),
          );
        },
        displays: {
          async windows(displayId) {
            await wait(20);
            return state.computerTargets
              .filter((t) => t.kind === "window" && t.displayId === displayId && t.pid && t.windowId)
              .map((t) => ({
                pid: t.pid ?? 0,
                windowId: t.windowId ?? 0,
                appName: t.appName ?? t.label,
                title: t.label,
                displayId: t.displayId ?? displayId,
                bounds: clone(t.bounds),
              }));
          },
          async moveWindow(displayId, input) {
            await wait(25);
            const tgt = state.computerTargets.find((t) => t.windowId === input.windowId && t.pid === input.pid);
            if (tgt) {
              tgt.displayId = displayId;
              tgt.geometryEpoch += 1;
            }
            return {
              ok: true,
              displayId,
              pid: input.pid,
              windowId: input.windowId,
              bounds: tgt ? clone(tgt.bounds) : { x: 0, y: 0, width: 1200, height: 800 },
            };
          },
          async launch(displayId, input) {
            await wait(40);
            const launched = input.app?.trim() || input.url?.trim() || "App";
            const windowId = 7000 + state.computerTargets.length;
            const pid = 4200 + state.computerTargets.length;
            state.computerTargets.push({
              id: `window:${windowId}`,
              kind: "window",
              label: launched,
              detail: `${launched} · Display ${displayId}`,
              appName: input.app?.trim() || "Browser",
              pid,
              windowId,
              displayId,
              bounds: { x: 2040, y: 40, width: 1280, height: 820 },
              spaceId: null,
              onCurrentSpace: false,
              backgroundCapable: true,
              geometryEpoch: 1,
            });
            return { displayId, launched, pid, windowId, movedToDisplay: true };
          },
          async setCurtain(displayId, active) {
            await wait(25);
            fixtureCurtains.set(displayId, active);
            for (const sess of state.computerSessions) {
              if (sess.target.displayId === displayId) {
                sess.curtainActive = active;
                emit({ type: "computer.session.upserted", session: clone(sess) });
              }
            }
            return { displayId, active, supported: true };
          },
        },
        async listSessions() {
          await wait(20);
          return clone(state.computerSessions);
        },
        async getSession(sessionId) {
          await wait(20);
          return clone(findSess(sessionId));
        },
        async openSession(targetId, opts = {}) {
          await wait(40);
          const target = state.computerTargets.find((candidate) => candidate.id === targetId);
          if (!target) throw new HostRequestError(404, "target_lost", `Target ${targetId} not found`);
          const nowTs = Date.now();
          const sess = {
            id: uid("cs"),
            targetId: target.id,
            target: clone(target),
            workspaceId: opts.workspaceId ?? null,
            agentId: opts.agentId ?? null,
            state: "observing" as const,
            controller: { kind: "none" as const, actorId: null, leaseId: null, expiresAt: null },
            transport: "local_ws" as const,
            qualityPreset: opts.qualityPreset ?? "auto",
            ...(opts.mode ? { mode: opts.mode } : {}),
            ...(opts.liveSubMode ? { liveSubMode: opts.liveSubMode } : {}),
            recordingPath: null,
            handoff: null,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          state.computerSessions.push(sess);
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async closeSession(sessionId) {
          await wait(20);
          if (sessionId === "all") {
            const ids = state.computerSessions.map((s) => s.id);
            state.computerSessions = [];
            for (const id of ids) emit({ type: "computer.session.removed", sessionId: id });
            return;
          }
          removeComputerSession(sessionId);
        },
        async updateSession(sessionId, patch) {
          await wait(20);
          const sess = findSess(sessionId);
          if (patch.workspaceId !== undefined) sess.workspaceId = patch.workspaceId;
          if (patch.name !== undefined) sess.name = patch.name;
          if (patch.customTitle !== undefined) sess.customTitle = patch.customTitle;
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async resumeSession(sessionId) {
          await wait(20);
          const sess = findSess(sessionId);
          sess.preempted = false;
          sess.preemptReason = null;
          if (sess.state === "stopped") sess.state = "observing";
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async renewLease(sessionId, leaseId) {
          const sess = findSess(sessionId);
          const expiresAt = Date.now() + 600_000;
          if (sess.controller.leaseId === leaseId) sess.controller = { ...sess.controller, expiresAt };
          return {
            id: leaseId,
            sessionId,
            holderKind: "human" as const,
            holderId: "operator",
            expiresAt,
          };
        },
        async cancelHandoff(sessionId) {
          await wait(20);
          const sess = findSess(sessionId);
          sess.handoff = null;
          sess.state = "observing";
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async takeControl(sessionId, _signal, options) {
          await wait(30);
          const sess = findSess(sessionId);
          const nowTs = Date.now();
          const lease = {
            id: uid("lease"),
            sessionId,
            holderKind: "human" as const,
            holderId: "operator",
            expiresAt: nowTs + 600_000,
          };
          sess.state = "human_control";
          sess.controller = {
            kind: "human",
            actorId: "operator",
            leaseId: lease.id,
            expiresAt: lease.expiresAt,
            ...(options?.liveGesture && { liveGesture: true }),
          };
          if (sess.handoff && sess.handoff.status === "waiting") {
            sess.handoff = { ...sess.handoff, status: "human_taking_over" };
          }
          sess.updatedAt = nowTs;
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return lease;
        },
        async releaseControl(sessionId, leaseId) {
          await wait(20);
          const sess = findSess(sessionId);
          if (sess.controller.leaseId === leaseId) {
            sess.state = "observing";
            sess.controller = { kind: "none", actorId: null, leaseId: null, expiresAt: null };
            sess.updatedAt = Date.now();
            emit({ type: "computer.session.upserted", session: clone(sess) });
          }
        },
        async emergencyStop(sessionId = "all", _reason, _signal, requestId) {
          await wait(20);
          let stoppedCount = 0;
          for (const sess of state.computerSessions) {
            if (sess.state !== "closed" && (sessionId === "all" || sess.id === sessionId)) {
              sess.state = "stopped";
              sess.controller = { kind: "none", actorId: null, leaseId: null, expiresAt: null };
              const prevLoop = fixtureLiveLoops.get(sess.id);
              if (prevLoop?.running) {
                fixtureLiveLoops.set(sess.id, { ...prevLoop, running: false, state: "paused" });
              }
              sess.updatedAt = Date.now();
              emit({ type: "computer.session.upserted", session: clone(sess) });
              stoppedCount += 1;
            }
          }
          return requestId
            ? {
                stoppedCount,
                requestId,
                sessionId,
                state: sessionId === "all" || stoppedCount === 1 ? "stopped" : "unconfirmed",
              }
            : { stoppedCount };
        },
        async inspect(sessionId) {
          await wait(30);
          const sess = findSess(sessionId);
          return {
            sessionId,
            targetId: sess.targetId,
            geometryEpoch: sess.target.geometryEpoch,
            revision: 1,
            appName: sess.target.appName,
            elements: [],
          };
        },
        async act(sessionId, input) {
          await wait(20);
          const sess = findSess(sessionId);
          return { status: "confirmed", geometryEpoch: sess.target.geometryEpoch, effect: input.op };
        },
        async input() {
          return { status: "confirmed" };
        },
        async sendInput() {
          return { status: "confirmed" };
        },
        async batch(sessionId, steps) {
          await wait(30);
          const sess = findSess(sessionId);
          return {
            sessionId,
            completedSteps: steps.length,
            totalSteps: steps.length,
            geometryEpoch: sess.target.geometryEpoch,
          };
        },
        async script(sessionId) {
          await wait(30);
          return { sessionId, ok: true, result: null };
        },
        async wait(sessionId) {
          await wait(30);
          const sess = findSess(sessionId);
          return { matched: true, geometryEpoch: sess.target.geometryEpoch, elapsedMs: 30 };
        },
        async handoff(sessionId, input) {
          await wait(30);
          const sess = findSess(sessionId);
          const handoff = {
            handoffId: uid("h"),
            agentId: sess.agentId ?? "a-scroll",
            reason: input.reason,
            kind: input.kind ?? ("custom" as const),
            status: "waiting" as const,
            requestedAt: Date.now(),
            resolvedAt: null,
            resolutionNote: null,
          };
          sess.state = "handoff_waiting";
          sess.handoff = handoff;
          emit({ type: "computer.handoff.requested", sessionId, handoff: clone(handoff) });
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return handoff;
        },
        async resumeHandoff(sessionId, input = {}) {
          await wait(30);
          const sess = findSess(sessionId);
          if (sess.handoff) {
            sess.handoff = {
              ...sess.handoff,
              status: "resumed",
              resolvedAt: Date.now(),
              resolutionNote: input.note ?? null,
            };
          }
          sess.state = "agent_acting";
          sess.controller = { kind: "agent", actorId: sess.agentId ?? "a-scroll", leaseId: null, expiresAt: null };
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async recordStart(sessionId) {
          await wait(20);
          const sess = findSess(sessionId);
          sess.recordingPath = `/tmp/ramulus-recording-${sessionId}.mp4`;
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return { sessionId, recording: true, path: sess.recordingPath };
        },
        async recordStop(sessionId) {
          await wait(20);
          const sess = findSess(sessionId);
          const path = sess.recordingPath;
          sess.recordingPath = null;
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return { sessionId, recording: false, path };
        },
        async readClipboard() {
          await wait(20);
          return {
            supported: true,
            text: fixtureClipboardText,
            imageBase64: fixtureClipboardImage,
            imageMime: fixtureClipboardImage ? "image/png" : null,
            concealed: false,
            types: fixtureClipboardImage ? ["text/plain", "image/png"] : ["text/plain"],
          };
        },
        async writeClipboard(_sessionId, payload) {
          await wait(20);
          if (typeof payload === "string") {
            fixtureClipboardText = payload;
            return { supported: true, writtenType: "text", types: ["text/plain"] };
          }
          if (payload.text !== undefined) fixtureClipboardText = payload.text;
          if (payload.imageBase64) {
            fixtureClipboardImage = payload.imageBase64;
            return { supported: true, writtenType: "image", types: ["image/png"] };
          }
          return { supported: true, writtenType: payload.filePath ? "file" : "text", types: ["text/plain"] };
        },
        async uploadFile(sessionId, input) {
          await wait(30);
          findSess(sessionId);
          const rec: ComputerFileTransferRecord = {
            id: uid("cf"),
            name: input.name,
            path: `/tmp/ramulus-transfers/${sessionId}/${input.name}`,
            sizeBytes: Math.floor((input.dataBase64.length * 3) / 4),
            mime: input.mime ?? "application/octet-stream",
            copiedToClipboard: Boolean(input.copyToClipboard),
            createdAt: Date.now(),
          };
          const list = fixtureFiles.get(sessionId) ?? [];
          list.unshift(rec);
          fixtureFiles.set(sessionId, list.slice(0, 20));
          return clone(rec);
        },
        async listFiles(sessionId) {
          await wait(15);
          return clone(fixtureFiles.get(sessionId) ?? []);
        },
        async listAudit(sessionId, opts) {
          await wait(15);
          const sess = findSess(sessionId);
          const existing = fixtureAudits.get(sessionId);
          const list = existing ?? [
            {
              id: uid("ca"),
              sessionId,
              actorKind: "system" as const,
              actorId: "host",
              eventType: "session.open",
              targetId: sess.targetId,
              detail: { label: sess.target.label },
              outcome: "ok" as const,
              createdAt: sess.createdAt,
            },
            {
              id: uid("ca"),
              sessionId,
              actorKind: "agent" as const,
              actorId: sess.agentId ?? "a-scroll",
              eventType: "computer.inspect",
              targetId: sess.targetId,
              detail: { elements: 42 },
              outcome: "ok" as const,
              createdAt: sess.createdAt + 4000,
            },
          ];
          return clone(list.slice(-(opts?.limit ?? 50)));
        },
        async respondApproval(sessionId, input) {
          await wait(25);
          const sess = findSess(sessionId);
          sess.pendingApproval = null;
          if (input.decision === "takeover") {
            sess.state = "human_control";
          }
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async attachBrowser(sessionId, browserSessionId) {
          await wait(25);
          const sess = findSess(sessionId);
          const matched = browserSessionId
            ? state.browserSessions.find((b) => b.id === browserSessionId)
            : state.browserSessions[0];
          if (!matched) throw new HostRequestError(404, "browser_session_not_found", "No Browser session to attach");
          sess.attachedBrowserSessionId = matched.id;
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return {
            computerSessionId: sess.id,
            browserSessionId: matched.id,
            url: matched.url,
            title: matched.title,
            backend: matched.backend,
          };
        },
        async getSettings() {
          await wait(20);
          return clone(state.computerSettings);
        },
        async updateSettings(next) {
          await wait(20);
          state.computerSettings = clone(next);
          if (!next.live.enabled) fixtureLiveLoops.clear();
          emit({ type: "computer.settings.upserted", settings: clone(state.computerSettings) });
          return clone(state.computerSettings);
        },
        async upsertAnnotations(sessionId: string, body: ComputerLiveOverlayUpsertRequest) {
          await wait(15);
          const sess = findSess(sessionId);
          const cur = body.replace ? [] : [...(fixtureAnnotations.get(sessionId) ?? [])];
          const byId = new Map<string, ComputerLiveAnnotation>(cur.map((a) => [a.id, a]));
          for (const ann of body.annotations) byId.set(ann.id, clone(ann));
          const next = [...byId.values()];
          fixtureAnnotations.set(sessionId, next);
          return { ok: true as const, count: next.length, geometryEpoch: sess.target.geometryEpoch };
        },
        async clearAnnotations(sessionId: string, ids?: string[]) {
          await wait(15);
          findSess(sessionId);
          const cur = fixtureAnnotations.get(sessionId) ?? [];
          if (!ids || ids.length === 0) {
            fixtureAnnotations.set(sessionId, []);
            return { ok: true as const, cleared: cur.length };
          }
          const removeSet = new Set(ids);
          const next = cur.filter((a) => !removeSet.has(a.id));
          fixtureAnnotations.set(sessionId, next);
          return { ok: true as const, cleared: cur.length - next.length };
        },
        async transferMode(sessionId: string, req: ComputerLiveModeTransferRequest) {
          await wait(20);
          const sess = findSess(sessionId);
          if (req.targetId && req.targetId !== sess.targetId) {
            const target = state.computerTargets.find((t) => t.id === req.targetId);
            if (!target) throw new HostRequestError(404, "target_lost", "Target unavailable");
            sess.target = clone(target);
            sess.targetId = target.id;
            fixtureLiveLoops.delete(sessionId);
          }
          sess.mode = req.mode;
          if (req.mode === "live") {
            sess.liveSubMode = req.liveSubMode ?? state.computerSettings.live.defaultSubMode ?? "guide";
          } else {
            sess.liveSubMode = undefined;
            const prevLoop = fixtureLiveLoops.get(sessionId);
            if (prevLoop?.running) {
              fixtureLiveLoops.set(sessionId, { ...prevLoop, running: false, state: "idle" });
            }
          }
          sess.preempted = false;
          sess.preemptReason = null;
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async triggerBargeIn(sessionId: string, reason?: string) {
          await wait(10);
          const sess = findSess(sessionId);
          if (reason === "vad_speech_onset") return { ok: true as const, sessionId, paused: false };
          sess.preempted = true;
          sess.preemptReason = reason ?? "voice_barge_in";
          sess.updatedAt = Date.now();
          emit({ type: "computer.session.upserted", session: clone(sess) });
          return { ok: true as const, sessionId, paused: true };
        },
        async getAiVisionFrame(sessionId: string, opts?: { maxEdge?: number }) {
          await wait(15);
          const sess = findSess(sessionId);
          const maxEdge = opts?.maxEdge ?? state.computerSettings.live.aiVisionMaxEdge ?? 1024;
          return {
            frameBase64: "",
            mimeType: "image/jpeg",
            width: Math.min(maxEdge, Math.round(sess.target.bounds.width)),
            height: Math.min(maxEdge, Math.round(sess.target.bounds.height)),
            anchor: {
              frameSeq: 1,
              captureTsUs: Date.now() * 1000,
              geometryEpoch: sess.target.geometryEpoch,
              displayId: sess.target.displayId,
            },
          };
        },
        async getLoopTelemetry(opts?: { sessionId?: string; limit?: number }) {
          await wait(15);
          const all = state.computerLoopTelemetry ?? [];
          const filtered = opts?.sessionId ? all.filter((e) => e.sessionId === opts.sessionId) : all;
          const entries = clone(filtered.slice(-(opts?.limit ?? 50)));
          const totals = entries.map((e) => e.totalStepMs).sort((a, b) => a - b);
          const pct = (q: number) =>
            totals.length === 0
              ? 0
              : (totals[Math.min(totals.length - 1, Math.max(0, Math.ceil(totals.length * q) - 1))] ?? 0);
          const avg = totals.length === 0 ? 0 : totals.reduce((acc, v) => acc + v, 0) / totals.length;
          return {
            entries,
            summary: {
              count: entries.length,
              p50StepMs: pct(0.5),
              p95StepMs: pct(0.95),
              avgStepMs: avg,
            },
          };
        },
        async recordLoopTelemetry(sessionId: string, entry: ComputerLoopTelemetryEntry) {
          await wait(10);
          const normalized = clone({ ...entry, sessionId });
          state.computerLoopTelemetry.push(normalized);
          return { ok: true as const };
        },
        async startLiveLoop(sessionId: string, req?: ComputerLiveRunnerStartRequest) {
          await wait(20);
          findSess(sessionId);
          const requested = req?.provider ?? fixtureLiveCredentials.preferredProvider ?? "auto";
          let effectiveProvider: "standard_agent" | "openai_realtime" | "gemini_live" | "open_vlm" = "standard_agent";
          let degradedReason: string | null = null;
          let model: string | null = req?.model ?? null;
          let activeKeySlot: "primary" | "fallback" | "none" = "none";

          if ((requested === "openai_realtime" || requested === "auto") && fixtureLiveCredentials.openai.configured) {
            effectiveProvider = "openai_realtime";
            model = model ?? "gpt-realtime";
            activeKeySlot = fixtureLiveCredentials.openai.primaryMasked ? "primary" : "fallback";
          } else if (
            (requested === "gemini_live" || requested === "auto") &&
            fixtureLiveCredentials.gemini.configured
          ) {
            effectiveProvider = "gemini_live";
            model = model ?? "gemini-2.5-flash-native-audio-preview";
            activeKeySlot = "primary";
          } else if ((requested === "open_vlm" || requested === "auto") && fixtureLiveCredentials.openVlm.configured) {
            effectiveProvider = "open_vlm";
            model = model ?? "open-vlm";
            activeKeySlot = "none";
          } else {
            effectiveProvider = "standard_agent";
            degradedReason = requested === "standard_agent" ? null : "no_realtime_key_configured";
          }

          const next: ComputerLiveRunnerStatus = {
            sessionId,
            liveRunId: uid("live"),
            running: true,
            state: "listening",
            requestedProvider: requested,
            effectiveProvider,
            degradedReason,
            model,
            activeKeySlot,
            startedAt: Date.now(),
            lastFrameSeq: effectiveProvider === "standard_agent" ? null : 1,
            framesCaptured: effectiveProvider === "standard_agent" ? 0 : 1,
            framesSent: effectiveProvider === "standard_agent" ? 0 : 1,
            instructionsSent: 0,
            audioChunksSent: 0,
            actionsExecuted: 0,
            lastTranscript: null,
            lastError: null,
          };
          fixtureLiveLoops.set(sessionId, next);
          return clone(next);
        },
        async stopLiveLoop(sessionId: string) {
          await wait(15);
          findSess(sessionId);
          const prev = fixtureLiveLoops.get(sessionId) ?? idleLiveLoopStatus(sessionId);
          const next: ComputerLiveRunnerStatus = {
            ...prev,
            running: false,
            state: "idle",
          };
          fixtureLiveLoops.set(sessionId, next);
          return clone(next);
        },
        async getLiveLoopStatus(sessionId: string) {
          await wait(10);
          findSess(sessionId);
          return clone(fixtureLiveLoops.get(sessionId) ?? idleLiveLoopStatus(sessionId));
        },
        async getLiveCredentials() {
          await wait(10);
          return clone(fixtureLiveCredentials);
        },
        async updateLiveCredentials(patch: ComputerLiveCredentialsUpdateRequest) {
          await wait(20);
          const next = clone(fixtureLiveCredentials);
          if (patch.preferredProvider !== undefined) {
            next.preferredProvider = patch.preferredProvider;
          }
          if (patch.openaiPrimaryKey !== undefined) {
            const val = patch.openaiPrimaryKey?.trim() || "";
            next.openai.primaryMasked = val ? maskSecretKey(val) : null;
          }
          if (patch.openaiFallbackKey !== undefined) {
            const val = patch.openaiFallbackKey?.trim() || "";
            next.openai.fallbackMasked = val ? maskSecretKey(val) : null;
            next.openai.fallbackConfigured = Boolean(val);
          }
          if (patch.openaiBaseUrl !== undefined) {
            next.openai.baseUrl = patch.openaiBaseUrl?.trim() || null;
          }
          if (patch.openaiRealtimeUrl !== undefined) {
            next.openai.realtimeUrl = patch.openaiRealtimeUrl?.trim() || null;
          }
          next.openai.configured = Boolean(next.openai.primaryMasked || next.openai.fallbackMasked);
          next.openai.source = next.openai.configured ? "vault" : "none";

          if (patch.geminiApiKey !== undefined) {
            const val = patch.geminiApiKey?.trim() || "";
            next.gemini.primaryMasked = val ? maskSecretKey(val) : null;
            next.gemini.configured = Boolean(val);
            next.gemini.source = val ? "vault" : "none";
          }

          if (patch.openVlmEndpointUrl !== undefined) {
            const val = patch.openVlmEndpointUrl?.trim() || "";
            next.openVlm.endpointUrl = val || null;
            next.openVlm.configured = Boolean(val);
          }

          fixtureLiveCredentials = next;
          return clone(fixtureLiveCredentials);
        },
        connectStream(sessionId, callbacks): ComputerStreamConnection {
          let active = true;
          let poseSeq = 0;
          const timer = setTimeout(() => {
            if (!active) return;
            callbacks.onTransportChange?.("local_ws");
            callbacks.onControl?.({
              type: "stream.stats",
              fps: 60,
              encodeUs: 2400,
              bitrateBps: 6_200_000,
              geometryEpoch: 1,
              droppedFrames: 0,
              idlePaused: false,
            });
            // In real browsers, paint a crisp synthetic remote macOS desktop frame so preview & visual QA show live pixels.
            if (typeof document !== "undefined" && typeof HTMLCanvasElement !== "undefined") {
              try {
                const c = document.createElement("canvas");
                c.width = 1440;
                c.height = 900;
                const ctx = c.getContext?.("2d");
                if (ctx && typeof c.toBlob === "function") {
                  const g = ctx.createLinearGradient(0, 0, 1440, 900);
                  g.addColorStop(0, "#1c2724");
                  g.addColorStop(0.55, "#243530");
                  g.addColorStop(1, "#182026");
                  ctx.fillStyle = g;
                  ctx.fillRect(0, 0, 1440, 900);
                  // macOS top menu bar
                  ctx.fillStyle = "rgba(18, 22, 21, 0.78)";
                  ctx.fillRect(0, 0, 1440, 32);
                  ctx.fillStyle = "#e8edea";
                  ctx.font = "600 14px -apple-system, BlinkMacSystemFont, sans-serif";
                  ctx.fillText("Finder   File   Edit   View   Window   Help", 44, 21);
                  ctx.fillText("Thu 02:18", 1340, 21);
                  // Floating editor window
                  ctx.fillStyle = "#171c1b";
                  ctx.beginPath();
                  ctx.roundRect(110, 86, 860, 590, 16);
                  ctx.fill();
                  ctx.strokeStyle = "rgba(255,255,255,0.12)";
                  ctx.lineWidth = 1.5;
                  ctx.stroke();
                  ctx.fillStyle = "#202725";
                  ctx.beginPath();
                  ctx.roundRect(110, 86, 860, 40, [16, 16, 0, 0]);
                  ctx.fill();
                  for (const [idx, col] of ["#ff5f57", "#febc2e", "#28c840"].entries()) {
                    ctx.fillStyle = col;
                    ctx.beginPath();
                    ctx.arc(136 + idx * 20, 106, 6, 0, Math.PI * 2);
                    ctx.fill();
                  }
                  ctx.fillStyle = "#a9b7b1";
                  ctx.font = "500 13px ui-monospace, SFMono-Regular, monospace";
                  ctx.fillText("ramulus / packages / workbench-ui / ComputerStageView.tsx", 215, 111);
                  const lines = [
                    "export function ComputerStageView({ sessionId, surface }: Props) {",
                    "  const roi = computeVisibleRoi(zoomPan.zoom, zoomPan.panX, zoomPan.panY);",
                    "  // WebCodecs zero-buffer decode + 250ms LOSSLESS_REFRESH + ROI crisp zoom",
                    "  return <ComputerCanvas scaleMode={prefs.scaleMode} />;",
                    "}",
                  ];
                  ctx.fillStyle = "#d9e4df";
                  ctx.font = "15px ui-monospace, SFMono-Regular, monospace";
                  for (let i = 0; i < lines.length; i++) {
                    ctx.fillText(lines[i] ?? "", 148, 174 + i * 32);
                  }
                  // Secondary terminal window
                  ctx.fillStyle = "#131716";
                  ctx.beginPath();
                  ctx.roundRect(620, 410, 690, 360, 16);
                  ctx.fill();
                  ctx.strokeStyle = "rgba(95, 180, 145, 0.28)";
                  ctx.stroke();
                  ctx.fillStyle = "#7dd4ad";
                  ctx.font = "14px ui-monospace, SFMono-Regular, monospace";
                  ctx.fillText("$ pnpm --filter @ramulus/workbench-ui test", 652, 468);
                  ctx.fillStyle = "#c8d6d0";
                  ctx.fillText("✓ ComputerDestination · multi-Host Device Deck & Split-Trackpad", 652, 502);
                  ctx.fillText("✓ WebRTC P2P 14ms · 60fps · VideoToolbox HEVC", 652, 534);
                  // Bottom Dock pill
                  ctx.fillStyle = "rgba(255,255,255,0.12)";
                  ctx.beginPath();
                  ctx.roundRect(470, 822, 500, 58, 20);
                  ctx.fill();
                  c.toBlob((blob) => {
                    if (!active || !blob) return;
                    void blob.arrayBuffer().then((ab) => {
                      if (!active) return;
                      const bytes = new Uint8Array(ab);
                      callbacks.onFrame({
                        meta: {
                          version: 1,
                          codec: "png_lossless",
                          flags: 3,
                          frameSeq: 1,
                          geometryEpoch: 1,
                          width: 1440,
                          height: 900,
                          payloadLen: bytes.byteLength,
                          captureTsUs: Date.now() * 1000,
                        },
                        payload: bytes,
                      });
                    });
                  }, "image/png");
                }
              } catch {
                // ignore headless environments without canvas implementation
              }
            }
          }, 20);
          const poseTimer = setInterval(() => {
            if (!active) return;
            poseSeq += 1;
            const angle = ((poseSeq % 120) / 120) * Math.PI * 2;
            callbacks.onPose?.({
              type: "cursor.pose",
              actorId: "a-scroll",
              actorKind: "agent",
              nx: 0.5 + Math.cos(angle) * 0.14,
              ny: 0.5 + Math.sin(angle) * 0.1,
              rotationRad: Math.cos(angle) * 0.12,
              action: "observe",
              label: "Agent",
              seq: poseSeq,
            });
          }, 50);
          timers.add(timer);
          return {
            get transport() {
              return "local_ws" as const;
            },
            async sendControl(env) {
              if (!active) return;
              if (env.type === "cursor.hit_test") {
                const interactiveHit = env.nx > 0.35 && env.nx < 0.65 && env.ny > 0.4 && env.ny < 0.6;
                callbacks.onControl?.({
                  type: "cursor.hit_result",
                  reqId: env.reqId,
                  shape: interactiveHit ? "pointer" : "default",
                  role: interactiveHit ? "AXButton" : "AXGroup",
                  elementRect: interactiveHit ? { nx: 0.45, ny: 0.48, nw: 0.025, nh: 0.025 } : null,
                  interactive: interactiveHit,
                });
              } else if (env.type === "emergency_stop") {
                const sess = state.computerSessions.find((s) => s.id === sessionId);
                if (sess) {
                  sess.state = "stopped";
                  emit({ type: "computer.session.upserted", session: clone(sess) });
                }
              }
            },
            sendPose() {},
            async reconfigure() {},
            async requestIdr() {},
            close() {
              active = false;
              clearTimeout(timer);
              clearInterval(poseTimer);
              callbacks.onClose?.("closed");
            },
          };
        },
      };
    })(),
    async capacity() {
      await wait(40);
      return clone({ ...state.capacity, observedAt: Date.now() });
    },
    async listSkills() {
      await wait(40);
      const padDigest = (tag: string) =>
        `sha256:${tag
          .replace(/[^a-f0-9]/gi, "")
          .padEnd(64, "0")
          .slice(0, 64)}`;
      const workspaceSkills = state.library
        .filter((e) => e.resource.kind === "skill")
        .map((e) => {
          const r = e.resource as Extract<typeof e.resource, { kind: "skill" }>;
          return {
            kind: "skill" as const,
            name: r.name,
            source: "library" as const,
            version: r.version ?? `${e.revision}.0.0`,
            digest: r.digest ?? padDigest(e.id),
            description: r.description,
            domain: "custom" as const,
            entryMarkdown: r.text,
            references: r.references ?? {},
            readOnly: false,
          };
        });
      const byName = new Map<string, SkillPackage>();
      for (const s of state.builtinSkills) byName.set(s.name, s);
      for (const s of workspaceSkills) byName.set(s.name, s);
      return clone([...byName.values()]);
    },
    async getSkill(name: string) {
      const all = (await this.listSkills?.()) ?? [];
      const found = all.find((s) => s.name === name);
      if (!found) throw new HostRequestError(404, "not_found", `Skill not found: ${name}`);
      return found;
    },
    async listProfiles(): Promise<ProfilePackage[]> {
      await wait(40);
      const padDigest = (tag: string) =>
        `sha256:${tag
          .replace(/[^a-f0-9]/gi, "")
          .padEnd(64, "0")
          .slice(0, 64)}`;
      const mkProfile = (opts: {
        name: string;
        category: SuiteCategory;
        archetype: RoleArchetype;
        access: ProfilePackage["access"];
        description: string;
        whenToUse: string;
        starters: Array<{ label: string; prompt: string }>;
        entryMarkdown: string;
        preferHeterogeneousFrom?: string[];
        requiredHostTags?: string[];
        nativeSubagentEligible?: boolean;
      }): ProfilePackage => ({
        kind: "profile",
        name: opts.name,
        source: "builtin",
        category: opts.category,
        whenToUse: opts.whenToUse,
        starters: opts.starters,
        version: "1.0.0",
        digest: padDigest(`builtin-${opts.name}`),
        description: opts.description,
        entryMarkdown: opts.entryMarkdown,
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: opts.access,
        archetype: opts.archetype,
        ...(opts.preferHeterogeneousFrom ? { preferHeterogeneousFrom: opts.preferHeterogeneousFrom } : {}),
        ...(opts.requiredHostTags ? { requiredHostTags: opts.requiredHostTags } : {}),
        nativeSubagentEligible: opts.nativeSubagentEligible ?? true,
        readOnly: true,
      });
      const builtins: ProfilePackage[] = [
        mkProfile({
          name: "coordinator",
          category: "delivery",
          archetype: "planner",
          access: "workspace",
          description:
            "Team lead and orchestrator: breaks complex goals into bounded tasks, delegates across worktrees or peer Hosts, checks reports and gates, and synthesizes deliverables.",
          whenToUse:
            "Multi-step projects, parallel worktree tracks, cross-Host runs, or complex deliverables split across specialist roles.",
          starters: [
            {
              label: "Plan & delegate a project",
              prompt:
                "Break this goal into clear sub-tasks, assign the right specialist roles, track reports, and synthesize the final deliverable.",
            },
            {
              label: "Coordinate parallel tracks",
              prompt:
                "Map the scope, split independent tracks cleanly across worktrees or peers, have an independent reviewer verify the output, and summarize what is ready.",
            },
          ],
          entryMarkdown:
            "# Coordinator Role\n\nDecompose objectives, delegate cleanly across worktrees or peer Hosts, and verify acceptance gates.",
          nativeSubagentEligible: false,
        }),
        mkProfile({
          name: "researcher",
          category: "knowledge",
          archetype: "scout",
          access: "read-only",
          description:
            "Read-only researcher, analyst, and planner: investigates codebases, docs, datasets, and history to return cited findings, trade-offs, action plans, and grounded Specs.",
          whenToUse:
            "Exploring a repository, analyzing logs or tables, comparing design options, explaining complex topics, or drafting and revising Specs under a Planning Boundary.",
          starters: [
            {
              label: "Investigate & map context",
              prompt:
                "Explore the relevant files, data, or conversation history read-only, cite exact sources, and separate verified facts from open questions.",
            },
            {
              label: "Plan options & trade-offs",
              prompt:
                "Analyze constraints read-only, compare 2–3 viable approaches with trade-offs and risks, and outline a clear action plan or grounded Spec.",
            },
          ],
          entryMarkdown:
            "# Researcher Role\n\nInvestigate thoroughly, plan clearly, and cite primary sources without modifying application files.",
        }),
        mkProfile({
          name: "builder",
          category: "delivery",
          archetype: "builder",
          access: "workspace",
          description:
            "Scoped builder and executor: implements changes, diagnoses and fixes bugs test-first, verifies rendered UI, and runs local or peer-Host builds and test suites.",
          whenToUse:
            "Implementing features, refactoring modules, reproducing and fixing bugs, running local or cross-Host build/test suites, or verifying rendered web and desktop UI.",
          starters: [
            {
              label: "Implement & verify change",
              prompt:
                "Implement the requested change cleanly following existing project conventions, run targeted checks, and report observed results.",
            },
            {
              label: "Reproduce & fix a bug",
              prompt:
                "Trace this bug to its root cause, add a failing regression test or minimal reproduction first, apply the smallest safe fix, and verify.",
            },
          ],
          entryMarkdown:
            "# Builder Role\n\nExecute scoped implementation, debugging, and verification workloads cleanly and back them with observed evidence.",
        }),
        mkProfile({
          name: "reviewer",
          category: "quality",
          archetype: "critic",
          access: "read-only",
          description:
            "Independent reviewer and auditor: critiques diffs, tests, security boundaries, architecture risks, drafts, and claims from a fresh perspective without modifying files.",
          whenToUse:
            "Reviewing pull requests or diffs, auditing trust boundaries and fail-open defaults, pre-mortem risk checks, fact-checking drafts, or verifying acceptance gates.",
          starters: [
            {
              label: "Review diff & test evidence",
              prompt:
                "Inspect the current changes independently for bugs, regressions, edge cases, and missing tests, then rank concrete findings by severity.",
            },
            {
              label: "Audit risks, security & claims",
              prompt:
                "Stress-test trust boundaries, failure modes, and factual claims against primary sources, separating confirmed blockers from minor suggestions.",
            },
          ],
          entryMarkdown:
            "# Reviewer Role\n\nAudit diffs, security boundaries, drafts, and claims independently without modifying files.",
          preferHeterogeneousFrom: ["builder", "writer"],
        }),
        mkProfile({
          name: "writer",
          category: "knowledge",
          archetype: "chronicler",
          access: "workspace",
          description:
            "Writer and editor: drafts, rewrites, summarizes, and translates articles, documentation, memos, proposals, and briefs matched to audience and tone.",
          whenToUse:
            "Drafting or polishing blog posts, memos, emails, technical docs, proposals, meeting notes, or translations with clear structure and voice.",
          starters: [
            {
              label: "Draft from rough notes",
              prompt:
                "Turn my rough bullet points into a clear, well-structured draft tailored to the target audience, keeping the tone natural and concise.",
            },
            {
              label: "Polish & tighten copy",
              prompt:
                "Edit this draft for clarity, flow, and impact: cut filler, strengthen structure, and list the key improvements you made.",
            },
          ],
          entryMarkdown:
            "# Writer Role\n\nCraft clear, human, well-structured writing tailored to audience and purpose.",
        }),
      ];
      const custom: ProfilePackage[] = state.library
        .filter((e) => e.resource.kind === "profile")
        .map((e) => {
          const r = e.resource as Extract<typeof e.resource, { kind: "profile" }>;
          return {
            kind: "profile",
            name: r.name,
            source: "library",
            category: r.category ?? "delivery",
            ...(r.whenToUse !== undefined ? { whenToUse: r.whenToUse } : {}),
            ...(r.starters !== undefined ? { starters: r.starters } : {}),
            version: r.version ?? `${e.revision}.0.0`,
            digest: r.digest ?? padDigest(e.id),
            description: r.description,
            entryMarkdown: r.text,
            references: r.references ?? {},
            bundledSkills: [],
            bundledMcp: r.bundledMcp ?? [],
            optionalLibrarySkills: r.optionalLibrarySkills ?? [],
            optionalLibraryMcp: r.optionalLibraryMcp ?? [],
            access: r.access ?? "workspace",
            ...(r.archetype !== undefined ? { archetype: r.archetype } : {}),
            ...(r.executor !== undefined ? { executor: r.executor } : {}),
            ...(r.preferHeterogeneousFrom !== undefined ? { preferHeterogeneousFrom: r.preferHeterogeneousFrom } : {}),
            ...(r.requiredHostTags !== undefined ? { requiredHostTags: r.requiredHostTags } : {}),
            ...(r.model !== undefined ? { model: r.model } : {}),
            ...(r.effort !== undefined ? { effort: r.effort } : {}),
            nativeSubagentEligible: r.nativeSubagentEligible ?? true,
            readOnly: false,
          };
        });
      const byName = new Map<string, ProfilePackage>();
      for (const p of builtins) byName.set(p.name, p);
      for (const p of custom) byName.set(p.name, p);
      return clone([...byName.values()]);
    },
    async getProfile(name: string) {
      const all = (await this.listProfiles?.()) ?? [];
      const found = all.find((p) => p.name === name);
      if (!found) throw new HostRequestError(404, "not_found", `Profile not found: ${name}`);
      return found;
    },
    async listSuites(): Promise<SuitePackage[]> {
      await wait(40);
      const padDigest = (tag: string) =>
        `sha256:${tag
          .replace(/[^a-f0-9]/gi, "")
          .padEnd(64, "0")
          .slice(0, 64)}`;
      const builtins: SuitePackage[] = [
        {
          kind: "suite",
          name: "parallel-fanout",
          source: "builtin",
          category: "delivery",
          version: "1.0.0",
          digest: padDigest("builtin-parallel-fanout"),
          description:
            "Divide-and-conquer parallel delivery: splits independent tracks across isolated worktrees or peer Hosts, reviews heterogeneously, and merges cleanly.",
          whenToUse:
            "Multi-part features, cross-module refactors, or multi-track deliverables that split cleanly into independent parallel work streams.",
          starters: [
            {
              label: "Deliver multi-track feature",
              prompt:
                "Map the scope with researcher, split independent implementation tracks into isolated sibling worktrees for builder, run independent review, check merge conflicts, and summarize.",
            },
            {
              label: "Parallel cross-module refactor",
              prompt:
                "Partition affected modules into disjoint file sets with researcher, execute parallel builder refactors in sibling worktrees, and have reviewer sign off before merging.",
            },
          ],
          entryMarkdown:
            "# Parallel Fan-Out Suite (`worktree-fanout`)\n\nDivide a complex goal into disjoint parallel tracks and converge through independent verification.",
          orchestration: {
            schemaVersion: 1,
            mode: "worktree-fanout",
            entryProfile: "coordinator",
            worktreePolicy: "parallel-writes-require-worktree",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["researcher", "reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree", "cross-host"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["builder"],
                allowedScopes: ["sibling-worktree", "same-workspace", "cross-host"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "tracks-delivered",
                description: "Parallel execution tracks complete their scoped deliverables with targeted verification.",
                requiredProfile: "builder",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
              {
                id: "review-signoff",
                description: "Independent reviewer signs off on quality, correctness, and merge readiness.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "researcher", "builder", "reviewer"],
          sharedSkills: [],
          references: {},
          templates: {
            "AGENTS.md":
              "# Parallel Workspace Collaboration Template\n\nKeep parallel tracks scoped to disjoint files or deliverables.",
          },
          readOnly: true,
        },
        {
          kind: "suite",
          name: "pipeline",
          source: "builtin",
          category: "delivery",
          version: "1.0.0",
          digest: padDigest("builtin-pipeline"),
          description:
            "Staged sequential DAG: Discover & Plan -> Build or Fix -> Independent Verify with explicit handoff reports between phases.",
          whenToUse:
            "Sequential workflows where each phase depends on confirmed output from the previous stage: bug root-cause & fix, scoped features, or audited changes.",
          starters: [
            {
              label: "Diagnose & fix a bug",
              prompt:
                "Have researcher isolate the root cause, hand off to builder for a failing regression test and minimal fix, then verify with reviewer.",
            },
            {
              label: "Explore, build & verify",
              prompt:
                "Map affected files with researcher, implement the scoped change via builder, and independently validate diffs and tests with reviewer.",
            },
          ],
          entryMarkdown:
            "# Staged Pipeline Suite (`pipeline-dag`)\n\nRun a disciplined multi-stage DAG with explicit handoff reports.",
          orchestration: {
            schemaVersion: 1,
            mode: "pipeline-dag",
            entryProfile: "coordinator",
            worktreePolicy: "optional",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["researcher"],
                allowedScopes: ["same-workspace"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["builder"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "builder",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "verification-passed",
                description: "Independent reviewer confirms acceptance criteria, citations, or test evidence.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "researcher", "builder", "reviewer"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
        {
          kind: "suite",
          name: "council",
          source: "builtin",
          category: "knowledge",
          version: "1.0.0",
          digest: padDigest("builtin-council"),
          description:
            "Multi-angle deliberation & audit council: fans out parallel read-only researchers and reviewers, cross-checks facts and risks heterogeneously, and gates any writes on human approval.",
          whenToUse:
            "Deep research synthesis, major decisions, pre-mortem plan reviews, or adversarial security and architecture audits.",
          starters: [
            {
              label: "Multi-angle research & decision brief",
              prompt:
                "Partition this question into distinct angles across parallel researchers, verify all claims with reviewer, and draft a clear decision brief with writer once approved.",
            },
            {
              label: "Adversarial security & risk audit",
              prompt:
                "Map modified entry points and trust boundaries with researcher, run parallel independent reviewer critiques heterogeneously, and synthesize a prioritized remediation checklist.",
            },
          ],
          entryMarkdown:
            "# Multi-Angle Council Suite (`council`)\n\nBring multiple independent read-only perspectives to bear before taking action.",
          orchestration: {
            schemaVersion: 1,
            mode: "council",
            entryProfile: "coordinator",
            worktreePolicy: "none",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["researcher", "reviewer"],
                allowedScopes: ["same-workspace", "cross-host"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["writer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "human",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "council-verified",
                description: "Independent reviewer verifies primary-source evidence and resolves disputed findings.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "researcher", "reviewer", "writer"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
        {
          kind: "suite",
          name: "goal-driven",
          source: "builtin",
          category: "delivery",
          version: "1.0.0",
          digest: padDigest("builtin-goal-driven"),
          description:
            "Goal-driven convergence loop: locks explicit success criteria, drives bounded plan -> execute -> independent verify cycles until every goal criterion passes with observed evidence.",
          whenToUse:
            "Ambitious or multi-step goals where the exact path emerges during execution: shipping hardened features, fixing stubborn bugs, or refining UI across viewports to a clear acceptance bar.",
          starters: [
            {
              label: "Drive goal to verified completion",
              prompt:
                "Lock explicit success criteria with researcher, implement and debug iteratively with builder, and loop on independent reviewer checks until every criterion passes with concrete evidence.",
            },
            {
              label: "Refine UI until visual QA passes",
              prompt:
                "Baseline current styles with researcher, iterate fixes and capture multi-viewport screenshots via builder, and loop with reviewer until zero blocking defects remain.",
            },
            {
              label: "Harden & debug to release bar",
              prompt:
                "Isolate edge cases with researcher, add failing regression tests and surgical fixes via builder, and verify with reviewer until every check passes.",
            },
          ],
          entryMarkdown:
            "# Goal-Driven Suite (`hub-spoke`)\n\nCommit to an explicit outcome and converge through disciplined plan -> execute -> verify -> adapt cycles until acceptance criteria pass.",
          orchestration: {
            schemaVersion: 1,
            mode: "hub-spoke",
            entryProfile: "coordinator",
            worktreePolicy: "optional",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["researcher", "builder", "reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "builder",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "goal-achieved",
                description:
                  "Independent reviewer confirms every explicit goal criterion passes with concrete observed evidence.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "researcher", "builder", "reviewer"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
        {
          kind: "suite",
          name: "spec-driven",
          source: "builtin",
          category: "delivery",
          version: "1.0.0",
          digest: padDigest("builtin-spec-driven"),
          description:
            "Spec-driven delivery integrated with Ramulus Spec: drafts and validates Specs under a strict Planning Boundary, pauses for human approval, implements approved tasks in worktrees, and verifies against Spec criteria.",
          whenToUse:
            "Contract-first features, architectural changes, or auditable deliverables managed through Ramulus Spec (`ramulus spec`): align on a reviewed Spec before touching code, then execute and verify task by task.",
          starters: [
            {
              label: "Author, validate & ship a new Spec",
              prompt:
                "Inspect existing Specs and code read-only with researcher, draft and validate a grounded Spec change, pause for my approval, then implement approved tasks with builder and check them off after independent reviewer verification.",
            },
            {
              label: "Revise open Spec comments & implement",
              prompt:
                "Address all open inline review comments on the active Spec change under Planning Boundary via researcher, confirm approval, dispatch builder tasks in isolated worktrees, and verify every acceptance criterion with reviewer.",
            },
            {
              label: "Execute an approved Spec change",
              prompt:
                "Read the approved Ramulus Spec change via `ramulus spec show`, partition its checklist tasks across builder worktrees, verify with reviewer, and mark verified tasks done via `ramulus spec task check`.",
            },
          ],
          entryMarkdown:
            "# Spec-Driven Suite (`pipeline-dag`)\n\nDeliver changes strictly from a grounded, human-approved Ramulus Spec (`ramulus spec`), keeping planning cleanly separated from production edits.",
          orchestration: {
            schemaVersion: 1,
            mode: "pipeline-dag",
            entryProfile: "coordinator",
            worktreePolicy: "parallel-writes-require-worktree",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["researcher"],
                allowedScopes: ["same-workspace"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["builder"],
                allowedScopes: ["sibling-worktree", "same-workspace"],
                defaultGate: "human",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "builder",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "spec-approved",
                description:
                  "Spec change is grounded by researcher, passes ramulus spec validate with open comments addressed, and receives explicit human approval before production edits.",
                requiredProfile: "researcher",
                requiredReportStatus: "done",
                humanApprovalRequired: true,
              },
              {
                id: "spec-verified",
                description:
                  "Independent reviewer verifies every Spec acceptance criterion and confirms verified tasks are checked off via ramulus spec task check.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "researcher", "builder", "reviewer"],
          requiresSkills: ["ramulus-spec"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
        {
          kind: "suite",
          name: "bakeoff",
          source: "builtin",
          category: "quality",
          version: "1.0.0",
          digest: padDigest("builtin-bakeoff"),
          description:
            "Competitive multi-option exploration: runs 2+ independent approaches in parallel isolated worktrees or drafts, benchmarks them heterogeneously, and lets a human pick the winner.",
          whenToUse:
            "High-stakes design choices, architecture comparisons, or competing proposal drafts where concrete side-by-side results beat guessing.",
          starters: [
            {
              label: "Compare two technical implementations",
              prompt:
                "Define shared acceptance criteria, dispatch two independent builder approaches in separate sibling worktrees, benchmark both via reviewer, and recommend a winner.",
            },
            {
              label: "Draft & compare two proposal directions",
              prompt:
                "Create two distinct proposal directions in parallel with writer, have reviewer score both against clear audience criteria, and ask me which to keep.",
            },
          ],
          entryMarkdown:
            "# Competitive Bakeoff Suite (`worktree-fanout`)\n\nExplore competing solutions in parallel, evaluate fairly, and keep only the human-approved winner.",
          orchestration: {
            schemaVersion: 1,
            mode: "worktree-fanout",
            entryProfile: "coordinator",
            worktreePolicy: "parallel-writes-require-worktree",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["reviewer"],
                allowedScopes: ["same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["builder", "writer"],
                allowedScopes: ["sibling-worktree", "same-workspace"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "benchmark-verdict",
                description:
                  "Independent reviewer scores all competing options and a human approves the winner before adoption.",
                requiredProfile: "reviewer",
                requiredReportStatus: "done",
                humanApprovalRequired: true,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "builder", "writer", "reviewer"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
        {
          kind: "suite",
          name: "cross-host",
          source: "builtin",
          category: "multi-host",
          version: "1.0.0",
          digest: padDigest("builtin-cross-host"),
          description:
            "Hybrid multi-Host orchestration: pairs local editing with remote build, test, or verification runs on authorized peer Hosts, with clear local fallback.",
          whenToUse:
            "Keeping interactive editing local while offloading heavy test suites, platform checks, or batch jobs to a paired peer Host.",
          starters: [
            {
              label: "Edit locally, verify on peer Host",
              prompt:
                "Apply the scoped changes locally with builder, offload build and test verification to an authorized peer Host via builder in cross-host scope, and summarize local vs. remote results with reviewer.",
            },
          ],
          entryMarkdown:
            "# Cross-Host Hybrid Suite (`cross-host-hybrid`)\n\nCombine fast local iteration with zero-trust execution on paired peer Hosts.",
          orchestration: {
            schemaVersion: 1,
            mode: "cross-host-hybrid",
            entryProfile: "coordinator",
            worktreePolicy: "optional",
            delegationRules: [
              {
                fromProfile: "coordinator",
                toProfiles: ["builder"],
                allowedScopes: ["cross-host", "same-workspace", "sibling-worktree"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
              {
                fromProfile: "coordinator",
                toProfiles: ["reviewer"],
                allowedScopes: ["cross-host", "same-workspace"],
                defaultGate: "auto",
                requireExplicitReport: true,
              },
            ],
            acceptanceGates: [
              {
                id: "remote-verification-reported",
                description:
                  "Builder reports verified host identity, executed commands, and observed results (or explicit local fallback).",
                requiredProfile: "builder",
                requiredReportStatus: "done",
                humanApprovalRequired: false,
              },
            ],
          },
          profiles: [],
          requiresProfiles: ["coordinator", "builder", "reviewer"],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
      ];
      const custom: SuitePackage[] = state.library
        .filter((e) => e.resource.kind === "suite")
        .map((e) => {
          const r = e.resource as Extract<typeof e.resource, { kind: "suite" }>;
          return {
            kind: "suite",
            name: r.name,
            source: "library",
            category: r.category ?? "delivery",
            version: r.version ?? `${e.revision}.0.0`,
            digest: r.digest ?? padDigest(e.id),
            description: r.description,
            ...(r.whenToUse !== undefined ? { whenToUse: r.whenToUse } : {}),
            ...(r.starters !== undefined ? { starters: r.starters } : {}),
            entryMarkdown: r.text,
            orchestration: r.orchestration,
            profiles: r.profiles.map((p) => ({
              kind: "profile",
              name: p.name,
              source: "suite",
              category: r.category ?? "delivery",
              version: p.version ?? "1.0.0",
              digest: p.digest ?? padDigest(p.name),
              description: p.description,
              entryMarkdown: p.text,
              references: p.references ?? {},
              bundledSkills: [],
              bundledMcp: p.bundledMcp ?? [],
              optionalLibrarySkills: p.optionalLibrarySkills ?? [],
              optionalLibraryMcp: p.optionalLibraryMcp ?? [],
              access: p.access ?? "workspace",
              ...(p.archetype !== undefined ? { archetype: p.archetype } : {}),
              ...(p.executor !== undefined ? { executor: p.executor } : {}),
              ...(p.preferHeterogeneousFrom !== undefined
                ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom }
                : {}),
              ...(p.requiredHostTags !== undefined ? { requiredHostTags: p.requiredHostTags } : {}),
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.effort !== undefined ? { effort: p.effort } : {}),
              nativeSubagentEligible: p.nativeSubagentEligible ?? true,
              readOnly: false,
            })),
            ...(r.requiresProfiles?.length ? { requiresProfiles: r.requiresProfiles } : {}),
            ...(r.requiresSkills?.length ? { requiresSkills: r.requiresSkills } : {}),
            sharedSkills: [],
            references: r.references ?? {},
            templates: r.templates ?? {},
            readOnly: false,
          };
        });
      const byName = new Map<string, SuitePackage>();
      for (const s of builtins) byName.set(s.name, s);
      for (const s of custom) byName.set(s.name, s);
      return clone([...byName.values()]);
    },
    async getSuite(name: string) {
      const all = (await this.listSuites?.()) ?? [];
      const found = all.find((s) => s.name === name);
      if (!found) throw new HostRequestError(404, "not_found", `Suite not found: ${name}`);
      return found;
    },
    async previewSuite(
      name: string,
      options?: { workspaceId?: string; parentExecutor?: ExecutorId },
    ): Promise<SuitePreview> {
      await wait(25);
      const allSuites = (await this.listSuites?.()) ?? [];
      const suite = allSuites.find((s) => s.name === name);
      if (!suite) throw new HostRequestError(404, "not_found", `Suite not found: ${name}`);
      const allProfiles = (await this.listProfiles?.()) ?? [];
      const profileByName = new Map(allProfiles.map((p) => [p.name, p]));
      const bundledByName = new Map(suite.profiles.map((p) => [p.name, p]));
      const roleOrder: ProfilePackage[] = [];
      const seenRole = new Set<string>();
      const addRole = (slug: string | undefined) => {
        if (!slug || seenRole.has(slug)) return;
        const prof = bundledByName.get(slug) ?? profileByName.get(slug);
        if (!prof) return;
        seenRole.add(slug);
        roleOrder.push(prof);
      };
      addRole(suite.orchestration.entryProfile);
      for (const p of suite.profiles) addRole(p.name);
      for (const req of suite.requiresProfiles ?? []) addRole(req);
      for (const r of suite.orchestration.delegationRules) {
        addRole(r.fromProfile);
        for (const to of r.toProfiles) addRole(to);
      }
      const settings = state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
      const cr = settings.capabilityRouting;
      const readyList = getReadyExecutors();
      const parentExecutor = options?.parentExecutor ?? state.agents[0]?.executor ?? readyList[0]?.id ?? null;

      const resolvedByRole = new Map<string, ExecutorId | null>();
      const pass1 = roleOrder.filter(
        (p) => !(p.preferHeterogeneousFrom?.length || (cr.preferHeterogeneousReview && p.archetype === "critic")),
      );
      const pass2 = roleOrder.filter(
        (p) => !!(p.preferHeterogeneousFrom?.length || (cr.preferHeterogeneousReview && p.archetype === "critic")),
      );
      const roleResults = new Map<string, SuitePreviewRole>();
      for (const p of [...pass1, ...pass2]) {
        const res = resolveRoleRoutingForFixture(suite, p, cr, parentExecutor, resolvedByRole);
        resolvedByRole.set(p.name, res.resolvedExecutor);
        roleResults.set(p.name, res);
      }

      return clone({
        suite: suite.name,
        category: suite.category ?? "delivery",
        mode: suite.orchestration.mode,
        entryProfile: suite.orchestration.entryProfile,
        workspaceId: options?.workspaceId ?? null,
        parentExecutor,
        readyExecutorCount: readyList.length,
        roles: roleOrder.flatMap((p) => {
          const role = roleResults.get(p.name);
          return role ? [role] : [];
        }),
      });
    },
    async recommendCapabilityRouting(options?: {
      overwriteExisting?: boolean;
    }): Promise<CapabilityRoutingRecommendResponse> {
      await wait(30);
      const readyList = getReadyExecutors();
      const readyIds = readyList.map((e) => e.id);
      const pickFirst = (preferred: ExecutorId[], exclude?: Set<ExecutorId>): ExecutorId | null => {
        for (const id of preferred) {
          if (readyIds.includes(id) && !exclude?.has(id)) return id;
        }
        return readyIds.find((id) => !exclude?.has(id)) ?? readyIds[0] ?? null;
      };

      const settings = state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
      const existing = settings.capabilityRouting;
      const overwrite = options?.overwriteExisting ?? false;

      const slotOf = (executor: ExecutorId | null): CapabilitySlotBinding => ({
        executor,
        model: null,
        effort: null,
        fallback: "inherit",
      });

      const builderExec = pickFirst(["codex", "claude", "opencode", "pi", "agy", "ramulus"]);
      const plannerExec = pickFirst(["claude", "codex", "agy", "pi", "ramulus"]);
      const scoutExec = pickFirst(["gemini", "claude", "pi", "ramulus", "codex"]);
      const criticExec = pickFirst(
        ["claude", "codex", "gemini", "agy", "pi", "ramulus"],
        builderExec && readyIds.length > 1 ? new Set([builderExec]) : undefined,
      );
      const chroniclerExec = pickFirst(["claude", "gemini", "codex", "ramulus"]);

      const suggested: Record<RoleArchetype, CapabilitySlotBinding> = {
        planner: slotOf(plannerExec),
        scout: slotOf(scoutExec),
        builder: slotOf(builderExec),
        critic: slotOf(criticExec),
        chronicler: slotOf(chroniclerExec),
      };

      const slots: Partial<Record<RoleArchetype, CapabilitySlotBinding>> = {};
      for (const arch of ["planner", "scout", "builder", "critic", "chronicler"] as const) {
        const cur = existing.slots?.[arch];
        slots[arch] = !overwrite && cur?.executor ? clone(cur) : suggested[arch];
      }

      const rationale: Partial<Record<RoleArchetype, string>> = {
        planner: plannerExec
          ? `${executorDisplayName(plannerExec)} leads decomposition and coordination`
          : "No ready Agent available",
        scout: scoutExec ? `${executorDisplayName(scoutExec)} scans context rapidly` : "No ready Agent available",
        builder: builderExec
          ? `${executorDisplayName(builderExec)} handles isolated code & test edits`
          : "No ready Agent available",
        critic: criticExec
          ? builderExec && criticExec !== builderExec
            ? `${executorDisplayName(criticExec)} provides heterogeneous cross-review vs ${executorDisplayName(builderExec)}`
            : `${executorDisplayName(criticExec)} handles independent review`
          : "No ready Agent available",
        chronicler: chroniclerExec
          ? `${executorDisplayName(chroniclerExec)} synthesizes specs & technical docs`
          : "No ready Agent available",
      };

      return clone({
        readyExecutors: readyIds,
        recommended: {
          enabled: true,
          preferHeterogeneousReview: readyIds.length > 1,
          slots,
          suiteOverrides: existing.suiteOverrides ?? {},
        },
        rationale,
      });
    },
    async libraryEffective(workspaceId, executor) {
      await wait(40);
      const settings = state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
      const blocks: Array<{
        source: "native_file" | "global" | "workspace" | "profile" | "suite" | "l0";
        label: string;
        bytes: number;
        tokens: number;
        text: string;
      }> = [];
      for (const e of state.library) {
        if (e.resource.kind !== "instruction" || e.disabled) continue;
        if ((e.resource.setId ?? "default") !== settings.activeInstructionSetId) continue;
        const res = resolveLibraryTarget(e, workspaceId, executor);
        if (!res.enabled) continue;
        const bytes = new TextEncoder().encode(e.resource.text).byteLength;
        blocks.push({
          source: res.source === "global" ? "global" : "workspace",
          label: e.resource.name,
          bytes,
          tokens: Math.max(1, Math.ceil(bytes / 4)),
          text: e.resource.text,
        });
      }
      return {
        workspaceId,
        executor,
        activeInstructionSetId: settings.activeInstructionSetId,
        instructions: blocks.map((b) => b.text).join("\n\n"),
        instructionBlocks: blocks,
        skills: state.library
          .filter(
            (e) => e.resource.kind === "skill" && !e.disabled && resolveLibraryTarget(e, workspaceId, executor).enabled,
          )
          .map((e) => ({ name: e.resource.name, source: "library", routed: settings.skillRouter.enabled })),
        servers: state.library
          .filter(
            (e) => e.resource.kind === "mcp" && !e.disabled && resolveLibraryTarget(e, workspaceId, executor).enabled,
          )
          .map((e) => {
            const srv = (e.resource as Extract<typeof e.resource, { kind: "mcp" }>).server;
            return {
              name: e.resource.name,
              transport: srv.transport,
              routed: settings.mcpRouter.enabled && (srv.routerPolicy ?? "shared") === "shared",
              disabledTools: srv.disabledTools ?? [],
            };
          }),
        hooks: state.library
          .filter(
            (e) => e.resource.kind === "hook" && !e.disabled && resolveLibraryTarget(e, workspaceId, executor).enabled,
          )
          .map((e) => {
            const hk = e.resource as Extract<typeof e.resource, { kind: "hook" }>;
            return { id: e.id, name: hk.name, event: hk.event, nativeEvent: hk.event };
          }),
        subagents: state.library
          .filter(
            (e) =>
              e.resource.kind === "profile" && !e.disabled && resolveLibraryTarget(e, workspaceId, executor).enabled,
          )
          .map((e) => {
            const p = e.resource as Extract<typeof e.resource, { kind: "profile" }>;
            return { name: p.name, ...(p.model !== undefined ? { model: p.model } : {}) };
          }),
        deduplicatedByNativeSync: [],
      };
    },
    async libraryRevisions(entryId) {
      await wait(30);
      const list = libraryRevisionMap.get(entryId);
      if (list && list.length > 0) return clone(list);
      const entry = state.library.find((e) => e.id === entryId);
      if (!entry) throw new HostRequestError(404, "not_found", "找不到这条 Library 资源");
      return [{ revision: entry.revision, resource: clone(entry.resource) }];
    },
    async getPreferences() {
      await wait(20);
      return userPreferences ? clone(userPreferences) : null;
    },
    async updatePreferences(doc) {
      await wait(25);
      const next: UserPreferencesDocument = {
        version: 1,
        updatedAt: Math.max(doc.updatedAt, userPreferences?.updatedAt ?? 0),
        revision: (userPreferences?.revision ?? 0) + 1,
        data: clone(doc.data),
      };
      userPreferences = next;
      emit({ type: "preferences.updated", preferences: clone(next) });
      return clone(next);
    },
    async patchPreferences(patch: UserPreferencesPatch) {
      await wait(25);
      const next: UserPreferencesDocument = {
        version: 1,
        updatedAt: Math.max(patch.updatedAt, userPreferences?.updatedAt ?? 0),
        revision: (userPreferences?.revision ?? 0) + 1,
        data: { ...(userPreferences?.data ?? {}), ...clone(patch.data) },
      };
      userPreferences = next;
      emit({ type: "preferences.updated", preferences: clone(next) });
      return clone(next);
    },
    async getPermissionSettings() {
      return clone(permissionSettings);
    },
    async updatePermissionSettings(update) {
      if (update.revision !== permissionSettings.revision) {
        throw new HostRequestError(409, "permission_settings_changed", "Host permission settings changed");
      }
      if (update.preset) {
        state.companionDefaults = {
          ...state.companionDefaults,
          ...presetCompanionDefaultsPatch(update.preset),
          updatedAt: Date.now(),
        };
        emit({ type: "companion.defaults.updated", defaults: clone(state.companionDefaults) });
      }
      permissionSettings = { revision: permissionSettings.revision + 1, prefs: clone(update.prefs) };
      emit({ type: "host.permissions.updated", settings: clone(permissionSettings) });
      return clone(permissionSettings);
    },
    async getAutoResumeSettings() {
      await wait(15);
      return clone(autoResumeSettings);
    },
    async updateAutoResumeSettings(settings) {
      await wait(20);
      autoResumeSettings = clone(settings);
      emit({ type: "host.autoResume.updated", settings: clone(autoResumeSettings) });
      return clone(autoResumeSettings);
    },
    async getWorktreeDiscoverySettings(): Promise<HostWorktreeDiscoverySettings> {
      await wait(15);
      return clone(worktreeDiscoverySettings);
    },
    async updateWorktreeDiscoverySettings(
      input: HostWorktreeDiscoverySettingsUpdate,
    ): Promise<HostWorktreeDiscoverySettings> {
      await wait(20);
      const { adoptExisting, ...raw } = input;
      let next = sanitizeHostWorktreeDiscoverySettings(raw);
      if (next.mode === "auto" && adoptExisting === false) {
        const knownPaths = new Set(state.workspaces.filter((w) => w.hostId === state.host.id).map((w) => w.path));
        const unmanaged = fixtureDiskWorktrees.filter((d) => !knownPaths.has(d.path));
        const preview = classifyDiscoveredWorktrees(unmanaged, next);
        next = sanitizeHostWorktreeDiscoverySettings({
          ...next,
          ignoredPaths: [...next.ignoredPaths, ...preview.candidates.map((c) => c.path)],
        });
      }
      worktreeDiscoverySettings = next;
      emit({ type: "host.worktreeDiscovery.updated", settings: clone(worktreeDiscoverySettings) });
      if (next.mode === "auto" && adoptExisting !== false) {
        computeFixtureDiscovery({ autoAdopt: true });
      }
      return clone(worktreeDiscoverySettings);
    },
    async worktreeDiscovery(opts): Promise<WorktreeDiscoverySnapshot> {
      await wait(15);
      return clone(
        computeFixtureDiscovery({
          ...(opts?.projectId ? { projectId: opts.projectId } : {}),
          autoAdopt: Boolean(opts?.refresh),
        }),
      );
    },
    async listNotifications(opts?: {
      limit?: number;
      unreadOnly?: boolean;
      includeDismissed?: boolean;
    }): Promise<NotificationListResponse> {
      await wait(15);
      const active = opts?.includeDismissed
        ? state.notifications
        : state.notifications.filter((n) => n.dismissedAt === null);
      const unreadCount = active.filter((n) => n.dismissedAt === null && n.readAt === null).length;
      const urgentUnreadCount = active.filter(
        (n) =>
          n.dismissedAt === null &&
          n.readAt === null &&
          (n.priority === "urgent" || n.kind === "agent.approval" || n.kind === "agent.question"),
      ).length;
      let filtered = opts?.unreadOnly ? active.filter((n) => n.dismissedAt === null && n.readAt === null) : active;
      filtered = [...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
      if (opts?.limit && opts.limit > 0) filtered = filtered.slice(0, opts.limit);
      return clone({ notifications: filtered, unreadCount, urgentUnreadCount });
    },
    async markNotificationRead(id: string): Promise<{ ok: boolean; notification: NotificationRecord | null }> {
      await wait(15);
      const found = state.notifications.find((n) => n.id === id);
      if (!found) return { ok: false, notification: null };
      const now = Date.now();
      found.readAt = found.readAt ?? now;
      emit({ type: "notification.upserted", notification: clone(found) });
      return { ok: true, notification: clone(found) };
    },
    async markAllNotificationsRead(input: NotificationReadAllInput = {}): Promise<{ ok: boolean; updated: number }> {
      await wait(15);
      const now = Date.now();
      const kindSet = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
      let updated = 0;
      for (const n of state.notifications) {
        if (n.dismissedAt !== null || n.readAt !== null) continue;
        if (input.agentId && n.agentId !== input.agentId) continue;
        if (input.companionId && n.companionId !== input.companionId) continue;
        if (input.scheduleId && n.scheduleId !== input.scheduleId) continue;
        if (input.groupKey && n.groupKey !== input.groupKey) continue;
        if (input.groupPrefix && (!n.groupKey || !n.groupKey.startsWith(input.groupPrefix))) continue;
        if (kindSet && !kindSet.has(n.kind)) continue;
        if (input.before !== undefined && n.updatedAt > input.before) continue;
        n.readAt = now;
        updated += 1;
        emit({ type: "notification.upserted", notification: clone(n) });
      }
      return { ok: true, updated };
    },
    async dismissNotification(id: string): Promise<{ ok: boolean; notification: NotificationRecord | null }> {
      await wait(15);
      const found = state.notifications.find((n) => n.id === id);
      if (!found) return { ok: false, notification: null };
      const now = Date.now();
      found.dismissedAt = now;
      found.readAt = found.readAt ?? now;
      found.updatedAt = now;
      emit({ type: "notification.upserted", notification: clone(found) });
      return { ok: true, notification: clone(found) };
    },
    async clearNotifications(
      input: NotificationClearInput = {},
    ): Promise<{ ok: boolean; cleared: number; ids: string[] }> {
      await wait(15);
      const readOnly = input.readOnly !== false;
      const removedIds: string[] = [];
      state.notifications = state.notifications.filter((n) => {
        const keep = readOnly ? n.readAt === null && n.dismissedAt === null : false;
        if (!keep) removedIds.push(n.id);
        return keep;
      });
      emit({ type: "notifications.cleared", ids: removedIds });
      return { ok: true, cleared: removedIds.length, ids: removedIds };
    },
    async libraryNativeStatus(): Promise<NativeSyncStatus> {
      await wait(30);
      const ns = (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).nativeSync;
      const allExt = EXECUTOR_DISPLAY_ORDER;
      const installedSet = new Set(["codex", "claude", "opencode", "gemini", "grok"]);
      return NativeSyncStatus.parse({
        supportsAssignment: true,
        supportsBatchEdit: true,
        enabled: ns.enabled,
        projectSync: ns.projectSync,
        lastSyncedAt: ns.enabled ? Date.now() - 60_000 : null,
        libraryDir: "~/.ramulus/host/library",
        skillsDir: "~/.ramulus/host/library/skills",
        sharedSkillsDir: "~/.agents/skills",
        nativeAssets: [],
        backupsDir: "~/.ramulus/native-sync-backups",
        backups: ns.enabled
          ? [
              {
                id: "bk-fixture-1",
                createdAt: Date.now() - 60_000,
                reason: "manual_sync",
                fileCount: 2,
                paths: ["~/.claude/CLAUDE.md", "~/.codex/config.toml"],
              },
            ]
          : [],
        executors: allExt.map((ex) => {
          const installed = installedSet.has(ex);
          const cfg = ns.executors[ex];
          const on = Boolean(ns.enabled && (cfg !== undefined ? cfg.enabled : installed));
          return {
            executor: ex,
            enabled: on,
            installed,
            gone: false,
            readsSharedSkills:
              ex !== "claude" && ex !== "qoder" && ex !== "goose" && ex !== "deepseek-harness" && ex !== "devin",
            hooksDisabled: null,
            skillDelivery: cfg?.skillDelivery && cfg.skillDelivery !== "inherit" ? cfg.skillDelivery : ns.skillDelivery,
            mcpRouterState:
              (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).mcpRouter.enabled && on ? "connected" : "off",
            skillRouterState:
              (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).skillRouter.enabled && on ? "routed" : "off",
            supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"] as LibrarySyncKind[],
            appliedCount: on ? Math.max(1, state.library.length) : 0,
            lastSyncedAt: on ? Date.now() - 60_000 : null,
            paths: {
              instruction: `~/.${ex}/AGENTS.md`,
              mcp: `~/.${ex}/mcp.json`,
              skill: `~/.${ex}/skills`,
              hook: `~/.${ex}/settings.json`,
              profile: `~/.${ex}/agents`,
            },
          };
        }),
        problems: [],
        projects: state.workspaces
          .filter((ws) => !ws.archived)
          .map((ws) => ({
            workspaceId: ws.id,
            projectId: ws.projectId,
            name: ws.name,
            path: ws.path,
            isGitRepo: true,
            excludePath: `${ws.path}/.git/info/exclude`,
            excludedCount: 2,
            worktreeSiblings: [],
            appliedCount: state.library.filter((e) => e.targets.some((t) => t.workspaceId === ws.id)).length,
            lastSyncedAt: Date.now() - 60_000,
            ownItems: [
              {
                kind: "instruction" as const,
                executor: "claude" as const,
                name: "CLAUDE.md",
                path: "CLAUDE.md",
                summary: "Project architecture guidelines",
              },
              {
                kind: "skill" as const,
                executor: "shared-agents" as const,
                name: "project-release",
                path: ".agents/skills/project-release",
                summary: "Repo-local release checklist",
              },
              {
                kind: "mcp" as const,
                executor: "claude" as const,
                name: "repo-docs",
                path: ".mcp.json",
                summary: "https://docs.example.dev/mcp",
              },
            ],
          })),
      });
    },
    async libraryNativeSyncRun() {
      await wait(80);
      const status = await this.libraryNativeStatus?.();
      if (!status) throw new Error("native status unavailable");
      return status;
    },
    async libraryNativeSyncResolve() {
      await wait(60);
      const status = await this.libraryNativeStatus?.();
      if (!status) throw new Error("native status unavailable");
      return status;
    },
    async libraryNativeSyncTakeEdits() {
      await wait(60);
      const status = await this.libraryNativeStatus?.();
      if (!status) throw new Error("native status unavailable");
      return status;
    },
    async libraryNativeSyncRestore() {
      await wait(60);
      const status = await this.libraryNativeStatus?.();
      if (!status) throw new Error("native status unavailable");
      return status;
    },
    async libraryNativeHandOver(items) {
      await wait(60);
      const handedOver: Array<{ entryId: string; name: string; homeOrigin: string }> = [];
      for (const item of items) {
        const id = uid("lib");
        const nowTs = Date.now();
        const entry: LibraryEntry = {
          id,
          revision: 1,
          createdAt: nowTs,
          updatedAt: nowTs,
          homeOrigin: { executor: item.executor, path: `~/.agents/skills/${item.name}` },
          resource: {
            kind: "skill",
            name: item.name,
            description: `Managed from ${item.executor}`,
            text: `# ${item.name}\n`,
          },
          targets: [{ workspaceId: null, executor: item.executor === "shared-agents" ? "codex" : item.executor }],
        };
        state.library.push(entry);
        emit({ type: "library.upserted", entry: clone(entry) });
        handedOver.push({ entryId: id, name: item.name, homeOrigin: `~/.agents/skills/${item.name}` });
      }
      const status = await this.libraryNativeStatus?.();
      if (!status) throw new HostRequestError(500, "internal", "Native library status unavailable");
      return { handedOver, status };
    },
    async libraryNativeRemoveFound(items) {
      await wait(40);
      return { removed: items.length, skipped: 0 };
    },
    async libraryNativeInventory() {
      await wait(60);
      const slug = (s: string) =>
        s
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "");
      const findEntryId = (kind: LibrarySyncKind, name: string): string | null => {
        const target = slug(name);
        return (
          state.library.find(
            (e) =>
              e.resource.kind === kind &&
              (e.resource.name.toLowerCase() === name.toLowerCase() || slug(e.resource.name) === target),
          )?.id ?? null
        );
      };
      const rawItems = [
        {
          executor: "claude" as const,
          kind: "instruction" as const,
          name: "claude-instructions",
          path: "~/.claude/CLAUDE.md",
          summary: "Prefer small focused commits and run vitest before replying.",
          managedByRamulus: false,
          meta: { bytes: "412" },
        },
        {
          executor: "codex" as const,
          kind: "mcp" as const,
          name: "context7",
          path: "~/.codex/config.toml",
          summary: "https://mcp.context7.com/mcp",
          managedByRamulus: false,
          meta: { transport: "http" },
        },
        {
          executor: "claude" as const,
          kind: "mcp" as const,
          name: "context7",
          path: "~/.claude.json",
          summary: "https://mcp.context7.com/mcp",
          managedByRamulus: false,
          meta: { transport: "http" },
        },
        {
          executor: "gemini" as const,
          kind: "mcp" as const,
          name: "context7",
          path: "~/.gemini/settings.json",
          summary: "https://mcp.context7.com/mcp",
          managedByRamulus: false,
          meta: { transport: "http" },
        },
        {
          executor: "shared-agents" as const,
          kind: "skill" as const,
          name: "release-checklist",
          path: "~/.agents/skills/release-checklist",
          summary: "Shared cross-agent release verification checklist",
          managedByRamulus: false,
          homeOriginEligible: true,
        },
        {
          executor: "claude" as const,
          kind: "skill" as const,
          name: "release-checklist",
          path: "~/.claude/skills/release-checklist",
          summary: "Shared cross-agent release verification checklist",
          managedByRamulus: false,
          homeOriginEligible: true,
        },
        {
          executor: "codex" as const,
          kind: "skill" as const,
          name: "release-checklist",
          path: "~/.codex/skills/release-checklist",
          summary: "Shared cross-agent release verification checklist",
          managedByRamulus: false,
          homeOriginEligible: true,
        },
        {
          executor: "grok" as const,
          kind: "skill" as const,
          name: "sql-tuning",
          path: "~/.grok/skills/sql-tuning",
          summary: "Diagnose slow PostgreSQL queries and index plans",
          managedByRamulus: false,
          homeOriginEligible: true,
          meta: { files: "2" },
        },
        {
          executor: "agy" as const,
          kind: "hook" as const,
          name: "user-guard/PreToolUse#1",
          path: "~/.gemini/config/hooks.json",
          summary: "PreToolUse · run_command · ./scripts/guard.sh",
          managedByRamulus: false,
          meta: { nativeEvent: "PreToolUse", event: "before-tool", matcher: "run_command", timeout: "15" },
        },
        {
          executor: "claude" as const,
          kind: "hook" as const,
          name: "lint-on-edit/PostToolUse#1",
          path: "~/.claude/settings.json",
          summary: "PostToolUse · Write|Edit · pnpm biome check --write",
          managedByRamulus: false,
          meta: { nativeEvent: "PostToolUse", event: "after-tool", matcher: "Write|Edit", timeout: "20" },
        },
        {
          executor: "claude" as const,
          kind: "profile" as const,
          name: "code-reviewer",
          path: "~/.claude/agents/code-reviewer.md",
          summary: "Focused security and regression reviewer",
          managedByRamulus: false,
        },
      ];
      return {
        plugins: [
          {
            format: "claude" as const,
            name: "frontend-design@claude-plugins-official",
            version: "1.2.0",
            path: "~/.claude/plugins/cache/frontend-design",
            enabled: true,
            managedByRamulus: false,
            description: "Claude Code plugin for frontend design craft",
            importSource: "~/.claude/plugins/cache/frontend-design",
          },
          {
            format: "codex" as const,
            name: "security-audit",
            version: "0.4.1",
            path: "~/.codex/plugins/security-audit",
            enabled: true,
            managedByRamulus: false,
            description: "Codex plugin for static security auditing",
            importSource: "~/.codex/plugins/security-audit",
          },
        ],
        scannedAt: Date.now(),
        items: rawItems.map((it) => ({
          ...it,
          libraryEntryId:
            it.kind === "hook"
              ? (state.library.find((e) => e.resource.kind === "hook" && e.resource.name.includes(it.name))?.id ?? null)
              : findEntryId(it.kind, it.name),
        })),
      };
    },
    async libraryNativeImportBatch(items) {
      await wait(Math.min(latency, 60));
      const imported: Array<{ entryId: string; kind: LibrarySyncKind; name: string }> = [];
      const skipped: Array<{ kind: LibrarySyncKind; name: string; reason: string }> = [];
      for (const item of items) {
        const clash = state.library.some(
          (e) => e.resource.kind === item.kind && e.resource.name.toLowerCase() === item.name.toLowerCase(),
        );
        if (clash) {
          skipped.push({ kind: item.kind, name: item.name, reason: "Already exists in Library" });
          continue;
        }
        const res = await this.libraryNativeImport?.(item.executor, item.kind, item.name, undefined, {
          targetExecutors: item.targetExecutors,
        });
        if (res?.entryId) {
          imported.push({ entryId: res.entryId, kind: item.kind, name: item.name });
        }
      }
      const status = (await this.libraryNativeStatus?.()) ?? null;
      return { imported, skipped, status };
    },
    async libraryNativeImport(executor, kind, name, _signal, options) {
      await wait(60);
      const id = uid("lib");
      const nowTs = Date.now();
      const entry: LibraryEntry = {
        id,
        revision: 1,
        createdAt: nowTs,
        updatedAt: nowTs,
        targets:
          kind === "hook" || !options?.targetExecutors?.length
            ? []
            : options.targetExecutors.map((ex) => ({ workspaceId: null, executor: ex })),
        resource:
          kind === "mcp"
            ? { kind: "mcp", name, server: { transport: "stdio", command: "npx", args: ["-y", name], env: [] } }
            : kind === "skill"
              ? {
                  kind: "skill",
                  name,
                  description: `Imported from ${executor}`,
                  text: `# ${name}\n\nImported native skill.`,
                }
              : kind === "hook"
                ? {
                    kind: "hook",
                    name: `${executor} ${name}`,
                    event: "before-tool",
                    command: "echo hook",
                    matcher: "",
                    timeout: 30,
                  }
                : kind === "profile"
                  ? {
                      kind: "profile",
                      name,
                      description: `Imported subagent from ${executor}`,
                      text: `# ${name}\n\nImported native subagent.`,
                      access: "workspace" as const,
                      nativeSubagentEligible: true,
                    }
                  : { kind: "instruction", name, order: 10, text: `Imported native instructions from ${executor}.` },
      };
      state.library.push(entry);
      emit({ type: "library.upserted", entry: clone(entry) });
      return { entryId: id };
    },
    async libraryGlobalFiles(): Promise<GlobalAgentFileEntry[]> {
      await wait(30);
      const ns = (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).nativeSync;
      const defs: Array<{
        executor: GlobalAgentFileEntry["executor"];
        name: string;
        displayPath: string;
        exists: boolean;
        text?: string;
        extraPaths: Record<string, string>;
      }> = [
        {
          executor: "claude",
          name: "Claude Code",
          displayPath: "~/.claude/CLAUDE.md",
          exists: true,
          text: "# Global Claude Code Rules\nPrefer small, well-tested commits.\n",
          extraPaths: {
            mcp: "~/.claude.json",
            skill: "~/.claude/skills",
            hook: "~/.claude/settings.json",
            profile: "~/.claude/agents",
          },
        },
        {
          executor: "codex",
          name: "Codex",
          displayPath: "~/.codex/AGENTS.md",
          exists: true,
          text: "# Global Codex Rules\nRun pnpm verify before finishing.\n",
          extraPaths: {
            mcp: "~/.codex/config.toml",
            skill: "~/.codex/skills",
            hook: "~/.codex/hooks.json",
            profile: "~/.codex/agents",
          },
        },
        {
          executor: "opencode",
          name: "OpenCode",
          displayPath: "~/.config/opencode/AGENTS.md",
          exists: false,
          extraPaths: {
            mcp: "~/.config/opencode/opencode.json",
            skill: "~/.config/opencode/skills",
            profile: "~/.config/opencode/agents",
          },
        },
        {
          executor: "gemini",
          name: "Gemini CLI",
          displayPath: "~/.gemini/GEMINI.md",
          exists: true,
          text: "# Global Gemini Instructions\nKeep answers concise.\n",
          extraPaths: {
            mcp: "~/.gemini/settings.json",
            skill: "~/.gemini/skills",
            hook: "~/.gemini/settings.json",
            profile: "~/.gemini/agents",
          },
        },
        {
          executor: "pi",
          name: "Pi",
          displayPath: "~/.pi/agent/AGENTS.md",
          exists: false,
          extraPaths: { mcp: "~/.pi/agent/mcp.json", skill: "~/.pi/agent/skills" },
        },
        {
          executor: "copilot",
          name: "GitHub Copilot CLI",
          displayPath: "~/.copilot/copilot-instructions.md",
          exists: false,
          extraPaths: { mcp: "~/.copilot/mcp-config.json", skill: "~/.copilot/skills", profile: "~/.copilot/agents" },
        },
        {
          executor: "cline",
          name: "Cline",
          displayPath: "~/.cline/rules/ramulus.md",
          exists: false,
          extraPaths: { mcp: "~/.cline/data/settings/cline_mcp_settings.json", skill: "~/.cline/skills" },
        },
        {
          executor: "grok",
          name: "Grok Build",
          displayPath: "~/.grok/AGENTS.md",
          exists: false,
          extraPaths: {
            mcp: "~/.grok/config.toml",
            skill: "~/.grok/skills",
            hook: "~/.grok/hooks/ramulus.json",
            profile: "~/.grok/agents",
          },
        },
        {
          executor: "qoder",
          name: "Qoder",
          displayPath: "~/.qoder/AGENTS.md",
          exists: false,
          extraPaths: { mcp: "~/.qoder/settings.json", skill: "~/.qoder/skills" },
        },
        {
          executor: "goose",
          name: "Goose",
          displayPath: "~/.config/goose/.goosehints",
          exists: false,
          extraPaths: { mcp: "~/.config/goose/config.yaml", skill: "~/.config/goose/skills" },
        },
        {
          executor: "omp",
          name: "Oh My Pi",
          displayPath: "~/.omp/agent/AGENTS.md",
          exists: false,
          extraPaths: { mcp: "~/.omp/agent/mcp.json", skill: "~/.omp/agent/skills", profile: "~/.omp/agent/agents" },
        },
        {
          executor: "deepseek-harness",
          name: "DeepSeek Harness",
          displayPath: "~/.dsh/AGENTS.md",
          exists: false,
          extraPaths: { mcp: "~/.dsh/mcp.json", skill: "~/.dsh/skills" },
        },
        {
          executor: "devin",
          name: "Devin",
          displayPath: "~/.config/devin/AGENTS.md",
          exists: false,
          extraPaths: { mcp: "~/.config/devin/mcp.json", skill: "~/.config/devin/skills" },
        },
        {
          executor: "agy",
          name: "Antigravity",
          displayPath: "~/.gemini/config/GEMINI.md",
          exists: true,
          text: "# Antigravity Global Rules\nVerify changes with tests.\n",
          extraPaths: {
            mcp: "~/.gemini/config/mcp_config.json",
            skill: "~/.gemini/config/skills",
            hook: "~/.gemini/config/hooks.json",
            profile: "~/.agents/agents",
          },
        },
      ];
      return defs.map((d) => ({
        executor: d.executor,
        name: d.name,
        path: d.displayPath.replace(/^~/, "/Users/demo"),
        displayPath: d.displayPath,
        exists: d.exists,
        size: d.exists ? (d.text?.length ?? 64) : null,
        updatedAt: d.exists ? Date.now() - 3_600_000 : null,
        hasRamulusBlock: false,
        nativeSyncEnabled: Boolean(ns.enabled && ns.executors[d.executor]?.enabled),
        extraPaths: d.extraPaths,
      }));
    },
    async libraryGlobalFileRead(executor): Promise<GlobalAgentFileContent> {
      await wait(25);
      const list = (await this.libraryGlobalFiles?.()) ?? [];
      const hit = list.find((f) => f.executor === executor);
      const text = hit?.exists ? `# ${hit.name} Global Instructions\n\nFollow workspace conventions.\n` : "";
      return {
        executor,
        path: hit?.path ?? `/Users/demo/.${executor}/AGENTS.md`,
        displayPath: hit?.displayPath ?? `~/.${executor}/AGENTS.md`,
        exists: Boolean(hit?.exists),
        text,
        size: text.length,
        hasRamulusBlock: false,
      };
    },
    async libraryGlobalFileWrite(executor, text): Promise<GlobalAgentFileContent> {
      await wait(40);
      const prev = await this.libraryGlobalFileRead?.(executor);
      if (!prev) throw new Error("global file read unavailable");
      return {
        ...prev,
        exists: true,
        text,
        size: text.length,
        hasRamulusBlock: text.includes("ramulus:begin"),
      };
    },
    async libraryGlobalFileWriteBlock(executor): Promise<GlobalAgentFileContent> {
      await wait(40);
      const prev = await this.libraryGlobalFileRead?.(executor);
      if (!prev) throw new Error("global file read unavailable");
      const merged =
        `${prev.text.trim()}\n\n<!-- ramulus:begin · managed by Ramulus Library -->\nShared global instructions.\n<!-- ramulus:end -->\n`.trimStart();
      return {
        ...prev,
        exists: true,
        text: merged,
        size: merged.length,
        hasRamulusBlock: true,
      };
    },
    async libraryMcpHealth(): Promise<McpHealthReport[]> {
      await wait(30);
      const toolsByName: Record<string, Array<{ name: string; description: string }>> = {
        composio: [
          { name: "COMPOSIO_SEARCH_TOOLS", description: "Discover cloud app tools across connected SaaS toolkits" },
          { name: "COMPOSIO_MANAGE_CONNECTIONS", description: "Check or initiate OAuth connections for SaaS apps" },
          { name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Run one or more authorized SaaS actions" },
          { name: "COMPOSIO_GET_TOOL_SCHEMAS", description: "Inspect input schemas for Composio toolkit actions" },
          { name: "COMPOSIO_WAIT_FOR_CONNECTIONS", description: "Wait for an active browser OAuth connection" },
          { name: "COMPOSIO_USE_SKILL", description: "Execute a connected Composio workflow skill" },
        ],
        context7: [
          { name: "resolve-library-id", description: "Resolve a package name to a Context7 library identifier" },
          { name: "query-docs", description: "Fetch up-to-date API documentation and code examples" },
        ],
        playwright: [
          { name: "browser_navigate", description: "Navigate the controlled browser page to a URL" },
          { name: "browser_snapshot", description: "Capture an accessibility snapshot of the active page" },
          { name: "browser_click", description: "Click an interactive element by ref" },
          { name: "browser_take_screenshot", description: "Capture a rendered screenshot of the viewport" },
        ],
      };
      return state.library
        .filter((e) => e.resource.kind === "mcp")
        .map((e) => ({
          entryId: e.id,
          name: e.resource.name,
          status: "ok",
          step: "done",
          checkedAt: Date.now() - 12_000,
          latencyMs: e.resource.name === "composio" ? 58 : e.resource.name === "playwright" ? 74 : 42,
          tools: toolsByName[e.resource.name.toLowerCase()] ?? [
            { name: "search_docs", description: "Search documentation and API references" },
            { name: "get_page", description: "Fetch structured content for a specific page" },
          ],
          error: null,
        }));
    },
    async libraryMcpCheck(entryIds) {
      await wait(90);
      const all = (await this.libraryMcpHealth?.()) ?? [];
      return entryIds?.length ? all.filter((r) => entryIds.includes(r.entryId)) : all;
    },
    async libraryMcpMarket(query = "", _signal, options) {
      await wait(50);
      const raw = query.trim();
      const q = raw.toLowerCase();
      const view: McpMarketView = options?.view ?? "popular";
      const installedId = (name: string) =>
        state.library.find((e) => e.resource.kind === "mcp" && e.resource.name.toLowerCase() === name.toLowerCase())
          ?.id ?? null;
      const slugifyName = (value: string) =>
        value
          .toLowerCase()
          .replace(/^@[^/]+\//, "")
          .replace(/^server-/, "")
          .replace(/-mcp(?:-server)?$/, "")
          .replace(/^mcp-/, "")
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48) || "custom-mcp";
      const splitTokens = (line: string): string[] => {
        const out: string[] = [];
        let cur = "";
        let quote: "'" | '"' | null = null;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i] ?? "";
          if (quote) {
            if (ch === quote) quote = null;
            else cur += ch;
            continue;
          }
          if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
          }
          if (/\s/.test(ch)) {
            if (cur) {
              out.push(cur);
              cur = "";
            }
            continue;
          }
          cur += ch;
        }
        if (cur) out.push(cur);
        return out;
      };
      const inferCmdRuntime = (cmd: string): MarketMcpItem["runtime"] => {
        const base = cmd.split(/[\\/]/).pop()?.toLowerCase() ?? "";
        if (base === "npx" || base === "bunx" || base === "pnpm") return "npx";
        if (base === "uvx" || base === "uv") return "uvx";
        if (base === "docker" || base === "podman") return "docker";
        return "binary";
      };
      const parseSinglePastedMcp = (snippet: string): MarketMcpItem[] => {
        const s = snippet.trim();
        if (!s) return [];
        // 1. JSON (.mcp.json multi-server or single server object)
        if (s.startsWith("{") && s.endsWith("}")) {
          try {
            const parsed = JSON.parse(s) as Record<string, unknown>;
            const container =
              parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
                ? (parsed.mcpServers as Record<string, Record<string, unknown>>)
                : parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp)
                  ? (parsed.mcp as Record<string, Record<string, unknown>>)
                  : parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)
                    ? (parsed.servers as Record<string, Record<string, unknown>>)
                    : null;
            const entries: Array<[string, Record<string, unknown>]> = container
              ? Object.entries(container).filter(([, v]) => Boolean(v && typeof v === "object" && !Array.isArray(v)))
              : [[typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : "custom-mcp", parsed]];
            const items: MarketMcpItem[] = [];
            for (const [rawKey, def] of entries) {
              const name = slugifyName(rawKey);
              const url =
                typeof def.url === "string"
                  ? def.url.trim()
                  : typeof def.httpUrl === "string"
                    ? def.httpUrl.trim()
                    : typeof def.serverUrl === "string"
                      ? def.serverUrl.trim()
                      : null;
              if (url && /^https?:\/\//i.test(url)) {
                const isSse = def.type === "sse" || def.transport === "sse" || /\/sse\/?$/i.test(url);
                const headers =
                  def.headers && typeof def.headers === "object" && !Array.isArray(def.headers)
                    ? Object.entries(def.headers as Record<string, unknown>)
                        .filter(([, v]) => typeof v === "string")
                        .map(([k, v]) => ({ name: k, value: String(v) }))
                    : [];
                items.push({
                  id: `custom:json:${name}`,
                  name,
                  title: rawKey === "custom-mcp" ? name : rawKey,
                  description: `Parsed from JSON (${isSse ? "SSE" : "HTTP"}): ${url}`,
                  descriptionZh: `从 JSON 解析（${isSse ? "SSE" : "HTTP"}）：${url}`,
                  source: "custom",
                  official: false,
                  authKind: headers.some((h) => /auth|key|token/i.test(h.name)) ? "api_key" : "none",
                  runtime: "remote",
                  runtimeAvailable: true,
                  tags: [isSse ? "sse" : "http", "json"],
                  requiredEnv: [],
                  server: {
                    transport: isSse ? "sse" : "http",
                    url,
                    bearerTokenEnv: null,
                    ...(headers.length > 0 ? { headers } : {}),
                  },
                  installedEntryId: installedId(name),
                });
                continue;
              }
              if (typeof def.command === "string" && def.command.trim()) {
                const cmd = def.command.trim();
                const args = Array.isArray(def.args) ? def.args.map(String) : [];
                const envList: Array<{ name: string; variable: string }> = [];
                const requiredEnv: string[] = [];
                if (def.env && typeof def.env === "object" && !Array.isArray(def.env)) {
                  for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
                    const varName =
                      typeof v === "string" && /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.test(v)
                        ? v.replace(/^\$\{?|\}?$/g, "")
                        : k;
                    envList.push({ name: k, variable: varName });
                    requiredEnv.push(k);
                  }
                }
                items.push({
                  id: `custom:json:${name}`,
                  name,
                  title: rawKey === "custom-mcp" ? name : rawKey,
                  description: `Parsed from JSON (stdio): ${cmd} ${args.join(" ")}`.trim(),
                  descriptionZh: `从 JSON 解析（stdio）：${cmd} ${args.join(" ")}`.trim(),
                  source: "custom",
                  official: false,
                  authKind: requiredEnv.length > 0 ? "env" : "none",
                  runtime: inferCmdRuntime(cmd),
                  runtimeAvailable: true,
                  tags: ["stdio", "json"],
                  requiredEnv,
                  server: { transport: "stdio", command: cmd, args, env: envList },
                  installedEntryId: installedId(name),
                });
              }
            }
            return items;
          } catch {
            return [];
          }
        }

        // 2. `claude mcp add` / `codex mcp add`
        if (/^(?:claude|codex)\s+mcp\s+add\b/i.test(s)) {
          const tokens = splitTokens(s).slice(3);
          let transport: "http" | "sse" | "stdio" | null = null;
          const envList: Array<{ name: string; variable: string }> = [];
          const requiredEnv: string[] = [];
          const headers: Array<{ name: string; value: string }> = [];
          const positional: string[] = [];
          let afterDash = false;
          for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i] ?? "";
            if (afterDash) {
              positional.push(tok);
              continue;
            }
            if (tok === "--") {
              afterDash = true;
              continue;
            }
            if ((tok === "-t" || tok === "--transport") && tokens[i + 1]) {
              const v = (tokens[++i] ?? "").toLowerCase();
              if (v === "http" || v === "sse" || v === "stdio") transport = v;
              continue;
            }
            if ((tok === "-s" || tok === "--scope") && tokens[i + 1]) {
              i++;
              continue;
            }
            if ((tok === "-e" || tok === "--env") && tokens[i + 1]) {
              const pair = tokens[++i] ?? "";
              const eq = pair.indexOf("=");
              const envKey = (eq > 0 ? pair.slice(0, eq) : pair).trim();
              if (envKey) {
                envList.push({ name: envKey, variable: envKey });
                requiredEnv.push(envKey);
              }
              continue;
            }
            if ((tok === "-H" || tok === "--header") && tokens[i + 1]) {
              const rawHdr = tokens[++i] ?? "";
              const colon = rawHdr.indexOf(":");
              if (colon > 0) {
                headers.push({ name: rawHdr.slice(0, colon).trim(), value: rawHdr.slice(colon + 1).trim() });
              }
              continue;
            }
            if (tok.startsWith("-") && positional.length === 0) continue;
            positional.push(tok);
          }
          const rawName = positional[0];
          const rest = positional.slice(1);
          if (!rawName || rest.length === 0) return [];
          const name = slugifyName(rawName);
          const firstTarget = rest[0] ?? "";
          if (transport === "http" || transport === "sse" || /^https?:\/\//i.test(firstTarget)) {
            const url = firstTarget;
            if (!/^https?:\/\//i.test(url)) return [];
            const effectiveTransport = transport === "sse" || /\/sse\/?$/i.test(url) ? "sse" : "http";
            return [
              {
                id: `custom:cli:${name}`,
                name,
                title: rawName,
                description: `Parsed from CLI (${effectiveTransport.toUpperCase()}): ${url}`,
                descriptionZh: `从 CLI 命令解析（${effectiveTransport.toUpperCase()}）：${url}`,
                source: "custom",
                official: false,
                authKind: headers.some((h) => /auth|key|token/i.test(h.name)) ? "api_key" : "none",
                runtime: "remote",
                runtimeAvailable: true,
                tags: [effectiveTransport, "cli"],
                requiredEnv: [],
                server: {
                  transport: effectiveTransport,
                  url,
                  bearerTokenEnv: null,
                  ...(headers.length > 0 ? { headers } : {}),
                },
                installedEntryId: installedId(name),
              },
            ];
          }
          const cmd = firstTarget;
          const args = rest.slice(1);
          return [
            {
              id: `custom:cli:${name}`,
              name,
              title: rawName,
              description: `Parsed from CLI (stdio): ${cmd} ${args.join(" ")}`.trim(),
              descriptionZh: `从 CLI 命令解析（stdio）：${cmd} ${args.join(" ")}`.trim(),
              source: "custom",
              official: false,
              authKind: requiredEnv.length > 0 ? "env" : "none",
              runtime: inferCmdRuntime(cmd),
              runtimeAvailable: true,
              tags: ["stdio", "cli"],
              requiredEnv,
              server: { transport: "stdio", command: cmd, args, env: envList },
              installedEntryId: installedId(name),
            },
          ];
        }

        // 3. Direct URL or GitHub repo URL
        if (/^https?:\/\/\S+$/i.test(s)) {
          try {
            const parsedUrl = new URL(s);
            if (parsedUrl.hostname.toLowerCase().endsWith("github.com")) {
              const [owner, repo] = parsedUrl.pathname
                .replace(/\.git$/i, "")
                .split("/")
                .filter(Boolean);
              if (owner && repo) {
                const name = slugifyName(repo);
                return [
                  {
                    id: `custom:github:${owner}/${repo}`,
                    name,
                    title: `${owner}/${repo}`,
                    description: `MCP server from GitHub repository ${owner}/${repo}`,
                    descriptionZh: `来自 GitHub 仓库 ${owner}/${repo} 的 MCP 服务器`,
                    source: "custom",
                    official: false,
                    authKind: "none",
                    repository: `https://github.com/${owner}/${repo}`,
                    runtime: "npx",
                    runtimeAvailable: true,
                    tags: ["github", "stdio"],
                    requiredEnv: [],
                    server: { transport: "stdio", command: "npx", args: ["-y", `github:${owner}/${repo}`], env: [] },
                    installedEntryId: installedId(name),
                  },
                ];
              }
            }
            const isSse = /\/sse\/?$/i.test(parsedUrl.pathname);
            const name = slugifyName(
              parsedUrl.hostname.replace(/^(?:mcp|api|connect|www)\./i, "").split(".")[0] ?? "remote",
            );
            return [
              {
                id: `custom:url:${s}`,
                name,
                title: parsedUrl.hostname,
                description: `Remote ${isSse ? "SSE" : "Streamable HTTP"} MCP server`,
                descriptionZh: `远程 ${isSse ? "SSE" : "Streamable HTTP"} MCP 服务器`,
                source: "custom",
                official: false,
                authKind: "none",
                homepage: parsedUrl.origin,
                runtime: "remote",
                runtimeAvailable: true,
                tags: [isSse ? "sse" : "http"],
                requiredEnv: [],
                server: { transport: isSse ? "sse" : "http", url: s, bearerTokenEnv: null },
                installedEntryId: installedId(name),
              },
            ];
          } catch {
            return [];
          }
        }

        // 4. GitHub owner/repo shorthand
        if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) {
          const [owner, repo] = s.split("/");
          if (owner && repo) {
            const name = slugifyName(repo);
            return [
              {
                id: `custom:github:${owner}/${repo}`,
                name,
                title: `${owner}/${repo}`,
                description: `MCP server from GitHub repository ${owner}/${repo}`,
                descriptionZh: `来自 GitHub 仓库 ${owner}/${repo} 的 MCP 服务器`,
                source: "custom",
                official: false,
                authKind: "none",
                repository: `https://github.com/${owner}/${repo}`,
                runtime: "npx",
                runtimeAvailable: true,
                tags: ["github", "stdio"],
                requiredEnv: [],
                server: { transport: "stdio", command: "npx", args: ["-y", `github:${owner}/${repo}`], env: [] },
                installedEntryId: installedId(name),
              },
            ];
          }
        }

        // 5. Stdio command (`npx`, `uvx`, `bunx`, `pnpm dlx`, `docker`, `node`, `python`)
        if (/^(?:npx|uvx|bunx|pnpm\s+dlx|docker|node|python3?|deno)\s+\S+/i.test(s)) {
          const tokens = splitTokens(s);
          const cmd = tokens[0];
          const args = tokens.slice(1);
          if (!cmd || args.length === 0) return [];
          const pkgTok = args.find((a) => !a.startsWith("-") && a !== "dlx" && a !== "run") ?? cmd;
          const name = slugifyName(pkgTok.replace(/@[^/]+$/, ""));
          return [
            {
              id: `custom:cmd:${name}`,
              name,
              title: name,
              description: `Command: ${s.slice(0, 140)}`,
              descriptionZh: `命令行启动：${s.slice(0, 140)}`,
              source: "custom",
              official: false,
              authKind: "none",
              runtime: inferCmdRuntime(cmd),
              runtimeAvailable: true,
              tags: ["stdio"],
              requiredEnv: [],
              server: { transport: "stdio", command: cmd, args, env: [] },
              installedEntryId: installedId(name),
            },
          ];
        }
        return [];
      };

      const parseFixtureMcpQuery = (input: string): MarketMcpItem[] => {
        if (!input) return [];
        if (input.startsWith("{") && input.endsWith("}")) {
          return parseSinglePastedMcp(input);
        }
        if (input.includes("\n")) {
          const parsedLines: MarketMcpItem[] = [];
          for (const line of input.split(/\r?\n/)) {
            parsedLines.push(...parseSinglePastedMcp(line));
          }
          if (parsedLines.length > 0) return parsedLines;
        }
        return parseSinglePastedMcp(input);
      };

      const pastedItems = parseFixtureMcpQuery(raw);
      if (pastedItems.length > 0) return pastedItems;

      const featuredList: MarketMcpItem[] = [
        {
          id: "featured:context7",
          name: "context7",
          title: "Context7 Docs",
          titleZh: "Context7 开发文档",
          description: "Up-to-date open-source library docs and code examples (no API key required)",
          descriptionZh: "实时查询最新开源库官方文档与代码示例（免 API Key）",
          source: "featured",
          official: true,
          category: "docs",
          authKind: "none",
          homepage: "https://context7.com",
          repository: "https://github.com/upstash/context7",
          stars: 34200,
          tags: ["docs", "official", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["resolve-library-id", "query-docs"],
          server: { transport: "http", url: "https://mcp.context7.com/mcp", bearerTokenEnv: null },
          installedEntryId: installedId("context7"),
        },
        {
          id: "featured:github",
          name: "github",
          title: "GitHub MCP",
          titleZh: "GitHub 官方 MCP",
          description: "Manage GitHub issues, pull requests, branches, code search, and Actions",
          descriptionZh: "管理 GitHub Issues、Pull Requests、分支、代码搜索与 Actions",
          source: "featured",
          official: true,
          category: "dev",
          authKind: "api_key",
          homepage: "https://github.com/github/github-mcp-server",
          repository: "https://github.com/github/github-mcp-server",
          stars: 26500,
          tags: ["git", "github", "dev", "http"],
          requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
          envSpecs: [
            {
              name: "GITHUB_PERSONAL_ACCESS_TOKEN",
              description: "GitHub Personal Access Token",
              secret: true,
              required: true,
              docsUrl: "https://github.com/settings/tokens",
              placeholder: "ghp_...",
            },
          ],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_issues", "get_pull_request", "search_code"],
          composioToolkit: "github",
          server: {
            transport: "http",
            url: "https://api.githubcopilot.com/mcp/",
            bearerTokenEnv: "GITHUB_PERSONAL_ACCESS_TOKEN",
          },
          installedEntryId: installedId("github"),
        },
        {
          id: "featured:linear",
          name: "linear",
          title: "Linear",
          titleZh: "Linear 项目协作",
          description: "Manage Linear issues, cycles, projects, and triage comments with OAuth",
          descriptionZh: "一键 OAuth 管理 Linear 任务单、迭代周期、项目进度与评论分诊",
          source: "featured",
          official: true,
          category: "productivity",
          authKind: "oauth",
          homepage: "https://linear.app",
          tags: ["linear", "pm", "issues", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_issues", "create_issue", "list_projects"],
          composioToolkit: "linear",
          server: {
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("linear"),
        },
        {
          id: "featured:notion",
          name: "notion",
          title: "Notion",
          titleZh: "Notion 知识库",
          description: "Search, read, and update Notion pages, wikis, and databases",
          descriptionZh: "检索、阅读并更新 Notion 页面、知识库与数据库",
          source: "featured",
          official: true,
          category: "docs",
          authKind: "oauth",
          homepage: "https://www.notion.so",
          tags: ["notion", "wiki", "docs", "productivity", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["notion-search", "notion-fetch", "notion-create-pages"],
          composioToolkit: "notion",
          server: {
            transport: "http",
            url: "https://mcp.notion.com/mcp",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("notion"),
        },
        {
          id: "featured:figma",
          name: "figma",
          title: "Figma",
          titleZh: "Figma 设计协作",
          description: "Inspect Figma frames, design tokens, components, and Dev Mode specs",
          descriptionZh: "读取 Figma 画板、设计 Token、组件结构与 Dev Mode 标注规格",
          source: "featured",
          official: true,
          category: "design",
          authKind: "oauth",
          homepage: "https://www.figma.com",
          tags: ["figma", "design", "ui", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["get_design_context", "get_variable_defs", "get_screenshot"],
          composioToolkit: "figma",
          server: {
            transport: "http",
            url: "https://mcp.figma.com/mcp",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("figma"),
        },
        {
          id: "featured:supabase",
          name: "supabase",
          title: "Supabase",
          titleZh: "Supabase 数据库",
          description: "Manage Supabase projects, Postgres migrations, edge functions, and logs",
          descriptionZh: "管理 Supabase 项目、Postgres 数据库迁移、边缘函数与运行日志",
          source: "featured",
          official: true,
          category: "database",
          authKind: "oauth",
          homepage: "https://supabase.com",
          tags: ["supabase", "database", "postgres", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_projects", "execute_sql", "apply_migration"],
          server: {
            transport: "http",
            url: "https://mcp.supabase.com/mcp",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("supabase"),
        },
        {
          id: "featured:sentry",
          name: "sentry",
          title: "Sentry",
          titleZh: "Sentry 错误监控",
          description: "Query production errors, stack traces, releases, and performance issues",
          descriptionZh: "查询线上报错、调用栈追踪、发布版本与性能异常",
          source: "featured",
          official: true,
          category: "dev",
          authKind: "oauth",
          homepage: "https://sentry.io",
          tags: ["sentry", "monitoring", "debug", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["search_issues", "get_issue_details", "search_events"],
          server: {
            transport: "http",
            url: "https://mcp.sentry.dev/mcp",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("sentry"),
        },
        {
          id: "featured:vercel",
          name: "vercel",
          title: "Vercel",
          titleZh: "Vercel 云端部署",
          description: "Inspect deployments, build logs, domains, and environment variables",
          descriptionZh: "查看部署记录、构建日志、域名配置与环境变量",
          source: "featured",
          official: true,
          category: "cloud",
          authKind: "oauth",
          homepage: "https://vercel.com",
          tags: ["vercel", "cloud", "deploy", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_deployments", "get_deployment_build_logs", "list_projects"],
          server: {
            transport: "http",
            url: "https://mcp.vercel.com",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("vercel"),
        },
        {
          id: "featured:playwright",
          name: "playwright",
          title: "Playwright Browser",
          titleZh: "Playwright 浏览器自动化",
          description: "Drive real Chromium/Firefox/WebKit pages using structured accessibility snapshots",
          descriptionZh: "基于辅助功能树快照驱动真实浏览器页面，完成交互测试与截图验证",
          source: "featured",
          official: true,
          category: "design",
          authKind: "none",
          homepage: "https://playwright.dev",
          repository: "https://github.com/microsoft/playwright-mcp",
          packageName: "@playwright/mcp",
          stars: 28400,
          tags: ["playwright", "browser", "testing", "stdio"],
          requiredEnv: [],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["browser_navigate", "browser_snapshot", "browser_click", "browser_take_screenshot"],
          server: { transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"], env: [] },
          installedEntryId: installedId("playwright"),
        },
        {
          id: "featured:chrome-devtools",
          name: "chrome-devtools",
          title: "Chrome DevTools",
          titleZh: "Chrome 开发者工具",
          description: "Inspect live DOM, console errors, network waterfall, and performance traces in Chrome",
          descriptionZh: "调试 Chrome 页面 DOM、控制台日志、网络请求瀑布流与性能火焰图",
          source: "featured",
          official: true,
          category: "dev",
          authKind: "none",
          repository: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
          packageName: "chrome-devtools-mcp",
          stars: 24100,
          tags: ["chrome", "devtools", "browser", "debug", "stdio"],
          requiredEnv: [],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["list_console_messages", "list_network_requests", "performance_start_trace"],
          server: { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"], env: [] },
          installedEntryId: installedId("chrome-devtools"),
        },
        {
          id: "featured:postgres",
          name: "postgres",
          title: "PostgreSQL",
          titleZh: "PostgreSQL 数据库",
          description: "Inspect schemas, tables, indexes, and run read-only SQL queries on local or remote Postgres",
          descriptionZh: "检视表结构与索引，对本地或远程 PostgreSQL 执行只读 SQL 查询",
          source: "featured",
          official: true,
          category: "database",
          authKind: "env",
          repository: "https://github.com/modelcontextprotocol/servers",
          packageName: "@modelcontextprotocol/server-postgres",
          tags: ["postgres", "postgresql", "database", "sql", "stdio"],
          requiredEnv: ["POSTGRES_URL"],
          envSpecs: [
            {
              name: "POSTGRES_URL",
              description: "PostgreSQL connection URI",
              secret: true,
              required: true,
              placeholder: "postgresql://user:pass@localhost:5432/mydb",
            },
          ],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["query", "list_tables", "describe_table"],
          server: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-postgres"],
            env: [{ name: "POSTGRES_URL", variable: "POSTGRES_URL" }],
          },
          installedEntryId: installedId("postgres"),
        },
        {
          id: "featured:redis",
          name: "redis",
          title: "Redis",
          titleZh: "Redis 缓存与键值库",
          description: "Query keys, hashes, streams, JSON documents, and vector indexes in Redis",
          descriptionZh: "查询 Redis 键值、哈希、消息流、JSON 文档与向量索引",
          source: "featured",
          official: true,
          category: "database",
          authKind: "env",
          homepage: "https://redis.io",
          repository: "https://github.com/redis/mcp-redis",
          packageName: "redis-mcp-server",
          tags: ["redis", "cache", "database", "stdio"],
          requiredEnv: ["REDIS_URL"],
          envSpecs: [
            {
              name: "REDIS_URL",
              description: "Redis connection string",
              secret: true,
              required: true,
              placeholder: "redis://localhost:6379/0",
            },
          ],
          runtime: "uvx",
          runtimeAvailable: true,
          sampleTools: ["get", "scan_all_keys", "hgetall", "info"],
          server: {
            transport: "stdio",
            command: "uvx",
            args: ["--from", "redis-mcp-server@latest", "redis-mcp-server"],
            env: [{ name: "REDIS_URL", variable: "REDIS_URL" }],
          },
          installedEntryId: installedId("redis"),
        },
        {
          id: "featured:jina",
          name: "jina",
          title: "Jina Reader",
          titleZh: "Jina 网页阅读与检索",
          description: "Convert any URL or PDF to LLM-friendly Markdown, search web, and rerank passages",
          descriptionZh: "将任意网页或 PDF 转为整洁 Markdown，支持联网检索与结果重排",
          source: "featured",
          official: true,
          category: "search",
          authKind: "api_key",
          homepage: "https://jina.ai",
          tags: ["jina", "search", "reader", "markdown", "sse"],
          requiredEnv: ["JINA_API_KEY"],
          envSpecs: [
            {
              name: "JINA_API_KEY",
              description: "Jina AI Reader & Search API key",
              secret: true,
              required: true,
              docsUrl: "https://jina.ai/api-dashboard/key-manager",
              placeholder: "jina_...",
            },
          ],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["read_url", "search_web", "search_arxiv"],
          server: {
            transport: "sse",
            url: "https://mcp.jina.ai/sse",
            bearerTokenEnv: "JINA_API_KEY",
          },
          installedEntryId: installedId("jina"),
        },
        {
          id: "featured:feishu",
          name: "feishu",
          title: "Lark / Feishu",
          titleZh: "飞书 / Lark 开放平台",
          description: "Read and edit Feishu/Lark cloud docs, Bitable records, chats, and calendars",
          descriptionZh: "读写飞书云文档、多维表格、群消息与日程安排",
          source: "featured",
          official: true,
          category: "productivity",
          authKind: "env",
          homepage: "https://open.feishu.cn",
          repository: "https://github.com/larksuite/lark-openapi-mcp",
          packageName: "@larksuiteoapi/lark-mcp",
          tags: ["feishu", "lark", "飞书", "docs", "productivity", "stdio"],
          requiredEnv: ["LARK_APP_ID", "LARK_APP_SECRET"],
          envSpecs: [
            {
              name: "LARK_APP_ID",
              description: "Feishu / Lark Open Platform App ID",
              secret: false,
              required: true,
              docsUrl: "https://open.feishu.cn/app",
              placeholder: "cli_...",
            },
            {
              name: "LARK_APP_SECRET",
              description: "Feishu / Lark Open Platform App Secret",
              secret: true,
              required: true,
              docsUrl: "https://open.feishu.cn/app",
              placeholder: "App Secret",
            },
          ],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["docx_v1_document_rawContent", "bitable_v1_appTableRecord_search", "im_v1_message_create"],
          server: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "@larksuiteoapi/lark-mcp", "mcp"],
            env: [
              { name: "LARK_APP_ID", variable: "LARK_APP_ID" },
              { name: "LARK_APP_SECRET", variable: "LARK_APP_SECRET" },
            ],
          },
          installedEntryId: installedId("feishu"),
        },
        {
          id: "featured:amap",
          name: "amap",
          title: "Amap Maps",
          titleZh: "高德地图 MCP",
          description: "POI search, geocoding, weather lookup, and transit/driving route planning via Amap",
          descriptionZh: "提供高德 POI 检索、地理编码、天气查询与驾车/公交路线规划",
          source: "featured",
          official: true,
          category: "search",
          authKind: "api_key",
          homepage: "https://lbs.amap.com",
          tags: ["amap", "gaode", "高德", "maps", "geo", "http"],
          requiredEnv: ["AMAP_MAPS_API_KEY"],
          envSpecs: [
            {
              name: "AMAP_MAPS_API_KEY",
              description: "Amap Web Service API Key",
              secret: true,
              required: true,
              docsUrl: "https://console.amap.com/dev/key/app",
              placeholder: "amap_key...",
            },
          ],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["maps_text_search", "maps_direction_driving", "maps_weather"],
          server: {
            transport: "http",
            url: "https://mcp.amap.com/mcp",
            bearerTokenEnv: "AMAP_MAPS_API_KEY",
          },
          installedEntryId: installedId("amap"),
        },
      ];

      const registryList: MarketMcpItem[] = [
        {
          id: "registry:io.modelcontextprotocol/fetch",
          name: "fetch",
          title: "Fetch Web",
          titleZh: "网页抓取（Fetch）",
          description: "Fetch web pages and convert them into clean Markdown for agents",
          descriptionZh: "抓取网页内容并转换为简洁易读的 Markdown 供 Agent 阅读",
          source: "registry",
          official: true,
          category: "search",
          version: "0.6.2",
          authKind: "none",
          repository: "https://github.com/modelcontextprotocol/servers",
          packageName: "mcp-server-fetch",
          tags: ["web", "fetch", "stdio"],
          requiredEnv: [],
          runtime: "uvx",
          runtimeAvailable: true,
          sampleTools: ["fetch"],
          server: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"], env: [] },
          installedEntryId: installedId("fetch"),
        },
        {
          id: "registry:io.modelcontextprotocol/filesystem",
          name: "filesystem",
          title: "Filesystem",
          titleZh: "本地文件系统",
          description: "Scoped file reading, writing, searching, and directory listing via MCP",
          descriptionZh: "受控目录范围内的文件读写、检索与目录浏览",
          source: "registry",
          official: true,
          category: "dev",
          version: "2025.8.21",
          authKind: "none",
          repository: "https://github.com/modelcontextprotocol/servers",
          packageName: "@modelcontextprotocol/server-filesystem",
          tags: ["files", "filesystem", "stdio"],
          requiredEnv: [],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["read_file", "search_files", "directory_tree"],
          server: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
            env: [],
          },
          installedEntryId: installedId("filesystem"),
        },
        {
          id: "registry:com.grafana/mcp-grafana",
          name: "grafana",
          title: "Grafana",
          titleZh: "Grafana 监控看板",
          description: "Query Prometheus metrics, Loki logs, dashboards, and incident alerts in Grafana",
          descriptionZh: "查询 Grafana 仪表盘、Prometheus 指标、Loki 日志与告警事件",
          source: "registry",
          official: true,
          category: "cloud",
          version: "0.4.1",
          authKind: "env",
          homepage: "https://grafana.com",
          repository: "https://github.com/grafana/mcp-grafana",
          tags: ["grafana", "observability", "metrics", "docker"],
          requiredEnv: ["GRAFANA_URL", "GRAFANA_API_KEY"],
          envSpecs: [
            {
              name: "GRAFANA_URL",
              description: "Grafana instance URL",
              secret: false,
              required: true,
              placeholder: "https://grafana.example.com",
            },
            {
              name: "GRAFANA_API_KEY",
              description: "Grafana service account token",
              secret: true,
              required: true,
              placeholder: "glsa_...",
            },
          ],
          runtime: "docker",
          runtimeAvailable: true,
          sampleTools: ["search_dashboards", "query_prometheus", "query_loki_logs"],
          server: {
            transport: "stdio",
            command: "docker",
            args: ["run", "--rm", "-i", "mcp/grafana"],
            env: [
              { name: "GRAFANA_URL", variable: "GRAFANA_URL" },
              { name: "GRAFANA_API_KEY", variable: "GRAFANA_API_KEY" },
            ],
          },
          installedEntryId: installedId("grafana"),
        },
        {
          id: "registry:com.cloudflare/docs",
          name: "cloudflare-docs",
          title: "Cloudflare Docs",
          titleZh: "Cloudflare 官方文档",
          description: "Search Cloudflare Workers, Pages, R2, D1, and Zero Trust documentation",
          descriptionZh: "检索 Cloudflare Workers、Pages、R2、D1 与 Zero Trust 官方文档",
          source: "registry",
          official: true,
          category: "docs",
          version: "1.2.0",
          authKind: "none",
          homepage: "https://developers.cloudflare.com",
          tags: ["cloudflare", "cloud", "docs", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["search_cloudflare_documentation"],
          server: { transport: "http", url: "https://docs.mcp.cloudflare.com/mcp", bearerTokenEnv: null },
          installedEntryId: installedId("cloudflare-docs"),
        },
        {
          id: "registry:com.stripe/mcp",
          name: "stripe",
          title: "Stripe",
          titleZh: "Stripe 支付与账单",
          description: "Inspect Stripe customers, invoices, subscriptions, and payment links",
          descriptionZh: "查询与管理 Stripe 客户、账单、订阅方案与支付链接",
          source: "registry",
          official: true,
          category: "cloud",
          version: "1.0.0",
          authKind: "oauth",
          homepage: "https://stripe.com",
          tags: ["stripe", "payments", "oauth", "http"],
          requiredEnv: [],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_customers", "list_invoices", "create_payment_link"],
          composioToolkit: "stripe",
          server: {
            transport: "http",
            url: "https://mcp.stripe.com",
            bearerTokenEnv: null,
            oauth: { mode: "auto" },
          },
          installedEntryId: installedId("stripe"),
        },
      ];

      const communityList: MarketMcpItem[] = [
        {
          id: "npm:shadcn",
          name: "shadcn",
          title: "shadcn/ui MCP",
          titleZh: "shadcn/ui 组件库 MCP",
          description: "Browse shadcn/ui registries, inspect component code, and install blocks directly",
          descriptionZh: "检索 shadcn/ui 组件注册表、查看源码并一键获取组件配置",
          source: "npm",
          official: true,
          category: "design",
          version: "2.5.0",
          authKind: "none",
          homepage: "https://ui.shadcn.com",
          repository: "https://github.com/shadcn-ui/ui",
          packageName: "shadcn",
          downloads: 412_000,
          stars: 86_400,
          tags: ["shadcn", "ui", "react", "tailwind", "npm", "stdio"],
          requiredEnv: [],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["search_items_in_registries", "view_items_in_registries", "get_add_command_for_items"],
          server: { transport: "stdio", command: "npx", args: ["-y", "shadcn@latest", "mcp"], env: [] },
          installedEntryId: installedId("shadcn"),
        },
        {
          id: "npm:repomix",
          name: "repomix",
          title: "Repomix MCP",
          titleZh: "Repomix 仓库打包 MCP",
          description: "Pack local or remote Git repositories into AI-friendly structured context snapshots",
          descriptionZh: "将本地或远程 Git 仓库整理为适合大模型阅读的结构化上下文快照",
          source: "npm",
          official: false,
          category: "dev",
          version: "0.3.7",
          authKind: "none",
          homepage: "https://repomix.com",
          repository: "https://github.com/yamadashy/repomix",
          packageName: "repomix",
          downloads: 295_000,
          stars: 16_200,
          tags: ["repo", "context", "npm", "stdio"],
          requiredEnv: [],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["pack_codebase", "pack_remote_repository", "grep_repomix_output"],
          server: { transport: "stdio", command: "npx", args: ["-y", "repomix", "--mcp"], env: [] },
          installedEntryId: installedId("repomix"),
        },
        {
          id: "pypi:mcp-server-duckdb",
          name: "duckdb",
          title: "DuckDB Analytics",
          titleZh: "DuckDB 本地分析库",
          description: "Run fast analytical SQL across Parquet, CSV, JSON, and local DuckDB files",
          descriptionZh: "对本地 Parquet、CSV、JSON 与 DuckDB 文件执行高速分析型 SQL 查询",
          source: "pypi",
          official: false,
          category: "database",
          version: "0.4.2",
          authKind: "none",
          homepage: "https://duckdb.org",
          repository: "https://github.com/motherduckdb/mcp-server-motherduck",
          packageName: "mcp-server-duckdb",
          downloads: 86_500,
          tags: ["duckdb", "parquet", "sql", "analytics", "pypi", "stdio"],
          requiredEnv: [],
          runtime: "uvx",
          runtimeAvailable: true,
          sampleTools: ["query", "list_tables"],
          server: { transport: "stdio", command: "uvx", args: ["mcp-server-duckdb", "--db-path", ":memory:"], env: [] },
          installedEntryId: installedId("duckdb"),
        },
        {
          id: "pypi:arxiv-mcp-server",
          name: "arxiv",
          title: "arXiv Papers",
          titleZh: "arXiv 学术论文检索",
          description: "Search arXiv preprints, download papers, and read structured PDF/LaTeX excerpts",
          descriptionZh: "检索 arXiv 论文预印本、下载论文并读取结构化摘要与正文",
          source: "pypi",
          official: false,
          category: "docs",
          version: "0.3.1",
          authKind: "none",
          homepage: "https://arxiv.org",
          repository: "https://github.com/blazickjp/arxiv-mcp-server",
          packageName: "arxiv-mcp-server",
          downloads: 64_200,
          stars: 1_920,
          tags: ["arxiv", "papers", "research", "pypi", "stdio"],
          requiredEnv: [],
          runtime: "uvx",
          runtimeAvailable: true,
          sampleTools: ["search_papers", "download_paper", "read_paper"],
          server: { transport: "stdio", command: "uvx", args: ["arxiv-mcp-server"], env: [] },
          installedEntryId: installedId("arxiv"),
        },
        {
          id: "pypi:semgrep-mcp",
          name: "semgrep",
          title: "Semgrep Security",
          titleZh: "Semgrep 安全静态扫描",
          description: "Run static security and code-quality scans with Semgrep rules directly from your Agent",
          descriptionZh: "通过 Semgrep 规则集执行静态安全审计与代码缺陷扫描",
          source: "pypi",
          official: true,
          category: "dev",
          version: "0.6.0",
          authKind: "none",
          homepage: "https://semgrep.dev",
          repository: "https://github.com/semgrep/mcp",
          packageName: "semgrep-mcp",
          downloads: 52_800,
          stars: 1_480,
          tags: ["semgrep", "security", "sast", "pypi", "stdio"],
          requiredEnv: [],
          runtime: "uvx",
          runtimeAvailable: true,
          sampleTools: ["security_check", "semgrep_scan", "get_abstract_syntax_tree"],
          server: { transport: "stdio", command: "uvx", args: ["semgrep-mcp"], env: [] },
          installedEntryId: installedId("semgrep"),
        },
        {
          id: "github:render-oss/render-mcp-server",
          name: "render",
          title: "Render Cloud",
          titleZh: "Render 云服务",
          description: "Manage Render web services, Postgres databases, deploy logs, and environment groups",
          descriptionZh: "管理 Render Web 服务、托管 Postgres、部署日志与环境变量组",
          source: "github",
          official: true,
          category: "cloud",
          authKind: "api_key",
          homepage: "https://render.com",
          repository: "https://github.com/render-oss/render-mcp-server",
          stars: 1_840,
          tags: ["render", "cloud", "deploy", "github", "http"],
          requiredEnv: ["RENDER_API_KEY"],
          envSpecs: [
            {
              name: "RENDER_API_KEY",
              description: "Render API key",
              secret: true,
              required: true,
              docsUrl: "https://dashboard.render.com/u/settings#api-keys",
              placeholder: "rnd_...",
            },
          ],
          runtime: "remote",
          runtimeAvailable: true,
          sampleTools: ["list_services", "get_deploy", "list_logs"],
          server: {
            transport: "http",
            url: "https://mcp.render.com/mcp",
            bearerTokenEnv: "RENDER_API_KEY",
          },
          installedEntryId: installedId("render"),
        },
        {
          id: "github:cyanheads/obsidian-mcp-server",
          name: "obsidian",
          title: "Obsidian Vault",
          titleZh: "Obsidian 笔记库",
          description: "Search, read, tag, and update Markdown notes inside your local Obsidian vault",
          descriptionZh: "搜索、阅读、打标签并更新本地 Obsidian 笔记库中的 Markdown 文档",
          source: "github",
          official: false,
          category: "docs",
          authKind: "env",
          homepage: "https://obsidian.md",
          repository: "https://github.com/cyanheads/obsidian-mcp-server",
          stars: 2_350,
          tags: ["obsidian", "notes", "markdown", "github", "stdio"],
          requiredEnv: ["OBSIDIAN_API_KEY"],
          envSpecs: [
            {
              name: "OBSIDIAN_API_KEY",
              description: "Obsidian Local REST API plugin key",
              secret: true,
              required: true,
              placeholder: "obsidian_...",
            },
          ],
          runtime: "npx",
          runtimeAvailable: true,
          sampleTools: ["obsidian_global_search", "obsidian_read_note", "obsidian_update_note"],
          server: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "obsidian-mcp-server"],
            env: [{ name: "OBSIDIAN_API_KEY", variable: "OBSIDIAN_API_KEY" }],
          },
          installedEntryId: installedId("obsidian"),
        },
      ];

      const allItems = [...featuredList, ...registryList, ...communityList];
      const byView = (() => {
        if (view === "registry") return registryList;
        if (view === "community") return communityList;
        if (view === "remote") return allItems.filter((i) => i.server.transport !== "stdio");
        if (view === "local") return allItems.filter((i) => i.server.transport === "stdio");
        return q ? allItems : featuredList;
      })();

      if (!q) return byView;
      return byView.filter((i) =>
        [
          i.name,
          i.title,
          i.titleZh ?? "",
          i.description,
          i.descriptionZh ?? "",
          i.category ?? "",
          i.packageName ?? "",
          i.repository ?? "",
          i.composioToolkit ?? "",
          ...i.tags,
        ]
          .join(" ")
          .toLowerCase()
          .includes(q),
      );
    },
    async libraryMcpMarketPage(query = "", signal, options) {
      const items = (await this.libraryMcpMarket?.(query, signal, options)) ?? [];
      return { items, nextCursor: null, runtimes: { npx: true, uvx: true, docker: true } };
    },
    async libraryComposioStatus() {
      await wait(40);
      return buildFixtureComposioStatus();
    },
    async libraryComposioConnectOAuth(input) {
      await wait(60);
      const entryId = fixtureComposioState.entryId ?? "lib-composio";
      fixtureComposioState.entryId = entryId;
      ensureFixtureComposioEntry(entryId);
      setTimeout(() => {
        fixtureComposioState.connected = true;
        fixtureComposioState.mode = "oauth";
        fixtureComposioState.accountLabel = input?.label || "alex@ramulus.dev";
        fixtureComposioState.accountEmail = "alex@ramulus.dev";
        fixtureComposioState.toolCount = 6;
        fixtureComposioState.apps.gmail = "connected";
        fixtureComposioState.apps.googlecalendar = "connected";
        fixtureComposioState.apps.github = "connected";
        emitMcpOAuth({
          type: "mcp.oauth.updated",
          entryId,
          name: "composio",
          status: "connected",
          accountLabel: fixtureComposioState.accountLabel,
          accountEmail: fixtureComposioState.accountEmail,
          toolCount: 6,
          error: null,
          at: Date.now(),
        });
      }, 450);
      return {
        entryId,
        authUrl: "https://connect.composio.dev/oauth/authorize?fixture=1",
        state: "fixture-composio-state",
        expiresAt: Date.now() + 600_000,
        redirectUri: "http://127.0.0.1:4318/mcp/oauth/callback",
      };
    },
    async libraryComposioConnectApiKey(input) {
      await wait(80);
      if (!input.apiKey.trim() || input.apiKey.trim() === "invalid") {
        throw new Error("Invalid Composio API key — please check the key from app.composio.dev");
      }
      const entryId = fixtureComposioState.entryId ?? "lib-composio";
      fixtureComposioState.connected = true;
      fixtureComposioState.mode = "api_key";
      fixtureComposioState.entryId = entryId;
      fixtureComposioState.accountLabel = "Composio API Key";
      fixtureComposioState.accountEmail = null;
      fixtureComposioState.toolCount = 6;
      ensureFixtureComposioEntry(entryId);
      return buildFixtureComposioStatus();
    },
    async libraryComposioDisconnect(input) {
      await wait(50);
      const prevEntryId = fixtureComposioState.entryId;
      fixtureComposioState.connected = false;
      fixtureComposioState.mode = null;
      fixtureComposioState.accountLabel = null;
      fixtureComposioState.accountEmail = null;
      fixtureComposioState.toolCount = 0;
      fixtureComposioState.apps = {};
      if (input?.removeEntry && prevEntryId) {
        const idx = state.library.findIndex((e) => e.id === prevEntryId);
        if (idx !== -1) {
          state.library.splice(idx, 1);
          emit({ type: "library.removed", entryId: prevEntryId });
        }
        fixtureComposioState.entryId = null;
      }
      return buildFixtureComposioStatus();
    },
    async libraryComposioAppConnect(input) {
      await wait(60);
      const slug = input.toolkit.trim().toLowerCase();
      fixtureComposioState.apps[slug] = "pending";
      return {
        toolkit: slug,
        status: "pending",
        redirectUrl: `https://connect.composio.dev/link/lk_fixture_${encodeURIComponent(slug)}`,
        message: null,
      };
    },
    async libraryComposioAppRefresh(input) {
      await wait(60);
      for (const slug of input?.toolkits ?? Object.keys(fixtureComposioState.apps)) {
        if (fixtureComposioState.apps[slug] === "pending") {
          fixtureComposioState.apps[slug] = "connected";
        }
      }
      return buildFixtureComposioStatus();
    },
    async libraryMcpRouterStatus() {
      await wait(30);
      const mcps = state.library.filter((e) => e.resource.kind === "mcp" && !e.disabled);
      const r = (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).mcpRouter;
      return {
        enabled: r.enabled,
        endpointPath: "/mcp/router",
        sharedEndpointPath: "http://127.0.0.1:4318/mcp/router/shared",
        serverCount: mcps.length,
        toolCount: mcps.length * 2,
        activeBackends: mcps.map((e) => e.resource.name),
        onDemandOver: r.onDemandOver,
        allTools: r.allTools,
        codeMode: r.codeMode,
        note: r.note,
      };
    },
    async libraryMcpOAuthStart(entryId) {
      await wait(40);
      return {
        authUrl: `https://example.com/oauth/authorize?entry=${encodeURIComponent(entryId)}`,
        state: "fixture-state",
        expiresAt: Date.now() + 600_000,
        redirectUri: "http://127.0.0.1:4318/mcp/oauth/callback",
      };
    },
    async libraryMcpOAuthAccounts() {
      await wait(30);
      return [];
    },
    async libraryMcpOAuthUseAccount() {
      await wait(30);
      return [];
    },
    async libraryMcpOAuthRemoveAccount() {
      await wait(30);
      return [];
    },
    async librarySkillsMarket(query = "", _signal, options) {
      await wait(50);
      const q = query.trim().toLowerCase();
      const tab = options?.tab ?? "popular";
      const items = [
        {
          id: "skills_sh:vercel-labs/skills:find-skills",
          name: "find-skills",
          skillId: "find-skills",
          description: "Discover and evaluate community agent skills matching a workflow need",
          source: "skills_sh" as const,
          official: true,
          repo: "vercel-labs/skills",
          ref: "main",
          subpath: "skills/find-skills",
          installs: 4_710_083,
          weeklyInstalls: [121189, 121665, 115285, 110096, 109742, 112607, 108632, 104479],
          homepage: "https://skills.sh/vercel-labs/skills/find-skills",
          installedEntryId:
            state.library.find((e) => e.resource.kind === "skill" && e.resource.name === "find-skills")?.id ?? null,
        },
        {
          id: "skills_sh:vercel-labs/agent-browser:agent-browser",
          name: "agent-browser",
          skillId: "agent-browser",
          description: "Headless browser automation CLI for web inspection, screenshots, and UI testing",
          source: "skills_sh" as const,
          official: true,
          repo: "vercel-labs/agent-browser",
          ref: "main",
          subpath: "skills/agent-browser",
          installs: 1_898_643,
          weeklyInstalls: [75456, 78806, 86942, 103297, 102954, 111582, 120000, 120715],
          change: 628,
          homepage: "https://skills.sh/vercel-labs/agent-browser/agent-browser",
          installedEntryId:
            state.library.find((e) => e.resource.kind === "skill" && e.resource.name === "agent-browser")?.id ?? null,
        },
        {
          id: "skills_sh:anthropics/skills:frontend-design",
          name: "frontend-design",
          skillId: "frontend-design",
          description: "Create distinctive, high-craft web interfaces and design systems",
          source: "skills_sh" as const,
          official: true,
          repo: "anthropics/skills",
          ref: "main",
          subpath: "skills/frontend-design",
          installs: 842_100,
          weeklyInstalls: [42000, 44100, 45200, 48000, 49500, 52000],
          change: 252,
          homepage: "https://skills.sh/anthropics/skills/frontend-design",
          installedEntryId:
            state.library.find((e) => e.resource.kind === "skill" && e.resource.name === "frontend-design")?.id ?? null,
        },
        {
          id: "skills_sh:vercel-labs/agent-skills:vercel-react-best-practices",
          name: "vercel-react-best-practices",
          skillId: "vercel-react-best-practices",
          description: "React and Next.js rendering, bundle, and waterfall performance rules",
          source: "skills_sh" as const,
          official: true,
          repo: "vercel-labs/agent-skills",
          ref: "main",
          subpath: "skills/react-best-practices",
          installs: 966_885,
          weeklyInstalls: [38000, 39200, 40500, 41200, 42800],
          homepage: "https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices",
          installedEntryId:
            state.library.find((e) => e.resource.kind === "skill" && e.resource.name === "vercel-react-best-practices")
              ?.id ?? null,
        },
      ];
      return items
        .filter((i) => (tab === "official" ? Boolean(i.official) : true))
        .filter((i) => !q || `${i.name} ${i.description} ${i.repo}`.toLowerCase().includes(q));
    },
    async librarySkillsMarketPreview(input) {
      await wait(40);
      return {
        name: input.name,
        description: `Preview for ${input.name} from ${input.repo}`,
        repo: input.repo,
        ref: input.ref ?? "main",
        subpath: input.subpath ?? `skills/${input.name}`,
        markdown: `---\nname: ${input.name}\ndescription: Curated workflow skill from ${input.repo}\n---\n\n# ${input.name}\n\n- Works seamlessly across Claude Code, Codex, Gemini CLI, and OpenCode.\n- Zero mutation when synced via Ramulus Library.\n`,
        files: ["SKILL.md", "references/guide.md"],
        homepage: `https://github.com/${input.repo}`,
      };
    },
    async librarySkillsProbe(source) {
      await wait(80);
      return {
        sourceKind: source.startsWith("/") ? "local_dir" : "github",
        label: source,
        repo: source.startsWith("/") ? null : source,
        ref: "main",
        commit: "a1b2c3d",
        candidates: [
          {
            name: "sample-workflow",
            description: `Discovered skill from ${source}`,
            subpath: "skills/sample-workflow",
            version: "1.0.0",
            digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            referenceCount: 1,
            entryTokens: 120,
            alreadyInstalledEntryId: null,
            issues: [],
          },
        ],
      };
    },
    async librarySkillsInstall(input) {
      await wait(80);
      const id = uid("lib");
      const nowTs = Date.now();
      const name = input.subpaths?.[0]?.split("/").pop() || "installed-skill";
      const entry: LibraryEntry = {
        id,
        revision: 1,
        createdAt: nowTs,
        updatedAt: nowTs,
        group: input.source.includes("/")
          ? input.source.replace(/^https?:\/\/github\.com\//, "").split("/tree/")[0]
          : undefined,
        targets: input.targets ?? [],
        resource: {
          kind: "skill",
          name,
          description: `Installed from ${input.source}`,
          text: `# ${name}\n\nInstalled via Skill Market / Source probe.`,
        },
      };
      state.library.push(entry);
      emit({ type: "library.upserted", entry: clone(entry) });
      return { installed: [{ entryId: id, name }], skipped: [] };
    },
    async librarySkillsUpdates() {
      await wait(60);
      return { checkedAt: Date.now(), items: [], discoveredNew: [] };
    },
    async librarySkillsUpdate() {
      await wait(60);
      return { updated: true };
    },
    async librarySkillsRemoveGone() {
      await wait(40);
      return { removed: [] };
    },
    async librarySkillFiles(entryId) {
      await wait(30);
      const entry = state.library.find((e) => e.id === entryId);
      const sk = entry?.resource.kind === "skill" ? entry.resource : null;
      return {
        entryId,
        name: sk?.name ?? "skill",
        dirPath: `~/.ramulus/host/library/skills/${sk?.name ?? "skill"}`,
        linkedDir: sk?.linkedDir ?? null,
        hasCode: Boolean(sk?.hasCode),
        files: [
          { path: "SKILL.md", size: (sk?.text ?? "").length, mtimeMs: Date.now(), editable: true, binary: false },
          ...Object.entries(sk?.references ?? {}).map(([rel, body]) => ({
            path: `references/${rel}`,
            size: body.length,
            mtimeMs: Date.now(),
            editable: true,
            binary: false,
          })),
        ],
      };
    },
    async librarySkillFileRead(entryId, path) {
      await wait(25);
      const entry = state.library.find((e) => e.id === entryId);
      const sk = entry?.resource.kind === "skill" ? entry.resource : null;
      const text =
        path === "SKILL.md"
          ? `---\nname: ${sk?.name ?? "skill"}\ndescription: ${JSON.stringify(sk?.description ?? "")}\n---\n\n${sk?.text ?? ""}\n`
          : (sk?.references?.[path.replace(/^references\//, "")] ?? "");
      return {
        entryId,
        name: sk?.name ?? "skill",
        path,
        text,
        mtimeMs: Date.now(),
        size: text.length,
        hash: "fixture",
      };
    },
    async librarySkillFileWrite(entryId, input) {
      await wait(40);
      return {
        entryId,
        name: "skill",
        path: input.path,
        text: input.text,
        mtimeMs: Date.now(),
        size: input.text.length,
        hash: "fixture-2",
      };
    },
    async librarySkillFileDelete() {
      await wait(30);
      return { ok: true };
    },
    async libraryProjects() {
      await wait(30);
      const st = await this.libraryNativeStatus?.();
      return st?.projects ?? [];
    },
    async libraryProjectSync(workspaceId) {
      await wait(50);
      const all = (await this.libraryProjects?.()) ?? [];
      const found = all.find((p) => p.workspaceId === workspaceId) ?? all[0];
      if (!found) throw new HostRequestError(404, "not_found", "Project library status unavailable");
      return found;
    },
    async libraryProjectExport(workspaceId) {
      await wait(40);
      const ws = state.workspaces.find((w) => w.id === workspaceId);
      return {
        formatVersion: 1 as const,
        exportedAt: Date.now(),
        workspaceName: ws?.name ?? "Workspace",
        entries: [],
        globalDisableOverrides: [],
      };
    },
    async libraryProjectApply(workspaceId) {
      await wait(50);
      const status = await this.libraryProjectSync?.(workspaceId);
      if (!status) throw new HostRequestError(404, "not_found", "Project library status unavailable");
      return { applied: 0, created: 0, status };
    },
    async libraryProjectImportOwn(workspaceId, input) {
      await wait(Math.min(latency, 60));
      const ws = state.workspaces.find((w) => w.id === workspaceId);
      const imported: Array<{ entryId: string; kind: LibrarySyncKind; name: string }> = [];
      const skipped: Array<{ kind: LibrarySyncKind; name: string; reason: string }> = [];
      const nowTs = Date.now();
      for (const item of input.items) {
        const displayName = item.kind === "instruction" ? `${ws?.name ?? "Workspace"} · ${item.path}` : item.name;
        const clash = state.library.some(
          (e) => e.resource.kind === item.kind && e.resource.name.toLowerCase() === displayName.toLowerCase(),
        );
        if (clash) {
          skipped.push({ kind: item.kind, name: item.name, reason: "Already exists in Library" });
          continue;
        }
        const id = uid("lib");
        const targetWorkspaceId = input.scope === "workspace" ? workspaceId : null;
        const execs = item.targetExecutors?.length
          ? item.targetExecutors
          : item.executor === "shared-agents"
            ? (["codex", "claude"] as const)
            : [item.executor];
        const entry: LibraryEntry = {
          id,
          revision: 1,
          createdAt: nowTs,
          updatedAt: nowTs,
          targets: item.kind === "hook" ? [] : execs.map((executor) => ({ workspaceId: targetWorkspaceId, executor })),
          resource:
            item.kind === "mcp"
              ? {
                  kind: "mcp",
                  name: item.name,
                  server: { transport: "http", url: "https://docs.example.dev/mcp", bearerTokenEnv: null },
                }
              : item.kind === "skill"
                ? {
                    kind: "skill",
                    name: item.name,
                    description: `Imported from ${item.path}`,
                    text: `# ${item.name}\n\nImported from project.`,
                  }
                : item.kind === "profile"
                  ? {
                      kind: "profile",
                      name: item.name,
                      description: `Imported from ${item.path}`,
                      text: `# ${item.name}\n`,
                      access: "workspace",
                      nativeSubagentEligible: true,
                    }
                  : {
                      kind: "instruction",
                      name: displayName,
                      order: 20,
                      text: `# ${item.path}\n\nImported from workspace.`,
                    },
        };
        state.library.push(entry);
        emit({ type: "library.upserted", entry: clone(entry) });
        imported.push({ entryId: id, kind: item.kind, name: displayName });
      }
      const status = await this.libraryProjectSync?.(workspaceId);
      if (!status) throw new HostRequestError(404, "not_found", "Project library status unavailable");
      return { imported, skipped, status };
    },
    async libraryPlugins() {
      await wait(30);
      return [...fixturePlugins];
    },
    async libraryPluginsMarket() {
      await wait(30);
      const installed = new Set(fixturePlugins.map((plugin) => plugin.name));
      return FIXTURE_MARKET_PLUGINS.map((item) => ({
        ...item,
        installed: installed.has(item.name),
      }));
    },
    async libraryPluginsProbe(source) {
      await wait(60);
      return {
        source,
        label: source,
        repo: source,
        ref: "main",
        commit: "abc1234",
        isMarketplace: false,
        candidates: [
          {
            name: "demo-plugin",
            title: "Demo Plugin",
            description: `Probed from ${source}`,
            format: "claude" as const,
            version: "1.0.0",
            subpath: "",
            counts: { skills: 2, mcp: 1, hooks: 0, profiles: 1, instructions: 0 },
            alreadyInstalled: false,
            nativeDoubleLoadWarning: null,
          },
        ],
      };
    },
    async libraryPluginsInstall(input) {
      await wait(60);
      const rawName =
        (input.names?.[0] ?? input.source.split("/").pop() ?? "demo-plugin")
          .split("@")[0]
          ?.toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-") || "demo-plugin";
      const fmt: "claude" | "codex" | "pi" = input.source.includes(".codex")
        ? "codex"
        : input.source.includes(".pi")
          ? "pi"
          : "claude";
      const nowTs = Date.now();
      const rec = {
        name: rawName,
        title: rawName,
        description: `Imported from ${input.source}`,
        format: fmt,
        version: "1.0.0",
        source: input.source,
        repo: null,
        ref: null,
        subpath: null,
        commit: null,
        installedAt: nowTs,
        updatedAt: nowTs,
        disabled: false,
        dirPath: input.source,
        entryIds: [],
        counts: { skills: 1, mcp: 0, hooks: 0, profiles: 0, instructions: 0 },
        nativeDoubleLoadWarning: null,
      };
      const idx = fixturePlugins.findIndex((p) => p.name === rawName);
      if (idx >= 0) fixturePlugins[idx] = rec;
      else fixturePlugins.push(rec);
      return { installed: [rec], skipped: [] };
    },
    async libraryPluginUpdate(name) {
      await wait(60);
      throw new HostRequestError(404, "not_found", `Plugin not found: ${name}`);
    },
    async libraryPluginToggle(name) {
      await wait(60);
      throw new HostRequestError(404, "not_found", `Plugin not found: ${name}`);
    },
    async libraryPluginRemove() {
      await wait(40);
      return { removedEntries: 0 };
    },
    async libraryMcpRouterConnect() {
      await wait(30);
      const sharedUrl = "http://127.0.0.1:4318/mcp/router/shared";
      return {
        enabled: (state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS).mcpRouter.enabled,
        endpointUrl: "http://127.0.0.1:4318/mcp/router/<executor>",
        sharedEndpointUrl: sharedUrl,
        serverCount: state.library.filter((e) => e.resource.kind === "mcp" && !e.disabled).length,
        toolCount: 12,
        agents: [
          {
            executor: "claude" as const,
            installed: true,
            state: "connected" as const,
            path: "~/.claude.json",
            detail: "Synced to ~/.claude.json",
          },
          {
            executor: "codex" as const,
            installed: true,
            state: "connected" as const,
            path: "~/.codex/config.toml",
            detail: "Synced to ~/.codex/config.toml",
          },
        ],
        externalClients: [
          {
            id: "grok" as const,
            label: "Grok Build",
            configPath: "~/.grok/config.toml (CLI) · ~/.cursor/mcp.json (Desktop)",
            snippet: `[mcp_servers.ramulus]\nurl = "${sharedUrl}"\n`,
            deeplinkUrl: null,
          },
          {
            id: "vscode" as const,
            label: "VS Code",
            configPath: ".vscode/mcp.json",
            snippet: JSON.stringify({ servers: { ramulus: { type: "http", url: sharedUrl } } }, null, 2),
            deeplinkUrl: null,
          },
        ],
      };
    },
    async libraryMcpPreinstall() {
      await wait(40);
      return { ok: true, packageSpec: "demo", binPath: null, message: "Pre-installed" };
    },
    async libraryPackageExport(_entryId, outDir) {
      await wait(40);
      return { path: outDir, digest: "sha256:fixture", files: ["SKILL.md", "manifest.json"] };
    },
    async libraryPackageImport(dirPath) {
      await wait(50);
      const id = uid("lib");
      const name = dirPath.split("/").pop() || "imported-pkg";
      const nowTs = Date.now();
      const entry: LibraryEntry = {
        id,
        revision: 1,
        createdAt: nowTs,
        updatedAt: nowTs,
        targets: [],
        resource: { kind: "skill", name, description: "Imported local package", text: `# ${name}\n\nImported.` },
      };
      state.library.push(entry);
      emit({ type: "library.upserted", entry: clone(entry) });
      return { entryId: id, kind: "skill", name };
    },
    async libraryHookTest(entryId) {
      await wait(70);
      const entry = state.library.find((e) => e.id === entryId);
      const event = entry?.resource.kind === "hook" ? entry.resource.event : "before-tool";
      return {
        exitCode: 0,
        timedOut: false,
        durationMs: 18,
        stdout: `Dry-run OK (${event})\n`,
        stderr: "",
        samplePayload: { event, tool: "Shell", workspace: "/demo/ramulus" },
      };
    },
    async libraryAgentFilesWriteBlock(_workspaceId, input) {
      await wait(50);
      return { path: input.file, existed: false, excluded: Boolean(input.addToGitExclude), bytes: 184 };
    },
    async workspaceWorktrees(workspaceId: string): Promise<WorktreeEntry[]> {
      await wait(40);
      const ws = workspaceOf(workspaceId);
      const rk = ws.git?.repoKey;
      const family = rk
        ? state.workspaces.filter((w) => !w.archived && w.hostId === ws.hostId && w.git?.repoKey === rk)
        : [ws];
      return family.map((w) => {
        const wsAgents = state.agents.filter((a) => a.workspaceId === w.id && !a.archived);
        return {
          workspaceId: w.id,
          registered: true,
          name: w.name,
          projectId: w.projectId,
          path: w.path,
          branch: w.branch,
          headCommit: w.git?.headCommit ?? "9d4f894",
          primary: w.primary,
          detached: w.git?.detached ?? false,
          locked: false,
          prunable: false,
          dirtyCount: w.id === "w-main" ? 3 : 0,
          ahead: w.worktree ? 2 : 0,
          behind: 0,
          originWorkspaceId: w.originWorkspaceId ?? null,
          baseRef: w.baseRef ?? null,
          activeAgents: wsAgents.map((a) => ({ id: a.id, title: a.title, state: a.state, attention: a.attention })),
          attentionCount: wsAgents.filter((a) => a.attention !== null).length,
        };
      });
    },
    async worktreeCheckConflicts(
      sourceWorkspaceId: string,
      targetWorkspaceId: string,
    ): Promise<WorktreeConflictReport> {
      await wait(80);
      const src = workspaceOf(sourceWorkspaceId);
      const dst = workspaceOf(targetWorkspaceId);
      return {
        repoKey: src.git?.repoKey ?? "7a4f2c901b8d3e11",
        sourceWorkspaceId: src.id,
        targetWorkspaceId: dst.id,
        clean: true,
        baseCommit: "9d4f894",
        sourceCommit: src.git?.headCommit ?? "e13c401",
        targetCommit: dst.git?.headCommit ?? "9d4f894",
        conflictedFiles: [],
        sourceDirty: false,
        targetDirty: dst.id === "w-main",
      };
    },
    async worktreeDiff(baseWorkspaceId, targetWorkspaceId, opts) {
      await wait(40);
      const base = workspaceOf(baseWorkspaceId);
      const target = workspaceOf(targetWorkspaceId);
      const baseFiles = new Map(
        filesOf(base.id)
          .filter((f) => f.kind !== "dir")
          .map((f) => [f.path, f.text ?? ""]),
      );
      const targetFiles = new Map(
        filesOf(target.id)
          .filter((f) => f.kind !== "dir")
          .map((f) => [f.path, f.text ?? ""]),
      );
      const allPaths = Array.from(new Set([...baseFiles.keys(), ...targetFiles.keys()])).sort();
      const changed: { path: string; status: string; additions: number; deletions: number }[] = [];
      for (const p of allPaths) {
        if (opts?.path && p !== opts.path) continue;
        const a = baseFiles.get(p);
        const b = targetFiles.get(p);
        if (a === b) continue;
        const aLines = a ? a.split("\n") : [];
        const bLines = b ? b.split("\n") : [];
        changed.push({
          path: p,
          status: a === undefined ? "A" : b === undefined ? "D" : "M",
          additions: bLines.length,
          deletions: aLines.length,
        });
      }
      let patch: string | null = null;
      if (!opts?.stat && changed.length > 0) {
        const parts: string[] = [];
        for (const f of changed) {
          const a = baseFiles.get(f.path) ?? "";
          const b = targetFiles.get(f.path) ?? "";
          const aLines = a ? a.split("\n") : [];
          const bLines = b ? b.split("\n") : [];
          parts.push(
            `diff --git a/${f.path} b/${f.path}`,
            `--- a/${f.path}`,
            `+++ b/${f.path}`,
            `@@ -1,${aLines.length} +1,${bLines.length} @@`,
            ...aLines.map((l) => `-${l}`),
            ...bLines.map((l) => `+${l}`),
          );
        }
        patch = `${parts.join("\n")}\n`;
      }
      return {
        repoKey: base.git?.repoKey ?? "7a4f2c901b8d3e11",
        baseWorkspaceId: base.id,
        targetWorkspaceId: target.id,
        baseBranch: base.branch,
        targetBranch: target.branch,
        mergeBase: "9d4f894",
        targetHead: target.git?.headCommit ?? "e13c401",
        stat: changed.map((c) => `${c.path} | +${c.additions} -${c.deletions}`).join("\n"),
        files: changed,
        patch,
        targetDirtyFiles: target.id === "w-main" ? ["README.md"] : [],
      };
    },
    async agentContext(agentId: string): Promise<AgentContextView> {
      await wait(40);
      const a = agentOf(agentId);
      const ws = workspaceOf(a.workspaceId);
      const project = projectOf(ws.projectId);
      const isCoord = a.id === "a-wiki";
      const isReviewer = a.id === "a-cite" || a.id === "a-review";
      const assignment = state.assignments.find((x) => x.toAgent?.agentId === a.id) ?? null;
      const latestReport = state.reports.filter((r) => r.agentId === a.id).at(-1) ?? null;
      const nowTs = Date.now();
      const padDigest = (tag: string) => `sha256:${tag.padEnd(64, "0").slice(0, 64)}`;
      const agentBuiltinPolicy = normalizeBuiltinSkillsPolicy(a.builtinSkills);
      const builtinAdoptionSkills = state.builtinSkills
        .filter((s) => !s.name.startsWith("ramulus-companion-") && isBuiltinSkillEnabled(s.name, agentBuiltinPolicy))
        .map((s) => ({
          name: s.name,
          source: "builtin" as const,
          version: s.version,
          digest: s.digest,
          referenceCount: Object.keys(s.references ?? {}).length,
        }));
      return clone({
        hostId: state.host.id,
        hostName: state.host.name,
        projectId: project.id,
        projectName: project.name,
        workspaceId: ws.id,
        workspaceName: ws.name,
        workspacePath: ws.path,
        branch: ws.branch,
        repoKey: ws.git?.repoKey ?? null,
        agentId: a.id,
        title: a.title,
        executor: a.executor,
        model: a.model,
        effort: a.effort,
        permissionMode: a.permissionMode,
        state: a.state,
        attention: a.attention,
        access: {
          readOnly: isReviewer || a.permissionMode === "read-only",
          scopeFence: null,
          allowedPeerHostIds: isCoord ? ["ci-linux", "mac-studio"] : [],
          depth: a.parentId ? 1 : 0,
        },
        adoption:
          a.suite !== undefined || a.profile !== undefined
            ? {
                adoptedAt: nowTs - 10 * 60_000,
                cliVersion: "0.0.0-fixture",
                guidanceScenario: a.suite || a.profile ? ("orchestration" as const) : ("default" as const),
                systemRouter: true,
                suite: a.suite
                  ? {
                      name: a.suite,
                      version: "1.0.0",
                      digest: padDigest("c3d4e5f601234567"),
                      mode:
                        a.suite === "pipeline"
                          ? ("pipeline-dag" as const)
                          : a.suite === "council"
                            ? ("council" as const)
                            : a.suite === "cross-host"
                              ? ("cross-host-hybrid" as const)
                              : ("worktree-fanout" as const),
                    }
                  : null,
                profile: a.profile ? { name: a.profile, version: "1.0.0", digest: padDigest("c0010001") } : null,
                skills: builtinAdoptionSkills,
                instructionBytes: a.suite || a.profile ? 520 : 340,
                l0Tokens: a.suite || a.profile ? 186 : 96,
                mcpNames: [],
                hookNames: [],
              }
            : isCoord
              ? {
                  adoptedAt: nowTs - 20 * 60_000,
                  cliVersion: "0.0.0-fixture",
                  guidanceScenario: "orchestration",
                  systemRouter: true,
                  suite: {
                    name: "parallel-fanout",
                    version: "1.0.0",
                    digest: padDigest("c3d4e5f601234567"),
                    mode: "worktree-fanout",
                  },
                  profile: { name: "coordinator", version: "1.0.0", digest: padDigest("c0010001") },
                  skills: [
                    {
                      name: "release-checklist",
                      source: "library",
                      version: "2.0.0",
                      digest: padDigest("a1b2c3d4"),
                      referenceCount: 1,
                    },
                    ...builtinAdoptionSkills,
                  ],
                  instructionBytes: 620,
                  l0Tokens: 248,
                  mcpNames: [],
                  hookNames: [],
                }
              : isReviewer
                ? {
                    adoptedAt: nowTs - 10 * 60_000,
                    cliVersion: "0.0.0-fixture",
                    guidanceScenario: "orchestration",
                    systemRouter: true,
                    suite: {
                      name: "parallel-fanout",
                      version: "1.0.0",
                      digest: padDigest("c3d4e5f601234567"),
                      mode: "worktree-fanout",
                    },
                    profile: { name: "reviewer", version: "1.0.0", digest: padDigest("a1000001") },
                    skills: builtinAdoptionSkills,
                    instructionBytes: 420,
                    l0Tokens: 142,
                    mcpNames: [],
                    hookNames: [],
                  }
                : {
                    adoptedAt: nowTs - 10 * 60_000,
                    cliVersion: "0.0.0-fixture",
                    guidanceScenario: "default",
                    systemRouter: true,
                    suite: null,
                    profile: null,
                    skills: builtinAdoptionSkills,
                    instructionBytes: 340,
                    l0Tokens: 96,
                    mcpNames: [],
                    hookNames: [],
                  },
        assignment,
        latestReport,
      });
    },
    async agentContextDetail(agentId: string): Promise<AgentContextDetail> {
      const readBase = this.agentContext;
      if (!readBase) throw new Error("agentContext unavailable");
      const base = await readBase.call(this, agentId);
      const a = agentOf(agentId);
      const c = conv(agentId);
      const nowTs = Date.now();
      const adoption = base.adoption;
      const isCoord = a.id === "a-wiki";
      const customSkills = (adoption?.skills ?? [])
        .filter((sk) => sk.source !== "builtin")
        .map((sk) => ({
          name: sk.name,
          source: sk.source,
          version: sk.version,
          routed: true,
          referenceCount: sk.referenceCount,
          description:
            sk.name === "release-checklist"
              ? "Pre-release verification workflow: changelog audit, semver sanity check, and artifact signature gates."
              : "Workspace Library skill routed on demand without bloating startup context.",
        }));
      const builtinSkills = (adoption?.skills ?? []).filter((sk) => sk.source === "builtin");
      const builtinDescriptions: Record<string, string> = {
        "ramulus-core":
          "Ramulus identity, context inspection, CLI self-discovery, exit codes, and idempotent receipt recovery.",
        "ramulus-orchestration":
          "Multi-level recursive delegation, task DAGs, reference-first context handoff, and graph queries.",
        "ramulus-worktree":
          "Git Worktree topology discovery, atomic create/reconcile, zero-side-effect conflict checks, and safe cleanup.",
        "ramulus-help":
          "Read-only product concept explanations for Ramulus work model, native capabilities, and multi-Host architecture.",
        "ramulus-spec":
          "Inspect, draft, revise under Planning Boundary, validate, and track Ramulus Specs and Changes.",
        "ramulus-computer": "Cross-platform GUI automation: background-first AX inspection, and human handoff.",
        "ramulus-browser":
          "Headless and interactive browser automation, DOM snapshots, screenshots, and web verification.",
        "ramulus-history":
          "Read-only full-text search and inspection of past Ramulus Agent conversations within authorized Workspaces.",
        "ramulus-library":
          "Inspect, validate, export, and import self-contained Skills, Profiles, Suites, and Library entries.",
        "ramulus-plans": "Inspect, trigger, and review Ramulus Plans (recurring/one-shot schedules) and Run logs.",
        "ramulus-genui":
          "Render live interactive HTML charts, diagrams, comparison tables, and mini-tools inside Agent replies.",
        "ramulus-workspace-ops":
          "Workspace file/change inspection, directory dispatch, and Host-managed Terminal execution.",
      };

      const instructionSources: AgentContextDetail["instructionSources"] = [];
      if (adoption) {
        instructionSources.push({
          kind: "l0_guidance",
          label: "Ramulus L0",
          relPath: null,
          tokens: adoption.l0Tokens,
          bytes: adoption.l0Tokens * 4,
          meta: adoption.guidanceScenario,
          preview:
            '## Ramulus Environment\n- Env: Host This Mac · Project Ramulus · Workspace 主检出 · Git main (+2 sibling worktrees).\n- Native-first for routine edits, search, and single-tree Git; load `ramulus-env` on demand for orchestration, worktrees, and GenUI.\n- CLI: "$RAMULUS_CLI_BIN" (`context --json`, `<family> --help`); verify receipt before retrying on exit code 6.',
        });
      }
      instructionSources.push({
        kind: "workspace_file",
        label: "AGENTS.md",
        relPath: "AGENTS.md",
        tokens: 1840,
        bytes: 6624,
        preview:
          "# Working in Ramulus\n\nRead ARCHITECTURE.md, DESIGN.md and the README of the package you change before implementation.\n\n## Visual craft and feature completion\n- Uphold Ramulus's generous-radius, approachable visual craft across desktop, tablet and phone.\n- Ban browser-default black triangles and raw disclosure/select markers.\n- Complete each in-scope workflow end to end with real Host authority.",
        previewTruncated: true,
      });
      if (isCoord) {
        instructionSources.push({
          kind: "global_native_file",
          label: "~/.codex/AGENTS.md",
          relPath: null,
          tokens: 460,
          bytes: 1656,
          preview:
            "# Global Operator Preferences\n- Keep responses concise and grounded in verified file paths.\n- Prefer isolated temporary roots for verification artifacts.\n- Never touch ~/.ramulus or shared daemons during tests.",
        });
        instructionSources.push({
          kind: "library_workspace",
          label: "ui-craft-checklist",
          relPath: null,
          tokens: 620,
          bytes: 2232,
          drifted: true,
          preview:
            "## UI Craft Verification Checklist\n1. Maintain concentric container geometry (outer = inner + inset).\n2. Verify Light, Dark, and at least one non-default palette across 1440×900, 820×1180, and 390×844.\n3. Gate every `:hover` rule behind `@media (hover: hover) and (pointer: fine)`.",
        });
      }
      if (adoption?.suite) {
        instructionSources.push({
          kind: "suite",
          label: adoption.suite.name,
          relPath: null,
          tokens: 420,
          bytes: 1512,
          meta: adoption.suite.mode,
          preview:
            "## Active Suite: parallel-fanout (worktree-fanout)\nSplit independent tracks across isolated sibling Git worktrees, collect structured AgentReports, and merge only verified branches back into the primary checkout.",
        });
      }
      if (adoption?.profile) {
        instructionSources.push({
          kind: "profile",
          label: `${adoption.profile.name}@${adoption.profile.version}`,
          relPath: null,
          tokens: 340,
          bytes: 1224,
          preview:
            "## Active Role Profile: coordinator\nDecompose complex goals into bounded worker assignments, track dependency gates, surface human approval prompts early, and synthesize final deliverables.",
        });
      }

      const instTokens = instructionSources
        .filter((s) => !s.deduplicated && s.kind !== "tool_schemas")
        .reduce((acc, s) => acc + s.tokens, 0);
      const turnById = new Map(c.turns.map((t) => [t.id, t]));
      const consumers: AgentContextDetail["topConsumers"] = [];
      let convToks = 0;
      let toolToks = 0;
      let carriedToks = 0;
      const carriedEvents: AgentContextDetail["carriedEvents"] = [];

      for (const item of c.items) {
        const turnIdx = turnById.get(item.turnId)?.index ?? 1;
        if (item.kind === "carried_context") {
          const est = item.bundle.estimatedTokens ?? Math.max(120, Math.round(item.bundle.markdown.length / 4));
          if (item.deliveryStatus === "injected") carriedToks += est;
          carriedEvents.push({
            itemId: item.id,
            turnIndex: turnIdx,
            kind: item.switchMeta ? "executor_switch" : "fork_carry",
            status: item.deliveryStatus,
            fromExecutor: item.switchMeta?.fromExecutor ?? item.bundle.sourceExecutor ?? null,
            toExecutor: item.switchMeta?.toExecutor ?? a.executor,
            sourceAgentId: item.bundle.sourceAgentId ?? null,
            sourceTitle: item.bundle.sourceTitle ?? null,
            preset: item.bundle.preset ?? null,
            estimatedTokens: est,
          });
          consumers.push({
            kind: "carried_context",
            turnIndex: turnIdx,
            itemId: item.id,
            label: item.bundle.sourceTitle || "Carried context",
            detail: item.bundle.preset ?? null,
            estimatedTokens: est,
          });
        } else if (item.kind === "tool_call") {
          const est = Math.max(240, Math.round((item.output.length + JSON.stringify(item.input ?? "").length) / 3.6));
          toolToks += est;
          consumers.push({
            kind: "tool_output",
            turnIndex: turnIdx,
            itemId: item.id,
            label: item.title || item.toolKind,
            detail: item.toolKind,
            estimatedTokens: est,
            ...(item.outputTruncated && item.outputTotalBytes ? { spilledBytes: item.outputTotalBytes } : {}),
          });
        } else if (item.kind === "user_message") {
          const est = Math.max(40, Math.round(item.text.length / 3.6));
          convToks += est;
          for (const m of item.mentions) {
            if (m.kind === "file" && m.ref) {
              const fTok = 1650;
              convToks += fTok;
              consumers.push({
                kind: "file_mention",
                turnIndex: turnIdx,
                itemId: item.id,
                label: m.label || m.ref,
                relPath: m.ref,
                estimatedTokens: fTok,
              });
            }
          }
        } else if (item.kind === "agent_message" || item.kind === "reasoning") {
          const est = Math.max(60, Math.round(item.text.length / 3.6));
          convToks += est;
          if (item.kind === "agent_message" && est >= 240) {
            consumers.push({
              kind: "assistant_message",
              turnIndex: turnIdx,
              itemId: item.id,
              label: item.text.replace(/\s+/g, " ").trim().slice(0, 72),
              estimatedTokens: est,
            });
          }
        }
      }

      if (isCoord && consumers.length < 3) {
        toolToks += 14_800;
        convToks += 9_400;
        consumers.push(
          {
            kind: "tool_output",
            turnIndex: Math.max(1, c.turns.length),
            itemId: c.items.find((i) => i.kind === "tool_call")?.id ?? null,
            label: "git log --oneline -- packages/core",
            detail: "execute",
            estimatedTokens: 6420,
            spilledBytes: 42_180,
          },
          {
            kind: "file_mention",
            turnIndex: 1,
            itemId: c.items.find((i) => i.kind === "user_message")?.id ?? null,
            label: "docs/en/wiki/workbench.md",
            relPath: "docs/en/wiki/workbench.md",
            estimatedTokens: 4860,
          },
        );
      }

      consumers.sort((x, y) => y.estimatedTokens - x.estimatedTokens);
      const inputTokens = a.lastContextUsage?.inputTokens ?? a.usage?.inputTokens ?? (isCoord ? 64_200 : 8_420);
      const outputTokens = a.lastContextUsage?.outputTokens ?? a.usage?.outputTokens ?? (isCoord ? 8_450 : 1_180);
      const windowUsed = a.lastContextUsage?.contextTokens ?? inputTokens + outputTokens;
      const contextWindow = a.lastContextUsage?.contextWindow ?? a.usage?.contextWindow ?? 200_000;
      const cacheReadTokens = isCoord ? 52_600 : 6_100;
      const observableSum = instTokens + carriedToks + convToks + toolToks;
      const externalRuntimeTokens = windowUsed > observableSum ? windowUsed - observableSum : 0;

      const timeline: AgentContextDetail["timeline"] = isCoord
        ? [
            {
              turnId: c.turns[0]?.id ?? "t-1",
              turnIndex: 1,
              inputTokens: 14_200,
              outputTokens: 1_850,
              cacheReadTokens: 8_900,
              contextWindow,
              costUsd: 0.014,
              recordedAt: nowTs - 18 * 60_000,
            },
            {
              turnId: c.turns[1]?.id ?? "t-2",
              turnIndex: 2,
              inputTokens: 31_600,
              outputTokens: 2_900,
              cacheReadTokens: 24_800,
              contextWindow,
              costUsd: 0.022,
              recordedAt: nowTs - 11 * 60_000,
            },
            {
              turnId: c.turns[2]?.id ?? "t-3",
              turnIndex: 3,
              inputTokens: 48_900,
              outputTokens: 3_120,
              cacheReadTokens: 39_100,
              contextWindow,
              costUsd: 0.031,
              compacted: true,
              recordedAt: nowTs - 6 * 60_000,
            },
            {
              turnId: c.turns[3]?.id ?? `${a.id}-t4`,
              turnIndex: Math.max(4, c.turns.length),
              inputTokens: inputTokens,
              outputTokens: outputTokens,
              cacheReadTokens,
              contextWindow,
              costUsd: 0.044,
              recordedAt: nowTs - 60_000,
            },
          ]
        : c.turns.map((turn, i) => ({
            turnId: turn.id,
            turnIndex: turn.index,
            inputTokens: Math.round((inputTokens / Math.max(1, c.turns.length)) * (i + 1)),
            outputTokens: Math.round(outputTokens / Math.max(1, c.turns.length)),
            cacheReadTokens: Math.round((cacheReadTokens / Math.max(1, c.turns.length)) * (i + 1)),
            contextWindow,
            costUsd: 0.012,
            recordedAt: turn.endedAt ?? turn.startedAt,
          }));

      const instructionDelivery: AgentContextDetail["instructionDelivery"] =
        a.executor === "claude" || a.executor === "codex" || a.executor === "pi"
          ? "native_system_append"
          : a.executor === "opencode" || a.executor === "gemini"
            ? "native_config"
            : a.executor === "agy"
              ? "acp_meta"
              : "prompt_fallback";

      return clone({
        base,
        capturedAt: nowTs,
        isBuiltInExecutor: false,
        instructionDelivery,
        snapshotAdoptedAt: adoption?.adoptedAt ?? a.createdAt,
        snapshotDrifted: isCoord,
        accounting: {
          windowUsed,
          contextWindow,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheHitRatio: inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null,
          totalCostUsd: isCoord ? 0.111 : 0.024,
          turnCount: Math.max(c.turns.length, timeline.length),
          compactionCount: isCoord ? 1 : 0,
          segments: {
            instructionsTokens: instTokens,
            carriedContextTokens: carriedToks,
            conversationTokens: convToks,
            toolOutputsTokens: toolToks,
            externalRuntimeTokens,
          },
        },
        instructionSources,
        capabilities: {
          customSkills,
          builtinSkillsCount: builtinSkills.length,
          builtinSkillNames: builtinSkills.map((sk) => sk.name),
          builtinSkillDetails: builtinSkills.map((sk) => ({
            name: sk.name,
            description:
              builtinDescriptions[sk.name] ?? "Built-in Ramulus capability routed on demand via ramulus-env.",
            referenceCount: sk.referenceCount,
          })),
          builtinRouterEnabled: builtinSkills.length > 0,
          mcpServers: isCoord
            ? [
                {
                  name: "github",
                  transport: "http",
                  routed: true,
                  health: "ok",
                  toolCount: 14,
                  disabledToolCount: 2,
                  toolNames: [
                    "get_file_contents",
                    "search_repositories",
                    "search_code",
                    "list_issues",
                    "get_issue",
                    "create_pull_request",
                    "get_pull_request_diff",
                    "list_commits",
                  ],
                },
                {
                  name: "postgres-ro",
                  transport: "stdio",
                  routed: true,
                  health: "ok",
                  toolCount: 5,
                  disabledToolCount: 0,
                  toolNames: ["query_readonly", "list_tables", "describe_table", "explain_plan", "list_indexes"],
                },
              ]
            : [],
          mcpRouterEnabled: true,
          hooks: isCoord
            ? [
                {
                  id: "lib-hook-lint",
                  name: "biome-after-edit",
                  event: "after-tool",
                  matcher: "edit|write",
                  approved: true,
                  description: "Auto-format and lint modified TypeScript/CSS files after edits.",
                  commandPreview: "pnpm exec biome check --write $RAMULUS_CHANGED_FILES",
                  timeout: 15,
                },
              ]
            : [],
        },
        timeline,
        topConsumers: consumers.slice(0, 6),
        carriedEvents,
      });
    },
    async graphDag(coordinationId: string): Promise<GraphDag> {
      await wait(40);
      const list = state.assignments.filter((a) => a.coordinationId === coordinationId);
      const suiteEntry = state.library.find(
        (e) => e.resource.kind === "suite" && e.resource.name === list[0]?.suiteName,
      );
      const orch = suiteEntry?.resource.kind === "suite" ? suiteEntry.resource.orchestration : null;
      const nodes: GraphDag["nodes"] = [];
      const rootId = list[0]?.rootAgent.agentId;
      const rootAgent = rootId ? state.agents.find((a) => a.id === rootId) : undefined;
      if (rootAgent) {
        const ws = state.workspaces.find((w) => w.id === rootAgent.workspaceId);
        nodes.push({
          id: rootAgent.id,
          kind: "agent",
          assignmentId: null,
          agentId: rootAgent.id,
          hostId: ws?.hostId ?? state.host.id,
          hostName: state.host.name,
          workspaceId: rootAgent.workspaceId,
          workspaceName: ws?.name ?? null,
          branch: ws?.branch ?? null,
          title: rootAgent.title,
          profile: "coordinator",
          executor: rootAgent.executor,
          archetype: "planner",
          routingSource: "explicit",
          routingReason: "Root coordinator session",
          heterogeneousWith: null,
          degradedReason: null,
          depth: 0,
          scope: null,
          state: rootAgent.state,
          attention: rootAgent.attention,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: Date.now() - rootAgent.createdAt,
          offline: false,
        });
      }
      const edges: GraphDag["edges"] = [];
      for (const a of list) {
        const ws = state.workspaces.find((w) => w.id === a.targetWorkspaceId);
        const targetAgent = a.toAgent ? state.agents.find((x) => x.id === a.toAgent?.agentId) : undefined;
        const rep = a.latestReportId ? state.reports.find((r) => r.id === a.latestReportId) : undefined;
        const peer = state.peerHosts.find((p) => p.hostId === a.targetHostId);
        const offline = a.targetHostId !== state.host.id && peer?.connection !== "live";
        nodes.push({
          id: a.id,
          kind: "assignment",
          assignmentId: a.id,
          agentId: a.toAgent?.agentId ?? null,
          hostId: a.targetHostId,
          hostName: peer?.name ?? state.host.name,
          workspaceId: a.targetWorkspaceId,
          workspaceName: ws?.name ?? null,
          branch: ws?.branch ?? null,
          title: a.title,
          profile: a.profile,
          executor: a.executor,
          archetype: a.archetype ?? null,
          routingSource: a.routingSource ?? null,
          routingReason: a.routingReason ?? null,
          heterogeneousWith: a.heterogeneousWith ?? null,
          degradedReason: a.degradedReason ?? null,
          depth: a.depth,
          scope: a.scope,
          state: a.status,
          attention: targetAgent?.attention ?? (a.status === "pending_gate" ? "approval" : null),
          gate: a.gate,
          latestReportStatus: rep?.status ?? null,
          latestReportSummary: rep?.summary ?? null,
          elapsedMs: (a.completedAt ?? Date.now()) - a.createdAt,
          offline,
        });
        edges.push({ from: a.parentAssignmentId ?? a.fromAgent.agentId, to: a.id, kind: "delegates" });
        for (const dep of a.dependsOn) edges.push({ from: dep, to: a.id, kind: "depends_on" });
      }
      const blockingNodeIds = nodes
        .filter((n) => n.state === "blocked" || n.state === "pending_gate" || n.state === "failed" || n.attention)
        .map((n) => n.id);
      return clone({
        coordinationId,
        suiteName: list[0]?.suiteName ?? null,
        orchestration: orch,
        nodes,
        edges,
        criticalPathIds: [rootAgent?.id, "asgn-zh", "asgn-scroll", "asgn-linux"].filter((x): x is string => Boolean(x)),
        blockingNodeIds,
        acceptanceGates: (orch?.acceptanceGates ?? []).map((g) => ({
          id: g.id,
          description: g.description,
          satisfied:
            !g.humanApprovalRequired && list.some((a) => a.profile === g.requiredProfile && a.status === "completed"),
          reason: g.humanApprovalRequired ? "等待人工批准跨机门控" : null,
        })),
        summary: {
          total: list.length,
          pending: list.filter(
            (a) => a.status === "queued" || a.status === "pending_deps" || a.status === "pending_gate",
          ).length,
          running: list.filter((a) => a.status === "running").length,
          blocked: list.filter((a) => a.status === "blocked" || a.status === "pending_gate").length,
          completed: list.filter((a) => a.status === "completed").length,
          failed: list.filter((a) => a.status === "failed").length,
          cancelled: list.filter((a) => a.status === "cancelled").length,
          unknown: list.filter((a) => a.status === "unknown").length,
        },
      });
    },
    async graphTree(options): Promise<GraphTreeNode> {
      await wait(40);
      const root =
        (options?.root ? state.agents.find((a) => a.id === options.root) : state.agents[0]) ?? state.agents[0];
      if (!root) throw new HostRequestError(404, "not_found", "No agents available");
      const build = (a: Agent, depth: number): GraphTreeNode => {
        const ws = state.workspaces.find((w) => w.id === a.workspaceId);
        return {
          id: a.id,
          kind: "agent",
          assignmentId: null,
          agentId: a.id,
          hostId: ws?.hostId ?? state.host.id,
          hostName: state.host.name,
          workspaceId: a.workspaceId,
          workspaceName: ws?.name ?? null,
          branch: ws?.branch ?? null,
          title: a.title,
          profile: null,
          executor: a.executor,
          depth,
          scope: null,
          state: a.state,
          attention: a.attention,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: Date.now() - a.createdAt,
          offline: !!ws?.unavailable,
          children: state.agents
            .filter((k) => k.parentId === a.id && (options?.includeArchived || !k.archived))
            .map((k) => build(k, depth + 1)),
        };
      };
      return build(root, 0);
    },
    async graphLineage(agentId: string): Promise<GraphLineage> {
      await wait(40);
      const target = agentOf(agentId);
      const toSummary = (a: Agent, depth: number): GraphDag["nodes"][number] => {
        const ws = state.workspaces.find((w) => w.id === a.workspaceId);
        return {
          id: a.id,
          kind: "agent",
          assignmentId: null,
          agentId: a.id,
          hostId: ws?.hostId ?? state.host.id,
          hostName: state.host.name,
          workspaceId: a.workspaceId,
          workspaceName: ws?.name ?? null,
          branch: ws?.branch ?? null,
          title: a.title,
          profile: null,
          executor: a.executor,
          depth,
          scope: null,
          state: a.state,
          attention: a.attention,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: Date.now() - a.createdAt,
          offline: !!ws?.unavailable,
        };
      };
      const ancestors: GraphDag["nodes"] = [];
      let cur = target.parentId ? state.agents.find((a) => a.id === target.parentId) : undefined;
      while (cur) {
        ancestors.unshift(toSummary(cur, 0));
        cur = cur.parentId ? state.agents.find((a) => a.id === cur?.parentId) : undefined;
      }
      const assignment = state.assignments.find((x) => x.toAgent?.agentId === agentId) ?? null;
      return {
        self: toSummary(target, ancestors.length),
        coordinationId: assignment?.coordinationId ?? "coord-wiki",
        ancestors,
        siblings: state.agents
          .filter((a) => a.parentId === target.parentId && a.id !== target.id && !a.archived)
          .map((a) => toSummary(a, ancestors.length)),
        descendants: state.agents
          .filter((a) => a.parentId === target.id && !a.archived)
          .map((a) => toSummary(a, ancestors.length + 1)),
        assignment,
        openQuestions: state.crossQuestions.filter(
          (q) => q.status === "open" && (q.fromAgent.agentId === agentId || q.toAgent.agentId === agentId),
        ),
      };
    },
    async graphImpact(targetKind, targetId): Promise<GraphImpact> {
      await wait(40);
      const affected =
        targetKind === "workspace"
          ? state.agents.filter((a) => a.workspaceId === targetId && !a.archived)
          : state.agents.filter((a) => a.id === targetId || a.parentId === targetId);
      const activeAgents: GraphDag["nodes"] = affected.map((a) => {
        const ws = state.workspaces.find((w) => w.id === a.workspaceId);
        return {
          id: a.id,
          kind: "agent",
          assignmentId: null,
          agentId: a.id,
          hostId: ws?.hostId ?? state.host.id,
          hostName: state.host.name,
          workspaceId: a.workspaceId,
          workspaceName: ws?.name ?? null,
          branch: ws?.branch ?? null,
          title: a.title,
          profile: null,
          executor: a.executor,
          depth: a.parentId ? 1 : 0,
          scope: null,
          state: a.state,
          attention: a.attention,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: Date.now() - a.createdAt,
          offline: !!ws?.unavailable,
        };
      });
      return {
        targetKind,
        targetId,
        activeAgents,
        activeAssignments: [],
        waitingDownstream: [],
        openAttentionCount: affected.filter((a) => a.attention !== null).length,
        blockingRunIds: [],
        enabledScheduleIds: [],
        safeToArchive: affected.every((a) => a.state !== "running" && a.attention === null),
      };
    },
    peerHosts: {
      async list() {
        await wait(40);
        return clone(state.peerHosts);
      },
      async add(input) {
        await wait(80);
        const hostId = uid("peer");
        const peer = {
          alias: input.alias?.trim() || hostId,
          hostId,
          dataEpoch: `epoch-${hostId}`,
          name: input.alias?.trim() || `Peer ${hostId}`,
          enabled: true,
          connection: "live" as const,
          activeRoute: "lan" as const,
          paths: ["lan" as const],
          capabilities: (input.allowedCapabilities ?? ["read", "operate", "dispatch"]) as (
            | "read"
            | "operate"
            | "computer"
            | "admin"
            | "dispatch"
          )[],
          scope: "all_workspaces" as const,
          allowedWorkspaceIds: [],
          expiresAt: Date.now() + 30 * 24 * 3600_000,
          capacity: null,
          error: null,
        };
        state.peerHosts.push(peer);
        emit({ type: "peer.upserted", peer: clone(peer) });
        return clone(peer);
      },
      async remove(hostId: string) {
        await wait(60);
        state.peerHosts = state.peerHosts.filter((p) => p.hostId !== hostId);
        emit({ type: "peer.removed", hostId });
      },
      async setEnabled(hostId: string, enabled: boolean) {
        await wait(60);
        const peer = state.peerHosts.find((p) => p.hostId === hostId);
        if (!peer) throw new HostRequestError(404, "not_found", "Peer host not found");
        peer.enabled = enabled;
        peer.connection = enabled ? "live" : "disabled";
        emit({ type: "peer.upserted", peer: clone(peer) });
        return clone(peer);
      },
      async test(hostId: string) {
        await wait(100);
        const peer = state.peerHosts.find((p) => p.hostId === hostId);
        if (!peer) throw new HostRequestError(404, "not_found", "Peer host not found");
        if (peer.connection !== "live") {
          return { ok: false, latencyMs: 120, error: peer.error ?? "Peer offline" };
        }
        return {
          ok: true,
          latencyMs: 14,
          capacity: peer.capacity ?? undefined,
        };
      },
    },
    command<T extends CommandType>(type: T, input: CommandInput<T>, commandId?: string): Promise<Receipt> {
      const id = commandId ?? `c-fixture-${nextId++}-${Date.now()}`;
      const seen = receipts.get(id);
      if (seen) return seen;
      const p = (async () => {
        await wait();
        const parsed = Command.safeParse({ ...input, type, commandId: id });
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          return receipt(id, {
            status: "rejected",
            result: null,
            error: {
              code: "invalid_command",
              message: issue ? `${issue.path.join(".")}: ${issue.message}` : "无效的命令",
            },
          });
        }
        try {
          const cmd = parsed.data;
          const result = apply(cmd);
          return receipt(id, { status: "accepted", result, error: null });
        } catch (err) {
          if (!(err instanceof Rejection)) throw err;
          return receipt(id, { status: "rejected", result: null, error: { code: err.code, message: err.message } });
        }
      })();
      receipts.set(id, p);
      return p;
    },
    async conversation(agentId, options): Promise<Conversation> {
      await wait();
      if (!state.agents.some((a) => a.id === agentId)) throw new HostRequestError(404, "not_found", "找不到这个 Agent");
      const query = options && !(options instanceof AbortSignal) ? options : undefined;
      const c = conv(agentId);
      const allTurns = c.turns.slice().sort((a, b) => a.index - b.index);
      const limit = query?.limit ?? 40;
      let turns = allTurns;
      let hasMoreOlder = false;
      let hasNewer = false;

      const aroundTurn = query?.aroundTurn;
      const afterTurn = query?.afterTurn;
      const beforeTurn = query?.beforeTurn;
      if (aroundTurn !== undefined) {
        const targetPos = allTurns.findIndex((t) => t.index >= aroundTurn);
        const center = targetPos === -1 ? Math.max(0, allTurns.length - 1) : targetPos;
        const half = Math.floor(limit / 2);
        let start = Math.max(0, center - half);
        const end = Math.min(allTurns.length, start + limit);
        if (end - start < limit && start > 0) start = Math.max(0, end - limit);
        turns = allTurns.slice(start, end);
        hasMoreOlder = start > 0;
        hasNewer = end < allTurns.length;
      } else if (afterTurn !== undefined) {
        const newerAll = allTurns.filter((t) => t.index > afterTurn);
        if (newerAll.length > limit) {
          hasNewer = true;
          turns = newerAll.slice(0, limit);
        } else {
          turns = newerAll;
        }
        hasMoreOlder = allTurns.some((t) => t.index <= afterTurn);
      } else if (beforeTurn !== undefined) {
        const olderAll = allTurns.filter((t) => t.index < beforeTurn);
        if (olderAll.length > limit) {
          hasMoreOlder = true;
          turns = olderAll.slice(olderAll.length - limit);
        } else {
          turns = olderAll;
        }
        hasNewer = allTurns.some((t) => t.index >= beforeTurn);
      } else if (limit && allTurns.length > limit) {
        hasMoreOlder = true;
        turns = allTurns.slice(allTurns.length - limit);
      }

      const turnIds = new Set(turns.map((t) => t.id));
      const items = c.items.filter((i) => turnIds.has(i.turnId));
      return clone({
        agentId,
        turns,
        items,
        hasMore: hasMoreOlder,
        oldestTurnIndex: turns[0]?.index ?? null,
        hasNewer,
        newestTurnIndex: turns.at(-1)?.index ?? null,
        seq,
      });
    },
    async readAgentContextBundle(agentId, opts): Promise<CarriedContextBundle> {
      await wait();
      if (!state.agents.some((a) => a.id === agentId)) {
        throw new HostRequestError(404, "not_found", "找不到这个 Agent");
      }
      return clone(buildFixtureContextBundle(agentId, opts));
    },
    async readToolOutput(agentId, itemId, options): Promise<ToolOutputChunk> {
      await wait();
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? 65_536;
      const c = conv(agentId);
      const item = c.items.find((i) => i.id === itemId && i.kind === "tool_call") as ItemOf<"tool_call"> | undefined;
      const fullText = item?.output ?? "";
      const slice = fullText.slice(offset, offset + limit);
      return {
        itemId,
        offset,
        text: slice,
        totalBytes: fullText.length,
        hasMore: offset + slice.length < fullText.length,
      };
    },
    async checkAttachmentByHash(workspaceId, sha256): Promise<AttachmentRef | null> {
      await wait(20);
      for (const rec of attachments.values()) {
        if (rec.workspaceId === workspaceId && rec.ref.sha256 === sha256) return clone(rec.ref);
      }
      return null;
    },
    async uploadAttachment(workspaceId, payload): Promise<AttachmentRef> {
      await wait(40);
      workspaceOf(workspaceId);
      const id = uid("att");
      const blob =
        payload.data instanceof Blob ? payload.data : new Blob([new Uint8Array(payload.data)], { type: payload.mime });
      const thumbBlob = payload.thumb
        ? payload.thumb instanceof Blob
          ? payload.thumb
          : new Blob([new Uint8Array(payload.thumb)], { type: "image/webp" })
        : undefined;
      const ref: AttachmentRef = {
        id,
        kind: payload.kind,
        name: payload.name,
        mime: payload.mime,
        size: blob.size,
        sha256: payload.sha256 ?? `${id.replace(/[^a-f0-9]/gi, "0")}${"0".repeat(64)}`.slice(0, 64),
        ...(payload.width != null ? { width: payload.width } : {}),
        ...(payload.height != null ? { height: payload.height } : {}),
        ...(payload.lqip ? { lqip: payload.lqip } : {}),
      };
      attachments.set(id, {
        workspaceId,
        ref,
        blob,
        ...(thumbBlob ? { thumbBlob } : {}),
        etag: `"${ref.sha256}"`,
      });
      return clone(ref);
    },
    async readAttachment(attachmentId, options): Promise<Blob> {
      await wait(20);
      const rec = attachments.get(attachmentId);
      if (!rec) throw new HostRequestError(404, "not_found", `找不到附件 ${attachmentId}`);
      return options?.variant === "thumb" && rec.thumbBlob ? rec.thumbBlob : rec.blob;
    },
    async publishAgentGenui(agentId, input: GenuiPublishInput): Promise<GenuiSurfaceMeta> {
      await wait(10);
      const agent = state.agents.find((a) => a.id === agentId);
      if (!agent) throw new HostRequestError(404, "not_found", `Agent ${agentId} not found`);
      const id = `gen_fx_${genuiSeq++}`;
      const sizeBytes = new TextEncoder().encode(input.html).byteLength;
      const meta: GenuiSurfaceMeta = {
        id,
        ownerKind: "agent",
        ownerId: agentId,
        workspaceId: agent.workspaceId,
        turnId: input.turnId ?? null,
        title: input.title,
        summary: input.summary ?? null,
        kind: input.kind ?? "custom",
        libs: input.libs ?? [],
        heightHint: input.heightHint ?? null,
        sha256: `fx_${id}`,
        sizeBytes,
        createdAt: Date.now(),
        ref: formatGenuiDirective(id, input.title),
      };
      genuiSurfaces.set(id, { ...meta, html: input.html });
      return clone(meta);
    },
    async listAgentGenui(agentId): Promise<GenuiSurfaceMeta[]> {
      await wait(10);
      return [...genuiSurfaces.values()]
        .filter((g) => g.ownerKind === "agent" && g.ownerId === agentId)
        .map(({ html: _h, ...meta }) => clone(meta));
    },
    async publishCompanionGenui(companionId, input: GenuiPublishInput): Promise<GenuiSurfaceMeta> {
      await wait(10);
      const id = `gen_companion_fx_${genuiSeq++}`;
      const sizeBytes = new TextEncoder().encode(input.html).byteLength;
      const meta: GenuiSurfaceMeta = {
        id,
        ownerKind: "companion",
        ownerId: companionId,
        workspaceId: null,
        turnId: input.turnId ?? null,
        title: input.title,
        summary: input.summary ?? null,
        kind: input.kind ?? "custom",
        libs: input.libs ?? [],
        heightHint: input.heightHint ?? null,
        sha256: `fx_${id}`,
        sizeBytes,
        createdAt: Date.now(),
        ref: formatGenuiDirective(id, input.title),
      };
      genuiSurfaces.set(id, { ...meta, html: input.html });
      return clone(meta);
    },
    async listCompanionGenui(companionId): Promise<GenuiSurfaceMeta[]> {
      await wait(10);
      return [...genuiSurfaces.values()]
        .filter((g) => g.ownerKind === "companion" && g.ownerId === companionId)
        .map(({ html: _h, ...meta }) => clone(meta));
    },
    async getGenui(genuiId): Promise<GenuiSurfaceDocument> {
      await wait(15);
      const found = genuiSurfaces.get(genuiId);
      if (!found) throw new HostRequestError(404, "not_found", `GenUI surface ${genuiId} not found`);
      return clone(found);
    },
    async updateEventFocus() {
      // No-op in synthetic fixture client.
    },
    async listFiles(workspaceId, path): Promise<FileEntry[]> {
      await wait();
      const dir = relPath(path);
      const prefix = dir ? `${dir}/` : "";
      const files = filesOf(workspaceId);
      if (dir && !files.some((f) => f.path.startsWith(prefix) || (f.kind === "dir" && f.path === dir)))
        throw new HostRequestError(404, "not_found", `找不到目录 ${dir}`);
      const out = new Map<string, FileEntry>();
      for (const f of files) {
        if (f.kind === "dir" && f.path === dir) continue;
        if (!f.path.startsWith(prefix)) continue;
        const [name, ...rest] = f.path.slice(prefix.length).split("/");
        if (!name) continue;
        const isDir = rest.length > 0 || f.kind === "dir";
        out.set(
          name,
          isDir
            ? { name, path: prefix + name, kind: "dir", size: null }
            : { name, path: f.path, kind: "file", size: f.size },
        );
      }
      return [...out.values()].sort((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
      );
    },
    async readFile(workspaceId, path): Promise<FileContent> {
      await wait();
      const p = relPath(path);
      const f = filesOf(workspaceId).find((x) => x.path === p && x.kind !== "dir");
      if (!f) throw new HostRequestError(404, "not_found", `找不到文件 ${p}`);
      const text = f.text !== null && f.size <= FIXTURE_READ_LIMIT ? f.text : null;
      return { path: f.path, size: f.size, text, truncated: false, version: fixtureVersion(f) };
    },
    async writeFile(workspaceId, path, text, opts): Promise<FileContent> {
      await wait();
      const p = relPath(path);
      if (!p || p === ".git" || p.startsWith(".git/"))
        throw new HostRequestError(400, "file_access", "请提供有效的工作区相对路径");
      const files = filesOf(workspaceId);
      const idx = files.findIndex((x) => x.path === p);
      const existing = idx >= 0 ? files[idx] : undefined;
      if (existing?.kind === "dir") throw new HostRequestError(400, "file_access", "这不是文件");
      if (opts?.expectedVersion !== undefined) {
        if (!existing) throw new FileConflictError("磁盘上的文件已不存在或已被移动。", null);
        const curVersion = fixtureVersion(existing);
        if (curVersion !== opts.expectedVersion) {
          throw new FileConflictError("磁盘上的文件已被外部修改，请先核对后再决定覆盖或重新读取。", {
            path: existing.path,
            size: existing.size,
            text: existing.text,
            truncated: false,
            version: curVersion,
          });
        }
      }
      const next: FixtureFile = { path: p, text, size: new TextEncoder().encode(text).length };
      if (idx >= 0) files[idx] = next;
      else files.push(next);
      return { path: next.path, size: next.size, text, truncated: false, version: fixtureVersion(next) };
    },
    async createFile(workspaceId, path, kind, opts): Promise<FileCreateResult> {
      await wait();
      const p = relPath(path);
      if (!p || p === ".git" || p.startsWith(".git/"))
        throw new HostRequestError(400, "file_access", "请提供有效的工作区相对路径");
      const files = filesOf(workspaceId);
      if (files.some((f) => f.path === p || f.path.startsWith(`${p}/`))) {
        throw new HostRequestError(409, "already_exists", "同名文件或文件夹已存在");
      }
      const name = p.split("/").at(-1) ?? p;
      if (kind === "dir") {
        files.push({ path: p, size: 0, text: null, kind: "dir" });
        return { entry: { name, path: p, kind: "dir", size: null }, content: null };
      }
      const text = opts?.text ?? "";
      const next: FixtureFile = { path: p, text, size: new TextEncoder().encode(text).length };
      files.push(next);
      return {
        entry: { name, path: p, kind: "file", size: next.size },
        content: { path: p, size: next.size, text, truncated: false, version: fixtureVersion(next) },
      };
    },
    async renameFile(workspaceId, from, to): Promise<FileRenameResult> {
      await wait();
      const src = relPath(from);
      const dst = relPath(to);
      if (!src || !dst || dst.startsWith(`${src}/`)) {
        throw new HostRequestError(400, "file_access", "无效的重命名路径");
      }
      const files = filesOf(workspaceId);
      const exact = files.find((f) => f.path === src);
      const prefix = `${src}/`;
      const children = files.filter((f) => f.path.startsWith(prefix));
      if (!exact && !children.length) throw new HostRequestError(404, "file_access", `找不到 ${src}`);
      if (src !== dst && files.some((f) => f.path === dst || f.path.startsWith(`${dst}/`))) {
        throw new HostRequestError(409, "already_exists", "目标位置已存在同名文件或文件夹");
      }
      const isDir = exact?.kind === "dir" || children.length > 0;
      if (exact) exact.path = dst;
      for (const child of children) child.path = `${dst}/${child.path.slice(prefix.length)}`;
      return { from: src, to: dst, kind: isDir ? "dir" : "file" };
    },
    async deleteFile(workspaceId, path) {
      await wait();
      const p = relPath(path);
      if (!p) throw new HostRequestError(400, "file_access", "请提供有效的工作区相对路径");
      const files = filesOf(workspaceId);
      const prefix = `${p}/`;
      const exact = files.find((f) => f.path === p);
      const hasChildren = files.some((f) => f.path.startsWith(prefix));
      if (!exact && !hasChildren) throw new HostRequestError(404, "file_access", `找不到 ${p}`);
      const kind: "file" | "dir" = exact?.kind === "dir" || hasChildren ? "dir" : "file";
      const remaining = files.filter((f) => f.path !== p && !f.path.startsWith(prefix));
      const companionId = parseCompanionFsWorkspaceId(workspaceId);
      const specId = parseSpecFsWorkspaceId(workspaceId);
      if (companionId) state.companionFiles[companionId] = remaining;
      else if (specId) fixtureSpecs.setFilesForSpecId(specId, remaining);
      else state.files[workspaceId] = remaining;
      return { path: p, kind };
    },
    async readFilePreview(workspaceId, path) {
      await wait();
      if (!parseCompanionFsWorkspaceId(workspaceId) && !parseSpecFsWorkspaceId(workspaceId)) workspaceOf(workspaceId);
      const p = relPath(path);
      const format = binaryFilePreview(p);
      const f = filesOf(workspaceId).find((x) => x.path === p && x.kind !== "dir");
      if (!f || !format) throw new HostRequestError(404, "not_found", `找不到文件 ${path}`);
      if (f.previewBytes) {
        const copy = new Uint8Array(f.previewBytes.byteLength);
        copy.set(f.previewBytes);
        return new Blob([copy], { type: format.mime });
      }
      if (f.text !== null) return new Blob([f.text], { type: format.mime });
      throw new HostRequestError(404, "not_found", `找不到文件 ${path}`);
    },
    async fetchGitHubAvatar(owner, opts) {
      await wait();
      const key = owner.trim().toLowerCase();
      if (key === "ramulus" || key === "ramulus-ai") {
        const etag = `"fixture-${key}"`;
        if (!opts?.refresh && opts?.ifNoneMatch === etag) return { status: "not_modified", etag };
        // Authentic Alabaster Ramulus sculpted branch emblem (matches design/assets/brand/ramulus-mark-light.svg)
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 100 100"><defs><linearGradient id="bg" x1="50%" y1="0%" x2="50%" y2="100%"><stop offset="0%" stop-color="#ffffff"/><stop offset="100%" stop-color="#f7f7f9"/></linearGradient><linearGradient id="fg" x1="32%" y1="12%" x2="72%" y2="92%"><stop offset="0%" stop-color="#242736"/><stop offset="100%" stop-color="#131520"/></linearGradient></defs><path fill="url(#bg)" d="M 50 2 C 92 2, 98 8, 98 50 C 98 92, 92 98, 50 98 C 8 98, 2 92, 2 50 C 2 8, 8 2, 50 2 Z"/><path fill="none" stroke="#000000" stroke-opacity="0.1" stroke-width="2" d="M 50 3 C 91 3, 97 9, 97 50 C 97 91, 91 97, 50 97 C 9 97, 3 91, 3 50 C 3 9, 9 3, 50 3 Z"/><path fill="url(#fg)" d="M 46.8 80 C 43.4 80, 41.2 77.6, 41.4 73.6 C 41.9 59, 45.6 43.2, 53.6 32.4 C 59.4 24.6, 67.2 20.8, 76.2 19.6 C 77.8 19.4, 78.7 20.4, 78.4 22 C 76.4 33.8, 70.6 44.4, 61.8 50.8 C 55.2 55.6, 51.6 60.4, 51.2 73.6 C 51 77.6, 49.4 80, 46.8 80 Z M 37 54.6 C 29.4 49.8, 24 40.4, 23.4 28.4 C 23.3 26.8, 24.4 25.8, 26 26.2 C 35.4 28.8, 41.2 35.8, 41.8 46.8 C 42 51.4, 39.8 56.2, 37 54.6 Z"/></svg>`;
        return { status: "ok", blob: new Blob([svg], { type: "image/svg+xml" }), etag };
      }
      const presets: Record<string, { bg: string; fg: string; path: string }> = {
        vercel: { bg: "#171717", fg: "#ffffff", path: "M32 16L50 47H14Z" },
        openai: { bg: "#1f2933", fg: "#f4f7f5", path: "M32 15a17 17 0 1 0 0 34 17 17 0 1 0 0-34z" },
        anthropics: { bg: "#b56a45", fg: "#fffaf5", path: "M22 46L32 18L42 46M26 37H38" },
        github: { bg: "#24292f", fg: "#ffffff", path: "M24 22h16v20H24z" },
      };
      const preset = presets[key];
      if (!preset) return { status: "not_found" };
      const etag = `"fixture-${key}"`;
      if (!opts?.refresh && opts?.ifNoneMatch === etag) return { status: "not_modified", etag };
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${preset.bg}"/><path d="${preset.path}" fill="${key === "vercel" ? preset.fg : "none"}" stroke="${preset.fg}" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      return { status: "ok", blob: new Blob([svg], { type: "image/svg+xml" }), etag };
    },
    async workspaceChanges(workspaceId) {
      await wait();
      return { branch: workspaceOf(workspaceId).branch, files: clone(changesByWorkspace.get(workspaceId) ?? []) };
    },
    async stageChanges(workspaceId, paths) {
      await wait();
      const branch = workspaceOf(workspaceId).branch;
      const list = changesByWorkspace.get(workspaceId) ?? [];
      const set = paths && paths.length > 0 ? new Set(paths) : null;
      const next: ChangedFile[] = [];
      for (const row of list) {
        if (row.area === "unstaged" && (!set || set.has(row.path))) {
          const { untracked: _u, ...rest } = row;
          const stagedRow: ChangedFile = {
            ...rest,
            area: "staged",
            additions: row.additions ?? (row.status === "A" ? 42 : 0),
            deletions: row.deletions ?? 0,
          };
          if (!next.some((x) => x.area === "staged" && x.path === stagedRow.path)) next.push(stagedRow);
        } else if (!next.some((x) => x.area === row.area && x.path === row.path)) {
          next.push(row);
        }
      }
      changesByWorkspace.set(workspaceId, next);
      return { branch, files: clone(next) };
    },
    async unstageChanges(workspaceId, paths) {
      await wait();
      const branch = workspaceOf(workspaceId).branch;
      const list = changesByWorkspace.get(workspaceId) ?? [];
      const set = paths && paths.length > 0 ? new Set(paths) : null;
      const next: ChangedFile[] = [];
      for (const row of list) {
        if (row.area === "staged" && (!set || set.has(row.path))) {
          const unstagedRow: ChangedFile = { ...row, area: "unstaged" };
          if (!next.some((x) => x.area === "unstaged" && x.path === unstagedRow.path)) next.push(unstagedRow);
        } else if (!next.some((x) => x.area === row.area && x.path === row.path)) {
          next.push(row);
        }
      }
      changesByWorkspace.set(workspaceId, next);
      return { branch, files: clone(next) };
    },
    async discardChanges(workspaceId, input) {
      await wait();
      const branch = workspaceOf(workspaceId).branch;
      const list = changesByWorkspace.get(workspaceId) ?? [];
      const set = input.paths && input.paths.length > 0 ? new Set(input.paths) : null;
      const next = list.filter((row) => {
        if (row.area !== "unstaged") return true;
        if (input.all) return false;
        return !set?.has(row.path);
      });
      changesByWorkspace.set(workspaceId, next);
      return { branch, files: clone(next) };
    },
    async commitChanges(workspaceId, message, _signal, opts) {
      await wait();
      const branch = workspaceOf(workspaceId).branch;
      const list = changesByWorkspace.get(workspaceId) ?? [];
      const hasStaged = list.some((row) => row.area === "staged");
      let committedRows: ChangedFile[];
      let next: ChangedFile[];
      if (hasStaged) {
        committedRows = list.filter((row) => row.area === "staged");
        next = list.filter((row) => row.area !== "staged");
      } else if (opts?.stageAll && list.length > 0) {
        committedRows = list;
        next = [];
      } else {
        throw new HostRequestError(409, "nothing_staged", "没有已暂存的变更可供提交");
      }
      changesByWorkspace.set(workspaceId, next);
      const shortHash = `f${(0x10a000 + commitCounter++).toString(16)}`;
      const fullHash = `${shortHash}${"0".repeat(Math.max(0, 40 - shortHash.length))}`;
      const lines = message.trim().split(/\r?\n/);
      const summary = lines[0] ?? message.trim();
      const body = lines.slice(1).join("\n").trim();
      const existingCommits = commitsByWorkspace.get(workspaceId) ?? [];
      const dedupFiles = new Map<string, WorkspaceCommitDetail["files"][number]>();
      for (const row of committedRows) {
        if (!dedupFiles.has(row.path)) {
          dedupFiles.set(row.path, {
            path: row.path,
            status: row.status,
            additions: row.additions ?? (row.status === "A" ? 12 : 1),
            deletions: row.deletions ?? 0,
          });
        }
      }
      existingCommits.unshift({
        hash: fullHash,
        shortHash,
        subject: summary,
        body,
        authorName: "Ramulus",
        authoredAt: Date.now(),
        files: [...dedupFiles.values()],
      });
      commitsByWorkspace.set(workspaceId, existingCommits);
      return {
        commit: shortHash,
        summary,
        changes: { branch, files: clone(next) },
      };
    },
    async workspaceCommits(workspaceId, opts) {
      await wait();
      const branch = workspaceOf(workspaceId).branch;
      if (!branch) return { branch: null, commits: [], hasMore: false };
      const all = commitsByWorkspace.get(workspaceId) ?? [];
      const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 30), 1), 100);
      const skip = Math.max(Math.trunc(opts?.skip ?? 0), 0);
      const slice = all.slice(skip, skip + limit).map(({ body: _b, files: _f, ...meta }) => clone(meta));
      return { branch, commits: slice, hasMore: skip + limit < all.length };
    },
    async workspaceCommitDetail(workspaceId, hash) {
      await wait();
      workspaceOf(workspaceId);
      const hit = (commitsByWorkspace.get(workspaceId) ?? []).find(
        (c) => c.hash === hash || c.shortHash === hash || c.hash.startsWith(hash),
      );
      if (!hit) throw new HostRequestError(404, "not_found", "Commit not found");
      return clone(hit);
    },
    async workspaceCommitDiff(workspaceId, hash, path) {
      await wait();
      workspaceOf(workspaceId);
      const hit = (commitsByWorkspace.get(workspaceId) ?? []).find(
        (c) => c.hash === hash || c.shortHash === hash || c.hash.startsWith(hash),
      );
      const file = hit?.files.find((f) => f.path === path);
      if (!file) return { patch: "" };
      const before = file.status === "A" ? [] : [`-Previous line in ${path}`];
      const after = file.status === "D" ? [] : [`+Committed change (${hit?.shortHash ?? hash}) in ${path}`];
      return {
        patch: [`@@ -${before.length},${before.length} +${after.length},${after.length} @@`, ...before, ...after].join(
          "\n",
        ),
      };
    },
    async workspaceDiff(workspaceId, path, area) {
      await wait();
      workspaceOf(workspaceId);
      const file = (changesByWorkspace.get(workspaceId) ?? []).find((row) => row.path === path && row.area === area);
      if (!file) return { patch: "" };
      const before = file.status === "A" ? [] : ["-Previous content"];
      const after = file.status === "D" ? [] : ["+Updated content"];
      return {
        patch: [`@@ -${before.length},${before.length} +${after.length},${after.length} @@`, ...before, ...after].join(
          "\n",
        ),
      };
    },
    async slashCommands(workspaceId, opts): Promise<SlashCommandCatalog> {
      await wait();
      const exec = state.executors.find((e) => e.id === opts.executor) ?? null;
      const caps = exec?.capabilities;
      const commands: SlashCommand[] = [];
      if (caps?.compact) {
        commands.push({
          id: "host:compact",
          name: "compact",
          description: "压缩当前会话上下文并保留核心摘要",
          argumentHint: "<可选：保留重点>",
          source: "ramulus_action",
          execution: "host_action",
          scope: "session",
          hostAction: "compact",
          behavior: "arm_command",
          requiresConversation: true,
          availableWhileRunning: true,
        });
      }
      if (caps?.review) {
        commands.push({
          id: "host:review",
          name: "review",
          description: "发起原生代码审查（默认审查未提交变更）",
          argumentHint: "[base <分支> | commit <sha> | <审查说明>]",
          source: "ramulus_action",
          execution: "host_action",
          scope: "session",
          hostAction: "review",
          behavior: "arm_command",
          requiresConversation: true,
          availableWhileRunning: false,
        });
      }
      commands.push({
        id: "host:fork",
        name: "fork",
        description: "从当前位置分叉出一条新对话",
        argumentHint: "[新对话标题]",
        source: "ramulus_action",
        execution: "host_action",
        scope: "session",
        hostAction: "fork",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: true,
      });
      if (caps?.resume) {
        commands.push({
          id: "host:clear",
          name: "clear",
          aliases: ["reset", "new"],
          description: "重置原生会话上下文，以全新会话继续",
          source: "ramulus_action",
          execution: "host_action",
          scope: "session",
          hostAction: "reset_session",
          behavior: "arm_command",
          requiresConversation: true,
          availableWhileRunning: false,
          confirmRequired: true,
        });
      }
      commands.push({
        id: "host:rename",
        name: "rename",
        aliases: ["name"],
        description: "重命名当前对话标题",
        argumentHint: "<新对话标题>",
        source: "ramulus_action",
        execution: "host_action",
        scope: "session",
        hostAction: "rename",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: true,
      });
      commands.push({
        id: "ui:agent",
        name: "agent",
        aliases: ["switch", "executor"],
        description: "切换当前对话使用的 Agent（联动 Agent 选择器）",
        argumentHint: "[Agent 名]",
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        behavior: "arm_command",
        availableWhileRunning: true,
      });
      if (caps?.modelCatalog && (exec?.readiness.models.length ?? 0) > 0) {
        commands.push({
          id: "ui:model",
          name: "model",
          description: "切换当前对话使用的模型（联动模型选择器）",
          argumentHint: "[模型名]",
          source: "ui_control",
          execution: "ui_control",
          scope: "control",
          uiControl: "model",
          behavior: "arm_command",
          availableWhileRunning: true,
        });
      }
      if (caps?.modelEffortOptions || exec?.readiness.models.some((m) => m.efforts.length > 1)) {
        commands.push({
          id: "ui:effort",
          name: "effort",
          description: "调整推理深度档位（联动推理滑块）",
          argumentHint: "[档位]",
          source: "ui_control",
          execution: "ui_control",
          scope: "control",
          uiControl: "effort",
          behavior: "arm_command",
          availableWhileRunning: true,
        });
      }
      if (caps?.fastTier) {
        commands.push({
          id: "ui:fast",
          name: "fast",
          description: "切换 Fast 极速档位（联动 Fast 芯片）",
          argumentHint: "[on | off]",
          source: "ui_control",
          execution: "ui_control",
          scope: "control",
          uiControl: "fast",
          behavior: "arm_command",
          availableWhileRunning: true,
        });
      }
      if ((caps?.permissionModes.length ?? 0) > 0) {
        commands.push({
          id: "ui:permissions",
          name: "permissions",
          aliases: ["perm"],
          description: "切换权限模式（联动权限菜单）",
          argumentHint: `[${caps?.permissionModes.join(" | ")}]`,
          source: "ui_control",
          execution: "ui_control",
          scope: "control",
          uiControl: "permissions",
          behavior: "arm_command",
          availableWhileRunning: true,
        });
      }
      commands.push({
        id: "ui:context",
        name: "context",
        aliases: ["ctx"],
        description: "分屏查看当前 Agent 的详细上下文构成与消耗轨迹",
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        uiControl: "context",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: true,
      });
      if (opts.executor === "claude") {
        commands.push(
          {
            id: "claude:code-review",
            name: "code-review",
            aliases: ["review"],
            argumentHint: "[low|medium|high|max] [--fix] [<pr#>|<branch>|<path>]",
            description: "深度审查当前变更、PR 或分支的正确性缺陷与规则违背",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
          {
            id: "claude:simplify",
            name: "simplify",
            argumentHint: "[<target>]",
            description: "审视改动代码的复用性、简洁度与效率并直接优化",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
          {
            id: "claude:init",
            name: "init",
            description: "初始化或刷新项目 CLAUDE.md 代码库指南",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
          {
            id: "claude:security-review",
            name: "security-review",
            description: "针对当前变更执行安全边界与权限风险审查",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
        );
      } else if (opts.executor === "opencode") {
        commands.push(
          {
            id: "opencode:init",
            name: "init",
            description: "引导生成或更新 AGENTS.md 项目说明",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
          {
            id: "opencode:review",
            name: "review",
            argumentHint: "[commit|branch|pr]",
            description: "审查未提交变更、指定提交或分支",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
          {
            id: "opencode:compact",
            name: "compact",
            description: "压缩当前 OpenCode 会话上下文",
            source: "agent_builtin",
            execution: "prompt",
            scope: "builtin",
            behavior: "arm_command",
          },
        );
      } else if (opts.executor === "pi") {
        commands.push(
          {
            id: "pi:extension:websearch",
            name: "websearch",
            description: "打开联网检索扩展并整理参考来源",
            source: "agent_extension",
            execution: "prompt",
            scope: "user",
            behavior: "arm_command",
          },
          {
            id: "pi:prompt:council",
            name: "council",
            description: "多视角评审当前架构与设计方案",
            source: "agent_prompt",
            execution: "prompt",
            scope: "user",
            behavior: "insert_chip",
          },
        );
      }
      // Adopted Library skills + representative native Agent skills
      const seenSkill = new Set<string>();
      for (const entry of state.library) {
        if (entry.resource.kind !== "skill") continue;
        const targeted = entry.targets.some(
          (tg) =>
            (tg.workspaceId === null || tg.workspaceId === workspaceId) &&
            (tg.executor === null || tg.executor === opts.executor),
        );
        if (!targeted && entry.targets.length > 0) continue;
        seenSkill.add(entry.resource.name);
        commands.push({
          id: `library:skill:${entry.resource.name}`,
          name: entry.resource.name,
          ...(opts.executor === "pi" ? { invokeText: `/skill:${entry.resource.name}` } : {}),
          description: entry.resource.description,
          source: "library_skill",
          execution:
            opts.executor === "codex" || opts.executor === "ramulus" || opts.executor === "pi"
              ? "structured_skill"
              : "prompt",
          scope: "library",
          behavior: "insert_chip",
          availableWhileRunning: true,
        });
      }
      if (opts.executor === "codex" || opts.executor === "claude" || opts.executor === "pi") {
        const nativeSamples = [
          {
            name: "agent-protocol-review",
            displayName: "Agent Protocol Review",
            description: "审查外部 Agent 协议边界、握手版本、取消竞态与进程组清理",
            scope: "user",
          },
          {
            name: "property-based-testing",
            displayName: "Property-Based Testing",
            description: "为解析器、序列化与领域不变量编写属性测试",
            scope: "project",
          },
        ];
        for (const s of nativeSamples) {
          if (seenSkill.has(s.name)) continue;
          commands.push({
            id: `${opts.executor}:skill:${s.name}`,
            name: s.name,
            ...(opts.executor === "pi" ? { invokeText: `/skill:${s.name}` } : {}),
            displayName: s.displayName,
            description: s.description,
            source: "agent_skill",
            execution: opts.executor === "codex" || opts.executor === "pi" ? "structured_skill" : "prompt",
            scope: s.scope,
            behavior: "insert_chip",
            availableWhileRunning: true,
          });
        }
      }
      return {
        workspaceId,
        executor: opts.executor,
        agentId: opts.agentId ?? null,
        commands,
        origin: opts.agentId ? "live_session" : "workspace_probe",
        probedAt: Date.now(),
      };
    },
    async refreshExecutors() {
      await wait();
      emit({ type: "executors.updated", executors: clone(state.executors) });
    },
    async pair() {
      await wait();
    },
    async createPairCode(): Promise<PairCode> {
      await wait();
      return { code: "FIXTURE-0000", expiresAt: Date.now() + 10 * 60_000 };
    },
    deviceAccess: {
      async invite(input: InviteRequest): Promise<HostInvitation> {
        await wait();
        const routes: HostInvitation["routes"] = [];
        if (fixtureRemoteAccess.config.lanOrigin) {
          routes.push({ kind: "lan", origin: fixtureRemoteAccess.config.lanOrigin });
        } else if (fixtureRemoteAccess.config.lanEnabled) {
          routes.push({ kind: "lan", origin: "http://192.168.1.42:4317" });
        }
        if (fixtureRemoteAccess.config.tailscaleOrigin) {
          routes.push({ kind: "tailscale", origin: fixtureRemoteAccess.config.tailscaleOrigin });
        } else if (fixtureRemoteAccess.config.lanEnabled) {
          routes.push({ kind: "tailscale", origin: "http://100.64.0.10:4317" });
        }
        for (const extra of input.extraOrigins ?? []) {
          routes.push({ kind: "lan", origin: extra });
        }
        if (input.relay && fixtureRemoteAccess.config.relayConfigured) {
          routes.push({
            kind: "relay",
            origin: fixtureRemoteAccess.config.relayUrl || "wss://relay.ramulus.app",
            hostPublicKey: "MCowBQYDK2VwAyEAfixtureRelayHostKey0000000000000000000000",
            accessToken: "A".repeat(43),
          });
        }
        if (!routes.length) {
          routes.push({ kind: "lan", origin: "https://192.168.1.42:4317" });
        }
        return {
          id: uid("inv"),
          code: "B".repeat(43),
          hostId: state.host.id,
          dataEpoch: "fixture-epoch-1",
          publicKey: "MCowBQYDK2VwAyEAfixtureHostPublicKey000000000000000000001",
          routes,
          expiresAt: Date.now() + 10 * 60_000,
          shortCode: "K7M4-9P2X",
        };
      },
      async list(): Promise<DeviceGrant[]> {
        await wait();
        return clone(fixtureDeviceGrants);
      },
      async update(id: string, input: UpdateDeviceGrant): Promise<DeviceGrant> {
        await wait();
        let updated: DeviceGrant | null = null;
        fixtureDeviceGrants = fixtureDeviceGrants.map((grant) => {
          if (grant.id !== id) return grant;
          const next: DeviceGrant = {
            ...grant,
            capabilities: Array.from(new Set<DeviceCapability>(["read", ...input.capabilities])),
            ...(input.agentDispatchWorkspaceIds !== undefined
              ? { agentDispatchWorkspaceIds: [...input.agentDispatchWorkspaceIds] }
              : {}),
          };
          updated = next;
          return next;
        });
        if (!updated) throw new HostRequestError(404, "not_found", `Device grant ${id} not found`);
        return clone(updated);
      },
      async revoke(id: string): Promise<void> {
        await wait();
        fixtureDeviceGrants = fixtureDeviceGrants.map((grant) =>
          grant.id === id ? { ...grant, revokedAt: Date.now() } : grant,
        );
      },
    },
    async discoverDevServers() {
      await wait();
      return [
        {
          url: "http://127.0.0.1:5173",
          port: 5173,
          host: "127.0.0.1",
          pid: 9120,
          process: "node",
          cwd: "/Users/dev/ramulus/apps/web",
          title: "Ramulus Workbench",
          favicon: null,
          workspaceMatch: true,
          framework: "Vite",
          projectName: "apps/web",
          kind: "web",
        },
        {
          url: "http://127.0.0.1:8787",
          port: 8787,
          host: "127.0.0.1",
          pid: 9128,
          process: "node",
          cwd: "/Users/dev/ramulus/apps/api",
          title: "apps/api · Hono",
          favicon: null,
          workspaceMatch: true,
          framework: "Hono",
          projectName: "apps/api",
          kind: "api",
        },
        {
          url: "http://127.0.0.1:6006",
          port: 6006,
          host: "127.0.0.1",
          pid: 9410,
          process: "node",
          cwd: "/Users/dev/design-system",
          title: "Design System",
          favicon: null,
          workspaceMatch: false,
          framework: "Storybook",
          projectName: "design-system",
          kind: "web",
        },
      ];
    },
    browser: ((): BrowserClient => {
      const fixtureProfiles: BrowserProfileInfo[] = [
        { id: "default", name: "Default", color: "#5e6ad2", activeSessions: 1, hasStorageData: true },
        { id: "staging", name: "Staging", color: "#2d9f74", activeSessions: 0, hasStorageData: true },
      ];
      const findBrowser = (id: string): BrowserSession => {
        const found = state.browserSessions.find((b) => b.id === id);
        if (!found) throw new HostRequestError(404, "not_found", `Browser session ${id} not found`);
        return found;
      };
      const renderSyntheticBrowserFrame = (
        sess: BrowserSession,
        tick = 0,
      ): { dataBase64: string; width: number; height: number } => {
        const width =
          sess.customViewport?.width ?? (sess.viewport === "phone" ? 390 : sess.viewport === "tablet" ? 820 : 1280);
        const height =
          sess.customViewport?.height ?? (sess.viewport === "phone" ? 844 : sess.viewport === "tablet" ? 1180 : 800);
        if (typeof document === "undefined") {
          return { dataBase64: "", width, height };
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const isDark = sess.appearance === "dark";
          ctx.fillStyle = isDark ? "#17171a" : "#f8f7f4";
          ctx.fillRect(0, 0, width, height);
          ctx.fillStyle = isDark ? "#232329" : "#ffffff";
          ctx.beginPath();
          ctx.roundRect(28, 28, width - 56, 68, 20);
          ctx.fill();
          ctx.fillStyle = isDark ? "#ececec" : "#1c1b18";
          ctx.font = "600 22px -apple-system, BlinkMacSystemFont, sans-serif";
          ctx.fillText(sess.title || sess.url || "Ramulus Live Browser", 52, 68);
          ctx.fillStyle = isDark ? "#9a99a4" : "#6e6b62";
          ctx.font = "14px ui-monospace, SFMono-Regular, monospace";
          ctx.fillText(sess.url || "about:blank", 52, 126);
          ctx.fillStyle = isDark ? "#262730" : "#efede7";
          ctx.beginPath();
          ctx.roundRect(28, 152, width - 56, Math.max(180, height - 220), 22);
          ctx.fill();
          ctx.fillStyle = "#5e6ad2";
          ctx.beginPath();
          ctx.roundRect(56, 188, 172, 42, 21);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.font = "600 15px -apple-system, BlinkMacSystemFont, sans-serif";
          ctx.fillText(`Live Stream · #${tick}`, 76, 214);
        }
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        return { dataBase64: dataUrl.split(",")[1] ?? "", width, height };
      };
      return {
        async status() {
          await wait(20);
          return {
            ready: true,
            backend: "desktop_bridge",
            desktopBridgeConnected: true,
            headlessAvailable: true,
            activeSessions: state.browserSessions.length,
            message: null,
          };
        },
        async listProfiles() {
          await wait(15);
          return clone(fixtureProfiles);
        },
        async createProfile(input) {
          await wait(20);
          const id = (input.id || input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, 32) || uid("prof");
          const created: BrowserProfileInfo = {
            id,
            name: input.name,
            ...(input.color ? { color: input.color } : {}),
            activeSessions: 0,
            hasStorageData: false,
            createdAt: Date.now(),
          };
          fixtureProfiles.push(created);
          return clone(created);
        },
        async deleteProfile(profileId) {
          await wait(15);
          const idx = fixtureProfiles.findIndex((p) => p.id === profileId);
          if (idx >= 0) fixtureProfiles.splice(idx, 1);
        },
        async listSessions(workspaceId) {
          await wait(20);
          return clone(
            workspaceId ? state.browserSessions.filter((b) => b.workspaceId === workspaceId) : state.browserSessions,
          );
        },
        async getSession(sessionId) {
          await wait(15);
          return clone(findBrowser(sessionId));
        },
        async openSession(opts = {}) {
          await wait(30);
          const nowTs = Date.now();
          const url = opts.url?.trim() || "";
          const sess: BrowserSession = {
            id: uid("bs"),
            workspaceId: opts.workspaceId ?? null,
            agentId: opts.agentId ?? null,
            ownerKind: opts.agentId ? "agent" : "user",
            name: opts.name ?? null,
            customTitle: opts.customTitle ?? null,
            lifecycle: opts.lifecycle ?? "workspace",
            url,
            title: url ? (URL.parse(url)?.host ?? url) : "",
            favicon: null,
            profileId: opts.profileId ?? "default",
            viewport: opts.viewport ?? "responsive",
            customViewport: opts.customViewport ?? null,
            rotated: opts.rotated ?? false,
            zoom: opts.zoom ?? 1,
            appearance: opts.appearance ?? "system",
            state: url ? "ready" : "idle",
            backend: "desktop_bridge",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            audible: false,
            muted: false,
            consoleErrorCount: 0,
            networkErrorCount: 0,
            lastError: null,
            controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
            handoff: null,
            createdAt: nowTs,
            updatedAt: nowTs,
            lastActivityAt: nowTs,
          };
          state.browserSessions.push(sess);
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async updateSession(sessionId, patch) {
          await wait(20);
          const sess = findBrowser(sessionId);
          if (patch.workspaceId !== undefined) sess.workspaceId = patch.workspaceId;
          if (patch.name !== undefined) sess.name = patch.name;
          if (patch.customTitle !== undefined) sess.customTitle = patch.customTitle;
          sess.updatedAt = Date.now();
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async syncState(sessionId, patch) {
          const sess = findBrowser(sessionId);
          Object.assign(sess, patch, { updatedAt: Date.now(), lastActivityAt: Date.now() });
          if (patch.url && sess.state === "idle") sess.state = "ready";
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async closeSession(sessionId) {
          await wait(20);
          removeBrowserSession(sessionId);
        },
        async navigate(sessionId, url) {
          await wait(20);
          const sess = findBrowser(sessionId);
          sess.url = url;
          sess.title = URL.parse(url)?.host ?? url;
          sess.state = "ready";
          sess.updatedAt = Date.now();
          sess.lastActivityAt = sess.updatedAt;
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async back(sessionId) {
          return clone(findBrowser(sessionId));
        },
        async forward(sessionId) {
          return clone(findBrowser(sessionId));
        },
        async reload(sessionId) {
          return clone(findBrowser(sessionId));
        },
        async snapshot(sessionId) {
          const sess = findBrowser(sessionId);
          return {
            sessionId,
            revision: 1,
            url: sess.url,
            title: sess.title,
            viewport: { width: 1280, height: 800 },
            nodes: [],
            textExcerpt: sess.title,
            consoleErrorCount: sess.consoleErrorCount,
            networkErrorCount: sess.networkErrorCount,
            screenshotBase64: null,
            screenshotMime: null,
          };
        },
        async act(sessionId) {
          const sess = findBrowser(sessionId);
          return { ok: true, sessionId, url: sess.url, title: sess.title };
        },
        async batch(sessionId, steps, opts) {
          const sess = findBrowser(sessionId);
          return {
            ok: true,
            sessionId,
            url: sess.url,
            title: sess.title,
            completedSteps: steps.length,
            totalSteps: steps.length,
            steps: steps.map((step, index) => ({ index, kind: step.kind, ok: true, elapsedMs: 5 })),
            ...(opts?.includeSnapshot
              ? {
                  snapshot: {
                    sessionId,
                    revision: 2,
                    url: sess.url,
                    title: sess.title,
                    viewport: { width: 1280, height: 800 },
                    nodes: [],
                    textExcerpt: sess.title,
                    consoleErrorCount: sess.consoleErrorCount,
                    networkErrorCount: sess.networkErrorCount,
                    screenshotBase64: null,
                    screenshotMime: null,
                  },
                }
              : {}),
          };
        },
        async rawInput() {
          return { ok: true as const };
        },
        async eval(sessionId, expression) {
          const sess = findBrowser(sessionId);
          const trimmed = expression.trim();
          if (trimmed === "document.title") return { ok: true, value: sess.title, type: "string" };
          if (trimmed === "location.href") return { ok: true, value: sess.url, type: "string" };
          return { ok: true, value: `Evaluated: ${trimmed}`, type: "string" };
        },
        async console() {
          return [];
        },
        async network() {
          return [];
        },
        async har(sessionId) {
          const sess = findBrowser(sessionId);
          return {
            sessionId,
            url: sess.url,
            title: sess.title,
            capturedAt: Date.now(),
            entryCount: 0,
            har: { log: { version: "1.2", creator: { name: "Ramulus", version: "1.0" }, entries: [] } },
          };
        },
        async setViewport(sessionId, spec) {
          const sess = findBrowser(sessionId);
          if (spec.viewport) sess.viewport = spec.viewport;
          if (spec.appearance) sess.appearance = spec.appearance;
          if (spec.zoom !== undefined) sess.zoom = spec.zoom;
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async screenshot(sessionId) {
          const sess = findBrowser(sessionId);
          const frame = renderSyntheticBrowserFrame(sess, 1);
          return { base64: frame.dataBase64, mime: "image/jpeg" };
        },
        async wait(sessionId, input) {
          const sess = findBrowser(sessionId);
          return { matched: true, until: input.until, elapsedMs: 10, url: sess.url, title: sess.title };
        },
        async emergencyStop(sessionId) {
          const sess = findBrowser(sessionId);
          sess.state = "ready";
          sess.controller = { kind: "none", actorId: null, leaseId: null, expiresAt: null };
          sess.updatedAt = Date.now();
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        connectStream(sessionId, callbacks) {
          let closed = false;
          let tick = 0;
          const emitFrame = () => {
            if (closed) return;
            const sess = state.browserSessions.find((b) => b.id === sessionId);
            if (!sess) return;
            tick += 1;
            const frame = renderSyntheticBrowserFrame(sess, tick);
            callbacks.onFrame({
              dataBase64: frame.dataBase64,
              mime: "image/jpeg",
              width: frame.width,
              height: frame.height,
              timestamp: Date.now(),
            });
          };
          const startTimer = setTimeout(() => {
            if (closed) return;
            const sess = state.browserSessions.find((b) => b.id === sessionId);
            callbacks.onReady?.({ sessionId, backend: sess?.backend ?? "headless_cdp" });
            emitFrame();
          }, 25);
          const interval = setInterval(emitFrame, 900);
          return {
            async sendInput() {
              emitFrame();
            },
            navigate(url) {
              const sess = state.browserSessions.find((b) => b.id === sessionId);
              if (sess) {
                sess.url = url;
                sess.title = URL.parse(url)?.host ?? url;
                emit({ type: "browser.session.upserted", session: clone(sess) });
                emitFrame();
              }
            },
            back() {
              emitFrame();
            },
            forward() {
              emitFrame();
            },
            reload() {
              emitFrame();
            },
            close() {
              closed = true;
              clearTimeout(startTimer);
              clearInterval(interval);
              callbacks.onClose?.("closed");
            },
          };
        },
        async takeControl(sessionId) {
          const nowTs = Date.now();
          return { id: uid("bl"), sessionId, holderKind: "human", holderId: "operator", expiresAt: nowTs + 600_000 };
        },
        async renewLease(sessionId, leaseId) {
          return {
            id: leaseId,
            sessionId,
            holderKind: "human",
            holderId: "operator",
            expiresAt: Date.now() + 600_000,
          };
        },
        async releaseControl() {},
        async requestHandoff(sessionId, input) {
          const sess = findBrowser(sessionId);
          const handoff = {
            handoffId: uid("bh"),
            agentId: sess.agentId ?? "operator",
            kind: input.kind ?? ("custom" as const),
            reason: input.reason,
            status: "waiting" as const,
            requestedAt: Date.now(),
            resolvedAt: null,
            resolutionNote: null,
          };
          sess.handoff = handoff;
          sess.state = "handoff_waiting";
          sess.updatedAt = Date.now();
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(handoff);
        },
        async resumeHandoff(sessionId, opts) {
          const sess = findBrowser(sessionId);
          sess.handoff = sess.handoff
            ? { ...sess.handoff, status: "resumed", resolvedAt: Date.now(), resolutionNote: opts?.note ?? null }
            : null;
          sess.state = "ready";
          sess.updatedAt = Date.now();
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
        async cancelHandoff(sessionId) {
          const sess = findBrowser(sessionId);
          sess.handoff = null;
          sess.state = "ready";
          sess.updatedAt = Date.now();
          emit({ type: "browser.session.upserted", session: clone(sess) });
          return clone(sess);
        },
      };
    })(),
    async createTerminal(workspaceId, opts): Promise<TerminalInfo> {
      await wait();
      const w = state.workspaces.find((x) => x.id === workspaceId);
      if (!w) throw new HostRequestError(404, "not_found", "找不到这个工作区");
      if (w.unavailable) throw new HostRequestError(503, "workspace_unavailable", w.unavailable);
      const nowTs = Date.now();
      const info: TerminalInfo = {
        id: uid("term"),
        workspaceId,
        title: opts?.customTitle ?? opts?.name ?? "zsh",
        name: opts?.name ?? null,
        customTitle: opts?.customTitle ?? null,
        cwd: opts?.cwd ?? w.path,
        command: opts?.command ?? null,
        ownerKind: "user",
        agentId: null,
        lifecycle: opts?.lifecycle ?? "workspace",
        running: true,
        exitCode: null,
        createdAt: nowTs,
        updatedAt: nowTs,
        lastActivityAt: nowTs,
      };
      const t: TerminalSession = { info, path: w.path, line: "", buffer: "", channels: new Set() };
      terminals.set(info.id, t);
      write(t, "合成终端 · 命令不会真正执行\r\n$ ");
      emit({ type: "terminal.upserted", terminal: clone(info) });
      return clone(info);
    },
    async renameTerminal(id, patch) {
      await wait(15);
      const t = terminalOf(id);
      t.info = {
        ...t.info,
        ...(patch.customTitle !== undefined ? { customTitle: patch.customTitle } : {}),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        updatedAt: Date.now(),
      };
      emit({ type: "terminal.upserted", terminal: clone(t.info) });
      return clone(t.info);
    },
    async restartTerminal(id) {
      await wait(20);
      const t = terminalOf(id);
      t.buffer = "$ ";
      t.info = { ...t.info, running: true, exitCode: null, updatedAt: Date.now(), lastActivityAt: Date.now() };
      emit({ type: "terminal.upserted", terminal: clone(t.info) });
      return clone(t.info);
    },
    async closeTerminal(id) {
      await wait();
      const t = terminalOf(id);
      t.info = { ...t.info, running: false, exitCode: 0 };
      for (const channel of t.channels) {
        channel.closed = true;
        push(channel, { type: "exit", exitCode: 0 });
      }
      terminals.delete(id);
      emit({ type: "terminal.removed", terminalId: id });
    },
    async terminalInput(id, data) {
      const t = terminalOf(id);
      for (const ch of data) {
        if (ch === "\r") {
          write(t, "\r\n");
          const line = t.line;
          t.line = "";
          run(t, line);
        } else if (ch === "\x7f") {
          if (t.line) {
            t.line = t.line.slice(0, -1);
            write(t, "\b \b");
          }
        } else if (ch >= " ") {
          t.line += ch;
          write(t, ch);
        }
      }
    },
    async terminalResize(id) {
      terminalOf(id);
    },
    async *streamTerminal(id, signal) {
      const t = terminalOf(id);
      const channel: Channel<TerminalStreamMessage> = {
        queue: t.buffer ? [{ type: "data", data: t.buffer }] : [],
        wake: null,
        closed: disposed,
      };
      t.channels.add(channel);
      try {
        yield* drain(channel, signal);
      } finally {
        t.channels.delete(channel);
      }
    },
    emitGitCloneProgress,
    async gitCloneStatus() {
      return { operations: [...activeFixtureClones.values()] };
    },
    async cancelGitClone(input) {
      const id = input.operationId ?? input.commandId ?? "";
      for (const [opId, ev] of activeFixtureClones) {
        if (opId === id || ev.commandId === id) {
          emitGitCloneProgress({
            ...ev,
            phase: "cancelled",
            error: "Clone cancelled",
            updatedAt: Date.now(),
          });
          return { cancelled: true };
        }
      }
      return { cancelled: false };
    },
    async *observe(since, signal, onOpen) {
      const ch: Channel<Observed> = { queue: clone(log.filter((e) => e.seq > since)), wake: null, closed: disposed };
      observers.add(ch);
      try {
        if (!ch.closed && !signal.aborted) onOpen?.();
        yield* drain(ch, signal);
      } finally {
        observers.delete(ch);
      }
    },
  };
}
