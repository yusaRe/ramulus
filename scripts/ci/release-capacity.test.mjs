import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { canAutomaticallyRetryNightlyBuild } from "./nightly-alert.mjs";
import { NIGHTLY_REPOSITORY as repo } from "./nightly-qualify.mjs";
import { releaseCapacityRecovery } from "./release-capacity.mjs";

const sha = "a".repeat(40);
const source = { full_name: repo };
const run = {
  id: 10,
  run_attempt: 1,
  workflow_id: 21,
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  repository: source,
  head_repository: source,
  head_branch: "main",
  head_sha: sha,
  status: "completed",
  conclusion: "failure",
};
const preflight = {
  name: "Validate release revision, version, and signing plan",
  status: "completed",
  conclusion: "success",
};
const assembly = {
  name: "Assemble release set, attest provenance, and prepare Draft Release",
  status: "completed",
  conclusion: "skipped",
};
const miss = {
  id: 50,
  run_id: 10,
  run_attempt: 1,
  head_sha: sha,
  name: "package / Host (darwin-arm64)",
  status: "completed",
  conclusion: "cancelled",
  runner_id: 0,
  runner_name: "",
  labels: ["macos-15"],
  steps: [],
};
const annotation = {
  annotation_level: "failure",
  message: "The job was not acquired by Runner of type hosted even after multiple attempts",
};
function recover({
  change = {},
  latest = {},
  newest = run.id,
  jobs = [preflight, miss, assembly],
  annotations = [annotation],
  workflow = {},
  attempt = 1,
} = {}) {
  const requested = [];
  const current = { ...run, run_attempt: attempt, ...change };
  const api = (path) => {
    if (path === `actions/runs/10/attempts/${attempt}`) return current;
    if (path === `actions/runs/10/attempts/${attempt}/jobs?per_page=100&page=1`) return { jobs };
    if (path === "actions/runs/10") return { ...current, ...latest };
    if (path === `actions/workflows/${current.path.split("/").at(-1)}`)
      return { id: 21, path: current.path, state: "active", ...workflow };
    if (
      path ===
      "actions/workflows/21/runs?event=workflow_dispatch&branch=" +
        encodeURIComponent(current.head_branch) +
        "&per_page=1"
    )
      return { workflow_runs: [{ id: newest }] };
    if (/^check-runs\/(50|51)\/annotations$/.test(path)) return annotations;
    assert.fail(path);
  };
  releaseCapacityRecovery({ api, repo, runId: 10, attempt, rerunFailedJobs: (id) => requested.push(id) });
  return requested;
}

test("one request covers both never-started Mac jobs from the same Release attempt", () => {
  const desktop = { ...miss, id: 51, name: "package / Desktop (mac-arm64)" };
  assert.deepEqual(recover({ jobs: [preflight, miss, desktop, assembly] }), [10]);
  assert.deepEqual(
    recover({
      change: { head_branch: "release/0.1.x" },
      jobs: [preflight, { ...miss, name: "package / Desktop (mac-x64)", labels: ["macos-15-intel"] }, assembly],
    }),
    [10],
  );
  assert.deepEqual(recover({ attempt: 3, jobs: [preflight, { ...miss, run_attempt: 3 }, assembly] }), [10]);
  assert.deepEqual(recover({ attempt: 4 }), []);
});

test("never replay a user cancellation, a different attempt, or an executed job", () => {
  for (const patch of [
    { runner_id: 1 },
    { runner_name: "runner" },
    { runner_id: undefined },
    { steps: null },
    { steps: [{ name: "Set up job" }] },
    { labels: ["self-hosted"] },
    { labels: ["macos-15-intel"] },
    { labels: ["macos-15", "other"] },
    { status: "queued" },
    { name: "testflight" },
    { name: "Distribute Nightly" },
    { conclusion: "failure" },
    { run_attempt: 2 },
    { run_id: 11 },
    { head_sha: "b".repeat(40) },
  ])
    assert.deepEqual(recover({ jobs: [preflight, { ...miss, ...patch }, assembly] }), []);
  for (const annotations of [
    [],
    null,
    [{ ...annotation, annotation_level: "notice" }],
    [{ ...annotation, message: "Cancelled by user" }],
  ])
    assert.deepEqual(recover({ annotations }), []);
  for (const jobs of [
    [miss, assembly],
    [preflight, miss],
    [preflight, miss, miss, assembly],
    [preflight, miss, { ...assembly, conclusion: "success" }],
    [preflight, miss, assembly, { ...miss, name: "package / Desktop (mac-arm64)", conclusion: "failure" }],
  ])
    assert.deepEqual(recover({ jobs }), []);
});

test("recovery stops after a newer request or any trust or workflow identity mismatch", () => {
  for (const change of [
    { head_branch: "feature" },
    { head_repository: { full_name: "fork/repo" } },
    { repository: null },
    { event: "pull_request" },
    { status: "queued" },
    { conclusion: "cancelled" },
    { id: 15 },
    { run_attempt: 2 },
    { path: ".github/workflows/post-release.yml" },
  ])
    assert.deepEqual(recover({ change }), []);
  for (const latest of [
    { run_attempt: 2 },
    { status: "in_progress" },
    { conclusion: "success" },
    { head_sha: "0".repeat(40) },
  ])
    assert.deepEqual(recover({ latest }), []);
  assert.deepEqual(recover({ newest: 11 }), []);
  assert.throws(() => recover({ workflow: { id: 32 } }), /identity/);
  assert.throws(() => recover({ workflow: { state: "disabled_manually" } }), /identity/);
});

test("mobile build-only requests need an explicit receipt and cannot retry store or draft jobs", () => {
  const change = { path: ".github/workflows/release-mobile.yml" };
  const web = {
    ...preflight,
    name: "Build & Verify @ramulus/mobile Web Bundle",
    steps: [{ name: "Allow build-only capacity recovery", conclusion: "success" }],
  };
  const ios = { ...miss, name: "Build iOS (Simulator / Signed Archive)" };
  assert.deepEqual(recover({ change, jobs: [web, ios] }), [10]);
  assert.deepEqual(recover({ change, jobs: [{ ...web, steps: [] }, ios] }), []);
  assert.deepEqual(
    recover({ change, jobs: [web, ios, { ...assembly, name: "testflight", conclusion: "success" }] }),
    [],
  );
  assert.deepEqual(
    recover({ change, jobs: [web, { ...miss, name: "Attach Signed Mobile Assets to Draft Release" }] }),
    [],
  );
});

test("Nightly accepts a confirmed capacity miss only for the current qualified regression", () => {
  const options = {
    run: { ...run, event: "workflow_run" },
    jobs: [miss],
    mainSha: sha,
    qualification: { eligible: true, sha, regression_id: "23", attempt: 1, run: { event: "schedule" } },
    api: () => [annotation],
  };
  assert.equal(canAutomaticallyRetryNightlyBuild(options), true);
  for (const delta of [
    { api: () => [] },
    { mainSha: `${"a".repeat(39)}b` },
    { jobs: [{ ...miss, steps: [{}] }] },
    { jobs: [miss, { ...miss, conclusion: "failure" }] },
    { run: { ...options.run, run_attempt: 3 } },
    { run: { ...options.run, conclusion: "cancelled" } },
    { jobs: [miss, { name: `Distribute Nightly 23.1 ${sha}`, status: "completed", conclusion: "success" }] },
  ])
    assert.equal(canAutomaticallyRetryNightlyBuild({ ...options, ...delta }), false);
});

test("only trusted workflow completions can request failed jobs without signing or publishing permissions", () => {
  const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
  const load = (file) => parse(readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), "utf8"));
  const recovery = load("release-recovery");
  assert.deepEqual(recovery.on.workflow_run.workflows, ["Release", "Release Mobile"]);
  assert.deepEqual(recovery.permissions, { actions: "write", checks: "read", contents: "read" });
  assert.equal(recovery.jobs.recover.steps[0].with.ref, "main");
  assert.equal(recovery.jobs.recover.steps.at(-1).run, "node scripts/ci/release-capacity.mjs");
  assert.equal(load("ci-nightly-alert").permissions.checks, "read");
  const mobile = load("release-mobile").jobs["web-bundle"].steps.find(
    (step) => step.name === "Allow build-only capacity recovery",
  );
  assert.match(mobile.if, /!inputs.upload_testflight && !inputs.attach_to_draft/);
});
