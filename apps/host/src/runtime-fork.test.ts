import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  AgentFailure,
  type AgentSession,
  DEFAULT_LIBRARY_SETTINGS,
  type NativeRef,
  type PermissionMode,
  type StartOptions,
  type TurnInput,
} from "@ramulus/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { ToolOutputStore } from "./storage/tool-outputs.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function createForkableAdapter() {
  let sessionCount = 0;
  const starts: Array<{ kind: "start" | "resume" | "fork"; ref: NativeRef | null; permissionMode: PermissionMode }> =
    [];
  let failModeSwitch = false;

  const makeSession = (nativeId: string, opts: StartOptions): AgentSession => {
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const emit = (ev: AgentEvent) => {
      queue.push(ev);
      wake?.();
      wake = null;
    };
    return {
      executor: "codex",
      nativeRef: () => ({ executor: "codex", nativeId }),
      async send() {
        emit({ type: "text.done", key: "m1", text: `reply:${opts.permissionMode}` });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      async cancel() {},
      async answer() {},
      async setPermissionMode(mode) {
        if (failModeSwitch && mode === "full") return false;
        return true;
      },
      async *events() {
        while (!closed || queue.length > 0) {
          const next = queue.shift();
          if (next) yield next;
          else
            await new Promise<void>((r) => {
              wake = r;
            });
        }
      },
      async close() {
        closed = true;
        wake?.();
      },
    };
  };

  const adapter: AgentAdapter = {
    id: "codex",
    name: "Codex",
    protocol: "test",
    capabilities: () => ({
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: false,
      resume: true,
      fork: true,
      compact: false,
      review: false,
      attachments: { images: false, files: false },
      fastTier: false,
      nativeSessions: false,
      subagents: false,
      modelCatalog: false,
      effortOptions: false,
      mcp: false,
      hooks: false,
      slashCommands: false,
    }),
    async probe() {
      return {
        status: "ready",
        version: "1.0.0",
        binary: "/bin/codex",
        message: null,
        loginCommand: null,
        models: [],
      };
    },
    async start(opts) {
      const id = `thread-${++sessionCount}`;
      starts.push({ kind: "start", ref: null, permissionMode: opts.permissionMode });
      return makeSession(id, opts);
    },
    async resume(ref, opts) {
      starts.push({ kind: "resume", ref, permissionMode: opts.permissionMode });
      return makeSession(ref.nativeId, opts);
    },
    async fork(ref, opts) {
      const id = `fork-${++sessionCount}`;
      starts.push({ kind: "fork", ref, permissionMode: opts.permissionMode });
      return makeSession(id, opts);
    },
  };

  return {
    adapter,
    starts,
    setFailModeSwitch(v: boolean) {
      failModeSwitch = v;
    },
  };
}

describe("Native forkAgent history copy & permission-mode relaunch", () => {
  it("copies and sanitizes parent turns, items, and spilled tool outputs without double-counting turn_usage", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-fork-test-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    const { adapter } = createForkableAdapter();
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "fork-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const ws = host.repo.workspaces()[0];
    if (!ws) throw new Error("expected workspace");
    const now = Date.now();
    const srcId = "a-src";
    const bigOutput = "A".repeat(48 * 1024);
    host.repo.write(() => {
      host.repo.saveAgent({
        id: srcId,
        workspaceId: ws.id,
        title: "Workspace check",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "low",
        permissionMode: "auto",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: { executor: "codex", nativeId: "thread-parent" },
        createdAt: now,
        updatedAt: now,
      });
      host.repo.saveTurn({
        id: "t-1",
        agentId: srcId,
        index: 1,
        status: "completed",
        startedAt: now,
        endedAt: now + 1000,
        message: null,
        usage: {
          turnId: "t-1",
          agentId: srcId,
          executor: "codex",
          model: "gpt-6.2-sol",
          inputTokens: 1200,
          outputTokens: 80,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextWindow: 200000,
          costUsd: 0.01,
          updatedAt: now + 1000,
        },
      });
      host.repo.saveTurnUsage("t-1", srcId, {
        turnId: "t-1",
        agentId: srcId,
        executor: "codex",
        model: "gpt-6.2-sol",
        inputTokens: 1200,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextWindow: 200000,
        costUsd: 0.01,
        updatedAt: now + 1000,
      });
      host.repo.saveItem({
        id: "i-user-1",
        agentId: srcId,
        turnId: "t-1",
        order: 0,
        createdAt: now,
        kind: "user_message",
        text: "Run pwd",
        mentions: [],
      });
      host.repo.saveItem({
        id: "i-tool-1",
        agentId: srcId,
        turnId: "t-1",
        order: 1,
        createdAt: now + 10,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "pwd",
        input: { command: "pwd" },
        output: "preview",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
        outputTruncated: true,
        outputTotalBytes: bigOutput.length,
      });
      host.repo.saveItem({
        id: "i-follow-pending",
        agentId: srcId,
        turnId: "t-1",
        order: 2,
        createdAt: now + 20,
        kind: "follow_up",
        text: "pending follow up",
        mentions: [],
        position: 0,
        revision: 0,
        status: "pending",
        afterTurnId: "t-1",
        admittedTurnId: null,
      });
      host.repo.saveTurn({
        id: "t-2",
        agentId: srcId,
        index: 2,
        status: "running",
        startedAt: now + 2000,
        endedAt: null,
        message: null,
      });
      host.repo.saveItem({
        id: "i-msg-2",
        agentId: srcId,
        turnId: "t-2",
        order: 0,
        createdAt: now + 2010,
        kind: "agent_message",
        text: "streaming text",
        streaming: true,
      });
      host.repo.saveItem({
        id: "i-tool-2",
        agentId: srcId,
        turnId: "t-2",
        order: 1,
        createdAt: now + 2020,
        kind: "tool_call",
        callId: "c2",
        toolKind: "execute",
        title: "sleep",
        input: null,
        output: "",
        status: "running",
        exitCode: null,
        locations: [],
        diffs: [],
      });
      host.repo.saveItem({
        id: "i-perm-2",
        agentId: srcId,
        turnId: "t-2",
        order: 2,
        createdAt: now + 2030,
        kind: "permission_request",
        requestId: "r1",
        toolCallId: "c2",
        title: "Approve?",
        detail: null,
        options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
        status: "pending",
        decision: null,
        decidedAt: null,
      });
      host.repo.saveItem({
        id: "i-sub-2",
        agentId: srcId,
        turnId: "t-2",
        order: 3,
        createdAt: now + 2040,
        kind: "subagent",
        subagentId: "s1",
        parentToolCallId: null,
        title: "sub",
        status: "running",
        summary: null,
      });
    });
    const spillStore = new ToolOutputStore(dataDir);
    await spillStore.writeFullAsync(srcId, "i-tool-1", bigOutput);

    const { agentId: forkId } = await host.runtime.forkAgent(srcId);
    const forkedAgent = host.repo.agent(forkId);
    expect(forkedAgent?.forkOf).toBe(srcId);
    expect(forkedAgent?.nativeRef?.nativeId).toMatch(/^fork-/);

    const forkedTurns = host.repo.turns(forkId);
    expect(forkedTurns).toHaveLength(2);
    const [turn1, turn2] = forkedTurns;
    expect(turn1?.id).not.toBe("t-1");
    expect(turn1?.index).toBe(1);
    expect(turn1?.status).toBe("completed");
    expect(turn1?.usage).toMatchObject({
      turnId: turn1?.id,
      agentId: forkId,
      inputTokens: 1200,
      outputTokens: 80,
    });
    expect(turn2?.status).toBe("interrupted");
    expect(turn2?.endedAt).not.toBeNull();

    const forkedItems = host.repo.items(forkId);
    expect(forkedItems.some((i) => i.kind === "follow_up" && i.status === "pending")).toBe(false);
    const copiedTool1 = forkedItems.find((i) => i.kind === "tool_call" && i.callId === "c1");
    if (!copiedTool1) throw new Error("expected copiedTool1");
    expect(copiedTool1.id).not.toBe("i-tool-1");
    const spillPage = await spillStore.readPageAsync(forkId, copiedTool1.id, 0, 1024);
    expect(spillPage.totalBytes).toBe(bigOutput.length);
    expect(spillPage.text.startsWith("AAAA")).toBe(true);

    const copiedMsg2 = forkedItems.find((i) => i.kind === "agent_message");
    expect(copiedMsg2?.kind === "agent_message" && copiedMsg2.streaming).toBe(false);
    const copiedTool2 = forkedItems.find((i) => i.kind === "tool_call" && i.callId === "c2");
    expect(copiedTool2?.kind === "tool_call" && copiedTool2.status).toBe("failed");
    const copiedPerm = forkedItems.find((i) => i.kind === "permission_request");
    expect(copiedPerm?.kind === "permission_request" && copiedPerm.status).toBe("cancelled");
    const copiedSub = forkedItems.find((i) => i.kind === "subagent");
    expect(copiedSub?.kind === "subagent" && copiedSub.status).toBe("interrupted");

    // Billing table `turn_usage` must NOT be double-counted for copied historical turns (still exactly 1 row).
    const roDb = new Database(join(dataDir, "host.db"), { readonly: true });
    try {
      const row = roDb.prepare("SELECT count(*) AS cnt FROM turn_usage").get() as { cnt: number };
      expect(row.cnt).toBe(1);
    } finally {
      roDb.close();
    }

    const forkTurn3 = host.runtime.startTurn(forkId, { text: "Next question", mentions: [] });
    expect(forkTurn3.index).toBe(3);
    await new Promise((r) => setTimeout(r, 30));
  });

  it("relaunches/resumes the native session when setPermissionMode returns false", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-perm-relaunch-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    const { adapter, starts, setFailModeSwitch } = createForkableAdapter();
    setFailModeSwitch(true);
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "perm-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const ws = host.repo.workspaces()[0];
    if (!ws) throw new Error("expected workspace");
    const now = Date.now();
    const agentId = "a-perm";
    host.repo.write(() => {
      host.repo.saveAgent({
        id: agentId,
        workspaceId: ws.id,
        title: "Perm test",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: now,
        updatedAt: now,
      });
    });

    host.runtime.startTurn(agentId, { text: "turn 1", mentions: [] });
    await new Promise((r) => setTimeout(r, 40));
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ kind: "start", permissionMode: "auto" });

    await host.runtime.applyPermissionMode(agentId, "full");
    host.repo.write(() => {
      const a = host.repo.agent(agentId);
      if (a) host.repo.saveAgent({ ...a, permissionMode: "full" });
    });

    host.runtime.startTurn(agentId, { text: "turn 2", mentions: [] });
    await new Promise((r) => setTimeout(r, 40));
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ kind: "resume", permissionMode: "full" });
  });
});

interface RecordedForkCall {
  ref: NativeRef;
  fromNativeTurnId?: string;
  fromNativeEntryId?: string;
  fromTurnIndex?: number;
  targetSessionId?: string;
}

function makeTestAdapter(config: {
  id: string;
  name: string;
  caps: Partial<AgentCapabilities>;
  hasForkMethod?: boolean;
  duplicateForkId?: boolean;
  deferredEmitOnSend?: boolean;
  deferredReturnSameIdOnSend?: boolean;
  failForkWith?: () => AgentFailure | null;
  blockTurn?: () => boolean;
  emitAnchor?: (turnIndex: number) => { nativeTurnId?: string; nativeEntryId?: string } | null;
}) {
  let seq = 0;
  const sends: Array<{ nativeId: string | null; text: string }> = [];
  const forks: RecordedForkCall[] = [];
  const starts: string[] = [];
  const resumes: string[] = [];
  let releaseBlockedTurn: (() => void) | null = null;

  const baseCaps: AgentCapabilities = {
    permissionRequests: true,
    permissionModes: ["ask", "auto", "full"],
    questions: true,
    plans: true,
    cancel: true,
    steer: false,
    resume: true,
    fork: false,
    modelCatalog: false,
    ...config.caps,
  };

  const makeSession = (
    initialNativeId: string | null,
    deferredTargetId?: string | null,
    deferredSourceId?: string | null,
  ): AgentSession => {
    let currentRef: NativeRef | null = initialNativeId ? { executor: config.id, nativeId: initialNativeId } : null;
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let turnNum = 0;
    const emit = (ev: AgentEvent) => {
      queue.push(ev);
      wake?.();
      wake = null;
    };
    return {
      executor: config.id,
      nativeRef: () => currentRef,
      async send(input: TurnInput) {
        turnNum += 1;
        sends.push({ nativeId: currentRef?.nativeId ?? deferredTargetId ?? null, text: input.text });
        if (config.deferredEmitOnSend && !currentRef && deferredTargetId) {
          const promotedId =
            config.deferredReturnSameIdOnSend && deferredSourceId ? deferredSourceId : deferredTargetId;
          currentRef = { executor: config.id, nativeId: promotedId };
          emit({ type: "session.ref", ref: currentRef });
        }
        const anchor = config.emitAnchor?.(turnNum);
        if (anchor) {
          emit({ type: "turn.nativeAnchor", ...anchor });
        }
        if (config.blockTurn?.()) {
          await new Promise<void>((resolve) => {
            releaseBlockedTurn = () => {
              emit({ type: "text.done", key: `m-${turnNum}`, text: `done:${turnNum}` });
              emit({ type: "turn.done", status: "completed", message: null });
              resolve();
            };
          });
          return;
        }
        emit({ type: "text.done", key: `m-${turnNum}`, text: `reply:${turnNum}` });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      async cancel() {
        releaseBlockedTurn?.();
        releaseBlockedTurn = null;
      },
      async answer() {},
      async *events() {
        while (!closed || queue.length > 0) {
          const next = queue.shift();
          if (next) yield next;
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
        }
      },
      async close() {
        closed = true;
        wake?.();
      },
    };
  };

  const adapter: AgentAdapter = {
    id: config.id,
    name: config.name,
    protocol: "test",
    capabilities: () => baseCaps,
    async probe() {
      return {
        status: "ready",
        version: "1.0.0",
        binary: `/bin/${config.id}`,
        message: null,
        loginCommand: null,
        models: [],
        capabilities: baseCaps,
      };
    },
    async start() {
      const id = `${config.id}-s-${++seq}`;
      starts.push(id);
      return makeSession(id);
    },
    async resume(ref) {
      resumes.push(ref.nativeId);
      return makeSession(ref.nativeId);
    },
    ...(config.hasForkMethod !== false
      ? {
          async fork(
            ref: NativeRef,
            opts: StartOptions & {
              fromNativeTurnId?: string;
              fromNativeEntryId?: string;
              fromTurnIndex?: number;
              targetSessionId?: string;
            },
          ) {
            forks.push({
              ref,
              ...(opts.fromNativeTurnId !== undefined ? { fromNativeTurnId: opts.fromNativeTurnId } : {}),
              ...(opts.fromNativeEntryId !== undefined ? { fromNativeEntryId: opts.fromNativeEntryId } : {}),
              ...(opts.fromTurnIndex !== undefined ? { fromTurnIndex: opts.fromTurnIndex } : {}),
              ...(opts.targetSessionId !== undefined ? { targetSessionId: opts.targetSessionId } : {}),
            });
            const err = config.failForkWith?.();
            if (err) throw err;
            if (config.deferredEmitOnSend) {
              // Mirrors Claude Code: open() returns nativeRef() === null until first turn emits system:init session.ref
              return makeSession(null, opts.targetSessionId ?? `${config.id}-deferred-${++seq}`, ref.nativeId);
            }
            const nextId = config.duplicateForkId ? ref.nativeId : `${config.id}-fork-${++seq}`;
            return makeSession(nextId);
          },
        }
      : {}),
  };

  return {
    adapter,
    sends,
    forks,
    starts,
    resumes,
    releaseBlocked() {
      releaseBlockedTurn?.();
      releaseBlockedTurn = null;
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timed out");
}

async function setupHost(adapters: AgentAdapter[], existingRoot?: string) {
  const root = existingRoot ?? mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-unified-fork-"));
  const home = join(root, "home");
  const dataDir = join(home, "host");
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "fork-unified-host",
      dataDir,
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters, probeOnStart: false },
  );
  await host.executors.refresh();
  return { root, host };
}

describe("Unified Conversation Fork, Deferred Materialization & Context Carry", () => {
  it("executes native_head and native_turn for Codex, Pi (off-by-one next entryId), and Built-in (fromTurnIndex)", async () => {
    const codex = makeTestAdapter({
      id: "codex",
      name: "Codex",
      caps: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
      emitAnchor: (n) => ({ nativeTurnId: `codex-turn-${n}` }),
    });
    const pi = makeTestAdapter({
      id: "pi",
      name: "Pi",
      caps: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
      emitAnchor: (n) => ({ nativeEntryId: `pi-entry-${n}` }),
    });
    const builtin = makeTestAdapter({
      id: "ramulus",
      name: "Ramulus",
      caps: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
    });

    const { root, host } = await setupHost([codex.adapter, pi.adapter, builtin.adapter]);
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const ws = host.repo.workspaces()[0]!;
    const runCmd = (cmd: Parameters<typeof executeCommand>[1]) => executeCommand({ ...host }, cmd);

    // 1. Codex: run 2 turns so runtime persists turn.nativeAnchor -> nativeTurnId
    const cCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-codex-create-1",
      workspaceId: ws.id,
      executor: "codex",
      model: "gpt-6-luna",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Codex turn 1",
      mentions: [],
    });
    const codexId = cCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(codexId)[0]?.status === "completed");
    await runCmd({
      type: "agent.send",
      commandId: "cmd-codex-send-2",
      agentId: codexId,
      text: "Codex turn 2",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.repo.turns(codexId)[1]?.status === "completed");

    const codexTurns = host.repo.turns(codexId);
    expect(codexTurns[0]?.nativeTurnId).toBe("codex-turn-1");
    expect(codexTurns[1]?.nativeTurnId).toBe("codex-turn-2");

    // Codex mid-thread fork at Turn 1
    const codexTurnFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-codex-fork-t1",
      agentId: codexId,
      fromTurnId: codexTurns[0]!.id,
    });
    expect(codexTurnFork.status).toBe("accepted");
    expect(codexTurnFork.result).toMatchObject({ forkMode: "native", strategy: "native_turn", forkOf: codexId });
    expect(codex.forks[0]).toMatchObject({ fromNativeTurnId: "codex-turn-1" });
    const codexForkId = codexTurnFork.result!.agentId!;
    expect(host.repo.turns(codexForkId)).toHaveLength(1);
    const codexMarker = host.repo.items(codexForkId).find((i) => i.kind === "fork_marker");
    expect(codexMarker).toMatchObject({
      kind: "fork_marker",
      sourceAgentId: codexId,
      sourceTurnIndex: 1,
      forkMode: "native",
      deferred: false,
    });
    // Live principal is immediately derivable for the forked Agent
    expect(host.agentAccess.principalForAgent(codexForkId)).not.toBeNull();

    // 2. Pi: run 2 turns -> nativeEntryId = pi-entry-1, pi-entry-2; forking at Turn 1 MUST pass pi-entry-2!
    const pCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-pi-create-1",
      workspaceId: ws.id,
      executor: "pi",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Pi turn 1",
      mentions: [],
    });
    const piId = pCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(piId)[0]?.status === "completed");
    await runCmd({
      type: "agent.send",
      commandId: "cmd-pi-send-2",
      agentId: piId,
      text: "Pi turn 2",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.repo.turns(piId)[1]?.status === "completed");

    const piTurns = host.repo.turns(piId);
    expect(piTurns[0]?.nativeEntryId).toBe("pi-entry-1");
    expect(piTurns[1]?.nativeEntryId).toBe("pi-entry-2");

    const piTurnFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-pi-fork-t1",
      agentId: piId,
      fromTurnId: piTurns[0]!.id,
    });
    expect(piTurnFork.status).toBe("accepted");
    expect(piTurnFork.result).toMatchObject({ forkMode: "native", strategy: "native_turn" });
    // CRITICAL Pi off-by-one invariant: keeping turn 1 passes turn 2's user entryId!
    expect(pi.forks[0]).toMatchObject({ fromNativeEntryId: "pi-entry-2" });

    // Pi head fork passes NO fromNativeEntryId (triggers Pi `clone`)
    const piHeadFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-pi-fork-head",
      agentId: piId,
    });
    expect(piHeadFork.status).toBe("accepted");
    expect(piHeadFork.result).toMatchObject({ forkMode: "native", strategy: "native_head" });
    expect(pi.forks[1]?.fromNativeEntryId).toBeUndefined();

    // 3. Built-in ramulus mid-thread fork passes fromTurnIndex
    const bCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-builtin-create-1",
      workspaceId: ws.id,
      executor: "ramulus",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Builtin turn 1",
      mentions: [],
    });
    const builtinId = bCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(builtinId)[0]?.status === "completed");
    await runCmd({
      type: "agent.send",
      commandId: "cmd-builtin-send-2",
      agentId: builtinId,
      text: "Builtin turn 2",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.repo.turns(builtinId)[1]?.status === "completed");

    const bTurns = host.repo.turns(builtinId);
    const bFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-builtin-fork-t1",
      agentId: builtinId,
      fromTurnId: bTurns[0]!.id,
    });
    expect(bFork.status).toBe("accepted");
    expect(bFork.result).toMatchObject({ forkMode: "native", strategy: "native_turn" });
    expect(builtin.forks[0]).toMatchObject({ fromTurnIndex: 1 });
  });

  it("handles Claude native_deferred across Host restart, fork-of-unmaterialized-fork, duplicate-ID guard, and session_expired fallback", async () => {
    let expireNextFork = false;
    let duplicateNextRef = false;
    const makeClaude = () =>
      makeTestAdapter({
        id: "claude",
        name: "Claude Code",
        caps: { fork: true, forkFromTurn: true, forkMaterialization: "deferred" },
        deferredEmitOnSend: true,
        get deferredReturnSameIdOnSend() {
          return duplicateNextRef;
        },
        failForkWith: () => (expireNextFork ? new AgentFailure("session_expired", "No conversation found") : null),
        emitAnchor: (n) => ({ nativeTurnId: `asst-uuid-${n}` }),
      });

    const claude1 = makeClaude();
    const { root, host: host1 } = await setupHost([claude1.adapter]);
    const ws = host1.repo.workspaces()[0]!;

    // Create parent Claude agent with 2 completed turns
    const createRes = await executeCommand(
      { ...host1 },
      {
        type: "agent.create",
        commandId: "cmd-claude-create",
        workspaceId: ws.id,
        executor: "claude",
        model: "claude-sonnet-4-6",
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Turn 1 on Claude",
        mentions: [],
      },
    );
    const parentId = createRes.result!.agentId!;
    await waitFor(() => host1.repo.turns(parentId)[0]?.status === "completed");
    await executeCommand(
      { ...host1 },
      {
        type: "agent.send",
        commandId: "cmd-claude-t2",
        agentId: parentId,
        text: "Turn 2 on Claude",
        mentions: [],
        mode: "queue",
      },
    );
    await waitFor(() => host1.repo.turns(parentId)[1]?.status === "completed");
    const parentRef = host1.repo.agent(parentId)!.nativeRef!;
    const parentTurns = host1.repo.turns(parentId);
    expect(parentTurns[0]?.nativeTurnId).toBe("asst-uuid-1");
    expect(parentTurns[1]?.nativeTurnId).toBe("asst-uuid-2");

    // 1. Deferred native fork at head: does NOT call adapter.fork yet, keeps nativeRef: null, persists pendingNativeFork
    const fork1Res = await executeCommand(
      { ...host1 },
      { type: "agent.fork", commandId: "cmd-claude-fork-1", agentId: parentId },
    );
    expect(fork1Res.status).toBe("accepted");
    expect(fork1Res.result).toMatchObject({ forkMode: "native", strategy: "native_deferred" });
    expect(claude1.forks).toHaveLength(0);
    const fork1Id = fork1Res.result!.agentId!;
    const fork1Before = host1.repo.agent(fork1Id)!;
    expect(fork1Before.nativeRef).toBeNull();
    expect(fork1Before.pendingNativeFork).toMatchObject({
      sourceNativeRef: parentRef,
      fromNativeTurnId: "asst-uuid-2",
      capturedTurnCount: 2,
    });
    expect(host1.repo.items(fork1Id).find((i) => i.kind === "fork_marker")).toMatchObject({ deferred: true });

    // 2. Fork of an unmaterialized fork (at Turn 1!) inherits upstream sourceNativeRef and turn 1 anchor
    const fork1Turns = host1.repo.turns(fork1Id);
    const forkOfForkRes = await executeCommand(
      { ...host1 },
      {
        type: "agent.fork",
        commandId: "cmd-claude-fork-of-fork",
        agentId: fork1Id,
        fromTurnId: fork1Turns[0]!.id,
      },
    );
    expect(forkOfForkRes.status).toBe("accepted");
    expect(forkOfForkRes.result).toMatchObject({ forkMode: "native", strategy: "native_deferred" });
    const forkOfForkId = forkOfForkRes.result!.agentId!;
    const forkOfForkAgent = host1.repo.agent(forkOfForkId)!;
    expect(forkOfForkAgent.pendingNativeFork).toMatchObject({
      sourceNativeRef: parentRef,
      fromNativeTurnId: "asst-uuid-1",
      capturedTurnCount: 1,
    });
    expect(forkOfForkAgent.pendingNativeFork!.targetSessionId).not.toBe(fork1Before.pendingNativeFork!.targetSessionId);

    // 3. Create a third deferred fork to test session_expired fallback, and a fourth for duplicate nativeId guard
    const forkExpiredRes = await executeCommand(
      { ...host1 },
      { type: "agent.fork", commandId: "cmd-claude-fork-exp", agentId: parentId },
    );
    const forkExpiredId = forkExpiredRes.result!.agentId!;

    const forkDupRes = await executeCommand(
      { ...host1 },
      { type: "agent.fork", commandId: "cmd-claude-fork-dup", agentId: parentId },
    );
    const forkDupId = forkDupRes.result!.agentId!;

    // Simulate Host restart on the same SQLite DB!
    await host1.close();
    const claude2 = makeClaude();
    const { host: host2 } = await setupHost([claude2.adapter], root);
    cleanups.push(async () => {
      await host2.close();
      rmSync(root, { recursive: true, force: true });
    });

    // Verify pendingNativeFork survived Host restart
    const survived = host2.repo.agent(fork1Id)!;
    expect(survived.pendingNativeFork?.targetSessionId).toBe(fork1Before.pendingNativeFork?.targetSessionId);

    // Switching executor while pendingNativeFork is set MUST fail with invalid_state even though nativeRef is null
    const switchPendingRes = await executeCommand(
      { ...host2 },
      {
        type: "agent.configure",
        commandId: "cmd-claude-switch-pending",
        agentId: fork1Id,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
      },
    );
    expect(switchPendingRes.status).toBe("rejected");
    expect(switchPendingRes.error?.code).toBe("invalid_state");

    // Send first turn on fork1 -> materializes via adapter.fork, promotes nativeRef, clears pendingNativeFork & deferred flag
    await executeCommand(
      { ...host2 },
      {
        type: "agent.send",
        commandId: "cmd-claude-fork1-send",
        agentId: fork1Id,
        text: "Continue on fork 1",
        mentions: [],
        mode: "queue",
      },
    );
    await waitFor(() => host2.repo.turns(fork1Id).length === 3 && host2.repo.turns(fork1Id)[2]?.status === "completed");
    expect(claude2.forks[0]).toMatchObject({
      ref: parentRef,
      targetSessionId: fork1Before.pendingNativeFork!.targetSessionId,
      fromNativeTurnId: "asst-uuid-2",
    });
    const promoted = host2.repo.agent(fork1Id)!;
    expect(promoted.pendingNativeFork).toBeNull();
    expect(promoted.nativeRef?.nativeId).toBe(fork1Before.pendingNativeFork!.targetSessionId);
    expect(host2.repo.items(fork1Id).find((i) => i.kind === "fork_marker")).toMatchObject({ deferred: false });

    // Missing source session_expired auto-fallback on materialization
    expireNextFork = true;
    await executeCommand(
      { ...host2 },
      {
        type: "agent.send",
        commandId: "cmd-claude-exp-send",
        agentId: forkExpiredId,
        text: "Recover from expired source",
        mentions: [],
        mode: "queue",
      },
    );
    await waitFor(
      () => host2.repo.turns(forkExpiredId).length === 3 && host2.repo.turns(forkExpiredId)[2]?.status === "completed",
    );
    expireNextFork = false;

    const recoveredAgent = host2.repo.agent(forkExpiredId)!;
    expect(recoveredAgent.pendingNativeFork).toBeNull();
    expect(recoveredAgent.forkMode).toBe("context_carry");
    expect(recoveredAgent.nativeRef).not.toBeNull();
    const expItems = host2.repo.items(forkExpiredId);
    expect(expItems.some((i) => i.kind === "note" && i.text.includes("carried conversation context"))).toBe(true);
    const fallbackCarry = expItems.find((i) => i.kind === "carried_context");
    expect(fallbackCarry).toMatchObject({
      kind: "carried_context",
      reason: "session_expired",
      deliveryStatus: "injected",
    });
    // The adapter.start clean session received the <carried_context> envelope while user_message stayed clean
    const expSend = claude2.sends.at(-1)!;
    expect(expSend.text).toContain("<carried_context ");
    expect(expSend.text).toContain("Turn 1 on Claude");
    expect(expSend.text.endsWith("\n\nRecover from expired source")).toBe(true);
    const expUserMsg = expItems.find(
      (i) => i.kind === "user_message" && i.turnId === host2.repo.turns(forkExpiredId)[2]!.id,
    );
    expect(expUserMsg?.kind === "user_message" && expUserMsg.text).toBe("Recover from expired source");

    // Duplicate nativeId emitted on deferred session.ref MUST fail with protocol_error and refuse saving nativeRef
    duplicateNextRef = true;
    await executeCommand(
      { ...host2 },
      {
        type: "agent.send",
        commandId: "cmd-claude-dup-send",
        agentId: forkDupId,
        text: "Must reject duplicate session id",
        mentions: [],
        mode: "queue",
      },
    );
    await waitFor(
      () => host2.repo.turns(forkDupId).length === 3 && host2.repo.turns(forkDupId)[2]?.status === "failed",
    );
    duplicateNextRef = false;
    expect(host2.repo.agent(forkDupId)?.nativeRef).toBeNull();
    expect(host2.repo.items(forkDupId).some((i) => i.kind === "error" && i.code === "protocol_error")).toBe(true);
  });

  it("handles context_carry fallbacks, duplicate eager ID rejection, clean first-turn injection, updates, and pre-send executor switch", async () => {
    let blockCodex = false;
    let expireCodexFork = false;
    const codex = makeTestAdapter({
      id: "codex",
      name: "Codex",
      caps: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
      failForkWith: () => (expireCodexFork ? new AgentFailure("session_expired", "expired") : null),
      blockTurn: () => blockCodex,
    });
    const opencode = makeTestAdapter({
      id: "opencode",
      name: "OpenCode",
      caps: { fork: true, forkFromTurn: false, forkMaterialization: "eager" },
    });
    // Gemini has adapter.fork method defined (like shared ACP adapter), but capabilities.fork === false!
    const gemini = makeTestAdapter({
      id: "gemini",
      name: "Gemini CLI",
      caps: { fork: false },
      hasForkMethod: true,
    });
    const badEager = makeTestAdapter({
      id: "bad-eager",
      name: "BadEager",
      caps: { fork: true, forkMaterialization: "eager" },
      duplicateForkId: true,
    });

    const { root, host } = await setupHost([codex.adapter, opencode.adapter, gemini.adapter, badEager.adapter]);
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const ws = host.repo.workspaces()[0]!;
    const runCmd = (cmd: Parameters<typeof executeCommand>[1]) => executeCommand({ ...host }, cmd);

    // 1. Unsupported executor (gemini: caps.fork === false even though adapter.fork exists!)
    const gCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-gem-1",
      workspaceId: ws.id,
      executor: "gemini",
      model: "gemini-2.5-pro",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Analyze host startup",
      mentions: [],
    });
    const geminiId = gCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(geminiId)[0]?.status === "completed");

    const gFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-gem-fork",
      agentId: geminiId,
    });
    expect(gFork.status).toBe("accepted");
    expect(gFork.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    expect(gemini.forks).toHaveLength(0);

    const gForkId = gFork.result!.agentId!;
    const gForkTurns = host.repo.turns(gForkId);
    // Card-only: only synthetic Turn 0, no duplicated parent turns!
    expect(gForkTurns).toHaveLength(1);
    expect(gForkTurns[0]?.index).toBe(0);
    const carryItem = host.repo.items(gForkId).find((i) => i.kind === "carried_context")!;
    expect(carryItem).toMatchObject({
      kind: "carried_context",
      reason: "unsupported_executor",
      deliveryStatus: "pending",
      injectedTurnId: null,
    });

    // 2. agent.carriedContext.update BEFORE first turn (preset rebuild & custom markdown edit)
    const updPreset = await runCmd({
      type: "agent.carriedContext.update",
      commandId: "cmd-carry-upd-preset",
      agentId: gForkId,
      itemId: carryItem.id,
      preset: "compact",
    });
    expect(updPreset.status).toBe("accepted");
    const afterPreset = host.repo.item(carryItem.id);
    expect(afterPreset?.kind === "carried_context" && afterPreset.bundle.preset).toBe("compact");

    const updMd = await runCmd({
      type: "agent.carriedContext.update",
      commandId: "cmd-carry-upd-md",
      agentId: gForkId,
      itemId: carryItem.id,
      markdown: "## Custom Context\nFocus strictly on SQLite locking.",
    });
    expect(updMd.status).toBe("accepted");
    const afterMd = host.repo.item(carryItem.id);
    expect(afterMd?.kind === "carried_context" && afterMd.bundle.markdown).toContain(
      "Focus strictly on SQLite locking.",
    );

    // 3. agent.configure switching executor BEFORE native session is allowed and re-resolves libraryAdoption!
    host.repo.write(() => {
      host.repo.saveLibraryEntry({
        id: "lib-codex-inst",
        revision: 1,
        resource: { kind: "instruction", name: "codex-rule", text: "Always verify WAL mode on Codex.", order: 0 },
        targets: [{ workspaceId: null, executor: "codex", mode: "enable" }],
        disabled: false,
        origin: { kind: "manual" },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const switchExec = await runCmd({
      type: "agent.configure",
      commandId: "cmd-switch-exec-pre",
      agentId: gForkId,
      executor: "codex",
      model: "gpt-6-luna",
      effort: null,
      permissionMode: "auto",
    });
    expect(switchExec.status).toBe("accepted");
    expect(host.repo.agent(gForkId)?.executor).toBe("codex");
    expect(host.repo.agent(gForkId)?.model).toBe("gpt-6-luna");
    expect(host.repo.libraryAdoption(gForkId)?.instructions).toContain("Always verify WAL mode on Codex.");

    // 4. First turn on context_carry fork injects <carried_context>, keeps user_message clean, flips deliveryStatus
    const firstSend = await runCmd({
      type: "agent.send",
      commandId: "cmd-gfork-t1",
      agentId: gForkId,
      text: "Check WAL mode",
      mentions: [],
      mode: "queue",
    });
    expect(firstSend.status).toBe("accepted");
    await waitFor(() => host.repo.turns(gForkId).some((t) => t.index === 1 && t.status === "completed"));
    const gForkTurn1 = host.repo.turns(gForkId).find((t) => t.index === 1)!;
    const gForkUser1 = host.repo.items(gForkId).find((i) => i.kind === "user_message" && i.turnId === gForkTurn1.id)!;
    expect(gForkUser1.kind === "user_message" && gForkUser1.text).toBe("Check WAL mode");

    const sentToCodex1 = codex.sends.at(-1)!;
    expect(sentToCodex1.text).toContain("<carried_context ");
    expect(sentToCodex1.text).toContain("Focus strictly on SQLite locking.");
    expect(sentToCodex1.text.endsWith("\n\nCheck WAL mode")).toBe(true);

    const afterInject = host.repo.item(carryItem.id);
    expect(afterInject?.kind === "carried_context" && afterInject.deliveryStatus).toBe("injected");
    expect(afterInject?.kind === "carried_context" && afterInject.injectedTurnId).toBe(gForkTurn1.id);

    // 5. Turn 2 MUST NOT re-inject carried_context!
    await runCmd({
      type: "agent.send",
      commandId: "cmd-gfork-t2",
      agentId: gForkId,
      text: "Second message",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.repo.turns(gForkId).some((t) => t.index === 2 && t.status === "completed"));
    const sentToCodex2 = codex.sends.at(-1)!;
    expect(sentToCodex2.text).toBe("Second message");
    expect(sentToCodex2.text).not.toContain("<carried_context");

    // 6. agent.carriedContext.update AFTER injection MUST fail with invalid_state
    const updAfter = await runCmd({
      type: "agent.carriedContext.update",
      commandId: "cmd-carry-upd-after",
      agentId: gForkId,
      itemId: carryItem.id,
      markdown: "Should fail",
    });
    expect(updAfter.status).toBe("rejected");
    expect(updAfter.error?.code).toBe("invalid_state");

    // 7. agent.configure switching executor AFTER nativeRef is established MUST fail with invalid_state
    const switchAfter = await runCmd({
      type: "agent.configure",
      commandId: "cmd-switch-exec-post",
      agentId: gForkId,
      executor: "gemini",
      model: null,
      effort: null,
      permissionMode: "auto",
    });
    expect(switchAfter.status).toBe("rejected");
    expect(switchAfter.error?.code).toBe("invalid_state");

    // 8. Mid-thread fork on head-only ACP (opencode) falls back to context_carry truncated at turn 1
    const ocCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-oc-1",
      workspaceId: ws.id,
      executor: "opencode",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "OpenCode turn 1",
      mentions: [],
    });
    const ocId = ocCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(ocId)[0]?.status === "completed");
    await runCmd({
      type: "agent.send",
      commandId: "cmd-oc-2",
      agentId: ocId,
      text: "OpenCode turn 2",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.repo.turns(ocId)[1]?.status === "completed");

    const ocTurns = host.repo.turns(ocId);
    const ocMidFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-oc-mid-fork",
      agentId: ocId,
      fromTurnId: ocTurns[0]!.id,
    });
    expect(ocMidFork.status).toBe("accepted");
    expect(ocMidFork.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    const ocCarry = host.repo.items(ocMidFork.result!.agentId!).find((i) => i.kind === "carried_context")!;
    expect(ocCarry.kind === "carried_context" && ocCarry.reason).toBe("unsupported_turn_fork");
    expect(ocCarry.kind === "carried_context" && ocCarry.bundle.upToTurnIndex).toBe(1);
    expect(ocCarry.kind === "carried_context" && ocCarry.bundle.markdown).toContain("OpenCode turn 1");
    expect(ocCarry.kind === "carried_context" && ocCarry.bundle.markdown).not.toContain("OpenCode turn 2");

    // 9. Cross-executor fork (opencode -> gemini)
    const crossFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-cross-fork",
      agentId: ocId,
      targetExecutor: "gemini",
      targetModel: "gemini-2.5-pro",
    });
    expect(crossFork.status).toBe("accepted");
    expect(crossFork.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    const crossAgent = host.repo.agent(crossFork.result!.agentId!)!;
    expect(crossAgent.executor).toBe("gemini");
    expect(crossAgent.model).toBe("gemini-2.5-pro");
    expect(host.repo.items(crossAgent.id).find((i) => i.kind === "carried_context")).toMatchObject({
      reason: "cross_executor",
    });

    // 10. Running source Agent: mode "native" throws busy; mode "auto" falls back to context_carry (running_source)
    blockCodex = true;
    await runCmd({
      type: "agent.send",
      commandId: "cmd-codex-running",
      agentId: gForkId,
      text: "Long running turn 3",
      mentions: [],
      mode: "queue",
    });
    await waitFor(() => host.runtime.isActive(gForkId));

    const nativeWhileRunning = await runCmd({
      type: "agent.fork",
      commandId: "cmd-fork-running-native",
      agentId: gForkId,
      mode: "native",
    });
    expect(nativeWhileRunning.status).toBe("rejected");
    expect(nativeWhileRunning.error?.code).toBe("busy");

    const autoWhileRunning = await runCmd({
      type: "agent.fork",
      commandId: "cmd-fork-running-auto",
      agentId: gForkId,
      mode: "auto",
    });
    expect(autoWhileRunning.status).toBe("accepted");
    expect(autoWhileRunning.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    const runningCarry = host.repo.items(autoWhileRunning.result!.agentId!).find((i) => i.kind === "carried_context")!;
    expect(runningCarry.kind === "carried_context" && runningCarry.reason).toBe("running_source");
    expect(runningCarry.kind === "carried_context" && runningCarry.bundle.upToTurnIndex).toBe(2);

    blockCodex = false;
    codex.releaseBlocked();
    await waitFor(() => !host.runtime.isActive(gForkId));

    // 11. Eager session_expired in auto mode falls back cleanly to context_carry (session_expired)
    expireCodexFork = true;
    const expAutoFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-codex-exp-auto",
      agentId: gForkId,
    });
    expireCodexFork = false;
    expect(expAutoFork.status).toBe("accepted");
    expect(expAutoFork.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    expect(host.repo.items(expAutoFork.result!.agentId!).find((i) => i.kind === "carried_context")).toMatchObject({
      reason: "session_expired",
    });

    // 12. Empty 0-turn session creates clean sibling Agent without Turn 0
    const emptyId = "a-empty-src";
    host.repo.write(() => {
      host.repo.saveAgent({
        id: emptyId,
        workspaceId: ws.id,
        title: "Empty agent",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: { executor: "codex", nativeId: "thread-empty" },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const emptyFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-empty-fork",
      agentId: emptyId,
    });
    expect(emptyFork.status).toBe("accepted");
    expect(emptyFork.result).toMatchObject({ forkMode: "context_carry", strategy: "context_carry" });
    expect(host.repo.turns(emptyFork.result!.agentId!)).toHaveLength(0);

    // 13. Hard rejection when an eager adapter returns duplicate nativeId
    const badCreate = await runCmd({
      type: "agent.create",
      commandId: "cmd-bad-create",
      workspaceId: ws.id,
      executor: "bad-eager",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Bad eager turn 1",
      mentions: [],
    });
    const badId = badCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(badId)[0]?.status === "completed");
    const badFork = await runCmd({
      type: "agent.fork",
      commandId: "cmd-bad-fork",
      agentId: badId,
    });
    expect(badFork.status).toBe("rejected");
    expect(badFork.error?.code).toBe("protocol_error");
  });

  it("serves GET /api/agents/:id/context-bundle with authorization checks and supports agent.create with carriedContext", async () => {
    const gemini = makeTestAdapter({
      id: "gemini",
      name: "Gemini CLI",
      caps: { fork: false },
      hasForkMethod: false,
    });
    const codex = makeTestAdapter({
      id: "codex",
      name: "Codex",
      caps: { fork: true, forkFromTurn: true, forkMaterialization: "eager" },
    });

    const { root, host } = await setupHost([gemini.adapter, codex.adapter]);
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const app = createApp(host);
    const agentApp = createApp(host, { agentSocket: true });
    const ws = host.repo.workspaces()[0]!;
    const opHeaders = { authorization: `Bearer ${host.token}` };

    const srcCreate = await executeCommand(
      { ...host },
      {
        type: "agent.create",
        commandId: "cmd-http-src",
        workspaceId: ws.id,
        executor: "gemini",
        model: "gemini-2.5-pro",
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Inspect cache invalidation bug",
        mentions: [],
      },
    );
    const srcId = srcCreate.result!.agentId!;
    await waitFor(() => host.repo.turns(srcId)[0]?.status === "completed");
    await executeCommand(
      { ...host },
      {
        type: "agent.send",
        commandId: "cmd-http-src-2",
        agentId: srcId,
        text: "Now inspect SSE focus",
        mentions: [],
        mode: "queue",
      },
    );
    await waitFor(() => host.repo.turns(srcId)[1]?.status === "completed");
    const srcTurns = host.repo.turns(srcId);

    // Operator fetches full & truncated context-bundle
    const res1 = await app.request(
      `/api/agents/${encodeURIComponent(srcId)}/context-bundle?upToTurnId=${encodeURIComponent(srcTurns[0]!.id)}&preset=compact`,
      { headers: opHeaders },
    );
    expect(res1.status).toBe(200);
    const bundle1 = (await res1.json()) as { upToTurnIndex: number; preset: string; markdown: string };
    expect(bundle1.upToTurnIndex).toBe(1);
    expect(bundle1.preset).toBe("compact");
    expect(bundle1.markdown).toContain("Inspect cache invalidation bug");
    expect(bundle1.markdown).not.toContain("Now inspect SSE focus");

    // Bad preset -> 400; missing turn -> 404
    const badPreset = await app.request(`/api/agents/${encodeURIComponent(srcId)}/context-bundle?preset=invalid`, {
      headers: opHeaders,
    });
    expect(badPreset.status).toBe(400);
    const badTurn = await app.request(`/api/agents/${encodeURIComponent(srcId)}/context-bundle?upToTurnId=t-nope`, {
      headers: opHeaders,
    });
    expect(badTurn.status).toBe(404);

    // Ramulus-Agent caller WITH context.read in same workspace -> 200
    const readerToken = host.agentAccess.issueSessionToken(srcId)!;
    const agentAllowed = await agentApp.request(`/api/agents/${encodeURIComponent(srcId)}/context-bundle`, {
      headers: { authorization: `Ramulus-Agent ${readerToken}` },
    });
    expect(agentAllowed.status).toBe(200);

    // Ramulus-Agent caller scoped to a DIFFERENT project workspace -> 403
    const otherProjId = "p-other-scope";
    const otherWsId = "w-other-scope";
    const otherAgentId = "a-other-scope";
    host.repo.write(() => {
      host.repo.saveProject({
        id: otherProjId,
        name: "Other Scope Project",
        personal: false,
        createdAt: Date.now(),
      });
      host.repo.saveWorkspace({
        id: otherWsId,
        projectId: otherProjId,
        hostId: host.hostId,
        name: "Other WS",
        path: join(root, "other-ws"),
        branch: null,
        primary: false,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: Date.now(),
      });
      host.repo.saveAgent({
        id: otherAgentId,
        workspaceId: otherWsId,
        title: "Other WS agent",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const otherScopeToken = host.agentAccess.issueSessionToken(otherAgentId)!;
    const outOfScopeDenied = await agentApp.request(`/api/agents/${encodeURIComponent(srcId)}/context-bundle`, {
      headers: { authorization: `Ramulus-Agent ${otherScopeToken}` },
    });
    expect(outOfScopeDenied.status).toBe(403);

    // agent.create with carriedContext.markdownOverride injects overridden markdown cleanly
    const overrideRes = await executeCommand(
      { ...host },
      {
        type: "agent.create",
        commandId: "cmd-handoff-override",
        workspaceId: ws.id,
        executor: "codex",
        model: "gpt-6-luna",
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Apply custom summary",
        mentions: [],
        carriedContext: {
          sourceAgentId: srcId,
          preset: "compact",
          markdownOverride: "## Edited Handoff\nOnly touch cache key builder.",
        },
      },
    );
    expect(overrideRes.status).toBe("accepted");
    const overrideAgentId = overrideRes.result!.agentId!;
    await waitFor(() => host.repo.turns(overrideAgentId).some((t) => t.index === 1 && t.status === "completed"));
    const overrideSent = codex.sends.at(-1)!;
    expect(overrideSent.text).toContain("Only touch cache key builder.");
    expect(overrideSent.text.endsWith("\n\nApply custom summary")).toBe(true);

    // agent.create with carriedContext (handoff to Codex with upToTurnId + preset)
    const handoffRes = await executeCommand(
      { ...host },
      {
        type: "agent.create",
        commandId: "cmd-handoff-create",
        workspaceId: ws.id,
        executor: "codex",
        model: "gpt-6-luna",
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Implement the fix in server.ts",
        mentions: [],
        carriedContext: {
          sourceAgentId: srcId,
          upToTurnId: srcTurns[0]!.id,
          preset: "standard",
        },
      },
    );
    expect(handoffRes.status).toBe("accepted");
    const handoffId = handoffRes.result!.agentId!;
    await waitFor(() => host.repo.turns(handoffId).some((t) => t.index === 1 && t.status === "completed"));

    const handoffTurns = host.repo.turns(handoffId);
    expect(handoffTurns.map((t) => t.index)).toEqual([0, 1]);
    const handoffItems = host.repo.items(handoffId);
    const handoffCarry = handoffItems.find((i) => i.kind === "carried_context")!;
    expect(handoffCarry).toMatchObject({
      kind: "carried_context",
      reason: "handoff",
      deliveryStatus: "injected",
      injectedTurnId: handoffTurns[1]!.id,
    });
    const handoffUser = handoffItems.find((i) => i.kind === "user_message")!;
    expect(handoffUser.kind === "user_message" && handoffUser.text).toBe("Implement the fix in server.ts");

    const handoffSent = codex.sends.at(-1)!;
    expect(handoffSent.text).toContain("<carried_context ");
    expect(handoffSent.text).toContain("Inspect cache invalidation bug");
    expect(handoffSent.text).not.toContain("Now inspect SSE focus");
    expect(handoffSent.text.endsWith("\n\nImplement the fix in server.ts")).toBe(true);
  });
});

describe("prepareLibraryLaunch, isolated profile HTTP routes, and isolated usage roots", () => {
  it("resolves localOverride & activeHeaderAccountId, preserves OAuth proxy metadata, avoids duplicate ramulus router, and skips HTTP router for stdio-only ACP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-mcp-launch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const observedOpts: StartOptions[] = [];
    const makeMcpAdapter = (id: string, probedExtraCaps?: Record<string, unknown>): AgentAdapter => ({
      id,
      name: id,
      protocol: "ACP",
      capabilities: () => ({
        permissionRequests: true,
        permissionModes: ["ask", "auto"],
        questions: false,
        plans: false,
        cancel: true,
        steer: false,
        resume: true,
        fork: false,
        modelCatalog: false,
      }),
      probe: async () => ({
        status: "ready",
        version: "1.0.0",
        binary: `/bin/${id}`,
        message: null,
        loginCommand: null,
        models: [],
        ...(probedExtraCaps
          ? {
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
                ...probedExtraCaps,
              } as AgentCapabilities,
            }
          : {}),
      }),
      start: async (opts) => {
        observedOpts.push(opts);
        const queue: AgentEvent[] = [];
        let closed = false;
        let wake: (() => void) | null = null;
        return {
          executor: id,
          nativeRef: () => ({ executor: id, nativeId: `${id}-1` }),
          send: async () => {
            queue.push({ type: "text.done", key: "m1", text: "ok" });
            queue.push({ type: "turn.done", status: "completed", message: null });
            wake?.();
          },
          cancel: async () => {},
          answer: async () => {},
          async *events() {
            while (!closed || queue.length > 0) {
              const ev = queue.shift();
              if (ev) yield ev;
              else await new Promise<void>((r) => (wake = r));
            }
          },
          close: async () => {
            closed = true;
            wake?.();
          },
        };
      },
      resume: async (_ref, opts) => {
        observedOpts.push(opts);
        throw new Error("unexpected resume");
      },
    });

    const codexAdapter = makeMcpAdapter("codex");
    const stdioAcpAdapter = makeMcpAdapter("custom-stdio-acp", { mcpCapabilities: { http: false, sse: false } });
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "MCP Launch Test",
      },
      { adapters: [codexAdapter, stdioAcpAdapter], probeOnStart: false, nativeSyncHome: dir },
    );
    cleanups.push(() => host.close());
    await host.executors.refresh();
    const ws = host.repo.workspaces()[0]!;

    // 1. Direct stdio MCP with localOverride + Direct HTTP MCP with activeHeaderAccountId + Direct OAuth MCP with disabledTools & startupTimeoutSec
    const stdioAdd = await executeCommand(host, {
      type: "library.add",
      commandId: "mcp-stdio-override",
      resource: {
        kind: "mcp",
        name: "local-tool",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "remote-pkg"],
          env: [{ name: "MODE", variable: "BASE_MODE" }],
          localOverride: {
            command: "/usr/local/bin/custom-tool",
            args: ["--local"],
            env: [{ name: "MODE", variable: "LOCAL_MODE" }],
          },
          routerPolicy: "direct",
        },
      },
      targets: [
        { workspaceId: ws.id, executor: "codex" },
        { workspaceId: ws.id, executor: "custom-stdio-acp" },
      ],
    });
    expect(stdioAdd.status).toBe("accepted");

    const hdrAdd = await executeCommand(host, {
      type: "library.add",
      commandId: "mcp-header-acct",
      resource: {
        kind: "mcp",
        name: "header-api",
        server: {
          transport: "http",
          url: "https://api.example.com/mcp",
          bearerTokenEnv: "BASE_TOKEN",
          headers: [{ name: "X-Org", value: "base-org" }],
          headerAccounts: [
            {
              id: "acct-prod",
              label: "Prod",
              headers: [{ name: "X-Org", value: "prod-org" }],
              bearerTokenEnv: "PROD_TOKEN",
            },
          ],
          activeHeaderAccountId: "acct-prod",
          routerPolicy: "direct",
        },
      },
      targets: [{ workspaceId: ws.id, executor: "codex" }],
    });
    expect(hdrAdd.status).toBe("accepted");

    const oauthAdd = await executeCommand(host, {
      type: "library.add",
      commandId: "mcp-oauth-meta",
      resource: {
        kind: "mcp",
        name: "oauth-svc",
        server: {
          transport: "http",
          url: "https://oauth.example.com/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
          disabledTools: ["danger_delete"],
          startupTimeoutSec: 45,
          routerPolicy: "direct",
        },
      },
      targets: [{ workspaceId: ws.id, executor: "codex" }],
    });
    expect(oauthAdd.status).toBe("accepted");
    const oauthEntryId = oauthAdd.result!.entryId!;

    const sharedAdd = await executeCommand(host, {
      type: "library.add",
      commandId: "mcp-shared-srv",
      resource: {
        kind: "mcp",
        name: "shared-srv",
        server: {
          transport: "stdio",
          command: "node",
          args: ["shared.js"],
          env: [],
        },
      },
      targets: [
        { workspaceId: ws.id, executor: "codex" },
        { workspaceId: ws.id, executor: "custom-stdio-acp" },
      ],
    });
    expect(sharedAdd.status).toBe("accepted");

    // 2. With boundPort === 0 (no baseUrl), localOverride & activeHeaderAccountId STILL resolve on direct launch!
    const createdNoPort = await executeCommand(host, {
      type: "agent.create",
      commandId: "ag-no-port",
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check direct overrides",
      mentions: [],
    });
    expect(createdNoPort.status).toBe("accepted");
    await expect.poll(() => observedOpts.length).toBe(1);
    const noPortServers = observedOpts[0]!.library!.servers;
    expect(noPortServers.find((s) => s.name === "ramulus-local-tool")?.server).toMatchObject({
      transport: "stdio",
      command: "/usr/local/bin/custom-tool",
      args: ["--local"],
      env: [{ name: "MODE", variable: "LOCAL_MODE" }],
    });
    expect(noPortServers.find((s) => s.name === "ramulus-header-api")?.server).toMatchObject({
      transport: "http",
      bearerTokenEnv: "PROD_TOKEN",
      headers: [{ name: "X-Org", value: "prod-org" }],
    });

    // 3. Now set boundPort + enable MCP Router:
    //    - OAuth proxy preserves disabledTools & startupTimeoutSec
    //    - Shared server collapses into single `ramulus` router URL
    host.setBoundPort(4399);
    await executeCommand(host, {
      type: "library.settings.update",
      commandId: "mcp-router-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true },
      },
    });
    await executeCommand(host, {
      type: "agent.create",
      commandId: "ag-with-router",
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check router + oauth",
      mentions: [],
    });
    await expect.poll(() => observedOpts.length).toBe(2);
    const routerServers = observedOpts[1]!.library!.servers;
    expect(routerServers.find((s) => s.name === "ramulus-oauth-svc")?.server).toMatchObject({
      transport: "http",
      url: `http://127.0.0.1:4399/mcp/proxy/${encodeURIComponent(oauthEntryId)}`,
      disabledTools: ["danger_delete"],
      startupTimeoutSec: 45,
    });
    expect(routerServers.filter((s) => s.name === "ramulus")).toHaveLength(1);

    // 4. When Native Sync has already synced `mcp:ramulus` for codex, DO NOT inject a duplicate `ramulus` server!
    host.repo.write(() =>
      host.repo.saveNativeApplied({
        id: "codex:mcp:ramulus",
        executor: "codex",
        kind: "mcp",
        entryKey: "ramulus",
        entryId: null,
        path: join(dir, ".codex", "config.toml"),
        hash: "abc",
        syncedAt: Date.now(),
      }),
    );
    await executeCommand(host, {
      type: "agent.create",
      commandId: "ag-dedup-router",
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check no duplicate ramulus",
      mentions: [],
    });
    await expect.poll(() => observedOpts.length).toBe(3);
    const dedupServers = observedOpts[2]!.library!.servers;
    expect(dedupServers.some((s) => s.name === "ramulus")).toBe(false);
    expect(dedupServers.some((s) => s.name === "ramulus-shared-srv")).toBe(false);
    expect(dedupServers.some((s) => s.name === "ramulus-local-tool")).toBe(true);

    // 5. Stdio-only ACP executor (`mcpCapabilities.http === false`) skips HTTP router rewriting and keeps stdio servers!
    await executeCommand(host, {
      type: "agent.create",
      commandId: "ag-stdio-acp",
      workspaceId: ws.id,
      executor: "custom-stdio-acp",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check stdio-only ACP",
      mentions: [],
    });
    await expect.poll(() => observedOpts.length).toBe(4);
    const stdioAcpServers = observedOpts[3]!.library!.servers;
    expect(stdioAcpServers.some((s) => s.name === "ramulus")).toBe(false);
    expect(stdioAcpServers.find((s) => s.name === "ramulus-shared-srv")?.server.transport).toBe("stdio");
    expect(stdioAcpServers.find((s) => s.name === "ramulus-local-tool")?.server).toMatchObject({
      transport: "stdio",
      command: "/usr/local/bin/custom-tool",
    });
  });

  it("forwards isolated profile env & extraArgs on /account/switch, /account/logout, and /native-sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-profile-routes-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const switchCalls: Array<{ accountId: string; env: NodeJS.ProcessEnv; extraArgs?: string[] | undefined }> = [];
    const logoutCalls: Array<{
      accountId?: string | null | undefined;
      env: NodeJS.ProcessEnv;
      extraArgs?: string[] | undefined;
    }> = [];
    const listCalls: Array<{
      cwd: string;
      opts?: { limit?: number; env?: NodeJS.ProcessEnv; extraArgs?: string[] } | undefined;
    }> = [];

    const clineAdapter: AgentAdapter = {
      id: "cline",
      name: "Cline",
      protocol: "ACP",
      capabilities: () => ({
        permissionRequests: true,
        permissionModes: ["ask"],
        questions: false,
        plans: false,
        cancel: true,
        steer: false,
        resume: true,
        fork: false,
        modelCatalog: false,
        nativeSessions: true,
      }),
      probe: async () => ({
        status: "ready",
        version: "1.0.0",
        binary: "/bin/cline",
        message: null,
        loginCommand: "cline auth",
        models: [],
      }),
      auth: {
        switchAccount: async (params) => {
          switchCalls.push({ accountId: params.accountId, env: params.env, extraArgs: params.extraArgs });
        },
        logout: async (params) => {
          logoutCalls.push({ accountId: params.accountId, env: params.env, extraArgs: params.extraArgs });
        },
        probeProfile: async () => ({ state: "authenticated", account: null }),
      },
      listNativeSessions: async (cwd, opts) => {
        listCalls.push({ cwd, opts });
        return [
          {
            executor: "cline",
            nativeId: "cline-s1",
            title: "Cline Profile Session",
            cwd,
            updatedAt: 1_760_000_000_000,
            turnCount: 1,
            preview: null,
          },
        ];
      },
      start: async () => Promise.reject(new Error("unused")),
      resume: async () => Promise.reject(new Error("unused")),
    };

    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Profile Routes Test",
      },
      { adapters: [clineAdapter], probeOnStart: false },
    );
    cleanups.push(() => host.close());
    await host.executors.refresh();
    const ws = host.repo.workspaces()[0]!;
    const app = createApp(host);
    const headers = {
      authorization: `Bearer ${host.token}`,
      "content-type": "application/json",
    };
    const hostAdminHeaders = {
      authorization: `Ramulus-Host ${host.token}`,
      "content-type": "application/json",
    };
    const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

    const profile = await host.profiles.create({
      executor: "cline",
      name: "Team Cline",
      mode: "managed",
      cloneBaseConfig: false,
    });
    const codexProfile = await host.profiles.create({
      executor: "codex",
      name: "Other Codex",
      mode: "managed",
      cloneBaseConfig: false,
    });

    // 1. /account/switch with profileId forwards profile env + extraArgs
    const swRes = await app.request(
      "/api/executors/cline/account/switch",
      {
        method: "POST",
        headers: hostAdminHeaders,
        body: JSON.stringify({ accountId: "acct-2", profileId: profile.id }),
      },
      loopbackEnv,
    );
    expect(swRes.status).toBe(200);
    expect(switchCalls).toHaveLength(1);
    expect(switchCalls[0]).toMatchObject({
      accountId: "acct-2",
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    });

    // Unknown or mismatched profileId returns 404 / 400
    expect(
      (
        await app.request(
          "/api/executors/cline/account/switch",
          {
            method: "POST",
            headers: hostAdminHeaders,
            body: JSON.stringify({ accountId: "acct-2", profileId: "missing-prof" }),
          },
          loopbackEnv,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          "/api/executors/cline/account/switch",
          {
            method: "POST",
            headers: hostAdminHeaders,
            body: JSON.stringify({ accountId: "acct-2", profileId: codexProfile.id }),
          },
          loopbackEnv,
        )
      ).status,
    ).toBe(400);

    // 2. /account/logout with profileId forwards profile env + extraArgs, and without profileId keeps default env
    const loProfileRes = await app.request(
      "/api/executors/cline/account/logout",
      {
        method: "POST",
        headers: hostAdminHeaders,
        body: JSON.stringify({ accountId: "acct-2", profileId: profile.id }),
      },
      loopbackEnv,
    );
    expect(loProfileRes.status).toBe(200);
    expect(logoutCalls[0]).toMatchObject({
      accountId: "acct-2",
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    });

    const loDefaultRes = await app.request(
      "/api/executors/cline/account/logout",
      {
        method: "POST",
        headers: hostAdminHeaders,
        body: JSON.stringify({ accountId: "acct-2" }),
      },
      loopbackEnv,
    );
    expect(loDefaultRes.status).toBe(200);
    expect(logoutCalls[1]?.extraArgs).toBeUndefined();
    expect(logoutCalls[1]?.env.CLINE_DIR).not.toBe(profile.directory);

    // 3. /native-sessions with explicit ?profileId=... forwards profile env + extraArgs
    const nsExplicit = await app.request(
      `/api/workspaces/${ws.id}/native-sessions?executor=cline&profileId=${encodeURIComponent(profile.id)}`,
      { headers },
    );
    expect(nsExplicit.status).toBe(200);
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]?.opts).toMatchObject({
      limit: 20,
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    });

    // 4. /native-sessions without profileId picks up workspace auth binding!
    host.repo.write(() =>
      host.repo.saveExecutorBinding({
        id: "bind-cline-ns",
        executor: "cline",
        scope: { kind: "workspace", workspaceId: ws.id },
        target: { kind: "isolated_profile", profileId: profile.id },
        envOverrides: {},
        customBinary: null,
        updatedAt: Date.now(),
      }),
    );
    host.caches.nativeSessions.clear();
    const nsBound = await app.request(`/api/workspaces/${ws.id}/native-sessions?executor=cline`, { headers });
    expect(nsBound.status).toBe(200);
    expect(listCalls).toHaveLength(2);
    expect(listCalls[1]?.opts).toMatchObject({
      limit: 20,
      env: expect.objectContaining({ CLINE_DIR: profile.directory }),
      extraArgs: ["--config", profile.directory],
    });
  });

  it("scans isolated Gemini, OpenCode, and Copilot profile directories in UsageAnalyticsService", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-usage-profiles-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fakeHome = join(dir, "empty-home");
    mkdirSync(fakeHome, { recursive: true });

    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Usage Profiles Test",
      },
      { adapters: [], probeOnStart: false, env: { HOME: fakeHome, PATH: process.env.PATH ?? "" } },
    );
    cleanups.push(() => host.close());

    const geminiProf = await host.profiles.create({
      executor: "gemini",
      name: "Work Gemini",
      mode: "managed",
      cloneBaseConfig: false,
    });
    const opencodeProf = await host.profiles.create({
      executor: "opencode",
      name: "Work OpenCode",
      mode: "managed",
      cloneBaseConfig: false,
    });
    const copilotProf = await host.profiles.create({
      executor: "copilot",
      name: "Work Copilot",
      mode: "managed",
      cloneBaseConfig: false,
    });

    const nowIso = new Date().toISOString();
    // 1. Gemini writes under `<profileDir>/.gemini/tmp/<proj>/chats/session-*.json`
    const geminiChatDir = join(geminiProf.directory, ".gemini", "tmp", "proj-hash", "chats");
    mkdirSync(geminiChatDir, { recursive: true });
    writeFileSync(
      join(geminiChatDir, "session-2026-12-06.json"),
      JSON.stringify({
        sessionId: "gem-prof-s1",
        startTime: nowIso,
        lastUpdated: nowIso,
        messages: [
          { type: "user", content: "hi", timestamp: nowIso },
          {
            type: "gemini",
            model: "gemini-2.5-pro",
            timestamp: nowIso,
            tokens: { input: 1200, output: 300, cached: 100 },
          },
        ],
      }),
    );

    // 2. OpenCode writes under `<profileDir>/data/opencode/opencode.db`
    const ocDbDir = join(opencodeProf.directory, "data", "opencode");
    mkdirSync(ocDbDir, { recursive: true });
    const ocDb = new Database(join(ocDbDir, "opencode.db"));
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const nowMs = Date.now();
    ocDb
      .prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)")
      .run("oc-prof-s1", dir, "OpenCode Isolated", nowMs, nowMs);
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
      "m1",
      "oc-prof-s1",
      nowMs,
      JSON.stringify({
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        providerID: "anthropic",
        tokens: { input: 900, output: 200, reasoning: 0, cache: { read: 50, write: 0 } },
      }),
    );
    ocDb.close();

    // 3. Copilot writes under `<profileDir>/config/copilot/session-state/<sid>/events.jsonl`
    const copilotSessDir = join(copilotProf.directory, "config", "copilot", "session-state", "cop-prof-s1");
    mkdirSync(copilotSessDir, { recursive: true });
    writeFileSync(
      join(copilotSessDir, "events.jsonl"),
      `${[
        JSON.stringify({
          type: "session.start",
          timestamp: nowIso,
          data: { sessionId: "cop-prof-s1", context: { cwd: dir } },
        }),
        JSON.stringify({
          type: "session.usage_record",
          timestamp: nowIso,
          data: { model: "gpt-5", inputTokens: 600, outputTokens: 150 },
        }),
      ].join("\n")}\n`,
    );

    const summary = await host.usage.getSummary("7d", { source: "native", refresh: true });
    const executorsFound = new Set(summary.byExecutor.map((e) => e.executor));
    expect(executorsFound.has("gemini")).toBe(true);
    expect(executorsFound.has("opencode")).toBe(true);
    expect(executorsFound.has("copilot")).toBe(true);
  });

  it("reuses warm idle native sessions via forkSession without cold spawns, passes forkOnly on cold forks, and bulk-persists history without SSE event floods", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-warm-fork-test-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    let warmForkCalls = 0;
    let coldForkCalls = 0;
    let lastColdForkOnly: boolean | undefined;
    let coldClosedCount = 0;
    let sessionSeq = 0;
    let warmForkAllowed = true;

    const makeWarmCapableSession = (nativeId: string, supportsWarm: boolean): AgentSession => {
      let closed = false;
      const queue: AgentEvent[] = [];
      let wake: (() => void) | null = null;
      const emit = (ev: AgentEvent) => {
        queue.push(ev);
        wake?.();
        wake = null;
      };
      return {
        executor: "codex",
        nativeRef: () => ({ executor: "codex", nativeId }),
        async send() {
          emit({ type: "text.done", key: "m1", text: "warm reply" });
          emit({ type: "turn.done", status: "completed", message: null });
        },
        async cancel() {},
        async answer() {},
        ...(supportsWarm
          ? {
              async forkSession(ref: NativeRef) {
                warmForkCalls++;
                return { executor: ref.executor, nativeId: `${ref.nativeId}-warm-${++sessionSeq}` };
              },
            }
          : {}),
        async *events() {
          while (!closed || queue.length > 0) {
            const next = queue.shift();
            if (next) yield next;
            else
              await new Promise<void>((r) => {
                wake = r;
              });
          }
        },
        async close() {
          closed = true;
          wake?.();
          if (!supportsWarm) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            coldClosedCount++;
          }
        },
      };
    };

    const adapter: AgentAdapter = {
      id: "codex",
      name: "Codex",
      protocol: "test",
      capabilities: () => ({
        permissionRequests: true,
        permissionModes: ["ask", "auto", "full"],
        questions: true,
        plans: true,
        cancel: true,
        steer: false,
        resume: true,
        fork: true,
        forkFromTurn: true,
        forkMaterialization: "eager",
        warmFork: warmForkAllowed,
        compact: false,
        review: false,
        attachments: { images: false, files: false },
        fastTier: false,
        nativeSessions: false,
        subagents: false,
        modelCatalog: false,
        effortOptions: false,
        mcp: false,
        hooks: false,
        slashCommands: false,
      }),
      async probe() {
        return {
          status: "ready",
          version: "1.0.0",
          binary: "/bin/codex",
          message: null,
          loginCommand: null,
          models: [],
        };
      },
      async start() {
        return makeWarmCapableSession(`thread-${++sessionSeq}`, true);
      },
      async resume(ref) {
        return makeWarmCapableSession(ref.nativeId, true);
      },
      async fork(ref, opts) {
        coldForkCalls++;
        lastColdForkOnly = opts.forkOnly;
        return makeWarmCapableSession(`${ref.nativeId}-cold-${++sessionSeq}`, false);
      },
    };

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "warm-fork-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const ws = host.repo.workspaces()[0]!;
    const now = Date.now();
    const srcId = "a-warm-src";
    host.repo.write(() => {
      host.repo.saveAgent({
        id: srcId,
        workspaceId: ws.id,
        title: "Warm Source",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: { executor: "codex", nativeId: "thread-warm-parent" },
        createdAt: now,
        updatedAt: now,
      });
      host.repo.saveTurn({
        id: "t-warm-1",
        agentId: srcId,
        index: 1,
        status: "completed",
        startedAt: now,
        endedAt: now + 100,
        message: null,
      });
      host.repo.saveItem({
        id: "i-warm-u1",
        agentId: srcId,
        turnId: "t-warm-1",
        order: 0,
        createdAt: now,
        kind: "user_message",
        text: "Investigate warm fork latency",
        mentions: [],
      });
      host.repo.saveItem({
        id: "i-warm-a1",
        agentId: srcId,
        turnId: "t-warm-1",
        order: 1,
        createdAt: now + 50,
        kind: "agent_message",
        text: "Warm fork completed rapidly",
        streaming: false,
      });
    });

    // 1. Cold fork (before prewarm) uses adapter.fork with forkOnly: true and avoids item.upserted SSE floods.
    const seqBeforeCold = host.repo.lastSeq();
    const coldRes = await host.runtime.forkAgent(srcId);
    expect(coldRes.strategy).toBe("native_head");
    expect(coldForkCalls).toBe(1);
    expect(warmForkCalls).toBe(0);
    expect(lastColdForkOnly).toBe(true);
    expect(coldClosedCount).toBe(1);
    const coldEvents = host.repo.eventsSince(seqBeforeCold);
    expect(coldEvents.some((e) => e.type === "agent.upserted" && e.agent.id === coldRes.agentId)).toBe(true);
    expect(coldEvents.some((e) => e.type === "item.upserted" && e.item.agentId === coldRes.agentId)).toBe(false);
    expect(host.repo.turns(coldRes.agentId)).toHaveLength(1);
    expect(host.repo.items(coldRes.agentId).some((i) => i.kind === "fork_marker")).toBe(true);

    // 2. Prewarm source Agent, then fork -> reuses warm session with ZERO additional cold spawns!
    const prewarmRes = host.runtime.prewarm(srcId);
    expect(prewarmRes.status).toBe("warming");
    const warmRes = await host.runtime.forkAgent(srcId);
    expect(warmRes.strategy).toBe("native_head");
    expect(warmForkCalls).toBe(1);
    expect(coldForkCalls).toBe(1);
    const warmForkedAgent = host.repo.agent(warmRes.agentId);
    expect(warmForkedAgent?.nativeRef?.nativeId).toMatch(/^thread-warm-parent-warm-/);
    expect(warmForkedAgent?.nativeRef?.nativeId).not.toBe("thread-warm-parent");

    // 3. An executor can disable warm forks when its protocol cannot transfer writer ownership.
    warmForkAllowed = false;
    await host.executors.refresh();
    const safeColdRes = await host.runtime.forkAgent(srcId);
    expect(safeColdRes.strategy).toBe("native_head");
    expect(warmForkCalls).toBe(1);
    expect(coldForkCalls).toBe(2);
    expect(host.repo.agent(safeColdRes.agentId)?.nativeRef?.nativeId).toMatch(/^thread-warm-parent-cold-/);
    expect(coldClosedCount).toBe(2);

    await host.close();
    expect(coldClosedCount).toBe(2);
  });
});
