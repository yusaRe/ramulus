import { describe, expect, it } from "vitest";
import {
  BoundComputerEnvSummary,
  BUILTIN_GENERAL_SKILL_SLUGS,
  BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  countEnabledBuiltinSkills,
  DEFAULT_BUILTIN_SKILLS_POLICY,
  DEFAULT_LIBRARY_SETTINGS,
  GuidanceScenario,
  isAllBuiltinSkillsEnabled,
  isBuiltinSkillEnabled,
  normalizeBuiltinSkillsPolicy,
  RamulusEnvContext,
  toggleAllBuiltinSkillsInPolicy,
  toggleBuiltinSkillInPolicy,
} from "./index.ts";

describe("BuiltinSkillsPolicy", () => {
  it("defaults to all enabled in LibrarySettings and helpers", () => {
    expect(DEFAULT_LIBRARY_SETTINGS.builtinSkills).toEqual({ enabled: true, disabled: [] });
    expect(isAllBuiltinSkillsEnabled(null)).toBe(true);
    expect(isAllBuiltinSkillsEnabled(undefined)).toBe(true);
    expect(isAllBuiltinSkillsEnabled(DEFAULT_BUILTIN_SKILLS_POLICY)).toBe(true);
    expect(countEnabledBuiltinSkills(BUILTIN_GENERAL_SKILL_SLUGS, null)).toBe(BUILTIN_GENERAL_SKILL_SLUGS.length);
  });

  it("normalizes duplicates, sort order, and master-off canonical shape", () => {
    expect(
      normalizeBuiltinSkillsPolicy({ enabled: true, disabled: ["ramulus-spec", "ramulus-genui", "ramulus-spec"] }),
    ).toEqual({
      enabled: true,
      disabled: ["ramulus-genui", "ramulus-spec"],
    });
    expect(normalizeBuiltinSkillsPolicy({ enabled: false, disabled: ["ramulus-genui"] })).toEqual({
      enabled: false,
      disabled: [],
    });
    expect(BuiltinSkillsPolicy.parse({})).toEqual({ enabled: true, disabled: [] });
  });

  it("handles individual toggling, collapsing last-off to master-off, and single-on from master-off", () => {
    const all = ["ramulus-genui", "ramulus-browser", "ramulus-computer"];

    // Disable one by one until all are off -> collapses to master-off
    let policy = DEFAULT_BUILTIN_SKILLS_POLICY;
    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-genui", false, all);
    expect(policy).toEqual({ enabled: true, disabled: ["ramulus-genui"] });
    expect(isBuiltinSkillEnabled("ramulus-genui", policy)).toBe(false);
    expect(isBuiltinSkillEnabled("ramulus-browser", policy)).toBe(true);
    expect(countEnabledBuiltinSkills(all, policy)).toBe(2);

    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-browser", false, all);
    expect(policy).toEqual({ enabled: true, disabled: ["ramulus-browser", "ramulus-genui"] });
    expect(countEnabledBuiltinSkills(all, policy)).toBe(1);

    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-computer", false, all);
    expect(policy).toEqual({ enabled: false, disabled: [] });
    expect(countEnabledBuiltinSkills(all, policy)).toBe(0);

    // Turning on a single skill while master is off enables ONLY that skill
    const singleOn = toggleBuiltinSkillInPolicy(policy, "ramulus-browser", true, all);
    expect(singleOn).toEqual({ enabled: true, disabled: ["ramulus-computer", "ramulus-genui"] });
    expect(isBuiltinSkillEnabled("ramulus-browser", singleOn)).toBe(true);
    expect(isBuiltinSkillEnabled("ramulus-genui", singleOn)).toBe(false);
    expect(countEnabledBuiltinSkills(all, singleOn)).toBe(1);

    // Master toggle ON enables all
    expect(toggleAllBuiltinSkillsInPolicy(true)).toEqual({ enabled: true, disabled: [] });
    expect(toggleAllBuiltinSkillsInPolicy(false)).toEqual({ enabled: false, disabled: [] });
  });

  it("compares policies canonically with and without known skill list", () => {
    const all = ["ramulus-genui", "ramulus-browser"];
    expect(
      builtinSkillsPoliciesEqual(
        { enabled: true, disabled: ["ramulus-browser", "ramulus-genui"] },
        { enabled: false, disabled: [] },
        all,
      ),
    ).toBe(true);
    expect(
      builtinSkillsPoliciesEqual(
        { enabled: true, disabled: ["ramulus-genui"] },
        { enabled: true, disabled: ["ramulus-browser"] },
      ),
    ).toBe(false);
  });

  it("registers ramulus-computer-live right after ramulus-computer and supports independent policy toggling", () => {
    expect(BUILTIN_GENERAL_SKILL_SLUGS).toHaveLength(15);
    const computerIdx = BUILTIN_GENERAL_SKILL_SLUGS.indexOf("ramulus-computer");
    const liveIdx = BUILTIN_GENERAL_SKILL_SLUGS.indexOf("ramulus-computer-live");
    expect(computerIdx).toBeGreaterThanOrEqual(0);
    expect(liveIdx).toBe(computerIdx + 1);

    const disabledLive = toggleBuiltinSkillInPolicy(
      DEFAULT_BUILTIN_SKILLS_POLICY,
      "ramulus-computer-live",
      false,
      BUILTIN_GENERAL_SKILL_SLUGS,
    );
    expect(isBuiltinSkillEnabled("ramulus-computer-live", disabledLive)).toBe(false);
    expect(isBuiltinSkillEnabled("ramulus-computer", disabledLive)).toBe(true);
    expect(countEnabledBuiltinSkills(BUILTIN_GENERAL_SKILL_SLUGS, disabledLive)).toBe(
      BUILTIN_GENERAL_SKILL_SLUGS.length - 1,
    );

    const reEnabledLive = toggleBuiltinSkillInPolicy(
      disabledLive,
      "ramulus-computer-live",
      true,
      BUILTIN_GENERAL_SKILL_SLUGS,
    );
    expect(isAllBuiltinSkillsEnabled(reEnabledLive)).toBe(true);
  });

  it("lets an Agent disable Studio without disabling recording or Live", () => {
    expect(BUILTIN_GENERAL_SKILL_SLUGS).toContain("ramulus-video-studio");
    const disabled = toggleBuiltinSkillInPolicy(
      DEFAULT_BUILTIN_SKILLS_POLICY,
      "ramulus-video-studio",
      false,
      BUILTIN_GENERAL_SKILL_SLUGS,
    );
    expect(isBuiltinSkillEnabled("ramulus-video-studio", disabled)).toBe(false);
    expect(isBuiltinSkillEnabled("ramulus-computer", disabled)).toBe(true);
    expect(isBuiltinSkillEnabled("ramulus-computer-live", disabled)).toBe(true);
  });

  it("supports computer_live guidance scenario, bound session mode, and computerLiveReady env context", () => {
    expect(GuidanceScenario.options).toContain("computer_live");
    expect(GuidanceScenario.parse("computer_live")).toBe("computer_live");

    const legacyBound = BoundComputerEnvSummary.parse({
      id: "cs_bg",
      targetLabel: "Xcode",
      targetKind: "window",
      displayId: 1,
    });
    expect(legacyBound.mode).toBeUndefined();

    const liveBound = BoundComputerEnvSummary.parse({
      id: "cs_live",
      targetLabel: "Main Display",
      targetKind: "display",
      displayId: 1,
      mode: "live",
    });
    expect(liveBound.mode).toBe("live");

    const env = RamulusEnvContext.parse({
      computerReady: true,
      computerLiveReady: true,
      boundComputerSession: liveBound,
    });
    expect(env.computerLiveReady).toBe(true);
    expect(env.boundComputerSession?.mode).toBe("live");
  });
});
