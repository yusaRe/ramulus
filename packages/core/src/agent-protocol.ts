// Contract between the Host and Agent adapters (packages/agents & packages/engine).
// See docs/en/architecture/agent-integration.md and native-capabilities.md.
import { z } from "zod";
import { type AccountSummary, ExecutorAuthInfo, type RateLimitSummary } from "./accounts.ts";
import { AgentManifestSummary, InstallProvenance, NativeEnvironmentInfo } from "./agent-manifest.ts";
import { AgentSoftwareStatus } from "./agent-software.ts";
import { ApprovalRiskView } from "./approval.ts";
import { TurnOrigin } from "./auto-resume.ts";
import { LibraryAdoption, type LibraryLaunch } from "./library.ts";
import { ExecutorId, Id, NativeGoal, type NativeGoalAction, NativeRef, PermissionMode } from "./model.ts";
import { SkillInjectionMode } from "./skills.ts";

export const ReadinessStatus = z.enum([
  "probing",
  "ready",
  "partial",
  "needs-login",
  "not-installed",
  "unsupported",
  "error",
]);
export type ReadinessStatus = z.infer<typeof ReadinessStatus>;

export const ModelOption = z.object({
  id: z.string(),
  label: z.string(),
  /** Concrete underlying model ID when `id` is a runtime alias such as Claude Code's "default". */
  resolvedModel: z.string().nullable().optional(),
  /** Provider ID for multi-provider executors (e.g. "anthropic", "openai", "magpie"). */
  provider: z.string().nullable().optional(),
  /** Native reasoning-effort values this model accepts, if any. */
  efforts: z.array(z.string()),
  defaultEffort: z.string().nullable(),
  /** True when `efforts` was verified (distinguishes verified empty `[]` from unprobed dynamic models). */
  effortsKnown: z.boolean().optional(),
  /** Whether the model natively supports Fast service tier (e.g. Codex Fast). */
  supportsFast: z.boolean().optional(),
  isDefault: z.boolean(),
});
export type ModelOption = z.infer<typeof ModelOption>;
export const ModelEffortOptions = ModelOption.pick({ efforts: true, defaultEffort: true, supportsFast: true });
export type ModelEffortOptions = z.infer<typeof ModelEffortOptions>;

export const Readiness = z.object({
  status: ReadinessStatus,
  version: z.string().nullable(),
  binary: z.string().nullable(),
  /** User-language explanation when not ready. */
  message: z.string().nullable(),
  /** Native login command to show as a fallback, e.g. "codex login". */
  loginCommand: z.string().nullable(),
  models: z.array(ModelOption),
  /** Failed discovery stage. A successful but empty read may still use a previous catalog. */
  probeFailure: z.enum(["version-timeout", "handshake", "catalog", "timeout"]).optional(),
  /** Older catalog shown while rechecking or after an inconclusive read. Never grants readiness. */
  catalogFallback: z
    .object({
      reason: z.enum(["rechecking", "failed", "empty", "reduced"]),
      verifiedAt: z.number().nonnegative(),
    })
    .optional(),
  /** When a visible client should ask the Host to recheck a populated catalog. */
  catalogExpiresAt: z.number().nonnegative().optional(),
  /** Host content digest of the complete catalog, also carried by compact projections. */
  modelRevision: z.string().optional(),
  /** True when `models` was projected to a compact subset (default + active) and full list is fetched via `/api/executors/models`. */
  modelsOmitted: z.boolean().optional(),
  /** Total available model count before compact snapshot projection. */
  modelCount: z.number().int().nonnegative().optional(),
  provenance: InstallProvenance.nullable().optional(),
  auth: ExecutorAuthInfo.optional(),
  environment: NativeEnvironmentInfo.nullable().optional(),
  /** Dynamic capabilities discovered during protocol probe, overriding static defaults when present. */
  capabilities: z.lazy(() => AgentCapabilities).optional(),
});
export type Readiness = z.infer<typeof Readiness>;

export const AttachmentCapabilities = z.object({
  images: z.boolean(),
  files: z.boolean(),
});
export type AttachmentCapabilities = z.infer<typeof AttachmentCapabilities>;

export const AgentCapabilities = z.object({
  permissionRequests: z.boolean(),
  /** Composer permission-chip options this Agent can express natively. */
  permissionModes: z.array(PermissionMode),
  questions: z.boolean(),
  plans: z.boolean(),
  cancel: z.boolean(),
  /** Can inject input into a running turn (引导). */
  steer: z.boolean(),
  resume: z.boolean(),
  fork: z.boolean(),
  /** Whether this executor natively supports forking from a specific earlier turn/entry. */
  forkFromTurn: z.boolean().optional(),
  /** Whether native fork persists a new session immediately ("eager") or materializes on first turn ("deferred"). */
  forkMaterialization: z.enum(["eager", "deferred"]).optional(),
  /** Whether an already-open session can fork a child without transferring a writer lock. */
  warmFork: z.boolean().optional(),
  /** Whether a native fork can move safely to a different working directory (worktree). */
  portableCwdFork: z.boolean().optional(),
  modelCatalog: z.boolean(),
  /** The Agent advertises effort options after activating an individual model. */
  modelEffortOptions: z.boolean().optional(),
  /** Honest declaration of how Ramulus delivers process-scoped Skills to this executor. */
  skillInjectionMode: SkillInjectionMode.optional(),
  /** Whether this executor accepts process-scoped native subagent definitions. */
  nativeSubagents: z.boolean().optional(),
  /** Whether this executor accepts native image attachments in user turns. */
  imageInput: z.boolean().optional(),
  /** Whether this executor accepts native file/resource attachments in user turns. */
  fileAttachment: z.boolean().optional(),
  /** Native context compaction support. */
  compact: z.boolean().optional(),
  /** Native multimodal attachment capabilities. */
  attachments: AttachmentCapabilities.optional(),
  /** Native Fast tier support (e.g. Codex Fast). */
  fastTier: z.boolean().optional(),
  /** Native session listing / history reading support. */
  nativeSessions: z.boolean().optional(),
  /** Native subagent streaming visibility. */
  subagents: z.boolean().optional(),
  /** Native slash-command / skill discovery support. */
  slashCommands: z.boolean().optional(),
  /** Native code review RPC support (e.g. Codex `review/start`). */
  review: z.boolean().optional(),
  /** Structured goal state and lifecycle controls, distinct from a native slash command. */
  goals: z.boolean().optional(),
  /** Can report a structured goal without necessarily implementing goal controls. */
  goalState: z.boolean().optional(),
  /** Native session title updates or native title generation support. */
  nativeTitles: z.boolean().optional(),
  /** Native session rename write-back support (e.g. Codex `thread/name/set`, Claude `rename_session`, Pi `set_session_name`, Devin `_cognition.ai/session/rename`). */
  renameNativeSession: z.boolean().optional(),
  /** Native MCP transport support advertised by the Agent protocol (used by Host MCP router). */
  mcpCapabilities: z
    .object({
      http: z.boolean().optional(),
      sse: z.boolean().optional(),
    })
    .optional(),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

export const ExecutorInfo = z.object({
  id: ExecutorId,
  name: z.string(),
  kind: z.enum(["builtin", "external"]),
  /** Human-readable protocol label, e.g. "app-server JSON-RPC", "ACP". */
  protocol: z.string(),
  manifest: AgentManifestSummary.optional(),
  readiness: Readiness,
  auth: ExecutorAuthInfo.optional(),
  installation: AgentSoftwareStatus.optional(),
  environment: NativeEnvironmentInfo.nullable().optional(),
  capabilities: AgentCapabilities,
});
export type ExecutorInfo = z.infer<typeof ExecutorInfo>;

/** A compact omission only requires hydration. Never infer authorization from a cached list. */
export function executorCatalogNeedsRefresh(exec: ExecutorInfo, now: number): boolean {
  const r = exec.readiness;
  if (r.status === "probing") return true;
  if (!exec.capabilities.modelCatalog || exec.auth?.state === "unauthenticated") return false;
  if (r.status === "error") return true;
  if (r.status !== "ready" && r.status !== "partial") return false;
  return Boolean(
    r.probeFailure ||
      r.catalogFallback ||
      (!r.modelsOmitted && !r.models.length) ||
      (r.catalogExpiresAt !== undefined && now >= r.catalogExpiresAt),
  );
}

export const Mention = z.object({
  kind: z.enum(["file", "agent", "worktree", "skill", "command", "terminal", "browser", "computer"]),
  /** Workspace-relative path, Agent id, Workspace/Worktree id, Skill name, Slash command name, or Runtime session URI. */
  ref: z.string(),
  label: z.string(),
  /** Optional wire invocation token (e.g. "/skill:cua-driver" for Pi); never carries filesystem paths. */
  invokeText: z.string().optional(),
  /** Optional Git status code when picked from `#` changed-file trigger. */
  gitStatus: z.enum(["A", "M", "D", "T", "U"]).optional(),
});
export type Mention = z.infer<typeof Mention>;

export const ReviewTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch: z.string().trim().min(1).max(200) }),
  z.object({
    type: z.literal("commit"),
    sha: z.string().trim().min(4).max(64),
    title: z.string().trim().max(240).nullable().optional(),
  }),
  z.object({ type: z.literal("custom"), instructions: z.string().trim().min(1).max(8_000) }),
]);
export type ReviewTarget = z.infer<typeof ReviewTarget>;

export const SlashCommandSource = z.enum([
  "ramulus_action",
  "ui_control",
  "agent_builtin",
  "agent_extension",
  "agent_prompt",
  "agent_skill",
  "library_skill",
]);
export type SlashCommandSource = z.infer<typeof SlashCommandSource>;

export const SlashCommandExecution = z.enum(["host_action", "ui_control", "prompt", "structured_skill"]);
export type SlashCommandExecution = z.infer<typeof SlashCommandExecution>;

export const SlashCommandHostAction = z.enum(["compact", "fork", "reset_session", "review", "goal", "rename"]);
export type SlashCommandHostAction = z.infer<typeof SlashCommandHostAction>;

export const SlashCommandUiControl = z.enum(["model", "effort", "fast", "permissions", "context"]);
export type SlashCommandUiControl = z.infer<typeof SlashCommandUiControl>;

export const SlashCommandBehavior = z.enum(["insert_chip", "arm_command"]);
export type SlashCommandBehavior = z.infer<typeof SlashCommandBehavior>;

export const SlashCommand = z.object({
  id: z.string().min(1),
  /** Canonical slash trigger name without leading slash (e.g. "compact", "code-review", "cua-driver"). */
  name: z.string().min(1),
  /** Exact wire token emitted into prompt text when different from `/${name}` (e.g. "/skill:cua-driver" for Pi). */
  invokeText: z.string().optional(),
  /** Optional human display title (e.g. Codex SkillInterface.displayName). */
  displayName: z.string().nullable().optional(),
  description: z.string(),
  /** Optional argument syntax hint displayed inline and in the trigger popover. */
  argumentHint: z.string().nullable().optional(),
  /** Alternative trigger names / aliases matched during fuzzy filtering. */
  aliases: z.array(z.string()).optional(),
  source: SlashCommandSource,
  execution: SlashCommandExecution,
  /** Provenance/scope metadata (e.g. "user", "project", "repo", "global", "library", "builtin", or vendor category). */
  scope: z.string().nullable().optional(),
  /** Host/adapter-internal absolute native path (e.g. Codex SKILL.md); always stripped before leaving the Host. */
  nativePath: z.string().nullable().optional(),
  /** Activation depends on native tools excluded in read-only sessions. */
  goalRequiresTools: z.boolean().optional(),
  /** Verified native subcommands. These are prompt arguments, never Host actions. */
  goalActions: z.array(z.enum(["pause", "resume", "clear", "off", "status", "stop", "done"])).optional(),
  hostAction: SlashCommandHostAction.optional(),
  uiControl: SlashCommandUiControl.optional(),
  behavior: SlashCommandBehavior.default("insert_chip"),
  requiresConversation: z.boolean().optional(),
  availableWhileRunning: z.boolean().optional(),
  confirmRequired: z.boolean().optional(),
});
export type SlashCommand = z.infer<typeof SlashCommand>;

/** Skills and prompt templates can also be named goal. Never promote those to controls. */
export function isGoalCommand(cmd: SlashCommand): boolean {
  if (cmd.execution === "host_action") return cmd.hostAction === "goal";
  return (
    cmd.execution === "prompt" &&
    (cmd.source === "agent_builtin" || cmd.source === "agent_extension") &&
    (cmd.name === "goal" || cmd.name === "autopilot" || cmd.name === "grind") &&
    (!cmd.invokeText || cmd.invokeText === `/${cmd.name}`)
  );
}

export function nativeGoalCommand(description: string, argumentHint: string): SlashCommand {
  return {
    id: "host:goal",
    name: "goal",
    description,
    argumentHint,
    source: "ramulus_action",
    execution: "host_action",
    scope: "session",
    hostAction: "goal",
    behavior: "arm_command",
    requiresConversation: false,
    availableWhileRunning: true,
  };
}

export const SkillDiscoveryEntry = z.object({
  name: z.string().min(1),
  nativePath: z.string().nullable(),
  scope: z.string().nullable(),
  enabled: z.boolean(),
});
export type SkillDiscoveryEntry = z.infer<typeof SkillDiscoveryEntry>;

export const SlashCommandCatalog = z.object({
  workspaceId: Id,
  executor: ExecutorId,
  agentId: Id.nullable(),
  commands: z.array(SlashCommand),
  discoveredSkills: z.array(SkillDiscoveryEntry).optional(),
  origin: z.enum(["live_session", "workspace_probe", "static"]),
  probedAt: z.number().int(),
  probeError: z.string().nullable().optional(),
});
export type SlashCommandCatalog = z.infer<typeof SlashCommandCatalog>;

export const AttachmentKind = z.enum(["image", "file", "snippet", "browser_capture"]);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

export const AttachmentRef = z.object({
  id: Id,
  kind: AttachmentKind,
  name: z.string().min(1).max(260),
  mime: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  /** Tiny inline blur/placeholder data URI (~150B) or dominant color hex to prevent CLS. */
  lqip: z.string().max(8_192).nullable().optional(),
  sourcePath: z.string().max(1024).nullable().optional(),
  lineStart: z.number().int().positive().nullable().optional(),
  lineEnd: z.number().int().positive().nullable().optional(),
  language: z.string().max(64).nullable().optional(),
  url: z.string().max(2048).nullable().optional(),
  selector: z.string().max(512).nullable().optional(),
  lineCount: z.number().int().nonnegative().nullable().optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

export const AssistantMode = z.enum(["general", "coding"]);
export type AssistantMode = z.infer<typeof AssistantMode>;

/** Host-internal attachment resolved with its on-disk path, inline text, and cached document extraction. */
export const ResolvedAttachment = AttachmentRef.extend({
  filePath: z.string().nullable().optional(),
  inlineText: z.string().nullable().optional(),
  extractedText: z.string().nullable().optional(),
  extractedSummary: z.string().nullable().optional(),
  pageCount: z.number().int().nonnegative().nullable().optional(),
  sheetNames: z.array(z.string()).nullable().optional(),
  truncated: z.boolean().optional(),
  extractorVersion: z.number().int().positive().nullable().optional(),
});
export type ResolvedAttachment = z.infer<typeof ResolvedAttachment>;

export const TurnAttachment = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    id: Id,
    name: z.string().min(1).max(255),
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    /** Host-owned attachment path or workspace-relative path. */
    path: z.string().min(1).max(4096),
    sizeBytes: z.number().int().positive(),
    width: z.number().int().positive().nullable().optional(),
    height: z.number().int().positive().nullable().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    id: Id,
    name: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(128),
    path: z.string().min(1).max(4096),
    sizeBytes: z.number().int().positive(),
  }),
]);
export type TurnAttachment = z.infer<typeof TurnAttachment>;

export const TurnInput = z.object({
  text: z.string(),
  mentions: z.array(Mention),
  attachments: z.array(ResolvedAttachment).optional(),
});
export type TurnInput = z.infer<typeof TurnInput>;

export const StartOptions = z.object({
  cwd: z.string(),
  /** Origin of the turn opening or resuming this native session. */
  turnOrigin: TurnOrigin.optional(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fast: z.boolean().optional(),
  permissionMode: PermissionMode,
  library: LibraryAdoption.extend({ directory: z.string() }).optional(),
  /** Controlled environment variables injected for scoped Host capabilities, vault bindings, or isolated profiles. */
  env: z.record(z.string(), z.string()).optional(),
  /** Extra writable directories allowed under workspace-write sandboxes (e.g. linked Git worktree common dir). */
  writableRoots: z.array(z.string()).optional(),
  /** Controlled extra CLI arguments (e.g. isolated profile flags such as `--profile` or `--config`). */
  extraArgs: z.array(z.string()).optional(),
  /** Optional explicit binary path override resolved from executor bindings. */
  binaryOverride: z.string().nullable().optional(),
  /** Optional general vs coding assistant mode (used by the built-in engine). */
  assistantMode: AssistantMode.optional(),
});
export type StartOptions = z.infer<typeof StartOptions>;
export type ModelSelection = Pick<StartOptions, "model" | "effort" | "fast">;

export const ToolKind = z.enum(["read", "search", "execute", "edit", "fetch", "write", "mcp", "agent", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const Location = z.object({
  path: z.string(),
  line: z.number().int().nullable(),
  external: z.boolean().optional(),
});
export type Location = z.infer<typeof Location>;

export const FileDiff = z.object({
  path: z.string(),
  external: z.boolean().optional(),
  changeKind: z.enum(["create", "edit", "delete", "rename"]).optional(),
  oldText: z.string().nullable(),
  newText: z.string(),
  /** Raw unified diff patch when the native Agent supplies a patch instead of before/after snapshots. */
  patch: z.string().nullable().optional(),
  /** Precomputed line counts preserved when bulky diff text is omitted from compact conversation reads. */
  addedLines: z.number().int().nonnegative().optional(),
  removedLines: z.number().int().nonnegative().optional(),
});
export type FileDiff = z.infer<typeof FileDiff>;

export const NestedToolCallStatus = z.enum(["running", "completed", "failed", "cancelled"]);
export type NestedToolCallStatus = z.infer<typeof NestedToolCallStatus>;

/** A tool or non-LLM model call invoked inside a parent tool call (e.g. Pi `codemode` via `ctx.executeTool()`). */
export const NestedToolCall = z.object({
  id: z.string(),
  name: z.string(),
  toolKind: ToolKind.optional(),
  /** Concise human-readable target/argument summary (path, command, query, model id, or compact JSON). */
  summary: z.string().nullable().optional(),
  status: NestedToolCallStatus,
  durationMs: z.number().nonnegative().nullable().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
  locations: z.array(Location).optional(),
});
export type NestedToolCall = z.infer<typeof NestedToolCall>;

export const PlanEntry = z.object({
  text: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type PlanEntry = z.infer<typeof PlanEntry>;

export const PermissionOptionKind = z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]);
export const PermissionOption = z.object({
  /** Native option id passed back to the Agent unchanged. */
  id: z.string(),
  label: z.string(),
  kind: PermissionOptionKind,
});
export type PermissionOption = z.infer<typeof PermissionOption>;

export const QuestionSpec = z.object({
  id: z.string(),
  header: z.string().nullable(),
  prompt: z.string(),
  /** Optional secondary guidance for the question when distinct from `prompt`. */
  description: z.string().nullable().optional(),
  options: z.array(z.object({ label: z.string(), description: z.string().nullable() })),
  multiSelect: z.boolean(),
  allowOther: z.boolean(),
  /** Extended field metadata for MCP / ACP Elicitation forms and URL confirmations. */
  fieldKind: z.enum(["choice", "text", "secret", "number", "boolean", "url"]).optional(),
  url: z.string().url().nullable().optional(),
  required: z.boolean().optional(),
});
export type QuestionSpec = z.infer<typeof QuestionSpec>;

/** Omitted means a blocking native request. A message is answered with ordinary user input, never an RPC result. */
export const QuestionMode = z.enum(["blocking", "non_blocking", "message"]);
export type QuestionMode = z.infer<typeof QuestionMode>;

/** Omitted on prompts that cannot be skipped. "individual" also allows an explicit [] per skipped question. */
export const QuestionSkipPolicy = z.enum(["request", "individual"]);
export type QuestionSkipPolicy = z.infer<typeof QuestionSkipPolicy>;

export function isBlockingQuestion(question: { mode?: QuestionMode | undefined }): boolean {
  return question.mode === undefined || question.mode === "blocking";
}

export const PermissionAnswer = z.object({ kind: z.literal("permission"), optionId: z.string() });
export const QuestionAnswer = z.object({
  kind: z.literal("question"),
  /** Question IDs map to answers, or [] for an individually skipped question. Null explicitly skips
   * the request. An empty map remains a valid form submission and legacy Hosts reject null. */
  answers: z.record(z.string(), z.array(z.string())).nullable(),
});
export const RequestAnswer = z.discriminatedUnion("kind", [PermissionAnswer, QuestionAnswer]);
export type RequestAnswer = z.infer<typeof RequestAnswer>;

export const AgentErrorCode = z.enum([
  "library_configuration",
  "start_failed",
  "transport_lost",
  "auth_required",
  "billing_required",
  "rate_limited",
  "overloaded",
  "context_overflow",
  "model_unavailable",
  "session_expired",
  "content_filtered",
  "invalid_request",
  "network_error",
  "protocol_error",
  "unsupported",
  "internal",
]);
export type AgentErrorCode = z.infer<typeof AgentErrorCode>;

export const NativeSessionSummary = z.object({
  executor: ExecutorId,
  nativeId: z.string().min(1),
  title: z.string(),
  cwd: z.string().nullable(),
  updatedAt: z.number().int().nullable(),
  turnCount: z.number().int().nonnegative().nullable(),
  preview: z.string().nullable(),
});
export type NativeSessionSummary = z.infer<typeof NativeSessionSummary>;

export const NativeHistoryToolSummary = z.object({
  toolKind: ToolKind.optional(),
  title: z.string(),
  status: z.enum(["completed", "failed", "unknown"]).default("completed"),
  files: z.array(z.string()).default([]),
  outputPreview: z.string().nullable().optional(),
});
export type NativeHistoryToolSummary = z.infer<typeof NativeHistoryToolSummary>;

export const NativeHistoryTurn = z.object({
  turnIndex: z.number().int().positive().optional(),
  userText: z.string(),
  assistantText: z.string(),
  reasoningText: z.string().nullable().optional(),
  tools: z.array(NativeHistoryToolSummary).optional(),
  model: z.string().nullable().optional(),
  status: z.enum(["completed", "interrupted", "failed", "unknown"]),
  timestamp: z.number().int().nullable(),
});
export type NativeHistoryTurn = z.infer<typeof NativeHistoryTurn>;

/**
 * Events an adapter session emits. `key` identifies a streamed text/reasoning item within
 * the current turn (native item id when available).
 */
export const AgentEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.ref"), ref: NativeRef }),
  z.object({ type: z.literal("goal.updated"), nativeId: Id, goal: NativeGoal.nullable() }),
  /** Native session title observed from the Agent protocol, session metadata, or native title generation. */
  z.object({
    type: z.literal("session.title"),
    title: z.string(),
    source: z.enum(["auto", "native", "user"]).optional(),
  }),
  /** Agent-initiated permission mode update observed from native protocol (e.g. ACP `current_mode_update`). */
  z.object({
    type: z.literal("session.mode"),
    mode: PermissionMode,
  }),
  /** Agent-initiated model/effort/fast update observed from native protocol (e.g. ACP `config_option_update`). */
  z.object({
    type: z.literal("session.model"),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    fast: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("text.delta"),
    key: z.string(),
    delta: z.string(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("text.done"),
    key: z.string(),
    text: z.string(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("reasoning.delta"),
    key: z.string(),
    delta: z.string(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("reasoning.done"),
    key: z.string(),
    text: z.string(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("tool.started"),
    callId: z.string(),
    toolKind: ToolKind,
    title: z.string(),
    input: z.unknown(),
    locations: z.array(Location),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("tool.updated"),
    callId: z.string(),
    toolKind: ToolKind.optional(),
    title: z.string().nullable(),
    input: z.unknown().optional(),
    outputDelta: z.string().nullable(),
    diffs: z.array(FileDiff).nullable(),
    locations: z.array(Location).nullable().optional(),
    nestedCalls: z.array(NestedToolCall).nullable().optional(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("tool.done"),
    callId: z.string(),
    status: z.enum(["completed", "failed"]),
    details: z.object({ toolKind: ToolKind, title: z.string(), input: z.unknown() }).optional(),
    output: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    diffs: z.array(FileDiff).nullable(),
    locations: z.array(Location).nullable().optional(),
    nestedCalls: z.array(NestedToolCall).nullable().optional(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("subagent.started"),
    subagentId: z.string(),
    parentToolCallId: z.string().nullable(),
    title: z.string(),
    parentSubagentId: z.string().nullable().optional(),
    role: z.string().nullable().optional(),
    prompt: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    background: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("subagent.updated"),
    subagentId: z.string(),
    title: z.string().nullable().optional(),
    role: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    status: z.enum(["running", "waiting", "idle"]).optional(),
    summary: z.string().nullable().optional(),
    background: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("subagent.done"),
    subagentId: z.string(),
    status: z.enum(["completed", "failed", "interrupted"]),
    summary: z.string().nullable(),
    title: z.string().nullable().optional(),
    output: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("plan.updated"),
    entries: z.array(PlanEntry),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("permission.requested"),
    requestId: z.string(),
    toolCallId: z.string().nullable(),
    title: z.string(),
    detail: z.string().nullable(),
    options: z.array(PermissionOption),
    riskView: ApprovalRiskView.nullable().optional(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("question.requested"),
    requestId: z.string(),
    questions: z.array(QuestionSpec),
    mode: QuestionMode.optional(),
    skipPolicy: QuestionSkipPolicy.optional(),
    subagentId: z.string().nullable().optional(),
  }),
  /** The Agent withdrew a pending permission request or question. */
  z.object({ type: z.literal("request.cancelled"), requestId: z.string() }),
  z.object({
    type: z.literal("usage"),
    scope: z.enum(["both", "context", "turn"]).optional(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    contextTokens: z.number().int().nonnegative().nullable().optional(),
    contextWindow: z.number().int().nullable(),
    costUsd: z.number().nonnegative().nullable().optional(),
  }),
  z.object({
    type: z.literal("context.compacted"),
    summary: z.string().nullable(),
    tokensBefore: z.number().int().nullable(),
    tokensAfter: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal("commands.updated"),
    commands: z.array(SlashCommand),
  }),
  /** Native turn/entry anchor captured from the Agent protocol for turn-level fork. */
  z.object({
    type: z.literal("turn.nativeAnchor"),
    goalContinuation: z.boolean().optional(),
    nativeTurnId: z.string().min(1).nullable().optional(),
    nativeEntryId: z.string().min(1).nullable().optional(),
  }),
  /** Non-fatal live warning, info notice, or transient retry progress reported by an Agent. */
  z.object({
    type: z.literal("status.notice"),
    level: z.enum(["info", "warning", "retry"]),
    title: z.string().nullable().optional(),
    message: z.string(),
    code: AgentErrorCode.nullable().optional(),
    attempt: z.number().int().positive().nullable().optional(),
    maxAttempts: z.number().int().positive().nullable().optional(),
    retryDelayMs: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    type: z.literal("turn.done"),
    status: z.enum(["completed", "interrupted", "failed"]),
    message: z.string().nullable(),
    /** True when the adapter aborted before writing the turn payload to the native CLI/runtime. */
    undelivered: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: AgentErrorCode,
    message: z.string(),
    retryable: z.boolean(),
    detail: z.string().nullable().optional(),
    nativeCode: z.string().nullable().optional(),
    retryAfterSec: z.number().int().nonnegative().nullable().optional(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;
export type AgentEventOf<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;

export interface AgentFailureOptions {
  /** Redacted technical detail (raw JSON-RPC data, HTTP body, additional details, stderr tail). */
  detail?: string | null | undefined;
  /** Original runtime/provider error code or subtype (e.g. `contextWindowExceeded`, `billing_error`, `HTTP 429`, `-32000`). */
  nativeCode?: string | null | undefined;
  /** Structured retry wait hint in seconds, when reported by the provider or CLI. */
  retryAfterSec?: number | null | undefined;
}

/** A native Agent operation failed before returning a normal protocol result. */
export class AgentFailure extends Error {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;
  readonly detail: string | null;
  readonly nativeCode: string | null;
  readonly retryAfterSec: number | null;

  constructor(code: AgentErrorCode, message: string, retryable = false, options?: AgentFailureOptions) {
    super(message);
    this.name = "AgentFailure";
    this.code = code;
    this.retryable = retryable;
    this.detail = options?.detail?.trim() ? options.detail.trim() : null;
    this.nativeCode = options?.nativeCode?.trim() ? options.nativeCode.trim() : null;
    this.retryAfterSec =
      typeof options?.retryAfterSec === "number" && Number.isFinite(options.retryAfterSec) && options.retryAfterSec >= 0
        ? Math.round(options.retryAfterSec)
        : null;
  }

  toEvent(): AgentEventOf<"error"> {
    return {
      type: "error",
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.detail !== null ? { detail: this.detail } : {}),
      ...(this.nativeCode !== null ? { nativeCode: this.nativeCode } : {}),
      ...(this.retryAfterSec !== null ? { retryAfterSec: this.retryAfterSec } : {}),
    };
  }
}

/** Implemented by each adapter in packages/agents and packages/engine. */
export interface AgentSession {
  readonly executor: ExecutorId;
  /** Native session reference, known once the Agent has created or resumed it. */
  nativeRef(): NativeRef | null;
  /** Start a turn. Resolves once the Agent accepted the input; output arrives on events(). */
  send(input: TurnInput): Promise<void>;
  /** Inject input into the running turn (only when capabilities.steer). */
  steer?(input: TurnInput): Promise<void>;
  cancel(): Promise<void>;
  answer(requestId: string, answer: RequestAnswer): Promise<void>;
  /** Update permission mode on this session. Return false if applying it requires a native resume. */
  setPermissionMode?(mode: PermissionMode): Promise<boolean | void>;
  /**
   * Optional exact check for whether an already-pending permission request no longer requires
   * explicit user approval under `mode` (used by adapters with deterministic tool rules such as
   * the built-in engine when upgrading e.g. `ask -> auto` or `-> full`).
   */
  shouldAutoApprovePending?(requestId: string, mode: PermissionMode): boolean;
  /** Prepare the next turn in this session. Return false if it requires a native resume. */
  configureModel?(selection: ModelSelection, previous: ModelSelection): Promise<boolean>;
  /** A launch-only policy may require reopening the same native thread for a different kind of turn. */
  needsResumeForTurn?(origin: TurnOrigin, mode: PermissionMode): boolean;
  /** Trigger native context compaction when capabilities.compact is true. */
  compact?(instructions?: string): Promise<void>;
  updateGoal?(action: NativeGoalAction): Promise<NativeGoal | null>;
  /** Reopen the same thread before native goal work if launch settings have changed. */
  goalNeedsResume?(): boolean;
  /** Start a native code review turn when capabilities.review is true. */
  review?(target: ReviewTarget): Promise<void>;
  /**
   * Sync a user-chosen title back to the native session when supported.
   * Return `false` if this session cannot persist native titles.
   */
  setTitle?(title: string): Promise<boolean | void>;
  /**
   * Trigger the runtime's own native session-title generator when the protocol exposes an
   * on-demand title generation call (e.g. Claude Code `generate_session_title`, built-in engine).
   */
  generateTitle?(prompt: string, assistantPreview?: string | null): Promise<string | null>;
  events(): AsyncIterable<AgentEvent>;
  /** Optional structured discovery of native skills visible to this live session. */
  listDiscoveredSkills?(): Promise<SkillDiscoveryEntry[]>;
  /**
   * Optional fast-path protocol fork that reuses this already-initialized, idle native session
   * process to mint a strictly distinct forked `NativeRef` without cold-spawning a subprocess.
   */
  forkSession?(
    ref: NativeRef,
    options: {
      cwd: string;
      fromNativeTurnId?: string;
      fromNativeEntryId?: string;
      fromTurnIndex?: number;
    },
  ): Promise<NativeRef>;
  close(): Promise<void>;
}

/** Optional protocol-native auth & account operations exposed by adapters. */
export interface AgentProtocolLoginHandle {
  readonly browserUrl: string | null;
  readonly deviceCode: { verificationUrl: string; userCode: string; expiresAt: number | null } | null;
  readonly completed: Promise<{ success: boolean; error: string | null }>;
  cancel(): Promise<void>;
}

export type EnvRecord = Record<string, string | undefined>;

export interface AgentAuthHooks {
  startProtocolLogin?(params: {
    methodId: string;
    inputs: Record<string, string>;
    env: EnvRecord;
    extraArgs?: string[];
  }): Promise<AgentProtocolLoginHandle>;
  switchAccount?(params: {
    accountId: string;
    provider?: string | null;
    workspaceAccountId?: string | null;
    env: EnvRecord;
    extraArgs?: string[];
  }): Promise<void>;
  logout?(params: {
    provider?: string | null;
    accountId?: string | null;
    env: EnvRecord;
    extraArgs?: string[];
  }): Promise<void>;
  readRateLimits?(env: EnvRecord, extraArgs?: string[], signal?: AbortSignal): Promise<RateLimitSummary | null>;
  probeProfile?(
    env: EnvRecord,
    extraArgs?: string[],
    signal?: AbortSignal,
  ): Promise<{
    state: ExecutorAuthInfo["state"];
    account: AccountSummary | null;
  }>;
}

export interface AgentAdapter {
  readonly id: ExecutorId;
  readonly name: string;
  readonly protocol: string;
  readonly kind?: "builtin" | "external";
  /** Absolute discovery budget including native startup and cleanup, subject to the Host ceiling. */
  readonly probeTimeoutMs?: number;
  probe(
    signal?: AbortSignal,
    envOverride?: EnvRecord,
    probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null },
  ): Promise<Readiness>;
  modelEffortOptions?(
    cwd: string,
    model: string,
    options?: { env?: EnvRecord; extraArgs?: string[]; binaryOverride?: string | null },
  ): Promise<ModelEffortOptions>;
  /**
   * Background single-session effort pre-warmer for dynamic-effort adapters (e.g. ACP agents whose
   * initial handshake only advertises the active model's `thought_level`). Reuses one isolated
   * session to sweep unpopulated models and streams batched updates via `onBatch`.
   */
  prewarmModelEfforts?(options: {
    models: readonly string[];
    env?: EnvRecord;
    extraArgs?: string[];
    binaryOverride?: string | null;
    signal?: AbortSignal;
    onBatch: (updates: Record<string, ModelEffortOptions>) => void;
  }): Promise<{ complete: boolean }>;
  listCommands?(
    cwd: string,
    options?: {
      env?: EnvRecord;
      extraArgs?: string[];
      binaryOverride?: string | null;
      library?: LibraryLaunch;
      signal?: AbortSignal;
    },
  ): Promise<SlashCommand[]>;
  capabilities(): AgentCapabilities;
  auth?: AgentAuthHooks;
  start(options: StartOptions): Promise<AgentSession>;
  resume(ref: NativeRef, options: StartOptions): Promise<AgentSession>;
  fork?(
    ref: NativeRef,
    options: StartOptions & {
      fromEntryId?: string;
      fromNativeTurnId?: string;
      fromNativeEntryId?: string;
      fromTurnIndex?: number;
      targetSessionId?: string;
      /**
       * When true, the caller only needs the persisted forked `NativeRef` and will close the
       * returned session immediately without sending a turn — allowing adapters to skip MCP
       * server startup, library staging, mode/model RPCs, and command discovery.
       */
      forkOnly?: boolean;
    },
  ): Promise<AgentSession>;
  /** Optional offline/idle native session rename without spawning a full live session (e.g. built-in engine store). */
  renameNativeSession?(ref: NativeRef, title: string, cwd: string, env?: EnvRecord): Promise<boolean | void>;
  listNativeSessions?(
    cwd: string,
    options?: {
      limit?: number;
      scope?: "workspace" | "all";
      env?: EnvRecord;
      extraArgs?: string[];
      signal?: AbortSignal;
      queryReadOnlySqlite?: (
        dbPath: string,
        sql: string,
        params?: readonly unknown[],
      ) => AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>;
    },
  ): Promise<NativeSessionSummary[]>;
  readNativeHistory?(ref: NativeRef, cwd: string, env?: EnvRecord, extraArgs?: string[]): Promise<NativeHistoryTurn[]>;
  /** Optional paginated read-only preview reader that avoids full-file buffering on huge native sessions. */
  readNativeHistoryPage?(
    ref: NativeRef,
    cwd: string,
    options?: { beforeTurn?: number; limit?: number; filePath?: string | null; env?: EnvRecord; extraArgs?: string[] },
  ): Promise<{
    turns: NativeHistoryTurn[];
    totalTurns: number;
    hasMore: boolean;
    oldestTurnIndex: number | null;
    truncatedLargeFile: boolean;
    sourceBytes: number | null;
    /** Explicit native session title when present in the session store. */
    title?: string | null;
  }>;
}
