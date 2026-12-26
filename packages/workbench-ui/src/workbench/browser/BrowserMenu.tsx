import { useEffect, useMemo, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon, Kbd } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import type { BrowserAppearanceOverride, BrowserExtensionInfo } from "../../platform.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import type { BrowserProfile, BrowserViewportPreset } from "../../state/ui-store.ts";
import { useShortcutChord } from "../../state/ui-store.ts";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { BROWSER_ZOOMS, VIEWPORT_PRESETS } from "./model.ts";
import type { CaptureMode } from "./types.ts";

type SubView = "root" | "profile" | "viewport" | "appearance" | "extensions";

export interface BrowserMenuProps {
  hasPage: boolean;
  canSendToAgent: boolean;
  nativeDesktop: boolean;
  /** True when running without Electron `<webview>` in non-synthetic Web/H5 or Capacitor mode. */
  webFallback?: boolean;
  captureMode: CaptureMode;
  zoom: number;
  viewport: BrowserViewportPreset;
  customViewport?: { width: number; height: number };
  rotated: boolean;
  appearance: BrowserAppearanceOverride;
  profiles: BrowserProfile[];
  activeProfileId: string;
  devToolsOpen: boolean;
  loadExtensions?: () => Promise<BrowserExtensionInfo[]>;
  onImportCookies(): void;
  onSelectProfile(profileId: string): void;
  onCreateProfile(): void;
  onClearProfile(profileId: string): void;
  onToggleGrab(): void;
  onStartDraw(): void;
  onOpenFind(): void;
  onStepZoom(dir: -1 | 0 | 1): void;
  onSelectViewport(preset: BrowserViewportPreset, custom?: { width: number; height: number }): void;
  onToggleRotate(): void;
  onSelectAppearance(appearance: BrowserAppearanceOverride): void;
  onHardReload(): void;
  onToggleDevTools(): void;
  onToggleCopilot?(): void;
  onOpenExternal(): void;
  onShowPasskeys(): void;
  onLoadExtension(): Promise<void>;
  onRemoveExtension(id: string): Promise<void>;
  onSendToAgent(): void;
  onOpenActivity?(section: "downloads" | "permissions"): void;
  onOpenHistory(): void;
  onOpenSettings(): void;
  close(): void;
}

export function BrowserMenu(p: BrowserMenuProps) {
  const host = useHostStore();
  const env = useDeviceEnvironment();
  const t = useT();
  const externalKbd = useShortcutChord("browser-open-external");
  const historyKbd = useShortcutChord("browser-history");
  const captureKbd = useShortcutChord("browser-capture");
  const findKbd = useShortcutChord("browser-find");
  const reloadKbd = useShortcutChord("browser-hard-reload");
  const devtoolsKbd = useShortcutChord("browser-devtools");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const webFallback = p.webFallback ?? !p.nativeDesktop;
  const [view, setView] = useState<SubView>("root");
  const [zoom, setZoom] = useState(p.zoom);
  const [customW, setCustomW] = useState(String(p.customViewport?.width ?? 1280));
  const [customH, setCustomH] = useState(String(p.customViewport?.height ?? 800));

  useEffect(() => {
    setZoom(p.zoom);
  }, [p.zoom]);

  const extKey = p.loadExtensions ? `browser:extensions:${p.activeProfileId}` : null;
  const extTags = useMemo(() => ["browser:extensions"], []);
  const extRes = useHostResource<BrowserExtensionInfo[]>(
    host,
    extKey,
    () => {
      if (!p.loadExtensions) return Promise.resolve([]);
      return p.loadExtensions();
    },
    {
      staleTimeMs: 30_000,
      tags: extTags,
      enabled: view === "extensions" && Boolean(p.loadExtensions),
    },
  );
  const extensions = extRes.data ?? [];
  const loadingExt = extRes.loading;

  const activeProfile = p.profiles.find((row) => row.id === p.activeProfileId) ?? p.profiles[0];
  const profileLabel =
    activeProfile?.id === "default" ? t("browser.profileDefault") : (activeProfile?.name ?? "Default");

  const viewportShortLabel =
    p.viewport === "responsive"
      ? ""
      : p.viewport === "custom"
        ? `${p.customViewport?.width ?? 1280}×${p.customViewport?.height ?? 800}`
        : t(`browser.viewport${p.viewport[0]?.toUpperCase()}${p.viewport.slice(1)}` as "browser.viewportDesktop");

  const appearanceShortLabel =
    p.appearance === "light"
      ? t("browser.appearanceLight")
      : p.appearance === "dark"
        ? t("browser.appearanceDark")
        : "";

  const runAndClose = (fn: () => void) => {
    p.close();
    fn();
  };

  if (view === "profile") {
    return (
      <div className="wbb-menu">
        <div className="wbb-menu-subhead">
          <button type="button" className="ibtn sm" aria-label={t("browser.backMenu")} onClick={() => setView("root")}>
            <Icon name="left" cls="sm" />
          </button>
          <span>{t("browser.profile")}</span>
        </div>
        {p.profiles.map((prof) => (
          <button
            key={prof.id}
            type="button"
            className="mi"
            role="menuitemradio"
            aria-checked={prof.id === p.activeProfileId}
            onClick={() => runAndClose(() => p.onSelectProfile(prof.id))}
          >
            <Icon name="user" cls="sm" />
            <span className="grow ell">{prof.id === "default" ? t("browser.profileDefault") : prof.name}</span>
            <Icon name="check" cls="sm ck" />
          </button>
        ))}
        <hr className="msep" />
        <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onCreateProfile)}>
          <Icon name="plus" cls="sm" />
          <span className="grow ell">{t("browser.profileNew")}</span>
        </button>
        <button
          type="button"
          className="mi danger"
          role="menuitem"
          onClick={() => runAndClose(() => p.onClearProfile(p.activeProfileId))}
        >
          <Icon name="trash" cls="sm" />
          <span className="grow ell">{t("browser.profileClear")}</span>
        </button>
      </div>
    );
  }

  if (view === "viewport") {
    const canRotate = p.viewport === "tablet" || p.viewport === "phone" || p.viewport === "custom";
    return (
      <div className="wbb-menu">
        <div className="wbb-menu-subhead">
          <button type="button" className="ibtn sm" aria-label={t("browser.backMenu")} onClick={() => setView("root")}>
            <Icon name="left" cls="sm" />
          </button>
          <span>{t("browser.viewport")}</span>
        </div>
        {VIEWPORT_PRESETS.map((preset) => {
          const icon = preset.id === "phone" ? "phone" : preset.id === "tablet" ? "tablet" : "monitor";
          const labelKey =
            preset.id === "responsive"
              ? "browser.viewportResponsive"
              : preset.id === "desktop"
                ? "browser.viewportDesktop"
                : preset.id === "laptop"
                  ? "browser.viewportLaptop"
                  : preset.id === "tablet"
                    ? "browser.viewportTablet"
                    : "browser.viewportPhone";
          return (
            <button
              key={preset.id}
              type="button"
              className="mi"
              role="menuitemradio"
              aria-checked={p.viewport === preset.id}
              onClick={() => runAndClose(() => p.onSelectViewport(preset.id))}
            >
              <Icon name={icon} cls="sm" />
              <span className="grow ell">{t(labelKey)}</span>
              {preset.width && preset.height ? (
                <span className="r num">
                  {preset.width}×{preset.height}
                </span>
              ) : null}
              <Icon name="check" cls="sm ck" />
            </button>
          );
        })}
        {canRotate ? (
          <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onToggleRotate)}>
            <Icon name="rotate" cls="sm" />
            <span className="grow ell">{t("browser.viewportRotate")}</span>
          </button>
        ) : null}
        <hr className="msep" />
        <form
          className="wbb-custom-vp"
          onSubmit={(e) => {
            e.preventDefault();
            const w = Math.max(280, Math.min(3840, Number.parseInt(customW, 10) || 1280));
            const h = Math.max(320, Math.min(2400, Number.parseInt(customH, 10) || 800));
            runAndClose(() => p.onSelectViewport("custom", { width: w, height: h }));
          }}
        >
          <span className="wbb-custom-vp-label">{t("browser.viewportCustom")}</span>
          <div className="wbb-custom-vp-row">
            <input
              className="input wbb-vp-input num"
              type="number"
              min={280}
              max={3840}
              aria-label={t("browser.viewportWidth")}
              value={customW}
              onChange={(e) => setCustomW(e.currentTarget.value)}
            />
            <span className="dim">×</span>
            <input
              className="input wbb-vp-input num"
              type="number"
              min={320}
              max={2400}
              aria-label={t("browser.viewportHeight")}
              value={customH}
              onChange={(e) => setCustomH(e.currentTarget.value)}
            />
            <button type="submit" className="btn sm primary">
              {t("browser.viewportApply")}
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (view === "appearance") {
    const modes: {
      id: BrowserAppearanceOverride;
      icon: "sunMoon" | "sun" | "moon";
      label: "browser.appearanceSystem" | "browser.appearanceLight" | "browser.appearanceDark";
    }[] = [
      { id: "system", icon: "sunMoon", label: "browser.appearanceSystem" },
      { id: "light", icon: "sun", label: "browser.appearanceLight" },
      { id: "dark", icon: "moon", label: "browser.appearanceDark" },
    ];
    return (
      <div className="wbb-menu">
        <div className="wbb-menu-subhead">
          <button type="button" className="ibtn sm" aria-label={t("browser.backMenu")} onClick={() => setView("root")}>
            <Icon name="left" cls="sm" />
          </button>
          <span>{t("browser.appearance")}</span>
        </div>
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            className="mi"
            role="menuitemradio"
            aria-checked={p.appearance === m.id}
            onClick={() => runAndClose(() => p.onSelectAppearance(m.id))}
          >
            <Icon name={m.icon} cls="sm" />
            <span className="grow ell">{t(m.label)}</span>
            <Icon name="check" cls="sm ck" />
          </button>
        ))}
      </div>
    );
  }

  if (view === "extensions") {
    return (
      <div className="wbb-menu">
        <div className="wbb-menu-subhead">
          <button type="button" className="ibtn sm" aria-label={t("browser.backMenu")} onClick={() => setView("root")}>
            <Icon name="left" cls="sm" />
          </button>
          <span>{t("browser.extensions")}</span>
        </div>
        {!p.nativeDesktop ? (
          <p className="wbb-menu-empty">{t("browser.extensionsDesktopOnly")}</p>
        ) : (
          <>
            {loadingExt ? (
              <div className="wbb-menu-empty">
                <SurfacePending variant="inline" />
              </div>
            ) : extRes.error && !extRes.data ? (
              <button type="button" className="mi" role="menuitem" onClick={() => void extRes.refresh(true)}>
                <Icon name="reload" cls="sm" />
                <span className="grow ell">{t("changes.refreshFailed")}</span>
                <span>{t("common.retry")}</span>
              </button>
            ) : extensions.length === 0 ? (
              <p className="wbb-menu-empty">{t("browser.extensionsNone")}</p>
            ) : (
              extensions.map((ext) => (
                <div key={ext.id} className="wbb-ext-row">
                  <Icon name="puzzle" cls="sm" />
                  <span className="grow ell">
                    <b>{ext.name}</b>
                    <small className="num">v{ext.version}</small>
                  </span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("browser.extensionsRemove")}
                    onClick={() => {
                      void p.onRemoveExtension(ext.id).then(() => {
                        if (extKey) {
                          host.resources?.prime(
                            extKey,
                            extensions.filter((row) => row.id !== ext.id),
                            { tags: extTags, staleTimeMs: 30_000 },
                          );
                        }
                      });
                    }}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))
            )}
            <hr className="msep" />
            <button
              type="button"
              className="mi"
              role="menuitem"
              onClick={() => {
                p.close();
                void p.onLoadExtension();
              }}
            >
              <Icon name="plus" cls="sm" />
              <span className="grow ell">{t("browser.extensionsLoad")}</span>
            </button>
          </>
        )}
      </div>
    );
  }

  const minZoom = BROWSER_ZOOMS[0];
  const maxZoom = BROWSER_ZOOMS[BROWSER_ZOOMS.length - 1] ?? 2;
  const atMinZoom = zoom <= minZoom + 0.01;
  const atMaxZoom = zoom >= maxZoom - 0.01;

  if (webFallback) {
    return (
      <div className="wbb-menu">
        <button type="button" className="mi" role="menuitem" onClick={() => setView("profile")}>
          <Icon name="user" cls="sm" />
          <span className="grow ell">{t("browser.profile")}</span>
          <span className="r">{profileLabel}</span>
          <Icon name="chev" cls="sm mi-more" />
        </button>
        <button
          type="button"
          className="mi"
          role="menuitem"
          aria-disabled={!p.hasPage || undefined}
          onClick={() => p.hasPage && runAndClose(p.onOpenExternal)}
        >
          <Icon name="externalLink" cls="sm" />
          <span className="grow ell">{t(env.runtime === "browser" ? "links.newTab" : "browser.openSystem")}</span>
          {!isVirtualKb && externalKbd ? <Kbd k={externalKbd} /> : null}
        </button>

        <hr className="msep" />

        <div className="wbb-zoom-row">
          <span className="wbb-zoom-ic" aria-hidden="true">
            <Icon name="zoom" cls="sm" />
          </span>
          <span className="grow">{t("browser.zoom")}</span>
          <div className="wbb-zoom-ctl">
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("browser.zoomOut")}
              disabled={atMinZoom}
              onClick={() => {
                p.onStepZoom(-1);
                setZoom((z) => BROWSER_ZOOMS.findLast((v) => v < z - 0.01) ?? BROWSER_ZOOMS[0]);
              }}
            >
              <Icon name="minus" cls="xs" />
            </button>
            <span className="wbb-zoom-pct num">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("browser.zoomIn")}
              disabled={atMaxZoom}
              onClick={() => {
                p.onStepZoom(1);
                setZoom((z) => BROWSER_ZOOMS.find((v) => v > z + 0.01) ?? maxZoom);
              }}
            >
              <Icon name="plus" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("browser.zoomReset")}
              disabled={Math.abs(zoom - 1) < 0.01}
              onClick={() => {
                p.onStepZoom(0);
                setZoom(1);
              }}
            >
              <Icon name="reset" cls="xs" />
            </button>
          </div>
        </div>

        <button type="button" className="mi" role="menuitem" onClick={() => setView("viewport")}>
          <Icon name="monitor" cls="sm" />
          <span className="grow ell">{t("browser.viewport")}</span>
          {viewportShortLabel ? <span className="r">{viewportShortLabel}</span> : null}
          <Icon name="chev" cls="sm mi-more" />
        </button>
        <button
          type="button"
          className="mi"
          role="menuitem"
          aria-disabled={!p.hasPage || undefined}
          onClick={() => p.hasPage && runAndClose(p.onHardReload)}
        >
          <Icon name="reload" cls="sm" />
          <span className="grow ell">{t("browser.reload")}</span>
        </button>

        <hr className="msep" />

        <button
          type="button"
          className="mi"
          role="menuitem"
          aria-disabled={!p.hasPage || !p.canSendToAgent || undefined}
          onClick={() => p.hasPage && p.canSendToAgent && runAndClose(p.onSendToAgent)}
        >
          <Icon name="agent" cls="sm" />
          <span className="grow ell">{t("browser.sendToAgent")}</span>
        </button>
        {p.onToggleCopilot ? (
          <button
            type="button"
            className="mi"
            role="menuitem"
            onClick={() => {
              const fn = p.onToggleCopilot;
              if (fn) runAndClose(fn);
            }}
          >
            <Icon name="sparkles" cls="sm" />
            <span className="grow ell">{t("browser.copilot.title")}</span>
          </button>
        ) : null}
        <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onOpenHistory)}>
          <Icon name="history" cls="sm" />
          <span className="grow ell">{t("browser.history")}</span>
          {!isVirtualKb && historyKbd ? <Kbd k={historyKbd} /> : null}
        </button>
        <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onOpenSettings)}>
          <Icon name="gear" cls="sm" />
          <span className="grow ell">{t("browser.settings")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="wbb-menu">
      <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onImportCookies)}>
        <Icon name="importData" cls="sm" />
        <span className="grow ell">{t("browser.importCookies")}</span>
      </button>
      <button type="button" className="mi" role="menuitem" onClick={() => setView("profile")}>
        <Icon name="user" cls="sm" />
        <span className="grow ell">{t("browser.profile")}</span>
        <span className="r">{profileLabel}</span>
        <Icon name="chev" cls="sm mi-more" />
      </button>

      <hr className="msep" />

      <button
        type="button"
        className="mi"
        role="menuitemcheckbox"
        aria-checked={p.captureMode === "grab"}
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onToggleGrab)}
      >
        <Icon name="target" cls="sm" />
        <span className="grow ell">{t("browser.grabElement")}</span>
        {p.captureMode === "grab" ? <Icon name="check" cls="sm" /> : null}
        {!isVirtualKb && captureKbd ? <Kbd k={captureKbd} /> : null}
      </button>
      <button
        type="button"
        className="mi"
        role="menuitem"
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onStartDraw)}
      >
        <Icon name="pen" cls="sm" />
        <span className="grow ell">{t("browser.drawScreenshot")}</span>
      </button>

      <hr className="msep" />

      <button
        type="button"
        className="mi"
        role="menuitem"
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onOpenFind)}
      >
        <Icon name="search" cls="sm" />
        <span className="grow ell">{t("browser.findOnPage")}</span>
        {!isVirtualKb && findKbd ? <Kbd k={findKbd} /> : null}
      </button>

      <div className="wbb-zoom-row">
        <span className="wbb-zoom-ic" aria-hidden="true">
          <Icon name="zoom" cls="sm" />
        </span>
        <span className="grow">{t("browser.zoom")}</span>
        <div className="wbb-zoom-ctl">
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("browser.zoomOut")}
            disabled={atMinZoom}
            onClick={() => {
              p.onStepZoom(-1);
              setZoom((z) => BROWSER_ZOOMS.findLast((v) => v < z - 0.01) ?? BROWSER_ZOOMS[0]);
            }}
          >
            <Icon name="minus" cls="xs" />
          </button>
          <span className="wbb-zoom-pct num">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("browser.zoomIn")}
            disabled={atMaxZoom}
            onClick={() => {
              p.onStepZoom(1);
              setZoom((z) => BROWSER_ZOOMS.find((v) => v > z + 0.01) ?? maxZoom);
            }}
          >
            <Icon name="plus" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("browser.zoomReset")}
            disabled={Math.abs(zoom - 1) < 0.01}
            onClick={() => {
              p.onStepZoom(0);
              setZoom(1);
            }}
          >
            <Icon name="reset" cls="xs" />
          </button>
        </div>
      </div>

      <button type="button" className="mi" role="menuitem" onClick={() => setView("viewport")}>
        <Icon name="monitor" cls="sm" />
        <span className="grow ell">{t("browser.viewport")}</span>
        {viewportShortLabel ? <span className="r">{viewportShortLabel}</span> : null}
        <Icon name="chev" cls="sm mi-more" />
      </button>
      <button type="button" className="mi" role="menuitem" onClick={() => setView("appearance")}>
        <Icon name="sunMoon" cls="sm" />
        <span className="grow ell">{t("browser.appearance")}</span>
        {appearanceShortLabel ? <span className="r">{appearanceShortLabel}</span> : null}
        <Icon name="chev" cls="sm mi-more" />
      </button>

      <hr className="msep" />

      <button
        type="button"
        className="mi"
        role="menuitem"
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onHardReload)}
      >
        <Icon name="reload" cls="sm" />
        <span className="grow ell">{t("browser.hardReload")}</span>
        {!isVirtualKb && reloadKbd ? <Kbd k={reloadKbd} /> : null}
      </button>
      <button
        type="button"
        className="mi"
        role="menuitemcheckbox"
        aria-checked={p.devToolsOpen}
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onToggleDevTools)}
      >
        <Icon name="code" cls="sm" />
        <span className="grow ell">{p.devToolsOpen ? t("browser.devtoolsClose") : t("browser.devtools")}</span>
        {p.devToolsOpen ? <Icon name="check" cls="sm" /> : null}
        {!isVirtualKb && devtoolsKbd ? <Kbd k={devtoolsKbd} /> : null}
      </button>
      {p.nativeDesktop && p.hasPage ? (
        <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onShowPasskeys)}>
          <Icon name="key" cls="sm" />
          <span className="grow ell">{t("browser.passkeys")}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="mi"
        role="menuitem"
        aria-disabled={!p.hasPage || undefined}
        onClick={() => p.hasPage && runAndClose(p.onOpenExternal)}
      >
        <Icon name="externalLink" cls="sm" />
        <span className="grow ell">{t("browser.openExternal")}</span>
        {!isVirtualKb && externalKbd ? <Kbd k={externalKbd} /> : null}
      </button>

      <hr className="msep" />

      <button type="button" className="mi" role="menuitem" onClick={() => setView("extensions")}>
        <Icon name="puzzle" cls="sm" />
        <span className="grow ell">{t("browser.extensions")}</span>
        <Icon name="chev" cls="sm mi-more" />
      </button>

      <hr className="msep" />

      <button
        type="button"
        className="mi"
        role="menuitem"
        aria-disabled={!p.hasPage || !p.canSendToAgent || undefined}
        onClick={() => p.hasPage && p.canSendToAgent && runAndClose(p.onSendToAgent)}
      >
        <Icon name="agent" cls="sm" />
        <span className="grow ell">{t("browser.sendToAgent")}</span>
      </button>
      {p.onOpenActivity ? (
        <>
          <button
            type="button"
            className="mi"
            role="menuitem"
            onClick={() => runAndClose(() => p.onOpenActivity?.("downloads"))}
          >
            <Icon name="download" cls="sm" />
            <span className="grow ell">{t("browser.downloads")}</span>
          </button>
          <button
            type="button"
            className="mi"
            role="menuitem"
            onClick={() => runAndClose(() => p.onOpenActivity?.("permissions"))}
          >
            <Icon name="shield" cls="sm" />
            <span className="grow ell">{t("browser.sitePermissions")}</span>
          </button>
        </>
      ) : null}
      <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onOpenHistory)}>
        <Icon name="history" cls="sm" />
        <span className="grow ell">{t("browser.history")}</span>
        {!isVirtualKb && historyKbd ? <Kbd k={historyKbd} /> : null}
      </button>
      <button type="button" className="mi" role="menuitem" onClick={() => runAndClose(p.onOpenSettings)}>
        <Icon name="gear" cls="sm" />
        <span className="grow ell">{t("browser.settings")}</span>
      </button>
    </div>
  );
}
