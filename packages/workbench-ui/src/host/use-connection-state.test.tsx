import {
  createHostStore,
  type HostSourceSummary,
  type HostState,
  type HostStore,
  SILENT_RECONNECT_GRACE_MS,
} from "@ramulus/client";
import * as releasePolicy from "@ramulus/client/release-policy";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import * as platformIO from "../platform-io.ts";
import * as settingsPages from "../settings/SettingsPages.tsx";
import { outboxStore } from "../state/outbox-store.ts";
import { Workbench } from "../Workbench.tsx";
import { setWindowInactive } from "../workbench/use-now.ts";
import {
  ACTIVE_RETRY_WINDOW_MS,
  buildConnectionGuidance,
  classifyConnectionPhase,
  computeHostFleetSummary,
  sourceDisplayName,
} from "./use-connection-state.ts";

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

function setOnline(online: boolean): void {
  Object.defineProperty(navigator, "onLine", { value: online, configurable: true });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

function createMobileMockPlatform(overrides?: Partial<WorkbenchPlatform>): WorkbenchPlatform {
  return {
    kind: "mobile",
    openExternal: vi.fn(),
    device: {
      scanQrCode: vi.fn(async () => null),
    },
    remoteHosts: {
      inspect: vi.fn(),
      pair: vi.fn(),
      pending: () => null,
      pendingRotation: () => null,
      resume: vi.fn(),
      discardPending: vi.fn(),
      rotate: vi.fn(),
    },
    ...overrides,
  };
}

const EMPTY_EXECUTORS: never[] = [];

function wrapStoreState(
  baseStore: HostStore,
  override: (cur: HostState) => Partial<HostState>,
  recheckSpy = vi.fn(async () => {}),
  connectSpy = vi.fn(async () => {}),
): HostStore & { directory: NonNullable<HostStore["directory"]> } {
  let lastBase: HostState | null = null;
  let lastWrapped: HostState | null = null;
  const project = (): HostState => {
    const cur = baseStore.getState();
    if (cur === lastBase && lastWrapped) return lastWrapped;
    lastBase = cur;
    lastWrapped = { ...cur, ...override(cur) };
    return lastWrapped;
  };
  return {
    ...baseStore,
    getState: project,
    recheck: recheckSpy,
    directory: {
      add: async () => {},
      remove: async () => {},
      connect: connectSpy,
      setMode: async () => {},
      setAlias: async () => {},
      recheck: recheckSpy,
      commandOn: (_key, type, input, commandId) => baseStore.command(type, input, commandId),
      recoverOn: async () => null,
      executors: () => EMPTY_EXECUTORS,
      sourceForWorkspace: () => project().hostSources?.[0],
      sourceForProject: () => project().hostSources?.[0],
    },
  };
}

beforeEach(() => {
  // Mounting the mobile shell must not contact the public policy service in connection tests.
  const read = vi.spyOn(releasePolicy, "readPolicy").mockRejectedValue(new Error("Policy unavailable"));
  return () => read.mockRestore();
});

afterEach(() => {
  cleanup();
  setOnline(true);
  vi.useRealTimers();
});

describe("classifyConnectionPhase & buildConnectionGuidance", () => {
  const i18n = createI18n("zh-CN");
  const t = ((k: string, v?: Record<string, unknown>) => (v ? i18n.t(k, v) : i18n.t(k))) as Parameters<
    typeof buildConnectionGuidance
  >[3];

  const baseLocalCtrl = {
    supported: false,
    localLive: false,
    status: null,
    diagnostics: null,
    loadingStatus: false,
    statusError: null,
    starting: false,
    diagnosing: false,
    recovering: false,
    startError: null,
    activeOperation: null,
    canStart: false,
    canDiagnose: false,
    canRecover: false,
    canRevealLog: false,
    isBlocked: false,
    hasFailure: false,
    startingDetail: null,
    isRuntimeMissing: false,
    isUnmanagedRunning: false,
    describeStatus: () => "",
    describeOccupant: () => null,
    startNow: async () => null,
    diagnoseNow: async () => null,
    recoverNow: async () => null,
    revealLog: async () => false,
    copyDiagnosticSummary: async () => false,
    refreshStatus: () => {},
    recheckConnection: async () => {},
  };

  it("classifies remote-only Web (/remote) with 0 remote hosts as no_host (never reconnecting)", () => {
    const phase = classifyConnectionPhase({
      platformKind: "web",
      isRemoteOnly: true,
      hostSources: [],
      displaySource: undefined,
      displayConn: "reconnecting",
      isRemoteDisplay: true,
      online: true,
      isLoopbackHost: false,
      localSupported: false,
      localStarting: false,
      localStoppedCleanly: false,
      stalled: false,
      manualRetrying: false,
    });
    expect(phase).toBe("no_host");
  });

  it("classifies mobile with 0 remote hosts as no_host (never reconnecting)", () => {
    const phase = classifyConnectionPhase({
      platformKind: "mobile",
      hostSources: [],
      displaySource: undefined,
      displayConn: "reconnecting",
      isRemoteDisplay: true,
      online: true,
      isLoopbackHost: false,
      localSupported: false,
      localStarting: false,
      localStoppedCleanly: false,
      stalled: false,
      manualRetrying: false,
    });
    expect(phase).toBe("no_host");
  });

  it("classifies offline mobile/remote device as device_offline, while desktop loopback stays reachable", () => {
    expect(
      classifyConnectionPhase({
        platformKind: "mobile",
        hostSources: [
          {
            key: "h1",
            reference: "host:h1",
            host: null,
            name: "Studio Mac",
            local: false,
            enabled: true,
            path: null,
            observations: [],
            observedAt: null,
            capabilities: ["read"],
            authorization: null,
            paths: ["lan"],
            mode: "auto",
            connection: "reconnecting",
            error: null,
            rttMs: null,
          },
        ],
        displaySource: undefined,
        displayConn: "reconnecting",
        isRemoteDisplay: true,
        online: false,
        isLoopbackHost: false,
        localSupported: false,
        localStarting: false,
        localStoppedCleanly: false,
        stalled: false,
        manualRetrying: false,
      }),
    ).toBe("device_offline");

    expect(
      classifyConnectionPhase({
        platformKind: "desktop",
        hostSources: undefined,
        displaySource: undefined,
        displayConn: "reconnecting",
        isRemoteDisplay: false,
        online: false,
        isLoopbackHost: true,
        localSupported: false,
        localStarting: false,
        localStoppedCleanly: false,
        stalled: false,
        manualRetrying: false,
      }),
    ).toBe("reconnecting");
  });

  it("transitions sustained reconnecting into calm unreachable and resumes reconnecting on manual retry", () => {
    const base = {
      platformKind: "mobile" as const,
      hostSources: [
        {
          key: "h1",
          reference: "host:h1",
          host: null,
          name: "Studio Mac",
          local: false,
          enabled: true,
          path: null,
          observations: [],
          observedAt: null,
          capabilities: ["read" as const],
          authorization: null,
          paths: ["lan" as const],
          mode: "auto" as const,
          connection: "reconnecting" as const,
          error: null,
          rttMs: null,
        },
      ],
      displaySource: undefined,
      displayConn: "reconnecting" as const,
      isRemoteDisplay: true,
      online: true,
      isLoopbackHost: false,
      localSupported: false,
      localStarting: false,
      localStoppedCleanly: false,
    };

    expect(classifyConnectionPhase({ ...base, stalled: true, manualRetrying: false })).toBe("unreachable");
    expect(classifyConnectionPhase({ ...base, stalled: true, manualRetrying: true })).toBe("reconnecting");
  });

  it("produces LAN-only guidance when unreachable remote Host only has LAN route", () => {
    const lanSource: HostSourceSummary = {
      key: "h1",
      reference: "host:h1",
      host: null,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: null,
      observations: [],
      observedAt: null,
      capabilities: ["read"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "reconnecting",
      error: null,
      rttMs: null,
    };
    const guidance = buildConnectionGuidance(
      {
        phase: "unreachable",
        displayName: "Studio Mac",
        displaySource: lanSource,
        isRemoteDisplay: true,
        localCtrl: baseLocalCtrl,
        hasCachedContent: true,
      },
      "mobile",
      true,
      t,
    );
    expect(guidance?.title).toContain("Studio Mac");
    expect(guidance?.body).toContain("局域网");
    expect(guidance?.note).toContain("已缓存");
    expect(guidance?.primaryAction).toBe("retry");
  });

  it("prefers custom alias in sourceDisplayName and computes accurate multi-Host fleetSummary", () => {
    const mk = (overrides: Partial<HostSourceSummary>): HostSourceSummary => ({
      key: "h",
      reference: "h",
      host: null,
      name: "Mac Studio",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: null,
      capabilities: ["read"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 12,
      ...overrides,
    });

    expect(sourceDisplayName(mk({ alias: "  Studio Desk  " }))).toBe("Studio Desk");
    expect(sourceDisplayName(mk({ alias: "   ", name: "Mac Studio" }))).toBe("Mac Studio");

    const fleet = computeHostFleetSummary(
      [
        mk({ key: "h1", connection: "live", enabled: true }),
        mk({ key: "h2", connection: "reconnecting", enabled: true }),
        mk({ key: "h3", connection: "live", enabled: false }),
        mk({ key: "h4", connection: "unauthorized", enabled: true }),
      ],
      "live",
    );
    expect(fleet).toEqual({ total: 4, online: 1, degraded: 1, paused: 1, unauthorized: 1 });
  });
});

describe("Mobile & Tablet connection guidance UI", () => {
  it("keeps healthy local A selected and remote B quiet during a brief outage while C is live", async () => {
    const base = createHostStore(createFixtureClient({ script: false, latencyMs: 0 }));
    const sources = ["A", "B", "C"].map(
      (key): HostSourceSummary => ({
        key,
        name: `Machine ${key}`,
        reference: key,
        host: null,
        local: key === "A",
        enabled: true,
        path: "lan",
        observations: [],
        observedAt: null,
        capabilities: ["read"],
        authorization: null,
        paths: ["lan"],
        mode: "auto",
        connection: key === "B" ? "reconnecting" : "live",
        silentReconnectGrace: key === "B",
        error: key === "B" ? "Failed to fetch" : null,
        rttMs: null,
      }),
    );
    const store = wrapStoreState(base, () => ({
      hostSources: sources,
      connection: "live",
      connectionError: "fetch failed",
    }));
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} autoOnboard={false} />);
    const tag = await waitFor(() => {
      const element = document.querySelector(".conn-tag");
      expect(element).toBeTruthy();
      return element;
    });
    expect(tag?.getAttribute("data-phase")).toBe("live");
    expect(tag?.textContent).toContain("Machine A");
    expect(tag?.getAttribute("data-tip")).toContain(createI18n("zh-CN").t("conn.live"));
    expect(tag?.textContent).not.toContain("2/3");
    const sibling = document.querySelector('[data-host-key="B"].sb-host-group');
    expect(sibling).toBeTruthy();
    expect(sibling?.querySelector(".sb-host-state, [aria-label*='重试']")).toBeNull();
    expect(sibling?.textContent).not.toContain("Failed to fetch");
    fireEvent.click(tag!);
    expect((await screen.findAllByText("Machine B")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Machine C").length).toBeGreaterThan(0);
  });

  it("guides fresh mobile users with 0 remote hosts instead of spinning '本机 Host · 正在重新连接…'", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const wrappedStore = wrapStoreState(baseStore, () => ({
      host: null,
      hostSources: [],
      projects: [],
      workspaces: [],
      agents: [],
      connection: "reconnecting",
      connectionError: null,
    }));

    try {
      setViewport(390, 844);
      const platform = createMobileMockPlatform();
      const writeClipboardText = vi.fn(async (_text: string) => {});
      platform.device = { ...platform.device, writeClipboardText };
      render(<Workbench store={wrappedStore} platform={platform} storageKey={null} autoOnboard={false} />);

      // Mobile Workbench Hub displays warm guided connect card, no dead "+ 新建 Agent" FAB, and no spinner
      const heroTitle = createI18n("zh-CN").t("remoteStart.heroTitle");
      expect(await screen.findByRole("heading", { level: 2, name: heroTitle })).toBeTruthy();
      expect(document.querySelector(".mob-nohost-card")).toBeTruthy();
      expect(document.querySelector(".mob-fab")).toBeNull();
      expect(document.body.textContent).not.toContain("正在重新连接");
      expect(document.body.textContent).not.toContain("本机 Host");

      const releases = "https://ramulus.dev/zh-CN/download/";
      const i18n = createI18n("zh-CN");
      const hub = within(screen.getByRole("region", { name: heroTitle }));
      expect(document.querySelector(".mob-nohost-card .rs-options > :first-child")?.getAttribute("data-act")).toBe(
        "pair-remote-host",
      );
      expect(hub.queryByText(/npx --yes/)).toBeNull();
      fireEvent.click(hub.getByRole("button", { name: i18n.t("about.githubOpen") }));
      expect(platform.openExternal).toHaveBeenCalledWith("https://github.com/ramulus-ai/ramulus");
      fireEvent.click(hub.getByRole("button", { name: i18n.t("remoteStart.downloadDesktop") }));
      expect(platform.openExternal).toHaveBeenCalledWith(releases);
      const copy = hub.getByRole("button", { name: i18n.t("remoteStart.copyDesktopLink") });
      const clipboard = vi.spyOn(platformIO, "copyClientText").mockResolvedValueOnce(false);
      try {
        fireEvent.click(copy);
        expect(await screen.findByText(i18n.t("common.copyFailed"))).toBeTruthy();
        expect(screen.queryByText(i18n.t("remoteStart.desktopLinkCopied"))).toBeNull();
        fireEvent.click(copy);
        expect(await screen.findByText(i18n.t("remoteStart.desktopLinkCopied"))).toBeTruthy();
        expect(writeClipboardText).toHaveBeenCalledWith(releases);
      } finally {
        clipboard.mockRestore();
      }

      // Switching to Companion tab shows calm "尚未连接 Host" pill with NO spinner; tapping opens guided bottom sheet
      fireEvent.click(screen.getByRole("button", { name: "伙伴" }));
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      await screen.findByRole("region", { name: "伙伴" });
      const tag = await waitFor(() => document.querySelector<HTMLButtonElement>(".conn-tag"));
      expect(tag).toBeTruthy();
      expect(tag?.dataset.phase).toBe("no_host");
      expect(tag?.querySelector(".spin")).toBeNull();
      expect(tag?.textContent).toContain("尚未连接 Host");
      expect(document.querySelector(".mob-companion-inbox .mob-nohost-card")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "创建新伙伴" })).toBeNull();

      fireEvent.click(tag as HTMLButtonElement);
      const pop = await waitFor(() => document.querySelector<HTMLElement>(".pop.conn-pop"));
      expect(pop).toBeTruthy();
      expect(pop?.textContent).toContain("连接你的电脑 Host");
      expect(pop?.textContent).not.toContain("本机 Host");

      // Navigating to Settings › My Hosts via the sheet renders the mobile first-Host card (not fake Local Host)
      const preload = vi.spyOn(settingsPages, "preloadSettingsPage");
      try {
        fireEvent.click(screen.getByRole("button", { name: /本机与连接|我的 Host/ }));
        expect(preload).toHaveBeenCalledWith("host");
      } finally {
        preload.mockRestore();
      }
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(await screen.findByText("连接你的第一台电脑 Host")).toBeTruthy();
      expect(document.querySelector(".hostpick")).toBeNull();
      // Mobile hides local-only "Device pairing" (peers) page from Settings navigation
      expect(screen.queryByRole("button", { name: "设备配对" })).toBeNull();
      expect(screen.queryByRole("button", { name: "被其他设备连接" })).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it.each(["reconnecting", "unauthorized", "live"] as const)(
    "only offers the empty Companion wizard after a live directory (%s)",
    async (connection) => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const base = createHostStore(client, { treeCacheKey: null });
      const store = wrapStoreState(base, () => ({
        host: null,
        allCompanions: [],
        companions: [],
        connection,
        hostSources: [
          {
            key: "host-inbox",
            reference: "host:inbox",
            host: null,
            name: "Studio",
            local: false,
            enabled: true,
            path: connection === "live" ? "lan" : null,
            observations: [],
            observedAt: Date.now(),
            capabilities: ["read", "operate"],
            authorization: null,
            paths: ["lan"],
            mode: "auto",
            connection,
            error: null,
            rttMs: null,
          },
        ],
      }));
      try {
        setViewport(390, 844);
        render(<Workbench store={store} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />);
        fireEvent.click(await screen.findByRole("button", { name: "伙伴" }));
        fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
        const inbox = await screen.findByRole("region", { name: "伙伴" });
        if (connection === "live") {
          expect(await within(inbox).findByRole("button", { name: "开始创建伙伴" })).toBeTruthy();
        } else {
          expect(inbox.querySelector(".mob-conn-banner,.surface-pending")).toBeTruthy();
          expect(inbox.querySelector(".companion-sanctuary")).toBeNull();
          expect(screen.queryByRole("button", { name: "创建新伙伴" })).toBeNull();
        }
      } finally {
        setViewport(width, height);
        base.stop();
        client.dispose();
      }
    },
  );

  it("hides floating ConnectionTag on mobile when remote Host is live and healthy", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const liveRemote: HostSourceSummary = {
      key: "host-studio",
      reference: "host:studio",
      host: { id: "host-studio", name: "Studio Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan", "relay"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 12,
    };
    const wrappedStore = wrapStoreState(baseStore, () => ({
      host: liveRemote.host,
      hostSources: [liveRemote],
      connection: "live",
      connectionError: null,
    }));

    try {
      setViewport(390, 844);
      render(
        <Workbench store={wrappedStore} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));

      // The inbox keeps a healthy remote Host in its header without a floating status pill.
      fireEvent.click(screen.getByRole("button", { name: "伙伴" }));
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      await screen.findByRole("region", { name: "伙伴" });
      await waitFor(() => expect(document.querySelector(".stage")).toBeTruthy());
      expect(document.querySelector(".stage > .conn-tag")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it.each([null, "Disconnected from Host"])("starts retry time on return (%s)", async (error) => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const base = createHostStore(client);
    const store = wrapStoreState(base, () => ({
      connection: "reconnecting",
      connectionError: error,
      silentReconnectGrace: true,
    }));
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />);
      const phase = () => document.querySelector<HTMLElement>('[data-act="host-connection"]')?.dataset.phase;
      expect(phase()).toBe("reconnecting");
      await act(async () => {
        vi.advanceTimersByTime(ACTIVE_RETRY_WINDOW_MS + 5000);
      });
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(phase()).toBe("reconnecting");
      await act(async () => {
        vi.advanceTimersByTime(ACTIVE_RETRY_WINDOW_MS + 1);
      });
      expect(phase()).toBe("unreachable");
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
      setViewport(prevW, prevH);
      base.stop();
      client.dispose();
    }
  });

  it("stops endless reconnecting spinner after sustained failure on mobile and surfaces calm unreachable banner with LAN guidance", async () => {
    vi.useFakeTimers();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const recheckSpy = vi.fn(async () => {});
    const lanOfflineSource: HostSourceSummary = {
      key: "host-studio",
      reference: "host:studio",
      host: null,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "reconnecting",
      error: "fetch failed",
      rttMs: null,
    };
    const wrappedStore = wrapStoreState(
      baseStore,
      () => ({
        host: null,
        hostSources: [lanOfflineSource],
        projects: [],
        workspaces: [],
        agents: [],
        connection: "reconnecting",
        connectionError: "fetch failed",
      }),
      recheckSpy,
    );

    try {
      setViewport(390, 844);
      render(
        <Workbench store={wrappedStore} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );

      // Immediately after drop, banner is hidden during grace period (no flash on cellular blip)
      expect(document.querySelector(".mob-conn-banner")).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(SILENT_RECONNECT_GRACE_MS - 1);
      });
      expect(document.querySelector(".mob-conn-banner")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      const activeBanner = document.querySelector<HTMLElement>(".mob-conn-banner");
      expect(activeBanner?.dataset.phase).toBe("reconnecting");
      expect(activeBanner?.querySelector(".spin")).toBeTruthy();

      // After ACTIVE_RETRY_WINDOW_MS: stops spinning and settles calmly into unreachable with Retry CTA
      await act(async () => {
        vi.advanceTimersByTime(ACTIVE_RETRY_WINDOW_MS + 100);
      });
      const calmBanner = document.querySelector<HTMLElement>(".mob-conn-banner");
      expect(calmBanner?.dataset.phase).toBe("unreachable");
      expect(calmBanner?.querySelector(".mob-conn-banner-ic .spin")).toBeNull();
      expect(calmBanner?.textContent).toContain("暂时无法连接到 Studio Mac");

      // Opening the Connection Sheet shows tailored LAN-only troubleshooting guidance
      fireEvent.click(calmBanner?.querySelector(".mob-conn-banner-main") as HTMLButtonElement);
      const pop = document.querySelector<HTMLElement>(".pop.conn-pop");
      expect(pop?.textContent).toContain("局域网");

      const tipsToggle = screen.getByRole("switch", { name: "显示连接提示" });
      expect(tipsToggle.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(tipsToggle);
      expect(tipsToggle.getAttribute("aria-checked")).toBe("false");
      expect(pop?.querySelector(".conn-pop-guide")).toBeNull();
      expect(pop?.textContent).toContain("Studio Mac");
      fireEvent.click(tipsToggle);
      expect(pop?.querySelector(".conn-pop-guide")?.textContent).toContain("局域网");

      // Tapping Retry calls directory.recheck manually
      const retryBtn = pop?.querySelector<HTMLButtonElement>(".conn-pop-head button");
      expect(retryBtn).toBeTruthy();
      await act(async () => {
        fireEvent.click(retryBtn as HTMLButtonElement);
      });
      expect(recheckSpy).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("uses the active tablet Host's live Tailscale session even when the WebView reports offline", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client);
    const cached = await client.snapshot();
    const remote: HostSourceSummary = {
      key: cached.host.id,
      reference: "host:studio",
      host: cached.host,
      name: cached.host.name,
      local: false,
      enabled: true,
      path: "tailscale",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read"],
      authorization: null,
      paths: ["tailscale", "relay"],
      mode: "auto",
      lanAccess: "not_granted",
      connection: "live",
      error: null,
      rttMs: 30,
    };
    const store = wrapStoreState(baseStore, () => ({
      host: cached.host,
      hostSources: [remote],
      connection: "live",
    }));
    try {
      setViewport(820, 1180);
      setOnline(false);
      render(<Workbench store={store} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />);
      const tag = await waitFor(() => {
        const tag = document.querySelector<HTMLButtonElement>(".topbar .conn-tag");
        expect(tag?.dataset.phase).toBe("live");
        return tag!;
      });
      expect(tag.dataset.tip).toContain("Tailscale");
      fireEvent.click(tag);
      const pop = await waitFor(() => {
        const pop = document.querySelector(".pop.conn-pop");
        expect(pop?.querySelector(".conn-live-path")?.textContent).toContain("Tailscale");
        return pop!;
      });
      expect(pop.querySelector(".conn-pop-guide")).toBeNull();
      expect(pop.textContent).not.toContain(createI18n("zh-CN").t("conn.guide.offlineBody"));
      expect(pop.textContent).toContain(createI18n("zh-CN").t("host.detail.lanNotGranted"));
    } finally {
      setOnline(true);
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("shows calm device_offline state with zero spinner when phone loses network", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const remoteSource: HostSourceSummary = {
      key: "host-studio",
      reference: "host:studio",
      host: null,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read"],
      authorization: null,
      paths: ["lan", "relay"],
      mode: "auto",
      connection: "reconnecting",
      error: null,
      rttMs: null,
    };
    const wrappedStore = wrapStoreState(baseStore, () => ({
      host: null,
      hostSources: [remoteSource],
      connection: "reconnecting",
      connectionError: null,
    }));

    try {
      setOnline(false);
      setViewport(390, 844);
      render(
        <Workbench store={wrappedStore} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );

      const banner = await waitFor(() => document.querySelector<HTMLElement>(".mob-conn-banner"));
      expect(banner?.dataset.phase).toBe("device_offline");
      expect(banner?.querySelector(".mob-conn-banner-ic .spin")).toBeNull();
      expect(banner?.textContent).toContain("当前设备网络已离线");
    } finally {
      setOnline(true);
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps live LAN content and the mobile header consistent when the WebView reports offline", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client);
    const cached = await client.snapshot();
    const remoteSource: HostSourceSummary = {
      key: cached.host.id,
      reference: "host:studio",
      host: cached.host,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 30,
    };
    const store = wrapStoreState(baseStore, () => ({
      host: cached.host,
      hostSources: [remoteSource],
      projects: cached.projects,
      workspaces: cached.workspaces,
      agents: cached.agents,
      connection: "live",
    }));

    try {
      setViewport(390, 844);
      const { container } = render(
        <Workbench store={store} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );
      const button = container.querySelector<HTMLElement>('[data-act="host-connection"]');
      const list = container.querySelector(".mob-card-list");
      expect(button?.dataset.phase).toBe("live");
      expect(list?.firstElementChild).toBeTruthy();

      await act(async () => setOnline(false));
      expect(button?.dataset.phase).toBe("live");
      expect(button?.querySelector(".mob-host-btn-meta")).toBeNull();
      expect(container.querySelector('[data-act="host-connection"]')).toBe(button);
      expect(container.querySelector(".mob-card-list")).toBe(list);
      expect(container.querySelector(".mob-conn-banner")).toBeNull();

      await act(async () => setOnline(true));
      fireEvent.click(container.querySelector<HTMLButtonElement>(".mob-agent-main")!);
      const detail = '.mob-top[data-mode="detail"] [data-act="host-connection"]';
      const control = container.querySelector<HTMLButtonElement>(detail);
      expect(control?.dataset.phase).toBe("live");
      const title = container.querySelector(".mob-title-btn");
      const thread = await waitFor(() => {
        const view = container.querySelector(".conv");
        expect(view).toBeTruthy();
        return view;
      });
      await act(async () => setOnline(false));
      expect(container.querySelector(detail)).toBe(control);
      expect(control?.dataset.phase).toBe("live");
      expect(title?.textContent).not.toContain(createI18n("zh-CN").t("conn.deviceOffline"));
      expect(container.querySelector(".stage > .conn-tag")).toBeNull();
      expect(container.querySelector(".mob-title-btn")).toBe(title);
      expect(container.querySelector(".mob-title-btn button")).toBeNull();
      fireEvent.click(control!);
      await waitFor(() => expect(document.querySelector(".pop.conn-pop")).toBeTruthy());
      await act(async () => setOnline(true));
      expect(control?.dataset.phase).toBe("live");
      expect(title?.textContent).not.toContain(createI18n("zh-CN").t("conn.deviceOffline"));
      expect(container.querySelector(".conv")).toBe(thread);
    } finally {
      setOnline(true);
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("shows one-tap Re-pair CTA when mobile remote Host grant is unauthorized", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const unauthSource: HostSourceSummary = {
      key: "host-studio",
      reference: "host:studio",
      host: null,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "unauthorized",
      error: "Unauthorized",
      rttMs: null,
    };
    const wrappedStore = wrapStoreState(baseStore, () => ({
      host: null,
      hostSources: [unauthSource],
      connection: "unauthorized",
      connectionError: "Unauthorized",
    }));

    try {
      setViewport(390, 844);
      render(
        <Workbench store={wrappedStore} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );

      const banner = await waitFor(() => document.querySelector<HTMLElement>(".mob-conn-banner"));
      expect(banner?.dataset.phase).toBe("unauthorized");
      expect(banner?.querySelector(".spin")).toBeNull();
      expect(banner?.textContent).toContain("重新配对");

      // Opening the Connection Sheet shows per-row Re-pair button and tapping the Host row opens Settings › Host Detail Sheet
      fireEvent.click(banner?.querySelector(".mob-conn-banner-main") as HTMLButtonElement);
      const pop = await waitFor(() => document.querySelector<HTMLElement>(".pop.conn-pop"));
      expect(pop?.querySelector(".conn-pop-row-acts button")?.textContent).toContain("重新配对");
      const remove = vi.spyOn(wrappedStore.directory, "remove");
      const forget = screen.getByRole("button", { name: "移除 Studio Mac" });
      fireEvent.click(forget);
      const confirmation = await screen.findByRole("dialog", { name: "移除 Studio Mac" });
      fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
      expect(remove).not.toHaveBeenCalled();
      fireEvent.click(forget);
      const confirmAgain = await screen.findByRole("dialog", { name: "移除 Studio Mac" });
      fireEvent.click(within(confirmAgain).getByRole("button", { name: "移除 Host" }));
      await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("host-studio"));

      fireEvent.click(pop?.querySelector(".conn-pop-row-main") as HTMLButtonElement);
      const detailSheet = await screen.findByRole("dialog", { name: "Studio Mac" });
      expect(detailSheet.classList.contains("host-detail-sheet")).toBe(true);
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps Tablet topbar ConnectionTag mounted without flickering across connecting <-> reconnecting toggles", async () => {
    vi.useFakeTimers();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    let phaseToggle: "connecting" | "reconnecting" = "connecting";
    const listeners = new Set<() => void>();
    const stableHost = {
      id: "local",
      name: "Studio Mac",
      kind: "local" as const,
      status: "online" as const,
      version: "1.0.0",
    };
    let cachedBase: HostState | null = null;
    let cachedPhase: "connecting" | "reconnecting" | null = null;
    let cachedState: HostState | null = null;
    const wrappedStore: HostStore = {
      ...baseStore,
      getState: () => {
        const cur = baseStore.getState();
        if (cur === cachedBase && phaseToggle === cachedPhase && cachedState) return cachedState;
        cachedBase = cur;
        cachedPhase = phaseToggle;
        cachedState = {
          ...cur,
          host: stableHost,
          connection: phaseToggle,
          connectionError: null,
        };
        return cachedState;
      },
      subscribe: (l) => {
        listeners.add(l);
        const unsub = baseStore.subscribe(l);
        return () => {
          listeners.delete(l);
          unsub();
        };
      },
      subscribeTree: (l) => {
        listeners.add(l);
        const unsub = baseStore.subscribeTree?.(l);
        return () => {
          listeners.delete(l);
          unsub?.();
        };
      },
    };
    const emitToggle = (next: "connecting" | "reconnecting") => {
      phaseToggle = next;
      for (const l of listeners) l();
    };

    try {
      setViewport(820, 1180);
      render(<Workbench store={wrappedStore} platform={webPlatform()} storageKey={null} autoOnboard={false} />);

      await act(async () => {
        vi.advanceTimersByTime(SILENT_RECONNECT_GRACE_MS + 50);
      });
      const firstTag = document.querySelector<HTMLButtonElement>(".topbar .conn-tag");
      expect(firstTag).toBeTruthy();

      // Toggle connecting -> reconnecting -> connecting: the pill must stay mounted with zero bounce
      await act(async () => {
        emitToggle("reconnecting");
      });
      expect(document.querySelector<HTMLButtonElement>(".topbar .conn-tag")).toBe(firstTag);

      await act(async () => {
        emitToggle("connecting");
      });
      expect(document.querySelector<HTMLButtonElement>(".topbar .conn-tag")).toBe(firstTag);
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps a hidden Desktop window quiet even if a transport error precedes the visibility event", async () => {
    vi.useFakeTimers();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const base = createHostStore(client);
    const store = wrapStoreState(base, () => ({
      connection: "reconnecting",
      connectionError: "Failed to fetch",
      silentReconnectGrace: true,
    }));
    const status = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      localHost: { status, review: vi.fn(), apply: vi.fn(), operation: vi.fn() },
    };
    try {
      setWindowInactive(true);
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_RETRY_WINDOW_MS + 100);
      });
      expect(status).not.toHaveBeenCalled();
      act(() => setWindowInactive(false));
      expect(status).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".local-host-banner, .conn-tag")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_RETRY_WINDOW_MS);
      });
      expect(document.querySelector<HTMLElement>(".conn-tag")?.dataset.phase).toBe("unreachable");
    } finally {
      setWindowInactive(false);
      vi.useRealTimers();
      base.stop();
      client.dispose();
    }
  });

  it("does not infer a crash when a warm Desktop sees a closed service during automatic recovery", async () => {
    vi.useFakeTimers();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const base = createHostStore(client);
    const store = wrapStoreState(base, (cur) => ({
      connection: "reconnecting",
      connectionError: "Failed to fetch",
      host: cur.host ?? { id: "h", name: "Studio", kind: "local", status: "online", version: "1" },
    }));
    const status = vi.fn(async () => ({
      state: "closed" as const,
      connection: "unreachable" as const,
      startup: "allowed" as const,
      home: "/test",
      baseUrl: "http://127.0.0.1:4317",
      observedAt: Date.now(),
      instance: null,
      candidate: { entry: "/app/host.mjs", revision: "rev-1" },
      actions: ["start" as const],
      operation: null,
      message: null,
    }));
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      localHost: { status, review: vi.fn(), apply: vi.fn(), operation: vi.fn() },
    };
    try {
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(document.querySelector(".local-host-banner,.conn-tag")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS);
      });
      const tag = document.querySelector<HTMLElement>(".conn-tag");
      expect(tag?.dataset.phase).toBe("reconnecting");
      expect(tag?.dataset.tip).not.toMatch(/异常|中断|失败|Failed to fetch/);
      expect(status).toHaveBeenCalledTimes(2);
      expect(document.querySelector(".local-host-banner")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_RETRY_WINDOW_MS);
      });
      expect(tag?.dataset.phase).toBe("local_stopped");
      expect(document.querySelector(".local-host-banner")).toBeNull();
      fireEvent.click(tag!);
      expect(document.querySelector(".conn-pop")?.textContent).toContain("一键启动");
      expect(document.querySelector(".conn-pop")?.textContent).not.toMatch(/异常中断|意外退出/);
    } finally {
      base.stop();
      client.dispose();
    }
  });

  it("rechecks an inconclusive local observation before offering recovery", async () => {
    vi.useFakeTimers();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const base = createHostStore(client);
    const store = wrapStoreState(base, () => ({
      connection: "reconnecting",
      connectionError: "fetch failed",
      host: null,
      workspaces: [],
      agents: [],
    }));
    const status = vi.fn(async () => ({
      state: "unconfirmed" as const,
      connection: "unreachable" as const,
      startup: "allowed" as const,
      home: "/test",
      baseUrl: "http://127.0.0.1:4317",
      observedAt: Date.now(),
      instance: null,
      candidate: { entry: "/app/host.mjs", revision: "rev-1" },
      actions: [],
      operation: null,
      message: null,
      diagnostics: {
        issue: "stale_lock" as const,
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: null,
        suggestedPort: null,
        buildOutdated: false,
        recentLogs: [],
        recoveryOptions: [],
        summary: null,
      },
    }));
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      localHost: {
        status,
        review: vi.fn(),
        apply: vi.fn(),
        operation: vi.fn(),
      },
    };
    try {
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard={false} />);
      const phase = () => document.querySelector<HTMLElement>(".stage-empty")?.dataset.localHostPhase;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(status).toHaveBeenCalledOnce();
      expect(phase()).toBe("reconnecting");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS - 1_600);
      });
      expect(status).toHaveBeenCalledTimes(2);
      expect(phase()).toBe("reconnecting");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_RETRY_WINDOW_MS - SILENT_RECONNECT_GRACE_MS);
      });
      expect(phase()).toBe("local_blocked");
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      base.stop();
      client.dispose();
    }
  });

  it("surfaces local_blocked port conflict recovery directly in topbar pill, popover, and StageEmptyPane", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const blockedStatus = {
      state: "unconfirmed" as const,
      startup: "allowed" as const,
      connection: "unreachable" as const,
      home: "/Users/test/.ramulus",
      baseUrl: "http://127.0.0.1:4317",
      observedAt: Date.now(),
      instance: null,
      candidate: { entry: "/app/host.mjs", revision: "rev-1" },
      actions: [] as ("start" | "stop" | "restart")[],
      operation: null,
      message: "The service at this address could not be authenticated with this product home",
      diagnostics: {
        issue: "port_conflict_ramulus" as const,
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: {
          pid: 54037,
          processName: "node",
          command: "node host.mjs --port 4317",
          isRamulusHost: true,
          ramulusHome: "/Users/test/.ramulus-workbench",
          supervisorPid: 53534,
          sameHome: false,
          sameUser: true,
        },
        suggestedPort: 4318,
        buildOutdated: false,
        recentLogs: ["[host] EADDRINUSE 127.0.0.1:4317"],
        recoveryOptions: [
          { strategy: "switch_port" as const, recommended: true, port: 4318 },
          { strategy: "takeover_port" as const, requiresConfirm: true, targetPid: 53534 },
        ],
        summary: "Port 4317 is used by another Ramulus Host (/Users/test/.ramulus-workbench) PID 54037.",
      },
    };
    const recoverSpy = vi.fn(async (req: { strategy: string; port?: number }) => ({
      ok: true,
      strategy: req.strategy as "switch_port",
      baseUrl: "http://127.0.0.1:4318",
      previousBaseUrl: "http://127.0.0.1:4317",
      operation: null,
      status: {
        ...blockedStatus,
        state: "running" as const,
        connection: "connected" as const,
        baseUrl: "http://127.0.0.1:4318",
      },
      message: null,
    }));
    const diagnoseSpy = vi.fn(async () => blockedStatus);
    const desktopMock: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      localHost: {
        status: async () => blockedStatus,
        diagnose: diagnoseSpy,
        recover: recoverSpy,
        revealLog: async () => true,
        review: async () => {
          throw new Error("not expected");
        },
        apply: async () => {
          throw new Error("not expected");
        },
        operation: async () => null,
      },
    };
    const wrappedStore = wrapStoreState(baseStore, () => ({
      host: null,
      hostSources: [
        {
          key: "local",
          reference: "local",
          host: null,
          name: "本机 Host",
          local: true,
          enabled: true,
          path: null,
          observations: [],
          observedAt: null,
          capabilities: ["read"],
          authorization: null,
          paths: [],
          mode: "auto",
          connection: "reconnecting",
          error: "local_host_unavailable",
          rttMs: null,
        },
      ],
      workspaces: [],
      agents: [],
      connection: "reconnecting",
      connectionError: "local_host_unavailable",
    }));

    try {
      setViewport(1440, 900);
      render(<Workbench store={wrappedStore} platform={desktopMock} storageKey={null} autoOnboard={false} />);

      // Topbar pill shows exact port conflict status with zero endless spinner.
      const tag = await waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>(".conn-tag");
        expect(btn?.dataset.phase).toBe("local_blocked");
        return btn!;
      });
      expect(tag.textContent).toContain("端口 4317 被占用");
      expect(tag.querySelector(".spin")).toBeNull();

      // StageEmptyPane replaces dead empty group with actionable recovery CTA.
      const stageEmpty = document.querySelector<HTMLElement>(".stage-empty");
      expect(stageEmpty?.dataset.localHostPhase).toBe("local_blocked");
      expect(stageEmpty?.textContent).toContain("本机 Host 启动受阻，可一键恢复");
      expect(stageEmpty?.textContent).toContain("/Users/test/.ramulus-workbench");

      // Opening ConnectionPopover reveals occupant + 1-click free port button.
      fireEvent.click(tag);
      const switchBtn = await waitFor(() => {
        const pop = document.querySelector<HTMLElement>(".pop.conn-pop");
        if (!pop) throw new Error("Connection popover has not opened");
        expect(pop.textContent).toContain("PID 54037");
        return within(pop).getByRole("button", { name: /换用空闲端口 4318 启动/ });
      });
      fireEvent.click(switchBtn);
      await waitFor(() => expect(recoverSpy).toHaveBeenCalledWith({ strategy: "switch_port", port: 4318 }));
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("shows accurate protocol compatibility guidance on fatal decode error instead of Wi-Fi advice", () => {
    const i18nEn = createI18n("en");
    const tEn = ((k: string, v?: Record<string, unknown>) => (v ? i18nEn.t(k, v) : i18nEn.t(k))) as Parameters<
      typeof buildConnectionGuidance
    >[3];
    const guidance = buildConnectionGuidance(
      {
        phase: "unreachable",
        displayName: "Studio Mac",
        displaySource: undefined,
        isRemoteDisplay: true,
        localCtrl: {
          supported: false,
          localLive: false,
          status: null,
          diagnostics: null,
          loadingStatus: false,
          statusError: null,
          starting: false,
          diagnosing: false,
          recovering: false,
          startError: null,
          activeOperation: null,
          canStart: false,
          canDiagnose: false,
          canRecover: false,
          canRevealLog: false,
          isBlocked: false,
          hasFailure: false,
          startingDetail: null,
          isRuntimeMissing: false,
          isUnmanagedRunning: false,
          describeStatus: () => "",
          describeOccupant: () => null,
          startNow: async () => null,
          diagnoseNow: async () => null,
          recoverNow: async () => null,
          revealLog: async () => false,
          copyDiagnosticSummary: async () => false,
          refreshStatus: () => {},
          recheckConnection: async () => {},
        },
        hasCachedContent: true,
        rawError: "Host protocol decode failed (snapshot · host.id): expected string",
      },
      "desktop",
      true,
      tEn,
    );
    expect(guidance?.title).toBe("Incompatible data from Studio Mac");
    expect(guidance?.body).toContain("Host is reachable, but its response could not be decoded");
    expect(guidance?.primaryAction).toBe("retry");
  });

  it("keeps the Workbench live and renders a dismissible sync warning notice with Disclosure details in ConnectionPopover", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient();
    const baseStore = createHostStore(client, { treeCacheKey: null });
    baseStore.start();
    const dismissSpy = vi.fn();
    const wrappedStore: HostStore = {
      ...wrapStoreState(baseStore, (raw) => ({
        ...raw,
        connection: "live",
        connectionError: null,
        syncWarnings: [
          {
            id: "snapshot:assignments:blockerDetail.tool:quarantined_record",
            scope: "snapshot",
            slice: "assignments",
            recordId: "asgn-9",
            path: "blockerDetail.tool",
            code: "too_big",
            message: "blockerDetail.tool: expected <=160 characters",
            action: "quarantined_record",
            count: 2,
            firstSeenAt: 1000,
            lastSeenAt: 2000,
          },
        ],
      })),
      dismissSyncWarnings: dismissSpy,
    };

    try {
      setViewport(1440, 900);
      render(<Workbench store={wrappedStore} platform={webPlatform()} storageKey={null} autoOnboard={false} />);

      const tag = await waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>(".conn-tag");
        if (!btn) throw new Error("Connection tag not rendered");
        expect(btn.dataset.conn).toBe("live");
        return btn;
      });
      fireEvent.click(tag);

      const warnBox = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('.conn-pop-guide[data-phase="sync_warn"]');
        if (!el) throw new Error("Sync warning box not rendered yet");
        return el;
      });
      expect(warnBox.textContent).toContain("2");
      expect(warnBox.querySelector("details.rm-disc")).not.toBeNull();
      expect(warnBox.textContent).toContain("assignments.blockerDetail.tool");

      const dismissBtn = within(warnBox).getByRole("button", { name: /知道了|Dismiss/ });
      fireEvent.click(dismissBtn);
      expect(dismissSpy).toHaveBeenCalledTimes(1);
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("classifies failed/crashed local Host as local_failed distinct from operator local_stopped", () => {
    const i18nZh = createI18n("zh-CN");
    const tZh = ((k: string, v?: Record<string, unknown>) => (v ? i18nZh.t(k, v) : i18nZh.t(k))) as Parameters<
      typeof buildConnectionGuidance
    >[3];
    expect(
      classifyConnectionPhase({
        platformKind: "desktop",
        hostSources: undefined,
        displaySource: undefined,
        displayConn: "reconnecting",
        isRemoteDisplay: false,
        online: true,
        isLoopbackHost: true,
        localSupported: true,
        localStarting: false,
        localBlocked: false,
        localFailed: true,
        localStoppedCleanly: false,
        stalled: false,
        manualRetrying: false,
      }),
    ).toBe("local_failed");

    const guidance = buildConnectionGuidance(
      {
        phase: "local_failed",
        displayName: "This Mac",
        displaySource: undefined,
        isRemoteDisplay: false,
        localCtrl: {
          supported: true,
          localLive: false,
          status: null,
          diagnostics: null,
          loadingStatus: false,
          statusError: null,
          starting: false,
          diagnosing: false,
          recovering: false,
          startError: null,
          activeOperation: null,
          canStart: true,
          canDiagnose: true,
          canRecover: true,
          canRevealLog: true,
          isBlocked: false,
          hasFailure: true,
          startingDetail: null,
          isRuntimeMissing: false,
          isUnmanagedRunning: false,
          describeStatus: () => "The replacement Host exited before it was confirmed ready",
          describeOccupant: () => null,
          startNow: async () => null,
          diagnoseNow: async () => null,
          recoverNow: async () => null,
          revealLog: async () => false,
          copyDiagnosticSummary: async () => false,
          refreshStatus: () => {},
          recheckConnection: async () => {},
        },
        hasCachedContent: true,
      },
      "desktop",
      false,
      tZh,
    );
    expect(guidance?.title).toBe("本机 Host 异常中断");
    expect(guidance?.body).toContain("exited before it was confirmed ready");
    expect(guidance?.note).toBeTruthy();
    expect(guidance?.primaryAction).toBe("start_local");
  });

  it("renders floating LocalHostRecoveryBanner with 1-click restart, troubleshoot, logs, and dismiss when tabs remain open after a Host crash", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    baseStore.start();
    await waitFor(() => expect(baseStore.getState().workspaces.length).toBeGreaterThan(0));

    const crashedStatus = {
      state: "closed" as const,
      startup: "allowed" as const,
      connection: "unreachable" as const,
      home: "/Users/test/.ramulus",
      baseUrl: "http://127.0.0.1:4317",
      observedAt: Date.now(),
      instance: null,
      candidate: { entry: "/app/host.mjs", revision: "rev-2" },
      actions: ["start"] as ("start" | "stop" | "restart")[],
      operation: {
        id: "op-failed-restart-1",
        action: "restart" as const,
        createdAt: Date.now() - 25_000,
        updatedAt: Date.now() - 2_000,
        settled: true,
        outcome: "failed" as const,
        steps: [
          { action: "stop" as const, state: "closed" as const, instanceId: "inst-old", message: null },
          {
            action: "start" as const,
            state: "failed" as const,
            instanceId: "inst-new",
            message: "The replacement Host exited before it was confirmed ready",
          },
        ],
      },
      message: null,
      diagnostics: {
        issue: "none" as const,
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: null,
        suggestedPort: null,
        buildOutdated: false,
        recentLogs: ["[host] migration finished v17 -> v24", "[host] Received supervisor shutdown"],
        recoveryOptions: [],
        summary: null,
      },
    };
    const diagnoseSpy = vi.fn(async () => crashedStatus);
    const revealLogSpy = vi.fn(async () => true);
    const applySpy = vi.fn(async () => ({
      id: "op-restart-ok",
      action: "start" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      settled: true,
      outcome: "complete" as const,
      steps: [{ action: "start" as const, state: "ready" as const, instanceId: "inst-3", message: "Authenticated" }],
    }));
    const serviceStatus = vi.fn(async () => crashedStatus);
    const desktopMock: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      localHost: {
        status: serviceStatus,
        diagnose: diagnoseSpy,
        revealLog: revealLogSpy,
        review: async (action) => ({
          id: "op-restart-ok",
          action,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          target: crashedStatus,
          impact: { activeAgents: 0, pendingAgents: 0, coverage: "partial" as const },
        }),
        apply: applySpy,
        operation: async () => null,
      },
    };
    const wrappedStore = wrapStoreState(baseStore, (cur) => ({
      ...cur,
      hostSources: [
        {
          key: "local",
          reference: "local",
          host: cur.host,
          name: "This Mac",
          local: true,
          enabled: true,
          path: null,
          observations: [],
          observedAt: null,
          capabilities: ["read"],
          authorization: null,
          paths: [],
          mode: "auto",
          connection: "reconnecting",
          error: "local_host_unavailable",
          rttMs: null,
        },
      ],
      connection: "reconnecting",
      connectionError: "local_host_unavailable",
    }));

    try {
      setViewport(1440, 900);
      const view = render(
        <Workbench store={wrappedStore} platform={desktopMock} storageKey={null} autoOnboard={false} />,
      );

      const tag = await waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>(".conn-tag");
        expect(btn?.dataset.phase).toBe("local_failed");
        return btn!;
      });
      expect(tag.querySelector(".spin")).toBeNull();

      // Floating recovery banner appears inside Stage with actionable buttons & expandable logs.
      const banner = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".local-host-banner");
        if (!el) throw new Error("LocalHostRecoveryBanner not rendered");
        return el;
      });
      expect(banner.dataset.phase).toBe("local_failed");
      expect(banner.querySelector("details.rm-disc")).not.toBeNull();
      expect(banner.textContent).toContain("migration finished v17 -> v24");

      fireEvent.click(within(banner).getByRole("button", { name: /快速排查|Troubleshoot/ }));
      await waitFor(() => expect(diagnoseSpy).toHaveBeenCalledTimes(1));

      fireEvent.click(within(banner).getByRole("button", { name: /查看日志|Reveal log/ }));
      await waitFor(() => expect(revealLogSpy).toHaveBeenCalledTimes(1));

      fireEvent.click(within(banner).getByRole("button", { name: /重启本机 Host|Restart Host/ }));
      await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));

      // Dismissing hides the banner cleanly without breaking topbar pill access.
      const currentBanner = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".local-host-banner");
        expect(el).toBeTruthy();
        return el!;
      });
      fireEvent.click(within(currentBanner).getByRole("button", { name: /关闭|Close/ }));
      await waitFor(() => expect(document.querySelector(".local-host-banner")).toBeNull());

      // A later blip must not inherit the failed operation from this outage,
      // even if the supervisor cannot answer the new status request.
      serviceStatus.mockRejectedValue(new TypeError("Failed to fetch"));
      view.rerender(<Workbench store={baseStore} platform={desktopMock} storageKey={null} autoOnboard={false} />);
      await waitFor(() => expect(document.querySelector(".conn-tag")).toBeNull());
      serviceStatus.mockClear();
      view.rerender(<Workbench store={wrappedStore} platform={desktopMock} storageKey={null} autoOnboard={false} />);
      await waitFor(() => expect(serviceStatus).toHaveBeenCalled());
      expect(document.querySelector(".local-host-banner,.conn-tag")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps guidance stably mounted during Retry, hides duplicate single-Host Retry, shows route chips, and uses truthful offline syncWarn copy", async () => {
    vi.useFakeTimers();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const retryGate = { resolve: () => {} };
    const recheckSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          retryGate.resolve = resolve;
        }),
    );

    const offlineSyncWarnings = [
      {
        id: "snapshot:agents:scopeFence:sanitized",
        scope: "snapshot" as const,
        slice: "agents",
        recordId: "a-1",
        path: "scopeFence",
        code: "invalid_value",
        message: "retired scopeFence",
        action: "sanitized" as const,
        count: 1,
        firstSeenAt: 1000,
        lastSeenAt: 1000,
      },
    ];
    const offlineSourceWithRoutes: HostSourceSummary = {
      key: "host-mac",
      reference: "host:mac",
      host: null,
      name: "This Mac",
      local: false,
      enabled: true,
      path: null,
      observations: [
        { kind: "tailscale", status: "unavailable", rttMs: null, checkedAt: 2000 },
        { kind: "lan", status: "unavailable", rttMs: null, checkedAt: 2000 },
      ],
      observedAt: 2000,
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["tailscale", "lan"],
      mode: "auto",
      connection: "reconnecting",
      error: "Unable to reach any authorized route for this Host",
      syncWarnings: offlineSyncWarnings,
      rttMs: null,
    };

    const wrappedStore = wrapStoreState(
      baseStore,
      () => ({
        host: null,
        hostSources: [offlineSourceWithRoutes],
        projects: [],
        workspaces: [],
        agents: [],
        connection: "reconnecting",
        connectionError: "Unable to reach any authorized route for this Host",
        syncWarnings: offlineSyncWarnings,
      }),
      recheckSpy,
    );

    try {
      setViewport(390, 844);
      render(
        <Workbench store={wrappedStore} platform={createMobileMockPlatform()} storageKey={null} autoOnboard={false} />,
      );

      await act(async () => {
        vi.advanceTimersByTime(SILENT_RECONNECT_GRACE_MS + ACTIVE_RETRY_WINDOW_MS + 100);
      });

      const bannerBtn = document.querySelector<HTMLButtonElement>(".mob-conn-banner-main");
      expect(bannerBtn).toBeTruthy();
      fireEvent.click(bannerBtn as HTMLButtonElement);

      const pop = document.querySelector<HTMLElement>(".pop.conn-pop");
      expect(pop).toBeTruthy();

      // Single-Host disconnected card should NOT duplicate a second Retry button next to the header Retry button.
      const headRetry = pop?.querySelector<HTMLButtonElement>(".conn-pop-head button");
      expect(headRetry).toBeTruthy();
      const rowActionsText = pop?.querySelector(".conn-pop-row-acts")?.textContent ?? "";
      expect(rowActionsText).not.toContain("重试");
      expect(rowActionsText).not.toContain("Retry");

      // Route diagnostic pills display observed route statuses cleanly.
      const routePills = pop?.querySelectorAll(".conn-pop-route-pill");
      expect(routePills?.length).toBe(2);
      expect(pop?.textContent).toContain("Tailscale");
      expect(pop?.textContent).toContain("不可达");

      // Sync warning card uses truthful offline wording (NOT "连接正常") and quieter secondary treatment.
      const syncWarn = pop?.querySelector<HTMLElement>('.conn-pop-guide[data-phase="sync_warn"]');
      expect(syncWarn).toBeTruthy();
      expect(syncWarn?.dataset.secondary).toBe("true");
      expect(syncWarn?.textContent).toContain("上次同步已自动隔离 1 条");
      expect(syncWarn?.textContent).not.toContain("连接正常");

      // Primary guidance stays stably mounted while Retry is in flight (zero bottom-sheet bounce!).
      const primaryGuideBefore = pop?.querySelector<HTMLElement>('.conn-pop-guide[data-phase="unreachable"]');
      expect(primaryGuideBefore).toBeTruthy();

      fireEvent.click(headRetry as HTMLButtonElement);
      expect(recheckSpy).toHaveBeenCalledTimes(1);
      const primaryGuideDuring = pop?.querySelector<HTMLElement>('.conn-pop-guide[data-phase="unreachable"]');
      expect(primaryGuideDuring).toBe(primaryGuideBefore);
      expect(primaryGuideDuring?.dataset.retrying).toBe("true");
      expect(headRetry?.disabled).toBe(true);

      await act(async () => {
        retryGate.resolve();
      });
      expect(headRetry?.disabled).toBe(false);
      expect(pop?.querySelector<HTMLElement>('.conn-pop-guide[data-phase="unreachable"]')).toBe(primaryGuideBefore);
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("exposes inline Disclosure route switching and Direct P2P retry inside ConnectionPopover for live remote Hosts", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const setModeSpy = vi.fn(async () => {});
    const retryDirectSpy = vi.fn(async () => {});
    const setActiveHostKeysSpy = vi.fn();
    const remoteSource: HostSourceSummary = {
      key: "host-relay",
      reference: "host:relay",
      host: { id: "host-relay", name: "Cloud Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "Cloud Mac",
      local: false,
      enabled: true,
      path: "relay",
      directState: "retrying",
      directDiagnostics: {
        state: "retrying",
        reason: "nat_blocked",
        relayRttMs: 132,
        retryAt: Date.now() + 60_000,
        attemptCount: 1,
      },
      allowNatTraversal: true,
      observations: [{ kind: "relay", status: "reachable", checkedAt: Date.now(), rttMs: 132 }],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan", "relay"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 132,
    };
    const wrapped = wrapStoreState(baseStore, () => ({
      host: remoteSource.host,
      hostSources: [remoteSource],
      connection: "live",
      connectionError: null,
    }));
    const storeWithDir: HostStore = {
      ...wrapped,
      directory: {
        ...wrapped.directory,
        setMode: setModeSpy,
        retryDirect: retryDirectSpy,
        setActiveHostKeys: setActiveHostKeysSpy,
      },
    };

    try {
      setViewport(1440, 900);
      render(<Workbench store={storeWithDir} platform={webPlatform()} storageKey={null} autoOnboard={false} />);

      const tag = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".topbar .conn-tag");
        expect(el).toBeTruthy();
        return el!;
      });
      // Enriched tooltip includes machine name, active route, and live RTT
      expect(tag.dataset.tip).toContain("Cloud Mac");
      expect(tag.dataset.tip).toContain("132ms");
      expect(setActiveHostKeysSpy).toHaveBeenCalledWith(["host-relay"]);

      fireEvent.click(tag);
      const pop = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".pop.conn-pop");
        expect(el).toBeTruthy();
        return el!;
      });

      // Direct P2P failure reason + 1-tap retry button
      expect(pop.querySelector(".conn-pop-direct")).toBeTruthy();
      expect(pop.querySelector('[role="timer"]')?.textContent).toMatch(/\d+:\d\d/);
      expect(pop.querySelector(".conn-live-path")?.textContent).toMatch(/Relay|中继/);
      expect(pop.querySelector(".conn-pop-route-disc .conn-pop-forget")).toBeTruthy();
      const retryDirectBtn = pop.querySelector<HTMLButtonElement>(".conn-pop-direct-retry");
      expect(retryDirectBtn).toBeTruthy();
      fireEvent.click(retryDirectBtn!);
      await waitFor(() => expect(retryDirectSpy).toHaveBeenCalledWith("host-relay"));

      // Inline Disclosure route mode switcher (zero native triangles)
      const routeDisc = pop.querySelector<HTMLDetailsElement>(".conn-pop-route-disc");
      expect(routeDisc).toBeTruthy();
      const relayModeBtn = Array.from(pop.querySelectorAll<HTMLButtonElement>(".conn-pop-mode-pill")).find((b) =>
        /Relay|中继/.test(b.textContent ?? ""),
      );
      expect(relayModeBtn).toBeTruthy();
      setModeSpy.mockRejectedValueOnce(new Error("Network unavailable"));
      fireEvent.click(relayModeBtn!);
      await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith("host-relay", "relay"));
      await waitFor(() => expect(pop.querySelector('[role="alert"]')?.textContent).toMatch(/保留|unchanged/));
      expect(relayModeBtn?.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(relayModeBtn!);
      await waitFor(() => expect(pop.querySelector('[role="alert"]')).toBeNull());
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("surfaces weak-net quality, low-bandwidth selector, and global outbox summary cleanly", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const baseStore = createHostStore(client, { reconnectDelayMs: 60_000 });
    const setLowBandwidthSpy = vi.fn();
    outboxStore.getState().clearAll();
    outboxStore.getState().enqueue({
      agentId: "a-queued",
      text: "Please check build once back online",
      mentions: [],
    });

    const weakSource: HostSourceSummary = {
      key: "host-weak",
      reference: "host:weak",
      host: { id: "host-weak", name: "Train Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "Train Mac",
      local: false,
      enabled: true,
      path: "relay",
      directState: "retrying",
      directDiagnostics: {
        state: "retrying",
        reason: "symmetric_nat",
        natProfile: "hard_symmetric",
        relayRttMs: 620,
        attemptCount: 1,
      },
      linkQuality: {
        grade: "poor",
        srttMs: 620,
        jitterMs: 145,
        lossRate: 0.25,
        constrained: true,
        reason: "high_rtt",
        lastSyncedAt: Date.now() - 45_000,
        hedgedFallbacks: 2,
      },
      allowNatTraversal: true,
      observations: [{ kind: "relay", status: "reachable", checkedAt: Date.now(), rttMs: 620 }],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan", "relay"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 620,
    };

    const wrapped = wrapStoreState(baseStore, () => ({
      host: weakSource.host,
      hostSources: [weakSource],
      connection: "live",
      connectionError: null,
    }));
    const storeWithDir: HostStore = {
      ...wrapped,
      directory: {
        ...wrapped.directory,
        setLowBandwidthMode: setLowBandwidthSpy,
      },
    };

    try {
      setViewport(1440, 900);
      render(<Workbench store={storeWithDir} platform={webPlatform()} storageKey={null} autoOnboard={false} />);

      const tag = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".topbar .conn-tag");
        expect(el).toBeTruthy();
        return el!;
      });
      expect(tag.dataset.quality).toBe("poor");
      expect(tag.dataset.weak).toBe("true");
      expect(tag.dataset.tip).toContain("±145ms");
      // Global pending outbox badge surfaces calmly on the topbar tag
      expect(tag.textContent).toContain("1");

      fireEvent.click(tag);
      const pop = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".pop.conn-pop");
        expect(el).toBeTruthy();
        return el!;
      });

      // Live jitter + weak quality pill + symmetric NAT diagnosis
      expect(pop.querySelector(".host-chip-rtt")?.textContent).toBe("620ms");
      expect(pop.querySelector(".conn-metrics")?.textContent).toContain("±145ms");
      expect(pop.querySelector(".conn-metrics")?.textContent).toContain("25%");
      expect(pop.querySelector(".conn-bw-hint")).toBeTruthy();
      expect(pop.querySelector(".conn-pop-quality-pill")).toBeTruthy();
      expect(pop.querySelector(".conn-pop-direct")?.textContent).toMatch(/NAT/i);

      // Global outbox card lists pending item
      expect(pop.querySelector(".conn-pop-outbox")).toBeTruthy();
      expect(pop.querySelector(".conn-pop-outbox")?.textContent).toContain("Please check build once back online");

      // Low-bandwidth segmented toggle calls directory.setLowBandwidthMode("on")
      const saverBtn = Array.from(pop.querySelectorAll<HTMLButtonElement>(".conn-pop-bw-seg button")).find((b) =>
        /Saver|省流/.test(b.textContent ?? ""),
      );
      expect(saverBtn).toBeTruthy();
      fireEvent.click(saverBtn!);
      await waitFor(() => expect(setLowBandwidthSpy).toHaveBeenCalledWith("on"));
    } finally {
      outboxStore.getState().clearAll();
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });
});
