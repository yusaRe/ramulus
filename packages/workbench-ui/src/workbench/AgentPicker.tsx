// Composer & Design executor/Agent picker: concentric frosted-glass popover matching ModelPicker,
// with readiness grouping (Ready / Needs setup / More Agents), instant search & keyboard navigation,
// clean locked-executor summary card, one-click Sign-in / Get routing, and smooth bounded scrolling.
import {
  type Agent,
  type ExecutorInfo,
  executorCatalogNeedsRefresh,
  isActiveAgentState,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { type Ref, useContext, useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useOptionalHostStore, useOptionalHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, ExecMark, Icon } from "../icons.tsx";
import { readComposerMemory } from "../model/host-composer-memory.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext, useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { resolvePreferredModelConfig } from "../state/composer-memory.ts";
import { rawExecutorKey } from "../state/permissions.ts";
import type { Overlays, PopOptions } from "../ui/overlays.tsx";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import { effectivePermission, executorChoices, type Gate } from "./model/composer.ts";
import { useExecutorInventory } from "./use-executor-catalog.ts";
import { useListScrollFade } from "./use-list-scroll-fade.ts";
import { usePickerSearch } from "./use-picker-search.ts";

export interface AgentPickerOptions {
  /** Subscribe to the exact workspace inventory for the lifetime of an open composer menu. */
  workspaceId?: string | undefined;
  executors: readonly ExecutorInfo[];
  exec?: ExecutorInfo | null | undefined;
  execId: string | null;
  /** Allow an inherited selection to be saved as an explicit choice. */
  allowReselect?: boolean;
  /** Existing conversation: executor cannot change right now (e.g. running turn or locked surface). */
  fixed?: boolean;
  /** Optional contextual explanation shown in the locked popover (defaults to `composer.exec.fixedReason`). */
  fixedReason?: string | undefined;
  /** Executors that already hold a resumable native session in this conversation (shows a "Prior session" badge). */
  resumableExecutors?: ReadonlySet<string> | undefined;
  /** Optional turn delta per resumable executor (`0` = synced, `>0` = turns behind latest conversation turn). */
  resumableSessionDeltas?: ReadonlyMap<string, number> | undefined;
  /** Origin executor ID of a pending uncommitted switch (picking it reverts cleanly at zero cost). */
  revertExecutor?: string | null | undefined;
  /** Whether needs-login / not-installed rows trigger AuthWizard / Settings › Agents. Defaults to true. */
  allowActions?: boolean;
  /** Explicitly pinned default executor (raw or scoped ID) to highlight and allow toggling in the footer. */
  pinnedDefaultExecutor?: string | null | undefined;
  /** Pin or clear the global default executor from the picker footer. */
  onPinDefaultExecutor?: ((executorId: string | null) => void) | undefined;
  onPick: (exec: ExecutorInfo) => void;
}

export interface ExecChipProps extends AgentPickerOptions {
  id?: string | undefined;
  className?: string | undefined;
  side?: "top" | "bottom" | undefined;
  align?: "start" | "center" | "end" | undefined;
  disabled?: boolean | undefined;
  busy?: boolean | undefined;
  busyLabel?: string | undefined;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  ariaLabel?: string | undefined;
}

type GroupKey = "ready" | "setup" | "more";

interface AgentChoiceRow {
  exec: ExecutorInfo;
  gate: Gate;
  group: GroupKey;
  checked: boolean;
  actionableAuth: boolean;
  actionableInstall: boolean;
  actionableProbe: boolean;
  disabled: boolean;
  disabledReason: string;
}

interface AgentSection {
  key: GroupKey;
  items: AgentChoiceRow[];
}

const SEARCH_THRESHOLD = 6;

function formatExecutorVersion(version: string | null | undefined): string {
  const v = version?.trim();
  if (!v || v.toLowerCase() === "builtin") return "";
  return /^\d/.test(v) ? `v${v}` : v;
}

function groupForExecutor(exec: ExecutorInfo, gate: Gate): GroupKey {
  if (gate.enabled) return "ready";
  const st = exec.readiness.status;
  if (st === "needs-login" || st === "probing" || st === "error") return "setup";
  return "more";
}

function matchesQuery(exec: ExecutorInfo, needle: string): boolean {
  if (!needle) return true;
  const parts = [exec.name, exec.id, exec.protocol, exec.manifest?.tagline ?? "", ...(exec.manifest?.tags ?? [])];
  return parts.join(" ").toLowerCase().includes(needle);
}

function openAgentsSettings(api: ShellApi | null) {
  if (!api) return;
  if (typeof api.openSettings === "function") {
    api.openSettings("agents");
    return;
  }
  api.ui?.getState().set(() => ({ settings: "agents" }));
}

export function openAgentPicker(
  overlays: Overlays,
  anchor: HTMLElement,
  props: AgentPickerOptions,
  popOpts?: Partial<Pick<PopOptions, "side" | "align" | "lockX" | "onClose">>,
): () => void {
  const align = popOpts?.align ?? "center";
  return overlays.popover(anchor, (close) => <AgentPickerPopover {...props} close={close} />, {
    side: popOpts?.side ?? "top",
    align,
    cls: "agent-picker",
    role: "menu",
    focus: false,
    lockX: popOpts?.lockX ?? align === "center",
    ...(popOpts?.onClose ? { onClose: popOpts.onClose } : {}),
  });
}

export function canSwitchAgentExecutor(api: ShellApi, agent: Agent | null | undefined, ws?: Workspace | null): boolean {
  if (!agent || agent.nativeSubagent || agent.archived) return false;
  const hostState = api.host.getState();
  const workspace = ws ?? hostState.workspaces.find((w) => w.id === agent.workspaceId);
  if (workspace?.archived) return false;
  const caps = workspace ? api.host.directory?.sourceForWorkspace(workspace.id)?.capabilities : null;
  if (caps && !caps.includes("operate")) return false;
  const running = isActiveAgentState(agent.state);
  if (running) return false;
  const conv = hostState.conversations?.[agent.id];
  const hasUnknownRun = hostState.runs?.some((r) => r.agentId === agent.id && r.status === "unknown") ?? false;
  const hasUnknownTurn = Boolean(
    hasUnknownRun || agent.state === "unknown" || conv?.turns.at(-1)?.status === "unknown",
  );
  return !hasUnknownTurn;
}

export function triggerSwitchAgentForConversation(api: ShellApi, agent: Agent): void {
  // Prefer clicking the live mounted Composer ExecChip when visible so switch busy state,
  // scroll-to-latest, and anchored popover positioning stay 100% unified.
  if (typeof document !== "undefined") {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(`agent:${agent.id}`)
        : `agent:${agent.id}`;
    const btn = document.querySelector<HTMLButtonElement>(`.dock[data-target="${escaped}"] .chip.prof`);
    if (btn && !btn.disabled && btn.offsetParent !== null && !btn.closest("[inert]")) {
      btn.click();
      return;
    }
  }
  const hostState = api.host.getState();
  const executors = api.host.executorsForWorkspace?.(agent.workspaceId) ?? hostState.executors;
  const exec = executors.find((e) => e.id === agent.executor) ?? null;
  const resumable = new Set<string>();
  const resumableDeltas = new Map<string, number>();
  const convTurns = hostState.conversations?.[agent.id]?.turns ?? [];
  const latestTurnIdx = convTurns.reduce((max, t) => (t.index > max ? t.index : max), 0);
  for (const s of agent.nativeSessions ?? []) {
    if (s.resumable !== false) {
      resumable.add(s.executor);
      if (latestTurnIdx > 0) {
        resumableDeltas.set(s.executor, Math.max(0, latestTurnIdx - (s.lastSyncedTurnIndex ?? 0)));
      }
    }
  }
  const revertExecutor = agent.pendingExecutorSwitch?.fromExecutor ?? null;
  const canSwitch = canSwitchAgentExecutor(api, agent);
  const running = isActiveAgentState(agent.state);
  const fixedReason = running ? api.t("composer.exec.busyReason") : api.t("composer.exec.unknownReason");

  api.overlays.dialog(
    (close) => (
      <AgentPickerPopover
        workspaceId={agent.workspaceId}
        executors={executors}
        exec={exec}
        execId={agent.executor}
        fixed={!canSwitch}
        fixedReason={!canSwitch ? fixedReason : undefined}
        resumableExecutors={resumable.size > 0 ? resumable : undefined}
        resumableSessionDeltas={resumableDeltas.size > 0 ? resumableDeltas : undefined}
        revertExecutor={revertExecutor}
        close={close}
        onPick={(picked) => {
          const prefs = readComposerMemory(api, agent.workspaceId);
          const preferred = resolvePreferredModelConfig({
            prefs,
            exec: picked,
            workspaceId: agent.workspaceId,
          });
          const catalogHydrated = picked.readiness.models.length > 0;
          const switchModel = catalogHydrated ? preferred.model : (preferred.model ?? undefined);
          const switchEffort = catalogHydrated ? preferred.effort : (preferred.effort ?? undefined);
          const nextPerm = effectivePermission(picked, agent.permissionMode);
          const hadAuthOverride = Boolean(
            agent.authBindingOverride && unscopeIdentifier(agent.executor) !== unscopeIdentifier(picked.id),
          );
          const isReverting = Boolean(revertExecutor && revertExecutor === picked.id);
          void runCommand(
            api.host,
            "agent.switchExecutor",
            isReverting
              ? { agentId: agent.id, revert: true }
              : {
                  agentId: agent.id,
                  executor: picked.id,
                  ...(switchModel !== undefined ? { model: switchModel } : {}),
                  ...(switchEffort !== undefined ? { effort: switchEffort } : {}),
                  permissionMode: nextPerm,
                  ...(preferred.fast !== undefined ? { fast: preferred.fast } : {}),
                },
          ).then((res) => {
            if (res.error) {
              api.overlays.toast(res.error, { kind: "err" });
              return;
            }
            const toastMsg = isReverting
              ? api.t("composer.exec.revertedToast", { name: picked.name })
              : hadAuthOverride
                ? api.t("composer.exec.switchedClearedAuthToast", { name: picked.name })
                : api.t("composer.exec.switchedToast", { name: picked.name });
            api.overlays.toast(toastMsg, { kind: "ok", ms: 3200 });
          });
        }}
      />
    ),
    { title: api.t("composer.exec.selectTitle"), cls: "agent-picker-dlg" },
  );
}

export function ExecChip(p: ExecChipProps) {
  const api = useShell();
  const t = useT();
  const name = p.exec?.name ?? p.execId ?? t("composer.exec.none");
  const fixed = Boolean(p.fixed);
  const busy = Boolean(p.busy);
  const labelText = busy && p.busyLabel ? p.busyLabel : name;

  return (
    <button
      ref={p.buttonRef}
      id={p.id}
      type="button"
      className={p.className ?? "chip prof"}
      disabled={p.disabled || busy}
      aria-haspopup="menu"
      aria-busy={busy || undefined}
      data-locked={fixed ? "true" : undefined}
      data-switching={busy ? "true" : undefined}
      data-tip={
        busy
          ? (p.busyLabel ?? t("composer.exec.switching", { name }))
          : fixed
            ? (p.fixedReason ?? t("composer.exec.fixed", { name }))
            : t("composer.exec.pick")
      }
      aria-label={p.ariaLabel ?? t("composer.exec.aria", { name })}
      onClick={(e) => {
        if (busy) return;
        openAgentPicker(
          api.overlays,
          e.currentTarget,
          {
            workspaceId: p.workspaceId,
            executors: p.executors,
            exec: p.exec,
            execId: p.execId,
            fixed,
            ...(p.fixedReason ? { fixedReason: p.fixedReason } : {}),
            ...(p.resumableExecutors ? { resumableExecutors: p.resumableExecutors } : {}),
            ...(p.resumableSessionDeltas ? { resumableSessionDeltas: p.resumableSessionDeltas } : {}),
            ...(p.revertExecutor !== undefined ? { revertExecutor: p.revertExecutor } : {}),
            ...(p.allowReselect ? { allowReselect: true } : {}),
            ...(p.allowActions !== undefined ? { allowActions: p.allowActions } : {}),
            ...(p.pinnedDefaultExecutor !== undefined ? { pinnedDefaultExecutor: p.pinnedDefaultExecutor } : {}),
            ...(p.onPinDefaultExecutor ? { onPinDefaultExecutor: p.onPinDefaultExecutor } : {}),
            onPick: p.onPick,
          },
          {
            ...(p.side ? { side: p.side } : {}),
            ...(p.align ? { align: p.align } : {}),
          },
        );
      }}
    >
      {busy ? (
        <span className="spin" aria-hidden="true" />
      ) : (
        <ExecMark executor={p.execId ?? ""} icon={p.exec?.manifest?.icon ?? p.exec?.manifest?.registryId ?? null} />
      )}
      <span className="lbl-opt">{labelText}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
}

function AgentPickerPopover(p: AgentPickerOptions & { close: () => void }) {
  const t = useT();
  const api = useContext(ShellContext);
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const fixed = Boolean(p.fixed);
  const allowActions = p.allowActions !== false;

  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { query: q, changeQuery: setQ, clearSearch, listHeight } = usePickerSearch(listRef, searchRef);

  const host = useOptionalHostStore();
  const executors = useOptionalHostTree<readonly ExecutorInfo[]>(
    (s) => (p.workspaceId === undefined ? p.executors : (host?.executorsForWorkspace?.(p.workspaceId) ?? s.executors)),
    p.executors,
  );
  useExecutorInventory(!fixed && allowActions, p.execId ?? executors[0]?.id);
  const [checking, setChecking] = useState<string | null>(null);
  const pendingChoice = useRef<string | null>(null);
  const allChoices = useMemo(() => executorChoices(executors), [executors]);
  const readyCount = useMemo(() => allChoices.filter((c) => c.gate.enabled).length, [allChoices]);
  const showSearch = !fixed && allChoices.length >= SEARCH_THRESHOLD;
  const canOpenSettings = Boolean(api && (typeof api.openSettings === "function" || api.ui));
  const pinnedRaw = rawExecutorKey(p.pinnedDefaultExecutor);
  const currentExec = executors.find((e) => e.id === p.execId) ?? (p.workspaceId === undefined ? p.exec : null);
  const currentRaw = rawExecutorKey(currentExec?.id ?? p.execId);
  const isCurrentPinnedDefault = Boolean(pinnedRaw && currentRaw && pinnedRaw === currentRaw);

  const sections = useMemo<AgentSection[]>(() => {
    const needle = q.trim().toLowerCase();
    const buckets: Record<GroupKey, AgentChoiceRow[]> = { ready: [], setup: [], more: [] };
    for (const { exec, gate } of allChoices) {
      if (!matchesQuery(exec, needle)) continue;
      const actionableAuth = !fixed && allowActions && exec.readiness.status === "needs-login";
      const actionableInstall = !fixed && allowActions && exec.readiness.status === "not-installed";
      const actionableProbe =
        !fixed &&
        allowActions &&
        p.workspaceId !== undefined &&
        !!host?.refreshExecutorModels &&
        (exec.readiness.status === "error" || exec.readiness.status === "probing");
      const actionable = actionableAuth || actionableInstall || actionableProbe;
      const checked = exec.id === p.execId;
      const disabled = fixed ? !checked : checking === exec.id || !(gate.enabled || actionable);
      const disabledReason = fixed
        ? (p.fixedReason ?? t("composer.exec.fixedReason"))
        : (gate.detail ?? t(gate.reason ?? "composer.exec.error"));
      const group = groupForExecutor(exec, gate);
      buckets[group].push({
        exec,
        gate,
        group,
        checked,
        actionableAuth,
        actionableInstall,
        actionableProbe,
        disabled,
        disabledReason,
      });
    }
    const ordered: AgentSection[] = [];
    for (const key of ["ready", "setup", "more"] as const) {
      if (buckets[key].length > 0) ordered.push({ key, items: buckets[key] });
    }
    return ordered;
  }, [allChoices, q, fixed, allowActions, p.execId, p.fixedReason, p.workspaceId, host, checking, t]);

  const flatRows = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const showGroupHeaders = sections.length > 1 || (sections.length === 1 && sections[0]?.key !== "ready");

  const defaultFocusIdx = useMemo(() => {
    const checkedIdx = flatRows.findIndex((r) => r.checked && !r.disabled);
    if (checkedIdx >= 0) return checkedIdx;
    const firstEnabled = flatRows.findIndex((r) => !r.disabled);
    return firstEnabled >= 0 ? firstEnabled : -1;
  }, [flatRows]);

  const [focusIdx, setFocusIdx] = usePickerCursor(defaultFocusIdx, -1);

  const { fade: scrollFade, onScroll: syncScrollFade } = useListScrollFade(listRef, `${sections.length}:${q}:${fixed}`);

  // Focus search input (or root for keyboard nav) on desktop without popping virtual keyboards or painting a focus ring on mobile sheets.
  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    if (showSearch) {
      searchRef.current?.focus({ preventScroll: true });
    } else {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [showSearch, isVirtualKb, isMobileTier]);

  const activateRow = (row: AgentChoiceRow) => {
    if (row.disabled) return;
    triggerHaptic(api?.platform, api?.ui, "selection");
    pendingChoice.current = row.exec.id;
    if (row.actionableProbe && host?.refreshExecutorModels) {
      setChecking(row.exec.id);
      void host
        .refreshExecutorModels(row.exec.id, undefined, row.exec.readiness.status === "error" ? "manual" : "auto")
        .then((updated) => {
          if (!rootRef.current || pendingChoice.current !== row.exec.id || !updated) return;
          if (updated.readiness.status !== "ready" && updated.readiness.status !== "partial") return;
          p.close();
          if (row.exec.id !== p.execId || p.allowReselect) p.onPick(updated);
        })
        .catch(() => api?.overlays.toast(t("changes.refreshFailed"), { kind: "err" }))
        .finally(() => {
          if (pendingChoice.current === row.exec.id) setChecking(null);
        });
      return;
    }
    p.close();
    if (row.actionableAuth && api) {
      const hostKey = api.host?.directory?.unscopeExecutorId?.(row.exec.id).hostKey ?? "local";
      void import("../settings/agents/AuthWizard.tsx").then((m) =>
        m.openAuthWizard(api, {
          executor: row.exec,
          hostKey,
          onSuccess: () => {
            const latest = host?.getState().executors.find((e) => e.id === row.exec.id);
            if (!fixed && latest) p.onPick(latest);
          },
        }),
      );
      return;
    }
    if (row.actionableInstall) {
      openAgentsSettings(api);
      return;
    }
    if (
      host &&
      p.workspaceId !== undefined &&
      (host.connectionForWorkspace?.(p.workspaceId) ?? host.getState().connection) === "live" &&
      executorCatalogNeedsRefresh(row.exec, Date.now())
    ) {
      void host.refreshExecutorModels?.(row.exec.id, undefined, "auto").catch(() => {});
    }
    if (!fixed && (row.exec.id !== p.execId || p.allowReselect)) {
      p.onPick(row.exec);
    }
  };

  const activateRowRef = useRef(activateRow);
  activateRowRef.current = activateRow;

  // Keyboard navigation (`ArrowDown` / `ArrowUp` / `Enter` / staged `Escape`) before OverlayProvider capture handler.
  useEffect(() => {
    if (fixed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!flatRows.length) return;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const n = flatRows.length;
        let next = focusIdx;
        for (let step = 0; step < n; step++) {
          const cand = ((((next < 0 ? (delta > 0 ? -1 : 0) : next) + delta * (step + 1)) % n) + n) % n;
          if (!flatRows[cand]?.disabled) {
            next = cand;
            break;
          }
        }
        if (next >= 0 && next < n && !flatRows[next]?.disabled) {
          e.preventDefault();
          setFocusIdx(next);
          listRef.current?.querySelectorAll<HTMLElement>(".ap-row")[next]?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "Enter") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("ap-row")) return;
        const targetRow = flatRows[focusIdx];
        if (targetRow && !targetRow.disabled) {
          e.preventDefault();
          activateRowRef.current(targetRow);
        }
      } else if (e.key === "Escape" && q) {
        e.preventDefault();
        e.stopPropagation();
        setQ("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [fixed, flatRows, focusIdx, setFocusIdx, q, setQ]);

  const describeSubline = (row: AgentChoiceRow): string => {
    const { exec, gate } = row;
    const ver = formatExecutorVersion(exec.readiness.version);
    const st = exec.readiness.status;
    if (st === "ready") {
      return [ver, exec.protocol].filter(Boolean).join(" · ");
    }
    if (st === "partial") {
      return [t("agents.store.partial"), ver, exec.protocol].filter(Boolean).join(" · ");
    }
    if (st === "needs-login") {
      return exec.readiness.message?.trim() || t("set.agents.needsLogin");
    }
    if (st === "not-installed") {
      return [exec.protocol, t("set.agents.notInstalled")].filter(Boolean).join(" · ");
    }
    if (st === "probing") {
      return t("agents.store.probing");
    }
    return gate.detail?.trim() || t(gate.reason ?? "composer.exec.error");
  };

  const groupLabel = (key: GroupKey): string => {
    if (key === "ready") return t("composer.exec.groupReady");
    if (key === "setup") return t("composer.exec.groupSetup");
    return t("composer.exec.groupMore");
  };

  if (fixed) {
    const current = currentExec;
    const currentStatus = current?.readiness.status;
    const statusText =
      currentStatus === "ready"
        ? t("set.agents.ready")
        : currentStatus === "partial"
          ? t("agents.store.partial")
          : currentStatus === "needs-login"
            ? t("set.agents.needsLogin")
            : currentStatus === "not-installed"
              ? t("set.agents.notInstalled")
              : currentStatus === "probing"
                ? t("agents.store.probing")
                : null;
    const meta = current
      ? [formatExecutorVersion(current.readiness.version), current.protocol].filter(Boolean).join(" · ")
      : "";

    return (
      <div ref={rootRef} className="ap-view is-locked" tabIndex={-1}>
        <div className="ap-head">
          <h3>{t("composer.exec.currentTitle")}</h3>
          <span className="ap-lock-pill" aria-hidden="true">
            <Icon name="lock" cls="xs" />
          </span>
        </div>

        <div className="ap-locked-card">
          <span className="ap-tile is-lg">
            <ExecLogo
              executor={current?.id ?? p.execId ?? ""}
              icon={current?.manifest?.icon ?? current?.manifest?.registryId ?? null}
            />
          </span>
          <div className="ap-locked-meta">
            <div className="ap-row-top">
              <b>{current?.name ?? p.execId ?? t("composer.exec.none")}</b>
            </div>
            {meta ? <small className="ap-row-sub">{meta}</small> : null}
          </div>
          {statusText ? (
            <span
              className={`ap-status-pill${currentStatus === "ready" ? " is-ready" : currentStatus === "partial" || currentStatus === "needs-login" ? " is-warn" : ""}`}
            >
              {currentStatus === "probing" ? (
                <span className="spin" role="status" aria-label={statusText} />
              ) : (
                statusText
              )}
            </span>
          ) : null}
        </div>

        <p className="ap-locked-note">{p.fixedReason ?? t("composer.exec.fixedReason")}</p>

        {canOpenSettings ? (
          <div className="ap-foot">
            <button
              type="button"
              className="ap-foot-btn"
              onClick={() => {
                p.close();
                openAgentsSettings(api);
              }}
            >
              <Icon name="sliders" cls="xs" />
              <span className="grow ell">{t("composer.exec.manage")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  let flatCursor = 0;

  return (
    <div ref={rootRef} className="ap-view" tabIndex={-1}>
      <div className="ap-head">
        <h3>{t("composer.exec.selectTitle")}</h3>
        <span className={`ap-summary num${readyCount > 0 ? " has-ready" : ""}`}>
          {readyCount > 0 ? <span className="ap-summary-dot" aria-hidden="true" /> : null}
          <span>{t("composer.exec.readyCount", { count: readyCount })}</span>
        </span>
      </div>

      {showSearch ? (
        <div className="input-wrap ap-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("set.agents.search")}
            aria-label={t("set.agents.search")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="ap-clear"
              aria-label={t("model.clearSearch")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={clearSearch}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={listRef}
        style={{ height: listHeight }}
        className="ap-list"
        data-fade-top={scrollFade.top ? "true" : "false"}
        data-fade-bottom={scrollFade.bottom ? "true" : "false"}
        onScroll={syncScrollFade}
      >
        {sections.length === 0 ? (
          <div className="ap-empty">
            <Icon name="search" cls="sm" />
            <span>{t("composer.exec.noMatch")}</span>
          </div>
        ) : (
          sections.map((section) => (
            <div key={section.key} className="ap-section" data-group={section.key}>
              {showGroupHeaders ? (
                <div className="ap-group">
                  <span>{groupLabel(section.key)}</span>
                  <span className="ap-group-count num">{section.items.length}</span>
                </div>
              ) : null}
              {section.items.map((row) => {
                const idx = flatCursor++;
                const highlighted = idx === focusIdx && !row.disabled;
                const subline = describeSubline(row);
                const status = row.exec.readiness.status;
                const isMuted = status === "not-installed" || status === "unsupported";
                return (
                  <button
                    key={row.exec.id}
                    type="button"
                    className={`mi opt ap-row${isMuted ? " is-muted" : ""}`}
                    role="menuitemradio"
                    aria-checked={row.checked}
                    aria-disabled={row.disabled ? true : undefined}
                    data-active={highlighted ? "true" : undefined}
                    data-status={status}
                    title={row.disabled ? row.disabledReason : undefined}
                    onPointerMove={(e) => {
                      if (e.pointerType === "mouse" && !row.disabled && idx !== focusIdx) setFocusIdx(idx);
                    }}
                    onClick={() => activateRow(row)}
                  >
                    <span className={`ap-tile${isMuted ? " is-muted" : ""}`}>
                      <ExecLogo
                        executor={row.exec.id}
                        icon={row.exec.manifest?.icon ?? row.exec.manifest?.registryId ?? null}
                      />
                    </span>
                    <span className="ot ap-main">
                      <span className="ap-row-top">
                        <b>{row.exec.name}</b>
                        {p.revertExecutor && row.exec.id === p.revertExecutor && !row.checked ? (
                          <span className="ap-tag is-revert">{t("composer.exec.revertTag")}</span>
                        ) : row.exec.capabilities.resume && p.resumableExecutors?.has(row.exec.id) && !row.checked ? (
                          <span className="ap-tag is-session">
                            {(() => {
                              const delta = p.resumableSessionDeltas?.get(row.exec.id);
                              if (delta === 0) return t("composer.exec.priorSessionSynced");
                              if (typeof delta === "number" && delta > 0) {
                                return t("composer.exec.priorSessionDelta", { n: delta });
                              }
                              return t("composer.exec.priorSessionTag");
                            })()}
                          </span>
                        ) : null}
                        {pinnedRaw && rawExecutorKey(row.exec.id) === pinnedRaw ? (
                          <span className="ap-tag is-def">{t("composer.exec.defaultTag")}</span>
                        ) : null}
                      </span>
                      {subline ? (
                        <small className={status === "probing" ? "sr-only" : "ap-row-sub"}>{subline}</small>
                      ) : null}
                    </span>
                    <span className="ap-trail">
                      {checking === row.exec.id || status === "probing" ? (
                        <span className="spin ap-spin" aria-hidden="true" />
                      ) : row.actionableProbe && status === "error" ? (
                        <span className="ap-action">{t("common.retry")}</span>
                      ) : row.checked ? (
                        <Icon name="check" cls="sm ck" />
                      ) : status === "ready" ? (
                        <span className="ap-dot is-ready" aria-hidden="true" />
                      ) : status === "partial" ? (
                        <span className="ap-dot is-warn" aria-hidden="true" />
                      ) : row.actionableAuth ? (
                        <span className="ap-action is-auth">{t("agents.store.pill.signIn")}</span>
                      ) : row.actionableInstall ? (
                        <span className="ap-action is-get">{t("agents.store.pill.get")}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>

      {(!fixed && p.onPinDefaultExecutor && currentExec) || canOpenSettings ? (
        <div className="ap-foot">
          {!fixed && p.onPinDefaultExecutor && currentExec ? (
            isCurrentPinnedDefault ? (
              <button
                type="button"
                className="ap-foot-btn"
                onClick={() => {
                  triggerHaptic(api?.platform, api?.ui, "selection");
                  p.close();
                  p.onPinDefaultExecutor?.(null);
                }}
              >
                <Icon name="reset" cls="xs" />
                <span className="grow ell">{t("composer.exec.clearDefault")}</span>
              </button>
            ) : (
              <button
                type="button"
                className="ap-foot-btn"
                onClick={() => {
                  triggerHaptic(api?.platform, api?.ui, "selection");
                  p.close();
                  p.onPinDefaultExecutor?.(currentExec.id);
                }}
              >
                <Icon name="pin" cls="xs" />
                <span className="grow ell">{t("composer.exec.setDefault")}</span>
                <span className="ap-foot-pill">{currentExec.name}</span>
              </button>
            )
          ) : null}
          {canOpenSettings ? (
            <button
              type="button"
              className="ap-foot-btn"
              onClick={() => {
                p.close();
                openAgentsSettings(api);
              }}
            >
              <Icon name="sliders" cls="xs" />
              <span className="grow ell">{t("composer.exec.manage")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
