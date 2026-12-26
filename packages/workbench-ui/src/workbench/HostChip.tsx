// Compact remote Host status chip showing owning Host name, route (LAN / Tailscale / Relay),
// measured RTT, and optional one-tap connection retry when offline or reconnecting.
import type { ConnectionStatus, HostSourceSummary } from "@ramulus/client";
import type { RouteKind } from "@ramulus/core";
import { useContext } from "react";
import { connectionPath, isQuietReconnect, rttQuality, sourceDisplayName } from "../host/use-connection-state.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { FormTierContext } from "../shell/context.ts";

export function formatRouteLabel(
  t: ReturnType<typeof useT>,
  path: RouteKind | "direct" | null | undefined,
): string | null {
  if (!path) return null;
  return t(`host.path.${path}`);
}

export function formatRttMs(rttMs: number | null | undefined): string | null {
  if (typeof rttMs !== "number" || !Number.isFinite(rttMs) || rttMs < 0) return null;
  return `${Math.round(rttMs)}ms`;
}

/** Reactive lookup of a Workspace's owning HostSourceSummary (updates on connection/route/RTT changes). */
export function useWorkspaceHostSource(workspaceId: string | null | undefined): HostSourceSummary | undefined {
  const host = useHostStore();
  return useHostTree((s) => {
    // Reading `s.hostSources` ensures subscription fires when any Host's route, RTT, or connection changes.
    void s.hostSources;
    if (!workspaceId) return undefined;
    return host.directory?.sourceForWorkspace(workspaceId);
  });
}

export function MobileHostLabel({
  name,
  status,
  title,
  local,
}: {
  name: string;
  status: ConnectionStatus | "offline";
  title?: string;
  local?: boolean;
}) {
  return (
    <span className="mob-host-label" data-conn={status} title={title ?? name}>
      {local ? <Icon name="home" cls="xs" /> : <span className="host-chip-dot" data-conn={status} aria-hidden="true" />}
      <span className="ell">{name}</span>
    </span>
  );
}

export function HostChip({
  source,
  fallbackName,
  displayName,
  showLocal = false,
  compact = false,
  onRetry,
  retrying = false,
}: {
  source?: HostSourceSummary | null | undefined;
  fallbackName?: string | null | undefined;
  displayName?: string | undefined;
  showLocal?: boolean;
  compact?: boolean;
  onRetry?: (() => void) | undefined;
  retrying?: boolean;
}) {
  const t = useT();
  const tier = useContext(FormTierContext);
  if (source?.local && !showLocal) return null;
  const name = displayName || sourceDisplayName(source ?? undefined) || fallbackName || null;
  if (!name) return null;
  const connection = source?.connection ?? "live";
  const path = connectionPath(source);
  const route = formatRouteLabel(t, path);
  const rtt = connection === "live" ? formatRttMs(source?.rttMs) : null;
  const rttState = rtt && typeof source?.rttMs === "number" ? rttQuality(source.rttMs) : undefined;
  const offline = connection !== "live";
  const quiet = !retrying && isQuietReconnect(source);
  const showRoute = !compact && route;
  const showRtt = !compact && rtt;
  const title = [name, route, rtt, offline ? t(`conn.${connection}`) : null].filter(Boolean).join(" · ");
  if (tier === "mobile" && compact && (!offline || quiet)) {
    return <MobileHostLabel name={name} status={connection} title={title} local={source?.local === true} />;
  }

  return (
    <span
      className={compact ? "host-chip is-compact" : "host-chip"}
      data-conn={connection}
      data-route={path ?? undefined}
      data-local={source?.local ? "true" : undefined}
      data-remote={source?.local ? undefined : "true"}
      title={title}
    >
      <Icon name={source?.local ? "home" : "server"} cls="xs" />
      <span className="host-chip-name ell">{name}</span>
      {showRoute ? (
        <span className="host-chip-route" data-route={path ?? undefined}>
          {route}
        </span>
      ) : null}
      {showRtt ? (
        <span className="host-chip-rtt num" data-quality={rttState}>
          {rtt}
        </span>
      ) : null}
      {offline && !quiet ? <span className="host-chip-state">{t(`conn.${connection}`)}</span> : null}
      {offline && !quiet && onRetry ? (
        <button
          type="button"
          className="btn xs ghost"
          disabled={retrying}
          aria-label={t("host.recheck")}
          onClick={(e) => {
            e.stopPropagation();
            onRetry();
          }}
        >
          {retrying ? <span className="spin" /> : t("common.retry")}
        </button>
      ) : null}
    </span>
  );
}
