import { useCssZoom } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useKeyboardValue } from "../shell/keyboard.ts";

/** Follow the same unoccluded orientation as the shell, including while typing. */
export function useTalkInTab(talk = true): boolean {
  const enabled = useDeviceEnvironment().formFactor === "tablet" && talk;
  const zoom = useCssZoom();
  return useKeyboardValue(enabled, zoom, (kb) => enabled && kb.stableWidth >= kb.stableHeight);
}

export const TALK_TAB_MENU = "ramulus:talk-tab-menu";

/** Route directly to this pane's mounted Talk view. A split can have several visible readers. */
export function openTalkTabMenu(anchor: HTMLElement) {
  const talk = anchor.closest(".pane")?.querySelector("[data-tab-panel]:not([inert]) > .companion-talk-stage");
  talk?.dispatchEvent(new CustomEvent(TALK_TAB_MENU, { detail: anchor }));
}
