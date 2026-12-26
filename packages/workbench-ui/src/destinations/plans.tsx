// Plans destination lazy shell: keeps plans-views, plans-editor, and plans.css out of initial Workbench boot.

import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { entityCopyItems } from "../model/entity-copy.ts";
import type { DestDef, TabInfo } from "../shell/types.ts";
import { useUi } from "../state/ui-store.ts";
import { lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import { keyArg, keyType } from "../workbench/keys.ts";
import { DestFilter } from "./common.tsx";

const overviewKey = "plans:overview";
const plansViews = lazyModule(() => import("./plans-views.tsx"));
const PlansBody = plansViews.pick("PlansBody", null);
const PlansHeaderAction = plansViews.pick("PlansHeaderAction", null);
const PlansRender = plansViews.pick("PlansRender", <SurfacePending variant="list" labelKey="plans.loading" />);
const PlansRightRender = plansViews.pick("PlansRightRender", null);
const PlansCrumb = plansViews.pick("PlansCrumb", null);

function PlansTop() {
  const hasSchedules = useHostTree((s) => s.schedules.length > 0);
  const hasFilter = useUi((s) => Boolean(s.filter.plans));
  return hasSchedules || hasFilter ? <DestFilter dest="plans" label="plans.filter" /> : null;
}

function usePlansTabInfo(key: string): TabInfo {
  useEnsureDeferredSnapshot(true);
  const t = useT();
  const type = keyType(key);
  const arg = keyArg(key);
  const schedule = useHostTree((s) => (type === "schedule" ? s.schedules.find((x) => x.id === arg) : undefined));
  const run = useHostTree((s) => (type === "run" ? s.runs.find((x) => x.id === arg) : undefined));
  if (run)
    return {
      title: t("plans.runTab", { title: run.title }),
      icon: "sched",
      menu: (api) => entityCopyItems(api, { kind: "run", runId: run.id, scheduleId: run.scheduleId ?? undefined }),
    };
  return {
    title: schedule?.title ?? t("plans.title"),
    icon: "calendarClock",
    ...(schedule ? { menu: (api) => entityCopyItems(api, { kind: "plan", scheduleId: schedule.id }) } : {}),
  };
}

export const plansDestination: DestDef = {
  id: "plans",
  label: "rail.plans",
  railLabel: "rail.plans.short",
  icon: "calendarClock",
  tree: "folder",
  SidebarTop: PlansTop,
  SidebarBody: PlansBody,
  HeaderAction: PlansHeaderAction,
  tabs: { seed: () => [overviewKey], fill: () => overviewKey, useInfo: usePlansTabInfo, Render: PlansRender },
  right: {
    tabs: [
      { id: "runs", icon: "calendarClock", title: "plans.right.runs" },
      { id: "info", icon: "info", title: "plans.right.info" },
    ],
    Render: PlansRightRender,
  },
  Crumb: PlansCrumb,
  preload: () => {
    void plansViews.preload();
  },
};
