// Settings › General & Settings › Appearance:
// Streamlined device/interface defaults, conversation input habits, palettes, translucency, scale, and navigation rail.
import { getLocaleMeta } from "@ramulus/i18n/runtime";
import { useEffect, useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { usePrefersReducedTransparency, useResolvedTheme } from "../model/use-resolved-theme.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import {
  AMBIENT_BACKDROP_META,
  clearWorkbenchCustomBackdrop,
  DEFAULT_AMBIENT_BACKDROP,
  DEFAULT_BACKDROP_BLUR,
  defaultBackdropOpacity,
  MAX_BACKDROP_BLUR,
  MAX_WORKBENCH_BACKDROP_BYTES,
  MICA_BACKDROP_META,
  NATIVE_BACKDROP_META,
  saveWorkbenchCustomBackdrop,
  useWorkbenchCustomBackdropUrl,
} from "../state/ambient-backdrop.ts";
import { formatChordText, isMacPlatform } from "../state/shortcuts.ts";
import {
  ACCENT_SWATCHES,
  applyRailPreset,
  defaultRailPrefs,
  detectRailPreset,
  isRailCustomized,
  PALETTES,
  type Palette,
  type Prefs,
  RAIL_PRESETS,
  type RailDest,
  type RailPresetId,
  useUi,
} from "../state/ui-store.ts";
import { glassPatch, glassPreset } from "../theme-chrome.ts";
import { transitionThemePrefs } from "../theme-transition.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { DisplayZoomControl } from "../ui/DisplayZoomControl.tsx";
import { LanguagePickerSheet, LanguagePickerTrigger } from "../ui/LanguagePicker.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { StageScaleControl } from "../ui/StageScaleControl.tsx";
import { StageTranslucencySlider } from "../ui/StageTranslucencySlider.tsx";
import { TranslucencySlider } from "../ui/TranslucencySlider.tsx";
import { CustomThemesSection } from "./CustomThemeStudio.tsx";
import { PageHead, Row, Seg, SetSection } from "./controls.tsx";
import { DesktopSettingsSection } from "./DesktopSettingsSection.tsx";
import { DisplayAppearancePreview, GlassLabel } from "./DisplayAppearancePreview.tsx";
import { FullscreenSetting, WebAppInstallSetting } from "./WebAppSettings.tsx";
import { WorktreeDiscoverySection } from "./WorktreeDiscoverySection.tsx";

function usePrefs(): [Prefs, (p: Partial<Prefs>) => void] {
  const api = useShell();
  const prefs = useUi((s) => s.prefs);
  return [prefs, (p) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...p } }))];
}

type AppearancePrefs = Omit<Prefs, "backdropOpacity" | "backdropBlur">;

function useAppearancePrefs(): [AppearancePrefs, (p: Partial<Prefs>) => void] {
  const api = useShell();
  const prefs = useUi(
    useShallow((s) => {
      const { backdropOpacity: _backdropOpacity, backdropBlur: _backdropBlur, ...appearancePrefs } = s.prefs;
      return appearancePrefs;
    }),
  );
  return [prefs, (p) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...p } }))];
}

function BackdropAdjustments({ hasPhoto, defaultOpacity }: { hasPhoto: boolean; defaultOpacity: number }) {
  const api = useShell();
  const t = useT();
  const photoPrefs = useUi(
    useShallow((s) => ({
      backdropOpacity: s.prefs.backdropOpacity,
      backdropBlur: s.prefs.backdropBlur,
    })),
  );
  const patchRef = useRef<Partial<Prefs> | null>(null);
  const frameRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  if (!hasPhoto) return null;

  const queue = (key: "backdropOpacity" | "backdropBlur", value: number) => {
    patchRef.current = { ...(patchRef.current ?? {}), [key]: value };
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      const patch = patchRef.current;
      patchRef.current = null;
      frameRef.current = null;
      if (patch) api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...patch } }));
    });
  };

  const rows = [
    {
      key: "backdropOpacity" as const,
      label: t("set.appearance.backdropOpacity"),
      value: photoPrefs.backdropOpacity ?? defaultOpacity,
      initial: defaultOpacity,
      max: 100,
      step: 5,
      unit: "%",
    },
    {
      key: "backdropBlur" as const,
      label: t("set.appearance.backdropBlur"),
      value: photoPrefs.backdropBlur,
      initial: DEFAULT_BACKDROP_BLUR,
      max: MAX_BACKDROP_BLUR,
      step: 1,
      unit: "px",
    },
  ];

  return rows.map(({ key, label, value, initial, max, step, unit }) => (
    <Row key={key} title={label}>
      <RangeSlider
        label={label}
        min={0}
        max={max}
        step={step}
        unit={unit}
        value={value}
        defaultValue={initial}
        onChange={(next) => queue(key, next)}
      />
      <button
        type="button"
        className="btn xs"
        disabled={value === initial}
        aria-label={`${t("set.appearance.reset")} · ${label}`}
        onClick={() => {
          api.ui.getState().set((s) => ({
            prefs: {
              ...s.prefs,
              ...(key === "backdropOpacity" ? { backdropOpacity: null } : { backdropBlur: initial }),
            },
          }));
        }}
      >
        {t("set.appearance.reset")}
      </button>
    </Row>
  ));
}

export function General() {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const resolvedLocale = useLocale();
  const [prefs, set] = usePrefs();
  const [langSheetOpen, setLangSheetOpen] = useState(false);
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const showTouchPrefs = env.formFactor !== "desktop";
  const showOpenMode = env.formFactor !== "phone";
  const mac = isMacPlatform();

  return (
    <>
      <PageHead title={t("set.general")} />

      <SetSection setting="set.general.interface" title={t("set.general.interface")}>
        <FullscreenSetting />
        <WebAppInstallSetting />
        <Row
          setting="set.general.language"
          title={t("set.general.language")}
          sub={
            prefs.locale === "system"
              ? t("set.general.languageSubSystem", {
                  lang: getLocaleMeta(resolvedLocale).autonym,
                })
              : t("set.general.languageSub")
          }
        >
          <LanguagePickerTrigger
            pref={prefs.locale}
            resolvedLocale={resolvedLocale}
            label={t("set.general.language")}
            hasPopup="dialog"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setLangSheetOpen(true);
            }}
          />
        </Row>
        {langSheetOpen ? (
          <LanguagePickerSheet
            pref={prefs.locale}
            resolvedLocale={resolvedLocale}
            onSelect={(v) => set({ locale: v })}
            onClose={() => setLangSheetOpen(false)}
          />
        ) : null}
        <Row
          setting="set.general.webLinks"
          title={t("set.general.webLinks")}
          sub={t(
            api.platform.kind === "web"
              ? "links.webHelp"
              : api.platform.kind === "mobile"
                ? "links.mobileHelp"
                : "links.desktopHelp",
          )}
        >
          <Seg
            label={t("set.general.webLinks")}
            value={prefs.webLinks}
            options={[
              ["auto", t("links.auto")],
              ["internal", t("links.internal")],
              ["external", t("links.external")],
            ]}
            onChange={(v) => set({ webLinks: v })}
          />
        </Row>
        {showOpenMode ? (
          <Row
            setting="set.general.openMode"
            title={t("set.general.openMode")}
            sub={prefs.openMode === "split" ? t("set.general.openModeSplitSub") : t("set.general.openModeTabSub")}
          >
            <Seg
              label={t("set.general.openMode")}
              value={prefs.openMode}
              options={[
                ["split", t("set.general.openModeSplit")],
                ["tab", t("set.general.openModeTab")],
              ]}
              onChange={(v) => set({ openMode: v })}
            />
          </Row>
        ) : null}
        <Row setting="set.general.tabRows" title={t("set.general.tabRows")} sub={t("set.general.tabRowsSub")}>
          <Seg
            label={t("set.general.tabRows")}
            value={prefs.tabRows}
            options={[
              [1, t("set.general.tabRowsOne")],
              [2, t("set.general.tabRowsTwo")],
              [3, t("set.general.tabRowsThree")],
            ]}
            onChange={(tabRows) => set({ tabRows })}
          />
        </Row>
        {showTouchPrefs ? (
          <>
            <Row setting="set.cornerFit" title={t("set.cornerFit")} sub={t("set.cornerFit.sub")}>
              <Seg
                label={t("set.cornerFit")}
                value={prefs.cornerFit}
                options={[
                  ["auto", t("set.cornerFit.auto")],
                  ["standard", t("set.cornerFit.standard")],
                  ["large", t("set.cornerFit.large")],
                  ["off", t("set.cornerFit.off")],
                ]}
                onChange={(cornerFit) => {
                  set({ cornerFit });
                  triggerHaptic(api.platform, api.ui, "selection");
                }}
              />
            </Row>
            <Row setting="set.haptics" title={t("set.haptics")} sub={t("set.haptics.sub")}>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={prefs.hapticsEnabled}
                aria-label={t("set.haptics")}
                onClick={() => {
                  const next = !prefs.hapticsEnabled;
                  set({ hapticsEnabled: next });
                  if (next) triggerHaptic(api.platform, api.ui, "selection");
                }}
              />
            </Row>
            <Row setting="set.scrollDismissKb" title={t("set.scrollDismissKb")} sub={t("set.scrollDismissKb.sub")}>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={prefs.scrollDismissKeyboard}
                aria-label={t("set.scrollDismissKb")}
                onClick={() => {
                  set({ scrollDismissKeyboard: !prefs.scrollDismissKeyboard });
                  triggerHaptic(api.platform, api.ui, "selection");
                }}
              />
            </Row>
          </>
        ) : null}
      </SetSection>

      <DesktopSettingsSection />

      <WorktreeDiscoverySection />

      <SetSection setting="set.general.conversation" title={t("set.general.conversation")}>
        <Row
          setting="set.general.closeTabsOnArchive"
          title={t("set.general.closeTabsOnArchive")}
          sub={t("set.general.closeTabsOnArchiveSub")}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={prefs.closeTabsOnArchive}
            aria-label={t("set.general.closeTabsOnArchive")}
            onClick={() => {
              set({ closeTabsOnArchive: !prefs.closeTabsOnArchive });
              triggerHaptic(api.platform, api.ui, "selection");
            }}
          />
        </Row>
        <Row
          setting="set.general.busy"
          title={t("set.general.busy")}
          sub={prefs.sendBusy === "queue" ? t("set.general.busyQueue") : t("set.general.busySteer")}
        >
          <Seg
            label={t("set.general.busy")}
            value={prefs.sendBusy}
            options={[
              ["queue", t("composer.queue")],
              ["steer", t("composer.steer")],
            ]}
            onChange={(v) => set({ sendBusy: v })}
          />
        </Row>
        {isVirtualKb ? (
          <Row setting="set.general.sendKey" title={t("set.general.sendKey")} sub={t("comp.enterNewlineHint")} />
        ) : (
          <Row
            setting="set.general.sendKey"
            title={t("set.general.sendKey")}
            sub={prefs.sendKey === "mod-enter" ? t("set.general.sendKeyMod") : t("set.general.sendKeyEnter")}
          >
            <Seg
              label={t("set.general.sendKey")}
              value={prefs.sendKey}
              options={[
                ["enter", "Enter"],
                ["mod-enter", formatChordText("⌘Enter", mac)],
              ]}
              onChange={(v) => set({ sendKey: v })}
            />
          </Row>
        )}
      </SetSection>

      {api.platform.kind === "mobile" ? <MobileBiometricLockSection /> : null}
    </>
  );
}

export function Appearance() {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const tier = useFormTier();
  const isMobileTier = tier === "mobile";
  const reducedTransparency = usePrefersReducedTransparency();
  const { appearance: resolvedAppearance } = useResolvedTheme();
  const [prefs, set] = useAppearancePrefs();
  const isDarkGlass = resolvedAppearance === "dark";
  const activeGlass = isDarkGlass ? prefs.darkGlass : prefs.glass;
  const defaults = glassPreset(
    api.platform.kind === "desktop" && api.platform.window?.translucency ? "soft" : "solid",
    isDarkGlass,
  );
  const activeStageGlassOverride = isDarkGlass ? prefs.darkStageGlass : prefs.stageGlass;
  const isStageGlassOverridden = activeStageGlassOverride !== null;
  const backdropFileRef = useRef<HTMLInputElement>(null);
  const hasNativeTranslucency = Boolean(api.platform.window?.translucency);
  const modeLabel = (follow: string, custom: string) => (
    <GlassLabel reserve={isStageGlassOverridden ? follow : custom}>
      {isStageGlassOverridden ? custom : follow}
    </GlassLabel>
  );
  const backdrops = hasNativeTranslucency
    ? NATIVE_BACKDROP_META
    : api.platform.window?.setMica
      ? MICA_BACKDROP_META
      : AMBIENT_BACKDROP_META;
  // Older macOS profiles used "palette" for the untinted system desktop.
  const selectedBackdrop = backdrops.find(({ id }) => id === prefs.backdrop)?.id ?? DEFAULT_AMBIENT_BACKDROP;
  const suggestion = glassPreset(selectedBackdrop === "custom" ? "photo" : "soft", isDarkGlass, isMobileTier);
  const hiddenBackdrop =
    !reducedTransparency && !activeGlass && (isMobileTier || !activeStageGlassOverride) && selectedBackdrop !== "none";
  const customBackdropUrl = useWorkbenchCustomBackdropUrl();
  const [editingPhoto, setEditingPhoto] = useState(false);
  const defaultOpacity = defaultBackdropOpacity(hasNativeTranslucency);
  const hasPhoto = selectedBackdrop === "custom" && !!customBackdropUrl;

  async function changePhoto(file: File | null) {
    if (file && !file.type.startsWith("image/")) {
      api.overlays.toast(t("set.appearance.backdropInvalid"), { kind: "err" });
      return;
    }
    if (file && file.size > MAX_WORKBENCH_BACKDROP_BYTES) {
      api.overlays.toast(t("set.appearance.backdropTooLarge"), { kind: "err" });
      return;
    }
    setEditingPhoto(true);
    try {
      if (file) {
        const persisted = await saveWorkbenchCustomBackdrop(file);
        set({ backdrop: "custom" });
        if (!persisted) {
          api.overlays.toast(t("set.appearance.backdropTemporary"));
          return;
        }
      } else {
        await clearWorkbenchCustomBackdrop();
        set({ backdrop: DEFAULT_AMBIENT_BACKDROP, backdropOpacity: null, backdropBlur: DEFAULT_BACKDROP_BLUR });
      }
    } catch {
      api.overlays.toast(t("set.appearance.backdropFailed"), { kind: "err" });
    } finally {
      setEditingPhoto(false);
    }
  }

  const paletteGroup = useId();
  const railPresetGroup = useId();
  const cardPointer = useRef<{ palette: Palette; x: number; y: number } | null>(null);
  const [paletteSlot, setPaletteSlot] = useState<"light" | "dark">("light");
  const showRailConfig = env.formFactor !== "phone";

  const dualPalette = prefs.darkTheme !== null;
  const activeEditingSlot: "light" | "dark" = dualPalette ? paletteSlot : "light";
  const selectedPalette: Palette = activeEditingSlot === "dark" ? (prefs.darkTheme ?? prefs.theme) : prefs.theme;
  const activeSlotCustomId =
    activeEditingSlot === "dark" && dualPalette ? prefs.darkCustomThemeId : prefs.customThemeId;
  const lightCustomName = prefs.customThemeId
    ? prefs.customThemes.find((ct) => ct.id === prefs.customThemeId)?.name
    : undefined;
  const darkCustomName = prefs.darkCustomThemeId
    ? prefs.customThemes.find((ct) => ct.id === prefs.darkCustomThemeId)?.name
    : undefined;

  const railCustomized = isRailCustomized(prefs.rail);
  const railPreset = detectRailPreset(prefs.rail);

  const toggleRailVisible = () => {
    set({ rail: { ...prefs.rail, visible: !prefs.rail.visible } });
  };

  const selectRailPreset = (preset: RailPresetId) => {
    set({ rail: applyRailPreset(preset, prefs.rail) });
  };

  const toggleRailCompanion = () => {
    set({ rail: { ...prefs.rail, showCompanion: !prefs.rail.showCompanion } });
  };

  const toggleRailGuide = () => {
    set({ rail: { ...prefs.rail, showGuide: !prefs.rail.showGuide } });
  };

  const toggleRailHidden = (dest: RailDest) => {
    if (dest === "workbench") return;
    const isHidden = prefs.rail.hidden.includes(dest);
    const hidden = isHidden ? prefs.rail.hidden.filter((d) => d !== dest) : [...prefs.rail.hidden, dest];
    set({ rail: { ...prefs.rail, hidden } });
  };

  const moveRailDest = (dest: RailDest, dir: -1 | 1) => {
    const order = [...prefs.rail.order];
    const idx = order.indexOf(dest);
    const target = idx + dir;
    if (idx <= 0 || target <= 0 || target >= order.length) return;
    const current = order[idx];
    const next = order[target];
    if (current === undefined || next === undefined) return;
    [order[idx], order[target]] = [next, current];
    set({ rail: { ...prefs.rail, order } });
  };

  return (
    <>
      <PageHead title={t("set.appearance")} />

      <SetSection setting="appearance.theme" title={t("appearance.theme")}>
        <Row setting="appearance.mode" title={t("appearance.mode")} sub={t("set.appearance.modeSub")}>
          <Seg
            label={t("appearance.mode")}
            value={prefs.appearance}
            options={[
              ["system", t("appearance.system")],
              ["light", t("appearance.light")],
              ["dark", t("appearance.dark")],
            ]}
            onChange={(v, e) => {
              transitionThemePrefs(api.ui, { appearance: v }, e, {
                setWindowAppearance: api.platform.window?.setAppearance,
              });
            }}
          />
        </Row>
        <Row
          setting="set.appearance.dualPalette"
          title={t("set.appearance.dualPalette")}
          sub={t("set.appearance.dualPaletteSub")}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={dualPalette}
            aria-label={t("set.appearance.dualPalette")}
            onClick={(e) => {
              if (dualPalette) {
                transitionThemePrefs(api.ui, { darkTheme: null, darkCustomThemeId: null }, e);
                setPaletteSlot("light");
              } else {
                const defaultDark: Palette = prefs.theme === "paper" ? "slate" : prefs.theme;
                transitionThemePrefs(api.ui, { darkTheme: defaultDark, darkCustomThemeId: prefs.customThemeId }, e);
              }
            }}
          />
        </Row>
        {dualPalette ? (
          <div className="set-dual-slot-bar">
            <Seg<"light" | "dark">
              label={t("set.appearance.dualPalette")}
              value={paletteSlot}
              options={[
                [
                  "light",
                  `${t("set.appearance.lightTheme")} · ${lightCustomName ?? t(`appearance.palette.${prefs.theme}`)}`,
                ],
                [
                  "dark",
                  `${t("set.appearance.darkTheme")} · ${darkCustomName ?? t(`appearance.palette.${prefs.darkTheme ?? prefs.theme}`)}`,
                ],
              ]}
              onChange={(slot) => setPaletteSlot(slot)}
            />
          </div>
        ) : null}
        <div className="theme-cards-wrap">
          <div
            className="theme-cards"
            data-preview-appearance={dualPalette ? activeEditingSlot : undefined}
            role="radiogroup"
            aria-label={t("appearance.theme")}
          >
            {PALETTES.map((v) => (
              <label
                key={v}
                className="theme-card"
                onPointerDown={(e) => {
                  cardPointer.current = { palette: v, x: e.clientX, y: e.clientY };
                }}
              >
                <input
                  type="radio"
                  name={paletteGroup}
                  checked={!activeSlotCustomId && selectedPalette === v}
                  onChange={(e) => {
                    const pt = cardPointer.current?.palette === v ? cardPointer.current : null;
                    cardPointer.current = null;
                    const patch =
                      activeEditingSlot === "dark"
                        ? { darkTheme: v, darkCustomThemeId: null }
                        : { theme: v, customThemeId: null };
                    transitionThemePrefs(
                      api.ui,
                      patch,
                      pt ? { x: pt.x, y: pt.y } : e.currentTarget.closest(".theme-card"),
                    );
                  }}
                />
                <span className="theme-prev" data-tv={v} aria-hidden="true">
                  <span className="tp-sb" />
                  <span className="tp-main">
                    <em />
                    <u />
                    <u />
                  </span>
                </span>
                <span className="theme-card-foot">
                  <b>{t(`appearance.palette.${v}`)}</b>
                  <span className="theme-check" aria-hidden="true">
                    <Icon name="check" cls="xs" />
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
        <CustomThemesSection
          dualPalette={dualPalette}
          activeEditingSlot={activeEditingSlot}
          selectedBuiltInPalette={selectedPalette}
        />
        {!activeSlotCustomId ? (
          <Row setting="set.appearance.accent" title={t("set.appearance.accent")} sub={t("set.appearance.accentSub")}>
            <fieldset className="accent-swatches" aria-label={t("set.appearance.accent")}>
              {ACCENT_SWATCHES.map((sw) => {
                const active = prefs.accentColor === sw.hex;
                return (
                  <button
                    key={sw.id}
                    type="button"
                    className={`accent-swatch${sw.hex === null ? " is-default" : ""}${active ? " is-active" : ""}`}
                    style={sw.hex ? { backgroundColor: sw.hex } : undefined}
                    aria-pressed={active}
                    data-tip={sw.hex === null ? t("set.appearance.accentDefault") : sw.hex}
                    aria-label={sw.hex === null ? t("set.appearance.accentDefault") : sw.id}
                    onClick={() => set({ accentColor: sw.hex })}
                  >
                    {sw.hex === null ? (
                      <Icon name="palette" cls="xs" />
                    ) : active ? (
                      <Icon name="check" cls="xs" />
                    ) : null}
                  </button>
                );
              })}
              <label className="accent-custom-pick" data-tip={t("set.appearance.accentCustom")}>
                <input
                  type="color"
                  aria-label={t("set.appearance.accentCustom")}
                  value={prefs.accentColor ?? "#276952"}
                  onChange={(e) => set({ accentColor: e.target.value })}
                />
                <span
                  className={`accent-swatch is-custom${
                    prefs.accentColor && !ACCENT_SWATCHES.some((s) => s.hex === prefs.accentColor) ? " is-active" : ""
                  }`}
                  style={prefs.accentColor ? { backgroundColor: prefs.accentColor } : undefined}
                  aria-hidden="true"
                >
                  <Icon name="plus" cls="xs" />
                </span>
              </label>
            </fieldset>
          </Row>
        ) : null}
      </SetSection>

      <SetSection setting="set.appearance.display" title={t("set.appearance.display")}>
        {reducedTransparency ? (
          <div className="disp-prev-wrap" role="status">
            {t("set.appearance.reducedTransparency")}
          </div>
        ) : (
          <DisplayAppearancePreview />
        )}
        <Row
          setting="appearance.glass"
          title={t("appearance.glass")}
          sub={
            isMobileTier
              ? t("set.appearance.surfaceGlassSub")
              : modeLabel(
                  t(hasNativeTranslucency ? "set.appearance.glassSub" : "set.appearance.stageSurfaceGlassSub"),
                  t("set.appearance.frameGlassSub"),
                )
          }
        >
          <TranslucencySlider />
          <button
            type="button"
            className="btn xs"
            aria-label={`${t("set.appearance.reset")} · ${t("appearance.glass")}`}
            disabled={activeGlass === defaults.frame && (isMobileTier || activeStageGlassOverride === defaults.stage)}
            onClick={() => set(glassPatch(isDarkGlass, isMobileTier, defaults))}
          >
            {t("set.appearance.reset")}
          </button>
        </Row>
        {!isMobileTier ? (
          <Row
            setting="appearance.stageGlass"
            title={t("appearance.stageGlass")}
            sub={modeLabel(t("set.appearance.stageGlassFollowSub"), t("set.appearance.stageGlassCustomSub"))}
          >
            <StageTranslucencySlider />
            <button
              type="button"
              className="btn xs"
              disabled={!isStageGlassOverridden}
              aria-label={`${t(isStageGlassOverridden ? "set.appearance.stageGlassFollowAction" : "set.appearance.stageGlassFollowing")} · ${t("appearance.stageGlass")}`}
              onClick={() => set(isDarkGlass ? { darkStageGlass: null } : { stageGlass: null })}
            >
              {modeLabel(t("set.appearance.stageGlassFollowing"), t("set.appearance.stageGlassFollowAction"))}
            </button>
          </Row>
        ) : null}
        <Row
          setting="appearance.backdrop"
          title={t("appearance.backdrop")}
          sub={t(
            hiddenBackdrop
              ? "set.appearance.backdropOff"
              : selectedBackdrop === "mica"
                ? "set.appearance.micaSub"
                : hasNativeTranslucency
                  ? "set.appearance.nativeBackdropSub"
                  : "set.appearance.backdropSub",
          )}
          cls="set-row-backdrop"
          extra={
            <>
              <fieldset
                className="backdrop-grid"
                data-mica={api.platform.window?.setMica ? "" : undefined}
                data-native={hasNativeTranslucency || undefined}
                disabled={editingPhoto}
                aria-busy={editingPhoto || customBackdropUrl === undefined}
                aria-label={t("appearance.backdrop")}
              >
                {backdrops.map((preset) => {
                  const active = selectedBackdrop === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={active}
                      disabled={preset.id === "custom" && customBackdropUrl === undefined}
                      className={`backdrop-card${active ? " is-active" : ""}`}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        if (preset.id === "custom" && !customBackdropUrl) {
                          backdropFileRef.current?.click();
                          return;
                        }
                        set({ backdrop: preset.id });
                      }}
                    >
                      <span
                        className="backdrop-swatch"
                        data-preset={hasNativeTranslucency && preset.id === "none" ? "desktop" : preset.id}
                        style={
                          preset.id === "custom" && customBackdropUrl
                            ? {
                                backgroundImage: `url(${customBackdropUrl})`,
                                backgroundSize: "cover",
                                backgroundPosition: "center",
                              }
                            : undefined
                        }
                        aria-hidden="true"
                      >
                        {preset.id === "custom" && !customBackdropUrl ? <Icon name="camera" cls="xs" /> : null}
                      </span>
                      <span className="backdrop-label">{t(preset.labelKey)}</span>
                    </button>
                  );
                })}
              </fieldset>
              {hiddenBackdrop && !editingPhoto && (selectedBackdrop !== "custom" || hasPhoto) ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => set(glassPatch(isDarkGlass, isMobileTier, suggestion))}
                >
                  {t("ob.atmo.soft")} · {suggestion.frame}%{isMobileTier ? null : ` / ${suggestion.stage}%`}
                </button>
              ) : null}
              <input
                ref={backdropFileRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void changePhoto(file);
                }}
              />
              {selectedBackdrop === "custom" || editingPhoto ? (
                <div className="backdrop-custom-bar">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={editingPhoto || customBackdropUrl === undefined}
                    aria-busy={editingPhoto || customBackdropUrl === undefined}
                    onClick={() => backdropFileRef.current?.click()}
                  >
                    {editingPhoto || customBackdropUrl === undefined ? (
                      <span className="spin" aria-hidden="true" />
                    ) : (
                      <Icon name="camera" cls="xs" />
                    )}
                    <span>
                      {t(customBackdropUrl ? "set.appearance.backdropReplace" : "set.appearance.backdropUpload")}
                    </span>
                  </button>
                  {hasPhoto ? (
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={editingPhoto}
                      onClick={() => void changePhoto(null)}
                    >
                      {t("set.appearance.backdropClear")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          }
        />
        <BackdropAdjustments hasPhoto={hasPhoto} defaultOpacity={defaultOpacity} />
        <Row setting="appearance.zoom" title={t("appearance.zoom")} sub={t("set.appearance.zoomSub")}>
          <DisplayZoomControl />
        </Row>
        {!isMobileTier ? (
          <Row
            setting="appearance.stageScale"
            title={t("appearance.stageScale")}
            sub={t("set.appearance.stageScaleSub")}
          >
            <StageScaleControl />
          </Row>
        ) : null}
      </SetSection>

      {showRailConfig ? (
        <SetSection
          setting="set.rail.section"
          title={t("set.rail.section")}
          actions={
            railCustomized ? (
              <button type="button" className="btn xs ghost" onClick={() => set({ rail: defaultRailPrefs() })}>
                <Icon name="reset" cls="xs" />
                {t("set.rail.reset")}
              </button>
            ) : undefined
          }
        >
          <Row setting="set.rail.show" title={t("set.rail.show")} sub={t("set.rail.showSub")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.rail.visible}
              aria-label={t("set.rail.show")}
              onClick={toggleRailVisible}
            />
          </Row>

          <div className="rail-presets-wrap">
            <div className="rail-presets" role="radiogroup" aria-label={t("set.rail.presets")}>
              {RAIL_PRESETS.map((preset) => {
                const active = railPreset === preset;
                return (
                  <label key={preset} className={`rail-preset-card${active ? " is-active" : ""}`} data-preset={preset}>
                    <input
                      type="radio"
                      name={railPresetGroup}
                      checked={active}
                      onChange={() => selectRailPreset(preset)}
                    />
                    <span className={`rail-preset-thumb is-${preset}`} aria-hidden="true">
                      <span className="rp-rail">
                        <i className="rp-dot on" />
                        <i className="rp-dot" />
                        <i className="rp-dot" />
                        <i className="rp-dot extra" />
                        <i className="rp-dot extra" />
                      </span>
                      <span className="rp-body">
                        <span className="rp-top">
                          <i className="rp-pill" />
                          <i className="rp-av" />
                        </span>
                        <span className="rp-work">
                          <span className="rp-sb" />
                          <span className="rp-stage" />
                        </span>
                      </span>
                    </span>
                    <span className="rail-preset-copy">
                      <b>{t(`set.rail.preset.${preset}`)}</b>
                      <small>{t(`set.rail.preset.${preset}Desc`)}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          {prefs.rail.visible ? (
            <Disclosure
              variant="section"
              className="set-disc-in-group"
              summary={t("set.rail.customizeItems")}
              trailing={
                <span className="tag num">
                  {prefs.rail.order.length - prefs.rail.hidden.length + (prefs.rail.showCompanion ? 1 : 0)}
                </span>
              }
            >
              <div className={`set-row rail-cfg-row${!prefs.rail.showCompanion ? " is-hidden" : ""}`}>
                <span className="rail-cfg-ic">
                  <Icon name="companion" cls="sm" />
                </span>
                <div className="rt">
                  <b>{t("set.rail.showCompanion")}</b>
                  <span className="set-sub">{t("set.rail.showCompanionSub")}</span>
                </div>
                <div className="ctl rail-cfg-ctl">
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={prefs.rail.showCompanion}
                    aria-label={`${t("set.rail.showCompanion")} ${prefs.rail.showCompanion ? t("set.rail.visible") : t("set.rail.hidden")}`}
                    onClick={toggleRailCompanion}
                  />
                </div>
              </div>

              {prefs.rail.order.map((destId, idx) => {
                const def = api.dests[destId];
                if (!def) return null;
                const pinned = destId === "workbench";
                const hidden = !pinned && prefs.rail.hidden.includes(destId);
                return (
                  <div className={`set-row rail-cfg-row${hidden ? " is-hidden" : ""}`} key={destId}>
                    <span className="rail-cfg-ic">
                      <Icon name={def.icon} cls="sm" />
                    </span>
                    <div className="rt">
                      <b>{t(def.label)}</b>
                      {pinned ? <span className="set-sub">{t("set.rail.pinnedNote")}</span> : null}
                    </div>
                    <div className="ctl rail-cfg-ctl">
                      {!pinned ? (
                        <>
                          <button
                            type="button"
                            className="ibtn xs"
                            disabled={idx <= 1}
                            aria-label={`${t(def.label)} ${t("set.rail.moveUp")}`}
                            data-tip={t("set.rail.moveUp")}
                            onClick={() => moveRailDest(destId, -1)}
                          >
                            <Icon name="up" cls="xs" />
                          </button>
                          <button
                            type="button"
                            className="ibtn xs"
                            disabled={idx >= prefs.rail.order.length - 1}
                            aria-label={`${t(def.label)} ${t("set.rail.moveDown")}`}
                            data-tip={t("set.rail.moveDown")}
                            onClick={() => moveRailDest(destId, 1)}
                          >
                            <Icon name="down" cls="xs" />
                          </button>
                          <button
                            type="button"
                            className="switch"
                            role="switch"
                            aria-checked={!hidden}
                            aria-label={`${t(def.label)} ${hidden ? t("set.rail.hidden") : t("set.rail.visible")}`}
                            onClick={() => toggleRailHidden(destId)}
                          />
                        </>
                      ) : (
                        <span className="set-status ok">{t("set.rail.visible")}</span>
                      )}
                    </div>
                  </div>
                );
              })}

              <div className={`set-row rail-cfg-row${!prefs.rail.showGuide ? " is-hidden" : ""}`}>
                <span className="rail-cfg-ic">
                  <Icon name="sparkles" cls="sm" />
                </span>
                <div className="rt">
                  <b>{t("set.rail.showGuide")}</b>
                  <span className="set-sub">{t("set.rail.showGuideSub")}</span>
                </div>
                <div className="ctl rail-cfg-ctl">
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={prefs.rail.showGuide}
                    aria-label={`${t("set.rail.showGuide")} ${prefs.rail.showGuide ? t("set.rail.visible") : t("set.rail.hidden")}`}
                    onClick={toggleRailGuide}
                  />
                </div>
              </div>
            </Disclosure>
          ) : (
            <div className="rail-hidden-notice">
              <Icon name="info" cls="sm" />
              <span>{t("set.rail.hiddenNotice")}</span>
            </div>
          )}
        </SetSection>
      ) : null}
    </>
  );
}

const BIOMETRIC_LOCK_STORAGE_KEY = "ramulus.mobile.biometricLock";

function MobileBiometricLockSection() {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean>(() => {
    try {
      const raw = globalThis.localStorage?.getItem(BIOMETRIC_LOCK_STORAGE_KEY)?.trim().toLowerCase();
      return raw === "true" || raw === "1";
    } catch {
      return false;
    }
  });

  const toggle = () => {
    const next = !enabled;
    setEnabled(next);
    try {
      globalThis.localStorage?.setItem(BIOMETRIC_LOCK_STORAGE_KEY, next ? "true" : "false");
    } catch {
      // Ignore storage restrictions
    }
  };

  return (
    <SetSection setting="set.security.biometric" title={t("set.security.biometric")}>
      <Row setting="set.security.biometric" title={t("set.security.biometric")} sub={t("set.security.biometricSub")}>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={enabled}
          aria-label={t("set.security.biometric")}
          onClick={toggle}
        />
      </Row>
    </SetSection>
  );
}
