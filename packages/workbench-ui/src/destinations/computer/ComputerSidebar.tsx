// Sidebar for the dedicated `Computer` destination:
// - Quick Pair Remote Computer CTA + Device Deck overview row
// - Live Sessions across ALL Hosts (with live state dot, quick workbench split, and disconnect menu)
// - Expandable per-Host tree showing available displays.

import { type BrowserSession, unscopeIdentifier } from "@ramulus/core";
import { useState } from "react";
import { getComputerClientForHost, getHostSourceForSession } from "../../computer/host-helpers.ts";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { entityCopyItems } from "../../model/entity-copy.ts";
import { openPairRemoteHostDialog } from "../../settings/host/HostConnections.tsx";
import { useShell } from "../../shell/context.ts";
import { SidebarCollapse, SidebarEmptyCard } from "../../shell/SidebarPrimitives.tsx";
import { TreeRow } from "../../shell/TreeRow.tsx";
import { useUi } from "../../state/ui-store.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { displayHost } from "../../workbench/browser/model.ts";
import { formatRttMs } from "../../workbench/HostChip.tsx";
import { agentKey, browserKey, computerKey } from "../../workbench/keys.ts";
import { runtimeOwnerRank } from "../../workbench/model/runtime-sessions.ts";
import { DestFilter, Section, StaticRow } from "../common.tsx";
import { useComputerDestStore } from "./store.ts";
import { useComputerFleet } from "./use-host-computers.ts";

const EMPTY_BROWSERS: readonly BrowserSession[] = [];

export function ComputerSidebarTop() {
  const api = useShell();
  const t = useT();
  return (
    <>
      <DestFilter dest="computer" label="computer.dest.devices" />
      <div className="sb-create">
        <button type="button" className="act act-primary" onClick={() => openPairRemoteHostDialog(api)}>
          <span className="act-ic" aria-hidden="true">
            <Icon name="plus" />
          </span>
          <span className="act-t">{t("computer.dest.pairDevice")}</span>
        </button>
      </div>
    </>
  );
}

export function ComputerSidebarBody() {
  const api = useShell();
  const t = useT();
  const q = useUi((s) => (s.filter.computer ?? "").trim().toLowerCase());
  const route = useComputerDestStore((s) => s.route);
  const showDeck = useComputerDestStore((s) => s.showDeck);
  const evictSession = useComputerDestStore((s) => s.evictSession);
  const { hosts, activeSessions, hostSnapshots, enterSession, enterHostDesktop, openTargetOnHost } = useComputerFleet({
    probe: true,
  });
  const [expandedHosts, setExpandedHosts] = useState<Record<string, boolean>>({});
  const browserSessions = useHostTree((s) => s.browserSessions ?? EMPTY_BROWSERS);
  const agents = useHostTree((s) => s.agents);
  const resolveOwnerAgent = (agentId: string | null | undefined) => {
    if (!agentId) return null;
    const direct = agents.find((a) => a.id === agentId);
    if (direct) return direct;
    const raw = unscopeIdentifier(agentId);
    return agents.find((a) => unscopeIdentifier(a.id) === raw) ?? null;
  };

  const closeSheet = () => api.ui.getState().set(() => ({ sheet: false }));

  const sessionLabel = (title: string, agentTitle: string | undefined, meta: string, hostName?: string | null) => {
    const owner = agentTitle || hostName;
    if (!owner) return { title, tip: title, meta };
    const detail = agentTitle ? t("sessions.ownerBy", { name: agentTitle }) : owner;
    return {
      title,
      tip: `${title} · ${detail}`,
      cls: "comp-sb-session",
      sub: <span className="comp-sb-owner">{owner}</span>,
    };
  };

  const filteredBrowsers = browserSessions
    .filter((bs) => {
      if (bs.state === "hibernated") return false;
      if (!q) return true;
      return `${bs.customTitle ?? ""} ${bs.title ?? ""} ${bs.url ?? ""}`.toLowerCase().includes(q);
    })
    .sort(
      (a, b) =>
        Number(b.state === "handoff_waiting" || b.state === "error") -
          Number(a.state === "handoff_waiting" || a.state === "error") ||
        runtimeOwnerRank(a.ownerKind) - runtimeOwnerRank(b.ownerKind) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    );

  const filteredSessions = activeSessions.filter((sess) => {
    if (!q) return true;
    const owner = getHostSourceForSession(api.host, sess, sess.id);
    return `${sess.target.label} ${sess.target.appName ?? ""} ${owner?.name ?? ""}`.toLowerCase().includes(q);
  });

  const filteredHosts = hosts.filter((h) => {
    if (!q) return true;
    const snap = hostSnapshots[h.source.key];
    const targetNames = snap?.targets.map((x) => `${x.label} ${x.appName ?? ""}`).join(" ") ?? "";
    return `${h.source.name ?? ""} ${h.source.key} ${targetNames}`.toLowerCase().includes(q);
  });

  const sessionMenu = (sessionId: string): MenuItem[] => {
    const sess = activeSessions.find((s) => s.id === sessionId);
    const ownerAgent = resolveOwnerAgent(sess?.agentId);
    return [
      {
        label: t("computer.dest.openInWorkbench"),
        icon: "splitR",
        run: () => {
          closeSheet();
          api.openTab(computerKey(sessionId), { dest: "workbench", beside: true });
        },
      },
      ...(ownerAgent
        ? [
            {
              label: t("sessions.openOwnerAgent", { title: ownerAgent.title }),
              icon: "agent" as const,
              run: () => {
                closeSheet();
                api.openTab(agentKey(ownerAgent.id), { dest: "workbench", beside: true });
              },
            },
          ]
        : []),
      { sep: true },
      ...entityCopyItems(api, { kind: "computer", sessionId }),
      { sep: true },
      {
        label: t("computer.dest.closeSession"),
        icon: "stop",
        danger: true,
        run: () => {
          const owner = getHostSourceForSession(api.host, sess, sessionId);
          evictSession(sessionId);
          void getComputerClientForHost(api.host, owner?.key)
            .closeSession(sessionId)
            .catch(() => {});
        },
      },
    ];
  };

  return (
    <>
      <StaticRow
        icon="deck"
        title={t("computer.dest.devices")}
        meta={String(hosts.length)}
        metaMuted={hosts.length === 0}
        current={route.view === "deck"}
        onOpen={() => {
          api.ui.getState().set((s) => ({
            computerPrefs: { ...s.computerPrefs, immersive: false },
            mobileView: "hub",
          }));
          showDeck();
          closeSheet();
        }}
      />

      <Section title={t("computer.dest.liveSessions")} n={filteredSessions.length}>
        {filteredSessions.length === 0 ? (
          <SidebarEmptyCard
            art="workspace"
            compact
            title={t("computer.dest.noSessions")}
            hint={t("computer.dest.noSessionsHint")}
          />
        ) : (
          filteredSessions.map((sess) => {
            const owner = getHostSourceForSession(api.host, sess, sess.id);
            const ownerAgent = resolveOwnerAgent(sess.agentId);
            const active = route.view === "session" && route.sessionId === sess.id;
            const tone =
              sess.state === "handoff_waiting"
                ? "att"
                : sess.state === "agent_acting"
                  ? "run"
                  : sess.state === "human_control"
                    ? "accent"
                    : "muted";
            return (
              <TreeRow
                key={sess.id}
                d={0}
                leaf
                {...sessionLabel(
                  sess.target.label,
                  ownerAgent?.title,
                  t(`computer.state.${sess.state}`),
                  owner?.local ? null : owner?.name,
                )}
                current={active}
                id={<span className={`comp-status-dot is-${tone}`} aria-hidden="true" />}
                hov={
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("computer.dest.closeSession")}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      e.stopPropagation();
                      api.overlays.menu(e.currentTarget, sessionMenu(sess.id));
                    }}
                  >
                    <Icon name="more" cls="xs" />
                  </button>
                }
                onContextMenu={(e) => {
                  e.preventDefault();
                  api.overlays.menu(e.currentTarget, sessionMenu(sess.id), {
                    point: { x: e.clientX, y: e.clientY },
                  });
                }}
                onOpen={() => {
                  enterSession(sess.id);
                  closeSheet();
                }}
              />
            );
          })
        )}
      </Section>

      {filteredBrowsers.length > 0 ? (
        <Section title={t("computer.dest.liveBrowsers")} n={filteredBrowsers.length}>
          {filteredBrowsers.map((bs) => {
            const ownerAgent = resolveOwnerAgent(bs.agentId);
            const bsTitle = bs.customTitle || bs.title || (bs.url ? displayHost(bs.url) : bs.id);
            return (
              <TreeRow
                key={bs.id}
                d={0}
                leaf
                {...sessionLabel(
                  bsTitle,
                  ownerAgent?.title,
                  t(bs.backend === "headless_cdp" ? "browser.backend.headless" : "browser.backend.desktop"),
                )}
                id={
                  <span
                    className={`comp-status-dot is-${bs.state === "handoff_waiting" ? "att" : "accent"}`}
                    aria-hidden="true"
                  />
                }
                onOpen={() => {
                  api.openTab(browserKey(bs.id), { dest: "workbench" });
                  closeSheet();
                }}
              />
            );
          })}
        </Section>
      ) : null}

      <Section title={t("computer.dest.myDevices")} n={filteredHosts.length}>
        {filteredHosts.map((entry) => {
          const { source, canControl } = entry;
          const isOnline = source.enabled && source.connection === "live";
          const snap = hostSnapshots[source.key];
          const displays = (snap?.targets ?? []).filter((x) => x.kind === "display");
          const isOpen = expandedHosts[source.key] ?? !source.local;
          const rtt = isOnline ? formatRttMs(source.rttMs) : null;

          return (
            <div key={source.key} className="comp-sb-host">
              <TreeRow
                d={0}
                open={isOpen}
                title={source.name || source.key}
                id={<Icon name={source.local ? "home" : "server"} cls="xs" />}
                meta={rtt ?? (isOnline ? t("computer.route.local") : t(`conn.${source.connection}`))}
                onToggle={() => setExpandedHosts((prev) => ({ ...prev, [source.key]: !isOpen }))}
                onOpen={() => {
                  if (isOnline) {
                    void enterHostDesktop(entry);
                    closeSheet();
                  } else {
                    setExpandedHosts((prev) => ({ ...prev, [source.key]: !isOpen }));
                  }
                }}
              />
              <SidebarCollapse open={isOpen && isOnline}>
                <div className="comp-sb-targets">
                  {displays.map((d) => (
                    <TreeRow
                      key={d.id}
                      d={1}
                      leaf
                      title={d.label}
                      id={<Icon name="monitor" cls="xs" />}
                      meta={`${Math.round(d.bounds.width)}×${Math.round(d.bounds.height)}`}
                      onOpen={() => {
                        if (!canControl && !entry.sessions.some((s) => s.targetId === d.id)) {
                          api.overlays.toast(t("computer.dest.viewOnlyHint"));
                          return;
                        }
                        void openTargetOnHost(source.key, d.id);
                        closeSheet();
                      }}
                    />
                  ))}
                </div>
              </SidebarCollapse>
            </div>
          );
        })}
      </Section>
    </>
  );
}
