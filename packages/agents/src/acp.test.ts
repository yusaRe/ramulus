import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, PermissionMode } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AcpAgentConfig,
  acpCapabilities,
  createAcpAdapter,
  geminiConfig,
  normalizeAcpPromptUsage,
  opencodeConfig,
  withDefaultAgentEnv,
} from "./acp.ts";
import { additionalAcpAgents, parseDevinModelsCatalogEfforts } from "./acp-agents.ts";
import {
  acpCatalogEnvironment,
  acpCatalogWithDetails,
  extractThoughtLevelOptions,
  findFastConfig,
  nativeEffortValue,
  normalizeEffortOptions,
  selectConfig,
} from "./internal/acp-catalog.ts";
import { AGY_API_KEY_MODE_ENV } from "./internal/acp-discovery.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { getAgentManifest } from "./registry.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

// Inline effort discovery must be deterministic even on a saturated test host.
vi.mock(import("node:os"), async (original) => ({
  ...(await original()),
  loadavg: vi.fn<typeof loadavg>(() => [0, 0, 0]),
}));

const sessions: AgentSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function open(
  config: AcpAgentConfig = geminiConfig,
  mode: PermissionMode = "ask",
  extra: NodeJS.ProcessEnv = {},
  model: string | null = null,
) {
  const fx = fixtureEnv(config.id, "fake-acp.mjs", extra);
  const adapter = createAcpAdapter(config, { env: fx.env });
  const session = await adapter.start(startOptions(fx.dir, { permissionMode: mode, model }));
  sessions.push(session);
  return { fx, adapter, session, events: new EventLog(session) };
}

function requireAcpAgent(id: string): AcpAgentConfig {
  const found = additionalAcpAgents.find((a) => a.id === id);
  if (!found) throw new Error(`Missing ACP agent config: ${id}`);
  return found;
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("ACP adapter", () => {
  it("reports Goose's native missing-provider response as a setup requirement", async () => {
    const config = additionalAcpAgents.find(({ id }) => id === "goose");
    if (!config) throw new Error("Goose is unavailable in the ACP registry");
    const fx = fixtureEnv("goose", "fake-acp.mjs", { FAKE_GOOSE_CONFIG_REQUIRED: "1", FAKE_ACP_DELETE: "1" });
    expect(await createAcpAdapter(config, { env: fx.env }).probe()).toMatchObject({ status: "needs-login" });
  });

  it("reads the selected OpenCode model's native effort options in the requested workspace without prompting", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    expect(await adapter.modelEffortOptions?.(fx.dir, "m2")).toEqual({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
    });
    expect(fx.inbound()).toMatchObject([
      { method: "initialize" },
      { method: "session/new", params: { cwd: fx.dir, mcpServers: [] } },
      { method: "session/set_config_option", params: { sessionId: "sess-1", configId: "model", value: "m2" } },
      { method: "session/delete", params: { sessionId: "sess-1" } },
    ]);
  });

  it("probes OpenCode models and the current model's effort, then deletes the discovery session", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
    const readiness = await createAcpAdapter(opencodeConfig, { env: fx.env }).probe();
    expect(readiness).toMatchObject({
      status: "ready",
      models: [
        { id: "m1", label: "M1", efforts: ["low"], defaultEffort: "low", isDefault: true },
        { id: "m2", label: "M2", efforts: [], defaultEffort: null, isDefault: false },
      ],
    });
    expect(fx.inbound().map(({ method }) => method)).toEqual(["initialize", "session/new", "session/delete"]);
    expect(fx.inbound().at(-1)?.params).toEqual({ sessionId: "sess-1" });
  });

  it("keeps Gemini mode acknowledgements out of replies without removing matching user-requested text", async () => {
    const { session, events } = await open(geminiConfig, "read-only", {
      FAKE_ACP_MODE_ECHO: "1",
      FAKE_ACP_MODES_JSON: JSON.stringify({
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      }),
      FAKE_ACP_MESSAGE: "[MODE_UPDATE] plan",
    });
    expect(events.of("text.delta")).toHaveLength(0);
    await session.send(text("Repeat the marker"));
    await events.waitFor("turn.done");
    expect(events.of("text.delta").map((e) => e.delta)).toEqual(["[MODE_UPDATE] plan"]);
  });

  it("restricts scheduled read-only OMP to native read and question tools without entering plan mode", async () => {
    const fx = fixtureEnv("omp", "fake-acp.mjs", {
      FAKE_ACP_MODES_JSON: JSON.stringify({
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      }),
      FAKE_ACP_MESSAGE: "Done",
    });
    const adapter = createAcpAdapter(requireAcpAgent("omp"), { env: fx.env });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "read-only", turnOrigin: "schedule" }));
    sessions.push(session);
    const events = new EventLog(session);
    expect(fx.argv()).toEqual(["acp", "--approval-mode=always-ask", "--no-tools", "--tools=read,grep,glob,ask"]);
    expect(fx.inbound().some((f) => f.method === "session/set_mode")).toBe(false);
    await session.send(text("Read status"));
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(session.needsResumeForTurn?.("schedule", "read-only")).toBe(false);
    expect(session.needsResumeForTurn?.("user", "read-only")).toBe(true);
    expect(await session.setPermissionMode?.("ask")).toBe(false);
  });

  it("uses Gemini's native list, retains its current model and reports native auth required", async () => {
    const fx = fixtureEnv("gemini", "fake-acp.mjs", {
      FAKE_ACP_CURRENT_MODEL: "gateway/current",
      GEMINI_CLI_HOME: "/nonexistent",
    });
    const adapter = createAcpAdapter(geminiConfig, { env: fx.env });
    expect(await adapter.probe()).toMatchObject({
      status: "ready",
      models: [
        { id: "gateway/current", isDefault: true },
        { id: "m1", isDefault: false },
      ],
    });
    const auth = createAcpAdapter(geminiConfig, { env: { ...fx.env, FAKE_AUTH_REQUIRED: "1" } });
    expect(await auth.probe()).toMatchObject({ status: "needs-login", models: [] });
  });

  it("recognizes camelCase thought selectors without treating permission or sandbox switches as effort", () => {
    const toggle = { id: "thinking", name: "Thinking", currentValue: false, type: "boolean" as const };
    expect(
      extractThoughtLevelOptions([
        { ...toggle, category: "_permission" },
        { ...toggle, category: "sandbox" },
      ]).efforts,
    ).toEqual([]);
    const option = {
      id: "reasoningEffort",
      name: "Effort",
      type: "select" as const,
      currentValue: "high",
      options: ["high", "low"].map((value) => ({ value, name: value })),
    };
    expect(extractThoughtLevelOptions([option])).toMatchObject({ efforts: ["low", "high"], defaultEffort: "high" });
    expect(
      acpCatalogWithDetails([], {
        currentModelId: "m1",
        availableModels: [
          {
            modelId: "m1",
            _meta: {
              reasoningEfforts: ["low", { value: "high", default: true }],
            },
          },
        ],
      }).models,
    ).toMatchObject([{ id: "m1", efforts: ["low", "high"], defaultEffort: "high" }]);
  });

  it("keeps each model's own efforts when the default is requested last during prewarming", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    const levels: Record<string, unknown> = {};
    expect(
      await adapter.prewarmModelEfforts?.({
        models: ["m2", "m1"],
        onBatch: (batch) => Object.assign(levels, batch),
      }),
    ).toEqual({ complete: true });
    expect(levels).toMatchObject({ m1: { efforts: ["low"] }, m2: { efforts: ["medium", "high"] } });
  });

  it("leaves an ignored model switch unprobed instead of caching the previous model's levels", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1", FAKE_ACP_IGNORE_CONFIG: "model" });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    const levels: Record<string, unknown> = {};
    expect(
      await adapter.prewarmModelEfforts?.({
        models: ["m2", "m1"],
        onBatch: (batch) => Object.assign(levels, batch),
      }),
    ).toEqual({ complete: false });
    expect(levels).not.toHaveProperty("m2");
    expect(levels.m1).toMatchObject({ efforts: ["low"] });
  });

  it("switches a warm ACP session's model, then applies the matching effort before the next prompt", async () => {
    const { fx, session, events } = await open(opencodeConfig, "auto", {}, "m1");
    expect(await session.configureModel?.({ model: "m2", effort: "high" }, { model: "m1", effort: "low" })).toBe(true);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(fx.inbound().slice(-3)).toMatchObject([
      { method: "session/set_config_option", params: { sessionId: "sess-1", configId: "model", value: "m2" } },
      { method: "session/set_config_option", params: { sessionId: "sess-1", configId: "m2-effort", value: "high" } },
      { method: "session/prompt", params: { sessionId: "sess-1" } },
    ]);
  });

  it("exposes a named default effort and sends the Agent's empty value when restoring it", async () => {
    const { fx, adapter, session } = await open(
      opencodeConfig,
      "auto",
      {
        FAKE_ACP_DELETE: "1",
        FAKE_ACP_EMPTY_EFFORT: "1",
      },
      "m1",
    );
    const readiness = await adapter.probe();
    expect(readiness.models.find((model) => model.isDefault)).toMatchObject({
      efforts: ["auto", "low"],
      defaultEffort: "auto",
    });
    await session.configureModel?.({ model: "m1", effort: "low" }, { model: "m1", effort: null });
    await session.configureModel?.({ model: "m1", effort: "auto" }, { model: "m1", effort: "low" });
    expect(fx.inbound().filter(({ method }) => method === "session/set_config_option")).toMatchObject([
      { params: { configId: "m1-effort", value: "low" } },
      { params: { configId: "m1-effort", value: "" } },
    ]);
  });
  it("declares capabilities from the per-Agent mode, configOption, and launchMode maps", () => {
    const byId = (id: string) => {
      const found = [opencodeConfig, geminiConfig, ...additionalAcpAgents].find((c) => c.id === id);
      if (!found) throw new Error(`missing ACP config: ${id}`);
      return acpCapabilities(found).permissionModes;
    };
    expect(byId("gemini")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("opencode")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("copilot")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("cline")).toEqual(["read-only", "ask", "full"]);
    expect(byId("grok")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("qoder")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("goose")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("omp")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("deepseek-harness")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("devin")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(byId("agy")).toEqual(["read-only", "ask", "auto", "full"]);
    expect(acpCapabilities(geminiConfig)).toMatchObject({
      questions: false,
      plans: true,
      resume: true,
      fork: false,
      forkFromTurn: false,
      forkMaterialization: "eager",
    });
  });

  it("initializes without client fs/terminal capabilities and creates a session", async () => {
    const { fx, session } = await open(geminiConfig, "ask", {}, "m2");
    expect(session.nativeRef()).toEqual({ executor: "gemini", nativeId: "sess-1" });
    const inbound = fx.inbound();
    expect(inbound.find((f) => f.method === "initialize")?.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} }, compaction: {} },
      },
    });
    expect(inbound.find((f) => f.method === "session/new")?.params).toMatchObject({ mcpServers: [] });
    // "ask" is Gemini's current "default" mode: no switch needed.
    expect(inbound.some((f) => f.method === "session/set_mode")).toBe(false);
    expect(inbound.find((f) => f.method === "session/set_config_option")?.params).toEqual({
      sessionId: "sess-1",
      configId: "model",
      value: "m2",
    });
    expect(fx.argv()).toEqual(["--acp"]);
  });

  it("maps permission modes to session/set_mode", async () => {
    const { fx } = await open(geminiConfig, "auto");
    expect(fx.inbound().find((f) => f.method === "session/set_mode")?.params).toEqual({
      sessionId: "sess-1",
      modeId: "autoEdit",
    });
  });

  it("keeps the confirmed current model even when the Agent omits it from the switchable models", async () => {
    const model = "gateway/custom-model";
    const { fx } = await open(geminiConfig, "ask", { FAKE_ACP_CURRENT_MODEL: model }, model);
    expect(fx.inbound().map((frame) => frame.method)).toEqual(["initialize", "session/new"]);
  });

  it("rejects an unavailable model when it is neither active nor switchable", async () => {
    const fx = fixtureEnv("gemini", "fake-acp.mjs", { FAKE_ACP_CURRENT_MODEL: "gateway/custom-model" });
    const adapter = createAcpAdapter(geminiConfig, { env: fx.env });
    const start = adapter.start(startOptions(fx.dir, { model: "gateway/unknown" })).then((session) => session.close());
    await expect(start).rejects.toMatchObject({ code: "model_unavailable" });
    expect(fx.inbound().map((frame) => frame.method)).toEqual(["initialize", "session/new"]);
  });

  it("selects effort from the configuration returned after switching models", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs");
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto", model: "m2", effort: "high" }));
    sessions.push(session);
    const writes = fx.inbound().filter((frame) => frame.method === "session/set_config_option");
    expect(writes.map((frame) => frame.params)).toEqual([
      { sessionId: "sess-1", configId: "model", value: "m2" },
      { sessionId: "sess-1", configId: "m2-effort", value: "high" },
    ]);
  });

  it.each([
    ["model", "high", "model_unavailable", ["model"]],
    ["m2-effort", "high", "unsupported", ["model", "m2-effort"]],
    // Unmappable non-canonical effort is rejected against m2's refreshed configOptions without sending m2-effort.
    ["none", "invalid-tier", "unsupported", ["model"]],
  ])("rejects unconfirmed or stale configuration (%s, %s)", async (ignored, effort, code, configIds) => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_IGNORE_CONFIG: ignored });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    const result = adapter.start(startOptions(fx.dir, { permissionMode: "auto", model: "m2", effort }));
    await expect(result.then((session) => session.close())).rejects.toMatchObject({ code });
    const writes = fx.inbound().filter((frame) => frame.method === "session/set_config_option");
    expect(writes.map((frame) => frame.params)).toMatchObject(configIds.map((configId) => ({ configId })));
  });

  it("rejects an unsupported negotiated ACP version before creating a session", async () => {
    const fx = fixtureEnv("gemini", "fake-acp.mjs", { FAKE_ACP_PROTOCOL_VERSION: "2" });
    const adapter = createAcpAdapter(geminiConfig, { env: fx.env });
    const start = adapter.start(startOptions(fx.dir)).then((session) => session.close());
    await expect(start).rejects.toMatchObject({ code: "protocol_error" });
    expect(fx.inbound().map((f) => f.method)).toEqual(["initialize"]);
  });

  it("rejects a permission mode the Agent cannot express", async () => {
    const clineConfig = requireAcpAgent("cline");
    const clineFx = fixtureEnv("cline", "fake-acp.mjs");
    await expect(
      createAcpAdapter(clineConfig, { env: clineFx.env }).start(startOptions(clineFx.dir, { permissionMode: "auto" })),
    ).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("streams message, thought, tool with diff, plan and usage updates", async () => {
    const { fx, session, events } = await open(opencodeConfig, "auto");
    expect(fx.argv()).toEqual(["acp"]);
    await session.send(text("hello"));
    expect(await events.waitFor("turn.done")).toEqual({ type: "turn.done", status: "completed", message: null });
    expect(events.events.map((e) => e.type)).toEqual([
      "session.ref",
      "reasoning.delta",
      "reasoning.done",
      "text.delta",
      "text.delta",
      "text.done",
      "tool.started",
      "tool.done",
      "plan.updated",
      "usage",
      "text.delta",
      "text.done",
      "turn.done",
    ]);
    const texts = events.of("text.done");
    expect(texts[0]?.text).toBe("Hello world");
    expect(texts[1]?.text).toBe("Done.");
    expect(texts[0]?.key).not.toBe(texts[1]?.key);
    expect(events.of("tool.started")[0]).toMatchObject({
      callId: "call-1",
      toolKind: "edit",
      locations: [{ path: "/w/a.ts", line: 3 }],
    });
    expect(events.of("tool.done")[0]).toMatchObject({
      status: "completed",
      diffs: [{ path: "/w/a.ts", oldText: "a", newText: "b" }],
    });
    expect(events.of("plan.updated")[0]?.entries).toEqual([
      { text: "Step one", status: "completed" },
      { text: "Step two", status: "in_progress" },
    ]);
    expect(fx.inbound().find((f) => f.method === "session/prompt")?.params).toEqual({
      sessionId: "sess-1",
      prompt: [{ type: "text", text: "hello" }],
    });
  });

  it.each([
    ["proceed_once", "completed"],
    ["cancel", "failed"],
  ])("answers session/request_permission with the Agent's option %s", async (optionId, toolStatus) => {
    const { fx, session, events } = await open();
    await session.send(text("approve"));
    const request = await events.waitFor("permission.requested");
    expect(request).toMatchObject({
      toolCallId: "call-2",
      title: "Run rm",
      riskView: {
        riskTier: "high_risk",
        command: "rm x",
      },
    });
    expect(request.riskView?.technicalDetail).toContain('"command": "rm x"');
    expect(request.options).toEqual([
      { id: "proceed_once", label: "Allow", kind: "allow_once" },
      { id: "proceed_always", label: "Allow for this session", kind: "allow_always" },
      { id: "cancel", label: "Reject", kind: "reject_once" },
    ]);
    await expect(session.answer(request.requestId, { kind: "permission", optionId: "unknown" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.id === 1000 && !f.method)).toEqual({
      jsonrpc: "2.0",
      id: 1000,
      result: { outcome: { outcome: "selected", optionId } },
    });
    expect(events.of("tool.done")[0]?.status).toBe(toolStatus);
  });

  it("enriches ACP permission.requested events with structured riskView across read, write, execute, and high_risk", async () => {
    const { session, events } = await open();
    await session.send(text("approve-tiers"));
    const seen: Array<{
      toolCallId: string | null;
      riskView: unknown;
      options: Array<{ id: string; label: string; kind: string }>;
    }> = [];
    for (let i = 0; i < 4; i++) {
      await EventLog.until(() => events.of("permission.requested").length === i + 1);
      const req = events.of("permission.requested")[i];
      if (!req) throw new Error(`Missing permission.requested event #${i}`);
      seen.push({ toolCallId: req.toolCallId, riskView: req.riskView, options: req.options });
      await session.answer(req.requestId, { kind: "permission", optionId: "proceed_once" });
    }
    await events.waitFor("turn.done");
    expect(seen[0]?.riskView).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/README.md"],
    });
    expect(seen[0]?.options).toEqual([
      { id: "proceed_once", label: "Allow once", kind: "allow_once" },
      { id: "cancel", label: "Deny", kind: "reject_once" },
    ]);
    expect(seen[1]?.riskView).toMatchObject({
      riskTier: "write",
      actionKind: "edit_file",
      targetPaths: ["/w/src/app.ts"],
    });
    expect(seen[2]?.riskView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
      cwd: "/w",
    });
    expect(seen[3]?.riskView).toMatchObject({
      riskTier: "high_risk",
      actionKind: "delete_file",
      targetPaths: ["/w/legacy.ts"],
    });
  });

  it("cancels with session/cancel, answering the open request as cancelled", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    const request = await events.waitFor("permission.requested");
    await session.cancel();
    expect(await events.waitFor("request.cancelled")).toEqual({
      type: "request.cancelled",
      requestId: request.requestId,
    });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    const inbound = fx.inbound();
    expect(inbound.find((f) => f.method === "session/cancel")?.params).toEqual({ sessionId: "sess-1" });
    expect(inbound.find((f) => f.id === 1000 && !f.method)).toMatchObject({
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(inbound.findIndex((f) => f.method === "session/cancel")).toBeLessThan(
      inbound.findIndex((f) => f.id === 1000 && !f.method),
    );
  });

  it("loads a session by native id without re-emitting replayed history", async () => {
    const fx = fixtureEnv("gemini", "fake-acp.mjs");
    const adapter = createAcpAdapter(geminiConfig, { env: fx.env });
    const session = await adapter.resume({ executor: "gemini", nativeId: "sess-old" }, startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);
    expect(session.nativeRef()?.nativeId).toBe("sess-old");
    expect(fx.inbound().find((f) => f.method === "session/load")?.params).toMatchObject({ sessionId: "sess-old" });
    await session.send(text("other"));
    await events.waitFor("turn.done");
    expect(events.of("text.delta")).toHaveLength(0);
    await expect(
      adapter.resume({ executor: "gemini", nativeId: "missing" }, startOptions(fx.dir)),
    ).rejects.toMatchObject({
      code: "session_expired",
    });
  });

  it("prefers session/resume when the Agent advertises it", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_RESUME: "1" });
    const session = await createAcpAdapter(opencodeConfig, { env: fx.env }).resume(
      { executor: "opencode", nativeId: "sess-9" },
      startOptions(fx.dir, { permissionMode: "auto" }),
    );
    sessions.push(session);
    expect(fx.inbound().find((f) => f.method === "session/resume")?.params).toMatchObject({ sessionId: "sess-9" });
    expect(fx.inbound().some((f) => f.method === "session/load")).toBe(false);
  });

  it("keeps a failed DNS lookup inside an AGY auth response distinct from sign-out", async () => {
    const config = additionalAcpAgents.find(({ id }) => id === "agy")!;
    const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_AUTH_DNS: "1" });
    const adapter = createAcpAdapter(config, { env: fx.env });
    await expect(adapter.start(startOptions(fx.dir))).rejects.toMatchObject({
      code: "network_error",
      retryable: true,
    });
  });

  it("maps authRequired on session creation to auth_required", async () => {
    const fx = fixtureEnv("gemini", "fake-acp.mjs", { FAKE_AUTH_REQUIRED: "1" });
    const adapter = createAcpAdapter(geminiConfig, { env: fx.env });
    await expect(adapter.start(startOptions(fx.dir))).rejects.toMatchObject({
      code: "auth_required",
    });
    await expect(adapter.listCommands!(fx.dir)).rejects.toMatchObject({ code: "auth_required" });
  });

  it("turns a process exit mid-turn into one transport_lost error", async () => {
    const { session, events } = await open();
    await session.send(text("crash"));
    expect(await events.waitFor("error")).toMatchObject({ code: "transport_lost" });
    await events.waitEnd();
    expect(events.of("error")).toHaveLength(1);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("withdraws the request and ends the turn if ACP closes while the child stays alive", async () => {
    const { session, events } = await open();
    await session.send(text("disconnect"));
    const request = await events.waitFor("permission.requested");
    expect(await events.waitFor("error", 2_000)).toMatchObject({ code: "transport_lost" });
    await events.waitEnd();
    expect(events.events.slice(-2)).toEqual([
      { type: "request.cancelled", requestId: request.requestId },
      expect.objectContaining({ type: "error", code: "transport_lost" }),
    ]);
    await expect(session.send(text("hello"))).rejects.toMatchObject({ code: "transport_lost" });
  });

  it("captures available_commands_update emitted BEFORE session/new replies (Copilot CLI ordering) and via listCommands", async () => {
    const fxPre = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_PRE_COMMANDS: "1", FAKE_ACP_DELETE: "1" });
    const adapterPre = createAcpAdapter(opencodeConfig, { env: fxPre.env });

    // listCommands captures pre-response commands and cleans up disposable session via session/delete.
    const listed = await adapterPre.listCommands!(fxPre.dir);
    expect(listed.map((c) => c.name)).toEqual(["init", "plan"]);
    expect(listed[1]?.argumentHint).toBe("<topic>");
    expect(fxPre.inbound().some((f) => f.method === "session/delete")).toBe(true);

    // Live session buffers pre-response frame and flushes `commands.updated` right after session/new resolves.
    const session = await adapterPre.start(startOptions(fxPre.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    const cmdEv = await events.waitFor("commands.updated");
    expect(cmdEv.commands.map((c) => c.name)).toEqual(["init", "plan"]);

    // Post-response available_commands_update also works in listCommands.
    const fxPost = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_POST_COMMANDS: "1" });
    const adapterPost = createAcpAdapter(opencodeConfig, { env: fxPost.env });
    const listedPost = await adapterPost.listCommands!(fxPost.dir);
    expect(listedPost.map((c) => c.name)).toEqual(["init", "plan"]);
  });

  it("scopes discovery to the new session and waits for a populated snapshot after an empty startup frame", async () => {
    const { fx, session, events, adapter } = await open(opencodeConfig, "auto", {
      FAKE_ACP_FOREIGN: "1",
      FAKE_ACP_EMPTY_FIRST: "1",
      FAKE_ACP_POST_COMMANDS: "1",
    });
    await EventLog.until(() => events.of("commands.updated").length === 2);
    expect(events.of("commands.updated").map(({ commands }) => commands.map((cmd) => cmd.name))).toEqual([
      [],
      ["init", "plan"],
    ]);
    expect(events.of("session.title")).toHaveLength(0);
    expect(await session.listDiscoveredSkills?.()).toEqual([]);
    expect((await adapter.listCommands!(fx.dir)).map((cmd) => cmd.name)).toEqual(["init", "plan"]);
  });

  it("distinguishes an empty catalog from a missing snapshot and never adopts a foreign one", async () => {
    const { adapter, fx, events, session } = await open(opencodeConfig, "auto", { FAKE_ACP_FOREIGN: "1" });
    await Promise.all([
      expect(adapter.listCommands!(fx.dir)).rejects.toMatchObject({ code: "protocol_error", retryable: true }),
      expect(adapter.listCommands!(fx.dir, { env: { FAKE_ACP_EMPTY_FIRST: "1" } })).resolves.toEqual([]),
    ]);
    expect(events.of("commands.updated")).toHaveLength(0);
    expect(events.of("session.title")).toHaveLength(0);
    expect(await session.listDiscoveredSkills?.()).toEqual([]);
  });

  it("recognizes only a verified Hermes gateway and preserves explicit goal overrides", async () => {
    const config = requireAcpAgent("hermes");
    const menu = ["compress", "steer", "queue"].map((name) => ({ name, description: name }));
    const fx = fixtureEnv(config.id, "fake-acp.mjs", {
      FAKE_ACP_NAME: "hermes-agent",
      FAKE_VERSION: "1.0.2",
      FAKE_ACP_PRE_COMMANDS: "1",
      FAKE_ACP_COMMANDS_JSON: JSON.stringify(menu),
      FAKE_ACP_DELETE: "1",
    });
    const adapter = createAcpAdapter({ ...config, probeLogin: async () => ({ state: "ready" }) }, { env: fx.env });
    expect((await adapter.probe()).capabilities).toMatchObject({ questions: true, steer: false });
    const listed = await adapter.listCommands!(fx.dir);
    expect(listed.at(-1)).toMatchObject({
      name: "goal",
      source: "agent_builtin",
      execution: "prompt",
      goalActions: ["status", "pause", "resume", "clear", "stop", "done"],
    });
    expect(await adapter.listCommands!(fx.dir, { env: { FAKE_VERSION: "1.0.1" } })).toHaveLength(menu.length);
    expect(await adapter.listCommands!(fx.dir, { env: { FAKE_ACP_NAME: "other" } })).toHaveLength(menu.length);
    const custom = await adapter.listCommands!(fx.dir, {
      env: {
        FAKE_ACP_COMMANDS_JSON: JSON.stringify([...menu, { name: "skill:goal", description: "My skill" }]),
      },
    });
    expect(custom.filter((cmd) => cmd.name === "goal")).toEqual([expect.objectContaining({ source: "agent_skill" })]);
    expect(custom.at(-1)?.goalActions).toBeUndefined();
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    expect((await events.waitFor("commands.updated")).commands).toEqual(listed);
  });

  it("projects native Grok and CodeBuddy goal state updates and executes native pause/resume controls", async () => {
    const grok = requireAcpAgent("grok");
    const grokFx = fixtureEnv(grok.id, "fake-acp.mjs", { FAKE_ACP_GOAL_ECHO: "grok" });
    const grokAdapter = createAcpAdapter(
      { ...grok, probeLogin: async () => ({ state: "ready" }) },
      { env: grokFx.env },
    );
    expect((await grokAdapter.probe()).capabilities?.goalState).toBe(true);
    const grokSession = await grokAdapter.start(startOptions(grokFx.dir, { permissionMode: "auto" }));
    sessions.push(grokSession);
    const grokEvents = new EventLog(grokSession);
    await grokSession.send(text("goal-grok"));
    await grokEvents.waitFor("turn.done");
    expect(grokEvents.of("goal.updated").at(-1)?.goal).toMatchObject({
      objective: "Ship Grok feature",
      status: "active",
      tokensUsed: 210,
      controls: { pause: true, resume: true, clear: true, edit: false, refresh: true },
    });
    const grokPaused = await grokSession.updateGoal!({ kind: "pause" });
    expect(grokPaused).toMatchObject({ status: "paused" });
    await grokSession.updateGoal!({ kind: "resume" });
    expect(await grokEvents.waitFor("turn.nativeAnchor")).toMatchObject({ goalContinuation: true });
    await EventLog.until(() => grokEvents.of("turn.done").length === 2);

    const cb = requireAcpAgent("codebuddy");
    const cbFx = fixtureEnv(cb.id, "fake-acp.mjs", { FAKE_ACP_GOAL_ECHO: "codebuddy" });
    const cbAdapter = createAcpAdapter({ ...cb, probeLogin: async () => ({ state: "ready" }) }, { env: cbFx.env });
    expect((await cbAdapter.probe()).capabilities?.goalState).toBe(true);
    const cbSession = await cbAdapter.start(startOptions(cbFx.dir, { permissionMode: "auto" }));
    sessions.push(cbSession);
    const cbEvents = new EventLog(cbSession);
    const initReq = cbFx.inbound().find((f) => f.method === "initialize");
    expect(
      (initReq?.params as { clientCapabilities?: { _meta?: Record<string, unknown> } })?.clientCapabilities?._meta,
    ).toMatchObject({
      "codebuddy.ai": { goalSnapshotReplay: true },
    });
    await cbSession.send(text("goal-codebuddy"));
    await cbEvents.waitFor("turn.done");
    expect(cbEvents.of("goal.updated").at(-1)?.goal).toMatchObject({
      objective: "Verify CodeBuddy tests",
      status: "active",
      controls: { pause: true, resume: true, clear: true, edit: true },
    });
    const cbPaused = await cbSession.updateGoal!({ kind: "pause" });
    expect(cbPaused).toMatchObject({ status: "paused" });
  });

  it("advertises verified Goose /grind alongside /goal with native off action", async () => {
    const goose = requireAcpAgent("goose");
    const fx = fixtureEnv(goose.id, "fake-acp.mjs", {
      FAKE_ACP_PRE_COMMANDS: "1",
      FAKE_ACP_COMMANDS_JSON: JSON.stringify([
        { name: "goal", description: "Set session goal (clear with /goal off)" },
        { name: "grind", description: "Keep grinding until tests pass (stop with /grind off)" },
      ]),
    });
    const adapter = createAcpAdapter({ ...goose, probeLogin: async () => ({ state: "ready" }) }, { env: fx.env });
    const listed = await adapter.listCommands!(fx.dir);
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "goal", goalActions: ["off"] }),
        expect.objectContaining({ name: "grind", goalActions: ["off"] }),
      ]),
    );
  });

  it("keeps a native slash command at byte zero and defers the one-shot library header", async () => {
    const config = requireAcpAgent("goose");
    const gooseModes = JSON.stringify({
      currentModeId: "approve",
      availableModes: [
        { id: "approve", name: "Approve" },
        { id: "smart_approve", name: "Smart Approve" },
        { id: "auto", name: "Auto" },
      ],
    });
    const fx = fixtureEnv(config.id, "fake-acp.mjs", { FAKE_ACP_MODES_JSON: gooseModes });
    const session = await createAcpAdapter(config, { env: fx.env }).start(
      startOptions(fx.dir, {
        permissionMode: "ask",
        library: {
          directory: join(fx.dir, "lib"),
          guidanceScenario: "default",
          instructions: "Workspace header",
          skills: [],
          servers: [],
          hooks: [],
        },
      }),
    );
    sessions.push(session);
    const events = new EventLog(session);
    const prompts = ["/goal -- Check Case", "/goal status", "ordinary text", "follow up"];
    for (const [index, prompt] of prompts.entries()) {
      await session.send(text(prompt));
      await EventLog.until(() => events.of("turn.done").length > index);
    }
    const wire = fx
      .inbound()
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => (params as { prompt: { text: string }[] }).prompt[0]?.text);
    expect(wire).toEqual([prompts[0], prompts[1], expect.stringContaining("Workspace header"), prompts[3]]);
    expect(wire[2]).toContain(prompts[2]);
  });

  it("routes simultaneous Hermes clarification forms, fallback choices and permission requests independently", async () => {
    const { session, fx, events } = await open(requireAcpAgent("hermes"), "auto", {
      FAKE_ACP_NAME: "hermes-agent",
      FAKE_VERSION: "1.0.2",
    });
    await session.send(text("parallel-clarify"));
    await EventLog.until(() => events.of("question.requested").length === 2);
    const permission = await events.waitFor("permission.requested");
    const form = events.of("question.requested").find((e) => e.questions[0]?.id === "answer");
    const choice = events.of("question.requested").find((e) => e.questions[0]?.id === "clarify-41");
    expect(form?.questions[0]).toMatchObject({ id: "answer", multiSelect: true });
    expect(choice?.questions[0]).toMatchObject({ id: "clarify-41", prompt: "Pick a companion" });
    await expect(session.answer(form!.requestId, { kind: "permission", optionId: "accept" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await expect(
      session.answer(choice!.requestId, { kind: "question", answers: { unrelated: ["Cat"] } }),
    ).rejects.toMatchObject({ code: "protocol_error" });
    await session.answer(permission.requestId, { kind: "permission", optionId: "deny" });
    await session.answer(choice!.requestId, { kind: "question", answers: { "clarify-41": ["Cat"] } });
    await session.answer(form!.requestId, { kind: "question", answers: { answer: ["red", "blue"] } });
    await expect(session.answer(form!.requestId, { kind: "question", answers: {} })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await events.waitFor("turn.done");
    expect(
      fx
        .inbound()
        .filter((f) => !f.method)
        .sort((a, b) => Number(a.id) - Number(b.id)),
    ).toMatchObject([
      { id: 1000, result: { action: "cancel" } },
      { id: 1001, result: { action: "accept", content: { answer: ["red", "blue"] } } },
      { id: 1002, result: { outcome: { outcome: "selected", optionId: "choice-0" } } },
      { id: 1003, result: { outcome: { outcome: "selected", optionId: "deny" } } },
    ]);
  });

  it("falls back per image when one image cannot be inlined", async () => {
    const { session, fx, events } = await open(geminiConfig, "ask", { FAKE_ACP_IMAGE: "1" });
    const good = join(fx.dir, "a.png");
    const missing = join(fx.dir, "b.png");
    writeFileSync(good, "png");
    await session.send({
      ...text("look"),
      attachments: [good, missing].map((filePath, idx) => ({
        id: `img${idx}`,
        kind: "image",
        name: `${idx}.png`,
        mime: "image/png",
        sha256: "a".repeat(64),
        size: 3,
        filePath,
      })),
    });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.method === "session/prompt")?.params).toMatchObject({
      prompt: [
        { type: "text", text: `look\n\n[Attached image: ${missing}]` },
        { type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") },
      ],
    });
  });

  it("does not offer resume if the handshake has no session operations", async () => {
    const config = requireAcpAgent("omp");
    const fx = fixtureEnv(config.id, "fake-acp.mjs", { FAKE_ACP_NO_SESSIONS: "1" });
    const adapter = createAcpAdapter({ ...config, probeLogin: async () => ({ state: "ready" }) }, { env: fx.env });
    expect((await adapter.probe()).capabilities).toMatchObject({ resume: false, fork: false, nativeSessions: false });
  });

  it("awaits confirmed compaction, applies summary patches and never completes a failed or cancelled update", async () => {
    const { session, events } = await open(opencodeConfig, "auto");
    await expect(session.compact!("failed")).rejects.toThrow("Compaction failed");
    await expect(session.compact!("cancelled")).rejects.toThrow(/cancelled/);
    await expect(session.compact!("in_progress")).rejects.toThrow(/did not confirm/);
    await expect(session.compact!()).rejects.toThrow(/did not confirm/);
    expect(events.of("context.compacted")).toHaveLength(0);
    const compact = session.compact!("completed");
    await expect(session.send(text("overlap"))).rejects.toMatchObject({ code: "invalid_request" });
    await compact;
    expect(events.of("context.compacted")).toEqual([
      { type: "context.compacted", summary: "Keep tests", tokensBefore: null, tokensAfter: null },
    ]);
  });

  it("does not treat a user skill called compact as a native context operation", async () => {
    const { fx, session } = await open(opencodeConfig, "auto", {
      FAKE_ACP_PRE_COMMANDS: "1",
      FAKE_ACP_COMMANDS_JSON: JSON.stringify([{ name: "skill:compact", description: "Custom compact" }]),
    });
    await expect(session.compact!()).rejects.toMatchObject({ code: "unsupported" });
    expect(fx.inbound().some(({ method }) => method === "session/prompt")).toBe(false);
  });

  it("handles session/fork success, unsupported error, and duplicate sessionId rejection", async () => {
    // Supported fork via session/fork produces a distinct native sessionId.
    const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_FORK: "1" });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    if (!adapter.fork) throw new Error("acp fork unavailable");
    const forked = await adapter.fork(
      { executor: "opencode", nativeId: "sess-1" },
      startOptions(fx.dir, { permissionMode: "auto" }),
    );
    sessions.push(forked);
    expect(forked.nativeRef()).toEqual({ executor: "opencode", nativeId: "sess-1-fork" });
    expect(fx.inbound().find((f) => f.method === "session/fork")?.params).toEqual({
      sessionId: "sess-1",
      cwd: fx.dir,
      mcpServers: [],
    });

    // Without sessionCapabilities.fork, fork rejects with unsupported and never invokes session/fork.
    const unsupFx = fixtureEnv("opencode", "fake-acp.mjs");
    await expect(
      createAcpAdapter(opencodeConfig, { env: unsupFx.env }).fork?.(
        { executor: "opencode", nativeId: "sess-1" },
        startOptions(unsupFx.dir, { permissionMode: "auto" }),
      ),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(unsupFx.inbound().some((f) => f.method === "session/fork")).toBe(false);

    // Duplicate sessionId returned by session/fork is strictly rejected.
    const dupFx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_FORK: "1", FAKE_ACP_DUPLICATE_FORK_ID: "1" });
    await expect(
      createAcpAdapter(opencodeConfig, { env: dupFx.env }).fork?.(
        { executor: "opencode", nativeId: "sess-1" },
        startOptions(dupFx.dir, { permissionMode: "auto" }),
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("supports warm in-session forkSession and lightweight forkOnly without MCP/mode/model round-trips", async () => {
    // 1. Warm session forkSession() sends session/fork with empty mcpServers on the already-open process.
    const warmFx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_FORK: "1" });
    const warmAdapter = createAcpAdapter(opencodeConfig, { env: warmFx.env });
    const warmSession = await warmAdapter.start(startOptions(warmFx.dir, { permissionMode: "auto" }));
    sessions.push(warmSession);
    const parentRef = warmSession.nativeRef();
    expect(parentRef).toBeTruthy();
    expect(warmSession.forkSession).toBeTypeOf("function");
    const warmForked = await warmSession.forkSession!(parentRef!, { cwd: warmFx.dir });
    expect(warmForked.executor).toBe("opencode");
    expect(warmForked.nativeId).not.toBe(parentRef!.nativeId);
    expect(warmFx.inbound().filter((f) => f.method === "initialize")).toHaveLength(1);
    expect(warmFx.inbound().find((f) => f.method === "session/fork")?.params).toEqual({
      sessionId: parentRef!.nativeId,
      cwd: warmFx.dir,
      mcpServers: [],
    });

    // 2. Cold forkOnly skips MCP servers, set_mode, and set_model / set_config_option.
    const coldFx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_FORK: "1" });
    const coldAdapter = createAcpAdapter(opencodeConfig, { env: coldFx.env });
    const coldForked = await coldAdapter.fork!(
      { executor: "opencode", nativeId: "sess-cold" },
      {
        ...startOptions(coldFx.dir, { permissionMode: "auto", model: "m-2" }),
        forkOnly: true,
        library: {
          directory: coldFx.dir,
          instructions: "Standby rules",
          guidanceScenario: "default",
          skills: [],
          hooks: [],
          servers: [
            {
              name: "slow-mcp",
              server: {
                transport: "stdio",
                command: "npx",
                args: ["-y", "slow-server"],
                env: [],
              },
            },
          ],
        },
      },
    );
    sessions.push(coldForked);
    expect(coldForked.nativeRef()).toEqual({ executor: "opencode", nativeId: "sess-cold-fork" });
    expect(coldFx.inbound().find((f) => f.method === "session/fork")?.params).toEqual({
      sessionId: "sess-cold",
      cwd: coldFx.dir,
      mcpServers: [],
    });
    expect(coldFx.inbound().some((f) => f.method === "session/set_mode")).toBe(false);
    expect(coldFx.inbound().some((f) => f.method === "session/set_model")).toBe(false);
    expect(coldFx.inbound().some((f) => f.method === "session/set_config_option")).toBe(false);
  });

  it.each(["agy", "deepseek-harness", "omp"] as const)(
    "publishes %s models and closes and removes its private catalog and command sessions",
    async (id) => {
      const config = additionalAcpAgents.find((entry) => entry.id === id);
      if (!config) throw new Error(`Missing ACP configuration for ${id}`);
      const fx = fixtureEnv(id, "fake-acp.mjs", {
        FAKE_ACP_CLOSE: "1",
        FAKE_ACP_DISCOVERY: id,
        FAKE_ACP_PRE_COMMANDS: "1",
        FAKE_ACP_FORK: "1",
        DEEPSEEK_API_KEY: "test-key",
        OPENAI_API_KEY: "test-key",
      });
      const home = join(fx.dir, "native-home");
      const agy = join(home, ".gemini", "antigravity-cli");
      const profile = join(fx.dir, "selected-agy-profile");
      mkdirSync(agy, { recursive: true });
      mkdirSync(profile);
      writeFileSync(join(home, ".gemini", "jetski-standalone-oauth-token"), "fixture");
      writeFileSync(join(profile, "antigravity-oauth-token"), "fixture");
      writeFileSync(join(home, ".credentials.yaml"), "fixture");
      const adapter = createAcpAdapter(config, {
        env: { ...fx.env, HOME: home, DSH_HOME: home, OMP_AGENT_DIR: home, ANTIGRAVITY_APP_DATA_DIR: agy },
      });
      const probed = await adapter.probe();
      expect(probed).toMatchObject({
        status: "ready",
        capabilities: {
          modelCatalog: true,
          fork: true,
          ...(id === "deepseek-harness" ? { modelEffortOptions: false } : {}),
        },
        models: [
          { id: "m1", efforts: ["low"], isDefault: true },
          id === "deepseek-harness" ? { id: "m2", efforts: ["medium", "high"], defaultEffort: "medium" } : { id: "m2" },
        ],
      });
      const args = id === "agy" ? [`--app_data_dir=${profile}`] : [];
      expect((await adapter.listCommands?.(fx.dir, { extraArgs: args }))?.map((command) => command.name)).toEqual([
        "init",
        "plan",
      ]);
      const expectedMethods =
        id === "deepseek-harness"
          ? [
              "initialize",
              "session/new",
              "session/set_config_option",
              "session/close",
              "initialize",
              "session/new",
              "session/close",
            ]
          : ["initialize", "session/new", "session/close", "initialize", "session/new", "session/close"];
      expect(fx.inbound().map(({ method }) => method)).toEqual(expectedMethods);
      expect(fx.inbound().filter(({ method }) => method === "session/new")[1]?.params).toEqual({
        cwd: fx.dir,
        mcpServers: [],
      });
      const staged = fx
        .log()
        .flatMap((frame) => (frame.discovery ? [frame.discovery as { nativeHome: string; copiedInput: boolean }] : []));
      expect(staged).toHaveLength(2);
      expect(staged[0]?.nativeHome).not.toBe(staged[1]?.nativeHome);
      for (const { nativeHome, copiedInput } of staged) {
        expect(nativeHome).not.toBe(home);
        expect(nativeHome).not.toBe(agy);
        expect(nativeHome).not.toBe(profile);
        expect(existsSync(nativeHome)).toBe(false);
        expect(copiedInput).toBe(id !== "omp");
      }
    },
  );

  it("defers optional effort lookups under load while keeping the native catalog", async () => {
    const config = requireAcpAgent("deepseek-harness");
    const fx = fixtureEnv(config.id, "fake-acp.mjs", { DEEPSEEK_API_KEY: "test-key", FAKE_ACP_CLOSE: "1" });
    vi.mocked(loadavg).mockReturnValueOnce([Number.MAX_SAFE_INTEGER, 0, 0]);
    expect(await createAcpAdapter(config, { env: fx.env }).probe()).toMatchObject({
      status: "ready",
      capabilities: { modelEffortOptions: true },
      models: [
        { id: "m1", efforts: ["low"] },
        { id: "m2", efforts: [] },
      ],
    });
    expect(fx.inbound().map(({ method }) => method)).toEqual(["initialize", "session/new", "session/close"]);
  });

  it("reaps isolated discovery storage after a close rejection or abort during session creation", async () => {
    const config = additionalAcpAgents.find(({ id }) => id === "omp");
    if (!config) throw new Error("Oh My Pi is unavailable in the ACP registry");
    const fx = fixtureEnv("omp", "fake-acp.mjs", {
      FAKE_ACP_CLOSE: "1",
      FAKE_ACP_CLOSE_ERROR: "1",
      FAKE_ACP_DISCOVERY: "omp",
      OPENAI_API_KEY: "test-key",
    });
    const env = { ...fx.env, HOME: fx.dir, OMP_AGENT_DIR: fx.dir };
    expect((await createAcpAdapter(config, { env }).probe()).models).toHaveLength(2);
    expect(fx.inbound().at(-1)?.method).toBe("session/close");
    const controller = new AbortController();
    const adapter = createAcpAdapter(config, { env: { ...env, FAKE_ACP_DISCOVERY_STALL: "1" } });
    const pending = adapter.listCommands?.(fx.dir, { signal: controller.signal });
    if (!pending) throw new Error("Missing command discovery");
    try {
      await EventLog.until(() => fx.log().filter(({ discovery }) => discovery).length === 2);
    } finally {
      controller.abort();
      expect(await pending).toEqual([]);
    }
    const launches = fx.log().filter(({ argv }) => Array.isArray(argv));
    expect(launches).toHaveLength(2);
    for (const launch of launches) {
      const argv = launch.argv as string[];
      const path = argv[argv.indexOf("--session-dir") + 1];
      expect(path && existsSync(path)).toBe(false);
    }
  });

  it.each([
    ["kilo", "SQLITE_BUSY"],
    ["minimax-code", "SQLITE_LOCKED_SHAREDCACHE"],
    ["cline", "SQLITE_BUSY_SNAPSHOT"],
  ] as const)("retries a busy %s index without opening a second native writer", async (id, code) => {
    const fx = fixtureEnv(id, "fake-acp.mjs", { FAKE_ACP_LIST: "1" });
    const adapter = createAcpAdapter(requireAcpAgent(id), { env: fx.env });
    const locked = Object.assign(new Error("private database path"), { code });
    const queryReadOnlySqlite = vi.fn(() => [{ id: "native", cwd: fx.dir, title: "Saved" }]);
    queryReadOnlySqlite.mockImplementationOnce(() => {
      throw locked;
    });
    expect(await adapter.listNativeSessions?.(fx.dir, { queryReadOnlySqlite })).toMatchObject([
      { executor: id, nativeId: "native", title: "Saved" },
    ]);
    expect(queryReadOnlySqlite).toHaveBeenCalledTimes(2);
    queryReadOnlySqlite.mockImplementation(() => {
      throw locked;
    });
    await expect(adapter.listNativeSessions?.(fx.dir, { queryReadOnlySqlite })).rejects.toMatchObject({
      retryable: true,
      message: expect.not.stringContaining("private database path"),
    });
    expect(queryReadOnlySqlite).toHaveBeenCalledTimes(4);
    expect(fx.log()).toEqual([]);
  });

  it("keeps the ACP session list fallback for an older native schema", async () => {
    const fx = fixtureEnv("cline", "fake-acp.mjs", { FAKE_ACP_LIST: "1" });
    const adapter = createAcpAdapter(requireAcpAgent("cline"), { env: fx.env });
    await adapter.listNativeSessions?.(fx.dir, {
      queryReadOnlySqlite() {
        throw Object.assign(new Error("missing column"), { code: "SQLITE_ERROR" });
      },
    });
    expect(fx.inbound().some((f) => f.method === "session/list")).toBe(true);
  });

  it.each(["qoder", "devin"])("reuses the parallel %s handshake when login needs attention", async (id) => {
    const fx = fixtureEnv(id, "fake-acp.mjs", { FAKE_ACP_IMAGE: "1" });
    const config = requireAcpAgent(id);
    const enrich = vi.fn(async () => null);
    const adapter = createAcpAdapter(
      {
        ...config,
        probeLogin: async () => {
          await EventLog.until(() => fx.inbound().some((f) => f.method === "initialize"));
          return { state: "needs-login" };
        },
        enrichCatalogEfforts: enrich,
      },
      { env: fx.env },
    );
    expect(await adapter.probe()).toMatchObject({ status: "needs-login", capabilities: { imageInput: true } });
    expect(fx.inbound().map((f) => f.method)).toEqual(["initialize"]);
    expect(enrich).not.toHaveBeenCalled();
    for (const launch of fx.log().filter((f) => f.cwd)) expect(existsSync(String(launch.cwd))).toBe(false);
  });

  it("cancels parallel discovery even when the login check ignores cancellation", async () => {
    const fx = fixtureEnv("devin", "fake-acp.mjs");
    const controller = new AbortController();
    const login = new Promise<never>(() => {});
    const adapter = createAcpAdapter(
      { ...requireAcpAgent("devin"), probeLogin: () => login, enrichCatalogEfforts: async () => null },
      { env: fx.env },
    );
    const pending = adapter.probe(controller.signal);
    try {
      await EventLog.until(() => fx.inbound().some((f) => f.method === "initialize"));
    } finally {
      controller.abort();
    }
    expect(await pending).toMatchObject({ status: "error", message: "Probe cancelled" });
    expect(fx.inbound().map((f) => f.method)).toEqual(["initialize"]);
    expect(existsSync(String(fx.log().find((f) => f.cwd)?.cwd))).toBe(false);
  });

  it("joins parallel ACP cleanup when login throws after starting the handshake", async () => {
    const fx = fixtureEnv("devin", "fake-acp.mjs");
    const cleanup = vi.fn(async () => {});
    const adapter = createAcpAdapter(
      {
        ...requireAcpAgent("devin"),
        isolateDiscovery: async (_dir, _cwd, launch) => ({ ...launch, cleanup }),
        probeLogin: async () => {
          await EventLog.until(() => fx.inbound().some((f) => f.method === "initialize"));
          throw new Error("login check failed");
        },
        enrichCatalogEfforts: async () => null,
      },
      { env: fx.env },
    );
    const report = await adapter.probe();
    expect(report).toMatchObject({ status: "error", probeFailure: "handshake" });
    expect(report.message).toContain("login check failed");
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(fx.inbound().map((f) => f.method)).toEqual(["initialize"]);
    expect(existsSync(String(fx.log().find((f) => f.cwd)?.cwd))).toBe(false);
  });

  it.each(["kimi", "omp", "hermes", "devin", "qoder", "opencode"])(
    "uses one ACP launch for %s readiness and version",
    async (id) => {
      const config = id === "opencode" ? opencodeConfig : requireAcpAgent(id);
      const fx = fixtureEnv(id, "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
      const adapter = createAcpAdapter(
        { ...config, probeLogin: async () => ({ state: "ready" }), enrichCatalogEfforts: async () => null },
        { env: fx.env },
      );
      // The fixture's --version returns a higher 9.9.9, so an extra version process would win.
      expect(await adapter.probe()).toMatchObject({ status: "ready", version: "1.5.22" });
      expect(fx.inbound().filter((frame) => frame.method === "initialize")).toHaveLength(1);
    },
  );

  it("uses the selected OMP directory for native launches without changing Pi's environment", () => {
    const config = requireAcpAgent("omp");
    const env = { OMP_AGENT_DIR: "selected", PI_CODING_AGENT_DIR: "other" };
    expect(withDefaultAgentEnv(config, env).PI_CODING_AGENT_DIR).toBe("selected");
    expect(env.PI_CODING_AGENT_DIR).toBe("other");
    expect(withDefaultAgentEnv({ ...config, custom: true }, env)).toEqual(env);
  });

  it.skipIf(process.platform === "win32")("diagnoses a broken Hermes launcher at ACP startup", async () => {
    const config = requireAcpAgent("hermes");
    const fx = fixtureEnv(config.id, "fake-acp.mjs");
    const binary = join(fx.dir, "hermes");
    writeFileSync(
      binary,
      '#!/bin/sh\necho "/private/ramulus-acp-discovery-old/tools/python3: No such file or directory" >&2\nexit 127\n',
      { mode: 0o700 },
    );
    const adapter = createAcpAdapter({ ...config, probeLogin: async () => ({ state: "ready" }) }, { env: fx.env });
    const readiness = await adapter.probe(undefined, undefined, { binaryOverride: binary });
    expect(readiness).toMatchObject({ status: "error", probeFailure: "handshake" });
    expect(readiness.message).toContain("Repair");
    expect(readiness.message).not.toContain("/private/");
  });

  it("preserves OMP account details without claiming readiness when ACP negotiation fails", async () => {
    const ompConfig = additionalAcpAgents.find(({ id }) => id === "omp");
    if (!ompConfig) throw new Error("Oh My Pi is unavailable in the ACP registry");

    const failFx = fixtureEnv("omp", "fake-acp.mjs", {
      FAKE_ACP_PROTOCOL_VERSION: "2",
      OPENAI_API_KEY: "test-key",
      HOME: "/nonexistent",
      OMP_AGENT_DIR: "/nonexistent",
    });
    const fallbackReadiness = await createAcpAdapter(ompConfig, { env: failFx.env }).probe();
    expect(fallbackReadiness).toMatchObject({ status: "error", probeFailure: "handshake", version: null });
    expect(fallbackReadiness.message).toContain("unsupported ACP protocol version 2");
    expect(fallbackReadiness.auth?.state).toBe("authenticated");
    expect(fallbackReadiness.capabilities).toBeUndefined();
    expect(failFx.inbound().map((frame) => frame.method)).toEqual(["initialize"]);
  });

  const missingModel = "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found";

  it.each([
    [missingModel, "model_unavailable"],
    ["failed to construct executor: quota exhausted", "rate_limited"],
    ["failed to construct executor: initialization failed", "internal"],
    ["agent executor error: initialization failed", "internal"],
  ])("fails agy executor notices without streaming text: %s", async (message, code) => {
    const { session, events } = await open(requireAcpAgent("agy"), "ask", { FAKE_ACP_MESSAGE: `⚠ ${message}` });
    await session.send(text("run"));
    expect(await events.waitFor("error")).toMatchObject({ code, message });
    expect(events.of("text.delta")).toHaveLength(0);
    expect(events.of("text.done")).toHaveLength(0);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("rejects agy compaction on an executor construction notice", async () => {
    const { session } = await open(requireAcpAgent("agy"), "ask", { FAKE_ACP_MESSAGE: `⚠ ${missingModel}` });
    await expect(session.compact!()).rejects.toMatchObject({ code: "model_unavailable", message: missingModel });
  });

  it.each([missingModel, `Example: ⚠ ${missingModel}`])("streams ordinary agy text: %s", async (message) => {
    const { session, events } = await open(requireAcpAgent("agy"), "ask", { FAKE_ACP_MESSAGE: message });
    await session.send(text("run"));
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(events.of("text.delta")).toMatchObject([{ delta: message }]);
    expect(events.of("error")).toHaveLength(0);
  });

  it("selects advertised family variants when the native session has no separate effort control", async () => {
    const { session, fx } = await open(requireAcpAgent("agy"), "ask", {
      FAKE_ACP_AGY_STYLE: "1",
      FAKE_ACP_FAMILY_ONLY: "1",
    });
    const initial = { model: null, effort: null };
    const low = { model: null, effort: "low" };
    await session.configureModel?.(low, initial);
    await session.configureModel?.(initial, low);
    await session.configureModel?.({ model: "gemini-4-carbon", effort: "max" }, initial);
    expect(
      fx
        .inbound()
        .filter((frame) => frame.method === "session/set_model")
        .map((frame) => frame.params),
    ).toEqual([
      { sessionId: "sess-1", modelId: "gemini-4-neon-low" },
      { sessionId: "sess-1", modelId: "gemini-4-neon-high" },
      { sessionId: "sess-1", modelId: "gemini-4-carbon-high" },
    ]);
  });

  it("derives all agy family efforts in one probe, records tier plan, and disables auto-update", async () => {
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const fx = fixtureEnv("agy", "fake-acp.mjs", {
      FAKE_ACP_CLOSE: "1",
      FAKE_ACP_AGY_STYLE: "1",
      FAKE_ACP_LOG_ENV: "1",
    });
    const home = join(fx.dir, "native-home");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, "antigravity-oauth-token"), "fixture");

    const adapter = createAcpAdapter(agyConfig, { env: { ...fx.env, HOME: home, ANTIGRAVITY_APP_DATA_DIR: agyDir } });
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.capabilities?.permissionModes).toEqual(["read-only", "ask", "auto", "full"]);
    // All family efforts derived from `availableModels`, so UI skips per-model cold spawns.
    expect(readiness.capabilities?.modelEffortOptions).toBe(false);
    expect(readiness.auth?.accounts[0]?.plan).toBe("Google AI Ultra");
    expect(readiness.models).toEqual([
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
        isDefault: true,
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        efforts: ["low", "medium", "high"],
        defaultEffort: null,
        isDefault: false,
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        efforts: [],
        defaultEffort: null,
        isDefault: false,
      },
    ]);
    const launchEnv = fx.log().find((entry) => entry.launchEnv)?.launchEnv as Record<string, string | null>;
    expect(launchEnv.disableAutoUpdate).toBe("true");
  });

  it("delivers agy system prompt via _meta on start/resume, supports 3-tier permissions, writableRoots, and API-key staging", async () => {
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const manifest = getAgentManifest("agy");
    const profileDir = join("/tmp", "agy-prof-1");
    expect(manifest?.profile.cliArgs?.(profileDir)).toEqual([
      "--gemini-dir",
      profileDir,
      "--app-data-dir",
      "antigravity-cli",
    ]);

    const fx = fixtureEnv("agy", "fake-acp.mjs", {
      FAKE_ACP_AGY_STYLE: "1",
      FAKE_ACP_RESUME: "1",
      FAKE_ACP_LOG_ENV: "1",
    });
    const home = join(fx.dir, "user-home");
    const libDir = join(fx.dir, "agent-lib");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ theme: "warm" }));

    const adapter = createAcpAdapter(agyConfig, {
      env: { ...fx.env, HOME: home, ANTIGRAVITY_APP_DATA_DIR: undefined },
    });
    const session = await adapter.start(
      startOptions(fx.dir, {
        permissionMode: "auto",
        writableRoots: [join(fx.dir, "common-git")],
        env: { GEMINI_API_KEY: "AIza-test", [AGY_API_KEY_MODE_ENV]: "1" },
        library: {
          directory: libDir,
          instructions: "Follow Ramulus rules.",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [],
        },
      }),
    );
    try {
      const stagedSettings = JSON.parse(
        readFileSync(join(libDir, "agy-api-key-home", ".gemini", "antigravity-cli", "settings.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(stagedSettings).toEqual({ theme: "warm", modelProvider: "gemini" });
      // Original user settings remain untouched.
      expect(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).toBe(
        JSON.stringify({ theme: "warm" }),
      );

      const launchEnv = fx.log().find((entry) => entry.launchEnv)?.launchEnv as Record<string, string | null>;
      expect(launchEnv.disableAutoUpdate).toBe("true");
      expect(launchEnv.apiKeyMarker).toBeNull();
      expect(launchEnv.geminiApiKey).toBe("AIza-test");

      const firstLaunchArgv = fx.log().find((entry) => Array.isArray(entry.argv))?.argv as string[];
      expect(firstLaunchArgv).toContain("--add-dir");
      expect(firstLaunchArgv).toContain(join(fx.dir, "common-git"));
      expect(firstLaunchArgv).not.toContain("--dangerously-skip-permissions");

      const newReq = fx.inbound().find((f) => f.method === "session/new");
      expect(newReq?.params).toMatchObject({
        _meta: { antigravity: { systemPrompt: { append: "Follow Ramulus rules." } } },
      });
      const modeReq = fx.inbound().find((f) => f.method === "session/set_mode");
      expect(modeReq?.params).toMatchObject({ modeId: "auto" });

      // ask <-> auto switches in-place; switching to full signals Host native resume (`false`).
      expect(await session.setPermissionMode?.("ask")).toBe(true);
      expect(await session.setPermissionMode?.("full")).toBe(false);
    } finally {
      await session.close();
    }

    // Resume in `full` mode launches with `--dangerously-skip-permissions` and re-sends `_meta`.
    const resumed = await adapter.resume(
      { executor: "agy", nativeId: "sess-1" },
      startOptions(fx.dir, {
        permissionMode: "full",
        library: {
          directory: libDir,
          instructions: "Follow Ramulus rules.",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [],
        },
      }),
    );
    try {
      const launches = fx.log().filter((entry) => Array.isArray(entry.argv));
      const secondArgv = launches[1]?.argv as string[];
      expect(secondArgv).toContain("--dangerously-skip-permissions");
      const resumeReq = fx.inbound().find((f) => f.method === "session/resume");
      expect(resumeReq?.params).toMatchObject({
        sessionId: "sess-1",
        _meta: { antigravity: { systemPrompt: { append: "Follow Ramulus rules." } } },
      });
      expect(await resumed.setPermissionMode?.("ask")).toBe(false);
    } finally {
      await resumed.close();
    }
  });

  it.each([
    ["agy-interaction", { outcome: { outcome: "cancelled" } }],
    ["agy-elicitation", { action: "cancel" }],
  ] as const)("closes %s with the matching ACP cancellation on skip", async (prompt, response) => {
    const config = additionalAcpAgents.find(({ id }) => id === "agy")!;
    const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_AGY_STYLE: "1" });
    const adapter = createAcpAdapter(config, { env: { ...fx.env, HOME: fx.dir, ANTIGRAVITY_APP_DATA_DIR: undefined } });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "ask" }));
    const log = new EventLog(session);
    try {
      await session.send({ text: prompt, mentions: [] });
      const q = await log.waitFor("question.requested");
      expect(q.skipPolicy).toBe("request");
      await session.answer(q.requestId, { kind: "question", answers: null });
      await log.waitFor("turn.done");
      expect(
        fx
          .inbound()
          .filter((frame) => !frame.method)
          .map((frame) => frame.result),
      ).toContainEqual(response);
    } finally {
      await session.close();
    }
  });

  it("handles agy interaction questions, security warnings, command fields, and failure notices", async () => {
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_AGY_STYLE: "1" });
    const adapter = createAcpAdapter(agyConfig, {
      env: { ...fx.env, HOME: fx.dir, ANTIGRAVITY_APP_DATA_DIR: undefined },
    });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "ask" }));
    const log = new EventLog(session);
    const waitAt = async <T extends Parameters<EventLog["of"]>[0]>(type: T, index: number) => {
      await EventLog.until(() => log.of(type).length > index);
      return log.of(type)[index]!;
    };
    try {
      // 1. interaction_ permission request surfaces as a question and relays chosen optionId.
      await session.send({ text: "agy-interaction", mentions: [] });
      const q = await waitAt("question.requested", 0);
      expect(q.questions[0]).toMatchObject({
        id: "interaction_1",
        header: null,
        prompt: "Pick target environment",
        options: [
          { label: "Staging", description: null },
          { label: "Production", description: null },
        ],
      });
      await session.answer(q.requestId, { kind: "question", answers: { interaction_1: ["Production"] } });
      await waitAt("turn.done", 0);
      expect(log.of("text.done").at(-1)?.text).toBe("Picked opt_prod");

      // 1b. elicitation/create parses titled oneOf + array items.anyOf + companion Other fields cleanly.
      await session.send({ text: "agy-elicitation", mentions: [] });
      const el = await waitAt("question.requested", 1);
      expect(el.questions).toHaveLength(2);
      expect(el.questions[0]).toMatchObject({
        id: "scope",
        header: null,
        prompt: "记忆作用域偏好?",
        multiSelect: false,
        allowOther: true,
        options: [
          { label: "(Recommended) 按工作区记住", description: null },
          { label: "全局共享记忆", description: null },
        ],
      });
      expect(el.questions[1]).toMatchObject({
        id: "facets",
        header: null,
        prompt: "需要记住哪些字段?",
        multiSelect: true,
        allowOther: true,
        options: [
          { label: "模型", description: null },
          { label: "思考档位", description: null },
        ],
      });
      await session.answer(el.requestId, {
        kind: "question",
        answers: {
          scope: ["(Recommended) 按工作区记住"],
          facets: ["模型", "Fast"],
        },
      });
      await waitAt("turn.done", 1);
      expect(log.of("text.done").at(-1)?.text).toBe(
        'Elicited {"action":"accept","content":{"scope":"workspace","facets":["model"],"facets_other":"Fast"}}',
      );

      // 2. agy.security.warning + CommandLine/WorkingDirectory + combined_output/exit_code.
      await session.send({ text: "agy-warn-approval", mentions: [] });
      const perm = await waitAt("permission.requested", 0);
      expect(perm.detail).toContain("Allows arbitrary shell execution");
      expect(perm.riskView?.riskTier).toBe("high_risk");
      expect(perm.riskView?.command).toBe("echo hi");
      expect(perm.riskView?.cwd).toBe("/w/sub");
      await session.answer(perm.requestId, { kind: "permission", optionId: "allow_once" });
      const toolDone = await waitAt("tool.done", 0);
      expect(toolDone.output).toBe("hi\n");
      expect(toolDone.exitCode).toBe(0);
      await waitAt("turn.done", 2);

      // 3. Empty-output retry notice does NOT fail the turn.
      await session.send({ text: "agy-retry-notice", mentions: [] });
      const retryDone = await waitAt("turn.done", 3);
      expect(retryDone.status).toBe("completed");
      expect(log.of("text.done").at(-1)?.text).toContain("Recovered.");

      // 4. 401 failure notice emits structured auth_required error instead of completed turn.
      await session.send({ text: "agy-401-notice", mentions: [] });
      const authErr = await waitAt("error", 0);
      expect(authErr.code).toBe("auth_required");

      // 5. Failed-to-rebuild notice emits session_expired error.
      await session.send({ text: "agy-rebuild-notice", mentions: [] });
      const rebuildErr = await waitAt("error", 1);
      expect(rebuildErr.code).toBe("session_expired");
    } finally {
      await session.close();
      await log.waitEnd();
    }
  });

  it("delivers one-shot prompt fallback context (instructions + staged skills) on turn 1 for generic ACP agents only", async () => {
    const gooseConfig = additionalAcpAgents.find(({ id }) => id === "goose");
    if (!gooseConfig) throw new Error("Missing goose config");
    const gooseModes = JSON.stringify({
      currentModeId: "approve",
      availableModes: [
        { id: "approve", name: "Approve" },
        { id: "smart_approve", name: "Smart Approve" },
        { id: "auto", name: "Auto" },
      ],
    });
    const fx = fixtureEnv("goose", "fake-acp.mjs", { FAKE_ACP_RESUME: "1", FAKE_ACP_MODES_JSON: gooseModes });
    const libDir = join(fx.dir, "goose-lib");
    const adapter = createAcpAdapter(gooseConfig, { env: fx.env });
    expect(adapter.capabilities().skillInjectionMode).toBe("prompt-fallback");

    const session = await adapter.start(
      startOptions(fx.dir, {
        permissionMode: "auto",
        library: {
          directory: libDir,
          instructions: "Always verify builds.",
          guidanceScenario: "default",
          skills: [
            {
              kind: "skill",
              name: "check-ui",
              description: "Check responsive UI states",
              text: "# Check UI\nInspect light and dark themes.",
            },
          ],
          servers: [],
          hooks: [],
        },
      }),
    );
    const log = new EventLog(session);
    try {
      await session.send({ text: "first turn", mentions: [] });
      await log.waitFor("turn.done");
      await session.send({ text: "second turn", mentions: [] });
      const start = Date.now();
      while (log.of("turn.done").length < 2 && Date.now() - start < 5_000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const prompts = fx.inbound().filter((f) => f.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      const firstText = (prompts[0]?.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? "";
      const secondText = (prompts[1]?.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? "";
      expect(firstText).toContain("<ramulus-library-context>");
      expect(firstText).toContain("Always verify builds.");
      expect(firstText).toContain("check-ui");
      expect(firstText).toContain("first turn");
      // User text must come BEFORE `<ramulus-library-context>` so naive title extractors never grab injected guidance.
      expect(firstText.indexOf("first turn")).toBeLessThan(firstText.indexOf("<ramulus-library-context>"));
      // Second turn must NOT repeat the fallback context block.
      expect(secondText).toBe("second turn");
    } finally {
      await session.close();
      await log.waitEnd();
    }
  });

  it("appends staged skills manifest into agy _meta.antigravity.systemPrompt.append", async () => {
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_AGY_STYLE: "1", FAKE_ACP_RESUME: "1" });
    const libDir = join(fx.dir, "agy-skills-lib");
    const adapter = createAcpAdapter(agyConfig, { env: fx.env });
    const session = await adapter.start(
      startOptions(fx.dir, {
        permissionMode: "auto",
        library: {
          directory: libDir,
          instructions: "Follow Ramulus rules.",
          guidanceScenario: "default",
          skills: [
            {
              kind: "skill",
              name: "visual-audit",
              description: "Inspect screenshots across themes",
              text: "# Visual Audit\nCheck light and dark mode.",
            },
          ],
          servers: [],
          hooks: [],
        },
      }),
    );
    try {
      const newReq = fx.inbound().find((f) => f.method === "session/new");
      const appended = (
        newReq?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } | undefined
      )?._meta?.antigravity?.systemPrompt?.append;
      expect(appended).toContain("Follow Ramulus rules.");
      expect(appended).toContain("visual-audit");
      expect(appended).toContain("SKILL.md");
    } finally {
      await session.close();
    }
  });

  it("delivers Grok Build rules via session/new _meta.rules, discovers models from initialize._meta.modelState, and captures _x.ai/session/update usage", async () => {
    const grokConfig = requireAcpAgent("grok");
    const grokHome = join(fixtureEnv("grok", "fake-acp.mjs").dir, "grok-home");
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(
      join(grokHome, "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "tok_test" } }),
    );
    const fx = fixtureEnv("grok", "fake-acp.mjs", {
      GROK_HOME: grokHome,
      FAKE_ACP_GROK_STYLE: "1",
      FAKE_ACP_RESUME: "1",
      FAKE_ACP_CLOSE: "1",
    });
    const adapter = createAcpAdapter(grokConfig, { env: fx.env });

    // 1. probe() extracts models + per-model reasoningEfforts directly from initialize._meta.modelState without session/new!
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.models.map((m) => m.id)).toEqual(["grok-4.6", "grok-4.5"]);
    expect(readiness.models[0]).toMatchObject({
      id: "grok-4.6",
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
      isDefault: true,
    });
    expect(readiness.models[1]).toMatchObject({
      id: "grok-4.5",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    });
    expect(fx.inbound().some((f) => f.method === "session/new")).toBe(false);

    // 2. start() sends _meta.rules + _meta.autoMode on session/new and keeps turn-1 prompt clean; captures _x.ai usage!
    const libDir = join(fx.dir, "grok-lib");
    const session = await adapter.start(
      startOptions(fx.dir, {
        permissionMode: "auto",
        library: {
          directory: libDir,
          instructions: "Follow Grok Build rules.",
          guidanceScenario: "default",
          skills: [
            {
              kind: "skill",
              name: "grok-audit",
              description: "Audit Grok Build wiring",
              text: "# Grok Audit\nCheck ACP.",
            },
          ],
          servers: [],
          hooks: [],
        },
      }),
    );
    const log = new EventLog(session);
    try {
      const newReq = fx.inbound().find((f) => f.method === "session/new");
      const meta = (newReq?.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
      expect(meta?.autoMode).toBe(true);
      expect(meta?.yoloMode).toBe(false);
      expect(String(meta?.rules ?? "")).toContain("Follow Grok Build rules.");
      expect(String(meta?.rules ?? "")).toContain("grok-audit");

      await session.send({ text: "usage-grok", mentions: [] });
      await log.waitFor("turn.done");
      const promptReq = fx.inbound().find((f) => f.method === "session/prompt");
      const sentText = (promptReq?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt?.[0]?.text;
      expect(sentText).toBe("usage-grok");
      expect(log.of("usage")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            scope: "turn",
            inputTokens: 42000,
            outputTokens: 600,
            cacheReadTokens: 30000,
            reasoningTokens: 200,
          }),
        ]),
      );
    } finally {
      await session.close();
      await log.waitEnd();
    }
  });

  it("re-arms compact post-compaction ramulus-env reminder on generic ACP only (never agy/opencode)", async () => {
    // 1. Generic ACP (`goose`): turn 1 gets <ramulus-library-context>, compaction re-arms <ramulus-env-reminder>, turn 4 is clean.
    const gooseConfig = additionalAcpAgents.find(({ id }) => id === "goose");
    if (!gooseConfig) throw new Error("Missing goose config");
    const gooseModes = JSON.stringify({
      currentModeId: "approve",
      availableModes: [
        { id: "approve", name: "Approve" },
        { id: "smart_approve", name: "Smart Approve" },
        { id: "auto", name: "Auto" },
      ],
    });
    const fx = fixtureEnv("goose", "fake-acp.mjs", { FAKE_ACP_RESUME: "1", FAKE_ACP_MODES_JSON: gooseModes });
    const libDir = join(fx.dir, "goose-compact-lib");
    const adapter = createAcpAdapter(gooseConfig, { env: fx.env });
    const library = {
      directory: libDir,
      instructions: "Full instructions header.\nDetailed workspace rules.",
      l0Bootstrap: "L0: Workspace demo (git:main). Read ramulus-env when needed.",
      guidanceScenario: "default" as const,
      skills: [
        {
          kind: "skill" as const,
          name: "ramulus-core",
          description: "Core CLI & receipts",
          text: "# Core",
          source: "builtin" as const,
        },
        {
          kind: "skill" as const,
          name: "ramulus-spec",
          description: "Spec planning",
          text: "# Spec",
          source: "builtin" as const,
        },
        {
          kind: "skill" as const,
          name: "custom-lint",
          description: "Run custom lint checks",
          text: "# Custom Lint",
          source: "library" as const,
        },
      ],
      servers: [],
      hooks: [],
    };
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto", library }));
    const log = new EventLog(session);
    const waitTurn = async (count: number) => {
      await EventLog.until(() => log.of("turn.done").length >= count, 15_000);
    };
    try {
      await session.send({ text: "turn one", mentions: [] });
      await waitTurn(1);
      await session.send({ text: "compact-now", mentions: [] });
      await waitTurn(2);
      expect(log.of("context.compacted")).toHaveLength(1);
      await session.send({ text: "after compact", mentions: [] });
      await waitTurn(3);
      await session.send({ text: "after reminder", mentions: [] });
      await waitTurn(4);

      const prompts = fx
        .inbound()
        .filter((f) => f.method === "session/prompt")
        .map((f) => (f.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? "");
      expect(prompts).toHaveLength(4);
      // Turn 1: full fallback context with 1-line ramulus-env + user skill
      expect(prompts[0]).toContain("<ramulus-library-context>");
      expect(prompts[0]).toContain(
        `- **ramulus-env** (2 built-in Ramulus skills: ramulus-core, ramulus-spec): Read \`${join(libDir, "skills", "ramulus-env", "SKILL.md")}\``,
      );
      expect(prompts[0]).toContain("custom-lint");
      // Turn 2: no repeated prefix
      expect(prompts[1]).toBe("compact-now");
      // Turn 3 (post-compaction): compact <ramulus-env-reminder> using l0Bootstrap + 1-line ramulus-env
      expect(prompts[2]).toContain("<ramulus-env-reminder>");
      expect(prompts[2]).toContain("L0: Workspace demo (git:main). Read ramulus-env when needed.");
      expect(prompts[2]).not.toContain("Detailed workspace rules.");
      expect(prompts[2]).toContain(
        `- **ramulus-env** (2 built-in Ramulus skills: ramulus-core, ramulus-spec): Read \`${join(libDir, "skills", "ramulus-env", "SKILL.md")}\``,
      );
      expect(prompts[2]).toContain("after compact");
      // Turn 4: reminder consumed (one-shot)
      expect(prompts[3]).toBe("after reminder");
    } finally {
      await session.close();
      await log.waitEnd();
    }

    // 2. Antigravity (`agy`) uses native _meta.antigravity.systemPrompt.append -> compaction must NOT inject prompt prefix.
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const agyFx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_AGY_STYLE: "1", FAKE_ACP_RESUME: "1" });
    const agyLibDir = join(agyFx.dir, "agy-compact-lib");
    const agyAdapter = createAcpAdapter(agyConfig, { env: agyFx.env });
    const agySession = await agyAdapter.start(
      startOptions(agyFx.dir, { permissionMode: "auto", library: { ...library, directory: agyLibDir } }),
    );
    const agyLog = new EventLog(agySession);
    try {
      const newReq = agyFx.inbound().find((f) => f.method === "session/new");
      const appended = (
        newReq?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } | undefined
      )?._meta?.antigravity?.systemPrompt?.append;
      expect(appended).toContain("ramulus-env");
      expect(appended).toContain("(2 built-in Ramulus skills: ramulus-core, ramulus-spec)");

      await agySession.send({ text: "compact-now", mentions: [] });
      await EventLog.until(() => agyLog.of("turn.done").length >= 1, 15_000);
      await agySession.send({ text: "post compact agy", mentions: [] });
      await EventLog.until(() => agyLog.of("turn.done").length >= 2, 15_000);

      const agyPrompts = agyFx
        .inbound()
        .filter((f) => f.method === "session/prompt")
        .map((f) => (f.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? "");
      expect(agyPrompts).toEqual(["compact-now", "post compact agy"]);
    } finally {
      await agySession.close();
      await agyLog.waitEnd();
    }

    // 3. OpenCode uses OPENCODE_CONFIG_CONTENT -> compaction must NOT inject prompt prefix.
    const ocFx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_RESUME: "1" });
    const ocLibDir = join(ocFx.dir, "oc-compact-lib");
    const ocAdapter = createAcpAdapter(opencodeConfig, { env: ocFx.env });
    const ocSession = await ocAdapter.start(
      startOptions(ocFx.dir, { permissionMode: "auto", library: { ...library, directory: ocLibDir } }),
    );
    const ocLog = new EventLog(ocSession);
    try {
      await ocSession.send({ text: "compact-now", mentions: [] });
      await EventLog.until(() => ocLog.of("turn.done").length >= 1, 15_000);
      await ocSession.send({ text: "post compact oc", mentions: [] });
      await EventLog.until(() => ocLog.of("turn.done").length >= 2, 15_000);
      const ocPrompts = ocFx
        .inbound()
        .filter((f) => f.method === "session/prompt")
        .map((f) => (f.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? "");
      expect(ocPrompts).toEqual(["compact-now", "post compact oc"]);
    } finally {
      await ocSession.close();
      await ocLog.waitEnd();
    }
  });

  it("keeps Grok jobs across turns, merges truncated snapshots and ignores stale reads", async () => {
    const { session, events, fx } = await open(requireAcpAgent("grok"), "auto");
    await session.send(text("grok-jobs"));
    await events.waitFor("turn.done");
    await EventLog.until(() => events.of("tasks.updated").length >= 4);
    const a = { id: "a", callId: "call-a" };
    expect(events.of("tasks.updated").map((e) => e.tasks)).toEqual([[a], [a, { id: "b", callId: null }], [a], []]);
    expect(events.events.indexOf(events.of("tasks.updated")[3]!)).toBeGreaterThan(
      events.events.indexOf(events.of("turn.done")[0]!),
    );
    expect(fx.inbound().filter((m) => m.method === "_x.ai/task/list")).toHaveLength(1);
    const other = await open(opencodeConfig, "auto");
    await other.session.send(text("grok-jobs"));
    await other.events.waitFor("turn.done");
    expect(other.events.of("tasks.updated")).toHaveLength(0);
  });

  it("restores only active background commands from the resumed Grok session", async () => {
    const fx = fixtureEnv("grok", "fake-acp.mjs");
    const adapter = createAcpAdapter(requireAcpAgent("grok"), { env: fx.env });
    const session = await adapter.resume(
      { executor: "grok", nativeId: "old" },
      startOptions(fx.dir, { permissionMode: "auto" }),
    );
    sessions.push(session);
    const events = new EventLog(session);
    expect(await events.waitFor("tasks.updated")).toEqual({
      type: "tasks.updated",
      nativeId: "old",
      tasks: [{ id: "restored", callId: null }],
    });
    expect(fx.inbound().find((m) => m.method === "_x.ai/task/list")?.params).toEqual({ sessionId: "old" });
  });

  it.each([
    ["kilo", [[["bgp_1", "start"]], [], [["bgp_1", "next"]], []]],
    ["opencode", [[["sh_1", "shell"]], [], [["sh_4", "another"]], []]],
    [
      "minimax-code",
      [
        [["bg_1", "bash"]],
        [
          ["bg_1", "bash"],
          ["bg_other", null],
        ],
        [["bg_1", "bash"]],
        [],
        [["bg_1", "background"]],
        [],
      ],
    ],
    ["gemini", []],
  ] as const)("tracks only native root process handles during a %s prompt", async (id, expected) => {
    const config = id === "opencode" ? opencodeConfig : id === "gemini" ? geminiConfig : requireAcpAgent(id);
    const mode = id === "kilo" ? "code" : id === "minimax-code" ? "default" : null;
    const { session, events } = await open(
      config,
      "auto",
      mode
        ? {
            FAKE_ACP_MODES_JSON: JSON.stringify({ currentModeId: mode, availableModes: [{ id: mode, name: mode }] }),
            ...(id === "minimax-code" ? { FAKE_MINIMAX: "1" } : {}),
          }
        : {},
    );
    await session.send(text("process-handles"));
    await events.waitFor("turn.done");
    expect(events.of("tasks.updated").map((event) => event.tasks)).toEqual(
      expected.map((rows) => rows.map(([id, callId]) => ({ id, callId }))),
    );
  });

  it("follows only Kimi detached root processes with a matching live call and handles split terminal records", async () => {
    const nativeId = "session_kimi-1";
    const home = mkdtempSync(join(tmpdir(), "kimi-jobs-"));
    try {
      const { session, events, fx } = await open(requireAcpAgent("kimi"), "ask", {
        KIMI_CODE_HOME: home,
        FAKE_ACP_SESSION_ID: nativeId,
      });
      const sessionDir = join(home, "sessions", "wd_example", nativeId);
      const main = join(sessionDir, "agents", "main");
      mkdirSync(main, { recursive: true });
      writeFileSync(
        join(home, "session_index.jsonl"),
        `${JSON.stringify({ sessionId: nativeId, sessionDir, workDir: fx.dir })}\n`,
      );
      const file = join(main, "wire.jsonl");
      const info = { kind: "process", status: "running", taskId: "bash-1", parentToolCallId: "call-a", detached: true };
      const record = { type: "task.started", agentId: "main", info };
      const terminal = JSON.stringify({ ...record, type: "task.terminated", info: { ...info, status: "failed" } });
      const initial = `${[
        { ...record, info: { ...info, taskId: "old", parentToolCallId: "past" } },
        { ...record, info: { ...info, taskId: "child", kind: "agent" } },
        { ...record, info: { ...info, taskId: "foreground", detached: false } },
        { ...record, agentId: "child", info: { ...info, taskId: "nested" } },
        record,
      ]
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`;
      writeFileSync(file, initial + terminal.slice(0, 10));
      await session.send(text("kimi-execute"));
      await events.waitFor("turn.done");
      expect(await events.waitFor("tasks.updated")).toEqual({
        type: "tasks.updated",
        nativeId,
        tasks: [{ id: "bash-1", callId: "2:call-a" }],
      });
      writeFileSync(file, `${terminal.slice(10)}\n`, { flag: "a" });
      await EventLog.until(() => events.of("tasks.updated").length === 2);
      expect(events.of("tasks.updated")[1]?.tasks).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 10000);

  it("projects only live Hermes gateway processes owned by the root and observes exit after turn end", async () => {
    const { session, fx, events } = await open(requireAcpAgent("hermes"), "auto", {
      FAKE_ACP_NAME: "hermes-agent",
      FAKE_VERSION: "1.0.4",
      FAKE_ACP_SESSION_ID: "hermes-root",
    });
    const dir = join(fx.dir, ".hermes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "gateway.pid"),
      JSON.stringify({ kind: "hermes-gateway", pid: process.pid, hermes_home: realpathSync(dir) }),
    );
    const file = join(dir, "processes.json");
    const row = {
      pid: process.pid,
      owner_pid: process.pid,
      pid_scope: "host",
      parent_session_id: "hermes-root",
      owner_task_id: "hermes-root",
      session_id: "proc_001122334455",
      command: "private",
    };
    writeFileSync(
      file,
      JSON.stringify([
        row,
        row,
        { ...row, session_id: "proc_000000000001", owner_task_id: "child" },
        { ...row, session_id: "proc_000000000002", parent_session_id: "foreign" },
        { ...row, session_id: "proc_000000000003", owner_pid: 1 },
        { ...row, session_id: "proc_000000000004", pid_scope: "sandbox" },
        { ...row, session_id: "proc_000000000005", pid: -1 },
      ]),
    );
    await session.send(text("hermes-execute"));
    await events.waitFor("turn.done");
    expect(await events.waitFor("tasks.updated")).toEqual({
      type: "tasks.updated",
      nativeId: "hermes-root",
      tasks: [{ id: row.session_id, callId: null }],
    });
    writeFileSync(file, "[]");
    await EventLog.until(() => events.of("tasks.updated").length === 2);
    expect(events.of("tasks.updated")[1]?.tasks).toEqual([]);
  }, 10000);

  it("reads OMP job states from rawOutput and excludes child tasks and unrelated ACP agents", async () => {
    const { session, events } = await open(requireAcpAgent("omp"), "auto");
    await session.send(text("native-jobs"));
    await events.waitFor("turn.done");
    expect(events.of("tasks.updated").map((event) => event.tasks.map((t) => t.id))).toEqual([
      ["b"],
      ["b", "e"],
      ["e"],
      ["e", "child"],
      ["e"],
      [],
    ]);
    expect(events.of("tasks.updated")[0]?.tasks).toEqual([{ id: "b", callId: "tool-b" }]);
    const other = await open(opencodeConfig, "auto");
    await other.session.send(text("native-jobs"));
    await other.events.waitFor("turn.done");
    expect(other.events.of("tasks.updated")).toEqual([]);
  });

  it("binds AGY root shell tasks to native RUNNING steps and receives completion after the turn", async () => {
    const home = mkdtempSync(join(tmpdir(), "agy-shell-"));
    const nativeId = "agy-session-0001";
    try {
      const { session, events } = await open(requireAcpAgent("agy"), "auto", {
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: nativeId,
        ANTIGRAVITY_APP_DATA_DIR: home,
      });
      await session.send(text("agy-shell-job"));
      await events.waitFor("turn.done");
      expect(events.of("tool.started")).toContainEqual(
        expect.objectContaining({ callId: "command", title: "sleep 10" }),
      );
      await EventLog.until(() => events.of("tasks.updated").length === 2);
      expect(events.of("tasks.updated")).toMatchObject([
        { nativeId, tasks: [{ id: `${nativeId}/task-2`, callId: "command" }] },
        { nativeId, tasks: [] },
      ]);
      expect(events.of("subagent.started")).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["tool", "native", "result"])(
    "joins a %s-first ACP launch and keeps late metadata out of the lifecycle",
    async (order) => {
      const { session, events } = await open(opencodeConfig, "auto");
      await session.send(text(`child-order-${order}`));
      await events.waitFor("turn.done");
      expect(events.of("subagent.started").map((e) => e.subagentId)).toEqual(["native-1"]);
      expect(events.of("subagent.done").map((e) => e.subagentId)).toEqual(["native-1"]);
      expect(events.of("text.done").filter((e) => e.subagentId)).toMatchObject([
        { subagentId: "native-1", text: "Child result" },
      ]);
      expect(events.of("subagent.updated").filter((e) => e.title)).toMatchObject([
        { title: "Final review" },
        { title: "Title after completion" },
      ]);
      expect(events.of("subagent.updated").some((e) => e.status === "running")).toBe(false);
    },
  );

  it("binds the native ID after early child traffic without a second completion", async () => {
    const { session, events } = await open(opencodeConfig, "auto");
    await session.send(text("child-order-early-stream"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started").map((e) => [e.subagentId, e.parentToolCallId])).toEqual([
      ["spawn-1", "spawn-1"],
      ["native-1", "spawn-1"],
    ]);
    expect(events.of("text.done").filter((e) => e.subagentId)).toMatchObject([
      { subagentId: "spawn-1", text: "Child result" },
    ]);
    expect(events.of("subagent.done").map((e) => e.subagentId)).toEqual(["native-1"]);
  });

  it.each(["wait", "Run functions.wait_agent", "sendInput", "closeAgent", "tool:waitAgent(id)"])(
    "does not route title-only %s tool traffic to a child",
    async (title) => {
      const { session, events } = await open(opencodeConfig, "auto", { FAKE_WAIT_TITLE: title });
      await session.send(text("child-order-wait"));
      await events.waitFor("turn.done");
      expect(events.of("subagent.started")).toEqual([]);
      expect(events.of("tool.done")).toHaveLength(1);
    },
  );

  it("normalizes all 4 ACP native subagent dialects (subagent_update, Cursor, OpenCode child-session, tool_call)", async () => {
    const { fx, session, events } = await open(opencodeConfig, "auto");
    const initParams = fx.inbound().find((f) => f.method === "initialize")?.params as {
      clientCapabilities?: { _meta?: Record<string, unknown> };
    };
    expect(initParams?.clientCapabilities?._meta?.["opencode/child-session-updates"]).toBe(true);
    expect(acpCapabilities(opencodeConfig).subagents).toBe(true);

    await session.send(text("subagent-acp-all"));
    await events.waitFor("turn.done");

    const startedIds = events.of("subagent.started").map((e) => e.subagentId);
    expect(startedIds).toEqual(expect.arrayContaining(["acp-sub-1", "cursor-sub-1", "oc-sub-1", "tc-sub-1"]));
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: "cursor-sub-1",
        title: "Cursor Explorer",
        role: "explore",
        model: "cursor-fast",
      }),
    );
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: "tc-sub-1",
        title: "Docs Checker",
        role: "Docs Checker",
        prompt: "Check docs parity",
      }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: "acp-sub-1", delta: "Schema OK." }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: "cursor-sub-1", delta: "No unused exports." }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: "oc-sub-1", delta: "OpenCode child reply." }),
    );
    expect(events.of("subagent.done")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subagentId: "acp-sub-1", status: "completed" }),
        expect.objectContaining({ subagentId: "cursor-sub-1", status: "completed", summary: "No unused exports" }),
        expect.objectContaining({ subagentId: "oc-sub-1", status: "completed" }),
        expect.objectContaining({ subagentId: "tc-sub-1", status: "completed", output: "Docs en/zh-CN match." }),
      ]),
    );
  });

  it("reports honest native title capabilities across all ACP agents", () => {
    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    expect(acpCapabilities(geminiConfig)).toMatchObject({ nativeTitles: false, renameNativeSession: false });
    expect(acpCapabilities(byId.get("cline")!)).toMatchObject({ nativeTitles: false, renameNativeSession: false });
    expect(acpCapabilities(opencodeConfig)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("agy")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("grok")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("copilot")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("goose")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("omp")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("deepseek-harness")!)).toMatchObject({
      nativeTitles: true,
      renameNativeSession: false,
    });
    expect(acpCapabilities(byId.get("qoder")!)).toMatchObject({ nativeTitles: true, renameNativeSession: false });
    expect(acpCapabilities(byId.get("devin")!)).toMatchObject({ nativeTitles: true, renameNativeSession: true });
  });

  it("handles live, pre-open, replay, and subagent session_info_update frames while ignoring _meta-only and placeholders", async () => {
    // 1. Pre-open buffered session_info_update + live filtering/dedup/subagent routing.
    const { session, events } = await open(opencodeConfig, "auto", {
      FAKE_ACP_PRE_TITLE: "Buffered Startup Title",
    });
    expect(await events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Buffered Startup Title",
      source: "native",
    });

    await session.send(text("title-updates"));
    await events.waitFor("turn.done");
    expect(events.of("session.title").map((e) => e.title)).toEqual(["Buffered Startup Title", "Fix Streaming Parser"]);
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({ subagentId: "acp-sub-title", title: "Inspect AST" }),
    );

    // 2. session/load replay must NOT swallow session_info_update.
    const loadFx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_LOAD_TITLE: "Loaded Replay Title" });
    const loadAdapter = createAcpAdapter(opencodeConfig, { env: loadFx.env });
    const loaded = await loadAdapter.resume(
      { executor: "opencode", nativeId: "sess-load-title" },
      startOptions(loadFx.dir, { permissionMode: "auto" }),
    );
    sessions.push(loaded);
    const loadEvents = new EventLog(loaded);
    expect(await loadEvents.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Loaded Replay Title",
      source: "native",
    });
  });

  it("syncs titles via post-turn session/list when session_info_update is not pushed, and supports Devin native rename", async () => {
    // 1. Post-turn session/list title sync (OpenCode/Goose/Copilot/DSH pattern).
    const { session: listSession, events: listEvents } = await open(opencodeConfig, "auto", {
      FAKE_ACP_LIST: "1",
      FAKE_ACP_LIST_TITLE: "OpenCode Synced Title",
    });
    expect(await listSession.setTitle?.("Unsupported Rename")).toBe(false);
    await listSession.send(text("list-title-turn"));
    await listEvents.waitFor("turn.done");
    expect(await listEvents.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "OpenCode Synced Title",
      source: "native",
    });

    // 2. Devin _cognition.ai/session/rename when agentCapabilities._meta["cognition.ai/sessionRename"] is advertised.
    const devinConfig = additionalAcpAgents.find(({ id }) => id === "devin")!;
    const {
      fx: devinFx,
      session: devinSession,
      events: devinEvents,
    } = await open(devinConfig, "auto", {
      FAKE_ACP_DEVIN_RENAME: "1",
      FAKE_ACP_LIST: "1",
      FAKE_ACP_MODES_JSON: JSON.stringify({
        currentModeId: "accept-edits",
        availableModes: [
          { id: "accept-edits", name: "Code" },
          { id: "smart", name: "Smart" },
          { id: "bypass", name: "Bypass Permissions" },
        ],
      }),
    });
    expect(await devinSession.setTitle?.("Devin Renamed Session")).toBe(true);
    expect(devinFx.inbound().find((f) => f.method === "_cognition.ai/session/rename")).toMatchObject({
      method: "_cognition.ai/session/rename",
      params: { sessionId: devinSession.nativeRef()?.nativeId, title: "Devin Renamed Session" },
    });
    expect(await devinEvents.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Devin Renamed Session",
      source: "native",
    });

    // 3. Raw prompt echo in session/list is NOT mistaken for a finished AI title; retry picks up generated title,
    //    and cwd-unfiltered fallback recovers when the server's cwd differs (e.g. symlink).
    const retryOpen = await open(opencodeConfig, "auto", {
      FAKE_ACP_LIST: "1",
      FAKE_ACP_LIST_FIRST_TITLE: "Investigate login timeout across relay hosts",
      FAKE_ACP_LIST_DELAYED_TITLE: "Debug Relay Login Timeout",
    });
    await retryOpen.session.send(text("Investigate login timeout across relay hosts"));
    await retryOpen.events.waitFor("turn.done");
    expect(await retryOpen.events.waitFor("session.title", 4_000)).toEqual({
      type: "session.title",
      title: "Debug Relay Login Timeout",
      source: "native",
    });

    const cwdFallback = await open(opencodeConfig, "auto", {
      FAKE_ACP_LIST: "1",
      FAKE_ACP_LIST_REQUIRE_NO_CWD: "1",
      FAKE_ACP_LIST_TITLE: "Symlink Workspace Title",
    });
    await cwdFallback.session.send(text("list-title-turn"));
    await cwdFallback.events.waitFor("turn.done");
    expect(await cwdFallback.events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Symlink Workspace Title",
      source: "native",
    });

    // 4. listNativeSessions() never leaks unsanitized injected-prompt titles.
    const dirtyFx = fixtureEnv("opencode", "fake-acp.mjs", {
      FAKE_ACP_LIST: "1",
      FAKE_ACP_SESSION_TITLE: "<ramulus-library-context>\n## Ramulus Environment\n- Env: Host This Mac",
    });
    const dirtyListed = await createAcpAdapter(opencodeConfig, { env: dirtyFx.env }).listNativeSessions?.(dirtyFx.dir);
    expect(dirtyListed).toHaveLength(1);
    expect(dirtyListed?.[0]?.title).toMatch(/^OpenCode /);
    expect(dirtyListed?.[0]?.preview).toBeNull();
  });

  it("reads Antigravity (agy) native transcripts directly from disk without spawning a CLI process", async () => {
    const agyConfig = additionalAcpAgents.find(({ id }) => id === "agy");
    if (!agyConfig) throw new Error("Missing agy config");
    const root = mkdtempSync(join(tmpdir(), "ramulus-agy-history-"));
    try {
      const appData = join(root, ".gemini", "antigravity-cli");
      const writeTranscript = (sessionId: string, rows: Record<string, unknown>[]) => {
        const logDir = join(appData, "brain", sessionId, ".system_generated", "logs");
        mkdirSync(logDir, { recursive: true });
        writeFileSync(join(logDir, "transcript.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
      };

      writeTranscript("454cb4ac-723c-4a79-8ff3-1892b2c70a44", [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-04T06:11:03Z",
          content:
            "<USER_REQUEST>\n为啥好像我ramulus的codex挂了用不了\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>",
        },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", thinking: "Inspecting..." },
        { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "tool output" },
        {
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "CANCELED",
          model: "gemini-4-neon-xhigh",
          thinking: "Still thinking when Host restarted",
        },
      ]);

      writeTranscript("8c985874-458c-4d3b-a6f7-00085db98b98", [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-04T06:08:18Z",
          content: "<USER_REQUEST>\n你的思考强度是什么\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          content: "当前配置的思考强度是 XHigh。",
          thinking: "Answering directly.",
        },
      ]);

      writeTranscript("11111111-2222-3333-4444-555555555555", [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-04T06:15:00Z",
          content: "<USER_REQUEST>\nRun a tool\n</USER_REQUEST>",
        },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", thinking: "Calling tool" },
        { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "tool finished" },
      ]);

      // Point binary to a nonexistent path to prove disk reader never spawns `agy`.
      const adapter = createAcpAdapter(agyConfig, {
        env: {
          ...process.env,
          HOME: root,
          ANTIGRAVITY_APP_DATA_DIR: appData,
          RAMULUS_AGENT_AGY_BIN: join(root, "nonexistent-agy-bin"),
        },
      });

      const canceled = await adapter.readNativeHistory?.(
        { executor: "agy", nativeId: "454cb4ac-723c-4a79-8ff3-1892b2c70a44" },
        root,
      );
      expect(canceled).toEqual([
        expect.objectContaining({
          turnIndex: 1,
          userText: "为啥好像我ramulus的codex挂了用不了",
          assistantText: "",
          status: "interrupted",
          model: "gemini-4-neon-xhigh",
        }),
      ]);

      const completed = await adapter.readNativeHistory?.(
        { executor: "agy", nativeId: "8c985874-458c-4d3b-a6f7-00085db98b98" },
        root,
      );
      expect(completed).toEqual([
        expect.objectContaining({
          turnIndex: 1,
          userText: "你的思考强度是什么",
          assistantText: "当前配置的思考强度是 XHigh。",
          status: "completed",
        }),
      ]);

      const unfinished = await adapter.readNativeHistory?.(
        { executor: "agy", nativeId: "11111111-2222-3333-4444-555555555555" },
        root,
      );
      expect(unfinished).toEqual([
        expect.objectContaining({
          turnIndex: 1,
          userText: "Run a tool",
          assistantText: "",
          status: "unknown",
        }),
      ]);

      // Rejects traversal native IDs cleanly without reading outside brain/.
      const invalid = await adapter.readNativeHistory?.({ executor: "agy", nativeId: "../escape" }, root);
      expect(invalid).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("extracts authoritative PromptResponse.usage (output + cache + reasoning) separately from context usage_update", async () => {
    const agyConfig = additionalAcpAgents.find((a) => a.id === "agy");
    expect(agyConfig).toBeDefined();

    // Unit-level normalization across exclusive (agy) and inclusive ACP usage payloads
    expect(
      normalizeAcpPromptUsage(
        {
          inputTokens: 11620,
          outputTokens: 142,
          cachedReadTokens: 7304,
          cachedWriteTokens: 0,
          thoughtTokens: 92,
          totalTokens: 19066,
        },
        "agy",
      ),
    ).toEqual({
      inputTokens: 18924,
      outputTokens: 142,
      cacheReadTokens: 7304,
      cacheWriteTokens: 0,
      reasoningTokens: 92,
      costUsd: null,
    });
    expect(
      normalizeAcpPromptUsage(
        {
          inputTokens: 2159,
          outputTokens: 7,
          cachedReadTokens: 7514,
          cachedWriteTokens: 0,
          thoughtTokens: 5,
          totalTokens: 9680,
        },
        "agy",
      ),
    ).toEqual({
      inputTokens: 9673,
      outputTokens: 7,
      cacheReadTokens: 7514,
      cacheWriteTokens: 0,
      reasoningTokens: 5,
      costUsd: null,
    });
    expect(
      normalizeAcpPromptUsage(
        {
          inputTokens: 10000,
          outputTokens: 500,
          cachedReadTokens: 6000,
          cachedWriteTokens: 0,
          totalTokens: 10500,
        },
        "opencode",
      ),
    ).toEqual({
      inputTokens: 10000,
      outputTokens: 500,
      cacheReadTokens: 6000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
    });
    expect(normalizeAcpPromptUsage({}, "agy")).toBeNull();

    // Protocol wire flow: agy multi-step `usage_update` (context) + `PromptResponse.usage` (turn)
    const { session, events } = await open(agyConfig!, "ask");
    await session.send(text("usage-agy"));
    expect(await events.waitFor("turn.done")).toEqual({ type: "turn.done", status: "completed", message: null });

    const usageEvents = events.of("usage");
    expect(usageEvents).toEqual([
      {
        type: "usage",
        scope: "context",
        inputTokens: 9469,
        outputTokens: 0,
        contextTokens: 9469,
        contextWindow: 1048576,
      },
      {
        type: "usage",
        scope: "context",
        inputTokens: 9597,
        outputTokens: 0,
        contextTokens: 9597,
        contextWindow: 1048576,
      },
      {
        type: "usage",
        scope: "turn",
        inputTokens: 18924,
        outputTokens: 142,
        cacheReadTokens: 7304,
        reasoningTokens: 92,
        contextTokens: 9597,
        contextWindow: 1048576,
      },
    ]);

    // Inclusive ACP server keeps inputTokens inclusive without double-adding cacheReadTokens
    const turn2 = await open(opencodeConfig, "auto");
    await turn2.session.send(text("usage-inclusive"));
    expect(await turn2.events.waitFor("turn.done")).toEqual({ type: "turn.done", status: "completed", message: null });
    expect(turn2.events.of("usage").at(-1)).toEqual({
      type: "usage",
      scope: "turn",
      inputTokens: 10000,
      outputTokens: 500,
      cacheReadTokens: 6000,
      contextTokens: 10500,
      contextWindow: 200000,
    });
  });

  it("switches Copilot permissions live via ACP select configOption allow_all (off / auto / on)", async () => {
    const copilot = requireAcpAgent("copilot");
    const { fx, session } = await open(copilot, "ask", { FAKE_ACP_COPILOT_PERMS: "1" });
    // Initial allow_all is already "off": no redundant set_config_option on start.
    expect(fx.inbound().some((f) => f.method === "session/set_config_option")).toBe(false);

    expect(await session.setPermissionMode?.("auto")).toBe(true);
    expect(await session.setPermissionMode?.("full")).toBe(true);
    expect(await session.setPermissionMode?.("ask")).toBe(true);
    expect(fx.inbound().filter((f) => f.method === "session/set_config_option")).toMatchObject([
      { params: { sessionId: "sess-1", configId: "allow_all", value: "auto" } },
      { params: { sessionId: "sess-1", configId: "allow_all", value: "on" } },
      { params: { sessionId: "sess-1", configId: "allow_all", value: "off" } },
    ]);
  });

  it("switches Cline permissions live via ACP boolean configOption auto_approve and rejects unsupported auto mode", async () => {
    const cline = requireAcpAgent("cline");
    const { fx, session } = await open(cline, "ask", { FAKE_ACP_CLINE_PERMS: "1" });
    expect(fx.inbound().some((f) => f.method === "session/set_config_option")).toBe(false);

    expect(await session.setPermissionMode?.("full")).toBe(true);
    expect(await session.setPermissionMode?.("ask")).toBe(true);
    expect(fx.inbound().filter((f) => f.method === "session/set_config_option")).toMatchObject([
      { params: { sessionId: "sess-1", configId: "auto_approve", type: "boolean", value: true } },
      { params: { sessionId: "sess-1", configId: "auto_approve", type: "boolean", value: false } },
    ]);

    await expect(session.setPermissionMode?.("auto")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("maps Goose, Qoder, and Devin native ACP session modes honestly", async () => {
    const goose = requireAcpAgent("goose");
    const gooseModes = JSON.stringify({
      currentModeId: "auto",
      availableModes: [
        { id: "auto", name: "auto" },
        { id: "approve", name: "approve" },
        { id: "smart_approve", name: "smart_approve" },
      ],
    });
    const g = await open(goose, "ask", { FAKE_ACP_MODES_JSON: gooseModes });
    expect(await g.session.setPermissionMode?.("auto")).toBe(true);
    expect(await g.session.setPermissionMode?.("full")).toBe(true);
    expect(g.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
      { params: { modeId: "approve" } },
      { params: { modeId: "smart_approve" } },
      { params: { modeId: "auto" } },
    ]);

    const qoder = requireAcpAgent("qoder");
    const qoderModes = JSON.stringify({
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "auto", name: "Auto" },
        { id: "dontAsk", name: "Don't Ask" },
        { id: "yolo", name: "Bypass Permissions" },
      ],
    });
    const q = await open(qoder, "auto", { FAKE_ACP_MODES_JSON: qoderModes });
    expect(await q.session.setPermissionMode?.("full")).toBe(true);
    expect(await q.session.setPermissionMode?.("ask")).toBe(true);
    expect(q.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
      { params: { modeId: "auto" } },
      { params: { modeId: "yolo" } },
      { params: { modeId: "default" } },
    ]);

    const devin = requireAcpAgent("devin");
    const devinModes = JSON.stringify({
      currentModeId: "accept-edits",
      availableModes: [
        { id: "accept-edits", name: "Code" },
        { id: "smart", name: "Smart" },
        { id: "ask", name: "Ask" },
        { id: "plan", name: "Plan" },
        { id: "bypass", name: "Bypass Permissions" },
      ],
    });
    const d = await open(devin, "auto", { FAKE_ACP_MODES_JSON: devinModes });
    expect(await d.session.setPermissionMode?.("full")).toBe(true);
    expect(await d.session.setPermissionMode?.("ask")).toBe(true);
    expect(await d.session.setPermissionMode?.("read-only")).toBe(true);
    expect(d.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
      { params: { modeId: "smart" } },
      { params: { modeId: "bypass" } },
      { params: { modeId: "ask" } },
      { params: { modeId: "plan" } },
    ]);
  });

  it("applies launch-time args/env/session-meta for Grok Build, Oh My Pi, DeepSeek Harness, and OpenCode and requests relaunch on switch", async () => {
    // Grok Build: `grok agent --no-leader stdio` with session `_meta` for ask/auto/full and relaunch on switch
    const grok = requireAcpAgent("grok");
    const gAsk = await open(grok, "ask");
    expect(gAsk.fx.argv()).toEqual(["agent", "--no-leader", "stdio"]);
    expect(
      (gAsk.fx.inbound().find((f) => f.method === "session/new")?.params as { _meta?: Record<string, unknown> })?._meta,
    ).toMatchObject({ yoloMode: false, autoMode: false });
    expect(await gAsk.session.setPermissionMode?.("ask")).toBe(true);
    expect(await gAsk.session.setPermissionMode?.("auto")).toBe(false);

    const gFull = await open(grok, "full");
    expect(gFull.fx.argv()).toEqual(["agent", "--no-leader", "stdio"]);
    expect(
      (gFull.fx.inbound().find((f) => f.method === "session/new")?.params as { _meta?: Record<string, unknown> })
        ?._meta,
    ).toMatchObject({ yoloMode: true });
    expect(await gFull.session.setPermissionMode?.("full")).toBe(true);
    expect(await gFull.session.setPermissionMode?.("auto")).toBe(false);

    // Oh My Pi: --approval-mode=<always-ask|write|yolo>
    const omp = requireAcpAgent("omp");
    const ompAsk = await open(omp, "ask");
    expect(ompAsk.fx.argv()).toEqual(["acp", "--approval-mode=always-ask"]);
    expect(await ompAsk.session.setPermissionMode?.("ask")).toBe(true);
    expect(await ompAsk.session.setPermissionMode?.("auto")).toBe(false);
    const ompFull = await open(omp, "full");
    expect(ompFull.fx.argv()).toEqual(["acp", "--approval-mode=yolo"]);

    // DeepSeek Harness: DSH_PERMISSION_MODE env
    const dsh = requireAcpAgent("deepseek-harness");
    const dshAsk = await open(dsh, "ask");
    expect(dshAsk.fx.log().find((e) => e.env)?.env).toMatchObject({ DSH_PERMISSION_MODE: "read-only" });
    expect(await dshAsk.session.setPermissionMode?.("full")).toBe(false);
    const dshFull = await open(dsh, "full");
    expect(dshFull.fx.log().find((e) => e.env)?.env).toMatchObject({ DSH_PERMISSION_MODE: "danger-full-access" });

    // OpenCode: OPENCODE_CONFIG_CONTENT permission overlay preserves staged keys and leaves `auto` untouched
    const ocAsk = await open(opencodeConfig, "ask", {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/tmp/a.md"] }),
    });
    const ocAskEnv = ocAsk.fx.log().find((e) => e.env)?.env as { OPENCODE_CONFIG_CONTENT?: string };
    expect(JSON.parse(ocAskEnv.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      instructions: ["/tmp/a.md"],
      permission: { "*": "ask", read: "allow", glob: "allow", grep: "allow", list: "allow" },
    });
    expect(await ocAsk.session.setPermissionMode?.("auto")).toBe(false);

    const ocAuto = await open(opencodeConfig, "auto", {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/tmp/a.md"] }),
    });
    const ocAutoEnv = ocAuto.fx.log().find((e) => e.env)?.env as { OPENCODE_CONFIG_CONTENT?: string };
    expect(JSON.parse(ocAutoEnv.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({ instructions: ["/tmp/a.md"] });
    expect(await ocAuto.session.setPermissionMode?.("full")).toBe(false);

    const ocFull = await open(opencodeConfig, "full");
    const ocFullEnv = ocFull.fx.log().find((e) => e.env)?.env as { OPENCODE_CONFIG_CONTENT?: string };
    expect(JSON.parse(ocFullEnv.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({ permission: "allow" });
  });

  it("hydrates Antigravity async invoke_subagent transcripts without prematurely closing on empty launch completion", async () => {
    const agy = requireAcpAgent("agy");
    const agyHome = mkdtempSync(join(tmpdir(), "ramulus-agy-acp-sub-"));
    try {
      const { session, events } = await open(agy, "auto", {
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: "agy-parent-session-0001",
        ANTIGRAVITY_APP_DATA_DIR: agyHome,
      });

      await session.send(text("agy-subagent-async"));
      await events.waitFor("turn.done");

      expect(events.of("subagent.started")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          parentToolCallId: "call_agy_sub_1",
          title: "Project Import Auditor",
          role: "Project Import Auditor",
          prompt: "Audit project multi-folder import flow",
          background: true,
        }),
      );
      expect(events.of("reasoning.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          text: "Inspecting workspace import dialog and host command validation.",
        }),
      );
      expect(events.of("plan.updated")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          entries: [{ text: "Audit import flow", status: "in_progress" }],
        }),
      );
      expect(events.of("tool.started")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          toolKind: "read",
          title: "File README.md",
        }),
      );
      expect(events.of("tool.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          status: "completed",
          exitCode: 0,
          output: expect.stringContaining("audit-ok"),
        }),
      );
      expect(events.of("text.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          text: "# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.",
        }),
      );
      expect(events.of("subagent.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_sub_1",
          status: "completed",
          output: "# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.",
          summary: "# Import Flow Audit Verified multi-folder workspace registration and nested path guards.",
        }),
      );
    } finally {
      rmSync(agyHome, { recursive: true, force: true });
    }
  });

  it("handles Antigravity subagent launch failures, post-turn background completion, and non-disk fallback cleanly", async () => {
    const agy = requireAcpAgent("agy");
    const agyHome = mkdtempSync(join(tmpdir(), "ramulus-agy-acp-sub-bg-"));
    try {
      // 1. Launch failure settles subagent immediately as failed.
      const failRun = await open(agy, "auto", {
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: "agy-parent-fail-0001",
        ANTIGRAVITY_APP_DATA_DIR: agyHome,
      });
      await failRun.session.send(text("agy-subagent-launch-fail"));
      await failRun.events.waitFor("turn.done");
      expect(failRun.events.of("subagent.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_fail_1",
          status: "failed",
          summary: "Unknown subagent type: missing",
        }),
      );

      // 2. Non-disk spawn settles cleanly when parent turn finishes (no hanging subagent).
      const noDiskRun = await open(agy, "auto", {
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: "agy-parent-nodisk-0001",
        ANTIGRAVITY_APP_DATA_DIR: agyHome,
      });
      await noDiskRun.session.send(text("agy-subagent-nodisk"));
      await noDiskRun.events.waitFor("turn.done");
      expect(noDiskRun.events.of("subagent.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "call_agy_nodisk_1",
          status: "completed",
        }),
      );

      // 3. Bound background subagent stays alive past parent end_turn and finishes asynchronously afterwards.
      const bgRun = await open(agy, "auto", {
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: "agy-parent-bg-0001",
        ANTIGRAVITY_APP_DATA_DIR: agyHome,
      });
      await bgRun.session.send(text("agy-subagent-bg-after-turn"));
      await bgRun.events.waitFor("turn.done");
      expect(bgRun.events.of("subagent.done")).toHaveLength(0);
      const doneEv = await bgRun.events.waitFor("subagent.done");
      expect(doneEv).toMatchObject({
        subagentId: "call_agy_sub_1",
        status: "completed",
        output: "# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.",
      });
    } finally {
      rmSync(agyHome, { recursive: true, force: true });
    }
  });

  it("supports liveModeFallback arrays and honors nativeModes fallback when server omits modes", async () => {
    const customCfg: AcpAgentConfig = {
      id: "kiro",
      name: "Kiro Test",
      command: "kiro-cli",
      args: ["acp"],
      loginCommand: null,
      nativeModes: ["auto"],
      modes: {
        ask: ["default", "ask"],
        auto: ["auto", "acceptEdits"],
      },
      launchModes: {
        full: { args: ["--trust-all-tools"], liveModeFallback: ["trust-all", "yolo"] },
      },
    };

    // 1. liveModeFallback array picks the first candidate advertised by the server (`yolo`).
    const modesWithYolo = JSON.stringify({
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "auto", name: "Auto" },
        { id: "yolo", name: "YOLO" },
      ],
    });
    const run1 = await open(customCfg, "auto", { FAKE_ACP_MODES_JSON: modesWithYolo });
    expect(await run1.session.setPermissionMode?.("full")).toBe(true);
    expect(run1.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
      { params: { modeId: "auto" } },
      { params: { modeId: "yolo" } },
    ]);

    // 2. When server omits matching candidates, nativeModes (`auto`) succeeds without crashing,
    //    while liveModeFallback returns false (relaunch) and non-native (`ask`) throws unsupported.
    const noMatchingModes = JSON.stringify({
      currentModeId: "custom-only",
      availableModes: [{ id: "custom-only", name: "Custom" }],
    });
    const run2 = await open(customCfg, "auto", { FAKE_ACP_MODES_JSON: noMatchingModes });
    expect(run2.fx.inbound().some((f) => f.method === "session/set_mode")).toBe(false);
    expect(await run2.session.setPermissionMode?.("full")).toBe(false);
    await expect(run2.session.setPermissionMode?.("ask")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("runs lightweight probeInitialize for needs-login and warm cached catalogs, preserves terminal authArgs, applies rate limits, and gates logout RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-probe-gate-"));
    try {
      const logFile = join(dir, "rpc-log.jsonl");
      const fakeBin = join(dir, "mock-acp-server");
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("mock-acp 2.0.0\\n");
  process.exit(0);
}
const logPath = process.env.MOCK_LOG;
const record = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };
record({ argv: process.argv.slice(2) });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ method: msg.method, params: msg.params });
  const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
  if (msg.method === "initialize") {
    const canLogout = process.env.MOCK_SUPPORTS_LOGOUT === "1";
    const loadSession = process.env.MOCK_LOAD_SESSION === "1";
    const imageCap = process.env.MOCK_IMAGE_CAP === "1";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession,
          promptCapabilities: { image: imageCap, audio: false, embeddedContext: false },
          sessionCapabilities: {},
          ...(canLogout ? { auth: { logout: {} } } : {}),
        },
        authMethods: [
          { id: "term-oauth", name: "Browser CLI Login", type: "terminal", args: ["login", "--browser"] },
          { id: "agent-token", name: "Agent Auth" },
        ],
      },
    });
  } else if (msg.method === "logout") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unexpected " + msg.method } });
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(fakeBin, 0o755);

      const readLog = () =>
        existsSync(logFile)
          ? readFileSync(logFile, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l) as Record<string, unknown>)
          : [];

      // Case 1: needs-login still runs lightweight probeInitialize, discovers terminal authArgs,
      // upgrades canLogout, and honestly reflects loadSession=false, imageInput=true, questions=false.
      const needsLoginCfg: AcpAgentConfig = {
        id: "hermes",
        name: "Mock ACP",
        command: "mock-acp-server",
        args: ["acp"],
        loginCommand: null,
        modelCatalog: true,
        supportsIsolatedProfiles: false,
        modes: {},
        nativeModes: ["auto"],
        probeLogin: async () => ({ state: "needs-login" }),
      };
      const needsLoginAdapter = createAcpAdapter(needsLoginCfg, {
        env: {
          PATH: process.env.PATH,
          MOCK_LOG: logFile,
          MOCK_SUPPORTS_LOGOUT: "1",
          MOCK_LOAD_SESSION: "0",
          MOCK_IMAGE_CAP: "1",
        },
      });
      const r1 = await needsLoginAdapter.probe(undefined, undefined, {
        binaryOverride: fakeBin,
        extraArgs: ["--profile", "p1"],
      });
      expect(r1.status).toBe("needs-login");
      expect(r1.auth?.supportsIsolatedProfiles).toBe(false);
      expect(r1.auth?.canLogout).toBe(true);
      expect(r1.auth?.methods).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "term-oauth",
            channel: "auth_pty",
            terminalArgs: ["login", "--browser"],
            recommendedForRemote: false,
          }),
          expect.objectContaining({
            id: "agent-token",
            channel: "acp_authenticate",
          }),
        ]),
      );
      expect(r1.capabilities).toMatchObject({
        resume: false,
        imageInput: true,
        attachments: { images: true, files: false },
        questions: false,
      });
      const entries1 = readLog();
      expect(entries1.some((e) => e.method === "initialize")).toBe(true);
      expect(entries1.some((e) => e.method === "session/new")).toBe(false);
      expect(entries1.find((e) => Array.isArray(e.argv))?.argv).toEqual(["acp", "--profile", "p1"]);

      // Case 2: modelCatalog=true with warm cached models still runs lightweight probeInitialize AND awaits readRateLimits!
      writeFileSync(logFile, "");
      let seenProbeLoginArgs: readonly string[] | undefined;
      let seenRateLimitArgs: readonly string[] | undefined;
      const warmCacheCfg: AcpAgentConfig = {
        id: "hermes",
        name: "Mock Warm ACP",
        command: "mock-acp-server",
        args: ["acp"],
        loginCommand: null,
        modelCatalog: true,
        modes: {},
        nativeModes: ["auto"],
        probeLogin: async (_bin, _env, _sig, extraArgs) => {
          seenProbeLoginArgs = extraArgs;
          return {
            state: "ready",
            models: [{ id: "cached-1", label: "Cached 1", efforts: [], defaultEffort: null, isDefault: true }],
            auth: {
              topology: "multi-provider",
              state: "authenticated",
              accounts: [
                {
                  id: "acct-1",
                  provider: "nous",
                  source: "native_store",
                  authKind: "api_key",
                  status: "active",
                  email: null,
                  displayName: "Nous",
                  orgOrWorkspace: null,
                  plan: null,
                  endpoint: null,
                  expiresAt: null,
                  rateLimits: null,
                  isActive: true,
                },
              ],
              activeAccountId: "acct-1",
              canSwitchAccount: false,
              canLogout: false,
              supportsIsolatedProfiles: true,
              methods: [],
              manualCommand: null,
              lastCheckedAt: Date.now(),
            },
          };
        },
        readRateLimits: async (_bin, _env, _sig, extraArgs) => {
          seenRateLimitArgs = extraArgs;
          return {
            ordinaryUsageAllowed: true,
            windows: [{ id: "5h", label: "5-hour window", usedPercent: 42, resetsAt: null }],
            spendControlReached: false,
            updatedAt: Date.now(),
          };
        },
      };
      const warmAdapter = createAcpAdapter(warmCacheCfg, {
        env: {
          PATH: process.env.PATH,
          MOCK_LOG: logFile,
          MOCK_SUPPORTS_LOGOUT: "1",
          MOCK_LOAD_SESSION: "1",
          MOCK_IMAGE_CAP: "0",
        },
      });
      const r2 = await warmAdapter.probe(undefined, undefined, {
        binaryOverride: fakeBin,
        extraArgs: ["--tenant", "t2"],
      });
      expect(r2.status).toBe("ready");
      expect(r2.models.map((m) => m.id)).toEqual(["cached-1"]);
      expect(r2.capabilities).toMatchObject({
        resume: true,
        imageInput: false,
        attachments: { images: false, files: false },
      });
      expect(r2.auth?.canLogout).toBe(true);
      expect(r2.auth?.accounts[0]?.rateLimits?.windows[0]?.usedPercent).toBe(42);
      expect(seenProbeLoginArgs).toEqual(["--tenant", "t2"]);
      expect(seenRateLimitArgs).toEqual(["--tenant", "t2"]);
      expect(readLog().some((e) => e.method === "session/new")).toBe(false);

      // Case 3: logoutProtocol() calls logout RPC only when agentCapabilities.auth.logout is advertised.
      writeFileSync(logFile, "");
      await warmAdapter.auth!.logout!({
        env: {
          PATH: process.env.PATH,
          RAMULUS_AGENT_HERMES_BIN: fakeBin,
          MOCK_LOG: logFile,
          MOCK_SUPPORTS_LOGOUT: "1",
        },
        extraArgs: ["--logout-flag"],
      });
      expect(readLog().some((e) => e.method === "logout")).toBe(true);
      expect(readLog().find((e) => Array.isArray(e.argv))?.argv).toEqual(["acp", "--logout-flag"]);

      writeFileSync(logFile, "");
      await expect(
        warmAdapter.auth!.logout!({
          env: {
            PATH: process.env.PATH,
            RAMULUS_AGENT_HERMES_BIN: fakeBin,
            MOCK_LOG: logFile,
            MOCK_SUPPORTS_LOGOUT: "0",
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      expect(readLog().some((e) => e.method === "logout")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forwards extraArgs/env/binaryOverride in modelEffortOptions, logoutArgs, and agy disk history (with transcript_full fallback)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-extra-args-"));
    try {
      // 1. modelEffortOptions forwards env, extraArgs, and binaryOverride.
      const fx = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
      const fakeBin = fx.env.RAMULUS_AGENT_OPENCODE_BIN!;
      const ocAdapter = createAcpAdapter(opencodeConfig, { env: { PATH: "/nonexistent" } });
      const efforts = await ocAdapter.modelEffortOptions?.(fx.dir, "m2", {
        env: { ...fx.env, RAMULUS_AGENT_OPENCODE_BIN: undefined },
        extraArgs: ["--custom-profile"],
        binaryOverride: fakeBin,
      });
      expect(efforts).toEqual({ efforts: ["medium", "high"], defaultEffort: "medium" });
      expect(fx.argv()).toEqual(["acp", "--custom-profile"]);

      // 2. auth.logout forwards extraArgs to config.logoutArgs.
      const logoutLog = join(dir, "logout-args.json");
      const logoutBin = join(dir, "fake-logout");
      writeFileSync(
        logoutBin,
        `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(logoutLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`,
        { mode: 0o755 },
      );
      chmodSync(logoutBin, 0o755);
      const logoutCfg: AcpAgentConfig = {
        id: "qoder",
        name: "Qoder",
        command: "qodercli",
        args: ["--acp"],
        loginCommand: null,
        logoutArgs: ["logout"],
        modes: {},
        nativeModes: ["auto"],
      };
      const logoutAdapter = createAcpAdapter(logoutCfg, { env: { PATH: process.env.PATH } });
      await logoutAdapter.auth!.logout!({
        env: { PATH: process.env.PATH, RAMULUS_AGENT_QODER_BIN: logoutBin },
        extraArgs: ["--config-dir", "/tmp/isolated-qoder"],
      });
      expect(JSON.parse(readFileSync(logoutLog, "utf8"))).toEqual(["logout", "--config-dir", "/tmp/isolated-qoder"]);

      // 3. agy readNativeHistory forwards extraArgs (--gemini-dir / --app-data-dir) AND falls back to transcript_full.jsonl.
      const agyConfig = requireAcpAgent("agy");
      const customGeminiDir = join(dir, "custom-gemini");
      const customSessionId = "abcdef12-3456-7890-abcd-ef1234567890";
      const logsDir = join(customGeminiDir, "custom-app", "brain", customSessionId, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, "transcript_full.jsonl"),
        `${[
          JSON.stringify({
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-06T10:00:00Z",
            content: "<USER_REQUEST>\nFrom full transcript\n</USER_REQUEST>",
          }),
          JSON.stringify({
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Recovered from transcript_full.jsonl",
          }),
        ].join("\n")}\n`,
      );
      const agyAdapter = createAcpAdapter(agyConfig, {
        env: { PATH: "/nonexistent", HOME: join(dir, "empty-home") },
      });
      const turns = await agyAdapter.readNativeHistory?.(
        { executor: "agy", nativeId: customSessionId },
        dir,
        undefined,
        ["--gemini-dir", customGeminiDir, "--app-data-dir", "custom-app"],
      );
      expect(turns).toEqual([
        expect.objectContaining({
          userText: "From full transcript",
          assistantText: "Recovered from transcript_full.jsonl",
          status: "completed",
        }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires Grok disk history for listNativeSessions/readNativeHistory/readNativeHistoryPage and coalesces multi-chunk ACP replayHistory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-grok-replay-"));
    try {
      const workspaceDir = join(dir, "repo");
      mkdirSync(workspaceDir, { recursive: true });
      const grokHome = join(dir, ".grok");
      const sessionId = "grok-disk-sess-1";
      const sessDir = join(grokHome, "sessions", encodeURIComponent(workspaceDir), sessionId);
      mkdirSync(sessDir, { recursive: true });
      writeFileSync(
        join(sessDir, "summary.json"),
        JSON.stringify({
          info: { id: sessionId, cwd: workspaceDir },
          generated_title: "Disk Grok Session",
          created_at: "2026-12-06T08:00:00Z",
          updated_at: "2026-12-06T08:05:00Z",
        }),
      );
      const grokFrame = (update: Record<string, unknown>) =>
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      writeFileSync(
        join(sessDir, "updates.jsonl"),
        `${[
          grokFrame({
            sessionUpdate: "user_message_chunk",
            _meta: { promptIndex: 0 },
            content: { type: "text", text: "First question" },
          }),
          grokFrame({
            sessionUpdate: "agent_message_chunk",
            _meta: { promptIndex: 0 },
            content: { type: "text", text: "First answer" },
          }),
          grokFrame({
            sessionUpdate: "user_message_chunk",
            _meta: { promptIndex: 1 },
            content: { type: "text", text: "Second question" },
          }),
          grokFrame({
            sessionUpdate: "agent_message_chunk",
            _meta: { promptIndex: 1 },
            content: { type: "text", text: "Second answer" },
          }),
        ].join("\n")}\n`,
      );

      const grokConfig = requireAcpAgent("grok");
      // Nonexistent binary proves disk reads never spawn `grok`.
      const diskAdapter = createAcpAdapter(grokConfig, {
        env: {
          PATH: "/nonexistent",
          GROK_HOME: grokHome,
          RAMULUS_AGENT_GROK_BIN: join(dir, "nonexistent-grok"),
        },
      });
      const listed = await diskAdapter.listNativeSessions?.(workspaceDir);
      expect(listed).toHaveLength(1);
      expect(listed?.[0]).toMatchObject({
        executor: "grok",
        nativeId: sessionId,
        title: "Disk Grok Session",
      });
      const allTurns = await diskAdapter.readNativeHistory?.({ executor: "grok", nativeId: sessionId }, workspaceDir);
      expect(allTurns).toHaveLength(2);
      expect(allTurns?.[0]).toMatchObject({ userText: "First question", assistantText: "First answer" });
      expect(allTurns?.[1]).toMatchObject({ userText: "Second question", assistantText: "Second answer" });

      const page = await diskAdapter.readNativeHistoryPage?.({ executor: "grok", nativeId: sessionId }, workspaceDir, {
        limit: 1,
      });
      expect(page).toMatchObject({
        totalTurns: 2,
        hasMore: true,
        oldestTurnIndex: 2,
      });
      expect(page?.turns).toHaveLength(1);
      expect(page?.turns[0]?.userText).toBe("Second question");

      // Fallback to ACP session/load + verify consecutive user_message_chunk coalescing in #replayHistory.
      const replayBin = join(dir, "fake-replay-acp");
      writeFileSync(
        replayBin,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (p) => process.stdout.write(JSON.stringify(p) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    const upd = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: u } });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello " } });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "from " } });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "chunks" } });
    upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply 1" } });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Follow " } });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "up" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run check", kind: "execute", status: "completed" });
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Third turn" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply 3" } });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(replayBin, 0o755);

      const fallbackAdapter = createAcpAdapter(grokConfig, {
        env: {
          PATH: process.env.PATH,
          GROK_HOME: join(dir, "empty-grok-home"),
          RAMULUS_AGENT_GROK_BIN: replayBin,
        },
      });
      const fallbackPage = await fallbackAdapter.readNativeHistoryPage?.(
        { executor: "grok", nativeId: "missing-on-disk" },
        workspaceDir,
        { limit: 10 },
      );
      expect(fallbackPage?.turns).toEqual([
        expect.objectContaining({
          turnIndex: 1,
          userText: "Hello from chunks",
          reasoningText: "Thinking...",
          assistantText: "Reply 1",
        }),
        expect.objectContaining({
          turnIndex: 2,
          userText: "Follow up",
          assistantText: "",
        }),
        expect.objectContaining({
          turnIndex: 3,
          userText: "Third turn",
          assistantText: "Reply 3",
        }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles empty optional elicitation submit as accept and withdraws URL elicitation on elicitation/complete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-elicit-"));
    try {
      const fakeBin = join(dir, "fake-elicit-acp");
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (p) => process.stdout.write(JSON.stringify(p) + "\\n");
let nextId = 500;
const waiting = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) {
    const cb = waiting.get(msg.id);
    waiting.delete(msg.id);
    cb?.(msg.result ?? {});
    return;
  }
  const req = (method, params, cb) => {
    const id = nextId++;
    waiting.set(id, cb);
    send({ jsonrpc: "2.0", id, method, params });
  };
  const upd = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "el-sess-1" } });
  } else if (msg.method === "session/prompt") {
    const promptText = msg.params.prompt?.[0]?.text ?? "";
    const sid = msg.params.sessionId;
    if (promptText === "optional-form") {
      req("elicitation/create", {
        sessionId: sid,
        mode: "form",
        message: "Optional notes",
        requestedSchema: {
          type: "object",
          properties: { notes: { type: "string", title: "Notes" } },
        },
      }, (res) => {
        upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RES:" + JSON.stringify(res) } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
    } else if (promptText === "required-form") {
      req("elicitation/create", {
        sessionId: sid,
        mode: "form",
        message: "Required token",
        requestedSchema: {
          type: "object",
          properties: { token: { type: "string", title: "Token" } },
          required: ["token"],
        },
      }, (res) => {
        upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RES:" + JSON.stringify(res) } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
    } else if (promptText === "url-complete") {
      req("elicitation/create", {
        sessionId: sid,
        mode: "url",
        elicitationId: "url-el-42",
        url: "https://example.com/auth",
        message: "Complete in browser",
      }, () => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "elicitation/complete", params: { elicitationId: "url-el-42" } });
      }, 40);
    }
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(fakeBin, 0o755);

      const cfg: AcpAgentConfig = {
        id: "opencode",
        name: "Elicit ACP",
        command: "fake-elicit-acp",
        args: ["acp"],
        loginCommand: null,
        modes: {},
        nativeModes: ["auto"],
      };
      const adapter = createAcpAdapter(cfg, {
        env: { PATH: process.env.PATH, RAMULUS_AGENT_OPENCODE_BIN: fakeBin },
      });
      const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
      sessions.push(session);
      const log = new EventLog(session);

      // 1. All-optional form submitted empty -> accept with empty content {}.
      await session.send(text("optional-form"));
      await EventLog.until(() => log.of("question.requested").length === 1);
      await session.answer(log.of("question.requested")[0]!.requestId, { kind: "question", answers: {} });
      await EventLog.until(() => log.of("turn.done").length === 1);
      expect(log.of("text.done").at(-1)?.text).toBe('RES:{"action":"accept","content":{}}');

      // 2. Required form submitted empty -> decline.
      await session.send(text("required-form"));
      await EventLog.until(() => log.of("question.requested").length === 2);
      await session.answer(log.of("question.requested")[1]!.requestId, { kind: "question", answers: {} });
      await EventLog.until(() => log.of("turn.done").length === 2);
      expect(log.of("text.done").at(-1)?.text).toBe('RES:{"action":"decline"}');

      // 3. URL elicitation automatically withdrawn with request.cancelled when agent sends elicitation/complete.
      await session.send(text("url-complete"));
      await EventLog.until(() => log.of("question.requested").length === 3);
      const urlReqId = log.of("question.requested")[2]!.requestId;
      const cancelled = await log.waitFor("request.cancelled");
      expect(cancelled).toEqual({ type: "request.cancelled", requestId: urlReqId });
      await EventLog.until(() => log.of("turn.done").length === 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates Gemini listCommands into a disposable home and fixes OpenCode env-key accounts & disk canSwitchAccount", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-gem-oc-"));
    try {
      // 1. Gemini listCommands must run with an isolated temp GEMINI_CLI_HOME (not real HOME) and clean it up.
      const realHome = join(dir, "real-home");
      mkdirSync(join(realHome, ".gemini", "commands"), { recursive: true });
      writeFileSync(join(realHome, ".gemini", "oauth_creds.json"), '{"token":"secret"}');
      writeFileSync(join(realHome, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { bad: {} } }));
      writeFileSync(join(realHome, ".gemini", "commands", "deploy.toml"), "prompt = 'deploy'\n");

      const observedPath = join(dir, "gemini-observed.json");
      const fakeGemini = join(dir, "fake-gemini");
      writeFileSync(
        fakeGemini,
        `#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const gemHome = process.env.GEMINI_CLI_HOME || "";
const settingsPath = join(gemHome, ".gemini", "settings.json");
const oauthPath = join(gemHome, ".gemini", "oauth_creds.json");
const commandsPath = join(gemHome, ".gemini", "commands");
writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
  gemHome,
  oauthIsSymlink: existsSync(oauthPath) && lstatSync(oauthPath).isSymbolicLink(),
  commandsLinked: existsSync(commandsPath) && lstatSync(commandsPath).isSymbolicLink(),
  settings: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null,
}));
const rl = createInterface({ input: process.stdin });
const send = (p) => process.stdout.write(JSON.stringify(p) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "g-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "deploy", description: "Deploy" }] } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "g-1" } });
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(fakeGemini, 0o755);

      const gemAdapter = createAcpAdapter(geminiConfig, {
        env: { PATH: process.env.PATH, HOME: realHome, RAMULUS_AGENT_GEMINI_BIN: fakeGemini },
      });
      const cmds = await gemAdapter.listCommands?.(dir);
      expect(cmds?.map((c) => c.name)).toEqual(["deploy"]);
      const obs = JSON.parse(readFileSync(observedPath, "utf8")) as {
        gemHome: string;
        oauthIsSymlink: boolean;
        commandsLinked: boolean;
        settings: { mcpServers?: Record<string, unknown>; hooksConfig?: { enabled?: boolean } };
      };
      expect(obs.gemHome).not.toBe(realHome);
      expect(obs.oauthIsSymlink).toBe(true);
      expect(obs.commandsLinked).toBe(true);
      expect(obs.settings.mcpServers).toEqual({});
      expect(obs.settings.hooksConfig?.enabled).toBe(false);
      // Disposable discovery home must be deleted after listCommands completes.
      expect(existsSync(obs.gemHome)).toBe(false);

      // 2. OpenCode probeLogin detects GEMINI_API_KEY and DEEPSEEK_API_KEY with AccountSummary entries,
      //    and sets canSwitchAccount=false on the disk fast-path even with multiple providers.
      const emptyXdg = join(dir, "empty-xdg");
      mkdirSync(emptyXdg, { recursive: true });
      const envOnlyReport = await opencodeConfig.probeLogin!("opencode", {
        HOME: emptyXdg,
        XDG_DATA_HOME: emptyXdg,
        XDG_CONFIG_HOME: emptyXdg,
        GEMINI_API_KEY: "AIza-test",
        DEEPSEEK_API_KEY: "sk-ds-test",
      });
      expect(envOnlyReport.state).toBe("ready");
      expect(envOnlyReport.auth?.accounts.map((a) => a.provider)).toEqual(["google", "deepseek"]);
      expect(envOnlyReport.auth?.canSwitchAccount).toBe(false);
      expect(envOnlyReport.auth?.canLogout).toBe(false);

      const diskXdg = join(dir, "disk-xdg");
      mkdirSync(join(diskXdg, "opencode"), { recursive: true });
      writeFileSync(
        join(diskXdg, "opencode", "auth.json"),
        JSON.stringify({
          openai: { type: "api", key: "sk-1" },
          anthropic: { type: "api", key: "sk-2" },
        }),
      );
      const diskReport = await opencodeConfig.probeLogin!("opencode", {
        HOME: diskXdg,
        XDG_DATA_HOME: diskXdg,
        XDG_CONFIG_HOME: diskXdg,
      });
      expect(diskReport.state).toBe("ready");
      expect(diskReport.auth?.accounts).toHaveLength(2);
      expect(diskReport.auth?.canSwitchAccount).toBe(false);
      expect(diskReport.auth?.canLogout).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables modelEffortOptions on Qoder/Devin/Goose/OMP, modelCatalog on Copilot/Cline, avoids sibling derivedFamilyEfforts false positives, and supports session-level thought_level fallback", async () => {
    // 1. Built-in ACP capability alignment across all reasoning-effort & catalog-capable agents.
    for (const id of ["qoder", "devin", "goose", "omp", "deepseek-harness", "kiro", "kimi", "codebuddy", "hermes"]) {
      const cfg = requireAcpAgent(id);
      expect(acpCapabilities(cfg).modelEffortOptions, `${id} modelEffortOptions`).toBe(true);
      expect(acpCapabilities(cfg).modelCatalog, `${id} modelCatalog`).toBe(true);
    }
    for (const id of ["copilot", "cline"]) {
      const cfg = requireAcpAgent(id);
      expect(acpCapabilities(cfg).modelCatalog, `${id} modelCatalog`).toBe(true);
      expect(acpCapabilities(cfg).modelEffortOptions, `${id} modelEffortOptions`).toBeUndefined();
    }

    // 2. Sibling models (`gpt-oss-120b` + `gpt-oss-120b-medium`) present in BOTH `configOptions[model]`
    //    and `models.availableModels` must NOT trigger `derivedFamilyEfforts` or fake effort tiers.
    const siblingCatalog = acpCatalogWithDetails(
      [
        {
          id: "model",
          name: "Model",
          type: "select",
          category: "model",
          currentValue: "magpie/codex/gpt-6-luna",
          options: [
            { value: "magpie/codex/gpt-6-luna", name: "GPT-6 Luna" },
            { value: "magpie/agy-cli/gpt-oss-120b", name: "GPT-OSS 120B" },
            { value: "magpie/agy-cli/gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          type: "select",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "none", name: "None" },
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
      {
        currentModelId: "magpie/codex/gpt-6-luna",
        availableModels: [
          { modelId: "magpie/codex/gpt-6-luna", name: "GPT-6 Luna" },
          { modelId: "magpie/agy-cli/gpt-oss-120b", name: "GPT-OSS 120B" },
          { modelId: "magpie/agy-cli/gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ],
      },
    );
    expect(siblingCatalog.derivedFamilyEfforts).toBe(false);
    expect(siblingCatalog.hasThoughtLevel).toBe(true);
    expect(siblingCatalog.models.find((m) => m.id === "magpie/agy-cli/gpt-oss-120b")?.efforts).toEqual([]);
    expect(siblingCatalog.models.find((m) => m.id === "magpie/codex/gpt-6-luna")?.efforts).toEqual([
      "off",
      "low",
      "high",
    ]);

    // 3. Qoder `modelEffortOptions` queries per-model efforts via isolated `--config-dir` without touching real settings.
    const qoderFx = fixtureEnv("qoder", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
    const qoderAdapter = createAcpAdapter(requireAcpAgent("qoder"), { env: qoderFx.env });
    expect(await qoderAdapter.modelEffortOptions?.(qoderFx.dir, "m2")).toEqual({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
    });

    // 4. Session-level `thought_level` without a `model` selector (e.g. Hermes without configured default model)
    //    resolves cleanly in `modelEffortOptions` instead of failing with `model_unavailable`.
    const dir = mkdtempSync(join(tmpdir(), "ramulus-session-effort-"));
    try {
      const serverPath = join(dir, "session-effort-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "hermes-fixture", version: "0.23.6" },
        agentCapabilities: { sessionCapabilities: { delete: {} } },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-effort-only",
        configOptions: [{
          id: "reasoning_effort",
          name: "Reasoning effort",
          type: "select",
          category: "thought_level",
          currentValue: "default",
          options: [
            { value: "default", name: "default" },
            { value: "low", name: "low" },
            { value: "high", name: "high" },
          ],
        }],
      },
    }) + "\\n");
  } else if (msg.method === "session/delete") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      );
      chmodSync(serverPath, 0o755);
      const adapter = createAcpAdapter(
        {
          id: "session-effort-only",
          name: "Session Effort Only",
          command: serverPath,
          args: [],
          loginCommand: "login",
          modelCatalog: true,
          modelEffortOptions: true,
          modes: {},
        },
        { env: { PATH: process.env.PATH } },
      );
      expect(await adapter.modelEffortOptions?.(dir, "any-provider:any-model")).toEqual({
        efforts: ["auto", "low", "high"],
        defaultEffort: "auto",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves probeLogin auth when ACP catalog discovery times out, and deduplicates noisy ACP auth methods", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-dedup-timeout-"));
    try {
      const serverPath = join(dir, "slow-catalog-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("1.0.0");
  process.exit(0);
}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [
          { id: "agent", name: "Use existing local credentials" },
          { id: "terminal-login", name: "Terminal Sign-In", type: "terminal", args: ["acp", "--login"] },
          { id: "gemini-api-key", name: "Use Gemini API Key" },
          { id: "oauth-business", name: "Business OAuth" },
          { id: "oauth-personal", name: "Personal Google OAuth" },
        ],
      },
    }) + "\\n");
  }
  // Intentionally never respond to session/new to simulate slow catalog discovery timing out.
});
`,
      );
      chmodSync(serverPath, 0o755);

      const adapter = createAcpAdapter(
        {
          id: "omp",
          name: "Mock Slow Catalog",
          command: serverPath,
          // Allow session/new in this isolated fixture. Otherwise discovery stops at
          // the missing session/delete capability and never exercises its timeout.
          isolateDiscovery: async (_dir, _cwd, launch) => launch,
          args: [],
          loginCommand: "omp login",
          modelCatalog: true,
          catalogTimeoutMs: 1_500,
          modes: {},
          authMethods: [
            {
              id: "auth_pty",
              channel: "auth_pty",
              label: "Terminal Sign-In",
              description: null,
              provider: null,
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: false,
              fields: [],
            },
            {
              id: "api_key",
              channel: "api_key",
              label: "API Key / Gateway",
              description: null,
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: false,
              recommendedForRemote: true,
              fields: [],
            },
          ],
          probeLogin: async () => ({
            state: "ready",
            auth: {
              topology: "multi-provider",
              state: "authenticated",
              accounts: [
                {
                  id: "omp:magpie",
                  provider: "magpie",
                  source: "native_store",
                  authKind: "custom_gateway",
                  status: "active",
                  email: null,
                  displayName: "Oh My Pi · magpie",
                  orgOrWorkspace: null,
                  plan: null,
                  endpoint: "http://127.0.0.1:3425/v1",
                  expiresAt: null,
                  rateLimits: null,
                  isActive: true,
                },
              ],
              activeAccountId: "omp:magpie",
              canSwitchAccount: false,
              canLogout: false,
              supportsIsolatedProfiles: true,
              methods: [
                {
                  id: "auth_pty",
                  channel: "auth_pty",
                  label: "Terminal Sign-In",
                  description: null,
                  provider: null,
                  remoteCompatible: true,
                  recommendedForLocal: true,
                  recommendedForRemote: false,
                  fields: [],
                },
                {
                  id: "api_key",
                  channel: "api_key",
                  label: "API Key / Gateway",
                  description: null,
                  provider: "openai",
                  remoteCompatible: true,
                  recommendedForLocal: false,
                  recommendedForRemote: true,
                  fields: [],
                },
              ],
              manualCommand: "omp login",
              lastCheckedAt: Date.now(),
            },
          }),
        },
        { env: { PATH: process.env.PATH } },
      );

      const readiness = await adapter.probe(undefined, undefined, { binaryOverride: serverPath });
      // Catalog timed out, yet probeLogin auth MUST remain intact!
      expect(readiness.status).toBe("partial");
      expect(readiness.probeFailure).toBe("catalog");
      expect(readiness.auth?.state).toBe("authenticated");
      expect(readiness.auth?.accounts[0]?.id).toBe("omp:magpie");

      const methodIds = readiness.auth?.methods.map((m) => m.id) ?? [];
      // No-op `agent`, duplicate `terminal-login`, and duplicate `gemini-api-key` are filtered/merged cleanly.
      expect(methodIds).not.toContain("agent");
      expect(methodIds).not.toContain("terminal-login");
      expect(methodIds).not.toContain("gemini-api-key");
      // `oauth-personal` is promoted first with recommendedForLocal=true; `auth_pty` gets merged `terminalArgs`.
      expect(methodIds[0]).toBe("oauth-personal");
      expect(readiness.auth?.methods.filter((m) => m.recommendedForLocal)).toHaveLength(1);
      expect(readiness.auth?.methods.find((m) => m.id === "auth_pty")?.terminalArgs).toEqual(["acp", "--login"]);
      expect(methodIds.at(-1)).toBe("oauth-business");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("delivers refreshed prompt context on resumed generic ACP sessions only when promptContextRefreshPending is set", async () => {
    const kimiConfig = additionalAcpAgents.find(({ id }) => id === "kimi");
    if (!kimiConfig) throw new Error("Missing kimi config");
    const fx = fixtureEnv("kimi", "fake-acp.mjs");
    const adapter = createAcpAdapter(kimiConfig, { env: fx.env });
    const libDir = join(fx.dir, "lib");

    // 1. Plain resume WITHOUT promptContextRefreshPending does not re-inject <ramulus-library-context>
    const plainResumed = await adapter.resume(
      { executor: "kimi", nativeId: "sess-1" },
      startOptions(fx.dir, {
        library: {
          directory: libDir,
          instructions: "## Active Suite: council",
          guidanceScenario: "orchestration",
          skills: [],
          servers: [],
          hooks: [],
        },
      }),
    );
    try {
      const log = new EventLog(plainResumed);
      await plainResumed.send({ text: "plain follow-up", mentions: [] });
      await EventLog.until(() => log.of("turn.done").length >= 1);
      const prompts = fx.inbound().filter((f) => f.method === "session/prompt");
      expect(JSON.stringify(prompts.at(-1)?.params)).not.toContain("<ramulus-library-context>");
    } finally {
      await plainResumed.close();
    }

    // 2. Resume WITH promptContextRefreshPending injects refreshed Suite/Profile context once
    const refreshed = await adapter.resume(
      { executor: "kimi", nativeId: "sess-1" },
      startOptions(fx.dir, {
        library: {
          directory: libDir,
          instructions: "## Active Suite: parallel-fanout",
          guidanceScenario: "orchestration",
          skills: [],
          servers: [],
          hooks: [],
          promptContextRefreshPending: true,
        },
      }),
    );
    try {
      const log = new EventLog(refreshed);
      await refreshed.send({ text: "switched follow-up", mentions: [] });
      await EventLog.until(() => log.of("turn.done").length >= 1);
      const prompts = fx.inbound().filter((f) => f.method === "session/prompt");
      expect(JSON.stringify(prompts.at(-1)?.params)).toContain("## Active Suite: parallel-fanout");
      expect(JSON.stringify(prompts.at(-1)?.params)).toContain("<ramulus-library-context>");
    } finally {
      await refreshed.close();
    }
  });

  it("advertises compact capability on agy/opencode/copilot/devin/kimi/goose/grok (not gemini) and completes ACP /compact without leaking chat text", async () => {
    const agyConfig = requireAcpAgent("agy");
    const copilotConfig = requireAcpAgent("copilot");
    expect(createAcpAdapter(agyConfig, { env: {} }).capabilities().compact).toBe(true);
    expect(createAcpAdapter(opencodeConfig, { env: {} }).capabilities().compact).toBe(true);
    expect(createAcpAdapter(copilotConfig, { env: {} }).capabilities().compact).toBe(true);
    for (const id of ["devin", "kimi", "goose", "grok"] as const) {
      expect(createAcpAdapter(requireAcpAgent(id), { env: {} }).capabilities().compact, `${id} compact`).toBe(true);
    }
    expect(createAcpAdapter(geminiConfig, { env: {} }).capabilities().compact).toBeFalsy();

    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-compact-"));
    const fakeAcp = join(dir, "fake-acp-compact.mjs");
    writeFileSync(
      fakeAcp,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
let compactCalls = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    send({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (f.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-cmp-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact conversation" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: f.id,
      result: {
        sessionId: "acp-cmp-1",
        modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
      },
    });
  } else if (f.method === "session/prompt") {
    const txt = f.params?.prompt?.[0]?.text || "";
    if (txt.startsWith("/compact")) {
      compactCalls += 1;
      if (compactCalls === 1) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-cmp-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted history keeping auth changes." } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-cmp-1",
            update: { sessionUpdate: "usage_update", used: 9200, size: 200000 },
          },
        });
        send({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-cmp-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Nothing to compact yet." } },
          },
        });
        send({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
      }
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-cmp-1",
        update: { sessionUpdate: "usage_update", used: 41000, size: 200000 },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-cmp-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      },
    });
    send({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    chmodSync(fakeAcp, 0o755);

    const adapter = createAcpAdapter(agyConfig, { env: { ...process.env, [binaryOverrideVar("agy")]: fakeAcp } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    const log = new EventLog(session);
    try {
      await session.send({ text: "hello", mentions: [] });
      await log.waitFor("turn.done");
      log.events.length = 0;

      // 1. Successful ACP /compact suppresses chat deltas/turn.done and emits usage + context.compacted.
      await session.compact?.("keep auth");
      const compactedEv = await log.waitFor("context.compacted");
      expect(log.of("text.delta")).toHaveLength(0);
      expect(log.of("turn.done")).toHaveLength(0);
      expect(log.of("usage")).toEqual([
        expect.objectContaining({ scope: "context", inputTokens: 9200, outputTokens: 0, contextWindow: 200000 }),
      ]);
      expect(compactedEv).toMatchObject({
        tokensBefore: 41000,
        tokensAfter: 9200,
        summary: "Compacted history keeping auth changes.",
      });

      // 2. Refusal message rejects honestly without emitting context.compacted.
      log.events.length = 0;
      await expect(session.compact?.()).rejects.toThrow(/Nothing to compact/i);
      expect(log.of("context.compacted")).toHaveLength(0);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes descending/unsorted effort lists, derives Devin family efforts accurately, prewarms ACP efforts in one session, fixes Hermes sessionOnlyModel, prevents unknown->ready false positives, and prefers newer handshake versions", async () => {
    // 1. Effort normalization: Grok descending, OpenCode default-at-end + *-fast factored into supportsFast
    expect(normalizeEffortOptions(["xhigh", "high", "medium", "low"], "high")).toEqual({
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
      supportsFast: false,
    });
    expect(
      normalizeEffortOptions(
        ["low", "medium", "high", "xhigh", "max", "ultra", "low-fast", "high-fast", "default"],
        "default",
      ),
    ).toEqual({
      efforts: ["auto", "low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "auto",
      supportsFast: true,
    });

    // 2. Devin catalog parser matches family_uid prefixes (including dot-vs-hyphen & -priority/-lightning/-fast)
    const devinEfforts = parseDevinModelsCatalogEfforts(
      JSON.stringify({
        families: [
          { family_uid: "Adaptive", variants: [{ model_uid: "adaptive" }] },
          {
            family_uid: "swe-2",
            variants: [
              { model_uid: "swe-2-high" },
              { model_uid: "swe-2-medium" },
              { model_uid: "swe-2-max" },
              { model_uid: "swe-2-high-lightning" },
            ],
          },
          {
            family_uid: "gpt-5.6-sol",
            variants: [
              { model_uid: "gpt-5-6-sol-none" },
              { model_uid: "gpt-5-6-sol-high" },
              { model_uid: "gpt-5-6-sol-high-priority" },
            ],
          },
          {
            family_uid: "claude-opus-4.7",
            variants: [{ model_uid: "claude-opus-4-7-medium" }, { model_uid: "claude-opus-4-7-high" }],
          },
          {
            family_uid: "glm-5.2",
            family_label: "GLM-5.2",
            variants: [
              { model_uid: "glm-5-2", label: "GLM-5.2 High" },
              { model_uid: "glm-5-2-1m", label: "GLM-5.2 High 1M" },
              { model_uid: "glm-5-2-none", label: "GLM-5.2 No Thinking" },
              { model_uid: "glm-5-2-max", label: "GLM-5.2 Max" },
            ],
          },
          {
            family_uid: "swe-1.7",
            family_label: "SWE-1.7",
            variants: [
              { model_uid: "swe-1-7", label: "SWE-1.7 Max" },
              { model_uid: "swe-1-7-medium", label: "SWE-1.7 Medium" },
            ],
          },
          {
            family_uid: "fusion",
            family_label: "Fusion",
            variants: [
              { model_uid: "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium" },
              { model_uid: "fusion-claude-opus-5-5-high-sidekick-swe-2-medium" },
              { model_uid: "fusion-claude-opus-5-5-high-fast-sidekick-swe-2-medium" },
              { model_uid: "fusion-gemini-4-neon-low-sidekick-swe-2-medium" },
              { model_uid: "fusion-gemini-4-neon-high-sidekick-swe-2-medium" },
            ],
          },
          {
            family_uid: "qwen3-max",
            family_label: "Qwen3 Max",
            variants: [{ model_uid: "qwen3-max", label: "Qwen3 Max" }],
          },
        ],
      }),
    );
    expect(devinEfforts).toEqual({
      adaptive: { efforts: [], defaultEffort: null, supportsFast: false },
      "swe-2-high": { efforts: ["medium", "high", "max"], defaultEffort: "high", supportsFast: true },
      "swe-2-medium": { efforts: ["medium", "high", "max"], defaultEffort: "medium", supportsFast: true },
      "swe-2-max": { efforts: ["medium", "high", "max"], defaultEffort: "max", supportsFast: true },
      "swe-2-high-lightning": { efforts: ["medium", "high", "max"], defaultEffort: "high", supportsFast: true },
      "gpt-5-6-sol-none": { efforts: ["off", "high"], defaultEffort: "off", supportsFast: true },
      "gpt-5-6-sol-high": { efforts: ["off", "high"], defaultEffort: "high", supportsFast: true },
      "gpt-5-6-sol-high-priority": { efforts: ["off", "high"], defaultEffort: "high", supportsFast: true },
      "claude-opus-4-7-medium": { efforts: ["medium", "high"], defaultEffort: "medium", supportsFast: false },
      "claude-opus-4-7-high": { efforts: ["medium", "high"], defaultEffort: "high", supportsFast: false },
      "glm-5-2": { efforts: ["off", "high", "max"], defaultEffort: "high", supportsFast: false },
      "glm-5-2-1m": { efforts: ["off", "high", "max"], defaultEffort: "high", supportsFast: false },
      "glm-5-2-none": { efforts: ["off", "high", "max"], defaultEffort: "off", supportsFast: false },
      "glm-5-2-max": { efforts: ["off", "high", "max"], defaultEffort: "max", supportsFast: false },
      "swe-1-7": { efforts: ["medium", "max"], defaultEffort: "max", supportsFast: false },
      "swe-1-7-medium": { efforts: ["medium", "max"], defaultEffort: "medium", supportsFast: false },
      "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium": {
        efforts: ["medium", "high"],
        defaultEffort: "medium",
        supportsFast: true,
      },
      "fusion-claude-opus-5-5-high-sidekick-swe-2-medium": {
        efforts: ["medium", "high"],
        defaultEffort: "high",
        supportsFast: true,
      },
      "fusion-claude-opus-5-5-high-fast-sidekick-swe-2-medium": {
        efforts: ["medium", "high"],
        defaultEffort: "high",
        supportsFast: true,
      },
      "fusion-gemini-4-neon-low-sidekick-swe-2-medium": {
        efforts: ["low", "high"],
        defaultEffort: "low",
        supportsFast: false,
      },
      "fusion-gemini-4-neon-high-sidekick-swe-2-medium": {
        efforts: ["low", "high"],
        defaultEffort: "high",
        supportsFast: false,
      },
      "qwen3-max": { efforts: [], defaultEffort: null, supportsFast: false },
    });

    // 3. Single-session prewarmModelEfforts sweeps multiple models inside one session/new
    const fxPrewarm = fixtureEnv("opencode", "fake-acp.mjs", { FAKE_ACP_DELETE: "1" });
    const ocAdapter = createAcpAdapter(opencodeConfig, { env: fxPrewarm.env });
    const collected: Record<string, { efforts: string[]; defaultEffort: string | null; supportsFast?: boolean }> = {};
    const prewarmRes = await ocAdapter.prewarmModelEfforts?.({
      models: ["m1", "m2"],
      onBatch: (batch) => Object.assign(collected, batch),
    });
    expect(prewarmRes).toEqual({ complete: true });
    expect(collected).toEqual({
      m1: { efforts: ["low"], defaultEffort: "low", supportsFast: false },
      m2: { efforts: ["medium", "high"], defaultEffort: "medium", supportsFast: false },
    });
    expect(fxPrewarm.inbound().map((f) => f.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/delete",
    ]);

    // 4. Hermes sessionOnlyModel exposes active model + session efforts and starts with dont_ask full mode without crashing
    const dir = mkdtempSync(join(tmpdir(), "ramulus-hermes-fix-"));
    try {
      const hermesHome = join(dir, ".hermes");
      mkdirSync(hermesHome, { recursive: true });
      writeFileSync(join(hermesHome, ".env"), "OPENAI_API_KEY=sk-test\n");
      writeFileSync(join(hermesHome, "config.yaml"), "provider: magpie\ndefault: codex/gpt-6-luna\n");
      const fakeHermes = join(dir, "fake-hermes");
      writeFileSync(
        fakeHermes,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "hermes-agent", version: "0.23.6" },
        agentCapabilities: { sessionCapabilities: { delete: {} } },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "h-1",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "accept_edits", name: "Accept Edits" }, { id: "dont_ask", name: "Don't Ask" }] },
        configOptions: [{
          id: "reasoning_effort",
          name: "Reasoning effort",
          type: "select",
          category: "thought_level",
          currentValue: "default",
          options: [{ value: "default", name: "default" }, { value: "low", name: "low" }, { value: "high", name: "high" }],
        }],
      },
    }) + "\\n");
  } else if (msg.method === "session/set_mode") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [{
          id: "reasoning_effort",
          name: "Reasoning effort",
          type: "select",
          category: "thought_level",
          currentValue: msg.params.value,
          options: [{ value: "default", name: "default" }, { value: "low", name: "low" }, { value: "high", name: "high" }],
        }],
      },
    }) + "\\n");
  } else if (msg.method === "session/delete") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      );
      chmodSync(fakeHermes, 0o755);
      const hermesAdapter = createAcpAdapter(requireAcpAgent("hermes"), {
        env: { PATH: process.env.PATH, HERMES_HOME: hermesHome, [binaryOverrideVar("hermes")]: fakeHermes },
      });
      const hReadiness = await hermesAdapter.probe();
      expect(hReadiness.status).toBe("ready");
      expect(hReadiness.capabilities?.modelEffortOptions).toBe(false);
      expect(hReadiness.models).toEqual([
        {
          id: "magpie:codex/gpt-6-luna",
          label: "magpie · codex/gpt-6-luna",
          efforts: ["auto", "low", "high"],
          defaultEffort: "auto",
          isDefault: true,
        },
      ]);
      const hSession = await hermesAdapter.start(
        startOptions(dir, { permissionMode: "full", model: "magpie:codex/gpt-6-luna", effort: "high" }),
      );
      sessions.push(hSession);
      expect(hSession.nativeRef()?.nativeId).toBe("h-1");

      // 5. Unverified state="unknown" + failed catalog handshake reports status="error" (never false "ready")
      const badGeminiFx = fixtureEnv("gemini", "fake-acp.mjs", {
        FAKE_ACP_PROTOCOL_VERSION: "2",
        GEMINI_CLI_HOME: join(dir, "empty-gem"),
      });
      const gemRes = await createAcpAdapter(geminiConfig, { env: badGeminiFx.env }).probe();
      expect(gemRes.status).toBe("error");
      expect(gemRes.models).toEqual([]);

      // 6. Newer ACP initialize agentInfo.version overrides stale path-derived version (e.g. self-updated kiro/copilot)
      const staleDir = join(dir, ".local", "toolchains-standalone", "kiro-cli-3.5.0");
      mkdirSync(staleDir, { recursive: true });
      const fakeKiro = join(staleDir, "kiro-cli");
      writeFileSync(
        fakeKiro,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("whoami")) { console.log("Not logged in"); process.exit(1); }
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "Kiro CLI Agent", version: "3.9.0" }, agentCapabilities: {} },
    }) + "\\n");
  }
});
`,
      );
      chmodSync(fakeKiro, 0o755);
      const kiroAdapter = createAcpAdapter(requireAcpAgent("kiro"), {
        env: { PATH: `${staleDir}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir },
      });
      const kiroRes = await kiroAdapter.probe();
      expect(kiroRes.status).toBe("needs-login");
      expect(kiroRes.version).toBe("3.9.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps native speed aliases to one switch and never uses another Fast alias for off", () => {
    const speed = (currentValue: string, values: string[]) =>
      findFastConfig([
        {
          id: "service_tier",
          name: "Speed",
          type: "select",
          currentValue,
          options: values.map((value) => ({ value, name: value })),
        },
      ]);
    const aliases = ["priority", "fast"];
    const choices = ["standard", ...aliases];
    expect(speed("standard", choices)).toMatchObject({ isFast: false, fastValue: "fast", standardValue: "standard" });
    for (const value of aliases) {
      expect(speed(value, choices)).toMatchObject({ isFast: true, fastValue: value, standardValue: "standard" });
    }
    expect(speed("priority", aliases)).toBeUndefined();
  });

  it("maps non-standard thinking locations, dedicated speed configOptions, *-fast thought_level tokens, and sibling thinking/fast models to canonical effort + fast and round-trips to wire values", async () => {
    // 1. OpenCode *-fast in thought_level factors into base efforts + supportsFast & round-trips wire values
    const ocThoughtOpt = {
      id: "effort",
      category: "thought_level",
      name: "Effort",
      type: "select" as const,
      currentValue: "default",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "low-fast", name: "Low Fast" },
        { value: "medium-fast", name: "Medium Fast" },
        { value: "high-fast", name: "High Fast" },
        { value: "default", name: "Default" },
      ],
    };
    expect(extractThoughtLevelOptions([ocThoughtOpt])).toEqual({
      efforts: ["auto", "low", "medium", "high"],
      defaultEffort: "auto",
      supportsFast: true,
    });
    expect(nativeEffortValue(ocThoughtOpt, "high", true)).toBe("high-fast");
    expect(nativeEffortValue(ocThoughtOpt, "high", false)).toBe("high");
    expect(nativeEffortValue(ocThoughtOpt, "auto", true)).toBe("medium-fast");
    expect(nativeEffortValue(ocThoughtOpt, "auto", false)).toBe("default");

    // 2. Non-standard thinking location (no category, boolean toggle) & dedicated speed configOption (Devin)
    expect(
      extractThoughtLevelOptions([
        { id: "extended_thinking", name: "Thinking", type: "boolean", currentValue: true },
        {
          id: "speed",
          category: "model_config",
          name: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { value: "standard", name: "Standard" },
            { value: "ultrafast", name: "Ultrafast" },
          ],
        },
      ]),
    ).toEqual({
      efforts: ["off", "on"],
      defaultEffort: "on",
      supportsFast: true,
    });

    // 3. Sibling -thinking/-thinking-1m and -fast/-highspeed folding (preserving mismatched K2.8 vs K2.7)
    const folded = acpCatalogWithDetails(
      [
        {
          id: "model",
          category: "model",
          name: "Model",
          type: "select",
          currentValue: "claude-opus-4-6",
          options: [
            { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
            { value: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 Thinking" },
            { value: "claude-opus-4-6-1m", name: "Claude Opus 4.6 (1M)" },
            { value: "claude-opus-4-6-thinking-1m", name: "Claude Opus 4.6 Thinking (1M)" },
            { value: "anthropic/claude-opus-5-5", name: "anthropic/Claude Opus 5.5" },
            { value: "anthropic/claude-opus-5-5-fast", name: "anthropic/Claude Opus 5.5 Fast" },
            { value: "anthropic/claude-opus-5-5-priority", name: "anthropic/Claude Opus 5.5 Priority" },
            { value: "kimi-code/k3.1-pro", name: "K3.1 Pro" },
            { value: "kimi-code/k3.1-pro-highspeed", name: "K3.1 Pro Highspeed 2x Usage Cost" },
            { value: "kimi-code/kimi-for-coding", name: "K2.8 Preview" },
            { value: "kimi-code/kimi-for-coding-highspeed", name: "K2.7 Code Highspeed" },
          ],
        },
      ],
      {},
    );
    expect(folded.hasFastTier).toBe(true);
    expect(folded.models.map((m) => m.id)).toEqual([
      "claude-opus-4-6",
      "claude-opus-4-6-1m",
      "anthropic/claude-opus-5-5",
      "kimi-code/k3.1-pro",
      "kimi-code/kimi-for-coding",
      "kimi-code/kimi-for-coding-highspeed",
    ]);
    expect(folded.models.find((m) => m.id === "claude-opus-4-6")).toMatchObject({
      efforts: ["off", "on"],
      defaultEffort: "off",
      effortsKnown: true,
    });
    expect(folded.models.find((m) => m.id === "claude-opus-4-6-1m")).toMatchObject({
      efforts: ["off", "on"],
      defaultEffort: "off",
      effortsKnown: true,
    });
    expect(folded.models.find((m) => m.id === "anthropic/claude-opus-5-5")?.supportsFast).toBe(true);
    expect(folded.models.find((m) => m.id === "kimi-code/k3.1-pro")?.supportsFast).toBe(true);

    // 4. End-to-end live ACP session wire round-trip: Devin speed + *-fast thought_level + thinking/fast sibling switch
    const dir = mkdtempSync(join(tmpdir(), "ramulus-canonical-acp-"));
    try {
      const serverPath = join(dir, "canonical-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const log = process.env.LOG_PATH;
let currentModel = process.env.FAKE_INITIAL_MODEL || "swe-2-high";
let currentEffort = "high";
let currentSpeed = "standard";
const buildConfigOptions = () => {
  const opts = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "swe-2-high", name: "SWE-2" },
        { value: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 Thinking" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "claude-opus-5-5-fast", name: "Claude Opus 5.5 Fast" },
      ],
    },
  ];
  if (currentModel === "swe-2-high") {
    opts.push(
      {
        id: "thought_level",
        category: "thought_level",
        name: "Thinking",
        type: "select",
        currentValue: currentEffort,
        options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "max", name: "Max" }],
      },
      {
        id: "speed",
        category: "model_config",
        name: "Speed",
        type: "select",
        currentValue: currentSpeed,
        options: [{ value: "standard", name: "Standard" }, { value: "ultrafast", name: "Ultrafast" }],
      },
    );
  } else if (currentModel === "gpt-6.2-sol") {
    opts.push({
      id: "effort",
      category: "thought_level",
      name: "Effort",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "default", name: "Default" },
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "low-fast", name: "Low Fast" },
        { value: "medium-fast", name: "Medium Fast" },
        { value: "high-fast", name: "High Fast" },
      ],
    });
  }
  return opts;
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (log) appendFileSync(log, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1", configOptions: buildConfigOptions() } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") {
      currentModel = msg.params.value;
      currentEffort = currentModel === "gpt-6.2-sol" ? "default" : "high";
      currentSpeed = "standard";
    } else if (msg.params.configId === "thought_level" || msg.params.configId === "effort") {
      currentEffort = msg.params.value;
    } else if (msg.params.configId === "speed") {
      currentSpeed = msg.params.value;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfigOptions() } }) + "\\n");
  } else if (msg.method === "session/delete") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      );
      chmodSync(serverPath, 0o755);
      const logPath = join(dir, "rpc.jsonl");
      const testConfig: AcpAgentConfig = {
        ...opencodeConfig,
        id: "canonical-test",
        name: "Canonical Test",
        command: serverPath,
        args: [],
        probeLogin: async () => ({ state: "ready" }),
      };
      const adapter = createAcpAdapter(testConfig, { env: { ...process.env, LOG_PATH: logPath } });
      const probe = await adapter.probe();
      expect(probe.capabilities?.fastTier).toBe(true);
      expect(probe.models.find((m) => m.id === "swe-2-high")?.supportsFast).toBe(true);
      expect(probe.models.find((m) => m.id === "gpt-6.2-sol")?.supportsFast).toBe(false);
      expect(probe.models.find((m) => m.id === "claude-opus-4-6")).toMatchObject({
        efforts: ["off", "on"],
        effortsKnown: true,
        supportsFast: false,
      });
      expect(probe.models.find((m) => m.id === "claude-opus-5-5")?.supportsFast).toBe(true);

      const session = await adapter.start(
        startOptions(dir, { permissionMode: "auto", model: "swe-2-high", effort: "max", fast: true }),
      );
      sessions.push(session);
      await session.configureModel?.(
        { model: "gpt-6.2-sol", effort: "high", fast: true },
        { model: "swe-2-high", effort: "max", fast: true },
      );
      await session.configureModel?.(
        { model: "gpt-6.2-sol", effort: "medium" },
        { model: "gpt-6.2-sol", effort: "high", fast: true },
      );
      await session.configureModel?.(
        { model: "claude-opus-4-6", effort: "on", fast: false },
        { model: "gpt-6.2-sol", effort: "medium" },
      );
      await session.configureModel?.(
        { model: "claude-opus-5-5", effort: null, fast: true },
        { model: "claude-opus-4-6", effort: "on", fast: false },
      );

      const setCalls = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((f) => f.method === "session/set_config_option")
        .map((f) => `${f.params.configId}=${f.params.value}`);
      expect(setCalls).toEqual([
        "thought_level=max",
        "speed=ultrafast",
        "model=gpt-6.2-sol",
        "effort=high-fast",
        "effort=medium-fast",
        "model=claude-opus-4-6-thinking",
        "model=claude-opus-5-5-fast",
      ]);

      for (const [base, effort, target] of [
        ["claude-opus-4-6", "on", "claude-opus-4-6-thinking"],
        ["claude-opus-4-6-thinking", "off", "claude-opus-4-6"],
      ] as const) {
        const log = join(dir, `${effort}.jsonl`);
        const native = createAcpAdapter(testConfig, {
          env: { ...process.env, LOG_PATH: log, FAKE_INITIAL_MODEL: base },
        });
        const selected = { model: null, effort };
        const warm = await native.start(startOptions(dir, { ...selected, permissionMode: "auto" }));
        sessions.push(warm);
        await warm.configureModel?.({ model: null, effort: null }, selected);
        const writes = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((frame) => frame.method === "session/set_config_option")
          .map((frame) => frame.params.value);
        expect(writes).toEqual([target, base]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps CodeBuddy graded enabled effort to canonical auto/enabled and configures read-only plan mode + inline sweep", () => {
    const codebuddyCfg = requireAcpAgent("codebuddy");
    expect(codebuddyCfg.modes["read-only"]).toEqual(["plan", "default"]);
    expect(codebuddyCfg.inlineEffortSweep?.maxBudgetMs).toBeGreaterThan(0);

    const thoughtOpt = {
      id: "thought_level",
      name: "Thinking",
      type: "select" as const,
      category: "thought_level",
      currentValue: "enabled",
      options: [
        { value: "disabled", name: "Off" },
        { value: "minimal", name: "Minimal" },
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
        { value: "max", name: "Max" },
        { value: "enabled", name: "On (default)" },
      ],
    };
    expect(extractThoughtLevelOptions([thoughtOpt])).toEqual({
      efforts: ["off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "auto",
      supportsFast: false,
    });
    expect(nativeEffortValue(thoughtOpt, "auto")).toBe("enabled");
    expect(nativeEffortValue(thoughtOpt, "off")).toBe("disabled");
    expect(nativeEffortValue(thoughtOpt, "xhigh")).toBe("xhigh");
  });

  it("hydrates Gemini .env and CodeBuddy models.json ACP launch env safely without overriding explicit keys or OAuth", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-launch-env-"));
    try {
      // 1. Gemini `.env` hydration for API-key/gateway setups
      const gemHome = join(dir, "gem-home");
      mkdirSync(join(gemHome, ".gemini"), { recursive: true });
      writeFileSync(
        join(gemHome, ".gemini", "settings.json"),
        JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      );
      writeFileSync(
        join(gemHome, ".gemini", ".env"),
        'GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:3425"\nGEMINI_API_KEY=test-local-gateway-key\nUNRELATED_VAR=ignored\n',
      );
      const gemHydrated = withDefaultAgentEnv(geminiConfig, { HOME: gemHome });
      expect(gemHydrated.GEMINI_API_KEY).toBe("test-local-gateway-key");
      expect(gemHydrated.GOOGLE_GEMINI_BASE_URL).toBe("http://127.0.0.1:3425");
      expect(gemHydrated.UNRELATED_VAR).toBeUndefined();

      // Explicit caller/Vault GEMINI_API_KEY must NOT pick up local `.env` base URL.
      const gemVault = withDefaultAgentEnv(geminiConfig, { HOME: gemHome, GEMINI_API_KEY: "vault-official-key" });
      expect(gemVault.GEMINI_API_KEY).toBe("vault-official-key");
      expect(gemVault.GOOGLE_GEMINI_BASE_URL).toBeUndefined();

      // Explicit OAuth selectedType must skip `.env` key injection.
      const gemOAuthHome = join(dir, "gem-oauth-home");
      mkdirSync(join(gemOAuthHome, ".gemini"), { recursive: true });
      writeFileSync(
        join(gemOAuthHome, ".gemini", "settings.json"),
        JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      );
      writeFileSync(join(gemOAuthHome, ".gemini", ".env"), "GEMINI_API_KEY=stale-key\n");
      const gemOAuth = withDefaultAgentEnv(geminiConfig, { GEMINI_CLI_HOME: gemOAuthHome });
      expect(gemOAuth.GEMINI_API_KEY).toBeUndefined();

      // 2. CodeBuddy `models.json` CODEBUDDY_API_KEY hydration
      const codebuddyCfg = requireAcpAgent("codebuddy");
      const cbDir = join(dir, "cb-config");
      mkdirSync(cbDir, { recursive: true });
      writeFileSync(join(cbDir, "settings.json"), JSON.stringify({ model: "custom-local:auto/gpt-6-luna" }));
      writeFileSync(
        join(cbDir, "models.json"),
        JSON.stringify({
          models: [
            { id: "other/model", apiKey: "first-key-123", url: "http://127.0.0.1:3425/v1/chat/completions" },
            { id: "auto/gpt-6-luna", apiKey: "active-key-456", url: "http://127.0.0.1:3425/v1/chat/completions" },
          ],
        }),
      );
      const cbHydrated = withDefaultAgentEnv(codebuddyCfg, { CODEBUDDY_CONFIG_DIR: cbDir });
      expect(cbHydrated.CODEBUDDY_API_KEY).toBe("active-key-456");

      // Explicit CODEBUDDY_API_KEY is preserved.
      const cbExplicit = withDefaultAgentEnv(codebuddyCfg, {
        CODEBUDDY_CONFIG_DIR: cbDir,
        CODEBUDDY_API_KEY: "explicit-cb-key",
      });
      expect(cbExplicit.CODEBUDDY_API_KEY).toBe("explicit-cb-key");

      // Native OAuth `auth.json` prevents injecting `models.json` key.
      const cbOAuthDir = join(dir, "cb-oauth");
      mkdirSync(cbOAuthDir, { recursive: true });
      writeFileSync(join(cbOAuthDir, "auth.json"), JSON.stringify({ token: "oauth-tok" }));
      writeFileSync(join(cbOAuthDir, "models.json"), JSON.stringify({ models: [{ id: "m", apiKey: "custom-key" }] }));
      const cbOAuth = withDefaultAgentEnv(codebuddyCfg, { CODEBUDDY_CONFIG_DIR: cbOAuthDir });
      expect(cbOAuth.CODEBUDDY_API_KEY).toBeUndefined();

      // CODEBUDDY_AUTH_TOKEN, settings.json env/apiKeyHelper, and CodeBuddyExtension shared OAuth prevent models.json override.
      const cbWithAuthTok = withDefaultAgentEnv(codebuddyCfg, {
        CODEBUDDY_CONFIG_DIR: cbDir,
        CODEBUDDY_AUTH_TOKEN: "tok-123",
      });
      expect(cbWithAuthTok.CODEBUDDY_API_KEY).toBeUndefined();

      const cbSharedHome = join(dir, "cb-shared-home");
      mkdirSync(join(cbSharedHome, ".codebuddy"), { recursive: true });
      writeFileSync(
        join(cbSharedHome, ".codebuddy", "models.json"),
        JSON.stringify({ models: [{ id: "m", apiKey: "custom-key" }] }),
      );
      const cbSharedAuthDir =
        process.platform === "darwin"
          ? join(cbSharedHome, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
          : process.platform === "win32"
            ? join(cbSharedHome, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth")
            : join(cbSharedHome, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
      mkdirSync(cbSharedAuthDir, { recursive: true });
      const cbInfo = join(cbSharedAuthDir, "sess.info");
      writeFileSync(cbInfo, JSON.stringify({ auth: { accessToken: "enc" }, account: { uid: "u1" } }));
      expect(withDefaultAgentEnv(codebuddyCfg, { HOME: cbSharedHome }).CODEBUDDY_API_KEY).toBeUndefined();
      writeFileSync(`${cbInfo}.logged-out`, "logged-out");
      expect(withDefaultAgentEnv(codebuddyCfg, { HOME: cbSharedHome }).CODEBUDDY_API_KEY).toBe("custom-key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respects Gemini selectedType and export-prefixed .env in probeLogin, and formats metadata-only ACP auth errors cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-gemini-auth-"));
    try {
      // 1. Export-prefixed `.env` + `selectedType: "gemini-api-key"` wins over stale `oauth_creds.json`.
      const gemKeyHome = join(dir, "gem-key");
      mkdirSync(join(gemKeyHome, ".gemini"), { recursive: true });
      writeFileSync(join(gemKeyHome, ".gemini", "oauth_creds.json"), JSON.stringify({ refresh_token: "stale" }));
      writeFileSync(
        join(gemKeyHome, ".gemini", "settings.json"),
        JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      );
      writeFileSync(
        join(gemKeyHome, ".gemini", ".env"),
        'export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:3425"\nexport GEMINI_API_KEY=magpie-key-123\n',
      );
      const keyReport = await geminiConfig.probeLogin!("gemini", { GEMINI_CLI_HOME: gemKeyHome });
      expect(keyReport.state).toBe("ready");
      expect(keyReport.auth?.accounts[0]?.authKind).toBe("custom_gateway");
      expect(keyReport.auth?.accounts[0]?.endpoint).toBe("http://127.0.0.1:3425");

      // 2. Explicit `oauth-personal` without `oauth_creds.json` must NOT falsely report ready from stale `.env`.
      const gemOAuthHome = join(dir, "gem-oauth");
      mkdirSync(join(gemOAuthHome, ".gemini"), { recursive: true });
      writeFileSync(
        join(gemOAuthHome, ".gemini", "settings.json"),
        JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      );
      writeFileSync(join(gemOAuthHome, ".gemini", ".env"), "GEMINI_API_KEY=stale-key-123\n");
      const oauthReport = await geminiConfig.probeLogin!("gemini", { GEMINI_CLI_HOME: gemOAuthHome });
      expect(oauthReport.state).toBe("unknown");
      expect(oauthReport.auth?.accounts).toEqual([]);

      // 3. Metadata-only ACP `-32000` error (`{ category: "auth" }`) produces clean sign-in message without raw JSON.
      const fakeCbBin = join(dir, "fake-cb-acp");
      writeFileSync(
        fakeCbBin,
        `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.189.0"); process.exit(0); }
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
  } else if (f.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: f.id,
      error: { code: -32000, message: "Authentication required", data: { category: "auth" } },
    }));
  }
});
`,
        { mode: 0o755 },
      );
      const cbConfigDir = join(dir, "cb-settings-only");
      mkdirSync(cbConfigDir, { recursive: true });
      writeFileSync(join(cbConfigDir, "settings.json"), JSON.stringify({ model: "default" }));
      const codebuddyCfg = requireAcpAgent("codebuddy");
      const cbAdapter = createAcpAdapter(codebuddyCfg, {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          CODEBUDDY_CONFIG_DIR: cbConfigDir,
          [binaryOverrideVar("codebuddy")]: fakeCbBin,
        },
      });
      const probeRes = await cbAdapter.probe();
      expect(probeRes.status).toBe("needs-login");
      expect(probeRes.message).toBe("CodeBuddy requires sign-in");
      expect(probeRes.message).not.toContain("{");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers Antigravity (agy) native sessions from disk without spawning, supports scope=all, and honors AbortSignal on ACP session/list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-agy-disk-list-"));
    try {
      const wsA = join(dir, "repo-a");
      const wsB = join(dir, "repo-b");
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });

      const appData = join(dir, ".gemini", "antigravity-cli");
      const sessA = "11111111-aaaa-4bbb-8ccc-111111111111";
      const sessB = "22222222-aaaa-4bbb-8ccc-222222222222";
      mkdirSync(join(appData, "brain", sessA, ".system_generated", "logs"), { recursive: true });
      mkdirSync(join(appData, "brain", sessB, ".system_generated", "logs"), { recursive: true });
      writeFileSync(join(appData, "conversation_summaries.db"), "placeholder");
      writeFileSync(
        join(appData, "brain", sessA, ".system_generated", "logs", "transcript.jsonl"),
        `${JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\nAudit workspace A history\n</USER_REQUEST>",
        })}\n`,
      );
      writeFileSync(
        join(appData, "brain", sessB, ".system_generated", "logs", "transcript.jsonl"),
        `${JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: `Active Workspaces:\n- ${wsB}\n<USER_REQUEST>\nRefactor repo B worker\n</USER_REQUEST>`,
        })}\n`,
      );

      const agyCfg = requireAcpAgent("agy");
      // Nonexistent PATH and no binary override proves zero subprocess spawn.
      const agyAdapter = createAcpAdapter(agyCfg, {
        env: { PATH: "/nonexistent", HOME: dir },
      });
      const queryReadOnlySqlite = () => [
        {
          conversation_id: sessA,
          title: "Repo A Summary Title",
          workspace_uris: JSON.stringify([`file://${wsA}`]),
        },
      ];

      const scoped = await agyAdapter.listNativeSessions?.(wsA, {
        scope: "workspace",
        queryReadOnlySqlite,
      });
      expect(scoped).toHaveLength(1);
      expect(scoped?.[0]).toMatchObject({
        executor: "agy",
        nativeId: sessA,
        title: "Repo A Summary Title",
        cwd: wsA,
        preview: "Audit workspace A history",
      });

      const allLocal = await agyAdapter.listNativeSessions?.(wsA, {
        scope: "all",
        queryReadOnlySqlite,
      });
      expect(allLocal?.map((s) => s.nativeId).sort()).toEqual([sessA, sessB]);
      expect(allLocal?.find((s) => s.nativeId === sessB)).toMatchObject({
        cwd: wsB,
        title: "Refactor repo B worker",
      });

      // Grok returns [] without spawning a subprocess when no disk matches exist and no binary override is set.
      const grokCfg = requireAcpAgent("grok");
      const grokAdapter = createAcpAdapter(grokCfg, {
        env: { PATH: "/nonexistent", GROK_HOME: join(dir, ".grok-empty") },
      });
      expect(await grokAdapter.listNativeSessions?.(wsA, { scope: "workspace" })).toEqual([]);

      // Generic ACP session/list terminates immediately when AbortSignal aborts.
      const hangBin = join(dir, "hang-acp");
      writeFileSync(
        hangBin,
        `#!/usr/bin/env node
setInterval(() => {}, 60_000);
`,
        { mode: 0o755 },
      );
      const hangAdapter = createAcpAdapter(opencodeConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("opencode")]: hangBin },
      });
      const ac = new AbortController();
      const started = Date.now();
      const timer = setTimeout(() => ac.abort(new Error("timeout")), 150);
      try {
        const res = await hangAdapter.listNativeSessions?.(wsA, { signal: ac.signal });
        expect(res).toEqual([]);
        expect(Date.now() - started).toBeLessThan(3_000);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports missing ACP model catalogs accurately instead of claiming model selection is unsupported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-missing-models-"));
    try {
      const serverPath = join(dir, "empty-catalog-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "agy", version: "1.0.0" } },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    const stderrDelayMs = Number(process.env.TEST_STDERR_DELAY_MS || "0");
    if (process.env.TEST_STDERR_ERROR && !(stderrDelayMs > 0)) {
      process.stderr.write(process.env.TEST_STDERR_ERROR + "\\n");
    }
    const mode = process.env.TEST_MODELS_MODE || "omitted";
    const result = {
      sessionId: "sess-empty",
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
      ...(mode === "empty_array" ? { models: { currentModelId: "", availableModels: [] } } : {}),
    };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    if (process.env.TEST_STDERR_ERROR && stderrDelayMs > 0) {
      setTimeout(() => {
        process.stderr.write(process.env.TEST_STDERR_ERROR + "\\n");
      }, stderrDelayMs);
    }
  }
});
`,
        { mode: 0o755 },
      );

      const agyCfg = requireAcpAgent("agy");
      const baseEnv = { PATH: process.env.PATH, [binaryOverrideVar("agy")]: serverPath };

      // 1. Omitted models on a modelCatalog-capable agent with empty stderr -> clear missing-catalog diagnostic.
      const adapterOmitted = createAcpAdapter(agyCfg, { env: { ...baseEnv, TEST_MODELS_MODE: "omitted" } });
      await expect(
        adapterOmitted.start(startOptions(dir, { model: "gemini-3-pro", permissionMode: "ask" })),
      ).rejects.toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining("did not return any available models over ACP"),
      });

      // 2. Empty availableModels array with DNS failure on stderr -> classifies as retryable network_error,
      // even when stdout delivers the session/new reply ahead of the separate stderr pipe.
      for (const delayMs of ["0", "25"]) {
        const adapterDns = createAcpAdapter(agyCfg, {
          env: {
            ...baseEnv,
            TEST_MODELS_MODE: "empty_array",
            TEST_STDERR_ERROR: "dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host",
            TEST_STDERR_DELAY_MS: delayMs,
          },
        });
        await expect(
          adapterDns.start(startOptions(dir, { model: "gemini-3-pro", permissionMode: "ask" })),
        ).rejects.toMatchObject({
          code: "network_error",
          retryable: true,
          message: expect.stringContaining("no such host"),
        });
      }

      // 3. Non-modelCatalog ACP agent still reports unsupported ACP model selection accurately.
      const noCatalogAdapter = createAcpAdapter(
        { ...agyCfg, modelCatalog: false },
        { env: { ...baseEnv, TEST_MODELS_MODE: "omitted" } },
      );
      await expect(
        noCatalogAdapter.start(startOptions(dir, { model: "gemini-3-pro", permissionMode: "ask" })),
      ).rejects.toMatchObject({
        code: "model_unavailable",
        message: "Antigravity does not support model selection over ACP",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams incremental tool outputDelta, refines toolKind/input/locations on update & done, and classifies MCP/fallback tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-tool-stream-"));
    try {
      const serverPath = join(dir, "tool-stream-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-tools",
        modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
      },
    });
  } else if (msg.method === "session/prompt") {
    // 1. Tool with empty title & generic kind -> classified from name, streamed incrementally, refined on update + done
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-tools",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "",
          name: "run_command",
          kind: "other",
          status: "pending",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-tools",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "in_progress",
          title: "Run tests",
          kind: "execute",
          rawInput: { cmd: "pnpm test" },
          locations: [{ path: ${JSON.stringify(join(dir, "app.ts"))}, line: 12 }],
          content: [{ type: "content", content: { type: "text", text: "line1\\n" } }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-tools",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text: "line1\\nline2\\n" } }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-tools",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          rawOutput: { stdout: "line1\\nline2\\n", stderr: "warn\\n", exitCode: 0 },
        },
      },
    });
    // 2. MCP tool with structured JSON rawOutput fallback
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-tools",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t2",
          title: "mcp__github__search_issues",
          name: "mcp__github__search_issues",
          kind: "other",
          status: "completed",
          rawOutput: { ok: true, count: 3 },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );

      const adapter = createAcpAdapter(opencodeConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("opencode")]: serverPath },
      });
      const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
      sessions.push(session);
      const events = new EventLog(session);
      await session.send(text("run"));
      await events.waitFor("turn.done");

      const started = events.of("tool.started");
      expect(started[0]).toMatchObject({ callId: "t1", toolKind: "execute", title: "run_command" });
      expect(started[1]).toMatchObject({ callId: "t2", toolKind: "mcp", title: "mcp__github__search_issues" });

      const updated = events.of("tool.updated").filter((e) => e.callId === "t1");
      expect(updated[0]).toMatchObject({
        title: "Run tests",
        input: { cmd: "pnpm test" },
        outputDelta: "line1\n",
        locations: [{ path: "app.ts", line: 12 }],
      });
      expect(updated[1]).toMatchObject({
        outputDelta: "line2\n",
      });

      const done1 = events.of("tool.done").find((e) => e.callId === "t1");
      expect(done1).toMatchObject({
        status: "completed",
        exitCode: 0,
        output: "line1\nline2\n\nwarn\n",
        details: { toolKind: "execute", title: "Run tests", input: { cmd: "pnpm test" } },
        locations: [{ path: "app.ts", line: 12 }],
      });
      const done2 = events.of("tool.done").find((e) => e.callId === "t2");
      expect(done2?.output).toContain('"count": 3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires ACP v1 systemPrompt, additionalDirectories, embeddedContext, mcpCapabilities gating, dynamic /compress, and session/close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-v1-caps-"));
    try {
      const serverPath = join(dir, "v1-caps-acp.mjs");
      const logPath = join(dir, "rpc.jsonl");
      const textFile = join(dir, "notes.txt");
      const binFile = join(dir, "blob.bin");
      writeFileSync(textFile, "hello embedded file");
      writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));

      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "hermes-agent", version: "1.0.3" },
        agentCapabilities: {
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: {
            systemPrompt: {},
            additionalDirectories: {},
            close: {},
            delete: {},
            resume: {},
            fork: {},
          },
        },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-v1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compress", description: "Compress context" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-v1",
        modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] },
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "m1",
            options: [{ value: "m1", name: "Model 1" }],
          },
        ],
      },
    });
  } else if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\\n");
    if (promptText.startsWith("/compress")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-v1",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "completed",
            tokensBefore: 1000,
            tokensAfter: 300,
            summary: "Compressed",
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close" || msg.method === "session/delete") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
        { mode: 0o755 },
      );

      const { isolateDiscovery: _omitIsolate, ...hermesBase } = requireAcpAgent("hermes");
      const env = { PATH: process.env.PATH, [binaryOverrideVar("hermes")]: serverPath };
      const adapter = createAcpAdapter({ ...hermesBase, probeLogin: async () => ({ state: "ready" }) }, { env });

      // 1. Dynamic capabilities reflect embeddedContext, mcpCapabilities, systemPrompt -> acp-meta, Hermes >= 1.0.2 questions, and /compress -> compact!
      const readiness = await adapter.probe();
      expect(readiness.capabilities).toMatchObject({
        attachments: { images: true, files: true },
        mcpCapabilities: { http: true, sse: false },
        skillInjectionMode: "acp-meta",
        compact: true,
        questions: true,
      });

      // 2. Rejects explicit SSE MCP when agent advertises mcpCapabilities.sse = false
      const libDir = join(dir, "lib");
      mkdirSync(libDir, { recursive: true });
      await expect(
        adapter.start(
          startOptions(dir, {
            permissionMode: "ask",
            library: {
              directory: libDir,
              guidanceScenario: "default",
              instructions: "Follow rules",
              skills: [],
              hooks: [],
              servers: [
                {
                  name: "legacy-sse",
                  server: { transport: "sse", url: "https://mcp.example.com/sse", bearerTokenEnv: null },
                },
              ],
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "unsupported" });

      // 3. Passes systemPrompt + additionalDirectories + HTTP MCP on session/new, sends embedded resource, compacts via /compress, and calls session/close!
      writeFileSync(logPath, "");
      const session = await adapter.start(
        startOptions(dir, {
          permissionMode: "ask",
          writableRoots: ["/extra/root"],
          library: {
            directory: libDir,
            guidanceScenario: "default",
            instructions: "Follow ACP v1 rules",
            skills: [],
            hooks: [],
            servers: [
              {
                name: "stream-http",
                server: {
                  transport: "http",
                  url: "https://mcp.example.com/http",
                  bearerTokenEnv: null,
                  startupTimeoutSec: 20,
                  disabledTools: ["danger"],
                },
              },
            ],
          },
        }),
      );
      const events = new EventLog(session);
      await session.send({
        text: "inspect files",
        mentions: [],
        attachments: [
          {
            id: "att-text",
            kind: "file",
            name: "notes.txt",
            mime: "text/plain",
            size: 19,
            sha256: "a".repeat(64),
            filePath: textFile,
          },
          {
            id: "att-bin",
            kind: "file",
            name: "blob.bin",
            mime: "application/octet-stream",
            size: 4,
            sha256: "b".repeat(64),
            filePath: binFile,
          },
        ],
      });
      await events.waitFor("turn.done");
      await session.compact?.("focus on auth");
      await session.close();

      const rpcs = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });

      const newCall = rpcs.find((m) => m.method === "session/new");
      expect(newCall?.params?.additionalDirectories).toEqual(["/extra/root"]);
      expect(newCall?.params?.systemPrompt).toEqual({
        mode: "append",
        content: [{ type: "text", text: "Follow ACP v1 rules" }],
      });
      expect(newCall?.params?.mcpServers).toEqual([
        expect.objectContaining({
          name: "stream-http",
          type: "http",
          _meta: { disabledTools: ["danger"], startupTimeoutSec: 20 },
        }),
      ]);

      const promptCalls = rpcs.filter((m) => m.method === "session/prompt");
      const firstPromptBlocks = promptCalls[0]?.params?.prompt as Array<Record<string, unknown>>;
      // Native systemPrompt skipped redundant turn-1 <ramulus-library-context> injection!
      expect(String(firstPromptBlocks[0]?.text ?? "")).not.toContain("<ramulus-library-context>");
      // Readable text file sent as native ACP embedded resource block; binary file stayed in text fallback.
      expect(firstPromptBlocks).toContainEqual({
        type: "resource",
        resource: {
          uri: expect.stringMatching(/^file:\/\/.*notes\.txt$/),
          text: "hello embedded file",
          mimeType: "text/plain",
        },
      });
      expect(String(firstPromptBlocks[0]?.text ?? "")).toContain("blob.bin");

      // Dynamic compact used discovered `/compress` command!
      const compactBlocks = promptCalls[1]?.params?.prompt as Array<Record<string, unknown>>;
      expect(compactBlocks[0]?.text).toBe("/compress focus on auth");

      // session/close was sent on session.close()!
      expect(rpcs.some((m) => m.method === "session/close")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles ACP v1 plan_update/plan_removed, mode/model sync, subagent_update statuses & usage, session_message upsert, child user_message_chunk, and request-scoped elicitation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-v1-updates-"));
    try {
      const serverPath = join(dir, "v1-updates-acp.mjs");
      const elicitationRepliesPath = join(dir, "elicit.json");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-upd",
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Ask" },
            { id: "autoEdit", name: "Auto" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m1",
            options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
          },
          {
            id: "thought_level",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "medium",
            options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
          },
        ],
      },
    });
  } else if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    // 1. plan_update (markdown) + plan_removed
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-upd",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "p1", content: "- [x] Done step\\n- [-] Active step\\n- [ ] Todo step" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s-upd", update: { sessionUpdate: "plan_removed", planId: "p1" } },
    });
    // 2. current_mode_update + config_option_update
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s-upd", update: { sessionUpdate: "current_mode_update", currentModeId: "autoEdit" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-upd",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "m2",
              options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
            },
            {
              id: "thought_level",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
            },
          ],
        },
      },
    });
    // 3. subagent_update: running -> child user_message_chunk -> session_message upsert -> unknown (no reopen) -> idle error with usage
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-upd",
        update: { sessionUpdate: "subagent_update", sessionId: "sub-1", title: "Worker", state: { state: "running" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Check auth" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: { sessionUpdate: "session_message", messageId: "m-1", content: [{ type: "text", text: "Draft" }] },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: { sessionUpdate: "session_message", messageId: "m-1", content: [{ type: "text", text: "Final" }] },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-upd",
        update: { sessionUpdate: "subagent_update", sessionId: "sub-1", state: { state: "unknown" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-upd",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "sub-1",
          state: {
            state: "idle",
            stopReason: "error",
            error: { message: "Subagent crashed" },
            usage: { inputTokens: 120, outputTokens: 45 },
          },
        },
      },
    });
    // 4. Request-scoped elicitation/create (no sessionId, has requestId)
    send({
      jsonrpc: "2.0",
      id: 77,
      method: "elicitation/create",
      params: {
        requestId: "req-scope-1",
        mode: "form",
        message: "Confirm deploy?",
        requestedSchema: {
          type: "object",
          properties: { env: { type: "string", title: "Env" } },
          required: ["env"],
        },
      },
    });
  } else if (msg.id === 77) {
    writeFileSync(${JSON.stringify(elicitationRepliesPath)}, JSON.stringify(msg.result));
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );

      const adapter = createAcpAdapter(geminiConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("gemini")]: serverPath },
      });
      const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
      sessions.push(session);
      const events = new EventLog(session);

      await session.send(text("go"));
      const q = await events.waitFor("question.requested");
      await session.answer(q.requestId, { kind: "question", answers: { env: ["prod"] } });
      await events.waitFor("turn.done");

      expect(JSON.parse(readFileSync(elicitationRepliesPath, "utf8"))).toEqual({
        action: "accept",
        content: { env: "prod" },
      });

      const plans = events.of("plan.updated");
      expect(plans[0]?.entries).toEqual([
        { text: "Done step", status: "completed" },
        { text: "Active step", status: "in_progress" },
        { text: "Todo step", status: "pending" },
      ]);
      expect(plans[1]?.entries).toEqual([]);

      expect(events.of("session.mode")).toContainEqual({ type: "session.mode", mode: "auto" });
      expect(events.of("session.model")).toContainEqual({ type: "session.model", model: "m2", effort: "high" });

      expect(events.of("subagent.started")).toContainEqual(
        expect.objectContaining({ subagentId: "sub-1", prompt: "Check auth" }),
      );
      const subTextDone = events.of("text.done").filter((e) => e.subagentId === "sub-1");
      expect(subTextDone).toEqual([
        { type: "text.done", key: "sub-1:m-1:text", text: "Draft", subagentId: "sub-1" },
        { type: "text.done", key: "sub-1:m-1:text", text: "Final", subagentId: "sub-1" },
      ]);
      expect(events.of("subagent.updated")).toContainEqual(
        expect.objectContaining({ subagentId: "sub-1", status: "idle" }),
      );
      expect(events.of("subagent.done")).toContainEqual(
        expect.objectContaining({
          subagentId: "sub-1",
          status: "failed",
          output: "Subagent crashed",
        }),
      );
      expect(events.of("usage")).toContainEqual(
        expect.objectContaining({ scope: "turn", inputTokens: 120, outputTokens: 45 }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("paginates listNativeSessions with scope=all (omitting cwd) and captures tool summaries during readNativeHistory replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-list-replay-"));
    try {
      const serverPath = join(dir, "list-replay-acp.mjs");
      const listParamsPath = join(dir, "list-params.jsonl");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      },
    });
  } else if (msg.method === "session/list") {
    appendFileSync(${JSON.stringify(listParamsPath)}, JSON.stringify(msg.params) + "\\n");
    if (!msg.params.cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessions: [{ sessionId: "s-1", title: "First", cwd: "/repo-a", updatedAt: "2026-10-01T00:00:00Z" }],
          nextCursor: "c-2",
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessions: [{ sessionId: "s-2", title: "Second", cwd: "/repo-b", updatedAt: "2026-10-02T00:00:00Z" }],
          // Deliberately repeat cursor to verify loop guard stops cleanly
          nextCursor: "c-2",
        },
      });
    }
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fix bug" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Edit main.ts",
          kind: "edit",
          locations: [{ path: ${JSON.stringify(join(dir, "main.ts"))}, line: 4 }],
          status: "in_progress",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Patched 1 line" } }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
        { mode: 0o755 },
      );

      const adapter = createAcpAdapter(opencodeConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("opencode")]: serverPath },
      });
      const listed = await adapter.listNativeSessions?.(dir, { scope: "all", limit: 10 });
      expect(listed?.map((s) => s.nativeId)).toEqual(["s-1", "s-2"]);

      const reqParams = readFileSync(listParamsPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(reqParams).toHaveLength(2);
      expect(reqParams[0]).toEqual({});
      expect(reqParams[1]).toEqual({ cursor: "c-2" });

      const turns = await adapter.readNativeHistory?.({ executor: "opencode", nativeId: "s-1" }, dir);
      expect(turns).toHaveLength(1);
      expect(turns?.[0]).toMatchObject({
        userText: "Fix bug",
        assistantText: "Fixed.",
        tools: [
          {
            toolKind: "edit",
            title: "Edit main.ts",
            status: "completed",
            files: ["main.ts"],
            outputPreview: "Patched 1 line",
          },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies per-agent ACP fixes: Kiro v3 live-first full mode, Grok --plugin-dir before stdio & resume _meta.rules, Copilot --add-dir, DeepSeek Harness read-only/ask switch, OpenCode discovery/auth, and Agy readNativeHistoryPage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-per-agent-"));
    try {
      // 1. Honest skillInjectionMode, nativeSubagents, dynamicModelEffortOptions & selectConfig id="model" fallback
      const agyCfg = requireAcpAgent("agy");
      const grokCfg = requireAcpAgent("grok");
      const copilotCfg = requireAcpAgent("copilot");
      const clineCfg = requireAcpAgent("cline");
      const kiroCfg = requireAcpAgent("kiro");
      const dshCfg = requireAcpAgent("deepseek-harness");

      expect(acpCapabilities(agyCfg).skillInjectionMode).toBe("acp-meta");
      expect(acpCapabilities(grokCfg).skillInjectionMode).toBe("acp-meta");
      expect(acpCapabilities(grokCfg).nativeSubagents).toBe(true);
      expect(acpCapabilities(copilotCfg).skillInjectionMode).toBe("native-root");
      expect(acpCapabilities(copilotCfg).nativeSubagents).toBe(true);
      expect(acpCapabilities(opencodeConfig).skillInjectionMode).toBe("native-config");
      expect(acpCapabilities(geminiConfig).skillInjectionMode).toBe("isolated-home");
      expect(geminiConfig.dynamicModelEffortOptions).toBe(true);
      expect(copilotCfg.dynamicModelEffortOptions).toBe(true);
      expect(clineCfg.dynamicModelEffortOptions).toBe(true);
      expect(
        selectConfig(
          [{ id: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }],
          "model",
        )?.id,
      ).toBe("model");

      // 2. Kiro v3 live-first full mode (avoids --trust-all-tools when trust-all advertised; falls back cleanly when absent)
      const kiroArgLog = join(dir, "kiro-args.jsonl");
      const kiroServer = join(dir, "kiro-acp.mjs");
      writeFileSync(
        kiroServer,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(kiroArgLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } });
  } else if (msg.method === "session/new") {
    const modes = process.env.KIRO_ADVERTISE_TRUST_ALL === "1"
      ? [{ id: "default", name: "Default" }, { id: "trust-all", name: "Trust All" }]
      : [{ id: "default", name: "Default" }];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "kiro-s1", modes: { currentModeId: "default", availableModes: modes } } });
  } else if (msg.method === "session/set_mode" || msg.method === "session/delete") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
        { mode: 0o755 },
      );

      const kiroV3Adapter = createAcpAdapter(kiroCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("kiro")]: kiroServer, KIRO_ADVERTISE_TRUST_ALL: "1" },
      });
      const kiroV3Session = await kiroV3Adapter.start(startOptions(dir, { permissionMode: "full" }));
      sessions.push(kiroV3Session);
      const kiroV3Calls = readFileSync(kiroArgLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[]);
      expect(kiroV3Calls).toHaveLength(1);
      expect(kiroV3Calls[0]).not.toContain("--trust-all-tools");
      await kiroV3Session.close();

      writeFileSync(kiroArgLog, "");
      const kiroFallbackAdapter = createAcpAdapter(kiroCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("kiro")]: kiroServer, KIRO_ADVERTISE_TRUST_ALL: "0" },
      });
      const kiroFallbackSession = await kiroFallbackAdapter.start(startOptions(dir, { permissionMode: "full" }));
      sessions.push(kiroFallbackSession);
      const kiroFbCalls = readFileSync(kiroArgLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[]);
      expect(kiroFbCalls).toHaveLength(2);
      expect(kiroFbCalls[0]).not.toContain("--trust-all-tools");
      expect(kiroFbCalls[1]).toContain("--trust-all-tools");
      await kiroFallbackSession.close();

      // 3. Grok: passes --plugin-dir BEFORE stdio and sends _meta.rules on session/resume
      const grokLog = join(dir, "grok-log.jsonl");
      const grokServer = join(dir, "grok-acp.mjs");
      writeFileSync(
        grokServer,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(grokLog)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(grokLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "grok-build", version: "1.0.0" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  }
});
`,
        { mode: 0o755 },
      );
      const grokLibDir = join(dir, "grok-lib");
      mkdirSync(grokLibDir, { recursive: true });
      const grokAdapter = createAcpAdapter(grokCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("grok")]: grokServer },
      });
      const grokSession = await grokAdapter.resume(
        { executor: "grok", nativeId: "g-sess-1" },
        startOptions(dir, {
          permissionMode: "auto",
          library: {
            directory: grokLibDir,
            guidanceScenario: "default",
            instructions: "Grok standing rules",
            skills: [],
            servers: [],
            hooks: [
              {
                id: "g-hook-id",
                hook: {
                  kind: "hook",
                  name: "g-hook",
                  event: "before-tool",
                  matcher: "shell",
                  command: "echo ok",
                  timeout: 10,
                },
              },
            ],
          },
        }),
      );
      sessions.push(grokSession);
      const grokEntries = readFileSync(grokLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv?: string[]; method?: string; params?: Record<string, unknown> });
      const grokArgv = grokEntries.find((e) => e.argv)?.argv ?? [];
      expect(grokArgv.indexOf("--plugin-dir")).toBeGreaterThanOrEqual(0);
      expect(grokArgv.indexOf("--plugin-dir")).toBeLessThan(grokArgv.indexOf("stdio"));
      const grokResume = grokEntries.find((e) => e.method === "session/resume");
      expect((grokResume?.params?._meta as Record<string, unknown>)?.rules).toContain("Grok standing rules");
      await grokSession.close();

      // 4. Copilot: passes --add-dir for library dir & writableRoots and avoids duplicating skills manifest on turn 1
      const copilotLog = join(dir, "copilot-log.jsonl");
      const copilotServer = join(dir, "copilot-acp.mjs");
      writeFileSync(
        copilotServer,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(copilotLog)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(copilotLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "cp-s1",
        configOptions: [
          {
            id: "allow_all",
            name: "Allow All",
            type: "select",
            currentValue: "auto",
            options: [
              { value: "off", name: "Off" },
              { value: "auto", name: "Auto" },
              { value: "on", name: "On" },
            ],
          },
        ],
      },
    });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );
      const copilotLibDir = join(dir, "copilot-lib");
      mkdirSync(copilotLibDir, { recursive: true });
      const copilotAdapter = createAcpAdapter(copilotCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("copilot")]: copilotServer },
      });
      const copilotSession = await copilotAdapter.start(
        startOptions(dir, {
          permissionMode: "auto",
          writableRoots: ["/extra/copilot-root"],
          library: {
            directory: copilotLibDir,
            guidanceScenario: "default",
            instructions: "Copilot concise instructions",
            skills: [
              {
                kind: "skill",
                name: "review-code",
                source: "library",
                description: "Review code carefully",
                text: "# Review Code",
              },
            ],
            servers: [],
            hooks: [],
            subagents: [{ name: "reviewer", description: "Reviewer", text: "# Reviewer" }],
          },
        }),
      );
      sessions.push(copilotSession);
      const copilotEvents = new EventLog(copilotSession);
      await copilotSession.send(text("hello"));
      await copilotEvents.waitFor("turn.done");
      const copilotEntries = readFileSync(copilotLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv?: string[]; method?: string; params?: Record<string, unknown> });
      const copilotArgv = copilotEntries.find((e) => e.argv)?.argv ?? [];
      expect(copilotArgv).toContain("--add-dir");
      expect(copilotArgv).toContain(copilotLibDir);
      expect(copilotArgv).toContain("/extra/copilot-root");
      const copilotPrompt = copilotEntries.find((e) => e.method === "session/prompt");
      const copilotPromptText = String(
        (copilotPrompt?.params?.prompt as Array<{ text?: string }> | undefined)?.[0]?.text ?? "",
      );
      expect(copilotPromptText).toContain("Copilot concise instructions");
      expect(copilotPromptText).not.toContain("review-code");
      await copilotSession.close();

      // 5. DeepSeek Harness: switching read-only <-> ask does not force process restart; switching to full does
      const dshServer = join(dir, "dsh-acp.mjs");
      writeFileSync(
        dshServer,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "dsh-s1" } });
  }
});
`,
        { mode: 0o755 },
      );
      const dshAdapter = createAcpAdapter(dshCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("deepseek-harness")]: dshServer },
      });
      const dshSession = await dshAdapter.start(startOptions(dir, { permissionMode: "read-only" }));
      sessions.push(dshSession);
      expect(await dshSession.setPermissionMode?.("ask")).toBe(true);
      expect(await dshSession.setPermissionMode?.("read-only")).toBe(true);
      expect(await dshSession.setPermissionMode?.("full")).toBe(false);
      await dshSession.close();

      // 5. OpenCode discovery disables user MCP servers in OPENCODE_CONFIG_CONTENT, and disk multi-account preserves real IDs
      const ocHome = join(dir, "oc-home");
      mkdirSync(join(ocHome, ".config", "opencode"), { recursive: true });
      mkdirSync(join(ocHome, ".local", "share", "opencode"), { recursive: true });
      writeFileSync(
        join(ocHome, ".config", "opencode", "opencode.json"),
        JSON.stringify({ mcp: { slowServer: { type: "local", command: ["npx", "slow"] } } }),
      );
      const ocDiscEnv = await acpCatalogEnvironment("opencode", join(dir, "oc-disc"), {
        HOME: ocHome,
        XDG_CONFIG_HOME: join(ocHome, ".config"),
      });
      expect(JSON.parse(ocDiscEnv.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
        mcp: { slowServer: { enabled: false } },
      });

      writeFileSync(
        join(ocHome, ".local", "share", "opencode", "auth.json"),
        JSON.stringify({
          openai: {
            accounts: [
              { id: "acct-personal", type: "oauth", access: "tok-1", email: "a@example.com", active: true },
              { id: "acct-work", type: "oauth", access: "tok-2", email: "b@example.com", active: false },
            ],
          },
        }),
      );
      const ocAuthReport = await opencodeConfig.probeLogin?.("opencode", {
        HOME: ocHome,
        XDG_DATA_HOME: join(ocHome, ".local", "share"),
        XDG_CONFIG_HOME: join(ocHome, ".config"),
      });
      expect(ocAuthReport?.auth?.canSwitchAccount).toBe(true);
      expect(ocAuthReport?.auth?.accounts.map((a) => a.id)).toEqual(["acct-personal", "acct-work"]);

      // 6. Antigravity exposes readNativeHistoryPage wrapping disk history
      const agyHome = join(dir, "agy-hist-home");
      const agySessId = "12345678-1234-4123-8123-1234567890ab";
      const agyLogs = join(agyHome, ".gemini", "antigravity-cli", "brain", agySessId, ".system_generated", "logs");
      mkdirSync(agyLogs, { recursive: true });
      writeFileSync(
        join(agyLogs, "transcript.jsonl"),
        `${[
          JSON.stringify({
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-06T10:00:00Z",
            content: "<USER_REQUEST>\nTurn 1\n</USER_REQUEST>",
          }),
          JSON.stringify({
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Reply 1",
          }),
          JSON.stringify({
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-06T10:01:00Z",
            content: "<USER_REQUEST>\nTurn 2\n</USER_REQUEST>",
          }),
          JSON.stringify({
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Reply 2",
          }),
        ].join("\n")}\n`,
      );
      const agyHistAdapter = createAcpAdapter(agyCfg, {
        env: { PATH: "/nonexistent", HOME: agyHome },
      });
      const agyPage = await agyHistAdapter.readNativeHistoryPage?.({ executor: "agy", nativeId: agySessId }, dir, {
        limit: 1,
      });
      expect(agyPage).toMatchObject({
        totalTurns: 2,
        hasMore: true,
        turns: [expect.objectContaining({ turnIndex: 2, userText: "Turn 2", assistantText: "Reply 2" })],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces read-only parity and combined permissionConfigOption/launchMode + wire mode switching for Kimi, Cline, OMP, and OpenCode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-mode-parity-"));
    try {
      // 1. Kimi: read-only -> plan, ask -> default, auto -> auto, full -> yolo (and graceful fallback without plan)
      const kimiCfg = requireAcpAgent("kimi");
      const kimiModes = JSON.stringify({
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
          { id: "auto", name: "Auto" },
          { id: "yolo", name: "YOLO" },
        ],
      });
      const kimiRun = await open(kimiCfg, "read-only", { FAKE_ACP_MODES_JSON: kimiModes });
      expect(await kimiRun.session.setPermissionMode?.("ask")).toBe(true);
      expect(await kimiRun.session.setPermissionMode?.("auto")).toBe(true);
      expect(await kimiRun.session.setPermissionMode?.("full")).toBe(true);
      expect(kimiRun.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
        { params: { modeId: "plan" } },
        { params: { modeId: "default" } },
        { params: { modeId: "auto" } },
        { params: { modeId: "yolo" } },
      ]);
      const kimiOldModes = JSON.stringify({
        currentModeId: "auto",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "auto", name: "Auto" },
          { id: "yolo", name: "YOLO" },
        ],
      });
      const kimiOld = await open(kimiCfg, "read-only", { FAKE_ACP_MODES_JSON: kimiOldModes });
      expect(kimiOld.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
        { params: { modeId: "default" } },
      ]);

      // 2. Cline: applies BOTH auto_approve boolean AND plan/act modes, and reverse-maps plan + auto_approve:false -> read-only
      const clineServer = join(dir, "cline-modes-acp.mjs");
      const clineLog = join(dir, "cline-modes.jsonl");
      writeFileSync(
        clineServer,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let autoApprove = false;
let modeId = "act";
const opts = () => [{ id: "auto_approve", name: "Auto-approve", type: "boolean", currentValue: autoApprove }];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(clineLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "cline-s1",
        modes: { currentModeId: modeId, availableModes: [{ id: "plan", name: "Plan" }, { id: "act", name: "Act" }] },
        configOptions: opts(),
      },
    });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "auto_approve") autoApprove = Boolean(msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  } else if (msg.method === "session/set_mode") {
    modeId = msg.params?.modeId || modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    // Emit live mode/config transitions to test reverse mapping:
    // (1) switch to act + auto_approve:false -> "ask"
    modeId = "act";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "current_mode_update", currentModeId: "act" } } });
    // (2) toggle auto_approve:true while in act -> "full"
    autoApprove = true;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "config_option_update", configOptions: opts() } } });
    // (3) switch to plan while auto_approve:true -> "read-only"
    modeId = "plan";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } } });
    // (4) toggle auto_approve:false while in plan -> stays "read-only" (must NOT misreport "ask"!)
    autoApprove = false;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "config_option_update", configOptions: opts() } } });
    // (5) toggle auto_approve:true then switch plan -> act -> "full"
    autoApprove = true;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "config_option_update", configOptions: opts() } } });
    modeId = "act";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cline-s1", update: { sessionUpdate: "current_mode_update", currentModeId: "act" } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );
      const clineAdapter = createAcpAdapter(requireAcpAgent("cline"), {
        env: { PATH: process.env.PATH, [binaryOverrideVar("cline")]: clineServer },
      });
      const clineSession = await clineAdapter.start(startOptions(dir, { permissionMode: "read-only" }));
      sessions.push(clineSession);
      const clineEvents = new EventLog(clineSession);
      expect(await clineSession.setPermissionMode?.("full")).toBe(true);
      expect(await clineSession.setPermissionMode?.("ask")).toBe(true);
      expect(await clineSession.setPermissionMode?.("read-only")).toBe(true);
      expect(await clineSession.setPermissionMode?.("full")).toBe(true);
      expect(await clineSession.setPermissionMode?.("read-only")).toBe(true);
      await clineSession.send(text("check-reverse-map"));
      await clineEvents.waitFor("turn.done");

      const clineRpcs = readFileSync(clineLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
        .filter((r) => r.method === "session/set_mode" || r.method === "session/set_config_option");
      expect(clineRpcs).toEqual([
        // start(read-only): auto_approve already false, switches mode act -> plan
        { method: "session/set_mode", params: { sessionId: "cline-s1", modeId: "plan" } },
        // read-only -> full: BOTH auto_approve:true AND modeId:act
        {
          method: "session/set_config_option",
          params: { sessionId: "cline-s1", configId: "auto_approve", type: "boolean", value: true },
        },
        { method: "session/set_mode", params: { sessionId: "cline-s1", modeId: "act" } },
        // full -> ask: auto_approve:false (mode already act)
        {
          method: "session/set_config_option",
          params: { sessionId: "cline-s1", configId: "auto_approve", type: "boolean", value: false },
        },
        // ask -> read-only: modeId:plan (auto_approve already false)
        { method: "session/set_mode", params: { sessionId: "cline-s1", modeId: "plan" } },
        // read-only -> full: BOTH auto_approve:true AND modeId:act
        {
          method: "session/set_config_option",
          params: { sessionId: "cline-s1", configId: "auto_approve", type: "boolean", value: true },
        },
        { method: "session/set_mode", params: { sessionId: "cline-s1", modeId: "act" } },
        // full -> read-only: BOTH auto_approve:false AND modeId:plan
        {
          method: "session/set_config_option",
          params: { sessionId: "cline-s1", configId: "auto_approve", type: "boolean", value: false },
        },
        { method: "session/set_mode", params: { sessionId: "cline-s1", modeId: "plan" } },
      ]);
      // Notice step (4) plan + auto_approve:false did NOT emit "ask"!
      expect(clineEvents.of("session.mode").map((e) => e.mode)).toEqual(["ask", "full", "read-only", "full"]);
      await clineSession.close();

      // 3. Oh My Pi: read-only uses --approval-mode=always-ask + wire mode `plan`, and switches read-only <-> ask LIVE
      const ompModes = JSON.stringify({
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      });
      const ompRo = await open(requireAcpAgent("omp"), "read-only", { FAKE_ACP_MODES_JSON: ompModes });
      expect(ompRo.fx.argv()).toEqual(["acp", "--approval-mode=always-ask"]);
      expect(ompRo.session.needsResumeForTurn?.("schedule", "read-only")).toBe(true);
      expect(ompRo.session.needsResumeForTurn?.("schedule", "ask")).toBe(false);
      expect(await ompRo.session.setPermissionMode?.("ask")).toBe(true);
      expect(await ompRo.session.setPermissionMode?.("read-only")).toBe(true);
      expect(await ompRo.session.setPermissionMode?.("auto")).toBe(false);
      expect(ompRo.fx.inbound().filter((f) => f.method === "session/set_mode")).toMatchObject([
        { params: { modeId: "plan" } },
        { params: { modeId: "default" } },
        { params: { modeId: "plan" } },
      ]);

      // 4. OpenCode: omits session.modes and uses configOptions[category="mode"] (`build` / `plan`) + live read-only <-> ask
      const ocServer = join(dir, "opencode-mode-opt-acp.mjs");
      const ocLog = join(dir, "opencode-mode-opt.jsonl");
      writeFileSync(
        ocServer,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(ocLog)}, JSON.stringify({ env: process.env.OPENCODE_CONFIG_CONTENT ?? null }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let modeVal = "build";
const opts = () => [{
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: modeVal,
  options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }],
}];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(ocLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "oc-s1", configOptions: opts() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "mode") modeVal = String(msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  } else if (msg.method === "session/prompt") {
    modeVal = "build";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "oc-s1", update: { sessionUpdate: "config_option_update", configOptions: opts() } } });
    modeVal = "plan";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "oc-s1", update: { sessionUpdate: "config_option_update", configOptions: opts() } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );
      const ocAdapter = createAcpAdapter(opencodeConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("opencode")]: ocServer },
      });
      const ocSession = await ocAdapter.start(startOptions(dir, { permissionMode: "read-only" }));
      sessions.push(ocSession);
      const ocEvents = new EventLog(ocSession);
      expect(await ocSession.setPermissionMode?.("ask")).toBe(true);
      expect(await ocSession.setPermissionMode?.("read-only")).toBe(true);
      expect(await ocSession.setPermissionMode?.("auto")).toBe(false);
      expect(await ocSession.setPermissionMode?.("full")).toBe(false);
      await ocSession.send(text("check-mode-update"));
      await ocEvents.waitFor("turn.done");

      const ocEntries = readFileSync(ocLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { env?: string | null; method?: string; params?: Record<string, unknown> });
      expect(JSON.parse(ocEntries.find((e) => "env" in e)?.env ?? "{}")).toEqual({
        permission: { "*": "ask", read: "allow", glob: "allow", grep: "allow", list: "allow" },
      });
      expect(ocEntries.filter((e) => e.method === "session/set_mode")).toHaveLength(0);
      expect(ocEntries.filter((e) => e.method === "session/set_config_option").map((e) => e.params)).toEqual([
        { sessionId: "oc-s1", configId: "mode", value: "plan" },
        { sessionId: "oc-s1", configId: "mode", value: "build" },
        { sessionId: "oc-s1", configId: "mode", value: "plan" },
      ]);
      expect(ocEvents.of("session.mode").map((e) => e.mode)).toEqual(["ask", "read-only"]);
      await ocSession.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires native CLI library staging and writableRoots for OMP, Qoder, and CodeBuddy without duplicating turn-1 instructions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-native-stage-"));
    try {
      const ompCfg = requireAcpAgent("omp");
      const qoderCfg = requireAcpAgent("qoder");
      const codebuddyCfg = requireAcpAgent("codebuddy");
      expect(acpCapabilities(ompCfg).skillInjectionMode).toBe("native-flag");
      expect(acpCapabilities(qoderCfg)).toMatchObject({ skillInjectionMode: "native-root", nativeSubagents: true });
      expect(acpCapabilities(codebuddyCfg)).toMatchObject({ skillInjectionMode: "native-root", nativeSubagents: true });

      const makeMockServer = (logPath: string, opts?: { additionalDirectories?: boolean }) => {
        const script = join(dir, `srv-${Math.random().toString(36).slice(2, 8)}.mjs`);
        writeFileSync(
          script,
          `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), skillsDir: process.env.RAMULUS_SKILLS_DIR ?? null }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: {
            delete: {},
            systemPrompt: {},
            ${opts?.additionalDirectories ? "additionalDirectories: {}," : ""}
          },
        },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-1",
        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "skill:probe-skill", description: "Probe" }] },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-1",
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "auto", name: "Auto" },
            { id: "plan", name: "Plan" },
            { id: "yolo", name: "YOLO" },
          ],
        },
      },
    });
  } else if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    if (promptText === "compact-now") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1",
          update: { sessionUpdate: "compaction_update", compactionId: "c-1", status: "completed", tokensBefore: 5000, tokensAfter: 1000 },
        },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/delete") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
          { mode: 0o755 },
        );
        return script;
      };

      const baseLib = (libDir: string) => ({
        directory: libDir,
        guidanceScenario: "default" as const,
        instructions: "Standing native instructions.",
        l0Bootstrap: "L0 bootstrap.",
        skills: [
          {
            kind: "skill" as const,
            name: "ramulus-core",
            source: "builtin" as const,
            description: "Core CLI",
            text: "# Core",
          },
          {
            kind: "skill" as const,
            name: "probe-skill",
            source: "library" as const,
            description: "Probe skill",
            text: "# Probe",
          },
        ],
        subagents: [{ name: "reviewer", description: "Reviewer", text: "# Reviewer" }],
        hooks: [
          {
            id: "h-1",
            hook: {
              kind: "hook" as const,
              name: "guard",
              event: "before-tool" as const,
              matcher: "shell",
              command: "echo ok",
              timeout: 10,
            },
          },
        ],
        servers: [],
      });

      // 1. OMP: --append-system-prompt=<file>, --skill=<dir>, --add-dir=<root>, clean turn 1 & post-compaction, listCommands stages skills
      const ompLog = join(dir, "omp.jsonl");
      const ompSrv = makeMockServer(ompLog);
      const ompLibDir = join(dir, "omp-lib");
      const ompAdapter = createAcpAdapter(ompCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("omp")]: ompSrv },
      });
      const ompSession = await ompAdapter.start(
        startOptions(dir, {
          permissionMode: "ask",
          writableRoots: ["/extra/omp-root"],
          library: { ...baseLib(ompLibDir), hooks: [] },
        }),
      );
      sessions.push(ompSession);
      const ompEvents = new EventLog(ompSession);
      await ompSession.send(text("compact-now"));
      await EventLog.until(() => ompEvents.of("turn.done").length >= 1);
      await ompSession.send(text("after-compact"));
      await EventLog.until(() => ompEvents.of("turn.done").length >= 2);
      const ompEntries = readFileSync(ompLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as { argv?: string[]; skillsDir?: string; method?: string; params?: Record<string, unknown> },
        );
      const ompLaunch = ompEntries.find((e) => e.argv)!;
      expect(ompLaunch.argv).toContain("--add-dir=/extra/omp-root");
      expect(ompLaunch.argv).toContain(`--append-system-prompt=${join(ompLibDir, "instructions.md")}`);
      expect(ompLaunch.argv).toContain(`--skill=${join(ompLibDir, "skills", "ramulus-env")}`);
      expect(ompLaunch.argv).toContain(`--skill=${join(ompLibDir, "skills", "probe-skill")}`);
      expect(ompLaunch.skillsDir).toBe(join(ompLibDir, "skills"));
      // Must NOT duplicate systemPrompt over ACP or turn-1/post-compaction user text!
      expect(ompEntries.find((e) => e.method === "session/new")?.params?.systemPrompt).toBeUndefined();
      const ompPrompts = ompEntries
        .filter((e) => e.method === "session/prompt")
        .map((e) => (e.params?.prompt as Array<{ text?: string }>)?.[0]?.text);
      expect(ompPrompts).toEqual(["compact-now", "after-compact"]);
      await ompSession.close();

      writeFileSync(ompLog, "");
      const ompCmds = await ompAdapter.listCommands?.(dir, { library: { ...baseLib(ompLibDir), hooks: [] } });
      expect(ompCmds?.some((c) => c.name === "probe-skill")).toBe(true);
      const ompCmdArgv = (JSON.parse(readFileSync(ompLog, "utf8").trim().split("\n")[0]!) as { argv: string[] }).argv;
      expect(ompCmdArgv).toContain(`--skill=${join(ompLibDir, "skills", "probe-skill")}`);

      // 2. Qoder: --plugin-dir, --append-system-prompt, --settings, ACP additionalDirectories, no turn-1/compaction fallback
      const qoderLog = join(dir, "qoder.jsonl");
      const qoderSrv = makeMockServer(qoderLog, { additionalDirectories: true });
      const qoderLibDir = join(dir, "qoder-lib");
      const qoderAdapter = createAcpAdapter(qoderCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("qoder")]: qoderSrv },
      });
      const qoderSession = await qoderAdapter.start(
        startOptions(dir, {
          permissionMode: "auto",
          writableRoots: ["/extra/qoder-root"],
          library: baseLib(qoderLibDir),
        }),
      );
      sessions.push(qoderSession);
      const qoderEvents = new EventLog(qoderSession);
      await qoderSession.send(text("compact-now"));
      await EventLog.until(() => qoderEvents.of("turn.done").length >= 1);
      await qoderSession.send(text("after-compact"));
      await EventLog.until(() => qoderEvents.of("turn.done").length >= 2);
      const qoderEntries = readFileSync(qoderLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as { argv?: string[]; skillsDir?: string; method?: string; params?: Record<string, unknown> },
        );
      const qoderLaunch = qoderEntries.find((e) => e.argv)!;
      expect(qoderLaunch.argv).toContain("--plugin-dir");
      expect(qoderLaunch.argv).toContain(join(qoderLibDir, "plugin"));
      expect(qoderLaunch.argv).toContain("--append-system-prompt");
      expect(qoderLaunch.argv).toContain("Standing native instructions.");
      expect(qoderLaunch.argv).toContain("--settings");
      expect(qoderLaunch.argv).toContain(join(qoderLibDir, "settings.json"));
      expect(qoderLaunch.argv).not.toContain("--add-dir");
      const qoderNew = qoderEntries.find((e) => e.method === "session/new");
      expect(qoderNew?.params?.additionalDirectories).toEqual(["/extra/qoder-root"]);
      expect(qoderNew?.params?.systemPrompt).toBeUndefined();
      const qoderPrompts = qoderEntries
        .filter((e) => e.method === "session/prompt")
        .map((e) => (e.params?.prompt as Array<{ text?: string }>)?.[0]?.text);
      expect(qoderPrompts).toEqual(["compact-now", "after-compact"]);
      await qoderSession.close();

      writeFileSync(qoderLog, "");
      await qoderAdapter.listCommands?.(dir, { library: baseLib(qoderLibDir) });
      const qoderCmdArgv = (JSON.parse(readFileSync(qoderLog, "utf8").trim().split("\n")[0]!) as { argv: string[] })
        .argv;
      expect(qoderCmdArgv).toContain("--plugin-dir");
      expect(qoderCmdArgv).toContain(join(qoderLibDir, "plugin"));

      // 3. CodeBuddy: --add-dir for writableRoots + --plugin-dir + --append-system-prompt + --settings, clean turn 1
      const cbLog = join(dir, "cb.jsonl");
      const cbSrv = makeMockServer(cbLog);
      const cbLibDir = join(dir, "cb-lib");
      const cbAdapter = createAcpAdapter(codebuddyCfg, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("codebuddy")]: cbSrv },
      });
      const cbSession = await cbAdapter.start(
        startOptions(dir, {
          permissionMode: "ask",
          writableRoots: ["/extra/cb-root"],
          library: baseLib(cbLibDir),
        }),
      );
      sessions.push(cbSession);
      const cbEvents = new EventLog(cbSession);
      await cbSession.send(text("hello-cb"));
      await cbEvents.waitFor("turn.done");
      const cbEntries = readFileSync(cbLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv?: string[]; method?: string; params?: Record<string, unknown> });
      const cbArgv = cbEntries.find((e) => e.argv)!.argv!;
      expect(cbArgv).toContain("--add-dir");
      expect(cbArgv).toContain("/extra/cb-root");
      expect(cbArgv).toContain("--plugin-dir");
      expect(cbArgv).toContain(join(cbLibDir, "plugin"));
      expect(cbArgv).toContain("--append-system-prompt");
      expect(cbArgv).toContain("Standing native instructions.");
      expect(cbArgv).toContain("--settings");
      expect(cbArgv).toContain(join(cbLibDir, "settings.json"));
      const cbPrompt = cbEntries.find((e) => e.method === "session/prompt");
      expect((cbPrompt?.params?.prompt as Array<{ text?: string }>)?.[0]?.text).toBe("hello-cb");
      await cbSession.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flattens and selects grouped model configOptions for DeepSeek Harness cleanly", async () => {
    const groupedConfigOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: "deepseek-official",
            name: "DeepSeek",
            options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" }],
          },
          {
            group: "magpie-responses",
            name: "Magpie · Responses",
            options: [{ value: '["magpie-responses","auto/gpt-6-luna"]', name: "auto-gpt-6-luna · routing group" }],
          },
          {
            group: "magpie",
            name: "Magpie",
            options: [{ value: '["magpie","claude/claude-opus-5-5"]', name: "Claude Opus 5.5 · Claude Code" }],
          },
          {
            group: "magpie-anthropic",
            name: "Magpie · Anthropic",
            options: [
              { value: '["magpie-anthropic","auto/claude-opus-5-5"]', name: "Claude Opus 5.5 · routing group" },
            ],
          },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select" as const,
        currentValue: "high",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ];

    const catalog = acpCatalogWithDetails(groupedConfigOptions, {});
    expect(catalog.hasThoughtLevel).toBe(true);
    expect(catalog.models.map((m) => m.id)).toEqual([
      '["deepseek-official","deepseek-v4-flash"]',
      '["magpie-responses","auto/gpt-6-luna"]',
      '["magpie","claude/claude-opus-5-5"]',
      '["magpie-anthropic","auto/claude-opus-5-5"]',
    ]);
    expect(catalog.models[0]).toMatchObject({
      id: '["deepseek-official","deepseek-v4-flash"]',
      label: "deepseek-v4-flash",
      efforts: ["off", "low", "high", "max"],
      defaultEffort: "high",
      isDefault: true,
    });

    // Live session selection across grouped model choices + reasoning_effort
    const dir = mkdtempSync(join(tmpdir(), "ramulus-dsh-grouped-"));
    try {
      const logPath = join(dir, "dsh-grouped.jsonl");
      const serverPath = join(dir, "dsh-grouped-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let currentModel = '["deepseek-official","deepseek-v4-flash"]';
let currentEffort = "high";
const opts = () => ${JSON.stringify(groupedConfigOptions)}.map((o) =>
  o.id === "model" ? { ...o, currentValue: currentModel } : { ...o, currentValue: currentEffort }
);
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "dsh-g1", configOptions: opts() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = String(msg.params.value);
    if (msg.params?.configId === "reasoning_effort") currentEffort = String(msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts() } });
  }
});
`,
        { mode: 0o755 },
      );
      const dshAdapter = createAcpAdapter(requireAcpAgent("deepseek-harness"), {
        env: { PATH: process.env.PATH, [binaryOverrideVar("deepseek-harness")]: serverPath },
      });
      const session = await dshAdapter.start(
        startOptions(dir, {
          permissionMode: "read-only",
          model: '["magpie-anthropic","auto/claude-opus-5-5"]',
          effort: "max",
        }),
      );
      sessions.push(session);
      expect(
        await session.configureModel?.(
          { model: '["magpie-responses","auto/gpt-6-luna"]', effort: "off" },
          { model: '["magpie-anthropic","auto/claude-opus-5-5"]', effort: "max" },
        ),
      ).toBe(true);
      const writes = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => r.params);
      expect(writes).toEqual([
        { sessionId: "dsh-g1", configId: "model", value: '["magpie-anthropic","auto/claude-opus-5-5"]' },
        { sessionId: "dsh-g1", configId: "reasoning_effort", value: "max" },
        { sessionId: "dsh-g1", configId: "model", value: '["magpie-responses","auto/gpt-6-luna"]' },
        { sessionId: "dsh-g1", configId: "reasoning_effort", value: "off" },
      ]);
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves prefixed/suffix ACP models (gpt-6.1-terra -> magpie/codex/gpt-6.1-terra), clamps canonical efforts, and degrades gracefully when no thought_level option exists", async () => {
    // 1. nativeEffortValue clamping across graded, binary, and *-fast thinking options
    const m2Thought = {
      id: "effort",
      name: "Effort",
      category: "thought_level" as const,
      type: "select" as const,
      currentValue: "medium",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    };
    expect(nativeEffortValue(m2Thought, "low")).toBe("medium");
    expect(nativeEffortValue(m2Thought, "minimal")).toBe("medium");
    expect(nativeEffortValue(m2Thought, "xhigh")).toBe("high");
    expect(nativeEffortValue(m2Thought, "auto")).toBe("medium");
    expect(nativeEffortValue(m2Thought, "bogus-tier")).toBe("bogus-tier");

    const binaryThought = {
      id: "thinking",
      name: "Thinking",
      category: "thought_level" as const,
      type: "select" as const,
      currentValue: "disabled",
      options: [
        { value: "disabled", name: "Off" },
        { value: "thinking", name: "On" },
      ],
    };
    expect(nativeEffortValue(binaryThought, "low")).toBe("thinking");
    expect(nativeEffortValue(binaryThought, "high")).toBe("thinking");
    expect(nativeEffortValue(binaryThought, "off")).toBe("disabled");

    // 2. Clamping "low" on fake-acp m2 (["medium", "high"]) succeeds cleanly without error
    const fxClamp = fixtureEnv("opencode", "fake-acp.mjs");
    const clampAdapter = createAcpAdapter(opencodeConfig, { env: fxClamp.env });
    const clampedSession = await clampAdapter.start(
      startOptions(fxClamp.dir, { permissionMode: "auto", model: "m2", effort: "low" }),
    );
    sessions.push(clampedSession);
    expect(
      fxClamp
        .inbound()
        .filter((f) => f.method === "session/set_config_option")
        .map((f) => f.params),
    ).toEqual([{ sessionId: "sess-1", configId: "model", value: "m2" }]);

    // 3. OpenCode-style Magpie suffix matching + graceful degradation when target model has NO thought_level option
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-magpie-match-"));
    try {
      const logPath = join(dir, "rpc.jsonl");
      const serverPath = join(dir, "magpie-acp.mjs");
      writeFileSync(
        serverPath,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let currentModel = "magpie/anthropic/claude-sonnet-4-6";
let currentEffort = "medium";
const options = () => {
  const opts = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "magpie/anthropic/claude-sonnet-4-6", name: "Sonnet 4.6" },
        { value: "magpie/codex/gpt-6.1-terra", name: "GPT-6.1 Terra" },
        { value: "magpie/plain/no-thinking-model", name: "No Thinking" },
      ],
    },
  ];
  if (currentModel !== "magpie/plain/no-thinking-model") {
    opts.push({
      id: "thought_level",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    });
  }
  return opts;
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "oc-m1", configOptions: options() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = String(msg.params.value);
    if (msg.params?.configId === "thought_level") currentEffort = String(msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: options() } });
  }
});
`,
        { mode: 0o755 },
      );

      const adapter = createAcpAdapter(opencodeConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("opencode")]: serverPath },
      });
      // Bare "gpt-6.1-terra" + "low" resolves to "magpie/codex/gpt-6.1-terra" and clamps "low" -> "medium"
      const session = await adapter.start(
        startOptions(dir, { permissionMode: "auto", model: "gpt-6.1-terra", effort: "low" }),
      );
      sessions.push(session);

      // Switch via "codex/gpt-6.1-terra" with "xhigh" -> resolves & clamps to "high"
      expect(
        await session.configureModel?.(
          { model: "codex/gpt-6.1-terra", effort: "xhigh" },
          { model: "gpt-6.1-terra", effort: "low" },
        ),
      ).toBe(true);

      // Switch to non-thinking model while still carrying inherited effort: "low" -> MUST NOT throw unsupported!
      expect(
        await session.configureModel?.(
          { model: "no-thinking-model", effort: "low" },
          { model: "codex/gpt-6.1-terra", effort: "xhigh" },
        ),
      ).toBe(true);

      const writes = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => r.params);
      expect(writes).toEqual([
        { sessionId: "oc-m1", configId: "model", value: "magpie/codex/gpt-6.1-terra" },
        { sessionId: "oc-m1", configId: "thought_level", value: "high" },
        { sessionId: "oc-m1", configId: "model", value: "magpie/plain/no-thinking-model" },
      ]);
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suppresses premature intermediate config_option_update effort resets pushed during open() and configureModel()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-acp-startup-effort-"));
    try {
      const serverPath = join(dir, "grok-intermediate-effort-acp.mjs");
      writeFileSync(
        serverPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let currentModel = "magpie/default/m0";
let currentEffort = "medium";
const options = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "magpie/default/m0", name: "Default M0" },
      { value: "magpie/codex/gpt-6.1-terra", name: "GPT 6.1 Terra" },
      { value: "magpie/codex/gpt-6.1-pro", name: "GPT 6.1 Pro" },
    ],
  },
  {
    id: "thought_level",
    name: "Reasoning Effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-s1", configOptions: options() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      currentModel = String(msg.params.value);
      // Mimic Grok ACP: changing model resets effort to "high" and pushes an immediate config_option_update
      currentEffort = "high";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "grok-s1", update: { sessionUpdate: "config_option_update", configOptions: options() } },
      });
    } else if (msg.params?.configId === "thought_level") {
      currentEffort = String(msg.params.value);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: options() } });
  } else if (msg.method === "session/prompt") {
    // Post-startup live model change during a turn MUST still emit session.model
    currentEffort = "medium";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "grok-s1", update: { sessionUpdate: "config_option_update", configOptions: options() } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );

      const grokConfig = requireAcpAgent("grok");
      const adapter = createAcpAdapter(grokConfig, {
        env: { PATH: process.env.PATH, [binaryOverrideVar("grok")]: serverPath },
      });
      const session = await adapter.start(
        startOptions(dir, { permissionMode: "auto", model: "magpie/codex/gpt-6.1-terra", effort: "low" }),
      );
      sessions.push(session);
      const events = new EventLog(session);

      // Live configureModel with another model + effort=low must also suppress the intermediate effort=high reset
      expect(
        await session.configureModel?.(
          { model: "magpie/codex/gpt-6.1-pro", effort: "low" },
          { model: "magpie/codex/gpt-6.1-terra", effort: "low" },
        ),
      ).toBe(true);
      expect(events.of("session.model")).toEqual([]);

      // During a real prompt turn, an asynchronous server-pushed config_option_update still emits normally
      await session.send(text("check live update"));
      await events.waitFor("turn.done");
      expect(events.of("session.model")).toEqual([
        { type: "session.model", model: "magpie/codex/gpt-6.1-pro", effort: "medium" },
      ]);
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps Goose read-only to chat mode when advertised and auto-denies edit/delete permissions in read-only ACP sessions", async () => {
    const goose = requireAcpAgent("goose");
    const gooseModesWithChat = JSON.stringify({
      currentModeId: "approve",
      availableModes: [
        { id: "chat", name: "Chat" },
        { id: "approve", name: "Approve" },
        { id: "smart_approve", name: "Smart Approve" },
        { id: "auto", name: "Auto" },
      ],
    });
    const fx = fixtureEnv("goose", "fake-acp.mjs", {
      FAKE_ACP_MODES_JSON: gooseModesWithChat,
      FAKE_ACP_PERMISSION_KIND: "edit",
    });
    const session = await createAcpAdapter(goose, { env: fx.env }).start(
      startOptions(fx.dir, { permissionMode: "read-only" }),
    );
    sessions.push(session);
    expect(
      fx.inbound().some((m) => m.method === "session/set_mode" && (m.params as { modeId?: string })?.modeId === "chat"),
    ).toBe(true);

    // Send a turn that requests an edit permission -> AcpSession auto-rejects cleanly without surfacing a permission_request popup!
    const events = new EventLog(session);
    await session.send(text("try editing in read-only"));
    await events.waitFor("turn.done");
    expect(events.of("permission.requested")).toEqual([]);
  });
});
