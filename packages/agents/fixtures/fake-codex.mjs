#!/usr/bin/env node
// Fake `codex app-server`: app-server v2 JSON-RPC shapes (Codex 0.172.0). The prompt text picks a scenario.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { log, onFrames, send } from "./lib.mjs";

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_CODEX_AUTH_STATE_FILE || null;
const readAuthState = () => {
  if (!stateFile || !existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
};
const writeAuthState = (next) => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(next), "utf8");
};

if (args[0] === "login" && args[1] === "status") {
  const st = readAuthState();
  const loggedOut = st ? !st.loggedIn : Boolean(process.env.FAKE_LOGGED_OUT);
  process.stdout.write(loggedOut ? "Not logged in\n" : "Logged in using ChatGPT\n");
  process.exit(loggedOut ? 1 : 0);
}
if (args[0] === "login") {
  log({ cmd: "codex-login", argv: args });
  if (args.includes("--device-auth")) {
    process.stdout.write("Open https://auth.openai.com/codex/device and enter code ABCD-1234\n");
  } else {
    process.stdout.write(
      "Opening https://auth.openai.com/oauth/authorize?redirect_uri=http://127.0.0.1:1455/callback\n",
    );
  }
  writeAuthState({ loggedIn: true, accountId: "acct-1", email: "dev@example.com", plan: "pro" });
  process.exit(0);
}
if (args[0] === "logout") {
  log({ cmd: "codex-logout", argv: args });
  writeAuthState({ loggedIn: false });
  process.exit(0);
}

const THREAD = "019a0000-0000-7000-8000-00000000000a";
let threadId = THREAD;
let goal = null;
let terminalActive = false;
let exitDuringList = false;
let threadName = process.env.FAKE_CODEX_THREAD_NAME || null;
let turnN = 0;
let activeTurn = null;
let serverRequestId = 100;
const waiting = new Map(); // server request id -> callback(result)

function notify(method, params) {
  send({ method, params });
}

function request(method, params, callback, id = serverRequestId++) {
  waiting.set(id, callback);
  send({ id, method, params });
  return id;
}

function turnObj(id, status, error = null) {
  return {
    id,
    rootTurnId: id,
    items: [],
    itemsView: "notLoaded",
    status,
    error,
    startedAt: 1,
    completedAt: null,
    durationMs: null,
  };
}

function complete(turnId, status, error = null) {
  activeTurn = null;
  notify("turn/completed", { threadId, turn: turnObj(turnId, status, error) });
}

function scenario(text, turnId) {
  const base = { threadId, turnId };
  if (["terminals", "terminals-mixed", "terminals-foreground", "terminals-ended", "terminals-race"].includes(text)) {
    terminalActive = text !== "terminals-ended";
    exitDuringList = text === "terminals-race";
    const item = {
      type: "commandExecution",
      id: "cmd-1",
      command: "pnpm test",
      processId: "123",
      source: "unifiedExecStartup",
      status: "inProgress",
    };
    const second = { ...item, id: "cmd-2", processId: "234" };
    if (terminalActive) {
      notify("item/started", { ...base, item });
      if (text === "terminals-foreground") {
        setTimeout(() => {
          terminalActive = false;
          notify("item/completed", { ...base, item: { ...item, status: "completed", exitCode: 0 } });
          complete(turnId, "completed");
        }, 500);
        return;
      }
      notify("item/started", { ...base, item: second });
      if (text === "terminals-mixed") {
        // Codex lists both live processes, even while still awaiting the first command.
        notify("item/commandExecution/terminalInteraction", { ...base, itemId: "poll", processId: "234", stdin: "" });
        return;
      }
    } else {
      for (const command of [item, second])
        notify("item/completed", { ...base, turnId: "turn-1", item: { ...command, status: "completed" } });
    }
    complete(turnId, "completed");
    return;
  }
  if (text === "hello") {
    notify("item/started", {
      ...base,
      item: { type: "reasoning", id: "r1", summary: [], content: [] },
      startedAtMs: 1,
    });
    notify("item/reasoning/summaryTextDelta", { ...base, itemId: "r1", delta: "Thinking", summaryIndex: 0 });
    notify("item/completed", { ...base, item: { type: "reasoning", id: "r1", summary: ["Thinking"], content: [] } });
    notify("turn/plan/updated", {
      ...base,
      explanation: null,
      plan: [
        { step: "Read code", status: "completed" },
        { step: "Write code", status: "inProgress" },
        { step: "Test", status: "pending" },
      ],
    });
    const cmd = {
      type: "commandExecution",
      id: "c1",
      command: "ls",
      cwd: "/w",
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
      pluginId: null,
      scriptPath: null,
    };
    notify("item/started", { ...base, item: cmd, startedAtMs: 1 });
    notify("item/commandExecution/outputDelta", { ...base, itemId: "c1", delta: "a.txt\n" });
    notify("item/completed", {
      ...base,
      item: { ...cmd, status: "completed", aggregatedOutput: "a.txt\n", exitCode: 0 },
    });
    notify("item/agentMessage/delta", { ...base, itemId: "m1", delta: "Hel" });
    notify("item/agentMessage/delta", { ...base, itemId: "m1", delta: "lo" });
    notify("item/completed", {
      ...base,
      item: {
        type: "agentMessage",
        id: "m1",
        text: "Hello",
        phase: "final_answer",
        moderation: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      },
    });
    notify("thread/tokenUsage/updated", {
      ...base,
      tokenUsage: {
        total: {
          totalTokens: 30,
          inputTokens: 20,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningOutputTokens: 0,
        },
        last: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 200000,
      },
    });
    complete(turnId, "completed");
  } else if (text === "web search") {
    const item = { type: "webSearch", id: "search-1", query: "", action: null, results: null };
    notify("item/started", { ...base, item, startedAtMs: 1 });
    notify("item/completed", {
      ...base,
      item: {
        ...item,
        query: "Electron Linux sandbox",
        action: { type: "search", query: null, queries: ["Electron Linux sandbox", "Chromium user namespaces"] },
        results: [
          {
            type: "text_result",
            title: "Chromium Linux Sandbox",
            url: "https://example.com/linux-sandbox",
            snippet: "How Chromium isolates processes on Linux.",
          },
        ],
      },
    });
    notify("item/completed", {
      ...base,
      item: { ...item, id: "open-1", action: { type: "openPage", url: "https://example.com/linux-sandbox" } },
    });
    notify("item/completed", {
      ...base,
      item: {
        ...item,
        id: "find-1",
        action: { type: "findInPage", url: "https://example.com/linux-sandbox", pattern: "user namespaces" },
      },
    });
    complete(turnId, "completed");
  } else if (text === "approve") {
    const cmd = {
      type: "commandExecution",
      id: "c2",
      command: "rm -rf build",
      cwd: "/w",
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
      pluginId: null,
      scriptPath: null,
    };
    notify("item/started", { ...base, item: cmd, startedAtMs: 1 });
    request(
      "item/commandExecution/requestApproval",
      {
        ...base,
        kind: "command",
        itemId: "c2",
        startedAtMs: 1,
        environmentId: null,
        reason: "needs write",
        command: "rm -rf build",
        cwd: "/w",
      },
      (result) => {
        const accepted = result.decision === "accept" || result.decision === "acceptForSession";
        notify("item/completed", {
          ...base,
          item: { ...cmd, status: accepted ? "completed" : "declined", exitCode: accepted ? 0 : null },
        });
        complete(turnId, "completed");
      },
    );
  } else if (text === "approve-tiers") {
    notify("item/started", {
      ...base,
      item: {
        type: "fileChange",
        id: "fc-tier",
        changes: [{ path: "/w/src/app.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }],
      },
      startedAtMs: 1,
    });
    request(
      "item/commandExecution/requestApproval",
      {
        ...base,
        kind: "command",
        itemId: "cmd-exec",
        startedAtMs: 1,
        reason: "run tests",
        command: "pnpm test",
        cwd: "/w",
      },
      () => {
        request(
          "item/fileChange/requestApproval",
          { ...base, itemId: "fc-tier", startedAtMs: 2, reason: "edit source", grantRoot: "/w" },
          () => {
            request(
              "item/permissions/requestApproval",
              {
                ...base,
                itemId: "perm-read",
                reason: "read docs",
                permissions: { fileSystem: { read: ["/w/docs/guide.md"] } },
              },
              () => complete(turnId, "completed"),
            );
          },
        );
      },
    );
  } else if (text === "async questions" || text === "async questions and finish") {
    const item = {
      type: "agentMessage",
      id: "call_async",
      phase: "final_answer",
      delivery: "async",
      text: "Which environment?\n- Staging\n- Production\n\nWhat should the release be called?",
      questions: [
        { title: "Which environment?", options: ["Staging", "Production"] },
        { title: "What should the release be called?", options: null },
      ],
    };
    notify("item/started", { ...base, item });
    notify("item/completed", { ...base, item });
    notify("item/completed", { ...base, item });
    notify("item/completed", {
      ...base,
      item: { type: "agentMessage", id: "progress", delivery: "async", text: "Still working.", questions: null },
    });
    if (text === "async questions and finish") complete(turnId, "completed");
  } else if (text === "malformed questions") {
    const repeated = { id: "same", question: "Which?", options: null };
    request("item/tool/requestUserInput", { ...base, itemId: "malformed", questions: [repeated, repeated] }, () =>
      complete(turnId, "completed"),
    );
  } else if (text === "legacy question") {
    const id = request(
      "item/tool/requestUserInput",
      {
        ...base,
        itemId: "q-legacy",
        autoResolutionMs: 30_000,
        questions: [{ id: "answer", question: "Anything else?", options: null }],
      },
      () => {},
    );
    waiting.delete(id);
    notify("serverRequest/resolved", { threadId, requestId: id });
    complete(turnId, "completed");
  } else if (text === "log write failure") {
    const message =
      "Codex couldn't save diagnostic logs to its local database. Use /feedback with logs included before closing Codex, or run `codex doctor` for diagnostics.";
    notify("warning", { threadId: null, message });
    notify("warning", {
      message: "Codex couldn't save diagnostic logs to its local database. Run `codex doctor` for diagnostics.",
    });
    notify("warning", { threadId, message });
    notify("warning", { message: "Another warning" });
    complete(turnId, "completed");
  } else if (text === "nonblocking question") {
    notify("warning", {
      threadId,
      message: "Under-development features enabled: default_mode_request_user_input. Test path",
    });
    notify("warning", {
      threadId,
      message: "Under-development features enabled: default_mode_request_user_input, another_feature.",
    });
    request(
      "item/tool/requestUserInput",
      {
        ...base,
        itemId: "q2",
        isBlocking: false,
        autoResolutionMs: null,
        questions: [
          { id: "code", header: "Code", question: "Enter code", isSecret: true, isOther: false, options: null },
        ],
      },
      () => complete(turnId, "completed"),
    );
  } else if (text === "question" || text === "multi question") {
    request(
      "item/tool/requestUserInput",
      {
        ...base,
        itemId: "q1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "color",
            header: "Color",
            question: "Pick a color",
            isOther: true,
            isSecret: false,
            options: [
              { label: "Red", description: "warm" },
              { label: "Blue", description: "cool" },
            ],
          },
          ...(text === "multi question" ? [{ id: "notes", question: "Any notes?", options: null }] : []),
        ],
      },
      () => complete(turnId, "completed"),
    );
  } else if (text === "hang") {
    request(
      "item/fileChange/requestApproval",
      { ...base, itemId: "f1", startedAtMs: 1, reason: null, grantRoot: null },
      () => {},
    );
  } else if (text === "mixed-request-ids") {
    const numericId = request("item/fileChange/requestApproval", { ...base, itemId: "edit-1" }, () => {});
    request(
      "item/fileChange/requestApproval",
      { ...base, itemId: "edit-2" },
      () => complete(turnId, "completed"),
      String(numericId),
    );
    waiting.delete(numericId);
    notify("serverRequest/resolved", { threadId, requestId: numericId });
  } else if (text === "required-form" || text === "optional-form") {
    request(
      "mcpServer/elicitation/request",
      {
        ...base,
        environmentId: null,
        mode: "form",
        serverName: "fixture",
        message: "Enter a label",
        requestedSchema: {
          type: "object",
          properties: { label: { type: "string" } },
          required: text === "required-form" ? ["label"] : [],
        },
        _meta: null,
      },
      () => complete(turnId, "completed"),
    );
  } else if (text === "subagent-delayed-ids") {
    const call = (phase, id, tool, receivers, extra = {}) =>
      notify(`item/${phase}`, {
        ...base,
        item: {
          type: "collabAgentToolCall",
          id,
          tool,
          senderThreadId: threadId,
          receiverThreadIds: receivers,
          status: phase === "started" ? "inProgress" : "completed",
          agentsStates: {},
          ...extra,
        },
      });
    const [a, b] = ["thread-a", "thread-b"];
    call("started", "exec-a", "spawnAgent", [], { prompt: "Review A\nDetails", model: "gpt-6-luna" });
    call("started", "exec-b", "spawnAgent", [], { prompt: "Review B" });
    notify("item/started", {
      ...base,
      item: { type: "subAgentActivity", id: "activity-b", agentThreadId: b, agentPath: "/root/b", kind: "started" },
    });
    call("completed", "exec-b", "spawnAgent", [b]);
    call("completed", "exec-a", "spawnAgent", [a, a]);
    notify("item/completed", {
      threadId: a,
      turnId: "child-turn-1",
      item: { type: "agentMessage", id: "msg-a", text: "A result" },
    });
    call("started", "exec-fail", "spawnAgent", [], { prompt: "Never launched" });
    call("completed", "exec-fail", "spawnAgent", [], { status: "failed" });
    call("started", "wait-fail", "wait", [a]);
    call("completed", "wait-fail", "wait", [a], { status: "failed" });
    for (const tool of ["sendInput", "sendMessage", "listAgents", "followupTask"]) {
      call("started", tool, tool, [a, "unknown"], { prompt: "More instructions" });
      call("completed", tool, tool, [a, "unknown"], { prompt: "More instructions" });
    }
    for (const tool of ["wait", "waitAgent"]) {
      call("started", tool, tool, [a, b]);
      call("completed", tool, tool, [a, b], {
        agentsStates: {
          [a]: { status: "completed", message: "A result" },
          [b]: { status: "completed", message: "B result" },
        },
      });
    }
    for (const tool of ["closeAgent", "interruptAgent"]) {
      call("started", tool, tool, [b]);
      call("completed", tool, tool, [b], { agentsStates: { [b]: { status: "shutdown" } } });
    }
    call("started", "resume", "resumeAgent", []);
    call("completed", "resume", "resumeAgent", [a], { agentsStates: { [a]: { status: "running" } } });
    call("completed", "last", "wait", [], { agentsStates: { [a]: { status: "completed", message: "A again" } } });
    complete(turnId, "completed");
  } else if (text === "subagent-reattach") {
    const rid = "reattached";
    const call = { type: "collabAgentToolCall", id: "resume", tool: "resumeAgent", receiverThreadIds: [rid] };
    notify("item/started", { ...base, item: { ...call, status: "inProgress" } });
    notify("thread/started", { thread: { id: rid, parentThreadId: threadId, preview: "Old prompt" } });
    notify("item/completed", {
      ...base,
      item: { ...call, status: "completed", agentsStates: { [rid]: { status: "running" } } },
    });
    notify("item/completed", {
      ...base,
      item: { ...call, tool: "sendInput", id: "follow", prompt: "New brief", status: "completed" },
    });
    notify("item/completed", {
      ...base,
      item: {
        ...call,
        tool: "wait",
        id: "wait",
        status: "completed",
        agentsStates: { [rid]: { status: "completed", message: "New result" } },
      },
    });
    if (process.env.FAKE_LATE_CHILD_START) {
      notify("item/started", {
        ...base,
        item: { type: "subAgentActivity", id: "late", kind: "started", agentThreadId: rid, agentPath: "/root/audit" },
      });
    }
    complete(turnId, "completed");
  } else if (text === "subagent-followup") {
    const child = "019a0000-0000-7000-8000-0000000000bb";
    const call = { type: "collabAgentToolCall", id: "input-1", tool: "sendInput", receiverThreadIds: [child] };
    notify("item/started", { ...base, item: { ...call, prompt: "Check again", status: "inProgress" } });
    notify("item/completed", {
      ...base,
      item: {
        ...call,
        status: "completed",
        agentsStates: { [child]: { status: "completed", message: "Old result" } },
      },
    });
    notify("item/completed", {
      threadId: child,
      turnId: "child-turn-2",
      item: {
        type: "agentMessage",
        id: "cm2",
        text: "New result",
      },
    });
    notify("item/completed", {
      ...base,
      item: {
        ...call,
        id: "wait-2",
        tool: "wait",
        status: "completed",
        agentsStates: { [child]: { status: "completed", message: "New result" } },
      },
    });
    complete(turnId, "completed");
  } else if (text === "subagent-collab") {
    const childThreadId = "019a0000-0000-7000-8000-0000000000bb";
    notify("item/started", {
      ...base,
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: threadId,
        receiverThreadIds: [childThreadId],
        prompt: "Audit database migrations",
        model: "gpt-6-luna",
        agentsStates: { [childThreadId]: { status: "running", message: null } },
      },
      startedAtMs: 2,
    });
    notify("thread/started", {
      thread: {
        id: childThreadId,
        parentThreadId: threadId,
        agentNickname: "Migration Auditor",
        agentRole: "reviewer",
      },
    });
    notify("subAgentActivity", {
      threadId,
      agentThreadId: childThreadId,
      agentPath: "root/migration-auditor",
      kind: "spawned",
      summary: "Scanning migrations/",
    });
    notify("item/agentMessage/delta", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      itemId: "cm1",
      delta: "All migrations valid.",
    });
    notify("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: { type: "agentMessage", id: "cm1", text: "All migrations valid.", phase: "final_answer" },
    });
    notify("item/completed", {
      ...base,
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "wait",
        status: "completed",
        senderThreadId: threadId,
        receiverThreadIds: [childThreadId],
        agentsStates: { [childThreadId]: { status: "completed", message: "All migrations valid." } },
      },
    });
    notify("item/agentMessage/delta", { ...base, itemId: "m-parent", delta: "Migration check passed." });
    notify("item/completed", {
      ...base,
      item: { type: "agentMessage", id: "m-parent", text: "Migration check passed.", phase: "final_answer" },
    });
    complete(turnId, "completed");
  } else if (text === "subagent-activity-hydrate") {
    const childThreadId = process.env.FAKE_REOPEN_CHILD
      ? "019a0000-0000-7000-8000-0000000000bb"
      : "019a0000-0000-7000-8000-0000000000dd";
    // Root thread self-activity (`/root`) must be ignored and never projected as a phantom subagent.
    notify("item/started", {
      ...base,
      item: {
        type: "subAgentActivity",
        id: "act-root",
        agentThreadId: threadId,
        agentPath: "/root",
        model: "gpt-6-luna",
        kind: "started",
      },
    });
    notify("item/started", {
      ...base,
      item: {
        type: "subAgentActivity",
        id: "act-1",
        agentThreadId: childThreadId,
        agentPath: "/root/read_witness",
        model: "gpt-6-luna",
        kind: "started",
      },
    });
    notify("item/started", {
      ...base,
      item: {
        type: "collabAgentToolCall",
        id: "wait-1",
        tool: "wait",
        status: "inProgress",
        senderThreadId: threadId,
        receiverThreadIds: [],
        prompt: null,
        agentsStates: {},
      },
    });
    notify("item/started", {
      ...base,
      item: {
        type: "subAgentActivity",
        id: "act-2",
        agentThreadId: childThreadId,
        agentPath: "/root/read_witness",
        model: "gpt-6-luna",
        kind: "completed",
      },
    });
    notify("item/completed", {
      ...base,
      item: {
        type: "subAgentActivity",
        id: "act-2",
        agentThreadId: childThreadId,
        agentPath: "/root/read_witness",
        model: "gpt-6-luna",
        kind: "completed",
      },
    });
    notify("item/completed", {
      ...base,
      item: {
        type: "collabAgentToolCall",
        id: "wait-1",
        tool: "wait",
        status: "completed",
        senderThreadId: threadId,
        receiverThreadIds: [],
        prompt: null,
        agentsStates: {},
      },
    });
    notify("item/agentMessage/delta", { ...base, itemId: "m-parent-2", delta: "Witness confirmed." });
    notify("item/completed", {
      ...base,
      item: { type: "agentMessage", id: "m-parent-2", text: "Witness confirmed.", phase: "final_answer" },
    });
    complete(turnId, "completed");
  } else if (text === "crash") {
    notify("item/agentMessage/delta", { ...base, itemId: "m9", delta: "partial" });
    setTimeout(() => process.exit(3), 20);
  } else if (text === "fail-auth") {
    complete(turnId, "failed", {
      message: "401 Unauthorized",
      codexErrorInfo: "unauthorized",
      additionalDetails: null,
      misalignment: null,
    });
  } else if (text === "stale-usage-interrupt") {
    // Wait until turn/interrupt arrives, then replay stale inherited tokenUsage before turn/completed.
  } else if (text === "auto-compact") {
    const report = (totalTokens, inputTokens, outputTokens, lastTotal, id = turnId) =>
      notify("thread/tokenUsage/updated", {
        ...base,
        turnId: id,
        tokenUsage: {
          total: { totalTokens },
          last: { inputTokens, outputTokens, totalTokens: lastTotal },
          modelContextWindow: 475000,
        },
      });
    const item = { type: "contextCompaction", id: "cmp-1" };
    report(387521, 386660, 861, 387521);
    notify("item/started", { ...base, item });
    report(387521, 386660, 861, 387521);
    report(775042, 386660, 861, 387521);
    report(775042, 0, 0, 6198);
    report(775042, 0, 0, 123, "wrong-turn");
    notify("item/completed", { ...base, item });
    notify("thread/compacted", base);
    notify("item/started", { ...base, item: { ...item, id: "cmp-2" } });
    notify("item/completed", { ...base, item: { ...item, id: "cmp-2" } });
    complete(turnId, "completed");
    report(775042, 0, 0, 4200);
  } else if (text === "wrong-turn-usage") {
    notify("thread/tokenUsage/updated", {
      threadId,
      turnId: "turn-other",
      tokenUsage: {
        total: {
          totalTokens: 999,
          inputTokens: 900,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 99,
          reasoningOutputTokens: 0,
        },
        last: {
          totalTokens: 999,
          inputTokens: 900,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 99,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 200000,
      },
    });
    notify("item/agentMessage/delta", { ...base, itemId: "m-real", delta: "ok" });
    notify("item/completed", { ...base, item: { type: "agentMessage", id: "m-real", text: "ok" } });
    notify("thread/tokenUsage/updated", {
      ...base,
      tokenUsage: {
        total: {
          totalTokens: 171735,
          inputTokens: 170212,
          cachedInputTokens: 137856,
          cacheWriteInputTokens: 0,
          outputTokens: 1523,
          reasoningOutputTokens: 710,
        },
        last: {
          totalTokens: 120,
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 20,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 200000,
      },
    });
    // Replay unchanged total (should be dropped).
    notify("thread/tokenUsage/updated", {
      ...base,
      tokenUsage: {
        total: {
          totalTokens: 171735,
          inputTokens: 170212,
          cachedInputTokens: 137856,
          cacheWriteInputTokens: 0,
          outputTokens: 1523,
          reasoningOutputTokens: 710,
        },
        last: {
          totalTokens: 120,
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 20,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 200000,
      },
    });
    complete(turnId, "completed");
  } else if (text === "title-flow") {
    const childThreadId = "019a0000-0000-7000-8000-0000000000cc";
    threadName = "Debug SQLite Lock";
    notify("thread/name/updated", { threadId, threadName });
    // Duplicate notification must be deduplicated by the adapter.
    notify("thread/name/updated", { threadId, threadName });
    notify("thread/started", {
      thread: { id: childThreadId, parentThreadId: threadId, agentNickname: "Worker", agentRole: "explorer" },
    });
    notify("thread/name/updated", { threadId: childThreadId, threadName: "Inspect Index Queries" });
    complete(turnId, "completed");
  } else {
    complete(turnId, "completed");
  }
}

onFrames((frame) => {
  if (frame.method && frame.id === undefined) return; // client notifications (initialized)
  if (!frame.method) {
    const callback = waiting.get(frame.id);
    waiting.delete(frame.id);
    callback?.(frame.result ?? {});
    return;
  }
  const { id, method, params } = frame;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "fake/0.172.0", codexHome: "/tmp/codex", platformFamily: "unix", platformOs: "macos" });
    case "experimentalFeature/list":
      if (process.env.FAKE_TURN_SETTINGS === "slow")
        return setTimeout(() => reply({ data: [{ name: "step_model_switching" }] }), 1_300);
      if (process.env.FAKE_TURN_SETTINGS === "busy") return send({ id, error: { code: -32000, message: "busy" } });
      if (process.env.FAKE_TURN_SETTINGS === "legacy")
        return send({ id, error: { code: -32601, message: "unknown experimentalFeature/list" } });
      return reply({ data: process.env.FAKE_TURN_SETTINGS ? [{ name: "step_model_switching" }] : [] });
    case "config/read":
      if (process.env.FAKE_CODEX_USER_INPUT === "unsupported")
        return send({ id, error: { code: -32601, message: "unknown config/read" } });
      return reply({
        config: {
          model: process.env.FAKE_CONFIG_MODEL,
          model_reasoning_effort: process.env.FAKE_CONFIG_EFFORT,
          features:
            process.env.FAKE_TURN_SETTINGS === "off"
              ? { step_model_switching: false }
              : process.env.FAKE_CODEX_USER_INPUT === "off"
                ? { default_mode_request_user_input: false }
                : {},
        },
      });
    case "account/read": {
      if (process.env.FAKE_PROFILE_ACCOUNT) {
        return reply({ account: { type: "chatgpt", email: process.env.FAKE_PROFILE_ACCOUNT, planType: "pro" } });
      }
      const st = readAuthState();
      if (st) {
        if (!st.loggedIn) return reply({ account: null });
        return reply({
          account: {
            type: st.type ?? "chatgpt",
            email: st.email ?? "dev@example.com",
            planType: st.plan ?? "pro",
          },
        });
      }
      if (process.env.FAKE_LOGGED_OUT) return reply({ account: null });
      return send({ id, error: { code: -32601, message: "method not found" } });
    }
    case "model/list":
      return reply({
        data: [
          {
            id: "m-a",
            model: "m-a",
            displayName: "Model A",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "" },
              { reasoningEffort: "medium", description: "" },
            ],
          },
          {
            id: "m-hidden",
            model: "m-hidden",
            displayName: "Hidden",
            hidden: !process.env.FAKE_CONFIG_MODEL,
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [],
          },
        ],
        nextCursor: null,
      });
    case "hooks/list": {
      const sourcePath = "/<session-flags>/config.toml";
      const hook = {
        key: `${sourcePath}:session_start:0:0`,
        source: "sessionFlags",
        sourcePath,
        eventName: "sessionStart",
        handlerType: "command",
        command: "printf witness",
        matcher: "",
        timeoutSec: 6,
        async: false,
        enabled: true,
        currentHash: `sha256:${"a".repeat(64)}`,
      };
      const foreign = { ...hook, source: "project", sourcePath: "/fixture/.codex/config.toml" };
      const wrongKey = { ...hook, key: "/fixture/.codex/config.toml:session_start:0:0" };
      return reply({
        data: [{ cwd: params.cwds[0], hooks: process.env.FAKE_WRONG_HOOK_KEY ? [foreign, wrongKey] : [foreign, hook] }],
      });
    }
    case "thread/start":
      if (process.env.FAKE_MANAGED_PREFERENCES)
        return send({
          id,
          error: { code: -32600, message: "failed to load configuration: Failed to synchronize managed preferences" },
        });
      if (process.env.FAKE_CODEX_PRE_TITLE) {
        notify("thread/name/updated", { threadId, threadName: process.env.FAKE_CODEX_PRE_TITLE });
      }
      return reply({
        thread: { id: threadId, ...(threadName ? { name: threadName } : {}) },
        model: params.model ?? process.env.FAKE_THREAD_MODEL ?? "m-a",
        reasoningEffort: process.env.FAKE_THREAD_EFFORT ?? null,
        approvalPolicy: params.approvalPolicy,
      });
    case "thread/resume":
      if (params.threadId === "busy")
        return send({ id, error: { code: -32600, message: "thread busy already has an active writer" } });
      if (params.threadId === "missing")
        return send({ id, error: { code: -32600, message: "no rollout found for thread id missing" } });
      threadId = params.threadId;
      if (process.env.FAKE_CODEX_RESUME_TERMINALS) {
        terminalActive = true;
        return reply({ thread: { id: threadId, status: { type: process.env.FAKE_CODEX_RESUME_TERMINALS } } });
      }
      return reply({ thread: { id: threadId, ...(threadName ? { name: threadName } : {}) } });
    case "thread/fork":
      if (params.threadId === "missing")
        return send({ id, error: { code: -32600, message: "no rollout found for thread id missing" } });
      if (process.env.FAKE_CODEX_DUPLICATE_FORK_ID) {
        threadId = params.threadId;
        return reply({ thread: { id: threadId, ...(threadName ? { name: threadName } : {}) } });
      }
      threadId = `${params.threadId}-fork`;
      return reply({
        thread: { id: threadId, ...(threadName ? { name: threadName } : {}) },
        model: params.model ?? "m-a",
        approvalPolicy: params.approvalPolicy,
      });
    case "thread/backgroundTerminals/list":
      if (!terminalActive) return reply({ data: [], nextCursor: null });
      if (exitDuringList && params.cursor) {
        exitDuringList = false;
        // Page one is now stale. The second exit belongs to another process.
        for (const [call, pid] of [
          ["cmd-1", "123"],
          ["cmd-2", "999"],
        ])
          notify("item/completed", {
            threadId,
            turnId: "turn-1",
            item: { type: "commandExecution", id: call, processId: pid, status: "completed" },
          });
      }
      return reply(
        params.cursor
          ? { data: [{ itemId: "cmd-2", processId: "234" }], nextCursor: null }
          : { data: [{ itemId: "cmd-1", processId: "123", command: "pnpm test" }], nextCursor: "page2" },
      );
    case "thread/goal/get": {
      if (process.env.FAKE_GOAL_RACE) {
        const stale = { threadId, objective: "old", status: "paused", tokensUsed: 12, timeUsedSeconds: 1 };
        notify("thread/goal/updated", { threadId, goal: { ...stale, status: "invalid" } });
        notify("thread/goal/updated", { threadId, goal: { ...stale, threadId: "another" } });
        notify("thread/goal/updated", { threadId, goal: { ...stale, objective: "new", updatedAt: 2 } });
        notify("thread/goal/updated", { threadId, goal: { ...stale, updatedAt: 1 } });
        notify("thread/goal/cleared", { threadId: "another" });
        return reply({ goal: stale });
      }
      return reply({ goal });
    }
    case "thread/goal/set": {
      if (process.env.FAKE_GOAL_DELAYED_ECHO && goal) notify("thread/goal/updated", { threadId, goal });
      goal = { tokensUsed: 0, timeUsedSeconds: 0, tokenBudget: null, ...goal, ...params };
      if (process.env.FAKE_GOAL_PUSH_FIRST) notify("thread/goal/updated", { threadId, goal });
      if (process.env.FAKE_GOAL_INVALID) return reply({ goal: { ...goal, tokensUsed: -1 } });
      if (process.env.FAKE_GOAL_STARTED_FIRST) {
        activeTurn = `turn-${++turnN}`;
        notify("turn/started", { threadId, turn: turnObj(activeTurn, "inProgress") });
        notify("turn/started", { threadId, turn: turnObj("foreign", "inProgress") });
        notify("item/agentMessage/delta", { threadId, turnId: "foreign", itemId: "other", delta: "late" });
        notify("turn/completed", { threadId, turn: turnObj("foreign", "completed") });
        reply({ goal });
        notify("thread/goal/updated", { threadId, goal });
        return;
      }
      reply({ goal });
      if (!process.env.FAKE_GOAL_DELAYED_ECHO) notify("thread/goal/updated", { threadId, goal });
      if (params.status === "active" && !activeTurn) {
        activeTurn = `turn-${++turnN}`;
        notify("turn/started", { threadId, turn: turnObj(activeTurn, "inProgress") });
        if (process.env.FAKE_GOAL_HYDRATE) {
          scenario("subagent-activity-hydrate", activeTurn);
          if (process.env.FAKE_GOAL_HYDRATE === "continue") {
            activeTurn = `turn-${++turnN}`;
            notify("turn/started", { threadId, turn: turnObj(activeTurn, "inProgress") });
          }
          return;
        }
        complete(activeTurn, "completed");
        if (process.env.FAKE_GOAL_REPLAY) {
          notify("turn/started", { threadId, turn: turnObj("turn-1", "inProgress") });
          notify("turn/completed", { threadId, turn: turnObj("turn-1", "completed") });
          notify("turn/started", { turn: turnObj("no-thread", "inProgress") });
          notify("turn/completed", { threadId, turn: turnObj("unannounced", "completed") });
        }
      }
      return;
    }
    case "thread/goal/clear":
      goal = null;
      notify("thread/goal/cleared", { threadId });
      return reply({ cleared: true });
    case "thread/name/set":
      threadName = params.name;
      reply({});
      notify("thread/name/updated", { threadId: params.threadId ?? threadId, threadName: params.name });
      return;
    case "thread/sample": {
      if (process.env.FAKE_CODEX_SAMPLE_REJECT_EFFORT && params.effort) {
        return send({ id, error: { code: -32602, message: "unsupported reasoning effort for model" } });
      }
      if (!process.env.FAKE_CODEX_SAMPLE_TITLE) {
        return send({ id, error: { code: -32601, message: "method not found: thread/sample" } });
      }
      const delayMs = Number(process.env.FAKE_CODEX_SAMPLE_DELAY_MS || "0");
      const respond = () =>
        reply({
          responseId: "resp-sample-1",
          sourceTurnId: params.expectedTurnId ?? activeTurn ?? "turn-1",
          text: process.env.FAKE_CODEX_SAMPLE_TITLE,
          inputTokens: 120,
          cachedInputTokens: 100,
          outputTokens: 8,
        });
      if (delayMs > 0) setTimeout(respond, delayMs);
      else respond();
      return;
    }
    case "thread/list":
      return reply({
        data: [
          {
            id: threadId,
            name: threadName ?? "Codex Thread Name",
            cwd: params?.cwd ?? "/w",
            updatedAt: 1700000000,
          },
        ],
        nextCursor: null,
      });
    case "turn/start": {
      const turnId = `turn-${++turnN}`;
      activeTurn = turnId;
      reply({ turn: turnObj(process.env.FAKE_CODEX_OMIT_START_TURN_ID ? "" : turnId, "inProgress") });
      notify("turn/started", {
        threadId,
        turn: turnObj(process.env.FAKE_CODEX_OMIT_START_TURN_ID ? "" : turnId, "inProgress"),
      });
      if (process.env.FAKE_STEER_BOUNDARY) {
        notify("item/started", { threadId, turnId, item: { type: "userMessage", id: "original", clientId: null } });
      }
      const text = params.input?.[0]?.text ?? "";
      setTimeout(() => scenario(text, turnId), 5);
      return;
    }
    case "thread/turns/list": {
      if (params.threadId === "reattached") {
        if (process.env.FAKE_HISTORY_CLOCK === "fallback")
          return send({ id, error: { code: -32601, message: "method not found" } });
        const turn = (name, completedAt) => ({
          id: name,
          completedAt,
          status: "completed",
          items: [{ type: "agentMessage", id: name, text: name }],
        });
        if (process.env.FAKE_HISTORY_CLOCK === "stale")
          return reply({ data: [turn("Old result", null)], nextCursor: null });
        return reply({
          data: [
            turn("New result", Math.floor(Date.now() / 1000)),
            turn(
              "Old result",
              process.env.FAKE_HISTORY_CLOCK === "missing"
                ? null
                : process.env.FAKE_HISTORY_CLOCK === "same"
                  ? Math.floor(Date.now() / 1000)
                  : 1,
            ),
          ],
          nextCursor: null,
        });
      }
      if (!process.env.FAKE_PAGED_CHILD) return send({ id, error: { code: -32601, message: "method not found" } });
      const older = params.cursor === "older";
      return reply({
        data: [
          {
            id: older ? "older" : "recent",
            status: "completed",
            items: [
              {
                type: "agentMessage",
                id: older ? "old-item" : "recent-item",
                text: older ? "Previous child turn" : "Newest child turn",
              },
            ],
          },
        ],
        nextCursor: older ? null : "older",
      });
    }
    case "thread/read":
      if (params.threadId === "reattached") {
        return reply({
          thread: {
            turns: ["Old result", "New result"].map((text) => ({
              id: text,
              status: "completed",
              items: [{ type: "agentMessage", id: text, text }],
            })),
          },
        });
      }
      return reply({
        thread: {
          id: params.threadId,
          turns: [
            {
              id: "child-turn-1",
              status: "completed",
              items: [
                { type: "userMessage", id: "cu1", text: "Read witness.txt and report value" },
                {
                  type: "commandExecution",
                  id: "ce1",
                  command: "cat witness.txt",
                  status: "completed",
                  aggregatedOutput: "OK\n",
                  exitCode: 0,
                },
                { type: "agentMessage", id: "cm1", text: "Hydrated child message" },
              ],
            },
          ],
        },
      });
    case "turn/settings/update":
      if (process.env.FAKE_NO_TURN_SETTINGS) return send({ id, error: { code: -32601, message: "method not found" } });
      return reply({
        status: params.turnId === activeTurn && !process.env.FAKE_ENDED_TURN ? "applied" : "targetUnavailable",
      });
    case "turn/steer":
      if (process.env.FAKE_STEER_BOUNDARY) {
        const base = { threadId, turnId: activeTurn };
        const start = (item) => notify("item/started", { ...base, item });
        const delta = (itemId) => notify("item/agentMessage/delta", { ...base, itemId, delta: itemId });
        const user = { type: "userMessage", id: "correction", clientId: params.clientUserMessageId };
        const answer = { type: "agentMessage", phase: "final_answer" };
        start({ ...answer, id: "older" });
        start({ ...user, clientId: "another" });
        start({ ...answer, id: "unrelated" });
        delta("unrelated");
        start(user);
        delta("older");
        delta("no-start");
        start({ ...answer, id: "fresh" });
        delta("fresh");
        notify("item/completed", { ...base, item: { ...answer, id: "fresh", text: "fresh" } });
      }
      return reply({ turnId: params.expectedTurnId });
    case "turn/interrupt": {
      reply({});
      for (const [rid] of waiting) {
        waiting.delete(rid);
        notify("serverRequest/resolved", { threadId, requestId: rid });
      }
      if (process.env.FAKE_REPLAY_USAGE_ON_INTERRUPT && activeTurn) {
        notify("thread/tokenUsage/updated", {
          threadId,
          turnId: activeTurn,
          tokenUsage: {
            total: {
              totalTokens: 171615,
              inputTokens: 170112,
              cachedInputTokens: 137856,
              cacheWriteInputTokens: 0,
              outputTokens: 1503,
              reasoningOutputTokens: 710,
            },
            last: {
              totalTokens: 31582,
              inputTokens: 31384,
              cachedInputTokens: 30976,
              cacheWriteInputTokens: 0,
              outputTokens: 198,
              reasoningOutputTokens: 144,
            },
            modelContextWindow: 258400,
          },
        });
      }
      if (activeTurn) complete(activeTurn, "interrupted");
      return;
    }
    case "skills/extraRoots/set":
      return reply({});
    case "skills/list":
      return reply({
        data: [
          {
            cwd: params?.cwds?.[0] ?? "/w",
            skills: [
              {
                name: "ramulus-review",
                description: "Inspect repository changes for risks",
                shortDescription: "Inspect risks",
                path: "/trusted/skills/ramulus-review/SKILL.md",
                scope: "repo",
                enabled: true,
              },
              {
                name: "disabled-skill",
                description: "Should be skipped",
                path: "/trusted/skills/disabled/SKILL.md",
                scope: "user",
                enabled: false,
              },
            ],
            errors: [],
          },
        ],
      });
    case "review/start": {
      const turnId = `turn-${++turnN}`;
      activeTurn = turnId;
      reply({ turn: turnObj(turnId, "inProgress"), reviewThreadId: threadId });
      notify("turn/started", { threadId, turn: turnObj(turnId, "inProgress") });
      setTimeout(() => {
        notify("item/completed", {
          threadId,
          turnId,
          item: {
            type: "exitedReviewMode",
            id: `rev-${turnId}`,
            review: `Review summary for ${params?.target?.type ?? "uncommittedChanges"}`,
          },
        });
        complete(turnId, "completed");
      }, 5);
      return;
    }
    case "account/login/start": {
      log({ rpc: "account/login/start", params });
      const loginId = `login-${Date.now()}`;
      if (params?.type === "apiKey") {
        writeAuthState({ loggedIn: true, type: "apiKey", email: null, plan: "api" });
        return reply({ type: "apiKey" });
      }
      if (params?.type === "chatgptDeviceCode") {
        reply({
          loginId,
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "CDEX-9042",
          expiresAt: Date.now() + 300_000,
        });
        if (process.env.FAKE_CODEX_AUTO_COMPLETE_LOGIN !== "0") {
          setTimeout(() => {
            writeAuthState({ loggedIn: true, type: "chatgpt", email: "device@example.com", plan: "pro" });
            notify("account/login/completed", { loginId, success: true });
          }, 25);
        }
        return;
      }
      reply({
        loginId,
        authUrl: "https://auth.openai.com/oauth/authorize?redirect_uri=http://127.0.0.1:1455/callback",
      });
      if (process.env.FAKE_CODEX_AUTO_COMPLETE_LOGIN !== "0") {
        setTimeout(() => {
          writeAuthState({ loggedIn: true, type: "chatgpt", email: "oauth@example.com", plan: "plus" });
          notify("account/login/completed", { loginId, success: true });
        }, 25);
      }
      return;
    }
    case "account/login/cancel":
      log({ rpc: "account/login/cancel", params });
      return reply({ cancelled: true });
    case "accountSession/switch":
      log({ rpc: "accountSession/switch", params });
      writeAuthState({
        loggedIn: true,
        type: "chatgpt",
        accountId: params?.accountId,
        email: `${params?.accountId}@example.com`,
        plan: "team",
      });
      return reply({ ok: true });
    case "account/logout":
      log({ rpc: "account/logout" });
      writeAuthState({ loggedIn: false });
      return reply({ ok: true });
    default:
      log({ unknown: method });
      return send({ id, error: { code: -32601, message: `unknown ${method}` } });
  }
});
