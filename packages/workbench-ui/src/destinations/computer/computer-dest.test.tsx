// Dedicated Computer destination tests: Device Deck, Cinema Immersion, Co-Pilot drawer,
// Phone and tablet touch input and landscape auto-immersion.

import { CommandOutcomeUnknownError, createHostStore, type HostSourceSummary } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRemoteOsKind } from "../../computer/host-helpers.ts";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import * as studio from "../../studio/entry.ts";
import { Workbench } from "../../Workbench.tsx";
import "./ComputerDestViews.tsx";
import { useComputerDestStore } from "./store.ts";

// Account for the lazy destination mount followed by two asynchronous SDK reads.
const DEVICE_READY = { timeout: 5_000 };

async function chooseBookWorkspace() {
  const picker = await screen.findByRole("dialog", { name: "选择工作区" }, DEVICE_READY);
  const next = within(picker).getByRole<HTMLButtonElement>("button", { name: "下一步" });
  expect(next.disabled).toBe(true);
  fireEvent.click(within(picker).getByRole("radio", { name: /书稿/ }));
  fireEvent.click(next);
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

afterEach(async () => {
  cleanup();
  // Fleet probes are shared across mounts. Let the previous fixture finish writing its
  // status before resetting the snapshot for the next Host with the same local key.
  await waitFor(() => {
    expect(Object.values(useComputerDestStore.getState().hostSnapshots).some((host) => host.loading)).toBe(false);
  });
  useComputerDestStore.setState({
    route: { view: "deck" },
    warmSessionIds: [],
    knownSessionIds: [],
    openingHostKey: null,
    hostSnapshots: {},
  });
  setViewport(1440, 900);
});

describe("Dedicated Computer Destination and touch viewer", () => {
  it.each([1440, 390])("opens the local Studio from Computer without starting capture at %i pixels", async (width) => {
    setViewport(width, width === 390 ? 844 : 900);
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    const open = vi.spyOn(studio, "openVideoStudio").mockResolvedValue(undefined);
    const record = vi.spyOn(client.computer, "recordStart");
    await store.start();
    try {
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      if (width === 390) fireEvent.click(await view.findByRole("button", { name: "电脑" }));
      else chooseDestinationMenuItem(/^电脑/);
      const entry = await view.findByRole("button", { name: "视频工作室" }, DEVICE_READY);
      fireEvent.click(entry);
      expect(open).toHaveBeenCalledTimes(1);
      const workspace = store.getState().workspaces.find((w) => w.id === open.mock.calls[0]?.[1]);
      expect(workspace).toBeDefined();
      expect(entry.dataset.tip).toContain(workspace?.name);
      expect(record).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      record.mockRestore();
      store.stop();
    }
  });

  it("ends only the confirmed desktop session from the phone device list", async () => {
    setViewport(390, 844);
    const client = createFixtureClient({ latencyMs: 0 });
    const second = await client.computer.openSession("display:901");
    await client.computer.updateSession!(second.id, { customTitle: "Test desktop" });
    const store = createHostStore(client);
    await store.start();
    const command = vi.spyOn(store, "command");
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    fireEvent.click(await view.findByRole("button", { name: "电脑" }));

    const session = await view.findByText("Test desktop", { selector: ".comp-deck-sess-copy .ell" });
    const endButton = within(session.closest("li")!).getByRole("button", {
      name: "结束会话",
      description: "Test desktop",
    });
    fireEvent.click(endButton);
    const dialog = await view.findByRole("dialog", { name: "结束「Test desktop」？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect((endButton as HTMLButtonElement).disabled).toBe(false));
    expect(command).not.toHaveBeenCalled();

    fireEvent.click(endButton);
    fireEvent.click(
      within(await view.findByRole("dialog", { name: "结束「Test desktop」？" })).getByRole("button", {
        name: "结束会话",
      }),
    );
    await waitFor(() => expect(store.getState().computerSessions?.map((s) => s.id)).toEqual(["cs-fx-1"]));
    expect(command).toHaveBeenCalledWith("computer.session.close", { sessionId: second.id }, expect.any(String));
    expect(useComputerDestStore.getState().route).toEqual({ view: "deck" });
    store.stop();
  });

  it("keeps long owner names in the shrinkable label and full session tooltip", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      const owner = "Check long conversations and tab switching across multiple workspaces";
      await client.command("agent.rename", { agentId: "a-review", title: owner });
      await store.start();
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      chooseDestinationMenuItem(/^电脑/);
      const browser = await screen.findByRole("treeitem", { name: "Staging Sign-In" }, DEVICE_READY);
      expect(browser.querySelector(".lbl .t")?.textContent).toBe("Staging Sign-In");
      expect(browser.querySelector(".lbl .s")?.textContent).toBe(owner);
      expect(browser.dataset.tip).toContain(owner);
      const desktop = screen.getByRole("treeitem", { name: "Studio Display" });
      expect(desktop.querySelector(".lbl .s")?.textContent).toBe("验证虚拟列表滚动修复");
      const personal = screen.getByRole("treeitem", { name: "Ramulus Local Preview" });
      expect(personal.querySelector(".meta")?.textContent).toBe("桌面直连");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("recovers a lost browser close receipt without closing Computer sessions", async () => {
    const client = createFixtureClient({ latencyMs: 0 });
    const store = createHostStore(client);
    await store.start();
    const command = vi.spyOn(store, "command");
    command.mockImplementationOnce(async (_type, _input, commandId) => {
      throw new CommandOutcomeUnknownError(commandId!, new Error("Response lost"));
    });
    const recover = vi.fn(async () => null);
    store.recoverReceipt = recover;
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    chooseDestinationMenuItem(/^电脑/);

    const browser = await view.findByText("anomalyco/opencode", { selector: ".comp-deck-browser-copy strong" });
    const card = within(browser.closest("article")!);
    fireEvent.click(card.getByRole("button", { name: "关闭浏览器" }));
    const dialog = await view.findByRole("dialog", { name: "关闭「anomalyco/opencode」？" });
    expect(dialog.textContent).not.toContain("结束关联的桌面会话");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭浏览器" }));

    const retry = await card.findByRole("button", { name: "重试" });
    const originalId = command.mock.calls[0]?.[2];
    expect(originalId).toBeTruthy();
    expect(recover).toHaveBeenCalledWith({
      type: "browser.session.close",
      sessionId: "bs-fx-docs",
      commandId: originalId,
    });
    expect(store.getState().computerSessions?.map((session) => session.id)).toEqual(["cs-fx-1"]);
    fireEvent.click(retry);
    await waitFor(() => expect(browser.isConnected).toBe(false));
    expect(command).toHaveBeenLastCalledWith("browser.session.close", { sessionId: "bs-fx-docs" }, originalId);
    expect(store.getState().computerSessions?.map((s) => s.id)).toEqual(["cs-fx-1"]);
    expect(store.getState().browserSessions?.some((s) => s.id === "bs-fx-preview")).toBe(true);
    store.stop();
  });

  it("opens the target picker rather than starting a full-screen session on a fresh Host", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    await client.computer.closeSession("cs-fx-1");
    const start = vi.spyOn(client.computer, "openSession");
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    chooseDestinationMenuItem(/^电脑/);
    const action = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    fireEvent.click(action);
    expect(await screen.findByRole("radio", { name: /Ramulus Preview/i })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    store.stop();
  });

  it("opens Live from a device in Act and leaves sharing and settings unchanged on cancellation", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const start = vi.spyOn(client.computer, "openSession");
    const settings = vi.spyOn(client.computer, "updateSettings");
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      chooseDestinationMenuItem(/^电脑/);
      const button = await view.findByTestId("computer-device-live", {}, DEVICE_READY);
      expect(button.textContent).toBe("实时协同");
      fireEvent.click(button);
      await chooseBookWorkspace();
      const target = await screen.findByRole("radio", { name: /Ramulus Preview/ }, DEVICE_READY);
      expect(screen.getByTestId("computer-live-context").textContent).toContain("长文写作 · 书稿");
      fireEvent.click(target);
      expect(screen.getByRole("button", { name: "共享" })).toBeTruthy();
      expect(screen.queryByText("引导")).toBeNull();
      expect(start).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(settings).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      fireEvent.click(button);
      await chooseBookWorkspace();
      fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }, DEVICE_READY));
      expect(screen.getByRole("dialog").textContent).toContain("在这台电脑上启用实时协同");
      fireEvent.click(screen.getByRole("button", { name: "共享" }));
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(start).toHaveBeenCalledWith(
        "win:101",
        expect.objectContaining({
          hostKey: "local",
          mode: "live",
          liveSubMode: "act",
          workspaceId: "w-book",
        }),
      );
      // The toggle is also enabled in preview. The task field collapses after Live starts listening.
      await waitFor(
        () => {
          const toggle = screen.getByTestId<HTMLButtonElement>("computer-live-loop-toggle");
          expect(toggle.dataset.running).toBe("true");
          expect(toggle.disabled).toBe(false);
          expect(view.container.querySelectorAll(".comp-live-task-field input")).toHaveLength(0);
          expect(screen.queryByText("选择 Agent")).toBeNull();
        },
        { timeout: 4000 },
      );
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("lets the operator choose a Live window when a device hosts two sessions", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const a = await client.computer.openSession("win:101", { mode: "live", liveSubMode: "guide" });
    const b = await client.computer.openSession("display:901", { mode: "live", liveSubMode: "guide" });
    await client.computer.updateSession!(a.id, { customTitle: "Chart review" });
    await client.computer.updateSession!(b.id, { customTitle: "Chart review" });
    const start = vi.spyOn(client.computer, "openSession");
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      chooseDestinationMenuItem(/^电脑/);
      fireEvent.click(await screen.findByRole("button", { name: "选择协同会话" }, DEVICE_READY));
      const dlg = await screen.findByRole("dialog", { name: "选择协同会话" });
      expect(within(dlg).getByRole<HTMLButtonElement>("button", { name: "下一步" }).disabled).toBe(true);
      const items = within(dlg).getAllByRole("radio", { name: /Chart review/ });
      expect(items).toHaveLength(2);
      expect(items.every((node) => node.textContent?.includes(store.getState().host!.name))).toBe(true);
      expect(within(dlg).getByRole("radio", { name: /Ramulus Preview/ })).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("radio", { name: /Studio Display/ }));
      fireEvent.click(within(dlg).getByRole("button", { name: "下一步" }));
      await waitFor(() => expect(useComputerDestStore.getState().route).toEqual({ view: "session", sessionId: b.id }));
      expect(start).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("rejects an offered session when its window was replaced before confirmation", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const a = await client.computer.openSession("win:101", { mode: "live" });
    await client.computer.openSession("display:901", { mode: "live" });
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    const start = vi.spyOn(client.computer, "openSession");
    try {
      chooseDestinationMenuItem(/^电脑/);
      fireEvent.click(await screen.findByRole("button", { name: "选择协同会话" }, DEVICE_READY));
      const dlg = await screen.findByRole("dialog", { name: "选择协同会话" });
      fireEvent.click(within(dlg).getByRole("radio", { name: /Ramulus Preview/ }));
      const state = store.getState();
      vi.spyOn(store, "getState").mockReturnValue({
        ...state,
        computerSessions: (state.computerSessions ?? []).map((s) =>
          s.id === a.id ? { ...s, target: { ...s.target, pid: 989898 } } : s,
        ),
      });
      fireEvent.click(within(dlg).getByRole("button", { name: "下一步" }));
      expect(await screen.findByText(/共享窗口已变更/)).toBeTruthy();
      expect(useComputerDestStore.getState().route).toEqual({ view: "deck" });
      expect(start).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("keeps the Live intent when a device needs system permissions and the operator returns", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const ready = await client.computer.status();
    const probe = vi.spyOn(client.computer, "status").mockResolvedValue({
      ...ready,
      ready: false,
      status: "permissions-required",
      permissions: { accessibility: false, screenRecording: true },
    });
    const start = vi.spyOn(client.computer, "openSession");
    const update = vi.spyOn(client.computer, "updateSettings");
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      chooseDestinationMenuItem(/^电脑/);
      fireEvent.click(await screen.findByTestId("computer-device-live", {}, DEVICE_READY));
      await chooseBookWorkspace();
      const dlg = await screen.findByRole("dialog", { name: "实时协同" }, DEVICE_READY);
      await within(dlg).findByRole("button", { name: /重新检查|重新检测|重新检查权限/ }, DEVICE_READY);
      expect(within(dlg).queryByRole("radio")).toBeNull();
      probe.mockResolvedValue(ready);
      fireEvent.focus(window);
      fireEvent.click(await within(dlg).findByRole("radio", { name: /Ramulus Preview/ }, DEVICE_READY));
      expect(within(dlg).getByRole("button", { name: "共享" })).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("button", { name: "取消" }));
      expect(start).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("returns directly to the one Live session without opening or restarting a session", async () => {
    setViewport(390, 844);
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const session = await client.computer.openSession("win:101", { mode: "live", liveSubMode: "guide" });
    const start = vi.spyOn(client.computer, "openSession");
    const loop = vi.spyOn(client.computer, "startLiveLoop");
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      fireEvent.click(await view.findByRole("button", { name: "电脑" }));
      fireEvent.click(await view.findByRole("button", { name: "返回协同" }, DEVICE_READY));
      expect(useComputerDestStore.getState().route).toEqual({ view: "session", sessionId: session.id });
      expect(start).not.toHaveBeenCalled();
      expect(loop).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("resolves the remote platform independently of the local OS", () => {
    expect(resolveRemoteOsKind("darwin")).toBe("macos");
    expect(resolveRemoteOsKind("macOS")).toBe("macos");
    expect(resolveRemoteOsKind("win32")).toBe("windows");
    expect(resolveRemoteOsKind("Windows_NT")).toBe("windows");
    expect(resolveRemoteOsKind("linux")).toBe("linux");
  });

  it("navigates to the Computer destination on Desktop (1440x900), renders Device Deck, enters desktop, and toggles Cinema Immersion", async () => {
    setViewport(1440, 900);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);

    // Act 1: Device Deck renders with at least one computer card and never renders a floating PiP
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy(), DEVICE_READY);
    expect(container.querySelector(".comp-pip")).toBeNull();
    const enterBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn).toBeTruthy();
      return btn!;
    });

    // Act 2: Clicking Enter Desktop transitions cleanly into the live Computer Stage
    fireEvent.click(enterBtn);
    await waitFor(() =>
      expect(container.querySelector(".comp-dest-warm-slot[data-active='true'] .comp-tab")).toBeTruthy(),
    );
    expect(container.querySelector(".comp-l1-bar")).toBeTruthy();

    // Toggle Cinema Immersion on Desktop -> collapses shell chrome via data-computer-immersive="true"
    fireEvent.click(screen.getByRole("button", { name: /^(沉浸全屏|Immersive fullscreen)$/ }));
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());

    // Opening Co-Pilot dismisses the control center so the drawer is reachable.
    const toolbar = within(container.querySelector<HTMLElement>(".comp-l1-bar")!);
    expect(toolbar.queryByRole("button", { name: /随行|Co-Pilot/ })).toBeNull();
    fireEvent.click(toolbar.getByRole("button", { name: /^(控制栏|Controls)$/ }));
    const center = await screen.findByRole("dialog", { name: /^(控制栏|Controls)$/ });
    fireEvent.click(within(center).getByRole("button", { name: /随行|Co-Pilot/ }));
    expect(center.isConnected).toBe(false);
    await waitFor(() => expect(container.querySelector('.comp-copilot-drawer[data-open="true"]')).toBeTruthy());

    store.stop();
  });

  it("opens direct touch on phone and tablet and auto-immerses in phone landscape", async () => {
    setViewport(390, 844);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    const tabs = [...container.querySelectorAll(".mob-bnav .mob-btab")];
    expect(tabs).toHaveLength(5);
    const computerTab = tabs.find((tab) => /^(电脑|Computer)$/i.test(tab.textContent?.trim() ?? ""));
    expect(computerTab).toBeTruthy();
    fireEvent.click(computerTab!);

    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy());
    const enterBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn).toBeTruthy();
      return btn!;
    });

    fireEvent.click(enterBtn);
    const directSurface = '.comp-gesture-surface[data-touch-mode="direct"]';
    await waitFor(() => expect(container.querySelector(directSurface)).toBeTruthy());
    expect(container.querySelector(".comp-portrait-deck")).toBeNull();
    fireEvent.click(container.querySelector<HTMLButtonElement>(".comp-fdock-pill")!);
    fireEvent.click(container.querySelector<HTMLButtonElement>('.comp-fdock-actions [aria-expanded="false"]')!);
    await waitFor(() => {
      const modText = Array.from(container.querySelectorAll(".comp-fdock-mods .comp-mod-key"))
        .map((el) => el.textContent?.trim())
        .join(" ");
      expect(modText).toContain("⌘");
      expect(modText).not.toContain("Win");
    });

    setViewport(844, 390);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());
    expect(container.querySelector(directSurface)).toBeTruthy();

    setViewport(820, 1180);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeNull());
    expect(container.querySelector(directSurface)).toBeTruthy();

    store.stop();
  });

  it("auto-syncs Mobile detail view on Desktop->Phone resize mid-session and handles two-stage Android hardware Back", async () => {
    setViewport(1440, 900);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    // Enter a Computer session on Desktop
    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() => expect(container.querySelector(".comp-deck-actions .btn.primary")).toBeTruthy());
    fireEvent.click(container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary")!);
    await waitFor(() =>
      expect(container.querySelector('.comp-dest-warm-slot[data-active="true"] .comp-l1-bar')).toBeTruthy(),
    );

    // Enter manual Cinema Immersion
    fireEvent.click(screen.getByRole("button", { name: /^(沉浸全屏|Immersive fullscreen)$/ }));
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());

    // Resize mid-session from Desktop -> Phone Portrait (390x844):
    // Keep the active canvas in mobile detail so the bottom navigation clears the viewer.
    setViewport(390, 844);
    await waitFor(() =>
      expect(container.querySelector('.app[data-tier="mobile"][data-mobile-view="detail"]')).toBeTruthy(),
    );
    expect(container.querySelector(".mob-bnav-wrap")?.classList.contains("is-hidden")).toBe(true);

    // 1st Android hardware Back press exits manual Cinema Immersion, keeping the active session
    const ev1 = new CustomEvent("ramulus:back-navigation", { cancelable: true });
    window.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeNull());
    expect(container.querySelector('.comp-gesture-surface[data-touch-mode="direct"]')).toBeTruthy();

    // 2nd Android hardware Back press pops cleanly back to Device Deck and restores MobileBottomNav
    const ev2 = new CustomEvent("ramulus:back-navigation", { cancelable: true });
    window.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy());
    await waitFor(() => expect(container.querySelector('.app[data-mobile-view="hub"]')).toBeTruthy());

    store.stop();
  });

  it("ignores a slow probe when a different Host reuses the local key without a cache reset", async () => {
    const oldClient = createFixtureClient({ latencyMs: 0, script: false });
    const previous = await oldClient.computer.status();
    let release!: (s: typeof previous) => void;
    const oldCall = new Promise<typeof previous>((done) => {
      release = done;
    });
    const first = vi.spyOn(oldClient.computer, "status").mockImplementation(() => oldCall);
    const oldStore = createHostStore(oldClient);
    await oldStore.start();
    const oldView = render(<Workbench store={oldStore} platform={webPlatform()} storageKey={null} />);
    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() => expect(first).toHaveBeenCalled());
    oldView.unmount();
    oldStore.stop();
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const current = vi
      .spyOn(client.computer, "status")
      .mockResolvedValue({ ...previous, status: "permissions-required", ready: false });
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      chooseDestinationMenuItem(/^电脑/);
      await waitFor(() => expect(current).toHaveBeenCalled());
      await waitFor(() =>
        expect(view.container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
          /配置权限|Check permissions/i,
        ),
      );
      await act(async () => {
        release(previous);
        await oldCall;
      });
      expect(view.container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /配置权限|Check permissions/i,
      );
      expect(useComputerDestStore.getState().hostSnapshots.local?.status?.ready).toBe(false);
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
      oldClient.dispose();
    }
  });

  it("refreshes on a new device grant and drops disabled, disconnected or revoked targets", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const status = vi.spyOn(client.computer, "status");
    const base = createHostStore(client);
    await base.start();
    const source: HostSourceSummary = {
      key: "remote-mac",
      reference: "grant-1",
      host: null,
      name: "Remote Mac",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: null,
      capabilities: ["computer"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 3,
    };
    const paired = await client.computer.openSession("win:101", { mode: "live" });
    let state = {
      ...base.getState(),
      hostSources: [source],
      computerSessions: [{ ...paired, id: "grant-1~paired", customTitle: "Team budget" }],
    };
    const listeners = new Set<() => void>();
    const store = {
      ...base,
      getState: () => state,
      subscribeTree(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const update = (patch: Partial<HostSourceSummary>) =>
      act(() => {
        state = { ...state, hostSources: [{ ...source, ...patch }] };
        for (const notify of listeners) notify();
      });
    const snapshot = () => useComputerDestStore.getState().hostSnapshots[source.key];
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      chooseDestinationMenuItem(/^电脑/);
      await waitFor(() => expect(snapshot()?.targets.length).toBeGreaterThan(0), DEVICE_READY);
      expect(view.getByTestId("computer-device-live").textContent).toBe("返回协同");
      expect(view.container.querySelector(".comp-deck-sessions")?.textContent).toContain("Team budget");
      update({ rttMs: 5 });
      expect(status).toHaveBeenCalledTimes(1);
      update({ reference: "grant-2" });
      expect(view.container.querySelector(".comp-deck-sessions")).toBeNull();
      expect(snapshot()?.targets).toEqual([]);
      await waitFor(() => expect(snapshot()?.targets.length).toBeGreaterThan(0), DEVICE_READY);
      expect(status).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("computer-device-live").textContent).toBe("实时协同");
      update({ reference: "grant-2", capabilities: ["read"] });
      expect(view.queryByTestId("computer-device-live")).toBeNull();
      expect(snapshot()).toBeUndefined();
      expect(status).toHaveBeenCalledTimes(2);
      update({});
      await waitFor(() => expect(snapshot()?.status?.ready).toBe(true), DEVICE_READY);
      update({ connection: "reconnecting" });
      expect(snapshot()).toBeUndefined();
      update({ connection: "live" });
      await waitFor(() => expect(snapshot()?.status?.ready).toBe(true), DEVICE_READY);
      update({ enabled: false });
      expect(snapshot()).toBeUndefined();
      expect(status).toHaveBeenCalledTimes(4);
    } finally {
      view.unmount();
      base.stop();
      client.dispose();
    }
  });

  it.each(["status", "listTargets"] as const)(
    "invalidates readiness after %s fails and retries once on focus",
    async (step) => {
      const client = createFixtureClient({ latencyMs: 0, script: false });
      const status = vi.spyOn(client.computer, "status");
      const targets = vi.spyOn(client.computer, "listTargets");
      const store = createHostStore(client);
      await store.start();
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const snapshot = () => useComputerDestStore.getState().hostSnapshots.local;
      try {
        chooseDestinationMenuItem(/^电脑/);
        await waitFor(() => expect(snapshot()?.targets.length).toBeGreaterThan(0), DEVICE_READY);
        (step === "status" ? status : targets).mockRejectedValueOnce(new Error("Probe failed"));
        fireEvent.click(view.container.querySelector(".comp-deck-refresh")!);
        await waitFor(
          () =>
            expect(snapshot()).toMatchObject({ error: expect.any(String), status: null, targets: [], loading: false }),
          DEVICE_READY,
        );
        expect(view.queryByTestId("computer-device-live")).toBeNull();
        expect(view.container.querySelector(".comp-deck-note[role=alert]")?.textContent).toBeTruthy();
        expect(view.container.querySelector(".comp-deck-actions")?.textContent).toContain("重新检测");
        fireEvent.focus(window);
        await waitFor(() => expect(snapshot()?.status?.ready).toBe(true), DEVICE_READY);
        expect(snapshot()?.error).toBeNull();
        expect(status).toHaveBeenCalledTimes(3);
        expect(targets).toHaveBeenCalledTimes(step === "status" ? 2 : 3);
      } finally {
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it("clears cached targets when the picker detects revoked system permissions", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const ready = await client.computer.status();
    const status = vi.spyOn(client.computer, "status");
    const store = createHostStore(client);
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    const snapshot = () => useComputerDestStore.getState().hostSnapshots.local;
    try {
      chooseDestinationMenuItem(/^电脑/);
      await waitFor(() => expect(snapshot()?.targets.length).toBeGreaterThan(0), DEVICE_READY);
      status.mockResolvedValue({ ...ready, status: "permissions-required", ready: false });
      fireEvent.click(view.container.querySelector(".comp-deck-actions .comp-deck-btn-sec")!);
      await waitFor(() => expect(snapshot()?.status?.status).toBe("permissions-required"), DEVICE_READY);
      expect(snapshot()?.targets).toEqual([]);
      expect(snapshot()?.error).toBeNull();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("keeps a newer permission result when Start service completes after Refresh", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const ready = await client.computer.status();
    let release!: () => void;
    const pending = new Promise<typeof ready>((resolve) => {
      release = () => resolve(ready);
    });
    const reconnect = vi.fn(() => pending);
    const targets = vi.spyOn(client.computer, "listTargets");
    vi.spyOn(client.computer, "status")
      .mockResolvedValueOnce({ ...ready, status: "unavailable", ready: false, connected: false })
      .mockResolvedValue({ ...ready, status: "permissions-required", ready: false });
    const store = createHostStore({ ...client, computer: { ...client.computer, reconnect } });
    await store.start();
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    const snapshot = () => useComputerDestStore.getState().hostSnapshots.local;
    try {
      chooseDestinationMenuItem(/^电脑/);
      fireEvent.click(await screen.findByRole("button", { name: /启动服务|Start service/i }, DEVICE_READY));
      expect(reconnect).toHaveBeenCalledTimes(1);
      fireEvent.click(view.container.querySelector(".comp-deck-refresh")!);
      await waitFor(() => expect(snapshot()?.status?.status).toBe("permissions-required"), DEVICE_READY);
      await act(async () => {
        release();
        await pending;
      });
      expect(snapshot()?.status?.status).toBe("permissions-required");
      expect(snapshot()?.loading).toBe(false);
      expect(targets).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("re-probes non-ready Computer hosts on window focus and clears stale permissions-required state", async () => {
    setViewport(1440, 900);
    let ready = false;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const statusSpy = async () => ({
      ready,
      status: (ready ? "ready" : "permissions-required") as "ready" | "permissions-required",
      version: "2.0.0-fixture",
      message: ready ? null : "Ramulus needs macOS Accessibility and Screen Recording access.",
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: ready, screenRecording: true },
      activeSessions: 0,
    });
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: statusSpy,
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /配置权限|Check permissions/i,
      ),
    );

    // Grant permissions externally and return focus to Ramulus -> Device Deck updates automatically.
    ready = true;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /继续桌面|进入桌面|Resume Desktop|Enter Desktop/i,
      ),
    );

    store.stop();
  });

  it("shows honest service-offline recovery CTA on Device Deck, skips listTargets while offline, and recovers via Start service", async () => {
    setViewport(1440, 900);
    let ready = false;
    let listTargetsCalls = 0;
    let reconnectCalls = 0;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const buildStatus = () => ({
      ready,
      status: (ready ? "ready" : "unavailable") as "ready" | "unavailable",
      version: ready ? "0.2.0" : null,
      message: ready ? null : "Ramulus Computer daemon is not connected.",
      connected: ready,
      platform: "darwin",
      arch: "arm64",
      encoders: ready ? ["videotoolbox"] : [],
      capabilities: { pointerShape: ready, backgroundInput: ready },
      activeSessions: 0,
    });
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: async () => buildStatus(),
        reconnect: async () => {
          reconnectCalls += 1;
          ready = true;
          return buildStatus();
        },
        listTargets: async (opts?: Parameters<typeof origComputer.listTargets>[0]) => {
          listTargetsCalls += 1;
          return origComputer.listTargets(opts);
        },
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);
    const startServiceBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn?.textContent).toMatch(/启动服务|Start service/i);
      return btn!;
    });
    expect(container.querySelector(".comp-deck-title-row .tag")?.textContent).toMatch(/服务未运行|Service offline/i);
    // Must not hammer /api/computer/targets while the daemon is unavailable.
    expect(listTargetsCalls).toBe(0);

    // Clicking Start service calls reconnect() and transitions straight to Enter/Resume desktop.
    fireEvent.click(startServiceBtn);
    await waitFor(() => expect(reconnectCalls).toBe(1));
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /继续桌面|进入桌面|Resume Desktop|Enter Desktop/i,
      ),
    );
    expect(listTargetsCalls).toBeGreaterThanOrEqual(1);

    store.stop();
  });

  it("populates Device Deck capabilities on initial mount under React StrictMode without needing manual refresh", async () => {
    setViewport(1440, 900);
    let statusCalls = 0;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: async (signal?: AbortSignal, opts?: { fresh?: boolean }) => {
          statusCalls += 1;
          if (signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          return origComputer.status(signal, opts);
        },
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(
      <StrictMode>
        <Workbench store={store} platform={webPlatform()} storageKey={null} />
      </StrictMode>,
    );

    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy(), DEVICE_READY);
    await waitFor(() => {
      const meta = container.querySelector(".comp-deck-meta")?.textContent ?? "";
      expect(meta).toContain("VideoToolbox");
    });
    expect(statusCalls).toBe(1);

    store.stop();
  });
});
