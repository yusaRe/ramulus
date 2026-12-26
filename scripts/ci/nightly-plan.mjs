import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createGhApi,
  findLastSuccessfulNightlySha as findVerifiedNightlyBaseline,
  NIGHTLY_REPOSITORY,
  NIGHTLY_WORKFLOW_PATH,
} from "./nightly-qualify.mjs";
import { scheduledRange, scheduledRunsBySlot, scheduledSlot } from "./nightly-status.mjs";

const SHA_RE = /^[a-f0-9]{40}$/;
const SHARD_COUNTS = { host: 3, "workbench-ui": 4 };

export function findLastSuccessfulNightlySha(api, branch = "main", now = Date.now()) {
  return findVerifiedNightlyBaseline(api, branch, now);
}

// Include queued, failed and cancelled runs. Only the owner may be retried.
// A missing current run (e.g. API indexing delay) is not proof of an empty slot.
export function scheduledOwner(api, runId, headSha) {
  if (!Number.isSafeInteger(runId) || runId < 1) throw Error("Missing scheduled run ID");
  const current = api(`actions/runs/${runId}`);
  const trusted = (run) =>
    Number.isSafeInteger(run?.id) &&
    run.id > 0 &&
    run.repository?.full_name === NIGHTLY_REPOSITORY &&
    run.head_repository?.full_name === NIGHTLY_REPOSITORY &&
    run.event === "schedule" &&
    run.head_branch === "main" &&
    run.path === NIGHTLY_WORKFLOW_PATH &&
    Number.isSafeInteger(run.workflow_id) &&
    run.workflow_id === current.workflow_id &&
    Number.isFinite(Date.parse(run.created_at));
  if (!trusted(current) || current.id !== runId || current.head_sha !== headSha)
    throw Error("Scheduled Nightly identity mismatch");
  const slot = scheduledSlot(current);
  const range = encodeURIComponent(scheduledRange(slot));
  const history = api(
    `actions/workflows/${current.workflow_id}/runs?event=schedule&branch=main&created=${range}&per_page=100`,
  );
  const runs = history?.workflow_runs;
  if (
    !Array.isArray(runs) ||
    history.total_count !== runs.length ||
    !runs.every((run) => trusted(run) && scheduledSlot(run) === slot) ||
    new Set(runs.map((run) => run.id)).size !== runs.length ||
    !runs.some((run) => run.id === runId && run.head_sha === headSha && run.created_at === current.created_at)
  )
    throw Error("Incomplete scheduled Nightly history");
  return scheduledRunsBySlot(runs).get(slot).id;
}

// A new run can be visible by ID before it appears in the schedule index.
// Retry reads only. If the history stays incomplete, do not select work.
export async function confirmScheduledOwner(api, runId, headSha, pause = sleep) {
  for (const delay of [5000, 15000]) {
    try {
      return scheduledOwner(api, runId, headSha);
    } catch {
      await pause(delay);
    }
  }
  return scheduledOwner(api, runId, headSha);
}

export function selectNightlyPlan({ event, headSha, lastSuccessSha = null, inputs = {}, owner = null }) {
  if (event !== "schedule" && event !== "workflow_dispatch") {
    throw new Error(`Unexpected Nightly event: ${event}`);
  }
  if (typeof headSha !== "string" || !SHA_RE.test(headSha)) {
    throw new Error("Nightly source SHA must be a full lowercase commit SHA");
  }

  const parseBool = (value, fallback) => {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return fallback;
  };

  const force = parseBool(inputs.force, event === "workflow_dispatch");
  const changed = !lastSuccessSha || lastSuccessSha !== headSha;
  const duplicate = event === "schedule" && owner !== null;
  const full = !duplicate && (force || changed);
  const includeCrossPlatform = full && parseBool(inputs.includeCrossPlatform, true);
  const includeIos = full && event === "workflow_dispatch" && parseBool(inputs.includeIos, true);
  const testShards = full
    ? Object.entries(SHARD_COUNTS).flatMap(([pkg, total]) =>
        Array.from({ length: total }, (_, index) => ({ package: pkg, shard: index + 1, total })),
      )
    : [];

  return {
    event,
    mode: full ? "full" : duplicate ? "duplicate" : "audit-only",
    owner: duplicate ? owner : null,
    headSha,
    lastSuccessSha,
    changed,
    force,
    cold: true,
    security: !duplicate,
    check: full,
    verify: full,
    builds: full ? ["desktop", "web", "mobile"] : [],
    testShards,
    smoke: full,
    rust: full,
    platformWindows: includeCrossPlatform,
    platformMacos: includeCrossPlatform,
    android: full,
    ios: includeIos,
    independentIos: full && event === "schedule",
  };
}

export function formatNightlyPlanSummary(plan) {
  if (plan.mode === "duplicate")
    return `### Nightly Plan · duplicate\n\nRun ${plan.owner} already owns this window. No checks or delivery requested.\n`;
  const reason = plan.force
    ? "manual regression request"
    : plan.changed
      ? plan.lastSuccessSha
        ? `main advanced since \`${plan.lastSuccessSha.slice(0, 12)}\``
        : "no prior eligible successful Nightly baseline"
      : `main unchanged since \`${plan.lastSuccessSha.slice(0, 12)}\` — running time-sensitive security audits only`;
  return [
    `### Nightly Plan · \`${plan.mode}\``,
    "",
    `- **Event**: \`${plan.event}\``,
    `- **Revision**: \`${(plan.headSha || "unknown").slice(0, 12)}\``,
    `- **Reason**: ${reason}`,
    `- **Cross-platform runtime**: ${plan.platformWindows || plan.platformMacos ? "windows + macos" : "skipped"}`,
    `- **iOS Simulator**: ${plan.independentIos ? "independent Nightly iOS workflow" : plan.ios ? "after client builds" : "skipped"}`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  const event = process.env.GITHUB_EVENT_NAME;
  const headSha = process.env.GITHUB_SHA || "";
  const branch = (process.env.GITHUB_REF_NAME || "main").replace(/^refs\/heads\//, "");
  const api = createGhApi(repo, process.env.GH_TOKEN);
  const runId = Number(process.env.GITHUB_RUN_ID);
  const owner =
    repo === NIGHTLY_REPOSITORY && event === "schedule" ? await confirmScheduledOwner(api, runId, headSha) : null;
  const duplicate = owner !== null && owner !== runId;
  const lastSuccessSha = repo === NIGHTLY_REPOSITORY && !duplicate ? findLastSuccessfulNightlySha(api, branch) : null;
  const plan = selectNightlyPlan({
    event,
    headSha,
    owner: duplicate ? owner : null,
    lastSuccessSha,
    inputs: {
      force: process.env.INPUT_FORCE,
      includeIos: process.env.INPUT_INCLUDE_IOS,
      includeCrossPlatform: process.env.INPUT_INCLUDE_CROSS_PLATFORM,
    },
  });
  console.log(plan);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatNightlyPlanSummary(plan));
  }
}
