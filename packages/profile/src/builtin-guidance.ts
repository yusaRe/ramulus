import {
  type BUILTIN_GENERAL_SKILL_SLUGS,
  inferRoleArchetype,
  type RamulusEnvContext,
  type RoleArchetype,
} from "@ramulus/core";

// All staged executors share this layout, including those without top-level Skill links.
function readGuide(name: string) {
  return `\`cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/${name}/SKILL.md"\``;
}

export function builtinDiscovery(compact: boolean, example?: string) {
  const lookup = example ?? readGuide("<name>");
  const index = '`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"`';
  if (compact) return `- Before Ramulus CLI, read matching Skill. ${lookup} or \`load_skill\`. Fallback ${index}.`;
  return `- Before Ramulus CLI use, read the matching Skill. ${lookup} or \`load_skill\`. Unsure or missing? Check ${index}.`;
}

type Builtin = (typeof BUILTIN_GENERAL_SKILL_SLUGS)[number];

// The full routing rules live in ramulus-env. Give priority to a role's likely tasks
// without changing the adopted set or requiring any particular tool.
const roleTasks: Record<RoleArchetype, readonly Builtin[]> = {
  builder: ["ramulus-worktree", "ramulus-browser", "ramulus-workspace-ops"],
  critic: ["ramulus-browser", "ramulus-worktree", "ramulus-history"],
  scout: ["ramulus-history", "ramulus-spec", "ramulus-help"],
  planner: ["ramulus-orchestration", "ramulus-spec", "ramulus-worktree"],
  chronicler: ["ramulus-history", "ramulus-help", "ramulus-spec"],
};

const commonTasks: readonly Builtin[] = [
  "ramulus-history",
  "ramulus-orchestration",
  "ramulus-plans",
  "ramulus-library",
  "ramulus-settings",
  "ramulus-spec",
  "ramulus-workspace-ops",
  "ramulus-help",
  "ramulus-core",
];

export function builtinTaskHints(
  enabled: ReadonlySet<string>,
  options: {
    profileName?: string | null | undefined;
    archetype?: RoleArchetype | undefined;
    readOnly?: boolean | undefined;
    envContext?: RamulusEnvContext | null | undefined;
  },
) {
  const role = options.profileName ? inferRoleArchetype(options.profileName, options.archetype) : null;
  const env = options.envContext;
  const tasks: Partial<Record<Builtin, string | undefined>> = {
    "ramulus-history": "Past chats",
    "ramulus-orchestration": options.readOnly ? "Agent reports" : "Delegation",
    "ramulus-plans": "Schedules",
    "ramulus-library": "Skill packages",
    "ramulus-settings": "Workbench settings",
    "ramulus-spec": "Requirements",
    "ramulus-workspace-ops": "Terminals",
    "ramulus-help": "Product help",
    "ramulus-core": "Receipts",
    "ramulus-browser": env?.browserReady === false ? undefined : "Web checks",
    "ramulus-worktree": env?.isGit ? (options.readOnly ? "Compare worktrees" : "Parallel edits") : undefined,
  };
  const names = new Set<Builtin>(role ? roleTasks[role] : []);
  if (env?.activeSpecCount) names.add("ramulus-spec");
  if (env?.planCount) names.add("ramulus-plans");
  if (env?.activeTerminalCount) names.add("ramulus-workspace-ops");
  for (const name of commonTasks) names.add(name);
  return [...names].flatMap((name) => {
    if (!enabled.has(name) || !tasks[name]) return [];
    return [{ name, hint: `${tasks[name]} → read \`${name}\``, example: `${tasks[name]} → ${readGuide(name)}` }];
  });
}
