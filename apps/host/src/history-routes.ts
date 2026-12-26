// HTTP REST routes for Ramulus History, Full-Stack Search, Export, Single-Conversation Search,
// and on-demand Agent hydration on the Host.
import { createHash } from "node:crypto";
import {
  type CompanionTokenPrincipal,
  ConversationSearchScope,
  type DeviceGrant,
  HistoryHasFlag,
  HistoryLifecycleFilter,
  HistoryRoutes,
  HistorySortBy,
  HistoryTimeBucket,
  parseTimeSpec,
} from "@ramulus/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type AgentPrincipal, agentWithoutAccounts } from "./application/agents/access.ts";
import { CommandError } from "./application/command-error.ts";
import type { HistoryActor, HistoryListParams } from "./application/history/service.ts";
import { visibleWorkspace } from "./connections/scope.ts";
import type { HostInstance } from "./host.ts";

type HistoryErrorStatus = 400 | 401 | 403 | 404 | 409 | 500;

export interface HistoryRouteHelpers {
  grantOf: (c: Context) => DeviceGrant | null | undefined;
  agentPrincipalOf: (c: Context) => AgentPrincipal | null;
  companionPrincipalOf?: (c: Context) => CompanionTokenPrincipal | null;
  fail: (c: Context, status: HistoryErrorStatus, code: string, message: string) => Response;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((tag) => tag.trim().replace(/^W\//i, "") === target);
}

function jsonWithEtag(c: Context, data: unknown): Response {
  const body = JSON.stringify(data);
  const etag = `W/"${createHash("sha1").update(body).digest("base64url").slice(0, 20)}"`;
  if (etagMatches(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { etag, "cache-control": "private, no-cache", vary: "Accept-Encoding" });
  }
  return c.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-cache",
    etag,
    vary: "Accept-Encoding",
  });
}

function actorFrom(c: Context, helpers: HistoryRouteHelpers): HistoryActor {
  const ap = helpers.agentPrincipalOf(c);
  if (ap) return { kind: "agent", principal: ap };
  const pp = helpers.companionPrincipalOf?.(c);
  if (pp) return { kind: "companion", principal: pp };
  const dg = helpers.grantOf(c);
  if (dg) return { kind: "device", grant: dg };
  return { kind: "operator" };
}

function handleHistoryError(c: Context, err: unknown, fail: HistoryRouteHelpers["fail"]): Response {
  if (err instanceof CommandError) {
    const status: HistoryErrorStatus =
      err.code === "not_found" ? 404 : err.code === "forbidden" ? 403 : err.code === "conflict" ? 409 : 400;
    return fail(c, status, err.code, err.message);
  }
  return fail(c, 500, "internal_error", err instanceof Error ? err.message : String(err));
}

function parseBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return undefined;
}

function parseIntParam(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseTimeBound(raw: string | undefined, tzOffsetMin: number, isBefore: boolean): number | null | "invalid" {
  if (raw === undefined || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? Math.trunc(n) : "invalid";
  }
  const parsed = parseTimeSpec(trimmed, Date.now(), tzOffsetMin, isBefore);
  return parsed !== null ? parsed : "invalid";
}

function parseListQueryParams(
  c: Context,
  fail: HistoryRouteHelpers["fail"],
): { ok: true; params: HistoryListParams } | { ok: false; response: Response } {
  const tzOffsetMin = parseIntParam(c.req.query("tzOffsetMin")) ?? 0;

  const bucketRaw = c.req.query("bucket");
  let bucket: HistoryTimeBucket | undefined;
  if (bucketRaw) {
    const p = HistoryTimeBucket.safeParse(bucketRaw);
    if (!p.success) return { ok: false, response: fail(c, 400, "invalid", "Invalid bucket parameter") };
    bucket = p.data;
  }

  const lifecycleRaw = c.req.query("lifecycle");
  let lifecycle: HistoryLifecycleFilter | undefined;
  if (lifecycleRaw) {
    const p = HistoryLifecycleFilter.safeParse(lifecycleRaw);
    if (!p.success) return { ok: false, response: fail(c, 400, "invalid", "Invalid lifecycle parameter") };
    lifecycle = p.data;
  }

  const sortRaw = c.req.query("sort");
  let sort: HistorySortBy | undefined;
  if (sortRaw) {
    const p = HistorySortBy.safeParse(sortRaw);
    if (!p.success) return { ok: false, response: fail(c, 400, "invalid", "Invalid sort parameter") };
    sort = p.data;
  }

  const afterMs = parseTimeBound(c.req.query("after"), tzOffsetMin, false);
  if (afterMs === "invalid") return { ok: false, response: fail(c, 400, "invalid", "Invalid after timestamp") };
  const beforeMs = parseTimeBound(c.req.query("before"), tzOffsetMin, true);
  if (beforeMs === "invalid") return { ok: false, response: fail(c, 400, "invalid", "Invalid before timestamp") };

  const rawHasList = c.req.queries("has") ?? [];
  const hasFlags: HistoryHasFlag[] = [];
  for (const entry of rawHasList) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const p = HistoryHasFlag.safeParse(trimmed);
      if (!p.success) return { ok: false, response: fail(c, 400, "invalid", `Invalid has filter: ${trimmed}`) };
      if (!hasFlags.includes(p.data)) hasFlags.push(p.data);
    }
  }

  const projectId = c.req.query("projectId")?.trim() || undefined;
  const workspaceId = c.req.query("workspaceId")?.trim() || undefined;
  const branch = c.req.query("branch")?.trim() || undefined;
  const executor = c.req.query("executor")?.trim() || undefined;
  const state = c.req.query("state")?.trim() || undefined;
  const limit = parseIntParam(c.req.query("limit"));
  const cursor = c.req.query("cursor")?.trim() || undefined;

  return {
    ok: true,
    params: {
      ...(bucket !== undefined ? { bucket } : {}),
      ...(afterMs !== null ? { afterMs } : {}),
      ...(beforeMs !== null ? { beforeMs } : {}),
      ...(projectId ? { projectId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(branch ? { branch } : {}),
      ...(executor ? { executor } : {}),
      ...(lifecycle !== undefined ? { lifecycle } : {}),
      ...(state ? { state } : {}),
      ...(hasFlags.length > 0 ? { has: hasFlags } : {}),
      ...(sort !== undefined ? { sort } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
      tzOffsetMin,
    },
  };
}

const ReindexBody = z.object({
  target: z.enum(["all", "ramulus"]).optional(),
});

export function registerHistoryRoutes<E extends { Variables: Record<string, unknown> }>(
  app: Hono<E>,
  host: HostInstance,
  helpers: HistoryRouteHelpers,
): void {
  const { grantOf, agentPrincipalOf, fail } = helpers;

  app.get(HistoryRoutes.historySessions, (c) => {
    try {
      const parsed = parseListQueryParams(c, fail);
      if (!parsed.ok) return parsed.response;
      const actor = actorFrom(c, helpers);
      return jsonWithEtag(c, host.history.listSessions(parsed.params, actor));
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.get(HistoryRoutes.historySearch, (c) => {
    try {
      c.header("cache-control", "no-store");
      const parsed = parseListQueryParams(c, fail);
      if (!parsed.ok) return parsed.response;
      const q = c.req.query("q") ?? "";
      const includeReasoning = parseBoolParam(c.req.query("includeReasoning"));
      const includeToolOutput = parseBoolParam(c.req.query("includeToolOutput"));
      const actor = actorFrom(c, helpers);
      return c.json(
        host.history.search(
          {
            ...parsed.params,
            q,
            ...(includeReasoning !== undefined ? { includeReasoning } : {}),
            ...(includeToolOutput !== undefined ? { includeToolOutput } : {}),
          },
          actor,
        ),
      );
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.get(HistoryRoutes.historyExport, async (c) => {
    try {
      c.header("cache-control", "no-store");
      const key = c.req.query("key")?.trim() ?? "";
      if (!key) return fail(c, 400, "invalid", "Missing session key to export");
      const formatRaw = (c.req.query("format") ?? "markdown").trim().toLowerCase();
      if (formatRaw !== "markdown" && formatRaw !== "json") {
        return fail(c, 400, "invalid", "Export format must be markdown or json");
      }
      const includeTools = parseBoolParam(c.req.query("includeTools")) ?? true;
      const includeReasoning = parseBoolParam(c.req.query("includeReasoning")) ?? false;
      const actor = actorFrom(c, helpers);
      const exported = await host.history.exportSession(
        key,
        { format: formatRaw, includeTools, includeReasoning },
        actor,
      );
      if (c.req.query("download") === "1") {
        return c.body(exported.content, 200, {
          "content-type": exported.mime,
          "content-disposition": `attachment; filename="${exported.filename.replaceAll('"', "")}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
      }
      return c.json(exported);
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.get(HistoryRoutes.historyStatus, (c) => {
    try {
      const ap = agentPrincipalOf(c);
      const pp = helpers.companionPrincipalOf?.(c);
      if (ap || pp) return fail(c, 403, "forbidden", "Agent/Companion tokens cannot inspect Host history index status");
      const dg = grantOf(c);
      if (dg && !dg.capabilities.includes("read")) {
        return fail(c, 403, "forbidden", "Device grant does not include history read capability");
      }
      return jsonWithEtag(c, host.history.status());
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.post(HistoryRoutes.historyReindex, async (c) => {
    try {
      c.header("cache-control", "no-store");
      const actor = actorFrom(c, helpers);
      if (actor.kind !== "operator") {
        return fail(c, 403, "forbidden", "Rebuilding the history index requires the local operator");
      }
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = ReindexBody.safeParse(rawBody ?? {});
      if (!parsed.success) return fail(c, 400, "invalid", "Invalid reindex parameters");
      const res = await host.history.reindex({ ...(parsed.data.target ? { target: parsed.data.target } : {}) }, actor);
      return c.json(res);
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.get("/api/agents/:id/search", (c) => {
    try {
      c.header("cache-control", "no-store");
      const id = c.req.param("id");
      const q = c.req.query("q") ?? "";
      const scopeRaw = c.req.query("scope")?.trim();
      let scope: ConversationSearchScope = "all";
      if (scopeRaw) {
        const p = ConversationSearchScope.safeParse(scopeRaw);
        if (!p.success) return fail(c, 400, "invalid", "Invalid scope parameter");
        scope = p.data;
      }
      const limit = parseIntParam(c.req.query("limit"));
      const actor = actorFrom(c, helpers);
      return c.json(
        host.history.searchConversation(
          id,
          {
            q,
            scope,
            ...(limit !== undefined ? { limit } : {}),
          },
          actor,
        ),
      );
    } catch (err) {
      return handleHistoryError(c, err, fail);
    }
  });

  app.get("/api/agents/:id", (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const agent = host.repo.agent(id);
    if (!agent) return fail(c, 404, "not_found", "Agent not found");
    const dg = grantOf(c);
    if (dg) {
      if (!dg.capabilities.includes("read") || !visibleWorkspace(host, dg, agent.workspaceId)) {
        return fail(c, 404, "not_found", "Agent not found");
      }
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      if (!host.agentAccess.agentVisible(ap, agent.id)) {
        return fail(c, 404, "not_found", "Agent not found");
      }
    }
    const pp = helpers.companionPrincipalOf?.(c);
    if (pp) {
      if (!host.agentAccess.companionAgentVisible(pp, agent.id)) {
        return fail(c, 404, "not_found", "Agent not found");
      }
    }
    return c.json(ap || pp ? agentWithoutAccounts(agent) : agent);
  });
}
