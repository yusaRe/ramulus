import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditCargoLock,
  classifyAdvisory,
  formatCargoAuditSummary,
  parseCargoLock,
  parseIgnoredAdvisories,
} from "./audit-cargo.mjs";
import { formatNpmAuditSummary, shouldFailNpmAudit, summarizeNpmAudit } from "./audit-npm.mjs";
import {
  BUNDLE_BUDGETS,
  evaluateBudget,
  formatBundleSizeSummary,
  formatBytes,
  measureDirectory,
} from "./bundle-sizes.mjs";
import { verifyGate } from "./gate.mjs";
import { classifyFailedJobs, verifyNightlyGate } from "./nightly-gate.mjs";
import { formatNightlyPlanSummary, selectNightlyPlan } from "./nightly-plan.mjs";
import { changes, eventScope, plan, workspaceAffected } from "./plan.mjs";
import { isReleaseBranch, requireMainCI, verifyReleaseCI } from "./release.mjs";
import { formatTimingsSummary } from "./timings.mjs";

const sha = "a".repeat(40);
const prevSha = "b".repeat(40);
const diff = (...files) => ({ commit: sha, files });
const scope = (file, ...affected) => plan("pull_request", diff(file), () => affected.map((s) => `@ramulus/${s}`));

test("selects the event's real comparison, never the last commit of a multi-commit PR", () => {
  assert.deepEqual(eventScope("push", "refs/heads/main", { before: sha }), ["main", sha, []]);
  assert.deepEqual(eventScope("push", "refs/heads/release/0.2", { before: sha }), ["release", sha, []]);
  assert.throws(() => eventScope("push", "refs/heads/feat/foo", {}));
  assert.deepEqual(
    eventScope("pull_request", "", {
      pull_request: { base: { sha }, labels: [{ name: "test-cross-platform" }] },
    }),
    ["pull_request", sha, ["test-cross-platform"]],
  );
  assert.deepEqual(eventScope("workflow_dispatch", "", {}), ["workflow_dispatch", null, []]);
  assert.throws(() => eventScope("schedule", "", {}));
  assert.throws(() => eventScope("pull_request_target", "", {}));
});

test("counts both sides of renames and preserves embedded newlines", () => {
  const files = changes("main", (command, ...args) => {
    if (command === "merge-base") return sha;
    assert.deepEqual(args, ["--name-only", "--no-renames", "-z", sha, "HEAD", "--"]);
    return "apps/web/old.ts\0docs/en/new\nfile.md\0";
  });
  assert.deepEqual(files, diff("apps/web/old.ts", "docs/en/new\nfile.md"));
  assert.equal(
    changes("missing", () => {
      throw new Error("not fetched");
    }),
    null,
  );
  assert.equal(changes("0".repeat(40)), null);
});

test("workspaceAffected computes transitive consumers directly from manifests without pnpm install", () => {
  assert.deepEqual(workspaceAffected(["packages/client/src/foo.test.ts"]), ["@ramulus/client"]);
  const uiAffected = workspaceAffected(["packages/workbench-ui/src/x.css"]);
  assert.deepEqual(uiAffected, ["@ramulus/desktop", "@ramulus/mobile", "@ramulus/web", "@ramulus/workbench-ui"]);
  assert.equal(workspaceAffected(["packages/deleted/src/a.ts"]), null);
});

test("unresolved diffs and global/shared files fail over to broad checks", () => {
  for (const change of [
    null,
    diff(),
    diff("pnpm-lock.yaml"),
    diff("builtins/skills/a.md"),
    diff("packages/core/src/a.ts"),
    diff("scripts/release.mjs"),
    diff("packages/deleted/a"),
  ]) {
    const p = plan("pull_request", change, () => []);
    assert.equal(p.scope, "full");
    assert.deepEqual(p.shards, ["host", "workbench-ui"]);
    assert.equal(p.testShards.length, 7);
    assert.deepEqual(p.builds, ["desktop", "web", "mobile"]);
    assert.equal(p.smoke, true);
  }
  assert.equal(plan("pull_request", diff("pnpm-lock.yaml"), () => []).platformWindows, true);
  assert.equal(plan("pull_request", diff("pnpm-lock.yaml"), () => []).platformMacos, true);
  assert.equal(plan("pull_request", diff("pnpm-lock.yaml"), () => []).npmAudit, true);
  assert.equal(plan("pull_request", diff("native/computer/Cargo.lock"), () => []).cargoAudit, true);
  assert.equal(plan("pull_request", diff("packages/core/src/a.ts"), () => []).platformWindows, false);
});

test("a documentation PR still runs policy checks but schedules no client, platform or native job", () => {
  const p = scope("docs/en/engineering/releases.md");
  assert.equal(p.verify, false);
  assert.deepEqual(p.builds, []);
  assert.deepEqual(p.shards, []);
  assert.deepEqual(p.testShards, []);
  assert.equal(
    p.rust || p.rustMacos || p.rustWindows || p.platformWindows || p.platformMacos || p.smoke || p.ios || p.android,
    false,
  );
});

test("affected consumers drive the build, sharding and smoke selections", () => {
  const web = scope("apps/web/src/install.test.ts", "web");
  assert.deepEqual(web.builds, ["web"]);
  assert.equal(web.base, sha);
  assert.equal(web.smoke, true);
  assert.equal(web.tabletAudit, true);
  assert.equal(web.multiHostSmoke, false);
  assert.equal(web.electronSmoke, false);
  assert.deepEqual(web.shards, []);
  assert.deepEqual(web.testShards, []);
  assert.equal(web.platformWindows || web.platformMacos, false);
  const shared = scope("packages/workbench-ui/src/x.css", "workbench-ui", "mobile", "desktop", "web");
  assert.deepEqual(shared.shards, ["workbench-ui"]);
  assert.equal(shared.testShards.length, 4);
  assert.deepEqual(shared.testShards[0], { package: "workbench-ui", shard: 1, total: 4 });
  assert.deepEqual(shared.builds, ["desktop", "web", "mobile"]);
  assert.equal(shared.tabletAudit, true);
  assert.equal(shared.electronSmoke, true);
  assert.equal(shared.ios || shared.android || shared.platformWindows || shared.platformMacos, false);
  const hostOnly = scope("apps/host/src/index.ts", "host");
  assert.deepEqual(hostOnly.shards, ["host"]);
  assert.equal(hostOnly.testShards.length, 3);
  assert.deepEqual(hostOnly.testShards[2], { package: "host", shard: 3, total: 3 });
  assert.equal(hostOnly.tabletAudit, false);
  const relayOnly = scope("packages/relay-transport/src/mux.ts", "relay-transport", "relay");
  assert.equal(relayOnly.smoke, true);
  assert.equal(relayOnly.multiHostSmoke, true);
  const electronSmokeEdit = scope("scripts/ci/smoke-electron.mjs");
  assert.equal(electronSmokeEdit.electronSmoke, true);
  assert.deepEqual(electronSmokeEdit.builds, ["desktop"]);
});

test("PR Windows guard selects windows-latest on platform-sensitive paths and both OSes on opt-in labels or workflow edits", () => {
  for (const file of [
    "packages/host-service/src/client.ts",
    "packages/agents/src/internal/windows-launch.ts",
    "packages/mcp-client/src/stdio.ts",
    "apps/host/src/application/library/mcp-health.ts",
    "apps/host/src/application/library/native-sync/config-text.ts",
    "apps/host/src/runtime/cli-install.ts",
    "apps/host/src/runtime/doctor.ts",
    "apps/host/src/util/cli-shim.ts",
    "packages/core/src/worktree.ts",
    "packages/core/src/worktree-discovery.ts",
    "apps/host/src/application/worktree.ts",
    "apps/host/src/application/worktree-links.ts",
    "apps/host/src/workspace/worktree.ts",
    "apps/host/src/workspace/changes.ts",
    "apps/host/src/workspace/files.ts",
    "apps/host/src/workspace/terminal-osc.ts",
    "apps/host/src/workspace/pty-holder-daemon.ts",
    "apps/host/src/agents/profiles.ts",
    "apps/host/src/application/agents/auth-service.ts",
    "apps/host/src/runtime/manager.ts",
    "apps/cli/src/main.ts",
    "apps/desktop/src/main/bridge.ts",
    "apps/desktop/scripts/prepare-bundle.ts",
    "scripts/npm/launcher/update.mjs",
  ]) {
    const p = scope(file, "host");
    assert.equal(p.platformWindows, true, file);
    assert.equal(p.platformMacos, false, file);
  }
  const workflowEdit = scope(".github/workflows/ci-platform.yml");
  assert.deepEqual(
    [workflowEdit.platformWindows, workflowEdit.platformMacos, workflowEdit.verify],
    [true, true, false],
  );
  const smokeEdit = scope("scripts/ci/smoke-platform.mjs");
  assert.deepEqual([smokeEdit.platformWindows, smokeEdit.platformMacos, smokeEdit.verify], [true, true, false]);
  const labeled = plan("pull_request", diff("apps/web/src/main.ts"), () => ["@ramulus/web"], {
    labels: ["test-cross-platform"],
  });
  assert.deepEqual([labeled.platformWindows, labeled.platformMacos], [true, true]);
});

test("PR migration changes request Windows and macOS runtime coverage", () => {
  for (const file of ["apps/host/src/storage/migrations.ts", "apps/host/src/storage/db.ts"]) {
    const selected = scope(file, "host");
    assert.deepEqual([selected.platformWindows, selected.platformMacos], [true, true]);
  }
});

test("pairing paths add the production H5 check and build its Web bundle", () => {
  for (const file of [
    "apps/web/src/main.tsx",
    "apps/web/src/paired-cache.ts",
    "apps/host/src/server.ts",
    "apps/host/src/auth.ts",
  ]) {
    const selected = scope(file, file.startsWith("apps/web/") ? "web" : "host");
    assert.equal(selected.prodH5, true, file);
    assert.equal(selected.smoke, true, file);
    assert.ok(selected.builds.includes("web"), file);
  }
});

test("Rust inputs select platform jobs narrowly when OS-specific and broadly when shared", () => {
  const linuxOnly = scope("native/computer/crates/ramulus-computer-linux/src/lib.rs");
  assert.deepEqual([linuxOnly.rust, linuxOnly.rustMacos, linuxOnly.rustWindows], [true, false, false]);
  const macOnly = scope("native/computer/crates/ramulus-computer-macos/src/lib.rs");
  assert.deepEqual([macOnly.rust, macOnly.rustMacos, macOnly.rustWindows], [true, true, false]);
  const winOnly = scope("native/computer/crates/ramulus-computer-windows/src/lib.rs");
  assert.deepEqual([winOnly.rust, winOnly.rustMacos, winOnly.rustWindows], [true, false, true]);
  const uiaOnly = scope("native/computer/crates/ramulus-computer-uia/src/lib.rs");
  assert.deepEqual([uiaOnly.rust, uiaOnly.rustMacos, uiaOnly.rustWindows], [true, false, true]);
  const sharedCore = scope("native/computer/crates/ramulus-computer-core/src/lib.rs");
  assert.deepEqual([sharedCore.rust, sharedCore.rustMacos, sharedCore.rustWindows], [true, true, true]);
  const license = scope("scripts/license-policy.mjs");
  assert.deepEqual([license.rust, license.rustMacos, license.rustWindows], [true, true, true]);
});

test("policy and platform checks do not force unrelated workspace or Rust jobs", () => {
  const policy = diff(
    "scripts/ci/ci.test.mjs",
    ".github/rulesets/main-ci.json",
    ".github/codeql/codeql-config.yml",
    ".github/dependabot.yml",
    "scripts/ci/protect-main.mjs",
    "scripts/ci/audit-cargo.mjs",
    "scripts/ci/audit-npm.mjs",
    "scripts/ci/bundle-sizes.mjs",
    "scripts/ci/nightly-plan.mjs",
    "scripts/ci/nightly-gate.mjs",
    ".github/workflows/nightly.yml",
    ".github/workflows/codeql.yml",
    ".github/workflows/ci-nightly-alert.yml",
  );
  assert.deepEqual(plan("pull_request", policy), scope("README.md"));
  const driver = scope(".github/workflows/ci-rust.yml");
  assert.ok(driver.rust && driver.rustMacos && driver.rustWindows && !driver.verify && !driver.ios && !driver.android);
  const mixed = plan(
    "pull_request",
    diff(...policy.files, "apps/web/src/main.ts", ".github/workflows/ci-ios.yml"),
    () => ["@ramulus/web"],
  );
  assert.deepEqual(mixed.builds, ["web", "mobile"]);
  assert.ok(mixed.verify && mixed.smoke && mixed.ios && !mixed.android && !mixed.rust);
  assert.equal(scope("scripts/ci/plan.mjs").scope, "full");
});

test("platform inputs select independent native jobs and always produce their bundle", () => {
  for (const [input, ios, android] of [
    ["apps/mobile/ios/App/Info.plist", true, false],
    [".github/workflows/ci-ios.yml", true, false],
    [".github/workflows/nightly-ios.yml", true, false],
    ["apps/mobile/android/gradle.properties", false, true],
    ["apps/mobile/scripts/build-android.ts", false, true],
    [".github/workflows/ci-android.yml", false, true],
    ["apps/mobile/scripts/verify-package.mjs", true, true],
    ["apps/mobile/capacitor.config.ts", true, true],
    ["scripts/accept-mobile.ts", true, true],
  ]) {
    const p = scope(input, "mobile");
    assert.deepEqual([p.ios, p.android, p.rust], [ios, android, false], input);
    assert.deepEqual(p.builds, ["mobile"], input);
  }
  for (const change of [
    null,
    diff(),
    diff("apps/mobile/package.json"),
    diff("apps/mobile/ios/a", "apps/mobile/android/b"),
  ]) {
    const p = plan("pull_request", change, () => ["@ramulus/mobile"]);
    assert.ok(p.ios && p.android && p.builds.includes("mobile"));
  }
});

test("main and release pushes keep fast full Linux coverage while manual CI dispatch is cold and cross-platform", () => {
  for (const event of ["main", "release", "workflow_dispatch"]) {
    const p = plan(event, diff("README.md"));
    assert.equal(p.scope, "full");
    assert.equal(p.cold, event === "workflow_dispatch");
    assert.equal(p.ios, p.cold);
    assert.equal(p.android, p.cold);
    assert.equal(p.rust, p.cold);
    assert.equal(p.rustMacos, p.cold);
    assert.equal(p.rustWindows, p.cold);
    assert.equal(p.platformWindows, p.cold);
    assert.equal(p.platformMacos, p.cold);
  }
});

const passed = {
  plan: "success",
  check: "success",
  verify: "success",
  build: "success",
  tests: "success",
  smoke: "success",
  rust: "success",
  platform_windows: "success",
  platform_macos: "success",
  ios: "success",
  android: "success",
};
test("CI gate rejects missing, failed, cancelled or unexpectedly skipped work", () => {
  const all = plan("workflow_dispatch", null);
  verifyGate(all, passed);
  for (const name of Object.keys(passed)) {
    for (const result of [undefined, "failure", "cancelled", "skipped"]) {
      assert.throws(() => verifyGate(all, { ...passed, [name]: result }));
    }
  }
  const skipped = Object.fromEntries(
    Object.keys(passed).map((name) => [name, name === "plan" || name === "check" ? "success" : "skipped"]),
  );
  verifyGate(scope("README.md"), skipped);
  assert.throws(() => verifyGate({ ...all, event: "branch" }, passed));
  const iosOnly = scope(".github/workflows/ci-ios.yml");
  const selected = { ...skipped, build: "success", ios: "success" };
  verifyGate(iosOnly, selected);
  assert.throws(() => verifyGate(iosOnly, { ...selected, ios: "skipped" }));
  assert.throws(() => verifyGate(iosOnly, { ...selected, android: "success" }));
  assert.throws(() => verifyGate(iosOnly, { ...selected, platform_windows: "success" }));
  assert.throws(() => verifyGate(iosOnly, { ...selected, platform_macos: "success" }));
  assert.throws(() => verifyGate(null, passed));
});

test("nightly-plan chooses audit-only only from a verified baseline and manual requests default to the full matrix", () => {
  const unchanged = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: sha });
  assert.equal(unchanged.mode, "audit-only");
  assert.equal(unchanged.security, true);
  assert.equal(
    unchanged.check || unchanged.verify || unchanged.rust || unchanged.ios || unchanged.platformWindows,
    false,
  );
  assert.match(formatNightlyPlanSummary(unchanged), /audit-only/);

  const advanced = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: prevSha });
  assert.equal(advanced.mode, "full");
  assert.equal(advanced.security && advanced.check && advanced.verify && advanced.rust && advanced.android, true);
  assert.equal(advanced.platformWindows && advanced.platformMacos && advanced.independentIos, true);
  assert.equal(advanced.ios, false);
  assert.equal(advanced.testShards.length, 7);

  const firstRun = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: null });
  assert.equal(firstRun.mode, "full");

  const manualFull = selectNightlyPlan({ event: "workflow_dispatch", headSha: sha, lastSuccessSha: sha });
  assert.equal(manualFull.mode, "full");
  assert.equal(manualFull.ios && manualFull.platformWindows && manualFull.platformMacos, true);
  assert.match(formatNightlyPlanSummary(manualFull), /iOS Simulator.*after client builds/);
  assert.equal(manualFull.testShards.length, 7);
  const partial = selectNightlyPlan({
    event: "workflow_dispatch",
    headSha: sha,
    inputs: { includeIos: false, includeCrossPlatform: "false" },
  });
  assert.equal(partial.platformWindows || partial.platformMacos || partial.ios, false);
  assert.equal(
    selectNightlyPlan({ event: "workflow_dispatch", headSha: sha, lastSuccessSha: sha, inputs: { force: false } }).mode,
    "audit-only",
  );
  assert.throws(() => selectNightlyPlan({ event: "push", headSha: sha }));
});

test("nightly-gate enforces every selected check and classifies runner-capacity abandonment separately", () => {
  const fullPlan = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: null });
  const fullPass = {
    plan: "success",
    security: "success",
    audit_only: "skipped",
    check: "success",
    verify: "success",
    build: "success",
    tests: "success",
    smoke: "success",
    rust: "success",
    platform_windows: "success",
    platform_macos: "success",
    android: "success",
    ios: "skipped",
  };
  verifyNightlyGate(fullPlan, fullPass);
  assert.throws(() => verifyNightlyGate(fullPlan, { ...fullPass, ios: "cancelled" }));
  assert.throws(() => verifyNightlyGate(fullPlan, { ...fullPass, platform_windows: "skipped" }));

  const manual = selectNightlyPlan({ event: "workflow_dispatch", headSha: sha });
  const manualPass = { ...fullPass, ios: "success" };
  verifyNightlyGate(manual, manualPass);
  for (const job of ["rust", "platform_macos", "ios"]) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.throws(() => verifyNightlyGate(manual, { ...manualPass, [job]: result }), new RegExp(job));
    }
  }

  const auditOnlyPlan = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: sha });
  const auditOnlyPass = Object.fromEntries(
    Object.keys(fullPass).map((name) => [
      name,
      name === "plan" || name === "security" ? "success" : name === "audit_only" ? "success" : "skipped",
    ]),
  );
  verifyNightlyGate(auditOnlyPlan, auditOnlyPass);
  assert.throws(() => verifyNightlyGate(auditOnlyPlan, { ...auditOnlyPass, security: "failure" }));
  assert.throws(() => verifyNightlyGate(auditOnlyPlan, { ...auditOnlyPass, verify: "success" }));

  const classified = classifyFailedJobs([
    { name: "Nightly gate", conclusion: "failure", runner_id: 1, steps: [{}] },
    { name: "ios / iOS Simulator launch", conclusion: "cancelled", runner_id: 0, steps: [], html_url: "u/ios" },
    { name: "Test host (1/3)", conclusion: "failure", runner_id: 42, steps: [{ name: "run" }], html_url: "u/host" },
    { name: "Build web", conclusion: "success", runner_id: 9, steps: [{}] },
  ]);
  assert.deepEqual(classified.infraCapacity, [
    { name: "ios / iOS Simulator launch", conclusion: "cancelled", url: "u/ios" },
  ]);
  assert.deepEqual(classified.codeFailures, [{ name: "Test host (1/3)", conclusion: "failure", url: "u/host" }]);
});

test("bundle overruns warn in advisory mode, but missing builds always fail", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "app.css"), "x".repeat(BUNDLE_BUDGETS.web.maxCssBytes + 1));
  const measure = (path, ...flags) =>
    spawnSync(process.execPath, ["scripts/ci/bundle-sizes.mjs", "web", path, ...flags], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
    });
  const advisory = measure(dir);
  assert.equal(advisory.status, 0);
  assert.match(advisory.stderr, /::warning title=Bundle budget exceeded/);
  const strict = measure(dir, "--enforce-budget");
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /::error title=Bundle budget exceeded/);
  assert.equal(measure(join(dir, "missing")).status, 1);
});

test("audit-cargo, audit-npm, bundle-sizes and timings produce clean summaries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "audit-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, "Cargo.lock");
  const denyPath = join(dir, "deny.toml");
  writeFileSync(
    lockPath,
    [
      "version = 4",
      "",
      "[[package]]",
      'name = "local-crate"',
      'version = "0.1.0"',
      "",
      "[[package]]",
      'name = "foo"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
      "[[package]]",
      'name = "bar"',
      'version = "2.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
      "[[package]]",
      'name = "baz"',
      'version = "3.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
    ].join("\n"),
  );
  writeFileSync(denyPath, '[advisories]\nignore = ["RUSTSEC-2026-9999"]\n');
  assert.deepEqual(parseCargoLock(readFileSync(lockPath, "utf8")), [
    { name: "foo", version: "1.0.0" },
    { name: "bar", version: "2.0.0" },
    { name: "baz", version: "3.0.0" },
  ]);
  assert.deepEqual([...parseIgnoredAdvisories(readFileSync(denyPath, "utf8"))], ["RUSTSEC-2026-9999"]);
  assert.equal(
    classifyAdvisory({ id: "RUSTSEC-1", affected: [{ package: { name: "a" }, database_specific: {} }] }, "a")
      .informational,
    null,
  );

  const report = await auditCargoLock({
    lockPath,
    denyPath,
    fetchImpl: async (url) => {
      if (url.endsWith("/querybatch")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { vulns: [{ id: "RUSTSEC-2026-0001" }] },
              { vulns: [{ id: "RUSTSEC-2026-0002" }] },
              { vulns: [{ id: "RUSTSEC-2026-9999" }] },
            ],
          }),
        };
      }
      if (url.endsWith("/RUSTSEC-2026-0001")) {
        return {
          ok: true,
          json: async () => ({
            id: "RUSTSEC-2026-0001",
            summary: "Real vuln",
            aliases: ["CVE-2026-0001"],
            affected: [{ package: { name: "foo" }, database_specific: { informational: null } }],
          }),
        };
      }
      if (url.endsWith("/RUSTSEC-2026-0002")) {
        return {
          ok: true,
          json: async () => ({
            id: "RUSTSEC-2026-0002",
            summary: "bar is unmaintained",
            affected: [{ package: { name: "bar" }, database_specific: { informational: "unmaintained" } }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          id: "RUSTSEC-2026-9999",
          summary: "Reviewed exception",
          affected: [{ package: { name: "baz" }, database_specific: { informational: null } }],
        }),
      };
    },
  });
  assert.equal(report.auditedCrates, 3);
  assert.equal(report.vulnerabilities.length, 1);
  assert.equal(report.vulnerabilities[0].id, "RUSTSEC-2026-0001");
  assert.equal(report.warnings.length, 1);
  assert.equal(report.warnings[0].informational, "unmaintained");
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].id, "RUSTSEC-2026-9999");
  assert.match(formatCargoAuditSummary(report), /RUSTSEC-2026-0001/);
  assert.match(formatCargoAuditSummary(report), /Informational notices \(1\)/);

  const npmPayload = {
    metadata: { vulnerabilities: { critical: 0, high: 1, moderate: 2, low: 0, info: 0 } },
    advisories: {
      1001: {
        github_advisory_id: "GHSA-xxxx",
        module_name: "demo",
        severity: "high",
        title: "Demo high issue",
        url: "https://github.com/advisories/GHSA-xxxx",
      },
    },
  };
  const npmSummary = summarizeNpmAudit(npmPayload);
  assert.equal(npmSummary.blockingCount, 1);
  assert.equal(shouldFailNpmAudit(npmPayload, npmSummary, 1), true);
  assert.match(formatNpmAuditSummary(npmSummary), /GHSA-xxxx/);

  const moderateOnlyPayload = {
    metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 1, low: 0, info: 0 } },
    advisories: {
      1002: {
        github_advisory_id: "GHSA-mod",
        module_name: "semver",
        severity: "moderate",
        title: "Demo moderate issue",
      },
    },
  };
  const moderateOnlySummary = summarizeNpmAudit(moderateOnlyPayload);
  assert.equal(moderateOnlySummary.blockingCount, 0);
  // pnpm audit --json exits 1 even for below-threshold advisories.
  assert.equal(shouldFailNpmAudit(moderateOnlyPayload, moderateOnlySummary, 1), false);
  assert.equal(shouldFailNpmAudit(moderateOnlyPayload, moderateOnlySummary, 2), true);

  const cleanPayload = { metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 } } };
  const cleanSummary = summarizeNpmAudit(cleanPayload);
  assert.equal(shouldFailNpmAudit(cleanPayload, cleanSummary, 0), false);
  assert.equal(shouldFailNpmAudit(cleanPayload, cleanSummary, 1), true);
  assert.equal(shouldFailNpmAudit({ error: { summary: "registry unavailable" } }, cleanSummary, 1), true);
  assert.equal(shouldFailNpmAudit({}, cleanSummary, 0), true);

  const distDir = join(dir, "dist");
  mkdirSync(join(distDir, "assets"), { recursive: true });
  writeFileSync(join(distDir, "assets/app.js"), "x".repeat(2048));
  writeFileSync(join(distDir, "assets/app.css"), "y".repeat(512));
  const stats = measureDirectory(distDir);
  assert.equal(stats.fileCount, 2);
  assert.equal(stats.jsBytes, 2048);
  assert.equal(stats.cssBytes, 512);
  assert.equal(formatBytes(2048), "2.0 KiB");
  assert.equal(evaluateBudget("web", stats).ok, true);
  const overBudget = evaluateBudget("web", {
    ...stats,
    totalBytes: BUNDLE_BUDGETS.web.maxTotalBytes + 1,
  });
  assert.equal(overBudget.ok, false);
  assert.match(formatBundleSizeSummary("web", stats), /assets\/app\.js/);
  assert.match(
    formatBundleSizeSummary("web", { ...stats, totalBytes: BUNDLE_BUDGETS.web.maxTotalBytes + 1 }),
    /Budget exceeded/,
  );

  const timingMd = formatTimingsSummary(
    [
      {
        name: "Build web",
        conclusion: "success",
        started_at: "2026-12-14T00:00:00Z",
        completed_at: "2026-12-14T00:01:10Z",
      },
    ],
    [{ run_started_at: "2026-12-13T00:00:00Z", updated_at: "2026-12-13T00:04:00Z" }],
    "schedule",
  );
  assert.match(timingMd, /70 runner seconds/);
  assert.match(timingMd, /240s median elapsed/);
});

const run = {
  id: 42,
  head_sha: sha,
  head_branch: "main",
  path: ".github/workflows/ci.yml",
  event: "push",
  status: "completed",
  conclusion: "success",
  html_url: "run/42",
};
const gate = { name: "CI gate", conclusion: "success", head_sha: sha };
function evidence(runs, jobs, branch = "main") {
  return verifyReleaseCI(
    sha,
    (path) => {
      if (path === "actions/runs/42/jobs?filter=latest&per_page=100") return { jobs };
      assert.equal(
        path,
        `actions/workflows/ci.yml/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&per_page=10`,
      );
      return { workflow_runs: runs };
    },
    branch,
  );
}
test("release requires a matching CI run and its unique successful gate on main or release/*", () => {
  assert.equal(evidence([run], [gate]), run.html_url);
  assert.equal(evidence([{ ...run, head_branch: "release/0.2" }], [gate], "release/0.2"), run.html_url);
  assert.equal(isReleaseBranch("main"), true);
  assert.equal(isReleaseBranch("release/0.2"), true);
  assert.equal(isReleaseBranch("feat/other"), false);
  assert.throws(() => evidence([], []));
  for (const change of [
    { path: "other" },
    { head_sha: "other" },
    { event: "pull_request" },
    { head_branch: "topic" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
  ]) {
    assert.throws(() => evidence([{ ...run, ...change }], [gate]));
  }
  for (const jobs of [[], [gate, gate], [{ ...gate, head_sha: "wrong" }], [{ ...gate, conclusion: "skipped" }]])
    assert.throws(() => evidence([run], jobs));
  assert.throws(
    () =>
      requireMainCI(sha, () => {
        throw new Error("API offline");
      }),
    /API offline/,
  );
});

test("release rulesets protect main, release/* hotfix branches, and v* tags", () => {
  const releaseBranches = JSON.parse(
    readFileSync(new URL("../../.github/rulesets/release-branches.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(releaseBranches.conditions.ref_name, { include: ["refs/heads/release/*"], exclude: [] });
  const releaseTags = JSON.parse(
    readFileSync(new URL("../../.github/rulesets/release-tags.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(releaseTags.conditions.ref_name, { include: ["refs/tags/v*"], exclude: [] });
});

test("main requires an up-to-date PR, resolved reviews and the GitHub Actions gate", () => {
  const ruleset = JSON.parse(readFileSync(new URL("../../.github/rulesets/main-ci.json", import.meta.url), "utf8"));
  assert.deepEqual(ruleset.conditions.ref_name, { include: ["refs/heads/main"], exclude: [] });
  assert.deepEqual(ruleset.bypass_actors, []);
  const rules = Object.fromEntries(ruleset.rules.map((r) => [r.type, r.parameters]));
  assert.deepEqual(rules.required_status_checks.required_status_checks, [
    { context: "CI gate", integration_id: 15368 },
  ]);
  assert.equal(rules.pull_request.required_review_thread_resolution, true);
  assert.equal(rules.required_status_checks.strict_required_status_checks_policy, true);
  assert.deepEqual(Object.keys(rules).sort(), ["pull_request", "required_status_checks"]);
});

test("native jobs consume one shared mobile build and have no release credentials", () => {
  const ios = readFileSync(new URL("../../.github/workflows/ci-ios.yml", import.meta.url), "utf8");
  assert.match(ios, /boot --platform ios --headless --timeout 6m --json/);
  assert.match(
    ios,
    /timeout-minutes: 5\s+run: pnpm accept:mobile launch --platform ios --device "\$SIMULATOR_UDID" --timeout 4m/,
  );
  assert.match(
    ios,
    /boot\.json" &\s+boot_pid=\$![\s\S]*accept:mobile build .* \|\| build_status=\$\?\s+wait "\$boot_pid"/,
  );
  assert.match(ios, /echo "device=\$device" >> "\$GITHUB_OUTPUT"\s+exit "\$build_status"/);
  assert.ok(ios.includes('archs=$(xcrun lipo -archs "$app/App")'));
  assert.ok(ios.includes('[[ "$archs" == "$(uname -m)" ]]'));
  assert.match(ios, /always\(\) && steps\.prepare\.outputs\.device != ''/);
  for (const command of ["install", "launch", "shutdown"]) {
    assert.ok(ios.includes(`accept:mobile ${command} --platform ios --device "$SIMULATOR_UDID"`));
  }
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  for (const platform of ["ios", "android"]) {
    const native = readFileSync(new URL(`../../.github/workflows/ci-${platform}.yml`, import.meta.url), "utf8");
    assert.match(native, /--skip-web-build/);
    assert.match(native, /name: ci-mobile-bundle/);
    assert.ok(
      ci.includes(
        `  ${platform}:\n    needs: [plan, build]\n    if: fromJSON(needs.plan.outputs.plan).${platform}\n    uses: ./.github/workflows/ci-${platform}.yml`,
      ),
    );
  }
});

test("only main PRs split advisory work out of the required jobs", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /advisory: \$\{\{ github\.event_name == 'pull_request' && github\.base_ref == 'main' \}\}/);
  const job = (name) => ci.split(`\n  ${name}:\n`)[1].split(/\n {2}\w+:\n/)[0];
  const advisory = job("advisory");
  assert.match(advisory, /if: needs.plan.outputs.advisory == 'true'\s+name: PR advisory/);
  assert.match(advisory, /continue-on-error: true/);
  assert.match(advisory, /biome check --linter-enabled=false/);
  assert.match(advisory, /lint:deadcode --files --exports --include subpaths/);
  assert.match(advisory, /tabletAudit\s+run: \|.*accept-visual\.mjs/s);
  assert.doesNotMatch(job("gate"), /advisory/);
  const check = job("check");
  assert.match(check, /if: needs.plan.outputs.advisory != 'true'\s+run: pnpm check:ci/);
  assert.match(
    check,
    /biome lint --reporter=github \.\s+pnpm lint:arch\s+pnpm lint:deadcode --dependencies\s+pnpm check:licenses/,
  );
  assert.match(job("build"), /flags=\(--enforce-budget\)\s+if .*advisory.*== "true".*flags=\(\)/);
  assert.match(job("smoke"), /advisory != 'true' && .*tabletAudit\s+run: node scripts\/accept-visual/);
  for (const name of ["check", "build", "smoke"]) assert.doesNotMatch(job(name), /continue-on-error/);
});

test("CI, standalone Nightly, cross-platform runtime, alert, Dependabot, and CodeQL enforce hardening contracts", () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const ci = read("ci");
  assert.match(ci, /pull_request:\s+branches: \[main, "release\/\*"\]/);
  assert.match(ci, /push:\s+branches: \[main, "release\/\*"\]/);
  assert.doesNotMatch(ci, /schedule:/);
  assert.doesNotMatch(ci, /merge_group:/);
  assert.doesNotMatch(ci, /paths(-ignore)?:/);
  // Plan job must stay lightweight (no pnpm install) so downstream jobs fan out immediately.
  const planSection = ci.slice(ci.indexOf("  plan:"), ci.indexOf("  check:"));
  assert.doesNotMatch(planSection, /\.\/\.github\/actions\/setup/);
  // PR verify restores Turbo cache read-only; main and release branches write back.
  assert.match(ci, /actions\/cache\/restore@v6/);
  // Gitleaks (incremental on PRs) and ffmpeg caches plus browser smoke are wired into CI.
  assert.match(ci, /GITLEAKS_CACHE_DIR="\$HOME\/\.cache\/ramulus-ci\/gitleaks"/);
  assert.match(ci, /GITLEAKS_LOG_OPTS:/);
  assert.match(ci, /install-ffmpeg\.sh/);
  assert.match(ci, /--browser-smoke/);
  assert.match(ci, /--tablet-cdp/);
  assert.match(ci, /--multi-host/);
  assert.match(ci, /--enforce-budget/);
  assert.match(ci, /scripts\/ci\/smoke-electron\.mjs/);
  assert.match(ci, /--reporter=github-actions/);
  assert.match(ci, /uses: \.\/\.github\/workflows\/ci-platform\.yml/);
  assert.match(ci, /if: fromJSON\(needs\.plan\.outputs\.plan\)\.npmAudit/);
  assert.match(ci, /if: fromJSON\(needs\.plan\.outputs\.plan\)\.cargoAudit/);
  assert.match(ci, /PROD_H5_SMOKE/);
  assert.match(ci, /args\+=\(--prod-h5 --build\)/);
  assert.match(
    ci,
    /name: CI gate\s+needs: \[plan, check, verify, build, tests, smoke, rust, platform_windows, platform_macos, ios, android\]\s+if: always\(\)/,
  );

  const nightly = read("nightly");
  assert.match(nightly, /schedule:\s+- cron: "23 3,11,19 \* \* \*"/);
  assert.match(nightly, /- cron: "7 6,14,22 \* \* \*"/);
  assert.match(nightly, /- cron: "47 0,8,16 \* \* \*"/);
  assert.match(
    nightly,
    /Record duplicate Nightly trigger\s+if: github.event_name == 'schedule' && fromJSON\(needs.plan.outputs.plan\).mode == 'duplicate'/,
  );
  assert.match(nightly, /node scripts\/ci\/nightly-plan\.mjs/);
  assert.match(nightly, /node scripts\/ci\/audit-npm\.mjs/);
  assert.match(nightly, /node scripts\/ci\/audit-cargo\.mjs/);
  assert.match(nightly, /node scripts\/ci\/bundle-sizes\.mjs/);
  assert.match(nightly, /--prod-h5 --build --multi-host/);
  assert.match(nightly, /scripts\/bench-media-pipeline\.ts/);
  assert.match(nightly, /scripts\/ci\/smoke-electron\.mjs/);
  assert.match(nightly, /platform_macos:\s+needs: plan\s+if: fromJSON\(needs\.plan\.outputs\.plan\)\.platformMacos/);
  assert.match(nightly, /ios:\s+needs: \[plan, build\]\s+if: fromJSON\(needs\.plan\.outputs\.plan\)\.ios/);
  assert.match(nightly, /Record independent Nightly iOS verification/);
  const independentIos = read("nightly-ios");
  assert.match(independentIos, /workflows: \[Nightly\]/);
  assert.match(independentIos, /github\.event\.workflow_run\.event == 'schedule'/);
  assert.match(independentIos, /node scripts\/ci\/nightly-qualify\.mjs/);
  assert.match(independentIos, /nightly_run: \$\{\{ needs\.qualify\.outputs\.run \}\}/);
  assert.match(independentIos, /nightly_sha: \$\{\{ needs\.qualify\.outputs\.sha \}\}/);
  assert.doesNotMatch(independentIos, /secrets:|: write|environment:/);
  assert.match(read("ci-ios"), /run-id: \$\{\{ inputs\.nightly_run \}\}/);
  assert.match(nightly, /CI_WORKFLOW_FILE: nightly\.yml/);
  assert.match(nightly, /node scripts\/ci\/nightly-gate\.mjs/);
  assert.match(nightly, /Nightly audit-only marker/);
  assert.match(nightly, /mode == 'audit-only'/);
  assert.match(
    nightly,
    /name: Nightly gate\s+needs: \[plan, security, audit_only, check, verify, build, tests, smoke, rust, platform_windows, platform_macos, android, ios\]\s+if: always\(\)/,
  );
  for (const field of ["include_cross_platform", "include_ios", "INPUT_FORCE"]) assert.ok(nightly.includes(field));

  // Reusable platform workflow covers Windows and macOS native addons, migrations, and optional staging.
  const platform = read("ci-platform");
  assert.match(platform, /runs-on: windows-latest/);
  assert.match(
    platform,
    /@ramulus\/agents test src\/internal\/windows-launch\.test\.ts src\/internal\/isolation-links\.test\.ts/,
  );
  assert.match(platform, /@ramulus\/mcp-client test src\/index\.test\.ts/);
  assert.match(platform, /@ramulus\/host test src\/workspace\/windows-paths\.test\.ts/);
  assert.match(platform, /native-sync\/windows-config\.test\.ts/);
  assert.match(platform, /Windows temp directory/);
  assert.match(platform, /makes managed MinGit\|terminal OSC 7/);
  assert.match(platform, /agent-auth-vault-profiles\.test\.ts .*runs real node-pty/);
  assert.match(platform, /macos-runner:\s+if: inputs\.macos/);
  assert.match(platform, /pnpm install --frozen-lockfile --ignore-scripts/);
  assert.match(platform, /node scripts\/ci\/smoke-platform\.mjs/);
  assert.match(platform, /src\/storage\/migrations\.test\.ts/);
  assert.match(nightly, /--filter @ramulus\/web --filter @ramulus\/desktop --parallel build/);
  assert.match(nightly, /desktop-clients\.mjs stage-check/);
  assert.match(nightly, /name: regression-clients/);
  assert.equal(
    platform.match(/pattern: regression-clients\s+path: .*\/regression-clients\s+merge-multiple: true/g)?.length,
    2,
  );
  assert.equal(platform.match(/desktop-clients\.mjs prepare-check/g)?.length, 2);

  // Rust CI enforces fmt, clippy, and auto-discovered nextest coverage across all 15 workspace crates on Linux/macOS/Windows.
  const rust = read("ci-rust");
  assert.doesNotMatch(rust, /continue-on-error:\s*true/);
  assert.match(rust, /cargo fmt --manifest-path native\/computer\/Cargo\.toml --all -- --check/);
  assert.match(
    rust,
    /cargo clippy --locked --manifest-path native\/computer\/Cargo\.toml -p ramulus-computer --all-targets -- -D warnings/,
  );
  assert.match(rust, /taiki-e\/install-action@v2/);
  assert.match(rust, /node scripts\/computer-test\.mjs --ci --locked --runner nextest --profile ci/);
  assert.match(rust, /rust-macos:/);
  assert.match(rust, /rust-windows:/);

  // Nightly alert tracks completed Nightly and Nightly Build runs, and checks out only trusted main.
  const alert = read("ci-nightly-alert");
  assert.match(alert, /workflows: \["Nightly", "Nightly Build"\]/);
  assert.match(alert, /- cron: "53 4,12,20 \* \* \*"/);
  assert.match(alert, /concurrency:\s+group: nightly-ci-alert\s+queue: max/);
  assert.match(alert, /actions: write/);
  assert.match(
    alert,
    /github\.repository == 'ramulus-ai\/ramulus' &&[\s\S]*github\.event_name == 'schedule' \|\| github\.event\.workflow_run\.head_branch == 'main'/,
  );
  assert.match(alert, /ref: main/);
  assert.match(alert, /node scripts\/ci\/nightly-alert\.mjs/);
  const alertScript = readFileSync(new URL("./nightly-alert.mjs", import.meta.url), "utf8");
  assert.match(alertScript, /Runner capacity \/ unacquired jobs/);
  assert.match(alertScript, /rerun-failed-jobs/);
  assert.match(alertScript, /MAX_AUTOMATIC_RECOVERY_ATTEMPTS = 3/);
  const nightlyBuild = read("nightly-build");
  assert.match(nightlyBuild, /id: mode\s+if: steps.check.outputs.eligible == 'true'/);
  assert.match(nightlyBuild, /retention:[\s\S]*needs.qualify.outputs.eligible == 'true'/);
  assert.match(
    nightlyBuild,
    /run-name: Nightly Build regression \$\{\{ inputs\.regression_id \|\| github\.event\.workflow_run\.id \}\}\.\$\{\{ inputs\.attempt \|\| github\.event\.workflow_run\.run_attempt \}\}/,
  );

  // Supply-chain governance: Dependabot (npm, cargo, github-actions with cooldown) + weekly CodeQL.
  const dependabot = readFileSync(new URL("../../.github/dependabot.yml", import.meta.url), "utf8");
  assert.match(dependabot, /package-ecosystem: "github-actions"/);
  assert.match(dependabot, /package-ecosystem: "npm"/);
  assert.match(dependabot, /package-ecosystem: "cargo"/);
  assert.match(dependabot, /default-days: 7/);
  const codeql = read("codeql");
  assert.match(codeql, /github\.repository == 'ramulus-ai\/ramulus'/);
  assert.match(codeql, /languages: javascript-typescript/);
  assert.match(codeql, /config-file: \.\/\.github\/codeql\/codeql-config\.yml/);
  const codeqlConfig = readFileSync(new URL("../../.github/codeql/codeql-config.yml", import.meta.url), "utf8");
  assert.match(codeqlConfig, /uses: security-extended/);
  assert.match(codeqlConfig, /paths-ignore:/);
  assert.match(codeqlConfig, /query-filters:/);

  assert.equal(existsSync(new URL("../../.github/workflows/branch.yml", import.meta.url)), false);
  // Release and mobile workflows verify CI gate before signed distribution.
  assert.match(read("release"), /node scripts\/release-candidate\.mjs/);
  assert.match(read("release-mobile"), /node scripts\/ci\/release\.mjs/);
});
