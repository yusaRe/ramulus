import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createGhApi, fetchAllPages, NIGHTLY_REPOSITORY } from "./nightly-qualify.mjs";

const hostedMacs = new Map([
  ["package / Desktop (mac-arm64)", "macos-15"],
  ["package / Desktop (mac-x64)", "macos-15-intel"],
  ["package / Host (darwin-arm64)", "macos-15"],
  ["package / Host (darwin-x64)", "macos-15-intel"],
]);
const iosBuild = "Build iOS (Simulator / Signed Archive)";
const capacityFailure = "The job was not acquired by Runner of type hosted even after multiple attempts";

// A cancelled check can also mean a deliberate stop. Require GitHub's own
// acquisition failure on this exact job, before a runner or any steps existed.
export function missedHostedMac(api, run, job, mobile = false) {
  const label = mobile ? (job.name === iosBuild ? "macos-15" : null) : hostedMacs.get(job.name);
  if (
    !label ||
    !Number.isSafeInteger(job.id) ||
    job.id <= 0 ||
    job.run_id !== run.id ||
    job.run_attempt !== run.run_attempt ||
    job.head_sha !== run.head_sha ||
    job.status !== "completed" ||
    job.conclusion !== "cancelled" ||
    job.runner_id !== 0 ||
    job.runner_name !== "" ||
    !Array.isArray(job.labels) ||
    job.labels.length !== 1 ||
    job.labels[0] !== label ||
    !Array.isArray(job.steps) ||
    job.steps.length !== 0
  )
    return false;
  const annotations = api(`check-runs/${job.id}/annotations`);
  return (
    Array.isArray(annotations) &&
    annotations.some((item) => item.annotation_level === "failure" && item.message === capacityFailure)
  );
}

const releasePath = ".github/workflows/release.yml";
const mobilePath = ".github/workflows/release-mobile.yml";
const maxAttempts = 4;

export function releaseCapacityRecovery({ api, repo, runId, attempt, rerunFailedJobs }) {
  if (
    repo !== NIGHTLY_REPOSITORY ||
    !Number.isSafeInteger(runId) ||
    runId <= 0 ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1
  )
    throw Error("Missing trusted release run identity");
  if (attempt >= maxAttempts) return "Capacity retry limit reached.";
  const path = `actions/runs/${runId}`;
  const run = api(`${path}/attempts/${attempt}`);
  if (
    run?.id !== runId ||
    run.run_attempt !== attempt ||
    run.repository?.full_name !== repo ||
    run.head_repository?.full_name !== repo ||
    ![releasePath, mobilePath].includes(run.path) ||
    run.event !== "workflow_dispatch" ||
    !/^(main|release\/[a-zA-Z0-9._-]+)$/.test(run.head_branch) ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    run.status !== "completed" ||
    run.conclusion !== "failure"
  )
    return "Not a failed upstream release request.";
  const mobile = run.path === mobilePath;
  const workflow = api(`actions/workflows/${run.path.split("/").at(-1)}`);
  if (!workflow?.id || workflow.id !== run.workflow_id || workflow.path !== run.path || workflow.state !== "active")
    throw Error("Release workflow identity unavailable");
  const jobs = fetchAllPages(api, `${path}/attempts/${attempt}/jobs`, "jobs");
  const preflight = mobile
    ? "Build & Verify @ramulus/mobile Web Bundle"
    : "Validate release revision, version, and signing plan";
  const ready = jobs.find((job) => job.name === preflight && job.conclusion === "success");
  if (
    !ready ||
    jobs.some((job) => job.status !== "completed") ||
    new Set(jobs.map((job) => job.name)).size !== jobs.length
  )
    return "Incomplete release preflight or job evidence.";
  if (mobile) {
    if (
      !ready.steps?.some(
        (step) => step.name === "Allow build-only capacity recovery" && step.conclusion === "success",
      ) ||
      jobs.some(
        (job) =>
          ["testflight", "Attach Signed Mobile Assets to Draft Release"].includes(job.name) &&
          job.conclusion !== "skipped",
      )
    )
      return "Store and Draft requests require manual review.";
  } else if (
    !jobs.some(
      (job) =>
        job.name === "Assemble release set, attest provenance, and prepare Draft Release" &&
        job.conclusion === "skipped",
    )
  ) {
    return "Draft assembly is not confirmed skipped.";
  }

  const failed = jobs.filter((job) => !["skipped", "success"].includes(job.conclusion));
  if (!failed.length || !failed.every((job) => missedHostedMac(api, run, job, mobile)))
    return "No isolated hosted Mac acquisition failure.";
  // A later request owns this branch. Recheck the attempt immediately before
  // the single write so a delayed completion cannot replay a manual recovery.
  const requests = api(
    `actions/workflows/${workflow.id}/runs?event=workflow_dispatch&branch=${encodeURIComponent(run.head_branch)}&per_page=1`,
  );
  const latest = api(path);
  if (
    requests?.workflow_runs?.[0]?.id !== runId ||
    latest?.id !== runId ||
    latest.run_attempt !== attempt ||
    latest.head_sha !== run.head_sha ||
    latest.status !== "completed" ||
    latest.conclusion !== "failure"
  )
    return "Release request or attempt superseded.";
  rerunFailedJobs(runId);
  return `Requested failed jobs only for run ${runId}, attempt ${attempt + 1} of ${maxAttempts}. Hosted Mac capacity affected ${failed.map((job) => job.name).join(", ")}.`;
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  const result = releaseCapacityRecovery({
    api: createGhApi(repo, process.env.GH_TOKEN),
    repo,
    runId: Number(process.env.SOURCE_RUN_ID),
    attempt: Number(process.env.SOURCE_RUN_ATTEMPT),
    rerunFailedJobs: (id) =>
      execFileSync("gh", ["api", "--method", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`], {
        timeout: 20_000,
      }),
  });
  console.log(result);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result}\n`);
}
