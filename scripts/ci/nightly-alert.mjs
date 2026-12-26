import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { classifyFailedJobs } from "./nightly-gate.mjs";
import {
  buildAttemptEvidence,
  createGhApi,
  distributionJobName,
  fetchAllPages,
  isExpectedAuditOnlyNightlyJobs,
  manualVerificationJobName,
  NIGHTLY_BUILD_WORKFLOW_PATH,
  NIGHTLY_REPOSITORY,
  NIGHTLY_WORKFLOW_PATH,
  publicCheckJobName,
  qualifyNightlyRegression,
  validateFullNightlyJobs,
} from "./nightly-qualify.mjs";
import {
  buildNightlyStatusReport,
  collectNightlyEvidence,
  nightlyDeadlineStatus,
  scheduledRunsBySlot,
  scheduledSlot,
} from "./nightly-status.mjs";

import { missedHostedMac } from "./release-capacity.mjs";

const ISSUE_TITLE = "Nightly CI failed";
const BUILD_ISSUE_TITLE = "Nightly delivery failed";
const MISSED_ISSUE_TITLE = "Nightly deadline missed";
const ISSUE_LABEL = "ci-nightly";
const VERIFY_JOB_RE = /^Verify Nightly (\d+)\.(\d+) ([0-9a-f]{40})$/;
const BUILD_RUN_TITLE_RE = /^Nightly Build regression ([1-9]\d*)\.([1-9]\d*)$/;
export const MAX_AUTOMATIC_RECOVERY_ATTEMPTS = 3;

function workflowPathMatches(actual, expected) {
  return actual === expected || (typeof actual === "string" && actual.startsWith(`${expected}@`));
}

function matchingWorkflowJob(jobs, pattern) {
  const matches = (jobs ?? []).filter((job) => pattern.test(job?.name ?? ""));
  return matches.length === 1 ? matches[0] : null;
}

export function decideNightlyAlert({ workflowPath, run, jobs = [], qualification = null }) {
  if (workflowPath === NIGHTLY_WORKFLOW_PATH) {
    if (run?.event !== "schedule" || run?.head_branch !== "main")
      return { action: "ignore", reason: "non-scheduled-run" };
    if (run.conclusion !== "success") return { action: "failure", reason: "scheduled-regression-failed" };
    if (qualification?.reason === "duplicate_schedule") return { action: "ignore", reason: "duplicate-schedule" };
    if (qualification?.eligible) return { action: "resolve", reason: "eligible-full-scheduled-regression-passed" };
    if (qualification?.expectedAuditOnly || qualification?.reason === "expected_audit_only") {
      return { action: "ignore", reason: "expected-audit-only-run" };
    }
    return { action: "failure", reason: qualification?.reason || "scheduled-regression-evidence-incomplete" };
  }

  if (workflowPath !== NIGHTLY_BUILD_WORKFLOW_PATH || run?.head_branch !== "main") {
    return { action: "ignore", reason: "non-nightly-build-run" };
  }
  if (run.event !== "workflow_dispatch" && run.event !== "workflow_run") {
    return { action: "failure", reason: "unexpected-nightly-build-event" };
  }
  if (qualification?.expectedAuditOnly && run.event === "workflow_run" && run.conclusion === "success") {
    return { action: "ignore", reason: "expected-audit-only-run" };
  }
  if (qualification?.reason === "duplicate_schedule" && run.event === "workflow_run" && run.conclusion === "success")
    return { action: "ignore", reason: "duplicate-schedule" };
  if (!qualification?.eligible) {
    return { action: "failure", reason: qualification?.reason || "nightly-build-qualification-failed" };
  }
  if (run.conclusion !== "success") return { action: "failure", reason: "nightly-build-failed" };

  const verify = matchingWorkflowJob(
    jobs,
    new RegExp(
      `^${escapeRegex(manualVerificationJobName(qualification.regression_id, qualification.attempt, qualification.sha))}$`,
    ),
  );
  const distribute = matchingWorkflowJob(
    jobs,
    new RegExp(
      `^${escapeRegex(distributionJobName(qualification.regression_id, qualification.attempt, qualification.sha))}$`,
    ),
  );
  const publicCheck = matchingWorkflowJob(
    jobs,
    new RegExp(
      `^${escapeRegex(publicCheckJobName(qualification.regression_id, qualification.attempt, qualification.sha))}$`,
    ),
  );
  if (
    jobs.some(
      (job) =>
        job.name === "Nightly duplicate or superseded" && job.conclusion === "success" && job.status === "completed",
    ) &&
    [verify, distribute, publicCheck].every((job) => job?.conclusion === "skipped")
  )
    return { action: "ignore", reason: "already-handled-or-superseded" };
  if (!verify || verify.status !== "completed" || verify.conclusion !== "success") {
    return { action: "failure", reason: "missing_or_failed_verification_evidence" };
  }
  if (!distribute || !publicCheck) return { action: "failure", reason: "missing_public_check_evidence" };
  if (distribute.status !== "completed" || publicCheck.status !== "completed") {
    return { action: "failure", reason: "incomplete_distribution_evidence" };
  }
  if (distribute.conclusion === "skipped" && publicCheck.conclusion === "skipped") {
    return { action: "resolve", reason: "verified-internal-only" };
  }
  if (distribute.conclusion !== "success") {
    return { action: "failure", reason: "distribution_failed" };
  }
  if (publicCheck.conclusion !== "success") {
    return {
      action: "failure",
      reason: publicCheck.conclusion === "skipped" ? "missing_public_check_evidence" : "public_check_failed",
    };
  }
  return { action: "resolve", reason: "public-download-verified" };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runGh(args, token, input) {
  return execFileSync("gh", args, {
    input,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GH_TOKEN: token },
  });
}

function renderFailureBody(run, jobs, qualification = null, decision = null) {
  const { infraCapacity, codeFailures } = classifyFailedJobs(jobs);
  const workflow = workflowPathMatches(run.path, NIGHTLY_BUILD_WORKFLOW_PATH) ? "Nightly Build" : "Nightly CI";
  const lines = [
    `${workflow} (${run.event}) finished with **${run.conclusion ?? "unknown"}** on \`${run.head_sha ?? "unknown"}\`.`,
    "",
    `- Run: ${run.html_url ?? "unavailable"}`,
    `- Attempt: ${run.run_attempt ?? "unknown"}`,
    ...(qualification?.regression_id
      ? [
          `- Source regression: ${qualification.regression_id}.${qualification.attempt} · \`${qualification.sha || "unknown"}\``,
        ]
      : []),
    ...(decision?.reason ? [`- Evidence decision: ${decision.reason}`] : []),
    "",
  ];
  if (infraCapacity.length && !codeFailures.length) {
    lines.push(
      "> A GitHub-hosted runner was unavailable. Review the failed attempt and any distribution receipts before retrying.",
      "",
    );
  }
  if (codeFailures.length) {
    lines.push(
      "### Failed checks",
      "",
      ...codeFailures.map((job) => {
        const steps = jobs.find((item) => item.html_url === job.url)?.steps ?? [];
        const failed = steps.filter((step) => step.conclusion === "failure").map((step) => step.name);
        return `- [${job.name}](${job.url}) (${job.conclusion})${failed.length ? ` · ${failed.join(", ")}` : ""}`;
      }),
      "",
    );
  }
  if (infraCapacity.length) {
    lines.push(
      "### Runner capacity / unacquired jobs",
      "",
      ...infraCapacity.map((job) => `- ${job.name} (${job.conclusion}): ${job.url}`),
      "",
    );
  }
  if (!codeFailures.length && !infraCapacity.length)
    lines.push("### Details", "", "Inspect the run for the missing or failed Nightly evidence.", "");
  return lines.join("\n");
}

const actionsBot = "github-actions[bot]";

function trackingIssue(repo, title, gh) {
  const path = `repos/${repo}/issues`;
  let closed;
  for (let page = 1; ; page++) {
    const issues = JSON.parse(gh(["api", `${path}?state=all&labels=${ISSUE_LABEL}&per_page=100&page=${page}`]));
    if (!Array.isArray(issues)) throw new Error("Missing Nightly issue list");
    for (const issue of issues) {
      if (issue.pull_request || issue.title !== title || issue.user?.login !== actionsBot) continue;
      if (issue.state === "open") return issue;
      // The API lists newest first. Never reach past a manual closure to reopen an older issue.
      if (issue.state === "closed") closed ??= issue;
    }
    if (issues.length < 100) return closed;
  }
}

// Queue order can differ from source order. Persist the last handled run (or
// scheduled slot) with the diagnosis so delayed events cannot undo a recovery.
function issueOrder(run) {
  const created = new Date(run.created_at).toISOString();
  return `${created}/${String(run.id).padStart(16, "0")}/${String(run.run_attempt).padStart(9, "0")}`;
}

export function syncNightlyIssue({ repo, title, run, slot, failure, recovery }, gh) {
  const order = slot ?? issueOrder(run);
  const issue = trackingIssue(repo, title, gh);
  const closing = Boolean(recovery);
  if (closing && issue?.state !== "open") return;
  const previous = issue?.body ?? "";
  const marker = /^<!-- nightly-alert ([^\n]+) -->\n/;
  const last =
    previous.match(marker)?.[1] ??
    (slot &&
      previous.match(
        /^Nightly did not produce a completed scheduled result by the deadline for (\d{4}-\d\d-\d\d \d\d:\d\d)\./,
      )?.[1]);
  if (last && (order < last || (order === last && !closing))) return;

  let target = issue;
  if (issue?.state === "closed") {
    // The list endpoint can omit closed_by. Verify who closed the exact issue.
    const detail = JSON.parse(gh(["api", `repos/${repo}/issues/${issue.number}`]));
    if (detail.state !== "closed" || detail.title !== title || detail.user?.login !== actionsBot)
      throw new Error("Nightly tracker changed during reconciliation");
    if (!slot && Date.parse(run?.updated_at) <= Date.parse(detail.closed_at)) return;
    if (detail.closed_by?.login !== actionsBot || detail.state_reason !== "completed" || detail.locked) target = null;
  }
  const description = closing ? `${recovery}\n\n${previous.replace(marker, "")}` : failure;
  const body = `<!-- nightly-alert ${order} -->\n${description}`;
  if (target) {
    const change = { body };
    if (closing) Object.assign(change, { state: "closed", state_reason: "completed" });
    else if (target.state === "closed") Object.assign(change, { state: "open", state_reason: "reopened" });
    gh(["api", "--method", "PATCH", `repos/${repo}/issues/${target.number}`, "--input", "-"], JSON.stringify(change));
    return;
  }
  gh([
    "label",
    "create",
    ISSUE_LABEL,
    "--repo",
    repo,
    "--color",
    "d93f0b",
    "--description",
    "Automated alert for nightly CI failures",
    "--force",
  ]);
  gh(
    ["api", "--method", "POST", `repos/${repo}/issues`, "--input", "-"],
    JSON.stringify({ title, body, labels: [ISSUE_LABEL] }),
  );
}

// Only known pre-signing work is safe to replay unattended. An unknown failure can include
// signing, policy checks, withdrawn files or a switch whose outcome is still uncertain.
const repeatableSteps = new Set([
  "Install dependencies (locked prebuilds on macOS/Windows)",
  "Install Linux native build and packaging dependencies",
  "Build Computer driver and Windows UIA helper",
  "Stage pinned uv, uvx, and ripgrep from runtime-pins.json",
  "Prepare Desktop bundle resources",
  "Build same-origin Web and Desktop JS",
  "Build the remote Nightly PWA from the pinned revision",
  "Install dependencies and verify native addons",
  "Pack native Host archive and smoke-test offline install",
  "Pack and smoke-test portable Linux Host",
  "Install workspace dependencies",
  "Set up Java 21",
  "Set up Android SDK",
]);
function repeatableBuildFailure(job) {
  if (
    !/^(?:package \/(?: Desktop \((?:mac-(?:arm64|x64)|win-x64|linux-x64)\)| Host \([a-z0-9-]+\)| Build shared Web, Desktop JS, and developer npm packages)|android \/ Build Nightly Android APK)$/.test(
      job.name,
    )
  )
    return false;
  const failed = job.steps?.filter((step) => !["success", "skipped"].includes(step.conclusion));
  return failed?.length === 1 && failed[0].conclusion === "failure" && repeatableSteps.has(failed[0].name);
}

export function canAutomaticallyRetryNightlyBuild({
  run,
  jobs,
  previousAttemptJobs = [],
  qualification,
  mainSha,
  api,
}) {
  if (
    !run ||
    run.status !== "completed" ||
    run.conclusion !== "failure" ||
    run.event !== "workflow_run" ||
    qualification?.run?.event !== "schedule" ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1 ||
    Number(run.run_attempt) >= MAX_AUTOMATIC_RECOVERY_ATTEMPTS ||
    !qualification?.eligible ||
    !qualification.sha ||
    qualification.sha !== mainSha ||
    !Array.isArray(jobs)
  ) {
    return false;
  }
  if (jobs.some((job) => !job || job.status !== "completed")) return false;
  const failedJobs = jobs.filter((job) => !["success", "skipped"].includes(job.conclusion));
  if (!failedJobs.length) return false;
  const checkName = publicCheckJobName(qualification.regression_id, qualification.attempt, qualification.sha);
  const distributionName = distributionJobName(qualification.regression_id, qualification.attempt, qualification.sha);
  const onlyPublicCheckFailed =
    failedJobs.length === 1 && failedJobs[0].name === checkName && failedJobs[0].conclusion === "failure";
  const distributionSucceeded = [...previousAttemptJobs, ...jobs].some(
    (job) => job?.name === distributionName && job.status === "completed" && job.conclusion === "success",
  );
  if (distributionSucceeded) {
    const verifyName = manualVerificationJobName(qualification.regression_id, qualification.attempt, qualification.sha);
    return (
      onlyPublicCheckFailed &&
      [...previousAttemptJobs, ...jobs].some(
        (job) => job.name === verifyName && job.status === "completed" && job.conclusion === "success",
      )
    );
  }
  if (failedJobs.some((job) => job.conclusion === "cancelled")) {
    return !!api && failedJobs.every((job) => missedHostedMac(api, run, job));
  }
  return failedJobs.every((job) => job.conclusion === "failure" && repeatableBuildFailure(job));
}

export function verifyBuildWorkflowRun(api, run, jobs) {
  const workflow = api(`actions/workflows/${NIGHTLY_BUILD_WORKFLOW_PATH.split("/").at(-1)}`);
  if (!workflow?.id || workflow.path !== NIGHTLY_BUILD_WORKFLOW_PATH) return null;
  if (run?.workflow_id !== workflow.id || !workflowPathMatches(run.path, workflow.path) || run.head_branch !== "main")
    return null;
  const verificationJobs = (jobs ?? []).filter((job) => VERIFY_JOB_RE.test(job?.name ?? ""));
  if (verificationJobs.length > 1) return null;
  const match = verificationJobs[0]?.name?.match(VERIFY_JOB_RE);
  if (match && run.display_title && run.display_title !== `Nightly Build regression ${match[1]}.${match[2]}`)
    return null;
  if (match) return { verify: verificationJobs[0], regressionId: match[1], attempt: Number(match[2]), sha: match[3] };
  const titleMatch = (run.display_title ?? run.name ?? "").match(BUILD_RUN_TITLE_RE);
  if (!titleMatch) return null;
  return { verify: null, regressionId: titleMatch[1], attempt: Number(titleMatch[2]), sha: "" };
}

const regressionSetupSteps = new Set([
  "Set up job",
  "Run actions/checkout@v7",
  "Run actions/setup-node@v7",
  "Run actions/cache@v6",
  "Run actions/cache/restore@v6",
  "Cache Rust build artifacts",
  "Post Cache Rust build artifacts",
  "Run actions/download-artifact@v8",
  "Run actions/upload-artifact@v7",
  "Share the mobile bundle with native jobs",
]);

export function retryableRegression(run, jobs) {
  if (
    run.event !== "schedule" ||
    run.head_branch !== "main" ||
    run.status !== "completed" ||
    run.conclusion !== "failure" ||
    run.run_attempt !== 1 ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    !Array.isArray(jobs) ||
    !jobs.every((job) => job?.status === "completed")
  )
    return false;
  const failures = jobs.filter((job) => !["success", "skipped"].includes(job.conclusion));
  if (!failures.length) return false;
  return failures.every((job) => {
    if (!Array.isArray(job.steps)) return false;
    if (job.conclusion === "cancelled") return job.runner_id === 0 && !job.runner_name && job.steps.length === 0;
    if (job.conclusion !== "failure") return false;
    const failed = job.steps.filter((step) => !["success", "skipped"].includes(step.conclusion));
    if (failed.length !== 1 || failed[0].conclusion !== "failure") return false;
    if (job.name === "Nightly gate" && failed[0].name === "Require every selected Nightly check") {
      return failures.some((cause) => cause.name !== "Nightly gate");
    }
    return regressionSetupSteps.has(failed[0].name);
  });
}

/** A delayed workflow_run notification can miss a failed build. At the deadline,
 * inspect the last full regression even when today's run only audited dependencies.
 * Never issue a fresh dispatch, or pass an older build over a newer intervention. */
export function scheduledRecoveryTarget({ nightlyRuns, nightlyJobsByRun, buildRunEvidence }, mainSha) {
  if (!buildRunEvidence.available) throw new Error("Nightly Build history unavailable");
  const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);
  const scheduled = [...scheduledRunsBySlot(nightlyRuns).values()]
    .filter((run) => run.head_sha === mainSha)
    .sort(newestFirst);
  for (const source of scheduled) {
    if (source.status !== "completed" || source.conclusion !== "success") return null;
    const jobs = nightlyJobsByRun.get(`${source.id}.${source.run_attempt}`);
    if (isExpectedAuditOnlyNightlyJobs(jobs)) continue;
    if (validateFullNightlyJobs(jobs, source.event)) return null;
    const title = `Nightly Build regression ${source.id}.${source.run_attempt}`;
    const candidates = buildRunEvidence.runs
      .map(({ run }) => run)
      .filter(
        (run) =>
          run.display_title === title ||
          (run.event === "workflow_dispatch" && Date.parse(run.created_at) >= Date.parse(source.created_at)),
      )
      .sort(newestFirst);
    const build = candidates[0];
    if (
      !build ||
      build.event !== "workflow_run" ||
      build.status !== "completed" ||
      build.conclusion !== "failure" ||
      build.run_attempt >= MAX_AUTOMATIC_RECOVERY_ATTEMPTS ||
      build.head_sha !== mainSha
    )
      return null;
    return build;
  }
  return null;
}

export function runNightlyAlert({
  api,
  repo,
  currentRunId,
  currentAttempt,
  event = "workflow_run",
  now = Date.now(),
  rerunFailedJobs = null,
  collectEvidence = collectNightlyEvidence,
  gh = (args, input) => runGh(args, process.env.GH_TOKEN, input),
  recordFailure = (failure, title, run, slot) => syncNightlyIssue({ repo, title, run, slot, failure }, gh),
  recordRecovery = (run, reason, title, slot) =>
    syncNightlyIssue(
      {
        repo,
        title,
        run,
        slot,
        recovery: slot
          ? `Scheduled result received for ${slot} SGT (${run.conclusion}): ${run.html_url}`
          : `Recovered on attempt ${run.run_attempt} (${reason}): ${run.html_url}`,
      },
      gh,
    ),
}) {
  if (repo !== NIGHTLY_REPOSITORY) throw new Error("Untrusted Nightly alert repository");
  // Workflow notifications only need their own attempt. Keep the 14-day history
  // scan off the critical path of failures and safe retries.
  const summary = [];
  if (event === "schedule") {
    const history = collectEvidence(api, { now });
    const deadline = nightlyDeadlineStatus(history, now);
    const report = buildNightlyStatusReport(history);
    summary.push(
      report,
      `### Scheduled Nightly result\n\n- Slot: ${deadline.day} SGT\n- Status: ${deadline.state} (${deadline.reason})`,
    );
    if (deadline.state === "missed") {
      const body = [
        `Nightly has no completed result for ${deadline.day} SGT after the full slot and 90 minutes of grace.`,
        "",
        `Last observation: ${deadline.reason}.`,
        ...(deadline.run ? [`Run: ${deadline.run.html_url}`] : []),
        "",
        report,
      ].join("\n");
      recordFailure(body, MISSED_ISSUE_TITLE, deadline.run, deadline.day);
      summary.push("The scheduled deadline was missed. Updated the tracking issue.");
    } else {
      recordRecovery(deadline.run, "scheduled result received", MISSED_ISSUE_TITLE, deadline.day);
    }
    const mainSha = api("commits/main")?.sha;
    if (!/^[0-9a-f]{40}$/.test(mainSha)) throw new Error("Missing main revision for scheduled recovery");
    const candidate = scheduledRecoveryTarget(history, mainSha);
    if (candidate)
      summary.push(
        runNightlyAlert({
          api,
          repo,
          currentRunId: candidate.id,
          currentAttempt: candidate.run_attempt,
          now,
          rerunFailedJobs,
          recordFailure,
          recordRecovery,
        }),
      );
    return summary.join("\n");
  }

  if (event !== "workflow_run") throw new Error(`Unexpected alert event: ${event}`);
  if (!/^\d+$/.test(String(currentRunId ?? "")) || !/^\d+$/.test(String(currentAttempt ?? ""))) {
    throw new Error("Missing source workflow run identity");
  }
  const nightlyWorkflow = api("actions/workflows/nightly.yml");
  if (!nightlyWorkflow?.id || nightlyWorkflow.path !== NIGHTLY_WORKFLOW_PATH) {
    throw new Error("Untrusted Nightly workflow identity");
  }
  const current = api(`actions/runs/${currentRunId}/attempts/${currentAttempt}`);
  const latest = api(`actions/runs/${currentRunId}`);
  if (
    !current ||
    !latest ||
    typeof current.id !== "number" ||
    typeof current.run_attempt !== "number" ||
    typeof current.head_sha !== "string" ||
    !current.repository ||
    !current.head_repository
  ) {
    throw new Error("Nightly alert run evidence is incomplete");
  }
  if (current.repository.full_name !== repo || current.head_repository.full_name !== repo) {
    throw new Error("Untrusted Nightly alert run source");
  }
  if (
    Number(current.id) !== Number(currentRunId) ||
    Number(current.run_attempt) !== Number(currentAttempt) ||
    Number(latest.run_attempt) !== Number(current.run_attempt) ||
    latest.head_sha !== current.head_sha
  ) {
    return [...summary, "Ignored a superseded run attempt."].join("\n");
  }
  if (current.status !== "completed" || current.head_branch !== "main") {
    throw new Error("Nightly alert run did not complete on main");
  }

  let workflowPath = null;
  const buildWorkflow = api("actions/workflows/nightly-build.yml");
  if (current.workflow_id === nightlyWorkflow.id && workflowPathMatches(current.path, NIGHTLY_WORKFLOW_PATH)) {
    workflowPath = NIGHTLY_WORKFLOW_PATH;
  } else if (
    buildWorkflow?.id &&
    current.workflow_id === buildWorkflow.id &&
    workflowPathMatches(current.path, NIGHTLY_BUILD_WORKFLOW_PATH)
  ) {
    workflowPath = NIGHTLY_BUILD_WORKFLOW_PATH;
  } else {
    throw new Error("Unexpected Nightly alert workflow identity");
  }

  const packaging = workflowPath === NIGHTLY_BUILD_WORKFLOW_PATH;
  const issueTitle = packaging ? BUILD_ISSUE_TITLE : ISSUE_TITLE;
  const { jobs, evidence } = packaging
    ? buildAttemptEvidence(api, current)
    : {
        jobs: fetchAllPages(api, `actions/runs/${currentRunId}/attempts/${currentAttempt}/jobs`, "jobs"),
        evidence: null,
      };
  let qualification = null;
  if (workflowPath === NIGHTLY_WORKFLOW_PATH) {
    qualification = qualifyNightlyRegression({
      api,
      repository: repo,
      event: "workflow_run",
      runId: currentRunId,
      attempt: currentAttempt,
      now,
    });
    qualification.expectedAuditOnly = qualification.reason === "expected_audit_only";
  } else {
    const selected = verifyBuildWorkflowRun(api, current, evidence);
    if (selected) {
      if (
        current.event === "workflow_run" &&
        ["success", "skipped"].includes(current.conclusion) &&
        jobs.length &&
        jobs.every((job) => job.status === "completed" && job.conclusion === "skipped")
      ) {
        const source = api(`actions/runs/${selected.regressionId}/attempts/${selected.attempt}`);
        if (
          source?.workflow_id === nightlyWorkflow.id &&
          String(source.id) === selected.regressionId &&
          source.run_attempt === selected.attempt &&
          workflowPathMatches(source.path, nightlyWorkflow.path) &&
          source.repository?.full_name === repo &&
          source.head_repository?.full_name === repo &&
          source.head_branch === "main" &&
          source.status === "completed" &&
          (source.event === "workflow_dispatch" ||
            (source.event === "schedule" && ["failure", "cancelled", "timed_out"].includes(source.conclusion)))
        )
          return [...summary, "No automatic packaging was requested for this regression."].join("\n");
      }
      qualification = qualifyNightlyRegression({
        api,
        repository: repo,
        event: "workflow_dispatch",
        ref: "refs/heads/main",
        runId: selected.regressionId,
        attempt: selected.attempt,
        now,
      });
      qualification.expectedAuditOnly = qualification.reason === "expected_audit_only";
      if (selected.sha && qualification.sha !== selected.sha) {
        qualification = { ...qualification, eligible: false, expectedAuditOnly: false, reason: "source_sha_mismatch" };
      }
    }
  }

  const decision = decideNightlyAlert({ workflowPath, run: current, jobs: evidence ?? jobs, qualification });
  summary.push(`### Recovery alert decision\n\n- Action: \`${decision.action}\`\n- Reason: \`${decision.reason}\`\n`);
  let retried = false;
  let recoveryNote;
  if (decision.action === "failure") {
    try {
      const retryRegression =
        !packaging &&
        retryableRegression(current, jobs) &&
        latest.status === "completed" &&
        latest.conclusion === "failure" &&
        api("commits/main")?.sha === current.head_sha;
      let retryBuild = false;
      if (packaging && qualification?.eligible) {
        const mainSha = api("commits/main")?.sha;
        if (!/^[0-9a-f]{40}$/.test(mainSha))
          throw new Error("Unable to verify the current main SHA before Nightly recovery");
        if (current.event === "workflow_run" && qualification.sha !== mainSha) {
          recoveryNote = `Automatic retry withheld. The scheduled source is no longer the tip of main (\`${mainSha}\`). The next scheduled run will evaluate the new revision.`;
          summary.push(recoveryNote);
        }
        retryBuild = canAutomaticallyRetryNightlyBuild({
          api,
          run: current,
          jobs,
          previousAttemptJobs: evidence.slice(jobs.length),
          qualification,
          mainSha,
        });
      }
      if (retryRegression || retryBuild) {
        if (!rerunFailedJobs) throw new Error("Automatic Nightly recovery is unavailable");
        rerunFailedJobs(currentRunId);
        retried = true;
        summary.push(
          retryRegression
            ? "Retried failed regression infrastructure jobs once at the unchanged main revision."
            : `Started bounded recovery attempt ${Number(currentAttempt) + 1}/${MAX_AUTOMATIC_RECOVERY_ATTEMPTS} for ${qualification.regression_id}.${qualification.attempt} at the unchanged main SHA. GitHub reruns failed jobs only; a successful distribution job is preserved.`,
        );
      }
    } finally {
      // A successful retry request gets its own completion event. A rejected or
      // uncertain request must leave the original failure visible.
      if (!retried) {
        const body = renderFailureBody(current, jobs, qualification, decision);
        recordFailure(recoveryNote ? `${body}\n\n${recoveryNote}` : body, issueTitle, current);
      }
    }
  }

  // Close a missing-result tracker when the late result arrives. A full
  // regression still needs its build, and manual work never fills a slot.
  const scheduledSource = packaging ? qualification?.run : current;
  const terminal = ["failure", "cancelled", "timed_out"].includes(current.conclusion);
  const resultReceived = packaging
    ? current.event === "workflow_run" && qualification?.eligible && (terminal || decision.action !== "failure")
    : terminal || qualification?.expectedAuditOnly;
  if (!retried && scheduledSource?.event === "schedule" && resultReceived) {
    recordRecovery(current, "scheduled result received", MISSED_ISSUE_TITLE, scheduledSlot(scheduledSource));
  }

  if (decision.action === "resolve") {
    // The newest trigger may have done no work or have a different SHA.
    const recent = api(
      `actions/workflows/${nightlyWorkflow.id}/runs?event=schedule&branch=main&per_page=100`,
    ).workflow_runs;
    const scheduled = [...scheduledRunsBySlot(recent).values()].sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    )[0];
    if (scheduled?.conclusion !== "success" || scheduled.head_sha !== qualification.sha) {
      summary.push("Kept the alert open because the latest scheduled result does not confirm this revision.");
    } else {
      if (!packaging || current.event === "workflow_run") recordRecovery(current, decision.reason, issueTitle);
    }
  }
  return summary.join("\n");
}

if (import.meta.main) {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY || "";
  const token = env.GH_TOKEN || "";
  const api =
    repo === NIGHTLY_REPOSITORY && token
      ? createGhApi(repo, token)
      : () => {
          throw new Error("missing GitHub API credentials");
        };
  let output = "";
  try {
    if (repo !== NIGHTLY_REPOSITORY || !token) throw new Error("expected repository or GitHub API credentials missing");
    output = runNightlyAlert({
      api,
      repo,
      currentRunId: env.SOURCE_RUN_ID,
      currentAttempt: env.SOURCE_RUN_ATTEMPT,
      event: env.GITHUB_EVENT_NAME,
      rerunFailedJobs: (runId) =>
        runGh(["api", "--method", "POST", `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`], token),
    });
    if (output.includes("The scheduled deadline was missed")) process.exitCode = 1;
  } catch (error) {
    output = `### Nightly recovery alert\n\nStatus processing failed closed: ${String(error.message || "GitHub API error").replace(/[\r\n]/g, " ")}\n`;
    process.exitCode = 1;
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, output);
  else console.log(output);
}
