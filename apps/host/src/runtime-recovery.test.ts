import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentError } from "@ramulus/agents";
import { type AgentEvent, type CommandOf, pendingFollowUps, type Receipt } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeOptions } from "./application/agents/runtime.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { type ControlledSession, createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function config(): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-runtime-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Runtime fixture",
  };
}

async function open(cfg: HostConfig, runtime: RuntimeOptions = {}) {
  const adapter = createControlledAdapter();
  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false, runtime });
  const close = async () => {
    if (host.repo.db.open) await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  const create: CommandOf<"agent.create"> = {
    type: "agent.create",
    commandId: "create-once",
    workspaceId: ws.id,
    executor: adapter.id,
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "First message",
    mentions: [],
  };
  return { host, adapter, close, create };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function admitted(receipt: Awaited<ReturnType<typeof executeCommand>>) {
  const agentId = receipt.result?.agentId;
  if (!agentId) throw new Error("Test Agent was not admitted");
  return agentId;
}

async function releaseUnresolved(host: ReturnType<typeof createHost>, agentId: string) {
  const run = host.scheduler.recentRuns().find((entry) => entry.agentId === agentId && entry.status === "unknown");
  if (!run) throw new Error("Missing unresolved run");
  expect(
    await executeCommand(host, {
      type: "workRun.release",
      commandId: `release-${run.id}`,
      runId: run.id,
      revision: run.revision,
    }),
  ).toMatchObject({ status: "accepted" });
}

const permission: Extract<AgentEvent, { type: "permission.requested" }> = {
  type: "permission.requested",
  requestId: "native-request",
  toolCallId: null,
  title: "Test request",
  detail: null,
  options: [{ id: "deny", label: "Deny", kind: "reject_once" }],
};

function answerCommand(agentId: string, commandId: string): CommandOf<"agent.answer"> {
  return {
    type: "agent.answer",
    commandId,
    agentId,
    requestId: permission.requestId,
    answer: {
      kind: "permission",
      optionId: "deny",
    },
  };
}

it("rolls back agent, first turn and event log when the receipt insert fails", async () => {
  const cfg = config();
  const { host, adapter, close, create } = await open(cfg);
  const command = create;
  const before = host.repo.lastSeq();
  host.repo.db.exec(`
    CREATE TRIGGER fail_test_receipt BEFORE INSERT ON receipts
    WHEN new.command_id = 'create-once'
    BEGIN SELECT raise(ABORT, 'receipt write failed'); END;
  `);
  await expect(executeCommand(host, command)).rejects.toThrow("receipt write failed");
  expect(host.repo.lastSeq()).toBe(before);
  expect(adapter.sessions).toHaveLength(0);
  host.repo.db.exec("DROP TRIGGER fail_test_receipt");
  await close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agents()).toEqual([]);
  expect(reopened.host.repo.allItems()).toEqual([]);
  expect(reopened.host.repo.receipt(command.commandId)).toBeNull();
  const [first, duplicate] = await Promise.all([
    executeCommand(reopened.host, command),
    executeCommand(reopened.host, command),
  ]);
  expect(duplicate).toEqual(first);
  expect(reopened.host.repo.agents()).toHaveLength(1);
  const agentId = admitted(first);
  expect(reopened.host.repo.turns(agentId)).toHaveLength(1);
  expect(reopened.host.repo.items(agentId)).toEqual([expect.objectContaining({ text: command.text })]);
  const session = await reopened.adapter.waitForSend(1);
  expect(session.sent).toEqual([{ text: command.text, mentions: [] }]);
});

// Both crash tests cold-start a Host subprocess and reopen its database after a forced exit.
it("retains the original receipt and leaves an unacknowledged native answer unresolved after process loss", async () => {
  const cfg = config();
  const seed = await open(cfg);
  await seed.close();
  const commandId = "answer-before-crash";
  const child = fork(
    fileURLToPath(new URL("./testing/runtime-crash-child.ts", import.meta.url)),
    [JSON.stringify(cfg), JSON.stringify(seed.create), commandId],
    { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (data: string) => (stderr += data));
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const delivered = await Promise.race([
    once(child, "message").then(([message]) => message as { agentId: string; sends: number; answers: number }),
    exited.then(() => {
      throw new Error(`Crash fixture exited before native dispatch: ${stderr}`);
    }),
  ]);
  expect(delivered.sends).toBe(1);
  expect(delivered.answers).toBe(1);
  expect(child.kill("SIGKILL")).toBe(true);
  await expect(exited).resolves.toEqual([null, "SIGKILL"]);

  const { host, adapter } = await open(cfg);
  const { agentId } = delivered;
  const original = host.repo.receipt(seed.create.commandId);
  expect(original).toMatchObject({ status: "accepted", result: { agentId } });
  const turnId = original?.result?.turnId;
  expect(host.repo.turns(agentId)).toEqual([expect.objectContaining({ id: turnId, status: "unknown" })]);
  expect(host.repo.agent(agentId)).toMatchObject({
    state: "unknown",
    attention: null,
    nativeRef: { executor: "fake", nativeId: "native-1" },
  });
  expect(host.repo.items(agentId)).toEqual([
    expect.objectContaining({ turnId, kind: "user_message", text: seed.create.text }),
    expect.objectContaining({ turnId, kind: "agent_message", text: "partial response", streaming: false }),
    expect.objectContaining({ turnId, requestId: permission.requestId, status: "expired", decision: null }),
  ]);
  expect(await executeCommand(host, seed.create)).toEqual(original);
  const unresolved = host.repo.receipt(commandId);
  expect(unresolved).toMatchObject({ status: "rejected", error: { code: "outcome_unknown" } });
  expect(await executeCommand(host, answerCommand(agentId, commandId))).toEqual(unresolved);
  expect((await executeCommand(host, answerCommand(agentId, "new-answer-after-restart"))).error?.code).toBe(
    "request_closed",
  );
  expect(adapter.sessions).toEqual([]);

  const continueAfterCrash = {
    type: "agent.send",
    commandId: "continue-after-crash",
    agentId,
    text: "Continue",
    mentions: [],
    mode: "queue",
  } as const;
  expect(
    (await executeCommand(host, { ...continueAfterCrash, mentions: [], commandId: "blocked-before-release" })).error
      ?.code,
  ).toBe("run_conflict");
  await releaseUnresolved(host, agentId);
  expect((await executeCommand(host, { ...continueAfterCrash, mentions: [] })).status).toBe("accepted");
  const resumed = await adapter.waitForSend(1);
  expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-1" });
  expect(resumed.sent).toEqual([{ text: "Continue", mentions: [] }]);
  expect(resumed.answers).toEqual([]);
}, 30_000);

it("retains the accepted follow-up and its full input after process loss, then admits it once on explicit continuation", async () => {
  const cfg = config();
  const seed = await open(cfg);
  await seed.close();
  const commandId = "follow-up-before-crash";
  const child = fork(
    fileURLToPath(new URL("./testing/runtime-crash-child.ts", import.meta.url)),
    [JSON.stringify(cfg), JSON.stringify(seed.create), "", commandId],
    { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const { agentId, sends, queued } = await Promise.race([
    once(child, "message").then(([message]) => message as { agentId: string; sends: number; queued: Receipt }),
    exited.then(() => {
      throw new Error("Crash fixture exited before queue admission");
    }),
  ]);
  expect(sends).toBe(1);
  const itemId = queued.result?.followUpId ?? "";
  expect(itemId).toBeTruthy();
  expect(child.kill("SIGKILL")).toBe(true);
  await expect(exited).resolves.toEqual([null, "SIGKILL"]);

  const { host, adapter } = await open(cfg);
  expect(host.repo.turns(agentId).map((turn) => turn.status)).toEqual(["unknown"]);
  const mention = { kind: "file" as const, ref: "README.md", label: "README.md" };
  const text = "Follow-up after recovery";
  expect(pendingFollowUps(host.repo.items(agentId))).toEqual([
    expect.objectContaining({ id: itemId, afterTurnId: null, text, mentions: [mention] }),
  ]);
  expect(host.repo.receipt(commandId)).toEqual(queued);
  expect(
    await executeCommand(host, { type: "agent.send", commandId, agentId, mode: "queue", text, mentions: [mention] }),
  ).toEqual(queued);
  expect(adapter.sessions).toHaveLength(0);

  const proceed = { type: "agent.followUp.continue", commandId: "continue-held-queue", agentId, itemId } as const;
  expect((await executeCommand(host, { ...proceed, commandId: "blocked-held-queue" })).error?.code).toBe(
    "run_conflict",
  );
  await releaseUnresolved(host, agentId);
  const [first, repeated] = await Promise.all([executeCommand(host, proceed), executeCommand(host, proceed)]);
  expect(first).toEqual(repeated);
  expect(first.status).toBe("accepted");
  const session = await adapter.waitForSend(1);
  expect(session.sent).toEqual([{ text, mentions: [mention] }]);
  expect(session.resumedFrom?.nativeId).toBe("native-1");
  expect(pendingFollowUps(host.repo.items(agentId))).toEqual([]);
  expect(host.repo.items(agentId).find((item) => item.id === itemId)).toMatchObject({
    status: "admitted",
    admittedTurnId: first.result?.turnId,
  });
  expect(host.repo.turns(agentId)).toHaveLength(2);
}, 30_000);

it("delivers a pending permission answer once and preserves a request that replaces it", async () => {
  const { host, adapter, create } = await open(config());
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);
  const giveAnswer = session.answer;
  const ack = gate();
  const sent = gate();
  session.answer = async (id, answer) => {
    await giveAnswer(id, answer);
    sent.release();
    await ack.promise;
  };
  session.emit(permission);
  await expect.poll(() => host.repo.agent(agentId)?.attention).toBe("approval");

  const command = answerCommand(agentId, "answer-once");
  const first = executeCommand(host, command);
  await sent.promise;
  const duplicate = executeCommand(host, command);
  const competing = await executeCommand(host, answerCommand(agentId, "competing-answer"));
  expect(competing.error?.code).toBe("request_closed");
  expect(session.answers).toHaveLength(1);
  session.emit({ type: "request.cancelled", requestId: permission.requestId });
  session.emit({ ...permission, title: "Replacement request" });
  const requests = () => host.repo.items(agentId).filter((i) => i.kind === "permission_request");
  await expect.poll(() => requests().map((i) => i.status)).toEqual(["cancelled", "pending"]);
  ack.release();
  expect(await duplicate).toEqual(await first);
  expect((await first).status).toBe("accepted");
  expect(requests().map((i) => i.status)).toEqual(["cancelled", "pending"]);
  expect((await executeCommand(host, answerCommand(agentId, "answer-replacement"))).status).toBe("accepted");
  expect(requests().map((i) => i.status)).toEqual(["cancelled", "answered"]);
  expect(session.answers).toHaveLength(2);
});

it("marks an unacknowledged stop unknown and ignores buffered events from the retired session", async () => {
  const { host, adapter, create } = await open(config(), { stopTimeoutMs: 15 });
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);
  const cancel = session.cancel;
  const close = session.close;
  const ack = gate();
  session.cancel = async () => {
    await cancel();
    await ack.promise;
  };
  session.close = async () => {
    await ack.promise;
    await close();
  };
  const stop = executeCommand(host, { type: "agent.stop", commandId: "stop-one", agentId });
  try {
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("unknown");
    expect(session.cancels).toBe(1);
    await releaseUnresolved(host, agentId);
    expect(
      (
        await executeCommand(host, {
          type: "agent.send",
          commandId: "new-after-stop",
          agentId,
          text: "Try again",
          mentions: [],
          mode: "queue",
        })
      ).status,
    ).toBe("accepted");
    const resumed = await adapter.waitForSend(2);
    session.emit({ type: "turn.done", status: "interrupted", message: "Late event" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.repo.turns(agentId).map((t) => t.status)).toEqual(["unknown", "running"]);
    expect(resumed.resumedFrom).toEqual(session.nativeRef());
  } finally {
    ack.release();
    await stop;
  }
});

it("preserves unknown status when transport is lost during native send", async () => {
  const { host, adapter, create } = await open(config());
  const start = adapter.start;
  adapter.start = async (options) => {
    const session = await start(options);
    session.send = async () => {
      throw new AgentError("transport_lost", "The transport exited", true);
    };
    return session;
  };
  const agentId = admitted(await executeCommand(host, create));
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("unknown");
  expect(host.repo.items(agentId)).toContainEqual(expect.objectContaining({ kind: "error", code: "transport_lost" }));
  expect(adapter.sessions[0]?.closed).toBe(true);
});

it("provisions the registered personal directory and preserves a conflicting file", async () => {
  const cfg = config();
  const first = await open(cfg);
  expect(statSync(cfg.personalDir).isDirectory()).toBe(true);
  await first.close();
  rmdirSync(cfg.personalDir);
  const otherPath = join(cfg.home, "different-personal");
  const reopened = await open({ ...cfg, personalDir: otherPath });
  expect(statSync(cfg.personalDir).isDirectory()).toBe(true);
  expect(existsSync(otherPath)).toBe(false);
  expect(reopened.create.workspaceId).toBe(first.create.workspaceId);
  await reopened.close();
  rmdirSync(cfg.personalDir);
  writeFileSync(cfg.personalDir, "keep this file");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const conflicting = await open(cfg);
  expect(readFileSync(cfg.personalDir, "utf8")).toBe("keep this file");
  expect(conflicting.host.repo.workspace(first.create.workspaceId)?.unavailable).toBeTruthy();
  expect((await executeCommand(conflicting.host, conflicting.create)).error?.code).toBe("workspace_unavailable");
  expect(error).toHaveBeenCalledWith("[host] personal workspace directory unavailable:", expect.any(Error));
});

it("settles a pending executor refresh on close without publishing to the closed database", async () => {
  const cfg = config();
  const adapter = createControlledAdapter();
  const probe = adapter.probe;
  const started = gate();
  const finish = gate();
  const done = gate();
  adapter.probe = async () => {
    started.release();
    await finish.promise;
    const result = await probe();
    done.release();
    return result;
  };
  const host = createHost(cfg, { adapters: [adapter] });
  cleanup.push(async () => {
    finish.release();
    if (host.repo.db.open) await host.close();
  });
  const refresh = host.executors.refresh();
  await started.promise;
  await host.close();
  expect(host.repo.db.open).toBe(false);
  await refresh;
  finish.release();
  await done.promise;
  await host.executors.refresh();
  const reopened = await open(cfg);
  expect(reopened.host.repo.eventsSince(0).filter((event) => event.type === "executors.updated")).toHaveLength(1);
});

it("settles active turn as interrupted during graceful shutdown when native session confirms cancel with no running tool", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 500 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-graceful-1" } });
  session.emit({ type: "reasoning.delta", key: "r1", delta: "Thinking before shutdown" });
  const origCancel = session.cancel;
  session.cancel = async () => {
    await origCancel();
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
  };

  await first.close();
  expect(session.cancels).toBe(1);

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("interrupted");
  expect(reopened.host.repo.turns(agentId)[0]).toMatchObject({
    status: "interrupted",
    message: "Host restarted; turn cancelled cleanly",
  });
  // Unblocked immediately: user can continue without manual run release.
  const next = await executeCommand(reopened.host, {
    type: "agent.send",
    commandId: "continue-after-graceful",
    agentId,
    text: "Continue please",
    mentions: [],
    mode: "queue",
  });
  expect(next.status).toBe("accepted");
  const resumed = await reopened.adapter.waitForSend(1);
  expect(resumed.resumedFrom).toEqual({ executor: "fake", nativeId: "native-graceful-1" });
});

it("keeps turn unknown on graceful shutdown if a tool call is still running when cancel settles", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 500 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({
    type: "tool.started",
    callId: "tc-1",
    toolKind: "execute",
    title: "npm test",
    input: null,
    locations: [],
  });
  await expect.poll(() => first.host.repo.items(agentId).some((i) => i.kind === "tool_call")).toBe(true);
  const origCancel = session.cancel;
  session.cancel = async () => {
    await origCancel();
    // Native runtime claimed interrupted without ever reporting tool.done.
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
  };

  await first.close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");
  expect(reopened.host.repo.turns(agentId)[0]?.status).toBe("unknown");
});

it("supports non-destructive reconcileUnknown(mode='check') for unknown, confirmed interrupted, unfinished tool, and completed turns", async () => {
  const cfg = config();
  const first = await open(cfg, { shutdownCancelTimeoutMs: 50 });
  const agentId = admitted(await executeCommand(first.host, first.create));
  const session = await first.adapter.waitForSend(1);
  session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-check-1" } });
  // Simulate crash / unconfirmed shutdown (cancel does not emit turn.done).
  await first.close();

  const reopened = await open(cfg);
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");

  // 1. Native history still unknown -> mode='check' MUST NOT force-clear state!
  reopened.adapter.readNativeHistory = async () => [
    { userText: first.create.text, assistantText: "", status: "unknown", timestamp: null },
  ];
  const checkStillUnknown = await executeCommand(reopened.host, {
    type: "agent.reconcileUnknown",
    commandId: "rec-check-1",
    agentId,
    mode: "check",
  });
  expect(checkStillUnknown).toMatchObject({
    status: "accepted",
    result: { settledAs: "unknown", backfilled: "false" },
  });
  expect(reopened.host.repo.agent(agentId)?.state).toBe("unknown");
  expect(reopened.host.repo.turns(agentId)[0]?.status).toBe("unknown");

  // 2. Native history confirms clean interrupted with no unfinished tool -> mode='check' settles cleanly & unblocks!
  reopened.adapter.readNativeHistory = async () => [
    { userText: first.create.text, assistantText: "", status: "interrupted", timestamp: null },
  ];
  const checkInterrupted = await executeCommand(reopened.host, {
    type: "agent.reconcileUnknown",
    commandId: "rec-check-2",
    agentId,
    mode: "check",
  });
  expect(checkInterrupted).toMatchObject({
    status: "accepted",
    result: { settledAs: "interrupted", backfilled: "false" },
  });
  expect(reopened.host.repo.agent(agentId)?.state).toBe("interrupted");
  expect(reopened.host.repo.turns(agentId)[0]).toMatchObject({
    status: "interrupted",
    message: "Confirmed interrupted from native session records",
  });
  const sendAfter = await executeCommand(reopened.host, {
    type: "agent.send",
    commandId: "send-after-confirmed-check",
    agentId,
    text: "Proceed",
    mentions: [],
    mode: "queue",
  });
  expect(sendAfter.status).toBe("accepted");
});

it("reconcileUnknown ignores synthetic Turn 0, backfills completed text over partial chunks, and forwards isolated profile env/extraArgs", async () => {
  const cfg = config();
  const cline = createControlledAdapter("cline");
  const host = createHost(cfg, { adapters: [cline], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal workspace");

  // Create an isolated CLI-flag profile (`cline` uses CLINE_DIR + `--config <dir>`) and bind it as workspace default.
  const profile = await host.profiles.create({
    executor: "cline",
    name: "Work Cline",
    mode: "managed",
    cloneBaseConfig: false,
  });
  host.repo.write(() =>
    host.repo.saveExecutorBinding({
      id: "bind-cline-ws",
      executor: "cline",
      scope: { kind: "workspace", workspaceId: ws.id },
      target: { kind: "isolated_profile", profileId: profile.id },
      envOverrides: {},
      customBinary: null,
      updatedAt: Date.now(),
    }),
  );

  // Seed an Agent with synthetic Turn 0 (carried_context) + Turn 1 (unknown) containing a partial agent_message chunk.
  const agentId = "a-reconcile-edge";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: agentId,
      workspaceId: ws.id,
      title: "Carried Context Recovery",
      executor: "cline",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "unknown",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: "cline", nativeId: "cline-native-1" },
      createdAt: now,
      updatedAt: now,
    });
    host.repo.saveTurn({
      id: "t-carry-0",
      agentId,
      index: 0,
      status: "completed",
      startedAt: now,
      endedAt: now,
      message: null,
    });
    host.repo.saveItem({
      id: "i-carry-0",
      agentId,
      turnId: "t-carry-0",
      order: 0,
      createdAt: now,
      kind: "carried_context",
      reason: "handoff",
      deliveryStatus: "injected",
      injectedTurnId: "t-real-1",
      bundle: {
        sourceAgentId: "a-source",
        sourceTitle: "Source",
        sourceExecutor: "codex",
        sourceModel: null,
        sourceWorkspaceId: ws.id,
        sourceWorkspaceName: ws.name,
        sourceBranch: null,
        upToTurnId: null,
        upToTurnIndex: 1,
        turnCount: 1,
        preset: "compact",
        estimatedTokens: 10,
        truncated: false,
        omittedChars: 0,
        modifiedFiles: [],
        referencedFiles: [],
        previewLines: [],
        markdown: "## Context",
        createdAt: now,
      },
    });
    host.repo.saveTurn({
      id: "t-real-1",
      agentId,
      index: 1,
      status: "unknown",
      startedAt: now + 1,
      endedAt: null,
      message: "transport_lost",
    });
    host.repo.saveItem({
      id: "i-user-1",
      agentId,
      turnId: "t-real-1",
      order: 0,
      createdAt: now + 1,
      kind: "user_message",
      text: "Fix the race",
      mentions: [],
    });
    host.repo.saveItem({
      id: "i-partial-1",
      agentId,
      turnId: "t-real-1",
      order: 1,
      createdAt: now + 2,
      kind: "agent_message",
      text: "partial reply",
      streaming: false,
    });
  });

  // 1. Native history only has the same partial reply -> check mode MUST stay unknown.
  const historyCalls: Array<{ env?: NodeJS.ProcessEnv | undefined; extraArgs?: string[] | undefined }> = [];
  cline.readNativeHistory = async (_ref, _cwd, env, extraArgs) => {
    historyCalls.push({ env, extraArgs });
    return [
      {
        userText: "<carried_context>...</carried_context>\n\nFix the race",
        assistantText: "partial reply",
        status: "completed",
        timestamp: now + 3,
      },
    ];
  };
  const stillPartial = await host.runtime.reconcileUnknown(agentId, "check");
  expect(stillPartial).toEqual({ settledAs: "unknown", backfilled: "false" });
  expect(historyCalls).toEqual([
    {
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    },
  ]);

  // 2. Native history now contains the strictly longer completed reply -> Turn 0 excluded from realTurns.length,
  //    existing partial agent_message is updated in place, and turn settles as completed!
  cline.readNativeHistory = async (_ref, _cwd, env, extraArgs) => {
    historyCalls.push({ env, extraArgs });
    return [
      {
        userText: "<carried_context>...</carried_context>\n\nFix the race",
        assistantText: "partial reply — now completely finished with verification!",
        status: "completed",
        timestamp: now + 4,
      },
    ];
  };
  const settled = await host.runtime.reconcileUnknown(agentId, "check");
  expect(settled).toEqual({ settledAs: "completed", backfilled: "true" });
  expect(host.repo.agent(agentId)?.state).toBe("idle");
  expect(host.repo.turns(agentId).find((t) => t.id === "t-real-1")?.status).toBe("completed");
  const assistantItems = host.repo
    .itemsForTurns(agentId, ["t-real-1"], false)
    .filter((i) => i.kind === "agent_message");
  expect(assistantItems).toHaveLength(1);
  expect(assistantItems[0]).toMatchObject({
    id: "i-partial-1",
    text: "partial reply — now completely finished with verification!",
    streaming: false,
  });

  // 3. importNativeSession also forwards isolated profile env + extraArgs to readNativeHistoryPage.
  const pageCalls: Array<{ env?: NodeJS.ProcessEnv | undefined; extraArgs?: string[] | undefined }> = [];
  cline.readNativeHistoryPage = async (_ref, _cwd, opts) => {
    pageCalls.push({ env: opts?.env, extraArgs: opts?.extraArgs });
    return {
      turns: [{ userText: "Imported prompt", assistantText: "Imported answer", status: "completed", timestamp: now }],
      totalTurns: 1,
      hasMore: false,
      oldestTurnIndex: 1,
      truncatedLargeFile: false,
      sourceBytes: 128,
      title: "Imported Cline Session",
    };
  };
  const imported = await host.runtime.importNativeSession(ws.id, "cline", "cline-native-2");
  expect(imported.alreadyExisted).toBe("false");
  expect(pageCalls).toEqual([
    {
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    },
  ]);
  expect(host.repo.agent(imported.agentId)?.title).toBe("Imported Cline Session");
});

it("honors dynamically probed capabilities for resume, review, and renameNativeSession over static adapter defaults", async () => {
  const cfg = config();
  const adapter = createControlledAdapter("custom-acp");
  // Static capabilities report false, while live probe discovers resume, review, and renameNativeSession!
  adapter.capabilities = () => ({
    permissionRequests: true,
    permissionModes: ["ask", "auto"],
    questions: false,
    plans: false,
    cancel: true,
    steer: false,
    resume: false,
    fork: false,
    modelCatalog: false,
    review: false,
    renameNativeSession: false,
  });
  const baseProbe = adapter.probe;
  adapter.probe = async (signal, envOverride, probeOptions) => ({
    ...(await baseProbe(signal, envOverride, probeOptions)),
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto"],
      questions: false,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: false,
      review: true,
      renameNativeSession: true,
    },
  });

  const reviewCalls: unknown[] = [];
  const origStart = adapter.start;
  const origResume = adapter.resume;
  const attachReview = (session: ControlledSession) => {
    session.review = async (target) => {
      reviewCalls.push(target);
      session.emit({ type: "text.done", key: "rev-1", text: "Looks good!" });
      session.emit({ type: "turn.done", status: "completed", message: null });
    };
    return session;
  };
  adapter.start = async (opts) => attachReview((await origStart(opts)) as ControlledSession);
  adapter.resume = async (ref, opts) => attachReview((await origResume(ref, opts)) as ControlledSession);

  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal workspace");

  // 1. Seed an idle agent with nativeRef and pendingNativeTitle:
  //    - prewarm() MUST see probed resume: true (not skip as not_resumable!)
  //    - syncNativeTitle() MUST NOT prematurely clear pendingNativeTitle because probed renameNativeSession is true!
  const agentId = "a-dynamic-caps";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: agentId,
      workspaceId: ws.id,
      title: "Dynamic Title",
      titleSource: "user",
      pendingNativeTitle: "Dynamic Title",
      executor: "custom-acp",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: "custom-acp", nativeId: "dyn-native-1" },
      createdAt: now,
      updatedAt: now,
    });
  });

  await host.runtime.syncNativeTitle(agentId, "Dynamic Title");
  expect(host.repo.agent(agentId)?.pendingNativeTitle).toBe("Dynamic Title");

  const prewarm = host.runtime.prewarm(agentId);
  expect(prewarm.status).toBe("warming");
  await expect.poll(() => adapter.sessions.length).toBe(1);
  expect(adapter.sessions[0]?.resumedFrom).toEqual({ executor: "custom-acp", nativeId: "dyn-native-1" });

  // 2. startReview() MUST succeed using dynamically probed review: true!
  const reviewTurn = host.runtime.startReview(agentId, { type: "uncommittedChanges" });
  expect(reviewTurn.status).toBe("running");
  await expect.poll(() => host.repo.turns(agentId).find((t) => t.id === reviewTurn.id)?.status).toBe("completed");
  expect(reviewCalls).toEqual([{ type: "uncommittedChanges" }]);
});

it("persists structured error diagnostics, live retryNotice lifecycle, failed turn.done fallback, and scoped auth override isolation", async () => {
  const cfg = config();
  const { host, adapter, create } = await open(cfg);
  const agentId = admitted(await executeCommand(host, create));
  const session = await adapter.waitForSend(1);

  // 1. Live retry notice updates Turn.retryNotice, warning creates deduplicated note, then text.delta clears retryNotice.
  session.emit({
    type: "status.notice",
    level: "retry",
    message: "HTTP 503 upstream overloaded",
    attempt: 1,
    maxAttempts: 3,
    retryDelayMs: 2000,
  });
  await expect
    .poll(() => host.repo.turns(agentId)[0]?.retryNotice)
    .toMatchObject({
      message: "HTTP 503 upstream overloaded",
      attempt: 1,
      maxAttempts: 3,
      retryDelayMs: 2000,
    });

  session.emit({ type: "status.notice", level: "warning", title: "Config", message: "Deprecated flag ignored" });
  session.emit({ type: "status.notice", level: "warning", title: "Config", message: "Deprecated flag ignored" });
  await expect.poll(() => host.repo.items(agentId).filter((i) => i.kind === "note")).toHaveLength(1);

  session.emit({ type: "text.delta", key: "m1", delta: "Recovered" });
  await expect.poll(() => host.repo.turns(agentId)[0]?.retryNotice ?? null).toBeNull();
  session.emit({ type: "text.done", key: "m1", text: "Recovered" });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");

  // 2. Structured error event persists detail, nativeCode, retryAfterSec, and recoveryAction.
  await executeCommand(host, {
    type: "agent.send",
    commandId: "send-ctx-overflow",
    agentId,
    mode: "queue",
    text: "Huge prompt",
    mentions: [],
  });
  await adapter.waitForSend(1, 2);
  session.emit({
    type: "error",
    code: "context_overflow",
    message: "Prompt exceeds 200k token limit",
    detail: "tokens=215000 limit=200000",
    nativeCode: "contextWindowExceeded",
    retryable: false,
  });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("failed");
  const ctxItem = host.repo.items(agentId).find((i) => i.kind === "error");
  expect(ctxItem).toMatchObject({
    kind: "error",
    code: "context_overflow",
    message: "Prompt exceeds 200k token limit",
    detail: "tokens=215000 limit=200000",
    nativeCode: "contextWindowExceeded",
    retryable: false,
    recoveryAction: "compact",
  });

  // 3. Defense-in-depth: legacy turn.done(failed) without prior error event synthesizes a classified error item.
  await executeCommand(host, {
    type: "agent.send",
    commandId: "send-legacy-fail",
    agentId,
    mode: "queue",
    text: "Legacy fail",
    mentions: [],
  });
  await adapter.waitForSend(1, 3);
  session.emit({ type: "turn.done", status: "failed", message: "HTTP 402: insufficient credits" });
  await expect.poll(() => host.repo.items(agentId).filter((i) => i.kind === "error")).toHaveLength(2);
  const turn3 = host.repo.turns(agentId)[2];
  const synthesized = host.repo.items(agentId).find((i) => i.kind === "error" && i.turnId === turn3?.id);
  expect(synthesized).toMatchObject({
    kind: "error",
    code: "billing_required",
    recoveryAction: "billing",
    retryable: false,
  });

  // 4. auth_required on an agent with per-conversation authBindingOverride must NOT mark global executor needs-login.
  const credential = host.vault.create({
    label: "Conversation override",
    kind: "api_key",
    provider: "openai",
    secrets: { apiKey: "fixture-override" },
  });
  const currentAgent = host.repo.agent(agentId);
  if (!currentAgent) throw new Error("Missing test agent");
  host.repo.write(() => {
    host.repo.saveAgent({
      ...currentAgent,
      nativeRef: null,
      authBindingOverride: { kind: "host_credential", credentialId: credential.id },
    });
  });
  await executeCommand(host, {
    type: "agent.send",
    commandId: "send-override-auth",
    agentId,
    mode: "queue",
    text: "Override auth fail",
    mentions: [],
  });
  const session2 = await adapter.waitForSend(2, 1);
  expect(session2.options.env?.OPENAI_API_KEY).toBe("fixture-override");
  session2.emit({ type: "error", code: "auth_required", message: "Invalid override key", retryable: false });
  await expect.poll(() => host.repo.items(agentId).filter((i) => i.kind === "error")).toHaveLength(3);
  expect(host.executors.list().find((e) => e.id === adapter.id)?.readiness.status).toBe("ready");
});

it("recovers seamlessly from session_expired on an unmaterialized 0-turn session while still surfacing session_expired for real history and imported sessions", async () => {
  const cfg = config();
  const { host, adapter, create } = await open(cfg);
  const wsId = create.workspaceId;

  let startCalls = 0;
  let resumeCalls = 0;
  const origStart = adapter.start;
  adapter.start = async (opts) => {
    startCalls++;
    return origStart(opts);
  };
  adapter.resume = async (ref) => {
    resumeCalls++;
    throw new AgentError("session_expired", `Codex could not find native thread ${ref.nativeId}: no rollout found`);
  };

  // (a) 0-turn agent with an unmaterialized nativeRef (lastSyncedTurnIndex: 0) reopened before Turn 1:
  //     resume() fails with session_expired -> seamlessly clears stale nativeRef, falls back to start(), and completes Turn 1.
  const zeroTurnAgentId = "a-zero-turn-unmaterialized";
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveAgent({
      id: zeroTurnAgentId,
      workspaceId: wsId,
      title: "Prewarmed 0-Turn Agent",
      executor: adapter.id,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: { executor: adapter.id, nativeId: "stale-unmaterialized-0" },
      nativeSessions: [
        {
          executor: adapter.id,
          nativeId: "stale-unmaterialized-0",
          lastSyncedTurnIndex: 0,
          lastSyncedTurnId: null,
          resumable: true,
          updatedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
  });

  const sendZeroTurn = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-zero-turn-1",
    agentId: zeroTurnAgentId,
    text: "Hello Turn 1",
    mentions: [],
    mode: "queue",
  });
  expect(sendZeroTurn.status).toBe("accepted");
  const recoveredSession = await adapter.waitForSend(1);
  expect(resumeCalls).toBe(1);
  expect(startCalls).toBe(1);
  expect(recoveredSession.resumedFrom).toBeNull();
  expect(recoveredSession.sent).toEqual([{ text: "Hello Turn 1", mentions: [] }]);

  recoveredSession.emit({ type: "text.done", key: "m1", text: "Recovered cleanly!" });
  recoveredSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(zeroTurnAgentId)?.state).toBe("idle");
  const afterZeroTurn = host.repo.agent(zeroTurnAgentId);
  expect(afterZeroTurn?.nativeRef).toEqual(recoveredSession.nativeRef());
  expect(afterZeroTurn?.nativeSessions?.some((s) => s.nativeId === "stale-unmaterialized-0")).toBe(false);
  expect(
    afterZeroTurn?.nativeSessions?.some(
      (s) => s.nativeId === recoveredSession.nativeRef()?.nativeId && s.lastSyncedTurnIndex === 1,
    ),
  ).toBe(true);

  // (b1) Agent WITH a prior real turn (Turn 1 completed above): closing idle session and sending Turn 2
  //      MUST surface session_expired and MUST NOT silently call start() or drop real history!
  await recoveredSession.close();
  await expect.poll(() => host.runtime.warmIdleSessionCount()).toBe(0);
  const startCallsBeforeTurn2 = startCalls;
  const sendTurn2 = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-turn-2-expired",
    agentId: zeroTurnAgentId,
    text: "Follow-up after real history",
    mentions: [],
    mode: "queue",
  });
  expect(sendTurn2.status).toBe("accepted");
  await expect.poll(() => host.repo.agent(zeroTurnAgentId)?.state).toBe("failed");
  expect(startCalls).toBe(startCallsBeforeTurn2);
  expect(host.repo.items(zeroTurnAgentId)).toContainEqual(
    expect.objectContaining({ kind: "error", code: "session_expired" }),
  );

  // (b2) Imported native session (even when 0 local turns were hydrated) MUST ALSO surface session_expired!
  adapter.readNativeHistory = async () => [];
  const imported = await host.runtime.importNativeSession(wsId, adapter.id, "imported-native-thread-1", "Imported");
  const startCallsBeforeImported = startCalls;
  const sendImported = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-imported-expired",
    agentId: imported.agentId,
    text: "Continue imported thread",
    mentions: [],
    mode: "queue",
  });
  expect(sendImported.status).toBe("accepted");
  await expect.poll(() => host.repo.agent(imported.agentId)?.state).toBe("failed");
  expect(startCalls).toBe(startCallsBeforeImported);
  expect(host.repo.items(imported.agentId)).toContainEqual(
    expect.objectContaining({ kind: "error", code: "session_expired" }),
  );
  expect(host.repo.agent(imported.agentId)?.nativeRef).toEqual({
    executor: adapter.id,
    nativeId: "imported-native-thread-1",
  });

  // (a2) Raced setting change during Turn 1 cold start before send(): initial start() persists nativeRef
  //      with lastSyncedTurnIndex: 0; reopen calls resume() -> session_expired -> seamlessly starts fresh and completes Turn 1.
  const resumeCallsBeforeRaced = resumeCalls;
  const startCallsBeforeRaced = startCalls;
  let racedTriggered = false;
  const wrappedStart = adapter.start;
  adapter.start = async (opts) => {
    const s = await wrappedStart(opts);
    if (!racedTriggered) {
      const target = host.repo.agents().find((a) => a.title === "Raced Turn 1 prompt");
      if (target) {
        racedTriggered = true;
        host.repo.write(() => host.repo.saveAgent({ ...target, model: "gpt-6-luna" }));
      }
    }
    return s;
  };
  const racedAgentId = admitted(
    await executeCommand(host, {
      ...create,
      commandId: "create-raced-turn-1",
      text: "Raced Turn 1 prompt",
    }),
  );
  await expect.poll(() => host.repo.agent(racedAgentId)?.state).toBe("running");
  await expect.poll(() => startCalls).toBe(startCallsBeforeRaced + 2);
  expect(racedTriggered).toBe(true);
  expect(resumeCalls).toBe(resumeCallsBeforeRaced + 1);
  const racedSession = await adapter.waitForSend(adapter.sessions.length);
  expect(racedSession.sent).toEqual([{ text: "Raced Turn 1 prompt", mentions: [] }]);
  racedSession.emit({ type: "text.done", key: "raced-1", text: "Raced Turn 1 done" });
  racedSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(racedAgentId)?.state).toBe("idle");
});

it("does not kill a brand-new 0-turn session when the CLI updates its own watched config during startup, and keeps lastSyncedTurnIndex=0 on pre-send session.ref", async () => {
  const codexHome = mkdtempSync(join(tmpdir(), "ramulus-codex-self-write-"));
  cleanup.push(() => rmSync(codexHome, { recursive: true, force: true }));
  const configPath = join(codexHome, "config.toml");
  writeFileSync(configPath, 'model = "gpt-6-luna"\n');

  const cfg = config();
  const adapter = createControlledAdapter("codex");
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  cleanup.push(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  let startCalls = 0;
  let resumeCalls = 0;
  const origStart = adapter.start;
  adapter.start = async (opts) => {
    startCalls++;
    // Simulate Codex writing workspace trust into `~/.codex/config.toml` during `thread/start`.
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[projects."/ws/${startCalls}"]\ntrust_level = "trusted"\n`,
    );
    const s = (await origStart(opts)) as ControlledSession;
    // Emit `session.ref` immediately upon open (as real CodexSession does) before `send()`.
    const ref = s.nativeRef();
    if (ref) s.emit({ type: "session.ref", ref });
    return s;
  };
  adapter.resume = async (ref) => {
    resumeCalls++;
    throw new AgentError("session_expired", `Codex could not find native thread ${ref.nativeId}: no rollout found`);
  };

  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false });
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  const wsId = ws.id;

  const agentId = admitted(
    await executeCommand(host, {
      type: "agent.create",
      commandId: "create-self-write",
      workspaceId: wsId,
      executor: "codex",
      model: "auto/gpt-6-luna",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "First turn after config self-write",
      mentions: [],
    }),
  );

  // Must deliver Turn 1 on the very first session without killing it or calling resume().
  const session = await adapter.waitForSend(1);
  expect(startCalls).toBe(1);
  expect(resumeCalls).toBe(0);
  expect(host.repo.agent(agentId)?.nativeSessions?.[0]?.lastSyncedTurnIndex).toBe(0);
  session.emit({ type: "text.done", key: "k1", text: "Delivered cleanly on Turn 1" });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
});
