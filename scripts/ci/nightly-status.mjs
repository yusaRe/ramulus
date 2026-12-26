import { appendFileSync } from "node:fs";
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
  validateFullNightlyJobs,
} from "./nightly-qualify.mjs";

const SGT = "Asia/Singapore";
const slots = ["03:23", "11:23", "19:23"];
const interval = 8 * 3_600_000;
// Keep the original punctuality metric independent of the missing-result alert.
const grace = (4 * 60 + 37) * 60_000;
const watchdogDelay = interval + 90 * 60_000;
const STATUS_DAYS = 14;

function sgtDate(value) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SGT,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function recentSgtDates(now) {
  const today = sgtDate(now);
  const midnight = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: STATUS_DAYS }, (_, index) => {
    const date = new Date(midnight - (STATUS_DAYS - index - 1) * 24 * 60 * 60 * 1000);
    return date.toISOString().slice(0, 10);
  });
}

function scheduledAt(slot) {
  return Date.parse(`${slot.replace(" ", "T")}:00+08:00`);
}

function slotFor(time) {
  const anchor = scheduledAt(`1970-01-01 ${slots[0]}`);
  const number = Math.floor((time - anchor) / interval);
  const start = anchor + number * interval;
  return `${sgtDate(start)} ${slots[number % slots.length]}`;
}

function deadlineAt(slot) {
  return scheduledAt(slot) + grace;
}

function elapsedMs(start, end) {
  const a = Date.parse(start ?? "");
  const b = Date.parse(end ?? "");
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return "—";
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function findJob(jobs, name) {
  const matches = (jobs ?? []).filter((job) => job?.name === name);
  return matches.length === 1 ? matches[0] : null;
}

function packageStatus(regressionRun, attempt, buildRunEvidence) {
  if (!regressionRun || !buildRunEvidence.available)
    return { label: "unavailable", durationMs: null, finishedAt: null };
  const sha = regressionRun.head_sha;
  const verifyName = manualVerificationJobName(regressionRun.id, attempt, sha);
  const distributeName = distributionJobName(regressionRun.id, attempt, sha);
  const publicCheckName = publicCheckJobName(regressionRun.id, attempt, sha);
  const matches = buildRunEvidence.runs
    .filter(({ jobs }) =>
      jobs.some((job) => job.name === verifyName || job.name === distributeName || job.name === publicCheckName),
    )
    .sort((a, b) => Date.parse(b.run.created_at ?? "") - Date.parse(a.run.created_at ?? ""));
  if (matches.length === 0) {
    // Qualification can fail before any receipt jobs are named. It still
    // produced a delivery failure, never proof of a verified build.
    const title = `Nightly Build regression ${regressionRun.id}.${attempt}`;
    const automatic = buildRunEvidence.runs.find(
      ({ run }) => run.event === "workflow_run" && run.display_title === title,
    );
    if (automatic?.run.status === "completed" && ["failure", "cancelled"].includes(automatic.run.conclusion)) {
      return { label: "packaging failed", durationMs: null, finishedAt: automatic.run.updated_at };
    }
    if (automatic?.run.status === "completed")
      return { label: "missing verification evidence", durationMs: null, finishedAt: null };
    return { label: automatic ? "packaging in progress" : "not started", durationMs: null, finishedAt: null };
  }
  const { run, jobs } = matches[0];
  const verify = findJob(jobs, verifyName);
  const distribute = findJob(jobs, distributeName);
  const publicCheck = findJob(jobs, publicCheckName);
  const durationMs = elapsedMs(run.run_started_at, run.updated_at);
  if (distribute?.status === "completed" && distribute.conclusion === "success") {
    if (verify?.status !== "completed" || verify.conclusion !== "success")
      return { label: "missing verification evidence", durationMs, finishedAt: run.updated_at };
    if (!publicCheck) return { label: "missing public-check evidence", durationMs, finishedAt: run.updated_at };
    if (publicCheck.status !== "completed")
      return { label: "public check in progress", durationMs: null, finishedAt: null };
    if (publicCheck.conclusion !== "success") {
      return { label: "public check failed", durationMs, finishedAt: publicCheck.completed_at ?? run.updated_at };
    }
    return { label: "download available", durationMs, finishedAt: publicCheck.completed_at ?? run.updated_at };
  }
  if (distribute?.status === "completed" && !["success", "skipped"].includes(distribute.conclusion)) {
    return { label: "packaging failed", durationMs, finishedAt: distribute.completed_at ?? run.updated_at };
  }
  if (verify?.conclusion === "skipped" && run.status === "completed" && run.conclusion === "success") {
    const marker = findJob(jobs, "Nightly duplicate or superseded");
    return {
      label:
        marker?.status === "completed" && marker.conclusion === "success" ? "skipped" : "missing verification evidence",
      durationMs,
      finishedAt: run.updated_at,
    };
  }
  if (verify?.status === "completed" && verify.conclusion !== "success") {
    return { label: "packaging failed", durationMs, finishedAt: verify.completed_at ?? run.updated_at };
  }
  if (verify?.status === "completed" && verify.conclusion === "success") {
    if (run.status !== "completed") return { label: "packaging in progress", durationMs: null, finishedAt: null };
    if (run.conclusion === "success" && distribute?.conclusion === "skipped" && publicCheck?.conclusion === "skipped") {
      return { label: "verified, internal only", durationMs, finishedAt: run.updated_at };
    }
    return { label: "packaging failed", durationMs, finishedAt: run.updated_at };
  }
  if (verify && verify.status !== "completed")
    return { label: "packaging in progress", durationMs: null, finishedAt: null };
  return { label: "missing verification evidence", durationMs, finishedAt: run.updated_at };
}

function platformBuildReport(buildRunEvidence) {
  if (!buildRunEvidence?.available) return [];
  const totals = new Map();
  const targets =
    /^(?:package \/ (Desktop \([a-z0-9-]+\)|Host \([a-z0-9-]+\))|android \/ (Build Nightly Android APK))$/;
  for (const { run, jobs } of buildRunEvidence.runs) {
    if (run.event !== "workflow_run") continue;
    for (const job of jobs) {
      const match = targets.exec(job.name);
      if (!match || job.status !== "completed" || job.conclusion === "skipped") continue;
      const target = match[1] ?? "Android APK";
      const counts = totals.get(target) ?? { passed: 0, failed: 0, incomplete: 0, durations: [] };
      if (job.conclusion === "success") {
        counts.passed++;
        const duration = elapsedMs(job.started_at, job.completed_at);
        if (duration !== null) counts.durations.push(duration);
      } else if (job.conclusion === "failure") counts.failed++;
      else counts.incomplete++;
      totals.set(target, counts);
    }
  }
  if (!totals.size) return [];
  return [
    "",
    "### Automatic platform builds · recorded jobs only",
    "",
    "| Target | Passed | Failed | Incomplete | Median successful build |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...[...totals]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(
        ([target, counts]) =>
          `| ${target} | ${counts.passed} | ${counts.failed} | ${counts.incomplete} | ${formatDuration(median(counts.durations))} |`,
      ),
  ];
}

function regressionState(run, jobs) {
  if (!run) return null;
  const fullMatrixError = validateFullNightlyJobs(jobs, run.event);
  if (run.status !== "completed") return { label: "regression pending", full: false, auditOnly: false };
  if (run.conclusion === "success" && !fullMatrixError)
    return { label: "regression passed", full: true, auditOnly: false };
  if (run.conclusion === "success" && isExpectedAuditOnlyNightlyJobs(jobs)) {
    return { label: "unchanged source · audits passed", full: false, auditOnly: true };
  }
  if (run.conclusion === "failure" || jobs.some((job) => job.conclusion === "failure")) {
    return { label: "regression failed", full: false, auditOnly: false };
  }
  if (
    run.conclusion === "cancelled" ||
    jobs.some((job) => ["cancelled", "timed_out", "action_required"].includes(job.conclusion))
  ) {
    return { label: "regression incomplete", full: false, auditOnly: false };
  }
  return { label: "regression evidence incomplete", full: false, auditOnly: false };
}

function resultTime(run, regression, packaging) {
  if (!run) return null;
  const finished = Date.parse(run.updated_at ?? "");
  if (
    regression.auditOnly ||
    regression.label === "regression failed" ||
    regression.label === "regression incomplete"
  ) {
    return finished;
  }
  if (!regression.full) return null;
  const packageTerminal = [
    "download available",
    "verified, internal only",
    "packaging failed",
    "public check failed",
    "skipped",
  ].includes(packaging.label);
  return packageTerminal ? Math.max(finished, Date.parse(packaging.finishedAt ?? "")) : null;
}

export function scheduledSlot(run) {
  return slotFor(Date.parse(run.created_at ?? run.run_started_at));
}

// GitHub can delay several schedules into the same slot. Use creation time,
// not completion order, so a retry or a later no-op cannot replace the owner.
export function scheduledRunsBySlot(nightlyRuns) {
  const bySlot = new Map();
  for (const run of nightlyRuns ?? []) {
    if (run?.event !== "schedule" || run?.head_branch !== "main") continue;
    const day = scheduledSlot(run);
    const current = bySlot.get(day);
    const delta = Date.parse(run.created_at) - Date.parse(current?.created_at);
    if (!current || delta < 0 || (delta === 0 && run.id < current.id)) bySlot.set(day, run);
  }
  return bySlot;
}

export function scheduledRange(slot) {
  const start = scheduledAt(slot);
  const iso = (time) => new Date(time).toISOString().replace(".000Z", "Z");
  return `${iso(start)}..${iso(start + interval - 1000)}`;
}

function slotEvidence(run, nightlyJobsByRun, buildRunEvidence) {
  const attempt = Number(run?.run_attempt ?? 0);
  const jobs = run ? (nightlyJobsByRun.get(`${run.id}.${attempt}`) ?? []) : [];
  const regression = regressionState(run, jobs);
  const packaging = regression?.full
    ? packageStatus(run, attempt, buildRunEvidence)
    : { label: "—", durationMs: null, finishedAt: null };
  return { regression, packaging, finishedAt: resultTime(run, regression, packaging) };
}

export function buildNightlyStatusReport({
  dates,
  nightlyRuns,
  nightlyJobsByRun,
  buildRunEvidence,
  lastWorkingSha,
  now = Date.now(),
}) {
  const bySlot = scheduledRunsBySlot(nightlyRuns);

  const rows = [];
  const delays = [];
  const regressionTimes = [];
  const packagingTimes = [];
  for (const day of dates.flatMap((date) => slots.map((time) => `${date} ${time}`))) {
    const run = bySlot.get(day) ?? null;
    const { regression, packaging, finishedAt } = slotEvidence(run, nightlyJobsByRun, buildRunEvidence);
    const delay = run ? elapsedMs(new Date(scheduledAt(day)).toISOString(), run.run_started_at) : null;
    const regressionMs = run ? elapsedMs(run.run_started_at, run.updated_at) : null;
    if (delay !== null) delays.push(delay);
    if (regressionMs !== null && regression?.full) regressionTimes.push(regressionMs);
    if (packaging.durationMs !== null) packagingTimes.push(packaging.durationMs);
    rows.push({
      day,
      sha: run?.head_sha?.slice(0, 12) ?? "—",
      regression: regression?.label ?? (now < scheduledAt(day) + interval ? "pending" : "missed"),
      packaging: packaging.label,
      delay: formatDuration(delay),
      regressionTime: formatDuration(regressionMs),
      packagingTime: formatDuration(packaging.durationMs),
      byDeadline:
        finishedAt !== null && finishedAt <= deadlineAt(day) ? "yes" : now < deadlineAt(day) ? "pending" : "no",
    });
  }

  const medianLabel = (values) => formatDuration(median(values));
  return [
    "### Nightly operating status · 14 days · Asia/Singapore",
    "",
    `Last working SHA from distribution history (check the [current manifest](https://releases.ramulus.dev/nightly/manifest.json) for withdrawals): ${lastWorkingSha ? `\`${lastWorkingSha}\`` : "none in the verified evidence window"}`,
    "",
    "| SGT start | Source SHA | Regression | Packaging | Start delay | Regression time | Packaging time | Clear by deadline |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | --- |",
    ...rows.map(
      (row) =>
        `| ${row.day} | \`${row.sha}\` | ${row.regression} | ${row.packaging} | ${row.delay} | ${row.regressionTime} | ${row.packagingTime} | ${row.byDeadline} |`,
    ),
    "",
    `14-day medians: scheduling delay ${medianLabel(delays)} · full regression ${medianLabel(regressionTimes)} · packaging ${medianLabel(packagingTimes)}.`,
    ...platformBuildReport(buildRunEvidence),
    "",
  ].join("\n");
}

export function nightlyDeadlineStatus({ nightlyRuns, nightlyJobsByRun, buildRunEvidence }, now = Date.now()) {
  const day = slotFor(now - watchdogDelay);
  if (!Array.isArray(nightlyRuns) || !buildRunEvidence?.available)
    throw new Error("Nightly status evidence unavailable");
  const run = scheduledRunsBySlot(nightlyRuns).get(day);
  if (!run) return { day, state: "missed", reason: "no scheduled run" };
  const { regression, packaging, finishedAt } = slotEvidence(run, nightlyJobsByRun, buildRunEvidence);
  const reason = regression.full ? packaging.label : regression.label;
  // Failure is a known outcome. Its own workflow alert owns the diagnosis.
  if (Number.isFinite(finishedAt)) return { day, state: "clear", reason, run };
  if (["regression pending", "not started", "packaging in progress", "public check in progress"].includes(reason))
    return { day, state: "missed", reason, run };
  throw new Error(`Incomplete Nightly evidence for ${day}: ${reason}`);
}

export function collectNightlyEvidence(api, { now = Date.now() } = {}) {
  const nightlyWorkflow = api(`actions/workflows/${NIGHTLY_WORKFLOW_PATH.split("/").at(-1)}`);
  if (!nightlyWorkflow?.id || nightlyWorkflow.path !== NIGHTLY_WORKFLOW_PATH)
    throw new Error("Nightly workflow identity unavailable");
  const dates = recentSgtDates(now);
  const start = Date.parse(`${dates[0]}T00:00:00+08:00`);
  const nightlyRuns = fetchAllPages(
    api,
    `actions/workflows/${nightlyWorkflow.id}/runs?branch=main&created=${encodeURIComponent(`>=${new Date(start).toISOString()}`)}`,
    "workflow_runs",
  ).filter((run) => Date.parse(run.created_at ?? "") >= start && run.head_branch === "main");
  const nightlyJobsByRun = new Map();
  for (const run of nightlyRuns) {
    const attempt = Number(run.run_attempt);
    if (!Number.isInteger(attempt) || attempt < 1) continue;
    try {
      const jobs = fetchAllPages(api, `actions/runs/${run.id}/attempts/${attempt}/jobs`, "jobs");
      nightlyJobsByRun.set(`${run.id}.${attempt}`, jobs);
    } catch {
      nightlyJobsByRun.set(`${run.id}.${attempt}`, []);
    }
  }

  let buildRunEvidence = { available: false, runs: [] };
  try {
    const buildWorkflow = api(`actions/workflows/${NIGHTLY_BUILD_WORKFLOW_PATH.split("/").at(-1)}`);
    if (buildWorkflow?.id && buildWorkflow.path === NIGHTLY_BUILD_WORKFLOW_PATH) {
      const runs = fetchAllPages(
        api,
        `actions/workflows/${buildWorkflow.id}/runs?branch=main&created=${encodeURIComponent(`>=${new Date(start).toISOString()}`)}`,
        "workflow_runs",
      ).filter((run) => Date.parse(run.created_at ?? "") >= start && run.head_branch === "main");
      const enriched = [];
      for (const run of runs) {
        const attempt = Number(run.run_attempt);
        if (!Number.isInteger(attempt) || attempt < 1) continue;
        try {
          enriched.push({
            run,
            jobs: buildAttemptEvidence(api, run).evidence,
          });
        } catch {
          enriched.push({ run, jobs: [] });
        }
      }
      buildRunEvidence = { available: true, runs: enriched };
    }
  } catch {
    // The report remains useful before the packaging workflow is installed.
  }

  const lastWorkingSha = buildRunEvidence.runs
    .flatMap(({ jobs }) => {
      const checked = jobs.find(
        (job) =>
          job.status === "completed" &&
          job.conclusion === "success" &&
          /^Check Nightly [1-9]\d*\.[1-9]\d* [a-f0-9]{40}$/.test(job.name),
      );
      if (!checked) return [];
      const [, regressionId, attempt, sha] = checked.name.match(
        /^Check Nightly ([1-9]\d*)\.([1-9]\d*) ([a-f0-9]{40})$/,
      );
      const distributed = jobs.some(
        (job) =>
          job.name === distributionJobName(regressionId, attempt, sha) &&
          job.status === "completed" &&
          job.conclusion === "success",
      );
      const verified = findJob(jobs, manualVerificationJobName(regressionId, attempt, sha));
      return distributed && verified?.status === "completed" && verified.conclusion === "success" ? [checked] : [];
    })
    .sort((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at))[0]
    ?.name.slice(-40);
  return { dates, nightlyRuns, nightlyJobsByRun, buildRunEvidence, lastWorkingSha, now };
}

export function collectNightlyStatus(api, options) {
  return buildNightlyStatusReport(collectNightlyEvidence(api, options));
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY || "";
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const token = process.env.GH_TOKEN || "";
  let report;
  if (repo !== NIGHTLY_REPOSITORY || !token) {
    report =
      "### Nightly operating status · 14 days · Asia/Singapore\n\nStatus evidence unavailable: GitHub repository or API credentials are missing.\n";
  } else {
    try {
      report = collectNightlyStatus(createGhApi(repo, token));
    } catch (error) {
      report = `### Nightly operating status · 14 days · Asia/Singapore\n\nStatus evidence unavailable: ${String(error.message || "GitHub API error").replace(/[\r\n]/g, " ")}\n`;
    }
  }
  if (summaryPath) appendFileSync(summaryPath, report);
  else console.log(report);
}
