// Shared reconciliation between Desktop OS permission snapshots and live Ramulus Computer
// daemon TCC probes so Settings › macOS Permissions, ComputerPermissionsCard, and ComputerWizard
// always agree on a single live source of truth (never letting stale in-process Electron TCC
// caches override a fresh out-of-process probe).
import type { ComputerStatus } from "@ramulus/client";
import type { SystemPermissionEntry, SystemPermissionId, SystemPermissionsSnapshot } from "../platform.ts";

export const VERIFIABLE_SYSTEM_PERMISSION_IDS = new Set<SystemPermissionId>([
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
]);

export const GUIDED_SYSTEM_PERMISSION_ORDER: readonly SystemPermissionId[] = [
  "microphone",
  "camera",
  // Complete direct prompts before handing the remaining panes to the native drag guide.
  "automation",
  "local_network",
  "accessibility",
  "screen_recording",
  "full_disk_access",
] as const;

export interface ReconciledSystemPermissions {
  entries: SystemPermissionEntry[];
  entriesById: Map<SystemPermissionId, SystemPermissionEntry>;
  hasPermsData: boolean;
  accGranted: boolean;
  scrGranted: boolean;
  appRestartNeeded: boolean;
  computerRestartNeeded: boolean;
  verifiableTotal: number;
  verifiableGranted: number;
  verifiableMissing: SystemPermissionId[];
  guidedPending: SystemPermissionId[];
}

function reconcileTccEntry(
  entry: SystemPermissionEntry,
  liveGranted: boolean | undefined,
  isMac: boolean,
): SystemPermissionEntry {
  if (!isMac) return entry;

  // On macOS, CGPreflightScreenCaptureAccess() is strictly a boolean — older Electron
  // shells report ungranted screen recording as "denied" even when the user never denied it.
  // Normalize bare ungranted screen_recording to "not_determined" (keep "restricted" intact).
  const normalizedBase: SystemPermissionEntry =
    entry.id === "screen_recording" && entry.status === "denied"
      ? { ...entry, status: "not_determined", canRequest: true }
      : entry;

  if (typeof liveGranted !== "boolean") {
    return normalizedBase;
  }

  if (liveGranted) {
    if (normalizedBase.status === "granted") {
      return normalizedBase;
    }
    // Live out-of-process daemon confirmed TCC is granted, while Desktop's snapshot
    // still held a stale negative in-process cache -> granted, relaunch recommended.
    return {
      ...normalizedBase,
      status: "granted",
      canRequest: false,
      restartRecommended: true,
      detail: "restart_required",
    };
  }

  // Live out-of-process daemon confirmed TCC is NOT granted. Override any stale positive
  // in-process cache in Desktop's snapshot (e.g. user revoked permission while app was running).
  if (normalizedBase.status === "granted") {
    return {
      ...normalizedBase,
      status: "not_determined",
      canRequest: true,
      restartRecommended: false,
      detail: null,
    };
  }

  return normalizedBase;
}

export interface ReconcileSystemPermissionsOptions {
  /**
   * When false (e.g. connected to a remote or external-terminal Host whose `ramulus-computer`
   * daemon does not share Ramulus.app's TCC identity), never let `computerStatus.permissions`
   * override the local Desktop `snapshot`. Defaults to true.
   */
  isLocalManagedHost?: boolean;
}

function isMacPlatformLabel(raw: string | undefined): boolean {
  const norm = (raw ?? "").trim().toLowerCase();
  return !norm || norm === "darwin" || norm === "macos" || norm.startsWith("mac");
}

export function reconcileSystemPermissions(
  snapshot: SystemPermissionsSnapshot | null,
  computerStatus: ComputerStatus | null,
  options?: ReconcileSystemPermissionsOptions,
): ReconciledSystemPermissions {
  const isMac = snapshot ? snapshot.platform === "darwin" : true;
  const allowDaemonOverride =
    options?.isLocalManagedHost !== false &&
    Boolean(computerStatus?.connected && computerStatus.permissions) &&
    isMacPlatformLabel(computerStatus?.platform);
  const livePerms = allowDaemonOverride ? (computerStatus?.permissions ?? null) : null;
  // When Desktop already ran a live non-cached out-of-process macOS TCC probe (`liveTccProbed: true`),
  // trust Desktop's own live probe directly and only pull `restartRequired` from the Computer daemon.
  const useDaemonForStatus = Boolean(livePerms && !snapshot?.liveTccProbed);

  const entries: SystemPermissionEntry[] = (snapshot?.permissions ?? []).map((entry) => {
    if (entry.id === "accessibility") {
      return reconcileTccEntry(entry, useDaemonForStatus ? livePerms?.accessibility : undefined, isMac);
    }
    if (entry.id === "screen_recording") {
      return reconcileTccEntry(entry, useDaemonForStatus ? livePerms?.screenRecording : undefined, isMac);
    }
    return entry;
  });

  const entriesById = new Map<SystemPermissionId, SystemPermissionEntry>();
  for (const entry of entries) {
    entriesById.set(entry.id, entry);
  }

  const accEntry = entriesById.get("accessibility");
  const scrEntry = entriesById.get("screen_recording");
  const hasPermsData = Boolean(accEntry || scrEntry || livePerms);
  const accGranted = accEntry ? accEntry.status === "granted" : Boolean(livePerms?.accessibility);
  const scrGranted = scrEntry ? scrEntry.status === "granted" : Boolean(livePerms?.screenRecording);

  const appRestartNeeded =
    isMac &&
    entries.some(
      (entry) =>
        entry.status === "granted" && (entry.detail === "restart_required" || entry.restartRecommended === true),
    );
  const computerRestartNeeded = Boolean(livePerms?.restartRequired);

  const verifiableEntries = entries.filter((entry) => VERIFIABLE_SYSTEM_PERMISSION_IDS.has(entry.id));
  const verifiableGranted = verifiableEntries.filter((entry) => entry.status === "granted").length;
  const guidedPending = GUIDED_SYSTEM_PERMISSION_ORDER.filter((id) => {
    const entry = entriesById.get(id);
    if (!entry || entry.status === "granted" || entry.status === "unsupported") return false;
    if (id === "automation") return isMac && entry.canRequest && entry.detail !== "system_events_ok";
    if (id === "local_network") {
      return isMac && entry.canRequest && entry.detail !== "probe_sent" && !snapshot?.lastLocalNetworkTest?.ok;
    }
    return true;
  });
  const verifiableMissing = guidedPending.filter((id) => VERIFIABLE_SYSTEM_PERMISSION_IDS.has(id));

  return {
    entries,
    entriesById,
    hasPermsData,
    accGranted,
    scrGranted,
    appRestartNeeded,
    computerRestartNeeded,
    verifiableTotal: verifiableEntries.length,
    verifiableGranted,
    verifiableMissing,
    guidedPending,
  };
}
