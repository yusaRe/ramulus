import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { ComputerRoutes, type ComputerSession, ComputerSettings, type ComputerTarget } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { attachServerUpgrade, createApp } from "../server.ts";
import { type ComputerActor, ComputerCoordinator } from "./coordinator.ts";
import type { PersistentIpcClient } from "./ipc-client.ts";
import { LiveControlSampler, visibleLiveControls } from "./live-context.ts";
import { ComputerLiveCredentialsStore, maskSecretKey } from "./live-credentials.ts";
import type {
  LiveRealtimeAdapterFactory,
  LiveRealtimeAudioChunk,
  LiveRealtimeInterruptReason,
  LiveRealtimeOutputEvent,
  LiveRealtimeProviderKind,
  LiveRealtimeSession,
  LiveRealtimeSessionConfig,
  LiveRealtimeToolResultInput,
  LiveRealtimeVideoFrame,
} from "./live-runner.ts";
import { createDefaultLiveRealtimeAdapter, geminiLiveTurnCoverage, openAiLivePolicy } from "./live-runner.ts";
import { LiveTimingWindow } from "./telemetry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const SAMPLE_TARGET: ComputerTarget = {
  id: "display:1",
  kind: "display",
  label: "Primary Display",
  detail: "1920x1080",
  appName: null,
  pid: null,
  windowId: null,
  displayId: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  pixelScale: 2,
  spaceId: null,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 4,
};

const HUMAN_ACTOR: ComputerActor = { kind: "local-operator", actorId: "operator-1" };

interface MockRealtimeHandle {
  readonly config: LiveRealtimeSessionConfig;
  readonly session: LiveRealtimeSession;
  readonly frames: LiveRealtimeVideoFrame[];
  readonly audioChunks: LiveRealtimeAudioChunk[];
  readonly toolResults: LiveRealtimeToolResultInput[];
  readonly interrupts: LiveRealtimeInterruptReason[];
  readonly closedReasons: string[];
  emit(ev: LiveRealtimeOutputEvent): void;
}

function createMockRealtimeSession(config: LiveRealtimeSessionConfig): MockRealtimeHandle {
  const listeners = new Set<(ev: LiveRealtimeOutputEvent) => void>();
  const frames: LiveRealtimeVideoFrame[] = [];
  const audioChunks: LiveRealtimeAudioChunk[] = [];
  const toolResults: LiveRealtimeToolResultInput[] = [];
  const interrupts: LiveRealtimeInterruptReason[] = [];
  const closedReasons: string[] = [];
  let state: LiveRealtimeSession["state"] = "open";

  const emit = (ev: LiveRealtimeOutputEvent) => {
    for (const fn of [...listeners]) fn(ev);
  };

  const session: LiveRealtimeSession = {
    provider: config.provider,
    model: config.model,
    get state() {
      return state;
    },
    async sendVideoFrame(frame) {
      frames.push(frame);
    },
    async sendAudioChunk(chunk) {
      audioChunks.push(chunk);
    },
    async sendText() {},
    async sendToolResult(result) {
      toolResults.push(result);
    },
    async interrupt(reason) {
      interrupts.push(reason);
      emit({ type: "interrupted", reason, source: "client" });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close(reason = "close") {
      if (state === "closed") return;
      state = "closed";
      closedReasons.push(reason);
      emit({ type: "closed", code: 1000, reason });
      listeners.clear();
    },
  };

  return { config, session, frames, audioChunks, toolResults, interrupts, closedReasons, emit };
}

class FakeIpcClient extends EventEmitter {
  target = SAMPLE_TARGET;
  async agentTool(
    _input: { name: string; session: string; args: Record<string, unknown> },
    _signal?: AbortSignal,
  ): Promise<unknown> {
    return { structuredContent: { pid: this.target.pid, window_id: this.target.windowId, elements: [] } };
  }
  connected = true;
  frameSeq = 100;
  advanceFrameEachCall = true;
  readonly rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  notify(method: string, params: Record<string, unknown> = {}) {
    this.rpcCalls.push({ method, params });
  }
  readonly overlayUpserts: unknown[] = [];
  readonly overlayClears: unknown[] = [];

  isConnected() {
    return this.connected;
  }
  helloInfo() {
    return { version: "2.0.0", encoders: ["h264"], capabilities: { liveAnnotations: true, aiVisionTap: true } };
  }
  async connect() {
    this.connected = true;
    return true;
  }
  async close() {
    this.connected = false;
  }
  async listTargets() {
    return { targets: [this.target], geometryEpoch: this.target.geometryEpoch };
  }
  async subscribeTargets() {
    return { targets: [this.target], geometryEpoch: this.target.geometryEpoch };
  }
  async configure() {
    return { ok: true };
  }
  async privacyBlackoutSync() {
    return { ok: true };
  }
  async permissionsStatus() {
    return { accessibility: true, screen_recording: true };
  }
  async overlayAnnotationsUpsert(params: Record<string, unknown>) {
    this.overlayUpserts.push(params);
    return { ok: true };
  }
  async overlayAnnotationsClear(params: Record<string, unknown>) {
    this.overlayClears.push(params);
    return { ok: true };
  }
  async aiVisionFrame(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "ai.vision.frame", params });
    if (this.advanceFrameEachCall) this.frameSeq += 1;
    return {
      frameBase64: Buffer.from(`masked-jpeg-${this.frameSeq}`).toString("base64"),
      mimeType: "image/jpeg",
      width: 1024,
      height: 576,
      anchor: {
        frameSeq: this.frameSeq,
        captureTsUs: Date.now() * 1000,
        geometryEpoch: SAMPLE_TARGET.geometryEpoch,
        displayId: 1,
        cursorNx: 0.5,
        cursorNy: 0.5,
      },
    };
  }
  async inputPointer(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.pointer", params });
    return { effect: "confirmed" };
  }
  async cursorHitTest() {
    return { role: "AXButton", isPassword: false, label: "Preview" };
  }
  async inputKey(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.key", params });
    return { effect: "confirmed" };
  }
  async inputText(params: Record<string, unknown>) {
    this.rpcCalls.push({ method: "input.text", params });
    return { effect: "confirmed" };
  }
  async agentToolCall(name: string, args: Record<string, unknown>) {
    this.rpcCalls.push({ method: `tool.${name}`, params: args });
    return { structuredContent: { ok: true }, content: [{ type: "text", text: "ok" }] };
  }
  async closeStream() {
    return { ok: true };
  }
}

function createFakeRepo(settingsOverrides?: Partial<ComputerSettings["live"]>) {
  const sessions = new Map<string, ComputerSession>();
  const audits: unknown[] = [];
  const listeners = new Set<(ev: unknown) => void>();
  let settings: ComputerSettings = ComputerSettings.parse({
    live: { enabled: true, defaultSubMode: "guide", aiVisionMaxFps: 15, ...settingsOverrides },
  });
  const emit = (ev: unknown) => {
    for (const fn of listeners) fn(ev);
  };
  return {
    sessions,
    audits,
    repo: {
      subscribe: (fn: (ev: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      computerSettings: () => settings,
      saveComputerSettings: (next: ComputerSettings) => {
        settings = next;
        emit({ type: "computer.settings.upserted", settings: next });
      },
      computerSessions: () => [...sessions.values()],
      computerSession: (id: string) => sessions.get(id),
      saveComputerSession: (s: ComputerSession) => {
        sessions.set(s.id, s);
        emit({ type: "computer.session.upserted", session: s });
      },
      deleteComputerSession: (id: string) => {
        sessions.delete(id);
        emit({ type: "computer.session.removed", sessionId: id });
      },
      saveComputerAuditEvent: (ev: unknown) => {
        audits.push(ev);
      },
      computerAuditEvents: () => audits,
      computerHandoffRequested: vi.fn(),
      write: <T>(fn: () => T) => fn(),
    },
  };
}

describe("ComputerLiveCredentialsStore", () => {
  it("enforces priority vault (0o600) > env_file > env, masks all secrets, supports clearing, and degrades cleanly to standard_agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-creds-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const envFilePath = join(dir, "live.env");
    writeFileSync(
      envFilePath,
      [
        "# private test env",
        'OPENAI_API_KEY="sk-envfile-primary-key-1111"',
        "OPENAI_API_KEY_FALLBACK=sk-envfile-fallback-key-2222",
        "OPENAI_BASE_URL=https://relay.example.test/v1",
        "GEMINI_API_KEY=AIzaSyEnvFileGeminiSecret3333",
        "OPEN_VLM_ENDPOINT_URL=ws://127.0.0.1:9001/v1/realtime",
      ].join("\n"),
      "utf8",
    );

    // 1. Zero keys -> auto degrades to standard_agent
    const emptyStore = new ComputerLiveCredentialsStore({ dataDir: dir, env: {}, envFilePath: null });
    const emptyStatus = emptyStore.getStatus();
    expect(emptyStatus.standardFallbackReady).toBe(true);
    expect(emptyStatus.openai.configured).toBe(false);
    expect(emptyStatus.openai.source).toBe("none");
    expect(emptyStore.resolveProviderCredentials("auto")).toMatchObject({
      requestedProvider: "auto",
      effectiveProvider: "standard_agent",
      degradedReason: "no_realtime_api_key_using_standard_mode",
      slots: [],
    });
    expect(emptyStore.resolveProviderCredentials("standard_agent")).toMatchObject({
      effectiveProvider: "standard_agent",
      degradedReason: null,
    });
    expect(emptyStore.resolveProviderCredentials("openai_realtime")).toMatchObject({
      effectiveProvider: "standard_agent",
      degradedReason: "openai_realtime_api_key_missing_using_standard_mode",
    });

    // 2. Process env only
    const envOnlyStore = new ComputerLiveCredentialsStore({
      dataDir: dir,
      env: { OPENAI_API_KEY: "sk-proc-env-key-9999" },
      envFilePath: null,
    });
    expect(envOnlyStore.getStatus().openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…9999",
      source: "env",
    });

    // 3. Env file overrides process env
    const envFileStore = new ComputerLiveCredentialsStore({
      dataDir: dir,
      env: {
        RAMULUS_COMPUTER_LIVE_ENV_FILE: envFilePath,
        OPENAI_API_KEY: "sk-proc-env-key-9999",
      },
    });
    const envFileStatus = envFileStore.getStatus();
    expect(envFileStatus.openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…1111",
      fallbackConfigured: true,
      fallbackMasked: "sk-…2222",
      baseUrl: "https://relay.example.test/v1",
      source: "env_file",
    });
    expect(envFileStatus.gemini).toMatchObject({
      configured: true,
      primaryMasked: "AIz…3333",
      source: "env_file",
    });
    expect(envFileStatus.openVlm).toMatchObject({
      configured: true,
      endpointUrl: "ws://127.0.0.1:9001/v1/realtime",
    });
    expect(JSON.stringify(envFileStatus)).not.toContain("envfile-primary");
    expect(JSON.stringify(envFileStatus)).not.toContain("AIzaSyEnvFile");

    // 4. Vault update overrides env_file & writes atomically with 0o600
    const updated = envFileStore.update({
      preferredProvider: "auto",
      openaiPrimaryKey: "sk-vault-secret-key-abcd",
      openaiFallbackKey: "short9",
    });
    expect(updated.openai).toMatchObject({
      configured: true,
      primaryMasked: "sk-…abcd",
      fallbackConfigured: true,
      fallbackMasked: "****",
      source: "vault",
    });
    expect(maskSecretKey("short9")).toBe("****");
    expect(maskSecretKey("sk-1234567890abcd")).toBe("sk-…abcd");
    expect(envFileStore.filePath).toBeTruthy();
    if (process.platform !== "win32") {
      const mode = statSync(envFileStore.filePath!).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const rawOnDisk = readFileSync(envFileStore.filePath!, "utf8");
    expect(rawOnDisk).toContain("sk-vault-secret-key-abcd");

    // 5. Clearing keys with null / "" reverts to env_file (or unconfigured when no env_file)
    const cleared = envFileStore.update({ openaiPrimaryKey: null, openaiFallbackKey: "" });
    expect(cleared.openai.primaryMasked).toBe("sk-…1111");
    expect(cleared.openai.source).toBe("env_file");
  });
});

describe("Live provider wire protocol on loopback", () => {
  it("requests video between utterances only for known Gemini 2.5 models on the native endpoint", () => {
    const config = { provider: "gemini_live", model: "gemini-2.5-flash-native-audio" } as const;
    const coverage = { turnCoverage: "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO" };
    expect(geminiLiveTurnCoverage(config)).toEqual(coverage);
    expect(
      geminiLiveTurnCoverage({ ...config, model: "models/gemini-2.5-flash-native-audio-preview-12-2025" }),
    ).toEqual(coverage);
    expect(geminiLiveTurnCoverage({ ...config, endpointUrl: "wss://example.test/live" })).toBeUndefined();
    expect(geminiLiveTurnCoverage({ ...config, model: "gemini-live-1" })).toBeUndefined();
    expect(geminiLiveTurnCoverage({ ...config, vadEnabled: false })).toBeUndefined();
  });
  it("selects semantic endpoints for known OpenAI sessions without changing proxies or manual turns", () => {
    const config = { provider: "openai_realtime", model: "gpt-realtime" } as const;
    expect(openAiLivePolicy(config)).toEqual({
      turnDetection: { type: "semantic_vad", eagerness: "auto" },
      truncation: { type: "retention_ratio", retention_ratio: 0.8 },
    });
    expect(openAiLivePolicy({ ...config, vadEnabled: false }).turnDetection).toBeNull();
    for (const endpointUrl of ["wss://example.com/v1/realtime", "wss://api.openai.com/v1/realtime?model=custom"]) {
      expect(openAiLivePolicy({ ...config, endpointUrl })).toEqual({
        turnDetection: { type: "server_vad" },
        truncation: undefined,
      });
    }
  });
  it("keeps only the 64 most recent measured timings and does not fill absent stages with zeros", () => {
    const window = new LiveTimingWindow();
    expect(window.record("tool", NaN)).toEqual({});
    for (let i = 0; i <= 99; i++) window.record("capture", i);
    expect(window.record("feedback", 0)).toEqual({
      capture: { samples: 64, p50Ms: 67, p95Ms: 96 },
      feedback: { samples: 1, p50Ms: 0, p95Ms: 0 },
    });
  });
  async function receiver(kind: LiveRealtimeProviderKind) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => {
      for (const peer of server.clients) peer.terminate();
      server.close();
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const received: Record<string, unknown>[] = [];
    const socket = deferred<WebSocket>();
    server.on("connection", (ws) => {
      ws.on("message", (raw) => received.push(JSON.parse(raw.toString())));
      socket.resolve(ws);
    });
    const signal = new AbortController();
    const endpointUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/test`;
    let ready = false;
    const connecting = createDefaultLiveRealtimeAdapter(kind)
      .connect({ provider: kind, model: "test-model", endpointUrl, signal: signal.signal })
      .then((client) => {
        ready = true;
        return client;
      });
    const peer = await socket.promise;
    await vi.waitFor(() => expect(received).toHaveLength(1));
    return {
      peer,
      received,
      connecting,
      signal,
      ready: () => ready,
      send: (msg: unknown) => peer.send(JSON.stringify(msg)),
    };
  }
  it("waits for the acknowledged OpenAI configuration, streams 24 kHz mono and ignores retired response IDs", async () => {
    const { send, connecting, received, ready } = await receiver("openai_realtime");
    expect(received[0]).toMatchObject({
      type: "session.update",
      session: {
        audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: { type: "server_vad" } } },
      },
    });
    expect(received[0]?.session).not.toHaveProperty("truncation");
    send({ type: "session.created", session: { id: "provider-session" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ready()).toBe(false);
    send({ type: "session.updated", session: { id: "provider-session" } });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const samples = Int16Array.from({ length: 320 }, (_, i) => i * 30);
    for (const part of [samples.subarray(0, 101), samples.subarray(101)]) {
      await client.sendAudioChunk({
        pcm16Base64: Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString("base64"),
        channels: 1,
        sampleRateHz: 16000,
      });
    }
    await expect(client.sendAudioChunk({ opusBase64: "AQID", sampleRateHz: 48000, channels: 1 })).rejects.toThrow();
    await client.sendText("Check the chart");
    await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ type: "response.create" }));
    const pcm = Buffer.concat(
      received.filter((p) => p.type === "input_audio_buffer.append").map((p) => Buffer.from(String(p.audio), "base64")),
    );
    expect(pcm.byteLength).toBe(480 * 2);
    expect(pcm.readInt16LE(152 * 2) - pcm.readInt16LE(151 * 2)).toBe(20);
    send({ type: "response.created", response: { id: "old" } });
    send({ type: "response.output_audio.delta", response_id: "old", delta: "AAA=" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "audio_delta")).toBe(true));
    await client.interrupt("barge_in");
    send({ type: "response.output_audio.delta", response_id: "old", delta: "AgA=" });
    send({
      type: "response.function_call_arguments.done",
      response_id: "old",
      call_id: "late",
      name: "computer_act",
      arguments: "{}",
    });
    send({ type: "response.done", response: { id: "old", status: "cancelled" } });
    send({ type: "response.created", response: { id: "new" } });
    send({ type: "response.output_audio_transcript.delta", response_id: "new", delta: "Corrected" });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "transcript_delta", delta: "Corrected" }));
    expect(events.filter((e) => e.type === "audio_delta")).toHaveLength(1);
    expect(events.some((e) => e.type === "action")).toBe(false);
    expect(received.some((msg) => msg.type === "input_audio_buffer.clear")).toBe(false);
    await client.sendToolResult({ toolName: "computer_annotate", callId: "new-call", output: { ok: true } });
    await vi.waitFor(() =>
      expect(received.at(-2)).toMatchObject({ item: { type: "function_call_output", call_id: "new-call" } }),
    );
    await client.close();
  });

  it("writes the OpenAI receipt immediately but lets an eligible view precede the next response", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    const ready = deferred<boolean>();
    const result = { toolName: "computer_act", callId: "step", output: { status: "confirmed" } };
    const delivery = client.sendToolResult({ ...result, beforeContinue: () => ready.promise });
    await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ item: { type: "function_call_output" } }));
    await client.sendVideoFrame({ dataBase64: "AQID", mimeType: "image/jpeg", width: 1, height: 1 });
    ready.resolve(true);
    await delivery;
    await client.sendToolResult({ ...result, callId: "retired", beforeContinue: async () => false });
    await client.sendAudioChunk({ sampleRateHz: 16000, channels: 1, pcm16Base64: "AAA=" });
    await vi.waitFor(() => expect(received.at(-1)?.type).toBe("input_audio_buffer.append"));
    expect(received.slice(1)).toMatchObject([
      { item: { type: "function_call_output", call_id: "step" } },
      { item: { type: "message", content: [{ type: "input_image" }] } },
      { type: "response.create" },
      { item: { type: "function_call_output", call_id: "retired" } },
      { type: "input_audio_buffer.append" },
    ]);
    await client.close();
  });

  it.each(["early", "late", "cancel"])("continues a group of OpenAI tool receipts only once (%s)", async (when) => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    const ready: string[] = [];
    client.onEvent((event) => {
      if (event.type === "action" && event.phase === "ready") ready.push(event.callId);
    });
    const name = "computer_annotate";
    const call = (id: string) =>
      send({ type: "response.function_call_arguments.done", response_id: "one", call_id: id, name, arguments: "{}" });
    const result = (id: string) => client.sendToolResult({ callId: id, toolName: name, output: { ok: true } });
    const done = () => send({ type: "response.done", response: { id: "one", status: "completed" } });
    send({ type: "response.created", response: { id: "one" } });
    call("first");
    await vi.waitFor(() => expect(ready).toEqual(["first"]));
    await result("first");
    call("second");
    if (when === "early") done();
    await vi.waitFor(() => expect(ready).toHaveLength(2));
    await result("second");
    if (when === "cancel") await client.interrupt("barge_in");
    if (when !== "early") done();
    send({ type: "response.created", response: { id: "next" } });
    const seen = deferred<void>();
    client.onEvent((event) => {
      if (event.type === "transcript_delta") seen.resolve();
    });
    send({ type: "response.output_text.delta", response_id: "next", delta: "ok" });
    await seen.promise;
    await client.sendAudioChunk({ sampleRateHz: 16000, channels: 1, pcm16Base64: "AAA=" });
    await vi.waitFor(() => expect(received.at(-1)?.type).toBe("input_audio_buffer.append"));
    expect(received.slice(1, 3)).toMatchObject([{ item: { call_id: "first" } }, { item: { call_id: "second" } }]);
    expect(received.filter((e) => e.type === "response.create")).toHaveLength(when === "cancel" ? 0 : 1);
    await client.close();
  });

  it.each(["openai_realtime", "gemini_live", "open_vlm"] as const)(
    "keeps %s observations passive and associated with the image",
    async (kind) => {
      const { send, connecting, received } = await receiver(kind);
      send(
        kind === "gemini_live"
          ? { setupComplete: {} }
          : { type: kind === "open_vlm" ? "session_ready" : "session.updated" },
      );
      const client = await connecting;
      const frame: LiveRealtimeVideoFrame = {
        dataBase64: "AQID",
        mimeType: "image/jpeg",
        width: 320,
        height: 200,
        anchor: { frameSeq: 42, geometryEpoch: 1, displayId: null, captureTsUs: 1000 },
        context: {
          surface: "window",
          mode: "act",
          view: "changed",
          controls: { ageMs: 2, items: [{ role: "button", name: "Next", center: [0.5, 0.6] }] },
        },
      };
      await client.sendVideoFrame(frame);
      await client.sendAudioChunk({ sampleRateHz: 16000, channels: 1, pcm16Base64: "AAA=" });
      await vi.waitFor(() => expect(received).toHaveLength(3));
      if (kind === "openai_realtime") {
        const item = received[1]!.item as { content: { text: string }[] };
        expect(JSON.parse(item.content[1]!.text)).toMatchObject({ frameAnchor: frame.anchor, context: frame.context });
      } else if (kind === "open_vlm") {
        expect(received[1]).toMatchObject({ type: "video_frame", anchor: frame.anchor, context: frame.context });
        expect(client.sendViewUpdate?.({ forFrameSeq: 42, geometryEpoch: 1, cursor: [0.5, 0.2] })).toBe(false);
      } else {
        expect(received[1]).toEqual({ realtimeInput: { video: { mimeType: "image/jpeg", data: "AQID" } } });
        expect(client.sendViewUpdate?.({ forFrameSeq: 42, geometryEpoch: 1, cursor: [0.5, 0.2] })).toBe(true);
        await client.sendText("Explain");
        await client.sendToolResult({ toolName: "computer_annotate", callId: "guide", output: { ok: true } });
        await vi.waitFor(() => expect(received).toHaveLength(5));
        expect(JSON.stringify(received[3])).toContain("recentView");
        expect(JSON.stringify(received[3])).toContain("viewUpdate");
        expect(received[4]).toMatchObject({
          toolResponse: {
            functionResponses: [
              {
                response: {
                  recentView: {
                    frameAnchor: frame.anchor,
                    context: frame.context,
                    viewUpdate: { forFrameSeq: 42, cursor: [0.5, 0.2] },
                  },
                },
              },
            ],
          },
        });
        await client.interrupt("barge_in");
        expect(client.sendViewUpdate?.({ forFrameSeq: 42, geometryEpoch: 1, cursor: [0.2, 0.2] })).toBe(false);
        await client.sendText("Correct");
        await vi.waitFor(() => expect(received).toHaveLength(6));
        expect(JSON.stringify(received[5])).not.toContain("recentView");
      }
      await client.close();
    },
  );

  it("sends passive OpenAI control updates without starting inference or evicting the image", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    const image = {
      dataBase64: "AQID",
      mimeType: "image/jpeg" as const,
      width: 100,
      height: 100,
      anchor: { frameSeq: 42, geometryEpoch: 1, captureTsUs: 1000, displayId: null },
    };
    await client.sendVideoFrame(image);
    const update = {
      forFrameSeq: 42,
      geometryEpoch: 1,
      controls: { ageMs: 15, items: [{ role: "button", name: "Next", center: [0.4, 0.5] as [number, number] }] },
    };
    expect(client.sendViewUpdate?.(update)).toBe(true);
    client.markSpeechStart?.();
    expect(client.sendViewUpdate?.({ ...update, cursor: [0.5, 0.1] })).toBe(true);
    await vi.waitFor(() => expect(received).toHaveLength(4));
    const items = received.slice(1).map((e) => e.item as { id: string; content: { type: string; text?: string }[] });
    expect(items[1]?.content).toEqual([{ type: "input_text", text: JSON.stringify({ viewUpdate: update }) }]);
    for (const i of [0, 2, 1])
      send({ type: "conversation.item.done", item: { id: items[i]!.id, role: "user", type: "message" } });
    await vi.waitFor(() =>
      expect(received.at(-1)).toMatchObject({ type: "conversation.item.delete", item_id: items[1]!.id }),
    );
    expect(received).toHaveLength(5);
    expect(received.some((m) => m.type === "response.create")).toBe(false);
    await client.close();
  });

  it("prunes only acknowledged screen items in send order, keeping speech, progress and the latest views", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const image = () => client.sendVideoFrame({ dataBase64: "AQID", mimeType: "image/jpeg", width: 1, height: 1 });
    const images = () =>
      received.flatMap(({ item }) => {
        const sent = item as { id?: string } | undefined;
        return sent?.id ? [sent.id] : [];
      });
    const deletes = () => received.filter((e) => e.type === "conversation.item.delete");
    const ack = (id: string) => {
      for (const type of ["conversation.item.added", "conversation.item.done"])
        send({ type, item: { type: "message", role: "user", id } });
    };
    await image();
    client.markSpeechStart?.();
    await image();
    send({ type: "input_audio_buffer.speech_started" });
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("interrupted"));
    await client.sendToolResult({ toolName: "computer_act", callId: "step", output: { status: "sent" } });
    for (let i = 0; i < 6; i++) await image();
    await vi.waitFor(() => expect(images()).toHaveLength(8));
    const ids = images();
    expect(new Set(ids).size).toBe(8);
    ack("other-user-or-audio");
    for (const i of [0, 2, 3, 5, 4, 7, 6]) ack(ids[i]!);
    await vi.waitFor(() => expect(deletes().map((e) => e.item_id)).toEqual([ids[3], ids[4]]));
    send({ type: "conversation.item.deleted", item_id: ids[3] });
    send({ type: "error", error: { code: "item_not_found", event_id: deletes()[1]!.event_id } });
    send({ type: "error", error: { code: "item_not_found", event_id: "unrelated" } });
    // A late acknowledgement must not push a more recent image out.
    ack(ids[1]!);
    await vi.waitFor(() => expect(deletes()[2]?.item_id).toBe(ids[1]));
    await client.sendText("Use the other side");
    await image();
    await vi.waitFor(() => expect(images()).toHaveLength(9));
    ack(images()[8]!);
    await vi.waitFor(() => expect(deletes().map((e) => e.item_id)).toEqual([ids[3], ids[4], ids[1], ids[0], ids[5]]));
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
    send({ type: "error", error: { code: "unsupported_event", event_id: deletes()[3]!.event_id } });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "error", code: "unsupported_event" }));
    await image();
    await vi.waitFor(() => expect(images()).toHaveLength(10));
    ack(images()[9]!);
    send({ type: "response.created", response: { id: "still-active" } });
    await vi.waitFor(() => expect(client.responseActive).toBe(true));
    expect(deletes()).toHaveLength(5);
    await client.close();
  });

  it("keeps streaming audio and images when a compatibility server never echoes their IDs", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    for (let i = 0; i < 40; i++) {
      await client.sendVideoFrame({ dataBase64: "AQID", mimeType: "image/jpeg", width: 1, height: 1 });
      await client.sendAudioChunk({ pcm16Base64: "AAA=", channels: 1, sampleRateHz: 16000 });
    }
    await vi.waitFor(() => expect(received).toHaveLength(81));
    expect(received.filter((event) => event.type === "input_audio_buffer.append")).toHaveLength(40);
    expect(received.some((event) => event.type === "conversation.item.delete")).toBe(false);
    await client.close();
  });

  it("carries only a fresh token across OpenAI create, deltas and completion", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated", session: { id: "test-session" } });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const requestId = "f0b8cf38-c38a-4fba-9eeb-c068ce329954";
    await client.sendText("Inspect the report", { requestId });
    await vi.waitFor(() =>
      expect(received.at(-1)).toEqual({
        type: "response.create",
        response: { metadata: { ramulus_request: requestId } },
      }),
    );
    const response = { id: "r1", metadata: { ramulus_request: requestId } };
    send({ type: "response.created", response });
    send({ type: "response.output_text.delta", response_id: "r1", delta: "one" });
    send({ type: "response.done", response: { id: "r1", status: "completed" } });
    send({ type: "response.done", response });
    send({ type: "response.output_text.delta", response_id: "r1", delta: "late" });
    send({ type: "response.output_text.delta", response_id: "r2", delta: "two" });
    send({ type: "response.done", response: { ...response, id: "r2" } });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "turn_complete", responseId: "r2" }));
    expect(events).toMatchObject([
      { type: "transcript_delta", responseId: "r1", requestId, delta: "one" },
      { type: "turn_complete", responseId: "r1", requestId },
      { type: "transcript_delta", responseId: "r2", delta: "two" },
      { type: "turn_complete", responseId: "r2", requestId },
    ]);
    await client.close();
  });

  it("retires a response before its first output while continuing the same audio stream", async () => {
    const { send, connecting, received } = await receiver("openai_realtime");
    send({ type: "session.updated" });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    const audio = () => client.sendAudioChunk({ pcm16Base64: "AQACAA==", sampleRateHz: 16000, channels: 1 });
    const image = (dataBase64: string) =>
      client.sendVideoFrame({ dataBase64, mimeType: "image/jpeg", width: 1, height: 1 });
    await image("AQID");
    send({ type: "response.created", response: { id: "thinking" } });
    await vi.waitFor(() => expect(client.responseActive).toBe(true));
    expect(events).toHaveLength(0);
    await audio();
    await client.interrupt("barge_in");
    expect(client.responseActive).toBe(false);
    await image("BAUG");
    await audio();
    send({
      type: "response.function_call_arguments.done",
      response_id: "thinking",
      call_id: "stale",
      name: "computer_act",
      arguments: "{}",
    });
    send({ type: "response.created", response: { id: "correction" } });
    send({ type: "response.done", response: { id: "thinking", status: "cancelled" } });
    send({ type: "response.output_text.delta", response_id: "correction", delta: "Updated" });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "transcript_delta", delta: "Updated" }));
    expect(client.responseActive).toBe(true);
    expect(events.some((e) => e.type === "action")).toBe(false);
    await vi.waitFor(() => expect(received).toHaveLength(6));
    expect(received.slice(1)).toMatchObject([
      {
        type: "conversation.item.create",
        item: { content: [{ type: "input_image", image_url: "data:image/jpeg;base64,AQID" }] },
      },
      { type: "input_audio_buffer.append" },
      { type: "response.cancel" },
      {
        type: "conversation.item.create",
        item: { content: [{ type: "input_image", image_url: "data:image/jpeg;base64,BAUG" }] },
      },
      { type: "input_audio_buffer.append" },
    ]);
    send({ type: "response.done", response: { id: "correction", status: "completed" } });
    await vi.waitFor(() => expect(client.responseActive).toBe(false));
    await client.close();
  });

  it("keeps Gemini control and cursor updates together without a text turn, stale hints or cross-frame reuse", async () => {
    const { send, connecting, received } = await receiver("gemini_live");
    send({ setupComplete: {} });
    const client = await connecting;
    const anchor = { frameSeq: 42, geometryEpoch: 5, captureTsUs: 1000, displayId: null };
    const frame: LiveRealtimeVideoFrame = {
      anchor,
      dataBase64: "AQID",
      mimeType: "image/jpeg",
      width: 100,
      height: 80,
      context: {
        surface: "window",
        mode: "guide",
        view: "initial",
        controls: { ageMs: 5, items: [{ role: "button", name: "Old", center: [0.5, 0.6] }] },
      },
    };
    const update = { forFrameSeq: 42, geometryEpoch: 5 };
    const controls = { ageMs: 8, items: [{ role: "button", name: "New", center: [0.3, 0.2] as [number, number] }] };
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    await client.sendVideoFrame(frame);
    expect(client.sendViewUpdate?.({ ...update, controls })).toBe(true);
    expect(client.sendViewUpdate?.({ ...update, forFrameSeq: 41, cursor: [0, 0] })).toBe(false);
    expect(client.sendViewUpdate?.({ ...update, geometryEpoch: 4, cursor: [0, 0] })).toBe(false);
    clock.mockReturnValue(1700);
    expect(client.sendViewUpdate?.({ ...update, cursor: [0.3, 0.4] })).toBe(true);
    await client.sendToolResult({ callId: "first", toolName: "computer_annotate", output: { ok: true } });
    clock.mockReturnValue(1750);
    await client.sendToolResult({ callId: "second", toolName: "computer_annotate", output: { ok: true } });
    clock.mockRestore();
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received[2]).toMatchObject({
      toolResponse: {
        functionResponses: [
          {
            response: {
              recentView: {
                frameAnchor: anchor,
                viewUpdate: { controls, cursor: [0.3, 0.4] },
              },
            },
          },
        ],
      },
    });
    expect(JSON.stringify(received[2])).not.toContain("Old");
    expect(frame.context?.controls?.items[0]?.name).toBe("Old");
    expect(JSON.stringify(received[3])).not.toContain("recentView");
    expect(received.some((item) => item.clientContent)).toBe(false);
    await client.close();
  });

  it("never reports a previous Gemini action as the observation of a new input when its view is late", async () => {
    const { send, connecting, received } = await receiver("gemini_live");
    send({ setupComplete: {} });
    const client = await connecting;
    const afterInput = { fromFrameSeq: 42, elapsedMs: 24, receipt: "confirmed" as const };
    await client.sendVideoFrame({
      dataBase64: "AQID",
      mimeType: "image/jpeg",
      width: 100,
      height: 80,
      anchor: { frameSeq: 42, geometryEpoch: 1, captureTsUs: 10, displayId: null },
      context: { mode: "act", surface: "window", view: "unchanged", afterInput },
    });
    const update = { forFrameSeq: 42, geometryEpoch: 1, unchangedAfterInput: afterInput };
    expect(client.sendViewUpdate?.(update)).toBe(true);
    const result = { toolName: "computer_act", output: { status: "confirmed" }, inputFrameSeq: 42 };
    await client.sendToolResult({ ...result, callId: "timeout", beforeContinue: async () => true });
    await client.sendToolResult({
      ...result,
      callId: "sample",
      beforeContinue: async () => client.sendViewUpdate!(update),
    });
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received[2]).toMatchObject({
      toolResponse: { functionResponses: [{ response: { observationPending: true, fromFrameSeq: 42 } }] },
    });
    expect(JSON.stringify(received[2])).not.toContain("recentView");
    expect(received[3]).toMatchObject({
      toolResponse: { functionResponses: [{ response: { recentView: { viewUpdate: update } } }] },
    });
    expect(JSON.stringify(received[3])).not.toContain("observationPending");
    await client.close();
  });

  it.each(["changed", "cancelled"] as const)(
    "keeps Gemini input cancellable while a post-action view is %s",
    async (mode) => {
      const { send, connecting, received } = await receiver("gemini_live");
      send({ setupComplete: {} });
      const client = await connecting;
      const events: LiveRealtimeOutputEvent[] = [];
      client.onEvent((e) => events.push(e));
      const callId = "step";
      send({ toolCall: { functionCalls: [{ id: callId, name: "computer_act", args: { kind: "click" } }] } });
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ phase: "ready" }));
      const gate = deferred<boolean>();
      const delivery = client.sendToolResult({
        callId,
        toolName: "computer_act",
        output: { status: "confirmed" },
        beforeContinue: () => gate.promise,
      });
      if (mode === "cancelled") {
        send({ toolCallCancellation: { ids: ["other", callId] } });
        await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ phase: "cancelled", callId }));
      }
      await client.sendVideoFrame({
        dataBase64: "AQID",
        mimeType: "image/jpeg",
        width: 100,
        height: 80,
        anchor: { frameSeq: 55, geometryEpoch: 2, captureTsUs: 5000, displayId: null },
        context: { surface: "window", mode: "act", view: "changed" },
      });
      gate.resolve(true);
      await delivery;
      await client.sendAudioChunk({ sampleRateHz: 16000, channels: 1, pcm16Base64: "AAA=" });
      await vi.waitFor(() => expect(received.at(-1)).toHaveProperty("realtimeInput.audio"));
      expect(received[1]).toHaveProperty("realtimeInput.video");
      expect(received.filter((m) => m.toolResponse)).toHaveLength(mode === "changed" ? 1 : 0);
      if (mode === "changed")
        expect(received[2]).toMatchObject({
          toolResponse: { functionResponses: [{ response: { recentView: { frameAnchor: { frameSeq: 55 } } } }] },
        });
      await client.close();
    },
  );

  it("waits for Gemini setup and keeps the image, mono PCM, captions and voice response in the negotiated format", async () => {
    const { send, connecting, received } = await receiver("gemini_live");
    expect(received[0]).toMatchObject({
      setup: {
        generationConfig: { responseModalities: ["AUDIO"] },
        outputAudioTranscription: {},
        inputAudioTranscription: {},
      },
    });
    send({ setupComplete: {} });
    const client = await connecting;
    const events: LiveRealtimeOutputEvent[] = [];
    client.onEvent((event) => events.push(event));
    await client.sendAudioChunk({ pcm16Base64: "AAA=", channels: 1, sampleRateHz: 16000 });
    await client.sendVideoFrame({ dataBase64: "AQID", mimeType: "image/jpeg", width: 1, height: 1 });
    await client.sendText("Explain");
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received[1]).toMatchObject({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAA=" } } });
    expect(received[2]).toMatchObject({ realtimeInput: { video: { mimeType: "image/jpeg", data: "AQID" } } });
    expect(received[3]).toMatchObject({ clientContent: { turnComplete: true } });
    send({
      serverContent: {
        outputTranscription: { text: "A chart" },
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAA=" } }] },
        turnComplete: true,
      },
    });
    await vi.waitFor(() =>
      expect(events.map((e) => e.type)).toEqual(["transcript_delta", "audio_delta", "turn_complete"]),
    );
    await client.close();
  });
  it("does not treat a socket connection as a working model and aborts pending setup", async () => {
    const { connecting, signal } = await receiver("open_vlm");
    signal.abort();
    await expect(connecting).rejects.toThrow(/cancelled/);
  });
});

describe("ComputerLiveRunnerManager & Coordinator Integration", () => {
  it("reports missing macOS screen access before capture or model startup and recovers after a fresh grant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-perms-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ipc = new FakeIpcClient();
    const check = vi
      .spyOn(ipc, "permissionsStatus")
      .mockResolvedValue({ accessibility: true, screen_recording: false });
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      platform: "darwin",
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());
    const session = await coordinator.openSession({ targetId: SAMPLE_TARGET.id, mode: "live" }, HUMAN_ACTOR);
    const denied = { status: 403, code: "computer_permissions_required", detail: { screenRecording: false } };
    await expect(coordinator.getAiVisionFrame(session.id, {}, HUMAN_ACTOR)).rejects.toMatchObject(denied);
    await expect(coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR)).rejects.toMatchObject(denied);
    expect(ipc.rpcCalls.some((c) => c.method === "ai.vision.frame")).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
    check.mockResolvedValue({ accessibility: true, screen_recording: true });
    await coordinator.status(undefined, { fresh: true });
    expect((await coordinator.getAiVisionFrame(session.id, {}, HUMAN_ACTOR)).anchor.displayId).toBe(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  function liveHarness(
    factory?: LiveRealtimeAdapterFactory,
    env: NodeJS.ProcessEnv = { OPEN_VLM_ENDPOINT_URL: "ws://fake.invalid" },
  ) {
    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const handles: MockRealtimeHandle[] = [];
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: null,
      platform: "darwin",
      liveCredentialsEnv: env,
      liveCredentialsEnvFilePath: null,
      liveAdapterFactory:
        factory ??
        ((kind) => ({
          kind,
          label: "Fixture",
          async connect(config) {
            const handle = createMockRealtimeSession(config);
            handles.push(handle);
            return handle.session;
          },
        })),
    });
    cleanups.push(() => coordinator.shutdown());
    const enable = (enabled: boolean) => {
      const current = coordinator.getSettings();
      coordinator.updateSettings({ ...current, live: { ...current.live, enabled } }, HUMAN_ACTOR);
    };
    const open = () =>
      coordinator.openSession({ targetId: ipc.target.id, mode: "live", liveSubMode: "guide" }, HUMAN_ACTOR);
    return { coordinator, ipc, handles, enable, open };
  }

  it.each(["cancel", "replace", "stop"])(
    "rejects an annotation receipt after %s without resurrecting its overlay state",
    async (operation) => {
      const { coordinator, ipc, open } = liveHarness();
      const { id } = await open();
      const start = () => coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
      await start();
      const gate = deferred<void>();
      vi.spyOn(ipc, "overlayAnnotationsUpsert").mockImplementationOnce(async () => {
        await gate.promise;
        return { ok: true };
      });
      const controller = new AbortController();
      const annotate = (key: string) =>
        coordinator.upsertAnnotations(
          id,
          {
            annotations: [{ id: key, kind: "circle", nx: 0.5, ny: 0.5 }],
          },
          HUMAN_ACTOR,
          controller.signal,
        );
      const pending = annotate("old");
      if (operation === "cancel") controller.abort();
      else if (operation === "replace") await start();
      else await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
      gate.resolve();
      await expect(pending).rejects.toBeDefined();
      expect((await coordinator.clearAnnotations(id, ["old"], HUMAN_ACTOR)).cleared).toBe(0);
    },
  );

  it("reports only measured frame stages, replaces old data, and keeps legacy drivers compatible", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const getFrame = () => coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
    const base = await ipc.aiVisionFrame({});
    const metrics = {
      source: "window_stream",
      sourceWidth: 1280,
      sourceHeight: 720,
      resolveUs: 1,
      lookupUs: 5,
      acquireUs: 0,
      workerWaitUs: 2,
      decodeUs: 0,
      maskUs: 4,
      resizeUs: 15,
      encodeUs: 130,
    };
    const pull = vi.spyOn(ipc, "aiVisionFrame");
    pull.mockImplementationOnce(async () => ({
      ...base,
      captureMetrics: { ...metrics, privateText: "not allowed", ipcUs: -2 },
    }));
    const first = await getFrame();
    const status = coordinator.getLiveLoopStatus(id, HUMAN_ACTOR);
    expect(status.lastCaptureMetrics).toEqual({
      ...metrics,
      permissionUs: expect.any(Number),
      privacyUs: expect.any(Number),
      ipcUs: expect.any(Number),
    });
    expect(status.lastCaptureMetrics?.ipcUs).toBeGreaterThanOrEqual(0);
    expect(status.lastCaptureMetrics).toEqual(first.frame.captureMetrics);
    expect(JSON.stringify(status)).not.toContain("not allowed");
    expect((await getFrame()).frame.captureMetrics).toBeUndefined();
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).not.toHaveProperty("lastCaptureMetrics");
    pull.mockImplementationOnce(async () => ({
      ...base,
      captureMetrics: { ...metrics, source: "unknown", resizeUs: -1 },
    }));
    expect((await getFrame()).frame.captureMetrics).toBeUndefined();
  });

  it("does not replace a newer action anchor when an older encode finishes late", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const first = await ipc.aiVisionFrame({});
    const gate = deferred<typeof first>();
    const capture = vi.spyOn(ipc, "aiVisionFrame").mockReturnValueOnce(gate.promise);
    const late = coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const fresh = await coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    gate.resolve(first);
    await expect(late).rejects.toMatchObject({ code: "stale_frame_nack" });
    await expect(
      coordinator.upsertAnnotations(id, { annotations: [], observedFrameSeq: fresh.anchor.frameSeq }, HUMAN_ACTOR),
    ).resolves.toMatchObject({ ok: true });
  });

  it("discards a delayed image across a privacy update without trying a second screenshot", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const base = await ipc.aiVisionFrame({});
    const gate = deferred<typeof base>();
    const capture = vi.spyOn(ipc, "aiVisionFrame").mockReturnValueOnce(gate.promise);
    const inspect = vi.spyOn(coordinator, "inspect");
    const result = coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const prefs = coordinator.getSettings();
    coordinator.updateSettings({ ...prefs, live: { ...prefs.live, blackoutMode: "mask_only" } }, HUMAN_ACTOR);
    gate.resolve(base);
    await expect(result).rejects.toMatchObject({ code: "privacy_changed" });
    expect(capture).toHaveBeenCalledOnce();
    expect(inspect).not.toHaveBeenCalled();
  });

  it("opts into the stream cache only with a target-aware daemon and never for an explicit fresh observation", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    coordinator.registerSessionStream(id, "viewer", { maxFps: 30, maxBitrateBps: 500000 }, "auto");
    const spy = vi.spyOn(ipc, "aiVisionFrame");
    await coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).not.toHaveProperty("streamId");
    const hello = ipc.helloInfo();
    vi.spyOn(ipc, "helloInfo").mockReturnValue({
      ...hello,
      capabilities: { ...hello.capabilities, ...{ scopedVisionFrames: true } },
    });
    await coordinator.getAiVisionFrame(id, {}, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).toMatchObject({ streamId: "viewer", targetId: SAMPLE_TARGET.id });
    await coordinator.getAiVisionFrame(id, { forceFresh: true }, HUMAN_ACTOR);
    expect(spy.mock.calls.at(-1)?.[0]).not.toHaveProperty("streamId");
    coordinator.unregisterSessionStream(id);
  });

  describe("realtime frame cadence", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("paces urgent observations by actual tree latency and never queues behind a slow read", async () => {
      vi.useFakeTimers();
      const sampler = new LiveControlSampler();
      const gate = deferred<[]>();
      const read = vi.fn(async () => gate.promise);
      const sample = (urgent = true) => sampler.begin(performance.now(), 1, urgent, read);
      sample();
      await vi.advanceTimersByTimeAsync(120);
      sample();
      expect(read).toHaveBeenCalledOnce();
      gate.resolve([]);
      await vi.advanceTimersByTimeAsync(239);
      sample();
      expect(read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      sample();
      await vi.advanceTimersByTimeAsync(90);
      sample(false);
      expect(read).toHaveBeenCalledTimes(2);
      sample();
      expect(read).toHaveBeenCalledTimes(3);
    });

    function windowHarness() {
      vi.useFakeTimers();
      const harness = liveHarness();
      const { ipc } = harness;
      ipc.advanceFrameEachCall = false;
      ipc.target = { ...SAMPLE_TARGET, id: "win:15:7", pid: 15, windowId: 7, kind: "window", appName: "Fixture" };
      const reply = (label: string) => ({
        structuredContent: {
          window_id: 7,
          pid: 15,
          elements: [
            {
              element_token: "private",
              role: "AXButton",
              label,
              frame: { x: 96, y: 54, w: 192, h: 108 },
              enabled: true,
            },
          ],
        },
      });
      const tree = vi.spyOn(ipc, "agentTool").mockResolvedValue(reply("Next"));
      return { ...harness, tree, reply };
    }

    it("compares only accepted Standard views and lets late controls join the same instruction without polling", async () => {
      const { coordinator, ipc, tree, reply, open } = windowHarness();
      const { id } = await open();
      const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
      const capture = () => coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
      const gate = deferred<unknown>();
      tree.mockReturnValueOnce(gate.promise);
      const first = await capture();
      expect(first.describeView()).toEqual({ surface: "window", mode: "guide", view: "initial" });
      gate.resolve(reply("Next"));
      await vi.advanceTimersByTimeAsync(5);
      expect(first.describeView().controls?.items[0]?.name).toBe("Next");
      first.accepted();
      ipc.frameSeq = 101;
      await vi.advanceTimersByTimeAsync(250);
      const rejected = await capture();
      expect(rejected.describeView()).toMatchObject({ view: "changed", previousFrameSeq: 100, elapsedMs: 255 });
      rejected.failed();
      ipc.frameSeq = 100;
      tree.mockResolvedValue(reply("Done"));
      await vi.advanceTimersByTimeAsync(250);
      const same = await capture();
      await vi.advanceTimersByTimeAsync(0);
      expect(same.describeView()).toMatchObject({
        view: "unchanged",
        previousFrameSeq: 100,
        elapsedMs: 505,
        controlsChanged: true,
      });
      same.accepted();
      await vi.advanceTimersByTimeAsync(4000);
      expect(same.describeView().controls).toBeUndefined();
      expect(tree).toHaveBeenCalledTimes(3);
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({ framesCaptured: 3, framesSent: 2 });
      await coordinator.liveRunner.interrupt(id);
      coordinator.liveRunner.resume(id);
      expect((await capture()).describeView().view).toBe("initial");
    });

    it("wakes an idle pump from a matching viewer alone, ignoring old targets and coalescing native events", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, open, handles } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const pull = vi.spyOn(ipc, "aiVisionFrame");
      const runner = coordinator.liveRunner;
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(300);
      runner.notifyViewerFrame("other", SAMPLE_TARGET.id, 4);
      runner.notifyViewerFrame(id, "other", 4);
      runner.notifyViewerFrame(id, SAMPLE_TARGET.id, 3);
      await vi.advanceTimersByTimeAsync(3);
      expect(pull).toHaveBeenCalledTimes(4);
      ipc.frameSeq++;
      for (let n = 0; n < 20; n++) runner.notifyViewerFrame(id, SAMPLE_TARGET.id, 4);
      await vi.advanceTimersByTimeAsync(1);
      expect(handles[0]?.frames.at(-1)?.anchor?.frameSeq).toBe(101);
      expect(pull).toHaveBeenCalledTimes(5);
      runner.notifyDamage(SAMPLE_TARGET.id, 4);
      await vi.advanceTimersByTimeAsync(50);
      expect(pull).toHaveBeenCalledTimes(5);
      await runner.interrupt(id);
      runner.notifyViewerFrame(id, SAMPLE_TARGET.id, 4);
      await vi.advanceTimersByTimeAsync(1000);
      expect(pull).toHaveBeenCalledTimes(5);
    });

    it("observes state-only changes when damage arrives and does not mint a new click anchor", async () => {
      const { coordinator, ipc, open, tree, reply, handles } = windowHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = true;
      const capture = ipc.aiVisionFrame.bind(ipc);
      vi.spyOn(ipc, "aiVisionFrame").mockImplementation(async (params) => ({
        ...(await capture(params)),
        frameBase64: "AQID",
      }));
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      const updates = vi.fn(() => true);
      rt.session.sendViewUpdate = updates;
      await vi.advanceTimersByTimeAsync(300);
      const anchor = coordinator.liveRunner.getLatestFrame(id)?.anchor;
      expect(anchor?.frameSeq).toBe(101);
      updates.mockClear();
      tree.mockResolvedValue(reply("Done"));
      const damage = () => ipc.emit("damage.event", { targetId: ipc.target.id, geometryEpoch: 4, dirtyRects: [] });
      for (let i = 0; i < 50; i++) damage();
      await vi.advanceTimersByTimeAsync(5);
      expect(updates).toHaveBeenCalledOnce();
      expect(updates).toHaveBeenCalledWith(
        expect.objectContaining({
          forFrameSeq: 101,
          geometryEpoch: 4,
          controlsChanged: true,
          controls: expect.objectContaining({ items: [expect.objectContaining({ name: "Done" })] }),
        }),
      );
      expect(tree).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(700);
      expect(updates).toHaveBeenCalledOnce();
      expect(rt.frames).toHaveLength(1);
      expect(coordinator.liveRunner.getLatestFrame(id)?.anchor).toBe(anchor);
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({ actionsExecuted: 0, instructionsSent: 0 });
    });

    it.each(["ready", "damage", "interrupt", "stall", "pressure", "stop"])(
      "checks a late control result before supplementing the view on %s",
      async (scenario) => {
        const { coordinator, ipc, open, tree, reply, handles } = windowHarness();
        const gate = deferred<unknown>();
        tree.mockReturnValueOnce(gate.promise);
        const { id } = await open();
        await coordinator.startLiveLoop(id, { maxFps: 1 }, HUMAN_ACTOR);
        const rt = handles[0]!;
        const updates = vi.fn(() => true);
        rt.session.sendViewUpdate = updates;
        await vi.advanceTimersByTimeAsync(scenario === "stall" ? 800 : 40);
        expect(rt.frames).toHaveLength(1);
        if (scenario === "damage")
          ipc.emit("damage.event", { targetId: ipc.target.id, geometryEpoch: 4, dirtyRects: [] });
        if (scenario === "interrupt") rt.emit({ type: "interrupted", source: "server", reason: "barge_in" });
        if (scenario === "pressure") Object.defineProperty(rt.session, "videoBackpressured", { value: true });
        if (scenario === "stop") await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
        gate.resolve(reply("Done"));
        await vi.advanceTimersByTimeAsync(0);
        if (scenario === "ready") {
          expect(updates).toHaveBeenCalledWith({
            forFrameSeq: 100,
            geometryEpoch: 4,
            controls: { ageMs: 40, items: [{ role: "button", name: "Done", center: [0.1, 0.1], enabled: true }] },
          });
        } else expect(updates).not.toHaveBeenCalled();
        expect(rt.frames).toHaveLength(1);
      },
    );

    it("coalesces damage during a pending pull, backs off when idle and keeps the heartbeat", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, open, handles } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const capture = ipc.aiVisionFrame.bind(ipc);
      const spy = vi.spyOn(ipc, "aiVisionFrame");
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(300);
      const gate = deferred<void>();
      spy.mockImplementationOnce(async (params) => {
        const result = await capture(params);
        await gate.promise;
        return result;
      });
      const damage = () => ipc.emit("damage.event", { targetId: SAMPLE_TARGET.id, geometryEpoch: 4 });
      damage();
      await vi.advanceTimersByTimeAsync(1);
      ipc.frameSeq++;
      for (let i = 0; i < 50; i++) damage();
      await vi.advanceTimersByTimeAsync(75);
      expect(spy).toHaveBeenCalledTimes(5);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(spy).toHaveBeenCalledTimes(6);
      expect(handles[0]!.frames.map((f) => f.anchor?.frameSeq)).toEqual([100, 101]);
      await vi.advanceTimersByTimeAsync(3000);
      // The protected heartbeat lands after two short guard polls and
      // then at most two idle pulls per second.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(16);
      expect(handles[0]!.frames).toHaveLength(3);
    });

    it("limits hints to located controls, separating state and position from field contents", () => {
      const common = {
        nx: 0.1,
        ny: 0.2,
        nw: 0.2,
        nh: 0.1,
        label: "private",
        value: "private",
        element_token: "private",
      };
      const controls = visibleLiveControls(
        [
          { ...common, role: "AXSecureTextField" },
          { ...common, role: "AXTextArea" },
          { ...common, role: "AXButton", label: "hidden", hidden: true },
          { ...common, role: "AXButton", label: "clipped", nx: 0.99 },
          { ...common, role: "AXButton", label: "password", is_password: true },
          { ...common, role: "AXButton", label: "gone", nw: NaN },
          { ...common, role: "AXCheckBox", label: "Stay", selected: true, enabled: false },
          { ...common, role: "AXTextField", title: "private", focused: true },
        ],
        SAMPLE_TARGET.bounds,
      );
      expect(controls).toEqual([
        { role: "input", center: [0.2, 0.25], focused: true },
        { role: "checkbox", center: [0.2, 0.25], selected: true, enabled: false, name: "Stay" },
      ]);
      expect(visibleLiveControls(Array(200).fill({ ...common, role: "button" }), SAMPLE_TARGET.bounds)).toHaveLength(
        160,
      );
    });

    it("surfaces newly enabled controls outside the first twelve while keeping focus and stable order", async () => {
      vi.useFakeTimers();
      const controls = new LiveControlSampler();
      const buttons = Array.from({ length: 30 }, (_, i) => ({
        role: "button",
        center: [0.5, (i + 1) / 32] as [number, number],
        name: `Option ${i}`,
        enabled: false,
        focused: i === 0 ? (true as const) : undefined,
      }));
      const sample = async (epoch = 4) => {
        const reading = controls.begin(performance.now(), epoch, true, async () =>
          buttons.map(({ focused, ...row }) => (focused ? { ...row, focused } : row)),
        );
        await vi.advanceTimersByTimeAsync(100);
        return reading?.items?.map((item) => item.name);
      };
      const first = await sample();
      expect(first).toHaveLength(12);
      expect(first).not.toContain("Option 29");
      buttons[29]!.enabled = true;
      const changed = await sample();
      expect(changed?.slice(0, 2)).toEqual(["Option 0", "Option 29"]);
      expect(await sample()).toEqual(changed);
      expect(await sample(5)).toEqual(first);
    });

    it("pairs a new headless image with its own controls before the periodic tree refresh", async () => {
      const { coordinator, ipc, tree, reply, handles, open } = windowHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      const updates = vi.fn(() => true);
      rt.session.sendViewUpdate = updates;
      await vi.advanceTimersByTimeAsync(100);
      updates.mockClear();
      tree.mockResolvedValue(reply("Finish"));
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(100);
      expect(tree).toHaveBeenCalledTimes(2);
      expect(rt.frames).toHaveLength(2);
      expect(updates).toHaveBeenCalledWith(
        expect.objectContaining({
          forFrameSeq: 101,
          controls: expect.objectContaining({ items: [expect.objectContaining({ name: "Finish" })] }),
        }),
      );
    });

    it("streams a changed control on an identical screen without overwriting operator snapshots", async () => {
      const { coordinator, open, handles, tree, reply } = windowHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      await vi.advanceTimersByTimeAsync(400);
      expect(tree).toHaveBeenCalledOnce();
      expect(tree.mock.calls[0]![0]).toMatchObject({
        name: "get_window_state",
        session: `live-view-${id}`,
        args: { pid: 15, window_id: 7, include_screenshot: false },
      });
      expect(rt.frames.at(-1)?.context?.controls?.items).toEqual([
        { role: "button", name: "Next", center: [0.1, 0.1], enabled: true },
      ]);
      expect(JSON.stringify(rt.frames)).not.toContain("private");
      const count = rt.frames.length;
      tree.mockResolvedValue(reply("Done"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(rt.frames).toHaveLength(count + 1);
      expect(rt.frames.at(-1)?.context).toMatchObject({
        mode: "guide",
        surface: "window",
        view: "unchanged",
        controls: { items: [{ name: "Done" }] },
      });
    });

    it.each(["mask", "wrongWindow", "retire", "changedPixels", "denied"])(
      "drops invalid window hints on %s",
      async (reason) => {
        const { coordinator, ipc, open, handles, tree, reply } = windowHarness();
        if (reason === "mask") {
          const s = coordinator.getSettings();
          coordinator.updateSettings(
            {
              ...s,
              live: {
                ...s.live,
                customRedactedRects: [{ id: "mask", displayId: null, nx: 0, ny: 0, nw: 0.3, nh: 0.3 }],
              },
            },
            HUMAN_ACTOR,
          );
        }
        if (reason === "denied")
          vi.spyOn(ipc, "permissionsStatus").mockResolvedValue({ accessibility: false, screen_recording: true });
        const gate = deferred<unknown>();
        tree.mockReturnValueOnce(gate.promise).mockRejectedValue(new Error("busy"));
        const { id } = await open();
        await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
        await vi.advanceTimersByTimeAsync(0);
        const rt = handles[0]!;
        expect(rt.frames).toHaveLength(1);
        if (reason === "mask" || reason === "denied") expect(tree).not.toHaveBeenCalled();
        if (reason === "retire") {
          await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
          expect(tree.mock.calls[0]![1]?.aborted).toBe(true);
        }
        if (reason === "changedPixels") ipc.frameSeq++;
        const result = reply("forbidden");
        if (reason === "wrongWindow") result.structuredContent.window_id++;
        gate.resolve(result);
        await vi.advanceTimersByTimeAsync(450);
        expect(JSON.stringify(rt.frames)).not.toContain("forbidden");
        expect(rt.frames.length).toBe(reason === "changedPixels" ? 2 : 1);
      },
    );

    async function startActing(openAi = false) {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness(
        undefined,
        openAi ? { OPENAI_API_KEY: "fixture" } : undefined,
      );
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(0);
      const rt = handles[0]!;
      const click = (callId: string) =>
        rt.emit({
          type: "action",
          phase: "ready",
          toolName: "computer_act",
          callId,
          args: { kind: "click", nx: 0.4, ny: 0.2 },
        });
      return { coordinator, ipc, id, rt, click };
    }

    it.each(["pointer", "semantic"])(
      "streams a protected change during %s dispatch without waiting for a redundant pull",
      async (kind) => {
        const { coordinator, ipc, rt, id, click } = await startActing(true);
        await vi.advanceTimersByTimeAsync(210);
        const ack = deferred<void>();
        const pull = vi.spyOn(ipc, "aiVisionFrame");
        const pointer = vi.spyOn(ipc, "inputPointer").mockImplementationOnce(async () => {
          await ack.promise;
          return { effect: "confirmed" };
        });
        const semantic = vi.spyOn(ipc, "agentTool").mockImplementationOnce(async () => {
          await ack.promise;
          return { structuredContent: { effect: "confirmed" } };
        });
        if (kind === "pointer") click("click");
        else
          rt.emit({
            type: "action",
            phase: "ready",
            callId: "click",
            toolName: "computer_act",
            args: { op: "click", token: "button" },
          });
        await vi.advanceTimersByTimeAsync(16);
        ipc.frameSeq++;
        await vi.advanceTimersByTimeAsync(8);
        expect(pull).toHaveBeenCalledOnce();
        expect(rt.frames[1]?.context?.duringInput).toEqual({ fromFrameSeq: 100, elapsedMs: 24 });
        expect(rt.frames[1]?.context).not.toHaveProperty("afterInput");
        expect(rt.toolResults).toHaveLength(0);
        expect(coordinator.liveRunner.getStatus(id).actionsExecuted).toBe(0);
        await vi.advanceTimersByTimeAsync(96);
        ack.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(rt.toolResults[0]?.concurrentFrame).toBe(rt.frames[1]?.anchor);
        expect(rt.toolResults[0]?.beforeContinue).toBeUndefined();
        expect(rt.toolResults[0]?.output).toMatchObject({ status: "confirmed" });
        expect(pointer.mock.calls.length + semantic.mock.calls.length).toBe(1);
        await vi.advanceTimersByTimeAsync(90);
        expect(pull).toHaveBeenCalledOnce();
        expect(coordinator.liveRunner.getStatus(id).actionsExecuted).toBe(1);
      },
    );

    it.each([false, true])(
      "bounds continuation time with 120 ms acknowledgement and 8 ms capture, dispatch callback %s",
      async (overlap) => {
        const { coordinator, ipc, rt, click } = await startActing(true);
        await vi.advanceTimersByTimeAsync(210);
        if (!overlap) {
          // A bridge without dispatch notifications can only start its
          // observation budget when the native action returns.
          const dispatch = coordinator.dispatchInput.bind(coordinator);
          vi.spyOn(coordinator, "dispatchInput").mockImplementationOnce((session, body, actor, signal) =>
            dispatch(session, body, actor, signal),
          );
        }
        const original = ipc.aiVisionFrame.bind(ipc);
        const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
        const collect = vi.spyOn(ipc, "aiVisionFrame").mockImplementation(async (params) => {
          const image = await original(params);
          await later(8);
          return image;
        });
        vi.spyOn(ipc, "inputPointer").mockImplementationOnce(async () => {
          await later(16);
          ipc.frameSeq++;
          await later(104);
          return { effect: "confirmed" };
        });
        const origin = performance.now();
        const log: Array<[string, number]> = [];
        vi.spyOn(rt.session, "sendVideoFrame").mockImplementation(async () => {
          log.push(["image", performance.now() - origin]);
        });
        vi.spyOn(rt.session, "sendToolResult").mockImplementation(async (result) => {
          log.push(["receipt", performance.now() - origin]);
          if (!result.beforeContinue || (await result.beforeContinue()))
            log.push(["continue", performance.now() - origin]);
        });
        click("delayed");
        await vi.advanceTimersByTimeAsync(160);
        expect(collect).toHaveBeenCalledOnce();
        expect(log).toEqual(
          overlap
            ? [
                ["image", 32],
                ["receipt", 120],
                ["continue", 120],
              ]
            : [
                ["receipt", 120],
                ["image", 152],
                ["continue", 152],
              ],
        );
      },
    );

    it("leaves the vision timer alone until the last target check completes", async () => {
      const { ipc, rt, click } = await startActing(true);
      await vi.advanceTimersByTimeAsync(210);
      const check = deferred<void>();
      vi.spyOn(ipc, "cursorHitTest").mockImplementationOnce(async () => {
        await check.promise;
        return { role: "AXButton", isPassword: false, label: "Open" };
      });
      const pointer = vi.spyOn(ipc, "inputPointer");
      const pull = vi.spyOn(ipc, "aiVisionFrame");
      click("blocked");
      await vi.advanceTimersByTimeAsync(120);
      expect(pointer).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();
      check.resolve();
      await vi.advanceTimersByTimeAsync(16);
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(8);
      expect(pointer).toHaveBeenCalledOnce();
      expect(rt.frames[1]?.context?.afterInput).toMatchObject({ elapsedMs: 24, receipt: "confirmed" });
    });

    it("joins a capture that finishes after its input acknowledgement", async () => {
      const { ipc, rt, click } = await startActing(true);
      await vi.advanceTimersByTimeAsync(210);
      const ack = deferred<{ effect: string }>();
      const image = deferred<void>();
      vi.spyOn(ipc, "inputPointer").mockReturnValueOnce(ack.promise);
      const original = ipc.aiVisionFrame.bind(ipc);
      const pull = vi.spyOn(ipc, "aiVisionFrame").mockImplementationOnce(async (params) => {
        const captured = await original(params);
        await image.promise;
        return captured;
      });
      const resumed = vi.fn();
      vi.spyOn(rt.session, "sendToolResult").mockImplementationOnce(async (result) => {
        resumed(await result.beforeContinue!());
      });
      click("slow");
      await vi.advanceTimersByTimeAsync(15);
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(17);
      ack.resolve({ effect: "confirmed" });
      await vi.advanceTimersByTimeAsync(4);
      expect(resumed).not.toHaveBeenCalled();
      image.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(resumed).toHaveBeenCalledWith(true);
      expect(rt.frames[1]?.context?.duringInput).toMatchObject({ fromFrameSeq: 100, elapsedMs: 24 });
      await vi.advanceTimersByTimeAsync(100);
      expect(pull).toHaveBeenCalledOnce();
    });

    it.each(["unchanged", "damage", "old", "failure", "takeover", "cached"])(
      "does not consume an unverified concurrent view on %s",
      async (scenario) => {
        const { ipc, rt, click, coordinator, id } = await startActing(true);
        await vi.advanceTimersByTimeAsync(210);
        const ack = deferred<void>();
        const pointer = vi.spyOn(ipc, "inputPointer").mockImplementationOnce(async () => {
          await ack.promise;
          if (scenario === "failure") throw new Error("input rejected");
          return { effect: "confirmed" };
        });
        if (scenario === "cached") {
          const original = ipc.aiVisionFrame.bind(ipc);
          const capturedBeforeDispatch = Date.now() * 1000 - 1000;
          vi.spyOn(ipc, "aiVisionFrame").mockImplementationOnce(async (params) => {
            const frame = await original(params);
            frame.anchor.captureTsUs = capturedBeforeDispatch;
            return frame;
          });
        }
        click("slow");
        await vi.advanceTimersByTimeAsync(16);
        if (scenario !== "unchanged") ipc.frameSeq++;
        await vi.advanceTimersByTimeAsync(scenario === "old" ? 212 : 45);
        if (scenario === "damage") ipc.emit("damage.event", { targetId: ipc.target.id, geometryEpoch: 4 });
        if (scenario === "takeover") await coordinator.liveRunner.interrupt(id, "physical_preempt");
        ack.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(pointer).toHaveBeenCalledOnce();
        if (scenario === "takeover") {
          expect(rt.toolResults).toHaveLength(0);
          expect(coordinator.liveRunner.getStatus(id).state).toBe("paused");
        } else {
          expect(rt.toolResults).toHaveLength(1);
          expect(rt.toolResults[0]?.concurrentFrame).toBeUndefined();
          expect(rt.toolResults[0]?.isError).toBe(scenario === "failure");
          if (scenario === "unchanged") {
            ipc.frameSeq++;
            await vi.advanceTimersByTimeAsync(24);
            expect(rt.frames.at(-1)?.context?.afterInput).toMatchObject({ receipt: "confirmed" });
          }
        }
      },
    );

    it("passively reports a still-unchanged post-click screen once and continues checking for later changes", async () => {
      const { ipc, click, rt } = await startActing(true);
      const update = vi.fn(() => true);
      rt.session.sendViewUpdate = update;
      await vi.advanceTimersByTimeAsync(210);
      click("slow");
      await vi.advanceTimersByTimeAsync(55);
      expect(update).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(update).toHaveBeenCalledWith({
        forFrameSeq: 100,
        geometryEpoch: 4,
        unchangedAfterInput: { elapsedMs: 56, receipt: "confirmed", fromFrameSeq: 100 },
      });
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(210);
      expect(update).toHaveBeenCalledOnce();
      expect(rt.frames.at(-1)?.context?.afterInput?.fromFrameSeq).toBe(100);
    });

    it("moves the next idle sample to just after a click, bypassing the pre-click stream cache once", async () => {
      const { coordinator, ipc, id, rt, click } = await startActing();
      const hello = ipc.helloInfo();
      vi.spyOn(ipc, "helloInfo").mockReturnValue({
        ...hello,
        capabilities: { ...hello.capabilities, ...{ scopedVisionFrames: true } },
      });
      coordinator.registerSessionStream(id, "viewer", { maxFps: 30, maxBitrateBps: 500000 }, "auto");
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      await vi.advanceTimersByTimeAsync(210);
      expect(capture.mock.calls[0]?.[0]).toHaveProperty("streamId", "viewer");
      click("open");
      await vi.advanceTimersByTimeAsync(16);
      expect(rt.toolResults).toMatchObject([{ callId: "open", isError: false }]);
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(8);
      expect(rt.frames.map((frame) => frame.anchor?.frameSeq)).toEqual([100, 101]);
      expect(rt.frames[1]?.context).toMatchObject({
        mode: "act",
        view: "changed",
        surface: "display",
        previousFrameSeq: 100,
        elapsedMs: 234,
        afterInput: { fromFrameSeq: 100, receipt: "confirmed", elapsedMs: 24 },
      });
      expect(capture.mock.calls[1]?.[0]).not.toHaveProperty("streamId");
      expect(coordinator.liveRunner.getStatus(id).timings?.changedFrame).toMatchObject({ samples: 1, p50Ms: 24 });
      await vi.advanceTimersByTimeAsync(199);
      expect(capture).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(capture.mock.calls[2]?.[0]).toHaveProperty("streamId", "viewer");
      expect(rt.frames).toHaveLength(2);
      coordinator.unregisterSessionStream(id);
    });

    it.each([false, true])("rechecks an unchanged early view once, with delayed redraw %s", async (redraw) => {
      const { ipc, rt, click } = await startActing(true);
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      await vi.advanceTimersByTimeAsync(210);
      capture.mockClear();
      click("open");
      await vi.advanceTimersByTimeAsync(1);
      const next = vi.fn();
      const resume = rt.toolResults[0]!.beforeContinue!().then(next);
      await vi.advanceTimersByTimeAsync(47);
      expect(capture).toHaveBeenCalledOnce();
      expect(next).not.toHaveBeenCalled();
      if (redraw) ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(8);
      await resume;
      expect(next).toHaveBeenCalledWith(true);
      expect(rt.frames).toHaveLength(redraw ? 2 : 1);
      await vi.advanceTimersByTimeAsync(199);
      expect(capture).toHaveBeenCalledTimes(2);
    });

    it.each(["stall", "interrupt"])("bounds the OpenAI wait across a capture %s", async (scenario) => {
      const { coordinator, id, ipc, rt, click } = await startActing(true);
      await vi.advanceTimersByTimeAsync(210);
      const gate = deferred<void>();
      const original = ipc.aiVisionFrame.bind(ipc);
      const capture = vi.spyOn(ipc, "aiVisionFrame").mockImplementationOnce(async (params) => {
        await gate.promise;
        return original(params);
      });
      const resumed = vi.fn();
      vi.spyOn(rt.session, "sendToolResult").mockImplementationOnce(async (result) => {
        resumed(await result.beforeContinue!());
      });
      click("check");
      await vi.advanceTimersByTimeAsync(79);
      expect(resumed).not.toHaveBeenCalled();
      if (scenario === "interrupt") await coordinator.liveRunner.interrupt(id, "vad_speech_onset");
      await vi.advanceTimersByTimeAsync(1);
      expect(resumed).toHaveBeenCalledWith(scenario === "stall");
      await vi.advanceTimersByTimeAsync(500);
      expect(capture).toHaveBeenCalledOnce();
      gate.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(resumed).toHaveBeenCalledOnce();
    });

    it("discards an in-flight pre-click capture and waits for that pull to finish before refreshing", async () => {
      const { ipc, rt, click } = await startActing();
      const gate = deferred<void>();
      const original = ipc.aiVisionFrame.bind(ipc);
      const capture = vi.spyOn(ipc, "aiVisionFrame").mockImplementationOnce(async (params) => {
        const frame = await original(params);
        await gate.promise;
        return frame;
      });
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(210);
      click("advance");
      await vi.advanceTimersByTimeAsync(40);
      expect(capture).toHaveBeenCalledOnce();
      ipc.frameSeq++;
      gate.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(capture).toHaveBeenCalledTimes(2);
      expect(rt.frames.map((frame) => frame.anchor?.frameSeq)).toEqual([100, 102]);
    });

    it("keeps the delivery ceiling on moving screens and never advances video under backpressure", async () => {
      const { coordinator, ipc, id, rt, click } = await startActing();
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      await vi.advanceTimersByTimeAsync(10);
      click("first");
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(189);
      expect(capture).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(rt.frames).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(210);
      Object.defineProperty(rt.session, "videoBackpressured", { value: true });
      click("second");
      await vi.advanceTimersByTimeAsync(100);
      expect(rt.toolResults).toMatchObject([{ isError: false }, { isError: false }]);
      expect(capture).toHaveBeenCalledTimes(2);
      expect(coordinator.liveRunner.getStatus(id).framesSent).toBe(2);
    });

    it("does not accelerate observations for denied input or after a physical takeover", async () => {
      const { coordinator, ipc, id, rt, click } = await startActing();
      await vi.advanceTimersByTimeAsync(210);
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      vi.spyOn(coordinator, "dispatchInput").mockRejectedValueOnce(new Error("denied"));
      click("denied");
      await vi.advanceTimersByTimeAsync(100);
      expect(capture).not.toHaveBeenCalled();
      click("accepted");
      await vi.advanceTimersByTimeAsync(1);
      expect(rt.toolResults).toMatchObject([{ isError: true }, { isError: false }]);
      await coordinator.liveRunner.interrupt(id, "physical_preempt");
      await vi.advanceTimersByTimeAsync(1000);
      expect(capture).not.toHaveBeenCalled();
    });

    it("backs off static high-rate capture and wakes only for matching damage, keeping cursor-only motion", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, open, handles } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const original = ipc.aiVisionFrame.bind(ipc);
      let nx = 0.5;
      const read = vi.spyOn(ipc, "aiVisionFrame").mockImplementation(async (params) => {
        const f = await original(params);
        return { ...f, anchor: { ...f.anchor, cursorNx: nx } };
      });
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(290);
      expect(read).toHaveBeenCalledTimes(4);
      const damage = (targetId: string, geometryEpoch: number) => ipc.emit("damage.event", { targetId, geometryEpoch });
      damage("unshared", 4);
      damage(SAMPLE_TARGET.id, 3);
      await vi.advanceTimersByTimeAsync(5);
      expect(read).toHaveBeenCalledTimes(4);
      nx = 0.7;
      for (let i = 0; i < 20; i++) damage(SAMPLE_TARGET.id, 4);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(5);
      expect(handles[0]!.frames.at(-1)).toMatchObject({ anchor: { cursorNx: 0.7 }, context: { view: "unchanged" } });
      nx = 0.701;
      await vi.advanceTimersByTimeAsync(70);
      expect(handles[0]!.frames).toHaveLength(2);
      await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
      damage(SAMPLE_TARGET.id, 4);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(6);
    });

    it("recovers full cadence on a missed notification while keeping the damage-free safety poll", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(50);
      ipc.emit("damage.event", { targetId: SAMPLE_TARGET.id, geometryEpoch: 4 });
      await vi.advanceTimersByTimeAsync(620);
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(500);
      expect(handles[0]!.frames).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(205);
      ipc.frameSeq++;
      await vi.advanceTimersByTimeAsync(68);
      expect(handles[0]!.frames).toHaveLength(3);
    });

    it("spends capture and send time inside the period, skipping missed ticks after a stall", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness();
      const { id } = await open();
      const start = performance.now();
      const times: number[] = [];
      const original = ipc.aiVisionFrame.bind(ipc);
      vi.spyOn(ipc, "aiVisionFrame").mockImplementation(async (params) => {
        times.push(performance.now() - start);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return original(params);
      });
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const write = vi.spyOn(handles[0]!.session, "sendVideoFrame").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, times.length === 2 ? 420 : 20));
      });
      await vi.advanceTimersByTimeAsync(670);
      expect(times).toEqual([0, 200]);
      await vi.advanceTimersByTimeAsync(205);
      expect(times).toEqual([0, 200, 671, 871]);
      expect(write).toHaveBeenCalledTimes(3);
      await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(1000);
      expect(times).toHaveLength(4);
      expect(write).toHaveBeenCalledTimes(3);
    });

    it.each(["resume", "restart"])("waits for a retired capture before %s and discards its pixels", async (mode) => {
      vi.useFakeTimers();
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      const gate = deferred<void>();
      const original = coordinator.getAiVisionFrame.bind(coordinator);
      const capture = vi.spyOn(coordinator, "getAiVisionFrame").mockImplementationOnce(async (...args) => {
        const frame = await original(...args);
        await gate.promise;
        return frame;
      });
      const start = () => coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      await start();
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "restart") await start();
      else {
        for (let i = 0; i < 3; i++) {
          await coordinator.liveRunner.interrupt(id);
          coordinator.liveRunner.resume(id);
        }
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0]?.[3]?.aborted).toBe(true);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(200);
      expect(capture).toHaveBeenCalledTimes(3);
      expect(handles.flatMap((handle) => handle.frames.map((frame) => frame.anchor?.frameSeq))).toEqual([102, 103]);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({ framesCaptured: 2, captureFailures: 0 });
    });

    it("brings the next static sample forward on speech, coalesces onsets and retires the old timer", async () => {
      vi.useFakeTimers();
      const { coordinator, handles, ipc, open } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const { liveRunId } = await coordinator.startLiveLoop(id, { maxFps: 1 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      expect(rt.config.systemInstruction).toContain("prepare the next step silently");
      expect(rt.config.systemInstruction).toContain("Treat partial speech as a rolling draft");
      expect(rt.config.systemInstruction).toContain("Ask only when a real ambiguity");
      await vi.advanceTimersByTimeAsync(1100);
      expect(rt.frames).toHaveLength(1);
      const speak = () => coordinator.liveRunner.markSpeechStart(id, liveRunId!);
      speak();
      speak();
      await vi.advanceTimersByTimeAsync(0);
      expect(rt.frames).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(900);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).framesCaptured).toBe(3);
      await vi.advanceTimersByTimeAsync(200);
      speak();
      await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(2000);
      expect(rt.frames).toHaveLength(2);
    });

    it("refreshes a static view for new speech at the next available frame, never ahead of audio", async () => {
      vi.useFakeTimers();
      const { coordinator, handles, ipc, open } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const { liveRunId } = await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      expect(rt.config.systemInstruction).toContain("Follow the latest correction");
      expect(rt.config.systemInstruction).toContain("lowest-cost reversible probe");
      await vi.advanceTimersByTimeAsync(200);
      coordinator.liveRunner.markSpeechStart(id, liveRunId!);
      await vi.advanceTimersByTimeAsync(1000);
      expect(rt.frames).toHaveLength(1);
      coordinator.liveRunner.markSpeechStart(id, "retired");
      await vi.advanceTimersByTimeAsync(200);
      expect(rt.frames).toHaveLength(1);
      let busy = true;
      Object.defineProperty(rt.session, "videoBackpressured", { get: () => busy });
      const voice = coordinator.openLiveAudio(id, liveRunId!, "mic", HUMAN_ACTOR, vi.fn());
      const samples = Int16Array.from({ length: 640 }, (_, i) => Math.sin((i * Math.PI) / 20) * 18000);
      voice.push(0, Buffer.from(samples.buffer).toString("base64"));
      expect(rt.audioChunks).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(400);
      expect(rt.frames).toHaveLength(1);
      voice.push(1, Buffer.from(samples.buffer).toString("base64"));
      expect(rt.audioChunks).toHaveLength(2);
      busy = false;
      await vi.advanceTimersByTimeAsync(199);
      expect(rt.frames).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(401);
      expect(rt.frames).toHaveLength(2);
      voice.close();
      await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    });

    it("skips queued video under transport pressure, keeps microphone delivery and resumes on the latest frame", async () => {
      vi.useFakeTimers();
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      await vi.advanceTimersByTimeAsync(0);
      const rt = handles[0]!;
      let congested = true;
      Object.defineProperty(rt.session, "videoBackpressured", { get: () => congested });
      await vi.advanceTimersByTimeAsync(400);
      expect(coordinator.pushLiveAudioChunk(id, { sampleRateHz: 16000, channels: 1, pcm16Base64: "AAA=" })).toBe(true);
      expect(rt.audioChunks).toHaveLength(1);
      expect(rt.frames.map((f) => f.anchor?.frameSeq)).toEqual([101]);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({
        framesCaptured: 1,
        framesDropped: 2,
        framesSent: 1,
        lastFrameSeq: 101,
      });
      congested = false;
      await vi.advanceTimersByTimeAsync(200);
      expect(rt.frames.map((f) => f.anchor?.frameSeq)).toEqual([101, 102]);
    });

    it("ignores a retired socket error, preserves the static heartbeat and stays idle in standard mode", async () => {
      vi.useFakeTimers();
      const { coordinator, ipc, handles, open } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      const gate = deferred<void>();
      const capture = vi.spyOn(ipc, "aiVisionFrame");
      await coordinator.startLiveLoop(id, { maxFps: 5 }, HUMAN_ACTOR);
      const write = vi.spyOn(handles[0]!.session, "sendVideoFrame").mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error("retired");
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(write).toHaveBeenCalledOnce();
      await coordinator.liveRunner.interrupt(id);
      coordinator.liveRunner.resume(id);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(2999);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({ framesSent: 1, sendFailures: 0 });
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).framesSent).toBe(2);
      await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
      capture.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(capture).not.toHaveBeenCalled();
    });
  });

  it("suppresses unchanged pixels despite advancing frame IDs and shuts down on a permission denial", async () => {
    const { coordinator, ipc, handles, open } = liveHarness();
    const { id } = await open();
    const original = ipc.aiVisionFrame.bind(ipc);
    const spy = vi
      .spyOn(ipc, "aiVisionFrame")
      .mockImplementation(async (params) => ({ ...(await original(params)), frameBase64: "AQID" }));
    await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).framesDropped).toBeGreaterThan(0));
    const rt = handles[0]!;
    expect(rt.frames).toHaveLength(1);
    spy.mockRestore();
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThan(1));
    const failure = vi
      .spyOn(coordinator, "getAiVisionFrame")
      .mockRejectedValue(Object.assign(new Error("Denied"), { status: 403, code: "computer_permissions_required" }));
    await vi.waitFor(() =>
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({
        state: "error",
        running: false,
        captureFailures: 1,
        lastError: "computer_permissions_required",
      }),
    );
    expect(failure).toHaveBeenCalledTimes(1);
    expect(rt.closedReasons).toHaveLength(1);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    expect(coordinator.pushLiveAudioChunk(id, { sampleRateHz: 16000, pcm16Base64: "AAA=" })).toBe(false);
  });

  it("reports setup fallback and never replays audio or text after a closed provider socket", async () => {
    const failed = liveHarness((kind) => ({
      kind,
      label: "Unavailable",
      async connect() {
        throw new Error("Connection timed out");
      },
    }));
    const { id } = await failed.open();
    const fallback = await failed.coordinator.startLiveLoop(id, { provider: "auto" }, HUMAN_ACTOR);
    expect(fallback).toMatchObject({
      running: true,
      effectiveProvider: "standard_agent",
      model: null,
      degradedReason: "realtime_connect_failed_using_standard_mode",
      framesSent: 0,
    });
    const unavailable = await failed.coordinator.startLiveLoop(id, { provider: "open_vlm" }, HUMAN_ACTOR);
    expect(unavailable).toMatchObject({ running: false, state: "error", framesSent: 0 });
    const active = liveHarness();
    const session = await active.open();
    const first = await active.coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR);
    active.handles[0]!.emit({ type: "closed", code: 1006 });
    expect(active.coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      running: false,
      state: "error",
      lastError: "live_connection_lost",
    });
    expect(active.coordinator.pushLiveAudioChunk(session.id, { pcm16Base64: "AAA=", sampleRateHz: 16000 })).toBe(false);
    const next = await active.coordinator.startLiveLoop(session.id, {}, HUMAN_ACTOR);
    expect(next.liveRunId).not.toEqual(first.liveRunId);
    expect(active.handles[1]!.audioChunks).toHaveLength(0);
    await expect(
      active.coordinator.sendLiveInstruction(
        session.id,
        { liveRunId: first.liveRunId!, commandId: "stale-command", text: "Do not send" },
        HUMAN_ACTOR,
      ),
    ).rejects.toMatchObject({ code: "live_loop_not_running" });
  });

  it("requires the current privacy policy before opening a model connection and retires the run on revocation", async () => {
    const { coordinator, ipc, handles, open } = liveHarness();
    const { id } = await open();
    const policy = deferred<{ ok: boolean }>();
    const sync = vi.spyOn(ipc, "privacyBlackoutSync").mockReturnValueOnce(policy.promise);
    const waiting = coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    expect(handles).toHaveLength(0);
    policy.resolve({ ok: false });
    await expect(waiting).rejects.toMatchObject({ code: "privacy_sync_failed" });
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(handles[0]?.frames.length).toBeGreaterThan(0));
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, blackoutMode: "mask_only" } }, HUMAN_ACTOR);
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    ipc.emit("permissions.changed", { screen_recording: false, accessibility: true });
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    ipc.emit("permissions.changed", { screen_recording: true, accessibility: true });
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    ipc.emit("disconnected");
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    ipc.emit("connected");
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    expect(handles.every((rt) => rt.closedReasons.length === 1)).toBe(true);
  });

  it("revokes running streams synchronously and drops late frames, tool events and transcripts after re-enabling", async () => {
    const { coordinator, ipc, handles, enable, open } = liveHarness();
    const { id } = await open();
    const first = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    expect(first.effectiveProvider).toBe("open_vlm");
    const rt = handles[0]!;
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThanOrEqual(1));
    const capture = deferred<Awaited<ReturnType<typeof ipc.aiVisionFrame>>>();
    const frame = await ipc.aiVisionFrame({});
    const spy = vi.spyOn(ipc, "aiVisionFrame").mockReturnValueOnce(capture.promise);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    const count = rt.frames.length;
    enable(false);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    expect(coordinator.pushLiveAudioChunk(id, { pcm16Base64: "AAA=", sampleRateHz: 16000 })).toBe(false);
    expect(coordinator.pushLiveTranscript(id, { text: "discarded", final: true })).toBe(false);
    expect(rt.closedReasons).toHaveLength(1);
    await expect(coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).rejects.toMatchObject({
      code: "computer_live_disabled",
    });
    enable(true);
    capture.resolve(frame);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "stale",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.5, ny: 0.5 },
    });
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(rt.frames).toHaveLength(count);
    expect(ipc.overlayUpserts).toHaveLength(0);
    expect(coordinator.liveRunner.isRunning(id)).toBe(false);
    expect(coordinator.liveRunner.getLatestFrame(id)).toBeNull();
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    expect(rt.closedReasons).toHaveLength(1);
  });

  it("rejects a concurrent start and retires a late provider connection without reviving it or killing the new generation", async () => {
    const late = deferred<LiveRealtimeSession>();
    const handles: MockRealtimeHandle[] = [];
    const { coordinator, enable, open } = liveHarness((kind) => ({
      kind,
      label: "Delayed",
      async connect(config) {
        const handle = createMockRealtimeSession(config);
        handles.push(handle);
        return handles.length === 1 ? late.promise : handle.session;
      },
    }));
    const { id } = await open();
    const starting = coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    await expect(coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).rejects.toMatchObject({ code: "live_start_pending" });
    enable(false);
    enable(true);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    late.resolve(handles[0]!.session);
    await expect(starting).rejects.toMatchObject({ code: "live_start_cancelled" });
    expect(handles[0]!.closedReasons).toHaveLength(1);
    expect(handles[0]!.frames).toHaveLength(0);
    expect(coordinator.liveRunner.isRunning(id)).toBe(true);
    await vi.waitFor(() => expect(handles[1]!.frames.length).toBeGreaterThan(0));
  });

  describe("realtime correction dispatch", () => {
    const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
    function annotate(rt: MockRealtimeHandle, callId: string) {
      rt.emit({
        type: "action",
        phase: "ready",
        toolName: "computer_annotate",
        callId,
        args: { id: callId, kind: "circle", nx: 0.5, ny: 0.5 },
      });
    }
    function click(rt: MockRealtimeHandle, callId: string) {
      rt.emit({
        type: "action",
        phase: "ready",
        toolName: "computer_act",
        callId,
        args: { kind: "click", nx: 0.4, ny: 0.2 },
      });
    }

    it("keeps the action receipt and AX progress without putting raw pixels into tool text", async () => {
      const { coordinator, handles, open, ipc } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      await vi.waitFor(() => expect(rt.frames).toHaveLength(1));
      vi.spyOn(coordinator, "dispatchInput").mockResolvedValueOnce({
        status: "sent",
        observe: { frameBase64: "AQID", frameSeq: 103, axDiff: { changed: true } },
      });
      click(rt, "check");
      await drain();
      expect(rt.toolResults[0]?.output).toEqual({
        status: "sent",
        observe: { frameSeq: 103, axDiff: { changed: true } },
      });
    });

    it("lets a correction pass a retired annotation and ignores its late completion", async () => {
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      const old = deferred<void>();
      const annotations = vi.spyOn(coordinator, "upsertAnnotations").mockImplementationOnce(async () => {
        await old.promise;
        throw Object.assign(new Error("stale"), { code: "physical_preempt" });
      });
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      annotate(rt, "old");
      annotate(rt, "queued");
      await drain();
      expect(annotations).toHaveBeenCalledOnce();
      now.mockReturnValue(100);
      await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
      expect(annotations.mock.calls[0]?.[3]?.aborted).toBe(true);
      annotate(rt, "correction");
      annotate(rt, "correction");
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["correction"]);
      expect(annotations).toHaveBeenCalledTimes(2);
      now.mockReturnValue(700);
      old.resolve();
      await drain();
      expect(annotations).toHaveBeenCalledTimes(2);
      expect(rt.toolResults).toHaveLength(1);
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
        state: "listening",
        actionsExecuted: 1,
        toolFailures: 0,
        timings: { readyToStart: { samples: 2, p95Ms: 0 }, tool: { samples: 1 } },
      });
    });

    it("keeps a single writer across corrections and measures queue time before the next dispatch", async () => {
      const { coordinator, handles, open, ipc } = liveHarness();
      const { id } = await open();
      ipc.advanceFrameEachCall = false;
      await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      await vi.waitFor(() => expect(rt.frames).toHaveLength(1));
      const previous = deferred<void>();
      const current = deferred<void>();
      const dispatch = vi
        .spyOn(coordinator, "dispatchInput")
        .mockImplementationOnce(async () => {
          await previous.promise;
          return { status: "sent" };
        })
        .mockImplementationOnce(async () => {
          await current.promise;
          return { status: "sent" };
        });
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      click(rt, "first");
      await drain();
      expect(dispatch).toHaveBeenCalledOnce();
      await coordinator.liveRunner.interrupt(id, "vad_speech_onset");
      expect(dispatch.mock.calls[0]?.[3]?.aborted).toBe(true);
      annotate(rt, "guide");
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["guide"]);
      now.mockReturnValue(20);
      click(rt, "second");
      await drain();
      expect(dispatch).toHaveBeenCalledOnce();
      now.mockReturnValue(620);
      previous.resolve();
      await drain();
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
        state: "acting",
        actionsExecuted: 1,
        timings: { readyToStart: { samples: 3, p95Ms: 600 }, tool: { samples: 1 } },
      });
      current.resolve();
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["guide", "second"]);
    });

    it("binds a waiting click to its original frame and rejects it after a screen change", async () => {
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
      await coordinator.startLiveLoop(id, { maxFps: 15 }, HUMAN_ACTOR);
      const rt = handles[0]!;
      await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThan(0));
      const previous = deferred<void>();
      const dispatch = vi.spyOn(coordinator, "dispatchInput").mockImplementation(async () => {
        await previous.promise;
        return { status: "sent" };
      });
      click(rt, "first");
      await drain();
      expect(dispatch).toHaveBeenCalledOnce();
      await coordinator.liveRunner.interrupt(id, "vad_speech_onset");
      const count = rt.frames.length;
      click(rt, "stale");
      await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThan(count));
      previous.resolve();
      await drain();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(rt.toolResults).toMatchObject([{ callId: "stale", isError: true, output: { code: "stale_frame_nack" } }]);
    });

    it("preserves cancellation across a burst of previews and admits a ready call at capacity", async () => {
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      const preview = (callId: string, phase: "begin" | "cancelled") =>
        rt.emit({ type: "action", phase, callId, toolName: "computer_annotate" });
      for (let i = 0; i < 258; i++) preview(`retired-${i}`, "cancelled");
      annotate(rt, "retired-0");
      for (let i = 0; i < 32; i++) preview(`call-${i}`, "begin");
      annotate(rt, "call-0");
      annotate(rt, "call-0");
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["call-0"]);
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({ running: true, state: "acting" });
      preview("last", "begin");
      preview("overflow", "begin");
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({ running: false, lastError: "live_tool_limit" });
    });

    it("ignores an old send failure while the next call is still running", async () => {
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      const old = deferred<void>();
      const current = deferred<void>();
      const pending = vi.spyOn(rt.session, "sendToolResult").mockImplementationOnce(async () => {
        await old.promise;
        throw new Error("late failure");
      });
      annotate(rt, "sending");
      await drain();
      expect(pending).toHaveBeenCalledOnce();
      await coordinator.liveRunner.interrupt(id, "vad_speech_onset");
      const overlay = vi.spyOn(coordinator, "upsertAnnotations").mockImplementationOnce(async () => {
        await current.promise;
        return { ok: true, count: 1, geometryEpoch: 4 };
      });
      annotate(rt, "current");
      await drain();
      expect(overlay).toHaveBeenCalledOnce();
      old.resolve();
      await drain();
      expect(coordinator.liveRunner.getStatus(id)).toMatchObject({ state: "acting", sendFailures: 0 });
      current.resolve();
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["current"]);
    });

    it("bounds retired overlay work and wakes only the latest turn after repeated interruptions", async () => {
      const { coordinator, handles, open } = liveHarness();
      const { id } = await open();
      await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
      const rt = handles[0]!;
      const gates = [deferred<void>(), deferred<void>()];
      const called: string[] = [];
      vi.spyOn(coordinator, "upsertAnnotations").mockImplementation(async (_id, body) => {
        const gate = gates[called.length];
        called.push(body.annotations[0]!.id);
        if (gate) await gate.promise;
        return { ok: true, count: 1, geometryEpoch: 4 };
      });
      for (let i = 0; i < 8; i++) {
        annotate(rt, String(i));
        await drain();
        await coordinator.liveRunner.interrupt(id, "vad_speech_onset");
      }
      annotate(rt, "last");
      await drain();
      expect(called).toEqual(["0", "1"]);
      gates[1]!.resolve();
      await drain();
      expect(called).toEqual(["0", "1", "last"]);
      gates[0]!.resolve();
      await drain();
      expect(rt.toolResults.map((x) => x.callId)).toEqual(["last"]);
    });
  });

  it("forwards the first utterance, cancels only the old turn on speech and keeps physical takeover latched", async () => {
    const { coordinator, handles, ipc, open } = liveHarness();
    const { id } = await open();
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const rt = handles[0]!;
    const audio = () => coordinator.pushLiveAudioChunk(id, { sampleRateHz: 16000, pcm16Base64: "AAA=" });
    for (let i = 0; i < 5; i++) {
      expect(audio()).toBe(true);
      if (!i) await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    }
    expect(rt.audioChunks).toHaveLength(5);
    expect(rt.interrupts).toEqual([]);
    rt.emit({ type: "action", phase: "begin", callId: "old", toolName: "computer_annotate" });
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "queued",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.3, ny: 0.4 },
    });
    await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "old",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.8, ny: 0.4 },
    });
    expect(audio()).toBe(true);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("listening");
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(ipc.overlayUpserts).toHaveLength(0);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "new",
      toolName: "computer_annotate",
      args: { kind: "circle", nx: 0.7, ny: 0.5 },
    });
    await vi.waitFor(() => expect(ipc.overlayUpserts).toHaveLength(1));
    await coordinator.triggerBargeIn(id, "physical_preempt", HUMAN_ACTOR);
    rt.emit({ type: "interrupted", source: "server", reason: "barge_in" });
    await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    expect(audio()).toBe(false);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("paused");
    await expect(coordinator.liveRunner.executeAction(id, "computer_annotate", {})).rejects.toMatchObject({
      code: "live_loop_not_running",
    });
  });

  it("keeps interleaved user corrections and assistant progress separate across a long reply", async () => {
    const { coordinator, handles, open } = liveHarness();
    const { id } = await open();
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const rt = handles[0]!;
    const status = () => coordinator.getLiveLoopStatus(id, HUMAN_ACTOR);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "Saved " });
    rt.emit({ type: "transcript_delta", role: "user", delta: "Use " });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "one " });
    rt.emit({ type: "transcript_delta", role: "user", delta: "blue" });
    expect(status()).toMatchObject({ lastAssistantText: "Saved one", lastTranscript: "Use blue" });
    rt.emit({ type: "transcript_delta", role: "user", delta: "Use blue instead", final: true });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "step" });
    expect(status().lastAssistantText).toBe("Saved one step");
    rt.emit({ type: "transcript_delta", role: "user", delta: `${"x".repeat(2100)}correction`, final: true });
    expect(status().lastTranscript).toHaveLength(2000);
    expect(status().lastTranscript).toMatch(/correction$/);
  });

  it("interrupts a thinking provider on local speech onset without waiting for speech output or pausing capture", async () => {
    const { coordinator, handles, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const voice = coordinator.openLiveAudio(id, liveRunId!, "speech", HUMAN_ACTOR, vi.fn());
    const rt = handles[0]!;
    Object.defineProperty(rt.session, "responseActive", { get: () => rt.interrupts.length === 0 });
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("listening");
    const samples = Int16Array.from({ length: 640 }, (_, i) => Math.sin((i * Math.PI) / 20) * 18000);
    for (let seq = 0; seq < 3; seq++) voice.push(seq, Buffer.from(samples.buffer).toString("base64"));
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(rt.audioChunks).toHaveLength(3);
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR)).toMatchObject({
      liveRunId,
      state: "listening",
      running: true,
    });
    voice.close();
  });

  it("clears queued speech at the next utterance even after the provider has finished sending", async () => {
    const { coordinator, handles, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const send = vi.fn();
    const voice = coordinator.openLiveAudio(id, liveRunId!, "turn", HUMAN_ACTOR, send);
    const rt = handles[0]!;
    const speak = () => {
      rt.emit({ type: "audio_delta", pcm16Base64: "AAA=", sampleRateHz: 24000 });
      rt.emit({ type: "turn_complete" });
      expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).state).toBe("listening");
    };
    speak();
    const samples = Int16Array.from({ length: 640 }, (_, i) => Math.sin((i * Math.PI) / 20) * 18000);
    voice.push(0, Buffer.from(samples.buffer).toString("base64"));
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "clear" }));
    expect(rt.audioChunks).toHaveLength(1);
    expect(rt.interrupts).toHaveLength(0);
    speak();
    await coordinator.sendLiveInstruction(
      id,
      { liveRunId: liveRunId!, commandId: "subsequent-text", text: "Now the second one" },
      HUMAN_ACTOR,
    );
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "clear" }));
    expect(rt.interrupts).toHaveLength(0);
    voice.close();
  });

  it("isolates the microphone and playback by operator and run, preserves a correction and clears playback immediately", async () => {
    const { coordinator, handles, enable, open } = liveHarness();
    const { id } = await open();
    const liveRunId = (await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR)).liveRunId!;
    const send = vi.fn();
    const attach = (actor = HUMAN_ACTOR) => coordinator.openLiveAudio(id, liveRunId, "ch1", actor, send);
    expect(() => attach({ ...HUMAN_ACTOR, actorId: "other" })).toThrow();
    const voice = attach();
    expect(() => attach()).toThrow();
    const rt = handles[0]!;
    const samples = Int16Array.from({ length: 640 }, (_, i) => Math.sin((i * Math.PI) / 20) * 18000);
    const pcm = Buffer.from(samples.buffer).toString("base64");
    voice.push(0, pcm);
    voice.push(0, pcm);
    expect(rt.audioChunks).toHaveLength(1);
    expect(rt.interrupts).toHaveLength(0);
    for (let i = 1; i <= 24; i++) voice.push(i, Buffer.alloc(1280).toString("base64"));
    rt.emit({ type: "audio_delta", pcm16Base64: Buffer.alloc(6400).toString("base64"), sampleRateHz: 24000 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "live.audio.output", seq: 1, liveRunId, channelId: "ch1" }),
    );
    voice.push(25, pcm);
    voice.push(26, pcm);
    expect(rt.audioChunks).toHaveLength(27);
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "clear" }));
    enable(false);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "closed" }));
    enable(true);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    voice.push(27, pcm);
    expect(handles[1]!.audioChunks).toHaveLength(0);
    expect(() => attach()).toThrow();
    voice.close();
  });

  it("lets the operator briefly interrupt Act without pinning input or overriding an explicit pause", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const gesture = () => coordinator.takeControl(id, HUMAN_ACTOR, { liveGesture: true });
    expect(gesture).toThrow(/Shared input/);
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    const click = () => coordinator.liveRunner.executeAction(id, "computer_act", { kind: "click", nx: 0.4, ny: 0.3 });
    await click();
    const first = coordinator.getSession(id).controller.leaseId;
    const lease = gesture();
    expect(coordinator.getSession(id).controller).toMatchObject({ leaseId: lease.id, liveGesture: true });
    expect(() => coordinator.renewLease(id, lease.id, HUMAN_ACTOR)).toThrow(/cannot be pinned/);
    await expect(click()).rejects.toMatchObject({ code: "control_busy" });
    coordinator.releaseControl(id, lease.id, HUMAN_ACTOR);
    await click();
    const agent = coordinator.getSession(id).controller;
    expect(agent.kind).toBe("agent");
    expect(agent.liveGesture).toBeUndefined();
    expect(agent.leaseId).not.toBe(first);
    const pause = vi.spyOn(coordinator, "triggerBargeIn");
    ipc.emit("physical.preempt", { kind: "physical_preempt", leaseId: first });
    expect(pause).not.toHaveBeenCalled();
    ipc.emit("physical.preempt", { kind: "physical_preempt", leaseId: agent.leaseId });
    await vi.waitFor(() => expect(coordinator.getSession(id).preempted).toBe(true));
    expect(gesture).toThrow(/Shared input/);
    const pinned = coordinator.takeControl(id, HUMAN_ACTOR);
    coordinator.resumeSession(id, HUMAN_ACTOR);
    expect(coordinator.getSession(id).controller.leaseId).toBe(pinned.id);
    expect(gesture).toThrow(/Shared input/);
    coordinator.releaseControl(id, pinned.id, HUMAN_ACTOR);
    ipc.emit("physical.preempt", { kind: "emergency_stop" });
    await vi.waitFor(() => expect(coordinator.getSession(id).preempted).toBe(true));
  });

  it("enforces operator consent, protects secure fields and cancels approvals on Live revocation", async () => {
    const { coordinator, ipc, enable, open } = liveHarness();
    const { id } = await open();
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const act = (args: Record<string, unknown>) => coordinator.liveRunner.executeAction(id, "computer_act", args);
    const click = () => act({ kind: "click", nx: 0.4, ny: 0.3 });
    const pointer = () => ipc.rpcCalls.filter((c) => c.method === "input.pointer");
    await expect(click()).rejects.toMatchObject({ code: "live_guide_mode_only" });
    await expect(
      coordinator.liveRunner.executeAction(id, "computer_handoff_bg", { targetId: "different" }),
    ).rejects.toMatchObject({ code: "live_target_confirmation_required" });
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    await expect(act({ kind: "click", nx: 0.3, ny: 0.2, observedFrameSeq: 1000000 })).rejects.toMatchObject({
      code: "stale_frame_nack",
    });
    const lease = coordinator.takeControl(id, HUMAN_ACTOR);
    await expect(click()).rejects.toMatchObject({ code: "control_busy" });
    coordinator.releaseControl(id, lease.id, HUMAN_ACTOR);
    await click();
    expect(pointer()[0]?.params.actorKind).toBe("agent");
    expect(coordinator.getSession(id).controller.kind).toBe("agent");
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, clickPacing: "confirm" } }, HUMAN_ACTOR);
    const stale = expect(click()).rejects.toMatchObject({ code: "stale_frame_nack" });
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    const pendingId = coordinator.getSession(id).pendingApproval!.approvalId;
    const beforeChange = coordinator.liveRunner.getLatestFrame(id)!.anchor.frameSeq;
    await vi.waitFor(() =>
      expect(coordinator.liveRunner.getLatestFrame(id)!.anchor.frameSeq).toBeGreaterThan(beforeChange),
    );
    coordinator.respondApproval(id, { approvalId: pendingId, decision: "approve" }, HUMAN_ACTOR);
    await stale;
    expect(pointer()).toHaveLength(1);

    // A stable image remains valid while the operator considers it.
    ipc.advanceFrameEachCall = false;
    const pending = click();
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    const approvalId = coordinator.getSession(id).pendingApproval!.approvalId;
    expect(ipc.overlayUpserts.at(-1)).toMatchObject({ annotations: [{ kind: "confirm_ring", id: approvalId }] });
    expect(pointer()).toHaveLength(1);
    coordinator.respondApproval(id, { approvalId, decision: "approve" }, HUMAN_ACTOR);
    await pending;
    expect(pointer()).toHaveLength(2);
    const cancelled = expect(click()).rejects.toMatchObject({ code: "approval_denied" });
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    enable(false);
    await cancelled;
    expect(coordinator.getSession(id).pendingApproval).toBeNull();
    expect(coordinator.getSession(id).controller.kind).toBe("none");
    expect(pointer()).toHaveLength(2);
    enable(true);
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    vi.spyOn(ipc, "cursorHitTest").mockResolvedValue({ role: "AXSecureTextField", isPassword: true, label: "" });
    await expect(click()).rejects.toMatchObject({ code: "sensitive_handoff_triggered" });
    expect(pointer()).toHaveLength(2);
  });

  it("applies the operator pace to consecutive automatic actions and cancels waiting input on takeover", async () => {
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, actionSpeed: "slow" } }, HUMAN_ACTOR);
    await coordinator.transferMode(id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const click = () => coordinator.liveRunner.executeAction(id, "computer_act", { kind: "click", nx: 0.3, ny: 0.5 });
    await vi.waitFor(() => expect(coordinator.liveRunner.getLatestFrame(id)).toBeTruthy());
    await click();
    const queued = click();
    await coordinator.triggerBargeIn(id, "physical_preempt", HUMAN_ACTOR);
    await expect(queued).rejects.toBeDefined();
    expect(ipc.rpcCalls.filter((x) => x.method === "input.pointer")).toHaveLength(1);
    expect(coordinator.getSession(id).preempted).toBe(true);
  });

  async function standardActions() {
    const { coordinator, ipc } = liveHarness();
    const actor: ComputerActor = {
      kind: "agent",
      actorId: "agent-1",
      agentPrincipal: {
        agentId: "agent-1",
        rootAgentId: "agent-1",
        workspaceId: "ws",
        hostId: "host",
        projectId: "project",
        parentAgentId: null,
        permissionMode: "auto",
        readOnly: false,
        depth: 0,
        allowedPeerHostIds: [],
        scopeFence: null,
        suiteName: null,
        profileName: null,
      },
    };
    const { id } = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "act", agentId: actor.actorId },
      HUMAN_ACTOR,
    );
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const correct = (operator = HUMAN_ACTOR, run = liveRunId!) =>
      coordinator.beginStandardCorrection(id, run, operator);
    const click = () =>
      coordinator.dispatchInput(
        id,
        { action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: SAMPLE_TARGET.geometryEpoch } },
        actor,
      );
    const pointer = () => ipc.rpcCalls.filter((x) => x.method === "input.pointer");
    const capture = () => coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
    return { coordinator, ipc, id, actor, correct, click, pointer, capture };
  }

  it("overlaps an authorized Standard permission check with speech but waits for a final before capture", async () => {
    const clock = vi.spyOn(Date, "now");
    const { coordinator, ipc, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    clock.mockReturnValue(Date.now() + 3000);
    const probe = deferred<Awaited<ReturnType<typeof ipc.permissionsStatus>>>();
    const check = vi.spyOn(ipc, "permissionsStatus").mockReturnValueOnce(probe.promise);
    const capture = vi.spyOn(ipc, "aiVisionFrame");
    const speak = (actor = HUMAN_ACTOR) => coordinator.triggerBargeIn(id, "vad_speech_onset", actor);
    await expect(speak({ ...HUMAN_ACTOR, actorId: "other" })).rejects.toMatchObject({ code: "forbidden" });
    expect(check).not.toHaveBeenCalled();
    await speak();
    await speak();
    expect(check).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    const frame = coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
    probe.resolve({ accessibility: true, screen_recording: false });
    await expect(frame).rejects.toMatchObject({ code: "computer_permissions_required" });
    expect(check).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    clock.mockReturnValue(Date.now() + 3000);
    await speak();
    await coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
    expect(check).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledOnce();
  });

  it("blocks Standard actions on speech onset before the final transcript", async () => {
    const { coordinator, id, click, pointer, capture } = await standardActions();
    await coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    expect(pointer()).toHaveLength(0);
    (await capture()).accepted();
    await click();
    expect(pointer()).toHaveLength(1);
  });

  it("keeps automation blocked when speech overtakes an in-flight Standard command", async () => {
    const { coordinator, id, click, pointer, correct, capture } = await standardActions();
    const { liveRunId } = coordinator.getLiveLoopStatus(id, HUMAN_ACTOR);
    const ongoing = { liveRunId: liveRunId!, pendingCommandId: "older-command" };
    const speak = (context: typeof ongoing) => coordinator.triggerBargeIn(id, "vad_speech_onset", HUMAN_ACTOR, context);
    await speak(ongoing);
    const delayed = correct();
    (await capture()).accepted(delayed, ongoing.pendingCommandId);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    expect(pointer()).toHaveLength(0);
    const fresh = correct();
    (await capture()).accepted(fresh, "fresh-command");
    await speak({ ...ongoing, liveRunId: "old-run" });
    await click();
    expect(pointer()).toHaveLength(1);
  });

  it("retires a Standard approval when the initiating operator corrects the instruction", async () => {
    const { coordinator, id, click, correct, pointer } = await standardActions();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, clickPacing: "confirm" } }, HUMAN_ACTOR);
    const pending = click().catch((e) => e);
    await vi.waitFor(() => expect(coordinator.getSession(id).pendingApproval).toBeTruthy());
    const approvalId = coordinator.getSession(id).pendingApproval!.approvalId;
    expect(() => correct({ ...HUMAN_ACTOR, actorId: "other" })).toThrow();
    expect(() => correct(HUMAN_ACTOR, "retired")).toThrow();
    expect(coordinator.getSession(id).pendingApproval?.approvalId).toBe(approvalId);
    correct();
    expect(coordinator.getSession(id).pendingApproval).toBeNull();
    expect(() => coordinator.respondApproval(id, { approvalId, decision: "approve" }, HUMAN_ACTOR)).toThrow();
    expect(await pending).toMatchObject({ code: "approval_denied" });
    expect(pointer()).toHaveLength(0);
  });

  it("blocks a Standard click still in hit testing and admits fresh work after a correction", async () => {
    const { ipc, click, correct, pointer, capture } = await standardActions();
    const gate = deferred<void>();
    const probe = vi.spyOn(ipc, "cursorHitTest").mockImplementationOnce(async () => {
      await gate.promise;
      return { role: "AXButton", isPassword: false, label: "Preview" };
    });
    const pending = click().catch((e) => e);
    try {
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      correct();
    } finally {
      gate.resolve();
    }
    expect(await pending).toMatchObject({ code: "cancelled" });
    expect(pointer()).toHaveLength(0);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    (await capture()).accepted();
    await click();
    expect(pointer()).toHaveLength(1);
  });

  it("keeps the driver's outcome for already dispatched input and cancels the next paced action", async () => {
    const { coordinator, ipc, click, correct, pointer, id } = await standardActions();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, actionSpeed: "slow" } }, HUMAN_ACTOR);
    const gate = deferred<void>();
    const dispatch = ipc.inputPointer.bind(ipc);
    const sent = vi.spyOn(ipc, "inputPointer").mockImplementationOnce(async (params) => {
      await gate.promise;
      return dispatch(params);
    });
    const first = click();
    try {
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
      const queued = click().catch((e) => e);
      correct();
      expect(await queued).toMatchObject({ code: "cancelled" });
    } finally {
      gate.resolve();
    }
    expect(await first).toMatchObject({ status: "confirmed" });
    expect(pointer()).toHaveLength(1);
    expect(coordinator.getSession(id).preempted).toBeFalsy();
  });

  it("retires only automated drawings and ignores an old receipt even when the new drawing reuses its id", async () => {
    const { id, coordinator, ipc, actor, correct, capture } = await standardActions();
    const draw = (key: string, who = actor) =>
      coordinator.upsertAnnotations(id, { annotations: [{ id: key, kind: "circle", nx: 0.5, ny: 0.5 }] }, who);
    await draw("manual", HUMAN_ACTOR);
    await draw("old");
    const gate = deferred<void>();
    vi.spyOn(ipc, "overlayAnnotationsUpsert").mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: true };
    });
    const pending = draw("retiring").catch((e) => e);
    try {
      const correction = correct();
      expect(ipc.overlayClears).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ids: ["old"] }),
          expect.objectContaining({ ids: ["retiring"] }),
        ]),
      );
      await expect(draw("not-yet")).rejects.toMatchObject({ code: "cancelled" });
      (await capture()).accepted(correction);
      await draw("retiring");
    } finally {
      gate.resolve();
    }
    expect(await pending).toMatchObject({ code: "cancelled" });
    expect(ipc.overlayClears).toHaveLength(2);
    expect(await coordinator.clearAnnotations(id, ["old"], HUMAN_ACTOR)).toMatchObject({ cleared: 0 });
    expect(await coordinator.clearAnnotations(id, ["manual", "retiring"], HUMAN_ACTOR)).toMatchObject({ cleared: 2 });
  });

  it("retires the old observation while keeping the Standard input and subsequent protected capture valid", async () => {
    const { id, coordinator, actor, correct } = await standardActions();
    const { liveRunId } = coordinator.getLiveLoopStatus(id, HUMAN_ACTOR);
    const capture = () => coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
    const mark = (observedFrameSeq: number) =>
      coordinator.upsertAnnotations(id, { annotations: [], observedFrameSeq }, actor);
    const old = await capture();
    const turn = correct();
    old.assertCurrent();
    await expect(mark(old.frame.anchor.frameSeq)).rejects.toMatchObject({ code: "stale_frame_nack" });
    const fresh = await capture();
    fresh.accepted(turn);
    expect(turn.aborted).toBe(false);
    await expect(mark(fresh.frame.anchor.frameSeq)).resolves.toMatchObject({ ok: true });
  });

  it("keeps a click blocked between a steer acknowledgement and its native echo", async () => {
    const { click, correct, capture, pointer } = await standardActions();
    const signal = correct();
    const input = await capture();
    input.accepted(signal, "first", true);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    const next = correct();
    input.echoed();
    const latest = await capture();
    latest.accepted(next, "second", true);
    input.echoed();
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    expect(pointer()).toHaveLength(0);
    latest.echoed();
    await click();
    expect(pointer()).toHaveLength(1);
    correct();
    latest.echoed();
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
  });

  it("keeps Standard automation blocked through out-of-order ACKs and failed corrections until a fresh send", async () => {
    const { click, correct, capture, pointer } = await standardActions();
    const original = await capture();
    const first = correct();
    const next = correct();
    const late = await capture();
    original.accepted();
    late.accepted(first);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    const failed = await capture();
    failed.failed();
    failed.accepted(next);
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    expect(pointer()).toHaveLength(0);
    (await capture()).accepted();
    await click();
    expect(pointer()).toHaveLength(1);
  });

  it("leaves manual input available and does not give a blocked Agent control", async () => {
    const { coordinator, correct, click, id, pointer, actor } = await standardActions();
    correct();
    await expect(click()).rejects.toMatchObject({ code: "cancelled" });
    await expect(coordinator.act(id, { op: "click", token: "old" }, actor)).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(coordinator.getSession(id).controller.kind).toBe("none");
    const lease = coordinator.takeControl(id, HUMAN_ACTOR);
    await coordinator.dispatchInput(
      id,
      { leaseId: lease.id, action: { kind: "click", nx: 0.4, ny: 0.5, geometryEpoch: SAMPLE_TARGET.geometryEpoch } },
      HUMAN_ACTOR,
    );
    expect(pointer()).toHaveLength(1);
    expect(coordinator.getSession(id).controller.kind).toBe("human");
  });

  it("does not let a Standard correction interrupt a direct realtime session", async () => {
    const { coordinator, open, handles } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    expect(() => coordinator.beginStandardCorrection(id, liveRunId!, HUMAN_ACTOR)).toThrow(
      expect.objectContaining({ code: "live_provider_changed" }),
    );
    expect(handles[0]!.interrupts).toHaveLength(0);
  });

  async function feedbackRun(keyed = false) {
    const { coordinator, handles, open } = liveHarness(undefined, keyed ? { OPENAI_API_KEY: "test-token" } : undefined);
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const rt = handles[0]!;
    const sent = vi.spyOn(rt.session, "sendText");
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const send = async (commandId: string) => {
      await coordinator.sendLiveInstruction(id, { liveRunId: liveRunId!, text: "Question", commandId }, HUMAN_ACTOR);
      return sent.mock.calls.at(-1)?.[1]?.requestId;
    };
    return { coordinator, id, rt, now, send, status: () => coordinator.getLiveLoopStatus(id, HUMAN_ACTOR) };
  }

  it("also retires a pending response on a typed correction without repeating a replay", async () => {
    const { rt, send } = await feedbackRun(true);
    await send("initial");
    Object.defineProperty(rt.session, "responseActive", { value: true });
    await send("update");
    await send("update");
    expect(rt.interrupts).toEqual(["barge_in"]);
    expect(rt.session.sendText).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("correlates interleaved feedback once per request, reversed = %s", async (reversed) => {
    const { rt, now, send, status } = await feedbackRun(true);
    const a = await send("private-command-A");
    now.mockReturnValue(80);
    const b = await send("private-command-B");
    expect(a).toHaveLength(36);
    expect(b).not.toBe(a);
    expect(a).not.toContain("private-command");
    const first = { responseId: "one", requestId: reversed ? b : a };
    const second = { responseId: "two", requestId: reversed ? a : b };
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "Yes", ...first });
    rt.emit({ type: "audio_delta", pcm16Base64: "AQA=", sampleRateHz: 24000, ...first });
    rt.emit({ type: "turn_complete", ...first });
    rt.emit({ type: "turn_complete", ...first });
    now.mockReturnValue(240);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "Second", responseId: second.responseId });
    now.mockReturnValue(500);
    rt.emit({ type: "turn_complete", ...second });
    expect(status()).toMatchObject({
      responsesReceived: 2,
      firstFeedbackMs: reversed ? 240 : 160,
      timings: { feedback: { samples: 2, p50Ms: reversed ? 40 : 120, p95Ms: reversed ? 240 : 160 } },
      feedbackCoverage: { matched: 2, estimated: 0, pending: 0, cancelled: 0, missing: 0 },
    });
    expect(JSON.stringify(status())).not.toContain(a);
    expect(JSON.stringify(status())).not.toContain("private-command");
  });

  it.each([false, true])("ignores previous response tails across the next input, tagged = %s", async (tagged) => {
    const { rt, now, send, status } = await feedbackRun(tagged);
    const a = await send("first");
    const first = tagged ? { requestId: a, responseId: "one" } : {};
    now.mockReturnValue(35);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "First", ...first });
    now.mockReturnValue(80);
    const b = await send("second");
    now.mockReturnValue(100);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: " tail", ...first });
    rt.emit({ type: "turn_complete", ...(tagged ? { responseId: "one" } : {}) });
    if (tagged) {
      rt.emit({ type: "turn_complete" });
      rt.emit({ type: "interrupted", source: "server", reason: "user_cancel", ...first });
      rt.emit({ type: "turn_complete", responseId: "unrelated" });
      rt.emit({ type: "transcript_delta", role: "assistant", delta: "unrelated" });
    }
    expect(status().feedbackCoverage).toMatchObject({ matched: 1, pending: 1, missing: 0, cancelled: 0 });
    now.mockReturnValue(230);
    rt.emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "Second",
      ...(tagged ? { requestId: b, responseId: "two" } : {}),
    });
    expect(status().timings?.feedback).toEqual({ samples: 2, p50Ms: 35, p95Ms: 150 });
  });

  it("waits for a transport boundary after a weak cancellation, then resumes serial measurement", async () => {
    const { coordinator, id, rt, now, send, status } = await feedbackRun();
    await send("first");
    await coordinator.liveRunner.interrupt(id, "physical_preempt");
    coordinator.liveRunner.resume(id);
    now.mockReturnValue(80);
    await send("second");
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "stale" });
    rt.emit({ type: "turn_complete" });
    expect(status().feedbackCoverage).toMatchObject({ cancelled: 1, matched: 0, pending: 1 });
    now.mockReturnValue(240);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "fresh" });
    expect(status().timings?.feedback).toEqual({ samples: 1, p50Ms: 160, p95Ms: 160 });
  });

  it("bounds pending inputs and rejects an answer that lacks the echoed token", async () => {
    const { rt, send, status } = await feedbackRun(true);
    for (let i = 0; i < 66; i++) await send(`input-${i}`);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "unlabelled", responseId: "unknown" });
    rt.emit({ type: "turn_complete", responseId: "unknown" });
    expect(status().feedbackCoverage).toMatchObject({ matched: 0, missing: 2, pending: 64 });
    expect(status().timings?.feedback).toBeUndefined();
  });

  it("accepts only usable feedback and recovers after an ambiguous, merged weak turn", async () => {
    const { rt, now, send, status } = await feedbackRun();
    await send("one");
    now.mockReturnValue(80);
    await send("two");
    now.mockReturnValue(120);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "merged" });
    rt.emit({ type: "turn_complete" });
    rt.emit({ type: "turn_complete" });
    expect(status().responsesReceived).toBe(1);
    expect(status().feedbackCoverage).toMatchObject({ missing: 2, matched: 0, pending: 0 });
    expect(status().timings?.feedback).toBeUndefined();
    now.mockReturnValue(300);
    await send("three");
    now.mockReturnValue(350);
    rt.emit({ type: "action", phase: "begin", callId: "partial", toolName: "computer_annotate" });
    now.mockReturnValue(400);
    rt.emit({ type: "action", phase: "cancelled", callId: "partial", toolName: "computer_annotate" });
    rt.emit({ type: "action", phase: "ready", callId: "queued", toolName: "computer_annotate" });
    rt.emit({ type: "action", phase: "cancelled", callId: "queued", toolName: "computer_annotate" });
    await Promise.resolve();
    now.mockReturnValue(420);
    for (const pcm16Base64 of ["", "AQ==", "???"]) rt.emit({ type: "audio_delta", pcm16Base64, sampleRateHz: 24000 });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: " " });
    rt.emit({ type: "transcript_delta", role: "user", delta: "user" });
    expect(status().firstFeedbackMs).toBeUndefined();
    now.mockReturnValue(520);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "visible" });
    rt.emit({ type: "turn_complete" });
    now.mockReturnValue(560);
    await send("four");
    now.mockReturnValue(680);
    rt.emit({ type: "audio_delta", pcm16Base64: "AQA=", sampleRateHz: 24000 });
    rt.emit({ type: "turn_complete" });
    expect(status()).toMatchObject({
      firstFeedbackMs: 120,
      timings: { feedback: { samples: 2, p50Ms: 120, p95Ms: 220 } },
      feedbackCoverage: { matched: 2, estimated: 2, missing: 2, pending: 0 },
    });
  });

  it("never attributes cancelled, expired or prior-generation replies to a fresh instruction", async () => {
    const { coordinator, id, rt, now, send, status } = await feedbackRun(true);
    const requestId = await send("aborted");
    await coordinator.liveRunner.interrupt(id, "physical_preempt");
    coordinator.liveRunner.resume(id);
    now.mockReturnValue(120);
    const expired = await send("expired");
    now.mockReturnValue(120_121);
    expect(status().feedbackCoverage).toMatchObject({ cancelled: 1, missing: 1, pending: 0 });
    const current = await send("current");
    now.mockReturnValue(120_151);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "a", responseId: "one", requestId });
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "b", responseId: "two", requestId: expired });
    expect(status().timings?.feedback).toBeUndefined();
    now.mockReturnValue(120_321);
    rt.emit({ type: "transcript_delta", role: "assistant", delta: "c", responseId: "three", requestId: current });
    expect(status().timings?.feedback).toEqual({ samples: 1, p50Ms: 200, p95Ms: 200 });
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    rt.emit({ type: "turn_complete", responseId: "three", requestId: current });
    expect(status()).toMatchObject({
      responsesReceived: 0,
      feedbackCoverage: { matched: 0, pending: 0, missing: 0, cancelled: 0 },
    });
    expect(status().firstFeedbackMs).toBeUndefined();
  });

  it("includes the pre-capture wait in Standard feedback and retires timings with the run", async () => {
    const { coordinator, open } = liveHarness();
    const { id } = await open();
    const start = () => coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const { liveRunId } = await start();
    const now = vi.spyOn(performance, "now").mockReturnValue(900);
    const capture = await coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId, 50);
    capture.timing("steerWait", 850);
    capture.accepted();
    now.mockReturnValue(1000);
    capture.responded();
    expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
      lastCaptureMs: 0,
      firstFeedbackMs: 950,
      timings: { steerWait: { samples: 1, p50Ms: 850 }, feedback: { samples: 1, p50Ms: 950 } },
    });
    await start();
    capture.timing("turnElapsed", 1200);
    expect(coordinator.liveRunner.getStatus(id).timings).toBeUndefined();
  });

  it("times a new message after a native input echo as an estimate, retiring only older Standard inputs", async () => {
    const { coordinator, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const input = async () => {
      const capture = await coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
      capture.accepted();
      return capture;
    };
    const old = await input();
    now.mockReturnValue(50);
    const correction = await input();
    now.mockReturnValue(60);
    await input();
    now.mockReturnValue(180);
    correction.responded(true);
    old.responded();
    expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
      firstFeedbackMs: 130,
      feedbackCoverage: { matched: 1, estimated: 1, missing: 1, pending: 1 },
    });
  });

  it("does not time a merged Standard steer against only the newest instruction", async () => {
    const { coordinator, open } = liveHarness();
    const { id } = await open();
    const { liveRunId } = await coordinator.startLiveLoop(id, { provider: "standard_agent" }, HUMAN_ACTOR);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const input = async () => {
      const capture = await coordinator.liveRunner.prepareAgentFrame(id, liveRunId!, HUMAN_ACTOR.actorId);
      capture.accepted();
      return capture;
    };
    const a = await input();
    now.mockReturnValue(80);
    const b = await input();
    now.mockReturnValue(120);
    b.responded();
    a.responded();
    expect(coordinator.liveRunner.getStatus(id).firstFeedbackMs).toBeUndefined();
    now.mockReturnValue(160);
    const c = await input();
    now.mockReturnValue(320);
    c.responded();
    c.responded();
    expect(coordinator.liveRunner.getStatus(id)).toMatchObject({
      feedbackCoverage: { matched: 1, estimated: 1, missing: 2, pending: 0 },
      timings: { feedback: { samples: 1, p50Ms: 160, p95Ms: 160 } },
    });
  });

  it("accepts realtime text once for the initiating operator and run, including concurrent delivery retries", async () => {
    const { coordinator, handles, open } = liveHarness();
    const { id } = await open();
    const status = await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    const input = { liveRunId: status.liveRunId!, commandId: "live-text-1", text: "Move the legend to the right" };
    const sent = vi.spyOn(handles[0]!.session, "sendText");
    const send = () => coordinator.sendLiveInstruction(id, input, HUMAN_ACTOR);
    await expect(
      coordinator.sendLiveInstruction(id, input, { ...HUMAN_ACTOR, actorId: "someone-else" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await Promise.all([send(), send()]);
    expect(sent).toHaveBeenCalledExactlyOnceWith(input.text, { endOfTurn: true });
    await expect(
      coordinator.sendLiveInstruction(id, { ...input, text: "A different task" }, HUMAN_ACTOR),
    ).rejects.toMatchObject({ code: "command_conflict" });
    expect(coordinator.getLiveLoopStatus(id, HUMAN_ACTOR).instructionsSent).toBe(1);
    await coordinator.stopLiveLoop(id, HUMAN_ACTOR);
    await coordinator.startLiveLoop(id, {}, HUMAN_ACTOR);
    await expect(send()).rejects.toMatchObject({ code: "live_loop_not_running" });
  });

  it("runs zero-key standard_agent fallback on demand, with transcripts, annotations, and barge-in pause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-std-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());

    const session = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    ipc.advanceFrameEachCall = false; // Constant frameSeq to test deduplication
    ipc.frameSeq = 50;

    const started = await coordinator.startLiveLoop(session.id, { provider: "auto", maxFps: 15 }, HUMAN_ACTOR);
    expect(started.running).toBe(true);
    expect(started.state).toBe("listening");
    expect(started.requestedProvider).toBe("auto");
    expect(started.effectiveProvider).toBe("standard_agent");
    expect(started.degradedReason).toBe("no_realtime_api_key_using_standard_mode");
    expect(started.activeKeySlot).toBe("none");

    // An idle standard conversation never polls or sends images.
    await new Promise((r) => setTimeout(r, 120));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      framesCaptured: 0,
      framesSent: 0,
      lastFrameSeq: null,
    });
    ipc.frameSeq = 51;
    const requested = await coordinator.liveRunner.prepareAgentFrame(
      session.id,
      started.liveRunId!,
      HUMAN_ACTOR.actorId,
    );
    expect(requested.frame.anchor.frameSeq).toBe(51);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR)).toMatchObject({
      framesCaptured: 1,
      framesSent: 0,
      lastFrameSeq: 51,
    });

    // Audio chunks & transcripts update cleanly
    expect(
      coordinator.pushLiveAudioChunk(session.id, {
        pcm16Base64: Buffer.alloc(640).toString("base64"),
        sampleRateHz: 16_000,
      }),
    ).toBe(true);
    expect(coordinator.pushLiveTranscript(session.id, { text: "Highlight the export button", final: true })).toBe(true);

    // Execute annotate in guide mode through runner
    await coordinator.liveRunner.executeAction(session.id, "computer_annotate", {
      id: "guide-1",
      kind: "circle",
      nx: 0.7,
      ny: 0.2,
      label: "Export",
    });
    expect(ipc.overlayUpserts.length).toBe(1);

    const status = coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR);
    expect(status.audioChunksReceived).toBe(1);
    expect(status.audioChunksSent).toBe(0);
    expect(status.lastTranscript).toBe("Highlight the export button");
    expect(status.actionsExecuted).toBe(1);

    // Barge-in transitions to paused
    await coordinator.triggerBargeIn(session.id, "manual", HUMAN_ACTOR);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    const stopped = await coordinator.stopLiveLoop(session.id, HUMAN_ACTOR);
    expect(stopped.running).toBe(false);
    expect(stopped.state).toBe("idle");
  });

  it("fails over automatically from primary to fallback key on 401/429 and enforces Coordinator tools + barge-in/physical_preempt/emergencyStop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-rt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const attemptedKeys: string[] = [];
    const createdHandles: MockRealtimeHandle[] = [];
    const adapterFactory: LiveRealtimeAdapterFactory = (kind: LiveRealtimeProviderKind) => ({
      kind,
      label: `Mock ${kind}`,
      async connect(config) {
        attemptedKeys.push(config.apiKey ?? "");
        if (config.apiKey === "dummy-primary-401") {
          throw Object.assign(new Error("401 Unauthorized: invalid_api_key"), { status: 401 });
        }
        if (config.apiKey === "dummy-primary-429") {
          throw Object.assign(new Error("429 insufficient_quota"), { status: 429 });
        }
        const handle = createMockRealtimeSession(config);
        createdHandles.push(handle);
        return handle.session;
      },
    });

    const ipc = new FakeIpcClient();
    const { repo } = createFakeRepo();
    const coordinator = new ComputerCoordinator({
      repo: repo as never,
      ipc: ipc as unknown as PersistentIpcClient,
      dataDir: dir,
      liveAdapterFactory: adapterFactory,
      liveCredentialsEnv: {},
      liveCredentialsEnvFilePath: null,
    });
    cleanups.push(() => coordinator.shutdown());

    coordinator.updateLiveCredentials(
      {
        preferredProvider: "auto",
        openaiPrimaryKey: "dummy-primary-401",
        openaiFallbackKey: "dummy-fallback-ok",
      },
      HUMAN_ACTOR,
    );

    const session = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    const started = await coordinator.startLiveLoop(session.id, { maxFps: 15 }, HUMAN_ACTOR);

    expect(attemptedKeys).toEqual(["dummy-primary-401", "dummy-fallback-ok"]);
    expect(started.running).toBe(true);
    expect(started.state).toBe("listening");
    expect(started.effectiveProvider).toBe("openai_realtime");
    expect(started.activeKeySlot).toBe("fallback");

    const rt = createdHandles[0]!;
    expect(rt.config.tools?.map((t) => t.name)).toEqual([
      "computer_annotate",
      "computer_clear_annotations",
      "computer_act",
      "computer_handoff_bg",
    ]);

    // Continuous frame + audio pump
    await vi.waitFor(() => expect(rt.frames.length).toBeGreaterThanOrEqual(1));
    expect(rt.frames[0]?.anchor?.geometryEpoch).toBe(4);
    expect(
      coordinator.pushLiveAudioChunk(session.id, {
        pcm16Base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
        sampleRateHz: 16_000,
      }),
    ).toBe(true);
    expect(rt.audioChunks).toHaveLength(1);

    // 1. Model calls computer_annotate -> succeeds via coordinator
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-ann-1",
      toolName: "computer_annotate",
      args: { id: "a1", kind: "arrow", nx: 0.2, ny: 0.2, toNx: 0.5, toNy: 0.5, label: "Click" },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-ann-1")).toBe(true));
    expect(rt.toolResults.find((r) => r.callId === "call-ann-1")?.isError).toBe(false);
    expect(ipc.overlayUpserts.length).toBe(1);

    // 2. Model calls computer_act in guide sub-mode -> MUST be rejected with live_guide_mode_only!
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-blocked",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-blocked")).toBe(true));
    const blockedResult = rt.toolResults.find((r) => r.callId === "call-act-blocked")!;
    expect(blockedResult.isError).toBe(true);
    expect(blockedResult.output).toMatchObject({ code: "live_guide_mode_only" });

    // 3. Switch to act sub-mode -> stale geometryEpoch rejected with stale_frame_nack; valid click executes!
    ipc.advanceFrameEachCall = false;
    await coordinator.transferMode(session.id, { mode: "live", liveSubMode: "act" }, HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-stale",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5, expectedGeometryEpoch: 999 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-stale")).toBe(true));
    expect(rt.toolResults.find((r) => r.callId === "call-act-stale")).toMatchObject({
      isError: true,
      output: { code: "stale_frame_nack" },
    });

    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-ok",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.5, ny: 0.5, expectedGeometryEpoch: 4 },
    });
    await vi.waitFor(() => expect(rt.toolResults.some((r) => r.callId === "call-act-ok")).toBe(true));
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-act-ok",
      toolName: "computer_act",
      args: { kind: "click", nx: 0.2, ny: 0.3 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(rt.toolResults.find((r) => r.callId === "call-act-ok")).toMatchObject({ isError: false });
    expect(ipc.rpcCalls.filter((c) => c.method === "input.pointer")).toHaveLength(1);
    expect(ipc.rpcCalls.some((c) => c.method === "input.pointer")).toBe(true);

    // 4. Barge-in interrupts realtime session immediately -> paused
    await coordinator.triggerBargeIn(session.id, "manual", HUMAN_ACTOR);
    expect(rt.interrupts).toContain("barge_in");
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    // Resume and test Rust physical.preempt notification
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("listening");
    ipc.emit("physical.preempt", { sessionId: session.id, reason: "physical_preempt" });
    await vi.waitFor(() => expect(rt.interrupts).toContain("physical_preempt"));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).state).toBe("paused");

    // Resume and test emergencyStop
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    await coordinator.emergencyStop(session.id, "user_kill_switch", HUMAN_ACTOR);
    expect(rt.interrupts).toContain("emergency_stop");
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).liveSubMode).toBe("guide");

    // Human resume only restores the desktop. Ignore model actions from the stopped run.
    coordinator.resumeSession(session.id, HUMAN_ACTOR);
    rt.emit({
      type: "action",
      phase: "ready",
      callId: "call-handoff-bg",
      toolName: "computer_handoff_bg",
      args: { reason: "Long background task" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.getLiveLoopStatus(session.id, HUMAN_ACTOR).running).toBe(false);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).mode).toBe("live");
    await coordinator.transferMode(session.id, { mode: "background" }, HUMAN_ACTOR);
    expect(coordinator.getSession(session.id, HUMAN_ACTOR).mode).toBe("background");

    // 5. Verify 429 quota failover as well
    coordinator.updateLiveCredentials(
      { openaiPrimaryKey: "dummy-primary-429", openaiFallbackKey: "dummy-fallback-ok" },
      HUMAN_ACTOR,
    );
    const live2 = await coordinator.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide" },
      HUMAN_ACTOR,
    );
    const started2 = await coordinator.startLiveLoop(live2.id, {}, HUMAN_ACTOR);
    expect(started2.activeKeySlot).toBe("fallback");
    expect(started2.running).toBe(true);

    // Close session stops loop automatically
    await coordinator.closeSession(live2.id, HUMAN_ACTOR);
    expect(coordinator.liveRunner.getStatus(live2.id).running).toBe(false);
  });

  it("enforces operator-only credentials, scopes Agent access and keeps dictation separate from Live audio", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-live-http-"));
    const workspaceDir = join(home, "repo");
    mkdirSync(workspaceDir, { recursive: true });
    const ipc = new FakeIpcClient();
    const config: HostConfig = {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      webDist: null,
      port: 0,
      host: "127.0.0.1",
      hostName: "live-runner-test",
    };

    const host = createHost(config, {
      adapters: [],
      probeOnStart: false,
      computerIpc: ipc as unknown as PersistentIpcClient,
    });
    const app = createApp(host);
    const server = createHttpServer(getRequestListener(app.fetch));
    const detachUpgrade = attachServerUpgrade(server, host);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      detachUpgrade();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await host.close();
      rmSync(home, { recursive: true, force: true });
    });

    // Enable Computer Live mode as local operator
    const settings = host.computer.getSettings();
    host.computer.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, HUMAN_ACTOR);

    // Create project, workspace, normal agent, and read-only agent
    const now = Date.now();
    const project = { id: "p-live", name: "Live Project", personal: false, createdAt: now };
    const workspace = {
      id: "ws-live-1",
      projectId: project.id,
      hostId: host.hostId,
      name: "live-ws",
      path: workspaceDir,
      branch: null,
      primary: false,
      worktree: false,
      role: null,
      unavailable: null,
      archived: false,
      createdAt: now,
    };
    const wsId = workspace.id;
    host.repo.write(() => {
      host.repo.saveProject(project);
      host.repo.saveWorkspace(workspace);
    });

    const createAgent = (id: string, permissionMode: "auto" | "read-only") => {
      const ts = Date.now();
      host.repo.write(() => {
        host.repo.saveAgent({
          id,
          workspaceId: wsId,
          executor: "codex",
          title: id,
          state: "idle",
          permissionMode,
          createdAt: ts,
          updatedAt: ts,
          archived: false,
          pinned: false,
          unread: false,
          attention: null,
          forkOf: null,
          nativeRef: null,
          model: null,
          effort: null,
          parentId: null,
        });
      });
      const token = host.agentAccess.issueSessionToken(id);
      if (!token) throw new Error(`Failed to issue agent token for ${id}`);
      return token;
    };

    const autoAgentToken = createAgent("agent-auto", "auto");
    const roAgentToken = createAgent("agent-ro", "read-only");
    const operatorToken = readFileSync(join(config.dataDir, "token"), "utf8").trim();
    const operatorHeaders = { authorization: `Bearer ${operatorToken}`, "content-type": "application/json" };
    const autoAgentHeaders = { authorization: `Ramulus-Agent ${autoAgentToken}`, "content-type": "application/json" };
    const roAgentHeaders = { authorization: `Ramulus-Agent ${roAgentToken}`, "content-type": "application/json" };

    // 1. Human operator PUT /live-credentials succeeds; GET returns masked only (zero raw secret!)
    const rawSecret = "sk-super-secret-live-key-7890";
    const putHuman = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, {
      method: "PUT",
      headers: operatorHeaders,
      body: JSON.stringify({ preferredProvider: "standard_agent", openaiPrimaryKey: rawSecret }),
    });
    expect(putHuman.status).toBe(200);
    const putText = await putHuman.text();
    expect(putText).not.toContain(rawSecret);
    expect(JSON.parse(putText)).toMatchObject({
      preferredProvider: "standard_agent",
      standardFallbackReady: true,
      openai: { configured: true, primaryMasked: "sk-…7890", source: "vault" },
    });

    // 2. Agent PUT /live-credentials MUST be rejected with 403!
    const putAgent = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, {
      method: "PUT",
      headers: autoAgentHeaders,
      body: JSON.stringify({ openaiPrimaryKey: "sk-agent-injected-0000" }),
    });
    expect(putAgent.status).toBe(403);

    // 3. Agent GET /live-credentials succeeds with masked keys only
    const getAgentCreds = await fetch(`${baseUrl}${ComputerRoutes.liveCredentials}`, { headers: autoAgentHeaders });
    expect(getAgentCreds.status).toBe(200);
    const agentCredsText = await getAgentCreds.text();
    expect(agentCredsText).not.toContain(rawSecret);
    expect(JSON.parse(agentCredsText).openai.primaryMasked).toBe("sk-…7890");

    // 4. Open Live session, start/status/stop live loop as Agent; read-only Agent blocked from start
    const opened = await host.computer.openSession(
      { targetId: SAMPLE_TARGET.id, mode: "live", liveSubMode: "guide", workspaceId: wsId, agentId: "agent-auto" },
      HUMAN_ACTOR,
    );

    const roStart = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStart(opened.id)}`, {
      method: "POST",
      headers: roAgentHeaders,
      body: JSON.stringify({ provider: "standard_agent" }),
    });
    expect(roStart.status).toBe(403);

    const agentStart = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStart(opened.id)}`, {
      method: "POST",
      headers: autoAgentHeaders,
      body: JSON.stringify({ provider: "standard_agent", maxFps: 10 }),
    });
    expect(agentStart.status).toBe(200);
    expect(await agentStart.json()).toMatchObject({
      sessionId: opened.id,
      running: true,
      state: "listening",
      effectiveProvider: "standard_agent",
    });

    const roStatus = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStatus(opened.id)}`, { headers: roAgentHeaders });
    expect(roStatus.status).toBe(200);
    expect((await roStatus.json()).running).toBe(true);

    // 5. Dictation metadata alone must not grant access to a Live audio channel.
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/voice/stream?computerSessionId=${encodeURIComponent(opened.id)}`,
    );
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    });
    const readyPromise = new Promise<void>((resolve, reject) => {
      ws.once("message", () => resolve());
      ws.once("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await readyPromise;
    const pong = new Promise<void>((resolve) => ws.once("pong", () => resolve()));
    ws.send(Buffer.alloc(640, 0));
    ws.ping();
    await pong;
    {
      const res = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStatus(opened.id)}`, { headers: operatorHeaders });
      const body = (await res.json()) as { audioChunksReceived: number; audioChunksSent: number };
      expect(body.audioChunksReceived).toBe(0);
      expect(body.audioChunksSent).toBe(0);
    }

    const agentStop = await fetch(`${baseUrl}${ComputerRoutes.liveLoopStop(opened.id)}`, {
      method: "POST",
      headers: autoAgentHeaders,
    });
    expect(agentStop.status).toBe(200);
    expect(await agentStop.json()).toMatchObject({ running: false, state: "idle" });
  });
});
