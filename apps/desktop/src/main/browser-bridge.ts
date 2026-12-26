// Loopback-only Desktop Browser Live Bridge owned by the Electron main process.
// Exposes authenticated HTTP routes so local Host BrowserCoordinator can observe & drive
// BOTH live visible `<webview>` tabs (bound via `browserSessionId`) AND background offscreen
// Electron `BrowserWindow`s sharing the exact same `persist:ramulus-browser-<profileId>` partition.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  BROWSER_STREAM_TYPE,
  type BrowserActInput,
  type BrowserConsoleEntry,
  type BrowserNetworkEntry,
  type BrowserRawInputAction,
  type BrowserWaitInput,
  buildBrowserActScript,
  buildBrowserSnapshotScript,
  buildBrowserWaitCheckScript,
  encodeBrowserFrame,
} from "@ramulus/core";
import { BrowserWindow, session, type WebContents } from "electron";
import { browserPartition } from "./browser.ts";
import { BrowserFramePump } from "./browser-frame-pump.ts";
import { BrowserScreencast, type BrowserSurface, nativeSurface } from "./browser-screencast.ts";
import { webLink } from "./renderer-url.ts";

export const DESKTOP_BROWSER_BRIDGE_FILE = "browser-bridge.json";

const ISOLATED_WORLD_ID = 42;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_LOG_ENTRIES = 500;
const NAV_TIMEOUT_MS = 18_000;
const INIT_BLANK_TIMEOUT_MS = 5_000;
const APPEARANCE_TIMEOUT_MS = 3_000;
const CAPTURE_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_OFFSCREEN_WINDOWS = 3;
const DEFAULT_OFFSCREEN_IDLE_MS = 3 * 60_000;
const OFFSCREEN_REAP_INTERVAL_MS = 30_000;
const DEFAULT_OFFSCREEN_ACTIVE_COOLDOWN_MS = 1_500;
const OFFSCREEN_ACTIVE_ROUTES = new Set([
  "/session/ensure",
  "/session/navigate",
  "/session/back",
  "/session/forward",
  "/session/reload",
  "/session/snapshot",
  "/session/act",
  "/session/input",
  "/session/eval",
  "/session/viewport",
  "/session/screenshot",
  "/session/stream",
  "/session/wait",
]);

export interface DesktopBrowserBridgeHandle {
  readonly url: string;
  readonly token: string;
  readonly port: number;
  onLiveGuestAttached(sessionId: string, wc: WebContents): void;
  close(): Promise<void>;
}

export interface DesktopBrowserBridgeOptions {
  markerDir?: string;
  token?: string;
  getBoundGuest: (sessionId: string) => WebContents | null;
  /** Optional timeout bound for CDP appearance emulation (defaults to 3000ms). */
  appearanceTimeoutMs?: number;
  /** Maximum concurrent offscreen BrowserWindows before LRU eviction (defaults to 3). */
  maxOffscreenWindows?: number;
  /** Idle TTL in ms for offscreen BrowserWindows before automatic reclamation (defaults to 3 min). */
  offscreenIdleMs?: number;
  /** Trailing unthrottled cooldown in ms after an offscreen command completes (defaults to 1500ms). */
  offscreenActiveCooldownMs?: number;
}

interface TelemetryState {
  console: BrowserConsoleEntry[];
  network: BrowserNetworkEntry[];
  consoleSeq: number;
  networkSeq: number;
  attached: boolean;
}

function publishMarker(desktopDir: string, info: { pid: number; url: string; token: string }): void {
  mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  const target = join(desktopDir, DESKTOP_BROWSER_BRIDGE_FILE);
  const tmp = join(desktopDir, `.${DESKTOP_BROWSER_BRIDGE_FILE}.${info.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(
      tmp,
      `${JSON.stringify({ pid: info.pid, url: info.url, token: info.token, updatedAt: Date.now() })}\n`,
      { mode: 0o600, flag: "wx" },
    );
    renameSync(tmp, target);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export function clearDesktopBrowserBridgeMarker(desktopDir: string, expectedPid: number = process.pid): void {
  const target = join(desktopDir, DESKTOP_BROWSER_BRIDGE_FILE);
  try {
    const raw = JSON.parse(readFileSync(target, "utf8")) as { pid?: unknown } | null;
    if (raw && typeof raw.pid === "number" && raw.pid !== expectedPid) return;
    rmSync(target, { force: true });
  } catch {
    // Ignore missing marker during shutdown.
  }
}

function timingSafeBearerEqual(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const supplied = header.slice("Bearer ".length).trim();
  if (supplied.length !== expectedToken.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expectedToken));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        resolve(
          parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {},
        );
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function resolveViewportDims(spec: Record<string, unknown> | undefined): { width: number; height: number } | null {
  if (!spec) return null;
  if (typeof spec.width === "number" && typeof spec.height === "number" && spec.width > 0 && spec.height > 0) {
    return { width: Math.round(spec.width), height: Math.round(spec.height) };
  }
  const preset = typeof spec.viewport === "string" ? spec.viewport : undefined;
  let dims: { width: number; height: number } | null = null;
  if (preset === "custom" && spec.customViewport && typeof spec.customViewport === "object") {
    const cv = spec.customViewport as { width?: unknown; height?: unknown };
    if (typeof cv.width === "number" && typeof cv.height === "number") {
      dims = { width: Math.round(cv.width), height: Math.round(cv.height) };
    }
  } else if (preset === "desktop") dims = { width: 1440, height: 900 };
  else if (preset === "laptop") dims = { width: 1280, height: 800 };
  else if (preset === "tablet") dims = { width: 820, height: 1180 };
  else if (preset === "phone") dims = { width: 390, height: 844 };
  if (!dims) return null;
  return spec.rotated === true ? { width: dims.height, height: dims.width } : dims;
}

function consoleLevelFromNumber(level: number): BrowserConsoleEntry["level"] {
  if (level >= 3) return "error";
  if (level === 2) return "warn";
  if (level === 1) return "info";
  return "log";
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function waitForNavigationSettle(wc: WebContents, timeoutMs = NAV_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve) => {
    if (wc.isDestroyed()) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.removeListener("did-finish-load", finish);
      wc.removeListener("did-fail-load", finish);
      wc.removeListener("destroyed", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    wc.once("did-finish-load", finish);
    wc.once("did-fail-load", finish);
    wc.once("destroyed", finish);
  });
}

async function loadUrlAndSettle(wc: WebContents, targetUrl: string, timeoutMs = NAV_TIMEOUT_MS): Promise<void> {
  if (wc.isDestroyed()) return;
  let done = false;
  const finishRef: { current: () => void } = { current: () => {} };
  const settle = new Promise<void>((resolve) => {
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.removeListener("did-finish-load", finish);
      wc.removeListener("did-fail-load", finish);
      wc.removeListener("destroyed", finish);
      resolve();
    };
    finishRef.current = finish;
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    wc.once("did-finish-load", finish);
    wc.once("did-fail-load", finish);
    wc.once("destroyed", finish);
  });
  try {
    await withTimeout(wc.loadURL(targetUrl), timeoutMs, `loadURL(${targetUrl})`);
    // Electron's loadURL() resolves when did-finish-load completes.
    finishRef.current();
  } catch (err) {
    // Electron rejects loadURL with ERR_ABORTED (-3) during redirects while the redirected load still finishes;
    // for any other failure or timeout, stop waiting immediately instead of stalling until timeoutMs.
    const errObj = err as { code?: unknown; errno?: unknown } | null;
    if (errObj?.code !== "ERR_ABORTED" && errObj?.errno !== -3) {
      finishRef.current();
    }
  }
  await settle;
}

export async function startDesktopBrowserBridge(
  options: DesktopBrowserBridgeOptions,
): Promise<DesktopBrowserBridgeHandle> {
  const token = options.token ?? randomBytes(32).toString("hex");
  const appearanceTimeoutMs = options.appearanceTimeoutMs ?? APPEARANCE_TIMEOUT_MS;
  const maxOffscreenWindows = Math.max(1, options.maxOffscreenWindows ?? DEFAULT_MAX_OFFSCREEN_WINDOWS);
  const offscreenIdleMs = Math.max(5_000, options.offscreenIdleMs ?? DEFAULT_OFFSCREEN_IDLE_MS);
  const offscreenActiveCooldownMs = Math.max(
    0,
    options.offscreenActiveCooldownMs ?? DEFAULT_OFFSCREEN_ACTIVE_COOLDOWN_MS,
  );
  const offscreenWindows = new Map<string, { win: BrowserWindow; profileId: string; lastUsedAt: number }>();
  const activeOffscreenOps = new Map<string, number>();
  const offscreenCooldownTimers = new Map<string, NodeJS.Timeout>();
  const offscreenFrameReady = new WeakMap<WebContents, Promise<unknown>>();
  const appearanceBySession = new Map<string, "light" | "dark" | "system">();
  const telemetryBySession = new Map<string, TelemetryState>();
  const instrumentedContents = new WeakSet<WebContents>();
  const instrumentedPartitions = new Set<string>();
  const webContentsToSessionId = new Map<number, string>();
  const screencasts = new WeakMap<WebContents, BrowserScreencast>();
  const streamRates = new Map<string, { sessionId: string; setRate: (hz: 60 | 90 | 120) => void }>();
  const cachedViewportByWcId = new Map<number, { width: number; height: number; at: number }>();

  const getOrCreateTelemetry = (sessionId: string): TelemetryState => {
    let st = telemetryBySession.get(sessionId);
    if (!st) {
      st = { console: [], network: [], consoleSeq: 0, networkSeq: 0, attached: false };
      telemetryBySession.set(sessionId, st);
    }
    return st;
  };

  const instrumentWebContents = (sessionId: string, wc: WebContents, partition?: string) => {
    webContentsToSessionId.set(wc.id, sessionId);
    const st = getOrCreateTelemetry(sessionId);
    if (!instrumentedContents.has(wc)) {
      instrumentedContents.add(wc);
      wc.on("console-message", (_event, level, message, line, sourceId) => {
        const sid = webContentsToSessionId.get(wc.id);
        if (!sid) return;
        const target = getOrCreateTelemetry(sid);
        target.consoleSeq += 1;
        target.console.push({
          seq: target.consoleSeq,
          level: consoleLevelFromNumber(level),
          text: String(message ?? "").slice(0, 1200),
          url: sourceId ? String(sourceId).slice(0, 240) : null,
          lineNumber: typeof line === "number" ? line : null,
          timestamp: Date.now(),
        });
        if (target.console.length > MAX_LOG_ENTRIES) {
          target.console.splice(0, target.console.length - MAX_LOG_ENTRIES);
        }
      });
      wc.once("destroyed", () => {
        const destroyedSid = webContentsToSessionId.get(wc.id);
        webContentsToSessionId.delete(wc.id);
        cachedViewportByWcId.delete(wc.id);
        if (destroyedSid) {
          let stillBound = false;
          for (const mappedSid of webContentsToSessionId.values()) {
            if (mappedSid === destroyedSid) {
              stillBound = true;
              break;
            }
          }
          if (!stillBound) {
            telemetryBySession.delete(destroyedSid);
            appearanceBySession.delete(destroyedSid);
          }
        }
      });
    }
    if (partition && !instrumentedPartitions.has(partition)) {
      instrumentedPartitions.add(partition);
      const ses = session.fromPartition(partition);
      const pendingTimes = new Map<number, number>();
      // Use non-blocking `onSendHeaders` instead of blocking `onBeforeRequest` so Chromium's
      // Network Service never stalls waiting on Electron's main-process JS event loop per request.
      ses.webRequest.onSendHeaders?.((details) => {
        const now = Date.now();
        if (pendingTimes.size >= 512) {
          const cutoff = now - 5 * 60_000;
          for (const [reqId, ts] of pendingTimes) {
            if (ts < cutoff) pendingTimes.delete(reqId);
          }
          while (pendingTimes.size >= 512) {
            const oldest = pendingTimes.keys().next().value;
            if (oldest === undefined) break;
            pendingTimes.delete(oldest);
          }
        }
        pendingTimes.set(details.id, now);
      });
      ses.webRequest.onCompleted((details) => {
        const started = pendingTimes.get(details.id);
        pendingTimes.delete(details.id);
        const sid =
          typeof details.webContentsId === "number" ? webContentsToSessionId.get(details.webContentsId) : undefined;
        if (!sid) return;
        const target = getOrCreateTelemetry(sid);
        target.networkSeq += 1;
        target.network.push({
          seq: target.networkSeq,
          requestId: String(details.id),
          method: details.method || "GET",
          url: details.url.slice(0, 500),
          status: details.statusCode ?? null,
          statusText: null,
          resourceType: details.resourceType || null,
          failed: (details.statusCode ?? 0) >= 400 || (details.statusCode ?? 0) === 0,
          errorText: null,
          durationMs: started ? Math.max(0, Date.now() - started) : null,
          timestamp: Date.now(),
        });
        if (target.network.length > MAX_LOG_ENTRIES) {
          target.network.splice(0, target.network.length - MAX_LOG_ENTRIES);
        }
      });
      ses.webRequest.onErrorOccurred((details) => {
        const started = pendingTimes.get(details.id);
        pendingTimes.delete(details.id);
        const sid =
          typeof details.webContentsId === "number" ? webContentsToSessionId.get(details.webContentsId) : undefined;
        if (!sid) return;
        const target = getOrCreateTelemetry(sid);
        target.networkSeq += 1;
        target.network.push({
          seq: target.networkSeq,
          requestId: String(details.id),
          method: details.method || "GET",
          url: details.url.slice(0, 500),
          status: null,
          statusText: null,
          resourceType: details.resourceType || null,
          failed: true,
          errorText: details.error || "network_error",
          durationMs: started ? Math.max(0, Date.now() - started) : null,
          timestamp: Date.now(),
        });
        if (target.network.length > MAX_LOG_ENTRIES) {
          target.network.splice(0, target.network.length - MAX_LOG_ENTRIES);
        }
      });
    }
    st.attached = true;
  };

  // A never-shown document can stay at 1 fps even after unthrottling.
  // A one-pixel capture starts its compositor. Allow visibility handlers
  // to paint before a screenshot can read the pre-suspend surface.
  const wakeOffscreenFrame = async (wc: WebContents) => {
    await wc.capturePage({ x: 0, y: 0, width: 1, height: 1 });
    if (wc.isDestroyed()) return;
    await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
      { code: "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))" },
    ]);
  };

  const setOffscreenThrottling = (sessionId: string, throttled: boolean) => {
    const entry = offscreenWindows.get(sessionId);
    if (!entry || entry.win.isDestroyed() || entry.win.webContents.isDestroyed()) return;
    const wc = entry.win.webContents;
    wc.setBackgroundThrottling?.(throttled);
    if (throttled) {
      offscreenFrameReady.delete(wc);
    } else if (!offscreenFrameReady.has(wc) && webLink(wc.getURL())) {
      // Share one wake per command burst. Only image reads need to wait.
      offscreenFrameReady.set(
        wc,
        withTimeout(wakeOffscreenFrame(wc), 1_000, "offscreen repaint").catch(() => {
          // Fall back to native capture if the document navigates or stops responding.
        }),
      );
    }
  };

  const clearOffscreenCooldown = (sessionId: string) => {
    const timer = offscreenCooldownTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      offscreenCooldownTimers.delete(sessionId);
    }
  };

  const beginOffscreenActivity = (sessionId: string) => {
    clearOffscreenCooldown(sessionId);
    activeOffscreenOps.set(sessionId, (activeOffscreenOps.get(sessionId) ?? 0) + 1);
    const entry = offscreenWindows.get(sessionId);
    if (entry && !entry.win.isDestroyed()) {
      entry.lastUsedAt = Date.now();
    }
    setOffscreenThrottling(sessionId, false);
  };

  const endOffscreenActivity = (sessionId: string) => {
    const next = (activeOffscreenOps.get(sessionId) ?? 0) - 1;
    if (next > 0) {
      activeOffscreenOps.set(sessionId, next);
      return;
    }
    activeOffscreenOps.delete(sessionId);
    const entry = offscreenWindows.get(sessionId);
    if (!entry || entry.win.isDestroyed()) return;
    entry.lastUsedAt = Date.now();
    clearOffscreenCooldown(sessionId);
    const timer = setTimeout(() => {
      offscreenCooldownTimers.delete(sessionId);
      if ((activeOffscreenOps.get(sessionId) ?? 0) === 0) {
        setOffscreenThrottling(sessionId, true);
      }
    }, offscreenActiveCooldownMs);
    timer.unref?.();
    offscreenCooldownTimers.set(sessionId, timer);
  };

  const destroyOffscreenSession = (sessionId: string) => {
    clearOffscreenCooldown(sessionId);
    activeOffscreenOps.delete(sessionId);
    const off = offscreenWindows.get(sessionId);
    if (off) {
      offscreenWindows.delete(sessionId);
      if (!off.win.isDestroyed()) {
        webContentsToSessionId.delete(off.win.webContents.id);
        off.win.destroy();
      }
    }
    const live = options.getBoundGuest(sessionId);
    if (!live || live.isDestroyed()) {
      telemetryBySession.delete(sessionId);
      appearanceBySession.delete(sessionId);
    }
  };

  const evictOffscreenIfOverCap = (excludeSessionId?: string) => {
    while (offscreenWindows.size >= maxOffscreenWindows) {
      let oldestIdleId: string | null = null;
      let oldestIdleTs = Number.POSITIVE_INFINITY;
      let oldestAnyId: string | null = null;
      let oldestAnyTs = Number.POSITIVE_INFINITY;
      for (const [sid, entry] of offscreenWindows) {
        if (sid === excludeSessionId) continue;
        if (entry.lastUsedAt < oldestAnyTs) {
          oldestAnyTs = entry.lastUsedAt;
          oldestAnyId = sid;
        }
        if ((activeOffscreenOps.get(sid) ?? 0) === 0 && entry.lastUsedAt < oldestIdleTs) {
          oldestIdleTs = entry.lastUsedAt;
          oldestIdleId = sid;
        }
      }
      const victim = oldestIdleId ?? oldestAnyId;
      if (!victim) break;
      destroyOffscreenSession(victim);
    }
  };

  const reapIdleOffscreen = () => {
    const cutoff = Date.now() - offscreenIdleMs;
    for (const [sid, entry] of [...offscreenWindows.entries()]) {
      if (entry.win.isDestroyed()) {
        destroyOffscreenSession(sid);
      } else if ((activeOffscreenOps.get(sid) ?? 0) === 0 && entry.lastUsedAt < cutoff) {
        destroyOffscreenSession(sid);
      }
    }
  };

  const idleReapTimer = setInterval(reapIdleOffscreen, Math.min(OFFSCREEN_REAP_INTERVAL_MS, offscreenIdleMs));
  idleReapTimer.unref?.();

  const resolveWebContents = (
    sessionId: string,
    createIfMissing?: { profileId?: string; viewport?: Record<string, unknown> },
  ): { wc: WebContents; createdWin: BrowserWindow | null } => {
    const live = options.getBoundGuest(sessionId);
    if (live && !live.isDestroyed()) {
      const part = createIfMissing?.profileId ? (browserPartition(createIfMissing.profileId) ?? undefined) : undefined;
      instrumentWebContents(sessionId, live, part);
      return { wc: live, createdWin: null };
    }
    const existingOffscreen = offscreenWindows.get(sessionId);
    if (existingOffscreen && !existingOffscreen.win.isDestroyed()) {
      existingOffscreen.lastUsedAt = Date.now();
      return { wc: existingOffscreen.win.webContents, createdWin: null };
    }
    if (!createIfMissing) {
      throw new Error(`Browser session ${sessionId} is not attached`);
    }
    evictOffscreenIfOverCap(sessionId);
    const profileId = createIfMissing.profileId || "default";
    const partition = browserPartition(profileId) ?? "persist:ramulus-browser-default";
    const dims = resolveViewportDims(createIfMissing.viewport) ?? { width: 1280, height: 800 };
    const win = new BrowserWindow({
      width: dims.width,
      height: dims.height,
      useContentSize: true,
      frame: false,
      enableLargerThanScreen: true,
      show: false,
      // A never-shown window otherwise stays visible to Chromium even after
      // the command cooldown restores background throttling.
      paintWhenInitiallyHidden: false,
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: true,
        offscreen: true,
      },
    });
    win.webContents.stopPainting?.();
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e, url) => {
      if (url !== "about:blank" && !webLink(url)) e.preventDefault();
    });
    win.webContents.on("did-finish-load", () => offscreenFrameReady.delete(win.webContents));
    win.once("closed", () => {
      clearOffscreenCooldown(sessionId);
      activeOffscreenOps.delete(sessionId);
      if (offscreenWindows.get(sessionId)?.win === win) {
        offscreenWindows.delete(sessionId);
      }
    });
    offscreenWindows.set(sessionId, { win, profileId, lastUsedAt: Date.now() });
    if ((activeOffscreenOps.get(sessionId) ?? 0) > 0) {
      win.webContents.setBackgroundThrottling?.(false);
    }
    instrumentWebContents(sessionId, win.webContents, partition);
    return { wc: win.webContents, createdWin: win };
  };

  const captureWebContentsImage = async (
    wc: WebContents,
    format: "png" | "jpeg",
    options?: { fullPage?: boolean; quality?: number; maxWidth?: number; maxHeight?: number },
  ): Promise<{
    base64: string;
    mime: string;
    width?: number;
    height?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    hash?: string;
  }> => {
    await offscreenFrameReady.get(wc);
    const quality =
      typeof options?.quality === "number" && Number.isFinite(options.quality)
        ? Math.max(30, Math.min(95, Math.round(options.quality)))
        : 82;
    const cachedVp = cachedViewportByWcId.get(wc.id);
    if (options?.fullPage) {
      let attachedHere = false;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach("1.3");
          attachedHere = true;
        }
        const shot = (await withTimeout(
          wc.debugger.sendCommand("Page.captureScreenshot", {
            format,
            ...(format === "jpeg" ? { quality } : {}),
            captureBeyondViewport: true,
          }),
          CAPTURE_TIMEOUT_MS,
          "Page.captureScreenshot(fullPage)",
        )) as { data?: string };
        if (typeof shot.data === "string" && shot.data.length > 0) {
          return {
            base64: shot.data,
            mime: format === "png" ? "image/png" : "image/jpeg",
            ...(cachedVp ? { viewportWidth: cachedVp.width, viewportHeight: cachedVp.height } : {}),
          };
        }
      } catch {
        // Fall through to viewport capturePage below.
      } finally {
        if (attachedHere && !screencasts.get(wc)?.usingDebugger && wc.debugger.isAttached()) {
          try {
            wc.debugger.detach();
          } catch {}
        }
      }
    }
    let img = await withTimeout(wc.capturePage(), CAPTURE_TIMEOUT_MS, "capturePage");
    const origSize = img.getSize?.() ?? { width: 0, height: 0 };
    let size = origSize;
    if (
      size.width > 0 &&
      size.height > 0 &&
      ((options?.maxWidth && size.width > options.maxWidth) || (options?.maxHeight && size.height > options.maxHeight))
    ) {
      const scaleW = options.maxWidth ? options.maxWidth / size.width : 1;
      const scaleH = options.maxHeight ? options.maxHeight / size.height : 1;
      const scale = Math.min(1, scaleW, scaleH);
      const nextW = Math.max(1, Math.round(size.width * scale));
      const nextH = Math.max(1, Math.round(size.height * scale));
      if (typeof img.resize === "function" && (nextW < size.width || nextH < size.height)) {
        img = img.resize({ width: nextW, height: nextH, quality: "good" });
        size = img.getSize?.() ?? { width: nextW, height: nextH };
      }
    }
    const buf = format === "png" ? img.toPNG() : img.toJPEG(quality);
    const hash = createHash("sha1").update(buf).digest("base64url").slice(0, 16);
    const viewportWidth = cachedVp?.width ?? (origSize.width > 0 ? origSize.width : undefined);
    const viewportHeight = cachedVp?.height ?? (origSize.height > 0 ? origSize.height : undefined);
    return {
      base64: buf.toString("base64"),
      mime: format === "png" ? "image/png" : "image/jpeg",
      ...(size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
      ...(viewportWidth && viewportHeight ? { viewportWidth, viewportHeight } : {}),
      hash,
    };
  };

  const resolveInputViewport = async (
    sessionId: string,
    wc: WebContents,
  ): Promise<{ width: number; height: number }> => {
    const off = offscreenWindows.get(sessionId);
    if (off && !off.win.isDestroyed() && typeof off.win.getContentSize === "function") {
      const [w, h] = off.win.getContentSize();
      if (w && h && w > 0 && h > 0) return { width: w, height: h };
    }
    const now = Date.now();
    const cached = cachedViewportByWcId.get(wc.id);
    if (cached && now - cached.at < 2_000) {
      return { width: cached.width, height: cached.height };
    }
    try {
      const measured = (await withTimeout(
        wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
          { code: "({ width: window.innerWidth || 0, height: window.innerHeight || 0 })" },
        ]),
        800,
        "viewport measure",
      )) as { width?: number; height?: number } | null;
      if (
        measured &&
        typeof measured.width === "number" &&
        measured.width > 0 &&
        typeof measured.height === "number" &&
        measured.height > 0
      ) {
        const dims = { width: Math.round(measured.width), height: Math.round(measured.height) };
        cachedViewportByWcId.set(wc.id, { ...dims, at: now });
        return dims;
      }
    } catch {
      // Fall back to default dimensions below.
    }
    return cached ? { width: cached.width, height: cached.height } : { width: 1280, height: 800 };
  };

  const dispatchNativeInput = async (
    sessionId: string,
    wc: WebContents,
    action: BrowserRawInputAction,
  ): Promise<void> => {
    if (wc.isDestroyed()) return;
    const zoom = typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() || 1 : 1;
    const toPoint = async (nx: number, ny: number) => {
      const dims = await resolveInputViewport(sessionId, wc);
      return {
        x: Math.max(0, Math.round(nx * dims.width * zoom)),
        y: Math.max(0, Math.round(ny * dims.height * zoom)),
      };
    };
    switch (action.kind) {
      case "pointer_move": {
        const { x, y } = await toPoint(action.nx, action.ny);
        wc.sendInputEvent?.({ type: "mouseMove", x, y });
        return;
      }
      case "pointer_down": {
        const { x, y } = await toPoint(action.nx, action.ny);
        wc.sendInputEvent?.({ type: "mouseDown", x, y, button: action.button, clickCount: action.clicks });
        return;
      }
      case "pointer_up": {
        const { x, y } = await toPoint(action.nx, action.ny);
        wc.sendInputEvent?.({ type: "mouseUp", x, y, button: action.button, clickCount: action.clicks });
        return;
      }
      case "click": {
        const { x, y } = await toPoint(action.nx, action.ny);
        wc.sendInputEvent?.({ type: "mouseMove", x, y });
        wc.sendInputEvent?.({ type: "mouseDown", x, y, button: action.button, clickCount: action.clicks });
        wc.sendInputEvent?.({ type: "mouseUp", x, y, button: action.button, clickCount: action.clicks });
        return;
      }
      case "wheel": {
        const { x, y } = await toPoint(action.nx, action.ny);
        wc.sendInputEvent?.({
          type: "mouseWheel",
          x,
          y,
          deltaX: Math.round(-action.deltaX),
          deltaY: Math.round(-action.deltaY),
          canScroll: true,
        });
        return;
      }
      case "key_press": {
        const modifiers = (action.modifiers ?? []).map((m) => (m === "ctrl" ? "control" : m)) as Array<
          "alt" | "control" | "meta" | "shift"
        >;
        const keyCode = action.key === " " ? "Space" : action.key;
        wc.sendInputEvent?.({ type: "keyDown", keyCode, modifiers });
        if (
          action.key.length === 1 &&
          !modifiers.includes("control") &&
          !modifiers.includes("meta") &&
          !modifiers.includes("alt")
        ) {
          wc.sendInputEvent?.({ type: "char", keyCode: action.key, modifiers });
        }
        wc.sendInputEvent?.({ type: "keyUp", keyCode, modifiers });
        return;
      }
      case "text": {
        if (typeof wc.insertText === "function") {
          await wc.insertText(action.text);
        } else {
          for (const ch of action.text) {
            wc.sendInputEvent?.({ type: "char", keyCode: ch });
          }
        }
        return;
      }
    }
  };

  const readNavState = (wc: WebContents) => {
    const rawUrl = wc.getURL();
    const url = !rawUrl || rawUrl === "about:blank" ? "" : rawUrl;
    const nav = wc.navigationHistory;
    return {
      url,
      title: wc.getTitle() || "",
      canGoBack: nav ? nav.canGoBack() : false,
      canGoForward: nav ? nav.canGoForward() : false,
      loading: wc.isLoading(),
    };
  };

  const applyAppearance = async (wc: WebContents, appearance: unknown) => {
    if (wc.isDestroyed()) return;
    const mode: "light" | "dark" | "system" = appearance === "light" || appearance === "dark" ? appearance : "system";
    // A freshly created offscreen BrowserWindow has no committed frame (`getURL() === ""`).
    // Calling wc.debugger.sendCommand("Emulation.setEmulatedMedia") before any navigation
    // deadlocks Electron's debugger command queue. Initialize about:blank first so a renderer target exists.
    if (!wc.getURL()) {
      await loadUrlAndSettle(wc, "about:blank", INIT_BLANK_TIMEOUT_MS);
      if (wc.isDestroyed()) return;
    }
    try {
      if (mode === "system") {
        if (wc.debugger.isAttached()) {
          await withTimeout(
            wc.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] }),
            appearanceTimeoutMs,
            "Emulation.setEmulatedMedia(system)",
          ).catch(() => {});
          try {
            if (!screencasts.get(wc)?.usingDebugger) wc.debugger.detach();
          } catch {
            // Ignore detach errors if webContents already closed/navigated.
          }
        }
        return;
      }
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
      await withTimeout(
        wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: mode }],
        }),
        appearanceTimeoutMs,
        `Emulation.setEmulatedMedia(${mode})`,
      );
    } catch {
      if (wc.isDestroyed()) return;
      const scheme = mode === "system" ? "" : mode;
      await withTimeout(
        wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
          { code: `document.documentElement.style.colorScheme = ${JSON.stringify(scheme)};` },
        ]),
        appearanceTimeoutMs,
        "appearance colorScheme fallback",
      ).catch(() => {});
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!timingSafeBearerEqual(req.headers.authorization, token)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, pid: process.pid, offscreenCount: offscreenWindows.size });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "Bad request" });
      return;
    }
    if (url.pathname === "/sessions/reconcile") {
      const keep = new Set(
        Array.isArray(body.activeSessionIds)
          ? body.activeSessionIds.filter((x): x is string => typeof x === "string" && x.length > 0)
          : [],
      );
      let closed = 0;
      for (const sid of [...offscreenWindows.keys()]) {
        if (!keep.has(sid)) {
          destroyOffscreenSession(sid);
          closed += 1;
        }
      }
      sendJson(res, 200, { ok: true, closed, remaining: offscreenWindows.size });
      return;
    }
    if (url.pathname === "/sessions/close-offscreen") {
      let closed = 0;
      for (const sid of [...offscreenWindows.keys()]) {
        destroyOffscreenSession(sid);
        closed += 1;
      }
      sendJson(res, 200, { ok: true, closed, remaining: offscreenWindows.size });
      return;
    }
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    if (!sessionId) {
      sendJson(res, 400, { error: "sessionId is required" });
      return;
    }

    const trackActivity = OFFSCREEN_ACTIVE_ROUTES.has(url.pathname);
    if (trackActivity) beginOffscreenActivity(sessionId);
    try {
      switch (url.pathname) {
        case "/session/ensure": {
          const profileId = typeof body.profileId === "string" ? body.profileId : "default";
          const viewport =
            body.viewport && typeof body.viewport === "object" ? (body.viewport as Record<string, unknown>) : undefined;
          let createdWin: BrowserWindow | null = null;
          let aborted = false;
          const cleanupCreatedIfOwned = () => {
            if (createdWin && offscreenWindows.get(sessionId)?.win === createdWin) {
              destroyOffscreenSession(sessionId);
            }
          };
          const onClose = () => {
            if (!res.writableEnded) {
              aborted = true;
              cleanupCreatedIfOwned();
            }
          };
          res.once("close", onClose);
          req.socket?.once("close", onClose);
          try {
            const resolved = resolveWebContents(sessionId, { profileId, ...(viewport ? { viewport } : {}) });
            const wc = resolved.wc;
            createdWin = resolved.createdWin;
            const existedBefore = createdWin === null;
            const targetUrl = typeof body.url === "string" ? body.url.trim() : "";
            const appearance: "light" | "dark" | "system" | undefined =
              viewport?.appearance === "light" || viewport?.appearance === "dark" || viewport?.appearance === "system"
                ? viewport.appearance
                : undefined;
            const needsExplicitAppearance = !existedBefore && (appearance === "light" || appearance === "dark");
            // Only pre-load about:blank when we have no targetUrl or need a renderer frame before Emulation.setEmulatedMedia.
            if (!wc.getURL() && (!targetUrl || !webLink(targetUrl) || needsExplicitAppearance)) {
              await loadUrlAndSettle(wc, "about:blank", INIT_BLANK_TIMEOUT_MS);
            }
            if (aborted || wc.isDestroyed()) {
              cleanupCreatedIfOwned();
              return;
            }
            if (!existedBefore && appearance !== undefined) {
              appearanceBySession.set(sessionId, appearance);
              if (needsExplicitAppearance) {
                await applyAppearance(wc, appearance);
              }
            }
            if (aborted || wc.isDestroyed()) {
              cleanupCreatedIfOwned();
              return;
            }
            if (!existedBefore && typeof viewport?.zoom === "number" && Number.isFinite(viewport.zoom)) {
              wc.setZoomFactor(Math.max(0.25, Math.min(3, viewport.zoom)));
            }
            const currentUrl = wc.getURL();
            if (targetUrl && webLink(targetUrl) && (!currentUrl || currentUrl === "about:blank")) {
              await loadUrlAndSettle(wc, targetUrl);
              const effectiveAppearance = appearance ?? appearanceBySession.get(sessionId);
              if (
                !aborted &&
                !wc.isDestroyed() &&
                (effectiveAppearance === "light" || effectiveAppearance === "dark")
              ) {
                // Re-apply after cross-origin navigation in case Chromium swapped renderer processes.
                await applyAppearance(wc, effectiveAppearance);
              }
            }
            if (aborted || wc.isDestroyed() || res.writableEnded) {
              cleanupCreatedIfOwned();
              return;
            }
            sendJson(res, 200, readNavState(wc));
            return;
          } finally {
            res.removeListener("close", onClose);
            req.socket?.removeListener("close", onClose);
          }
        }
        case "/session/navigate": {
          const targetUrl = typeof body.url === "string" ? body.url.trim() : "";
          const safe = webLink(targetUrl);
          if (!safe) {
            sendJson(res, 400, { error: "Only http/https URLs are allowed" });
            return;
          }
          const profileId = typeof body.profileId === "string" ? body.profileId : "default";
          const { wc } = resolveWebContents(sessionId, { profileId });
          await loadUrlAndSettle(wc, safe);
          const savedAppearance = appearanceBySession.get(sessionId);
          if (!wc.isDestroyed() && (savedAppearance === "light" || savedAppearance === "dark")) {
            await applyAppearance(wc, savedAppearance);
          }
          sendJson(res, 200, readNavState(wc));
          return;
        }
        case "/session/back": {
          const { wc } = resolveWebContents(sessionId);
          if (wc.navigationHistory?.canGoBack()) {
            const settle = waitForNavigationSettle(wc, 8_000);
            wc.navigationHistory.goBack();
            await settle;
            const savedAppearance = appearanceBySession.get(sessionId);
            if (!wc.isDestroyed() && (savedAppearance === "light" || savedAppearance === "dark")) {
              await applyAppearance(wc, savedAppearance);
            }
          }
          sendJson(res, 200, readNavState(wc));
          return;
        }
        case "/session/forward": {
          const { wc } = resolveWebContents(sessionId);
          if (wc.navigationHistory?.canGoForward()) {
            const settle = waitForNavigationSettle(wc, 8_000);
            wc.navigationHistory.goForward();
            await settle;
            const savedAppearance = appearanceBySession.get(sessionId);
            if (!wc.isDestroyed() && (savedAppearance === "light" || savedAppearance === "dark")) {
              await applyAppearance(wc, savedAppearance);
            }
          }
          sendJson(res, 200, readNavState(wc));
          return;
        }
        case "/session/reload": {
          const { wc } = resolveWebContents(sessionId);
          const settle = waitForNavigationSettle(wc);
          if (body.hard === true) wc.reloadIgnoringCache();
          else wc.reload();
          await settle;
          const savedAppearance = appearanceBySession.get(sessionId);
          if (!wc.isDestroyed() && (savedAppearance === "light" || savedAppearance === "dark")) {
            await applyAppearance(wc, savedAppearance);
          }
          sendJson(res, 200, readNavState(wc));
          return;
        }
        case "/session/snapshot": {
          const { wc } = resolveWebContents(sessionId);
          const script = buildBrowserSnapshotScript({
            ...(typeof body.interactiveOnly === "boolean" ? { interactiveOnly: body.interactiveOnly } : {}),
            ...(typeof body.selector === "string" ? { selector: body.selector } : {}),
            ...(typeof body.maxNodes === "number" ? { maxNodes: body.maxNodes } : {}),
          });
          const raw = (await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: script }])) as Record<
            string,
            unknown
          >;
          const shotMode = body.screenshot === "png" || body.screenshot === "jpeg" ? body.screenshot : "none";
          let screenshotBase64: string | undefined;
          let screenshotMime: string | undefined;
          if (shotMode !== "none") {
            const shot = await captureWebContentsImage(wc, shotMode, { fullPage: body.fullPage === true });
            screenshotBase64 = shot.base64;
            screenshotMime = shot.mime;
          }
          const st = telemetryBySession.get(sessionId);
          let consoleErrorCount = 0;
          let networkErrorCount = 0;
          if (st) {
            for (const c of st.console) {
              if (c.level === "error") consoleErrorCount += 1;
            }
            for (const n of st.network) {
              if (n.failed) networkErrorCount += 1;
            }
          }
          sendJson(res, 200, {
            ...raw,
            consoleErrorCount,
            networkErrorCount,
            ...(screenshotBase64 ? { screenshotBase64, screenshotMime } : {}),
          });
          return;
        }
        case "/session/act": {
          const { wc } = resolveWebContents(sessionId);
          const input = body.input as Pick<
            BrowserActInput,
            "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY"
          >;
          const opts = body.options as { blockPasswordFields?: boolean } | undefined;
          const script = buildBrowserActScript(input, opts);
          const result = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: script }]);
          sendJson(res, 200, result ?? { ok: true });
          return;
        }
        case "/session/input": {
          const { wc } = resolveWebContents(sessionId);
          const action = body.action as BrowserRawInputAction | undefined;
          if (!action || typeof action !== "object" || typeof action.kind !== "string") {
            sendJson(res, 400, { error: "Invalid raw input action" });
            return;
          }
          await dispatchNativeInput(sessionId, wc, action);
          sendJson(res, 200, { ok: true });
          return;
        }
        case "/session/eval": {
          const { wc } = resolveWebContents(sessionId);
          const expression = typeof body.expression === "string" ? body.expression : "";
          const wrapped = `(async () => { const __v = await (${expression}); return { ok: true, value: __v ?? null, type: typeof __v }; })()`;
          const result = (await wc.executeJavaScript(wrapped, true)) as {
            ok?: boolean;
            value?: unknown;
            type?: string;
          } | null;
          sendJson(res, 200, {
            ok: result?.ok !== false,
            value: result?.value ?? null,
            type: result?.type ?? "undefined",
          });
          return;
        }
        case "/session/console": {
          const st = telemetryBySession.get(sessionId);
          let list = st ? [...st.console] : [];
          const level = typeof body.level === "string" ? body.level : undefined;
          const since = typeof body.since === "number" ? body.since : undefined;
          const tail = typeof body.tail === "number" ? body.tail : undefined;
          if (level) list = list.filter((e) => e.level === level);
          if (since !== undefined) list = list.filter((e) => e.seq > since);
          if (tail !== undefined && tail > 0 && list.length > tail) list = list.slice(-tail);
          sendJson(res, 200, { entries: list });
          return;
        }
        case "/session/network": {
          const st = telemetryBySession.get(sessionId);
          let list = st ? [...st.network] : [];
          const failedOnly = body.failedOnly === true;
          const since = typeof body.since === "number" ? body.since : undefined;
          const tail = typeof body.tail === "number" ? body.tail : undefined;
          if (failedOnly) list = list.filter((e) => e.failed);
          if (since !== undefined) list = list.filter((e) => e.seq > since);
          if (tail !== undefined && tail > 0 && list.length > tail) list = list.slice(-tail);
          sendJson(res, 200, { entries: list });
          return;
        }
        case "/session/viewport": {
          const { wc } = resolveWebContents(sessionId);
          const spec = (body.spec && typeof body.spec === "object" ? body.spec : {}) as Record<string, unknown>;
          const off = offscreenWindows.get(sessionId);
          const dims = resolveViewportDims(spec);
          if (off && !off.win.isDestroyed() && dims) {
            off.win.setContentSize(dims.width, dims.height);
          }
          if (spec.appearance !== undefined) {
            const mode: "light" | "dark" | "system" =
              spec.appearance === "light" || spec.appearance === "dark" ? spec.appearance : "system";
            appearanceBySession.set(sessionId, mode);
            await applyAppearance(wc, mode);
          }
          if (typeof spec.zoom === "number" && Number.isFinite(spec.zoom)) {
            wc.setZoomFactor(Math.max(0.25, Math.min(3, spec.zoom)));
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        case "/session/screenshot": {
          const { wc } = resolveWebContents(sessionId);
          const format = body.format === "png" ? "png" : "jpeg";
          const quality = typeof body.quality === "number" && Number.isFinite(body.quality) ? body.quality : undefined;
          const maxWidth =
            typeof body.maxWidth === "number" && Number.isFinite(body.maxWidth) && body.maxWidth > 0
              ? Math.round(body.maxWidth)
              : undefined;
          const maxHeight =
            typeof body.maxHeight === "number" && Number.isFinite(body.maxHeight) && body.maxHeight > 0
              ? Math.round(body.maxHeight)
              : undefined;
          const shot = await captureWebContentsImage(wc, format, {
            fullPage: body.fullPage === true,
            ...(quality !== undefined ? { quality } : {}),
            ...(maxWidth !== undefined ? { maxWidth } : {}),
            ...(maxHeight !== undefined ? { maxHeight } : {}),
          });
          sendJson(res, 200, shot);
          return;
        }
        case "/session/stream-rate": {
          const viewer = typeof body.streamId === "string" ? streamRates.get(body.streamId) : undefined;
          const hz = body.displayHz;
          if (!viewer || viewer.sessionId !== sessionId || (hz !== 60 && hz !== 90 && hz !== 120)) {
            sendJson(res, 400, { error: "invalid_stream_rate" });
            return;
          }
          viewer.setRate(hz);
          sendJson(res, 200, { ok: true });
          return;
        }
        case "/session/stream": {
          const { wc } = resolveWebContents(sessionId);
          const streamId = typeof body.streamId === "string" ? body.streamId : undefined;
          const quality =
            typeof body.quality === "number" && Number.isFinite(body.quality)
              ? Math.max(30, Math.min(95, Math.round(body.quality)))
              : 78;
          const maxWidth =
            typeof body.maxWidth === "number" && Number.isFinite(body.maxWidth) && body.maxWidth > 0
              ? Math.round(body.maxWidth)
              : 1440;
          const maxHeight =
            typeof body.maxHeight === "number" && Number.isFinite(body.maxHeight) && body.maxHeight > 0
              ? Math.round(body.maxHeight)
              : 900;
          res.socket?.setNoDelay?.(true);
          res.writeHead(200, {
            "content-type": BROWSER_STREAM_TYPE,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          let streamClosed = false;
          let lastSentAt = 0;
          let lastJpeg: Buffer | null = null;
          const limits = { maxWidth, maxHeight, quality };
          let subscription: ReturnType<BrowserScreencast["subscribe"]> | undefined;
          const pump = new BrowserFramePump<BrowserSurface>((surface) => {
            if (streamClosed || res.writableEnded || wc.isDestroyed()) return false;
            if (!surface.width || !surface.height) return true;
            try {
              const jpeg = surface.jpeg(limits);
              if (!jpeg || jpeg.byteLength === 0) return true;
              // Exact byte-compare dedupe (exits on first differing byte; ~10-100x faster than SHA-1, zero collisions).
              if (lastJpeg && lastJpeg.byteLength === jpeg.byteLength && lastJpeg.equals(jpeg)) return true;
              lastJpeg = jpeg;
              lastSentAt = Date.now();
              const vp = cachedViewportByWcId.get(wc.id);
              const vw = vp?.width ?? surface.width;
              const vh = vp?.height ?? surface.height;
              const ok = res.write(encodeBrowserFrame(jpeg, vw, vh));
              if (!ok && !streamClosed) res.once("drain", () => pump.drain());
              return ok;
            } catch {
              stopStream();
              return false;
            }
          });

          pump.setRate(60);
          const heartbeat = setInterval(() => {
            if (streamClosed || res.writableEnded || wc.isDestroyed()) return;
            if (Date.now() - lastSentAt >= 12_000) {
              try {
                res.write(encodeBrowserFrame(new Uint8Array(0), 0, 0));
              } catch {
                stopStream();
              }
            }
          }, 10_000);
          heartbeat.unref?.();

          const stopStream = () => {
            if (streamClosed) return;
            streamClosed = true;
            pump.close();
            clearInterval(heartbeat);
            res.removeListener("close", stopStream);
            req.socket?.removeListener("close", stopStream);
            wc.removeListener("destroyed", stopStream);
            if (streamId) streamRates.delete(streamId);
            try {
              subscription?.close();
            } catch {
              // The underlying WebContents can already have been discarded.
            }
            if (!res.writableEnded) {
              try {
                res.end();
              } catch {
                // ignore
              }
            }
          };

          res.once("close", stopStream);
          req.socket?.once("close", stopStream);
          wc.once("destroyed", stopStream);

          try {
            let source = screencasts.get(wc);
            if (!source) {
              source = new BrowserScreencast(wc);
              screencasts.set(wc, source);
            }
            subscription = source.subscribe(
              (surface) => pump.push(surface),
              limits,
              () => {
                const appearance = appearanceBySession.get(sessionId);
                return appearance === "light" || appearance === "dark";
              },
              stopStream,
            );
            if (streamClosed) {
              subscription.close();
              return;
            }
            if (streamId) {
              const viewer = subscription;
              streamRates.set(streamId, {
                sessionId,
                setRate: (hz) => {
                  viewer.setRate(hz);
                  pump.setRate(hz);
                },
              });
            }
          } catch {
            stopStream();
            return;
          }

          // Seed static tabs unless the subscription already delivered a fresh frame.
          void Promise.resolve(offscreenFrameReady.get(wc))
            .then(async () => {
              if (streamClosed || lastSentAt !== 0 || wc.isDestroyed()) return;
              const img = await wc.capturePage();
              if (!streamClosed && lastSentAt === 0) pump.push(nativeSurface(img));
            })
            .catch(() => {});

          await new Promise<void>((resolve) => {
            if (streamClosed) {
              resolve();
              return;
            }
            res.once("close", resolve);
            res.once("finish", resolve);
          });
          return;
        }
        case "/session/wait": {
          const { wc } = resolveWebContents(sessionId);
          const input = body.input as BrowserWaitInput;
          const timeoutMs = Math.max(200, Math.min(120_000, input.timeoutMs ?? 15_000));
          const deadline = Date.now() + timeoutMs;
          const script = buildBrowserWaitCheckScript(input);
          let clientClosed = false;
          const onWaitClose = () => {
            if (!res.writableEnded) clientClosed = true;
          };
          res.once("close", onWaitClose);
          req.socket?.once("close", onWaitClose);
          let last: { matched: boolean; url: string; title: string; errorCode?: string; errorMessage?: string } = {
            matched: false,
            url: wc.getURL(),
            title: wc.getTitle() || "",
          };
          try {
            while (Date.now() < deadline && !clientClosed) {
              if (wc.isDestroyed()) break;
              const resCheck = (await wc
                .executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: script }])
                .catch(() => null)) as {
                matched?: boolean;
                url?: string;
                title?: string;
                errorCode?: string;
                errorMessage?: string;
              } | null;
              if (resCheck) {
                last = {
                  matched: resCheck.matched === true,
                  url: resCheck.url ?? wc.getURL(),
                  title: resCheck.title ?? "",
                  ...(resCheck.errorCode ? { errorCode: resCheck.errorCode } : {}),
                  ...(resCheck.errorMessage ? { errorMessage: resCheck.errorMessage } : {}),
                };
                if (last.matched || last.errorCode) break;
              }
              await new Promise((r) => setTimeout(r, 150));
            }
          } finally {
            res.removeListener("close", onWaitClose);
            req.socket?.removeListener("close", onWaitClose);
          }
          if (!clientClosed && !res.writableEnded) {
            sendJson(res, 200, last);
          }
          return;
        }
        case "/session/close": {
          destroyOffscreenSession(sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }
        default:
          sendJson(res, 404, { error: "not_found" });
      }
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (trackActivity) endOffscreenActivity(sessionId);
    }
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const bridgeUrl = `http://127.0.0.1:${port}`;
  if (options.markerDir) {
    publishMarker(options.markerDir, { pid: process.pid, url: bridgeUrl, token });
  }

  return {
    url: bridgeUrl,
    token,
    port,
    onLiveGuestAttached(sessionId: string, wc: WebContents) {
      clearOffscreenCooldown(sessionId);
      activeOffscreenOps.delete(sessionId);
      const off = offscreenWindows.get(sessionId);
      if (off) {
        offscreenWindows.delete(sessionId);
        if (!off.win.isDestroyed()) off.win.destroy();
      }
      instrumentWebContents(sessionId, wc);
    },
    async close() {
      clearInterval(idleReapTimer);
      for (const timer of offscreenCooldownTimers.values()) clearTimeout(timer);
      offscreenCooldownTimers.clear();
      activeOffscreenOps.clear();
      if (options.markerDir) {
        clearDesktopBrowserBridgeMarker(options.markerDir);
      }
      for (const partition of instrumentedPartitions) {
        try {
          const ses = session.fromPartition(partition);
          ses.webRequest.onSendHeaders?.(null);
          ses.webRequest.onCompleted(null);
          ses.webRequest.onErrorOccurred(null);
        } catch {
          // Ignore teardown errors if Electron app is already shutting down.
        }
      }
      instrumentedPartitions.clear();
      cachedViewportByWcId.clear();
      for (const { win } of offscreenWindows.values()) {
        if (!win.isDestroyed()) win.destroy();
      }
      offscreenWindows.clear();
      appearanceBySession.clear();
      telemetryBySession.clear();
      webContentsToSessionId.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
