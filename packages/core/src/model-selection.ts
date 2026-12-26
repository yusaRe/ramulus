import type { ExecutorInfo, ModelOption } from "./agent-protocol.ts";
import { canonicalizeEffort, isCanonicalEffortLevel, splitFastEffortToken } from "./model-effort.ts";
import { rawExecutorKey } from "./permission-settings.ts";

const POSITIVE_GRADED_RANK: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

/**
 * Resolves a requested model ID against an advertised list of wire model IDs:
 * 1. Exact match
 * 2. Unique case-insensitive exact match
 * 3. Unique slash-delimited suffix / prefix-stripped match
 *    (e.g. `gpt-6.1-terra` or `codex/gpt-6.1-terra` <-> `magpie/codex/gpt-6.1-terra`,
 *    or `codex/gpt-6.1-terra` -> `gpt-6.1-terra`).
 */
export function matchWireModelId(requested: string, candidates: readonly string[]): string | null {
  const trimmed = requested.trim();
  if (!trimmed || candidates.length === 0) return null;

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    unique.push(candidate);
  }
  if (unique.length === 0) return null;

  const exact = unique.find((c) => c === trimmed);
  if (exact) return exact;

  const reqLower = trimmed.toLowerCase();
  const ciMatches = unique.filter((c) => c.toLowerCase() === reqLower);
  if (ciMatches.length > 0) return ciMatches.length === 1 ? (ciMatches[0] ?? null) : null;

  const suffixMatches = unique.filter((c) => {
    const candLower = c.toLowerCase();
    return (
      candLower.endsWith(`/${reqLower}`) ||
      candLower.endsWith(`:${reqLower}`) ||
      reqLower.endsWith(`/${candLower}`) ||
      reqLower.endsWith(`:${candLower}`)
    );
  });
  if (suffixMatches.length === 1) return suffixMatches[0] ?? null;

  return null;
}

/** Matches a requested model ID against a catalog of `ModelOption` entries. */
export function matchModelOption<T extends { id: string }>(requested: string, catalog: readonly T[]): T | null {
  const exact = catalog.find((m) => m.id === requested);
  if (exact) return exact;
  const matchedId = matchWireModelId(
    requested,
    catalog.map((m) => m.id),
  );
  if (!matchedId) return null;
  return catalog.find((m) => m.id === matchedId) ?? null;
}

/**
 * Clamps a canonical Ramulus effort level to the nearest supported effort token in `supported`.
 * Returns `null` when `requested` is not a canonical effort level, when `requested` is `"auto"`
 * and `"auto"` is absent from `supported` (allowing callers to leave the default untouched), or
 * when `supported` has no mappable canonical levels.
 */
export function clampCanonicalEffort(
  requested: string,
  supported: readonly string[],
  options?: { preferHigherOnTie?: boolean },
): string | null {
  const canonical = canonicalizeEffort(requested);
  if (!canonical || !isCanonicalEffortLevel(canonical)) return null;

  const entries: Array<{ raw: string; canonical: string }> = [];
  const seenCanonical = new Set<string>();
  for (const raw of supported) {
    const norm = canonicalizeEffort(raw);
    if (!norm || seenCanonical.has(norm)) continue;
    seenCanonical.add(norm);
    entries.push({ raw, canonical: norm });
  }
  if (entries.length === 0) return null;

  const exact = entries.find((e) => e.canonical === canonical);
  if (exact) return exact.raw;

  if (canonical === "auto") return null;

  const graded = entries
    .map((e) => ({ ...e, rank: POSITIVE_GRADED_RANK[e.canonical] }))
    .filter((e): e is { raw: string; canonical: string; rank: number } => e.rank !== undefined);

  if (canonical === "on") {
    for (const preferred of ["medium", "high", "low"]) {
      const hit = graded.find((e) => e.canonical === preferred);
      if (hit) return hit.raw;
    }
    if (graded.length > 0) {
      return graded.reduce((best, cur) => (Math.abs(cur.rank - 3) < Math.abs(best.rank - 3) ? cur : best)).raw;
    }
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  if (canonical === "off") {
    if (graded.length > 0) {
      return graded.reduce((best, cur) => (cur.rank < best.rank ? cur : best)).raw;
    }
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  const targetRank = POSITIVE_GRADED_RANK[canonical];
  if (targetRank !== undefined) {
    if (graded.length > 0) {
      const preferHigher = options?.preferHigherOnTie === true;
      return graded.reduce((best, cur) => {
        const curDist = Math.abs(cur.rank - targetRank);
        const bestDist = Math.abs(best.rank - targetRank);
        if (curDist < bestDist) return cur;
        if (curDist === bestDist && (preferHigher ? cur.rank > best.rank : cur.rank < best.rank)) {
          return cur;
        }
        return best;
      }).raw;
    }
    const binaryOn = entries.find((e) => e.canonical === "on");
    if (binaryOn) return binaryOn.raw;
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  return null;
}

/** UI projections and explicit model picks share one fallback. A preview is never a write. */
export function resolveCatalogEffort(
  options: Pick<ModelOption, "efforts" | "defaultEffort"> | null | undefined,
  requested: string | null,
): string | null {
  if (!options?.efforts.length) return null;
  const { efforts, defaultEffort } = options;
  const match = (value: string | null) => {
    if (!value) return null;
    if (efforts.includes(value)) return value;
    const base = splitFastEffortToken(value).effort;
    return efforts.includes(base) ? base : clampCanonicalEffort(base, efforts);
  };
  return match(requested) ?? match(defaultEffort) ?? efforts[Math.floor((efforts.length - 1) / 2)] ?? null;
}

/** Only exact compatibility permits carrying an effort across model changes. */
export function matchCatalogEffort(efforts: readonly string[], effort: string | null | undefined): string | null {
  if (!effort || !efforts.length) return null;
  if (efforts.includes(effort)) return effort;
  const canonical = splitFastEffortToken(effort).effort;
  return efforts.includes(canonical) ? canonical : null;
}

/** Forget learned choices for one executor. Pinned defaults and orchestration remain intact. */
export function forgetExecutorSelections<T, U>(
  prefs: {
    lastExecutor: string | null;
    byExecutor: Record<string, T>;
    byModel: Record<string, U>;
    byWorkspace: Record<
      string,
      { executor: string | null; byExecutor?: Record<string, T> | undefined; updatedAt: number }
    >;
  },
  rawExec: string,
) {
  const nextByExecutor = { ...prefs.byExecutor };
  delete nextByExecutor[rawExec];
  const prefix = `${rawExec}::`;
  const nextByModel: Record<string, U> = {};
  for (const [k, v] of Object.entries(prefs.byModel)) {
    if (!k.startsWith(prefix)) nextByModel[k] = v;
  }
  const nextByWorkspace: Record<
    string,
    { executor: string | null; byExecutor?: Record<string, T>; updatedAt: number }
  > = {};
  for (const [wsId, entry] of Object.entries(prefs.byWorkspace)) {
    let wsByExec = entry.byExecutor;
    if (wsByExec && rawExec in wsByExec) {
      const trimmed = { ...wsByExec };
      delete trimmed[rawExec];
      wsByExec = Object.keys(trimmed).length > 0 ? trimmed : undefined;
    }
    const nextExec = entry.executor === rawExec ? null : entry.executor;
    if (nextExec || wsByExec) {
      nextByWorkspace[wsId] = {
        executor: nextExec,
        ...(wsByExec ? { byExecutor: wsByExec } : {}),
        updatedAt: entry.updatedAt,
      };
    }
  }
  return {
    lastExecutor: prefs.lastExecutor === rawExec ? null : prefs.lastExecutor,
    byExecutor: nextByExecutor,
    byModel: nextByModel,
    byWorkspace: nextByWorkspace,
  };
}

interface PreferenceEntry {
  model?: string | null | undefined;
  effort?: string | null | undefined;
  fast?: boolean | undefined;
}

export interface ModelPreferences {
  memoryMode?: "workspace" | "global" | "off" | undefined;
  executorDefaults?: Record<string, PreferenceEntry | undefined> | undefined;
  byExecutor?: Record<string, PreferenceEntry | undefined> | undefined;
  byWorkspace?: Record<string, { byExecutor?: Record<string, PreferenceEntry | undefined> } | undefined> | undefined;
  byModel?: Record<string, Pick<PreferenceEntry, "effort" | "fast"> | undefined> | undefined;
}

/** First applicable pin or learned choice. Restrict tier lookup to the requested model, even for an empty catalog. */
export function preferredModelSelection(
  prefs: ModelPreferences | null | undefined,
  exec: ExecutorInfo | null | undefined,
  workspaceId?: string | null,
  target?: string | null,
) {
  const key = rawExecutorKey(exec?.id);
  if (!prefs || !key || !exec) return null;
  const mode = prefs.memoryMode ?? "workspace";
  const models = exec.readiness.models;
  const match = (id: string) => matchModelOption(id, models);
  const targetId = target && (match(target)?.id ?? target);
  const candidates = [
    ["executor_default", prefs.executorDefaults?.[key]],
    [
      "workspace_memory",
      mode === "workspace" && workspaceId ? prefs.byWorkspace?.[workspaceId]?.byExecutor?.[key] : undefined,
    ],
    ["executor_memory", mode !== "off" ? prefs.byExecutor?.[key] : undefined],
  ] as const;
  for (const [source, entry] of candidates) {
    const raw = typeof entry?.model === "string" ? entry.model.trim() : "";
    if (!entry || !raw) continue;
    const option = match(raw);
    if (!option && models.length && !exec.readiness.modelsOmitted) continue;
    const model = option?.id ?? raw;
    if (targetId && targetId !== model) continue;
    return { model, ...preferredTier(exec, option, entry), source };
  }
  if (mode === "off" || !targetId) return null;
  const tier = prefs.byModel?.[`${key}::${targetId}`];
  if (!tier) return null;
  return { model: targetId, ...preferredTier(exec, match(targetId), tier), source: "executor_memory" as const };
}

function preferredTier(exec: ExecutorInfo, option: ModelOption | null, entry: PreferenceEntry) {
  const raw = typeof entry.effort === "string" ? entry.effort.trim() || null : null;
  const dynamic = exec.capabilities.modelEffortOptions && !option?.efforts.length && !option?.effortsKnown;
  const effort = !raw || !option || dynamic ? raw : resolveCatalogEffort(option, raw);
  const supported = exec.capabilities.fastTier && option?.supportsFast !== false;
  const fast = typeof entry.fast === "boolean" ? entry.fast : raw && splitFastEffortToken(raw).fast ? true : undefined;
  return { effort, fast: supported ? fast : undefined };
}
