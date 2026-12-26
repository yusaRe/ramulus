import { HostRequestError } from "@ramulus/client";
import type { ManagementRecord, ManagementTask } from "@ramulus/core";
import { useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import "./management.css";

export function message(error: unknown, t: T) {
  if (error instanceof HostRequestError) {
    switch (error.code) {
      case "management_mismatch":
      case "management_verification":
        return t("management.verification");
      case "management_enroll":
        return t("management.enrollFirst");
      case "management_expired":
        return t("management.expired");
      case "management_forbidden":
        return t("management.denied");
      case "management_origin":
        return t("management.unsupported");
      case "management_limited":
        return t("management.limitedRate");
      case "preview_changed":
        return t("management.changed");
      case "management_unknown":
        return t("management.unknown");
    }
    if ([401, 403, 410].includes(error.status)) return t("management.denied");
    if (error.status === 404) return t("management.legacy");
    return t("management.failed");
  }
  return error instanceof DOMException ? t("management.verification") : t("management.offline");
}

export function useNow(enabled: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}
export function TimeLeft({ until }: { until: number }) {
  const t = useT();
  const now = useNow(true);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return (
    <span className="wiz-badge">
      {seconds
        ? t("management.timer", { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` })
        : t("management.expired")}
    </span>
  );
}

export function Activity({ log }: { log: ManagementRecord[] | undefined }) {
  const t = useT();
  const locale = useLocale();
  if (!log?.length) return null;
  const result = (record: ManagementRecord) => {
    switch (record.result) {
      case "denied":
        return t("management.rejected");
      case "pending":
      case "unknown":
        return t("management.unknown");
      case "expired":
        return t("management.expired");
      default:
        return t(`management.${record.result}`);
    }
  };
  const label = (kind: string) => {
    if (kind === "trust") return t("management.title");
    if (kind === "register") return t("management.register");
    return t(`management.${kind as ManagementTask["kind"]}`);
  };
  return (
    <div className="device-stack">
      <strong>{t("management.records")}</strong>
      {log.slice(0, 8).map((r) => (
        <div key={[r.id, r.time, r.index, r.result].join("/")} className="device-row">
          <div>
            <span>
              {label(r.action)} · {result(r)}
            </span>
            <div className="dim">
              {new Date(r.time).toLocaleString(locale)} · {r.id.slice(0, 8)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
