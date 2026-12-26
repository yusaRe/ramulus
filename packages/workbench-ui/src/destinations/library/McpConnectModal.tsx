import type { McpRouterConnectInfo } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { EXECUTOR_NAMES } from "./shared.tsx";

/**
 * Dual-tab "Connect to MCP Router" sheet:
 * - Tab 1: Local Agents (auto-synced native config status & paths)
 * - Tab 2: Other Editors (Grok Build, VS Code, Windsurf, Generic Streamable HTTP JSON & deeplinks)
 */
export function McpConnectModal({ close }: { close: () => void }) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const [tab, setTab] = useState<"agents" | "editors">("agents");
  const [info, setInfo] = useState<McpRouterConnectInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!host.client.libraryMcpRouterConnect) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    host.client
      .libraryMcpRouterConnect()
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [host]);

  const copy = (text: string) => {
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
    });
  };

  const openNativeSync = () => {
    close();
    void import("./NativeSyncModal.tsx").then(({ NativeSyncModal }) => {
      overlays.dialog((closeSync) => <NativeSyncModal initialTab="sync" close={closeSync} />, {
        title: t("library.nativeSync.title"),
        cls: "wide library-editor-dialog",
      });
    });
  };

  const visibleAgents = info ? info.agents.filter((a) => a.installed || a.state === "connected") : [];

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "agents"}
          className={`lib-tab-btn${tab === "agents" ? " is-active" : ""}`}
          onClick={() => setTab("agents")}
        >
          <Icon name="agent" cls="xs" />
          <span>{t("library.mcp.connectTabAgents")}</span>
          {info ? <span className="lib-count-badge num">{info.agents.filter((a) => a.installed).length}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "editors"}
          className={`lib-tab-btn${tab === "editors" ? " is-active" : ""}`}
          onClick={() => setTab("editors")}
        >
          <Icon name="code" cls="xs" />
          <span>{t("library.mcp.connectTabEditors")}</span>
        </button>
      </div>

      <div className="lib-modal-scroll">
        {loading ? <SurfacePending variant="pane" labelKey="library.loading" /> : null}
        {error ? <div className="notice err">{error}</div> : null}

        {info ? (
          <>
            <div className="lib-endpoint-row">
              <span className="dim">{t("library.mcp.routerEndpoint")}:</span>
              <code className="mono ell">{info.sharedEndpointUrl}</code>
              <button
                type="button"
                className="btn xs ghost"
                aria-label={t("common.copy")}
                onClick={() => copy(info.sharedEndpointUrl)}
              >
                <Icon name="copy" cls="xs" />
              </button>
            </div>

            <div key={tab} className="lib-tab-panel">
              {tab === "agents" ? (
                visibleAgents.length > 0 ? (
                  <ul className="library-rows">
                    {visibleAgents.map((agent) => {
                      const cls =
                        agent.state === "connected" ? "is-run" : agent.state === "unsupported" ? "is-muted" : "is-warn";
                      const label =
                        agent.state === "connected"
                          ? t("library.mcp.connectConnected")
                          : agent.state === "unsupported"
                            ? t("library.mcp.connectUnsupported")
                            : t("library.mcp.connectPending");
                      return (
                        <li key={agent.executor} className="lib-flat-row">
                          <span className="library-tile">
                            <ExecLogo executor={agent.executor} />
                          </span>
                          <div className="library-entry-copy lib-row-copy">
                            <strong>
                              <span>{EXECUTOR_NAMES[agent.executor] ?? agent.executor}</span>
                              <span className={`orch-pill lib-inline-pill ${cls}`}>{label}</span>
                            </strong>
                            <small className="mono">{agent.path ?? agent.detail}</small>
                          </div>
                          {agent.state === "not_configured" ? (
                            <button type="button" className="btn xs" onClick={openNativeSync}>
                              <Icon name="sliders" cls="xs" />
                              <span>{t("library.nativeSync.title")}</span>
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <EmptyState
                    scene="library"
                    surface="section"
                    title={t("library.mcp.connectEmptyTitle")}
                    body={t("library.mcp.connectEmptyBody")}
                    actions={
                      <button type="button" className="btn sm" onClick={() => setTab("editors")}>
                        <Icon name="code" cls="xs" />
                        <span>{t("library.mcp.connectTabEditors")}</span>
                      </button>
                    }
                  />
                )
              ) : (
                <div className="lib-sync-stack">
                  {info.externalClients.map((client) => {
                    const deeplinkUrl = client.deeplinkUrl;
                    return (
                      <div key={client.id} className="lib-template-card">
                        <div className="lib-template-head">
                          <div className="lib-inline-title">
                            <strong>{client.label}</strong>
                            <code className="mono dim">{client.configPath}</code>
                          </div>
                          <div className="acts">
                            {deeplinkUrl ? (
                              <button
                                type="button"
                                className="btn xs primary"
                                onClick={() => openExternalUrl(deeplinkUrl, api.platform)}
                              >
                                <Icon name="externalLink" cls="xs" />
                                <span>{t("library.mcp.connectDeeplink", { editor: client.label })}</span>
                              </button>
                            ) : null}
                            <button type="button" className="btn xs" onClick={() => copy(client.snippet)}>
                              <Icon name="copy" cls="xs" />
                              <span>{t("common.copy")}</span>
                            </button>
                          </div>
                        </div>
                        <pre className="lib-code-preview">{client.snippet}</pre>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn primary" onClick={close}>
          {t("wizard.done")}
        </button>
      </div>
    </div>
  );
}
