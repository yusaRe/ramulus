import {
  BrowserRoutes,
  ComputerRoutes,
  deviceProofPayload,
  HostAccessRoutes,
  HostBindingsDocument,
  type HostInvitation,
  type HostRoute,
  hostProofPayload,
  RELAY_INITIAL_PROOF,
  RELAY_INITIAL_READ,
  RELAY_PATH_HINT,
  type RemoteHostBinding,
  type RouteKind,
  Routes,
} from "@ramulus/core";
import * as transport from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostRequestError } from "./host-client.ts";
import {
  claimHostInvitationByShortCode,
  createRemoteHostConnection,
  defaultRouteFetch,
  encodeHostInvitation,
  encodeHostInvitationDeepLink,
  inspectHostInvitation,
  parseHostInvitation,
  parseHostInviteInput,
  prepareDeviceRedemption,
  type RouteFetch,
  redeemHostInvitation,
  resolveCandidateHostOrigins,
  routeUnavailable,
  withLocalNetworkAccess,
} from "./remote-host.ts";
import { SseTimeoutError } from "./sse.ts";
import { viewerSocketBase, viewerSocketUrl } from "./viewer-websocket.ts";

const b64u = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function makeKeyAndBinding(
  routes: HostRoute[],
  mode: "auto" | RouteKind = "auto",
): Promise<{
  binding: RemoteHostBinding;
  signProof: (nonce: string, opts?: { instanceId?: string; sessionOk?: boolean }) => Promise<Record<string, unknown>>;
}> {
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", key.publicKey)));
  const binding: RemoteHostBinding = {
    hostId: "host-remote-1",
    dataEpoch: "epoch-1",
    publicKey,
    name: "Remote Mac",
    grant: {
      id: "grant-1",
      name: "Test Device",
      expiresAt: Date.now() + 3600_000,
      revokedAt: null,
      devicePublicKey: publicKey,
      scope: "selected_workspaces",
      workspaceIds: ["w1"],
      capabilities: ["read", "operate", "computer"],
      paths: routes.map((r) => r.kind),
    },
    routes,
    mode,
    token: "T".repeat(43),
  };

  return {
    binding,
    async signProof(nonce, opts) {
      const identity = {
        hostId: binding.hostId,
        dataEpoch: binding.dataEpoch,
        instanceId: opts?.instanceId ?? "inst-1",
        publicKey,
      };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", key.privateKey, hostProofPayload(identity, nonce)),
      );
      return {
        ...identity,
        nonce,
        signature: b64u(sig),
        ...(opts?.sessionOk !== undefined ? { sessionOk: opts.sessionOk } : {}),
      };
    },
  };
}

const ROUTES: [HostRoute, HostRoute, HostRoute] = [
  { kind: "lan", origin: "https://192.168.1.10:4317" },
  { kind: "tailscale", origin: "https://remote.tailnet.ts.net:4317" },
  { kind: "relay", origin: "wss://relay.example.invalid", hostPublicKey: "K".repeat(43), accessToken: "R".repeat(43) },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native local network access", () => {
  const origin = "http://192.168.1.42:4317";
  const lan = { kind: "lan", origin } as const;

  it("checks saved LAN grants on reconnect, then uses streamed HTTP and same-origin socket tickets", async () => {
    vi.stubGlobal("location", new URL("https://localhost"));
    const { binding, signProof } = await makeKeyAndBinding([lan]);
    const gate = deferred<void>();
    const ensureAccess = vi.fn(async (_interactive: boolean) => gate.promise);
    const calls: string[] = [];
    const body = new TransformStream<Uint8Array>();
    const send: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(origin);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url.pathname === HostAccessRoutes.proof && !authorization) {
        expect(url.searchParams.has("initialRead")).toBe(false);
        calls.push("challenge");
        return Response.json(await signProof(url.searchParams.get("nonce")!));
      }
      expect(authorization).toBe(`Ramulus-Device ${binding.token}`);
      calls.push(url.pathname);
      if (url.pathname === HostAccessRoutes.proof)
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      if (url.pathname === Routes.events)
        return new Response(body.readable, { headers: { "content-type": "text/event-stream" } });
      if (url.pathname === Routes.terminalStreamTicket("term"))
        return Response.json({ ticket: "one-time", expiresAt: Date.now() + 30_000, wsPath: "/api/terminals/term/ws" });
      if (url.pathname === BrowserRoutes.streamTicket("browser"))
        return Response.json({
          id: "browser-ticket",
          sessionId: "browser",
          expiresAt: Date.now() + 30_000,
          wsPath: BrowserRoutes.stream("browser"),
        });
      if (url.pathname === ComputerRoutes.streamTicket("computer"))
        return Response.json({
          ticket: "computer-ticket",
          expiresAt: Date.now() + 30_000,
          wsPath: ComputerRoutes.stream("computer"),
        });
      return Response.json([]);
    };
    vi.stubGlobal("fetch", send);
    const conn = createRemoteHostConnection(
      binding,
      withLocalNetworkAccess(defaultRouteFetch, {
        ensureAccess,
        allowLanWebSocket: true,
      }),
    );
    cleanup.push(() => conn.stop());
    conn.start();
    const request = conn.client.listFiles("w1", "");
    await vi.waitFor(() => expect(ensureAccess).toHaveBeenCalledExactlyOnceWith(false));
    expect(calls).toEqual([]);
    gate.resolve();
    await expect(request).resolves.toEqual([]);
    expect(calls.slice(0, 2)).toEqual(["challenge", HostAccessRoutes.proof]);
    const beforeResume = calls.length;
    conn.suspend();
    conn.start();
    const events = conn.client.observe(3, new AbortController().signal);
    const nextEvent = events.next();
    const writer = body.writable.getWriter();
    await writer.write(new TextEncoder().encode('event: host\ndata: {"type":"host.cursor","seq":4}\n\n'));
    await expect(nextEvent).resolves.toMatchObject({ value: { seq: 4 } });
    expect(ensureAccess.mock.calls).toEqual([[false], [false]]);
    expect(calls.slice(beforeResume, beforeResume + 2)).toEqual(["challenge", HostAccessRoutes.proof]);
    expect(conn.path()).toBe("lan");
    const opened = vi.fn();
    class Socket extends EventTarget {
      constructor(url: string, protocols: string[]) {
        super();
        opened(url, protocols);
      }
      close() {}
    }
    const WebSocketImpl = Socket as unknown as typeof WebSocket;
    const term = conn.client.connectTerminal!("term", { onData: vi.fn(), onExit: vi.fn() }, { WebSocketImpl });
    cleanup.push(() => term.close());
    const browser = conn.client.browser!.connectStream!("browser", { onFrame: vi.fn() }, { WebSocketImpl });
    cleanup.push(() => browser.close());
    const computer = conn.client.computer.connectStream(
      "computer",
      { onFrame: vi.fn() },
      { WebSocketImpl, transportLock: "local_ws", reconnect: false },
    );
    cleanup.push(() => computer.close());
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(3));
    expect(opened).toHaveBeenCalledWith(
      `ws://192.168.1.42:4317${BrowserRoutes.stream("browser")}?ticket=browser-ticket`,
      undefined,
    );
    expect(opened).toHaveBeenCalledWith(
      `ws://192.168.1.42:4317${ComputerRoutes.stream("computer")}`,
      expect.arrayContaining(["ramulus-stream-ticket.computer-ticket"]),
    );
    expect(opened).toHaveBeenCalledWith(
      "ws://192.168.1.42:4317/api/terminals/term/ws",
      expect.arrayContaining(["ramulus-terminal-v1", "ramulus-terminal-ticket.one-time"]),
    );
    expect(ensureAccess).toHaveBeenCalledTimes(2);
    await events.return(undefined);
    writer.releaseLock();
  });

  it("keeps Relay available after permission denial and retries LAN on the same network", async () => {
    const { binding, signProof } = await makeKeyAndBinding([lan, ROUTES[2]]);
    const ensureAccess = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new HostRequestError(503, "local_network_denied", "denied"));
    const dialed: string[] = [];
    const transport: RouteFetch = (route) => async (input, init) => {
      const auth = new Headers(init?.headers).has("authorization");
      dialed.push(auth ? route.kind : `${route.kind}-challenge`);
      return Response.json(await signProof(new URL(String(input)).searchParams.get("nonce")!, { sessionOk: true }));
    };
    const conn = createRemoteHostConnection(
      binding,
      withLocalNetworkAccess(transport, { ensureAccess, allowLanWebSocket: true }),
    );
    cleanup.push(() => conn.stop());
    conn.start();
    conn.setNetworkType("wifi");
    await conn.client.prepareRoute();
    expect(conn.path()).toBe("relay");
    expect(dialed).toEqual(["relay"]);
    expect(conn.observations().find((obs) => obs.kind === "lan")?.localNetworkDenied).toBe(true);
    await conn.setMode("lan");
    expect(conn.observations().find((obs) => obs.kind === "lan")?.localNetworkDenied).toBeUndefined();
    expect(conn.path()).toBe("lan");
    expect(ensureAccess.mock.calls).toEqual([[false], [true]]);
    expect(dialed).toEqual(["relay", "lan-challenge", "lan"]);
  });

  it("preserves the actionable denial when other authorized routes are offline", async () => {
    const { binding } = await makeKeyAndBinding([lan, ROUTES[1]]);
    const denied = new HostRequestError(503, "local_network_denied", "denied");
    const transport: RouteFetch = (route) => async () => {
      expect(route.kind).toBe("tailscale");
      throw new TypeError("fetch failed");
    };
    const conn = createRemoteHostConnection(
      binding,
      withLocalNetworkAccess(transport, { ensureAccess: vi.fn().mockRejectedValue(denied), allowLanWebSocket: true }),
    );
    cleanup.push(() => conn.stop());
    conn.start();
    await expect(conn.client.prepareRoute()).rejects.toBe(denied);
    expect(conn.path()).toBeNull();
  });

  it("limits a native socket exception to the verified private origin without downgrading TLS", () => {
    vi.stubGlobal("location", new URL("https://localhost"));
    expect(viewerSocketBase(origin)).toBeNull();
    expect(viewerSocketBase(origin, "http://192.168.1.42:4318")).toBeNull();
    expect(viewerSocketBase("http://public.example", "http://public.example")).toBeNull();
    const base = viewerSocketBase(origin, origin)!;
    expect(() => viewerSocketUrl(base, "//other.local/media")).toThrow("Unexpected viewer stream origin");
    expect(viewerSocketUrl(new URL("https://studio.local"), "/stream").protocol).toBe("wss:");
    expect(() => viewerSocketUrl(new URL("https://studio.local"), "http://studio.local/stream")).toThrow();
  });
});

describe("routeUnavailable", () => {
  it("unwraps nested error.cause, recognizes Relay & SseTimeoutError failures, and rejects TLS/RelayIdentityError", () => {
    expect(routeUnavailable(new SseTimeoutError(35_000))).toBe(true);
    expect(routeUnavailable(new Error("outer", { cause: new Error("Relay HTTP channel timed out") }))).toBe(true);
    expect(routeUnavailable(new Error("Relay HTTP channel closed before the frame arrived"))).toBe(true);
    expect(routeUnavailable(new Error("Relay output buffer full"))).toBe(true);
    expect(routeUnavailable(new Error("Relay input buffer full"))).toBe(true);
    expect(routeUnavailable(new Error("Relay channel cancelled"))).toBe(true);
    expect(routeUnavailable(new HostRequestError(503, "unavailable", "down"))).toBe(true);

    // TLS cert errors and RelayIdentityError must NEVER trigger silent fallback.
    const tlsCause = Object.assign(new Error("cert mismatch"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(routeUnavailable(new TypeError("fetch failed", { cause: tlsCause }))).toBe(false);
    const relayIdErr = new Error("identity mismatch");
    relayIdErr.name = "RelayIdentityError";
    expect(routeUnavailable(relayIdErr)).toBe(false);
  });
});

describe("createRemoteHostConnection Happy Eyeballs, single-RTT probe, failover & recheck", () => {
  it.each(["only", "last", "legacy"] as const)(
    "starts Relay event observation at the signed cursor and retires the opening deadline (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding(
        scenario === "last" ? [{ ...ROUTES[0] }, { ...ROUTES[2] }] : [{ ...ROUTES[2] }],
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubGlobal("fetch", async () => {
        throw new TypeError("fetch failed");
      });
      const paths: string[] = [];
      const signals: AbortSignal[] = [];
      const relay: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        paths.push(url.pathname);
        expect(headers.get("authorization")).toBe(`Ramulus-Device ${binding.token}`);
        expect(url.searchParams.get("since")).toBe("57");
        expect(url.searchParams.get("streamId")).toBe("stream-a");
        expect(headers.get("last-event-id")).toBe("cursor-a");
        const result = new Headers({ "content-type": "text/event-stream", "x-ramulus-instance-id": "inst-1" });
        if (url.pathname === HostAccessRoutes.proof) {
          expect(headers.get(RELAY_INITIAL_READ)).toBe(Routes.events);
          const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
          if (scenario === "legacy") return Response.json(proof);
          result.set(RELAY_INITIAL_PROOF, b64u(new TextEncoder().encode(JSON.stringify(proof))));
        }
        signals.push(init!.signal!);
        return new Response(new ReadableStream(), { headers: result });
      };
      vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
      const conn = createRemoteHostConnection(binding, defaultRouteFetch);
      cleanup.push(() => conn.stop());
      const stop = new AbortController();
      const opened = vi.fn();
      const read = conn.client
        .observe(57, stop.signal, opened, { streamId: "stream-a", lastEventId: "cursor-a" })
        .next();
      try {
        await vi.waitFor(() => expect(opened).toHaveBeenCalledWith({ instanceId: "inst-1" }));
        expect(paths).toEqual(
          scenario === "legacy" ? [HostAccessRoutes.proof, Routes.events] : [HostAccessRoutes.proof],
        );
        await vi.advanceTimersByTimeAsync(9_000);
        expect(signals[0]?.aborted).toBe(false);
      } finally {
        stop.abort();
        await read.catch(() => {});
      }
      expect(signals[0]?.aborted).toBe(true);
    },
  );

  it.each(["auto", "relay"] as const)("uses exact path comments without changing the SSE cursor (%s)", async (mode) => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }], mode);
    const comments = vi.fn();
    const onEventId = vi.fn();
    let optedIn = false;
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof)
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      optedIn = url.searchParams.get("pathHints") === "1";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const input = `: connected\n\n${RELAY_PATH_HINT}-ignore\n\n${RELAY_PATH_HINT}\n\nid: 58\nevent: host\ndata: {"type":"host.cursor","seq":58}\n\n`;
          for (const byte of new TextEncoder().encode(input)) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "x-ramulus-instance-id": "inst-1" },
      });
    });
    cleanup.push(() => conn.stop());
    const stop = new AbortController();
    const events = conn.client.observe(57, stop.signal, undefined, {
      onEventId,
      ...(mode === "auto" ? { onPathHint: comments } : {}),
    });
    try {
      await expect(events.next()).resolves.toEqual({ done: false, value: { type: "host.cursor", seq: 58 } });
      expect(optedIn).toBe(mode === "auto");
      expect(comments).toHaveBeenCalledTimes(mode === "auto" ? 1 : 0);
      expect(onEventId).toHaveBeenCalledExactlyOnceWith("58");
    } finally {
      stop.abort();
      await events.return?.(undefined);
    }
  });

  it.each(["failed", "pending", "won"] as const)(
    "checks the LAN outcome after the shared handshake before the first Relay read (%s)",
    async (lan) => {
      const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[0] }, { ...ROUTES[2] }]);
      vi.stubGlobal("localStorage", {
        getItem: () => JSON.stringify({ key: `relay\0${ROUTES[2].origin}`, at: Date.now() }),
        setItem: vi.fn(),
      });
      const dialing = deferred<AbortSignal>();
      const ready = deferred<void>();
      vi.spyOn(transport, "prepareRelayFetch").mockImplementation(async (_, signal) => {
        dialing.resolve(signal);
        await ready.promise;
      });
      const lanResult = deferred<void>();
      const expired = () => Response.json({ error: { code: "cursor_expired", message: "resync" } }, { status: 410 });
      vi.stubGlobal("fetch", async (input: string) => {
        const url = new URL(input);
        if (url.pathname === Routes.events) return expired();
        await lanResult.promise;
        if (lan !== "won") throw new TypeError("fetch failed");
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      });
      const sent: string[] = [];
      vi.spyOn(transport, "createRelayFetch").mockReturnValue(async (input, init) => {
        const url = new URL(String(input));
        const first = new Headers(init?.headers).get(RELAY_INITIAL_READ);
        sent.push(first ?? url.pathname);
        if (url.pathname === Routes.events) return expired();
        const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
        if (!first) return Response.json(proof);
        const response = expired();
        response.headers.set(RELAY_INITIAL_PROOF, b64u(new TextEncoder().encode(JSON.stringify(proof))));
        return response;
      });
      const conn = createRemoteHostConnection(binding, defaultRouteFetch);
      cleanup.push(() => conn.stop());
      const result = conn.client
        .observe(57, new AbortController().signal)
        .next()
        .catch((error: unknown) => error);
      const opening = await dialing.promise;
      if (lan !== "pending") {
        lanResult.resolve();
        await vi.waitFor(() => expect(conn.observations().some((o) => o.kind === "lan")).toBe(true));
      }
      if (lan === "won") await vi.waitFor(() => expect(opening.aborted).toBe(true));
      ready.resolve();
      await expect(result).resolves.toMatchObject({ status: 410 });
      expect(sent).toEqual(
        lan === "won" ? [] : lan === "failed" ? [Routes.events] : [HostAccessRoutes.proof, Routes.events],
      );
      expect(conn.path()).toBe(lan === "won" ? "lan" : "relay");
      lanResult.resolve();
    },
  );

  it("delivers an authenticated expired cursor to the SSE resync handler", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    const relay: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(new Headers(init?.headers).get(RELAY_INITIAL_READ)).toBe(Routes.events);
      const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
      return Response.json(
        { error: { code: "cursor_expired", message: "resync" } },
        {
          status: 410,
          headers: { [RELAY_INITIAL_PROOF]: b64u(new TextEncoder().encode(JSON.stringify(proof))) },
        },
      );
    };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    const onCursorExpired = vi.fn();
    const open = vi.fn();
    const events = conn.client.observe(4, new AbortController().signal, open, { onCursorExpired });
    await expect(events.next()).rejects.toMatchObject({ code: "cursor_expired", status: 410 });
    expect(open).not.toHaveBeenCalled();
    expect(onCursorExpired).toHaveBeenCalledOnce();
    expect(conn.path()).toBe("relay");
  });

  it("keeps shared route verification alive when the initial snapshot caller cancels", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    const reads: (string | null)[] = [];
    const started = deferred<void>();
    const relay: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== HostAccessRoutes.proof) return Response.json([]);
      const combined = new Headers(init?.headers).get(RELAY_INITIAL_READ);
      reads.push(combined);
      if (combined) {
        const signal = init!.signal!;
        started.resolve();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    const cancel = new AbortController();
    const opening = conn.client.snapshot(cancel.signal);
    await started.promise;
    const sibling = conn.client.listFiles("w1", "");
    cancel.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    await expect(sibling).resolves.toEqual([]);
    expect(reads).toEqual([Routes.snapshot, null]);
  });

  it.each(["malformed", "wrong-nonce", "missing-grant"] as const)(
    "rejects a %s combined Relay proof before publishing the snapshot",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
      const attempts: string[] = [];
      const signals: AbortSignal[] = [];
      const relay: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        attempts.push(url.pathname);
        signals.push(init!.signal!);
        expect(new Headers(init?.headers).get(RELAY_INITIAL_READ)).toBe(Routes.snapshot);
        expect(url.searchParams.get("compact")).toBe("1");
        const nonce = scenario === "wrong-nonce" ? "Z".repeat(43) : url.searchParams.get("nonce")!;
        const proof = await signProof(nonce, { sessionOk: scenario !== "missing-grant" });
        return Response.json(
          { secret: true },
          {
            headers: {
              [RELAY_INITIAL_PROOF]:
                scenario === "malformed" ? "*" : b64u(new TextEncoder().encode(JSON.stringify(proof))),
            },
          },
        );
      };
      vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
      const conn = createRemoteHostConnection(binding, defaultRouteFetch);
      cleanup.push(() => conn.stop());
      await expect(conn.client.snapshot(undefined, { compact: true })).rejects.toMatchObject({
        status: scenario === "missing-grant" ? 401 : 409,
      });
      expect(conn.path()).toBeNull();
      expect(signals[0]?.aborted).toBe(true);
      expect(attempts).toEqual([HostAccessRoutes.proof]);
    },
  );

  it("never folds a command into a proof and revalidates authorization on resume", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    let authorized = true;
    const writes: string[] = [];
    const relay: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        expect(new Headers(init?.headers).has(RELAY_INITIAL_READ)).toBe(false);
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: authorized }));
      }
      if (url.pathname === HostAccessRoutes.session) {
        return Response.json({ error: { code: "device_unauthorized", message: "expired" } }, { status: 401 });
      }
      writes.push(url.pathname);
      return Response.json({ status: "accepted", commandId: "once", result: {}, error: null, at: Date.now() });
    };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
    vi.spyOn(transport, "suspendRelayFetch").mockReturnValue(true);
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.command("project.create", { name: "First" }, "once");
    conn.suspend();
    authorized = false;
    conn.start();
    await expect(conn.client.command("project.create", { name: "No" }, "second")).rejects.toMatchObject({
      status: 401,
    });
    expect(writes).toEqual([Routes.commands]);
  });

  it("retires a silent retained socket once and re-proves the Host on a fresh one", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    let proofs = 0;
    const relay: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== HostAccessRoutes.proof) return Response.json([]);
      if (++proofs === 2) throw new DOMException("stale", "TimeoutError");
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
    vi.spyOn(transport, "suspendRelayFetch").mockReturnValue(true);
    vi.spyOn(transport, "getRelayFetchTelemetry").mockReturnValue({
      connected: true,
      activeStreams: 0,
      edgeRttMs: null,
      lastPongAt: null,
    });
    const closed = vi.spyOn(transport, "closeRelayFetch");
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    conn.suspend();
    expect(closed).not.toHaveBeenCalled();
    conn.start();
    await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
    expect(proofs).toBe(3);
    expect(closed).toHaveBeenCalledOnce();
    conn.suspend();
    conn.setNetworkType("cellular");
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it("does not accept a network fallback when the retained Host proof changes identity", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    let proofs = 0;
    const relay: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const nonce = ++proofs === 1 ? url.searchParams.get("nonce")! : "x".repeat(43);
      return Response.json(await signProof(nonce, { sessionOk: true }));
    };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(relay);
    vi.spyOn(transport, "suspendRelayFetch").mockReturnValue(true);
    vi.spyOn(transport, "getRelayFetchTelemetry").mockReturnValue({
      connected: true,
      activeStreams: 0,
      edgeRttMs: null,
      lastPongAt: null,
    });
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    conn.suspend();
    conn.start();
    await expect(conn.client.prepareRoute()).rejects.toMatchObject({ code: "host_identity_changed" });
    expect(proofs).toBe(2);
    expect(conn.path()).toBeNull();
  });

  it("shares the startup identity check with reads and respects stop and revocation", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]]);
    const paths: string[] = [];
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    await Promise.all([conn.client.prepareRoute(), conn.client.listFiles("w1", "")]);
    expect(paths.filter((path) => path === "/api/host/identity")).toHaveLength(1);
    expect(paths).toHaveLength(2);
    conn.stop();
    await expect(conn.client.prepareRoute()).rejects.toThrow("Host disconnected");
    binding.grant.revokedAt = Date.now();
    conn.start();
    await expect(conn.client.prepareRoute()).rejects.toMatchObject({ status: 401 });
    expect(paths).toHaveLength(2);
  });

  it.each(["read", "write", "reject", "mismatch", "manual"] as const)(
    "uses a verified channel only for automatic paired sessions and handles %s safely",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
      const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", document);
      const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
      const closed = vi.fn();
      const created = vi.fn();
      vi.stubGlobal(
        "RTCPeerConnection",
        class extends EventTarget {
          iceGatheringState = "complete";
          localDescription = { type: "offer", sdp };
          createDataChannel = () => Object.assign(new EventTarget(), { readyState: "open" });
          createOffer = () => this.localDescription;
          setLocalDescription = created;
          setRemoteDescription = vi.fn();
          close = closed;
        },
      );
      const reads: string[] = [];
      const writes: string[] = [];
      let offers = 0;
      let proofs = 0;
      let advertised = false;
      const send =
        (carrier: string): typeof fetch =>
        async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === HostAccessRoutes.proof) {
            const direct = carrier === "direct";
            if (direct) proofs++;
            const identity = await signProof(url.searchParams.get("nonce")!, {
              sessionOk: !direct || scenario !== "reject",
              instanceId: direct && scenario === "mismatch" ? "elsewhere" : "inst-1",
            });
            return Response.json({ ...identity, ...(!direct && advertised ? { natTraversal: true } : {}) });
          }
          if (url.pathname === HostAccessRoutes.directOffer) {
            offers++;
            expect(carrier).toBe("relay");
            expect(new Headers(init?.headers).get("authorization")).toBe(`Ramulus-Device ${binding.token}`);
            expect(JSON.parse(String(init?.body))).toMatchObject({ instanceId: "inst-1", grantId: binding.grant.id });
            return Response.json({ type: "answer", sdp });
          }
          if (init?.method === "POST") {
            writes.push(carrier);
            throw new Error("Relay channel disconnected");
          }
          reads.push(carrier);
          if (carrier === "direct" && scenario === "read") throw new Error("Relay channel disconnected");
          return Response.json([], { headers: carrier === "direct" ? { "x-ramulus-relay-metered": "0" } : {} });
        };
      vi.spyOn(transport, "createRelayFetch").mockReturnValue(send("relay"));
      vi.spyOn(transport, "createDirectFetch").mockResolvedValue(send("direct"));
      const conn = createRemoteHostConnection(binding, defaultRouteFetch);
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      expect(created).not.toHaveBeenCalled();
      await conn.setMode("relay");
      advertised = true;
      await conn.recheck(true);
      expect(offers).toBe(0);
      document.visibilityState = "hidden";
      await conn.setMode("auto");
      expect(created).not.toHaveBeenCalled();
      document.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      if (scenario === "reject" || scenario === "mismatch") {
        await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
        expect(conn.directState()).toBe("retrying");
        expect(proofs).toBe(1);
        await conn.client.listFiles("w1", "");
        expect(reads).toEqual(["relay"]);
        return;
      }
      await vi.waitFor(() => expect(conn.directState()).toBe("active"), { timeout: 2_500 });
      expect(proofs).toBe(2);
      expect(offers).toBe(1);
      if (scenario === "read") {
        await conn.client.listFiles("w1", "");
        expect(reads).toEqual(["direct", "relay"]);
      } else if (scenario === "write") {
        await expect(conn.client.command("project.create", { name: "Scoped" }, "original-id")).rejects.toMatchObject({
          commandId: "original-id",
        });
        expect(writes).toEqual(["direct"]);
      } else {
        await conn.client.listFiles("w1", "");
        expect(conn.client.isRelayMetered?.()).toBe(false);
        await conn.setMode("relay");
        expect(conn.client.isRelayMetered?.()).toBe(true);
        await conn.client.listFiles("w1", "");
        expect(reads).toEqual(["direct", "relay"]);
      }
      expect(closed).toHaveBeenCalledOnce();
      expect(conn.path()).toBe("relay");
      expect(conn.directState()).toBe(scenario === "manual" ? undefined : "retrying");
    },
  );

  it.each(["available", "metered", "disconnected", "slower"] as const)(
    "protects interactive GETs while a full file read is waiting for headers (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
      const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
      vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
      vi.stubGlobal(
        "RTCPeerConnection",
        class extends EventTarget {
          iceGatheringState = "complete";
          localDescription = { type: "offer", sdp };
          createDataChannel = () => Object.assign(new EventTarget(), { readyState: "open" });
          createOffer = () => this.localDescription;
          setLocalDescription = vi.fn();
          setRemoteDescription = vi.fn();
          close = vi.fn();
        },
      );
      const requests: string[] = [];
      const entered = deferred<void>();
      const finish = deferred<Response>();
      const adapter =
        (path: "ws" | "direct"): typeof fetch =>
        async (input) => {
          const url = new URL(String(input));
          if (url.pathname === HostAccessRoutes.proof) {
            const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
            return Response.json(
              { ...proof, natTraversal: true, relayCapabilities: { unmeteredReprDigest: scenario !== "metered" } },
              { headers: { "x-test-path": path } },
            );
          }
          if (url.pathname === HostAccessRoutes.directOffer) return Response.json({ type: "answer", sdp });
          if (url.pathname.endsWith("/file-preview")) {
            expect(path).toBe("direct");
            entered.resolve();
            return finish.promise;
          }
          requests.push(path);
          return Response.json([]);
        };
      vi.spyOn(transport, "createRelayFetch").mockReturnValue(adapter("ws"));
      vi.spyOn(transport, "createDirectFetch").mockResolvedValue(adapter("direct"));
      vi.spyOn(transport, "getRelayResponseTime").mockImplementation((res) =>
        res.headers.get("x-test-path") === "direct" ? 8 : scenario === "slower" ? 130 : 20,
      );
      vi.spyOn(transport, "pingDirectMuxFetch").mockResolvedValue(8);
      vi.spyOn(transport, "getRelayFetchTelemetry").mockReturnValue({
        connected: scenario !== "disconnected",
        activeStreams: 0,
        edgeRttMs: null,
        lastPongAt: null,
      });
      const conn = createRemoteHostConnection(binding, defaultRouteFetch);
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      await vi.waitFor(() => expect(conn.directState()).toBe("active"), { timeout: 2500 });
      const file = conn.client.readFilePreview("ws", "file.png");
      await entered.promise;
      await conn.client.listFiles("ws", "during");
      finish.resolve(
        new Response(new Uint8Array(80), {
          headers: { "content-length": "80", "content-type": "application/octet-stream" },
        }),
      );
      expect((await file).size).toBe(80);
      await conn.client.listFiles("ws", "after");
      expect(requests).toEqual([scenario === "available" ? "ws" : "direct", "direct"]);
    },
  );
  it.each([
    "available",
    "metered",
    "offline",
    "saving",
    "version",
    "conditional",
    "network",
    "failed",
    "revoked",
  ] as const)("uses a measured warm standby only for eligible repeat file reads on Direct (%s)", async (scenario) => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        iceGatheringState = "complete";
        localDescription = { type: "offer", sdp };
        createDataChannel = () => Object.assign(new EventTarget(), { readyState: "open" });
        createOffer = () => this.localDescription;
        setLocalDescription = vi.fn();
        setRemoteDescription = vi.fn();
        close = vi.fn();
      },
    );
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const hits: string[] = [];
    const bytes = new Uint8Array(768 * 1024);
    let connected = true;
    let wsReads = 0;
    const via =
      (path: "ws" | "direct"): typeof fetch =>
      async (input, init) => {
        const u = new URL(String(input));
        if (u.pathname === HostAccessRoutes.proof) {
          const proof = await signProof(u.searchParams.get("nonce")!, { sessionOk: true });
          return Response.json(
            { ...proof, natTraversal: true, relayCapabilities: { unmeteredReprDigest: scenario !== "metered" } },
            { headers: { "x-test-path": path } },
          );
        }
        if (u.pathname === HostAccessRoutes.directOffer) return Response.json({ type: "answer", sdp });
        if (u.pathname.endsWith("/file-preview")) {
          hits.push(path);
          if (path === "ws" && ++wsReads > 1) {
            if (scenario === "failed") return new Response(null, { status: 503 });
            if (scenario === "revoked") return new Response(null, { status: 401 });
          }
          if (scenario === "conditional" && new Headers(init?.headers).has("if-none-match"))
            return new Response(null, { status: 304 });
          clock += path === "ws" ? 60 : 180;
          return new Response(bytes, {
            headers: {
              etag: scenario === "version" && path === "direct" ? "v2" : "v1",
              "x-ramulus-relay-metered": scenario === "metered" && path === "ws" ? "1" : "0",
              "content-length": String(bytes.length),
              "content-type": "application/octet-stream",
            },
          });
        }
        hits.push(`${path}-control`);
        return Response.json([]);
      };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(via("ws"));
    vi.spyOn(transport, "createDirectFetch").mockResolvedValue(via("direct"));
    vi.spyOn(transport, "getRelayResponseTime").mockImplementation((res) =>
      res.headers.get("x-test-path") === "direct" ? 8 : 45,
    );
    vi.spyOn(transport, "pingDirectMuxFetch").mockResolvedValue(8);
    vi.spyOn(transport, "getRelayFetchTelemetry").mockImplementation(() => ({
      connected,
      activeStreams: 0,
      edgeRttMs: null,
      lastPongAt: null,
    }));
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    conn.setNatTraversal(false);
    conn.start();
    await conn.client.prepareRoute();
    const read = (previous?: Blob) => conn.client.readFilePreview("ws", "sample.png", undefined, previous);
    await read();
    conn.setNatTraversal(true);
    await vi.waitFor(() => expect(conn.directState()).toBe("active"), { timeout: 2500 });
    await read();
    await read();
    const last = await read();
    expect(hits).toEqual(["ws", "direct", "direct", "direct"]);
    hits.length = 0;
    if (scenario === "offline") connected = false;
    if (scenario === "saving") conn.setLowBandwidthMode("on");
    if (scenario === "network") conn.notifyNetworkChange();
    if (scenario === "revoked") {
      await expect(read()).rejects.toMatchObject({ status: 401 });
      expect(hits).toEqual(["ws"]);
      return;
    }
    const result = await read(scenario === "conditional" ? last : undefined);
    expect(result.size).toBe(bytes.length);
    if (scenario === "conditional") expect(result).toBe(last);
    expect(hits).toEqual(scenario === "failed" ? ["ws", "direct"] : [scenario === "available" ? "ws" : "direct"]);
    await conn.client.listFiles("ws", "");
    expect(hits.at(-1)).toBe("direct-control");
    expect(conn.directState()).toBe("active");
  });

  it("keeps Direct alive when Relay wins a slow-read hedge", async () => {
    const { binding, signProof } = await makeKeyAndBinding([{ ...ROUTES[2] }]);
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", document);
    const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
    const closed = vi.fn();
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends EventTarget {
        iceGatheringState = "complete";
        localDescription = { type: "offer", sdp };
        createDataChannel = () => Object.assign(new EventTarget(), { readyState: "open" });
        createOffer = () => this.localDescription;
        setLocalDescription = vi.fn();
        setRemoteDescription = vi.fn();
        close = closed;
      },
    );

    let advertised = false;
    let directReadAborted = false;
    const send =
      (carrier: "relay" | "direct"): typeof fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) {
          const identity = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
          return Response.json({ ...identity, ...(carrier === "relay" && advertised ? { natTraversal: true } : {}) });
        }
        if (url.pathname === HostAccessRoutes.directOffer) return Response.json({ type: "answer", sdp });
        if (carrier === "direct" && url.pathname === "/api/workspaces/w1/files") {
          return new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            const onAbort = () => {
              directReadAborted = true;
              reject(signal?.reason ?? new DOMException("Direct request cancelled", "AbortError"));
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return Response.json([]);
      };
    vi.spyOn(transport, "createRelayFetch").mockReturnValue(send("relay"));
    vi.spyOn(transport, "createDirectFetch").mockResolvedValue(send("direct"));

    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    await conn.setMode("relay");
    advertised = true;
    await conn.recheck(true);
    document.visibilityState = "hidden";
    await conn.setMode("auto");
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(conn.directState()).toBe("active"), { timeout: 2_500 });

    await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
    await vi.waitFor(() => expect(directReadAborted).toBe(true));
    await vi.waitFor(() => expect(conn.directState()).toBe("active"));
    expect(closed).not.toHaveBeenCalled();
  });

  it("recovers the device opt-out with the pending redemption without sending it to the Host", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
    const invitation = {
      id: "invite-1",
      hostId: binding.hostId,
      dataEpoch: binding.dataEpoch,
      publicKey: binding.publicKey,
      code: "C".repeat(43),
      expiresAt: Date.now() + 60_000,
      routes: binding.routes,
    };
    const fetchRoute: RouteFetch = () => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof)
        return Response.json(await signProof(url.searchParams.get("nonce")!));
      if (url.pathname === HostAccessRoutes.preview)
        return Response.json({
          ...binding.grant,
          id: invitation.id,
          hostId: binding.hostId,
          expiresAt: invitation.expiresAt,
        });
      expect(url.pathname).toBe(HostAccessRoutes.redeem);
      const body = JSON.parse(String(init?.body));
      expect(body).not.toHaveProperty("allowNatTraversal");
      return Response.json({ ...binding.grant, devicePublicKey: body.devicePublicKey });
    };
    const inspected = await inspectHostInvitation(invitation, fetchRoute);
    const input = await prepareDeviceRedemption({ ...inspected, allowNatTraversal: false }, "Phone");
    const { pending } = HostBindingsDocument.parse({ hosts: [], pending: { name: "Test", invitation, input } });
    const paired = await redeemHostInvitation(invitation, pending!.input, fetchRoute);
    expect(paired).toMatchObject({ mode: "auto", allowNatTraversal: false });
  });

  it("uses authenticated Relay responses to update the media and prefetch budget", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
    let metered: string | undefined;
    const fetchRoute: RouteFetch = () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      return Response.json([], { headers: metered ? { "x-ramulus-relay-metered": metered } : {} });
    };
    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());

    await conn.client.listFiles("w1", "");
    expect(conn.client.isRelayMetered?.()).toBe(true);
    metered = "0";
    await conn.client.listFiles("w1", "");
    expect(conn.client.isRelayMetered?.()).toBe(false);
    metered = "1";
    await conn.client.listFiles("w1", "");
    expect(conn.client.isRelayMetered?.()).toBe(true);
  });

  it("uses single-RTT probe when sessionOk===true, skips /api/host/session, and falls back when sessionOk===undefined", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]!]);
    let sessionCalls = 0;
    let mode: "single-rtt" | "legacy" | "rejected" = "single-rtt";

    const fetchRoute: RouteFetch = () => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        expect(new Headers(init?.headers).get("authorization")).toBe(`Ramulus-Device ${binding.token}`);
        const nonce = url.searchParams.get("nonce")!;
        return Response.json(
          await signProof(nonce, {
            ...(mode === "single-rtt" ? { sessionOk: true } : mode === "rejected" ? { sessionOk: false } : {}),
          }),
        );
      }
      if (url.pathname === "/api/host/session") {
        sessionCalls++;
        if (mode === "rejected") {
          return Response.json({ error: { code: "device_unauthorized", message: "revoked" } }, { status: 401 });
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/api/workspaces/w1/files") return Response.json([]);
      return new Response("not found", { status: 404 });
    };

    // 1. Single-RTT mode: sessionOk=true skips /api/host/session completely!
    const conn1 = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn1.stop());
    await conn1.client.listFiles("w1", "");
    expect(sessionCalls).toBe(0);
    expect(conn1.activeRouteKind()).toBe("lan");
    expect(conn1.activeDirectOrigin()).toBe("https://192.168.1.10:4317");
    expect(conn1.activeRttMs()).toBeGreaterThanOrEqual(0);
    expect(conn1.observations()[0]?.rttMs).toBeGreaterThanOrEqual(0);

    // 2. Legacy mock mode: sessionOk=undefined falls back to /api/host/session.
    mode = "legacy";
    const conn2 = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn2.stop());
    await conn2.client.listFiles("w1", "");
    expect(sessionCalls).toBe(1);

    // 3. Rejected mode: sessionOk=false surfaces exact 401 device_unauthorized error.
    mode = "rejected";
    const conn3 = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn3.stop());
    await expect(conn3.client.listFiles("w1", "")).rejects.toMatchObject({ status: 401, code: "device_unauthorized" });
  });

  it("keeps an open Host event stream when the Computer daemon is unavailable", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]!]);
    let eventSignal: AbortSignal | null | undefined;
    const conn = createRemoteHostConnection(binding, () => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      if (url.pathname === "/api/events") {
        eventSignal = init?.signal;
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json(
        { error: { code: "computer_unavailable", message: "Computer daemon is starting" } },
        { status: 503, headers: { "x-ramulus-instance-id": "inst-1" } },
      );
    });
    cleanup.push(() => conn.stop());
    const controller = new AbortController();
    let opened!: () => void;
    const ready = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const events = conn.client.observe(0, controller.signal, opened);
    const read = events.next();
    try {
      await ready;
      await expect(conn.client.computer.listTargets()).rejects.toMatchObject({ code: "computer_unavailable" });
      expect(conn.activeRouteKind()).toBe("lan");
      expect(eventSignal?.aborted).toBe(false);
    } finally {
      controller.abort();
      await read.catch(() => {});
    }
  });

  it("selects Tailscale via staggered Happy Eyeballs when LAN blackholes and aborts losing LAN probe immediately", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let lanAborted = false;
    let relayStarted = false;

    const fetchRoute: RouteFetch = (route) => async (input, init) => {
      const url = new URL(String(input));
      if (route.kind === "lan") {
        // Blackhole: never responds until aborted.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              lanAborted = true;
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      if (route.kind === "relay") {
        relayStarted = true;
        throw new TypeError("relay should not even start");
      }
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce")!;
        return Response.json(await signProof(nonce, { sessionOk: true }));
      }
      if (url.pathname === "/api/workspaces/w1/files") return Response.json([]);
      return new Response("not found", { status: 404 });
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    const verified = deferred<void>();
    const unsubscribe = conn.subscribe(() => {
      if (conn.observations().some(({ kind, status }) => kind === "tailscale" && status === "reachable")) {
        verified.resolve();
      }
    });
    const request = conn.client.listFiles("w1", "");
    await vi.advanceTimersByTimeAsync(200);
    await verified.promise;
    unsubscribe();
    await vi.advanceTimersByTimeAsync(120);
    await request;

    expect(conn.activeRouteKind()).toBe("tailscale");
    expect(conn.activeDirectOrigin()).toBe("https://remote.tailnet.ts.net:4317");
    expect(lanAborted).toBe(true);
    expect(relayStarted).toBe(false);
  });

  it("uses the first verified address of the same kind without waiting for a slower address", async () => {
    const slow = ROUTES[1];
    const fast = { kind: "tailscale", origin: "http://100.64.0.10:4317" } as const;
    const { binding, signProof } = await makeKeyAndBinding([slow, fast]);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const canceled = deferred<void>();
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      if (route.origin === slow.origin) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              canceled.resolve();
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());

    await conn.client.listFiles("w1", "");
    await canceled.promise;
    expect(conn.activeDirectOrigin()).toBe(fast.origin);
    expect(timers).not.toHaveBeenCalledWith(expect.any(Function), 120);
  });

  it("reports probe latency separately from slow requests and refreshes it during a later recheck", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]]);
    vi.useFakeTimers({ toFake: ["Date"] });
    let now = 0;
    let probeDuration = 30;
    let probeAvailable = true;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        if (!probeAvailable) throw new TypeError("probe unavailable");
        now += probeDuration;
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      now += 2748;
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());

    await conn.client.listFiles("w1", "");
    expect(conn.activeRttMs()).toBe(30);
    expect(conn.client.observedRttMs()).toBe(2748);

    probeDuration = 18;
    const periodic = { skipCurrentIfActiveWithinMs: 25_000 };
    await conn.recheck(false, periodic);
    expect(conn.activeRttMs()).toBe(30);
    vi.setSystemTime(Date.now() + 60_000);
    conn.noteActivity();
    const samples: (number | null)[] = [];
    const unsubscribe = conn.subscribe(() => samples.push(conn.activeRttMs()));
    await conn.recheck(false, periodic);
    unsubscribe();
    expect(samples).toEqual([18]);

    probeAvailable = false;
    vi.setSystemTime(Date.now() + 60_000);
    conn.noteActivity();
    await conn.recheck(false, periodic);
    expect(conn.activeRttMs()).toBe(18);
    vi.setSystemTime(Date.now() + 5_000);
    expect(conn.activeRttMs()).toBeNull();
    expect(conn.activeRouteKind()).toBe("lan");
    await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
  });

  it("replaces a cold Relay handshake with a warm Host measurement, even when punching is unavailable", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", document);
    let now = 0;
    let probes = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") {
        now += 93;
        return Response.json([]);
      }
      probes++;
      now += probes === 1 ? 1632 : 92;
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    expect(conn.activeRttMs()).toBe(1632);
    await vi.advanceTimersByTimeAsync(100);
    await conn.client.listFiles("w1", "");
    await vi.advanceTimersByTimeAsync(1400);
    expect(conn.activeRttMs()).toBe(93);
    expect(conn.observations()).toMatchObject([{ kind: "relay", rttMs: 93 }]);
    expect(conn.directState()).toBe("unavailable");
    expect(probes).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(probes).toBe(1);
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(130_000);
    expect(probes).toBe(1);
    expect(conn.activeRttMs()).toBeNull();
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(conn.activeRttMs()).toBe(92));
    expect(probes).toBe(2);
  });

  it.each(["burst", "offline", "hidden", "background", "stopped", "disconnected", "superseded", "fresh data"] as const)(
    "bounds a standby Relay wake probe across network changes (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      const pending = deferred<void>();
      const probe = vi.fn(async (ms: number) => {
        if (scenario === "superseded" || scenario === "fresh data") {
          await pending.promise;
          throw new Error("Old network");
        }
        return ms;
      });
      const conn = createRemoteHostConnection(
        binding,
        Object.assign(
          () => async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname !== "/api/host/identity") return Response.json([]);
            return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
          },
          {
            relaySession: () => ({
              connected: () => scenario !== "disconnected",
              probe,
              idle: () => undefined,
              suspend: () => true,
            }),
          },
        ),
      );
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.listFiles("w1", "");
      conn.setNetworkType("wifi");
      conn.notifyNetworkChange();
      conn.notifyNetworkChange();
      if (scenario === "offline") conn.setNetworkType("none");
      if (scenario === "stopped") conn.stop();
      if (scenario === "hidden") page.visibilityState = "hidden";
      if (scenario === "background") conn.setBackgroundIdle(true);
      await vi.advanceTimersByTimeAsync(149);
      expect(probe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (scenario === "burst" || scenario === "superseded" || scenario === "fresh data") {
        expect(probe).toHaveBeenCalledExactlyOnceWith(1200);
      } else expect(probe).not.toHaveBeenCalled();
      if (scenario === "superseded" || scenario === "fresh data") {
        if (scenario === "fresh data") conn.noteActivity();
        else conn.setNetworkType("cellular");
        pending.resolve();
        await vi.advanceTimersByTimeAsync(10);
        expect(conn.activeRouteKind()).toBe("relay");
      }
      conn.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([80, 629, 2_500])(
    "budgets a single foreground Relay probe for %i ms RTT and parks idle siblings",
    async (rtt) => {
      const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const probe = vi.fn(async (ms: number) => ms);
      const proof = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        now += rtt;
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      });
      const conn = createRemoteHostConnection(
        binding,
        Object.assign(() => proof, {
          relaySession: () => ({ connected: () => true, probe, idle: () => undefined, suspend: () => true }),
        }),
      );
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      const hide = async () => {
        page.visibilityState = "hidden";
        page.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(26_000);
      };
      const show = () => {
        page.visibilityState = "visible";
        page.dispatchEvent(new Event("visibilitychange"));
      };
      await hide();
      show();
      expect(probe).toHaveBeenCalledExactlyOnceWith(rtt === 80 ? 1_000 : rtt === 629 ? 1_923 : 4_000);
      conn.setBackgroundIdle(true);
      await hide();
      show();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(probe).toHaveBeenCalledOnce();
      expect(proof).toHaveBeenCalledOnce();
      conn.setBackgroundIdle(false);
      await hide();
      conn.setNetworkType("cellular");
      show();
      expect(probe).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(150);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenLastCalledWith(2_000);
    },
  );

  it("refreshes the connection reading in the foreground and filters a single slow probe", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const navigator = { onLine: true };
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("navigator", navigator);
    let now = 0;
    let probeDuration = 1800;
    let probes = 0;
    let expireResponse: AbortController | undefined;
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => expireResponse?.signal ?? nativeTimeout(ms));
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      probes++;
      now += probeDuration;
      const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
      const response = Response.json(proof);
      vi.spyOn(response, "json").mockImplementation(async () => {
        if (expireResponse) {
          expireResponse.abort(new DOMException("Timed out reading response", "TimeoutError"));
          throw expireResponse.signal.reason;
        }
        now += 270; // Slow client-side decoding must not inflate the network sample.
        return proof;
      });
      return response;
    });
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.listFiles("w1", "");
    expect(conn.activeRttMs()).toBe(1800);
    const lastTraffic = conn.lastActivityAt();

    const advanceToSample = async (delay: number, duration: number) => {
      probeDuration = duration;
      const beforeProbes = probes;
      const beforeCheckedAt = conn.observations()[0]?.checkedAt ?? 0;
      await vi.advanceTimersByTimeAsync(delay);
      await vi.waitFor(() => {
        expect(probes).toBeGreaterThan(beforeProbes);
        expect(conn.observations()[0]?.checkedAt ?? 0).toBeGreaterThan(beforeCheckedAt);
      });
      return conn.activeRttMs();
    };

    // Cold proof (1800ms) is replaced immediately by the first warm probe (35ms).
    expect(await advanceToSample(1500, 35)).toBe(35);
    // Single large upward spike (950ms) is filtered out and schedules a spaced 3.5s confirmation probe.
    expect(await advanceToSample(30_000, 950)).toBe(35);
    // Spaced confirmation returns normal (36ms): sub-deadband micro-jitter stays pinned cleanly at 35ms.
    expect(await advanceToSample(3500, 36)).toBe(35);
    expect(await advanceToSample(30_000, 34)).toBe(35);
    // Sustained degradation: two consecutive slow probes (3.5s apart) confirm degradation (> 300ms)
    // and switch refresh interval to 10s fast recovery instead of waiting 30s.
    expect(await advanceToSample(30_000, 950)).toBe(35);
    expect(await advanceToSample(3500, 980)).toBe(950);
    // 10s later (not 30s!), a fast sample arrives and triggers a 1.5s downward recovery confirmation.
    expect(await advanceToSample(10_000, 34)).toBe(950);
    expect(await advanceToSample(1500, 32)).toBe(33);
    expect(conn.lastActivityAt()).toBe(lastTraffic);

    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(66_000);
    expect(probes).toBe(9);
    expect(conn.activeRttMs()).toBeNull();

    // Foreground return staggers the probe past reconnect/snapshot bursts (3s).
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await advanceToSample(3000, 22)).toBe(22);

    navigator.onLine = false;
    window.dispatchEvent(new Event("offline"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probes).toBe(10);
    expect(conn.activeRttMs()).toBeNull();

    navigator.onLine = true;
    window.dispatchEvent(new Event("online"));
    expect(await advanceToSample(1500, 19)).toBe(19);

    expireResponse = new AbortController();
    expect(await advanceToSample(30_000, 10)).toBe(19);
    expect(conn.observations()[0]?.status).toBe("unavailable");
    expect(conn.activeRouteKind()).toBe("lan");

    conn.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probes).toBe(12);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses headerless CORS-simple probes for periodic LAN RTT checks, suppresses sub-deadband jitter, and expedites recovery on fast live traffic", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const navigator = { onLine: true };
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("navigator", navigator);

    let now = 0;
    let probeDuration = 24;
    let apiDuration = 18;
    const probeAuthHeaders: Array<string | null> = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const conn = createRemoteHostConnection(binding, () => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        const auth = new Headers(init?.headers).get("authorization");
        probeAuthHeaders.push(auth);
        now += probeDuration;
        return Response.json(await signProof(url.searchParams.get("nonce")!, auth ? { sessionOk: true } : undefined));
      }
      now += apiDuration;
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    conn.start();

    // Initial route selection MUST include full device auth headers.
    await conn.client.listFiles("w1", "");
    expect(probeAuthHeaders).toEqual([`Ramulus-Device ${binding.token}`]);
    expect(conn.activeRttMs()).toBe(24);

    const waitForProbe = async (delay: number) => {
      const beforeCount = probeAuthHeaders.length;
      const beforeCheckedAt = conn.observations()[0]?.checkedAt ?? 0;
      await vi.advanceTimersByTimeAsync(delay);
      await vi.waitFor(() => {
        expect(probeAuthHeaders.length).toBeGreaterThan(beforeCount);
        expect(conn.observations()[0]?.checkedAt ?? 0).toBeGreaterThan(beforeCheckedAt);
      });
    };

    // Periodic background RTT probe within 5m omits custom headers (CORS-simple 1-RTT GET, zero OPTIONS preflight).
    const published: (number | null)[] = [];
    const off = conn.subscribe(() => published.push(conn.activeRttMs()));

    probeDuration = 26;
    await waitForProbe(1500);
    expect(probeAuthHeaders.at(-1)).toBeNull();
    // Sub-deadband jitter (24 -> 26) does NOT spam UI subscribers.
    expect(published).toEqual([]);
    expect(conn.activeRttMs()).toBe(24);

    probeDuration = 21;
    await waitForProbe(30_000);
    expect(probeAuthHeaders.at(-1)).toBeNull();
    expect(published).toEqual([]);
    expect(conn.activeRttMs()).toBe(24);

    // Explicit recheck always includes full device authorization headers.
    await conn.recheck(true);
    expect(probeAuthHeaders.at(-1)).toBe(`Ramulus-Device ${binding.token}`);

    // Drive route into degraded reading (> 300ms) with two spaced slow probes, then observe a swift
    // live API response (< 150ms): passive fast traffic expedites recovery probing within ~1s instead of 10s-30s.
    probeDuration = 1200;
    await waitForProbe(30_000);
    await waitForProbe(3500);
    expect(conn.activeRttMs()).toBeGreaterThanOrEqual(1000);

    probeDuration = 20;
    apiDuration = 18;
    await vi.advanceTimersByTimeAsync(2500);
    const probesBeforeTraffic = probeAuthHeaders.length;
    await conn.client.listFiles("w1", "");
    await waitForProbe(1000);
    expect(probeAuthHeaders.length).toBeGreaterThan(probesBeforeTraffic);
    await waitForProbe(1500);
    expect(conn.activeRttMs()).toBeLessThan(100);

    off();
  });

  it("gives LAN a 120ms grace window when Tailscale responds slightly earlier, letting LAN win", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]!, ROUTES[1]!]);
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce")!;
        if (route.kind === "lan") {
          // Answers at 240ms: after Tailscale starts at 200ms and answers at 210ms, but inside the 120ms grace window!
          await new Promise((r) => setTimeout(r, 240));
        } else {
          await new Promise((r) => setTimeout(r, 10));
        }
        return Response.json(await signProof(nonce, { sessionOk: true }));
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("lan");
  });

  it("transparently fails over and retries once on idempotent GET when active LAN dies, without retrying POST", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]!, ROUTES[1]!]);
    let lanAlive = true;
    let tsCalls = 0;

    const fetchRoute: RouteFetch = (route) => async (input, init) => {
      const url = new URL(String(input));
      if (route.kind === "lan" && !lanAlive) {
        throw new TypeError("LAN cable unplugged");
      }
      if (route.kind === "tailscale") tsCalls++;
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce")!;
        return Response.json(await signProof(nonce, { sessionOk: true }));
      }
      if (url.pathname === "/api/workspaces/w1/files") return Response.json([]);
      if (url.pathname === "/api/commands" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { commandId: string };
        return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1 });
      }
      return new Response("not found", { status: 404 });
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("lan");

    // Kill LAN mid-session -> GET transparently fails over to Tailscale in ONE caller call!
    lanAlive = false;
    const files = await conn.client.listFiles("w1", "");
    expect(files).toEqual([]);
    expect(conn.activeRouteKind()).toBe("tailscale");
    expect(tsCalls).toBeGreaterThanOrEqual(2); // probe + retried GET
  });

  it.each(["relay", "sibling", "healthy", "locked", "cancel", "late-cancel", "activity", "writing", "hidden"] as const)(
    "checks stalled private LAN reads once before a verified handoff (%s)",
    async (scenario) => {
      const other = scenario === "sibling" ? { ...ROUTES[0], origin: "https://10.0.0.2:4317" } : ROUTES[2];
      const { binding, signProof } = await makeKeyAndBinding(
        [ROUTES[0], other],
        scenario === "locked" ? "lan" : "auto",
      );
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const stalled = deferred<Response>();
      const written = deferred<Response>();
      const blockedCheck = deferred<void>();
      const probes: string[] = [];
      const reads: string[] = [];
      const writes: string[] = [];
      let ready = false;
      const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) {
          probes.push(route.origin);
          if (route === other && !ready) throw new TypeError("network unavailable");
          if (ready && scenario === "late-cancel") await blockedCheck.promise;
          if (route !== other && ready && scenario !== "healthy") throw new TypeError("network unavailable");
          return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
        }
        if (init?.method === "POST") {
          writes.push(route.origin);
          return written.promise;
        }
        reads.push(route.origin);
        if (route === other) return Response.json([]);
        const signal = init!.signal!;
        return Promise.race([
          stalled.promise.then(() => Response.json([])),
          new Promise<Response>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        ]);
      });
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      expect(conn.activeDirectOrigin()).toBe(ROUTES[0].origin);
      // Let the normal first latency refresh finish before stalling reads.
      await vi.advanceTimersByTimeAsync(1_500);
      await conn.recheck();
      ready = true;
      probes.length = 0;
      const write = scenario === "writing" ? conn.client.terminalResize("term", { cols: 80, rows: 20 }) : null;
      const caller = new AbortController();
      const batch = Promise.all(["a", "b"].map((dir) => conn.client.listFiles("w1", dir, caller.signal)));
      void batch.catch(() => {});
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toHaveLength(2);
      expect(probes).toEqual([]);
      if (scenario === "cancel") caller.abort();
      if (scenario === "activity") conn.noteActivity();
      if (scenario === "hidden") page.visibilityState = "hidden";
      await vi.advanceTimersByTimeAsync(2_000);
      if (scenario === "late-cancel") {
        caller.abort();
        await vi.advanceTimersByTimeAsync(1);
        blockedCheck.resolve();
        await vi.advanceTimersByTimeAsync(1);
      }
      if (scenario === "activity") {
        expect(probes).toEqual([]);
        // The unrelated reply defers the check but cannot mask a blackhole forever.
        await vi.advanceTimersByTimeAsync(1_000);
      }
      if (scenario === "relay" || scenario === "sibling" || scenario === "activity") {
        await vi.waitFor(() => expect(reads).toHaveLength(4));
        expect(probes).toEqual([ROUTES[0].origin, other.origin]);
        expect(reads.slice(2)).toEqual([other.origin, other.origin]);
        expect(conn.path()).toBe(other.kind);
      } else {
        expect(probes).toEqual(scenario === "healthy" || scenario === "late-cancel" ? [ROUTES[0].origin] : []);
        expect(conn.activeDirectOrigin()).toBe(ROUTES[0].origin);
        expect(reads).toHaveLength(2);
      }
      written.resolve(Response.json({ ok: true }));
      stalled.resolve(new Response());
      await write;
      if (scenario === "cancel" || scenario === "late-cancel") await expect(batch).rejects.toThrow();
      else await expect(batch).resolves.toEqual([[], []]);
      expect(writes).toEqual(write ? [ROUTES[0].origin] : []);
    },
  );

  it("checks the current LAN on roam, then confirms its return from Tailscale without another manual recheck", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const paths: string[] = [];
    let online = true;
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      paths.push(route.kind);
      if (route.kind === "lan" && !online) throw new TypeError("LAN disconnected");
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    online = false;
    conn.setNetworkType("cellular");
    conn.notifyNetworkChange();
    await vi.advanceTimersByTimeAsync(151);
    await vi.waitFor(() => expect(conn.path()).toBe("tailscale"));
    expect(paths).toEqual(["lan", "lan", "tailscale"]);
    online = true;
    conn.setNetworkType("wifi");
    await vi.advanceTimersByTimeAsync(151);
    await vi.waitFor(() => expect(conn.observations().find((o) => o.kind === "lan")?.status).toBe("reachable"));
    expect(conn.path()).toBe("tailscale");
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() => expect(conn.path()).toBe("lan"));
    expect(paths).toEqual(["lan", "lan", "tailscale", "lan", "lan"]);
  });

  it("moves pending reads off an unreachable private HTTP address on cellular without losing the active path", async () => {
    const lan = { kind: "lan", origin: "http://studio.local:4317" } as const;
    const { binding, signProof } = await makeKeyAndBinding([lan, ROUTES[1]]);
    let moved = false;
    const headers: boolean[] = [];
    const data: string[] = [];
    const transitions: (RouteKind | null)[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (moved && route === lan) {
        headers.push(new Headers(init?.headers).has("authorization"));
        const signal = init!.signal!;
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      if (url.pathname === HostAccessRoutes.proof) {
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      data.push(route.kind);
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    vi.useFakeTimers();
    conn.start();
    await conn.client.prepareRoute();
    expect(conn.path()).toBe("lan");
    conn.subscribe(() => transitions.push(conn.path()));
    moved = true;
    conn.setNetworkType("cellular");
    const reads = Promise.all(["a", "b"].map((dir) => conn.client.listFiles("w1", dir)));
    void reads.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(conn.path()).toBe("tailscale"));
    await expect(reads).resolves.toEqual([[], []]);
    expect(headers).toEqual([false]);
    expect(data).toEqual(["tailscale", "tailscale"]);
    expect(transitions).not.toContain(null);
  });

  it.each(["slow", "spike", "Host work", "recovered", "marginal", "manual", "hidden"] as const)(
    "only hands off a slow LAN after two measured wins by the VPN (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding(
        [ROUTES[0], ROUTES[1]],
        scenario === "manual" ? "lan" : "auto",
      );
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      let lanMs = 10;
      let readMs = 420;
      const vpnMs = scenario === "marginal" ? 360 : 55;
      const proofs: RouteKind[] = [];
      const timings = new WeakMap<Response, number>();
      const conn = createRemoteHostConnection(
        binding,
        Object.assign(
          (route: HostRoute) => async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === HostAccessRoutes.proof) {
              proofs.push(route.kind);
              const proof = Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
              timings.set(proof, route.kind === "lan" ? lanMs : vpnMs);
              return proof;
            }
            const data = Response.json([], {
              headers: { "server-timing": scenario === "Host work" ? "app;dur=401" : "app;dur=0" },
            });
            timings.set(data, readMs);
            return data;
          },
          { relayResponseTime: (response: Response) => timings.get(response) },
        ),
      );
      cleanup.push(() => conn.stop());
      conn.setNetworkType("wifi");
      conn.start();
      await conn.client.prepareRoute();
      expect(conn.path()).toBe("lan");
      proofs.length = 0;
      lanMs = 420;
      if (scenario === "hidden") page.visibilityState = "hidden";
      for (let i = 0; i < 3; i++) {
        if (i === 1 && scenario === "spike") readMs = 25;
        await conn.client.listFiles("w1", String(i));
      }
      if (["manual", "hidden", "spike", "Host work"].includes(scenario)) {
        expect(proofs).toEqual([]);
        return;
      }
      await vi.waitFor(() => expect(conn.observations().find((x) => x.kind === "tailscale")?.status).toBe("reachable"));
      expect(conn.path()).toBe("lan");
      if (scenario === "recovered") lanMs = 12;
      await vi.advanceTimersByTimeAsync(1_500);
      await conn.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 });
      if (scenario === "slow") {
        expect(conn.path()).toBe("tailscale");
        expect(proofs.filter((k) => k === "tailscale")).toHaveLength(2);
        // A slow LAN must not reclaim the connection on path rank alone.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(conn.path()).toBe("tailscale");
      } else expect(conn.path()).toBe("lan");
    },
  );

  it("coalesces a shell network recheck with the Wi-Fi probe and discards the previous network's stalled check", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[2]]);
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    const paths: RouteKind[] = [];
    const blocked = deferred<AbortSignal>();
    let phase = "down";
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== HostAccessRoutes.proof) return Response.json([]);
      paths.push(route.kind);
      if (route.kind === "lan") {
        if (phase === "down") throw new TypeError("Network unreachable");
        if (phase === "stalled") {
          const signal = init!.signal!;
          blocked.resolve(signal);
          return new Promise<Response>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        }
      }
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    vi.useFakeTimers();
    conn.start();
    await conn.client.prepareRoute();
    phase = "stalled";
    const checking = conn.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
    const old = await blocked.promise;
    phase = "ready";
    paths.length = 0;
    conn.setNetworkType("wifi");
    await vi.advanceTimersByTimeAsync(150);
    expect(old.aborted).toBe(true);
    await checking;
    await vi.waitFor(() => expect(conn.observations().find((o) => o.kind === "lan")?.status).toBe("reachable"));
    await vi.advanceTimersByTimeAsync(100);
    await conn.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 8_000 });
    expect(paths).toEqual(["lan"]);
    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(conn.path()).toBe("lan"));
    expect(paths).toEqual(["lan", "lan"]);
    conn.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a LAN challenge from a superseded network without cancelling the Relay candidate", async () => {
    const lan = { kind: "lan", origin: "http://studio.local:4317" } as const;
    const { binding, signProof } = await makeKeyAndBinding([lan, ROUTES[2]]);
    const started = deferred<void>();
    const headers: boolean[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      if (route === lan) {
        headers.push(new Headers(init?.headers).has("authorization"));
        started.resolve();
        const signal = init!.signal!;
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof)
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    const reading = conn.client.listFiles("w1", "");
    await started.promise;
    conn.setNetworkType("cellular");
    await expect(reading).resolves.toEqual([]);
    expect(conn.path()).toBe("relay");
    expect(headers).toEqual([false]);
  });

  it.each(["portal", "wrong-host", "roam", "revoked"] as const)(
    "checks a private HTTP address before using the grant (%s)",
    async (scenario) => {
      const lan = { kind: "lan", origin: "http://192.168.1.9:4317" } as const;
      const { binding, signProof } = await makeKeyAndBinding([lan, ROUTES[2]]);
      const requests: string[] = [];
      let moved = scenario === "portal" || scenario === "wrong-host";
      const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
        const url = new URL(String(input));
        const credentials = new Headers(init?.headers).has("authorization");
        const proof = url.pathname === HostAccessRoutes.proof;
        requests.push(`${route.kind}-${proof ? (credentials ? "auth" : "challenge") : "data"}`);
        if (moved && route === lan) {
          if (scenario === "portal") return new Response("<html>login</html>");
          if (scenario === "wrong-host")
            return Response.json({ ...(await signProof(url.searchParams.get("nonce")!)), hostId: "other" });
          return new Response(null, { status: 401 });
        }
        if (scenario === "revoked" && credentials) return new Response(null, { status: 401 });
        if (!proof) return Response.json([]);
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: credentials }));
      });
      cleanup.push(() => conn.stop());
      conn.start();
      if (scenario === "revoked") {
        await expect(conn.client.listFiles("w1", "")).rejects.toMatchObject({ status: 401 });
        expect(requests).toEqual(["lan-challenge", "lan-auth"]);
        return;
      }
      if (scenario === "roam") {
        await conn.client.listFiles("w1", "");
        expect(requests).toEqual(["lan-challenge", "lan-auth", "lan-data"]);
        requests.length = 0;
        moved = true;
        conn.notifyNetworkChange();
      }
      await Promise.all(["a", "b"].map((dir) => conn.client.listFiles("w1", dir)));
      expect(conn.path()).toBe("relay");
      expect(requests).toEqual(["lan-challenge", "relay-auth", "relay-data", "relay-data"]);
    },
  );

  it("times out stalled SSE headers and leaves the replacement stream open past its opening deadline", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES.slice(0, 2));
    const lanStreamStarted = deferred<AbortSignal>();
    const tailStreamStarted = deferred<AbortSignal>();
    const streamBody = new TransformStream<Uint8Array>();
    const streamCursors: (string | null)[] = [];
    const fetchRoute: RouteFetch = (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { sessionOk: true }));
      }
      if (url.pathname !== "/api/events") return Response.json([]);

      streamCursors.push(url.searchParams.get("since"));
      const signal = init?.signal;
      if (!signal) throw new Error("expected an event stream signal");
      if (route.kind === "lan") {
        lanStreamStarted.resolve(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      tailStreamStarted.resolve(signal);
      return new Response(streamBody.readable, { headers: { "content-type": "text/event-stream" } });
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.path()).toBe("lan");

    vi.useFakeTimers();
    const caller = new AbortController();
    const first = conn.client.observe(41, caller.signal);
    const timedOut = expect(first.next()).rejects.toMatchObject({ name: "TimeoutError" });
    const stalledSignal = await lanStreamStarted.promise;
    await vi.advanceTimersByTimeAsync(2500);
    await timedOut;
    expect(stalledSignal.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(conn.path()).toBeNull();

    const opened = deferred<void>();
    const replacement = conn.client.observe(41, caller.signal, () => opened.resolve());
    const event = replacement.next();
    const tailSignal = await tailStreamStarted.promise;
    await opened.promise;
    expect(conn.path()).toBe("tailscale");
    expect(streamCursors).toEqual(["41", "41"]);
    await vi.advanceTimersByTimeAsync(5001);
    expect(tailSignal.aborted).toBe(false);
    const writer = streamBody.writable.getWriter();
    await writer.write(new TextEncoder().encode('event: host\ndata: {"type":"host.cursor","seq":42}\n\n'));
    await expect(event).resolves.toEqual({ done: false, value: { type: "host.cursor", seq: 42 } });
    await replacement.return(undefined);
    writer.releaseLock();
  });

  it("reports device authorization loss on the first request denied by an active route", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0]]);
    let revoked = false;
    const fetchRoute: RouteFetch = () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { sessionOk: true }));
      }
      return revoked ? new Response(null, { status: 401 }) : Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    revoked = true;
    await expect(conn.client.listFiles("w1", "")).rejects.toMatchObject({ status: 401, code: "device_unauthorized" });
    expect(conn.path()).toBeNull();
  });

  it("lets an available Tailscale route beat a remembered Relay without delaying the first probes", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[1], ROUTES[2]]);
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify({ key: `relay\0${ROUTES[2].origin}`, at: Date.now() }),
      setItem: vi.fn(),
    });
    const paths: RouteKind[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      paths.push(route.kind);
      const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
      if (route.kind === "tailscale") await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json(proof);
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(paths).toEqual(["relay", "tailscale"]);
    expect(conn.path()).toBe("tailscale");
  });

  it("selects the faster same-rank Relay edge during the initial probe grace window", async () => {
    const slowRelay = { ...ROUTES[2], origin: "wss://relay-slow.example.invalid" };
    const fastRelay = { ...ROUTES[2], origin: "wss://relay-fast.example.invalid" };
    const { binding, signProof } = await makeKeyAndBinding([slowRelay, fastRelay]);
    const identityOrigins: string[] = [];
    const dataOrigins: string[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        identityOrigins.push(route.origin);
        await new Promise((resolve) => setTimeout(resolve, route.origin === slowRelay.origin ? 50 : 10));
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      dataOrigins.push(route.origin);
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());

    await conn.client.listFiles("w1", "");

    expect(identityOrigins).toEqual(expect.arrayContaining([slowRelay.origin, fastRelay.origin]));
    expect(dataOrigins).toEqual([fastRelay.origin]);
  });

  it.each(["confirm", "failed", "network", "hidden", "locked", "writing"] as const)(
    "bounds the automatic second direct proof on Relay (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[2]]);
      let lanUp = false;
      const probes = { lan: 0, tailscale: 0, relay: 0 };
      const writeStarted = deferred<void>();
      const writeReply = deferred<Response>();
      const writers: RouteKind[] = [];
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST") {
          writers.push(route.kind);
          writeStarted.resolve();
          return writeReply.promise;
        }
        if (url.pathname !== "/api/host/identity") return Response.json([]);
        probes[route.kind]++;
        if (route.kind === "lan" && !lanUp) throw new TypeError("unreachable");
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      });
      cleanup.push(() => conn.stop());
      vi.useFakeTimers();
      conn.start();
      await conn.client.listFiles("w1", "");
      expect(conn.path()).toBe("relay");
      lanUp = true;
      await conn.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
      expect(probes).toMatchObject({ lan: 2, relay: 1 });
      if (scenario === "failed") lanUp = false;
      if (scenario === "network") conn.setNetworkType("cellular");
      if (scenario === "hidden") {
        page.visibilityState = "hidden";
        page.dispatchEvent(new Event("visibilitychange"));
      }
      if (scenario === "locked") {
        await conn.setMode("relay");
        await conn.client.listFiles("w1", "");
      }
      const write = scenario === "writing" ? conn.client.terminalResize("t1", { cols: 80, rows: 24 }) : null;
      if (write) await writeStarted.promise;
      await vi.advanceTimersByTimeAsync(1499);
      expect(probes.lan).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      if (write) {
        expect(conn.path()).toBe("relay");
        expect(probes.lan).toBe(2);
        writeReply.resolve(Response.json({ ok: true }));
        await write;
        await vi.advanceTimersByTimeAsync(1500);
        expect(writers).toEqual(["relay"]);
      }
      if (scenario === "confirm" || write) await vi.waitFor(() => expect(conn.path()).toBe("lan"));
      else expect(conn.path()).toBe("relay");
      expect(probes.lan).toBe(scenario === "confirm" || scenario === "failed" || write ? 3 : 2);
      expect(probes.relay).toBe(1);
    },
  );

  it.each([ROUTES[2], { kind: "lan", origin: "https://proxy.example.com" } as const])(
    "rediscovers Tailscale after its cooldown on a busy $kind fallback without a manual recheck",
    async (fallback) => {
      const { binding, signProof } = await makeKeyAndBinding([ROUTES[1], fallback]);
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      vi.useFakeTimers();
      const paths: RouteKind[] = [];
      let online = false;
      const conn = createRemoteHostConnection(binding, (route) => async (input) => {
        const url = new URL(String(input));
        if (url.pathname !== HostAccessRoutes.proof) return Response.json([]);
        paths.push(route.kind);
        if (route.kind === "tailscale" && !online) throw new TypeError("VPN warming up");
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      });
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.listFiles("w1", "");
      expect(conn.path()).toBe(fallback.kind);
      online = true;
      await vi.advanceTimersByTimeAsync(1_000);
      await conn.client.listFiles("w1", "");
      expect(paths.filter((kind) => kind === "tailscale")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(conn.observations().find((o) => o.kind === "tailscale")?.status).toBe("reachable"));
      expect(conn.path()).toBe(fallback.kind);
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(conn.path()).toBe("tailscale"));
      expect(paths.filter((kind) => kind === "tailscale")).toHaveLength(3);
      if (fallback.kind === "relay") expect(paths.filter((kind) => kind === "relay")).toHaveLength(1);
      conn.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([ROUTES[1], { kind: "lan", origin: "https://proxy.example.org" } as const, ROUTES[2]])(
    "recovers simultaneous stalled $kind reads through a verified alternative before the HTTP timeout",
    async (primary) => {
      const alternate = primary.kind === "relay" ? ROUTES[1] : ROUTES[2];
      const { binding, signProof } = await makeKeyAndBinding([primary, alternate]);
      const pending: AbortSignal[] = [];
      let blocked = false;
      let proofs = 0;
      const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
        const url = new URL(String(input));
        if (route === alternate && !blocked) throw new TypeError("Network unavailable");
        if (route === primary && blocked) {
          const signal = init!.signal!;
          pending.push(signal);
          return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        }
        if (url.pathname === HostAccessRoutes.proof) {
          if (route === alternate) proofs++;
          return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
        }
        return Response.json([]);
      });
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      expect(conn.path()).toBe(primary.kind);
      vi.useFakeTimers();
      blocked = true;
      const both = Promise.all(["one", "two"].map((p) => conn.client.listFiles("w1", p)));
      void both.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => expect(conn.path()).toBe(alternate.kind));
      expect(proofs).toBe(1);
      expect(pending).toHaveLength(3);
      expect(pending.every((s) => s.aborted)).toBe(true);
      await expect(both).resolves.toEqual([[], []]);
    },
  );

  it("shares a second recovery check when the backup was also down during a read", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[1], ROUTES[2]]);
    let blocked = false;
    let backupAttempts = 0;
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        if (blocked && (route.kind === "tailscale" || ++backupAttempts === 1))
          throw new TypeError("Network unavailable");
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      if (route.kind === "relay") return Response.json([]);
      const signal = init!.signal!;
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.prepareRoute();
    vi.useFakeTimers();
    blocked = true;
    const reads = Promise.all(["a", "b"].map((dir) => conn.client.listFiles("w1", dir)));
    void reads.catch(() => {});
    await vi.advanceTimersByTimeAsync(1500);
    expect(backupAttempts).toBe(1);
    expect(conn.path()).toBe("tailscale");
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(conn.path()).toBe("relay"));
    await expect(reads).resolves.toEqual([[], []]);
    expect(backupAttempts).toBe(2);
    conn.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks a recently active VPN on roam and moves to Relay without waiting for a read", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[1], ROUTES[2]]);
    const paths: RouteKind[] = [];
    let moved = false;
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      paths.push(route.kind);
      if (moved && route.kind === "tailscale") throw new TypeError("Network unreachable");
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    vi.useFakeTimers();
    conn.start();
    await conn.client.prepareRoute();
    expect(conn.path()).toBe("tailscale");
    moved = true;
    conn.setNetworkType("cellular");
    await vi.advanceTimersByTimeAsync(150);
    await vi.waitFor(() => expect(conn.path()).toBe("relay"));
    expect(paths).toEqual(["tailscale", "tailscale", "relay"]);
  });

  it("confirms preferred routes across background and manual rechecks and honors an explicit route mode", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES);
    vi.useFakeTimers({ toFake: ["Date"] });
    let lanAlive = false;
    let tsAlive = false;
    const probesByKind: Record<RouteKind, number> = { lan: 0, tailscale: 0, relay: 0 };

    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        probesByKind[route.kind]++;
        if (route.kind === "lan" && !lanAlive) throw new TypeError("lan down");
        if (route.kind === "tailscale" && !tsAlive) throw new TypeError("ts down");
        const nonce = url.searchParams.get("nonce")!;
        return Response.json(await signProof(nonce, { sessionOk: true }));
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("relay");
    expect(conn.activeDirectOrigin()).toBeNull();

    // Background recheck while LAN & Tailscale are cooled down and Relay is recently active skips ALL probes!
    const beforeProbes = { ...probesByKind };
    await conn.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 });
    expect(probesByKind).toEqual(beforeProbes);

    // A single good probe and an immediate repeat leave the healthy route in place.
    tsAlive = true;
    await conn.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
    await conn.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 });
    expect(conn.activeRouteKind()).toBe("relay");
    vi.setSystemTime(Date.now() + 1500);
    await conn.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
    expect(conn.activeRouteKind()).toBe("relay");
    vi.setSystemTime(Date.now() + 1500);
    await conn.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 });
    expect(conn.activeRouteKind()).toBe("tailscale");

    lanAlive = true;
    await conn.recheck(true);
    expect(conn.activeRouteKind()).toBe("tailscale");
    lanAlive = false;
    await conn.recheck(true);
    lanAlive = true;
    vi.setSystemTime(Date.now() + 1500);
    await conn.recheck(true);
    expect(conn.activeRouteKind()).toBe("tailscale");
    vi.setSystemTime(Date.now() + 1500);
    await conn.recheck(true);
    expect(conn.activeRouteKind()).toBe("lan");
    expect(conn.activeDirectOrigin()).toBe("https://192.168.1.10:4317");

    await conn.setMode("tailscale");
    await conn.client.listFiles("w1", "");
    await conn.recheck(true);
    expect(conn.activeRouteKind()).toBe("tailscale");
  });

  it("keeps the current route on a failed switch and cancels a superseded selection", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES, "lan");
    const slow = deferred<AbortSignal>();
    let alternate = "down";
    const saved = vi.fn(async () => {});
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      if (route.kind === "tailscale") {
        if (alternate === "down") throw new TypeError("unreachable");
        if (alternate === "pending") {
          const signal = init!.signal!;
          slow.resolve(signal);
          return new Promise<Response>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        }
      }
      const instanceId = route.kind === "tailscale" ? alternate : "inst-1";
      return Response.json(await signProof(url.searchParams.get("nonce")!, { instanceId, sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    await expect(conn.setMode("tailscale", saved)).rejects.toThrow("Unable to reach");
    alternate = "inst-2";
    await expect(conn.setMode("tailscale", saved)).rejects.toMatchObject({ code: "host_identity_conflict" });
    expect(conn.path()).toBe("lan");
    expect(saved).not.toHaveBeenCalled();
    alternate = "pending";
    const cancelled = expect(conn.setMode("tailscale", saved)).rejects.toMatchObject({ name: "AbortError" });
    const signal = await slow.promise;
    await conn.setMode("relay", saved);
    await cancelled;
    expect(signal.aborted).toBe(true);
    expect(conn.path()).toBe("relay");
    expect(saved).toHaveBeenCalledOnce();
  });

  it("discards a proof from the old network and holds new writes only while saving", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES, "lan");
    const checking = deferred<void>();
    const reply = deferred<void>();
    const saving = deferred<void>();
    const persisted = deferred<void>();
    const writes: RouteKind[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        if (route.kind === "tailscale") {
          checking.resolve();
          await reply.promise;
        }
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      if (init?.method === "POST") {
        writes.push(route.kind);
        return Response.json({ ok: true });
      }
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    const write = () => conn.client.terminalResize("t1", { cols: 80, rows: 25 });
    const save = vi.fn(async () => {});
    const stale = expect(conn.setMode("tailscale", save)).rejects.toMatchObject({ name: "AbortError" });
    await checking.promise;
    await write();
    conn.setNetworkType("wifi");
    reply.resolve();
    await stale;
    expect(save).not.toHaveBeenCalled();
    expect(conn.path()).toBe("lan");
    const switchPath = conn.setMode("tailscale", async (validate) => {
      validate();
      saving.resolve();
      await persisted.promise;
    });
    await saving.promise;
    const queued = write();
    await conn.client.listFiles("w1", "");
    expect(writes).toEqual(["lan"]);
    persisted.resolve();
    await Promise.all([switchPath, queued]);
    expect(writes).toEqual(["lan", "tailscale"]);
  });

  it("drains a write, retries a cancelled read once and does not repeat the winning proof", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES, "lan");
    const started = deferred<void>();
    const pending = deferred<Response>();
    const reading = deferred<void>();
    const paths: string[] = [];
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        paths.push(`proof-${route.kind}`);
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      if (init?.method === "POST") {
        paths.push(`write-${route.kind}`);
        started.resolve();
        return pending.promise;
      }
      paths.push(`read-${route.kind}`);
      if (route.kind === "lan") {
        reading.resolve();
        const signal = init!.signal!;
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    const write = conn.client.terminalResize("t1", { cols: 80, rows: 25 });
    await started.promise;
    const read = conn.client.listFiles("w1", "");
    await reading.promise;
    const switching = conn.setMode("tailscale");
    await vi.waitFor(() => expect(conn.observations().find((r) => r.kind === "tailscale")?.status).toBe("reachable"));
    expect(conn.path()).toBe("lan");
    pending.resolve(Response.json({ ok: true }));
    await Promise.all([write, switching, read]);
    expect(paths).toEqual(["proof-lan", "write-lan", "read-lan", "proof-tailscale", "read-tailscale"]);
    expect(conn.path()).toBe("tailscale");
  });

  it("moves both viewers off a metered preview, finishes a drag and ignores retired sockets", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES, "relay");
    const sockets: Socket[] = [];
    const inputs: number[] = [];
    const tickets: string[] = [];
    class Socket extends EventTarget {
      readyState = 1;
      readonly url: string;
      constructor(url: string) {
        super();
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send() {}
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      }
    }
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity")
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      if (url.pathname.endsWith("/stream-http"))
        return new Response(new ReadableStream(), { headers: { "x-ramulus-relay-lite": "1" } });
      if (url.pathname.endsWith("/screenshot")) return Response.json({ base64: "shot", mime: "image/jpeg" });
      if (url.pathname.endsWith("/stream-ticket")) {
        tickets.push(route.kind);
        return Response.json({
          ...(url.pathname.includes("/browser/") ? { id: "ticket", sessionId: "s" } : { ticket: "ticket" }),
          wsPath: url.pathname.replace("-ticket", ""),
          expiresAt: Date.now() + 30_000,
        });
      }
      if (typeof init?.body === "string") {
        const env = JSON.parse(init.body);
        if (env.type === "input") inputs.push(env.seq);
      }
      return Response.json([]);
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    const opts = { WebSocketImpl: Socket as unknown as typeof WebSocket, preferDirectFrames: true };
    const onClose = vi.fn();
    const onFrame = vi.fn();
    const computer = conn.client.computer.connectStream("s", { onFrame: vi.fn(), onClose }, opts);
    const browser = conn.client.browser!.connectStream!("s", { onFrame, onClose }, opts);
    cleanup.push(() => {
      browser.close();
      computer.close();
    });
    const pointer = (kind: "pointer_down" | "pointer_up", seq: number) =>
      computer.sendControl({
        type: "input",
        seq,
        leaseId: "l-1",
        preserveHostPointer: false,
        action: { kind, nx: 0.1, ny: 0.2, button: "left", geometryEpoch: 1 },
      });
    await vi.waitFor(() => expect(computer.relayLite).toBe(true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledOnce());
    await pointer("pointer_down", 1);
    await conn.setMode("lan");
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(computer.transport).toBe("relay_abr");
    await conn.setMode("tailscale");
    await pointer("pointer_up", 2);
    await vi.waitFor(() => expect(computer.transport).toBe("local_ws"));
    expect(computer.relayLite).toBe(false);
    expect(inputs).toEqual([1, 2]);
    expect(tickets).toEqual(["lan", "tailscale", "tailscale"]);
    expect(sockets.slice(1).every((socket) => socket.url.includes("remote.tailnet.ts.net"))).toBe(true);
    await conn.setMode("relay");
    await vi.waitFor(() => expect(computer.relayLite).toBe(true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
    sockets[0]!.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "frame", dataBase64: "stale" }) }),
    );
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    browser.close();
    computer.close();
    await conn.setMode("lan");
    expect(tickets).toHaveLength(3);
  });

  it("restores a verified LAN path on the first successful check when the current route fails", async () => {
    const unavailableLan = ROUTES[0];
    const availableLan = { kind: "lan", origin: "https://192.168.1.11:4317" } as const;
    const { binding, signProof } = await makeKeyAndBinding([unavailableLan, availableLan, ROUTES[1]]);
    const stalledSignals: AbortSignal[] = [];
    let resumed = false;
    const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      if (route.kind === "lan" && !resumed) throw new TypeError("LAN unavailable before resume");
      if (route.kind === "tailscale" && resumed) throw new TypeError("Tailscale connection lost");
      if (resumed && route.origin !== availableLan.origin) {
        const signal = init?.signal;
        if (!signal) throw new Error("expected a probe signal");
        stalledSignals.push(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.path()).toBe("tailscale");

    resumed = true;
    await conn.recheck(false, { resetCooldowns: true });
    expect(conn.activeDirectOrigin()).toBe(availableLan.origin);
    expect(stalledSignals.map((signal) => signal.aborted)).toEqual([true]);
    await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
  });

  it("revalidates an expired current proof even when a preferred path matches the previous instance", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[1]]);
    vi.useFakeTimers({ toFake: ["Date"] });
    const allowCurrentProof = deferred<void>();
    let resumed = false;
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      if (route.kind === "lan" && !resumed) throw new TypeError("LAN unavailable before resume");
      const restarted = resumed && route.kind === "tailscale";
      if (restarted) await allowCurrentProof.promise;
      return Response.json(
        await signProof(url.searchParams.get("nonce")!, {
          instanceId: restarted ? "inst-2" : "inst-1",
          sessionOk: true,
        }),
      );
    });
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.path()).toBe("tailscale");

    vi.setSystemTime(Date.now() + 60_000);
    resumed = true;
    const alternateReady = deferred<void>();
    const unsubscribe = conn.subscribe(() => {
      if (conn.observations().some((row) => row.kind === "lan" && row.status === "reachable")) {
        alternateReady.resolve();
      }
    });
    const check = conn.recheck(false, { resetCooldowns: true });
    await alternateReady.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(conn.path()).toBe("tailscale");
    unsubscribe();
    allowCurrentProof.resolve();
    await check;
    expect(conn.path()).toBeNull();
    await expect(conn.client.listFiles("w1", "")).rejects.toMatchObject({ code: "host_identity_conflict" });
  });

  it.each([
    { scenario: "both routes reach the restarted Host", relayInstance: "inst-2", force: false, switches: true },
    { scenario: "the routes reach different live instances", relayInstance: "inst-1", force: false, switches: false },
    { scenario: "the old route is unavailable", relayInstance: null, force: true, switches: true },
  ])("confirms the current instance before switching when $scenario", async ({ relayInstance, force, switches }) => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[2]]);
    vi.useFakeTimers({ toFake: ["Date"] });
    let lanAvailable = false;
    let relayInstanceId: string | null = "inst-1";
    let relayChecks = 0;
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/host/identity") return Response.json([]);
      if (route.kind === "relay") relayChecks++;
      const instanceId = route.kind === "lan" ? (lanAvailable ? "inst-2" : null) : relayInstanceId;
      if (!instanceId) throw new TypeError("route unavailable");
      return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { instanceId, sessionOk: true }));
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    expect(conn.path()).toBe("relay");

    lanAvailable = true;
    relayInstanceId = relayInstance;
    await conn.recheck(force, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
    expect(relayChecks).toBe(2);
    if (switches && !force) {
      expect(conn.path()).toBe("relay");
      vi.setSystemTime(Date.now() + 1500);
      await conn.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 });
    }
    if (switches) {
      expect(conn.path()).toBe("lan");
      await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
    } else {
      expect(conn.path()).toBeNull();
      await expect(conn.client.listFiles("w1", "")).rejects.toMatchObject({
        status: 409,
        code: "host_identity_conflict",
      });
    }
  });
});

describe("parseHostInviteInput, parseHostInvitation & encodeHostInvitationDeepLink", () => {
  const sampleInvitation: HostInvitation = {
    id: "inv_123",
    code: "C".repeat(43),
    hostId: "host_studio",
    dataEpoch: "epoch_1",
    publicKey: "pubKey_abc123",
    routes: ROUTES,
    expiresAt: Date.now() + 600_000,
  };

  it("parses direct tokens, deep links, query params, https /invite, JSON, and embedded messages", () => {
    const token = encodeHostInvitation(sampleInvitation);
    const payload = token.slice("ramulus-invite:".length);

    expect(encodeHostInvitationDeepLink(sampleInvitation)).toBe(`ramulus://invite#${payload}`);

    expect(parseHostInviteInput(`  ${token}  `)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "token",
    });

    expect(parseHostInviteInput(`ramulus://invite#${payload}`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "deeplink",
    });
    expect(parseHostInviteInput(`ramulus://invite#${encodeURIComponent(token)}`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "deeplink",
    });
    expect(parseHostInviteInput(`ramulus://invite?invite=${encodeURIComponent(payload)}`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "deeplink",
    });
    expect(parseHostInviteInput(`ramulus://invite?token=${encodeURIComponent(token)}`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "deeplink",
    });
    expect(parseHostInviteInput(`https://studio.local:4317/invite#${payload}`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "deeplink",
    });

    expect(parseHostInviteInput(JSON.stringify(sampleInvitation))).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "json",
    });

    expect(parseHostInviteInput(`WeChat message: connect with ${token} before it expires!`)).toEqual({
      kind: "invitation",
      invitation: sampleInvitation,
      source: "embedded",
    });

    expect(parseHostInvitation(`Hey use ${token} now`)).toEqual(sampleInvitation);
  });

  it("classifies browser pair links, bare URLs, empty strings, and invalid inputs accurately", () => {
    expect(parseHostInviteInput("https://studio.local:4317/pair#AbCdEf123456")).toEqual({
      kind: "browser_pair_link",
      code: "AbCdEf123456",
      url: "https://studio.local:4317/pair#AbCdEf123456",
    });
    expect(parseHostInviteInput("http://192.168.1.10:4317/pair#code-99")).toEqual({
      kind: "browser_pair_link",
      code: "code-99",
      url: "http://192.168.1.10:4317/pair#code-99",
    });
    expect(parseHostInviteInput("ramulus://pair#mobile-code")).toEqual({
      kind: "browser_pair_link",
      code: "mobile-code",
      url: "ramulus://pair#mobile-code",
    });
    expect(parseHostInviteInput("/pair#rel-code-42")).toEqual({
      kind: "browser_pair_link",
      code: "rel-code-42",
    });

    expect(parseHostInviteInput("https://studio.local:4317")).toEqual({
      kind: "bare_url",
      url: "https://studio.local:4317",
    });
    expect(parseHostInviteInput("http://192.168.1.10:4317/settings")).toEqual({
      kind: "bare_url",
      url: "http://192.168.1.10:4317/settings",
    });
    expect(parseHostInviteInput("wss://relay.example.invalid")).toEqual({
      kind: "bare_url",
      url: "wss://relay.example.invalid",
    });

    expect(parseHostInviteInput("   \n\t  ")).toEqual({ kind: "empty" });

    const invalid = parseHostInviteInput("not an invite at all");
    expect(invalid.kind).toBe("invalid");
    expect(() => parseHostInvitation("https://studio.local:4317/pair#AbCdEf123456")).toThrow("Invalid Host invitation");
    expect(() => parseHostInvitation("ramulus-invite:not-valid-base64!!!")).toThrow("Invalid Host invitation");
  });

  it("tracks cooldowns and observations per individual route so failing one LAN/Tailscale endpoint still fails over cleanly to sibling routes and Relay", async () => {
    const multiRoutes: HostRoute[] = [
      { kind: "lan", origin: "http://192.168.1.10:4317" },
      { kind: "lan", origin: "http://10.0.0.8:4317" },
      { kind: "tailscale", origin: "http://100.102.128.85:4317" },
      {
        kind: "relay",
        origin: "wss://relay.example.invalid",
        hostPublicKey: "K".repeat(43),
        accessToken: "R".repeat(43),
      },
    ];
    const { binding, signProof } = await makeKeyAndBinding(multiRoutes);
    const reachable = new Set<string>([
      "http://10.0.0.8:4317",
      "http://100.102.128.85:4317",
      "wss://relay.example.invalid",
    ]);
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.toString());
      if (!reachable.has(route.origin)) {
        throw new TypeError(`Route down: ${route.origin}`);
      }
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce") ?? "";
        return Response.json(await signProof(nonce, { sessionOk: true }));
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    conn.start();

    // First LAN IP is unreachable; sibling LAN IP must succeed without being poisoned by the first LAN's cooldown
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("lan");
    expect(conn.activeDirectOrigin()).toBe("http://10.0.0.8:4317");
    expect(conn.observations().find((o) => o.kind === "lan")?.status).toBe("reachable");

    // When the second LAN IP drops, failover moves cleanly to Tailscale CGNAT IPv4
    reachable.delete("http://10.0.0.8:4317");
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("tailscale");
    expect(conn.activeDirectOrigin()).toBe("http://100.102.128.85:4317");

    // When Tailscale drops too, failover moves seamlessly to Relay
    reachable.delete("http://100.102.128.85:4317");
    await conn.client.listFiles("w1", "");
    expect(conn.activeRouteKind()).toBe("relay");
    expect(conn.activeDirectOrigin()).toBeNull();
  });

  it("keeps public custom HTTPS routes prioritized and private LAN hotspot fallback reachable on cellular", async () => {
    const publicAndHotspotRoutes: HostRoute[] = [
      { kind: "lan", origin: "http://192.168.1.10:4317" },
      { kind: "lan", origin: "https://host.example.com" },
      { kind: "tailscale", origin: "http://100.102.128.85:4317" },
    ];
    const { binding, signProof } = await makeKeyAndBinding(publicAndHotspotRoutes);
    const reachable = new Set<string>(["https://host.example.com", "http://192.168.1.10:4317"]);
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (!reachable.has(route.origin)) throw new TypeError(`Route down: ${route.origin}`);
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { sessionOk: true }));
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    conn.setNetworkType?.("cellular");
    conn.start();

    // Tailscale is down on cellular; public custom HTTPS origin (tagged kind="lan") must NOT be filtered out!
    await conn.client.listFiles("w1", "");
    expect(conn.activeDirectOrigin()).toBe("https://host.example.com");

    // If custom HTTPS drops too while phone is sharing a 5G hotspot to the Mac, private LAN fallback still connects!
    reachable.delete("https://host.example.com");
    await conn.client.listFiles("w1", "");
    expect(conn.activeDirectOrigin()).toBe("http://192.168.1.10:4317");
  });

  it.each([ROUTES[0], ROUTES[1]])(
    "rescues a dropped $kind read once between heartbeats without replaying a write",
    async (primary) => {
      const { binding, signProof } = await makeKeyAndBinding([primary, ROUTES[2]]);
      const stream = new TransformStream<Uint8Array>();
      const opened = deferred<void>();
      let reads = 0;
      let writes = 0;
      const conn = createRemoteHostConnection(binding, (route) => async (input, init) => {
        const url = new URL(String(input));
        expect(route.kind).toBe(primary.kind);
        if (url.pathname === HostAccessRoutes.proof)
          return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
        if (url.pathname === Routes.events)
          return new Response(stream.readable, { headers: { "content-type": "text/event-stream" } });
        if (init?.method === "POST") writes++;
        else if (++reads === 2) return Response.json([]);
        throw new TypeError("fetch failed");
      });
      cleanup.push(() => conn.stop());
      const events = conn.client.observe(7, new AbortController().signal, () => opened.resolve());
      const event = events.next();
      await opened.promise;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 14_000);
      await expect(conn.client.listFiles("w1", "a")).resolves.toEqual([]);
      await expect(conn.client.listFiles("w1", "b")).rejects.toThrow();
      await expect(conn.client.terminalResize("t1", { cols: 80, rows: 24 })).rejects.toThrow();
      expect({ reads, writes, path: conn.path() }).toEqual({ reads: 3, writes: 1, path: primary.kind });
      const writer = stream.writable.getWriter();
      await writer.write(new TextEncoder().encode('event: host\ndata: {"type":"host.cursor","seq":8}\n\n'));
      await expect(event).resolves.toMatchObject({ value: { seq: 8 } });
      await events.return(undefined);
      writer.releaseLock();
    },
  );

  it("preserves an idle Relay stream across one resource failure but retires a sustained outage", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
    const opened = deferred<void>();
    const stream = new TransformStream<Uint8Array>();
    const conn = createRemoteHostConnection(binding, () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof)
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      if (url.pathname === Routes.events)
        return new Response(stream.readable, { headers: { "content-type": "text/event-stream" } });
      throw new TypeError("Failed to fetch");
    });
    cleanup.push(() => conn.stop());
    const caller = new AbortController();
    const events = conn.client.observe(7, caller.signal, () => opened.resolve());
    const event = events.next();
    await opened.promise;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 90_000);
    const write = () => conn.client.terminalResize("t1", { cols: 80, rows: 24 });
    for (let i = 0; i < 3; i++) await expect(write()).rejects.toThrow();
    expect(conn.path()).toBe("relay");
    vi.setSystemTime(Date.now() + 3_001);
    await expect(write()).rejects.toThrow();
    expect(conn.path()).toBeNull();
    caller.abort();
    await event;
    await events.return(undefined);
  });

  it("does not abort a healthy SSE stream during a burst of concurrent resource failures", async () => {
    const { binding, signProof } = await makeKeyAndBinding(ROUTES.slice(0, 2));
    const streamBody = new TransformStream<Uint8Array>();
    let listFailuresLeft = 10;
    let sseAborted = false;

    const fetchRoute: RouteFetch = (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { sessionOk: true }));
      }
      if (url.pathname === "/api/events") {
        init?.signal?.addEventListener("abort", () => {
          sseAborted = true;
        });
        return new Response(streamBody.readable, { headers: { "content-type": "text/event-stream" } });
      }
      if (route.kind === "lan" && listFailuresLeft > 0) {
        listFailuresLeft--;
        return new Response("upstream hiccup", { status: 503 });
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    conn.start();

    const opened = deferred<void>();
    const caller = new AbortController();
    const events = conn.client.observe(0, caller.signal, () => opened.resolve());
    const nextEvent = events.next();
    await opened.promise;
    expect(conn.path()).toBe("lan");

    await Promise.all(
      Array.from({ length: 10 }, (_, i) => expect(conn.client.listFiles("w1", String(i))).rejects.toThrow()),
    );
    expect(sseAborted).toBe(false);
    expect(conn.path()).toBe("lan");

    // Subsequent GET succeeds immediately on the same healthy route.
    await expect(conn.client.listFiles("w1", "")).resolves.toEqual([]);
    expect(sseAborted).toBe(false);

    const writer = streamBody.writable.getWriter();
    await writer.write(new TextEncoder().encode('event: host\ndata: {"type":"host.cursor","seq":2}\n\n'));
    await expect(nextEvent).resolves.toEqual({ done: false, value: { type: "host.cursor", seq: 2 } });
    await events.return(undefined);
    writer.releaseLock();
  });

  it("resolves bare LAN, .local, Tailscale, and public Host addresses safely and stops immediately on genuine Host 401/429 during short-code claim", async () => {
    expect(resolveCandidateHostOrigins("192.168.1.88")).toEqual([
      "http://192.168.1.88:4317",
      "https://192.168.1.88:8443",
      "https://192.168.1.88:4317",
    ]);
    expect(resolveCandidateHostOrigins("studio.local")).toEqual([
      "http://studio.local:4317",
      "https://studio.local:8443",
      "https://studio.local:4317",
    ]);
    expect(resolveCandidateHostOrigins("mac.tail1234.ts.net")).toEqual([
      "https://mac.tail1234.ts.net:8443",
      "https://mac.tail1234.ts.net",
    ]);
    expect(resolveCandidateHostOrigins("box.example.com")).toEqual(["https://box.example.com"]);
    // Plaintext public HTTP is strictly rejected
    expect(resolveCandidateHostOrigins("http://box.example.com:4317")).toEqual([]);

    const sampleInv: HostInvitation = {
      id: "inv-sc-1",
      code: "B".repeat(43),
      hostId: "host-sc",
      dataEpoch: "epoch-1",
      publicKey: "MCowBQYDK2VwAyEAaaaa1111bbbb2222cccc3333dddd4444eeee5555",
      routes: [{ kind: "tailscale", origin: "https://mac.tail1234.ts.net:8443" }],
      expiresAt: Date.now() + 600_000,
    };

    // Stops immediately on genuine Host 401 instead of probing fallback candidate ports
    const seenUrls: string[] = [];
    const rejectFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ error: { code: "invite_invalid", message: "Invalid code" } }), {
        status: 401,
        headers: { "content-type": "application/json", "x-ramulus-host-id": "host-sc" },
      });
    };
    await expect(claimHostInvitationByShortCode("mac.tail1234.ts.net", "K7M4-9P2X", rejectFetch)).rejects.toMatchObject(
      {
        status: 401,
        code: "invite_invalid",
      },
    );
    expect(seenUrls).toEqual(["https://mac.tail1234.ts.net:8443/api/host/invitations/claim"]);

    // Falls through unreachable first port to matching second origin
    let attempt = 0;
    const fallbackFetch: typeof fetch = async () => {
      attempt++;
      if (attempt === 1) throw new TypeError("connect ECONNREFUSED");
      return Response.json(sampleInv);
    };
    const claimed = await claimHostInvitationByShortCode("mac.tail1234.ts.net", "k7m49p2x", fallbackFetch);
    expect(claimed.matchedOrigin).toBe("https://mac.tail1234.ts.net");
    expect(claimed.invitation.hostId).toBe("host-sc");
  });

  it("falls back to pure-JS Ed25519 when WebCrypto SubtleCrypto rejects Ed25519 (Android AOSP WebView) or is absent", async () => {
    // Generate a real Host identity key via Node's native WebCrypto BEFORE mocking WebCrypto as broken.
    const nativeSubtle = globalThis.crypto.subtle;
    const hostKey = await nativeSubtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const hostPubB64u = b64u(new Uint8Array(await nativeSubtle.exportKey("spki", hostKey.publicKey)));
    const hostPriv = hostKey.privateKey;

    const invitation: HostInvitation = {
      id: "inv-android-fallback",
      code: "C".repeat(43),
      hostId: "host-android-fallback",
      dataEpoch: "epoch-fb",
      publicKey: hostPubB64u,
      routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }],
      expiresAt: Date.now() + 600_000,
    };

    const fetchRoute: RouteFetch = () => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce") ?? "";
        const proofBase = {
          hostId: invitation.hostId,
          dataEpoch: invitation.dataEpoch,
          instanceId: "inst-fb",
          publicKey: hostPubB64u,
          nonce,
        };
        const sig = new Uint8Array(await nativeSubtle.sign("Ed25519", hostPriv, hostProofPayload(proofBase, nonce)));
        return Response.json({ ...proofBase, signature: b64u(sig) });
      }
      if (url.pathname === "/api/host/invitations/preview") {
        return Response.json({
          id: invitation.id,
          hostId: invitation.hostId,
          name: "Fallback Test Host",
          expiresAt: invitation.expiresAt,
          scope: "full",
          workspaceIds: [],
          capabilities: ["read", "operate"],
          paths: ["lan"],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    };

    // Simulate Android AOSP WebView's exact NotSupportedError on SubtleCrypto Ed25519.
    const importSpy = vi
      .spyOn(nativeSubtle, "importKey")
      .mockRejectedValue(
        new DOMException(
          "Failed to execute 'importKey' on 'SubtleCrypto': Algorithm: Unrecognized name",
          "NotSupportedError",
        ),
      );
    const genSpy = vi
      .spyOn(nativeSubtle, "generateKey")
      .mockRejectedValue(
        new DOMException(
          "Failed to execute 'generateKey' on 'SubtleCrypto': Algorithm: Unrecognized name",
          "NotSupportedError",
        ),
      );

    try {
      const inspected = await inspectHostInvitation(invitation, fetchRoute);
      expect(inspected.preview.name).toBe("Fallback Test Host");
      expect(importSpy).toHaveBeenCalled();

      const redemption = await prepareDeviceRedemption(inspected, "Android 36 Emulator");
      expect(genSpy).toHaveBeenCalled();

      // Restore native WebCrypto and prove the Host's native WebCrypto verifies the fallback-generated device proof!
      importSpy.mockRestore();
      genSpy.mockRestore();
      const fromB64u = (v: string) => {
        const pad = v.length % 4 === 0 ? "" : "=".repeat(4 - (v.length % 4));
        return Uint8Array.from(atob(v.replaceAll("-", "+").replaceAll("_", "/") + pad), (c) => c.charCodeAt(0));
      };
      const devPubKey = await nativeSubtle.importKey("spki", fromB64u(redemption.devicePublicKey), "Ed25519", false, [
        "verify",
      ]);
      const verifiedByHost = await nativeSubtle.verify(
        "Ed25519",
        devPubKey,
        fromB64u(redemption.proof),
        deviceProofPayload(invitation.hostId, redemption),
      );
      expect(verifiedByHost).toBe(true);
    } finally {
      importSpy.mockRestore();
      genSpy.mockRestore();
    }
  });

  it("remembers the last-winning route per (hostId, networkType) and probes it immediately on reconnect without LAN grace delay", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    try {
      const lanRoute: HostRoute = { kind: "lan", origin: "http://192.168.1.88:4317" };
      const tsRoute: HostRoute = { kind: "tailscale", origin: "https://mac.tail123.ts.net" };
      const { binding, signProof } = await makeKeyAndBinding([lanRoute, tsRoute], "auto");

      // Session 1: LAN hangs forever (blackhole), Tailscale succeeds and is remembered in localStorage.
      const makeFetcher = (probeOrder: string[]): RouteFetch => {
        return (route) => async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/host/identity") {
            probeOrder.push(route.kind);
            if (route.kind === "lan") {
              return await new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
              });
            }
            const nonce = url.searchParams.get("nonce") ?? "";
            return Response.json(await signProof(nonce, { sessionOk: true }));
          }
          if (url.pathname === "/api/workspaces/w1/files") {
            return Response.json([]);
          }
          return Response.json({ ok: true });
        };
      };

      const order1: string[] = [];
      const conn1 = createRemoteHostConnection(binding, makeFetcher(order1));
      conn1.setNetworkType("wifi");
      await conn1.client.listFiles("w1", "");
      expect(conn1.activeRouteKind()).toBe("tailscale");
      conn1.stop();

      // Session 2 (fresh connection on same host + network): Tailscale is hinted, starts at index 0 (0ms stagger) and settles immediately!
      const order2: string[] = [];
      const t0 = Date.now();
      const conn2 = createRemoteHostConnection(binding, makeFetcher(order2));
      conn2.setNetworkType("wifi");
      await conn2.client.listFiles("w1", "");
      const elapsedMs = Date.now() - t0;
      expect(conn2.activeRouteKind()).toBe("tailscale");
      expect(order2[0]).toBe("tailscale");
      // Settled immediately without waiting for the 200ms tailscale stagger + 120ms LAN grace window.
      expect(elapsedMs).toBeLessThan(180);
      conn2.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses a fresh persisted Relay RTT hint to order same-rank Relay edges", async () => {
    const relayA: HostRoute = {
      kind: "relay",
      origin: "wss://relay-a.example.invalid",
      hostPublicKey: "A".repeat(43),
      accessToken: "R".repeat(43),
    };
    const relayB: HostRoute = {
      kind: "relay",
      origin: "wss://relay-b.example.invalid",
      hostPublicKey: "B".repeat(43),
      accessToken: "S".repeat(43),
    };
    const { binding, signProof } = await makeKeyAndBinding([relayA, relayB], "auto");
    const store = new Map<string, string>([
      [
        `ramulus.route.rtt.v1:${binding.hostId}:wifi`,
        JSON.stringify([
          { key: `relay\0${relayA.origin}`, rttMs: 180, at: Date.now() },
          { key: `relay\0${relayB.origin}`, rttMs: 24, at: Date.now() },
        ]),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    const probeOrder: string[] = [];
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        probeOrder.push(route.origin);
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      }
      return Response.json([]);
    };
    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    conn.setNetworkType("wifi");
    await conn.client.listFiles("w1", "");
    expect(probeOrder[0]).toBe(relayB.origin);
    conn.stop();
  });

  it.each(["wifi", "cellular", "hidden", "locked"] as const)(
    "backs off unsuccessful LAN discovery without extra Relay proofs (%s)",
    async (scenario) => {
      const { binding, signProof } = await makeKeyAndBinding(
        [ROUTES[0], ROUTES[2]],
        scenario === "locked" ? "relay" : "auto",
      );
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", page);
      vi.useFakeTimers();
      const calls: RouteKind[] = [];
      const conn = createRemoteHostConnection(binding, (route) => async (input) => {
        const url = new URL(String(input));
        calls.push(route.kind);
        if (route.kind === "lan") throw new TypeError("offline");
        return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
      });
      cleanup.push(() => conn.stop());
      conn.start();
      await conn.client.prepareRoute();
      expect(conn.path()).toBe("relay");
      if (scenario === "hidden") {
        page.visibilityState = "hidden";
        page.dispatchEvent(new Event("visibilitychange"));
      }
      if (scenario === "cellular") conn.setNetworkType("cellular");
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(110_000);
      expect(calls.filter((k) => k === "lan")).toHaveLength(scenario === "wifi" ? 4 : 0);
      if (scenario !== "cellular") expect(calls).not.toContain("relay");
      conn.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("checks a recently used LAN again within five seconds after the initial hold even without an interface event", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[1]]);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.useFakeTimers();
    let available = true;
    let lan = 0;
    const conn = createRemoteHostConnection(binding, (route) => async (input) => {
      const url = new URL(String(input));
      if (route.kind === "lan") {
        lan++;
        if (!available) throw new TypeError("LAN unreachable");
      }
      return Response.json(await signProof(url.searchParams.get("nonce")!, { sessionOk: true }));
    });
    cleanup.push(() => conn.stop());
    conn.setNetworkType("wifi");
    conn.start();
    await conn.client.prepareRoute();
    expect(conn.path()).toBe("lan");
    available = false;
    await conn.recheck(true);
    expect(conn.path()).toBe("tailscale");
    lan = 0;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(lan).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(lan).toBe(1);
    available = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(conn.observations().find((x) => x.kind === "lan")?.status).toBe("reachable"));
    expect(lan).toBe(2);
    await vi.advanceTimersByTimeAsync(350);
    await vi.waitFor(() => expect(conn.path()).toBe("lan"));
    expect(lan).toBe(3);
    conn.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rediscovers LAN independently of a healthy Relay latency refresh", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[0], ROUTES[2]]);
    let lanUp = false;
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    vi.useFakeTimers();

    const probes: Record<RouteKind, number> = { lan: 0, tailscale: 0, relay: 0 };
    const fetchRoute: RouteFetch = (route) => async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        probes[route.kind]++;
        if (route.kind === "lan" && !lanUp) throw new TypeError("LAN unavailable");
        if (route.kind === "lan") await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json(await signProof(url.searchParams.get("nonce") ?? "", { sessionOk: true }));
      }
      return Response.json([]);
    };

    const conn = createRemoteHostConnection(binding, fetchRoute);
    cleanup.push(() => conn.stop());
    conn.start();
    await conn.client.listFiles("w1", "");
    expect(conn.path()).toBe("relay");

    lanUp = true;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(probes.lan).toBe(1);
    await vi.advanceTimersByTimeAsync(101);
    await vi.waitFor(() => expect(probes.lan).toBe(2));
    // Confirmation starts after the asynchronous proof succeeds. Advancing
    // from request dispatch can consume its delay before the timer exists.
    await vi.waitFor(() => expect(conn.observations().find((row) => row.kind === "lan")?.status).toBe("reachable"));
    expect(conn.path()).toBe("relay");
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() => expect(conn.path()).toBe("lan"));

    expect(probes).toEqual({ lan: 3, tailscale: 0, relay: 1 });
  });
});

describe("regional Relay handoff", () => {
  async function fixture(mode: "auto" | "relay" = "auto", n = 2, supportsPing = true) {
    const edges = Array.from({ length: n }, (_, i) => ({ ...ROUTES[2], origin: `wss://region-${i}.example.invalid` }));
    const { binding, signProof } = await makeKeyAndBinding(edges, mode);
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const replies = [35, 150, 240];
    const measured = { ms: 35, app: 0 };
    const echo = vi.fn(async (index: number) => replies[index] ?? Infinity);
    const probes: number[] = [];
    const reads: number[] = [];
    const handoffs = vi.fn();
    const unavailable = new Set<number>();
    const instances = edges.map(() => "inst-1");
    const startWrite = deferred<void>();
    const finishWrite = deferred<Response>();
    const writes: number[] = [];
    const timings = new WeakMap<Response, number>();
    const conn = createRemoteHostConnection(
      binding,
      Object.assign(
        (route: HostRoute) => async (input: RequestInfo | URL, init?: RequestInit) => {
          const index = edges.indexOf(route);
          const url = new URL(String(input));
          if (url.pathname === HostAccessRoutes.proof) {
            probes.push(index);
            if (unavailable.has(index)) throw new TypeError("fetch failed");
            const result = Response.json({
              ...(await signProof(url.searchParams.get("nonce")!, {
                sessionOk: true,
                instanceId: instances[index] ?? "inst-1",
              })),
              relayCapabilities: { muxPing: supportsPing },
            });
            timings.set(result, replies[index] ?? 300);
            return result;
          }
          if (init?.method === "POST") {
            writes.push(index);
            startWrite.resolve();
            return finishWrite.promise;
          }
          reads.push(index);
          const data = Response.json([], { headers: { "server-timing": `app;dur=${measured.app}` } });
          timings.set(data, measured.ms);
          return data;
        },
        {
          relayResponseTime: (response: Response) => timings.get(response),
          relaySession: (route: HostRoute) => ({
            ping: () => echo(edges.indexOf(route)),
            idle: () => undefined,
            suspend: () => true,
          }),
        },
      ),
    );
    cleanup.push(() => conn.stop());
    conn.start();
    conn.subscribe((switching) => {
      if (switching) handoffs();
    });
    const read = async () => {
      await conn.client.listFiles("w1", String(reads.length));
      return reads.at(-1);
    };
    expect(await read()).toBe(0);
    probes.length = 0;
    replies.splice(0, 2, 170, 45);
    return {
      binding,
      conn,
      page,
      probes,
      replies,
      echo,
      measured,
      reads,
      read,
      handoffs,
      unavailable,
      instances,
      writes,
      startWrite,
      finishWrite,
    };
  }
  it("accelerates a foreground comparison after three slow reads and excludes Host processing", async () => {
    const { read, probes, handoffs, measured } = await fixture();
    measured.ms = 170;
    measured.app = 160;
    for (let i = 0; i < 4; i++) await read();
    expect(probes).toEqual([]);
    measured.app = 0;
    await read();
    await read();
    expect(probes).toEqual([]);
    await read();
    await vi.waitFor(() => expect(probes.slice().sort()).toEqual([0, 1]));
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce(), { timeout: 4000, interval: 200 });
    expect(await read()).toBe(1);
    for (let i = 0; i < 4; i++) await read();
    expect(probes).toHaveLength(4);
  });
  it("pairs two signed proofs and a Host echo before changing regions", async () => {
    const { conn, read, probes, handoffs, echo } = await fixture();
    await Promise.all([conn.recheck(false), conn.recheck(false)]);
    expect(await read()).toBe(0);
    expect(probes.slice().sort()).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(1499);
    expect(handoffs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledTimes(1));
    expect(await read()).toBe(1);
    expect(probes.slice().sort()).toEqual([0, 0, 1, 1]);
    expect(echo).toHaveBeenCalledTimes(2);
  });
  it("uses three paired proofs on a legacy Host without mux ping", async () => {
    const { conn, probes, echo, handoffs } = await fixture("auto", 2, false);
    await conn.recheck(false);
    await vi.advanceTimersByTimeAsync(1600);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce());
    expect(probes.slice().sort()).toEqual([0, 0, 0, 1, 1, 1]);
    expect(echo).not.toHaveBeenCalled();
  });
  it.each(["slow", "failure", "network"] as const)("keeps A if B fails the last measurement (%s)", async (reason) => {
    const { conn, read, echo, handoffs } = await fixture();
    const complete = deferred<number>();
    echo.mockImplementation(async (i) => {
      if (i === 0) return 160;
      const ms = await complete.promise;
      if (reason === "failure") throw new Error("No mux");
      return ms;
    });
    await conn.recheck(false);
    await vi.advanceTimersByTimeAsync(1600);
    await vi.waitFor(() => expect(echo).toHaveBeenCalledTimes(2));
    if (reason === "network") conn.setNetworkType("none");
    complete.resolve(reason === "slow" ? 150 : 20);
    await vi.advanceTimersByTimeAsync(1);
    expect(await read()).toBe(0);
    expect(handoffs).not.toHaveBeenCalled();
  });
  it("holds the new healthy Relay for 30 seconds but still permits a later switch", async () => {
    const { conn, read, replies, handoffs } = await fixture();
    await conn.recheck(false);
    await vi.advanceTimersByTimeAsync(1700);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce());
    replies.splice(0, 2, 15, 200);
    await conn.recheck(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await read()).toBe(1);
    await vi.advanceTimersByTimeAsync(28000);
    await conn.recheck(true);
    await vi.advanceTimersByTimeAsync(1700);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledTimes(2));
    expect(await read()).toBe(0);
  });
  it.each(["noise", "partial", "unreachable", "hidden", "roam", "pinned", "stop"] as const)(
    "keeps the incumbent on %s",
    async (scenario) => {
      const { conn, page, read, replies, unavailable, handoffs } = await fixture(
        scenario === "pinned" ? "relay" : "auto",
      );
      if (scenario === "noise") replies.splice(0, 2, 34, 15);
      if (scenario === "partial") replies.splice(0, 2, 150, 120);
      await conn.recheck(false);
      if (scenario === "unreachable") unavailable.add(1);
      if (scenario === "hidden") page.visibilityState = "hidden";
      if (scenario === "roam") conn.setNetworkType("none");
      if (scenario === "stop") conn.stop();
      await vi.advanceTimersByTimeAsync(1800);
      expect(handoffs).not.toHaveBeenCalled();
      if (scenario !== "stop") expect(await read()).toBe(0);
    },
  );
  it("rejects a one-off advantage and changes to the fastest confirmed Relay on manual recheck", async () => {
    const { conn, read, replies, handoffs } = await fixture("auto", 3);
    await conn.recheck(true);
    replies[1] = 151;
    await vi.advanceTimersByTimeAsync(1600);
    await conn.recheck(true);
    expect(await read()).toBe(0);
    replies[1] = 70;
    replies[2] = 30;
    await conn.recheck(true);
    await vi.advanceTimersByTimeAsync(1600);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce());
    expect(await read()).toBe(2);
  });
  it("waits for the write on A without replay before moving new requests to B", async () => {
    const { conn, read, startWrite, finishWrite, writes, handoffs } = await fixture();
    await conn.recheck(false);
    const writing = conn.client.terminalResize("t1", { cols: 80, rows: 24 });
    await startWrite.promise;
    await vi.advanceTimersByTimeAsync(2000);
    expect(handoffs).not.toHaveBeenCalled();
    finishWrite.resolve(Response.json({ ok: true }));
    await writing;
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce());
    expect(await read()).toBe(1);
    expect(writes).toEqual([0]);
  });
  it("compares one region on a scheduled foreground refresh without a manual check", async () => {
    const { probes, read, handoffs } = await fixture("auto", 3);
    await vi.advanceTimersByTimeAsync(180000);
    await vi.waitFor(() => expect(probes).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(1700);
    await vi.waitFor(() => expect(handoffs).toHaveBeenCalledOnce(), { timeout: 4000, interval: 200 });
    expect(await read()).toBe(1);
    expect(probes).not.toContain(2);
  });
  it("keeps per-region hint age independent even on frequent samples from A", async () => {
    const { binding, signProof } = await makeKeyAndBinding([ROUTES[2]]);
    const key = `ramulus.route.rtt.v1:${binding.hostId}:unknown`;
    const oldAt = Date.now() - 5000;
    const other = "relay\0wss://old.example.invalid";
    const storage = new Map([[key, JSON.stringify([{ key: other, rttMs: 11, at: oldAt }])]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k),
      setItem: (k: string, v: string) => storage.set(k, v),
    });
    const conn = createRemoteHostConnection(
      binding,
      Object.assign(
        () => async (input: RequestInfo | URL) => {
          const u = new URL(String(input));
          return Response.json(
            u.pathname === HostAccessRoutes.proof
              ? await signProof(u.searchParams.get("nonce")!, { sessionOk: true })
              : [],
          );
        },
        { relayResponseTime: () => 120 },
      ),
    );
    cleanup.push(() => conn.stop());
    await conn.client.listFiles("w1", "");
    const entries = JSON.parse(storage.get(key) ?? "[]");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ key: other, at: oldAt });
  });
  it("discards the piggyback response of a losing remembered region", async () => {
    const first = { ...ROUTES[2], origin: "wss://remembered.example.invalid" };
    const other = { ...ROUTES[2], origin: "wss://winner.example.invalid" };
    const { binding, signProof } = await makeKeyAndBinding([first, other]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key.startsWith("ramulus.route.hint.")
          ? JSON.stringify({ key: `relay\0${first.origin}`, at: Date.now() })
          : null,
      setItem: vi.fn(),
    });
    const calls: string[] = [];
    const competing = deferred<void>();
    const offered = deferred<void>();
    vi.spyOn(transport, "getRelayResponseTime").mockImplementation((res) => Number(res.headers.get("x-test-ms")));
    vi.spyOn(transport, "createRelayFetch").mockImplementation(({ relayUrl }) => async (input, init) => {
      const url = new URL(String(input));
      const remembered = relayUrl === first.origin;
      calls.push((remembered ? "A" : "B") + url.pathname);
      if (url.pathname === Routes.snapshot)
        return Response.json({ error: { code: "winner", message: "winner" } }, { status: 403 });
      if (remembered) await competing.promise;
      else {
        competing.resolve();
        await offered.promise;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const proof = await signProof(url.searchParams.get("nonce")!, { sessionOk: true });
      if (!remembered) return Response.json(proof, { headers: { "x-test-ms": "18" } });
      expect(new Headers(init?.headers).get(RELAY_INITIAL_READ)).toBe(Routes.snapshot);
      offered.resolve();
      return Response.json(
        { error: { code: "loser", message: "loser" } },
        {
          status: 409,
          headers: { "x-test-ms": "200", [RELAY_INITIAL_PROOF]: b64u(new TextEncoder().encode(JSON.stringify(proof))) },
        },
      );
    });
    const conn = createRemoteHostConnection(binding, defaultRouteFetch);
    cleanup.push(() => conn.stop());
    await expect(conn.client.snapshot()).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual(["A/api/host/identity", "B/api/host/identity", "B/api/snapshot"]);
  });
  it("does not move a live grant to a different Host instance", async () => {
    const { conn, instances, read } = await fixture();
    instances[1] = "inst-2";
    await conn.recheck(false);
    await expect(read()).rejects.toMatchObject({ code: "host_identity_conflict" });
  });
});
