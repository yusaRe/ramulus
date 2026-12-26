// Accounts, auth descriptors, rate limits, Host SecretVault metadata, isolated profiles, and bindings.
// Secrets never cross the Host boundary in any schema below.
import { z } from "zod";
import { DiscoveredLocalService } from "./agent-manifest.ts";
import { ExecutorId, Id } from "./model.ts";

export const AuthSource = z.enum(["native_store", "host_vault", "host_env", "isolated_profile"]);
export type AuthSource = z.infer<typeof AuthSource>;

export const AuthKind = z.enum([
  "subscription_oauth",
  "api_key",
  "cloud_iam",
  "custom_gateway",
  "local_model",
  "unknown",
]);
export type AuthKind = z.infer<typeof AuthKind>;

export const RateLimitWindowView = z.object({
  id: z.string(),
  label: z.string(),
  /** Optional model-group or lane heading (e.g. "Gemini Models", "Claude and GPT models"). */
  group: z.string().nullable().optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.number().int().nullable(),
  /** Optional formatted display value for non-percentage or supplemental metrics (e.g. "$0.00"). */
  displayValue: z.string().nullable().optional(),
  /** True when the window represents an informational/text metric rather than a 0-100% bar. */
  textOnly: z.boolean().optional(),
});
export type RateLimitWindowView = z.infer<typeof RateLimitWindowView>;

export const RateLimitSummary = z.object({
  /** Backend authority flag; null means unavailable (never infer recovery from percent/reset time). */
  ordinaryUsageAllowed: z.boolean().nullable(),
  windows: z.array(RateLimitWindowView),
  spendControlReached: z.boolean().nullable(),
  /** Available one-time rate-limit reset credits, when reported by the provider (e.g. Codex). */
  resetCreditsAvailable: z.number().int().nonnegative().nullable().optional(),
  /** Optional human-readable credit or API balance (e.g. "$12.40" or "Unlimited"). */
  balanceDisplay: z.string().nullable().optional(),
  updatedAt: z.number().int(),
});
export type RateLimitSummary = z.infer<typeof RateLimitSummary>;

export const AccountSummary = z.object({
  id: z.string(),
  provider: z.string(),
  source: AuthSource,
  authKind: AuthKind,
  status: z.enum(["active", "available", "expired", "rate_limited", "invalid"]),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  orgOrWorkspace: z.string().nullable(),
  plan: z.string().nullable(),
  /** Safe domain or gateway base URL (no embedded credentials). */
  endpoint: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  rateLimits: RateLimitSummary.nullable(),
  isActive: z.boolean(),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

export const AuthInputField = z.object({
  key: z.string().min(1).max(64),
  label: z.string(),
  kind: z.enum(["secret", "text", "url", "select"]),
  required: z.boolean(),
  placeholder: z.string().optional(),
  defaultValue: z.string().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
});
export type AuthInputField = z.infer<typeof AuthInputField>;

export const AuthMethodChannel = z.enum([
  "protocol_oauth",
  "protocol_device_code",
  "acp_authenticate",
  "cli_device_code",
  "api_key",
  "auth_pty",
]);
export type AuthMethodChannel = z.infer<typeof AuthMethodChannel>;

export const AuthMethodDescriptor = z.object({
  id: z.string().min(1),
  channel: AuthMethodChannel,
  label: z.string(),
  description: z.string().nullable(),
  provider: z.string().nullable(),
  remoteCompatible: z.boolean(),
  recommendedForLocal: z.boolean().default(false),
  recommendedForRemote: z.boolean().default(false),
  fields: z.array(AuthInputField).default([]),
  /** Optional CLI arguments advertised by ACP `AuthMethodTerminal` for managed terminal sign-in. */
  terminalArgs: z.array(z.string()).optional(),
});
export type AuthMethodDescriptor = z.infer<typeof AuthMethodDescriptor>;

export const ExecutorAuthInfo = z.object({
  topology: z.enum(["single-account", "multi-provider"]),
  state: z.enum(["authenticated", "partial", "unauthenticated", "unknown"]),
  accounts: z.array(AccountSummary),
  activeAccountId: z.string().nullable(),
  canSwitchAccount: z.boolean(),
  canLogout: z.boolean(),
  supportsIsolatedProfiles: z.boolean(),
  methods: z.array(AuthMethodDescriptor),
  manualCommand: z.string().nullable(),
  lastCheckedAt: z.number().int(),
});
export type ExecutorAuthInfo = z.infer<typeof ExecutorAuthInfo>;

/** Readback of the requested native action, separate from the adapter acknowledgement. */
export const AccountReadback = z.enum(["observed", "mismatch", "unknown"]);
export type AccountReadback = z.infer<typeof AccountReadback>;

export const ProfileProbeResult = z.object({
  state: ExecutorAuthInfo.shape.state,
  account: AccountSummary.nullable(),
});
export type ProfileProbeResult = z.infer<typeof ProfileProbeResult>;

// ── Host SecretVault ──

export const VaultSecurityLevel = z.enum([
  "os_keychain",
  "os_keyring",
  "os_dpapi",
  "external_env_key",
  "file_protected",
]);
export type VaultSecurityLevel = z.infer<typeof VaultSecurityLevel>;

export const HostCredentialKind = z.enum(["api_key", "custom_gateway", "cloud_iam", "mcp_secret"]);
export type HostCredentialKind = z.infer<typeof HostCredentialKind>;

export const CredentialUsageRef = z.object({
  kind: z.enum(["executor", "project", "workspace", "mcp", "builtin_engine"]),
  id: z.string(),
  label: z.string(),
});
export type CredentialUsageRef = z.infer<typeof CredentialUsageRef>;

const safeBaseUrl = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https?$/ }))
  .pipe(
    z.string().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash;
    }, "URL 不能内嵌用户名、密码或锚点"),
  );

export const HostCredential = z.object({
  /** Opaque identity of the launch configuration. Verification and label changes preserve it. */
  configRevision: z.string().optional(),
  id: Id,
  label: z.string().trim().min(1).max(120),
  kind: HostCredentialKind,
  provider: z.string().trim().min(1).max(64),
  /** Redacted tail hint such as "sk-ant-...9a3f" or "profile:prod". */
  hint: z.string().max(64),
  baseUrl: z.string().nullable(),
  region: z.string().nullable(),
  headerNames: z.array(z.string()).default([]),
  /** Secret-free connection type for the local Magpie quick picker. Older Hosts omit this hint. */
  gatewayAuth: z.enum(["anonymous", "api_key", "agent_key"]).optional(),
  verifyStatus: z.enum(["ok", "invalid", "unverified"]),
  lastVerifiedAt: z.number().int().nullable(),
  lastVerifyError: z.string().nullable().optional(),
  usedBy: z.array(CredentialUsageRef).default([]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type HostCredential = z.infer<typeof HostCredential>;

export const HostCredentialInput = z.object({
  label: z.string().trim().min(1).max(120),
  kind: HostCredentialKind,
  provider: z.string().trim().min(1).max(64),
  /** Secret payload keyed by field name (e.g. apiKey, bearerToken, secretAccessKey). Never echoed back. */
  secrets: z.record(z.string().min(1).max(64), z.string().min(1).max(8192)),
  baseUrl: safeBaseUrl.nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  /** Optional non-secret metadata such as AWS profile name or GCP project ID. */
  metadata: z.record(z.string().min(1).max(64), z.string().max(512)).optional(),
});
export type HostCredentialInput = z.infer<typeof HostCredentialInput>;

export const HostCredentialUpdate = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  provider: z.string().trim().min(1).max(64).optional(),
  secrets: z.record(z.string().min(1).max(64), z.string().min(1).max(8192)).optional(),
  baseUrl: safeBaseUrl.nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
});
export type HostCredentialUpdate = z.infer<typeof HostCredentialUpdate>;

export const VaultStatus = z.object({
  securityLevel: VaultSecurityLevel,
  credentialCount: z.number().int().nonnegative(),
  localServices: z.array(DiscoveredLocalService),
});
export type VaultStatus = z.infer<typeof VaultStatus>;

export const CredentialVerifyResult = z.object({
  ok: z.boolean(),
  status: z.enum(["ok", "invalid", "unverified"]),
  message: z.string(),
  models: z.array(z.string()).default([]),
  checkedAt: z.number().int(),
});
export type CredentialVerifyResult = z.infer<typeof CredentialVerifyResult>;

// ── Isolated Multi-Account Profiles & Effective Bindings ──

export const AgentProfileOrigin = z.enum(["manual", "discovered", "imported"]);
export type AgentProfileOrigin = z.infer<typeof AgentProfileOrigin>;

export const AgentProfile = z.object({
  /** Opaque identity of the launch configuration. Verification and label changes preserve it. */
  configRevision: z.string().optional(),
  id: Id,
  executor: ExecutorId,
  name: z.string().trim().min(1).max(80),
  mode: z.enum(["managed", "external"]),
  directory: z.string().min(1),
  clonedFromDefault: z.boolean(),
  /** Fixed at profile creation so a later adapter change cannot silently share the native HOME. */
  isolatedHome: z.boolean().optional(),
  envOverrides: z.record(z.string(), z.string()).default({}),
  lastAccountSummary: AccountSummary.nullable().default(null),
  /** Optional provenance metadata recorded when a profile is auto-discovered or imported. */
  origin: AgentProfileOrigin.optional(),
  /** Safe, redacted origin label or path hint (e.g. "~/.codex-work", "codexbar", "setup-token"). */
  sourceHint: z.string().max(256).nullable().optional(),
  /** True when the profile's OAuth setup token is stored encrypted inside Host SecretVault (never in envOverrides). */
  vaultSecretBacked: z.boolean().optional(),
  /** Redacted tail hint for a Vault-backed profile token (e.g. "sk-ant-…9a3f"). */
  authCredentialHint: z.string().max(64).nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

export const AgentProfileCreateInput = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("managed"),
    executor: ExecutorId,
    name: z.string().trim().min(1).max(80),
    /** Default true: copy non-secret base settings & MCP so the isolated identity starts warm. */
    cloneBaseConfig: z.boolean().default(true),
    envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  }),
  z.object({
    mode: z.literal("external"),
    executor: ExecutorId,
    name: z.string().trim().min(1).max(80),
    directory: z.string().trim().min(1).max(4096),
    envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  }),
]);
export type AgentProfileCreateInput = z.infer<typeof AgentProfileCreateInput>;

export const AgentProfileUpdateInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
});
export type AgentProfileUpdateInput = z.infer<typeof AgentProfileUpdateInput>;

// ── Account Pools & Cooldown Health ──

export const AccountPoolStrategy = z.enum(["priority", "highest_headroom", "round_robin"]);
export type AccountPoolStrategy = z.infer<typeof AccountPoolStrategy>;

export const AccountPoolMemberTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("isolated_profile"), profileId: Id }),
  z.object({ kind: z.literal("native_default") }),
  z.object({ kind: z.literal("host_credential"), credentialId: Id }),
]);
export type AccountPoolMemberTarget = z.infer<typeof AccountPoolMemberTarget>;

export const AccountPoolMember = z.object({
  id: z.string().trim().min(1).max(80),
  target: AccountPoolMemberTarget,
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).default(0),
  label: z.string().trim().max(80).nullable().optional(),
});
export type AccountPoolMember = z.infer<typeof AccountPoolMember>;

export const AccountPoolMemberHealth = z.object({
  poolId: Id,
  memberId: z.string().min(1).max(80),
  status: z.enum(["healthy", "cooling_down", "invalid"]),
  cooldownUntil: z.number().int().nullable(),
  lastErrorCode: z.string().max(64).nullable(),
  lastErrorMessage: z.string().max(512).nullable(),
  lastRateLimitedAt: z.number().int().nullable(),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  lastUsedAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
});
export type AccountPoolMemberHealth = z.infer<typeof AccountPoolMemberHealth>;

export const AccountPool = z.object({
  configRevision: z.string().optional(),
  id: Id,
  executor: ExecutorId,
  name: z.string().trim().min(1).max(80),
  strategy: AccountPoolStrategy.default("priority"),
  members: z.array(AccountPoolMember).min(1).max(32),
  autoSwitchOnRateLimit: z.boolean().default(true),
  autoSwitchOnAuthFailure: z.boolean().default(true),
  maxSwitchesPerTurn: z.number().int().min(1).max(10).default(2),
  /** Persisted runtime health/cooldown records keyed by memberId. */
  health: z.record(z.string(), AccountPoolMemberHealth).optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AccountPool = z.infer<typeof AccountPool>;

export const AccountPoolCreateInput = z.object({
  executor: ExecutorId,
  name: z.string().trim().min(1).max(80),
  strategy: AccountPoolStrategy.default("priority"),
  members: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(80).optional(),
        target: AccountPoolMemberTarget,
        enabled: z.boolean().default(true),
        priority: z.number().int().min(0).optional(),
        label: z.string().trim().max(80).nullable().optional(),
      }),
    )
    .min(1)
    .max(32),
  autoSwitchOnRateLimit: z.boolean().default(true),
  autoSwitchOnAuthFailure: z.boolean().default(true),
  maxSwitchesPerTurn: z.number().int().min(1).max(10).default(2),
});
export type AccountPoolCreateInput = z.input<typeof AccountPoolCreateInput>;

export const AccountPoolUpdateInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  strategy: AccountPoolStrategy.optional(),
  members: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(80).optional(),
        target: AccountPoolMemberTarget,
        enabled: z.boolean().default(true),
        priority: z.number().int().min(0).optional(),
        label: z.string().trim().max(80).nullable().optional(),
      }),
    )
    .min(1)
    .max(32)
    .optional(),
  autoSwitchOnRateLimit: z.boolean().optional(),
  autoSwitchOnAuthFailure: z.boolean().optional(),
  maxSwitchesPerTurn: z.number().int().min(1).max(10).optional(),
});
export type AccountPoolUpdateInput = z.input<typeof AccountPoolUpdateInput>;

export const ExecutorBindingTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("native_default") }),
  z.object({
    kind: z.literal("native_account"),
    accountId: z.string().min(1),
    workspaceAccountId: z.string().nullable().optional(),
  }),
  z.object({ kind: z.literal("host_credential"), credentialId: Id }),
  z.object({ kind: z.literal("isolated_profile"), profileId: Id }),
  z.object({ kind: z.literal("account_pool"), poolId: Id }),
]);
export type ExecutorBindingTarget = z.infer<typeof ExecutorBindingTarget>;

export const ExecutorBindingScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("executor_default") }),
  z.object({ kind: z.literal("project"), projectId: Id }),
  z.object({ kind: z.literal("workspace"), workspaceId: Id }),
]);
export type ExecutorBindingScope = z.infer<typeof ExecutorBindingScope>;

export const ExecutorBinding = z.object({
  id: Id,
  executor: ExecutorId,
  scope: ExecutorBindingScope,
  target: ExecutorBindingTarget,
  /** Non-secret runtime overrides (e.g. HTTP_PROXY, HTTPS_PROXY, custom endpoints). */
  envOverrides: z.record(z.string(), z.string()).default({}),
  /** Optional explicit binary path override for this executor. */
  customBinary: z.string().nullable().default(null),
  updatedAt: z.number().int(),
});
export type ExecutorBinding = z.infer<typeof ExecutorBinding>;

export const ExecutorBindingUpsertInput = z.object({
  executor: ExecutorId,
  scope: ExecutorBindingScope,
  target: ExecutorBindingTarget,
  envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  customBinary: z.string().trim().max(4096).nullable().optional(),
});
export type ExecutorBindingUpsertInput = z.infer<typeof ExecutorBindingUpsertInput>;

/** Ordered binding lookup shared by execution, operator inspection and impact previews. */
export function selectExecutorBinding(
  bindings: readonly ExecutorBinding[],
  executor: ExecutorBinding["executor"],
  workspaceId: string,
  projectId?: string | null,
) {
  const eligible = bindings.filter((b) => b.executor === executor);
  return (
    eligible.find((b) => b.scope.kind === "workspace" && b.scope.workspaceId === workspaceId) ??
    eligible.find((b) => b.scope.kind === "project" && b.scope.projectId === projectId) ??
    eligible.find((b) => b.scope.kind === "executor_default") ??
    null
  );
}

const reviewedVersion = z.string().length(64).optional();
export const AccountChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("resolve"), executor: ExecutorId, workspaceId: Id }),
  z.strictObject({ action: z.literal("bind"), input: ExecutorBindingUpsertInput.strict(), version: reviewedVersion }),
  z.strictObject({ action: z.literal("unbind"), id: Id, version: reviewedVersion }),
  z.strictObject({
    action: z.literal("updatePool"),
    id: Id,
    input: AccountPoolUpdateInput.strict(),
    version: reviewedVersion,
  }),
  z.strictObject({ action: z.literal("removePool"), id: Id, version: reviewedVersion }),
]);
export type AccountChange = z.input<typeof AccountChange>;
export const BindingSummary = ExecutorBinding.pick({ id: true, scope: true, target: true }).extend({
  customBinary: z.boolean(),
  environmentKeys: z.array(z.string()),
});
export const AccountImpact = z.object({
  action: z.enum(["resolve", "bind", "unbind", "updatePool", "removePool"]),
  executor: ExecutorId,
  status: z.enum(["resolved", "unchanged", "preview", "applied"]),
  version: z.string().nullable(),
  binding: BindingSummary.nullable(),
  inherited: BindingSummary.nullable(),
  poolId: Id.nullable(),
  affectedBindings: z.array(Id),
  affectedWorkspaces: z.array(Id),
  fallbackBindings: z.array(z.object({ workspaceId: Id, binding: BindingSummary.nullable() })).optional(),
  affectedSessions: z.array(Id),
  /** Sessions inheriting a changed binary or environment, even with a direct account override. */
  launchSettingsSessions: z.array(Id).optional(),
  leasedSessions: z.array(Id),
  members: z
    .array(
      z.object({
        id: z.string().nullable(),
        kind: z.enum(["native_default", "host_credential", "isolated_profile"]),
        enabled: z.boolean(),
      }),
    )
    .optional(),
});
export type AccountImpact = z.infer<typeof AccountImpact>;

// ── Local Multi-Account Discovery & Safe Credential / RT Import ──

export const ImportSupportedExecutor = z.enum(["codex", "claude", "agy"]);
export type ImportSupportedExecutor = z.infer<typeof ImportSupportedExecutor>;

export const DiscoveredAccountSourceKind = z.enum([
  "external_dir",
  "codexbar_export",
  "cswap_export",
  "agy_current_file",
  "agy_current_keychain",
]);
export type DiscoveredAccountSourceKind = z.infer<typeof DiscoveredAccountSourceKind>;

export const AccountImportWarning = z.enum([
  "single_use_rt_shared",
  "keychain_requires_consent",
  "expired",
  "missing_refresh_token",
  "older_than_existing",
  "verify_deferred",
]);
export type AccountImportWarning = z.infer<typeof AccountImportWarning>;

export const DiscoveredAccountCandidate = z.object({
  /** Stable opaque candidate identifier bound to the scanned Host path/entry (never contains secrets). */
  id: z.string().min(1).max(160),
  executor: ImportSupportedExecutor,
  sourceKind: DiscoveredAccountSourceKind,
  suggestedName: z.string().trim().min(1).max(80),
  /** Recommended adoption mode (`external` preserves shared RT rotation for standalone dirs; `managed` for exports/agy). */
  recommendedMode: z.enum(["external", "managed"]),
  /** Safe home-relative or redacted source hint (e.g. "~/.codex-work"). */
  pathHint: z.string().max(256),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  orgOrWorkspace: z.string().nullable(),
  plan: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  hasRefreshToken: z.boolean(),
  alreadyManagedProfileId: Id.nullable(),
  warnings: z.array(AccountImportWarning).default([]),
});
export type DiscoveredAccountCandidate = z.infer<typeof DiscoveredAccountCandidate>;

export const ProfileDiscoverResponse = z.object({
  candidates: z.array(DiscoveredAccountCandidate),
  scannedAt: z.number().int(),
});
export type ProfileDiscoverResponse = z.infer<typeof ProfileDiscoverResponse>;

export const ProfileImportFormat = z.enum([
  "auto",
  "codex_auth_json",
  "claude_oauth_json",
  "claude_setup_token",
  "agy_oauth_json",
]);
export type ProfileImportFormat = z.infer<typeof ProfileImportFormat>;

export const ProfileImportPreviewRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("discovered"),
    candidateId: z.string().min(1).max(160),
    mode: z.enum(["external", "managed"]).optional(),
    targetProfileId: Id.nullable().optional(),
  }),
  z.object({
    kind: z.literal("payload"),
    executor: ImportSupportedExecutor,
    format: ProfileImportFormat.default("auto"),
    /** Raw pasted JSON or token payload; parsed strictly on Host and never echoed back. */
    rawPayload: z.string().min(1).max(262_144),
    targetProfileId: Id.nullable().optional(),
  }),
]);
export type ProfileImportPreviewRequest = z.infer<typeof ProfileImportPreviewRequest>;

export const ProfileImportPreviewResponse = z.object({
  ok: z.boolean(),
  executor: ImportSupportedExecutor,
  detectedFormat: ProfileImportFormat,
  suggestedName: z.string().trim().min(1).max(80),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  orgOrWorkspace: z.string().nullable(),
  plan: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  hasRefreshToken: z.boolean(),
  isSetupToken: z.boolean().default(false),
  credentialHint: z.string().max(64).nullable().default(null),
  matchedProfileId: Id.nullable(),
  matchedProfileName: z.string().nullable(),
  isOlderThanExisting: z.boolean().default(false),
  warnings: z.array(AccountImportWarning).default([]),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
});
export type ProfileImportPreviewResponse = z.infer<typeof ProfileImportPreviewResponse>;

export const ProfileImportRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("discovered"),
    candidateId: z.string().min(1).max(160),
    mode: z.enum(["external", "managed"]).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    targetProfileId: Id.nullable().optional(),
    forceOverwrite: z.boolean().default(false),
    /** Must be true to explicitly authorize reading macOS Keychain for Keychain-only `agy` login. */
    allowKeychainRead: z.boolean().default(false),
    cloneBaseConfig: z.boolean().default(true),
    skipProbe: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("payload"),
    executor: ImportSupportedExecutor,
    format: ProfileImportFormat.default("auto"),
    rawPayload: z.string().min(1).max(262_144),
    name: z.string().trim().min(1).max(80).optional(),
    targetProfileId: Id.nullable().optional(),
    forceOverwrite: z.boolean().default(false),
    cloneBaseConfig: z.boolean().default(true),
    skipProbe: z.boolean().default(false),
  }),
]);
export type ProfileImportRequest = z.infer<typeof ProfileImportRequest>;

export const ProfileImportResult = z.object({
  profile: AgentProfile,
  probe: ProfileProbeResult,
  warnings: z.array(AccountImportWarning).default([]),
  updatedExisting: z.boolean(),
});
export type ProfileImportResult = z.infer<typeof ProfileImportResult>;

export const AccountVaultRoutes = {
  vaultStatus: "/api/vault/status",
  vaultCredentials: "/api/vault/credentials",
  vaultCredential: (id: string) => `/api/vault/credentials/${encodeURIComponent(id)}`,
  vaultVerify: (id: string) => `/api/vault/credentials/${encodeURIComponent(id)}/verify`,
  profiles: "/api/agent-profiles",
  profileDiscover: "/api/agent-profiles/discover",
  profileImportPreview: "/api/agent-profiles/import/preview",
  profileImport: "/api/agent-profiles/import",
  profile: (id: string) => `/api/agent-profiles/${encodeURIComponent(id)}`,
  profileProbe: (id: string) => `/api/agent-profiles/${encodeURIComponent(id)}/probe`,
  bindings: "/api/executor-bindings",
  accountChange: "/api/executor-bindings/review",
  binding: (id: string) => `/api/executor-bindings/${encodeURIComponent(id)}`,
  pools: "/api/account-pools",
  pool: (id: string) => `/api/account-pools/${encodeURIComponent(id)}`,
  poolProbe: (id: string) => `/api/account-pools/${encodeURIComponent(id)}/probe`,
  poolClearCooldown: (id: string, memberId: string) =>
    `/api/account-pools/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}/clear-cooldown`,
  executorAccountSwitch: (executor: string) => `/api/executors/${encodeURIComponent(executor)}/account/switch`,
  executorAccountLogout: (executor: string) => `/api/executors/${encodeURIComponent(executor)}/account/logout`,
} as const;
