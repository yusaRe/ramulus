import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
const workflow = parse(readFileSync(new URL("../../.github/workflows/release-policy.yml", import.meta.url), "utf8"));
const { validate, publish } = workflow.jobs;

test("policy validation and scheduled checks stay read-only and cannot sign a PR", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(validate.permissions, { contents: "read", actions: "read" });
  assert.equal(validate.environment, undefined);
  assert.doesNotMatch(JSON.stringify(validate), /secrets\.|release-policy\.mjs publish/);
  assert.ok(workflow.on.pull_request);
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.match(publish.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(publish.if, /github\.repository == 'ramulus-ai\/ramulus'/);
  assert.doesNotMatch(publish.if, /pull_request/);
  assert.equal(publish.environment, "release-policy");
  assert.deepEqual(publish.concurrency, { group: "release-policy", "cancel-in-progress": false });
});

test("only a due schedule or explicit dispatch can request policy signing", () => {
  assert.deepEqual(workflow.on.schedule, [{ cron: "41 */6 * * *" }]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.operation.options, ["check", "renew", "publish"]);
  const live = validate.steps.find((step) => step.id === "live");
  const queue = validate.steps.find((step) => step.id === "queue");
  assert.equal(live.run, "node scripts/release-policy.mjs check");
  assert.equal(queue.if, "github.event_name == 'schedule' && steps.live.outputs.due == 'true'");
  assert.match(queue.run, /status=waiting/);
  assert.match(publish.if, /github.event_name == 'schedule' && needs.validate.outputs.request == 'true'/);
  assert.match(publish.if, /inputs.operation == 'publish' \|\| inputs.operation == 'renew'/);
  const sign = publish.steps.at(-1);
  assert.equal(sign.env.OPERATION, `\${{ github.event_name == 'schedule' && 'renew' || inputs.operation }}`);
  assert.equal(sign.env.POLICY_BASE_DIGEST, `\${{ needs.validate.outputs.digest }}`);
  assert.equal(sign.run, 'node scripts/release-policy.mjs "$OPERATION"');
});
