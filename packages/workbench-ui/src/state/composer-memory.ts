// Scoped Agent (executor), model, reasoning-effort, Fast-tier, and explicit workspace orchestration memory.
// Pure model (no React or DOM dependency) shared by NewAgent, Composer, AgentPicker, ModelPicker, DraftOrchPickers,
// Settings › General, Settings › Agents, and Host cross-device preferences sync.
import {
  type ExecutorInfo,
  forgetExecutorSelections,
  type ModelOption,
  matchCatalogEffort,
  preferredModelSelection,
  resolveCatalogEffort,
  sortByExecutorOrder,
} from "@ramulus/core";
import {
  defaultExecutor,
  modelHasKnownEfforts,
  modelSupportsFast,
  reasoningOptions,
} from "../workbench/model/composer.ts";
import { rawExecutorKey } from "./permissions.ts";

const COMPOSER_MEMORY_MODES = ["workspace", "global", "off"] as const;
export type ComposerMemoryMode = (typeof COMPOSER_MEMORY_MODES)[number];

interface ModelTierMemory {
  effort: string | null;
  fast: boolean;
  updatedAt: number;
}

interface ExecutorModelMemory {
  model: string | null;
  effort: string | null;
  fast: boolean;
  updatedAt: number;
}

interface WorkspaceComposerMemory {
  /** Remembered unscoped raw executor ID (e.g. "agy", "codex", "claude"). */
  executor: string | null;
  /** Per-executor model/effort/fast overrides remembered specifically in this workspace. */
  byExecutor?: Record<string, ExecutorModelMemory>;
  updatedAt: number;
}

interface WorkspaceOrchDefault {
  suite: string | null;
  profile: string | null;
  updatedAt: number;
}

export interface ComposerMemoryPrefs {
  /**
   * How interactive Agent / model / tier picks are remembered across new drafts:
   * - "workspace": remember per workspace with global fallback for untouched workspaces (default).
   * - "global": share one most-recently-used configuration across all workspaces.
   * - "off": never auto-remember; only apply explicit pinned defaults or catalog defaults.
   */
  memoryMode: ComposerMemoryMode;
  /**
   * When switching model, reasoning effort, or Fast inside an existing conversation, update that
   * executor's remembered model & tier without changing the user's preferred default Agent.
   */
  rememberFromConversations: boolean;
  /** Explicit pinned global default executor (unscoped raw ID). Null = follow memory / catalog default. */
  defaultExecutor: string | null;
  /** Explicit pinned per-executor model + effort + fast defaults keyed by unscoped raw executor ID. */
  executorDefaults: Record<string, ExecutorModelMemory>;
  /** Most recently chosen executor globally (unscoped raw ID). */
  lastExecutor: string | null;
  /** Most recently chosen model + effort + fast per executor (keyed by unscoped raw executor ID). */
  byExecutor: Record<string, ExecutorModelMemory>;
  /** Most recently chosen effort + fast per (rawExecutor, modelId) pair (`${rawExec}::${modelId}`). */
  byModel: Record<string, ModelTierMemory>;
  /** Per-workspace remembered executor & per-executor model overrides (bounded LRU). */
  byWorkspace: Record<string, WorkspaceComposerMemory>;
  /** Explicitly pinned per-workspace Suite / Profile defaults (brand-new drafts stay vanilla unless pinned). */
  orchByWorkspace: Record<string, WorkspaceOrchDefault>;
}

type ExecutorResolutionSource =
  "explicit" | "workspace_memory" | "global_default" | "global_memory" | "catalog_default";

type ModelResolutionSource = "workspace_memory" | "executor_default" | "executor_memory" | "native_default";

export interface ResolvedInitialExecutor {
  executor: ExecutorInfo | undefined;
  source: ExecutorResolutionSource;
  /** Raw executor ID that was preferred but unavailable on the target Host (stored memory stays intact). */
  degradedFrom: string | null;
}

export interface ResolvedModelConfig {
  model: string | null;
  effort: string | null;
  fast: boolean;
  source: ModelResolutionSource;
}

export interface ResolvedModelSwitchTier {
  effort: string | null;
  fast: boolean;
  fromMemory: boolean;
}

export interface ResolvedWorkspaceOrchDefault {
  suite: string | null;
  profile: string | null;
  isPinned: boolean;
}

const MAX_REMEMBERED_WORKSPACES = 200;
const MAX_REMEMBERED_MODELS = 200;
const MAX_EXECUTOR_ENTRIES = 64;
const MAX_WS_EXECUTOR_ENTRIES = 24;
const MAX_ORCH_WORKSPACES = 100;
const MAX_ID_LEN = 200;
const MODEL_KEY_SEP = "::";

function isComposerMemoryMode(v: unknown): v is ComposerMemoryMode {
  return typeof v === "string" && (COMPOSER_MEMORY_MODES as readonly string[]).includes(v);
}

function cleanString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > MAX_ID_LEN) return null;
  return trimmed;
}

function cleanTimestamp(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

export function modelMemoryKey(
  executorId: string | null | undefined,
  modelId: string | null | undefined,
): string | null {
  const rawExec = rawExecutorKey(executorId);
  const cleanModel = cleanString(modelId);
  if (!rawExec || !cleanModel) return null;
  return `${rawExec}${MODEL_KEY_SEP}${cleanModel}`;
}

function parseModelMemoryKey(key: string): { executor: string; model: string } | null {
  const idx = key.indexOf(MODEL_KEY_SEP);
  if (idx <= 0) return null;
  const executor = cleanString(key.slice(0, idx));
  const model = cleanString(key.slice(idx + MODEL_KEY_SEP.length));
  if (!executor || !model) return null;
  return { executor, model };
}

export function defaultComposerMemoryPrefs(): ComposerMemoryPrefs {
  return {
    memoryMode: "workspace",
    rememberFromConversations: true,
    defaultExecutor: null,
    executorDefaults: {},
    lastExecutor: null,
    byExecutor: {},
    byModel: {},
    byWorkspace: {},
    orchByWorkspace: {},
  };
}

function boundRecordByUpdatedAt<T extends { updatedAt: number }>(
  map: Record<string, T>,
  maxEntries: number,
): Record<string, T> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function sanitizeExecutorModelEntry(raw: unknown): ExecutorModelMemory | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const model = cleanString(rec.model);
  const effort = cleanString(rec.effort);
  const fast = Boolean(rec.fast);
  if (!model && !effort && !fast) return null;
  return {
    model,
    effort,
    fast,
    updatedAt: cleanTimestamp(rec.updatedAt),
  };
}

function sanitizeExecutorModelMap(raw: unknown, maxEntries: number): Record<string, ExecutorModelMemory> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ExecutorModelMemory> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rawKey = rawExecutorKey(cleanString(k));
    if (!rawKey) continue;
    const entry = sanitizeExecutorModelEntry(v);
    if (!entry) continue;
    const prev = out[rawKey];
    if (!prev || entry.updatedAt >= prev.updatedAt) {
      out[rawKey] = entry;
    }
  }
  return boundRecordByUpdatedAt(out, maxEntries);
}

export function sanitizeComposerMemoryPrefs(raw: unknown): ComposerMemoryPrefs {
  const base = defaultComposerMemoryPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;

  const byModel: Record<string, ModelTierMemory> = {};
  if (rec.byModel && typeof rec.byModel === "object" && !Array.isArray(rec.byModel)) {
    for (const [k, v] of Object.entries(rec.byModel as Record<string, unknown>)) {
      const parsed = parseModelMemoryKey(k);
      if (!parsed || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const normalizedKey = modelMemoryKey(parsed.executor, parsed.model);
      if (!normalizedKey) continue;
      const m = v as Record<string, unknown>;
      const effort = cleanString(m.effort);
      const fast = Boolean(m.fast);
      const entry: ModelTierMemory = {
        effort,
        fast,
        updatedAt: cleanTimestamp(m.updatedAt),
      };
      const prev = byModel[normalizedKey];
      if (!prev || entry.updatedAt >= prev.updatedAt) {
        byModel[normalizedKey] = entry;
      }
    }
  }

  const byWorkspace: Record<string, WorkspaceComposerMemory> = {};
  if (rec.byWorkspace && typeof rec.byWorkspace === "object" && !Array.isArray(rec.byWorkspace)) {
    for (const [wsId, v] of Object.entries(rec.byWorkspace as Record<string, unknown>)) {
      const cleanWs = cleanString(wsId);
      if (!cleanWs || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const w = v as Record<string, unknown>;
      const executor = rawExecutorKey(cleanString(w.executor));
      const wsByExec = sanitizeExecutorModelMap(w.byExecutor, MAX_WS_EXECUTOR_ENTRIES);
      const hasByExec = Object.keys(wsByExec).length > 0;
      if (!executor && !hasByExec) continue;
      byWorkspace[cleanWs] = {
        executor,
        ...(hasByExec ? { byExecutor: wsByExec } : {}),
        updatedAt: cleanTimestamp(w.updatedAt),
      };
    }
  }

  const orchByWorkspace: Record<string, WorkspaceOrchDefault> = {};
  if (rec.orchByWorkspace && typeof rec.orchByWorkspace === "object" && !Array.isArray(rec.orchByWorkspace)) {
    for (const [wsId, v] of Object.entries(rec.orchByWorkspace as Record<string, unknown>)) {
      const cleanWs = cleanString(wsId);
      if (!cleanWs || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const o = v as Record<string, unknown>;
      const suite = cleanString(o.suite);
      const profile = cleanString(o.profile);
      if (!suite && !profile) continue;
      orchByWorkspace[cleanWs] = {
        suite,
        profile,
        updatedAt: cleanTimestamp(o.updatedAt),
      };
    }
  }

  return {
    memoryMode: isComposerMemoryMode(rec.memoryMode) ? rec.memoryMode : base.memoryMode,
    rememberFromConversations:
      typeof rec.rememberFromConversations === "boolean"
        ? rec.rememberFromConversations
        : base.rememberFromConversations,
    defaultExecutor: rawExecutorKey(cleanString(rec.defaultExecutor)),
    executorDefaults: sanitizeExecutorModelMap(rec.executorDefaults, MAX_EXECUTOR_ENTRIES),
    lastExecutor: rawExecutorKey(cleanString(rec.lastExecutor)),
    byExecutor: sanitizeExecutorModelMap(rec.byExecutor, MAX_EXECUTOR_ENTRIES),
    byModel: boundRecordByUpdatedAt(byModel, MAX_REMEMBERED_MODELS),
    byWorkspace: boundRecordByUpdatedAt(byWorkspace, MAX_REMEMBERED_WORKSPACES),
    orchByWorkspace: boundRecordByUpdatedAt(orchByWorkspace, MAX_ORCH_WORKSPACES),
  };
}

/** True when an executor is ready, partially ready, or still probing (never prematurely override while probing). */
function isPreferredExecutorUsable(exec: ExecutorInfo): boolean {
  const st = exec.readiness.status;
  return st === "ready" || st === "partial" || st === "probing";
}

/** Finds an executor by exact ID first, then by unscoped `rawExecutorKey` across Hosts. */
export function findExecutorByRawKey(
  executors: readonly ExecutorInfo[],
  targetId: string | null | undefined,
): ExecutorInfo | undefined {
  if (!targetId) return undefined;
  const exact = executors.find((e) => e.id === targetId);
  if (exact) return exact;
  const targetRaw = rawExecutorKey(targetId);
  if (!targetRaw) return undefined;
  const matches = executors.filter((e) => rawExecutorKey(e.id) === targetRaw);
  if (matches.length === 0) return undefined;
  return (
    matches.find((e) => e.readiness.status === "ready") ??
    matches.find((e) => e.readiness.status === "partial") ??
    matches.find((e) => e.readiness.status === "probing") ??
    matches[0]
  );
}

/**
 * Resolves the initial executor for a New Agent draft without ever clobbering stored memory on temporary degradation.
 *
 * Explicit draft, global pin, workspace memory, global memory, available executor.
 * Disabling memory leaves explicit choices and pins intact.
 */
export function resolveInitialExecutor(input: {
  prefs: ComposerMemoryPrefs;
  executors: readonly ExecutorInfo[];
  workspaceId?: string | null;
  explicitExecutorId?: string | null;
}): ResolvedInitialExecutor {
  const { prefs, executors, workspaceId, explicitExecutorId } = input;
  if (executors.length === 0) {
    return { executor: undefined, source: "catalog_default", degradedFrom: null };
  }

  let degradedFrom: string | null = null;

  if (explicitExecutorId) {
    const exact = executors.find((e) => e.id === explicitExecutorId);
    if (exact) return { executor: exact, source: "explicit", degradedFrom: null };
    const remapped = findExecutorByRawKey(executors, explicitExecutorId);
    if (remapped && isPreferredExecutorUsable(remapped)) {
      return { executor: remapped, source: "explicit", degradedFrom: null };
    }
    degradedFrom = rawExecutorKey(explicitExecutorId);
  }

  const ordered = sortByExecutorOrder(executors);
  const candidates: { rawId: string | null; source: ExecutorResolutionSource }[] = [];

  candidates.push({ rawId: prefs.defaultExecutor, source: "global_default" });
  if (prefs.memoryMode === "workspace" && workspaceId)
    candidates.push({ rawId: prefs.byWorkspace[workspaceId]?.executor ?? null, source: "workspace_memory" });
  if (prefs.memoryMode !== "off") candidates.push({ rawId: prefs.lastExecutor, source: "global_memory" });
  for (const cand of candidates) {
    if (!cand.rawId) continue;
    const match = findExecutorByRawKey(ordered, cand.rawId);
    if (match && isPreferredExecutorUsable(match)) {
      return { executor: match, source: cand.source, degradedFrom };
    }
    if (!degradedFrom) degradedFrom = cand.rawId;
  }

  return {
    executor: defaultExecutor(ordered, null),
    source: "catalog_default",
    degradedFrom,
  };
}

/** No implicit memory entry means follow the native default, even after catalog hydration. */
export function resolvePreferredModelConfig(input: {
  prefs: ComposerMemoryPrefs;
  exec: ExecutorInfo | undefined;
  workspaceId?: string | null;
}): ResolvedModelConfig {
  const pick = preferredModelSelection(input.prefs, input.exec, input.workspaceId);
  return pick
    ? { ...pick, fast: Boolean(pick.fast) }
    : { model: null, effort: null, fast: false, source: "native_default" };
}

/** A direct pick keeps the current tier when compatible, unless the target has its own preference. */
export function resolveModelSwitchTier(input: {
  prefs: ComposerMemoryPrefs;
  exec: ExecutorInfo;
  nextModel: ModelOption;
  currentModelId: string | null;
  currentEffort: string | null;
  currentFast: boolean;
  workspaceId?: string | null;
}): ResolvedModelSwitchTier {
  const { prefs, exec, nextModel, currentModelId, currentEffort, currentFast, workspaceId } = input;
  const dynamic = Boolean(exec.capabilities.modelEffortOptions && !modelHasKnownEfforts(nextModel));
  const supportsFast = modelSupportsFast(exec, nextModel);

  const options = reasoningOptions(nextModel);
  const same = nextModel.id === currentModelId;
  const preferred = same ? null : preferredModelSelection(prefs, exec, workspaceId, nextModel.id);
  const carry = same ? currentEffort : matchCatalogEffort(options.efforts, currentEffort);
  const effort = preferred
    ? preferred.effort
    : dynamic
      ? same
        ? currentEffort
        : null
      : resolveCatalogEffort(options, carry);
  return { effort, fast: supportsFast && (preferred ? Boolean(preferred.fast) : currentFast), fromMemory: !!preferred };
}

/** Returns explicitly pinned workspace Suite / Profile defaults, or clean vanilla defaults. */
export function resolveWorkspaceOrchDefault(
  prefs: ComposerMemoryPrefs,
  workspaceId: string | null | undefined,
): ResolvedWorkspaceOrchDefault {
  if (!workspaceId) {
    return { suite: null, profile: null, isPinned: false };
  }
  const entry = prefs.orchByWorkspace[workspaceId];
  if (!entry) {
    return { suite: null, profile: null, isPinned: false };
  }
  return {
    suite: entry.suite,
    profile: entry.profile,
    isPinned: Boolean(entry.suite || entry.profile),
  };
}

/** Records an explicit user executor choice in a draft (never call from automatic fallback). */
export function recordExecutorChoice(
  prefs: ComposerMemoryPrefs,
  input: {
    executorId: string | null | undefined;
    workspaceId?: string | null;
    now?: number;
  },
): ComposerMemoryPrefs {
  if (prefs.memoryMode === "off") return prefs;
  const rawExec = rawExecutorKey(input.executorId);
  if (!rawExec) return prefs;
  const now = input.now ?? Date.now();

  let nextByWorkspace = prefs.byWorkspace;
  if (prefs.memoryMode === "workspace" && input.workspaceId) {
    const prevWs = prefs.byWorkspace[input.workspaceId];
    nextByWorkspace = boundRecordByUpdatedAt(
      {
        ...prefs.byWorkspace,
        [input.workspaceId]: {
          ...(prevWs?.byExecutor ? { byExecutor: prevWs.byExecutor } : {}),
          executor: rawExec,
          updatedAt: now,
        },
      },
      MAX_REMEMBERED_WORKSPACES,
    );
  }

  return {
    ...prefs,
    lastExecutor: rawExec,
    byWorkspace: nextByWorkspace,
  };
}

/**
 * Records an explicit user model / effort / Fast selection.
 * - `origin: "draft"` updates executor choice (when memoryMode !== "off"), per-executor model, and per-model tier.
 * - `origin: "conversation"` respects `rememberFromConversations` and ONLY updates that executor's model & tier
 *   without overriding the user's preferred default Agent/executor.
 */
export function recordModelChoice(
  prefs: ComposerMemoryPrefs,
  input: {
    executorId: string | null | undefined;
    modelId: string | null | undefined;
    effort: string | null | undefined;
    fast?: boolean;
    workspaceId?: string | null;
    origin: "draft" | "conversation";
    now?: number;
  },
): ComposerMemoryPrefs {
  if (prefs.memoryMode === "off") return prefs;
  if (input.origin === "conversation" && !prefs.rememberFromConversations) return prefs;

  const rawExec = rawExecutorKey(input.executorId);
  if (!rawExec) return prefs;
  const now = input.now ?? Date.now();
  const cleanModel = cleanString(input.modelId);
  const cleanEffort = cleanString(input.effort);
  const fast = Boolean(input.fast);

  // A tier edit on the native model must not rewrite the last explicit model's tier.
  if (!cleanModel) return prefs;
  const execEntry = { model: cleanModel, effort: cleanEffort, fast, updatedAt: now };
  const nextByExecutor = boundRecordByUpdatedAt({ ...prefs.byExecutor, [rawExec]: execEntry }, MAX_EXECUTOR_ENTRIES);
  let nextByModel = prefs.byModel;
  const tierKey = modelMemoryKey(rawExec, cleanModel);
  if (tierKey) {
    nextByModel = boundRecordByUpdatedAt(
      {
        ...prefs.byModel,
        [tierKey]: {
          effort: cleanEffort,
          fast,
          updatedAt: now,
        },
      },
      MAX_REMEMBERED_MODELS,
    );
  }

  let nextByWorkspace = prefs.byWorkspace;
  if (prefs.memoryMode === "workspace" && input.workspaceId) {
    const prevWs = prefs.byWorkspace[input.workspaceId];
    const prevWsByExec = prevWs?.byExecutor ?? {};
    const nextWsByExec = boundRecordByUpdatedAt({ ...prevWsByExec, [rawExec]: execEntry }, MAX_WS_EXECUTOR_ENTRIES);
    const executor = input.origin === "draft" ? rawExec : (prevWs?.executor ?? null);
    nextByWorkspace = boundRecordByUpdatedAt(
      { ...prefs.byWorkspace, [input.workspaceId]: { executor, byExecutor: nextWsByExec, updatedAt: now } },
      MAX_REMEMBERED_WORKSPACES,
    );
  }

  return {
    ...prefs,
    lastExecutor: input.origin === "draft" ? rawExec : prefs.lastExecutor,
    byExecutor: nextByExecutor,
    byModel: nextByModel,
    byWorkspace: nextByWorkspace,
  };
}

/** Explicitly pins or clears the global default executor. */
export function pinDefaultExecutor(
  prefs: ComposerMemoryPrefs,
  executorId: string | null | undefined,
): ComposerMemoryPrefs {
  const rawExec = rawExecutorKey(executorId);
  if (prefs.defaultExecutor === rawExec) return prefs;
  return {
    ...prefs,
    defaultExecutor: rawExec,
  };
}

/** A pin is separate from learned choices, which become active again on unpin. */
export function pinExecutorModelDefault(
  prefs: ComposerMemoryPrefs,
  input: {
    executorId: string | null | undefined;
    modelId: string | null | undefined;
    effort: string | null | undefined;
    fast?: boolean;
    now?: number;
  },
): ComposerMemoryPrefs {
  const rawExec = rawExecutorKey(input.executorId);
  const cleanModel = cleanString(input.modelId);
  const cleanEffort = cleanString(input.effort);
  const fast = Boolean(input.fast);
  if (!rawExec || !cleanModel) return prefs;
  const now = input.now ?? Date.now();
  const entry: ExecutorModelMemory = { model: cleanModel, effort: cleanEffort, fast, updatedAt: now };
  return {
    ...prefs,
    executorDefaults: boundRecordByUpdatedAt({ ...prefs.executorDefaults, [rawExec]: entry }, MAX_EXECUTOR_ENTRIES),
  };
}

/** Removes an explicit per-executor model default. */
export function clearExecutorModelDefault(
  prefs: ComposerMemoryPrefs,
  executorId: string | null | undefined,
): ComposerMemoryPrefs {
  const rawExec = rawExecutorKey(executorId);
  if (!rawExec || !(rawExec in prefs.executorDefaults)) return prefs;
  const next = { ...prefs.executorDefaults };
  delete next[rawExec];
  return { ...prefs, executorDefaults: next };
}

/** Explicitly pins Suite / Profile as the default for a specific workspace. */
export function pinWorkspaceOrchDefault(
  prefs: ComposerMemoryPrefs,
  input: {
    workspaceId: string;
    suite: string | null;
    profile: string | null;
    now?: number;
  },
): ComposerMemoryPrefs {
  const wsId = cleanString(input.workspaceId);
  if (!wsId) return prefs;
  const suite = cleanString(input.suite);
  const profile = cleanString(input.profile);
  if (!suite && !profile) {
    return forgetWorkspaceOrchDefault(prefs, wsId);
  }
  const now = input.now ?? Date.now();
  return {
    ...prefs,
    orchByWorkspace: boundRecordByUpdatedAt(
      {
        ...prefs.orchByWorkspace,
        [wsId]: { suite, profile, updatedAt: now },
      },
      MAX_ORCH_WORKSPACES,
    ),
  };
}

/** Clears the pinned workspace orchestration default so new drafts return to clean vanilla. */
export function forgetWorkspaceOrchDefault(prefs: ComposerMemoryPrefs, workspaceId: string): ComposerMemoryPrefs {
  if (!(workspaceId in prefs.orchByWorkspace)) return prefs;
  const next = { ...prefs.orchByWorkspace };
  delete next[workspaceId];
  return { ...prefs, orchByWorkspace: next };
}

/** Forgets remembered Agent & model preferences for a single workspace. */
export function forgetWorkspaceComposerMemory(prefs: ComposerMemoryPrefs, workspaceId: string): ComposerMemoryPrefs {
  if (!(workspaceId in prefs.byWorkspace)) return prefs;
  const next = { ...prefs.byWorkspace };
  delete next[workspaceId];
  return { ...prefs, byWorkspace: next };
}

/** Forget only learned choices. Explicit pins have a separate action. */
export function forgetExecutorComposerMemory(
  prefs: ComposerMemoryPrefs,
  executorId: string | null | undefined,
): ComposerMemoryPrefs {
  const rawExec = rawExecutorKey(executorId);
  if (!rawExec) return prefs;
  return { ...prefs, ...forgetExecutorSelections(prefs, rawExec) };
}

/** Clears all learned memory (lastExecutor, byExecutor, byModel, byWorkspace) while preserving policy settings. */
export function clearComposerMemory(prefs: ComposerMemoryPrefs): ComposerMemoryPrefs {
  return {
    ...prefs,
    lastExecutor: null,
    byExecutor: {},
    byModel: {},
    byWorkspace: {},
  };
}

/** True when any composer memory setting, pinned default, or remembered entry differs from factory defaults. */
export function isComposerMemoryCustomized(prefs: ComposerMemoryPrefs): boolean {
  const d = defaultComposerMemoryPrefs();
  return (
    prefs.memoryMode !== d.memoryMode ||
    prefs.rememberFromConversations !== d.rememberFromConversations ||
    prefs.defaultExecutor !== d.defaultExecutor ||
    prefs.lastExecutor !== null ||
    Object.keys(prefs.executorDefaults).length > 0 ||
    Object.keys(prefs.byExecutor).length > 0 ||
    Object.keys(prefs.byModel).length > 0 ||
    Object.keys(prefs.byWorkspace).length > 0 ||
    Object.keys(prefs.orchByWorkspace).length > 0
  );
}
