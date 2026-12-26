import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { BrowserActivity, BrowserActivityAction, BrowserDownload } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { SurfacePending } from "../../ui/SurfacePending.tsx";

type Section = "downloads" | "permissions";

export function openBrowserActivity(api: ShellApi, profileId: string, section: Section) {
  const t = api.t;
  const name =
    profileId === "default"
      ? t("browser.profileDefault")
      : (api.ui.getState().browserData.profiles.find((p) => p.id === profileId)?.name ?? profileId);
  api.overlays.dialog(() => <ActivityDialog api={api} profileId={profileId} section={section} />, {
    title: [t(section === "downloads" ? "browser.downloads" : "browser.sitePermissions"), name].join(" · "),
    cls: "wbb-dlg-wide",
  });
}

function ActivityDialog({ api, profileId, section }: { api: ShellApi; profileId: string; section: Section }) {
  const t = useT();
  const adapter = api.platform.browser;
  const [data, setData] = useState<BrowserActivity>();
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const refresh = useCallback(
    async (action?: BrowserActivityAction) => {
      const request = ++sequence.current;
      try {
        const next = await adapter?.browserActivity?.(profileId, action);
        if (request === sequence.current) {
          setData(next);
          setError("");
        }
      } catch (err) {
        setError(formatUserError(err, t));
      }
    },
    [adapter, profileId, t],
  );
  useEffect(() => {
    const unsub = adapter?.onBrowserActivity?.((id) => {
      if (id === profileId) void refresh();
    });
    void refresh();
    return () => {
      sequence.current++;
      unsub?.();
    };
  }, [adapter, profileId, refresh]);
  const rows = section === "downloads" ? data?.downloads : data?.permissions;
  return (
    <div className="wbb-history-dlg">
      {error ? (
        <div className="wbb-activity-row" role="alert">
          <span className="err grow">{error}</span>
          <button type="button" className="btn sm" onClick={() => void refresh()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      {!rows && !error ? <SurfacePending variant="lines" labelKey="common.loading" /> : null}
      {rows?.length === 0 ? (
        <p className="wbb-dlg-empty">{t(section === "downloads" ? "browser.noDownloads" : "browser.noGrants")}</p>
      ) : null}
      {data && rows?.length ? (
        <div className="wbb-history-list">
          {section === "downloads"
            ? data.downloads.map((row) => <DownloadRow key={row.id} row={row} act={refresh} />)
            : data.permissions.map((row) => (
                <div key={row.origin + row.key} className="wbb-activity-row">
                  <Icon name="shield" cls="sm" />
                  <div className="grow ell">
                    <b className="ell" title={row.origin}>
                      {row.origin}
                    </b>
                    <small>
                      {t(row.key)} · {t(row.allowed ? "browser.always" : "browser.block")}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void refresh({ type: "resetPermission", origin: row.origin, key: row.key })}
                  >
                    {t("browser.askAgain")}
                  </button>
                </div>
              ))}
        </div>
      ) : null}
      {section === "downloads" && data?.downloads.some((d) => d.state !== "paused" && d.state !== "downloading") ? (
        <div className="wbb-dlg-actions">
          <button type="button" className="btn sm ghost" onClick={() => void refresh({ type: "clearDownloads" })}>
            {t("browser.clearDownloads")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const statusKeys = {
  paused: "browser.paused",
  downloading: "browser.downloading",
  failed: "state.failed",
  completed: "plans.status.completed",
  cancelled: "plans.status.cancelled",
} as const;
function DownloadRow({ row, act }: { row: BrowserDownload; act: (action: BrowserActivityAction) => void }) {
  const t = useT();
  const locale = useLocale();
  const size = (bytes: number) => {
    const scale = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
    return (bytes / 1024 ** scale).toLocaleString(locale, {
      maximumFractionDigits: 1,
      style: "unit",
      unit: ["byte", "kilobyte", "megabyte"][scale],
      unitDisplay: "short",
    });
  };
  const active = row.state === "downloading" || row.state === "paused";
  const button = (type: "pause" | "resume" | "retry" | "cancel" | "reveal", label: string) => (
    <button type="button" className="btn sm" onClick={() => act({ type, id: row.id })}>
      {label}
    </button>
  );
  return (
    <div className="wbb-activity-row">
      <Icon name="download" cls="sm" />
      <div className="grow ell">
        <b className="ell" title={row.name}>
          {row.name}
        </b>
        <small>
          {t(statusKeys[row.state])} · {size(row.received)}
          {row.total > 0 && active ? ` / ${size(row.total)}` : ""}
        </small>
        {active ? (
          <progress aria-label={row.name} max={row.total || 1} value={row.total ? row.received : undefined} />
        ) : null}
      </div>
      <div className="wbb-activity-actions">
        {row.state === "downloading" ? button("pause", t("goal.pause")) : null}
        {row.state === "paused" && row.resumable ? button("resume", t("goal.resume")) : null}
        {active ? button("cancel", t("common.cancel")) : null}
        {row.retryable ? button("retry", t("common.retry")) : null}
        {row.state === "completed" ? button("reveal", t("ws.reveal")) : null}
      </div>
    </div>
  );
}
