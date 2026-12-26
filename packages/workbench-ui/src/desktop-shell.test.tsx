// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preloadCompanionSurfaces } from "./destinations/companion-views.tsx";
import { useComputerDestStore } from "./destinations/computer/store.ts";
import { createFixtureClient } from "./fixtures/index.ts";
import {
  type DesktopDeepLinkPayload,
  type DesktopMenuAction,
  type DesktopOpenFilePayload,
  type DesktopQuickEntryPayload,
  type DesktopShellPreferences,
  type DesktopTrayState,
  type DesktopUpdateStatus,
  type WorkbenchPlatform,
  webPlatform,
} from "./platform.ts";
import { chooseDestinationMenuItem } from "./shell/navigation.test-support.ts";
import { createGroup, splitWith } from "./state/layout.ts";
import { createUiStore } from "./state/ui-store.ts";
import { Workbench } from "./Workbench.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function createMockDesktopHarness(opts?: {
  initialPrefs?: Partial<DesktopShellPreferences>;
  initialUpdate?: Partial<DesktopUpdateStatus>;
  withRemoteHosts?: boolean;
}) {
  let prefs: DesktopShellPreferences = {
    closeToTray: true,
    launchAtLogin: false,
    quickEntryShortcut: "Alt+Space",
    updateChannel: "stable",
    ...opts?.initialPrefs,
  };
  let updateStatus: DesktopUpdateStatus = {
    state: "idle",
    currentVersion: "0.9.0",
    channel: prefs.updateChannel,
    ...opts?.initialUpdate,
  };

  const updateListeners = new Set<(s: DesktopUpdateStatus) => void>();
  const menuListeners = new Set<(action: DesktopMenuAction) => void>();
  const deepLinkListeners = new Set<(p: DesktopDeepLinkPayload) => void>();
  const openFileListeners = new Set<(p: DesktopOpenFilePayload) => void>();
  const quickEntryListeners = new Set<(p: DesktopQuickEntryPayload) => void>();

  const setBadgeCount = vi.fn(async (_count: number) => {});
  const updateTrayState = vi.fn(async (_state: DesktopTrayState) => {});
  const openQuickEntry = vi.fn(async () => {});
  const installUpdate = vi.fn(async () => true);
  const downloadUpdate = vi.fn(async () => updateStatus);
  const checkUpdate = vi.fn(async () => {
    updateStatus = { ...updateStatus, state: "not_available" };
    for (const l of updateListeners) l(updateStatus);
    return updateStatus;
  });
  const setPreferences = vi.fn(async (patch: Partial<DesktopShellPreferences>) => {
    if (patch.quickEntryShortcut === "Conflict+Key") {
      return {
        prefs,
        shortcutRegistered: false,
        shortcutError: "Already registered by another application",
      };
    }
    prefs = { ...prefs, ...patch };
    return { prefs, shortcutRegistered: true, shortcutError: null };
  });

  const platform: WorkbenchPlatform = {
    ...webPlatform(),
    kind: "desktop",
    notifications: { setBadgeCount },
    desktop: {
      getPreferences: vi.fn(async () => prefs),
      setPreferences,
      updateTrayState,
      captureScreen: vi.fn(async () => ({
        dataUrl: TINY_PNG_DATA_URL,
        width: 1440,
        height: 900,
        name: "snap.png",
      })),
      openQuickEntry,
      exportDiagnostics: vi.fn(async () => ({
        savedPath: "/tmp/ramulus-diag.zip",
        filesIncluded: 8,
      })),
      updater: {
        status: vi.fn(async () => updateStatus),
        check: checkUpdate,
        download: downloadUpdate,
        install: installUpdate,
        dismiss: async () => {
          updateStatus = { ...updateStatus, shouldNotify: false };
          for (const listener of updateListeners) listener(updateStatus);
          return updateStatus;
        },
        onStatus: vi.fn((listener: (s: DesktopUpdateStatus) => void) => {
          updateListeners.add(listener);
          return () => updateListeners.delete(listener);
        }),
      },
    },
    desktopEvents: {
      onMenuAction(listener) {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
      onDeepLink: vi.fn((listener: (p: DesktopDeepLinkPayload) => void) => {
        deepLinkListeners.add(listener);
        return () => deepLinkListeners.delete(listener);
      }),
      onOpenFile: vi.fn((listener: (p: DesktopOpenFilePayload) => void) => {
        openFileListeners.add(listener);
        return () => openFileListeners.delete(listener);
      }),
      onQuickEntrySubmit: vi.fn((listener: (p: DesktopQuickEntryPayload) => void) => {
        quickEntryListeners.add(listener);
        return () => quickEntryListeners.delete(listener);
      }),
    },
    ...(opts?.withRemoteHosts
      ? {
          remoteHosts: {
            inspect: vi.fn(async () => {
              throw new Error("not used in unit test");
            }),
            pair: vi.fn(async () => "remote-1"),
            pending: vi.fn(() => null),
            pendingRotation: vi.fn(() => null),
            resume: vi.fn(async () => "remote-1"),
            discardPending: vi.fn(async () => {}),
            rotate: vi.fn(async () => {}),
          },
        }
      : {}),
  };

  return {
    platform,
    spies: {
      setBadgeCount,
      updateTrayState,
      openQuickEntry,
      installUpdate,
      downloadUpdate,
      checkUpdate,
      setPreferences,
    },
    emitMenu(action: DesktopMenuAction) {
      for (const listener of menuListeners) listener(action);
    },
    emitUpdate(next: DesktopUpdateStatus) {
      updateStatus = next;
      for (const l of updateListeners) l(next);
    },
    emitDeepLink(payload: DesktopDeepLinkPayload) {
      for (const l of deepLinkListeners) l(payload);
    },
    emitOpenFile(payload: DesktopOpenFilePayload) {
      for (const l of openFileListeners) l(payload);
    },
    emitQuickEntry(payload: DesktopQuickEntryPayload) {
      for (const l of quickEntryListeners) l(payload);
    },
  };
}

describe("Desktop Live shortcut", () => {
  afterEach(() => {
    useComputerDestStore.setState({
      route: { view: "deck" },
      warmSessionIds: [],
      knownSessionIds: [],
      hostSnapshots: {},
    });
  });

  function setup(client: ReturnType<typeof createFixtureClient>, group = createGroup(["agent:a-wiki"])) {
    const storageKey = "ramulus.test.desktop-live";
    const ui = createUiStore(storageKey);
    ui.getState().set(() => ({
      ws: "w-main",
      onboarded: true,
      groups: { "workbench@w-main": group },
    }));
    ui.dispose();
    const harness = createMockDesktopHarness();
    const store = createHostStore(client, { treeCacheKey: null });
    const start = vi.spyOn(client.computer, "openSession");
    const loop = vi.spyOn(client.computer, "startLiveLoop");
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={storageKey} />);
    return {
      store,
      start,
      loop,
      emitMenu: harness.emitMenu,
      async press(repeats = 1) {
        await act(async () => {
          for (let i = 0; i < repeats; i++) harness.emitMenu("computer-live");
          await vi.dynamicImportSettled();
        });
      },
      dispose() {
        rendered.unmount();
        store.stop();
        client.dispose();
      },
    };
  }

  it("opens one picker for the focused file's workspace in a cross-project split and allows reopening after cancel", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const group = splitWith(
      createGroup(["agent:a-wiki"]),
      "file:w-book:README.md",
      "right",
      "p1",
      (prefix) => `${prefix}-right`,
    );
    const live = setup(client, group);
    try {
      await waitFor(() => expect(live.store.getState().connection).toBe("live"));
      await waitFor(() =>
        expect(
          document.querySelector('.pane[data-focus="true"] [data-tab-panel="file:w-book:README.md"]'),
        ).toBeTruthy(),
      );
      await live.press(3);
      await screen.findByRole("radio", { name: /Ramulus Preview/ }, { timeout: 5000 });
      await live.press();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      const picker = screen.getByRole("dialog", { name: "实时协同" });
      fireEvent.click(within(picker).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(live.start).not.toHaveBeenCalled();
      await live.press();
      fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }, { timeout: 5000 }));
      fireEvent.click(screen.getByRole("button", { name: "共享" }));
      await waitFor(() => expect(live.start).toHaveBeenCalledTimes(1));
      expect(live.start).toHaveBeenCalledWith(
        "win:101",
        expect.objectContaining({ mode: "live", liveSubMode: "act", workspaceId: "w-book" }),
      );
      expect(live.start.mock.calls[0]?.[1]?.agentId).toBeUndefined();
    } finally {
      live.dispose();
    }
  });

  it("returns to the current Agent's exact session and leaves the focused Live tab in place", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    await client.computer.openSession("display:901", { mode: "live", workspaceId: "w-main", agentId: "a-review" });
    const current = await client.computer.openSession("win:101", {
      mode: "live",
      workspaceId: "w-main",
      agentId: "a-wiki",
    });
    const live = setup(client);
    try {
      await waitFor(() => expect(live.store.getState().connection).toBe("live"));
      await live.press();
      const selector = `[data-tab-panel="computer:${current.id}"]`;
      await waitFor(() => expect(document.querySelector(selector)).toBeTruthy());
      await live.press();
      expect(document.querySelectorAll(selector)).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(live.start).not.toHaveBeenCalled();
      expect(live.loop).not.toHaveBeenCalled();
    } finally {
      live.dispose();
    }
  });

  it("reuses the Live pane beside a conversation while preserving its draft", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const session = await client.computer.openSession("win:101", {
      mode: "live",
      workspaceId: "w-main",
      agentId: "a-wiki",
    });
    const liveKey = `computer:${session.id}`;
    const group = splitWith(createGroup(["agent:a-wiki"]), liveKey, "right", "p1", (prefix) => `${prefix}-other`);
    const live = setup(client, { ...group, focus: "p1" });
    try {
      const panel = await waitFor(
        () => {
          const root = document.querySelector('[data-tab-panel="agent:a-wiki"]');
          expect(root?.querySelector("[data-composer-add]")).toBeTruthy();
          return root!;
        },
        { timeout: 5000 },
      );
      const editor = panel.querySelector(".composer-editor")!;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Keep the last paragraph" }));
      fireEvent.click(panel.querySelector("[data-composer-add]")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "返回协同" }, { timeout: 5000 }));
      const selector = `[data-tab-panel="${liveKey}"]`;
      await waitFor(() => expect(document.querySelector(`.pane[data-focus="true"] ${selector}`)).toBeTruthy());
      expect(document.querySelectorAll(selector)).toHaveLength(1);
      expect(panel.isConnected).toBe(true);
      await waitFor(() => expect(document.activeElement?.getAttribute("data-key")).toBe(liveKey));
      expect(editor.textContent).toContain("Keep the last paragraph");
      expect(live.start).not.toHaveBeenCalled();
      expect(live.loop).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      live.dispose();
    }
  });

  it("hands the visible conversation to the new Live session without sending the typed draft", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const command = vi.spyOn(client, "command");
    const live = setup(client);
    try {
      const button = await waitFor(
        () => {
          const add = document.querySelector('[data-tab-panel="agent:a-wiki"] [data-composer-add]');
          expect(add).toBeTruthy();
          return add!;
        },
        { timeout: 5000 },
      );
      const editor = button.closest(".composer")!.querySelector(".composer-editor")!;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Private draft text" }));
      fireEvent.click(button);
      fireEvent.click(await screen.findByRole("menuitem", { name: "工具与命令" }, { timeout: 5000 }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "实时协同" }, { timeout: 5000 }));
      fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }, { timeout: 5000 }));
      const title = live.store.getState().agents.find((a) => a.id === "a-wiki")?.title;
      expect(title).toBeTruthy();
      expect(screen.getByRole("dialog").textContent).toContain(title);
      expect(live.start).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "共享" }));
      await waitFor(() => expect(live.start).toHaveBeenCalledOnce(), { timeout: 5000 });
      expect(live.start).toHaveBeenCalledWith(
        "win:101",
        expect.objectContaining({
          agentId: "a-wiki",
          workspaceId: "w-main",
          mode: "live",
          liveSubMode: "act",
        }),
      );
      expect(JSON.stringify([command.mock.calls, live.start.mock.calls, live.loop.mock.calls])).not.toContain(
        "Private draft text",
      );
    } finally {
      live.dispose();
    }
  });

  it("drops a stale deck shortcut after navigation, then starts from the visible desktop's own project", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const desktop = await client.computer.openSession("display:901", { workspaceId: "w-book" });
    const live = setup(client);
    try {
      await waitFor(() => expect(live.store.getState().connection).toBe("live"));
      chooseDestinationMenuItem(/^电脑/);
      await screen.findByTestId("computer-device-live", {}, { timeout: 5000 });
      await act(async () => {
        live.emitMenu("computer-live");
        useComputerDestStore.getState().openSession(desktop.id);
        await vi.dynamicImportSettled();
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      await live.press();
      fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }, { timeout: 5000 }));
      fireEvent.click(screen.getByRole("button", { name: "共享" }));
      await waitFor(() => expect(live.start).toHaveBeenCalledTimes(1));
      expect(live.start).toHaveBeenCalledWith(
        "win:101",
        expect.objectContaining({ mode: "live", workspaceId: "w-book" }),
      );
      const session = await live.start.mock.results[0]?.value;
      await waitFor(() =>
        expect(useComputerDestStore.getState().route).toEqual({ view: "session", sessionId: session.id }),
      );
    } finally {
      live.dispose();
    }
  });

  it("uses Computer's own route on the device deck and keeps a visible Live session there", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const current = await client.computer.openSession("win:101", { mode: "live", workspaceId: "w-book" });
    const live = setup(client);
    try {
      await waitFor(() => expect(live.store.getState().connection).toBe("live"));
      chooseDestinationMenuItem(/^电脑/);
      await screen.findByTestId("computer-device-live", {}, { timeout: 5000 });
      await live.press();
      const route = { view: "session", sessionId: current.id };
      expect(useComputerDestStore.getState().route).toEqual(route);
      await live.press();
      expect(useComputerDestStore.getState().route).toEqual(route);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(live.start).not.toHaveBeenCalled();
      expect(live.loop).not.toHaveBeenCalled();
    } finally {
      live.dispose();
    }
  });
});

describe("Desktop Shell UI: Preferences, Updater, Tray Activity, Deep Links, Open File & Quick Entry", () => {
  it("renders Desktop App preferences in Settings › General and updater controls in Settings › About & updates", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
    const harness = createMockDesktopHarness();
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={null} />);

    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open Settings › General
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
      const dlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 10_000 });

      // Desktop App section renders WizardToggleRows for tray residency & launch at login
      await within(dlg).findByText("桌面应用");
      const traySwitch = within(dlg).getByRole("switch", { name: "关闭窗口时保持在托盘 / 菜单栏常驻" });
      const loginSwitch = within(dlg).getByRole("switch", { name: "开机自动启动" });
      await waitFor(() => expect((traySwitch as HTMLButtonElement).disabled).toBe(false));
      expect(traySwitch.getAttribute("aria-checked")).toBe("true");
      expect(loginSwitch.getAttribute("aria-checked")).toBe("false");

      fireEvent.click(loginSwitch);
      await waitFor(() => expect(harness.spies.setPreferences).toHaveBeenCalledWith({ launchAtLogin: true }));
      await waitFor(() => expect(loginSwitch.getAttribute("aria-checked")).toBe("true"));

      // Test Quick Entry button triggers platform.desktop.openQuickEntry
      fireEvent.click(within(dlg).getByRole("button", { name: "测试呼出" }));
      expect(harness.spies.openQuickEntry).toHaveBeenCalledTimes(1);

      // Shortcut conflict surfaces calmly in an alert notice
      const shortcutInput = within(dlg).getByRole("textbox", { name: "全局快速提问快捷键" });
      fireEvent.change(shortcutInput, { target: { value: "Conflict+Key" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "应用" }));
      await within(dlg).findByText(/Already registered by another application/);

      // Software updates moved out of General to the dedicated About & updates tab
      expect(within(dlg).queryByRole("button", { name: "检查更新" })).toBeNull();

      // Switch to Settings › About & updates (pinned sidebar footer)
      const aboutBtn = within(dlg).getAllByRole("button", { name: /关于与更新/ })[0];
      if (!aboutBtn) throw new Error("Expected About & updates nav button");
      fireEvent.click(aboutBtn);
      await within(dlg).findByRole("heading", { name: "关于与更新" }, { timeout: 10_000 });

      // Switch update channel to Beta and trigger Check for updates
      const betaBtn = within(dlg).getByRole("button", { name: "测试版" }) as HTMLButtonElement;
      await waitFor(() => expect(betaBtn.disabled).toBe(false));
      fireEvent.click(betaBtn);
      await waitFor(() => expect(harness.spies.setPreferences).toHaveBeenCalledWith({ updateChannel: "beta" }));
      await within(dlg).findByText("提前体验新功能，可能遇到问题。");
      fireEvent.click(within(dlg).getByRole("button", { name: "暂停 7 天" }));
      await within(dlg).findByText(/^已暂停至 /);
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复更新" }));
      await within(dlg).findByRole("button", { name: "暂停 7 天" });

      fireEvent.click(within(dlg).getByRole("button", { name: "检查更新" }));
      await waitFor(() => expect(harness.spies.checkUpdate).toHaveBeenCalledTimes(1));
      await within(dlg).findByText("已是最新版本");
      act(() => harness.emitUpdate({ state: "error", currentVersion: "0.9.0", channel: "beta", message: "HTTP 503" }));
      const diagnostics = (await within(dlg).findByText("HTTP 503")).closest("details");
      expect(diagnostics?.open).toBe(false);
      expect(within(dlg).getByRole("button", { name: "重试" })).toBeTruthy();
      act(() =>
        harness.emitUpdate({
          state: "available",
          channel: "beta",
          currentVersion: "0.9.0",
          availableVersion: "1.0.0",
          releaseSummary: "Restore reconnect",
          downloadBytes: 178000000,
        }),
      );
      const download = await within(dlg).findByRole("button", { name: /下载.*178/ });
      expect(harness.spies.downloadUpdate).not.toHaveBeenCalled();
      expect(within(dlg).queryByText("重启并更新")).toBeNull();
      fireEvent.click(download);
      expect(harness.spies.downloadUpdate).toHaveBeenCalledWith("beta", "1.0.0");
      expect(harness.spies.installUpdate).not.toHaveBeenCalled();

      // Emit downloading progress -> shows percentage + progressbar
      act(() => {
        harness.emitUpdate({
          state: "downloading",
          currentVersion: "0.9.0",
          availableVersion: "1.0.0",
          progressPercent: 42,
          transfer: { transferred: 42000000, total: 100000000, bytesPerSecond: 2500000 },
          channel: "beta",
        });
      });
      await within(dlg).findByText("正在下载");
      expect(within(dlg).getByText("42%")).toBeTruthy();
      expect(within(dlg).getByText(/42 MB \/ 100 MB/)).toBeTruthy();
      expect(within(dlg).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");

      // Review the downloaded release, defer it and return through the tray.
      act(() => {
        harness.emitUpdate({
          state: "downloaded",
          urgency: "important",
          releaseSummary: "Restore reconnect",
          shouldNotify: true,
          currentVersion: "0.9.0",
          availableVersion: "1.0.0",
          channel: "beta",
        });
      });
      await within(dlg).findByText("Restore reconnect");
      fireEvent.click(within(dlg).getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(dlg.isConnected).toBe(false), { timeout: 10_000 });
      const notice = await screen.findByRole("region", { name: "重要更新" });
      expect(within(notice).getByRole("button", { name: "查看更新说明" })).toBeTruthy();
      expect(notice.classList.contains("is-floating")).toBe(true);
      fireEvent.click(within(notice).getByRole("button", { name: "收起更新提醒" }));
      expect(screen.queryByText("Restore reconnect")).toBeNull();
      const entry = screen.getByRole("button", { name: "重要更新" });
      expect(entry.closest(".topbar")).toBeTruthy();
      fireEvent.click(entry);
      const expanded = screen.getByRole("region", { name: "重要更新" });
      fireEvent.click(within(expanded).getByRole("button", { name: "关于与更新" }));
      const details = await screen.findByRole("dialog", { name: "设置" });
      await within(details).findByText("Restore reconnect");
      expect(details.querySelector(".set-nav-about .set-nav-dot")).toBeTruthy();
      fireEvent.click(within(details).getByRole("button", { name: "稍后" }));
      await within(details).findByText("已关闭此版本提醒");
      expect(details.querySelector(".set-nav-about .set-nav-dot")).toBeNull();
      expect(within(details).getByRole("button", { name: "重启并更新" })).toBeTruthy();
      fireEvent.click(within(details).getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(details.isConnected).toBe(false), { timeout: 10_000 });
      expect(screen.queryByText("Restore reconnect")).toBeNull();
      act(() => harness.emitMenu("open-updates"));
      const review = await screen.findByRole("dialog", { name: "设置" });
      await within(review).findByText("Restore reconnect");
      expect(harness.spies.installUpdate).not.toHaveBeenCalled();
      fireEvent.click(within(review).getByRole("button", { name: "重启并更新" }));
      await waitFor(() => expect(harness.spies.installUpdate).toHaveBeenCalledTimes(1));
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("keeps the same download collapsed through completion and surfaces a different version", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
    const download = {
      state: "downloading",
      currentVersion: "0.9.0",
      availableVersion: "1.0.0",
      channel: "stable",
      progressPercent: 36,
      shouldNotify: true,
    } as const;
    const harness = createMockDesktopHarness({ initialUpdate: download });
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={null} />);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "收起更新提醒" }));
      act(() => harness.emitUpdate({ ...download, progressPercent: 77 }));
      expect(screen.getByRole("button", { name: "正在下载 (77%)" })).toBeTruthy();
      act(() => harness.emitUpdate({ ...download, state: "downloaded", installOnQuit: true }));
      const collapsed = screen.getByRole("button", { name: "更新已就绪" });
      expect(screen.queryByText("重启并更新")).toBeNull();
      fireEvent.click(collapsed);
      expect(screen.getByText("退出 Ramulus 时会自动安装。")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "收起更新提醒" }));
      act(() => harness.emitUpdate({ ...download, state: "available", availableVersion: "1.0.1" }));
      expect(screen.getByRole("region", { name: "发现新版本" })).toBeTruthy();
      expect(harness.spies.installUpdate).not.toHaveBeenCalled();
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("keeps Desktop tray activity without publishing app badge counts even on unmount", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
    const harness = createMockDesktopHarness();
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={null} />);

    await waitFor(() => expect(store.getState().connection).toBe("live"));
    await waitFor(() => expect(harness.spies.updateTrayState.mock.lastCall?.[0].hasUnreadNotifications).toBe(true));
    const tray = harness.spies.updateTrayState.mock.lastCall?.[0];
    expect(tray?.running).toBe(true);
    expect(tray).not.toHaveProperty("badgeCount");
    expect(tray).not.toHaveProperty("attentionCount");
    rendered.unmount();
    expect(harness.spies.setBadgeCount).not.toHaveBeenCalled();
    store.stop();
    client.dispose();
  });

  it("includes executor and project identity in notification and running Agent tray rows", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { treeCacheKey: null });
    const harness = createMockDesktopHarness();
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={null} />);

    try {
      await waitFor(() => {
        const state = harness.spies.updateTrayState.mock.lastCall?.[0];
        expect(state?.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "approval",
              agentId: "a-review",
              executor: "claude",
              projectName: "Ramulus",
              notificationId: "ntf-fx-1",
            }),
            expect.objectContaining({
              kind: "running",
              agentId: "a-scroll",
              executor: "codex",
              projectName: "Ramulus",
            }),
          ]),
        );
      });
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("handles Desktop deep links (agent, host, pair), open-file/folder, and Quick Entry submit (new + companion)", async () => {
    await preloadCompanionSurfaces();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
    const harness = createMockDesktopHarness({ withRemoteHosts: true });
    const rendered = render(<Workbench store={store} platform={harness.platform} storageKey={null} />);

    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const workspaces = store.getState().workspaces;
      const firstWs = workspaces.find((w) => !w.archived);
      if (!firstWs) throw new Error("Expected an active workspace in fixture data");

      // 1. Deep link: ramulus://agent/a-wiki opens that Agent tab
      act(() => {
        harness.emitDeepLink({ url: "ramulus://agent/a-wiki", agentId: "a-wiki" });
      });
      await waitFor(() => expect(document.querySelector('[data-tab-panel="agent:a-wiki"]')).not.toBeNull());

      // 2. Deep link: ramulus://pair#test-code opens remote host pairing dialog on Desktop
      act(() => {
        harness.emitDeepLink({ url: "ramulus://pair#test-code", pairCode: "test-code" });
      });
      const pairDlg = await screen.findByRole("dialog", {}, { timeout: 4000 });
      expect(pairDlg).toBeTruthy();
      fireEvent.click(within(pairDlg).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      // 3. Open Folder (unregistered) -> opens Add Workspace dialog pre-filled with that path
      act(() => {
        harness.emitOpenFile({ path: "/tmp/brand-new-folder", isDirectory: true });
      });
      const wsInput = (await screen.findByDisplayValue(
        "/tmp/brand-new-folder",
        {},
        { timeout: 5_000 },
      )) as HTMLInputElement;
      expect(wsInput.value).toBe("/tmp/brand-new-folder");
      const wsDlg = screen.getByRole("dialog");
      fireEvent.click(within(wsDlg).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      // 4. Open File inside a registered workspace -> opens file tab cleanly
      act(() => {
        harness.emitOpenFile({ path: `${firstWs.path}/README.md`, isDirectory: false });
      });
      await waitFor(() =>
        expect(document.querySelector(`[data-tab-panel="file:${firstWs.id}:README.md"]`)).not.toBeNull(),
      );

      // 5. Open File outside registered workspaces -> attaches chip & shows toast
      act(() => {
        harness.emitOpenFile({ path: "/tmp/outside-notes.txt", isDirectory: false });
      });
      await screen.findByText(/已将「outside-notes\.txt」附着到当前草稿/);

      // 6. Quick Entry submit (target: "new") with text + captured screenshot -> fresh New Agent draft with image thumbnail
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => ({ width: 1440, height: 900, close: vi.fn() })),
      );
      act(() => {
        harness.emitQuickEntry({
          text: "Inspect this screenshot from Quick Entry",
          imageDataUrl: TINY_PNG_DATA_URL,
          target: "new",
        });
      });
      await waitFor(() => expect(document.body.textContent).toContain("Inspect this screenshot from Quick Entry"));
      await waitFor(() =>
        expect(document.querySelector('.composer .draft-material.is-image[data-status="ready"]')).not.toBeNull(),
      );

      // 7. Quick Entry waits for preview consent before opening Companion Talk.
      act(() => {
        harness.emitQuickEntry({
          text: "Hey Companion, remind me at 5pm",
          target: "companion",
        });
      });
      const preview = await screen.findByRole("dialog", { name: "伙伴即将开放" });
      expect(document.querySelector(".companion-talk-stage, .companion-sanctuary")).toBeNull();
      fireEvent.click(within(preview).getByRole("button", { name: "试用实验版" }));
      await waitFor(() => {
        expect(document.querySelector(".companion-talk-stage, .companion-sanctuary")).toBeTruthy();
      });
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
