import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chooseMacosRunner } from "./macos-runner.mjs";
import { plan } from "./plan.mjs";

const now = Date.parse("2026-01-01T12:00:00Z");
const recent = new Date(now - 10 * 60_000).toISOString();
const old = new Date(now - 61 * 60_000).toISOString();
const repository = "owner/repo";
const run = {
  id: 7,
  head_repository: { full_name: repository },
  path: ".github/workflows/ci.yml",
  conclusion: "failure",
  updated_at: recent,
};
const cancelled = {
  id: 41,
  labels: ["macos-15"],
  status: "completed",
  conclusion: "cancelled",
  completed_at: recent,
  runner_id: 0,
  runner_name: "",
  steps: [],
};

function select(jobs, runs = [run], branch) {
  const api = (path) => {
    if (path === "runs?status=failure&per_page=10") return { workflow_runs: runs };
    assert.equal(path, "runs/7/jobs?per_page=100");
    return { jobs };
  };
  return chooseMacosRunner(api, { repository, branch, runId: "9", attempt: 1, now }).runner;
}

test("an unassigned macOS job selects the other standard pool for the next run", () => {
  assert.equal(select([cancelled]), "macos-15-intel");
  assert.equal(select([cancelled], [{ ...run, path: ".github/workflows/nightly.yml" }]), "macos-15-intel");
  assert.equal(select([cancelled], [{ ...run, path: ".github/workflows/nightly-ios.yml" }]), "macos-15-intel");
  const intel = { ...cancelled, labels: ["macos-15-intel"], completed_at: new Date(now).toISOString() };
  assert.equal(select([cancelled, intel]), "macos-15");
});

test("flexible checks see recent unassigned runners in Nightly Build and trusted release workflows", () => {
  const build = { ...run, path: ".github/workflows/nightly-build.yml", head_branch: "main", event: "workflow_run" };
  const job = { ...cancelled, name: "package / Desktop (mac-arm64)" };
  assert.equal(select([job], [build]), "macos-15-intel");
  assert.equal(select([job], [{ ...build, head_branch: "topic" }]), "macos-15");
  assert.equal(select([{ ...job, runner_id: 123 }], [build]), "macos-15");
  assert.equal(select([job], [{ ...build, conclusion: "cancelled" }]), "macos-15");
  for (const name of ["release", "release-mobile"]) {
    const release = { ...build, path: `.github/workflows/${name}.yml`, event: "workflow_dispatch" };
    assert.equal(select([job], [release]), "macos-15-intel");
    assert.equal(select([job], [{ ...release, head_branch: "release/0.1" }]), "macos-15-intel");
    assert.equal(select([job], [{ ...release, head_branch: "topic" }]), "macos-15");
    assert.equal(select([job], [{ ...release, event: "pull_request" }]), "macos-15");
    assert.equal(select([job], [{ ...release, head_repository: { full_name: "fork/repo" } }]), "macos-15");
  }
});

test("Nightly splits runtime and Rust, routes iOS around sustained queues and honors capacity failures", () => {
  const queued = { status: "queued", labels: ["macos-15"], created_at: recent };
  const intel = { ...queued, labels: ["macos-15-intel"] };
  const choose = (nightlyJob, jobs = [], failures = []) => {
    const api = (path) => {
      if (path === "runs/9/jobs?per_page=100") return { jobs };
      if (path === "runs?status=failure&per_page=10") return { workflow_runs: [run] };
      assert.equal(path, "runs/7/jobs?per_page=100");
      return { jobs: failures };
    };
    return chooseMacosRunner(api, { repository, runId: "9", attempt: 1, nightlyJob, now }).runner;
  };
  assert.equal(choose("runtime"), "macos-15-intel");
  assert.equal(choose("runtime", [], [{ ...cancelled, labels: intel.labels }]), "macos-15");
  assert.equal(choose("ios", [queued]), "macos-15-intel");
  assert.equal(choose("ios", [intel], [cancelled]), "macos-15");
  assert.equal(choose("ios", [queued, intel]), "macos-15");
  assert.equal(choose("ios", [{ ...queued, created_at: new Date(now - 59000).toISOString() }]), "macos-15");
  assert.equal(choose("ios", [{ ...queued, runner_id: 32 }]), "macos-15");
  assert.equal(choose("ios", [{ ...queued, labels: ["self-hosted", "macos-15"] }]), "macos-15");
});

test("unrelated test failures do not hide an unassigned job on the same page", () => {
  const runs = [1, 2, 3, 4].map((id) => ({ ...run, id, updated_at: new Date(now - id * 1000).toISOString() }));
  const api = (path) => {
    if (path === "runs?status=failure&per_page=10") return { workflow_runs: [...runs, run] };
    return { jobs: path === "runs/7/jobs?per_page=100" ? [cancelled] : [{ ...cancelled, conclusion: "failure" }] };
  };
  assert.equal(chooseMacosRunner(api, { repository, runId: "9", attempt: 1, now }).runner, "macos-15-intel");
});

test("a follow-up push keeps two hours of history only for the same branch", () => {
  const runs = [{ ...run, head_branch: "topic", updated_at: old }];
  const missed = { ...cancelled, completed_at: old };
  assert.equal(select([missed], runs, "topic"), "macos-15-intel");
  assert.equal(select([missed], runs, "other"), "macos-15");
  const expired = new Date(now - 121 * 60_000).toISOString();
  assert.equal(select([{ ...missed, completed_at: expired }], runs, "topic"), "macos-15");
});

test("ignore completed tests, assigned jobs, unrelated pools, superseded runs and stale history", () => {
  for (const change of [
    { conclusion: "success" },
    { conclusion: "failure" },
    { status: "in_progress" },
    { runner_id: 1234 },
    { runner_name: "GitHub Actions" },
    { steps: [{ name: "Checkout" }] },
    { steps: null },
    { labels: ["ubuntu-24.04"] },
    { labels: ["self-hosted", "macos-15"] },
    { completed_at: old },
  ]) {
    assert.equal(select([{ ...cancelled, ...change }]), "macos-15");
  }
  for (const change of [
    { id: 9 },
    { head_repository: { full_name: "fork/repo" } },
    { conclusion: "cancelled" },
    { updated_at: old },
    { path: ".github/workflows/release.yml" },
  ]) {
    assert.equal(select([cancelled], [{ ...run, ...change }]), "macos-15");
  }
  assert.equal(select([], []), "macos-15");
  assert.equal(select([{ ...cancelled, labels: ["macos-15-intel"] }]), "macos-15");
});

test("rerunning the selector reads only the previous attempt, even after the lookback expires", () => {
  const paths = [];
  const api = (path) => {
    paths.push(path);
    return path.includes("jobs") ? { jobs: [{ ...cancelled, completed_at: old }] } : run;
  };
  const choice = chooseMacosRunner(api, { repository, runId: "7", attempt: 3, now });
  assert.equal(choice.runner, "macos-15-intel");
  assert.deepEqual(paths, ["runs/7/attempts/2", "runs/7/attempts/2/jobs?per_page=100"]);
});

test("all macOS checks retain a single required hosted job unless explicitly routed by a manual dispatch", () => {
  const workflow = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  for (const [name, target] of [
    ["ci-rust", "rust"],
    ["ci-platform", "runtime"],
    ["ci-ios", "ios"],
  ]) {
    const source = workflow(name);
    assert.match(source, /uses: \.\/\.github\/workflows\/ci-macos-runner\.yml/);
    const selection = source.match(/needs: macos-runner\s+name: [^\n]+\s+runs-on: >-\s+(.+?\}\})/s);
    assert.equal(
      selection?.[1].replace(/\s+/g, " "),
      [
        `\${{ github.event_name == 'workflow_dispatch' && github.run_attempt == 1 && github.ref_protected && inputs.maintainer_mac &&`,
        `format('ramulus-mac-{0}-${target}', github.run_id) ||`,
        "needs.macos-runner.outputs.intel == 'true' && 'macos-15-intel' || 'macos-15' }}",
      ].join(" "),
    );
    assert.match(source, /maintainer_mac:\s+type: boolean\s+default: false/);
    assert.doesNotMatch(source, /continue-on-error: true|permissions: write-all|: write\s/);
  }
  assert.match(
    workflow("ci-rust"),
    /rust-macos:[\s\S]*?timeout-minutes: \$\{\{ \(inputs\.maintainer_mac \|\| needs\.macos-runner\.outputs\.intel == 'true'\) && 45 \|\| 25 \}\}/,
  );
  const selector = workflow("ci-macos-runner");
  assert.match(selector, /NIGHTLY_JOB: \$\{\{ inputs.nightly_job \}\}/);
  assert.match(workflow("ci-platform"), /github.workflow == 'Nightly' && 'runtime'/);
  assert.match(workflow("ci-ios"), /github.workflow == 'Nightly' && 'ios'/);
  assert.match(selector, /runs-on: ubuntu-24.04/);
  assert.match(selector, /actions: read/);
  assert.doesNotMatch(selector, /self-hosted|: write\s|secrets\./);
  for (const file of [
    ".github/workflows/ci-macos-runner.yml",
    "scripts/ci/macos-runner.mjs",
    "scripts/ci/maintainer-mac.mjs",
    "scripts/ci/run-maintainer-mac.sh",
  ]) {
    const scope = plan("pull_request", { files: [file], commit: "a".repeat(40) });
    assert.ok(scope.rust && scope.rustMacos && scope.platformMacos && scope.ios);
    assert.ok(!scope.android && !scope.rustWindows && !scope.platformWindows);
  }
});
