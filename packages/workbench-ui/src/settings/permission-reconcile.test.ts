import type { ComputerStatus } from "@ramulus/client";
import { describe, expect, it } from "vitest";
import type { SystemPermissionsSnapshot } from "../platform.ts";
import { reconcileSystemPermissions } from "./permission-reconcile.ts";

function makeSnapshot(overrides?: Partial<SystemPermissionsSnapshot>): SystemPermissionsSnapshot {
  return {
    platform: "darwin",
    checkedAt: 1_700_000_000_000,
    inheritsPrivacyEnvelope: true,
    canRelaunch: true,
    permissions: [
      { id: "microphone", status: "granted", canRequest: false, canOpenSettings: true },
      { id: "camera", status: "granted", canRequest: false, canOpenSettings: true },
      { id: "screen_recording", status: "denied", canRequest: true, canOpenSettings: true },
      { id: "accessibility", status: "not_determined", canRequest: true, canOpenSettings: true },
      { id: "full_disk_access", status: "granted", canRequest: false, canOpenSettings: true, detail: "app_granted" },
      { id: "automation", status: "check_manually", canRequest: true, canOpenSettings: true },
      { id: "local_network", status: "managed_by_os", canRequest: true, canOpenSettings: true },
      { id: "notifications", status: "managed_by_os", canRequest: true, canOpenSettings: true },
    ],
    ...overrides,
  };
}

function makeComputerStatus(
  perms: { accessibility: boolean; screenRecording: boolean; restartRequired?: boolean },
  connected = true,
): ComputerStatus {
  return {
    ready: perms.accessibility && perms.screenRecording && !perms.restartRequired,
    status: perms.accessibility && perms.screenRecording && !perms.restartRequired ? "ready" : "permissions-required",
    version: "0.1.0",
    message: null,
    connected,
    platform: "macos",
    arch: "aarch64",
    encoders: [],
    capabilities: { targetedRecording: true, pointerShape: true, backgroundInput: true },
    permissions: perms,
    activeSessions: 0,
  };
}

describe("reconcileSystemPermissions", () => {
  it("promotes stale Electron negative caches when live Computer daemon confirms TCC is granted", () => {
    const res = reconcileSystemPermissions(
      makeSnapshot(),
      makeComputerStatus({ accessibility: true, screenRecording: true, restartRequired: true }),
    );
    expect(res.accGranted).toBe(true);
    expect(res.scrGranted).toBe(true);
    expect(res.entriesById.get("screen_recording")).toMatchObject({
      status: "granted",
      canRequest: false,
      restartRecommended: true,
      detail: "restart_required",
    });
    expect(res.entriesById.get("accessibility")).toMatchObject({
      status: "granted",
      canRequest: false,
      restartRecommended: true,
      detail: "restart_required",
    });
    expect(res.appRestartNeeded).toBe(true);
    expect(res.computerRestartNeeded).toBe(true);
    expect(res.verifiableGranted).toBe(5);
    expect(res.verifiableMissing).toEqual([]);
    expect(res.guidedPending).toEqual(["automation", "local_network"]);
  });

  it("skips unavailable probes and successful LAN tests without counting them as grants", () => {
    const snap = makeSnapshot();
    snap.lastLocalNetworkTest = { ok: true, target: "printer.local:80", latencyMs: 3, checkedAt: snap.checkedAt };
    snap.permissions = snap.permissions.map((entry) =>
      entry.id === "automation" ? { ...entry, canRequest: false } : entry,
    );
    expect(reconcileSystemPermissions(snap, null).guidedPending).toEqual(["accessibility", "screen_recording"]);
    const other = makeSnapshot({ platform: "linux" });
    expect(reconcileSystemPermissions(other, null).guidedPending).toEqual(["accessibility", "screen_recording"]);
  });

  it("overrides stale Electron positive caches when live Computer daemon detects revocation", () => {
    const snap = makeSnapshot({
      permissions: [
        { id: "microphone", status: "granted", canRequest: false, canOpenSettings: true },
        { id: "camera", status: "granted", canRequest: false, canOpenSettings: true },
        { id: "screen_recording", status: "granted", canRequest: false, canOpenSettings: true },
        { id: "accessibility", status: "granted", canRequest: false, canOpenSettings: true },
        { id: "full_disk_access", status: "granted", canRequest: false, canOpenSettings: true, detail: "app_granted" },
      ],
    });
    const res = reconcileSystemPermissions(snap, makeComputerStatus({ accessibility: false, screenRecording: false }));
    expect(res.accGranted).toBe(false);
    expect(res.scrGranted).toBe(false);
    expect(res.entriesById.get("screen_recording")?.status).toBe("not_determined");
    expect(res.entriesById.get("accessibility")?.status).toBe("not_determined");
    expect(res.verifiableGranted).toBe(3);
    expect(res.verifiableMissing).toEqual(["accessibility", "screen_recording"]);
  });

  it("normalizes bare macOS screen_recording denied status to not_determined while preserving restricted", () => {
    const res = reconcileSystemPermissions(makeSnapshot(), null);
    expect(res.entriesById.get("screen_recording")?.status).toBe("not_determined");

    const restricted = reconcileSystemPermissions(
      makeSnapshot({
        permissions: [{ id: "screen_recording", status: "restricted", canRequest: false, canOpenSettings: true }],
      }),
      null,
    );
    expect(restricted.entriesById.get("screen_recording")?.status).toBe("restricted");
  });

  it("ignores disconnected Computer status and relies on Desktop snapshot", () => {
    const res = reconcileSystemPermissions(
      makeSnapshot(),
      makeComputerStatus({ accessibility: true, screenRecording: true }, false),
    );
    expect(res.accGranted).toBe(false);
    expect(res.scrGranted).toBe(false);
  });

  it("never lets remote or external-terminal Hosts override Desktop's local TCC snapshot", () => {
    const res = reconcileSystemPermissions(
      makeSnapshot(),
      makeComputerStatus({ accessibility: true, screenRecording: true }),
      { isLocalManagedHost: false },
    );
    expect(res.accGranted).toBe(false);
    expect(res.scrGranted).toBe(false);
    expect(res.computerRestartNeeded).toBe(false);
  });

  it("trusts Desktop snapshot directly when liveTccProbed is true while retaining daemon restartRequired", () => {
    const res = reconcileSystemPermissions(
      makeSnapshot({ liveTccProbed: true }),
      makeComputerStatus({ accessibility: true, screenRecording: true, restartRequired: true }),
    );
    expect(res.accGranted).toBe(false);
    expect(res.scrGranted).toBe(false);
    expect(res.computerRestartNeeded).toBe(true);
  });
});
