import { setTimeout as sleep } from "node:timers/promises";
import { createGhApi } from "./nightly-qualify.mjs";

const interval = 20_000;

// This is advisory. Leave room for createGhApi's request timeout and never
// turn a queue lookup into a prerequisite for signing or for the Simulator.
async function giveHeadStart(api, budget, waiting, pause, now) {
  const deadline = now() + budget;
  function read(path) {
    if (now() + interval > deadline) throw new Error("Queue lookup deadline");
    return api(path);
  }
  try {
    while (now() < deadline) {
      const reason = waiting(read);
      if (!reason) return;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      console.log(reason);
      await pause(Math.min(interval, remaining));
    }
    console.log("Mac runner grace period elapsed. Continuing.");
  } catch {
    console.log("Mac queue unavailable. Continuing.");
  }
}

export async function yieldToRelease(api, pause = sleep, now = Date.now) {
  // An active matrix with a queued job can have workflow status "queued".
  // Both full and host-npm releases build native Darwin archives.
  const candidates = new Set();
  await giveHeadStart(
    api,
    120_000,
    (read) => {
      if (!candidates.size) {
        for (const workflow of ["release.yml", "release-mobile.yml"]) {
          for (const status of ["in_progress", "queued"]) {
            const { workflow_runs: runs } = read(`actions/workflows/${workflow}/runs?status=${status}&per_page=20`);
            for (const run of runs) {
              if (run.head_branch !== "main" && !run.head_branch?.startsWith("release/")) continue;
              if (workflow === "release.yml" && !/^Release · (full|host-npm) · /.test(run.display_title)) continue;
              candidates.add(run.id);
            }
          }
        }
      }
      for (const id of candidates) {
        const { jobs } = read(`actions/runs/${id}/jobs?per_page=100`);
        if (
          jobs.some(
            (job) => job.status === "queued" && !job.runner_id && job.labels?.some((l) => l.startsWith("macos-")),
          )
        )
          return `Release ${id} is waiting for macOS. Deferring scheduled packaging.`;
      }
      return null;
    },
    pause,
    now,
  );
}

// The independent Simulator can request arm64 before the Desktop matrix even
// exists. Give that exact regression time for the release grace period and setup.
export async function yieldToDesktop(api, regression, attempt, pause = sleep, now = Date.now) {
  const title = `Nightly Build regression ${regression}.${attempt}`;
  await giveHeadStart(
    api,
    240_000,
    (read) => {
      const { workflow_runs: runs } = read(
        "actions/workflows/nightly-build.yml/runs?event=workflow_run&branch=main&per_page=20",
      );
      const build = runs.find((run) => run.display_title === title);
      if (!build) return `Waiting for ${title} to enter the queue.`;
      if (build.status === "completed") return null;
      const { jobs } = read(`actions/runs/${build.id}/jobs?per_page=100`);
      const desktop = jobs.find((job) => job.name === "package / Desktop (mac-arm64)");
      if (desktop?.runner_id || desktop?.status === "completed") return null;
      return `Giving ${title} first access to an Apple silicon runner.`;
    },
    pause,
    now,
  );
}

if (import.meta.main) {
  const api = createGhApi(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN);
  if (process.argv[2] === "ios") await yieldToDesktop(api, process.env.REGRESSION_ID, process.env.REGRESSION_ATTEMPT);
  else await yieldToRelease(api);
}
