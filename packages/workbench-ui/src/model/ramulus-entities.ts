// Store-backed live index & zero-false-positive resolver for Ramulus entity IDs,
// Native Session IDs, `ramulus://` URIs, `artifact:` links, and inline mentions.
// Shares a WeakMap-memoized index per HostState via `useOptionalHostTree` so streaming
// text deltas never rebuild the index or trigger extra renders.
import type { HostState } from "@ramulus/client";
import {
  type Agent,
  type AgentReport,
  type Assignment,
  type BrowserSession,
  type CompanionMatter,
  type CompanionSummary,
  type ComputerSession,
  type CrossAgentQuestion,
  classifyPrefixedEntityId,
  ENTITY_ID_PREFIXES,
  extractHostIdFromScopeKey,
  formatNativeSessionUri,
  formatRamulusSessionUri,
  formatRamulusUri,
  type HistorySessionSummary,
  KNOWN_EXECUTOR_IDS,
  type Project,
  parseRamulusUri,
  parseSessionIdentifier,
  type RamulusEntityKind,
  type RamulusUriTarget,
  type Schedule,
  type Spec,
  shortenIdentifier,
  splitHostScope,
  type TerminalInfo,
  unscopeIdentifier,
  type WorkRun,
  type Workspace,
  type WorktreeOperation,
} from "@ramulus/core";
import { resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { use, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { agentLogo } from "../assets.ts";
import { useHistoryUi } from "../destinations/history/store.ts";
import { HostContext } from "../host.tsx";
import { TabVisibilityContext, useTabHidden } from "../shell/context.ts";
import type { InlineTokenIconKind } from "../workbench/inline-token-icons.tsx";
import { fileLocationSuffix } from "./file-reference.ts";
import {
  indexNativeSessions,
  lookupNativeSession,
  type NativeSessionIndex,
  nativeSessionKey,
} from "./native-sessions.ts";

export type EntityStatusTone = "run" | "ok" | "att" | "err" | "muted";

export interface CoordinationIndexEntry {
  coordinationId: string;
  title: string;
  count: number;
  running: number;
}

export interface RamulusEntityIndex {
  /** Compact structural fingerprint for invalidating LRU Markdown HTML caches when titles/states change. */
  tag: string;
  knownExecutors: ReadonlySet<string>;
  executorNames: ReadonlyMap<string, string>;
  agents: ReadonlyMap<string, Agent>;
  workspaces: ReadonlyMap<string, Workspace>;
  projects: ReadonlyMap<string, Project>;
  assignments: ReadonlyMap<string, Assignment>;
  coordinations: ReadonlyMap<string, CoordinationIndexEntry>;
  reports: ReadonlyMap<string, AgentReport>;
  crossQuestions: ReadonlyMap<string, CrossAgentQuestion>;
  worktreeOps: ReadonlyMap<string, WorktreeOperation>;
  specs: ReadonlyMap<string, Spec>;
  schedules: ReadonlyMap<string, Schedule>;
  runs: ReadonlyMap<string, WorkRun>;
  companions: ReadonlyMap<string, CompanionSummary>;
  companionMatters: ReadonlyMap<string, CompanionMatter>;
  computerSessions: ReadonlyMap<string, ComputerSession>;
  terminals: ReadonlyMap<string, TerminalInfo>;
  browserSessions: ReadonlyMap<string, BrowserSession>;
  nativeSessions: NativeSessionIndex;
}

export interface ResolvedRamulusEntity {
  kind: RamulusEntityKind;
  icon: InlineTokenIconKind;
  label: string;
  badge?: string | undefined;
  tooltip: string;
  uri: string;
  rawId: string;
  statusTone?: EntityStatusTone | undefined;
  executor?: string | undefined;
  found: boolean;
  target: RamulusUriTarget;
  isPriorNativeSession?: boolean | undefined;
  isNativeOnly?: boolean | undefined;
}

const EMPTY_SET: ReadonlySet<string> = KNOWN_EXECUTOR_IDS;
const EMPTY_MAP = new Map<string, never>();

export const EMPTY_ENTITY_INDEX: RamulusEntityIndex = {
  tag: "e0",
  knownExecutors: EMPTY_SET,
  executorNames: EMPTY_MAP,
  agents: EMPTY_MAP,
  workspaces: EMPTY_MAP,
  projects: EMPTY_MAP,
  assignments: EMPTY_MAP,
  coordinations: EMPTY_MAP,
  reports: EMPTY_MAP,
  crossQuestions: EMPTY_MAP,
  worktreeOps: EMPTY_MAP,
  specs: EMPTY_MAP,
  schedules: EMPTY_MAP,
  runs: EMPTY_MAP,
  companions: EMPTY_MAP,
  companionMatters: EMPTY_MAP,
  computerSessions: EMPTY_MAP,
  terminals: EMPTY_MAP,
  browserSessions: EMPTY_MAP,
  nativeSessions: EMPTY_MAP,
};

function setWithUnscoped<T>(map: Map<string, T>, id: string | null | undefined, value: T): void {
  if (!id) return;
  if (!map.has(id)) map.set(id, value);
  const raw = unscopeIdentifier(id);
  if (raw && raw !== id && !map.has(raw)) map.set(raw, value);
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function agentTone(agent: Pick<Agent, "state" | "attention" | "archived">): EntityStatusTone {
  if (agent.archived) return "muted";
  if (agent.attention === "failure" || agent.state === "failed") return "err";
  if (agent.attention === "approval" || agent.attention === "question" || agent.state === "waiting") return "att";
  if (agent.state === "running" || agent.state === "pending") return "run";
  if (agent.state === "done" || agent.state === "idle") return "ok";
  return "muted";
}

function assignmentTone(status: Assignment["status"]): EntityStatusTone {
  if (status === "completed") return "ok";
  if (status === "running" || status === "queued") return "run";
  if (status === "failed") return "err";
  if (status === "blocked" || status === "pending_gate" || status === "partial" || status === "unknown") return "att";
  return "muted";
}

function reportTone(status: AgentReport["status"]): EntityStatusTone {
  if (status === "done") return "ok";
  if (status === "failed") return "err";
  return "att";
}

function computerTone(status: ComputerSession["state"]): EntityStatusTone {
  if (status === "agent_acting" || status === "observing") return "run";
  if (status === "handoff_waiting" || status === "human_control") return "att";
  if (status === "stopped") return "err";
  return "muted";
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const KNOWN_EXEC_PATTERN = [...KNOWN_EXECUTOR_IDS]
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join("|");
const DASH_ENTITY_PREFIXES = ENTITY_ID_PREFIXES.filter((p) => p.endsWith("-"))
  .map((p) => escapeRegexLiteral(p.slice(0, -1)))
  .join("|");
const UNDERSCORE_ENTITY_PREFIXES = ENTITY_ID_PREFIXES.filter((p) => p.endsWith("_"))
  .map((p) => escapeRegexLiteral(p.slice(0, -1)))
  .join("|");

const CJK_STOP_PUNCT = "。，；：！？）】》」』、";

const URI_TAIL = `(?:&amp;|[^&\\s<>\\)\\]"'\`,;${CJK_STOP_PUNCT}]|&(?!amp;))+`;
export const DRAFT_URI_RE = new RegExp(
  `(?:^|\\s)(\\[(?:\\\\.|[^\\]\\\\\\n])+\\]\\(ramulus://[^\\s)]+\\)|ramulus://${URI_TAIL})`,
  "gi",
);

const PROSE_TOKEN_RE = new RegExp(
  [
    `ramulus:\\/\\/${URI_TAIL}`,
    `artifact:${URI_TAIL}`,
    "(?:native|ramulus):[A-Za-z0-9._~:%\\/-]+",
    `(?:custom:[A-Za-z0-9._-]+|(?:${KNOWN_EXEC_PATTERN})):[A-Za-z0-9._:\\/-]+`,
    `@?(?:${DASH_ENTITY_PREFIXES})-[A-Za-z0-9._-]+`,
    `@?(?:${UNDERSCORE_ENTITY_PREFIXES})_[A-Za-z0-9._-]+`,
    "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
    "(?:thread|thr|ses|pi-rpc)[_-][A-Za-z0-9._-]{3,80}",
  ].join("|"),
  "gi",
);

// Scan each possible Host prefix as one run. An optional suffix lets us
// skip a long word without trying to match it again from every character.
export function* proseTokenMatches(text: string): Generator<RegExpExecArray> {
  if (!text.includes("~")) {
    yield* text.matchAll(PROSE_TOKEN_RE);
    return;
  }
  const plain = new RegExp(PROSE_TOKEN_RE);
  const scopes = /@?[A-Za-z0-9_%-]+(~[A-Za-z0-9._%-]+)?/g;
  function nextScope() {
    let match = scopes.exec(text);
    while (match && !match[1]) match = scopes.exec(text);
    return match;
  }

  // Prefer a scoped ID over a bare ID at the same position. A URI may
  // itself contain a scope, so resume overlapping scans at the token end.
  let token = plain.exec(text);
  let scoped = nextScope();
  while (token || scoped) {
    const match = scoped && (!token || scoped.index <= token.index) ? scoped : token;
    if (!match) break;
    yield match;
    const end = match.index + match[0].length;
    if (token && token.index < end) {
      plain.lastIndex = end;
      token = plain.exec(text);
    }
    if (scoped && scoped.index < end) {
      scopes.lastIndex = end;
      scoped = nextScope();
    }
  }
}

const INLINE_BACKTICK_TOKEN_RE = /`[ \t]*([^`\r\n\t\s]{3,320})[ \t]*`/g;
const INLINE_HTML_CODE_TOKEN_RE = /<code>[ \t]*([^<\r\n\t\s]{3,320})[ \t]*<\/code>/gi;
const EMPTY_CANDIDATES: readonly string[] = Object.freeze([]);

/** Keep sentence punctuation outside the link in both discovery and rendering. */
export function trimEntityPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && /[.,;:!?)\]'"。，；：！？）】》」』、]/.test(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

function decodeSimpleEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => {
    switch (match) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return '"';
      default:
        return "'";
    }
  });
}

/**
 * Extracts all candidate Ramulus URIs, entity IDs, session keys, and inline code tokens from raw Markdown/HTML.
 * Returns a stable empty array when the text contains zero entity/URI candidates so callers can skip store subscriptions.
 */
export function extractRamulusEntityCandidates(raw: string | null | undefined): readonly string[] {
  if (!raw || raw.length < 3) return EMPTY_CANDIDATES;
  if (
    !raw.includes("-") &&
    !raw.includes(":") &&
    !raw.includes("_") &&
    !raw.includes("~") &&
    !raw.includes("`") &&
    !raw.includes("<code") &&
    !raw.includes("<CODE")
  ) {
    return EMPTY_CANDIDATES;
  }

  const seen = new Set<string>();
  const add = (value: string) => {
    const cleaned = trimEntityPunctuation(decodeSimpleEntities(value).trim());
    if (cleaned.length >= 3 && cleaned.length <= 320 && !/[\r\n\t\s]/.test(cleaned)) {
      seen.add(cleaned);
    }
  };

  for (const match of proseTokenMatches(raw)) add(match[0]);
  if (raw.includes("`")) {
    INLINE_BACKTICK_TOKEN_RE.lastIndex = 0;
    for (let m = INLINE_BACKTICK_TOKEN_RE.exec(raw); m !== null; m = INLINE_BACKTICK_TOKEN_RE.exec(raw)) {
      if (m[1]) add(m[1]);
    }
  }
  if (raw.includes("<code") || raw.includes("<CODE")) {
    INLINE_HTML_CODE_TOKEN_RE.lastIndex = 0;
    for (let m = INLINE_HTML_CODE_TOKEN_RE.exec(raw); m !== null; m = INLINE_HTML_CODE_TOKEN_RE.exec(raw)) {
      if (m[1]) add(m[1]);
    }
  }

  return seen.size === 0 ? EMPTY_CANDIDATES : [...seen];
}

/**
 * Computes a compact signature covering ONLY the entities actually resolved for `candidates`.
 * Unrelated agents, terminals, browsers, or runs changing state leave this signature unchanged.
 */
export function computeScopedEntitySignature(candidates: readonly string[], index: RamulusEntityIndex): string {
  if (candidates.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i] as string;
    const uriTarget = parseRamulusUri(raw);
    const resolved = uriTarget ? resolveRamulusUriTarget(uriTarget, index) : resolveInlineRamulusIdentifier(raw, index);
    if (!resolved) continue;
    parts.push(
      `${raw}\x1f${resolved.kind}\x1f${resolved.label}\x1f${resolved.badge ?? ""}\x1f${resolved.tooltip}\x1f${resolved.uri}\x1f${resolved.statusTone ?? ""}\x1f${resolved.executor ?? ""}\x1f${resolved.found ? 1 : 0}${resolved.isPriorNativeSession ? 1 : 0}${resolved.isNativeOnly ? 1 : 0}`,
    );
  }
  if (parts.length === 0) return "";
  return `s${fnv1a(parts.join("\x1e"))}:${parts.length}`;
}

function computeEntityIndexTag(
  state: Partial<HostState> | null | undefined,
  extraHistorySessions?: readonly HistorySessionSummary[] | null,
): string {
  const sigParts: string[] = [];
  for (const ex of state?.executors ?? []) {
    sigParts.push(`ex:${ex.id}:${ex.name}`);
  }
  let agentCount = 0;
  let nativeKeyCount = 0;
  for (const agent of state?.agents ?? []) {
    agentCount++;
    sigParts.push(
      `a:${agent.id}:${agent.title}:${agent.workspaceId}:${agent.executor}:${agent.state}:${agent.attention ?? ""}:${agent.archived ? 1 : 0}:${agent.coordinationId ?? ""}:${agent.parentId ?? ""}:${agent.nativeRef?.executor ?? ""}:${agent.nativeRef?.nativeId ?? ""}:${agent.nativeSubagent?.nativeId ?? ""}:${agent.nativeSessions?.length ?? 0}`,
    );
    if (agent.nativeRef?.nativeId) nativeKeyCount++;
    if (agent.nativeSubagent?.nativeId) nativeKeyCount++;
    for (const ref of agent.nativeSessions ?? []) {
      nativeKeyCount++;
      sigParts.push(nativeSessionKey(ref));
    }
  }
  let wsCount = 0;
  for (const ws of state?.workspaces ?? []) {
    wsCount++;
    sigParts.push(`w:${ws.id}:${ws.hostId}:${ws.name}:${ws.branch ?? ""}:${ws.path}`);
  }
  for (const p of state?.projects ?? []) {
    sigParts.push(`p:${p.id}:${p.name}`);
  }
  for (const asgn of state?.assignments ?? []) {
    sigParts.push(`asgn:${asgn.id}:${asgn.title}:${asgn.status}:${asgn.profile ?? ""}:${asgn.executor}`);
  }
  for (const rep of state?.reports ?? []) {
    sigParts.push(`rep:${rep.id}:${rep.status}:${rep.summary.slice(0, 64)}`);
  }
  for (const xq of state?.crossQuestions ?? []) {
    sigParts.push(`xq:${xq.id}:${xq.status}:${xq.question.slice(0, 64)}`);
  }
  for (const op of state?.worktreeOps ?? []) {
    sigParts.push(`wto:${op.id}:${op.kind}:${op.branch ?? ""}:${op.status}`);
  }
  for (const sp of state?.specs ?? []) {
    sigParts.push(`sp:${sp.id}:${sp.slug}:${sp.title}:${sp.status}`);
  }
  for (const s of state?.schedules ?? []) {
    sigParts.push(`s:${s.id}:${s.title}:${s.enabled ? 1 : 0}`);
  }
  for (const r of state?.runs ?? []) {
    sigParts.push(`r:${r.id}:${r.scheduleId}:${r.status}`);
  }
  for (const companion of state?.allCompanions ?? state?.companions ?? []) {
    const cfg =
      state?.companionConfigs?.[companion.companionId] ??
      state?.companionConfigs?.[unscopeIdentifier(companion.companionId)];
    sigParts.push(
      `companion:${companion.companionId}:${companion.hostId}:${companion.name}:${companion.slug ?? ""}:${cfg?.nativeRef?.executor ?? ""}:${cfg?.nativeRef?.nativeId ?? ""}`,
    );
  }
  for (const list of Object.values(state?.companionMatters ?? {})) {
    for (const m of list ?? []) {
      sigParts.push(`mat:${m.matterId}:${m.slug ?? ""}:${m.title}:${m.status}`);
    }
  }
  for (const cs of state?.computerSessions ?? []) {
    sigParts.push(`cs:${cs.id}:${cs.state}:${cs.customTitle ?? cs.target.label ?? cs.target.appName ?? ""}`);
  }
  for (const tm of state?.terminals ?? []) {
    sigParts.push(
      `tm:${tm.id}:${tm.running ? 1 : 0}:${tm.exitCode ?? ""}:${tm.customTitle ?? tm.oscTitle ?? tm.title}`,
    );
  }
  for (const br of state?.browserSessions ?? []) {
    sigParts.push(`br:${br.id}:${br.state}:${br.customTitle ?? br.title}:${br.url ?? ""}`);
  }
  let histCount = 0;
  for (const hs of extraHistorySessions ?? []) {
    if (hs.nativeRef?.nativeId) {
      histCount++;
      sigParts.push(`hn:${hs.hostId}:${hs.key}:${hs.nativeRef.executor}:${hs.nativeRef.nativeId}:${hs.title}`);
    }
  }
  return `e${fnv1a(sigParts.join("|"))}:${agentCount}:${wsCount}:${nativeKeyCount}:${histCount}`;
}

/** Builds an immutable `RamulusEntityIndex` from a `HostState` snapshot and optional cached History sessions. */
export function buildRamulusEntityIndex(
  state: Partial<HostState> | null | undefined,
  extraHistorySessions?: readonly HistorySessionSummary[] | null,
  precomputedTag?: string,
): RamulusEntityIndex {
  if (!state && (!extraHistorySessions || extraHistorySessions.length === 0)) {
    return EMPTY_ENTITY_INDEX;
  }

  const knownExecutors = new Set<string>(KNOWN_EXECUTOR_IDS);
  const executorNames = new Map<string, string>();
  for (const ex of state?.executors ?? []) {
    const unscoped = unscopeIdentifier(ex.id);
    knownExecutors.add(ex.id);
    knownExecutors.add(ex.id.toLowerCase());
    knownExecutors.add(unscoped);
    knownExecutors.add(unscoped.toLowerCase());
    executorNames.set(ex.id, ex.name);
    executorNames.set(ex.id.toLowerCase(), ex.name);
    if (!executorNames.has(unscoped)) executorNames.set(unscoped, ex.name);
    if (!executorNames.has(unscoped.toLowerCase())) executorNames.set(unscoped.toLowerCase(), ex.name);
  }

  const agents = new Map<string, Agent>();
  const coordMap = new Map<string, CoordinationIndexEntry>();

  for (const agent of state?.agents ?? []) {
    setWithUnscoped(agents, agent.id, agent);
    if (agent.coordinationId) {
      const cid = unscopeIdentifier(agent.coordinationId);
      const cur = coordMap.get(cid);
      const runningDelta = agent.state === "running" && !agent.archived ? 1 : 0;
      if (!cur) {
        coordMap.set(cid, {
          coordinationId: agent.coordinationId,
          title: agent.title,
          count: 1,
          running: runningDelta,
        });
      } else {
        cur.count += 1;
        cur.running += runningDelta;
        if (!agent.parentId) cur.title = agent.title;
      }
    }
  }

  const workspaces = new Map<string, Workspace>();
  for (const ws of state?.workspaces ?? []) {
    setWithUnscoped(workspaces, ws.id, ws);
  }

  const projects = new Map<string, Project>();
  for (const p of state?.projects ?? []) {
    setWithUnscoped(projects, p.id, p);
  }

  const assignments = new Map<string, Assignment>();
  for (const asgn of state?.assignments ?? []) {
    setWithUnscoped(assignments, asgn.id, asgn);
    if (asgn.coordinationId) {
      const cid = unscopeIdentifier(asgn.coordinationId);
      const cur = coordMap.get(cid);
      if (!cur) {
        coordMap.set(cid, {
          coordinationId: asgn.coordinationId,
          title: asgn.title,
          count: 1,
          running: asgn.status === "running" ? 1 : 0,
        });
      }
    }
  }

  const coordinations = new Map<string, CoordinationIndexEntry>();
  for (const entry of coordMap.values()) {
    setWithUnscoped(coordinations, entry.coordinationId, entry);
  }

  const reports = new Map<string, AgentReport>();
  for (const rep of state?.reports ?? []) {
    setWithUnscoped(reports, rep.id, rep);
  }

  const crossQuestions = new Map<string, CrossAgentQuestion>();
  for (const xq of state?.crossQuestions ?? []) {
    setWithUnscoped(crossQuestions, xq.id, xq);
  }

  const worktreeOps = new Map<string, WorktreeOperation>();
  for (const op of state?.worktreeOps ?? []) {
    setWithUnscoped(worktreeOps, op.id, op);
  }

  const specs = new Map<string, Spec>();
  for (const sp of state?.specs ?? []) {
    setWithUnscoped(specs, sp.id, sp);
    if (sp.slug) specs.set(sp.slug, sp);
  }

  const schedules = new Map<string, Schedule>();
  for (const s of state?.schedules ?? []) {
    setWithUnscoped(schedules, s.id, s);
  }

  const runs = new Map<string, WorkRun>();
  for (const r of state?.runs ?? []) {
    setWithUnscoped(runs, r.id, r);
  }

  const companions = new Map<string, CompanionSummary>();
  const allCompanions = state?.allCompanions ?? state?.companions ?? [];
  for (const companion of allCompanions) {
    setWithUnscoped(companions, companion.companionId, companion);
    if (companion.slug && !companions.has(companion.slug)) companions.set(companion.slug, companion);
  }

  const companionMatters = new Map<string, CompanionMatter>();
  for (const list of Object.values(state?.companionMatters ?? {})) {
    for (const m of list ?? []) {
      setWithUnscoped(companionMatters, m.matterId, m);
      if (m.slug && !companionMatters.has(m.slug)) companionMatters.set(m.slug, m);
    }
  }

  const computerSessions = new Map<string, ComputerSession>();
  for (const cs of state?.computerSessions ?? []) {
    setWithUnscoped(computerSessions, cs.id, cs);
  }

  const terminals = new Map<string, TerminalInfo>();
  for (const tm of state?.terminals ?? []) {
    setWithUnscoped(terminals, tm.id, tm);
  }

  const browserSessions = new Map<string, BrowserSession>();
  for (const br of state?.browserSessions ?? []) {
    setWithUnscoped(browserSessions, br.id, br);
  }

  const tag = precomputedTag ?? computeEntityIndexTag(state, extraHistorySessions);

  return {
    tag,
    knownExecutors,
    executorNames,
    agents,
    workspaces,
    projects,
    assignments,
    coordinations,
    reports,
    crossQuestions,
    worktreeOps,
    specs,
    schedules,
    runs,
    companions,
    companionMatters,
    computerSessions,
    terminals,
    browserSessions,
    nativeSessions: indexNativeSessions(state, extraHistorySessions),
  };
}

// Two-level WeakMap cache + slice/tag stability cache so non-entity HostState updates
// (changesByWorkspace, notifications, agent usage/updatedAt/unread, hostSources, etc.)
// return the EXACT same `RamulusEntityIndex` reference with zero Map allocations and zero re-renders.
const stateIndexCache = new WeakMap<HostState, WeakMap<Record<string, HistorySessionSummary>, RamulusEntityIndex>>();
const EMPTY_KNOWN_SESSIONS: Record<string, HistorySessionSummary> = {};

interface LastIndexSnapshot {
  executors: HostState["executors"];
  agents: HostState["agents"];
  workspaces: HostState["workspaces"];
  projects: HostState["projects"];
  assignments: HostState["assignments"];
  reports: HostState["reports"];
  crossQuestions: HostState["crossQuestions"];
  worktreeOps: HostState["worktreeOps"];
  specs: HostState["specs"];
  schedules: HostState["schedules"];
  runs: HostState["runs"];
  allCompanions: HostState["allCompanions"];
  companions: HostState["companions"];
  companionConfigs: HostState["companionConfigs"];
  companionMatters: HostState["companionMatters"];
  computerSessions: HostState["computerSessions"];
  terminals: HostState["terminals"];
  browserSessions: HostState["browserSessions"];
  knownSessions: Record<string, HistorySessionSummary>;
  index: RamulusEntityIndex;
}

let lastIndexSnapshot: LastIndexSnapshot | null = null;

function entitySlicesMatch(
  prev: LastIndexSnapshot,
  state: HostState,
  knownSessions: Record<string, HistorySessionSummary>,
): boolean {
  return (
    prev.knownSessions === knownSessions &&
    prev.executors === state.executors &&
    prev.agents === state.agents &&
    prev.workspaces === state.workspaces &&
    prev.projects === state.projects &&
    prev.assignments === state.assignments &&
    prev.reports === state.reports &&
    prev.crossQuestions === state.crossQuestions &&
    prev.worktreeOps === state.worktreeOps &&
    prev.specs === state.specs &&
    prev.schedules === state.schedules &&
    prev.runs === state.runs &&
    prev.allCompanions === state.allCompanions &&
    prev.companions === state.companions &&
    prev.companionConfigs === state.companionConfigs &&
    prev.companionMatters === state.companionMatters &&
    prev.computerSessions === state.computerSessions &&
    prev.terminals === state.terminals &&
    prev.browserSessions === state.browserSessions
  );
}

function rememberLastSnapshot(
  state: HostState,
  knownSessions: Record<string, HistorySessionSummary>,
  index: RamulusEntityIndex,
): void {
  lastIndexSnapshot = {
    executors: state.executors,
    agents: state.agents,
    workspaces: state.workspaces,
    projects: state.projects,
    assignments: state.assignments,
    reports: state.reports,
    crossQuestions: state.crossQuestions,
    worktreeOps: state.worktreeOps,
    specs: state.specs,
    schedules: state.schedules,
    runs: state.runs,
    allCompanions: state.allCompanions,
    companions: state.companions,
    companionConfigs: state.companionConfigs,
    companionMatters: state.companionMatters,
    computerSessions: state.computerSessions,
    terminals: state.terminals,
    browserSessions: state.browserSessions,
    knownSessions,
    index,
  };
}

let lastNullHostKnown: Record<string, HistorySessionSummary> | null = null;
let lastNullHostIndex: RamulusEntityIndex = EMPTY_ENTITY_INDEX;

function getCachedIndexForHostState(
  state: HostState | null,
  knownSessions: Record<string, HistorySessionSummary>,
): RamulusEntityIndex {
  if (!state) {
    if (knownSessions === EMPTY_KNOWN_SESSIONS || Object.keys(knownSessions).length === 0) {
      return EMPTY_ENTITY_INDEX;
    }
    if (lastNullHostKnown === knownSessions) return lastNullHostIndex;
    const extra = Object.values(knownSessions);
    const nextTag = computeEntityIndexTag(null, extra);
    if (lastNullHostIndex.tag === nextTag) {
      lastNullHostKnown = knownSessions;
      return lastNullHostIndex;
    }
    const built = buildRamulusEntityIndex(null, extra, nextTag);
    lastNullHostKnown = knownSessions;
    lastNullHostIndex = built;
    return built;
  }

  let byHist = stateIndexCache.get(state);
  if (byHist) {
    const hit = byHist.get(knownSessions);
    if (hit) return hit;
  } else {
    byHist = new WeakMap();
    stateIndexCache.set(state, byHist);
  }

  // O(1) fast path: non-entity HostState fields changed (changesByWorkspace, notifications, hostSources, etc.)
  if (lastIndexSnapshot && entitySlicesMatch(lastIndexSnapshot, state, knownSessions)) {
    byHist.set(knownSessions, lastIndexSnapshot.index);
    return lastIndexSnapshot.index;
  }

  const extra = Object.values(knownSessions);
  const extraArg = extra.length > 0 ? extra : undefined;
  // O(N) lightweight fingerprint check BEFORE allocating 20 Maps: volatile fields like agent.usage / updatedAt / unread
  // keep the exact same tag and reuse the previous RamulusEntityIndex object reference.
  const nextTag = computeEntityIndexTag(state, extraArg);
  if (lastIndexSnapshot && lastIndexSnapshot.index.tag === nextTag) {
    const reused = lastIndexSnapshot.index;
    byHist.set(knownSessions, reused);
    rememberLastSnapshot(state, knownSessions, reused);
    return reused;
  }

  const built = buildRamulusEntityIndex(state, extraArg, nextTag);
  byHist.set(knownSessions, built);
  rememberLastSnapshot(state, knownSessions, built);
  return built;
}

export function entityIndexForState(state: HostState) {
  return getCachedIndexForHostState(state, useHistoryUi.getState().knownSessions);
}

export function nativeSessionsForNavigation(state: HostState): NativeSessionIndex {
  return entityIndexForState(state).nativeSessions;
}

const noopUnsub = () => {};

/**
 * Granularly subscribes to the structural `HostStore` tree and History's cached session summaries,
 * returning a referentially stable `RamulusEntityIndex` that ignores unrelated runtime updates
 * (`changesByWorkspace`, `turn.usage.updated`, `notifications`, etc.) and pauses while hidden.
 */
export function useOptionalRamulusEntityIndex(): RamulusEntityIndex {
  const store = useContext(HostContext);
  const hidden = useTabHidden();
  const frozenRef = useRef<RamulusEntityIndex | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (hidden) return noopUnsub;
      const unsubs: Array<() => void> = [];
      if (
        store &&
        typeof store.getState === "function" &&
        typeof (store.subscribeTree ?? store.subscribe) === "function"
      ) {
        unsubs.push((store.subscribeTree ?? store.subscribe)(listener));
      }
      let prevKnown = useHistoryUi.getState().knownSessions;
      unsubs.push(
        useHistoryUi.subscribe((s) => {
          if (s.knownSessions !== prevKnown) {
            prevKnown = s.knownSessions;
            listener();
          }
        }),
      );
      return () => {
        for (const u of unsubs) u();
      };
    },
    [hidden, store],
  );

  const getSnapshot = useCallback(() => {
    if (hidden && frozenRef.current !== null) return frozenRef.current;
    const hostState = store && typeof store.getState === "function" ? store.getState() : null;
    const knownSessions = useHistoryUi.getState().knownSessions;
    const next = getCachedIndexForHostState(hostState, knownSessions);
    frozenRef.current = next;
    return next;
  }, [hidden, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// No candidate crosses a line break. Retain completed lines and replace
// the unfinished line on every append so partial IDs never accumulate.
export function createEntityCandidateScanner() {
  let source = "";
  let offset = 0;
  let settled: readonly string[] = EMPTY_CANDIDATES;
  let tail: readonly string[] = EMPTY_CANDIDATES;
  let result: readonly string[] = EMPTY_CANDIDATES;
  return (text: string) => {
    if (source === text) return result;
    const previous = settled;
    if (!text.startsWith(source)) {
      offset = 0;
      settled = EMPTY_CANDIDATES;
    }
    source = text;
    const boundary = text.lastIndexOf("\n") + 1;
    if (boundary > offset) {
      const added = extractRamulusEntityCandidates(text.slice(offset, boundary));
      if (added.length) settled = settled.length ? [...new Set([...settled, ...added])] : added;
      offset = boundary;
    }
    const next = extractRamulusEntityCandidates(text.slice(offset));
    if (next.length === 0) {
      result = settled;
    } else if (previous !== settled || next.length !== tail.length || next.some((id, i) => id !== tail[i])) {
      result = settled.length ? [...new Set([...settled, ...next])] : next;
    }
    tail = next;
    return result;
  };
}

/**
 * Scoped entity-index hook for Markdown / Document renderers.
 * - Subscribes to ZERO stores when `explicitEntityIndex` is supplied or the text has zero entity/URI candidates.
 * - Pauses subscriptions when inside a hidden keep-alive tab.
 * - When subscribed, re-renders ONLY if one of the entities actually referenced in `textOrCandidates` changed.
 */
export function useScopedRamulusEntityIndex(
  textOrCandidates: string | readonly string[] | null | undefined,
  explicitEntityIndex?: RamulusEntityIndex | null,
): RamulusEntityIndex {
  const scan = useRef<ReturnType<typeof createEntityCandidateScanner> | null>(null);
  const candidates = useMemo(() => {
    if (explicitEntityIndex !== undefined) {
      scan.current = null;
      return EMPTY_CANDIDATES;
    }
    if (typeof textOrCandidates !== "string") {
      scan.current = null;
      return textOrCandidates ?? EMPTY_CANDIDATES;
    }
    scan.current ??= createEntityCandidateScanner();
    return scan.current(textOrCandidates);
  }, [explicitEntityIndex, textOrCandidates]);
  const active = candidates.length > 0;
  // A plain message has no entity subscriptions to pause. Reading the
  // context unconditionally would still render it on every tab switch.
  const store = active ? use(HostContext) : null;
  const hidden = active && use(TabVisibilityContext);
  const needsDeferredSlice = useMemo(() => {
    if (!active) return false;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i] as string;
      if (/^ramulus:\/\/(?:report|runs?)\//i.test(c)) return true;
      const bare = unscopeIdentifier(c.startsWith("@") ? c.slice(1) : c);
      if (bare.startsWith("rep-") || bare.startsWith("r-")) return true;
    }
    return false;
  }, [active, candidates]);

  useEffect(() => {
    if (!active || hidden || !needsDeferredSlice || !store?.ensureDeferredSnapshot) return;
    void store.ensureDeferredSnapshot().catch(() => {});
  }, [active, hidden, needsDeferredSlice, store]);

  const cacheRef = useRef<{
    store: typeof store;
    candidates: readonly string[];
    // An unresolved code span should not keep a retired Host index alive.
    fullIndex: WeakRef<RamulusEntityIndex>;
    scopedSig: string;
    result: RamulusEntityIndex;
  } | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active || hidden) return noopUnsub;
      const unsubs: Array<() => void> = [];
      if (
        store &&
        typeof store.getState === "function" &&
        typeof (store.subscribeTree ?? store.subscribe) === "function"
      ) {
        unsubs.push((store.subscribeTree ?? store.subscribe)(listener));
      }
      let prevKnown = useHistoryUi.getState().knownSessions;
      unsubs.push(
        useHistoryUi.subscribe((s) => {
          if (s.knownSessions !== prevKnown) {
            prevKnown = s.knownSessions;
            listener();
          }
        }),
      );
      return () => {
        for (const u of unsubs) u();
      };
    },
    [active, hidden, store],
  );

  const getSnapshot = useCallback(() => {
    if (explicitEntityIndex !== undefined || candidates.length === 0) {
      cacheRef.current = null;
      return explicitEntityIndex ?? EMPTY_ENTITY_INDEX;
    }
    const prev = cacheRef.current;
    if (hidden && prev && prev.store === store && prev.candidates === candidates) {
      return prev.result;
    }
    const hostState = store && typeof store.getState === "function" ? store.getState() : null;
    const knownSessions = useHistoryUi.getState().knownSessions;
    const fullIndex = getCachedIndexForHostState(hostState, knownSessions);
    if (prev && prev.store === store && prev.candidates === candidates && prev.fullIndex.deref() === fullIndex) {
      return prev.result;
    }
    const scopedSig = computeScopedEntitySignature(candidates, fullIndex);
    if (!scopedSig) {
      cacheRef.current = {
        store,
        candidates,
        fullIndex: new WeakRef(fullIndex),
        scopedSig: "",
        result: EMPTY_ENTITY_INDEX,
      };
      return EMPTY_ENTITY_INDEX;
    }
    if (prev && prev.store === store && prev.candidates === candidates && prev.scopedSig === scopedSig) {
      prev.fullIndex = new WeakRef(fullIndex);
      return prev.result;
    }
    const result: RamulusEntityIndex = { ...fullIndex, tag: scopedSig };
    cacheRef.current = { store, candidates, fullIndex: new WeakRef(fullIndex), scopedSig, result };
    return result;
  }, [candidates, explicitEntityIndex, hidden, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const DEFAULT_EXECUTOR_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  antigravity: "Antigravity",
  agy: "Antigravity",
  pi: "Pi",
  builtin: "Ramulus",
  ramulus: "Ramulus",
};

function executorDisplayName(index: RamulusEntityIndex, executor: string): string {
  const unscoped = unscopeIdentifier(executor);
  const lower = unscoped.toLowerCase();
  const mapped =
    index.executorNames.get(executor) ??
    index.executorNames.get(executor.toLowerCase()) ??
    index.executorNames.get(unscoped) ??
    index.executorNames.get(lower) ??
    DEFAULT_EXECUTOR_DISPLAY_NAMES[lower];
  if (mapped) return mapped;
  if (unscoped.startsWith("custom:")) return unscoped.slice("custom:".length);
  return unscoped;
}

function pickLabel(explicitLabel: string | undefined, resolvedTitle: string | undefined, fallbackId: string): string {
  const unscopedFallback = unscopeIdentifier(fallbackId);
  const cleanExplicit = explicitLabel?.trim();
  if (
    cleanExplicit &&
    cleanExplicit !== fallbackId &&
    cleanExplicit !== unscopedFallback &&
    !/^ramulus:\/\//i.test(cleanExplicit) &&
    !/^(?:native|ramulus):/i.test(cleanExplicit)
  ) {
    return cleanExplicit;
  }
  if (resolvedTitle?.trim()) return resolvedTitle.trim();
  return shortenIdentifier(unscopedFallback);
}

/** The raw-ID alias is only a fast path. With a Host qualifier it can point to another Host. */
function indexedEntity<T extends { id: string }>(
  index: ReadonlyMap<string, T>,
  id: string,
  hostId?: string,
  owner?: (item: T) => string | undefined,
): T | undefined {
  const rawId = unscopeIdentifier(id);
  const direct = index.get(id) ?? index.get(rawId);
  if (!hostId || !direct) return direct;
  const matches = (item: T) => {
    const scope = splitHostScope(item.id).sourceKey;
    const source = extractHostIdFromScopeKey(scope) ?? owner?.(item);
    return !source || source === hostId;
  };
  if (matches(direct)) return direct;
  for (const item of index.values()) {
    if (unscopeIdentifier(item.id) === rawId && matches(item)) return item;
  }
  return undefined;
}

/** Resolves any typed `RamulusUriTarget` into rich display metadata using the live `HostStore` index. */
export function resolveRamulusUriTarget(
  target: RamulusUriTarget,
  index: RamulusEntityIndex,
  explicitLabel?: string,
): ResolvedRamulusEntity {
  const canonicalUri = formatRamulusUri(target);

  switch (target.kind) {
    case "agent": {
      const agent = indexedEntity(
        index.agents,
        target.agentId,
        target.hostId,
        (a) => index.workspaces.get(a.workspaceId)?.hostId,
      );
      const ws = agent ? index.workspaces.get(agent.workspaceId) : undefined;
      const exec = agent ? executorDisplayName(index, agent.executor) : undefined;
      const label = pickLabel(explicitLabel, agent?.title, target.agentId);
      const rawId = unscopeIdentifier(agent?.id ?? target.agentId);
      const tooltipParts = [
        agent?.title ?? label,
        exec,
        ws?.branch ? `${ws.name} (${ws.branch})` : ws?.name,
        rawId,
      ].filter(Boolean);
      return {
        kind: "agent",
        icon: "agent",
        label,
        ...(exec ? { badge: exec } : {}),
        tooltip: tooltipParts.join(" · "),
        uri: canonicalUri,
        rawId,
        ...(agent ? { statusTone: agentTone(agent), executor: agent.executor } : {}),
        found: Boolean(agent),
        target: agent ? { ...target, agentId: agent.id } : target,
      };
    }

    case "session": {
      const sess = target.session;
      if (sess.kind === "ramulus") {
        const resolvedAgent = resolveRamulusUriTarget(
          { kind: "agent", agentId: sess.agentId, ...(sess.hostId ? { hostId: sess.hostId } : {}) },
          index,
          explicitLabel,
        );
        return {
          ...resolvedAgent,
          kind: resolvedAgent.found ? "agent" : "session",
          icon: resolvedAgent.found ? "agent" : "session",
          uri: resolvedAgent.found ? resolvedAgent.uri : formatRamulusSessionUri(sess.agentId, sess.hostId),
        };
      }

      // Native Session ID: Managed Agent/Companion -> Cached History Native Session -> Calm Fallback
      const managed = lookupNativeSession(index.nativeSessions, sess);
      const execName = executorDisplayName(index, managed?.executor ?? sess.executor);

      if (managed?.kind === "agent") {
        const agent = managed.agent;
        const label = pickLabel(explicitLabel, agent.title, sess.nativeId);
        const badge = managed.isPrior ? `${execName} · prior` : execName;
        const tooltip = [
          agent.title,
          managed.isPrior
            ? `${execName} prior native session (${sess.nativeId})`
            : managed.isSubagent
              ? `${execName} native subagent (${sess.nativeId})`
              : `${execName} native session (${sess.nativeId})`,
          unscopeIdentifier(agent.id),
        ].join(" · ");
        return {
          kind: "agent",
          icon: "agent",
          label,
          badge,
          tooltip,
          uri: formatRamulusUri({
            kind: "agent",
            agentId: agent.id,
            hostId: sess.hostId ?? extractHostIdFromScopeKey(splitHostScope(agent.id).sourceKey),
          }),
          rawId: sess.nativeId,
          statusTone: agentTone(agent),
          executor: sess.executor,
          found: true,
          target: { kind: "agent", agentId: agent.id },
          isPriorNativeSession: managed.isPrior,
        };
      }

      if (managed?.kind === "companion") {
        const companion = managed.companion;
        const label = pickLabel(explicitLabel, companion.name, sess.nativeId);
        return {
          kind: "companion",
          icon: "companion",
          label,
          badge: execName,
          tooltip: `${companion.name} · ${execName} native session (${sess.nativeId})`,
          uri: formatRamulusUri({
            kind: "companion",
            hostId: companion.hostId,
            companionId: unscopeIdentifier(companion.companionId),
          }),
          rawId: sess.nativeId,
          executor: sess.executor,
          found: true,
          target: { kind: "companion", hostId: companion.hostId, companionId: companion.companionId },
        };
      }

      const hist = managed?.kind === "history" ? managed.session : undefined;
      const uri = formatNativeSessionUri(sess.executor, sess.nativeId, sess.hostId);
      const label = pickLabel(explicitLabel, hist?.title ?? sess.nativeId, sess.nativeId);
      return {
        kind: "session",
        icon: "session",
        label,
        badge: execName,
        tooltip: [hist?.title, `${execName} native session`, sess.nativeId, sess.hostId].filter(Boolean).join(" · "),
        uri,
        rawId: sess.nativeId,
        executor: sess.executor,
        found: Boolean(hist),
        target: { kind: "session", session: sess },
        isNativeOnly: true,
      };
    }

    case "workspace": {
      const ws = indexedEntity(index.workspaces, target.workspaceId, target.hostId, (ws) => ws.hostId);
      const wsLabel = ws ? (ws.branch ? `${ws.name} (${ws.branch})` : ws.name) : undefined;
      const label = pickLabel(explicitLabel, wsLabel, target.workspaceId);
      const rawId = unscopeIdentifier(ws?.id ?? target.workspaceId);
      return {
        kind: "workspace",
        icon: "worktree",
        label,
        ...(ws?.branch && !label.includes(ws.branch) ? { badge: ws.branch } : {}),
        tooltip: [wsLabel ?? label, ws?.path, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(ws),
        target: ws ? { ...target, workspaceId: ws.id } : target,
      };
    }

    case "project": {
      const proj = indexedEntity(index.projects, target.projectId, target.hostId);
      const label = pickLabel(explicitLabel, proj?.name, target.projectId);
      const rawId = unscopeIdentifier(proj?.id ?? target.projectId);
      return {
        kind: "project",
        icon: "project",
        label,
        tooltip: [proj?.name ?? label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(proj),
        target: proj ? { ...target, projectId: proj.id } : target,
      };
    }

    case "coordination": {
      const coord =
        index.coordinations.get(target.coordinationId) ??
        index.coordinations.get(unscopeIdentifier(target.coordinationId));
      const label = pickLabel(explicitLabel, coord?.title, target.coordinationId);
      const rawId = unscopeIdentifier(coord?.coordinationId ?? target.coordinationId);
      return {
        kind: "coordination",
        icon: "coordination",
        label,
        ...(coord ? { badge: `${coord.count}`, statusTone: coord.running > 0 ? "run" : "ok" } : {}),
        tooltip: [coord?.title ?? label, `Coordination ${rawId}`].join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(coord),
        target: coord && !target.hostId ? { kind: "coordination", coordinationId: coord.coordinationId } : target,
      };
    }

    case "assignment": {
      const asgn = indexedEntity(index.assignments, target.assignmentId, target.hostId);
      const label = pickLabel(explicitLabel, asgn?.title, target.assignmentId);
      const rawId = unscopeIdentifier(asgn?.id ?? target.assignmentId);
      return {
        kind: "assignment",
        icon: "assignment",
        label,
        ...(asgn?.profile ? { badge: asgn.profile } : {}),
        tooltip: [asgn?.title ?? label, asgn?.status, rawId].filter(Boolean).join(" · "),
        uri: asgn
          ? formatRamulusUri({
              kind: "assignment",
              hostId: target.hostId,
              assignmentId: unscopeIdentifier(asgn.id),
              coordinationId: unscopeIdentifier(asgn.coordinationId),
            })
          : canonicalUri,
        rawId,
        ...(asgn ? { statusTone: assignmentTone(asgn.status), executor: asgn.executor } : {}),
        found: Boolean(asgn),
        target: asgn ? { ...target, assignmentId: asgn.id, coordinationId: asgn.coordinationId } : target,
      };
    }

    case "report": {
      const rep = indexedEntity(index.reports, target.reportId, target.hostId);
      const summaryLine = rep?.summary.split(/\r?\n/)[0]?.trim().slice(0, 48);
      const label = pickLabel(explicitLabel, summaryLine, target.reportId);
      const rawId = unscopeIdentifier(rep?.id ?? target.reportId);
      return {
        kind: "report",
        icon: "report",
        label,
        ...(rep ? { badge: rep.status, statusTone: reportTone(rep.status) } : {}),
        tooltip: [summaryLine ?? label, rep?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(rep),
        target: rep
          ? { ...target, reportId: rep.id, ...(rep.assignmentId ? { assignmentId: rep.assignmentId } : {}) }
          : target,
      };
    }

    case "question": {
      const xq = indexedEntity(index.crossQuestions, target.questionId, target.hostId);
      const qLine = xq?.question.split(/\r?\n/)[0]?.trim().slice(0, 48);
      const label = pickLabel(explicitLabel, qLine, target.questionId);
      const rawId = unscopeIdentifier(xq?.id ?? target.questionId);
      return {
        kind: "question",
        icon: "question",
        label,
        ...(xq ? { statusTone: xq.status === "open" ? "att" : xq.status === "answered" ? "ok" : "muted" } : {}),
        tooltip: [qLine ?? label, xq?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(xq),
        target,
      };
    }

    case "worktree_op": {
      const op = indexedEntity(index.worktreeOps, target.operationId, target.hostId);
      const title = op ? `${op.kind}${op.branch ? ` · ${op.branch}` : ""}` : undefined;
      const label = pickLabel(explicitLabel, title, target.operationId);
      const rawId = unscopeIdentifier(op?.id ?? target.operationId);
      return {
        kind: "worktree_op",
        icon: "worktree",
        label,
        ...(op ? { statusTone: op.status === "completed" ? "ok" : op.status === "failed" ? "err" : "att" } : {}),
        tooltip: [title ?? label, op?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(op),
        target,
      };
    }

    case "companion": {
      let companion =
        index.companions.get(target.companionId) ?? index.companions.get(unscopeIdentifier(target.companionId));
      if (target.hostId && companion?.hostId !== target.hostId) {
        companion = Array.from(index.companions.values()).find(
          (c) =>
            c.hostId === target.hostId &&
            (unscopeIdentifier(c.companionId) === unscopeIdentifier(target.companionId) ||
              c.slug === target.companionId),
        );
      }
      const label = pickLabel(
        explicitLabel,
        companion?.name,
        target.companionId ||
          translateLoaded(
            resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined),
            "rail.companion",
          ),
      );
      const rawId = unscopeIdentifier(companion?.companionId ?? target.companionId);
      return {
        kind: "companion",
        icon: "companion",
        label,
        tooltip: [companion?.name ?? label, rawId].filter(Boolean).join(" · "),
        uri: companion
          ? formatRamulusUri({
              kind: "companion",
              hostId: companion.hostId,
              companionId: unscopeIdentifier(companion.companionId),
            })
          : canonicalUri,
        rawId,
        found: Boolean(companion),
        target: companion
          ? { kind: "companion", hostId: companion.hostId, companionId: companion.companionId }
          : target,
      };
    }

    case "matter": {
      const mat =
        index.companionMatters.get(target.slugOrId) ?? index.companionMatters.get(unscopeIdentifier(target.slugOrId));
      const label = pickLabel(explicitLabel, mat?.title, target.slugOrId);
      const rawId = mat?.slug ?? target.slugOrId;
      return {
        kind: "matter",
        icon: "matter",
        label,
        ...(mat
          ? {
              statusTone:
                mat.status === "active"
                  ? "run"
                  : mat.status === "resolved"
                    ? "ok"
                    : mat.status === "blocked"
                      ? "att"
                      : "muted",
            }
          : {}),
        tooltip: [mat?.title ?? label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(mat),
        target,
      };
    }

    case "spec": {
      const sp = target.specId ? indexedEntity(index.specs, target.specId, target.hostId) : undefined;
      const fallback = target.relPath || sp?.title || target.specId || "Spec";
      const label = pickLabel(explicitLabel, sp?.title ?? target.relPath, fallback);
      const rawId = target.specId ?? "";
      return {
        kind: "spec",
        icon: "spec",
        label,
        tooltip: [sp?.title, target.relPath, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(sp || target.relPath),
        target,
      };
    }

    case "plan": {
      const sched = target.scheduleId ? indexedEntity(index.schedules, target.scheduleId, target.hostId) : undefined;
      const label = pickLabel(explicitLabel, sched?.title, target.scheduleId ?? "Plans");
      const rawId = unscopeIdentifier(sched?.id ?? target.scheduleId ?? "");
      return {
        kind: "plan",
        icon: "plan",
        label,
        ...(sched ? { statusTone: sched.enabled ? "ok" : "muted" } : {}),
        tooltip: [sched?.title ?? label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(sched),
        target,
      };
    }

    case "run": {
      const run = indexedEntity(index.runs, target.runId, target.hostId);
      const sched = run?.scheduleId
        ? (index.schedules.get(run.scheduleId) ?? index.schedules.get(unscopeIdentifier(run.scheduleId)))
        : undefined;
      const label = pickLabel(
        explicitLabel,
        sched ? `${sched.title} · ${shortenIdentifier(run?.id ?? target.runId, 10)}` : undefined,
        shortenIdentifier(target.runId, 12),
      );
      const rawId = unscopeIdentifier(run?.id ?? target.runId);
      const statusTone: EntityStatusTone | undefined = run
        ? run.status === "running"
          ? "run"
          : run.status === "completed"
            ? "ok"
            : run.status === "failed"
              ? "err"
              : "muted"
        : undefined;
      return {
        kind: "run",
        icon: "plan",
        label,
        ...(run ? { badge: run.status } : {}),
        ...(statusTone ? { statusTone } : {}),
        tooltip: [sched?.title, run?.status, `Run ${rawId}`].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(run),
        target,
      };
    }

    case "computer": {
      const cs = indexedEntity(index.computerSessions, target.sessionId, target.hostId);
      const csLabel = cs?.customTitle || cs?.target.label || cs?.target.appName || undefined;
      const label = pickLabel(explicitLabel, csLabel, target.sessionId);
      const rawId = unscopeIdentifier(cs?.id ?? target.sessionId);
      return {
        kind: "computer",
        icon: "computer",
        label,
        ...(cs ? { statusTone: computerTone(cs.state) } : {}),
        tooltip: [csLabel ?? label, cs?.state, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(cs),
        target,
      };
    }

    case "terminal": {
      const tm = indexedEntity(index.terminals, target.terminalId, target.hostId);
      const tmLabel = tm?.customTitle || tm?.oscTitle || tm?.title || undefined;
      const label = pickLabel(explicitLabel, tmLabel, target.terminalId);
      const rawId = unscopeIdentifier(tm?.id ?? target.terminalId);
      const statusTone: EntityStatusTone | undefined = tm
        ? tm.running
          ? "run"
          : tm.exitCode && tm.exitCode !== 0
            ? "err"
            : "muted"
        : undefined;
      return {
        kind: "terminal",
        icon: "terminal",
        label,
        ...(statusTone ? { statusTone } : {}),
        tooltip: [tmLabel ?? label, tm ? (tm.running ? "running" : `exit=${tm.exitCode}`) : null, rawId]
          .filter(Boolean)
          .join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(tm),
        target,
      };
    }

    case "browser": {
      const br = indexedEntity(index.browserSessions, target.sessionId, target.hostId);
      const brLabel = br?.customTitle || br?.title || br?.url || undefined;
      const label = pickLabel(explicitLabel, brLabel, target.sessionId);
      const rawId = unscopeIdentifier(br?.id ?? target.sessionId);
      const statusTone: EntityStatusTone | undefined = br
        ? br.state === "handoff_waiting"
          ? "att"
          : br.state === "agent_acting"
            ? "run"
            : br.state === "error"
              ? "err"
              : br.state === "hibernated" || br.state === "idle"
                ? "muted"
                : "ok"
        : undefined;
      return {
        kind: "browser",
        icon: "browser",
        label,
        ...(statusTone ? { statusTone } : {}),
        tooltip: [brLabel ?? label, br?.url, br?.state, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(br),
        target,
      };
    }

    case "artifact": {
      const name = target.target.split("/").pop() || target.target;
      const label = pickLabel(explicitLabel, name, target.target);
      return {
        kind: "artifact",
        icon: "artifact",
        label,
        tooltip: `Artifact · ${target.target}`,
        uri: canonicalUri,
        rawId: target.target,
        found: true,
        target,
      };
    }

    case "file": {
      const name = target.path.split("/").pop() || target.path;
      const suffix = fileLocationSuffix(target);
      const label = explicitLabel && !/^ramulus:\/\//i.test(explicitLabel) ? explicitLabel : `${name}${suffix}`;
      return {
        kind: "file",
        icon: "file",
        label,
        tooltip: `${target.path}${suffix}`,
        uri: canonicalUri,
        rawId: target.path,
        found: true,
        target,
      };
    }

    case "diff": {
      const name = target.path ? target.path.split("/").pop() || target.path : "Changes";
      const label = pickLabel(explicitLabel, name, target.path ?? target.workspaceId);
      return {
        kind: "diff",
        icon: "diff",
        label,
        tooltip: target.path ? `Diff · ${target.path}` : `Diff · ${target.workspaceId}`,
        uri: canonicalUri,
        rawId: target.path ?? target.workspaceId,
        found: true,
        target,
      };
    }

    case "host": {
      return {
        kind: "host",
        icon: "host",
        label: pickLabel(explicitLabel, target.hostId, target.hostId),
        tooltip: `Host · ${target.hostId}`,
        uri: canonicalUri,
        rawId: target.hostId,
        found: true,
        target,
      };
    }

    case "pair":
    case "invite":
    case "share": {
      return {
        kind: "host",
        icon: "host",
        label: explicitLabel?.trim() || "Ramulus Link",
        tooltip: canonicalUri,
        uri: canonicalUri,
        rawId: canonicalUri,
        found: true,
        target,
      };
    }
  }
}

function classifiedToTarget(kind: RamulusEntityKind, fullId: string): RamulusUriTarget | null {
  switch (kind) {
    case "agent":
      return { kind: "agent", agentId: fullId };
    case "workspace":
      return { kind: "workspace", workspaceId: fullId };
    case "project":
      return { kind: "project", projectId: fullId };
    case "coordination":
      return { kind: "coordination", coordinationId: fullId };
    case "assignment":
      return { kind: "assignment", assignmentId: fullId };
    case "report":
      return { kind: "report", reportId: fullId };
    case "question":
      return { kind: "question", questionId: fullId };
    case "worktree_op":
      return { kind: "worktree_op", operationId: fullId };
    case "companion":
      return { kind: "companion", companionId: fullId };
    case "matter":
      return { kind: "matter", slugOrId: fullId };
    case "spec":
      return { kind: "spec", specId: fullId };
    case "plan":
      return { kind: "plan", scheduleId: fullId };
    case "run":
      return { kind: "run", runId: fullId };
    case "computer":
      return { kind: "computer", sessionId: fullId };
    case "terminal":
      return { kind: "terminal", terminalId: fullId };
    case "browser":
      return { kind: "browser", sessionId: fullId };
    default:
      return null;
  }
}

/**
 * Resolves an inline code token or bare identifier (such as `` `a-k6jpms0ccypm` ``, `` `native:claude:sess-42` ``,
 * `` `ramulus://agent/a-1` ``, `` `@a-1` ``, or a HostStore-verified bare native session UUID).
 * Guarantees zero false positives on ordinary text and unrelated UUIDs.
 */
export function resolveInlineRamulusIdentifier(
  rawText: string,
  index: RamulusEntityIndex,
): ResolvedRamulusEntity | null {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length < 3 || /\s/.test(trimmed)) return null;

  // 1. Explicit `ramulus://...`, `artifact:...`
  const uriTarget = parseRamulusUri(trimmed);
  if (uriTarget) {
    return resolveRamulusUriTarget(uriTarget, index);
  }

  if (trimmed.length > 320) return null;

  // 2. Explicit session keys (`ramulus:<id>`, `native:...`, `<knownExec>:<id>`, `custom:<slug>:<id>`)
  const parsedSession = parseSessionIdentifier(trimmed, {
    knownExecutors: index.knownExecutors,
    allowBareAgentId: false,
    allowUnknownExecutorPrefix: false,
  });
  if (parsedSession) {
    return resolveRamulusUriTarget({ kind: "session", session: parsedSession }, index);
  }

  // 3. Optional leading `@` mention or bare prefixed Ramulus entity ID — MUST match live HostStore!
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  const classified = classifyPrefixedEntityId(withoutAt);
  if (classified) {
    const target = classifiedToTarget(classified.kind, withoutAt);
    if (target) {
      const resolved = resolveRamulusUriTarget(target, index);
      if (resolved.found) return resolved;
    }
  }

  // 4. Bare Native Session ID (e.g. UUID / `thread_*` / `ses_*`) — STRICTLY exact match against live HostStore!
  const managedNative = lookupNativeSession(index.nativeSessions, withoutAt);
  if (managedNative) {
    return resolveRamulusUriTarget(
      {
        kind: "session",
        session: {
          kind: "native",
          executor: managedNative.executor,
          nativeId: withoutAt,
          ...(managedNative.source ? { sourceScope: managedNative.source } : {}),
        },
      },
      index,
    );
  }

  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/**
 * Serializes a `ResolvedRamulusEntity` into an accessible, streaming-safe `.inline-material` capsule `<a>` tag
 * matching Ramulus's generous-radius visual language.
 */
export function buildEntityChipHtml(
  resolved: ResolvedRamulusEntity,
  iconSvgHtml: string,
  opts?: { rawHref?: string | undefined },
): string {
  const href = opts?.rawHref ?? resolved.uri;
  const statusDot = resolved.statusTone
    ? `<span class="im-status-dot" data-tone="${escapeHtml(resolved.statusTone)}" aria-hidden="true"></span>`
    : "";
  const badgeHtml = resolved.badge ? `<span class="im-badge">${escapeHtml(resolved.badge)}</span>` : "";
  const kindCls = resolved.kind === "workspace" || resolved.kind === "worktree_op" ? "worktree" : resolved.kind;
  const execLogo =
    resolved.executor && (resolved.kind === "agent" || resolved.kind === "session")
      ? agentLogo(resolved.executor)
      : null;
  const renderedIcon = execLogo
    ? `<img class="im-exec-img${execLogo.mono ? " is-mono" : ""}" src="${escapeHtml(execLogo.src)}" alt="" draggable="false" />`
    : iconSvgHtml;
  const classes = [
    "inline-material",
    "is-entity",
    `is-${escapeHtml(kindCls)}`,
    "has-ico",
    execLogo ? "has-exec-logo" : "",
    resolved.found ? "is-live" : "is-unresolved",
    resolved.isNativeOnly ? "is-native-session" : "",
    resolved.isPriorNativeSession ? "is-prior-session" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `<a href="#" class="${classes}" data-ramulus-href="${escapeHtml(href)}" data-ramulus-kind="${escapeHtml(resolved.kind)}" data-ramulus-id="${escapeHtml(resolved.rawId)}" title="${escapeHtml(resolved.tooltip)}"><span class="im-ico" aria-hidden="true">${renderedIcon}${statusDot}</span><span class="im-lbl">${escapeHtml(resolved.label)}</span>${badgeHtml}</a>`;
}
