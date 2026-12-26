import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function verifyNightlyGate(plan, results) {
  if (
    !plan ||
    results.plan !== "success" ||
    !["schedule", "workflow_dispatch"].includes(plan.event) ||
    !["full", "audit-only", "duplicate"].includes(plan.mode)
  ) {
    throw new Error("No successful Nightly plan");
  }
  const expected = {
    security: Boolean(plan.security),
    audit_only: plan.mode === "audit-only",
    check: Boolean(plan.check),
    verify: Boolean(plan.verify),
    build: Array.isArray(plan.builds) && plan.builds.length > 0,
    tests: Array.isArray(plan.testShards) && plan.testShards.length > 0,
    smoke: Boolean(plan.smoke),
    rust: Boolean(plan.rust),
    platform_windows: Boolean(plan.platformWindows),
    platform_macos: Boolean(plan.platformMacos),
    android: Boolean(plan.android),
    ios: Boolean(plan.ios),
  };
  if (
    plan.mode === "duplicate" &&
    (plan.event !== "schedule" ||
      !Number.isSafeInteger(plan.owner) ||
      plan.owner < 1 ||
      Object.values(expected).some(Boolean))
  )
    throw new Error("Invalid duplicate Nightly plan");
  for (const [name, selected] of Object.entries(expected)) {
    if (results[name] !== (selected ? "success" : "skipped")) {
      throw new Error(`Unexpected Nightly ${name} result: ${results[name]} (selected: ${selected})`);
    }
  }
}

export function classifyFailedJobs(jobs) {
  const infraCapacity = [];
  const codeFailures = [];
  for (const job of jobs ?? []) {
    if (!job || job.conclusion === "success" || job.conclusion === "skipped" || !job.conclusion) continue;
    if (job.name === "Nightly gate") continue;
    const isUnacquired =
      job.conclusion === "cancelled" &&
      (!job.runner_id || job.runner_id === 0) &&
      (!Array.isArray(job.steps) || job.steps.length === 0);
    if (isUnacquired) {
      infraCapacity.push({ name: job.name, conclusion: job.conclusion, url: job.html_url || "" });
    } else {
      codeFailures.push({ name: job.name, conclusion: job.conclusion, url: job.html_url || "" });
    }
  }
  return { infraCapacity, codeFailures };
}

if (import.meta.main) {
  const needs = JSON.parse(process.env.CI_NEEDS);
  const results = Object.fromEntries(Object.entries(needs).map(([job, value]) => [job, value.result]));
  const plan = JSON.parse(needs.plan.outputs.plan || "null");

  const lines = [
    `### Nightly Gate · ${plan?.event ?? "unknown"} · \`${plan?.mode ?? "unknown"}\` · \`${(process.env.GITHUB_SHA || "").slice(0, 12)}\``,
    "",
    "| Job | Result |",
    "| --- | --- |",
    ...Object.entries(results).map(([name, result]) => `| ${name} | ${result} |`),
    "",
  ];

  let gateError = null;
  try {
    verifyNightlyGate(plan, results);
  } catch (error) {
    gateError = error;
  }

  if (gateError && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID) {
    try {
      const payload = JSON.parse(
        execFileSync(
          "gh",
          ["api", `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?per_page=100`],
          { encoding: "utf8", timeout: 15_000 },
        ),
      );
      const { infraCapacity, codeFailures } = classifyFailedJobs(payload.jobs);
      if (infraCapacity.length > 0 && codeFailures.length === 0) {
        lines.push(
          "> [!WARNING]",
          "> Every executed code job passed; Nightly failed solely because a GitHub-hosted runner was not acquired in time (`infra-capacity`). Re-running failed jobs is safe.",
          "",
        );
      }
      if (infraCapacity.length > 0) {
        lines.push("#### Runner capacity / unacquired jobs");
        for (const item of infraCapacity) {
          lines.push(`- ${item.name} (\`${item.conclusion}\`, runner_id=0): ${item.url}`);
        }
        lines.push("");
      }
      if (codeFailures.length > 0) {
        lines.push("#### Failed checks");
        for (const item of codeFailures) {
          lines.push(`- ${item.name} (\`${item.conclusion}\`): ${item.url}`);
        }
        lines.push("");
      }
    } catch {
      // Non-fatal diagnostic lookup; gate error still surfaces below.
    }
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
  if (gateError) throw gateError;
}
