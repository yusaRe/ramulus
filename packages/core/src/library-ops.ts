// Operational Library contracts: Settings, Opt-in Native Sync, Native Inventory,
// MCP Health / OAuth / Router / Market, Skills Market / Updates, Hook Dry-run, and Effective Preview.
import { z } from "zod";
import { LibraryKind, LibraryMcp, LibraryTarget } from "./library.ts";
import { AgentAccessMode, ExecutorId, Id } from "./model.ts";
import { LibraryAssets } from "./native-assets.ts";
import { OrchestrationMode, PackageSlug } from "./skills.ts";
import { BuiltinSkillsPolicy, RoleArchetype, SuiteCategory } from "./skills-meta.ts";

// ── Capability Routing Settings & Preview ──

export const CapabilitySlotBinding = z.object({
  executor: ExecutorId.nullable().default(null),
  model: z.string().trim().min(1).max(160).nullable().default(null),
  effort: z.string().trim().min(1).max(64).nullable().default(null),
  fallback: z.enum(["inherit", "any-ready"]).default("inherit"),
});
export type CapabilitySlotBinding = z.infer<typeof CapabilitySlotBinding>;

export const CapabilityRoutingSettings = z.object({
  enabled: z.boolean().default(true),
  preferHeterogeneousReview: z.boolean().default(true),
  slots: z.partialRecord(RoleArchetype, CapabilitySlotBinding).default({}),
  suiteOverrides: z.record(PackageSlug, z.record(PackageSlug, CapabilitySlotBinding)).default({}),
});
export type CapabilityRoutingSettings = z.infer<typeof CapabilityRoutingSettings>;

export const RoutingSource = z.enum([
  "explicit",
  "suite-override",
  "profile",
  "capability-slot",
  "heterogeneous-review",
  "inherited",
  "degraded-fallback",
]);
export type RoutingSource = z.infer<typeof RoutingSource>;

export const SuitePreviewRole = z.object({
  role: PackageSlug,
  description: z.string(),
  access: AgentAccessMode,
  archetype: RoleArchetype.nullable(),
  isEntry: z.boolean(),
  resolvedExecutor: ExecutorId.nullable(),
  resolvedModel: z.string().nullable(),
  resolvedEffort: z.string().nullable(),
  routingSource: RoutingSource,
  routingReason: z.string(),
  heterogeneousWith: PackageSlug.nullable(),
  degradedReason: z.string().nullable(),
  ready: z.boolean(),
  requiredHostTags: z.array(z.string()).default([]),
});
export type SuitePreviewRole = z.infer<typeof SuitePreviewRole>;

export const SuitePreview = z.object({
  suite: PackageSlug,
  category: SuiteCategory,
  mode: OrchestrationMode,
  entryProfile: PackageSlug,
  workspaceId: Id.nullable(),
  parentExecutor: ExecutorId.nullable(),
  readyExecutorCount: z.number().int().nonnegative(),
  roles: z.array(SuitePreviewRole),
});
export type SuitePreview = z.infer<typeof SuitePreview>;

export const CapabilityRoutingRecommendResponse = z.object({
  readyExecutors: z.array(ExecutorId),
  recommended: CapabilityRoutingSettings,
  rationale: z.partialRecord(RoleArchetype, z.string()),
});
export type CapabilityRoutingRecommendResponse = z.infer<typeof CapabilityRoutingRecommendResponse>;

// ── Library Settings (persisted per Host) ──

export const LibraryInstructionSet = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(200).optional(),
});
export type LibraryInstructionSet = z.infer<typeof LibraryInstructionSet>;

export const LibrarySyncKind = z.enum(["instruction", "mcp", "skill", "hook", "profile"]);
export type LibrarySyncKind = z.infer<typeof LibrarySyncKind>;

export const LibraryNativeSyncExecutorConfig = z.object({
  enabled: z.boolean().default(true),
  kinds: z.array(LibrarySyncKind).default(["instruction", "mcp", "skill", "hook", "profile"]),
  skillDelivery: z.enum(["inherit", "link", "copy"]).default("inherit"),
});
export type LibraryNativeSyncExecutorConfig = z.infer<typeof LibraryNativeSyncExecutorConfig>;

export const LibrarySettings = z.object({
  nativeAssets: LibraryAssets.optional(),
  activeInstructionSetId: z.string().trim().min(1).max(64).default("default"),
  instructionSets: z
    .array(LibraryInstructionSet)
    .min(1)
    .max(32)
    .default([{ id: "default", name: "Default" }]),
  mcpRouter: z
    .object({
      enabled: z.boolean().default(false),
      onDemandOver: z.number().int().min(0).max(200).default(10),
      allTools: z.boolean().default(false),
      codeMode: z.boolean().default(true),
      note: z.string().trim().max(80).default(""),
    })
    .default({ enabled: false, onDemandOver: 10, allTools: false, codeMode: true, note: "" }),
  skillRouter: z
    .object({
      enabled: z.boolean().default(false),
      generateSlashStubs: z.boolean().default(true),
    })
    .default({ enabled: false, generateSlashStubs: true }),
  builtinSkills: BuiltinSkillsPolicy.default({ enabled: true, disabled: [] }),
  nativeSync: z
    .object({
      enabled: z.boolean().default(true),
      projectSync: z.boolean().default(true),
      /** Checkout-local by default. Only unregistered Git siblings may follow a workspace. */
      followWorktrees: z.array(Id).optional(),
      /** Local file ownership overrides the automated writer, without changing session assignments. */
      localInstructionFiles: z.array(z.object({ workspaceId: Id, file: z.string().min(1).max(256) })).optional(),
      skillDelivery: z.enum(["link", "copy"]).default("link"),
      sharedAgentsSkillsDir: z.boolean().default(false),
      includeBuiltinSkills: z.boolean().default(false),
      skillAutoUpdate: z.boolean().default(false),
      executors: z.record(z.string(), LibraryNativeSyncExecutorConfig).default({}),
    })
    .default({
      enabled: true,
      projectSync: true,
      skillDelivery: "link",
      sharedAgentsSkillsDir: false,
      includeBuiltinSkills: false,
      skillAutoUpdate: false,
      executors: {},
    }),
  capabilityRouting: CapabilityRoutingSettings.default({
    enabled: true,
    preferHeterogeneousReview: true,
    slots: {},
    suiteOverrides: {},
  }),
});
export type LibrarySettings = z.infer<typeof LibrarySettings>;

export const DEFAULT_LIBRARY_SETTINGS: LibrarySettings = LibrarySettings.parse({});

// ── Opt-in Host Native Sync Status, Conflicts & Backups ──

export const NativeSyncProblem = z.object({
  instructionIssue: z.enum(["shared_path", "modified", "unreadable", "backup_failed", "write_failed"]).optional(),
  affectedExecutors: z.array(ExecutorId).optional(),
  workspaceId: Id.optional(),
  nativeAsset: z.object({ kind: z.enum(["command", "rule"]), workspaceId: Id.nullable() }).optional(),
  id: z.string().min(1),
  executor: ExecutorId,
  kind: LibrarySyncKind,
  entryId: Id.nullable(),
  name: z.string(),
  path: z.string(),
  code: z.enum([
    "user_owned_clash",
    "user_modified",
    "unsupported_format",
    "unsupported_transport",
    "missing_env_syntax",
    "io_error",
  ]),
  message: z.string(),
  detectedAt: z.number().int(),
});
export type NativeSyncProblem = z.infer<typeof NativeSyncProblem>;

export const NativeSyncBackupSummary = z.object({
  id: z.string().min(1),
  createdAt: z.number().int(),
  reason: z.string(),
  fileCount: z.number().int().nonnegative(),
  paths: z.array(z.string()),
});
export type NativeSyncBackupSummary = z.infer<typeof NativeSyncBackupSummary>;

export const NativeInventorySource = z.union([ExecutorId, z.literal("shared-agents")]);
export type NativeInventorySource = z.infer<typeof NativeInventorySource>;

export const ProjectOwnItem = z.object({
  kind: LibrarySyncKind,
  executor: NativeInventorySource,
  name: z.string(),
  path: z.string(),
  summary: z.string(),
});
export type ProjectOwnItem = z.infer<typeof ProjectOwnItem>;

export const ProjectNativeStatus = z.object({
  workspaceId: Id,
  projectId: Id,
  name: z.string(),
  path: z.string(),
  isGitRepo: z.boolean(),
  excludePath: z.string().nullable(),
  excludedCount: z.number().int().nonnegative(),
  worktreeSiblings: z
    .array(
      z.object({
        workspaceId: Id.nullable(),
        path: z.string(),
        branch: z.string().nullable(),
      }),
    )
    .default([]),
  appliedCount: z.number().int().nonnegative(),
  lastSyncedAt: z.number().int().nullable(),
  ownItems: z.array(ProjectOwnItem).default([]),
});
export type ProjectNativeStatus = z.infer<typeof ProjectNativeStatus>;

export const ProjectExportBundle = z.object({
  formatVersion: z.literal(1),
  exportedAt: z.number().int(),
  workspaceName: z.string(),
  entries: z.array(
    z.object({
      kind: LibraryKind,
      name: z.string(),
      note: z.string().optional(),
      group: z.string().optional(),
      resource: z.record(z.string(), z.unknown()),
      executors: z.array(ExecutorId),
      disabledExecutors: z.array(ExecutorId).default([]),
    }),
  ),
  globalDisableOverrides: z
    .array(
      z.object({
        kind: LibraryKind,
        name: z.string(),
        executors: z.array(ExecutorId),
      }),
    )
    .default([]),
});
export type ProjectExportBundle = z.infer<typeof ProjectExportBundle>;

export const NativeSyncExecutorStatus = z.object({
  projectMcpFile: z.string().optional(),
  projectKinds: z.array(LibrarySyncKind).optional(),
  enabledKinds: z.array(LibrarySyncKind).optional(),
  mcpTransports: z.array(z.enum(["stdio", "http", "sse"])).optional(),
  /** Last successful materializations. A receipt does not confirm a running app loaded a file. */
  appliedItems: z
    .array(
      z.object({
        kind: LibrarySyncKind,
        entryId: Id.nullable(),
        entryKey: z.string(),
        path: z.string().optional(),
        /** This receipt came from a shared skill directory, not a direct assignment. */
        shared: z.boolean().optional(),
        workspaceId: Id.nullable(),
        syncedAt: z.number().int(),
      }),
    )
    .optional(),
  executor: ExecutorId,
  enabled: z.boolean(),
  installed: z.boolean().default(true),
  gone: z.boolean().default(false),
  readsSharedSkills: z.boolean().default(false),
  hooksDisabled: z.string().nullable().default(null),
  skillDelivery: z.enum(["link", "copy"]).default("link"),
  mcpRouterState: z.enum(["off", "connected", "direct_only", "unsupported"]).default("off"),
  skillRouterState: z.enum(["off", "routed", "direct_only", "unsupported"]).default("off"),
  supportedKinds: z.array(LibrarySyncKind),
  appliedCount: z.number().int().nonnegative(),
  lastSyncedAt: z.number().int().nullable(),
  paths: z.record(z.string(), z.string()),
});
export type NativeSyncExecutorStatus = z.infer<typeof NativeSyncExecutorStatus>;

export const ProjectMcpSelection = z.object({
  executor: ExecutorId,
  entries: z
    .array(z.object({ entryId: Id, revision: z.number().int().positive() }))
    .min(1)
    .max(200),
});
export type ProjectMcpSelection = z.infer<typeof ProjectMcpSelection>;
export const ProjectMcpPreview = z.object({
  executor: ExecutorId,
  file: z.string(),
  format: z.enum(["json", "toml"]),
  text: z.string(),
  included: z.array(z.string()),
  variables: z.array(z.string()),
  skipped: z.array(
    z.object({ name: z.string(), reason: z.enum(["sensitive", "unsupported", "unavailable", "changed"]) }),
  ),
});
export type ProjectMcpPreview = z.infer<typeof ProjectMcpPreview>;

export const InstructionSetPreview = z.object({
  from: Id,
  to: Id,
  version: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  changes: z.array(
    z.object({
      executor: ExecutorId,
      workspaceId: Id.nullable(),
      workspaceName: z.string().nullable(),
      file: z.string().nullable(),
      state: z.enum(["local", "conflict", "unverified", "session", "write", "withdraw"]),
      addenda: z.array(z.string()).optional(),
      added: z.array(z.string()),
      removed: z.array(z.string()),
    }),
  ),
});
export type InstructionSetPreview = z.infer<typeof InstructionSetPreview>;

export const NativeSyncStatus = z.object({
  instructionFiles: z
    .array(z.object({ executor: ExecutorId, workspaceId: Id.nullable(), setId: Id, path: z.string() }))
    .optional(),
  withdrawnInstructionFiles: z.array(z.string()).optional(),
  supportsProjectMcpCopy: z.boolean().optional(),
  supportsInstructionSetPreview: z.boolean().optional(),
  supportsAssignment: z.boolean().optional(),
  supportsBatchEdit: z.boolean().optional(),
  supportsInstructionProtection: z.boolean().optional(),
  nativeAssets: z
    .array(z.object({ key: z.string(), executors: z.array(ExecutorId), missingVariable: z.boolean() }))
    .optional(),
  enabled: z.boolean(),
  projectSync: z.boolean().default(true),
  lastSyncedAt: z.number().int().nullable(),
  libraryDir: z.string().default(""),
  skillsDir: z.string().default(""),
  sharedSkillsDir: z.string().default(""),
  backupsDir: z.string(),
  backups: z.array(NativeSyncBackupSummary),
  executors: z.array(NativeSyncExecutorStatus),
  problems: z.array(NativeSyncProblem),
  projects: z.array(ProjectNativeStatus).default([]),
});
export type NativeSyncStatus = z.infer<typeof NativeSyncStatus>;

// ── Read-only Native Inventory (what Host Agents already have installed) ──

export const NativeInventoryItem = z.object({
  executor: NativeInventorySource,
  kind: LibrarySyncKind,
  name: z.string(),
  path: z.string(),
  summary: z.string(),
  /** True when Ramulus Native Sync owns this exact entry on disk. */
  managedByRamulus: z.boolean(),
  /** Matching Ramulus Library entry ID if one already exists by kind+name. */
  libraryEntryId: Id.nullable(),
  /** True when this skill folder can be handed over cleanly ("Manage in Ramulus" + "Put back"). */
  homeOriginEligible: z.boolean().optional(),
  /** Non-secret metadata (e.g. transport type for MCP, event for Hook, file size for instructions). */
  meta: z.record(z.string(), z.string()).optional(),
});
export type NativeInventoryItem = z.infer<typeof NativeInventoryItem>;

export const NativePluginInventoryItem = z.object({
  format: z.enum(["claude", "codex", "pi"]),
  name: z.string(),
  version: z.string().nullable(),
  path: z.string(),
  enabled: z.boolean(),
  managedByRamulus: z.boolean(),
  description: z.string().default(""),
  /** Resolvable local directory or git/repo source usable with `libraryPluginsInstall`, or null when read-only. */
  importSource: z.string().nullable().optional(),
});
export type NativePluginInventoryItem = z.infer<typeof NativePluginInventoryItem>;

export const NativeImportItemSpec = z.object({
  executor: NativeInventorySource,
  kind: LibrarySyncKind,
  name: z.string().min(1),
  targetExecutors: z.array(ExecutorId).max(32).optional(),
});
export type NativeImportItemSpec = z.infer<typeof NativeImportItemSpec>;

export const NativeImportBatchResult = z.object({
  imported: z.array(
    z.object({
      entryId: Id,
      kind: LibrarySyncKind,
      name: z.string(),
    }),
  ),
  skipped: z.array(
    z.object({
      kind: LibrarySyncKind,
      name: z.string(),
      reason: z.string(),
    }),
  ),
  status: NativeSyncStatus.nullable().optional(),
});
export type NativeImportBatchResult = z.infer<typeof NativeImportBatchResult>;

export const ProjectImportItemSpec = z.object({
  kind: LibrarySyncKind,
  executor: NativeInventorySource,
  name: z.string().min(1),
  path: z.string().min(1),
  targetExecutors: z.array(ExecutorId).max(32).optional(),
});
export type ProjectImportItemSpec = z.infer<typeof ProjectImportItemSpec>;

export const ProjectImportResult = z.object({
  imported: z.array(
    z.object({
      entryId: Id,
      kind: LibrarySyncKind,
      name: z.string(),
    }),
  ),
  skipped: z.array(
    z.object({
      kind: LibrarySyncKind,
      name: z.string(),
      reason: z.string(),
    }),
  ),
  status: ProjectNativeStatus,
});
export type ProjectImportResult = z.infer<typeof ProjectImportResult>;

export const NativeInventorySnapshot = z.object({
  scannedAt: z.number().int(),
  items: z.array(NativeInventoryItem),
  plugins: z.array(NativePluginInventoryItem).default([]),
});
export type NativeInventorySnapshot = z.infer<typeof NativeInventorySnapshot>;

// ── Global Native Agent Files (machine-level ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, etc.) ──

export const GlobalAgentFileEntry = z.object({
  executor: ExecutorId,
  name: z.string(),
  path: z.string(),
  displayPath: z.string(),
  exists: z.boolean(),
  size: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nullable(),
  hasRamulusBlock: z.boolean(),
  nativeSyncEnabled: z.boolean(),
  extraPaths: z.record(z.string(), z.string()),
});
export type GlobalAgentFileEntry = z.infer<typeof GlobalAgentFileEntry>;

export const GlobalAgentFileContent = z.object({
  executor: ExecutorId,
  path: z.string(),
  displayPath: z.string(),
  exists: z.boolean(),
  text: z.string(),
  size: z.number().int().nonnegative(),
  hasRamulusBlock: z.boolean(),
});
export type GlobalAgentFileContent = z.infer<typeof GlobalAgentFileContent>;

/** The review token covers both the source on disk and the proposed text. */
export const GlobalFileChange = z.strictObject({
  text: z.string().optional(),
  version: z.string().length(64).optional(),
});
export type GlobalFileChange = z.infer<typeof GlobalFileChange>;
export const GlobalFileResult = z.object({
  version: z.string(),
  result: z.enum(["preview", "unchanged", "applied"]),
  before: GlobalAgentFileContent,
  after: GlobalAgentFileContent,
});
export type GlobalFileResult = z.infer<typeof GlobalFileResult>;

// ── MCP Health, Tools, OAuth & Market ──

export const McpToolSummary = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolSummary = z.infer<typeof McpToolSummary>;

export const McpOAuthAccountSummary = z.object({
  id: Id,
  label: z.string(),
  email: z.string().nullable().optional(),
  expiresAt: z.number().int().nullable(),
  active: z.boolean(),
  expired: z.boolean(),
  endpointMatches: z.boolean().optional(),
});
export type McpOAuthAccountSummary = z.infer<typeof McpOAuthAccountSummary>;

export const McpHealthReport = z.object({
  entryId: Id,
  name: z.string(),
  status: z.enum(["unchecked", "checking", "ok", "needs_auth", "timeout", "error"]),
  step: z.enum(["connect", "initialize", "tools/list", "done"]).nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
  checkedAt: z.number().int().nullable(),
  serverTitle: z.string().nullable().optional(),
  serverDescription: z.string().nullable().optional(),
  tools: z.array(McpToolSummary),
  /** Local selection applied to the remote inventory. Unknown until a successful probe. */
  enabledToolNames: z.array(z.string()).nullable().optional(),
  disabledToolNames: z.array(z.string()).optional(),
  availability: z.enum(["enabled", "paused", "disabled_here"]).optional(),
  error: z.string().nullable(),
  oauthAccounts: z.array(McpOAuthAccountSummary).optional(),
  /** Static header account profiles configured on this server. */
  headerAccounts: z.array(z.object({ id: Id, label: z.string(), active: z.boolean() })).optional(),
});
export type McpHealthReport = z.infer<typeof McpHealthReport>;

export const McpRouterStatus = z.object({
  enabled: z.boolean(),
  endpointPath: z.string(),
  sharedEndpointPath: z.string(),
  serverCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  activeBackends: z.array(z.string()),
  onDemandOver: z.number().int().nonnegative(),
  allTools: z.boolean(),
  codeMode: z.boolean(),
  note: z.string(),
});
export type McpRouterStatus = z.infer<typeof McpRouterStatus>;

export const McpRouterConnectAgent = z.object({
  executor: ExecutorId,
  installed: z.boolean(),
  state: z.enum(["connected", "not_configured", "unsupported"]),
  path: z.string().nullable(),
  detail: z.string(),
});
export type McpRouterConnectAgent = z.infer<typeof McpRouterConnectAgent>;

export const McpRouterConnectExternal = z.object({
  id: z.enum(["cursor", "grok", "vscode", "windsurf", "generic"]),
  label: z.string(),
  configPath: z.string(),
  snippet: z.string(),
  deeplinkUrl: z.string().nullable(),
});
export type McpRouterConnectExternal = z.infer<typeof McpRouterConnectExternal>;

export const McpRouterConnectInfo = z.object({
  enabled: z.boolean(),
  endpointUrl: z.string(),
  sharedEndpointUrl: z.string(),
  serverCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  agents: z.array(McpRouterConnectAgent),
  externalClients: z.array(McpRouterConnectExternal),
});
export type McpRouterConnectInfo = z.infer<typeof McpRouterConnectInfo>;

export const MarketMcpEnvSpec = z.object({
  name: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
  docsUrl: z.string().nullable().optional(),
  placeholder: z.string().nullable().optional(),
});
export type MarketMcpEnvSpec = z.infer<typeof MarketMcpEnvSpec>;

export const MarketMcpRuntime = z.enum(["remote", "npx", "uvx", "docker", "binary"]);
export type MarketMcpRuntime = z.infer<typeof MarketMcpRuntime>;

export const McpMarketView = z.enum(["popular", "registry", "community", "remote", "local"]);
export type McpMarketView = z.infer<typeof McpMarketView>;

export const MarketMcpItem = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string(),
  titleZh: z.string().optional(),
  description: z.string(),
  descriptionZh: z.string().optional(),
  source: z.enum(["featured", "registry", "npm", "pypi", "github", "custom"]),
  official: z.boolean().optional(),
  category: z.string().optional(),
  version: z.string().nullable().optional(),
  authKind: z.enum(["none", "oauth", "api_key", "env"]).optional(),
  homepage: z.string().nullable().optional(),
  repository: z.string().nullable().optional(),
  iconUrl: z.string().nullable().optional(),
  stars: z.number().int().nonnegative().nullable().optional(),
  downloads: z.number().int().nonnegative().nullable().optional(),
  packageName: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  server: LibraryMcp,
  requiredEnv: z.array(z.string()).default([]),
  envSpecs: z.array(MarketMcpEnvSpec).optional(),
  runtime: MarketMcpRuntime.optional(),
  runtimeAvailable: z.boolean().optional(),
  sampleTools: z.array(z.string()).optional(),
  composioToolkit: z.string().nullable().optional(),
  installedEntryId: Id.nullable().optional(),
});
export type MarketMcpItem = z.infer<typeof MarketMcpItem>;

export const MarketMcpPage = z.object({
  items: z.array(MarketMcpItem),
  nextCursor: z.string().nullable().default(null),
  runtimes: z
    .object({
      npx: z.boolean(),
      uvx: z.boolean(),
      docker: z.boolean(),
    })
    .optional(),
});
export type MarketMcpPage = z.infer<typeof MarketMcpPage>;

// ── Composio Managed Connectors (One-Click OAuth & Optional BYO API Key) ──

export const ComposioToolkitStatus = z.enum(["connected", "pending", "disconnected", "unknown"]);
export type ComposioToolkitStatus = z.infer<typeof ComposioToolkitStatus>;

export const ComposioToolkitCategory = z.enum([
  "google",
  "communication",
  "productivity",
  "dev",
  "design",
  "crm",
  "other",
]);
export type ComposioToolkitCategory = z.infer<typeof ComposioToolkitCategory>;

export const ComposioToolkitItem = z.object({
  slug: z.string().min(1).max(64),
  name: z.string().min(1).max(100),
  category: ComposioToolkitCategory,
  description: z.string().max(240),
  descriptionZh: z.string().max(240).optional(),
  iconRef: z.string().min(1).max(64),
  status: ComposioToolkitStatus.default("disconnected"),
  accountLabel: z.string().nullable().optional(),
  popular: z.boolean().default(false),
});
export type ComposioToolkitItem = z.infer<typeof ComposioToolkitItem>;

const connectorAssignment = {
  targets: z.array(LibraryTarget).optional(),
  replaceGlobalTargets: z.boolean().optional(),
  companionId: Id.nullable().optional(),
  companionTarget: z.enum(["host_shared", "companion_scoped", "none"]).optional(),
};
function validAssignment(value: {
  targets?: LibraryTarget[] | undefined;
  replaceGlobalTargets?: boolean | undefined;
  companionId?: string | null | undefined;
  companionTarget?: string | undefined;
}) {
  if (value.companionTarget === "companion_scoped" && !value.companionId) return false;
  if (value.replaceGlobalTargets && (!value.targets || value.targets.some((item) => item.workspaceId !== null)))
    return false;
  const keys = value.targets?.map((t) => JSON.stringify([t.workspaceId, t.executor])) ?? [];
  return new Set(keys).size === keys.length;
}
export const ComposioOAuthInput = z
  .strictObject({ ...connectorAssignment, label: z.string().max(120).optional() })
  .refine(validAssignment);
export type ComposioOAuthInput = z.infer<typeof ComposioOAuthInput>;
export const ComposioApiKeyInput = z
  .strictObject({
    ...connectorAssignment,
    apiKey: z.string().trim().min(1).max(512),
    userId: z.string().trim().max(120).optional(),
  })
  .refine(validAssignment);
export type ComposioApiKeyInput = z.infer<typeof ComposioApiKeyInput>;

export const ComposioStatus = z.object({
  disabled: z.boolean().optional(),
  offHere: z.boolean().optional(),
  connected: z.boolean(),
  mode: z.enum(["oauth", "api_key"]).nullable(),
  entryId: Id.nullable(),
  accountLabel: z.string().nullable(),
  accountEmail: z.string().nullable(),
  toolCount: z.number().int().nonnegative().default(0),
  healthStatus: z.enum(["unchecked", "checking", "ok", "needs_auth", "timeout", "error"]).default("unchecked"),
  error: z.string().nullable().default(null),
  toolkits: z.array(ComposioToolkitItem).default([]),
  connectedCount: z.number().int().nonnegative().default(0),
  checkedAt: z.number().int().nullable().default(null),
});
export type ComposioStatus = z.infer<typeof ComposioStatus>;

export const McpLoginStatus = z.object({
  flowId: z.string(),
  expiresAt: z.number().int(),
  state: z.enum(["pending", "exchanging", "connected", "failed", "cancelled", "expired"]),
});
export type McpLoginStatus = z.infer<typeof McpLoginStatus>;
export const ComposioConnectOAuthResult = z.object({
  flowId: z.string().optional(),
  entryId: Id,
  authUrl: z.string().url(),
  state: z.string(),
  expiresAt: z.number().int(),
  redirectUri: z.string().url(),
});
export type ComposioConnectOAuthResult = z.infer<typeof ComposioConnectOAuthResult>;

export const ComposioConnectAppResult = z.object({
  toolkit: z.string(),
  status: z.enum(["connected", "pending"]),
  redirectUrl: z.string().url().nullable().default(null),
  message: z.string().nullable().default(null),
});
export type ComposioConnectAppResult = z.infer<typeof ComposioConnectAppResult>;

// ── Skills Market, Probe & Updates ──

export const MarketSkillItem = z.object({
  id: z.string(),
  name: z.string(),
  skillId: z.string().optional(),
  description: z.string(),
  descriptionZh: z.string().optional(),
  source: z.enum(["featured", "skills_sh", "github"]),
  repo: z.string(),
  ref: z.string().default("main"),
  subpath: z.string().optional(),
  category: z.string().optional(),
  installs: z.number().int().nonnegative().nullable().optional(),
  weeklyInstalls: z.array(z.number().int().nonnegative()).optional(),
  change: z.number().int().nullable().optional(),
  official: z.boolean().optional(),
  estimatedTokens: z.number().int().nonnegative().nullable().optional(),
  hasScripts: z.boolean().optional(),
  homepage: z.string().nullable().optional(),
  installedEntryId: Id.nullable().optional(),
});
export type MarketSkillItem = z.infer<typeof MarketSkillItem>;

export const MarketSkillPreview = z.object({
  name: z.string(),
  description: z.string(),
  repo: z.string(),
  ref: z.string(),
  subpath: z.string().nullable(),
  markdown: z.string(),
  files: z.array(z.string()).default([]),
  estimatedTokens: z.number().int().nonnegative().optional(),
  hasScripts: z.boolean().optional(),
  hasCode: z.boolean().optional(),
  homepage: z.string().nullable().optional(),
});
export type MarketSkillPreview = z.infer<typeof MarketSkillPreview>;

export const SkillCandidate = z.object({
  name: z.string(),
  description: z.string(),
  subpath: z.string(),
  version: z.string(),
  digest: z.string(),
  referenceCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative().optional(),
  hasCode: z.boolean().optional(),
  conflictRenamedTo: z.string().nullable().optional(),
  entryTokens: z.number().int().nonnegative(),
  alreadyInstalledEntryId: Id.nullable(),
  issues: z.array(z.object({ severity: z.enum(["error", "warning"]), code: z.string(), message: z.string() })),
});
export type SkillCandidate = z.infer<typeof SkillCandidate>;

// ── Skill Directory File Store (Reader & Multi-file Editor) ──

export const SkillFileSummary = z.object({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().int().nonnegative(),
  editable: z.boolean(),
  binary: z.boolean(),
});
export type SkillFileSummary = z.infer<typeof SkillFileSummary>;

export const SkillFileList = z.object({
  entryId: Id,
  name: z.string(),
  dirPath: z.string(),
  linkedDir: z.string().nullable(),
  hasCode: z.boolean(),
  files: z.array(SkillFileSummary),
});
export type SkillFileList = z.infer<typeof SkillFileList>;

export const SkillFileContent = z.object({
  entryId: Id,
  name: z.string(),
  path: z.string(),
  text: z.string(),
  mtimeMs: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  hash: z.string(),
});
export type SkillFileContent = z.infer<typeof SkillFileContent>;

// Omit expectedHash to preview. A null hash only permits creation.
const skillFileHash = z.string().regex(/^[0-9a-f]{64}$/);
export const SkillFileChange = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("write"),
    path: z.string().min(1),
    text: z.string(),
    expectedHash: skillFileHash.nullable().optional(),
  }),
  z.strictObject({ action: z.literal("delete"), path: z.string().min(1), expectedHash: skillFileHash.optional() }),
]);
export type SkillFileChange = z.infer<typeof SkillFileChange>;
export const SkillFileResult = z.object({
  entryId: Id,
  path: z.string(),
  result: z.enum(["preview", "written", "deleted", "unchanged"]),
  previousHash: skillFileHash.nullable(),
  hash: skillFileHash.nullable(),
  bytes: z.number().int().nonnegative(),
});
export type SkillFileResult = z.infer<typeof SkillFileResult>;

// ── Plugin Bundles (Claude Code / Codex / Pi) ──

export const LibraryPluginFormat = z.enum(["claude", "codex", "pi"]);
export type LibraryPluginFormat = z.infer<typeof LibraryPluginFormat>;

export const LibraryPluginCounts = z.object({
  skills: z.number().int().nonnegative(),
  mcp: z.number().int().nonnegative(),
  hooks: z.number().int().nonnegative(),
  profiles: z.number().int().nonnegative(),
  instructions: z.number().int().nonnegative(),
});
export type LibraryPluginCounts = z.infer<typeof LibraryPluginCounts>;

export const LibraryPluginEntry = z.object({
  name: z.string(),
  title: z.string(),
  titleZh: z.string().optional(),
  description: z.string(),
  descriptionZh: z.string().optional(),
  format: LibraryPluginFormat,
  version: z.string().nullable(),
  source: z.string(),
  repo: z.string().nullable().optional(),
  ref: z.string().nullable().optional(),
  subpath: z.string().nullable().optional(),
  commit: z.string().nullable().optional(),
  installedAt: z.number().int(),
  updatedAt: z.number().int(),
  disabled: z.boolean().default(false),
  dirPath: z.string(),
  entryIds: z.array(Id),
  counts: LibraryPluginCounts,
  nativeDoubleLoadWarning: z.string().nullable().default(null),
});
export type LibraryPluginEntry = z.infer<typeof LibraryPluginEntry>;

/** A bounded operator review. The opaque version includes the installed files, incoming
 * package and every affected Library revision. No resource bodies or paths are returned. */
export const PluginChange = z.strictObject({
  action: z.enum(["enable", "disable", "update", "remove"]),
  name: z.string().trim().min(1).max(128),
  version: z.string().length(64).optional(),
  replaceLocal: z.boolean().optional(),
});
export type PluginChange = z.infer<typeof PluginChange>;
export const PluginImpact = z.object({
  name: z.string(),
  action: PluginChange.shape.action,
  version: z.string(),
  status: z.enum(["preview", "applied", "unchanged"]),
  before: z.string().nullable(),
  after: z.string().nullable(),
  disabled: z.boolean(),
  nativeSync: z.boolean(),
  bundleEdited: z.boolean(),
  changes: z.array(
    z.object({
      id: Id.nullable(),
      name: z.string(),
      kind: LibraryKind,
      revision: z.number().nullable(),
      action: z.enum(["add", "update", "remove", "keep", "enable", "disable"]),
      targets: z.array(LibraryTarget),
      edited: z.boolean(),
      approvalReset: z.boolean(),
    }),
  ),
});
export type PluginImpact = z.infer<typeof PluginImpact>;

export const LibraryPluginCandidate = z.object({
  name: z.string(),
  title: z.string(),
  titleZh: z.string().optional(),
  description: z.string(),
  descriptionZh: z.string().optional(),
  format: LibraryPluginFormat,
  version: z.string().nullable(),
  subpath: z.string(),
  counts: LibraryPluginCounts,
  alreadyInstalled: z.boolean(),
  nativeDoubleLoadWarning: z.string().nullable().default(null),
});
export type LibraryPluginCandidate = z.infer<typeof LibraryPluginCandidate>;

export const LibraryPluginProbeResult = z.object({
  source: z.string(),
  label: z.string(),
  repo: z.string().nullable(),
  ref: z.string().nullable(),
  commit: z.string().nullable(),
  isMarketplace: z.boolean(),
  candidates: z.array(LibraryPluginCandidate),
});
export type LibraryPluginProbeResult = z.infer<typeof LibraryPluginProbeResult>;

export const MarketPluginItem = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string(),
  titleZh: z.string().optional(),
  description: z.string(),
  descriptionZh: z.string().optional(),
  format: LibraryPluginFormat,
  source: z.string(),
  homepage: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  installed: z.boolean().default(false),
});
export type MarketPluginItem = z.infer<typeof MarketPluginItem>;

export const SkillSourceProbeResult = z.object({
  sourceKind: z.enum(["github", "git", "local_dir"]),
  label: z.string(),
  repo: z.string().nullable(),
  ref: z.string().nullable(),
  commit: z.string().nullable(),
  candidates: z.array(SkillCandidate),
});
export type SkillSourceProbeResult = z.infer<typeof SkillSourceProbeResult>;

export const PackageKind = z.enum(["skill", "profile", "suite"]);
export type PackageKind = z.infer<typeof PackageKind>;

export const PackageSourceCandidate = z.object({
  kind: PackageKind,
  name: z.string(),
  description: z.string(),
  subpath: z.string(),
  version: z.string(),
  digest: z.string(),
  category: SuiteCategory.optional(),
  archetype: RoleArchetype.optional(),
  nativeSubagentEligible: z.boolean().optional(),
  mode: OrchestrationMode.optional(),
  requiresProfiles: z.array(PackageSlug).default([]),
  requiresSkills: z.array(PackageSlug).default([]),
  entryTokens: z.number().int().nonnegative(),
  alreadyInstalledEntryId: Id.nullable(),
  issues: z.array(z.object({ severity: z.enum(["error", "warning"]), code: z.string(), message: z.string() })),
});
export type PackageSourceCandidate = z.infer<typeof PackageSourceCandidate>;

export const PackageSourceProbeResult = z.object({
  supportsInitialTargets: z.boolean().optional(),
  sourceKind: z.enum(["github", "git", "local_dir"]),
  label: z.string(),
  repo: z.string().nullable(),
  ref: z.string().nullable(),
  commit: z.string().nullable(),
  candidates: z.array(PackageSourceCandidate),
});
export type PackageSourceProbeResult = z.infer<typeof PackageSourceProbeResult>;

/** The selected package must still match the inspected path and digest.
 * Dependencies, suites and updates never receive implicit assignments. */
export const PackageInitialTargets = z.object({
  kind: z.enum(["skill", "profile"]),
  subpath: z.string(),
  digest: z.string().min(1),
  targets: z
    .array(LibraryTarget.pick({ executor: true, workspaceId: true }))
    .min(1)
    .max(256),
});
export type PackageInitialTargets = z.infer<typeof PackageInitialTargets>;

export const PackageSourceInstallResult = z.object({
  installed: z.array(
    z.object({
      entryId: Id,
      kind: PackageKind,
      name: z.string(),
      updated: z.boolean(),
    }),
  ),
  skipped: z.array(z.object({ kind: PackageKind, name: z.string(), reason: z.string() })),
  missingProfiles: z.array(PackageSlug).default([]),
  missingSkills: z.array(PackageSlug).default([]),
});
export type PackageSourceInstallResult = z.infer<typeof PackageSourceInstallResult>;

export const SkillUpdateItem = z.object({
  entryId: Id,
  name: z.string(),
  repo: z.string(),
  currentCommit: z.string().nullable(),
  latestCommit: z.string().nullable(),
  hasUpdate: z.boolean(),
  locallyModified: z.boolean(),
  removedUpstream: z.boolean(),
});
export type SkillUpdateItem = z.infer<typeof SkillUpdateItem>;

export const SkillUpdateReport = z.object({
  checkedAt: z.number().int(),
  items: z.array(SkillUpdateItem),
  discoveredNew: z.array(
    z.object({
      repo: z.string(),
      ref: z.string(),
      subpath: z.string(),
      name: z.string(),
      description: z.string(),
    }),
  ),
});
export type SkillUpdateReport = z.infer<typeof SkillUpdateReport>;

// ── Hook Dry-run Result ──

export const HookTestResult = z.object({
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  stdout: z.string(),
  stderr: z.string(),
  samplePayload: z.record(z.string(), z.unknown()),
});
export type HookTestResult = z.infer<typeof HookTestResult>;

// ── Effective Library Preview ──

/** Identity of the resource actually resolved by the Host, including renamed pins. */
const effectiveIdentity = { entryId: Id.optional(), revision: z.number().int().positive().optional() };
export const EffectiveLibraryPreview = z.object({
  workspaceId: Id,
  executor: ExecutorId,
  activeInstructionSetId: z.string(),
  instructions: z.string(),
  instructionBlocks: z.array(
    z.object({
      ...effectiveIdentity,
      source: z.enum(["global_native_file", "native_file", "global", "workspace", "profile", "suite", "l0"]),
      label: z.string(),
      bytes: z.number().int().nonnegative(),
      tokens: z.number().int().nonnegative(),
      text: z.string(),
    }),
  ),
  skills: z.array(z.object({ ...effectiveIdentity, name: z.string(), source: z.string(), routed: z.boolean() })),
  servers: z.array(
    z.object({
      ...effectiveIdentity,
      name: z.string(),
      transport: z.enum(["stdio", "http", "sse"]),
      routed: z.boolean(),
      disabledTools: z.array(z.string()),
    }),
  ),
  hooks: z.array(
    z.object({ ...effectiveIdentity, id: Id, name: z.string(), event: z.string(), nativeEvent: z.string() }),
  ),
  subagents: z.array(z.object({ ...effectiveIdentity, name: z.string(), model: z.string().nullable().optional() })),
  deduplicatedByNativeSync: z.array(z.object({ kind: LibraryKind, name: z.string() })),
});
export type EffectiveLibraryPreview = z.infer<typeof EffectiveLibraryPreview>;
