import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BIOMETRIC_LOCK_STORAGE_KEY,
  createBiometricResumeGate,
  isBiometricLockEnabled,
  MOBILE_BIOMETRIC_LOCK_EVENT,
  probeBiometricCapability,
  setBiometricLockEnabled,
  verifyBiometricUnlock,
} from "./biometrics.ts";
import {
  createMobileDeviceAdapter,
  createMobileNotificationsAdapter,
  createMobilePlatform,
  installMobileLifecycleHooks,
  type MobileDeepLinkDetail,
  parseMobileDeepLink,
  startMobileWorkbench,
} from "./main.ts";
import { extractPushNotificationDeepLink, installMobilePushBridge, type PushRegistrableHostClient } from "./push.ts";
import {
  decodeSharedQrHostInvite,
  extractSharedHostInvite,
  formatIncomingShareText,
  type IncomingSharePayload,
  MOBILE_SHARE_INTAKE_EVENT,
  parseIncomingShareUrl,
  parseSendIntentResult,
} from "./share-intake.ts";

type ListenerFn = (...args: unknown[]) => void;

interface MockCapacitorHost {
  Capacitor?: {
    getPlatform?: () => string;
    Plugins?: Record<string, unknown>;
  };
}

function setCapacitorBridge(plugins?: Record<string, unknown>, platform?: string): void {
  const host = globalThis as unknown as MockCapacitorHost;
  if (!plugins && !platform) {
    delete host.Capacitor;
    return;
  }
  host.Capacitor = {
    ...(platform ? { getPlatform: () => platform } : {}),
    ...(plugins ? { Plugins: plugins } : {}),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("@ramulus/mobile native bridges", () => {
  beforeEach(() => {
    setCapacitorBridge(undefined);
    localStorage.clear();
  });

  afterEach(() => {
    setCapacitorBridge(undefined);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe("scanQrCode & pickMedia fallback gating (G9)", () => {
    it("omits scanQrCode and pickMedia when plugins are absent or lack callable methods", () => {
      const noBridge = createMobileDeviceAdapter();
      expect(noBridge.scanQrCode).toBeUndefined();
      expect(noBridge.pickMedia).toBeUndefined();
      expect("scanQrCode" in noBridge).toBe(false);
      expect("pickMedia" in noBridge).toBe(false);

      // Empty stub objects without callable methods must also be omitted so web fallbacks activate.
      setCapacitorBridge({
        BarcodeScanner: {},
        CapacitorBarcodeScanner: {},
        Camera: {},
      });
      const stubbed = createMobileDeviceAdapter();
      expect(stubbed.scanQrCode).toBeUndefined();
      expect(stubbed.pickMedia).toBeUndefined();
    });

    it("attaches scanQrCode for CapacitorBarcodeScanner and BarcodeScanner (MLKit / startScan)", async () => {
      const scanBarcode = vi.fn(async () => ({ ScanResult: "  ramulus://pair#abc123  " }));
      setCapacitorBridge({ CapacitorBarcodeScanner: { scanBarcode } });
      const capDevice = createMobileDeviceAdapter();
      expect(typeof capDevice.scanQrCode).toBe("function");
      expect(capDevice.pickMedia).toBeUndefined();
      await expect(capDevice.scanQrCode?.()).resolves.toBe("ramulus://pair#abc123");
      expect(scanBarcode).toHaveBeenCalledWith(
        expect.objectContaining({ hint: 0, cameraDirection: 1, scanOrientation: 3, scanButton: false }),
      );

      // Explicit native scanner cancellation surfaces AbortError so callers stay calm without triggering web fallbacks.
      const cancelScan = vi.fn(async () => {
        throw Object.assign(new Error("Scanning cancelled by user"), { code: "OS-PLUG-BARC-0006" });
      });
      setCapacitorBridge({ CapacitorBarcodeScanner: { scanBarcode: cancelScan } });
      const cancelDevice = createMobileDeviceAdapter();
      await expect(cancelDevice.scanQrCode?.()).rejects.toMatchObject({ name: "AbortError" });

      const scan = vi.fn(async () => ({ barcodes: [{ rawValue: "ramulus-invite:tok_mlkit" }] }));
      setCapacitorBridge({ BarcodeScanner: { scan } });
      const mlkitDevice = createMobileDeviceAdapter();
      await expect(mlkitDevice.scanQrCode?.()).resolves.toBe("ramulus-invite:tok_mlkit");

      const startScan = vi.fn(async () => ({ hasContent: true, content: "ramulus://host/h1" }));
      setCapacitorBridge({ BarcodeScanner: { startScan } });
      const legacyDevice = createMobileDeviceAdapter();
      await expect(legacyDevice.scanQrCode?.()).resolves.toBe("ramulus://host/h1");
    });

    it("prefers Capacitor 9 chooseFromGallery multi-select / takePhoto and falls back to getPhoto URI/base64", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      );
      const chooseFromGallery = vi.fn(async () => ({
        results: [
          { webPath: "https://localhost/_capacitor_file_/a.png", metadata: { format: "png" } },
          { webPath: "https://localhost/_capacitor_file_/b.png", metadata: { format: "png" } },
        ],
      }));
      const takePhoto = vi.fn(async () => ({
        webPath: "https://localhost/_capacitor_file_/cam.png",
        metadata: { format: "png" },
      }));
      setCapacitorBridge({ Camera: { chooseFromGallery, takePhoto } });

      const modern = createMobilePlatform();
      expect(typeof modern.device?.pickMedia).toBe("function");
      const galleryFiles = await modern.device?.pickMedia?.("photos");
      expect(galleryFiles).toHaveLength(2);
      expect(galleryFiles?.[0]?.type).toBe("image/png");
      expect(chooseFromGallery).toHaveBeenCalledWith(
        expect.objectContaining({ allowMultipleSelection: true, limit: 9 }),
      );
      const shotFiles = await modern.device?.pickMedia?.("camera");
      expect(shotFiles).toHaveLength(1);
      expect(takePhoto).toHaveBeenCalledTimes(1);
      fetchSpy.mockRestore();

      const getPhoto = vi
        .fn()
        .mockResolvedValueOnce({ dataUrl: "data:image/png;base64,iVBORw0KGgo=", format: "png" })
        .mockResolvedValueOnce({ base64String: "iVBORw0KGgo=", format: "jpg" });
      setCapacitorBridge({ Camera: { getPhoto } });

      const platform = createMobilePlatform();
      expect(platform.device?.scanQrCode).toBeUndefined();
      expect(typeof platform.device?.pickMedia).toBe("function");

      const camFiles = await platform.device?.pickMedia?.("camera");
      expect(camFiles).toHaveLength(1);
      expect(camFiles?.[0]?.type).toBe("image/png");
      expect(getPhoto).toHaveBeenNthCalledWith(1, { source: "CAMERA", resultType: "uri", quality: 92 });

      const photoFiles = await platform.device?.pickMedia?.("photos");
      expect(photoFiles).toHaveLength(1);
      expect(photoFiles?.[0]?.type).toBe("image/jpeg");
      expect(getPhoto).toHaveBeenNthCalledWith(2, { source: "PHOTOS", resultType: "uri", quality: 92 });
    });
  });

  describe("native push notifications bridge (G9, D1)", () => {
    it("extracts deepLink, hostId+agentId, agentId, or hostId from push notification payloads", () => {
      expect(
        extractPushNotificationDeepLink({
          notification: {
            data: { deepLink: "ramulus://agent/host_1/agent_9", hostId: "ignored", agentId: "ignored" },
          },
        }),
      ).toBe("ramulus://agent/host_1/agent_9");

      expect(
        extractPushNotificationDeepLink({
          notification: { data: { hostId: "host_alpha", agentId: "agent_42" } },
        }),
      ).toBe("ramulus://agent/host_alpha/agent_42");

      expect(
        extractPushNotificationDeepLink({
          notification: { data: { agent_id: "agent_solo" } },
        }),
      ).toBe("ramulus://agent/agent_solo");

      expect(
        extractPushNotificationDeepLink({
          notification: { data: { hostId: "host_only" } },
        }),
      ).toBe("ramulus://host/host_only");

      expect(
        extractPushNotificationDeepLink({
          notification: { data: { deepLink: "javascript:alert(1)" } },
        }),
      ).toBeNull();

      expect(extractPushNotificationDeepLink(undefined)).toBeNull();
    });

    it("requests permission, registers APNs/FCM token with connected remote Hosts, and routes notification taps", async () => {
      const listeners = new Map<string, ListenerFn>();
      const removeSpy = vi.fn();
      const requestPermissions = vi.fn(async () => ({ receive: "granted" }));
      const register = vi.fn(async () => {});

      setCapacitorBridge(
        {
          PushNotifications: {
            checkPermissions: vi.fn(async () => ({ receive: "prompt" })),
            requestPermissions,
            register,
            addListener: vi.fn((eventName: string, fn: ListenerFn) => {
              listeners.set(eventName, fn);
              return { remove: removeSpy };
            }),
          },
        },
        "ios",
      );

      const hostARegister = vi.fn(async () => ({ ok: true }));
      const hostBRegister = vi.fn(async () => ({ ok: true }));
      const hostCRegister = vi.fn(async () => ({ ok: true }));

      let connectedHosts: { hostKey: string; client: PushRegistrableHostClient | undefined }[] = [];
      const deepLinks: string[] = [];

      const bridge = installMobilePushBridge({
        deviceLabel: "Owner iPhone",
        getConnectedHosts: () => connectedHosts,
        onDeepLink: (url) => deepLinks.push(url),
      });
      await flushMicrotasks();

      expect(bridge.isSupported()).toBe(true);
      expect(bridge.getPlatform()).toBe("ios");
      expect(requestPermissions).not.toHaveBeenCalled();
      connectedHosts.push({ hostKey: "host_legacy", client: {} });
      await bridge.syncHosts();
      expect(requestPermissions).not.toHaveBeenCalled();
      connectedHosts.push({ hostKey: "host_a", client: { registerPushToken: hostARegister } });
      await Promise.all([bridge.syncHosts(), bridge.syncHosts()]);
      expect(requestPermissions).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledTimes(1);

      // APNs token callback arrives and registers with connected remote Host A.
      listeners.get("registration")?.({ value: "apns_token_1234567890abcdef" });
      await flushMicrotasks();

      expect(bridge.getToken()).toBe("apns_token_1234567890abcdef");
      expect(hostARegister).toHaveBeenCalledTimes(1);
      expect(hostARegister).toHaveBeenCalledWith({
        platform: "ios",
        token: "apns_token_1234567890abcdef",
        deviceLabel: "Owner iPhone",
      });

      // Adding Host B and syncing registers Host B without duplicating Host A.
      connectedHosts = [
        ...connectedHosts,
        { hostKey: "host_b", client: { registerPushToken: hostBRegister } },
        { hostKey: "host_c", client: { registerPushToken: hostCRegister } },
      ];
      await bridge.syncHosts();

      expect(hostARegister).toHaveBeenCalledTimes(1);
      expect(hostBRegister).toHaveBeenCalledTimes(1);
      expect(hostCRegister).toHaveBeenCalledTimes(1);

      // Tapping a lock-screen push alert feeds deepLink directly into the deep-link router.
      listeners.get("pushNotificationActionPerformed")?.({
        actionId: "tap",
        notification: {
          title: "Approval needed",
          body: "Review pending command",
          data: { hostId: "host_a", agentId: "agent_approval_7", deepLink: "ramulus://agent/host_a/agent_approval_7" },
        },
      });
      expect(deepLinks).toEqual(["ramulus://agent/host_a/agent_approval_7"]);

      bridge.dispose();
      expect(removeSpy).toHaveBeenCalledTimes(4);
    });

    it("routes pushNotificationActionPerformed through startMobileWorkbench live ramulus:deep-link event", async () => {
      // Notification taps must route offline. Keep the mounted Workbench from starting a live policy fetch.
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const pushListeners = new Map<string, ListenerFn>();
      setCapacitorBridge(
        {
          PushNotifications: {
            checkPermissions: vi.fn(async () => ({ receive: "granted" })),
            register: vi.fn(async () => {}),
            addListener: vi.fn((eventName: string, fn: ListenerFn) => {
              pushListeners.set(eventName, fn);
              return { remove: vi.fn() };
            }),
          },
        },
        "android",
      );

      const receivedDeepLinks: MobileDeepLinkDetail[] = [];
      const onDeepLink = (ev: Event) => {
        receivedDeepLinks.push((ev as CustomEvent<MobileDeepLinkDetail>).detail);
      };
      window.addEventListener("ramulus:deep-link", onDeepLink);

      const root = document.createElement("div");
      document.body.appendChild(root);
      const dispose = await startMobileWorkbench(root, { storageKey: null, autoOnboard: false });
      try {
        await flushMicrotasks();

        pushListeners.get("pushNotificationActionPerformed")?.({
          notification: { data: { hostId: "host_home", agentId: "agent_done_3" } },
        });

        expect(receivedDeepLinks).toEqual([
          {
            url: "ramulus://agent/host_home/agent_done_3",
            hostId: "host_home",
            agentId: "agent_done_3",
          },
        ]);
      } finally {
        dispose();
        window.removeEventListener("ramulus:deep-link", onDeepLink);
        root.remove();
        // Unmounting does not cancel lazy imports started by the live Workbench.
        await vi.dynamicImportSettled();
      }
    });

    it("degrades cleanly when PushNotifications plugin is absent", async () => {
      const bridge = installMobilePushBridge();
      await flushMicrotasks();
      expect(bridge.isSupported()).toBe(false);
      expect(bridge.getToken()).toBeNull();
      await expect(bridge.syncHosts()).resolves.toBeUndefined();
      bridge.dispose();
    });
  });

  describe("inbound share intake (G9)", () => {
    it("parses ramulus://share#... query params, file refs, base64url JSON payloads, and plain hash payloads", () => {
      expect(
        parseIncomingShareUrl(
          "ramulus://share#title=Spec%20Review&text=Please%20summarize%20this&url=https%3A%2F%2Fexample.com%2Fdoc",
        ),
      ).toEqual({
        source: "url",
        title: "Spec Review",
        text: "Please summarize this",
        url: "https://example.com/doc",
        rawUrl:
          "ramulus://share#title=Spec%20Review&text=Please%20summarize%20this&url=https%3A%2F%2Fexample.com%2Fdoc",
      });

      const withFile = parseIncomingShareUrl(
        "ramulus://share#text=Inspect%20screenshot&file=file%3A%2F%2F%2Fvar%2Fmobile%2Fshot.png&name=shot.png&mime=image%2Fpng",
      );
      expect(withFile?.files).toEqual([
        { uri: "file:///var/mobile/shot.png", name: "shot.png", mimeType: "image/png" },
      ]);

      const encodedPayload = btoa(JSON.stringify({ title: "Note", text: "From base64", url: "https://ramulus.dev" }))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      expect(parseIncomingShareUrl(`ramulus://share#payload=${encodedPayload}`)).toMatchObject({
        source: "url",
        title: "Note",
        text: "From base64",
        url: "https://ramulus.dev",
      });

      expect(parseIncomingShareUrl("ramulus://share#https%3A%2F%2Fexample.org%2Fpage")).toMatchObject({
        source: "url",
        url: "https://example.org/page",
      });

      expect(parseIncomingShareUrl("ramulus-nightly://share#text=Nightly%20share", "nightly")).toMatchObject({
        source: "url",
        text: "Nightly share",
      });
      expect(parseIncomingShareUrl("ramulus-nightly://share#text=Nightly%20share")).toBeNull();
      expect(parseIncomingShareUrl("ramulus://share#text=Stable%20share", "nightly")).toBeNull();

      expect(parseIncomingShareUrl("ramulus://share#Quick%20idea%20for%20later")).toMatchObject({
        source: "url",
        text: "Quick idea for later",
      });

      // Ignores non-share URLs and rejects unsafe URL schemes.
      expect(parseIncomingShareUrl("ramulus://pair#code-123")).toBeNull();
      expect(parseIncomingShareUrl("ramulus://agent/h1/a1")).toBeNull();
      expect(parseIncomingShareUrl("ramulus://share#url=javascript%3Aalert(1)")).toBeNull();
      expect(parseIncomingShareUrl("")).toBeNull();
    });

    it("normalizes Android SendIntent ACTION_SEND and ACTION_SEND_MULTIPLE payloads", () => {
      const textShare = parseSendIntentResult({
        title: "Article",
        description: "Check this link",
        type: "text/plain",
        url: "https://example.com/post",
      });
      expect(textShare).toEqual({
        source: "send-intent",
        title: "Article",
        text: "Check this link",
        url: "https://example.com/post",
      });
      expect(formatIncomingShareText(textShare as IncomingSharePayload)).toBe(
        "Article\n\nCheck this link\n\nhttps://example.com/post",
      );

      const multiFileShare = parseSendIntentResult({
        title: "report.pdf",
        type: "application/pdf",
        url: "content://media/external/file/101",
        additionalItems: [{ uri: "content://media/external/file/102", name: "chart.png", mimeType: "image/png" }],
      });
      expect(multiFileShare?.files).toEqual([
        { uri: "content://media/external/file/101", name: "report.pdf", mimeType: "application/pdf" },
        { uri: "content://media/external/file/102", name: "chart.png", mimeType: "image/png" },
      ]);
    });

    it("routes ramulus://share#... via App.appUrlOpen and SendIntent into ramulus:share-intake without emitting deep-link", async () => {
      const appListeners = new Map<string, ListenerFn>();
      const finish = vi.fn(async () => {});

      setCapacitorBridge({
        App: {
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            appListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
        SendIntent: {
          checkSendIntentReceived: vi.fn(async () => ({
            type: "text/plain",
            description: "Shared from Android",
          })),
          finish,
        },
      });

      const shareEvents: IncomingSharePayload[] = [];
      const onShareEvent = (ev: Event) => {
        shareEvents.push((ev as CustomEvent<IncomingSharePayload>).detail);
      };
      const onDeepLink = vi.fn();
      const onShareIntake = vi.fn();
      window.addEventListener(MOBILE_SHARE_INTAKE_EVENT, onShareEvent);

      const dispose = installMobileLifecycleHooks({ onDeepLink, onShareIntake });
      await flushMicrotasks();

      appListeners.get("appUrlOpen")?.({
        url: "ramulus://share#text=Shared%20from%20iOS&url=https%3A%2F%2Fexample.com",
      });

      expect(finish).toHaveBeenCalledTimes(1);
      expect(onDeepLink).not.toHaveBeenCalled();
      expect(onShareIntake).toHaveBeenCalledTimes(2);
      expect(shareEvents).toEqual([
        { source: "send-intent", text: "Shared from Android" },
        {
          source: "url",
          text: "Shared from iOS",
          url: "https://example.com",
          rawUrl: "ramulus://share#text=Shared%20from%20iOS&url=https%3A%2F%2Fexample.com",
        },
      ]);

      dispose();
      window.removeEventListener(MOBILE_SHARE_INTAKE_EVENT, onShareEvent);
    });

    it("extracts Host invitations from shared text/URLs and QR screenshot images while leaving normal shares untouched", async () => {
      const samplePayload = {
        id: "inv-share-1",
        code: "C".repeat(43),
        hostId: "host-share",
        dataEpoch: "epoch-1",
        publicKey: "MCowBQYDK2VwAyEAaaaa1111bbbb2222cccc3333dddd4444eeee5555",
        routes: [{ kind: "lan", origin: "http://192.168.1.42:4317" }],
        expiresAt: Date.now() + 600_000,
      };
      const encoded = `ramulus-invite:${Buffer.from(JSON.stringify(samplePayload)).toString("base64url")}`;
      const inviteUrl = `https://relay.example.com/invite#${encoded.slice("ramulus-invite:".length)}`;

      expect(extractSharedHostInvite({ source: "send-intent", url: inviteUrl })).toBe(encoded);
      expect(extractSharedHostInvite({ source: "send-intent", text: `Join my Host: ${encoded}` })).toBe(encoded);
      expect(extractSharedHostInvite({ source: "send-intent", text: "Just a regular note" })).toBeNull();

      const qrShare: IncomingSharePayload = {
        source: "send-intent",
        files: [{ uri: "data:image/png;base64,iVBORw0KGgo=", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
      };
      const decoded = await decodeSharedQrHostInvite(qrShare, async () => ({ ok: true, value: inviteUrl }));
      expect(decoded).toBe(encoded);

      const nonQr = await decodeSharedQrHostInvite(qrShare, async () => ({ ok: false, reason: "not_found" }));
      expect(nonQr).toBeNull();
    });
  });

  describe("biometric app lock (G9)", () => {
    it("persists preference under ramulus.mobile.biometricLock", () => {
      expect(isBiometricLockEnabled()).toBe(false);
      setBiometricLockEnabled(true);
      expect(localStorage.getItem(BIOMETRIC_LOCK_STORAGE_KEY)).toBe("true");
      expect(isBiometricLockEnabled()).toBe(true);
      setBiometricLockEnabled(false);
      expect(isBiometricLockEnabled()).toBe(false);
    });

    it("never locks out users when no biometric plugin or hardware exists", async () => {
      await expect(probeBiometricCapability()).resolves.toEqual({ available: false, plugin: null });
      await expect(verifyBiometricUnlock("Unlock Ramulus")).resolves.toEqual({
        unlocked: true,
        skipped: "unavailable",
      });

      setCapacitorBridge({
        NativeBiometric: {
          isAvailable: vi.fn(async () => ({ isAvailable: false })),
          verifyIdentity: vi.fn(async () => {
            throw new Error("should not be called when unavailable");
          }),
        },
      });
      await expect(verifyBiometricUnlock()).resolves.toEqual({
        unlocked: true,
        skipped: "unavailable",
      });
    });

    it("verifies identity with NativeBiometric or BiometricAuth and reports failures cleanly", async () => {
      const verifyIdentity = vi.fn(async () => {});
      setCapacitorBridge({
        NativeBiometric: {
          isAvailable: vi.fn(async () => ({ isAvailable: true, biometryType: "faceId" })),
          verifyIdentity,
        },
      });
      await expect(verifyBiometricUnlock("Unlock Hosts")).resolves.toEqual({ unlocked: true });
      expect(verifyIdentity).toHaveBeenCalledWith({
        reason: "Unlock Hosts",
        title: "Unlock Ramulus",
        useFallback: true,
      });

      const authenticate = vi.fn(async () => {
        throw new Error("User canceled authentication");
      });
      setCapacitorBridge({
        BiometricAuth: {
          checkBiometry: vi.fn(async () => ({ isAvailable: true, biometryType: "touchId" })),
          authenticate,
        },
      });
      await expect(verifyBiometricUnlock("Unlock Hosts")).resolves.toEqual({
        unlocked: false,
        error: "User canceled authentication",
      });
    });

    it("gates foreground resume in installMobileLifecycleHooks when enabled and unlocks cleanly on success", async () => {
      const appListeners = new Map<string, ListenerFn>();
      const verifyIdentity = vi
        .fn()
        .mockRejectedValueOnce(new Error("Face ID cancelled"))
        .mockResolvedValueOnce(undefined);

      setCapacitorBridge({
        App: {
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            appListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
        NativeBiometric: {
          isAvailable: vi.fn(async () => ({ isAvailable: true })),
          verifyIdentity,
        },
      });

      setBiometricLockEnabled(true);
      const onResume = vi.fn();
      const lockEvents: { locked: boolean; error?: string }[] = [];
      const onLockEvent = (ev: Event) => {
        lockEvents.push((ev as CustomEvent<{ locked: boolean; error?: string }>).detail);
      };
      window.addEventListener(MOBILE_BIOMETRIC_LOCK_EVENT, onLockEvent);

      const dispose = installMobileLifecycleHooks({ onResume });
      await flushMicrotasks();

      // 1. First resume fails Face ID: onResume MUST stay blocked.
      appListeners.get("appStateChange")?.({ isActive: false });
      appListeners.get("appStateChange")?.({ isActive: true });
      await flushMicrotasks();
      expect(onResume).not.toHaveBeenCalled();
      expect(lockEvents).toEqual([{ locked: true, error: "Face ID cancelled" }]);

      // 2. Second resume succeeds Face ID: unlocks and runs onResume.
      appListeners.get("appStateChange")?.({ isActive: true });
      await flushMicrotasks();
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(lockEvents).toEqual([{ locked: true, error: "Face ID cancelled" }, { locked: false }]);

      dispose();
      window.removeEventListener(MOBILE_BIOMETRIC_LOCK_EVENT, onLockEvent);
    });

    it("allows foreground resume when biometric lock is enabled on a device without biometric hardware", async () => {
      setBiometricLockEnabled(true);
      const gate = createBiometricResumeGate();
      gate.markBackgrounded();
      expect(gate.isLocked()).toBe(true);
      await expect(gate.ensureUnlocked()).resolves.toEqual({ unlocked: true, skipped: "unavailable" });
      expect(gate.isLocked()).toBe(false);
    });
  });

  describe("notifications, Android channels, Companion/Plans deep links, and push preference sync", () => {
    it("extracts Companion and Plans deep links from push payloads and mobile deep links", () => {
      expect(
        extractPushNotificationDeepLink({
          notification: { data: { hostId: "h-1", companionId: "companion-1" } },
        }),
      ).toBe("ramulus://companion/h-1/companion-1");
      expect(
        extractPushNotificationDeepLink({
          notification: { data: { scheduleId: "sched-9" } },
        }),
      ).toBe("ramulus://plans/sched-9");
      expect(
        extractPushNotificationDeepLink(
          { notification: { data: { hostId: "h-1", companionId: "companion-1" } } },
          "nightly",
        ),
      ).toBe("ramulus-nightly://companion/h-1/companion-1");
      expect(
        extractPushNotificationDeepLink({ notification: { data: { deepLink: "ramulus://plans/sched-9" } } }, "nightly"),
      ).toBeNull();
      expect(
        extractPushNotificationDeepLink(
          { notification: { data: { deepLink: "ramulus-nightly://plans/sched-9" } } },
          "nightly",
        ),
      ).toBe("ramulus-nightly://plans/sched-9");
      expect(parseMobileDeepLink("ramulus://companion/h-1/companion-1")).toEqual({
        url: "ramulus://companion/h-1/companion-1",
        hostId: "h-1",
        companionId: "companion-1",
      });
      expect(parseMobileDeepLink("ramulus://plans/sched-9")).toEqual({
        url: "ramulus://plans/sched-9",
        scheduleId: "sched-9",
      });
    });

    it("syncs locale, mutedEvents, DND, and quietHours when push preferences change", async () => {
      const pushListeners = new Map<string, ListenerFn>();
      setCapacitorBridge(
        {
          PushNotifications: {
            checkPermissions: vi.fn(async () => ({ receive: "granted" })),
            register: vi.fn(async () => {}),
            addListener: vi.fn((event: string, fn: ListenerFn) => {
              pushListeners.set(event, fn);
              return { remove: vi.fn() };
            }),
          },
        },
        "ios",
      );
      const registerPushToken = vi.fn(async () => ({ ok: true }));
      const hostClient: PushRegistrableHostClient = { registerPushToken };
      const bridge = installMobilePushBridge({
        getConnectedHosts: () => [{ hostKey: "h-1", client: hostClient }],
      });
      await flushMicrotasks();
      pushListeners.get("registration")?.({ value: "apns-token-12345678" });
      await flushMicrotasks();
      expect(registerPushToken).toHaveBeenCalledTimes(1);

      await bridge.syncPreferences({
        locale: "zh-CN",
        mutedEvents: ["completed"],
        dndUntil: 1_900_000_000_000,
        quietHours: { enabled: true, start: "22:30", end: "08:00", allowUrgent: true },
      });
      expect(registerPushToken).toHaveBeenCalledTimes(2);
      expect(registerPushToken).toHaveBeenLastCalledWith(
        expect.objectContaining({
          platform: "ios",
          token: "apns-token-12345678",
          locale: "zh-CN",
          mutedEvents: ["completed"],
          dndUntil: 1_900_000_000_000,
          quietHours: { enabled: true, start: "22:30", end: "08:00", allowUrgent: true },
        }),
      );

      // Re-syncing identical preferences is a no-op.
      await bridge.syncPreferences({
        locale: "zh-CN",
        mutedEvents: ["completed"],
        dndUntil: 1_900_000_000_000,
        quietHours: { enabled: true, start: "22:30", end: "08:00", allowUrgent: true },
      });
      expect(registerPushToken).toHaveBeenCalledTimes(2);
      bridge.dispose();
    });

    it("localizes the Android Companion channel while preserving its identifier", async () => {
      const previous = document.documentElement.lang;
      const createChannel = vi.fn();
      const schedule = vi.fn();
      setCapacitorBridge({ LocalNotifications: { createChannel, schedule } }, "android");
      try {
        document.documentElement.lang = "zh-TW";
        await createMobileNotificationsAdapter().notify?.({
          id: "n-companion",
          title: "Ramulus",
          body: "Test",
          priority: "normal",
          companionId: "buddy",
        });
        expect(createChannel).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "ramulus_companion",
            name: "夥伴訊息",
            description: "來自夥伴的主動提醒與回覆",
          }),
        );
        expect(schedule).toHaveBeenCalledWith({
          notifications: [expect.objectContaining({ channelId: "ramulus_companion" })],
        });
      } finally {
        document.documentElement.lang = previous;
      }
    });

    it("supports checkPermission, channelId + ic_stat_ramulus smallIcon, dismissByTag, and badge sync", async () => {
      const checkPermissions = vi.fn(async () => ({ display: "prompt" }));
      const createChannel = vi.fn(async () => {});
      const schedule = vi.fn(async () => {});
      const getDeliveredNotifications = vi.fn(async () => ({
        notifications: [{ id: 42, extra: { tag: "agent:a-1" } }],
      }));
      const removeDeliveredNotifications = vi.fn(async () => {});
      const badgeSet = vi.fn(async () => {});
      const badgeClear = vi.fn(async () => {});

      setCapacitorBridge(
        {
          LocalNotifications: {
            checkPermissions,
            createChannel,
            schedule,
            getDeliveredNotifications,
            removeDeliveredNotifications,
          },
          Badge: { set: badgeSet, clear: badgeClear },
        },
        "android",
      );

      const adapter = createMobileNotificationsAdapter();
      await expect(adapter.checkPermission?.()).resolves.toBe("prompt");
      await adapter.notify?.({
        id: "n-1",
        tag: "agent:a-1",
        title: "Approval needed",
        body: "Run command",
        priority: "urgent",
        agentId: "a-1",
        hostId: "h-1",
        notificationId: "n-1",
      });
      expect(schedule).toHaveBeenCalledWith({
        notifications: [
          expect.objectContaining({
            channelId: "ramulus_approvals",
            smallIcon: "ic_stat_ramulus",
            extra: expect.objectContaining({ tag: "agent:a-1", agentId: "a-1", hostId: "h-1", notificationId: "n-1" }),
          }),
        ],
      });

      await adapter.dismissByTag?.("agent:a-1");
      expect(removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [{ id: 42 }] });

      await adapter.setBadgeCount?.(5);
      expect(badgeSet).toHaveBeenCalledWith({ count: 5 });
      await adapter.setBadgeCount?.(0);
      expect(badgeClear).toHaveBeenCalledTimes(1);
    });
  });

  describe("RamulusNativeChrome direct IME fast-path", () => {
    it("registers and cleans up window.__ramulusImeFrame forwarding subpixel height and easing", () => {
      const received: CustomEventInit[] = [];
      const onInset = (ev: Event) => {
        received.push((ev as CustomEvent).detail);
      };
      window.addEventListener("ramulus:keyboard-inset", onInset);
      setCapacitorBridge({
        RamulusNativeChrome: {
          addListener: vi.fn(async () => ({ remove: vi.fn() })),
          getSafeAreaInsets: vi.fn(async () => ({ top: 0, right: 0, bottom: 0, left: 0 })),
        },
      });
      const dispose = installMobileLifecycleHooks();
      try {
        const fast = (
          window as Window & {
            __ramulusImeFrame?: (h: number, t: number, p: string, d: number, e?: string) => void;
          }
        ).__ramulusImeFrame;
        expect(typeof fast).toBe("function");
        fast?.(312.73, 312.73, "opening", 230, "cubic-bezier(0.05, 0.7, 0.1, 1)");
        expect(received.at(-1)).toMatchObject({
          height: 312.73,
          targetHeight: 312.73,
          phase: "opening",
          durationMs: 230,
          easing: "cubic-bezier(0.05, 0.7, 0.1, 1)",
        });
      } finally {
        dispose();
        window.removeEventListener("ramulus:keyboard-inset", onInset);
      }
      expect((window as Window & { __ramulusImeFrame?: unknown }).__ramulusImeFrame).toBeUndefined();
    });
  });
});
