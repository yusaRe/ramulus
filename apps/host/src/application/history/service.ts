// Ramulus History & Full-Stack Search service:
// - Fast pure-Ramulus session listing with real-time facets & cursor pagination
// - Two-tier contentless FTS5 trigram search (`conv_fts` primary + opt-in/zero-hit-fallback `conv_fts_aux`)
//   with bounded reverse-rowid recall, BM25 weighting, recency boost, exact-title boost & highlights
// - Full-conversation search (`GET /api/agents/:id/search`) including live streaming items
// - Redacted Markdown/JSON export and strict 4-actor authorization enforcement
import {
  type Agent,
  buildFts5MatchExpr,
  type CompanionTokenPrincipal,
  type ConversationSearchHit,
  type ConversationSearchResponse,
  type ConversationSearchScope,
  computeHighlightRanges,
  type DeviceGrant,
  degradeRamulusMarkup,
  extractSnippetWithHighlights,
  type FacetCount,
  type HistoryExportResult,
  type HistoryFacets,
  type HistoryHasFlag,
  type HistoryHostState,
  type HistoryIndexStatus,
  type HistoryLifecycleFilter,
  type HistoryMatchField,
  type HistoryMatchSnippet,
  type HistoryReindexResponse,
  type HistorySearchHit,
  type HistorySearchResponse,
  type HistorySessionSummary,
  type HistorySessionsResponse,
  type HistorySortBy,
  type HistoryTimeBucket,
  type Item,
  matchingTimeBuckets,
  mayTrustDevice,
  type Project,
  parseHistoryQuery,
  parseSessionIdentifier,
  resolveTimeBucketRange,
  type Turn,
  type Workspace,
} from "@ramulus/core";
import type { Db } from "../../storage/db.ts";
import type { Repo } from "../../storage/repo.ts";
import type { AgentAccessService, AgentPrincipal } from "../agents/access.ts";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import { type ExportConversationOptions, exportRamulusSession } from "./export.ts";
import { type ConversationSearchIndexer, extractItemSearchDoc, sanitizeHistoryText } from "./indexer.ts";
import { selectHistoryPage } from "./list-page.ts";

const FTS_RECALL_LIMIT = 600;
const FTS_TITLE_META_SCAN_LIMIT = 1_200;
const FTS_PRIMARY_SCAN_LIMIT = 3_000;
const FTS_AUX_SCAN_LIMIT = 1_500;
const FTS_CROSS_TERM_SCAN_LIMIT = 2_000;
const SHORT_QUERY_CONV_DOC_LIMIT = 1_500;
const SANITIZED_PLACEHOLDERS_LOWER = "[redacted private key][data_uri_omitted]…[truncated]…";

function formatHistoryPreview(content: string): string | null {
  const clean = degradeRamulusMarkup(content, "preview");
  return clean.length > 220 ? `${clean.slice(0, 219)}…` : clean || null;
}

function rawStringCouldMatch(raw: string, lowerRawQuery: string, lowerTerms: readonly string[]): boolean {
  if (!raw) return false;
  if (raw.includes("\x1b") || raw.includes("\u009b")) return true;
  const low = raw.toLowerCase();
  if (low.includes(lowerRawQuery)) return true;
  if (lowerTerms.length <= 1) return false;
  for (const t of lowerTerms) {
    if (!low.includes(t)) return false;
  }
  return true;
}

function rawItemCouldMatch(item: Item, lowerRawQuery: string, lowerTerms: readonly string[]): boolean {
  switch (item.kind) {
    case "agent_message":
    case "reasoning":
    case "note":
      return rawStringCouldMatch(item.text, lowerRawQuery, lowerTerms);
    case "user_message":
      if (item.mentions.length === 0 && (!item.attachments || item.attachments.length === 0)) {
        return rawStringCouldMatch(item.text, lowerRawQuery, lowerTerms);
      }
      return true;
    case "error": {
      const parts = `${item.code}\n${item.message}`;
      return rawStringCouldMatch(parts, lowerRawQuery, lowerTerms);
    }
    case "tool_call": {
      // Combine cheap raw fields without running ANSI/redaction regexes unless a term actually appears.
      if (
        item.title.includes("\x1b") ||
        item.title.includes("\u009b") ||
        item.output.includes("\x1b") ||
        item.output.includes("\u009b")
      ) {
        return true;
      }
      const parts: string[] = [item.title, item.toolKind, item.output];
      for (const loc of item.locations) {
        if (loc.path) parts.push(loc.path);
      }
      for (const diff of item.diffs) {
        if (diff.path) parts.push(diff.path);
        if (diff.changeKind) parts.push(diff.changeKind);
        if (diff.patch) parts.push(diff.patch);
        else {
          if (diff.oldText) parts.push(diff.oldText);
          if (diff.newText) parts.push(diff.newText);
        }
      }
      return rawStringCouldMatch(parts.join("\n"), lowerRawQuery, lowerTerms);
    }
    default:
      return true;
  }
}

export type HistoryActor =
  | { kind: "operator" }
  | { kind: "device"; grant: DeviceGrant }
  | { kind: "agent"; principal: AgentPrincipal }
  | { kind: "companion"; principal: CompanionTokenPrincipal };

export interface HistoryListParams {
  bucket?: HistoryTimeBucket;
  afterMs?: number | null;
  beforeMs?: number | null;
  projectId?: string;
  workspaceId?: string;
  branch?: string;
  executor?: string;
  lifecycle?: HistoryLifecycleFilter;
  state?: string;
  has?: readonly HistoryHasFlag[];
  sort?: HistorySortBy;
  limit?: number;
  cursor?: string;
  tzOffsetMin?: number;
}

export interface HistorySearchParams extends HistoryListParams {
  q: string;
  includeReasoning?: boolean;
  includeToolOutput?: boolean;
}

export interface ConversationSearchParams {
  q: string;
  scope?: ConversationSearchScope;
  limit?: number;
}

export interface HistoryServiceOptions {
  db: Db;
  repo: Repo;
  executors: Executors;
  agentAccess: AgentAccessService;
  indexer: ConversationSearchIndexer;
  hostId: string;
  hostName: string;
  getRuntimeItems?: (agentId: string) => Item[];
  now?: () => number;
}

interface AgentRow {
  id: string;
  workspace_id: string;
  executor: string;
  state: string;
  archived: number;
  archived_at: number | null;
  pinned: number;
  title: string;
  native_executor: string | null;
  native_id: string | null;
  turn_count: number;
  has_diff: number;
  has_error: number;
  modified_files: string | null;
  created_at: number;
  updated_at: number;
  data: string;
}

interface FtsDocRow {
  rowid: number;
  doc_key: string;
  owner_id: string;
  workspace_id: string | null;
  turn_id: string | null;
  turn_idx: number | null;
  item_id: string | null;
  kind: string;
  field_hint: string;
  context_label: string | null;
  created_at: number;
  title: string;
  meta: string;
  from_aux?: number;
  bm25_score?: number;
}

interface SessionCursorPayload {
  v: 1;
  sort: HistorySortBy;
  sortVal: number;
  rankedAt?: number;
  updatedAt: number;
  key: string;
}

interface EffectiveFilters {
  bucket: HistoryTimeBucket;
  afterMs: number | null;
  beforeMs: number | null;
  projectIds: string[];
  workspaceIds: string[];
  branches: string[];
  inSpace: string[];
  hosts: string[];
  executors: string[];
  models: string[];
  lifecycle: HistoryLifecycleFilter;
  states: string[];
  has: HistoryHasFlag[];
  files: string[];
  tzOffsetMin: number;
}

interface MatchedDocEntry {
  sessionKey: string;
  fromAux?: boolean;
  turnId: string | null;
  turnIndex: number | null;
  itemId: string | null;
  kind: string;
  fieldHint: HistoryMatchField;
  contextLabel: string | null;
  timestamp: number | null;
  title: string;
  meta: string;
  content: string;
  aux: string;
  score: number;
}

const VALID_MATCH_FIELDS = new Set<HistoryMatchField>([
  "title",
  "user",
  "assistant",
  "tool",
  "diff",
  "file",
  "error",
  "report",
  "reasoning",
  "note",
  "branch",
  "objective",
]);

function normalizeMatchField(raw: string): HistoryMatchField {
  return VALID_MATCH_FIELDS.has(raw as HistoryMatchField) ? (raw as HistoryMatchField) : "note";
}

function encodeCursor(payload: SessionCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string | undefined, expectedSort: HistorySortBy): SessionCursorPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<SessionCursorPayload>;
    if (
      parsed.v === 1 &&
      parsed.sort === expectedSort &&
      typeof parsed.sortVal === "number" &&
      Number.isFinite(parsed.sortVal) &&
      (parsed.rankedAt === undefined || (typeof parsed.rankedAt === "number" && Number.isFinite(parsed.rankedAt))) &&
      typeof parsed.updatedAt === "number" &&
      Number.isFinite(parsed.updatedAt) &&
      typeof parsed.key === "string" &&
      parsed.key.length > 0
    ) {
      return parsed as SessionCursorPayload;
    }
  } catch {
    // Ignore malformed cursor
  }
  return null;
}

function intersectSets(prev: Set<string> | null, next: Set<string>): Set<string> {
  if (prev === null) return next;
  const out = new Set<string>();
  for (const id of prev) {
    if (next.has(id)) out.add(id);
  }
  return out;
}

function includesAllCaseInsensitive(haystack: string, needles: readonly string[]): boolean {
  if (needles.length === 0) return true;
  const low = haystack.toLowerCase();
  for (const n of needles) {
    if (!low.includes(n.toLowerCase())) return false;
  }
  return true;
}

function includesAnyCaseInsensitive(haystack: string, needles: readonly string[]): boolean {
  if (needles.length === 0) return false;
  const low = haystack.toLowerCase();
  for (const n of needles) {
    if (low.includes(n.toLowerCase())) return true;
  }
  return false;
}

function sortValOf(session: HistorySessionSummary, sort: HistorySortBy, score = 0): number {
  switch (sort) {
    case "relevance":
      return score;
    case "updated":
      return session.updatedAt;
    case "created":
      return session.createdAt;
    case "turns":
      return session.turnCount;
    case "cost":
      return session.costUsd ?? -1;
  }
}

function compareDescTuple(
  aSort: number,
  aUpdated: number,
  aKey: string,
  bSort: number,
  bUpdated: number,
  bKey: string,
): number {
  if (bSort !== aSort) return bSort - aSort;
  if (bUpdated !== aUpdated) return bUpdated - aUpdated;
  return bKey.localeCompare(aKey);
}

function isAfterCursor(sortVal: number, updatedAt: number, key: string, cursor: SessionCursorPayload): boolean {
  // Ordered DESC by (sortVal, updatedAt, key). Items strictly after cursor have smaller tuple.
  if (sortVal !== cursor.sortVal) return sortVal < cursor.sortVal;
  if (updatedAt !== cursor.updatedAt) return updatedAt < cursor.updatedAt;
  return key.localeCompare(cursor.key) < 0;
}

function parseRamulusSessionKey(key: string, hostId: string): { agentId: string } | null {
  const parsed = parseSessionIdentifier(key, { hostId, allowBareAgentId: true });
  if (!parsed || parsed.kind !== "ramulus") return null;
  return { agentId: parsed.agentId };
}

export class HistoryService {
  private readonly db: Db;
  private readonly repo: Repo;
  private readonly executors: Executors;
  private readonly agentAccess: AgentAccessService;
  private readonly indexer: ConversationSearchIndexer;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly getRuntimeItems: ((agentId: string) => Item[]) | null;
  private readonly now: () => number;

  constructor(options: HistoryServiceOptions) {
    this.db = options.db;
    this.db.function("history_preview", { deterministic: true }, formatHistoryPreview);
    this.repo = options.repo;
    this.executors = options.executors;
    this.agentAccess = options.agentAccess;
    this.indexer = options.indexer;
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.getRuntimeItems = options.getRuntimeItems ?? null;
    this.now = options.now ?? Date.now;
  }

  private assertCanReadHistory(actor: HistoryActor): void {
    if (actor.kind === "device" && !actor.grant.capabilities.includes("read")) {
      throw new CommandError("forbidden", "Device grant does not include history read capability");
    }
  }

  private deviceVisibleWorkspaceIds(grant: DeviceGrant, workspaces: readonly Workspace[]): Set<string> {
    const out = new Set<string>();
    for (const ws of workspaces) {
      if (ws.hostId !== this.hostId) continue;
      if (grant.scope === "full" || grant.scope === "all_workspaces" || grant.workspaceIds.includes(ws.id)) {
        out.add(ws.id);
      }
    }
    return out;
  }

  private hostState(): HistoryHostState {
    return {
      hostId: this.hostId,
      hostName: this.hostName,
      status: "online",
      error: this.indexer.getLastError(),
    };
  }

  status(): HistoryIndexStatus {
    return {
      ramulusIndexedDocs: this.indexer.docCount(),
      ramulusIndexedAgents: this.indexer.indexedAgentCount(),
      reindexing: this.indexer.isReindexing(),
      lastReindexAt: this.indexer.getLastReindexAt(),
      lastError: this.indexer.getLastError(),
    };
  }

  async reindex(
    _opts: { target?: "all" | "ramulus" },
    actor: HistoryActor,
    authorizeDevice?: () => void,
  ): Promise<HistoryReindexResponse> {
    if (
      actor.kind === "device" &&
      authorizeDevice &&
      mayTrustDevice(actor.grant.scope, actor.grant.capabilities) &&
      actor.grant.management?.domains.includes("history") &&
      actor.grant.management.expiresAt > Date.now()
    )
      authorizeDevice();
    else if (actor.kind !== "operator") {
      throw new CommandError("forbidden", "Rebuilding the history index requires the local operator");
    }
    await this.indexer.reindexAll();
    return { started: true, status: this.status() };
  }

  /**
   * Resolves the first non-empty preview snippet for a Ramulus agent using the
   * `conv_fts_docs_agent(agent_id, turn_idx)` index to locate the first message `item_id`,
   * then reading ONLY that single item from `items` (zero full-body duplication in `conv_fts_docs`).
   */
  private loadAgentPreview(agentId: string): string | null {
    const itemById = this.db.stmt<[string], { data: string }>("SELECT data FROM items WHERE id = ?");
    const extractFromItemId = (itemId: string | null): string | null => {
      if (!itemId) return null;
      const row = itemById.get(itemId);
      if (!row) return null;
      try {
        const item = JSON.parse(row.data) as Item;
        const extracted = extractItemSearchDoc(item);
        if (extracted.action === "upsert" && extracted.content) {
          return formatHistoryPreview(extracted.content);
        }
      } catch {
        // Ignore malformed item JSON
      }
      return null;
    };

    const minTurn = this.db
      .stmt<[string], { turn_idx: number }>(
        `SELECT turn_idx
         FROM conv_fts_docs
         WHERE agent_id = ? AND turn_idx IS NOT NULL AND turn_idx < 999999
           AND field_hint IN ('user', 'assistant') AND has_primary = 1
         ORDER BY turn_idx ASC
         LIMIT 1`,
      )
      .get(agentId);

    if (minTurn !== undefined) {
      const firstTurnRows = this.db
        .stmt<[string, number], { item_id: string | null }>(
          `SELECT item_id
           FROM conv_fts_docs
           WHERE agent_id = ? AND turn_idx = ?
             AND field_hint IN ('user', 'assistant') AND has_primary = 1
           ORDER BY created_at ASC, rowid ASC
           LIMIT 12`,
        )
        .all(agentId, minTurn.turn_idx);
      for (const row of firstTurnRows) {
        const snippet = extractFromItemId(row.item_id);
        if (snippet !== null) return snippet;
      }
      for (const row of this.db
        .stmt<[string, number], { item_id: string | null }>(
          `SELECT item_id
           FROM conv_fts_docs
           WHERE agent_id = ? AND turn_idx > ? AND turn_idx < 999999
             AND field_hint IN ('user', 'assistant') AND has_primary = 1
           ORDER BY turn_idx ASC, created_at ASC, rowid ASC
           LIMIT 24`,
        )
        .iterate(agentId, minTurn.turn_idx)) {
        const snippet = extractFromItemId(row.item_id);
        if (snippet !== null) return snippet;
      }
    }

    // Fallback: synthetic / unnumbered turns (turn_idx IS NULL or >= 999999).
    for (const row of this.db
      .stmt<[string], { item_id: string | null }>(
        `SELECT item_id
         FROM conv_fts_docs
         WHERE agent_id = ? AND (turn_idx IS NULL OR turn_idx >= 999999)
           AND field_hint IN ('user', 'assistant') AND has_primary = 1
         ORDER BY COALESCE(turn_idx, 999999) ASC, created_at ASC, rowid ASC
         LIMIT 24`,
      )
      .iterate(agentId)) {
      const snippet = extractFromItemId(row.item_id);
      if (snippet !== null) return snippet;
    }

    // Final fallback before background reindex completes: read first user/agent message directly from `items`.
    const pair = this.repo.firstAgentMessagePair(agentId);
    const directText = pair.userText ?? pair.assistantText;
    return directText ? formatHistoryPreview(sanitizeHistoryText(directText)) : null;
  }

  private parseStoredModifiedFiles(raw: string | null): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 16);
      }
    } catch {
      // ignore malformed JSON
    }
    return [];
  }

  /**
   * Loads modified file paths from the promoted `agents.modified_files` column (zero `items.data` JSON parsing).
   * Falls back to compact `conv_fts_docs.meta` only for pre-backfill rows where `modified_files IS NULL`.
   */
  private loadModifiedFilesForAgents(agentIds?: readonly string[]): Map<string, string[]> {
    const modifiedFilesByAgent = new Map<string, string[]>();
    if (agentIds !== undefined && agentIds.length === 0) return modifiedFilesByAgent;
    const args = agentIds !== undefined ? [JSON.stringify(agentIds)] : [];
    const clause = agentIds !== undefined ? " AND id IN (SELECT value FROM json_each(?))" : "";
    const rows = this.db
      .stmt<string[], { id: string; modified_files: string | null }>(
        `SELECT id, modified_files FROM agents WHERE has_diff = 1${clause}`,
      )
      .all(...args);
    const missingIds: string[] = [];
    for (const row of rows) {
      if (row.modified_files !== null) {
        const parsed = this.parseStoredModifiedFiles(row.modified_files);
        if (parsed.length > 0) modifiedFilesByAgent.set(row.id, parsed);
      } else {
        missingIds.push(row.id);
      }
    }
    if (missingIds.length > 0) {
      const docRows = this.db
        .stmt<[string], { agent_id: string; context_label: string | null; meta: string }>(
          `SELECT agent_id, context_label, meta
           FROM conv_fts_docs
           WHERE agent_id IN (SELECT value FROM json_each(?)) AND field_hint = 'diff'`,
        )
        .all(JSON.stringify(missingIds));
      for (const r of docRows) {
        const list = modifiedFilesByAgent.get(r.agent_id) ?? [];
        if (list.length >= 16) continue;
        if (r.context_label && !list.includes(r.context_label)) list.push(r.context_label);
        if (list.length > 0) modifiedFilesByAgent.set(r.agent_id, list);
      }
    }
    return modifiedFilesByAgent;
  }

  private hydrateSessions(
    sessions: readonly HistorySessionSummary[],
    opts: { previews: boolean; diffs: boolean },
  ): void {
    if (!opts.previews && !opts.diffs) return;
    const diffAgentIds: string[] = [];
    for (const s of sessions) {
      if (!s.agentId) continue;
      if (opts.previews && s.preview === null) {
        s.preview = this.loadAgentPreview(s.agentId);
      }
      if (opts.diffs && s.flags.includes("diff") && s.modifiedFiles.length === 0) {
        diffAgentIds.push(s.agentId);
      }
    }
    if (diffAgentIds.length > 0) {
      const filesMap = this.loadModifiedFilesForAgents(diffAgentIds);
      for (const s of sessions) {
        if (s.agentId) {
          const files = filesMap.get(s.agentId);
          if (files) s.modifiedFiles = files;
        }
      }
    }
  }

  /**
   * Loads authorized Ramulus sessions in bulk (zero N+1 queries, page-scoped when `opts.page` is set).
   */
  private loadAuthorizedSessions(
    actor: HistoryActor,
    opts: {
      skipPreviews?: boolean;
      skipDiffs?: boolean;
      page?: { agentIds: string[]; workspaces: Workspace[]; projects: Project[] };
    } = {},
  ): {
    sessions: HistorySessionSummary[];
    byKey: Map<string, HistorySessionSummary>;
    workspacesById: Map<string, Workspace>;
    projectsById: Map<string, Project>;
  } {
    const workspaces = opts.page?.workspaces ?? this.repo.workspaces();
    const workspacesById = new Map<string, Workspace>(workspaces.map((w) => [w.id, w]));
    const projects = opts.page?.projects ?? this.repo.projects();
    const projectsById = new Map<string, Project>(projects.map((p) => [p.id, p]));
    if (opts.page && opts.page.agentIds.length === 0) {
      return { sessions: [], byKey: new Map(), workspacesById, projectsById };
    }

    const usageTotals = this.repo.turnUsageTotals(opts.page?.agentIds);
    const agentArgs = opts.page ? [JSON.stringify(opts.page.agentIds)] : [];
    const onlyAgents = (column: string, prefix = "AND") =>
      opts.page ? ` ${prefix} ${column} IN (SELECT value FROM json_each(?))` : "";
    const deviceVisibleWs = actor.kind === "device" ? this.deviceVisibleWorkspaceIds(actor.grant, workspaces) : null;

    const scheduleByAgent = new Map<string, string>();
    for (const row of this.db
      .stmt<string[], { agent_id: string; schedule_id: string }>(
        `SELECT agent_id, schedule_id FROM work_runs WHERE agent_id IS NOT NULL AND schedule_id IS NOT NULL ${onlyAgents("agent_id")} ORDER BY created_at DESC`,
      )
      .iterate(...agentArgs)) {
      if (!scheduleByAgent.has(row.agent_id)) scheduleByAgent.set(row.agent_id, row.schedule_id);
    }

    const itemKindsByAgent = new Map<string, Set<string>>();
    for (const row of this.db
      .stmt<string[], { agent_id: string; kind: string }>(
        `SELECT agent_id, kind FROM items WHERE kind IN ('tool_call', 'plan', 'agent_report') ${onlyAgents("agent_id")} GROUP BY agent_id, kind`,
      )
      .all(...agentArgs)) {
      let set = itemKindsByAgent.get(row.agent_id);
      if (!set) {
        set = new Set();
        itemKindsByAgent.set(row.agent_id, set);
      }
      set.add(row.kind);
    }

    const agentsWithAttachments = new Set<string>();
    for (const r of this.db
      .stmt<string[], { agent_id: string }>(
        `SELECT DISTINCT agent_id FROM attachments WHERE agent_id IS NOT NULL ${onlyAgents("agent_id")}`,
      )
      .all(...agentArgs)) {
      agentsWithAttachments.add(r.agent_id);
    }

    // Load agents with promoted `modified_files` directly (zero `items.data` scanning).
    const agentRows = this.db
      .stmt<string[], AgentRow>(
        `SELECT id, workspace_id, executor, state, archived, archived_at, pinned, title,
                native_executor, native_id, turn_count, has_diff, has_error, modified_files, created_at, updated_at, data
         FROM agents a ${onlyAgents("a.id", "WHERE")}`,
      )
      .all(...agentArgs);

    const modifiedFilesByAgent = new Map<string, string[]>();
    if (!opts.skipDiffs) {
      const missingDiffAgents: string[] = [];
      for (const row of agentRows) {
        if (row.has_diff !== 1) continue;
        if (row.modified_files !== null) {
          const parsedFiles = this.parseStoredModifiedFiles(row.modified_files);
          if (parsedFiles.length > 0) modifiedFilesByAgent.set(row.id, parsedFiles);
        } else {
          missingDiffAgents.push(row.id);
        }
      }
      if (missingDiffAgents.length > 0) {
        for (const [aid, files] of this.loadModifiedFilesForAgents(missingDiffAgents)) {
          modifiedFilesByAgent.set(aid, files);
        }
      }
    }

    const sessions: HistorySessionSummary[] = [];
    const byKey = new Map<string, HistorySessionSummary>();

    for (const row of agentRows) {
      if (deviceVisibleWs && !deviceVisibleWs.has(row.workspace_id)) continue;
      if (actor.kind === "agent" && !this.agentAccess.agentVisible(actor.principal, row.id)) continue;
      if (actor.kind === "companion" && !this.agentAccess.companionAgentVisible(actor.principal, row.id)) continue;

      let parsed: Agent;
      try {
        parsed = JSON.parse(row.data) as Agent;
      } catch {
        continue;
      }

      const ws = workspacesById.get(row.workspace_id) ?? null;
      const project = ws ? (projectsById.get(ws.projectId) ?? null) : null;
      const usage = usageTotals.get(row.id) ?? null;
      const kinds = itemKindsByAgent.get(row.id);
      const scheduleId = scheduleByAgent.get(row.id) ?? null;

      const flags: HistoryHasFlag[] = [];
      if (row.has_diff === 1) flags.push("diff");
      if (kinds?.has("tool_call")) flags.push("tool");
      if (row.has_error === 1 || parsed.state === "failed") flags.push("error");
      if (kinds?.has("plan")) flags.push("plan");
      if (agentsWithAttachments.has(row.id)) flags.push("attachment");
      if (parsed.forkOf !== null) flags.push("fork");
      if (kinds?.has("agent_report")) flags.push("report");
      if (scheduleId !== null) flags.push("schedule");

      const key = `ramulus:${parsed.id}`;
      const summary: HistorySessionSummary = {
        key,
        origin: "ramulus",
        hostId: this.hostId,
        hostName: this.hostName,
        projectId: project?.id ?? ws?.projectId ?? null,
        projectName: project?.name ?? null,
        workspaceId: ws?.id ?? parsed.workspaceId,
        workspaceName: ws?.name ?? null,
        workspacePath: ws?.path ?? null,
        branch: ws?.branch ?? null,
        repoKey: ws?.git?.repoKey ?? null,
        agentId: parsed.id,
        nativeRef: parsed.nativeRef,
        title: parsed.title,
        preview: opts.skipPreviews ? null : this.loadAgentPreview(row.id),
        executor: parsed.executor,
        model: parsed.model,
        state: parsed.state,
        attention: parsed.attention,
        archived: parsed.archived,
        archivedAt: parsed.archived ? (parsed.archivedAt ?? row.archived_at ?? parsed.updatedAt) : null,
        pinned: parsed.pinned,
        parentId: parsed.parentId,
        forkOf: parsed.forkOf,
        forkMode: parsed.forkMode ?? null,
        scheduleId,
        coordinationId: parsed.coordinationId ?? null,
        profile: parsed.profile ?? null,
        turnCount: Math.max(0, row.turn_count),
        inputTokens: usage
          ? usage.inputTokens
          : (parsed.lastContextUsage?.inputTokens ?? parsed.usage?.inputTokens ?? null),
        outputTokens: usage
          ? usage.outputTokens
          : (parsed.lastContextUsage?.outputTokens ?? parsed.usage?.outputTokens ?? null),
        costUsd: usage ? usage.costUsd : (parsed.lastContextUsage?.costUsd ?? null),
        modifiedFiles: modifiedFilesByAgent.get(parsed.id) ?? [],
        flags,
        createdAt: Math.trunc(parsed.createdAt),
        updatedAt: Math.trunc(parsed.updatedAt),
      };
      sessions.push(summary);
      byKey.set(key, summary);
    }

    return { sessions, byKey, workspacesById, projectsById };
  }

  private buildFileMatchedSessionKeys(filePatterns: readonly string[]): Set<string> | null {
    if (filePatterns.length === 0) return null;
    const lowerPatterns = filePatterns.map((p) => p.toLowerCase());
    const longPatterns = lowerPatterns.filter((p) => Array.from(p).length >= 3);
    const shortPatterns = lowerPatterns.filter((p) => Array.from(p).length < 3);

    let convCandidates: Set<string> | null = null;

    // Fast FTS5 `meta` column match + promoted `agents.modified_files` for file patterns >= 3 code points.
    if (longPatterns.length > 0) {
      for (const pat of longPatterns) {
        const baseExpr = buildFts5MatchExpr([pat]);
        const convHits = new Set<string>();
        if (baseExpr) {
          const metaExpr = `meta : ${baseExpr}`;
          try {
            const rows = this.db
              .stmt<[string, number], { agent_id: string }>(
                `WITH c AS (
                   SELECT rowid FROM conv_fts WHERE conv_fts MATCH ? ORDER BY rowid DESC LIMIT ?
                 )
                 SELECT DISTINCT d.agent_id
                 FROM c JOIN conv_fts_docs d ON d.rowid = c.rowid`,
              )
              .all(metaExpr, FTS_PRIMARY_SCAN_LIMIT);
            for (const r of rows) convHits.add(r.agent_id);
          } catch {
            // ignore FTS syntax edge case
          }
        }
        for (const r of this.db
          .stmt<[string], { id: string }>(
            "SELECT id FROM agents WHERE modified_files IS NOT NULL AND instr(lower(modified_files), ?) > 0",
          )
          .all(pat)) {
          convHits.add(r.id);
        }
        convCandidates = intersectSets(convCandidates, convHits);
      }
    }

    const matched = new Set<string>();
    if (shortPatterns.length === 0) {
      for (const aid of convCandidates ?? []) matched.add(`ramulus:${aid}`);
      return matched;
    }

    // Short 1–2 char file pattern fallback: scan only compact metadata columns (`meta` / `context_label`).
    const convRows =
      convCandidates !== null
        ? convCandidates.size === 0
          ? []
          : this.db
              .stmt<[string], { agent_id: string; meta: string; context_label: string | null }>(
                `SELECT agent_id, meta, context_label FROM conv_fts_docs
                 WHERE agent_id IN (SELECT value FROM json_each(?)) AND (meta != '' OR context_label IS NOT NULL)`,
              )
              .all(JSON.stringify([...convCandidates]))
        : this.db
            .stmt<[], { agent_id: string; meta: string; context_label: string | null }>(
              "SELECT agent_id, meta, context_label FROM conv_fts_docs WHERE kind IN ('tool_call', 'user_message') AND (meta != '' OR context_label IS NOT NULL)",
            )
            .all();
    const convByAgent = new Map<string, string[]>();
    for (const r of convRows) {
      const arr = convByAgent.get(r.agent_id) ?? [];
      arr.push(`${r.meta} ${r.context_label ?? ""}`.toLowerCase());
      convByAgent.set(r.agent_id, arr);
    }
    for (const [agentId, texts] of convByAgent) {
      const joined = texts.join("\n");
      if (shortPatterns.every((p) => joined.includes(p))) {
        matched.add(`ramulus:${agentId}`);
      }
    }

    return matched;
  }

  private matchesFilters(
    s: HistorySessionSummary,
    f: EffectiveFilters,
    fileDocKeys: ReadonlySet<string> | null,
    omit?: "time" | "lifecycle" | "project" | "workspace" | "executor",
  ): boolean {
    if (omit !== "lifecycle") {
      if (f.lifecycle === "active" && s.archived) return false;
      if (f.lifecycle === "archived" && !s.archived) return false;
    }

    if (omit !== "time") {
      if (f.afterMs !== null && s.updatedAt < f.afterMs) return false;
      if (f.beforeMs !== null && s.updatedAt > f.beforeMs) return false;
    }

    if (omit !== "project" && f.projectIds.length > 0) {
      const ok = f.projectIds.some((pid) => {
        const low = pid.toLowerCase();
        return s.projectId === pid || (s.projectName?.toLowerCase().includes(low) ?? false);
      });
      if (!ok) return false;
    }

    if (omit !== "workspace" && f.workspaceIds.length > 0) {
      const ok = f.workspaceIds.some((wid) => {
        const low = wid.toLowerCase();
        return s.workspaceId === wid || (s.workspaceName?.toLowerCase().includes(low) ?? false);
      });
      if (!ok) return false;
    }

    if (f.branches.length > 0) {
      const branchLow = (s.branch ?? "").toLowerCase();
      if (!branchLow || !f.branches.some((b) => branchLow.includes(b.toLowerCase()))) return false;
    }

    if (f.inSpace.length > 0) {
      const spaceText = [s.projectId, s.projectName, s.workspaceId, s.workspaceName, s.workspacePath, s.branch]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!f.inSpace.every((tok) => spaceText.includes(tok.toLowerCase()))) return false;
    }

    if (f.hosts.length > 0) {
      const ok = f.hosts.some((h) => s.hostId === h || s.hostName.toLowerCase().includes(h.toLowerCase()));
      if (!ok) return false;
    }

    if (omit !== "executor" && f.executors.length > 0) {
      const execLow = s.executor.toLowerCase();
      if (!f.executors.some((e) => execLow === e.toLowerCase() || execLow.includes(e.toLowerCase()))) return false;
    }

    if (f.models.length > 0) {
      const modLow = (s.model ?? "").toLowerCase();
      if (!modLow || !f.models.some((m) => modLow.includes(m.toLowerCase()))) return false;
    }

    if (f.states.length > 0) {
      const stLow = (s.state ?? "").toLowerCase();
      if (!stLow || !f.states.some((st) => stLow === st.toLowerCase())) return false;
    }

    if (f.has.length > 0) {
      for (const flag of f.has) {
        if (!s.flags.includes(flag)) return false;
      }
    }

    if (f.files.length > 0) {
      const inModified = f.files.every((pat) => {
        const low = pat.toLowerCase();
        return s.modifiedFiles.some((mf) => mf.toLowerCase().includes(low));
      });
      const inDocs = fileDocKeys?.has(s.key) ?? false;
      if (!inModified && !inDocs) return false;
    }

    return true;
  }

  private computeFacets(
    baseSessions: readonly HistorySessionSummary[],
    filters: EffectiveFilters,
    fileDocKeys: ReadonlySet<string> | null,
    now: number,
  ): HistoryFacets {
    const byTime: HistoryFacets["byTime"] = {
      all: 0,
      day: 0,
      yesterday: 0,
      week: 0,
      month: 0,
      older: 0,
    };
    const byLifecycle = { active: 0, archived: 0 };
    const projectCounts = new Map<string, FacetCount>();
    const workspaceCounts = new Map<string, FacetCount>();
    const executorCounts = new Map<string, FacetCount>();
    let total = 0;

    for (const s of baseSessions) {
      if (this.matchesFilters(s, filters, fileDocKeys)) total += 1;

      if (this.matchesFilters(s, filters, fileDocKeys, "time")) {
        for (const b of matchingTimeBuckets(s.updatedAt, now, filters.tzOffsetMin)) {
          byTime[b] += 1;
        }
      }

      if (this.matchesFilters(s, filters, fileDocKeys, "lifecycle")) {
        if (s.archived) byLifecycle.archived += 1;
        else byLifecycle.active += 1;
      }

      if (this.matchesFilters(s, filters, fileDocKeys, "project") && s.projectId) {
        const cur = projectCounts.get(s.projectId);
        if (cur) cur.count += 1;
        else projectCounts.set(s.projectId, { id: s.projectId, label: s.projectName ?? s.projectId, count: 1 });
      }

      if (this.matchesFilters(s, filters, fileDocKeys, "workspace") && s.workspaceId) {
        const cur = workspaceCounts.get(s.workspaceId);
        if (cur) cur.count += 1;
        else {
          workspaceCounts.set(s.workspaceId, {
            id: s.workspaceId,
            label: s.workspaceName ?? s.workspaceId,
            count: 1,
            sub: s.branch,
            extra: s.projectId,
          });
        }
      }

      if (this.matchesFilters(s, filters, fileDocKeys, "executor")) {
        const cur = executorCounts.get(s.executor);
        if (cur) cur.count += 1;
        else {
          const info = this.executors.info(s.executor);
          executorCounts.set(s.executor, {
            id: s.executor,
            label: info?.name ?? s.executor,
            count: 1,
          });
        }
      }
    }

    const sortFacet = (a: FacetCount, b: FacetCount) => b.count - a.count || a.label.localeCompare(b.label);
    return {
      total,
      byTime,
      byLifecycle,
      byProject: [...projectCounts.values()].sort(sortFacet),
      byWorkspace: [...workspaceCounts.values()].sort(sortFacet),
      byExecutor: [...executorCounts.values()].sort(sortFacet),
      byHost: [{ id: this.hostId, label: this.hostName, count: total }],
    };
  }

  private resolveFilters(
    params: HistoryListParams,
    now: number,
    parsed?: ReturnType<typeof parseHistoryQuery>,
  ): EffectiveFilters {
    const tzOffsetMin =
      typeof params.tzOffsetMin === "number" && Number.isFinite(params.tzOffsetMin)
        ? Math.trunc(params.tzOffsetMin)
        : 0;
    const bucket: HistoryTimeBucket = params.bucket ?? "all";
    const bucketRange = resolveTimeBucketRange(bucket, now, tzOffsetMin);

    let afterMs: number | null = bucketRange.afterMs;
    if (params.afterMs != null && Number.isFinite(params.afterMs)) {
      afterMs = afterMs === null ? params.afterMs : Math.max(afterMs, params.afterMs);
    }
    if (parsed?.filters.afterMs != null) {
      afterMs = afterMs === null ? parsed.filters.afterMs : Math.max(afterMs, parsed.filters.afterMs);
    }

    let beforeMs: number | null = bucketRange.beforeMs;
    if (params.beforeMs != null && Number.isFinite(params.beforeMs)) {
      beforeMs = beforeMs === null ? params.beforeMs : Math.min(beforeMs, params.beforeMs);
    }
    if (parsed?.filters.beforeMs != null) {
      beforeMs = beforeMs === null ? parsed.filters.beforeMs : Math.min(beforeMs, parsed.filters.beforeMs);
    }

    const projectIds = [...(params.projectId ? [params.projectId] : []), ...(parsed?.filters.project ?? [])];
    const workspaceIds = [...(params.workspaceId ? [params.workspaceId] : []), ...(parsed?.filters.workspace ?? [])];
    const branches = [...(params.branch ? [params.branch] : []), ...(parsed?.filters.branch ?? [])];
    const executors = [...(params.executor ? [params.executor] : []), ...(parsed?.filters.executor ?? [])];
    const states = [...(params.state ? [params.state] : []), ...(parsed?.filters.state ?? [])];
    const hasSet = new Set<HistoryHasFlag>([...(params.has ?? []), ...(parsed?.filters.has ?? [])]);

    return {
      bucket,
      afterMs,
      beforeMs,
      projectIds,
      workspaceIds,
      branches,
      inSpace: parsed?.filters.inSpace ?? [],
      hosts: parsed?.filters.host ?? [],
      executors,
      models: parsed?.filters.model ?? [],
      lifecycle: params.lifecycle ?? parsed?.filters.lifecycle ?? "all",
      states,
      has: [...hasSet],
      files: parsed?.filters.files ?? [],
      tzOffsetMin,
    };
  }

  /** Fast Ramulus History session listing with real-time facets and cursor pagination. */
  listSessions(params: HistoryListParams, actor: HistoryActor): HistorySessionsResponse {
    this.assertCanReadHistory(actor);
    const now = this.now();
    const filters = this.resolveFilters(params, now);
    const limit = Math.min(100, Math.max(1, Math.trunc(params.limit ?? 40)));
    const sort: HistorySortBy = params.sort === "relevance" ? "updated" : (params.sort ?? "updated");
    const cursor = decodeCursor(params.cursor, sort);

    const workspaces = this.repo.workspaces();
    const projects = this.repo.projects();
    const visible =
      actor.kind === "device"
        ? [...this.deviceVisibleWorkspaceIds(actor.grant, workspaces)]
        : actor.kind === "companion"
          ? workspaces
              .filter(
                (ws) =>
                  actor.principal.role === "main" &&
                  this.agentAccess.companionWorkspaceAccessFor(actor.principal, ws.id) !== "none",
              )
              .map((ws) => ws.id)
          : undefined;
    const agentScope =
      actor.kind === "agent"
        ? {
            own: actor.principal.agentId,
            root: actor.principal.rootAgentId,
            workspaces: workspaces
              .filter((ws) => this.agentAccess.workspaceVisible(actor.principal, ws.id))
              .map((ws) => ws.id),
          }
        : undefined;
    const {
      page: keys,
      hasMore,
      facets,
    } = selectHistoryPage({
      db: this.db,
      hostId: this.hostId,
      hostName: this.hostName,
      params,
      workspaces,
      projects,
      now,
      sort,
      cursor,
      limit,
      after: filters.afterMs,
      before: filters.beforeMs,
      executorLabel: (id) => this.executors.info(id)?.name ?? id,
      scope: {
        ...(visible ? { workspaceIds: visible } : {}),
        ...(agentScope ? { agentScope } : {}),
      },
    });
    const { byKey } = this.loadAuthorizedSessions(actor, {
      page: {
        workspaces,
        projects,
        agentIds: keys.map((k) => k.id),
      },
    });
    const page = keys.flatMap((row) => {
      const session = byKey.get(row.key);
      return session ? [session] : [];
    });
    const last = page.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            v: 1,
            sort,
            sortVal: sortValOf(last, sort),
            updatedAt: last.updatedAt,
            key: last.key,
          })
        : null;

    return {
      items: page,
      nextCursor,
      facets,
      hostStates: [this.hostState()],
    };
  }

  /**
   * Batch-identifies sessions containing any excluded term using FTS5 first (for terms >= 3 code points),
   * avoiding N+1 full-table doc reads across candidate sessions.
   */
  private findExcludedSessionKeys(
    sessions: readonly HistorySessionSummary[],
    excludeTerms: readonly string[],
  ): Set<string> {
    const excluded = new Set<string>();
    if (excludeTerms.length === 0 || sessions.length === 0) return excluded;

    const longExcludes: string[] = [];
    const shortExcludes: string[] = [];
    for (const term of excludeTerms) {
      if (Array.from(term).length >= 3) longExcludes.push(term);
      else shortExcludes.push(term);
    }

    const ramulusIds: string[] = [];
    for (const s of sessions) {
      const metaText = `${s.title}\n${s.preview ?? ""}`;
      if (includesAnyCaseInsensitive(metaText, excludeTerms)) {
        excluded.add(s.key);
        continue;
      }
      if (s.agentId) ramulusIds.push(s.agentId);
    }

    if (longExcludes.length > 0 && ramulusIds.length > 0) {
      const ramJson = ramulusIds.length <= 500 ? JSON.stringify(ramulusIds) : null;
      for (const term of longExcludes) {
        const expr = buildFts5MatchExpr([term]);
        if (!expr) continue;
        for (const table of ["conv_fts", "conv_fts_aux"] as const) {
          try {
            const sql = ramJson
              ? `SELECT DISTINCT d.agent_id FROM ${table} f JOIN conv_fts_docs d ON d.rowid = f.rowid
                 WHERE ${table} MATCH ? AND d.agent_id IN (SELECT value FROM json_each(?))`
              : `WITH c AS (SELECT rowid FROM ${table} WHERE ${table} MATCH ? ORDER BY rowid DESC LIMIT 4000)
                 SELECT DISTINCT d.agent_id FROM c JOIN conv_fts_docs d ON d.rowid = c.rowid`;
            const rows = ramJson
              ? this.db.stmt<[string, string], { agent_id: string }>(sql).all(expr, ramJson)
              : this.db.stmt<[string], { agent_id: string }>(sql).all(expr);
            for (const r of rows) excluded.add(`ramulus:${r.agent_id}`);
          } catch {
            // ignore
          }
        }
      }
    }

    if (shortExcludes.length > 0) {
      const lowerShorts = shortExcludes.map((t) => t.toLowerCase());
      for (const s of sessions) {
        if (excluded.has(s.key) || !s.agentId) continue;
        const agentId = s.agentId;
        const hit = lowerShorts.some((needle) =>
          Boolean(
            this.db
              .stmt<[string, string, string], { hit: number }>(
                `SELECT 1 AS hit FROM conv_fts_docs
                 WHERE agent_id = ? AND (instr(lower(title), ?) > 0 OR instr(lower(meta), ?) > 0)
                 LIMIT 1`,
              )
              .get(agentId, needle, needle) ||
              this.db
                .stmt<[string, string], { hit: number }>(
                  "SELECT 1 AS hit FROM items WHERE agent_id = ? AND instr(lower(data), ?) > 0 LIMIT 1",
                )
                .get(agentId, needle),
          ),
        );
        if (hit) excluded.add(s.key);
      }
    }

    return excluded;
  }

  private hydrateWinningDocsForPage(docs: readonly MatchedDocEntry[]): void {
    const itemIds = new Set<string>();
    for (const d of docs) {
      if (d.itemId && !d.content && !d.aux) {
        itemIds.add(d.itemId);
      }
    }
    if (itemIds.size === 0) return;
    const rows = this.db
      .stmt<[string], { id: string; data: string }>(
        "SELECT id, data FROM items WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...itemIds]));
    const extractedByItem = new Map<string, { title: string; meta: string; content: string; aux: string }>();
    for (const r of rows) {
      try {
        const item = JSON.parse(r.data) as Item;
        const ex = extractItemSearchDoc(item);
        if (ex.action === "upsert") {
          extractedByItem.set(r.id, {
            title: ex.title ?? "",
            meta: ex.meta ?? "",
            content: ex.content ?? "",
            aux: ex.aux ?? "",
          });
        }
      } catch {
        // Ignore malformed item
      }
    }
    for (const d of docs) {
      if (!d.itemId || d.content || d.aux) continue;
      const ex = extractedByItem.get(d.itemId);
      if (!ex) continue;
      if (!d.title && ex.title) d.title = ex.title;
      if (!d.meta && ex.meta) d.meta = ex.meta;
      d.content = ex.content;
      d.aux = ex.aux;
    }
  }

  private pickDocSnippet(
    doc: MatchedDocEntry,
    terms: readonly string[],
  ): { field: HistoryMatchField; text: string; highlights: Array<[number, number]>; totalMatches: number } {
    const candidates: Array<{ col: "title" | "content" | "meta" | "aux"; text: string }> = [
      { col: "title", text: doc.title },
      { col: "content", text: doc.content },
      { col: "meta", text: doc.meta },
      { col: "aux", text: doc.aux },
    ];

    let chosen = candidates.find((c) => c.text && includesAllCaseInsensitive(c.text, terms));
    if (!chosen) {
      chosen = candidates.find((c) => c.text && includesAnyCaseInsensitive(c.text, terms));
    }
    if (!chosen) {
      chosen = candidates.find((c) => c.text.trim().length > 0) ?? { col: "content", text: "" };
    }

    const excerpt = extractSnippetWithHighlights(chosen.text, terms, 220);
    let field = doc.fieldHint;
    if (doc.kind === "agent_meta" && chosen.col === "title") {
      field = "title";
    } else if (chosen.col === "meta" && (doc.kind === "tool_call" || doc.kind === "user_message")) {
      field = "file";
    } else if (chosen.col === "aux" && doc.kind === "reasoning") {
      field = "reasoning";
    }

    return {
      field,
      text: excerpt.text,
      highlights: excerpt.highlights,
      totalMatches: Math.max(1, excerpt.totalMatches),
    };
  }

  /**
   * Bounded two-tier reverse-rowid FTS5 recall with SQL pushdown:
   * - Pass 1 (`{title meta}`): sub-millisecond priority pass so title/branch/file hits are never evicted by broad terms.
   * - Pass 2 (Primary `conv_fts`): bounded `ORDER BY rowid DESC LIMIT scanLimit` via FTS5 reverse posting-list
   *   traversal (`INDEX 192:M3`), then BM25 re-ranking strictly over metadata (zero duplicated body columns joined!).
   * - Pass 3 (Secondary `conv_fts_aux`): queried ONLY when `includeReasoning || includeToolOutput`,
   *   with kind filtering pushed directly into SQL `WHERE`.
   */
  private queryFtsDocs(
    matchExpr: string,
    opts: {
      includePrimary?: boolean;
      includeReasoning: boolean;
      includeToolOutput: boolean;
      limit?: number;
      restrictRamulusIds?: readonly string[] | null;
      primaryScanLimit?: number;
      auxScanLimit?: number;
    },
  ): { rows: FtsDocRow[]; truncated: boolean } {
    if (opts.restrictRamulusIds && opts.restrictRamulusIds.length === 0) {
      return { rows: [], truncated: false };
    }
    const limit = opts.limit ?? FTS_RECALL_LIMIT;
    const primaryScan = opts.primaryScanLimit ?? FTS_PRIMARY_SCAN_LIMIT;
    const auxScan = opts.auxScanLimit ?? FTS_AUX_SCAN_LIMIT;
    const runPrimary = opts.includePrimary !== false;
    let truncated = false;

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.restrictRamulusIds && opts.restrictRamulusIds.length > 0 && opts.restrictRamulusIds.length <= 500) {
      clauses.push("d.agent_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(opts.restrictRamulusIds));
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const lists: FtsDocRow[][] = [];

    if (runPrimary) {
      // Pass 1: high-signal `{title meta}` columns
      try {
        const tmExpr = `{title meta} : (${matchExpr})`;
        const tmRows = this.db
          .stmt<unknown[], FtsDocRow>(
            `WITH c AS (
               SELECT rowid, bm25(conv_fts, 8.0, 4.0, 1.5) AS bm25_score
               FROM conv_fts
               WHERE conv_fts MATCH ?
               ORDER BY rowid DESC
               LIMIT ?
             )
             SELECT d.rowid, d.doc_key, d.agent_id AS owner_id, d.workspace_id, d.turn_id, d.turn_idx,
                    d.item_id, d.kind, d.field_hint, d.context_label, d.created_at,
                    d.title, d.meta, 0 AS from_aux, c.bm25_score
             FROM c
             JOIN conv_fts_docs d ON d.rowid = c.rowid
             ${whereSql}
             ORDER BY c.bm25_score ASC
             LIMIT ?`,
          )
          .all(tmExpr, FTS_TITLE_META_SCAN_LIMIT, ...params, limit);
        if (tmRows.length > 0) lists.push(tmRows);
      } catch {
        // Fallback to full primary pass
      }

      // Pass 2: primary `conv_fts` (`title, meta, content`, no noisy `aux`)
      try {
        const primaryRows = this.db
          .stmt<unknown[], FtsDocRow>(
            `WITH c AS (
               SELECT rowid, bm25(conv_fts, 8.0, 4.0, 1.5) AS bm25_score
               FROM conv_fts
               WHERE conv_fts MATCH ?
               ORDER BY rowid DESC
               LIMIT ?
             )
             SELECT d.rowid, d.doc_key, d.agent_id AS owner_id, d.workspace_id, d.turn_id, d.turn_idx,
                    d.item_id, d.kind, d.field_hint, d.context_label, d.created_at,
                    d.title, d.meta, 0 AS from_aux, c.bm25_score
             FROM c
             JOIN conv_fts_docs d ON d.rowid = c.rowid
             ${whereSql}
             ORDER BY c.bm25_score ASC
             LIMIT ?`,
          )
          .all(matchExpr, primaryScan, ...params, limit);
        if (primaryRows.length >= limit) truncated = true;
        if (primaryRows.length > 0) lists.push(primaryRows);
      } catch {
        // ignore invalid FTS syntax
      }
    }

    // Pass 3: secondary `conv_fts_aux` (ONLY when reasoning or tool output search is enabled)
    if (opts.includeReasoning || opts.includeToolOutput) {
      const auxFilters: string[] = [];
      if (!opts.includeReasoning) auxFilters.push("d.kind != 'reasoning' AND d.field_hint != 'reasoning'");
      if (!opts.includeToolOutput) auxFilters.push("d.kind != 'tool_call' AND d.field_hint != 'tool'");
      const combinedWhere = whereSql
        ? auxFilters.length > 0
          ? `${whereSql} AND ${auxFilters.join(" AND ")}`
          : whereSql
        : auxFilters.length > 0
          ? `WHERE ${auxFilters.join(" AND ")}`
          : "";
      try {
        const auxRows = this.db
          .stmt<unknown[], FtsDocRow>(
            `WITH c AS (
               SELECT rowid, bm25(conv_fts_aux) * 0.6 AS bm25_score
               FROM conv_fts_aux
               WHERE conv_fts_aux MATCH ?
               ORDER BY rowid DESC
               LIMIT ?
             )
             SELECT d.rowid, d.doc_key, d.agent_id AS owner_id, d.workspace_id, d.turn_id, d.turn_idx,
                    d.item_id, d.kind, d.field_hint, d.context_label, d.created_at,
                    d.title, d.meta, 1 AS from_aux, c.bm25_score
             FROM c
             JOIN conv_fts_docs d ON d.rowid = c.rowid
             ${combinedWhere}
             ORDER BY c.bm25_score ASC
             LIMIT ?`,
          )
          .all(matchExpr, auxScan, ...params, Math.min(limit, 300));
        if (auxRows.length > 0) lists.push(auxRows);
      } catch {
        // ignore
      }
    }

    const byKey = new Map<string, FtsDocRow>();
    for (const list of lists) {
      for (const row of list) {
        const prev = byKey.get(row.doc_key);
        if (!prev || (row.bm25_score ?? 0) < (prev.bm25_score ?? 0)) {
          byKey.set(row.doc_key, row);
        }
      }
    }
    const merged = [...byKey.values()];
    merged.sort((a, b) => (a.bm25_score ?? 0) - (b.bm25_score ?? 0) || b.created_at - a.created_at);
    return { rows: merged.slice(0, limit), truncated };
  }

  /**
   * Full hybrid search:
   * - Case A (`longTerms.length > 0`): two-tier FTS5 trigram `AND` + selectivity-ordered cross-doc multi-term
   *   intersection + smart zero-hit `conv_fts_aux` fallback + short-term/exclude post-filter
   * - Case B (`longTerms.length === 0 && shortTerms.length > 0`): title/branch scan + bounded `conv_fts_docs` fallback
   * - Case C (no free terms): structured qualifier filtering + exclusion
   */
  search(params: HistorySearchParams, actor: HistoryActor): HistorySearchResponse {
    this.assertCanReadHistory(actor);
    const now = this.now();
    const tzOffsetMin =
      typeof params.tzOffsetMin === "number" && Number.isFinite(params.tzOffsetMin)
        ? Math.trunc(params.tzOffsetMin)
        : 0;
    const ast = parseHistoryQuery(params.q ?? "", now, tzOffsetMin);
    const filters = this.resolveFilters(params, now, ast);
    const limit = Math.min(100, Math.max(1, Math.trunc(params.limit ?? 40)));
    const hasFreeTerms = ast.terms.length > 0;
    const sort: HistorySortBy = params.sort ?? (hasFreeTerms ? "relevance" : "updated");
    const cursor = decodeCursor(params.cursor, sort);

    // Use the first page's clock for the recency boost throughout a relevance-ranked traversal.
    const rankedAt = cursor?.rankedAt ?? now;
    const explicitReasoning = ast.filters.scopes.includes("reasoning") ? true : params.includeReasoning;
    const explicitToolOutput = ast.filters.scopes.includes("tools") ? true : params.includeToolOutput;
    // Default fast path queries high-signal primary `conv_fts` first; `conv_fts_aux` runs immediately when
    // explicitly requested (`true` / `scope:reasoning` / `scope:tools`), or as an automatic fallback when
    // primary yields 0 hits and aux wasn't explicitly disabled (`false`).
    const eagerReasoning = explicitReasoning === true;
    const eagerToolOutput = explicitToolOutput === true;
    const allowReasoningFallback = explicitReasoning !== false;
    const allowToolOutputFallback = explicitToolOutput !== false;

    const fileDocKeys = this.buildFileMatchedSessionKeys(filters.files);
    const deferDiffs = filters.files.length === 0;

    const docsBySession = new Map<string, MatchedDocEntry[]>();
    let truncated = false;
    let shortQueryFallback = false;

    const pushDoc = (entry: MatchedDocEntry) => {
      const list = docsBySession.get(entry.sessionKey);
      if (list) list.push(entry);
      else docsBySession.set(entry.sessionKey, [entry]);
    };

    if (!hasFreeTerms) {
      // ── Case C: Pure structured filters (and optional -excludeTerms) ──
      const { sessions } = this.loadAuthorizedSessions(actor, {
        skipPreviews: true,
        skipDiffs: deferDiffs,
      });
      const excludedSet = this.findExcludedSessionKeys(sessions, ast.excludeTerms);
      const eligible = excludedSet.size > 0 ? sessions.filter((s) => !excludedSet.has(s.key)) : sessions;
      const facets = this.computeFacets(eligible, filters, fileDocKeys, now);
      const filtered = eligible.filter((s) => this.matchesFilters(s, filters, fileDocKeys));

      const effectiveSort: HistorySortBy = sort === "relevance" ? "updated" : sort;
      const hits: HistorySearchHit[] = filtered.map((session) => ({
        session,
        score: 1,
        matchCount: 0,
        matchedFields: [],
        snippets: [],
      }));
      hits.sort((a, b) =>
        compareDescTuple(
          sortValOf(a.session, effectiveSort, a.score),
          a.session.updatedAt,
          a.session.key,
          sortValOf(b.session, effectiveSort, b.score),
          b.session.updatedAt,
          b.session.key,
        ),
      );

      const afterCursor = cursor
        ? hits.filter((h) =>
            isAfterCursor(sortValOf(h.session, effectiveSort, h.score), h.session.updatedAt, h.session.key, cursor),
          )
        : hits;
      const page = afterCursor.slice(0, limit);
      this.hydrateSessions(
        page.map((h) => h.session),
        { previews: true, diffs: deferDiffs },
      );
      const last = page.at(-1);
      const nextCursor =
        afterCursor.length > limit && last
          ? encodeCursor({
              v: 1,
              sort,
              sortVal: sortValOf(last.session, effectiveSort, last.score),
              updatedAt: last.session.updatedAt,
              key: last.session.key,
            })
          : null;

      return {
        query: params.q ?? "",
        normalizedQuery: ast.normalized,
        hits: page,
        nextCursor,
        totalHits: hits.length,
        truncated: false,
        facets,
        hostStates: [this.hostState()],
      };
    }

    let byKey: Map<string, HistorySessionSummary>;
    let deferredPreviews = false;

    if (ast.longTerms.length > 0) {
      // ── Case A: FTS5 trigram AND recall FIRST, then load ONLY matched candidate sessions ──
      deferredPreviews = true;
      const matchExpr = buildFts5MatchExpr(ast.longTerms);

      const runRecall = (incReasoning: boolean, incToolOutput: boolean, auxOnly = false) => {
        const primary = matchExpr
          ? this.queryFtsDocs(matchExpr, {
              includePrimary: !auxOnly,
              includeReasoning: incReasoning,
              includeToolOutput: incToolOutput,
              limit: FTS_RECALL_LIMIT,
            })
          : { rows: [], truncated: false };
        if (primary.truncated || primary.rows.length >= FTS_RECALL_LIMIT) {
          truncated = true;
        }

        const candidateIds = new Set<string>();
        for (const row of primary.rows) candidateIds.add(row.owner_id);

        // Selectivity-ordered cross-doc multi-term AND intersection (e.g. term1 in turn 1, term2 in turn 3).
        const crossRows: FtsDocRow[] = [];
        if (ast.longTerms.length >= 2 && ast.longTerms.length <= 5) {
          const orderedTerms = [...ast.longTerms].sort((a, b) => b.length - a.length);
          const perTerm = new Map<string, FtsDocRow[]>();
          let intersection: Set<string> | null = null;

          for (const term of orderedTerms) {
            const singleExpr = buildFts5MatchExpr([term]);
            if (!singleExpr) continue;
            const res = this.queryFtsDocs(singleExpr, {
              includePrimary: true,
              includeReasoning: incReasoning,
              includeToolOutput: incToolOutput,
              limit: 400,
              primaryScanLimit: FTS_CROSS_TERM_SCAN_LIMIT,
              auxScanLimit: 1_000,
              ...(intersection !== null ? { restrictRamulusIds: [...intersection] } : {}),
            });
            const ids = new Set<string>();
            for (const row of res.rows) {
              ids.add(row.owner_id);
              const list = perTerm.get(row.owner_id) ?? [];
              list.push(row);
              perTerm.set(row.owner_id, list);
            }
            intersection = intersectSets(intersection, ids);
            if (intersection !== null && intersection.size === 0) break;
          }

          for (const ownerId of intersection ?? []) {
            candidateIds.add(ownerId);
            for (const row of perTerm.get(ownerId) ?? []) crossRows.push(row);
          }
        }

        return { primaryRows: primary.rows, crossRows, candidateIds };
      };

      let effectiveReasoning = eagerReasoning;
      let effectiveToolOutput = eagerToolOutput;
      let recalled = runRecall(effectiveReasoning, effectiveToolOutput, false);

      // Automatic zero-hit fallback to `conv_fts_aux` when primary returned nothing and aux wasn't explicitly disabled.
      if (
        recalled.candidateIds.size === 0 &&
        ((!effectiveReasoning && allowReasoningFallback) || (!effectiveToolOutput && allowToolOutputFallback))
      ) {
        effectiveReasoning = allowReasoningFallback;
        effectiveToolOutput = allowToolOutputFallback;
        recalled = runRecall(effectiveReasoning, effectiveToolOutput, ast.longTerms.length === 1);
      }

      if (recalled.candidateIds.size === 0) {
        byKey = new Map();
      } else {
        const loaded = this.loadAuthorizedSessions(actor, {
          skipPreviews: true,
          skipDiffs: deferDiffs,
          page: {
            agentIds: [...recalled.candidateIds],
            workspaces: this.repo.workspaces(),
            projects: this.repo.projects(),
          },
        });
        byKey = loaded.byKey;

        const seenDocKeys = new Set<string>();
        const ingestRow = (row: FtsDocRow, scoreMultiplier = 1.0) => {
          const sessionKey = `ramulus:${row.owner_id}`;
          if (!byKey.has(sessionKey)) return;
          if (seenDocKeys.has(row.doc_key)) return;
          if (!effectiveReasoning && (row.field_hint === "reasoning" || row.kind === "reasoning")) return;
          if (!effectiveToolOutput && row.from_aux === 1 && (row.kind === "tool_call" || row.field_hint === "tool"))
            return;
          seenDocKeys.add(row.doc_key);
          const rawScore = Math.max(0.05, -(row.bm25_score ?? -1.0));
          pushDoc({
            sessionKey,
            fromAux: row.from_aux === 1,
            turnId: row.turn_id,
            turnIndex: row.turn_idx,
            itemId: row.item_id,
            kind: row.kind,
            fieldHint: normalizeMatchField(row.field_hint),
            contextLabel: row.context_label,
            timestamp: row.created_at,
            title: row.title,
            meta: row.meta,
            content: "",
            aux: "",
            score: rawScore * scoreMultiplier,
          });
        };

        for (const row of recalled.primaryRows) ingestRow(row, 1.35);
        for (const row of recalled.crossRows) ingestRow(row, 0.85);
      }

      // Post-filter for any shortTerms (1–2 chars) combined with longTerms without loading full session docs into V8 heap.
      if (ast.shortTerms.length > 0) {
        const lowerShorts = ast.shortTerms.map((t) => t.toLowerCase());
        for (const [sessionKey, docs] of [...docsBySession.entries()]) {
          const session = byKey.get(sessionKey);
          if (!session || !session.agentId) {
            docsBySession.delete(sessionKey);
            continue;
          }
          const metaCombined = `${session.title}\n${session.preview ?? ""}\n${docs.map((d) => `${d.title}\n${d.meta}`).join("\n")}`;
          if (includesAllCaseInsensitive(metaCombined, ast.shortTerms)) continue;

          let allMatched = true;
          for (const needle of lowerShorts) {
            if (metaCombined.toLowerCase().includes(needle)) continue;
            const found = Boolean(
              this.db
                .stmt<[string, string, string], { hit: number }>(
                  `SELECT 1 AS hit FROM conv_fts_docs
                   WHERE agent_id = ? AND (instr(lower(title), ?) > 0 OR instr(lower(meta), ?) > 0)
                   LIMIT 1`,
                )
                .get(session.agentId, needle, needle) ||
                this.db
                  .stmt<[string, string], { hit: number }>(
                    "SELECT 1 AS hit FROM items WHERE agent_id = ? AND instr(lower(data), ?) > 0 LIMIT 1",
                  )
                  .get(session.agentId, needle),
            );
            if (!found) {
              allMatched = false;
              break;
            }
          }
          if (!allMatched) {
            docsBySession.delete(sessionKey);
          }
        }
      }
    } else {
      // ── Case B: Pure short query (1–2 code points) bounded fallback ──
      deferredPreviews = true;
      const includeReasoningShort = allowReasoningFallback;
      const includeToolOutputShort = allowToolOutputFallback;
      const loaded = this.loadAuthorizedSessions(actor, {
        skipPreviews: true,
        skipDiffs: deferDiffs,
      });
      const sessions = loaded.sessions;
      byKey = loaded.byKey;
      shortQueryFallback = true;

      // Phase 1: fast title/branch scan over all authorized sessions (previews hydrated lazily on winning page)
      for (const s of sessions) {
        const metaText = `${s.title}\n${s.preview ?? ""}\n${s.branch ?? ""}`;
        if (includesAllCaseInsensitive(metaText, ast.shortTerms)) {
          pushDoc({
            sessionKey: s.key,
            turnId: null,
            turnIndex: null,
            itemId: null,
            kind: "agent_meta",
            fieldHint: "title",
            contextLabel: s.branch,
            timestamp: s.updatedAt,
            title: s.title,
            meta: s.branch ?? "",
            content: s.preview ?? "",
            aux: "",
            score: 8.0,
          });
        }
      }

      // Limit within the authorized query, before fetching item bodies. Otherwise newer
      // messages in unrelated workspaces can evict every match and affect truncation.
      const lowerShorts = ast.shortTerms.map((t) => t.toLowerCase());
      const ownerIds = sessions.flatMap((s) =>
        s.agentId && this.matchesFilters(s, filters, fileDocKeys) ? [s.agentId] : [],
      );
      const convRows = this.db
        .stmt<[string, number, number, number], FtsDocRow & { item_data: string | null }>(
          `WITH recent AS MATERIALIZED (
             SELECT d.rowid AS id, d.created_at
             FROM conv_fts_docs d
             WHERE d.agent_id IN (SELECT value FROM json_each(?))
               AND (? = 1 OR (d.kind != 'reasoning' AND d.field_hint != 'reasoning'))
               AND (? = 1 OR d.kind != 'tool_call' OR d.field_hint = 'diff' OR d.title != '' OR d.meta != '')
             ORDER BY d.created_at DESC, d.rowid DESC
             LIMIT ?
           )
           SELECT d.rowid, d.doc_key, d.agent_id AS owner_id, d.workspace_id, d.turn_id, d.turn_idx,
                  d.item_id, d.kind, d.field_hint, d.context_label, d.created_at, d.title, d.meta,
                  i.data AS item_data
           FROM recent r
           JOIN conv_fts_docs d ON d.rowid = r.id
           LEFT JOIN items i ON i.id = d.item_id
           ORDER BY r.created_at DESC, r.id DESC`,
        )
        .iterate(
          JSON.stringify(ownerIds),
          includeReasoningShort ? 1 : 0,
          includeToolOutputShort ? 1 : 0,
          SHORT_QUERY_CONV_DOC_LIMIT + 1,
        );

      let scanned = 0;
      for (const row of convRows) {
        if (++scanned > SHORT_QUERY_CONV_DOC_LIMIT) {
          truncated = true;
          break;
        }
        const sk = `ramulus:${row.owner_id}`;
        if (!byKey.has(sk)) continue;
        const rawCombined = `${row.title}\n${row.meta}\n${row.item_data ?? ""}`.toLowerCase();
        if (!lowerShorts.every((n) => rawCombined.includes(n))) continue;
        let content = "";
        let aux = "";
        let title = row.title;
        let meta = row.meta;
        if (row.item_data) {
          try {
            const parsed = JSON.parse(row.item_data) as Item;
            const ex = extractItemSearchDoc(parsed);
            if (ex.action !== "upsert") continue;
            title = ex.title ?? title;
            meta = ex.meta ?? meta;
            content = ex.content ?? "";
            aux = ex.aux ?? "";
          } catch {
            continue;
          }
        }
        const searchable = includeToolOutputShort
          ? `${title}\n${meta}\n${content}\n${aux}`
          : `${title}\n${meta}\n${content}`;
        if (!includesAllCaseInsensitive(searchable, ast.shortTerms)) continue;
        const weight = includesAllCaseInsensitive(title, ast.shortTerms)
          ? 8.0
          : includesAllCaseInsensitive(meta, ast.shortTerms)
            ? 4.0
            : includesAllCaseInsensitive(content, ast.shortTerms)
              ? 1.5
              : 0.6;
        pushDoc({
          sessionKey: sk,
          turnId: row.turn_id,
          turnIndex: row.turn_idx,
          itemId: row.item_id,
          kind: row.kind,
          fieldHint: normalizeMatchField(row.field_hint),
          contextLabel: row.context_label,
          timestamp: row.created_at,
          title,
          meta,
          content,
          aux,
          score: weight,
        });
      }
    }

    // Apply exclusion terms across matched sessions in batch via FTS5.
    if (ast.excludeTerms.length > 0 && docsBySession.size > 0) {
      const candidateSessions: HistorySessionSummary[] = [];
      for (const sk of docsBySession.keys()) {
        const s = byKey.get(sk);
        if (s) candidateSessions.push(s);
      }
      const excluded = this.findExcludedSessionKeys(candidateSessions, ast.excludeTerms);
      for (const sk of excluded) docsBySession.delete(sk);
    }

    const matchedBaseSessions: HistorySessionSummary[] = [];
    for (const sk of docsBySession.keys()) {
      const s = byKey.get(sk);
      if (s) matchedBaseSessions.push(s);
    }

    const facets = this.computeFacets(matchedBaseSessions, filters, fileDocKeys, now);

    // Aggregate per-session scores first and defer snippet extraction to the final paginated slice.
    const ranked: Array<{ session: HistorySessionSummary; score: number; docs: MatchedDocEntry[] }> = [];
    for (const session of matchedBaseSessions) {
      if (!this.matchesFilters(session, filters, fileDocKeys)) continue;
      const docs = docsBySession.get(session.key) ?? [];
      if (docs.length === 0) continue;

      let maxItemScore = -Infinity;
      for (const d of docs) {
        if (d.score > maxItemScore) maxItemScore = d.score;
      }
      const titleExactBoost = includesAllCaseInsensitive(session.title, ast.terms) ? 3.0 : 0;
      const totalMatchCount = docs.length;
      const sessionScore = maxItemScore + titleExactBoost + 0.15 * Math.log(1 + totalMatchCount);
      const ageDays = Math.max(0, (rankedAt - session.updatedAt) / 86_400_000);
      const finalScore = sort === "relevance" ? sessionScore * (1 + 0.25 / (1 + ageDays / 14)) : sessionScore;

      ranked.push({
        session,
        score: Number(finalScore.toFixed(6)),
        docs,
      });
    }

    ranked.sort((a, b) =>
      compareDescTuple(
        sortValOf(a.session, sort, a.score),
        a.session.updatedAt,
        a.session.key,
        sortValOf(b.session, sort, b.score),
        b.session.updatedAt,
        b.session.key,
      ),
    );

    const afterCursor = cursor
      ? ranked.filter((h) =>
          isAfterCursor(sortValOf(h.session, sort, h.score), h.session.updatedAt, h.session.key, cursor),
        )
      : ranked;

    const pageSlice = afterCursor.slice(0, limit);
    this.hydrateSessions(
      pageSlice.map((h) => h.session),
      { previews: deferredPreviews, diffs: deferDiffs },
    );

    // Choose top 3 matched docs per winning session and batch-hydrate their item text in ONE query.
    const pageChoices = pageSlice.map(({ session, score, docs }) => {
      docs.sort((a, b) => b.score - a.score || (b.timestamp ?? 0) - (a.timestamp ?? 0));
      const chosenDocs: MatchedDocEntry[] = [];
      const seenTurns = new Set<string>();
      for (const d of docs) {
        if (chosenDocs.length >= 3) break;
        const turnKey = d.turnIndex !== null ? `t:${d.turnIndex}` : `k:${d.kind}`;
        if (!seenTurns.has(turnKey)) {
          seenTurns.add(turnKey);
          chosenDocs.push(d);
        }
      }
      if (chosenDocs.length < 3) {
        for (const d of docs) {
          if (chosenDocs.length >= 3) break;
          if (!chosenDocs.includes(d)) chosenDocs.push(d);
        }
      }
      return { session, score, docs, chosenDocs };
    });
    this.hydrateWinningDocsForPage(pageChoices.flatMap((c) => c.chosenDocs));

    const page: HistorySearchHit[] = pageChoices.map(({ session, score, docs, chosenDocs }) => {
      const matchedFieldsSet = new Set<HistoryMatchField>();
      for (const d of docs) matchedFieldsSet.add(d.fieldHint);

      const snippets: HistoryMatchSnippet[] = [];
      for (const d of chosenDocs) {
        const picked = this.pickDocSnippet(d, ast.terms);
        matchedFieldsSet.add(picked.field);
        if (picked.text) {
          snippets.push({
            turnId: d.turnId,
            // Fork context is stored in synthetic turn zero, outside the numbered turn navigation.
            turnIndex: d.turnIndex !== null && d.turnIndex > 0 ? d.turnIndex : null,
            itemId: d.itemId,
            field: picked.field,
            text: picked.text,
            highlights: picked.highlights,
            contextLabel: d.contextLabel,
            timestamp: d.timestamp,
          });
        }
      }

      return {
        session,
        score,
        matchCount: docs.length,
        matchedFields: [...matchedFieldsSet],
        snippets,
      };
    });

    const last = page.at(-1);
    const nextCursor =
      afterCursor.length > limit && last
        ? encodeCursor({
            v: 1,
            sort,
            sortVal: sortValOf(last.session, sort, last.score),
            ...(sort === "relevance" ? { rankedAt } : {}),
            updatedAt: last.session.updatedAt,
            key: last.session.key,
          })
        : null;

    return {
      query: params.q ?? "",
      normalizedQuery: ast.normalized,
      hits: page,
      nextCursor,
      totalHits: ranked.length,
      truncated,
      ...(shortQueryFallback ? { shortQueryFallback: true } : {}),
      facets,
      hostStates: [this.hostState()],
    };
  }

  /**
   * Internal helper used by `OrchestrationService.searchAgents` to augment agent search
   * with full-text FTS5 message hits (`matchedIn: "message"` + `matchedTurnIndex` + snippet).
   */
  searchRamulusMessageHits(
    query: string,
    opts?: { workspaceId?: string; projectId?: string; includeArchived?: boolean; limit?: number },
  ): Map<string, { matchedTurnIndex: number | null; excerpt: string | null; score: number }> {
    const trimmed = query.trim();
    const out = new Map<string, { matchedTurnIndex: number | null; excerpt: string | null; score: number }>();
    if (!trimmed) return out;

    const res = this.search(
      {
        q: trimmed,
        lifecycle: opts?.includeArchived ? "all" : "active",
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.projectId ? { projectId: opts.projectId } : {}),
        limit: Math.min(100, Math.max(20, opts?.limit ?? 50)),
      },
      { kind: "operator" },
    );

    for (const hit of res.hits) {
      if (!hit.session.agentId) continue;
      const firstMsgSnippet = hit.snippets.find((sn) => sn.turnIndex !== null) ?? hit.snippets[0] ?? null;
      out.set(hit.session.agentId, {
        matchedTurnIndex: firstMsgSnippet?.turnIndex ?? null,
        excerpt: firstMsgSnippet?.text ?? null,
        score: hit.score,
      });
    }
    return out;
  }

  /** Single-conversation full-history search across ALL persisted turns/items of an Agent. */
  searchConversation(
    agentId: string,
    params: ConversationSearchParams,
    actor: HistoryActor,
  ): ConversationSearchResponse {
    this.assertCanReadHistory(actor);
    const agent = this.repo.agent(agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");

    if (actor.kind === "device") {
      const visible = this.deviceVisibleWorkspaceIds(actor.grant, this.repo.workspaces());
      if (!visible.has(agent.workspaceId)) {
        throw new CommandError("not_found", "Agent not found");
      }
    } else if (actor.kind === "agent") {
      if (!this.agentAccess.agentVisible(actor.principal, agent.id)) {
        throw new CommandError("forbidden", "Target Agent is outside current scope");
      }
    } else if (actor.kind === "companion") {
      if (!this.agentAccess.companionAgentVisible(actor.principal, agent.id)) {
        throw new CommandError("forbidden", "Target Agent is outside current Companion scope");
      }
    }

    const rawQuery = (params.q ?? "").trim();
    const scope: ConversationSearchScope = params.scope ?? "all";
    const limit = Math.min(500, Math.max(1, Math.trunc(params.limit ?? 200)));

    if (!rawQuery) {
      return {
        agentId,
        query: params.q ?? "",
        totalItems: 0,
        totalOccurrences: 0,
        hits: [],
        truncated: false,
      };
    }

    const ast = parseHistoryQuery(rawQuery, this.now());
    const terms = ast.terms.length > 0 ? ast.terms : [rawQuery];

    const turns = this.repo.turns(agentId);
    const turnById = new Map<string, Turn>(turns.map((t) => [t.id, t]));
    const items = this.getRuntimeItems ? this.getRuntimeItems(agentId) : this.repo.items(agentId);

    const orderedItems = items
      .filter((it) => turnById.has(it.turnId))
      .sort((a, b) => {
        const ta = turnById.get(a.turnId)?.index ?? 0;
        const tb = turnById.get(b.turnId)?.index ?? 0;
        return ta - tb || a.order - b.order;
      });

    const matchesScope = (item: Item): boolean => {
      switch (scope) {
        case "all":
          return true;
        case "messages":
          return (
            item.kind === "user_message" ||
            item.kind === "agent_message" ||
            item.kind === "note" ||
            item.kind === "agent_report" ||
            item.kind === "question" ||
            item.kind === "cross_question" ||
            item.kind === "plan" ||
            item.kind === "follow_up"
          );
        case "tools":
          return (
            item.kind === "tool_call" ||
            item.kind === "worktree_op" ||
            item.kind === "computer_activity" ||
            item.kind === "delegation" ||
            item.kind === "subagent"
          );
        case "errors":
          return (
            item.kind === "error" ||
            (item.kind === "tool_call" && (item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0)))
          );
        case "reasoning":
          return item.kind === "reasoning";
      }
    };

    const hits: ConversationSearchHit[] = [];
    let totalItems = 0;
    let totalOccurrences = 0;
    let truncated = false;
    const lowerRawQuery = rawQuery.toLowerCase();
    const lowerTerms = terms.map((t) => t.toLowerCase());
    const mayMatchSanitizedPlaceholder =
      SANITIZED_PLACEHOLDERS_LOWER.includes(lowerRawQuery) ||
      lowerTerms.some((t) => SANITIZED_PLACEHOLDERS_LOWER.includes(t));

    for (const item of orderedItems) {
      if (!matchesScope(item)) continue;
      if (!mayMatchSanitizedPlaceholder && !rawItemCouldMatch(item, lowerRawQuery, lowerTerms)) {
        continue;
      }
      // Extract clean sanitized text using the shared extractor (also handles live streaming items!).
      let extracted = extractItemSearchDoc(item);
      if (extracted.action === "skip") {
        // Live streaming text/reasoning/running tool in current conversation should still be findable in ⌘F!
        if (item.kind === "agent_message" && item.text.trim()) {
          extracted = {
            action: "upsert",
            fieldHint: "assistant",
            title: "",
            meta: "",
            content: sanitizeHistoryText(item.text),
            aux: "",
          };
        } else if (item.kind === "reasoning" && item.text.trim()) {
          extracted = {
            action: "upsert",
            fieldHint: "reasoning",
            title: "",
            meta: "",
            content: "",
            aux: sanitizeHistoryText(item.text),
          };
        } else if (item.kind === "tool_call") {
          extracted = {
            action: "upsert",
            fieldHint: "tool",
            title: sanitizeHistoryText(item.title),
            meta: sanitizeHistoryText(item.locations.map((l) => l.path).join(" ")),
            content: "",
            aux: sanitizeHistoryText(item.output),
          };
        } else {
          continue;
        }
      }
      if (extracted.action !== "upsert") continue;

      const combined = [extracted.title, extracted.content, extracted.meta, extracted.aux]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join("\n");
      if (!combined) continue;

      const combinedLower = combined.toLowerCase();
      const verbatimMatch = combinedLower.includes(lowerRawQuery);
      const multiMatch = !verbatimMatch && lowerTerms.length > 1 && lowerTerms.every((t) => combinedLower.includes(t));
      if (!verbatimMatch && !multiMatch) continue;
      if (ast.excludeTerms.length > 0 && includesAnyCaseInsensitive(combined, ast.excludeTerms)) continue;

      const activeNeedles = verbatimMatch ? [rawQuery] : terms;
      const turn = turnById.get(item.turnId);
      if (!turn) continue;

      // Pick best column for snippet & count occurrences across all columns of this item
      const cols = [extracted.content, extracted.title, extracted.meta, extracted.aux].filter((s): s is string =>
        Boolean(s && s.trim()),
      );
      const bestCol =
        cols.length <= 1
          ? combined
          : (cols.find((c) => includesAllCaseInsensitive(c, activeNeedles)) ??
            cols.find((c) => includesAnyCaseInsensitive(c, activeNeedles)) ??
            combined);

      const snippetRes = extractSnippetWithHighlights(bestCol, activeNeedles, 220);
      const fullMatchCount =
        cols.length <= 1
          ? snippetRes.totalMatches
          : computeHighlightRanges(combined.replace(/\s+/g, " ").trim(), activeNeedles, 100).length;
      const matchCountInItem = Math.max(1, fullMatchCount, snippetRes.totalMatches);

      totalItems += 1;
      totalOccurrences += matchCountInItem;

      if (hits.length < limit) {
        hits.push({
          turnId: item.turnId,
          turnIndex: Math.max(1, turn.index),
          itemId: item.id,
          kind: item.kind,
          field: extracted.fieldHint ?? "note",
          matchCountInItem,
          snippet: snippetRes.text,
          highlights: snippetRes.highlights,
          timestamp: item.createdAt,
        });
      } else {
        truncated = true;
      }
    }

    return {
      agentId,
      query: params.q ?? "",
      totalItems,
      totalOccurrences,
      hits,
      truncated,
    };
  }

  /** Exports a Ramulus conversation (`ramulus:<id>` or bare `<id>`) as redacted Markdown/JSON. */
  async exportSession(key: string, opts: ExportConversationOptions, actor: HistoryActor): Promise<HistoryExportResult> {
    this.assertCanReadHistory(actor);
    const parsed = parseRamulusSessionKey(key, this.hostId);
    if (!parsed) throw new CommandError("invalid", "Invalid Ramulus history session key");

    const agent = this.repo.agent(parsed.agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");
    if (actor.kind === "device") {
      const visible = this.deviceVisibleWorkspaceIds(actor.grant, this.repo.workspaces());
      if (!visible.has(agent.workspaceId)) {
        throw new CommandError("forbidden", "Target session is outside device grant scope");
      }
    } else if (actor.kind === "agent") {
      if (!this.agentAccess.agentVisible(actor.principal, agent.id)) {
        throw new CommandError("forbidden", "Target session is outside current Agent scope");
      }
    } else if (actor.kind === "companion") {
      if (!this.agentAccess.companionAgentVisible(actor.principal, agent.id)) {
        throw new CommandError("forbidden", "Target session is outside current Companion scope");
      }
    }

    const { byKey } = this.loadAuthorizedSessions(actor, {
      page: {
        agentIds: [agent.id],
        workspaces: this.repo.workspaces(),
        projects: this.repo.projects(),
      },
    });
    const summary = byKey.get(`ramulus:${agent.id}`);
    if (!summary) throw new CommandError("not_found", "Agent not found");

    const turns = this.repo.turns(agent.id);
    const items = this.getRuntimeItems ? this.getRuntimeItems(agent.id) : this.repo.items(agent.id);
    return exportRamulusSession({
      session: summary,
      turns,
      items,
      options: opts,
    });
  }

  dispose(): void {
    this.indexer.dispose();
  }
}
