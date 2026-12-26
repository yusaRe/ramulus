// iOS App Store–style 7-state Morphing Action Pill for Agents.
// Transitions smoothly between Get / Update / Sign In / Open / Working (SVG ring + stop) / Done (320ms spring check) / Queued / Retry.
import type { AgentSoftwareRequest, AgentSoftwareStatus, ExecutorInfo, InstallStrategy } from "@ramulus/core";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { formatTransferStats } from "./AgentSoftware.tsx";
import { softwareBusy, softwareCancellation } from "./use-agent-software.ts";

/** Matches Host `CHECK_AGE_MS` (15 minutes) so stale cached versions don't trigger 409 `release_check_required`. */
const SOFTWARE_CHECK_AGE_MS = 15 * 60_000;
const MIN_REAL_EPOCH_MS = 1_000_000_000_000;

/**
 * Returns `status.latestVersion` only when safe to pin on install/update.
 * For `ramulus_managed` actions, omits stale (>15 min) or unchecked versions so the Host refreshes cleanly.
 */
export function freshManagedVersion(
  status: AgentSoftwareStatus,
  action: "install" | "update",
  strategy?: InstallStrategy,
): string | undefined {
  if (!status.latestVersion) return undefined;
  const effectiveStrategy = strategy ?? status.availableStrategies[0];
  const needsFreshCheck =
    (action === "install" && effectiveStrategy === "ramulus_managed") ||
    (action === "update" && status.source === "managed");
  if (!needsFreshCheck) return status.latestVersion;
  if (status.checkedAt === null || status.checkedAt <= 0) return undefined;
  if (status.checkedAt >= MIN_REAL_EPOCH_MS && Date.now() - status.checkedAt > SOFTWARE_CHECK_AGE_MS) {
    return undefined;
  }
  return status.latestVersion;
}

export type PillVisualState =
  "probing" | "working" | "done" | "queued" | "get" | "update" | "sign_in" | "open" | "retry";

export function AgentActionPill({
  executor,
  status,
  pending,
  canManageSoftware,
  canManageAuth,
  preferUpdate = false,
  onSoftwareRequest,
  onSignIn,
  onOpenChat,
  onRetryProbe,
}: {
  executor: ExecutorInfo;
  status: AgentSoftwareStatus | undefined;
  pending: boolean;
  canManageSoftware: boolean;
  canManageAuth: boolean;
  preferUpdate?: boolean;
  onSoftwareRequest?: (req: AgentSoftwareRequest) => void;
  onSignIn?: () => void;
  onOpenChat?: () => void;
  onRetryProbe?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const [flashDone, setFlashDone] = useState(false);
  const prevBusyRef = useRef(false);

  const isBusy = Boolean(pending || (status && softwareBusy(status)));

  // Trigger a crisp 320ms spring green checkmark when an install/update/check finishes cleanly.
  useEffect(() => {
    if (prevBusyRef.current && !isBusy && status?.phase === "complete") {
      setFlashDone(true);
      const timer = window.setTimeout(() => setFlashDone(false), 680);
      prevBusyRef.current = false;
      return () => window.clearTimeout(timer);
    }
    prevBusyRef.current = isBusy;
  }, [isBusy, status?.phase]);

  const computeState = (): PillVisualState => {
    if (flashDone) return "done";
    if (isBusy) return "working";
    if (status?.phase === "queued_until_idle") return "queued";
    if (executor.readiness.status === "probing") return "probing";
    if (status?.phase === "failed" && canManageSoftware) return "retry";
    if (executor.readiness.status === "error") return onRetryProbe ? "retry" : "open";
    if (executor.readiness.status === "not-installed" || status?.source === "missing") {
      return canManageSoftware && status?.canInstall ? "get" : "open";
    }
    const canUpdateNow = Boolean(status?.updateAvailable && status.canUpdate && canManageSoftware);
    if (preferUpdate && canUpdateNow) return "update";
    if (executor.readiness.status === "needs-login") {
      return canManageAuth ? "sign_in" : canUpdateNow ? "update" : "open";
    }
    if (canUpdateNow) return "update";
    if (executor.readiness.status === "ready" || executor.readiness.status === "partial") return "open";
    return canManageSoftware && status?.canInstall ? "get" : "open";
  };

  const state = computeState();

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (state === "probing" || state === "done") return;

    if (state === "working") {
      const cancel = status ? softwareCancellation(status) : null;
      if (cancel && onSoftwareRequest) onSoftwareRequest(cancel);
      return;
    }

    if (state === "queued") {
      const cancel = status ? softwareCancellation(status) : null;
      if (cancel && onSoftwareRequest) onSoftwareRequest(cancel);
      return;
    }

    if (state === "get" || state === "retry") {
      if (state === "retry" && status?.phase !== "failed") {
        onRetryProbe?.();
        return;
      }
      if (!onSoftwareRequest || !status) return;
      if (state === "retry") {
        if (status.operation === "check") {
          onSoftwareRequest({ action: "check" });
          return;
        }
        if (status.operation === "rollback") {
          onSoftwareRequest({ action: "rollback" });
          return;
        }
        if (status.operation === "uninstall") {
          onSoftwareRequest({ action: "uninstall" });
          return;
        }
      }
      if (status.operation === "install" || status.source === "missing") {
        const version = freshManagedVersion(status, "install");
        onSoftwareRequest({
          action: "install",
          ...(version ? { version } : {}),
        });
      } else {
        const version = freshManagedVersion(status, "update");
        onSoftwareRequest({
          action: "update",
          ...(version ? { version } : {}),
        });
      }
      return;
    }

    if (state === "update") {
      if (!onSoftwareRequest || !status) return;
      const version = freshManagedVersion(status, "update");
      if (status.activeRunCount > 0) {
        api.overlays.menu(
          event.currentTarget,
          [
            {
              label: t("agents.store.updateWhenIdle"),
              sub: t("agents.store.activeRuns", { n: status.activeRunCount }),
              icon: "clock",
              run: () =>
                onSoftwareRequest({
                  action: "update",
                  ...(version ? { version } : {}),
                  whenIdle: true,
                }),
            },
            {
              label: t("agents.store.updateNow"),
              icon: "bolt",
              run: () =>
                onSoftwareRequest({
                  action: "update",
                  ...(version ? { version } : {}),
                  whenIdle: false,
                }),
            },
          ],
          { align: "end" },
        );
        return;
      }
      onSoftwareRequest({
        action: "update",
        ...(version ? { version } : {}),
      });
      return;
    }

    if (state === "sign_in") {
      onSignIn?.();
      return;
    }

    if (state === "open") {
      onOpenChat?.();
    }
  };

  if (state === "working") {
    const pct = typeof status?.progress === "number" ? Math.max(3, Math.min(100, status.progress)) : null;
    const cancel = status ? softwareCancellation(status) : null;
    const baseTip =
      status?.stepLabel ??
      (status && status.phase !== "idle" ? t(`agentSoftware.phase.${status.phase}`) : t("agentSoftware.sending"));
    const stats = status ? formatTransferStats(status) : null;
    const tip = stats ? `${baseTip} · ${stats}` : baseTip;
    return (
      <button
        type="button"
        className="ag-pill"
        data-state="working"
        data-progress={pct !== null ? String(Math.round(pct)) : "indeterminate"}
        aria-label={cancel ? t("agentSoftware.cancel", { name: executor.name }) : tip}
        data-tip={tip}
        disabled={!cancel}
        onClick={handleClick}
      >
        <svg className="ag-pill-ring" viewBox="0 0 32 32" aria-hidden="true">
          <circle className="ring-track" cx="16" cy="16" r="12.5" />
          <circle
            className={`ring-arc${pct === null ? " indet" : ""}`}
            cx="16"
            cy="16"
            r="12.5"
            pathLength="100"
            strokeDasharray={pct === null ? "28 72" : "100 100"}
            strokeDashoffset={pct === null ? 0 : 100 - pct}
          />
        </svg>
        {cancel ? <span className="ag-pill-stop" aria-hidden="true" /> : null}
      </button>
    );
  }

  if (state === "done") {
    return (
      <button type="button" className="ag-pill" data-state="done" aria-label={t("agents.store.pill.done")} disabled>
        <Icon name="check" cls="sm" />
      </button>
    );
  }

  const labelMap: Record<Exclude<PillVisualState, "working" | "done">, string> = {
    probing: t("agents.store.probing"),
    get: t("agents.store.pill.get"),
    update: t("agents.store.pill.update"),
    sign_in: t("agents.store.pill.signIn"),
    open: t("agents.store.pill.use"),
    queued: t("agents.store.pill.queued"),
    retry: t("agents.store.pill.retry"),
  };

  const disabled =
    state === "probing" ||
    (state === "open" && executor.readiness.status !== "ready" && executor.readiness.status !== "partial");

  return (
    <button
      type="button"
      className="ag-pill"
      data-state={state}
      aria-busy={state === "probing" || undefined}
      aria-label={state === "probing" ? labelMap.probing : undefined}
      disabled={disabled}
      onClick={handleClick}
      data-tip={status?.stepLabel ?? undefined}
    >
      {state === "probing" ? null : labelMap[state]}
    </button>
  );
}
