import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type LibraryLaunch, SlashCommandCatalog } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpAdapter, opencodeConfig } from "./acp.ts";
import { createClaudeAdapter } from "./claude.ts";
import { codexPermissionMode, codexWireEffort, createCodexAdapter, resolveCodexSelection } from "./codex.ts";
import { AgentProcess, binaryOverrideVar } from "./internal/process.ts";
import {
  discoveredSkillsFromCommands,
  parseAcpCommandsWithSkills,
  parseClaudeCommandsWithSkills,
  parseCodexSkills,
} from "./internal/slash-commands.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(extra: NodeJS.ProcessEnv = {}, mode: "ask" | "auto" | "full" = "ask") {
  const fx = fixtureEnv("codex", "fake-codex.mjs", extra);
  const adapter = createCodexAdapter({ env: fx.env });
  const session = await adapter.start(startOptions(fx.dir, { permissionMode: mode, model: "m-a", effort: "low" }));
  sessions.push(session);
  return { fx, adapter, session, events: new EventLog(session) };
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("codex adapter", () => {
  it("carries a native default and effort without writing the catalog default to turn/start", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", {
      FAKE_THREAD_MODEL: "route/observed",
      FAKE_THREAD_EFFORT: "high",
    });
    const session = await createCodexAdapter({ env: fx.env }).start(
      startOptions(fx.dir, { model: null, effort: null }),
    );
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("hello"));
    expect(await events.waitFor("turn.nativeAnchor")).toMatchObject({
      runtimeModel: { model: "route/observed", effort: "high" },
    });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((x) => x.method === "turn/start")?.params).not.toHaveProperty("model");
  });
  it("does not poll or publish a foreground PTY while exec_command is waiting", async () => {
    const { fx, session, events } = await open();
    await session.send(text("terminals-foreground"));
    await events.waitFor("turn.done");
    expect(events.of("tool.done")).toHaveLength(1);
    expect(events.of("tasks.updated")).toEqual([]);
    expect(fx.inbound().some((frame) => frame.method === "thread/backgroundTerminals/list")).toBe(false);
  });

  it("restores surviving terminals on an idle resume", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_RESUME_TERMINALS: "idle" });
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.resume({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);
    expect(await events.waitFor("tasks.updated")).toMatchObject({
      nativeId: "thread-42",
      tasks: [{ id: "123" }, { id: "234" }],
    });
  });

  it("only publishes the terminal Codex interacted with while a parallel foreground command is live", async () => {
    const { session, events } = await open();
    await session.send(text("terminals-mixed"));
    expect((await events.waitFor("tasks.updated")).tasks).toEqual([{ id: "234", callId: "cmd-2" }]);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("discards a stale page on exit and ignores a mismatched process ID", async () => {
    const { session, events } = await open();
    await session.send(text("terminals-race"));
    expect((await events.waitFor("tasks.updated")).tasks).toEqual([{ id: "234", callId: "cmd-2" }]);
  });

  it("reads active PTYs across pages and retires late exits without another list read", async () => {
    const { session, events } = await open();
    await session.send(text("terminals"));
    await events.waitFor("turn.done");
    expect(await events.waitFor("tasks.updated")).toEqual({
      type: "tasks.updated",
      nativeId: session.nativeRef()?.nativeId,
      tasks: [
        { id: "123", callId: "cmd-1" },
        { id: "234", callId: "cmd-2" },
      ],
    });
    await session.send(text("terminals-ended"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(
      events
        .of("tasks.updated")
        .slice(1)
        .map((event) => event.tasks),
    ).toEqual([[{ id: "234", callId: "cmd-2" }], []]);
  });
  it("reports a managed preferences failure before dispatch as a retryable startup error", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_MANAGED_PREFERENCES: "1" });
    const adapter = createCodexAdapter({ env: fx.env });
    await expect(adapter.start(startOptions(fx.dir))).rejects.toMatchObject({
      code: "start_failed",
      nativeCode: "-32600",
      retryable: true,
      message: expect.stringMatching(/managed preferences/i),
    });
    expect(fx.inbound().some((frame) => frame.method === "turn/start")).toBe(false);
  });

  it("uses the native goal protocol and adopts its turns without sending prompts", async () => {
    const { session, fx, events, adapter } = await open();
    expect(adapter.capabilities().goals).toBe(true);
    const threadId = session.nativeRef()?.nativeId;
    const user = { threadId, origin: "user" };
    expect(await session.updateGoal!({ kind: "set", objective: "ship", tokenBudget: 5000 })).toMatchObject({
      nativeId: threadId,
      status: "active",
      objective: "ship",
    });
    expect(await events.waitFor("turn.nativeAnchor")).toMatchObject({ nativeTurnId: "turn-1", goalContinuation: true });
    await events.waitFor("turn.done");
    await session.updateGoal!({ kind: "pause" });
    expect(await session.updateGoal!({ kind: "budget", tokenBudget: null })).toMatchObject({
      status: "paused",
      tokenBudget: null,
    });
    expect(await session.updateGoal!({ kind: "edit", objective: "ship v2" })).toMatchObject({
      status: "paused",
      objective: "ship v2",
      controls: {
        edit: true,
        pause: true,
        resume: true,
        clear: true,
        budget: true,
        refresh: true,
      },
    });
    expect(await session.updateGoal!({ kind: "refresh" })).toMatchObject({ objective: "ship v2", status: "paused" });
    await session.updateGoal!({ kind: "resume" });
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(await session.updateGoal!({ kind: "clear" })).toBeNull();
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal === null);
    expect(
      fx
        .inbound()
        .filter((e) => String(e.method).startsWith("thread/goal/"))
        .map((e) => e.params),
    ).toEqual([
      { ...user, status: "active", objective: "ship", tokenBudget: 5000 },
      { ...user, status: "paused" },
      { ...user, tokenBudget: null },
      { ...user, objective: "ship v2" },
      { threadId },
      { ...user, status: "active" },
      user,
    ]);
    expect(fx.inbound().some((e) => e.method === "turn/start")).toBe(false);
  });

  it("hydrates a resumed goal, ignoring other threads, malformed events and stale replies", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_GOAL_RACE: "1" });
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.resume({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);
    await events.waitFor("goal.updated");
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(events.of("goal.updated").map((e) => e.goal?.objective)).toEqual(["new"]);
  });

  it("interrupts a goal cancelled before the native start and ignores unrelated turn events", async () => {
    const { session, events, fx } = await open({ FAKE_GOAL_STARTED_FIRST: "1" });
    const setting = session.updateGoal!({ kind: "set", objective: "ship" });
    await session.cancel();
    await setting;
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(events.of("text.delta")).toHaveLength(0);
    expect(events.of("goal.updated")).toHaveLength(1);
    expect(events.of("turn.nativeAnchor")).toMatchObject([
      { type: "turn.nativeAnchor", nativeTurnId: "turn-1", goalContinuation: true },
    ]);
    expect(
      fx
        .inbound()
        .filter((e) => e.method === "turn/interrupt")
        .map((e) => e.params),
    ).toEqual([{ threadId: session.nativeRef()?.nativeId, turnId: "turn-1" }]);
  });

  it("ignores replayed, threadless and unsolicited anchors after goal continuation", async () => {
    const { session, events } = await open({ FAKE_GOAL_REPLAY: "1" });
    await session.updateGoal!({ kind: "set", objective: "ship" });
    await events.waitFor("turn.done");
    await session.updateGoal!({ kind: "pause" });
    await session.updateGoal!({ kind: "resume" });
    await EventLog.until(() => events.of("turn.done").length >= 2);
    await session.updateGoal!({ kind: "clear" });
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal === null);
    expect(events.of("turn.nativeAnchor").map((e) => e.nativeTurnId)).toEqual(["turn-1", "turn-2"]);
    expect(events.of("turn.done")).toHaveLength(2);
  });

  it("requires the new settings to reach the native thread before starting a goal", async () => {
    const { session, events, fx } = await open();
    await session.setPermissionMode!("auto");
    expect(session.goalNeedsResume!()).toBe(true);
    await expect(session.updateGoal!({ kind: "set", objective: "ship" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    expect(fx.inbound().some((e) => e.method === "thread/goal/set")).toBe(false);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(session.goalNeedsResume!()).toBe(false);
    await session.configureModel!({ model: "m-b", effort: "low" }, { model: "m-a", effort: "low" });
    expect(session.goalNeedsResume!()).toBe(true);
  });

  it("keeps a new mutation when the last reply is echoed ahead of it", async () => {
    const { session, events } = await open({ FAKE_GOAL_DELAYED_ECHO: "1" });
    await session.updateGoal!({ kind: "set", objective: "ship", tokenBudget: 5000 });
    await events.waitFor("turn.done");
    expect(await session.updateGoal!({ kind: "pause" })).toMatchObject({ status: "paused" });
    expect(await session.updateGoal!({ kind: "budget", tokenBudget: null })).toMatchObject({
      status: "paused",
      tokenBudget: null,
    });
  });

  it.each(["finish", "continue"])("preserves child hydration at goal turn boundaries (%s)", async (mode) => {
    const { session, events } = await open({ FAKE_GOAL_HYDRATE: mode });
    await session.updateGoal!({ kind: "set", objective: "ship" });
    await events.waitFor("subagent.done");
    await events.waitFor("turn.done");
    if (mode === "finish") {
      expect(events.events.indexOf(events.of("subagent.done")[0]!)).toBeLessThan(
        events.events.indexOf(events.of("turn.done")[0]!),
      );
      return;
    }
    await EventLog.until(() => events.of("turn.nativeAnchor").length === 2);
    expect(events.of("turn.done")).toHaveLength(1);
    await session.cancel();
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("turn.done").map((event) => event.status)).toEqual(["completed", "interrupted"]);
  });

  it.each(["", "1"])("rejects malformed goal mutation results even after a valid push (%s)", async (push) => {
    const { session } = await open({ FAKE_GOAL_INVALID: "1", FAKE_GOAL_PUSH_FIRST: push });
    await expect(session.updateGoal!({ kind: "set", objective: "ship" })).rejects.toMatchObject({
      code: "protocol_error",
    });
  });

  it("probes version, login and the model catalog", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_VERSION: "codex-cli 0.172.0" });
    const readiness = await createCodexAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0", loginCommand: "codex login" });
    expect(readiness.models).toEqual([
      { id: "m-a", label: "Model A", efforts: ["low", "medium"], defaultEffort: "medium", isDefault: true },
    ]);
    const loggedOut = await createCodexAdapter({ env: { ...fx.env, FAKE_LOGGED_OUT: "1" } }).probe();
    expect(loggedOut.status).toBe("needs-login");
  });

  it("previews the configured native model and effort separately from catalog recommendations", async () => {
    const probe = async (model: string) =>
      createCodexAdapter({
        env: fixtureEnv("codex", "fake-codex.mjs", { FAKE_CONFIG_MODEL: model, FAKE_CONFIG_EFFORT: "low" }).env,
      }).probe();
    const selected = (await probe("m-hidden")).models.filter((m) => m.isDefault);
    expect(selected.map((m) => m.id)).toEqual(["m-hidden"]);
    expect((await probe("m-a")).models[0]).toMatchObject({
      defaultEffort: "medium",
      nativeDefaultEffort: "low",
      isDefault: true,
    });
    expect((await probe("unlisted")).models.some((m) => m.isDefault)).toBe(false);
  });

  it("reports not-installed without throwing", async () => {
    const readiness = await createCodexAdapter({ env: { PATH: "/nonexistent" } }).probe();
    expect(readiness.status).toBe("not-installed");
  });

  it("checks an isolated account without querying the model catalog", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_PROFILE_ACCOUNT: "profile@example.invalid" });
    const adapter = createCodexAdapter({ env: fx.env });
    const probe = adapter.auth!.probeProfile!;
    await expect(probe({}, [])).resolves.toMatchObject({
      state: "authenticated",
      account: { email: "profile@example.invalid", plan: "pro" },
    });
    expect(fx.inbound().filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(fx.inbound().filter(({ method }) => method === "account/read")).toHaveLength(1);
    expect(fx.inbound().some(({ method }) => method === "model/list")).toBe(false);
  });

  it("still probes version, login and models when TMPDIR/TMP point at a deleted directory", async () => {
    const deletedTmp = join(tmpdir(), `ramulus-codex-deleted-tmp-${Date.now()}`);
    const fx = fixtureEnv("codex", "fake-codex.mjs", {
      FAKE_VERSION: "codex-cli 0.172.0",
      TMPDIR: deletedTmp,
      TMP: deletedTmp,
      TEMP: deletedTmp,
    });
    const readiness = await createCodexAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0" });
    expect(readiness.models.map((m) => m.id)).toEqual(["m-a"]);
    expect(readiness.auth?.state).toBe("authenticated");
  });

  it("recovers the model catalog via fallback probe when the combined login handshake fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-fallback-"));
    tempDirs.push(dir);
    const stateFile = join(dir, "count.txt");
    const script = join(dir, "fake-codex-flaky.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }
const count = existsSync(${JSON.stringify(stateFile)}) ? Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
if (count === 0) {
  // First app-server spawn (combined login+models probe) crashes before replying.
  process.exit(1);
}
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.id === undefined) return;
  if (f.method === "initialize") {
    console.log(JSON.stringify({ id: f.id, result: { userAgent: "fake/0.172.0" } }));
  } else if (f.method === "model/list") {
    console.log(JSON.stringify({
      id: f.id,
      result: { data: [{ id: "gpt-fallback", model: "gpt-fallback", displayName: "GPT Fallback", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high" }], nextCursor: null }
    }));
  }
});
`,
    );
    chmodSync(script, 0o755);
    const readiness = await createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: script },
    }).probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.models.map((m) => m.id)).toEqual(["gpt-fallback"]);
  });

  it.each([
    [{}, "applied"],
    [{ FAKE_NO_TURN_SETTINGS: "1" }, "deferred_to_next_turn"],
    [{ FAKE_ENDED_TURN: "1" }, "deferred_to_next_turn"],
  ] as const)("publishes effort only to a matching running turn (%j)", async (env, expected) => {
    const { session, fx, events } = await open({ ...env, FAKE_TURN_SETTINGS: "on" });
    expect(fx.inbound().find((x) => x.method === "thread/start")?.params).toMatchObject({
      config: { "features.step_model_switching": true },
    });
    await session.send(text("terminals-mixed"));
    await events.waitFor("turn.nativeAnchor");
    expect(await session.updateTurnEffort?.("old-turn", "medium")).toBe("deferred_to_next_turn");
    expect(await session.updateTurnEffort?.("turn-1", "medium")).toBe(expected);
    expect(
      fx
        .inbound()
        .filter((x) => x.method === "turn/settings/update")
        .map((x) => x.params),
    ).toEqual([{ threadId: session.nativeRef()?.nativeId, turnId: "turn-1", effort: "medium" }]);
  });

  it("updates a native-default turn without promoting the catalog model", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_TURN_SETTINGS: "on", FAKE_THREAD_MODEL: "m-a" });
    const session = await createCodexAdapter({ env: fx.env }).start(
      startOptions(fx.dir, { model: null, effort: null }),
    );
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("terminals-mixed"));
    await events.waitFor("turn.nativeAnchor");
    expect(await session.updateTurnEffort?.("turn-1", "medium")).toBe("applied");
    expect(fx.inbound().find((x) => x.method === "turn/start")?.params).not.toHaveProperty("model");
    expect(fx.inbound().find((x) => x.method === "turn/settings/update")?.params).toEqual({
      threadId: session.nativeRef()?.nativeId,
      turnId: "turn-1",
      effort: "medium",
    });
    expect(
      resolveCodexSelection({ model: null, effort: "max" }, [
        { id: "route", label: "Route", isDefault: true, defaultEffort: null, efforts: ["high", "max"] },
      ]),
    ).toEqual({ model: null, effort: "max" });
  });

  it("enables step switching even when native discovery takes longer than a second", async () => {
    const { fx, session, events } = await open({ FAKE_TURN_SETTINGS: "slow" });
    expect(fx.inbound().find((x) => x.method === "thread/start")?.params).toMatchObject({
      config: { "features.step_model_switching": true },
    });
    await session.send(text("terminals-mixed"));
    await events.waitFor("turn.nativeAnchor");
    expect(await session.updateTurnEffort?.("turn-1", "medium")).toBe("applied");
  });

  it.each([
    ["off", true],
    ["legacy", true],
    ["busy", false],
  ] as const)("only retries inconclusive discovery on the next effort change (%s)", async (feature, reuse) => {
    const { fx, session, events } = await open({ FAKE_TURN_SETTINGS: feature });
    const previous = { model: "m-a", effort: "low" };
    expect(await session.configureModel?.({ ...previous, fast: true }, previous)).toBe(true);
    await session.send(text("terminals-mixed"));
    await events.waitFor("turn.nativeAnchor");
    expect(await session.updateTurnEffort?.("turn-1", "medium")).toBe("deferred_to_next_turn");
    expect(fx.inbound().some((x) => x.method === "turn/settings/update")).toBe(false);
    await session.cancel();
    await events.waitFor("turn.done");
    expect(await session.configureModel?.({ model: "m-a", effort: "medium" }, previous)).toBe(reuse);
  });

  it("preserves extended efforts when the native model advertises them", () => {
    const catalog = [
      {
        id: "m",
        label: "M",
        isDefault: true,
        efforts: ["high", "xhigh", "max", "ultra", "persistent"],
        defaultEffort: "high",
      },
    ];
    const another = { ...catalog[0]!, id: "other", isDefault: false, efforts: ["low", "high"] };
    expect(resolveCodexSelection({ model: null, effort: "max" }, [...catalog, another], "other")).toEqual({
      model: null,
      effort: "high",
    });
    for (const effort of ["max", "ultra", "persistent"])
      expect(resolveCodexSelection({ model: "m", effort }, catalog).effort).toBe(effort);
  });

  it("sends the updated model and effort on the next turn in the same thread", async () => {
    const { fx, session, events } = await open();
    const ref = session.nativeRef();
    const selection = { model: "m-b", effort: "medium" };
    expect(await session.configureModel?.(selection, { model: "m-a", effort: "low" })).toBe(true);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(fx.inbound().find(({ method }) => method === "turn/start")?.params).toMatchObject({
      threadId: ref?.nativeId,
      ...selection,
    });
  });

  it.each([false, true])("trusts only the matching session-flags Hook (wrong key %s)", async (wrongKey) => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", wrongKey ? { FAKE_WRONG_HOOK_KEY: "1" } : {});
    const adapter = createCodexAdapter({ env: fx.env });
    const start = adapter.start(
      startOptions(fx.dir, {
        library: {
          directory: fx.dir,
          instructions: "",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [
            {
              id: "lib-hook",
              hook: {
                kind: "hook",
                name: "Fixture",
                event: "session-start",
                command: "printf witness",
                matcher: "",
                timeout: 6,
              },
            },
          ],
        },
      }),
    );
    if (wrongKey) {
      await expect(start).rejects.toMatchObject({ code: "library_configuration" });
      expect(fx.inbound().some(({ method }) => method === "thread/start")).toBe(false);
      return;
    }
    sessions.push(await start);
    expect(fx.argv()).toContain(
      'hooks.SessionStart=[{matcher="",hooks=[{type="command",command="printf witness",timeout=6}]}]',
    );
    expect(fx.inbound().find(({ method }) => method === "thread/start")?.params).toMatchObject({
      config: {
        "hooks.state": {
          "/<session-flags>/config.toml:session_start:0:0": { trusted_hash: `sha256:${"a".repeat(64)}` },
        },
      },
    });
  });

  it("starts a thread with native mode settings and streams one turn", async () => {
    const { fx, session, events } = await open();
    expect(session.nativeRef()).toEqual({ executor: "codex", nativeId: "019a0000-0000-7000-8000-00000000000a" });
    const start = fx.inbound().find((f) => f.method === "thread/start");
    expect(start?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
      model: "m-a",
      config: { model_reasoning_effort: "low", "features.default_mode_request_user_input": true },
    });
    await session.send(text("hello"));
    const done = await events.waitFor("turn.done");
    expect(done).toEqual({ type: "turn.done", status: "completed", message: null });
    // Skill discovery runs in parallel with the first turn and can finish on either side of its anchor.
    await events.waitFor("commands.updated");
    expect(events.events[0]?.type).toBe("session.ref");
    expect(events.of("commands.updated")).toHaveLength(1);
    const kinds = events.events.map((e) => e.type);
    expect(kinds.filter((kind) => kind !== "commands.updated")).toEqual([
      "session.ref",
      "turn.nativeAnchor",
      "reasoning.delta",
      "reasoning.done",
      "plan.updated",
      "tool.started",
      "tool.updated",
      "tool.done",
      "text.delta",
      "text.delta",
      "text.done",
      "usage",
      "turn.done",
    ]);
    expect(events.of("turn.nativeAnchor")).toMatchObject([{ type: "turn.nativeAnchor", nativeTurnId: "turn-1" }]);
    expect(events.of("text.done")[0]).toEqual({ type: "text.done", key: "m1", text: "Hello" });
    expect(events.of("plan.updated")[0]?.entries).toEqual([
      { text: "Read code", status: "completed" },
      { text: "Write code", status: "in_progress" },
      { text: "Test", status: "pending" },
    ]);
    expect(events.of("tool.started")[0]).toMatchObject({ callId: "c1", toolKind: "read", title: "List files" });
    expect(events.of("tool.done")[0]).toMatchObject({
      callId: "c1",
      status: "completed",
      details: { toolKind: "read", title: "List files", input: { command: "ls", cwd: "/w" } },
      locations: [],
      exitCode: 0,
      output: "a.txt\n",
    });
    expect(events.of("usage")[0]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 5, contextWindow: 200000 });
    const turnStart = fx.inbound().find((f) => f.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      input: [{ type: "text", text: "hello", text_elements: [] }],
      effort: "low",
    });
  });

  it("settles web search from the final query, action, and results", async () => {
    const { session, events } = await open();
    await session.send(text("web search"));
    await events.waitFor("turn.done");

    expect(events.of("tool.started")).toMatchObject([
      { callId: "search-1", toolKind: "search", input: null },
      { callId: "open-1", toolKind: "fetch" },
      { callId: "find-1", toolKind: "search" },
    ]);
    expect(events.of("tool.done")).toMatchObject([
      {
        callId: "search-1",
        status: "completed",
        details: {
          toolKind: "search",
          title: "Electron Linux sandbox",
          input: { query: "Electron Linux sandbox", queries: ["Electron Linux sandbox", "Chromium user namespaces"] },
        },
        output:
          "1. Chromium Linux Sandbox\n   https://example.com/linux-sandbox\n   How Chromium isolates processes on Linux.",
      },
      {
        callId: "open-1",
        details: { toolKind: "fetch", input: { url: "https://example.com/linux-sandbox" } },
        output: null,
      },
      {
        callId: "find-1",
        details: {
          toolKind: "search",
          input: { url: "https://example.com/linux-sandbox", pattern: "user namespaces" },
        },
        output: null,
      },
    ]);
  });

  it.each([
    ["accept", { decision: "accept" }, "completed"],
    ["decline", { decision: "decline" }, "failed"],
  ])("answers a command approval with %s", async (optionId, native, toolStatus) => {
    const { fx, session, events } = await open();
    await session.send(text("approve"));
    const request = await events.waitFor("permission.requested");
    expect(request.toolCallId).toBe("c2");
    expect(request.title).toBe("rm -rf build");
    expect(request.riskView).toMatchObject({
      riskTier: "high_risk",
      actionKind: "run_command",
      command: "rm -rf build",
      cwd: "/w",
    });
    expect(request.riskView?.technicalDetail).toContain('"command": "rm -rf build"');
    expect(request.options.map((o) => [o.id, o.label, o.kind])).toEqual([
      ["accept", "Allow once", "allow_once"],
      ["acceptForSession", "Allow for session", "allow_always"],
      ["decline", "Deny", "reject_once"],
      ["cancel", "Deny and stop turn", "reject_once"],
    ]);
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    const reply = fx.inbound().find((f) => f.id === 100 && !f.method);
    expect(reply).toEqual({ id: 100, result: native });
    expect(events.of("tool.done")[0]?.status).toBe(toolStatus);
  });

  it("enriches Codex permission.requested events with structured riskView across execute, write, and read", async () => {
    const { session, events } = await open();
    await session.send(text("approve-tiers"));
    const requests: Array<{ title: string; riskView: unknown }> = [];
    const answers = ["accept", "accept", "turn"];
    for (let i = 0; i < 3; i++) {
      await EventLog.until(() => events.of("permission.requested").length === i + 1);
      const req = events.of("permission.requested")[i];
      const optionId = answers[i];
      if (!req || !optionId) throw new Error(`Missing permission.requested event #${i}`);
      requests.push({ title: req.title, riskView: req.riskView });
      await session.answer(req.requestId, { kind: "permission", optionId });
    }
    await events.waitFor("turn.done");
    expect(requests[0]?.riskView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
      cwd: "/w",
    });
    expect(requests[1]?.title).toBe("Modify files");
    expect(requests[1]?.riskView).toMatchObject({
      riskTier: "write",
      actionKind: "edit_file",
      targetPaths: ["/w/src/app.ts"],
    });
    expect(requests[2]?.title).toBe("Grant additional permissions");
    expect(requests[2]?.riskView).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/docs/guide.md"],
    });
  });

  it.each(["off", "unsupported"])("leaves native Default-mode questions alone when config is %s", async (flag) => {
    const { fx } = await open({ FAKE_CODEX_USER_INPUT: flag });
    const start = fx.inbound().find((f) => f.method === "thread/start");
    expect(start?.params).toMatchObject({ config: { model_reasoning_effort: "low" } });
    expect(start?.params).not.toMatchObject({
      config: { "features.default_mode_request_user_input": expect.anything() },
    });
  });

  it("maps requestUserInput to a question and sends the native answer", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    expect(q.questions).toEqual([
      {
        id: "color",
        header: "Color",
        prompt: "Pick a color",
        options: [
          { label: "Red", description: "warm" },
          { label: "Blue", description: "cool" },
        ],
        multiSelect: false,
        allowOther: true,
      },
    ]);
    await session.answer(q.requestId, { kind: "question", answers: { color: ["Blue"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.id === 100 && !f.method)).toEqual({
      id: 100,
      result: { answers: { color: { answers: ["Blue"] } } },
    });
  });

  it.each([
    ["multi question", ["color", "notes"]],
    ["nonblocking question", ["code"]],
  ] as const)("skips %s by returning every question id with an explicit empty list", async (prompt, ids) => {
    const { session, events, fx } = await open();
    await session.send(text(prompt));
    const q = await events.waitFor("question.requested");
    expect(q.skipPolicy).toBe("individual");
    await session.answer(q.requestId, { kind: "question", answers: null });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([
      { id: 100, result: { answers: Object.fromEntries(ids.map((id) => [id, { answers: [] }])) } },
    ]);
    expect(fx.inbound().some((f) => f.method === "turn/steer" || f.method === "turn/interrupt")).toBe(false);
    expect(events.of("request.cancelled")).toHaveLength(0);
  });

  it("keeps skipped fields beside real answers on the original request", async () => {
    const { session, events, fx } = await open();
    await session.send(text("multi question"));
    const q = await events.waitFor("question.requested");
    await session.answer(q.requestId, { kind: "question", answers: { color: [], notes: ["Later"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([
      { id: 100, result: { answers: { color: { answers: [] }, notes: { answers: ["Later"] } } } },
    ]);
  });

  it("rejects ambiguous native question ids instead of opening a prompt that cannot be answered", async () => {
    const { session, events, fx } = await open();
    await session.send(text("malformed questions"));
    await events.waitFor("turn.done");
    expect(events.of("question.requested")).toHaveLength(0);
    expect(fx.inbound().find((f) => f.id === 100)).toMatchObject({ error: { code: -32602 } });
  });

  it("honors legacy timed requests and withdraws them only on native resolution", async () => {
    const { session, events, fx } = await open();
    await session.send(text("legacy question"));
    await events.waitFor("turn.done");
    const question = events.of("question.requested")[0]!;
    expect(question.mode).toBe("non_blocking");
    expect(events.of("request.cancelled")).toEqual([{ type: "request.cancelled", requestId: question.requestId }]);
    expect(fx.inbound().some((f) => f.id === 100)).toBe(false);
  });

  it("coalesces process-wide log write failures across sessions only within the same profile and window", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    tempDirs.push(fx.dir);
    const adapter = createCodexAdapter({ env: fx.env });
    const run = async (home = fx.env.CODEX_HOME!) => {
      const session = await adapter.start(startOptions(fx.dir, { env: { CODEX_HOME: home } }));
      sessions.push(session);
      const events = new EventLog(session);
      await session.send(text("log write failure"));
      await events.waitFor("turn.done");
      return events.of("status.notice").map((event) => event.message);
    };
    const warning =
      "Codex couldn't save diagnostic logs to its local database. Use /feedback with logs included before closing Codex, or run `codex doctor` for diagnostics.";
    const first = [warning, warning, "Another warning"];
    const now = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    try {
      expect(await run()).toEqual(first);
      offset = 4 * 60_000;
      expect(await run()).toEqual([warning, "Another warning"]);
      expect(await run(join(fx.dir, "other"))).toEqual(first);
      offset = 5 * 60_000;
      expect(await run()).toEqual(first);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps non-blocking input on its original RPC and marks secret fields", async () => {
    const { session, events, fx } = await open();
    await session.send(text("nonblocking question"));
    const request = await events.waitFor("question.requested");
    expect(request).toMatchObject({
      mode: "non_blocking",
      questions: [{ id: "code", fieldKind: "secret", allowOther: true }],
    });
    expect(events.of("status.notice").map((e) => e.message)).toEqual([
      "Under-development features enabled: default_mode_request_user_input, another_feature.",
    ]);
    await session.answer(request.requestId, { kind: "question", answers: { code: ["sample"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound()).toContainEqual({ id: 100, result: { answers: { code: { answers: ["sample"] } } } });
    expect(fx.inbound().some((f) => f.method === "turn/steer")).toBe(false);
  });

  it("emits one structured prompt per async message without fabricating a pending RPC or repeating its fallback text", async () => {
    const { session, events, fx } = await open();
    await session.send(text("async questions"));
    const request = await events.waitFor("question.requested");
    expect(request.mode).toBe("message");
    expect(request.skipPolicy).toBe("individual");
    expect(request.questions).toEqual([
      {
        id: "q1",
        header: null,
        prompt: "Which environment?",
        multiSelect: false,
        allowOther: true,
        required: true,
        options: [
          { label: "Staging", description: null },
          { label: "Production", description: null },
        ],
      },
      {
        id: "q2",
        header: null,
        prompt: "What should the release be called?",
        multiSelect: false,
        allowOther: true,
        required: true,
        options: [],
      },
    ]);
    expect(await events.waitFor("text.done")).toMatchObject({ text: "Still working." });
    expect(events.of("question.requested")).toHaveLength(1);
    expect(events.of("text.done")).toHaveLength(1);
    await expect(session.answer(request.requestId, { kind: "question", answers: {} })).rejects.toThrow(/No pending/);
    expect(session.expectsSteerEcho).toBe(false);
    await session.steer!(text("Staging, release A"));
    expect(fx.inbound().find((f) => f.method === "turn/steer")?.params).toMatchObject({
      threadId: session.nativeRef()?.nativeId,
      expectedTurnId: events.of("turn.nativeAnchor")[0]?.nativeTurnId,
      input: [{ type: "text", text: "Staging, release A" }],
    });
    await session.cancel();
    await events.waitFor("turn.done");
    expect(events.of("request.cancelled")).toHaveLength(0);
    await session.send(text("async questions and finish"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("question.requested")).toHaveLength(2);
    expect(events.of("question.requested")[1]?.requestId).not.toBe(request.requestId);
  });

  it("links only a new message started after the native steer echo, even before the RPC returns", async () => {
    const { session, events, fx } = await open({ FAKE_STEER_BOUNDARY: "1" });
    await session.send(text("hang"));
    await events.waitFor("permission.requested");
    expect(session.expectsSteerEcho).toBe(true);
    await session.steer!(text("Use the right button"), { inputItemId: "input-2" });
    await events.waitFor("text.done");
    expect(fx.inbound().find((f) => f.method === "turn/steer")?.params).toMatchObject({
      clientUserMessageId: "input-2",
    });
    expect(events.of("turn.steerEcho")).toEqual([{ type: "turn.steerEcho", inputItemId: "input-2" }]);
    expect(events.of("text.delta").map((e) => [e.key, e.afterInputId])).toEqual([
      ["unrelated", null],
      ["older", null],
      ["no-start", null],
      ["fresh", "input-2"],
    ]);
    expect(events.of("text.done")[0]?.afterInputId).toBe("input-2");
    await session.cancel();
    await events.waitFor("turn.done");
  });

  it("cancels with turn/interrupt and withdraws the pending approval", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    const request = await events.waitFor("permission.requested");
    await session.cancel();
    expect(await events.waitFor("request.cancelled")).toEqual({
      type: "request.cancelled",
      requestId: request.requestId,
    });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(fx.inbound().find((f) => f.method === "turn/interrupt")?.params).toEqual({
      threadId: "019a0000-0000-7000-8000-00000000000a",
      turnId: "turn-1",
    });
  });

  it("correlates numeric and string server request IDs independently", async () => {
    const { fx, session, events } = await open();
    await session.send(text("mixed-request-ids"));
    const cancelled = await events.waitFor("request.cancelled");
    const [numericRequest, stringRequest] = events.of("permission.requested");
    expect(numericRequest).toMatchObject({ requestId: cancelled.requestId, toolCallId: "edit-1" });
    if (!stringRequest) throw new Error("Missing approval with a string ID");
    expect(stringRequest.toolCallId).toBe("edit-2");
    expect(stringRequest.requestId).not.toBe(cancelled.requestId);
    await session.answer(stringRequest.requestId, { kind: "permission", optionId: "decline" });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([{ id: "100", result: { decision: "decline" } }]);
  });

  it.each(["required-form", "optional-form"])("cancels %s on skip without accepting empty content", async (prompt) => {
    const { fx, session, events } = await open();
    await session.send(text(prompt));
    const request = await events.waitFor("question.requested");
    expect(request.skipPolicy).toBe("request");
    await session.answer(request.requestId, { kind: "question", answers: null });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([
      { id: 100, result: { action: "cancel", content: null, _meta: null } },
    ]);
  });

  it("maps MCP form elicitation to a structured question and submits typed content", async () => {
    const { fx, session, events } = await open();
    await session.send(text("required-form"));
    const request = await events.waitFor("question.requested");
    expect(request.questions).toEqual([
      {
        id: "label",
        header: "fixture",
        prompt: "Enter a label (label)",
        options: [],
        multiSelect: false,
        allowOther: true,
        fieldKind: "text",
        required: true,
      },
    ]);
    await expect(session.answer(request.requestId, { kind: "permission", optionId: "accept" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await session.answer(request.requestId, { kind: "question", answers: { label: ["Release v1"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([
      { id: 100, result: { action: "accept", content: { label: "Release v1" }, _meta: null } },
    ]);
  });

  it("resumes by native thread id and reports a missing thread as session_expired", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.resume({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(session);
    expect(session.nativeRef()?.nativeId).toBe("thread-42");
    expect(fx.inbound().find((f) => f.method === "thread/resume")?.params).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
    });
    await expect(
      adapter.resume({ executor: "codex", nativeId: "missing" }, startOptions(fx.dir)),
    ).rejects.toMatchObject({
      code: "session_expired",
    });
  });

  it("turns a process exit mid-turn into one transport_lost error and ends the stream", async () => {
    const { session, events } = await open();
    await session.send(text("crash"));
    const error = await events.waitFor("error");
    expect(error).toMatchObject({ code: "transport_lost", retryable: true });
    await events.waitEnd();
    expect(events.of("error")).toHaveLength(1);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("maps an unauthorized turn failure to auth_required", async () => {
    const { session, events } = await open();
    await session.send(text("fail-auth"));
    expect(await events.waitFor("error")).toMatchObject({ code: "auth_required" });
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("applies a permission mode change on the next turn and retains the updated mode across later turns", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.start({
      ...startOptions(fx.dir, { permissionMode: "ask" }),
      writableRoots: ["/repo/.git"],
    });
    sessions.push(session);
    const events = new EventLog(session);

    await session.setPermissionMode?.("auto");
    await session.send(text("other"));
    await events.waitFor("turn.done");
    const turnStarts1 = fx.inbound().filter((f) => f.method === "turn/start");
    expect(turnStarts1[0]?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });

    // Turn 2 without another setPermissionMode must remember `auto` (not fall back to launch-time `ask`).
    await session.send(text("other"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    const turnStarts2 = fx.inbound().filter((f) => f.method === "turn/start");
    expect(turnStarts2[1]?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });

    expect(JSON.stringify(fx.inbound())).not.toMatch(/never|danger/);
    expect(codexPermissionMode("full")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  });

  it("injects linked-worktree gitCommonDir into Codex writableRoots on thread/start and turn/start", async () => {
    expect(codexPermissionMode("auto", ["/repo/.git", "/repo/.git"])).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.start({
      ...startOptions(fx.dir),
      permissionMode: "auto",
      writableRoots: ["/repo/.git"],
    });
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("other"));
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.method === "thread/start")?.params).toMatchObject({
      sandbox: "workspace-write",
      config: { "sandbox_workspace_write.writable_roots": ["/repo/.git"] },
    });
    expect(fx.inbound().find((f) => f.method === "turn/start")?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });
  });

  it("binds only the current Agent's CLI environment in Codex thread overrides", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { RAMULUS_SPEC_ID: "ambient-spec" });
    const adapter = createCodexAdapter({ env: fx.env });
    const binding = {
      RAMULUS_AGENT_ID: "a-current",
      RAMULUS_AGENT_TOKEN: "test-session",
      RAMULUS_HOST_URL: "http://localhost:9999",
      RAMULUS_CLI_BIN: "/test/ramulus",
      RAMULUS_WORKSPACE_ID: "w-here",
    };
    const session = await adapter.start(
      startOptions(fx.dir, {
        env: { ...binding, RAMULUS_OTHER: "private", PROVIDER_KEY: "private" },
      }),
    );
    sessions.push(session);
    const start = fx.inbound().find((f) => f.method === "thread/start")?.params as { config: Record<string, unknown> };
    expect(
      Object.fromEntries(Object.entries(start.config).filter(([key]) => key.startsWith("shell_environment_policy"))),
    ).toEqual(
      Object.fromEntries(Object.entries(binding).map(([key, value]) => [`shell_environment_policy.set.${key}`, value])),
    );
  });

  it("allowlists only the Host Agent Unix socket in Codex ask/auto profiles and relaunches across the full boundary", async () => {
    if (process.platform === "win32") return;
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const socketPath = "/tmp/ramulus-test-agent.sock";
    const session = await adapter.start({
      ...startOptions(fx.dir),
      permissionMode: "auto",
      writableRoots: ["/repo/.git"],
      env: { RAMULUS_HOST_SOCKET: socketPath },
    });
    sessions.push(session);
    const events = new EventLog(session);

    expect(fx.inbound().find((f) => f.method === "initialize")?.params).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    const startParams = fx.inbound().find((f) => f.method === "thread/start")?.params as Record<string, unknown>;
    expect(startParams.sandbox).toBeUndefined();
    expect(startParams.approvalPolicy).toBe("on-request");
    expect(startParams.config).toMatchObject({
      "features.network_proxy": true,
      default_permissions: "ramulus_auto",
      "permissions.ramulus_ask.extends": ":read-only",
      "permissions.ramulus_ask.network.enabled": true,
      "permissions.ramulus_ask.network.unix_sockets": { [socketPath]: "allow" },
      "permissions.ramulus_auto.extends": ":workspace",
      "permissions.ramulus_auto.filesystem": { "/repo/.git": "write" },
      "permissions.ramulus_auto.network.enabled": true,
      "permissions.ramulus_auto.network.unix_sockets": { [socketPath]: "allow" },
    });

    // Switching ask <-> auto applies live on the next turn via `permissions`, never wiping the profile with `sandboxPolicy`.
    expect(await session.setPermissionMode?.("ask")).toBe(true);
    await session.send(text("other"));
    await events.waitFor("turn.done");
    const turnParams = fx.inbound().find((f) => f.method === "turn/start")?.params as Record<string, unknown>;
    expect(turnParams).toMatchObject({ approvalPolicy: "on-request", permissions: "ramulus_ask" });
    expect(turnParams.sandboxPolicy).toBeUndefined();

    // Crossing to `full` signals runtime to resume cleanly without `features.network_proxy`.
    expect(await session.setPermissionMode?.("full")).toBe(false);

    // Starting directly in `full` never enables `features.network_proxy` and keeps unrestricted sandbox.
    const fullFx = fixtureEnv("codex", "fake-codex.mjs");
    const fullAdapter = createCodexAdapter({ env: fullFx.env });
    const fullSession = await fullAdapter.start({
      ...startOptions(fullFx.dir),
      permissionMode: "full",
      env: { RAMULUS_HOST_SOCKET: socketPath },
    });
    sessions.push(fullSession);
    const fullStart = fullFx.inbound().find((f) => f.method === "thread/start")?.params as Record<string, unknown>;
    expect(fullStart.sandbox).toBe("danger-full-access");
    expect(fullStart.config).toEqual({ "features.default_mode_request_user_input": true });
    expect(await fullSession.setPermissionMode?.("auto")).toBe(false);
  });

  it("captures recomputed windows across automatic compactions without billing them as turns", async () => {
    const { session, events } = await open();
    await session.send(text("auto-compact"));
    await events.waitFor("turn.done");
    await vi.waitFor(() => expect(events.of("usage")).toHaveLength(2));
    expect(events.of("usage")).toMatchObject([
      { inputTokens: 386660, outputTokens: 861 },
      { scope: "context", contextTokens: 4200, contextWindow: 475000 },
    ]);
    expect(events.of("context.compacted")).toMatchObject([
      { tokensBefore: 387521, tokensAfter: 6198 },
      { tokensBefore: 6198, tokensAfter: null },
    ]);
  });

  it("drops stale tokenUsage replays on interrupted turns, wrong turnIds, and unchanged cumulative totals", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: { ...fx.env, FAKE_REPLAY_USAGE_ON_INTERRUPT: "1" } });
    const session = await adapter.start(startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);

    // Turn 1: interrupted before any model output — Codex replays parent usage on abort; must NOT emit `usage`.
    await session.send(text("stale-usage-interrupt"));
    await session.cancel();
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(events.of("usage")).toHaveLength(0);

    // Turn 2: emits wrong turnId (dropped), then valid turn usage (kept), then duplicate unchanged total (dropped).
    events.events.length = 0;
    await session.send(text("wrong-turn-usage"));
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(events.of("usage")).toEqual([{ type: "usage", inputTokens: 100, outputTokens: 20, contextWindow: 200000 }]);
  });

  it("discovers Codex skills, passes trusted UserInput.skill paths on turn/start, and runs native review/start", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });

    // Cold listCommands discovery returns only enabled skills with nativePath populated for Host-internal use.
    const listed = await adapter.listCommands!(fx.dir);
    expect(listed.map((c) => c.name)).toEqual(["ramulus-review"]);
    expect(listed[0]).toMatchObject({
      source: "agent_skill",
      execution: "structured_skill",
      nativePath: "/trusted/skills/ramulus-review/SKILL.md",
    });

    const session = await adapter.start(startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);

    // Opening a session emits `commands.updated` from `skills/list`.
    const cmdEv = await events.waitFor("commands.updated");
    expect(cmdEv.commands.map((c) => c.name)).toEqual(["ramulus-review"]);

    // Sending a prompt with a skill mention includes structured UserInput { type: "skill", name, path } from trusted map.
    await session.send({
      text: "/ramulus-review check diff",
      mentions: [{ kind: "skill", ref: "ramulus-review", label: "ramulus-review" }],
    });
    await events.waitFor("turn.done");
    const turnParams = fx.inbound().find((f) => f.method === "turn/start")?.params as {
      input: Array<Record<string, unknown>>;
    };
    expect(turnParams.input).toContainEqual({
      type: "skill",
      name: "ramulus-review",
      path: "/trusted/skills/ramulus-review/SKILL.md",
    });

    // Native review/start RPC streams exitedReviewMode summary and completes turn cleanly.
    events.events.length = 0;
    await session.review!({ type: "baseBranch", branch: "main" });
    await events.waitFor("turn.done");
    const reviewReq = fx.inbound().find((f) => f.method === "review/start")?.params as Record<string, unknown>;
    expect(reviewReq).toMatchObject({ delivery: "inline", target: { type: "baseBranch", branch: "main" } });
    expect(
      events
        .of("text.done")
        .map((d) => d.text)
        .join(""),
    ).toContain("Review summary for baseBranch");
  });

  it("supports head and turn-level native fork, rejects duplicate threadId, and captures turn anchors", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    expect(adapter.capabilities()).toMatchObject({
      fork: true,
      forkFromTurn: true,
      forkMaterialization: "eager",
    });

    // Head fork sends excludeTurns: true and deferGoalContinuation: true without lastTurnId.
    if (!adapter.fork) throw new Error("codex fork unavailable");
    const headFork = await adapter.fork({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(headFork);
    expect(headFork.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-42-fork" });
    const headInit = fx.inbound().find((f) => f.method === "initialize")?.params as Record<string, unknown> | undefined;
    expect(headInit?.capabilities).toMatchObject({ experimentalApi: true });
    const headParams = fx.inbound().find((f) => f.method === "thread/fork")?.params as Record<string, unknown>;
    expect(headParams).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
      deferGoalContinuation: true,
    });
    expect(headParams.lastTurnId).toBeUndefined();

    // Turn-level fork forwards lastTurnId along with excludeTurns and deferGoalContinuation.
    const turnFx = fixtureEnv("codex", "fake-codex.mjs");
    const turnAdapter = createCodexAdapter({ env: turnFx.env });
    if (!turnAdapter.fork) throw new Error("codex fork unavailable");
    const turnFork = await turnAdapter.fork(
      { executor: "codex", nativeId: "thread-42" },
      { ...startOptions(turnFx.dir), fromNativeTurnId: "turn-2" },
    );
    sessions.push(turnFork);
    expect(turnFork.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-42-fork" });
    const turnInit = turnFx.inbound().find((f) => f.method === "initialize")?.params as
      | Record<string, unknown>
      | undefined;
    expect(turnInit?.capabilities).toMatchObject({ experimentalApi: true });
    expect(turnFx.inbound().find((f) => f.method === "thread/fork")?.params).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
      deferGoalContinuation: true,
      lastTurnId: "turn-2",
    });

    // Duplicate threadId returned by thread/fork is strictly rejected.
    const dupFx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_DUPLICATE_FORK_ID: "1" });
    await expect(
      createCodexAdapter({ env: dupFx.env }).fork?.(
        { executor: "codex", nativeId: "thread-42" },
        startOptions(dupFx.dir),
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });

    // Missing rollout maps to session_expired.
    await expect(adapter.fork({ executor: "codex", nativeId: "missing" }, startOptions(fx.dir))).rejects.toMatchObject({
      code: "session_expired",
    });

    // Fallback: when turn/started omits turn.id, turn/completed still emits turn.nativeAnchor.
    const compFx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_OMIT_START_TURN_ID: "1" });
    const compSession = await createCodexAdapter({ env: compFx.env }).start(startOptions(compFx.dir));
    sessions.push(compSession);
    const compEvents = new EventLog(compSession);
    await compSession.send(text("other"));
    await compEvents.waitFor("turn.done");
    expect(compEvents.of("turn.nativeAnchor")).toMatchObject([{ type: "turn.nativeAnchor", nativeTurnId: "turn-1" }]);
  });

  it.skipIf(process.platform === "win32").each([
    ["read-only", "ramulus_ask", "never"],
    ["ask", "ramulus_ask", "on-request"],
    ["auto", "ramulus_auto", "on-request"],
  ] as const)(
    "rebuilds the %s socket profile on forkOnly and resume",
    async (permissionMode, profile, approvalPolicy) => {
      const fx = fixtureEnv("codex", "fake-codex.mjs");
      const adapter = createCodexAdapter({ env: fx.env });
      const socket = join(fx.dir, "host.sock");
      const git = join(fx.dir, "git-common");
      const opts = startOptions(fx.dir, {
        permissionMode,
        writableRoots: [git],
        env: { RAMULUS_HOST_SOCKET: socket },
      });
      const parent = await adapter.start(opts);
      sessions.push(parent);
      const writer = await adapter.fork!(parent.nativeRef()!, { ...opts, forkOnly: true });
      sessions.push(writer);
      const child = writer.nativeRef()!;
      await writer.close();
      sessions.push(await adapter.resume(child, opts));
      for (const method of ["thread/start", "thread/fork", "thread/resume"]) {
        const params = fx.inbound().find((f) => f.method === method)?.params;
        expect(params).toMatchObject({
          approvalPolicy,
          permissions: profile,
          config: {
            default_permissions: profile,
            "features.network_proxy": true,
            "permissions.ramulus_ask.extends": ":read-only",
            "permissions.ramulus_ask.network.unix_sockets": { [socket]: "allow" },
            "permissions.ramulus_auto.extends": ":workspace",
            "permissions.ramulus_auto.network.unix_sockets": { [socket]: "allow" },
            "permissions.ramulus_auto.filesystem": { [git]: "write" },
          },
        });
        expect(params).not.toHaveProperty("sandbox");
        expect(params).not.toHaveProperty(["config", "permissions.ramulus_ask.filesystem"]);
      }
    },
  );

  it("keeps the warm parent separate from a lightweight fork writer and resumes after close", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const opts = startOptions(fx.dir);
    const parent = await adapter.start(opts);
    sessions.push(parent);
    const ref = parent.nativeRef()!;
    expect(parent.forkSession).toBeUndefined();
    const writer = await adapter.fork!(ref, { ...opts, fromNativeTurnId: "turn-2", forkOnly: true });
    sessions.push(writer);
    const child = writer.nativeRef()!;
    expect(child).toEqual({ executor: "codex", nativeId: `${ref.nativeId}-fork` });
    expect(fx.inbound().filter((f) => f.method === "initialize")).toHaveLength(2);
    expect(fx.inbound().find((f) => f.method === "thread/fork")?.params).toEqual({
      cwd: fx.dir,
      sandbox: "read-only",
      approvalPolicy: "on-request",
      threadId: ref.nativeId,
      excludeTurns: true,
      deferGoalContinuation: true,
      lastTurnId: "turn-2",
    });
    await writer.close();
    const resumed = await adapter.resume(child, opts);
    sessions.push(resumed);
    expect(resumed.nativeRef()).toEqual(child);
    const parentEvents = new EventLog(parent);
    await parent.send(text("other"));
    await parentEvents.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.method === "turn/start")?.params).toMatchObject({ threadId: ref.nativeId });
  });

  it("keeps an active writer retryable without replacing or expiring the thread", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const ref = { executor: "codex", nativeId: "busy" };
    await expect(adapter.resume(ref, startOptions(fx.dir))).rejects.toMatchObject({
      code: "start_failed",
      retryable: true,
      message: expect.stringMatching(/retry.*active writer/i),
    });
    expect(fx.inbound().filter((f) => f.method === "thread/start")).toHaveLength(0);
  });

  it("reports unconfirmed fork cleanup even when the original rollout was missing", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const exit = vi.spyOn(AgentProcess.prototype, "exitInfo", "get").mockReturnValue({
      code: null,
      signal: null,
      error: "launcher disconnected",
    });
    try {
      await expect(
        adapter.fork!({ executor: "codex", nativeId: "missing" }, { ...startOptions(fx.dir), forkOnly: true }),
      ).rejects.toMatchObject({
        code: "start_failed",
        retryable: true,
        cause: { errors: [expect.objectContaining({ code: "session_expired" }), expect.any(Error)] },
      });
    } finally {
      exit.mockRestore();
    }
  });

  it("skips discovery and MCP configuration during forkOnly", async () => {
    const coldFx = fixtureEnv("codex", "fake-codex.mjs");
    const coldAdapter = createCodexAdapter({ env: coldFx.env });
    const coldForked = await coldAdapter.fork!(
      { executor: "codex", nativeId: "thread-99" },
      { ...startOptions(coldFx.dir), forkOnly: true },
    );
    sessions.push(coldForked);
    expect(coldForked.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-99-fork" });
    expect(coldFx.inbound().some((f) => f.method === "skills/list")).toBe(false);
    expect(coldFx.inbound().some((f) => f.method === "skills/extraRoots/set")).toBe(false);
    expect(coldFx.inbound().find((f) => f.method === "thread/fork")?.params).toEqual({
      cwd: coldFx.dir,
      sandbox: "read-only",
      approvalPolicy: "on-request",
      threadId: "thread-99",
      excludeTurns: true,
      deferGoalContinuation: true,
    });
  });

  it("stages runtime Library subagents into TOML files and registers agents.<name> in thread/start config", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const libDir = join(fx.dir, "codex-lib");
    const session = await adapter.start(
      startOptions(fx.dir, {
        library: {
          directory: libDir,
          instructions: "",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [],
          subagents: [
            {
              name: "sec-reviewer",
              description: "Security reviewer",
              text: "# Security\nAudit auth boundaries.",
              model: "gpt-6-luna",
              effort: "high",
            },
          ],
        },
      }),
    );
    sessions.push(session);
    const startReq = fx.inbound().find((f) => f.method === "thread/start")?.params as {
      config?: Record<string, unknown>;
    };
    expect(startReq.config?.["agents.sec-reviewer"]).toEqual({
      description: "Security reviewer",
      config_file: join(libDir, "agents", "sec-reviewer.toml"),
    });
  });

  it("projects Codex collabAgentToolCall, thread/started, subAgentActivity, and child thread deltas", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-collab"));
    await events.waitFor("turn.done");
    const childId = "019a0000-0000-7000-8000-0000000000bb";
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        prompt: "Audit database migrations",
        model: "gpt-6-luna",
      }),
    );
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        title: "Migration Auditor",
        role: "reviewer",
      }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: childId, delta: "All migrations valid." }),
    );
    // Duplicate item/started + item/completed for subAgentActivity(completed) must only emit ONE subagent.done.
    expect(events.of("subagent.done").filter((e) => e.subagentId === childId)).toHaveLength(1);
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        status: "completed",
        summary: "All migrations valid.",
      }),
    );
  });

  it("binds late spawn IDs once and keeps control calls separate from child identity and outcome", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-delayed-ids"));
    await events.waitFor("turn.done");
    const starts = events.of("subagent.started");
    expect(new Set(starts.map((e) => e.subagentId))).toEqual(new Set(["thread-a", "thread-b"]));
    expect(starts.filter((e) => e.subagentId === "thread-a")).toMatchObject([
      { title: "Review A", model: "gpt-6-luna", parentToolCallId: "exec-a", prompt: "Review A\nDetails" },
      { title: "Review A", parentToolCallId: "exec-a" },
    ]);
    expect(starts).toContainEqual(
      expect.objectContaining({
        subagentId: "thread-b",
        title: "Review B",
        prompt: "Review B",
        parentToolCallId: "exec-b",
      }),
    );
    expect(events.of("subagent.updated").flatMap((e) => e.title ?? [])).not.toContain("More instructions");
    expect(
      events
        .of("subagent.done")
        .map((e) => [e.subagentId, e.status, e.summary])
        .sort(),
    ).toEqual([
      ["thread-a", "completed", "A again"],
      ["thread-a", "completed", "A result"],
      ["thread-b", "completed", "B result"],
    ]);
    expect(
      events
        .of("tool.done")
        .filter((e) => e.status === "failed")
        .map((e) => e.callId),
    ).toEqual(["exec-fail", "wait-fail"]);
    expect(
      events
        .of("tool.started")
        .filter((e) => e.title.startsWith("wait"))
        .map((e) => e.callId),
    ).toEqual(["wait-fail"]);
  });

  it("treats sendInput's completed state as the previous result and retains the new brief", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-collab"));
    await events.waitFor("turn.done");
    await session.send(text("subagent-followup"));
    await vi.waitFor(() => expect(events.of("turn.done")).toHaveLength(2));
    expect(events.of("subagent.started").at(-1)).toMatchObject({
      parentToolCallId: "collab-1",
      title: "Migration Auditor",
      prompt: "Check again",
    });
    expect(events.of("subagent.done").map((e) => e.summary)).toEqual(["All migrations valid.", "New result"]);
  });

  it.each(["missing", "same", "late", "fallback"])(
    "keeps only the new child output with %s history timing",
    async (mode) => {
      const { session, events } = await open({
        FAKE_HISTORY_CLOCK: mode,
        FAKE_LATE_CHILD_START: mode === "late" ? "1" : "",
      });
      await session.send(text("subagent-reattach"));
      await events.waitFor("turn.done");
      expect(
        events
          .of("text.done")
          .filter((e) => e.subagentId)
          .map((e) => e.text),
      ).toEqual(["New result"]);
      expect(events.of("subagent.done").map((e) => e.summary)).toEqual(["New result"]);
    },
  );

  it("falls back to the wait result if the newest page is still stale", async () => {
    const { session, events } = await open({ FAKE_HISTORY_CLOCK: "stale" });
    await session.send(text("subagent-reattach"));
    await events.waitFor("turn.done");
    expect(events.of("text.done").filter((e) => e.subagentId)).toEqual([]);
    expect(events.of("subagent.done").map((e) => e.output)).toEqual(["New result"]);
  });

  it("does not replay the preview or settled turns when reattaching after restart", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-reattach"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started").flatMap((e) => e.prompt ?? [])).toEqual(["New brief"]);
    expect(
      events
        .of("text.done")
        .filter((e) => e.subagentId)
        .map((e) => e.text),
    ).toEqual(["New result"]);
  });

  it("reads a reopened child in chronological pages when its new turn has no pushed messages", async () => {
    const { fx, session, events } = await open({ FAKE_PAGED_CHILD: "1", FAKE_REOPEN_CHILD: "1" });
    await session.send(text("subagent-collab"));
    await events.waitFor("turn.done");
    const start = events.events.length;
    await session.send(text("subagent-activity-hydrate"));
    await vi.waitFor(() => expect(events.of("turn.done")).toHaveLength(2));
    const deltas = events.events
      .slice(start)
      .flatMap((e) => (e.type === "text.delta" && e.subagentId ? [e.delta] : []));
    expect(deltas).toEqual(["Previous child turn", "Newest child turn"]);
    const calls = fx.inbound().filter((f) => f.method === "thread/turns/list");
    expect(calls.map((f) => (f.params as { cursor: string | null }).cursor)).toEqual([null, "older"]);
    expect(fx.inbound().some((f) => f.method === "thread/read")).toBe(false);
  });

  it("cleans Codex /root/<name> subAgentActivity paths, suppresses noisy wait tool calls, and hydrates userMessage + summary", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-activity-hydrate"));
    await events.waitFor("turn.done");
    const childId = "019a0000-0000-7000-8000-0000000000dd";

    // Root thread self-activity (`/root`) must never be projected as a phantom subagent.
    expect(new Set(events.of("subagent.started").map((e) => e.subagentId))).toEqual(new Set([childId]));

    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        title: "read_witness",
        model: "gpt-6-luna",
      }),
    );
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        prompt: "Read witness.txt and report value",
      }),
    );
    expect(events.of("tool.started").some((e) => e.callId === "wait-1")).toBe(false);
    expect(events.of("tool.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        callId: "ce1",
        toolKind: "read",
        title: "Read witness.txt",
        locations: [{ path: "witness.txt", line: null }],
      }),
    );
    // Duplicate item/started + item/completed for subAgentActivity(completed) must only emit ONE subagent.done.
    expect(events.of("subagent.done").filter((e) => e.subagentId === childId)).toHaveLength(1);
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        status: "completed",
        summary: "Hydrated child message",
        output: "Hydrated child message",
      }),
    );
  });

  it("supports native thread titles on open, live thread/name/updated, thread/name/set, and thread/list", async () => {
    const { fx, adapter, session, events } = await open({ FAKE_CODEX_THREAD_NAME: "Initial Codex Title" });
    expect(adapter.capabilities()).toMatchObject({ nativeTitles: true, renameNativeSession: true });
    expect(await events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Initial Codex Title",
      source: "native",
    });

    // Live root + subagent thread/name/updated notifications (root duplicate must be deduplicated).
    await session.send(text("title-flow"));
    await events.waitFor("turn.done");
    expect(events.of("session.title").map((e) => e.title)).toEqual(["Initial Codex Title", "Debug SQLite Lock"]);
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({
        subagentId: "019a0000-0000-7000-8000-0000000000cc",
        title: "Inspect Index Queries",
      }),
    );

    // Bidirectional write-back via thread/name/set.
    expect(await session.setTitle?.("Renamed From Host")).toBe(true);
    const renameReq = fx.inbound().find((f) => f.method === "thread/name/set") as {
      params?: { threadId?: string; name?: string };
    };
    expect(renameReq?.params).toEqual({
      threadId: session.nativeRef()?.nativeId,
      name: "Renamed From Host",
    });

    // RPC fallback thread/list reads Codex v2 Thread.name (not t.title).
    const emptyHome = fixtureEnv("codex", "fake-codex.mjs", {
      CODEX_HOME: join(fx.dir, "empty-codex-home"),
      FAKE_CODEX_THREAD_NAME: "Listed From Thread Name",
    });
    const listed = await createCodexAdapter({ env: emptyHome.env }).listNativeSessions?.(emptyHome.dir);
    expect(listed?.[0]).toMatchObject({
      executor: "codex",
      title: "Listed From Thread Name",
    });
  });

  it("generates and persists Codex thread titles via thread/sample + thread/name/set with fallbacks and pre-open buffering", async () => {
    // 1. Pre-open buffered thread/name/updated notification is preserved after thread/start resolves.
    const pre = await open({ FAKE_CODEX_PRE_TITLE: "Buffered Codex Title" });
    expect(await pre.events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Buffered Codex Title",
      source: "native",
    });
    await pre.session.close();

    // 2. Post-turn generateTitle samples via thread/sample, sanitizes, and writes back via thread/name/set without echo loops.
    const gen = await open({ FAKE_CODEX_SAMPLE_TITLE: '  "Explain SQLite WAL Concurrency"  ' });
    await gen.session.send(text("simple"));
    await gen.events.waitFor("turn.done");
    expect(await gen.session.generateTitle?.("Explain SQLite WAL", "WAL uses a log.")).toBe(
      "Explain SQLite WAL Concurrency",
    );
    const sampleReq = gen.fx.inbound().find((f) => f.method === "thread/sample") as {
      params?: { threadId?: string; expectedTurnId?: string; disableMcp?: boolean; stream?: boolean; effort?: string };
    };
    expect(sampleReq?.params).toMatchObject({
      threadId: gen.session.nativeRef()?.nativeId,
      expectedTurnId: "turn-1",
      disableMcp: true,
      stream: false,
      effort: "low",
    });
    const persistedReq = gen.fx.inbound().find((f) => f.method === "thread/name/set") as {
      params?: { threadId?: string; name?: string };
    };
    expect(persistedReq?.params).toEqual({
      threadId: gen.session.nativeRef()?.nativeId,
      name: "Explain SQLite WAL Concurrency",
    });
    // Echoed thread/name/updated with identical name must be deduplicated.
    expect(gen.events.of("session.title")).toEqual([]);
    await gen.session.close();

    // 3. Model rejecting `effort: "low"` retries once without effort and succeeds.
    const noEffort = await open({
      FAKE_CODEX_SAMPLE_TITLE: "Audit Worktree Sync",
      FAKE_CODEX_SAMPLE_REJECT_EFFORT: "1",
    });
    await noEffort.session.send(text("simple"));
    await noEffort.events.waitFor("turn.done");
    expect(await noEffort.session.generateTitle?.("Audit worktree sync")).toBe("Audit Worktree Sync");
    const sampleCalls = noEffort.fx.inbound().filter((f) => f.method === "thread/sample");
    expect(sampleCalls).toHaveLength(2);
    expect((sampleCalls[1]?.params as { effort?: string })?.effort).toBeUndefined();
    await noEffort.session.close();

    // 4. Older Codex binary without thread/sample returns null gracefully and latches unsupported.
    const unsup = await open();
    await unsup.session.send(text("simple"));
    await unsup.events.waitFor("turn.done");
    expect(await unsup.session.generateTitle?.("Anything")).toBeNull();
    expect(await unsup.session.generateTitle?.("Anything again")).toBeNull();
    expect(unsup.fx.inbound().filter((f) => f.method === "thread/sample")).toHaveLength(1);
    await unsup.session.close();

    // 5. Concurrent setTitle() while thread/sample is in flight discards stale generated title.
    const race = await open({ FAKE_CODEX_SAMPLE_TITLE: "Stale Sampled Title", FAKE_CODEX_SAMPLE_DELAY_MS: "80" });
    await race.session.send(text("simple"));
    await race.events.waitFor("turn.done");
    const genPromise = race.session.generateTitle?.("Race prompt");
    await new Promise((r) => setTimeout(r, 15));
    expect(await race.session.setTitle?.("Manual User Title")).toBe(true);
    expect(await genPromise).toBeNull();
    const setCalls = race.fx.inbound().filter((f) => f.method === "thread/name/set");
    expect(setCalls).toHaveLength(1);
    expect((setCalls[0]?.params as { name?: string })?.name).toBe("Manual User Title");
    await race.session.close();
  });

  it("captures Codex skills/list into SkillDiscoveryEntry[] on session.listDiscoveredSkills() and SlashCommandCatalog", async () => {
    const { fx, adapter, session, events } = await open();
    await events.waitFor("commands.updated");

    const skillsListCallsBefore = fx.inbound().filter((f) => f.method === "skills/list").length;
    expect(skillsListCallsBefore).toBe(1);

    // Live session.listDiscoveredSkills() queries skills/list and retains disabled skills with enabled: false.
    const discovered = await session.listDiscoveredSkills?.();
    expect(discovered).toEqual([
      {
        name: "ramulus-review",
        nativePath: "/trusted/skills/ramulus-review/SKILL.md",
        scope: "repo",
        enabled: true,
      },
      {
        name: "disabled-skill",
        nativePath: "/trusted/skills/disabled/SKILL.md",
        scope: "user",
        enabled: false,
      },
    ]);
    expect(fx.inbound().filter((f) => f.method === "skills/list")).toHaveLength(2);
    // Polling listDiscoveredSkills() must not spam duplicate commands.updated events.
    expect(events.of("commands.updated")).toHaveLength(1);

    // After session.close(), listDiscoveredSkills() cleanly returns the last discovered snapshot.
    await session.close();
    expect(await session.listDiscoveredSkills?.()).toEqual(discovered);

    // Adapter listCommands() + discoveredSkillsFromCommands() aligns with SlashCommandCatalog.discoveredSkills.
    const commands = (await adapter.listCommands?.(fx.dir)) ?? [];
    const catalog = SlashCommandCatalog.parse({
      workspaceId: "ws-1",
      executor: "codex",
      agentId: null,
      commands,
      discoveredSkills: discoveredSkillsFromCommands(commands),
      origin: "workspace_probe",
      probedAt: Date.now(),
    });
    expect(catalog.discoveredSkills).toEqual([
      {
        name: "ramulus-review",
        nativePath: "/trusted/skills/ramulus-review/SKILL.md",
        scope: "repo",
        enabled: true,
      },
    ]);

    // Parser upgrades a disabled entry when a subsequent enabled entry has the same name.
    const parsed = parseCodexSkills({
      data: [
        {
          cwd: fx.dir,
          skills: [
            { name: "companion-main", path: "", scope: "user", enabled: false },
            {
              name: "companion-main",
              path: "/repo/.agents/skills/companion-main/SKILL.md",
              scope: "repo",
              enabled: true,
            },
          ],
        },
      ],
    });
    expect(parsed.discoveredSkills).toEqual([
      {
        name: "companion-main",
        nativePath: "/repo/.agents/skills/companion-main/SKILL.md",
        scope: "repo",
        enabled: true,
      },
    ]);
  });

  it("captures Claude initialize and ACP available_commands_update skills into SkillDiscoveryEntry[]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-m1c-claude-acp-"));
    tempDirs.push(dir);

    // 1. Deterministic fake Claude CLI returning commands + skills on initialize and system:init.
    const fakeClaude = join(dir, "fake-claude.mjs");
    writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          commands: [
            { name: "compact", description: "Compact context", builtin: true },
            { name: "ramulus-companion-main", description: "Companion main discipline (project)", path: "/companion/.claude/skills/ramulus-companion-main/SKILL.md" },
            { name: "legacy-disabled", description: "Old skill (user)", enabled: false }
          ],
          skills: [{ name: "workspace-audit", scope: "project", path: "/companion/.claude/skills/workspace-audit/SKILL.md", enabled: true }]
        }
      }
    });
  } else if (frame.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-s1", skills: ["ramulus-companion-main", "runtime-extra"] });
    send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "claude-s1" });
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const claudeAdapter = createClaudeAdapter({ env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude } });
    const claudeSession = await claudeAdapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(claudeSession);

    expect(await claudeSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.claude/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "legacy-disabled",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
      {
        name: "workspace-audit",
        nativePath: "/companion/.claude/skills/workspace-audit/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ]);

    const claudeEvents = new EventLog(claudeSession);
    await claudeSession.send(text("hi"));
    await claudeEvents.waitFor("turn.done");
    expect(await claudeSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.claude/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "legacy-disabled",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
      {
        name: "workspace-audit",
        nativePath: "/companion/.claude/skills/workspace-audit/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "runtime-extra",
        nativePath: null,
        scope: null,
        enabled: true,
      },
    ]);

    // 2. Deterministic fake ACP agent emitting available_commands_update before and after session/new.
    const fakeAcp = join(dir, "fake-acp-skills.mjs");
    writeFileSync(
      fakeAcp,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  } else if (frame.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "plan", description: "Create a plan", _meta: { commandType: "builtin" } },
            {
              name: "skill:ramulus-companion-main",
              description: "Companion skill (project)",
              _meta: { commandType: "skill", path: "/companion/.opencode/skills/ramulus-companion-main/SKILL.md" }
            },
            {
              name: "custom-skill",
              description: "Custom skill",
              _meta: { commandType: "skill", scope: "user", enabled: false }
            }
          ]
        }
      }
    });
    send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "acp-s1", modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] } } });
  }
});
`,
    );
    chmodSync(fakeAcp, 0o755);

    const acpWork = join(dir, "acp-ws");
    mkdirSync(acpWork, { recursive: true });
    const acpAdapter = createAcpAdapter(opencodeConfig, {
      env: { ...process.env, [binaryOverrideVar("opencode")]: fakeAcp },
    });
    const acpSession = await acpAdapter.start(startOptions(acpWork, { permissionMode: "auto" }));
    sessions.push(acpSession);

    expect(await acpSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.opencode/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "custom-skill",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
    ]);

    // Parser unit assertions for Claude & ACP helpers.
    const claudeParsed = parseClaudeCommandsWithSkills([
      { name: "help", description: "Help", builtin: true },
      { name: "my-skill", description: "Do thing (user)" },
    ]);
    expect(claudeParsed.discoveredSkills).toEqual([
      { name: "my-skill", nativePath: null, scope: "user", enabled: true },
    ]);
    const acpParsed = parseAcpCommandsWithSkills("devin", [
      { name: "workspace", description: "System cmd", _meta: { "cognition.ai/category": "System" } },
      { name: "skill:deploy", description: "Deploy app (repo)", _meta: { commandType: "skill" } },
    ]);
    expect(acpParsed.discoveredSkills).toEqual([{ name: "deploy", nativePath: null, scope: "repo", enabled: true }]);
  }, 15_000);

  it("listCommands stages Codex library skills with executor:'codex' (ramulus-env without stubs + user agents/openai.yaml stubs)", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const libDir = join(fx.dir, "codex-list-lib");
    await adapter.listCommands?.(fx.dir, {
      library: {
        directory: libDir,
        instructions: "L0 guidance",
        guidanceScenario: "default",
        skillRouter: { enabled: true, generateSlashStubs: true },
        skills: [
          {
            kind: "skill",
            name: "ramulus-core",
            description: "Core Ramulus skill",
            text: "# Core",
            source: "builtin",
          },
          {
            kind: "skill",
            name: "user-deploy",
            description: "Deploy workflow",
            text: "# Deploy",
            source: "library",
          },
        ],
        servers: [],
        hooks: [],
      },
    });
    const skillsRoot = join(libDir, "skills");
    // Codex discovers the full native guide alongside the fallback index
    expect(readFileSync(join(skillsRoot, "ramulus-env", "SKILL.md"), "utf8")).toContain("ramulus-core");
    expect(existsSync(join(skillsRoot, "ramulus-core", "SKILL.md"))).toBe(true);
    // User routed skill received Codex-specific `agents/openai.yaml` stub because executor:"codex" was passed!
    expect(readFileSync(join(skillsRoot, "user-deploy", "agents", "openai.yaml"), "utf8")).toContain(
      "allow_implicit_invocation: false",
    );
  });

  it("clears the staged system skill router when resuming with no adopted skills", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const library: LibraryLaunch = {
      directory: join(fx.dir, "library"),
      instructions: "",
      guidanceScenario: "default",
      skills: [{ kind: "skill", name: "ramulus-core", description: "Core CLI", text: "# Core", source: "builtin" }],
      servers: [],
      hooks: [],
    };
    const first = await adapter.start(startOptions(fx.dir, { library }));
    sessions.push(first);
    const ref = first.nativeRef()!;
    const router = join(library.directory, "skills", "ramulus-env", "SKILL.md");
    expect(existsSync(router)).toBe(true);
    await first.close();

    const resumed = await adapter.resume!(ref, startOptions(fx.dir, { library: { ...library, skills: [] } }));
    sessions.push(resumed);
    expect(existsSync(router)).toBe(false);
    expect(fx.inbound().filter((frame) => frame.method === "skills/extraRoots/set")).toHaveLength(1);
  });

  it("allows child subagent server requests with subagentId, withdraws on child resolve, and rejects unknown threads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-child-req-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-child-req.mjs");
    const rootId = "019a0000-0000-7000-8000-0000000000a1";
    const childId = "019a0000-0000-7000-8000-0000000000c1";
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
const rootId = ${JSON.stringify(rootId)};
const childId = ${JSON.stringify(childId)};
let answered = 0;
let rejectedUnknown = false;
const maybeComplete = () => {
  if (answered === 2 && rejectedUnknown) {
    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: "turn-1", status: "completed", items: [] } } });
  }
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      method: "thread/started",
      params: { thread: { id: childId, parentThreadId: rootId, agentNickname: "Child Worker" } },
    });
    // 1. Unknown/unrelated thread must be rejected with -32601.
    send({
      id: 201,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "unknown-thread-999", itemId: "bad-cmd", command: "whoami", cwd: "/w" },
    });
    // 2. Known child thread command approval must surface with subagentId.
    send({
      id: 202,
      method: "item/commandExecution/requestApproval",
      params: { threadId: childId, itemId: "child-cmd", command: "pnpm test", cwd: "/w" },
    });
    // 3. Known child thread question must surface with subagentId.
    send({
      id: 203,
      method: "item/tool/requestUserInput",
      params: {
        threadId: childId,
        itemId: "child-q",
        questions: [{ id: "env", header: "Env", question: "Which env?", options: [{ label: "dev", description: "" }] }],
      },
    });
    // 4. Child request resolved notification must withdraw the pending request.
    send({
      id: 204,
      method: "item/fileChange/requestApproval",
      params: { threadId: childId, itemId: "child-fc", reason: "edit" },
    });
    setTimeout(() => {
      send({ method: "serverRequest/resolved", params: { threadId: childId, requestId: 204 } });
    }, 15);
  } else if (!f.method) {
    if (f.id === 201 && f.error?.code === -32601) {
      rejectedUnknown = true;
      maybeComplete();
    } else if (f.id === 202 || f.id === 203) {
      answered += 1;
      maybeComplete();
    }
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("go"));
    await EventLog.until(
      () =>
        events.of("permission.requested").length === 2 &&
        events.of("question.requested").length === 1 &&
        events.of("request.cancelled").length === 1,
    );

    const perms = events.of("permission.requested");
    expect(perms.map((p) => p.toolCallId)).toEqual(["child-cmd", "child-fc"]);
    expect(perms[0]?.subagentId).toBe(childId);
    expect(perms[1]?.subagentId).toBe(childId);
    expect(events.of("request.cancelled")[0]?.requestId).toBe(perms[1]?.requestId);

    const q = events.of("question.requested")[0]!;
    expect(q.subagentId).toBe(childId);

    await session.answer(perms[0]!.requestId, { kind: "permission", optionId: "accept" });
    await session.answer(q.requestId, { kind: "question", answers: { env: ["dev"] } });
    await events.waitFor("turn.done");

    const logged = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({ id: 201, error: expect.objectContaining({ code: -32601 }) }),
    );
    expect(logged).toContainEqual({ id: 202, result: { decision: "accept" } });
    expect(logged).toContainEqual({ id: 203, result: { answers: { env: { answers: ["dev"] } } } });
  });

  it("accepts empty optional MCP elicitation forms and declines when required fields are missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-elicit-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-elicit.mjs");
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
const rootId = "thread-elicit";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      id: 301,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: rootId,
        mode: "form",
        serverName: "optional-srv",
        message: "Optional notes",
        requestedSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    });
  } else if (!f.method && f.id === 301) {
    send({
      id: 302,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: rootId,
        mode: "form",
        serverName: "required-srv",
        message: "Required label",
        requestedSchema: {
          type: "object",
          properties: { label: { type: "string" }, note: { type: "string" } },
          required: ["label"],
        },
      },
    });
  } else if (!f.method && f.id === 302) {
    send({
      id: 303,
      method: "mcpServer/elicitation/request",
      params: { threadId: rootId, mode: "url", serverName: "login", message: "Sign in", url: "https://example.com" },
    });
  } else if (!f.method && f.id === 303) {
    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: "turn-1", status: "completed", items: [] } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("elicit"));
    const first = await events.waitFor("question.requested");
    await session.answer(first.requestId, { kind: "question", answers: {} });

    await EventLog.until(() => events.of("question.requested").length === 2);
    const second = events.of("question.requested")[1]!;
    await session.answer(second.requestId, { kind: "question", answers: { note: ["only optional"] } });
    const login = await events.waitFor("permission.requested");
    expect(login.options[0]).toMatchObject({ id: "accept", requiresUserInput: true });
    await session.answer(login.requestId, { kind: "permission", optionId: "decline" });
    await events.waitFor("turn.done");

    const responses = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((f) => !f.method);
    expect(responses).toEqual([
      { id: 301, result: { action: "accept", content: {}, _meta: null } },
      { id: 302, result: { action: "decline", content: null, _meta: null } },
      { id: 303, result: { action: "decline", content: null, _meta: null } },
    ]);
  });

  it("passes includeTurns: true on thread/read RPC history fallback, preserves reasoningTokens, forwards probe binaryOverride, and wakes child read waiters on close()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-rpc-fixes-"));
    tempDirs.push(dir);
    const fakeCodex = join(dir, "fake-codex-fixes.mjs");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const rootId = "thread-root-fix";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "account/read") {
    send({ id: f.id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } });
  } else if (f.method === "model/list") {
    send({ id: f.id, result: { data: [{ id: "m-override", model: "m-override", displayName: "Override Model", isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/read") {
    if (f.params?.includeTurns === true) {
      send({
        id: f.id,
        result: {
          thread: {
            id: f.params.threadId,
            turns: [
              {
                status: "completed",
                startedAt: 1700000000,
                items: [
                  { type: "userMessage", text: "Hello RPC" },
                  { type: "agentMessage", text: "Hi from thread/read" },
                ],
              },
            ],
          },
        },
      });
    } else {
      send({ id: f.id, result: { thread: { id: f.params.threadId, turns: [] } } });
    }
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    const turnId = "turn-" + f.id;
    const prompt = f.params?.input?.[0]?.text || "";
    send({ id: f.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: turnId, status: "inProgress" } } });
    if (prompt === "reasoning-usage") {
      send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: rootId,
          turnId,
          tokenUsage: {
            total: { totalTokens: 200, inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 42 },
            last: { totalTokens: 200, inputTokens: 100, cachedInputTokens: 20, outputTokens: 100, reasoningOutputTokens: 42 },
            modelContextWindow: 200000,
          },
        },
      });
      send({ method: "turn/completed", params: { threadId: rootId, turn: { id: turnId, status: "completed", items: [] } } });
    } else if (prompt === "stall-child-reads") {
      // Spawn and complete 3 child threads without live stream so 2 fill MAX_CHILD_READS and the 3rd queues in #finalReadWaiters.
      for (const cid of ["child-1", "child-2", "child-3"]) {
        send({ method: "item/started", params: { threadId: rootId, turnId, item: { type: "subAgentActivity", id: "s-" + cid, agentThreadId: cid, agentPath: "/root/" + cid, kind: "started" } } });
        send({ method: "item/started", params: { threadId: rootId, turnId, item: { type: "subAgentActivity", id: "c-" + cid, agentThreadId: cid, agentPath: "/root/" + cid, kind: "completed" } } });
      }
    }
  } else if (f.method === "thread/turns/list") {
    // Intentionally never reply to keep child read slots occupied until close().
  } else if (f.id !== undefined) {
    send({ id: f.id, error: { code: -32601, message: "not implemented" } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    // 1. probeOptions.binaryOverride works even when PATH has no codex binary.
    const probeOnlyAdapter = createCodexAdapter({ env: { PATH: "/nonexistent" } });
    expect((await probeOnlyAdapter.probe()).status).toBe("not-installed");
    const readiness = await probeOnlyAdapter.probe(undefined, undefined, { binaryOverride: fakeCodex });
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0", binary: fakeCodex });
    expect(readiness.models.map((m) => m.id)).toEqual(["m-override"]);

    // 2. readCodexHistoryViaRpc passes includeTurns: true on thread/read.
    const adapter = createCodexAdapter({
      env: { ...process.env, CODEX_HOME: join(dir, "empty-codex"), [binaryOverrideVar("codex")]: fakeCodex },
    });
    const turns = await adapter.readNativeHistory?.({ executor: "codex", nativeId: "t-rpc-1" }, dir);
    expect(turns).toEqual([
      {
        turnIndex: 1,
        userText: "Hello RPC",
        assistantText: "Hi from thread/read",
        status: "completed",
        timestamp: 1700000000,
      },
    ]);

    // 3. reasoningTokens is preserved on usage events.
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("reasoning-usage"));
    await events.waitFor("turn.done");
    expect(events.of("usage")).toEqual([
      {
        type: "usage",
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 20,
        reasoningTokens: 42,
        contextWindow: 200000,
      },
    ]);

    // 4. close() resolves promptly even when 3rd child hydration is waiting in #finalReadWaiters.
    await session.send(text("stall-child-reads"));
    await EventLog.until(() => events.of("subagent.started").length === 3);
    await expect(
      Promise.race([
        session.close().then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_000)),
      ]),
    ).resolves.toBe("closed");
    await events.waitEnd();
  });

  it("awaits Codex thread/compact/start completion, sends only { threadId }, captures post-compact tokenUsage, deduplicates thread/compacted, and rejects failed turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-compact-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-compact.mjs");
    const rootId = "thread-compact-1";
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
let compactCall = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.174.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: ${JSON.stringify(rootId)} } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      method: "thread/tokenUsage/updated",
      params: { threadId: ${JSON.stringify(rootId)}, turnId: "turn-1", tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 62000, outputTokens: 800, cachedInputTokens: 10000 } } },
    });
    send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: "turn-1", status: "completed", items: [] } } });
  } else if (f.method === "thread/compact/start") {
    compactCall += 1;
    send({ id: f.id, result: {} });
    const tid = "compact-turn-" + compactCall;
    if (compactCall === 2) {
      const base = {threadId: ${JSON.stringify(rootId)}, turnId: tid};
      send({method: "turn/started", params: {...base, turn: {id: tid, status: "inProgress"}}});
      const item = {type: "contextCompaction", id: "cmp-2"};
      send({method: "item/started", params: {...base,item}});
      for(const last of [{inputTokens: 15200, outputTokens: 69, totalTokens: 15269}, {inputTokens: 0, outputTokens: 0, totalTokens: 8000}]) {
        send({method: "thread/tokenUsage/updated", params: {...base,tokenUsage: {total: {totalTokens: 78069}, last, modelContextWindow: 200000}}});
      }
      send({method: "item/completed", params:{...base,item}});
      send({method: "turn/completed", params: {...base,turn: {id:tid, status:"completed",items:[]}}});
    } else if (compactCall === 1) {
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "inProgress" } } });
        send({ method: "item/completed", params: { threadId: ${JSON.stringify(rootId)}, turnId: tid, item: { type: "contextCompaction", id: "cmp-1" } } });
        // Also send deprecated thread/compacted for the same turn to verify deduplication.
        send({ method: "thread/compacted", params: { threadId: ${JSON.stringify(rootId)}, turnId: tid } });
        send({
          method: "thread/tokenUsage/updated",
          params: { threadId: ${JSON.stringify(rootId)}, turnId: tid, tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 14500, outputTokens: 0 } } },
        });
        send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "completed", items: [] } } });
      }, 30);
    } else {
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "inProgress" } } });
        send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "failed", error: { message: "context too short to compact" }, items: [] } } });
      }, 20);
    }
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("hi"));
    await events.waitFor("turn.done");
    events.events.length = 0;

    // 1. Compaction sends ONLY { threadId }, awaits turn/completed, updates usage, emits ONE context.compacted, and leaks NO turn.done.
    await session.compact?.("ignored by schema");
    const logged = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    const compactReq = logged.find((m) => m.method === "thread/compact/start");
    expect(compactReq?.params).toEqual({ threadId: rootId });

    const compactedEv = await events.waitFor("context.compacted");
    expect(events.of("turn.done")).toHaveLength(0);
    expect(events.of("usage")).toEqual([
      expect.objectContaining({ scope: "context", inputTokens: 14500, outputTokens: 0, contextWindow: 200000 }),
    ]);
    expect(events.of("context.compacted")).toHaveLength(1);
    expect(compactedEv).toMatchObject({
      tokensBefore: 62800,
      tokensAfter: 14500,
    });

    events.events.length = 0;
    await session.compact?.();
    expect(await events.waitFor("context.compacted")).toMatchObject({ tokensBefore: 14500, tokensAfter: 8000 });
    expect(events.of("usage")).toMatchObject([{ scope: "context", contextTokens: 8000 }]);

    // Failed compaction turn rejects honestly without emitting context.compacted.
    events.events.length = 0;
    await expect(session.compact?.()).rejects.toThrow(/context too short to compact/i);
    expect(events.of("context.compacted")).toHaveLength(0);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("detects Fast tier across Codex 0.177.4 serviceTiers, additionalSpeedTiers, and legacy supportedServiceTiers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-fast-tiers-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-fast.mjs");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "--version") { console.log("codex-cli 0.177.4"); process.exit(0); }
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.177.4" } });
  } else if (f.method === "account/read") {
    send({ id: f.id, result: { account: { type: "chatgpt", email: "dev@example.com", planType: "pro" } } });
  } else if (f.method === "model/list") {
    send({
      id: f.id,
      result: {
        data: [
          {
            id: "m-priority",
            model: "m-priority",
            displayName: "Priority Model",
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            serviceTiers: [
              { id: "standard", name: "Standard", description: "Default" },
              { id: "priority", name: "Fast", description: "Lower latency" },
            ],
            additionalSpeedTiers: ["fast"],
          },
          {
            id: "m-speed-tier",
            model: "m-speed-tier",
            displayName: "Speed Tier Model",
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            serviceTiers: [],
            additionalSpeedTiers: ["fast"],
          },
          {
            id: "m-legacy-tier",
            model: "m-legacy-tier",
            displayName: "Legacy Tier Model",
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            supportedServiceTiers: ["default", "fast"],
          },
          {
            id: "m-no-fast",
            model: "m-no-fast",
            displayName: "Standard Only Model",
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            serviceTiers: [{ id: "standard", name: "Standard", description: "Default" }],
            additionalSpeedTiers: [],
          },
        ],
        nextCursor: null,
      },
    });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: "thread-fast-1" } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: "thread-fast-1", turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/completed", params: { threadId: "thread-fast-1", turn: { id: "turn-1", status: "completed", items: [] } } });
  } else if (f.id !== undefined) {
    send({ id: f.id, error: { code: -32601, message: "not implemented" } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    expect(adapter.capabilities().mcpCapabilities).toEqual({ http: true, sse: false });
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.models.map((m) => ({ id: m.id, supportsFast: m.supportsFast }))).toEqual([
      { id: "m-priority", supportsFast: true },
      { id: "m-speed-tier", supportsFast: true },
      { id: "m-legacy-tier", supportsFast: true },
      { id: "m-no-fast", supportsFast: false },
    ]);

    // Codex can advertise priority and fast together. Only the boolean crosses the adapter boundary.
    expect(readiness.models[0]).not.toHaveProperty("serviceTiers");
    expect(readiness.models[0]).not.toHaveProperty("additionalSpeedTiers");
    const session = await adapter.start(startOptions(dir, { model: "m-priority", fast: true }));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("fast check"));
    await events.waitFor("turn.done");

    const frames = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    expect(frames.find((f) => f.method === "thread/start")?.params).toMatchObject({ serviceTier: "fast" });
    expect(frames.find((f) => f.method === "turn/start")?.params).toMatchObject({ serviceTier: "fast" });
  });

  it("always enables experimentalApi in CodexSession.open() and falls back to false only on unsupported experimentalApi RpcError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-exp-api-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-exp.mjs");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
  if (f.method === "initialize") {
    if (process.env.REJECT_EXPERIMENTAL === "1" && f.params?.capabilities?.experimentalApi === true) {
      send({ id: f.id, error: { code: -32602, message: "unsupported capability: experimentalApi" } });
      return;
    }
    if (process.env.REJECT_OTHER === "1") {
      send({ id: f.id, error: { code: -32600, message: "database locked" } });
      return;
    }
    send({ id: f.id, result: { userAgent: "fake/0.177.4" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: "thread-exp-1" } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    // 1. Default session (no skills/hooks/fork/socket) sends experimentalApi: true.
    const defaultAdapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const s1 = await defaultAdapter.start(startOptions(dir));
    sessions.push(s1);
    await s1.close();

    // 2. When server rejects experimentalApi with RpcError, gracefully retries with experimentalApi: false.
    writeFileSync(logFile, "");
    const fallbackAdapter = createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex, REJECT_EXPERIMENTAL: "1" },
    });
    const s2 = await fallbackAdapter.start(startOptions(dir));
    sessions.push(s2);
    const fallbackInits = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: { capabilities?: { experimentalApi?: boolean } } })
      .filter((f) => f.method === "initialize");
    expect(fallbackInits.map((f) => f.params?.capabilities?.experimentalApi)).toEqual([true, false]);
    await s2.close();

    // 3. Unrelated initialize RpcError does NOT retry.
    writeFileSync(logFile, "");
    const failAdapter = createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex, REJECT_OTHER: "1" },
    });
    await expect(failAdapter.start(startOptions(dir))).rejects.toThrow(/database locked/i);
    const failInits = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string })
      .filter((f) => f.method === "initialize");
    expect(failInits).toHaveLength(1);
  });

  it("handles Codex 0.177.4 protocol items, notifications, commandActions refinement, and network policy approvals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-0177-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-0177.mjs");
    const rootId = "thread-0177-root";
    const childId = "thread-0177-child";
    const imgPath = join(dir, "assets", "hero.png");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
const rootId = ${JSON.stringify(rootId)};
const childId = ${JSON.stringify(childId)};
const workDir = ${JSON.stringify(dir)};
const imgPath = ${JSON.stringify(imgPath)};
let turnN = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.177.4" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    const turnId = "turn-" + (++turnN);
    const prompt = f.params?.input?.[0]?.text || "";
    const base = { threadId: rootId, turnId };
    send({ id: f.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: turnId, status: "inProgress" } } });

    if (prompt === "protocol-stream") {
      // 1. model/rerouted -> warning status.notice
      send({
        method: "model/rerouted",
        params: { threadId: rootId, turnId, fromModel: "gpt-6-luna", toModel: "gpt-5-safe", reason: "highRiskCyberActivity" },
      });

      // 2. Multi-part reasoning summary with summaryPartAdded spacing
      send({ method: "item/started", params: { ...base, item: { type: "reasoning", id: "r-multi", summary: [], content: [] } } });
      send({ method: "item/reasoning/summaryPartAdded", params: { ...base, itemId: "r-multi", summaryIndex: 0 } });
      send({ method: "item/reasoning/summaryTextDelta", params: { ...base, itemId: "r-multi", summaryIndex: 0, delta: "First thought" } });
      send({ method: "item/reasoning/summaryPartAdded", params: { ...base, itemId: "r-multi", summaryIndex: 1 } });
      send({ method: "item/reasoning/summaryTextDelta", params: { ...base, itemId: "r-multi", summaryIndex: 1, delta: "Second thought" } });
      send({
        method: "item/completed",
        params: { ...base, item: { type: "reasoning", id: "r-multi", summary: ["First thought", "Second thought"], content: [] } },
      });

      // 3. commandExecution refined on item/completed via commandActions
      send({
        method: "item/started",
        params: {
          ...base,
          item: { type: "commandExecution", id: "cmd-refine", command: "custom-reader src/a.ts", cwd: workDir, status: "inProgress", commandActions: [] },
        },
      });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "commandExecution",
            id: "cmd-refine",
            command: "custom-reader src/a.ts",
            cwd: workDir,
            status: "completed",
            aggregatedOutput: "contents\\n",
            exitCode: 0,
            commandActions: [{ type: "read", command: "cat src/a.ts", name: "a.ts", path: workDir + "/src/a.ts" }],
          },
        },
      });

      // 4. mcpToolCall progress + fileChange outputDelta
      send({
        method: "item/started",
        params: { ...base, item: { type: "mcpToolCall", id: "mcp-1", server: "docs", tool: "fetch", status: "inProgress", arguments: { id: 1 } } },
      });
      send({ method: "item/mcpToolCall/progress", params: { ...base, itemId: "mcp-1", message: "Fetching page 1/2" } });
      send({
        method: "item/completed",
        params: { ...base, item: { type: "mcpToolCall", id: "mcp-1", server: "docs", tool: "fetch", status: "completed", result: { content: [{ type: "text", text: "done" }] } } },
      });

      send({
        method: "item/started",
        params: { ...base, item: { type: "fileChange", id: "fc-1", status: "inProgress", changes: [{ path: workDir + "/src/a.ts", kind: "update", diff: "" }] } },
      });
      send({ method: "item/fileChange/outputDelta", params: { ...base, itemId: "fc-1", delta: "Patched src/a.ts\\n" } });
      send({
        method: "item/completed",
        params: { ...base, item: { type: "fileChange", id: "fc-1", status: "completed", changes: [{ path: workDir + "/src/a.ts", kind: "update", diff: "@@ -1 +1 @@\\n-a\\n+b" }] } },
      });

      // 5. imageGeneration success + failure
      send({
        method: "item/started",
        params: { ...base, item: { type: "imageGeneration", id: "img-ok", status: "in_progress", revisedPrompt: null, failure: null, generationId: "gen-1", result: "" } },
      });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "imageGeneration",
            id: "img-ok",
            status: "completed",
            revisedPrompt: "Warm terracotta sunrise over workshop",
            failure: null,
            savedPath: imgPath,
            generationId: "gen-1",
            result: "BASE64_SHOULD_NOT_LEAK_INTO_INPUT",
          },
        },
      });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "imageGeneration",
            id: "img-fail",
            status: "completed",
            revisedPrompt: "Denied prompt",
            failure: { type: "usageLimitExceeded", limitId: "image-daily", resetsAt: null },
            generationId: null,
            result: "",
          },
        },
      });

      // 6. sleep item
      send({ method: "item/started", params: { ...base, item: { type: "sleep", id: "slp-1", durationMs: 1500 } } });
      send({ method: "item/completed", params: { ...base, item: { type: "sleep", id: "slp-1", durationMs: 1500 } } });

      // 7. item/plan/delta + completed plan item with markdown checklist (and fenced code block ignored)
      send({ method: "item/plan/delta", params: { ...base, itemId: "plan-1", delta: "# Plan\\n- [x] Inspect\\n" } });
      send({ method: "item/plan/delta", params: { ...base, itemId: "plan-1", delta: "- [ ] Implement\\n" } });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "plan",
            id: "plan-1",
            text: "# Plan\\n- [x] Inspect\\n- [ ] Implement\\n\\n\`\`\`md\\n- [ ] Not a real step\\n\`\`\`",
          },
        },
      });

      // 8. Older agentMessage frames can omit delivery and include accompanying prose.
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "agentMessage",
            id: "msg-q1",
            text: "Ready to proceed.",
            questions: [
              { title: "Target environment?", options: ["staging", "prod"] },
              { title: "Run migrations?", options: null },
            ],
          },
        },
      });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "agentMessage",
            id: "msg-q2",
            text: "",
            questions: [{ title: "Confirm deploy?", options: ["Yes", "No"] }],
          },
        },
      });
      send({
        method: "item/completed",
        params: {
          ...base,
          item: {
            type: "agentMessage",
            id: "msg-q3",
            text: "Confirm deploy? Please reply.",
            questions: [{ title: "Confirm deploy?", options: ["Yes", "No"] }],
          },
        },
      });

      // 9. Child subagent streaming plan delta, summaryPartAdded, mcp progress, and fileChange outputDelta
      send({ method: "thread/started", params: { thread: { id: childId, parentThreadId: rootId, agentNickname: "Sub" } } });
      send({ method: "item/completed", params: { threadId: childId, turnId: "ct-1", item: {
        type: "agentMessage", id: "child-q", delivery: "async", text: "", questions: [{ title: "Child only?", options: ["Yes", "No"] }],
      } } });
      send({ method: "item/reasoning/summaryPartAdded", params: { threadId: childId, turnId: "ct-1", itemId: "cr-1", summaryIndex: 0 } });
      send({ method: "item/reasoning/summaryTextDelta", params: { threadId: childId, turnId: "ct-1", itemId: "cr-1", summaryIndex: 0, delta: "Child A" } });
      send({ method: "item/reasoning/summaryPartAdded", params: { threadId: childId, turnId: "ct-1", itemId: "cr-1", summaryIndex: 1 } });
      send({ method: "item/reasoning/summaryTextDelta", params: { threadId: childId, turnId: "ct-1", itemId: "cr-1", summaryIndex: 1, delta: "Child B" } });
      send({ method: "item/plan/delta", params: { threadId: childId, turnId: "ct-1", itemId: "cp-1", delta: "- [ ] Sub step" } });
      send({ method: "item/completed", params: { threadId: childId, turnId: "ct-1", item: { type: "plan", id: "cp-1", text: "- [ ] Sub step" } } });
      send({ method: "item/started", params: { threadId: childId, turnId: "ct-1", item: { type: "mcpToolCall", id: "cmcp-1", server: "s", tool: "t", status: "inProgress", arguments: {} } } });
      send({ method: "item/mcpToolCall/progress", params: { threadId: childId, turnId: "ct-1", itemId: "cmcp-1", message: "Working" } });
      send({ method: "item/started", params: { threadId: childId, turnId: "ct-1", item: { type: "fileChange", id: "cfc-1", status: "inProgress", changes: [] } } });
      send({ method: "item/fileChange/outputDelta", params: { threadId: childId, turnId: "ct-1", itemId: "cfc-1", delta: "diff chunk" } });

      send({ method: "turn/completed", params: { threadId: rootId, turn: { id: turnId, status: "completed", items: [] } } });
    } else if (prompt === "net-approvals") {
      // Request 1: explicit availableDecisions with applyNetworkPolicyAmendment (omitting acceptForSession & cancel)
      send({
        id: 401,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: rootId,
          turnId,
          itemId: "net-1",
          kind: "command",
          command: "curl https://api.example.com/v1",
          cwd: workDir,
          networkApprovalContext: { host: "api.example.com", protocol: "https" },
          availableDecisions: [
            "accept",
            { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.example.com", action: "allow" } } },
            { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.example.com", action: "deny" } } },
            "decline",
          ],
        },
      });
    }
  } else if (!f.method && f.id === 401) {
    // Request 2: proposedNetworkPolicyAmendments without availableDecisions
    send({
      id: 402,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: rootId,
        turnId: "turn-2",
        itemId: "net-2",
        kind: "command",
        command: "curl https://cdn.example.com/file",
        cwd: workDir,
        proposedNetworkPolicyAmendments: [{ host: "cdn.example.com", action: "allow" }],
      },
    });
  } else if (!f.method && f.id === 402) {
    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: "turn-2", status: "completed", items: [] } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir));
    sessions.push(session);
    const events = new EventLog(session);

    // Turn 1: protocol streaming & item coverage
    await session.send(text("protocol-stream"));
    await events.waitFor("turn.done");

    // 1. model/rerouted
    expect(events.of("status.notice")).toContainEqual({
      type: "status.notice",
      level: "warning",
      title: "Model rerouted",
      message: "gpt-6-luna → gpt-5-safe (highRiskCyberActivity)",
    });

    // 2. reasoning summaryPartAdded spacing (root & child)
    const rootReasonDeltas = events
      .of("reasoning.delta")
      .filter((e) => !e.subagentId && e.key === "r-multi")
      .map((e) => e.delta);
    expect(rootReasonDeltas).toEqual(["First thought", "\n\n", "Second thought"]);
    const childReasonDeltas = events
      .of("reasoning.delta")
      .filter((e) => e.subagentId === childId && e.key === "cr-1")
      .map((e) => e.delta);
    expect(childReasonDeltas).toEqual(["Child A", "\n\n", "Child B"]);

    // 3. commandExecution refined on item/completed
    expect(events.of("tool.started").find((e) => e.callId === "cmd-refine")).toMatchObject({
      toolKind: "execute",
      title: "custom-reader src/a.ts",
      locations: [],
    });
    expect(events.of("tool.done").find((e) => e.callId === "cmd-refine")).toMatchObject({
      status: "completed",
      details: { toolKind: "read", title: "Read src/a.ts", input: { command: "custom-reader src/a.ts", cwd: dir } },
      locations: [{ path: "src/a.ts", line: null }],
    });

    // 4. mcpToolCall/progress & fileChange/outputDelta (root & child)
    expect(events.of("tool.updated")).toContainEqual({
      type: "tool.updated",
      callId: "mcp-1",
      title: null,
      outputDelta: "Fetching page 1/2\n",
      diffs: null,
    });
    expect(events.of("tool.updated")).toContainEqual({
      type: "tool.updated",
      callId: "fc-1",
      title: null,
      outputDelta: "Patched src/a.ts\n",
      diffs: null,
    });
    expect(events.of("tool.updated")).toContainEqual({
      type: "tool.updated",
      callId: "cmcp-1",
      title: null,
      outputDelta: "Working\n",
      diffs: null,
      subagentId: childId,
    });
    expect(events.of("tool.updated")).toContainEqual({
      type: "tool.updated",
      callId: "cfc-1",
      title: null,
      outputDelta: "diff chunk",
      diffs: null,
      subagentId: childId,
    });

    // 5. imageGeneration success & failure
    const imgOkDone = events.of("tool.done").find((e) => e.callId === "img-ok");
    expect(imgOkDone).toMatchObject({
      status: "completed",
      details: {
        toolKind: "other",
        title: "Generate image: Warm terracotta sunrise over workshop",
        input: { revisedPrompt: "Warm terracotta sunrise over workshop", savedPath: imgPath, generationId: "gen-1" },
      },
      locations: [{ path: "assets/hero.png", line: null }],
      output: "Saved to assets/hero.png\nWarm terracotta sunrise over workshop",
    });
    expect(JSON.stringify(imgOkDone?.details?.input)).not.toContain("BASE64_SHOULD_NOT_LEAK_INTO_INPUT");
    expect(events.of("tool.done").find((e) => e.callId === "img-fail")).toMatchObject({
      status: "failed",
      output: "Image generation usage limit exceeded (image-daily)",
    });

    // 6. sleep item
    expect(events.of("tool.started").find((e) => e.callId === "slp-1")).toMatchObject({
      toolKind: "other",
      title: "Wait 1500ms",
      input: { durationMs: 1500 },
    });
    expect(events.of("tool.done").find((e) => e.callId === "slp-1")).toMatchObject({ status: "completed" });

    // 7. plan deltas + checklist parsing (root & child)
    expect(
      events
        .of("text.delta")
        .filter((e) => e.key === "plan-1#plan")
        .map((e) => e.delta),
    ).toEqual(["# Plan\n- [x] Inspect\n", "- [ ] Implement\n"]);
    expect(events.of("text.done").find((e) => e.key === "plan-1#plan")?.text).toContain("- [x] Inspect");
    expect(events.of("plan.updated").find((e) => !e.subagentId)?.entries).toEqual([
      { text: "Inspect", status: "completed" },
      { text: "Implement", status: "pending" },
    ]);
    expect(events.of("text.delta").find((e) => e.subagentId === childId && e.key === "cp-1#plan")?.delta).toBe(
      "- [ ] Sub step",
    );
    expect(events.of("plan.updated").find((e) => e.subagentId === childId)?.entries).toEqual([
      { text: "Sub step", status: "pending" },
    ]);

    expect(events.of("question.requested").map((q) => q.questions.map((f) => f.prompt))).toEqual([
      ["Target environment?", "Run migrations?"],
      ["Confirm deploy?"],
      ["Confirm deploy?"],
    ]);
    expect(events.of("text.done").find((e) => e.key === "msg-q1")?.text).toBe("Ready to proceed.");
    expect(events.of("text.done").some((e) => e.key === "msg-q2")).toBe(false);
    expect(events.of("text.done").find((e) => e.key === "child-q")).toMatchObject({
      subagentId: childId,
      text: "Child only?\n- Yes\n- No",
    });
    expect(events.of("text.done").find((e) => e.key === "msg-q3")?.text).toBe("Confirm deploy? Please reply.");

    // Turn 2: availableDecisions & proposedNetworkPolicyAmendments
    events.events.length = 0;
    await session.send(text("net-approvals"));
    const req1 = await events.waitFor("permission.requested");
    expect(req1.options).toEqual([
      { id: "accept", label: "Allow once", kind: "allow_once" },
      {
        id: "applyNetworkPolicyAmendment:allow:api.example.com",
        label: "Always allow api.example.com",
        kind: "allow_always",
      },
      {
        id: "applyNetworkPolicyAmendment:deny:api.example.com",
        label: "Always deny api.example.com",
        kind: "reject_always",
      },
      { id: "decline", label: "Deny", kind: "reject_once" },
    ]);
    await expect(
      session.answer(req1.requestId, { kind: "permission", optionId: "acceptForSession" }),
    ).rejects.toMatchObject({
      code: "protocol_error",
    });
    await session.answer(req1.requestId, {
      kind: "permission",
      optionId: "applyNetworkPolicyAmendment:allow:api.example.com",
    });

    await EventLog.until(() => events.of("permission.requested").length === 2);
    const req2 = events.of("permission.requested")[1]!;
    expect(req2.options.map((o) => o.id)).toEqual([
      "accept",
      "acceptForSession",
      "applyNetworkPolicyAmendment:allow:cdn.example.com",
      "decline",
      "cancel",
    ]);
    await session.answer(req2.requestId, {
      kind: "permission",
      optionId: "applyNetworkPolicyAmendment:allow:cdn.example.com",
    });
    await events.waitFor("turn.done");

    const responses = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((f) => !f.method);
    expect(responses).toEqual([
      {
        id: 401,
        result: {
          decision: {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { host: "api.example.com", action: "allow" },
            },
          },
        },
      },
      {
        id: 402,
        result: {
          decision: {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { host: "cdn.example.com", action: "allow" },
            },
          },
        },
      },
    ]);
  });

  it("handles enteredReviewMode/exitedReviewMode, autoApprovalReview outcomes, guardianWarning, and account/rateLimits/updated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-review-guardian-"));
    tempDirs.push(dir);
    const fakeCodex = join(dir, "fake-codex-review-guardian.mjs");
    const rootId = "thread-rg-root";
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const rootId = ${JSON.stringify(rootId)};
const workDir = ${JSON.stringify(dir)};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.177.4" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    const turnId = "turn-rg-1";
    const base = { threadId: rootId, turnId };
    send({ id: f.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: turnId, status: "inProgress" } } });

    // 1. enteredReviewMode delivered on both item/started and item/completed -> emits ONE info status.notice
    send({ method: "item/started", params: { ...base, item: { type: "enteredReviewMode", id: "rev-enter-1", review: "uncommitted changes" } } });
    send({ method: "item/completed", params: { ...base, item: { type: "enteredReviewMode", id: "rev-enter-1", review: "uncommitted changes" } } });

    // 2. Normal auto-approval review (started + approved low risk) -> silent (zero status.notice spam)
    send({
      method: "item/autoApprovalReview/started",
      params: {
        ...base,
        startedAtMs: 1000,
        reviewId: "ar-ok",
        targetItemId: "cmd-1",
        review: { status: "inProgress", riskLevel: null, userAuthorization: null, rationale: null },
        action: { type: "command", source: "shell", command: "ls", cwd: workDir },
      },
    });
    send({
      method: "item/autoApprovalReview/completed",
      params: {
        ...base,
        startedAtMs: 1000,
        completedAtMs: 1050,
        reviewId: "ar-ok",
        targetItemId: "cmd-1",
        decisionSource: "agent",
        review: { status: "approved", riskLevel: "low", userAuthorization: "high", rationale: "Safe read" },
        action: { type: "command", source: "shell", command: "ls", cwd: workDir },
      },
    });

    // 3. Denied auto-approval review -> warning status.notice
    send({
      method: "item/autoApprovalReview/completed",
      params: {
        ...base,
        startedAtMs: 1100,
        completedAtMs: 1180,
        reviewId: "ar-deny",
        targetItemId: "cmd-2",
        decisionSource: "agent",
        review: { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "Destructive rm outside workspace" },
        action: { type: "command", source: "shell", command: "rm -rf /tmp/prod", cwd: workDir },
      },
    });

    // 4. Approved with critical risk -> warning status.notice
    send({
      method: "item/autoApprovalReview/completed",
      params: {
        ...base,
        startedAtMs: 1200,
        completedAtMs: 1250,
        reviewId: "ar-warn",
        targetItemId: null,
        decisionSource: "agent",
        review: { status: "approved", riskLevel: "critical", userAuthorization: "medium", rationale: "External network egress" },
        action: { type: "networkAccess", target: "https://api.example.com", host: "api.example.com", protocol: "https", port: 443 },
      },
    });

    // 5. guardianWarning -> warning status.notice
    send({ method: "guardianWarning", params: { threadId: rootId, message: "Review elevated file writes carefully" } });

    // 6. account/rateLimits/updated -> handled silently without errors or notices
    send({
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null } } },
    });

    // 7. exitedReviewMode -> emits text.done summary
    send({ method: "item/completed", params: { ...base, item: { type: "exitedReviewMode", id: "rev-exit-1", review: "No issues found." } } });

    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("check-review-and-guardian"));
    await events.waitFor("turn.done");

    const notices = events.of("status.notice");
    expect(notices).toEqual([
      {
        type: "status.notice",
        level: "info",
        title: "Review started",
        message: "Reviewing uncommitted changes",
      },
      {
        type: "status.notice",
        level: "warning",
        title: "Auto-approval denied",
        message: "rm -rf /tmp/prod (high risk): Destructive rm outside workspace",
      },
      {
        type: "status.notice",
        level: "warning",
        title: "Auto-approval warning",
        message: "Network access (https://api.example.com) (critical risk): External network egress",
      },
      {
        type: "status.notice",
        level: "warning",
        title: "Guardian warning",
        message: "Review elevated file writes carefully",
      },
    ]);
    expect(events.of("text.done")).toContainEqual({
      type: "text.done",
      key: "rev-exit-1",
      text: "No issues found.",
    });
  });

  it("guards skills/extraRoots/set on fallback/error, omits auto/empty effort & spurious serviceTier:default, and normalizes prefixed gpt-6.1-terra models", async () => {
    // 1. Unit checks for codexWireEffort and resolveCodexSelection
    expect(codexWireEffort("auto")).toBeNull();
    expect(codexWireEffort("default")).toBeNull();
    expect(codexWireEffort("")).toBeNull();
    expect(codexWireEffort("   ")).toBeNull();
    expect(codexWireEffort("off")).toBe("none");
    expect(codexWireEffort("low")).toBe("low");
    expect(codexWireEffort("high-fast")).toBe("high");
    expect(codexWireEffort("on")).toBe("medium");
    expect(codexWireEffort("max")).toBe("xhigh");
    expect(codexWireEffort("ultra")).toBe("xhigh");

    const nativeCatalog = [
      {
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
        isDefault: true,
      },
    ];
    expect(resolveCodexSelection({ model: "codex/gpt-6.1-terra", effort: "low" }, nativeCatalog)).toEqual({
      model: "gpt-6.1-terra",
      effort: "low",
    });
    expect(resolveCodexSelection({ model: "magpie/codex/gpt-6.1-terra", effort: "auto" }, nativeCatalog)).toEqual({
      model: "gpt-6.1-terra",
      effort: null,
    });
    expect(resolveCodexSelection({ model: "GPT-6.1-TERRA", effort: "max" }, nativeCatalog)).toEqual({
      model: "gpt-6.1-terra",
      effort: "xhigh",
    });
    // Prefix expansion when Codex catalog advertises prefixed ID
    expect(
      resolveCodexSelection({ model: "gpt-6.1-terra", effort: "low" }, [
        { id: "codex/gpt-6.1-terra", label: "Terra", efforts: ["low", "high"], defaultEffort: "low", isDefault: true },
      ]),
    ).toEqual({ model: "codex/gpt-6.1-terra", effort: "low" });

    // 2. End-to-end fake Codex server testing extraRoots fallback/catch, auto effort, serviceTier transitions, and model normalization
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-fault-tolerant-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-ft.mjs");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
let turnN = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
  if (f.method === "initialize") {
    if (process.env.REJECT_EXPERIMENTAL === "1" && f.params?.capabilities?.experimentalApi === true) {
      send({ id: f.id, error: { code: -32602, message: "unsupported capability: experimentalApi" } });
      return;
    }
    send({ id: f.id, result: { userAgent: "fake/0.177.4" } });
  } else if (f.method === "skills/extraRoots/set") {
    if (process.env.REJECT_EXTRA_ROOTS === "1") {
      send({ id: f.id, error: { code: -32601, message: "Method not found: skills/extraRoots/set" } });
      return;
    }
    send({ id: f.id, result: {} });
  } else if (f.method === "model/list") {
    send({
      id: f.id,
      result: {
        data: [
          {
            id: "gpt-6.1-terra",
            model: "gpt-6.1-terra",
            displayName: "GPT-6.1 Terra",
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
              { reasoningEffort: "xhigh" },
            ],
          },
        ],
        nextCursor: null,
      },
    });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: "thread-ft-1" } } });
  } else if (f.method === "turn/start") {
    const tid = "turn-" + (++turnN);
    send({ id: f.id, result: { turn: { id: tid, status: "inProgress" } } });
    send({ method: "turn/completed", params: { threadId: "thread-ft-1", turn: { id: tid, status: "completed", error: null } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);
    const libDir = join(dir, "lib");
    mkdirSync(libDir, { recursive: true });
    const libraryWithSkills: LibraryLaunch = {
      directory: libDir,
      guidanceScenario: "default",
      instructions: "",
      skills: [{ kind: "skill", name: "demo-skill", description: "Demo", text: "# Demo" }],
      hooks: [],
      servers: [],
    };
    const readFrames = () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });

    // 2a. When experimentalApi falls back to false, skills/extraRoots/set is skipped entirely.
    const fallbackAdapter = createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex, REJECT_EXPERIMENTAL: "1" },
    });
    const s1 = await fallbackAdapter.start(
      startOptions(dir, {
        model: "codex/gpt-6.1-terra",
        effort: "auto",
        fast: false,
        library: libraryWithSkills,
      }),
    );
    sessions.push(s1);
    const ev1 = new EventLog(s1);
    await s1.send(text("ping"));
    await ev1.waitFor("turn.done");
    const frames1 = readFrames();
    expect(frames1.some((f) => f.method === "skills/extraRoots/set")).toBe(false);
    const start1 = frames1.find((f) => f.method === "thread/start")?.params as Record<string, unknown>;
    expect(start1.model).toBe("gpt-6.1-terra");
    expect(start1.serviceTier).toBeUndefined();
    expect((start1.config as Record<string, unknown> | undefined)?.model_reasoning_effort).toBeUndefined();
    const turn1 = frames1.find((f) => f.method === "turn/start")?.params as Record<string, unknown>;
    expect(turn1.model).toBe("gpt-6.1-terra");
    expect(turn1.effort).toBeUndefined();
    expect(turn1.serviceTier).toBeUndefined();
    await s1.close();

    // 2b. When skills/extraRoots/set fails with -32601 under experimentalApi: true, open() succeeds cleanly;
    //     and serviceTier emits "fast" -> "default" (once on transition) -> omitted on subsequent turns!
    writeFileSync(logFile, "");
    const normalAdapter = createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex, REJECT_EXTRA_ROOTS: "1" },
    });
    const s2 = await normalAdapter.start(
      startOptions(dir, {
        model: "magpie/codex/gpt-6.1-terra",
        effort: "low",
        fast: true,
        library: libraryWithSkills,
      }),
    );
    sessions.push(s2);
    const ev2 = new EventLog(s2);
    await s2.send(text("turn-fast"));
    await ev2.waitFor("turn.done");
    expect(
      await s2.configureModel?.(
        { model: "codex/gpt-6.1-terra", effort: "low", fast: false },
        { model: "magpie/codex/gpt-6.1-terra", effort: "low", fast: true },
      ),
    ).toBe(true);
    await s2.send(text("turn-back-to-default"));
    await EventLog.until(() => ev2.of("turn.done").length === 2);
    await s2.send(text("turn-steady-non-fast"));
    await EventLog.until(() => ev2.of("turn.done").length === 3);

    const frames2 = readFrames();
    expect(frames2.filter((f) => f.method === "skills/extraRoots/set")).toHaveLength(1);
    const turns2 = frames2.filter((f) => f.method === "turn/start").map((f) => f.params as Record<string, unknown>);
    expect(turns2[0]).toMatchObject({ model: "gpt-6.1-terra", effort: "low", serviceTier: "fast" });
    expect(turns2[1]).toMatchObject({ model: "gpt-6.1-terra", effort: "low", serviceTier: "default" });
    expect(turns2[2]).toMatchObject({ model: "gpt-6.1-terra", effort: "low" });
    expect(turns2[2]?.serviceTier).toBeUndefined();
  });
});
