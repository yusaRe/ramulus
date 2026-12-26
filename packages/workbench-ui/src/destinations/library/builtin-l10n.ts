// Localized display metadata overlay for built-in Profiles and Suites.
// Keeps `builtins/{profiles,suites}/*.md` single-source English on disk (preserving LLM prompt tokens
// and sha256 package digests) while rendering natural localized descriptions, whenToUse hints,
// and starter prompts across Library galleries, detail sheets, and the New Agent picker.
import type { MessageKey } from "@ramulus/i18n";
import type { T } from "../../i18n.tsx";

const BUILTIN_PROFILE_SLUGS = new Set(["builder", "coordinator", "researcher", "reviewer", "writer"]);

const BUILTIN_SUITE_SLUGS = new Set([
  "bakeoff",
  "council",
  "cross-host",
  "goal-driven",
  "parallel-fanout",
  "pipeline",
  "spec-driven",
]);

const BUILTIN_SKILL_SLUGS = new Set([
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
]);

export function localizeBuiltinSkillMeta<
  S extends {
    name: string;
    source?: string | undefined;
    description?: string | undefined;
  },
>(skill: S, t: T): { title: string; description: string } {
  if ((skill.source && skill.source !== "builtin") || !BUILTIN_SKILL_SLUGS.has(skill.name)) {
    return { title: skill.name, description: skill.description ?? "" };
  }
  const titleKey = `builtin.skill.${skill.name}.title` as MessageKey;
  const descKey = `builtin.skill.${skill.name}.desc` as MessageKey;
  const titleVal = t(titleKey);
  const descVal = t(descKey);
  return {
    title: titleVal === titleKey ? skill.name : titleVal,
    description: descVal === descKey ? (skill.description ?? "") : descVal,
  };
}

export interface LocalizableStarter {
  label: string;
  prompt: string;
}

export function localizeBuiltinProfileMeta<
  P extends {
    name: string;
    source?: string | undefined;
    description: string;
    whenToUse?: string | undefined;
    starters?: readonly LocalizableStarter[] | undefined;
  },
>(
  prof: P,
  t: T,
): { description: string; whenToUse: string | undefined; starters: readonly LocalizableStarter[] | undefined } {
  if ((prof.source && prof.source !== "builtin") || !BUILTIN_PROFILE_SLUGS.has(prof.name)) {
    return { description: prof.description, whenToUse: prof.whenToUse, starters: prof.starters };
  }
  const descKey = `builtin.profile.${prof.name}.desc` as MessageKey;
  const whenKey = `builtin.profile.${prof.name}.when` as MessageKey;
  const starters = prof.starters?.map((st, idx) => {
    if (idx > 1) return st;
    const labelKey = `builtin.profile.${prof.name}.s${idx}.label` as MessageKey;
    const promptKey = `builtin.profile.${prof.name}.s${idx}.prompt` as MessageKey;
    return {
      label: t(labelKey),
      prompt: t(promptKey),
    };
  });
  return {
    description: t(descKey),
    whenToUse: prof.whenToUse !== undefined ? t(whenKey) : undefined,
    starters,
  };
}

export function localizeBuiltinSuiteMeta<
  S extends {
    name: string;
    source?: string | undefined;
    description: string;
    whenToUse?: string | undefined;
    starters?: readonly LocalizableStarter[] | undefined;
  },
>(
  suite: S,
  t: T,
): { description: string; whenToUse: string | undefined; starters: readonly LocalizableStarter[] | undefined } {
  const canonical =
    suite.name === "parallel-research-build"
      ? "parallel-fanout"
      : suite.name === "staged-pipeline"
        ? "pipeline"
        : suite.name === "audit-council"
          ? "council"
          : suite.name;
  if ((suite.source && suite.source !== "builtin") || !BUILTIN_SUITE_SLUGS.has(canonical)) {
    return { description: suite.description, whenToUse: suite.whenToUse, starters: suite.starters };
  }
  const descKey = `builtin.suite.${canonical}.desc` as MessageKey;
  const whenKey = `builtin.suite.${canonical}.when` as MessageKey;
  const maxStarters = canonical === "bakeoff" || canonical === "cross-host" ? 2 : 3;
  const starters = suite.starters?.map((st, idx) => {
    if (idx >= maxStarters) return st;
    const labelKey = `builtin.suite.${canonical}.s${idx}.label` as MessageKey;
    const promptKey = `builtin.suite.${canonical}.s${idx}.prompt` as MessageKey;
    return {
      label: t(labelKey),
      prompt: t(promptKey),
    };
  });
  return {
    description: t(descKey),
    whenToUse: suite.whenToUse !== undefined ? t(whenKey) : undefined,
    starters,
  };
}
