import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { access, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  AgentProcess,
  findAgentBinary,
  findExecutableOnPath,
  readPathEnv,
  resolveAgentLaunch,
  resolveSafeTempDir,
  runCommand,
  sanitizeChildTempEnv,
  stripHostInternalEnv,
  withTimeout,
} from "./process.ts";

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, access: vi.fn(fs.access), open: vi.fn(fs.open) };
});

it("bounds cold PATH checks, preserves precedence and skips aliases and later batches", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-path-"));
  const dirs = Array.from({ length: 32 }, (_, i) => join(root, String(i)));
  const command = "example-agent.exe";
  const first = dirs[1]!;
  const later = dirs[3]!;
  try {
    for (const dir of [first, later]) {
      mkdirSync(dir);
      writeFileSync(join(dir, command), "", { mode: 0o700 });
    }
    const paths = [first, first, later, ...dirs];
    vi.mocked(access).mockClear();
    const hits = await Promise.all(Array.from({ length: 32 }, () => findExecutableOnPath(command, paths)));
    expect(hits.every((path) => path === join(first, command))).toBe(true);
    expect(vi.mocked(access).mock.calls.length).toBeLessThan(dirs.length);
    expect(vi.mocked(access).mock.calls.filter(([path]) => path === join(first, command))).toHaveLength(1);
    vi.mocked(access).mockClear();
    expect(await findExecutableOnPath("missing.exe", paths)).toBeNull();
    expect(access).toHaveBeenCalledTimes(dirs.length);
    rmSync(join(first, command));
    expect(await findExecutableOnPath(command, paths, {}, { fresh: true })).toBe(join(later, command));
  } finally {
    findAgentBinary.invalidateCache();
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "shares a managed script read until invalidated and retries read errors",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-script-"));
    const release = join(root, "codex", "version-test");
    const script = join(release, "codex");
    const env = { PATH: root };
    const launch = () => resolveAgentLaunch("codex", "codex", { env, managedRoot: root });
    try {
      mkdirSync(release, { recursive: true });
      writeFileSync(script, "#!/usr/bin/env node\n", { mode: 0o700 });
      writeFileSync(
        join(root, "codex", "current.json"),
        JSON.stringify({ version: "1.0.0", entry: "version-test/codex" }),
      );
      vi.mocked(open).mockClear().mockRejectedValueOnce(new Error("read failed"));
      await expect(launch()).rejects.toThrow("read failed");
      const launches = await Promise.all(Array.from({ length: 32 }, launch));
      expect(open).toHaveBeenCalledTimes(2);
      expect(launches.every((item) => item?.env.PATH === root + delimiter + dirname(process.execPath))).toBe(true);
      writeFileSync(script, "#!/bin/sh\n");
      findAgentBinary.invalidateCache();
      expect((await launch())?.env).toBe(env);
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      findAgentBinary.invalidateCache();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "drains final frames and closes when a descendant inherits the pipe",
  async () => {
    const proc = new AgentProcess(
      process.execPath,
      [
        "-e",
        `
      const { spawn } = require("node:child_process");
      const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], {
        stdio: ["ignore", "inherit", "ignore"],
      });
      descendant.unref();
      console.log(JSON.stringify({ final: true }));
      process.exitCode = 3;
      `,
      ],
      { cwd: tmpdir(), env: process.env },
    );
    const frames: unknown[] = [];
    proc.onFrame((frame) => frames.push(frame));
    try {
      expect(await withTimeout(proc.exited, 2_000, "process group close")).toMatchObject({ code: 3 });
      expect(frames).toEqual([{ final: true }]);
    } finally {
      await proc.terminate(0);
    }
  },
);

it("never exposes ACP binding markers or the Host gateway secret to CLI version probes", async () => {
  const env = {
    ...process.env,
    RAMULUS_MAGPIE_API_KEY: "gateway-secret",
    RAMULUS_MAGPIE_ACP_URL: "private",
    RAMULUS_MAGPIE_ACP_BINDING: "private",
  };
  const res = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write(Object.keys(process.env).filter(k=>k.startsWith('RAMULUS_MAGPIE_')).join(','))"],
    { env, timeoutMs: 5_000 },
  );
  expect(res.ok).toBe(true);
  expect(res.stdout).toBe("");
  expect(env.RAMULUS_MAGPIE_API_KEY).toBe("gateway-secret");
});

it("uses a working Windows temp directory for all stale aliases, even after a cached directory disappears", () => {
  const root = mkdtempSync(join(tmpdir(), "Windows temp "));
  try {
    if (process.platform !== "win32")
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const old = join(root, "old");
    mkdirSync(old);
    const env = { Temp: old, tMp: root, TMPDIR: old };
    expect(resolveSafeTempDir(env)).toBe(old);
    rmSync(old, { recursive: true });
    expect(resolveSafeTempDir(env)).toBe(root);
    expect(sanitizeChildTempEnv(env)).toEqual({ Temp: root, tMp: root, TMPDIR: root });
    expect(env.Temp).toBe(old);
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("rechecks a replaced temp directory on every launch", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-temp-"));
  const preferred = join(root, "scratch");
  const env = { TMPDIR: preferred, TMP: root };
  try {
    mkdirSync(preferred);
    expect(resolveSafeTempDir(env)).toBe(preferred);
    rmSync(preferred, { recursive: true });
    expect(sanitizeChildTempEnv(env).TMPDIR).toBe(root);
    mkdirSync(preferred);
    expect(resolveSafeTempDir(env)).toBe(preferred);
    expect(env.TMPDIR).toBe(preferred);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("repairs missing TMPDIR/TMP/TEMP before spawning child processes", async () => {
  const missing = join(tmpdir(), `ramulus-missing-tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const brokenEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: missing, TMP: missing, TEMP: missing };

  const safe = resolveSafeTempDir(brokenEnv);
  expect(existsSync(safe)).toBe(true);
  expect(safe).not.toBe(missing);

  const sanitized = sanitizeChildTempEnv(brokenEnv);
  expect(sanitized.TMPDIR).toBe(safe);
  expect(sanitized.TMP).toBe(process.platform === "win32" ? safe : undefined);
  expect(sanitized.TEMP).toBe(process.platform === "win32" ? safe : undefined);

  const res = await runCommand(process.execPath, ["-e", "process.stdout.write(process.env.TMPDIR ?? '')"], {
    env: brokenEnv,
    timeoutMs: 5_000,
  });
  expect(res.ok).toBe(true);
  expect(res.stdout).not.toBe(missing);
  if (process.platform !== "win32") {
    expect(existsSync(res.stdout)).toBe(true);
  }
});

it.skipIf(process.platform === "win32")(
  "runCommand reaps process-group grandchildren on timeout and finishes promptly when a grandchild holds stdout",
  async () => {
    // 1. Timeout reaps the entire process group (wrapper + sleeping child).
    const t0 = Date.now();
    const timed = await runCommand(
      process.execPath,
      [
        "-e",
        `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" });
        process.stdout.write(String(child.pid) + "\\n");
        setTimeout(() => {}, 10000);
        `,
      ],
      { env: process.env, timeoutMs: 250 },
    );
    expect(timed.ok).toBe(false);
    expect(timed.failure).toBe("timed out");
    expect(Date.now() - t0).toBeLessThan(2_000);
    const childPid = Number(timed.stdout.trim());
    if (Number.isInteger(childPid) && childPid > 0) {
      await new Promise((r) => setTimeout(r, 150));
      expect(() => process.kill(childPid, 0)).toThrow();
    }

    // 2. Normal exit settles promptly even if a background descendant inherited stdout.
    const t1 = Date.now();
    const drained = await runCommand(
      process.execPath,
      [
        "-e",
        `
        const { spawn } = require("node:child_process");
        const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
          stdio: ["ignore", "inherit", "ignore"],
        });
        descendant.unref();
        process.stdout.write("1.2.3\\n");
        `,
      ],
      { env: process.env, timeoutMs: 4_000 },
    );
    expect(drained.ok).toBe(true);
    expect(drained.stdout.trim()).toBe("1.2.3");
    expect(Date.now() - t1).toBeLessThan(2_000);
  },
);

it("reads Path/path fallback env vars and discovers binaries in extraUserBins using HOME or USERPROFILE", async () => {
  expect(readPathEnv({ PATH: "/a", Path: "/b" })).toBe("/a");
  expect(readPathEnv({ Path: "/b" })).toBe("/b");
  expect(readPathEnv({ path: "/c" })).toBe("/c");
  expect(readPathEnv({})).toBe("");

  const dir = mkdtempSync(join(tmpdir(), "ramulus-proc-bins-"));
  try {
    const dirsToTest: Array<[string[], string]> = [
      [[".opencode", "bin"], "opencode-fake"],
      [[".grok", "bin"], "grok-fake"],
      [[".pi", "agent", "bin"], "pi-fake"],
      [[".bun", "bin"], "bun-fake"],
      [[".cargo", "bin"], "cargo-fake"],
    ];
    for (const [segments, binName] of dirsToTest) {
      const binDir = join(dir, ...segments);
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, binName), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    }

    // Discovers extraUserBins via USERPROFILE when HOME is unset.
    for (const [segments, binName] of dirsToTest) {
      const found = await findAgentBinary(binName, binName, { USERPROFILE: dir });
      expect(found?.path, binName).toBe(join(dir, ...segments, binName));
    }

    // Also respects Windows-style `Path` env casing when `PATH` is unset.
    const customBinDir = join(dir, "custom-bin");
    mkdirSync(customBinDir, { recursive: true });
    writeFileSync(join(customBinDir, "win-tool"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const viaPath = await findAgentBinary("win-tool", "win-tool", { Path: customBinDir });
    expect(viaPath?.path).toBe(join(customBinDir, "win-tool"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stripHostInternalEnv & resolveAgentLaunch strip Desktop bridge tokens and raw computer sockets while keeping Agent vars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-strip-env-"));
  try {
    const fakeBin = join(dir, "fake-agent");
    writeFileSync(fakeBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const rawEnv: NodeJS.ProcessEnv = {
      PATH: dir,
      RAMULUS_HOST_URL: "http://127.0.0.1:4317",
      RAMULUS_HOST_SOCKET: "/tmp/ramulus/agent.sock",
      RAMULUS_AGENT_TOKEN: "agent-tok-123",
      RAMULUS_SKILLS_DIR: "/tmp/ramulus/skills",
      RAMULUS_EXPORT_REGION: "not-for-other-targets",
      RAMULUS_HOST_TOKEN: "host-secret",
      RAMULUS_VAULT_KEY_FILE: "/tmp/vault.key",
      RAMULUS_PUSH_GATEWAY_TOKEN: "push-secret",
      RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: "http://127.0.0.1:49155",
      RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "bridge-secret",
      RAMULUS_DESKTOP_RENDER_BRIDGE_URL: "http://127.0.0.1:49154",
      RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN: "render-secret",
      RAMULUS_COMPUTER_SOCKET: "/tmp/ramulus/computer.sock",
      RAMULUS_COMPUTER_MEDIA_SOCKET: "/tmp/ramulus/computer-media.sock",
      RAMULUS_COMPUTER_OWNER_PID: "12345",
      RAMULUS_MANAGED_INSTANCE_ID: "inst-abc",
      RAMULUS_MANAGED_MAINTENANCE: "1",
      RAMULUS_MANAGED_HOST_ID: "host-abc",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_CHANNEL_FD: "3",
      NODE_CHANNEL_SERIALIZATION_MODE: "json",
    };

    const stripped = stripHostInternalEnv(rawEnv);
    expect(stripped.RAMULUS_EXPORT_REGION).toBeUndefined();
    expect(stripped.RAMULUS_AGENT_TOKEN).toBe("agent-tok-123");
    expect(stripped.RAMULUS_HOST_URL).toBe("http://127.0.0.1:4317");
    expect(stripped.RAMULUS_HOST_SOCKET).toBe("/tmp/ramulus/agent.sock");
    expect(stripped.RAMULUS_SKILLS_DIR).toBe("/tmp/ramulus/skills");
    for (const forbidden of [
      "RAMULUS_HOST_TOKEN",
      "RAMULUS_VAULT_KEY_FILE",
      "RAMULUS_PUSH_GATEWAY_TOKEN",
      "RAMULUS_DESKTOP_BROWSER_BRIDGE_URL",
      "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
      "RAMULUS_DESKTOP_RENDER_BRIDGE_URL",
      "RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN",
      "RAMULUS_COMPUTER_SOCKET",
      "RAMULUS_COMPUTER_MEDIA_SOCKET",
      "RAMULUS_COMPUTER_OWNER_PID",
      "RAMULUS_MANAGED_INSTANCE_ID",
      "RAMULUS_MANAGED_MAINTENANCE",
      "RAMULUS_MANAGED_HOST_ID",
      "ELECTRON_RUN_AS_NODE",
      "NODE_CHANNEL_FD",
      "NODE_CHANNEL_SERIALIZATION_MODE",
    ]) {
      expect(stripped[forbidden], forbidden).toBeUndefined();
    }

    const launch = await resolveAgentLaunch("fake", "fake-agent", { env: rawEnv });
    expect(launch).not.toBeNull();
    expect(launch?.env.RAMULUS_AGENT_TOKEN).toBe("agent-tok-123");
    expect(launch?.env.RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN).toBeUndefined();
    expect(launch?.env.RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN).toBeUndefined();
    expect(launch?.env.RAMULUS_COMPUTER_SOCKET).toBeUndefined();
    expect(launch?.env.RAMULUS_HOST_TOKEN).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("waitForStderr yields for late stderr lines arriving after stdout and stays bounded when silent", async () => {
  const proc = new AgentProcess(
    process.execPath,
    [
      "-e",
      `
      process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
      setTimeout(() => process.stderr.write("late diagnostic\\n"), 30);
      setTimeout(() => {}, 10_000);
      `,
    ],
    { cwd: tmpdir(), env: process.env },
  );
  try {
    await new Promise<void>((resolve) => {
      proc.onFrame((frame) => {
        if (frame.ready) resolve();
      });
    });
    await proc.waitForStderr(500);
    expect(proc.stderrTail()).toContain("late diagnostic");

    // Silent wait returns cleanly once the bounded timeout elapses.
    const t0 = Date.now();
    await proc.waitForStderr(40);
    expect(Date.now() - t0).toBeLessThan(1_000);
  } finally {
    await proc.terminate(0);
  }

  // Already-exited process resolves immediately without waiting for maxWaitMs.
  const tExited = Date.now();
  await proc.waitForStderr(500);
  expect(Date.now() - tExited).toBeLessThan(200);
});
