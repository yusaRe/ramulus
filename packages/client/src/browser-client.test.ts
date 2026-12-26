import { BROWSER_STREAM_TYPE, BrowserRoutes, encodeBrowserFrame, encodeBrowserVideoFrame } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { type BrowserVideoPlayback, createBrowserClient } from "./browser-client.ts";
import { HostRequestError } from "./errors.ts";

function captureSocket(opened: (url: string) => void): typeof WebSocket {
  return class extends EventTarget {
    constructor(url: string) {
      super();
      opened(url);
    }
    close() {}
  } as unknown as typeof WebSocket;
}

it.each([
  ["https://host.example", "", "wss://host.example"],
  ["https://web.example", "https://host.example", "wss://host.example"],
  ["https://web.example", "http://127.0.0.1:4317", "ws://127.0.0.1:4317"],
  ["https://web.example", "http://[::1]:4317", "ws://[::1]:4317"],
  ["http://web.example", "http://192.168.1.2:4317", "ws://192.168.1.2:4317"],
])("opens a Browser stream from %s to %s", async (page, baseUrl, expected) => {
  vi.stubGlobal("location", new URL(page));
  const streamPath = BrowserRoutes.stream("session");
  const request = vi.fn(async (_path: string) =>
    Response.json({ id: "ticket", sessionId: "session", wsPath: streamPath, expiresAt: Date.now() + 30_000 }),
  );
  const opened = vi.fn();
  const client = createBrowserClient({ baseUrl, request });
  const stream = client.connectStream!("session", { onFrame: vi.fn() }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(`${expected}${streamPath}?ticket=ticket`));
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.lastCall?.[0]).toBe(BrowserRoutes.streamTicket("session"));
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it("keeps Browser frames and input on HTTP from HTTPS to LAN, then switches to WSS on a verified HTTPS route", async () => {
  vi.stubGlobal("location", new URL("https://web.example"));
  let origin = "http://192.168.1.2:4317";
  let restart!: () => void;
  const opened = vi.fn();
  const request = vi.fn(async (path: string) => {
    if (path.startsWith(BrowserRoutes.screenshot("s"))) return Response.json({ base64: "shot", mime: "image/jpeg" });
    if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
    return Response.json({
      id: "ticket",
      sessionId: "s",
      wsPath: BrowserRoutes.stream("s"),
      expiresAt: Date.now() + 30_000,
    });
  });
  const client = createBrowserClient({
    baseUrl: "https://ramulus-host.invalid",
    getDirectBaseUrl: () => origin,
    getRouteKind: () => "lan",
    onRouteChange: (fn) => {
      restart = fn;
    },
    request,
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ dataBase64: "shot" })));
    await stream.sendInput({ kind: "text", text: "hello" });
    expect(request.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
      BrowserRoutes.screenshot("s"),
      BrowserRoutes.input("s"),
    ]);
    expect(opened).not.toHaveBeenCalled();
    origin = "https://host.example";
    restart();
    await vi.waitFor(() =>
      expect(opened).toHaveBeenCalledWith(`wss://host.example${BrowserRoutes.stream("s")}?ticket=ticket`),
    );
    origin = "http://host.local:4317";
    restart();
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(opened).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([path]) => path === BrowserRoutes.streamTicket("s"))).toHaveLength(1);
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it.each(["http://host.example/stream", "//other.example/stream"])(
  "falls back without sending a ticket to a different origin at %s",
  async (wsPath) => {
    const opened = vi.fn();
    const onFrame = vi.fn();
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      request: async (path) =>
        path === BrowserRoutes.streamTicket("s")
          ? Response.json({ id: "ticket", sessionId: "s", wsPath, expiresAt: Date.now() + 30_000 })
          : Response.json({ base64: "shot", mime: "image/jpeg" }),
    });
    const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
    try {
      await vi.waitFor(() => expect(onFrame).toHaveBeenCalled());
      expect(opened).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  },
);

it.each(["connecting", "ready", "slow", "static"])(
  "bounds the Browser WebSocket first-frame wait when %s",
  async (state) => {
    vi.useFakeTimers();
    let socket!: TestSocket;
    class TestSocket extends EventTarget {
      close = vi.fn();
      constructor() {
        super();
        socket = this;
      }
    }
    const screenshot = vi.fn(async () => Response.json({ base64: "fallback", mime: "image/jpeg" }));
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      request: async (path) =>
        path === BrowserRoutes.streamTicket("s")
          ? Response.json({
              id: "ticket",
              sessionId: "s",
              wsPath: BrowserRoutes.stream("s"),
              expiresAt: Date.now() + 30_000,
            })
          : screenshot(),
    });
    const onFrame = vi.fn();
    const stream = client.connectStream!(
      "s",
      { onFrame },
      { WebSocketImpl: TestSocket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      if (state !== "connecting") {
        socket.dispatchEvent(new Event("open"));
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "ready" }) }));
      }
      const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
      const sendFrame = () =>
        socket.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 500, 300) }));
      if (state === "static") sendFrame();
      await vi.advanceTimersByTimeAsync(1_499);
      expect(screenshot).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (state !== "static") expect(screenshot).toHaveBeenCalledOnce();
      if (state === "slow") sendFrame();
      await vi.advanceTimersByTimeAsync(8_500);
      if (state === "static") {
        expect(socket.close).not.toHaveBeenCalled();
        expect(screenshot).not.toHaveBeenCalled();
        expect(onFrame).toHaveBeenCalledOnce();
      } else if (state === "slow") {
        expect(socket.close).not.toHaveBeenCalled();
        expect(screenshot).toHaveBeenCalledOnce();
        expect(onFrame).toHaveBeenCalledTimes(2);
      } else {
        expect(socket.close).toHaveBeenCalledOnce();
        const count = onFrame.mock.calls.length;
        sendFrame();
        expect(onFrame).toHaveBeenCalledTimes(count);
        expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ dataBase64: "fallback" }));
      }
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it.each(["recover", "timeout", "close", "reroute"])(
  "bounds direct recovery during screenshot polling (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    const sockets: TestSocket[] = [];
    class TestSocket extends EventTarget {
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const screenshot = vi.fn(async () => Response.json({ base64: "shot", mime: "image/jpeg" }));
    const input = vi.fn(async () => Response.json({ ok: true }));
    const onReady = vi.fn();
    const onReconnecting = vi.fn();
    const onFrame = vi.fn();
    let reroute!: () => void;
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      onRouteChange: (restart) => {
        reroute = restart;
      },
      request: async (path) => {
        if (path === BrowserRoutes.input("s")) return input();
        if (path === BrowserRoutes.streamTicket("s")) {
          return Response.json({
            id: "ticket",
            sessionId: "s",
            wsPath: BrowserRoutes.stream("s"),
            expiresAt: Date.now() + 30_000,
          });
        }
        return screenshot();
      },
    });
    const stream = client.connectStream!(
      "s",
      { onFrame, onReady, onReconnecting },
      { WebSocketImpl: TestSocket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets[0]?.close).toHaveBeenCalledOnce();
      expect(screenshot).toHaveBeenCalled();
      screenshot.mockClear();
      if (outcome === "close") stream.close();
      if (outcome === "reroute") reroute();
      await vi.advanceTimersByTimeAsync(5_000);
      if (outcome === "close" || outcome === "reroute") {
        expect(sockets).toHaveLength(outcome === "close" ? 1 : 2);
        expect(onReconnecting).toHaveBeenCalledTimes(outcome === "close" ? 0 : 1);
        expect(screenshot).toHaveBeenCalledTimes(outcome === "close" ? 0 : 3);
        return;
      }
      const probe = sockets[1]!;
      probe.dispatchEvent(new Event("open"));
      const receive = (data: unknown) => probe.dispatchEvent(new MessageEvent("message", { data }));
      receive(JSON.stringify({ type: "ready" }));
      receive(encodeBrowserVideoFrame(new Uint8Array([1]), 500, 300, false));
      expect(onReady).toHaveBeenCalledOnce();
      expect(onFrame.mock.lastCall?.[0]).toMatchObject({ dataBase64: "shot" });
      await stream.sendInput({ kind: "text", text: "a" });
      expect(input).toHaveBeenCalledOnce();
      expect(probe.send).not.toHaveBeenCalled();
      screenshot.mockClear();
      if (outcome === "recover") {
        receive(encodeBrowserFrame(new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]), 500, 300));
        expect(onReady).toHaveBeenLastCalledWith({ sessionId: "s", backend: "cdp" });
        await stream.sendInput({ kind: "text", text: "b" });
        expect(probe.send).toHaveBeenCalledOnce();
        expect(input).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(2);
      expect(probe.close).toHaveBeenCalledTimes(outcome === "recover" ? 0 : 1);
      expect(screenshot.mock.calls.length > 0).toBe(outcome === "timeout");
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("keeps screenshots active after decoder failure until the socket supplies a JPEG", async () => {
  vi.useFakeTimers();
  let socket!: TestSocket;
  class TestSocket extends EventTarget {
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      super();
      socket = this;
    }
  }
  const screenshot = vi.fn(async () => Response.json({ base64: "preview", mime: "image/jpeg" }));
  const client = createBrowserClient({
    baseUrl: "https://host.example",
    request: async (path) =>
      path === BrowserRoutes.streamTicket("s")
        ? Response.json({
            id: "ticket",
            sessionId: "s",
            wsPath: BrowserRoutes.stream("s"),
            expiresAt: Date.now() + 30_000,
          })
        : screenshot(),
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: TestSocket as unknown as typeof WebSocket });
  try {
    await vi.advanceTimersByTimeAsync(0);
    socket.dispatchEvent(new Event("open"));
    const receive = (data: Uint8Array) => socket.dispatchEvent(new MessageEvent("message", { data }));
    stream.sendCapabilities?.({ h264: true });
    const video = encodeBrowserVideoFrame(new Uint8Array([1]), 500, 300, true);
    receive(video);
    expect(onFrame).toHaveBeenCalledOnce();
    stream.sendCapabilities?.({ h264: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame.mock.lastCall?.[0]).toMatchObject({ dataBase64: "preview" });
    receive(video);
    expect(onFrame).toHaveBeenCalledTimes(2);
    receive(encodeBrowserFrame(new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]), 500, 300));
    expect(onFrame.mock.lastCall?.[0]).toMatchObject({ width: 500, height: 300 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(screenshot).toHaveBeenCalledOnce();
    expect(socket.close).not.toHaveBeenCalled();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("does not retry a rejected Browser ticket or send input after rejection", async () => {
  const denied = new HostRequestError(403, "forbidden", "denied");
  const request = vi.fn(async () => {
    throw denied;
  });
  const callbacks = { onFrame: vi.fn(), onError: vi.fn(), onClose: vi.fn() };
  const client = createBrowserClient({ baseUrl: "https://host.example", request });
  const connection = client.connectStream!("s", callbacks, { WebSocketImpl: captureSocket(vi.fn()) });
  try {
    await vi.waitFor(() => expect(callbacks.onClose).toHaveBeenCalledOnce());
    await connection.sendInput({ kind: "text", text: "late" });
    expect(request).toHaveBeenCalledOnce();
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(denied);
  } finally {
    connection.close();
  }
});

it("cancels a pending screenshot when a slow direct socket delivers its first image", async () => {
  vi.useFakeTimers();
  let socket!: TestSocket;
  class TestSocket extends EventTarget {
    constructor() {
      super();
      socket = this;
    }
    close() {}
  }
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | null | undefined;
  const client = createBrowserClient({
    baseUrl: "https://host.example",
    request: async (path, options) => {
      if (path === BrowserRoutes.streamTicket("s")) {
        return Response.json({ id: "ticket", sessionId: "s", wsPath: BrowserRoutes.stream("s"), expiresAt: 30_000 });
      }
      signal = options?.signal;
      return pending;
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: TestSocket as unknown as typeof WebSocket });
  try {
    await vi.advanceTimersByTimeAsync(1500);
    expect(signal?.aborted).toBe(false);
    const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
    socket.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 500, 300) }));
    expect(signal?.aborted).toBe(true);
    finish(Response.json({ base64: "stale", mime: "image/jpeg" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jpeg }));
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("refreshes after Relay input even while a periodic screenshot is in flight", async () => {
  vi.useFakeTimers();
  let resolveOldShot!: (response: Response) => void;
  const oldShot = new Promise<Response>((resolve) => {
    resolveOldShot = resolve;
  });
  const shot = (base64: string) => Response.json({ base64, mime: "image/jpeg" });
  let shots = 0;
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    request: async (path) => {
      if (path.startsWith(BrowserRoutes.screenshot("session"))) return ++shots === 1 ? oldShot : shot("new");
      expect(path).toBe(BrowserRoutes.input("session"));
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await stream.sendInput({ kind: "text", text: "typed" });
    await vi.advanceTimersByTimeAsync(250);
    expect(shots).toBe(1);
    resolveOldShot(shot("old"));
    await vi.advanceTimersByTimeAsync(0);
    expect(shots).toBe(2);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "new" }));
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each([
  { metered: true, cadence: 2_500 },
  { metered: false, cadence: 750 },
])("uses the Relay screenshot budget when metered=$metered", async ({ metered, cadence }) => {
  vi.useFakeTimers();
  const request = vi.fn(async (_path: string) =>
    Response.json({ base64: "shot", mime: "image/jpeg", width: 390, height: 844 }),
  );
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: (path) => (path === BrowserRoutes.streamHttp("session") ? streamRequest() : request(path)),
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(cadence - 1);
    expect(streamRequest).toHaveBeenCalledTimes(metered ? 0 : 1);
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ width: 390, height: 844 }));
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([path]) => new URLSearchParams(path.split("?")[1]).has("quality"))).toBe(metered);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("upgrades once after the first authenticated screenshot confirms an unmetered route", async () => {
  vi.useFakeTimers();
  let metered = true;
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s")) return streamRequest();
      metered = false;
      return Response.json({ base64: "shot", mime: "image/jpeg" });
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamRequest).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("uses change-driven Relay JPEG frames, releasing a static stream while hidden and reopening on resume", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
  const packet = encodeBrowserFrame(jpeg, 1000, 600);
  const cancel = vi.fn();
  const request = vi.fn(async (path: string) => {
    expect(path).toBe(BrowserRoutes.streamHttp("s"));
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(packet.slice(0, 3));
          c.enqueue(packet.slice(3));
          c.enqueue(encodeBrowserFrame(new Uint8Array(), 0, 0));
        },
        cancel,
      }),
      { headers: { "content-type": BROWSER_STREAM_TYPE } },
    );
  });
  const client = createBrowserClient({ getRouteKind: () => "relay", isRelayMetered: () => false, request });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({ jpeg, width: 500, height: 300, viewportWidth: 1000, viewportHeight: 600 }),
    );
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("cancels a silent stream, then resumes screenshot fallback without delaying continuous input", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const shots = vi.fn(async () => Response.json({ base64: "shot", mime: "image/jpeg" }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => false,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s"))
        return new Response(new ReadableStream({ cancel }), { headers: { "content-type": BROWSER_STREAM_TYPE } });
      if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
      return shots();
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(shots).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i++) {
      await stream.sendInput({ kind: "text", text: "a" });
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(shots).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["idle", "timeout", "route", "stalled", "loopback"])(
  "keeps Browser JPEG until WebRTC paint and retires the right peer on %s",
  async (scenario) => {
    vi.useFakeTimers();
    let socket!: Socket;
    let peer!: Peer;
    let restart!: () => void;
    class Socket extends EventTarget {
      readyState = 1;
      send = vi.fn((data: string) => JSON.parse(data));
      close = vi.fn();
      constructor() {
        super();
        socket = this;
      }
      receive(data: object) {
        this.dispatchEvent(
          new MessageEvent("message", { data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }),
        );
      }
    }
    class Peer {
      addTransceiver = vi.fn();
      createOffer = vi.fn(async () => ({ type: "offer", sdp: "video" }));
      setLocalDescription = vi.fn();
      setRemoteDescription = vi.fn(async () => {});
      close = vi.fn();
      ontrack?: (event: { track: EventTarget & { kind: string } }) => void;
      constructor() {
        peer = this;
      }
    }
    vi.stubGlobal("RTCPeerConnection", Peer);
    const onFrame = vi.fn();
    const onVideoTrack = vi.fn<(playback: BrowserVideoPlayback) => void>();
    const client = createBrowserClient({
      baseUrl: scenario === "loopback" ? "http://127.0.0.1:4317" : "https://host.lan",
      onRouteChange: (fn) => {
        restart = fn;
      },
      request: async () =>
        Response.json({
          id: "viewer",
          sessionId: "s",
          wsPath: BrowserRoutes.stream("s"),
          expiresAt: Date.now() + 30_000,
        }),
    });
    const stream = client.connectStream!(
      "s",
      { onFrame, onVideoTrack },
      { WebSocketImpl: Socket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      socket.dispatchEvent(new Event("open"));
      if (scenario === "loopback") {
        expect(socket.send).not.toHaveBeenCalled();
        return;
      }
      expect(socket.send).toHaveReturnedWith({ type: "capabilities", h264: false, webrtc: true });
      const jpeg = encodeBrowserFrame(
        new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]),
        1200,
        720,
      ).buffer;
      socket.receive({ type: "rtc_start", id: 7, width: 1200, height: 720 });
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.addTransceiver).toHaveBeenCalledWith("video", { direction: "recvonly" });
      expect(socket.send).toHaveReturnedWith({ type: "rtc_offer", id: 7, sdp: "video" });
      socket.receive({ type: "rtc_answer", id: 6, sdp: "old" });
      expect(peer.setRemoteDescription).not.toHaveBeenCalled();
      socket.receive({ type: "rtc_answer", id: 7, sdp: "new" });
      expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "new" });
      peer.ontrack?.({ track: Object.assign(new EventTarget(), { kind: "video" }) });
      const playback = onVideoTrack.mock.calls[0]![0];
      socket.receive(jpeg);
      expect(onFrame).toHaveBeenCalledOnce();
      if (scenario !== "timeout") {
        playback.presented();
        expect(socket.send).toHaveReturnedWith({ type: "rtc_playing", id: 7 });
        socket.receive(jpeg);
        expect(onFrame).toHaveBeenCalledOnce();
      }
      const original = socket;
      if (scenario === "route") restart();
      else if (scenario === "idle") socket.receive({ type: "rtc_stop", id: 7 });
      else {
        await vi.advanceTimersByTimeAsync(scenario === "timeout" ? 4_000 : 2_000);
        expect(socket.send).toHaveReturnedWith({ type: "rtc_failed", id: 7 });
      }
      expect(playback.signal.aborted).toBe(true);
      expect(peer.close).toHaveBeenCalledOnce();
      playback.presented();
      original.receive(jpeg);
      expect(onFrame).toHaveBeenCalledTimes(scenario === "route" ? 1 : 2);
    } finally {
      stream.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);

it("negotiates H.264 capabilities, demultiplexes binary H.264 + JPEG frames, and surfaces stream_mode", async () => {
  const sent: string[] = [];
  let wsInstance: FakeWs | null = null;
  class FakeWs extends EventTarget {
    binaryType = "blob";
    readyState = 0;
    url: string;
    constructor(url: string) {
      super();
      this.url = url;
      wsInstance = this;
    }
    send(data: string) {
      sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  const client = createBrowserClient({
    baseUrl: "http://127.0.0.1:4317",
    request: async (path) => {
      if (path.includes("stream-ticket")) {
        return Response.json({
          id: "t-1",
          sessionId: "s",
          wsPath: BrowserRoutes.stream("s"),
          expiresAt: Date.now() + 60_000,
        });
      }
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const onStreamMode = vi.fn();
  let displayHz: 60 | 120 = 120;
  const conn = client.connectStream!(
    "s",
    { onFrame, onStreamMode, getDisplayHz: () => displayHz },
    { WebSocketImpl: FakeWs as unknown as typeof WebSocket },
  );
  conn.sendCapabilities?.({ h264: true });
  await vi.waitFor(() => expect(wsInstance).not.toBeNull());
  wsInstance!.readyState = 1;
  wsInstance!.dispatchEvent(new Event("open"));
  expect(sent).toEqual([JSON.stringify({ type: "capabilities", h264: true })]);

  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type: "stream_mode", mode: "dynamic_h264", fps: 60 }) }),
  );
  expect(onStreamMode).toHaveBeenCalledWith({ mode: "dynamic_h264", fps: 60 });

  const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x65, 0x88]);
  const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(idr, 1280, 720, true).buffer }),
  );
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(delta, 1280, 720, false).buffer }),
  );
  displayHz = 60;
  wsInstance!.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 1280, 720).buffer }));
  expect(sent.slice(1).map((message) => JSON.parse(message))).toEqual([
    { type: "display", displayHz: 120 },
    { type: "display", displayHz: 60 },
  ]);

  expect(onFrame).toHaveBeenCalledTimes(3);
  expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
    h264: idr,
    isKeyframe: true,
    mime: "video/h264",
    viewportWidth: 1280,
    viewportHeight: 720,
  });
  expect(onFrame.mock.calls[1]?.[0]).toMatchObject({ h264: delta, isKeyframe: false, mime: "video/h264" });
  expect(onFrame.mock.calls[2]?.[0]).toMatchObject({ jpeg, mime: "image/jpeg", width: 1280, height: 720 });
  conn.close();
});
