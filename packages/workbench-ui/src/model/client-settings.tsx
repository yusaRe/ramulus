import { createCloudClient, newCommandId } from "@ramulus/client";
import type { ClientSettingOperation, SettingsMessage, SettingsReply } from "@ramulus/core";
import { openExternalUrl } from "../platform-io.ts";
import { groupTitles, previewPreferences } from "../settings/preference-import.ts";
import type { ShellApi } from "../shell/api.ts";
import { browserPushRegistration, supportsBrowserPush } from "./browser-push.ts";
import { reviewCloudSettings } from "./cloud-settings.ts";
import {
  ensureFreshCloudSession,
  getCloudAccountSnapshot,
  isCloudE2eePreferencesActive,
  oauthRedirectUriForPlatform,
} from "./use-cloud-account.ts";
import { isNightlyDistribution } from "./use-cloud-e2ee-sync.ts";
import { applyPortablePrefs, resolvePreferencesSyncTarget } from "./use-prefs-sync.ts";

type Row = NonNullable<SettingsReply["resources"]>[number];
export type Review = {
  rows: Row[];
  title: string;
  detail?: string;
  owner?: string;
  sharing?: boolean;
  revision?: string;
  unchanged?: boolean;
  danger?: boolean;
  apply?: (stillAuthorized: () => Promise<boolean>) => Promise<SettingsReply>;
};
const unavailable: SettingsReply = { result: "unsupported" };
const conflict: SettingsReply = { result: "command_conflict" };
const saved: SettingsReply = { result: "applied", persistence: "saved" };

/** Keep service identifiers, tokens, redirect URLs and subscription endpoints in this window.
 * The CLI sees short-lived references and a limited projection of each object. */
export function createClientSettingsHandler(api: ShellApi) {
  const refs = new Map<string, string>();
  function currentOwner() {
    const { session, hostStatus } = getCloudAccountSnapshot();
    return session ? JSON.stringify([hostStatus?.controlPlaneUrl, session.user.id, session.sessionId]) : null;
  }
  function ref(owner: string, kind: string, id: string) {
    const key = JSON.stringify([owner, kind, id]);
    let token = refs.get(key);
    if (!token) {
      token = newCommandId();
      refs.set(key, token);
      if (refs.size > 1024) refs.delete(refs.keys().next().value ?? "");
    }
    return token;
  }
  const t = api.t;
  const display = (s: string) => s.replace(/[\r\n]/g, " ").slice(0, 128);
  const format = (enabled: boolean) => t(enabled ? "effort.on" : "effort.off");
  const nights = isNightlyDistribution(api.platform);
  async function prepare(op: ClientSettingOperation, signal: AbortSignal): Promise<Review | SettingsReply> {
    if (op.kind === "updates") {
      const updater = api.platform.desktop?.updater;
      if (!updater) return unavailable;
      const info = await updater.status();
      const title = t("set.desktop.updates");
      const rows: Row[] = [
        { id: "version", label: title, value: info.currentVersion },
        { id: "channel", label: t("set.desktop.updateChannel"), value: info.channel },
        { id: "state", label: title, value: info.state },
      ];
      if (info.availableVersion) rows.push({ id: "available", label: title, value: info.availableVersion });
      if (op.action === "status") return { rows, title };
      if (
        info.state === "unsupported" ||
        (op.action === "download" && (!updater.download || info.state !== "available" || !info.availableVersion)) ||
        (op.action === "install" && info.state !== "downloaded")
      )
        return unavailable;
      const action = t(
        op.action === "check"
          ? "updater.check"
          : op.action === "download"
            ? "updater.downloadHint"
            : "updater.restartToUpdate",
      );
      return {
        rows,
        title,
        detail: [action, info.channel, info.availableVersion ?? info.currentVersion].join(" · "),
        revision: info.availableBuildSha ?? "",
        danger: op.action === "install",
        apply: async () => {
          if (op.action === "install")
            return (await updater.install())
              ? { result: "applied", persistence: "handoff", followUp: "updates" }
              : { result: "cancelled" };
          const result =
            op.action === "check"
              ? await updater.check()
              : info.availableVersion && (await updater.download?.(info.channel, info.availableVersion));
          if (!result || result.state === "error") return { result: "outcome_unknown" };
          return {
            result: "applied",
            resources: [
              { id: "state", label: title, value: result.state },
              { id: "version", label: title, value: result.availableVersion ?? result.currentVersion },
            ],
            followUp: "updates",
          };
        },
      };
    }
    if (op.kind === "permission") {
      const system = api.platform.systemPermissions;
      if (!system) return unavailable;
      const inspect = async () => (await system.inspect()).permissions.find((p) => p.id === op.id);
      const permission = await inspect();
      if (!permission || !(op.action === "open" ? permission.canOpenSettings : permission.canRequest))
        return unavailable;
      const title = t(`sysPerm.item.${op.id}`);
      return {
        title,
        detail: t(op.action === "open" ? "sysPerm.act.openSystemSettings" : "sysPerm.act.requestAccess"),
        rows: [{ id: op.id, label: title, value: permission.status }],
        apply: async () => {
          const triggered =
            op.action === "open" ? await system.openSettings(op.id) : (await system.request(op.id)).triggered;
          if (!triggered) return unavailable;
          const value = (await inspect())?.status ?? "unknown";
          return {
            result: "applied",
            persistence: "handoff",
            followUp: "permissions",
            resources: [{ id: op.id, label: title, value }],
          };
        },
      };
    }
    if (op.kind === "install-web") {
      const web = api.platform.webApp;
      if (!web) return unavailable;
      const state = web.getState();
      const title = t("webApp.install");
      if (state === "installed")
        return { result: "unchanged", resources: [{ id: "installation", label: title, value: state }] };
      if (state !== "ready") return { result: "unsupported", followUp: "general.installWebApp" };
      return {
        title,
        rows: [{ id: "installation", label: title, value: state }],
        apply: async () => {
          if (web.getState() !== "ready") return conflict;
          try {
            await web.prompt();
          } catch (error) {
            if (error instanceof DOMException && ["NotAllowedError", "InvalidStateError"].includes(error.name))
              return { result: "unsupported", followUp: "general.installWebApp" };
            return { result: "outcome_unknown", followUp: "client-status" };
          }
          return {
            result: "applied",
            persistence: "handoff",
            followUp: "client-status",
            resources: [{ id: "installation", label: title, value: web.getState() }],
          };
        },
      };
    }
    if (op.kind === "sync") {
      const p = api.ui.getState().prefs;
      const target = resolvePreferencesSyncTarget(api.host.getState(), op.hostId ?? p.syncHostId, nights);
      const { hostId } = target;
      if (op.hostId && hostId !== op.hostId) return unavailable;
      const title = t("set.sync.section");
      const rows: Row[] = [
        { id: hostId ?? "none", label: display(target.hostName ?? title), value: target.live ? "live" : "offline" },
        { id: "enabled", label: t("set.sync.enable"), value: String(p.syncEnabled) },
      ];
      if (op.enabled === undefined) return { title, rows };
      if (op.enabled === p.syncEnabled && (!op.enabled || p.syncHostId === hostId) && !p.prefsSyncNeedsReview)
        return { title, rows, unchanged: true };
      const read = api.host.client.getPreferences;
      if (
        op.enabled &&
        (!hostId ||
          !target.live ||
          !read ||
          !target.supportsContinuousSync ||
          (nights && !api.host.client.patchPreferences) ||
          isCloudE2eePreferencesActive(nights))
      )
        return unavailable;
      const remote = op.enabled && read && hostId ? await read(signal, { hostId }) : null;
      const incoming = remote ? applyPortablePrefs(p, remote, target.scope) : p;
      const groups = previewPreferences(api.ui, target.hostName ?? "Host", incoming, null).selected.map((k) =>
        t(groupTitles[k]),
      );
      rows.push({ id: "revision", label: title, value: String(remote?.revision ?? 0) });
      const detail = op.enabled
        ? t("set.sync.shareBothWays", { host: target.hostName ?? "Host" }) +
          (groups.length
            ? " " +
              t("set.sync.takeHost", {
                groups: new Intl.ListFormat(document.documentElement.lang || undefined).format(groups),
              })
            : "")
        : `${t("set.sync.enable")} · ${format(false)}`;
      return {
        title,
        detail,
        rows,
        sharing: !!op.enabled,
        apply: async () => {
          const stamp = Math.max(Date.now(), incoming.prefsUpdatedAt);
          const prefs = op.enabled
            ? {
                ...incoming,
                syncEnabled: true,
                syncHostId: hostId,
                prefsSyncHostId: hostId,
                prefsSyncRevision: remote?.revision ?? 0,
                prefsSyncAcknowledgedAt: stamp,
                prefsUpdatedAt: stamp,
                prefsSyncNeedsReview: false,
              }
            : { ...p, syncEnabled: false, prefsSyncAcknowledgedAt: 0, prefsSyncNeedsReview: false };
          api.ui.getState().set(() => ({ prefs }));
          if (!api.ui.flush?.()) {
            api.ui.getState().set(() => ({ prefs: p }));
            api.ui.flush?.();
            return { result: "temporary" };
          }
          return { ...saved, sync: op.enabled ? "pending" : "paused" };
        },
      };
    }
    const snapshot = getCloudAccountSnapshot();
    if (op.kind === "account-status" || op.kind === "sign-in") {
      const title = t("set.account");
      const rows: Row[] = [
        { id: "session", label: title, value: snapshot.session ? "signed_in" : "signed_out" },
        { id: "sync", label: t("set.sync.section"), value: snapshot.syncState },
      ];
      if (op.kind === "account-status" || snapshot.session) return { rows, title, unchanged: op.kind === "sign-in" };
      return {
        rows,
        title: t("cloudAccount.signInShort"),
        detail: title,
        revision: snapshot.hostStatus?.controlPlaneUrl ?? "",
        apply: async (stillAuthorized) => {
          const { openCloudSignInDialog } = await import("../settings/host/CloudSignInDialog.tsx");
          if (
            !(await stillAuthorized()) ||
            getCloudAccountSnapshot().session ||
            getCloudAccountSnapshot().hostStatus?.controlPlaneUrl !== snapshot.hostStatus?.controlPlaneUrl
          )
            return conflict;
          openCloudSignInDialog(api);
          return { result: "applied", persistence: "handoff", followUp: "account-status" };
        },
      };
    }
    if (!snapshot.session) return { result: "human_only", followUp: "account.ramulus" };
    const origin = snapshot.hostStatus?.controlPlaneUrl;
    const cloud = createCloudClient({
      ...(origin ? { controlPlaneUrl: origin } : {}),
      ...(nights ? { distribution: "nightly" as const } : {}),
    });
    const session = await ensureFreshCloudSession(cloud, signal);
    if (!session || session.user.id !== snapshot.session.user.id || session.sessionId !== snapshot.session.sessionId)
      return { result: "human_only", followUp: "account.ramulus" };
    const token = session.accessToken;
    const owner = JSON.stringify([origin, session.user.id, session.sessionId]);
    if (currentOwner() !== owner) return conflict;
    switch (op.kind) {
      case "cloud-sync":
      case "cloud-run":
      case "cloud-resolve":
        return reviewCloudSettings(api, op, owner, session.user.id, cloud, signal, (id) => ref(owner, "conflict", id));
      case "sessions":
      case "revoke-session": {
        const list = await cloud.listSessions(token, signal);
        const title = t("cloudAccount.sessionsTitle");
        const rows = list.map((s) => ({
          id: ref(owner, "session", s.id),
          label: display(s.deviceName || s.clientKind),
          value: s.isCurrent ? "current" : s.clientKind,
        }));
        if (op.kind === "sessions") return { title, rows, owner };
        const idx = rows.findIndex((s) => s.id === op.id),
          item = list[idx],
          row = rows[idx];
        if (!item || !row) return conflict;
        if (item.isCurrent) return { result: "human_only", followUp: "account.ramulus" };
        return {
          title: t("cloudAccount.sessionRevoke"),
          rows: [row],
          detail: display(item.deviceName),
          owner,
          danger: true,
          apply: async () => {
            await cloud.revokeSession(token, item.id, signal);
            return (await cloud.listSessions(token, signal)).some((s) => s.id === item.id)
              ? { result: "outcome_unknown" }
              : saved;
          },
        };
      }
      case "identities":
      case "link":
      case "unlink": {
        const data = await cloud.listIdentities(token, signal);
        const title = t("cloudAccount.linkedProvidersTitle");
        const rows = data.identities.map((i) => ({ id: i.provider, label: i.provider, value: "linked" }));
        if (op.kind === "identities") return { title, rows, owner };
        const linking = op.kind === "link";
        if (linking === rows.some((r) => r.id === op.provider)) return { title, rows, owner, unchanged: true };
        return {
          title: t(linking ? "cloudAccount.providerLink" : "cloudAccount.providerUnlink"),
          rows,
          detail: op.provider,
          owner,
          danger: !linking,
          apply: async (stillAuthorized) => {
            if (linking) {
              const { authorizeUrl } = await cloud.startOAuthLink(
                token,
                op.provider,
                oauthRedirectUriForPlatform(api.platform.kind, api.platform.distribution),
                signal,
              );
              if (!(await stillAuthorized())) return conflict;
              if (api.platform.kind === "web") window.location.assign(authorizeUrl);
              else openExternalUrl(authorizeUrl, api.platform);
              return { result: "applied", persistence: "handoff", followUp: "identities" };
            }
            await cloud.unlinkIdentity(token, op.provider, signal);
            return (await cloud.listIdentities(token, signal)).identities.some((i) => i.provider === op.provider)
              ? { result: "outcome_unknown" }
              : saved;
          },
        };
      }
      case "push-enable": {
        if (api.platform.kind === "mobile" || !supportsBrowserPush()) return unavailable;
        if (Notification.permission === "denied") return { result: "human_only", followUp: "notifications.cloudPush" };
        const key = await cloud.getPushVapidKey(signal);
        const publicKey = key.publicKey;
        if (!key.configured || !publicKey) return unavailable;
        const title = t("cloudAccount.pushEnableCta");
        const active = () => !signal.aborted && currentOwner() === owner;
        return {
          title,
          owner,
          revision: publicKey,
          detail: t("cloudAccount.pushBrowserSub"),
          rows: [{ id: "permission", label: t("sysPerm.item.notifications"), value: Notification.permission }],
          apply: async (stillAuthorized) => {
            const registration = await browserPushRegistration(publicKey, api.platform.kind, active);
            if (!active()) return conflict;
            if (!registration)
              return Notification.permission === "granted"
                ? unavailable
                : { result: "cancelled", followUp: "notifications.cloudPush" };
            if (!(await stillAuthorized())) return conflict;
            const created = await cloud.registerPushSubscription(token, registration, signal);
            if (!created.ok || !created.id || !active()) return { result: "outcome_unknown" };
            const list = await cloud.listPushSubscriptions(token, signal);
            if (!active() || !list.some((s) => s.id === created.id)) return { result: "outcome_unknown" };
            return {
              ...saved,
              followUp: "subscriptions",
              resources: [{ id: ref(owner, "push", created.id), label: title, value: "registered" }],
            };
          },
        };
      }
      case "subscriptions":
      case "push-test":
      case "unsubscribe": {
        const list = await cloud.listPushSubscriptions(token, signal);
        const title = t("cloudAccount.pushBrowserTitle");
        const rows = list.map((s) => ({
          id: ref(owner, "push", s.id),
          label: display(s.deviceLabel || s.platform),
          value: display(s.platform),
        }));
        if (op.kind === "subscriptions") return { title, rows, owner };
        if (op.kind === "push-test") {
          if (!rows.length) return { result: "unsupported", followUp: "subscriptions" };
          const testTitle = t("cloudAccount.pushTestCta");
          return {
            title: testTitle,
            rows,
            owner,
            detail: rows.map((r) => r.label).join(", "),
            apply: async () => {
              const out = await cloud.dispatchPushNotification(
                token,
                { kind: "test", title: t("cloudAccount.pushTestTitle"), body: t("cloudAccount.pushTestBody") },
                signal,
              );
              if (!out.ok || !Number.isSafeInteger(out.sentPush) || out.sentPush < 0)
                return { result: "outcome_unknown" };
              return {
                result: "applied",
                followUp: "subscriptions",
                resources: [{ id: "dispatched", label: testTitle, value: String(out.sentPush) }],
              };
            },
          };
        }
        const idx = rows.findIndex((s) => s.id === op.id),
          item = list[idx],
          row = rows[idx];
        if (!item || !row) return conflict;
        return {
          title: t("cloudAccount.pushRemoveSub"),
          rows: [row],
          detail: display(item.deviceLabel),
          owner,
          danger: true,
          apply: async () => {
            await cloud.deletePushSubscription(token, item.id, signal);
            return (await cloud.listPushSubscriptions(token, signal)).some((s) => s.id === item.id)
              ? { result: "outcome_unknown" }
              : saved;
          },
        };
      }
      case "shares":
      case "delete-share": {
        const list = await cloud.listEncryptedShares(token, signal);
        const title = t("cloudSync.sharesTitle");
        const rows = list.map((s) => ({ id: ref(owner, "share", s.id), label: s.kind, value: String(s.createdAt) }));
        if (op.kind === "shares") return { title, rows, owner };
        const idx = rows.findIndex((s) => s.id === op.id),
          item = list[idx],
          row = rows[idx];
        if (!item || !row) return conflict;
        return {
          title: t("cloudSync.shareRevoke"),
          rows: [row],
          detail:
            item.kind +
            " · " +
            new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(item.createdAt),
          owner,
          danger: true,
          apply: async () => {
            await cloud.deleteEncryptedShare(token, item.id, signal);
            return (await cloud.listEncryptedShares(token, signal)).some((s) => s.id === item.id)
              ? { result: "outcome_unknown" }
              : saved;
          },
        };
      }
      case "email": {
        const title = t("cloudAccount.pushSectionTitle");
        const prefs = await cloud.getAccountPreferences(token, signal);
        const rows = [
          {
            id: "security",
            label: t("cloudAccount.emailSecurityAlertsTitle"),
            value: String(prefs.emailSecurityAlerts),
          },
          {
            id: "digest",
            label: t("cloudAccount.emailTaskDigestTitle"),
            value: String(prefs.emailTaskDigest),
            available: session.user.plan !== "free",
          },
        ];
        if (op.digest !== undefined && session.user.plan === "free") return unavailable;
        if (op.security === undefined && op.digest === undefined) return { title, rows, owner };
        const after = {
          emailSecurityAlerts: op.security ?? prefs.emailSecurityAlerts,
          emailTaskDigest: op.digest ?? prefs.emailTaskDigest,
        };
        const edits = rows.flatMap((r, i) => {
          const next = i === 0 ? after.emailSecurityAlerts : after.emailTaskDigest;
          return String(next) === r.value ? [] : [{ ...r, value: `${format(r.value === "true")} → ${format(next)}` }];
        });
        if (!edits.length) return { title, rows, owner, unchanged: true };
        return {
          title,
          rows: edits,
          owner,
          detail: edits.map((e) => `${e.label} · ${e.value}`).join("\n"),
          apply: async () => {
            const actual = await cloud.updateAccountPreferences(
              token,
              {
                ...(op.security !== undefined ? { emailSecurityAlerts: op.security } : {}),
                ...(op.digest !== undefined ? { emailTaskDigest: op.digest } : {}),
              },
              signal,
            );
            return actual.emailTaskDigest === after.emailTaskDigest &&
              actual.emailSecurityAlerts === after.emailSecurityAlerts
              ? saved
              : { result: "outcome_unknown" };
          },
        };
      }
    }
  }
  // Bound by the operation enum. Reads of other resources must not invalidate an outstanding review.
  const previews = new Map<ClientSettingOperation["kind"], { stamp: string; version: string }>();
  return async (
    op: ClientSettingOperation,
    message: SettingsMessage,
    signal: AbortSignal,
    authorize: () => Promise<boolean>,
    base: () => string,
  ): Promise<SettingsReply> => {
    if (message.agent) return { result: "human_only" };
    const expired = () => signal.aborted || Date.now() >= message.expires;
    const prior = base();
    const review = await prepare(op, signal);
    if ("result" in review) return review;
    const signature = (review: Review) =>
      JSON.stringify([prior, op, review.owner, review.rows, review.detail, review.revision]);
    const key = signature(review);
    if (expired() || base() !== prior || (review.owner && currentOwner() !== review.owner)) return conflict;
    const previous = previews.get(op.kind);
    const version = previous?.stamp === key ? previous.version : newCommandId();
    if (message.query.version && message.query.version !== version) return conflict;
    previews.set(op.kind, { stamp: key, version });
    const resources = review.rows;
    if (resources.length > 256) return unavailable;
    if (!review.apply) return { result: review.unchanged ? "unchanged" : "read", version, resources };
    if (!message.commandId)
      return {
        result: "preview",
        version,
        resources,
        ...(review.sharing ? { sync: "confirmation_required" as const } : {}),
      };
    if (review.sharing && !message.query.allowSync) return { result: "human_only" };
    if (
      !(await api.overlays.confirm({
        title: review.title,
        body: review.detail ?? review.title,
        ok: t("common.confirm"),
        danger: !!review.danger,
      }))
    )
      return { result: "cancelled" };
    if (expired() || base() !== prior) return conflict;
    const checked = await prepare(op, signal);
    if ("result" in checked || signature(checked) !== key || !checked.apply) return conflict;
    const valid = () => !expired() && base() === prior && (!checked.owner || currentOwner() === checked.owner);
    const stillAuthorized = async () => valid() && (await authorize()) && valid();
    if (!(await authorize())) return { result: "human_only" };
    if (!valid() || previews.get(op.kind)?.version !== version) return conflict;
    previews.delete(op.kind);
    const result = await checked.apply(stillAuthorized);
    if (checked.owner && currentOwner() !== checked.owner && result.result === "applied")
      return { result: "outcome_unknown" };
    return result;
  };
}
