// Wave 5 Host backend verification suite:
// local offline STT manager, usage analytics & budget alerts,
// ChatGPT/Claude import, AES-256-GCM encrypted backup/restore, and approval riskView persistence.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  DataPortabilityRoutes,
  deviceProofPayload,
  type HostInvitation,
  KOKORO_EN_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  LOCAL_STT_MODELS,
  LocalVoiceStatus,
  QWEN_TTS_MODEL_ID,
  Routes,
  UsageRoutes,
  VOICE_CATALOG_ACCEPT,
  VOICE_KOKORO_ACCEPT,
  VOICE_TERMS_MAX,
  VOICE_VOCABULARY_ACCEPT,
  VoiceRoutes,
  VoiceTranscribeResult,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { createHost, type HostInstance, type HostOptions } from "./host.ts";
import { createApp } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";
import { LocalVoiceManager, VoiceError } from "./voice/stt-manager.ts";

interface Harness {
  dir: string;
  host: HostInstance;
  origin: string;
  server: Server;
  operator: Record<string, string>;
  adapter: ControlledAdapter;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function startHarness(opts: { hostOptions?: Partial<HostOptions>; now?: () => number } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wave5-"));
  const home = join(dir, "home");
  const dataDir = join(home, "host");
  const personalDir = join(dir, "personal");
  const adapter = createControlledAdapter("ramulus");

  const host = createHost(
    {
      home,
      dataDir,
      personalDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Wave5 Test Host",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      nativeUsage: { enabled: false },
      routes: [{ kind: "lan", origin: "https://127.0.0.1:4317" }],
      env: { ...process.env, RAMULUS_VAULT_FILE_ONLY: "1", PATH: "" },
      runtime: { ...(opts.now ? { now: opts.now } : {}) },
      ...opts.hostOptions,
    },
  );
  await host.executors.refresh();

  const app = createApp(host);
  const server = await new Promise<Server>((resolvePromise) => {
    const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolvePromise(s as Server));
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  host.setBoundPort(port);

  const harness: Harness = {
    dir,
    host,
    origin: `http://127.0.0.1:${port}`,
    server,
    operator: { authorization: `Ramulus-Host ${host.token}` },
    adapter,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop();
    if (h) await h.close().catch(() => {});
  }
});

async function redeemDevice(
  devices: HostInstance["devices"],
  invite: HostInvitation | null,
  name: string,
): Promise<string> {
  if (!invite) throw new Error("Missing invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name,
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = devices.redeem({ ...input, proof }, false);
  if (!grant) throw new Error("Failed to redeem invite");
  return input.deviceToken;
}

describe("Wave 5 Host Backend", () => {
  describe("2. Local Offline STT & Multi-Engine TTS Manager (Sherpa-ONNX + Edge Neural)", () => {
    it.each(["whisper-tiny", "whisper-base", "whisper-turbo", "fun-asr-nano"])(
      "migrates %s without resetting voice preferences or deleting its files",
      async (retiredId) => {
        const h = await startHarness({ hostOptions: { voiceAutoInstallRuntime: false } });
        const status = h.host.voice.getStatus();
        const legacyDir = join(
          status.modelsDir,
          retiredId === "fun-asr-nano" ? "sherpa-onnx-funasr-nano-int8-2025-12-30" : `sherpa-onnx-${retiredId}`,
        );
        mkdirSync(legacyDir, { recursive: true });
        writeFileSync(join(legacyDir, "model.onnx"), "preserve");
        const stored = {
          ...h.host.voice.getConfig(),
          activeModelId: retiredId,
          sttProvider: "local_model",
          language: "zh",
          mirror: "cn_mirror",
          terms: [{ term: "Codex" }],
          ttsProvider: "edge_neural",
          ttsRate: 1.25,
          ttsEdgeVoice: "zh-CN-YunxiNeural",
        };
        h.host.repo.setKv("voice_config", stored, Date.now());

        expect(h.host.voice.getConfig()).toEqual({ ...stored, activeModelId: "sensevoice-small-int8" });
        expect(h.host.voice.getStatus().models.map((model) => model.id)).not.toContain(retiredId);
        const fromOlderHost = LocalVoiceStatus.parse({
          ...status,
          config: stored,
          models: [...status.models, { ...status.models[0], id: retiredId, installed: true, active: true }],
        });
        expect(fromOlderHost.models).toEqual(status.models);
        expect(fromOlderHost.config).toEqual({ ...stored, activeModelId: null });
        expect(
          VoiceTranscribeResult.parse({
            engine: "sherpa_onnx",
            modelId: retiredId,
            text: "test",
            language: "en",
            durationMs: 100,
          }),
        ).toMatchObject({ modelId: null, text: "test" });

        const select = await fetch(h.origin + VoiceRoutes.config, {
          method: "PUT",
          headers: { ...h.operator, "content-type": "application/json" },
          body: JSON.stringify({ activeModelId: retiredId }),
        });
        expect(select.status).toBe(400);

        const response = await fetch(h.origin + VoiceRoutes.downloadModel(retiredId), {
          method: "POST",
          headers: { ...h.operator, "content-type": "application/json" },
          body: "{}",
        });
        expect(response.status).toBe(404);
        expect((await response.json()).error.code).toBe("unknown_model");
        expect(readFileSync(join(legacyDir, "model.onnx"), "utf8")).toBe("preserve");
        h.host.voice.updateConfig({ language: "en" });
        expect(h.host.repo.getKv("voice_config")).toEqual({
          ...stored,
          language: "en",
          activeModelId: "sensevoice-small-int8",
        });
      },
    );

    it("advertises MLX only from Apple Silicon Hosts and rejects explicit unavailable models", async () => {
      const h = await startHarness();
      for (const [platform, arch, osRelease, available] of [
        ["darwin", "arm64", "23.0.0", true],
        ["darwin", "arm64", "22.6.0", false],
        ["darwin", "x64", "25.0.0", false],
        ["linux", "arm64", "6.1.0", false],
      ] as const) {
        const manager = new LocalVoiceManager({
          repo: h.host.repo,
          modelsDir: join(h.dir, "models"),
          platform,
          arch,
          osRelease,
        });
        const { ttsModels } = manager.getStatus();
        expect(ttsModels.some((model) => model.id === QWEN_TTS_MODEL_ID)).toBe(available);
        expect(ttsModels.filter((model) => model.recommended).map((model) => model.id)).toEqual([
          KOKORO_TTS_MODEL_ID,
          KOKORO_EN_TTS_MODEL_ID,
        ]);
        if (!available) {
          await expect(manager.downloadTtsModel(QWEN_TTS_MODEL_ID)).rejects.toMatchObject({ code: "unknown_model" });
        }
        await expect(
          manager.synthesizeSpeech({ text: "Test", provider: "local_neural", modelId: QWEN_TTS_MODEL_ID }),
        ).rejects.toMatchObject({ code: "tts_model_not_installed" });
        await manager.close();
      }
    });
    it("downloads models atomically with SHA-256 verification, runs Sherpa SenseVoice JSON parsing, and serves Edge/Local TTS routes", async () => {
      const payload = Buffer.from("fake-sherpa-archive-payload");
      const expectedSha = createHash("sha256").update(payload).digest("hex");
      const downloadedUrls: string[] = [];

      const mockFetch = (async (input: RequestInfo | URL) => {
        downloadedUrls.push(String(input));
        return new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      }) as typeof fetch;

      const fakeExtract = async (_archive: string, destDir: string) => {
        mkdirSync(destDir, { recursive: true });
        writeFileSync(join(destDir, "model.int8.onnx"), Buffer.from("onnx-weights"));
        writeFileSync(join(destDir, "tokens.txt"), "a 0\nb 1\n");
        writeFileSync(join(destDir, "voices.bin"), Buffer.from("voices"));
      };

      const synthCalls: Array<{ text: string; voice: string; rate: number }> = [];
      const h = await startHarness({
        hostOptions: {
          voiceFetch: mockFetch,
          voiceExtractArchive: fakeExtract,
          voiceAutoInstallRuntime: false,
          voiceEdgeSynthesize: async ({ text, voice, rate }) => {
            synthCalls.push({ text, voice, rate });
            return {
              bytes: Buffer.from([0xff, 0xf3, 0x64, 0xc4, 0x00, 0x01]),
              mime: "audio/mpeg",
              provider: "edge_neural",
              voice,
            };
          },
        },
      });

      // Older Desktop renderers send a 133-byte Accept value, which triggers a browser preflight.
      const preflight = await fetch(h.origin + VoiceRoutes.status, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:5173",
          "access-control-request-method": "GET",
          "access-control-request-headers": "accept,authorization",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-headers")?.split(/,\s*/)).toEqual(
        expect.arrayContaining(["accept", "authorization"]),
      );
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

      // Initially no models are installed; transcription returns clean structured 503 error.
      const statusBefore = h.host.voice.getStatus();
      const legacy = (await (await fetch(h.origin + VoiceRoutes.status, { headers: h.operator })).json()) as {
        models: unknown[];
        config: object;
      };
      expect(legacy.models).toEqual([expect.objectContaining({ id: "sensevoice-small-int8" })]);
      expect(legacy.config).not.toHaveProperty("terms");
      const current = (await (
        await fetch(h.origin + VoiceRoutes.status, { headers: { ...h.operator, accept: VOICE_CATALOG_ACCEPT } })
      ).json()) as { models: unknown[]; config: object };
      expect(current.models).toEqual(
        ["sensevoice-small-int8", "x-asr-160ms", "qwen3-asr-0.6b"].map((id) => expect.objectContaining({ id })),
      );
      expect(current.config).toHaveProperty("terms");
      const latest = await (
        await fetch(h.origin + VoiceRoutes.status, {
          headers: { ...h.operator, accept: VOICE_KOKORO_ACCEPT },
        })
      ).json();
      expect(latest.ttsModels).toContainEqual(
        expect.objectContaining({ id: KOKORO_EN_TTS_MODEL_ID, defaultSpeakerId: 3 }),
      );
      for (const previous of [legacy, current]) {
        expect(previous).not.toMatchObject({
          ttsModels: expect.arrayContaining([expect.objectContaining({ id: KOKORO_EN_TTS_MODEL_ID })]),
        });
      }
      const badChunk = await fetch(h.origin + VoiceRoutes.preview, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ session: crypto.randomUUID(), index: 0, final: false, pcm: "AA==" }),
      });
      expect(badChunk.status).toBe(400);
      expect(statusBefore.models.length).toBe(LOCAL_STT_MODELS.length);
      expect(statusBefore.models.every((m) => !m.installed)).toBe(true);
      await expect(
        h.host.voice.transcribeAudio({ bytes: Buffer.from("RIFF....WAVE"), mime: "audio/wav", fileName: "test.wav" }),
      ).rejects.toThrow(VoiceError);

      // Without a local download, never disclose the text to an online provider by default.
      expect(current.config).toMatchObject({
        ttsProvider: "local_neural",
        ttsLocalModelId: KOKORO_TTS_MODEL_ID,
        ttsLocalSpeakerId: 3,
      });
      const notInstalled = await fetch(h.origin + VoiceRoutes.synthesize, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ text: "离线测试" }),
      });
      expect(notInstalled.status).toBe(503);
      expect((await notInstalled.json()).error.code).toBe("tts_model_not_installed");
      expect(synthCalls).toHaveLength(0);

      // Explicitly selected Edge remains available and survives unrelated settings updates.
      h.host.voice.updateConfig({ ttsProvider: "edge_neural" });
      const ttsRes = await fetch(h.origin + VoiceRoutes.synthesize, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ text: "本机 Ramulus 的 AGY 模型目录测试" }),
      });
      expect(ttsRes.status).toBe(200);
      expect(ttsRes.headers.get("content-type")).toBe("audio/mpeg");
      expect(ttsRes.headers.get("x-ramulus-tts-provider")).toBe("edge_neural");
      expect(ttsRes.headers.get("x-ramulus-tts-voice")).toBe("zh-CN-XiaoxiaoNeural");
      expect((await ttsRes.arrayBuffer()).byteLength).toBe(6);
      expect(synthCalls[0]?.voice).toBe("zh-CN-XiaoxiaoNeural");

      // Test SHA-256 verification + Sherpa SenseVoice JSON stdout parsing with `--tokens=` & `--sense-voice-use-itn=true`
      const pinnedSpec = { ...LOCAL_STT_MODELS[0]!, sha256: expectedSha };
      const fakeSherpaBin = join(h.dir, "sherpa-onnx-offline");
      writeFileSync(fakeSherpaBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const execCalls: Array<{ file: string; args: readonly string[] }> = [];

      const voiceMgr = new LocalVoiceManager({
        repo: h.host.repo,
        modelsDir: join(h.dir, "custom-models"),
        catalog: [pinnedSpec],
        autoInstallRuntime: false,
        getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeSherpaBin }),
        fetchFn: mockFetch,
        extractArchiveFn: fakeExtract,
        execFileFn: async (file, args) => {
          execCalls.push({ file, args });
          return {
            stdout: '{"lang":"<|zh|>","emotion":"<|NEUTRAL|>","event":"<|Speech|>","text":"<|zh|>你好 Ramulus 世界"}\n',
            stderr: "Elapsed seconds: 0.12 s",
          };
        },
      });

      const dlStatus = await voiceMgr.downloadModel("sensevoice-small-int8", "cn_mirror");
      expect(dlStatus.installed).toBe(true);
      expect(dlStatus.active).toBe(true);
      expect(dlStatus.progressPercent).toBe(100);
      expect(downloadedUrls.at(-1)).toBe(pinnedSpec.cnMirrorUrl);

      const wavStub = Buffer.alloc(44 + 32);
      wavStub.write("RIFF", 0, "ascii");
      wavStub.writeUInt32LE(36 + 32, 4);
      wavStub.write("WAVEfmt ", 8, "ascii");
      wavStub.writeUInt32LE(16, 16);
      wavStub.writeUInt16LE(1, 20);
      wavStub.writeUInt16LE(1, 22);
      wavStub.writeUInt32LE(16000, 24);
      wavStub.writeUInt32LE(32000, 28);
      wavStub.writeUInt16LE(2, 32);
      wavStub.writeUInt16LE(16, 34);
      wavStub.write("data", 36, "ascii");
      wavStub.writeUInt32LE(32, 40);
      const transcription = await voiceMgr.transcribeAudio({
        bytes: wavStub,
        mime: "audio/wav",
        fileName: "clip.wav",
        language: "zh",
      });
      expect(transcription.text).toBe("你好 Ramulus 世界");
      expect(transcription.language).toBe("zh");
      expect(transcription.engine).toBe("sherpa_onnx");
      expect(transcription.modelId).toBe("sensevoice-small-int8");
      expect(execCalls[0]?.file).toBe(fakeSherpaBin);
      expect(execCalls[0]?.args.some((a) => a.startsWith("--tokens="))).toBe(true);
      expect(execCalls[0]?.args).toContain("--sense-voice-use-itn=true");

      // Download & delete model via HTTP route + update TTS config
      const httpDl = await fetch(h.origin + VoiceRoutes.downloadModel("sensevoice-small-int8"), {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ mirror: "official" }),
      });
      expect(httpDl.status).toBe(200);
      const cfgRes = await fetch(h.origin + VoiceRoutes.config, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({
          sttProvider: "local_model",
          language: "zh",
          ttsRate: 1.25,
          ttsEdgeVoice: "zh-CN-YunxiNeural",
        }),
      });
      expect(cfgRes.status).toBe(200);
      const updatedCfg = await cfgRes.json();
      expect(updatedCfg.sttProvider).toBe("local_model");
      expect(updatedCfg.ttsRate).toBe(1.25);
      expect(updatedCfg.ttsProvider).toBe("edge_neural");
      expect(updatedCfg.ttsEdgeVoice).toBe("zh-CN-YunxiNeural");
      const switchEngine = await fetch(h.origin + VoiceRoutes.config, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ ttsProvider: "local_neural" }),
      });
      expect(switchEngine.status).toBe(200);
      expect(await switchEngine.json()).toEqual({ ...updatedCfg, ttsProvider: "local_neural" });

      const badTranscribe = await fetch(h.origin + VoiceRoutes.transcribe, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ audioBase64: "" }),
      });
      expect(badTranscribe.status).toBe(400);

      const httpDel = await fetch(h.origin + VoiceRoutes.deleteModel("sensevoice-small-int8"), {
        method: "DELETE",
        headers: h.operator,
      });
      expect(httpDel.status).toBe(200);
      expect((await httpDel.json()).deleted).toBe(true);
      const unprepared = await fetch(h.origin + VoiceRoutes.prepare, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: "{}",
      });
      expect(await unprepared.json()).toEqual({ ok: false });
      const missingModelTranscribe = await fetch(h.origin + VoiceRoutes.transcribe, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ audioBase64: Buffer.from("RIFF0000WAVEfmt ").toString("base64"), mime: "audio/wav" }),
      });
      expect(missingModelTranscribe.status).toBe(503);
      expect((await missingModelTranscribe.json()).error.code).toBe("stt_model_not_installed");
      const staleSelection = await fetch(h.origin + VoiceRoutes.config, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ activeModelId: "sensevoice-small-int8" }),
      });
      expect(staleSelection.status).toBe(409);
      expect(h.host.voice.getConfig().activeModelId).toBeNull();

      // Local neural TTS model download + deletion via HTTP routes
      const corrupt = await fetch(h.origin + VoiceRoutes.downloadTtsModel(KOKORO_TTS_MODEL_ID), {
        method: "POST",
        headers: h.operator,
      });
      expect(corrupt.status).toBe(400);
      expect((await corrupt.json()).error.code).toBe("checksum_mismatch");
      expect(h.host.voice.getStatus().ttsModels.find((m) => m.id === KOKORO_TTS_MODEL_ID)?.installed).toBe(false);

      const ttsDl = await fetch(h.origin + VoiceRoutes.downloadTtsModel("vits-melo-tts-zh_en"), {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ mirror: "official" }),
      });
      expect(ttsDl.status).toBe(200);
      expect((await ttsDl.json()).installed).toBe(true);

      const ttsDel = await fetch(h.origin + VoiceRoutes.deleteTtsModel("vits-melo-tts-zh_en"), {
        method: "DELETE",
        headers: h.operator,
      });
      expect(ttsDel.status).toBe(200);
      expect((await ttsDel.json()).deleted).toBe(true);
      expect(() => h.host.voice.updateConfig({ ttsLocalModelId: "vits-melo-tts-zh_en" })).toThrow(VoiceError);
      expect(h.host.voice.getConfig().ttsLocalModelId).toBeNull();

      // DocumentExtractor audio extraction gracefully succeeds with metadata when no local STT is ready
      const audioRes = await h.host.attachments.extractor.extractBuffer({
        bytes: Buffer.from("RIFF0000WAVEfmt "),
        name: "note.wav",
        mime: "audio/wav",
      });
      expect(audioRes).not.toBeNull();
      expect(audioRes?.text).toContain("Audio file: note.wav");

      // Resumable HTTP 206 partial download + SHA-256 mismatch rejection (single-file spec)
      const fullData = Buffer.from("0123456789abcdef-resumed-model-weights");
      const fullSha = createHash("sha256").update(fullData).digest("hex");
      const resumeDir = join(h.dir, "resume-models");
      mkdirSync(resumeDir, { recursive: true });
      const resumeSpec = {
        ...pinnedSpec,
        fileName: "model.onnx",
        dirName: null,
        sha256: fullSha,
      };
      writeFileSync(join(resumeDir, `${resumeSpec.fileName}.part`), fullData.subarray(0, 10));

      let sawRangeHeader: string | null = null;
      const resumeMgr = new LocalVoiceManager({
        repo: h.host.repo,
        modelsDir: resumeDir,
        catalog: [resumeSpec],
        autoInstallRuntime: false,
        fetchFn: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          sawRangeHeader = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
          return new Response(fullData.subarray(10), {
            status: 206,
            headers: {
              "content-range": `bytes 10-${fullData.length - 1}/${fullData.length}`,
              "content-length": String(fullData.length - 10),
            },
          });
        }) as typeof fetch,
      });
      const resumedStatus = await resumeMgr.downloadModel(resumeSpec.id);
      expect(sawRangeHeader).toBe("bytes=10-");
      expect(resumedStatus.installed).toBe(true);
      expect(readFileSync(join(resumeDir, resumeSpec.fileName)).equals(fullData)).toBe(true);

      // SHA-256 mismatch deletes partial file and rejects cleanly
      const badShaMgr = new LocalVoiceManager({
        repo: h.host.repo,
        modelsDir: join(h.dir, "bad-sha-models"),
        catalog: [{ ...resumeSpec, sha256: "0".repeat(64) }],
        autoInstallRuntime: false,
        fetchFn: (async () => new Response(Buffer.from("corrupted-bytes"), { status: 200 })) as typeof fetch,
      });
      await expect(badShaMgr.downloadModel(resumeSpec.id)).rejects.toThrow(/SHA-256/i);
    });
  });

  it("persists aliases through the operator HTTP config route and rejects more than 500 terms", async () => {
    const h = await startHarness();
    const headers = { ...h.operator, accept: VOICE_VOCABULARY_ACCEPT, "content-type": "application/json" };
    const terms = [{ term: "Magpie", aliases: ["Mac泰", "Megpie"] }];
    const update = await fetch(h.origin + VoiceRoutes.config, {
      method: "PUT",
      headers,
      body: JSON.stringify({ terms }),
    });
    expect(update.status).toBe(200);
    expect((await update.json()).terms).toEqual(terms);
    expect(h.host.voice.getConfig().terms).toEqual(terms);

    const legacy = { ...headers, accept: VOICE_KOKORO_ACCEPT };
    const oldStatus = await (await fetch(h.origin + VoiceRoutes.status, { headers: legacy })).json();
    expect(oldStatus.config).not.toHaveProperty("terms");
    const replace = await fetch(h.origin + VoiceRoutes.config, {
      method: "PUT",
      headers: legacy,
      body: JSON.stringify({ terms: [] }),
    });
    expect(replace.status).toBe(409);
    const other = await fetch(h.origin + VoiceRoutes.config, {
      method: "PUT",
      headers: legacy,
      body: JSON.stringify({ language: "en" }),
    });
    expect(other.status).toBe(200);
    expect(h.host.voice.getConfig()).toMatchObject({ terms, language: "en" });

    const large = Array.from({ length: VOICE_TERMS_MAX }, (_, i) => ({
      term: "词".repeat(61) + String(i).padStart(3, "0"),
      pronunciation: "音".repeat(64),
      aliases: Array.from({ length: 10 }, (_, j) => "别".repeat(60) + String(i).padStart(3, "0") + j),
    }));
    const body = JSON.stringify({ terms: large });
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024);
    const saved = await fetch(h.origin + VoiceRoutes.config, { method: "PUT", headers, body });
    expect(saved.status).toBe(200);
    expect((await saved.json()).terms).toEqual(large);
    const status = await (await fetch(h.origin + VoiceRoutes.status, { headers })).json();
    expect(status.extendedVocabulary).toBe(true);
    expect(status.config.terms).toEqual(large);

    const tooMany = await fetch(h.origin + VoiceRoutes.config, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        terms: Array.from({ length: VOICE_TERMS_MAX + 1 }, (_, index) => ({ term: `Term-${index}` })),
      }),
    });
    expect(tooMany.status).toBe(400);
    expect(h.host.voice.getConfig().terms).toEqual(large);
  });

  describe("4. Usage Analytics & Monthly Budget Alerts", () => {
    it("aggregates turn_usage by day, executor, model, and project with cache savings and budget alerts", async () => {
      const fixedNow = Date.UTC(2026, 11, 15, 12, 0, 0);
      const h = await startHarness({ now: () => fixedNow });
      const ws = h.host.repo.workspaces()[0]!;

      // Seed two agents and turns with usage records
      const a1Id = "a_usage_1";
      const t1Id = "t_usage_1";
      const t2Id = "t_usage_2";
      h.host.repo.write(() => {
        h.host.repo.saveAgent({
          id: a1Id,
          workspaceId: ws.id,
          title: "Analytics test",
          executor: "claude",
          model: "claude-sonnet-4-5",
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
          createdAt: fixedNow - 2 * 86_400_000,
          updatedAt: fixedNow,
        });
        h.host.repo.saveTurn({
          id: t1Id,
          agentId: a1Id,
          index: 1,
          status: "completed",
          startedAt: fixedNow - 2 * 86_400_000,
          endedAt: fixedNow - 2 * 86_400_000 + 1000,
          message: null,
          usage: {
            turnId: t1Id,
            agentId: a1Id,
            executor: "claude",
            model: "claude-sonnet-4-5",
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 5_000,
            contextWindow: 200_000,
            costUsd: 4.5,
            updatedAt: fixedNow - 2 * 86_400_000,
          },
        });
        h.host.repo.saveTurn({
          id: t2Id,
          agentId: a1Id,
          index: 2,
          status: "completed",
          startedAt: fixedNow - 1000,
          endedAt: fixedNow,
          message: null,
          usage: {
            turnId: t2Id,
            agentId: a1Id,
            executor: "codex",
            model: "gpt-6-luna",
            inputTokens: 5_000,
            outputTokens: 1_000,
            cacheReadTokens: 50_000,
            cacheWriteTokens: 0,
            contextWindow: 200_000,
            costUsd: 4.0,
            updatedAt: fixedNow,
          },
        });
      });

      // Insert turn_usage rows with exact timestamps inside current month
      const ins = h.host.repo.db.prepare(
        `INSERT INTO turn_usage (turn_id, agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_window, cost_usd, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      ins.run(t1Id, a1Id, 10_000, 2_000, 100_000, 5_000, 200_000, 4.5, fixedNow - 2 * 86_400_000);
      ins.run(t2Id, a1Id, 5_000, 1_000, 50_000, 0, 200_000, 4.0, fixedNow - 1_000);

      // Set monthly budget to $10 with 80% warning -> $8.50 triggers "warning"
      const budgetRes = await fetch(h.origin + UsageRoutes.budget, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ monthlyLimitUsd: 10, warnAtPercent: 80 }),
      });
      expect(budgetRes.status).toBe(200);

      const summaryRes = await fetch(`${h.origin}${UsageRoutes.summary}?range=30d`, { headers: h.operator });
      expect(summaryRes.status).toBe(200);
      const report = (await summaryRes.json()) as {
        totals: {
          turns: number;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          estimatedCostUsd: number;
          estimatedCacheSavingsUsd: number;
        };
        currentMonthCostUsd: number;
        budgetAlert: string;
        byDay: Array<{ day: string }>;
        byExecutor: Array<{ key: string }>;
        byModel: Array<{ key: string }>;
        byProject: Array<{ key: string; label: string }>;
      };

      expect(report.totals.turns).toBe(2);
      expect(report.totals.inputTokens).toBe(15_000);
      expect(report.totals.outputTokens).toBe(3_000);
      expect(report.totals.cacheReadTokens).toBe(150_000);
      expect(report.totals.estimatedCostUsd).toBe(8.5);
      expect(report.totals.estimatedCacheSavingsUsd).toBeGreaterThan(0);
      expect(report.currentMonthCostUsd).toBe(8.5);
      expect(report.budgetAlert).toBe("warning");
      expect(report.byDay.length).toBe(2);
      expect(report.byExecutor.map((e) => e.key).sort()).toEqual(["claude", "codex"]);
      expect(report.byModel.map((m) => m.key).sort()).toEqual(["claude-sonnet-4-5", "gpt-6-luna"]);
      expect(report.byProject[0]?.label).toBe("Personal");

      // Lower monthly limit to $8 -> triggers "exceeded"
      h.host.usage.updateBudget({ monthlyLimitUsd: 8, warnAtPercent: 80 });
      expect((await h.host.usage.getSummary("30d")).budgetAlert).toBe("exceeded");
    });

    it("shares live quota refreshes and keeps the probe joinable after one request disconnects", async () => {
      const adapter = createControlledAdapter("codex");
      let markStarted!: () => void;
      let finish!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise<null>((resolve) => {
        finish = () => resolve(null);
      });
      const readRateLimits = vi.fn(() => {
        markStarted();
        return pending;
      });
      adapter.auth = { readRateLimits };
      const { host } = await startHarness({ hostOptions: { adapters: [adapter] } });
      const workspaces = vi.spyOn(host.repo, "workspaces").mockReturnValue([]);

      const caller = new AbortController();
      const disconnected = host.usage.getSummary("30d", { source: "ramulus", refresh: true, signal: caller.signal });
      await started;
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      caller.abort();
      await expect(disconnected).rejects.toThrow();

      const reads = [
        host.usage.getSummary("30d", { source: "ramulus", refresh: true }),
        host.usage.getSummary("30d", { source: "ramulus" }),
      ];
      try {
        await Promise.resolve();
        expect(readRateLimits).toHaveBeenCalledTimes(1);
      } finally {
        finish();
        workspaces.mockRestore();
      }
      await Promise.all(reads);
    });

    it("estimates cost for unpriced turns, merges native CLI telemetry without double-counting, and respects workspace grants", async () => {
      const fixedNow = Date.UTC(2026, 11, 15, 12, 0, 0);
      const nativeRoot = mkdtempSync(join(tmpdir(), "ramulus-wave5-native-usage-"));

      try {
        const claudeDir = join(nativeRoot, "claude", "-ws");
        const codexDir = join(nativeRoot, "codex", "2026", "12", "15");
        mkdirSync(claudeDir, { recursive: true });
        mkdirSync(codexDir, { recursive: true });

        const h = await startHarness({
          now: () => fixedNow,
          hostOptions: {
            nativeUsage: {
              enabled: true,
              roots: [
                { source: "claude", rootPath: join(nativeRoot, "claude") },
                { source: "codex", rootPath: join(nativeRoot, "codex") },
              ],
            },
          },
        });
        const ws = h.host.repo.workspaces()[0]!;

        // Seed a Ramulus-managed Codex turn with NULL cost_usd (like real Codex app-server)
        h.host.repo.write(() => {
          h.host.repo.saveAgent({
            id: "a_codex_unpriced",
            workspaceId: ws.id,
            title: "Codex Refactor",
            executor: "codex",
            model: "gpt-6-luna",
            effort: null,
            permissionMode: "auto",
            parentId: null,
            forkOf: null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: { executor: "codex", nativeId: "shared-cx-id" },
            createdAt: fixedNow - 60_000,
            updatedAt: fixedNow,
          });
          h.host.repo.saveTurn({
            id: "t_codex_1",
            agentId: "a_codex_unpriced",
            index: 1,
            status: "completed",
            startedAt: fixedNow - 10_000,
            endedAt: fixedNow,
            message: null,
            usage: {
              turnId: "t_codex_1",
              agentId: "a_codex_unpriced",
              executor: "codex",
              model: "gpt-6-luna",
              inputTokens: 400_000,
              outputTokens: 20_000,
              cacheReadTokens: 300_000,
              cacheWriteTokens: 0,
              contextWindow: 200_000,
              costUsd: null,
              updatedAt: fixedNow,
            },
          });
        });
        h.host.repo.db
          .prepare(
            `INSERT INTO turn_usage (turn_id, agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_window, cost_usd, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("t_codex_1", "a_codex_unpriced", 400_000, 20_000, 300_000, 0, 200_000, null, fixedNow - 5_000);

        // Write overlapping Codex native file (same nativeId -> MUST be deduplicated in source=all)
        writeFileSync(
          join(codexDir, "shared-cx-id.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              timestamp: new Date(fixedNow - 5_000).toISOString(),
              payload: { id: "shared-cx-id", cwd: ws.path },
            }),
            JSON.stringify({
              type: "turn_context",
              timestamp: new Date(fixedNow - 5_000).toISOString(),
              payload: { model: "gpt-6-luna", cwd: ws.path },
            }),
            JSON.stringify({
              type: "event_msg",
              timestamp: new Date(fixedNow - 5_000).toISOString(),
              payload: {
                type: "token_count",
                info: {
                  total_token_usage: {
                    input_tokens: 400_000,
                    cached_input_tokens: 300_000,
                    output_tokens: 20_000,
                    total_tokens: 420_000,
                  },
                },
                rate_limits: {
                  primary: {
                    used_percent: 25,
                    window_minutes: 300,
                    resets_at: Math.floor((fixedNow + 3_600_000) / 1000),
                  },
                },
              },
            }),
          ].join("\n"),
          "utf8",
        );

        // Write standalone native Claude file in the workspace
        writeFileSync(
          join(claudeDir, "native-claude-1.jsonl"),
          JSON.stringify({
            type: "assistant",
            sessionId: "native-claude-1",
            cwd: ws.path,
            timestamp: new Date(fixedNow - 3_000).toISOString(),
            message: {
              id: "m_cl_1",
              model: "claude-sonnet-4-6",
              usage: {
                input_tokens: 10_000,
                cache_read_input_tokens: 50_000,
                cache_creation_input_tokens: 0,
                output_tokens: 2_000,
              },
            },
          }),
          "utf8",
        );

        const allReport = await h.host.usage.getSummary("30d", { source: "all", refresh: true });
        // Codex turn cost MUST be estimated from gpt-6-luna pricing (never $0.00!)
        expect(allReport.totals.turns).toBe(2); // 1 Ramulus codex + 1 native claude (overlapping codex deduped!)
        expect(allReport.totals.estimatedCostUsd).toBeGreaterThan(0.5);
        expect(allReport.totals.costSource).toBe("estimated");
        expect(allReport.byExecutor.find((e) => e.key === "codex")?.label).toBe("Codex");
        expect(allReport.byExecutor.find((e) => e.key === "claude")?.label).toBe("Claude Code");
        expect(allReport.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(1);
        expect(allReport.quotas.find((q) => q.executor === "codex")?.windows[0]?.usedPercent).toBe(25);
        expect(allReport.byWorkspace.length).toBeGreaterThanOrEqual(1);
        expect(allReport.topSessions.length).toBe(2);

        // Source=ramulus isolates strictly to Ramulus turn_usage
        const ramulusOnly = await h.host.usage.getSummary("30d", { source: "ramulus" });
        expect(ramulusOnly.totals.turns).toBe(1);
        expect(ramulusOnly.byExecutor.map((e) => e.key)).toEqual(["codex"]);

        // Source=native isolates strictly to native CLI logs (both native sessions)
        const nativeOnly = await h.host.usage.getSummary("30d", { source: "native" });
        expect(nativeOnly.totals.turns).toBe(2);
      } finally {
        rmSync(nativeRoot, { recursive: true, force: true });
      }
    });

    it("separates ACP context occupancy from cumulative turn usage and upgrades legacy zero-output agy rows from native transcripts", async () => {
      const fixedNow = Date.UTC(2026, 11, 15, 12, 0, 0);
      const nativeRoot = mkdtempSync(join(tmpdir(), "ramulus-wave5-agy-usage-"));

      try {
        const agyAdapter = createControlledAdapter("agy");
        const agyBrainRoot = join(nativeRoot, "agy", "brain");
        const legacyNativeId = "454cb4ac-723c-4a79-8ff3-1892b2c70a44";
        const freshNativeId = "82bdade9-7ba2-4ee2-98ba-bc06e0e90318";
        mkdirSync(join(agyBrainRoot, legacyNativeId, ".system_generated", "logs"), { recursive: true });
        mkdirSync(join(agyBrainRoot, freshNativeId, ".system_generated", "logs"), { recursive: true });

        const h = await startHarness({
          now: () => fixedNow,
          hostOptions: {
            adapters: [agyAdapter],
            nativeUsage: {
              enabled: true,
              roots: [{ source: "agy", rootPath: agyBrainRoot }],
            },
          },
        });
        const ws = h.host.repo.workspaces()[0]!;

        const cmdCtx = {
          repo: h.host.repo,
          executors: h.host.executors,
          runtime: h.host.runtime,
          hostId: h.host.hostId,
          scheduler: h.host.scheduler,
          resolveWorkspaceDirectory: h.host.resolveWorkspaceDirectory,
        };

        // 1. Live ACP turn: mid-turn `scope: "context"` updates ContextRing without writing bogus out=0 turn_usage;
        //    end-of-turn `scope: "turn"` writes exact output/cache/reasoning while preserving contextTokens.
        const created = await executeCommand(cmdCtx, {
          commandId: "cmd-agy-usage-1",
          type: "agent.create",
          workspaceId: ws.id,
          executor: "agy",
          model: "gemini-4-neon",
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "Analyze multi-step usage",
          mentions: [],
        });
        expect(created.status).toBe("accepted");
        const agentId = created.result!.agentId!;

        const sess = await agyAdapter.waitForSend(1);
        sess.emit({ type: "session.ref", ref: { executor: "agy", nativeId: freshNativeId } });
        sess.emit({
          type: "usage",
          scope: "context",
          inputTokens: 409_879,
          outputTokens: 0,
          contextTokens: 409_879,
          contextWindow: 1_048_576,
        });

        await vi.waitFor(() => {
          const ag = h.host.repo.agent(agentId);
          expect(ag?.lastContextUsage?.contextTokens).toBe(409_879);
          expect(ag?.lastContextUsage?.breakdownAvailable).toBe(false);
        });
        // Context-only update must NOT pollute turn_usage while the turn is running
        const midRows = h.host.repo.db.prepare("SELECT * FROM turn_usage WHERE agent_id = ?").all(agentId);
        expect(midRows).toHaveLength(0);

        // Turn completes with authoritative PromptResponse.usage
        sess.emit({
          type: "usage",
          scope: "turn",
          inputTokens: 12_054_748,
          outputTokens: 52_654,
          cacheReadTokens: 11_909_372,
          reasoningTokens: 38_000,
          contextTokens: 409_879,
          contextWindow: 1_048_576,
        });
        sess.emit({ type: "turn.done", status: "completed", message: null });

        await vi.waitFor(() => {
          const ag = h.host.repo.agent(agentId);
          expect(ag?.state).toBe("idle");
          expect(ag?.lastContextUsage?.outputTokens).toBe(52_654);
          expect(ag?.lastContextUsage?.cacheReadTokens).toBe(11_909_372);
          expect(ag?.lastContextUsage?.contextTokens).toBe(409_879);
          expect(ag?.lastContextUsage?.breakdownAvailable).toBe(true);
          expect(ag?.usage?.inputTokens).toBe(409_879);
        });

        const turns = h.host.repo.turns(agentId);
        expect(turns[0]?.usage).toMatchObject({
          inputTokens: 12_054_748,
          outputTokens: 52_654,
          cacheReadTokens: 11_909_372,
          reasoningTokens: 38_000,
          contextWindow: 1_048_576,
        });

        // 2. Context-only fallback when an older ACP agent never emits PromptResponse.usage
        const createdFallback = await executeCommand(cmdCtx, {
          commandId: "cmd-agy-usage-fallback",
          type: "agent.create",
          workspaceId: ws.id,
          executor: "agy",
          model: "gemini-4-neon",
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "Context only turn",
          mentions: [],
        });
        expect(createdFallback.status).toBe("accepted");
        const fallbackAgentId = createdFallback.result!.agentId!;
        const sess2 = await agyAdapter.waitForSend(2);
        sess2.emit({
          type: "usage",
          scope: "context",
          inputTokens: 12_000,
          outputTokens: 0,
          contextTokens: 12_000,
          contextWindow: 200_000,
          costUsd: 0.02,
        });
        sess2.emit({ type: "turn.done", status: "completed", message: null });
        await vi.waitFor(() => expect(h.host.repo.agent(fallbackAgentId)?.state).toBe("idle"));
        expect(h.host.repo.turns(fallbackAgentId)[0]?.usage).toMatchObject({
          inputTokens: 12_000,
          outputTokens: 0,
          costUsd: 0.02,
        });

        // 3. Legacy pre-fix agy session in host.db (out=0, cache=0, cost=null) gets cleanly upgraded
        //    from native agy transcript in `all` mode, while fresh rich session deduplicates native log.
        h.host.repo.write(() => {
          h.host.repo.saveAgent({
            id: "a_agy_legacy",
            workspaceId: ws.id,
            title: "Legacy Agy Session",
            executor: "agy",
            model: "gemini-4-neon",
            effort: null,
            permissionMode: "auto",
            parentId: null,
            forkOf: null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: { executor: "agy", nativeId: legacyNativeId },
            createdAt: fixedNow - 120_000,
            updatedAt: fixedNow - 60_000,
          });
          h.host.repo.saveTurn({
            id: "t_agy_legacy",
            agentId: "a_agy_legacy",
            index: 1,
            status: "completed",
            startedAt: fixedNow - 120_000,
            endedAt: fixedNow - 60_000,
            message: null,
            usage: {
              turnId: "t_agy_legacy",
              agentId: "a_agy_legacy",
              executor: "agy",
              model: "gemini-4-neon",
              inputTokens: 104_837,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              contextWindow: 1_048_576,
              costUsd: null,
              updatedAt: fixedNow - 60_000,
            },
          });
        });
        h.host.repo.db
          .prepare(
            `INSERT INTO turn_usage (turn_id, agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_window, cost_usd, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("t_agy_legacy", "a_agy_legacy", 104_837, 0, 0, 0, 1_048_576, null, fixedNow - 60_000);

        // Write matching native transcripts for BOTH fresh and legacy agy sessions
        writeFileSync(
          join(agyBrainRoot, freshNativeId, ".system_generated", "logs", "transcript.jsonl"),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: new Date(fixedNow - 5_000).toISOString(),
            model: "gemini-4-neon-xhigh",
            input_tokens: 145_376,
            cache_read_tokens: 11_909_372,
            output_tokens: 52_654,
          }),
          "utf8",
        );
        writeFileSync(
          join(agyBrainRoot, legacyNativeId, ".system_generated", "logs", "transcript.jsonl"),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: new Date(fixedNow - 60_000).toISOString(),
            model: "gemini-4-neon-xhigh",
            input_tokens: 100_000,
            cache_read_tokens: 500_000,
            output_tokens: 6_500,
          }),
          "utf8",
        );

        const summary = await h.host.usage.getSummary("30d", { source: "all", refresh: true });
        // Expect: fresh Ramulus turn (12,054,748 in / 52,654 out / 11,909,372 cache / 38,000 reasoning)
        //       + fallback Ramulus turn (12,000 in / 0 out)
        //       + legacy upgraded from native transcript (600,000 in / 6,500 out / 500,000 cache)
        //       with fresh native transcript deduplicated (not double-counted!).
        expect(summary.totals.turns).toBe(3);
        expect(summary.totals.inputTokens).toBe(12_054_748 + 12_000 + 600_000);
        expect(summary.totals.outputTokens).toBe(52_654 + 6_500);
        expect(summary.totals.cacheReadTokens).toBe(11_909_372 + 500_000);
        expect(summary.totals.reasoningTokens).toBe(38_000);
        expect(summary.cacheHitRate).toBeGreaterThan(0.95);
        expect(summary.sources.find((s) => s.id === "agy")?.deduplicatedSessions).toBe(1);
        expect(summary.topSessions.find((s) => s.agentId === "a_agy_legacy")?.outputTokens).toBe(6_500);
      } finally {
        rmSync(nativeRoot, { recursive: true, force: true });
      }
    });
  });

  describe("5. ChatGPT & Claude Importer + Encrypted .ramulus-backup Export/Restore", () => {
    it("imports ChatGPT DAG conversations (following current_node) and Claude conversations as archived searchable agents", async () => {
      const h = await startHarness();

      const chatGptExport = [
        {
          title: "SQLite FTS5 Tips",
          create_time: 1730000000,
          update_time: 1730000100,
          current_node: "n3",
          mapping: {
            root: { id: "root", parent: null, children: ["n1"], message: null },
            n1: {
              id: "n1",
              parent: "root",
              children: ["n2", "n2_alt"],
              message: {
                author: { role: "user" },
                content: { parts: ["How do I tune SQLite FTS5 trigram?"] },
                create_time: 1730000010,
              },
            },
            n2_alt: {
              id: "n2_alt",
              parent: "n1",
              children: [],
              message: {
                author: { role: "assistant" },
                content: { parts: ["DISCARDED_BRANCH_REPLY"] },
                create_time: 1730000020,
              },
            },
            n2: {
              id: "n2",
              parent: "n1",
              children: ["n3"],
              message: {
                author: { role: "assistant" },
                content: { parts: ["Use trigram tokenizer with LIKE fallback for short queries."] },
                create_time: 1730000030,
                metadata: { model_slug: "gpt-4o" },
              },
            },
            n3: {
              id: "n3",
              parent: "n2",
              children: [],
              message: {
                author: { role: "user" },
                content: { parts: ["Great, thanks!"] },
                create_time: 1730000040,
              },
            },
          },
        },
        { title: "Empty chat", mapping: {} },
      ];

      const cgRes = await fetch(h.origin + DataPortabilityRoutes.importChats, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ source: "chatgpt", jsonText: JSON.stringify(chatGptExport) }),
      });
      expect(cgRes.status).toBe(200);
      const cgImported = (await cgRes.json()) as {
        importedCount: number;
        skippedCount: number;
        agentIds: string[];
      };
      expect(cgImported.importedCount).toBe(1);
      expect(cgImported.skippedCount).toBe(1);

      const cgAgent = h.host.repo.agent(cgImported.agentIds[0]!);
      expect(cgAgent?.archived).toBe(true);
      expect(cgAgent?.title).toBe("SQLite FTS5 Tips");
      const cgItems = h.host.repo.items(cgAgent!.id);
      const cgTexts = cgItems.map((i) => ("text" in i ? i.text : "")).join("\n");
      expect(cgTexts).toContain("trigram tokenizer");
      expect(cgTexts).not.toContain("DISCARDED_BRANCH_REPLY");

      // Claude export import
      const claudeExport = [
        {
          uuid: "c-1",
          name: "Rust Ownership Q&A",
          created_at: "2026-10-01T10:00:00Z",
          updated_at: "2026-10-01T10:05:00Z",
          chat_messages: [
            { sender: "human", text: "Explain Pin<Box<T>> in Rust.", created_at: "2026-10-01T10:00:01Z" },
            {
              sender: "assistant",
              text: "Pin prevents moving a value out of memory when self-referential futures depend on its address.",
              created_at: "2026-10-01T10:00:05Z",
            },
          ],
        },
      ];
      const beforeCount = h.host.repo.agentCount();
      const preview = await fetch(h.origin + DataPortabilityRoutes.previewChats, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ source: "claude", jsonText: JSON.stringify(claudeExport) }),
      });
      expect(preview.status).toBe(200);
      const parsed = await preview.json();
      expect(parsed).toMatchObject({ conversations: 1, messages: 2 });
      expect(JSON.stringify(parsed)).not.toContain("Ownership");
      expect(h.host.repo.agentCount()).toBe(beforeCount);
      const clRes = await fetch(h.origin + DataPortabilityRoutes.importChats, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ source: "claude", jsonText: JSON.stringify(claudeExport) }),
      });
      expect(clRes.status).toBe(200);
      const clImported = (await clRes.json()) as { importedCount: number; agentIds: string[] };
      expect(clImported.importedCount).toBe(1);

      // Imported conversations are immediately indexed and searchable in History!
      const searchOut = h.host.history.search({ q: "self-referential futures" }, { kind: "operator" });
      expect(searchOut.hits.some((hit) => hit.session.agentId === clImported.agentIds[0])).toBe(true);
    });

    it("exports and restores AES-256-GCM encrypted backups idempotently and rejects wrong passphrases or tampering", async () => {
      const h1 = await startHarness();
      h1.host.usage.updateBudget({ monthlyLimitUsd: 42, warnAtPercent: 75 });
      h1.host.repo.write(() => {
        h1.host.repo.saveUserPreferences({ version: 1, updatedAt: Date.now(), data: { theme: "warm-paper" } });
        const settings = h1.host.repo.librarySettings();
        h1.host.repo.saveLibrarySettings({ ...settings, skillRouter: { ...settings.skillRouter, enabled: true } });
      });

      // Export encrypted backup
      const expRes = await fetch(h1.origin + DataPortabilityRoutes.exportBackup, {
        method: "POST",
        headers: { ...h1.operator, "content-type": "application/json" },
        body: JSON.stringify({ passphrase: "correct-horse-battery-staple" }),
      });
      expect(expRes.status).toBe(200);
      const exported = (await expRes.json()) as {
        fileName: string;
        archiveBase64: string;
        meta: { encrypted: boolean; counts: { preferences: number } };
      };
      expect(exported.fileName).toMatch(/\.ramulus-backup$/);
      expect(exported.meta.encrypted).toBe(true);
      expect(exported.meta.counts.preferences).toBe(1);

      const rawBytes = Buffer.from(exported.archiveBase64, "base64");
      expect(rawBytes.subarray(0, 8).toString("ascii")).toBe("RMBK0002");
      // Verify plaintext strings do NOT appear in ciphertext
      expect(rawBytes.toString("utf8")).not.toContain("warm-paper");

      // Restore into a brand-new Host instance
      const h2 = await startHarness();
      const settingsWrites = vi.spyOn(h2.host.repo, "saveLibrarySettings");

      // Wrong passphrase rejected cleanly with 400
      const wrongPassRes = await fetch(h2.origin + DataPortabilityRoutes.restoreBackup, {
        method: "POST",
        headers: { ...h2.operator, "content-type": "application/json" },
        body: JSON.stringify({
          passphrase: "wrong-passphrase-1234",
          archiveBase64: exported.archiveBase64,
        }),
      });
      expect(wrongPassRes.status).toBe(400);

      // Tampered ciphertext rejected cleanly with 400
      const tampered = Buffer.from(rawBytes);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
      const tamperedRes = await fetch(h2.origin + DataPortabilityRoutes.restoreBackup, {
        method: "POST",
        headers: { ...h2.operator, "content-type": "application/json" },
        body: JSON.stringify({
          passphrase: "correct-horse-battery-staple",
          archiveBase64: tampered.toString("base64"),
        }),
      });
      expect(tamperedRes.status).toBe(400);

      // Valid restore succeeds
      const restoreRes = await fetch(h2.origin + DataPortabilityRoutes.restoreBackup, {
        method: "POST",
        headers: { ...h2.operator, "content-type": "application/json" },
        body: JSON.stringify({
          passphrase: "correct-horse-battery-staple",
          archiveBase64: exported.archiveBase64,
        }),
      });
      expect(restoreRes.status).toBe(200);
      const restored = (await restoreRes.json()) as {
        restored: { preferencesRestored: boolean; budgetRestored: boolean };
      };
      expect(restored.restored.preferencesRestored).toBe(true);
      expect(restored.restored.budgetRestored).toBe(true);

      expect(h2.host.usage.getBudget().monthlyLimitUsd).toBe(42);
      expect(h2.host.repo.userPreferences()?.data.theme).toBe("warm-paper");
      expect(h2.host.repo.librarySettings().skillRouter.enabled).toBe(true);
      expect(settingsWrites).toHaveBeenCalledTimes(1);

      // Re-running restore is idempotent (0 duplicates)
      const secondRestore = await h2.host.dataPortability.restoreBackup({
        passphrase: "correct-horse-battery-staple",
        archiveBase64: exported.archiveBase64,
      });
      expect(secondRestore.restored).toEqual({ preferencesRestored: false, budgetRestored: false });
      expect(settingsWrites).toHaveBeenCalledTimes(1);
    });

    it("checks the reviewed destination, keeps later writes and strips prior Hook approvals on overwrite", async () => {
      const from = await startHarness();
      const to = await startHarness();
      const hook = {
        kind: "hook" as const,
        event: "before-tool" as const,
        matcher: "Shell",
        timeout: 10,
        name: "test",
        command: "printf updated",
      };
      const skill = { kind: "skill" as const, name: "backup-demo", description: "Demo", text: "incoming" };
      const now = Date.now();
      from.host.repo.write(() => {
        from.host.repo.saveLibraryEntry({ id: "hook-a", createdAt: now, revision: 1, resource: hook, targets: [] });
        from.host.repo.saveLibraryEntry({ id: "skill-a", createdAt: now, revision: 1, resource: skill, targets: [] });
      });
      to.host.repo.write(() => {
        to.host.repo.saveLibraryEntry({
          id: "hook-b",
          createdAt: now,
          revision: 1,
          resource: { ...hook, command: "printf old" },
          targets: [{ workspaceId: null, executor: "codex" }],
        });
        to.host.repo.saveLibraryEntry({
          id: "skill-b",
          createdAt: now,
          revision: 1,
          resource: { ...skill, text: "local" },
          targets: [],
        });
      });
      const local = to.host.skillStore.syncFromResource({ ...skill, text: "local" }).dirPath;
      const path = join(local, "SKILL.md");
      const untouched = join(local, "untouched.md");
      writeFileSync(untouched, "unrelated user file");
      const passphrase = "fixture-backup-passphrase";
      const { archiveBase64 } = await from.host.dataPortability.exportBackup({ passphrase });
      const body = { archiveBase64, passphrase, mergeMode: "overwrite_settings" as const };
      const review = await to.host.dataPortability.previewRestore(body);
      expect(review).toMatchObject({ verified: true, replaced: 2, untargetedHooks: 1, skillDirectories: 1 });
      expect(JSON.stringify(review)).not.toMatch(/printf|incoming|fixture-backup/);
      expect(to.host.repo.libraryEntry("hook-b")?.targets).toHaveLength(1);
      writeFileSync(path, "later");
      await expect(to.host.dataPortability.restoreReviewed(body, review.version)).rejects.toMatchObject({
        code: "command_conflict",
      });
      expect(readFileSync(path, "utf8")).toBe("later");
      const current = await to.host.dataPortability.previewRestore(body);
      const fail = vi.spyOn(to.host.repo, "saveLibraryEntry").mockImplementationOnce(() => {
        throw new Error("restore failed");
      });
      await expect(to.host.dataPortability.restoreReviewed(body, current.version)).rejects.toThrow("restore failed");
      fail.mockRestore();
      expect(readFileSync(path, "utf8")).toBe("later");
      expect(to.host.repo.libraryEntry("hook-b")?.targets).toHaveLength(1);
      await to.host.dataPortability.restoreReviewed(body, current.version);
      expect(to.host.repo.libraryEntry("hook-b")?.targets).toEqual([]);
      expect(readFileSync(path, "utf8")).toContain("incoming");
      expect(readFileSync(untouched, "utf8")).toBe("unrelated user file");
    });

    it("bounds concurrent archive work and releases the slot after a failed restore", async () => {
      const h = await startHarness();
      const backups = h.host.dataPortability;
      const passphrase = "fixture-backup-key";
      const { archiveBase64 } = await backups.exportBackup({ passphrase });
      const first = backups.exportBackup({ passphrase });
      const queued = expect(
        backups.restoreBackup({ archiveBase64, passphrase: "incorrect-key" }),
      ).rejects.toMatchObject({
        code: "decrypt_failed",
      });
      await expect(backups.exportBackup({ passphrase })).rejects.toMatchObject({ status: 429, code: "backup_busy" });
      await Promise.all([first, queued]);
      expect((await backups.restoreBackup({ archiveBase64, passphrase })).meta.encrypted).toBe(true);
    });

    it("stores scheduled backup secrets strictly in SecretVault, writes and prunes local backups, and uploads via WebDAV with error persistence", async () => {
      let currentTime = Date.UTC(2026, 11, 3, 10, 0, 0);
      const h = await startHarness({ now: () => currentTime });
      const backupPassphrase = "vault-only-backup-passphrase-9876";
      const webdavPassword = "vault-only-webdav-password-5432";

      // Default schedule is off with no secrets configured
      const initialRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, { headers: h.operator });
      expect(initialRes.status).toBe(200);
      const initialCfg = (await initialRes.json()) as {
        target: string;
        passphraseConfigured: boolean;
        webdavPasswordConfigured: boolean;
        lastStatus: string;
      };
      expect(initialCfg.target).toBe("off");
      expect(initialCfg.passphraseConfigured).toBe(false);
      expect(initialCfg.webdavPasswordConfigured).toBe(false);
      expect(initialCfg.lastStatus).toBe("never");

      // Validation rejects missing localDir for local_dir and insecure/invalid WebDAV URLs with 400
      const badLocalRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ target: "local_dir", localDir: "   " }),
      });
      expect(badLocalRes.status).toBe(400);

      const badHttpWebdavRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ target: "webdav", webdavUrl: "http://example.com/dav" }),
      });
      expect(badHttpWebdavRes.status).toBe(400);

      const malformedWebdavRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({ target: "webdav", webdavUrl: "not-a-valid-url" }),
      });
      expect(malformedWebdavRes.status).toBe(400);

      // Configure local_dir schedule with keepLast=2 and secrets stored in Vault
      const backupDir = join(h.dir, "scheduled-backups", "nested");
      const updateLocalRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, {
        method: "PUT",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({
          target: "local_dir",
          interval: "daily",
          localDir: backupDir,
          keepLast: 2,
          passphrase: backupPassphrase,
          webdavPassword,
        }),
      });
      expect(updateLocalRes.status).toBe(200);
      const updatedCfgText = await updateLocalRes.text();
      expect(updatedCfgText).not.toContain(backupPassphrase);
      expect(updatedCfgText).not.toContain(webdavPassword);
      const updatedCfg = JSON.parse(updatedCfgText) as {
        target: string;
        keepLast: number;
        passphraseConfigured: boolean;
        webdavPasswordConfigured: boolean;
      };
      expect(updatedCfg.target).toBe("local_dir");
      expect(updatedCfg.keepLast).toBe(2);
      expect(updatedCfg.passphraseConfigured).toBe(true);
      expect(updatedCfg.webdavPasswordConfigured).toBe(true);

      // Verify zero plaintext passphrase or webdavPassword in host_kv, vault_credentials, or GET response
      const kvRows = JSON.stringify(h.host.repo.db.prepare("SELECT * FROM host_kv").all());
      const vaultRows = JSON.stringify(h.host.repo.db.prepare("SELECT * FROM vault_credentials").all());
      expect(kvRows).not.toContain(backupPassphrase);
      expect(kvRows).not.toContain(webdavPassword);
      expect(vaultRows).not.toContain(backupPassphrase);
      expect(vaultRows).not.toContain(webdavPassword);

      const getAfterRes = await fetch(h.origin + DataPortabilityRoutes.backupSchedule, { headers: h.operator });
      const getAfterText = await getAfterRes.text();
      expect(getAfterText).not.toContain(backupPassphrase);
      expect(getAfterText).not.toContain(webdavPassword);

      // Run 3 scheduled local backups -> creates directory, writes atomic archives, and prunes oldest beyond keepLast=2
      const run1Res = await fetch(h.origin + DataPortabilityRoutes.runBackupSchedule, {
        method: "POST",
        headers: { ...h.operator, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(run1Res.status).toBe(200);
      const run1 = (await run1Res.json()) as {
        ok: boolean;
        destination: string;
        bytes: number;
        prunedCount: number;
      };
      expect(run1.ok).toBe(true);
      expect(run1.bytes).toBeGreaterThan(32);
      expect(run1.prunedCount).toBe(0);
      expect(existsSync(run1.destination)).toBe(true);

      // Confirm written archive decrypts cleanly with the stored passphrase
      const archiveOnDisk = readFileSync(run1.destination);
      expect(archiveOnDisk.subarray(0, 8).toString("ascii")).toBe("RMBK0002");
      const restoreCheck = await h.host.dataPortability.restoreBackup({
        passphrase: backupPassphrase,
        archiveBase64: archiveOnDisk.toString("base64"),
      });
      expect(restoreCheck.meta.encrypted).toBe(true);

      currentTime += 60 * 60 * 1000;
      const run2 = await h.host.dataPortability.runScheduledBackup();
      expect(run2.ok).toBe(true);
      expect(run2.prunedCount).toBe(0);

      currentTime += 60 * 60 * 1000;
      const run3 = await h.host.dataPortability.runScheduledBackup();
      expect(run3.ok).toBe(true);
      expect(run3.prunedCount).toBe(1);

      const remainingFiles = readdirSync(backupDir).sort();
      expect(remainingFiles).toEqual([
        "ramulus-backup-20261203-110000.ramulus-backup",
        "ramulus-backup-20261203-120000.ramulus-backup",
      ]);

      const afterLocalCfg = h.host.dataPortability.getBackupSchedule();
      expect(afterLocalCfg.lastStatus).toBe("ok");
      expect(afterLocalCfg.lastError).toBeNull();
      expect(afterLocalCfg.lastRunAt).toBe(currentTime);

      // Switch to WebDAV target (loopback http:// and https:// both accepted)
      const loopbackCfg = h.host.dataPortability.updateBackupSchedule({
        target: "webdav",
        webdavUrl: "http://127.0.0.1:8080/dav/",
      });
      expect(loopbackCfg.webdavUrl).toBe("http://127.0.0.1:8080/dav");

      h.host.dataPortability.updateBackupSchedule({
        target: "webdav",
        webdavUrl: "https://dav.example.com/backups/",
        webdavUsername: "alice",
      });

      const capturedRequests: Array<{ url: string; method: string; headers: Record<string, string>; bodyLen: number }> =
        [];
      const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        capturedRequests.push({
          url: String(input),
          method: init?.method ?? "GET",
          headers: (init?.headers as Record<string, string>) ?? {},
          bodyLen: bodyBytes.byteLength,
        });
        expect(Buffer.from(bodyBytes.subarray(0, 8)).toString("ascii")).toBe("RMBK0002");
        return new Response(null, { status: 201 });
      }) as typeof fetch;

      currentTime += 60 * 60 * 1000;
      const webdavOk = await h.host.dataPortability.runScheduledBackup({ fetchFn: okFetch });
      expect(webdavOk.ok).toBe(true);
      expect(webdavOk.target).toBe("webdav");
      expect(webdavOk.destination).toBe(
        "https://dav.example.com/backups/ramulus-backup-20261203-130000.ramulus-backup",
      );
      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0]?.method).toBe("PUT");
      expect(capturedRequests[0]?.headers["Content-Type"]).toBe("application/octet-stream");
      expect(capturedRequests[0]?.headers.Authorization).toBe(
        `Basic ${Buffer.from(`alice:${webdavPassword}`, "utf8").toString("base64")}`,
      );
      expect(capturedRequests[0]?.bodyLen).toBe(webdavOk.bytes);
      expect(h.host.dataPortability.getBackupSchedule().lastStatus).toBe("ok");

      // Non-2xx WebDAV response records lastStatus="error" and persists lastError
      const failingFetch = (async () =>
        new Response("Storage quota exceeded", { status: 507, statusText: "Insufficient Storage" })) as typeof fetch;
      currentTime += 60 * 60 * 1000;
      const webdavFail = await h.host.dataPortability.runScheduledBackup({ fetchFn: failingFetch });
      expect(webdavFail.ok).toBe(false);
      expect(webdavFail.error).toContain("507");
      expect(webdavFail.error).toContain("Storage quota exceeded");

      const afterErrorCfg = h.host.dataPortability.getBackupSchedule();
      expect(afterErrorCfg.lastStatus).toBe("error");
      expect(afterErrorCfg.lastError).toContain("507");
      expect(afterErrorCfg.lastRunAt).toBe(currentTime);

      // Clearing secrets via null removes them from Vault
      const cleared = h.host.dataPortability.updateBackupSchedule({ passphrase: null, webdavPassword: null });
      expect(cleared.passphraseConfigured).toBe(false);
      expect(cleared.webdavPasswordConfigured).toBe(false);
    });
  });

  describe("6. Conversation and approval persistence", () => {
    it("persists structured riskView on permission_request items", async () => {
      const h = await startHarness();
      const ws = h.host.repo.workspaces()[0]!;

      const receipt = await executeCommand(
        {
          repo: h.host.repo,
          executors: h.host.executors,
          runtime: h.host.runtime,
          hostId: h.host.hostId,
          scheduler: h.host.scheduler,
          resolveWorkspaceDirectory: h.host.resolveWorkspaceDirectory,
        },
        {
          type: "agent.create",
          commandId: "cmd-riskview-001",
          workspaceId: ws.id,
          executor: "ramulus",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "Clean build folder",
          mentions: [],
        },
      );
      expect(receipt.status).toBe("accepted");
      const agentId = receipt.result!.agentId!;
      const session = await h.adapter.waitForSend(1);
      session.emit({
        type: "permission.requested",
        requestId: "req-danger-1",
        toolCallId: null,
        title: "Run shell command",
        detail: "$ rm -rf /tmp/old-cache",
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Reject", kind: "reject_once" },
        ],
      });

      const permItem = await vi.waitFor(() => {
        const found = h.host.runtimeItems(agentId).find((i) => i.kind === "permission_request");
        expect(found).toBeDefined();
        return found!;
      });
      expect(permItem.kind).toBe("permission_request");
      if (permItem.kind === "permission_request") {
        expect(permItem.riskView?.riskTier).toBe("high_risk");
        expect(permItem.riskView?.actionKind).toBe("run_command");
        expect(permItem.riskView?.command).toContain("rm -rf");
      }

      await h.host.runtime.answer(agentId, "req-danger-1", { kind: "permission", optionId: "deny" });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await vi.waitFor(() => expect(h.host.runtime.isActive(agentId)).toBe(false));
    });

    it("keeps built-in conversations searchable after archival", async () => {
      const h = await startHarness();
      const ws = h.host.repo.workspaces()[0]!;
      h.host.repo.setKv("memory_settings", { responseStyle: "Retired personalization settings" }, Date.now());
      const context = {
        repo: h.host.repo,
        executors: h.host.executors,
        runtime: h.host.runtime,
        toolOutputs: h.host.toolOutputs,
        agentAccess: h.host.agentAccess,
        hostId: h.host.hostId,
        scheduler: h.host.scheduler,
        resolveWorkspaceDirectory: h.host.resolveWorkspaceDirectory,
      };
      const receipt = await executeCommand(context, {
        type: "agent.create",
        commandId: "cmd-built-in-history-001",
        workspaceId: ws.id,
        executor: "ramulus",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Summarize today's work",
        mentions: [],
      });
      expect(receipt.status).toBe("accepted");
      const agentId = receipt.result!.agentId!;
      const session = await h.adapter.waitForSend(1);
      expect(session.options.library?.instructions).toContain("## Ramulus Environment");
      expect(session.options.library?.instructions).not.toContain("Retired personalization settings");
      const reply = "Verified durable conversation";
      session.emit({ type: "text.done", key: "m1", text: reply });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await vi.waitFor(() => expect(h.host.runtime.isActive(agentId)).toBe(false));

      const archive = await executeCommand(context, {
        type: "agent.archive",
        commandId: "cmd-built-in-history-archive",
        agentId,
        archived: true,
      });
      expect(archive.status).toBe("accepted");
      expect(h.host.repo.agent(agentId)?.archived).toBe(true);
      expect(h.host.history.search({ q: reply }, { kind: "operator" }).hits).not.toEqual([]);
    });
  });

  describe("7. HTTP route access boundaries", () => {
    it("returns 404 for removed personalization routes", async () => {
      const h = await startHarness();
      const project = h.host.repo.projects().find((p) => p.personal)!;
      const knowledge = `/api/projects/${project.id}/knowledge`;
      for (const path of ["/api/custom-instructions", knowledge, `${knowledge}/search?q=notes`]) {
        const response = await fetch(`${h.origin}${path}`, { headers: h.operator });
        expect(response.status, path).toBe(404);
      }
    });

    it("allows usage & voice reads with read grant while blocking data portability for non-operators and returning 404 for retired mcp-bundles", async () => {
      const h = await startHarness();
      // Create a scoped read-only device grant via local operator
      const ws = h.host.repo.workspaces()[0]!;
      const invite = h.host.devices.issue({
        scope: "selected_workspaces",
        workspaceIds: [ws.id],
        capabilities: ["read"],
        relay: false,
      });
      const deviceToken = await redeemDevice(h.host.devices, invite, "Phone Reader");
      const deviceHeaders = {
        authorization: `Ramulus-Device ${deviceToken}`,
        "x-ramulus-host": h.host.hostId,
        "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
        "content-type": "application/json",
      };

      // Retired .mcpb desktop bundle endpoints return 404
      expect((await fetch(`${h.origin}/api/library/mcp-bundles`, { headers: h.operator })).status).toBe(404);

      // Device with `read` CAN read usage summary / voice status
      expect((await fetch(h.origin + VoiceRoutes.status, { headers: deviceHeaders })).status).toBe(200);
      expect((await fetch(h.origin + UsageRoutes.summary, { headers: deviceHeaders })).status).toBe(200);
      expect((await fetch(h.origin + UsageRoutes.quotas, { headers: deviceHeaders })).status).toBe(200);

      // Device CANNOT call DataPortability endpoints (operator-only -> 403)
      expect(
        (
          await fetch(h.origin + DataPortabilityRoutes.exportBackup, {
            method: "POST",
            headers: deviceHeaders,
            body: JSON.stringify({ passphrase: "long-passphrase-123" }),
          })
        ).status,
      ).toBe(403);
      expect((await fetch(h.origin + DataPortabilityRoutes.backupSchedule, { headers: deviceHeaders })).status).toBe(
        403,
      );
      expect(
        (
          await fetch(h.origin + DataPortabilityRoutes.restoreBackup, {
            method: "POST",
            headers: deviceHeaders,
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(h.origin + DataPortabilityRoutes.backupSchedule, {
            method: "PUT",
            headers: deviceHeaders,
            body: JSON.stringify({ target: "off" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(h.origin + DataPortabilityRoutes.runBackupSchedule, {
            method: "POST",
            headers: deviceHeaders,
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);

      // Smoke check Routes.snapshot still works cleanly with default English "Personal" project
      const snapRes = await fetch(h.origin + Routes.snapshot, { headers: h.operator });
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as { projects: Array<{ name: string }> };
      expect(snap.projects.some((p) => p.name === "Personal")).toBe(true);
    });
  });
});
