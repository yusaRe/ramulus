import type { DestDef } from "../../shell/types.ts";
import { deferredSurface, lazyModule, SurfacePending } from "../../ui/lazy-chunk.tsx";
import { destinationCrumb, staticDestinationTab } from "../common.tsx";

const historySidebar = lazyModule(() => import("./HistorySidebar.tsx"));
const HistoryTop = historySidebar.pick("HistoryTop", null);
const HistoryBody = historySidebar.pick("HistoryBody", null);
const HistoryPage = deferredSurface(
  () => import("./HistoryPage.tsx").then((m) => ({ default: m.HistoryPage })),
  <SurfacePending variant="list" labelKey="history.quick.loading" />,
);

const baseHistoryTabs = staticDestinationTab("history:home", "history.title", "sched", HistoryPage);

export const historyDestination: DestDef = {
  id: "history",
  label: "rail.history",
  railLabel: "rail.history.short",
  icon: "sched",
  SidebarTop: HistoryTop,
  SidebarBody: HistoryBody,
  tabs: {
    ...baseHistoryTabs,
    bodyFlex: () => true,
  },
  Crumb: destinationCrumb("rail.history"),
  preload: () => {
    void historySidebar.preload();
    void HistoryPage.preload();
  },
};
