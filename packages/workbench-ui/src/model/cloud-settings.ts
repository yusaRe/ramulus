import {
  type CloudClient,
  type LocalSyncState,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  saveLocalSyncState,
} from "@ramulus/client";
import type { ClientSettingOperation, SettingsReply } from "@ramulus/core";
import type { ShellApi } from "../shell/api.ts";
import type { Review } from "./client-settings.tsx";
import { setCloudSyncSnapshot } from "./use-cloud-account.ts";
import {
  VISIBLE_CLOUD_SYNC_NAMESPACES as categories,
  isNightlyDistribution,
  runWorkbenchCloudE2eeSync,
} from "./use-cloud-e2ee-sync.ts";

const conflict: SettingsReply = { result: "command_conflict" };
const saved: SettingsReply = { result: "applied", persistence: "saved" };
type Operation = Extract<ClientSettingOperation, { kind: "cloud-sync" | "cloud-run" | "cloud-resolve" }>;
export function reviewCloudSettings(
  api: ShellApi,
  op: Operation,
  owner: string,
  account: string,
  cloud: CloudClient,
  signal: AbortSignal,
  ref: (id: string) => string,
): Review | SettingsReply {
  const t = api.t;
  const nightly = isNightlyDistribution(api.platform);
  const opts = nightly ? { distribution: "nightly" as const } : undefined;
  const read = () => loadLocalSyncState(account, opts);
  const current = read();
  const unlocked = !!loadStoredSyncKey(account, opts);
  const active = categories.filter((ns) => current.enabledNamespaces[ns]);
  const pending = current.pendingConflicts.filter((c) => active.includes(c.namespace));
  const reference = (c: (typeof pending)[number]) =>
    ref(JSON.stringify([c.namespace, c.syncId, c.remote.version, c.localDigest]));
  const title = t("cloudSync.title");
  const rows: Review["rows"] = [
    { id: "status", label: title, value: unlocked ? "unlocked" : "locked" },
    {
      id: "mode",
      label: title,
      value: nightly ? (current.syncEnabled ? (current.pushEnabled ? "twoWay" : "pull") : "paused") : "managed",
    },
    ...categories.map((ns) => ({
      id: ns,
      label: t(`cloudSync.ns.${ns}`),
      value: String(current.enabledNamespaces[ns]),
    })),
    ...pending.map((c) => ({
      id: reference(c),
      label: t(`cloudSync.ns.${c.namespace}`),
      value: String(c.remote.version),
    })),
  ];
  const revision = JSON.stringify([current.cursor, current.vaultVersion, current.lastSyncedAt]);
  if (op.kind === "cloud-sync" && !op.mode && !op.categories) return { rows, title, owner };
  if (!unlocked || loadStoredCloudSession()?.user.id !== account)
    return { result: "human_only", followUp: "data.cloudSync" };
  const valid = () =>
    loadStoredCloudSession()?.user.id === account && JSON.stringify(read()) === JSON.stringify(current);
  function commit(next: LocalSyncState) {
    saveLocalSyncState(account, next, opts);
    if (JSON.stringify(read()) !== JSON.stringify(next)) return false;
    setCloudSyncSnapshot({});
    window.dispatchEvent(new Event("ramulus:cloud-settings"));
    return true;
  }
  const run = async (
    conflictResolutions?: Parameters<typeof runWorkbenchCloudE2eeSync>[2]["conflictResolutions"],
  ): Promise<SettingsReply> => {
    const result = await runWorkbenchCloudE2eeSync(api.host, api.ui, {
      cloudClient: cloud,
      platform: api.platform,
      signal,
      reconcileRoutes: true,
      conflictResolutions,
    });
    if (!result || result.decryptFailures) return { result: "outcome_unknown" };
    window.dispatchEvent(new Event("ramulus:cloud-settings"));
    return {
      ...saved,
      sync: result.conflicts?.length ? "review" : "active",
      resources: [
        { id: "sync", label: title, value: t("cloudSync.syncDone", { pulled: result.pulled, pushed: result.pushed }) },
      ],
    };
  };
  if (op.kind === "cloud-sync") {
    if (!nightly && op.mode) return { result: "unsupported" };
    if (op.categories && new Set(op.categories).size !== op.categories.length) return { result: "invalid_setting" };
    const next = { ...current, enabledNamespaces: { ...current.enabledNamespaces } };
    if (op.categories) {
      for (const ns of categories) next.enabledNamespaces[ns] = op.categories.some((n) => n === ns);
      if (nightly && (!op.categories.length || op.categories.some((ns) => !active.includes(ns)))) {
        next.pushEnabled = false;
        next.syncEnabled = false;
        next.lastSyncedAt = null;
      }
    }
    if (op.mode) {
      if (op.mode !== "paused" && !categories.some((ns) => next.enabledNamespaces[ns]))
        return { result: "invalid_setting" };
      // Upload consent requires a completed pull for the same exact set of categories.
      if (op.mode === "twoWay" && (!next.syncEnabled || !next.lastSyncedAt || op.categories)) return conflict;
      next.syncEnabled = op.mode !== "paused";
      next.pushEnabled = op.mode === "twoWay";
      if (op.mode === "pull") next.lastSyncedAt = null;
    }
    const selected = categories.filter((ns) => next.enabledNamespaces[ns]);
    const same =
      next.syncEnabled === current.syncEnabled &&
      next.pushEnabled === current.pushEnabled &&
      JSON.stringify(selected) === JSON.stringify(active);
    if (same) return { title, rows, owner, unchanged: true };
    const message = !nightly
      ? title
      : next.pushEnabled
        ? t("cloudSync.nightlyPushConfirmBody")
        : next.syncEnabled
          ? t("cloudSync.nightlyPullConfirmBody", { count: selected.length })
          : t("cloudSync.nightlyPauseCta");
    const detail = [
      message,
      new Intl.ListFormat(document.documentElement.lang || undefined).format(
        selected.map((ns) => t(`cloudSync.ns.${ns}`)),
      ),
    ].join(" ");
    return {
      title,
      detail,
      rows,
      owner,
      sharing: !nightly || next.syncEnabled,
      revision,
      apply: async () => {
        if (!valid()) return conflict;
        if (!commit(next)) return { result: "temporary" };
        if (nightly && next.syncEnabled) return run();
        return { ...saved, sync: nightly ? "paused" : "pending" };
      },
    };
  }
  if (nightly && !current.syncEnabled) return conflict;
  if (op.kind === "cloud-run")
    return {
      title,
      detail: t("cloudSync.syncNow"),
      rows,
      owner,
      sharing: true,
      revision,
      apply: () => (valid() ? run() : Promise.resolve(conflict)),
    };
  const item = pending.find((c) => reference(c) === op.id);
  if (!item) return conflict;
  const label = t(
    op.resolution === "local"
      ? "cloudSync.conflictKeepLocalCta"
      : op.resolution === "remote"
        ? "cloudSync.conflictKeepRemoteCta"
        : "cloudSync.conflictDeferCta",
  );
  const detail = [
    t(`cloudSync.ns.${item.namespace}`),
    t("cloudSync.nightlyConflictRevision", { version: item.remote.version }),
    label,
  ].join(" · ");
  return {
    title,
    detail,
    rows,
    owner,
    sharing: op.resolution !== "defer",
    revision,
    apply: async () => {
      if (!valid()) return conflict;
      if (op.resolution === "defer") {
        item.deferredAt = Date.now();
        return commit(current) ? saved : { result: "temporary" };
      }
      return run([
        {
          namespace: item.namespace,
          syncId: item.syncId,
          remoteVersion: item.remote.version,
          localDigest: item.localDigest,
          resolution: op.resolution,
        },
      ]);
    },
  };
}
