// Thread Live Card (--radius-card: 22px) for `computer_activity` items.
import "./computer.css";
import "../workbench/orchestration-cards.css";
import { cacheScopeKey } from "@ramulus/client";
import type { ComputerSession, ItemOf } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { computerKey } from "../workbench/keys.ts";
import { isLocalMediaHost, isSaveDataEnabled, shouldLoadFullInlineAttachment } from "../workbench/rich/image-policy.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import type { ThreadActions } from "../workbench/Thread.tsx";
import { getComputerClientForHost, getHostSourceForSession } from "./host-helpers.ts";

function stateTone(status: ComputerSession["state"]): "ok" | "run" | "att" | "err" | "muted" {
  switch (status) {
    case "agent_acting":
      return "run";
    case "human_control":
      return "ok";
    case "handoff_waiting":
      return "att";
    case "stopped":
      return "err";
    default:
      return "muted";
  }
}

export function ComputerLiveCard({
  item,
  actions,
  fresh,
  fromLive = false,
}: {
  item: ItemOf<"computer_activity">;
  actions: ThreadActions;
  fresh: boolean;
  fromLive?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const isMobile = useFormTier() === "mobile";
  const liveSession = useHostTree((s) => s.computerSessions?.find((sess) => sess.id === item.sessionId));
  const host = useHostTree((s) => s.host);
  const status = liveSession?.state ?? item.status;
  const handoff = liveSession ? liveSession.handoff : item.handoff;
  const autoTakeOver = useUi((s) => s.computerPrefs.autoTakeOver);
  const tone = stateTone(status);
  const attId = item.previewAttachmentId;
  const scope = useMemo(() => {
    const resolved = api.host.scopeForResource?.(attId ?? undefined);
    if (resolved) return resolved;
    return host?.id ? { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null } : null;
  }, [api.host, attId, host?.dataEpoch, host?.id]);
  const scopeKey = scope ? cacheScopeKey(scope) : "anon";
  const preferFull =
    attId !== null &&
    shouldLoadFullInlineAttachment({
      isLocalHost: isLocalMediaHost(api.host, attId),
      saveData: isSaveDataEnabled(),
    });
  const poolKey = attId ? `att:${attId}:${preferFull ? "full" : "thumb"}` : null;
  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    poolKey ? mediaUrlPool.peek(scopeKey, poolKey) : null,
  );
  const [thumbFailed, setThumbFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
    if (!attId || !poolKey || !api.host.client.readAttachment) {
      setThumbUrl(null);
      return;
    }
    const retained = mediaUrlPool.retain(scopeKey, poolKey);
    if (retained !== null) {
      setThumbUrl(retained);
      return () => {
        mediaUrlPool.release(retained);
      };
    }

    const ac = new AbortController();
    let acquired: string | null = null;
    const scheduler = api.host.mediaSchedulerForResource?.(attId) ?? api.host.mediaScheduler;
    const variant = preferFull ? "full" : "thumb";
    const fetcher = (signal: AbortSignal) =>
      api.host.client.readAttachment
        ? api.host.client.readAttachment(attId, { variant, signal })
        : Promise.reject(new Error("readAttachment unavailable"));
    const promise = scheduler
      ? scheduler.load({ scope, key: poolKey, priority: 1, fetcher, signal: ac.signal })
      : fetcher(ac.signal);

    void promise
      .then((blob) => {
        if (ac.signal.aborted) return;
        const url = mediaUrlPool.acquire(scopeKey, poolKey, blob);
        acquired = url;
        setThumbUrl(url);
      })
      .catch(() => {
        if (!ac.signal.aborted) setThumbFailed(true);
      });

    return () => {
      ac.abort();
      if (acquired) mediaUrlPool.release(acquired);
    };
  }, [api.host, attId, poolKey, preferFull, scope, scopeKey]);

  const openOpts = isMobile ? ({ dest: "workbench" } as const) : ({ split: "right", dest: "workbench" } as const);

  const splitWatch = () => {
    api.openTab(computerKey(item.sessionId), openOpts);
  };

  const takeOver = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const owner = getHostSourceForSession(api.host, null, item.sessionId);
      await getComputerClientForHost(api.host, owner?.key)
        .takeControl(item.sessionId)
        .catch(() => {});
      api.openTab(computerKey(item.sessionId), openOpts);
    } finally {
      setBusy(false);
    }
  };

  const handBack = async () => {
    if (busy || !handoff) return;
    setBusy(true);
    try {
      const owner = getHostSourceForSession(api.host, null, item.sessionId);
      await getComputerClientForHost(api.host, owner?.key).resumeHandoff(item.sessionId, {
        handoffId: handoff.handoffId,
      });
      api.overlays.toast(t("computer.card.handoffResolved"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusy(false);
    }
  };

  const isHandoffWaiting = handoff?.status === "waiting" || status === "handoff_waiting";
  const isHumanResolving = handoff?.status === "human_taking_over";
  const preview =
    attId && !thumbFailed ? (
      <div className="comp-live-thumb" data-loaded={thumbUrl ? "true" : "false"}>
        {thumbUrl ? (
          <img src={thumbUrl} alt={item.targetLabel} draggable={false} onError={() => setThumbFailed(true)} />
        ) : null}
      </div>
    ) : null;

  // History can outlive the share. Its last recorded controller is not a
  // current grant, even while the session list is being restored.
  if (fromLive && (!liveSession || status === "closed")) {
    return (
      <>
        <div className="comp-live-history" title={item.lastAction}>
          <Icon name="monitor" cls="sm" />
          <span className="ell" title={item.targetLabel}>
            {item.targetLabel}
          </span>
        </div>
        {preview}
      </>
    );
  }

  // Reopen the shared target without converting a gesture into a pinned lease.
  // A real handoff always keeps its reason and resolution controls.
  if (
    liveSession?.mode === "live" &&
    liveSession.liveSubMode === "act" &&
    autoTakeOver &&
    !isHandoffWaiting &&
    !isHumanResolving &&
    !liveSession.pendingApproval &&
    !liveSession.preempted &&
    status !== "stopped" &&
    status !== "closed"
  ) {
    return (
      <>
        <button
          type="button"
          className="comp-live-return"
          onClick={() => api.openTab(computerKey(item.sessionId), { dest: "workbench" })}
        >
          <Icon name="monitor" cls="sm" />
          <span className="ell" title={liveSession.target.label}>
            {liveSession.target.label}
          </span>
          <span>{t("computer.liveEntry.resume")}</span>
          <Icon name="arrowDiag" cls="sm" />
        </button>
        {preview}
      </>
    );
  }

  return (
    <section
      className={`comp-live-card orch-card${isHandoffWaiting ? " is-handoff" : ""}`}
      data-tone={tone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={item.targetLabel}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${tone}`} aria-hidden="true">
          <Icon name="monitor" cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{item.targetLabel}</strong>
            {item.appName ? <span className="orch-chip">{item.appName}</span> : null}
            <span className="orch-chip num">{t("computer.card.actionsCount", { n: item.actionCount })}</span>
            <span className={`orch-pill is-${tone}`}>
              {status === "agent_acting" ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
              {t(`computer.state.${status}`)}
            </span>
          </div>
          <p className="orch-summary">{item.lastAction || actions.agent.title}</p>
        </div>
      </header>

      {preview}

      {handoff && (isHandoffWaiting || isHumanResolving) ? (
        <div className="comp-live-handoff" role="status">
          <Icon name="hand" cls="xs" />
          <span>{handoff.reason}</span>
        </div>
      ) : null}

      <div className="comp-live-acts">
        <button type="button" className="btn xs" onClick={splitWatch}>
          <Icon name="splitR" cls="xs" />
          <span>{t("computer.card.splitWatch")}</span>
        </button>

        {isHandoffWaiting ? (
          <button type="button" className="btn xs primary" disabled={busy} onClick={() => void takeOver()}>
            <Icon name="hand" cls="xs" />
            <span>{t("computer.card.takeOverResolve")}</span>
          </button>
        ) : isHumanResolving ? (
          <button type="button" className="btn xs primary" disabled={busy} onClick={() => void handBack()}>
            <Icon name="check" cls="xs" />
            <span>{t("computer.card.handBack")}</span>
          </button>
        ) : (
          <button type="button" className="btn xs primary" disabled={busy} onClick={() => void takeOver()}>
            <Icon name="cursor" cls="xs" />
            <span>{t("computer.card.takeOver")}</span>
          </button>
        )}
      </div>
    </section>
  );
}
