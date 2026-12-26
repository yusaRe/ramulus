import { useCallback, useEffect } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useSettingsClosing, useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/lazy-chunk.tsx";

/** Keep the first import dismissible while the navigation and its controls load. */
export function SettingsPending() {
  const { ui, overlays } = useShell();
  const t = useT();
  const tier = useFormTier();
  const docked = tier === "wide" || tier === "medium-dock";
  const closing = useSettingsClosing();
  const close = useCallback(() => ui.getState().set(() => ({ settings: null, settingsTarget: null })), [ui]);

  useEffect(() => {
    if (closing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || overlays.hasOverlay()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, closing, overlays]);

  if (closing) return null;
  return (
    <div className="set-veil is-opening">
      {!docked ? <span className="set-opening-title">{t("set.title")}</span> : null}
      <button type="button" className="ibtn set-opening-close" aria-label={t("set.close")} onClick={close}>
        <Icon name="x" cls="sm" />
      </button>
      <div className="set-nav" aria-hidden={docked}>
        <SurfacePending variant={docked ? "sidebar" : "list"} />
      </div>
      {docked ? (
        <div className="set-stage">
          <div className="set-main">
            <div className="set-page">
              <SurfacePending variant="list" />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
