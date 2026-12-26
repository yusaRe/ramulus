// Shared leaf metadata contracts for Skills, Profiles, and Suites.
import { z } from "zod";

export const RoleArchetype = z.enum(["planner", "scout", "builder", "critic", "chronicler"]);
export type RoleArchetype = z.infer<typeof RoleArchetype>;

/**
 * Canonical role archetype inference shared across Host routing and Library UI previews.
 * Honors an explicit archetype first, then falls back to well-known role slug patterns.
 */
export function inferRoleArchetype(roleName: string, explicit?: RoleArchetype | null): RoleArchetype {
  if (explicit) return explicit;
  const n = roleName.toLowerCase();
  if (n.includes("wiki") || n.includes("spec") || n.includes("doc") || n.includes("chronicler") || n.includes("writer"))
    return "chronicler";
  if (
    n.includes("review") ||
    n.includes("critic") ||
    n.includes("audit") ||
    n.includes("judge") ||
    n.includes("verif") ||
    n.includes("fact") ||
    n.includes("guard")
  )
    return "critic";
  if (
    n.includes("scout") ||
    n.includes("research") ||
    n.includes("explor") ||
    n.includes("cartograph") ||
    n.includes("mapper") ||
    n.includes("analyst")
  )
    return "scout";
  if (
    n.includes("coord") ||
    n.includes("lead") ||
    n.includes("architect") ||
    n.includes("chair") ||
    n.includes("director") ||
    n.includes("editor") ||
    n.includes("orchestrat") ||
    n.includes("planner")
  )
    return "planner";
  return "builder";
}

export const SuiteCategory = z.enum(["delivery", "quality", "knowledge", "multi-host"]);
export type SuiteCategory = z.infer<typeof SuiteCategory>;

export const SuiteStarter = z.object({
  label: z.string().trim().min(1).max(64),
  prompt: z.string().trim().min(1).max(400),
});
export type SuiteStarter = z.infer<typeof SuiteStarter>;

export const SkillDomain = z.enum([
  "core",
  "orchestration",
  "worktree",
  "plans",
  "genui",
  "spec",
  "browser",
  "computer",
  "companion",
  "library",
  "workspace-ops",
  "help",
  "custom",
]);
export type SkillDomain = z.infer<typeof SkillDomain>;

export const GuidanceScenario = z.enum([
  "default",
  "spec",
  "orchestration",
  "companion",
  "browser",
  "computer",
  "computer_live",
]);
export type GuidanceScenario = z.infer<typeof GuidanceScenario>;

export const BoundBrowserEnvSummary = z.object({
  id: z.string().min(1),
  url: z.string().default(""),
  title: z.string().optional(),
  backend: z.string().optional(),
});
export type BoundBrowserEnvSummary = z.infer<typeof BoundBrowserEnvSummary>;

export const BoundComputerEnvSummary = z.object({
  id: z.string().min(1),
  targetLabel: z.string().min(1),
  targetKind: z.string().min(1),
  displayId: z.number().int().nullable().optional(),
  mode: z.enum(["background", "live"]).optional(),
});
export type BoundComputerEnvSummary = z.infer<typeof BoundComputerEnvSummary>;

export const RamulusEnvContext = z.object({
  hostName: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  projectWorkspaceCount: z.number().int().nonnegative().optional(),
  workspaceName: z.string().nullable().optional(),
  isGit: z.boolean().optional(),
  gitBranch: z.string().nullable().optional(),
  isWorktree: z.boolean().optional(),
  worktreeDepth: z.number().int().nonnegative().optional(),
  originWorkspaceName: z.string().nullable().optional(),
  baseRef: z.string().nullable().optional(),
  siblingWorktreeCount: z.number().int().nonnegative().optional(),
  activeSpecCount: z.number().int().nonnegative().optional(),
  planCount: z.number().int().nonnegative().optional(),
  peerHostCount: z.number().int().nonnegative().optional(),
  activeTerminalCount: z.number().int().nonnegative().optional(),
  activeBrowserCount: z.number().int().nonnegative().optional(),
  activeComputerCount: z.number().int().nonnegative().optional(),
  browserReady: z.boolean().optional(),
  computerReady: z.boolean().optional(),
  computerLiveReady: z.boolean().optional(),
  boundBrowserSession: BoundBrowserEnvSummary.nullable().optional(),
  boundComputerSession: BoundComputerEnvSummary.nullable().optional(),
});
export type RamulusEnvContext = z.infer<typeof RamulusEnvContext>;

const builtinSkillSlug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** Canonical ordered list of the 15 user-configurable general built-in Ramulus capability skills. */
export const BUILTIN_GENERAL_SKILL_SLUGS = [
  "ramulus-genui",
  "ramulus-browser",
  "ramulus-computer",
  "ramulus-computer-live",
  "ramulus-video-studio",
  "ramulus-orchestration",
  "ramulus-worktree",
  "ramulus-spec",
  "ramulus-plans",
  "ramulus-workspace-ops",
  "ramulus-history",
  "ramulus-library",
  "ramulus-settings",
  "ramulus-core",
  "ramulus-help",
] as const;

/** Internal Companion-turn-only built-in skills (managed strictly by Companion role, never exposed in general toggles). */
export const COMPANION_ROLE_SKILL_SLUGS = [
  "ramulus-companion-main",
  "ramulus-companion-worker",
  "ramulus-companion-delegate",
] as const;

export const BuiltinSkillsPolicy = z.object({
  /** Master switch for built-in Ramulus capability skills (when false, all general built-in skills are off). */
  enabled: z.boolean().default(true),
  /** Individual general built-in skill slugs disabled while `enabled` is true. */
  disabled: z.array(builtinSkillSlug).max(64).default([]),
});
export type BuiltinSkillsPolicy = z.infer<typeof BuiltinSkillsPolicy>;

export const DEFAULT_BUILTIN_SKILLS_POLICY: BuiltinSkillsPolicy = {
  enabled: true,
  disabled: [],
};

export function normalizeBuiltinSkillsPolicy(policy?: BuiltinSkillsPolicy | null): BuiltinSkillsPolicy {
  if (!policy) return { enabled: true, disabled: [] };
  if (!policy.enabled) return { enabled: false, disabled: [] };
  const unique = [...new Set(policy.disabled)].sort();
  return { enabled: true, disabled: unique };
}

export function isAllBuiltinSkillsEnabled(policy?: BuiltinSkillsPolicy | null): boolean {
  const norm = normalizeBuiltinSkillsPolicy(policy);
  return norm.enabled && norm.disabled.length === 0;
}

export function isBuiltinSkillEnabled(name: string, policy?: BuiltinSkillsPolicy | null): boolean {
  const norm = normalizeBuiltinSkillsPolicy(policy);
  if (!norm.enabled) return false;
  return !norm.disabled.includes(name);
}

export function countEnabledBuiltinSkills(allNames: readonly string[], policy?: BuiltinSkillsPolicy | null): number {
  const norm = normalizeBuiltinSkillsPolicy(policy);
  if (!norm.enabled) return 0;
  if (norm.disabled.length === 0) return allNames.length;
  const disabledSet = new Set(norm.disabled);
  let count = 0;
  for (const name of allNames) {
    if (!disabledSet.has(name)) count += 1;
  }
  return count;
}

export function builtinSkillsPoliciesEqual(
  a?: BuiltinSkillsPolicy | null,
  b?: BuiltinSkillsPolicy | null,
  allNames?: readonly string[],
): boolean {
  const na = normalizeBuiltinSkillsPolicy(a);
  const nb = normalizeBuiltinSkillsPolicy(b);
  if (allNames && allNames.length > 0) {
    for (const name of allNames) {
      if (isBuiltinSkillEnabled(name, na) !== isBuiltinSkillEnabled(name, nb)) return false;
    }
    return true;
  }
  if (na.enabled !== nb.enabled) return false;
  if (na.disabled.length !== nb.disabled.length) return false;
  for (let i = 0; i < na.disabled.length; i += 1) {
    if (na.disabled[i] !== nb.disabled[i]) return false;
  }
  return true;
}

export function toggleAllBuiltinSkillsInPolicy(nextEnabled: boolean): BuiltinSkillsPolicy {
  return nextEnabled ? { enabled: true, disabled: [] } : { enabled: false, disabled: [] };
}

export function toggleBuiltinSkillInPolicy(
  policy: BuiltinSkillsPolicy | null | undefined,
  name: string,
  nextEnabled: boolean,
  allNames: readonly string[],
): BuiltinSkillsPolicy {
  const cur = normalizeBuiltinSkillsPolicy(policy);
  if (nextEnabled) {
    if (!cur.enabled) {
      return {
        enabled: true,
        disabled: [...new Set(allNames.filter((n) => n !== name))].sort(),
      };
    }
    return {
      enabled: true,
      disabled: cur.disabled.filter((n) => n !== name),
    };
  }
  if (!cur.enabled) return { enabled: false, disabled: [] };
  const nextDisabled = new Set(cur.disabled);
  nextDisabled.add(name);
  if (allNames.length > 0 && allNames.every((n) => nextDisabled.has(n))) {
    return { enabled: false, disabled: [] };
  }
  return {
    enabled: true,
    disabled: [...nextDisabled].sort(),
  };
}
