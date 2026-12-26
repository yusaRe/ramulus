// Generic ACP v1 adapter on @agentclientprotocol/sdk, configured per Agent (OpenCode, Gemini CLI, …).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { availableParallelism, homedir, loadavg } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { aborted } from "node:util";
import type * as acp from "@agentclientprotocol/sdk";
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type AgentProtocolLoginHandle,
  type AgentSession,
  type AuthMethodDescriptor,
  canonicalizeEffort,
  compactFileDiff,
  type ExecutorAuthInfo,
  type ExecutorId,
  type FileDiff,
  type ModelEffortOptions,
  type ModelOption,
  type ModelSelection,
  type NativeGoal,
  type NativeGoalAction,
  type NativeHistoryToolSummary,
  type NativeHistoryTurn,
  type NativeRef,
  type NativeSessionSummary,
  type PermissionMode,
  type QuestionSpec,
  type RateLimitSummary,
  type Readiness,
  type RequestAnswer,
  type ResolvedAttachment,
  type SkillDiscoveryEntry,
  type SkillInjectionMode,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
  splitFastEffortToken,
  stripInjectedPromptEnvelopes,
  type ToolKind,
  type TurnInput,
  type TurnOrigin,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import {
  acpCatalogEnvironment,
  acpCatalogWithDetails,
  type BooleanConfigOption,
  extractThoughtLevelOptions,
  familyEffortSuffixes,
  fastSiblingBaseId,
  findFastConfig,
  findFastSiblingModelId,
  findThinkingSiblingModelId,
  findThoughtConfig,
  nativeEffortValue,
  type SelectConfigOption,
  selectChoices,
  selectConfig,
  thinkingSiblingBaseId,
  thoughtOptionHasFastVariants,
} from "./internal/acp-catalog.ts";
import {
  agyUsesApiKey,
  agyUsesFileStore,
  discoverAgyDiskSessions,
  type IsolateAcpDiscovery,
  parseAgyDirArgs,
  readAgyDiskHistory,
  sanitizeAgyChildEnv,
  stageAgyApiKeyHome,
} from "./internal/acp-discovery.ts";
import {
  acpGoalCommandForAction,
  parseCodeBuddyGoalMeta,
  parseDevinGoalMeta,
  parseGrokGoalUpdate,
  parseMiniMaxGoal,
} from "./internal/acp-goal.ts";
import {
  createMagpieLaunch,
  droidGatewayModels,
  MAGPIE_ACP_BINDING_ENV,
  MAGPIE_ACP_URL_ENV,
} from "./internal/acp-magpie.ts";
import { observeAcpProcess } from "./internal/acp-process-tasks.ts";
import { listSqliteSessions } from "./internal/acp-session-db.ts";
import { listTranscriptSessions } from "./internal/acp-session-files.ts";
import {
  classifyAcpToolKind,
  computeAcpOutputDelta,
  extractAcpContentText,
  extractAcpRawOutput,
  extractAcpToolContentText,
  parseAcpPlanUpdate,
} from "./internal/acp-tools.ts";
import { AgySubagentTracker } from "./internal/agy-subagents.ts";
import {
  buildApprovalRiskView,
  defaultPermissionOptionLabel,
  extractAgySecurityWarning,
  extractApprovalCommand,
  extractApprovalCwd,
  extractApprovalPaths,
  normalizeApprovalToolKind,
} from "./internal/approval.ts";
import { composeTurnText, isImageAttachment, readImageBase64 } from "./internal/attachments.ts";
import { buildElicitationContent, type ElicitationFieldMeta, parseElicitationForm } from "./internal/elicitation.ts";
import { AgentError, buildAgentError, classifyFailure, errorMessage, transportLost } from "./internal/errors.ts";
import { GrokTasks } from "./internal/grok-tasks.ts";
import { hermesTasks } from "./internal/hermes-tasks.ts";
import { IsolationError, isolationFailure } from "./internal/isolation-links.ts";
import { arr, type JsonObject, num, obj, parseLine, redact, str } from "./internal/json.ts";
import { kimiTasks } from "./internal/kimi-tasks.ts";
import {
  buildGenericAcpCompactionReminder,
  buildGenericAcpPromptContext,
  formatGenericAcpSkillsManifest,
  mergeOpenCodePermissionConfig,
  requiredVariable,
  stageAcpPromptFile,
  stageAgyHooksOverlay,
  stageClaudePluginAcpLibrary,
  stageCopilotLibrary,
  stageDroidSettings,
  stageGeminiLibrary,
  stageGenericAcpLibrary,
  stageGrokLibrary,
  stageOmpLibrary,
  stageOpenCodeLibrary,
  vaultEnvVarName,
  writeAgyHooksJson,
} from "./internal/library.ts";
import { formatPromptText } from "./internal/mentions.ts";
import { clampCanonicalEffort, matchWireModelId } from "./internal/model-match.ts";
import {
  isMeaningfulGatewaySecret,
  readCodebuddySharedAuthSessionSync,
  readGeminiDotEnvInfo,
} from "./internal/native-gateways.ts";
import { NativeTaskList } from "./internal/native-tasks.ts";
import { normalizeWorkspacePath } from "./internal/paths.ts";
import { type ProbeLoginReport, parseVersion, probeCli } from "./internal/probe.ts";
import {
  AgentProcess,
  binaryOverrideVar,
  captureInstallationDirs,
  resolveAgentLaunch,
  resolveSafeTempDir,
  runCommand,
  withDiscoveryPriority,
  withTimeout,
} from "./internal/process.ts";
import { SessionCore } from "./internal/session.ts";
import { sessionEnv } from "./internal/session-env.ts";
import { type ParsedAcpCommands, parseAcpCommandsWithSkills } from "./internal/slash-commands.ts";
import {
  compactSubagentSummary,
  type DetectedSubagentTool,
  detectSubagentToolCall,
  isNonSpawnToolName,
} from "./internal/subagent-detect.ts";
import { TaskFiles } from "./internal/task-files.ts";
import {
  discoverDiskNativeSessions,
  normalizeCwdKey,
  paginateNativeHistoryTurns,
  readDiskNativeHistoryPage,
  resolveGrokSessionsRoot,
} from "./native-history.ts";
import type { AdapterOptions } from "./types.ts";

interface AcpPermissionConfigOption {
  /** ACP configOption id (e.g. `"allow_all"` for Copilot, `"auto_approve"` for Cline). */
  id: string;
  /** Wire value kind: `"select"` sends `{ value: string }`; `"boolean"` sends `{ type: "boolean", value: boolean }`. */
  type: "select" | "boolean";
  /** Ramulus permission mode → native configOption value (or candidate select values in preference order). */
  values: Partial<Record<PermissionMode, string | readonly string[] | boolean>>;
}

export interface AcpPermissionLaunchSpec {
  /** Extra CLI arguments inserted BEFORE `config.args` (e.g. `my-agent --force acp`). */
  preArgs?: readonly string[];
  /** Extra CLI arguments appended AFTER `config.args` (e.g. `agy acp --dangerously-skip-permissions`, `omp acp --approval-mode=...`). */
  args?: readonly string[];
  /** Extra environment variables (or transform) applied when launching in this permission mode. */
  env?: Readonly<Record<string, string>> | ((env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv);
  /** Optional native ACP mode id(s) in preference order (e.g. `"yolo"` on `agy`) that can satisfy this mode live when advertised. */
  liveModeFallback?: string | readonly string[];
  /**
   * When true, launch WITHOUT `args`/`preArgs`/`env` first and attempt `liveModeFallback` via
   * `session/set_mode`; fall back to relaunching with the launch args only when no live mode matches
   * (prevents v2-only flags like `kiro-cli acp --trust-all-tools` from downgrading Kiro v3).
   */
  preferLiveOverLaunch?: boolean;
}

export interface AcpAgentConfig {
  /** A saved custom command may predate a built-in with the same ID. */
  custom?: boolean;
  id: ExecutorId;
  name: string;
  command: string;
  args: readonly string[];
  /** Default environment variables applied unless explicitly set (e.g. disabling background auto-updaters). */
  defaultEnv?: Readonly<Record<string, string>>;
  /** Explicit version override (skips `<binary> --version`, e.g. for `npx`/`uvx` wrappers). */
  staticVersion?: string | null;
  /** The native agentInfo.version identifies this CLI, including for a standalone install. */
  preferHandshakeVersion?: boolean;
  loginCommand: string | null;
  authTopology?: "single-account" | "multi-provider";
  authMethods?: readonly AuthMethodDescriptor[];
  /** Whether isolated multi-account profile directories are supported (default `true`). */
  supportsIsolatedProfiles?: boolean;
  logoutArgs?: readonly string[];
  /** Optional CLI-level account switcher (e.g. `opencode auth switch <provider> <credential>`). */
  switchAccount?: (
    binary: string,
    params: { accountId: string; provider?: string | null; workspaceAccountId?: string | null },
    env: NodeJS.ProcessEnv,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /** Optional CLI-level logout handler when flags depend on provider/accountId. */
  logout?: (
    binary: string,
    params: { provider?: string | null; accountId?: string | null },
    env: NodeJS.ProcessEnv,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /** Probe advertised configuration in a disposable native session. */
  modelCatalog?: boolean;
  catalogTimeoutMs?: number;
  loginTimeoutMs?: number;
  modelEffortOptions?: boolean;
  /** Verified to read a changed thought selector between steps of one session/prompt. */
  liveEffort?: boolean;
  /** Enable `modelEffortOptions` dynamically on probe when ACP advertises `thought_level` and clean probe teardown. */
  dynamicModelEffortOptions?: boolean;
  /**
   * Sweep per-model effort options inline inside the same discovery session during `probe()` for
   * fast-switching ACP agents (e.g. Kimi, Goose, DeepSeek Harness). Bounded by `maxBudgetMs`.
   */
  inlineEffortSweep?: { maxBudgetMs: number; maxModels?: number };
  /**
   * Optional static/batch effort enricher run in parallel with ACP catalog discovery (e.g.
   * `devin models list --format json` deriving every family's efforts in one command).
   */
  enrichCatalogEfforts?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<Record<string, ModelEffortOptions> | null>;
  /** Overlap `probeLogin` with ACP initialization. Only open a session if the login report needs a catalog. */
  parallelLoginAndCatalog?: boolean;
  /**
   * True when the Agent exposes session-level `thought_level` over ACP without a `model` selector
   * (e.g. Hermes 0.23.x): Ramulus displays the active configured model and applies effort without calling `set_model`.
   */
  sessionOnlyModel?: boolean;
  /** Optional resolver for the active model label when `sessionOnlyModel` is true. */
  resolveSessionModel?: (env: NodeJS.ProcessEnv) => Promise<{ id: string; label: string } | null>;
  /** Redirect native session storage before catalog or command discovery can create a session. */
  isolateDiscovery?: IsolateAcpDiscovery;
  /** Ramulus permission mode → native ACP `session/set_mode` id(s) in preference order. */
  modes: Partial<Record<PermissionMode, string | readonly string[]>>;
  /** Live ACP `session/set_config_option` permission control (select or boolean). */
  permissionConfigOption?: AcpPermissionConfigOption;
  /** Launch-time CLI arguments / environment overrides per permission mode (relaunch/resume to switch). */
  launchModes?: Partial<Record<PermissionMode, AcpPermissionLaunchSpec>>;
  /**
   * Permission modes the Agent expresses without a mode/config switch or launch override
   * (its own configured rules apply).
   */
  nativeModes?: readonly PermissionMode[];
  /** Optional CLI-level login/account probe before ACP handshake. */
  probeLogin?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<ProbeLoginReport>;
  /** True when this ACP CLI natively exposes `/compact` via `session/prompt` (verified against the real CLI). */
  supportsCompactSlash?: boolean;
  /** True when this ACP CLI natively emits structured goal state updates over ACP (e.g. Grok Build, CodeBuddy, Devin). */
  supportsGoalState?: boolean;
  /** Skip unisolated `listCommands()` `session/new` when neither `session/delete` nor `session/close` is advertised. */
  requireSafeCommandDiscovery?: boolean;
  /** Optional live quota / rate-limit reader (e.g. `agy usage --json`). */
  readRateLimits?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<RateLimitSummary | null>;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function buildDefaultAcpAuthMethods(
  id: ExecutorId,
  name: string,
  loginCommand: string | null,
  apiKeyProvider?: {
    provider: string;
    label: string;
    placeholder?: string;
    baseUrl?: boolean;
    providerOptions?: Array<{ value: string; label: string }>;
    recommendedForLocal?: boolean;
    recommendedForRemote?: boolean;
    ptyFields?: AuthMethodDescriptor["fields"];
  },
): AuthMethodDescriptor[] {
  const methods: AuthMethodDescriptor[] = [];
  const apiKeyFirst = apiKeyProvider?.recommendedForLocal === true;
  if (loginCommand) {
    methods.push({
      id: "auth_pty",
      channel: "auth_pty",
      label: `Terminal login (${loginCommand})`,
      description: `Run the official ${name} login flow in a managed terminal with automatic link and code detection.`,
      provider: apiKeyProvider?.provider ?? id,
      remoteCompatible: true,
      recommendedForLocal: !apiKeyFirst,
      recommendedForRemote: false,
      fields: apiKeyProvider?.ptyFields ?? [],
    });
  }
  if (apiKeyProvider) {
    methods.push({
      id: "api_key",
      channel: "api_key",
      label: apiKeyProvider.label,
      description: `Use an API key${apiKeyProvider.baseUrl ? " or custom gateway" : ""}, encrypted in the Host secret vault.`,
      provider: apiKeyProvider.provider,
      remoteCompatible: true,
      recommendedForLocal: apiKeyFirst || !loginCommand,
      recommendedForRemote: apiKeyProvider.recommendedForRemote ?? true,
      fields: [
        ...(apiKeyProvider.providerOptions?.length
          ? [
              {
                key: "provider",
                label: "Provider",
                kind: "select" as const,
                required: true,
                defaultValue: apiKeyProvider.provider,
                options: apiKeyProvider.providerOptions,
              },
            ]
          : []),
        {
          key: "apiKey",
          label: "API Key",
          kind: "secret",
          required: true,
          placeholder: apiKeyProvider.placeholder ?? "sk-...",
        },
        ...(apiKeyProvider.baseUrl
          ? [
              {
                key: "baseUrl",
                label: "Custom Base URL (optional)",
                kind: "url" as const,
                required: false,
                placeholder: "https://...",
              },
            ]
          : []),
      ],
    });
  }
  return methods;
}

const MULTI_PROVIDER_API_OPTIONS = [
  { value: "openai", label: "OpenAI / Compatible Gateway" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google Gemini" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "deepseek", label: "DeepSeek" },
];

// Allow pure workspace read tools in `read-only` (`plan`) and `ask` (`build`) modes while keeping
// bash, edits, writes, and all other tools gated behind `"*": "ask"` (verified on OpenCode v2.3.2+).
const OPENCODE_ASK_PERMISSION = {
  "*": "ask",
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
} as const;
const mergeOpenCodeAskPermission = (env: NodeJS.ProcessEnv) =>
  mergeOpenCodePermissionConfig(env, OPENCODE_ASK_PERMISSION);
const mergeOpenCodeAllowPermission = (env: NodeJS.ProcessEnv) => mergeOpenCodePermissionConfig(env, "allow");

export const opencodeConfig: AcpAgentConfig = {
  id: "opencode",
  liveEffort: true,
  name: "OpenCode",
  command: "opencode",
  args: ["acp"],
  preferHandshakeVersion: true,
  loginCommand: "opencode auth login",
  supportsCompactSlash: true,
  authTopology: "multi-provider",
  logoutArgs: ["auth", "logout"],
  authMethods: buildDefaultAcpAuthMethods("opencode", "OpenCode", "opencode auth login", {
    provider: "openai",
    label: "Provider API Key / Gateway",
    baseUrl: true,
    providerOptions: MULTI_PROVIDER_API_OPTIONS,
    ptyFields: [
      {
        key: "provider",
        label: "Provider (optional, leave empty for interactive menu)",
        kind: "text",
        required: false,
        placeholder: "openai / anthropic / openrouter",
      },
    ],
  }),
  switchAccount: async (binary, { accountId, provider }, env, extraArgs) => {
    const args = provider ? ["auth", "switch", provider, accountId] : ["auth", "switch", accountId];
    if (extraArgs?.length) args.push(...extraArgs);
    const res = await runCommand(binary, args, { env, timeoutMs: 12_000 });
    if (!res.ok) {
      throw new AgentError("internal", res.stderr.trim() || res.stdout.trim() || "OpenCode account switch failed");
    }
  },
  logout: async (binary, { provider, accountId }, env, extraArgs) => {
    const args = ["auth", "logout"];
    if (provider) args.push(provider);
    // Preserve real credential IDs for logout; omit synthetic disk placeholders (`opencode:*`).
    if (provider && accountId && !accountId.startsWith("opencode:") && accountId !== provider) {
      args.push(accountId);
    }
    if (extraArgs?.length) args.push(...extraArgs);
    const res = await runCommand(binary, args, { env, timeoutMs: 12_000 });
    if (!res.ok) {
      throw new AgentError("internal", res.stderr.trim() || res.stdout.trim() || "OpenCode sign-out failed");
    }
  },
  modelCatalog: true,
  catalogTimeoutMs: 12_000,
  loginTimeoutMs: 18_000,
  modelEffortOptions: true,
  // Live-verified against OpenCode v2.3.2+: ACP advertises `configOptions[category="mode"]`
  // with `plan` (read-only) and `build`, while `OPENCODE_CONFIG_CONTENT.permission` controls
  // process-level tool approval (`ask` vs default `auto` vs `allow`).
  modes: {
    "read-only": "plan",
    ask: "build",
    auto: "build",
    full: "build",
  },
  nativeModes: ["auto"],
  launchModes: {
    "read-only": { env: mergeOpenCodeAskPermission },
    ask: { env: mergeOpenCodeAskPermission },
    full: { env: mergeOpenCodeAllowPermission },
  },
  probeLogin: async (binary, env, signal) => {
    const now = Date.now();
    const collectEnvAccounts = (seen: Set<string>, existingCount: number): AccountSummary[] => {
      const envEntries: Array<[string | undefined, string, string]> = [
        [env.OPENAI_API_KEY, "openai", "OpenAI API Key"],
        [env.ANTHROPIC_API_KEY, "anthropic", "Anthropic API Key"],
        [env.OPENROUTER_API_KEY, "openrouter", "OpenRouter API Key"],
        [
          env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY,
          "google",
          "Google Gemini API Key",
        ],
        [env.DEEPSEEK_API_KEY, "deepseek", "DeepSeek API Key"],
        [env.XAI_API_KEY, "xai", "xAI API Key"],
        [env.GROQ_API_KEY, "groq", "Groq API Key"],
        [env.MISTRAL_API_KEY, "mistral", "Mistral API Key"],
        [env.AZURE_OPENAI_API_KEY, "azure", "Azure OpenAI API Key"],
        [env.AWS_PROFILE || env.AWS_ACCESS_KEY_ID, "amazon-bedrock", "Amazon Bedrock"],
      ];
      const added: AccountSummary[] = [];
      for (const [val, provider, displayName] of envEntries) {
        if (!val?.trim() || seen.has(provider)) continue;
        seen.add(provider);
        added.push({
          id: `opencode:env:${provider}`,
          provider,
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName,
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: existingCount + added.length === 0,
        });
      }
      return added;
    };
    // Fast zero-process path (<1ms): read OpenCode's native auth.json & opencode.json directly unless
    // explicitly running against a fake/custom override binary. Avoids `opencode auth list --format json`
    // which can stall for 8–12s on real installations.
    if (!env.RAMULUS_AGENT_OPENCODE_BIN) {
      const home = env.HOME || env.USERPROFILE || homedir();
      const dataHome = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
      const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
      const configDir = env.OPENCODE_CONFIG_DIR?.trim() || join(configHome, "opencode");
      const explicitConfigPath = env.OPENCODE_CONFIG?.trim() || null;
      const cfgCandidates = explicitConfigPath
        ? [explicitConfigPath]
        : [join(configDir, "opencode.jsonc"), join(configDir, "opencode.json")];
      const [authRaw, ...cfgCandidateRaws] = await Promise.all([
        readFile(join(dataHome, "opencode", "auth.json"), "utf8").catch(() => null),
        ...cfgCandidates.map((p) => readFile(p, "utf8").catch(() => null)),
      ]);
      const cfgRaw =
        env.OPENCODE_CONFIG_CONTENT?.trim() || cfgCandidateRaws.find((content) => Boolean(content?.trim())) || null;
      const diskAccounts: AccountSummary[] = [];
      const seenProviders = new Set<string>();
      let realSwitchableAccountCount = 0;
      if (authRaw) {
        try {
          const parsed = JSON.parse(authRaw) as Record<string, unknown>;
          for (const [provider, rawVal] of Object.entries(parsed)) {
            if (!provider || !rawVal || typeof rawVal !== "object") continue;
            const entry = rawVal as Record<string, unknown>;
            const rawConnections = Array.isArray(rawVal)
              ? rawVal
              : Array.isArray(entry.connections)
                ? entry.connections
                : Array.isArray(entry.accounts)
                  ? entry.accounts
                  : null;
            if (rawConnections && rawConnections.length > 0) {
              for (const [cIdx, rawConn] of rawConnections.entries()) {
                const conn = obj(rawConn);
                if (!conn.key && !conn.access && !conn.refresh && !conn.token) continue;
                seenProviders.add(provider);
                const realId = str(conn.id).trim();
                if (realId) realSwitchableAccountCount += 1;
                const connType = (str(conn.method) || str(conn.type) || str(conn.label)).toLowerCase();
                const email = str(conn.email) || str(entry.email) || null;
                const explicitActive = conn.active === true || conn.isActive === true || conn.selected === true;
                diskAccounts.push({
                  id: realId || `opencode:${provider}:${cIdx}`,
                  provider,
                  source: "native_store",
                  authKind: connType.includes("oauth") ? "subscription_oauth" : "api_key",
                  status: "active",
                  email,
                  displayName: email || str(conn.label) || provider,
                  orgOrWorkspace: null,
                  plan: str(conn.plan) || null,
                  endpoint: null,
                  expiresAt: typeof conn.expires === "number" ? conn.expires : null,
                  rateLimits: null,
                  isActive: explicitActive,
                });
              }
              continue;
            }
            const type = str(entry.type).toLowerCase();
            if (!entry.key && !entry.access && !entry.refresh && !entry.token) continue;
            seenProviders.add(provider);
            const realId = str(entry.id).trim();
            if (realId) realSwitchableAccountCount += 1;
            const explicitActive = entry.active === true || entry.isActive === true || entry.selected === true;
            diskAccounts.push({
              id: realId || `opencode:${provider}`,
              provider,
              source: "native_store",
              authKind: type.includes("oauth") ? "subscription_oauth" : "api_key",
              status: "active",
              email: str(entry.email) || null,
              displayName: str(entry.email) || str(entry.label) || provider,
              orgOrWorkspace: null,
              plan: str(entry.plan) || null,
              endpoint: null,
              expiresAt: typeof entry.expires === "number" ? entry.expires : null,
              rateLimits: null,
              isActive: explicitActive || diskAccounts.length === 0,
            });
          }
          const firstAccount = diskAccounts[0];
          if (firstAccount && !diskAccounts.some((a) => a.isActive)) {
            firstAccount.isActive = true;
          }
        } catch {
          // ignore malformed auth.json and fall back below
        }
      }
      if (cfgRaw) {
        try {
          const parsed = JSON.parse(stripJsonComments(cfgRaw, { trailingCommas: true })) as Record<string, unknown>;
          const defaultModel = str(parsed.model);
          const defaultProvider = defaultModel.includes("/") ? defaultModel.split("/")[0]?.trim().toLowerCase() : null;
          const providers = obj(parsed.provider ?? parsed.providers);
          const cfgAccounts: AccountSummary[] = [];
          for (const [provider, rawCfg] of Object.entries(providers)) {
            if (!provider || seenProviders.has(provider)) continue;
            const cfg = obj(rawCfg);
            seenProviders.add(provider);
            const endpoint =
              str(obj(cfg.options).baseURL) ||
              str(obj(cfg.options).baseUrl) ||
              str(obj(cfg.settings).baseURL) ||
              str(obj(cfg.settings).baseUrl) ||
              str(cfg.baseURL) ||
              str(cfg.baseUrl) ||
              null;
            cfgAccounts.push({
              id: `opencode:cfg:${provider}`,
              provider,
              source: "native_store",
              authKind: "custom_gateway",
              status: "active",
              email: null,
              displayName: str(cfg.name) || provider,
              orgOrWorkspace: null,
              plan: null,
              endpoint,
              expiresAt: null,
              rateLimits: null,
              isActive: Boolean(defaultProvider && provider.toLowerCase() === defaultProvider),
            });
          }
          if (defaultProvider && cfgAccounts.some((a) => a.isActive)) {
            for (const existing of diskAccounts) existing.isActive = false;
            cfgAccounts.sort((a, b) => Number(b.isActive) - Number(a.isActive));
            diskAccounts.unshift(...cfgAccounts);
          } else {
            for (const acct of cfgAccounts) {
              acct.isActive = diskAccounts.length === 0;
              diskAccounts.push(acct);
            }
          }
        } catch {
          // ignore malformed opencode.json
        }
      }
      const hasStoredAccounts = diskAccounts.length > 0;
      diskAccounts.push(...collectEnvAccounts(seenProviders, diskAccounts.length));
      if (diskAccounts.length > 0) {
        const activeAccount = diskAccounts.find((acct) => acct.isActive) ?? diskAccounts[0] ?? null;
        return {
          state: "ready",
          auth: {
            topology: "multi-provider",
            state: "authenticated",
            accounts: diskAccounts,
            activeAccountId: activeAccount?.id ?? null,
            // Enable account switching only when real multi-account credential IDs exist on disk.
            canSwitchAccount: realSwitchableAccountCount > 1,
            canLogout: hasStoredAccounts,
            supportsIsolatedProfiles: true,
            methods: opencodeConfig.authMethods ? [...opencodeConfig.authMethods] : [],
            manualCommand: "opencode auth login",
            lastCheckedAt: now,
          },
        };
      }
    }

    const res = await runCommand(binary, ["auth", "list", "--format", "json"], {
      env,
      timeoutMs: 5_000,
      ...(signal ? { signal } : {}),
    });
    if (res.ok && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : arr(obj(parsed).providers ?? obj(parsed).credentials ?? obj(parsed).accounts);
        const accounts: AccountSummary[] = [];
        list.forEach((raw, idx) => {
          const item = obj(raw);
          const provider = str(item.provider) || str(item.id) || str(item.name);
          if (!provider) return;
          const providerLabel = str(item.name) || provider;
          const connections = arr(item.connections);
          if (connections.length > 0) {
            connections.forEach((connRaw, cIdx) => {
              const conn = obj(connRaw);
              const method = (str(conn.method) || str(conn.type) || str(conn.label)).toLowerCase();
              const isOAuth = method.includes("oauth");
              const email = str(conn.email) || str(item.email) || null;
              const connLabel = str(conn.label);
              const display =
                email ||
                (connLabel && connLabel.toLowerCase() !== providerLabel.toLowerCase()
                  ? `${providerLabel} (${connLabel})`
                  : providerLabel);
              const explicitActive = conn.active === true || conn.isActive === true || conn.selected === true;
              accounts.push({
                id: str(conn.id) || `${provider}-${idx}-${cIdx}`,
                provider,
                source: "native_store",
                authKind: isOAuth ? "subscription_oauth" : "api_key",
                status: "active",
                email,
                displayName: display,
                orgOrWorkspace: null,
                plan: str(conn.plan) || str(item.plan) || null,
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: explicitActive,
              });
            });
            return;
          }
          const explicitActive = item.active === true || item.isActive === true || item.selected === true;
          accounts.push({
            id: str(item.id) || `${provider}-${idx}`,
            provider,
            source: "native_store",
            authKind: str(item.type).toLowerCase().includes("oauth") ? "subscription_oauth" : "api_key",
            status: "active",
            email: str(item.email) || null,
            displayName: str(item.label) || str(item.email) || providerLabel,
            orgOrWorkspace: null,
            plan: str(item.plan) || null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: explicitActive,
          });
        });
        const cliAccountCount = accounts.length;
        const seenCliProviders = new Set(accounts.map((acct) => acct.provider));
        accounts.push(...collectEnvAccounts(seenCliProviders, accounts.length));
        const activeAccount = accounts.find((acct) => acct.isActive) ?? accounts[0] ?? null;
        if (activeAccount) activeAccount.isActive = true;
        if (accounts.length > 0) {
          return {
            state: "ready",
            auth: {
              topology: "multi-provider",
              state: "authenticated",
              accounts,
              activeAccountId: activeAccount?.id ?? null,
              canSwitchAccount: cliAccountCount > 1,
              canLogout: cliAccountCount > 0,
              supportsIsolatedProfiles: true,
              methods: opencodeConfig.authMethods ? [...opencodeConfig.authMethods] : [],
              manualCommand: "opencode auth login",
              lastCheckedAt: now,
            },
          };
        }
      } catch {
        // non-JSON output (e.g. fixture) — fall through to ACP catalog probe
      }
    }
    return { state: "unknown" };
  },
};

export const geminiConfig: AcpAgentConfig = {
  id: "gemini",
  name: "Gemini CLI",
  command: "gemini",
  args: ["--acp"],
  loginCommand: "gemini",
  authTopology: "single-account",
  authMethods: buildDefaultAcpAuthMethods("gemini", "Gemini CLI", "gemini", {
    provider: "google",
    label: "Gemini API Key",
    placeholder: "AIza...",
    baseUrl: true,
  }),
  modelCatalog: true,
  dynamicModelEffortOptions: true,
  catalogTimeoutMs: 16_000,
  // Gemini CLI ApprovalMode ids as advertised in session/new `modes`.
  modes: { "read-only": ["plan", "default"], ask: "default", auto: "autoEdit", full: "yolo" },
  probeLogin: async (_binary, env) => {
    const now = Date.now();
    const home = env.GEMINI_CLI_HOME || env.HOME || homedir();
    const geminiDir = join(home, ".gemini");
    const [hasOAuth, dotEnvInfo, selectedType] = await Promise.all([
      fileExists(join(geminiDir, "oauth_creds.json")),
      readGeminiDotEnvInfo(geminiDir),
      readFile(join(geminiDir, "settings.json"), "utf8")
        .then((raw) => str(obj(obj(obj(JSON.parse(stripJsonComments(raw))).security).auth).selectedType).trim())
        .catch(() => ""),
    ]);
    const hasEnvApiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
    const allowDotEnvAuth =
      !selectedType || selectedType === "gemini-api-key" || selectedType === "vertex-ai" || selectedType === "gateway";
    const hasApiKey = hasEnvApiKey || (allowDotEnvAuth && dotEnvInfo.hasApiKey);
    const hasVertex =
      env.GOOGLE_GENAI_USE_VERTEXAI === "true" ||
      env.GOOGLE_GENAI_USE_VERTEXAI === "1" ||
      (allowDotEnvAuth && dotEnvInfo.hasVertex);
    const endpoint = env.GOOGLE_GEMINI_BASE_URL?.trim() || (allowDotEnvAuth ? dotEnvInfo.baseUrl : null) || null;
    const preferApiKeyOrVertex =
      hasEnvApiKey || selectedType === "gemini-api-key" || selectedType === "vertex-ai" || selectedType === "gateway";
    const accounts: AccountSummary[] = [];
    const pushOAuth = async () => {
      let activeEmail: string | null = null;
      try {
        const acctRaw = JSON.parse(await readFile(join(geminiDir, "google_accounts.json"), "utf8")) as unknown;
        const acctObj = obj(acctRaw);
        activeEmail = str(acctObj.active) || null;
      } catch {
        // optional metadata file absent
      }
      accounts.push({
        id: activeEmail ? `gemini:${activeEmail}` : "gemini-oauth",
        provider: "google",
        source: env.GEMINI_CLI_HOME ? "isolated_profile" : "native_store",
        authKind: endpoint ? "custom_gateway" : "subscription_oauth",
        status: "active",
        email: activeEmail,
        displayName: activeEmail || "Google Account (OAuth)",
        orgOrWorkspace: env.GOOGLE_CLOUD_PROJECT || null,
        plan: null,
        endpoint,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      });
    };
    const pushApiKeyOrVertex = () => {
      accounts.push({
        id: hasVertex ? "gemini-vertex" : endpoint ? "gemini-gateway" : "gemini-api-key",
        provider: "google",
        source: hasEnvApiKey || env.GOOGLE_GENAI_USE_VERTEXAI ? "host_env" : "native_store",
        authKind: hasVertex ? "cloud_iam" : endpoint ? "custom_gateway" : "api_key",
        status: "active",
        email: null,
        displayName: hasVertex ? "Google Vertex AI" : endpoint ? "Gemini Custom Gateway" : "Gemini API Key",
        orgOrWorkspace: env.GOOGLE_CLOUD_PROJECT || null,
        plan: null,
        endpoint,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      });
    };
    if (preferApiKeyOrVertex && (hasVertex || hasApiKey)) {
      pushApiKeyOrVertex();
    } else if (hasOAuth) {
      await pushOAuth();
    } else if (hasVertex || hasApiKey) {
      pushApiKeyOrVertex();
    }
    return {
      // Return "unknown" when local files aren't found so ACP session/new still decides (and respects fake-acp tests).
      state: accounts.length > 0 ? "ready" : "unknown",
      auth: {
        topology: "single-account",
        state: accounts.length > 0 ? "authenticated" : "unknown",
        accounts,
        activeAccountId: accounts[0]?.id ?? null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: geminiConfig.authMethods ? [...geminiConfig.authMethods] : [],
        manualCommand: "gemini",
        lastCheckedAt: now,
      },
    };
  },
};

const ACP_NATIVE_TITLE_AGENTS = new Set<ExecutorId>([
  "agy",
  "grok",
  "omp",
  "devin",
  "opencode",
  "deepseek-harness",
  "goose",
  "copilot",
  "qoder",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
]);

function acpHasConfiguredMode(config: AcpAgentConfig, mode: PermissionMode): boolean {
  return (
    config.modes[mode] !== undefined ||
    config.permissionConfigOption?.values[mode] !== undefined ||
    config.launchModes?.[mode] !== undefined ||
    Boolean(config.nativeModes?.includes(mode))
  );
}

function resolveEffectiveAcpPermissionMode(config: AcpAgentConfig, mode: PermissionMode): PermissionMode | null {
  if (acpHasConfiguredMode(config, mode)) return mode;
  if (mode === "read-only") {
    if (acpHasConfiguredMode(config, "ask")) return "ask";
    // Automatic execution has no prompt boundary for a read-only request.
    return null;
  }
  return null;
}

export function acpCapabilities(config: AcpAgentConfig): AgentCapabilities {
  const configuredModes = (["read-only", "ask", "auto", "full"] as const).filter((mode) =>
    acpHasConfiguredMode(config, mode),
  );
  const permissionModes: PermissionMode[] =
    !configuredModes.includes("read-only") && configuredModes.includes("ask")
      ? ["read-only", ...configuredModes]
      : [...configuredModes];
  const readOnlyEnforcement: AgentCapabilities["readOnlyEnforcement"] = config.custom
    ? "approval"
    : config.id === "kilo"
      ? "tools"
      : config.id === "deepseek-harness"
        ? "native"
        : config.id === "factory-droid" || config.modes["read-only"] === "plan"
          ? "plan"
          : "approval";
  const skillInjectionMode: SkillInjectionMode = config.custom
    ? "prompt-fallback"
    : config.id === "opencode" || config.id === "kilo"
      ? "native-config"
      : config.id === "gemini"
        ? "isolated-home"
        : config.id === "omp" || config.id === "minimax-code" || config.id === "factory-droid"
          ? "native-flag"
          : config.id === "copilot" || config.id === "qoder" || config.id === "codebuddy"
            ? "native-root"
            : config.id === "agy" || config.id === "grok"
              ? "acp-meta"
              : "prompt-fallback";
  return {
    permissionRequests: true,
    permissionModes,
    ...(permissionModes.includes("read-only") ? { readOnlyEnforcement } : {}),
    questions: config.id === "agy" || (!config.custom && config.id === "minimax-code"),
    plans: true,
    cancel: true,
    steer: false,
    resume: true,
    fork: false,
    forkFromTurn: false,
    forkMaterialization: "eager",
    portableCwdFork: false,
    modelCatalog: config.modelCatalog ?? false,
    skillInjectionMode,
    nativeSubagents:
      config.id === "opencode" ||
      (!config.custom && config.id === "kilo") ||
      config.id === "gemini" ||
      config.id === "copilot" ||
      config.id === "grok" ||
      config.id === "qoder" ||
      config.id === "codebuddy",
    subagents: true,
    imageInput: true,
    fileAttachment: true,
    ...(config.supportsCompactSlash ? { compact: true } : {}),
    ...(config.supportsGoalState ? { goalState: true } : {}),
    ...(config.modelEffortOptions ? { modelEffortOptions: true } : {}),
    ...(config.id === "grok" || config.id === "agy" ? { nativeSessions: true } : {}),
    attachments: { images: true, files: false },
    slashCommands: true,
    nativeTitles: ACP_NATIVE_TITLE_AGENTS.has(config.id),
    renameNativeSession: config.id === "devin",
  };
}

class NeedsLaunchModeFallback extends Error {
  constructor() {
    super("Live permission mode unavailable; fallback to launch args required");
  }
}

function isSemverAtLeast(rawVersion: string, min: readonly [number, number, number]): boolean {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(rawVersion.trim());
  if (!match?.[1]) return false;
  const parts: [number, number, number] = [
    Number.parseInt(match[1], 10),
    match[2] ? Number.parseInt(match[2], 10) : 0,
    match[3] ? Number.parseInt(match[3], 10) : 0,
  ];
  const [maj, minPart, pat] = parts;
  if (maj !== min[0]) return maj > min[0];
  if (minPart !== min[1]) return minPart > min[1];
  return pat >= min[2];
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((val, idx) => val === right[idx]);
}

/**
 * True when two concrete `AcpPermissionLaunchSpec` entries produce identical process args and env
 * (e.g. DeepSeek Harness `read-only` and `ask` both setting `DSH_PERMISSION_MODE: "read-only"`,
 * Oh My Pi sharing `--approval-mode=always-ask`, or OpenCode sharing `mergeOpenCodeAskPermission`).
 * Returns false for empty `{}` session-meta markers (e.g. Grok) or distinct function env transforms.
 */
function sameLaunchSpec(a: AcpPermissionLaunchSpec | undefined, b: AcpPermissionLaunchSpec | undefined): boolean {
  if (!a || !b) return false;
  if (typeof a.env === "function" || typeof b.env === "function") {
    if (typeof a.env !== "function" || typeof b.env !== "function" || a.env !== b.env) return false;
    return sameStringArray(a.preArgs, b.preArgs) && sameStringArray(a.args, b.args);
  }
  const aEnv = a.env ?? {};
  const bEnv = b.env ?? {};
  const aEnvKeys = Object.keys(aEnv);
  const bEnvKeys = Object.keys(bEnv);
  const hasConcreteConfig =
    Boolean(a.args?.length) ||
    Boolean(a.preArgs?.length) ||
    aEnvKeys.length > 0 ||
    Boolean(b.args?.length) ||
    Boolean(b.preArgs?.length) ||
    bEnvKeys.length > 0;
  if (!hasConcreteConfig) return false;
  if (!sameStringArray(a.preArgs, b.preArgs) || !sameStringArray(a.args, b.args)) return false;
  if (aEnvKeys.length !== bEnvKeys.length) return false;
  return aEnvKeys.every((key) => bEnv[key] === aEnv[key]);
}

function insertGrokPluginDirArgs(baseArgs: readonly string[], pluginDir: string | null): string[] {
  if (!pluginDir) return [...baseArgs];
  const stdioIndex = baseArgs.indexOf("stdio");
  if (stdioIndex >= 0) {
    return [...baseArgs.slice(0, stdioIndex), "--plugin-dir", pluginDir, ...baseArgs.slice(stdioIndex)];
  }
  return [...baseArgs, "--plugin-dir", pluginDir];
}

function buildAcpMcpServers(
  servers: NonNullable<StartOptions["library"]>["servers"],
  caps: acp.AgentCapabilities,
  env: NodeJS.ProcessEnv,
  agentName: string,
): acp.McpServer[] {
  const mcpCaps = caps.mcpCapabilities;
  return servers.map(({ name, server }) => {
    const serverMeta: JsonObject = {};
    if (server.disabledTools?.length) serverMeta.disabledTools = [...server.disabledTools];
    if (typeof server.startupTimeoutSec === "number" && server.startupTimeoutSec > 0) {
      serverMeta.startupTimeoutSec = server.startupTimeoutSec;
    }
    const metaProp = Object.keys(serverMeta).length > 0 ? { _meta: serverMeta } : {};
    if (server.transport === "stdio") {
      return {
        name,
        command: server.command,
        args: server.args,
        env: server.env.map(({ name: envName, variable }) => ({
          name: envName,
          value: requiredVariable(env, variable),
        })),
        ...metaProp,
      };
    }
    // Enforce explicit transport flags when the agent reports `mcpCapabilities`;
    // keep backwards compatibility when minimal fixtures omit `mcpCapabilities` entirely.
    if (server.transport === "sse" && mcpCaps !== undefined && !mcpCaps.sse) {
      throw new AgentError("unsupported", `SSE MCP for ${name} is not supported by this version of ${agentName}`);
    }
    if (server.transport === "http" && mcpCaps !== undefined && !mcpCaps.http) {
      throw new AgentError("unsupported", `HTTP MCP for ${name} is not supported by this version of ${agentName}`);
    }
    const headers: Array<{ name: string; value: string }> = [];
    for (const h of server.headers ?? []) {
      const val = h.credentialId
        ? requiredVariable(env, vaultEnvVarName(h.credentialId, h.credentialField ?? "apiKey"))
        : h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => requiredVariable(env, k));
      headers.push({ name: h.name, value: val });
    }
    const bearerVar =
      server.bearerTokenEnv ??
      (server.bearerCredentialId ? vaultEnvVarName(server.bearerCredentialId, "bearerToken") : null);
    if (bearerVar && !headers.some((h) => h.name.toLowerCase() === "authorization")) {
      headers.push({ name: "Authorization", value: `Bearer ${requiredVariable(env, bearerVar)}` });
    }
    return { name, type: server.transport, url: server.url, headers, ...metaProp };
  });
}

const MAX_EMBEDDED_RESOURCE_BYTES = 512 * 1024;
const BINARY_MIME_PREFIXES = ["image/", "audio/", "video/", "font/"];
const BINARY_MIME_EXACT = new Set([
  "application/pdf",
  "application/octet-stream",
  "application/zip",
  "application/gzip",
  "application/x-tar",
  "application/wasm",
]);

async function readEmbeddedTextAttachment(
  att: ResolvedAttachment,
): Promise<{ uri: string; text: string; mimeType?: string } | null> {
  if (att.kind !== "file" || !att.filePath) return null;
  const mimeLower = (att.mime ?? "").trim().toLowerCase();
  if (BINARY_MIME_PREFIXES.some((p) => mimeLower.startsWith(p)) || BINARY_MIME_EXACT.has(mimeLower)) {
    return null;
  }
  try {
    const info = await stat(att.filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_EMBEDDED_RESOURCE_BYTES) return null;
    const buf = await readFile(att.filePath);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return null;
    }
    return {
      uri: pathToFileURL(att.filePath).href,
      text: buf.toString("utf8"),
      ...(att.mime ? { mimeType: att.mime } : {}),
    };
  } catch {
    return null;
  }
}

function findCompactSlashCommand(commands: readonly SlashCommand[]): SlashCommand | undefined {
  return commands.find(
    (cmd) =>
      (cmd.name === "compact" || cmd.name === "compress") &&
      cmd.source === "agent_builtin" &&
      !cmd.nativePath &&
      (!cmd.scope || cmd.scope === "builtin"),
  );
}

interface ConfigModelSnapshot {
  model: string | null;
  effort: string | null;
  fast: boolean | undefined;
}

function extractConfigModelSnapshot(options: acp.SessionConfigOption[]): ConfigModelSnapshot {
  const modelOption = selectConfig(options, "model");
  let model: string | null = modelOption?.currentValue ?? null;
  const thought = findThoughtConfig(options);
  const fastBinding = findFastConfig(options);

  let effort: string | null = null;
  let fast: boolean | undefined = fastBinding ? fastBinding.isFast : undefined;

  if (thought) {
    if (thought.type === "boolean") {
      effort = thought.currentValue ? "on" : "off";
    } else if (thought.currentValue === "") {
      effort = "auto";
    } else {
      const split = splitFastEffortToken(thought.currentValue);
      effort = split.effort ? canonicalizeEffort(split.effort) : null;
      if (thoughtOptionHasFastVariants(thought) && fast === undefined) {
        fast = split.fast;
      }
    }
  }

  if (model) {
    const thinkBase = thinkingSiblingBaseId(model);
    if (thinkBase && !thought) {
      model = thinkBase;
      effort = "on";
    } else {
      const fastBase = fastSiblingBaseId(model);
      if (fastBase && fast === undefined) {
        model = fastBase;
        fast = true;
      }
    }
  }

  return { model, effort, fast };
}

function diffsOf(content: unknown, cwd = ""): FileDiff[] {
  return arr(content)
    .map(obj)
    .filter((c) => c.type === "diff")
    .map((c) => {
      const norm = normalizeWorkspacePath(str(c.path), cwd);
      const oldText = typeof c.oldText === "string" ? c.oldText : null;
      return compactFileDiff({
        path: norm.path,
        ...(norm.external ? { external: true } : {}),
        changeKind: oldText === null ? "create" : "edit",
        oldText,
        newText: str(c.newText),
      });
    });
}

function locationsOf(value: unknown, cwd = ""): { path: string; line: number | null; external?: boolean }[] {
  return arr(value).map((l) => {
    const loc = obj(l);
    const norm = normalizeWorkspacePath(str(loc.path), cwd);
    const line = num(loc.line);
    return {
      path: norm.path,
      line: line === null ? null : Math.trunc(line),
      ...(norm.external ? { external: true } : {}),
    };
  });
}

type Pending =
  | {
      kind: "permission";
      optionIds: ReadonlySet<string>;
      resolve: (response: acp.RequestPermissionResponse) => void;
    }
  | {
      kind: "interaction";
      questionId: string;
      optionIds: ReadonlySet<string>;
      labelToOptionId: ReadonlyMap<string, string>;
      resolve: (response: acp.RequestPermissionResponse) => void;
    }
  | {
      kind: "elicitation";
      mode: "form" | "url";
      elicitationId: string | null;
      fields: Array<ElicitationFieldMeta & { required: boolean }>;
      resolve: (response: JsonObject) => void;
    };

const cancelledPermission: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

const AGY_RETRY_NOTICE = /^\s*⚠ Model produced invalid output\.\s*$/;
const AGY_REBUILD_FAILED = "Failed to rebuild agent: ";
const AGY_AUTH_NOTICE =
  /^(?:⚠ UNAUTHENTICATED \(code 401\): [^\n]*|API key not valid\. Please pass a valid API key\.)$/;
const AGY_EXECUTOR_FAILURE_NOTICE =
  /^(?:⚠\s*(?:agent executor error|failed to construct executor):\s*[^\n]*|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)$/;
const AGY_QUOTA_NOTICE =
  /(?:quota|usage limit|rate limit|too many requests|resource_exhausted|capacity exhausted|\b429\b)/i;

function classifyAgyFailureNotice(raw: string): AgentError | null {
  const trimmed = raw.trim();
  if (!trimmed || AGY_RETRY_NOTICE.test(trimmed)) return null;
  const cleaned = trimmed.replace(/^⚠\s*/, "");
  if (AGY_AUTH_NOTICE.test(trimmed)) {
    return buildAgentError(cleaned, { code: "auth_required" });
  }
  if (trimmed.includes(AGY_REBUILD_FAILED)) {
    return buildAgentError(cleaned, { code: "session_expired" });
  }
  if (AGY_EXECUTOR_FAILURE_NOTICE.test(trimmed)) {
    if (AGY_QUOTA_NOTICE.test(trimmed)) {
      return buildAgentError(cleaned, { code: "rate_limited", retryable: true });
    }
    return buildAgentError(cleaned, { fallback: "internal" });
  }
  if (trimmed.startsWith("⚠") && AGY_QUOTA_NOTICE.test(trimmed)) {
    return buildAgentError(cleaned, { code: "rate_limited", retryable: true });
  }
  return null;
}

const RPC_AUTH_REQUIRED = -32000;
const RPC_RESOURCE_NOT_FOUND = -32002;
const RPC_REQUEST_CANCELLED = -32800;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;

function buildAcpRequestError(
  error: unknown,
  opts: {
    executor: ExecutorId;
    name: string;
    resumeId?: string | null;
    activeSessionId?: string | null;
    startupStderr?: string;
    prefix?: string;
    fallback: "protocol_error" | "internal";
  },
): AgentError {
  if (error instanceof AgentError) return error;
  const isRpc = error instanceof RequestError;
  const rpcCode = isRpc ? error.code : null;
  const rawData = isRpc ? error.data : undefined;
  const rawDataStr = typeof rawData === "string" ? rawData : "";
  const rawErrMsg = errorMessage(error);

  if (
    opts.executor === "goose" &&
    rpcCode === -32603 &&
    /^Failed to resolve provider and model: Configuration value not found: GOOSE_(PROVIDER|MODEL)$/.test(rawDataStr)
  ) {
    return new AgentError("auth_required", "Goose model is not configured yet. Run `goose configure` in a terminal.");
  }

  // Feed the full RequestError (message + structured `data` object/string + code) into the unified unwrapper.
  const payload =
    isRpc && rawData !== undefined && rawData !== null ? { message: rawErrMsg, code: rpcCode, data: rawData } : error;
  const unwrappedBase = buildAgentError(payload, {
    fallback: opts.fallback,
    defaultMessage: `${opts.name} request failed`,
  });
  const combinedText = `${rawDataStr}\n${rawErrMsg}\n${unwrappedBase.message}\n${unwrappedBase.detail ?? ""}`;

  // Some runtimes wrap token refresh transport failures in Authentication required.
  // A failed lookup is not evidence that the native account was signed out.
  if (
    rpcCode === RPC_AUTH_REQUIRED &&
    /\b(?:no such host|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|dial tcp|x509|TLS handshake timeout|network is unreachable)\b/i.test(
      `${combinedText}\n${opts.startupStderr ?? ""}`,
    )
  ) {
    return buildAgentError(payload, {
      code: "network_error",
      prefix: opts.prefix,
      nativeCode: String(rpcCode),
    });
  }

  if (rpcCode === RPC_AUTH_REQUIRED) {
    const baseMsg = unwrappedBase.message.trim();
    const redundantAuthMsg = /^(?:authentication required|auth required|unauthenticated|unauthorized)\.?$/i.test(
      baseMsg,
    );
    if (opts.prefix && redundantAuthMsg) {
      return new AgentError("auth_required", `${opts.name} requires sign-in`, false, {
        ...(unwrappedBase.detail ? { detail: unwrappedBase.detail } : {}),
        nativeCode: unwrappedBase.nativeCode ?? String(RPC_AUTH_REQUIRED),
      });
    }
    return buildAgentError(payload, {
      code: "auth_required",
      ...(opts.prefix ? { prefix: `${opts.name} requires sign-in` } : {}),
      nativeCode: unwrappedBase.nativeCode ?? String(RPC_AUTH_REQUIRED),
    });
  }

  const sessionTarget = opts.resumeId || opts.activeSessionId || null;
  const sessionMissingByText =
    Boolean(opts.resumeId && /not found|no such|unknown session|does not exist/i.test(combinedText)) ||
    Boolean(
      opts.activeSessionId &&
        (combinedText.includes(`Session not found: ${opts.activeSessionId}`) ||
          /session (?:not found|expired|does not exist)|no such session|unknown session/i.test(combinedText)),
    );
  const agyRebuildFailed = opts.executor === "agy" && combinedText.includes(AGY_REBUILD_FAILED);
  if (agyRebuildFailed || sessionMissingByText || (opts.resumeId && rpcCode === RPC_RESOURCE_NOT_FOUND)) {
    const prefix = sessionTarget
      ? `${opts.name} could not find session ${sessionTarget}`
      : `${opts.name} session expired`;
    return buildAgentError(payload, {
      code: "session_expired",
      prefix,
      nativeCode: unwrappedBase.nativeCode ?? (rpcCode !== null ? String(rpcCode) : null),
    });
  }

  if (rpcCode === RPC_METHOD_NOT_FOUND) {
    return buildAgentError(payload, {
      code: "unsupported",
      ...(opts.prefix ? { prefix: opts.prefix } : {}),
      nativeCode: unwrappedBase.nativeCode ?? String(RPC_METHOD_NOT_FOUND),
    });
  }

  if (opts.executor === "agy" && AGY_QUOTA_NOTICE.test(combinedText)) {
    return buildAgentError(payload, {
      code: "rate_limited",
      retryable: true,
      nativeCode: unwrappedBase.nativeCode,
    });
  }

  // Gemini CLI and other ACP servers may pass HTTP status codes (401/402/429/503/...) directly as RequestError.code.
  const httpStatus = rpcCode !== null && Number.isInteger(rpcCode) && rpcCode >= 400 && rpcCode <= 599 ? rpcCode : null;
  const effectiveNativeCode =
    unwrappedBase.nativeCode ?? (rpcCode !== null && httpStatus === null ? `RPC ${rpcCode}` : null);
  const fallback = rpcCode === RPC_INVALID_PARAMS ? "invalid_request" : opts.fallback;

  return buildAgentError(payload, {
    fallback,
    ...(opts.prefix ? { prefix: opts.prefix } : {}),
    statusCode: httpStatus,
    nativeCode: effectiveNativeCode,
  });
}

export interface NormalizedAcpPromptUsage {
  /** Normalized TOTAL input tokens (uncached + cacheRead + cacheWrite), matching Ramulus TurnUsage semantics. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
}

/**
 * Normalizes ACP unstable `PromptResponse.usage` into Ramulus's TurnUsage convention where
 * `inputTokens` represents TOTAL input tokens (`uncached + cacheRead + cacheWrite`).
 *
 * Some ACP servers (notably Antigravity `agy`) report uncached input separately from
 * `cachedReadTokens` (`totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens`),
 * while others include cached tokens inside `inputTokens` (`totalTokens = inputTokens + outputTokens`).
 * We disambiguate cleanly using `rawInput < cacheSum` and distance to `totalTokens`.
 */
export function normalizeAcpPromptUsage(rawUsage: unknown, executor?: string): NormalizedAcpPromptUsage | null {
  const u = obj(rawUsage);
  if (Object.keys(u).length === 0) return null;

  const nonNeg = (v: unknown): number => {
    const n = num(v);
    return n !== null && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };

  const rawInput = nonNeg(u.inputTokens ?? u.input_tokens);
  const outputTokens = nonNeg(u.outputTokens ?? u.output_tokens);
  const cacheReadTokens = nonNeg(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens);
  const cacheWriteTokens = nonNeg(u.cachedWriteTokens ?? u.cacheWriteTokens ?? u.cache_write_tokens);
  const reasoningTokens = nonNeg(u.thoughtTokens ?? u.reasoningTokens ?? u.thought_tokens ?? u.reasoning_tokens);
  const rawTotal = nonNeg(u.totalTokens ?? u.total_tokens);
  const costObj = obj(u.cost);
  const rawCost = num(costObj.amount ?? u.costUsd ?? u.cost_usd);
  const costUsd = rawCost !== null && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;

  if (rawInput === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && rawTotal === 0) {
    return null;
  }

  const cacheSum = cacheReadTokens + cacheWriteTokens;
  let inputTokens = rawInput;
  if (cacheSum > 0) {
    if (rawInput < cacheSum) {
      inputTokens = rawInput + cacheSum;
    } else if (rawTotal > 0) {
      const exclDist = Math.min(
        Math.abs(rawTotal - (rawInput + cacheSum + outputTokens)),
        Math.abs(rawTotal - (rawInput + cacheSum + outputTokens + reasoningTokens)),
      );
      const inclDist = Math.min(
        Math.abs(rawTotal - (rawInput + outputTokens)),
        Math.abs(rawTotal - (rawInput + outputTokens + reasoningTokens)),
      );
      if (exclDist < inclDist) {
        inputTokens = rawInput + cacheSum;
      }
    } else if (executor === "agy") {
      inputTokens = rawInput + cacheSum;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd,
  };
}

const GEMINI_DOTENV_LAUNCH_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
]);

function unquoteDotEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function hydrateGeminiDotEnv(merged: NodeJS.ProcessEnv): void {
  // Never let a local `.env` gateway URL or key override an explicit caller/Vault API key.
  if (merged.GEMINI_API_KEY?.trim() || merged.GOOGLE_API_KEY?.trim()) return;
  const home = merged.GEMINI_CLI_HOME?.trim() || merged.HOME?.trim() || merged.USERPROFILE?.trim() || homedir();
  const geminiDir = join(home, ".gemini");
  try {
    const rawSettings = readFileSync(join(geminiDir, "settings.json"), "utf8");
    const parsedSettings = JSON.parse(stripJsonComments(rawSettings)) as unknown;
    const selectedType = str(obj(obj(obj(parsedSettings).security).auth).selectedType).trim();
    if (
      selectedType &&
      selectedType !== "gemini-api-key" &&
      selectedType !== "vertex-ai" &&
      selectedType !== "gateway"
    ) {
      return;
    }
  } catch {
    // Missing or unreadable settings.json: allow `.env` fallback.
  }
  let rawEnv: string;
  try {
    rawEnv = readFileSync(join(geminiDir, ".env"), "utf8");
  } catch {
    return;
  }
  for (const rawLine of rawEnv.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const key = match[1];
    if (!GEMINI_DOTENV_LAUNCH_KEYS.has(key) || merged[key]?.trim()) continue;
    const val = unquoteDotEnvValue(match[2]);
    if (!val) continue;
    if ((key === "GEMINI_API_KEY" || key === "GOOGLE_API_KEY") && !isMeaningfulGatewaySecret(val)) continue;
    if (key === "GOOGLE_GEMINI_BASE_URL" && !/^https?:\/\//i.test(val)) continue;
    merged[key] = val;
  }
}

function jsonRecordHasNonEmptyValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).some((v) => {
    if (typeof v === "string") return v.trim().length > 0;
    if (typeof v === "number" || typeof v === "boolean") return true;
    if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
    return false;
  });
}

function hydrateCodebuddyModelsApiKey(merged: NodeJS.ProcessEnv): void {
  if (
    merged.CODEBUDDY_API_KEY?.trim() ||
    merged.CODEBUDDY_AUTH_TOKEN?.trim() ||
    merged.CODEBUDDY_API_KEY_DISABLED === "1"
  ) {
    return;
  }
  // Preserve native CodeBuddy CLI v2 OAuth sessions stored under CodeBuddyExtension/Data/Public/auth/.
  if (readCodebuddySharedAuthSessionSync(merged)) return;
  const home = merged.HOME?.trim() || merged.USERPROFILE?.trim() || homedir();
  const cbDir = merged.CODEBUDDY_CONFIG_DIR?.trim() || join(home, ".codebuddy");
  // Preserve native CodeBuddy OAuth sessions when local credential files exist.
  for (const credFile of ["auth.json", "credentials.json", ".credentials.json", "token.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(join(cbDir, credFile), "utf8")) as unknown;
      if (jsonRecordHasNonEmptyValue(parsed)) return;
    } catch {
      // absent or unreadable
    }
  }
  let activeModelId = "";
  try {
    const parsedSettings = obj(JSON.parse(readFileSync(join(cbDir, "settings.json"), "utf8")) as unknown);
    const settingsEnv = obj(parsedSettings.env);
    if (
      isMeaningfulGatewaySecret(str(settingsEnv.CODEBUDDY_AUTH_TOKEN)) ||
      isMeaningfulGatewaySecret(str(settingsEnv.CODEBUDDY_API_KEY)) ||
      (merged.CODEBUDDY_API_KEY_HELPER_DISABLED !== "1" && str(parsedSettings.apiKeyHelper).trim().length > 0)
    ) {
      return;
    }
    activeModelId = str(parsedSettings.model)
      .trim()
      .replace(/^custom-local:/, "");
  } catch {
    // optional settings.json
  }
  let parsedModels: unknown;
  try {
    parsedModels = JSON.parse(readFileSync(join(cbDir, "models.json"), "utf8")) as unknown;
  } catch {
    return;
  }
  const entries = Array.isArray(parsedModels) ? parsedModels : arr(obj(parsedModels).models);
  if (entries.length === 0) return;

  let fallbackKey: string | null = null;
  for (const rawEntry of entries) {
    const entry = obj(rawEntry);
    const key = str(entry.apiKey).trim() || str(entry.api_key).trim();
    if (!isMeaningfulGatewaySecret(key)) continue;
    const entryId = str(entry.id).trim();
    if (activeModelId && entryId === activeModelId) {
      merged.CODEBUDDY_API_KEY = key;
      return;
    }
    if (!fallbackKey) fallbackKey = key;
  }
  if (fallbackKey) {
    merged.CODEBUDDY_API_KEY = fallbackKey;
  }
}

export function withDefaultAgentEnv(
  config: AcpAgentConfig,
  env: NodeJS.ProcessEnv,
  opts?: { skipCodebuddyModelsHydration?: boolean },
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  if (config.defaultEnv) {
    for (const [key, value] of Object.entries(config.defaultEnv)) {
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  if (config.id === "omp" && !config.custom && merged.OMP_AGENT_DIR?.trim()) {
    // OMP 19 reads Pi's directory variable even for an explicitly selected OMP profile.
    merged.PI_CODING_AGENT_DIR = merged.OMP_AGENT_DIR;
  } else if (config.id === "gemini") {
    hydrateGeminiDotEnv(merged);
  } else if (config.id === "codebuddy" && !opts?.skipCodebuddyModelsHydration) {
    hydrateCodebuddyModelsApiKey(merged);
  }
  return config.id === "agy" ? sanitizeAgyChildEnv(merged) : merged;
}

interface Segment {
  kind: "text" | "reasoning";
  key: string;
  text: string;
}

const ACP_TITLE_SYNC_RETRY_DELAYS_MS = [2_000, 5_000] as const;

function normalizePromptComparisonText(raw: string): string {
  return stripInjectedPromptEnvelopes(raw).replace(/\s+/gu, " ").trim().toLowerCase();
}

function isRawPromptEchoTitle(title: string, firstUserPrompt: string | null): boolean {
  if (!firstUserPrompt) return false;
  const normTitle = title.replace(/\s+/gu, " ").trim().toLowerCase();
  if (!normTitle) return false;
  if (normTitle === firstUserPrompt) return true;
  const withoutEllipsis = normTitle.replace(/(?:\.{3}|…)+$/u, "").trimEnd();
  return withoutEllipsis.length >= 12 && firstUserPrompt.startsWith(withoutEllipsis);
}

interface AcpInitSnapshot {
  agentCapabilities: acp.AgentCapabilities;
  agentVersion: string | null;
  hermesGateway: boolean;
  authMethods: JsonObject[];
  supportsAntigravitySystemPrompt: boolean;
  supportsSystemPrompt: boolean;
  supportsAdditionalDirectories: boolean;
  supportsSessionClose: boolean;
  supportsEmbeddedContext: boolean;
  supportsDevinSessionRename: boolean;
  supportsClineRename: boolean;
  supportsSessionList: boolean;
  supportsGrokSessionMeta: boolean;
  supportsLogout: boolean;
  hasLocalHistory: boolean;
  miniMaxSteer: boolean;
  miniMaxGoal: boolean;
  modelState: JsonObject | null;
}

// Hermes 1.0.2's gateway_server._slash_command resolves the whole native
// registry, while gateway_session_meta advertises only its small editor menu.
// gateway_commands._forward runs /goal via the gateway's slash.exec handler.
// Check the gateway menu too, and never override a declared or disabled entry.
function addHermesGatewayGoal({ commands }: ParsedAcpCommands, raw: unknown[]) {
  const builtins = new Set(commands.filter((cmd) => cmd.source === "agent_builtin").map((cmd) => cmd.name));
  if (!["compress", "steer", "queue"].every((name) => builtins.has(name))) return;
  if (
    raw.some((item) => /^\/*(?:skill:)?goal$/i.test(str(obj(item).name).trim())) ||
    commands.some((cmd) => cmd.aliases?.some((alias) => alias.toLowerCase() === "goal"))
  )
    return;
  commands.push({
    id: "hermes:goal",
    name: "goal",
    description: "Set a standing goal Hermes works on across turns until achieved",
    argumentHint:
      "[text | -- <text> | draft <text> | show | add <criterion> | remove <N|all> | subgoals | gate add <cmd> | pause | resume | clear | status | wait <pid> | unwait]",
    source: "agent_builtin",
    execution: "prompt",
    behavior: "arm_command",
    goalActions: ["status", "pause", "resume", "clear", "stop", "done"],
  });
}

interface AcpCatalogDiscovery {
  models: ModelOption[];
  /** Some CLIs offer plan only in newer versions. Older builds use manual approval. */
  offersPlan?: boolean;
  derivedFamilyEfforts: boolean;
  allEffortsPopulated: boolean;
  hasThoughtLevel: boolean;
  hasFastTier: boolean;
  sessionEfforts: { efforts: string[]; defaultEffort: string | null; supportsFast: boolean } | null;
  canProbeEfforts: boolean;
  tierPlan: string | null;
  offersCompact: boolean;
}

function isScheduledOmpRead(executor: string, origin: TurnOrigin | undefined, mode: PermissionMode): boolean {
  return executor === "omp" && origin === "schedule" && mode === "read-only";
}

class AcpSession implements AgentSession {
  readonly #scheduledOmpRead: boolean;
  readonly executor: ExecutorId;
  readonly #config: AcpAgentConfig;
  readonly #core: SessionCore<Pending>;
  readonly #proc: AgentProcess;
  readonly #conn: acp.ClientConnection;
  readonly #options: StartOptions;
  readonly #binary: string;
  #supportsClineRename = false;
  readonly #launchedPermissionMode: PermissionMode;
  readonly #launchedWithLaunchMode: boolean;
  readonly #ownedTempDir: string | null;
  #sessionId = "";
  #sessionClosed = false;
  #replaying = false;
  #replayHistory: NativeHistoryTurn[] | null = null;
  #replayTurnHasAssistantActivity = false;
  #replayTools = new Map<string, NativeHistoryToolSummary>();
  /** Active text/reasoning segment per session key ("__root__" or subagentId). */
  #segmentsBySession = new Map<string, Segment>();
  #segments = 0;
  #turn = 0;
  #agyTurnFailure: AgentError | null = null;
  #lastNoticeFailure: AgentError | null = null;
  #lastContextUsed: number | null = null;
  #lastContextWindow: number | null = null;
  #turnContextUsed: number | null = null;
  #turnUsageCostUsd: number | null = null;
  #taskFiles?: TaskFiles;
  #grokTasks: GrokTasks | null = null;
  #grokTurnUsage: NormalizedAcpPromptUsage | null = null;
  readonly #env: NodeJS.ProcessEnv;
  #cancelling = false;
  #startedTools = new Set<string>();
  #toolOutput = new Map<string, string>();
  #toolMeta = new Map<
    string,
    {
      title?: string | null;
      kind?: string | null;
      name?: string | null;
      locations?: unknown;
      rawInput?: unknown;
      emittedToolKind?: ToolKind | undefined;
      emittedTitle?: string | undefined;
      emittedInput?: unknown;
      refined?: boolean;
      locationsRefined?: boolean;
    }
  >();
  #childPromptText = new Map<string, string>();
  /** Native ACP subagents keyed by child sessionId or spawning toolCallId. */
  #subagents = new Map<
    string,
    {
      title: string;
      role: string | null;
      model: string | null;
      parentToolCallId: string | null;
      parentSubagentId: string | null;
      active: boolean;
      fromToolCall: boolean;
      asyncToolLaunch: boolean;
      promptEmitted: boolean;
    }
  >();
  /** Maps spawning parentToolCallId → owning session-level subagentId to avoid duplicate tool-call subagents. */
  #toolCallSubagentOwner = new Map<string, string>();
  #pendingSubagentTools = new Map<
    string,
    DetectedSubagentTool & {
      parentSubagentId: string | null;
      result?: { status: "completed" | "failed"; output: string | null };
    }
  >();
  #childSessions = false;
  /** Incremental disk-transcript subagent hydrator for Antigravity (`agy`). */
  readonly #agySubagents: AgySubagentTracker | null;
  readonly #turnTasks = new NativeTaskList(
    () => this.#sessionId,
    (event) => this.#core.emit(event),
  );
  #modes: string[] = [];
  #currentModeId: string | null = null;
  #modeViaConfigOption = false;
  readonly #capabilities: AgentCapabilities;
  #configOptions: acp.SessionConfigOption[] = [];
  #legacyModels: JsonObject = {};
  #defaultModel: string | null = null;
  #defaultEffort: string | null = null;
  #resumeOnEffortChange = false;
  #supportsImages = false;
  #supportsEmbeddedContext = false;
  #supportsSystemPrompt = false;
  #supportsAdditionalDirectories = false;
  #supportsSessionClose = false;
  #supportsDevinSessionRename = false;
  #supportsSessionList = false;
  #supportsLogout = false;
  steer?: (input: TurnInput) => Promise<void>;
  #miniMaxGoal = false;
  #supportsFork = false;
  #lastTitle: string | null = null;
  #receivedLiveTitle = false;
  #syncedNonEchoTitle = false;
  #firstUserPrompt: string | null = null;
  #lastTurnWasCommand = false;
  #completedTitleSyncTurns = 0;
  /** Buffers `session_info_update` titles received before `session/new` resolves or during `session/load` replay. */
  #pendingTitles = new Map<string, string>();
  #titleSyncTimer: ReturnType<typeof setTimeout> | null = null;
  #titleSyncSeq = 0;
  /** Buffers `available_commands_update` frames emitted before `session/new` resolves (e.g. Copilot CLI). */
  #pendingCommands = new Map<string, ParsedAcpCommands>();
  /** Latest confirmed native goal state for this ACP session (Grok Build, CodeBuddy, Devin). */
  #goal: NativeGoal | null | undefined;
  #lastGoalJson: string | undefined;
  /** Buffers goal state emitted prior to `session/new` resolving or during `session/load` replay. */
  #pendingGoals = new Map<string, NativeGoal | null>();
  #updatingGoal = false;
  #goalResumeSeq = 0;
  #hermesGateway = false;
  #discoveredSkills: SkillDiscoveryEntry[] = [];
  #offersCompact: boolean | null = null;
  #compactCommand: string | null = null;
  #compactions = new Map<string, { summary: string; error: string; terminal: boolean }>();
  #compacting: {
    pendingId: string | null;
    completed: boolean;
    tokensBefore: number | null;
    tokensAfter: number | null;
    textParts: string[];
    failure: AgentError | null;
  } | null = null;
  /** Wake command discovery only after a non-empty snapshot for the new session. */
  #commandsListener: ((sessionId: string) => void) | null = null;
  /** First-turn compact instructions + staged skills fallback (and post-compaction reminder) for ACP agents without native config flags. */
  #pendingPromptContext: string | null = null;
  /** True when the session uses native systemPrompt injection (ACP `systemPrompt`, agy `_meta`, grok `_meta.rules`, or CLI `--append-system-prompt`). */
  #usesNativeSystemPrompt = false;
  /** Suppresses premature intermediate `session.mode` / `session.model` notifications pushed while Ramulus is applying a multi-step config sequence (e.g. model + effort). */
  #applyingConfigCount = 0;
  /** Tracks the effective active permission mode for `#onPermission` safety enforcement. */
  #activePermissionMode: PermissionMode;
  readonly #nativeCliSystemPrompt: boolean;

  constructor(
    config: AcpAgentConfig,
    binary: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    ownedTempDir: string | null = null,
    skipCodebuddyModelsHydration = false,
    extraSessionOpts?: { forceLaunchMode?: boolean; grokPluginDir?: string | null; nativeCliSystemPrompt?: boolean },
  ) {
    this.executor = config.id;
    this.#binary = binary;
    this.#activePermissionMode = options.permissionMode;
    // OMP's plan mode requires an ask/propose decision even after a complete answer.
    // Keep scheduled reads non-mutating with a native allowlist and retain real questions.
    this.#scheduledOmpRead = isScheduledOmpRead(config.id, options.turnOrigin, options.permissionMode);
    this.#config = this.#scheduledOmpRead ? { ...config, modes: { ...config.modes, "read-only": "default" } } : config;
    this.#capabilities = acpCapabilities(config);
    this.#options = options;
    this.#ownedTempDir = ownedTempDir;
    this.#nativeCliSystemPrompt = Boolean(extraSessionOpts?.nativeCliSystemPrompt);
    const effectiveLaunchMode =
      resolveEffectiveAcpPermissionMode(config, options.permissionMode) ?? options.permissionMode;
    const rawLaunchSpec = config.launchModes?.[effectiveLaunchMode];
    const applyLaunchSpec =
      rawLaunchSpec && (!rawLaunchSpec.preferLiveOverLaunch || extraSessionOpts?.forceLaunchMode === true)
        ? rawLaunchSpec
        : undefined;
    this.#launchedPermissionMode = effectiveLaunchMode;
    this.#launchedWithLaunchMode = Boolean(applyLaunchSpec);
    const baseEnv = withDefaultAgentEnv(config, env, { skipCodebuddyModelsHydration });
    this.#env = applyLaunchSpec?.env
      ? typeof applyLaunchSpec.env === "function"
        ? applyLaunchSpec.env(baseEnv)
        : { ...baseEnv, ...applyLaunchSpec.env }
      : baseEnv;
    this.#core = new SessionCore<Pending>(config.id, (pending) => {
      if (pending.kind === "permission" || pending.kind === "interaction") pending.resolve(cancelledPermission);
      else pending.resolve({ action: "cancel" });
    });
    const preLaunchArgs = applyLaunchSpec?.preArgs ? [...applyLaunchSpec.preArgs] : [];
    const postLaunchArgs = applyLaunchSpec?.args ? [...applyLaunchSpec.args] : [];
    const baseConfigArgs =
      config.id === "grok"
        ? insertGrokPluginDirArgs(config.args, extraSessionOpts?.grokPluginDir ?? null)
        : [...config.args];
    const cleanWritableRoots = options.writableRoots?.filter((d) => d.trim()) ?? [];
    const writableRootArgs =
      cleanWritableRoots.length > 0
        ? config.id === "omp"
          ? cleanWritableRoots.map((dir) => `--add-dir=${dir}`)
          : config.id === "agy" || config.id === "copilot" || config.id === "codebuddy"
            ? cleanWritableRoots.flatMap((dir) => ["--add-dir", dir])
            : []
        : [];
    const launchArgs = [
      ...preLaunchArgs,
      ...baseConfigArgs,
      ...postLaunchArgs,
      // Copilot can echo a provider/model as current in ACP before its inference engine
      // has selected the provider. Bind an explicit BYOK model at process launch as well.
      ...(!config.custom &&
      config.id === "copilot" &&
      options.model &&
      /^[\w.][\w.-]*\//.test(options.model) &&
      !options.extraArgs?.some((arg) => arg === "--model" || arg.startsWith("--model="))
        ? ["--model", options.model]
        : []),
      ...writableRootArgs,
      ...(options.extraArgs ?? []),
      ...(this.#scheduledOmpRead ? ["--no-tools", "--tools=read,grep,glob,ask"] : []),
    ];
    this.#agySubagents =
      config.id === "agy"
        ? new AgySubagentTracker({
            appDataPath: parseAgyDirArgs(this.#env, launchArgs, options.cwd).appDataPath,
            cwd: options.cwd,
            callbacks: {
              emit: (event) => this.#core.emit(event),
              ensureSubagent: (subagentId, subOpts) =>
                this.#ensureAcpSubagent(subagentId, {
                  ...subOpts,
                  fromToolCall: Boolean(subOpts.parentToolCallId),
                }),
              finishSubagent: (subagentId, status, output, title) =>
                this.#finishAcpSubagent(subagentId, status, output, title),
              isClosing: () => this.#core.closing || this.#proc.hasExited,
            },
          })
        : null;
    this.#proc = new AgentProcess(binary, launchArgs, { cwd: options.cwd, env: this.#env });
    const rawStream = ndJsonStream(
      Writable.toWeb(this.#proc.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.#proc.child.stdout) as ReadableStream<Uint8Array>,
    );
    const processMessage = (message: unknown, controller: TransformStreamDefaultController<unknown>): void => {
      const msg = obj(message);
      if (msg.method === "session/update" && msg.id === undefined) {
        const params = obj(msg.params);
        const upd = obj(params.update);
        const kind = str(upd.sessionUpdate);
        // Fast-drop non-metadata replayed updates during resume before invoking `#onUpdate`.
        if (
          this.#replaying &&
          !this.#replayHistory &&
          kind !== "available_commands_update" &&
          kind !== "session_info_update"
        ) {
          return;
        }
        // Dispatch all `session/update` notifications directly here to avoid @agentclientprotocol/sdk's
        // double 19-branch linear `z.union` Zod parse (`SessionUpdateRouter` + `onNotification`) while
        // preserving strict FIFO order ahead of `session/prompt` responses.
        try {
          this.#onUpdate(params as unknown as acp.SessionNotification);
        } catch (err) {
          console.error("[acp] session/update error:", err);
        }
        return;
      }
      if (msg.method === "mcode/session/goal_update" && msg.id === undefined && this.#miniMaxGoal) {
        const params = obj(msg.params);
        const sid = str(params.sessionId);
        const parsed = parseMiniMaxGoal(params.goal, sid);
        if (sid && parsed !== undefined) this.#recordNativeGoal(sid, parsed);
        return;
      }
      if (
        msg.id === undefined &&
        this.#grokTasks &&
        !this.#core.closing &&
        !this.#replaying &&
        (msg.method === "_x.ai/task_backgrounded" ||
          msg.method === "_x.ai/task_completed" ||
          msg.method === "_x.ai/session_notification" ||
          msg.method === "_x.ai/session/update")
      ) {
        this.#grokTasks.update(obj(msg.params));
      }
      if (msg.method === "_x.ai/session/update" && msg.id === undefined) {
        const params = obj(msg.params);
        const upd = obj(params.update);
        const kind = str(upd.sessionUpdate);
        if (kind === "turn_completed") {
          const normalized = normalizeAcpPromptUsage(upd.usage, this.executor);
          if (normalized) this.#grokTurnUsage = normalized;
        } else if (kind === "goal_updated") {
          const sid = str(params.sessionId) || this.#sessionId;
          if (sid) {
            const parsed = parseGrokGoalUpdate(upd, sid, this.#goal ?? null);
            if (parsed !== undefined) this.#recordNativeGoal(sid, parsed);
          }
        }
        return;
      }
      controller.enqueue(message);
    };
    const filteredReadable = rawStream.readable.pipeThrough(
      new TransformStream({
        transform: (message, controller) => {
          const drain = this.#core.queue.drain;
          if (drain) return drain.then(() => processMessage(message, controller));
          processMessage(message, controller);
        },
      }),
    );
    const stream = { readable: filteredReadable, writable: rawStream.writable };
    const builder = client({ name: "ramulus" })
      .onRequest("session/request_permission", (ctx) => this.#onPermission(ctx.params, ctx.signal))
      .onNotification("session/update", (ctx) => this.#onUpdate(ctx.params))
      .onNotification("elicitation/complete", (ctx) => this.#onElicitationComplete(ctx.params));

    // Register optional ACP elicitation & OpenCode child-session extension handlers.
    const anyBuilder = builder as unknown as {
      onRequest: (
        method: string,
        handler: (ctx: { params: JsonObject; signal: AbortSignal }) => Promise<JsonObject>,
      ) => typeof builder;
      onNotification: (
        method: string,
        parser: (raw: unknown) => JsonObject,
        handler: (ctx: { params: JsonObject }) => void,
      ) => typeof builder;
    };
    try {
      anyBuilder.onRequest("elicitation/create", (ctx) => this.#onElicitation(ctx.params, ctx.signal));
    } catch {
      // SDK version without elicitation/create request registration
    }
    try {
      anyBuilder.onNotification(
        "opencode/session/child_update",
        (raw) => obj(raw),
        (ctx) => this.#onOpenCodeChildUpdate(ctx.params),
      );
    } catch {
      // SDK version without custom extension notification registration
    }

    this.#conn = builder.connect(stream);
    void this.#proc.exited.then((info) =>
      this.#conn.close(new Error(info.error ?? `exit ${info.code ?? info.signal}`)),
    );
    void this.#conn.closed.then(() => {
      this.#clearTitleSync();
      this.#agySubagents?.dispose();
      this.#taskFiles?.dispose();
      this.#core.transportClosed(
        transportLost(config.name, this.#proc.stderrTail(300) || errorMessage(this.#conn.signal.reason)),
      );
      return this.#proc.terminate();
    });
  }

  async #initialize(timeout: number): Promise<AcpInitSnapshot> {
    const name = this.#config.name;
    const clientCaps = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      auth: { terminal: true },
      elicitation: { form: {}, url: {} },
      plan: { items: true, markdown: true },
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
      subagents: {},
      ...(this.executor === "opencode" ? { _meta: { "opencode/child-session-updates": true } } : {}),
      ...(this.executor === "codebuddy" ? { _meta: { "codebuddy.ai": { goalSnapshotReplay: true } } } : {}),
    } as unknown as acp.ClientCapabilities;
    const init = await withTimeout(
      this.#conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: "ramulus", version: "0.0.0" },
      }),
      timeout,
      `${name} initialize`,
    );
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentError("protocol_error", `${name} uses unsupported ACP protocol version ${init.protocolVersion}`);
    }
    const agentCapabilities = init.agentCapabilities ?? {};
    const capsMeta = obj(obj(agentCapabilities)._meta);
    const sessionCapsObj = obj(agentCapabilities.sessionCapabilities);
    this.#childSessions =
      this.executor === "opencode" ||
      Boolean(obj(agentCapabilities).subagents || sessionCapsObj.subagents || capsMeta.cursor);
    const initMeta = obj(obj(init)._meta);
    this.#supportsImages = Boolean(agentCapabilities.promptCapabilities?.image);
    const supportsEmbeddedContext = Boolean(agentCapabilities.promptCapabilities?.embeddedContext);
    const supportsSystemPrompt = Boolean(sessionCapsObj.systemPrompt);
    const supportsAdditionalDirectories = Boolean(sessionCapsObj.additionalDirectories);
    const supportsSessionClose = Boolean(sessionCapsObj.close);
    const agyCaps = obj(capsMeta.antigravity);
    const supportsAntigravitySystemPrompt = obj(agyCaps.systemPrompt).append === true;
    const supportsDevinSessionRename = capsMeta["cognition.ai/sessionRename"] === true;
    const supportsSessionList = Boolean(agentCapabilities.sessionCapabilities?.list);
    const supportsGrokSessionMeta = this.executor === "grok" || initMeta.grokShell === true;
    const supportsLogout = Boolean((agentCapabilities as { auth?: { logout?: unknown } }).auth?.logout);
    const rawModelState = obj(initMeta.modelState);
    const modelState = arr(rawModelState.availableModels).length > 0 ? rawModelState : null;
    const ext = obj(initMeta["minimax-code/extensions"]);
    const methods = this.executor === "minimax-code" && ext.version === 1 ? arr(ext.methods) : [];
    if (methods.includes("mcode/session/steer")) this.steer = this.#steerMiniMax.bind(this);
    this.#miniMaxGoal =
      methods.includes("mcode/session/goal/get") &&
      methods.includes("mcode/session/goal/patch") &&
      methods.includes("mcode/session/goal/clear") &&
      arr(ext.notifications).includes("mcode/session/goal_update");
    const rawAgentVersion = str(obj(init.agentInfo).version).trim();
    this.#supportsClineRename =
      this.executor === "cline" && init.agentInfo?.name === "cline" && isSemverAtLeast(rawAgentVersion, [3, 0, 76]);
    this.#hermesGateway =
      this.executor === "hermes" &&
      init.agentInfo?.name === "hermes-agent" &&
      isSemverAtLeast(rawAgentVersion, [1, 0, 2]);
    const agentVersion = rawAgentVersion ? parseVersion(rawAgentVersion) : null;
    this.#supportsEmbeddedContext = supportsEmbeddedContext;
    this.#supportsSystemPrompt = supportsSystemPrompt;
    this.#supportsAdditionalDirectories = supportsAdditionalDirectories;
    this.#supportsSessionClose = supportsSessionClose;
    this.#supportsDevinSessionRename = supportsDevinSessionRename;
    this.#supportsSessionList = supportsSessionList;
    this.#supportsLogout = supportsLogout;
    this.#supportsFork = Boolean(sessionCapsObj.fork);
    return {
      agentCapabilities,
      agentVersion,
      hermesGateway: this.#hermesGateway,
      hasLocalHistory:
        !this.#config.custom &&
        Boolean(agentCapabilities.loadSession) &&
        ["gemini", "codebuddy", "cline"].includes(this.executor),
      miniMaxSteer: Boolean(this.steer),
      miniMaxGoal: this.#miniMaxGoal,
      // A terminal login and a Vault binding already cover these agents. ACP env_var methods
      // would persist the raw key into the CLI config and cannot be invoked without a secret.
      authMethods:
        !this.#config.custom && ["factory-droid", "minimax-code", "kilo"].includes(this.executor)
          ? []
          : arr(obj(init).authMethods).map(obj),
      supportsAntigravitySystemPrompt,
      supportsSystemPrompt,
      supportsAdditionalDirectories,
      supportsSessionClose,
      supportsEmbeddedContext,
      supportsDevinSessionRename,
      supportsClineRename: this.#supportsClineRename,
      supportsSessionList,
      supportsGrokSessionMeta,
      supportsLogout,
      modelState,
    };
  }

  async #sweepModelsInSession(
    sessionId: string,
    targetModels: readonly string[],
    options: {
      maxBudgetMs: number;
      signal?: AbortSignal;
      onBatch?: (updates: Record<string, ModelEffortOptions>) => void;
    },
  ): Promise<{ results: Record<string, ModelEffortOptions>; complete: boolean }> {
    const modelOption = selectConfig(this.#configOptions, "model");
    const results: Record<string, ModelEffortOptions> = {};
    if (!modelOption) {
      const sessionThought = extractThoughtLevelOptions(this.#configOptions);
      if (sessionThought.efforts.length > 0) {
        for (const id of targetModels) results[id] = sessionThought;
        if (options.onBatch && Object.keys(results).length > 0) options.onBatch({ ...results });
      }
      return { results, complete: true };
    }
    const available = new Set(selectChoices(modelOption).map((c) => c.value));
    const initialEfforts = extractThoughtLevelOptions(this.#configOptions);
    const deadline = Date.now() + options.maxBudgetMs;
    const batch: Record<string, ModelEffortOptions> = {};
    let batchCount = 0;
    let lastFlushAt = Date.now();
    const flushBatch = () => {
      if (batchCount === 0 || !options.onBatch) return;
      const payload = { ...batch };
      for (const k of Object.keys(batch)) delete batch[k];
      batchCount = 0;
      lastFlushAt = Date.now();
      options.onBatch(payload);
    };

    let complete = true;
    for (const modelId of targetModels) {
      if (options.signal?.aborted || Date.now() >= deadline) {
        complete = false;
        break;
      }
      if (!available.has(modelId)) continue;
      if (modelId === modelOption.currentValue) {
        // An earlier iteration may already have moved the session to another model.
        results[modelId] = initialEfforts;
        batch[modelId] = initialEfforts;
        batchCount += 1;
        continue;
      }
      try {
        const remaining = Math.max(800, Math.min(5_000, deadline - Date.now()));
        const res = await withTimeout(
          this.#conn.agent.request("session/set_config_option", {
            sessionId,
            configId: modelOption.id,
            value: modelId,
          }),
          remaining,
          `${this.#config.name} sweep ${modelId}`,
        );
        if (!res.configOptions || selectConfig(res.configOptions, "model")?.currentValue !== modelId) {
          complete = false;
          continue;
        }
        this.#configOptions = res.configOptions;
        const extracted = extractThoughtLevelOptions(this.#configOptions);
        results[modelId] = extracted;
        batch[modelId] = extracted;
        batchCount += 1;
        if (batchCount >= 15 || Date.now() - lastFlushAt >= 1_500) {
          flushBatch();
        }
      } catch {
        // Individual model switch failure shouldn't abort sweeping remaining models.
        complete = false;
      }
    }
    flushBatch();
    return { results, complete };
  }

  async discoverCatalog(
    init: AcpInitSnapshot,
    isolated: boolean,
    model?: string,
    sweepOptions?: { maxBudgetMs: number; maxModels?: number; signal?: AbortSignal },
  ): Promise<AcpCatalogDiscovery> {
    try {
      const caps = init.agentCapabilities;
      const canProbeEfforts = Boolean(isolated || caps.sessionCapabilities?.delete);
      await this.#checkDiscoveryAuth(init);
      if (!model && init.modelState && arr(init.modelState.availableModels).length > 0) {
        const catalog = acpCatalogWithDetails([], init.modelState);
        if (catalog.models.length > 0) {
          return {
            ...catalog,
            allEffortsPopulated: catalog.derivedFamilyEfforts,
            canProbeEfforts,
            tierPlan: null,
            offersCompact: false,
          };
        }
      }
      if (!canProbeEfforts) {
        throw new AgentError(
          "unsupported",
          `This version of ${this.#config.name} cannot delete catalog probe sessions`,
        );
      }
      const result = await withTimeout(
        this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
        this.#config.catalogTimeoutMs ?? 9_000,
        `${this.#config.name} catalog session/new`,
      );
      try {
        this.#configOptions = result.configOptions ?? [];
        this.#legacyModels = obj(obj(result).models);
        const hasModelSelector =
          Boolean(selectConfig(this.#configOptions, "model")) || Array.isArray(this.#legacyModels.availableModels);
        const hasThoughtLevel = Boolean(findThoughtConfig(this.#configOptions));
        if (model && (hasModelSelector || !hasThoughtLevel)) {
          this.#sessionId = result.sessionId;
          await withTimeout(this.#applyModel({ model, effort: null }, false), 5_000, "catalog model selection");
        }
        const catalog = acpCatalogWithDetails(this.#configOptions, this.#legacyModels);
        let models = catalog.models;
        let allEffortsPopulated = catalog.derivedFamilyEfforts;
        let hasFastTier = catalog.hasFastTier;

        // Fast inline single-session sweep for rapid-switching ACP agents (e.g. Kimi, Goose, DSH).
        if (
          !model &&
          sweepOptions &&
          hasModelSelector &&
          hasThoughtLevel &&
          !catalog.derivedFamilyEfforts &&
          models.length > 1
        ) {
          const toSweep = models
            .filter((m) => !m.isDefault && m.efforts.length === 0 && !m.effortsKnown)
            .slice(0, sweepOptions.maxModels ?? models.length)
            .map((m) => m.id);
          if (toSweep.length > 0) {
            const swept = await this.#sweepModelsInSession(result.sessionId, toSweep, {
              maxBudgetMs: sweepOptions.maxBudgetMs,
              ...(sweepOptions.signal ? { signal: sweepOptions.signal } : {}),
            });
            models = models.map((m) => {
              const found = swept.results[m.id];
              if (!found) {
                if (m.isDefault && m.efforts.length === 0) return { ...m, effortsKnown: true };
                return m;
              }
              const supportsFast = m.supportsFast === true || found.supportsFast === true ? true : found.supportsFast;
              if (supportsFast === true) hasFastTier = true;
              return {
                ...m,
                efforts: found.efforts,
                defaultEffort: found.defaultEffort,
                ...(supportsFast !== undefined ? { supportsFast } : {}),
                ...(found.efforts.length === 0 ? { effortsKnown: true } : {}),
              };
            });
            allEffortsPopulated =
              swept.complete && models.every((m) => m.efforts.length > 0 || m.effortsKnown === true);
          } else {
            allEffortsPopulated = true;
          }
        } else if (!model && !hasModelSelector && catalog.sessionEfforts && models.length === 0) {
          // Session-level `thought_level` without an ACP `model` switcher (e.g. Hermes 0.23.x):
          // expose the configured default model with its session efforts pre-populated.
          if (this.#config.sessionOnlyModel || this.#config.custom) {
            const resolved = (await this.#config.resolveSessionModel?.(this.#env).catch(() => null)) ?? {
              id: "default",
              label: this.#config.custom ? this.#config.name : "Default",
            };
            if (catalog.sessionEfforts.supportsFast) hasFastTier = true;
            models = [
              {
                id: resolved.id,
                label: resolved.label,
                efforts: catalog.sessionEfforts.efforts,
                defaultEffort: catalog.sessionEfforts.defaultEffort,
                ...(catalog.sessionEfforts.supportsFast ? { supportsFast: true } : {}),
                isDefault: true,
              },
            ];
            allEffortsPopulated = true;
          }
        }

        const tierName = str(obj(obj(obj(obj(result)._meta).antigravity).tier).name).trim() || null;
        const probeCommands = this.#pendingCommands.get(result.sessionId)?.commands ?? [];
        const offersCompact = Boolean(findCompactSlashCommand(probeCommands));
        const modeOption = selectConfig(this.#configOptions, "mode");
        const offersPlan = Boolean(
          result.modes?.availableModes.some((m) => m.id === "plan") ||
            (modeOption && selectChoices(modeOption).some((m) => m.value === "plan")),
        );
        return {
          ...catalog,
          offersPlan,
          models,
          hasFastTier,
          allEffortsPopulated,
          canProbeEfforts,
          tierPlan: tierName,
          offersCompact,
        };
      } finally {
        await this.#discardDiscoverySession(result.sessionId, caps, isolated);
      }
    } catch (error) {
      throw this.#startError(error, null);
    }
  }

  async prewarmEfforts(
    init: AcpInitSnapshot,
    isolated: boolean,
    targetModels: readonly string[],
    onBatch: (updates: Record<string, ModelEffortOptions>) => void,
    signal?: AbortSignal,
    maxBudgetMs = 6_000,
  ): Promise<{ complete: boolean }> {
    const caps = init.agentCapabilities;
    await this.#checkDiscoveryAuth(init);
    const canProbeEfforts = Boolean(isolated || caps.sessionCapabilities?.delete);
    if (!canProbeEfforts || targetModels.length === 0) return { complete: false };
    const result = await withTimeout(
      this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
      this.#config.catalogTimeoutMs ?? 14_000,
      `${this.#config.name} prewarm session/new`,
    );
    try {
      this.#configOptions = result.configOptions ?? [];
      this.#legacyModels = obj(obj(result).models);
      const { complete } = await this.#sweepModelsInSession(result.sessionId, targetModels, {
        maxBudgetMs,
        ...(signal ? { signal } : {}),
        onBatch,
      });
      return { complete };
    } finally {
      await this.#discardDiscoverySession(result.sessionId, caps, isolated);
    }
  }

  async #discardDiscoverySession(sessionId: string, caps: acp.AgentCapabilities, isolated: boolean): Promise<void> {
    const session = caps.sessionCapabilities;
    const method = session?.delete ? "session/delete" : session?.close ? "session/close" : null;
    if (!method) return;
    if (sessionId === this.#sessionId) this.#sessionClosed = true;
    if (isolated) {
      await withTimeout(this.#conn.agent.request(method, { sessionId }), 800, `discovery ${method}`).catch(() => {});
      return;
    }
    await withTimeout(this.#conn.agent.request(method, { sessionId }), 1_500, `discovery ${method}`);
  }

  async #checkDiscoveryAuth(init: AcpInitSnapshot) {
    if (this.#config.custom || this.executor !== "factory-droid" || !obj(obj(init.agentCapabilities).auth).status)
      return;
    const client = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    const response = await withTimeout(client.request("auth/status", {}), 8_000, "Factory Droid authentication");
    if (response.state === "unauthenticated") throw new AgentError("auth_required", "Factory Droid requires sign-in");
  }

  async discoverCommands(isolated: boolean, signal?: AbortSignal): Promise<SlashCommand[]> {
    let createdSessionId: string | null = null;
    let capabilities: acp.AgentCapabilities | undefined;
    try {
      if (signal?.aborted) return [];
      const init = await this.#initialize(this.#config.catalogTimeoutMs ?? 8_000);
      capabilities = init.agentCapabilities;
      await this.#checkDiscoveryAuth(init);
      if (signal?.aborted) return [];
      if (
        this.#config.requireSafeCommandDiscovery &&
        !isolated &&
        !capabilities.sessionCapabilities?.delete &&
        !capabilities.sessionCapabilities?.close
      ) {
        // Avoid leaking empty native sessions on unisolated Custom ACP agents that support neither delete nor close.
        return [];
      }
      const res = await withTimeout(
        this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
        this.#config.catalogTimeoutMs ?? 12_000,
        `${this.#config.name} commands session/new`,
      );
      createdSessionId = res.sessionId;
      if (!createdSessionId) throw new AgentError("protocol_error", "ACP session/new did not return a sessionId");
      // Copilot sends its snapshot before session/new resolves. An initial empty
      // snapshot may be replaced while extensions load. Do not mix sessions.
      if (
        !this.#pendingCommands.get(createdSessionId)?.commands.length &&
        !signal?.aborted &&
        !this.#conn.signal.aborted
      ) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            this.#conn.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, 2_000);
          timer.unref?.();
          this.#commandsListener = (sessionId) => {
            if (sessionId === createdSessionId) finish();
          };
          signal?.addEventListener("abort", finish, { once: true });
          this.#conn.signal.addEventListener("abort", finish, { once: true });
        });
      }
      if (signal?.aborted) return [];
      const snapshot = this.#pendingCommands.get(createdSessionId);
      if (!snapshot) {
        if (this.#conn.signal.aborted) throw transportLost(this.#config.name, "Command discovery connection closed");
        throw new AgentError("protocol_error", `${this.#config.name} available_commands_update timed out`, true);
      }
      return snapshot.commands;
    } catch (error) {
      if (signal?.aborted) return [];
      throw this.#startError(error, null);
    } finally {
      this.#commandsListener = null;
      this.#pendingCommands.clear();
      if (createdSessionId && capabilities) {
        await this.#discardDiscoverySession(createdSessionId, capabilities, isolated).catch(() => {});
      }
    }
  }

  async probeInitialize(timeout = this.#config.catalogTimeoutMs ?? 12_000): Promise<AcpInitSnapshot> {
    try {
      return await this.#initialize(timeout);
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        // The protocol stream can close before Node drains the launcher's stderr.
        // Join the connection's existing shutdown before classifying startup failures.
        await this.#proc.terminate();
        throw this.#startError(error, null);
      }
      throw error;
    }
  }

  async authenticate(methodId: string): Promise<void> {
    try {
      await this.#initialize(10_000);
      await withTimeout(
        this.#conn.agent.request("authenticate", { methodId }),
        30_000,
        `${this.#config.name} authenticate`,
      );
    } finally {
      await this.close();
    }
  }

  async logoutProtocol(): Promise<void> {
    try {
      await this.#initialize(10_000);
      if (!this.#supportsLogout) {
        throw new AgentError("unsupported", `${this.#config.name} does not support logout over ACP`);
      }
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      await withTimeout(rawAgent.request("logout", {}), 15_000, `${this.#config.name} logout`);
    } finally {
      await this.close();
    }
  }

  async listSessions(cwd: string | null, limit: number, signal?: AbortSignal): Promise<NativeSessionSummary[]> {
    if (signal?.aborted) return [];
    const onAbort = () => {
      void this.close(300).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { agentCapabilities: caps } = await this.#initialize(8_000);
      if (signal?.aborted || !caps.sessionCapabilities?.list) return [];
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      const maxPages = 5;
      const seenCursors = new Set<string>();
      const seenIds = new Set<string>();
      const collected: NativeSessionSummary[] = [];
      const workspace = cwd ? await normalizeCwdKey(cwd) : null;
      let cursor: string | null = null;
      for (let page = 0; page < maxPages && collected.length < limit; page++) {
        if (signal?.aborted) return [];
        const params: JsonObject = {
          ...(cwd ? { cwd } : {}),
          ...(cursor ? { cursor } : {}),
        };
        const res = await withTimeout(
          rawAgent.request("session/list", params),
          10_000,
          `${this.#config.name} session/list`,
        );
        if (signal?.aborted) return [];
        for (const raw of arr(res.sessions)) {
          const item = obj(raw);
          const nativeId = str(item.sessionId);
          if (!nativeId || seenIds.has(nativeId)) continue;
          const dir = str(item.cwd);
          if (workspace && (!dir || (await normalizeCwdKey(dir)) !== workspace)) continue;
          seenIds.add(nativeId);
          const updated = str(item.updatedAt);
          const parsedTs = updated ? Date.parse(updated) : Number.NaN;
          const cleanTitle = sanitizeNativeTitle(redact(str(item.title)));
          collected.push({
            executor: this.executor,
            nativeId,
            title: cleanTitle || `${this.#config.name} ${nativeId.slice(0, 8)}`,
            cwd: str(item.cwd) || null,
            updatedAt: Number.isNaN(parsedTs) ? null : parsedTs,
            turnCount: null,
            preview: cleanTitle || null,
          });
          if (collected.length >= limit) break;
        }
        const nextCursor = str(res.nextCursor).trim() || null;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return collected;
    } catch {
      return [];
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await this.close(500);
    }
  }

  async readHistory(sessionId: string): Promise<NativeHistoryTurn[]> {
    try {
      const { agentCapabilities: caps } = await this.#initialize(8_000);
      if (!caps.loadSession) return [];
      this.#sessionId = sessionId;
      this.#replaying = true;
      this.#replayHistory = [];
      this.#replayTurnHasAssistantActivity = false;
      this.#replayTools.clear();
      await withTimeout(
        this.#conn.agent.request("session/load", { sessionId, cwd: this.#options.cwd, mcpServers: [] }),
        30_000,
        `${this.#config.name} session/load`,
      );
      return this.#replayHistory;
    } catch {
      return [];
    } finally {
      this.#replaying = false;
      this.#replayHistory = null;
      this.#replayTurnHasAssistantActivity = false;
      this.#replayTools.clear();
      await this.close();
    }
  }

  async open(resumeId: string | null, forkFromId?: string | null, forkOnly = false): Promise<void> {
    const name = this.#config.name;
    let initCaps: acp.AgentCapabilities | null = null;
    try {
      const init = await this.#initialize(30_000);
      const { agentCapabilities: caps } = init;
      initCaps = caps;
      // OMP 19.8.14 acknowledges thinking changes but reuses the first prompt's effort
      // on the provider request. Only recycle when the same native session can be restored.
      this.#resumeOnEffortChange =
        !this.#config.custom &&
        this.executor === "omp" &&
        Boolean(caps.loadSession || caps.sessionCapabilities?.resume);
      const lightweightFork = Boolean(forkFromId && forkOnly);
      const mcpServers: acp.McpServer[] =
        lightweightFork || this.#scheduledOmpRead
          ? []
          : buildAcpMcpServers(this.#options.library?.servers ?? [], caps, this.#env, this.#config.name);

      const additionalDirectories =
        init.supportsAdditionalDirectories && this.#options.writableRoots?.length
          ? [...new Set(this.#options.writableRoots.map((d) => d.trim()).filter(Boolean))]
          : [];
      const additionalDirProp = additionalDirectories.length > 0 ? { additionalDirectories } : {};

      // Standard ACP v1 `sessionCapabilities.systemPrompt` takes priority when advertised.
      const usesCliNativeLibrary =
        this.#config.id === "opencode" ||
        (!this.#config.custom && this.#config.id === "kilo") ||
        this.#config.id === "gemini" ||
        this.#config.id === "omp" ||
        this.#config.id === "qoder" ||
        this.#config.id === "codebuddy";
      const stdSystemPromptParts: string[] = [];
      if (!lightweightFork && init.supportsSystemPrompt && this.#options.library && !usesCliNativeLibrary) {
        if (this.#options.library.instructions.trim()) {
          stdSystemPromptParts.push(this.#options.library.instructions.trim());
        }
        // Copilot loads `.github/skills` natively via `--add-dir`; avoid duplicating the manifest.
        if (this.#config.id !== "copilot") {
          const skillsManifest = formatGenericAcpSkillsManifest(
            this.#options.library,
            join(this.#options.library.directory, "skills"),
          );
          if (skillsManifest) stdSystemPromptParts.push(skillsManifest);
        }
      }
      const acpSystemPrompt =
        stdSystemPromptParts.length > 0
          ? { mode: "append", content: [{ type: "text", text: stdSystemPromptParts.join("\n\n") }] }
          : undefined;
      const systemPromptProp = acpSystemPrompt ? { systemPrompt: acpSystemPrompt } : {};

      // Antigravity accepts standing instructions natively on session open/reopen via `_meta.antigravity.systemPrompt.append`.
      // Grok Build accepts standing rules via `_meta.rules` and permission mode via `_meta.yoloMode` / `_meta.autoMode`.
      const agyAppendParts: string[] = [];
      if (
        !lightweightFork &&
        !acpSystemPrompt &&
        this.#config.id === "agy" &&
        init.supportsAntigravitySystemPrompt &&
        this.#options.library
      ) {
        if (this.#options.library.instructions.trim()) agyAppendParts.push(this.#options.library.instructions);
        const skillsManifest = formatGenericAcpSkillsManifest(
          this.#options.library,
          join(this.#options.library.directory, "skills"),
        );
        if (skillsManifest) agyAppendParts.push(skillsManifest);
      }
      const grokMeta: JsonObject = {};
      let grokHasRules = false;
      if (!lightweightFork && this.#config.id === "grok" && init.supportsGrokSessionMeta) {
        if (this.#options.permissionMode === "full") {
          grokMeta.yoloMode = true;
        } else if (this.#options.permissionMode === "auto") {
          grokMeta.yoloMode = false;
          grokMeta.autoMode = true;
        } else {
          grokMeta.yoloMode = false;
          grokMeta.autoMode = false;
        }
        if (!acpSystemPrompt && this.#options.library) {
          const grokRulesParts: string[] = [];
          if (this.#options.library.instructions.trim()) grokRulesParts.push(this.#options.library.instructions.trim());
          const skillsManifest = formatGenericAcpSkillsManifest(
            this.#options.library,
            join(this.#options.library.directory, "skills"),
          );
          if (skillsManifest) grokRulesParts.push(skillsManifest);
          if (grokRulesParts.length > 0) {
            grokMeta.rules = grokRulesParts.join("\n\n");
            grokHasRules = true;
          }
        }
      }
      const sessionMeta =
        agyAppendParts.length > 0
          ? { antigravity: { systemPrompt: { append: agyAppendParts.join("\n\n") } } }
          : Object.keys(grokMeta).length > 0
            ? grokMeta
            : undefined;
      this.#usesNativeSystemPrompt =
        Boolean(acpSystemPrompt) || agyAppendParts.length > 0 || grokHasRules || this.#nativeCliSystemPrompt;
      // Generic ACP agents without native instruction/skill flags receive a compact one-shot context header on turn 1,
      // and again on resumed sessions when mid-conversation Suite/Profile adoption changed (`promptContextRefreshPending`).
      const needsResumedPromptContext = Boolean(
        resumeId && !forkFromId && this.#options.library?.promptContextRefreshPending,
      );
      if (
        !this.#usesNativeSystemPrompt &&
        (!resumeId || needsResumedPromptContext) &&
        !forkFromId &&
        !usesCliNativeLibrary &&
        this.#options.library
      ) {
        if (this.#config.id === "copilot") {
          const instr = this.#options.library.instructions.trim();
          this.#pendingPromptContext = instr ? `<ramulus-library-context>\n${instr}\n</ramulus-library-context>` : null;
        } else {
          this.#pendingPromptContext = buildGenericAcpPromptContext(
            this.#options.library,
            join(this.#options.library.directory, "skills"),
          );
        }
      } else {
        this.#pendingPromptContext = null;
      }
      let modes: acp.SessionModeState | null | undefined;
      let configOptions: acp.SessionConfigOption[] | null | undefined;
      let models: JsonObject = {};
      let responseTitle: string | null = null;
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      if (forkFromId) {
        if (!obj(caps.sessionCapabilities).fork) {
          throw new AgentError("unsupported", `${name} does not support forking sessions over ACP`);
        }
        const result = await withTimeout(
          rawAgent.request("session/fork", {
            sessionId: forkFromId,
            cwd: this.#options.cwd,
            mcpServers,
            ...additionalDirProp,
            ...systemPromptProp,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
          60_000,
          `${name} session/fork`,
        );
        this.#sessionId = str(result.sessionId);
        if (!this.#sessionId) throw new AgentError("protocol_error", `${name} session fork did not return a sessionId`);
        if (this.#sessionId === forkFromId) {
          throw new AgentError("protocol_error", `${name} session fork returned the same native session ID`);
        }
        modes = result.modes as acp.SessionModeState | undefined;
        configOptions = result.configOptions as acp.SessionConfigOption[] | undefined;
        models = obj(result.models);
        responseTitle = str(result.title) || null;
      } else if (resumeId) {
        if (caps.sessionCapabilities?.resume) {
          const result = await withTimeout(
            rawAgent.request("session/resume", {
              sessionId: resumeId,
              cwd: this.#options.cwd,
              mcpServers,
              ...additionalDirProp,
              ...systemPromptProp,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            }),
            60_000,
            `${name} session/resume`,
          );
          modes = result.modes as acp.SessionModeState | undefined;
          configOptions = result.configOptions as acp.SessionConfigOption[] | undefined;
          models = obj(result.models);
          responseTitle = str(result.title) || null;
        } else if (caps.loadSession) {
          // session/load replays history as session/update notifications; the Host already has it.
          this.#replaying = true;
          try {
            const result = await withTimeout(
              rawAgent.request("session/load", {
                sessionId: resumeId,
                cwd: this.#options.cwd,
                mcpServers,
                ...additionalDirProp,
                ...systemPromptProp,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              }),
              60_000,
              `${name} session/load`,
            );
            modes = result.modes as acp.SessionModeState | undefined;
            configOptions = result.configOptions as acp.SessionConfigOption[] | undefined;
            models = obj(result.models);
            responseTitle = str(result.title) || null;
          } finally {
            this.#replaying = false;
          }
        } else {
          throw new AgentError("unsupported", `${name} does not support resuming sessions`);
        }
        this.#sessionId = resumeId;
      } else {
        const result = await withTimeout(
          rawAgent.request("session/new", {
            cwd: this.#options.cwd,
            mcpServers,
            ...additionalDirProp,
            ...systemPromptProp,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
          60_000,
          `${name} session/new`,
        );
        this.#sessionId = str(result.sessionId);
        modes = result.modes as acp.SessionModeState | undefined;
        configOptions = result.configOptions as acp.SessionConfigOption[] | undefined;
        models = obj(result.models);
        responseTitle = str(result.title) || null;
      }
      this.#core.setNativeId(this.#sessionId);
      if (lightweightFork) {
        return;
      }
      if (this.#hermesGateway && this.#sessionId) {
        const home =
          this.#env.HERMES_HOME?.trim() || join(this.#env.HOME || this.#env.USERPROFILE || homedir(), ".hermes");
        this.#taskFiles = new TaskFiles(hermesTasks(home, this.#sessionId), this.#sessionId, (event) =>
          this.#core.emit(event),
        );
        if (resumeId) this.#taskFiles.refresh();
      } else if (this.executor === "kimi" && /^session_[a-zA-Z0-9-]+$/.test(this.#sessionId)) {
        const home =
          this.#env.KIMI_CODE_HOME?.trim() || join(this.#env.HOME || this.#env.USERPROFILE || homedir(), ".kimi-code");
        this.#taskFiles = new TaskFiles(kimiTasks(home, this.#sessionId, this.#options.cwd), this.#sessionId, (event) =>
          this.#core.emit(event),
        );
      }
      if (this.executor === "grok") {
        const sessionId = this.#sessionId;
        this.#grokTasks = new GrokTasks(
          sessionId,
          () => rawAgent.request("_x.ai/task/list", { sessionId }),
          (snapshot) => {
            if (!this.#core.closing && !this.#proc.hasExited && !this.#conn.signal.aborted)
              this.#core.emit({ type: "tasks.updated", ...snapshot });
          },
        );
        if (resumeId) void this.#grokTasks.refresh();
      }
      // Snapshot parent transcript seed ceilings synchronously inside `attachParent()`, then let the
      // historical JSONL seed pass complete asynchronously without blocking applyMode/applyModel/TTFT.
      // `#runPollLoop` and `flushBeforeTurnEnd` already await `#seedPromise` before reading children.
      void this.#agySubagents?.attachParent(this.#sessionId, { seedExisting: Boolean(resumeId || forkFromId) });
      const buffered = this.#pendingCommands.get(this.#sessionId);
      this.#pendingCommands.clear();
      if (buffered) this.#publishCommands(buffered);
      const bufferedTitle = this.#pendingTitles.get(this.#sessionId);
      this.#pendingTitles.clear();
      if (bufferedTitle) {
        this.#emitTitle(bufferedTitle, true);
      } else if (responseTitle) {
        this.#emitTitle(responseTitle, false);
      } else if (resumeId && this.#supportsSessionList) {
        void this.#syncTitleFromSessionList(ACP_TITLE_SYNC_RETRY_DELAYS_MS.length);
      }
      if (this.#pendingGoals.has(this.#sessionId)) {
        const bufferedGoal = this.#pendingGoals.get(this.#sessionId) ?? null;
        this.#pendingGoals.clear();
        this.#publishGoal(bufferedGoal);
      } else {
        this.#pendingGoals.clear();
        if (this.#miniMaxGoal && (resumeId || forkFromId)) {
          // Refresh resumed goals without synthesizing a user turn. A later notification wins.
          void this.#miniMaxGoalAction({ kind: "refresh" }).catch(() => {});
        }
      }
      this.#configOptions = configOptions ?? [];
      this.#legacyModels = models;
      const advertisedModes = (modes?.availableModes ?? []).map((m) => m.id);
      if (advertisedModes.length > 0) {
        this.#modes = advertisedModes;
        this.#currentModeId = modes?.currentModeId ?? null;
        this.#modeViaConfigOption = false;
      } else {
        const modeOption = selectConfig(this.#configOptions, "mode");
        if (modeOption) {
          this.#modes = selectChoices(modeOption).map((choice) => choice.value);
          this.#currentModeId = modeOption.currentValue || null;
          this.#modeViaConfigOption = true;
        } else {
          this.#modes = [];
          this.#currentModeId = modes?.currentModeId ?? null;
          this.#modeViaConfigOption = false;
        }
      }
      this.#defaultModel =
        selectConfig(this.#configOptions, "model")?.currentValue ?? (str(models.currentModelId) || null);
      // Serialize `session/set_mode` and `session/set_config_option` / `session/set_model`:
      // ACP agents that mirror mode in `configOptions` or enforce optimistic session revision
      // locks (e.g. Hermes 0.23.x) reject concurrent session mutations with `revision_conflict`.
      // Suppress premature intermediate `config_option_update` / `current_mode_update` emissions
      // while applying the startup pair (e.g. Grok pushes default `thought_level=high` right
      // after `model` changes, before our `thought_level=low` request completes).
      this.#applyingConfigCount += 1;
      try {
        await this.#applyMode(this.#options.permissionMode, this.#currentModeId);
        await this.#applyModel(this.#options, false);
      } finally {
        this.#applyingConfigCount = Math.max(0, this.#applyingConfigCount - 1);
      }
    } catch (error) {
      if (error instanceof NeedsLaunchModeFallback) {
        if (this.#sessionId && initCaps) {
          if (!resumeId && !forkFromId) {
            await this.#discardDiscoverySession(this.#sessionId, initCaps, true).catch(() => {});
          } else if (initCaps.sessionCapabilities?.close) {
            await withTimeout(
              this.#conn.agent.request("session/close", { sessionId: this.#sessionId }),
              800,
              "session/close",
            ).catch(() => {});
          }
        }
        await this.#proc.terminate(1_000);
        throw error;
      }
      const failure = this.#startError(error, forkFromId ?? resumeId);
      await this.#proc.terminate(1_000);
      if (this.#ownedTempDir) {
        await rm(this.#ownedTempDir, { recursive: true, force: true }).catch(() => {});
      }
      throw failure;
    }
  }

  #startError(error: unknown, resumeId: string | null): AgentError {
    if (error instanceof AgentError) return error;
    const name = this.#config.name;
    if (this.#proc.hasExited || this.#conn.signal.aborted) {
      return transportLost(name, this.#proc.stderrTail(300) || errorMessage(error));
    }
    return buildAcpRequestError(error, {
      executor: this.executor,
      name,
      resumeId,
      ...(this.executor === "agy" ? { startupStderr: this.#proc.stderrTail(2048) } : {}),
      prefix: `${name} failed to start session`,
      fallback: "protocol_error",
    });
  }

  #resolveLiveModeFallback(spec: AcpPermissionLaunchSpec | undefined): string | null {
    const fallback = spec?.liveModeFallback;
    if (!fallback) return null;
    const candidates = typeof fallback === "string" ? [fallback] : fallback;
    return candidates.find((candidate) => this.#modes.includes(candidate)) ?? null;
  }

  #resolveModeTarget(mode: PermissionMode): string | null {
    const spec = this.#config.modes[mode];
    if (spec === undefined) return null;
    const candidates = typeof spec === "string" ? [spec] : spec;
    const matched = candidates.find((candidate) => this.#modes.includes(candidate));
    if (matched !== undefined) return matched;
    if (this.#config.nativeModes?.includes(mode)) return null;
    return candidates[0] ?? null;
  }

  async #applyPermissionConfigOption(mode: PermissionMode): Promise<boolean> {
    const spec = this.#config.permissionConfigOption;
    const rawValue = spec?.values[mode];
    if (!spec || rawValue === undefined) return false;

    if (spec.type === "boolean") {
      if (typeof rawValue !== "boolean") {
        throw new AgentError("unsupported", `${this.#config.name} permission option ${spec.id} requires a boolean`);
      }
      const option = this.#configOptions.find(
        (entry): entry is Extract<acp.SessionConfigOption, { type: "boolean" }> =>
          entry.id === spec.id && entry.type === "boolean",
      );
      if (!option) {
        throw new AgentError("unsupported", `${this.#config.name} does not advertise permission option ${spec.id}`);
      }
      if (option.currentValue === rawValue) return true;
      const result = await this.#conn.agent.request("session/set_config_option", {
        sessionId: this.#sessionId,
        configId: option.id,
        type: "boolean",
        value: rawValue,
      });
      if (
        result.configOptions &&
        !result.configOptions.some(
          (entry) => entry.id === option.id && entry.type === "boolean" && entry.currentValue === rawValue,
        )
      ) {
        throw new AgentError(
          "unsupported",
          `${this.#config.name} did not apply option ${option.name}=${String(rawValue)}`,
        );
      }
      if (result.configOptions) this.#configOptions = result.configOptions;
      return true;
    }

    const option = this.#configOptions.find(
      (entry): entry is SelectConfigOption => entry.id === spec.id && entry.type === "select",
    );
    if (!option) {
      throw new AgentError("unsupported", `${this.#config.name} does not advertise permission option ${spec.id}`);
    }
    const candidates = typeof rawValue === "string" ? [rawValue] : Array.isArray(rawValue) ? rawValue : [];
    const choices = selectChoices(option);
    const target = candidates.find((c) => choices.some((choice) => choice.value === c)) ?? candidates[0];
    if (!target) {
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    await this.#setConfig(option, target, "unsupported");
    return true;
  }

  #modesMatchingWireMode(modeId: string): PermissionMode[] {
    const clean = modeId.trim();
    if (!clean) return [];
    const candidatesOf = (mode: PermissionMode): string[] => {
      const result: string[] = [];
      const spec = this.#config.modes[mode];
      if (typeof spec === "string") result.push(spec);
      else if (Array.isArray(spec)) result.push(...spec);
      const fb = this.#config.launchModes?.[mode]?.liveModeFallback;
      if (typeof fb === "string") result.push(fb);
      else if (Array.isArray(fb)) result.push(...fb);
      return result;
    };
    const primaryOrder: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];
    const primary = primaryOrder.filter((mode) => candidatesOf(mode)[0] === clean);
    if (primary.length > 0) return primary;
    const secondaryOrder: readonly PermissionMode[] = ["ask", "auto", "full", "read-only"];
    return secondaryOrder.filter((mode) => candidatesOf(mode).includes(clean));
  }

  #modesMatchingPermissionConfig(options: acp.SessionConfigOption[]): PermissionMode[] {
    const spec = this.#config.permissionConfigOption;
    if (!spec) return [];
    const option = options.find((entry) => entry.id === spec.id && entry.type === spec.type);
    if (!option) return [];
    const order: readonly PermissionMode[] = ["ask", "auto", "full", "read-only"];
    if (option.type === "boolean") {
      return order.filter((mode) => spec.values[mode] === option.currentValue);
    }
    return order.filter((mode) => {
      const raw = spec.values[mode];
      if (typeof raw === "string") return raw === option.currentValue;
      if (Array.isArray(raw)) return raw.includes(option.currentValue);
      return false;
    });
  }

  #pickResolvedMode(candidates: readonly PermissionMode[]): PermissionMode | null {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0] ?? null;
    if (candidates.includes(this.#launchedPermissionMode)) return this.#launchedPermissionMode;
    for (const preferred of ["ask", "auto", "full", "read-only"] as const) {
      if (candidates.includes(preferred)) return preferred;
    }
    return candidates[0] ?? null;
  }

  #permissionModeFromWireMode(
    modeId: string,
    options: acp.SessionConfigOption[] = this.#configOptions,
  ): PermissionMode | null {
    const wireMatches = this.#modesMatchingWireMode(modeId);
    if (wireMatches.length === 0) return null;
    const configMatches = this.#modesMatchingPermissionConfig(options);
    if (configMatches.length > 0) {
      const intersection = wireMatches.filter((m) => configMatches.includes(m));
      if (intersection.length > 0) return this.#pickResolvedMode(intersection);
    }
    return this.#pickResolvedMode(wireMatches);
  }

  #permissionModeFromConfigOptions(
    options: acp.SessionConfigOption[],
    wireModeId: string | null = this.#currentModeId,
  ): PermissionMode | null {
    const configMatches = this.#modesMatchingPermissionConfig(options);
    const modeOption = selectConfig(options, "mode");
    const effectiveWireMode = modeOption?.currentValue || wireModeId;
    const wireMatches = effectiveWireMode ? this.#modesMatchingWireMode(effectiveWireMode) : [];
    if (configMatches.length > 0 && wireMatches.length > 0) {
      const intersection = wireMatches.filter((m) => configMatches.includes(m));
      if (intersection.length > 0) return this.#pickResolvedMode(intersection);
    }
    if (wireMatches.length === 1 && wireMatches[0] === "read-only") return "read-only";
    if (configMatches.length > 0) return this.#pickResolvedMode(configMatches);
    if (wireMatches.length > 0) return this.#pickResolvedMode(wireMatches);
    return null;
  }

  async #setWireMode(target: string): Promise<void> {
    if (this.#modeViaConfigOption) {
      const modeOption = selectConfig(this.#configOptions, "mode");
      if (!modeOption) {
        throw new AgentError("unsupported", `${this.#config.name} does not offer mode ${target}`);
      }
      await this.#setConfig(modeOption, target, "unsupported");
      this.#currentModeId = target;
      return;
    }
    await this.#conn.agent.request("session/set_mode", { sessionId: this.#sessionId, modeId: target });
    this.#currentModeId = target;
  }

  async #applyMode(mode: PermissionMode, current: string | null): Promise<void> {
    const effective = resolveEffectiveAcpPermissionMode(this.#config, mode);
    if (!effective) throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    const launchSpec = this.#config.launchModes?.[effective];
    const liveFallback = this.#resolveLiveModeFallback(launchSpec);
    if (liveFallback) {
      if (current !== liveFallback) {
        await this.#setWireMode(liveFallback);
      }
      return;
    }
    if (launchSpec?.preferLiveOverLaunch && !this.#launchedWithLaunchMode) {
      throw new NeedsLaunchModeFallback();
    }
    const appliedLaunchSpec = Boolean(
      launchSpec &&
        (this.#launchedPermissionMode === effective ||
          sameLaunchSpec(this.#config.launchModes?.[this.#launchedPermissionMode], launchSpec)),
    );
    const appliedPermissionConfig = await this.#applyPermissionConfigOption(effective);
    const currentWireMode = this.#currentModeId ?? current;
    const target = this.#resolveModeTarget(effective);
    if (target === null) {
      if (appliedPermissionConfig || appliedLaunchSpec) return;
      if (this.#config.nativeModes?.includes(effective) && (mode !== "read-only" || !currentWireMode)) return;
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    if (target === currentWireMode) return;
    if (!this.#modes.includes(target)) {
      // A permission option can govern approvals separately from a planning mode (MiniMax, Cline).
      if (
        appliedLaunchSpec ||
        (appliedPermissionConfig && !(mode === "read-only" && this.#capabilities.readOnlyEnforcement === "plan"))
      )
        return;
      if (mode === "read-only" && this.#capabilities.readOnlyEnforcement === "approval") {
        const askFallback = this.#resolveModeTarget("ask");
        if (askFallback && this.#modes.includes(askFallback)) {
          if (askFallback !== currentWireMode) await this.#setWireMode(askFallback);
          return;
        }
        if (this.#config.nativeModes?.includes("ask") && !currentWireMode) return;
      }
      throw new AgentError("unsupported", `${this.#config.name} does not offer mode ${target}`);
    }
    await this.#setWireMode(target);
  }

  async #missingModelCatalogError(targetModel: string): Promise<AgentError> {
    let stderr = this.#proc.stderrTail(300).trim();
    let classified = stderr ? classifyFailure(stderr, "model_unavailable") : "model_unavailable";
    if (classified === "model_unavailable") {
      // `stdout` and `stderr` are separate OS pipes; yield briefly so a diagnostic
      // written right before the `session/new` response can finish draining.
      await this.#proc.waitForStderr(150);
      stderr = this.#proc.stderrTail(300).trim();
      classified = stderr ? classifyFailure(stderr, "model_unavailable") : "model_unavailable";
    }
    const basePrefix = `${this.#config.name} did not return any available models over ACP (cannot select ${targetModel})`;
    if (stderr) {
      if (classified !== "model_unavailable") {
        return buildAgentError(stderr, {
          code: classified,
          prefix: basePrefix,
          detail: stderr,
        });
      }
      return new AgentError(
        "model_unavailable",
        `${basePrefix}; check network connectivity, authentication, or CLI logs`,
        false,
        { detail: stderr },
      );
    }
    return new AgentError(
      "model_unavailable",
      `${basePrefix}; check network connectivity, authentication, or CLI logs`,
    );
  }

  async #applyModel({ model, effort, fast }: ModelSelection, resetEffort: boolean): Promise<void> {
    const option = selectConfig(this.#configOptions, "model");
    const wireModelChoices = option
      ? selectChoices(option)
      : arr(this.#legacyModels.availableModels).map((m) => ({
          value: str(obj(m).modelId),
          name: str(obj(m).name),
        }));
    const previousModel = option?.currentValue ?? str(this.#legacyModels.currentModelId);
    // A session-only selector has no native model setter. Its synthetic default must never
    // look like a model change or reset the remembered effort on each edit.
    const sessionOnly =
      !option &&
      !Array.isArray(this.#legacyModels.availableModels) &&
      (this.#config.sessionOnlyModel ||
        (this.#config.custom && model === "default" && findThoughtConfig(this.#configOptions)));
    const matchCandidates = [...wireModelChoices.map((c) => c.value), ...(previousModel ? [previousModel] : [])];
    // A native default can itself be one half of a base/thinking pair. Resolve an effort-only
    // edit against that pair without turning the default into a persistent model override.
    let resolvedModel = model && !sessionOnly ? (matchWireModelId(model, matchCandidates) ?? model) : null;
    if (!sessionOnly && !model && this.#defaultModel && (resetEffort || effort || fast !== undefined)) {
      resolvedModel = this.#defaultModel;
      const base = thinkingSiblingBaseId(resolvedModel);
      if (base && effort && canonicalizeEffort(effort) === "off" && wireModelChoices.some((c) => c.value === base)) {
        resolvedModel = base;
      }
    }

    // Map canonical `(model, effort, fast)` onto sibling wire model IDs when the Agent separates
    // thinking (`<base>-thinking`) or Fast tier (`<base>-fast` / `<base>-highspeed`) as sibling models.
    let targetWireModel = resolvedModel;
    let thinkingSiblingHandled = false;
    let fastSiblingHandled = false;
    if (resolvedModel) {
      const thinkingSibling = findThinkingSiblingModelId(wireModelChoices, resolvedModel);
      if (thinkingSibling && effort !== null) {
        const canonical = canonicalizeEffort(splitFastEffortToken(effort).effort);
        if (canonical && canonical !== "auto") {
          targetWireModel = canonical === "off" ? resolvedModel : thinkingSibling;
          thinkingSiblingHandled = canonical !== "off";
        }
      }
      if (!thinkingSiblingHandled) {
        const fastSibling = findFastSiblingModelId(wireModelChoices, resolvedModel);
        if (fastSibling) {
          const sameModelHasDedicatedFast =
            resolvedModel === previousModel && Boolean(findFastConfig(this.#configOptions));
          if (!sameModelHasDedicatedFast) {
            targetWireModel = fast === true ? fastSibling : resolvedModel;
            fastSiblingHandled = true;
          }
        }
      }
    }

    if (targetWireModel) {
      if (option) {
        await this.#setConfig(option, targetWireModel, "model_unavailable");
      } else if (previousModel !== targetWireModel) {
        if (Array.isArray(this.#legacyModels.availableModels)) {
          const ids = arr(this.#legacyModels.availableModels).map((m) => str(obj(m).modelId));
          if (ids.length === 0) {
            throw await this.#missingModelCatalogError(targetWireModel);
          }
          if (!ids.includes(targetWireModel))
            throw new AgentError("model_unavailable", `${this.#config.name} does not offer model ${targetWireModel}`);
          await this.#conn.agent.request("session/set_model", {
            sessionId: this.#sessionId,
            modelId: targetWireModel,
          });
          this.#legacyModels = { ...this.#legacyModels, currentModelId: targetWireModel };
        } else if (!this.#config.sessionOnlyModel) {
          if (this.#config.modelCatalog) {
            throw await this.#missingModelCatalogError(targetWireModel);
          }
          throw new AgentError("model_unavailable", `${this.#config.name} does not support model selection over ACP`);
        }
      }
    }

    const modelSwitched = Boolean(targetWireModel && targetWireModel !== previousModel);
    const thinking = findThoughtConfig(this.#configOptions);
    const extractedThought = thinking ? extractThoughtLevelOptions([thinking]) : null;
    const family = !thinking && option ? (targetWireModel ?? previousModel) : null;
    const variants =
      family && Array.isArray(this.#legacyModels.availableModels)
        ? familyEffortSuffixes(
            family,
            new Set(this.#legacyModels.availableModels.map((m) => str(obj(m).modelId))),
            new Set(wireModelChoices.map((choice) => choice.value)),
          )
        : [];
    if (!resetEffort || modelSwitched) {
      this.#defaultEffort =
        extractedThought?.defaultEffort ??
        variants.find((level) => `${family}-${level}` === this.#legacyModels.currentModelId) ??
        null;
    }

    const thoughtHasFast = Boolean(thinking && thinking.type === "select" && thoughtOptionHasFastVariants(thinking));
    let targetEffort = effort ?? (resetEffort ? this.#defaultEffort : null);
    if (targetEffort === null && thoughtHasFast && fast !== undefined && extractedThought) {
      targetEffort = extractedThought.defaultEffort;
    }

    if (targetEffort !== null) {
      if (!thinking) {
        // Some servers expose only a family selector plus concrete legacy model IDs.
        // Never manufacture a model or apply an inherited effort to an unrelated model.
        const level = clampCanonicalEffort(targetEffort, variants);
        if (family && level) {
          const modelId = `${family}-${level}`;
          if (modelSwitched || modelId !== this.#legacyModels.currentModelId) {
            await this.#conn.agent.request("session/set_model", { sessionId: this.#sessionId, modelId });
            this.#legacyModels = { ...this.#legacyModels, currentModelId: modelId };
          }
        }
      } else if (thinking.type === "boolean") {
        const canonical = canonicalizeEffort(targetEffort);
        if (canonical && canonical !== "auto") {
          await this.#setBooleanConfig(thinking, canonical !== "off", "unsupported");
        }
      } else {
        await this.#setConfig(
          thinking,
          nativeEffortValue(
            thinking,
            targetEffort,
            thoughtHasFast ? (fast ?? (splitFastEffortToken(thinking.currentValue).fast || undefined)) : undefined,
          ),
          "unsupported",
        );
      }
    }

    if (fast !== undefined && !fastSiblingHandled && !thoughtHasFast) {
      const fastBinding = findFastConfig(this.#configOptions);
      if (fastBinding) {
        const targetFastValue = fast ? fastBinding.fastValue : fastBinding.standardValue;
        if (fastBinding.option.type === "boolean") {
          await this.#setBooleanConfig(fastBinding.option, Boolean(targetFastValue), "unsupported");
        } else {
          await this.#setConfig(fastBinding.option, String(targetFastValue), "unsupported");
        }
      }
    }
  }

  async #setBooleanConfig(
    option: BooleanConfigOption,
    value: boolean,
    code: "model_unavailable" | "unsupported",
  ): Promise<void> {
    if (option.currentValue === value) return;
    const result = await this.#conn.agent.request("session/set_config_option", {
      sessionId: this.#sessionId,
      configId: option.id,
      type: "boolean",
      value,
    });
    if (
      !result.configOptions?.some(
        (entry) => entry.id === option.id && entry.type === "boolean" && entry.currentValue === value,
      )
    ) {
      throw new AgentError(code, `${this.#config.name} did not apply option ${option.name}=${String(value)}`);
    }
    this.#configOptions = result.configOptions;
  }

  async #setConfig(
    option: SelectConfigOption,
    value: string,
    code: "model_unavailable" | "unsupported",
  ): Promise<void> {
    if (option.currentValue === value) return;
    const available = selectChoices(option).some((entry) => entry.value === value);
    if (!available) throw new AgentError(code, `${this.#config.name} does not offer option ${option.name}=${value}`);
    const result = await this.#conn.agent.request("session/set_config_option", {
      sessionId: this.#sessionId,
      configId: option.id,
      value,
    });
    if (!result.configOptions?.some((entry) => entry.id === option.id && entry.currentValue === value)) {
      throw new AgentError(code, `${this.#config.name} did not apply option ${option.name}=${value}`);
    }
    this.#configOptions = result.configOptions;
  }

  nativeRef(): NativeRef | null {
    return this.#core.ref;
  }

  events(): AsyncIterable<AgentEvent> {
    return this.#core.queue;
  }

  async listDiscoveredSkills(): Promise<SkillDiscoveryEntry[]> {
    return [...this.#discoveredSkills];
  }

  async #steerMiniMax(input: TurnInput): Promise<void> {
    if (!this.#sessionId || !this.#core.turnActive || this.#cancelling || input.attachments?.length) {
      throw new AgentError("unsupported", "This session cannot steer the current turn with that input");
    }
    const agent = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    const result = await withTimeout(
      agent.request("mcode/session/steer", { sessionId: this.#sessionId, text: formatPromptText(input) }),
      15_000,
      "MiniMax Code steer",
    );
    if (result.mode !== "steered") throw new AgentError("protocol_error", "MiniMax Code did not confirm steering");
  }

  async send(input: TurnInput): Promise<void> {
    if (this.#compacting) throw new AgentError("invalid_request", "Context compaction is still in progress");
    this.#clearTitleSync();
    this.#core.beginTurn();
    this.#cancelling = false;
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    this.#turnContextUsed = null;
    this.#turnUsageCostUsd = null;
    this.#grokTurnUsage = null;
    this.#turn++;
    this.#startedTools.clear();
    this.#toolMeta.clear();
    this.#pendingSubagentTools.clear();
    this.#toolCallSubagentOwner.clear();
    this.#toolOutput.clear();
    this.#childPromptText.clear();
    const turn = this.#turn;
    const blocks: acp.ContentBlock[] = [];
    const fallbackImages: string[] = [];
    const attachments = input.attachments ?? [];
    const images = attachments.filter(isImageAttachment);
    if (images.length) {
      const encoded = this.#supportsImages ? await Promise.all(images.map(readImageBase64)) : [];
      for (const [index, att] of images.entries()) {
        const img = encoded[index];
        if (img) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
        else if (att.filePath) fallbackImages.push(`[Attached image: ${att.filePath}]`);
      }
    }
    const embeddedAttachments = new Set<ResolvedAttachment>();
    if (this.#supportsEmbeddedContext) {
      const fileAttachments = attachments.filter((att) => att.kind === "file" && Boolean(att.filePath));
      if (fileAttachments.length > 0) {
        const encodedFiles = await Promise.all(fileAttachments.map(readEmbeddedTextAttachment));
        for (const [index, att] of fileAttachments.entries()) {
          const embedded = encodedFiles[index];
          if (embedded) {
            blocks.push({ type: "resource", resource: embedded });
            embeddedAttachments.add(att);
          }
        }
      }
    }
    if (this.#cancelling || turn !== this.#turn) {
      this.#core.endTurn("interrupted", null, { undelivered: true });
      return;
    }
    const remainingAttachments =
      embeddedAttachments.size > 0 ? attachments.filter((att) => !embeddedAttachments.has(att)) : input.attachments;
    const baseText = formatPromptText({ text: input.text, mentions: input.mentions });
    const composed = composeTurnText(baseText, remainingAttachments);
    // A leading slash is the native dispatch token, even if the catalog has
    // not arrived yet. Keep pending instructions for the next ordinary prompt.
    const isCommand = /^\/[^\s/]+(?:\s|$)/u.test(baseText);
    this.#lastTurnWasCommand = isCommand;
    if (!isCommand && !this.#firstUserPrompt) {
      const normalized = normalizePromptComparisonText(baseText);
      if (normalized) this.#firstUserPrompt = normalized;
    }
    const pendingContext = isCommand ? null : this.#pendingPromptContext;
    if (!isCommand) this.#pendingPromptContext = null;
    // Place user text ahead of fallback `<ramulus-library-context>` / `<ramulus-env-reminder>` so
    // ACP agents that derive titles from the opening of Turn 1 never surface injected guidance.
    const text = [composed, ...fallbackImages, pendingContext].filter(Boolean).join("\n\n");
    const promptBlocks: acp.ContentBlock[] = text ? [{ type: "text", text }, ...blocks] : blocks;
    if (promptBlocks.length === 0) promptBlocks.push({ type: "text", text: "" });
    const prompt = this.#conn.agent.request("session/prompt", {
      sessionId: this.#sessionId,
      prompt: promptBlocks,
    });
    // ACP has no separate acceptance ack: the prompt request settles when the turn ends.
    prompt.then(
      (result) => void this.#promptSettled(turn, result),
      (error: unknown) => void this.#promptFailed(turn, error),
    );
  }

  async compact(instructions?: string): Promise<void> {
    if (!(this.#offersCompact ?? this.#config.supportsCompactSlash)) {
      throw new AgentError("unsupported", `${this.#config.name} does not support context compaction`);
    }
    if (this.#core.turnActive || this.#compacting) {
      throw new AgentError("invalid_request", "Agent is busy; wait for the current turn or compaction to finish");
    }
    if (!this.#sessionId || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) {
      throw transportLost(this.#config.name, `${this.#config.name} session is closed`);
    }
    const trimmed = instructions?.trim() || null;
    const compactCmd = this.#compactCommand ?? "/compact";
    const commandText = trimmed ? `${compactCmd} ${trimmed}` : compactCmd;
    const state = {
      pendingId: null as string | null,
      completed: false,
      tokensBefore: this.#lastContextUsed,
      tokensAfter: null as number | null,
      textParts: [] as string[],
      failure: null as AgentError | null,
    };
    this.#compacting = state;
    try {
      const result = await withTimeout(
        this.#conn.agent.request("session/prompt", {
          sessionId: this.#sessionId,
          prompt: [{ type: "text", text: commandText }],
        }),
        120_000,
        `${this.#config.name} compact`,
      );
      const stopReason = result.stopReason as string;
      const rawResult = obj(result);
      const text = state.textParts.join("").trim();
      if (state.failure) throw state.failure;
      if (stopReason === "cancelled") {
        throw new AgentError("internal", `${this.#config.name} context compaction was cancelled`);
      }
      if (stopReason === "refusal" || stopReason === "error") {
        const metaError = rawResult.error ?? obj(rawResult._meta).error ?? obj(rawResult._meta).errorMessage;
        throw buildAgentError(metaError ?? (text || `${this.#config.name} failed to compact context`), {
          fallback: "internal",
          defaultMessage: `${this.#config.name} failed to compact context`,
        });
      }
      if (
        !state.completed &&
        text &&
        /nothing to compact|too short|not enough|cannot compact|no messages|no conversation|nothing to summarize/i.test(
          text,
        )
      ) {
        throw new AgentError("invalid_request", text);
      }
      if (!state.completed) {
        // Some slash implementations emit only usage_update. A normal prompt
        // response alone can also be a refusal or a command usage message.
        if (
          state.pendingId ||
          state.tokensAfter === null ||
          state.tokensBefore === null ||
          state.tokensAfter >= state.tokensBefore ||
          stopReason !== "end_turn"
        ) {
          throw new AgentError("protocol_error", `${this.#config.name} did not confirm context compaction`);
        }
        this.#recordCompaction(compactSubagentSummary(text), state.tokensBefore, state.tokensAfter);
      }
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      });
    } finally {
      if (this.#compacting === state) this.#compacting = null;
    }
  }

  #recordNativeGoal(sessionId: string, goal: NativeGoal | null): void {
    if (!this.#sessionId || this.#replaying) {
      this.#pendingGoals.set(sessionId, goal);
      return;
    }
    if (sessionId !== this.#sessionId) return;
    this.#publishGoal(goal);
  }

  #publishGoal(goal: NativeGoal | null): void {
    if (this.#core.closing || !this.#sessionId) return;
    const serialized = JSON.stringify(goal);
    if (this.#lastGoalJson === serialized) return;
    this.#lastGoalJson = serialized;
    this.#goal = goal;
    this.#core.emit({ type: "goal.updated", nativeId: this.#sessionId, goal });
  }

  async #miniMaxGoalAction(action: NativeGoalAction): Promise<NativeGoal | null> {
    if (action.kind === "set") throw new AgentError("unsupported", "Creating a goal does not start an ACP turn");
    const sessionId = this.#sessionId;
    const before = this.#lastGoalJson;
    const request = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    const suffix = action.kind === "refresh" ? "get" : action.kind === "clear" ? "clear" : "patch";
    const params: JsonObject = { sessionId };
    if (action.kind === "pause" || action.kind === "resume")
      params.status = action.kind === "pause" ? "paused" : "active";
    if (action.kind === "edit") params.objective = action.objective;
    if (action.kind === "budget" || action.kind === "edit") {
      if (action.tokenBudget !== undefined) params.tokenBudget = action.tokenBudget;
      if (action.kind === "budget" && action.resume) params.status = "active";
    }
    const result = await withTimeout(
      request.request(`mcode/session/goal/${suffix}`, params),
      12_000,
      "MiniMax Code goal",
    );
    if (
      this.#core.closing ||
      sessionId !== this.#sessionId ||
      (action.kind === "refresh" && this.#lastGoalJson !== before)
    )
      return this.#goal ?? null;
    const goal =
      action.kind === "clear" && typeof result.cleared === "boolean" ? null : parseMiniMaxGoal(result.goal, sessionId);
    if (goal === undefined) throw new AgentError("protocol_error", "MiniMax Code did not confirm the session goal");
    this.#publishGoal(goal);
    return goal;
  }

  async updateGoal(action: NativeGoalAction): Promise<NativeGoal | null> {
    if (this.#miniMaxGoal) return this.#miniMaxGoalAction(action);
    if (!this.#config.supportsGoalState) {
      throw new AgentError("unsupported", `${this.#config.name} does not support native goal controls`);
    }
    if (!this.#sessionId || this.#proc.hasExited || this.#conn.signal.aborted) {
      throw transportLost(this.#config.name, `${this.#config.name} session is closed`);
    }
    const cmdText = acpGoalCommandForAction(this.executor, action);
    if (!cmdText) {
      throw new AgentError("unsupported", `${this.#config.name} does not support this goal action`);
    }
    if (this.#updatingGoal || this.#compacting || (this.#core.turnActive && this.executor !== "codebuddy")) {
      throw new AgentError(
        "invalid_request",
        `Wait for the current ${this.#config.name} turn to finish before updating the goal`,
      );
    }
    if (action.kind === "resume" && !this.#core.turnActive) {
      const nativeTurnId = `acp-goal-${++this.#goalResumeSeq}`;
      const sessionId = this.#sessionId;
      this.#core.beginTurn();
      this.#core.emit({ type: "turn.nativeAnchor", nativeTurnId, goalContinuation: true });
      this.#updatingGoal = true;
      void this.#conn.agent
        .request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: cmdText }],
        })
        .then(
          (result) => {
            const rawMeta = obj(obj(result)._meta);
            if (this.executor === "devin") {
              const parsed = parseDevinGoalMeta(rawMeta, sessionId, this.#goal ?? null);
              if (parsed !== undefined) this.#publishGoal(parsed);
            }
            if (this.#core.turnActive) {
              const stopReason = str(obj(result).stopReason);
              this.#core.endTurn(stopReason === "cancelled" ? "interrupted" : "completed");
            }
          },
          (error) => {
            if (!this.#core.turnActive) return;
            if (this.#proc.hasExited || this.#conn.signal.aborted) {
              this.#core.failTurn(transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error)));
              return;
            }
            this.#core.failTurn(
              buildAcpRequestError(error, {
                executor: this.executor,
                name: this.#config.name,
                activeSessionId: sessionId,
                fallback: "internal",
              }),
            );
          },
        )
        .finally(() => {
          this.#updatingGoal = false;
        });
      return this.#goal ?? null;
    }
    this.#updatingGoal = true;
    try {
      const result = await withTimeout(
        this.#conn.agent.request("session/prompt", {
          sessionId: this.#sessionId,
          prompt: [{ type: "text", text: cmdText }],
        }),
        60_000,
        `${this.#config.name} goal ${action.kind}`,
      );
      const rawMeta = obj(obj(result)._meta);
      if (this.executor === "devin") {
        const parsed = parseDevinGoalMeta(rawMeta, this.#sessionId, this.#goal ?? null);
        if (parsed !== undefined) this.#publishGoal(parsed);
      }
      return this.#goal ?? null;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      });
    } finally {
      this.#updatingGoal = false;
    }
  }

  async #promptSettled(turn: number, result: acp.PromptResponse) {
    if (turn !== this.#turn || this.#core.closing) return;
    const stopReason = result.stopReason as string;
    const fallbackStatus: "completed" | "failed" | "interrupted" =
      stopReason === "cancelled"
        ? "interrupted"
        : stopReason === "refusal" || stopReason === "error"
          ? "failed"
          : "completed";
    if (this.#agySubagents?.hasActiveWork()) {
      await this.#agySubagents.flushBeforeTurnEnd({ stopReason: fallbackStatus });
      if (turn !== this.#turn || this.#core.closing) return;
    }
    this.#closeAllSegments();
    const rawResult = obj(result);
    if (this.executor === "devin" && this.#sessionId) {
      const parsedDevinGoal = parseDevinGoalMeta(obj(rawResult._meta), this.#sessionId, this.#goal ?? null);
      if (parsedDevinGoal !== undefined) this.#publishGoal(parsedDevinGoal);
    }
    const promptUsage =
      normalizeAcpPromptUsage(rawResult.usage ?? obj(rawResult._meta).usage, this.executor) ?? this.#grokTurnUsage;
    this.#grokTurnUsage = null;
    if (promptUsage) {
      const costUsd = promptUsage.costUsd ?? this.#turnUsageCostUsd;
      const contextTokens =
        this.#turnContextUsed !== null && this.#turnContextUsed > 0
          ? this.#turnContextUsed
          : this.#lastContextUsed !== null && this.#lastContextUsed > 0
            ? this.#lastContextUsed
            : null;
      this.#core.emit({
        type: "usage",
        scope: "turn",
        inputTokens: promptUsage.inputTokens,
        outputTokens: promptUsage.outputTokens,
        ...(promptUsage.cacheReadTokens > 0 ? { cacheReadTokens: promptUsage.cacheReadTokens } : {}),
        ...(promptUsage.cacheWriteTokens > 0 ? { cacheWriteTokens: promptUsage.cacheWriteTokens } : {}),
        ...(promptUsage.reasoningTokens > 0 ? { reasoningTokens: promptUsage.reasoningTokens } : {}),
        ...(contextTokens !== null ? { contextTokens } : {}),
        contextWindow: this.#lastContextWindow,
        ...(costUsd !== null ? { costUsd } : {}),
      });
    }
    // These native tool results are scoped to the prompt. Drop unobservable jobs
    // without inferring success if the prompt closes before their final frame.
    this.#turnTasks.clear();
    this.#finalizeActiveToolSubagents(fallbackStatus);
    const agyFailure = this.#agyTurnFailure;
    const noticeFailure = this.#lastNoticeFailure;
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    if (stopReason !== "cancelled" && agyFailure) {
      return this.#core.failTurn(agyFailure);
    }
    const metaError = rawResult.error ?? obj(rawResult._meta).error ?? obj(rawResult._meta).errorMessage;
    switch (stopReason) {
      case "cancelled":
        return this.#core.endTurn("interrupted");
      case "refusal": {
        const refusalPayload = metaError ?? `${this.#config.name} refused to fulfill this request`;
        return this.#core.failTurn(
          buildAgentError(refusalPayload, {
            code: "content_filtered",
            nativeCode: "refusal",
            defaultMessage: `${this.#config.name} refused to fulfill this request`,
          }),
        );
      }
      case "error": {
        if (metaError !== undefined && metaError !== null) {
          return this.#core.failTurn(
            buildAgentError(metaError, {
              fallback: "internal",
              defaultMessage: `${this.#config.name} turn failed`,
              nativeCode: "stopReason:error",
            }),
          );
        }
        if (noticeFailure) {
          return this.#core.failTurn(noticeFailure);
        }
        return this.#core.failTurn(
          new AgentError("internal", `${this.#config.name} turn ended with an error`, true, {
            nativeCode: "stopReason:error",
          }),
        );
      }
      case "max_tokens":
      case "max_turn_requests":
        this.#core.endTurn("completed", stopReason);
        this.#schedulePostTurnTitleSync();
        return;
      default:
        this.#core.endTurn("completed");
        this.#schedulePostTurnTitleSync();
        return;
    }
  }

  #clearTitleSync(): void {
    this.#titleSyncSeq += 1;
    if (this.#titleSyncTimer) {
      clearTimeout(this.#titleSyncTimer);
      this.#titleSyncTimer = null;
    }
  }

  #emitTitle(raw: unknown, isLivePush: boolean): boolean {
    const title = sanitizeNativeTitle(typeof raw === "string" ? raw : null);
    if (!title) return false;
    if (isRawPromptEchoTitle(title, this.#firstUserPrompt)) return false;
    if (isLivePush) {
      this.#receivedLiveTitle = true;
      this.#clearTitleSync();
    } else {
      this.#syncedNonEchoTitle = true;
    }
    if (title !== this.#lastTitle) {
      this.#lastTitle = title;
      this.#core.emit({ type: "session.title", title, source: "native" });
    }
    return true;
  }

  #schedulePostTurnTitleSync(): void {
    if (
      this.#lastTurnWasCommand ||
      this.#completedTitleSyncTurns >= 2 ||
      !this.#supportsSessionList ||
      this.#receivedLiveTitle ||
      this.#syncedNonEchoTitle ||
      this.#core.closing ||
      this.#proc.hasExited
    ) {
      return;
    }
    this.#completedTitleSyncTurns += 1;
    void this.#syncTitleFromSessionList(0);
  }

  async #syncTitleFromSessionList(retryIndex: number): Promise<void> {
    if (
      !this.#supportsSessionList ||
      !this.#sessionId ||
      this.#receivedLiveTitle ||
      this.#syncedNonEchoTitle ||
      this.#core.closing ||
      this.#proc.hasExited
    ) {
      return;
    }
    const seq = ++this.#titleSyncSeq;
    const rawAgent = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    try {
      const res = await withTimeout(
        rawAgent.request("session/list", { cwd: this.#options.cwd }),
        4_000,
        `${this.#config.name} session/list title sync`,
      );
      if (seq !== this.#titleSyncSeq || this.#core.closing || this.#receivedLiveTitle) return;
      let found = arr(res.sessions).find((raw) => str(obj(raw).sessionId) === this.#sessionId);
      if (!found && this.#options.cwd) {
        const fallbackRes = await withTimeout(
          rawAgent.request("session/list", {}),
          4_000,
          `${this.#config.name} session/list title sync fallback`,
        ).catch(() => null);
        if (seq !== this.#titleSyncSeq || this.#core.closing || this.#receivedLiveTitle) return;
        if (fallbackRes) {
          found = arr(fallbackRes.sessions).find((raw) => str(obj(raw).sessionId) === this.#sessionId);
        }
      }
      if (found && this.#emitTitle(obj(found).title, false)) {
        return;
      }
    } catch {
      // Non-fatal: failure listing sessions for title sync must never disturb an active session.
    }
    const nextDelay = ACP_TITLE_SYNC_RETRY_DELAYS_MS[retryIndex];
    if (
      nextDelay !== undefined &&
      seq === this.#titleSyncSeq &&
      !this.#receivedLiveTitle &&
      !this.#syncedNonEchoTitle &&
      !this.#core.closing &&
      !this.#proc.hasExited
    ) {
      this.#titleSyncTimer = setTimeout(() => {
        this.#titleSyncTimer = null;
        if (seq !== this.#titleSyncSeq) return;
        void this.#syncTitleFromSessionList(retryIndex + 1);
      }, nextDelay);
      this.#titleSyncTimer.unref?.();
    }
  }

  async #promptFailed(turn: number, error: unknown) {
    // The connection close path reports transport_lost even if the child is still alive.
    if (turn !== this.#turn || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) return;
    const isCancelled = error instanceof RequestError && error.code === RPC_REQUEST_CANCELLED;
    if (this.#agySubagents?.hasActiveWork()) {
      await this.#agySubagents.flushBeforeTurnEnd({ stopReason: isCancelled ? "interrupted" : "failed" });
      if (turn !== this.#turn || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) return;
    }
    this.#closeAllSegments();
    this.#turnTasks.clear();
    this.#finalizeActiveToolSubagents(isCancelled ? "interrupted" : "failed");
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    if (isCancelled || this.#cancelling) {
      this.#cancelling = false;
      return this.#core.endTurn("interrupted");
    }
    return this.#core.failTurn(
      buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      }),
    );
  }

  async cancel(): Promise<void> {
    if (!this.#core.turnActive) return;
    this.#cancelling = true;
    // Queue the native stop before unblocking the Agent's pending permission handlers.
    const notification = this.#conn.agent.notify("session/cancel", { sessionId: this.#sessionId });
    this.#core.withdrawRequests();
    await notification;
  }

  needsResumeForTurn(origin: TurnOrigin, mode: PermissionMode): boolean {
    return this.#scheduledOmpRead !== isScheduledOmpRead(this.executor, origin, mode);
  }

  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    if (this.#scheduledOmpRead && mode !== "read-only") return false;
    if (!this.#capabilities.permissionModes.includes(mode)) {
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    const effective = resolveEffectiveAcpPermissionMode(this.#config, mode);
    if (!effective) throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    const launchedSpec = this.#config.launchModes?.[this.#launchedPermissionMode];
    const targetLaunchSpec = this.#config.launchModes?.[effective];
    const identicalLaunch = sameLaunchSpec(launchedSpec, targetLaunchSpec);
    if (targetLaunchSpec && this.#launchedPermissionMode !== effective && !identicalLaunch) {
      const canUseLiveFallback = Boolean(
        !this.#launchedWithLaunchMode && this.#resolveLiveModeFallback(targetLaunchSpec),
      );
      if (!canUseLiveFallback) {
        // Applying mode-specific launch arguments/environment requires resuming the session in a fresh process.
        return false;
      }
    }
    if (this.#launchedWithLaunchMode && this.#launchedPermissionMode !== effective && !identicalLaunch) {
      // Leaving a mode-specific launch configuration requires resuming the session in a fresh process.
      return false;
    }
    this.#applyingConfigCount += 1;
    try {
      await this.#applyMode(mode, this.#currentModeId);
      this.#activePermissionMode = mode;
      return true;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "protocol_error",
      });
    } finally {
      this.#applyingConfigCount -= 1;
    }
  }

  async updateSessionEffort(effort: string): Promise<boolean> {
    // A successful ACP write alone does not prove the running prompt reads the new setting.
    // Do not switch models, variants or permission modes during a prompt.
    if (
      !this.#config.liveEffort ||
      !this.#core.turnActive ||
      this.#core.closing ||
      this.#cancelling ||
      this.#compacting ||
      this.#applyingConfigCount
    )
      return false;
    const option = findThoughtConfig(this.#configOptions);
    if (!option || option.type !== "select") return false;
    const target = splitFastEffortToken(effort).effort;
    const fast = splitFastEffortToken(option.currentValue).fast;
    const value = nativeEffortValue(option, target, fast);
    // Match the catalog's handling of empty defaults and graded "enabled" options. The
    // next-turn path can negotiate a fallback, but a live acknowledgement must be exact.
    const resolved = extractThoughtLevelOptions([{ ...option, currentValue: value }]);
    if (splitFastEffortToken(value).fast !== fast || resolved.defaultEffort !== target) return false;
    this.#applyingConfigCount++;
    try {
      await withTimeout(this.#setConfig(option, value, "unsupported"), 4_000, "live reasoning effort");
      return true;
    } finally {
      this.#applyingConfigCount--;
    }
  }

  async configureModel(selection: ModelSelection, previous: ModelSelection): Promise<boolean> {
    const resumeForEffort = this.#resumeOnEffortChange && this.#turn > 0 && selection.effort !== previous.effort;
    if (resumeForEffort && selection.effort) return false;
    if (
      !selection.model &&
      previous.model &&
      !this.#defaultModel &&
      !this.#config.sessionOnlyModel &&
      !(this.#config.custom && previous.model === "default" && findThoughtConfig(this.#configOptions))
    )
      return false;
    this.#applyingConfigCount += 1;
    try {
      await this.#applyModel(selection, true);
      // A reset has to restore the saved default before closing the old process.
      return !resumeForEffort;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "protocol_error",
      });
    } finally {
      this.#applyingConfigCount = Math.max(0, this.#applyingConfigCount - 1);
    }
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean || !this.#sessionId) return false;
    if (this.#supportsClineRename) {
      // Cline 3.0.76 exposes rename via history update. Keep the current binary and account.
      const run = await runCommand(
        this.#binary,
        [
          "history",
          "--json",
          ...(this.#env.CLINE_DIR ? ["--config", this.#env.CLINE_DIR] : []),
          "update",
          `--session-id=${this.#sessionId}`,
          `--title=${clean}`,
        ],
        { env: this.#env, cwd: this.#options.cwd, timeoutMs: 10_000 },
      );
      if (!run.ok || parseLine(run.stdout)?.updated !== true)
        throw new AgentError("protocol_error", "Cline did not confirm the title update");
      this.#lastTitle = clean;
      return true;
    }
    if (!this.#supportsDevinSessionRename) return false;
    const rawAgent = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    try {
      await withTimeout(
        rawAgent.request("_cognition.ai/session/rename", { sessionId: this.#sessionId, title: clean }),
        10_000,
        `${this.#config.name} session rename`,
      );
      this.#lastTitle = clean;
      this.#receivedLiveTitle = true;
      this.#clearTitleSync();
      return true;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted)
        throw transportLost(this.#config.name, errorMessage(error));
      throw new AgentError("protocol_error", `${this.#config.name} rejected session rename: ${errorMessage(error)}`);
    }
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const pending = this.#core.pending.get(requestId);
    if (!pending) throw new AgentError("protocol_error", `No pending request ${requestId}`);
    if (pending.kind === "elicitation") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      if (answer.answers === null) {
        this.#core.pending.delete(requestId);
        pending.resolve({ action: "cancel" });
        return;
      }
      if (pending.mode === "url" || pending.fields.length === 0) {
        const confirmed = answer.answers.confirm?.[0];
        if (confirmed !== "accept" && confirmed !== "decline") {
          throw new AgentError("protocol_error", "This request requires confirmation");
        }
        this.#core.pending.delete(requestId);
        pending.resolve(
          confirmed === "decline"
            ? { action: "decline" }
            : pending.mode === "url"
              ? { action: "accept" }
              : { action: "accept", content: {} },
        );
        return;
      }
      const content = buildElicitationContent(pending.fields, answer.answers);
      this.#core.pending.delete(requestId);
      const hasFieldAnswer = (f: ElicitationFieldMeta) =>
        f.key in content || Boolean(f.otherKey && f.otherKey in content);
      const missingRequired = pending.fields.some((f) => f.required && !hasFieldAnswer(f));
      if (missingRequired) {
        pending.resolve({ action: "decline" });
        return;
      }
      if (Object.keys(content).length > 0 || pending.fields.every((f) => !f.required)) {
        pending.resolve({ action: "accept", content });
        return;
      }
      pending.resolve({ action: "decline" });
      return;
    }
    if (pending.kind === "interaction") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      if (answer.answers === null) {
        this.#core.pending.delete(requestId);
        pending.resolve(cancelledPermission);
        return;
      }
      const picked = answer.answers[pending.questionId]?.[0];
      const chosenId = picked === undefined ? undefined : (pending.labelToOptionId.get(picked) ?? picked);
      if (!chosenId || !pending.optionIds.has(chosenId)) {
        throw new AgentError("protocol_error", `${this.#config.name} requires selecting one offered option`);
      }
      this.#core.pending.delete(requestId);
      pending.resolve({ outcome: { outcome: "selected", optionId: chosenId } });
      return;
    }
    if (answer.kind !== "permission")
      throw new AgentError("protocol_error", "This request requires a permission option");
    if (!pending.optionIds.has(answer.optionId)) {
      throw new AgentError("protocol_error", `${this.#config.name} does not offer option ${answer.optionId}`);
    }
    this.#core.pending.delete(requestId);
    pending.resolve({ outcome: { outcome: "selected", optionId: answer.optionId } });
  }

  async forkSession(ref: NativeRef, opts: { cwd: string }): Promise<NativeRef> {
    const name = this.#config.name;
    if (!this.#supportsFork) {
      throw new AgentError("unsupported", `${name} does not support forking sessions over ACP`);
    }
    if (this.#core.closing || this.#proc.hasExited || this.#conn.signal.aborted) {
      throw transportLost(name, this.#proc.stderrTail(300) || "ACP session is closed");
    }
    try {
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      const forkPayload: JsonObject = {
        sessionId: ref.nativeId,
        cwd: opts.cwd,
        mcpServers: [],
        ...(this.#supportsAdditionalDirectories && this.#options.writableRoots?.length
          ? { additionalDirectories: [...this.#options.writableRoots] }
          : {}),
      };
      const result = await withTimeout(rawAgent.request("session/fork", forkPayload), 60_000, `${name} session/fork`);
      const forkedId = str(result.sessionId);
      if (!forkedId) throw new AgentError("protocol_error", `${name} session fork did not return a sessionId`);
      if (forkedId === ref.nativeId) {
        throw new AgentError("protocol_error", `${name} session fork returned the same native session ID`);
      }
      return { executor: this.executor, nativeId: forkedId };
    } catch (error) {
      throw this.#startError(error, ref.nativeId);
    }
  }

  async close(graceMs = 2_000): Promise<void> {
    this.#clearTitleSync();
    this.#agySubagents?.dispose();
    this.#taskFiles?.dispose();
    const shouldCloseSession =
      this.#supportsSessionClose &&
      Boolean(this.#sessionId) &&
      !this.#sessionClosed &&
      !this.#core.closing &&
      !this.#proc.hasExited &&
      !this.#conn.signal.aborted;
    this.#core.closing = true;
    this.#core.withdrawRequests();
    if (shouldCloseSession) {
      this.#sessionClosed = true;
      await withTimeout(
        this.#conn.agent.request("session/close", { sessionId: this.#sessionId }),
        Math.min(1_500, Math.max(250, graceMs)),
        "session/close",
      ).catch(() => {});
    }
    this.#core.queue.releaseProducer();
    try {
      await this.#proc.terminate(graceMs);
    } finally {
      if (this.#ownedTempDir) {
        await rm(this.#ownedTempDir, { recursive: true, force: true }).catch(() => {});
      }
      this.#core.queue.end();
    }
  }

  // ── Agent → client ──

  #onPermission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (
      (params.sessionId !== this.#sessionId && !this.#subagents.get(params.sessionId)?.active) ||
      !this.#core.turnActive ||
      this.#core.closing ||
      this.#cancelling ||
      signal.aborted
    ) {
      return Promise.resolve(cancelledPermission);
    }
    const subagentId = params.sessionId === this.#sessionId ? null : params.sessionId;
    this.#closeSegment(subagentId);
    const requestId = randomUUID();
    const tool = params.toolCall;
    // Antigravity and the Hermes clarify fallback use permission envelopes for user choices.
    const interaction =
      (this.executor === "agy" && tool.toolCallId?.startsWith("interaction_")) ||
      (this.#hermesGateway &&
        tool.toolCallId?.startsWith("clarify-") &&
        typeof obj(tool.rawInput).question === "string");
    if (interaction && params.options.length > 0) {
      const questionId = tool.toolCallId;
      const optionIds = new Set<string>();
      const labelToOptionId = new Map<string, string>();
      const options = params.options.map((o) => {
        const label = o.name || defaultPermissionOptionLabel(o.kind) || o.optionId;
        optionIds.add(o.optionId);
        if (!labelToOptionId.has(label)) labelToOptionId.set(label, o.optionId);
        return { label, description: null };
      });
      return new Promise((resolve) => {
        const onAbort = () => this.#core.withdraw(requestId);
        this.#core.pending.set(requestId, {
          kind: "interaction",
          questionId,
          optionIds,
          labelToOptionId,
          resolve: (response) => {
            signal.removeEventListener("abort", onAbort);
            resolve(response);
          },
        });
        signal.addEventListener("abort", onAbort, { once: true });
        this.#core.emit({
          type: "question.requested",
          requestId,
          skipPolicy: "request",
          ...(subagentId ? { subagentId } : {}),
          questions: [
            {
              id: questionId,
              header: null,
              prompt: tool.title || "Question",
              options,
              multiSelect: false,
              allowOther: false,
              fieldKind: "choice",
              required: true,
            },
          ],
        });
      });
    }
    const cached = tool.toolCallId ? this.#toolMeta.get(tool.toolCallId) : undefined;
    const raw = tool.rawInput !== undefined && tool.rawInput !== null ? tool.rawInput : cached?.rawInput;
    const title = tool.title || cached?.title || this.#config.name;
    const baseDetail =
      raw === undefined || raw === null ? null : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
    const agyWarning = this.executor === "agy" ? extractAgySecurityWarning(params.options) : null;
    const detail = agyWarning
      ? baseDetail
        ? `Warning: ${agyWarning}\n\n${baseDetail}`
        : `Warning: ${agyWarning}`
      : baseDetail;
    const toolKind = normalizeApprovalToolKind(tool.kind ?? cached?.kind, tool.name ?? cached?.name);
    // Only read/search/fetch prompts can be authorized in read-only mode. Unknown tools,
    // shell commands and edits are not safe to classify as reads from a title or script string.
    const command = extractApprovalCommand(raw);
    if (
      this.#activePermissionMode === "read-only" &&
      (!toolKind || !["read", "search", "fetch"].includes(toolKind) || (typeof raw === "object" && Boolean(command)))
    ) {
      const rejectOpt =
        params.options.find((o) => o.kind === "reject_once") ?? params.options.find((o) => o.kind === "reject_always");
      return Promise.resolve(
        rejectOpt ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } } : cancelledPermission,
      );
    }
    const cwd = extractApprovalCwd(raw) ?? this.#options.cwd ?? null;
    const paths = extractApprovalPaths(tool.locations, tool.content, raw, cached?.locations);
    const baseRiskView = buildApprovalRiskView({
      title,
      detail,
      toolKind,
      command,
      cwd,
      paths,
      rawPayload: raw,
    });
    const riskView = agyWarning
      ? {
          ...baseRiskView,
          riskTier: "high_risk" as const,
          technicalDetail: baseRiskView.technicalDetail
            ? `Warning: ${agyWarning}\n\n${baseRiskView.technicalDetail}`
            : `Warning: ${agyWarning}`,
        }
      : baseRiskView;
    return new Promise((resolve) => {
      const onAbort = () => this.#core.withdraw(requestId);
      this.#core.pending.set(requestId, {
        kind: "permission",
        optionIds: new Set(params.options.map((option) => option.optionId)),
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.#core.emit({
        type: "permission.requested",
        requestId,
        toolCallId: tool.toolCallId || null,
        title,
        detail,
        options: params.options.map((o) => ({
          id: o.optionId,
          label: o.name || defaultPermissionOptionLabel(o.kind),
          kind: o.kind,
        })),
        riskView,
        ...(subagentId ? { subagentId } : {}),
      });
    });
  }

  #onElicitation(params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const reqSessionId = str(params.sessionId);
    const hasRequestScope =
      !reqSessionId && (typeof params.requestId === "string" || typeof params.requestId === "number");
    const sessionMatches =
      Boolean(reqSessionId) && (reqSessionId === this.#sessionId || Boolean(this.#subagents.get(reqSessionId)?.active));
    if (
      !this.#core.turnActive ||
      this.#core.closing ||
      this.#cancelling ||
      signal.aborted ||
      (!sessionMatches && !hasRequestScope) ||
      (params.mode !== "form" && params.mode !== "url")
    )
      return Promise.resolve({ action: "cancel" });
    const subagentId = reqSessionId && reqSessionId !== this.#sessionId ? reqSessionId : null;
    this.#closeSegment(subagentId);
    const requestId = randomUUID();
    const mode = str(params.mode) === "url" ? "url" : "form";
    const elicitationId = str(params.elicitationId) || null;
    const message = str(params.message) || `${this.#config.name} requested input`;
    let fields: Array<ElicitationFieldMeta & { required: boolean }> = [];
    const questions: QuestionSpec[] = [];

    if (mode === "url") {
      questions.push({
        id: "confirm",
        header: null,
        prompt: message,
        options: [
          { label: "accept", description: "Completed in browser" },
          { label: "decline", description: "Cancel" },
        ],
        multiSelect: false,
        allowOther: false,
        fieldKind: "url",
        url: str(params.url) || null,
        required: true,
      });
    } else {
      const schema = obj(params.requestedSchema);
      const requiredKeys = new Set(arr(schema.required).map(str));
      const parsed = parseElicitationForm(schema, {
        header: str(schema.title).trim() || null,
        message,
      });
      fields = parsed.fields.map((field) => ({
        ...field,
        required: requiredKeys.has(field.key),
      }));
      questions.push(...parsed.questions);
      if (questions.length === 0) {
        questions.push({
          id: "confirm",
          header: str(schema.title).trim() || null,
          prompt: message,
          options: [
            { label: "accept", description: null },
            { label: "decline", description: null },
          ],
          multiSelect: false,
          allowOther: false,
          fieldKind: "choice",
          required: true,
        });
      }
    }

    return new Promise((resolve) => {
      const onAbort = () => this.#core.withdraw(requestId);
      this.#core.pending.set(requestId, {
        kind: "elicitation",
        mode,
        elicitationId,
        fields,
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.#core.emit({
        type: "question.requested",
        requestId,
        skipPolicy: "request",
        questions,
        ...(subagentId ? { subagentId } : {}),
      });
    });
  }

  #onElicitationComplete(params: acp.CompleteElicitationNotification): void {
    const elicitationId = str(obj(params).elicitationId);
    if (!elicitationId) return;
    for (const [requestId, pending] of [...this.#core.pending.entries()]) {
      if (pending.kind === "elicitation" && pending.mode === "url" && pending.elicitationId === elicitationId) {
        this.#core.withdraw(requestId);
      }
    }
  }

  #closeSegment(subagentId: string | null = null) {
    const slot = subagentId ?? "__root__";
    const segment = this.#segmentsBySession.get(slot);
    if (!segment) return;
    this.#segmentsBySession.delete(slot);
    const subProp = subagentId ? { subagentId } : {};
    this.#core.emit(
      segment.kind === "text"
        ? { type: "text.done", key: segment.key, text: segment.text, ...subProp }
        : { type: "reasoning.done", key: segment.key, text: segment.text, ...subProp },
    );
  }

  #closeAllSegments() {
    for (const slot of [...this.#segmentsBySession.keys()]) {
      this.#closeSegment(slot === "__root__" ? null : slot);
    }
  }

  #observeSubagentTool(
    callId: string,
    meta: { name: string | null; title: string | null; kind: string | null; rawInput: unknown },
    parentSubagentId: string | null,
    refined: boolean,
  ): boolean {
    if (this.#toolCallSubagentOwner.has(callId) || this.#pendingSubagentTools.get(callId)?.result) return true;
    const existing = this.#subagents.get(callId);
    if (existing && (!existing.fromToolCall || !existing.active || !refined)) return true;
    const detected = detectSubagentToolCall(this.executor, { ...meta, input: meta.rawInput });
    if (!detected) return false;
    const asyncToolLaunch = this.executor === "agy" && !parentSubagentId;
    // Session-aware agents can announce a real child after its launch tool.
    // Keep the tool visible while waiting for an identity or actual child traffic.
    if (this.#childSessions && !asyncToolLaunch && !existing) {
      this.#pendingSubagentTools.set(callId, { ...detected, parentSubagentId });
    } else {
      this.#ensureAcpSubagent(callId, {
        ...detected,
        parentToolCallId: callId,
        parentSubagentId,
        fromToolCall: true,
        asyncToolLaunch,
      });
      if (asyncToolLaunch) this.#agySubagents?.registerSpawn({ ...detected, subagentId: callId, callId });
    }
    return true;
  }

  #materializeToolChild(callId: string) {
    const pending = this.#pendingSubagentTools.get(callId);
    if (!pending) return;
    this.#pendingSubagentTools.delete(callId);
    this.#ensureAcpSubagent(callId, { ...pending, parentToolCallId: callId, fromToolCall: true });
  }

  #finalizeActiveToolSubagents(status: "completed" | "failed" | "interrupted") {
    for (const [callId, pending] of this.#pendingSubagentTools) {
      this.#materializeToolChild(callId);
      if (pending.result) this.#finishAcpSubagent(callId, pending.result.status, pending.result.output);
    }
    for (const [subId, entry] of this.#subagents.entries()) {
      if (!entry.active) continue;
      // Keep bound AGY background subagents running past a normally completed parent turn so
      // ongoing transcript activity continues streaming until the child itself finishes or session closes.
      if (entry.asyncToolLaunch && status === "completed" && this.#agySubagents?.isBound(subId)) {
        continue;
      }
      entry.active = false;
      this.#core.emit({ type: "subagent.done", subagentId: subId, status, summary: null });
    }
  }

  #ensureAcpSubagent(
    subId: string,
    opts: {
      title?: string | null;
      role?: string | null;
      prompt?: string | null;
      model?: string | null;
      parentToolCallId?: string | null;
      parentSubagentId?: string | null;
      fromToolCall: boolean;
      background?: boolean;
      asyncToolLaunch?: boolean;
      metadataOnly?: boolean;
    },
  ) {
    if (!subId || subId === this.#sessionId) return;
    const existing = this.#subagents.get(subId);
    const callId = opts.parentToolCallId;
    if (callId && !opts.fromToolCall) {
      this.#toolCallSubagentOwner.set(callId, subId);
      const pending = this.#pendingSubagentTools.get(callId);
      if (pending) {
        this.#pendingSubagentTools.delete(callId);
        opts = {
          ...opts,
          title: opts.title || pending.title,
          role: opts.role ?? pending.role,
          prompt: opts.prompt ?? pending.prompt,
          model: opts.model ?? pending.model,
          parentSubagentId: opts.parentSubagentId ?? pending.parentSubagentId,
          background: opts.background ?? pending.background,
        };
      }
      // A child may have streamed under the call ID before it acquired a
      // session. Close its segment before the Host rekeys the live card.
      if (callId !== subId && this.#subagents.get(callId)?.fromToolCall) {
        this.#closeSegment(callId);
        this.#childPromptText.delete(callId);
        this.#subagents.delete(callId);
      }
    }
    if (existing && opts.metadataOnly) {
      const title = opts.title?.trim();
      if (title) existing.title = title;
      if (opts.role) existing.role = opts.role;
      if (title || opts.role)
        this.#core.emit({
          type: "subagent.updated",
          subagentId: subId,
          ...(title ? { title } : {}),
          ...(opts.role ? { role: opts.role } : {}),
        });
      return;
    }
    const nextTitle = opts.title?.trim() || existing?.title || opts.role?.trim() || "Subagent";
    const nextRole = opts.role ?? existing?.role ?? null;
    const nextModel = opts.model ?? existing?.model ?? null;
    const nextParentToolCallId = opts.parentToolCallId ?? existing?.parentToolCallId ?? null;
    const nextParentSubId = opts.parentSubagentId ?? existing?.parentSubagentId ?? null;
    if (!existing) {
      this.#subagents.set(subId, {
        title: nextTitle,
        role: nextRole,
        model: nextModel,
        parentToolCallId: nextParentToolCallId,
        parentSubagentId: nextParentSubId,
        active: true,
        fromToolCall: opts.fromToolCall,
        asyncToolLaunch: Boolean(opts.asyncToolLaunch),
        promptEmitted: Boolean(opts.prompt?.trim()),
      });
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: nextParentToolCallId,
        ...(nextParentSubId && nextParentSubId !== subId ? { parentSubagentId: nextParentSubId } : {}),
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(opts.background ? { background: true } : {}),
      });
      return;
    }
    const reopened = !existing.active;
    const enriched =
      (Boolean(opts.prompt?.trim()) && !existing.promptEmitted) ||
      (!existing.parentToolCallId && Boolean(nextParentToolCallId));
    existing.title = nextTitle;
    existing.role = nextRole;
    existing.model = nextModel;
    existing.parentToolCallId = nextParentToolCallId;
    if (!opts.fromToolCall) existing.fromToolCall = false;
    if (opts.asyncToolLaunch) existing.asyncToolLaunch = true;
    if (opts.prompt?.trim()) existing.promptEmitted = true;
    existing.active = true;
    if (reopened || enriched) {
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: nextParentToolCallId,
        ...(nextParentSubId && nextParentSubId !== subId ? { parentSubagentId: nextParentSubId } : {}),
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(opts.background ? { background: true } : {}),
      });
    } else if (opts.title || opts.role || opts.model) {
      this.#core.emit({
        type: "subagent.updated",
        subagentId: subId,
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        status: "running",
      });
    }
  }

  #finishAcpSubagent(
    subId: string,
    status: "completed" | "failed" | "interrupted",
    rawOutput: string | null,
    title?: string | null,
  ) {
    this.#closeSegment(subId);
    this.#childPromptText.delete(subId);
    const existing = this.#subagents.get(subId);
    if (!existing) {
      // Direct completion notification without a prior start announcement.
      this.#subagents.set(subId, {
        title: title?.trim() || "Subagent",
        role: null,
        model: null,
        parentToolCallId: null,
        parentSubagentId: null,
        active: false,
        fromToolCall: false,
        asyncToolLaunch: false,
        promptEmitted: false,
      });
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: null,
        title: title?.trim() || "Subagent",
      });
    } else {
      if (!existing.active) return;
      existing.active = false;
    }
    this.#core.emit({
      type: "subagent.done",
      subagentId: subId,
      status,
      summary: compactSubagentSummary(rawOutput),
      ...(title ? { title } : {}),
      ...(rawOutput ? { output: rawOutput } : {}),
    });
  }

  #onOpenCodeChildUpdate(params: JsonObject) {
    const rootId = str(params.rootSessionId);
    if (rootId && this.#sessionId && rootId !== this.#sessionId) return;
    const childId = str(params.childSessionId) || str(params.sessionId);
    if (!childId || childId === this.#sessionId) return;
    const parentSid = str(params.parentSessionId);
    const parentSubId = parentSid && parentSid !== this.#sessionId ? parentSid : null;
    const title = str(params.title) || null;
    const status = str(params.status).toLowerCase();
    if (status === "completed" || status === "idle" || status === "done") {
      this.#finishAcpSubagent(childId, "completed", str(params.summary) || null, title);
    } else if (status === "failed" || status === "error") {
      this.#finishAcpSubagent(childId, "failed", str(params.summary) || str(params.error) || null, title);
    } else if (status === "cancelled" || status === "aborted" || status === "interrupted") {
      this.#finishAcpSubagent(childId, "interrupted", str(params.summary) || null, title);
    } else {
      this.#ensureAcpSubagent(childId, {
        title,
        parentSubagentId: parentSubId,
        fromToolCall: false,
      });
    }
  }

  #chunk(
    kind: "text" | "reasoning",
    content: unknown,
    messageId: string | null | undefined,
    subagentId: string | null = null,
  ) {
    const text = extractAcpContentText(content);
    if (!text) return;
    const slot = subagentId ?? "__root__";
    const key = messageId ? `${subagentId ?? "root"}:${messageId}:${kind}` : null;
    let segment = this.#segmentsBySession.get(slot);
    if (!segment || segment.kind !== kind || (key && segment.key !== key)) {
      this.#closeSegment(subagentId);
      segment = { kind, key: key ?? `${this.#turn}:${slot}:${kind}:${++this.#segments}`, text: "" };
      this.#segmentsBySession.set(slot, segment);
    }
    segment.text += text;
    const subProp = subagentId ? { subagentId } : {};
    this.#core.emit(
      kind === "text"
        ? { type: "text.delta", key: segment.key, delta: text, ...subProp }
        : { type: "reasoning.delta", key: segment.key, delta: text, ...subProp },
    );
  }

  #publishCommands({ commands, discoveredSkills }: ParsedAcpCommands) {
    this.#discoveredSkills = discoveredSkills;
    const compactCmd = findCompactSlashCommand(commands);
    this.#offersCompact = Boolean(compactCmd);
    this.#compactCommand = compactCmd ? compactCmd.invokeText || `/${compactCmd.name}` : null;
    this.#core.emit({ type: "commands.updated", commands });
  }

  #recordCompaction(summary: string | null, tokensBefore: number | null, tokensAfter: number | null) {
    if (tokensAfter !== null) {
      this.#lastContextUsed = tokensAfter;
      if (this.#core.turnActive) this.#turnContextUsed = tokensAfter;
    }
    if (
      !this.#pendingPromptContext &&
      !this.#usesNativeSystemPrompt &&
      this.executor !== "opencode" &&
      (this.#config.custom || this.executor !== "kilo") &&
      this.executor !== "gemini" &&
      this.executor !== "omp" &&
      this.executor !== "qoder" &&
      this.executor !== "codebuddy" &&
      this.#options.library
    ) {
      this.#pendingPromptContext = buildGenericAcpCompactionReminder(
        this.#options.library,
        join(this.#options.library.directory, "skills"),
      );
    }
    this.#core.emit({ type: "context.compacted", summary, tokensBefore, tokensAfter });
  }

  #onCompaction(update: JsonObject) {
    const id = str(update.compactionId);
    const active = this.#compacting;
    const before = num(update.tokensBefore) ?? active?.tokensBefore ?? null;
    const after = num(update.tokensAfter) ?? active?.tokensAfter ?? null;
    if (!id) {
      // Some agents report a single token boundary without the ACP lifecycle.
      if (
        update.sessionUpdate !== "compaction_update" ||
        update.status != null ||
        before === null ||
        after === null ||
        before <= after ||
        after < 0 ||
        num(update.tokensBefore) === null ||
        num(update.tokensAfter) === null
      )
        return;
      if (active) active.completed = true;
      this.#recordCompaction(extractAcpContentText(update.summary) || null, before, after);
      return;
    }
    const entry = this.#compactions.get(id) ?? { summary: "", error: "", terminal: false };
    if (entry.terminal) return;
    this.#compactions.set(id, entry);
    // Keep recent IDs for duplicate suppression, without retaining summaries forever.
    if (this.#compactions.size > 64) {
      const oldest = this.#compactions.keys().next().value;
      if (oldest !== undefined) this.#compactions.delete(oldest);
    }
    if (active && !active.pendingId) active.pendingId = id;
    if (update.sessionUpdate === "compaction_summary_chunk") {
      entry.summary += extractAcpContentText(update.content);
      return;
    }
    if ("summary" in update) entry.summary = extractAcpContentText(update.summary);
    if ("error" in update) entry.error = str(update.error);
    const status = str(update.status);
    if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
    entry.terminal = true;
    const manual = active?.pendingId === id ? active : null;
    if (status === "completed") {
      if (manual) manual.completed = true;
      this.#recordCompaction(entry.summary || null, before, after);
    } else if (manual) {
      manual.failure = new AgentError("internal", entry.error || `${this.#config.name} context compaction ${status}`);
    }
    entry.summary = "";
    entry.error = "";
  }

  #onUpdate(params: acp.SessionNotification) {
    const rawUpdate = obj(params.update);
    const updateKind = str(rawUpdate.sessionUpdate);
    // Handle `available_commands_update` before checking `#sessionId` because some ACP servers
    // (verified on Copilot CLI) push initial commands prior to resolving `session/new`.
    if (updateKind === "available_commands_update") {
      if (!params.sessionId || !Array.isArray(rawUpdate.availableCommands)) return;
      if (this.#sessionId && params.sessionId !== this.#sessionId) return;
      const child = obj(obj(rawUpdate._meta)["opencode/child-session"] ?? obj(params._meta)["opencode/child-session"]);
      if (str(child.id) && child.id !== params.sessionId) return;
      const parsed = parseAcpCommandsWithSkills(this.executor, rawUpdate.availableCommands);
      if (this.#hermesGateway) addHermesGatewayGoal(parsed, rawUpdate.availableCommands);
      if (!this.#sessionId) {
        this.#pendingCommands.set(params.sessionId, parsed);
        if (parsed.commands.length) this.#commandsListener?.(params.sessionId);
        return;
      }
      this.#publishCommands(parsed);
      return;
    }

    // Handle `session_info_update` before `#sessionId` and `#replaying` guards so titles and
    // native goal updates emitted prior to `session/new` settling or during `session/load` replay
    // are captured rather than dropped.
    if (updateKind === "session_info_update") {
      const updateMetaEarly = obj(rawUpdate._meta);
      const notifMetaEarly = obj((params as { _meta?: unknown })._meta);
      if (this.#config.supportsGoalState && params.sessionId) {
        const mergedGoalMeta = { ...notifMetaEarly, ...updateMetaEarly };
        const parsedGoal =
          this.executor === "codebuddy"
            ? parseCodeBuddyGoalMeta(mergedGoalMeta, params.sessionId, this.#goal ?? null)
            : this.executor === "devin"
              ? parseDevinGoalMeta(mergedGoalMeta, params.sessionId, this.#goal ?? null)
              : undefined;
        if (parsedGoal !== undefined) {
          this.#recordNativeGoal(params.sessionId, parsedGoal);
        }
      }
      const cleanTitle = typeof rawUpdate.title === "string" ? sanitizeNativeTitle(rawUpdate.title) : null;
      if (!cleanTitle) return;
      const openCodeChildEarly = obj(
        updateMetaEarly["opencode/child-session"] ?? notifMetaEarly["opencode/child-session"],
      );
      const openCodeChildIdEarly = str(openCodeChildEarly.id);
      if (openCodeChildIdEarly && openCodeChildIdEarly !== this.#sessionId) {
        if (!this.#sessionId || (params.sessionId !== this.#sessionId && !this.#subagents.has(params.sessionId)))
          return;
        this.#ensureAcpSubagent(openCodeChildIdEarly, {
          title: cleanTitle,
          metadataOnly: true,
          fromToolCall: false,
        });
        return;
      }
      if (this.#sessionId && params.sessionId !== this.#sessionId && this.#subagents.has(params.sessionId)) {
        this.#ensureAcpSubagent(params.sessionId, {
          title: cleanTitle,
          metadataOnly: true,
          fromToolCall: false,
        });
        return;
      }
      if (!this.#sessionId || this.#replaying) {
        this.#pendingTitles.set(params.sessionId, cleanTitle);
        return;
      }
      if (params.sessionId === this.#sessionId) {
        this.#emitTitle(cleanTitle, true);
      }
      return;
    }

    const isRootSession = params.sessionId === this.#sessionId;
    const isKnownChildSession = !isRootSession && this.#subagents.has(params.sessionId);
    if (!isRootSession && !isKnownChildSession) return;

    if (this.#replaying) {
      if (this.#replayHistory && isRootSession) {
        const u = obj(params.update);
        const kind = str(u.sessionUpdate);
        if (kind === "user_message_chunk") {
          const text = extractAcpContentText(u.content);
          if (text) {
            const last = this.#replayHistory.at(-1);
            if (!last || this.#replayTurnHasAssistantActivity || last.assistantText.length > 0) {
              this.#replayHistory.push({ userText: text, assistantText: "", status: "completed", timestamp: null });
              this.#replayTurnHasAssistantActivity = false;
              this.#replayTools.clear();
            } else {
              last.userText += text;
            }
          }
        } else if (kind === "agent_message_chunk") {
          this.#replayTurnHasAssistantActivity = true;
          const text = extractAcpContentText(u.content);
          const last = this.#replayHistory.at(-1);
          if (text && last) last.assistantText += text;
        } else if (kind === "agent_thought_chunk") {
          this.#replayTurnHasAssistantActivity = true;
          const text = extractAcpContentText(u.content);
          const last = this.#replayHistory.at(-1);
          if (text && last) last.reasoningText = (last.reasoningText ?? "") + text;
        } else if (kind === "tool_call" || kind === "tool_call_update") {
          this.#replayTurnHasAssistantActivity = true;
          const last = this.#replayHistory.at(-1);
          const callId = str(u.toolCallId);
          if (last && callId) {
            let entry = this.#replayTools.get(callId);
            const rawTitle = str(u.title) || str(u.name);
            const rawKind = str(u.kind) || null;
            const resolvedKind = classifyAcpToolKind({
              kind: rawKind,
              title: rawTitle || entry?.title || null,
              name: str(u.name) || null,
              rawInput: u.rawInput,
            });
            const rawStatus = str(u.status);
            const mappedStatus: NativeHistoryToolSummary["status"] =
              rawStatus === "completed" || rawStatus === "failed" ? rawStatus : (entry?.status ?? "unknown");
            if (!entry) {
              entry = {
                toolKind: resolvedKind,
                title: rawTitle || "Tool",
                status: mappedStatus,
                files: [],
              };
              this.#replayTools.set(callId, entry);
              if (!last.tools) last.tools = [];
              last.tools.push(entry);
            } else {
              if (rawKind || rawTitle || u.rawInput !== undefined) {
                entry.toolKind = resolvedKind;
              }
              if (rawTitle) entry.title = rawTitle;
              if (rawStatus === "completed" || rawStatus === "failed") {
                entry.status = rawStatus;
              }
            }
            const locFiles = locationsOf(u.locations, this.#options.cwd).map((l) => l.path);
            const diffFiles = diffsOf(u.content, this.#options.cwd).map((d) => d.path);
            for (const filePath of [...locFiles, ...diffFiles]) {
              if (filePath && !entry.files.includes(filePath)) entry.files.push(filePath);
            }
            const outText = extractAcpToolContentText(u.content) || extractAcpRawOutput(u.rawOutput, 400);
            if (outText) {
              const trimmedOut = outText.trim();
              if (trimmedOut) {
                entry.outputPreview = trimmedOut.length > 400 ? `${trimmedOut.slice(0, 399)}…` : trimmedOut;
              }
            }
          }
        }
      }
      return;
    }

    // Resolve subagent routing: child sessionId, OpenCode `_meta["opencode/child-session"]`, or parentToolCallId metadata.
    let routeSubagentId: string | null = isKnownChildSession ? params.sessionId : null;
    const updateMeta = obj(rawUpdate._meta);
    const notifMeta = obj((params as { _meta?: unknown })._meta);
    const openCodeChild = obj(updateMeta["opencode/child-session"] ?? notifMeta["opencode/child-session"]);
    const openCodeChildId = str(openCodeChild.id);
    if (openCodeChildId && openCodeChildId !== this.#sessionId) {
      const parentSid = str(openCodeChild.parentID);
      this.#ensureAcpSubagent(openCodeChildId, {
        title: str(openCodeChild.title) || null,
        parentSubagentId: parentSid && parentSid !== this.#sessionId ? parentSid : null,
        fromToolCall: false,
      });
      routeSubagentId = openCodeChildId;
    } else if (
      !routeSubagentId &&
      updateKind !== "subagent_update" &&
      updateKind !== "subagent_spawned" &&
      updateKind !== "subagent_state_update"
    ) {
      const explicitSub =
        str(rawUpdate.parentToolCallId) ||
        str(rawUpdate.parent_tool_call_id) ||
        str(updateMeta.parentToolCallId) ||
        str(updateMeta.parent_tool_call_id) ||
        str(updateMeta.subagent_session_id) ||
        str(notifMeta.subagent_session_id) ||
        str(rawUpdate.subagentId);
      if (explicitSub && explicitSub !== this.#sessionId) {
        const tool = this.#toolMeta.get(explicitSub);
        const owner = this.#toolCallSubagentOwner.get(explicitSub);
        if (owner) {
          routeSubagentId = owner;
        } else if (!tool || !isNonSpawnToolName(tool.name, tool.title)) {
          this.#materializeToolChild(explicitSub);
          if (!this.#subagents.has(explicitSub)) {
            this.#ensureAcpSubagent(explicitSub, {
              title: tool?.title || tool?.name || "Subagent",
              parentToolCallId: tool ? explicitSub : null,
              fromToolCall: Boolean(tool),
            });
          }
          routeSubagentId = explicitSub;
        }
      }
    }

    const update = params.update;
    switch (updateKind) {
      case "config_option_update": {
        if (isRootSession) {
          const prevOptions = this.#configOptions;
          const prevModeId = this.#currentModeId;
          const nextOptions = (update as Extract<acp.SessionUpdate, { sessionUpdate: "config_option_update" }>)
            .configOptions;
          const prevPerm = this.#permissionModeFromConfigOptions(prevOptions, prevModeId);
          const prevModel = extractConfigModelSnapshot(prevOptions);
          this.#configOptions = nextOptions;
          if (this.#modeViaConfigOption || this.#modes.length === 0) {
            const nextModeOption = selectConfig(nextOptions, "mode");
            if (nextModeOption) {
              this.#modeViaConfigOption = true;
              this.#modes = selectChoices(nextModeOption).map((choice) => choice.value);
              this.#currentModeId = nextModeOption.currentValue || null;
            }
          }
          if (this.#applyingConfigCount === 0) {
            const nextPerm = this.#permissionModeFromConfigOptions(nextOptions, this.#currentModeId);
            if (nextPerm && nextPerm !== prevPerm) {
              if (nextPerm === "read-only") this.#activePermissionMode = nextPerm;
              this.#core.emit({ type: "session.mode", mode: nextPerm });
            }
            const nextModel = extractConfigModelSnapshot(nextOptions);
            if (
              nextModel.model !== prevModel.model ||
              nextModel.effort !== prevModel.effort ||
              nextModel.fast !== prevModel.fast
            ) {
              this.#core.emit({
                type: "session.model",
                model: nextModel.model,
                effort: nextModel.effort,
                ...(nextModel.fast !== undefined ? { fast: nextModel.fast } : {}),
              });
            }
          }
        }
        return;
      }
      case "current_mode_update": {
        if (isRootSession) {
          const prevModeId = this.#currentModeId;
          const nextModeId = str(rawUpdate.currentModeId);
          if (nextModeId) {
            this.#currentModeId = nextModeId;
            if (this.#applyingConfigCount === 0 && nextModeId !== prevModeId) {
              const mapped = this.#permissionModeFromWireMode(nextModeId);
              if (mapped) {
                if (mapped === "read-only") this.#activePermissionMode = mapped;
                this.#core.emit({ type: "session.mode", mode: mapped });
              }
            }
          }
        }
        return;
      }
      case "user_message_chunk": {
        if (routeSubagentId) {
          const text = extractAcpContentText(rawUpdate.content);
          if (text) {
            const nextPrompt = (this.#childPromptText.get(routeSubagentId) ?? "") + text;
            this.#childPromptText.set(routeSubagentId, nextPrompt);
            const existing = this.#subagents.get(routeSubagentId);
            if (!existing || !existing.promptEmitted) {
              this.#ensureAcpSubagent(routeSubagentId, {
                prompt: nextPrompt,
                fromToolCall: existing?.fromToolCall ?? false,
              });
            } else {
              this.#core.emit({
                type: "subagent.started",
                subagentId: routeSubagentId,
                parentToolCallId: existing.parentToolCallId,
                ...(existing.parentSubagentId && existing.parentSubagentId !== routeSubagentId
                  ? { parentSubagentId: existing.parentSubagentId }
                  : {}),
                title: existing.title,
                ...(existing.role ? { role: existing.role } : {}),
                prompt: nextPrompt,
                ...(existing.model ? { model: existing.model } : {}),
              });
            }
          }
        }
        return;
      }
      case "agent_message_chunk": {
        // Gemini CLI acknowledges mode changes with a standalone text chunk before the prompt.
        // During a turn the same literal can be legitimate assistant output.
        if (this.executor === "gemini" && !routeSubagentId && !this.#core.turnActive && !this.#compacting) {
          const text = extractAcpContentText(rawUpdate.content);
          if (this.#modes.some((mode) => text === `[MODE_UPDATE] ${mode}`)) return;
        }
        if (this.#compacting && isRootSession && !routeSubagentId) {
          const text = extractAcpContentText(rawUpdate.content);
          if (this.executor === "agy") {
            if (AGY_RETRY_NOTICE.test(text.trim())) return;
            const failure = classifyAgyFailureNotice(text);
            if (failure) {
              this.#compacting.failure = failure;
              return;
            }
          }
          if (text) this.#compacting.textParts.push(text);
          return;
        }
        if (this.executor === "agy" && !routeSubagentId) {
          const text = extractAcpContentText(rawUpdate.content);
          if (AGY_RETRY_NOTICE.test(text.trim())) {
            this.#core.emit({
              type: "status.notice",
              level: "retry",
              message: "Model produced invalid output; retrying",
            });
            return;
          }
          const failure = classifyAgyFailureNotice(text);
          if (failure) {
            this.#agyTurnFailure = failure;
            return;
          }
        }
        this.#chunk("text", rawUpdate.content, str(rawUpdate.messageId) || null, routeSubagentId);
        return;
      }
      case "notice": {
        if (routeSubagentId) return;
        const severity = str(rawUpdate.severity).toLowerCase();
        const title = str(rawUpdate.title).trim() || null;
        const description = str(rawUpdate.description || rawUpdate.message).trim() || null;
        const text = description || title;
        if (!text) return;
        if (severity === "error") {
          const combined = title && description && description !== title ? `${title}: ${description}` : text;
          const failure = buildAgentError(combined, {
            fallback: "internal",
            detail: title && description && description !== title ? description : null,
          });
          if (this.#compacting) {
            this.#compacting.failure = failure;
            return;
          }
          this.#lastNoticeFailure = failure;
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title,
            message: failure.message,
            code: failure.code,
          });
        } else {
          this.#core.emit({
            type: "status.notice",
            level: severity === "warning" ? "warning" : "info",
            title,
            message: text,
          });
        }
        return;
      }
      case "agent_thought_chunk":
        if (this.#compacting && isRootSession && !routeSubagentId) return;
        this.#chunk("reasoning", rawUpdate.content, str(rawUpdate.messageId) || null, routeSubagentId);
        return;
      case "session_message": {
        if (routeSubagentId) {
          const text = extractAcpContentText(rawUpdate.content);
          if (text) {
            const slot = routeSubagentId;
            const msgId = str(rawUpdate.messageId) || null;
            const key = msgId ? `${routeSubagentId}:${msgId}:text` : `${this.#turn}:${slot}:text:${++this.#segments}`;
            const existing = this.#segmentsBySession.get(slot);
            if (existing) {
              if (existing.kind === "text" && existing.key === key) {
                this.#segmentsBySession.delete(slot);
              } else {
                this.#closeSegment(routeSubagentId);
              }
            }
            this.#core.emit({ type: "text.done", key, text, subagentId: routeSubagentId });
          }
        }
        return;
      }
      case "session_message_chunk": {
        if (routeSubagentId) {
          const content = rawUpdate.content;
          if (content !== undefined) {
            this.#chunk("text", content, str(rawUpdate.messageId) || null, routeSubagentId);
          }
        }
        return;
      }
      case "tool_call": {
        const tc = update as Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" }>;
        this.#closeSegment(routeSubagentId);
        const prev = this.#toolMeta.get(tc.toolCallId);
        const nextMeta = {
          title: tc.title ?? prev?.title ?? null,
          kind: tc.kind ?? prev?.kind ?? null,
          name: (tc as { name?: string | null }).name ?? prev?.name ?? null,
          locations: tc.locations ?? prev?.locations,
          rawInput: tc.rawInput !== undefined ? tc.rawInput : prev?.rawInput,
          emittedToolKind: prev?.emittedToolKind,
          emittedTitle: prev?.emittedTitle,
          emittedInput: prev?.emittedInput,
          refined: prev?.refined ?? false,
          locationsRefined: prev?.locationsRefined ?? false,
        };
        this.#toolMeta.set(tc.toolCallId, nextMeta);
        const isSubagent = this.#observeSubagentTool(
          tc.toolCallId,
          nextMeta,
          routeSubagentId,
          tc.rawInput !== undefined,
        );
        if (!isSubagent && this.executor === "agy" && !routeSubagentId) {
          this.#observeAgyRootTool(tc.toolCallId, nextMeta, prev?.rawInput);
        }
        const resolvedKind = classifyAcpToolKind({
          kind: nextMeta.kind,
          title: nextMeta.title,
          name: nextMeta.name,
          rawInput: nextMeta.rawInput,
          isSubagent,
        });
        const resolvedTitle = this.#toolTitle(nextMeta);
        if (!this.#startedTools.has(tc.toolCallId)) {
          this.#startedTools.add(tc.toolCallId);
          nextMeta.emittedToolKind = resolvedKind;
          nextMeta.emittedTitle = resolvedTitle;
          nextMeta.emittedInput = tc.rawInput ?? null;
          this.#core.emit({
            type: "tool.started",
            callId: tc.toolCallId,
            toolKind: resolvedKind,
            title: resolvedTitle,
            input: tc.rawInput ?? null,
            locations: locationsOf(tc.locations, this.#options.cwd),
            ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
          });
        }
        this.#toolProgress(tc.toolCallId, tc.status ?? null, null, tc.content ?? null, tc.rawOutput, routeSubagentId, {
          resolvedKind,
          resolvedTitle,
        });
        return;
      }
      case "tool_call_update": {
        const tc = update as Extract<acp.SessionUpdate, { sessionUpdate: "tool_call_update" }>;
        this.#closeSegment(routeSubagentId);
        const prev = this.#toolMeta.get(tc.toolCallId);
        const nextMeta = {
          title: tc.title ?? prev?.title ?? null,
          kind: tc.kind ?? prev?.kind ?? null,
          name: tc.name ?? prev?.name ?? null,
          locations: tc.locations ?? prev?.locations,
          rawInput: tc.rawInput !== undefined ? tc.rawInput : prev?.rawInput,
          emittedToolKind: prev?.emittedToolKind,
          emittedTitle: prev?.emittedTitle,
          emittedInput: prev?.emittedInput,
          refined: prev?.refined ?? false,
          locationsRefined: prev?.locationsRefined ?? false,
        };
        this.#toolMeta.set(tc.toolCallId, nextMeta);
        const isSubagent = this.#observeSubagentTool(
          tc.toolCallId,
          nextMeta,
          routeSubagentId,
          tc.rawInput !== undefined,
        );
        if (!isSubagent && this.executor === "agy" && !routeSubagentId) {
          this.#observeAgyRootTool(tc.toolCallId, nextMeta, prev?.rawInput);
        }
        const resolvedKind = classifyAcpToolKind({
          kind: nextMeta.kind,
          title: nextMeta.title,
          name: nextMeta.name,
          rawInput: nextMeta.rawInput,
          isSubagent,
        });
        const resolvedTitle = this.#toolTitle(nextMeta);
        const alreadyStarted = this.#startedTools.has(tc.toolCallId);
        let refinedKind: ToolKind | undefined;
        let refinedInput: unknown;
        let hasRefinedInput = false;
        let refinedLocations: { path: string; line: number | null; external?: boolean }[] | undefined;
        if (!alreadyStarted) {
          this.#startedTools.add(tc.toolCallId);
          nextMeta.emittedToolKind = resolvedKind;
          nextMeta.emittedTitle = resolvedTitle;
          nextMeta.emittedInput = nextMeta.rawInput ?? null;
          this.#core.emit({
            type: "tool.started",
            callId: tc.toolCallId,
            toolKind: resolvedKind,
            title: resolvedTitle,
            input: nextMeta.rawInput ?? null,
            locations: locationsOf(nextMeta.locations, this.#options.cwd),
            ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
          });
        } else {
          if (nextMeta.emittedToolKind !== resolvedKind) {
            refinedKind = resolvedKind;
            nextMeta.emittedToolKind = resolvedKind;
            nextMeta.refined = true;
          }
          if (resolvedTitle !== nextMeta.emittedTitle) {
            nextMeta.emittedTitle = resolvedTitle;
            nextMeta.refined = true;
          }
          if (tc.rawInput !== undefined) {
            refinedInput = tc.rawInput;
            hasRefinedInput = true;
            nextMeta.emittedInput = tc.rawInput;
            nextMeta.refined = true;
          }
          if (tc.locations !== undefined) {
            refinedLocations = locationsOf(tc.locations, this.#options.cwd);
            nextMeta.locationsRefined = true;
          }
        }
        this.#toolProgress(
          tc.toolCallId,
          tc.status ?? null,
          tc.title || (alreadyStarted && resolvedTitle !== prev?.emittedTitle) ? resolvedTitle : null,
          tc.content ?? null,
          tc.rawOutput,
          routeSubagentId,
          {
            resolvedKind,
            resolvedTitle,
            ...(refinedKind ? { refinedKind } : {}),
            ...(hasRefinedInput ? { hasRefinedInput: true, refinedInput } : {}),
            ...(refinedLocations !== undefined ? { refinedLocations } : {}),
          },
        );
        return;
      }
      case "plan": {
        const pl = update as Extract<acp.SessionUpdate, { sessionUpdate: "plan" }>;
        this.#core.emit({
          type: "plan.updated",
          entries: pl.entries.map((e) => ({ text: e.content, status: e.status })),
          ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
        });
        return;
      }
      case "plan_update": {
        const entries = parseAcpPlanUpdate(rawUpdate.plan ?? rawUpdate);
        if (entries) {
          this.#core.emit({
            type: "plan.updated",
            entries,
            ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
          });
        }
        return;
      }
      case "plan_removed": {
        this.#core.emit({
          type: "plan.updated",
          entries: [],
          ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
        });
        return;
      }
      case "usage_update": {
        if (!isRootSession || routeSubagentId) return;
        const uu = update as Extract<acp.SessionUpdate, { sessionUpdate: "usage_update" }>;
        const used = Number.isFinite(uu.used) ? Math.max(0, Math.trunc(uu.used)) : 0;
        const size = Number.isFinite(uu.size) && Math.trunc(uu.size) > 0 ? Math.trunc(uu.size) : null;
        const costObj = obj(rawUpdate.cost);
        const costUsd = num(costObj.amount);
        if (size !== null) this.#lastContextWindow = size;
        if (used > 0 || this.#core.turnActive || this.#compacting) this.#lastContextUsed = used;
        if (this.#compacting && used > 0) this.#compacting.tokensAfter = used;
        if (this.#core.turnActive) {
          this.#turnContextUsed = used;
          if (costUsd !== null) this.#turnUsageCostUsd = costUsd;
        }
        if (!this.#core.turnActive && !this.#compacting && used === 0 && costUsd === null) {
          return;
        }
        this.#core.emit({
          type: "usage",
          scope: "context",
          inputTokens: used,
          outputTokens: 0,
          contextTokens: used,
          contextWindow: size ?? this.#lastContextWindow,
          ...(costUsd !== null ? { costUsd } : {}),
        });
        return;
      }
      case "compaction_summary_chunk":
      case "compaction_update": {
        if (!isRootSession || routeSubagentId) return;
        this.#onCompaction(rawUpdate);
        return;
      }
      case "subagent_update": {
        const subObj = obj(rawUpdate.subagent);
        const subId =
          str(rawUpdate.sessionId) ||
          str(rawUpdate.subagentId) ||
          str(subObj.sessionId) ||
          str(subObj.subagentId) ||
          str(subObj.id);
        if (!subId) return;
        const legacyStatus = (str(rawUpdate.status) || str(subObj.status)).toLowerCase();
        const stateObj = obj(rawUpdate.state ?? subObj.state);
        const stateVal = str(stateObj.state).toLowerCase();
        const title =
          str(rawUpdate.title) ||
          str(subObj.title) ||
          (!this.#subagents.has(subId) && (str(rawUpdate.description) || str(subObj.description))) ||
          null;
        const role = str(rawUpdate.role) || str(subObj.role) || null;
        const summary =
          str(rawUpdate.summary) ||
          str(subObj.summary) ||
          str(rawUpdate.description) ||
          str(subObj.description) ||
          null;
        const parentToolCallId = str(rawUpdate.parentToolCallId) || str(subObj.parentToolCallId) || null;

        const rawSubUsage = stateObj.usage ?? rawUpdate.usage ?? subObj.usage;
        const subUsage = rawSubUsage ? normalizeAcpPromptUsage(rawSubUsage, this.executor) : null;
        if (subUsage) {
          this.#core.emit({
            type: "usage",
            scope: "turn",
            inputTokens: subUsage.inputTokens,
            outputTokens: subUsage.outputTokens,
            ...(subUsage.cacheReadTokens > 0 ? { cacheReadTokens: subUsage.cacheReadTokens } : {}),
            ...(subUsage.cacheWriteTokens > 0 ? { cacheWriteTokens: subUsage.cacheWriteTokens } : {}),
            ...(subUsage.reasoningTokens > 0 ? { reasoningTokens: subUsage.reasoningTokens } : {}),
            contextWindow: this.#lastContextWindow,
            ...(subUsage.costUsd !== null ? { costUsd: subUsage.costUsd } : {}),
          });
        }

        if (legacyStatus === "completed" || legacyStatus === "failed" || legacyStatus === "interrupted") {
          this.#finishAcpSubagent(subId, legacyStatus, summary, title);
          return;
        }
        if (stateVal === "idle") {
          const stopReason = str(stateObj.stopReason).toLowerCase();
          const stateErrorObj = obj(stateObj.error);
          const stateErrorMsg =
            str(stateErrorObj.message) || (typeof stateObj.error === "string" ? stateObj.error.trim() : "") || null;
          const doneStatus: "completed" | "failed" | "interrupted" =
            stopReason === "error" || stopReason === "refusal"
              ? "failed"
              : stopReason === "cancelled"
                ? "interrupted"
                : "completed";
          const doneOutput = doneStatus === "failed" ? stateErrorMsg || summary : summary;
          if (this.#subagents.get(subId)?.active || doneStatus === "failed" || doneStatus === "interrupted") {
            this.#finishAcpSubagent(subId, doneStatus, doneOutput, title);
          }
          return;
        }
        if (stateVal === "unknown") {
          const existing = this.#subagents.get(subId);
          if (existing?.active) {
            if (title) existing.title = title;
            this.#core.emit({
              type: "subagent.updated",
              subagentId: subId,
              status: "idle",
              ...(title ? { title } : {}),
              ...(summary ? { summary: compactSubagentSummary(summary) } : {}),
            });
          }
          return;
        }
        this.#ensureAcpSubagent(subId, {
          title,
          role,
          parentToolCallId,
          parentSubagentId: routeSubagentId,
          metadataOnly: !stateVal && !legacyStatus,
          fromToolCall: false,
        });
        if (stateVal === "requires_action") {
          this.#core.emit({
            type: "subagent.updated",
            subagentId: subId,
            status: "waiting",
            ...(summary ? { summary: compactSubagentSummary(summary) } : {}),
          });
        }
        return;
      }
      case "subagent_spawned": {
        // Cursor ACP native subagent spawn notification.
        const subId = str(rawUpdate.subagentSessionId) || str(rawUpdate.sessionId);
        if (!subId) return;
        const cursorMeta = obj(updateMeta.cursor);
        const task = str(rawUpdate.task) || null;
        const name = str(rawUpdate.name) || null;
        const title =
          name ||
          (task
            ? task
                .split(/\r?\n/)
                .find((l) => l.trim())
                ?.trim()
                .slice(0, 80)
            : null) ||
          "Subagent";
        this.#ensureAcpSubagent(subId, {
          title,
          role: str(cursorMeta.agentId) || name,
          prompt: task,
          model: str(cursorMeta.model) || null,
          parentToolCallId: str(cursorMeta.toolCallId) || null,
          parentSubagentId: routeSubagentId,
          fromToolCall: false,
        });
        return;
      }
      case "subagent_state_update": {
        // Cursor ACP native subagent state transition notification.
        const subId = str(rawUpdate.subagentSessionId) || str(rawUpdate.sessionId);
        if (!subId) return;
        const rawState = str(rawUpdate.state).toLowerCase();
        const summary = str(rawUpdate.summary) || null;
        if (rawState === "completed") {
          this.#finishAcpSubagent(subId, "completed", summary);
        } else if (rawState === "failed" || rawState === "error") {
          this.#finishAcpSubagent(subId, "failed", summary);
        } else if (rawState === "cancelled" || rawState === "disconnected" || rawState === "interrupted") {
          this.#finishAcpSubagent(subId, "interrupted", summary);
        } else if (rawState === "running") {
          this.#ensureAcpSubagent(subId, {
            parentSubagentId: routeSubagentId,
            fromToolCall: false,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #toolTitle(meta: { title: string | null; name: string | null; rawInput: unknown }): string {
    const title = meta.title || meta.name || "Tool";
    if (this.executor !== "agy" || !/^(?:Run )?run_command$/i.test(title)) return title;
    const args = obj(meta.rawInput);
    return (str(args.toolSummary).trim() || str(args.CommandLine).trim()).split(/\r?\n/, 1)[0]?.slice(0, 120) || title;
  }

  #observeAgyRootTool(
    callId: string,
    { name, title, rawInput }: { name: string | null; title: string | null; rawInput: unknown },
    previousInput: unknown,
  ): void {
    if (!this.#agySubagents) return;
    const token = (name ?? title ?? "").trim().toLowerCase();
    // Only the first input can establish a link. Later progress frames must
    // never put a consumed call back in the queue for another command.
    const command = str(obj(rawInput).CommandLine);
    if (command && !str(obj(previousInput).CommandLine) && !this.#subagents.has(callId)) {
      this.#agySubagents.observeRootCommand(callId, command);
    }
    if (token.includes("send_message")) {
      const inp = obj(rawInput);
      const recipient = str(inp.Recipient).trim() || str(inp.recipient).trim();
      const message = str(inp.Message).trim() || str(inp.message).trim() || null;
      if (recipient) this.#agySubagents.onParentMessageToChild(recipient, message);
    } else if (token.includes("manage_subagents")) {
      this.#agySubagents.nudge();
    }
  }

  #toolProgress(
    callId: string,
    status: string | null,
    title: string | null,
    content: unknown,
    rawOutput: unknown,
    subagentId: string | null = null,
    metaUpdate?: {
      resolvedKind: ToolKind;
      resolvedTitle: string;
      refinedKind?: ToolKind;
      hasRefinedInput?: boolean;
      refinedInput?: unknown;
      refinedLocations?: { path: string; line: number | null; external?: boolean }[];
    },
  ) {
    const diffs = diffsOf(content, this.#options.cwd);
    const subProp = subagentId ? { subagentId } : {};
    const contentTextVal = extractAcpToolContentText(content);
    const rawOutText = extractAcpRawOutput(rawOutput);
    const frameOutput = contentTextVal || rawOutText || "";
    const meta = this.#toolMeta.get(callId);
    if (this.#core.turnActive && !this.#cancelling && !subagentId && !this.#subagents.has(callId)) {
      if (
        this.#taskFiles &&
        meta?.kind === "execute" &&
        (status === "completed" || status === "failed" || (this.executor === "kimi" && str(obj(meta.rawInput).command)))
      )
        this.#taskFiles.refresh(callId);
      if (this.executor === "omp") this.#turnTasks.ompResult(callId, rawOutput);
      else observeAcpProcess(this.#turnTasks, this.executor, callId, status, rawOutput, meta);
    }

    if (status === "completed" || status === "failed") {
      const prevStreamed = this.#toolOutput.get(callId) ?? "";
      this.#toolOutput.delete(callId);
      const output = frameOutput || prevStreamed;
      const rawOut = obj(rawOutput);
      const exitCode = num(rawOut.exitCode) ?? num(rawOut.exit_code) ?? null;
      // A session announcement can even follow the tool result. Retain
      // the fallback until the parent settles or a child claims this call.
      const pending = this.#pendingSubagentTools.get(callId);
      if (pending) pending.result = { status, output: output || null };
      const toolSub = this.#subagents.get(callId);
      if (toolSub?.fromToolCall && toolSub.active) {
        if (toolSub.asyncToolLaunch) {
          if (status === "failed") {
            this.#agySubagents?.onLaunchToolFailed(callId);
            this.#finishAcpSubagent(callId, "failed", output || null);
          } else {
            this.#agySubagents?.onLaunchToolCompleted(callId, output || null);
          }
        } else {
          this.#finishAcpSubagent(callId, status === "failed" ? "failed" : "completed", output || null);
        }
      }
      const details =
        meta?.refined && metaUpdate
          ? {
              toolKind: metaUpdate.resolvedKind,
              title: metaUpdate.resolvedTitle,
              input: meta.rawInput ?? null,
            }
          : undefined;
      const doneLocations =
        metaUpdate?.refinedLocations ??
        (meta?.locationsRefined ? locationsOf(meta.locations, this.#options.cwd) : undefined);
      this.#core.emit({
        type: "tool.done",
        callId,
        status,
        ...(details ? { details } : {}),
        output: output || null,
        exitCode,
        diffs: diffs.length ? diffs : null,
        ...(doneLocations ? { locations: doneLocations } : {}),
        ...subProp,
      });
      return;
    }

    const prevTracked = this.#toolOutput.get(callId) ?? "";
    const { delta: outputDelta, tracked: nextTracked } = frameOutput
      ? computeAcpOutputDelta(prevTracked, frameOutput)
      : { delta: null, tracked: prevTracked };
    if (nextTracked !== prevTracked) {
      this.#toolOutput.set(callId, nextTracked);
    }

    const toolSub = this.#subagents.get(callId);
    if (toolSub?.fromToolCall && toolSub.active && !toolSub.asyncToolLaunch) {
      if (frameOutput || title) {
        this.#core.emit({
          type: "subagent.updated",
          subagentId: callId,
          status: "running",
          ...(title ? { title } : {}),
          ...(frameOutput ? { summary: compactSubagentSummary(frameOutput) } : {}),
        });
      }
    }

    const hasContent = Array.isArray(content) && content.length > 0;
    const hasRefinedMeta = Boolean(
      metaUpdate?.refinedKind || metaUpdate?.hasRefinedInput || metaUpdate?.refinedLocations !== undefined,
    );
    if (outputDelta !== null || diffs.length > 0 || title !== null || hasRefinedMeta || hasContent) {
      this.#core.emit({
        type: "tool.updated",
        callId,
        ...(metaUpdate?.refinedKind ? { toolKind: metaUpdate.refinedKind } : {}),
        title,
        ...(metaUpdate?.hasRefinedInput ? { input: metaUpdate.refinedInput } : {}),
        outputDelta,
        diffs: diffs.length ? diffs : null,
        ...(metaUpdate?.refinedLocations !== undefined ? { locations: metaUpdate.refinedLocations } : {}),
        ...subProp,
      });
    }
  }
}

function mergeDynamicCapabilities(
  base: AgentCapabilities,
  init: AcpInitSnapshot,
  extras?: { offersCompact?: boolean },
): AgentCapabilities {
  const caps = init.agentCapabilities;
  const sessionCaps = caps.sessionCapabilities;
  const capsObj = obj(caps);
  const capsMeta = obj(capsObj._meta);
  const supportsImages = Boolean(caps.promptCapabilities?.image);
  const supportsEmbeddedContext = Boolean(init.supportsEmbeddedContext);
  const mcpCaps = caps.mcpCapabilities;
  const upgradedSkillMode: SkillInjectionMode | undefined =
    base.skillInjectionMode === "prompt-fallback" && init.supportsSystemPrompt ? "acp-meta" : base.skillInjectionMode;
  return {
    ...base,
    resume: Boolean(sessionCaps?.resume || caps.loadSession),
    ...(init.miniMaxSteer ? { steer: true } : {}),
    ...(init.miniMaxGoal ? { goalState: true } : {}),
    fork: Boolean(obj(sessionCaps).fork),
    forkFromTurn: false,
    forkMaterialization: "eager",
    portableCwdFork: false,
    nativeSessions: Boolean(sessionCaps?.list || base.nativeSessions || init.hasLocalHistory),
    nativeTitles: Boolean(sessionCaps?.list) || Boolean(base.nativeTitles) || init.supportsClineRename,
    renameNativeSession: init.supportsDevinSessionRename || init.supportsClineRename,
    imageInput: supportsImages,
    attachments: { images: supportsImages, files: supportsEmbeddedContext },
    mcpCapabilities: { http: Boolean(mcpCaps?.http), sse: Boolean(mcpCaps?.sse) },
    ...(upgradedSkillMode ? { skillInjectionMode: upgradedSkillMode } : {}),
    ...(base.compact || extras?.offersCompact ? { compact: true } : {}),
    // Hermes accepts the client's elicitation.form capability without advertising a server flag.
    questions: Boolean(
      base.questions ||
        init.hermesGateway ||
        capsObj.elicitation ||
        capsMeta.elicitation ||
        obj(sessionCaps).elicitation,
    ),
  };
}

const ACP_NOOP_AUTH_METHOD_IDS = new Set(["agent", "none", "existing", "local", "default-local"]);
const ACP_API_KEY_METHOD_RE = /(?:^|[._-])api[_-]?key$/i;
const ACP_PRIMARY_OAUTH_METHOD_RE =
  /^(?:oauth[-_]personal|google[-_]oauth|personal[-_]oauth|chatgpt[-_]oauth|claude[-_]oauth)$/i;
const ACP_SECONDARY_ENTERPRISE_RE =
  /(?:business|enterprise|vertex|platform|sso|oidc|cloud|service[_-]?account|gateway)/i;

function mergeAcpAuthMethods(
  existing: readonly AuthMethodDescriptor[],
  acpAuthMethods: readonly JsonObject[],
): AuthMethodDescriptor[] {
  const result: AuthMethodDescriptor[] = existing.map((m) => ({ ...m }));
  const hasBuiltinApiKey = result.some((m) => m.channel === "api_key");
  const hasExistingLocalRecommended = result.some((m) => m.recommendedForLocal);
  const primaryAdditions: AuthMethodDescriptor[] = [];
  const secondaryAdditions: AuthMethodDescriptor[] = [];

  for (const raw of acpAuthMethods) {
    const id = str(raw.id);
    if (!id) continue;
    const normalizedId = id.toLowerCase();
    if (ACP_NOOP_AUTH_METHOD_IDS.has(normalizedId)) continue;
    if (
      result.some((m) => m.id === id) ||
      primaryAdditions.some((m) => m.id === id) ||
      secondaryAdditions.some((m) => m.id === id)
    ) {
      continue;
    }

    const isTerminal = str(raw.type) === "terminal";
    const terminalArgs =
      isTerminal && Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : undefined;

    // Deduplicate ACP terminal methods against built-in `auth_pty` (upgrading it with advertised `terminalArgs`).
    if (isTerminal) {
      const existingPty = result.find((m) => m.id === "auth_pty" && m.channel === "auth_pty");
      if (existingPty) {
        if (!existingPty.terminalArgs?.length && terminalArgs?.length) {
          existingPty.terminalArgs = terminalArgs;
        }
        continue;
      }
    }

    // Deduplicate ACP API-key methods when a richer Host Vault `api_key` flow is already present.
    if (!isTerminal && hasBuiltinApiKey && ACP_API_KEY_METHOD_RE.test(normalizedId)) {
      continue;
    }

    // Deduplicate ACP OAuth entries whose ID matches an existing built-in OAuth/terminal method (e.g. `grok.com` vs `grok_oauth`).
    if (!isTerminal && normalizedId === "grok.com" && result.some((m) => m.id === "grok_oauth")) {
      continue;
    }

    const isPrimaryPersonalOAuth = !isTerminal && ACP_PRIMARY_OAUTH_METHOD_RE.test(normalizedId);
    const isSecondaryEnterprise = !isTerminal && ACP_SECONDARY_ENTERPRISE_RE.test(normalizedId);
    const descriptor: AuthMethodDescriptor = {
      id,
      channel: isTerminal ? "auth_pty" : "acp_authenticate",
      label: str(raw.name) || id,
      description: str(raw.description) || null,
      provider: null,
      remoteCompatible: true,
      recommendedForLocal:
        isPrimaryPersonalOAuth ||
        (!hasExistingLocalRecommended && !isSecondaryEnterprise && primaryAdditions.length === 0),
      recommendedForRemote:
        !isTerminal &&
        (normalizedId.includes("gateway") ||
          normalizedId.includes("vertex") ||
          (!hasBuiltinApiKey && !isPrimaryPersonalOAuth)),
      fields: [],
      ...(terminalArgs ? { terminalArgs } : {}),
    };

    if (isPrimaryPersonalOAuth) {
      // Promote personal OAuth to primary local recommendation and demote generic terminal fallback.
      for (const m of result) {
        if (m.id === "auth_pty") m.recommendedForLocal = false;
      }
      primaryAdditions.push(descriptor);
    } else if (!hasExistingLocalRecommended && isTerminal) {
      primaryAdditions.push(descriptor);
    } else {
      secondaryAdditions.push(descriptor);
    }
  }

  return [...primaryAdditions, ...result, ...secondaryAdditions];
}

async function readDroidGatewayCatalog(env: NodeJS.ProcessEnv) {
  const path = join(env.HOME || env.USERPROFILE || homedir(), ".factory", "settings.json");
  const text = await readFile(path, "utf8").catch(() => "");
  return droidGatewayModels(text ? parseLine(text) : null);
}

export function createAcpAdapter(config: AcpAgentConfig, base: AdapterOptions): AgentAdapter {
  const options = captureInstallationDirs(base);
  const baseCapabilities = acpCapabilities(config);
  const prepareGateway = createMagpieLaunch(config.custom ? "custom" : config.id, options.gatewayProfileRoot);
  // Keep cancellation and cleanup inside the Host deadline, including cold local gateways.
  const loginBudgetMs = Math.max(config.modelCatalog ? 43_000 : 26_000, config.loginTimeoutMs ?? 0);
  const { switchAccount, readRateLimits: readRateLimitsFn } = config;
  const defaultMethods = config.authMethods
    ? [...config.authMethods]
    : buildDefaultAcpAuthMethods(config.id, config.name, config.loginCommand);

  const open = async (opts: StartOptions, resumeId: string | null, forkFromId?: string | null, forkOnly = false) => {
    if (!baseCapabilities.permissionModes.includes(opts.permissionMode)) {
      throw new AgentError("unsupported", `${config.name} cannot express permission mode ${opts.permissionMode}`);
    }
    const launch = await resolveAgentLaunch(config.id, config.command, options, opts.binaryOverride);
    if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
    const prepared = await prepareGateway(
      { env: sessionEnv(launch.env, opts.env, config.defaultEnv), extraArgs: opts.extraArgs ?? [] },
      "open",
    );
    let env = prepared.env;
    let extraArgs = [...prepared.extraArgs];
    let ownedTempDir: string | null = null;
    let grokPluginDir: string | null = null;
    let nativeCliSystemPrompt = false;
    if (opts.library && !(forkFromId && forkOnly)) {
      if (config.id === "opencode" || (!config.custom && config.id === "kilo")) {
        env = await stageOpenCodeLibrary(opts.library, env, config.id);
      } else if (!config.custom && (config.id === "factory-droid" || config.id === "minimax-code")) {
        const staged = await stageAcpPromptFile(opts.library, env, config.id);
        env = staged.env;
        if (config.id === "factory-droid" && opts.library.hooks.length) {
          const path = await stageDroidSettings(opts.library, prepared.droidSettings);
          extraArgs = [...(opts.extraArgs ?? []), "--settings", path];
        }
        extraArgs.push(...staged.args);
        nativeCliSystemPrompt = staged.args.length > 0;
      } else if (config.id === "gemini") {
        env = await stageGeminiLibrary(opts.library, env);
      } else if (config.id === "copilot") {
        const staged = await stageCopilotLibrary(opts.library, env);
        env = staged.env;
        extraArgs = [...extraArgs, ...staged.args];
      } else if (config.id === "omp") {
        const staged = await stageOmpLibrary(opts.library, env);
        env = staged.env;
        extraArgs = [...extraArgs, ...staged.extraArgs];
        nativeCliSystemPrompt = Boolean(opts.library.instructions.trim());
      } else if (config.id === "qoder" || config.id === "codebuddy") {
        const staged = await stageClaudePluginAcpLibrary(opts.library, env, config.id);
        env = staged.env;
        extraArgs = [...extraArgs, ...staged.extraArgs];
        nativeCliSystemPrompt = Boolean(opts.library.instructions.trim());
      } else if (config.id === "grok") {
        const staged = await stageGrokLibrary(opts.library, env);
        env = staged.env;
        grokPluginDir = staged.pluginDir;
      } else {
        env = await stageGenericAcpLibrary(opts.library, env, config.id);
      }
    }
    const agyNeedsApiKeyHome =
      config.id === "agy" && agyUsesApiKey(env) && !parseAgyDirArgs(env, extraArgs, opts.cwd).hasExplicitArgs;
    if (agyNeedsApiKeyHome) {
      const origParsed = parseAgyDirArgs(env, extraArgs, opts.cwd);
      let rootDir: string;
      if (opts.library?.directory) {
        rootDir = join(opts.library.directory, "agy-api-key-home");
      } else {
        ownedTempDir = await mkdtemp(join(resolveSafeTempDir(env), "ramulus-agy-apikey-"));
        rootDir = ownedTempDir;
      }
      try {
        const staged = await stageAgyApiKeyHome(rootDir, env, extraArgs, opts.cwd);
        env = staged.env;
        extraArgs = staged.extraArgs;
        if (opts.library && opts.library.hooks.length > 0 && !(forkFromId && forkOnly)) {
          await writeAgyHooksJson(origParsed.geminiHome, join(rootDir, ".gemini", "config"), opts.library.hooks);
        }
      } catch (error) {
        if (ownedTempDir) await rm(ownedTempDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    } else if (config.id === "agy" && opts.library && opts.library.hooks.length > 0 && !(forkFromId && forkOnly)) {
      const stagedHooks = await stageAgyHooksOverlay(opts.library, env, extraArgs, opts.cwd);
      extraArgs = stagedHooks.extraArgs;
    }

    const launchAttempt = async (forceLaunchMode: boolean) => {
      const session = new AcpSession(config, launch.binary, { ...opts, extraArgs }, env, ownedTempDir, false, {
        forceLaunchMode,
        grokPluginDir,
        nativeCliSystemPrompt,
      });
      await session.open(resumeId, forkFromId, forkOnly);
      return session;
    };
    try {
      return await launchAttempt(false);
    } catch (error) {
      if (error instanceof NeedsLaunchModeFallback) {
        return await launchAttempt(true);
      }
      throw error;
    }
  };

  const discover = async <T>(
    binary: string,
    purpose: "catalog" | "commands" | "history",
    options: {
      nativeId?: string;
      cwd?: string;
      env: NodeJS.ProcessEnv;
      extraArgs?: string[];
      grokPluginDir?: string | null;
      signal?: AbortSignal;
    },
    request: (session: AcpSession, isolated: boolean) => Promise<T>,
  ): Promise<T> => {
    const { grokPluginDir, signal } = options;
    signal?.throwIfAborted();
    const { env, extraArgs } = await prepareGateway(
      { env: options.env, extraArgs: options.extraArgs ?? [] },
      purpose,
      signal,
    );
    const geminiDiscovery = config.id === "gemini";
    const openCodeDiscovery = config.id === "opencode";
    const isolated = Boolean(config.isolateDiscovery) || geminiDiscovery;
    const directory = await mkdtemp(join(resolveSafeTempDir(env), "ramulus-acp-discovery-")).catch((error) =>
      isolationFailure("temporary directory", error),
    );
    const cwd = options.cwd ?? directory;
    let session: AcpSession | undefined;
    let cleanupLaunch: (() => Promise<void>) | undefined;
    const onAbort = () => void session?.close().catch(() => {});
    try {
      const prepareIsolation = async () =>
        config.isolateDiscovery
          ? await config.isolateDiscovery(directory, cwd, { env, extraArgs }, purpose, options.nativeId)
          : {
              env:
                purpose === "catalog" || geminiDiscovery || openCodeDiscovery
                  ? await acpCatalogEnvironment(config.id, directory, env, purpose)
                  : env,
              extraArgs,
            };
      const launch = await prepareIsolation().catch((error: unknown) => {
        if (error instanceof Error && !("code" in error) && !(error instanceof SyntaxError)) throw error;
        return isolationFailure("discovery configuration", error);
      });
      cleanupLaunch = launch.cleanup;
      signal?.throwIfAborted();
      const skipCodebuddyModelsHydration =
        config.id === "codebuddy" && Boolean(readCodebuddySharedAuthSessionSync(env));
      session = new AcpSession(
        config,
        binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "auto",
          extraArgs: [...launch.extraArgs],
        },
        launch.env,
        null,
        skipCodebuddyModelsHydration,
        grokPluginDir ? { grokPluginDir } : undefined,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      return await request(session, isolated);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try {
        await session?.close(300);
      } finally {
        await cleanupLaunch?.().catch(() => {});
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch((error) =>
          isolationFailure("temporary directory cleanup", error),
        );
      }
    }
  };

  // Both ACP initialization and `agy usage` can refresh an expired native token and
  // ask macOS to store it. Keep unattended inventory local until the Agent is selected.
  const nativeAgyOnMac = !config.custom && config.id === "agy" && process.platform === "darwin";
  const deferNativeAgy = (env: NodeJS.ProcessEnv, extraArgs?: string[]) =>
    nativeAgyOnMac && !agyUsesApiKey(env) && !agyUsesFileStore(env, parseAgyDirArgs(env, extraArgs));
  const probeBackground: AgentAdapter["probe"] = async (signal, envOverride, probeOptions) => {
    const env = { ...options.env, ...envOverride };
    if (!deferNativeAgy(env, probeOptions?.extraArgs)) return adapter.probe(signal, envOverride, probeOptions);
    const inventory = await probeCli({
      ...options,
      env,
      executor: config.id,
      name: config.name,
      command: config.command,
      loginCommand: config.loginCommand,
      skipVersionCommand: true,
      ...(probeOptions?.binaryOverride !== undefined ? { explicitBinary: probeOptions.binaryOverride } : {}),
      ...(signal ? { signal } : {}),
      login: async (binary, localEnv, sig) =>
        config.probeLogin?.(binary, localEnv, sig, probeOptions?.extraArgs) ?? "unknown",
    });
    // Credential presence alone cannot confirm a working login or runtime.
    if (inventory.status === "ready") {
      inventory.status = "partial";
      if (inventory.auth) inventory.auth.state = "unknown";
    }
    return inventory;
  };

  const adapter: AgentAdapter = {
    id: config.id,
    name: config.name,
    protocol: "ACP",
    probeTimeoutMs: loginBudgetMs + 2_000,
    ...(nativeAgyOnMac ? { probeBackground } : {}),
    capabilities: () => baseCapabilities,
    ...(config.modelEffortOptions || config.dynamicModelEffortOptions
      ? {
          modelEffortOptions: async (
            cwd: string,
            model: string,
            callOptions?: { env?: NodeJS.ProcessEnv; extraArgs?: string[]; binaryOverride?: string | null },
          ) => {
            const mergedEnv = callOptions?.env ? { ...options.env, ...callOptions.env } : options.env;
            const launch = await resolveAgentLaunch(
              config.id,
              config.command,
              { ...options, env: mergedEnv },
              callOptions?.binaryOverride,
            );
            if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
            const env = callOptions?.env ? { ...launch.env, ...callOptions.env } : launch.env;
            const { models, sessionEfforts } = await discover(
              launch.binary,
              "catalog",
              { cwd, env, ...(callOptions?.extraArgs?.length ? { extraArgs: callOptions.extraArgs } : {}) },
              async (session, isolated) => session.discoverCatalog(await session.probeInitialize(), isolated, model),
            );
            const found = models.find((option) => option.id === model && option.isDefault);
            if (found) {
              return {
                efforts: found.efforts,
                defaultEffort: found.defaultEffort,
                ...(found.supportsFast !== undefined ? { supportsFast: found.supportsFast } : {}),
              };
            }
            if (sessionEfforts && (models.length === 0 || config.sessionOnlyModel)) {
              return {
                efforts: sessionEfforts.efforts,
                defaultEffort: sessionEfforts.defaultEffort,
                ...(sessionEfforts.supportsFast ? { supportsFast: true } : {}),
              };
            }
            throw new AgentError("model_unavailable", `${config.name} did not confirm model ${model}`);
          },
          prewarmModelEfforts: async (prewarmOpts: {
            models: readonly string[];
            env?: NodeJS.ProcessEnv;
            extraArgs?: string[];
            binaryOverride?: string | null;
            signal?: AbortSignal;
            onBatch: (updates: Record<string, ModelEffortOptions>) => void;
          }) => {
            if (prewarmOpts.models.length === 0 || prewarmOpts.signal?.aborted) return { complete: true };
            const mergedEnv = prewarmOpts.env ? { ...options.env, ...prewarmOpts.env } : options.env;
            if (deferNativeAgy(mergedEnv, prewarmOpts.extraArgs)) return { complete: false };
            const launch = await resolveAgentLaunch(
              config.id,
              config.command,
              { ...options, env: mergedEnv },
              prewarmOpts.binaryOverride,
            );
            if (!launch) return { complete: false };
            const env = prewarmOpts.env ? { ...launch.env, ...prewarmOpts.env } : launch.env;
            return withDiscoveryPriority(() =>
              discover(
                launch.binary,
                "catalog",
                {
                  env,
                  ...(prewarmOpts.extraArgs?.length ? { extraArgs: prewarmOpts.extraArgs } : {}),
                  ...(prewarmOpts.signal ? { signal: prewarmOpts.signal } : {}),
                },
                async (session, isolated) => {
                  const init = await session.probeInitialize();
                  return session.prewarmEfforts(
                    init,
                    isolated,
                    prewarmOpts.models,
                    prewarmOpts.onBatch,
                    prewarmOpts.signal,
                  );
                },
              ),
            );
          },
        }
      : {}),
    probe: (
      signal?: AbortSignal,
      envOverride?: NodeJS.ProcessEnv,
      probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null },
    ): Promise<Readiness> =>
      probeCli({
        ...options,
        env: envOverride ? { ...options.env, ...envOverride } : options.env,
        executor: config.id,
        name: config.name,
        command: config.command,
        loginCommand: config.loginCommand,
        ...(probeOptions?.binaryOverride !== undefined ? { explicitBinary: probeOptions.binaryOverride } : {}),
        ...(config.staticVersion !== undefined ? { staticVersion: config.staticVersion } : {}),
        preferHandshakeVersion: config.preferHandshakeVersion ?? false,
        loginTimeoutMs: loginBudgetMs,
        ...(signal ? { signal } : {}),
        login: async (binary, env, sig): Promise<ProbeLoginReport> => {
          const gateway = await prepareGateway({ env, extraArgs: probeOptions?.extraArgs ?? [] }, "probe", sig);
          const now = Date.now();
          const buildDefaultAuth = (state: ProbeLoginReport["state"]): ExecutorAuthInfo => ({
            topology: config.authTopology ?? "single-account",
            state:
              state === "ready"
                ? "authenticated"
                : state === "partial"
                  ? "partial"
                  : state === "needs-login"
                    ? "unauthenticated"
                    : "unknown",
            accounts: [],
            activeAccountId: null,
            canSwitchAccount: false,
            canLogout: Boolean(config.logoutArgs?.length || config.logout),
            supportsIsolatedProfiles: config.supportsIsolatedProfiles ?? true,
            methods: defaultMethods,
            manualCommand: config.loginCommand,
            lastCheckedAt: now,
          });

          const runParallelDiscovery = Boolean(
            config.parallelLoginAndCatalog && config.probeLogin && config.modelCatalog && !sig?.aborted,
          );
          const catalogBudgetMs = config.catalogTimeoutMs ?? 12_000;
          const busy = (loadavg()[0] ?? 0) > availableParallelism();
          const discoverBudgetMs = Math.min(loginBudgetMs - 3_000, 2 * catalogBudgetMs + (busy ? 16_000 : 6_000));
          const discoverCtrl = new AbortController();
          const discoverySignal = sig ? AbortSignal.any([sig, discoverCtrl.signal]) : discoverCtrl.signal;
          const check: Promise<ProbeLoginReport> = config.probeLogin
            ? config.probeLogin(binary, env, sig, probeOptions?.extraArgs)
            : Promise.resolve({ state: "unknown" });
          // Release a handshake waiting on a login helper even if that helper ignores cancellation.
          const login =
            runParallelDiscovery && sig
              ? Promise.race([
                  check,
                  aborted(sig, discoverCtrl).then(() => {
                    throw sig.reason;
                  }),
                ])
              : check;
          const needsCatalog = (report: ProbeLoginReport) =>
            config.modelCatalog && !report.models?.length && report.state !== "needs-login" && !sig?.aborted;

          let lastInit: AcpInitSnapshot | null = null;
          const startDiscovery = async (budget: number) => {
            const timer = setTimeout(() => {
              discoverCtrl.abort(new Error(`acp discovery timed out after ${budget}ms`));
            }, budget);
            timer.unref?.();
            try {
              return await discover(
                binary,
                "catalog",
                { env: gateway.env, extraArgs: [...gateway.extraArgs], signal: discoverySignal },
                async (session, isolated) => {
                  const init = await session.probeInitialize(budget);
                  lastInit = init;
                  // Overlap the cold launch with login. A signed-out or already populated
                  // profile needs this handshake, but must not create a native session.
                  if (!needsCatalog(await login)) return { init, catalog: null };
                  discoverySignal.throwIfAborted();
                  const sweepOpts =
                    config.inlineEffortSweep && !busy
                      ? { ...config.inlineEffortSweep, signal: discoverySignal }
                      : undefined;
                  const catalog = await withTimeout(
                    session.discoverCatalog(init, isolated, undefined, sweepOpts),
                    catalogBudgetMs + (config.inlineEffortSweep?.maxBudgetMs ?? 0),
                    "acp catalog",
                  );
                  return { init, catalog };
                },
              );
            } finally {
              clearTimeout(timer);
            }
          };

          const parallel = runParallelDiscovery ? startDiscovery(discoverBudgetMs) : null;
          // Observe an early handshake rejection while the native login command is in flight.
          parallel?.catch(() => {});
          let report: ProbeLoginReport;
          try {
            report = await login;
          } catch (error) {
            discoverCtrl.abort();
            await parallel?.catch(() => {});
            throw error;
          }
          if (sig?.aborted) {
            await parallel?.catch(() => {});
            return report;
          }

          if (!report.auth) {
            report = { ...report, auth: buildDefaultAuth(report.state) };
          }

          const applyRateLimits = (
            accounts: AccountSummary[],
            liveRateLimits: RateLimitSummary | null,
          ): AccountSummary[] => {
            if (!liveRateLimits || accounts.length === 0) return accounts;
            return accounts.map((acct, index) =>
              index === 0 && !acct.rateLimits
                ? {
                    ...acct,
                    rateLimits: liveRateLimits,
                    ...(liveRateLimits.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
                  }
                : acct,
            );
          };

          const rateLimitPromise =
            config.readRateLimits && report.state !== "needs-login" && !sig?.aborted
              ? config.readRateLimits(binary, env, sig, probeOptions?.extraArgs).catch(() => null)
              : Promise.resolve(null);

          if (needsCatalog(report)) {
            const discovery = parallel ?? startDiscovery(discoverBudgetMs);
            const enrich = config.enrichCatalogEfforts
              ? config.enrichCatalogEfforts(binary, env, discoverySignal, probeOptions?.extraArgs).catch(() => null)
              : Promise.resolve(null);
            try {
              const [{ init, catalog }, enrichedEfforts, liveRateLimits] = await Promise.all([
                discovery,
                enrich,
                rateLimitPromise,
              ]);
              if (!catalog) return report;
              report = {
                ...report,
                ...(init.agentVersion ? { version: init.agentVersion } : {}),
                capabilities: mergeDynamicCapabilities(baseCapabilities, init, {
                  offersCompact: catalog.offersCompact,
                }),
                ...(report.auth
                  ? {
                      auth: {
                        ...report.auth,
                        methods: mergeAcpAuthMethods(report.auth.methods, init.authMethods),
                        ...(init.supportsLogout ? { canLogout: true } : {}),
                      },
                    }
                  : {}),
              };
              let finalModels = catalog.models;
              let allEffortsPopulated = catalog.allEffortsPopulated;
              if (enrichedEfforts && finalModels.length > 0) {
                let matchedAny = false;
                finalModels = finalModels.map((m) => {
                  const found = enrichedEfforts[m.id];
                  if (!found) return m;
                  matchedAny = true;
                  const supportsFast =
                    m.supportsFast === true || found.supportsFast === true ? true : found.supportsFast;
                  if (m.efforts.length > 0) {
                    return supportsFast !== undefined ? { ...m, supportsFast } : m;
                  }
                  return {
                    ...m,
                    efforts: found.efforts,
                    defaultEffort: found.defaultEffort,
                    ...(supportsFast !== undefined ? { supportsFast } : {}),
                    ...(found.efforts.length === 0 ? { effortsKnown: true } : {}),
                  };
                });
                if (matchedAny && finalModels.every((m) => m.efforts.length > 0 || m.effortsKnown === true)) {
                  allEffortsPopulated = true;
                }
              }
              const hasFastTier = catalog.hasFastTier || finalModels.some((m) => m.supportsFast === true);
              if (hasFastTier) {
                finalModels = finalModels.map((m) =>
                  m.supportsFast === undefined ? { ...m, supportsFast: false } : m,
                );
              }
              const baseProbeCaps = report.capabilities ?? baseCapabilities;
              const roModes = config.modes["read-only"];
              const capabilities = {
                ...baseProbeCaps,
                ...(!config.custom && catalog.offersPlan && Array.isArray(roModes) && roModes[0] === "plan"
                  ? { readOnlyEnforcement: "plan" as const }
                  : {}),
                ...(catalog.derivedFamilyEfforts || allEffortsPopulated
                  ? { modelEffortOptions: false }
                  : config.dynamicModelEffortOptions
                    ? { modelEffortOptions: Boolean(catalog.hasThoughtLevel && catalog.canProbeEfforts) }
                    : {}),
                ...(hasFastTier ? { fastTier: true } : {}),
              };
              const prevAuth = report.auth as ExecutorAuthInfo;
              let accounts = prevAuth.accounts;
              const gatewayId = !config.custom && env[MAGPIE_ACP_URL_ENV] ? env[MAGPIE_ACP_BINDING_ENV] : undefined;
              if (gatewayId) {
                // Preserve the exact wire ID for selection. Give all Magpie groups their account provider
                // so clients do not offer sign-in for the already connected custom_provider:magpie prefix.
                finalModels = finalModels.map((model) =>
                  /^(?:custom_provider:|custom:)?magpie\//.test(model.id) ? { ...model, provider: "magpie" } : model,
                );
                accounts = [
                  {
                    id: gatewayId,
                    provider: "magpie",
                    source: "host_vault",
                    authKind: "custom_gateway",
                    status: "active",
                    isActive: true,
                    displayName: "Magpie",
                    endpoint: env[MAGPIE_ACP_URL_ENV] ?? null,
                    email: null,
                    orgOrWorkspace: null,
                    plan: null,
                    expiresAt: null,
                    rateLimits: null,
                  },
                ];
              }
              if (config.id === "agy") {
                if (accounts.length === 0) {
                  accounts = [
                    {
                      id: "agy-account",
                      provider: "google",
                      source: "native_store",
                      authKind: "subscription_oauth",
                      status: liveRateLimits?.ordinaryUsageAllowed === false ? "rate_limited" : "active",
                      email: null,
                      displayName: "Antigravity Account",
                      orgOrWorkspace: null,
                      plan: catalog.tierPlan,
                      endpoint: null,
                      expiresAt: null,
                      rateLimits: liveRateLimits,
                      isActive: true,
                    },
                  ];
                } else {
                  accounts = accounts.map((acct, index) => {
                    if (index !== 0) return acct;
                    const nextRl = acct.rateLimits ?? liveRateLimits;
                    return {
                      ...acct,
                      ...(catalog.tierPlan && !acct.plan ? { plan: catalog.tierPlan } : {}),
                      ...(nextRl ? { rateLimits: nextRl } : {}),
                      ...(nextRl?.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
                    };
                  });
                }
              } else {
                accounts = applyRateLimits(accounts, liveRateLimits);
              }
              report = {
                ...report,
                ...(capabilities ? { capabilities } : {}),
                state: report.state === "unknown" ? "ready" : report.state,
                models: finalModels,
                auth: {
                  ...prevAuth,
                  accounts,
                  activeAccountId: gatewayId ?? prevAuth.activeAccountId ?? accounts[0]?.id ?? null,
                  ...(gatewayId ? { canLogout: true, canSwitchAccount: false } : {}),
                  state: prevAuth.state === "unknown" ? "authenticated" : prevAuth.state,
                },
              };
            } catch (error) {
              if (error instanceof IsolationError) throw error;
              const failedInit = lastInit as AcpInitSnapshot | null;
              if (failedInit) {
                report = {
                  ...report,
                  ...(failedInit.agentVersion ? { version: failedInit.agentVersion } : {}),
                  capabilities: mergeDynamicCapabilities(baseCapabilities, failedInit),
                  ...(report.auth
                    ? {
                        auth: {
                          ...report.auth,
                          methods: mergeAcpAuthMethods(report.auth.methods, failedInit.authMethods),
                          ...(failedInit.supportsLogout ? { canLogout: true } : {}),
                        },
                      }
                    : {}),
                };
              }
              if (error instanceof AgentError && error.code === "auth_required") {
                return {
                  state: "needs-login",
                  message:
                    !config.custom && config.id === "factory-droid"
                      ? "Sign in to Factory or supply a Factory API key. Custom models still require Factory authentication."
                      : error.message,
                  models:
                    gateway.models ??
                    (!config.custom && config.id === "factory-droid" ? await readDroidGatewayCatalog(env) : []),
                  ...(report.version ? { version: report.version } : {}),
                  ...(report.capabilities ? { capabilities: report.capabilities } : {}),
                  auth: {
                    ...(report.auth as ExecutorAuthInfo),
                    state: "unauthenticated",
                    accounts: [],
                    activeAccountId: null,
                  },
                };
              }
              const liveRateLimits = await rateLimitPromise;
              if (liveRateLimits && report.auth) {
                const accounts = applyRateLimits(report.auth.accounts, liveRateLimits);
                if (accounts !== report.auth.accounts) {
                  report = {
                    ...report,
                    auth: {
                      ...report.auth,
                      accounts,
                    },
                  };
                }
              }
              // A local credential file alone cannot confirm that the runtime starts.
              // Preserve partial readiness only after a successful initialize.
              if (error instanceof AgentError && error.code === "unsupported") {
                // A non-isolated Agent without session/delete must not leave probe sessions behind.
                report.capabilities = {
                  ...(report.capabilities ?? baseCapabilities),
                  modelCatalog: false,
                  modelEffortOptions: false,
                };
              } else {
                const signedIn = report.state === "ready" || report.state === "partial";
                report = {
                  ...report,
                  state: failedInit && signedIn ? "partial" : "error",
                  probeFailure: failedInit ? "catalog" : "handshake",
                  message: errorMessage(discoverySignal.reason ?? error) || `${config.name} discovery failed`,
                };
              }
            } finally {
              discoverCtrl.abort();
              await Promise.allSettled([discovery, enrich]);
            }
          } else {
            // Keep native version and login methods even without a model catalog.
            const initPromise = (parallel ?? startDiscovery(catalogBudgetMs))
              .then(({ init }) => init)
              .catch((error: unknown) => {
                if (error instanceof IsolationError) throw error;
                return null;
              });

            const [init, liveRateLimits] = await Promise.all([initPromise, rateLimitPromise]);
            const prevAuth = report.auth as ExecutorAuthInfo;
            const accounts = applyRateLimits(prevAuth.accounts, liveRateLimits);
            if (init) {
              const mergedMethods = mergeAcpAuthMethods(prevAuth.methods, init.authMethods);
              report = {
                ...report,
                ...(init.agentVersion ? { version: init.agentVersion } : {}),
                capabilities: mergeDynamicCapabilities(baseCapabilities, init),
                auth: {
                  ...prevAuth,
                  accounts,
                  methods: mergedMethods,
                  ...(init.supportsLogout ? { canLogout: true } : {}),
                },
              };
            } else if (accounts !== prevAuth.accounts) {
              report = {
                ...report,
                auth: {
                  ...prevAuth,
                  accounts,
                },
              };
            }
          }
          return report;
        },
      }),
    auth: {
      async startProtocolLogin({ methodId, env, extraArgs }): Promise<AgentProtocolLoginHandle> {
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
        if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
        const merged = { ...launch.env, ...env };
        const session = new AcpSession(
          config,
          launch.binary,
          {
            cwd: resolveSafeTempDir(merged),
            model: null,
            effort: null,
            permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
            extraArgs,
          },
          merged,
        );
        const completed = session
          .authenticate(methodId)
          .then(() => ({ success: true, error: null }))
          .catch((error: unknown) => ({ success: false, error: errorMessage(error) }));
        return {
          browserUrl: null,
          deviceCode: null,
          completed,
          cancel: async () => session.close(),
        };
      },
      ...(switchAccount
        ? {
            async switchAccount({ accountId, provider, workspaceAccountId, env, extraArgs }) {
              const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
              if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
              const merged = { ...launch.env, ...env };
              await switchAccount(
                launch.binary,
                { accountId, provider: provider ?? null, workspaceAccountId: workspaceAccountId ?? null },
                merged,
                extraArgs,
              );
            },
          }
        : {}),
      async logout({ provider, accountId, env, extraArgs }) {
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
        if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
        const merged = { ...launch.env, ...env };
        if (config.logout) {
          await config.logout(
            launch.binary,
            { provider: provider ?? null, accountId: accountId ?? null },
            merged,
            extraArgs,
          );
          return;
        }
        if (config.logoutArgs?.length) {
          const res = await runCommand(launch.binary, [...config.logoutArgs, ...(extraArgs ?? [])], {
            env: merged,
            timeoutMs: 10_000,
          });
          if (res.ok) return;
        }
        const session = new AcpSession(
          config,
          launch.binary,
          {
            cwd: resolveSafeTempDir(merged),
            model: null,
            effort: null,
            permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
            extraArgs,
          },
          merged,
        );
        await session.logoutProtocol();
      },
      ...(readRateLimitsFn
        ? {
            async readRateLimits(env, extraArgs, signal, request) {
              if (signal?.aborted) return null;
              const mergedInput = { ...options.env, ...env };
              if (request?.background && deferNativeAgy(mergedInput, extraArgs)) return null;
              const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env: mergedInput });
              if (!launch) return null;
              return readRateLimitsFn(launch.binary, { ...launch.env, ...mergedInput }, signal, extraArgs).catch(
                () => null,
              );
            },
          }
        : {}),
      async probeProfile(env, extraArgs, signal) {
        if (!config.custom && (config.id === "factory-droid" || config.id === "minimax-code")) {
          // These runtimes report account status over ACP, without a separate login command.
          const report = await adapter.probe(signal, env, extraArgs ? { extraArgs } : {});
          return {
            state: report.auth?.state ?? (report.status === "needs-login" ? "unauthenticated" : "unknown"),
            account: report.auth?.accounts.find((a) => a.isActive) ?? null,
          };
        }
        if (!config.probeLogin) return { state: "unknown", account: null };
        const mergedInput = { ...options.env, ...env };
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env: mergedInput });
        if (!launch) return { state: "unknown", account: null };
        const merged = { ...launch.env, ...mergedInput };
        const report = await config.probeLogin(launch.binary, merged, signal, extraArgs);
        let account = report.auth?.accounts[0] ?? null;
        if (config.readRateLimits && account && !account.rateLimits && report.state !== "needs-login") {
          const rl = await config.readRateLimits(launch.binary, merged, signal, extraArgs).catch(() => null);
          if (rl) {
            account = {
              ...account,
              rateLimits: rl,
              ...(rl.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
            };
          }
        }
        return {
          state:
            report.auth?.state ??
            (report.state === "ready"
              ? "authenticated"
              : report.state === "needs-login"
                ? "unauthenticated"
                : "unknown"),
          account,
        };
      },
    },
    start: (opts) => open(opts, null),
    resume: (ref, opts) => open(opts, ref.nativeId),
    fork: (ref, opts) => open(opts, null, ref.nativeId, Boolean(opts.forkOnly)),
    async listCommands(cwd, opts): Promise<SlashCommand[]> {
      const launch = await resolveAgentLaunch(config.id, config.command, options, opts?.binaryOverride);
      if (!launch) return [];
      let env: NodeJS.ProcessEnv = opts?.env ? { ...launch.env, ...opts.env } : launch.env;
      let extraArgs: string[] = opts?.extraArgs ? [...opts.extraArgs] : [];
      let grokPluginDir: string | null = null;
      if (opts?.library) {
        if (config.id === "opencode" || (!config.custom && config.id === "kilo")) {
          env = await stageOpenCodeLibrary(opts.library, env, config.id);
        } else if (!config.custom && (config.id === "factory-droid" || config.id === "minimax-code")) {
          const staged = await stageAcpPromptFile(opts.library, env, config.id);
          env = staged.env;
          extraArgs.push(...staged.args);
        } else if (config.id === "gemini") {
          env = await stageGeminiLibrary(opts.library, env);
        } else if (config.id === "copilot") {
          const staged = await stageCopilotLibrary(opts.library, env);
          env = staged.env;
          extraArgs = [...extraArgs, ...staged.args];
        } else if (config.id === "omp") {
          const staged = await stageOmpLibrary(opts.library, env);
          env = staged.env;
          extraArgs = [...extraArgs, ...staged.extraArgs];
        } else if (config.id === "qoder" || config.id === "codebuddy") {
          const staged = await stageClaudePluginAcpLibrary(opts.library, env, config.id);
          env = staged.env;
          extraArgs = [...extraArgs, ...staged.extraArgs];
        } else if (config.id === "grok") {
          const staged = await stageGrokLibrary(opts.library, env);
          env = staged.env;
          grokPluginDir = staged.pluginDir;
        } else {
          env = await stageGenericAcpLibrary(opts.library, env, config.id);
        }
      }
      return discover(
        launch.binary,
        "commands",
        {
          cwd,
          env,
          ...(extraArgs.length ? { extraArgs } : {}),
          ...(grokPluginDir ? { grokPluginDir } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
        (session, isolated) => session.discoverCommands(isolated, opts?.signal),
      );
    },
    async listNativeSessions(cwd, opts): Promise<NativeSessionSummary[]> {
      if (opts?.signal?.aborted) return [];
      const { env } = await prepareGateway(
        { env: opts?.env ? { ...options.env, ...opts.env } : options.env, extraArgs: opts?.extraArgs ?? [] },
        "history",
        opts?.signal,
      );
      const limit = opts?.limit ?? 30;
      const scope = opts?.scope ?? "workspace";
      if (!config.custom && (config.id === "gemini" || config.id === "codebuddy")) {
        const fromFiles = await listTranscriptSessions(
          config.id,
          env,
          scope === "all" ? null : cwd,
          limit,
          opts?.signal,
        );
        if (fromFiles.length || opts?.signal?.aborted) return fromFiles;
      }
      if (
        !config.custom &&
        (config.id === "kilo" || config.id === "minimax-code" || config.id === "cline") &&
        opts?.queryReadOnlySqlite
      ) {
        const sessions = await listSqliteSessions(
          config.id,
          env,
          scope === "all" ? null : cwd,
          limit,
          opts.queryReadOnlySqlite,
          opts.signal,
        );
        if (sessions !== null) return sessions;
      }
      if (config.id === "agy") {
        const diskMatched = await discoverAgyDiskSessions(cwd, env, opts?.extraArgs ?? [], {
          limit,
          scope,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.queryReadOnlySqlite ? { queryReadOnlySqlite: opts.queryReadOnlySqlite } : {}),
        }).catch(() => []);
        if (diskMatched.length > 0 || !env[binaryOverrideVar(config.id)]) return diskMatched;
      }
      if (config.id === "grok") {
        const targetCwd = scope === "workspace" ? await normalizeCwdKey(cwd) : null;
        const discovered = await discoverDiskNativeSessions(
          [{ executor: "grok", rootDir: resolveGrokSessionsRoot(env), profileName: null }],
          {
            limitPerExecutor: scope === "all" ? limit : Math.max(limit * 4, 120),
            ...(opts?.signal ? { signal: opts.signal } : {}),
          },
        ).catch(() => []);
        const matched: NativeSessionSummary[] = [];
        const normalizedCwdCache = new Map<string, Promise<string>>();
        const resolveCwdKey = (dir: string) => {
          let p = normalizedCwdCache.get(dir);
          if (!p) {
            p = normalizeCwdKey(dir);
            normalizedCwdCache.set(dir, p);
          }
          return p;
        };
        for (const session of discovered) {
          if (targetCwd) {
            if (!session.cwd) continue;
            if ((await resolveCwdKey(session.cwd)) !== targetCwd) continue;
          }
          matched.push({
            executor: session.executor,
            nativeId: session.nativeId,
            title: session.title,
            cwd: session.cwd,
            updatedAt: session.updatedAt,
            turnCount: session.turnCount,
            preview: session.preview,
          });
          if (matched.length >= limit) break;
        }
        if (matched.length > 0 || !env[binaryOverrideVar(config.id)]) return matched;
      }
      if (opts?.signal?.aborted) return [];
      const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
      if (!launch || opts?.signal?.aborted) return [];
      const session = new AcpSession(
        config,
        launch.binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
          ...(opts?.extraArgs?.length ? { extraArgs: opts.extraArgs } : {}),
        },
        { ...launch.env, ...env },
      );
      return session.listSessions(scope === "all" ? null : cwd, limit, opts?.signal);
    },
    async readNativeHistory(ref, cwd, envOverride, extraArgs): Promise<NativeHistoryTurn[]> {
      const env = envOverride ? { ...options.env, ...envOverride } : options.env;
      if (config.id === "agy") {
        const diskTurns = await readAgyDiskHistory(ref.nativeId, env, extraArgs ?? [], cwd);
        if (diskTurns !== null) return diskTurns;
      }
      if (config.id === "grok") {
        const disk = await readDiskNativeHistoryPage({
          executor: "grok",
          nativeId: ref.nativeId,
          cwd,
          limit: 500,
          env,
        });
        if (disk.sourceBytes !== null) return disk.turns;
      }
      const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
      if (!launch) return [];
      const mergedEnv = { ...launch.env, ...env };
      if (config.isolateDiscovery || config.id === "gemini" || config.id === "opencode") {
        return discover(
          launch.binary,
          "history",
          { nativeId: ref.nativeId, cwd, env: mergedEnv, ...(extraArgs?.length ? { extraArgs } : {}) },
          (session) => session.readHistory(ref.nativeId),
        );
      }
      const session = new AcpSession(
        config,
        launch.binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
          ...(extraArgs?.length ? { extraArgs } : {}),
        },
        mergedEnv,
      );
      return session.readHistory(ref.nativeId);
    },
    ...(config.id === "grok" || config.id === "agy"
      ? {
          async readNativeHistoryPage(
            ref: NativeRef,
            cwd: string,
            opts?: {
              beforeTurn?: number;
              limit?: number;
              filePath?: string | null;
              env?: NodeJS.ProcessEnv;
              extraArgs?: string[];
            },
          ) {
            const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
            if (config.id === "agy") {
              const diskTurns = await readAgyDiskHistory(ref.nativeId, env, opts?.extraArgs ?? [], cwd);
              if (diskTurns !== null) {
                return paginateNativeHistoryTurns(diskTurns, {
                  ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
                  ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
                  truncatedLargeFile: false,
                  sourceBytes: null,
                });
              }
            } else {
              const disk = await readDiskNativeHistoryPage({
                executor: "grok",
                nativeId: ref.nativeId,
                filePath: opts?.filePath ?? null,
                cwd,
                ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
                ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
                env,
              });
              if (disk.sourceBytes !== null) return disk;
            }
            const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
            let turns: NativeHistoryTurn[] = [];
            if (launch) {
              const mergedEnv = { ...launch.env, ...env };
              turns = config.isolateDiscovery
                ? await discover(
                    launch.binary,
                    "history",
                    {
                      nativeId: ref.nativeId,
                      cwd,
                      env: mergedEnv,
                      ...(opts?.extraArgs?.length ? { extraArgs: opts.extraArgs } : {}),
                    },
                    (session) => session.readHistory(ref.nativeId),
                  )
                : await new AcpSession(
                    config,
                    launch.binary,
                    {
                      cwd,
                      model: null,
                      effort: null,
                      permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
                      ...(opts?.extraArgs?.length ? { extraArgs: opts.extraArgs } : {}),
                    },
                    mergedEnv,
                  ).readHistory(ref.nativeId);
            }
            return paginateNativeHistoryTurns(turns, {
              ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
              ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
              truncatedLargeFile: false,
              sourceBytes: null,
            });
          },
        }
      : {}),
  };
  return adapter;
}
