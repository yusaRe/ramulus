import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { launchIosApp } from "../accept-mobile.ts";

const device = "00000000-1111-2222-3333-444444444444";
const bundleId = "dev.ramulus.mobile";
const options = { device, bundleId, clearData: false, timeout: "4m" };
const inventory = JSON.stringify({
  devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [{ name: "Test Phone", udid: device, state: "Booted" }] },
});

function simulator(t, run) {
  const command = t.mock.method(childProcess, "execFileSync", (bin, args, { timeout }) => {
    assert.equal(bin, "xcrun");
    return run(args, timeout);
  });
  syncBuiltinESMExports();
  t.after(() => {
    command.mock.restore();
    syncBuiltinESMExports();
  });
  return command.mock;
}

test("a pinned Simulator launches once with the cold-start budget and no repeated inventory", (t) => {
  t.mock.method(Date, "now", () => 1_000);
  const calls = simulator(t, (args, timeout) => {
    assert.deepEqual(args, ["simctl", "launch", device, bundleId]);
    assert.equal(timeout, 240_000);
    return `${bundleId}: 1234\n`;
  });
  assert.equal(launchIosApp("xcrun", options), device);
  assert.equal(calls.callCount(), 1);
});

test("a named Simulator shares the launch budget with lookup and restarts only on request", (t) => {
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const calls = simulator(t, (args, timeout) => {
    if (args[1] === "list") {
      assert.equal(timeout, 90_000);
      now += 13_000;
      return inventory;
    }
    assert.deepEqual(args, ["simctl", "launch", "--terminate-running-process", device, "example.app"]);
    assert.equal(timeout, 77_000);
    return "example.app: 2345\r\n";
  });
  assert.equal(
    launchIosApp("xcrun", { device: "Test Phone", bundleId: "example.app", clearData: true, timeout: "90s" }),
    device,
  );
  assert.equal(calls.callCount(), 2);
});

test("an exhausted or invalid budget never starts an app", (t) => {
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const calls = simulator(t, (args) => {
    assert.equal(args[1], "list");
    now += 500;
    return inventory;
  });
  for (const timeout of ["0", "0.1ms", "bad", "2147483648ms"]) {
    assert.throws(() => launchIosApp("xcrun", { ...options, timeout }), /timeout/);
  }
  assert.equal(calls.callCount(), 0);
  assert.throws(
    () => launchIosApp("xcrun", { ...options, device: "Test Phone", timeout: "500ms" }),
    /lookup exhausted/,
  );
  assert.equal(calls.callCount(), 1);
});

test("timeouts identify the stage and never repeat a launch with an unknown outcome", (t) => {
  const calls = simulator(t, () => {
    throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  });
  assert.throws(() => launchIosApp("xcrun", { ...options, device: "Test Phone" }), /device lookup timed out/);
  assert.throws(() => launchIosApp("xcrun", options), /app launch timed out/);
  assert.equal(calls.callCount(), 2);
});

test("never accept a failed command, an unrelated process or an empty receipt", (t) => {
  let result;
  simulator(t, () => {
    if (result === undefined) throw new Error("application not installed");
    return result;
  });
  assert.throws(() => launchIosApp("xcrun", options), /application not installed/);
  for (result of ["", `${bundleId}: 0`, `${bundleId}.debug: 123`, `${bundleId}: 1abc`]) {
    assert.throws(() => launchIosApp("xcrun", options), /PID/);
  }
});
