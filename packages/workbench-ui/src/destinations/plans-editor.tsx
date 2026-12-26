import {
  type Agent,
  type ExecutorInfo,
  type PermissionMode,
  type Project,
  permissionModeAvailable,
  type Schedule,
  type ScheduleCadence,
  type ScheduleForecast,
  ScheduleForecastInput,
  ScheduleSpec,
  type Workspace,
} from "@ramulus/core";
import { isCjkLocale, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useEnsureExecutorModels, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, ExecMark, Icon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import { formatWorkspacePath } from "../model/tree.ts";
import { openAuthWizard } from "../settings/agents/AuthWizard.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { ExecChip } from "../workbench/AgentPicker.tsx";
import { ModelChip } from "../workbench/ModelPicker.tsx";
import {
  defaultExecutor,
  defaultModel,
  effectivePermission,
  executorGate,
  modelHasKnownEfforts,
  PERMISSION_MODES,
  permissionDescription,
  resolveModel,
} from "../workbench/model/composer.ts";
import { PERM_ICON } from "../workbench/PermPicker.tsx";
import { useModelEffortOptions } from "../workbench/use-model-effort-options.ts";
import { canManagePlansWorkspace, PlanMutationStatus, usePlanMutation } from "./plans-mutation.tsx";

const WEEKDAY_NUMBERS = [0, 1, 2, 3, 4, 5, 6] as const;

export function scheduleKey(id: string) {
  return `schedule:${id}`;
}

export function weekName(day: number, locale: string) {
  const cjk = isCjkLocale(resolveLocalePreference(locale));
  return new Intl.DateTimeFormat(locale, { weekday: cjk ? "narrow" : "long", timeZone: "UTC" }).format(
    Date.UTC(2026, 10, 29 + day),
  );
}

function weekShortName(day: number, locale: string) {
  const cjk = isCjkLocale(resolveLocalePreference(locale));
  return new Intl.DateTimeFormat(locale, {
    weekday: cjk ? "narrow" : "short",
    timeZone: "UTC",
  }).format(Date.UTC(2026, 10, 29 + day));
}

export function scheduleTime(instant: number, timeZone: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(instant);
}

const cadences = ["hourly", "daily", "weekdays", "weekly"] as const;
const pad = (time: number) => String(time).padStart(2, "0");
const SEARCH_THRESHOLD = 6;
const COMMON_TIMEZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Shanghai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Pacific/Auckland",
] as const;

const PERM_TONE: Record<PermissionMode, "readonly" | "calm" | "accent" | "elevated"> = {
  "read-only": "readonly",
  ask: "calm",
  auto: "accent",
  full: "elevated",
};

function detectLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function formatTimeZoneOffset(tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const offset = parts.find((part) => part.type === "timeZoneName")?.value ?? "";
    return offset.replace(/^GMT/, "UTC");
  } catch {
    return "";
  }
}

function usePopoverListKeys({
  count,
  selectedIndex,
  rootRef,
  listRef,
  query,
  clearQuery,
  onPick,
}: {
  count: number;
  selectedIndex: number;
  rootRef: React.RefObject<HTMLDivElement | null>;
  listRef: React.RefObject<HTMLDivElement | null>;
  query: string;
  clearQuery: () => void;
  onPick: (index: number) => void;
}) {
  const [focusIdx, setFocusIdx] = usePickerCursor(selectedIndex, -1);

  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (count === 0) return;
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next = focusIdx < 0 && delta < 0 ? count - 1 : (focusIdx + delta + count) % count;
        setFocusIdx(next);
        listRef.current?.querySelectorAll<HTMLElement>(".plans-pop-row")[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && focusIdx >= 0 && focusIdx < count) {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("plans-pop-row")) return;
        e.preventDefault();
        onPickRef.current(focusIdx);
      } else if (e.key === "Escape" && query) {
        e.preventDefault();
        e.stopPropagation();
        clearQuery();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [clearQuery, count, focusIdx, setFocusIdx, listRef, query, rootRef]);

  return { focusIdx, setFocusIdx };
}

function WorkspacePickerPopover({
  workspaces,
  projects,
  selectedId,
  sourceForWorkspace,
  onSelect,
  close,
}: {
  workspaces: readonly Workspace[];
  projects: readonly Project[];
  selectedId: string;
  sourceForWorkspace?: ((id: string) => { name: string | null; local: boolean } | undefined) | undefined;
  onSelect: (ws: Workspace) => void;
  close: () => void;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const [q, setQ] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const showSearch = workspaces.length >= SEARCH_THRESHOLD;

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      workspaces.filter((w) => {
        if (!needle) return true;
        const proj = projectMap.get(w.projectId) ?? "";
        const srcName = sourceForWorkspace?.(w.id)?.name ?? "";
        return `${w.name} ${proj} ${w.path} ${w.branch ?? ""} ${srcName}`.toLowerCase().includes(needle);
      }),
    [needle, projectMap, sourceForWorkspace, workspaces],
  );

  const selectedIndex = Math.max(
    0,
    rows.findIndex((w) => w.id === selectedId),
  );
  const { focusIdx, setFocusIdx } = usePopoverListKeys({
    count: rows.length,
    selectedIndex,
    rootRef,
    listRef,
    query: q,
    clearQuery: () => setQ(""),
    onPick: (index) => {
      const target = rows[index];
      if (!target) return;
      onSelect(target);
      close();
    },
  });

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    if (showSearch) searchRef.current?.focus({ preventScroll: true });
    else rootRef.current?.focus({ preventScroll: true });
  }, [isMobileTier, isVirtualKb, showSearch]);

  return (
    <div ref={rootRef} className="plans-pop-view" tabIndex={-1}>
      <div className="plans-pop-head">
        <h3>{t("plans.workspace")}</h3>
        <span className="plans-pop-count num">{workspaces.length}</span>
      </div>
      {showSearch ? (
        <div className="input-wrap ap-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("plans.workspaceSearch")}
            aria-label={t("plans.workspaceSearch")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="ap-clear"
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
      <div ref={listRef} className="plans-pop-list" role="radiogroup" aria-label={t("plans.workspace")}>
        {rows.length === 0 ? (
          <div className="plans-pop-empty">{t("plans.workspaceNoMatch")}</div>
        ) : (
          rows.map((w, idx) => {
            const checked = w.id === selectedId;
            const proj = projectMap.get(w.projectId);
            const src = sourceForWorkspace?.(w.id);
            const sub = proj ? `${proj} · ${formatWorkspacePath(w.path)}` : formatWorkspacePath(w.path);
            return (
              <button
                key={w.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-active={idx === focusIdx ? "true" : undefined}
                className="mi opt plans-pop-row"
                onPointerMove={(e) => {
                  if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
                }}
                onClick={() => {
                  onSelect(w);
                  close();
                }}
              >
                <WorkspaceAvatar workspace={w} size="sm" />
                <span className="ot plans-pop-main">
                  <span className="plans-pop-top">
                    <b className="ell">{w.name}</b>
                    {w.branch ? <span className="plans-pop-tag">{w.branch}</span> : null}
                    {src && !src.local && src.name ? <span className="plans-pop-tag">{src.name}</span> : null}
                  </span>
                  {sub ? <small className="plans-pop-sub ell">{sub}</small> : null}
                </span>
                {checked ? <Icon name="check" cls="sm ck" /> : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function AgentSelectPopover({
  agents,
  executors,
  selectedId,
  onSelect,
  close,
}: {
  agents: readonly Agent[];
  executors: readonly ExecutorInfo[];
  selectedId: string | undefined;
  onSelect: (agent: Agent) => void;
  close: () => void;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const [q, setQ] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const showSearch = agents.length >= SEARCH_THRESHOLD;

  const execMap = useMemo(() => new Map(executors.map((e) => [e.id, e.name])), [executors]);
  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      agents.filter((a) => {
        if (!needle) return true;
        const execName = execMap.get(a.executor) ?? a.executor;
        return `${a.title} ${execName} ${a.model ?? ""}`.toLowerCase().includes(needle);
      }),
    [agents, execMap, needle],
  );

  const selectedIndex = Math.max(
    0,
    rows.findIndex((a) => a.id === selectedId),
  );
  const { focusIdx, setFocusIdx } = usePopoverListKeys({
    count: rows.length,
    selectedIndex,
    rootRef,
    listRef,
    query: q,
    clearQuery: () => setQ(""),
    onPick: (index) => {
      const target = rows[index];
      if (!target) return;
      onSelect(target);
      close();
    },
  });

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    if (showSearch) searchRef.current?.focus({ preventScroll: true });
    else rootRef.current?.focus({ preventScroll: true });
  }, [isMobileTier, isVirtualKb, showSearch]);

  return (
    <div ref={rootRef} className="plans-pop-view" tabIndex={-1}>
      <div className="plans-pop-head">
        <h3>{t("plans.agent")}</h3>
        <span className="plans-pop-count num">{agents.length}</span>
      </div>
      {showSearch ? (
        <div className="input-wrap ap-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("plans.agentSearch")}
            aria-label={t("plans.agentSearch")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="ap-clear"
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
      <div ref={listRef} className="plans-pop-list" role="radiogroup" aria-label={t("plans.agent")}>
        {rows.length === 0 ? (
          <div className="plans-pop-empty">{t("plans.agentNoMatch")}</div>
        ) : (
          rows.map((item, idx) => {
            const checked = item.id === selectedId;
            const execName = execMap.get(item.executor) ?? item.executor;
            const sub = [execName, item.model].filter(Boolean).join(" · ");
            return (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-active={idx === focusIdx ? "true" : undefined}
                className="mi opt plans-pop-row"
                onPointerMove={(e) => {
                  if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
                }}
                onClick={() => {
                  onSelect(item);
                  close();
                }}
              >
                <span className="plans-pop-agent-tile" aria-hidden="true">
                  <AgentMark agent={item} label={item.title} stateLabel={item.state} />
                </span>
                <span className="ot plans-pop-main">
                  <span className="plans-pop-top">
                    <b className="ell">{item.title}</b>
                  </span>
                  {sub ? <small className="plans-pop-sub ell">{sub}</small> : null}
                </span>
                {checked ? <Icon name="check" cls="sm ck" /> : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function TimezonePickerPopover({
  options,
  localTimeZone,
  selected,
  onSelect,
  close,
}: {
  options: readonly string[];
  localTimeZone: string;
  selected: string;
  onSelect: (tz: string) => void;
  close: () => void;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const [q, setQ] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const enriched = useMemo(
    () =>
      options.map((tz) => ({
        tz,
        offset: formatTimeZoneOffset(tz),
        isLocal: tz === localTimeZone,
      })),
    [localTimeZone, options],
  );
  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () => enriched.filter((item) => !needle || `${item.tz} ${item.offset}`.toLowerCase().includes(needle)),
    [enriched, needle],
  );

  const selectedIndex = Math.max(
    0,
    rows.findIndex((item) => item.tz === selected),
  );
  const { focusIdx, setFocusIdx } = usePopoverListKeys({
    count: rows.length,
    selectedIndex,
    rootRef,
    listRef,
    query: q,
    clearQuery: () => setQ(""),
    onPick: (index) => {
      const target = rows[index];
      if (!target) return;
      onSelect(target.tz);
      close();
    },
  });

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    searchRef.current?.focus({ preventScroll: true });
  }, [isMobileTier, isVirtualKb]);

  return (
    <div ref={rootRef} className="plans-pop-view" tabIndex={-1}>
      <div className="plans-pop-head">
        <h3>{t("plans.timezone")}</h3>
      </div>
      <div className="input-wrap ap-search">
        <Icon name="search" cls="sm" />
        <input
          ref={searchRef}
          value={q}
          placeholder={t("plans.timezoneSearch")}
          aria-label={t("plans.timezoneSearch")}
          onChange={(e) => setQ(e.target.value)}
        />
        {q ? (
          <button
            type="button"
            className="ap-clear"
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
      <div ref={listRef} className="plans-pop-list" role="radiogroup" aria-label={t("plans.timezone")}>
        {rows.length === 0 ? (
          <div className="plans-pop-empty">{t("plans.timezoneNoMatch")}</div>
        ) : (
          rows.map((item, idx) => {
            const checked = item.tz === selected;
            return (
              <button
                key={item.tz}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-active={idx === focusIdx ? "true" : undefined}
                className="mi opt plans-pop-row is-compact"
                onPointerMove={(e) => {
                  if (e.pointerType === "mouse" && idx !== focusIdx) setFocusIdx(idx);
                }}
                onClick={() => {
                  onSelect(item.tz);
                  close();
                }}
              >
                <span className="ot plans-pop-main">
                  <span className="plans-pop-top">
                    <b className="ell">{item.tz}</b>
                    {item.isLocal ? <span className="plans-pop-tag is-accent">{t("plans.timezoneLocal")}</span> : null}
                  </span>
                </span>
                {item.offset ? <span className="plans-pop-offset num">{item.offset}</span> : null}
                {checked ? <Icon name="check" cls="sm ck" /> : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function PlanEditor({
  existing,
  template,
  workspaceId,
  close,
}: {
  existing?: Schedule;
  template?: Schedule;
  workspaceId?: string;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  useEnsureExecutorModels(true);
  const workspaces = useHostTree((state) => state.workspaces);
  const projects = useHostTree((state) => state.projects);
  const agents = useStableAgents();
  const availableWorkspaces = workspaces.filter((w) => !w.archived && canManagePlansWorkspace(host, w.id));
  const initial = existing ?? template;
  const titleId = useId();
  const workspaceBtnId = useId();
  const agentId = useId();
  const executorId = useId();
  const instructionsId = useId();
  const timeInputId = useId();
  const tzInputId = useId();

  const [selectedWorkspace, setWorkspace] = useState(
    initial?.workspaceId ?? workspaceId ?? availableWorkspaces[0]?.id ?? "",
  );
  const executors = useHostTree((state) =>
    state.workspaces.some((w) => w.id === selectedWorkspace)
      ? (host.executorsForWorkspace?.(selectedWorkspace) ?? state.executors)
      : state.executors,
  );
  const hostName = useHostTree(
    (state) => host.directory?.sourceForWorkspace(selectedWorkspace)?.name ?? state.host?.name,
  );
  const [title, setTitle] = useState(initial?.title ?? "");
  const [target, setTarget] = useState<"new" | "agent">(initial?.target.kind === "agent" ? "agent" : "new");
  const [agent, setAgent] = useState(initial?.target.kind === "agent" ? initial.target.agentId : "");
  const [executor, setExecutor] = useState(initial?.target.kind === "new" ? initial.target.executor : "");
  const [model, setModel] = useState(initial?.target.kind === "new" ? initial.target.model : null);
  const [effort, setEffort] = useState(initial?.target.kind === "new" ? initial.target.effort : null);
  const defaultPlanPerm = useHostPermissionPrefs(selectedWorkspace).surfaceDefaults.plans;
  const [permissionOverride, setPermission] = useState<PermissionMode | null>(
    initial?.target.kind === "new" ? initial.target.permissionMode : null,
  );
  const [instructions, setInstructions] = useState(
    initial?.target && initial.target.kind !== "companion_trigger" ? initial.target.text : "",
  );
  const [kind, setKind] = useState<ScheduleCadence["kind"]>(initial?.cadence.kind ?? "daily");
  const [time, setTime] = useState(
    `${pad(initial?.cadence.kind === "hourly" ? 2 : (initial?.cadence.hour ?? 2))}:${pad(initial?.cadence.minute ?? 0)}`,
  );
  const [hourMinute, setHourMinute] = useState(String(initial?.cadence.minute ?? 0));
  const [weekday, setWeekday] = useState(initial?.cadence.kind === "weekly" ? initial.cadence.weekday : 5);
  const localTimeZone = useMemo(() => detectLocalTimeZone(), []);
  const timeZoneOptions = useMemo(() => {
    const list: string[] = [localTimeZone];
    for (const tz of COMMON_TIMEZONES) {
      if (!list.includes(tz)) list.push(tz);
    }
    return list;
  }, [localTimeZone]);
  const [timeZone, setTimeZone] = useState(initial?.timeZone ?? localTimeZone);
  const [missedPolicy, setMissed] = useState<ScheduleSpec["missedPolicy"]>(initial?.missedPolicy ?? "skip");
  const [enabled, setEnabled] = useState(false);
  const [revision, setRevision] = useState(existing?.revision);
  const [step, setStep] = useState(1);
  const [highest, setHighest] = useState(existing ? 1 : 0);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [previewAttempt, retryPreview] = useState(0);
  const [preview, setPreview] = useState<{
    key: string;
    workspaceId: string;
    data: ScheduleForecast | null;
    error: string | null;
  } | null>(null);

  const steps = useMemo(
    () => [
      { id: "what", label: t("plans.what") },
      { id: "when", label: t("plans.when") },
    ],
    [t],
  );
  const mutation = usePlanMutation(
    host,
    {
      workspaceId: selectedWorkspace,
      title,
      key: existing ? scheduleKey(existing.id) : `plans:create:${selectedWorkspace}`,
    },
    (receipt) => {
      if (receipt.status !== "accepted") return;
      close();
      const id = receipt.result?.scheduleId;
      if (id) api.openTab(scheduleKey(id), { dest: "plans" });
    },
  );

  const workspace = availableWorkspaces.find((w) => w.id === selectedWorkspace);
  const workspaceProject = workspace ? projects.find((p) => p.id === workspace.projectId) : undefined;
  const availableAgents = agents.filter((a) => !a.archived && a.workspaceId === workspace?.id);
  const readyExecutorCount = useMemo(() => executors.filter((item) => executorGate(item).enabled).length, [executors]);
  const chosenAgent = availableAgents.find((a) => a.id === agent) ?? (agent ? undefined : availableAgents[0]);
  const chosenExecutor = useMemo(() => {
    if (executor) return executors.find((e) => e.id === executor);
    return (
      executors.find((e) => e.readiness.status === "ready" && e.kind === "external") ??
      executors.find((e) => executorGate(e).enabled) ??
      defaultExecutor(executors, null)
    );
  }, [executor, executors]);
  const execGate = executorGate(chosenExecutor);
  const chosenModel = resolveModel(chosenExecutor, model, effort);
  const hasModelCatalog = Boolean(chosenExecutor && chosenExecutor.readiness.models.length > 0);
  const dynamicEfforts = Boolean(
    chosenExecutor?.capabilities.modelEffortOptions && !modelHasKnownEfforts(chosenModel.model),
  );
  const nativeEfforts = useModelEffortOptions(
    selectedWorkspace,
    target === "new" && step === 1 && mutation.live && dynamicEfforts ? chosenExecutor?.id : undefined,
    chosenModel.modelId,
  );
  const displayEffort = dynamicEfforts
    ? (chosenModel.effort ?? nativeEfforts.data?.defaultEffort ?? null)
    : chosenModel.effort;
  const permissions = PERMISSION_MODES.filter(
    (mode) => chosenExecutor && permissionModeAvailable(chosenExecutor.capabilities, mode),
  );
  const permission = effectivePermission(chosenExecutor ?? undefined, permissionOverride ?? defaultPlanPerm);
  const chosenPermission = permissions.includes(permission)
    ? permission
    : (permissions.find((mode) => mode !== "full") ?? permissions[0]);
  const canAdvance =
    !!workspace &&
    !!title.trim() &&
    !!instructions.trim() &&
    (target === "new" ? !!chosenExecutor && !!chosenPermission : !!chosenAgent);

  const [hour = NaN, atMinute = NaN] = time.split(":").map(Number);
  const minute = kind === "hourly" ? Number(hourMinute) : atMinute;
  const forecastInput = useMemo(() => {
    const cadence: ScheduleCadence =
      kind === "hourly"
        ? { kind, minute }
        : kind === "weekly"
          ? { kind, hour, minute, weekday }
          : { kind, hour, minute };
    return ScheduleForecastInput.safeParse({ cadence, timeZone });
  }, [kind, hour, minute, weekday, timeZone]);
  const previewKey = JSON.stringify([selectedWorkspace, forecastInput.data, previewAttempt]);
  const exactPreview = preview?.key === previewKey;
  // Keep previous forecast visible during the 180ms edit debounce so the notice and Save button never flash.
  const forecast = forecastInput.success
    ? exactPreview
      ? preview.data
      : preview?.workspaceId === selectedWorkspace
        ? preview.data
        : null
    : null;
  const previewError = exactPreview ? preview.error : null;
  const forecastRefreshing =
    step === 2 &&
    mutation.live &&
    Boolean(host.client.scheduleForecast) &&
    forecastInput.success &&
    Boolean(selectedWorkspace) &&
    !exactPreview;

  useEffect(() => {
    const request = host.client.scheduleForecast;
    if (!request || step !== 2 || !forecastInput.success || !selectedWorkspace || !mutation.live) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void request(selectedWorkspace, forecastInput.data, controller.signal).then(
        (data) => {
          if (!controller.signal.aborted)
            setPreview({ key: previewKey, workspaceId: selectedWorkspace, data, error: null });
        },
        (error: unknown) => {
          if (!controller.signal.aborted)
            setPreview({
              key: previewKey,
              workspaceId: selectedWorkspace,
              data: null,
              error: formatUserError(error, t),
            });
        },
      );
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [forecastInput, host, mutation.live, previewKey, selectedWorkspace, step, t]);

  const conflict = mutation.failure?.receipt?.error?.code === "revision_conflict";
  const latest = useHostTree((state) => state.schedules.find((schedule) => schedule.id === existing?.id));

  const stepSummary = useMemo(() => {
    if (target === "agent" && chosenAgent) {
      return { executor: chosenAgent.executor, text: chosenAgent.title };
    }
    if (chosenExecutor) {
      const modelMeta = chosenExecutor.readiness.models.find((m) => m.id === chosenModel.modelId);
      const modelLabel = modelMeta?.label ?? chosenModel.modelId;
      return {
        executor: chosenExecutor.id,
        text: [chosenExecutor.name, modelLabel].filter(Boolean).join(" · "),
      };
    }
    return null;
  }, [chosenAgent, chosenExecutor, chosenModel.modelId, target]);

  const openAgentsSettings = () => {
    if (typeof api.openSettings === "function") api.openSettings("agents");
    else api.ui.getState().set(() => ({ settings: "agents" }));
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (mutation.locked) return;
    setInvalid(null);
    if (!canAdvance || !workspace) {
      setInvalid(t("plans.invalid"));
      return;
    }
    if (step === 1) {
      setStep(2);
      setHighest(1);
      return;
    }
    const options =
      target === "agent"
        ? { kind: "agent", agentId: chosenAgent?.id, text: instructions }
        : {
            kind: "new",
            executor: chosenExecutor?.id,
            model,
            effort,
            permissionMode: chosenPermission,
            text: instructions,
          };
    const parsed = ScheduleSpec.safeParse({ title, target: options, ...forecastInput.data, missedPolicy });
    if (!parsed.success || !forecast) {
      setInvalid(t("plans.invalidTime"));
      return;
    }
    if (
      target === "new" &&
      chosenPermission === "full" &&
      !(await api.overlays.confirm({
        title: t("perm.fullConfirmTitle"),
        body: t("perm.fullConfirmBody"),
        ok: t("perm.fullConfirmOk"),
      }))
    )
      return;
    if (existing && revision !== undefined) {
      await mutation.submit({ type: "schedule.update", scheduleId: existing.id, revision, spec: parsed.data });
    } else {
      await mutation.submit({ type: "schedule.create", workspaceId: workspace.id, spec: parsed.data, enabled });
    }
  }

  const lockedWorkspace = !!existing || mutation.busy || !!mutation.uncertain || !availableWorkspaces.length;

  return (
    <form className="wiz-form plans-editor" onSubmit={submit}>
      <WizardRail
        steps={steps}
        current={step - 1}
        highest={highest}
        disabled={mutation.busy || !!mutation.uncertain}
        onSelect={(index) => {
          setInvalid(null);
          if (index === 0) {
            setStep(1);
          } else if (canAdvance && workspace) {
            setStep(2);
          } else {
            setInvalid(t("plans.invalid"));
          }
        }}
      />

      {step === 1 ? (
        <WizardStep stepKey="what">
          <WizardHead title={t("plans.what")} sub={t("plans.whatSub")} />

          <div className="plans-id-grid">
            <div className="field">
              <div className="plans-field-head">
                <label className="lbl" htmlFor={workspaceBtnId}>
                  {t("plans.workspace")}
                </label>
                {hostName ? <span className="plans-field-meta ell">{hostName}</span> : null}
              </div>
              <button
                id={workspaceBtnId}
                type="button"
                className="plans-picker-btn plans-ws-trigger"
                disabled={lockedWorkspace}
                aria-haspopup="menu"
                aria-label={t("plans.workspace")}
                onClick={(e) => {
                  api.overlays.popover(
                    e.currentTarget,
                    (closePop) => (
                      <WorkspacePickerPopover
                        workspaces={availableWorkspaces}
                        projects={projects}
                        selectedId={selectedWorkspace}
                        {...(host.directory
                          ? {
                              sourceForWorkspace: (id: string) => {
                                const src = host.directory?.sourceForWorkspace(id);
                                return src ? { name: src.name, local: src.local } : undefined;
                              },
                            }
                          : {})}
                        onSelect={(w) => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          setWorkspace(w.id);
                          setPermission(null);
                          setAgent("");
                          setExecutor("");
                          setModel(null);
                          setEffort(null);
                        }}
                        close={closePop}
                      />
                    ),
                    { side: "bottom", align: "start", cls: "plans-pop", role: "menu", focus: false },
                  );
                }}
              >
                {workspace ? (
                  <WorkspaceAvatar workspace={workspace} size="xs" />
                ) : (
                  <span className="plans-ws-fallback" aria-hidden="true">
                    <Icon name="work" cls="xs" />
                  </span>
                )}
                <span className="plans-ws-label ell">
                  <span className="plans-ws-name">{workspace?.name ?? "—"}</span>
                  {workspaceProject && workspaceProject.name !== workspace?.name ? (
                    <>
                      <span className="plans-ws-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="plans-ws-proj">{workspaceProject.name}</span>
                    </>
                  ) : null}
                </span>
                <Icon name={existing ? "lock" : "down"} cls="xs plans-trigger-chev" />
              </button>
            </div>

            <div className="field">
              <div className="plans-field-head">
                <label className="lbl" htmlFor={titleId}>
                  {t("plans.name")}
                </label>
              </div>
              <input
                id={titleId}
                className="input plans-title-input"
                value={title}
                maxLength={120}
                placeholder={t("plans.namePlaceholder")}
                onChange={(e) => setTitle(e.currentTarget.value)}
                required
              />
            </div>
          </div>

          <fieldset className="field">
            <legend>{t("plans.target")}</legend>
            <WizardOptionGroup mode="radio" layout="grid" label={t("plans.target")}>
              {(["new", "agent"] as const).map((value) => (
                <WizardOptionCard
                  key={value}
                  compact
                  icon={value === "new" ? "sparkles" : "agent"}
                  title={t(`plans.target.${value}`)}
                  description={t(value === "new" ? "plans.target.template" : "plans.target.message")}
                  selected={target === value}
                  onSelect={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setTarget(value);
                  }}
                />
              ))}
            </WizardOptionGroup>
          </fieldset>

          <WizardSection
            title={target === "agent" ? t("plans.agent") : t("plans.executionGroup")}
            aside={
              target === "agent" ? (
                availableAgents.length > 0 ? (
                  <span className="plans-sec-pill num">{availableAgents.length}</span>
                ) : null
              ) : executors.length > 0 ? (
                <span className={`plans-sec-pill num${readyExecutorCount > 0 ? " has-ready" : ""}`}>
                  {readyExecutorCount > 0 ? <span className="plans-sec-dot" aria-hidden="true" /> : null}
                  <span>{t("composer.exec.readyCount", { count: readyExecutorCount })}</span>
                </span>
              ) : null
            }
          >
            {target === "agent" ? (
              availableAgents.length > 0 ? (
                <button
                  id={agentId}
                  type="button"
                  className="plans-picker-btn plans-agent-trigger"
                  aria-haspopup="menu"
                  aria-label={t("plans.agent")}
                  onClick={(e) => {
                    api.overlays.popover(
                      e.currentTarget,
                      (closePop) => (
                        <AgentSelectPopover
                          agents={availableAgents}
                          executors={executors}
                          selectedId={chosenAgent?.id}
                          onSelect={(picked) => {
                            triggerHaptic(api.platform, api.ui, "selection");
                            setAgent(picked.id);
                          }}
                          close={closePop}
                        />
                      ),
                      { side: "bottom", align: "start", cls: "plans-pop", role: "menu", focus: false },
                    );
                  }}
                >
                  {chosenAgent ? (
                    <AgentMark agent={chosenAgent} label={chosenAgent.title} stateLabel={chosenAgent.state} />
                  ) : (
                    <Icon name="agent" cls="sm" />
                  )}
                  <span className="plans-agent-main ell">{chosenAgent?.title ?? "—"}</span>
                  {chosenAgent ? (
                    <span className="plans-agent-exec">
                      {executors.find((e) => e.id === chosenAgent.executor)?.name ?? chosenAgent.executor}
                    </span>
                  ) : null}
                  <Icon name="down" cls="xs plans-trigger-chev" />
                </button>
              ) : (
                <div className="plans-empty-inline">
                  <Icon name="info" cls="xs" />
                  <span className="grow">{t("plans.agent.empty")}</span>
                  <button
                    type="button"
                    className="btn ghost xs"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setTarget("new");
                    }}
                  >
                    <Icon name="sparkles" cls="xs" />
                    <span>{t("plans.switchToTemplate")}</span>
                  </button>
                </div>
              )
            ) : executors.length === 0 ? (
              <div className="plans-empty-inline">
                <Icon name="info" cls="xs" />
                <span className="grow">{t("plans.executor.empty")}</span>
              </div>
            ) : (
              <div className="plans-exec-stack">
                <div className="plans-exec-pair">
                  <div className="field">
                    <div className="plans-field-head">
                      <label className="lbl" htmlFor={executorId}>
                        {t("plans.executor")}
                      </label>
                    </div>
                    <ExecChip
                      id={executorId}
                      className="chip prof plans-exec-trigger"
                      executors={executors}
                      exec={chosenExecutor}
                      execId={chosenExecutor?.id ?? null}
                      side="bottom"
                      align="start"
                      onPick={(picked) => {
                        setExecutor(picked.id);
                        const preferred = defaultModel(picked);
                        setModel(preferred.model);
                        setEffort(preferred.effort);
                      }}
                    />
                  </div>

                  {chosenExecutor ? (
                    <div className="field">
                      <div className="plans-field-head">
                        <span className="lbl">{t("plans.modelEffort")}</span>
                      </div>
                      {hasModelCatalog ? (
                        <ModelChip
                          exec={chosenExecutor}
                          workspaceId={selectedWorkspace}
                          allowNativeDefault
                          modelId={model}
                          effort={displayEffort}
                          className="plans-model-trigger"
                          side="bottom"
                          align="end"
                          onPick={(c) => {
                            if (c.model !== undefined) setModel(c.model);
                            if (c.effort !== undefined) setEffort(c.effort);
                          }}
                        />
                      ) : (
                        <div className="plans-model-empty" aria-disabled="true">
                          <span className="ell">{t("plans.modelDefault")}</span>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>

                {chosenExecutor && !execGate.enabled ? (
                  <div className="plans-exec-warn" role="status">
                    <Icon name="info" cls="xs" />
                    <span className="grow">
                      {chosenExecutor.readiness.message?.trim() || t(execGate.reason ?? "composer.exec.error")}
                    </span>
                    {chosenExecutor.readiness.status === "needs-login" ? (
                      <button
                        type="button"
                        className="btn ghost xs"
                        onClick={() => {
                          const hostKey = api.host.directory?.unscopeExecutorId?.(chosenExecutor.id).hostKey ?? "local";
                          openAuthWizard(api, { executor: chosenExecutor, hostKey });
                        }}
                      >
                        {t("agents.store.pill.signIn")}
                      </button>
                    ) : (
                      <button type="button" className="btn ghost xs" onClick={openAgentsSettings}>
                        {t("composer.exec.manage")}
                      </button>
                    )}
                  </div>
                ) : null}

                {chosenExecutor ? (
                  <fieldset className="field plans-perm-field">
                    <legend>{t("plans.permission")}</legend>
                    {permissions.length > 0 ? (
                      <>
                        <div className="seg plans-perm-seg">
                          {PERMISSION_MODES.map((mode) => {
                            const supported = permissions.includes(mode);
                            const active = chosenPermission === mode;
                            return (
                              <button
                                key={mode}
                                type="button"
                                disabled={!supported}
                                aria-pressed={active}
                                data-perm={mode}
                                data-tone={PERM_TONE[mode]}
                                data-tip={supported ? undefined : t("composer.perm.unsupported")}
                                onClick={() => {
                                  triggerHaptic(api.platform, api.ui, mode === "full" ? "warning" : "selection");
                                  setPermission(mode);
                                }}
                              >
                                <Icon name={PERM_ICON[mode]} cls="xs" />
                                <span>{t(`perm.${mode}`)}</span>
                              </button>
                            );
                          })}
                        </div>
                        {chosenPermission ? (
                          <p className="plans-perm-hint" data-tone={PERM_TONE[chosenPermission]}>
                            {t(
                              permissionDescription(chosenPermission, chosenExecutor.capabilities.readOnlyEnforcement),
                            )}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <p className="dim">—</p>
                    )}
                  </fieldset>
                ) : null}
              </div>
            )}
          </WizardSection>

          <div className="field">
            <div className="plans-field-head">
              <label className="lbl" htmlFor={instructionsId}>
                {t("plans.instructions")}
              </label>
            </div>
            <textarea
              id={instructionsId}
              className="input plans-instructions-input"
              rows={3}
              value={instructions}
              placeholder={t("plans.instructionsPlaceholder")}
              onChange={(e) => setInstructions(e.currentTarget.value)}
              required
            />
          </div>
        </WizardStep>
      ) : (
        <WizardStep stepKey="when">
          <WizardHead
            title={t("plans.when")}
            sub={t("plans.whenSub")}
            badge={
              stepSummary ? (
                <span className="plans-step-badge">
                  <ExecMark executor={stepSummary.executor} />
                  <span className="ell">{stepSummary.text}</span>
                </span>
              ) : undefined
            }
          />

          <WizardSection title={t("plans.timingGroup")}>
            <fieldset className="field">
              <legend>{t("plans.cadence")}</legend>
              <div className="seg plans-cadence-seg">
                {cadences.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={kind === value}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setKind(value);
                    }}
                  >
                    {t(`plans.cadence.${value}`)}
                  </button>
                ))}
              </div>
            </fieldset>

            {kind === "weekly" ? (
              <fieldset className="field">
                <legend>{t("plans.weekday")}</legend>
                <div className="plans-weekdays">
                  {WEEKDAY_NUMBERS.map((day) => {
                    const fullDay = weekName(day, locale);
                    const active = weekday === day;
                    return (
                      <button
                        key={`weekday-${day}`}
                        type="button"
                        aria-pressed={active}
                        aria-label={fullDay}
                        title={fullDay}
                        className="plans-weekday-btn"
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          setWeekday(day);
                        }}
                      >
                        {weekShortName(day, locale)}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}

            <div className="plans-when-row">
              {kind === "hourly" ? (
                <div className="field">
                  <div className="plans-field-head">
                    <label className="lbl" htmlFor={timeInputId}>
                      {t("plans.minute")}
                    </label>
                  </div>
                  <div className="input-wrap plans-minute-wrap">
                    <span className="plans-minute-prefix mono" aria-hidden="true">
                      :
                    </span>
                    <input
                      id={timeInputId}
                      type="number"
                      min={0}
                      max={59}
                      className="num"
                      value={hourMinute}
                      onChange={(e) => setHourMinute(e.currentTarget.value)}
                      required
                    />
                    <span className="plans-minute-unit">{t("plans.minuteUnit")}</span>
                  </div>
                </div>
              ) : (
                <div className="field">
                  <div className="plans-field-head">
                    <label className="lbl" htmlFor={timeInputId}>
                      {t("plans.time")}
                    </label>
                  </div>
                  <input
                    id={timeInputId}
                    className="input plans-time-input num"
                    type="time"
                    value={time}
                    onChange={(e) => setTime(e.currentTarget.value)}
                    required
                  />
                </div>
              )}

              <div className="field">
                <div className="plans-field-head">
                  <label className="lbl" htmlFor={tzInputId}>
                    {t("plans.timezone")}
                  </label>
                </div>
                <div className="input-wrap plans-tz-wrap">
                  <Icon name="globe" cls="xs" />
                  <input
                    id={tzInputId}
                    aria-label={t("plans.timezone")}
                    value={timeZone}
                    onChange={(e) => setTimeZone(e.currentTarget.value)}
                    required
                  />
                  <button
                    type="button"
                    className="plans-tz-pick"
                    aria-haspopup="menu"
                    aria-label={t("plans.timezone")}
                    onClick={(e) => {
                      api.overlays.popover(
                        e.currentTarget.closest<HTMLElement>(".plans-tz-wrap") ?? e.currentTarget,
                        (closePop) => (
                          <TimezonePickerPopover
                            options={timeZoneOptions}
                            localTimeZone={localTimeZone}
                            selected={timeZone}
                            onSelect={(tz) => {
                              triggerHaptic(api.platform, api.ui, "selection");
                              setTimeZone(tz);
                            }}
                            close={closePop}
                          />
                        ),
                        { side: "bottom", align: "end", cls: "plans-pop", role: "menu", focus: false },
                      );
                    }}
                  >
                    <Icon name="down" cls="xs" />
                  </button>
                </div>
              </div>
            </div>
          </WizardSection>

          <fieldset className="field">
            <legend>{t("plans.missed")}</legend>
            <WizardOptionGroup mode="radio" layout="grid" label={t("plans.missed")}>
              {(["skip", "catchup"] as const).map((value) => (
                <WizardOptionCard
                  key={value}
                  compact
                  icon={value === "skip" ? "arrowR" : "reload"}
                  title={t(`plans.missed.${value}`)}
                  description={t(value === "skip" ? "plans.missed.skipDesc" : "plans.missed.catchupDesc")}
                  selected={missedPolicy === value}
                  onSelect={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setMissed(value);
                  }}
                />
              ))}
            </WizardOptionGroup>
          </fieldset>

          {forecast ? (
            <div className="plans-forecast" aria-busy={forecastRefreshing || undefined}>
              <div className="plans-forecast-h">
                <Icon name="calendarClock" cls="xs" />
                <b>{t("plans.forecast")}</b>
                <span className="plans-forecast-tz ell">{forecast.timeZone}</span>
                {forecastRefreshing ? <span className="spin plans-forecast-spin" aria-hidden="true" /> : null}
              </div>
              <ol className="plans-forecast-list">
                {forecast.upcoming.map((instant, idx) => (
                  <li key={instant} className="plans-forecast-item num">
                    <span className="plans-forecast-idx">{idx + 1}</span>
                    <span>{scheduleTime(instant, forecast.timeZone, locale)}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          {mutation.live && !forecast ? (
            <div className={previewError ? "notice err" : "notice"} role="status">
              <Icon name={previewError ? "info" : "calendarClock"} cls="xs" />
              <span className="grow">
                {!forecastInput.success
                  ? t("plans.invalidTime")
                  : (previewError ??
                    (host.client.scheduleForecast ? (
                      <SurfacePending variant="inline" labelKey="plans.forecastLoading" />
                    ) : (
                      t("plans.forecastUnavailable")
                    )))}
              </span>
              {previewError ? (
                <button className="btn sm" type="button" onClick={() => retryPreview((count) => count + 1)}>
                  {t("plans.tryForecast")}
                </button>
              ) : null}
            </div>
          ) : null}

          {!existing ? (
            <WizardToggleList>
              <WizardToggleRow
                icon="play"
                title={t("plans.enableOnCreate")}
                description={t("plans.enableOnCreateSub")}
                checked={enabled}
                onChange={(next) => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setEnabled(next);
                }}
              />
            </WizardToggleList>
          ) : null}

          <p className="plans-quota-note">
            <Icon name="info" cls="xs" />
            <span>{t("plans.quota")}</span>
          </p>
        </WizardStep>
      )}

      {!mutation.live ? <p className="empty-note">{t("plans.unavailable")}</p> : null}
      {invalid ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{invalid}</span>
        </div>
      ) : null}
      <PlanMutationStatus mutation={mutation} />
      {conflict && latest ? (
        <button
          type="button"
          className="btn"
          onClick={() => {
            setRevision(latest.revision);
            mutation.setFailure(null);
          }}
        >
          {t("plans.readLatest")}
        </button>
      ) : null}

      <WizardFooter
        onBack={step === 2 ? () => setStep(1) : undefined}
        backLabel={t("plans.back")}
        backDisabled={mutation.busy || !!mutation.uncertain}
        stepLabel={t("wizard.stepOf", { current: step, total: 2 })}
        onCancel={close}
        primaryLabel={step === 1 ? t("plans.next") : existing ? t("common.save") : t("plans.createButton")}
        primaryArrow={step === 1}
        primaryDisabled={mutation.locked || conflict || (step === 2 && !forecast)}
      />
    </form>
  );
}
