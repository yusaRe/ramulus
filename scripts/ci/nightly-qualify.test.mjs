import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canAutomaticallyRetryNightlyBuild,
  decideNightlyAlert,
  MAX_AUTOMATIC_RECOVERY_ATTEMPTS,
  retryableRegression,
  runNightlyAlert,
  syncNightlyIssue,
} from "./nightly-alert.mjs";
import { yieldToDesktop, yieldToRelease } from "./nightly-capacity.mjs";
import { verifyNightlyGate } from "./nightly-gate.mjs";
import { confirmScheduledOwner, formatNightlyPlanSummary, scheduledOwner, selectNightlyPlan } from "./nightly-plan.mjs";
import {
  buildAttemptEvidence,
  findLastSuccessfulNightlySha,
  formatQualificationOutputs,
  manualVerificationJobName,
  NIGHTLY_AUDIT_ONLY_JOB_NAME,
  NIGHTLY_EVIDENCE_MAX_AGE_MS,
  qualifyNightlyRegression,
  validateFullNightlyJobs,
} from "./nightly-qualify.mjs";
import { buildNightlyStatusReport, collectNightlyStatus, nightlyDeadlineStatus } from "./nightly-status.mjs";

const repo = "ramulus-ai/ramulus";
const sha = "a".repeat(40);
const regressionId = 1234;
const attempt = 2;
const now = Date.parse("2026-12-20T00:00:00Z");
const workflow = { id: 11, path: ".github/workflows/nightly.yml" };
const buildWorkflow = { id: 22, path: ".github/workflows/nightly-build.yml" };

test("automatic packaging sees both queued and running releases, including the native Host and iOS jobs", async () => {
  const full = { id: 4, head_branch: "main", display_title: "Release · full · stable · v1.2.3" };
  const queued = { status: "queued", runner_id: 0, labels: ["macos-15-intel"] };
  async function elapsed(runs, jobs, workflow = "release.yml", status = "in_progress") {
    let time = 0;
    const api = (path) => {
      if (path === `actions/workflows/${workflow}/runs?status=${status}&per_page=20`) return { workflow_runs: runs };
      if (path.startsWith("actions/workflows/")) return { workflow_runs: [] };
      if (path.startsWith("actions/runs/4/jobs?")) return { jobs: jobs(time) };
      throw new Error("unexpected endpoint");
    };
    await yieldToRelease(
      api,
      (ms) => (time += ms),
      () => time,
    );
    return time;
  }
  assert.equal(await elapsed([], () => [queued]), 0);
  assert.equal(await elapsed([{ ...full, display_title: "Release · rehearsal · stable" }], () => [queued]), 0);
  assert.equal(await elapsed([{ ...full, head_branch: "topic" }], () => [queued]), 0);
  assert.equal(await elapsed([full], () => [{ ...queued, labels: ["ubuntu-24.04"] }]), 0);
  assert.equal(await elapsed([full], () => [{ ...queued, status: "in_progress" }]), 0);
  const assignedNextPoll = (time) => [{ ...queued, runner_id: time ? 12 : 0 }];
  assert.equal(await elapsed([full], assignedNextPoll), 20_000);
  assert.equal(await elapsed([full], assignedNextPoll, "release.yml", "queued"), 20_000);
  assert.equal(await elapsed([{ ...full, display_title: "Release · host-npm · stable" }], assignedNextPoll), 20_000);
  assert.equal(
    await elapsed([{ ...full, display_title: "Release Mobile" }], assignedNextPoll, "release-mobile.yml", "queued"),
    20_000,
  );
  assert.equal(await elapsed([{ ...full, head_branch: "release/1.2" }], () => [queued]), 120_000);
  await yieldToRelease(() => {
    throw new Error("API unavailable");
  });
});

test("the independent Simulator gives the exact Desktop matrix a bounded head start", async () => {
  const run = { id: 8, status: "queued", display_title: "Nightly Build regression 1234.2" };
  const desktop = { name: "package / Desktop (mac-arm64)", status: "queued", runner_id: 0 };
  async function elapsed(history, jobs) {
    let time = 0;
    const reads = [];
    const api = (path) => {
      reads.push(path);
      if (path === "actions/workflows/nightly-build.yml/runs?event=workflow_run&branch=main&per_page=20")
        return { workflow_runs: history(time) };
      if (path === "actions/runs/8/jobs?per_page=100") return { jobs: jobs(time) };
      throw new Error("unexpected request");
    };
    await yieldToDesktop(
      api,
      regressionId,
      attempt,
      (ms) => (time += ms),
      () => time,
    );
    assert.ok(reads.every((p) => p.includes("nightly-build.yml") || p.includes("/8/jobs")));
    return time;
  }
  const earlier = { ...run, id: 7, display_title: "Nightly Build regression 1234.1" };
  assert.equal(
    await elapsed(
      (time) => (time ? [earlier, run] : [earlier]),
      (time) =>
        time < 40_000
          ? [{ ...desktop, name: "package / Host (darwin-arm64)", runner_id: 12 }]
          : [{ ...desktop, runner_id: time >= 60_000 ? 13 : 0 }],
    ),
    60_000,
  );
  assert.equal(
    await elapsed(
      () => [run],
      () => [desktop],
    ),
    240_000,
  );
  assert.equal(
    await elapsed(
      () => [earlier],
      () => [],
    ),
    240_000,
  );
  assert.equal(
    await elapsed(
      () => [run],
      () => [{ ...desktop, status: "completed" }],
    ),
    0,
  );
  assert.equal(
    await elapsed(
      () => [{ ...run, status: "completed" }],
      () => [],
    ),
    0,
  );
  assert.equal(
    await elapsed(
      () => {
        throw Error("unavailable");
      },
      () => [],
    ),
    0,
  );
});

function passingJobs() {
  const names = [
    "Select Nightly scope",
    "Dependency security audits",
    "Policy, lint and release contracts",
    "Cold typecheck and test",
    "Build desktop",
    "Build web",
    "Build mobile",
    ...[1, 2, 3].map((shard) => `Test host (${shard}/3)`),
    ...[1, 2, 3, 4].map((shard) => `Test workbench-ui (${shard}/4)`),
    "Full Host, Prod-H5, tablet, multi-Host and media bench",
    "rust / Linux licenses, format, clippy, and tests",
    "rust / Windows compile, clippy, and crate tests",
    "rust / macOS compile, clippy, and crate tests",
    "rust / macos-runner / Select macOS runner",
    "platform_windows / Windows runtime & migrations",
    "platform_windows / macos-runner",
    "platform_windows / macOS runtime & migrations",
    "android / Android debug APK",
    "platform_macos / macos-runner / Select macOS runner",
    "platform_macos / Windows runtime & migrations",
    "platform_macos / macOS runtime & migrations",
    "ios / macos-runner / Select macOS runner",
    "ios / iOS Simulator launch",
    "Nightly gate",
    NIGHTLY_AUDIT_ONLY_JOB_NAME,
  ];
  const skipped = new Set([
    "platform_windows / macos-runner",
    "platform_windows / macOS runtime & migrations",
    "platform_macos / Windows runtime & migrations",
    NIGHTLY_AUDIT_ONLY_JOB_NAME,
  ]);
  return names.map((name, index) => ({
    id: index + 1,
    name,
    status: "completed",
    conclusion: skipped.has(name) ? "skipped" : "success",
  }));
}

function makeRun(overrides = {}) {
  return {
    id: regressionId,
    run_attempt: attempt,
    workflow_id: workflow.id,
    path: workflow.path,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    head_branch: "main",
    head_sha: sha,
    event: "schedule",
    status: "completed",
    conclusion: "success",
    created_at: new Date(now - 60 * 60_000).toISOString(),
    run_started_at: new Date(now - 55 * 60_000).toISOString(),
    updated_at: new Date(now - 5 * 60_000).toISOString(),
    html_url: "https://github.com/ramulus-ai/ramulus/actions/runs/1234",
    ...overrides,
  };
}

function qualifyingApi({ run = makeRun(), jobs = passingJobs(), buildRuns = [], buildJobs = new Map() } = {}) {
  return (path) => {
    if (path === "actions/workflows/nightly.yml") return workflow;
    if (path === "actions/workflows/nightly-build.yml") return buildWorkflow;
    if (path === `actions/runs/${regressionId}/attempts/${attempt}` || /^actions\/runs\/\d+\/attempts\/\d+$/.test(path))
      return run;
    if (path === `actions/runs/${regressionId}` || /^actions\/runs\/\d+$/.test(path)) return run;
    if (path.startsWith(`actions/runs/${regressionId}/attempts/${attempt}/jobs?`)) return { jobs };
    if (path === `compare/${sha}...main`) {
      return { status: "ahead", base_commit: { sha }, merge_base_commit: { sha } };
    }
    if (path.startsWith("actions/workflows/11/runs?")) return { workflow_runs: [run] };
    if (path.startsWith("actions/workflows/22/runs?")) return { workflow_runs: buildRuns };
    const buildMatch = path.match(/^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
    if (buildMatch) return { jobs: buildJobs.get(`${buildMatch[1]}.${buildMatch[2]}`) ?? [] };
    throw new Error(`Unexpected API request: ${path}`);
  };
}

test("the first actual scheduled run owns the window even on delay, rerun or simultaneous creation", () => {
  const current = makeRun();
  const owner = (runs, total_count = runs.length, run = current) =>
    scheduledOwner(
      (path) => {
        if (path === "actions/runs/1234") return run;
        assert.equal(
          decodeURIComponent(path),
          "actions/workflows/11/runs?event=schedule&branch=main&created=2026-12-19T19:23:00Z..2026-12-20T03:22:59Z&per_page=100",
        );
        return { workflow_runs: runs, total_count };
      },
      regressionId,
      sha,
    );
  const earlier = makeRun({ id: 987, created_at: "2026-12-19T19:23:00Z", head_sha: "b".repeat(40) });
  const later = makeRun({ id: 2345, created_at: "2026-12-20T03:22:59Z" });
  assert.equal(owner([later, current]), current.id);
  assert.equal(owner([current, { ...current, id: 900 }]), 900);
  for (const state of [
    { status: "queued", conclusion: null },
    { status: "in_progress", conclusion: null },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { run_attempt: 4 },
  ]) {
    assert.equal(owner([later, current, { ...earlier, ...state }]), earlier.id);
  }
  assert.throws(() => owner([current], 2), /Incomplete/);
  assert.throws(() => owner([earlier]), /Incomplete/);
  assert.throws(() => owner([current, current]), /Incomplete/);
  for (const change of [
    { event: "workflow_dispatch" },
    { head_branch: "release/foo" },
    { workflow_id: 12 },
    { head_repository: null },
    { created_at: "2026-12-20T03:23:00Z" },
    { created_at: "unknown" },
    { path: buildWorkflow.path },
  ])
    assert.throws(() => owner([current, { ...earlier, ...change }]), /Incomplete/);
  assert.throws(() => owner([current], 1, { ...current, head_sha: "b".repeat(40) }), /mismatch/);
});

test("bounded reads wait for the current schedule to appear and stop on persistent gaps", async () => {
  const delays = [];
  const pause = (ms) => delays.push(ms);
  const api = (path) => {
    if (path === "actions/runs/1234") return makeRun();
    if (!delays.length) throw Error("transient read failure");
    const runs = delays.length === 2 ? [makeRun(), makeRun({ id: 1233 })] : [];
    return { total_count: runs.length, workflow_runs: runs };
  };
  assert.equal(await confirmScheduledOwner(api, regressionId, sha, pause), 1233);
  assert.deepEqual(delays, [5000, 15000]);
  const failedDelays = [];
  await assert.rejects(
    confirmScheduledOwner(
      () => {
        throw Error("offline");
      },
      regressionId,
      sha,
      (ms) => failedDelays.push(ms),
    ),
    /offline/,
  );
  assert.deepEqual(failedDelays, [5000, 15000]);
});

test("a duplicate selects no checks and the gate rejects manual or partially executed duplicates", () => {
  const plan = selectNightlyPlan({ event: "schedule", headSha: sha, owner: 1234 });
  assert.equal(plan.mode, "duplicate");
  assert.match(formatNightlyPlanSummary(plan), /1234/);
  const results = Object.fromEntries(
    "security audit_only check verify build tests smoke rust platform_windows platform_macos android ios"
      .split(" ")
      .map((name) => [name, "skipped"]),
  );
  results.plan = "success";
  verifyNightlyGate(plan, results);
  assert.throws(() => verifyNightlyGate({ ...plan, owner: null }, results));
  assert.throws(() => verifyNightlyGate({ ...plan, event: "workflow_dispatch" }, results));
  assert.throws(() => verifyNightlyGate(plan, { ...results, build: "success" }));
  assert.throws(() => verifyNightlyGate({ ...plan, security: true }, { ...results, security: "success" }));
  assert.equal(selectNightlyPlan({ event: "workflow_dispatch", headSha: sha, owner: 1234 }).mode, "full");
});

test("only a marked duplicate is ignored by automatic qualification and alerts, never promoted or counted as recovery", () => {
  const jobs = [
    { name: "Select Nightly scope", status: "completed", conclusion: "success" },
    { name: "Dependency security audits", status: "completed", conclusion: "skipped" },
    {
      name: "Nightly gate",
      status: "completed",
      conclusion: "success",
      steps: [{ name: "Record duplicate Nightly trigger", conclusion: "success" }],
    },
  ];
  const build = makeRun({
    id: 5555,
    event: "workflow_run",
    workflow_id: 22,
    path: buildWorkflow.path,
    display_title: "Nightly Build regression 1234.2",
  });
  const base = qualifyingApi({
    jobs,
    buildJobs: new Map([["5555.2", [{ name: "qualify", status: "completed", conclusion: "success" }]]]),
  });
  const api = (path) => (/^actions\/runs\/5555(\/attempts\/2)?$/.test(path) ? build : base(path));
  const qualify = (event) =>
    qualifyNightlyRegression({
      api,
      repository: repo,
      ref: "refs/heads/main",
      event,
      runId: regressionId,
      attempt,
      now,
    });
  for (const event of ["workflow_run", "workflow_dispatch"]) {
    assert.equal(qualify(event).eligible, false);
    assert.equal(qualify(event).reason, "duplicate_schedule");
  }
  const unexpected = () => assert.fail("duplicate cannot retry or change an issue");
  for (const id of [regressionId, build.id]) {
    assert.match(
      runNightlyAlert({
        repo,
        api,
        now,
        currentRunId: id,
        currentAttempt: attempt,
        recordFailure: unexpected,
        recordRecovery: unexpected,
        rerunFailedJobs: unexpected,
      }),
      /duplicate-schedule/,
    );
  }
  jobs[1].conclusion = "success";
  assert.equal(qualify("workflow_run").reason, "full_job_list_incomplete");
  jobs[1].conclusion = "skipped";
  jobs[2].steps = [];
  assert.equal(qualify("workflow_run").reason, "full_job_list_incomplete");
});

test("a later no-op cannot mask a failed or unfinished owner at the deadline", () => {
  const owner = makeRun({ conclusion: "failure" });
  const second = makeRun({ id: 5555, created_at: "2026-12-20T01:00:00Z" });
  const history = {
    nightlyRuns: [second, owner],
    nightlyJobsByRun: new Map(),
    buildRunEvidence: { available: true, runs: [] },
  };
  const deadline = Date.parse("2026-12-20T04:53:00Z");
  assert.equal(nightlyDeadlineStatus(history, deadline).reason, "regression failed");
  owner.status = "in_progress";
  owner.conclusion = null;
  assert.equal(nightlyDeadlineStatus(history, deadline).state, "missed");
});

test("automatic retries are bounded to the same current source and never replay a successful distribution", () => {
  const run = { status: "completed", conclusion: "failure", run_attempt: 1, event: "workflow_run" };
  const qualification = {
    eligible: true,
    regression_id: String(regressionId),
    attempt,
    sha,
    run: { event: "schedule" },
  };
  const packageFailure = [
    {
      name: "package / Desktop (linux-x64)",
      status: "completed",
      conclusion: "failure",
      steps: [{ name: "Prepare Desktop bundle resources", conclusion: "failure" }],
    },
  ];
  for (const name of [
    "Build installers with electron-builder",
    "Verify release signatures",
    "Stage immutable files, read back and switch atomically",
    "unknown",
  ]) {
    assert.equal(
      canAutomaticallyRetryNightlyBuild({
        run,
        jobs: [{ ...packageFailure[0], steps: [{ name, conclusion: "failure" }] }],
        qualification,
        mainSha: sha,
      }),
      false,
    );
  }
  for (const change of [{ conclusion: "cancelled" }, { event: "workflow_dispatch" }, { run_attempt: 0 }])
    assert.equal(
      canAutomaticallyRetryNightlyBuild({
        run: { ...run, ...change },
        jobs: packageFailure,
        qualification,
        mainSha: sha,
      }),
      false,
    );
  assert.equal(canAutomaticallyRetryNightlyBuild({ run, jobs: packageFailure, qualification, mainSha: sha }), true);
  assert.equal(
    canAutomaticallyRetryNightlyBuild({
      run: { ...run, run_attempt: MAX_AUTOMATIC_RECOVERY_ATTEMPTS },
      jobs: packageFailure,
      qualification,
      mainSha: sha,
    }),
    false,
  );
  assert.equal(
    canAutomaticallyRetryNightlyBuild({ run, jobs: packageFailure, qualification, mainSha: "b".repeat(40) }),
    false,
  );
  assert.equal(
    canAutomaticallyRetryNightlyBuild({
      run,
      jobs: packageFailure,
      qualification: { ...qualification, sha: "b".repeat(40) },
      mainSha: sha,
    }),
    false,
  );

  const distribution = {
    name: `Distribute Nightly ${regressionId}.${attempt} ${sha}`,
    status: "completed",
    conclusion: "success",
  };
  const publicFailure = {
    name: `Check Nightly ${regressionId}.${attempt} ${sha}`,
    status: "completed",
    conclusion: "failure",
  };
  assert.equal(
    canAutomaticallyRetryNightlyBuild({
      run,
      jobs: [
        { ...distribution, name: manualVerificationJobName(regressionId, attempt, sha) },
        distribution,
        publicFailure,
      ],
      qualification,
      mainSha: sha,
    }),
    true,
    "a public probe may retry without replaying the successful distribution",
  );
  assert.equal(
    canAutomaticallyRetryNightlyBuild({
      run,
      jobs: [packageFailure[0], publicFailure],
      previousAttemptJobs: [distribution],
      qualification,
      mainSha: sha,
    }),
    false,
    "after a successful distribution only the public probe can be retried",
  );
});

test("a blocked retry explains the change of main in the alert and the run summary", () => {
  const delivery = makeRun({
    id: 5555,
    run_attempt: 1,
    event: "workflow_run",
    workflow_id: buildWorkflow.id,
    path: buildWorkflow.path,
    display_title: "Nightly Build regression 1234.2",
    conclusion: "failure",
  });
  const tip = "b".repeat(40);
  const api = qualifyingApi({
    buildJobs: new Map([
      [
        "5555.1",
        [
          {
            name: "package / Desktop (mac-arm64)",
            status: "completed",
            conclusion: "cancelled",
            runner_id: 0,
            steps: [],
          },
        ],
      ],
    ]),
  });
  let alert;
  const summary = runNightlyAlert({
    api(path) {
      if (path === "commits/main") return { sha: tip };
      if (path === "actions/runs/5555" || path === "actions/runs/5555/attempts/1") return delivery;
      return api(path);
    },
    repo,
    now,
    currentRunId: delivery.id,
    currentAttempt: 1,
    recordFailure: (body) => {
      alert = body;
    },
    recordRecovery: () => {},
    rerunFailedJobs: () => assert.fail("a superseded source cannot retry"),
  });
  for (const message of [alert, summary]) {
    assert.match(message, /Automatic retry withheld/);
    assert.ok(message.includes(tip));
  }
});

test("an audit-only morning recovers the previous failed public check using the original receipts", () => {
  const source = makeRun({
    created_at: new Date(now - 27 * 3600000).toISOString(),
    updated_at: new Date(now - 26 * 3600000).toISOString(),
  });
  const audit = makeRun({ id: 6789, run_attempt: 1 });
  const auditJobs = [
    "Select Nightly scope",
    "Dependency security audits",
    "Nightly gate",
    NIGHTLY_AUDIT_ONLY_JOB_NAME,
  ].map((name) => ({ name, status: "completed", conclusion: "success" }));
  const delivery = makeRun({
    id: 5555,
    run_attempt: 2,
    event: "workflow_run",
    workflow_id: buildWorkflow.id,
    path: buildWorkflow.path,
    display_title: "Nightly Build regression 1234.2",
    conclusion: "failure",
    created_at: new Date(now - 25 * 3600000).toISOString(),
  });
  const [verified, distributed, checked] = ["Verify", "Distribute", "Check"].map((prefix) => ({
    name: `${prefix} Nightly 1234.2 ${sha}`,
    status: "completed",
    conclusion: "success",
  }));
  const buildJobs = new Map([
    ["5555.1", [verified, distributed, { ...checked, conclusion: "failure" }]],
    ["5555.2", [{ ...checked, conclusion: "failure" }]],
  ]);
  const fallback = qualifyingApi({ run: source, buildJobs });
  const api = (path) => {
    if (path === "commits/main") return { sha };
    if (path === "actions/runs/5555" || path === "actions/runs/5555/attempts/2") return delivery;
    return fallback(path);
  };
  const history = {
    now,
    dates: ["2026-12-19", "2026-12-20"],
    nightlyRuns: [source, audit],
    nightlyJobsByRun: new Map([
      ["1234.2", passingJobs()],
      ["6789.1", auditJobs],
    ]),
    buildRunEvidence: {
      available: true,
      runs: [{ run: delivery, jobs: [verified, distributed, { ...checked, conclusion: "failure" }] }],
    },
  };
  const retries = [];
  const alerts = [];
  const options = {
    api,
    repo,
    event: "schedule",
    now: watchdog,
    collectEvidence: () => history,
    recordFailure: (...args) => alerts.push(args),
    recordRecovery: () => {},
    rerunFailedJobs: (id) => retries.push(id),
  };
  assert.match(runNightlyAlert(options), /bounded recovery attempt 3\/3/);
  assert.deepEqual(retries, [5555]);
  assert.equal(alerts.length, 0);
  assert.throws(
    () =>
      runNightlyAlert({
        ...options,
        rerunFailedJobs: () => {
          throw Error("retry unavailable");
        },
      }),
    /retry unavailable/,
  );
  assert.equal(alerts.at(-1)[1], "Nightly delivery failed");
  assert.deepEqual(buildAttemptEvidence(api, delivery).evidence, [
    { ...checked, conclusion: "failure" },
    verified,
    distributed,
  ]);
  buildJobs.set("5555.2", [checked]);
  assert.equal(
    decideNightlyAlert({
      workflowPath: buildWorkflow.path,
      run: { ...delivery, conclusion: "success" },
      jobs: buildAttemptEvidence(api, delivery).evidence,
      qualification: { eligible: true, regression_id: 1234, attempt: 2, sha },
    }).reason,
    "public-download-verified",
  );
  buildJobs.set("5555.2", [
    { ...checked, conclusion: "failure" },
    { ...distributed, conclusion: "skipped" },
  ]);
  runNightlyAlert(options);
  buildJobs.set("5555.2", [{ ...checked, conclusion: "failure" }]);
  history.buildRunEvidence.runs.push({
    run: { ...delivery, event: "workflow_dispatch", created_at: audit.created_at },
    jobs: [],
  });
  runNightlyAlert(options);
  assert.deepEqual(retries, [5555]);
});

const watchdog = Date.parse("2026-12-20T04:53:00Z");
const historyFor = (...nightlyRuns) => ({
  dates: ["2026-12-19", "2026-12-20"],
  nightlyRuns,
  nightlyJobsByRun: new Map(nightlyRuns.map((run) => [`${run.id}.${run.run_attempt}`, passingJobs()])),
  buildRunEvidence: { available: true, runs: [] },
  now: watchdog,
});

test("late completed regressions keep the missed timing metric without a second failure issue", () => {
  // Seven hours of scheduler delay, then an 18-minute failed run, as in #351.
  const late = makeRun({
    created_at: "2026-12-20T02:23:00Z",
    run_started_at: "2026-12-20T02:23:00Z",
    updated_at: "2026-12-20T02:41:00Z",
    conclusion: "failure",
  });
  const history = historyFor(late);
  assert.match(buildNightlyStatusReport(history), /regression failed .*7h 00m .*18m .*no/);
  assert.equal(nightlyDeadlineStatus(history, watchdog).state, "clear");
  assert.equal(nightlyDeadlineStatus(history, watchdog - 1).day, "2026-12-19 19:23");
  assert.equal(nightlyDeadlineStatus(history, watchdog + 6 * 3600000).day, "2026-12-20 03:23");
  assert.equal(
    nightlyDeadlineStatus(historyFor({ ...late, status: "in_progress", conclusion: null }), watchdog).state,
    "missed",
  );
  assert.equal(nightlyDeadlineStatus(historyFor({ ...late, event: "workflow_dispatch" }), watchdog).state, "missed");
  assert.throws(
    () => nightlyDeadlineStatus({ ...history, buildRunEvidence: { available: false } }, watchdog),
    /unavailable/,
  );
  assert.throws(
    () => nightlyDeadlineStatus({ ...historyFor(makeRun()), nightlyJobsByRun: new Map() }, watchdog),
    /Incomplete/,
  );
});

test("a missing build trigger stays actionable but a known delivery failure has its own alert", () => {
  const history = historyFor(makeRun());
  assert.equal(nightlyDeadlineStatus(history, watchdog).state, "missed");
  const run = makeRun({
    event: "workflow_run",
    display_title: "Nightly Build regression 1234.2",
    conclusion: "failure",
  });
  history.buildRunEvidence.runs.push({ run, jobs: [] });
  assert.equal(nightlyDeadlineStatus(history, watchdog).state, "clear");
  run.conclusion = "success";
  assert.throws(() => nightlyDeadlineStatus(history, watchdog), /missing verification/);
  run.display_title = "Nightly Build regression 1234.1";
  assert.equal(nightlyDeadlineStatus(history, watchdog).state, "missed");
});

test("only scheduled runs with an explicit independent iOS receipt qualify without inline iOS", () => {
  const jobs = passingJobs().filter((job) => !job.name.startsWith("ios / "));
  jobs.push({ name: "ios", status: "completed", conclusion: "skipped" });
  const check = (run = makeRun()) =>
    qualifyNightlyRegression({
      api: qualifyingApi({ run, jobs }),
      repository: repo,
      event: "workflow_dispatch",
      ref: "refs/heads/main",
      runId: regressionId,
      attempt,
      now,
    });
  assert.equal(check().eligible, false);
  const gate = jobs.find((job) => job.name === "Nightly gate");
  gate.steps = [{ name: "Record independent Nightly iOS verification", conclusion: "success" }];
  assert.equal(check().eligible, true);
  assert.equal(check(makeRun({ event: "workflow_dispatch" })).eligible, false);
  jobs.find((job) => job.name === "android / Android debug APK").conclusion = "skipped";
  assert.equal(check().eligible, false);
});

test("one infrastructure retry is scoped to the latest failed scheduled main regression", () => {
  const run = makeRun({ run_attempt: 1, conclusion: "failure" });
  const failure = {
    name: "Build desktop",
    status: "completed",
    conclusion: "failure",
    steps: [{ name: "Run actions/checkout@v7", conclusion: "failure" }],
  };
  const gate = {
    name: "Nightly gate",
    status: "completed",
    conclusion: "failure",
    steps: [{ name: "Require every selected Nightly check", conclusion: "failure" }],
  };
  const jobs = [failure, gate];
  const unassigned = { ...failure, conclusion: "cancelled", runner_id: 0, steps: [] };
  assert.equal(retryableRegression(run, jobs), true);
  assert.equal(retryableRegression(run, [unassigned, gate]), true);
  assert.equal(retryableRegression(run, [gate]), false);
  assert.equal(retryableRegression(run, [{ ...gate, steps: failure.steps }]), true);
  assert.equal(retryableRegression(run, [failure, { ...gate, steps: [] }]), false);
  for (const name of ["Cache Rust build artifacts", "Post Cache Rust build artifacts"]) {
    const rust = {
      ...failure,
      name: "rust / macOS compile, clippy, and tests",
      steps: [{ name, conclusion: "failure" }],
    };
    assert.equal(retryableRegression(run, [rust, gate]), true);
  }
  assert.equal(
    retryableRegression(run, [
      {
        ...failure,
        name: "Build mobile",
        steps: [{ name: "Share the mobile bundle with native jobs", conclusion: "failure" }],
      },
      gate,
    ]),
    true,
  );
  for (const change of [{ run_attempt: 2 }, { event: "workflow_dispatch" }, { conclusion: "cancelled" }]) {
    assert.equal(retryableRegression({ ...run, ...change }, jobs), false);
  }
  for (const bad of [
    { ...failure, steps: [{ name: "Audit npm dependencies", conclusion: "failure" }] },
    { ...failure, steps: [{ name: "Run pnpm test", conclusion: "failure" }] },
    { ...unassigned, runner_id: 1 },
    { ...unassigned, runner_name: "assigned" },
    { ...failure, steps: [] },
  ])
    assert.equal(retryableRegression(run, [...jobs, bad]), false);
  const retries = [];
  const base = qualifyingApi({ run, buildJobs: new Map([[`${regressionId}.1`, jobs]]) });
  const check = (head) =>
    runNightlyAlert({
      repo,
      now,
      currentRunId: regressionId,
      currentAttempt: 1,
      api: (path) => (path === "commits/main" ? { sha: head } : base(path)),
      recordFailure: () => {},
      recordRecovery: () => {},
      rerunFailedJobs: (id) => retries.push(id),
    });
  check("b".repeat(40));
  assert.deepEqual(retries, []);
  check(sha);
  assert.deepEqual(retries, [regressionId]);
});

test("qualification matrix matches the Nightly YAML matrices and job names", () => {
  const nightlyWorkflow = readFileSync(new URL("../../.github/workflows/nightly.yml", import.meta.url), "utf8");
  assert.match(nightlyWorkflow, /name: Build \$\{\{ matrix\.client \}\}/);
  assert.match(nightlyWorkflow, /client: \$\{\{ fromJSON\(needs\.plan\.outputs\.plan\)\.builds \}\}/);
  assert.match(
    nightlyWorkflow,
    /name: Test \$\{\{ matrix\.target\.package \}\} \(\$\{\{ matrix\.target\.shard \}\}\/\$\{\{ matrix\.target\.total \}\}\)/,
  );
  assert.match(nightlyWorkflow, /target: \$\{\{ fromJSON\(needs\.plan\.outputs\.plan\)\.testShards \}\}/);
  assert.match(nightlyWorkflow, /name: Nightly audit-only marker/);
  assert.match(nightlyWorkflow, /if: fromJSON\(needs\.plan\.outputs\.plan\)\.mode == 'audit-only'/);
  assert.match(nightlyWorkflow, /audit_only, check, verify/);

  const plan = selectNightlyPlan({ event: "schedule", headSha: sha, lastSuccessSha: null });
  const matrixNames = [
    ...plan.builds.map((client) => `Build ${client}`),
    ...plan.testShards.map(({ package: packageName, shard, total }) => `Test ${packageName} (${shard}/${total})`),
  ];
  assert.deepEqual(
    matrixNames,
    passingJobs()
      .map((job) => job.name)
      .filter((name) => name.startsWith("Build ") || name.startsWith("Test ")),
  );
  assert.equal(validateFullNightlyJobs(passingJobs()), null);
});

test("the watchdog tracks an absent slot and resolves only with a known scheduled result", () => {
  const failures = [];
  const recoveries = [];
  const check = (history) =>
    runNightlyAlert({
      api: (path) => {
        assert.equal(path, "commits/main");
        return { sha };
      },
      repo,
      event: "schedule",
      now: watchdog,
      collectEvidence: () => history,
      recordFailure: (body, title) => failures.push({ body, title }),
      recordRecovery: (...args) => recoveries.push(args),
    });
  assert.match(check(historyFor()), /deadline was missed/);
  assert.equal(failures[0].title, "Nightly deadline missed");
  assert.match(failures[0].body, /no scheduled run/);
  assert.equal(recoveries.length, 0);
  const recovered = makeRun({ conclusion: "failure" });
  check(historyFor(recovered));
  assert.equal(failures.length, 1);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0][0], recovered);
  assert.equal(recoveries[0][2], "Nightly deadline missed");
});

test("automatic workflow_run eligibility accepts only fresh full scheduled evidence on main", () => {
  const api = qualifyingApi();
  const result = qualifyNightlyRegression({
    api,
    repository: repo,
    event: "workflow_run",
    runId: regressionId,
    attempt,
    now,
  });
  assert.deepEqual(
    {
      eligible: result.eligible,
      sha: result.sha,
      reason: result.reason,
      regression_id: result.regression_id,
      attempt: result.attempt,
    },
    { eligible: true, sha, reason: "eligible_daily_schedule", regression_id: String(regressionId), attempt },
  );
});

test("explicit workflow_dispatch packaging accepts scheduled and manual full regressions by exact ID and attempt", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const result = qualifyNightlyRegression({
      api: qualifyingApi({ run: makeRun({ event }) }),
      repository: repo,
      event: "workflow_dispatch",
      ref: "refs/heads/main",
      runId: regressionId,
      attempt,
      now,
    });
    assert.equal(result.eligible, true, event);
    assert.equal(result.sha, sha);
    assert.equal(result.attempt, attempt);
  }

  const manualAutomatic = qualifyNightlyRegression({
    api: qualifyingApi({ run: makeRun({ event: "workflow_dispatch" }) }),
    repository: repo,
    event: "workflow_run",
    runId: regressionId,
    attempt,
    now,
  });
  assert.equal(manualAutomatic.eligible, false);
  assert.equal(manualAutomatic.reason, "manual_requires_explicit_packaging_request");
});

test("qualification rejects wrong identity, branch, ancestry, attempt, incomplete matrix and stale evidence", () => {
  const reject = (run, jobs = passingJobs(), apiPatch = () => null, extra = {}) => {
    const api = (path) => {
      const override = apiPatch(path);
      return override ?? qualifyingApi({ run, jobs })(path);
    };
    return qualifyNightlyRegression({
      api,
      repository: repo,
      event: "workflow_run",
      runId: regressionId,
      attempt,
      now,
      ...extra,
    });
  };

  assert.equal(reject(makeRun({ workflow_id: 999 })).reason, "workflow_identity_mismatch");
  assert.equal(reject(makeRun({ head_branch: "feature" })).reason, "wrong_branch");
  assert.equal(reject(makeRun({ head_sha: "z".repeat(40) })).reason, "invalid_sha");
  assert.equal(reject(makeRun({ repository: undefined })).reason, "repository_mismatch");
  assert.equal(reject(makeRun({ head_repository: undefined })).reason, "head_repository_mismatch");
  assert.equal(
    reject(makeRun(), passingJobs(), (path) =>
      path === `actions/runs/${regressionId}` ? makeRun({ run_attempt: attempt + 1 }) : null,
    ).reason,
    "not_latest_attempt_or_sha_mismatch",
  );
  assert.equal(
    reject(makeRun(), passingJobs(), (path) =>
      path === `actions/runs/${regressionId}` ? makeRun({ head_sha: "b".repeat(40) }) : null,
    ).reason,
    "not_latest_attempt_or_sha_mismatch",
  );
  assert.equal(
    reject(makeRun({ updated_at: new Date(now - NIGHTLY_EVIDENCE_MAX_AGE_MS).toISOString() })).eligible,
    true,
  );
  assert.equal(
    reject(makeRun({ updated_at: new Date(now - NIGHTLY_EVIDENCE_MAX_AGE_MS - 1).toISOString() })).reason,
    "stale_regression_evidence",
  );
  assert.equal(
    reject(
      makeRun(),
      passingJobs().filter((job) => job.name !== "Test host (3/3)"),
    ).reason,
    "full_job_list_incomplete",
  );
  const ancestryFailure = reject(makeRun(), passingJobs(), (path) =>
    path.startsWith("compare/")
      ? { status: "behind", base_commit: { sha }, merge_base_commit: { sha: "b".repeat(40) } }
      : null,
  );
  assert.equal(ancestryFailure.reason, "sha_not_on_main");
  assert.equal(
    qualifyNightlyRegression({
      api: qualifyingApi(),
      repository: "fork/ramulus",
      event: "workflow_run",
      runId: regressionId,
      attempt,
      now,
    }).reason,
    "repository_mismatch",
  );
  assert.equal(
    qualifyNightlyRegression({
      api: qualifyingApi(),
      repository: repo,
      event: "workflow_dispatch",
      ref: "refs/heads/feature",
      runId: regressionId,
      attempt,
      now,
    }).reason,
    "packaging_dispatch_must_target_main",
  );
  assert.equal(
    qualifyNightlyRegression({
      api: qualifyingApi(),
      repository: repo,
      event: "workflow_run",
      runId: regressionId,
      attempt: 1,
      now,
    }).reason,
    "attempt_mismatch",
  );
});

test("qualification fails closed for missing jobs and never admits audit-only evidence", () => {
  const noJobs = qualifyNightlyRegression({
    api: qualifyingApi({ jobs: [] }),
    repository: repo,
    event: "workflow_run",
    runId: regressionId,
    attempt,
    now,
  });
  assert.equal(noJobs.eligible, false);
  assert.equal(noJobs.reason, "full_job_list_incomplete");

  const jobs = passingJobs();
  assert.equal(jobs.length, 30);
  assert.equal(validateFullNightlyJobs(jobs), null);
  const missingShard = jobs.filter((job) => job.name !== "Test host (3/3)");
  assert.equal(validateFullNightlyJobs(missingShard), "full_job_list_incomplete");
  assert.notEqual(
    validateFullNightlyJobs(
      jobs.map((job) =>
        job.name === "rust / Linux licenses, format, clippy, and tests" ? { ...job, name: "rust" } : job,
      ),
    ),
    null,
  );
  assert.notEqual(
    validateFullNightlyJobs(
      jobs.map((job) =>
        job.name === "platform_windows / macOS runtime & migrations" ? { ...job, conclusion: "success" } : job,
      ),
    ),
    null,
  );
  const output = formatQualificationOutputs({
    eligible: false,
    sha,
    reason: "audit-only",
    regression_id: regressionId,
    attempt,
  });
  assert.match(output, /eligible=false/);
  assert.match(output, /regression_id=1234/);
  assert.match(output, /attempt=2/);
});

test("qualification distinguishes an explicit audit-only run from missing full regression evidence", () => {
  const auditJobs = [
    { name: "Select Nightly scope", status: "completed", conclusion: "success" },
    { name: "Dependency security audits", status: "completed", conclusion: "success" },
    { name: "Nightly gate", status: "completed", conclusion: "success" },
    { name: NIGHTLY_AUDIT_ONLY_JOB_NAME, status: "completed", conclusion: "success" },
    { name: "Policy, lint and release contracts", status: "completed", conclusion: "skipped" },
    { name: "Cold typecheck and test", status: "completed", conclusion: "skipped" },
    { name: "Build", status: "completed", conclusion: "skipped" },
    { name: "Test", status: "completed", conclusion: "skipped" },
    { name: "Full Host, Prod-H5, tablet, multi-Host and media bench", status: "completed", conclusion: "skipped" },
    { name: "rust", status: "completed", conclusion: "skipped" },
    { name: "platform_windows", status: "completed", conclusion: "skipped" },
    { name: "platform_macos", status: "completed", conclusion: "skipped" },
    { name: "android", status: "completed", conclusion: "skipped" },
    { name: "ios", status: "completed", conclusion: "skipped" },
  ];
  const result = qualifyNightlyRegression({
    api: qualifyingApi({ run: makeRun(), jobs: auditJobs }),
    repository: repo,
    event: "workflow_run",
    runId: regressionId,
    attempt,
    now,
  });
  assert.equal(result.eligible, false);
  assert.equal(result.reason, "expected_audit_only");

  const missingMarker = auditJobs.filter((job) => job.name !== NIGHTLY_AUDIT_ONLY_JOB_NAME);
  const invalid = qualifyNightlyRegression({
    api: qualifyingApi({ run: makeRun(), jobs: missingMarker }),
    repository: repo,
    event: "workflow_run",
    runId: regressionId,
    attempt,
    now,
  });
  assert.equal(invalid.eligible, false);
  assert.equal(invalid.reason, "full_job_list_incomplete");
});

test("a missing packaging trigger gets a fresh scheduled regression while a running or failed build stays owned", () => {
  const build = {
    head_branch: "main",
    event: "workflow_run",
    display_title: `Nightly Build regression ${regressionId}.${attempt}`,
  };
  const baseline = (buildRuns) => findLastSuccessfulNightlySha(qualifyingApi({ buildRuns }), "main", now);
  assert.equal(baseline([]), null);
  assert.equal(baseline([{ ...build, display_title: `Nightly Build regression ${regressionId}.1` }]), null);
  assert.equal(baseline([{ ...build, status: "in_progress" }]), sha);
  assert.equal(baseline([{ ...build, status: "completed", conclusion: "failure" }]), sha);
});

test("the skip baseline ignores audit-only and unverified manual runs", () => {
  const auditRun = makeRun({ event: "schedule" });
  const manualRun = makeRun({ id: 5678, event: "workflow_dispatch", run_attempt: 1 });
  const jobs = passingJobs();
  const auditJobs = jobs
    .filter((job) =>
      ["Select Nightly scope", "Dependency security audits", "Nightly gate", NIGHTLY_AUDIT_ONLY_JOB_NAME].includes(
        job.name,
      ),
    )
    .map((job) => ({ ...job }));
  auditJobs.find((job) => job.name === NIGHTLY_AUDIT_ONLY_JOB_NAME).conclusion = "success";
  const buildRun = {
    id: 9000,
    run_attempt: 1,
    workflow_id: buildWorkflow.id,
    path: buildWorkflow.path,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    head_branch: "main",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
  };
  const verify = {
    name: manualVerificationJobName(manualRun.id, 1, sha),
    status: "completed",
    conclusion: "success",
  };
  const api = (path) => {
    if (path === "actions/workflows/nightly.yml") return workflow;
    if (path === "actions/workflows/nightly-build.yml") return buildWorkflow;
    if (path.startsWith("actions/workflows/11/runs?")) return { workflow_runs: [manualRun, auditRun] };
    if (path.startsWith("actions/workflows/22/runs?")) return { workflow_runs: [buildRun] };
    if (path === `actions/runs/${manualRun.id}/attempts/1`) return manualRun;
    if (path === `actions/runs/${manualRun.id}`) return manualRun;
    if (path === `actions/runs/${auditRun.id}/attempts/${attempt}`) return auditRun;
    if (path === `actions/runs/${auditRun.id}`) return auditRun;
    if (path.startsWith(`actions/runs/${manualRun.id}/attempts/1/jobs?`)) return { jobs };
    if (path.startsWith(`actions/runs/${auditRun.id}/attempts/${attempt}/jobs?`)) return { jobs: auditJobs };
    if (path.startsWith(`actions/runs/${buildRun.id}/attempts/1/jobs?`)) return { jobs: [verify] };
    if (path === `compare/${sha}...main`)
      return { status: "identical", base_commit: { sha }, merge_base_commit: { sha } };
    throw new Error(`Unexpected API request: ${path}`);
  };
  assert.equal(findLastSuccessfulNightlySha(api, "main", now), sha);

  const noPackageEvidence = (path) => {
    if (path.startsWith("actions/runs/9000/attempts/1/jobs?")) return { jobs: [] };
    return api(path);
  };
  assert.equal(findLastSuccessfulNightlySha(noPackageEvidence, "main", now), null);
});

test("14-day report uses SGT dates and reports public download evidence separately", () => {
  const date = "2026-12-20";
  const run = makeRun({
    id: 2222,
    run_attempt: 1,
    created_at: "2026-12-19T19:23:00Z",
    run_started_at: "2026-12-19T19:30:00Z",
    updated_at: "2026-12-19T20:30:00Z",
  });
  const verifyName = manualVerificationJobName(run.id, 1, sha);
  const publicCheckName = `Check Nightly ${run.id}.1 ${sha}`;
  const buildRunEvidence = {
    available: true,
    runs: [
      {
        run: {
          created_at: "2026-12-19T20:30:00Z",
          run_started_at: "2026-12-19T20:30:00Z",
          updated_at: "2026-12-19T21:00:00Z",
          status: "completed",
          conclusion: "success",
        },
        jobs: [
          { name: verifyName, status: "completed", conclusion: "success", completed_at: "2026-12-19T20:55:00Z" },
          {
            name: `Distribute Nightly ${run.id}.1 ${sha}`,
            status: "completed",
            conclusion: "success",
            completed_at: "2026-12-19T21:00:00Z",
          },
          {
            name: publicCheckName,
            status: "completed",
            conclusion: "success",
            completed_at: "2026-12-19T21:07:00Z",
          },
        ],
      },
    ],
  };
  const report = buildNightlyStatusReport({
    dates: [date],
    nightlyRuns: [run],
    nightlyJobsByRun: new Map([["2222.1", passingJobs()]]),
    buildRunEvidence,
    lastWorkingSha: sha,
    now: Date.parse("2026-12-21T00:00:00Z"),
  });
  assert.match(report, /Asia\/Singapore/);
  assert.match(report, /2026-12-20/);
  assert.match(report, /download available/);
  assert.match(report, /Last working SHA/);
  assert.match(report, /7m/);
});

test("platform results distinguish an automatic failure from skipped, cancelled and manual builds", () => {
  const desktop = { name: "package / Desktop (mac-arm64)", status: "completed", conclusion: "failure" };
  const android = { name: "android / Build Nightly Android APK", status: "completed", conclusion: "cancelled" };
  const report = buildNightlyStatusReport({
    dates: [],
    nightlyRuns: [],
    buildRunEvidence: {
      available: true,
      runs: [
        { run: { event: "workflow_run" }, jobs: [desktop, android] },
        { run: { event: "workflow_dispatch" }, jobs: [desktop, android] },
        { run: { event: "workflow_run" }, jobs: [{ ...desktop, conclusion: "skipped" }] },
      ],
    },
  });
  assert.ok(report.includes("| Desktop (mac-arm64) | 0 | 1 | 0 |"));
  assert.ok(report.includes("| Android APK | 0 | 0 | 1 |"));
});

test("distribution success alone is not public availability", () => {
  const regressionRun = makeRun({ id: 2222, run_attempt: 1 });
  const verifyName = manualVerificationJobName(regressionRun.id, 1, sha);
  const distributeName = `Distribute Nightly ${regressionRun.id}.1 ${sha}`;
  const checkName = `Check Nightly ${regressionRun.id}.1 ${sha}`;
  const report = (publicCheck) =>
    buildNightlyStatusReport({
      dates: ["2026-12-20"],
      nightlyRuns: [regressionRun],
      nightlyJobsByRun: new Map([["2222.1", passingJobs()]]),
      buildRunEvidence: {
        available: true,
        runs: [
          {
            run: { status: "completed", conclusion: "success", updated_at: "2026-12-19T21:00:00Z" },
            jobs: [
              { name: verifyName, status: "completed", conclusion: "success" },
              { name: distributeName, status: "completed", conclusion: "success" },
              ...(publicCheck ? [publicCheck] : []),
            ],
          },
        ],
      },
      lastWorkingSha: null,
      now,
    });

  assert.match(report(), /missing public-check evidence/);
  assert.doesNotMatch(report(), /download available/);
  assert.match(report({ name: checkName, status: "completed", conclusion: "failure" }), /public check failed/);
  assert.match(report({ name: checkName, status: "completed", conclusion: "success" }), /download available/);
});

test("recovery alerts surface qualification gaps and require public-check evidence", () => {
  assert.equal(
    decideNightlyAlert({ workflowPath: ".github/workflows/nightly.yml", run: makeRun({ event: "workflow_dispatch" }) })
      .action,
    "ignore",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: ".github/workflows/nightly.yml",
      run: makeRun(),
      qualification: { eligible: false, reason: "full_job_list_incomplete" },
    }).action,
    "failure",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: ".github/workflows/nightly.yml",
      run: makeRun(),
      qualification: { eligible: false, reason: "expected_audit_only", expectedAuditOnly: true },
    }).action,
    "ignore",
  );
  assert.equal(
    decideNightlyAlert({ workflowPath: ".github/workflows/nightly.yml", run: makeRun({ conclusion: "failure" }) })
      .action,
    "failure",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: ".github/workflows/nightly.yml",
      run: makeRun(),
      qualification: { eligible: true },
    }).action,
    "resolve",
  );
  const buildRun = makeRun({
    id: 9000,
    workflow_id: buildWorkflow.id,
    path: buildWorkflow.path,
    event: "workflow_dispatch",
  });
  const verify = {
    name: manualVerificationJobName(regressionId, attempt, sha),
    status: "completed",
    conclusion: "success",
  };
  const distribution = {
    name: `Distribute Nightly ${regressionId}.${attempt} ${sha}`,
    status: "completed",
    conclusion: "skipped",
  };
  const publicCheck = {
    name: `Check Nightly ${regressionId}.${attempt} ${sha}`,
    status: "completed",
    conclusion: "skipped",
  };
  const qualification = { eligible: true, regression_id: String(regressionId), attempt, sha };
  assert.equal(
    decideNightlyAlert({
      workflowPath: buildWorkflow.path,
      run: buildRun,
      jobs: [verify, distribution, publicCheck],
      qualification,
    }).action,
    "resolve",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: buildWorkflow.path,
      run: buildRun,
      jobs: [verify, { ...distribution, conclusion: "success" }],
      qualification,
    }).reason,
    "missing_public_check_evidence",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: buildWorkflow.path,
      run: buildRun,
      jobs: [verify, { ...distribution, conclusion: "success" }, { ...publicCheck, conclusion: "failure" }],
      qualification,
    }).reason,
    "public_check_failed",
  );
  assert.equal(
    decideNightlyAlert({
      workflowPath: buildWorkflow.path,
      run: { ...buildRun, conclusion: "failure" },
      jobs: [verify, { ...distribution, conclusion: "failure" }, publicCheck],
      qualification,
    }).action,
    "failure",
  );
});

test("alert entry point ignores stale attempts and unselected manual checks without writing issues", () => {
  const run = makeRun({ event: "workflow_dispatch" });
  const options = {
    api: qualifyingApi({ run }),
    repo,
    currentRunId: regressionId,
    currentAttempt: attempt,
    now,
  };
  assert.match(runNightlyAlert(options), /non-scheduled-run/);
  assert.match(runNightlyAlert({ ...options, currentAttempt: 1 }), /superseded/);
  assert.throws(
    () => runNightlyAlert({ ...options, api: qualifyingApi({ run: { ...run, head_repository: null } }) }),
    /evidence is incomplete/,
  );
});

test("a delayed success cannot resolve the issue for a different scheduled revision", () => {
  const base = qualifyingApi();
  const recovered = [];
  for (const latest of [null, makeRun({ head_sha: "b".repeat(40) }), makeRun({ conclusion: "failure" }), makeRun()]) {
    runNightlyAlert({
      repo,
      now,
      currentRunId: regressionId,
      currentAttempt: attempt,
      api: (path) =>
        path.includes("event=schedule&branch=main") ? { workflow_runs: latest ? [latest] : [] } : base(path),
      recordRecovery: () => recovered.push(latest),
      recordFailure: () => assert.fail("successful regression"),
    });
  }
  assert.deepEqual(recovered, [makeRun()]);
});

test("an expected all-skipped automatic build never duplicates the upstream alert", () => {
  const skipped = [{ name: "qualify", status: "completed", conclusion: "skipped" }];
  function notify(source, changes = {}, jobs = skipped) {
    const build = makeRun({
      id: 5555,
      run_attempt: 1,
      event: "workflow_run",
      workflow_id: buildWorkflow.id,
      path: buildWorkflow.path,
      display_title: "Nightly Build regression 1234.2",
      conclusion: "skipped",
      ...changes,
    });
    const base = qualifyingApi({ run: source, buildJobs: new Map([["5555.1", jobs]]) });
    const failures = [];
    const output = runNightlyAlert({
      repo,
      now,
      currentRunId: build.id,
      currentAttempt: 1,
      api(path) {
        if (path === "actions/runs/5555" || path === "actions/runs/5555/attempts/1") return build;
        if (path === "commits/main") return { sha };
        return base(path);
      },
      recordFailure: (_, title) => failures.push(title),
      recordRecovery: () => assert.fail("cannot recover on skipped work"),
      rerunFailedJobs: () => assert.fail("cannot retry skipped work"),
    });
    if (!failures.length) assert.match(output, /No automatic packaging/);
    return failures;
  }
  const failed = makeRun({ conclusion: "failure" });
  for (const conclusion of ["success", "skipped"]) {
    for (const source of [failed, makeRun({ conclusion: "cancelled" }), makeRun({ event: "workflow_dispatch" })]) {
      assert.deepEqual(notify(source, { conclusion }), []);
    }
  }
  const alert = ["Nightly delivery failed"];
  assert.deepEqual(notify(makeRun()), alert);
  assert.deepEqual(notify(failed, { event: "workflow_dispatch" }), alert);
  assert.deepEqual(notify(failed, { conclusion: "failure" }), alert);
  assert.deepEqual(notify(failed, {}, []), alert);
  assert.deepEqual(
    notify(failed, {}, [...skipped, { name: "plan", status: "completed", conclusion: "failure" }]),
    alert,
  );
  for (const bad of [
    { id: 1235 },
    { run_attempt: 1 },
    { head_repository: null },
    { head_branch: "other" },
    { status: "in_progress" },
    { conclusion: null },
  ])
    assert.deepEqual(notify({ ...failed, ...bad }), alert);
});

function issueFixture(initial = []) {
  const issues = [...initial];
  const writes = [];
  const user = { login: "github-actions[bot]" };
  const path = `repos/${repo}/issues`;
  const gh = (args, input) => {
    if (args[0] === "label") return;
    assert.equal(args[0], "api");
    if (args[1].startsWith(`${path}?state=all&labels=ci-nightly&per_page=100&page=`)) {
      const offset = (Number(args[1].split("=").at(-1)) - 1) * 100;
      return JSON.stringify(issues.slice(offset, offset + 100).map(({ closed_by, ...issue }) => issue));
    }
    if (args[1].startsWith(`${path}/`)) return JSON.stringify(issues.find((i) => args[1] === `${path}/${i.number}`));
    assert.deepEqual(args.slice(-2), ["--input", "-"]);
    const data = JSON.parse(input);
    if (args[2] === "POST") {
      assert.equal(args[3], path);
      assert.deepEqual(data.labels, ["ci-nightly"]);
      issues.unshift({ ...data, number: issues.length + 1, user, state: "open" });
      writes.push("create");
      return;
    }
    assert.equal(args[2], "PATCH");
    const target = issues.find((i) => args[3] === `${path}/${i.number}`);
    assert.equal(target.user.login, user.login);
    Object.assign(target, data);
    if (data.state === "closed") target.closed_by = user;
    writes.push(data.state_reason ?? "edit");
  };
  return { gh, issues, writes };
}

test("one bot tracker survives failures, recovery, redelivery and a later recurrence", () => {
  const title = "Nightly CI failed";
  const user = { login: "github-actions[bot]" };
  const { gh, issues, writes } = issueFixture([
    { number: 1, title, user: { login: "maintainer" }, state: "open" },
    { number: 2, title, user, pull_request: {}, state: "open" },
    { number: 3, title: "Nightly delivery failed", user, state: "open" },
  ]);
  const fail = (id) => syncNightlyIssue({ repo, title, run: makeRun({ id }), failure: `failure ${id}` }, gh);
  const recover = (id) => syncNightlyIssue({ repo, title, run: makeRun({ id }), recovery: `recovered ${id}` }, gh);
  fail(10);
  fail(10);
  fail(11);
  recover(10);
  fail(10);
  assert.match(issues[0].body, /failure 11/);
  recover(12);
  recover(12);
  fail(11);
  assert.equal(issues[0].state, "closed");
  assert.match(issues[0].body, /recovered 12\n\nfailure 11/);
  fail(13);
  assert.deepEqual(writes, ["create", "edit", "completed", "reopened"]);
  assert.equal(issues.length, 4);
  assert.equal(issues[0].state, "open");
  assert.match(issues[0].body, /failure 13/);
});

test("manual closures, locks and duplicate dispositions cannot be reopened by the alert", () => {
  const title = "Nightly delivery failed";
  const user = { login: "github-actions[bot]" };
  for (const change of [
    { closed_by: { login: "maintainer" } },
    { locked: true },
    { state_reason: "duplicate" },
    { closed_by: null },
  ]) {
    const original = {
      number: 1,
      title,
      user,
      state: "closed",
      closed_by: user,
      state_reason: "completed",
      closed_at: "2026-12-19T23:00:00Z",
      ...change,
    };
    const { gh, writes } = issueFixture([original]);
    syncNightlyIssue({ repo, title, run: makeRun({ updated_at: original.closed_at }), failure: "old" }, gh);
    syncNightlyIssue({ repo, title, run: makeRun(), failure: "new" }, gh);
    assert.deepEqual(writes, ["create"]);
    assert.equal(original.state, "closed");
  }
});

test("a tracker beyond the first page wins over a closed match, including double-digit retry attempts", () => {
  const title = "Nightly CI failed";
  const user = { login: "github-actions[bot]" };
  const closed = Array.from({ length: 100 }, (_, i) => ({ number: i + 2, title, user, state: "closed" }));
  const open = { number: 1, title, user, state: "open" };
  const { gh, writes } = issueFixture([...closed, open]);
  for (const run_attempt of [9, 10, 9]) {
    syncNightlyIssue({ repo, title, run: makeRun({ run_attempt }), failure: `attempt ${run_attempt}` }, gh);
  }
  assert.deepEqual(writes, ["edit", "edit"]);
  assert.match(open.body, /attempt 10/);
});

test("late completion closes only the matching or an older deadline and keeps the real failure visible", () => {
  const title = "Nightly deadline missed";
  const issue = {
    number: 1,
    title,
    user: { login: "github-actions[bot]" },
    state: "open",
    body: "Nightly did not produce a completed scheduled result by the deadline for 2026-12-20 03:23.",
  };
  const { gh, writes, issues } = issueFixture([issue]);
  const notify = (run, jobs) =>
    runNightlyAlert({
      repo,
      now,
      gh,
      api: qualifyingApi({ run, jobs }),
      currentRunId: run.id,
      currentAttempt: run.run_attempt,
    });
  notify(makeRun({ event: "workflow_dispatch" }));
  notify(makeRun());
  assert.equal(issue.state, "open", "a full regression still needs its build");
  const failure = {
    name: "Test host (1/3)",
    conclusion: "failure",
    status: "completed",
    html_url: "https://github.com/ramulus-ai/ramulus/actions/runs/1234/job/42",
    steps: [
      { name: "Run package tests", conclusion: "failure" },
      { name: "Upload report", conclusion: "success" },
    ],
  };
  notify(makeRun({ conclusion: "failure", created_at: "2026-12-19T15:00:00Z" }), [failure]);
  assert.equal(issue.state, "open", "delayed notification from the previous slot");
  notify(makeRun({ conclusion: "failure" }), [failure]);
  assert.equal(issue.state, "closed");
  assert.equal(issues[0].title, "Nightly CI failed");
  assert.equal(issues[0].state, "open");
  assert.match(issues[0].body, /Run package tests/);
  assert.doesNotMatch(issues[0].body, /Upload report/);
  assert.deepEqual(writes, ["create", "edit", "completed"]);
});

test("a build crossing a slot boundary clears only the upstream slot and links to its own delivery run", () => {
  const run = makeRun({
    id: 5555,
    run_attempt: 1,
    created_at: "2026-12-20T04:00:00Z",
    updated_at: "2026-12-20T04:30:00Z",
    path: buildWorkflow.path,
    workflow_id: buildWorkflow.id,
    event: "workflow_run",
    display_title: "Nightly Build regression 1234.2",
    html_url: "https://github.com/ramulus-ai/ramulus/actions/runs/5555",
  });
  const jobs = ["Verify", "Distribute", "Check"].map((prefix) => ({
    name: `${prefix} Nightly 1234.2 ${sha}`,
    status: "completed",
    conclusion: "success",
  }));
  const base = qualifyingApi({ buildJobs: new Map([["5555.1", jobs]]) });
  const recovered = [];
  const notify = () =>
    runNightlyAlert({
      repo,
      now: watchdog,
      currentRunId: run.id,
      currentAttempt: 1,
      api: (path) => (["actions/runs/5555", "actions/runs/5555/attempts/1"].includes(path) ? run : base(path)),
      recordFailure: () => assert.fail("verified delivery"),
      recordRecovery: (result, _, title, slot) => recovered.push([result.id, title, slot]),
    });
  notify();
  assert.deepEqual(recovered, [
    [5555, "Nightly deadline missed", "2026-12-20 03:23"],
    [5555, "Nightly delivery failed", undefined],
  ]);
  recovered.length = 0;
  run.event = "workflow_dispatch";
  notify();
  assert.deepEqual(recovered, []);
});

test("status separates a verified rehearsal with skipped distribution from the last real download", () => {
  const buildRun = makeRun({
    id: 999,
    run_attempt: 1,
    workflow_id: buildWorkflow.id,
    path: buildWorkflow.path,
    event: "workflow_run",
  });
  const jobs = [
    { name: manualVerificationJobName(regressionId, attempt, sha), status: "completed", conclusion: "success" },
    {
      name: manualVerificationJobName(regressionId, attempt, sha).replace("Verify", "Distribute"),
      status: "completed",
      conclusion: "skipped",
    },
    {
      name: `Check Nightly ${regressionId}.${attempt} ${sha}`,
      status: "completed",
      conclusion: "skipped",
    },
  ];
  const api = qualifyingApi({ buildRuns: [buildRun], buildJobs: new Map([["999.1", jobs]]) });
  const summary = collectNightlyStatus(api, { now });
  assert.match(summary, /verified, internal only/);
  assert.match(summary, /none in the verified evidence window/);
  assert.doesNotMatch(summary, /packaging failed/);
  jobs[1].conclusion = "success";
  jobs[2].conclusion = "success";
  const live = collectNightlyStatus(api, { now });
  assert.match(live, /download available/);
  assert.ok(live.includes(sha));
});

test("each eight-hour slot has its own evidence across SGT midnight", () => {
  const day = "2026-12-20";
  const scheduled = ["2026-12-19T19:23:00Z", "2026-12-20T11:25:00Z"].map((created_at, i) =>
    makeRun({
      id: i + 1,
      created_at,
      run_started_at: created_at,
      updated_at: new Date(Date.parse(created_at) + 60_000).toISOString(),
      conclusion: "failure",
      head_sha: String(i + 1).repeat(40),
    }),
  );
  const nextMorning = Date.parse("2026-12-20T20:53:00Z");
  const report = buildNightlyStatusReport({
    dates: [day, "2026-12-21"],
    nightlyRuns: scheduled,
    nightlyJobsByRun: new Map(),
    now: nextMorning,
  });
  const results = [16, 8, 0].map((hours) =>
    nightlyDeadlineStatus(historyFor(...scheduled), nextMorning - hours * 3600000),
  );
  assert.deepEqual(
    results.map((r) => [r.day, r.state]),
    [
      [`${day} 03:23`, "clear"],
      [`${day} 11:23`, "missed"],
      [`${day} 19:23`, "clear"],
    ],
  );
  assert.equal(results[0].run, scheduled[0]);
  assert.equal(results[2].run, scheduled[1]);
  assert.match(report, /222222222222.*2m/);
});
