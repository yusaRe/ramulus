import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeQrFromImageData } from "../../../packages/workbench-ui/src/ui/qr-decode.ts";
import { connectAccount, defaultProfile, deviceInvitation, serviceUnit, terminalQr } from "./linux-onboard.mjs";
import { parseCommand, target } from "./start.mjs";

const relay = { kind: "relay", origin: "wss://relay.ramulus.app" };
const active = { relayMode: "official", relayConfigured: true, relay: { connected: true } };
const invitation = { invitation: "ramulus-invite:abc_123", routes: [relay], fingerprint: "TEST", expiresAt: 9000 };
const pause = async () => {};
test("the wizard suggests a light installation when less than 1 GiB remains", () => {
  assert.equal(defaultProfile(1024 ** 3 - 1), "2");
  assert.equal(defaultProfile(1024 ** 3), "1");
});

test("the interactive entry points reject extra options, redirected input and output before opening a profile", (t) => {
  const owner = mkdtempSync(join(tmpdir(), "linux-install-"));
  t.after(() => rmSync(owner, { force: true, recursive: true }));
  const entry = join(owner, "start.mjs");
  copyFileSync(join(import.meta.dirname, "start.mjs"), entry);
  writeFileSync(join(owner, "linux-onboard.mjs"), "throw Error('unexpected call')");
  writeFileSync(join(owner, "package.json"), JSON.stringify({ ...target(), version: "0.1.0" }));
  for (const mode of ["onboard", "connect"]) {
    assert.deepEqual(parseCommand([mode], {}), { mode, port: "14317", rest: [] });
    for (const extra of ["--yes", "--json", "--admin"]) assert.equal(parseCommand([mode, extra], {}), null);
    const profile = join(owner, "profile");
    const result = spawnSync(process.execPath, [entry, mode], {
      encoding: "utf8",
      env: { HOME: owner, RAMULUS_HOME: profile, RAMULUS_LOCALE: "en" },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /private terminal/);
    assert.equal(existsSync(profile), false);
    assert.doesNotMatch(result.stdout, /invite#|pair#/);
  }
});

test("provisioning reads back uncertain state and waits for connectivity before issuing one owner invitation", async () => {
  const commands = [];
  const responses = [
    { data: { relayMode: "off", relayConfigured: false } },
    null,
    { data: { ...active, relay: { connected: false } } },
    { data: active },
    { data: invitation },
  ];
  const result = await deviceInvitation(
    (...args) => {
      commands.push(args);
      return responses.shift();
    },
    "owner",
    pause,
  );
  assert.equal(result.link, "https://ramulus.app/invite#abc_123");
  assert.deepEqual(commands.slice(0, 4), [
    ["relay"],
    ["relay", "--provision", "--mode", "official"],
    ["relay"],
    ["relay"],
  ]);
  assert.deepEqual(commands[4], [
    "invite",
    "--full-access",
    "--capability",
    "read",
    "--capability",
    "operate",
    "--capability",
    "computer",
    "--capability",
    "admin",
    "--capability",
    "dispatch",
    "--relay",
  ]);
});

test("the official Nightly invitation stays on the Nightly web app", async () => {
  const webInviteUrl = "https://nightly.ramulus.app/invite#abc_123";
  const issued = await deviceInvitation(
    (cmd) => ({ data: cmd === "relay" ? active : { ...invitation, webInviteUrl } }),
    "owner",
    pause,
  );
  assert.equal(issued.link, webInviteUrl);
});

test("a coding invitation uses the existing Relay and carries no Computer or administrator grant", async () => {
  const commands = [];
  const url = "https://team.example/invite#abc_123";
  const result = await deviceInvitation(
    (...args) => {
      commands.push(args);
      return {
        data: args[0] === "relay" ? { ...active, relayMode: "self_hosted" } : { ...invitation, webInviteUrl: url },
      };
    },
    "coding",
    pause,
  );
  assert.equal(result.link, url);
  assert.deepEqual(commands, [
    ["relay"],
    [
      "invite",
      "--all-workspaces",
      "--capability",
      "read",
      "--capability",
      "operate",
      "--capability",
      "dispatch",
      "--relay",
    ],
  ]);
});

test("missing, offline and invalid routes cannot trigger an unsolicited provision or an invitation replay", async () => {
  for (const status of [
    null,
    { relayMode: "self_hosted", relayConfigured: false },
    { ...active, relay: { connected: false } },
  ]) {
    const result = await deviceInvitation(
      (...args) => {
        assert.deepEqual(args, ["relay"]);
        return { data: status };
      },
      "owner",
      pause,
    );
    assert.equal(result, null);
  }
  for (const data of [null, { ...invitation, routes: [{ kind: "lan" }] }]) {
    let calls = 0;
    assert.equal(
      await deviceInvitation(
        (cmd) => {
          if (cmd === "relay") return { data: active };
          calls++;
          return { data };
        },
        "owner",
        pause,
      ),
      null,
    );
    assert.equal(calls, 1);
  }
  assert.equal(await deviceInvitation(() => assert.fail("unknown role"), "other", pause), null);
});

test("self-hosted Relay without a usable web shell keeps the invitation inside a native link", async () => {
  for (const webInviteUrl of [
    null,
    "not a URL",
    "https://team.example/not-invite#abc_123",
    "http://example.org/invite#abc_123",
    "https://example.org/invite#other",
  ]) {
    const issued = await deviceInvitation(
      (cmd) => ({ data: cmd === "relay" ? { ...active, relayMode: "self_hosted" } : { ...invitation, webInviteUrl } }),
      "coding",
      pause,
    );
    assert.equal(issued.link, "ramulus://invite#abc_123");
  }
});

test("terminal QR keeps the quiet zone and falls back to the link when the terminal is narrow or short", () => {
  const link = "https://ramulus.app/invite#abc_123";
  assert.equal(terminalQr(link, 10, 100), null);
  assert.equal(terminalQr(link, 100, 8), null);
  const lines = terminalQr(link, 60, 40).split("\n");
  assert.match(lines[0].replace("\x1b[30;107m", "").replace("\x1b[0m", ""), /^ +$/);
  assert.ok(lines.some((row) => row.includes("\x1b[40m \x1b[107m")));
  assert.ok(!lines.some((row) => row.includes("█")));
  assert.doesNotMatch(lines.join(""), /abc_123/);
});

test("large terminals can show a QR without relying on the font's block glyphs", () => {
  const lines = terminalQr("https://demo.example.invalid/invite#abc_123", 160, 80).split("\n");
  const width = lines.length * 2;
  assert.ok(lines.some((line) => line.includes("\x1b[40m")));
  for (const line of lines) {
    const spaces = line.replaceAll("\x1b[107m", "").replaceAll("\x1b[40m", "").replaceAll("\x1b[0m", "");
    assert.equal(spaces, " ".repeat(width));
  }
});

test("the Workbench scanner reads a large terminal invitation with a one-pixel gap below glyphs", () => {
  // Model an 8×17 terminal font. Background colors fill the cell, while
  // glyphs can leave one untouched scanline below their ink.
  const value = `https://demo.example.invalid/invite#${"Az09_-".repeat(149)}`;
  const lines = terminalQr(value, 180, 100).split("\n");
  const cells = lines.map((line) => {
    assert.ok(line.startsWith("\x1b[30;107m") && line.endsWith("\x1b[0m"));
    return line.slice("\x1b[30;107m".length, -"\x1b[0m".length).replaceAll("\x1b[40m \x1b[107m", "#");
  });
  const width = cells[0].length * 8;
  const height = cells.length * 17;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    const row = cells[Math.floor(y / 17)];
    const scan = y % 17;
    for (let x = 0; x < width; x++) {
      const cell = row[Math.floor(x / 8)];
      if (cell === "#" || (scan < 16 && (cell === "█" || cell === (scan < 8 ? "▀" : "▄")))) {
        const index = (y * width + x) * 4;
        pixels.fill(0, index, index + 3);
      }
    }
  }
  assert.equal(decodeQrFromImageData(pixels, width, height), value);
});

test("the user unit starts one selected mode without sending invitations from the service", () => {
  const template = "[Service]\nExecStart=%h/.local/opt/ramulus-host/ramulus-host serve\n";
  const full = serviceUnit(template, "ramulus-host", true);
  assert.match(full, /serve --virtual-desktop\n/);
  const light = serviceUnit(template, "ramulus-host", false);
  assert.match(light, /Environment=RAMULUS_COMPUTER_AUTOSTART=0/);
  assert.doesNotMatch(light, /virtual-desktop/);
  assert.doesNotMatch(full + light, /invite|connect|relay|pair/);
  assert.throws(() => serviceUnit("unrelated", "ramulus-host", true));
});

function accountFixture({ bound = false, routes = [], configured = false } = {}) {
  const calls = [];
  const account = { enabled: true, bound, user: { id: "owner" } };
  const options = {
    t: (en) => en,
    command: "./ramulus-host",
    verified: () => true,
    login: () => {
      calls.push("login");
      account.bound = true;
      return true;
    },
    cloud: (cmd) => {
      calls.push(cmd);
      return {
        hostId: "linux",
        data: cmd === "hosts" ? { hosts: [{ hostId: "linux", online: true, routes }] } : { ...account },
      };
    },
    request: (cmd, ...args) => {
      assert.equal(cmd, "relay");
      calls.push([cmd, ...args].join(" "));
      if (args.includes("--provision")) configured = true;
      return { data: configured ? active : { relayMode: "off", relayConfigured: false } };
    },
  };
  return { options, calls };
}

test("account setup signs in once, asks before enabling Relay and confirms the Linux directory entry", async () => {
  const { options, calls } = accountFixture({ routes: [{ ...relay, hostPublicKey: "test", accessToken: "test" }] });
  const result = await connectAccount(
    options,
    async (question) => {
      assert.match(question, /official encrypted Relay/);
      assert.deepEqual(calls, ["status", "login", "status", "relay"]);
      return "y";
    },
    pause,
  );
  assert.equal(result, true);
  assert.deepEqual(calls.slice(4), ["status", "relay", "relay --provision --mode official", "sync", "hosts"]);
});

test("an existing login and a declined Relay stay local without an invitation or a write to access settings", async () => {
  const { options, calls } = accountFixture({ bound: true });
  assert.equal(await connectAccount(options, async () => "", pause), true);
  assert.deepEqual(calls, ["status", "relay", "sync", "hosts"]);
});

test("account setup preserves a configured Relay and does not report success before publication", async () => {
  const { options, calls } = accountFixture({ bound: true, configured: true });
  assert.equal(await connectAccount(options, async () => assert.fail("already configured"), pause), false);
  assert.deepEqual(calls, ["status", "relay", "sync", "hosts", "hosts", "hosts"]);
});

test("account setup rejects a changed owner or failed sign-in before provisioning", async () => {
  const { options, calls } = accountFixture();
  const previous = options.cloud;
  let changed = false;
  options.cloud = (cmd) =>
    changed ? { hostId: "linux", data: { bound: true, user: { id: "replacement" } } } : previous(cmd);
  assert.equal(
    await connectAccount(
      options,
      async () => {
        changed = true;
        return "yes";
      },
      pause,
    ),
    false,
  );
  assert.equal(
    calls.some((c) => c.includes("--provision")),
    false,
  );
  const failed = accountFixture();
  failed.options.login = () => false;
  assert.equal(await connectAccount(failed.options, async () => assert.fail("no login"), pause), false);
  assert.deepEqual(failed.calls, ["status"]);
});

test("account setup rejects incomplete Relay routes and a stale listing for a disconnected Relay", async () => {
  const missing = accountFixture({ bound: true, configured: true, routes: [relay] });
  assert.equal(await connectAccount(missing.options, async () => assert.fail("no prompt"), pause), false);
  const stale = accountFixture({
    bound: true,
    configured: true,
    routes: [{ ...relay, hostPublicKey: "key", accessToken: "token" }],
  });
  stale.options.request = () => ({ data: { ...active, relay: { connected: false } } });
  assert.equal(await connectAccount(stale.options, async () => assert.fail("no prompt"), pause), false);
});

test("account setup accepts a valid LAN and rejects a changed account at sync", async () => {
  const { options, calls } = accountFixture({
    bound: true,
    routes: [{ kind: "lan", origin: "http://192.168.1.2:14317" }],
  });
  assert.equal(await connectAccount(options, async () => "n", pause), true);
  const previous = options.cloud;
  calls.length = 0;
  options.cloud = (cmd) =>
    cmd === "sync" ? { hostId: "linux", data: { bound: true, user: { id: "replacement" } } } : previous(cmd);
  assert.equal(await connectAccount(options, async () => "n", pause), false);
  assert.deepEqual(calls, ["status", "relay"]);
});

test("late directory publication retries the read without repeating sign-in, provisioning or sync", async () => {
  const routes = [];
  const { options, calls } = accountFixture({ bound: true, configured: true, routes });
  const ready = await connectAccount(
    options,
    async () => assert.fail("already configured"),
    async () => {
      routes.push({ ...relay, hostPublicKey: "key", accessToken: "token" });
    },
  );
  assert.equal(ready, true);
  assert.deepEqual(calls, ["status", "relay", "sync", "hosts", "hosts"]);
});
