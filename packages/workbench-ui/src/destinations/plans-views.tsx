import { entityCopyItems } from "../model/entity-copy.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./plans.css";
import "../styles/pages.css";
import {
  type Agent,
  type HostCapacitySnapshot,
  type Schedule,
  shortenIdentifier,
  unscopeIdentifier,
  type WorkRun,
} from "@ramulus/core";
import { useCallback, useMemo, useState } from "react";
import { openCompanionViewTab } from "../companion/keys.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { type T, useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../icons.tsx";
import { sortProjects, workspacesOf } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarInlineEmpty } from "../shell/SidebarPrimitives.tsx";
import { TreeRow } from "../shell/TreeRow.tsx";
import type { TabInfo } from "../shell/types.ts";
import { type PlanSubmission, type PlansSourceFilter, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { PullToRefresh } from "../ui/PullToRefresh.tsx";
import { EntityIdChip } from "../workbench/EntityIdChip.tsx";
import { agentKey, keyArg, keyType } from "../workbench/keys.ts";
import { effortLabel } from "../workbench/ModelPicker.tsx";
import { MobileDestToolbar, RightEmpty, Section, StaticRow } from "./common.tsx";
import { PlanEditor, scheduleKey, scheduleTime, weekName } from "./plans-editor.tsx";
import { canManagePlansWorkspace, type PlanInput, PlanMutationStatus, usePlanMutation } from "./plans-mutation.tsx";

const overviewKey = "plans:overview";
const runKey = (id: string) => `run:${id}`;
const pad = (time: number) => String(time).padStart(2, "0");

function cadenceText(schedule: Schedule, t: T, locale: string) {
  const { cadence } = schedule;
  if (cadence.kind === "hourly") return t("plans.cadence.hourlyTime", { minute: pad(cadence.minute) });
  const time = `${pad(cadence.hour)}:${pad(cadence.minute)}`;
  return cadence.kind === "weekly"
    ? t("plans.cadence.weeklyTime", { time, day: weekName(cadence.weekday, locale) })
    : t(`plans.cadence.${cadence.kind}Time`, { time });
}

function planState(schedule: Schedule, last?: WorkRun) {
  if (!schedule.executionAuthorized) return "revoked";
  if (!schedule.enabled) return "paused";
  if (last?.status === "rejected") return "failed";
  return "enabled";
}

const planGlyph: Record<ReturnType<typeof planState>, Agent["state"]> = {
  enabled: "idle",
  paused: "paused",
  revoked: "waiting",
  failed: "failed",
};
const runGlyph: Record<WorkRun["status"], Agent["state"]> = {
  queued: "idle",
  held: "waiting",
  starting: "running",
  running: "running",
  stopping: "running",
  completed: "done",
  failed: "failed",
  interrupted: "paused",
  rejected: "failed",
  skipped: "paused",
  unknown: "unknown",
  cancelled: "paused",
};

function isCompanionSchedule(schedule: Schedule): boolean {
  return schedule.target.kind === "companion_trigger" || Boolean(schedule.companionId) || schedule.workspaceId === null;
}

function isCompanionRun(run: WorkRun): boolean {
  return Boolean(run.companionId) || Boolean(run.triggerId) || run.workspaceId === null;
}

function useWhere(workspaceId: string | null, companionId?: string | null) {
  const t = useT();
  const host = useHostStore();
  const companions = useHostTree((s) => s.allCompanions ?? s.companions);
  const source = useHostTree((s) =>
    (s.hostSources?.length ?? 0) > 1 && workspaceId ? host.directory?.sourceForWorkspace(workspaceId)?.name : null,
  );
  const workspace = useHostTree((s) => (workspaceId ? s.workspaces.find((w) => w.id === workspaceId) : undefined));
  const project = useHostTree((s) => s.projects.find((p) => p.id === workspace?.projectId));
  if (!workspaceId) {
    const companion = companionId ? companions.find((p) => p.companionId === companionId) : undefined;
    return [companion?.name, t("plans.companionBadge")].filter(Boolean).join(" · ");
  }
  return [source, project?.name, workspace?.name].filter(Boolean).join(" / ");
}

function usePlanManagement(workspaceId?: string | null) {
  const host = useHostStore();
  return useHostTree((state) => {
    if (workspaceId === null) {
      if (state.connection !== "live") return false;
      const primary = state.hostSources?.find((s) => s.local) ?? state.hostSources?.[0];
      if (!primary || primary.local || !primary.capabilities) return true;
      return primary.capabilities.includes("operate");
    }
    if (workspaceId) return canManagePlansWorkspace(host, workspaceId);
    return state.workspaces.some((w) => !w.archived && canManagePlansWorkspace(host, w.id));
  });
}

function usePlanCapability(workspaceId: string | null, _capability: "run" | "stop") {
  const host = useHostStore();
  return useHostTree((state) => {
    if (workspaceId) return canManagePlansWorkspace(host, workspaceId);
    const primary = state.hostSources?.find((s) => s.local) ?? state.hostSources?.[0];
    if (!primary || primary.local || !primary.capabilities) return true;
    return primary.capabilities.includes("operate");
  });
}

function useUnknownRunActions(run: WorkRun, opts?: { releaseVia?: (target: WorkRun) => Promise<void> }) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const [checking, setChecking] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  const checkUnknown = useCallback(async () => {
    if (!run.agentId || checking || dismissing) return;
    setChecking(true);
    try {
      const res = await runCommand(host, "agent.reconcileUnknown", { agentId: run.agentId, mode: "check" });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return;
      }
      const settledAs = res.receipt?.result?.settledAs;
      const backfilled = res.receipt?.result?.backfilled === "true";
      if (backfilled) api.overlays.toast(t("recovery.recoveredReply"), { kind: "ok" });
      else if (settledAs === "interrupted") api.overlays.toast(t("recovery.confirmedInterrupted"), { kind: "ok" });
      else if (settledAs === "completed") api.overlays.toast(t("recovery.checked"), { kind: "ok" });
      else api.overlays.toast(t("recovery.stillUnknown"), { kind: "info" });
    } finally {
      setChecking(false);
    }
  }, [api, checking, dismissing, host, run.agentId, t]);

  const releaseWorkRun = useCallback(
    async (target: WorkRun) => {
      if (opts?.releaseVia) {
        await opts.releaseVia(target);
        return;
      }
      const res = await runCommand(host, "workRun.release", { runId: target.id, revision: target.revision });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
      } else if (res.receipt?.status === "accepted") {
        api.overlays.toast(t("plans.releasedToast"), { kind: "ok" });
      }
    },
    [api, host, opts, t],
  );

  const dismissUnknown = useCallback(async () => {
    if (checking || dismissing) return;
    const ok = await api.overlays.confirm(
      run.agentId
        ? {
            title: t("plans.dismissUnknownTitle"),
            body: t("plans.dismissUnknownAgentBody"),
            ok: t("plans.dismissUnknown"),
          }
        : {
            title: t("plans.releaseRun"),
            body: t("plans.releaseBody"),
            ok: t("plans.releaseRun"),
          },
    );
    if (!ok) return;
    setDismissing(true);
    try {
      if (run.agentId) {
        const res = await runCommand(host, "agent.reconcileUnknown", { agentId: run.agentId, mode: "settle" });
        if (res.transportUnknown) {
          api.overlays.toast(res.error ?? t("plans.unconfirmedReceipt"), { kind: "err" });
          return;
        }
        if (res.receipt?.status === "accepted") {
          if (res.receipt.result?.runId === run.id) {
            api.overlays.toast(
              t(res.receipt.result.backfilled === "true" ? "recovery.recoveredReply" : "plans.releasedToast"),
              { kind: "ok" },
            );
            return;
          }
          const latest = host.getState().runs.find((r) => r.id === run.id) ?? run;
          if (latest.status === "unknown" && latest.releasedAt === null) {
            await releaseWorkRun(latest);
          } else {
            api.overlays.toast(t("plans.releasedToast"), { kind: "ok" });
          }
          return;
        }
        const latest = host.getState().runs.find((r) => r.id === run.id) ?? run;
        if (latest.status === "unknown" && latest.releasedAt === null) {
          await releaseWorkRun(latest);
        } else if (res.error) {
          api.overlays.toast(res.error, { kind: "err" });
        }
        return;
      }
      await releaseWorkRun(run);
    } finally {
      setDismissing(false);
    }
  }, [api, checking, dismissing, host, releaseWorkRun, run, t]);

  return {
    checking,
    dismissing,
    busy: checking || dismissing,
    checkUnknown,
    dismissUnknown,
  };
}

function useNewPlan() {
  const api = useShell();
  const t = useT();
  return (options: { workspaceId?: string; existing?: Schedule; template?: Schedule } = {}) => {
    api.overlays.dialog((close) => <PlanEditor {...options} close={close} />, {
      title: t(options.existing ? "plans.edit" : options.template ? "plans.duplicate" : "plans.create"),
      cls: "wiz wide plans-dialog",
    });
  };
}

function NewPlan({
  workspaceId,
  iconOnly = false,
  compactLabel = false,
  size,
}: {
  workspaceId?: string;
  iconOnly?: boolean;
  compactLabel?: boolean;
  size?: "xs" | "sm";
}) {
  const t = useT();
  const open = useNewPlan();
  const enabled = usePlanManagement(workspaceId);
  const label = t(compactLabel ? "dest.newPlan" : "plans.create");
  const cls = iconOnly ? `ibtn${size ? ` ${size}` : ""}` : `btn primary${size ? ` ${size}` : ""}`;
  return (
    <button
      type="button"
      className={cls}
      disabled={!enabled}
      aria-label={label}
      data-tip={enabled ? (iconOnly ? label : undefined) : t("plans.createOnly")}
      onClick={() => open(workspaceId ? { workspaceId } : {})}
    >
      <Icon name="plus" cls={size === "xs" ? "xs" : "sm"} />
      {iconOnly ? null : <span>{label}</span>}
    </button>
  );
}

function PlansBody() {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const host = useHostStore();
  const schedules = useHostTree((s) => s.schedules);
  const companions = useHostTree((s) => s.allCompanions ?? s.companions);
  const sourceFilter = useUi((s) => s.plansSourceFilter);
  const sidebarOrder = useUi((s) => s.prefs.sidebarOrder);
  const q = useUi((s) => (s.filter.plans ?? "").trim().toLowerCase());
  const current = useUi((s) => (s.dest === "plans" ? api.activeKey() : null));
  const orderedProjects = useMemo(() => {
    const grouped = new Map<string, typeof workspaces>();
    for (const workspace of workspaces) {
      const list = grouped.get(workspace.projectId);
      if (list) list.push(workspace);
      else grouped.set(workspace.projectId, [workspace]);
    }
    return sortProjects(projects, sidebarOrder.projects).map((project) => ({
      project,
      ordered: workspacesOf(project.id, grouped.get(project.id) ?? [], sidebarOrder.workspaces[project.id]),
    }));
  }, [projects, sidebarOrder.projects, sidebarOrder.workspaces, workspaces]);
  const { byWorkspace, companionSchedules } = useMemo(() => {
    const byWorkspace = new Map<string, Schedule[]>();
    const companionSchedules: Schedule[] = [];
    for (const schedule of schedules) {
      if (isCompanionSchedule(schedule) || schedule.workspaceId === null) {
        companionSchedules.push(schedule);
      } else {
        const siblings = byWorkspace.get(schedule.workspaceId);
        if (siblings) siblings.push(schedule);
        else byWorkspace.set(schedule.workspaceId, [schedule]);
      }
    }
    return { byWorkspace, companionSchedules };
  }, [schedules]);
  const rows = useMemo(() => {
    if (sourceFilter === "companion") return [];
    return orderedProjects
      .map(({ project, ordered }) => ({
        project,
        workspaces: ordered
          .map((workspace) => {
            const entries = byWorkspace.get(workspace.id) ?? [];
            if (!q || workspace.name.toLowerCase().includes(q) || project.name.toLowerCase().includes(q)) {
              return { workspace, entries };
            }
            return {
              workspace,
              entries: entries.filter(
                (schedule) =>
                  schedule.title.toLowerCase().includes(q) ||
                  cadenceText(schedule, t, locale).toLowerCase().includes(q),
              ),
            };
          })
          .filter(({ entries }) => entries.length),
      }))
      .filter((row) => row.workspaces.length);
  }, [byWorkspace, locale, orderedProjects, q, sourceFilter, t]);
  const companionEntries = useMemo(() => {
    if (sourceFilter === "workbench") return [];
    if (!q || t("plans.companionBadge").toLowerCase().includes(q)) return companionSchedules;
    const names = new Map(companions.map((companion) => [companion.companionId, companion.name]));
    return companionSchedules.filter((schedule) => {
      const companionId =
        schedule.companionId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.companionId : null);
      return (
        (companionId && names.get(companionId)?.toLowerCase().includes(q)) ||
        schedule.title.toLowerCase().includes(q) ||
        cadenceText(schedule, t, locale).toLowerCase().includes(q)
      );
    });
  }, [locale, companionSchedules, companions, q, sourceFilter, t]);

  const renderScheduleRow = (schedule: Schedule, si: number) => {
    const state = planState(schedule);
    const when =
      schedule.nextAt === null ? t(`plans.state.${state}`) : scheduleTime(schedule.nextAt, schedule.timeZone, locale);
    const compactWhen =
      schedule.nextAt === null
        ? t(`plans.state.${state}`)
        : formatSidebarPlanTime(locale, schedule.timeZone, schedule.nextAt);
    const key = scheduleKey(schedule.id);
    return (
      <TreeRow
        key={key}
        d={0}
        index={si}
        leaf
        cls="sched"
        title={schedule.title}
        id={<span className="plans-sb-dot" data-state={state} aria-hidden="true" />}
        meta={compactWhen}
        aria={`${schedule.title} · ${cadenceText(schedule, t, locale)} · ${t(`plans.state.${state}`)}`}
        current={current === key}
        tabKey={key}
        tip={`${cadenceText(schedule, t, locale)} · ${when}`}
        onContextMenu={(e) => {
          e.preventDefault();
          api.overlays.menu(e.currentTarget, entityCopyItems(api, { kind: "plan", scheduleId: schedule.id }), {
            point: { x: e.clientX, y: e.clientY },
          });
        }}
        onOpen={() => api.openTab(key, { dest: "plans" })}
      />
    );
  };

  if (q && !rows.length && !companionEntries.length) {
    return <SidebarInlineEmpty d={0} text={t("plans.noMatch")} />;
  }
  return (
    <div style={{ paddingBottom: 16 }}>
      {!q ? (
        <div className="plans-sb-overview">
          <StaticRow
            icon="calendarClock"
            title={t("plans.title")}
            meta={String(schedules.length)}
            current={current === overviewKey}
            onOpen={() => api.openTab(overviewKey, { dest: "plans" })}
          />
        </div>
      ) : null}
      {rows.flatMap(({ project, workspaces: groups }) =>
        groups.map(({ workspace, entries }) => {
          const title =
            project.name && project.name !== workspace.name ? `${project.name} / ${workspace.name}` : workspace.name;
          return (
            <Section
              key={workspace.id}
              title={title}
              n={entries.length}
              action={
                canManagePlansWorkspace(host, workspace.id) ? (
                  <span className="plans-sec-add">
                    <NewPlan workspaceId={workspace.id} iconOnly size="xs" />
                  </span>
                ) : undefined
              }
            >
              {entries.map((schedule, si) => renderScheduleRow(schedule, si))}
            </Section>
          );
        }),
      )}
      {companionEntries.length > 0 ? (
        <Section title={t("plans.filter.companion")} n={companionEntries.length}>
          {companionEntries.map((schedule, si) => renderScheduleRow(schedule, si))}
        </Section>
      ) : null}
    </div>
  );
}

function ScheduleRow({ schedule, recent }: { schedule: Schedule; recent?: WorkRun }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostStore();
  const companionId =
    schedule.companionId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.companionId : null);
  const where = useWhere(schedule.workspaceId, companionId);
  const isCompanion = isCompanionSchedule(schedule);
  const state = planState(schedule, recent);
  const label = t(`plans.state.${state}`);
  const manage = usePlanManagement(schedule.workspaceId);
  const mutation = usePlanMutation(
    host,
    {
      workspaceId: schedule.workspaceId ?? `companion:${companionId ?? "default"}`,
      key: scheduleKey(schedule.id),
      title: schedule.title,
    },
    (receipt) => {
      if (receipt.status === "rejected") {
        api.overlays.toast(receipt.error?.message ?? t("plans.status.rejected"), { kind: "err" });
      }
    },
  );
  const editable = manage && !mutation.locked;
  const when =
    schedule.nextAt === null
      ? label
      : t("plans.nextAt", { time: formatCompactPlanDate(locale, schedule.timeZone, schedule.nextAt) });
  return (
    <div className="drow">
      <span className="dtile">
        <Icon name={isCompanion ? "companion" : "calendarClock"} />
        {state !== "enabled" && (
          <span className="dbadge">
            <Glyph state={planGlyph[state]} label={label} />
          </span>
        )}
      </span>
      <div className="dmain">
        <button
          type="button"
          onContextMenu={(e) => {
            e.preventDefault();
            api.overlays.menu(e.currentTarget, entityCopyItems(api, { kind: "plan", scheduleId: schedule.id }), {
              point: { x: e.clientX, y: e.clientY },
            });
          }}
          className="drow-open"
          onClick={() => api.openTab(scheduleKey(schedule.id), { dest: "plans" })}
        >
          <span className="dtitle">
            {schedule.title}
            {isCompanion ? (
              <>
                {" "}
                <span className="tag">{t("plans.companionBadge")}</span>
              </>
            ) : null}
          </span>
        </button>
        <div className="ddesc">
          {state === "failed" && <span className="err">{label} · </span>}
          {[cadenceText(schedule, t, locale), where].filter(Boolean).join(" · ")}
        </div>
      </div>
      <div className="dtrail num plans-schedule-trail">
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={schedule.enabled}
          disabled={!editable || (!schedule.enabled && !schedule.executionAuthorized)}
          aria-label={t(schedule.enabled ? "plans.pause" : "plans.enable")}
          data-tip={t(schedule.enabled ? "plans.pause" : "plans.enable")}
          onClick={() =>
            void mutation.submit({
              type: "schedule.enable",
              scheduleId: schedule.id,
              revision: schedule.revision,
              enabled: !schedule.enabled,
            })
          }
        />
        <span>{when}</span>
      </div>
    </div>
  );
}

function RunRow({
  run,
  showTitle = false,
  showQueueActions = false,
}: {
  run: WorkRun;
  showTitle?: boolean;
  showQueueActions?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostStore();
  const agent = useHostTree((s) => s.agents.find((a) => a.id === run.agentId));
  const manage = usePlanManagement(run.workspaceId);
  const canRun = usePlanCapability(run.workspaceId, "run");
  const canStop = usePlanCapability(run.workspaceId, "stop");
  const live = useHostTree((s) => (host.connectionForWorkspace?.(run.workspaceId ?? "") ?? s.connection) === "live");
  const [rowBusy, setRowBusy] = useState(false);
  const unknownActions = useUnknownRunActions(run);
  const label = t(`plans.status.${run.status}`);
  const unresolvedUnknown = run.status === "unknown" && run.releasedAt === null;
  const resumable = showQueueActions && run.status === "held";
  const cancellable = showQueueActions && (run.status === "queued" || run.status === "held");
  const busy = rowBusy || unknownActions.busy;

  const resumeHeld = async () => {
    if (busy || !live || !canRun) return;
    setRowBusy(true);
    try {
      const res = await runCommand(host, "workRun.resume", { runId: run.id, revision: run.revision });
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
    } finally {
      setRowBusy(false);
    }
  };

  const cancelQueued = async () => {
    if (busy || !live || !canStop) return;
    const ok = await api.overlays.confirm({
      title: t(run.turnId ? "plans.stopRun" : "plans.cancelRun"),
      body: t("plans.cancelBody"),
      danger: true,
    });
    if (!ok) return;
    setRowBusy(true);
    try {
      const res = await runCommand(host, "workRun.cancel", { runId: run.id, revision: run.revision });
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
    } finally {
      setRowBusy(false);
    }
  };

  return (
    <div className="drow plans-run-row">
      <span className="dtile">
        {agent ? <ExecLogo executor={agent.executor} /> : <Icon name="calendarClock" />}
        <span className="dbadge">
          <Glyph state={runGlyph[run.status]} label={label} />
        </span>
      </span>
      <div className="dmain">
        <button
          type="button"
          onContextMenu={(e) => {
            e.preventDefault();
            api.overlays.menu(
              e.currentTarget,
              entityCopyItems(api, { kind: "run", runId: run.id, scheduleId: run.scheduleId ?? undefined }),
              { point: { x: e.clientX, y: e.clientY } },
            );
          }}
          className="drow-open"
          onClick={() => api.openTab(runKey(run.id), { dest: "plans" })}
        >
          <span className="dtitle">{showTitle ? run.title : [label, agent?.title].filter(Boolean).join(" · ")}</span>
        </button>
        {(showTitle || run.reason) && (
          <div className="ddesc">{[showTitle && label, run.reason].filter(Boolean).join(" · ")}</div>
        )}
      </div>
      <div className="dtrail">
        {unresolvedUnknown && manage && (
          <button
            type="button"
            className="btn sm primary plans-run-act"
            disabled={busy || !live}
            aria-busy={unknownActions.dismissing || undefined}
            onClick={() => void unknownActions.dismissUnknown()}
          >
            {unknownActions.dismissing ? <span className="spin" /> : <Icon name="check" cls="xs" />}
            {t("plans.dismissUnknown")}
          </button>
        )}
        {resumable && canRun && (
          <button
            type="button"
            className="btn sm primary plans-run-act"
            disabled={busy || !live}
            aria-busy={rowBusy || undefined}
            onClick={() => void resumeHeld()}
          >
            {rowBusy ? <span className="spin" /> : <Icon name="play" cls="xs" />}
            {t("plans.resumeShort")}
          </button>
        )}
        {cancellable && canStop && (
          <button
            type="button"
            className="btn sm danger plans-run-act"
            disabled={busy || !live}
            onClick={() => void cancelQueued()}
          >
            <Icon name="stop" cls="xs" />
            {t("plans.cancelShort")}
          </button>
        )}
        {unresolvedUnknown && (
          <button
            type="button"
            className="btn sm plans-raw-link"
            onClick={() => api.openTab(runKey(run.id), { dest: "plans" })}
          >
            {t("plans.viewDetails")}
          </button>
        )}
        <time dateTime={new Date(run.scheduledAt ?? run.createdAt).toISOString()}>
          {formatShortDateTime(locale, run.scheduledAt ?? run.createdAt)}
        </time>
      </div>
    </div>
  );
}

const sidebarTimeFmtCache = new Map<string, Intl.DateTimeFormat>();
const sidebarDayFmtCache = new Map<string, Intl.DateTimeFormat>();
function formatSidebarPlanTime(locale: string, timeZone: string | undefined, ts: number): string {
  const diff = ts - Date.now();
  const key = `${locale}|${timeZone ?? ""}`;
  if (diff >= -3_600_000 && diff < 86_400_000) {
    let fmt = sidebarTimeFmtCache.get(key);
    if (!fmt) {
      if (sidebarTimeFmtCache.size > 32) sidebarTimeFmtCache.clear();
      fmt = new Intl.DateTimeFormat(locale, {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        ...(timeZone ? { timeZone } : {}),
      });
      sidebarTimeFmtCache.set(key, fmt);
    }
    return fmt.format(ts);
  }
  let fmt = sidebarDayFmtCache.get(key);
  if (!fmt) {
    if (sidebarDayFmtCache.size > 32) sidebarDayFmtCache.clear();
    fmt = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      ...(timeZone ? { timeZone } : {}),
    });
    sidebarDayFmtCache.set(key, fmt);
  }
  return fmt.format(ts);
}

const compactDateFmtCache = new Map<string, Intl.DateTimeFormat>();
function formatCompactPlanDate(locale: string, timeZone: string | undefined, ts: number): string {
  const key = `${locale}|${timeZone ?? ""}`;
  let fmt = compactDateFmtCache.get(key);
  if (!fmt) {
    if (compactDateFmtCache.size > 32) compactDateFmtCache.clear();
    fmt = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    });
    compactDateFmtCache.set(key, fmt);
  }
  return fmt.format(ts);
}

const shortDateTimeFmtCache = new Map<string, Intl.DateTimeFormat>();
function formatShortDateTime(locale: string, ts: number): string {
  let fmt = shortDateTimeFmtCache.get(locale);
  if (!fmt) {
    if (shortDateTimeFmtCache.size > 16) shortDateTimeFmtCache.clear();
    fmt = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
    shortDateTimeFmtCache.set(locale, fmt);
  }
  return fmt.format(ts);
}

function EmptyPlans() {
  const api = useShell();
  const t = useT();
  const canCreate = usePlanManagement();
  const hasWorkspace = useHostTree((s) => s.workspaces.some((w) => !w.archived));

  if (!hasWorkspace) {
    return (
      <EmptyState
        surface="destination"
        scene="plans"
        title={t("plans.none")}
        body={t("draft.noWorkspaceBody")}
        actions={
          <button type="button" className="btn primary" onClick={() => api.actions.addWorkspace()}>
            <Icon name="folderPlus" cls="sm" />
            <span>{t("create.addWorkspace")}</span>
          </button>
        }
      />
    );
  }
  return (
    <EmptyState
      surface="destination"
      scene="plans"
      title={t("plans.none")}
      body={t(canCreate ? "plans.noneHint" : "plans.createOnly")}
      actions={canCreate ? <NewPlan compactLabel /> : null}
    />
  );
}

function Overview() {
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const host = useHostStore();
  const currentHost = useHostTree((s) => s.host);
  const peerHosts = useHostTree((s) => s.peerHosts);
  const hostSources = useHostTree((s) => s.hostSources);
  const workspaces = useHostTree((s) => s.workspaces);
  const companions = useHostTree((s) => s.allCompanions ?? s.companions);
  const schedules = useHostTree((s) => s.schedules);
  const runs = useHostTree((s) => s.runs);
  const connection = useHostTree((s) => s.connection);
  const localConnection = hostSources?.find((src) => src.local)?.connection ?? connection;
  const sourceFilter = useUi((s) => s.plansSourceFilter);
  const pendingSubmissions = useUi((s) => s.planSubmissions);
  const setSourceFilter = (plansSourceFilter: PlansSourceFilter) =>
    api.ui.getState().set(() => ({ plansSourceFilter }));
  const storeCap = useHostTree((s) => s.capacity ?? null);
  const capRes = useHostResource<HostCapacitySnapshot>(
    host,
    localConnection === "live" && host.client.capacity && !storeCap ? "host:capacity" : null,
    (signal) => {
      if (!host.client.capacity) throw new Error("capacity endpoint unavailable");
      return host.client.capacity(signal);
    },
    {
      staleTimeMs: 30_000,
      tags: ["host:capacity"],
      enabled: Boolean(localConnection === "live" && host.client.capacity && !storeCap),
    },
  );
  const localCap = storeCap ?? capRes.data;
  const [hostFilter, setHostFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "enabled" | "paused" | "failed">("all");

  const hostCards = useMemo(() => {
    const cards: Array<{
      id: string;
      name: string;
      online: boolean;
      used: number | null;
      queued: number | null;
      platform: string | null;
    }> = [];
    if (currentHost) {
      cards.push({
        id: currentHost.id,
        name: currentHost.name,
        online: localConnection === "live",
        used: localCap?.slots.hostUsed ?? null,
        queued: localCap?.slots.queueUsed ?? null,
        platform: localCap ? `${localCap.platform.os}/${localCap.platform.arch}` : null,
      });
    }
    for (const peer of peerHosts ?? []) {
      cards.push({
        id: peer.hostId,
        name: peer.name,
        online: peer.enabled && peer.connection === "live",
        used: peer.capacity?.slots.hostUsed ?? null,
        queued: peer.capacity?.slots.queueUsed ?? null,
        platform: peer.capacity ? `${peer.capacity.platform.os}/${peer.capacity.platform.arch}` : peer.activeRoute,
      });
    }
    return cards;
  }, [currentHost, localCap, localConnection, peerHosts]);

  const activeConnection = useMemo(() => {
    if (hostFilter) {
      if (hostFilter === currentHost?.id) return localConnection;
      const peer = peerHosts?.find((p) => p.hostId === hostFilter);
      if (peer) return peer.connection;
      const ws = workspaces.find((w) => w.hostId === hostFilter);
      if (ws) return host.connectionForWorkspace?.(ws.id) ?? connection;
      return connection;
    }
    if (hostCards.some((c) => c.online)) return "live";
    return localConnection;
  }, [connection, currentHost?.id, host, hostCards, hostFilter, localConnection, peerHosts, workspaces]);

  const wsHostById = useMemo(() => new Map(workspaces.map((w) => [w.id, w.hostId])), [workspaces]);
  const companionHostById = useMemo(() => new Map(companions.map((p) => [p.companionId, p.hostId])), [companions]);

  const matchesSourceAndHost = useCallback(
    (item: { workspaceId: string | null; companionId?: string | null | undefined; isCompanion: boolean }) => {
      if (sourceFilter === "workbench" && item.isCompanion) return false;
      if (sourceFilter === "companion" && !item.isCompanion) return false;
      if (!hostFilter) return true;
      if (item.workspaceId && wsHostById.get(item.workspaceId) === hostFilter) return true;
      if (item.companionId && companionHostById.get(item.companionId) === hostFilter) return true;
      return false;
    },
    [sourceFilter, hostFilter, wsHostById, companionHostById],
  );

  const { latest, queue } = useMemo(() => {
    const latest = new Map<string, WorkRun>();
    const queue: WorkRun[] = [];
    for (const run of runs) {
      if (
        !matchesSourceAndHost({
          workspaceId: run.workspaceId,
          companionId: run.companionId ?? null,
          isCompanion: isCompanionRun(run),
        })
      ) {
        continue;
      }
      if (run.scheduleId) {
        const previous = latest.get(run.scheduleId);
        if (!previous || run.createdAt > previous.createdAt) latest.set(run.scheduleId, run);
      } else if (
        run.status === "queued" ||
        run.status === "held" ||
        (run.status === "unknown" && run.releasedAt === null)
      ) {
        queue.push(run);
      }
    }
    return { latest, queue };
  }, [matchesSourceAndHost, runs]);

  const filteredSchedules = useMemo(() => {
    const byScope = schedules.filter((s) => {
      const companionId = s.companionId ?? (s.target.kind === "companion_trigger" ? s.target.companionId : null);
      return matchesSourceAndHost({
        workspaceId: s.workspaceId,
        companionId,
        isCompanion: isCompanionSchedule(s),
      });
    });
    if (statusFilter === "all") return byScope;
    return byScope.filter((s) => {
      const st = planState(s, latest.get(s.id));
      if (statusFilter === "failed") return st === "failed" || st === "revoked";
      return st === statusFilter;
    });
  }, [latest, matchesSourceAndHost, schedules, statusFilter]);

  const statusCounts = useMemo(() => {
    const byScope = schedules.filter((s) => {
      const companionId = s.companionId ?? (s.target.kind === "companion_trigger" ? s.target.companionId : null);
      return matchesSourceAndHost({
        workspaceId: s.workspaceId,
        companionId,
        isCompanion: isCompanionSchedule(s),
      });
    });
    let enabled = 0;
    let paused = 0;
    let failed = 0;
    for (const s of byScope) {
      const st = planState(s, latest.get(s.id));
      if (st === "enabled") enabled++;
      else if (st === "paused") paused++;
      else failed++;
    }
    return { all: byScope.length, enabled, paused, failed };
  }, [latest, matchesSourceAndHost, schedules]);

  const hasCompanionItems = useMemo(
    () => schedules.some((s) => isCompanionSchedule(s)) || runs.some((r) => isCompanionRun(r)),
    [runs, schedules],
  );
  const hasPendingSubmissions = useMemo(
    () =>
      Object.values(pendingSubmissions).some((req) => workspaces.some((workspace) => workspace.id === req.workspaceId)),
    [pendingSubmissions, workspaces],
  );
  const isCompletelyEmpty =
    schedules.length === 0 &&
    queue.length === 0 &&
    !hasPendingSubmissions &&
    sourceFilter === "all" &&
    hostFilter === null;
  const showSourceFilter = hasCompanionItems || sourceFilter !== "all";
  const showHostFilter = hostCards.length > 1 || hostFilter !== null;
  const activeHostCard = hostFilter ? (hostCards.find((c) => c.id === hostFilter) ?? null) : null;

  const openHostMenu = (anchor: HTMLElement) => {
    const formatHostSub = (c: (typeof hostCards)[number]) => {
      const parts: string[] = [];
      if (c.used !== null) {
        parts.push(t("plans.capacityActive", { used: c.used }));
      }
      if (c.queued) parts.push(t("plans.capacityQueued", { n: c.queued }));
      if (!c.online) parts.push(t("conn.deviceOffline"));
      return parts.join(" · ") || undefined;
    };
    api.overlays.menu(anchor, [
      {
        label: t("plans.filterHostAll"),
        icon: "globe",
        checked: hostFilter === null,
        run: () => setHostFilter(null),
      },
      { sep: true },
      ...hostCards.map((c) => {
        const sub = formatHostSub(c);
        return {
          label: c.name,
          icon: "server" as const,
          ...(sub ? { sub } : {}),
          checked: hostFilter === c.id,
          run: () => setHostFilter(hostFilter === c.id ? null : c.id),
        };
      }),
    ]);
  };

  if (isCompletelyEmpty) {
    return (
      <PullToRefresh
        className="plans-ptr-empty"
        onRefresh={async () => {
          await host.recheck?.();
        }}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        {activeConnection === "live" ? (
          <EmptyPlans />
        ) : activeConnection === "connecting" ? (
          <SurfacePending variant="list" labelKey="plans.loading" />
        ) : (
          <EmptyState surface="destination" scene="offline" title={t("plans.unavailable")} />
        )}
      </PullToRefresh>
    );
  }

  return (
    <PullToRefresh
      onRefresh={async () => {
        await host.recheck?.();
      }}
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
    >
      {tier === "mobile" ? (
        <MobileDestToolbar
          ariaLabel={t("dest.filter")}
          pills={[
            {
              id: "all",
              label: t("plans.filter.all"),
              count: statusCounts.all,
              active: statusFilter === "all",
              onSelect: () => setStatusFilter("all"),
            },
            {
              id: "enabled",
              label: t("plans.state.enabled"),
              count: statusCounts.enabled,
              active: statusFilter === "enabled",
              onSelect: () => setStatusFilter("enabled"),
            },
            {
              id: "paused",
              label: t("plans.state.paused"),
              count: statusCounts.paused,
              active: statusFilter === "paused",
              onSelect: () => setStatusFilter("paused"),
            },
            {
              id: "failed",
              label: t("plans.state.failed"),
              count: statusCounts.failed,
              active: statusFilter === "failed",
              onSelect: () => setStatusFilter("failed"),
            },
          ]}
          trailing={<NewPlan size="sm" compactLabel />}
        />
      ) : null}
      <div className="doc dpage plans-page" data-mob-overview="true">
        <div className="head-row">
          <h1>{t("plans.title")}</h1>
          {tier !== "mobile" ? (
            <div className="acts">
              <NewPlan size="sm" />
            </div>
          ) : null}
        </div>
        {showSourceFilter || showHostFilter ? (
          <div className="plans-toolbar">
            {showSourceFilter ? (
              <fieldset
                className="plans-source-bar"
                aria-label={t("plans.filter")}
                style={{ border: 0, margin: 0, padding: 0 }}
              >
                <div className="seg plans-segment">
                  {(["all", "workbench", "companion"] as const).map((src) => (
                    <button
                      key={src}
                      type="button"
                      aria-pressed={sourceFilter === src}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setSourceFilter(src);
                      }}
                    >
                      {t(`plans.filter.${src}`)}
                    </button>
                  ))}
                </div>
              </fieldset>
            ) : null}
            {showHostFilter ? (
              <button
                type="button"
                className={`plans-cap-pill plans-host-trigger${hostFilter !== null ? " is-active" : ""}`}
                aria-haspopup="menu"
                aria-label={t("plans.capacityStrip")}
                onClick={(ev) => openHostMenu(ev.currentTarget)}
              >
                <span
                  className={`plans-cap-dot${activeHostCard ? (activeHostCard.online ? " is-ok" : " is-off") : hostCards.some((c) => c.online) ? " is-ok" : " is-off"}`}
                  aria-hidden="true"
                />
                <span className="ell">{activeHostCard ? activeHostCard.name : t("plans.filterHostAll")}</span>
                {activeHostCard && activeHostCard.used !== null ? (
                  <span className="num dim">{t("plans.capacityActive", { used: activeHostCard.used })}</span>
                ) : null}
                <Icon name="down" cls="xs" />
              </button>
            ) : null}
          </div>
        ) : null}
        {activeConnection !== "live" &&
          (activeConnection === "connecting" ? (
            <SurfacePending variant="inline" labelKey="plans.loading" />
          ) : (
            <p className="empty-note">{t("plans.unavailable")}</p>
          ))}
        <PendingPlanResults />
        <h2 className="dsec">
          {t("plans.automations")} <span className="n">{filteredSchedules.length}</span>
        </h2>
        {filteredSchedules.length ? (
          <div className="dcard">
            {filteredSchedules.map((schedule) => {
              const recent = latest.get(schedule.id);
              return <ScheduleRow key={schedule.id} schedule={schedule} {...(recent ? { recent } : {})} />;
            })}
          </div>
        ) : (
          <EmptyState
            surface="section"
            scene="plans"
            title={t(
              statusFilter === "all" && hostFilter === null && sourceFilter === "all"
                ? "plans.noAutomations"
                : "plans.noMatch",
            )}
          />
        )}
        {queue.length ? (
          <>
            <h2 className="dsec">
              {t("plans.queue")} <span className="n">{queue.length}</span>
            </h2>
            <div className="dcard">
              {queue.map((run) => (
                <RunRow key={run.id} run={run} showTitle showQueueActions />
              ))}
            </div>
          </>
        ) : null}
      </div>
    </PullToRefresh>
  );
}

function PendingPlanResults() {
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const pending = useUi((s) => s.planSubmissions);
  const entries = Object.entries(pending).filter(([, request]) =>
    workspaces.some((workspace) => workspace.id === request.workspaceId),
  );
  if (!entries.length) return null;
  return (
    <section>
      <h2 className="dsec">{t("plans.pendingResults")}</h2>
      {entries.map(([key, request]) => (
        <PendingPlanResult key={key} targetKey={key} request={request} />
      ))}
    </section>
  );
}

function PendingPlanResult({ targetKey, request }: { targetKey: string; request: PlanSubmission }) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const mutation = usePlanMutation(host, { ...request, key: targetKey }, (receipt) => {
    if (receipt.status === "rejected") {
      api.overlays.toast(receipt.error?.message ?? t("plans.status.rejected"), { kind: "err" });
      return;
    }
    const id = receipt.result?.runId;
    const schedule = receipt.result?.scheduleId;
    if (id) api.openTab(runKey(id), { dest: "plans" });
    else if (schedule && request.command.type !== "schedule.remove")
      api.openTab(scheduleKey(schedule), { dest: "plans" });
    api.overlays.toast(t("plans.receiptRecovered"), { kind: "ok" });
  });
  return (
    <div className="plans-pending">
      <b>{request.title}</b>
      <PlanMutationStatus mutation={mutation} />
    </div>
  );
}

function useSchedule(id?: string) {
  return useHostTree((s) => s.schedules.find((schedule) => schedule.id === id));
}

function useRun(id?: string) {
  return useHostTree((s) => s.runs.find((run) => run.id === id));
}

function useScheduleRuns(scheduleId?: string) {
  const runs = useHostTree((s) => s.runs);
  return useMemo(
    () =>
      runs
        .filter((run) => scheduleId && run.scheduleId === scheduleId)
        .sort((a, b) => (b.scheduledAt ?? b.createdAt) - (a.scheduledAt ?? a.createdAt)),
    [runs, scheduleId],
  );
}

function Missing({ run }: { run?: boolean }) {
  const api = useShell();
  const t = useT();
  const waiting = useHostTree(
    (s) =>
      s.connection === "connecting" ||
      Boolean(s.hostSources?.some((src) => src.enabled && src.connection === "connecting")),
  );
  const overview = (
    <button type="button" className="btn" onClick={() => api.openTab(overviewKey, { dest: "plans" })}>
      {t("plans.title")}
    </button>
  );
  return (
    <div className="stage-empty">
      {waiting ? (
        <>
          <SurfacePending labelKey="plans.loading" />
          {overview}
        </>
      ) : (
        <EmptyState
          surface="stage"
          scene="plans"
          title={t(run ? "plans.runUnavailable" : "plans.removed")}
          actions={overview}
        />
      )}
    </div>
  );
}

function ScheduleFacts({ schedule }: { schedule: Schedule }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const target = schedule.target;
  const targetAgent = useHostTree((s) =>
    target.kind === "agent" ? s.agents.find((agent) => agent.id === target.agentId) : undefined,
  );
  const targetCompanion = useHostTree((s) =>
    target.kind === "companion_trigger"
      ? (s.allCompanions ?? s.companions).find((p) => p.companionId === target.companionId)
      : undefined,
  );
  const host = useHostStore();
  const executors = useHostTree(
    (s) => (schedule.workspaceId ? host.executorsForWorkspace?.(schedule.workspaceId) : undefined) ?? s.executors,
  );
  return (
    <dl className="facts plans-facts">
      <div>
        <dt>{t("plans.when")}</dt>
        <dd>
          {cadenceText(schedule, t, locale)}
          <small>
            {schedule.nextAt !== null
              ? t("plans.nextAt", {
                  time: formatCompactPlanDate(locale, schedule.timeZone, schedule.nextAt),
                })
              : schedule.timeZone}
          </small>
        </dd>
      </div>
      <div>
        <dt>{t("plans.target")}</dt>
        <dd>
          {targetAgent ? (
            <button
              className="link-btn"
              type="button"
              onClick={() => api.openTab(agentKey(targetAgent.id), { dest: "workbench", beside: true })}
            >
              {targetAgent.title}
            </button>
          ) : target.kind === "companion_trigger" ? (
            <button
              className="link-btn"
              type="button"
              onClick={() => {
                openCompanionViewTab(api, "triggers", {
                  ...(targetCompanion ? { companionId: targetCompanion.companionId } : {}),
                });
              }}
            >
              {targetCompanion ? `${targetCompanion.name} · ` : ""}
              {t("plans.target.companion_trigger")}
            </button>
          ) : (
            t(`plans.target.${target.kind}`)
          )}
          <small>
            {target.kind === "new"
              ? [
                  executors.find((e) => e.id === target.executor)?.name ?? target.executor,
                  target.model,
                  target.effort ? effortLabel(t, target.effort) : null,
                  t(`perm.${target.permissionMode}`),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : target.kind === "companion_trigger"
                ? `${target.triggerId}`
                : t("plans.target.message")}
          </small>
        </dd>
      </div>
      <div>
        <dt>{t("plans.missed")}</dt>
        <dd>{t(`plans.missed.${schedule.missedPolicy}`)}</dd>
      </div>
    </dl>
  );
}

function ScheduleDetail({ schedule }: { schedule: Schedule }) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const companionId =
    schedule.companionId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.companionId : null);
  const targetCompanion = useHostTree((s) =>
    companionId ? (s.allCompanions ?? s.companions).find((p) => p.companionId === companionId) : undefined,
  );
  const where = useWhere(schedule.workspaceId, companionId);
  const editor = useNewPlan();
  const manage = usePlanManagement(schedule.workspaceId);
  const canRun = usePlanCapability(schedule.workspaceId, "run");
  const runs = useScheduleRuns(schedule.id);
  const state = planState(schedule, runs[0]);
  const label = t(`plans.state.${state}`);
  const mutation = usePlanMutation(
    host,
    {
      workspaceId: schedule.workspaceId ?? `companion:${companionId ?? "default"}`,
      key: scheduleKey(schedule.id),
      title: schedule.title,
    },
    (receipt) => {
      if (receipt.result?.runId) {
        api.overlays.toast(t("plans.runAccepted"), {
          kind: "ok",
          action: {
            label: t("plans.right.runs"),
            run: () => api.openTab(runKey(receipt.result?.runId ?? ""), { dest: "plans" }),
          },
        });
      }
    },
  );
  const editable = manage && !mutation.locked;
  const base = { scheduleId: schedule.id, revision: schedule.revision };
  const confirmation = async (input: PlanInput, title: string, body: string, danger = false) => {
    if (await api.overlays.confirm({ title, body, danger })) void mutation.submit(input);
  };
  const grant = (allowed: boolean) =>
    confirmation(
      { type: "schedule.setExecution", ...base, allowed },
      t(allowed ? "plans.grant" : "plans.revoke"),
      t(allowed ? "plans.grantBody" : "plans.revokeBody"),
      !allowed,
    );
  return (
    <div className="doc dpage plans-page">
      <div className="eyebrow">
        <Glyph state={planGlyph[state]} label={label} />
        {label}
        {where && ` · ${where}`}
      </div>
      <div className="head-row">
        <h1>{schedule.title}</h1>
        <div className="acts plans-actions">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={schedule.enabled}
            disabled={!editable || (!schedule.enabled && !schedule.executionAuthorized)}
            aria-label={t(schedule.enabled ? "plans.pause" : "plans.enable")}
            data-tip={t(schedule.enabled ? "plans.pause" : "plans.enable")}
            onClick={() => void mutation.submit({ type: "schedule.enable", ...base, enabled: !schedule.enabled })}
          />
          <button
            type="button"
            className="btn sm"
            disabled={mutation.locked || !canRun || !schedule.enabled || !schedule.executionAuthorized}
            title={canRun ? undefined : t("plans.runScope")}
            onClick={() => void mutation.submit({ type: "schedule.run", ...base })}
          >
            <Icon name="play" cls="xs" />
            <span>{t("plans.runOnce")}</span>
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!editable}
            onClick={() => {
              if (schedule.target.kind === "companion_trigger") {
                openCompanionViewTab(api, "triggers", {
                  ...(targetCompanion ? { companionId: targetCompanion.companionId } : {}),
                });
              } else {
                editor({ existing: schedule });
              }
            }}
          >
            {t("common.edit")}
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(event) =>
              api.overlays.menu(event.currentTarget, [
                ...entityCopyItems(api, { kind: "plan", scheduleId: schedule.id }),
                { sep: true },
                {
                  label: t("plans.duplicate"),
                  icon: "duplicate",
                  disabled: !editable,
                  run: () => editor({ template: schedule }),
                },
                {
                  label: t(schedule.executionAuthorized ? "plans.revoke" : "plans.grant"),
                  icon: "shield",
                  disabled: !editable,
                  run: () => void grant(!schedule.executionAuthorized),
                },
                { sep: true },
                {
                  label: t("plans.remove"),
                  disabled: !editable,
                  icon: "trash",
                  danger: true,
                  run: () =>
                    void confirmation(
                      { type: "schedule.remove", ...base },
                      t("plans.remove"),
                      t("plans.removeBody"),
                      true,
                    ),
                },
              ])
            }
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      </div>
      {!schedule.executionAuthorized && manage && (
        <div className="notice">
          <Icon name="info" />
          <span>{t("plans.grantBody")}</span>
          <button type="button" className="btn sm" disabled={!editable} onClick={() => void grant(true)}>
            {t("plans.grant")}
          </button>
        </div>
      )}
      {!mutation.live && <p className="empty-note">{t("plans.unavailable")}</p>}
      {state === "failed" && (
        <div className="notice err">
          <Icon name="info" />
          <span>
            {label}
            {runs[0]?.reason ? ` · ${runs[0].reason}` : ""}
          </span>
        </div>
      )}
      <PlanMutationStatus mutation={mutation} />
      <ScheduleFacts schedule={schedule} />
      {schedule.target.kind !== "companion_trigger" && schedule.target.text.trim() ? (
        <section className="plans-prompt-card" aria-label={t("plans.instructions")}>
          <div className="plans-prompt-label">{t("plans.instructions")}</div>
          <p>{schedule.target.text}</p>
        </section>
      ) : null}
      <h2 className="dsec">
        {t("plans.planRecords")} <span className="n">{runs.length}</span>
      </h2>
      {runs.length ? (
        <div className="dcard">
          {runs.map((run) => (
            <RunRow key={run.id} run={run} />
          ))}
        </div>
      ) : (
        <p className="empty-note">{t("plans.noRuns")}</p>
      )}
    </div>
  );
}

function RunDetail({ run }: { run: WorkRun }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostStore();
  const where = useWhere(run.workspaceId, run.companionId);
  const manage = usePlanManagement(run.workspaceId);
  const canRun = usePlanCapability(run.workspaceId, "run");
  const canStop = usePlanCapability(run.workspaceId, "stop");
  const schedule = useSchedule(run.scheduleId ?? undefined);
  const agent = useHostTree((s) => s.agents.find((a) => a.id === run.agentId));
  const mutation = usePlanMutation(host, {
    workspaceId: run.workspaceId ?? `companion:${run.companionId ?? "default"}`,
    key: runKey(run.id),
    title: run.title,
  });
  const unknownActions = useUnknownRunActions(run, {
    releaseVia: async (target) => {
      await mutation.submit({ type: "workRun.release", runId: target.id, revision: target.revision });
    },
  });
  const label = t(`plans.status.${run.status}`);
  const resumable = run.status === "held";
  const cancellable = run.status === "queued" || resumable || run.status === "starting" || run.status === "running";
  const unresolvedUnknown = run.status === "unknown" && run.releasedAt === null;
  const releasable = manage && unresolvedUnknown;
  const primaryTimestamps = [
    ["plans.runStarted", run.startedAt ?? run.scheduledAt ?? run.createdAt],
    ["plans.runEnded", run.endedAt],
  ] as const;
  const detailedTimestamps = [
    ["plans.runSubmitted", run.createdAt],
    ["plans.runScheduled", run.scheduledAt],
    ["plans.runMissedThrough", run.missedThroughAt],
    ["plans.runAdmitted", run.admittedAt],
    ["plans.runDispatch", run.dispatchAt],
    ["plans.runStarted", run.startedAt],
    ["plans.runEnded", run.endedAt],
  ] as const;
  const base = { runId: run.id, revision: run.revision };
  async function confirmAction(type: "workRun.cancel" | "workRun.release", title: string, body: string) {
    if (await api.overlays.confirm({ title, body, danger: type === "workRun.cancel" }))
      void mutation.submit({ type, ...base });
  }
  return (
    <div className="doc dpage plans-page">
      <div className="eyebrow">
        <Glyph state={runGlyph[run.status]} label={label} />
        {label}
        {where && ` · ${where}`}
      </div>
      <div className="head-row">
        <h1>{run.title}</h1>
        <div className="acts plans-actions">
          {agent && (
            <button
              type="button"
              className="btn sm"
              onClick={() => api.openTab(agentKey(agent.id), { dest: "workbench", beside: true })}
            >
              <Icon name="arrowR" cls="xs" />
              <span>{t("plans.openAgent")}</span>
            </button>
          )}
          {resumable && (
            <button
              type="button"
              className="btn primary sm"
              disabled={mutation.locked || !canRun}
              aria-busy={mutation.locked || undefined}
              title={canRun ? undefined : t("plans.runScope")}
              onClick={() => void mutation.submit({ type: "workRun.resume", ...base })}
            >
              {mutation.locked ? <span className="spin" /> : <Icon name="play" cls="xs" />}
              <span>{t("plans.resumeRun")}</span>
            </button>
          )}
          {cancellable && (
            <button
              type="button"
              className="btn danger sm"
              disabled={mutation.locked || !canStop}
              title={canStop ? undefined : t("plans.stopScope")}
              onClick={() =>
                void confirmAction(
                  "workRun.cancel",
                  t(run.turnId ? "plans.stopRun" : "plans.cancelRun"),
                  t("plans.cancelBody"),
                )
              }
            >
              <Icon name="stop" cls="xs" />
              <span>{t(run.turnId ? "plans.stopRun" : "plans.cancelRun")}</span>
            </button>
          )}
          {releasable && run.agentId && (
            <button
              type="button"
              className="btn sm"
              disabled={mutation.locked || unknownActions.busy}
              aria-busy={unknownActions.checking || undefined}
              onClick={() => void unknownActions.checkUnknown()}
            >
              {unknownActions.checking ? <span className="spin" /> : null}
              <span>{t(unknownActions.checking ? "recovery.checking" : "recovery.check")}</span>
            </button>
          )}
          {releasable && (
            <button
              type="button"
              className="btn primary sm"
              disabled={mutation.locked || unknownActions.busy}
              aria-busy={unknownActions.dismissing || undefined}
              onClick={() => void unknownActions.dismissUnknown()}
            >
              {unknownActions.dismissing ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t(run.agentId ? "plans.dismissUnknown" : "plans.releaseRun")}</span>
            </button>
          )}
        </div>
      </div>
      {run.reason && <p className="lead">{run.reason}</p>}
      {unresolvedUnknown && !manage && <p className="notice">{t("plans.releaseScope")}</p>}
      {run.releasedAt !== null && <p className="notice">{t("plans.released")}</p>}
      {!mutation.live && <p className="empty-note">{t("plans.unavailable")}</p>}
      <PlanMutationStatus mutation={mutation} />
      <dl className="facts plans-facts">
        <div>
          <dt>{t("plans.trigger")}</dt>
          <dd>
            {t(`plans.trigger.${run.trigger}`)}
            {schedule && (
              <small>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => api.openTab(scheduleKey(schedule.id), { dest: "plans" })}
                >
                  {schedule.title}
                </button>
              </small>
            )}
          </dd>
        </div>
        {primaryTimestamps.map(([key, time]) =>
          time === null ? null : (
            <div key={key}>
              <dt>{t(key)}</dt>
              <dd>
                <time className="num" dateTime={new Date(time).toISOString()} title={new Date(time).toISOString()}>
                  {formatShortDateTime(locale, time)}
                </time>
              </dd>
            </div>
          ),
        )}
      </dl>
      <Disclosure variant="card" className="plans-instructions" summary={t("plans.raw")}>
        <dl className="facts plans-run-data plans-run-meta-inner">
          <div>
            <dt>{t("plans.number")}</dt>
            <dd>
              <EntityIdChip
                icon="plan"
                label={shortenIdentifier(unscopeIdentifier(run.id), 16)}
                rawId={unscopeIdentifier(run.id)}
                copyable
              />
            </dd>
          </div>
          {run.commandId && (
            <div>
              <dt>{t("plans.command")}</dt>
              <dd>
                <EntityIdChip
                  icon="command"
                  label={shortenIdentifier(unscopeIdentifier(run.commandId), 16)}
                  rawId={unscopeIdentifier(run.commandId)}
                  copyable
                />
              </dd>
            </div>
          )}
          {run.turnId && (
            <div>
              <dt>{t("plans.turn")}</dt>
              <dd>
                <EntityIdChip
                  icon="session"
                  label={shortenIdentifier(unscopeIdentifier(run.turnId), 16)}
                  rawId={unscopeIdentifier(run.turnId)}
                  copyable
                />
              </dd>
            </div>
          )}
          {detailedTimestamps.map(([key, time]) =>
            time === null ? null : (
              <div key={key}>
                <dt>{t(key)}</dt>
                <dd>
                  <time className="mono" dateTime={new Date(time).toISOString()}>
                    {new Date(time).toISOString()}
                  </time>
                </dd>
              </div>
            ),
          )}
        </dl>
        <pre>{JSON.stringify(run, null, 2)}</pre>
      </Disclosure>
    </div>
  );
}

function useInfo(key: string): TabInfo {
  const t = useT();
  const schedule = useSchedule(keyType(key) === "schedule" ? keyArg(key) : undefined);
  const run = useRun(keyType(key) === "run" ? keyArg(key) : undefined);
  if (run) return { title: t("plans.runTab", { title: run.title }), icon: "sched" };
  return { title: schedule?.title ?? t("plans.title"), icon: "calendarClock" };
}

function Render({ tabKey }: { tabKey: string }) {
  const type = keyType(tabKey);
  const schedule = useSchedule(type === "schedule" ? keyArg(tabKey) : undefined);
  const run = useRun(type === "run" ? keyArg(tabKey) : undefined);
  if (type === "schedule") return schedule ? <ScheduleDetail key={schedule.id} schedule={schedule} /> : <Missing />;
  if (type === "run") return run ? <RunDetail key={run.id} run={run} /> : <Missing run />;
  return <Overview />;
}

function Crumb({ tabKey }: { tabKey: string | null }) {
  const t = useT();
  const info = useInfo(tabKey ?? "");
  return (
    <>
      <span>{t("plans.title")}</span>
      {tabKey && tabKey !== overviewKey && (
        <>
          <span className="sep">/</span>
          <span className="cur">{info.title}</span>
        </>
      )}
    </>
  );
}

const PLANS_RIGHT_TAB_ORDER = ["runs", "info"] as const;

function RightRender({ tab, activeKey, visible = true }: { tab: string; activeKey: string | null; visible?: boolean }) {
  const t = useT();
  const key = activeKey ?? "";
  const run = useRun(keyType(key) === "run" ? keyArg(key) : undefined);
  const schedule = useSchedule(keyType(key) === "schedule" ? keyArg(key) : (run?.scheduleId ?? undefined));
  const runs = useScheduleRuns(schedule?.id);
  const activeTab = (tab === "info" ? "info" : "runs") as (typeof PLANS_RIGHT_TAB_ORDER)[number];

  if (!schedule)
    return (
      <RightEmpty
        scene="plans"
        title={t(activeTab === "runs" ? "plans.right.runsEmptyTitle" : "plans.right.infoEmptyTitle")}
        text={t(activeTab === "runs" ? "plans.right.runsEmpty" : "plans.right.infoEmpty")}
      />
    );

  return (
    <KeepAlivePanels
      activeKey={activeTab}
      order={PLANS_RIGHT_TAB_ORDER}
      motion="horizontal"
      visible={visible}
      className="rb-pane-stack"
      entries={[
        {
          key: "runs",
          render: () =>
            runs.length ? (
              <div className="plans-right-runs">
                {runs.map((item) => (
                  <RunRow key={item.id} run={item} />
                ))}
              </div>
            ) : (
              <RightEmpty scene="plans" title={t("plans.noRuns")} />
            ),
        },
        {
          key: "info",
          render: () => <ScheduleFacts schedule={schedule} />,
        },
      ]}
    />
  );
}

export function PlansHeaderAction() {
  return <NewPlan iconOnly />;
}

export { Crumb as PlansCrumb, PlansBody, Render as PlansRender, RightRender as PlansRightRender };
