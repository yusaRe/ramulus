import { afterEach, describe, expect, it, vi } from "vitest";

interface FakeWindowRecord {
  id: number;
  events: string[];
  destroyed: boolean;
  url: string;
  title: string;
  debuggerAttached: boolean;
  emulatedFeatures: Array<{ name: string; value: string }> | null;
  colorSchemeFallback: string | null;
  width: number;
  height: number;
  destroyCalls: number;
  paintWhenInitiallyHidden: boolean;
  initialBackgroundThrottling: boolean | undefined;
  backgroundThrottling: boolean;
  throttlingHistory: boolean[];
  inputEvents: Array<Record<string, unknown>>;
  insertedTexts: string[];
  lastResize: { width?: number; height?: number } | null;
}

const mockState = vi.hoisted(() => {
  let nextId = 1;
  const windows: FakeWindowRecord[] = [];
  let hangDebuggerBeforeNav = true;
  let hangDebuggerAlways = false;
  let blockLoadUrl: ((url: string) => Promise<void>) | null = null;
  let repaint: (() => Promise<void>) | null = null;
  const webRequestCounters = {
    onBeforeRequest: 0,
    onSendHeaders: 0,
  };

  class MiniEmitter {
    private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

    on(event: string, fn: (...args: unknown[]) => void): this {
      let set = this.handlers.get(event);
      if (!set) {
        set = new Set();
        this.handlers.set(event, set);
      }
      set.add(fn);
      return this;
    }

    once(event: string, fn: (...args: unknown[]) => void): this {
      const wrapped = (...args: unknown[]) => {
        this.removeListener(event, wrapped);
        fn(...args);
      };
      // Store reference so removeListener(event, fn) works for both raw and wrapped listeners
      (wrapped as unknown as { __orig?: unknown }).__orig = fn;
      return this.on(event, wrapped);
    }

    removeListener(event: string, fn: (...args: unknown[]) => void): this {
      const set = this.handlers.get(event);
      if (!set) return this;
      for (const h of [...set]) {
        if (h === fn || (h as unknown as { __orig?: unknown }).__orig === fn) {
          set.delete(h);
        }
      }
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.handlers.get(event);
      if (!set || set.size === 0) return false;
      for (const h of [...set]) h(...args);
      return true;
    }
  }

  class FakeWebContents extends MiniEmitter {
    readonly id: number;
    private readonly rec: FakeWindowRecord;
    readonly navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
    readonly debugger: {
      isAttached: () => boolean;
      attach: (version?: string) => void;
      detach: () => void;
      sendCommand: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };

    constructor(rec: FakeWindowRecord) {
      super();
      this.id = rec.id;
      this.rec = rec;
      this.debugger = {
        isAttached: () => this.rec.debuggerAttached,
        attach: () => {
          this.rec.debuggerAttached = true;
          this.rec.events.push("debugger.attach");
        },
        detach: () => {
          this.rec.debuggerAttached = false;
          this.rec.events.push("debugger.detach");
        },
        sendCommand: async (method: string, params?: Record<string, unknown>) => {
          this.rec.events.push(`debugger.sendCommand:${method}`);
          if (hangDebuggerAlways || (hangDebuggerBeforeNav && !this.rec.url)) {
            return await new Promise<Record<string, unknown>>(() => {
              // Simulates Chromium/Electron deadlock when sendCommand runs on an unnavigated WebContents.
            });
          }
          if (method === "Emulation.setEmulatedMedia") {
            this.rec.emulatedFeatures = (params?.features as Array<{ name: string; value: string }>) ?? [];
          }
          return {};
        },
      };
    }

    isDestroyed(): boolean {
      return this.rec.destroyed;
    }

    getURL(): string {
      return this.rec.url;
    }

    getTitle(): string {
      return this.rec.title;
    }

    isLoading(): boolean {
      return false;
    }

    setWindowOpenHandler(): void {}

    setZoomFactor(): void {}

    setBackgroundThrottling(allowed: boolean): void {
      this.rec.backgroundThrottling = allowed;
      this.rec.throttlingHistory.push(allowed);
      this.rec.events.push(`setBackgroundThrottling:${allowed}`);
    }

    async loadURL(url: string): Promise<void> {
      this.rec.events.push(`loadURL:${url}`);
      if (blockLoadUrl) {
        await blockLoadUrl(url);
      }
      this.rec.url = url;
      this.rec.title = url === "about:blank" ? "" : `Page ${url}`;
      this.emit("did-finish-load");
    }

    async executeJavaScript(_code: string): Promise<unknown> {
      this.rec.events.push("executeJavaScript");
      if (_code.includes("innerWidth")) {
        return { w: this.rec.width, h: this.rec.height };
      }
      return { ok: true, value: { dark: false }, type: "object" };
    }

    sendInputEvent(event: Record<string, unknown>): void {
      this.rec.inputEvents.push(event);
    }

    async insertText(text: string): Promise<void> {
      this.rec.insertedTexts.push(text);
    }

    async capturePage(rect?: { width: number; height: number }): Promise<{
      getSize: () => { width: number; height: number };
      resize: (opts: { width?: number; height?: number }) => unknown;
      toJPEG: () => Buffer;
      toPNG: () => Buffer;
    }> {
      this.rec.events.push(rect ? `readback:${rect.width}x${rect.height}` : "capturePage");
      const makeImg = (w: number, h: number) => ({
        getSize: () => ({ width: w, height: h }),
        resize: (opts: { width?: number; height?: number }) => {
          this.rec.lastResize = opts;
          return makeImg(opts.width ?? w, opts.height ?? h);
        },
        toJPEG: () => Buffer.from(`jpeg-${w}x${h}`),
        toPNG: () => Buffer.from(`png-${w}x${h}`),
      });
      return makeImg(2560, 1600);
    }

    async executeJavaScriptInIsolatedWorld(_worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
      const code = scripts[0]?.code ?? "";
      this.rec.events.push("executeJavaScriptInIsolatedWorld");
      if (code.includes("requestAnimationFrame")) {
        this.rec.events.push("repaint");
        await repaint?.();
      }
      const m = /colorScheme = "([^"]*)"/.exec(code);
      if (m) this.rec.colorSchemeFallback = m[1] ?? "";
      return null;
    }
  }

  class FakeBrowserWindow extends MiniEmitter {
    readonly webContents: FakeWebContents;
    private readonly rec: FakeWindowRecord;

    constructor(
      opts: {
        width?: number;
        height?: number;
        paintWhenInitiallyHidden?: boolean;
        webPreferences?: { backgroundThrottling?: boolean };
      } = {},
    ) {
      super();
      const initialThrottling = opts.webPreferences?.backgroundThrottling;
      const rec: FakeWindowRecord = {
        id: nextId++,
        events: [],
        destroyed: false,
        url: "",
        title: "",
        debuggerAttached: false,
        emulatedFeatures: null,
        colorSchemeFallback: null,
        width: opts.width ?? 1280,
        height: opts.height ?? 800,
        destroyCalls: 0,
        paintWhenInitiallyHidden: opts.paintWhenInitiallyHidden ?? true,
        initialBackgroundThrottling: initialThrottling,
        backgroundThrottling: initialThrottling ?? true,
        throttlingHistory: [],
        inputEvents: [],
        insertedTexts: [],
        lastResize: null,
      };
      this.rec = rec;
      windows.push(rec);
      this.webContents = new FakeWebContents(rec);
    }

    isDestroyed(): boolean {
      return this.rec.destroyed;
    }

    setContentSize(width: number, height: number): void {
      this.rec.width = width;
      this.rec.height = height;
    }

    destroy(): void {
      this.rec.destroyCalls += 1;
      if (!this.rec.destroyed) {
        this.rec.destroyed = true;
        this.webContents.emit("destroyed");
        this.emit("closed");
      }
    }
  }

  return {
    windows,
    FakeBrowserWindow,
    webRequestCounters,
    reset() {
      windows.length = 0;
      hangDebuggerBeforeNav = true;
      hangDebuggerAlways = false;
      blockLoadUrl = null;
      repaint = null;
      webRequestCounters.onBeforeRequest = 0;
      webRequestCounters.onSendHeaders = 0;
    },
    onRepaint(callback: () => Promise<void>) {
      repaint = callback;
    },
    setHangDebuggerAlways(v: boolean) {
      hangDebuggerAlways = v;
    },
    setBlockLoadUrl(fn: ((url: string) => Promise<void>) | null) {
      blockLoadUrl = fn;
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: mockState.FakeBrowserWindow,
  session: {
    fromPartition: () => ({
      webRequest: {
        onBeforeRequest: () => {
          mockState.webRequestCounters.onBeforeRequest += 1;
        },
        onSendHeaders: () => {
          mockState.webRequestCounters.onSendHeaders += 1;
        },
        onCompleted: () => {},
        onErrorOccurred: () => {},
      },
    }),
  },
}));

import { type DesktopBrowserBridgeHandle, startDesktopBrowserBridge } from "./browser-bridge.ts";

let activeBridge: DesktopBrowserBridgeHandle | null = null;

afterEach(async () => {
  if (activeBridge) {
    await activeBridge.close();
    activeBridge = null;
  }
  mockState.reset();
});

async function postBridge(
  bridge: DesktopBrowserBridgeHandle,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return fetch(`${bridge.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bridge.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

describe("Desktop Browser Live Bridge", () => {
  it("initializes about:blank before Emulation.setEmulatedMedia on fresh offscreen BrowserWindow with appearance=light", async () => {
    activeBridge = await startDesktopBrowserBridge({ getBoundGuest: () => null });

    const res = await postBridge(activeBridge, "/session/ensure", {
      sessionId: "br-1",
      profileId: "default",
      url: "http://127.0.0.1:54262/fixtures.html",
      viewport: {
        viewport: "custom",
        customViewport: { width: 1440, height: 900 },
        appearance: "light",
      },
    });
    expect(res.status).toBe(200);
    const nav = (await res.json()) as { url: string; title: string };
    expect(nav.url).toBe("http://127.0.0.1:54262/fixtures.html");

    const rec = mockState.windows[0];
    expect(rec).toBeDefined();
    const blankIdx = rec!.events.indexOf("loadURL:about:blank");
    const emuIdx = rec!.events.indexOf("debugger.sendCommand:Emulation.setEmulatedMedia");
    const targetIdx = rec!.events.indexOf("loadURL:http://127.0.0.1:54262/fixtures.html");
    expect(blankIdx).toBeGreaterThanOrEqual(0);
    expect(emuIdx).toBeGreaterThan(blankIdx);
    expect(targetIdx).toBeGreaterThan(emuIdx);
    expect(rec!.events.some((event) => event.startsWith("readback:"))).toBe(false);
    // Re-applied after target navigation settles to survive cross-process renderer swaps.
    expect(rec!.events.lastIndexOf("debugger.sendCommand:Emulation.setEmulatedMedia")).toBeGreaterThan(targetIdx);
    expect(rec!.emulatedFeatures).toEqual([{ name: "prefers-color-scheme", value: "light" }]);

    // /session/eval returns BrowserEvalResult-compliant `{ ok: true, value, type }`.
    const evalRes = await postBridge(activeBridge, "/session/eval", {
      sessionId: "br-1",
      expression: "({ dark: false })",
    });
    expect(evalRes.status).toBe(200);
    expect(await evalRes.json()).toEqual({ ok: true, value: { dark: false }, type: "object" });

    // Switching back to system resets media and detaches debugger cleanly.
    const vpRes = await postBridge(activeBridge, "/session/viewport", {
      sessionId: "br-1",
      spec: { viewport: "desktop", appearance: "system" },
    });
    expect(vpRes.status).toBe(200);
    expect(rec!.emulatedFeatures).toEqual([]);
    expect(rec!.debuggerAttached).toBe(false);

    // Closing session destroys the offscreen window and resets /health offscreenCount to 0.
    const closeRes = await postBridge(activeBridge, "/session/close", { sessionId: "br-1" });
    expect(closeRes.status).toBe(200);
    expect(rec!.destroyed).toBe(true);

    const healthRes = await fetch(`${activeBridge.url}/health`, {
      headers: { authorization: `Bearer ${activeBridge.token}` },
    });
    expect(await healthRes.json()).toMatchObject({ ok: true, offscreenCount: 0 });
  });

  it("bounds hanging debugger.sendCommand with appearanceTimeoutMs and falls back to colorScheme without stalling", async () => {
    mockState.setHangDebuggerAlways(true);
    activeBridge = await startDesktopBrowserBridge({
      getBoundGuest: () => null,
      appearanceTimeoutMs: 40,
    });

    const t0 = Date.now();
    const res = await postBridge(activeBridge, "/session/ensure", {
      sessionId: "br-timeout",
      profileId: "default",
      viewport: { viewport: "desktop", appearance: "dark" },
    });
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(mockState.windows[0]?.colorSchemeFallback).toBe("dark");
  });

  it("destroys a newly created offscreen BrowserWindow instead of leaking it when /session/ensure is aborted mid-flight", async () => {
    let releaseNav!: () => void;
    let navStarted!: () => void;
    const navStartedPromise = new Promise<void>((resolve) => {
      navStarted = resolve;
    });
    mockState.setBlockLoadUrl(async (url) => {
      if (url.startsWith("http://")) {
        navStarted();
        await new Promise<void>((resolve) => {
          releaseNav = resolve;
        });
      }
    });

    activeBridge = await startDesktopBrowserBridge({ getBoundGuest: () => null });
    const ac = new AbortController();
    const pending = postBridge(
      activeBridge,
      "/session/ensure",
      {
        sessionId: "br-aborted",
        profileId: "default",
        url: "http://127.0.0.1:54262/slow",
      },
      ac.signal,
    ).catch((err) => err);

    await navStartedPromise;
    ac.abort();
    await pending;

    // Poll briefly for server-side socket close cleanup while navigation is still stalled
    for (let i = 0; i < 30; i++) {
      if (mockState.windows[0]?.destroyed) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    releaseNav();

    expect(mockState.windows[0]?.destroyed).toBe(true);
    const healthRes = await fetch(`${activeBridge.url}/health`, {
      headers: { authorization: `Bearer ${activeBridge.token}` },
    });
    expect(await healthRes.json()).toMatchObject({ ok: true, offscreenCount: 0 });
  });

  it("enforces offscreen LRU cap, reconciles orphaned offscreen sessions, and closes offscreen windows on shutdown", async () => {
    activeBridge = await startDesktopBrowserBridge({
      getBoundGuest: () => null,
      maxOffscreenWindows: 2,
    });

    await postBridge(activeBridge, "/session/ensure", { sessionId: "br-lru-1", profileId: "default" });
    await postBridge(activeBridge, "/session/ensure", { sessionId: "br-lru-2", profileId: "default" });
    // Opening a 3rd offscreen session evicts the least-recently-used window (br-lru-1).
    await postBridge(activeBridge, "/session/ensure", { sessionId: "br-lru-3", profileId: "default" });

    expect(mockState.windows[0]?.destroyed).toBe(true);
    expect(mockState.windows[1]?.destroyed).toBe(false);
    expect(mockState.windows[2]?.destroyed).toBe(false);

    // /sessions/reconcile drops offscreen windows not present in activeSessionIds.
    const reconcileRes = await postBridge(activeBridge, "/sessions/reconcile", {
      activeSessionIds: ["br-lru-3"],
    });
    expect(reconcileRes.status).toBe(200);
    expect(await reconcileRes.json()).toMatchObject({ ok: true, closed: 1, remaining: 1 });
    expect(mockState.windows[1]?.destroyed).toBe(true);
    expect(mockState.windows[2]?.destroyed).toBe(false);

    // /sessions/close-offscreen closes remaining offscreen windows cleanly.
    const closeAllRes = await postBridge(activeBridge, "/sessions/close-offscreen", {});
    expect(closeAllRes.status).toBe(200);
    expect(await closeAllRes.json()).toMatchObject({ ok: true, closed: 1 });
    expect(mockState.windows[2]?.destroyed).toBe(true);
  });

  it("returns inline consoleErrorCount and networkErrorCount from /session/snapshot", async () => {
    activeBridge = await startDesktopBrowserBridge({ getBoundGuest: () => null });
    await postBridge(activeBridge, "/session/ensure", { sessionId: "br-snap-err", profileId: "default" });
    const snapRes = await postBridge(activeBridge, "/session/snapshot", { sessionId: "br-snap-err" });
    expect(snapRes.status).toBe(200);
    expect(await snapRes.json()).toMatchObject({
      consoleErrorCount: 0,
      networkErrorCount: 0,
    });
  });

  it("launches offscreen windows throttled, unthrottles only during active commands, and re-throttles after cooldown", async () => {
    activeBridge = await startDesktopBrowserBridge({
      getBoundGuest: () => null,
      offscreenActiveCooldownMs: 25,
    });
    const res = await postBridge(activeBridge, "/session/ensure", {
      sessionId: "br-throttle",
      profileId: "default",
      url: "http://127.0.0.1:54262/app",
    });
    expect(res.status).toBe(200);
    const rec = mockState.windows[0]!;
    expect(rec.paintWhenInitiallyHidden).toBe(false);
    expect(rec.initialBackgroundThrottling).toBe(true);
    // Unthrottled while /session/ensure ran.
    expect(rec.throttlingHistory[0]).toBe(false);
    // Re-throttled automatically once cooldown elapses.
    await new Promise((r) => setTimeout(r, 60));
    expect(rec.backgroundThrottling).toBe(true);
    expect(rec.throttlingHistory.at(-1)).toBe(true);

    // Subsequent active command unthrottles again and re-throttles after cooldown.
    const evalRes = await postBridge(activeBridge, "/session/eval", {
      sessionId: "br-throttle",
      expression: "1 + 1",
    });
    expect(evalRes.status).toBe(200);
    expect(rec.throttlingHistory.filter((v) => v === false).length).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 60));
    expect(rec.backgroundThrottling).toBe(true);
  });

  it("shares the first repaint on wake and falls back to native capture across navigation", async () => {
    activeBridge = await startDesktopBrowserBridge({ getBoundGuest: () => null, offscreenActiveCooldownMs: 100 });
    const body = { sessionId: "br-resume", url: "http://127.0.0.1:54262/app" };
    await postBridge(activeBridge, "/session/ensure", body);
    const rec = mockState.windows[0]!;
    await vi.waitFor(() => expect(rec.backgroundThrottling).toBe(true));

    let paint!: () => void;
    const frame = new Promise<void>((resolve) => {
      paint = resolve;
    });
    mockState.onRepaint(() => frame);
    const shot = postBridge(activeBridge, "/session/screenshot", body);
    await vi.waitFor(() => expect(rec.events).toContain("repaint"));
    const nextShot = postBridge(activeBridge, "/session/screenshot", body);
    await vi.waitFor(() => expect(rec.throttlingHistory.slice(-2)).toEqual([false, false]));
    expect(rec.backgroundThrottling).toBe(false);
    expect(rec.events.filter((event) => event.startsWith("readback:"))).toEqual(["readback:1x1"]);
    expect(rec.events).not.toContain("capturePage");
    paint();
    expect((await shot).status).toBe(200);
    expect((await nextShot).status).toBe(200);
    expect(rec.events.filter((e) => e === "repaint" || e === "capturePage")).toEqual([
      "repaint",
      "capturePage",
      "capturePage",
    ]);

    await vi.waitFor(() => expect(rec.backgroundThrottling).toBe(true));
    mockState.onRepaint(async () => {
      throw new Error("Execution context destroyed");
    });
    const snapshot = await postBridge(activeBridge, "/session/snapshot", { ...body, screenshot: "jpeg" });
    expect(snapshot.status).toBe(200);
    expect(rec.events.filter((event) => event === "repaint")).toHaveLength(2);
    expect(rec.events.at(-1)).toBe("capturePage");
  });

  it("uses non-blocking onSendHeaders (never blocking onBeforeRequest), supports native /session/input, and downscales + hashes /session/screenshot", async () => {
    activeBridge = await startDesktopBrowserBridge({ getBoundGuest: () => null });
    await postBridge(activeBridge, "/session/ensure", {
      sessionId: "br-perf",
      profileId: "default",
      url: "http://127.0.0.1:54262/app",
    });

    // Must observe network timing passively via onSendHeaders without blocking requests in onBeforeRequest.
    expect(mockState.webRequestCounters.onSendHeaders).toBeGreaterThanOrEqual(1);
    expect(mockState.webRequestCounters.onBeforeRequest).toBe(0);

    // /session/screenshot downscales Retina captures to maxWidth/maxHeight and emits a deterministic frame hash.
    const shotRes = await postBridge(activeBridge, "/session/screenshot", {
      sessionId: "br-perf",
      format: "jpeg",
      quality: 72,
      maxWidth: 1280,
      maxHeight: 800,
    });
    expect(shotRes.status).toBe(200);
    const shot = (await shotRes.json()) as {
      mime: string;
      base64: string;
      width: number;
      height: number;
      hash: string;
    };
    expect(shot.mime).toBe("image/jpeg");
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(800);
    expect(shot.hash).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(mockState.windows[0]?.lastResize).toMatchObject({ width: 1280, height: 800 });

    // /session/input routes pointer/wheel/key/text directly through Electron native sendInputEvent & insertText.
    const clickRes = await postBridge(activeBridge, "/session/input", {
      sessionId: "br-perf",
      action: { kind: "click", nx: 0.5, ny: 0.25, button: "left", clicks: 1 },
    });
    expect(clickRes.status).toBe(200);
    const wheelRes = await postBridge(activeBridge, "/session/input", {
      sessionId: "br-perf",
      action: { kind: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 },
    });
    expect(wheelRes.status).toBe(200);
    const textRes = await postBridge(activeBridge, "/session/input", {
      sessionId: "br-perf",
      action: { kind: "text", text: "你好" },
    });
    expect(textRes.status).toBe(200);

    const rec = mockState.windows[0]!;
    expect(rec.inputEvents.some((ev) => ev.type === "mouseDown" && ev.x === 640 && ev.y === 200)).toBe(true);
    expect(rec.inputEvents.some((ev) => ev.type === "mouseUp" && ev.x === 640 && ev.y === 200)).toBe(true);
    expect(rec.inputEvents.some((ev) => ev.type === "mouseWheel" && ev.deltaY === -120)).toBe(true);
    expect(rec.insertedTexts).toEqual(["你好"]);
  });
});
