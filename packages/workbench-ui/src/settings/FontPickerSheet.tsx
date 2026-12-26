// Tier-3 slide-over font picker sheet (.set-sheet) for choosing curated bundled/system presets,
// browsing locally installed system fonts, or entering any custom font family with live availability check.
import type { MessageKey } from "@ramulus/i18n";
import {
  type CSSProperties,
  type FormEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { preloadAllBundledFonts } from "../state/font-loader.ts";
import {
  getCachedSystemFonts,
  type LocalFontEntry,
  probeCommonInstalledFonts,
  probeFontInstalled,
  querySystemFonts,
  supportsLocalFontApi,
} from "../state/local-fonts.ts";
import {
  CODE_FONT_OPTIONS,
  type CodeFontPreset,
  PROSE_FONT_OPTIONS,
  type ProseFontPreset,
  sanitizeFontFamilyInput,
  TERMINAL_FONT_OPTIONS,
  type TerminalFontPreset,
  UI_FONT_OPTIONS,
  type UiFontPreset,
} from "../state/typography.ts";

export type FontRoleId = "ui" | "prose" | "code" | "terminal";

type PresetOption = {
  id: string;
  labelKey: MessageKey;
  descKey: MessageKey;
  source: "follow" | "bundled" | "system";
  previewStack: string;
  sampleKey: MessageKey;
};

const SAMPLE_KEY_BY_KIND: Record<"ui" | "prose" | "code" | "follow-ui" | "follow-code", MessageKey> = {
  ui: "set.typo.sample.ui",
  prose: "set.typo.sample.prose",
  code: "set.typo.sample.code",
  "follow-ui": "set.typo.sample.followUi",
  "follow-code": "set.typo.sample.followCode",
};

const FONT_LABEL_KEYS: Record<string, { label: MessageKey; desc: MessageKey }> = {
  system: { label: "set.typo.font.system", desc: "set.typo.font.systemDesc" },
  inter: { label: "set.typo.font.inter", desc: "set.typo.font.interDesc" },
  rounded: { label: "set.typo.font.rounded", desc: "set.typo.font.roundedDesc" },
  humanist: { label: "set.typo.font.humanist", desc: "set.typo.font.humanistDesc" },
  serif: { label: "set.typo.font.serif", desc: "set.typo.font.serifDesc" },
  "follow-ui": { label: "set.typo.font.followUi", desc: "set.typo.font.followUiDesc" },
  "editorial-serif": { label: "set.typo.font.editorialSerif", desc: "set.typo.font.editorialSerifDesc" },
  "book-kaiti": { label: "set.typo.font.bookKaiti", desc: "set.typo.font.bookKaitiDesc" },
  "system-mono": { label: "set.typo.font.systemMono", desc: "set.typo.font.systemMonoDesc" },
  "jetbrains-mono": { label: "set.typo.font.jetbrainsMono", desc: "set.typo.font.jetbrainsMonoDesc" },
  "fira-code": { label: "set.typo.font.firaCode", desc: "set.typo.font.firaCodeDesc" },
  "maple-mono": { label: "set.typo.font.mapleMono", desc: "set.typo.font.mapleMonoDesc" },
  "follow-code": { label: "set.typo.font.followCode", desc: "set.typo.font.followCodeDesc" },
};

export function fontLabelKeyForPreset(preset: string): MessageKey {
  return FONT_LABEL_KEYS[preset]?.label ?? "set.typo.font.custom";
}

function optionsForRole(role: FontRoleId): PresetOption[] {
  const list =
    role === "ui"
      ? UI_FONT_OPTIONS
      : role === "prose"
        ? PROSE_FONT_OPTIONS
        : role === "code"
          ? CODE_FONT_OPTIONS
          : TERMINAL_FONT_OPTIONS;
  return list.map((item) => {
    const keys = FONT_LABEL_KEYS[item.id] ?? { label: "set.typo.font.custom", desc: "set.typo.font.systemDesc" };
    return {
      id: item.id,
      labelKey: keys.label,
      descKey: keys.desc,
      source: item.source,
      previewStack: item.previewStack,
      sampleKey: SAMPLE_KEY_BY_KIND[item.sampleKind],
    };
  });
}

export function FontPickerSheet({
  role,
  preset,
  customFamily,
  effectiveStack,
  onSelectPreset,
  onSelectCustom,
  onClose,
}: {
  role: FontRoleId;
  preset: UiFontPreset | ProseFontPreset | CodeFontPreset | TerminalFontPreset;
  customFamily: string;
  effectiveStack: string;
  onSelectPreset: (nextPreset: string) => void;
  onSelectCustom: (family: string) => void;
  onClose: () => void;
}) {
  const api = useShell();
  const t = useT();
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const customInputId = useId();
  const isMonoRole = role === "code" || role === "terminal";
  const presets = useMemo(() => optionsForRole(role), [role]);

  const [query, setQuery] = useState(customFamily);
  const [filter, setFilter] = useState<"all" | "mono" | "cjk">(isMonoRole ? "mono" : "all");
  const [localFonts, setLocalFonts] = useState<LocalFontEntry[]>(
    () => getCachedSystemFonts() ?? probeCommonInstalledFonts(),
  );
  const [localStatus, setLocalStatus] = useState<"idle" | "loading" | "ok" | "denied" | "unsupported">(() =>
    getCachedSystemFonts() ? "ok" : supportsLocalFontApi() ? "idle" : "unsupported",
  );

  useEffect(() => {
    setQuery(customFamily);
  }, [customFamily]);

  // Preload all bundled variable fonts so every preset card renders in its authentic typeface immediately.
  useEffect(() => {
    void preloadAllBundledFonts();
  }, []);

  // On Desktop Electron (where `local-fonts` permission is granted for trusted main renderer),
  // auto-populate the full system font catalog without requiring an extra click.
  useEffect(() => {
    if (api.platform.kind !== "desktop" || !supportsLocalFontApi() || getCachedSystemFonts()) return;
    let alive = true;
    setLocalStatus("loading");
    void querySystemFonts().then((res) => {
      if (!alive) return;
      setLocalFonts(res.fonts);
      setLocalStatus(res.status);
    });
    return () => {
      alive = false;
    };
  }, [api.platform.kind]);

  // Close cleanly on Escape and Settings Back without dismissing the parent Settings modal.
  // Keep `onClose` in a ref so parent re-renders (e.g. modality switch during real Escape keydown)
  // never tear down the capture listener mid-dispatch or steal focus from inputs inside the sheet.
  useEffect(() => {
    sheetRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    const onSettingsBack = (e: Event) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
    };
  }, [api.overlays]);

  const handleLoadSystemFonts = async () => {
    if (localStatus === "loading") return;
    setLocalStatus("loading");
    const res = await querySystemFonts(true);
    setLocalFonts(res.fonts);
    setLocalStatus(res.status);
  };

  const filteredLocal = useMemo(() => {
    const q = query.trim().toLowerCase();
    return localFonts.filter((item) => {
      if (filter === "mono" && !item.isMono) return false;
      if (filter === "cjk" && !item.isCjk) return false;
      if (q && !item.family.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [filter, localFonts, query]);

  const sanitizedDraft = sanitizeFontFamilyInput(query);
  const draftInstalled = sanitizedDraft ? probeFontInstalled(sanitizedDraft) : null;

  const handleApplyCustom = (e: FormEvent) => {
    e.preventDefault();
    if (!sanitizedDraft) return;
    triggerHaptic(api.platform, api.ui, "selection");
    onSelectCustom(sanitizedDraft);
  };

  const roleLabel = t(`set.typo.role.${role}` as MessageKey);
  const title = t("set.typo.pickerTitle", { role: roleLabel });
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [sheetHost, setSheetHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setSheetHost(anchorRef.current?.closest<HTMLElement>(".set-stage") ?? document.body);
  }, []);

  const sheetContent = (
    <>
      <div className="set-sheet-backdrop" aria-hidden="true" onClick={onClose} />
      <div ref={sheetRef} className="set-sheet wide typo-picker-sheet" role="dialog" aria-label={title} tabIndex={-1}>
        <header className="typo-sheet-hd">
          <div className="typo-sheet-title">
            <h2>{title}</h2>
            <p>{t(`set.typo.role.${role}Sub` as MessageKey)}</p>
          </div>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
            <Icon name="x" cls="sm" />
          </button>
        </header>

        <div className="typo-sheet-body">
          {/* Live specimen banner reflecting the currently active font stack for this role */}
          <section className="typo-sheet-specimen" style={{ fontFamily: effectiveStack } as CSSProperties}>
            <div className="typo-sheet-specimen-lg">
              {t(isMonoRole ? "set.typo.specimenCode" : "set.typo.specimenUi")}
            </div>
            <div className="typo-sheet-specimen-sm">
              {t(isMonoRole ? "set.typo.specimenCodeSub" : "set.typo.specimenUiSub")}
            </div>
          </section>

          {/* Curated presets */}
          <div className="typo-sheet-sec">
            <div className="typo-sheet-sec-h">{t("set.typo.pickerPresets")}</div>
            <div className="typo-preset-cards" role="radiogroup" aria-label={t("set.typo.pickerPresets")}>
              {presets.map((opt) => {
                const active = preset === opt.id;
                const badgeKey: MessageKey =
                  opt.source === "bundled"
                    ? "set.typo.badge.bundled"
                    : opt.source === "follow"
                      ? "set.typo.badge.follow"
                      : "set.typo.badge.system";
                return (
                  <label key={opt.id} className={`typo-font-card${active ? " is-active" : ""}`}>
                    <input
                      type="radio"
                      name={`typo-picker-${role}`}
                      className="sr-only"
                      checked={active}
                      onChange={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        onSelectPreset(opt.id);
                      }}
                    />
                    <div className="typo-font-card-top">
                      <span className="typo-font-card-name" style={{ fontFamily: opt.previewStack }}>
                        {t(opt.labelKey)}
                      </span>
                      <span className={`typo-pill${opt.source === "bundled" ? " is-accent" : ""}`}>{t(badgeKey)}</span>
                      <span className={`typo-font-check${active ? " is-on" : ""}`} aria-hidden="true">
                        <Icon name="check" cls="xs" />
                      </span>
                    </div>
                    <div className="typo-font-card-sample" style={{ fontFamily: opt.previewStack }}>
                      {t(opt.sampleKey)}
                    </div>
                    <div className="typo-font-card-desc">{t(opt.descKey)}</div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Local installed fonts & manual input */}
          <div className="typo-sheet-sec">
            <div className="typo-sheet-sec-h">
              <span>{t("set.typo.pickerLocal")}</span>
              {supportsLocalFontApi() && localStatus !== "ok" ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={localStatus === "loading"}
                  aria-busy={localStatus === "loading"}
                  onClick={() => void handleLoadSystemFonts()}
                >
                  {localStatus === "loading" ? (
                    <span className="spin" aria-hidden="true" />
                  ) : (
                    <Icon name="reload" cls="xs" />
                  )}
                  <span>{t("set.typo.pickerLoadLocal")}</span>
                </button>
              ) : null}
            </div>

            <form className="typo-local-toolbar" onSubmit={handleApplyCustom}>
              <label className="sr" htmlFor={customInputId}>
                {t("set.typo.pickerCustomLabel")}
              </label>
              <div className="typo-local-search">
                <Icon name="search" cls="xs" />
                <input
                  id={customInputId}
                  value={query}
                  placeholder={t("set.typo.pickerSearch")}
                  aria-label={t("set.typo.pickerSearch")}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query ? (
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("set.clearInput")}
                    onClick={() => setQuery("")}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                ) : null}
              </div>
              {sanitizedDraft ? (
                <button type="submit" className="btn sm primary">
                  {t("set.typo.pickerApply")}
                </button>
              ) : null}
              <fieldset className="seg" aria-label={t("set.typo.pickerLocal")}>
                {(
                  [
                    ["all", "set.typo.pickerFilterAll"],
                    ["mono", "set.typo.pickerFilterMono"],
                    ["cjk", "set.typo.pickerFilterCjk"],
                  ] as const
                ).map(([id, key]) => (
                  <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>
                    {t(key)}
                  </button>
                ))}
              </fieldset>
            </form>

            {sanitizedDraft ? (
              <div className={`typo-probe-note${draftInstalled ? " is-ok" : " is-warn"}`} role="status">
                <Icon name={draftInstalled ? "check" : "info"} cls="xs" />
                <span>{t(draftInstalled ? "set.typo.pickerInstalled" : "set.typo.pickerMissing")}</span>
              </div>
            ) : null}

            {localStatus === "denied" || localStatus === "unsupported" ? (
              <p className="typo-local-hint">
                {t(localStatus === "denied" ? "set.typo.pickerDenied" : "set.typo.pickerUnsupported")}
              </p>
            ) : null}

            <div className="typo-local-list" role="listbox" aria-label={t("set.typo.pickerLocal")}>
              {filteredLocal.length > 0 ? (
                filteredLocal.slice(0, 140).map((item) => {
                  const active = preset === "custom" && customFamily.toLowerCase() === item.family.toLowerCase();
                  return (
                    <button
                      key={item.family}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`typo-local-row${active ? " is-active" : ""}`}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setQuery(item.family);
                        onSelectCustom(item.family);
                      }}
                    >
                      <span
                        className="typo-local-name ell"
                        style={{ fontFamily: `"${item.family}", var(--font-sans)` }}
                      >
                        {item.family}
                      </span>
                      <span
                        className="typo-local-sample"
                        style={{
                          fontFamily: `"${item.family}", ${isMonoRole ? "var(--font-mono)" : "var(--font-sans)"}`,
                        }}
                      >
                        {t(isMonoRole ? "set.typo.specimenMiniCode" : "set.typo.specimenMiniUi")}
                      </span>
                      <span className="typo-local-tags">
                        {item.isMono ? <span className="typo-pill">{t("set.typo.badge.mono")}</span> : null}
                        {item.isCjk ? <span className="typo-pill">{t("set.typo.badge.cjk")}</span> : null}
                        {active ? <Icon name="check" cls="xs" /> : null}
                      </span>
                    </button>
                  );
                })
              ) : (
                <div className="typo-local-empty">{t("set.typo.pickerEmpty")}</div>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      <span ref={anchorRef} hidden />
      {sheetHost ? createPortal(sheetContent, sheetHost) : null}
    </>
  );
}
