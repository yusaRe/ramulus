import { type CloudClient, createHostStore, type HostState, type HostStore } from "@ramulus/client";
import type {
  CloudHostDirectoryEntry,
  CloudSandboxAvailability,
  CloudSandboxHost,
  CloudSessionTokens,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { I18nProvider } from "../i18n.tsx";
import { broadcastCloudAuthUpdated, setCloudDirectoryHostsSnapshot } from "../model/use-cloud-account.ts";
import type { WorkbenchPlatform } from "../platform.ts";
import * as platformIO from "../platform-io.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore } from "../state/ui-store.ts";
import { Workbench } from "../Workbench.tsx";
import { CloudSandboxCard, resetCloudSandboxAvailabilityCache } from "./CloudSandboxCard.tsx";

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

function wrapNoHostStore(baseStore: HostStore): HostStore {
  let lastBase: HostState | null = null;
  let lastWrapped: HostState | null = null;
  return {
    ...baseStore,
    getState: () => {
      const cur = baseStore.getState();
      if (cur === lastBase && lastWrapped) return lastWrapped;
      lastBase = cur;
      lastWrapped = {
        ...cur,
        host: null,
        hostSources: [],
        projects: [],
        workspaces: [],
        agents: [],
        connection: "reconnecting",
        connectionError: null,
      };
      return lastWrapped;
    },
  };
}

function createRemotePlatform(overrides?: Partial<WorkbenchPlatform>): WorkbenchPlatform {
  return {
    kind: "web",
    openExternal: vi.fn(),
    remoteHosts: {
      inspect: vi.fn(),
      pair: vi.fn(),
      pairCloudHost: vi.fn(async () => "sb-host-1"),
      pending: () => null,
      pendingRotation: () => null,
      resume: vi.fn(),
      discardPending: vi.fn(),
      rotate: vi.fn(),
    },
    demoMode: {
      active: false,
      enter: vi.fn(),
      exit: vi.fn(),
    },
    ...overrides,
  };
}

function sampleCloudSession(): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "rm_test_access_token",
    refreshToken: "rm_test_refresh_token",
    expiresAt: now + 3_600_000,
    user: {
      id: "u_sandbox_test",
      email: "dev@ramulus.dev",
      emailVerified: true,
      displayName: "Dev",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
    },
    entitlements: {
      accountId: "u_sandbox_test",
      plan: "pro",
      relayTier: "pro",
      relayDailyFrameLimit: 200_000,
      maxOnlineHosts: 5,
      computerLiveRelay: true,
      largeMediaRelay: true,
      cloudSync: true,
      hostedSandbox: true,
      maxCloudSandboxes: 2,
      issuedAt: now,
      expiresAt: now + 86_400_000,
      offlineGraceMs: 7 * 86_400_000,
    },
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.payload.sig",
  };
}

function sampleSandboxHost(): CloudSandboxHost & { hostEntry: CloudHostDirectoryEntry } {
  const now = Date.now();
  const hostEntry: CloudHostDirectoryEntry = {
    hostId: "host-sb-1",
    hostPublicKey: "K".repeat(43),
    dataEpoch: "epoch-sb-1",
    name: "Cloud Sandbox · Starter",
    platform: "linux",
    version: "1.0.0",
    routes: [{ kind: "relay", origin: "wss://relay.ramulus.app", hostPublicKey: "K".repeat(43) }],
    relayEdge: "us-west",
    online: true,
    managedKind: "cloud_sandbox",
    lastSeenAt: now,
    boundAt: now,
  };
  return {
    sandboxId: "sb_1",
    hostId: "host-sb-1",
    name: "Cloud Sandbox · Starter",
    status: "running",
    region: "us",
    template: "starter",
    createdAt: now,
    expiresAt: now + 3_600_000,
    hostEntry,
  };
}

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
});

afterEach(() => {
  cleanup();
  resetCloudSandboxAvailabilityCache();
  broadcastCloudAuthUpdated({ session: null });
  vi.restoreAllMocks();
});

describe("RemoteStartSurface & CloudSandboxCard", () => {
  it("starts locally, installs the PWA, pairs or tries the Demo directly on desktop ramulus.app", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const store = wrapNoHostStore(baseStore);
    const enterDemo = vi.fn();
    const openExternal = vi.fn();
    const prompt = vi.fn(async () => {});
    const stop = vi.fn();
    const watchLocalPairing = vi.fn(() => stop);
    const writeClipboardText = vi.fn(async () => {});
    const platform = createRemotePlatform({
      openExternal,
      webApp: { getState: () => "ready", subscribe: () => () => {}, prompt, watchLocalPairing },
      device: { writeClipboardText },
      demoMode: { active: false, enter: enterDemo, exit: vi.fn() },
    });

    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} />);

      const i18n = createI18n("zh-CN");
      expect(await screen.findByRole("heading", { level: 3, name: i18n.t("remoteStart.heroTitle") })).toBeTruthy();
      expect(screen.getByRole("button", { name: i18n.t("cloudAccount.signInCta") })).toBeTruthy();
      const pair = screen.getByRole("button", { name: i18n.t("remoteStart.pairComputer") });
      expect(document.querySelector(".rs-options > :first-child")).toBe(pair);
      expect(
        Array.from(document.querySelectorAll(".rs-connect > button"), (node) => node.getAttribute("data-act")),
      ).toEqual(["install-web-app", "stage-ramulus-account"]);
      expect(document.body.textContent).not.toContain("本机 Host");

      const repository = screen.getByRole("button", { name: i18n.t("about.githubOpen") });
      expect(repository.closest("details")).toBeNull();
      fireEvent.click(repository);
      expect(openExternal).toHaveBeenLastCalledWith("https://github.com/ramulus-ai/ramulus");

      const cloud = screen.getByRole("region", { name: i18n.t("cloudSandbox.title") });
      const reservation = cloud.querySelector("details")!;
      expect(reservation.open).toBe(false);
      fireEvent.click(reservation.querySelector("summary")!);
      expect(reservation.open).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: i18n.t("cloudSandbox.joinWaitlist") }));
      expect(openExternal).toHaveBeenLastCalledWith("https://ramulus.dev/zh-CN/pricing/#pricing-waitlist");
      const download = document.querySelector<HTMLButtonElement>('[data-act="stage-get-desktop"]');
      expect(download).toBeTruthy();
      fireEvent.click(download!);
      expect(openExternal).toHaveBeenLastCalledWith("https://ramulus.dev/zh-CN/download/");

      const command = "npx --yes --ignore-scripts ramulus-ai pwa --pair";
      expect(screen.getByText(command).closest("details")).toBeNull();
      expect(watchLocalPairing).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: i18n.t("remoteStart.cliCopy") }));
      expect(writeClipboardText).toHaveBeenCalledWith(command);
      await waitFor(() => expect(watchLocalPairing).toHaveBeenCalledTimes(1));
      expect(await screen.findByText(i18n.t("remoteStart.cliCopied"))).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: i18n.t("remoteStart.npmGuide") }));
      expect(openExternal).toHaveBeenLastCalledWith("https://ramulus.dev/zh-CN/docs/getting-started/quickstart/#npm");
      expect(prompt).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: i18n.t("webApp.install") }));
      expect(prompt).toHaveBeenCalledOnce();
      vi.spyOn(platformIO, "copyClientText").mockResolvedValueOnce(false);
      fireEvent.click(screen.getByRole("button", { name: i18n.t("remoteStart.cliCopy") }));
      expect(await screen.findByText(i18n.t("remoteStart.copyManually"))).toBeTruthy();
      await waitFor(() => expect(stop).toHaveBeenCalledOnce());
      fireEvent.copy(screen.getByText(command));
      await waitFor(() => expect(watchLocalPairing).toHaveBeenCalledTimes(3));

      // Trigger interactive browser demo
      const demoBtn = screen.getByRole("button", { name: i18n.t("remoteStart.sampleProject") });
      fireEvent.click(demoBtn);
      expect(enterDemo).toHaveBeenCalledTimes(1);
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("leaves dismissal alone and provides manual instructions when the browser rejects installation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = wrapNoHostStore(createHostStore(client));
    let state: "ready" | "manual" = "ready";
    const prompt = vi.fn(async () => {});
    const platform = createRemotePlatform({
      webApp: { getState: () => state, subscribe: () => () => {}, prompt },
    });
    try {
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} synthetic />);
      const button = await screen.findByRole("button", { name: createI18n("zh-CN").t("webApp.install") });
      const row = () => document.querySelector('[role="dialog"] [data-setting="webApp.install"]');
      fireEvent.click(button);
      await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      expect(row()).toBeNull();
      prompt.mockImplementationOnce(async () => {
        state = "manual";
        throw new Error("prompt unavailable");
      });
      fireEvent.click(button);
      await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
      await vi.dynamicImportSettled();
      await waitFor(() => expect(row()).toBeTruthy(), { timeout: 5_000 });
      expect(row()?.querySelector("button")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("keeps pairing first and account computers in the list after sign-in", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = wrapNoHostStore(createHostStore(client));
    const platform = createRemotePlatform({
      webApp: { getState: () => "manual", subscribe: () => () => {}, prompt: vi.fn() },
    });
    const hosts = ["Studio", "Laptop", "Server"].map((name, i) => ({
      ...sampleSandboxHost().hostEntry,
      hostId: `host-${i}`,
      routes: i === 1 ? [{ kind: "lan" as const, origin: "http://192.168.1.5:14317" }] : [],
      name,
    }));
    try {
      broadcastCloudAuthUpdated({ session: sampleCloudSession() });
      setCloudDirectoryHostsSnapshot(hosts);
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} synthetic />);

      const connect = await screen.findByRole("button", { name: /Laptop/ });
      expect(
        screen.getByRole("button", { name: createI18n("zh-CN").t("cloudAccount.checkNamed", { name: "Studio" }) }),
      ).toBeTruthy();
      expect(document.querySelectorAll(".rs-connect > button")).toHaveLength(2);
      expect(document.querySelector(".rs-options > :first-child")?.getAttribute("data-remote-path")).toBe("pair");
      expect(document.querySelectorAll(".rs-options > [data-act$='cloud-connect']")).toHaveLength(3);
      fireEvent.click(connect);
      await waitFor(() => expect(platform.remoteHosts?.pairCloudHost).toHaveBeenCalledOnce());
      expect(platform.remoteHosts?.pairCloudHost).toHaveBeenCalledWith(
        hosts[1],
        expect.any(String),
        expect.any(String),
      );
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports Cloud Sandbox reservation fallback and live 1-click launch + pairCloudHost + stop", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const toastSpy = vi.fn();
    const overlays = {
      toast: toastSpy,
      openDialog: vi.fn(),
      closeDialog: vi.fn(),
      openPopover: vi.fn(),
      closePopover: vi.fn(),
    };
    const pairCloudHost = vi.fn(async () => "host-sb-1");
    const platform = createRemotePlatform({
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pairCloudHost,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    });
    const fakeShell = {
      host: store,
      ui,
      platform,
      overlays,
      synthetic: false,
      openSettings: vi.fn(),
      openOnboarding: vi.fn(),
      closeOnboarding: vi.fn(),
    } as unknown as Parameters<typeof ShellContext.Provider>[0]["value"];

    const createdSandbox = sampleSandboxHost();
    const createSandbox = vi.fn(async () => createdSandbox);
    const stopSandbox = vi.fn(async () => ({ ok: true as const, sandboxId: "sb_1" }));
    const liveAvailability: CloudSandboxAvailability = {
      available: true,
      regions: ["auto", "us"],
      templates: ["starter", "node"],
      activeSandboxes: [],
    };
    const mockCloudClient = {
      controlPlaneUrl: "https://api.ramulus.app",
      getSandboxAvailability: vi.fn(async () => liveAvailability),
      createSandbox,
      stopSandbox,
    } as unknown as CloudClient;

    try {
      const i18n = createI18n("zh-CN");
      // 1. Reservation state renders cleanly with zero error toasts
      const firstRender = render(
        <I18nProvider i18n={i18n}>
          <ShellContext.Provider value={fakeShell}>
            <CloudSandboxCard
              cloudClient={
                {
                  controlPlaneUrl: "https://api.ramulus.app",
                  getSandboxAvailability: vi.fn(async () => ({ available: false, reason: "coming_soon" as const })),
                } as unknown as CloudClient
              }
            />
          </ShellContext.Provider>
        </I18nProvider>,
      );
      expect(await screen.findByText("云端托管沙箱 Host")).toBeTruthy();
      expect(document.querySelector('[data-cloud-sandbox="reserved"]')).toBeTruthy();
      expect(toastSpy).not.toHaveBeenCalled();
      firstRender.unmount();
      resetCloudSandboxAvailabilityCache();

      // 2. Live availability when signed in -> 1-click launch -> auto pairCloudHost -> stop
      broadcastCloudAuthUpdated({ session: sampleCloudSession() });
      const onConnected = vi.fn();
      render(
        <I18nProvider i18n={i18n}>
          <ShellContext.Provider value={fakeShell}>
            <CloudSandboxCard cloudClient={mockCloudClient} onConnected={onConnected} />
          </ShellContext.Provider>
        </I18nProvider>,
      );

      const launchBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-launch"]');
        expect(el).toBeTruthy();
        return el!;
      });
      fireEvent.click(launchBtn);

      await waitFor(() => {
        expect(createSandbox).toHaveBeenCalledWith("rm_test_access_token", { region: "auto", template: "starter" });
        expect(pairCloudHost).toHaveBeenCalledTimes(1);
        expect(onConnected).toHaveBeenCalledTimes(1);
      });

      // Running sandbox row appears; clicking stop invokes stopSandbox and removes row
      const stopBtn = await screen.findByRole("button", { name: "停止" });
      fireEvent.click(stopBtn);
      await waitFor(() => {
        expect(stopSandbox).toHaveBeenCalledWith("rm_test_access_token", "sb_1");
        expect(document.querySelector('[data-sandbox-id="sb_1"]')).toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("handles sleeping/waking status tags, 1-click Wake & Connect, Sleep, Snapshot, and preview URL pills", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const toastSpy = vi.fn();
    const openExternal = vi.fn();
    const pairCloudHost = vi.fn(async () => "host-sb-1");
    const onConnected = vi.fn();
    const platform = createRemotePlatform({
      openExternal,
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pairCloudHost,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    });
    const fakeShell = {
      host: store,
      ui,
      platform,
      overlays: {
        toast: toastSpy,
        openDialog: vi.fn(),
        closeDialog: vi.fn(),
        openPopover: vi.fn(),
        closePopover: vi.fn(),
      },
      synthetic: false,
      openSettings: vi.fn(),
      openOnboarding: vi.fn(),
      closeOnboarding: vi.fn(),
    } as unknown as Parameters<typeof ShellContext.Provider>[0]["value"];

    const runningHibernating: CloudSandboxHost = {
      ...sampleSandboxHost(),
      mode: "hibernating",
      previewUrls: [{ port: 3000, url: "https://3000-sb.ramulus.app", label: "Preview" }],
    };
    const sleepingSandbox: CloudSandboxHost = {
      ...runningHibernating,
      status: "sleeping",
      hostEntry: null,
    };
    const wakingSandbox: CloudSandboxHost = {
      ...sampleSandboxHost(),
      sandboxId: "sb_waking",
      name: "Waking Sandbox",
      status: "waking",
      mode: "hibernating",
      hostEntry: null,
    };

    const wakeSandbox = vi.fn(async () => runningHibernating);
    const sleepSandbox = vi.fn(async () => sleepingSandbox);
    const createSandboxCheckpoint = vi.fn(async () => ({
      checkpointId: "cp_1",
      sandboxId: "sb_1",
      createdAt: Date.now(),
      status: "ready" as const,
    }));
    const createSandboxPreviewShare = vi.fn(async () => ({
      port: 3000,
      url: "https://3000-sb.preview.ramulus.app/?rm_preview_token=signed_tok",
      shareable: true,
    }));
    const mockCloudClient = {
      controlPlaneUrl: "https://api.ramulus.app",
      getSandboxAvailability: vi.fn(async () => ({
        available: true,
        activeSandboxes: [sleepingSandbox, wakingSandbox],
      })),
      wakeSandbox,
      sleepSandbox,
      createSandboxCheckpoint,
      createSandboxPreviewShare,
      stopSandbox: vi.fn(async () => ({ ok: true })),
    } as unknown as CloudClient;

    try {
      const i18n = createI18n("en");
      broadcastCloudAuthUpdated({ session: sampleCloudSession() });
      render(
        <I18nProvider i18n={i18n}>
          <ShellContext.Provider value={fakeShell}>
            <CloudSandboxCard cloudClient={mockCloudClient} onConnected={onConnected} />
          </ShellContext.Provider>
        </I18nProvider>,
      );

      // 1. Sleeping & waking tags render cleanly
      expect(await screen.findByText("Sleeping")).toBeTruthy();
      expect(document.querySelector('[data-sandbox-status="sleeping"]')).toBeTruthy();
      expect(document.querySelector('[data-sandbox-status="waking"]')).toBeTruthy();
      expect(document.querySelector('[data-act="cloud-sandbox-waking"]')?.hasAttribute("disabled")).toBe(true);

      // 2. Preview URL pill opens external preview URL
      const previewBtn = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-preview"]');
      expect(previewBtn).toBeTruthy();
      fireEvent.click(previewBtn!);
      expect(openExternal).toHaveBeenCalledWith("https://3000-sb.ramulus.app");

      // 3. 1-click Wake & Connect wakes sandbox and auto-pairs via pairCloudHost
      const wakeBtn = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-wake"]');
      expect(wakeBtn).toBeTruthy();
      fireEvent.click(wakeBtn!);
      await waitFor(() => {
        expect(wakeSandbox).toHaveBeenCalledWith("rm_test_access_token", "sb_1");
        expect(pairCloudHost).toHaveBeenCalledTimes(1);
        expect(onConnected).toHaveBeenCalledTimes(1);
      });

      // 4. Snapshot button calls createSandboxCheckpoint and shows confirmation toast
      const snapBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-snapshot"]');
        expect(el).toBeTruthy();
        return el!;
      });
      fireEvent.click(snapBtn);
      await waitFor(() => {
        expect(createSandboxCheckpoint).toHaveBeenCalledWith("rm_test_access_token", "sb_1");
      });

      // 4b. Share Preview button calls createSandboxPreviewShare and opens the signed URL
      const sharePreviewBtn = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-share-preview"]');
      expect(sharePreviewBtn).toBeTruthy();
      fireEvent.click(sharePreviewBtn!);
      await waitFor(() => {
        expect(createSandboxPreviewShare).toHaveBeenCalledWith("rm_test_access_token", "sb_1", { port: 3000 });
        expect(openExternal).toHaveBeenCalledWith("https://3000-sb.preview.ramulus.app/?rm_preview_token=signed_tok");
      });

      // 5. Sleep button on running hibernating sandbox calls sleepSandbox and transitions to sleeping tag
      const sleepBtn = document.querySelector<HTMLButtonElement>('[data-act="cloud-sandbox-sleep"]');
      expect(sleepBtn).toBeTruthy();
      fireEvent.click(sleepBtn!);
      await waitFor(() => {
        expect(sleepSandbox).toHaveBeenCalledWith("rm_test_access_token", "sb_1");
        expect(document.querySelector('[data-sandbox-id="sb_1"] [data-sandbox-status="sleeping"]')).toBeTruthy();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
