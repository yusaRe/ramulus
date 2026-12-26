// HTTP routes for Ramulus Computer V2 mounted at `/api/computer/*`.
// Stateless L1 handler delegating domain/security/media logic to `ComputerCoordinator` & `MediaBroker`.
import {
  type CompanionTokenPrincipal,
  ComputerControlBatchRequest,
  ComputerControlEnvelope,
  ComputerHandoffKind,
  ComputerInputAction,
  ComputerLiveCredentialsUpdateRequest,
  ComputerLiveInstruction,
  ComputerLiveModeTransferRequest,
  ComputerLiveOverlayUpsertRequest,
  ComputerLiveRunnerStartRequest,
  ComputerLoopTelemetryEntry,
  ComputerObserveAfterOptions,
  ComputerOpenSession,
  ComputerRecordingOptions,
  ComputerSettings,
  type DeviceGrant,
} from "@ramulus/core";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AgentPrincipal } from "../application/agents/access.ts";
import type { HostInstance } from "../host.ts";
import { type ComputerActor, ComputerError } from "./coordinator.ts";

interface ComputerRequestAccess {
  authorityId: string;
  actorKind: "local-operator" | "browser" | "device" | "agent" | "companion_turn";
  grant: DeviceGrant | null;
  agentPrincipal?: AgentPrincipal | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
}

type ComputerEnv = { Variables: { access?: ComputerRequestAccess } };

const fail = (
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503,
  code: string,
  message: string,
  detail?: Record<string, unknown>,
  nextAction?: Record<string, unknown> | string,
) => c.json({ error: { code, message, ...(detail ? { detail } : {}), ...(nextAction ? { nextAction } : {}) } }, status);

const limitBody = (maxSize: number) =>
  bodyLimit({ maxSize, onError: (c) => fail(c, 413, "body_too_large", "Computer request body too large") });

const CONTROL_BODY_BYTES = 64 * 1024;
const SCRIPT_BODY_BYTES = 512 * 1024;
const CLIPBOARD_BODY_BYTES = 10 * 1024 * 1024;
const FILE_UPLOAD_BODY_BYTES = 34 * 1024 * 1024;
const FILE_UPLOAD_BASE64_MAX_CHARS = Math.ceil((24 * 1024 * 1024) / 3) * 4 + 4;

const UpdateSessionBody = z.object({
  workspaceId: z.string().min(1).nullable().optional(),
  name: z.string().trim().max(80).nullable().optional(),
  customTitle: z.string().trim().max(160).nullable().optional(),
});

const DisplayMoveWindowBody = z.object({
  pid: z.number().int().positive(),
  windowId: z.number().int().positive(),
});

const DisplayLaunchBody = z.object({
  app: z.string().trim().min(1).max(256).optional(),
  url: z.string().trim().min(1).max(4096).optional(),
});

const DisplayCurtainBody = z.object({
  active: z.boolean(),
});

const WebRtcOfferBody = z.object({
  sdp: z.string().min(1),
  type: z.literal("offer").default("offer"),
  directTicket: z.string().uuid().optional(),
});

const WebRtcIceBody = z.object({
  peerId: z.string().min(1),
  candidate: z.object({
    candidate: z.string(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().nullable().optional(),
  }),
});

const InspectBody = z.object({
  since: z.union([z.number(), z.string()]).optional(),
  query: z.string().max(500).optional(),
  screenshot: z.enum(["none", "jpeg", "png"]).optional(),
  maxElements: z.number().int().min(1).max(5000).optional(),
  maxDepth: z.number().int().min(1).max(64).optional(),
});

const ActBody = z.object({
  token: z.string().min(1).max(256),
  op: z.enum(["click", "double-click", "right-click", "set-value", "focus", "menu"]),
  value: z.string().max(16_384).optional(),
  menuPath: z.string().max(512).optional(),
  geometryEpoch: z.number().int().nonnegative().optional(),
  observeAfter: ComputerObserveAfterOptions.optional(),
  observedFrameSeq: z.number().int().nonnegative().optional(),
  expectedGeometryEpoch: z.number().int().nonnegative().optional(),
});

const InputBody = z.object({
  leaseId: z.string().min(1).optional(),
  action: ComputerInputAction,
  preserveHostPointer: z.boolean().optional(),
  observeAfter: ComputerObserveAfterOptions.optional(),
  observedFrameSeq: z.number().int().nonnegative().optional(),
  expectedGeometryEpoch: z.number().int().nonnegative().optional(),
});

const AnnotationsClearBody = z.object({
  ids: z.array(z.string().min(1).max(128)).max(32).optional(),
});

const BargeInBody = z.object({
  speech: z
    .object({
      liveRunId: z.string().min(1).max(128),
      pendingCommandId: z.string().min(8).max(128).optional(),
    })
    .optional(),
  reason: z.string().max(256).optional(),
});

const BatchBody = z.object({
  steps: z.array(z.record(z.string(), z.unknown())).max(64),
});

const ScriptBody = z.object({
  code: z.string().min(1).max(256_000),
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
});

const WaitBody = z.object({
  until: z.enum(["change", "text", "element", "gone"]),
  text: z.string().max(1000).optional(),
  query: z.string().max(1000).optional(),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
});

const HandoffBody = z.object({
  reason: z.string().trim().min(1).max(1000),
  kind: ComputerHandoffKind.optional(),
});

const HandoffResumeBody = z.object({
  handoffId: z.string().min(1).optional(),
  note: z.string().max(1000).nullable().optional(),
});

const RecordBody = ComputerRecordingOptions.extend({
  action: z.enum(["start", "startConfigured", "stop"]),
});

const EmergencyStopBody = z.object({
  reason: z.string().max(500).optional(),
  requestId: z.string().min(1).max(128).optional(),
});

const ClipboardWriteBody = z
  .object({
    text: z.string().max(1_048_576).optional(),
    imageBase64: z.string().max(11_000_000).optional(),
    filePath: z.string().min(1).max(2048).optional(),
  })
  .refine((v) => Boolean(v.text !== undefined || v.imageBase64 || v.filePath), {
    message: "text, imageBase64, or filePath is required",
  });

const FileUploadBody = z.object({
  name: z.string().min(1).max(256),
  dataBase64: z.string().min(1).max(FILE_UPLOAD_BASE64_MAX_CHARS),
  mime: z.string().max(128).optional(),
  copyToClipboard: z.boolean().optional(),
});

const ApprovalRespondBody = z.object({
  approvalId: z.string().min(1),
  decision: z.enum(["approve", "deny", "takeover"]),
});

const AttachBrowserBody = z.object({
  browserSessionId: z.string().min(1).nullable().optional(),
});

function actorFrom(c: Context<ComputerEnv>): ComputerActor {
  const access = c.get("access");
  return {
    kind: access?.actorKind ?? "local-operator",
    actorId: access?.companionPrincipal
      ? `companion:${access.companionPrincipal.companionId}`
      : (access?.authorityId ?? "local-operator"),
    deviceGrant: access?.grant ?? null,
    agentPrincipal: access?.agentPrincipal ?? null,
    companionPrincipal: access?.companionPrincipal ?? null,
  };
}

export function computerHttpRoutes(host: HostInstance, opts?: { relay?: boolean }): Hono<ComputerEnv> {
  const app = new Hono<ComputerEnv>();
  const { computer, mediaBroker } = host;
  const isRelaySurface = Boolean(opts?.relay);

  app.onError((err, c) => {
    if (err instanceof ComputerError) {
      c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
      return fail(c, err.status, err.code, err.message, err.detail, err.nextAction);
    }
    throw err;
  });

  app.get("/status", async (c) => {
    c.header("cache-control", "no-store");
    const freshParam = c.req.query("fresh");
    const fresh = freshParam === "1" || freshParam === "true";
    return c.json(await computer.status(c.req.raw.signal, fresh ? { fresh: true } : undefined));
  });

  app.post("/reconnect", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await computer.reconnect(actorFrom(c), c.req.raw.signal));
  });

  app.get("/targets", async (c) => {
    c.header("cache-control", "no-store");
    const appName = c.req.query("app") || undefined;
    const displayRaw = c.req.query("displayId");
    const displayId = displayRaw !== undefined ? Number.parseInt(displayRaw, 10) : undefined;
    const filter = {
      ...(appName ? { app: appName } : {}),
      ...(displayId !== undefined && Number.isFinite(displayId) ? { displayId } : {}),
    };
    return c.json(await computer.listTargets(filter, actorFrom(c), c.req.raw.signal));
  });

  app.get("/displays/:id/windows", async (c) => {
    c.header("cache-control", "no-store");
    const displayId = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(displayId)) return fail(c, 400, "bad_request", "Invalid display ID");
    return c.json({ windows: await computer.listDisplayWindows(displayId, actorFrom(c), c.req.raw.signal) });
  });

  app.post("/displays/:id/move-window", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const displayId = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(displayId)) return fail(c, 400, "bad_request", "Invalid display ID");
    const parsed = DisplayMoveWindowBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid window move payload");
    return c.json(await computer.moveWindowToDisplay(displayId, parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/displays/:id/launch", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const displayId = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(displayId)) return fail(c, 400, "bad_request", "Invalid display ID");
    const parsed = DisplayLaunchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (!parsed.data.app && !parsed.data.url)) {
      return fail(c, 400, "bad_request", "Provide app or url to launch on display");
    }
    return c.json(
      await computer.launchOnDisplay(
        displayId,
        {
          ...(parsed.data.app !== undefined ? { app: parsed.data.app } : {}),
          ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
      201,
    );
  });

  app.post("/displays/:id/curtain", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const displayId = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(displayId)) return fail(c, 400, "bad_request", "Invalid display ID");
    const parsed = DisplayCurtainBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid privacy curtain payload");
    return c.json(await computer.setDisplayCurtain(displayId, parsed.data.active, actorFrom(c), c.req.raw.signal));
  });

  app.get("/sessions", (c) => {
    c.header("cache-control", "no-store");
    return c.json(computer.listSessions(actorFrom(c)));
  });

  app.post("/sessions", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerOpenSession.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid session open payload");
    const session = await computer.openSession(
      {
        targetId: parsed.data.targetId,
        ...(parsed.data.workspaceId !== undefined ? { workspaceId: parsed.data.workspaceId } : {}),
        ...(parsed.data.agentId !== undefined ? { agentId: parsed.data.agentId } : {}),
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.customTitle !== undefined ? { customTitle: parsed.data.customTitle } : {}),
        ...(parsed.data.lifecycle !== undefined ? { lifecycle: parsed.data.lifecycle } : {}),
        ...(parsed.data.reuse !== undefined ? { reuse: parsed.data.reuse } : {}),
        ...(parsed.data.qualityPreset !== undefined ? { qualityPreset: parsed.data.qualityPreset } : {}),
        ...(parsed.data.isolationMode !== undefined ? { isolationMode: parsed.data.isolationMode } : {}),
        ...(parsed.data.mode !== undefined ? { mode: parsed.data.mode } : {}),
        ...(parsed.data.liveSubMode !== undefined ? { liveSubMode: parsed.data.liveSubMode } : {}),
      },
      actorFrom(c),
      c.req.raw.signal,
    );
    return c.json(session, 201);
  });

  app.get("/sessions/:id", (c) => {
    c.header("cache-control", "no-store");
    return c.json(computer.getSession(c.req.param("id"), actorFrom(c)));
  });

  app.patch("/sessions/:id", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = UpdateSessionBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid session update payload");
    return c.json(
      computer.updateSession(
        c.req.param("id"),
        {
          ...(parsed.data.workspaceId !== undefined ? { workspaceId: parsed.data.workspaceId } : {}),
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.customTitle !== undefined ? { customTitle: parsed.data.customTitle } : {}),
        },
        actorFrom(c),
      ),
    );
  });

  app.delete("/sessions/:id", async (c) => {
    const id = c.req.param("id");
    if (id === "all") {
      return c.json(await computer.closeAllSessions("operator_close_all", actorFrom(c), c.req.raw.signal));
    }
    await computer.closeSession(id, actorFrom(c), c.req.raw.signal);
    return c.body(null, 204);
  });

  app.post("/sessions/:id/stream-ticket", async (c) => {
    c.header("cache-control", "no-store");
    const remoteCfg = host.remoteAccess.getConfig();
    return c.json(
      await mediaBroker.issueStreamTicketWithDirect(c.req.param("id"), actorFrom(c), {
        allowLan: !isRelaySurface && Boolean(remoteCfg.lanEnabled),
        allowTailscale: !isRelaySurface && Boolean(remoteCfg.tailscaleOrigin),
        signal: c.req.raw.signal,
      }),
      201,
    );
  });

  app.get("/sessions/:id/stream-http", (c) => {
    const sessionId = c.req.param("id");
    const actor = actorFrom(c);
    if (c.req.method === "HEAD") {
      const session = computer.getSession(sessionId, actor);
      computer.assertSessionViewable(session, actor);
      return c.body(null, 200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
    }
    const relayLite = isRelaySurface && host.remoteAccess.isFreeRelayTier();
    const stream = mediaBroker.openHttpStream(sessionId, actor, c.req.raw.signal, { relayLite });
    return c.newResponse(stream, 200, {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-ramulus-stream": "1",
      ...(relayLite ? { "x-ramulus-relay-lite": "1" } : {}),
    });
  });

  app.post("/sessions/:id/control", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerControlEnvelope.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid computer control envelope");
    return c.json(await computer.dispatchControl(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/control-batch", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerControlBatchRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid computer control batch payload");
    const sessionId = c.req.param("id");
    const actor = actorFrom(c);
    const results: Array<{
      seq: number;
      outcome: { ok: true } | { ok: false; code: string; message: string };
    }> = [];
    let lastAppliedSeq: number | null = null;
    let abortedAtSeq: number | null = null;

    for (const item of parsed.data.items) {
      const envelope: ComputerControlEnvelope = {
        type: "input",
        seq: item.seq,
        leaseId: item.leaseId,
        ...(item.preserveHostPointer !== undefined ? { preserveHostPointer: item.preserveHostPointer } : {}),
        ...(item.observedFrameSeq !== undefined ? { observedFrameSeq: item.observedFrameSeq } : {}),
        ...(item.expectedGeometryEpoch !== undefined ? { expectedGeometryEpoch: item.expectedGeometryEpoch } : {}),
        ...(item.observeAfter !== undefined ? { observeAfter: item.observeAfter } : {}),
        action: item.action,
      };
      try {
        await computer.dispatchControl(sessionId, envelope, actor, c.req.raw.signal);
        results.push({ seq: item.seq, outcome: { ok: true } });
        lastAppliedSeq = item.seq;
      } catch (err) {
        const code = err instanceof ComputerError ? err.code : "input_failed";
        const message = err instanceof ComputerError ? err.message : "Computer control failed";
        results.push({ seq: item.seq, outcome: { ok: false, code, message } });
        if (
          code === "input_unknown" ||
          code === "lease_inactive" ||
          code === "target_lost" ||
          code === "session_paused" ||
          code === "forbidden" ||
          code === "stale_epoch" ||
          code === "stale_geometry_epoch" ||
          code === "stale_frame_nack" ||
          code === "physical_preempt"
        ) {
          abortedAtSeq = item.seq;
          break;
        }
      }
    }
    return c.json({
      results,
      lastAppliedSeq,
      abortedAtSeq,
    });
  });

  app.post("/sessions/:id/webrtc/prepare", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const consent = await c.req.json().catch(() => null);
    if (isRelaySurface && consent?.allowManagedTurn === true && consent?.allowPublicDirect !== true) {
      c.header("cache-control", "no-store");
      return c.json(
        await mediaBroker.prepareManagedMedia(
          c.req.param("id"),
          actorFrom(c),
          () => host.cloudAccount.allocateViewerTurn(c.req.raw.signal),
          c.req.raw.signal,
        ),
      );
    }
    if (!isRelaySurface || consent?.allowPublicDirect !== true || consent?.allowManagedTurn === true) {
      return fail(c, 403, "forbidden", "Direct media requires device consent on a relay session");
    }
    c.header("cache-control", "no-store");
    return c.json(mediaBroker.prepareDirectMedia(c.req.param("id"), actorFrom(c)));
  });

  app.post("/sessions/:id/webrtc/offer", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = WebRtcOfferBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid WebRTC SDP offer");
    if (isRelaySurface !== Boolean(parsed.data.directTicket)) {
      return fail(c, 403, "forbidden", "WebRTC offer does not match its authorized route");
    }
    return c.json(await mediaBroker.handleWebRtcOffer(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/webrtc/ice", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = WebRtcIceBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid WebRTC ICE candidate");
    await mediaBroker.handleWebRtcIce(c.req.param("id"), parsed.data, actorFrom(c));
    return c.json({ ok: true });
  });

  app.post("/sessions/:id/lease", (c) => {
    const connectionId = c.req.header("x-ramulus-connection-id")?.trim() || null;
    return c.json(
      computer.takeControl(c.req.param("id"), actorFrom(c), {
        connectionId,
        liveGesture: c.req.query("liveGesture") === "1",
      }),
      201,
    );
  });

  app.post("/sessions/:id/lease/:leaseId/renew", (c) => {
    return c.json(computer.renewLease(c.req.param("id"), c.req.param("leaseId"), actorFrom(c)));
  });

  app.delete("/sessions/:id/lease/:leaseId", (c) => {
    computer.releaseControl(c.req.param("id"), c.req.param("leaseId"), actorFrom(c));
    return c.body(null, 204);
  });

  app.post("/sessions/:id/emergency-stop", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = EmergencyStopBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid emergency stop payload");
    return c.json(
      await computer.emergencyStop(c.req.param("id"), parsed.data.reason, actorFrom(c), parsed.data.requestId),
    );
  });

  app.post("/sessions/:id/resume", (c) => {
    return c.json(computer.resumeSession(c.req.param("id"), actorFrom(c)));
  });

  app.post("/sessions/:id/inspect", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = InspectBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid inspect parameters");
    return c.json(
      await computer.inspect(
        c.req.param("id"),
        {
          ...(parsed.data.since !== undefined ? { since: parsed.data.since } : {}),
          ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
          ...(parsed.data.screenshot !== undefined ? { screenshot: parsed.data.screenshot } : {}),
          ...(parsed.data.maxElements !== undefined ? { maxElements: parsed.data.maxElements } : {}),
          ...(parsed.data.maxDepth !== undefined ? { maxDepth: parsed.data.maxDepth } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/act", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ActBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid act payload");
    return c.json(
      await computer.act(
        c.req.param("id"),
        {
          token: parsed.data.token,
          op: parsed.data.op,
          ...(parsed.data.value !== undefined ? { value: parsed.data.value } : {}),
          ...(parsed.data.menuPath !== undefined ? { menuPath: parsed.data.menuPath } : {}),
          ...(parsed.data.geometryEpoch !== undefined ? { geometryEpoch: parsed.data.geometryEpoch } : {}),
          ...(parsed.data.observeAfter !== undefined ? { observeAfter: parsed.data.observeAfter } : {}),
          ...(parsed.data.observedFrameSeq !== undefined ? { observedFrameSeq: parsed.data.observedFrameSeq } : {}),
          ...(parsed.data.expectedGeometryEpoch !== undefined
            ? { expectedGeometryEpoch: parsed.data.expectedGeometryEpoch }
            : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/input", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = InputBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid computer input payload");
    return c.json(
      await computer.dispatchInput(
        c.req.param("id"),
        {
          ...(parsed.data.leaseId !== undefined ? { leaseId: parsed.data.leaseId } : {}),
          action: parsed.data.action,
          ...(parsed.data.preserveHostPointer !== undefined
            ? { preserveHostPointer: parsed.data.preserveHostPointer }
            : {}),
          ...(parsed.data.observeAfter !== undefined ? { observeAfter: parsed.data.observeAfter } : {}),
          ...(parsed.data.observedFrameSeq !== undefined ? { observedFrameSeq: parsed.data.observedFrameSeq } : {}),
          ...(parsed.data.expectedGeometryEpoch !== undefined
            ? { expectedGeometryEpoch: parsed.data.expectedGeometryEpoch }
            : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/batch", limitBody(SCRIPT_BODY_BYTES), async (c) => {
    const parsed = BatchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid batch steps");
    return c.json(await computer.batch(c.req.param("id"), parsed.data.steps, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/script", limitBody(SCRIPT_BODY_BYTES), async (c) => {
    const parsed = ScriptBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid script payload");
    return c.json(
      await computer.script(
        c.req.param("id"),
        parsed.data.code,
        { ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}) },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/wait", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = WaitBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid wait parameters");
    return c.json(
      await computer.wait(
        c.req.param("id"),
        {
          until: parsed.data.until,
          ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
          ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
          ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/handoff", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid handoff request");
    return c.json(
      computer.requestHandoff(
        c.req.param("id"),
        {
          reason: parsed.data.reason,
          ...(parsed.data.kind !== undefined ? { kind: parsed.data.kind } : {}),
        },
        actorFrom(c),
      ),
      201,
    );
  });

  app.post("/sessions/:id/handoff/resume", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffResumeBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid handoff resume payload");
    return c.json(
      computer.resumeHandoff(
        c.req.param("id"),
        {
          ...(parsed.data.handoffId !== undefined ? { handoffId: parsed.data.handoffId } : {}),
          ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
        },
        actorFrom(c),
      ),
    );
  });

  app.post("/sessions/:id/handoff/cancel", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffResumeBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid handoff cancel payload");
    return c.json(
      computer.cancelHandoff(
        c.req.param("id"),
        {
          ...(parsed.data.handoffId !== undefined ? { handoffId: parsed.data.handoffId } : {}),
          ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
        },
        actorFrom(c),
      ),
    );
  });

  app.post("/sessions/:id/record", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = RecordBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid record request");
    return c.json(
      await computer.record(
        c.req.param("id"),
        {
          ...parsed.data,
          action: parsed.data.action === "stop" ? "stop" : "start",
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.get("/sessions/:id/clipboard", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await computer.readClipboard(c.req.param("id"), actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/clipboard", limitBody(CLIPBOARD_BODY_BYTES), async (c) => {
    const parsed = ClipboardWriteBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid clipboard payload");
    return c.json(
      await computer.writeClipboard(
        c.req.param("id"),
        {
          ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
          ...(parsed.data.imageBase64 !== undefined ? { imageBase64: parsed.data.imageBase64 } : {}),
          ...(parsed.data.filePath !== undefined ? { filePath: parsed.data.filePath } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.get("/sessions/:id/files", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ files: computer.listRecentFiles(c.req.param("id"), actorFrom(c)) });
  });

  app.post("/sessions/:id/files", limitBody(FILE_UPLOAD_BODY_BYTES), async (c) => {
    const parsed = FileUploadBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid file upload payload");
    return c.json(
      await computer.uploadSessionFile(
        c.req.param("id"),
        {
          name: parsed.data.name,
          dataBase64: parsed.data.dataBase64,
          ...(parsed.data.mime !== undefined ? { mime: parsed.data.mime } : {}),
          ...(parsed.data.copyToClipboard !== undefined ? { copyToClipboard: parsed.data.copyToClipboard } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
      201,
    );
  });

  app.get("/sessions/:id/audit", (c) => {
    c.header("cache-control", "no-store");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
    return c.json({
      events: computer.listAuditEvents(c.req.param("id"), actorFrom(c), Number.isFinite(limit) ? limit : 100),
    });
  });

  app.post("/sessions/:id/approval", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ApprovalRespondBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid approval response");
    return c.json(computer.respondApproval(c.req.param("id"), parsed.data, actorFrom(c)));
  });

  app.post("/sessions/:id/attach-browser", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = AttachBrowserBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid attach-browser payload");
    return c.json(computer.attachBrowser(c.req.param("id"), parsed.data.browserSessionId ?? null, actorFrom(c)));
  });

  app.post("/sessions/:id/annotations", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLiveOverlayUpsertRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid live annotations payload");
    return c.json(await computer.upsertAnnotations(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.delete("/sessions/:id/annotations", async (c) => {
    const contentLength = Number.parseInt(c.req.header("content-length") ?? "0", 10);
    if (Number.isFinite(contentLength) && contentLength > CONTROL_BODY_BYTES) {
      return fail(c, 413, "body_too_large", "Computer request body too large");
    }
    let rawBody: unknown = null;
    if (c.req.raw.body !== null) {
      const rawText = await c.req.text().catch(() => "");
      if (Buffer.byteLength(rawText, "utf8") > CONTROL_BODY_BYTES) {
        return fail(c, 413, "body_too_large", "Computer request body too large");
      }
      if (rawText.trim()) {
        try {
          rawBody = JSON.parse(rawText);
        } catch {
          return fail(c, 400, "bad_request", "Invalid annotations clear payload");
        }
      }
    }
    let ids: string[] | undefined;
    if (rawBody !== null) {
      const parsed = AnnotationsClearBody.safeParse(rawBody);
      if (!parsed.success) return fail(c, 400, "bad_request", "Invalid annotations clear payload");
      ids = parsed.data.ids;
    } else {
      const repeated = c.req.queries("id");
      const csv = c.req.query("ids");
      const collected = [...(repeated ?? []), ...(csv ? csv.split(",").map((s) => s.trim()) : [])].filter(Boolean);
      if (collected.length > 0) ids = collected.slice(0, 32);
    }
    return c.json(await computer.clearAnnotations(c.req.param("id"), ids, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/mode", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLiveModeTransferRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid mode transfer payload");
    return c.json(await computer.transferMode(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/barge-in", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = BargeInBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid barge-in payload");
    return c.json(
      await computer.triggerBargeIn(c.req.param("id"), parsed.data.reason, actorFrom(c), parsed.data.speech),
    );
  });

  app.get("/sessions/:id/ai-frame", async (c) => {
    c.header("cache-control", "no-store");
    const maxEdgeRaw = c.req.query("maxEdge");
    const parsedMaxEdge = maxEdgeRaw !== undefined ? Number.parseInt(maxEdgeRaw, 10) : undefined;
    const maxEdge =
      parsedMaxEdge !== undefined && Number.isFinite(parsedMaxEdge) && parsedMaxEdge >= 256 && parsedMaxEdge <= 2048
        ? parsedMaxEdge
        : undefined;
    return c.json(
      await computer.getAiVisionFrame(
        c.req.param("id"),
        { ...(maxEdge !== undefined ? { maxEdge } : {}) },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/live-loop/start", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLiveRunnerStartRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid live loop start payload");
    return c.json(await computer.startLiveLoop(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/live-loop/instruction", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLiveInstruction.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid Live instruction");
    return c.json(await computer.sendLiveInstruction(c.req.param("id"), parsed.data, actorFrom(c)));
  });

  app.post("/sessions/:id/live-loop/stop", async (c) => {
    return c.json(await computer.stopLiveLoop(c.req.param("id"), actorFrom(c)));
  });

  app.get("/sessions/:id/live-loop", (c) => {
    c.header("cache-control", "no-store");
    return c.json(computer.getLiveLoopStatus(c.req.param("id"), actorFrom(c)));
  });

  app.get("/live-credentials", (c) => {
    c.header("cache-control", "no-store");
    return c.json(computer.getLiveCredentialsStatus(actorFrom(c)));
  });

  app.put("/live-credentials", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLiveCredentialsUpdateRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid live credentials payload");
    return c.json(computer.updateLiveCredentials(parsed.data, actorFrom(c)));
  });

  app.get("/telemetry", (c) => {
    c.header("cache-control", "no-store");
    const sessionId = c.req.query("sessionId") || undefined;
    const limitRaw = c.req.query("limit");
    const parsedLimit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
    const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
    return c.json(
      computer.getLoopTelemetry(
        {
          ...(sessionId ? { sessionId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        actorFrom(c),
      ),
    );
  });

  app.get("/sessions/:id/telemetry", (c) => {
    c.header("cache-control", "no-store");
    const limitRaw = c.req.query("limit");
    const parsedLimit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
    const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
    return c.json(
      computer.getLoopTelemetry(
        {
          sessionId: c.req.param("id"),
          ...(limit !== undefined ? { limit } : {}),
        },
        actorFrom(c),
      ),
    );
  });

  app.post("/sessions/:id/telemetry", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ComputerLoopTelemetryEntry.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid telemetry entry payload");
    return c.json(computer.recordLoopTelemetry(c.req.param("id"), parsed.data, actorFrom(c)));
  });

  app.get("/settings", (c) => {
    c.header("cache-control", "no-store");
    return c.json(computer.getSettings());
  });

  const handleSettingsUpdate = async (c: Context<ComputerEnv>) => {
    const parsed = ComputerSettings.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid Computer settings");
    return c.json(computer.updateSettings(parsed.data, actorFrom(c)));
  };
  app.put("/settings", limitBody(CONTROL_BODY_BYTES), handleSettingsUpdate);
  app.post("/settings", limitBody(CONTROL_BODY_BYTES), handleSettingsUpdate);

  return app;
}
