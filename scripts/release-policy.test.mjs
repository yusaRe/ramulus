import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import worker from "../infra/releases-worker/worker.mjs";
import {
  acceptReleasePolicy,
  policyExpiry,
  RELEASE_POLICY_PUBLIC_KEY,
  ReleasePolicyConfig,
  releaseSettings,
  verifyReleasePolicy,
} from "../packages/core/src/release-policy.ts";
import { confirmPublication, inspectRenewal, publishPolicy, signPolicy } from "./release-policy.mjs";

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const input = {
  schema: 1,
  revision: 3,
  ttlHours: 24,
  disabled: [],
  rules: [
    { mobileSwipeBack: false },
    {
      platforms: ["ios"],
      channels: ["beta"],
      versions: ["1.1.1-beta.1"],
      percent: 10,
      mobileSwipeBack: true,
      swipeBackPercent: 45,
    },
  ],
};
const target = { platform: "ios", channel: "beta", version: "1.1.1-beta.1", bucket: 9 };

test("publisher and clients use the same reviewed P-256 policy pin", async () => {
  const pinned = createPublicKey({
    key: Buffer.from(RELEASE_POLICY_PUBLIC_KEY, "base64"),
    type: "spki",
    format: "der",
  });
  assert.equal(pinned.asymmetricKeyDetails.namedCurve, "prime256v1");
  const unrelated = await signPolicy(input, keys.privateKey, key);
  await assert.rejects(verifyReleasePolicy(unrelated), /Invalid release policy signature/);
  await assert.rejects(signPolicy(input, keys.privateKey), /Invalid release policy signature/);
});

test("signed rules narrow by platform, channel, version and stable cohort, with global kill taking precedence", async () => {
  const { policy } = await verifyReleasePolicy(await signPolicy(input, keys.privateKey, key), key);
  assert.equal(releaseSettings(policy, target).swipeBackPercent, 45);
  assert.equal(releaseSettings(policy, target).mobileSwipeBack, true);
  for (const other of [{ platform: "web" }, { channel: "nightly" }, { bucket: 10 }, { version: "1.1.0" }])
    assert.equal(releaseSettings(policy, { ...target, ...other }).mobileSwipeBack, false);
  assert.equal(releaseSettings({ ...policy, disabled: ["mobileSwipeBack"] }, target).mobileSwipeBack, false);
  assert.deepEqual(releaseSettings(policy, target, policyExpiry(policy)), {
    mobileSwipeBack: true,
    swipeBackPercent: 36,
    hostPatch: null,
  });
});

test("Nightly patches must target Nightly alone, without changing Stable eligibility", async () => {
  const hostPatch = { version: "0.1.5-nightly.5401", sha256: ["a".repeat(64)] };
  for (const channels of [undefined, ["stable"], ["beta", "nightly"]]) {
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rules: [{ channels, hostPatch }] }));
  }
  const config = { ...input, rules: [{ channels: ["nightly"], hostPatch }] };
  const { policy } = await verifyReleasePolicy(await signPolicy(config, keys.privateKey, key), key);
  assert.equal(releaseSettings(policy, { ...target, channel: "stable" }).hostPatch, null);
  assert.deepEqual(releaseSettings(policy, { ...target, channel: "nightly" }).hostPatch, hostPatch);
});

test("a single stop list covers both the managed Host and client updates", async () => {
  const policy = {
    ...input,
    paused: ["host", "desktop", "android", "ios", "web", "cli"],
    rules: [{ hostPatch: { version: "1.1.1", scope: "all", sha256: ["c".repeat(64)] } }],
  };
  const verified = await verifyReleasePolicy(await signPolicy(policy, keys.privateKey, key), key);
  assert.equal(releaseSettings(verified.policy, target).hostPatch, null);
});

test("unknown flags, commands, invalid percentages and unbounded configuration are rejected", () => {
  for (const rule of [
    { command: "no" },
    { mobileSwipeBack: true, permissionMode: "full" },
    { swipeBackPercent: 10 },
    { hostPatch: { version: "2.3.4", sha256: [] } },
    { percent: 101, mobileSwipeBack: false },
  ])
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rules: [rule] }));
});

test("reject tampering, missing pin, rollback, conflicting revision and expiry", async () => {
  const signed = await signPolicy(input, keys.privateKey, key);
  await assert.rejects(verifyReleasePolicy(signed, ""));
  await assert.rejects(verifyReleasePolicy({ ...signed, payload: `${signed.payload} ` }, key));
  const latest = await verifyReleasePolicy(signed, key);
  assert.equal(acceptReleasePolicy(latest, latest), latest);
  assert.throws(() => acceptReleasePolicy(latest, undefined, latest.policy.issuedAt - 1));
  assert.throws(() => acceptReleasePolicy(latest, undefined, policyExpiry(latest.policy)));
  for (const revision of [2, 3]) {
    const old = await signPolicy({ ...input, revision, rules: [] }, keys.privateKey, key);
    const previous = await verifyReleasePolicy(old, key);
    assert.throws(() => acceptReleasePolicy(previous, latest));
  }
});

const authorization = { accountId: "test", namespaceId: "test", token: "test", privateKey: keys.privateKey };
const publicUrl = "https://releases.ramulus.dev/policy-v1.json";
const kvUrl = "https://api.cloudflare.com/client/v4/accounts/test/storage/kv/namespaces/test/values/policy-v1.json";
const hour = 3600_000;

test("renewal uses the live revision and preserves the reviewed TTL, rules, stops and rollout order", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const config = {
    ...input,
    ttlHours: 168,
    disabled: ["hostPatch"],
    paused: ["android"],
    rollouts: [{ component: "ios", channel: "stable", version: "1.2.3", percent: 0 }],
  };
  const before = await signPolicy({ ...config, revision: 9 }, keys.privateKey, key);
  let live = before;
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    if (url === publicUrl) {
      assert.equal(init.headers, undefined);
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      return Response.json(live);
    }
    assert.equal(url, kvUrl);
    if (init.method === "PUT") {
      writes++;
      live = JSON.parse(init.body);
      return Response.json({ success: true });
    }
    return Response.json(live);
  });
  now += 96 * hour - 1;
  assert.equal((await inspectRenewal(config, key)).due, false);
  now++;
  const plan = await inspectRenewal(config, key);
  assert.equal(plan.due, true);
  assert.equal(plan.next.revision, 10);
  assert.equal(writes, 0);
  const receipt = await publishPolicy(config, authorization, key, plan.digest);
  assert.equal(receipt.revision, 10);
  assert.equal(await confirmPublication(receipt, key), now + 168 * hour);
  const verified = await verifyReleasePolicy(live, key);
  assert.deepEqual(verified.policy, { ...config, revision: 10, issuedAt: now });
  assert.equal((await inspectRenewal(config, key)).due, false);
  await assert.rejects(publishPolicy(config, authorization, key, plan.digest), /changed/);
  assert.equal(writes, 1);
});

test("renewal fails closed on drift, missing state, expiry and a changed payload during approval", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const original = await signPolicy(input, keys.privateKey, key);
  let live = original;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(url === publicUrl || url === kvUrl);
    assert.notEqual(init.method, "PUT");
    return live ? Response.json(live) : new Response(null, { status: 404 });
  });
  now += 12 * hour;
  const plan = await inspectRenewal(input, key);
  assert.equal(plan.due, true);
  for (const change of [
    { rules: input.rules.toReversed() },
    { ttlHours: 72 },
    { paused: ["host"] },
    { disabled: ["hostPatch"] },
    { revision: input.revision + 1 },
  ]) {
    const changed = { ...input, ...change };
    await assert.rejects(inspectRenewal(changed, key), /differ/);
    await assert.rejects(publishPolicy(changed, authorization, key, plan.digest), /differ/);
  }
  await assert.rejects(publishPolicy(input, authorization, key, ""), /digest/);
  live = await signPolicy(input, keys.privateKey, key);
  await assert.rejects(publishPolicy(input, authorization, key, plan.digest), /changed/);
  live = null;
  await assert.rejects(publishPolicy({ ...input, revision: 1 }, authorization, key, plan.digest), /current/);
  await assert.rejects(inspectRenewal(input, key), /404/);
  live = { ...original, payload: `${original.payload} ` };
  await assert.rejects(inspectRenewal(input, key), /signature/);
  await assert.rejects(publishPolicy(input, authorization, key, plan.digest), /signature/);
  live = original;
  now += 12 * hour;
  await assert.rejects(inspectRenewal(input, key), /Stale/);
  await assert.rejects(publishPolicy(input, authorization, key, plan.digest), /Stale/);
});

test("readback waits for propagation, rejects conflicting signed data and never repeats the write", async (t) => {
  const older = await signPolicy(input, keys.privateKey, key);
  const config = { ...input, revision: 4 };
  let stored;
  let reads = 0;
  let writes = 0;
  const check = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === kvUrl) {
      if (init.method !== "PUT") return Response.json(older);
      writes++;
      stored = JSON.parse(init.body);
      return Response.json({ success: true });
    }
    assert.equal(url, publicUrl);
    reads++;
    if (reads === 1) return new Response(null, { status: 503 });
    return Response.json(reads < 4 ? older : stored);
  });
  const receipt = await publishPolicy(config, authorization, key);
  const wait = async () => {};
  await confirmPublication(receipt, key, wait);
  assert.equal(reads, 4);
  stored = await signPolicy({ ...config, rules: [] }, keys.privateKey, key);
  await assert.rejects(confirmPublication(receipt, key, wait), /different/);
  check.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(confirmPublication(receipt, key, wait), /not confirmed/);
  assert.equal(writes, 1);
});

test("bound the public and KV response even with no Content-Length", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("x".repeat(65537)));
  await assert.rejects(inspectRenewal(input, key), /exceeds/);
  await assert.rejects(publishPolicy(input, authorization, key, "a".repeat(64)), /exceeds/);
});

test("manual distribution verifies the pin, updates only the policy key and never overwrites a newer revision", async (t) => {
  const kv = new Map();
  const env = { RELEASES_KV: kv };
  const request = new Request("https://releases.ramulus.dev/policy-v1.json");
  assert.equal((await worker.fetch(request, env)).status, 404);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.endsWith("/values/policy-v1.json"));
    if (options.method === "PUT") kv.set("policy-v1.json", options.body);
    return worker.fetch(request, env);
  });
  const options = { privateKey: keys.privateKey, token: "test", namespaceId: "test", accountId: "test" };
  await assert.rejects(publishPolicy(input, options, key));
  await publishPolicy({ ...input, revision: 1 }, options, key);
  await publishPolicy(input, options, key);
  await assert.rejects(publishPolicy(input, options, key));
  await assert.rejects(
    publishPolicy(
      { ...input, revision: 4 },
      { ...options, privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey },
      key,
    ),
  );
  const response = await worker.fetch(request, env);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal((await verifyReleasePolicy(await response.json(), key)).policy.revision, 3);
  assert.equal((await worker.fetch(new Request(request, { method: "HEAD" }), env)).body, null);
  assert.equal(kv.size, 1);
});

test("one policy gates exact client versions and immutable artifacts, honoring local cohorts and global pauses", async () => {
  const { updateDisposition } = await import("../packages/core/src/release-policy.ts");
  const digest = "c".repeat(64);
  for (const component of ["desktop", "android", "ios", "web", "cli"]) {
    const pins = component === "web" ? { revision: "a".repeat(40) } : component === "ios" ? {} : { sha256: [digest] };
    const version = component === "web" ? "2026.12.24.2" : "1.2.1";
    const rule = { component, version, channel: "stable", percent: 15, versions: ["1.2.0"], ...pins };
    const { policy } = await verifyReleasePolicy(
      await signPolicy({ ...input, rollouts: [rule] }, keys.privateKey, key),
      key,
    );
    const offer = {
      component,
      version,
      channel: "stable",
      installed: "1.2.0",
      platform: "web",
      revision: pins.revision,
      sha256: pins.sha256?.[0],
    };
    assert.equal(updateDisposition(policy, offer, 14), "offer");
    assert.equal(updateDisposition(policy, offer, 15), "hold");
    assert.equal(updateDisposition(policy, { ...offer, version: "2.0.0" }, 13), "hold");
    assert.equal(updateDisposition(policy, { ...offer, installed: "1.1.0" }, 13), "hold");
    assert.equal(updateDisposition({ ...policy, paused: [component] }, offer, 0), "hold");
    assert.equal(updateDisposition(policy, offer, 0, policyExpiry(policy)), "hold");
    if (offer.sha256) assert.equal(updateDisposition(policy, { ...offer, sha256: "f".repeat(64) }, 0), "hold");
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rollouts: [rule, rule] }));
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rollouts: [{ ...rule, prefetch: true }] }));
  }
});
