import type { CloudClient } from "@ramulus/client";
import { type CloudHostDirectoryEntry, parseCloudHostRoutes } from "@ramulus/core";
import { getCloudAccountSnapshot, refreshCloudDirectoryAndHeal } from "../model/use-cloud-account.ts";
import type { ShellApi } from "../shell/api.ts";

// Match the SDK's claimCloudHost preflight. A heartbeat alone cannot establish a connection.
// Keep a live device's own routes authoritative when the directory lags behind.
export function hasCloudRoute(entry: CloudHostDirectoryEntry): boolean {
  return parseCloudHostRoutes(entry.routes).length > 0;
}

// A retry is a read. Only a subsequent explicit Connect may create a device grant.
export async function recheckCloudHost(api: ShellApi, entry: CloudHostDirectoryEntry, cloudClient?: CloudClient) {
  const hosts = await refreshCloudDirectoryAndHeal(api.host, { cloudClient });
  const next = hosts.find((h) => h.hostId === entry.hostId);
  if (getCloudAccountSnapshot().lastHostsError) {
    api.overlays.toast(api.t("cloudAccount.directoryFailed"), { kind: "err" });
  } else if (!next) {
    api.overlays.toast(api.t("err.hostNotFound"), { kind: "err" });
  } else if (!next.online || !hasCloudRoute(next)) {
    api.overlays.toast(api.t(next.online ? "cloudAccount.setupOther" : "cloudAccount.wakeOther"));
  } else {
    api.overlays.toast(api.t("cloudAccount.readyToConnect", { name: next.name }), { kind: "ok" });
  }
}
