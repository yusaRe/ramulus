import type { CloudClient } from "@ramulus/client";
import type { CloudBillingPlansCatalog, CloudBillingStatus, CloudPlan } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";

export interface BillingPlanPanelProps {
  cloud: CloudClient;
  ensureAccessToken: () => Promise<string | null>;
  initialPlan: CloudPlan;
}

function meterColor(ratio: number): string {
  if (ratio >= 0.95) return "var(--status-error)";
  if (ratio >= 0.8) return "var(--status-attention)";
  return "var(--brand-accent)";
}

export function BillingPlanPanel({ cloud, ensureAccessToken, initialPlan }: BillingPlanPanelProps) {
  const locale = useLocale();
  const t = useT();
  const [market, setMarket] = useState<"cn" | "global" | null>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<CloudBillingStatus | null>(null);
  const [catalog, setCatalog] = useState<CloudBillingPlansCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);

  const loadBilling = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const [plansRes, statusRes] = await Promise.allSettled([
        cloud.getBillingPlans(),
        ensureAccessToken().then((token) => (token ? cloud.getBillingStatus(token) : null)),
      ]);
      if (plansRes.status === "fulfilled") setCatalog(plansRes.value);
      if (statusRes.status === "fulfilled") setStatus(statusRes.value);
      if (plansRes.status === "rejected") throw plansRes.reason;
      if (statusRes.status === "rejected") throw statusRes.reason;
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [cloud, ensureAccessToken]);

  useEffect(() => {
    if (open && !status && !catalog && !error) {
      void loadBilling();
    }
  }, [open, status, catalog, error, loadBilling]);

  const currentPlan = status?.subscription.plan ?? initialPlan;
  const subStatus = status?.subscription.status ?? (currentPlan === "free" ? "free" : "active");
  const ent = status?.entitlements;
  const usage = status?.usage;
  const meters =
    ent && usage
      ? [
          {
            id: "hosts",
            label: t("cloudBilling.quotaHosts"),
            current: usage.boundHosts,
            limit: ent.maxOnlineHosts,
          },
          {
            id: "sync",
            label: t("cloudBilling.quotaSync"),
            current: usage.syncRecords,
            limit: ent.maxSyncRecords ?? 150,
          },
          {
            id: "shares",
            label: t("cloudBilling.quotaShares"),
            current: usage.activeShares,
            limit: ent.maxActiveShares ?? 10,
          },
        ]
      : [];

  const tiers = catalog?.provisional ? catalog.plans : [];
  const hasMainland = Boolean(
    catalog?.mainland && tiers.length && tiers.every((tier) => tier.monthlyPriceCny !== undefined),
  );
  const cn = hasMainland && (market ?? (locale === "zh-CN" ? "cn" : "global")) === "cn";
  const displayPlans = tiers.map((tier) => ({
    ...tier,
    price: cn ? (tier.monthlyPriceCny ?? null) : tier.monthlyPriceUsd,
  }));
  const cnDescriptions = { plus: "cloudBilling.cnPlus", pro: "cloudBilling.cnPro", max: "cloudBilling.cnMax" } as const;

  return (
    <Disclosure
      summary={`${t("cloudBilling.title")} · ${t(`cloudBilling.plan.${currentPlan}`)}`}
      open={open}
      onToggle={setOpen}
    >
      <div className="rm-bill-stack">
        {error ? (
          <div className="rm-acct-alert" role="alert">
            {error}
          </div>
        ) : null}

        <div className="rm-bill-head">
          <div className="rm-bill-head-meta">
            <span className={`rm-acct-badge ${currentPlan !== "free" ? "is-live" : ""}`}>
              {t(`cloudBilling.plan.${currentPlan}`)}
            </span>
            <span className="rm-acct-sub">
              {subStatus === "past_due"
                ? t("cloudBilling.statusPastDue")
                : subStatus === "trialing"
                  ? t("cloudBilling.statusTrialing")
                  : status?.subscription.cancelAtPeriodEnd && status.subscription.currentPeriodEnd
                    ? t("cloudBilling.statusCancelsOn", {
                        date: new Date(status.subscription.currentPeriodEnd).toLocaleDateString(),
                      })
                    : currentPlan !== "free"
                      ? t("cloudBilling.statusReady")
                      : t("cloudBilling.comingSoonBadge")}
            </span>
          </div>
          <div className="rm-acct-acts">
            <button
              type="button"
              className="btn xs ghost"
              disabled={loading}
              onClick={() => void loadBilling()}
              aria-label={t("cloudBilling.refresh")}
            >
              <Icon name="reload" cls="xs" />
            </button>
          </div>
        </div>

        {meters.length > 0 ? (
          <div className="rm-bill-meters">
            {meters.map((m) => {
              const ratio = m.limit > 0 ? Math.min(1, m.current / m.limit) : 0;
              return (
                <div key={m.id} className="rm-bill-meter">
                  <div className="rm-bill-meter-row">
                    <span className="rm-bill-meter-lbl">{m.label}</span>
                    <strong className="num">
                      {m.current} / {m.limit}
                    </strong>
                  </div>
                  <div className="rm-bill-meter-track">
                    <div
                      className="rm-bill-meter-fill"
                      style={{
                        width: `${Math.max(4, Math.round(ratio * 100))}%`,
                        background: meterColor(ratio),
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        {hasMainland && (
          <div className="rm-acct-acts">
            {(["cn", "global"] as const).map((region) => (
              <button
                key={region}
                type="button"
                className={cn === (region === "cn") ? "btn xs" : "btn xs ghost"}
                aria-pressed={cn === (region === "cn")}
                onClick={() => setMarket(region)}
              >
                {t(region === "cn" ? "cloudBilling.cn" : "cloudBilling.global")}
              </button>
            ))}
          </div>
        )}
        <p className="rm-acct-sub">{t(cn ? "cloudBilling.cnPreview" : "cloudBilling.preview")}</p>
        {loading && <SurfacePending variant="inline" labelKey="cloudBilling.loading" />}
        {displayPlans.map((tier) => (
          <section key={tier.plan} className="rm-bill-tier">
            <div className="rm-bill-tier-head">
              <strong>{t(`cloudBilling.plan.${tier.plan}`)}</strong>
              <span className="num">
                {tier.price === null
                  ? t("cloudBilling.custom")
                  : new Intl.NumberFormat(locale, {
                      style: "currency",
                      currency: cn ? "CNY" : "USD",
                      maximumFractionDigits: 0,
                    }).format(tier.price)}
                {tier.price ? ` ${t(tier.plan === "team" ? "cloudBilling.seat" : "cloudBilling.perMonth")}` : null}
              </span>
            </div>
            <p className="rm-acct-sub">
              {cn && (tier.plan === "plus" || tier.plan === "pro" || tier.plan === "max")
                ? t(cnDescriptions[tier.plan])
                : t(`cloudBilling.${tier.plan}Use`)}
            </p>
            {tier.plan === "team" && (
              <p className="rm-acct-sub">{t(cn ? "cloudBilling.cnMinimum" : "cloudBilling.minimum")}</p>
            )}
            {tier.plan === currentPlan && (!hasMainland || currentPlan === "free") ? (
              <span className="rm-acct-badge is-live">{t("cloudBilling.currentPlan")}</span>
            ) : (
              tier.plan !== "free" && <span className="rm-acct-badge">{t("cloudBilling.nextReleaseBadge")}</span>
            )}
          </section>
        ))}
      </div>
    </Disclosure>
  );
}
