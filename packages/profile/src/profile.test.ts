import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens, LibraryResource } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuiltinsDir } from "./builtins-dir.ts";
import { parseFrontmatter, renderFrontmatter } from "./frontmatter.ts";
import {
  exportProfilePackage,
  exportSkillPackage,
  exportSuitePackage,
  loadProfileDirectory,
  loadSkillDirectory,
  loadSuiteDirectory,
  loadSuiteFromMap,
  validatePackageDirectory,
} from "./loader.ts";
import { ProfileCatalog } from "./registry.ts";
import {
  buildL0Bootstrap,
  computeCompanionMemoryRevision,
  computeCompanionRuntimeRevision,
  libraryProfileToPackage,
  librarySkillToPackage,
  librarySuiteToPackage,
  resolveAgentAdoption,
  resolveCompanionAdoption,
} from "./resolver.ts";
import { getHelpTopic, HELP_TOPICS, loadHelpTopics } from "./topics.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("@ramulus/profile built-in catalog", () => {
  it("ships runnable Library creation examples for the three authoring entry points", () => {
    const guide =
      new ProfileCatalog(resolveBuiltinsDir({ env: {} })).getSkill("ramulus-library")?.references["create.md"] ?? "";
    const examples = Array.from(guide.matchAll(/```json\n([\s\S]*?)\n```/g), ([, json]) =>
      LibraryResource.parse(JSON.parse(json ?? "")),
    );
    expect(examples.map((e) => e.kind).sort()).toEqual(["profile", "skill", "suite"]);
    const suite = examples.find((e) => e.kind === "suite")!;
    const names = new Set(suite.profiles.map((p) => p.name));
    expect(names.size).toBe(suite.profiles.length);
    expect(names.has(suite.orchestration.entryProfile)).toBe(true);
    for (const rule of suite.orchestration.delegationRules) {
      expect(names.has(rule.fromProfile)).toBe(true);
      for (const target of rule.toProfiles) expect(names.has(target)).toBe(true);
    }
  });

  it("loads and validates all 18 built-in Skills, 5 standalone built-in Profiles, and 7 paradigm built-in Suites from unified builtins/", () => {
    // The outer Host may point RAMULUS_BUILTINS_DIR at a packaged release.
    const catalog = new ProfileCatalog(resolveBuiltinsDir({ env: {} }));
    const skills = catalog.listSkills();
    const suites = catalog.listSuites();
    const standaloneProfiles = catalog.listProfiles().filter((p) => p.source === "builtin");

    expect(skills.map((s) => s.name)).toEqual([
      "ramulus-browser",
      "ramulus-companion-delegate",
      "ramulus-companion-main",
      "ramulus-companion-worker",
      "ramulus-computer",
      "ramulus-computer-live",
      "ramulus-core",
      "ramulus-genui",
      "ramulus-help",
      "ramulus-history",
      "ramulus-library",
      "ramulus-orchestration",
      "ramulus-plans",
      "ramulus-settings",
      "ramulus-spec",
      "ramulus-video-studio",
      "ramulus-workspace-ops",
      "ramulus-worktree",
    ]);
    expect(standaloneProfiles.map((p) => p.name)).toEqual([
      "builder",
      "coordinator",
      "researcher",
      "reviewer",
      "writer",
    ]);
    expect(suites.map((s) => s.name)).toEqual([
      "bakeoff",
      "council",
      "cross-host",
      "goal-driven",
      "parallel-fanout",
      "pipeline",
      "spec-driven",
    ]);

    // Every RoleArchetype has a 1:1 standalone built-in Profile.
    const coveredArchetypes = new Set(standaloneProfiles.map((p) => p.archetype));
    expect([...coveredArchetypes].sort()).toEqual(["builder", "chronicler", "critic", "planner", "scout"]);

    for (const skill of skills) {
      expect(skill.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    }

    // Use the loader's per-file budget warnings as the catalog gate, including bundled Skills.
    const builtinsDir = catalog.getBuiltinsDir();
    for (const group of ["skills", "profiles", "suites"] as const) {
      const groupDir = join(builtinsDir, group);
      const dirs = readdirSync(groupDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.isDirectory())
        .map((e) => e.name)
        .sort();
      for (const dirName of dirs) {
        const res = validatePackageDirectory(join(groupDir, dirName));
        expect(res.ok, `${group}/${dirName}: ${JSON.stringify(res.issues)}`).toBe(true);
        expect(res.issues, `${group}/${dirName} issues`).toEqual([]);
      }
    }

    // Zero hardcoded executor, model, or effort across all built-in profiles and suites.
    for (const profile of standaloneProfiles) {
      expect(profile.executor ?? null).toBeNull();
      expect(profile.model ?? null).toBeNull();
      expect(profile.effort ?? null).toBeNull();
      expect(profile.archetype).toBeTruthy();
      expect(profile.whenToUse?.trim().length).toBeGreaterThan(0);
      expect(profile.starters?.length).toBeGreaterThanOrEqual(2);
      expect(estimateTokens(profile.entryMarkdown)).toBeLessThanOrEqual(900);
    }
    for (const suite of suites) {
      expect(suite.whenToUse?.trim().length).toBeGreaterThan(0);
      expect(suite.starters?.length).toBeGreaterThanOrEqual(1);
      expect(estimateTokens(suite.entryMarkdown)).toBeLessThanOrEqual(900);
      for (const profile of suite.profiles) {
        expect(profile.executor ?? null, `${suite.name}/${profile.name} must not hardcode executor`).toBeNull();
        expect(profile.model ?? null, `${suite.name}/${profile.name} must not hardcode model`).toBeNull();
        expect(profile.effort ?? null, `${suite.name}/${profile.name} must not hardcode effort`).toBeNull();
        expect(profile.archetype, `${suite.name}/${profile.name} must declare archetype`).toBeTruthy();
        expect(estimateTokens(profile.entryMarkdown)).toBeLessThanOrEqual(900);
      }
    }

    // Domain skills migrated into unified builtins/ carry only the references they actually need.
    expect(Object.keys(catalog.getSkill("ramulus-spec")?.references ?? {}).sort()).toEqual([
      "lint-checklist.md",
      "review-protocol.md",
      "templates.md",
    ]);

    const computer = catalog.getSkill("ramulus-computer");
    expect(computer?.entryMarkdown).toContain("record start");
    expect(computer?.references["recording.md"]).toContain("--fps 120 --quality high --codec hevc");
    expect(computer?.references["recording.md"]).toContain("data.capabilities.targetedRecording");
    expect(computer?.references["recording.md"]).toContain("averageFps");
    for (const skill of [computer, catalog.getSkill("ramulus-browser")]) {
      expect(skill).toBeDefined();
      const guidance = [skill?.description, skill?.entryMarkdown, ...Object.values(skill?.references ?? {})].join("\n");
      expect(guidance).not.toMatch(
        /virtual[-_ ]display|browser escalate|display (create|remove|resize)|cursor rescue/i,
      );
    }

    expect(catalog.getProfile("coordinator")?.access).toBe("workspace");
    expect(catalog.getProfile("coordinator")?.archetype).toBe("planner");
    expect(catalog.getProfile("coordinator")?.nativeSubagentEligible).toBe(false);
    expect(catalog.getProfile("researcher")?.access).toBe("read-only");
    expect(catalog.getProfile("researcher")?.archetype).toBe("scout");
    expect(catalog.getProfile("builder")?.access).toBe("workspace");
    expect(catalog.getProfile("builder")?.archetype).toBe("builder");
    expect(catalog.getProfile("reviewer")?.access).toBe("read-only");
    expect(catalog.getProfile("reviewer")?.archetype).toBe("critic");
    expect(catalog.getProfile("reviewer")?.preferHeterogeneousFrom).toEqual(["builder", "writer"]);
    expect(catalog.getProfile("writer")?.access).toBe("workspace");
    expect(catalog.getProfile("writer")?.archetype).toBe("chronicler");

    const parallelFanout = catalog.getSuite("parallel-fanout");
    expect(parallelFanout?.category).toBe("delivery");
    expect(parallelFanout?.orchestration.mode).toBe("worktree-fanout");
    expect(parallelFanout?.orchestration.entryProfile).toBe("coordinator");
    expect(parallelFanout?.profiles).toEqual([]);
    expect(parallelFanout?.requiresProfiles).toEqual(["coordinator", "researcher", "builder", "reviewer"]);
    expect(Object.keys(parallelFanout?.templates ?? {})).toContain("AGENTS.md");

    const pipeline = catalog.getSuite("pipeline");
    expect(pipeline?.category).toBe("delivery");
    expect(pipeline?.orchestration.mode).toBe("pipeline-dag");
    expect(pipeline?.requiresProfiles).toEqual(["coordinator", "researcher", "builder", "reviewer"]);

    const council = catalog.getSuite("council");
    expect(council?.category).toBe("knowledge");
    expect(council?.orchestration.mode).toBe("council");
    expect(council?.requiresProfiles).toEqual(["coordinator", "researcher", "reviewer", "writer"]);
    expect(council?.orchestration.delegationRules.some((r) => r.defaultGate === "human")).toBe(true);

    const goalDriven = catalog.getSuite("goal-driven");
    expect(goalDriven?.category).toBe("delivery");
    expect(goalDriven?.orchestration.mode).toBe("hub-spoke");
    expect(goalDriven?.requiresProfiles).toEqual(["coordinator", "researcher", "builder", "reviewer"]);
    expect(goalDriven?.orchestration.acceptanceGates.map((g) => g.id)).toEqual(["goal-achieved"]);

    const specDriven = catalog.getSuite("spec-driven");
    expect(specDriven?.category).toBe("delivery");
    expect(specDriven?.orchestration.mode).toBe("pipeline-dag");
    expect(specDriven?.orchestration.worktreePolicy).toBe("parallel-writes-require-worktree");
    expect(specDriven?.requiresSkills).toEqual(["ramulus-spec"]);
    expect(specDriven?.requiresProfiles).toEqual(["coordinator", "researcher", "builder", "reviewer"]);
    expect(
      specDriven?.orchestration.delegationRules.some(
        (r) => r.fromProfile === "coordinator" && r.toProfiles.includes("builder") && r.defaultGate === "human",
      ),
    ).toBe(true);
    expect(specDriven?.orchestration.acceptanceGates.map((g) => g.id)).toEqual(["spec-approved", "spec-verified"]);
    expect(specDriven?.orchestration.acceptanceGates.find((g) => g.id === "spec-approved")?.humanApprovalRequired).toBe(
      true,
    );

    const bakeoff = catalog.getSuite("bakeoff");
    expect(bakeoff?.category).toBe("quality");
    expect(bakeoff?.requiresProfiles).toEqual(["coordinator", "builder", "writer", "reviewer"]);
    expect(bakeoff?.orchestration.acceptanceGates.some((g) => g.humanApprovalRequired)).toBe(true);

    const crossHost = catalog.getSuite("cross-host");
    expect(crossHost?.category).toBe("multi-host");
    expect(crossHost?.orchestration.entryProfile).toBe("coordinator");
    expect(crossHost?.profiles).toEqual([]);
    expect(crossHost?.requiresProfiles).toEqual(["coordinator", "builder", "reviewer"]);
  });

  it("warns only above the per-file Skill budgets and preserves the full text", () => {
    const dir = makeTempDir("ramulus-skill-budget-");
    mkdirSync(join(dir, "references"));
    const entry = "文".repeat(2000);
    const reference = "guide".repeat(3040);
    expect(estimateTokens(entry)).toBe(2400);
    expect(estimateTokens(reference)).toBe(4000);
    const writeSkill = (body: string, ref: string) => {
      writeFileSync(join(dir, "SKILL.md"), renderFrontmatter({ name: "example", description: "Example" }, body));
      writeFileSync(join(dir, "references", "guide.md"), ref);
    };
    writeSkill(entry, reference);
    expect(validatePackageDirectory(dir)).toMatchObject({ ok: true, issues: [], stats: { entryTokens: 2400 } });

    writeSkill(`${entry}x`, `${reference}y`);
    const { issues, pkg } = loadSkillDirectory(dir);
    expect(issues).toEqual([
      expect.objectContaining({ severity: "warning", code: "l1_token_budget", path: "SKILL.md" }),
      expect.objectContaining({ severity: "warning", code: "l2_token_budget", path: "references/guide.md" }),
    ]);
    expect(pkg?.entryMarkdown).toBe(`${entry}x`);
    expect(pkg?.references["guide.md"]).toBe(`${reference}y`);
  });

  it("resolves builtins directory across RAMULUS_BUILTINS_DIR override, packaged Resources, and monorepo source", () => {
    expect(resolveBuiltinsDir({ env: { RAMULUS_BUILTINS_DIR: "/custom/builtins" } })).toBe("/custom/builtins");

    const packagedResources = "/Applications/Ramulus.app/Contents/Resources/builtins";
    expect(
      resolveBuiltinsDir({
        fromUrl: "file:///Applications/Ramulus.app/Contents/Resources/host/main.mjs",
        env: {},
        exists: (p) => p === `${packagedResources}/skills`,
      }),
    ).toBe(packagedResources);
    expect(
      resolveBuiltinsDir({
        fromUrl: "file:///Applications/Ramulus.app/Contents/Resources/cli/main.mjs",
        env: {},
        exists: (p) => p === `${packagedResources}/skills`,
      }),
    ).toBe(packagedResources);
  });

  it("loads all 9 canonical CLI help topics from builtins/topics/ in curated order with valid skill links", () => {
    const catalog = new ProfileCatalog();
    expect(HELP_TOPICS.map((t) => t.id)).toEqual([
      "work-model",
      "agent-grants",
      "worktrees",
      "orchestration",
      "multi-host",
      "recovery",
      "exit-codes",
      "skills",
      "spec",
    ]);
    expect(loadHelpTopics().length).toBe(9);
    for (const topic of HELP_TOPICS) {
      expect(topic.title.trim().length).toBeGreaterThan(0);
      expect(topic.summary.trim().length).toBeGreaterThan(0);
      expect(topic.body.trim().length).toBeGreaterThan(0);
      for (const skillName of topic.relatedSkills) {
        expect(catalog.getSkill(skillName), `topic ${topic.id} references unknown skill ${skillName}`).toBeTruthy();
      }
    }
    expect(getHelpTopic("orchestration")?.body).toContain("ContextBundle");
    expect(getHelpTopic("worktrees")?.body).toContain("check-conflicts");
    expect(getHelpTopic("spec")?.relatedSkills).toContain("ramulus-spec");
  });

  it("enforces cross-catalog link integrity across all built-in Skills and Suites", () => {
    const catalog = new ProfileCatalog();
    for (const skill of catalog.listSkills()) {
      for (const match of skill.entryMarkdown.matchAll(/\]\(references\/([^)#]+)\)/g)) {
        const refFile = match[1];
        expect(
          refFile && skill.references[refFile],
          `${skill.name} references missing file references/${refFile}`,
        ).toBeTruthy();
      }
    }
    for (const suite of catalog.listSuites()) {
      const suiteProfileNames = new Set(suite.profiles.map((p) => p.name));
      expect(
        suiteProfileNames.has(suite.orchestration.entryProfile) ||
          Boolean(catalog.getProfile(suite.orchestration.entryProfile)),
        `suite ${suite.name} unknown entryProfile ${suite.orchestration.entryProfile}`,
      ).toBe(true);
      for (const req of suite.requiresProfiles ?? []) {
        expect(
          suiteProfileNames.has(req) || Boolean(catalog.getProfile(req)),
          `suite ${suite.name} unknown requiresProfiles entry ${req}`,
        ).toBe(true);
      }
      const suiteSkillNames = new Set(suite.sharedSkills.map((s) => s.name));
      for (const reqSkill of suite.requiresSkills ?? []) {
        expect(
          suiteSkillNames.has(reqSkill) || Boolean(catalog.getSkill(reqSkill)),
          `suite ${suite.name} unknown requiresSkills entry ${reqSkill}`,
        ).toBe(true);
      }
      for (const rule of suite.orchestration.delegationRules) {
        expect(
          suiteProfileNames.has(rule.fromProfile) || Boolean(catalog.getProfile(rule.fromProfile)),
          `suite ${suite.name} unknown fromProfile ${rule.fromProfile}`,
        ).toBe(true);
        for (const target of rule.toProfiles) {
          expect(
            suiteProfileNames.has(target) || Boolean(catalog.getProfile(target)),
            `suite ${suite.name} unknown toProfile ${target}`,
          ).toBe(true);
        }
      }
      for (const gate of suite.orchestration.acceptanceGates) {
        if (gate.requiredProfile) {
          expect(
            suiteProfileNames.has(gate.requiredProfile) || Boolean(catalog.getProfile(gate.requiredProfile)),
            `suite ${suite.name} gate ${gate.id} unknown requiredProfile ${gate.requiredProfile}`,
          ).toBe(true);
        }
      }
      for (const profile of suite.profiles) {
        for (const heteroTarget of profile.preferHeterogeneousFrom ?? []) {
          expect(
            suiteProfileNames.has(heteroTarget) || Boolean(catalog.getProfile(heteroTarget)),
            `suite ${suite.name} profile ${profile.name} unknown preferHeterogeneousFrom ${heteroTarget}`,
          ).toBe(true);
        }
      }
    }
  });

  it("always mounts all non-Companion built-in Ramulus skills regardless of Grant capabilities while excluding ramulus-companion-*", () => {
    const catalog = new ProfileCatalog();
    const expectedNonCompanionBuiltins = catalog
      .listSkills()
      .map((s) => s.name)
      .filter((name) => !name.startsWith("ramulus-companion-"));

    for (const readOnly of [true, false]) {
      const resolved = resolveAgentAdoption({
        workspaceId: "ws-1",
        executor: "codex",
        cliVersion: "0.1.0",
        libraryEntries: [],
        readOnly,
        catalog,
      });
      const names = resolved.adoption.skills.map((s) => s.name);
      expect(names).toEqual(expectedNonCompanionBuiltins);
      expect(resolved.adoption.skills.every((s) => s.source === "builtin")).toBe(true);
      expect(resolved.summary.systemRouter).toBe(true);
      expect(names).not.toContain("ramulus-companion-main");
      expect(names).not.toContain("ramulus-companion-worker");
      expect(names).not.toContain("ramulus-companion-delegate");
    }
  });
});

describe("resolveAgentAdoption guidance-first L0 & ramulus-env skill routing", () => {
  it("injects compact default L0 guidance, live envContext facts, and non-Companion built-in skills on plain worker sessions", () => {
    const catalog = new ProfileCatalog();
    const res = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      envContext: {
        hostName: "Mac-Studio",
        workspaceName: "ramulus",
        isGit: true,
        gitBranch: "main",
        isWorktree: false,
        siblingWorktreeCount: 2,
        activeSpecCount: 2,
        planCount: 0,
        peerHostCount: 0,
      },
      catalog,
    });

    expect(res.adoption.guidanceScenario).toBe("default");
    expect(res.summary.guidanceScenario).toBe("default");
    expect(res.summary.systemRouter).toBe(true);
    expect(res.summary.l0Tokens).toBeGreaterThan(40);
    expect(res.summary.l0Tokens).toBeLessThanOrEqual(280);
    expect(res.adoption.l0Bootstrap).toContain("Host Mac-Studio");
    expect(res.adoption.l0Bootstrap).toContain("Workspace ramulus");
    expect(res.adoption.l0Bootstrap).toContain("Git main (+2 sibling worktrees)");
    expect(res.adoption.l0Bootstrap).toContain("worktree create");
    expect(res.adoption.l0Bootstrap).toContain("2 active specs");
    expect(res.adoption.l0Bootstrap).not.toContain("plan");
    expect(res.adoption.l0Bootstrap).not.toContain("peer host");
    expect(res.adoption.l0Bootstrap).toContain("ramulus-env");
    expect(res.adoption.l0Bootstrap).toContain('"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"');
    expect(res.adoption.l0Bootstrap).toContain('"$RAMULUS_CLI_BIN"');
    expect(res.adoption.l0Bootstrap).toContain("receipt get <command-id> --json");
    expect(res.adoption.l0Bootstrap).not.toContain("Read-only role");
    expect(res.adoption.instructions).toContain(res.adoption.l0Bootstrap ?? "");

    const skillNames = res.adoption.skills.map((s) => s.name);
    expect(skillNames).toContain("ramulus-core");
    expect(skillNames).toContain("ramulus-browser");
    expect(skillNames).toContain("ramulus-computer");
    expect(skillNames).toContain("ramulus-worktree");
    expect(skillNames).toContain("ramulus-genui");
    expect(skillNames).not.toContain("ramulus-companion-main");
  });

  it("shares built-in lookup and recovery across launch surfaces without changing Companion isolation", () => {
    const base = { workspaceId: "ws", executor: "codex", cliVersion: "dev", libraryEntries: [] };
    for (const guidanceScenario of [
      "default",
      "orchestration",
      "spec",
      "browser",
      "computer",
      "computer_live",
    ] as const) {
      const { adoption, summary } = resolveAgentAdoption({
        ...base,
        guidanceScenario,
        envContext: { computerLiveReady: true },
      });
      const guide = ["default", "orchestration"].includes(guidanceScenario) ? "ramulus-history" : "<name>";
      expect(adoption.l0Bootstrap).toContain(`cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/${guide}/SKILL.md"`);
      expect(adoption.l0Bootstrap).toContain("load_skill");
      expect(adoption.l0Bootstrap).toContain('"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"');
      expect(adoption.l0Bootstrap).not.toContain("ramulus-companion-");
      expect(summary.l0Tokens).toBeLessThanOrEqual(350);
    }
    const worker = resolveAgentAdoption({ ...base, companionRole: "worker" });
    expect(worker.adoption.l0Bootstrap).not.toContain(".skills/<name>");
    expect(worker.adoption.l0Bootstrap).toContain(".skills/ramulus-companion-worker/SKILL.md");
  });

  it("prioritizes the same enabled skills for native Suite roles and dispatched workers without changing packages", () => {
    const catalog = new ProfileCatalog();
    const base = {
      workspaceId: "ws",
      executor: "codex",
      cliVersion: "dev",
      libraryEntries: [],
      catalog,
      suiteName: "goal-driven",
      envContext: { isGit: true, browserReady: true },
    };
    const original = catalog.getProfile("researcher")!.entryMarkdown;
    const lead = resolveAgentAdoption(base).adoption;
    const native = (name: string) => lead.subagents!.find((s) => s.name === name)!.text;
    expect(native("builder")).toContain("Parallel edits → read `ramulus-worktree`");
    expect(native("reviewer")).toContain("Web checks → read `ramulus-browser`");
    expect(native("reviewer")).toContain("Compare worktrees → read `ramulus-worktree`");
    expect(native("reviewer")).not.toContain("Parallel edits");
    expect(native("researcher")).toContain("Past chats → read `ramulus-history`");
    expect(native("researcher")).toContain("RAMULUS_SKILLS_DIR");
    expect(catalog.getProfile("researcher")!.entryMarkdown).toBe(original);

    const worker = resolveAgentAdoption({ ...base, profileName: "researcher" }).adoption;
    expect(worker.skills.map((s) => s.name)).toEqual(lead.skills.map((s) => s.name));
    expect(worker.l0Bootstrap).toContain(
      'Past chats → `cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-history/SKILL.md"`',
    );
    expect(worker.l0Bootstrap).toContain("ramulus-report");
    expect(worker.l0Bootstrap).toContain("Read-only role");
    const restricted = resolveAgentAdoption({
      ...base,
      readOnly: true,
      builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-browser", "ramulus-history"] },
    }).adoption;
    for (const sub of restricted.subagents!) {
      expect(sub.text).not.toMatch(/ramulus-browser|ramulus-history|Parallel edits/);
    }
    const off = resolveAgentAdoption({ ...base, builtinSkillsPolicy: { enabled: false, disabled: [] } }).adoption;
    expect(off.l0Bootstrap).not.toContain("RAMULUS_SKILLS_DIR");
    expect(off.subagents!.find((s) => s.name === "researcher")!.text).toBe(original);
  });

  it("honors explicit role archetypes, workspace context and user overrides in routing cues", () => {
    const l0 = buildL0Bootstrap({
      scenario: "orchestration",
      profileName: "builder",
      archetype: "scout",
      envContext: { isGit: false, browserReady: false },
      skills: [
        { name: "ramulus-history", description: "Workspace override", source: "library" },
        ...["ramulus-worktree", "ramulus-browser", "ramulus-spec", "ramulus-help", "ramulus-plans"].map((name) => ({
          name,
          source: "builtin",
          description: name,
        })),
      ],
    });
    expect(l0).toContain('Requirements → `cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-spec/SKILL.md"`');
    expect(l0).not.toMatch(/Past chats|ramulus-browser|ramulus-worktree/);
  });

  it("keeps the opt-in, review gate, scope and recovery path ahead of task hints in crowded sessions", () => {
    for (const readOnly of [true, false]) {
      const { adoption, summary } = resolveAgentAdoption({
        workspaceId: "ws",
        executor: "codex",
        cliVersion: "dev",
        libraryEntries: [],
        readOnly,
        suiteName: "spec-driven",
        graphLaunchMode: "confirm",
        envContext: {
          hostName: "h".repeat(90),
          workspaceName: "w".repeat(90),
          isGit: true,
          gitBranch: "b".repeat(90),
          browserReady: true,
          computerReady: true,
          computerLiveReady: true,
        },
      });
      expect(summary.l0Tokens).toBeLessThanOrEqual(350);
      for (const cue of [
        "Planning Boundary",
        "--confirm-graph",
        "--profile",
        "omit `--wait`",
        "Go Live",
        "ramulus-genui",
        "desktop_bridge",
        "receipt get",
        "ramulus-env/SKILL.md",
      ]) {
        expect(adoption.l0Bootstrap).toContain(cue);
      }
      if (readOnly) expect(adoption.l0Bootstrap).toContain("Read-only role");
    }
  });

  it("tailors L0 guidance across all four GuidanceScenario values and renders worktree & read-only cues within budget", () => {
    const catalog = new ProfileCatalog();
    const envCtx = {
      hostName: "Workstation",
      workspaceName: "ramulus-wt",
      isGit: true,
      gitBranch: "feat/guidance",
      isWorktree: true,
      siblingWorktreeCount: 1,
      planCount: 3,
      peerHostCount: 2,
    };

    const scenarios: Array<{
      scenario: "default" | "spec" | "orchestration" | "companion";
      expectedSnippet: string;
      companionRole?: "main";
    }> = [
      { scenario: "default", expectedSnippet: "Use native tools first" },
      { scenario: "spec", expectedSnippet: "Planning Boundary (`allowCodeWrite=false`)" },
      { scenario: "orchestration", expectedSnippet: "ramulus-orchestration" },
      { scenario: "companion", expectedSnippet: "ramulus-companion-main", companionRole: "main" },
    ];

    for (const item of scenarios) {
      const res = resolveAgentAdoption({
        workspaceId: "ws-1",
        executor: "claude",
        cliVersion: "0.1.0",
        libraryEntries: [],
        guidanceScenario: item.scenario,
        ...(item.companionRole ? { companionRole: item.companionRole } : {}),
        envContext: envCtx,
        catalog,
      });
      expect(res.adoption.guidanceScenario).toBe(item.scenario);
      expect(res.summary.guidanceScenario).toBe(item.scenario);
      expect(res.adoption.l0Bootstrap).toContain(item.expectedSnippet);
      expect(res.adoption.l0Bootstrap?.includes("ramulus-video-studio")).toBe(item.scenario === "default");
      expect(res.adoption.l0Bootstrap).toContain("Git feat/guidance (worktree, +1 sibling worktree)");
      expect(res.adoption.l0Bootstrap).toContain("3 plans, 2 peer hosts");
      if (item.scenario === "default") {
        expect(res.adoption.l0Bootstrap).toContain(
          'Schedules → `cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-plans/SKILL.md"`',
        );
      }
      expect(res.summary.l0Tokens).toBeGreaterThan(40);
      expect(res.summary.l0Tokens).toBeLessThanOrEqual(item.companionRole === "main" ? 700 : 350);
    }

    // Read-only mode emits explicit non-mutating cue while still providing ramulus-env discovery.
    const readOnlyRes = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      suiteName: "parallel-fanout",
      profileName: "reviewer",
      readOnly: true,
      catalog,
    });
    expect(readOnlyRes.adoption.guidanceScenario).toBe("orchestration");
    expect(readOnlyRes.adoption.l0Bootstrap).toContain("Read-only role");
    expect(readOnlyRes.adoption.l0Bootstrap).toContain("without mutating repository files or Host state");
    expect(readOnlyRes.summary.l0Tokens).toBeLessThanOrEqual(350);
    expect(readOnlyRes.adoption.skills.map((s) => s.name)).toContain("ramulus-core");
    expect(readOnlyRes.adoption.skills.map((s) => s.name)).toContain("ramulus-worktree");
    expect(readOnlyRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-main");
  });

  it.each(["default", "browser", "computer"] as const)(
    "keeps explicit browser targets ahead of the fallback order in %s",
    (guidanceScenario) => {
      const base = {
        workspaceId: "ws",
        executor: "codex",
        cliVersion: "dev",
        libraryEntries: [],
        guidanceScenario,
        catalog: new ProfileCatalog(resolveBuiltinsDir({ env: {} })),
      };
      const envContext = {
        isGit: true,
        browserReady: true,
        computerReady: true,
        computerLiveReady: true,
        workspaceName: "workspace".repeat(15),
        projectName: "project".repeat(32),
        hostName: "host".repeat(35),
        gitBranch: "feat/".repeat(20),
        siblingWorktreeCount: 12,
        activeSpecCount: 42,
        boundBrowserSession: { id: "br-demo", url: "https://example.org/", title: "example" },
        boundComputerSession: { id: "cs-demo", targetKind: "window", targetLabel: "Demo", mode: "background" as const },
      };
      const result = resolveAgentAdoption({ ...base, envContext });
      const l0 = result.adoption.l0Bootstrap;
      expect(l0).toMatch(
        /requested browser.*Chrome.*`ramulus-computer`.*actual window.*`ramulus-browser`.*desktop_bridge.*`ramulus-computer`.*existing profile.*headless/,
      );
      expect(l0).toContain("ramulus-genui");
      expect(l0).toContain("inspect, act and verify to completion");
      const observational = resolveAgentAdoption({ ...base, envContext, readOnly: true }).adoption.l0Bootstrap;
      expect(observational).not.toContain("inspect, act and verify");
      expect(observational).toContain("Read-only role");
      expect(result.summary.l0Tokens).toBeLessThanOrEqual(350);
      expect(l0).toContain("only for explicit “Go Live”");
      expect(l0).toContain("“Show me the button in real time”, demos and recording never start Live");
      expect(l0).toContain("OS dialogs");
      expect(l0).toContain("No automatic foreground fallback");
      if (guidanceScenario === "browser") {
        expect(l0).toContain("br-demo");
        expect(l0).toContain("in-page dialogs");
        expect(l0).toContain("verify in the same tab");
      }
      if (guidanceScenario === "computer") {
        expect(l0).toContain("cs-demo");
        expect(l0).toContain("background input first");
        expect(l0).toContain("Recover stale controls yourself");
        expect(l0).toContain("Hand off sign-in");
        const unready = resolveAgentAdoption({ ...base, envContext: { ...envContext, browserReady: false } });
        expect(unready.adoption.l0Bootstrap).toContain("browser status");
        const disabled = resolveAgentAdoption({
          ...base,
          envContext,
          builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-browser"] },
        });
        expect(disabled.adoption.l0Bootstrap).not.toMatch(/browser status|desktop_bridge|ramulus-browser/);
        expect(disabled.adoption.l0Bootstrap).toContain("existing profile");
      }
      for (const name of ["ramulus-computer", "ramulus-browser"]) {
        const skill = result.adoption.skills.find((s) => s.name === name)!;
        expect(skill.text).toMatch(/Use Chrome[\s\S]*desktop_bridge[\s\S]*existing browser profile[\s\S]*headless_cdp/);
        expect(skill.text).toContain("Never silently substitute");
      }
    },
  );

  it("distinguishes a checkout from conversation transfer and limits read-only Git guidance to inspection", () => {
    const base = {
      workspaceId: "ws",
      executor: "codex",
      cliVersion: "dev",
      libraryEntries: [],
      envContext: { isGit: true },
    };
    const prompt = resolveAgentAdoption(base).adoption.l0Bootstrap;
    expect(prompt).toContain("worktree create");
    expect(prompt).toContain("worktree transfer");
    const readOnly = resolveAgentAdoption({ ...base, readOnly: true }).adoption.l0Bootstrap;
    expect(readOnly).toContain("check-conflicts");
    expect(readOnly).not.toMatch(/worktree (create|transfer)/);
    expect(resolveAgentAdoption({ ...base, envContext: { isGit: false } }).adoption.l0Bootstrap).not.toContain(
      "ramulus-worktree",
    );
  });

  it("scopes visual delivery cues and digests to the active policy without mutating cached guides", () => {
    const base = {
      workspaceId: "ws",
      executor: "codex",
      cliVersion: "dev",
      libraryEntries: [],
      catalog: new ProfileCatalog(resolveBuiltinsDir({ env: {} })),
    };
    const enabled = resolveAgentAdoption(base).adoption;
    const off = { ...base, builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-genui"] } };
    const disabled = resolveAgentAdoption(off).adoption;
    for (const name of ["ramulus-computer", "ramulus-browser", "ramulus-worktree"]) {
      const withCue = enabled.skills.find((s) => s.name === name)!;
      expect(withCue.text).toContain("ramulus-genui");
      expect(disabled.skills.find((s) => s.name === name)?.digest).not.toBe(withCue.digest);
    }
    for (const profileName of [null, "reviewer", "writer", "researcher"]) {
      const snapshot = resolveAgentAdoption({ ...off, profileName }).adoption;
      expect(JSON.stringify([snapshot.instructions, snapshot.skills])).not.toMatch(/\bgenui\b/i);
    }
    expect(resolveAgentAdoption(base).adoption.skills).toEqual(enabled.skills);
  });

  it("resolves Suite entryProfile, bundled role skills, native subagents, and user override precedence", () => {
    const catalog = new ProfileCatalog();
    const res = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "claude",
      cliVersion: "0.1.0",
      libraryEntries: [
        {
          id: "lib-override-core",
          revision: 3,
          createdAt: 100,
          targets: [{ workspaceId: "ws-1", executor: "claude" }],
          resource: {
            kind: "skill",
            name: "ramulus-core",
            description: "Custom workspace override for ramulus-core",
            text: "# Custom Core Override",
          },
        },
        {
          id: "lib-custom-skill",
          revision: 1,
          createdAt: 101,
          targets: [{ workspaceId: "ws-1", executor: "claude" }],
          resource: {
            kind: "skill",
            name: "team-release-check",
            description: "Team release validation steps",
            text: "# Release Check",
          },
        },
      ],
      suiteName: "parallel-fanout",
      catalog,
    });

    expect(res.adoption.guidanceScenario).toBe("orchestration");
    expect(res.summary.guidanceScenario).toBe("orchestration");
    expect(res.summary.systemRouter).toBe(true);
    expect(res.suite?.name).toBe("parallel-fanout");
    expect(res.profile?.name).toBe("coordinator");
    expect(res.summary.l0Tokens).toBeGreaterThan(0);
    expect(res.summary.l0Tokens).toBeLessThanOrEqual(350);

    // User Library override of ramulus-core wins over built-in and keeps source="library".
    const coreSkills = res.adoption.skills.filter((s) => s.name === "ramulus-core");
    expect(coreSkills).toHaveLength(1);
    expect(coreSkills[0]?.source).toBe("library");
    expect(coreSkills[0]?.text).toBe("# Custom Core Override");

    // User Library skill appears ahead of built-ins; built-ins preserve source="builtin".
    const skillNames = res.adoption.skills.map((s) => s.name);
    expect(skillNames.indexOf("team-release-check")).toBeLessThan(skillNames.indexOf("ramulus-worktree"));
    expect(res.adoption.skills.find((s) => s.name === "ramulus-worktree")?.source).toBe("builtin");
    expect(skillNames).not.toContain("ramulus-companion-main");

    // Referenced standalone Suite roles are exposed as native subagents for Claude.
    expect(res.adoption.subagents?.map((a) => a.name).sort()).toEqual(["builder", "researcher", "reviewer"]);

    // Standalone profile derives orchestration scenario and mounts builder cleanly.
    const withBuilderProfile = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "claude",
      cliVersion: "0.1.0",
      libraryEntries: [],
      profileName: "builder",
      catalog,
    });
    expect(withBuilderProfile.profile?.name).toBe("builder");
    expect(withBuilderProfile.adoption.guidanceScenario).toBe("orchestration");
    expect(withBuilderProfile.adoption.skills.map((s) => s.name)).toContain("ramulus-computer");
    expect(withBuilderProfile.summary.l0Tokens).toBeLessThanOrEqual(350);

    // Empty custom catalog sets summary.systemRouter to false.
    const emptyCatalogDir = makeTempDir("ramulus-empty-cat-");
    mkdirSync(join(emptyCatalogDir, "skills"), { recursive: true });
    const emptyCatalog = new ProfileCatalog(emptyCatalogDir);
    const emptyRes = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      catalog: emptyCatalog,
    });
    expect(emptyRes.summary.systemRouter).toBe(false);
    expect(emptyRes.adoption.guidanceScenario).toBe("default");
    expect(emptyRes.summary.l0Tokens).toBeGreaterThan(0);
    expect(emptyRes.summary.l0Tokens).toBeLessThanOrEqual(350);
  });

  it("keeps chat delivery, recovery and visual guidance together when Companion Main context is crowded", () => {
    const l0 = buildL0Bootstrap({
      scenario: "companion",
      companionRole: "main",
      envContext: {
        hostName: "Development workstation",
        workspaceName: "Companion workspace for monthly reports",
        browserReady: true,
        isGit: true,
        gitBranch: "feature/monthly-report",
        siblingWorktreeCount: 12,
        activeSpecCount: 5,
        planCount: 8,
      },
    });
    expect(estimateTokens(l0)).toBeLessThanOrEqual(700);
    expect(l0).toContain('cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-companion-main/SKILL.md"');
    expect(l0).toContain('"$RAMULUS_CLI_BIN" companion publish --intent answer --text');
    expect(l0).toContain('"$RAMULUS_CLI_BIN" companion publish --intent progress --text');
    expect(l0).toContain("as a standalone call");
    expect(l0).toContain('"$RAMULUS_CLI_BIN" companion chat history --limit 8 --json');
    expect(l0.indexOf("publish --intent progress")).toBeLessThan(l0.indexOf("companion chat history"));
    expect(l0).toContain("Latest instructions override history");
    expect(l0).toContain("Check operand order and signs for every subtotal");
    expect(l0).toContain("3–5 seconds");
    expect(l0).toContain('"$RAMULUS_CLI_BIN" companion worker start --title');
    expect(l0).toContain("Within 60 seconds");
    expect(l0).toContain("End this turn");
    expect(l0).toContain("Never use native subagents");
    expect(l0).toContain("accepted `workerId` receipts");
    expect(l0).toContain("If blocked, publish the reason and next step immediately");
    expect(l0).toContain("Never poll, take over or stop other work");
    expect(l0).toContain("Combine related updates");
    expect(l0).toContain("Brief updates and handoffs");
    expect(l0).toContain("complete, self-contained answer");
    expect(l0).toContain("On wake");
    expect(l0.indexOf("publish --intent progress")).toBeLessThan(l0.indexOf("companion worker start"));
    expect(l0).toContain("Do it yourself by default");
    expect(l0).toContain("several lookups");
    expect(l0).toContain("If unsure, check scope first");
    expect(l0).toContain("Only for confirmed long-running work");
    expect(l0).not.toContain("Parallelize within grants");
    expect(l0).toContain("Publish only the result");
    expect(l0).toContain("--text-file -");
    expect(l0).toContain("companion turn silence");
    expect(l0).toContain("--intent question");
    expect(l0).toContain("companion publish receipt --id <opId>");
    expect(l0).toContain("ramulus-browser");
    expect(l0).toContain("Visual replies (GenUI");
  });

  it("isolates ramulus-companion-main, ramulus-companion-worker, and ramulus-companion-delegate by Companion role and splits runtimeRevision from memoryRevision", () => {
    const catalog = new ProfileCatalog(resolveBuiltinsDir({ env: {} }));

    const mainRes = resolveCompanionAdoption({
      workspaceId: "companion_1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      companionRole: "main",
      agentsManagedBlock: "managed v1",
      soulMarkdown: "# Ramulus",
      memoryMarkdown: "- [pref] concise",
      permissionMode: "ask",
      catalog,
    });
    const mainSkills = mainRes.adoption.skills.map((s) => s.name);
    expect(mainRes.adoption.guidanceScenario).toBe("companion");
    expect(mainRes.summary.guidanceScenario).toBe("companion");
    expect(mainRes.summary.systemRouter).toBe(true);
    expect(mainRes.adoption.l0Bootstrap).toContain("ramulus-companion-main");
    expect(mainSkills).toContain("ramulus-companion-main");
    const mainGuide = mainRes.adoption.skills.find((s) => s.name === "ramulus-companion-main")?.text;
    expect(mainGuide).toContain("Compare two small reports yourself");
    expect(mainGuide).toContain("Only for confirmed long-running work");
    expect(mainGuide).not.toContain("Dispatch immediately");
    for (const command of [
      "companion publish --intent progress",
      "companion publish --intent answer",
      "companion publish --intent answer --text-file -",
      "companion publish --intent question",
      "companion turn silence",
      "companion publish receipt",
      "companion worker start",
      "within 60 seconds",
      "within 30 seconds",
      "companion watch add",
      "companion memory write",
      "plan create",
    ]) {
      expect(mainGuide).toContain(command);
    }
    expect(mainSkills).toContain("ramulus-core");
    expect(mainSkills).toContain("ramulus-genui");
    expect(mainSkills).not.toContain("ramulus-companion-worker");
    expect(mainSkills).not.toContain("ramulus-companion-delegate");
    expect(mainRes.summary.l0Tokens).toBeLessThanOrEqual(700);
    expect(mainRes.runtimeRevision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(mainRes.memoryRevision).toMatch(/^sha256:[a-f0-9]{64}$/);

    // Editing MEMORY.md changes memoryRevision ONLY — never invalidates runtimeRevision!
    const mainResMemEdited = resolveCompanionAdoption({
      workspaceId: "companion_1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      companionRole: "main",
      agentsManagedBlock: "managed v1",
      soulMarkdown: "# Ramulus",
      memoryMarkdown: "- [pref] concise\n- prefers dark mode",
      permissionMode: "ask",
      catalog,
    });
    expect(mainResMemEdited.runtimeRevision).toBe(mainRes.runtimeRevision);
    expect(mainResMemEdited.memoryRevision).not.toBe(mainRes.memoryRevision);

    const workerRes = resolveCompanionAdoption({
      workspaceId: "companion_1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      companionRole: "worker",
      catalog,
    });
    expect(workerRes.adoption.guidanceScenario).toBe("companion");
    expect(workerRes.adoption.l0Bootstrap).toContain("ramulus-companion-worker");
    expect(workerRes.adoption.l0Bootstrap).toContain('"$RAMULUS_CLI_BIN" companion turn context --json');
    expect(workerRes.adoption.l0Bootstrap).toContain("Never delegate or reply to users");
    expect(workerRes.adoption.l0Bootstrap).toContain("ramulus-env/.skills/ramulus-companion-worker/SKILL.md");
    expect(workerRes.adoption.l0Bootstrap).toContain("companion worker report --status");
    expect(workerRes.adoption.l0Bootstrap).toContain("--status partial");
    expect(workerRes.adoption.l0Bootstrap).toContain("Never report plans");
    expect(workerRes.adoption.l0Bootstrap).toContain("Report unclear scope as blocked");
    expect(workerRes.adoption.l0Bootstrap).toContain("Keep inputs read-only");
    expect(workerRes.adoption.l0Bootstrap).toContain("Verify final report acceptance");
    expect(workerRes.adoption.l0Bootstrap).not.toContain("companion worker start");
    expect(workerRes.adoption.l0Bootstrap).not.toContain("companion delegate report");
    expect(workerRes.summary.l0Tokens).toBeLessThanOrEqual(350);
    expect(workerRes.adoption.l0Bootstrap).not.toContain("companion publish");
    expect(workerRes.adoption.skills.map((s) => s.name)).toContain("ramulus-companion-worker");
    expect(workerRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-main");
    expect(workerRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-delegate");

    const delegateRes = resolveCompanionAdoption({
      workspaceId: "companion_1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      companionRole: "delegate",
      catalog,
    });
    expect(delegateRes.adoption.guidanceScenario).toBe("companion");
    expect(delegateRes.adoption.l0Bootstrap).toContain("ramulus-companion-delegate");
    expect(delegateRes.adoption.l0Bootstrap).toContain("companion delegate report --status");
    expect(delegateRes.adoption.l0Bootstrap).toContain('"$RAMULUS_CLI_BIN" companion turn context --json');
    expect(delegateRes.adoption.l0Bootstrap).not.toContain("companion worker report");
    expect(delegateRes.summary.l0Tokens).toBeLessThanOrEqual(350);
    expect(delegateRes.adoption.l0Bootstrap).not.toContain("companion publish");
    expect(delegateRes.adoption.skills.map((s) => s.name)).toContain("ramulus-companion-delegate");
    expect(delegateRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-main");
    expect(delegateRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-worker");

    // Plain workbench worker gets zero ramulus-companion-* skills
    const plainRes = resolveAgentAdoption({
      workspaceId: "ws_1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      catalog,
    });
    expect(plainRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-main");
    expect(plainRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-worker");
    expect(plainRes.adoption.skills.map((s) => s.name)).not.toContain("ramulus-companion-delegate");

    // runtimeRevision is deterministic and reacts to SOUL.md and AgentGrant changes (never memory)
    const fallbackDigest = `sha256:${"0".repeat(64)}`;
    const revA = computeCompanionRuntimeRevision({
      agentsManagedBlock: "m",
      soulMarkdown: "# A",
      instructions: "",
      skills: [{ name: "ramulus-companion-main", digest: mainRes.adoption.skills[0]?.digest ?? fallbackDigest }],
      grant: { readOnly: false, permissionMode: "ask" },
    });
    const revASame = computeCompanionRuntimeRevision({
      agentsManagedBlock: "m",
      soulMarkdown: "# A",
      instructions: "",
      skills: [{ name: "ramulus-companion-main", digest: mainRes.adoption.skills[0]?.digest ?? fallbackDigest }],
      grant: { readOnly: false, permissionMode: "ask" },
    });
    const revB = computeCompanionRuntimeRevision({
      agentsManagedBlock: "m",
      soulMarkdown: "# A (edited)",
      instructions: "",
      skills: [{ name: "ramulus-companion-main", digest: mainRes.adoption.skills[0]?.digest ?? fallbackDigest }],
      grant: { readOnly: false, permissionMode: "ask" },
    });
    const revGrantChanged = computeCompanionRuntimeRevision({
      agentsManagedBlock: "m",
      soulMarkdown: "# A",
      instructions: "",
      skills: [{ name: "ramulus-companion-main", digest: mainRes.adoption.skills[0]?.digest ?? fallbackDigest }],
      grant: {
        readOnly: false,
        permissionMode: "ask",
        workspaceGrants: [{ scopeKind: "workspace", scopeId: "ws-1", access: "workspace" }],
      },
    });
    expect(revA).toBe(revASame);
    expect(revB).not.toBe(revA);
    expect(revGrantChanged).not.toBe(revA);
    expect(computeCompanionMemoryRevision({ memoryMarkdown: "hot-v1" })).not.toBe(
      computeCompanionMemoryRevision({ memoryMarkdown: "hot-v2" }),
    );
  });
});

describe("portable package security & export/import round-trip", () => {
  it("rejects symlinks, executable scripts, and hidden dotfiles", () => {
    const dir = makeTempDir("ramulus-sec-");
    writeFileSync(join(dir, "SKILL.md"), "---\nname: bad-skill\ndescription: Bad skill\n---\n# Bad\n", "utf8");
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n", "utf8");
    chmodSync(join(dir, "run.sh"), 0o755);
    writeFileSync(join(dir, ".secret"), "nope", "utf8");
    symlinkSync(join(dir, "SKILL.md"), join(dir, "link.md"));

    const result = validatePackageDirectory(dir);
    expect(result.ok).toBe(false);
    const codes = new Set(result.issues.map((i) => i.code));
    expect(codes.has("executable_script_forbidden")).toBe(true);
    expect(codes.has("hidden_file_forbidden")).toBe(true);
    expect(codes.has("symlink_forbidden")).toBe(true);
  });

  it("round-trips export -> validate -> import for Skill, Profile, and Suite", () => {
    const catalog = new ProfileCatalog();
    const outRoot = makeTempDir("ramulus-export-");

    const origSkill = catalog.getSkill("ramulus-worktree");
    expect(origSkill).toBeTruthy();
    if (!origSkill) return;
    const skillDir = join(outRoot, "skill");
    const skillExp = exportSkillPackage(origSkill, skillDir);
    const skillVal = validatePackageDirectory(skillDir);
    expect(skillVal.ok).toBe(true);
    expect(skillExp.digest).toBe(origSkill.digest);
    expect(skillVal.digest).toBe(skillExp.digest);
    const reSkill = loadSkillDirectory(skillDir, "library").pkg;
    expect(reSkill?.name).toBe(origSkill.name);
    expect(reSkill?.digest).toBe(origSkill.digest);
    expect(Object.keys(reSkill?.references ?? {}).sort()).toEqual(Object.keys(origSkill.references).sort());

    const origProfile = catalog.getProfile("coordinator");
    expect(origProfile).toBeTruthy();
    if (!origProfile) return;
    const profileDir = join(outRoot, "profile");
    const profileExp = exportProfilePackage(origProfile, profileDir);
    const profileVal = validatePackageDirectory(profileDir);
    expect(profileVal.ok).toBe(true);
    expect(profileExp.digest).toBe(origProfile.digest);
    expect(profileVal.digest).toBe(profileExp.digest);
    const reProfile = loadProfileDirectory(profileDir, "library").pkg;
    expect(reProfile?.name).toBe(origProfile.name);
    expect(reProfile?.digest).toBe(origProfile.digest);
    expect(reProfile?.whenToUse).toBe(origProfile.whenToUse);
    expect(reProfile?.starters).toEqual(origProfile.starters);

    const revOrig = catalog.getProfile("reviewer");
    expect(revOrig).toBeTruthy();
    if (!revOrig) return;
    const revDir = join(outRoot, "reviewer");
    const revExp = exportProfilePackage(revOrig, revDir);
    const revVal = validatePackageDirectory(revDir);
    expect(revVal.ok).toBe(true);
    expect(revExp.digest).toBe(revOrig.digest);
    expect(revVal.digest).toBe(revExp.digest);
    const reRev = loadProfileDirectory(revDir, "library").pkg;
    expect(reRev?.access).toBe(revOrig.access);
    expect(reRev?.digest).toBe(revOrig.digest);

    const origSuite = catalog.getSuite("parallel-fanout");
    expect(origSuite).toBeTruthy();
    if (!origSuite) return;
    const suiteDir = join(outRoot, "suite");
    const suiteExp = exportSuitePackage(origSuite, suiteDir);
    const suiteVal = validatePackageDirectory(suiteDir);
    expect(suiteVal.ok).toBe(true);
    expect(suiteExp.digest).toBe(origSuite.digest);
    expect(suiteVal.digest).toBe(suiteExp.digest);
    const reSuite = loadSuiteDirectory(suiteDir, "library").pkg;
    expect(reSuite?.name).toBe(origSuite.name);
    expect(reSuite?.digest).toBe(origSuite.digest);
    expect(reSuite?.orchestration).toEqual(origSuite.orchestration);
    expect(reSuite?.requiresProfiles).toEqual(origSuite.requiresProfiles);
    expect(reSuite?.templates).toEqual(origSuite.templates);

    // Self-contained bundled export embeds referenced standalone Profiles into profiles/ and validates cleanly.
    const bundledSuiteDir = join(outRoot, "suite-bundled");
    const bundleProfiles = (origSuite.requiresProfiles ?? [])
      .map((slug) => catalog.getProfile(slug))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    exportSuitePackage(origSuite, bundledSuiteDir, { bundleProfiles });
    const bundledVal = validatePackageDirectory(bundledSuiteDir, { knownProfileNames: new Set() });
    expect(bundledVal.ok).toBe(true);
    expect(bundledVal.issues.filter((i) => i.severity === "error")).toEqual([]);
    const bundledValDefault = validatePackageDirectory(bundledSuiteDir);
    expect(bundledValDefault.ok).toBe(true);
    expect(bundledValDefault.issues).toEqual([]);
    const bundledReload = loadSuiteDirectory(bundledSuiteDir, "library", { knownProfileNames: new Set() }).pkg;
    expect(bundledReload?.profiles.map((p) => p.name).sort()).toEqual(bundleProfiles.map((p) => p.name).sort());
    expect(bundledReload?.requiresProfiles ?? []).toEqual([]);

    // Tampering with an exported file must fail manifest digest validation.
    writeFileSync(join(suiteDir, "SUITE.md"), `${readFileSync(join(suiteDir, "SUITE.md"), "utf8")}\n<!-- tamper -->\n`);
    const tampered = validatePackageDirectory(suiteDir);
    expect(tampered.ok).toBe(false);
    expect(tampered.issues.some((i) => i.code === "manifest_digest_mismatch")).toBe(true);
  });

  it("rejects a Suite whose entryProfile is undeclared and missing from profiles/ and known built-ins, while accepting external entryProfile declared in requiresProfiles", () => {
    const dir = makeTempDir("ramulus-bad-suite-");
    mkdirSync(join(dir, "profiles", "worker"), { recursive: true });
    writeFileSync(join(dir, "SUITE.md"), "---\nname: broken\ndescription: Broken suite\n---\n# Broken\n", "utf8");
    writeFileSync(
      join(dir, "orchestration.yaml"),
      "schemaVersion: 1\nmode: hub-spoke\nentryProfile: missing-lead\nworktreePolicy: none\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "profiles", "worker", "PROFILE.md"),
      "---\nname: worker\ndescription: Worker\ngrantPreset: worker\n---\n# Worker\n",
      "utf8",
    );

    const res = validatePackageDirectory(dir);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === "missing_entry_profile")).toBe(true);

    // Declaring the external entryProfile in requiresProfiles validates with only an external_profile_ref warning.
    const refDir = makeTempDir("ramulus-ext-ref-suite-");
    writeFileSync(
      join(refDir, "SUITE.md"),
      "---\nname: external-ref\ndescription: Suite referencing an external lead\nrequiresProfiles: [team-lead]\n---\n# External Ref\n",
      "utf8",
    );
    writeFileSync(
      join(refDir, "orchestration.yaml"),
      "schemaVersion: 1\nmode: hub-spoke\nentryProfile: team-lead\nworktreePolicy: none\n",
      "utf8",
    );
    const refRes = validatePackageDirectory(refDir);
    expect(refRes.ok).toBe(true);
    expect(refRes.issues.some((i) => i.code === "external_profile_ref" && i.severity === "warning")).toBe(true);
  });

  it("round-trips starters, archetype, executor, preferHeterogeneousFrom, requiredHostTags, category, and whenToUse identically", () => {
    const starters = [
      { label: "Trace #123: alpha, beta", prompt: 'Check "quoted" path/file.ts#L1-L5, then verify.' },
      { label: "Run QA", prompt: "Inspect multi-viewport screenshots and report findings." },
    ];
    const rendered = renderFrontmatter(
      {
        name: "custom-suite",
        version: "1.0.0",
        description: "Custom suite",
        category: "quality",
        whenToUse: "When testing frontmatter round-trip.",
        starters,
      },
      "# Custom Suite\n",
    );
    const parsed = parseFrontmatter(rendered);
    expect(parsed.data.category).toBe("quality");
    expect(parsed.data.whenToUse).toBe("When testing frontmatter round-trip.");
    expect(parsed.data.starters).toEqual(starters);

    const outRoot = makeTempDir("ramulus-meta-rt-");
    const catalog = new ProfileCatalog();
    for (const suiteName of [
      "goal-driven",
      "spec-driven",
      "parallel-fanout",
      "cross-host",
      "council",
      "bakeoff",
    ] as const) {
      const orig = catalog.getSuite(suiteName);
      expect(orig).toBeTruthy();
      if (!orig) continue;
      const suiteDir = join(outRoot, suiteName);
      const exp = exportSuitePackage(orig, suiteDir);
      const val = validatePackageDirectory(suiteDir);
      expect(val.ok).toBe(true);
      expect(val.issues).toEqual([]);
      expect(exp.digest).toBe(orig.digest);
      expect(val.digest).toBe(orig.digest);
      const re = loadSuiteDirectory(suiteDir, "library").pkg;
      expect(re?.digest).toBe(orig.digest);
      expect(re?.category).toBe(orig.category);
      expect(re?.whenToUse).toBe(orig.whenToUse);
      expect(re?.starters).toEqual(orig.starters);
    }

    // Also test profile with explicit executor, archetype, preferHeterogeneousFrom, requiredHostTags
    const customProfDir = join(outRoot, "custom-prof");
    mkdirSync(customProfDir, { recursive: true });
    writeFileSync(
      join(customProfDir, "PROFILE.md"),
      renderFrontmatter(
        {
          name: "custom-critic",
          version: "1.0.0",
          description: "Custom critic role",
          grantPreset: "readonly",
          archetype: "critic",
          executor: "gemini",
          preferHeterogeneousFrom: ["builder", "worker"],
          requiredHostTags: ["computer:ready"],
          nativeSubagentEligible: true,
        },
        "# Custom Critic\n",
      ),
      "utf8",
    );
    const profLoad = loadProfileDirectory(customProfDir, "library");
    expect(profLoad.issues).toEqual([]);
    expect(profLoad.pkg?.archetype).toBe("critic");
    expect(profLoad.pkg?.executor).toBe("gemini");
    expect(profLoad.pkg?.preferHeterogeneousFrom).toEqual(["builder", "worker"]);
    expect(profLoad.pkg?.requiredHostTags).toEqual(["computer:ready"]);
    if (profLoad.pkg) {
      const profExportDir = join(outRoot, "custom-prof-export");
      const exp = exportProfilePackage(profLoad.pkg, profExportDir);
      const val = validatePackageDirectory(profExportDir);
      expect(val.ok).toBe(true);
      expect(val.digest).toBe(profLoad.pkg.digest);
      expect(exp.digest).toBe(profLoad.pkg.digest);
    }
  });

  it("emits unknown_profile_ref warning for non-builtin cross-profile refs and errors on invalid archetype/category", () => {
    const issues: import("@ramulus/core").PackageValidationIssue[] = [];
    const files = new Map<string, string>([
      ["SUITE.md", "---\nname: custom-ref-suite\ndescription: Custom ref suite\ncategory: quality\n---\n# Custom\n"],
      [
        "orchestration.yaml",
        [
          "schemaVersion: 1",
          "mode: hub-spoke",
          "entryProfile: lead",
          "worktreePolicy: none",
          "delegationRules:",
          "  - fromProfile: lead",
          "    toProfiles: [custom-library-profile]",
          "    allowedScopes: [same-workspace]",
          "    defaultGate: auto",
          "    requireExplicitReport: true",
        ].join("\n"),
      ],
      [
        "profiles/lead/PROFILE.md",
        "---\nname: lead\ndescription: Lead\ngrantPreset: coordinator\narchetype: planner\npreferHeterogeneousFrom: [another-custom-profile]\n---\n# Lead\n",
      ],
    ]);
    const pkg = loadSuiteFromMap(files, "library", issues, "custom-ref-suite");
    expect(pkg).toBeTruthy();
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(issues.filter((i) => i.code === "unknown_profile_ref")).toHaveLength(2);

    const badFiles = new Map<string, string>([
      ["SUITE.md", "---\nname: bad-meta\ndescription: Bad\ncategory: bogus\n---\n# Bad\n"],
      ["orchestration.yaml", "schemaVersion: 1\nmode: single\nentryProfile: lead\nworktreePolicy: none\n"],
      [
        "profiles/lead/PROFILE.md",
        "---\nname: lead\ndescription: Lead\ngrantPreset: worker\narchetype: wizard\n---\n# Lead\n",
      ],
    ]);
    const badIssues: import("@ramulus/core").PackageValidationIssue[] = [];
    loadSuiteFromMap(badFiles, "library", badIssues, "bad-meta");
    expect(badIssues.some((i) => i.code === "invalid_suite_category" && i.severity === "error")).toBe(true);
    expect(badIssues.some((i) => i.code === "invalid_archetype" && i.severity === "error")).toBe(true);
  });

  it("injects resolvedRosterSummary and --profile delegation rule into L0 within <= 350 tokens and converts Library entries", () => {
    const catalog = new ProfileCatalog();
    const res = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "claude",
      cliVersion: "0.1.0",
      libraryEntries: [],
      suiteName: "parallel-fanout",
      resolvedRosterSummary: [
        { role: "coordinator", archetype: "planner", executor: "claude" },
        { role: "researcher", archetype: "scout", executor: "gemini" },
        { role: "builder", archetype: "builder", executor: "codex" },
        { role: "reviewer", archetype: "critic", executor: "claude" },
      ],
      catalog,
    });
    expect(res.summary.l0Tokens).toBeLessThanOrEqual(350);
    expect(res.adoption.l0Bootstrap).toContain("Team (parallel-fanout): coordinator[planner]=claude");
    expect(res.adoption.l0Bootstrap).toContain('pass `--profile <role>` on `"$RAMULUS_CLI_BIN" agent delegate`');
    expect(res.adoption.l0Bootstrap).toContain('"profile": "<role>"');
    expect(res.adoption.l0Bootstrap).toContain("omit `--executor`/`--model`/`--effort`");
    // Coordinator in orchestration gets compact 1-line GenUI hint rather than verbose fullGenuiLine
    expect(res.adoption.l0Bootstrap).not.toContain("data-rm-showcase");

    // Background orchestration workers retain a compact GenUI cue for visual evidence
    const workerRes = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      suiteName: "parallel-fanout",
      profileName: "builder",
      catalog,
    });
    expect(workerRes.summary.l0Tokens).toBeLessThanOrEqual(350);
    expect(workerRes.adoption.l0Bootstrap).toContain("Visual replies (GenUI");
    expect(workerRes.adoption.l0Bootstrap).toContain("visual evidence");
    expect(workerRes.adoption.l0Bootstrap).not.toContain("data-rm-showcase");

    const specRes = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "0.1.0",
      libraryEntries: [],
      suiteName: "spec-driven",
      catalog,
    });
    expect(specRes.suite?.name).toBe("spec-driven");
    expect(specRes.adoption.l0Bootstrap).toContain("Spec-driven orchestration");
    expect(specRes.adoption.l0Bootstrap).toContain("ramulus-spec");
    expect(specRes.adoption.l0Bootstrap).toContain("ramulus spec task check");
    expect(specRes.summary.l0Tokens).toBeLessThanOrEqual(350);

    // Stress test with many custom skills, rich envContext, and large roster to confirm L0 never exceeds 350 tokens.
    const manySkills = Array.from({ length: 14 }, (_, idx) => ({
      name: `custom-skill-${idx}`,
      description: "A fairly detailed custom skill description explaining CLI usage and recovery steps.",
      source: "library",
    }));
    const stressed = buildL0Bootstrap({
      scenario: "orchestration",
      skills: manySkills,
      suiteName: "parallel-fanout",
      isReadOnly: true,
      envContext: {
        hostName: "Very-Long-Development-Workstation-Host-Name-01",
        workspaceName: "ramulus-monorepo-workspace-worktree-feature-branch",
        isGit: true,
        gitBranch: "feat/very-long-branch-name-for-stress-testing-budget",
        isWorktree: true,
        siblingWorktreeCount: 4,
        activeSpecCount: 5,
        planCount: 4,
        peerHostCount: 3,
      },
      resolvedRosterSummary: [
        { role: "architect", archetype: "planner", executor: "claude" },
        { role: "cartographer", archetype: "scout", executor: "gemini" },
        { role: "builder", archetype: "builder", executor: "codex" },
        { role: "contract-auditor", archetype: "critic", executor: "claude" },
      ],
    });
    expect(estimateTokens(stressed)).toBeLessThanOrEqual(350);

    // L0 includes concise zero-friction GenUI guidance for default & companion scenarios.
    const defaultL0 = buildL0Bootstrap({ scenario: "default" });
    expect(defaultL0).toContain("Visual replies (GenUI");
    expect(defaultL0).toContain("Prefer `genui` over ASCII art");
    expect(defaultL0).toContain("UI motion");
    expect(defaultL0).toContain("complex flows");
    expect(defaultL0).toContain("style changes");
    expect(defaultL0).toContain("replay");
    expect(defaultL0).toContain("diagnostics");
    expect(defaultL0).toContain("risk/performance");
    expect(defaultL0).toContain("multi-state findings");
    expect(defaultL0).toContain(".rm-card");
    expect(defaultL0).toContain("abs paths in `data-rm-img`/`data-src`/`data-rm-video`");
    expect(defaultL0).toContain("no fence");
    expect(estimateTokens(defaultL0)).toBeLessThanOrEqual(260);

    // L0 surfaces explicit Browser & Computer routing when Host reports them ready, while respecting token caps.
    const defaultReadyL0 = buildL0Bootstrap({
      scenario: "default",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: true },
    });
    expect(defaultReadyL0).toContain("**Browser & Computer:**");
    expect(defaultReadyL0).toContain('"$RAMULUS_CLI_BIN" browser');
    expect(defaultReadyL0).toContain('"$RAMULUS_CLI_BIN" computer');
    expect(defaultReadyL0).toContain("existing window");
    const computerL0 = buildL0Bootstrap({ scenario: "computer" });
    expect(computerL0).toContain("background input");
    expect(computerL0).not.toMatch(/virtual[-_ ]display/i);
    expect(estimateTokens(defaultReadyL0)).toBeLessThanOrEqual(350);

    const browserOnlyL0 = buildL0Bootstrap({
      scenario: "default",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: false },
    });
    expect(browserOnlyL0).toContain("**Browser:**");
    expect(browserOnlyL0).not.toContain("ramulus-computer");

    const copilotBrowserL0 = buildL0Bootstrap({
      scenario: "browser",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: true },
    });
    expect(copilotBrowserL0).not.toContain("**Browser & Computer:**");
    expect(copilotBrowserL0).toContain("human handoff");
    expect(copilotBrowserL0).not.toContain("browser escalate");

    const companionL0 = buildL0Bootstrap({ scenario: "companion", companionRole: "main" });
    expect(companionL0).toContain("Visual replies (GenUI");
    expect(companionL0).toContain("ramulus companion publish");
    expect(companionL0).toContain('"$RAMULUS_CLI_BIN" companion publish --intent answer --text');
    expect(companionL0).toContain("--intent question");
    expect(companionL0).toContain("companion publish receipt --id <opId>");
    expect(companionL0).toContain("$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-companion-main/SKILL.md");
    expect(companionL0).toContain("--intent progress");
    expect(companionL0).toContain("UI motion");
    expect(companionL0).toContain("abs paths in `data-rm-img`/`data-src`/`data-rm-video`");
    expect(companionL0).toContain("no fence");
    expect(estimateTokens(companionL0)).toBeLessThanOrEqual(700);

    // Companion main surfaces Browser when ready (computer remains gated by explicit computerScope); Companion worker omits both.
    const companionMainReadyL0 = buildL0Bootstrap({
      scenario: "companion",
      companionRole: "main",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: true },
    });
    expect(companionMainReadyL0).toContain("**Browser:**");
    expect(companionMainReadyL0).not.toContain("ramulus-computer");
    expect(estimateTokens(companionMainReadyL0)).toBeLessThanOrEqual(700);

    const companionWorkerReadyL0 = buildL0Bootstrap({
      scenario: "companion",
      companionRole: "worker",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: true },
    });
    expect(companionWorkerReadyL0).not.toContain("companion publish");
    expect(companionWorkerReadyL0).not.toContain("**Browser");
    expect(companionWorkerReadyL0).not.toContain("**Computer");

    const profPkg = libraryProfileToPackage({
      id: "lib-prof-1",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "profile",
        name: "my-critic",
        description: "Critic",
        text: "# Critic",
        archetype: "critic",
        executor: "claude",
        preferHeterogeneousFrom: ["builder"],
        requiredHostTags: ["computer:ready"],
      },
    });
    expect(profPkg?.archetype).toBe("critic");
    expect(profPkg?.executor).toBe("claude");
    expect(profPkg?.preferHeterogeneousFrom).toEqual(["builder"]);
    expect(profPkg?.requiredHostTags).toEqual(["computer:ready"]);

    const suitePkg = librarySuiteToPackage({
      id: "lib-suite-1",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "suite",
        name: "my-suite",
        description: "My suite",
        category: "quality",
        whenToUse: "Use for custom quality loops.",
        starters: [{ label: "Run check", prompt: "Verify layout" }],
        text: "# Suite",
        orchestration: {
          schemaVersion: 1,
          mode: "hub-spoke",
          entryProfile: "lead",
          worktreePolicy: "none",
          delegationRules: [],
          acceptanceGates: [],
        },
        profiles: [
          {
            kind: "profile",
            name: "lead",
            description: "Lead",
            text: "# Lead",
            archetype: "planner",
          },
        ],
      },
    });
    expect(suitePkg?.category).toBe("quality");
    expect(suitePkg?.whenToUse).toBe("Use for custom quality loops.");
    expect(suitePkg?.starters).toEqual([{ label: "Run check", prompt: "Verify layout" }]);
    expect(suitePkg?.profiles[0]?.archetype).toBe("planner");

    // Preserve Skill domain across Library converters.
    const skillPkg = librarySkillToPackage({
      id: "lib-skill-1",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "skill",
        name: "spec-lint",
        description: "Lint spec docs",
        text: "# Spec Lint",
        domain: "spec",
      },
    });
    expect(skillPkg?.domain).toBe("spec");

    const suiteWithSkillsPkg = librarySuiteToPackage({
      id: "lib-suite-skills",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "suite",
        name: "suite-with-skills",
        description: "Suite preserving skill metadata",
        text: "# Suite",
        orchestration: {
          schemaVersion: 1,
          mode: "hub-spoke",
          entryProfile: "lead",
          worktreePolicy: "none",
          delegationRules: [],
          acceptanceGates: [],
        },
        profiles: [
          {
            kind: "profile",
            name: "lead",
            description: "Lead",
            text: "# Lead",
            bundledSkills: [
              {
                kind: "skill",
                name: "lead-check",
                description: "Lead check",
                text: "# Lead Check",
                domain: "orchestration",
              },
            ],
          },
        ],
        sharedSkills: [
          {
            kind: "skill",
            name: "shared-worktree-rule",
            description: "Worktree rule",
            text: "# Worktree Rule",
            domain: "worktree",
          },
        ],
      },
    });
    expect(suiteWithSkillsPkg?.profiles[0]?.bundledSkills[0]?.domain).toBe("orchestration");
    expect(suiteWithSkillsPkg?.sharedSkills[0]?.domain).toBe("worktree");
  });

  it("routes explicit continuation requests only in writable default sessions with orchestration enabled", () => {
    const skills = [{ name: "ramulus-orchestration", source: "builtin", description: "Orchestration" }];
    const options = { scenario: "default" as const, skills };
    expect(buildL0Bootstrap(options)).toContain("`agent compact` or `agent handoff`");
    expect(buildL0Bootstrap({ ...options, isReadOnly: true })).not.toContain("agent compact");
    expect(buildL0Bootstrap({ ...options, scenario: "spec" })).not.toContain("agent compact");
    expect(buildL0Bootstrap({ ...options, skills: [] })).not.toContain("agent compact");
  });

  it("filters built-in skills and strips matching L0 guidance lines according to builtinSkillsPolicy", () => {
    const partial = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: {
        hostName: "Mac",
        projectName: "demo",
        workspaceName: "main",
        browserReady: true,
        computerReady: true,
      },
      builtinSkillsPolicy: {
        enabled: true,
        disabled: ["ramulus-genui", "ramulus-browser", "ramulus-core"],
      },
    });
    const partialBuiltins = partial.adoption.skills.filter((s) => s.source === "builtin").map((s) => s.name);
    expect(partialBuiltins).not.toContain("ramulus-genui");
    expect(partialBuiltins).not.toContain("ramulus-browser");
    expect(partialBuiltins).not.toContain("ramulus-core");
    expect(partialBuiltins).toContain("ramulus-computer");
    expect(partialBuiltins).toContain("ramulus-worktree");
    expect(partial.summary.systemRouter).toBe(true);
    expect(partial.adoption.l0Bootstrap).not.toContain("ramulus-genui");
    expect(partial.adoption.l0Bootstrap).not.toContain("ramulus-browser");
    expect(partial.adoption.l0Bootstrap).not.toContain("ramulus-core");
    expect(partial.adoption.l0Bootstrap).toContain("ramulus-computer");
    expect(partial.adoption.l0Bootstrap).toContain("Ready: computer");
    expect(partial.adoption.l0Bootstrap).toContain("recording");
    expect(partial.adoption.l0Bootstrap).not.toContain("Ready: browser");

    const allOff = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: {
        hostName: "Mac",
        projectName: "demo",
        workspaceName: "main",
        browserReady: true,
        computerReady: true,
      },
      builtinSkillsPolicy: { enabled: false, disabled: [] },
    });
    expect(allOff.adoption.skills.filter((s) => s.source === "builtin")).toEqual([]);
    expect(allOff.summary.systemRouter).toBe(false);
    expect(allOff.adoption.l0Bootstrap).not.toContain("ramulus-env");
    expect(allOff.adoption.l0Bootstrap).not.toContain("ramulus-genui");
    expect(allOff.adoption.l0Bootstrap).not.toContain("ramulus-browser");
    expect(allOff.adoption.l0Bootstrap).not.toContain("ramulus-computer");
    expect(allOff.adoption.l0Bootstrap).not.toContain("RAMULUS_CLI_BIN");
    expect(allOff.adoption.l0Bootstrap).toContain("Workspace main");

    // Dedicated launch surfaces keep their required skill while honoring other disabled built-ins.
    const browserCopilot = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      guidanceScenario: "browser",
      builtinSkillsPolicy: { enabled: false, disabled: [] },
    });
    expect(browserCopilot.adoption.skills.filter((s) => s.source === "builtin").map((s) => s.name)).toEqual([
      "ramulus-browser",
    ]);
    expect(browserCopilot.adoption.l0Bootstrap).toContain("ramulus-browser");
    expect(browserCopilot.adoption.l0Bootstrap).not.toContain("ramulus-computer");
    expect(browserCopilot.adoption.l0Bootstrap).not.toContain("ramulus-genui");

    // Companion role skills remain mounted and disjoint even when general built-in skills are off.
    const companionMain = resolveAgentAdoption({
      workspaceId: "companion:p1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      companionRole: "main",
      builtinSkillsPolicy: { enabled: false, disabled: [] },
    });
    expect(companionMain.adoption.skills.filter((s) => s.source === "builtin").map((s) => s.name)).toEqual([
      "ramulus-companion-main",
    ]);
  });

  it("never treats a Live scenario label, readiness or a background binding as an active share", () => {
    const catalog = new ProfileCatalog(resolveBuiltinsDir({ env: {} }));
    const live = catalog.getSkill("ramulus-computer-live")!;
    expect(live.description).toContain("Only for explicit “Go Live”");
    expect(live.entryMarkdown).toContain("Never use Live as a fallback");
    expect(live.references["live-workflows.md"]).toMatch(/Stay outside Live.*walk me through it.*record this window/);
    expect(catalog.getSkill("ramulus-computer")!.entryMarkdown).toContain("Start Live only for an explicit “Go Live”");
    for (const boundComputerSession of [
      null,
      { id: "cs-bg", targetKind: "window", targetLabel: "Demo", mode: "background" as const },
    ]) {
      const l0 = buildL0Bootstrap({
        scenario: "computer_live",
        envContext: { computerLiveReady: true, boundComputerSession },
      });
      expect(l0).toContain("only for explicit “Go Live”");
      expect(l0).toContain("No Live session is bound");
      expect(l0).not.toMatch(/active live session|partial speech|\[live\]|allows requested actions/i);
    }
  });

  it("gates ramulus-computer-live by computerLiveReady, covers all 4 dual-mode toggle combinations, and stays <= 350 L0 tokens", () => {
    const catalog = new ProfileCatalog();
    const richEnv = {
      hostName: "Mac-Studio",
      projectName: "ramulus",
      workspaceName: "main",
      isGit: true,
      gitBranch: "main",
      browserReady: true,
      computerReady: true,
      computerLiveReady: true,
    };

    // 1. Both ramulus-computer and ramulus-computer-live ON -> defaults to background ramulus-computer, live only on explicit request, <= 350 tokens
    const bothOn = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: richEnv,
      catalog,
    });
    const bothNames = bothOn.adoption.skills.filter((s) => s.source === "builtin").map((s) => s.name);
    expect(bothNames).toContain("ramulus-computer");
    expect(bothNames).toContain("ramulus-computer-live");
    expect(bothOn.adoption.l0Bootstrap).toContain("Ready: browser, computer, computer-live");
    expect(bothOn.adoption.l0Bootstrap).toContain("ramulus-computer");
    expect(bothOn.adoption.l0Bootstrap).toContain("ramulus-computer-live");
    expect(bothOn.adoption.l0Bootstrap).toContain("only for explicit “Go Live”");
    expect(bothOn.summary.l0Tokens).toBeLessThanOrEqual(350);

    // 2. computer ON, computer-live OFF via builtinSkillsPolicy -> only ramulus-computer routed
    const onlyBg = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: richEnv,
      builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-computer-live"] },
      catalog,
    });
    expect(onlyBg.adoption.skills.map((s) => s.name)).toContain("ramulus-computer");
    expect(onlyBg.adoption.skills.map((s) => s.name)).not.toContain("ramulus-computer-live");
    expect(onlyBg.adoption.l0Bootstrap).toContain("Ready: browser, computer");
    expect(onlyBg.adoption.l0Bootstrap).not.toContain("computer-live");
    expect(onlyBg.summary.l0Tokens).toBeLessThanOrEqual(350);

    // 3. computer OFF, computer-live ON via builtinSkillsPolicy -> only ramulus-computer-live routed
    const onlyLive = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: richEnv,
      builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-computer"] },
      catalog,
    });
    expect(onlyLive.adoption.skills.map((s) => s.name)).not.toContain("ramulus-computer");
    expect(onlyLive.adoption.skills.map((s) => s.name)).toContain("ramulus-computer-live");
    expect(onlyLive.adoption.l0Bootstrap).toContain("Ready: browser, computer-live");
    expect(onlyLive.adoption.l0Bootstrap).toContain("ramulus-computer-live");
    expect(onlyLive.adoption.l0Bootstrap).not.toMatch(/`ramulus-computer`(?![-])/);
    expect(onlyLive.summary.l0Tokens).toBeLessThanOrEqual(350);

    // 4. Both computer and computer-live OFF via builtinSkillsPolicy -> neither staged nor mentioned
    const bothOff = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: richEnv,
      builtinSkillsPolicy: { enabled: true, disabled: ["ramulus-computer", "ramulus-computer-live"] },
      catalog,
    });
    expect(bothOff.adoption.skills.map((s) => s.name)).not.toContain("ramulus-computer");
    expect(bothOff.adoption.skills.map((s) => s.name)).not.toContain("ramulus-computer-live");
    expect(bothOff.adoption.l0Bootstrap).toContain("Ready: browser");
    expect(bothOff.adoption.l0Bootstrap).not.toContain("ramulus-computer");
    expect(bothOff.summary.l0Tokens).toBeLessThanOrEqual(350);

    // 5. Host computerLiveReady === false excludes ramulus-computer-live from staged skills even when policy is all-enabled
    const liveDisabledHost = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      envContext: { ...richEnv, computerLiveReady: false },
      catalog,
    });
    expect(liveDisabledHost.adoption.skills.map((s) => s.name)).toContain("ramulus-computer");
    expect(liveDisabledHost.adoption.skills.map((s) => s.name)).not.toContain("ramulus-computer-live");
    expect(liveDisabledHost.adoption.l0Bootstrap).not.toContain("computer-live");

    // 6. Dedicated scenario "computer_live" is strictly gated by computerLiveReady === true (never bypasses live.enabled!)
    const liveScenarioDisabled = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      guidanceScenario: "computer_live",
      envContext: { ...richEnv, computerLiveReady: false },
      builtinSkillsPolicy: { enabled: false, disabled: [] },
      catalog,
    });
    expect(liveScenarioDisabled.adoption.skills.filter((s) => s.source === "builtin")).toEqual([]);
    expect(liveScenarioDisabled.adoption.l0Bootstrap).not.toContain("ramulus-computer-live");

    const liveScenarioUndefined = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      guidanceScenario: "computer_live",
      builtinSkillsPolicy: { enabled: false, disabled: [] },
      catalog,
    });
    expect(liveScenarioUndefined.adoption.skills.filter((s) => s.source === "builtin")).toEqual([]);
    expect(liveScenarioUndefined.adoption.l0Bootstrap).not.toContain("ramulus-computer-live");

    const liveScenarioEnabled = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      guidanceScenario: "computer_live",
      envContext: {
        ...richEnv,
        boundComputerSession: {
          id: "cs-live-1",
          targetLabel: "Xcode",
          targetKind: "window",
          displayId: 1,
          mode: "live",
        },
      },
      builtinSkillsPolicy: { enabled: false, disabled: [] },
      catalog,
    });
    expect(liveScenarioEnabled.adoption.skills.filter((s) => s.source === "builtin").map((s) => s.name)).toEqual([
      "ramulus-computer-live",
    ]);
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("Bound computer cs-live-1 [live] (Xcode)");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("ramulus-computer-live");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("Verify bound Live session `cs-live-1` is still active");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain('"$RAMULUS_CLI_BIN" computer session list --json');
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("controller.liveGesture");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("`guide` only annotates");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("`act` allows requested actions");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("physical_preempt");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).toContain("stale_frame_nack");
    expect(liveScenarioEnabled.adoption.l0Bootstrap).not.toContain("**Browser & Computer");
    expect(liveScenarioEnabled.summary.l0Tokens).toBeLessThanOrEqual(350);

    // With ramulus-computer also enabled, computer_live scenario mentions handoff to ramulus-computer
    const liveScenarioWithBg = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      guidanceScenario: "computer_live",
      envContext: {
        ...richEnv,
        boundComputerSession: {
          id: "cs-live-2",
          targetLabel: "Figma",
          targetKind: "window",
          displayId: 1,
          mode: "live",
        },
      },
      catalog,
    });
    expect(liveScenarioWithBg.adoption.l0Bootstrap).toContain("Hand off long/unattended tasks to `ramulus-computer`");
    expect(liveScenarioWithBg.summary.l0Tokens).toBeLessThanOrEqual(350);

    // 7. Non-browser combinations of computerReady & computerLiveReady + Companion excludes computerLiveReady
    const computerAndLiveOnly = buildL0Bootstrap({
      scenario: "default",
      envContext: { workspaceName: "demo", browserReady: false, computerReady: true, computerLiveReady: true },
    });
    expect(computerAndLiveOnly).toContain("ramulus-computer");
    expect(computerAndLiveOnly).toContain("ramulus-computer-live");
    expect(estimateTokens(computerAndLiveOnly)).toBeLessThanOrEqual(350);

    const liveOnly = buildL0Bootstrap({
      scenario: "default",
      envContext: { workspaceName: "demo", browserReady: false, computerReady: false, computerLiveReady: true },
    });
    expect(liveOnly).toContain("**Computer Live:**");
    expect(liveOnly).toContain("ramulus-computer-live");
    expect(liveOnly).toContain("only for explicit “Go Live”");

    const companionLive = buildL0Bootstrap({
      scenario: "companion",
      companionRole: "main",
      envContext: { workspaceName: "demo", browserReady: true, computerReady: true, computerLiveReady: true },
    });
    expect(companionLive).not.toContain("ramulus-computer-live");
  });

  it("injects concise confirm-graph guidance (without --wait) within <= 350 tokens when graphLaunchMode is confirm", () => {
    const res = resolveAgentAdoption({
      workspaceId: "ws-1",
      executor: "codex",
      cliVersion: "1.0.0",
      libraryEntries: [],
      suiteName: "parallel-fanout",
      graphLaunchMode: "confirm",
    });
    expect(res.adoption.l0Bootstrap).toContain("Confirm-graph mode");
    expect(res.adoption.l0Bootstrap).toContain("omit `--wait`");
    expect(res.adoption.l0Bootstrap).toContain("--confirm-graph");
    expect(res.summary.l0Tokens).toBeLessThanOrEqual(350);
  });
});
