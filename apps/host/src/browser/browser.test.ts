import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_STREAM_TYPE,
  type BrowserActInput,
  type BrowserConsoleEntry,
  BrowserFrameReader,
  type BrowserNetworkEntry,
  BrowserRoutes,
  type BrowserSession,
  type BrowserWaitInput,
  buildBrowserActScript,
  buildBrowserSettleScript,
  buildBrowserSnapshotScript,
  buildBrowserWaitCheckScript,
  Command,
  deviceProofPayload,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { z } from "zod";
import { executeCommand } from "../application/commands.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import {
  type BrowserDriver,
  type BrowserDriverActResult,
  type BrowserDriverNavResult,
  type BrowserDriverSnapshotRaw,
  type BrowserScreencastFrame,
  DESKTOP_BROWSER_BRIDGE_FILE,
  DesktopBrowserBridgeDriver,
} from "./driver.ts";

class StubBrowserDriver implements BrowserDriver {
  readonly kind: "desktop_bridge" | "headless_cdp";
  available = true;
  sessions = new Map<string, { url: string; title: string }>();
  consoleBySession = new Map<string, BrowserConsoleEntry[]>();
  networkBySession = new Map<string, BrowserNetworkEntry[]>();
  closedIds: string[] = [];
  actCalls: Array<{ sessionId: string; input: Partial<BrowserActInput> }> = [];
  subscribeScreencast?: NonNullable<BrowserDriver["subscribeScreencast"]>;

  constructor(kind: "desktop_bridge" | "headless_cdp" = "desktop_bridge") {
    this.kind = kind;
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async ensureSession(
    sessionId: string,
    options: { profileId: string; url?: string },
  ): Promise<BrowserDriverNavResult> {
    const existing = this.sessions.get(sessionId) ?? { url: options.url ?? "", title: "Stub Page" };
    if (options.url) existing.url = options.url;
    this.sessions.set(sessionId, existing);
    return {
      url: existing.url,
      title: existing.title,
      canGoBack: false,
      canGoForward: false,
      loading: false,
    };
  }

  async navigate(sessionId: string, url: string): Promise<BrowserDriverNavResult> {
    const entry = { url, title: `Loaded ${url}` };
    this.sessions.set(sessionId, entry);
    return { ...entry, canGoBack: true, canGoForward: false, loading: false };
  }

  async back(sessionId: string): Promise<BrowserDriverNavResult> {
    const cur = this.sessions.get(sessionId) ?? { url: "http://localhost:3000/", title: "Back" };
    return { ...cur, canGoBack: false, canGoForward: true, loading: false };
  }

  async forward(sessionId: string): Promise<BrowserDriverNavResult> {
    const cur = this.sessions.get(sessionId) ?? { url: "http://localhost:3000/", title: "Forward" };
    return { ...cur, canGoBack: true, canGoForward: false, loading: false };
  }

  async reload(sessionId: string): Promise<BrowserDriverNavResult> {
    const cur = this.sessions.get(sessionId) ?? { url: "http://localhost:3000/", title: "Reload" };
    return { ...cur, canGoBack: false, canGoForward: false, loading: false };
  }

  async snapshot(sessionId: string): Promise<BrowserDriverSnapshotRaw> {
    const cur = this.sessions.get(sessionId) ?? { url: "http://localhost:3000/", title: "Stub Page" };
    return {
      url: cur.url,
      title: cur.title,
      viewport: { width: 1280, height: 800 },
      textExcerpt: "Hello Ramulus Browser",
      nodes: [
        {
          ref: "@e1",
          role: "button",
          tag: "button",
          name: "Submit",
          selector: "#submit",
          bounds: { x: 10, y: 20, width: 100, height: 32 },
          disabled: false,
          sensitive: false,
        },
        {
          ref: "@e2",
          role: "textbox",
          tag: "input",
          name: "Password",
          type: "password",
          selector: "input[type=password]",
          bounds: { x: 10, y: 60, width: 200, height: 32 },
          disabled: false,
          sensitive: true,
        },
      ],
    };
  }

  async act(
    sessionId: string,
    input: Pick<BrowserActInput, "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY">,
  ): Promise<BrowserDriverActResult> {
    this.actCalls.push({ sessionId, input });
    if (input.ref === "@e2") {
      return {
        ok: false,
        code: "password_field_blocked",
        message: "Password input requires human handoff",
        url: this.sessions.get(sessionId)?.url ?? "",
        title: this.sessions.get(sessionId)?.title ?? "",
      };
    }
    return {
      ok: true,
      cursor: { nx: 0.25, ny: 0.75 },
      url: this.sessions.get(sessionId)?.url ?? "",
      title: this.sessions.get(sessionId)?.title ?? "",
    };
  }

  async evaluate(_sessionId: string, expression: string): Promise<{ ok: boolean; value: unknown; type: string }> {
    return { ok: true, value: `eval:${expression}`, type: "string" };
  }

  async consoleLogs(sessionId: string): Promise<BrowserConsoleEntry[]> {
    return this.consoleBySession.get(sessionId) ?? [];
  }

  async networkLogs(sessionId: string): Promise<BrowserNetworkEntry[]> {
    return this.networkBySession.get(sessionId) ?? [];
  }

  async setViewport(): Promise<void> {}

  async screenshot(): Promise<{ mime: "image/jpeg" | "image/png"; base64: string }> {
    return { mime: "image/png", base64: "iVBORw0KGgo=" };
  }

  async waitFor(
    sessionId: string,
    _input: BrowserWaitInput,
  ): Promise<{ matched: boolean; url: string; title: string }> {
    const cur = this.sessions.get(sessionId) ?? { url: "", title: "" };
    return { matched: true, url: cur.url, title: cur.title };
  }

  hasLiveSession?: (sessionId: string) => boolean;
  reconcileOffscreen?: (activeSessionIds: readonly string[], signal?: AbortSignal) => Promise<void>;

  async closeSession(sessionId: string): Promise<void> {
    this.closedIds.push(sessionId);
    this.sessions.delete(sessionId);
  }

  async shutdown(): Promise<void> {}
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

describe("BrowserCoordinator & Runtime Session Lifecycle", () => {
  async function bootHost(driver: StubBrowserDriver, headlessDriver: StubBrowserDriver = driver, enableRelay = false) {
    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-test-"));
    const home = join(root, "home");
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        hostName: "Browser Test Host",
        webDist: null,
      },
      {
        adapters: [],
        probeOnStart: false,
        nativeUsage: { enabled: false },
        browserDrivers: { desktopBridge: driver, headlessDriver },
        ...(enableRelay
          ? {
              routes: [
                {
                  kind: "relay" as const,
                  origin: "wss://relay.invalid",
                  hostPublicKey: randomBytes(32).toString("base64url"),
                  accessToken: randomBytes(32).toString("base64url"),
                },
              ],
            }
          : {}),
      },
    );
    const app = createApp(host);
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const send = (input: z.input<typeof Command>) => executeCommand(host, Command.parse(input));
    const added = await send({
      type: "workspace.add",
      commandId: "browser-ws-add-1",
      path: wsDir,
      name: "demo-ws",
      projectId: null,
    });
    expect(added.status).toBe("accepted");
    const workspaceId = added.result!.workspaceId!;
    const appFetch = (path: string, init: RequestInit = {}) =>
      Promise.resolve(
        app.fetch(new Request(`http://127.0.0.1:4317${path}`, init), {
          incoming: { socket: { remoteAddress: "127.0.0.1" } },
        }),
      );
    return { root, home, wsDir, host, appFetch, send, workspaceId };
  }

  it("protects binary Relay streams, drops superseded captures, and stops on device revocation", async () => {
    const driver = new StubBrowserDriver("headless_cdp");
    const { host, workspaceId } = await bootHost(driver, driver, true);
    const app = createApp(host, { relay: true });
    const session = await host.browser.openSession(
      { workspaceId, url: "https://example.invalid" },
      { kind: "local-operator", actorId: "operator" },
    );
    const route = BrowserRoutes.streamHttp(session.id);
    expect((await app.request(route)).status).toBe(401);
    const invite = host.devices.issue({
      scope: "selected_workspaces",
      workspaceIds: [workspaceId],
      capabilities: ["read"],
      relay: true,
    });
    if (!invite) throw Error("Missing test invitation");
    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw Error("Missing keypair");
    const input = {
      id: invite.id,
      code: invite.code,
      name: "Viewer",
      deviceToken: randomBytes(32).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    };
    const proof = Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
    ).toString("base64url");
    const grant = host.devices.redeem({ ...input, proof }, false);
    if (!grant) throw Error("Expected grant");
    const headers = {
      authorization: `Ramulus-Device ${input.deviceToken}`,
      "x-ramulus-host": invite.hostId,
      "x-ramulus-epoch": invite.dataEpoch,
    };
    const metered = vi.spyOn(host.remoteAccess, "isFreeRelayTier").mockReturnValue(false);
    expect((await app.request(route, { headers })).status).toBe(204);
    let send!: (frame: BrowserScreencastFrame) => boolean | undefined;
    const unsubscribe = vi.fn();
    driver.subscribeScreencast = vi.fn(async (_id, _opts, push) => {
      send = push;
      return unsubscribe;
    });
    metered.mockReturnValue(true);
    expect((await app.request(route, { headers })).status).toBe(204);
    expect(driver.subscribeScreencast).not.toHaveBeenCalled();
    metered.mockReturnValue(false);
    const res = await app.request(route, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(BROWSER_STREAM_TYPE);
    expect(res.headers.get("x-ramulus-stream")).toBe("1");
    const reader = res.body!.getReader();
    const frame = (n: number) =>
      send({
        dataBase64: Buffer.from([n]).toString("base64"),
        width: 390,
        height: 844,
        mime: "image/jpeg",
        timestamp: n,
      });
    const received = vi.fn();
    const decoder = new BrowserFrameReader();
    const first = reader.read();
    frame(1);
    decoder.push((await first).value!, received);
    frame(2);
    frame(3);
    decoder.push((await reader.read()).value!, received);
    expect(received.mock.calls).toEqual([
      [new Uint8Array([1]), 390, 844],
      [new Uint8Array([3]), 390, 844],
    ]);
    const ticket = host.browser.issueStreamTicket(session.id, {
      kind: "device",
      deviceGrant: grant,
      actorId: grant.id,
    });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => host.browser.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const socket = new WebSocket(
      `ws://127.0.0.1:${(server.address() as AddressInfo).port}${ticket.wsPath}?ticket=${ticket.id}`,
    );
    cleanups.push(() => {
      socket.terminate();
      server.close();
    });
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    await vi.waitFor(() => expect(driver.subscribeScreencast).toHaveBeenCalledTimes(2));
    host.devices.revoke(grant.id);
    expect(await closed).toBe(1001);
    expect((await reader.read()).done).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("keeps login handoff on the original page and rejects retired backend requests before session creation", async () => {
    const driver = new StubBrowserDriver();
    const { host, appFetch } = await bootHost(driver);
    const operator = { kind: "local-operator" as const, actorId: "operator" };
    const session = await host.browser.openSession({ url: "https://example.test/login" }, operator);
    const handoff = host.browser.requestHandoff(session.id, { kind: "login", reason: "Sign in" }, operator);
    const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
    const open = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ backend: "virtual_display_cdp", url: session.url }),
    });
    expect(open.status).toBe(400);
    expect(
      Command.safeParse({ type: "browser.session.open", commandId: "old-browser", backend: "virtual_display_cdp" })
        .success,
    ).toBe(false);
    const escalation = await appFetch(`/api/browser/sessions/${session.id}/escalate`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(escalation.status).toBe(404);
    expect(host.repo.browserSessions()).toHaveLength(1);
    expect(host.repo.computerSessions()).toHaveLength(0);
    const current = host.browser.syncRendererState(session.id, { title: "Signing in" }, operator);
    expect(current).toMatchObject({ url: session.url, state: "handoff_waiting", backend: session.backend, handoff });
    expect(host.browser.resumeHandoff(session.id, { handoffId: handoff.handoffId }, operator).state).toBe("ready");
    host.repo.db
      .prepare("UPDATE runtime_browser_sessions SET data = ? WHERE id = ?")
      .run(JSON.stringify({ ...session, backend: "virtual_display_cdp", computerSessionId: "old" }), session.id);
    expect(host.repo.browserSession(session.id)).toBeNull();
    expect(host.repo.browserSessions()).toHaveLength(0);
  });

  it("manages session lifecycle, snapshot diffs, password auto-handoff, human preemption, and ownership fences", async () => {
    const driver = new StubBrowserDriver();
    const { host, appFetch, workspaceId } = await bootHost(driver);
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };

    // 1. Operator opens a named user browser session
    const userOpenRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        workspaceId,
        url: "http://localhost:5173/",
        name: "preview",
        customTitle: "App Preview",
      }),
    });
    expect(userOpenRes.status).toBe(201);
    const userSess = (await userOpenRes.json()) as BrowserSession;
    expect(userSess.ownerKind).toBe("user");
    expect(userSess.url).toBe("http://localhost:5173/");
    expect(host.snapshot().browserSessions?.some((s) => s.id === userSess.id)).toBe(true);

    // 2. Create a worker agent & issue token
    const now = Date.now();
    const workerAgent = {
      id: "a-worker",
      workspaceId,
      executor: "ramulus" as const,
      model: null,
      effort: null,
      permissionMode: "auto" as const,
      state: "running" as const,
      title: "Worker",
      titleSource: "user" as const,
      unread: false,
      pinned: false,
      archived: false,
      archivedAt: null,
      attention: null,
      parentId: null,
      forkOf: null,
      nativeRef: null,
      createdAt: now,
      updatedAt: now,
    };
    host.repo.write(() => host.repo.saveAgent(workerAgent));
    const workerToken = host.agentAccess.issueSessionToken(workerAgent.id)!;
    const workerHeaders = { Authorization: `Ramulus-Agent ${workerToken}`, "Content-Type": "application/json" };

    // Worker can list & snapshot the user session, and gets incremental diff on second snapshot
    const snap1Res = await appFetch(`/api/browser/sessions/${userSess.id}/snapshot`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({}),
    });
    expect(snap1Res.status).toBe(200);
    const snap1 = (await snap1Res.json()) as {
      revision: number;
      diff?: { since: number; added: unknown[]; changed: unknown[]; removedRefs: string[] };
      nodes: unknown[];
    };
    expect(snap1.revision).toBe(1);
    expect(snap1.diff).toBeUndefined();
    expect(snap1.nodes).toHaveLength(2);

    const snap2Res = await appFetch(`/api/browser/sessions/${userSess.id}/snapshot`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({ since: snap1.revision }),
    });
    expect(snap2Res.status).toBe(200);
    const snap2 = (await snap2Res.json()) as {
      revision: number;
      diff?: { since: number; added: unknown[]; changed: unknown[]; removedRefs: string[] };
      nodes: unknown[];
    };
    expect(snap2.diff).toEqual({ since: 1, added: [], changed: [], removedRefs: [] });
    expect(snap2.nodes).toHaveLength(0);

    // Worker CANNOT close user-owned browser session (403 not_owner)
    const closeDenied = await appFetch(`/api/browser/sessions/${userSess.id}`, {
      method: "DELETE",
      headers: workerHeaders,
    });
    expect(closeDenied.status).toBe(403);

    // Worker opens its own task browser session & acts on password field -> auto-handoff!
    const agentOpenRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({ workspaceId, url: "http://localhost:5173/login", name: "login-check" }),
    });
    expect(agentOpenRes.status).toBe(201);
    const agentSess = (await agentOpenRes.json()) as BrowserSession;
    expect(agentSess.ownerKind).toBe("agent");
    expect(agentSess.agentId).toBe(workerAgent.id);
    expect(agentSess.lifecycle).toBe("task");

    const poses: unknown[] = [];
    const stop = host.browser.subscribeCursor((event, scope) => {
      expect(scope).toBe(workspaceId);
      poses.push(event);
    });
    const fill = await appFetch(`/api/browser/sessions/${agentSess.id}/act`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({ op: "fill", ref: "@e1", value: "private" }),
    });
    expect(fill.status).toBe(200);
    expect(poses).toEqual([
      {
        type: "browser.cursor",
        sessionId: agentSess.id,
        action: "type",
        label: "Worker",
        leaseId: host.repo.browserSession(agentSess.id)?.controller.leaseId,
        nx: 0.25,
        ny: 0.75,
      },
    ]);
    await host.browser.act(userSess.id, { op: "click", ref: "@e1" }, { kind: "local-operator", actorId: "operator" });
    expect(poses).toHaveLength(1);
    const batch = await appFetch(`/api/browser/sessions/${agentSess.id}/batch`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({
        steps: [
          { kind: "navigate", url: "http://localhost:5173/next" },
          { kind: "act", op: "click", ref: "@e1" },
        ],
      }),
    });
    expect(batch.status).toBe(200);
    expect(poses[1]).toMatchObject({ action: "click", label: "Worker" });
    const passActRes = await appFetch(`/api/browser/sessions/${agentSess.id}/act`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({ op: "fill", ref: "@e2", value: "secret" }),
    });
    expect(passActRes.status).toBe(403);
    expect(poses).toHaveLength(2);
    stop();
    expect(host.repo.browserSession(agentSess.id)?.state).toBe("handoff_waiting");
    await host.browser.navigate(agentSess.id, "http://localhost:5173/continue", {
      kind: "local-operator",
      actorId: "operator",
    });
    expect(host.repo.browserSession(agentSess.id)?.state).toBe("handoff_waiting");
    const leaseDenied = await appFetch(`/api/browser/sessions/${agentSess.id}/lease`, {
      method: "POST",
      headers: workerHeaders,
    });
    expect(leaseDenied.status).toBe(403);
    // Agent CANNOT resume its own handoff (human-only redline -> 403)
    const resumeDenied = await appFetch(`/api/browser/sessions/${agentSess.id}/handoff/resume`, {
      method: "POST",
      headers: workerHeaders,
      body: JSON.stringify({}),
    });
    expect(resumeDenied.status).toBe(403);

    // Human operator resumes handoff -> session returns to ready
    const resumeOk = await appFetch(`/api/browser/sessions/${agentSess.id}/handoff/resume`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ note: "Logged in" }),
    });
    expect(resumeOk.status).toBe(200);
    expect(host.repo.browserSession(agentSess.id)?.state).toBe("ready");

    // Check /api/context includes runtimeSurfaces for the worker
    const ctxRes = await appFetch("/api/context", { headers: workerHeaders });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as {
      runtimeSurfaces?: { browsers: Array<{ id: string }> };
    };
    expect(ctxJson.runtimeSurfaces?.browsers.map((b) => b.id)).toContain(userSess.id);
    expect(ctxJson.runtimeSurfaces?.browsers.map((b) => b.id)).toContain(agentSess.id);

    // Readonly agent can observe (GET/snapshot) but is denied act/open (403)
    const roAgent = { ...workerAgent, id: "a-readonly", title: "RO", permissionMode: "read-only" as const };
    host.repo.write(() => host.repo.saveAgent(roAgent));
    const roToken = host.agentAccess.issueSessionToken(roAgent.id)!;
    const roHeaders = { Authorization: `Ramulus-Agent ${roToken}`, "Content-Type": "application/json" };

    expect((await appFetch("/api/browser/sessions", { headers: roHeaders })).status).toBe(200);
    expect(
      (
        await appFetch(`/api/browser/sessions/${userSess.id}/snapshot`, {
          method: "POST",
          headers: roHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await appFetch(`/api/browser/sessions/${userSess.id}/act`, {
          method: "POST",
          headers: roHeaders,
          body: JSON.stringify({ op: "click", ref: "@e1" }),
        })
      ).status,
    ).toBe(403);

    // Startup recovery prunes orphaned task sessions and hibernates user URL sessions
    const rec = host.browser.recover({ activeAgentIds: new Set() });
    expect(rec.pruned).toBeGreaterThanOrEqual(1);
    expect(host.repo.browserSession(agentSess.id)).toBeNull();
    expect(host.repo.browserSession(userSess.id)?.state).toBe("hibernated");
  });

  it("DesktopBrowserBridgeDriver fails over from a stale env port to a live marker and follows marker rotation", async () => {
    const startMockBridge = async (expectedToken: string, tag: string) => {
      const server = createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, tag }));
          return;
        }
        if (req.url === "/session/ensure") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ url: `https://${tag}.example.com/`, title: tag }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
      cleanups.push(close);
      return { url: `http://127.0.0.1:${port}`, close };
    };

    const root = mkdtempSync(join(tmpdir(), "ramulus-bridge-failover-"));
    const desktopDir = join(root, "desktop");
    const hostDir = join(root, "host");
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(hostDir, { recursive: true });
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // Reserve and immediately close a dead port to simulate a stale Desktop env var after Desktop restart.
    const dead = await startMockBridge("dead-tok", "dead");
    await dead.close();

    const live1 = await startMockBridge("tok-1", "bridge-one");
    const markerPath = join(desktopDir, DESKTOP_BROWSER_BRIDGE_FILE);
    writeFileSync(
      markerPath,
      JSON.stringify({ pid: process.pid, url: live1.url, token: "tok-1", updatedAt: Date.now() }),
    );

    const driver = new DesktopBrowserBridgeDriver({
      dataDir: hostDir,
      env: {
        RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: dead.url,
        RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "dead-tok",
      },
    });

    // Stale env port fails over cleanly to the live marker bridge.
    expect(await driver.isAvailable()).toBe(true);
    const nav1 = await driver.ensureSession("br-1", { profileId: "default", url: "https://example.com" });
    expect(nav1.title).toBe("bridge-one");

    // Simulate a second Desktop restart rotating the marker to a new live bridge while old bridge dies.
    await live1.close();
    const live2 = await startMockBridge("tok-2", "bridge-two");
    writeFileSync(
      markerPath,
      JSON.stringify({ pid: process.pid, url: live2.url, token: "tok-2", updatedAt: Date.now() }),
    );

    expect(await driver.isAvailable()).toBe(true);
    const nav2 = await driver.ensureSession("br-2", { profileId: "default", url: "https://example.com" });
    expect(nav2.title).toBe("bridge-two");
  });

  it("maps invalid CSS/Playwright selectors to HTTP 400 invalid_selector and supports settleMs on viewport/screenshot", async () => {
    const evalScripts: string[] = [];
    const driver = new StubBrowserDriver();
    driver.act = async () => ({
      ok: false,
      code: "invalid_selector",
      message: "Invalid CSS selector \"button:has-text('Skip')\": Playwright pseudo-selectors are not valid CSS.",
    });
    driver.snapshot = async () => ({
      url: "http://127.0.0.1:5173/",
      title: "Ramulus",
      viewport: { width: 1280, height: 800 },
      nodes: [],
      errorCode: "invalid_selector",
      errorMessage: 'Invalid CSS selector "div >> button": Playwright pseudo-selectors are not valid CSS.',
    });
    driver.waitFor = async () => ({
      matched: false,
      url: "http://127.0.0.1:5173/",
      title: "Ramulus",
      errorCode: "invalid_selector",
      errorMessage: "Invalid CSS selector \"button:text('Go')\": Playwright pseudo-selectors are not valid CSS.",
    });
    driver.evaluate = async (_sid, expr) => {
      evalScripts.push(expr);
      return { ok: true, value: { settled: true, elapsedMs: 12 }, type: "object" };
    };

    const { host, appFetch } = await bootHost(driver);
    const headers = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
    const openRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "http://127.0.0.1:5173/", name: "sel-test" }),
    });
    expect(openRes.status).toBe(201);
    const session = (await openRes.json()) as BrowserSession;

    // Invalid selectors return HTTP 400 with `invalid_selector` code instead of 500 internal error.
    const actRes = await appFetch(`/api/browser/sessions/${session.id}/act`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "click", selector: "button:has-text('Skip')" }),
    });
    expect(actRes.status).toBe(400);
    expect((await actRes.json()) as { error?: { code?: string } }).toMatchObject({
      error: { code: "invalid_selector" },
    });

    const snapRes = await appFetch(`/api/browser/sessions/${session.id}/snapshot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ selector: "div >> button" }),
    });
    expect(snapRes.status).toBe(400);
    expect((await snapRes.json()) as { error?: { code?: string } }).toMatchObject({
      error: { code: "invalid_selector" },
    });

    const waitRes = await appFetch(`/api/browser/sessions/${session.id}/wait`, {
      method: "POST",
      headers,
      body: JSON.stringify({ until: "selector", selector: "button:text('Go')" }),
    });
    expect(waitRes.status).toBe(400);
    expect((await waitRes.json()) as { error?: { code?: string } }).toMatchObject({
      error: { code: "invalid_selector" },
    });

    // Generated browser scripts guard querySelector and build settle script cleanly.
    expect(buildBrowserActScript({ op: "click", selector: "button:has-text('Skip')" })).toContain("invalid_selector");
    expect(buildBrowserSnapshotScript({ selector: "button:has-text('Skip')" })).toContain("invalid_selector");
    expect(buildBrowserWaitCheckScript({ until: "selector", selector: "button:has-text('Skip')" })).toContain(
      "invalid_selector",
    );
    expect(buildBrowserSettleScript(250)).toContain("requestAnimationFrame");

    // Settle wait is skipped when omitted and executed when settleMs > 0.
    const vpNoSettle = await appFetch(`/api/browser/sessions/${session.id}/viewport`, {
      method: "POST",
      headers,
      body: JSON.stringify({ width: 1440, height: 900 }),
    });
    expect(vpNoSettle.status).toBe(200);
    const shotNoSettle = await appFetch(`/api/browser/sessions/${session.id}/screenshot?format=png`, { headers });
    expect(shotNoSettle.status).toBe(200);
    expect(evalScripts).toHaveLength(0);

    const vpSettle = await appFetch(`/api/browser/sessions/${session.id}/viewport`, {
      method: "POST",
      headers,
      body: JSON.stringify({ width: 390, height: 844, settleMs: 120 }),
    });
    expect(vpSettle.status).toBe(200);
    const shotSettle = await appFetch(`/api/browser/sessions/${session.id}/screenshot?format=png&settleMs=180`, {
      headers,
    });
    expect(shotSettle.status).toBe(200);
    expect(evalScripts).toHaveLength(2);
    expect(evalScripts[0]).toContain("const ms = 120;");
    expect(evalScripts[1]).toContain("const ms = 180;");
  });

  it("releases leaked backend session on open failure, honors explicit --backend, and falls back from desktop_bridge to headless_cdp under auto routing", async () => {
    const desktop = new StubBrowserDriver("desktop_bridge");
    const headless = new StubBrowserDriver("headless_cdp");

    const { host, appFetch, workspaceId } = await bootHost(desktop, headless);
    const now = Date.now();
    host.repo.write(() =>
      host.repo.saveAgent({
        id: "a-worker-routing",
        workspaceId,
        executor: "ramulus" as const,
        model: null,
        effort: null,
        permissionMode: "auto" as const,
        state: "running" as const,
        title: "Worker Routing",
        titleSource: "user" as const,
        unread: false,
        pinned: false,
        archived: false,
        archivedAt: null,
        attention: null,
        parentId: null,
        forkOf: null,
        nativeRef: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
    const workerToken = host.agentAccess.issueSessionToken("a-worker-routing")!;
    const agentJsonHeaders = { Authorization: `Ramulus-Agent ${workerToken}`, "Content-Type": "application/json" };

    // 1. Explicit backend=headless_cdp routes straight to headless_cdp even when desktop_bridge is available,
    //    for both Agent callers AND operator CLI callers opening `about:blank`.
    const explicitHeadlessRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: agentJsonHeaders,
      body: JSON.stringify({ url: "http://127.0.0.1:5173/", name: "explicit-hl", backend: "headless_cdp" }),
    });
    expect(explicitHeadlessRes.status).toBe(201);
    const explicitHeadless = (await explicitHeadlessRes.json()) as BrowserSession;
    expect(explicitHeadless.backend).toBe("headless_cdp");
    expect(headless.sessions.has(explicitHeadless.id)).toBe(true);
    expect(desktop.sessions.size).toBe(0);

    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
    const opBlankHeadlessRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ url: "about:blank", name: "op-blank-hl", backend: "headless_cdp" }),
    });
    expect(opBlankHeadlessRes.status).toBe(201);
    const opBlankHeadless = (await opBlankHeadlessRes.json()) as BrowserSession;
    expect(opBlankHeadless.backend).toBe("headless_cdp");
    expect(headless.sessions.has(opBlankHeadless.id)).toBe(true);
    expect(desktop.sessions.size).toBe(0);

    // 2. Explicit backend=desktop_bridge returns 503 desktop_bridge_unavailable when Desktop bridge is offline (no silent switch).
    desktop.available = false;
    const explicitOfflineRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: agentJsonHeaders,
      body: JSON.stringify({ url: "http://127.0.0.1:5173/", name: "explicit-dt", backend: "desktop_bridge" }),
    });
    expect(explicitOfflineRes.status).toBe(503);
    expect((await explicitOfflineRes.json()) as { error?: { code?: string } }).toMatchObject({
      error: { code: "desktop_bridge_unavailable" },
    });

    // 3. Under auto routing, if desktop_bridge.ensureSession fails, Coordinator closes the failed desktop_bridge
    //    session and transparently falls back to headless_cdp.
    desktop.available = true;
    desktop.ensureSession = async (sessionId, options) => {
      desktop.sessions.set(sessionId, { url: options.url ?? "", title: "Half-open" });
      throw new Error("Desktop bridge ensure failed");
    };
    const fallbackRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: agentJsonHeaders,
      body: JSON.stringify({ url: "http://127.0.0.1:5173/", name: "auto-fallback", backend: "auto" }),
    });
    expect(fallbackRes.status).toBe(201);
    const fallbackSess = (await fallbackRes.json()) as BrowserSession;
    expect(fallbackSess.backend).toBe("headless_cdp");
    expect(desktop.closedIds).toContain(fallbackSess.id);
    expect(desktop.sessions.size).toBe(0);
    expect(headless.sessions.has(fallbackSess.id)).toBe(true);

    // 4. If the explicitly requested backend fails during ensureSession, Coordinator calls driver.closeSession
    //    and deletes the DB row so neither backend windows nor orphan sessions leak.
    const beforeClosed = desktop.closedIds.length;
    const failedExplicitRes = await appFetch("/api/browser/sessions", {
      method: "POST",
      headers: agentJsonHeaders,
      body: JSON.stringify({ url: "http://127.0.0.1:5173/", name: "failed-dt", backend: "desktop_bridge" }),
    });
    expect(failedExplicitRes.status).toBe(503);
    expect(desktop.closedIds.length).toBe(beforeClosed + 1);
    expect(desktop.sessions.size).toBe(0);
    expect(host.browser.listSessions().some((s) => s.name === "failed-dt")).toBe(false);
  });

  it("reuses warm drivers without re-ensuring, hoists batch, resolves names server-side, avoids waking hibernated logs, and sweeps idle sessions", async () => {
    let nowMs = 1_700_000_000_000;
    let ensureCalls = 0;
    let consoleLogCalls = 0;
    let networkLogCalls = 0;
    let reconciledWith: string[] | null = null;
    const desktop = new StubBrowserDriver("desktop_bridge");
    const origEnsure = desktop.ensureSession.bind(desktop);
    desktop.ensureSession = async (sessionId, options) => {
      ensureCalls += 1;
      return origEnsure(sessionId, options);
    };
    desktop.hasLiveSession = (sessionId: string) => desktop.sessions.has(sessionId);
    desktop.reconcileOffscreen = async (activeSessionIds: readonly string[]) => {
      reconciledWith = [...activeSessionIds];
    };
    const origSnapshot = desktop.snapshot.bind(desktop);
    desktop.snapshot = async (sessionId) => ({
      ...(await origSnapshot(sessionId)),
      consoleErrorCount: 2,
      networkErrorCount: 1,
    });
    const origConsole = desktop.consoleLogs.bind(desktop);
    desktop.consoleLogs = async (sessionId) => {
      consoleLogCalls += 1;
      return origConsole(sessionId);
    };
    const origNetwork = desktop.networkLogs.bind(desktop);
    desktop.networkLogs = async (sessionId) => {
      networkLogCalls += 1;
      return origNetwork(sessionId);
    };

    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-perf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: join(root, "data"),
        personalDir: join(root, "personal"),
        hostName: "Perf Host",
        webDist: null,
      },
      {
        adapters: [],
        probeOnStart: false,
        browserDrivers: { desktopBridge: desktop, headlessDriver: new StubBrowserDriver("headless_cdp") },
        runtime: { now: () => nowMs },
      },
    );
    cleanups.push(() => host.close());

    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const opened = await host.browser.openSession(
      { url: "http://127.0.0.1:5173/", name: "warm-app", lifecycle: "task" },
      operator,
    );
    expect(ensureCalls).toBe(1);

    // 1. Server-side name resolution + warm fast-path (0 extra ensureSession calls) + inline error counts (0 extra log RPCs)
    const snap = await host.browser.snapshot("warm-app", { interactiveOnly: true }, operator);
    expect(snap.sessionId).toBe(opened.id);
    expect(snap.consoleErrorCount).toBe(2);
    expect(snap.networkErrorCount).toBe(1);
    expect(ensureCalls).toBe(1);
    expect(consoleLogCalls).toBe(0);
    expect(networkLogCalls).toBe(0);

    // 2. Hoisted batch executes 4 steps on warm driver without re-ensuring
    const batchRes = await host.browser.batch(
      "warm-app",
      {
        steps: [
          { kind: "act", op: "click", ref: "@e1" },
          { kind: "act", op: "click", ref: "@e1" },
          { kind: "wait", until: "load", timeoutMs: 1_000 },
          { kind: "act", op: "click", ref: "@e1" },
        ],
      },
      operator,
    );
    expect(batchRes.ok).toBe(true);
    expect(batchRes.completedSteps).toBe(4);
    expect(ensureCalls).toBe(1);

    // 3. Detached backend session recovers transparently on next warm call
    desktop.sessions.delete(opened.id);
    const origEval = desktop.evaluate.bind(desktop);
    desktop.evaluate = async (sessionId, expression) => {
      if (!desktop.sessions.has(sessionId)) throw new Error(`Browser session ${sessionId} is not attached`);
      return origEval(sessionId, expression);
    };
    const evalRes = await host.browser.evaluate("warm-app", "1+1", operator);
    expect(evalRes.ok).toBe(true);
    expect(ensureCalls).toBe(2);

    // 4. recover() calls reconcileOffscreen([]) and read-only consoleLogs/networkLogs do not wake hibernated sessions
    const workspaceSess = await host.browser.openSession(
      { url: "http://127.0.0.1:5173/docs", name: "keep-docs", lifecycle: "workspace" },
      operator,
    );
    host.browser.recover({ activeAgentIds: new Set() });
    await vi.waitFor(() => {
      expect(reconciledWith).toEqual([]);
    });
    const logsWhileHibernated = await host.browser.consoleLogs(workspaceSess.id, {}, operator);
    const netWhileHibernated = await host.browser.networkLogs(workspaceSess.id, {}, operator);
    expect(logsWhileHibernated).toEqual([]);
    expect(netWhileHibernated).toEqual([]);
    expect(ensureCalls).toBe(3);

    // 5. sweepIdleSessions closes orphaned idle task sessions after threshold
    const orphanTask = await host.browser.openSession(
      { url: "http://127.0.0.1:5173/task", name: "orphan-task", lifecycle: "task" },
      operator,
    );
    nowMs += 20 * 60_000;
    const swept = await host.browser.sweepIdleSessions({ activeAgentIds: new Set() });
    expect(swept.closed).toBe(1);
    expect(host.browser.listSessions().some((s) => s.id === orphanTask.id)).toBe(false);

    // 6. pruneInactiveProfileCaches clears oversized disposable Cache/Code Cache while keeping Cookies & active profiles intact.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const idleProfileDir = join(root, "data", "browser-profiles", "idle-prof", "Default");
    fs.mkdirSync(join(idleProfileDir, "Cache"), { recursive: true });
    fs.mkdirSync(join(idleProfileDir, "Code Cache"), { recursive: true });
    fs.writeFileSync(join(idleProfileDir, "Cache", "blob.bin"), "x".repeat(4096));
    fs.writeFileSync(join(idleProfileDir, "Code Cache", "wasm.bin"), "y".repeat(4096));
    fs.writeFileSync(join(idleProfileDir, "Cookies"), "keep-cookies");

    const lockedProfileDir = join(root, "data", "browser-profiles", "locked-prof");
    fs.mkdirSync(join(lockedProfileDir, "Default", "Cache"), { recursive: true });
    fs.writeFileSync(join(lockedProfileDir, "Default", "Cache", "blob.bin"), "z".repeat(8192));
    if (process.platform !== "win32") {
      fs.symlinkSync(`${os.hostname()}-${process.pid}`, join(lockedProfileDir, "SingletonLock"));
    }

    const pruned = await host.browser.pruneInactiveProfileCaches({ maxProfileCacheBytes: 1024 });
    expect(pruned.prunedProfiles).toContain("idle-prof");
    expect(pruned.bytesFreed).toBeGreaterThanOrEqual(8192);
    expect(fs.existsSync(join(idleProfileDir, "Cache"))).toBe(false);
    expect(fs.existsSync(join(idleProfileDir, "Code Cache"))).toBe(false);
    expect(fs.existsSync(join(idleProfileDir, "Cookies"))).toBe(true);
    if (process.platform !== "win32") {
      expect(pruned.prunedProfiles).not.toContain("locked-prof");
      expect(fs.existsSync(join(lockedProfileDir, "Default", "Cache", "blob.bin"))).toBe(true);
    }
  });

  it("forwards DesktopBrowserBridgeDriver raw input and downscaled screenshot options", async () => {
    const receivedPaths: Array<{ url: string; body: Record<string, unknown> }> = [];
    const frameVersion = 1;
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer tok-stream") {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
          : {};
        receivedPaths.push({ url: req.url ?? "", body });
        if (req.url === "/session/input") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/session/screenshot") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              mime: "image/jpeg",
              base64: Buffer.from(`frame-v${frameVersion}`).toString("base64"),
              width: 1280,
              height: 800,
              hash: `hash-v${frameVersion}`,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const root = mkdtempSync(join(tmpdir(), "ramulus-bridge-input-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const driver = new DesktopBrowserBridgeDriver({
      dataDir: root,
      env: {
        RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: `http://127.0.0.1:${port}`,
        RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "tok-stream",
      },
    });

    await driver.dispatchRawInput("br-s1", { kind: "wheel", nx: 0.4, ny: 0.6, deltaX: 0, deltaY: 80 });
    const shot1 = await driver.screenshot("br-s1", { format: "jpeg", quality: 72, maxWidth: 1280, maxHeight: 800 });
    expect(shot1).toMatchObject({ mime: "image/jpeg", width: 1280, height: 800, hash: "hash-v1" });
    expect(receivedPaths.find((r) => r.url === "/session/input")?.body).toMatchObject({
      sessionId: "br-s1",
      action: { kind: "wheel", deltaY: 80 },
    });
    expect(receivedPaths.find((r) => r.url === "/session/screenshot")?.body).toMatchObject({
      sessionId: "br-s1",
      maxWidth: 1280,
      maxHeight: 800,
    });
  });

  it("sends binary Browser frames and discards idle screenshots superseded by motion", async () => {
    const stub = new StubBrowserDriver("desktop_bridge");
    let pushCb!: (frame: BrowserScreencastFrame) => void;
    let displayHz: (() => number) | undefined;
    stub.subscribeScreencast = async (_sid, options, onFrame) => {
      displayHz = options.displayHz;
      pushCb = onFrame;
      queueMicrotask(() => {
        onFrame({
          jpeg: new Uint8Array(Buffer.from("frame-v1")),
          dataBase64: "",
          mime: "image/jpeg",
          width: 2560,
          height: 1600,
          viewportWidth: 1280,
          viewportHeight: 800,
          timestamp: Date.now(),
        });
        onFrame({
          jpeg: new Uint8Array(Buffer.from("frame-v2")),
          dataBase64: "",
          mime: "image/jpeg",
          width: 2560,
          height: 1600,
          viewportWidth: 1280,
          viewportHeight: 800,
          timestamp: Date.now(),
        });
      });
      return () => {};
    };
    const { host } = await bootHost(stub);
    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const sess = await host.browser.openSession({ url: "http://127.0.0.1:5173/", name: "stream-binary" }, operator);

    const ticket = host.browser.issueStreamTicket(sess.id, operator);
    const wsServer = createServer();
    wsServer.on("upgrade", (req, socket, head) => {
      host.browser.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
    const wsPort = (wsServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => wsServer.close(() => resolve())));

    const sent: Array<Record<string, unknown>> = [];
    const binaryReader = new BrowserFrameReader();
    const clientWs = new WebSocket(`ws://127.0.0.1:${wsPort}${ticket.wsPath}?ticket=${encodeURIComponent(ticket.id)}`);
    cleanups.push(() => {
      try {
        clientWs.close();
      } catch {
        // ignore
      }
    });
    clientWs.on("message", (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(Buffer.concat(data as Buffer[]));
        binaryReader.push(bytes, (jpeg, viewportWidth, viewportHeight) => {
          sent.push({
            type: "binary_frame",
            content: Buffer.from(jpeg).toString(),
            binaryBytes: jpeg.byteLength,
            width: viewportWidth,
            height: viewportHeight,
          });
        });
        return;
      }
      sent.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once("open", () => resolve());
      clientWs.once("error", reject);
    });
    await vi.waitFor(
      () => {
        expect(sent.filter((m) => m.type === "binary_frame").length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 2500 },
    );
    const frames = sent.filter((m) => m.type === "binary_frame");
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ width: 1280, height: 800, binaryBytes: 8 });
    // Confirm ZERO legacy Base64 JSON `type: "frame"` messages were emitted over WS
    expect(sent.some((m) => m.type === "frame")).toBe(false);
    let complete!: (value: Awaited<ReturnType<typeof stub.screenshot>>) => void;
    const delayed = new Promise<Awaited<ReturnType<typeof stub.screenshot>>>((resolve) => {
      complete = resolve;
    });
    const screenshot = vi
      .spyOn(stub, "screenshot")
      .mockReturnValueOnce(delayed)
      .mockResolvedValue({
        mime: "image/jpeg",
        base64: Buffer.from("settled").toString("base64"),
      });
    const ping = async (id: number) => {
      clientWs.send(JSON.stringify({ type: "ping", id }));
      await vi.waitFor(() => expect(sent).toContainEqual({ type: "pong", id }));
    };
    expect(displayHz?.()).toBe(60);
    clientWs.send(JSON.stringify({ type: "display", displayHz: 120 }));
    clientWs.send(JSON.stringify({ type: "display", displayHz: 240 }));
    await ping(120);
    expect(displayHz?.()).toBe(120);
    clientWs.send(JSON.stringify({ type: "capabilities", h264: true }));
    const wheel = { kind: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 80 };
    const scroll = async (id: number) => {
      clientWs.send(JSON.stringify({ type: "input", action: wheel }));
      clientWs.send(JSON.stringify({ type: "input", action: wheel }));
      await ping(id);
    };
    await scroll(1);
    const push = () =>
      pushCb({
        jpeg: Buffer.from("motion"),
        dataBase64: "",
        mime: "image/jpeg",
        width: 1280,
        height: 800,
        timestamp: Date.now(),
      });
    push();
    push();
    await vi.waitFor(() => expect(screenshot).toHaveBeenCalledOnce(), { timeout: 2_000 });
    push();
    complete({ mime: "image/jpeg", base64: Buffer.from("outdated").toString("base64") });
    await scroll(2);
    push();
    push();
    await vi.waitFor(() => expect(sent.at(-1)?.content).toBe("settled"), { timeout: 2_000 });
    expect(sent.filter((packet) => packet.type === "binary_frame").map((packet) => packet.content)).toEqual([
      "frame-v1",
      "frame-v2",
      "motion",
      "motion",
      "motion",
      "motion",
      "motion",
      "settled",
    ]);
    clientWs.close();
  });
});
