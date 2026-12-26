import { z } from "zod";
import { LibraryKind } from "./library.ts";
import { Agent, AgentAuthOverride, ExecutorId, Id, PermissionMode, RuntimeModel } from "./model.ts";
import { AgentAdoptionSummary } from "./skills.ts";
import { BuiltinSkillsPolicy } from "./skills-meta.ts";

const identitySource = z.object({
  source: z.enum(["session", "workspace", "project", "executor_default", "native_default"]),
  kind: z.enum(["native_default", "native_account", "host_credential", "isolated_profile", "account_pool"]),
});
export const IdentityRequest = z.strictObject({
  override: AgentAuthOverride.nullable().optional(),
  memberId: z.string().min(1).max(80).optional(),
});
export type IdentityRequest = z.infer<typeof IdentityRequest>;
const identityLayer = identitySource.extend({
  reference: z.string().nullable(),
  status: z.enum(["configured", "unavailable", "exhausted", "native"]),
  selectedMemberId: z.string().nullable(),
  recoveryAt: z.number().nullable(),
});
export const SessionIdentity = z.object({
  agentId: Id,
  executor: ExecutorId,
  workspaceId: Id,
  version: z.string(),
  busy: z.boolean(),
  archived: z.boolean(),
  current: identityLayer,
  inherited: identityLayer,
  proposed: identityLayer,
  bindingId: Id.nullable(),
  customBinary: z.boolean(),
  environmentKeys: z.array(z.string()),
  lease: z.object({ poolId: Id, memberId: z.string(), pinnedAt: z.number() }).nullable(),
});
export type SessionIdentity = z.infer<typeof SessionIdentity>;

export const LaunchSurface = z.enum([
  "workbench",
  "cli",
  "delegate",
  "graph",
  "handoff",
  "fork",
  "plans",
  "plan-cli",
  "import",
  "companion",
  "companion-worker",
]);
export type LaunchSurface = z.infer<typeof LaunchSurface>;
export const LaunchOptions = z.strictObject({
  fromAgent: Id.optional(),
  suite: Id.optional(),
  profile: Id.optional(),
  permissionMode: PermissionMode.optional(),
});
export type LaunchOptions = z.infer<typeof LaunchOptions>;

export const LaunchResolution = z.object({
  defaultsRevision: z.number().int().nonnegative(),
  identity: identitySource,
  executorSource: z.string(),
  workspaceId: Id,
  executor: ExecutorId,
  ready: z.string(),
  surface: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fast: z.boolean().optional(),
  source: z.string(),
  permission: z.object({
    source: z.string(),
    desired: z.string(),
    effective: z.string().nullable(),
    reason: z.string().optional(),
  }),
  orchestration: z.object({ suite: z.string().nullable(), profile: z.string().nullable() }).nullable(),
});
export type LaunchResolution = z.infer<typeof LaunchResolution>;
// Read contracts are allow-lists. Never serialize Agent, LibraryEntry, or native instruction bodies here.
export const SessionOptions = Agent.pick({
  model: true,
  effort: true,
  fast: true,
  permissionMode: true,
  suite: true,
  profile: true,
  graphLaunchMode: true,
  builtinSkills: true,
});
export const SessionConfig = z.object({
  identity: identitySource,
  agentId: Id,
  workspaceId: Id,
  executor: ExecutorId,
  version: z.string(),
  busy: z.boolean(),
  observedTurn: z
    .object({ id: Id, executor: ExecutorId.nullable(), active: z.boolean(), model: RuntimeModel.nullable() })
    .nullable()
    .optional(),
  pendingSwitch: z
    .object({ fromExecutor: ExecutorId, createdAt: z.number(), itemId: Id, skipContext: z.boolean() })
    .nullable()
    .optional(),
  hasNativeSession: z.boolean().optional(),
  archived: z.boolean(),
  stored: SessionOptions,
  defaultSkills: BuiltinSkillsPolicy,
  pendingRefresh: z.boolean(),
  adoptedAt: z.number().nullable(),
});
export type SessionConfig = z.infer<typeof SessionConfig>;

const consumerRevision = z.number().int().positive().nullable();
export const LibraryConsumers = z.object({
  entryId: Id,
  head: consumerRevision,
  sessions: z.array(
    z.object({
      agentId: Id,
      workspaceId: Id,
      executor: ExecutorId,
      archived: z.boolean(),
      delegated: z.boolean(),
      capturedRevision: consumerRevision,
      accountScoped: z.boolean(),
      adoptedAt: z.number().nullable(),
      refreshPending: z.boolean(),
    }),
  ),
  companions: z.array(
    z.object({
      companionId: Id,
      source: z.enum(["local", "shared", "default"]),
      enabled: z.boolean(),
      revision: consumerRevision,
    }),
  ),
  schedules: z.array(
    z.object({
      id: Id,
      enabled: z.boolean(),
      target: z.enum(["agent", "new", "companion_trigger"]),
      revision: consumerRevision,
      source: z.enum(["capture", "assignment", "companion"]),
    }),
  ),
});
export type LibraryConsumers = z.infer<typeof LibraryConsumers>;

export const LibraryResolution = z.object({
  workspaceId: Id,
  executor: ExecutorId,
  entries: z.array(
    z.object({
      entryId: Id,
      kind: LibraryKind,
      name: z.string(),
      revision: z.number(),
      head: z.number(),
      pinnedRevision: z.number().int().positive().nullable().optional(),
      adoptedRevision: z.number().int().positive().nullable().optional(),
      comparison: z.enum(["same", "different", "session_only", "next_only", "absent", "unknown"]).optional(),
      nativeScope: z.enum(["global", "workspace"]).optional(),
      lastNativeWrite: z.number().int().optional(),
      source: z.enum(["global", "workspace", "workspace-disabled", "none"]),
      reason: z.enum([
        "assigned",
        "inactive_set",
        "unsupported",
        "paused",
        "disabled_here",
        "workspace_disabled",
        "unassigned",
        "missing_pin",
        "launch_only",
      ]),
      native: z.enum(["managed", "unknown"]),
    }),
  ),
  adopted: AgentAdoptionSummary.nullable(),
  pendingRefresh: z.boolean(),
});
export type LibraryResolution = z.infer<typeof LibraryResolution>;
