import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_HEADER_BYTES,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_MEDIA,
  COMPUTER_WS_FLOW_PROTOCOL,
  ComputerControlEnvelope,
  type ComputerTarget,
  decodeComputerFrameHeader,
  decodeComputerStreamPacket,
  decodeCursorPoseBinary,
  deviceProofPayload,
  encodeComputerFrameHeader,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { DeviceAccess } from "../connections/devices.ts";
import { createHostIdentity } from "../connections/identity.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { readWorkspaceDetails } from "../workspace/directory.ts";
import { ComputerCoordinator, computerCaptureSize } from "./coordinator.ts";
import type { MediaPipeFrame, PersistentIpcClient } from "./ipc-client.ts";
import { MediaBroker } from "./media-broker.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const TARGET: ComputerTarget = {
  id: "win-1",
  kind: "window",
  label: "Notes",
  detail: "Notes",
  appName: "Notes",
  pid: 1001,
  windowId: 101,
  displayId: 1,
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  spaceId: 1,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 1,
};

function makeMediaFrame(seq: number, keyframe: boolean, payloadBytes = 64): MediaPipeFrame {
  const payload = new Uint8Array(payloadBytes).fill(seq & 0xff);
  const meta = {
    version: 1 as const,
    codec: "h264_annexb" as const,
    flags: keyframe ? COMPUTER_FRAME_FLAG_KEYFRAME : 0,
    frameSeq: seq,
    geometryEpoch: 1,
    width: 1280,
    height: 800,
    payloadLen: payloadBytes,
    captureTsUs: seq * 33_333,
  };
  const header = encodeComputerFrameHeader(meta);
  const rawFrame = new Uint8Array(COMPUTER_FRAME_HEADER_BYTES + payloadBytes);
  rawFrame.set(header, 0);
  rawFrame.set(payload, COMPUTER_FRAME_HEADER_BYTES);
  return { meta, rawFrame, payload };
}

class FakeIpc extends EventEmitter {
  encoders = ["h264", "lossless"];
  mediaCapabilities:
    | {
        rustWebrtc: boolean;
        hevcWebrtc: boolean;
        opusAudio: boolean;
        directWs: boolean;
        browserMedia: boolean;
        inputFastPath: boolean;
        relayMux: boolean;
      }
    | undefined = undefined;
  openCalls: Array<Record<string, unknown>> = [];
  reconfigureCalls: Array<Record<string, unknown>> = [];
  requestIdrCalls: Array<{ streamId: string }> = [];
  subscribeMediaCalls: string[] = [];
  rtcOfferCalls: Array<Record<string, unknown>> = [];
  rtcIceCalls: Array<Record<string, unknown>> = [];
  rtcCloseCalls: Array<Record<string, unknown>> = [];
  rtcSendControlCalls: Array<Record<string, unknown>> = [];
  sessionRevokeCalls: Array<Record<string, unknown>> = [];
  deviceRevokeCalls: Array<Record<string, unknown>> = [];
  directConfigureCalls: Array<Record<string, unknown>> = [];
  ticketRegisterCalls: Array<Record<string, unknown>> = [];
  ticketRevokeCalls: Array<Record<string, unknown>> = [];
  directSendControlCalls: Array<Record<string, unknown>> = [];
  private mediaListeners = new Map<string, Set<(frame: MediaPipeFrame) => void>>();

  isConnected() {
    return true;
  }
  helloInfo() {
    return {
      encoders: this.encoders,
      ...(this.mediaCapabilities
        ? {
            capabilities: {
              pointerShape: true,
              backgroundInput: true,
              media: this.mediaCapabilities,
            },
          }
        : {}),
    };
  }
  async listTargets() {
    return { targets: [TARGET] };
  }
  async configure() {}
  async close() {}
  async openStream(params: Record<string, unknown>) {
    this.openCalls.push(params);
    return { streamId: "stream-1", width: 1280, height: 800, codec: "h264_annexb", geometryEpoch: 1 };
  }
  async closeStream(_params: { streamId: string }) {
    return { closed: true };
  }
  async reconfigureStream(params: Record<string, unknown>) {
    this.reconfigureCalls.push(params);
    return {};
  }
  async requestIdr(params: { streamId: string }) {
    this.requestIdrCalls.push(params);
    return {};
  }
  async mediaRtcOffer(params: Record<string, unknown>) {
    this.rtcOfferCalls.push(params);
    return {
      peerId: String(params.peerId),
      type: "answer" as const,
      sdp: "v=0\r\ns=rust-str0m\r\n",
      candidates: [
        { candidate: "candidate:1 1 UDP 2130706431 192.168.1.5 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
      ],
      codec: params.preferHevc ? "hevc_annexb" : "h264_annexb",
    };
  }
  async mediaRtcIce(params: Record<string, unknown>) {
    this.rtcIceCalls.push(params);
    return { ok: true };
  }
  async mediaRtcClose(params: Record<string, unknown>) {
    this.rtcCloseCalls.push(params);
    return { closed: true };
  }
  async mediaRtcSendControl(params: Record<string, unknown>) {
    this.rtcSendControlCalls.push(params);
    return { ok: true };
  }
  async mediaSessionRevoke(params: Record<string, unknown>) {
    this.sessionRevokeCalls.push(params);
    return { closedPeers: 1 };
  }
  async mediaDeviceRevoke(params: Record<string, unknown>) {
    this.deviceRevokeCalls.push(params);
    return { closedPeers: 1 };
  }
  async mediaDirectConfigure(params: Record<string, unknown>) {
    this.directConfigureCalls.push(params);
    return {
      candidates: [
        {
          scope: "loopback" as const,
          url: "ws://127.0.0.1:49900/media",
          ip: "127.0.0.1",
          port: 49900,
          protocol: "ramulus-computer-flow-v2",
        },
        ...(params.bindLan
          ? [
              {
                scope: "lan" as const,
                url: "ws://192.168.1.9:49900/media",
                ip: "192.168.1.9",
                port: 49900,
                protocol: "ramulus-computer-flow-v2",
              },
            ]
          : []),
        ...(params.bindTailscale
          ? [
              {
                scope: "tailscale" as const,
                url: "ws://100.78.44.9:49900/media",
                ip: "100.78.44.9",
                port: 49900,
                protocol: "ramulus-computer-flow-v2",
              },
            ]
          : []),
      ],
    };
  }
  async mediaTicketRevoke(params: { ticketHash: string }) {
    this.ticketRevokeCalls.push(params);
    return { revoked: true };
  }
  async mediaTicketRegister(params: Record<string, unknown>) {
    this.ticketRegisterCalls.push(params);
    return { registered: true, candidates: [] };
  }
  async mediaDirectSendControl(params: Record<string, unknown>) {
    this.directSendControlCalls.push(params);
    return { sent: true };
  }
  subscribeMedia(streamId: string, onFrame: (frame: MediaPipeFrame) => void) {
    this.subscribeMediaCalls.push(streamId);
    let set = this.mediaListeners.get(streamId);
    if (!set) {
      set = new Set();
      this.mediaListeners.set(streamId, set);
    }
    set.add(onFrame);
    return () => {
      set?.delete(onFrame);
    };
  }
  emitMedia(streamId: string, frame: MediaPipeFrame) {
    for (const listener of this.mediaListeners.get(streamId) ?? []) listener(frame);
  }
}

async function setupBroker(options?: {
  httpKeepaliveIntervalMs?: number;
  httpPoseIntervalMs?: number;
  abrStepDownCooldownMs?: number;
  abrStepUpWindowMs?: number;
  now?: () => number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-mb-"));
  const db = openDb(join(dir, "host.db"));
  const repo = new Repo(db, readWorkspaceDetails);
  const identity = createHostIdentity(db);
  const devices = new DeviceAccess(db, identity.identity, "MBHost", () => [
    {
      kind: "relay",
      origin: "wss://relay.example.test",
      hostPublicKey: "K".repeat(43),
      accessToken: "A".repeat(43),
    },
  ]);
  const ipc = new FakeIpc();
  const coordinator = new ComputerCoordinator({
    repo,
    ipc: ipc as unknown as PersistentIpcClient,
    ...(options?.now ? { now: options.now } : {}),
  });
  const broker = new MediaBroker({
    coordinator,
    ipc: ipc as unknown as PersistentIpcClient,
    devices,
    ...options,
  });
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => db.close(),
    () => coordinator.shutdown(),
    () => broker.shutdown(),
  );
  const actor = { kind: "local-operator" as const, actorId: "local-operator" };
  const session = await coordinator.openSession({ targetId: TARGET.id }, actor);
  return { ipc, coordinator, broker, actor, session, devices };
}

async function listenForViewers({
  broker,
  actor,
  session,
}: Pick<Awaited<ReturnType<typeof setupBroker>>, "broker" | "actor" | "session">) {
  const server = createServer().on("upgrade", (req, socket, head) => broker.handleUpgrade(req, socket, head));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing stream listener");

  return async () => {
    const issued = broker.issueStreamTicket(session.id, actor);
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}${issued.wsPath}`, [
      COMPUTER_WS_FLOW_PROTOCOL,
      `ramulus-stream-ticket.${issued.ticket}`,
    ]);
    cleanups.push(() => ws.terminate());
    await once(ws, "open");
    return ws;
  };
}

function pairedViewer(devices: DeviceAccess, relay = true) {
  const invite = devices.issue({
    scope: "all_workspaces",
    workspaceIds: [],
    capabilities: ["computer"],
    lanOrigin: "https://viewer.example.test",
    relay,
  });
  if (!invite) throw Error("No invitation");
  const key = generateKeyPairSync("ed25519");
  const input = {
    id: invite.id,
    code: invite.code,
    name: "Test Viewer",
    deviceToken: randomBytes(32).toString("base64url"),
    devicePublicKey: key.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    proof: "",
  };
  input.proof = sign(null, deviceProofPayload(invite.hostId, input), key.privateKey).toString("base64url");
  const deviceGrant = devices.redeem(input, false);
  if (!deviceGrant) throw Error("No grant");
  return { kind: "device" as const, actorId: deviceGrant.id, deviceGrant };
}

describe("Emergency stop media revocation", () => {
  async function directViewer() {
    const ctx = await setupBroker();
    ctx.coordinator.attachMediaBroker(ctx.broker);
    ctx.ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: false,
      opusAudio: true,
      directWs: true,
      browserMedia: false,
      inputFastPath: false,
      relayMux: false,
    };
    return ctx;
  }

  it("revokes an unused direct WS ticket even with no connected peer", async () => {
    const { ipc, broker, coordinator, session, actor } = await directViewer();
    const issued = await broker.issueStreamTicketWithDirect(session.id, actor);
    expect(issued.directCandidates).toHaveLength(1);
    expect(ipc.ticketRegisterCalls).toHaveLength(1);
    const stop = coordinator.emergencyStop(session.id, "test", actor, "one");
    expect(broker.consumeStreamTicket(session.id, issued.ticket)).toBeNull();
    expect(ipc.sessionRevokeCalls).toEqual([{ sessionId: session.id, reason: "emergency_stop" }]);
    expect(coordinator.getSessionStreamId(session.id)).toBeNull();
    await expect(stop).resolves.toMatchObject({ state: "stopped" });
    expect(() => broker.issueStreamTicket(session.id, actor)).toThrow();
  });

  it.each(["mediaSessionRevoke", "closeStream"] as const)(
    "does not confirm a failed %s and closes viewers first",
    async (step) => {
      const ctx = await directViewer();
      const { ipc, broker, coordinator, session, actor } = ctx;
      const connect = await listenForViewers(ctx);
      const ws = await connect();
      const close = once(ws, "close");
      const unused = await broker.issueStreamTicketWithDirect(session.id, actor);
      vi.spyOn(ipc, step).mockRejectedValueOnce(new Error("IPC lost"));
      const receipt = await coordinator.emergencyStop(session.id, "test", actor, "failed");
      expect(receipt.state).toBe("unconfirmed");
      expect(coordinator.getSession(session.id).state).toBe("stopped");
      expect(broker.consumeStreamTicket(session.id, unused.ticket)).toBeNull();
      await close;
      expect(coordinator.getSessionStreamId(session.id)).toBeNull();
    },
  );

  it.each(["direct", "viewer"])(
    "keeps a %s stop unconfirmed while a native open or its late close is outstanding",
    async (route) => {
      const ctx = await directViewer();
      const { ipc, broker, session, coordinator, actor } = ctx;
      let open!: () => void;
      const opening = new Promise<void>((resolve) => {
        open = resolve;
      });
      const original = ipc.openStream.bind(ipc);
      const started = vi.spyOn(ipc, "openStream").mockImplementationOnce(async (params) => {
        await opening;
        return original(params);
      });
      let finish!: () => void;
      const closing = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const close = vi.spyOn(ipc, "closeStream").mockImplementationOnce(async () => {
        await closing;
        return { closed: true };
      });
      const ticket =
        route === "direct" ? broker.issueStreamTicketWithDirect(session.id, actor).catch((e) => e.code) : undefined;
      if (!ticket) await (await listenForViewers(ctx))();
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      const stop = (key: string) => coordinator.emergencyStop(session.id, "test", actor, key);
      try {
        await expect(stop("opening")).resolves.toMatchObject({ state: "unconfirmed" });
        expect(coordinator.getSession(session.id).state).toBe("stopped");
        open();
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(close.mock.calls[0]?.[0]).toEqual({ streamId: "stream-1" });
        expect(coordinator.getSessionStreamId(session.id)).toBeNull();
        expect(ipc.ticketRegisterCalls).toHaveLength(0);
        await expect(stop("closing")).resolves.toMatchObject({ state: "unconfirmed" });
        finish();
        if (ticket) expect(await ticket).toBe("session_stopped");
        await new Promise((resolve) => setImmediate(resolve));
        await expect(stop("closed")).resolves.toMatchObject({ state: "stopped" });
        expect(close).toHaveBeenCalledOnce();
      } finally {
        open();
        finish();
      }
    },
  );

  it("retries only the unconfirmed native stream and preserves the original stop receipt", async () => {
    const ctx = await directViewer();
    const { broker, session, actor, coordinator, ipc } = ctx;
    await broker.issueStreamTicketWithDirect(session.id, actor);
    const close = vi.spyOn(ipc, "closeStream").mockResolvedValueOnce({ closed: false });
    const stop = (key: string) => coordinator.emergencyStop(session.id, "test", actor, key);
    await expect(stop("first")).resolves.toMatchObject({ state: "unconfirmed" });
    await expect(stop("first")).resolves.toMatchObject({ state: "unconfirmed" });
    expect(close).toHaveBeenCalledOnce();
    await expect(stop("verify")).resolves.toMatchObject({ state: "stopped" });
    expect(close.mock.calls.map(([input]) => input.streamId)).toEqual(["stream-1", "stream-1"]);
    await expect(stop("again")).resolves.toMatchObject({ state: "stopped" });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("does not publish a ticket that finished registering after stop", async () => {
    const { ipc, broker, coordinator, session, actor } = await directViewer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const register = vi.spyOn(ipc, "mediaTicketRegister").mockImplementationOnce(async () => {
      await gate;
      return { registered: true, candidates: [] };
    });
    const revoke = vi.spyOn(ipc, "mediaTicketRevoke");
    const issued = broker.issueStreamTicketWithDirect(session.id, actor);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    const stop = coordinator.emergencyStop(session.id, "test", actor, "late");
    expect(coordinator.getSession(session.id).state).toBe("stopped");
    const thrown = expect(issued).rejects.toMatchObject({ code: "session_stopped" });
    release();
    await thrown;
    await expect(stop).resolves.toMatchObject({ state: "stopped" });
    expect(revoke).toHaveBeenCalledOnce();
    expect(revoke.mock.calls[0]?.[0].ticketHash).toBe(register.mock.calls[0]?.[0].ticketHash);
  });
});

describe("Computer Live status invalidation", () => {
  it("uses only current viewer image headers as Live wake hints without opening another stream", async () => {
    const setup = await setupBroker();
    const { coordinator, ipc, session } = setup;
    const hint = vi.spyOn(coordinator.liveRunner, "notifyViewerFrame");
    const viewer = await (await listenForViewers(setup))();
    await vi.waitFor(() => expect(ipc.subscribeMediaCalls).toEqual(["stream-1"]));
    const frame = makeMediaFrame(1, true);
    ipc.emitMedia("stream-1", { ...frame, meta: { ...frame.meta, codec: "audio_pcm16" } });
    ipc.emitMedia("stream-1", { ...frame, meta: { ...frame.meta, codec: "audio_opus" } });
    expect(hint).not.toHaveBeenCalled();
    ipc.emitMedia("stream-1", frame);
    expect(hint).toHaveBeenCalledExactlyOnceWith(session.id, TARGET.id, frame.meta.geometryEpoch);
    viewer.close();
    await once(viewer, "close");
    await setup.broker.closeSession(session.id);
    ipc.emitMedia("stream-1", makeMediaFrame(2, false));
    expect(hint).toHaveBeenCalledOnce();
    expect(ipc.subscribeMediaCalls).toHaveLength(1);
  });

  it("sends only coalesced Host hints on the authorized session, never transcripts or viewer echoes", async () => {
    const setup = await setupBroker();
    const { coordinator, actor, session, ipc } = setup;
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, actor);
    await coordinator.transferMode(session.id, { mode: "live", liveSubMode: "guide" }, actor);
    const other = { ...TARGET, id: "win-2", pid: 2001, windowId: 202 };
    vi.spyOn(ipc, "listTargets").mockResolvedValue({ targets: [TARGET, other] });
    ipc.emit("targets.changed", { targets: [TARGET, other], geometryEpoch: 1 });
    const second = await coordinator.openSession({ targetId: other.id }, actor);
    const ws = await (await listenForViewers(setup))();
    const unrelated = await (await listenForViewers({ ...setup, session: second }))();
    const received: unknown[][] = [[], []];
    for (const [index, viewer] of [ws, unrelated].entries()) {
      viewer.on("message", (data) => {
        const packet = decodeComputerStreamPacket(new Uint8Array(data as Buffer));
        if (packet?.packetType !== COMPUTER_STREAM_PACKET_CONTROL) return;
        // Inspect the wire bytes without the SDK schema stripping unknown fields.
        const msg = JSON.parse(new TextDecoder().decode(packet.payload));
        if (msg.type.startsWith("live.")) received[index]!.push(msg);
      });
    }
    const hint = { type: "live.status.changed" } as const;
    await expect(coordinator.dispatchControl(session.id, hint, actor)).rejects.toMatchObject({ code: "bad_request" });
    ws.send(JSON.stringify(hint));
    await coordinator.liveRunner.start(session.id, { provider: "standard_agent" }, actor);
    for (let i = 0; i < 75; i++) {
      expect(coordinator.pushLiveTranscript(session.id, { text: `private ${i}` })).toBe(true);
    }
    await coordinator.liveRunner.interrupt(session.id);
    coordinator.liveRunner.resume(session.id);
    await coordinator.liveRunner.stop(session.id);
    await vi.waitFor(() => expect(received).toEqual([[hint, hint], []]));
    expect(coordinator.getLiveLoopStatus(session.id, actor).running).toBe(false);
    await setup.broker.closeSession(session.id);
    await coordinator.liveRunner.start(session.id, { provider: "standard_agent" }, actor);
    expect(received).toEqual([[hint, hint], []]);
  });
});

describe("Computer Live audio channel", () => {
  it("tears down the original viewer and invalidates its unused tickets on a confirmed window switch", async () => {
    const setup = await setupBroker();
    const { coordinator, actor, session, ipc, broker } = setup;
    const next = { ...TARGET, id: "win-2", pid: 2001, windowId: 202, label: "Chart" };
    vi.spyOn(ipc, "listTargets").mockResolvedValue({ targets: [TARGET, next] });
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, actor);
    await coordinator.transferMode(session.id, { mode: "live", liveSubMode: "act" }, actor);
    const connect = await listenForViewers(setup);
    const first = await connect();
    const closed = once(first, "close");
    await vi.waitFor(() => expect(ipc.openCalls.at(-1)?.targetId).toBe(TARGET.id));
    const oldTicket = broker.issueStreamTicket(session.id, actor);
    const transfer = { mode: "live" as const, targetId: next.id, expectedTargetId: TARGET.id };
    await expect(coordinator.transferMode(session.id, { ...transfer, expectedPid: 123 }, actor)).rejects.toMatchObject({
      code: "target_lost",
    });
    expect(first.readyState).toBe(WebSocket.OPEN);
    const switched = await coordinator.transferMode(session.id, { ...transfer, expectedPid: next.pid }, actor);
    await closed;
    expect(switched).toMatchObject({ id: session.id, targetId: next.id, liveSubMode: "guide" });
    expect(broker.consumeStreamTicket(session.id, oldTicket.ticket)).toBeNull();
    await expect(coordinator.transferMode(session.id, transfer, actor)).rejects.toMatchObject({
      code: "live_target_changed",
    });
    await connect();
    await vi.waitFor(() => expect(ipc.openCalls.at(-1)?.targetId).toBe(next.id));
  });

  it("returns audio only over the subscribing connection and detaches it on disconnect", async () => {
    const setup = await setupBroker();
    const connect = await listenForViewers(setup);
    const [first, second] = await Promise.all([connect(), connect()]);
    const push = vi.fn();
    const close = vi.fn();
    const scope = { liveRunId: "live-current", channelId: "private-channel" };
    const open = vi
      .spyOn(setup.coordinator, "openLiveAudio")
      .mockImplementation((_id, _run, _channel, _actor, send) => {
        send({ type: "live.audio.output", ...scope, seq: 0, pcm16: "AAA=", sampleRateHz: 24000 });
        return { ...scope, push, close };
      });
    const received = [[] as string[], [] as string[]];
    for (const [i, ws] of [first, second].entries()) {
      ws.on("message", (data) => {
        const packet = decodeComputerStreamPacket(new Uint8Array(data as Buffer));
        if (packet?.packetType !== COMPUTER_STREAM_PACKET_CONTROL) return;
        const msg = ComputerControlEnvelope.parse(JSON.parse(new TextDecoder().decode(packet.payload)));
        if (msg.type.startsWith("live.audio.")) received[i]!.push(msg.type);
      });
    }
    first.send(JSON.stringify({ type: "live.audio.open", ...scope }));
    await vi.waitFor(() => expect(received[0]).toEqual(["live.audio.output", "live.audio.state"]));
    expect(open).toHaveBeenCalledWith(
      setup.session.id,
      scope.liveRunId,
      scope.channelId,
      expect.objectContaining({ actorId: setup.actor.actorId }),
      expect.any(Function),
    );
    const data = { type: "live.audio.input", ...scope, seq: 1, pcm16: "AAA=" };
    second.send(JSON.stringify(data));
    first.send(JSON.stringify({ ...data, liveRunId: "old" }));
    first.send(JSON.stringify(data));
    await vi.waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith(1, "AAA="));
    first.close();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(received[1]).toEqual([]);
  });
});

describe("MediaBroker public direct consent", () => {
  it("separates TURN from direct access and discards outstanding allocations on revocation", async () => {
    const { broker, actor, coordinator, devices, session } = await setupBroker();
    const viewer = pairedViewer(devices);
    const settings = coordinator.getSettings();
    const enable = (allowManagedTurn: boolean) =>
      coordinator.updateSettings(
        { ...settings, streaming: { ...settings.streaming, remoteAccess: "relay", allowManagedTurn } },
        actor,
      );
    const signal = new AbortController().signal;
    const urls = ["turn:turn.cloudflare.com:3478?transport=udp" as const];
    const allocate = vi.fn(async () => ({
      iceTransportPolicy: "relay" as const,
      expiresAt: Date.now() + 300000,
      host: { urls, username: "host", credential: "host-only" },
      device: { urls, username: "device", credential: "device-only" },
    }));
    const issue = () => broker.prepareManagedMedia(session.id, viewer, allocate, signal);
    await expect(issue()).rejects.toMatchObject({ code: "forbidden" });
    expect(allocate).not.toHaveBeenCalled();
    enable(true);
    expect(() => broker.prepareDirectMedia(session.id, viewer)).toThrow();
    const ticket = await issue();
    expect(ticket.device.credential).toBe("device-only");
    expect(ticket).not.toHaveProperty("host");
    const pending = issue();
    enable(false);
    enable(true);
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      broker.handleWebRtcOffer(session.id, { type: "offer", sdp: "", directTicket: ticket.directTicket }, viewer),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("requires Host consent and a paired viewer even if Relay access is enabled", async () => {
    const { broker, actor, coordinator, devices, session } = await setupBroker();
    const viewer = pairedViewer(devices);
    const settings = coordinator.getSettings();
    const enable = (allowPublicDirect: boolean) =>
      coordinator.updateSettings(
        { ...settings, streaming: { ...settings.streaming, remoteAccess: "relay", allowPublicDirect } },
        actor,
      );
    expect(settings.streaming.allowPublicDirect).toBe(false);
    expect(() => broker.prepareDirectMedia(session.id, viewer)).toThrow(expect.objectContaining({ code: "forbidden" }));
    enable(false);
    expect(() => broker.prepareDirectMedia(session.id, viewer)).toThrow(expect.objectContaining({ code: "forbidden" }));
    enable(true);
    const lanOnly = pairedViewer(devices, false);
    expect(() => broker.prepareDirectMedia(session.id, lanOnly)).toThrow(
      expect.objectContaining({ code: "forbidden" }),
    );
    expect(() => broker.prepareDirectMedia(session.id, actor)).toThrow(expect.objectContaining({ code: "forbidden" }));
    const ticket = broker.prepareDirectMedia(session.id, viewer);
    enable(false);
    enable(true);
    await expect(
      broker.handleWebRtcOffer(session.id, { type: "offer", sdp: "", ...ticket }, viewer),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("binds a single-use ticket to its viewer and rejects expiry, invalid tickets and revoked grants before ICE", async () => {
    let clock = 10_000;
    const { broker, actor, coordinator, devices, ipc, session } = await setupBroker({ now: () => clock });
    ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: true,
      opusAudio: true,
      directWs: true,
      browserMedia: true,
      inputFastPath: true,
      relayMux: true,
    };
    const viewer = pairedViewer(devices);
    const other = pairedViewer(devices);
    const settings = coordinator.getSettings();
    coordinator.updateSettings(
      { ...settings, streaming: { ...settings.streaming, remoteAccess: "relay", allowPublicDirect: true } },
      actor,
    );
    // End the authorized attempt before creating an answer or gathering candidates.
    const remote = vi.spyOn(ipc, "mediaRtcOffer").mockRejectedValue(new Error("stop before ICE"));
    cleanups.push(() => remote.mockRestore());
    const offer = (directTicket: string, device = viewer) =>
      broker.handleWebRtcOffer(session.id, { type: "offer", sdp: "", directTicket }, device);
    const issue = () => broker.prepareDirectMedia(session.id, viewer).directTicket;
    const first = issue();
    await expect(offer("invalid")).rejects.toMatchObject({ code: "forbidden" });
    await expect(offer(first, other)).rejects.toMatchObject({ code: "forbidden" });
    expect(remote).not.toHaveBeenCalled();
    await expect(offer(first)).rejects.toThrow("stop before ICE");
    await expect(offer(first)).rejects.toMatchObject({ code: "forbidden" });
    const expired = issue();
    clock += 15_000;
    await expect(offer(expired)).rejects.toMatchObject({ code: "forbidden" });
    const revoked = issue();
    expect(devices.revoke(viewer.deviceGrant.id)).toBe(true);
    await expect(offer(revoked)).rejects.toMatchObject({ code: "forbidden" });
    expect(() => issue()).toThrow(expect.objectContaining({ code: "forbidden" }));
    expect(remote).toHaveBeenCalledTimes(1);
  });
});

describe("MediaBroker stream quality", () => {
  it("expires unused direct ticket actor bindings and revokes the native ticket", async () => {
    let clock = 10_000;
    const ctx = await setupBroker({ now: () => clock });
    ctx.coordinator.attachMediaBroker(ctx.broker);
    ctx.ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: false,
      opusAudio: true,
      directWs: true,
      browserMedia: false,
      inputFastPath: false,
      relayMux: false,
    };
    await ctx.broker.issueStreamTicketWithDirect(ctx.session.id, ctx.actor);
    clock += 40_000;
    await ctx.broker.issueStreamTicketWithDirect(ctx.session.id, ctx.actor);
    await vi.waitFor(() => expect(ctx.ipc.ticketRevokeCalls.length).toBeGreaterThan(0));
  });

  it("clamps viewer reconfigure requests to Host resource limits", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const viewer = new AbortController();
    cleanups.push(() => viewer.abort());
    broker.openHttpStream(session.id, actor, viewer.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    await coordinator.dispatchControl(
      session.id,
      { type: "stream.reconfigure", maxFps: 9999, maxBitrateBps: 999_999_999, maxWidth: 99999, maxHeight: 99999 },
      actor,
    );
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({
      maxFps: 120,
      maxBitrateBps: 20_000_000,
      maxWidth: 4096,
      maxHeight: 4096,
    });
  });

  it("keeps stable high-RTT video sharp, sheds decode pressure independently, and recovers under a display cap", async () => {
    let clock = 10_000;
    const ctx = await setupBroker({ now: () => clock, abrStepUpWindowMs: 2_000 });
    const { ipc, coordinator, actor, session } = ctx;
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, streaming: { ...settings.streaming, maxFps: 120 } }, actor);
    const connect = await listenForViewers(ctx);
    const ws = await connect();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    let seq = 0;
    const report = async (decodeMs: number, draw = true) => {
      clock += 1_000;
      if (draw) {
        ipc.emitMedia("stream-1", makeMediaFrame(++seq, true));
        ws.send(JSON.stringify({ type: "stream.frame_ack", frameSeq: seq, playbackFpsLimit: 60 }));
      }
      ws.send(
        JSON.stringify({
          type: "stream.telemetry",
          probeSeq: Math.floor(seq / 3),
          rttMs: 220,
          renderFps: 60,
          decodeMs,
          droppedFrames: 0,
        }),
      );
      const pong = once(ws, "pong");
      ws.ping();
      await pong;
    };
    for (let i = 0; i < 14; i++) await report(4);
    const baseBps = ipc.openCalls[0]?.maxBitrateBps;
    expect(ipc.reconfigureCalls).toEqual([expect.objectContaining({ maxFps: 60, maxBitrateBps: baseBps })]);
    await report(40);
    await report(40, false);
    expect(ipc.reconfigureCalls).toHaveLength(1);
    await report(40);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 50, maxBitrateBps: baseBps });
    await report(4);
    await report(4);
    expect(ipc.reconfigureCalls).toHaveLength(2);
    await report(4);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 60, maxBitrateBps: baseBps });
    const second = await connect();
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(120));
    await report(40);
    await report(40);
    expect(ipc.reconfigureCalls).toHaveLength(4);
    const closed = once(second, "close");
    second.close();
    await closed;
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 60, maxBitrateBps: baseBps }));
  });

  it("requires new queue-delay evidence before lowering bitrate and disregards a stale report after idle", async () => {
    let clock = 10_000;
    const ctx = await setupBroker({ now: () => clock });
    const { ipc, coordinator, session } = ctx;
    const connect = await listenForViewers(ctx);
    const ws = await connect();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    let seq = 0;
    const report = async (probeSeq: number, rttMs: number, bufferFrames: number) => {
      clock += 1_000;
      ipc.emitMedia("stream-1", makeMediaFrame(++seq, true));
      ws.send(JSON.stringify({ type: "stream.frame_ack", frameSeq: seq }));
      ws.send(JSON.stringify({ type: "stream.telemetry", probeSeq, rttMs, bufferFrames }));
      const pong = once(ws, "pong");
      ws.ping();
      await pong;
    };
    await report(1, 220, 0);
    await report(2, 360, 0);
    expect(ipc.reconfigureCalls).toHaveLength(0);
    await report(3, 390, 7);
    const reduced = Math.round(Number(ipc.openCalls[0]?.maxBitrateBps) * 0.72);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 50, maxBitrateBps: reduced });
    await report(3, 390, 7);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 40, maxBitrateBps: reduced });
    await report(4, 220, 0);
    clock += 35_000;
    await report(5, 390, 0);
    expect(ipc.reconfigureCalls).toHaveLength(2);
    await report(6, 390, 7);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 30, maxBitrateBps: reduced });
  });

  it("applies a WebSocket viewer's display cap only while it is the sole subscriber", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, streaming: { ...settings.streaming, maxFps: 120 } }, actor);
    const connect = await listenForViewers({ broker, actor, session });
    const slow = await connect();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    const acknowledge = (frameSeq: number, playbackFpsLimit?: 60 | 90) =>
      slow.send(JSON.stringify({ type: "stream.frame_ack", frameSeq, playbackFpsLimit }));

    ipc.emitMedia("stream-1", makeMediaFrame(1, true));
    acknowledge(1, 60);
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(60));
    const fast = await connect();
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(120));

    ipc.emitMedia("stream-1", makeMediaFrame(2, true));
    acknowledge(2, 90);
    const pong = once(slow, "pong");
    slow.ping();
    await pong;
    expect(ipc.reconfigureCalls.map(({ maxFps }) => maxFps)).toEqual([60, 120]);
    const closeFast = once(fast, "close");
    fast.close();
    await closeFast;
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(90));
    expect(ipc.reconfigureCalls.map(({ maxFps }) => maxFps)).toEqual([60, 120, 90]);
    expect(new Set(ipc.reconfigureCalls.map(({ maxBitrateBps }) => maxBitrateBps)).size).toBe(1);

    ipc.emitMedia("stream-1", makeMediaFrame(3, true));
    acknowledge(3);
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(120));
  });

  it("lets Auto fall back before allocating WebRTC for a lossless-only daemon", async () => {
    const { ipc, broker, actor, session } = await setupBroker();
    ipc.encoders = ["lossless"];

    await expect(broker.handleWebRtcOffer(session.id, { type: "offer", sdp: "" }, actor)).rejects.toMatchObject({
      code: "webrtc_codec_unsupported",
    });
    expect(ipc.openCalls).toHaveLength(0);
  });

  it("requests a fresh frame when another viewer joins an open stream", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const viewers = new AbortController();
    cleanups.push(() => viewers.abort());
    broker.openHttpStream(session.id, actor, viewers.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    expect(ipc.requestIdrCalls).toHaveLength(0);

    broker.openHttpStream(session.id, actor, viewers.signal);
    expect(ipc.openCalls).toHaveLength(1);
    expect(ipc.requestIdrCalls).toEqual([{ streamId: "stream-1" }]);
  });

  it("preserves Retina pixels in Auto and Smooth, with a smaller Saver frame", () => {
    const bounds = { ...TARGET.bounds, width: 1600, height: 900 };
    expect(computerCaptureSize(bounds, "smooth", 2)).toEqual({ maxWidth: 2880, maxHeight: 1620 });
    expect(computerCaptureSize(bounds, "auto", 2)).toEqual({ maxWidth: 2880, maxHeight: 1620 });
    expect(computerCaptureSize(bounds, "sharp", 2)).toEqual({ maxWidth: 3200, maxHeight: 1800 });
    expect(computerCaptureSize(bounds, "saver", 2)).toEqual({ maxWidth: 1280, maxHeight: 720 });
  });

  it("forwards the viewer's normalized lossless region to the daemon", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const viewer = new AbortController();
    cleanups.push(() => viewer.abort());
    broker.openHttpStream(session.id, actor, viewer.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));

    await coordinator.dispatchControl(
      session.id,
      { type: "stream.reconfigure", roi: { nx: 0.25, ny: 0.2, nw: 0.5, nh: 0.6 } },
      actor,
    );
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ streamId: "stream-1", roi: [0.25, 0.2, 0.5, 0.6] });
  });

  it("keeps an open shared capture on H.264 while WebRTC needs it", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const viewer = new AbortController();
    cleanups.push(() => viewer.abort());
    broker.openHttpStream(session.id, actor, viewer.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));

    coordinator.requireSessionStreamH264(session.id, true);
    await coordinator.dispatchControl(session.id, { type: "stream.reconfigure", codec: "hevc" }, actor);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ streamId: "stream-1", codec: "h264" });

    coordinator.requireSessionStreamH264(session.id, false);
    await vi.waitFor(() =>
      expect(ipc.reconfigureCalls.at(-1)).toMatchObject({
        streamId: "stream-1",
        codec: coordinator.getSettings().streaming.encoderPreference,
      }),
    );
  });

  it("keeps the session's 120 FPS target when the last viewer disconnects and returns", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker();
    const firstViewer = new AbortController();
    cleanups.push(() => firstViewer.abort());
    broker.openHttpStream(session.id, actor, firstViewer.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    expect(ipc.openCalls[0]).toMatchObject({ maxFps: 60 });

    await coordinator.dispatchControl(session.id, { type: "stream.reconfigure", qualityPreset: "smooth" }, actor);
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 120 });
    expect(coordinator.getSession(session.id, actor).qualityPreset).toBe("smooth");
    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 128 * 1024));
    ipc.emitMedia("stream-1", makeMediaFrame(2, false));
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(115));

    firstViewer.abort();
    expect(coordinator.getSessionStreamId(session.id)).toBeNull();

    const secondViewer = new AbortController();
    cleanups.push(() => secondViewer.abort());
    broker.openHttpStream(session.id, actor, secondViewer.signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    expect(ipc.openCalls[1]).toMatchObject({ maxFps: 120 });
  });
});

describe("MediaBroker Path C weak-network resilience", () => {
  it("scales HTTP from the selected bitrate and releases temporary ceilings after recovery", async () => {
    let clock = 10_000;
    const { broker, coordinator, actor, session, ipc } = await setupBroker({
      now: () => clock,
      abrStepUpWindowMs: 1_000,
    });
    const reader = broker.openHttpStream(session.id, actor, new AbortController().signal).getReader();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    await coordinator.dispatchControl(
      session.id,
      { type: "stream.reconfigure", maxBitrateBps: 12_000_000, maxFps: 42 },
      actor,
    );
    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 128 * 1024));
    ipc.emitMedia("stream-1", makeMediaFrame(2, false));
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 37, maxBitrateBps: 7_800_000 }));
    await reader.read();
    for (let seq = 3; seq <= 5; seq++) {
      clock += 1_100;
      ipc.emitMedia("stream-1", makeMediaFrame(seq, true));
      await reader.read();
    }
    await vi.waitFor(() =>
      expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 42, maxBitrateBps: 12_000_000 }),
    );
    await coordinator.dispatchControl(
      session.id,
      { type: "stream.reconfigure", maxFps: 60, maxBitrateBps: 18_000_000 },
      actor,
    );
    expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 60, maxBitrateBps: 18_000_000 });
    await reader.cancel();
  });

  it("reconciles Lite and full subscribers that change while capture opens, keeping the full rate and audio preference", async () => {
    const { broker, coordinator, actor, session, ipc } = await setupBroker();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, streaming: { ...settings.streaming, audioEnabled: true } }, actor);
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = ipc.openStream.bind(ipc);
    vi.spyOn(ipc, "openStream").mockImplementation(async (params) => {
      const opened = await original(params);
      await opening;
      return opened;
    });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    broker.openHttpStream(session.id, actor, ac.signal, { relayLite: true });
    await vi.waitFor(() => expect(ipc.openCalls).toHaveLength(1));
    expect(ipc.openCalls[0]).toMatchObject({ maxFps: 1, maxBitrateBps: 250_000, audioEnabled: false });
    const full = broker.openHttpStream(session.id, actor, ac.signal);
    release();
    await vi.waitFor(() =>
      expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 60, maxBitrateBps: 20_000_000, audioEnabled: true }),
    );
    await coordinator.dispatchControl(
      session.id,
      { type: "stream.reconfigure", maxFps: 42, maxBitrateBps: 8_000_000 },
      actor,
    );
    broker.openHttpStream(session.id, actor, ac.signal, { relayLite: true });
    await full.cancel();
    await vi.waitFor(() =>
      expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 1, maxBitrateBps: 250_000, audioEnabled: false }),
    );
    broker.openHttpStream(session.id, actor, ac.signal);
    await vi.waitFor(() =>
      expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: 42, maxBitrateBps: 8_000_000, audioEnabled: true }),
    );
  });

  it("emits lightweight idle keepalive frames understood and safely ignored by computer-client", async () => {
    const { broker, actor, session } = await setupBroker({ httpKeepaliveIntervalMs: 40 });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();

    // No video frames are pushed; keepalive should arrive after ~40ms of idle.
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Keepalive did not arrive")), 500)),
    ]);
    expect(first.done).toBe(false);
    const pkt = decodeComputerStreamPacket(first.value!);
    expect(pkt?.packetType).toBe(COMPUTER_STREAM_PACKET_CONTROL);
    const parsedJson = JSON.parse(new TextDecoder().decode(pkt!.payload)) as { type: string };
    expect(parsedJson.type).toBe("ping");
    // Must not match a user-facing control envelope so computer-client ignores it cleanly without callbacks.
    expect(ComputerControlEnvelope.safeParse(parsedJson).success).toBe(false);
    await reader.cancel();
  });

  it("coalesces 60Hz cursor.pose events to latest-wins at 12-15Hz on HTTP/Relay streams", async () => {
    const { ipc, broker, actor, session } = await setupBroker({
      httpKeepaliveIntervalMs: 60_000,
      httpPoseIntervalMs: 65,
    });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();
    const receivedSeqs: number[] = [];

    const readLoop = (async () => {
      while (!ac.signal.aborted) {
        const res = await reader.read();
        if (res.done) break;
        const pkt = decodeComputerStreamPacket(res.value);
        if (pkt?.packetType === COMPUTER_STREAM_PACKET_CURSOR_POSE) {
          const pose = decodeCursorPoseBinary(pkt.payload);
          if (pose) receivedSeqs.push(pose.seq);
        }
      }
    })();

    // Blast 20 pose updates within ~10ms (simulating 60Hz burst).
    for (let seq = 1; seq <= 20; seq++) {
      ipc.emit("cursor.pose", {
        sessionId: session.id,
        actorId: "agent-1",
        actorKind: "agent",
        nx: seq / 20,
        ny: 0.5,
        rotationRad: 0,
        action: "move",
        seq,
      });
    }

    await vi.waitFor(() => expect(receivedSeqs.at(-1)).toBe(20));
    // Leading edge (seq 1) + coalesced latest edge (seq 20) — far fewer than 20 packets!
    expect(receivedSeqs.length).toBeLessThanOrEqual(3);
    expect(receivedSeqs.at(-1)).toBe(20);

    ac.abort();
    await readLoop.catch(() => {});
  });

  it("steps ABR down to 5fps floor with bitrate scaling, drops stale keyframes, and uses hysteresis on recovery", async () => {
    let clock = 10_000;
    const { ipc, broker, coordinator, actor, session } = await setupBroker({
      httpKeepaliveIntervalMs: 60_000,
      abrStepDownCooldownMs: 100,
      abrStepUpWindowMs: 1_000,
      now: () => clock,
    });
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, streaming: { ...settings.streaming, maxFps: 30 } }, actor);
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    await vi.waitFor(() => expect(ipc.reconfigureCalls).toBeDefined());
    // Allow openStream microtask to finish registering streamId on coordinator.
    await new Promise((r) => setTimeout(r, 15));

    // One large frame fills the byte budget immediately.
    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 128 * 1024));

    // Consumer does NOT read while severe congestion happens over 6 step-down intervals.
    for (let i = 0; i < 6; i++) {
      clock += 150;
      ipc.emitMedia("stream-1", makeMediaFrame(10 + i * 2, false)); // delta dropped
      ipc.emitMedia("stream-1", makeMediaFrame(11 + i * 2, true)); // newer keyframe evicts older stale keyframe
    }

    // Verify ABR stepped all the way down to 5fps floor and scaled maxBitrateBps down.
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(5));
    const fpsHistory = ipc.reconfigureCalls.map((c) => c.maxFps as number);
    const bitrateHistory = ipc.reconfigureCalls.map((c) => c.maxBitrateBps as number);
    expect(Math.min(...fpsHistory)).toBe(5);
    expect(bitrateHistory.at(-1)!).toBeLessThan(bitrateHistory[0]!);
    const reconfigCountBeforeDrain = ipc.reconfigureCalls.length;

    // Now consumer starts reading: gets frame 1 (already buffered), then jumps straight to latest keyframe (seq 21)!
    const reader = stream.getReader();
    const read1 = await reader.read();
    const pkt1 = decodeComputerStreamPacket(read1.value!);
    expect(pkt1?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    expect(decodeComputerFrameHeader(pkt1!.payload)?.frameSeq).toBe(1);

    const read2 = await reader.read();
    const pkt2 = decodeComputerStreamPacket(read2.value!);
    expect(pkt2?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    // Stale keyframes 11, 13, 15, 17, 19 were evicted; consumer receives ONLY latest keyframe 21!
    expect(decodeComputerFrameHeader(pkt2!.payload)?.frameSeq).toBe(21);

    // Hysteresis: immediate drain within < abrStepUpWindowMs (1000ms) must NOT step FPS back up yet.
    clock += 200;
    ipc.emitMedia("stream-1", makeMediaFrame(22, false));
    await reader.read();
    expect(ipc.reconfigureCalls.length).toBe(reconfigCountBeforeDrain);

    // After sustained clear window >= abrStepUpWindowMs (1000ms), ABR gradually steps back up (5 -> 10 fps + higher bitrate).
    clock += 1_100;
    ipc.emitMedia("stream-1", makeMediaFrame(23, false));
    await reader.read();
    await vi.waitFor(() => expect(ipc.reconfigureCalls.length).toBe(reconfigCountBeforeDrain + 1));
    const steppedUp = ipc.reconfigureCalls.at(-1)!;
    expect(steppedUp.maxFps).toBe(10);
    expect(steppedUp.maxBitrateBps as number).toBeGreaterThan(bitrateHistory.at(-1)!);

    await reader.cancel();
  });

  it("restores the selected rate when a second viewer joins a throttled capture and isolates further backpressure", async () => {
    let clock = 10_000;
    const { ipc, broker, coordinator, actor, session } = await setupBroker({
      abrStepDownCooldownMs: 100,
      now: () => clock,
    });
    const slow = broker.openHttpStream(session.id, actor, new AbortController().signal);
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));
    await coordinator.dispatchControl(session.id, { type: "stream.reconfigure", maxFps: 42 }, actor);
    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 128 * 1024));
    ipc.emitMedia("stream-1", makeMediaFrame(2, false));
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(37));

    const fast = broker.openHttpStream(session.id, actor, new AbortController().signal).getReader();
    await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)?.maxFps).toBe(42));
    const callCount = ipc.reconfigureCalls.length;

    for (let seq = 3; seq <= 9; seq++) {
      clock += 150;
      const frameRead = fast.read();
      ipc.emitMedia("stream-1", makeMediaFrame(seq, true));
      const { value } = await frameRead;
      expect(decodeComputerFrameHeader(decodeComputerStreamPacket(value!)!.payload)?.frameSeq).toBe(seq);
    }
    await slow.cancel();
    expect(ipc.reconfigureCalls).toHaveLength(callCount);
    await fast.cancel();
  });

  it("waits for a fresh video keyframe after a buffered keyframe loses its dependent frames", async () => {
    const { ipc, broker, coordinator, actor, session } = await setupBroker();
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    const reader = broker.openHttpStream(session.id, actor, abort.signal).getReader();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));

    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 128 * 1024));
    ipc.emitMedia("stream-1", makeMediaFrame(2, true));
    ipc.emitMedia("stream-1", makeMediaFrame(3, false));
    const readSequence = async () => {
      const { value } = await reader.read();
      const packet = value && decodeComputerStreamPacket(value);
      return packet && decodeComputerFrameHeader(packet.payload)?.frameSeq;
    };
    expect(await readSequence()).toBe(1);
    expect(await readSequence()).toBe(2);
    await vi.waitFor(() => expect(ipc.requestIdrCalls).toEqual([{ streamId: "stream-1" }]));

    ipc.emitMedia("stream-1", makeMediaFrame(4, false));
    ipc.emitMedia("stream-1", makeMediaFrame(5, true));
    ipc.emitMedia("stream-1", makeMediaFrame(6, false));
    expect(await readSequence()).toBe(5);
    expect(await readSequence()).toBe(6);
    expect(ipc.requestIdrCalls).toHaveLength(1);
    await reader.cancel();
  });

  it("closes active HTTP streams cleanly when daemon IPC disconnects or openStream fails", async () => {
    const { ipc, broker, actor, session } = await setupBroker({ httpKeepaliveIntervalMs: 60_000 });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();
    await new Promise((r) => setTimeout(r, 15));

    // Emit IPC disconnect -> subscriber stream must terminate cleanly instead of hanging forever.
    ipc.emit("disconnected", new Error("daemon exited"));
    const ended = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Stream did not close on disconnect")), 500)),
    ]);
    expect(ended.done).toBe(true);
  });

  it("fails stream subscribers immediately instead of hanging when openStream rejects", async () => {
    const { ipc, broker, actor, session } = await setupBroker({ httpKeepaliveIntervalMs: 60_000 });
    ipc.openStream = async () => {
      throw new Error("ScreenCaptureKit target unavailable");
    };
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();
    const ended = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Stream hung after openStream failure")), 500),
      ),
    ]);
    expect(ended.done).toBe(true);
  });

  it("accepts Capacitor mobile and Electron file:// origins on WebSocket upgrade and rejects untrusted third-party origins", async () => {
    const { broker, session } = await setupBroker();
    const makeSocket = () => {
      const writes: string[] = [];
      let destroyed = false;
      return {
        writes,
        get destroyed() {
          return destroyed;
        },
        write(chunk: string) {
          writes.push(chunk);
          return true;
        },
        destroy() {
          destroyed = true;
        },
      };
    };

    const evilSock = makeSocket();
    const handledEvil = broker.handleUpgrade(
      {
        url: `/api/computer/sessions/${session.id}/stream`,
        headers: { origin: "https://evil.example", host: "192.168.1.20:4317" },
      } as never,
      evilSock as never,
      Buffer.alloc(0),
    );
    expect(handledEvil).toBe(true);
    expect(evilSock.writes.join("")).toContain("403 Forbidden");

    // Packaged Electron `file://` and Capacitor mobile origins pass Origin check (only fail later on invalid ticket 401).
    for (const origin of ["file://", "capacitor://localhost"]) {
      const sock = makeSocket();
      const handled = broker.handleUpgrade(
        {
          url: `/api/computer/sessions/${session.id}/stream`,
          headers: {
            origin,
            host: "127.0.0.1:4317",
            "sec-websocket-protocol": "ramulus-computer-v2, ramulus-stream-ticket.invalid-ticket-value",
          },
        } as never,
        sock as never,
        Buffer.alloc(0),
      );
      expect(handled).toBe(true);
      expect(sock.writes.join("")).toContain("401 Unauthorized");
      expect(sock.writes.join("")).not.toContain("403");
    }
  });

  it("shows the last lease position to the first viewer without restarting its lifetime", async () => {
    let now = Date.now();
    const { ipc, broker, coordinator, actor, session } = await setupBroker({ now: () => now });
    const cursor = { actorId: "a-check", label: "核对订单" };
    vi.spyOn(coordinator, "agentCursor").mockReturnValue(cursor);
    ipc.emit("cursor.pose", {
      sessionId: session.id,
      actorId: session.id,
      actorKind: "agent",
      nx: 0,
      ny: 0,
      screenX: 320,
      screenY: 400,
      rotationRad: 0,
      action: "click",
      seq: 7,
    });
    now += 17_000;
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    const reader = broker.openHttpStream(session.id, actor, abort.signal).getReader();
    const packet = decodeComputerStreamPacket((await reader.read()).value!);
    expect(packet?.packetType).toBe(COMPUTER_STREAM_PACKET_CONTROL);
    expect(JSON.parse(new TextDecoder().decode(packet!.payload))).toMatchObject({
      type: "cursor.pose",
      actorId: cursor.actorId,
      label: cursor.label,
      ageMs: 17_000,
      nx: 0.25,
      ny: 0.5,
    });
  });

  it("normalizes screen-space Agent cursor poses against target bounds, announces metadata, and skips human poses", async () => {
    const { ipc, broker, coordinator, actor, session } = await setupBroker({
      httpKeepaliveIntervalMs: 60_000,
    });
    // Place the session on a negative-X secondary display (`x: -1280, y: 0, width: 1280, height: 800`).
    const vdSession = {
      ...session,
      target: {
        ...session.target,
        id: "display:55",
        kind: "display" as const,
        bounds: { x: -1280, y: 0, width: 1280, height: 800 },
      },
    };
    const origGet = coordinator.repo.computerSession.bind(coordinator.repo);
    coordinator.repo.computerSession = (id: string) => (id === session.id ? vdSession : origGet(id));

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();

    const controls: Array<Record<string, unknown>> = [];
    const binaries: Array<{ actorIndex: number; nx: number; ny: number; action: string }> = [];
    const readLoop = (async () => {
      while (!ac.signal.aborted) {
        const res = await reader.read();
        if (res.done) break;
        const pkt = decodeComputerStreamPacket(res.value);
        if (!pkt) continue;
        if (pkt.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
          controls.push(JSON.parse(new TextDecoder().decode(pkt.payload)));
        } else if (pkt.packetType === COMPUTER_STREAM_PACKET_CURSOR_POSE) {
          const decoded = decodeCursorPoseBinary(pkt.payload);
          if (decoded) {
            binaries.push({
              actorIndex: decoded.actorIndex,
              nx: decoded.nx,
              ny: decoded.ny,
              action: decoded.action,
            });
          }
        }
      }
    })();

    // Human pose must NEVER be broadcast as an Agent cursor.
    ipc.emit("cursor.pose", {
      sessionId: session.id,
      actorId: "human-1",
      actorKind: "human",
      nx: 0.1,
      ny: 0.1,
      rotationRad: 0,
      action: "move",
      seq: 1,
    });

    // Agent pose in global macOS screen points: center of secondary display (-640, 400) -> (0.5, 0.5).
    ipc.emit("cursor.pose", {
      sessionId: session.id,
      actorId: "agent-codex",
      actorKind: "agent",
      label: "Codex",
      nx: 0.99,
      ny: 0.99,
      screenX: -640,
      screenY: 400,
      rotationRad: 0.12,
      action: "click",
      seq: 2,
    });

    await vi.waitFor(() => {
      expect(controls.length).toBeGreaterThanOrEqual(1);
      expect(binaries.length).toBeGreaterThanOrEqual(1);
    });

    const meta = controls.find((c) => c.type === "cursor.pose");
    expect(meta).toMatchObject({
      type: "cursor.pose",
      actorId: "agent-codex",
      actorKind: "agent",
      label: "Codex",
      action: "click",
    });
    expect(Number(meta?.nx)).toBeCloseTo(0.5, 2);
    expect(Number(meta?.ny)).toBeCloseTo(0.5, 2);
    expect(binaries).toHaveLength(1);
    expect(binaries[0]!.actorIndex).toBeGreaterThanOrEqual(1);
    expect(binaries[0]!.nx).toBeCloseTo(0.5, 2);
    expect(binaries[0]!.ny).toBeCloseTo(0.5, 2);
    expect(binaries[0]!.action).toBe("click");

    ac.abort();
    await readLoop.catch(() => {});
  });

  it("closes subscribers on computer.session.removed and performs zero SQLite queries on 60Hz cursor.pose", async () => {
    const { ipc, coordinator, broker, actor, session } = await setupBroker({ httpKeepaliveIntervalMs: 500 });
    coordinator.attachMediaBroker(broker);
    const repo = coordinator.repo;

    const ac = new AbortController();
    const stream = broker.openHttpStream(session.id, actor, ac.signal);
    const reader = stream.getReader();

    await vi.waitFor(() => {
      expect(ipc.openCalls).toHaveLength(1);
    });

    // Spy on repo.computerSession and repo.agent during 30 cursor.pose events -> must do 0 SQLite lookups!
    const sessionSpy = vi.spyOn(repo, "computerSession");
    const agentSpy = vi.spyOn(repo, "agent");
    // Prime agent cache once on first pose if label omitted, then verify subsequent poses do 0 queries.
    ipc.emit("cursor.pose", {
      sessionId: session.id,
      actorId: "agent-hot",
      actorKind: "agent",
      nx: 0.25,
      ny: 0.5,
      screenX: 320,
      screenY: 400,
      rotationRad: 0,
      action: "move",
      seq: 1,
    });
    sessionSpy.mockClear();
    agentSpy.mockClear();
    for (let i = 2; i <= 30; i++) {
      ipc.emit("cursor.pose", {
        sessionId: session.id,
        actorId: "agent-hot",
        actorKind: "agent",
        nx: 0.3,
        ny: 0.4,
        screenX: 400,
        screenY: 320,
        rotationRad: 0,
        action: "move",
        seq: i,
      });
    }
    expect(sessionSpy).toHaveBeenCalledTimes(0);
    expect(agentSpy).toHaveBeenCalledTimes(0);

    // Closing the session immediately closes the HTTP stream cleanly (EOF, no zombie keepalives)
    await coordinator.closeSession(session.id, actor);
    let reachedDone = false;
    for (let i = 0; i < 20; i++) {
      const next = await reader.read();
      if (next.done) {
        reachedDone = true;
        break;
      }
    }
    expect(reachedDone).toBe(true);
    ac.abort();
  });

  it("preserves video sequence numbers across independently queued audio", async () => {
    const { ipc, broker, coordinator, actor, session } = await setupBroker({
      httpKeepaliveIntervalMs: 60_000,
    });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const reader = broker.openHttpStream(session.id, actor, ac.signal).getReader();
    await vi.waitFor(() => expect(coordinator.getSessionStreamId(session.id)).toBe("stream-1"));

    const makeAudioFrame = (seq: number) => {
      const payload = new Uint8Array(64);
      const header = encodeComputerFrameHeader({
        codec: "audio_pcm16",
        flags: 0,
        frameSeq: seq,
        geometryEpoch: 1,
        width: 48,
        height: 2,
        payloadLen: payload.byteLength,
        captureTsUs: seq * 20_000,
      });
      const rawFrame = new Uint8Array(header.byteLength + payload.byteLength);
      rawFrame.set(header, 0);
      rawFrame.set(payload, header.byteLength);
      return {
        meta: {
          version: 1 as const,
          codec: "audio_pcm16" as const,
          flags: 0,
          frameSeq: seq,
          geometryEpoch: 1,
          width: 48,
          height: 2,
          payloadLen: payload.byteLength,
          captureTsUs: seq * 20_000,
        },
        payload,
        rawFrame,
      };
    };

    // Audio arrives with its own sequence and can skip packets without affecting video.
    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 120));
    ipc.emitMedia("stream-1", makeAudioFrame(31));
    ipc.emitMedia("stream-1", makeMediaFrame(2, false, 120));
    ipc.emitMedia("stream-1", makeAudioFrame(35));
    ipc.emitMedia("stream-1", makeMediaFrame(3, false, 120));

    const videoSeqs: number[] = [];
    let audioPackets = 0;
    for (let i = 0; i < 5; i++) {
      const { value } = await reader.read();
      const pkt = value && decodeComputerStreamPacket(value);
      if (pkt?.packetType === COMPUTER_STREAM_PACKET_MEDIA) {
        videoSeqs.push(decodeComputerFrameHeader(pkt.payload)!.frameSeq);
      } else if (pkt && pkt.packetType === 0x04) {
        audioPackets++;
      }
    }
    expect(audioPackets).toBe(2);
    // Stripped audio frames must not create gaps in media frameSeq (would otherwise trigger continuous IDR stalls).
    expect(videoSeqs).toEqual([1, 2, 3]);
    await reader.cancel();
  });

  it("enforces Free Relay Lite guardrails (0.5 FPS keyframes, muted audio, 1 FPS capture cap) on openHttpStream", async () => {
    let nowMs = 10_000;
    const { ipc, broker, actor, session } = await setupBroker({ now: () => nowMs });
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const stream = broker.openHttpStream(session.id, actor, ac.signal, { relayLite: true });
    const reader = stream.getReader();
    await vi.waitFor(() => expect(ipc.openCalls).toHaveLength(1));

    // Single viewer on Free Relay Lite opens the daemon capture stream directly at 1 FPS / 250 kbps with audio disabled.
    expect(ipc.openCalls[0]).toMatchObject({ maxFps: 1, maxBitrateBps: 250_000, audioEnabled: false });

    // First packet must be the `stream.relay_lite` control notice.
    const first = await reader.read();
    const noticePkt = first.value && decodeComputerStreamPacket(first.value);
    expect(noticePkt?.packetType).toBe(COMPUTER_STREAM_PACKET_CONTROL);
    expect(JSON.parse(new TextDecoder().decode(noticePkt!.payload))).toEqual({
      type: "stream.relay_lite",
      active: true,
      maxFps: 0.5,
      audioMuted: true,
    });

    // Audio packets are dropped completely, P-frames are dropped, and keyframes are spaced >= 2000ms.
    const audioPayload = new Uint8Array(64);
    const audioHeader = encodeComputerFrameHeader({
      codec: "audio_pcm16",
      flags: 0,
      frameSeq: 23,
      geometryEpoch: 1,
      width: 48,
      height: 2,
      payloadLen: audioPayload.byteLength,
      captureTsUs: 40_000,
    });
    const rawAudio = new Uint8Array(audioHeader.byteLength + audioPayload.byteLength);
    rawAudio.set(audioHeader, 0);
    rawAudio.set(audioPayload, audioHeader.byteLength);

    ipc.emitMedia("stream-1", makeMediaFrame(1, true, 120)); // emitted at t=10_000
    ipc.emitMedia("stream-1", {
      meta: {
        version: 1,
        codec: "audio_pcm16",
        flags: 0,
        frameSeq: 23,
        geometryEpoch: 1,
        width: 48,
        height: 2,
        payloadLen: audioPayload.byteLength,
        captureTsUs: 40_000,
      },
      payload: audioPayload,
      rawFrame: rawAudio,
    }); // muted
    nowMs = 10_500;
    ipc.emitMedia("stream-1", makeMediaFrame(3, true, 120)); // < 2000ms -> dropped
    ipc.emitMedia("stream-1", makeMediaFrame(4, false, 120)); // P-frame -> dropped
    nowMs = 12_100;
    ipc.emitMedia("stream-1", makeMediaFrame(5, true, 120)); // >= 2000ms -> emitted

    const r1 = await reader.read();
    const r2 = await reader.read();
    const p1 = r1.value && decodeComputerStreamPacket(r1.value);
    const p2 = r2.value && decodeComputerStreamPacket(r2.value);
    expect(p1?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    expect(p2?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    expect(decodeComputerFrameHeader(p1!.payload)!.frameSeq).toBe(1);
    expect(decodeComputerFrameHeader(p2!.payload)!.frameSeq).toBe(5);
    await reader.cancel();
  });
});

describe("MediaBroker native Rust WebRTC delegation (T7)", () => {
  it("delegates WebRTC offer/ICE/control to Rust with zero UDS media copy and instant revocation", async () => {
    const { ipc, broker, coordinator, devices, actor, session } = await setupBroker();
    ipc.encoders = ["h264", "hevc", "lossless"];
    ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: true,
      opusAudio: true,
      directWs: false,
      browserMedia: false,
      inputFastPath: false,
      relayMux: false,
    };

    // Enable HEVC + managed TURN + public direct to verify policy & codec propagation
    const settings = coordinator.getSettings();
    coordinator.updateSettings(
      {
        ...settings,
        streaming: {
          ...settings.streaming,
          encoderPreference: "hevc",
          remoteAccess: "relay",
          allowPublicDirect: true,
          allowManagedTurn: true,
        },
      },
      actor,
    );

    const viewer = pairedViewer(devices, true);
    const managed = await broker.prepareManagedMedia(
      session.id,
      viewer,
      async () => ({
        host: { urls: ["turns:turn.cloudflare.com:5349?transport=tcp"], username: "u", credential: "c" },
        device: { urls: ["turns:turn.cloudflare.com:5349?transport=tcp"], username: "u", credential: "c" },
        expiresAt: Date.now() + 120_000,
        iceTransportPolicy: "relay",
      }),
      new AbortController().signal,
    );

    const ans = await broker.handleWebRtcOffer(
      session.id,
      { type: "offer", sdp: "v=0\r\ns=client\r\n", directTicket: managed.directTicket },
      viewer,
    );

    expect(ans.sdp).toContain("rust-str0m");
    expect(ipc.rtcOfferCalls).toHaveLength(1);
    expect(ipc.rtcOfferCalls[0]).toMatchObject({
      sessionId: session.id,
      streamId: "stream-1",
      policy: "managed_turn_relay_only",
      preferHevc: true,
      deviceGrantId: viewer.deviceGrant!.id,
    });
    // Zero-UDS-copy guarantee: Node must not subscribe to the binary UDS media pipe when only Rust WebRTC is connected!
    expect(ipc.subscribeMediaCalls).toHaveLength(0);

    // Trickle ICE forwards to Rust
    await broker.handleWebRtcIce(
      session.id,
      { peerId: ans.peerId, candidate: { candidate: "candidate:2 1 UDP 1 1.2.3.4 5555 typ relay" } },
      viewer,
    );
    expect(ipc.rtcIceCalls).toHaveLength(1);

    // Connected notification transitions session transport & control DC goes through Host auth
    ipc.emit("media.rtc.state", { peerId: ans.peerId, sessionId: session.id, state: "connected" });
    expect(coordinator.getSession(session.id, viewer).transport).toBe("webrtc");

    ipc.emit("media.rtc.control", {
      peerId: ans.peerId,
      sessionId: session.id,
      text: JSON.stringify({ type: "stream.ping", id: 42 }),
    });
    await vi.waitFor(() => expect(ipc.rtcSendControlCalls.length).toBeGreaterThanOrEqual(1));
    expect(JSON.parse(String(ipc.rtcSendControlCalls[0]!.json))).toMatchObject({ type: "stream.pong", id: 42 });

    // Revoking device grant immediately closes Rust peer AND invokes media.device.revoke
    devices.revoke(viewer.deviceGrant!.id);
    expect(ipc.rtcCloseCalls.some((c) => c.peerId === ans.peerId)).toBe(true);
    expect(ipc.deviceRevokeCalls.some((c) => c.deviceGrantId === viewer.deviceGrant!.id)).toBe(true);
  });

  it("enforces lan_only policy with zero external probes when no directTicket is supplied", async () => {
    const { ipc, broker, actor, session } = await setupBroker();
    ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: false,
      opusAudio: true,
      directWs: false,
      browserMedia: false,
      inputFastPath: false,
      relayMux: false,
    };

    const ans = await broker.handleWebRtcOffer(session.id, { type: "offer", sdp: "v=0\r\ns=lan\r\n" }, actor);
    expect(ipc.rtcOfferCalls).toHaveLength(1);
    expect(ipc.rtcOfferCalls[0]).toMatchObject({ policy: "lan_only", preferHevc: false });
    expect(ipc.rtcOfferCalls[0]).not.toHaveProperty("stunUrl");
    expect(ipc.rtcOfferCalls[0]).not.toHaveProperty("turn");

    await broker.closeSession(session.id);
    expect(ipc.sessionRevokeCalls).toHaveLength(1);
    expect(ipc.sessionRevokeCalls[0]).toMatchObject({ sessionId: session.id });
    expect(ans.peerId).toBeTruthy();
  });

  it("registers single-use direct Rust WS tickets with scoped Loopback/LAN/Tailscale candidates and zero UDS copy (T10)", async () => {
    const { ipc, broker, devices, session, coordinator, actor } = await setupBroker();
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, streaming: { ...settings.streaming, maxFps: 120 } }, actor);
    ipc.mediaCapabilities = {
      rustWebrtc: true,
      hevcWebrtc: true,
      opusAudio: true,
      directWs: true,
      browserMedia: false,
      inputFastPath: false,
      relayMux: false,
    };
    const viewer = pairedViewer(devices, true);

    const issued = await broker.issueStreamTicketWithDirect(session.id, viewer, {
      allowLan: true,
      allowTailscale: true,
    });
    expect(issued.fallbackWsPath).toBe(issued.wsPath);
    expect(issued.directCandidates).toEqual([
      { kind: "loopback", url: "ws://127.0.0.1:49900/media" },
      { kind: "lan", url: "ws://192.168.1.9:49900/media" },
      { kind: "tailscale", url: "ws://100.78.44.9:49900/media" },
    ]);
    expect(ipc.ticketRegisterCalls).toHaveLength(1);
    expect(ipc.ticketRegisterCalls[0]).toMatchObject({
      sessionId: session.id,
      streamId: "stream-1",
      allowLan: true,
      allowTailscale: true,
      deviceGrantId: viewer.deviceGrant!.id,
    });
    expect(ipc.subscribeMediaCalls).toHaveLength(0);

    // Simulate Rust Direct WS connected + control ping + instant device revocation
    ipc.emit("media.direct.state", {
      connId: "direct-1",
      sessionId: session.id,
      actorId: viewer.actorId,
      deviceGrantId: viewer.deviceGrant!.id,
      scope: "lan",
      protocol: "ramulus-computer-flow-v2",
      state: "connected",
    });
    expect(ipc.subscribeMediaCalls).toHaveLength(0);

    ipc.emit("media.direct.control", {
      connId: "direct-1",
      sessionId: session.id,
      actorId: viewer.actorId,
      deviceGrantId: viewer.deviceGrant!.id,
      text: JSON.stringify({ type: "stream.ping", id: 77 }),
    });
    await vi.waitFor(() => expect(ipc.directSendControlCalls.length).toBeGreaterThanOrEqual(1));
    expect(JSON.parse(String(ipc.directSendControlCalls[0]!.json))).toMatchObject({ type: "stream.pong", id: 77 });

    for (const hz of [60, 90, 120]) {
      ipc.emit("media.direct.control", {
        connId: "direct-1",
        sessionId: session.id,
        actorId: viewer.actorId,
        deviceGrantId: viewer.deviceGrant!.id,
        text: JSON.stringify({ type: "stream.telemetry", playbackFpsLimit: hz === 120 ? undefined : hz }),
      });
      await vi.waitFor(() => expect(ipc.reconfigureCalls.at(-1)).toMatchObject({ maxFps: hz }));
      expect(ipc.reconfigureCalls.at(-1)?.dynamicSmooth120).toBe(hz === 60 ? true : undefined);
    }

    devices.revoke(viewer.deviceGrant!.id);
    expect(ipc.deviceRevokeCalls.some((c) => c.deviceGrantId === viewer.deviceGrant!.id)).toBe(true);
  });
});
