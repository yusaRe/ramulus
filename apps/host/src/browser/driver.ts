// Pluggable Host BrowserDriver port with two zero-Playwright backends:
// 1. DesktopBrowserBridgeDriver (primary on Desktop): talks over loopback + Bearer token to Electron's
//    main-process BrowserBridge, driving live `<webview>` tabs & offscreen `BrowserWindow`s with CDP 1.3.
// 2. HeadlessCdpDriver (headless/remote Host fallback): launches system Chrome/Chromium/Edge in
//    `--headless=new --remote-debugging-port=0` and drives it directly via Node's native WebSocket CDP.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  BROWSER_STREAM_TYPE,
  type BrowserActInput,
  type BrowserAppearanceOverride,
  type BrowserBackendKind,
  type BrowserConsoleEntry,
  type BrowserCustomViewport,
  type BrowserEvalResult,
  BrowserFrameReader,
  type BrowserNetworkEntry,
  type BrowserRawInputAction,
  type BrowserSnapshotNode,
  type BrowserViewportPreset,
  type BrowserWaitInput,
  probeImageDimensionsFromBytes,
} from "@ramulus/core";
import { resolveRamulusHome } from "@ramulus/host-service/paths";
import { stripHostInternalChildEnv } from "../util/child-env.ts";
import { findHeadlessBrowserExecutable } from "./executable.ts";
import { buildBrowserActScript, buildBrowserSnapshotScript, buildBrowserWaitCheckScript } from "./snapshot-script.ts";

export const DESKTOP_BROWSER_BRIDGE_FILE = "browser-bridge.json";

export interface BrowserDriverNavResult {
  url: string;
  title: string;
  favicon?: string | null;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
}

export interface BrowserDriverSnapshotRaw {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  nodes: BrowserSnapshotNode[];
  textExcerpt?: string;
  consoleErrorCount?: number;
  networkErrorCount?: number;
  screenshotBase64?: string | null;
  screenshotMime?: string | null;
  errorCode?: string;
  errorMessage?: string;
}

export interface BrowserDriverWaitResult {
  matched: boolean;
  url: string;
  title: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface BrowserDriverActResult {
  ok: boolean;
  cursor?: { nx: number; ny: number };
  code?: string;
  message?: string;
  url?: string;
  title?: string;
}

export interface BrowserDriverViewportSpec {
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  width?: number | null;
  height?: number | null;
  appearance?: BrowserAppearanceOverride;
  zoom?: number;
  settleMs?: number;
}

export interface BrowserScreencastFrame {
  dataBase64: string;
  jpeg?: Uint8Array;
  h264?: Uint8Array;
  isKeyframe?: boolean;
  mime: string;
  width: number;
  height: number;
  viewportWidth?: number;
  viewportHeight?: number;
  timestamp: number;
}

export interface BrowserDriver {
  readonly kind: BrowserBackendKind;
  isAvailable(signal?: AbortSignal): Promise<boolean>;
  hasLiveSession?(sessionId: string): boolean;
  reconcileOffscreen?(activeSessionIds: readonly string[], signal?: AbortSignal): Promise<void>;
  ensureSession(
    sessionId: string,
    options: {
      profileId: string;
      url?: string;
      viewport?: BrowserDriverViewportSpec;
    },
    signal?: AbortSignal,
  ): Promise<BrowserDriverNavResult>;
  navigate(sessionId: string, url: string, signal?: AbortSignal): Promise<BrowserDriverNavResult>;
  back(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult>;
  forward(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult>;
  reload(sessionId: string, options?: { hard?: boolean }, signal?: AbortSignal): Promise<BrowserDriverNavResult>;
  snapshot(
    sessionId: string,
    options: {
      interactiveOnly?: boolean;
      selector?: string;
      maxNodes?: number;
      screenshot?: "none" | "jpeg" | "png";
      fullPage?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrowserDriverSnapshotRaw>;
  act(
    sessionId: string,
    input: Pick<BrowserActInput, "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY">,
    options?: { blockPasswordFields?: boolean },
    signal?: AbortSignal,
  ): Promise<BrowserDriverActResult>;
  evaluate(sessionId: string, expression: string, signal?: AbortSignal): Promise<BrowserEvalResult>;
  consoleLogs(
    sessionId: string,
    options?: { level?: string; tail?: number; since?: number },
    signal?: AbortSignal,
  ): Promise<BrowserConsoleEntry[]>;
  networkLogs(
    sessionId: string,
    options?: { failedOnly?: boolean; tail?: number; since?: number },
    signal?: AbortSignal,
  ): Promise<BrowserNetworkEntry[]>;
  setViewport(sessionId: string, spec: BrowserDriverViewportSpec, signal?: AbortSignal): Promise<void>;
  screenshot(
    sessionId: string,
    options?: { format?: "jpeg" | "png"; fullPage?: boolean; quality?: number; maxWidth?: number; maxHeight?: number },
    signal?: AbortSignal,
  ): Promise<{
    base64: string;
    mime: string;
    width?: number;
    height?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    hash?: string;
  }>;
  waitFor(sessionId: string, input: BrowserWaitInput, signal?: AbortSignal): Promise<BrowserDriverWaitResult>;
  dispatchRawInput?(sessionId: string, action: BrowserRawInputAction, signal?: AbortSignal): Promise<void>;
  subscribeScreencast?(
    sessionId: string,
    options: { maxWidth?: number; maxHeight?: number; quality?: number; displayHz?: () => 60 | 90 | 120 },
    onFrame: (frame: BrowserScreencastFrame) => boolean | undefined,
    signal?: AbortSignal,
  ): Promise<() => void>;
  closeSession(sessionId: string): Promise<void>;
  shutdown(): Promise<void>;
}

export function resolveViewportPixels(spec: BrowserDriverViewportSpec): { width: number; height: number } | null {
  if (typeof spec.width === "number" && typeof spec.height === "number" && spec.width > 0 && spec.height > 0) {
    return { width: Math.round(spec.width), height: Math.round(spec.height) };
  }
  const preset = spec.viewport;
  if (!preset || preset === "responsive") return null;
  let dims: { width: number; height: number } | null = null;
  if (preset === "custom" && spec.customViewport) {
    dims = { width: spec.customViewport.width, height: spec.customViewport.height };
  } else if (preset === "desktop") dims = { width: 1440, height: 900 };
  else if (preset === "laptop") dims = { width: 1280, height: 800 };
  else if (preset === "tablet") dims = { width: 820, height: 1180 };
  else if (preset === "phone") dims = { width: 390, height: 844 };
  if (!dims) return null;
  return spec.rotated ? { width: dims.height, height: dims.width } : dims;
}

// ── 1. Desktop Live Bridge Driver ──────────────────────────────────────────────

interface BridgeEndpoint {
  url: string;
  token: string;
}

const BRIDGE_HEALTH_CACHE_TTL_MS = 3_000;
const BRIDGE_CANDIDATES_CACHE_TTL_MS = 5_000;

export class DesktopBrowserBridgeDriver implements BrowserDriver {
  readonly kind = "desktop_bridge" as const;
  private readonly markerPaths: readonly string[];
  private readonly env: NodeJS.ProcessEnv;
  private activeEndpoint: BridgeEndpoint | null = null;
  private lastHealthOkAt = 0;
  private cachedCandidates: BridgeEndpoint[] | null = null;
  private cachedCandidatesAt = 0;
  private readonly attachedSessions = new Set<string>();

  constructor(options: { desktopDataDir?: string | null; dataDir?: string | null; env?: NodeJS.ProcessEnv } = {}) {
    this.env = options.env ?? process.env;
    const dirs: string[] = [];
    if (options.desktopDataDir) dirs.push(join(options.desktopDataDir, DESKTOP_BROWSER_BRIDGE_FILE));
    if (options.dataDir) dirs.push(join(options.dataDir, "..", "desktop", DESKTOP_BROWSER_BRIDGE_FILE));
    const explicitHome = this.env.RAMULUS_HOME?.trim();
    if (explicitHome) {
      dirs.push(join(explicitHome, "desktop", DESKTOP_BROWSER_BRIDGE_FILE));
    } else if (!options.desktopDataDir && !options.dataDir) {
      dirs.push(join(resolveRamulusHome(this.env), "desktop", DESKTOP_BROWSER_BRIDGE_FILE));
    }
    this.markerPaths = [...new Set(dirs)];
  }

  private invalidateCache(): void {
    this.activeEndpoint = null;
    this.lastHealthOkAt = 0;
    this.cachedCandidates = null;
    this.cachedCandidatesAt = 0;
    this.attachedSessions.clear();
  }

  private resolveCandidates(forceRefresh = false): BridgeEndpoint[] {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.activeEndpoint &&
      this.cachedCandidates &&
      now - this.cachedCandidatesAt < BRIDGE_CANDIDATES_CACHE_TTL_MS
    ) {
      return this.cachedCandidates;
    }
    const markers: BridgeEndpoint[] = [];
    for (const marker of this.markerPaths) {
      if (!existsSync(marker)) continue;
      try {
        const parsed = JSON.parse(readFileSync(marker, "utf8")) as { pid?: number; url?: string; token?: string };
        if (!parsed.url || !parsed.token) continue;
        if (typeof parsed.pid === "number" && parsed.pid > 0) {
          try {
            process.kill(parsed.pid, 0);
          } catch {
            continue;
          }
        }
        markers.push({ url: parsed.url.replace(/\/+$/, ""), token: parsed.token });
      } catch {
        // Ignore stale/partial marker files.
      }
    }

    const envUrl = this.env.RAMULUS_DESKTOP_BROWSER_BRIDGE_URL?.trim();
    const envToken = this.env.RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN?.trim();
    const envEndpoint = envUrl && envToken ? { url: envUrl.replace(/\/+$/, ""), token: envToken } : null;

    const out: BridgeEndpoint[] = [];
    const seen = new Set<string>();
    const push = (ep: BridgeEndpoint) => {
      const key = `${ep.url}\0${ep.token}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(ep);
    };

    // Reuse the last verified endpoint only while it is still present in current env or live markers.
    if (this.activeEndpoint) {
      const stillPresent =
        (envEndpoint !== null &&
          envEndpoint.url === this.activeEndpoint.url &&
          envEndpoint.token === this.activeEndpoint.token) ||
        markers.some((m) => m.url === this.activeEndpoint?.url && m.token === this.activeEndpoint?.token);
      if (stillPresent) {
        push(this.activeEndpoint);
      } else {
        this.invalidateCache();
      }
    }

    // Check explicit env first (for tests and fresh launches), then fall back to live Desktop markers
    // when a detached Host outlives an earlier Desktop restart and still carries a stale env port.
    if (envEndpoint) push(envEndpoint);
    for (const marker of markers) push(marker);
    this.cachedCandidates = out;
    this.cachedCandidatesAt = now;
    return out;
  }

  private async request<T>(path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 30_000): Promise<T> {
    let candidates = this.resolveCandidates();
    if (candidates.length === 0) {
      candidates = this.resolveCandidates(true);
      if (candidates.length === 0) throw new Error("Desktop browser bridge is unavailable");
    }

    let lastError: Error | null = null;
    let triedFreshRefresh = false;
    for (let i = 0; i < candidates.length; i += 1) {
      const ep = candidates[i];
      if (!ep) continue;
      const hasFallback = i < candidates.length - 1;
      try {
        const res = await fetch(`${ep.url}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${ep.token}`,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          if (this.activeEndpoint?.url === ep.url && this.activeEndpoint?.token === ep.token) {
            this.invalidateCache();
          }
          if (hasFallback) {
            lastError = new Error(`Desktop browser bridge returned HTTP ${res.status}`);
            continue;
          }
          if (!triedFreshRefresh) {
            triedFreshRefresh = true;
            const fresh = this.resolveCandidates(true);
            if (fresh.some((f) => f.url !== ep.url || f.token !== ep.token)) {
              candidates = fresh;
              i = -1;
              continue;
            }
          }
          throw new Error(`Desktop browser bridge returned HTTP ${res.status}`);
        }
        const text = await res.text();
        const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (!res.ok) {
          const msg =
            typeof data.error === "string"
              ? data.error
              : typeof (data.error as { message?: string } | undefined)?.message === "string"
                ? (data.error as { message: string }).message
                : `Desktop browser bridge returned HTTP ${res.status}`;
          throw new Error(msg);
        }
        this.activeEndpoint = ep;
        this.lastHealthOkAt = Date.now();
        return data as T;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (this.activeEndpoint?.url === ep.url && this.activeEndpoint?.token === ep.token) {
          this.invalidateCache();
        }
        if (err instanceof TypeError) {
          if (hasFallback) {
            lastError = err;
            continue;
          }
          if (!triedFreshRefresh) {
            triedFreshRefresh = true;
            const fresh = this.resolveCandidates(true);
            if (fresh.some((f) => f.url !== ep.url || f.token !== ep.token)) {
              candidates = fresh;
              i = -1;
              continue;
            }
          }
          throw new Error("Desktop browser bridge is unavailable", { cause: err });
        }
        throw err;
      }
    }
    throw lastError ?? new Error("Desktop browser bridge is unavailable");
  }

  hasLiveSession(sessionId: string): boolean {
    return (
      this.attachedSessions.has(sessionId) &&
      this.activeEndpoint !== null &&
      Date.now() - this.lastHealthOkAt < BRIDGE_HEALTH_CACHE_TTL_MS * 10
    );
  }

  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    if (this.activeEndpoint && Date.now() - this.lastHealthOkAt < BRIDGE_HEALTH_CACHE_TTL_MS) {
      return true;
    }
    const candidates = this.resolveCandidates(true);
    if (candidates.length === 0) return false;
    for (const ep of candidates) {
      if (signal?.aborted) return false;
      try {
        const res = await fetch(`${ep.url}/health`, {
          headers: { authorization: `Bearer ${ep.token}` },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(800)]) : AbortSignal.timeout(800),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) {
          this.activeEndpoint = ep;
          this.lastHealthOkAt = Date.now();
          return true;
        }
      } catch {
        // Try next candidate (e.g. stale env port -> live Desktop bridge marker).
      }
      if (this.activeEndpoint?.url === ep.url && this.activeEndpoint?.token === ep.token) {
        this.invalidateCache();
      }
    }
    return false;
  }

  async ensureSession(
    sessionId: string,
    options: { profileId: string; url?: string; viewport?: BrowserDriverViewportSpec },
    signal?: AbortSignal,
  ): Promise<BrowserDriverNavResult> {
    const res = await this.request<BrowserDriverNavResult>("/session/ensure", { sessionId, ...options }, signal);
    this.attachedSessions.add(sessionId);
    return res;
  }

  navigate(sessionId: string, url: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    return this.request("/session/navigate", { sessionId, url }, signal);
  }

  back(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    return this.request("/session/back", { sessionId }, signal);
  }

  forward(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    return this.request("/session/forward", { sessionId }, signal);
  }

  reload(sessionId: string, options?: { hard?: boolean }, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    return this.request("/session/reload", { sessionId, hard: options?.hard === true }, signal);
  }

  snapshot(
    sessionId: string,
    options: {
      interactiveOnly?: boolean;
      selector?: string;
      maxNodes?: number;
      screenshot?: "none" | "jpeg" | "png";
      fullPage?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrowserDriverSnapshotRaw> {
    return this.request("/session/snapshot", { sessionId, ...options }, signal);
  }

  act(
    sessionId: string,
    input: Pick<BrowserActInput, "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY">,
    options?: { blockPasswordFields?: boolean },
    signal?: AbortSignal,
  ): Promise<BrowserDriverActResult> {
    return this.request("/session/act", { sessionId, input, options }, signal);
  }

  evaluate(sessionId: string, expression: string, signal?: AbortSignal): Promise<BrowserEvalResult> {
    return this.request("/session/eval", { sessionId, expression }, signal);
  }

  async consoleLogs(
    sessionId: string,
    options?: { level?: string; tail?: number; since?: number },
    signal?: AbortSignal,
  ): Promise<BrowserConsoleEntry[]> {
    const res = await this.request<{ entries: BrowserConsoleEntry[] }>(
      "/session/console",
      { sessionId, ...(options ?? {}) },
      signal,
    );
    return res.entries ?? [];
  }

  async networkLogs(
    sessionId: string,
    options?: { failedOnly?: boolean; tail?: number; since?: number },
    signal?: AbortSignal,
  ): Promise<BrowserNetworkEntry[]> {
    const res = await this.request<{ entries: BrowserNetworkEntry[] }>(
      "/session/network",
      { sessionId, ...(options ?? {}) },
      signal,
    );
    return res.entries ?? [];
  }

  async setViewport(sessionId: string, spec: BrowserDriverViewportSpec, signal?: AbortSignal): Promise<void> {
    await this.request("/session/viewport", { sessionId, spec }, signal);
  }

  screenshot(
    sessionId: string,
    options?: { format?: "jpeg" | "png"; fullPage?: boolean; quality?: number; maxWidth?: number; maxHeight?: number },
    signal?: AbortSignal,
  ): Promise<{
    base64: string;
    mime: string;
    width?: number;
    height?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    hash?: string;
  }> {
    return this.request("/session/screenshot", { sessionId, ...(options ?? {}) }, signal);
  }

  async subscribeScreencast(
    sessionId: string,
    options: { quality?: number; maxWidth?: number; maxHeight?: number; displayHz?: () => 60 | 90 | 120 },
    onFrame: (frame: BrowserScreencastFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<() => void> {
    let candidates = this.resolveCandidates();
    if (candidates.length === 0) candidates = this.resolveCandidates(true);
    const ep = candidates[0];
    if (!ep) throw new Error("Desktop browser bridge is unavailable");

    const ac = new AbortController();
    const onOuterAbort = () => ac.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    const streamId = randomUUID();
    const res = await fetch(`${ep.url}/session/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ep.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId,
        streamId,
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
      }),
      signal: ac.signal,
    });
    if (!res.ok || !res.body || res.headers.get("content-type") !== BROWSER_STREAM_TYPE) {
      await res.body?.cancel().catch(() => {});
      signal?.removeEventListener("abort", onOuterAbort);
      throw new Error(`Desktop frame subscription stream unavailable (${res.status})`);
    }

    const reader = res.body.getReader();
    const parser = new BrowserFrameReader();
    let rate = 60;
    let updating = false;
    const updateRate = () => {
      const next = options.displayHz?.() ?? 60;
      if (rate === next || updating) return;
      rate = next;
      updating = true;
      // Only update on a refresh-rate transition. Older bridges simply ignore the hint.
      void fetch(`${ep.url}/session/stream-rate`, {
        method: "POST",
        headers: { authorization: `Bearer ${ep.token}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId, streamId, displayHz: next }),
        signal: AbortSignal.any([ac.signal, AbortSignal.timeout(2000)]),
      })
        .then((response) => response.body?.cancel())
        .catch(() => {})
        .finally(() => {
          updating = false;
        });
    };
    void (async () => {
      try {
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done || ac.signal.aborted) break;
          if (!value || value.byteLength === 0) continue;
          parser.push(value, (jpeg, viewportWidth, viewportHeight) => {
            if (ac.signal.aborted || jpeg.byteLength === 0) return;
            updateRate();
            const dims = probeImageDimensionsFromBytes(jpeg, "image/jpeg");
            onFrame({
              dataBase64: "",
              jpeg,
              mime: "image/jpeg",
              width: dims?.width ?? viewportWidth,
              height: dims?.height ?? viewportHeight,
              viewportWidth: viewportWidth || dims?.width || 0,
              viewportHeight: viewportHeight || dims?.height || 0,
              timestamp: Date.now(),
            });
          });
        }
      } catch {
        // Closed or aborted cleanly.
      } finally {
        signal?.removeEventListener("abort", onOuterAbort);
        await reader.cancel().catch(() => {});
      }
    })();

    return () => {
      ac.abort();
      signal?.removeEventListener("abort", onOuterAbort);
      void reader.cancel().catch(() => {});
    };
  }

  async dispatchRawInput(sessionId: string, action: BrowserRawInputAction, signal?: AbortSignal): Promise<void> {
    await this.request("/session/input", { sessionId, action }, signal);
  }

  waitFor(sessionId: string, input: BrowserWaitInput, signal?: AbortSignal): Promise<BrowserDriverWaitResult> {
    const reqTimeoutMs = Math.max(30_000, Math.min(130_000, (input.timeoutMs ?? 15_000) + 10_000));
    return this.request("/session/wait", { sessionId, input }, signal, reqTimeoutMs);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.attachedSessions.delete(sessionId);
    await this.request("/session/close", { sessionId }, undefined, 2_000).catch(() => {});
  }

  async reconcileOffscreen(activeSessionIds: readonly string[], signal?: AbortSignal): Promise<void> {
    const keep = new Set(activeSessionIds);
    for (const sid of [...this.attachedSessions]) {
      if (!keep.has(sid)) this.attachedSessions.delete(sid);
    }
    await this.request("/sessions/reconcile", { activeSessionIds }, signal, 3_000).catch(() => {});
  }

  async shutdown(): Promise<void> {
    this.attachedSessions.clear();
    // Close any Host-owned offscreen BrowserWindows in Desktop so restarts/shutdowns never leak them.
    await this.request("/sessions/close-offscreen", {}, undefined, 1_500).catch(() => {});
    this.invalidateCache();
  }
}

// ── 2. Headless System Chromium CDP Fallback Driver ────────────────────────────

export function headlessBrowserEnv(exe: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = stripHostInternalChildEnv(env);
  // Snap registers its scope with systemd --user. The private Xvfb bus has
  // no user manager. Let snap discover the user bus through XDG_RUNTIME_DIR
  // without changing the Host or the other desktop applications.
  if (
    env.RAMULUS_VIRTUAL_DESKTOP === "1" &&
    (exe === "/snap/bin/chromium" || (exe === "/usr/bin/chromium-browser" && existsSync("/snap/bin/chromium"))) &&
    env.XDG_RUNTIME_DIR &&
    existsSync(join(env.XDG_RUNTIME_DIR, "bus"))
  )
    delete child.DBUS_SESSION_BUS_ADDRESS;
  return child;
}

class CdpConnection {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
            else entry.resolve(msg.result ?? {});
          }
        } else if (typeof msg.method === "string") {
          for (const fn of this.listeners) fn(msg.method, msg.params ?? {}, msg.sessionId);
        }
      } catch {
        // Ignore malformed CDP message.
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(new Error("CDP connection closed"));
      this.pending.clear();
      for (const fn of [...this.closeListeners]) {
        try {
          fn();
        } catch {
          // isolate close listener errors
        }
      }
      this.closeListeners.clear();
    });
  }

  static connect(wsUrl: string, signal?: AbortSignal): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const onAbort = () => {
        try {
          ws.close();
        } catch {}
        reject(new Error("CDP connection aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener(
        "open",
        () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(new CdpConnection(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          signal?.removeEventListener("abort", onAbort);
          reject(new Error(`Failed to connect CDP WebSocket at ${wsUrl}`));
        },
        { once: true },
      );
    });
  }

  onEvent(fn: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onClose(fn: () => void): () => void {
    if (this.closed) {
      fn();
      return () => {};
    }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    cdpSessionId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP call ${method} timed out`));
      }, 20_000);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        if (this.pending.delete(id)) reject(new Error(`CDP call ${method} aborted`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(cdpSessionId ? { sessionId: cdpSessionId } : {}) }));
      } catch {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.reject(new Error("CDP connection closed"));
        }
      }
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

interface HeadlessPageHandle {
  sessionId: string;
  profileId: string;
  targetId: string;
  cdpSessionId: string;
  viewportWidth: number;
  viewportHeight: number;
  consoleEntries: BrowserConsoleEntry[];
  networkEntries: BrowserNetworkEntry[];
  networkByReqId: Map<string, BrowserNetworkEntry>;
  screencastListeners: Set<(frame: BrowserScreencastFrame) => boolean | undefined>;
  screencastActive: boolean;
  screencastStart?: Promise<unknown>;
  consoleSeq: number;
  networkSeq: number;
}

const CDP_SPECIAL_KEYS: Record<string, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

function cdpModifiersBitmask(mods: readonly string[] | undefined): number {
  let mask = 0;
  for (const m of mods ?? []) {
    if (m === "alt") mask |= 1;
    else if (m === "ctrl") mask |= 2;
    else if (m === "meta") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

export interface HeadlessProcessHandle {
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "error", listener: (err: Error) => void): unknown;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type HeadlessProcessLauncher = (spec: {
  binary: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: false;
  output: false;
  background: false;
}) => HeadlessProcessHandle;

interface ProfileBrowserProcess {
  profileId: string;
  child: HeadlessProcessHandle;
  cdp: CdpConnection;
  unsubscribe: () => void;
}

const MAX_LOG_RING = 200;

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export function isSameLocalHostname(lockHost: string, currentHost: string): boolean {
  if (lockHost === currentHost) return true;
  const normalize = (name: string) =>
    name
      .trim()
      .toLowerCase()
      .replace(/\.local$/i, "");
  const a = normalize(lockHost);
  const b = normalize(currentHost);
  return a.length > 0 && a === b;
}

function formatHeadlessEarlyExit(code: number | null, signal: NodeJS.Signals | null, stderrBuf: string): string {
  const details = [`code=${code}`];
  if (signal) details.push(`signal=${signal}`);
  const tail = stderrBuf.trim().slice(-300).replace(/\s+/g, " ");
  return tail
    ? `Headless browser exited early (${details.join(", ")}): ${tail}`
    : `Headless browser exited early (${details.join(", ")})`;
}

function cleanStaleSingletonLock(userDataDir: string): void {
  if (process.platform === "win32") return;
  const lockPath = join(userDataDir, "SingletonLock");
  try {
    const target = readlinkSync(lockPath);
    const dash = target.lastIndexOf("-");
    if (dash <= 0) return;
    const lockHost = target.slice(0, dash);
    const pid = Number.parseInt(target.slice(dash + 1), 10);
    if (!Number.isInteger(pid) || pid <= 0 || !isSameLocalHostname(lockHost, hostname())) return;
    try {
      process.kill(pid, 0);
      // Owning Chrome process is still alive — do not touch lock.
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ESRCH") return;
    }
    rmSync(lockPath, { force: true });
    rmSync(join(userDataDir, "SingletonSocket"), { force: true });
    rmSync(join(userDataDir, "SingletonCookie"), { force: true });
  } catch {
    // No SingletonLock or not a symlink — nothing to clean.
  }
}

export const DEFAULT_BROWSER_DISK_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_BROWSER_MEDIA_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_STARTUP_STDERR_CHARS = 16_384;
const EXIT_STDERR_FLUSH_GRACE_MS = 250;

export class HeadlessCdpDriver implements BrowserDriver {
  readonly kind: BrowserBackendKind = "headless_cdp";
  private readonly profilesDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private sessionLauncher: HeadlessProcessLauncher | undefined;
  private readonly browsers = new Map<string, ProfileBrowserProcess>();
  private readonly pages = new Map<string, HeadlessPageHandle>();
  private readonly pagesByCdpSessionId = new Map<string, HeadlessPageHandle>();
  private readonly launching = new Map<string, Promise<ProfileBrowserProcess>>();
  private cachedExecutable: string | null | undefined = undefined;
  private shuttingDown = false;
  private readonly shutdownAbort = new AbortController();

  constructor(options: { dataDir: string; env?: NodeJS.ProcessEnv; sessionLauncher?: HeadlessProcessLauncher }) {
    this.profilesDir = join(options.dataDir, "browser-profiles");
    this.env = options.env ?? process.env;
    this.sessionLauncher = options.sessionLauncher;
  }

  setSessionLauncher(launcher: HeadlessProcessLauncher | undefined): void {
    this.sessionLauncher = launcher;
  }

  private isProcessAlive(proc: ProfileBrowserProcess): boolean {
    return !proc.cdp.isClosed() && !proc.child.killed && proc.child.exitCode === null && proc.child.signalCode === null;
  }

  private buildLaunchArgs(userDataDir: string): string[] {
    return [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-gpu-sandbox",
      `--disk-cache-size=${DEFAULT_BROWSER_DISK_CACHE_BYTES}`,
      `--media-cache-size=${DEFAULT_BROWSER_MEDIA_CACHE_BYTES}`,
      "about:blank",
    ];
  }

  private resolveUserDataDir(profileId: string): string {
    const safe = profileId.replace(/[^a-z0-9_-]/gi, "_").slice(0, 32) || "default";
    return join(this.profilesDir, safe);
  }

  executablePath(refresh = false): string | null {
    // A long-running server can acquire Chromium after startup. Keep the
    // successful path for hot operations, and always retry a previous miss.
    if (!refresh && this.cachedExecutable) return this.cachedExecutable;
    this.cachedExecutable = findHeadlessBrowserExecutable(this.env);
    return this.cachedExecutable;
  }

  hasLiveSession(sessionId: string): boolean {
    const page = this.pages.get(sessionId);
    if (!page) return false;
    const proc = this.browsers.get(page.profileId);
    return Boolean(proc && this.isProcessAlive(proc));
  }

  async isAvailable(): Promise<boolean> {
    return this.executablePath() !== null;
  }

  private async ensureBrowserForProfile(profileId: string, signal?: AbortSignal): Promise<ProfileBrowserProcess> {
    if (this.shuttingDown) throw new Error("Browser driver is shutting down");
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    const existing = this.browsers.get(profileId);
    if (existing) {
      if (this.isProcessAlive(existing)) return existing;
      this.cleanupProfileProcess(profileId, existing);
    }
    const inflight = this.launching.get(profileId);
    if (inflight) return raceAbort(inflight, signal);

    const task = (async (): Promise<ProfileBrowserProcess> => {
      const exe = this.executablePath();
      if (!exe) throw new Error("No Chromium/Chrome/Edge executable found for browser backend");
      const userDataDir = this.resolveUserDataDir(profileId);
      mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      cleanStaleSingletonLock(userDataDir);

      const args = this.buildLaunchArgs(userDataDir);
      const childEnv = headlessBrowserEnv(exe, this.env);
      const child: HeadlessProcessHandle = this.sessionLauncher
        ? this.sessionLauncher({
            binary: exe,
            args,
            cwd: userDataDir,
            env: childEnv,
            input: false,
            output: false,
            background: false,
          })
        : spawn(exe, args, {
            cwd: userDataDir,
            env: childEnv,
            stdio: ["ignore", "ignore", "pipe"],
          });

      const killChildForcefully = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill("SIGTERM");
        } catch {}
        const sigkillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, 2_000);
        sigkillTimer.unref?.();
      };

      const waitChildExit = () =>
        child.exitCode !== null || child.signalCode !== null
          ? Promise.resolve()
          : new Promise<void>((resolveExit) => {
              let doneCalled = false;
              const done = () => {
                if (doneCalled) return;
                doneCalled = true;
                clearTimeout(sigkillTimer);
                child.off("exit", done);
                child.off("close", done);
                child.off("error", done);
                resolveExit();
              };
              const sigkillTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                  try {
                    child.kill("SIGKILL");
                  } catch {}
                }
                done();
              }, 2_000);
              sigkillTimer.unref?.();
              child.once("exit", done);
              child.once("close", done);
              child.once("error", done);
            });

      let cdp: CdpConnection | null = null;
      let procRef: ProfileBrowserProcess | null = null;
      let exitedPostStartup = false;
      const onPostStartupClosed = () => {
        exitedPostStartup = true;
        if (procRef) {
          this.cleanupProfileProcess(profileId, procRef);
        }
      };
      try {
        const wsUrl = await new Promise<string>((resolve, reject) => {
          let stderrBuf = "";
          let settled = false;
          let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
          let exitGraceTimer: NodeJS.Timeout | null = null;

          const cleanupStartupListeners = () => {
            clearTimeout(timer);
            if (exitGraceTimer !== null) {
              clearTimeout(exitGraceTimer);
              exitGraceTimer = null;
            }
            this.shutdownAbort.signal.removeEventListener("abort", onShutdownAbort);
            child.stderr?.off("data", onData);
            child.off("error", onError);
            child.off("exit", onExit);
            child.off("close", onClose);
          };

          const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            // Keep a non-throwing error listener attached before removing startup listeners
            // so late async socket/spawn errors never surface as uncaught exceptions.
            child.on("error", onPostStartupClosed);
            cleanupStartupListeners();
            reject(err);
          };

          const onShutdownAbort = () => {
            finishReject(new Error("Browser driver shut down during launch"));
          };

          const timer = setTimeout(() => {
            killChildForcefully();
            finishReject(
              new Error(`Timed out waiting for headless browser DevTools endpoint (${stderrBuf.trim().slice(-300)})`),
            );
          }, 12_000);
          timer.unref?.();

          const onData = (chunk: Buffer) => {
            stderrBuf += chunk.toString("utf8");
            if (stderrBuf.length > MAX_STARTUP_STDERR_CHARS) {
              stderrBuf = stderrBuf.slice(-MAX_STARTUP_STDERR_CHARS);
            }
            const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
            if (match?.[1] && !settled) {
              settled = true;
              child.on("error", onPostStartupClosed);
              child.once("exit", onPostStartupClosed);
              child.once("close", onPostStartupClosed);
              cleanupStartupListeners();
              child.stderr?.resume();
              resolve(match[1]);
            }
          };

          const onError = (err: Error) => {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              this.cachedExecutable = undefined;
            }
            finishReject(err);
          };

          const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
            exitInfo = { code, signal: sig };
            if (settled || exitGraceTimer !== null) return;
            // Wait briefly for stderr to finish draining before rejecting so diagnostics include Chrome output.
            exitGraceTimer = setTimeout(() => {
              finishReject(new Error(formatHeadlessEarlyExit(code, sig, stderrBuf)));
            }, EXIT_STDERR_FLUSH_GRACE_MS);
            exitGraceTimer.unref?.();
          };

          const onClose = (code: number | null, sig: NodeJS.Signals | null) => {
            const finalCode = exitInfo ? exitInfo.code : code;
            const finalSignal = exitInfo ? exitInfo.signal : sig;
            finishReject(new Error(formatHeadlessEarlyExit(finalCode, finalSignal, stderrBuf)));
          };

          if (this.shutdownAbort.signal.aborted) {
            onShutdownAbort();
            return;
          }
          this.shutdownAbort.signal.addEventListener("abort", onShutdownAbort, { once: true });
          child.stderr?.on("data", onData);
          child.once("error", onError);
          child.once("exit", onExit);
          child.once("close", onClose);
        });

        // Connect using a bounded internal timeout (decoupled from any single caller's AbortSignal
        // so one aborted caller never poisons concurrent waiters or leaks the spawned Chrome child).
        cdp = await CdpConnection.connect(
          wsUrl,
          AbortSignal.any([this.shutdownAbort.signal, AbortSignal.timeout(8_000)]),
        );
        if (this.shuttingDown || exitedPostStartup) {
          cdp.close();
          throw new Error(
            this.shuttingDown
              ? "Browser driver shut down during launch"
              : formatHeadlessEarlyExit(child.exitCode, child.signalCode, ""),
          );
        }
      } catch (err) {
        cdp?.close();
        if (this.shuttingDown) {
          const exitPromise = waitChildExit();
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGTERM");
            } catch {}
          }
          await exitPromise;
        } else {
          killChildForcefully();
        }
        throw err;
      }

      const unsubscribe = cdp.onEvent((method, params, cdpSid) => {
        if (!cdpSid) return;
        const page = this.pagesByCdpSessionId.get(cdpSid);
        if (!page) return;
        if (method === "Page.screencastFrame") {
          const ackId = typeof params.sessionId === "number" ? params.sessionId : null;
          const data = typeof params.data === "string" ? params.data : "";
          const meta = (params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number; timestamp?: number };
          let allBackpressured = page.screencastListeners.size > 0;
          if (data && page.screencastListeners.size > 0) {
            const frame: BrowserScreencastFrame = {
              dataBase64: data,
              mime: "image/jpeg",
              width: Math.round(meta.deviceWidth || page.viewportWidth || 1440),
              height: Math.round(meta.deviceHeight || page.viewportHeight || 900),
              timestamp: typeof meta.timestamp === "number" ? Math.round(meta.timestamp * 1000) : Date.now(),
            };
            for (const listener of page.screencastListeners) {
              try {
                if (listener(frame) !== false) allBackpressured = false;
              } catch {
                // isolate listener errors
              }
            }
          }
          if (ackId !== null) {
            const sendAck = () => {
              void cdp.send("Page.screencastFrameAck", { sessionId: ackId }, cdpSid).catch(() => {});
            };
            if (allBackpressured) {
              // Pace Chrome's screencast capture when downstream WebSocket buffer is congested.
              const t = setTimeout(sendAck, 60);
              t.unref?.();
            } else {
              sendAck();
            }
          }
          return;
        }
        if (method === "Runtime.consoleAPICalled") {
          const rawType = String(params.type ?? "log");
          const level =
            rawType === "warning"
              ? "warn"
              : rawType === "error" || rawType === "assert"
                ? "error"
                : rawType === "info"
                  ? "info"
                  : rawType === "debug"
                    ? "debug"
                    : "log";
          const args = Array.isArray(params.args)
            ? (params.args as Array<{ value?: unknown; description?: string }>)
            : [];
          const text = args.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? ""))).join(" ");
          page.consoleSeq += 1;
          page.consoleEntries.push({
            seq: page.consoleSeq,
            timestamp: Date.now(),
            level,
            text: text.slice(0, 1200),
            url: null,
            lineNumber: null,
          });
          if (page.consoleEntries.length > MAX_LOG_RING) page.consoleEntries.shift();
        } else if (method === "Runtime.exceptionThrown") {
          const details = params.exceptionDetails as
            | { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } }
            | undefined;
          const text = details?.exception?.description || details?.text || "Uncaught exception";
          page.consoleSeq += 1;
          page.consoleEntries.push({
            seq: page.consoleSeq,
            timestamp: Date.now(),
            level: "error",
            text: text.slice(0, 1200),
            url: details?.url ?? null,
            lineNumber: typeof details?.lineNumber === "number" ? details.lineNumber : null,
          });
          if (page.consoleEntries.length > MAX_LOG_RING) page.consoleEntries.shift();
        } else if (method === "Network.requestWillBeSent") {
          const requestId = String(params.requestId ?? "");
          const req = params.request as { url?: string; method?: string } | undefined;
          if (!requestId || !req?.url) return;
          page.networkSeq += 1;
          const entry: BrowserNetworkEntry = {
            seq: page.networkSeq,
            requestId,
            timestamp: Date.now(),
            method: req.method || "GET",
            url: req.url,
            resourceType: typeof params.type === "string" ? params.type : null,
            status: null,
            statusText: null,
            failed: false,
            errorText: null,
            durationMs: null,
          };
          page.networkByReqId.set(requestId, entry);
          page.networkEntries.push(entry);
          if (page.networkEntries.length > MAX_LOG_RING) {
            const dropped = page.networkEntries.shift();
            if (dropped) page.networkByReqId.delete(dropped.requestId);
          }
        } else if (method === "Network.responseReceived") {
          const requestId = String(params.requestId ?? "");
          const res = params.response as { status?: number; statusText?: string } | undefined;
          const entry = page.networkByReqId.get(requestId);
          if (entry && res) {
            entry.status = typeof res.status === "number" ? res.status : null;
            entry.statusText = typeof res.statusText === "string" ? res.statusText : null;
            entry.failed = entry.status !== null && entry.status >= 400;
            entry.durationMs = Math.max(0, Date.now() - entry.timestamp);
          }
        } else if (method === "Network.loadingFailed") {
          const requestId = String(params.requestId ?? "");
          const entry = page.networkByReqId.get(requestId);
          if (entry) {
            entry.failed = true;
            entry.errorText = typeof params.errorText === "string" ? params.errorText : "Failed";
            entry.durationMs = Math.max(0, Date.now() - entry.timestamp);
          }
        }
      });

      const proc: ProfileBrowserProcess = { profileId, child, cdp, unsubscribe };
      procRef = proc;
      this.browsers.set(profileId, proc);
      cdp.onClose(() => {
        this.cleanupProfileProcess(profileId, proc);
      });
      if (exitedPostStartup || cdp.isClosed()) {
        this.cleanupProfileProcess(profileId, proc);
        throw new Error(formatHeadlessEarlyExit(child.exitCode, child.signalCode, ""));
      }
      return proc;
    })().finally(() => {
      this.launching.delete(profileId);
    });
    // Prevent an unhandled rejection if all callers abort before the shared launch task settles.
    task.catch(() => {});
    this.launching.set(profileId, task);
    return raceAbort(task, signal);
  }

  private cleanupProfileProcess(profileId: string, proc: ProfileBrowserProcess): void {
    proc.unsubscribe();
    proc.cdp.close();
    if (this.browsers.get(profileId) === proc) {
      this.browsers.delete(profileId);
    }
    for (const [sid, p] of [...this.pages.entries()]) {
      if (p.profileId === profileId) {
        this.pages.delete(sid);
        this.pagesByCdpSessionId.delete(p.cdpSessionId);
      }
    }
  }

  private getPageOrThrow(sessionId: string): { page: HeadlessPageHandle; proc: ProfileBrowserProcess } {
    const page = this.pages.get(sessionId);
    if (!page) throw new Error(`Headless browser page ${sessionId} is not active`);
    const proc = this.browsers.get(page.profileId);
    if (!proc) throw new Error(`Headless browser process for profile ${page.profileId} is not active`);
    return { page, proc };
  }

  private async evalJson<T>(sessionId: string, expression: string, signal?: AbortSignal): Promise<T> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const res = await proc.cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      page.cdpSessionId,
      signal,
    );
    const exc = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exc) {
      throw new Error(exc.exception?.description || exc.text || "JavaScript evaluation failed");
    }
    const result = res.result as { value?: unknown } | undefined;
    return result?.value as T;
  }

  private async readNavState(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const hist = (await proc.cdp
      .send("Page.getNavigationHistory", {}, page.cdpSessionId, signal)
      .catch(() => ({}))) as Record<string, unknown>;
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? (hist.entries as Array<{ url?: string; title?: string }>) : [];
    const cur = entries[idx];
    const docMeta = await this.evalJson<{ url: string; title: string }>(
      sessionId,
      `({ url: location.href, title: document.title || "" })`,
      signal,
    ).catch(() => ({ url: cur?.url ?? "", title: cur?.title ?? "" }));
    return {
      url: docMeta.url === "about:blank" ? "" : docMeta.url,
      title: docMeta.title,
      canGoBack: idx > 0,
      canGoForward: idx < entries.length - 1,
      loading: false,
    };
  }

  async ensureSession(
    sessionId: string,
    options: {
      profileId: string;
      url?: string;
      viewport?: BrowserDriverViewportSpec;
    },
    signal?: AbortSignal,
  ): Promise<BrowserDriverNavResult> {
    let existing = this.pages.get(sessionId);
    const existingProc = existing ? this.browsers.get(existing.profileId) : undefined;
    let created = false;
    if (!existing || !existingProc || !this.isProcessAlive(existingProc)) {
      const proc = await this.ensureBrowserForProfile(options.profileId, signal);
      const createdTarget = await proc.cdp.send("Target.createTarget", { url: "about:blank" }, undefined, signal);
      const targetId = String(createdTarget.targetId ?? "");
      let cdpSessionId = "";
      try {
        const attached = await proc.cdp.send("Target.attachToTarget", { targetId, flatten: true }, undefined, signal);
        cdpSessionId = String(attached.sessionId ?? "");
        await Promise.all([
          proc.cdp.send("Page.enable", {}, cdpSessionId, signal),
          proc.cdp.send("Runtime.enable", {}, cdpSessionId, signal),
          proc.cdp.send("Network.enable", {}, cdpSessionId, signal),
        ]);
      } catch (err) {
        if (targetId) {
          await proc.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        }
        const hasRemaining = [...this.pages.values()].some((p) => p.profileId === proc.profileId);
        if (!hasRemaining && this.browsers.get(proc.profileId) === proc) {
          this.browsers.delete(proc.profileId);
          await this.terminateBrowserProcess(proc).catch(() => {});
        }
        throw err;
      }
      const initDims = options.viewport ? resolveViewportPixels(options.viewport) : null;
      existing = {
        sessionId,
        profileId: options.profileId,
        targetId,
        cdpSessionId,
        viewportWidth: initDims?.width ?? 1440,
        viewportHeight: initDims?.height ?? 900,
        consoleEntries: [],
        networkEntries: [],
        networkByReqId: new Map(),
        screencastListeners: new Set(),
        screencastActive: false,
        consoleSeq: 0,
        networkSeq: 0,
      };
      this.pages.set(sessionId, existing);
      this.pagesByCdpSessionId.set(cdpSessionId, existing);
      created = true;
    }
    if (created && options.viewport) {
      await this.setViewport(sessionId, options.viewport, signal);
    }
    if (created && options.url) {
      return this.navigate(sessionId, options.url, signal);
    }
    return this.readNavState(sessionId, signal);
  }

  async navigate(sessionId: string, url: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    let mainFrameId: string | null = null;
    let settled = false;
    let finishWait = () => {};
    const loadDone = new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const onAbort = () => done();
      const off = proc.cdp.onEvent((method, params, sid) => {
        if (sid !== page.cdpSessionId) return;
        if (method === "Page.loadEventFired") {
          done();
        } else if (method === "Page.frameStoppedLoading") {
          const fid = typeof params.frameId === "string" ? params.frameId : null;
          if (!mainFrameId || !fid || fid === mainFrameId) done();
        }
      });
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        off();
        resolve();
      };
      finishWait = done;
      if (signal?.aborted) {
        done();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(done, 8_000);
      timer.unref?.();
    });
    try {
      const navRes = await proc.cdp.send("Page.navigate", { url }, page.cdpSessionId, signal);
      if (typeof navRes.errorText === "string" && navRes.errorText) {
        finishWait();
        throw new Error(`Navigation failed: ${navRes.errorText}`);
      }
      if (typeof navRes.frameId === "string" && navRes.frameId) {
        mainFrameId = navRes.frameId;
      }
      // Same-document / hash navigations return without loaderId and do not emit Page.loadEventFired.
      if (!navRes.loaderId) {
        finishWait();
      } else {
        await loadDone;
      }
    } catch (err) {
      finishWait();
      throw err;
    }
    return this.readNavState(sessionId, signal);
  }

  async back(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const hist = await proc.cdp.send("Page.getNavigationHistory", {}, page.cdpSessionId, signal);
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? (hist.entries as Array<{ id: number }>) : [];
    const target = entries[idx - 1];
    if (target) {
      await proc.cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }, page.cdpSessionId, signal);
    }
    return this.readNavState(sessionId, signal);
  }

  async forward(sessionId: string, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const hist = await proc.cdp.send("Page.getNavigationHistory", {}, page.cdpSessionId, signal);
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? (hist.entries as Array<{ id: number }>) : [];
    const target = entries[idx + 1];
    if (target) {
      await proc.cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }, page.cdpSessionId, signal);
    }
    return this.readNavState(sessionId, signal);
  }

  async reload(sessionId: string, options?: { hard?: boolean }, signal?: AbortSignal): Promise<BrowserDriverNavResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    await proc.cdp.send("Page.reload", { ignoreCache: options?.hard === true }, page.cdpSessionId, signal);
    return this.readNavState(sessionId, signal);
  }

  async snapshot(
    sessionId: string,
    options: {
      interactiveOnly?: boolean;
      selector?: string;
      maxNodes?: number;
      screenshot?: "none" | "jpeg" | "png";
      fullPage?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrowserDriverSnapshotRaw> {
    const script = buildBrowserSnapshotScript({
      ...(options.interactiveOnly !== undefined ? { interactiveOnly: options.interactiveOnly } : {}),
      ...(options.selector !== undefined ? { selector: options.selector } : {}),
      ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
    });
    const raw = await this.evalJson<BrowserDriverSnapshotRaw>(sessionId, script, signal);
    let screenshotBase64: string | null = null;
    let screenshotMime: string | null = null;
    if (options.screenshot && options.screenshot !== "none") {
      const shot = await this.screenshot(
        sessionId,
        {
          format: options.screenshot,
          ...(options.fullPage !== undefined ? { fullPage: options.fullPage } : {}),
        },
        signal,
      );
      screenshotBase64 = shot.base64;
      screenshotMime = shot.mime;
    }
    const page = this.pages.get(sessionId);
    let consoleErrorCount = 0;
    let networkErrorCount = 0;
    if (page) {
      for (const c of page.consoleEntries) {
        if (c.level === "error") consoleErrorCount += 1;
      }
      for (const n of page.networkEntries) {
        if (n.failed) networkErrorCount += 1;
      }
    }
    return {
      ...raw,
      consoleErrorCount,
      networkErrorCount,
      ...(screenshotBase64 ? { screenshotBase64, screenshotMime } : {}),
    };
  }

  act(
    sessionId: string,
    input: Pick<BrowserActInput, "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY">,
    options?: { blockPasswordFields?: boolean },
    signal?: AbortSignal,
  ): Promise<BrowserDriverActResult> {
    return this.evalJson<BrowserDriverActResult>(sessionId, buildBrowserActScript(input, options), signal);
  }

  async evaluate(sessionId: string, expression: string, signal?: AbortSignal): Promise<BrowserEvalResult> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const res = await proc.cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      page.cdpSessionId,
      signal,
    );
    const exc = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exc) {
      throw new Error(exc.exception?.description || exc.text || "JavaScript evaluation error");
    }
    const result = res.result as { value?: unknown; type?: string } | undefined;
    return { ok: true, value: result?.value ?? null, type: result?.type ?? typeof result?.value };
  }

  async consoleLogs(
    sessionId: string,
    options?: { level?: string; tail?: number; since?: number },
  ): Promise<BrowserConsoleEntry[]> {
    const page = this.pages.get(sessionId);
    if (!page) return [];
    let items = page.consoleEntries;
    const since = options?.since;
    if (since !== undefined) items = items.filter((e) => e.seq > since);
    if (options?.level && options.level !== "all") items = items.filter((e) => e.level === options.level);
    if (options?.tail && options.tail > 0) items = items.slice(-options.tail);
    return items;
  }

  async networkLogs(
    sessionId: string,
    options?: { failedOnly?: boolean; tail?: number; since?: number },
  ): Promise<BrowserNetworkEntry[]> {
    const page = this.pages.get(sessionId);
    if (!page) return [];
    let items = page.networkEntries;
    const since = options?.since;
    if (since !== undefined) items = items.filter((e) => e.seq > since);
    if (options?.failedOnly) items = items.filter((e) => e.failed);
    if (options?.tail && options.tail > 0) items = items.slice(-options.tail);
    return items;
  }

  async setViewport(sessionId: string, spec: BrowserDriverViewportSpec, signal?: AbortSignal): Promise<void> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const dims = resolveViewportPixels(spec) ?? { width: 1440, height: 900 };
    page.viewportWidth = dims.width;
    page.viewportHeight = dims.height;
    await proc.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: dims.width,
        height: dims.height,
        deviceScaleFactor: 1,
        mobile: spec.viewport === "phone" || spec.viewport === "tablet",
      },
      page.cdpSessionId,
      signal,
    );
    if (spec.appearance) {
      await proc.cdp.send(
        "Emulation.setEmulatedMedia",
        {
          features: spec.appearance === "system" ? [] : [{ name: "prefers-color-scheme", value: spec.appearance }],
        },
        page.cdpSessionId,
        signal,
      );
    }
  }

  async screenshot(
    sessionId: string,
    options?: { format?: "jpeg" | "png"; fullPage?: boolean; quality?: number },
    signal?: AbortSignal,
  ): Promise<{ base64: string; mime: string; viewportWidth: number; viewportHeight: number }> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const format = options?.format === "png" ? "png" : "jpeg";
    const quality =
      typeof options?.quality === "number" && Number.isFinite(options.quality)
        ? Math.max(30, Math.min(95, Math.round(options.quality)))
        : 82;
    const res = await proc.cdp.send(
      "Page.captureScreenshot",
      {
        format,
        ...(format === "jpeg" ? { quality } : {}),
        captureBeyondViewport: options?.fullPage === true,
      },
      page.cdpSessionId,
      signal,
    );
    return {
      base64: String(res.data ?? ""),
      mime: format === "png" ? "image/png" : "image/jpeg",
      viewportWidth: page.viewportWidth,
      viewportHeight: page.viewportHeight,
    };
  }

  async waitFor(sessionId: string, input: BrowserWaitInput, signal?: AbortSignal): Promise<BrowserDriverWaitResult> {
    const timeoutMs = input.timeoutMs ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    const script = buildBrowserWaitCheckScript(input);
    let last: BrowserDriverWaitResult = { matched: false, url: "", title: "" };
    while (Date.now() < deadline && !signal?.aborted) {
      last = await this.evalJson<BrowserDriverWaitResult>(sessionId, script, signal);
      if (last.matched || last.errorCode) return last;
      await new Promise((r) => setTimeout(r, 150));
    }
    return last;
  }

  async dispatchRawInput(sessionId: string, action: BrowserRawInputAction, signal?: AbortSignal): Promise<void> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    const vw = Math.max(1, page.viewportWidth || 1440);
    const vh = Math.max(1, page.viewportHeight || 900);
    const send = (method: string, params: Record<string, unknown>) =>
      proc.cdp.send(method, params, page.cdpSessionId, signal);

    switch (action.kind) {
      case "pointer_move":
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.round(action.nx * vw),
          y: Math.round(action.ny * vh),
        });
        return;
      case "pointer_down":
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: Math.round(action.nx * vw),
          y: Math.round(action.ny * vh),
          button: action.button,
          clickCount: action.clicks,
        });
        return;
      case "pointer_up":
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: Math.round(action.nx * vw),
          y: Math.round(action.ny * vh),
          button: action.button,
          clickCount: action.clicks,
        });
        return;
      case "click": {
        const x = Math.round(action.nx * vw);
        const y = Math.round(action.ny * vh);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: action.button,
          clickCount: action.clicks,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: action.button,
          clickCount: action.clicks,
        });
        return;
      }
      case "wheel":
        await send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Math.round(action.nx * vw),
          y: Math.round(action.ny * vh),
          deltaX: action.deltaX,
          deltaY: action.deltaY,
        });
        return;
      case "key_press": {
        const modifiers = cdpModifiersBitmask(action.modifiers);
        const special = CDP_SPECIAL_KEYS[action.key];
        const key = special?.key ?? action.key;
        const code = special?.code ?? (action.key.length === 1 ? `Key${action.key.toUpperCase()}` : action.key);
        const vk =
          special?.windowsVirtualKeyCode ?? (action.key.length === 1 ? action.key.toUpperCase().charCodeAt(0) : 0);
        const text = special?.text ?? (action.key.length === 1 && modifiers === 0 ? action.key : undefined);
        await send("Input.dispatchKeyEvent", {
          type: text ? "rawKeyDown" : "keyDown",
          key,
          code,
          windowsVirtualKeyCode: vk,
          modifiers,
          ...(text ? { text, unmodifiedText: text } : {}),
        });
        if (text) {
          await send("Input.dispatchKeyEvent", { type: "char", text, unmodifiedText: text, modifiers });
        }
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          windowsVirtualKeyCode: vk,
          modifiers,
        });
        return;
      }
      case "text":
        await send("Input.insertText", { text: action.text });
        return;
    }
  }

  async subscribeScreencast(
    sessionId: string,
    options: { maxWidth?: number; maxHeight?: number; quality?: number },
    onFrame: (frame: BrowserScreencastFrame) => boolean | undefined,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const { page, proc } = this.getPageOrThrow(sessionId);
    let hasLiveFrame = false;
    const live = (frame: BrowserScreencastFrame) => {
      hasLiveFrame = true;
      return onFrame(frame);
    };
    page.screencastListeners.add(live);
    if (!page.screencastActive) {
      page.screencastActive = true;
      // Startup belongs to the shared page, not the first subscriber's signal.
      page.screencastStart = proc.cdp
        .send(
          "Page.startScreencast",
          {
            format: "jpeg",
            quality: Math.max(40, Math.min(92, options.quality ?? 78)),
            maxWidth: Math.max(320, Math.min(1920, options.maxWidth ?? page.viewportWidth ?? 1280)),
            maxHeight: Math.max(240, Math.min(1200, options.maxHeight ?? page.viewportHeight ?? 900)),
            everyNthFrame: 1,
          },
          page.cdpSessionId,
        )
        .catch((error) => {
          page.screencastActive = false;
          throw error;
        });
    }
    try {
      await page.screencastStart;
    } catch (error) {
      page.screencastListeners.delete(live);
      throw error;
    }
    void this.screenshot(sessionId, { format: "jpeg" }, signal)
      .then((shot) => {
        if (!shot.base64 || hasLiveFrame || !page.screencastListeners.has(live)) return;
        onFrame({
          dataBase64: shot.base64,
          mime: shot.mime,
          width: page.viewportWidth || 1440,
          height: page.viewportHeight || 900,
          timestamp: Date.now(),
        });
      })
      .catch(() => {});

    return () => {
      page.screencastListeners.delete(live);
      if (page.screencastListeners.size === 0 && page.screencastActive) {
        page.screencastActive = false;
        void proc.cdp.send("Page.stopScreencast", {}, page.cdpSessionId).catch(() => {});
      }
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    const page = this.pages.get(sessionId);
    if (!page) return;
    page.screencastListeners.clear();
    this.pages.delete(sessionId);
    this.pagesByCdpSessionId.delete(page.cdpSessionId);
    const proc = this.browsers.get(page.profileId);
    if (proc) {
      if (page.screencastActive) {
        await proc.cdp.send("Page.stopScreencast", {}, page.cdpSessionId).catch(() => {});
      }
      await proc.cdp.send("Target.closeTarget", { targetId: page.targetId }).catch(() => {});
      const hasRemaining = [...this.pages.values()].some((p) => p.profileId === page.profileId);
      if (!hasRemaining) {
        this.browsers.delete(page.profileId);
        await this.terminateBrowserProcess(proc);
      }
    }
  }

  private async terminateBrowserProcess(proc: ProfileBrowserProcess): Promise<void> {
    const waitExit =
      proc.child.exitCode !== null || proc.child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              proc.child.off("exit", done);
              proc.child.off("close", done);
              proc.child.off("error", done);
              resolve();
            };
            const timer = setTimeout(() => {
              try {
                proc.child.kill("SIGKILL");
              } catch {}
              done();
            }, 2_000);
            timer.unref?.();
            proc.child.once("exit", done);
            proc.child.once("close", done);
            proc.child.once("error", done);
          });
    await proc.cdp.send("Browser.close", {}).catch(() => {});
    proc.unsubscribe();
    proc.cdp.close();
    if (proc.child.exitCode === null && proc.child.signalCode === null && !proc.child.killed) {
      try {
        proc.child.kill("SIGTERM");
      } catch {}
    }
    await waitExit;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownAbort.abort(new Error("Browser driver shut down during launch"));
    const inflight = [...this.launching.values()];
    if (inflight.length > 0) {
      await Promise.allSettled(inflight);
    }
    this.pages.clear();
    this.pagesByCdpSessionId.clear();
    const procs = [...this.browsers.values()];
    this.browsers.clear();
    await Promise.all(procs.map((proc) => this.terminateBrowserProcess(proc)));
  }
}
