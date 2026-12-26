// Guidance-First Adoption Resolver assembling scenario-tailored L0 Environment Guidance,
// native built-in Ramulus Skills and their fallback index, self-contained Profile & Suite packages,
// and Workspace Library entries into an immutable snapshot.
import { createHash } from "node:crypto";
import {
  type AdoptLibraryOptions,
  type AgentAdoptionSummary,
  adoptLibrary,
  type BuiltinSkillsPolicy,
  browserTargetGuidance,
  type CompanionTurnRole,
  type CompanionWorkspaceGrant,
  type ContentDigest,
  estimateTokens,
  type GraphLaunchMode,
  type GuidanceScenario,
  isBuiltinSkillEnabled,
  type LibraryAdoption,
  type LibraryEntry,
  type LibraryMcp,
  type LibrarySkill,
  type PermissionMode,
  type ProfilePackage,
  type RamulusEnvContext,
  type RoleArchetype,
  type SkillPackage,
  type SuitePackage,
} from "@ramulus/core";
import { builtinDiscovery, builtinTaskHints } from "./builtin-guidance.ts";
import { computeTreeDigest } from "./digest.ts";
import { defaultProfileCatalog, type ProfileCatalog } from "./registry.ts";

const NATIVE_SUBAGENT_EXECUTORS = new Set([
  "ramulus",
  "claude",
  "codex",
  "opencode",
  "gemini",
  "grok",
  "copilot",
  "omp",
  "agy",
]);
const MAX_DIGEST_CACHE_ENTRIES = 512;
const entryDigestCache = new Map<string, ContentDigest>();

function entryCachePrefix(entry: LibraryEntry): string {
  return `${entry.id}:${entry.revision}:${entry.createdAt}`;
}

function cachedDigest(
  key: string | null,
  existing: string | undefined,
  files: () => Record<string, string>,
): ContentDigest {
  if (existing) return existing as ContentDigest;
  if (key) {
    const hit = entryDigestCache.get(key);
    if (hit) {
      // Refresh LRU order.
      entryDigestCache.delete(key);
      entryDigestCache.set(key, hit);
      return hit;
    }
  }
  const digest = computeTreeDigest(files());
  if (key) {
    if (entryDigestCache.size >= MAX_DIGEST_CACHE_ENTRIES) {
      const oldest = entryDigestCache.keys().next();
      if (!oldest.done) entryDigestCache.delete(oldest.value);
    }
    entryDigestCache.set(key, digest);
  }
  return digest;
}

export interface ResolveAdoptionInput {
  workspaceId: string;
  executor: string;
  cliVersion: string;
  libraryEntries: readonly LibraryEntry[];
  /** True when the Agent runs in unified `read-only` permission mode (injects concise L0 read-only cue). */
  readOnly?: boolean | undefined;
  /** Optional guidance scenario tailoring L0 Environment Guidance (derived from companionRole/suite/profile if omitted). */
  guidanceScenario?: GuidanceScenario | undefined;
  /** Optional live workspace/repo/asset facts rendered into L0 Environment Guidance. */
  envContext?: RamulusEnvContext | null | undefined;
  /** Optional Companion turn role to keep role-specific builtin Companion skills disjoint (`main` vs `worker` vs `delegate`). */
  companionRole?: CompanionTurnRole | null | undefined;
  suiteName?: string | null;
  profileName?: string | null;
  /** Optional explicit extra instructions (e.g. Planning Boundary or Design context header). */
  extraInstructions?: string;
  /** Optional explicit extra skill packages (e.g. Design package). */
  extraSkills?: readonly SkillPackage[];
  /** Active instruction set ID (default: "default"). */
  activeInstructionSetId?: string;
  /** Optional historical revision lookup for pinnedRevision targets. */
  resolveRevision?: AdoptLibraryOptions["resolveRevision"];
  /** Optional Skill Router configuration from Host LibrarySettings. */
  skillRouter?: { enabled: boolean; generateSlashStubs?: boolean };
  /** Optional policy enabling/disabling general built-in Ramulus capability skills (default: all enabled). */
  builtinSkillsPolicy?: BuiltinSkillsPolicy | null | undefined;
  /** Spec implementation can use orchestration guidance while still requiring its domain skill. */
  requiresSpecSkill?: boolean;
  /** Compact resolved team roster summary injected into L0 when a Suite is active. */
  resolvedRosterSummary?: readonly L0RosterEntry[] | undefined;
  /** Orchestration launch mode (`"confirm"` stages DAGs for review before running). */
  graphLaunchMode?: GraphLaunchMode | undefined;
  now?: number;
  catalog?: ProfileCatalog;
}

export interface ResolvedAdoption {
  adoption: LibraryAdoption;
  summary: AgentAdoptionSummary;
  suite: SuitePackage | null;
  profile: ProfilePackage | null;
}

const COMPANION_ROLE_SKILLS = new Set([
  "ramulus-companion-main",
  "ramulus-companion-worker",
  "ramulus-companion-delegate",
]);
const COMPANION_SKILL_BY_ROLE: Record<CompanionTurnRole, string> = {
  main: "ramulus-companion-main",
  worker: "ramulus-companion-worker",
  delegate: "ramulus-companion-delegate",
};

function skillToLibrarySkill(pkg: SkillPackage): LibrarySkill {
  return {
    kind: "skill",
    name: pkg.name,
    description: pkg.description,
    text: pkg.entryMarkdown,
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    version: pkg.version,
    digest: pkg.digest,
    source: pkg.source,
  };
}

export function librarySkillToPackage(entry: LibraryEntry): SkillPackage | null {
  if (entry.resource.kind !== "skill") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  return {
    kind: "skill",
    name: r.name,
    source: r.source ?? "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:skill:${r.name}`, r.digest, () => ({
      "SKILL.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description.slice(0, 256),
    domain: r.domain ?? "custom",
    entryMarkdown: r.text,
    references: r.references ?? {},
    readOnly: false,
  };
}

export function libraryProfileToPackage(entry: LibraryEntry): ProfilePackage | null {
  if (entry.resource.kind !== "profile") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  const bundledSkills: SkillPackage[] = (r.bundledSkills ?? []).map((s, idx) => ({
    kind: "skill",
    name: s.name,
    source: "bundled",
    version: s.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:profile:skill:${idx}:${s.name}`, s.digest, () => ({
      "SKILL.md": s.text,
      ...(s.references ?? {}),
    })),
    description: s.description.slice(0, 256),
    domain: s.domain ?? "custom",
    entryMarkdown: s.text,
    references: s.references ?? {},
    readOnly: false,
  }));
  return {
    kind: "profile",
    name: r.name,
    source: "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:profile:${r.name}`, r.digest, () => ({
      "PROFILE.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters?.length ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    references: r.references ?? {},
    bundledSkills,
    bundledMcp: r.bundledMcp ?? [],
    optionalLibrarySkills: r.optionalLibrarySkills ?? [],
    optionalLibraryMcp: r.optionalLibraryMcp ?? [],
    access: r.access ?? "workspace",
    ...(r.archetype ? { archetype: r.archetype } : {}),
    ...(r.executor !== undefined ? { executor: r.executor } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
    ...(r.effort !== undefined ? { effort: r.effort } : {}),
    ...(r.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: r.preferHeterogeneousFrom } : {}),
    ...(r.requiredHostTags?.length ? { requiredHostTags: r.requiredHostTags } : {}),
    nativeSubagentEligible: r.nativeSubagentEligible ?? true,
    readOnly: false,
  };
}

export function librarySuiteToPackage(entry: LibraryEntry): SuitePackage | null {
  if (entry.resource.kind !== "suite") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  const profiles: ProfilePackage[] = r.profiles.map((p, pIdx) => ({
    kind: "profile",
    name: p.name,
    source: "suite",
    version: p.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:profile:${pIdx}:${p.name}`, p.digest, () => ({
      "PROFILE.md": p.text,
      ...(p.references ?? {}),
    })),
    description: p.description,
    category: p.category ?? "delivery",
    ...(p.whenToUse ? { whenToUse: p.whenToUse } : {}),
    ...(p.starters?.length ? { starters: p.starters } : {}),
    entryMarkdown: p.text,
    references: p.references ?? {},
    bundledSkills: (p.bundledSkills ?? []).map((s, sIdx) => ({
      kind: "skill",
      name: s.name,
      source: "bundled",
      version: s.version ?? `rev-${entry.revision}`,
      digest: cachedDigest(`${prefix}:suite:profile:${pIdx}:skill:${sIdx}:${s.name}`, s.digest, () => ({
        "SKILL.md": s.text,
        ...(s.references ?? {}),
      })),
      description: s.description.slice(0, 256),
      domain: s.domain ?? "custom",
      entryMarkdown: s.text,
      references: s.references ?? {},
      readOnly: false,
    })),
    bundledMcp: p.bundledMcp ?? [],
    optionalLibrarySkills: p.optionalLibrarySkills ?? [],
    optionalLibraryMcp: p.optionalLibraryMcp ?? [],
    access: p.access ?? "workspace",
    ...(p.archetype ? { archetype: p.archetype } : {}),
    ...(p.executor !== undefined ? { executor: p.executor } : {}),
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
    ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
    nativeSubagentEligible: p.nativeSubagentEligible ?? true,
    readOnly: false,
  }));
  const sharedSkills: SkillPackage[] = (r.sharedSkills ?? []).map((s, idx) => ({
    kind: "skill",
    name: s.name,
    source: "bundled",
    version: s.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:skill:${idx}:${s.name}`, s.digest, () => ({
      "SKILL.md": s.text,
      ...(s.references ?? {}),
    })),
    description: s.description,
    domain: s.domain ?? "custom",
    entryMarkdown: s.text,
    references: s.references ?? {},
    readOnly: false,
  }));
  return {
    kind: "suite",
    name: r.name,
    source: "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:${r.name}`, r.digest, () => ({
      "SUITE.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters?.length ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    orchestration: r.orchestration,
    profiles,
    ...(r.requiresProfiles?.length ? { requiresProfiles: r.requiresProfiles } : {}),
    ...(r.requiresSkills?.length ? { requiresSkills: r.requiresSkills } : {}),
    sharedSkills,
    references: r.references ?? {},
    templates: r.templates ?? {},
    readOnly: false,
  };
}

export interface L0RosterEntry {
  role: string;
  archetype?: string | null | undefined;
  executor: string;
}

export interface L0BootstrapOptions {
  scenario: GuidanceScenario;
  envContext?: RamulusEnvContext | null | undefined;
  skills?: readonly { name: string; description: string; source?: string | undefined }[] | undefined;
  isReadOnly?: boolean | undefined;
  suiteName?: string | null | undefined;
  profileName?: string | null | undefined;
  archetype?: RoleArchetype | undefined;
  companionRole?: CompanionTurnRole | null | undefined;
  graphLaunchMode?: GraphLaunchMode | undefined;
  usesSpecSkill?: boolean | undefined;
  resolvedRosterSummary?: readonly L0RosterEntry[] | undefined;
}

function clipLabel(value: string | null | undefined, max = 48): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function formatEnvContextLine(
  ctx: RamulusEnvContext | null | undefined,
  opts: { allowBrowserReady?: boolean; allowComputerReady?: boolean; allowComputerLiveReady?: boolean } = {},
): string | null {
  if (!ctx) return null;
  const parts: string[] = [];
  const host = clipLabel(ctx.hostName);
  if (host) parts.push(`Host ${host}`);
  const project = clipLabel(ctx.projectName);
  const projectWsCount = ctx.projectWorkspaceCount ?? 0;
  if (project && projectWsCount > 1) {
    parts.push(`Project ${project} (${projectWsCount} workspaces)`);
  } else if (project) {
    parts.push(`Project ${project}`);
  }
  const workspace = clipLabel(ctx.workspaceName);
  if (workspace) parts.push(`Workspace ${workspace}`);

  const branch = clipLabel(ctx.gitBranch);
  const baseRef = clipLabel(ctx.baseRef);
  const siblings = ctx.siblingWorktreeCount ?? 0;
  if (ctx.isGit || branch || ctx.isWorktree || siblings > 0) {
    const gitNotes: string[] = [];
    if (ctx.isWorktree) {
      gitNotes.push(baseRef && baseRef !== branch ? `worktree <- ${baseRef}` : "worktree");
    }
    if (siblings > 0) gitNotes.push(`+${siblings} sibling ${siblings === 1 ? "worktree" : "worktrees"}`);
    const gitHead = branch ? `Git ${branch}` : "Git";
    parts.push(gitNotes.length ? `${gitHead} (${gitNotes.join(", ")})` : gitHead);
  }

  const assets: string[] = [];
  if (ctx.activeSpecCount && ctx.activeSpecCount > 0) {
    assets.push(`${ctx.activeSpecCount} active ${ctx.activeSpecCount === 1 ? "spec" : "specs"}`);
  }
  if (ctx.planCount && ctx.planCount > 0) {
    assets.push(`${ctx.planCount} ${ctx.planCount === 1 ? "plan" : "plans"}`);
  }
  if (ctx.peerHostCount && ctx.peerHostCount > 0) {
    assets.push(`${ctx.peerHostCount} peer ${ctx.peerHostCount === 1 ? "host" : "hosts"}`);
  }
  if (ctx.activeTerminalCount && ctx.activeTerminalCount > 0) {
    assets.push(`${ctx.activeTerminalCount} ${ctx.activeTerminalCount === 1 ? "terminal" : "terminals"}`);
  }
  if (ctx.activeBrowserCount && ctx.activeBrowserCount > 0) {
    assets.push(`${ctx.activeBrowserCount} ${ctx.activeBrowserCount === 1 ? "browser" : "browsers"}`);
  }
  if (ctx.activeComputerCount && ctx.activeComputerCount > 0) {
    assets.push(`${ctx.activeComputerCount} computer ${ctx.activeComputerCount === 1 ? "session" : "sessions"}`);
  }
  if (assets.length > 0) {
    parts.push(assets.join(", "));
  }

  const ready: string[] = [];
  if (ctx.browserReady && opts.allowBrowserReady !== false) ready.push("browser");
  if (ctx.computerReady && opts.allowComputerReady !== false) ready.push("computer");
  if (ctx.computerLiveReady && opts.allowComputerLiveReady !== false) ready.push("computer-live");
  if (ready.length > 0) {
    parts.push(`Ready: ${ready.join(", ")}`);
  }

  if (ctx.boundBrowserSession?.id) {
    const label = clipLabel(ctx.boundBrowserSession.url || ctx.boundBrowserSession.title, 42);
    parts.push(
      label ? `Bound browser ${ctx.boundBrowserSession.id} (${label})` : `Bound browser ${ctx.boundBrowserSession.id}`,
    );
  }
  if (ctx.boundComputerSession?.id) {
    const label = clipLabel(ctx.boundComputerSession.targetLabel, 36);
    const liveTag = ctx.boundComputerSession.mode === "live" ? " [live]" : "";
    parts.push(
      label
        ? `Bound computer ${ctx.boundComputerSession.id}${liveTag} (${label})`
        : `Bound computer ${ctx.boundComputerSession.id}${liveTag}`,
    );
  }

  return parts.length > 0 ? `- Env: ${parts.join(" · ")}.` : null;
}

const liveOptIn =
  "Start `ramulus-computer-live` only for explicit “Go Live” or Live mode by name. “Show me the button in real time”, demos and recording never start Live.";
const actionGuidance = "For actions, inspect, act and verify to completion.";

function scenarioGuidanceLine(options: L0BootstrapOptions, hasBuiltin: (name: string) => boolean): string | null {
  const { scenario, companionRole, usesSpecSkill, envContext, isReadOnly: readOnly } = options;
  const action = readOnly ? "Observe only." : `${actionGuidance} Recover stale controls yourself.`;
  const liveReminder = hasBuiltin("ramulus-computer-live") && envContext?.computerLiveReady ? `\n- ${liveOptIn}` : "";
  switch (scenario) {
    case "default":
      return "- Use native tools first for edits, search and single-tree Git.";
    case "spec":
      return `- Spec session: ${hasBuiltin("ramulus-spec") ? "load `ramulus-spec` directly. " : ""}Honor any active Planning Boundary (\`allowCodeWrite=false\`) before editing code.`;
    case "orchestration": {
      const guides = [
        usesSpecSkill && hasBuiltin("ramulus-spec") && "`ramulus-spec`",
        hasBuiltin("ramulus-orchestration") && "`ramulus-orchestration`",
      ].filter(Boolean);
      const lines = [
        usesSpecSkill
          ? "- Spec-driven orchestration: honor Planning Boundary before approval."
          : "- Orchestration session.",
      ];
      if (guides.length) lines.push(`Load ${guides.join(" and ")} directly.`);
      if (hasBuiltin("ramulus-worktree") && envContext?.isGit !== false && !readOnly) {
        lines.push("Parallel edits → `ramulus-worktree`.");
      }
      if (usesSpecSkill && hasBuiltin("ramulus-spec") && !readOnly)
        lines.push("After verification → `ramulus spec task check`.");
      return lines.join(" ");
    }
    case "browser": {
      if (!hasBuiltin("ramulus-browser")) return null;
      const bound = envContext?.boundBrowserSession?.id;
      const hasComputer = hasBuiltin("ramulus-computer");
      const session = bound ? `Keep bound session \`${bound}\` for matching work.` : "Reuse the matching task session.";
      const dialogs = hasComputer
        ? " OS dialogs → background `ramulus-computer`, then verify in the same tab. No automatic foreground fallback."
        : "";
      return `- Browser Co-Pilot: ${browserTargetGuidance(true, hasComputer)} ${session} ${action} Keep forms and in-page dialogs here. Use snapshot/batch/console/network and human handoff for sign-in.${dialogs}${liveReminder}`;
    }
    case "computer": {
      if (!hasBuiltin("ramulus-computer")) return null;
      const bound = envContext?.boundComputerSession?.id;
      const target = bound
        ? `keep bound session \`${bound}\` for matching work`
        : "verify an existing window in `targets`";
      const browser = hasBuiltin("ramulus-browser");
      const check =
        browser && envContext?.browserReady === false ? " Check `ramulus browser status` once if needed." : "";
      return `- Computer Co-Pilot: ${browserTargetGuidance(browser, true)}${check} Apps/OS dialogs and pointing out buttons → \`ramulus-computer\` (background input first), ${target}. ${action} Recheck tab after dialogs. Hand off sign-in. No automatic foreground fallback or display substitution.${liveReminder}`;
    }
    case "computer_live": {
      if (!hasBuiltin("ramulus-computer-live") || !envContext?.computerLiveReady) return null;
      const bound = envContext.boundComputerSession;
      if (!bound?.id || bound.mode !== "live") {
        return `- ${liveOptIn} No Live session is bound. Never join another session or switch modes on your own.`;
      }
      const hasComputer = hasBuiltin("ramulus-computer");
      const handoff = hasComputer
        ? " Hand off long/unattended tasks to `ramulus-computer` only with operator approval."
        : "";
      return `- Computer Live: Verify bound Live session \`${bound.id}\` is still active via shell \`"$RAMULUS_CLI_BIN" computer session list --json\`. Use \`ramulus-computer-live\` and fresh frames. \`guide\` only annotates, \`act\` allows requested actions. Recheck brief \`controller.liveGesture\` input without asking for handback. Yield on takeover, \`physical_preempt\` or \`stale_frame_nack\`. Never restart a stopped session.${handoff}`;
    }
    case "companion": {
      const companionSkill = companionRole ? COMPANION_SKILL_BY_ROLE[companionRole] : "ramulus-companion-*";
      if (companionRole === "main" && hasBuiltin(companionSkill)) {
        return [
          "- **Companion Main** — aim for 3–5 seconds in the user’s language. Skip setup and probes. Keep reasoning and logs private. Plain text is for Host recovery only.",
          '- **Do it yourself by default**, including follow-ups, several lookups, calculations and small comparisons. Publish only the result via `"$RAMULUS_CLI_BIN" companion publish --intent answer --text "…"`.',
          '- If work takes time, send `"$RAMULUS_CLI_BIN" companion publish --intent progress --text "…"` as a standalone call and continue yourself. If unsure, check scope first.',
          '- Recover missing context via `"$RAMULUS_CLI_BIN" companion chat history --limit 8 --json`. Latest instructions override history. Ask if scope is unclear. Check operand order and signs for every subtotal.',
          '- **Only for confirmed long-running work** (large batches, sustained waits) within grants, start one Worker via `"$RAMULUS_CLI_BIN" companion worker start --title "…" --brief "…" --json`. Use a public title. Request evidence within 30 seconds. Never use native subagents.',
          "- **Handoff** — check accepted `workerId` receipts privately, then confirm via `--intent answer`. If blocked, publish the reason and next step immediately. End this turn. Never poll, take over or stop other work.",
          "- **Brief updates and handoffs** — one short sentence without jargon, rules or file lists.",
          "- **Within 60 seconds** deliver a verified finding or blocker beyond the handoff. On wake, verify and publish each result immediately even if others are blocked. Combine related updates. Finish with a complete, self-contained answer.",
          "- Ask via `--intent question` with optional `--choice`. Use `--text-file -` for multiline Markdown. Reserve `companion turn silence --reason <why>` for empty background wakes. Keep maintenance silent.",
          `- If needed, run \`cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/${companionSkill}/SKILL.md"\` or \`load_skill\`.`,
        ].join("\n");
      }
      if (companionRole === "worker") {
        return [
          '- **Worker** — first run `"$RAMULUS_CLI_BIN" companion turn context --json`. Do the assigned work yourself within grants. Never delegate or reply to users.',
          '- Read only assigned files. Keep inputs read-only. Write only in scratch unless explicitly authorized. Report unclear scope as blocked. Report privately via `"$RAMULUS_CLI_BIN" companion worker report --status <done|failed> --summary "…"`.',
          "- Use the default working directory. Within 30 seconds send evidence or a blocker. Use `--status partial` only while working. Verify final report acceptance on every turn, including follow-ups. Never report plans.",
          '- Skip setup and help. If needed, read `"$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-companion-worker/SKILL.md"` or `load_skill`.',
        ].join("\n");
      }
      const roleGuide = `- Follow \`${companionSkill}\` via \`ramulus-env\` (\`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"\` or \`load_skill\`). Respect the active Companion role and grants.`;
      if (companionRole === "delegate") {
        return [
          roleGuide,
          '- Get the brief via `"$RAMULUS_CLI_BIN" companion turn context --json`. Report evidence and gaps privately via `"$RAMULUS_CLI_BIN" companion delegate report --status <completed|failed|needs_input> --summary "…"` (add `--needs-input` for a question). Only Main replies to users.',
        ].join("\n");
      }
      return roleGuide;
    }
  }
}

/** The main Companion must carry the chat delivery protocol alongside the shared guidance. */
export function buildL0Bootstrap(options: L0BootstrapOptions): string {
  const tokenBudget = options.scenario === "companion" && options.companionRole === "main" ? 700 : 350;
  const enabledBuiltinSet =
    options.skills !== undefined
      ? new Set(options.skills.filter((s) => s.source === "builtin").map((s) => s.name))
      : null;
  const hasBuiltin = (name: string) => (enabledBuiltinSet ? enabledBuiltinSet.has(name) : true);
  const hasAnyGeneralBuiltin = enabledBuiltinSet
    ? [...enabledBuiltinSet].some((name) => !COMPANION_ROLE_SKILLS.has(name))
    : true;
  const hasAnyBuiltin = enabledBuiltinSet ? enabledBuiltinSet.size > 0 : true;

  const discovery = hasAnyGeneralBuiltin && options.scenario !== "companion";
  const hints =
    discovery && enabledBuiltinSet && (options.scenario === "default" || options.scenario === "orchestration")
      ? builtinTaskHints(enabledBuiltinSet, {
          profileName: options.profileName,
          archetype: options.archetype,
          readOnly: options.isReadOnly,
          envContext: options.envContext,
        })
      : [];
  const heading = "## Ramulus Environment";
  const readyOptions = {
    allowBrowserReady: hasBuiltin("ramulus-browser"),
    allowComputerReady: hasBuiltin("ramulus-computer"),
    allowComputerLiveReady: hasBuiltin("ramulus-computer-live"),
  };
  const envLine = formatEnvContextLine(options.envContext, readyOptions);
  const guidance = scenarioGuidanceLine(options, hasBuiltin);
  // A Studio ID is a Host resource; searching the filesystem can pick unrelated footage.
  const studioHint =
    enabledBuiltinSet?.has("ramulus-video-studio") &&
    options.scenario !== "spec" &&
    options.scenario !== "companion" &&
    options.scenario !== "orchestration"
      ? "- Video edits only → `ramulus-video-studio`. vs-* → `computer studio` get. No FFmpeg, uploads or capture."
      : null;
  const sessionHint =
    options.scenario === "default" && !options.isReadOnly && enabledBuiltinSet?.has("ramulus-orchestration")
      ? "- Compact or start fresh → `agent compact` or `agent handoff`."
      : null;
  const worktreeHint =
    hasBuiltin("ramulus-worktree") &&
    options.envContext?.isGit &&
    (options.scenario === "default" || options.scenario === "browser" || options.scenario === "computer")
      ? options.isReadOnly
        ? "- Inspect worktrees with `ramulus-worktree` (list, diff, check-conflicts)."
        : "- Parallel → `ramulus-worktree`. Checkout → `worktree create`. Move chat → `worktree transfer`."
      : null;
  const scenarioLine = [guidance, worktreeHint, sessionHint, studioHint].filter(Boolean).join("\n");
  const readOnlyLine = options.isReadOnly
    ? "- Read-only role: inspect, analyze, and report without mutating repository files or Host state."
    : null;
  const profileLine = !options.suiteName && options.profileName ? `- Active role: \`${options.profileName}\`.` : null;
  const rosterLine =
    options.suiteName && options.resolvedRosterSummary?.length
      ? `- Team (${options.suiteName}): ${options.resolvedRosterSummary
          .map((r) => (r.archetype ? `${r.role}[${r.archetype}]=${r.executor}` : `${r.role}=${r.executor}`))
          .join(", ")}`
      : null;
  const fullDelegationLine = options.suiteName
    ? '- When delegating, pass `--profile <role>` on `"$RAMULUS_CLI_BIN" agent delegate` (or `"profile": "<role>"` per node in `assignment apply` JSON) and omit `--executor`/`--model`/`--effort` so Host applies Capability Routing and user defaults.'
    : null;
  const conciseDelegationLine = options.suiteName
    ? '- Delegate via `--profile <role>` (node `"profile"`). Omit `--executor`/`--model`/`--effort`.'
    : null;
  const hasGenui = hasBuiltin("ramulus-genui");
  const isOrchestrationCoordinator =
    options.scenario === "orchestration" && (options.profileName === "coordinator" || !options.profileName);
  const isOrchestrationWorker = options.scenario === "orchestration" && !isOrchestrationCoordinator;
  const isConfirmGraph = options.graphLaunchMode === "confirm";
  const orchFastPathLine =
    isConfirmGraph && hasBuiltin("ramulus-orchestration") && !isOrchestrationWorker
      ? '- **Confirm-graph mode:** Stage the full task DAG via `"$RAMULUS_CLI_BIN" assignment apply --input dag.json --confirm-graph --json` (omit `--wait`), summarize the proposed graph briefly, and end your turn — execution begins after the user reviews and confirms.'
      : isOrchestrationCoordinator && hasBuiltin("ramulus-orchestration")
        ? "- For authorized work use `agent delegate` for one task or `assignment apply --input dag.json` for a graph. With `--wait --json`, check inline `latestReport` and pending decisions before querying again."
        : isOrchestrationWorker && hasBuiltin("ramulus-orchestration")
          ? "- Report once via a final `ramulus-report` JSON block or `agent report`. Include evidence and any outstanding decisions."
          : null;
  const conciseOrchFastPathLine =
    isConfirmGraph && hasBuiltin("ramulus-orchestration") && !isOrchestrationWorker
      ? "- `assignment apply --input dag.json --confirm-graph --json` (omit `--wait`). Stop for user review."
      : isOrchestrationCoordinator && hasBuiltin("ramulus-orchestration")
        ? "- Use `--wait --json` when supported. Check inline reports and pending decisions."
        : isOrchestrationWorker && hasBuiltin("ramulus-orchestration")
          ? "- Report evidence and open decisions once via a final `ramulus-report` JSON block or `agent report`."
          : null;
  const visualCue =
    !hasGenui || (options.scenario === "companion" && options.companionRole && options.companionRole !== "main")
      ? null
      : options.scenario === "companion"
        ? "- **Visual replies (GenUI)** — before publishing charts, flows, comparisons or UI evidence, use `ramulus-genui` in `ramulus companion publish --intent answer --text`. For UI motion use replay and abs paths in `data-rm-img`/`data-src`/`data-rm-video`. Send refs on a bare line, no fence. Skip brief replies."
        : isOrchestrationWorker
          ? "- **Visual replies (GenUI)** — use `ramulus-genui` for visual evidence in complex reports. Keep brief reports in prose. Refs on a bare line, no fence."
          : "- **Visual replies (GenUI)** — use `ramulus-genui` once for charts, flows, timelines, 3+ options, UI changes, complex interactions or diagnostics. Skip simple replies. Bare refs, no fence.";
  const fullGenuiLine =
    !visualCue || options.scenario === "companion" || options.scenario === "orchestration"
      ? visualCue
      : visualCue +
        " Prefer `genui` over ASCII art for audits, risk/performance and multi-state findings. Use replay for UI motion/complex flows, shots for style changes, `.rm-card` and abs paths in `data-rm-img`/`data-src`/`data-rm-video`.";
  const emitAutomationRouting =
    options.scenario !== "browser" &&
    options.scenario !== "computer" &&
    options.scenario !== "computer_live" &&
    (options.scenario !== "companion" || options.companionRole === "main" || options.companionRole == null);
  const browserReady = Boolean(
    emitAutomationRouting && hasBuiltin("ramulus-browser") && options.envContext?.browserReady,
  );
  const computerReady = Boolean(
    emitAutomationRouting &&
      hasBuiltin("ramulus-computer") &&
      options.scenario !== "companion" &&
      options.envContext?.computerReady,
  );
  const computerLiveReady = Boolean(
    emitAutomationRouting &&
      hasBuiltin("ramulus-computer-live") &&
      options.scenario !== "companion" &&
      options.envContext?.computerLiveReady,
  );
  const automationLine = (compact: boolean) => {
    const routes: string[] = [];
    if (browserReady || computerReady) {
      routes.push(browserTargetGuidance(hasBuiltin("ramulus-browser"), computerReady));
      if (hasBuiltin("ramulus-browser") && options.envContext?.browserReady === false)
        routes.push("Check `ramulus browser status` once if needed.");
      if (!compact && browserReady) routes.push('Web/DOM → `"$RAMULUS_CLI_BIN" browser`.');
    }
    if (computerReady)
      routes.push(
        compact
          ? "Apps/OS dialogs → background Computer. No automatic foreground fallback."
          : 'User browser, native dialogs or requested recording → `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer`, existing window, background first). No automatic foreground fallback.',
      );
    if ((computerReady || browserReady) && !options.isReadOnly && options.scenario !== "companion") {
      routes.push(actionGuidance);
    }
    if (!routes.length) return computerLiveReady ? `- **Computer Live:** ${liveOptIn}` : null;
    const label = browserReady ? (computerReady ? "Browser & Computer" : "Browser") : "Computer";
    return `- **${label}:** ${routes.join(" ")}${computerLiveReady ? `\n- ${liveOptIn}` : ""}`;
  };
  const fullAutomationLine = automationLine(false);
  const conciseAutomationLine = automationLine(true);
  const customSkills = (options.skills ?? []).filter((s) => s.source !== "builtin");
  const customSkillsLine = customSkills.length
    ? `- Additional skills: ${customSkills.map((s) => `\`${s.name}\``).join(", ")}`
    : null;
  const refsLine = hasBuiltin("ramulus-core") ? "- Refs: `[Title](ramulus://<kind>/<id>)` (`ramulus-core`)." : null;
  const cliLine =
    options.scenario === "companion" && options.companionRole === "main" && hasBuiltin("ramulus-companion-main")
      ? "- Skip help for known flags. On exit 6, check `companion publish receipt --id <opId>` before retrying."
      : hasAnyBuiltin
        ? '- CLI `"$RAMULUS_CLI_BIN"` · `--help` · `--json --output-version 2`. Exit 6 → `receipt get <command-id> --json` before retry.'
        : null;

  const assemble = (...lines: Array<string | null | undefined>) => {
    const body = lines.filter(Boolean);
    return body.length > 0 ? [heading, ...body].join("\n") : "";
  };

  // Drop optional detail before losing the task, its permissions or the answer format.
  const preferredGenui = studioHint && options.scenario === "default" ? visualCue : fullGenuiLine;
  const verbose = [envLine, scenarioLine, orchFastPathLine, fullAutomationLine, preferredGenui];
  const role = [readOnlyLine, profileLine, rosterLine];
  const conciseVisualCue =
    visualCue && options.scenario === "orchestration"
      ? "- Use `ramulus-genui` for visual evidence in complex reports. Bare refs, no fence."
      : visualCue;
  const compactRoutes = [conciseOrchFastPathLine, conciseAutomationLine, conciseVisualCue];
  const compact = [scenarioLine, ...compactRoutes];
  const compactEnv = formatEnvContextLine(
    {
      workspaceName: options.envContext?.workspaceName,
      isGit: options.envContext?.isGit,
      gitBranch: options.envContext?.gitBranch,
      isWorktree: options.envContext?.isWorktree,
      siblingWorktreeCount: options.envContext?.siblingWorktreeCount,
      browserReady: options.envContext?.browserReady,
      computerReady: options.envContext?.computerReady,
      computerLiveReady: options.envContext?.computerLiveReady,
    },
    readyOptions,
  );
  const verboseVariants = [
    [...verbose, refsLine, ...role, fullDelegationLine, customSkillsLine],
    [...verbose, refsLine, ...role, fullDelegationLine],
    [...verbose, ...role, fullDelegationLine],
    [envLine, scenarioLine, orchFastPathLine, fullAutomationLine, visualCue, ...role, fullDelegationLine],
    [envLine, ...compact, ...role, fullDelegationLine],
  ];
  const compactVariants = [
    [envLine, ...compact, refsLine, ...role, conciseDelegationLine],
    [envLine, ...compact, readOnlyLine, profileLine, conciseDelegationLine],
    [compactEnv, ...compact, readOnlyLine, conciseDelegationLine],
    [compactEnv, guidance, worktreeHint, studioHint, ...compactRoutes, readOnlyLine, conciseDelegationLine],
    [compactEnv, guidance, worktreeHint, ...compactRoutes, readOnlyLine, conciseDelegationLine],
    [...compact, readOnlyLine, conciseDelegationLine],
  ];
  const conciseCli = discovery
    ? '- CLI `"$RAMULUS_CLI_BIN"`. Exit 6 → `receipt get <command-id> --json` before retry.'
    : cliLine;
  for (const [variants, short, cli] of [
    [verboseVariants, false, cliLine],
    [compactVariants, true, conciseCli],
  ] as const) {
    for (const lines of variants) {
      // A concrete example replaces the generic path only when it fits alongside the existing guidance.
      const context = lines.join("\n");
      const hint = hints.find(({ name }) => !context.includes(`\`${name}\``));
      if (hint) {
        const example = assemble(...lines, builtinDiscovery(short, hint.example), cli);
        if (estimateTokens(example) <= tokenBudget) return example;
      }
      const prompt = assemble(...lines, discovery ? builtinDiscovery(short) : null, cli);
      if (estimateTokens(prompt) <= tokenBudget) return prompt;
    }
  }
  // Even a crowded confirmation session must keep the target, Live opt-in and review gate.
  const essential = [
    guidance,
    conciseOrchFastPathLine,
    conciseAutomationLine,
    readOnlyLine && "- Read-only role. Observe and report only.",
    conciseDelegationLine,
    discovery ? builtinDiscovery(true) : null,
    conciseCli,
  ];
  const minimal = assemble(...essential, visualCue && "- Visuals → `ramulus-genui`.");
  if (estimateTokens(minimal) <= tokenBudget) return minimal;
  return assemble(...essential);
}

// Add cross-skill delivery cues to the effective snapshot only. Portable packages
// remain self-contained and a disabled or shadowed guide cannot be recommended.
const visualEvidence: Readonly<Record<string, string>> = {
  "ramulus-browser":
    "Compare verified screenshots with data-rm-showcase and absolute screenshotPath values. Use a replay for complex interactions when available.",
  "ramulus-computer":
    "Show verified UI changes with data-rm-showcase and requested recordings with data-rm-video. Use absolute media paths.",
  "ramulus-worktree": "Diagram branch relationships or compare multiple worktrees and conflicts when useful.",
  "ramulus-orchestration": "Show dependencies, parallel progress or a comparison of worker results.",
  "ramulus-spec": "Show architecture, a flow or design trade-offs.",
  "ramulus-plans": "Show a schedule timeline, run trends or failure patterns.",
  "ramulus-companion-main":
    "Send the visual in the published answer. Put a published reference on its own line outside fences.",
};

function addVisualGuidance(skills: LibrarySkill[]) {
  if (!skills.some((s) => s.source === "builtin" && s.name === "ramulus-genui")) return;
  for (const skill of skills) {
    if (skill.source !== "builtin" || !Object.hasOwn(visualEvidence, skill.name)) continue;
    const cue = `For complex results use \`ramulus-genui\` before replying. ${visualEvidence[skill.name]} Skip brief confirmations.`;
    skill.text = `${skill.text.trimEnd()}\n\n${cue}`;
    skill.digest = cachedDigest(skill.digest ? `visual:${skill.digest}:${cue}` : null, undefined, () => ({
      "SKILL.md": skill.text,
      ...Object.fromEntries(Object.entries(skill.references ?? {}).map(([name, text]) => [`references/${name}`, text])),
    }));
  }
}

export function resolveAgentAdoption(input: ResolveAdoptionInput): ResolvedAdoption {
  const catalog = input.catalog ?? defaultProfileCatalog;
  const now = input.now ?? Date.now();
  const base = adoptLibrary(input.libraryEntries, input.workspaceId, input.executor, {
    ...(input.activeInstructionSetId ? { activeInstructionSetId: input.activeInstructionSetId } : {}),
    ...(input.resolveRevision ? { resolveRevision: input.resolveRevision } : {}),
  });
  const revisions = { ...base.entryRevisions };
  const activeEntries = input.libraryEntries.filter((e) => !e.disabled && !e.offHere);

  // Map library skill resource objects back to their LibraryEntry for stable revision-keyed digest caching.
  const skillEntryByResource = new Map<LibrarySkill, LibraryEntry>();
  for (const entry of input.libraryEntries) {
    if (entry.resource.kind === "skill") {
      skillEntryByResource.set(entry.resource, entry);
    }
  }
  const passDigests = new Map<LibrarySkill, ContentDigest>();
  const digestForSkill = (s: LibrarySkill): ContentDigest => {
    if (s.digest) return s.digest as ContentDigest;
    const passHit = passDigests.get(s);
    if (passHit) return passHit;
    const owner = skillEntryByResource.get(s);
    const cacheKey = owner ? `${entryCachePrefix(owner)}:skill:${s.name}` : null;
    const digest = cachedDigest(cacheKey, s.digest, () => ({ "SKILL.md": s.text, ...(s.references ?? {}) }));
    passDigests.set(s, digest);
    return digest;
  };

  // Resolve optional Suite (Workspace Library first, then Builtin).
  let suite: SuitePackage | null = null;
  if (input.suiteName) {
    const libSuiteEntry = activeEntries.find((e) => e.resource.kind === "suite" && e.resource.name === input.suiteName);
    if (libSuiteEntry) revisions[libSuiteEntry.id] = libSuiteEntry.revision;
    suite = (libSuiteEntry ? librarySuiteToPackage(libSuiteEntry) : null) ?? catalog.getSuite(input.suiteName);
  }

  // Resolve optional Profile (Suite bundled -> Workspace Library -> Builtin).
  const effectiveProfileName = input.profileName ?? suite?.orchestration.entryProfile ?? null;
  let profile: ProfilePackage | null = null;
  if (effectiveProfileName) {
    profile = suite?.profiles.find((p) => p.name === effectiveProfileName) ?? null;
    if (!profile) {
      const libProfEntry = activeEntries.find(
        (e) => e.resource.kind === "profile" && e.resource.name === effectiveProfileName,
      );
      if (libProfEntry) revisions[libProfEntry.id] = libProfEntry.revision;
      profile =
        (libProfEntry ? libraryProfileToPackage(libProfEntry) : null) ?? catalog.getProfile(effectiveProfileName);
    }
  }

  const activeCompanionRole: CompanionTurnRole | null = input.companionRole ?? null;
  const scenario: GuidanceScenario =
    input.guidanceScenario ?? (activeCompanionRole ? "companion" : suite || profile ? "orchestration" : "default");
  const isReadOnly = !activeCompanionRole && (Boolean(input.readOnly) || profile?.access === "read-only");

  const skills: LibrarySkill[] = [];
  const seenSkills = new Set<string>();
  const addSkill = (s: LibrarySkill) => {
    const key = s.name.toLowerCase();
    if (seenSkills.has(key)) return;
    seenSkills.add(key);
    skills.push(s);
  };

  // 1. User workspace library skills first (explicit workspace override precedence).
  for (const s of base.skills) {
    addSkill({
      ...s,
      source: s.source ?? "library",
      digest: digestForSkill(s),
      version: s.version ?? "library",
    });
  }
  // 2. Profile self-contained bundled skills, optional Library skills, & Suite shared skills.
  for (const s of profile?.bundledSkills ?? []) addSkill(skillToLibrarySkill(s));
  for (const slug of profile?.optionalLibrarySkills ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "skill" && e.resource.name === slug);
    if (entry && entry.resource.kind === "skill") {
      if (!seenSkills.has(entry.resource.name.toLowerCase())) revisions[entry.id] = entry.revision;
      addSkill({
        ...entry.resource,
        source: entry.resource.source ?? "library",
        digest: digestForSkill(entry.resource),
        version: entry.resource.version ?? `rev-${entry.revision}`,
      });
    }
  }
  for (const s of suite?.sharedSkills ?? []) addSkill(skillToLibrarySkill(s));
  for (const slug of suite?.requiresSkills ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "skill" && e.resource.name === slug);
    if (entry && entry.resource.kind === "skill") {
      if (!seenSkills.has(entry.resource.name.toLowerCase())) revisions[entry.id] = entry.revision;
      addSkill({
        ...entry.resource,
        source: entry.resource.source ?? "library",
        digest: digestForSkill(entry.resource),
        version: entry.resource.version ?? `rev-${entry.revision}`,
      });
    }
  }
  // 3. Explicit domain skills.
  for (const s of input.extraSkills ?? []) addSkill(skillToLibrarySkill(s));
  // 4. Built-in Ramulus system skills (filtered by global/session `builtinSkillsPolicy`).
  // Companion-turn-internal `ramulus-companion-*` skills are excluded from non-Companion sessions and kept disjoint by Companion role.
  const requiredBuiltin =
    scenario === "browser"
      ? "ramulus-browser"
      : scenario === "computer"
        ? "ramulus-computer"
        : scenario === "computer_live"
          ? input.envContext?.computerLiveReady === true
            ? "ramulus-computer-live"
            : null
          : scenario === "spec" || input.requiresSpecSkill
            ? "ramulus-spec"
            : null;
  for (const builtin of catalog.listSkills()) {
    if (COMPANION_ROLE_SKILLS.has(builtin.name)) {
      if (!activeCompanionRole || COMPANION_SKILL_BY_ROLE[activeCompanionRole] !== builtin.name) {
        continue;
      }
    } else if (builtin.name === "ramulus-computer-live" && input.envContext?.computerLiveReady === false) {
      continue;
    } else if (builtin.name !== requiredBuiltin && !isBuiltinSkillEnabled(builtin.name, input.builtinSkillsPolicy)) {
      continue;
    }
    addSkill(skillToLibrarySkill(builtin));
  }

  if (!activeCompanionRole || activeCompanionRole === "main") addVisualGuidance(skills);

  // Merge MCP servers (Workspace Library + Profile bundledMcp + Profile optionalLibraryMcp).
  const servers: { name: string; server: LibraryMcp }[] = [...base.servers];
  const seenMcp = new Set(servers.map((s) => s.name));
  for (const m of profile?.bundledMcp ?? []) {
    const qualified = `ramulus-${m.name}`;
    if (!seenMcp.has(qualified)) {
      seenMcp.add(qualified);
      servers.push({ name: qualified, server: m.server });
    }
  }
  for (const slug of profile?.optionalLibraryMcp ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "mcp" && e.resource.name === slug);
    if (entry && entry.resource.kind === "mcp") {
      const qualified = `ramulus-${entry.resource.name}`;
      if (!seenMcp.has(qualified)) {
        seenMcp.add(qualified);
        revisions[entry.id] = entry.revision;
        servers.push({ name: qualified, server: entry.resource.server });
      }
    }
  }

  const usesSpecSkill = Boolean(suite?.requiresSkills?.includes("ramulus-spec"));
  const l0Bootstrap = buildL0Bootstrap({
    scenario,
    envContext: input.envContext,
    skills,
    isReadOnly,
    suiteName: suite?.name ?? null,
    profileName: profile?.name ?? null,
    archetype: profile?.archetype,
    companionRole: activeCompanionRole,
    usesSpecSkill,
    resolvedRosterSummary: input.resolvedRosterSummary,
    ...(input.graphLaunchMode ? { graphLaunchMode: input.graphLaunchMode } : {}),
  });
  const instructionBlocks: string[] = [];
  if (l0Bootstrap.trim()) instructionBlocks.push(l0Bootstrap);
  if (base.instructions.trim()) instructionBlocks.push(base.instructions.trim());
  if (suite) {
    instructionBlocks.push(
      `## Active Suite: ${suite.name} (${suite.orchestration.mode})\n\n${suite.entryMarkdown.trim()}`,
    );
  }
  if (profile) {
    instructionBlocks.push(`## Active Role Profile: ${profile.name}\n\n${profile.entryMarkdown.trim()}`);
  }
  const extraInstructions = input.extraInstructions?.trim();
  if (extraInstructions) instructionBlocks.push(extraInstructions);
  const instructions = instructionBlocks.filter(Boolean).join("\n\n");

  // Project Suite sibling eligible roles (both suite-bundled and referenced standalone/Library Profiles)
  // as native subagents for executors with native subagent support.
  const subagents = [...(base.subagents ?? [])];
  if (suite && profile && NATIVE_SUBAGENT_EXECUTORS.has(input.executor)) {
    const allowedTargets = new Set<string>();
    for (const rule of suite.orchestration.delegationRules) {
      if (rule.fromProfile === profile.name) {
        for (const t of rule.toProfiles) allowedTargets.add(t);
      }
    }
    const candidateSlugs = new Set<string>(suite.profiles.map((p) => p.name));
    for (const req of suite.requiresProfiles ?? []) candidateSlugs.add(req);
    for (const t of allowedTargets) candidateSlugs.add(t);

    const resolveRoleProfile = (slug: string): ProfilePackage | null => {
      const fromSuite = suite.profiles.find((p) => p.name === slug);
      if (fromSuite) return fromSuite;
      const libEntry = activeEntries.find((e) => e.resource.kind === "profile" && e.resource.name === slug);
      if (libEntry) return libraryProfileToPackage(libEntry);
      return catalog.getProfile(slug, suite.name);
    };

    const enabled = new Set(
      skills.filter((s) => s.source === "builtin" && !COMPANION_ROLE_SKILLS.has(s.name)).map((s) => s.name),
    );
    const seenSub = new Set(subagents.map((s) => s.name));
    for (const slug of candidateSlugs) {
      if (slug === profile.name) continue;
      if (allowedTargets.size > 0 && !allowedTargets.has(slug)) continue;
      if (seenSub.has(slug)) continue;
      const candidate = resolveRoleProfile(slug);
      if (!candidate || !candidate.nativeSubagentEligible) continue;
      seenSub.add(candidate.name);
      const roleText = [candidate.entryMarkdown];
      if (enabled.size && !activeCompanionRole) {
        const roleHints = builtinTaskHints(enabled, {
          profileName: candidate.name,
          archetype: candidate.archetype,
          readOnly: isReadOnly || candidate.access === "read-only",
          envContext: input.envContext,
        })
          .slice(0, 2)
          .map(({ hint }) => hint);
        roleText.push(builtinDiscovery(false));
        if (roleHints.length) roleText.push(`- ${roleHints.join(" · ")}`);
      }
      subagents.push({
        name: candidate.name,
        description: candidate.description,
        text: roleText.join("\n\n"),
        ...(candidate.model !== undefined ? { model: candidate.model } : {}),
        ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
        ...(candidate.bundledSkills.length || candidate.optionalLibrarySkills.length
          ? {
              skills: [...candidate.bundledSkills.map((s) => s.name), ...candidate.optionalLibrarySkills],
            }
          : {}),
        ...(candidate.bundledMcp.length || candidate.optionalLibraryMcp.length
          ? {
              mcpServers: [
                ...candidate.bundledMcp.map((m) => `ramulus-${m.name}`),
                ...candidate.optionalLibraryMcp.map((m) => `ramulus-${m}`),
              ],
            }
          : {}),
      });
    }
  }

  const adoption: LibraryAdoption = {
    entryRevisions: revisions,
    instructions,
    skills,
    servers,
    hooks: base.hooks,
    ...(base.accountAdditions && !activeCompanionRole ? { accountAdditions: base.accountAdditions } : {}),
    ...(subagents.length ? { subagents } : {}),
    ...(input.skillRouter?.enabled
      ? {
          skillRouter: {
            enabled: true,
            generateSlashStubs: input.skillRouter.generateSlashStubs ?? true,
          },
        }
      : {}),
    l0Bootstrap,
    ...(extraInstructions ? { extraInstructions } : {}),
    profile: profile
      ? {
          name: profile.name,
          version: profile.version,
          digest: profile.digest,
          text: profile.entryMarkdown,
          ...(profile.model !== undefined ? { model: profile.model } : {}),
          ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
          ...(Object.keys(profile.references).length ? { references: profile.references } : {}),
        }
      : null,
    suite: suite
      ? {
          name: suite.name,
          version: suite.version,
          digest: suite.digest,
          orchestration: suite.orchestration,
        }
      : null,
    adoptedAt: now,
    cliVersion: input.cliVersion,
    guidanceScenario: scenario,
  };

  const summary: AgentAdoptionSummary = {
    adoptedAt: now,
    cliVersion: input.cliVersion,
    guidanceScenario: scenario,
    systemRouter: skills.some((s) => s.source === "builtin"),
    suite: suite
      ? { name: suite.name, version: suite.version, digest: suite.digest, mode: suite.orchestration.mode }
      : null,
    profile: profile ? { name: profile.name, version: profile.version, digest: profile.digest } : null,
    skills: skills.map((s) => ({
      name: s.name,
      source: s.source ?? "library",
      version: s.version ?? "1.0.0",
      digest: digestForSkill(s),
      referenceCount: Object.keys(s.references ?? {}).length,
    })),
    instructionBytes: Buffer.byteLength(instructions, "utf8"),
    l0Tokens: estimateTokens(l0Bootstrap),
    mcpNames: servers.map((s) => s.name),
    hookNames: base.hooks.map((h) => h.hook.name),
  };

  return { adoption, summary, suite, profile };
}

export interface CompanionRuntimeRevisionInput {
  agentsManagedBlock?: string | null | undefined;
  soulMarkdown?: string | null | undefined;
  instructions?: string | null | undefined;
  skills?: readonly { name: string; digest: string }[] | undefined;
  grant?:
    | {
        readOnly?: boolean | undefined;
        permissionMode?: PermissionMode | null | undefined;
        workspaceGrants?: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[] | undefined;
      }
    | null
    | undefined;
}

/**
 * Computes a deterministic SHA-256 `runtimeRevision` over Companion managed instructions,
 * SOUL.md, adopted Library instructions, materialized Skills, and effective workspace access.
 * Intentionally excludes MEMORY.md / memory/*.md so memory edits never reset warm sessions.
 */
export function computeCompanionRuntimeRevision(input: CompanionRuntimeRevisionInput): ContentDigest {
  const hash = createHash("sha256");
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n");
  const sortedSkills = [...(input.skills ?? [])]
    .map((s) => ({ name: s.name, digest: s.digest }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sortedWorkspaceGrants = [...(input.grant?.workspaceGrants ?? [])]
    .map((g) => ({ scopeKind: g.scopeKind, scopeId: g.scopeId, access: g.access }))
    .sort((a, b) => `${a.scopeKind}:${a.scopeId}`.localeCompare(`${b.scopeKind}:${b.scopeId}`));

  const canonical = JSON.stringify({
    v: 4,
    agentsManagedBlock: norm(input.agentsManagedBlock),
    soulMarkdown: norm(input.soulMarkdown),
    instructions: norm(input.instructions),
    skills: sortedSkills,
    grant: {
      readOnly: Boolean(input.grant?.readOnly),
      permissionMode: input.grant?.permissionMode ?? null,
      workspaceGrants: sortedWorkspaceGrants,
    },
  });
  hash.update(canonical, "utf8");
  return `sha256:${hash.digest("hex")}`;
}

/** Computes a deterministic SHA-256 `memoryRevision` strictly over MEMORY.md and memory/*.md. */
export function computeCompanionMemoryRevision(input: {
  memoryMarkdown?: string | null | undefined;
  topicFiles?: Readonly<Record<string, string>> | undefined;
}): ContentDigest {
  const hash = createHash("sha256");
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n");
  const topics = Object.entries(input.topicFiles ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, norm(v)]);
  hash.update(JSON.stringify({ v: 1, memoryMarkdown: norm(input.memoryMarkdown), topics }), "utf8");
  return `sha256:${hash.digest("hex")}`;
}

export interface ResolveCompanionAdoptionInput extends Omit<ResolveAdoptionInput, "companionRole" | "readOnly"> {
  companionRole: CompanionTurnRole;
  readOnly?: boolean | undefined;
  agentsManagedBlock?: string | null | undefined;
  soulMarkdown?: string | null | undefined;
  memoryMarkdown?: string | null | undefined;
  permissionMode?: PermissionMode | null | undefined;
  workspaceGrants?: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[] | undefined;
}

export interface ResolvedCompanionAdoption extends ResolvedAdoption {
  companionRole: CompanionTurnRole;
  runtimeRevision: ContentDigest;
  memoryRevision: ContentDigest;
  attachedGrant: {
    readOnly: boolean;
    permissionMode: PermissionMode | null;
    workspaceGrants: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[];
  };
}

/** Resolves role-scoped Companion skill/library adoption and computes split runtimeRevision + memoryRevision. */
export function resolveCompanionAdoption(input: ResolveCompanionAdoptionInput): ResolvedCompanionAdoption {
  const resolved = resolveAgentAdoption({
    ...input,
    companionRole: input.companionRole,
    guidanceScenario: input.guidanceScenario ?? "companion",
  });
  const attachedGrant = {
    readOnly: Boolean(input.readOnly || input.permissionMode === "read-only"),
    permissionMode: input.permissionMode ?? null,
    workspaceGrants: input.workspaceGrants ?? [],
  };
  const runtimeRevision = computeCompanionRuntimeRevision({
    agentsManagedBlock: input.agentsManagedBlock,
    soulMarkdown: input.soulMarkdown,
    instructions: resolved.adoption.instructions,
    skills: resolved.summary.skills.map((s) => ({ name: s.name, digest: s.digest })),
    grant: attachedGrant,
  });
  const memoryRevision = computeCompanionMemoryRevision({
    memoryMarkdown: input.memoryMarkdown,
  });
  return {
    ...resolved,
    companionRole: input.companionRole,
    runtimeRevision,
    memoryRevision,
    attachedGrant,
  };
}
