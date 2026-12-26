// Typed Browser V1 Client SDK: session lifecycle, navigation, DOM/AX snapshots with incremental diffs,
// actions, JS eval, console/network logs, viewport/appearance, screenshots, waits, leases, and human handoff.
import {
  BROWSER_STREAM_TYPE,
  type BrowserActInput,
  BrowserActResult,
  type BrowserAppearanceOverride,
  BrowserBackendKind,
  BrowserBatchResult,
  type BrowserBatchStep,
  BrowserConsoleEntry,
  type BrowserCustomViewport,
  BrowserEvalResult,
  BrowserFrameReader,
  type BrowserHandoffKind,
  BrowserHandoffState,
  BrowserHarResult,
  BrowserInputLease,
  BrowserNetworkEntry,
  BrowserProfileInfo,
  type BrowserRawInputAction,
  BrowserRoutes,
  BrowserSession,
  BrowserSnapshotResult,
  BrowserStatus,
  type BrowserStreamMode,
  BrowserStreamTicket,
  type BrowserViewportPreset,
  type BrowserWaitInput,
  BrowserWaitResult,
  isLoopbackHostname,
  probeImageDimensionsFromBytes,
  type RouteKind,
  type RuntimeSessionLifecycle,
} from "@ramulus/core";
import { z } from "zod";
import { type BrowserVideoPlayback, browserVideoReceiver } from "./browser-video.ts";
import { HostRequestError } from "./errors.ts";
import { viewerSocketBase, viewerSocketUrl } from "./viewer-websocket.ts";

export type { BrowserVideoPlayback } from "./browser-video.ts";

export type BrowserStreamFrame = {
  mime: string;
  width: number;
  height: number;
  viewportWidth?: number | undefined;
  viewportHeight?: number | undefined;
  timestamp: number;
} & (
  | { dataBase64: string; jpeg?: never; h264?: never; isKeyframe?: never }
  | { jpeg: Uint8Array<ArrayBuffer>; dataBase64?: never; h264?: never; isKeyframe?: never }
  | { h264: Uint8Array<ArrayBuffer>; isKeyframe: boolean; dataBase64?: never; jpeg?: never }
);

const Screenshot = z.object({
  base64: z.string(),
  mime: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
  viewportWidth: z.number().optional(),
  viewportHeight: z.number().optional(),
});

const FIRST_FRAME_TIMEOUT_MS = 10_000;
const DIRECT_PREVIEW_DELAY_MS = 1_500;
const DIRECT_RETRY_DELAY_MS = 5_000;

function frameDimensions(data: string, mime: string) {
  try {
    const bytes = Uint8Array.from(atob(data.slice(0, 8192)), (ch) => ch.charCodeAt(0));
    return probeImageDimensionsFromBytes(bytes, mime);
  } catch {
    return null;
  }
}

export interface BrowserStreamCallbacks {
  getDisplayHz?(): 60 | 90 | 120 | undefined;
  onFrame(frame: BrowserStreamFrame): void;
  onVideoTrack?(playback: BrowserVideoPlayback): void;
  onReconnecting?(): void;
  onReady?(info: { sessionId: string; backend: string }): void;
  onStreamMode?(info: { mode: BrowserStreamMode; fps: number }): void;
  onError?(error: Error): void;
  onClose?(reason?: string): void;
}

export interface BrowserStreamConnection {
  sendInput(action: BrowserRawInputAction): Promise<void>;
  sendCapabilities?(caps: { h264: boolean }): void;
  navigate(url: string): void;
  back(): void;
  forward(): void;
  reload(hard?: boolean): void;
  close(): void;
}

export interface BrowserOpenSessionOptions {
  hostKey?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
  url?: string;
  name?: string | null;
  customTitle?: string | null;
  profileId?: string;
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  zoom?: number;
  appearance?: BrowserAppearanceOverride;
  lifecycle?: RuntimeSessionLifecycle;
  backend?: BrowserBackendKind | "auto";
  reuse?: boolean;
  lazy?: boolean;
}

export interface BrowserUpdateSessionPatch {
  workspaceId?: string | null;
  name?: string | null;
  customTitle?: string | null;
}

export interface BrowserSyncRendererStatePatch {
  url?: string;
  title?: string;
  favicon?: string | null;
  profileId?: string;
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  zoom?: number;
  appearance?: BrowserAppearanceOverride;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  audible?: boolean;
  muted?: boolean;
  consoleErrorCount?: number;
  networkErrorCount?: number;
  lastError?: string | null;
}

export interface BrowserSnapshotOptions {
  interactiveOnly?: boolean;
  selector?: string;
  maxNodes?: number;
  since?: number;
  screenshot?: "none" | "jpeg" | "png";
  fullPage?: boolean;
}

export interface BrowserViewportOptions {
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  width?: number | null;
  height?: number | null;
  appearance?: BrowserAppearanceOverride;
  zoom?: number;
  settleMs?: number;
}

export interface BrowserClient {
  status(signal?: AbortSignal): Promise<BrowserStatus>;
  listProfiles?(signal?: AbortSignal): Promise<BrowserProfileInfo[]>;
  createProfile?(
    input: { id?: string; name: string; color?: string },
    signal?: AbortSignal,
  ): Promise<BrowserProfileInfo>;
  deleteProfile?(profileId: string, signal?: AbortSignal): Promise<void>;
  listSessions(workspaceId?: string | null, signal?: AbortSignal): Promise<BrowserSession[]>;
  getSession(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  openSession(opts?: BrowserOpenSessionOptions, signal?: AbortSignal): Promise<BrowserSession>;
  updateSession(sessionId: string, patch: BrowserUpdateSessionPatch, signal?: AbortSignal): Promise<BrowserSession>;
  syncState(sessionId: string, patch: BrowserSyncRendererStatePatch, signal?: AbortSignal): Promise<BrowserSession>;
  closeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  navigate(sessionId: string, url: string, signal?: AbortSignal): Promise<BrowserSession>;
  back(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  forward(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  reload(sessionId: string, opts?: { hard?: boolean }, signal?: AbortSignal): Promise<BrowserSession>;
  snapshot(sessionId: string, opts?: BrowserSnapshotOptions, signal?: AbortSignal): Promise<BrowserSnapshotResult>;
  act(sessionId: string, input: BrowserActInput, signal?: AbortSignal): Promise<BrowserActResult>;
  batch?(
    sessionId: string,
    steps: readonly BrowserBatchStep[],
    opts?: { includeSnapshot?: boolean },
    signal?: AbortSignal,
  ): Promise<BrowserBatchResult>;
  rawInput?(sessionId: string, action: BrowserRawInputAction, signal?: AbortSignal): Promise<{ ok: true }>;
  eval(sessionId: string, expression: string, signal?: AbortSignal): Promise<BrowserEvalResult>;
  console(
    sessionId: string,
    opts?: { level?: string; tail?: number; since?: number; signal?: AbortSignal },
  ): Promise<BrowserConsoleEntry[]>;
  network(
    sessionId: string,
    opts?: { failedOnly?: boolean; tail?: number; since?: number; signal?: AbortSignal },
  ): Promise<BrowserNetworkEntry[]>;
  har?(sessionId: string, signal?: AbortSignal): Promise<BrowserHarResult>;
  setViewport(sessionId: string, spec: BrowserViewportOptions, signal?: AbortSignal): Promise<BrowserSession>;
  screenshot(
    sessionId: string,
    opts?: { format?: "jpeg" | "png"; fullPage?: boolean; settleMs?: number; quality?: number; signal?: AbortSignal },
  ): Promise<z.infer<typeof Screenshot>>;
  wait(sessionId: string, input: BrowserWaitInput, signal?: AbortSignal): Promise<BrowserWaitResult>;
  emergencyStop?(sessionId: string, reason?: string, signal?: AbortSignal): Promise<BrowserSession>;
  issueStreamTicket?(sessionId: string, signal?: AbortSignal): Promise<BrowserStreamTicket>;
  connectStream?(
    sessionId: string,
    callbacks: BrowserStreamCallbacks,
    options?: { signal?: AbortSignal; WebSocketImpl?: typeof WebSocket },
  ): BrowserStreamConnection;
  takeControl(sessionId: string, signal?: AbortSignal): Promise<BrowserInputLease>;
  renewLease(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<BrowserInputLease>;
  releaseControl(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<void>;
  requestHandoff(
    sessionId: string,
    input: { reason: string; kind?: BrowserHandoffKind },
    signal?: AbortSignal,
  ): Promise<BrowserHandoffState>;
  resumeHandoff(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<BrowserSession>;
  cancelHandoff(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<BrowserSession>;
}

export interface BrowserClientDeps {
  baseUrl?: string;
  getBaseUrl?: () => string;
  getDirectBaseUrl?: () => string | null;
  getLanSocketOrigin?: () => string | null;
  /** Rebind live viewers only after a verified switch on the same Host instance. */
  onRouteChange?: (restart: () => void, lifetime: AbortSignal) => void;
  getRouteKind?: () => RouteKind | null;
  isRelayMetered?: () => boolean;
  request: (path: string, init?: RequestInit & { retry?: boolean; timeoutMs?: number }) => Promise<Response>;
}

export function createBrowserClient(deps: BrowserClientDeps): BrowserClient {
  async function json<S extends z.ZodType>(
    schema: S,
    path: string,
    init?: RequestInit & { retry?: boolean; timeoutMs?: number },
  ): Promise<z.infer<S>> {
    const res = await deps.request(path, init);
    return schema.parse(await res.json());
  }

  async function postJson<S extends z.ZodType>(
    schema: S,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<z.infer<S>> {
    return json(schema, path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: signal ?? null,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  const client: BrowserClient = {
    status: (signal) => json(BrowserStatus, BrowserRoutes.status, { signal: signal ?? null }),
    async listProfiles(signal) {
      const res = await json(z.object({ profiles: z.array(BrowserProfileInfo) }), BrowserRoutes.profiles, {
        signal: signal ?? null,
      });
      return res.profiles;
    },
    createProfile: (input, signal) => postJson(BrowserProfileInfo, BrowserRoutes.profiles, input, signal),
    async deleteProfile(profileId, signal) {
      await deps.request(BrowserRoutes.profile(profileId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    listSessions(workspaceId, signal) {
      const suffix = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
      return json(z.array(BrowserSession), `${BrowserRoutes.sessions}${suffix}`, { signal: signal ?? null });
    },
    getSession: (sessionId, signal) =>
      json(BrowserSession, BrowserRoutes.session(sessionId), { signal: signal ?? null }),
    openSession: async (opts = {}, signal) => {
      const { hostKey: _hostKey, ...body } = opts;
      if (body.backend !== undefined && body.backend !== "auto") BrowserBackendKind.parse(body.backend);
      return postJson(BrowserSession, BrowserRoutes.sessions, body, signal);
    },
    updateSession: (sessionId, patch, signal) =>
      json(BrowserSession, BrowserRoutes.session(sessionId), {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: signal ?? null,
      }),
    syncState: (sessionId, patch, signal) =>
      postJson(BrowserSession, BrowserRoutes.syncState(sessionId), patch, signal),
    async closeSession(sessionId, signal) {
      await deps.request(BrowserRoutes.session(sessionId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    navigate: (sessionId, url, signal) => postJson(BrowserSession, BrowserRoutes.navigate(sessionId), { url }, signal),
    back: (sessionId, signal) => postJson(BrowserSession, BrowserRoutes.back(sessionId), {}, signal),
    forward: (sessionId, signal) => postJson(BrowserSession, BrowserRoutes.forward(sessionId), {}, signal),
    reload: (sessionId, opts = {}, signal) => postJson(BrowserSession, BrowserRoutes.reload(sessionId), opts, signal),
    snapshot: (sessionId, opts = {}, signal) =>
      postJson(BrowserSnapshotResult, BrowserRoutes.snapshot(sessionId), opts, signal),
    act: (sessionId, input, signal) => postJson(BrowserActResult, BrowserRoutes.act(sessionId), input, signal),
    batch: (sessionId, steps, opts = {}, signal) =>
      postJson(BrowserBatchResult, BrowserRoutes.batch(sessionId), { steps, ...opts }, signal, 130_000),
    rawInput: (sessionId, action, signal) =>
      postJson(z.object({ ok: z.literal(true) }), BrowserRoutes.input(sessionId), action, signal),
    eval: (sessionId, expression, signal) =>
      postJson(BrowserEvalResult, BrowserRoutes.eval(sessionId), { expression }, signal),
    async console(sessionId, opts) {
      const qs = new URLSearchParams();
      if (opts?.level) qs.set("level", opts.level);
      if (opts?.tail != null) qs.set("tail", String(opts.tail));
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const res = await json(
        z.object({ entries: z.array(BrowserConsoleEntry) }),
        `${BrowserRoutes.console(sessionId)}${suffix}`,
        { signal: opts?.signal ?? null },
      );
      return res.entries;
    },
    async network(sessionId, opts) {
      const qs = new URLSearchParams();
      if (opts?.failedOnly) qs.set("failedOnly", "1");
      if (opts?.tail != null) qs.set("tail", String(opts.tail));
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const res = await json(
        z.object({ entries: z.array(BrowserNetworkEntry) }),
        `${BrowserRoutes.network(sessionId)}${suffix}`,
        { signal: opts?.signal ?? null },
      );
      return res.entries;
    },
    har: (sessionId, signal) => json(BrowserHarResult, BrowserRoutes.har(sessionId), { signal: signal ?? null }),
    setViewport: (sessionId, spec, signal) => postJson(BrowserSession, BrowserRoutes.viewport(sessionId), spec, signal),
    screenshot(sessionId, opts) {
      const qs = new URLSearchParams();
      if (opts?.format) qs.set("format", opts.format);
      if (opts?.fullPage) qs.set("fullPage", "1");
      if (opts?.settleMs !== undefined && opts.settleMs > 0) {
        qs.set("settleMs", String(Math.min(5_000, Math.round(opts.settleMs))));
      }
      if (opts?.quality !== undefined && Number.isFinite(opts.quality)) {
        qs.set("quality", String(Math.max(30, Math.min(95, Math.round(opts.quality)))));
      }
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return json(Screenshot, `${BrowserRoutes.screenshot(sessionId)}${suffix}`, { signal: opts?.signal ?? null });
    },
    wait: (sessionId, input, signal) =>
      postJson(
        BrowserWaitResult,
        BrowserRoutes.wait(sessionId),
        input,
        signal,
        Math.max(30_000, (input.timeoutMs ?? 15_000) + 15_000),
      ),
    emergencyStop: (sessionId, reason, signal) =>
      postJson(BrowserSession, BrowserRoutes.emergencyStop(sessionId), reason ? { reason } : {}, signal),
    issueStreamTicket: (sessionId, signal) =>
      postJson(BrowserStreamTicket, BrowserRoutes.streamTicket(sessionId), {}, signal),
    connectStream(sessionId, callbacks, options = {}) {
      const lifetime = new AbortController();
      const parentSignal = options.signal;
      const onParentAbort = () => close();
      if (parentSignal) {
        if (parentSignal.aborted) lifetime.abort(parentSignal.reason);
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      const WsCtor = options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
      let ws: WebSocket | null = null;
      let video: ReturnType<typeof browserVideoReceiver> | null = null;
      let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
      let previewTimer: ReturnType<typeof setTimeout> | null = null;
      const clearFirstFrameTimer = () => {
        if (firstFrameTimer !== null) clearTimeout(firstFrameTimer);
        if (previewTimer !== null) clearTimeout(previewTimer);
        firstFrameTimer = null;
        previewTimer = null;
      };
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let actionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
      let triggerFallbackTick: (() => void) | null = null;
      let removeVisibilityListener: (() => void) | null = null;
      let closed = lifetime.signal.aborted;

      let httpActive = false;
      let page: AbortController | null = null;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let retriedDirect = false;
      let generation = 0;
      const stopSocket = () => {
        generation++;
        video?.close();
        video = null;
        clearFirstFrameTimer();
        const previous = ws;
        ws = null;
        try {
          previous?.close();
        } catch {}
      };
      const stopHttp = () => {
        removeVisibilityListener?.();
        removeVisibilityListener = null;
        httpActive = false;
      };
      const forbidden = (err: unknown): err is HostRequestError =>
        err instanceof HostRequestError && (err.status === 401 || err.status === 403);
      const deny = (error: HostRequestError) => {
        callbacks.onError?.(error);
        close();
      };

      const scheduleActionRefresh = () => {
        if (!triggerFallbackTick || closed || actionRefreshTimer) return;
        // Coalesce a burst from its first action. Continuous typing must not
        // keep pushing the refresh deadline into the future.
        actionRefreshTimer = setTimeout(
          () => {
            actionRefreshTimer = null;
            triggerFallbackTick?.();
          },
          deps.isRelayMetered?.() === false ? 50 : 250,
        );
      };

      const scheduleRetry = () => {
        if (closed || ws || retriedDirect || retryTimer !== null || globalThis.document?.hidden) return;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          retriedDirect = true;
          void start();
        }, DIRECT_RETRY_DELAY_MS);
      };

      const startHttpFallback = (relay: boolean, retryDirect = false) => {
        if (closed) return;
        if (httpActive) {
          if (!relay && retryDirect) scheduleRetry();
          return;
        }
        httpActive = true;
        const metered = () => relay && deps.isRelayMetered?.() !== false;
        const stopPage = () => {
          if (retryTimer !== null) clearTimeout(retryTimer);
          retryTimer = null;
          page?.abort();
          page = null;
          triggerFallbackTick = null;
          if (pollTimer) clearTimeout(pollTimer);
          if (actionRefreshTimer) clearTimeout(actionRefreshTimer);
          pollTimer = actionRefreshTimer = null;
        };

        const poll = (signal: AbortSignal, awaitMetering = false) => {
          let inFlight = false;
          let refreshPending = false;
          const tick = async (afterAction = false) => {
            if (signal.aborted) return;
            if (inFlight) {
              refreshPending ||= afterAction;
              return;
            }
            refreshPending = false;
            inFlight = true;
            try {
              const shot = await client.screenshot(sessionId, {
                format: "jpeg",
                ...(metered() ? { quality: 52 } : {}),
                signal,
              });
              if (!signal.aborted && shot.base64) {
                const dimensions = shot.width && shot.height ? shot : frameDimensions(shot.base64, shot.mime);
                callbacks.onFrame({
                  dataBase64: shot.base64,
                  mime: shot.mime,
                  width: dimensions?.width ?? 0,
                  height: dimensions?.height ?? 0,
                  viewportWidth: shot.viewportWidth,
                  viewportHeight: shot.viewportHeight,
                  timestamp: Date.now(),
                });
                // The first authenticated response can confirm an unmetered
                // route. Upgrade once and never retry an unsupported stream here.
                if (awaitMetering && !signal.aborted && deps.getRouteKind?.() === "relay" && !metered()) {
                  stopPage();
                  onVisibility();
                }
              }
            } catch (error) {
              if (!signal.aborted && forbidden(error)) deny(error);
            } finally {
              inFlight = false;
              if (refreshPending) void tick();
            }
          };
          triggerFallbackTick = () => void tick(true);
          const schedulePoll = () => {
            if (signal.aborted) return;
            pollTimer = setTimeout(
              () => {
                void tick();
                schedulePoll();
              },
              relay ? (metered() ? 2_500 : 750) : ws ? DIRECT_PREVIEW_DELAY_MS : 450,
            );
          };
          callbacks.onReady?.({ sessionId, backend: "http_fallback" });
          void tick();
          schedulePoll();
        };

        const stream = async (signal: AbortSignal) => {
          const abort = new AbortController();
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          const cancel = () => {
            abort.abort();
            void reader?.cancel().catch(() => {});
          };
          signal.addEventListener("abort", cancel, { once: true });
          let deadline = setTimeout(cancel, FIRST_FRAME_TIMEOUT_MS);
          try {
            const res = await deps.request(BrowserRoutes.streamHttp(sessionId), {
              signal: abort.signal,
              retry: false,
            });
            if (
              abort.signal.aborted ||
              !res.body ||
              !res.ok ||
              res.headers.get("content-type") !== BROWSER_STREAM_TYPE
            ) {
              await res.body?.cancel().catch(() => {});
              return;
            }
            reader = res.body.getReader();
            const parser = new BrowserFrameReader();
            let ready = false;
            while (!abort.signal.aborted) {
              const { done, value } = await reader.read();
              if (done || abort.signal.aborted || metered()) break;
              parser.push(value, (jpeg, viewportWidth, viewportHeight) => {
                if (abort.signal.aborted) return;
                const size = probeImageDimensionsFromBytes(jpeg, "image/jpeg");
                if (!size) throw new Error("Invalid browser stream JPEG");
                if (!ready) {
                  ready = true;
                  callbacks.onReady?.({ sessionId, backend: "cdp" });
                }
                callbacks.onFrame({
                  jpeg,
                  mime: "image/jpeg",
                  ...size,
                  viewportWidth,
                  viewportHeight,
                  timestamp: Date.now(),
                });
              });
              if (ready) {
                clearTimeout(deadline);
                deadline = setTimeout(cancel, 35_000);
              }
            }
          } catch (error) {
            if (!signal.aborted && forbidden(error)) deny(error);
          } finally {
            clearTimeout(deadline);
            signal.removeEventListener("abort", cancel);
            abort.abort();
            await reader?.cancel().catch(() => {});
            if (!signal.aborted) poll(signal);
          }
        };

        const onVisibility = () => {
          if (closed) return;
          if (globalThis.document?.hidden) {
            if (!relay) stopSocket();
            stopPage();
            return;
          }
          if (page) return;
          page = new AbortController();
          if (relay && !metered()) void stream(page.signal);
          else poll(page.signal, relay);
          if (!relay && retryDirect) scheduleRetry();
        };
        globalThis.document?.addEventListener?.("visibilitychange", onVisibility);
        removeVisibilityListener = () => {
          globalThis.document?.removeEventListener?.("visibilitychange", onVisibility);
          stopPage();
        };
        onVisibility();
      };

      let advertisedCaps: { h264: boolean } | null = null;
      let receivingVideo = false;
      const start = async () => {
        if (closed) return;
        receivingVideo = false;
        const attempt = ++generation;
        const stale = () => closed || generation !== attempt;
        const directBase = deps.getDirectBaseUrl?.() ?? deps.getBaseUrl?.() ?? deps.baseUrl ?? "";
        const streamBase = viewerSocketBase(
          directBase || globalThis.location?.origin || "",
          deps.getLanSocketOrigin?.(),
        );
        const isRelay = deps.getRouteKind?.() === "relay";
        if (!WsCtor || isRelay || !streamBase) {
          startHttpFallback(isRelay);
          return;
        }
        try {
          const ticket = await client.issueStreamTicket?.(sessionId, lifetime.signal);
          if (!ticket || stale()) return;
          const wsUrl = viewerSocketUrl(streamBase, ticket.wsPath);
          wsUrl.searchParams.set("ticket", ticket.id);
          const sock = new WsCtor(wsUrl.toString());
          sock.binaryType = "arraybuffer";
          ws = sock;
          let opened = false;
          let backend = "cdp";
          const acceptFrame = () => {
            clearFirstFrameTimer();
            if (httpActive) {
              stopHttp();
              callbacks.onReady?.({ sessionId, backend });
            }
          };
          const fallback = () => {
            if (stale() || ws !== sock) return;
            stopSocket();
            startHttpFallback(deps.getRouteKind?.() === "relay", true);
          };
          firstFrameTimer = setTimeout(fallback, FIRST_FRAME_TIMEOUT_MS);
          if (!httpActive) {
            previewTimer = setTimeout(() => {
              if (!stale() && ws === sock) startHttpFallback(false, true);
            }, DIRECT_PREVIEW_DELAY_MS);
          }
          const binaryParser = new BrowserFrameReader();
          let reportedHz = 60;
          if (
            callbacks.onVideoTrack &&
            !isLoopbackHostname(streamBase.hostname) &&
            typeof RTCPeerConnection !== "undefined"
          ) {
            video = browserVideoReceiver(
              (message) => {
                if (!stale() && ws === sock && sock.readyState === 1) sock.send(JSON.stringify(message));
              },
              callbacks.onVideoTrack,
              acceptFrame,
            );
          }
          sock.addEventListener("open", () => {
            opened = true;
            if ((advertisedCaps || video) && ws === sock && sock.readyState === 1) {
              sock.send(
                JSON.stringify({
                  type: "capabilities",
                  h264: advertisedCaps?.h264 ?? false,
                  ...(video && { webrtc: true }),
                }),
              );
            }
          });
          sock.addEventListener("message", (ev) => {
            if (stale() || ws !== sock) return;
            // Unified binary Browser frame path (8-byte BE header + raw JPEG or H.264 Annex-B).
            if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
              if (video?.playing) return;
              const displayHz = callbacks.getDisplayHz?.();
              if (displayHz && displayHz !== reportedHz && sock.readyState === 1) {
                reportedHz = displayHz;
                sock.send(JSON.stringify({ type: "display", displayHz }));
              }
              try {
                const receive: Parameters<BrowserFrameReader["pushMessage"]>[1] = (
                  payload,
                  viewportWidth,
                  viewportHeight,
                  meta,
                ) => {
                  if (stale() || ws !== sock || payload.byteLength === 0) return;
                  if (meta.codec === "h264") {
                    if (advertisedCaps?.h264 === false) return;
                    if (meta.isKeyframe) acceptFrame();
                    else if (httpActive) return;
                    receivingVideo = true;
                    callbacks.onFrame({
                      h264: payload,
                      isKeyframe: meta.isKeyframe,
                      mime: "video/h264",
                      width: viewportWidth,
                      height: viewportHeight,
                      viewportWidth,
                      viewportHeight,
                      timestamp: Date.now(),
                    });
                    return;
                  }
                  const size = probeImageDimensionsFromBytes(payload, "image/jpeg");
                  if (!size) return;
                  receivingVideo = false;
                  acceptFrame();
                  callbacks.onFrame({
                    jpeg: payload,
                    mime: "image/jpeg",
                    width: size.width,
                    height: size.height,
                    viewportWidth: viewportWidth || size.width,
                    viewportHeight: viewportHeight || size.height,
                    timestamp: Date.now(),
                  });
                };
                if (ev.data instanceof ArrayBuffer) binaryParser.pushMessage(ev.data, receive);
                else
                  binaryParser.pushWithMeta(
                    new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength),
                    receive,
                  );
              } catch {
                // ignore malformed binary frame
              }
              return;
            }
            try {
              const msg = JSON.parse(String(ev.data));
              if (msg?.type === "rtc_start" || msg?.type === "rtc_answer" || msg?.type === "rtc_stop") {
                video?.signal(msg);
              } else if (msg?.type === "frame" && typeof msg.dataBase64 === "string") {
                if (video?.playing) return;
                const dimensions = frameDimensions(msg.dataBase64, msg.mime || "image/jpeg");
                if (dimensions) {
                  receivingVideo = false;
                  acceptFrame();
                } else if (httpActive) return;
                callbacks.onFrame({
                  dataBase64: msg.dataBase64,
                  mime: msg.mime || "image/jpeg",
                  width: dimensions?.width ?? Number(msg.width ?? 0),
                  height: dimensions?.height ?? Number(msg.height ?? 0),
                  viewportWidth: Number(msg.viewportWidth ?? msg.width) || undefined,
                  viewportHeight: Number(msg.viewportHeight ?? msg.height) || undefined,
                  timestamp: Number(msg.timestamp) || Date.now(),
                });
              } else if (msg?.type === "ready") {
                backend = String(msg.backend || "cdp");
                if (!httpActive) callbacks.onReady?.({ sessionId, backend });
              } else if (msg?.type === "stream_mode" && (msg.mode === "still_jpeg" || msg.mode === "dynamic_h264")) {
                if (!httpActive) callbacks.onStreamMode?.({ mode: msg.mode, fps: Number(msg.fps ?? 0) });
              } else if (msg?.type === "error") {
                if (httpActive) return fallback();
                callbacks.onError?.(new Error(String(msg.message || "Browser stream error")));
              }
            } catch {
              // ignore malformed frame
            }
          });
          sock.addEventListener("error", () => {
            if (!opened) fallback();
          });
          sock.addEventListener("close", (ev) => {
            if (stale() || ws !== sock) return;
            clearFirstFrameTimer();
            video?.close();
            video = null;
            ws = null;
            if (httpActive || !opened || ev.code === 1011) {
              startHttpFallback(deps.getRouteKind?.() === "relay", true);
            } else if (!closed) {
              callbacks.onClose?.("closed");
            }
          });
        } catch (error) {
          if (stale()) return;
          if (forbidden(error)) deny(error);
          else startHttpFallback(deps.getRouteKind?.() === "relay");
        }
      };

      const close = () => {
        if (closed) return;
        closed = true;
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        lifetime.abort();
        stopSocket();
        stopHttp();
        callbacks.onClose?.("closed");
      };

      deps.onRouteChange?.(() => {
        if (closed) return;
        stopSocket();
        stopHttp();
        retriedDirect = false;
        callbacks.onReconnecting?.();
        void start();
      }, lifetime.signal);
      void start();

      return {
        async sendInput(action) {
          if (closed) return;
          if (!httpActive && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: "input", action }));
            return;
          }
          await client.rawInput?.(sessionId, action, lifetime.signal);
          scheduleActionRefresh();
        },
        sendCapabilities(caps) {
          if (closed) return;
          advertisedCaps = { h264: Boolean(caps.h264) };
          if (ws && ws.readyState === 1) {
            ws.send(
              JSON.stringify({ type: "capabilities", h264: advertisedCaps.h264, ...(video && { webrtc: true }) }),
            );
            if (receivingVideo && !advertisedCaps.h264) {
              receivingVideo = false;
              startHttpFallback(false, true);
            }
          }
        },
        navigate(url) {
          if (closed) return;
          if (!httpActive && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "navigate", url }));
          else
            void client
              .navigate(sessionId, url, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        back() {
          if (closed) return;
          if (!httpActive && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "back" }));
          else
            void client
              .back(sessionId, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        forward() {
          if (closed) return;
          if (!httpActive && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "forward" }));
          else
            void client
              .forward(sessionId, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        reload(hard) {
          if (closed) return;
          if (!httpActive && ws && ws.readyState === 1)
            ws.send(JSON.stringify({ type: "reload", hard: Boolean(hard) }));
          else
            void client
              .reload(sessionId, { hard: Boolean(hard) }, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        close,
      };
    },
    takeControl: (sessionId, signal) => postJson(BrowserInputLease, BrowserRoutes.lease(sessionId), {}, signal),
    renewLease: (sessionId, leaseId, signal) =>
      postJson(BrowserInputLease, BrowserRoutes.leaseRenew(sessionId, leaseId), {}, signal),
    async releaseControl(sessionId, leaseId, signal) {
      await deps.request(BrowserRoutes.releaseLease(sessionId, leaseId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    requestHandoff: (sessionId, input, signal) =>
      postJson(
        BrowserHandoffState,
        BrowserRoutes.handoff(sessionId),
        { reason: input.reason, kind: input.kind ?? "custom" },
        signal,
      ),
    resumeHandoff: (sessionId, input = {}, signal) =>
      postJson(BrowserSession, BrowserRoutes.handoffResume(sessionId), input, signal),
    cancelHandoff: (sessionId, input = {}, signal) =>
      postJson(BrowserSession, BrowserRoutes.handoffCancel(sessionId), input, signal),
  };

  return client;
}
