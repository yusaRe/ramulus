// Model picker with a searchable catalog and a live reasoning-effort readout.
// On phones the slider dots are the steps, so the value stays above the finger.

import {
  type ExecutorInfo,
  type ModelOption,
  matchModelOption,
  type RuntimeModel,
  resolveCatalogEffort,
} from "@ramulus/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createStore, type StoreApi, useStore } from "zustand";
import { useHostStore, useOptionalHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecMark, Icon } from "../icons.tsx";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { MotionLabel } from "../ui/MotionLabel.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { ReloadButton, useReloadFeedback } from "../ui/ReloadButton.tsx";
import { LoadingDots, SurfacePending } from "../ui/SurfacePending.tsx";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import { catalogStatus } from "./model/catalog-status.ts";
import {
  matchCatalogEffort,
  modelHasKnownEfforts,
  modelSupportsFast,
  reasoningEffort,
  reasoningOptions,
  resolveModel,
} from "./model/composer.ts";
import {
  type EffortTier,
  effortCompactLabel,
  effortStopLabel,
  effortTierLevel,
  resolveEffortTier,
} from "./model/effort-tier.ts";
import { useActiveExecutorCatalog } from "./use-executor-catalog.ts";
import { useListScrollFade } from "./use-list-scroll-fade.ts";
import { useModelEffortOptions } from "./use-model-effort-options.ts";
import { usePickerSearch } from "./use-picker-search.ts";

export interface ModelChipProps {
  exec: ExecutorInfo;
  workspaceId: string;
  modelId: string | null;
  /** Allow returning to native selection on surfaces where null means native, not inheritance. */
  allowNativeDefault?: boolean;
  /** Historical runtime evidence is supplementary to the selection. */
  observed?: RuntimeModel | undefined;
  loading?: boolean;
  effort: string | null;
  effortShortcut?: string | undefined;
  /** Optional extra class name(s) for trigger styling outside the Composer bar. */
  className?: string | undefined;
  /** Short toolbar text only. The picker and accessible name retain the full catalog label. */
  compactLabel?: string | undefined;
  /** Preferred popover side (defaults to "top"). */
  side?: "top" | "bottom" | undefined;
  /** Preferred popover alignment (defaults to "center"). */
  align?: "start" | "center" | "end" | undefined;
  /** Initial view when opened via click ("browse" shows all models first; undefined preserves default effort-first behavior). */
  initialView?: "browse" | "effort" | undefined;
  /** Omit to hide the control. Null enables the control without overriding the native speed. */
  fast?: boolean | null;
  /** Optional custom explanation shown when Fast tier is unavailable. */
  fastDisabledReason?: string;
  /** Optional per-model tier resolver so switching between models recalls each model's remembered effort & Fast. */
  resolveTierForModel?:
    | ((
        nextModel: ModelOption,
        currentModelId: string | null,
        currentEffort: string | null,
        currentFast: boolean,
      ) => { effort: string | null; fast: boolean })
    | undefined;
  /** Pinned model, effort and Fast settings for this executor. */
  pinnedDefault?: { model: string | null; effort: string | null; fast: boolean } | null | undefined;
  /** Pin the active model + effort + Fast as this executor's default. */
  onPinDefault?: ((sel: { model: string | null; effort: string | null; fast: boolean }) => void) | undefined;
  /** Clear the pinned default for this executor so auto-memory / catalog default resumes. */
  onClearPinnedDefault?: (() => void) | undefined;
  onPick: (c: { model?: string | null; effort?: string | null; fast?: boolean }) => void;
}

export function effortLabel(t: ReturnType<typeof useT>, e: string): string {
  const label = reasoningEffort(e);
  const key = `effort.${label.trim().toLowerCase()}` as "effort.medium";
  const value = t(key);
  return value === key ? label : value;
}

/** 4-bar intensity glyph driven purely by reasoning depth (0..6); visually distinct from Fast lightning. */
function EffortMeterIcon({ level }: { level: number }) {
  const activeBars = level <= 0 ? 0 : level <= 2 ? 1 : level === 3 ? 2 : level === 4 ? 3 : 4;
  return (
    <span className="effort-meter" data-level={level} aria-hidden="true">
      {[0, 1, 2, 3].map((bar) => (
        <i key={bar} data-on={bar < activeBars ? "true" : "false"} />
      ))}
    </span>
  );
}

const GENERIC_DEFAULT_RE = /^default(?:\s*\(.*\))?$/i;

export function modelDisplayName(m: ModelOption | undefined, fallbackId: string | null, noneLabel: string): string {
  if (!m) return fallbackId ?? noneLabel;
  if (m.resolvedModel && GENERIC_DEFAULT_RE.test(m.label.trim())) return m.resolvedModel;
  return m.label || m.resolvedModel || m.id;
}

/** The composer and the read-only session preview share the catalog spelling and intensity color. */
export function modelEffortBadge(t: ReturnType<typeof useT>, m: ModelOption | undefined, effort: string | null) {
  const efforts = reasoningOptions(m)?.efforts ?? [];
  const displayEffort = matchCatalogEffort(efforts, effort) ?? effort;
  const effortIdx = displayEffort ? Math.max(0, efforts.indexOf(displayEffort)) : 0;
  const eff = displayEffort ? effortLabel(t, displayEffort) : "";
  const effCompact = displayEffort && eff ? effortCompactLabel(eff, displayEffort) : "";
  const effShort = effCompact && effCompact !== eff ? effCompact : undefined;
  const tier: EffortTier | null = displayEffort
    ? resolveEffortTier(displayEffort, effortIdx, Math.max(1, efforts.length))
    : null;
  return {
    label: eff,
    tier,
    badge: eff ? (
      <span className="ef" data-tier={tier ?? undefined} data-short={effShort}>
        <span className="ef-dot" aria-hidden="true" />
        <span className="ef-txt" aria-live="polite">
          {eff}
        </span>
      </span>
    ) : null,
  };
}

function modelSubId(m: ModelOption, displayName: string): string {
  if (m.resolvedModel && m.resolvedModel !== m.id) return `${m.id} · ${m.resolvedModel}`;
  return m.id !== displayName ? m.id : "";
}

interface OpenModelOptions {
  view?: "browse" | "effort";
  query?: string;
  anchor?: HTMLElement;
  align?: ModelChipProps["align"];
}

export interface ModelChipHandle {
  open: (options?: OpenModelOptions) => void;
}

// The overlay lives outside the chip's React subtree. Publish just the changing
// selection so the open menu keeps its own search, focus and scroll position.
type PickerSelection = Pick<ModelChipProps, "modelId" | "effort" | "pinnedDefault"> & { fast: ModelChipProps["fast"] };

export const ModelChip = forwardRef<ModelChipHandle, ModelChipProps>(function ModelChip(p, ref) {
  const overlays = useOverlays();
  const t = useT();
  const btnRef = useRef<HTMLButtonElement>(null);
  const { modelId, effort, fast, pinnedDefault } = p;
  const latestOnPickRef = useRef(p.onPick);
  latestOnPickRef.current = p.onPick;
  const menu = useRef<{
    workspace: string;
    executor: string;
    close: () => void;
    selection: StoreApi<PickerSelection>;
  } | null>(null);
  useLayoutEffect(() => {
    const open = menu.current;
    if (!open) return;
    if (open.workspace !== p.workspaceId || open.executor !== p.exec.id) {
      open.close();
      return;
    }
    open.selection.setState({ modelId, effort, fast, pinnedDefault });
  }, [p.workspaceId, p.exec.id, modelId, effort, fast, pinnedDefault]);
  useLayoutEffect(() => () => menu.current?.close(), []);
  const resolved = resolveModel(p.exec, p.modelId, p.effort);
  const m = resolved.model ?? undefined;
  // A compact snapshot can omit the catalog during reconnect. Retain only the
  // display name, never stale capabilities or another selection's settings.
  const lastName = useRef<{ workspace: string; executor: string; id: string | null; label: string } | null>(null);
  const previous = lastName.current;
  const confirmed = m ? modelDisplayName(m, null, "") : null;
  const sameSelection =
    previous?.workspace === p.workspaceId && previous.executor === p.exec.id && previous.id === p.modelId;
  useLayoutEffect(() => {
    if (confirmed) {
      lastName.current = { workspace: p.workspaceId, executor: p.exec.id, id: p.modelId, label: confirmed };
    } else if (!sameSelection) {
      lastName.current = null;
    }
  }, [p.workspaceId, p.exec.id, p.modelId, confirmed, sameSelection]);
  const loading = p.loading || p.exec.readiness.modelsOmitted || p.exec.readiness.status === "probing";
  const knownName = confirmed ?? (sameSelection ? previous.label : null);
  const probing = loading && !knownName && !p.compactLabel;
  const label = knownName ?? t(loading ? "agents.store.probing" : p.modelId ? "model.unknown" : "model.defaultBadge");
  const [preview, setPreview] = useState<string | null>(null);
  const { label: eff, tier, badge } = modelEffortBadge(t, m, preview ?? resolved.effort);
  const fastActive = p.fast !== undefined && modelSupportsFast(p.exec, m) && p.fast;
  const selectionTip = eff
    ? t(fastActive ? "model.tipFast" : "model.tip", { model: label, effort: eff, src: p.exec.name })
    : t(fastActive ? "model.tipNoEffortFast" : "model.tipNoEffort", { model: label, src: p.exec.name });
  const observed = p.observed;
  const tip = observed
    ? [
        selectionTip,
        t("model.runtime", {
          name: [observed.model, observed.effort && effortLabel(t, observed.effort)].filter(Boolean).join(" · "),
        }),
      ].join(" · ")
    : selectionTip;

  const openWith = (opts?: OpenModelOptions) => {
    const anchor = opts?.anchor ?? btnRef.current;
    if (!anchor) return;
    const align = opts?.align ?? p.align ?? "center";
    const selection = createStore<PickerSelection>(() => ({ modelId, effort, fast, pinnedDefault }));
    const closeMenu = overlays.popover(
      anchor,
      (close) => (
        <ModelPopover
          {...p}
          selection={selection}
          close={close}
          onPreview={setPreview}
          initialView={opts?.view ?? p.initialView}
          initialQuery={opts?.query}
          onPick={(c) => latestOnPickRef.current(c)}
        />
      ),
      {
        side: p.side ?? "top",
        align,
        cls: "model-pop",
        focus: false,
        lockX: align === "center",
        onClose: () => {
          if (menu.current?.selection === selection) menu.current = null;
        },
      },
    );
    menu.current = { workspace: p.workspaceId, executor: p.exec.id, selection, close: closeMenu };
  };
  useImperativeHandle(ref, () => ({ open: openWith }));

  return (
    <button
      ref={btnRef}
      type="button"
      className={p.className ? `chip model ${p.className}` : "chip model"}
      data-effort-tier={tier ?? undefined}
      data-fast={fastActive ? "true" : undefined}
      aria-haspopup="dialog"
      aria-label={tip}
      aria-busy={probing || undefined}
      data-tip={tip}
      data-kbd={p.effortShortcut}
      onClick={() => openWith()}
    >
      {probing ? <LoadingDots /> : <MotionLabel className="mn" value={p.compactLabel || label} />}
      {fastActive ? (
        <span className="chip-fast" role="img" aria-label={t("model.fastAria")}>
          <Icon name="bolt" cls="xs" />
        </span>
      ) : null}
      {badge}
      <Icon name="down" cls="xs" />
    </button>
  );
});

interface ModelPopoverProps extends ModelChipProps {
  selection: StoreApi<PickerSelection>;
  onPreview?: (effort: string | null) => void;
  close: () => void;
  initialView?: "effort" | "browse" | undefined;
  initialQuery?: string | undefined;
}

function ModelPopover(props: ModelPopoverProps) {
  const p = { ...props, ...useStore(props.selection) };
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isPhone = env.formFactor === "phone";
  const host = useHostStore();
  const liveExec = useOptionalHostTree(
    (s) => (host.executorsForWorkspace?.(p.workspaceId) ?? s.executors).find((e) => e.id === p.exec.id) ?? null,
    null,
  );
  const exec = liveExec ?? p.exec;
  const fallback = exec.readiness.catalogFallback;
  const notice = catalogStatus(fallback, t, useLocale());
  const reload = useReloadFeedback(exec.id);
  const catalog = useActiveExecutorCatalog(liveExec, true, { hydrate: true, menu: true });
  const refreshing = reload.phase === "spinning" || catalog.loading;
  const [manualFailed, setRefreshFailed] = useState(false);
  const refreshFailed = manualFailed || catalog.failed;
  const status = exec.readiness.status;
  const blocked =
    status === "needs-login"
      ? "composer.exec.needsLogin"
      : status === "not-installed"
        ? "composer.exec.notInstalled"
        : !exec.capabilities.modelCatalog || status === "unsupported"
          ? "set.agents.noCatalog"
          : null;
  const wasLive = useRef(!!liveExec);
  useEffect(() => {
    if (liveExec) wasLive.current = true;
    else if (wasLive.current) p.close();
  }, [liveExec, p.close]);
  const refreshModels = () => {
    setRefreshFailed(false);
    void reload.run(async () => {
      const updated = await host.refreshExecutorModels?.(exec.id).catch(() => null);
      const ok =
        !updated?.readiness.catalogFallback &&
        !updated?.readiness.probeFailure &&
        !!updated?.readiness.models.length &&
        (updated?.readiness.status === "ready" || updated?.readiness.status === "partial");
      if (
        ok &&
        updated.capabilities.modelEffortOptions &&
        updated.readiness.models.some((entry) => entry.id === model)
      ) {
        try {
          await native.refreshNative();
        } catch {
          setRefreshFailed(true);
          return false;
        }
      }
      // Native failures live on the projection and clear when background recovery succeeds.
      setRefreshFailed(!updated);
      return ok;
    });
  };
  const [choice, setModel] = useState(p.modelId);
  const [effort, setEffort] = useState(p.effort);
  const [fast, setFast] = useState(p.fast);
  const resolved = resolveModel(exec, choice, effort);
  const model = resolved.modelId;
  const m = resolved.model ?? undefined;
  const pinnedModel = p.pinnedDefault?.model
    ? matchModelOption(p.pinnedDefault.model, exec.readiness.models)?.id
    : null;
  const hasKnownEfforts = modelHasKnownEfforts(m);
  const dynamic = Boolean(p.workspaceId && exec.capabilities.modelEffortOptions);
  const needsDynamicFetch = Boolean(dynamic && m && !hasKnownEfforts);
  const native = useModelEffortOptions(
    p.workspaceId,
    dynamic ? exec.id : undefined,
    dynamic ? model : null,
    needsDynamicFetch,
  );
  const options = reasoningOptions(native.data ?? (needsDynamicFetch ? undefined : m));
  const effectiveModel = m && options && options !== m ? { ...m, ...options } : m;
  const fastWired = p.fast !== undefined;
  const fastSupported = fastWired && modelSupportsFast(exec, effectiveModel);
  const fastActive = fastSupported && Boolean(fast);
  const fastTip = fastSupported
    ? fastActive
      ? t("model.fastOn")
      : t("model.fastOff")
    : (p.fastDisabledReason ?? t("model.fastUnavailable"));
  const efforts = options?.efforts ?? [];
  const hasEffortView = !!m && (needsDynamicFetch || efforts.length >= 2);
  const [requestedView, setView] = useState<"effort" | "browse">(
    p.initialView === "browse" || !hasEffortView ? "browse" : "effort",
  );
  const view = hasEffortView ? requestedView : "browse";
  const [navDir, setNavDir] = useState<"forward" | "back" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [stepMeta, setStepMeta] = useState<{ seq: number; dir: "up" | "down" | "none" }>({ seq: 0, dir: "none" });
  const rangeRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { query: q, changeQuery: setQ, clearSearch, listHeight } = usePickerSearch(listRef, searchRef, p.initialQuery);
  const browseRef = useRef<HTMLDivElement>(null);
  // Write the raw choice back on tier-only changes, even when the catalog previews a concrete default.
  const modelRef = useRef(choice);
  modelRef.current = choice;
  const effortRef = useRef(effort);
  effortRef.current = effort;
  const fastRef = useRef(fast);
  fastRef.current = fast;
  const fastSupportedRef = useRef(fastSupported);
  fastSupportedRef.current = fastSupported;
  const onPickRef = useRef(p.onPick);
  onPickRef.current = p.onPick;
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  useLayoutEffect(() => {
    // A Host change invalidates any unfinished drag on the previous model.
    dragCleanupRef.current?.();
    setDragging(false);
    setModel(p.modelId);
    setEffort(p.effort);
    setFast(p.fast);
  }, [p.modelId, p.effort, p.fast]);

  const effectiveEffort = resolveCatalogEffort(options, effort) ?? "";
  const activeIndex = Math.max(0, efforts.indexOf(effectiveEffort));
  const last = efforts.length - 1;
  const ratio = last > 0 ? activeIndex / last : 0;
  const activeEffort = efforts[activeIndex] ?? null;
  const activeEffortLabel = activeEffort ? effortLabel(t, activeEffort) : "";
  const activeTier: EffortTier = resolveEffortTier(activeEffort, activeIndex, Math.max(1, efforts.length));
  const tierLevel = effortTierLevel(activeTier);

  const navigate = (next: "effort" | "browse") => {
    setNavDir(next === "browse" ? "forward" : "back");
    setView(next);
  };

  const emitSelection = (nextModel: string | null, nextEffort: string | null, nextFast: boolean | null | undefined) => {
    const includeFast =
      nextFast != null && fastWired && (Boolean(exec.capabilities.fastTier) || Boolean(p.fast) || nextFast);
    onPickRef.current({
      model: nextModel,
      effort: nextEffort,
      ...(includeFast ? { fast: nextFast } : {}),
    });
  };

  const toggleFast = () => {
    if (!fastSupportedRef.current) return;
    const nextFast = !fastRef.current;
    setFast(nextFast);
    fastRef.current = nextFast;
    emitSelection(modelRef.current, effortRef.current, nextFast);
  };

  const commitEffort = (nextValue: string | null, dir: "up" | "down" | "none", defer = false) => {
    setEffort(nextValue);
    effortRef.current = nextValue;
    const preview = defer && dragCleanupRef.current;
    // Replaying the label fade on every detent hides the live value during a swipe.
    if (preview) {
      p.onPreview?.(nextValue);
    } else {
      setStepMeta((prev) => ({ seq: prev.seq + 1, dir }));
      emitSelection(modelRef.current, nextValue, fastRef.current);
    }
  };

  const selectEffortIndex = (nextIdx: number, defer = false) => {
    const clamped = Math.min(Math.max(0, nextIdx), last);
    const nextValue = efforts[clamped] ?? null;
    if (!nextValue || clamped === activeIndex) return;
    commitEffort(nextValue, clamped > activeIndex ? "up" : "down", defer);
  };

  const beginRangeDrag = (event: React.PointerEvent<HTMLInputElement>) => {
    if (event.button !== 0 || dragCleanupRef.current) return;
    const range = event.currentTarget;
    const slider = range.parentElement;
    if (!slider) return;
    const { left, width, height } = slider.getBoundingClientRect();
    const travel = width - height;
    const start = effortRef.current;
    const pointer = event.pointerId;
    setStepMeta({ seq: 0, dir: "none" });
    setDragging(true);

    // Track the pointer between detents without rendering the catalog on every pixel.
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointer || travel <= 0) return;
      const progress = Math.max(0, Math.min(1, (e.clientX - left - height / 2) / travel));
      slider.style.setProperty("--p", String(progress));
      const next = efforts[Math.round(progress * last)];
      if (next && next !== effortRef.current) commitEffort(next, "none", true);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      slider.style.removeProperty("--p");
      dragCleanupRef.current = null;
      p.onPreview?.(null);
    };
    const finish = (e: PointerEvent | FocusEvent) => {
      if ("pointerId" in e && e.pointerId !== pointer) return;
      if ("pointerId" in e && e.type === "pointerup") move(e);
      cleanup();
      setDragging(false);
      const pending = effortRef.current;
      if (e.type !== "pointerup") {
        effortRef.current = start;
        setEffort(start);
      } else if (pending !== start && pending !== activeEffort) {
        emitSelection(modelRef.current, pending, fastRef.current);
      }
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    if (travel > 0) {
      event.preventDefault();
      if (event.isTrusted) range.setPointerCapture(pointer);
      range.focus({ preventScroll: true });
      move(event.nativeEvent);
    }
  };

  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      !needle
        ? exec.readiness.models
        : exec.readiness.models.filter((x) =>
            `${x.label} ${x.id} ${x.resolvedModel ?? ""}`.toLowerCase().includes(needle),
          ),
    [exec.readiness.models, needle],
  );
  // Measure the real one- or two-line row, including touch and enlarged typography.
  const windowed = view === "browse" && rows.length > 80;
  const rowKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    enabled: windowed,
    getItemKey: rowKey,
    getScrollElement: () => listRef.current,
    // A refresh can grow the existing list past the windowing threshold.
    initialOffset: () => listRef.current?.scrollTop ?? 0,
    estimateSize: () => 52,
    overscan: 6,
  });
  const { fade, onScroll } = useListScrollFade(listRef, `${view}:${rows.length}:${needle}`);
  const selectedRowIdx = useMemo(() => {
    const idx = rows.findIndex((x) => x.id === model);
    return Math.max(idx, 0);
  }, [rows, model]);
  const [focusedId, setFocusedId] = usePickerCursor(rows[selectedRowIdx]?.id ?? null, null);
  const focusIdx = focusedId === null ? -1 : rows.findIndex((row) => row.id === focusedId);
  // Position once per visit or search. A catalog refresh can move the checked
  // row while the user is reading elsewhere in the list.
  const positionedQuery = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (view !== "browse" || !listRef.current) {
      positionedQuery.current = null;
      return;
    }
    if (positionedQuery.current === needle) return;
    // Wait for the full list before consuming the initial selection reveal.
    if (!needle && (exec.readiness.modelsOmitted || !rows.length)) return;
    positionedQuery.current = needle;
    if (needle || selectedRowIdx === 0) {
      listRef.current.scrollTop = 0;
    } else if (windowed) {
      virtualizer.scrollToIndex(selectedRowIdx, { align: "center" });
    } else {
      listRef.current.querySelector<HTMLElement>('[aria-checked="true"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [view, selectedRowIdx, needle, windowed, virtualizer, exec.readiness.modelsOmitted, rows.length]);

  const pickModelRef = useRef<(x: ModelOption) => void>(() => {});
  const pickModel = (x: ModelOption) => {
    const nextFastSupported = fastWired && modelSupportsFast(exec, x);
    let keep: string | null;
    let nextFast: boolean;
    const xKnown = modelHasKnownEfforts(x);
    const xNeedsFetch = Boolean(dynamic && !xKnown);
    if (p.resolveTierForModel) {
      const resolved = p.resolveTierForModel(x, modelRef.current, effortRef.current, Boolean(fastRef.current));
      keep = resolved.effort;
      nextFast = nextFastSupported && resolved.fast;
    } else {
      keep = xNeedsFetch
        ? x.id === model
          ? effort
          : null
        : resolveCatalogEffort(x, matchCatalogEffort(x.efforts, effort));
      nextFast = nextFastSupported && Boolean(fastRef.current);
    }
    setModel(x.id);
    setEffort(keep);
    setFast(nextFast);
    modelRef.current = x.id;
    effortRef.current = keep;
    fastRef.current = nextFast;
    fastSupportedRef.current = nextFastSupported;
    setStepMeta({ seq: 0, dir: "none" });
    emitSelection(x.id, keep, nextFast);
    if (xNeedsFetch || x.efforts.length >= 2) navigate("effort");
    else p.close();
  };
  pickModelRef.current = pickModel;

  // Keep keyboard focus inside the active popover view so the trigger chip does not hold a stuck focus ring.
  // Suppress autoFocus on virtual keyboards so browsing models does not pop the soft keyboard unexpectedly.
  useEffect(() => {
    if (isVirtualKb) return;
    if (view === "effort" && last > 0) {
      rangeRef.current?.focus({ preventScroll: true });
    } else if (view === "browse") {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [view, last, isVirtualKb]);

  // Handle keyboard navigation and staged Escape inside the model browser before OverlayProvider's document-capture handler.
  useEffect(() => {
    if (view !== "browse") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (browseRef.current && e.target instanceof Node && !browseRef.current.contains(e.target)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!rows.length) return;
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next = focusIdx < 0 && delta < 0 ? rows.length - 1 : (focusIdx + delta + rows.length) % rows.length;
        setFocusedId(rows[next]?.id ?? null);
        if (windowed) virtualizer.scrollToIndex(next);
        else listRef.current?.querySelectorAll<HTMLElement>(".mi.opt")[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && rows[focusIdx]) {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("mv-row")) return;
        e.preventDefault();
        pickModelRef.current(reasoningOptions(rows[focusIdx] as ModelOption));
      } else if (e.key === "Escape") {
        if (q) {
          e.preventDefault();
          e.stopPropagation();
          setQ("");
        } else if (hasEffortView) {
          e.preventDefault();
          e.stopPropagation();
          setNavDir("back");
          setView("effort");
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [view, q, setQ, hasEffortView, rows, focusIdx, setFocusedId, windowed, virtualizer]);

  const renderRow = (row: ModelOption, idx: number) => {
    const x = reasoningOptions(row);
    const checked = x.id === model;
    const highlighted = idx === focusIdx;
    const display = modelDisplayName(x, x.id, t("model.none"));
    const subId = modelSubId(x, display);
    return (
      <button
        key={x.id}
        type="button"
        className="mi opt mv-row"
        role="menuitemradio"
        aria-checked={checked}
        aria-posinset={idx + 1}
        aria-setsize={rows.length}
        data-active={highlighted ? "true" : undefined}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse" && idx !== focusIdx) setFocusedId(x.id);
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) setFocusedId(x.id);
        }}
        onClick={() => pickModel(x)}
      >
        <span className="ot">
          <span className="mv-row-top">
            <b>{display}</b>
            {pinnedModel === x.id ? (
              <span className="mv-def-pill is-pinned">{t("model.pinnedBadge")}</span>
            ) : x.isDefault ? (
              <span className="mv-def-pill">{t("model.defaultBadge")}</span>
            ) : null}
          </span>
          {subId || x.efforts.length >= 2 ? (
            <small className="mv-row-sub">
              {subId ? <span className="mv-row-id">{subId}</span> : null}
              {x.efforts.length >= 2 ? (
                <span className="mv-pips" aria-hidden="true">
                  {x.efforts.map((ef, ei) => (
                    <i key={ef} data-tier={resolveEffortTier(ef, ei, x.efforts.length)} />
                  ))}
                </span>
              ) : null}
            </small>
          ) : null}
        </span>
        <Icon name="check" cls="sm ck" />
      </button>
    );
  };

  const fastButton = (
    <span className="tipwrap" data-tip={fastTip}>
      <button
        type="button"
        className="ibtn effort-fast"
        disabled={!fastSupported}
        aria-label={t("model.fastAria")}
        aria-pressed={fastActive}
        onClick={toggleFast}
      >
        <Icon name="bolt" />
      </button>
    </span>
  );

  const currentEffectiveEffort = activeEffort ?? effort ?? null;
  const isCurrentPinned = Boolean(
    p.pinnedDefault &&
      pinnedModel === model &&
      (p.pinnedDefault.effort ?? null) === currentEffectiveEffort &&
      Boolean(p.pinnedDefault.fast) === Boolean(fastActive),
  );
  const canClearPin = isCurrentPinned && !!p.onClearPinnedDefault;
  const pinLabel = canClearPin ? t("model.clearPinnedDefault") : t("model.pinDefault", { exec: exec.name });
  const pinButton =
    p.onPinDefault && m && model ? (
      <button
        type="button"
        className="ibtn mv-pin"
        aria-label={pinLabel}
        aria-pressed={isCurrentPinned}
        data-tip={pinLabel}
        onClick={() => {
          if (canClearPin) p.onClearPinnedDefault?.();
          else p.onPinDefault?.({ model, effort: currentEffectiveEffort, fast: Boolean(fastActive) });
          p.close();
        }}
      >
        <Icon name="pin" />
      </button>
    ) : null;

  // Keep both actions with the model they affect, including when the browser
  // is filtered or the selected model has no reasoning controls.
  const showFast = view === "effort" || (fastWired && exec.capabilities.fastTier);
  const modelLabel = modelDisplayName(m, null, t(model ? "model.unknown" : "model.none"));
  const modelTitle = m?.resolvedModel ? `${modelLabel} (${m.resolvedModel})` : modelLabel;
  const modelCount = exec.readiness.modelCount ?? exec.readiness.models.length;
  const identity = (
    <>
      <span className="mv-trigger-mark">
        <ExecMark executor={exec.id} />
      </span>
      <span className="mv-trigger-meta">
        <span className="mv-trigger-head">
          <span className="mv-trigger-name">{modelLabel}</span>
          {view === "effort" ? <Icon name="chev" cls="xs mv-trigger-go" /> : null}
        </span>
        <span className="mv-trigger-sub">
          <span className="ell">{exec.name}</span>
          {view === "effort" && modelCount > 1 ? (
            <span className="mv-switch-hint">
              <span aria-hidden="true">·</span> {t("model.switch")}
            </span>
          ) : null}
          {choice !== null && m?.isDefault ? <span className="mv-def-pill">{t("model.defaultBadge")}</span> : null}
        </span>
      </span>
    </>
  );
  const selection = (
    <div className="mv-selection">
      {view === "effort" ? (
        <button
          type="button"
          className="mv-trigger"
          aria-label={[t("model.switch"), modelLabel, exec.name, m?.isDefault ? t("model.defaultBadge") : null]
            .filter(Boolean)
            .join(" · ")}
          onClick={() => navigate("browse")}
          title={modelTitle}
        >
          {identity}
        </button>
      ) : (
        <div className="mv-selected" title={modelTitle}>
          {identity}
        </div>
      )}
      {showFast ? fastButton : null}
      {pinButton}
    </div>
  );

  if (view === "effort") {
    const defaultEffort = options?.defaultEffort ? resolveCatalogEffort(options, null) : null;
    const canReset = !!defaultEffort && !!activeEffort && activeEffort !== defaultEffort;

    return (
      <div className="model-view" data-view="effort" data-nav={navDir ?? undefined} data-tier={activeTier}>
        {selection}

        {notice ? (
          <div className="mv-catalog-status" role="status">
            {notice}
          </div>
        ) : null}

        <div
          className="effort-panel"
          data-tier={activeTier}
          data-level={tierLevel}
          data-dragging={dragging ? "true" : undefined}
          style={{ "--p": ratio } as CSSProperties}
        >
          <div className="effort-section-head">
            <span className="effort-title">
              <EffortMeterIcon level={tierLevel} />
              <span>{t("model.effort")}</span>
            </span>
            {activeEffort ? (
              <span className="effort-badge" data-tier={activeTier}>
                <span key={stepMeta.seq} className="effort-badge-val" data-dir={stepMeta.dir}>
                  {activeEffortLabel}
                </span>
              </span>
            ) : null}
            {canReset ? (
              <button
                type="button"
                className="effort-reset"
                aria-label={t("model.reset")}
                data-tip={t("model.reset")}
                onClick={() => {
                  const defIdx = defaultEffort ? efforts.indexOf(defaultEffort) : -1;
                  if (defIdx >= 0) selectEffortIndex(defIdx);
                  else commitEffort(defaultEffort, "none");
                }}
              >
                <Icon name="reset" cls="xs" />
                <span>{t("model.resetShort")}</span>
              </button>
            ) : defaultEffort ? (
              <span className="effort-default-tag" title={t("model.defaultAt")}>
                <Icon name="check" cls="xs" />
                <span>{t("model.defaultAt")}</span>
              </span>
            ) : null}
          </div>

          {native.pending ? (
            <div className="effort-skeleton" role="status" aria-label={t("model.effortsLoading")}>
              <span className="sr">{t("model.effortsLoading")}</span>
              <div className="skel effort-skel-track" />
              {!isPhone ? (
                <div className="effort-skel-stops" aria-hidden="true">
                  <span className="skel" />
                  <span className="skel" />
                  <span className="skel" />
                  <span className="skel" />
                </div>
              ) : null}
            </div>
          ) : null}

          {native.error ? (
            <div className="effort-error" role="alert">
              <Icon name="info" cls="xs" />
              <span className="grow">{native.error}</span>
              <button className="btn xs" type="button" onClick={native.retry}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}

          {last > 0 ? (
            <div
              className="effort-control"
              data-dense={efforts.length >= 6 ? "true" : undefined}
              style={{ "--effort-count": efforts.length } as CSSProperties}
            >
              <div className="effort-slider">
                <span className="effort-track-bg" aria-hidden="true" />
                <i className="effort-fill" aria-hidden="true">
                  <i className="effort-flow" />
                  <i className="effort-sheen" />
                  {!isPhone && (activeTier === "max" || activeTier === "xhigh") ? (
                    <span className="effort-sparks" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : null}
                </i>
                <span className="effort-dots" aria-hidden="true">
                  {efforts.map((e, n) => (
                    <i
                      key={e}
                      style={{ left: `${(n / last) * 100}%` }}
                      data-on={String(n <= activeIndex)}
                      data-current={String(n === activeIndex)}
                      data-default={String(e === defaultEffort)}
                    />
                  ))}
                </span>
                {!isPhone && stepMeta.seq > 0 ? (
                  <span key={stepMeta.seq} className="effort-ripple" data-tier={activeTier} aria-hidden="true" />
                ) : null}
                <i className="effort-thumb" aria-hidden="true">
                  <i
                    key={stepMeta.seq}
                    className="effort-thumb-core"
                    data-pop={stepMeta.seq > 0 ? "true" : undefined}
                  />
                </i>
                <input
                  ref={rangeRef}
                  type="range"
                  className="effort-range"
                  min={0}
                  max={last}
                  step={1}
                  value={activeIndex}
                  aria-label={t("model.effort")}
                  aria-valuetext={activeEffortLabel}
                  onPointerDown={beginRangeDrag}
                  onChange={(e) => selectEffortIndex(Number(e.target.value), true)}
                />
              </div>

              {!isPhone ? (
                <fieldset className="effort-stops" aria-label={t("model.effort")}>
                  {efforts.map((e, n) => {
                    const full = effortLabel(t, e);
                    const display = effortStopLabel(full, e, efforts.length);
                    const isShortened = display !== full;
                    const stopTier = resolveEffortTier(e, n, efforts.length);
                    const isCurrent = n === activeIndex;
                    const isDefault = e === defaultEffort;
                    return (
                      <button
                        key={e}
                        type="button"
                        className="effort-stop"
                        data-active={isCurrent ? "true" : undefined}
                        data-default={isDefault ? "true" : undefined}
                        data-shortened={isShortened ? "true" : undefined}
                        data-tier={stopTier}
                        aria-label={isShortened ? full : undefined}
                        aria-pressed={isCurrent}
                        title={isDefault ? `${full} · ${t("model.defaultBadge")}` : full}
                        onClick={() => selectEffortIndex(n)}
                      >
                        <span className="effort-stop-lbl">{display}</span>
                        {isDefault ? <span className="effort-stop-def" aria-hidden="true" /> : null}
                      </button>
                    );
                  })}
                </fieldset>
              ) : null}
            </div>
          ) : null}

          {needsDynamicFetch && !native.pending && !native.error && efforts.length < 2 ? (
            <p className="empty-note">{t("model.noEfforts")}</p>
          ) : null}
        </div>
      </div>
    );
  }

  const emptyCatalog = !exec.readiness.models.length;
  const canUseDefault = emptyCatalog && !blocked && (status === "ready" || status === "partial");
  const emptyMessage =
    !emptyCatalog && needle
      ? "model.noMatch"
      : (blocked ??
        (refreshing || status === "probing"
          ? "common.loading"
          : !catalog.active && liveExec
            ? "changes.offline"
            : canUseDefault
              ? "model.emptyDefault"
              : "model.empty"));
  const canClearOverrides = p.allowNativeDefault && !blocked && (choice !== null || !!effort || !!fast);
  const clearOverrides = () => {
    emitSelection(null, null, false);
    p.close();
  };
  const canRetryEmpty =
    canUseDefault && catalog.active && !refreshing && !refreshFailed && !exec.readiness.probeFailure;

  return (
    <div ref={browseRef} className="model-view" data-view="browse" data-nav={navDir ?? undefined}>
      <div className="mv-head">
        {hasEffortView ? (
          <button
            type="button"
            className="ibtn"
            aria-label={t("model.effort")}
            data-tip={t("model.effort")}
            onClick={() => navigate("effort")}
          >
            <Icon name="left" cls="sm" />
          </button>
        ) : null}
        <h3>{t("model.selectTitle")}</h3>
        <span className="mv-exec-tag">
          <ExecMark executor={exec.id} />
          <span className="ell" title={exec.name}>
            {exec.name}
          </span>
          <span className="mv-exec-count">
            {t("model.count", { count: exec.readiness.modelCount ?? exec.readiness.models.length })}
          </span>
        </span>
        {canClearOverrides && !emptyCatalog ? (
          <button
            type="button"
            className="ibtn"
            aria-label={t("model.useAgentDefault")}
            data-tip={t("model.useAgentDefault")}
            onClick={clearOverrides}
          >
            <Icon name="undo" cls="sm" />
          </button>
        ) : null}
        {host.refreshExecutorModels && !blocked ? (
          <ReloadButton
            phase={refreshing ? "spinning" : reload.phase}
            disabled={refreshing}
            label={t("model.refresh")}
            busyLabel={t("right.refreshing")}
            doneLabel={t("right.refreshed")}
            onClick={refreshModels}
          />
        ) : null}
      </div>

      <div className="input-wrap mv-search">
        <Icon name="search" cls="sm" />
        <input
          ref={searchRef}
          value={q}
          placeholder={t("model.search")}
          aria-label={t("model.search")}
          onChange={(e) => {
            setQ(e.target.value);
            setFocusedId(undefined);
          }}
        />
        {q ? (
          <button
            type="button"
            className="mv-clear"
            aria-label={t("model.clearSearch")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={clearSearch}
          >
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
      </div>

      {!blocked && !refreshing && (notice || refreshFailed || exec.readiness.probeFailure || status === "error") ? (
        <div
          className="mv-catalog-status"
          role={refreshFailed || exec.readiness.probeFailure || fallback?.reason === "failed" ? "alert" : "status"}
        >
          <Icon name="info" cls="sm" />
          <span>{refreshFailed || !notice ? t("changes.refreshFailed") : notice}</span>
          {refreshFailed || !fallback || fallback.reason === "failed" || fallback.reason === "empty" ? (
            <button type="button" className="link-btn" onClick={refreshModels}>
              {t("common.retry")}
            </button>
          ) : null}
        </div>
      ) : null}
      <div
        ref={listRef}
        style={{ height: listHeight }}
        className="mv-list"
        data-fade-top={fade.top}
        data-fade-bottom={fade.bottom}
        onScroll={onScroll}
        role="radiogroup"
        aria-label={t("model.label")}
        aria-busy={refreshing}
      >
        {windowed ? (
          <div className="mv-window" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={item.key}
                  ref={virtualizer.measureElement}
                  data-index={item.index}
                  className="mv-window-row"
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  {renderRow(row, item.index)}
                </div>
              );
            })}
          </div>
        ) : (
          rows.map(renderRow)
        )}
        {rows.length ? null : (
          <div className="mv-empty">
            {emptyMessage === "common.loading" ? (
              <SurfacePending variant="lines" />
            ) : (
              <span role="status">{t(emptyMessage)}</span>
            )}
            {canClearOverrides && canUseDefault ? (
              <button type="button" className="link-btn" onClick={clearOverrides}>
                {t("model.useAgentDefault")}
              </button>
            ) : null}
            {canRetryEmpty ? (
              <button type="button" className="link-btn" onClick={refreshModels}>
                {t("common.retry")}
              </button>
            ) : null}
            {q ? (
              <button type="button" className="link-btn" onMouseDown={(e) => e.preventDefault()} onClick={clearSearch}>
                {t("model.clearSearch")}
              </button>
            ) : null}
          </div>
        )}
      </div>

      {m && !hasEffortView && (showFast || pinButton) ? selection : null}
    </div>
  );
}
