// Compact Unified 2-Tab Session Setup Studio Popover (Suite · Profile):
// Sleek Tier-4 frosted-glass panel (auto-upgraded to BottomSheet on mobile) with calibrated
// micro-proportions, gliding segmented controls, smooth CSS-grid inline preview drawers,
// directional pane transitions, interruptible height morphing, and full keyboard navigation.
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./new-agent-orchestration.css";
import type {
  ExecutorId,
  LibraryEntry,
  ProfilePackage,
  RoutingSource,
  SuiteCategory,
  SuitePreview,
} from "@ramulus/core";
import {
  type CSSProperties,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { localizeBuiltinSuiteMeta } from "../destinations/library/builtin-l10n.ts";
import { useOptionalHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { ShellContext } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import {
  archetypeIcon,
  type DraftOrchSelection,
  type GroupedProfileChoices,
  openLibrarySection,
  type ProfileChoice,
  profileIcon,
  resolveDraftOrchState,
  resolveProfileChoices,
  routingSourceLabel,
  SUITE_CATEGORIES,
  type SuiteChoice,
  suiteCategoryLabel,
  suiteCategoryShortLabel,
  suiteEmblemIcon,
  suiteModeLabel,
  suiteShortTitle,
} from "./DraftOrchPickers.tsx";
import { useListScrollFade } from "./use-list-scroll-fade.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

export type OrchStudioTab = "suite" | "profile";

const SUITE_SEARCH_THRESHOLD = 8;
const PROFILE_SEARCH_THRESHOLD = 6;
const HEIGHT_MORPH_MS = 230;
const HEIGHT_MORPH_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";

function isSlugDistinct(displayTitle: string, slug: string): boolean {
  const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
  return norm(displayTitle) !== norm(slug);
}

export function applySuiteCascade(opts: {
  current: DraftOrchSelection;
  nextSuiteName: string | null;
  suites: readonly SuiteChoice[];
  profilesCatalog: readonly ProfilePackage[] | null | undefined;
  library: readonly LibraryEntry[];
}): DraftOrchSelection {
  const { current, nextSuiteName, suites, profilesCatalog, library } = opts;
  const curSuite = current.suite ? (suites.find((s) => s.name === current.suite) ?? null) : null;
  const curProfiles = resolveProfileChoices({
    activeSuite: curSuite,
    catalog: profilesCatalog,
    library,
  });
  const nextSuite = nextSuiteName ? (suites.find((s) => s.name === nextSuiteName) ?? null) : null;

  let nextProfile: string | null = null;
  if (nextSuiteName === null && current.profile) {
    const stillStandalone =
      curProfiles.customProfiles.some((x) => x.name === current.profile) ||
      curProfiles.builtinProfiles.some((x) => x.name === current.profile);
    nextProfile = stillStandalone ? current.profile : null;
  } else if (nextSuite && current.profile) {
    const inNextSuite = nextSuite.profiles.some((x) => x.name === current.profile);
    nextProfile = inNextSuite && current.profile !== nextSuite.entryProfile ? current.profile : null;
  }

  return {
    suite: nextSuiteName,
    profile: nextProfile,
  };
}

/* ── Compact Gliding Category Filter Rail ─────────────────────────────────── */

function SuiteCategoryRail({
  categories,
  value,
  onChange,
}: {
  categories: readonly SuiteCategory[];
  value: SuiteCategory | "all";
  onChange: (next: SuiteCategory | "all") => void;
}) {
  const t = useT();
  const barRef = useRef<HTMLFieldSetElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const hasMeasuredRef = useRef(false);
  const [thumb, setThumb] = useState<{ x: number; w: number; animate: boolean } | null>(null);
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });

  const items = useMemo(() => ["all", ...categories] as const, [categories]);

  const syncFade = useCallback(() => {
    const el = barRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const syncThumb = useCallback(
    (animate: boolean) => {
      const btn = btnRefs.current[value];
      if (!btn) return;
      const x = btn.offsetLeft;
      const w = btn.offsetWidth;
      if (w <= 0) return;
      setThumb((prev) => (prev && prev.x === x && prev.w === w && prev.animate === animate ? prev : { x, w, animate }));
    },
    [value],
  );

  useLayoutEffect(() => {
    const shouldAnimate = hasMeasuredRef.current && !prefersReducedMotion();
    syncThumb(shouldAnimate);
    hasMeasuredRef.current = true;
    syncFade();
    const btn = btnRefs.current[value];
    if (btn && shouldAnimate && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
    }
  }, [syncThumb, syncFade, value]);

  useEffect(() => {
    const el = barRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncThumb(false);
      syncFade();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncThumb, syncFade]);

  return (
    <fieldset
      ref={barRef}
      className="suite-cat-bar is-compact"
      aria-label={t("draft.orch.suite.title")}
      data-fade-left={fade.left ? "true" : "false"}
      data-fade-right={fade.right ? "true" : "false"}
      onScroll={syncFade}
    >
      <div className="suite-cat-track">
        {thumb ? (
          <span
            className="suite-cat-thumb"
            aria-hidden="true"
            data-animate={thumb.animate ? "true" : "false"}
            style={{
              width: `${thumb.w}px`,
              transform: `translate3d(${thumb.x}px, 0, 0)`,
            }}
          />
        ) : null}
        {items.map((cat) => {
          const active = value === cat;
          const fullLabel = suiteCategoryLabel(t, cat);
          const shortLabel = suiteCategoryShortLabel(t, cat);
          return (
            <button
              key={cat}
              ref={(node) => {
                btnRefs.current[cat] = node;
              }}
              type="button"
              className={`suite-cat-pill is-compact${active ? " is-active" : ""}`}
              aria-pressed={active}
              aria-label={fullLabel}
              data-tip={shortLabel !== fullLabel ? fullLabel : undefined}
              onClick={() => onChange(cat)}
            >
              <span>{shortLabel}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/* ── Compact Inline Suite Preview Drawer ──────────────────────────────────── */

function SuiteInlineDrawer({
  suite,
  preview,
  previewLoading,
  canManageLibrary,
  onAdjustRouting,
  onViewSuite,
  onSelectStarter,
}: {
  suite: SuiteChoice;
  preview: SuitePreview | null;
  previewLoading: boolean;
  canManageLibrary: boolean;
  onAdjustRouting: () => void;
  onViewSuite: () => void;
  onSelectStarter?: ((suiteName: string, prompt: string) => void) | undefined;
}) {
  const t = useT();
  const locMeta = localizeBuiltinSuiteMeta(suite, t);
  const starters = (locMeta.starters ?? []).slice(0, 2);
  const displayTitle = suiteShortTitle(t, suite.name);
  const showSlug = isSlugDistinct(displayTitle, suite.name);

  const policyBits: string[] = [];
  if (suite.worktreePolicy === "parallel-writes-require-worktree") {
    policyBits.push(t("draft.orch.suite.worktreeReq"));
  }
  if (suite.hasHumanGate) {
    policyBits.push(t("library.suite.policy.humanGate"));
  }
  if (suite.isCrossHost) {
    policyBits.push(t("library.suite.policy.crossHost"));
  }

  const rosterRows = preview
    ? preview.roles.map((r) => ({
        role: r.role,
        archetype: r.archetype,
        executor: r.resolvedExecutor,
        heterogeneousWith: r.heterogeneousWith,
        degradedReason: r.degradedReason,
        routingSource: r.routingSource,
        routingReason: r.routingReason,
        isEntry: r.isEntry,
      }))
    : suite.profiles.map((p) => ({
        role: p.name,
        archetype: p.archetype ?? null,
        executor: p.executor ?? null,
        heterogeneousWith: p.preferHeterogeneousFrom?.[0] ?? null,
        degradedReason: null as string | null,
        routingSource: null as RoutingSource | null,
        routingReason: null as string | null,
        isEntry: p.name === suite.entryProfile,
      }));

  return (
    <div className="suite-inline-preview">
      <div className="suite-inline-meta">
        <span className="op-pill is-mode">{suiteModeLabel(t, suite.mode)}</span>
        <span className="suite-inline-entry">{t("draft.orch.suite.entryMeta", { name: suite.entryProfile })}</span>
        {showSlug ? <span className="suite-inline-slug mono">{suite.name}</span> : null}
        {policyBits.slice(0, 2).map((bit) => (
          <span key={bit} className="suite-inline-tag">
            {bit}
          </span>
        ))}
      </div>

      {previewLoading && !preview ? (
        <div className="suite-pv-loading">
          <SurfacePending variant="lines" labelKey="draft.orch.suite.previewLoading" />
        </div>
      ) : (
        <div className="suite-inline-roster" data-live={preview ? "true" : "false"}>
          {rosterRows.map((row, index) => {
            const tip =
              row.routingSource && row.routingReason
                ? t("orch.card.routingTip", {
                    source: routingSourceLabel(t, row.routingSource),
                    reason: row.routingReason,
                  })
                : undefined;
            const chipStyle = { "--chip-i": Math.min(index, 6) } as CSSProperties;
            return (
              <span
                key={row.role}
                className={`suite-inline-chip${row.isEntry ? " is-entry" : ""}`}
                data-archetype={row.archetype ?? undefined}
                style={chipStyle}
                title={tip}
              >
                <span className="suite-inline-chip-ic" aria-hidden="true">
                  <Icon name={archetypeIcon(row.archetype)} cls="xs" />
                </span>
                <span className="suite-inline-chip-name">{row.role}</span>
                {row.heterogeneousWith ? (
                  <span
                    className="suite-inline-badge is-ok"
                    title={t("orch.card.heterogeneous", { role: row.heterogeneousWith })}
                  >
                    {t("draft.orch.formation.heteroBadge")}
                  </span>
                ) : null}
                {row.degradedReason ? (
                  <span className="suite-inline-badge is-warn" title={row.degradedReason}>
                    {t("draft.orch.formation.degradedBadge")}
                  </span>
                ) : null}
                {row.executor ? (
                  <span className="suite-inline-exec" title={row.executor}>
                    <ExecLogo executor={row.executor} />
                  </span>
                ) : null}
              </span>
            );
          })}
        </div>
      )}

      {onSelectStarter && starters.length > 0 ? (
        <div className="suite-inline-starters">
          {starters.map((st) => (
            <button
              key={st.label}
              type="button"
              className="suite-starter-btn is-compact"
              onClick={() => onSelectStarter(suite.name, st.prompt)}
            >
              <Icon name="spark" cls="xs" />
              <span className="suite-starter-label ell">{st.label}</span>
              <Icon name="arrowR" cls="xs" />
            </button>
          ))}
        </div>
      ) : null}

      {canManageLibrary ? (
        <div className="suite-inline-links">
          <button type="button" className="suite-pv-link" onClick={onAdjustRouting}>
            <Icon name="sliders" cls="xs" />
            <span>{t("draft.orch.suite.adjustRouting")}</span>
          </button>
          <button type="button" className="suite-pv-link" onClick={onViewSuite}>
            <span>{t("draft.orch.suite.openDetail")}</span>
            <Icon name="arrowR" cls="xs" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ── Tab 1: Suite Pane ────────────────────────────────────────────────────── */

function SuiteTabPane({
  suites,
  selected,
  loading,
  workspaceId,
  parentExecutor,
  canManageLibrary,
  slideDir,
  onBeforeHeightChange,
  onSelect,
  onSelectStarter,
  onAdjustRouting,
  onViewSuite,
}: {
  suites: readonly SuiteChoice[];
  selected: string | null;
  loading: boolean;
  workspaceId?: string | null | undefined;
  parentExecutor?: string | null | undefined;
  canManageLibrary: boolean;
  slideDir?: "from-left" | "from-right" | undefined;
  onBeforeHeightChange?: (() => void) | undefined;
  onSelect: (name: string | null) => void;
  onSelectStarter?: ((suiteName: string, prompt: string) => void) | undefined;
  onAdjustRouting: () => void;
  onViewSuite: (name: string) => void;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const librarySettings = useOptionalHostTree((s) => s.librarySettings, undefined);
  const [q, setQ] = useState("");
  const [catFilter, setCatFilter] = useState<SuiteCategory | "all">("all");
  const [filterSeq, setFilterSeq] = useState(0);
  const [expandedSuite, setExpandedSuite] = useState<string | null>(selected);
  const [previewBySuite, setPreviewBySuite] = useState<Record<string, SuitePreview>>({});
  const [previewLoadingSuite, setPreviewLoadingSuite] = useState<string | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rowWrapRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    setExpandedSuite(selected);
  }, [selected]);

  const distinctCategories = useMemo(() => {
    const present = new Set<SuiteCategory>();
    for (const s of suites) present.add(s.category);
    return SUITE_CATEGORIES.filter((c) => present.has(c));
  }, [suites]);

  const showSearch = suites.length >= SUITE_SEARCH_THRESHOLD;
  const showCategories = distinctCategories.length >= 2;
  const needle = q.trim().toLowerCase();

  const filtered = useMemo(() => {
    return suites.filter((s) => {
      if (catFilter !== "all" && s.category !== catFilter) return false;
      if (!needle) return true;
      const loc = localizeBuiltinSuiteMeta(s, t);
      return [
        s.name,
        suiteShortTitle(t, s.name),
        s.description,
        s.whenToUse ?? "",
        loc.description,
        loc.whenToUse ?? "",
        s.category,
        suiteCategoryLabel(t, s.category),
        suiteCategoryShortLabel(t, s.category),
        s.mode,
        suiteModeLabel(t, s.mode),
        s.entryProfile,
        ...s.profiles.map((p) => p.name),
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [suites, catFilter, needle, t]);

  const customSuites = useMemo(() => filtered.filter((s) => s.source === "library"), [filtered]);
  const builtinSuites = useMemo(() => filtered.filter((s) => s.source !== "library"), [filtered]);
  const showVanilla =
    catFilter === "all" &&
    (!needle ||
      `${t("draft.vanilla")} ${t("draft.orch.vanillaTitle")} ${t("draft.orch.vanillaShort")} ${t("draft.orch.suite.vanillaDesc")}`
        .toLowerCase()
        .includes(needle));

  const flatIds = useMemo(() => {
    const out: Array<string | null> = [];
    if (showVanilla) out.push(null);
    for (const s of customSuites) out.push(s.name);
    for (const s of builtinSuites) out.push(s.name);
    return out;
  }, [showVanilla, customSuites, builtinSuites]);

  const selectedIdx = useMemo(() => {
    const idx = flatIds.indexOf(selected);
    return idx >= 0 ? idx : flatIds.length > 0 ? 0 : -1;
  }, [flatIds, selected]);

  const [focusIdx, setFocusIdx] = usePickerCursor(selectedIdx, -1);

  const hostClient = api?.host?.client;
  const routingKey = JSON.stringify(librarySettings?.capabilityRouting ?? null);
  const prevRoutingKeyRef = useRef(routingKey);

  useEffect(() => {
    if (prevRoutingKeyRef.current !== routingKey) {
      prevRoutingKeyRef.current = routingKey;
      setPreviewBySuite({});
    }
  }, [routingKey]);

  const previewCacheRef = useRef<Record<string, SuitePreview>>({});
  const prevCacheScopeRef = useRef<string>("");
  const cacheScopeKey = `${routingKey}\0${workspaceId ?? ""}\0${parentExecutor ?? ""}`;
  if (prevCacheScopeRef.current !== cacheScopeKey) {
    prevCacheScopeRef.current = cacheScopeKey;
    previewCacheRef.current = {};
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch Host suite preview when capabilityRouting changes
  useEffect(() => {
    if (!expandedSuite || !hostClient?.previewSuite) {
      setPreviewLoadingSuite(null);
      return;
    }
    const targetSuite = expandedSuite;
    if (previewCacheRef.current[targetSuite]) {
      setPreviewLoadingSuite(null);
      return;
    }
    const controller = new AbortController();
    setPreviewLoadingSuite(targetSuite);
    void hostClient
      .previewSuite(
        targetSuite,
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(parentExecutor ? { parentExecutor: parentExecutor as ExecutorId } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) {
          previewCacheRef.current = { ...previewCacheRef.current, [targetSuite]: res };
          setPreviewBySuite((prev) => ({ ...prev, [targetSuite]: res }));
          setPreviewLoadingSuite((cur) => (cur === targetSuite ? null : cur));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewLoadingSuite((cur) => (cur === targetSuite ? null : cur));
        }
      });
    return () => controller.abort();
  }, [expandedSuite, hostClient, workspaceId, parentExecutor, routingKey]);

  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollExpandedIntoView = useCallback((suiteName: string | null) => {
    if (scrollTimerRef.current !== null) {
      clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = null;
    }
    if (!suiteName) return;
    const scrollNow = () => {
      const wrap = rowWrapRefs.current[suiteName];
      if (wrap && typeof wrap.scrollIntoView === "function") {
        wrap.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
    };
    requestAnimationFrame(scrollNow);
    if (!prefersReducedMotion()) {
      // Re-align once the 230ms CSS-grid drawer finishes unfolding so bottom links stay fully visible.
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        scrollNow();
      }, 240);
    }
  }, []);

  useEffect(
    () => () => {
      if (scrollTimerRef.current !== null) clearTimeout(scrollTimerRef.current);
    },
    [],
  );

  const { fade, onScroll } = useListScrollFade(
    listRef,
    `${flatIds.length}:${q}:${catFilter}:${expandedSuite ?? ""}:${loading}`,
  );

  const pickRef = useRef(onSelect);
  pickRef.current = onSelect;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const pane = paneRef.current;
      if (pane && e.target instanceof Node && !pane.contains(e.target)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!flatIds.length) return;
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next =
          ((((focusIdx < 0 ? (delta > 0 ? -1 : 0) : focusIdx) + delta) % flatIds.length) + flatIds.length) %
          flatIds.length;
        setFocusIdx(next);
        listRef.current?.querySelectorAll<HTMLElement>(".op-row")[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("op-row")) return;
        if (focusIdx >= 0 && focusIdx < flatIds.length) {
          e.preventDefault();
          pickRef.current(flatIds[focusIdx] ?? null);
        }
      } else if (e.key === "Escape" && q) {
        e.preventDefault();
        e.stopPropagation();
        setQ("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [flatIds, focusIdx, setFocusIdx, q]);

  const handleCategoryChange = (next: SuiteCategory | "all") => {
    if (next === catFilter) return;
    onBeforeHeightChange?.();
    setCatFilter(next);
    setFilterSeq((seq) => seq + 1);
  };

  let cursor = 0;

  const renderSuiteRow = (s: SuiteChoice) => {
    const idx = cursor++;
    const checked = selected === s.name;
    const highlighted = idx === focusIdx;
    const isExpanded = expandedSuite === s.name;
    const displayTitle = suiteShortTitle(t, s.name);
    const loc = localizeBuiltinSuiteMeta(s, t);
    const summaryText = loc.whenToUse || loc.description;
    const cachedPreview = previewBySuite[s.name] ?? null;

    return (
      <div
        key={s.name}
        ref={(node) => {
          rowWrapRefs.current[s.name] = node;
        }}
        className={`suite-row-wrap${isExpanded ? " is-expanded" : ""}${checked ? " is-selected" : ""}`}
        data-suite={s.name}
      >
        <div
          className="suite-row-item"
          data-checked={checked ? "true" : undefined}
          data-active={highlighted ? "true" : undefined}
          data-expanded={isExpanded ? "true" : undefined}
        >
          <button
            type="button"
            className="mi opt op-row is-compact-suite"
            role="menuitemradio"
            aria-checked={checked}
            data-suite={s.name}
            data-active={highlighted ? "true" : undefined}
            data-category={s.category}
            onPointerMove={(e) => {
              if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
            }}
            onClick={() => {
              onSelect(s.name);
              setExpandedSuite(s.name);
              scrollExpandedIntoView(s.name);
            }}
          >
            <span className={`op-tile${checked ? " is-checked" : ""}`} data-tone="accent">
              <Icon name={suiteEmblemIcon(s)} cls="sm" />
            </span>
            <span className="ot op-main">
              <span className="op-row-top">
                <b>{displayTitle}</b>
                <span className="op-row-stat num">
                  {t("draft.orch.suite.rolesCount", { count: s.profiles.length })}
                </span>
              </span>
              {summaryText ? <small className="op-row-desc is-single">{summaryText}</small> : null}
            </span>
            {checked ? (
              <span className="op-trail">
                <Icon name="check" cls="sm ck" />
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className={`ibtn xs suite-row-expand${isExpanded ? " is-open" : ""}`}
            aria-expanded={isExpanded}
            aria-label={t("draft.orch.suite.liveRoster")}
            onClick={(e) => {
              e.stopPropagation();
              const next = expandedSuite === s.name ? null : s.name;
              setExpandedSuite(next);
              if (next) scrollExpandedIntoView(next);
            }}
          >
            <Icon name="chev" cls={`chv xs${isExpanded ? " open" : ""}`} />
          </button>
        </div>
        <Collapsible open={isExpanded} className="suite-drawer-collapse">
          <SuiteInlineDrawer
            suite={s}
            preview={cachedPreview}
            previewLoading={previewLoadingSuite === s.name && !cachedPreview}
            canManageLibrary={canManageLibrary}
            onAdjustRouting={onAdjustRouting}
            onViewSuite={() => onViewSuite(s.name)}
            onSelectStarter={onSelectStarter}
          />
        </Collapsible>
      </div>
    );
  };

  return (
    <div ref={paneRef} className="orch-studio-pane" role="tabpanel" data-slide={slideDir}>
      {showSearch ? (
        <div className="input-wrap op-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("draft.orch.suite.search")}
            aria-label={t("draft.orch.suite.search")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="op-clear"
              aria-label={t("model.clearSearch")}
              onClick={() => {
                setQ("");
                if (!isVirtualKb) searchRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}

      {showCategories ? (
        <SuiteCategoryRail categories={distinctCategories} value={catFilter} onChange={handleCategoryChange} />
      ) : null}

      <div
        ref={listRef}
        className="op-list"
        data-fade-top={fade.top ? "true" : "false"}
        data-fade-bottom={fade.bottom ? "true" : "false"}
        onScroll={onScroll}
      >
        <div key={filterSeq} className={`op-list-flow${filterSeq > 0 ? " is-swapping" : ""}`}>
          {showVanilla
            ? (() => {
                const idx = cursor++;
                const checked = selected === null;
                const highlighted = idx === focusIdx;
                return (
                  <div className="op-section is-vanilla-sec">
                    <button
                      type="button"
                      className="mi opt op-row is-vanilla"
                      role="menuitemradio"
                      aria-checked={checked}
                      title={t("draft.orch.suite.vanillaDesc")}
                      data-active={highlighted ? "true" : undefined}
                      onPointerMove={(e) => {
                        if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
                      }}
                      onClick={() => {
                        onSelect(null);
                        setExpandedSuite(null);
                      }}
                    >
                      <span className={`op-tile${checked ? " is-checked" : ""}`} data-tone="default">
                        <Icon name="sparkles" cls="sm" />
                      </span>
                      <span className="ot op-main">
                        <span className="op-row-top">
                          <b>{t("draft.orch.vanillaTitle")}</b>
                        </span>
                        <small className="op-row-desc is-single">{t("draft.orch.suite.vanillaDesc")}</small>
                      </span>
                      {checked ? (
                        <span className="op-trail">
                          <Icon name="check" cls="sm ck" />
                        </span>
                      ) : null}
                    </button>
                  </div>
                );
              })()
            : null}

          {loading && suites.length === 0 ? (
            <div className="op-section">
              <div className="op-skel-row">
                <span className="skel op-skel-tile" />
                <span className="op-skel-lines">
                  <span className="skel" style={{ width: "44%", height: 12 }} />
                  <span className="skel" style={{ width: "86%", height: 10 }} />
                </span>
              </div>
            </div>
          ) : null}

          {customSuites.length > 0 ? (
            <div className="op-section">
              <div className="op-group">
                <span>{t("draft.orch.suite.groupCustom")}</span>
                <span className="op-group-count num">{customSuites.length}</span>
              </div>
              {customSuites.map(renderSuiteRow)}
            </div>
          ) : null}

          {builtinSuites.length > 0 ? (
            <div className="op-section">
              <div className="op-group">
                <span>{t("draft.orch.suite.groupBuiltin")}</span>
                <span className="op-group-count num">{builtinSuites.length}</span>
              </div>
              {builtinSuites.map(renderSuiteRow)}
            </div>
          ) : null}

          {flatIds.length === 0 && !loading ? (
            <div className="op-empty">
              <Icon name="search" cls="sm" />
              <span>{t("draft.orch.suite.empty")}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ── Tab 2: Profile Pane ──────────────────────────────────────────────────── */

function ProfileTabPane({
  activeSuite,
  profiles,
  selected,
  loading,
  slideDir,
  onSelect,
}: {
  activeSuite: SuiteChoice | null;
  profiles: GroupedProfileChoices;
  selected: string | null;
  loading: boolean;
  slideDir?: "from-left" | "from-right" | undefined;
  onSelect: (name: string | null) => void;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const [q, setQ] = useState("");
  const paneRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const totalCount = profiles.suiteRoles.length + profiles.customProfiles.length + profiles.builtinProfiles.length;
  const showSearch = totalCount >= PROFILE_SEARCH_THRESHOLD;
  const needle = q.trim().toLowerCase();

  const matches = useCallback(
    (p: ProfileChoice) =>
      !needle ||
      [p.name, p.description, p.access, p.access === "read-only" ? t("library.profile.readOnlyTag") : "", p.model ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    [needle, t],
  );

  const suiteRoles = useMemo(() => profiles.suiteRoles.filter(matches), [profiles.suiteRoles, matches]);
  const customProfiles = useMemo(() => profiles.customProfiles.filter(matches), [profiles.customProfiles, matches]);
  const builtinProfiles = useMemo(() => profiles.builtinProfiles.filter(matches), [profiles.builtinProfiles, matches]);

  const showVanilla =
    !activeSuite &&
    (!needle ||
      `${t("draft.vanilla")} ${t("draft.orch.defaultShort")} ${t("draft.orch.profile.vanillaDesc")}`
        .toLowerCase()
        .includes(needle));

  const flatItems = useMemo(() => {
    const out: Array<{ key: string; value: string | null; checked: boolean }> = [];
    if (showVanilla) out.push({ key: "__vanilla__", value: null, checked: selected === null });
    for (const p of suiteRoles) {
      const isEntry = Boolean(activeSuite && p.name === activeSuite.entryProfile);
      const checked = isEntry ? selected === null || selected === p.name : selected === p.name;
      out.push({ key: `suite:${p.name}`, value: isEntry ? null : p.name, checked });
    }
    for (const p of customProfiles) {
      out.push({ key: `custom:${p.name}`, value: p.name, checked: selected === p.name });
    }
    for (const p of builtinProfiles) {
      out.push({ key: `builtin:${p.name}`, value: p.name, checked: selected === p.name });
    }
    return out;
  }, [showVanilla, suiteRoles, customProfiles, builtinProfiles, activeSuite, selected]);

  const selectedIdx = useMemo(() => {
    const idx = flatItems.findIndex((x) => x.checked);
    return idx >= 0 ? idx : flatItems.length > 0 ? 0 : -1;
  }, [flatItems]);

  const [focusIdx, setFocusIdx] = usePickerCursor(selectedIdx, -1);

  const { fade, onScroll } = useListScrollFade(listRef, `${flatItems.length}:${q}:${loading}`);

  const pickRef = useRef(onSelect);
  pickRef.current = onSelect;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const pane = paneRef.current;
      if (pane && e.target instanceof Node && !pane.contains(e.target)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!flatItems.length) return;
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next =
          ((((focusIdx < 0 ? (delta > 0 ? -1 : 0) : focusIdx) + delta) % flatItems.length) + flatItems.length) %
          flatItems.length;
        setFocusIdx(next);
        listRef.current?.querySelectorAll<HTMLElement>(".op-profile-row")[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("op-profile-row")) return;
        const item = flatItems[focusIdx];
        if (item) {
          e.preventDefault();
          pickRef.current(item.value);
        }
      } else if (e.key === "Escape" && q) {
        e.preventDefault();
        e.stopPropagation();
        setQ("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [flatItems, focusIdx, setFocusIdx, q]);

  let cursor = 0;

  const renderProfileRow = (p: ProfileChoice) => {
    const idx = cursor++;
    const isEntry = Boolean(activeSuite && p.source === "suite" && p.name === activeSuite.entryProfile);
    const checked = isEntry ? selected === null || selected === p.name : selected === p.name;
    const highlighted = idx === focusIdx;
    const isReadOnly = p.access === "read-only";
    const tone = isReadOnly ? "calm" : isEntry ? "accent" : "default";

    return (
      <button
        key={`${p.source}:${p.name}`}
        type="button"
        className="mi opt op-row op-profile-row"
        role="menuitemradio"
        aria-checked={checked}
        data-active={highlighted ? "true" : undefined}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
        }}
        onClick={() => onSelect(isEntry ? null : p.name)}
      >
        <span className={`op-tile${checked ? " is-checked" : ""}`} data-tone={tone}>
          <Icon name={profileIcon(p)} cls="sm" />
        </span>
        <span className="ot op-main">
          <span className="op-row-top">
            <b>{p.name}</b>
            {isEntry ? <span className="op-pill is-accent">{t("draft.orch.entryTag")}</span> : null}
            {isReadOnly ? <span className="op-pill">{t("library.profile.readOnlyTag")}</span> : null}
          </span>
          {p.description ? <small className="op-row-desc is-single">{p.description}</small> : null}
        </span>
        {checked ? (
          <span className="op-trail">
            <Icon name="check" cls="sm ck" />
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div ref={paneRef} className="orch-studio-pane is-profile" role="tabpanel" data-slide={slideDir}>
      {activeSuite ? (
        <div className="orch-ctx-strip">
          <Icon name={suiteEmblemIcon(activeSuite)} cls="xs" />
          <span className="ell">
            {t("draft.orch.profile.suiteContext", { suite: activeSuite.name, entry: activeSuite.entryProfile })}
          </span>
        </div>
      ) : null}

      {showSearch ? (
        <div className="input-wrap op-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("draft.orch.profile.search")}
            aria-label={t("draft.orch.profile.search")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="op-clear"
              aria-label={t("model.clearSearch")}
              onClick={() => {
                setQ("");
                if (!isVirtualKb) searchRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={listRef}
        className="op-list"
        data-fade-top={fade.top ? "true" : "false"}
        data-fade-bottom={fade.bottom ? "true" : "false"}
        onScroll={onScroll}
      >
        <div className="op-list-flow">
          {showVanilla
            ? (() => {
                const idx = cursor++;
                const checked = selected === null;
                const highlighted = idx === focusIdx;
                return (
                  <div className="op-section is-vanilla-sec">
                    <button
                      type="button"
                      className="mi opt op-row op-profile-row is-vanilla"
                      role="menuitemradio"
                      aria-checked={checked}
                      title={t("draft.orch.profile.vanillaDesc")}
                      data-active={highlighted ? "true" : undefined}
                      onPointerMove={(e) => {
                        if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
                      }}
                      onClick={() => onSelect(null)}
                    >
                      <span className={`op-tile${checked ? " is-checked" : ""}`} data-tone="default">
                        <Icon name="sparkles" cls="sm" />
                      </span>
                      <span className="ot op-main">
                        <span className="op-row-top">
                          <b>{t("draft.orch.defaultShort")}</b>
                        </span>
                        <small className="op-row-desc is-single">{t("draft.orch.profile.vanillaDesc")}</small>
                      </span>
                      {checked ? (
                        <span className="op-trail">
                          <Icon name="check" cls="sm ck" />
                        </span>
                      ) : null}
                    </button>
                  </div>
                );
              })()
            : null}

          {suiteRoles.length > 0 && activeSuite ? (
            <div className="op-section">
              <div className="op-group">
                <span>{t("draft.orch.profile.groupSuite", { suite: activeSuite.name })}</span>
                <span className="op-group-count num">{suiteRoles.length}</span>
              </div>
              {suiteRoles.map(renderProfileRow)}
            </div>
          ) : null}

          {customProfiles.length > 0 ? (
            <div className="op-section">
              <div className="op-group">
                <span>{t("draft.orch.profile.groupCustom")}</span>
                <span className="op-group-count num">{customProfiles.length}</span>
              </div>
              {customProfiles.map(renderProfileRow)}
            </div>
          ) : null}

          {builtinProfiles.length > 0 ? (
            <div className="op-section">
              <div className="op-group">
                <span>{t("draft.orch.profile.groupBuiltin")}</span>
                <span className="op-group-count num">{builtinProfiles.length}</span>
              </div>
              {builtinProfiles.map(renderProfileRow)}
            </div>
          ) : null}

          {loading && totalCount === 0 ? (
            <div className="op-section">
              <div className="op-skel-row">
                <span className="skel op-skel-tile" />
                <span className="op-skel-lines">
                  <span className="skel" style={{ width: "42%", height: 12 }} />
                  <span className="skel" style={{ width: "84%", height: 10 }} />
                </span>
              </div>
            </div>
          ) : null}

          {flatItems.length === 0 && !loading ? (
            <div className="op-empty">
              <Icon name="search" cls="sm" />
              <span>{t("draft.orch.profile.empty")}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ── Unified 2-Tab Session Setup Studio ───────────────────────────────────── */

export interface SessionOrchStudioProps {
  initialTab: OrchStudioTab;
  initialSelection: DraftOrchSelection;
  suites: readonly SuiteChoice[];
  suitesLoading: boolean;
  profilesCatalog: readonly ProfilePackage[] | null | undefined;
  profilesLoading: boolean;
  library: readonly LibraryEntry[];
  workspaceId?: string | null | undefined;
  parentExecutor?: string | null | undefined;
  workspaceDefault?:
    | {
        suite: string | null;
        profile: string | null;
        isPinned: boolean;
      }
    | undefined;
  onPinWorkspaceDefault?: ((selection: DraftOrchSelection) => void) | undefined;
  onClearWorkspaceDefault?: (() => void) | undefined;
  onChange: (next: DraftOrchSelection) => void | Promise<string | null | void>;
  onSelectStarter?: ((suiteName: string, prompt: string) => void) | undefined;
  close: () => void;
}

export function SessionOrchStudio(p: SessionOrchStudioProps) {
  const t = useT();
  const api = useContext(ShellContext);
  const canManageLibrary = Boolean(api?.go && api?.ui);

  const [tab, setTab] = useState<OrchStudioTab>(p.initialTab);
  const [tabMotion, setTabMotion] = useState<{ dir: 1 | -1; seq: number }>({ dir: 1, seq: 0 });
  const [heightPulse, setHeightPulse] = useState(0);
  const [sel, setSel] = useState<DraftOrchSelection>(p.initialSelection);
  const [pinnedState, setPinnedState] = useState(p.workspaceDefault);
  const commitSeqRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const prevBodyHeightRef = useRef<number | null>(null);
  const heightAnimRef = useRef<Animation | null>(null);

  const initialSuite = p.initialSelection.suite;
  const initialProfile = p.initialSelection.profile;
  const initialLaunchMode = p.initialSelection.graphLaunchMode;
  useEffect(() => {
    setSel({
      suite: initialSuite,
      profile: initialProfile,
      ...(initialLaunchMode ? { graphLaunchMode: initialLaunchMode } : {}),
    });
  }, [initialSuite, initialProfile, initialLaunchMode]);

  const workspaceDefault = p.workspaceDefault;
  useEffect(() => {
    setPinnedState(workspaceDefault);
  }, [workspaceDefault]);

  const captureBodyHeight = useCallback(() => {
    const body = bodyRef.current;
    if (!body || prefersReducedMotion()) return;
    prevBodyHeightRef.current = body.getBoundingClientRect().height;
    setHeightPulse((n) => n + 1);
  }, []);

  // Interruptible WAAPI FLIP height morph when switching tabs or category filters.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tab and heightPulse schedule height measurement immediately after layout commit
  useLayoutEffect(() => {
    const from = prevBodyHeightRef.current;
    prevBodyHeightRef.current = null;
    const body = bodyRef.current;
    if (from === null || !body || prefersReducedMotion() || typeof body.animate !== "function") return;

    heightAnimRef.current?.cancel();
    heightAnimRef.current = null;
    body.style.overflow = "";

    const to = body.getBoundingClientRect().height;
    if (to <= 0 || Math.abs(to - from) < 2) return;

    body.style.overflow = "hidden";
    const anim = body.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: HEIGHT_MORPH_MS,
      easing: HEIGHT_MORPH_EASE,
    });
    heightAnimRef.current = anim;
    const cleanup = () => {
      if (heightAnimRef.current === anim) heightAnimRef.current = null;
      body.style.overflow = "";
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  }, [tab, heightPulse]);

  useEffect(() => {
    return () => {
      heightAnimRef.current?.cancel();
      heightAnimRef.current = null;
    };
  }, []);

  const activeSuiteForProfiles = useMemo(
    () => (sel.suite ? (p.suites.find((s) => s.name === sel.suite) ?? null) : null),
    [sel.suite, p.suites],
  );
  const profiles = useMemo(
    () =>
      resolveProfileChoices({
        activeSuite: activeSuiteForProfiles,
        catalog: p.profilesCatalog,
        library: p.library,
      }),
    [activeSuiteForProfiles, p.profilesCatalog, p.library],
  );
  const resolved = useMemo(
    () =>
      resolveDraftOrchState({
        selection: sel,
        suites: p.suites,
        profiles,
      }),
    [sel, p.suites, profiles],
  );

  const switchTab = (next: OrchStudioTab) => {
    if (next === tab) return;
    triggerHaptic(api?.platform, api?.ui, "selection");
    captureBodyHeight();
    const dir: 1 | -1 = next === "profile" ? 1 : -1;
    setTabMotion((prev) => ({ dir, seq: prev.seq + 1 }));
    setTab(next);
  };

  const commitSelection = async (
    next: DraftOrchSelection,
    haptic: "selection" | "light" = "selection",
  ): Promise<boolean> => {
    const prev = sel;
    const seq = ++commitSeqRef.current;
    triggerHaptic(api?.platform, api?.ui, haptic);
    setSel(next);
    try {
      const res = await p.onChange(next);
      if (typeof res === "string" && res) {
        if (commitSeqRef.current === seq) setSel(prev);
        return false;
      }
      return true;
    } catch {
      if (commitSeqRef.current === seq) setSel(prev);
      return false;
    }
  };

  const handleSelectSuite = (nextSuiteName: string | null) => {
    if (nextSuiteName === sel.suite) {
      p.close();
      return;
    }
    const cascaded = applySuiteCascade({
      current: sel,
      nextSuiteName,
      suites: p.suites,
      profilesCatalog: p.profilesCatalog,
      library: p.library,
    });
    void commitSelection({
      ...cascaded,
      ...(sel.graphLaunchMode ? { graphLaunchMode: sel.graphLaunchMode } : {}),
    });
    p.close();
  };

  const handleSelectProfile = (nextProfileName: string | null) => {
    void commitSelection({
      suite: sel.suite,
      profile: nextProfileName,
      ...(sel.graphLaunchMode ? { graphLaunchMode: sel.graphLaunchMode } : {}),
    });
    p.close();
  };

  const handleSelectLaunchMode = (nextMode: "direct" | "confirm") => {
    if ((sel.graphLaunchMode ?? "direct") === nextMode) return;
    void commitSelection({
      suite: sel.suite,
      profile: sel.profile,
      graphLaunchMode: nextMode,
    });
  };

  const handleSelectStarter = async (suiteName: string, prompt: string) => {
    if (suiteName !== sel.suite) {
      const ok = await commitSelection(
        applySuiteCascade({
          current: sel,
          nextSuiteName: suiteName,
          suites: p.suites,
          profilesCatalog: p.profilesCatalog,
          library: p.library,
        }),
      );
      if (!ok) return;
    }
    p.close();
    p.onSelectStarter?.(suiteName, prompt);
  };

  const handleReset = () => {
    void commitSelection(
      {
        suite: null,
        profile: null,
        ...(sel.graphLaunchMode === "confirm" ? { graphLaunchMode: "direct" as const } : {}),
      },
      "light",
    );
  };

  const matchesPinned = Boolean(
    pinnedState?.isPinned && pinnedState.suite === sel.suite && pinnedState.profile === sel.profile,
  );
  const canPin = resolved.isCustomized && !matchesPinned;

  const tabsOrder: readonly OrchStudioTab[] = ["suite", "profile"];
  const slideDir: "from-left" | "from-right" | undefined =
    tabMotion.seq > 0 ? (tabMotion.dir > 0 ? "from-right" : "from-left") : undefined;

  const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      const nextTab = tabsOrder[(idx + delta + tabsOrder.length) % tabsOrder.length];
      if (nextTab) switchTab(nextTab);
    }
  };

  return (
    <div ref={rootRef} className="orch-studio" tabIndex={-1}>
      <div className="orch-studio-head">
        <div
          className="orch-studio-tabs"
          role="tablist"
          aria-label={t("draft.orch.studioAria")}
          data-active-index={tab === "profile" ? "1" : "0"}
        >
          <span className="orch-studio-tab-thumb" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            className={`orch-studio-tab${tab === "suite" ? " is-active" : ""}`}
            aria-selected={tab === "suite"}
            onClick={() => switchTab("suite")}
            onKeyDown={(e) => onTabKeyDown(e, 0)}
          >
            <Icon name={resolved.activeSuite ? suiteEmblemIcon(resolved.activeSuite) : "suites"} cls="xs" />
            <span>{t("draft.orch.tab.suite")}</span>
            {sel.suite ? <span className="orch-tab-dot is-accent" aria-hidden="true" /> : null}
          </button>

          <button
            type="button"
            role="tab"
            className={`orch-studio-tab${tab === "profile" ? " is-active" : ""}`}
            aria-selected={tab === "profile"}
            onClick={() => switchTab("profile")}
            onKeyDown={(e) => onTabKeyDown(e, 1)}
          >
            <Icon name={resolved.effectiveProfile ? profileIcon(resolved.effectiveProfile) : "agent"} cls="xs" />
            <span>{t("draft.orch.tab.profile")}</span>
            {resolved.effectiveProfileName ? <span className="orch-tab-dot is-accent" aria-hidden="true" /> : null}
          </button>
        </div>
      </div>

      <div ref={bodyRef} className="orch-studio-body">
        {tab === "suite" ? (
          <SuiteTabPane
            key="suite"
            suites={p.suites}
            selected={sel.suite}
            loading={p.suitesLoading}
            workspaceId={p.workspaceId}
            parentExecutor={p.parentExecutor}
            canManageLibrary={canManageLibrary}
            slideDir={slideDir}
            onBeforeHeightChange={captureBodyHeight}
            onSelect={handleSelectSuite}
            onSelectStarter={p.onSelectStarter ? handleSelectStarter : undefined}
            onAdjustRouting={() => {
              p.close();
              openLibrarySection(api, "routing");
            }}
            onViewSuite={(name) => {
              p.close();
              openLibrarySection(api, "suites", name);
            }}
          />
        ) : (
          <ProfileTabPane
            key="profile"
            activeSuite={resolved.activeSuite}
            profiles={profiles}
            selected={sel.profile}
            loading={p.profilesLoading}
            slideDir={slideDir}
            onSelect={handleSelectProfile}
          />
        )}
      </div>

      <div className="orch-studio-foot">
        <div className="orch-studio-foot-left">
          {canManageLibrary ? (
            <button
              type="button"
              className="orch-foot-link"
              onClick={() => {
                p.close();
                openLibrarySection(api, tab === "suite" ? "suites" : "profiles");
              }}
            >
              <Icon name={tab === "suite" ? "suites" : "agent"} cls="xs" />
              <span>{t(tab === "suite" ? "draft.orch.suite.manage" : "draft.orch.profile.manage")}</span>
            </button>
          ) : null}
        </div>

        <div className="orch-studio-foot-mode">
          <fieldset
            className="orch-launch-seg"
            aria-label={t("draft.orch.launchMode")}
            data-active-index={sel.graphLaunchMode === "confirm" ? "1" : "0"}
          >
            <span className="orch-launch-seg-thumb" aria-hidden="true" />
            <button
              type="button"
              aria-pressed={(sel.graphLaunchMode ?? "direct") === "direct"}
              aria-label={t("draft.orch.launchMode.direct")}
              className={`orch-launch-seg-btn${(sel.graphLaunchMode ?? "direct") === "direct" ? " is-active" : ""}`}
              onClick={() => handleSelectLaunchMode("direct")}
            >
              <Icon name="bolt" cls="xs" />
              <span>{t("draft.orch.autoTag")}</span>
            </button>
            <button
              type="button"
              aria-pressed={sel.graphLaunchMode === "confirm"}
              aria-label={t("draft.orch.launchMode.confirm")}
              className={`orch-launch-seg-btn${sel.graphLaunchMode === "confirm" ? " is-active" : ""}`}
              onClick={() => handleSelectLaunchMode("confirm")}
            >
              <Icon name="diagram" cls="xs" />
              <span>{t("common.confirm")}</span>
            </button>
          </fieldset>
        </div>

        <div className="orch-studio-foot-right">
          {resolved.isCustomized ? (
            <button
              type="button"
              className="orch-foot-icon"
              aria-label={t("draft.orch.resetShort")}
              data-tip={t("draft.orch.resetShort")}
              onClick={handleReset}
            >
              <Icon name="reset" cls="xs" />
            </button>
          ) : null}

          {matchesPinned && pinnedState?.isPinned && p.onClearWorkspaceDefault ? (
            <button
              type="button"
              className="orch-foot-icon is-pinned"
              aria-label={t("draft.orch.clearWorkspaceDefault")}
              data-tip={t("draft.orch.clearWorkspaceDefault")}
              onClick={() => {
                triggerHaptic(api?.platform, api?.ui, "selection");
                p.onClearWorkspaceDefault?.();
                setPinnedState({ suite: null, profile: null, isPinned: false });
                setSel({ suite: null, profile: null });
              }}
            >
              <Icon name="pin" cls="xs" />
            </button>
          ) : canPin && p.onPinWorkspaceDefault ? (
            <button
              type="button"
              className="orch-foot-icon"
              aria-label={t("draft.orch.formation.pinWorkspace")}
              data-tip={t("draft.orch.pinWorkspace")}
              onClick={() => {
                triggerHaptic(api?.platform, api?.ui, "selection");
                p.onPinWorkspaceDefault?.(sel);
                setPinnedState({ ...sel, isPinned: true });
              }}
            >
              <Icon name="pin" cls="xs" />
            </button>
          ) : pinnedState?.isPinned && p.onClearWorkspaceDefault ? (
            <button
              type="button"
              className="orch-foot-icon is-pinned"
              aria-label={t("draft.orch.clearWorkspaceDefault")}
              data-tip={t("draft.orch.clearWorkspaceDefault")}
              onClick={() => {
                triggerHaptic(api?.platform, api?.ui, "selection");
                p.onClearWorkspaceDefault?.();
                setPinnedState({ suite: null, profile: null, isPinned: false });
              }}
            >
              <Icon name="pin" cls="xs" />
            </button>
          ) : null}

          <button type="button" className="orch-foot-done" onClick={p.close}>
            {t("draft.orch.done")}
          </button>
        </div>
      </div>
    </div>
  );
}
