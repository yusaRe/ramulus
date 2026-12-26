import { newCommandId } from "@ramulus/client";
import {
  type CommandOf,
  changeLibraryTarget,
  DEFAULT_LIBRARY_SETTINGS,
  EXECUTOR_DISPLAY_ORDER,
  type ExecutorId,
  type LibraryEntry,
  type LibraryExecutor,
  type LibraryKind,
  type LibrarySettings,
  type LibrarySyncKind,
  libraryNativeHookEvent,
  libraryProfileAddress,
  type NativeInventorySource,
  type NativeSyncStatus,
  resolveLibraryTarget,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { useDeviceAccess } from "../../device-management/access.ts";
import { formatUserError } from "../../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { NATIVE_EXECUTOR_NAMES } from "../../state/executor-names.ts";
import { useUi } from "../../state/ui-store.ts";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useSlidingThumb } from "../../ui/use-sliding-thumb.ts";
import { type Assignment, AssignmentQueue } from "./assignments.ts";
import { extractGitHubOwner, type LibraryItemIconProps } from "./LibraryItemIcon.tsx";
import { TargetPicker, type TargetPickerOption } from "./TargetPicker.tsx";
import { useTargetCatalog } from "./TargetSelection.tsx";
import { inheritsParentTarget, readsSharedSkill, targetDetails } from "./target-catalog.ts";

export { useTargetExecutors } from "./TargetSelection.tsx";
export const SECTIONS = [
  {
    id: "skills",
    icon: "sparkles",
    titleKey: "library.section.skills",
    shortTitleKey: "library.section.short.skills",
    leadKey: "library.lead.skills",
    kind: "skill",
    group: "assets",
  },
  {
    id: "mcp",
    icon: "server",
    titleKey: "library.section.mcp",
    shortTitleKey: "library.section.short.mcp",
    leadKey: "library.lead.mcp",
    kind: "mcp",
    group: "assets",
  },
  {
    id: "companions",
    icon: "companion",
    titleKey: "library.section.companions",
    shortTitleKey: "library.section.short.companions",
    leadKey: "library.lead.companions",
    kind: null,
    group: "assets",
  },
  {
    id: "instructions",
    icon: "type",
    titleKey: "library.section.instructions",
    shortTitleKey: "library.section.short.instructions",
    leadKey: "library.lead.instructions",
    kind: "instruction",
    group: "assets",
  },
  {
    id: "command",
    icon: "term",
    titleKey: "library.assets.command",
    shortTitleKey: "library.assets.command",
    leadKey: "library.assets.commandHelp",
    kind: null,
    group: "assets",
  },
  {
    id: "rule",
    icon: "read",
    titleKey: "library.assets.rule",
    shortTitleKey: "library.assets.rule",
    leadKey: "library.assets.ruleHelp",
    kind: null,
    group: "assets",
  },
  {
    id: "environment",
    icon: "sliders",
    titleKey: "library.assets.environment",
    shortTitleKey: "library.assets.environment",
    leadKey: "library.assets.environmentHelp",
    kind: null,
    group: "assets",
  },
  {
    id: "hooks",
    icon: "bolt",
    titleKey: "library.section.hooks",
    shortTitleKey: "library.section.short.hooks",
    leadKey: "library.lead.hooks",
    kind: "hook",
    group: "assets",
  },
  {
    id: "plugins",
    icon: "puzzle",
    titleKey: "library.section.plugins",
    shortTitleKey: "library.section.short.plugins",
    leadKey: "library.lead.plugins",
    kind: null,
    group: "assets",
  },
  {
    id: "suites",
    icon: "suites",
    titleKey: "library.section.suites",
    shortTitleKey: "library.section.short.suites",
    leadKey: "library.lead.suites",
    kind: "suite",
    group: "orchestration",
  },
  {
    id: "profiles",
    icon: "agent",
    titleKey: "library.section.profiles",
    shortTitleKey: "library.section.short.profiles",
    leadKey: "library.lead.profiles",
    kind: "profile",
    group: "orchestration",
  },
  {
    id: "market",
    icon: "globe",
    titleKey: "library.section.market",
    shortTitleKey: "library.section.short.market",
    leadKey: "library.lead.market",
    kind: null,
    group: "ecosystem",
  },
  {
    id: "connectors",
    icon: "link",
    titleKey: "library.section.connectors",
    shortTitleKey: "library.section.short.connectors",
    leadKey: "library.lead.connectors",
    kind: null,
    group: "ecosystem",
  },
] as const satisfies ReadonlyArray<{
  id: string;
  icon: IconName;
  titleKey: MessageKey;
  shortTitleKey: MessageKey;
  leadKey: MessageKey;
  kind: LibraryKind | null;
  group: "assets" | "orchestration" | "ecosystem";
}>;

export const LIBRARY_GROUPS = [
  { id: "assets", label: "library.group.capabilities" },
  { id: "orchestration", label: "library.group.orchestration" },
  { id: "ecosystem", label: "library.group.ecosystem" },
] as const;

export type NativeStatusSummary = {
  enabled: boolean;
  applied: number;
  conflicts: number;
  libraryDir?: string;
  skillsDir?: string;
  sharedSkillsDir?: string;
  full?: NativeSyncStatus | null;
};

export const ALL_LIBRARY_EXECUTORS = EXECUTOR_DISPLAY_ORDER;
export const EXECUTOR_NAMES: Record<string, string> = { ramulus: "Ramulus", ...NATIVE_EXECUTOR_NAMES };

export type LibraryMutationCommand = CommandOf<
  | "library.add"
  | "library.update"
  | "library.remove"
  | "library.removeBatch"
  | "library.editBatch"
  | "library.setDisabled"
  | "library.setOffHere"
  | "library.target"
  | "library.assign"
  | "library.targetBatch"
  | "library.settings.update"
  | "library.switchInstructionSet"
>;

export function useRawLibrarySectionId(): string {
  return useUi((state) => state.filter["library:sec"] ?? "skills");
}

export function useLibrarySection() {
  const selected = useRawLibrarySectionId();
  const normalized = selected === "files" ? "instructions" : selected === "routing" ? "suites" : selected;
  return SECTIONS.find((section) => section.id === normalized) ?? SECTIONS[0];
}

export function useLibrarySettings(): LibrarySettings {
  return useHostTree((state) => state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS);
}

export function useLibraryViewMode(): ["item" | "agent", (mode: "item" | "agent") => void] {
  const api = useShell();
  const mode = useUi((state) => (state.filter["library:view"] === "agent" ? "agent" : "item"));
  const setMode = (next: "item" | "agent") => {
    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:view": next } }));
  };
  return [mode, setMode];
}

/**
 * Two-tier scope state:
 * - `"global"` => workspaceId = null (Global default)
 * - workspace ID => Workspace-specific override
 */
export function useLibraryScope() {
  const api = useShell();
  const workspaces = useHostTree((state) => state.workspaces);
  const projects = useHostTree((state) => state.projects);
  const activeWs = useUi((state) => state.ws);
  const rawScope = useUi((state) => state.filter["library:scope"]);
  const legacyWs = useUi((state) => state.filter["library:workspace"]);
  const available = useMemo(() => workspaces.filter((w) => !w.archived), [workspaces]);

  const scopeValue = rawScope ?? (legacyWs ? legacyWs : "global");
  const isGlobal = scopeValue === "global";
  const workspace = useMemo(
    () =>
      isGlobal
        ? (available.find((w) => w.id === activeWs) ?? available[0] ?? null)
        : (available.find((w) => w.id === scopeValue) ?? null),
    [available, activeWs, isGlobal, scopeValue],
  );
  const scopeWorkspaceId: string | null = isGlobal ? null : scopeValue;

  const setScope = (next: string) => {
    api.ui.getState().set((state) => ({
      filter: {
        ...state.filter,
        "library:scope": next,
        ...(next !== "global" ? { "library:workspace": next } : {}),
      },
    }));
  };

  return {
    scopeValue,
    isGlobal,
    scopeWorkspaceId,
    workspace,
    available,
    projects,
    setScope,
  };
}

export function estimateTokens(text: string): number {
  const bytes = new TextEncoder().encode(text).byteLength;
  return Math.max(1, Math.ceil(bytes / 4));
}

export function useLibraryMutation(workspaceId?: string | null) {
  const host = useHostStore();
  const target = useDeviceAccess();
  const source = useHostTree(() => (workspaceId ? host.directory?.sourceForWorkspace(workspaceId) : target.source));
  const restricted = source ? !source.local : target.remote;
  const canWrite =
    !restricted ||
    !!(
      source && source.key !== target.source?.key
        ? source.capabilities
        : (target.grant?.capabilities ?? source?.capabilities)
    )?.includes("operate");
  const t = useT();
  const live = useHostTree(
    (state) =>
      (workspaceId ? (host.connectionForWorkspace?.(workspaceId) ?? state.connection) : state.connection) === "live",
  );
  const inFlight = useRef(false);
  const inFlightKeys = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [pendingKeys, setPendingKeys] = useState<Set<string>>(() => new Set());
  const [problem, setProblem] = useState<{ message: string; unresolved: LibraryMutationCommand | null } | null>(null);

  const queues = useRef(new Map<string, AssignmentQueue>());
  const [intents, setIntents] = useState(new Map<string, Map<string, Assignment>>());
  const unresolved = useRef<LibraryMutationCommand | null>(null);
  const authorized = (command: LibraryMutationCommand) => {
    const allowed =
      canWrite &&
      (!restricted ||
        ![
          "library.settings.update",
          "library.editBatch",
          "library.switchInstructionSet",
          "library.setOffHere",
        ].includes(command.type));
    if (!allowed)
      setProblem({
        message: t(canWrite ? "management.local" : "management.scope", { host: source?.name ?? target.name }),
        unresolved: null,
      });
    return allowed;
  };
  const perform = async (
    command: LibraryMutationCommand,
    onAccepted?: (result: Record<string, string> | null) => void,
  ) => {
    if (inFlight.current || !live || (problem?.unresolved && problem.unresolved !== command)) return false;
    if (!authorized(command)) return false;
    inFlight.current = true;
    setBusy(true);
    // Query the original owning Host first. If no receipt exists, only the same
    // command ID and payload are safe to submit again.
    let receipt = null;
    if (unresolved.current === command && host.recoverReceipt) {
      try {
        receipt = await host.recoverReceipt(command);
      } catch (error) {
        setProblem({ message: formatUserError(error), unresolved: command });
        setBusy(false);
        inFlight.current = false;
        return false;
      }
    }
    const result = receipt
      ? {
          receipt,
          transportUnknown: false,
          error: receipt.status === "rejected" ? formatUserError(receipt.error ?? receipt.status) : null,
        }
      : await runCommand(host, command.type, command, command.commandId);
    inFlight.current = false;
    unresolved.current = result.transportUnknown ? command : null;
    setBusy(false);
    setProblem(result.error ? { message: result.error, unresolved: result.transportUnknown ? command : null } : null);
    if (result.receipt?.status !== "accepted") return false;
    onAccepted?.(result.receipt.result);
    return true;
  };

  const performItem = async (itemKey: string, command: LibraryMutationCommand) => {
    if (inFlightKeys.current.has(itemKey) || !live || unresolved.current || !authorized(command)) return false;
    inFlightKeys.current.add(itemKey);
    setPendingKeys((prev) => new Set(prev).add(itemKey));
    try {
      const result = await runCommand(host, command.type, command, command.commandId);
      if (result.transportUnknown) unresolved.current = command;
      setProblem((current) =>
        current?.unresolved
          ? current
          : result.error
            ? { message: result.error, unresolved: result.transportUnknown ? command : null }
            : null,
      );
      return result.receipt?.status === "accepted";
    } finally {
      inFlightKeys.current.delete(itemKey);
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(itemKey);
        return next;
      });
    }
  };

  const rowKey = (entryId: string) => JSON.stringify([workspaceId ?? null, entryId]);
  const assign = (entryId: string, changes: Assignment[], atomic: boolean) => {
    if (!canWrite || !changes.length || !live || unresolved.current) return;
    const key = rowKey(entryId);
    setIntents((prev) => {
      const row = new Map(prev.get(key));
      for (const change of changes) row.set(change.executor, change);
      return new Map(prev).set(key, row);
    });
    let queue = queues.current.get(key);
    if (!queue) {
      queue = new AssignmentQueue(
        async (batch) => {
          if (atomic && batch.length > 1)
            return performItem(key, {
              type: "library.assign",
              commandId: newCommandId(),
              entryId,
              workspaceId: workspaceId ?? null,
              changes: batch,
            });
          for (const change of batch) {
            if (
              !(await performItem(key, {
                type: "library.target",
                commandId: newCommandId(),
                entryId,
                target: { workspaceId: workspaceId ?? null, executor: change.executor },
                enabled: change.enabled,
                ...(change.inherit ? { inherit: true } : {}),
              }))
            )
              return false;
          }
          return true;
        },
        () => {
          queues.current.delete(key);
          setIntents((prev) => {
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        },
      );
      queues.current.set(key, queue);
    }
    return queue.push(changes);
  };
  const projected = (entry: LibraryEntry) => {
    const row = intents.get(rowKey(entry.id));
    if (!row) return entry;
    let targets = entry.targets;
    for (const change of row.values())
      targets = changeLibraryTarget(
        targets,
        { workspaceId: workspaceId ?? null, executor: change.executor },
        change.enabled,
        change.inherit,
      );
    return { ...entry, targets };
  };
  return {
    assign,
    projected,
    intentsFor: (id: string) => intents.get(rowKey(id)),
    busy,
    pendingKeys,
    canWrite,
    live,
    problem,
    clearRejected: () => setProblem((prev) => (prev?.unresolved ? prev : null)),
    perform,
    performItem,
    locked: !canWrite || busy || !live || !!problem?.unresolved,
  };
}

export function LibraryError({
  mutation,
  done,
  onRecovered,
}: {
  mutation: ReturnType<typeof useLibraryMutation>;
  done?: () => void;
  onRecovered?: (result: Record<string, string> | null) => void;
}) {
  const t = useT();
  const problem = mutation.problem;
  if (!problem) return null;
  return (
    <div className="notice err" role="alert">
      <div>{problem.message}</div>
      {problem.unresolved ? (
        <button
          type="button"
          className="btn sm"
          disabled={!mutation.live || mutation.busy}
          onClick={async () => {
            if (problem.unresolved && (await mutation.perform(problem.unresolved, onRecovered))) done?.();
          }}
        >
          {t("library.checkResult")}
        </button>
      ) : null}
    </div>
  );
}

/** Confirms enabling a Hook in Global or Workspace scope before sending library.target / library.targetBatch. */
export async function confirmHookEnable(
  overlays: ReturnType<typeof useOverlays>,
  t: ReturnType<typeof useT>,
  entry: LibraryEntry,
  executor: ExecutorId,
  workspaceName: string | null,
  label?: string,
): Promise<boolean> {
  if (entry.resource.kind !== "hook") return true;
  const nativeEvent = libraryNativeHookEvent(
    libraryProfileAddress(executor)?.executor ?? executor,
    entry.resource.event,
  );
  if (!nativeEvent) return false;
  return overlays.confirm({
    title: t("library.hook.confirmTitle"),
    body: (
      <>
        <p>
          {workspaceName
            ? t("library.hook.confirmBody", {
                agent: label ?? EXECUTOR_NAMES[executor] ?? executor,
                workspace: workspaceName,
              })
            : t("library.hook.confirmGlobalBody", { agent: label ?? EXECUTOR_NAMES[executor] ?? executor })}
        </p>
        <p>
          {nativeEvent} · {t("library.hook.seconds", { seconds: entry.resource.timeout })}
        </p>
        {entry.resource.matcher ? (
          <p>
            {t("library.hook.matcher")} · {entry.resource.matcher}
          </p>
        ) : null}
        <pre className="library-hook-command">{entry.resource.command}</pre>
      </>
    ),
    ok: t("library.hook.enable"),
  });
}

/** Extracts `LibraryItemIconProps` from a discovered native or project-native item. */
export function nativeItemIconProps(item: {
  kind: LibrarySyncKind;
  name: string;
  summary?: string | null | undefined;
}): LibraryItemIconProps {
  const summary = item.summary?.trim() ?? "";
  if (item.kind === "mcp") {
    if (/^https?:\/\//i.test(summary)) {
      return { kind: "mcp", name: item.name, url: summary };
    }
    const parts = summary ? summary.split(/\s+/).filter(Boolean) : [];
    const [command, ...args] = parts;
    return {
      kind: "mcp",
      name: item.name,
      ...(command ? { command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(summary ? { description: summary } : {}),
    };
  }
  if (item.kind === "skill") {
    const repo = extractGitHubOwner(summary) ? summary : undefined;
    return {
      kind: "skill",
      name: item.name,
      ...(summary ? { description: summary } : {}),
      ...(repo ? { repo } : {}),
    };
  }
  if (item.kind === "hook") {
    return {
      kind: "hook",
      name: item.name,
      ...(summary ? { description: summary, command: summary } : {}),
    };
  }
  return {
    kind: item.kind,
    name: item.name,
    ...(summary ? { description: summary } : {}),
  };
}

export interface LibrarySegmentedOption<V extends string> {
  value: V;
  label: string;
  disabled?: boolean | undefined;
}

/**
 * Sliding-thumb segmented control for Library surfaces (`tablist` or `radiogroup`)
 * with GPU-composited `useSlidingThumb` indicator and Left/Right/Home/End keyboard navigation.
 */
export function LibrarySegmentedTabs<V extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  role = "tablist",
  disabled,
  className,
}: {
  value: V;
  options: readonly LibrarySegmentedOption<V>[];
  onChange: (next: V) => void;
  ariaLabel: string;
  role?: "tablist" | "radiogroup" | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  const panelVisible = usePanelVisible();
  const measureDeps = options.map((o) => `${o.value}:${o.label}`).join("|");
  const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLDivElement>(value, {
    active: panelVisible,
    measureDeps,
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const enabled = options.filter((o) => !disabled && !o.disabled);
    if (enabled.length < 2) return;
    const curIdx = enabled.findIndex((o) => o.value === value);
    if (curIdx < 0) return;
    event.preventDefault();
    let nextIdx = curIdx;
    if (event.key === "ArrowRight") nextIdx = (curIdx + 1) % enabled.length;
    else if (event.key === "ArrowLeft") nextIdx = (curIdx - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = enabled.length - 1;
    const target = enabled[nextIdx];
    if (!target) return;
    onChange(target.value);
    const items = trackRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"], [role="radio"]');
    const nextBtn = items ? [...items].find((b) => b.dataset.segValue === target.value) : null;
    nextBtn?.focus();
  };

  const trackCls = `seg lib-seg${className ? ` ${className}` : ""}`;

  if (role === "radiogroup") {
    return (
      <div ref={trackRef} className={trackCls} role="radiogroup" aria-label={ariaLabel} onKeyDown={handleKeyDown}>
        <span ref={thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            // biome-ignore lint/a11y/useSemanticElements: segmented sliding-thumb radio group with roving arrow-key navigation
            <button
              key={opt.value}
              ref={setItemRef(opt.value)}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              data-seg-value={opt.value}
              disabled={disabled || opt.disabled}
              className={`lib-seg-btn${active ? " is-active on" : ""}`}
              onClick={() => onChange(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div ref={trackRef} className={trackCls} role="tablist" aria-label={ariaLabel} onKeyDown={handleKeyDown}>
      <span ref={thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={setItemRef(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-seg-value={opt.value}
            disabled={disabled || opt.disabled}
            className={`lib-seg-btn${active ? " is-active on" : ""}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Compact agent logo cluster for aggregated rows (shows up to 4 logos + `+N` overflow). */
export function AgentSourceCluster({
  sources,
  maxVisible = 4,
}: {
  sources: readonly NativeInventorySource[];
  maxVisible?: number;
}) {
  const t = useT();
  if (sources.length === 0) return null;
  const labelOf = (src: NativeInventorySource) =>
    src === "shared-agents" ? t("library.nativeSync.sharedAgents") : (EXECUTOR_NAMES[src] ?? src);
  const visible = sources.slice(0, maxVisible);
  const extra = sources.length - visible.length;
  const fullTooltip = sources.map(labelOf).join(" · ");

  return (
    <span className="lib-source-cluster" role="img" title={fullTooltip} aria-label={fullTooltip}>
      {visible.map((src) => (
        <span key={src} className="lib-source-dot" title={labelOf(src)}>
          {src === "shared-agents" ? <Icon name="globe" cls="xs" /> : <ExecLogo executor={src} />}
        </span>
      ))}
      {extra > 0 ? <span className="lib-source-more num">+{extra}</span> : null}
    </span>
  );
}

export function TargetChipMatrix({
  entry,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  mutation,
  onToggleTarget,
  onBatchRow,
  onReview,
  nativeStatus,
  sharedSkillsDir,
  compact,
}: {
  entry: LibraryEntry;
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  mutation: ReturnType<typeof useLibraryMutation>;
  onToggleTarget: (entry: LibraryEntry, executor: LibraryExecutor, nextEnabled: boolean, inherit?: boolean) => void;
  onBatchRow?: ((enabled: boolean) => void) | undefined;
  onReview?: (() => void) | undefined;
  nativeStatus?: NativeSyncStatus | null | undefined;
  sharedSkillsDir?: boolean | undefined;
  compact?: boolean;
}) {
  const t = useT();
  const api = useShell();
  const agents = useTargetCatalog(nativeStatus, scopeWorkspaceId);
  const current = mutation.projected?.(entry) ?? entry;
  const pending = mutation.intentsFor?.(entry.id);
  // Historical assignments are removable only on their own resource.
  const rowTargets = new Set(targetExecutors);
  for (const { executor } of current.targets)
    if (resolveLibraryTarget(current, scopeWorkspaceId, executor).enabled) rowTargets.add(executor);
  const options: TargetPickerOption[] = Array.from(rowTargets, (executor) => {
    const agent = agents.get(executor);
    const res = resolveLibraryTarget(current, scopeWorkspaceId, executor);
    const details = targetDetails(t, agent, entry.resource, scopeWorkspaceId, nativeStatus, current);
    const shared = readsSharedSkill(current, agent, sharedSkillsDir, scopeWorkspaceId);
    const via = shared ? "shared" : inheritsParentTarget(current, agent, scopeWorkspaceId) ? "parent" : undefined;
    const state =
      scopeWorkspaceId === null
        ? undefined
        : res.source === "workspace-disabled"
          ? "override-off"
          : res.source === "workspace"
            ? "override-on"
            : res.source === "global"
              ? "inherited"
              : undefined;
    return {
      ...details,
      executor,
      label: agent?.name ?? EXECUTOR_NAMES[executor] ?? executor,
      enabled: res.enabled,
      via,
      path:
        shared && !details.problem
          ? readsSharedSkill(current, agent, sharedSkillsDir)
            ? nativeStatus?.sharedSkillsDir
            : undefined
          : details.path,
      state,
      pending: pending?.has(executor) || mutation.pendingKeys.has(`${entry.id}:${executor}`),
      hint: [
        scopeWorkspaceId && workspaceName,
        scopeWorkspaceId === null && res.enabled && t("library.delivery.direct"),
        details.hint,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  });
  const batch =
    onBatchRow ??
    ((enabled: boolean) =>
      void mutation.assign(
        entry.id,
        options
          .filter((o) => o.enabled !== enabled && (!enabled || !o.reason))
          .map((o) => ({ executor: o.executor, enabled })),
        !!nativeStatus?.supportsAssignment,
      ));
  return (
    <TargetPicker
      resourceRow
      label={t("library.targets", { name: entry.resource.name })}
      disabled={mutation.locked || entry.disabled || entry.offHere}
      options={options}
      compact={compact}
      disabledReason={entry.disabled || entry.offHere ? t("library.target.pausedHint") : undefined}
      onReview={onReview}
      onCopyPath={(path) =>
        void copyClientText(path, api.platform).then((ok) =>
          api.overlays.toast(t(ok ? "ws.pathCopied" : "common.copyFailed"), { kind: ok ? "ok" : "err" }),
        )
      }
      onBatch={entry.resource.kind === "hook" ? undefined : batch}
      onInherit={
        scopeWorkspaceId === null
          ? undefined
          : (id) =>
              onToggleTarget(
                entry,
                id,
                !!entry.targets.find((x) => x.workspaceId === null && x.executor === id && x.mode !== "disable"),
                true,
              )
      }
      onToggle={(id, on) => onToggleTarget(entry, id, on)}
    />
  );
}

export function LibraryScopeButton({
  scope,
  compactLabel,
  showScopeGlobal = true,
}: {
  scope: ReturnType<typeof useLibraryScope>;
  compactLabel?: boolean;
  showScopeGlobal?: boolean;
}) {
  const t = useT();
  const overlays = useOverlays();
  const showingGlobal = showScopeGlobal && scope.isGlobal;
  const activeWs = scope.workspace;
  const activeProjectName = activeWs ? (scope.projects.find((p) => p.id === activeWs.projectId)?.name ?? "") : "";
  const triggerLabel = showingGlobal
    ? t("library.scope.global")
    : activeWs
      ? activeProjectName
        ? `${activeProjectName} / ${activeWs.name}`
        : activeWs.name
      : t("lib.selectWorkspace");
  const triggerIcon: IconName = showingGlobal
    ? "globe"
    : activeWs?.role === "home"
      ? "home"
      : activeWs?.role === "companion"
        ? "mark"
        : "work";
  return (
    <button
      type="button"
      className="lib-scope-trigger"
      aria-haspopup="menu"
      aria-label={t("library.scope.label")}
      title={triggerLabel}
      onClick={(event) => {
        const items: MenuItem[] = [];
        if (showScopeGlobal) {
          items.push({
            label: t("library.scope.global"),
            icon: "globe",
            checked: scope.isGlobal,
            run: () => scope.setScope("global"),
          });
          if (scope.available.length > 0) items.push({ sep: true });
        }
        for (const w of scope.available) {
          const projectName = scope.projects.find((p) => p.id === w.projectId)?.name ?? "";
          items.push({
            label: w.name,
            ...(projectName ? { sub: projectName } : {}),
            icon: (w.role === "home" ? "home" : w.role === "companion" ? "mark" : "work") as IconName,
            checked: !showingGlobal && w.id === activeWs?.id,
            run: () => scope.setScope(w.id),
          });
        }
        if (items.length > 0) overlays.menu(event.currentTarget, items);
      }}
    >
      <Icon name={triggerIcon} cls="xs" />
      <span className="lib-scope-label ell">{compactLabel && activeWs ? activeWs.name : triggerLabel}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
}

export function LibraryTopChrome({
  query,
  onQueryChange,
  onClearSearch,
  searchAll,
  onToggleSearchAll,
  agentControls,
  showScope = true,
  showScopeGlobal = true,
  showViewSwitch = false,
  nativeStatus,
  unmanagedCount,
  onOpenBringIn,
  onOpenNativeSync,
  onOpenBackups,
  onExportBundle,
  onImportBundle,
  selectMode,
  onToggleSelectMode,
  extraMenuItems,
}: {
  query?: string;
  onQueryChange?: ((q: string) => void) | undefined;
  onClearSearch?: (() => void) | undefined;
  searchAll?: boolean;
  onToggleSearchAll?: () => void;
  agentControls?: React.ReactNode;
  showScope?: boolean;
  showScopeGlobal?: boolean;
  showViewSwitch?: boolean;
  nativeStatus?: NativeStatusSummary | null;
  unmanagedCount?: number | undefined;
  onOpenBringIn?: (() => void) | undefined;
  onOpenNativeSync?: (() => void) | undefined;
  onOpenBackups?: (() => void) | undefined;
  onExportBundle?: (() => void) | undefined;
  onImportBundle?: (() => void) | undefined;
  selectMode?: boolean | undefined;
  onToggleSelectMode?: (() => void) | undefined;
  extraMenuItems?: MenuItem[] | undefined;
}) {
  const t = useT();
  const api = useShell();
  const overlays = useOverlays();
  const scope = useLibraryScope();
  const isMobile = useFormTier() === "mobile";
  const [viewMode, setViewMode] = useLibraryViewMode();
  const searchInput = useRef<HTMLInputElement>(null);
  const clearQuery = () => {
    if (onClearSearch) onClearSearch();
    else {
      onQueryChange?.("");
      if (searchAll) onToggleSearchAll?.();
    }
    searchInput.current?.focus({ preventScroll: true });
  };

  const openOverflowMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      ...(unmanagedCount && onOpenBringIn
        ? [
            {
              label: t("library.found.pillCount", { count: unmanagedCount }),
              icon: "importData" as const,
              run: onOpenBringIn,
            },
          ]
        : []),
      ...(extraMenuItems ?? []),
      ...(extraMenuItems?.length ? [{ sep: true as const }] : []),
      ...(onToggleSelectMode
        ? [
            {
              label: selectMode ? t("library.wysiwyg.selectDone") : t("library.wysiwyg.select"),
              icon: "checks" as const,
              checked: Boolean(selectMode),
              run: onToggleSelectMode,
            },
          ]
        : []),
      ...(onOpenNativeSync || onOpenBackups || nativeStatus?.libraryDir ? [{ sep: true }] : []),
      ...(onOpenNativeSync
        ? [{ label: t("library.nativeSync.title"), icon: "sliders" as const, run: onOpenNativeSync }]
        : []),
      ...(onOpenBackups
        ? [
            {
              label: t("library.nativeSync.tab.conflicts"),
              icon: "history" as const,
              run: onOpenBackups,
              ...(nativeStatus?.conflicts ? { r: String(nativeStatus.conflicts) } : {}),
            },
          ]
        : []),
      ...(nativeStatus?.libraryDir
        ? [
            {
              label: t("library.assignment.copyPath"),
              icon: "copyFullPath" as const,
              run: () => {
                if (!nativeStatus.libraryDir) return;
                void copyClientText(nativeStatus.libraryDir, api.platform).then((ok) => {
                  if (ok) api.overlays.toast(t("library.wysiwyg.folderCopied"), { kind: "ok" });
                });
              },
            },
          ]
        : []),
      ...(onExportBundle || onImportBundle ? [{ sep: true as const }] : []),
      ...(onExportBundle
        ? [{ label: t("library.bundle.export"), icon: "download" as const, run: onExportBundle }]
        : []),
      ...(onImportBundle
        ? [{ label: t("library.bundle.import"), icon: "importData" as const, run: onImportBundle }]
        : []),
    ];
    // Clean leading/trailing/double separators
    const cleaned = items.filter((item, idx, arr) => {
      if (!("sep" in item && item.sep)) return true;
      if (idx === 0 || idx === arr.length - 1) return false;
      const prev = arr[idx - 1];
      return !(prev && "sep" in prev && prev.sep);
    });
    if (cleaned.length > 0) overlays.menu(anchor, cleaned, { align: "end" });
  };

  const hasOverflowMenu = Boolean(
    extraMenuItems?.length ||
      onToggleSelectMode ||
      onExportBundle ||
      onImportBundle ||
      nativeStatus?.libraryDir ||
      onOpenNativeSync ||
      onOpenBackups,
  );

  const isMinimalRight =
    !agentControls &&
    !nativeStatus?.conflicts &&
    !(unmanagedCount && unmanagedCount > 0 && onOpenBringIn) &&
    !(selectMode && onToggleSelectMode);

  return (
    <div className={`lib-chrome-bar${isMinimalRight ? " is-minimal-right" : ""}`}>
      <div className="lib-chrome-left">
        {onQueryChange ? (
          <div className={`lib-search-pill${searchAll ? " is-global" : ""}`}>
            <Icon name="search" cls="xs" />
            <input
              type="search"
              className="lib-search-input"
              ref={searchInput}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                clearQuery();
              }}
              aria-label={searchAll ? t("library.searchAll") : t("library.filter")}
              placeholder={searchAll ? t("library.searchAllPlaceholder") : t("library.filter")}
              value={query ?? ""}
              onChange={(event) => onQueryChange(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="lib-search-clear"
                aria-label={t("right.clearFilter")}
                onClick={clearQuery}
              >
                <Icon name="x" cls="xs" />
              </button>
            ) : null}
            {onToggleSearchAll && (query || searchAll) ? (
              <button
                type="button"
                className={`lib-search-scope${searchAll ? " is-active" : ""}`}
                aria-pressed={Boolean(searchAll)}
                title={t("library.searchAll")}
                onClick={onToggleSearchAll}
              >
                <span>{t("library.searchAll")}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {!isMobile && showScope ? <LibraryScopeButton scope={scope} showScopeGlobal={showScopeGlobal} /> : null}
      </div>

      <div className="lib-chrome-right">
        {selectMode && onToggleSelectMode ? (
          <button type="button" className="btn xs primary" onClick={onToggleSelectMode}>
            <Icon name="check" cls="xs" />
            <span>{t("library.wysiwyg.selectDone")}</span>
          </button>
        ) : null}
        {agentControls}
        {showViewSwitch ? (
          <LibrarySegmentedTabs
            value={viewMode}
            onChange={(next) => setViewMode(next as "item" | "agent")}
            ariaLabel={t("library.viewModeAria")}
            options={[
              { value: "item", label: t("library.view.byItem") },
              { value: "agent", label: t("library.view.byAgent") },
            ]}
          />
        ) : null}
        {!selectMode && unmanagedCount && unmanagedCount > 0 && onOpenBringIn ? (
          <button
            type="button"
            className="lib-bring-in-pill"
            aria-label={t("library.found.pillCount", { count: unmanagedCount })}
            title={t("library.found.pillTip", { count: unmanagedCount })}
            onClick={onOpenBringIn}
          >
            <Icon name="importData" cls="xs" />
            <span className="lib-bring-in-label">{t("library.found.pillCount", { count: unmanagedCount })}</span>
            <span className="lib-bring-in-count num" aria-hidden="true">
              {unmanagedCount}
            </span>
          </button>
        ) : null}

        {nativeStatus?.conflicts && onOpenBackups ? (
          <button type="button" className="lib-sync-pill is-warn" onClick={onOpenBackups}>
            <span className="lib-sync-dot" aria-hidden="true" />
            {t("library.nativeSync.pillConflicts", { count: nativeStatus.conflicts })}
          </button>
        ) : null}

        {hasOverflowMenu ? (
          <button
            type="button"
            className="ibtn sm lib-more-btn"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(e) => openOverflowMenu(e.currentTarget)}
          >
            <Icon name="more" cls="xs" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function buildToggleTargetCommand(
  entry: LibraryEntry,
  scopeWorkspaceId: string | null,
  executor: LibraryExecutor,
  enabled: boolean,
  inherit?: boolean,
): LibraryMutationCommand {
  return {
    type: "library.target",
    commandId: newCommandId(),
    entryId: entry.id,
    target: { workspaceId: scopeWorkspaceId, executor },
    enabled,
    ...(inherit ? { inherit: true } : {}),
    ...(entry.resource.kind === "hook" && enabled ? { revision: entry.revision } : {}),
  };
}

function PathPromptForm({
  label,
  placeholder,
  defaultValue,
  okLabel,
  cancelLabel,
  pickLabel,
  onPickFolder,
  onResolve,
}: {
  label: string;
  placeholder?: string | undefined;
  defaultValue?: string | undefined;
  okLabel: string;
  cancelLabel: string;
  pickLabel?: string | undefined;
  onPickFolder?: (() => Promise<string | null>) | undefined;
  onResolve: (value: string | null) => void;
}) {
  const t = useT();
  const [value, setValue] = useState(defaultValue ?? "");
  return (
    <form
      className="library-editor"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = value.trim();
        if (trimmed) onResolve(trimmed);
      }}
    >
      <div className="library-editor-body">
        <label className="field">
          <span className="lbl">{label}</span>
          <div className="lib-path-prompt-row">
            <input
              className="input mono lib-path-prompt-input"
              required
              placeholder={placeholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            {onPickFolder ? (
              <button
                type="button"
                className="btn sm"
                onClick={async () => {
                  const picked = await onPickFolder();
                  if (picked) setValue(picked);
                }}
              >
                <Icon name="folder" cls="xs" />
                <span>{pickLabel ?? t("library.browseEllipsis")}</span>
              </button>
            ) : null}
          </div>
        </label>
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={() => onResolve(null)}>
          {cancelLabel}
        </button>
        <button type="submit" className="btn primary" disabled={!value.trim()}>
          {okLabel}
        </button>
      </div>
    </form>
  );
}

/** Electron-safe directory path prompt dialog replacing native `window.prompt()`. */
export function promptPathDialog(
  overlays: ReturnType<typeof useOverlays>,
  options: {
    title: string;
    label: string;
    placeholder?: string | undefined;
    defaultValue?: string | undefined;
    okLabel: string;
    cancelLabel: string;
    pickLabel?: string | undefined;
    onPickFolder?: (() => Promise<string | null>) | undefined;
  },
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null, close: () => void) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };
    overlays.dialog(
      (close) => (
        <PathPromptForm
          label={options.label}
          placeholder={options.placeholder}
          defaultValue={options.defaultValue}
          okLabel={options.okLabel}
          cancelLabel={options.cancelLabel}
          pickLabel={options.pickLabel}
          onPickFolder={options.onPickFolder}
          onResolve={(val) => finish(val, close)}
        />
      ),
      {
        title: options.title,
        cls: "confirm library-editor-dialog",
      },
    );
  });
}
