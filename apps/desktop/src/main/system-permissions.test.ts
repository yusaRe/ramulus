import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopRuntimeIdentity } from "./distribution.ts";
import {
  createComputerBinaryTccProbe,
  createSystemPermissionsController,
  localNetworkPromptPacket,
  MACOS_DRAG_SUPPORTED_PERMISSIONS,
  MACOS_SYSTEM_PRIVACY_URLS,
  parseCodesignInfo,
  parseLocalNetworkTarget,
  resolveMacAppBundleFromExecutable,
  resolveMacAppBundlePath,
} from "./system-permissions.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-sysperm-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Desktop permission identity", () => {
  it.each([
    ["stable", "_ramulus"],
    ["beta", "_ramulus"],
    ["nightly", "_ramulus-nightly"],
  ] as const)("uses the %s Bonjour service in the local network prompt", (channel, label) => {
    const packet = localNetworkPromptPacket(desktopRuntimeIdentity(channel).bonjourService);
    expect(packet.subarray(12)).toEqual(
      Buffer.concat([
        Buffer.from([label.length]),
        Buffer.from(`${label}\x04_tcp\x05local\x00\x00\x0c\x00\x01`, "ascii"),
      ]),
    );
  });

  it("targets Nightly for test notifications and refuses a reset if the signed app ID disagrees", async () => {
    const resetTccService = vi.fn(async () => ({ ok: true }));
    const showTest = vi.fn(() => true);
    const options = {
      identity: desktopRuntimeIdentity("nightly"),
      desktopData: makeTempDir(),
      platform: "darwin" as const,
      isPackaged: true,
      resetTccService,
      shell: { openExternal: vi.fn() },
      notification: { isSupported: () => true, showTest },
    };
    const nightly = createSystemPermissionsController({ ...options, inspectCodeSignature: async () => null });
    await nightly.request("notifications");
    expect(showTest).toHaveBeenCalledWith("Ramulus Nightly", expect.any(String));
    await nightly.resetPermission("accessibility");
    expect(resetTccService).toHaveBeenCalledExactlyOnceWith("Accessibility", "dev.ramulus.desktop.nightly");

    const mismatch = createSystemPermissionsController({
      ...options,
      inspectCodeSignature: async () => parseCodesignInfo("Identifier=dev.ramulus.desktop\nSignature=adhoc\n", ""),
    });
    expect((await mismatch.resetPermission("screen_recording")).ok).toBe(false);
    expect(resetTccService).toHaveBeenCalledTimes(1);
  });
});

describe("parseLocalNetworkTarget", () => {
  it("accepts empty input as mDNS probe and allowlists private LAN IPs and .local hostnames", () => {
    expect(parseLocalNetworkTarget(null)).toEqual({ kind: "mdns" });
    expect(parseLocalNetworkTarget("   ")).toEqual({ kind: "mdns" });
    expect(parseLocalNetworkTarget("192.168.1.42:4317")).toEqual({
      kind: "tcp",
      host: "192.168.1.42",
      port: 4317,
      display: "192.168.1.42:4317",
    });
    expect(parseLocalNetworkTarget("http://10.0.0.5:8080/health")).toEqual({
      kind: "tcp",
      host: "10.0.0.5",
      port: 8080,
      display: "10.0.0.5:8080",
    });
    expect(parseLocalNetworkTarget("172.16.10.2:80")).toEqual({
      kind: "tcp",
      host: "172.16.10.2",
      port: 80,
      display: "172.16.10.2:80",
    });
    expect(parseLocalNetworkTarget("100.64.0.10:4317")).toEqual({
      kind: "tcp",
      host: "100.64.0.10",
      port: 4317,
      display: "100.64.0.10:4317",
    });
    expect(parseLocalNetworkTarget("studio.local:4317")).toEqual({
      kind: "tcp",
      host: "studio.local",
      port: 4317,
      display: "studio.local:4317",
    });
    expect(parseLocalNetworkTarget("[fe80::1]:4317")).toEqual({
      kind: "tcp",
      host: "fe80::1",
      port: 4317,
      display: "[fe80::1]:4317",
    });
  });

  it("rejects loopback, public internet hosts, missing ports, and malformed targets", () => {
    expect(parseLocalNetworkTarget("127.0.0.1:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("localhost:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("[::1]:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("8.8.8.8:53")).toEqual({ kind: "invalid", reason: "non_lan_target" });
    expect(parseLocalNetworkTarget("example.com:443")).toEqual({ kind: "invalid", reason: "non_lan_target" });
    expect(parseLocalNetworkTarget("192.168.1.1")).toEqual({ kind: "invalid", reason: "port_required" });
    expect(parseLocalNetworkTarget("192.168.1.1:70000")).toEqual({ kind: "invalid", reason: "invalid_port" });
    expect(parseLocalNetworkTarget("192.168.1.1:80\nfoo")).toEqual({ kind: "invalid", reason: "invalid_target" });
  });
});

describe("createSystemPermissionsController", () => {
  it("inspects all 8 macOS permissions, triggers native prompts, and persists successful LAN tests", async () => {
    const desktopData = makeTempDir();
    const mediaStatus: Record<"microphone" | "camera" | "screen", string> = {
      microphone: "not-determined",
      camera: "denied",
      screen: "not-determined",
    };
    let axTrusted = false;
    let fdaStatus: "granted" | "not_determined" = "not_determined";

    const openExternal = vi.fn(async () => {});
    const askForMediaAccess = vi.fn(async (kind: "microphone" | "camera") => {
      mediaStatus[kind] = "granted";
      return true;
    });
    const isTrustedAccessibilityClient = vi.fn((prompt: boolean) => {
      if (prompt) axTrusted = false;
      return axTrusted;
    });
    const getSources = vi.fn(async () => []);
    const showTest = vi.fn(() => true);
    const triggerAutomationPrompt = vi.fn(async () => ({ ok: true, message: "system_events_ok" }));
    const probeMdns = vi.fn(async () => ({ ok: true, latencyMs: 4, message: null }));
    const probeLanTcp = vi.fn<
      (
        host: string,
        port: number,
        timeoutMs: number,
      ) => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>
    >(async (_host, _port) => ({ ok: true, latencyMs: 12, message: null }));

    const ctrl = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      canRelaunch: true,
      getLocale: () => "zh-CN",
      now: () => 1_700_000_000_000,
      systemPreferences: {
        getMediaAccessStatus: (kind) => mediaStatus[kind],
        askForMediaAccess,
        isTrustedAccessibilityClient,
      },
      desktopCapturer: { getSources },
      shell: { openExternal },
      notification: { isSupported: () => true, showTest },
      probeFullDiskAccess: () => fdaStatus,
      triggerAutomationPrompt,
      probeMdns,
      probeLanTcp,
    });

    const snap = await ctrl.inspect();
    expect(snap.platform).toBe("darwin");
    expect(snap.inheritsPrivacyEnvelope).toBe(true);
    expect(snap.canRelaunch).toBe(true);
    expect(snap.permissions.map((p) => [p.id, p.status])).toEqual([
      ["microphone", "not_determined"],
      ["camera", "denied"],
      ["screen_recording", "not_determined"],
      ["accessibility", "not_determined"],
      ["full_disk_access", "not_determined"],
      ["automation", "check_manually"],
      ["local_network", "managed_by_os"],
      ["notifications", "managed_by_os"],
    ]);

    // Microphone not-determined -> direct native prompt
    const micRes = await ctrl.request("microphone");
    expect(askForMediaAccess).toHaveBeenCalledExactlyOnceWith("microphone");
    expect(micRes).toEqual({
      id: "microphone",
      action: "request",
      triggered: true,
      status: "granted",
      message: null,
    });

    // Camera denied -> falls back to opening exact macOS Privacy pane
    const camRes = await ctrl.request("camera");
    expect(camRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.camera);

    // Screen Recording -> runs desktopCapturer probe and opens ScreenCapture pane
    const srRes = await ctrl.request("screen_recording");
    expect(getSources).toHaveBeenCalledTimes(1);
    expect(srRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.screen_recording);

    // Accessibility -> invokes prompt=true and opens Accessibility pane when still untrusted
    const axRes = await ctrl.request("accessibility");
    expect(isTrustedAccessibilityClient).toHaveBeenCalledWith(true);
    expect(axRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.accessibility);

    // Full Disk Access -> opens AllFiles pane
    const fdaRes = await ctrl.request("full_disk_access");
    expect(fdaRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.full_disk_access);

    // Automation -> triggers Apple Events probe and records result on inspect
    const autoRes = await ctrl.request("automation");
    expect(triggerAutomationPrompt).toHaveBeenCalledTimes(1);
    expect(autoRes.message).toBe("system_events_ok");

    // Local Network request -> sends mDNS multicast probe
    const lnReq = await ctrl.request("local_network");
    expect(probeMdns).toHaveBeenCalledTimes(1);
    expect(lnReq.triggered).toBe(true);
    const afterRequest = await ctrl.inspect();
    expect(afterRequest.permissions.find((p) => p.id === "local_network")).toMatchObject({
      status: "managed_by_os",
      detail: "probe_sent",
    });
    expect(afterRequest.lastLocalNetworkTest).toBeNull();

    // Notifications -> triggers localized test notification
    const notifRes = await ctrl.request("notifications");
    expect(showTest).toHaveBeenCalledTimes(1);
    expect(notifRes.triggered).toBe(true);

    // Local Network test -> rejects public host without calling TCP probe
    const badRes = await ctrl.testLocalNetwork("example.com:80");
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toBe("non_lan_target");
    expect(probeLanTcp).not.toHaveBeenCalled();

    // Local Network test -> connects to LAN target and persists across controller restarts
    const okRes = await ctrl.testLocalNetwork("192.168.1.42:4317");
    expect(okRes).toEqual({
      ok: true,
      target: "192.168.1.42:4317",
      latencyMs: 12,
      checkedAt: 1_700_000_000_000,
      message: null,
    });
    expect(probeLanTcp).toHaveBeenCalledWith("192.168.1.42", 4317, 3_000);

    // Failed subsequent test does not erase saved successful record
    probeLanTcp.mockResolvedValueOnce({ ok: false, latencyMs: null, message: "ECONNREFUSED" });
    const failRes = await ctrl.testLocalNetwork("192.168.1.99:4317");
    expect(failRes.ok).toBe(false);

    // Re-instantiate controller on same desktopData -> persisted test survives
    fdaStatus = "granted";
    const reloaded = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      shell: { openExternal },
      probeFullDiskAccess: () => fdaStatus,
    });
    const snap2 = await reloaded.inspect();
    expect(snap2.lastLocalNetworkTest).toEqual(okRes);
    expect(snap2.permissions.find((p) => p.id === "full_disk_access")?.status).toBe("granted");
  });

  it("degrades cleanly on Windows and Linux without exposing macOS-only TCC rows", async () => {
    const desktopData = makeTempDir();
    const openExternal = vi.fn(async () => {});
    const winCtrl = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "win32",
      shell: { openExternal },
      notification: { isSupported: () => true, showTest: () => true },
    });

    const snap = await winCtrl.inspect();
    expect(snap.platform).toBe("win32");
    expect(snap.inheritsPrivacyEnvelope).toBe(false);
    expect(snap.dragTarget).toBeNull();
    expect(winCtrl.getAppBundlePath()).toBeNull();
    expect(winCtrl.revealAppBundle()).toBe(false);
    expect(snap.permissions.map((p) => p.id)).toEqual(["microphone", "camera", "notifications"]);
    await expect(winCtrl.openSettings("microphone")).resolves.toBe(true);
    expect(openExternal).toHaveBeenCalledWith("ms-settings:privacy-microphone");
    await expect(winCtrl.openSettings("full_disk_access")).resolves.toBe(false);
  });

  it("uses live out-of-process TCC probe without poisoning Electron negative caches and flags restart_required when granted", async () => {
    const desktopData = makeTempDir();
    let liveTcc = { accessibility: false, screenRecording: false };
    let liveFda: "granted" | "not_determined" = "not_determined";
    const getMediaAccessStatus = vi.fn((kind: "microphone" | "camera" | "screen") =>
      kind === "screen" ? "denied" : "granted",
    );
    const isTrustedAccessibilityClient = vi.fn(() => false);

    const ctrl = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      isPackaged: true,
      canRelaunch: true,
      systemPreferences: { getMediaAccessStatus, isTrustedAccessibilityClient },
      shell: { openExternal: vi.fn(async () => {}) },
      probeLiveTcc: async () => ({ ...liveTcc }),
      probeFullDiskAccess: () => "not_determined",
      probeLiveFullDiskAccess: async () => liveFda,
    });

    // While ungranted: Electron in-process screen/accessibility APIs are NOT called (avoiding cache poisoning),
    // and screen_recording is honestly reported as not_determined rather than a false red "denied".
    const snap1 = await ctrl.inspect();
    expect(getMediaAccessStatus).not.toHaveBeenCalledWith("screen");
    expect(isTrustedAccessibilityClient).not.toHaveBeenCalled();
    expect(snap1.permissions.find((p) => p.id === "screen_recording")).toMatchObject({
      status: "not_determined",
      canRequest: true,
      canReset: true,
      restartRecommended: false,
    });
    expect(snap1.permissions.find((p) => p.id === "accessibility")).toMatchObject({
      status: "not_determined",
      canRequest: true,
      canReset: true,
    });

    // User grants Screen Recording, Accessibility, and Full Disk Access in System Settings while Electron keeps
    // stale negative in-process responses -> controller immediately detects granted + restart_required!
    liveTcc = { accessibility: true, screenRecording: true };
    liveFda = "granted";
    const snap2 = await ctrl.inspect();
    expect(snap2.permissions.find((p) => p.id === "screen_recording")).toMatchObject({
      status: "granted",
      restartRecommended: true,
      detail: "restart_required",
    });
    expect(snap2.permissions.find((p) => p.id === "accessibility")).toMatchObject({
      status: "granted",
      restartRecommended: true,
      detail: "restart_required",
    });
    expect(snap2.permissions.find((p) => p.id === "full_disk_access")).toMatchObject({
      status: "granted",
      restartRecommended: true,
      detail: "restart_required",
    });

    // User revokes Screen Recording mid-session while Electron in-process cache still returns "granted":
    getMediaAccessStatus.mockImplementation(() => "granted");
    liveTcc = { accessibility: true, screenRecording: false };
    const snap3 = await ctrl.inspect();
    expect(snap3.permissions.find((p) => p.id === "screen_recording")?.status).toBe("not_determined");
  });

  it("maps fallback macOS screen 'denied' to 'not_determined' while keeping 'restricted' and tracks automation state honestly", async () => {
    const desktopData = makeTempDir();
    let autoOutcome: { ok: boolean; message?: string | null } = { ok: true, message: "system_events_ok" };
    const ctrl = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      systemPreferences: {
        getMediaAccessStatus: (kind) => (kind === "screen" ? "denied" : "granted"),
        isTrustedAccessibilityClient: () => false,
      },
      shell: { openExternal: vi.fn(async () => {}) },
      probeFullDiskAccess: () => "not_determined",
      triggerAutomationPrompt: async () => autoOutcome,
    });

    const snap1 = await ctrl.inspect();
    expect(snap1.permissions.find((p) => p.id === "screen_recording")?.status).toBe("not_determined");
    expect(snap1.permissions.find((p) => p.id === "automation")?.status).toBe("check_manually");

    const okAuto = await ctrl.request("automation");
    expect(okAuto.status).toBe("granted");
    const snap2 = await ctrl.inspect();
    expect(snap2.permissions.find((p) => p.id === "automation")).toMatchObject({
      status: "granted",
      detail: "system_events_ok",
    });

    autoOutcome = { ok: false, message: "system_events_denied" };
    const deniedAuto = await ctrl.request("automation");
    expect(deniedAuto.status).toBe("denied");
    const snap3 = await ctrl.inspect();
    expect(snap3.permissions.find((p) => p.id === "automation")).toMatchObject({
      status: "denied",
      detail: "system_events_denied",
    });
  });

  it("detects signing identity & app version drift across launches, invalidates stale LAN test, and resets allowlisted TCC services", async () => {
    const desktopData = makeTempDir();
    const resetTccService = vi.fn(async () => ({ ok: true, message: null }));

    // Launch 1: v0.1.0 signed with "Ramulus Local", accessibility + screen_recording granted, LAN test saved.
    const launch1 = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      isPackaged: true,
      appVersion: "0.1.0",
      now: () => 1_700_000_000_000,
      systemPreferences: { getMediaAccessStatus: () => "granted", isTrustedAccessibilityClient: () => true },
      shell: { openExternal: vi.fn(async () => {}) },
      probeLiveTcc: async () => ({ accessibility: true, screenRecording: true }),
      probeFullDiskAccess: () => "granted",
      probeLanTcp: async () => ({ ok: true, latencyMs: 5, message: null }),
      inspectCodeSignature: async () => ({
        kind: "local_cert",
        identifier: "dev.ramulus.desktop",
        authority: "Ramulus Local",
        teamId: null,
        requirementHash: "1111111111111111",
      }),
    });
    await launch1.inspect();
    await launch1.testLocalNetwork("192.168.1.20:4317");

    // Launch 2: updated to v0.1.1 Developer ID, TCC rejected old csreq -> accessibility + screen_recording lost.
    const launch2 = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData,
      platform: "darwin",
      isPackaged: true,
      appVersion: "0.1.1",
      now: () => 1_700_000_100_000,
      systemPreferences: { getMediaAccessStatus: () => "granted", isTrustedAccessibilityClient: () => false },
      shell: { openExternal: vi.fn(async () => {}) },
      probeLiveTcc: async () => ({ accessibility: false, screenRecording: false }),
      probeFullDiskAccess: () => "granted",
      resetTccService,
      inspectCodeSignature: async () => ({
        kind: "developer_id",
        identifier: "dev.ramulus.desktop",
        authority: "Developer ID Application: Example (ABCDE12345)",
        teamId: "ABCDE12345",
        requirementHash: "2222222222222222",
      }),
    });

    const snap2 = await launch2.inspect();
    expect(snap2.lastLocalNetworkTest).toBeNull();
    expect(snap2.signature).toMatchObject({
      kind: "developer_id",
      changedSinceLastLaunch: true,
      previousKind: "local_cert",
      previousAuthority: "Ramulus Local",
      appVersionChanged: true,
      previousAppVersion: "0.1.0",
      currentAppVersion: "0.1.1",
      lostAfterUpdate: ["screen_recording", "accessibility"],
    });

    // Safe allowlisted self-reset calls tccutil with own bundle ID only.
    const resetRes = await launch2.resetPermission("screen_recording");
    expect(resetRes).toEqual({ id: "screen_recording", ok: true, message: null });
    expect(resetTccService).toHaveBeenCalledExactlyOnceWith("ScreenCapture", "dev.ramulus.desktop");

    // Non-resettable services (local_network, notifications) are refused without calling tccutil.
    const badReset = await launch2.resetPermission("local_network");
    expect(badReset).toEqual({ id: "local_network", ok: false, message: "not_resettable" });
    expect(resetTccService).toHaveBeenCalledTimes(1);
  });

  it("parses codesign outputs, resolves .app bundles, and deduplicates live computer binary TCC probes", async () => {
    expect(resolveMacAppBundleFromExecutable("/Applications/Ramulus.app/Contents/MacOS/Ramulus")).toBe(
      "/Applications/Ramulus.app",
    );
    expect(resolveMacAppBundleFromExecutable("/usr/local/bin/node")).toBeNull();

    expect(
      parseCodesignInfo(
        [
          "Identifier=dev.ramulus.desktop",
          "Authority=Developer ID Application: Example (ABCDE12345)",
          "TeamIdentifier=ABCDE12345",
        ].join("\n"),
        'designated => identifier "dev.ramulus.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"\n',
      ),
    ).toMatchObject({
      kind: "developer_id",
      identifier: "dev.ramulus.desktop",
      authority: "Developer ID Application: Example (ABCDE12345)",
      teamId: "ABCDE12345",
    });

    expect(
      parseCodesignInfo("Identifier=dev.ramulus.desktop\nSignature=adhoc\n", 'designated => cdhash H"deadbeef"\n'),
    ).toMatchObject({
      kind: "ad_hoc",
      identifier: "dev.ramulus.desktop",
    });

    let calls = 0;
    const fakeExec = ((_bin: string, _args: readonly string[], _opts: unknown, cb: (e: null, out: string) => void) => {
      calls += 1;
      setTimeout(() => cb(null, '{"accessibility":true,"screen_recording":false}\n'), 15);
    }) as unknown as Parameters<typeof createComputerBinaryTccProbe>[1] extends { execFile?: infer T } ? T : never;

    const probe = createComputerBinaryTccProbe(
      () => "/Applications/Ramulus.app/Contents/Resources/bin/ramulus-computer",
      {
        execFile: fakeExec,
      },
    );
    const [r1, r2] = await Promise.all([probe(), probe()]);
    expect(calls).toBe(1);
    expect(r1).toEqual({ accessibility: true, screenRecording: false });
    expect(r2).toEqual({ accessibility: true, screenRecording: false });
  });

  it("resolves outermost macOS .app bundle, exposes dragTarget metadata, and reveals the bundle in Finder", async () => {
    const root = makeTempDir();
    const appDir = join(root, "Ramulus.app");
    const helperDir = join(appDir, "Contents", "Frameworks", "Ramulus Helper.app");
    mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(appDir, "Contents", "Info.plist"), "<plist/>");
    mkdirSync(join(helperDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(helperDir, "Contents", "Info.plist"), "<plist/>");
    const fakeDir = join(root, "NotAnApp.app");
    mkdirSync(fakeDir, { recursive: true });

    expect(resolveMacAppBundlePath(join(appDir, "Contents", "MacOS", "Ramulus"))).toEqual({
      path: appDir,
      bundleName: "Ramulus.app",
    });
    expect(resolveMacAppBundlePath(join(helperDir, "Contents", "MacOS", "Ramulus Helper"))).toEqual({
      path: appDir,
      bundleName: "Ramulus.app",
    });
    expect(resolveMacAppBundlePath(join(fakeDir, "bin", "ramulus"))).toBeNull();
    expect(resolveMacAppBundlePath("/usr/local/bin/node")).toBeNull();

    const showItemInFolder = vi.fn();
    const ctrl = createSystemPermissionsController({
      identity: desktopRuntimeIdentity("stable"),
      desktopData: makeTempDir(),
      platform: "darwin",
      isPackaged: true,
      execPath: join(appDir, "Contents", "MacOS", "Ramulus"),
      hasNativeGuide: () => true,
      shell: { openExternal: vi.fn(), showItemInFolder },
    });

    const snap = await ctrl.inspect();
    expect(snap.dragTarget).toEqual({
      bundleName: "Ramulus.app",
      isPackaged: true,
      hasNativeGuide: true,
      supportedPermissions: [...MACOS_DRAG_SUPPORTED_PERMISSIONS],
    });
    expect(ctrl.getAppBundlePath()).toBe(appDir);
    expect(ctrl.revealAppBundle()).toBe(true);
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(appDir);
  });
});
