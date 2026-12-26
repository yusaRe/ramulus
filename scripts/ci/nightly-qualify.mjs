import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const NIGHTLY_REPOSITORY = "ramulus-ai/ramulus";
export const NIGHTLY_WORKFLOW_PATH = ".github/workflows/nightly.yml";
export const NIGHTLY_BUILD_WORKFLOW_PATH = ".github/workflows/nightly-build.yml";
export const NIGHTLY_EVIDENCE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const NIGHTLY_AUDIT_ONLY_JOB_NAME = "Nightly audit-only marker";

const SHA_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^[1-9]\d{0,14}$/;
const ATTEMPT_RE = /^[1-9]\d{0,8}$/;
const SUCCESSFUL_FULL_JOB_NAMES = [
  "Select Nightly scope",
  "Dependency security audits",
  "Policy, lint and release contracts",
  "Cold typecheck and test",
  "Build desktop",
  "Build web",
  "Build mobile",
  "Test host (1/3)",
  "Test host (2/3)",
  "Test host (3/3)",
  "Test workbench-ui (1/4)",
  "Test workbench-ui (2/4)",
  "Test workbench-ui (3/4)",
  "Test workbench-ui (4/4)",
  "Full Host, Prod-H5, tablet, multi-Host and media bench",
  "rust / Linux licenses, format, clippy, and tests",
  "rust / Windows compile, clippy, and crate tests",
  "rust / macOS compile, clippy, and crate tests",
  "rust / macos-runner / Select macOS runner",
  "platform_windows / Windows runtime & migrations",
  "android / Android debug APK",
  "platform_macos / macos-runner / Select macOS runner",
  "platform_macos / macOS runtime & migrations",
  "ios / macos-runner / Select macOS runner",
  "ios / iOS Simulator launch",
  "Nightly gate",
];
const EXPECTED_SKIPPED_FULL_JOB_NAMES = [
  "platform_windows / macos-runner",
  "platform_windows / macOS runtime & migrations",
  "platform_macos / Windows runtime & migrations",
  NIGHTLY_AUDIT_ONLY_JOB_NAME,
];
const FULL_JOB_NAMES = new Set([...SUCCESSFUL_FULL_JOB_NAMES, ...EXPECTED_SKIPPED_FULL_JOB_NAMES]);
const INDEPENDENT_IOS_JOBS = new Set([...FULL_JOB_NAMES].filter((name) => !name.startsWith("ios / ")));
INDEPENDENT_IOS_JOBS.add("ios");

function workflowPathMatches(actual, expected) {
  return actual === expected || (typeof actual === "string" && actual.startsWith(`${expected}@`));
}

export function fetchAllPages(api, path, field) {
  const values = [];
  for (let page = 1; page <= 20; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const payload = api(`${path}${separator}per_page=100&page=${page}`);
    const items = Array.isArray(payload?.[field]) ? payload[field] : null;
    if (!items) throw new Error(`Missing ${field} evidence`);
    values.push(...items);
    if (items.length < 100) return values;
  }
  throw new Error(`Too many ${field} records to verify safely`);
}

// Re-run failed jobs omits successful prerequisites. Only carry receipts forward within
// this packaging run, never across source regressions. An explicit later result always wins.
export function buildAttemptEvidence(api, run) {
  const attempt = Number(run.run_attempt);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 99) throw new Error("Invalid packaging attempt");
  const jobsFor = (n) => fetchAllPages(api, `actions/runs/${run.id}/attempts/${n}/jobs`, "jobs");
  const jobs = jobsFor(attempt);
  const evidence = [...jobs];
  for (let n = attempt - 1; n >= 1; n--) {
    const seen = new Set(evidence.map((job) => job.name));
    const receipts = jobsFor(n).filter(
      (job) => /^(?:Verify|Distribute|Check) Nightly /.test(job.name) && !seen.has(job.name),
    );
    evidence.push(...receipts);
  }
  return { jobs, evidence };
}

/** An explicit marker separates an intentionally cheap unchanged-source run from missing full evidence. */
export function isExpectedAuditOnlyNightlyJobs(jobs) {
  if (!Array.isArray(jobs)) return false;
  const marker = jobs.filter((job) => job?.name === NIGHTLY_AUDIT_ONLY_JOB_NAME);
  if (marker.length !== 1 || marker[0].status !== "completed" || marker[0].conclusion !== "success") return false;
  const required = new Map([
    ["Select Nightly scope", "success"],
    ["Dependency security audits", "success"],
    ["Nightly gate", "success"],
  ]);
  for (const [name, conclusion] of required) {
    const matches = jobs.filter((job) => job?.name === name);
    if (matches.length !== 1 || matches[0].status !== "completed" || matches[0].conclusion !== conclusion) return false;
  }
  const allowedName =
    /^(?:Policy, lint and release contracts|Cold typecheck and test|Build(?: .*)?|Test(?: .*)?|Full Host, Prod-H5, tablet, multi-Host and media bench|rust(?: \/ .+)?|platform_(?:windows|macos)(?: \/ .+)?|android(?: \/ .+)?|ios(?: \/ .+)?)$/;
  return jobs.every((job) => {
    if (required.has(job?.name) || job?.name === NIGHTLY_AUDIT_ONLY_JOB_NAME) return true;
    return (
      typeof job?.name === "string" &&
      allowedName.test(job.name) &&
      job.status === "completed" &&
      job.conclusion === "skipped"
    );
  });
}

// A redundant schedule is neither an audit nor evidence that delivery succeeded.
function duplicateSchedule(jobs) {
  const plan = jobs.find((job) => job.name === "Select Nightly scope");
  const gate = jobs.find((job) => job.name === "Nightly gate");
  return (
    plan?.conclusion === "success" &&
    gate?.conclusion === "success" &&
    gate.steps?.some((step) => step.name === "Record duplicate Nightly trigger" && step.conclusion === "success") &&
    jobs.every((job) => job.status === "completed" && (job === plan || job === gate || job.conclusion === "skipped"))
  );
}

export function validateFullNightlyJobs(jobs, event) {
  if (!Array.isArray(jobs)) return "full_job_list_incomplete";
  const independentIos =
    event === "schedule" &&
    jobs.some(
      (job) =>
        job?.name === "Nightly gate" &&
        job.steps?.some(
          (step) => step.name === "Record independent Nightly iOS verification" && step.conclusion === "success",
        ),
    );
  const required = independentIos ? INDEPENDENT_IOS_JOBS : FULL_JOB_NAMES;
  if (jobs.length !== required.size) return "full_job_list_incomplete";
  const counts = new Map();
  for (const job of jobs) {
    const name = job?.name;
    if (typeof name !== "string" || !required.has(name)) return `unexpected_full_job:${name ?? "missing name"}`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if ((counts.get(name) ?? 0) > 1) return `duplicate_full_job:${name}`;
    const expectedSkipped = EXPECTED_SKIPPED_FULL_JOB_NAMES.includes(name) || (independentIos && name === "ios");
    const expectedConclusion = expectedSkipped ? "skipped" : "success";
    if (job.status !== "completed" || job.conclusion !== expectedConclusion) {
      return `unexpected_full_job_result:${name}:${job.conclusion ?? job.status ?? "missing"}`;
    }
  }
  for (const name of required) {
    if (!counts.has(name)) return `missing_full_job:${name}`;
  }
  return null;
}

function requireWorkflow(api, file) {
  const workflow = api(`actions/workflows/${file}`);
  if (!workflow || !Number.isInteger(workflow.id) || !workflowPathMatches(workflow.path, `.github/workflows/${file}`)) {
    throw new Error("workflow_identity_mismatch");
  }
  return workflow;
}

function latestRunAttempt(api, runId, attempt) {
  const detail = api(`actions/runs/${runId}/attempts/${attempt}`);
  const latest = api(`actions/runs/${runId}`);
  if (!detail || Number(detail.id) !== Number(runId) || Number(detail.run_attempt) !== Number(attempt)) {
    throw new Error("attempt_mismatch");
  }
  if (
    !latest ||
    Number(latest.id) !== Number(runId) ||
    Number(latest.run_attempt) !== Number(attempt) ||
    latest.head_sha !== detail.head_sha
  ) {
    throw new Error("not_latest_attempt_or_sha_mismatch");
  }
  if (
    latest.workflow_id !== detail.workflow_id ||
    latest.path !== detail.path ||
    latest.event !== detail.event ||
    latest.head_branch !== detail.head_branch
  ) {
    throw new Error("latest_run_identity_mismatch");
  }
  return { detail, latest };
}

function isFresh(run, now) {
  const completedAt = Date.parse(run?.updated_at ?? "");
  return (
    Number.isFinite(completedAt) &&
    completedAt <= now + 5 * 60 * 1000 &&
    now - completedAt <= NIGHTLY_EVIDENCE_MAX_AGE_MS
  );
}

function mainAncestor(api, sha) {
  const comparison = api(`compare/${sha}...main`);
  return (
    comparison &&
    ["ahead", "identical"].includes(comparison.status) &&
    comparison.base_commit?.sha === sha &&
    comparison.merge_base_commit?.sha === sha
  );
}

function verifyWorkflowRun(_api, run, workflow, { runId, attempt, branch = "main" }) {
  if (!run || Number(run.id) !== Number(runId) || Number(run.run_attempt) !== Number(attempt))
    return "attempt_mismatch";
  if (run.workflow_id !== workflow.id || !workflowPathMatches(run.path, workflow.path))
    return "workflow_identity_mismatch";
  if (!run.repository || run.repository.full_name !== NIGHTLY_REPOSITORY) return "repository_mismatch";
  if (!run.head_repository || run.head_repository.full_name !== NIGHTLY_REPOSITORY) return "head_repository_mismatch";
  if (run.head_branch !== branch) return "wrong_branch";
  if (typeof run.head_sha !== "string" || !SHA_RE.test(run.head_sha)) return "invalid_sha";
  if (run.status !== "completed" || run.conclusion !== "success") return "regression_not_successful";
  return null;
}

function verifyJobEvidence(jobs, name) {
  const matching = (jobs ?? []).filter((job) => job?.name === name);
  if (matching.length !== 1) return { ok: false, reason: "missing_or_duplicate_verification_job" };
  const job = matching[0];
  return job.status === "completed" && job.conclusion === "success"
    ? { ok: true, job }
    : { ok: false, reason: "verification_job_not_successful", job };
}

export function manualVerificationJobName(runId, attempt, sha) {
  return `Verify Nightly ${runId}.${attempt} ${sha}`;
}

export function distributionJobName(runId, attempt, sha) {
  return `Distribute Nightly ${runId}.${attempt} ${sha}`;
}

export function publicCheckJobName(runId, attempt, sha) {
  return `Check Nightly ${runId}.${attempt} ${sha}`;
}

/** Verify a particular Nightly run attempt against GitHub's source and completed-job evidence. */
export function verifyNightlyAttempt(api, { runId, attempt, branch = "main", now = Date.now() }) {
  if (!RUN_ID_RE.test(String(runId ?? ""))) return { eligible: false, sha: "", reason: "missing_run_id" };
  if (!ATTEMPT_RE.test(String(attempt ?? "")) || Number(attempt) < 1) {
    return { eligible: false, sha: "", reason: "missing_or_invalid_attempt" };
  }

  let workflow;
  let run;
  let latest;
  try {
    workflow = requireWorkflow(api, "nightly.yml");
    ({ detail: run, latest } = latestRunAttempt(api, runId, attempt));
  } catch (error) {
    return { eligible: false, sha: "", reason: error.message || "missing_run_evidence" };
  }

  const sha = typeof run.head_sha === "string" ? run.head_sha : "";
  const identityError = verifyWorkflowRun(api, run, workflow, { runId, attempt, branch });
  if (identityError) return { eligible: false, sha, reason: identityError, run };
  const latestIdentityError = verifyWorkflowRun(api, latest, workflow, { runId, attempt, branch });
  if (latestIdentityError) return { eligible: false, sha, reason: latestIdentityError, run };
  if (!isFresh(run, now)) return { eligible: false, sha, reason: "stale_regression_evidence", run };

  try {
    if (!mainAncestor(api, sha)) return { eligible: false, sha, reason: "sha_not_on_main", run };
  } catch {
    return { eligible: false, sha, reason: "main_ancestry_unavailable", run };
  }

  let jobs;
  try {
    jobs = fetchAllPages(api, `actions/runs/${runId}/attempts/${attempt}/jobs`, "jobs");
  } catch {
    return { eligible: false, sha, reason: "missing_jobs_evidence", run };
  }
  const jobError = validateFullNightlyJobs(jobs, run.event);
  if (jobError) {
    if (run.event === "schedule" && duplicateSchedule(jobs)) {
      return { eligible: false, sha, reason: "duplicate_schedule", run, jobs };
    }
    if (run.event === "schedule" && run.conclusion === "success" && isExpectedAuditOnlyNightlyJobs(jobs)) {
      return { eligible: false, sha, reason: "expected_audit_only", run, jobs };
    }
    return { eligible: false, sha, reason: jobError, run, jobs };
  }
  return {
    eligible: true,
    sha,
    reason: "full_regression_passed",
    regression_id: String(runId),
    attempt: Number(attempt),
    run,
    jobs,
  };
}

/** Qualify automatic scheduled evidence or an explicitly selected manual regression. */
export function qualifyNightlyRegression({ api, repository, event, ref = "", runId, attempt, now = Date.now() }) {
  const result = {
    eligible: false,
    sha: "",
    reason: "unsupported_request_event",
    regression_id: String(runId ?? ""),
    attempt: Number(attempt) || 0,
  };
  if (repository !== NIGHTLY_REPOSITORY) return { ...result, reason: "repository_mismatch" };
  if (event === "workflow_dispatch" && ref !== "refs/heads/main") {
    return { ...result, reason: "packaging_dispatch_must_target_main" };
  }
  if (event !== "workflow_run" && event !== "workflow_dispatch") return result;

  const verified = verifyNightlyAttempt(api, { runId, attempt, now });
  if (!verified.sha) return { ...result, reason: verified.reason };
  if (!verified.eligible) return { ...result, sha: verified.sha, reason: verified.reason };

  if (event === "workflow_run") {
    if (verified.run.event !== "schedule") {
      return { ...result, sha: verified.sha, reason: "manual_requires_explicit_packaging_request" };
    }
    return { ...result, ...verified, eligible: true, reason: "eligible_daily_schedule" };
  }

  if (!["schedule", "workflow_dispatch"].includes(verified.run.event)) {
    return { ...result, sha: verified.sha, reason: "explicit_request_requires_nightly_regression" };
  }
  return { ...result, ...verified, eligible: true, reason: "eligible_explicit_regression_request" };
}

/** Find the newest fresh full scheduled baseline or manually packaged full regression. */
export function findLastSuccessfulNightlySha(api, branch = "main", now = Date.now()) {
  try {
    const workflow = requireWorkflow(api, "nightly.yml");
    const since = encodeURIComponent(`>=${new Date(now - NIGHTLY_EVIDENCE_MAX_AGE_MS - 86400000).toISOString()}`);
    const runs = fetchAllPages(
      api,
      `actions/workflows/${workflow.id}/runs?branch=${encodeURIComponent(branch)}&status=success&created=${since}`,
      "workflow_runs",
    )
      .filter((run) => run?.head_branch === branch && run?.conclusion === "success" && isFresh(run, now))
      .sort((a, b) => Date.parse(b.updated_at ?? "") - Date.parse(a.updated_at ?? ""));
    let buildWorkflow = null;
    try {
      buildWorkflow = requireWorkflow(api, "nightly-build.yml");
    } catch {
      // Scheduled baselines remain usable before the packaging workflow is installed.
    }
    let buildRuns = [];
    let buildHistoryKnown = false;
    if (buildWorkflow) {
      try {
        buildRuns = fetchAllPages(
          api,
          `actions/workflows/${buildWorkflow.id}/runs?branch=${encodeURIComponent(branch)}&created=${since}`,
          "workflow_runs",
        ).filter((run) => run?.head_branch === branch);
        buildHistoryKnown = true;
      } catch {
        buildRuns = [];
      }
    }

    const jobsByBuildRun = new Map();
    const manualIsVerified = (run, attempt, sha) => {
      if (!buildWorkflow) return false;
      const expectedName = manualVerificationJobName(run.id, attempt, sha);
      for (const buildRun of buildRuns) {
        if (
          buildRun.event !== "workflow_dispatch" ||
          buildRun.status !== "completed" ||
          buildRun.workflow_id !== buildWorkflow.id ||
          !workflowPathMatches(buildRun.path, buildWorkflow.path) ||
          buildRun.repository?.full_name !== NIGHTLY_REPOSITORY ||
          buildRun.head_repository?.full_name !== NIGHTLY_REPOSITORY
        )
          continue;
        const buildAttempt = Number(buildRun.run_attempt);
        if (!Number.isInteger(buildAttempt) || buildAttempt < 1) continue;
        const key = `${buildRun.id}.${buildAttempt}`;
        let jobs = jobsByBuildRun.get(key);
        if (!jobs) {
          try {
            jobs = buildAttemptEvidence(api, buildRun).evidence;
            jobsByBuildRun.set(key, jobs);
          } catch {
            jobs = [];
            jobsByBuildRun.set(key, jobs);
          }
        }
        if (verifyJobEvidence(jobs, expectedName).ok) return true;
      }
      return false;
    };

    for (const candidate of runs) {
      const attempt = Number(candidate.run_attempt);
      if (!Number.isInteger(attempt) || attempt < 1) continue;
      let verified;
      try {
        verified = verifyNightlyAttempt(api, { runId: candidate.id, attempt, branch, now });
      } catch {
        continue;
      }
      if (!verified.eligible) continue;
      if (verified.run.event === "schedule") {
        const title = `Nightly Build regression ${candidate.id}.${attempt}`;
        if (!buildHistoryKnown || buildRuns.some((build) => build.display_title === title)) return verified.sha;
        return null;
      }
      if (verified.run.event === "workflow_dispatch" && manualIsVerified(verified.run, attempt, verified.sha))
        return verified.sha;
    }
  } catch {
    return null;
  }
  return null;
}

function outputValue(value) {
  return String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

export function formatQualificationOutputs(result) {
  return [
    `eligible=${result.eligible ? "true" : "false"}`,
    `sha=${outputValue(result.sha)}`,
    `reason=${outputValue(result.reason)}`,
    `regression_id=${outputValue(result.regression_id)}`,
    `attempt=${outputValue(result.attempt)}`,
    "",
  ].join("\n");
}

export function createGhApi(repo, token, execFile = execFileSync) {
  return (path) =>
    JSON.parse(
      execFile("gh", ["api", `repos/${repo}/${path}`], {
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GH_TOKEN: token },
      }),
    );
}

if (import.meta.main) {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY || "";
  const result = qualifyNightlyRegression({
    api:
      repo === NIGHTLY_REPOSITORY && env.GH_TOKEN
        ? createGhApi(repo, env.GH_TOKEN)
        : () => {
            throw new Error("missing GitHub API credentials");
          },
    repository: repo,
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF || "",
    runId: env.RUN_ID,
    attempt: env.RUN_ATTEMPT,
  });
  const outputs = formatQualificationOutputs(result);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs);
  console.log(
    JSON.stringify({
      eligible: result.eligible,
      sha: result.sha,
      reason: result.reason,
      regression_id: result.regression_id,
      attempt: result.attempt,
    }),
  );
  const expectedSkip =
    env.GITHUB_EVENT_NAME === "workflow_run" && ["expected_audit_only", "duplicate_schedule"].includes(result.reason);
  if (!result.eligible && !expectedSkip) {
    process.exitCode = 1;
  }
}
