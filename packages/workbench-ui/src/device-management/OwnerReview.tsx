import type { DeviceGrant, ManagementDomain, ManagementResult, ManagementReview } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { WizardSection, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { Activity, message, TimeLeft } from "./shared.tsx";

export function OwnerReview({
  grant,
  domains,
  change,
  eligible,
  busy,
}: {
  grant: DeviceGrant;
  domains: ManagementDomain[];
  change: (domains: ManagementDomain[]) => void;
  eligible: boolean;
  busy: boolean;
}) {
  const t = useT();
  const review = useShell().host.client.deviceAccess?.reviewManagement;
  const [result, setResult] = useState<ManagementResult>();
  const [code, setCode] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const read = useCallback(
    async (input: ManagementReview, signal?: AbortSignal) => {
      if (!review) return;
      setWorking(true);
      try {
        const next = await review(grant.id, input, signal);
        if (!signal?.aborted) {
          setResult(next);
          setError("");
          if (input.kind !== "status") setCode("");
        }
      } catch (e) {
        if (!signal?.aborted) setError(message(e, t));
      } finally {
        if (!signal?.aborted) setWorking(false);
      }
    },
    [grant.id, review, t],
  );
  useEffect(() => {
    if (grant.management === undefined) return;
    const controller = new AbortController();
    void read({ kind: "status" }, controller.signal);
    return () => controller.abort();
  }, [read, grant.management]);
  if (grant.management === undefined) return null;
  const pending = result?.pending;
  const locked = busy || working;
  return (
    <WizardSection title={t("management.title")}>
      <div className="device-stack">
        <p>{t("management.reviewDevice", { id: grant.id })}</p>
        <p className="dim">{t(eligible ? "management.hint" : "management.limited")}</p>
        {eligible ? (
          <WizardToggleList>
            {(["inventory", "defaults", "install", "instructions", "history"] as const).map((domain) => (
              <WizardToggleRow
                key={domain}
                title={t(`management.${domain}`)}
                checked={domains.includes(domain)}
                disabled={locked}
                onChange={(value) => change(value ? [...domains, domain] : domains.filter((d) => d !== domain))}
              />
            ))}
          </WizardToggleList>
        ) : null}
        {grant.management ? (
          <div className="device-row">
            <span className="device-value">
              {result?.origin ? t("management.registered", { origin: result.origin }) : t("management.noPending")}
            </span>
            <button type="button" className="btn sm" disabled={locked} onClick={() => void read({ kind: "status" })}>
              {t("management.refresh")}
            </button>
            {result?.origin ? (
              <button type="button" className="btn sm" disabled={locked} onClick={() => void read({ kind: "forget" })}>
                {t("management.forget")}
              </button>
            ) : null}
            {result?.expiresAt ? (
              <>
                <TimeLeft until={result.expiresAt} />
                <button type="button" className="btn sm" disabled={locked} onClick={() => void read({ kind: "end" })}>
                  {t("management.end")}
                </button>
              </>
            ) : null}
          </div>
        ) : null}
        {pending ? (
          <div className="device-stack" key={pending.id}>
            <strong>{pending.origin}</strong>
            <label>
              {t("management.enter")}
              <input
                className="input"
                autoComplete="off"
                inputMode="numeric"
                maxLength={8}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.preventDefault();
                }}
              />
            </label>
            <div className="device-row">
              <button
                type="button"
                className="btn"
                disabled={locked}
                onClick={() => void read({ kind: "deny", id: pending.id, mute: true })}
              >
                {t("management.mute")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={locked}
                onClick={() => void read({ kind: "deny", id: pending.id, mute: false })}
              >
                {t("management.deny")}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={locked || code.length !== 8}
                onClick={() => void read({ kind: "approve", id: pending.id, code })}
              >
                {t("management.approve")}
              </button>
            </div>
          </div>
        ) : null}
        {error ? <span role="alert">{error}</span> : null}
        <Activity log={result?.log} />
        <p className="dim">{t("management.loss")}</p>
      </div>
    </WizardSection>
  );
}
