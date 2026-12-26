// Workspace Library contracts: Instructions, multi-file Skills, MCP servers, Hooks,
// self-contained Profiles (role packages), and self-contained Suites (orchestration mode packages).
import { z } from "zod";
import { LibraryHook } from "./library-hooks.ts";
import { AgentAccessMode, ExecutorId, Id } from "./model.ts";
import {
  GuidanceScenario,
  RamulusEnvContext,
  RoleArchetype,
  SkillDomain,
  SuiteCategory,
  SuiteStarter,
} from "./skills-meta.ts";

export { GuidanceScenario, RamulusEnvContext, RoleArchetype, SkillDomain, SuiteCategory, SuiteStarter };

export const PRIMARY_LIBRARY_EXECUTORS = ["codex", "claude", "opencode", "gemini", "pi"] as const;
export const LibraryExecutor = ExecutorId;
export type LibraryExecutor = z.infer<typeof LibraryExecutor>;
export const LibraryKind = z.enum(["instruction", "skill", "mcp", "hook", "profile", "suite"]);
export type LibraryKind = z.infer<typeof LibraryKind>;

const slug = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const safeMdPath = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\.md$/i);
const markdown = z
  .string()
  .min(1)
  .max(32_768)
  .refine((value) => !!value.trim());
const httpUrl = z
  .string()
  .max(4096)
  .pipe(z.url({ protocol: /^https?$/ }))
  .pipe(
    z.string().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash;
    }, "Use a server URL without embedded credentials or fragment"),
  );
const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(128);
const environment = z
  .array(
    z.object({
      name: envName,
      variable: envName,
      /** Optional Host Vault credential ID overriding process env lookup. */
      credentialId: Id.nullable().optional(),
      credentialField: z.string().min(1).max(64).nullable().optional(),
    }),
  )
  .max(32);

export const LibraryMcpHeader = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9-]+$/),
  /** Literal value or `${ENV_VAR}` placeholder (empty when credentialId supplies the secret). */
  value: z.string().max(4096),
  credentialId: Id.nullable().optional(),
  credentialField: z.string().min(1).max(64).nullable().optional(),
});
export type LibraryMcpHeader = z.infer<typeof LibraryMcpHeader>;

export const LibraryMcpHeaderAccount = z.object({
  id: Id,
  label: z.string().trim().min(1).max(100),
  headers: z.array(LibraryMcpHeader).max(24).default([]),
  bearerTokenEnv: envName.nullable().optional(),
  bearerCredentialId: Id.nullable().optional(),
});
export type LibraryMcpHeaderAccount = z.infer<typeof LibraryMcpHeaderAccount>;

export const LibraryMcpStdioOverride = z.object({
  command: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .regex(/^[^\0\r\n]+$/),
  args: z
    .array(
      z
        .string()
        .max(4096)
        .regex(/^[^\0]*$/),
    )
    .max(64)
    .default([]),
  env: environment.optional(),
});
export type LibraryMcpStdioOverride = z.infer<typeof LibraryMcpStdioOverride>;

export const LibraryMcpOAuth = z.object({
  mode: z.enum(["auto", "app"]).default("auto"),
  clientId: z.string().trim().min(1).max(512).optional(),
  clientSecretCredentialId: Id.nullable().optional(),
  callbackPort: z.number().int().min(1).max(65535).optional(),
  scopes: z.array(z.string().min(1).max(128)).max(16).optional(),
  activeAccountId: Id.nullable().optional(),
});
export type LibraryMcpOAuth = z.infer<typeof LibraryMcpOAuth>;

const mcpCommon = {
  /** Optional startup/probe timeout in seconds (Codex startup_timeout_sec & Host health probe). */
  startupTimeoutSec: z.number().int().min(1).max(600).optional(),
  /** Individual tool names disabled on this server (enforced by Router, Engine, and supported native configs). */
  disabledTools: z.array(z.string().min(1).max(160)).max(256).optional(),
  /** When MCP Router is enabled: share through router (default) or keep direct per-agent entry. */
  routerPolicy: z.enum(["shared", "direct"]).optional(),
};

export const LibraryMcp = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[^\0\r\n]+$/),
    args: z
      .array(
        z
          .string()
          .max(4096)
          .regex(/^[^\0]*$/),
      )
      .max(64),
    env: environment,
    /** Machine-local stdio command/args override (never exported to portable backups). */
    localOverride: LibraryMcpStdioOverride.nullable().optional(),
    ...mcpCommon,
  }),
  z.object({
    transport: z.literal("http"),
    url: httpUrl,
    bearerTokenEnv: envName.nullable(),
    /** Optional Host Vault credential ID supplying the Bearer token. */
    bearerCredentialId: Id.nullable().optional(),
    headers: z.array(LibraryMcpHeader).max(24).optional(),
    /** Optional named header/token account profiles for multi-account static-header MCPs. */
    headerAccounts: z.array(LibraryMcpHeaderAccount).max(16).optional(),
    activeHeaderAccountId: Id.nullable().optional(),
    oauth: LibraryMcpOAuth.nullable().optional(),
    ...mcpCommon,
  }),
  z.object({
    transport: z.literal("sse"),
    url: httpUrl,
    bearerTokenEnv: envName.nullable(),
    /** Optional Host Vault credential ID supplying the Bearer token. */
    bearerCredentialId: Id.nullable().optional(),
    headers: z.array(LibraryMcpHeader).max(24).optional(),
    headerAccounts: z.array(LibraryMcpHeaderAccount).max(16).optional(),
    activeHeaderAccountId: Id.nullable().optional(),
    oauth: LibraryMcpOAuth.nullable().optional(),
    ...mcpCommon,
  }),
]);
export type LibraryMcp = z.infer<typeof LibraryMcp>;

export const LibraryInstruction = z.object({
  kind: z.literal("instruction"),
  name: z.string().trim().min(1).max(100),
  text: markdown,
  order: z.number().int().min(0).max(10_000),
  /** Instruction set ID (default: "default"). Only the active set is adopted unless explicitly targeted. */
  setId: z.string().trim().min(1).max(64).optional(),
  /** Optional external markdown file path on the Host to link and watch. */
  linkedFile: z.string().trim().min(1).max(1024).nullable().optional(),
  /** Optional per-executor extra markdown appended after the main text. */
  executorAddenda: z.record(z.string().min(1).max(64), z.string().max(16_384)).optional(),
});
export type LibraryInstruction = z.infer<typeof LibraryInstruction>;

export const LibrarySkill = z.object({
  kind: z.literal("skill"),
  name: slug,
  description: z.string().trim().min(1).max(1024),
  text: markdown,
  /** Optional L2 progressive-disclosure reference files (staged under references/<path>). */
  references: z.record(safeMdPath, z.string().max(65_536)).optional(),
  version: z.string().min(1).max(64).optional(),
  digest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
  source: z.enum(["builtin", "library", "bundled"]).optional(),
  /** When Skill Router is enabled: route through single index skill (default) or keep direct. */
  routerPolicy: z.enum(["routed", "direct"]).optional(),
  /** Keep out of implicit model prompt (user-invoked via /name or $name only). */
  disableModelInvocation: z.boolean().optional(),
  userInvocable: z.boolean().optional(),
  argumentHint: z.string().trim().max(160).optional(),
  /** Optional external directory symlinked directly into the Skill store (instead of copying). */
  linkedDir: z.string().trim().min(1).max(1024).nullable().optional(),
  /** True when this skill directory contains a `code.js` module callable via `skills.<name>(args)` in MCP Router code mode. */
  hasCode: z.boolean().optional(),
  /** Relative paths of non-SKILL.md files stored in this skill's directory (scripts/, assets/, templates/, code.js, etc.). */
  assetFiles: z.array(z.string().min(1).max(260)).max(256).optional(),
  domain: SkillDomain.optional(),
});
export type LibrarySkill = z.infer<typeof LibrarySkill>;

export const LibraryProfile = z.object({
  kind: z.literal("profile"),
  name: slug,
  description: z.string().trim().min(1).max(256),
  category: SuiteCategory.optional(),
  whenToUse: z.string().trim().max(240).optional(),
  starters: z.array(SuiteStarter).max(4).optional(),
  text: markdown,
  references: z.record(safeMdPath, z.string().max(65_536)).optional(),
  bundledSkills: z.array(LibrarySkill).max(16).optional(),
  bundledMcp: z
    .array(z.object({ name: slug, server: LibraryMcp }))
    .max(16)
    .optional(),
  optionalLibrarySkills: z.array(slug).max(16).optional(),
  optionalLibraryMcp: z.array(slug).max(16).optional(),
  access: AgentAccessMode.optional(),
  archetype: RoleArchetype.optional(),
  executor: ExecutorId.nullable().optional(),
  /** Optional default model and reasoning effort projected to Codex subagent .toml and Ramulus dispatch. */
  model: z.string().trim().min(1).max(160).nullable().optional(),
  effort: z.string().trim().min(1).max(64).nullable().optional(),
  preferHeterogeneousFrom: z.array(slug).max(8).optional(),
  requiredHostTags: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  nativeSubagentEligible: z.boolean().optional(),
  version: z.string().min(1).max(64).optional(),
  digest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});
export type LibraryProfile = z.infer<typeof LibraryProfile>;

export const LibrarySuiteOrchestration = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(["single", "hub-spoke", "worktree-fanout", "pipeline-dag", "council", "cross-host-hybrid"]),
  entryProfile: slug,
  worktreePolicy: z.enum(["none", "optional", "parallel-writes-require-worktree"]).default("optional"),
  delegationRules: z
    .array(
      z.object({
        fromProfile: slug,
        toProfiles: z.array(slug).min(1),
        allowedScopes: z
          .array(z.enum(["same-workspace", "sibling-worktree", "project-workspace", "cross-host"]))
          .min(1),
        defaultGate: z.enum(["auto", "human", "coordinator"]).default("auto"),
        requireExplicitReport: z.boolean().default(true),
      }),
    )
    .max(32)
    .default([]),
  acceptanceGates: z
    .array(
      z.object({
        id: slug,
        description: z.string().min(1).max(240),
        requiredProfile: slug.optional(),
        requiredReportStatus: z.enum(["done"]).default("done"),
        humanApprovalRequired: z.boolean().default(false),
      }),
    )
    .max(16)
    .default([]),
});

export const LibrarySuite = z.object({
  kind: z.literal("suite"),
  name: slug,
  description: z.string().trim().min(1).max(256),
  category: SuiteCategory.optional(),
  whenToUse: z.string().trim().max(240).optional(),
  starters: z.array(SuiteStarter).max(4).optional(),
  text: markdown,
  orchestration: LibrarySuiteOrchestration,
  profiles: z.array(LibraryProfile).max(16).default([]),
  requiresProfiles: z.array(slug).max(16).optional(),
  requiresSkills: z.array(slug).max(24).optional(),
  sharedSkills: z.array(LibrarySkill).max(24).optional(),
  references: z.record(safeMdPath, z.string().max(65_536)).optional(),
  templates: z.record(safeMdPath, z.string().max(32_768)).optional(),
  version: z.string().min(1).max(64).optional(),
  digest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});
export type LibrarySuite = z.infer<typeof LibrarySuite>;

export const LibraryResource = z.discriminatedUnion("kind", [
  LibraryInstruction,
  LibrarySkill,
  LibraryHook,
  z.object({
    kind: z.literal("mcp"),
    name: slug,
    server: LibraryMcp,
  }),
  LibraryProfile,
  LibrarySuite,
]);
export type LibraryResource = z.infer<typeof LibraryResource>;

export const LibraryOrigin = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({
    kind: z.literal("market"),
    registry: z.string().min(1).max(64),
    packageId: z.string().min(1).max(256),
    url: z.string().max(1024).optional(),
    repo: z.string().max(256).optional(),
    ref: z.string().max(128).optional(),
    subpath: z.string().max(256).optional(),
    commit: z.string().max(64).optional(),
    fetchedDigest: z.string().max(80).optional(),
    fetchedAt: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("github"),
    repo: z.string().min(1).max(256),
    ref: z.string().min(1).max(128).default("main"),
    subpath: z.string().max(256).optional(),
    commit: z.string().max(64).optional(),
    fetchedDigest: z.string().max(80).optional(),
    fetchedAt: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("git"),
    url: z.string().min(1).max(1024),
    ref: z.string().max(128).optional(),
    subpath: z.string().max(256).optional(),
    commit: z.string().max(64).optional(),
    fetchedDigest: z.string().max(80).optional(),
    fetchedAt: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("local_dir"),
    path: z.string().min(1).max(1024),
    fetchedDigest: z.string().max(80).optional(),
    fetchedAt: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("native_import"),
    executor: ExecutorId,
    sourcePath: z.string().min(1).max(1024),
    importedAt: z.number().int(),
  }),
  z.object({
    kind: z.literal("plugin"),
    pluginName: z.string().min(1).max(128),
    source: z.string().max(1024).optional(),
    version: z.string().max(64).optional(),
    importedAt: z.number().int(),
  }),
]);
export type LibraryOrigin = z.infer<typeof LibraryOrigin>;

export const LibrarySkillHomeOrigin = z.object({
  executor: z.union([ExecutorId, z.literal("shared-agents")]),
  path: z.string().min(1).max(1024),
});
export type LibrarySkillHomeOrigin = z.infer<typeof LibrarySkillHomeOrigin>;

export const LibraryTarget = z.object({
  /** Null = Global default target (applies to every Workspace and drives opt-in Host Native Sync). */
  workspaceId: Id.nullable(),
  executor: LibraryExecutor,
  /** Workspace-level override mode: "enable" (default) or "disable" (suppresses an inherited global target). */
  mode: z.enum(["enable", "disable"]).optional(),
  /** 0 = track latest revision; N > 0 = pin to revision N. */
  pinnedRevision: z.number().int().nonnegative().optional(),
});
export type LibraryTarget = z.infer<typeof LibraryTarget>;

/** Profile addresses are session-only. Older Hosts see an opaque target, never the parent executor. */
export function libraryProfileExecutor(executor: string, profileId: string): string {
  return `@profile/${encodeURIComponent(executor)}/${encodeURIComponent(profileId)}`;
}

export function libraryProfileAddress(id: string): { executor: string; profileId: string } | null {
  if (!id.startsWith("@profile/")) return null;
  const parts = id.split("/");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  try {
    return { executor: decodeURIComponent(parts[1]), profileId: decodeURIComponent(parts[2]) };
  } catch {
    return null;
  }
}

/** Shared optimistic and committed projection. An untouched slot keeps its revision pin. */
export function changeLibraryTarget(
  targets: LibraryTarget[],
  target: LibraryTarget,
  enabled: boolean,
  inherit = false,
): LibraryTarget[] {
  const { workspaceId, executor, pinnedRevision } = target;
  const rest = targets.filter((t) => t.executor !== executor || t.workspaceId !== workspaceId);
  const globalOn = rest.some((t) => t.executor === executor && t.workspaceId === null && t.mode !== "disable");
  const next = { workspaceId, executor, ...(pinnedRevision !== undefined ? { pinnedRevision } : {}) };
  if (workspaceId === null) {
    return enabled
      ? [...rest, next]
      : rest.filter((t) => !(t.workspaceId !== null && t.executor === executor && t.mode === "disable"));
  }
  if (inherit) return rest;
  if (enabled) return globalOn && !pinnedRevision ? rest : [...rest, next];
  return globalOn ? [...rest, { executor, workspaceId, mode: "disable" }] : rest;
}

export const LibraryEntry = z.object({
  id: Id,
  revision: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number().optional(),
  /** Pause an entry across all scopes without losing its configuration or targets. */
  disabled: z.boolean().optional(),
  /** Machine-local pause: keeps this entry off on this machine only (not exported to portable backups). */
  offHere: z.boolean().optional(),
  /** Machine-local only: omit this entry from portable backups and WebDAV sync. */
  localOnly: z.boolean().optional(),
  /** Read-only marker on scoped snapshots. A projected connection must never replace the actual server. */
  serverRedacted: z.literal(true).optional(),
  /** Name of the owning Library plugin bundle when installed from a Claude/Codex/Pi plugin. */
  pluginBundle: z.string().trim().min(1).max(128).optional(),
  /** True when the upstream repository removed this skill's folder on its last update check. */
  removedUpstream: z.boolean().optional(),
  /** Original native location when handed over via "Manage in Ramulus" (enables "Put back" on remove). */
  homeOrigin: LibrarySkillHomeOrigin.optional(),
  /** Short user-facing note shown in the Library UI (never injected into Agent prompts). */
  note: z.string().trim().max(200).optional(),
  /** Optional source repository or user-defined grouping label. */
  group: z.string().trim().max(128).optional(),
  origin: LibraryOrigin.optional(),
  resource: LibraryResource,
  targets: z.array(LibraryTarget),
});
export type LibraryEntry = z.infer<typeof LibraryEntry>;

export const LibraryBatchChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("disabled"), value: z.boolean() }),
  z.object({ kind: z.literal("offHere"), value: z.boolean() }),
  z.object({ kind: z.literal("group"), value: z.string().trim().min(1).max(128).nullable() }),
]);
export type LibraryBatchChange = z.infer<typeof LibraryBatchChange>;

/** Project a single metadata edit. The Host adds revision/time only for changed entries. */
export function editLibraryEntry(entry: LibraryEntry, change: LibraryBatchChange): LibraryEntry {
  if (change.kind === "group") {
    if ((entry.group ?? null) === change.value) return entry;
    const { group: _group, ...rest } = entry;
    return change.value === null ? rest : { ...rest, group: change.value };
  }
  if (Boolean(entry[change.kind]) === change.value) return entry;
  const next = { ...entry };
  if (change.value) next[change.kind] = true;
  else delete next[change.kind];
  return next;
}

/** Start and resume use the immutable resources adopted when the Agent was created. */
const LibraryPayload = z.object({
  /** Exact revision chosen during resolution. Absent for sessions created before tracking. */
  entryRevisions: z.record(Id, z.number().int().positive()).optional(),
  /** Profiles projected as process-scoped native subagents when enabled and supported. */
  subagents: z
    .array(
      z.object({
        name: slug,
        description: z.string(),
        text: z.string(),
        model: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
        skills: z.array(slug).optional(),
        mcpServers: z.array(z.string()).optional(),
      }),
    )
    .optional(),

  instructions: z.string(),
  skills: z.array(LibrarySkill),
  servers: z.array(z.object({ name: z.string(), server: LibraryMcp })),
  hooks: z.array(z.object({ id: Id, hook: LibraryHook })).default([]),
});
export const LibraryAdoption = LibraryPayload.extend({
  /** Frozen, additive, isolated-account resources. Removed before passing data to any adapter. */
  accountAdditions: z.array(LibraryPayload.extend({ profileId: Id })).optional(),
  /** Compact scenario-tailored L0 Environment Guidance header. */
  l0Bootstrap: z.string().optional(),
  /** Launch instructions supplied by the workflow, retained when refreshing adoption. */
  extraInstructions: z.string().optional(),
  /** Optional adopted self-contained Profile metadata + role text. */
  profile: z
    .object({
      name: slug,
      version: z.string(),
      digest: z.string(),
      text: z.string(),
      model: z.string().nullable().optional(),
      effort: z.string().nullable().optional(),
      references: z.record(safeMdPath, z.string()).optional(),
    })
    .nullable()
    .optional(),
  /** Optional adopted self-contained Suite metadata + orchestration rules. */
  suite: z
    .object({
      name: slug,
      version: z.string(),
      digest: z.string(),
      orchestration: LibrarySuiteOrchestration,
    })
    .nullable()
    .optional(),
  /** Whether Skill Router should fold eligible skills into a single index skill during launch. */
  skillRouter: z
    .object({
      enabled: z.boolean(),
      generateSlashStubs: z.boolean().default(true),
    })
    .optional(),
  /** Optional MCP Router launch override (when Host MCP Router serves this session's shared servers). */
  mcpRouterUrl: z.string().optional(),
  mcpRouterAuthToken: z.string().optional(),
  /** True after mid-conversation Suite/Profile changes until the next turn delivers updated context to prompt-fallback sessions. */
  promptContextRefreshPending: z.boolean().optional(),
  adoptedAt: z.number().int().optional(),
  cliVersion: z.string().optional(),
  guidanceScenario: GuidanceScenario.default("default"),
});
export type LibraryAdoption = z.infer<typeof LibraryAdoption>;

export function selectLibraryAccount(snapshot: LibraryAdoption, profileId?: string): LibraryAdoption {
  if (!snapshot.accountAdditions) return snapshot;
  const { accountAdditions, ...base } = snapshot;
  const extra = accountAdditions.find((x) => x.profileId === profileId);
  if (!extra) return base;
  const merge = <T extends { name: string }>(left: T[], right: T[]) => [
    ...left,
    ...right.filter((item) => !left.some((x) => x.name === item.name)),
  ];
  const subagents = merge(base.subagents ?? [], extra.subagents ?? []);
  return {
    ...base,
    ...(base.entryRevisions || extra.entryRevisions
      ? { entryRevisions: { ...extra.entryRevisions, ...base.entryRevisions } }
      : {}),
    skills: merge(base.skills, extra.skills),
    instructions: [base.instructions, extra.instructions].filter(Boolean).join("\n\n"),
    servers: merge(base.servers, extra.servers),
    hooks: [...base.hooks, ...extra.hooks],
    ...(subagents.length ? { subagents } : {}),
  };
}
export type LibraryLaunch = LibraryAdoption & { directory: string };

export interface EffectiveTargetResolution {
  enabled: boolean;
  source: "global" | "workspace" | "workspace-disabled" | "none";
  pinnedRevision: number;
}

/** Resolves the effective enablement of one entry for a Workspace (or Global when workspaceId is null) and executor. */
export function resolveLibraryTarget(
  entry: Pick<LibraryEntry, "disabled" | "targets"> & { offHere?: boolean | undefined },
  workspaceId: string | null,
  executor: string,
): EffectiveTargetResolution {
  if (entry.disabled || entry.offHere) return { enabled: false, source: "none", pinnedRevision: 0 };
  const globalTarget = entry.targets.find((t) => t.workspaceId === null && t.executor === executor);
  const globalEnabled = Boolean(globalTarget && (globalTarget.mode ?? "enable") !== "disable");
  if (workspaceId === null) {
    return globalEnabled
      ? { enabled: true, source: "global", pinnedRevision: globalTarget?.pinnedRevision ?? 0 }
      : { enabled: false, source: "none", pinnedRevision: 0 };
  }
  const wsTarget = entry.targets.find((t) => t.workspaceId === workspaceId && t.executor === executor);
  if (wsTarget) {
    if ((wsTarget.mode ?? "enable") === "disable") {
      return { enabled: false, source: "workspace-disabled", pinnedRevision: 0 };
    }
    return { enabled: true, source: "workspace", pinnedRevision: wsTarget.pinnedRevision ?? 0 };
  }
  if (globalEnabled) {
    return { enabled: true, source: "global", pinnedRevision: globalTarget?.pinnedRevision ?? 0 };
  }
  return { enabled: false, source: "none", pinnedRevision: 0 };
}

export interface AdoptLibraryOptions {
  accountTargets?: boolean;
  /** Active instruction set ID (default: "default"). Instructions in other sets are skipped. */
  activeInstructionSetId?: string;
  /** Optional historical revision lookup for pinnedRevision > 0 targets. */
  resolveRevision?: (entryId: string, revision: number) => LibraryResource | null;
}

export function adoptLibrary(
  entries: readonly LibraryEntry[],
  workspaceId: string,
  executor: string,
  options: AdoptLibraryOptions = {},
): LibraryAdoption {
  const activeSetId = options.activeInstructionSetId ?? "default";
  const additions = new Map<string, LibraryEntry[]>();
  if (options.accountTargets !== false) {
    for (const entry of entries) {
      if (
        !entry.targets.some((t) => t.executor.startsWith("@profile/")) ||
        resolveLibraryTarget(entry, workspaceId, executor).enabled
      )
        continue;
      const ids = new Set(entry.targets.map((t) => t.executor));
      for (const id of ids) {
        const address = libraryProfileAddress(id);
        if (address?.executor !== executor || !resolveLibraryTarget(entry, workspaceId, id).enabled) continue;
        const list = additions.get(address.profileId) ?? [];
        list.push({
          ...entry,
          targets: entry.targets.filter((t) => t.executor === id).map((t) => ({ ...t, executor })),
        });
        additions.set(address.profileId, list);
      }
    }
  }
  const accountAdditions = Array.from(additions, ([profileId, items]) => {
    const { skills, servers, hooks, subagents, instructions, entryRevisions } = adoptLibrary(
      items,
      workspaceId,
      executor,
      {
        ...options,
        accountTargets: false,
      },
    );
    return {
      profileId,
      ...(entryRevisions ? { entryRevisions } : {}),
      skills,
      hooks,
      instructions,
      subagents,
      servers: servers.map(({ name, server }) => ({ name, server: { ...server, routerPolicy: "direct" as const } })),
    };
  });
  const resolvedPairs: Array<{ entry: LibraryEntry; resource: LibraryResource }> = [];
  const entryRevisions: Record<string, number> = {};
  for (const entry of entries) {
    const res = resolveLibraryTarget(entry, workspaceId, executor);
    if (!res.enabled) continue;
    let resource = entry.resource;
    let revision = entry.revision;
    if (res.pinnedRevision > 0 && res.pinnedRevision !== entry.revision && options.resolveRevision) {
      const pinned = options.resolveRevision(entry.id, res.pinnedRevision);
      if (pinned && pinned.kind === entry.resource.kind) {
        resource = pinned;
        revision = res.pinnedRevision;
      }
    }
    if (resource.kind === "instruction") {
      const entrySet = resource.setId ?? "default";
      if (entrySet !== activeSetId) continue;
    }
    if (resource.kind !== "suite" && !(resource.kind === "profile" && resource.nativeSubagentEligible === false))
      entryRevisions[entry.id] = revision;
    resolvedPairs.push({ entry, resource });
  }

  const skills: LibrarySkill[] = [];
  const skillNames = new Set<string>();
  const addSkill = (s: LibrarySkill) => {
    if (skillNames.has(s.name)) return;
    skillNames.add(s.name);
    skills.push(s);
  };
  for (const { resource } of resolvedPairs) {
    if (resource.kind === "skill") addSkill(resource);
  }

  const servers: { name: string; server: LibraryMcp }[] = [];
  const serverNames = new Set<string>();
  const addServer = (name: string, server: LibraryMcp) => {
    if (serverNames.has(name)) return;
    serverNames.add(name);
    servers.push({ name, server });
  };
  for (const { resource } of resolvedPairs) {
    if (resource.kind === "mcp") addServer(`ramulus-${resource.name}`, resource.server);
  }

  const subagents: NonNullable<LibraryAdoption["subagents"]> = [];
  for (const { resource } of resolvedPairs) {
    if (resource.kind === "profile" && resource.nativeSubagentEligible !== false) {
      subagents.push({
        name: resource.name,
        description: resource.description,
        text: resource.text,
        ...(resource.model !== undefined ? { model: resource.model } : {}),
        ...(resource.effort !== undefined ? { effort: resource.effort } : {}),
        ...(resource.bundledSkills?.length || resource.optionalLibrarySkills?.length
          ? {
              skills: [
                ...(resource.bundledSkills?.map((s) => s.name) ?? []),
                ...(resource.optionalLibrarySkills ?? []),
              ],
            }
          : {}),
        ...(resource.bundledMcp?.length || resource.optionalLibraryMcp?.length
          ? {
              mcpServers: [
                ...(resource.bundledMcp?.map((m) => `ramulus-${m.name}`) ?? []),
                ...(resource.optionalLibraryMcp?.map((m) => `ramulus-${m}`) ?? []),
              ],
            }
          : {}),
      });
    }
  }

  const instructions = resolvedPairs
    .map(({ resource }) => resource)
    .filter((resource): resource is LibraryInstruction => resource.kind === "instruction")
    .sort((a, b) => a.order - b.order)
    .map((resource) => {
      const addendum = resource.executorAddenda?.[executor]?.trim();
      return addendum ? `${resource.text.trim()}\n\n${addendum}` : resource.text;
    })
    .join("\n\n");

  return {
    instructions,
    entryRevisions,
    ...(accountAdditions.length ? { accountAdditions } : {}),
    skills,
    hooks: resolvedPairs.flatMap(({ entry, resource }) =>
      resource.kind === "hook" ? [{ id: entry.id, hook: resource }] : [],
    ),
    servers,
    ...(subagents.length ? { subagents } : {}),
    guidanceScenario: "default",
  };
}
