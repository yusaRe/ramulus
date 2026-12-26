import { createHostStore, type HostSourceSummary, type HostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preloadCompanionSurfaces } from "../destinations/companion-views.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import { Workbench } from "../Workbench.tsx";
import {
  clampSidebarWidth,
  computeSeats,
  currentStageSplitCapability,
  getViewport,
  RAIL,
  RB_FLOOR,
  SB_FLOOR,
  STAGE_DUAL_MIN,
  useKeyboardInset,
  useStageSplitCapability,
} from "./context.ts";
import { dispatchNativeKeyboardEvent, keyboardVisible, useKeyboardStyles, useKeyboardValue } from "./keyboard.ts";
import { isMobileCompanionTalk } from "./mobile-shell-meta.ts";
import { chooseDestinationMenuItem } from "./navigation.test-support.ts";

afterEach(() => cleanup());

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function pressPrimaryShortcut(key: string) {
  fireEvent.keyDown(window, { key, ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }) });
}

describe("responsive layout solver (computeSeats)", () => {
  it("never traps the right sidebar in sheet mode when saved rbw is below the dock floor", () => {
    for (const width of [1440, 1250, 1140, 1040]) {
      const seats = computeSeats(width, 820, { sbw: 288, rbw: 220, left: true, right: true });
      expect(seats.tier).toBe("wide");
      expect(seats.right).toBe("dock");
      expect(seats.rightDocked).toBe(true);
      expect(seats.rightW).toBeGreaterThanOrEqual(RB_FLOOR);
      expect(seats.leftDocked).toBe(true);
      expect(seats.leftW).toBeGreaterThanOrEqual(SB_FLOOR);
      expect(width - RAIL - seats.leftW - seats.rightW).toBeGreaterThanOrEqual(STAGE_DUAL_MIN);
    }
  });

  it("cooperatively compresses both sidebars in wide tier (1040–1240px) instead of overlaying the stage", () => {
    const s1140 = computeSeats(1140, 760, { sbw: 288, rbw: 308, left: true, right: true });
    expect(s1140.tier).toBe("wide");
    expect(s1140.leftDocked).toBe(true);
    expect(s1140.rightDocked).toBe(true);
    expect(s1140.leftW).toBeGreaterThanOrEqual(SB_FLOOR);
    expect(s1140.rightW).toBeGreaterThanOrEqual(RB_FLOOR);
    expect(1140 - RAIL - s1140.leftW - s1140.rightW).toBeGreaterThanOrEqual(550);

    const s1040 = computeSeats(1040, 760, { sbw: 360, rbw: 360, left: true, right: true });
    expect(s1040.leftW).toBe(SB_FLOOR);
    expect(s1040.rightW).toBe(RB_FLOOR);
    expect(1040 - RAIL - s1040.leftW - s1040.rightW).toBe(1040 - RAIL - SB_FLOOR - RB_FLOOR);
  });

  it("is strictly monotonic in docked panel capacity from 390px to 1600px (no 900→940px undocking cliff)", () => {
    let maxDockedSeen = 0;
    for (let w = 390; w <= 1600; w += 10) {
      const s = computeSeats(w, 844, { sbw: 288, rbw: 308, left: true, right: true, dockPriority: "right" });
      const docked = (s.leftDocked ? 1 : 0) + (s.rightDocked ? 1 : 0);
      expect(docked).toBeGreaterThanOrEqual(maxDockedSeen);
      maxDockedSeen = docked;
    }
    expect(maxDockedSeen).toBe(2);
  });

  it("enforces mutual-exclusion single dock in medium-dock (860–1039px)", () => {
    const leftFirst = computeSeats(960, 760, { sbw: 288, rbw: 308, left: true, right: true, dockPriority: "left" });
    expect(leftFirst.tier).toBe("medium-dock");
    expect(leftFirst.leftDocked).toBe(true);
    expect(leftFirst.rightDocked).toBe(false);
    expect(leftFirst.rightW).toBe(0);

    const rightFirst = computeSeats(960, 760, { sbw: 288, rbw: 308, left: true, right: true, dockPriority: "right" });
    expect(rightFirst.tier).toBe("medium-dock");
    expect(rightFirst.leftDocked).toBe(false);
    expect(rightFirst.rightDocked).toBe(true);
    expect(rightFirst.leftW).toBe(0);
    expect(rightFirst.rightW).toBeGreaterThanOrEqual(RB_FLOOR);
  });

  it("uses symmetric scrimmed sheets in medium-sheet (720–859px) and mobile shell below 720px or short landscape", () => {
    const tablet = computeSeats(820, 1180, { sbw: 288, rbw: 308, left: true, right: true });
    expect(tablet.tier).toBe("medium-sheet");
    expect(tablet.compact).toBe(false);
    expect(tablet.left).toBe("sheet");
    expect(tablet.right).toBe("sheet");

    const phone = computeSeats(390, 844, { sbw: 288, rbw: 308, left: true, right: true });
    expect(phone.tier).toBe("mobile");
    expect(phone.compact).toBe(true);
    expect(phone.left).toBe("hub");
    expect(phone.right).toBe("bottom-sheet");

    const landscape = computeSeats(844, 390, { sbw: 288, rbw: 308, left: true, right: true });
    expect(landscape.tier).toBe("mobile");
    expect(landscape.compact).toBe(true);
  });

  it("respects hasSidebar=false and aligns Resizer clamping with dock floors", () => {
    const noLeft = computeSeats(1080, 760, { sbw: 320, rbw: 308, left: true, right: true, hasSidebar: false });
    expect(noLeft.leftDocked).toBe(false);
    expect(noLeft.leftW).toBe(0);
    expect(noLeft.rightDocked).toBe(true);
    expect(noLeft.rightW).toBe(308);

    expect(clampSidebarWidth("left", 150, 1280)).toBe(SB_FLOOR);
    expect(clampSidebarWidth("right", 150, 1280)).toBe(RB_FLOOR);
  });
});

describe("responsive shell transitions and mobile-native UX", () => {
  it("opens new tabs directly in an empty split while retaining content search and the drop hint", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const originalTab = screen.getByRole("tab", { selected: true });

      fireEvent.click(screen.getByRole("button", { name: "向右分屏" }));
      const actions = within(screen.getByRole("group", { name: "空白窗格" }));
      expect(document.activeElement).toBe(actions.getByRole("button", { name: "新建 Agent" }));
      expect(actions.getByRole("button", { name: "电脑屏幕会话" })).toBeTruthy();
      expect(actions.getByRole("button", { name: "新建终端" })).toBeTruthy();
      expect(screen.getByText("也可以把标签拖到这里")).toBeTruthy();

      const search = actions.getByRole("button", { name: "打开内容…" });
      const browser = actions.getByRole("button", { name: "浏览器" });
      const pane = browser.closest<HTMLElement>(".pane");
      if (!pane) throw new Error("Expected an empty split pane");
      fireEvent.click(search);
      // The first palette open imports the dialog lazily, even when the shell is already live.
      expect(await screen.findByRole("dialog", { name: "打开内容…" }, { timeout: 4_000 })).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.click(browser);

      expect(await within(pane).findByRole("tab", { name: /浏览器/, selected: true })).toBeTruthy();
      expect(originalTab.isConnected).toBe(true);
      expect(originalTab.getAttribute("aria-selected")).toBe("true");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("counts and lists only top-level Agents across phone status filters without surfacing level-2+ child Agents", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const cards = () => [...document.querySelectorAll(".mob-agent-main")];

      const allTab = screen.getByRole("tab", { name: /^全部/ });
      expect(allTab.querySelector(".num")?.textContent).toBe(String(cards().length));
      expect(cards().some((card) => card.textContent?.includes("完善仓库 Wiki 工作台"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("源码引用校验"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("检查清理路径"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("双语链接对齐"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("核对 StrictMode 双挂载"))).toBe(false);

      // Needs you: includes level-1 waiting/failed Agents, excludes level-2 child ("源码引用校验")
      const needsTab = screen.getByRole("tab", { name: /^需要你/ });
      fireEvent.click(needsTab);
      expect(needsTab.getAttribute("aria-selected")).toBe("true");
      expect(needsTab.querySelector(".num")?.textContent).toBe(String(cards().length));
      expect(cards().some((card) => card.textContent?.includes("完善仓库 Wiki 工作台"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("审阅渲染器订阅清理"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("源码引用校验"))).toBe(false);
      expect(document.querySelector(".mob-subagent-row")).toBeNull();

      // In progress: level-2 running child ("检查清理路径") must not be listed
      const progressTab = screen.getByRole("tab", { name: /^进行中/ });
      fireEvent.click(progressTab);
      expect(progressTab.getAttribute("aria-selected")).toBe("true");
      expect(cards().some((card) => card.textContent?.includes("检查清理路径"))).toBe(false);
      expect(progressTab.querySelector(".num")).toBeNull();
      expect(cards()).toHaveLength(0);

      // Done: includes level-1 done Agents, excludes level-2 ("双语链接对齐", "审计事件退订测试"), level-3 ("核对 StrictMode 双挂载"), and archived
      const doneTab = screen.getByRole("tab", { name: /^已完成/ });
      fireEvent.click(doneTab);
      expect(doneTab.getAttribute("aria-selected")).toBe("true");
      expect(doneTab.querySelector(".num")?.textContent).toBe(String(cards().length));
      expect(cards().some((card) => card.textContent?.includes("复核主题预设对比度"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("完善仓库 Wiki 工作台 · 另一版"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("双语链接对齐"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("审计事件退订测试"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("核对 StrictMode 双挂载"))).toBe(false);
      expect(cards().some((card) => card.textContent?.includes("旧 Run 契约清理"))).toBe(false);
      expect(document.querySelector(".mob-subagent-row")).toBeNull();

      fireEvent.click(allTab);
      expect(cards().some((card) => card.textContent?.includes("完善仓库 Wiki 工作台"))).toBe(true);
      expect(cards().some((card) => card.textContent?.includes("双语链接对齐"))).toBe(false);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("preserves desktop dual-dock intent across wide → medium-dock → wide and supports medium-sheet scrim", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1250, 780);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("wide");
      expect(app?.dataset.left).toBe("on");

      // Open right inspector at 1250px: both dock cleanly
      fireEvent.click(screen.getByRole("button", { name: "右侧栏" }));
      expect(app?.dataset.rightSeat).toBe("dock");
      expect(app?.dataset.right).toBe("on");
      expect(app?.dataset.left).toBe("on");

      // Shrink into medium-dock (960px): mutual-exclusion single dock (right was last interacted with)
      await act(async () => setViewport(960, 760));
      expect(app?.dataset.tier).toBe("medium-dock");
      expect(app?.dataset.right).toBe("on");
      expect(app?.dataset.left).toBe("off");

      // Click left toggle in medium-dock: left docks and right yields smoothly
      const topLeftToggle = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]');
      expect(topLeftToggle).toBeTruthy();
      fireEvent.click(topLeftToggle as HTMLButtonElement);
      expect(app?.dataset.left).toBe("on");
      expect(app?.dataset.right).toBe("off");

      // Widen back to 1250px: BOTH desktop docked intents automatically restore!
      await act(async () => setViewport(1250, 780));
      expect(app?.dataset.tier).toBe("wide");
      expect(app?.dataset.left).toBe("on");
      expect(app?.dataset.right).toBe("on");

      // Shrink to tablet portrait (820x1180): symmetric scrimmed sheets, temporary right sheet starts closed
      await act(async () => setViewport(820, 1180));
      expect(app?.dataset.tier).toBe("medium-sheet");
      expect(app?.dataset.rightSeat).toBe("sheet");
      expect(app?.dataset.right).toBe("off");

      fireEvent.click(screen.getByRole("button", { name: "右侧栏" }));
      expect(app?.dataset.right).toBe("on");
      // Clicking the scrim closes the right glass sheet
      const scrim = document.querySelector<HTMLButtonElement>(".drawer-scrim");
      expect(scrim).toBeTruthy();
      fireEvent.click(scrim as HTMLButtonElement);
      expect(app?.dataset.right).toBe("off");

      // Chromium emits pointerdown before touchstart. A later pointercancel belongs
      // to that pointer, not to the finger still controlling the drawer.
      const stage = document.querySelector<HTMLElement>(".stage")!;
      const finger = (x: number) => ({ identifier: 7, clientX: x, clientY: 260 });
      fireEvent.pointerDown(stage, { pointerId: 8, pointerType: "touch", clientX: 32, clientY: 260 });
      fireEvent.touchStart(stage, { touches: [finger(32)] });
      fireEvent.pointerCancel(stage, { pointerId: 8, pointerType: "touch" });
      fireEvent.touchMove(stage, { touches: [finger(145)], changedTouches: [finger(145)] });
      fireEvent.touchEnd(stage, { touches: [], changedTouches: [finger(145)] });
      expect(app?.dataset.sheet).toBe("on");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("uses the active Talk key after restoring a desktop group and keeps detail tabs and splits distinct", () => {
    const restored = { dest: "companion", mobileTab: "companion", mobileView: "detail" } as const;
    expect(isMobileCompanionTalk(restored, "companion-talk:ramulus", false)).toBe(true);
    expect(isMobileCompanionTalk({ ...restored, mobileView: "hub" }, "companion-talk:ramulus", false)).toBe(false);
    expect(isMobileCompanionTalk(restored, "companion-talk:ramulus", true)).toBe(false);
    expect(isMobileCompanionTalk(restored, "companion-settings:ramulus", false)).toBe(false);
    expect(isMobileCompanionTalk({ ...restored, mobileTab: "more" }, "companion-talk:ramulus", false)).toBe(false);
  });

  it("opens the inbox first and unwinds Talk → inbox → Workbench on Android Back", async () => {
    await preloadCompanionSurfaces();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const entry = await screen.findByRole("button", { name: "伙伴" });
      expect(entry.querySelector(".mob-companion-label")?.textContent).toContain("伙伴");
      expect(entry.querySelector(".mob-btab-companion")).toBeTruthy();
      fireEvent.click(entry);
      const dialog = await screen.findByRole("dialog", { name: "伙伴即将开放" });
      expect(dialog.classList.contains("is-mobile-sheet")).toBe(false);
      expect(dialog.querySelector(".dlg-grab-zone")).toBeNull();
      await waitFor(() => expect(dialog.querySelector(".dlg-illustration .companion-avatar")).toBeTruthy());
      expect(document.querySelector(".app")?.getAttribute("data-mobile-tab")).toBe("workbench");
      expect(document.querySelector(".mob-companion-inbox")).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      const pin = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
      expect(document.querySelector(".companion-talk-stage")).toBeNull();
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("hub");
      expect(screen.queryByRole("button", { name: "工作区与详情" })).toBeNull();
      fireEvent.click(pin);
      await screen.findByRole("button", { name: "返回" });
      const toInbox = new CustomEvent("ramulus:back-navigation", { cancelable: true });
      fireEvent(window, toInbox);
      expect(toInbox.defaultPrevented).toBe(true);
      expect(await screen.findByRole("button", { name: /^Ramulus · 已置顶/ })).toBe(pin);
      const list = document.querySelector<HTMLElement>(".mob-companion-list")!;
      const search = within(list).getByRole("textbox", { name: "搜索伙伴" }) as HTMLInputElement;
      fireEvent.change(search, { target: { value: "Owl" } });
      expect(list.querySelector(".companion-pin-shelf")).toBeNull();
      list.scrollTop = 87;
      fireEvent.keyDown(search, { key: "Enter" });
      const talkBack = await screen.findByRole("button", { name: "返回" });
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("detail");
      fireEvent.click(talkBack);
      expect(document.querySelector(".mob-companion-list")).toBe(list);
      expect(list.scrollTop).toBe(87);
      expect(search.value).toBe("Owl");
      fireEvent(window, new CustomEvent("ramulus:back-navigation", { cancelable: true }));
      expect(search.value).toBe("");
      expect(list.querySelectorAll(".companion-row")).toHaveLength(2);
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("hub");
      const back = new CustomEvent("ramulus:back-navigation", { cancelable: true });
      fireEvent(window, back);
      expect(back.defaultPrevented).toBe(true);
      const app = document.querySelector<HTMLElement>(".app")!;
      expect(app.dataset.mobileTab).toBe("workbench");
      expect(app.dataset.mobileView).toBe("hub");
      expect(screen.getByRole("button", { name: "工作台" }).getAttribute("aria-current")).toBe("page");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("opens the notified Companion only after opt-in and returns through the inspector to the inbox", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { treeCacheKey: null });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const target = store.getState().companions.find((p) => p.name.includes("Otter"))!;
      fireEvent(
        window,
        new CustomEvent("ramulus:notification-click", {
          detail: { companionId: target.companionId, hostId: target.hostId },
        }),
      );
      expect(document.querySelector(".companion-talk-stage")).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      const inspector = await screen.findByRole("button", { name: "工作区与详情" });
      expect(
        document.querySelector(".companion-talk-stage[data-phone-talk]")?.getAttribute("data-companion-space"),
      ).toBe(target.companionId);
      fireEvent.click(inspector);
      await screen.findByRole("button", { name: "关闭右侧栏" });
      const back = () => fireEvent(window, new CustomEvent("ramulus:back-navigation", { cancelable: true }));
      back();
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("detail");
      expect(document.querySelector(".mob-insp-sheet.is-on")).toBeNull();
      back();
      const inbox = await screen.findByRole("region", { name: "伙伴" });
      fireEvent.click(within(inbox).getByRole("button", { name: /^Ramulus · 已置顶/ }));
      await screen.findByRole("button", { name: "返回" });
      const scroll = document.querySelector(".companion-talk-stage[data-phone-talk] .companion-stream-scroll")!;
      const swipe = (cancel: boolean) => {
        const finger = (clientX: number) => ({ identifier: 47, clientX, clientY: 340 });
        fireEvent.touchStart(scroll, { touches: [finger(76)] });
        fireEvent.touchMove(scroll, { touches: [finger(281)], changedTouches: [finger(281)] });
        fireEvent[cancel ? "touchCancel" : "touchEnd"](scroll, { touches: [], changedTouches: [finger(281)] });
      };
      swipe(true);
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("detail");
      swipe(false);
      expect(document.querySelector(".app")?.getAttribute("data-mobile-view")).toBe("hub");
      expect(inbox.hasAttribute("hidden")).toBe(false);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("settles an Agent swipe from release, ignores interrupted finishes and commits the Hub immediately", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { treeCacheKey: null });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const app = document.querySelector<HTMLElement>(".app")!;
      await waitFor(() => expect(app.querySelector(".mob-agent-main")).toBeTruthy());
      const list = app.querySelector<HTMLElement>(".mob-hub-scroll")!;
      list.scrollTop = 128;
      fireEvent.click(app.querySelector(".mob-agent-main")!);
      const stage = app.querySelector<HTMLElement>(".stage")!;
      await waitFor(() => expect(stage.querySelector("[data-shell-swipe=reading]")).toBeTruthy());
      const top = app.querySelector<HTMLElement>('.mob-top[data-mode="detail"]')!;
      const reading = stage.querySelector("[data-shell-swipe=reading]")!;
      const finger = (clientX: number) => ({ identifier: 31, clientX, clientY: 240 });
      const move = (dx: number) =>
        fireEvent.touchMove(reading, { touches: [finger(80 + dx)], changedTouches: [finger(80 + dx)] });
      fireEvent.touchStart(reading, { touches: [finger(80)] });
      move(100);
      move(130);
      move(72);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(stage.style.translate).toBe("72px");
      expect(top.style.translate).toBe(stage.style.translate);
      expect(app.querySelector<HTMLElement>(".mob-swipe-shadow")?.style.translate).toBe(stage.style.translate);
      expect(app.style.cssText).not.toContain("--swipe-back-");
      fireEvent.touchCancel(reading, { touches: [], changedTouches: [finger(152)] });
      expect(stage.style.translate).toBe("");
      expect(top.style.translate).toBe("");
      expect(list.style.transform).toBe("");
      expect(app.dataset.mobileView).toBe("detail");

      const swipe = (dx: number) => {
        fireEvent.touchStart(reading, { touches: [finger(80)] });
        move(dx);
        expect(app.querySelector(".mob-hub[inert] .mob-hub-scroll")).toBe(list);
        expect(list.scrollTop).toBe(128);
        expect(stage.style.translate).toBe(`${dx}px`);
        fireEvent.touchEnd(reading, { touches: [], changedTouches: [finger(80 + dx)] });
      };
      const finishes: Array<() => void> = [];
      stage.getAnimations = () => [
        {
          transitionProperty: "translate",
          finished: new Promise<void>((resolve) => finishes.push(resolve)),
          cancel: vi.fn(),
        } as unknown as Animation,
      ];

      swipe(38);
      expect(app.dataset.mobileView).toBe("detail");
      expect(app.dataset.swipeSettle).toBe("return");
      expect(stage.style.translate).toBe("0px");
      swipe(180);
      expect(app.dataset.mobileView).toBe("hub");
      expect(app.dataset.swipeSettle).toBe("commit");
      expect(stage.style.translate).toBe("390px");
      await act(async () => finishes[0]!());
      expect(app.dataset.swipeSettle).toBe("commit");
      await act(async () => finishes[1]!());
      expect(app.dataset.swipeSettle).toBeUndefined();
      expect(app.classList.contains("is-swiping-back")).toBe(false);
      expect(stage.style.translate).toBe("");
      expect(list.style.transform).toBe("");
      expect(list.scrollTop).toBe(128);
      expect(app.querySelector(".mob-swipe-shadow")).toBeNull();
      expect(app.querySelector(".mob-hub:not([inert])")).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("renders mobile-native Hub, Detail stack, Bottom Nav, Bottom Inspector Sheet, Open-Tabs Sheet and 1-tap Settings", async () => {
    // The destination shell and the nested Talk and Sanctuary views load independently.
    await preloadCompanionSurfaces();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("mobile");
      expect(app?.dataset.mobileView).toBe("hub");

      // Unified 5-tab bottom bar (Workbench · Companion · [+] New · Computer · More) is visible on Hub with no detached FAB
      const bottomNav = screen.getByRole("navigation", { name: "底部导航" });
      expect(bottomNav).toBeTruthy();
      expect(bottomNav.querySelectorAll(".mob-btab").length).toBe(5);
      expect(document.querySelector(".mob-fab")).toBeNull();
      expect(screen.getByRole("button", { name: "工作台" }).getAttribute("aria-current")).toBe("page");
      expect(screen.getByRole("button", { name: "新建" })).toBeTruthy();

      // Attention banner and Agent cards load from fixture
      await waitFor(() => expect(screen.getAllByText(/完善仓库 Wiki 工作台/).length).toBeGreaterThan(0));

      // Tucking the Hub is temporary until a drop actually succeeds.
      const card = document.querySelector<HTMLElement>(".mob-agent-card")!;
      const list = document.querySelector<HTMLElement>(".mob-hub-scroll")!;
      list.scrollTop = 128;
      for (const id of [81, 82, 83]) {
        const press = { pointerId: id, pointerType: "touch", clientX: 100, clientY: 375 };
        fireEvent.pointerDown(card, press);
        fireEvent.pointerMove(card, { ...press, clientX: 220 });
        expect(app?.dataset.mobileView).toBe("detail");
        if (id === 81) fireEvent.pointerCancel(card, press);
        if (id === 82) fireEvent.touchStart(document.body, { touches: [{}, {}] });
        if (id === 83) fireEvent.keyDown(window, { key: "Escape" });
        expect(app?.dataset.mobileView).toBe("hub");
        expect(document.querySelector(".mob-hub-scroll")).toBe(list);
        expect(list.scrollTop).toBe(128);
      }

      // Tap an Agent card → drills into Detail view, hiding bottom nav
      fireEvent.click(screen.getAllByText(/完善仓库 Wiki 工作台/)[0] as HTMLElement);
      expect(app?.dataset.mobileView).toBe("detail");
      expect(document.querySelector(".mob-bnav-wrap.is-hidden")).toBeTruthy();

      // Open Inspector Bottom Sheet
      fireEvent.click(screen.getByRole("button", { name: "工作区与详情" }));
      expect(document.querySelector(".mob-insp-sheet.is-on")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
      expect(document.querySelector(".mob-insp-sheet.is-on")).toBeNull();

      // Open Mobile Open-Tabs Sheet via title pill: rendered inside draggable BottomSheet with `.pop.is-sheet` and no desktop "关闭当前窗组"
      const titleBtn = document.querySelector<HTMLButtonElement>(".mob-title-btn");
      expect(titleBtn).toBeTruthy();
      fireEvent.click(titleBtn as HTMLButtonElement);
      const sheet = document.querySelector<HTMLElement>(".pop.is-sheet");
      expect(sheet?.style.width).toBe("100%");
      expect(sheet?.style.minWidth).toMatch(/^0(?:px)?$/);
      expect(sheet?.style.maxWidth).toBe("none");
      expect(document.querySelector(".pop-rsheet-host .rsheet.pop-rsheet")).toBeTruthy();
      expect(screen.queryByText("关闭当前窗组")).toBeNull();
      fireEvent.click(document.querySelector(".pop-rsheet-host .rsheet-scrim") as HTMLElement);
      expect(document.querySelector(".pop.is-sheet")).toBeNull();

      // Tap Back → returns to Workbench Hub and restores Bottom Nav
      fireEvent.click(screen.getByRole("button", { name: "返回" }));
      expect(app?.dataset.mobileView).toBe("hub");
      expect(document.querySelector(".mob-bnav-wrap.is-hidden")).toBeNull();

      // Switch across Companion, standalone (+) Create primary page, and More without hook-order crashes
      fireEvent.click(screen.getByRole("button", { name: "伙伴" }));
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      await waitFor(() => expect(app?.dataset.mobileTab).toBe("companion"));
      expect(document.querySelector(".mob-substrip")).toBeNull();
      const inbox = await screen.findByRole("region", { name: "伙伴" });
      const buddy = await within(inbox).findByRole("button", { name: /^Owl · 代码审阅 · 处理中/ });
      expect(app?.dataset.mobileView).toBe("hub");
      expect(document.querySelector(".mob-bnav-wrap.is-hidden")).toBeNull();
      expect(document.querySelector(".stage")?.hasAttribute("inert")).toBe(true);
      fireEvent.click(buddy);
      const backToList = await screen.findByRole("button", { name: "返回" });
      expect(document.querySelector(".mob-bnav-wrap, .mob-companion-drawer")).toBeNull();
      expect(app?.dataset.mobileView).toBe("detail");
      expect(document.querySelector(".companion-mobile-identity")?.textContent).toMatch(/Owl|处理中/);
      const inspector = screen.getByRole("button", { name: "工作区与详情" });
      for (const button of [backToList, inspector]) {
        Object.defineProperty(button, "getClientRects", { value: () => [button.getBoundingClientRect()] });
      }
      fireEvent.click(inspector);
      fireEvent.click(await screen.findByRole("button", { name: "关闭右侧栏" }));
      await waitFor(() => expect(document.activeElement).toBe(inspector));
      fireEvent.click(backToList);
      await waitFor(() => expect(inbox.hasAttribute("hidden")).toBe(false));
      expect(app?.dataset.mobileView).toBe("hub");
      // Centered (+) tab opens the standalone primary Create page with bottom nav intact
      fireEvent.click(screen.getByRole("button", { name: "新建" }));
      expect(app?.dataset.mobileTab).toBe("create");
      expect(app?.dataset.mobileView).toBe("hub");
      expect(document.querySelector(".mob-create-stage > .dock .mob-create-tray")).toBeNull();
      expect(document.querySelector(".mob-bnav-wrap.is-hidden")).toBeNull();
      expect(document.querySelector(".mob-create-stage .composer")).toBeTruthy();
      expect(document.querySelector(".mob-create-quick")).toBeTruthy();

      const slide = (selector: string, from: number, to: number, cancel = false) => {
        const target = document.querySelector<HTMLElement>(selector)!;
        const finger = (clientX: number) => ({ identifier: 25, clientX, clientY: 190 });
        fireEvent.touchStart(target, { touches: [finger(from)] });
        fireEvent.touchMove(target, { touches: [finger(to)], changedTouches: [finger(to)] });
        fireEvent[cancel ? "touchCancel" : "touchEnd"](target, { touches: [], changedTouches: [finger(to)] });
      };
      slide(".mob-create-scroll", 270, 90, true);
      expect(app?.dataset.right).toBe("off");
      slide(".mob-create-scroll", 270, 90);
      expect(app?.dataset.right).toBe("on");
      expect(app?.dataset.mobileTab).toBe("create");
      fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
      slide(".mob-create-scroll", 110, 290);
      expect(app?.dataset.mobileView).toBe("hub");
      expect(app?.dataset.mobileTab).toBe("workbench");

      // Switch to More tab → Planning featured section & 1-tap Settings access
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      expect(screen.getByText("更多与设置")).toBeTruthy();
      slide(".mob-hub-scroll", 360, 160);
      slide(".mob-hub-scroll", 250, 100);
      expect(app?.dataset.mobileTab).toBe("more");
      expect(app?.dataset.mobileView).toBe("hub");
      expect(app?.dataset.right).toBe("off");
      expect(document.querySelector(".mob-more-status-card .mob-host-card")).toBeTruthy();
      expect(document.querySelector(".mob-settings-card .mob-settings-copy small")?.textContent).toBeTruthy();
      expect(document.querySelectorAll(".mob-dest-deck .mob-plan-grid .mob-plan-tile").length).toBe(2);
      expect(document.querySelectorAll(".mob-dest-deck .mob-dest-grid .mob-dest-tile").length).toBe(2);
      expect(document.querySelectorAll(".mob-more .mob-pref-card").length).toBe(2);
      expect(document.querySelector(".mob-mode-seg")?.textContent).toContain("浅色");
      expect(document.querySelector(".mob-mode-seg")?.textContent).toContain("深色");
      fireEvent.click(screen.getByRole("button", { name: "设置" }));
      expect(await screen.findByRole("dialog", { name: "设置" }, { timeout: 4_000 })).toBeTruthy();

      // Resize up to Desktop (1440x900) seamlessly transitions back to desktop shell
      await act(async () => setViewport(1440, 900));
      expect(app?.dataset.tier).toBe("wide");
      expect(app?.dataset.compact).toBe("false");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("keeps the destination rail fixed at 54px and renders concise English rail copy with full tooltips", async () => {
    expect(RAIL).toBe(54);
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      chooseDestinationMenuItem("显示左侧导航栏");

      // Switch to English through the real avatar menu language submenu.
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "语言" }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: /English/ }));

      await waitFor(() =>
        expect(document.querySelector('.rail .ritem[data-dest="workbench"] .rlabel')?.textContent).toBe("Bench"),
      );

      const wbBtn = document.querySelector<HTMLButtonElement>('.rail .ritem[data-dest="workbench"]');
      expect(wbBtn?.getAttribute("aria-label")).toBe("Workbench");
      expect(wbBtn?.dataset.tip).toBe("Workbench");

      expect(document.querySelector('.rail .ritem[data-dest="extensions"]')).toBeNull();

      const libBtn = document.querySelector<HTMLButtonElement>('.rail .ritem[data-dest="library"]');
      expect(libBtn?.querySelector(".rlabel")?.textContent).toBe("Library");
      expect(libBtn?.getAttribute("aria-label")).toBe("Library");

      // Rail destinations render as one flat ungrouped list without section headings.
      expect(document.querySelectorAll(".rail .glabel")).toHaveLength(0);
      expect(document.querySelectorAll(".rail .rgroup")).toHaveLength(0);
      const railDests = Array.from(document.querySelectorAll<HTMLElement>(".rail .rail-flow .ritem")).map(
        (el) => el.dataset.dest,
      );
      expect(railDests).toEqual(["workbench", "computer", "history", "plans", "spec", "library"]);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("unifies hysteresis FormTier across Shell, Palette and sibling OverlayLayer without split-brain", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      // Start at 720px (medium-sheet)
      setViewport(720, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("medium-sheet");

      // Shrink into 8px downward deadband (715px >= 712px): Shell, OverlayLayer Popover, and Palette ALL stay medium-sheet
      await act(async () => setViewport(715, 900));
      expect(app?.dataset.tier).toBe("medium-sheet");

      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      const pop = document.querySelector<HTMLElement>(".pop");
      expect(pop).toBeTruthy();
      expect(pop?.classList.contains("is-sheet")).toBe(false);
      fireEvent.keyDown(document, { key: "Escape" });

      pressPrimaryShortcut("k");
      const palDlg = document.querySelector<HTMLElement>(".veil.pal .dlg");
      expect(palDlg).toBeTruthy();
      expect(palDlg?.classList.contains("pal-mobile")).toBe(false);
      fireEvent.keyDown(palDlg as HTMLElement, { key: "Escape" });

      // Cross below hysteresis deadband (710px < 712px): Shell, Popover and Palette ALL switch to mobile together
      await act(async () => setViewport(710, 900));
      expect(app?.dataset.tier).toBe("mobile");

      pressPrimaryShortcut("k");
      expect(document.querySelector(".dlg.pal-mobile")).toBeTruthy();
      fireEvent.keyDown(document.querySelector(".dlg.pal-mobile") as HTMLElement, { key: "Escape" });

      const titleBtn = document.querySelector<HTMLButtonElement>(".mob-title-btn");
      expect(titleBtn).toBeTruthy();
      fireEvent.click(titleBtn as HTMLButtonElement);
      expect(document.querySelector(".pop.is-sheet")).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("computes zoom-aware keyboard inset and mirrors --kb-inset onto :root with cleanup on unmount", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevVV = window.visualViewport;
    const mockVV = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, writable: true, value: mockVV });

    function ZoomProbe({ zoom }: { zoom: number }) {
      const inset = useKeyboardInset(true, zoom);
      return <output data-testid="kb-probe">{inset}</output>;
    }

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      const { unmount: unmountProbe } = render(<ZoomProbe zoom={1.25} />);
      await act(async () => {
        mockVV.height = 544; // 300px raw occlusion / 1.25 zoom = 240px
        window.dispatchEvent(new Event("resize"));
      });
      expect(screen.getByTestId("kb-probe").textContent).toBe("240");
      unmountProbe();

      // Verify Shell mirrors --kb-inset & data-kb-open onto :root for body-portaled overlays and cleans up on unmount
      mockVV.height = 544;
      const { unmount } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe("300px");
      expect(document.documentElement.dataset.kbOpen).toBe("true");
      expect(document.querySelector<HTMLElement>(".app")?.dataset.kbOpen).toBe("true");

      // Native Capacitor keyboard event fallback also updates --kb-inset
      await act(async () => {
        window.dispatchEvent(new CustomEvent("ramulus:keyboard-inset", { detail: { height: 340 } }));
      });
      expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe("340px");

      await act(async () => {
        mockVV.height = 504;
        setViewport(390, 504);
      });
      expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe("0px");
      expect(document.documentElement.style.getPropertyValue("--kb-viewport-loss")).toBe("340px");

      unmount();
      expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe("");
      expect(document.documentElement.style.getPropertyValue("--kb-viewport-loss")).toBe("");
      expect(document.documentElement.dataset.kbOpen).toBeUndefined();
    } finally {
      Object.defineProperty(window, "visualViewport", { configurable: true, writable: true, value: prevVV });
      window.dispatchEvent(new CustomEvent("ramulus:keyboard-inset", { detail: { height: 0 } }));
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("keeps the tablet dock and sheets across keyboard resizes, including the pending dismissal frame", async () => {
    const storageKey = "ramulus.test.tablet-glass-keyboard";
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(860, 640);
      localStorage.setItem(
        storageKey,
        JSON.stringify({ state: { prefs: { glass: 0, stageGlass: 75, backdrop: "aurora" } } }),
      );
      const { container, unmount } = render(
        <Workbench store={store} platform={webPlatform()} storageKey={storageKey} synthetic />,
      );
      const stageGlass = () => document.documentElement.style.getPropertyValue("--stage-tl");
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      expect(stageGlass()).toBe("0.75");
      const app = container.querySelector<HTMLElement>(".app")!;
      const filter = app.querySelector<HTMLInputElement>(".sb-filter input")!;
      act(() => filter.focus());
      act(() => setViewport(860, 254));
      expect(app.dataset.tier).toBe("medium-dock");
      expect(app.dataset.kbOpen).toBe("true");
      expect(stageGlass()).toBe("0.75");
      expect(document.documentElement.dataset.backdropActive).toBe("true");

      // Browser resizes are coalesced into rAF. The IME reports zero occlusion immediately.
      act(() => {
        window.innerHeight = 640;
        window.dispatchEvent(Object.defineProperty(new Event("resize"), "isTrusted", { value: true }));
      });
      expect(getViewport().h).toBe(254);
      expect(app.dataset.kbOpen).toBeUndefined();
      expect(app.dataset.tier).toBe("medium-dock");
      expect(document.activeElement).toBe(filter);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(getViewport().h).toBe(640);
      expect(app.dataset.tier).toBe("medium-dock");
      expect(document.activeElement).toBe(filter);

      // A tablet narrowed to 715px still has a sheet until it crosses the 8px hysteresis band.
      act(() => setViewport(715, 640));
      expect(app.dataset.tier).toBe("medium-sheet");
      fireEvent.click(app.querySelector('[data-act="toggle-left"]')!);
      const sheetFilter = app.querySelector<HTMLInputElement>(".sb-filter input")!;
      act(() => sheetFilter.focus());
      act(() => setViewport(715, 254));
      expect(app.dataset.tier).toBe("medium-sheet");
      expect(stageGlass()).toBe("0.75");
      expect(document.activeElement).toBe(sheetFilter);
      act(() => setViewport(715, 640));
      expect(app.dataset.tier).toBe("medium-sheet");
      act(() => setViewport(711, 640));
      expect(app.dataset.tier).toBe("mobile");
      expect(stageGlass()).toBe("0");
      expect(document.documentElement.dataset.backdropActive).toBeUndefined();
      unmount();
    } finally {
      localStorage.removeItem(storageKey);
      ua.mockRestore();
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("focuses the Safari composer without panning even when dismissal left the editor active", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    function Probe({ web }: { web: boolean }) {
      const app = useRef<HTMLDivElement>(null);
      useKeyboardStyles(true, 1, web, undefined, app);
      return (
        <div ref={app}>
          <div className="composer-editor" contentEditable suppressContentEditableWarning>
            <p>Draft</p>
            <span contentEditable={false}>Token</span>
          </div>
          <textarea className="composer-editor-pm" />
        </div>
      );
    }
    try {
      const { rerender } = render(<Probe web />);
      const line = screen.getByText("Draft");
      const editor = line.parentElement!;
      const focus = vi.spyOn(editor, "focus");
      expect(fireEvent.mouseDown(line)).toBe(true);
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(editor);
      fireEvent.mouseDown(line);
      expect(focus).toHaveBeenCalledTimes(2);
      fireEvent.mouseDown(screen.getByText("Token"));
      fireEvent.mouseDown(line, { button: 2 });
      expect(focus).toHaveBeenCalledTimes(2);
      const fallback = vi.spyOn(screen.getByRole("textbox"), "focus");
      fireEvent.mouseDown(screen.getByRole("textbox"));
      expect(fallback).toHaveBeenCalledWith({ preventScroll: true });
      rerender(<Probe web={false} />);
      fireEvent.mouseDown(line);
      expect(focus).toHaveBeenCalledTimes(2);
    } finally {
      ua.mockRestore();
    }
  });

  it("keeps phone chrome and stacked splits stable when the keyboard resizes the layout", () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const root = document.documentElement;
    function Probe() {
      const app = useRef<HTMLDivElement>(null);
      const split = useStageSplitCapability();
      useKeyboardStyles(true, 1, true, undefined, app);
      return (
        <div ref={app} data-split={split.mode === "single" ? "single" : split.defaultDir}>
          <textarea />
        </div>
      );
    }
    setViewport(390, 844);
    const { container, unmount } = render(<Probe />);
    const app = container.firstElementChild!;
    const input = screen.getByRole("textbox");
    try {
      input.focus();
      // Chrome may restore its bars after rotation while keeping the draft
      // focused. The visible bottom navigation still needs its clearance.
      act(() => setViewport(390, 772));
      expect(root.dataset.kbOpen).toBeUndefined();
      expect(root.style.getPropertyValue("--kb-viewport-loss")).toBe("0px");
      for (const height of [491, 320]) {
        act(() => setViewport(390, height));
        expect(app.hasAttribute("data-portrait")).toBe(true);
        expect(root.dataset.shortViewport).toBeUndefined();
        expect(root.dataset.kbOpen).toBe("true");
        expect(root.style.getPropertyValue("--keyboard-viewport-height")).toBe(`${height}px`);
        expect(root.style.getPropertyValue("--kb-viewport-loss")).toBe(`${844 - height}px`);
        expect(root.style.getPropertyValue("--kb-inset")).toBe("0px");
        expect(currentStageSplitCapability().allowCol).toBe(true);
        expect(app.getAttribute("data-split")).toBe("col");
      }
      input.blur();
      act(() => setViewport(390, 491));
      expect(root.dataset.shortViewport).toBeUndefined();
      act(() => setViewport(390, 844));
      expect(root.dataset.kbOpen).toBeUndefined();

      act(() => setViewport(844, 390));
      input.focus();
      act(() => setViewport(844, 160));
      expect(app.hasAttribute("data-portrait")).toBe(false);
      expect(root.dataset.shortViewport).toBe("regular");
      expect(currentStageSplitCapability().allowRow).toBe(true);
      expect(app.getAttribute("data-split")).toBe("row");
      act(() => setViewport(866, 275));
      for (const height of [109, 104, 103, 60, 38, 16, 104]) {
        act(() => setViewport(866, height));
        expect(root.dataset.shortViewport).toBe(height < 104 ? "single-row" : "regular");
      }
      act(() => setViewport(866, 275));
      expect(root.dataset.shortViewport).toBe("regular");
    } finally {
      unmount();
      setViewport(prevW, prevH);
    }
    expect(root.dataset.shortViewport).toBeUndefined();
  });

  it("updates geometry on every native frame without rendering the React consumer again", () => {
    const renderProbe = vi.fn();
    function Probe() {
      useKeyboardStyles(true, 1);
      const visible = useKeyboardValue(true, 1, keyboardVisible);
      renderProbe(visible);
      return null;
    }
    const { unmount } = render(<Probe />);
    const frame = (height: number) =>
      act(() => dispatchNativeKeyboardEvent({ height, durationMs: 0, phase: "opening" }));
    try {
      frame(20);
      renderProbe.mockClear();
      for (const height of [42, 88, 144, 210, 270, 300]) {
        frame(height);
        expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe(`${height}px`);
      }
      expect(renderProbe).not.toHaveBeenCalled();
    } finally {
      unmount();
      dispatchNativeKeyboardEvent({ height: 0 });
    }
  });

  function createRemoteHostFixture(scenario: "reconnecting" | "two-live") {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const recheckSpy = vi.fn(async () => {});
    const remoteSource: HostSourceSummary = {
      key: "remote-studio",
      reference: "host:studio",
      host: null,
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: "relay",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan", "tailscale", "relay"],
      mode: "auto",
      connection: scenario === "reconnecting" ? "reconnecting" : "live",
      error: scenario === "reconnecting" ? "Relay heartbeat timeout" : null,
      rttMs: 185,
    };
    const hostSources: HostSourceSummary[] = [remoteSource];
    if (scenario === "two-live") {
      hostSources.unshift({ ...remoteSource, key: "remote-lab", reference: "host:lab", name: "Lab Linux" });
    }
    let cachedBase = baseStore.getState();
    let cachedWrapped = { ...cachedBase, hostSources };
    const wrappedStore: HostStore = {
      ...baseStore,
      getState: () => {
        const cur = baseStore.getState();
        if (cur !== cachedBase) {
          cachedBase = cur;
          cachedWrapped = { ...cur, hostSources };
        }
        return cachedWrapped;
      },
      connectionForWorkspace: () => remoteSource.connection,
      recheck: recheckSpy,
      directory: {
        add: async () => {},
        remove: async () => {},
        connect: async () => {},
        setMode: async () => {},
        setAlias: async () => {},
        recheck: recheckSpy,
        commandOn: (_key, type, input, commandId) => baseStore.command(type, input, commandId),
        recoverOn: async () => null,
        executors: () => [],
        sourceForWorkspace: () => remoteSource,
        sourceForProject: () => remoteSource,
      },
    };
    return { client, baseStore, wrappedStore, recheckSpy };
  }

  it("keeps the mobile Hub Host count actionable and shows the conversation's Host as tab metadata", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { client, baseStore, wrappedStore } = createRemoteHostFixture("two-live");
    try {
      setViewport(390, 844);
      render(<Workbench store={wrappedStore} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));

      const hosts = await screen.findByRole("button", { name: /^Host 连接/ });
      expect(hosts.querySelector(".mob-host-btn-meta")?.textContent).toBe("2/2");
      fireEvent.click(hosts);
      expect(document.querySelectorAll(".conn-pop .conn-pop-row")).toHaveLength(2);
      fireEvent.keyDown(document, { key: "Escape" });

      fireEvent.click(document.querySelector(".mob-agent-main")!);
      const title = await screen.findByRole("button", { name: /^切换标签，当前/ });
      expect(screen.getByRole("button", { name: /^Host 连接/ }).dataset.phase).toBe("live");
      const label = title.querySelector('.mob-title-subrow .mob-host-label[data-conn="live"]');
      expect(label?.textContent).toBe("Studio Mac");
      expect(label?.querySelector('.host-chip-dot[data-conn="live"]')).toBeTruthy();
      expect(title.querySelector(".host-chip")).toBeNull();
      fireEvent.click(label!);
      expect(document.querySelector(".mob-tabs-list")).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps the reconnecting Host selector stable and puts route and Retry in its popover", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { client, baseStore, wrappedStore, recheckSpy } = createRemoteHostFixture("reconnecting");
    try {
      setViewport(1440, 900);
      render(<Workbench store={wrappedStore} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));

      // Host connection health lives on the topbar ConnectionTag rather than an avatar status dot.
      expect(document.querySelector(".sb-dock .avatar .dot")).toBeNull();

      // Keep the machine identifiable without showing route details during recovery.
      const chip = document.querySelector<HTMLButtonElement>(".topbar .host-chip.conn-tag");
      expect(chip).toBeTruthy();
      expect(chip?.dataset.conn).toBe("reconnecting");
      expect(chip?.textContent).toContain("Studio Mac");
      expect(chip?.dataset.tip).not.toContain("请求超时");
      expect(document.body.textContent).not.toContain("请求超时");
      expect(chip?.querySelector(".host-chip-route")).toBeNull();
      expect(chip?.querySelector(".host-chip-rtt")).toBeNull();

      // Clicking opens ConnectionPopover with friendly per-Host status and one-tap Retry calling directory.recheck
      fireEvent.click(chip as HTMLButtonElement);
      const pop = document.querySelector<HTMLElement>(".pop.conn-pop");
      expect(pop).toBeTruthy();
      expect(pop?.textContent).toContain("请求超时");
      expect(pop?.textContent).not.toContain("Relay heartbeat timeout");
      expect(pop?.querySelector(".host-chip-route")?.getAttribute("data-route")).toBe("relay");
      expect(pop?.querySelector(".host-chip-rtt")).toBeNull();
      const retryBtn = pop?.querySelector<HTMLButtonElement>(".conn-pop-head button");
      expect(retryBtn).toBeTruthy();
      fireEvent.click(retryBtn as HTMLButtonElement);
      await waitFor(() => expect(recheckSpy).toHaveBeenCalled());
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("suppresses sticky hover tooltips for touch pointers", async () => {
    vi.useFakeTimers();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const target = document.querySelector<HTMLElement>('.topbar [data-act="toggle-right"][data-tip]');
      expect(target).toBeTruthy();

      // Touch pointerover must NOT open a sticky tooltip
      fireEvent.touchStart(target as HTMLElement);
      fireEvent.pointerOver(target as HTMLElement, { pointerType: "touch" });
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("supports BottomSheet MobileInspectorSheet drag, detents, pointercancel safety, close and MobileSubStrip scrollIntoView", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const scrollSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getAllByText(/完善仓库 Wiki 工作台/).length).toBeGreaterThan(0));

      // Open Plans from More's featured Planning row -> MobileSubStrip auto-scrolls active pill into view
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      const plansTile = document.querySelector<HTMLButtonElement>('.mob-plan-grid .mob-plan-tile[data-dest="plans"]');
      expect(plansTile).toBeTruthy();
      fireEvent.click(plansTile as HTMLButtonElement);
      expect(scrollSpy).toHaveBeenCalledWith({ inline: "nearest", block: "nearest" });

      const planStage = document.querySelector<HTMLElement>(".stage")!;
      const point = (x: number) => ({ identifier: 12, clientX: x, clientY: 300 });
      const swipePlan = (from: number, to: number, cancel = false) => {
        fireEvent.touchStart(planStage, { touches: [point(from)] });
        fireEvent.touchMove(planStage, { touches: [point(to)], changedTouches: [point(to)] });
        fireEvent[cancel ? "touchCancel" : "touchEnd"](planStage, { touches: [], changedTouches: [point(to)] });
      };
      const section = () => document.querySelector(".mob-subpill[aria-selected=true]")?.textContent;
      const firstSection = section();
      swipePlan(250, 120, true);
      expect(section()).toBe(firstSection);
      swipePlan(250, 120);
      expect(section()).not.toBe(firstSection);
      swipePlan(120, 250);
      expect(section()).toBe(firstSection);

      // Back to Workbench, open Detail & Inspector bottom sheet
      fireEvent.click(screen.getAllByRole("button", { name: "工作台" }).at(-1) as HTMLElement);
      fireEvent.click(screen.getAllByText(/完善仓库 Wiki 工作台/)[0] as HTMLElement);
      fireEvent.click(screen.getByRole("button", { name: "工作区与详情" }));

      const sheet = document.querySelector<HTMLElement>(".rsheet.mob-insp-sheet.is-on");
      expect(sheet).toBeTruthy();
      expect(sheet?.dataset.detent).toBe("half");

      // Single-tap grab pill toggles half -> full cleanly (no double-toggle)
      const grabPill = sheet?.querySelector<HTMLButtonElement>(".rsheet-grab-pill") as HTMLButtonElement;
      expect(grabPill).toBeTruthy();
      fireEvent.pointerDown(grabPill, { pointerId: 1, clientY: 300 });
      fireEvent.pointerUp(grabPill, { pointerId: 1, clientY: 300 });
      fireEvent.click(grabPill);
      expect(sheet?.dataset.detent).toBe("full");

      // Dragging the header (.mob-insp-head inside .rsheet-head) downward snaps full -> half
      const head = sheet?.querySelector<HTMLElement>(".mob-insp-head") as HTMLElement;
      fireEvent.pointerDown(head, { pointerId: 2, clientY: 120 });
      fireEvent.pointerMove(head, { pointerId: 2, clientY: 220 });
      fireEvent.pointerUp(head, { pointerId: 2, clientY: 220 });
      expect(sheet?.dataset.detent).toBe("half");

      // Dragging UPWARD on .rsheet-grab translates via GPU transform (never animates height) and snaps to full
      const grab = sheet?.querySelector<HTMLElement>(".rsheet-grab") as HTMLElement;
      fireEvent.pointerDown(grab, { pointerId: 3, clientY: 400 });
      fireEvent.pointerMove(grab, { pointerId: 3, clientY: 310 });
      expect(sheet?.style.transform).toContain("translateY");
      expect(sheet?.style.height).toBe("");
      fireEvent.pointerUp(grab, { pointerId: 3, clientY: 310 });
      expect(sheet?.dataset.detent).toBe("full");

      // pointercancel while dragging downward MUST abort cleanly without changing detent or closing
      fireEvent.pointerDown(grab, { pointerId: 4, clientY: 120 });
      fireEvent.pointerMove(grab, { pointerId: 4, clientY: 520 });
      expect(sheet?.dataset.dragging).toBe("true");
      fireEvent.pointerCancel(grab, { pointerId: 4, clientY: 520 });
      expect(sheet?.dataset.dragging).toBeUndefined();
      expect(sheet?.dataset.detent).toBe("full");
      expect(document.querySelector(".rsheet.mob-insp-sheet.is-on")).toBeTruthy();

      // Dragging down from full -> half via header, then dragging down from half dismisses the sheet cleanly
      fireEvent.pointerDown(head, { pointerId: 5, clientY: 120 });
      fireEvent.pointerMove(head, { pointerId: 5, clientY: 220 });
      fireEvent.pointerUp(head, { pointerId: 5, clientY: 220 });
      expect(sheet?.dataset.detent).toBe("half");
      fireEvent.pointerDown(grab, { pointerId: 6, clientY: 320 });
      fireEvent.pointerMove(grab, { pointerId: 6, clientY: 520 });
      fireEvent.pointerUp(grab, { pointerId: 6, clientY: 520 });
      expect(document.querySelector(".rsheet.mob-insp-sheet.is-on")).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("provides centered standalone (+) Create primary page mode, inline Workbench sort trigger, and accurate two-stage back navigation for Planning under More", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");

      // Permanent .mob-guide-fab is removed; warm dismissible welcome banner is shown instead
      expect(document.querySelector(".mob-guide-fab")).toBeNull();
      expect(document.querySelector(".mob-welcome-banner")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "不再提示" }));
      expect(document.querySelector(".mob-welcome-banner")).toBeNull();

      // Detached right-side FAB is gone; (+) is a dedicated center tab in the unified 5-tab bar
      expect(document.querySelector('.mob-top [data-act="quick-create"]')).toBeNull();
      expect(document.querySelector(".mob-fab")).toBeNull();
      const createTab = document.querySelector<HTMLButtonElement>(
        '.mob-bnav .mob-btab-create[data-act="mobile-create-tab"]',
      );
      expect(createTab).toBeTruthy();

      // Inline sort trigger replaces standalone sort circle button in Workbench Hub
      const sortTrigger = document.querySelector<HTMLButtonElement>(".mob-sec-h .mob-sort-trigger");
      expect(sortTrigger).toBeTruthy();
      fireEvent.click(sortTrigger as HTMLButtonElement);
      expect(document.querySelector(".pop.is-sheet .mi")).toBeTruthy();
      expect(screen.getByText(/显示已归档|隐藏已归档/)).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      // Tapping the centered (+) tab opens the standalone Create primary page mode
      fireEvent.click(createTab as HTMLButtonElement);
      expect(app?.dataset.mobileTab).toBe("create");
      expect(app?.dataset.mobileView).toBe("hub");
      expect(document.querySelector(".mob-create-stage > .dock .mob-create-tray")).toBeNull();
      expect(createTab?.getAttribute("aria-current")).toBe("page");
      expect(document.querySelector(".mob-create-stage .composer")).toBeTruthy();

      // Quick-launch actions surface Worktree toggle, Terminal, Browser, and Workspace without hidden long-press
      const wtBtn = document.querySelector<HTMLButtonElement>('.mob-create-quick [data-act="quick-worktree"]');
      expect(wtBtn).toBeTruthy();
      expect(document.querySelector('.mob-create-quick [data-act="quick-terminal"]')).toBeTruthy();
      expect(document.querySelector('.mob-create-quick [data-act="quick-browser"]')).toBeTruthy();
      expect(document.querySelector('.mob-create-quick [data-act="quick-workspace"]')).toBeTruthy();
      fireEvent.click(wtBtn as HTMLButtonElement);
      expect(wtBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector(".mob-create-tray .new-tray-drawer.is-wt")).toBeTruthy();
      fireEvent.click(wtBtn as HTMLButtonElement);
      expect(wtBtn?.getAttribute("aria-pressed")).toBe("false");

      // Topbar workspace pill on Create Hub opens target-only Workspace picker (no "All Workspaces" row)
      const createScopePill = document.querySelector<HTMLButtonElement>(".mob-top .mob-scope-pill");
      expect(createScopePill).toBeTruthy();
      fireEvent.click(createScopePill as HTMLButtonElement);
      expect(document.querySelector(".mob-scope-sheet-body")).toBeTruthy();
      expect(document.querySelector(".mob-scope-all")).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });

      // Opening a More destination (Spec) records mobileReturnTab="more", so Back returns to More
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      expect(app?.dataset.mobileTab).toBe("more");
      expect(document.querySelectorAll(".mob-plan-grid .mob-plan-tile").length).toBe(2);
      fireEvent.click(screen.getByRole("button", { name: /Spec/ }));
      expect(app?.dataset.mobileView).toBe("detail");
      const backToMore = document.querySelector<HTMLButtonElement>(".mob-top .mob-back");
      expect(backToMore?.getAttribute("aria-label")).toBe("更多");
      fireEvent.click(backToMore as HTMLButtonElement);
      expect(app?.dataset.mobileView).toBe("hub");
      expect(app?.dataset.mobileTab).toBe("more");

      // Opening Plans from More's featured Planning row shows the Plans · History substrip in Detail
      const plansTile = document.querySelector<HTMLButtonElement>('.mob-plan-grid .mob-plan-tile[data-dest="plans"]');
      expect(plansTile).toBeTruthy();
      fireEvent.click(plansTile as HTMLButtonElement);
      expect(app?.dataset.mobileTab).toBe("more");
      expect(app?.dataset.mobileView).toBe("detail");
      const subTabs = [...document.querySelectorAll<HTMLButtonElement>(".mob-substrip .mob-subpill")];
      expect(subTabs.length).toBe(2);
      expect(subTabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(subTabs.some((el) => el.textContent?.includes("历史"))).toBe(true);

      // Opening a Plan detail item inside Planning and tapping Back restores plans:overview first, then More Hub
      await waitFor(() => expect(document.querySelector('.stage [data-stage-active="true"] .drow-open')).toBeTruthy());
      const planRow = document.querySelector<HTMLButtonElement>('.stage [data-stage-active="true"] .drow-open');
      expect(planRow).toBeTruthy();
      fireEvent.click(planRow as HTMLButtonElement);
      expect(app?.dataset.mobileView).toBe("detail");
      expect(document.querySelector(".mob-substrip")).toBeNull();

      // Edge swipe-back: pointercancel MUST abort cleanly and NEVER navigate back
      fireEvent.pointerDown(app as HTMLElement, { pointerId: 33, pointerType: "touch", clientX: 28, clientY: 220 });
      fireEvent.pointerMove(app as HTMLElement, { pointerId: 33, pointerType: "touch", clientX: 210, clientY: 224 });
      expect(app?.classList.contains("is-swiping-back")).toBe(true);
      fireEvent.pointerCancel(app as HTMLElement, { pointerId: 33, pointerType: "touch", clientX: 210, clientY: 224 });
      expect(app?.classList.contains("is-swiping-back")).toBe(false);
      expect(app?.dataset.mobileView).toBe("detail");

      // 1st Back press pops Plan detail -> Plans overview (with substrip restored)
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-top .mob-back") as HTMLButtonElement);
      expect(app?.dataset.mobileView).toBe("detail");
      expect(document.querySelector(".mob-substrip")).toBeTruthy();
      expect(document.querySelector('.stage [data-stage-active="true"] [data-key="plans:overview"]')).toBeTruthy();

      // 2nd Back press pops Plans overview -> More Hub
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-top .mob-back") as HTMLButtonElement);
      expect(app?.dataset.mobileView).toBe("hub");
      expect(app?.dataset.mobileTab).toBe("more");

      // Switching back to Workbench Hub: tapping a workspace '...' menu inside MobileScopeSheet stacks cleanly without self-destructing
      fireEvent.click(screen.getAllByRole("button", { name: "工作台" }).at(-1) as HTMLButtonElement);
      expect(app?.dataset.mobileTab).toBe("workbench");
      const scopePill = document.querySelector<HTMLButtonElement>(".mob-scope-pill");
      expect(scopePill?.getAttribute("aria-haspopup")).toBe("dialog");
      fireEvent.click(scopePill as HTMLButtonElement);
      const wsMore = document.querySelector<HTMLButtonElement>(".mob-scope-ws-more");
      expect(wsMore).toBeTruthy();
      fireEvent.click(wsMore as HTMLButtonElement);
      expect(document.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.keyDown(document, { key: "Escape" });

      // Dedicated Host connection button in MobileTopBar opens ConnectionPopover directly
      const hostBtn = document.querySelector<HTMLButtonElement>(".mob-host-btn");
      expect(hostBtn).toBeTruthy();
      fireEvent.click(hostBtn as HTMLButtonElement);
      expect(document.querySelector(".conn-pop")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      // Mobile Palette portals outside inert .app, filters out desktop split commands, and closes on window Escape
      fireEvent.click(screen.getByRole("button", { name: "搜索" }));
      expect(document.querySelector(".veil.pal")).toBeTruthy();
      expect(app?.inert).toBe(true);
      const palInput = document.querySelector<HTMLInputElement>(".pal-search-wrap input");
      expect(palInput).toBeTruthy();
      fireEvent.change(palInput as HTMLInputElement, { target: { value: "分屏" } });
      expect(document.querySelectorAll('.pal-list [role="option"]').length).toBe(0);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.querySelector(".veil.pal")).toBeNull();
      expect(app?.inert).toBe(false);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("offers one-click Start Local Host inside ConnectionPopover when local Host is stopped", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const recheckSpy = vi.fn().mockResolvedValue(undefined);
    const reviewSpy = vi.fn().mockResolvedValue({
      id: "rev-1",
      action: "start",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      target: {
        state: "closed",
        startup: "allowed",
        connection: "unreachable",
        home: "/tmp/ramulus",
        baseUrl: "http://127.0.0.1:4317",
        observedAt: Date.now(),
        instance: null,
        candidate: { entry: "/tmp/main.ts", revision: "abc" },
        actions: ["start"],
        operation: null,
        message: null,
      },
      impact: { activeAgents: null, pendingAgents: null, coverage: "partial" as const },
    });
    const applySpy = vi.fn().mockResolvedValue({
      id: "rev-1",
      action: "start",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      outcome: "complete",
      settled: true,
      steps: [{ action: "start", state: "ready", instanceId: "inst-1", message: "ok" }],
    });
    const localOffline: HostSourceSummary = {
      key: "local",
      reference: null,
      host: null,
      name: "本机 Host",
      local: true,
      enabled: true,
      path: null,
      observations: [],
      observedAt: null,
      capabilities: null,
      authorization: null,
      paths: [],
      mode: "auto",
      connection: "reconnecting",
      error: "无法验证本机 Host 连接",
      rttMs: null,
    };
    const sources = [localOffline];
    let lastBase = baseStore.getState();
    let cachedState = {
      ...lastBase,
      connection: "reconnecting" as const,
      connectionError: "无法验证本机 Host 连接",
      hostSources: sources,
    };
    const wrappedStore: HostStore = {
      ...baseStore,
      getState: () => {
        const cur = baseStore.getState();
        if (cur !== lastBase) {
          lastBase = cur;
          cachedState = {
            ...cur,
            connection: "reconnecting",
            connectionError: "无法验证本机 Host 连接",
            hostSources: sources,
          };
        }
        return cachedState;
      },
      directory: {
        add: async () => {},
        remove: async () => {},
        connect: async () => {},
        setMode: async () => {},
        setAlias: async () => {},
        recheck: recheckSpy,
        commandOn: (_key, type, input, commandId) => baseStore.command(type, input, commandId),
        recoverOn: async () => null,
        executors: () => [],
        sourceForWorkspace: () => localOffline,
        sourceForProject: () => localOffline,
      },
    };
    const platform = {
      ...webPlatform(),
      localHost: {
        status: vi.fn().mockResolvedValue({
          state: "closed",
          startup: "suppressed",
          connection: "unreachable",
          home: "/tmp/ramulus",
          baseUrl: "http://127.0.0.1:4317",
          observedAt: Date.now(),
          instance: null,
          candidate: { entry: "/tmp/main.ts", revision: "abc" },
          actions: ["start"],
          operation: null,
          message: null,
        }),
        review: reviewSpy,
        apply: applySpy,
        operation: vi.fn().mockResolvedValue(null),
      },
    };
    try {
      setViewport(1440, 900);
      render(<Workbench store={wrappedStore} platform={platform} storageKey={null} synthetic />);
      await waitFor(
        () => expect(document.querySelector<HTMLButtonElement>(".topbar .host-chip.conn-tag")).toBeTruthy(),
        { timeout: 1500 },
      );

      const chip = document.querySelector<HTMLButtonElement>(".topbar .host-chip.conn-tag") as HTMLButtonElement;
      await waitFor(() => expect(chip.textContent).toContain("未启动"));
      fireEvent.click(chip);

      const pop = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".pop.conn-pop");
        expect(el).not.toBeNull();
        return el!;
      });
      const startBtn = within(pop).getByRole("button", { name: "启动本机 Host" });
      expect(pop.textContent).not.toContain("无法验证本机 Host 连接");
      fireEvent.click(startBtn);
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledWith("start"));
      await waitFor(() => expect(applySpy).toHaveBeenCalled());
      await waitFor(() => expect(recheckSpy).toHaveBeenCalledWith("local", { reason: "manual" }));
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("never promises one-click start when local Host runtime entry is missing (candidate=null)", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const localOffline: HostSourceSummary = {
      key: "local",
      reference: null,
      host: null,
      name: "这台 Mac",
      local: true,
      enabled: true,
      path: null,
      observations: [],
      observedAt: null,
      capabilities: null,
      authorization: null,
      paths: [],
      mode: "auto",
      connection: "reconnecting",
      error: "本机 Host 未运行",
      rttMs: null,
    };
    const sources = [localOffline];
    let lastBase = baseStore.getState();
    let cachedState = {
      ...lastBase,
      connection: "reconnecting" as const,
      connectionError: "本机 Host 未运行",
      hostSources: sources,
    };
    const wrappedStore: HostStore = {
      ...baseStore,
      getState: () => {
        const cur = baseStore.getState();
        if (cur !== lastBase) {
          lastBase = cur;
          cachedState = {
            ...cur,
            connection: "reconnecting",
            connectionError: "本机 Host 未运行",
            hostSources: sources,
          };
        }
        return cachedState;
      },
    };
    const platform = {
      ...webPlatform(),
      localHost: {
        status: vi.fn().mockResolvedValue({
          state: "closed",
          startup: "suppressed",
          connection: "unreachable",
          home: "/tmp/ramulus",
          baseUrl: "http://127.0.0.1:4317",
          observedAt: Date.now(),
          instance: null,
          candidate: null,
          actions: [],
          operation: null,
          message: "Local Host runtime entry was not found",
        }),
        review: vi.fn(),
        apply: vi.fn(),
        operation: vi.fn().mockResolvedValue(null),
      },
    };
    try {
      setViewport(1440, 900);
      render(<Workbench store={wrappedStore} platform={platform} storageKey={null} synthetic />);
      await waitFor(
        () => expect(document.querySelector<HTMLButtonElement>(".topbar .host-chip.conn-tag")).toBeTruthy(),
        { timeout: 1500 },
      );
      fireEvent.click(document.querySelector<HTMLButtonElement>(".topbar .host-chip.conn-tag") as HTMLButtonElement);
      await waitFor(() =>
        expect(document.querySelector(".pop.conn-pop")?.textContent).toContain("未找到本机 Host 运行程序"),
      );
      expect(document.querySelector(".pop.conn-pop")?.textContent).not.toContain("可一键启动");
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  });

  it("keeps the Windows menu usable across hover, click, compact layout and full screen", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    store.start();
    const runAppMenuItem = vi.fn(async (_path: number[]) => {});
    const showAppMenu = vi.fn(async () => {});
    let fullscreen = false;
    const changes = new EventTarget();
    const platform = {
      ...webPlatform(),
      kind: "desktop" as const,
      window: {
        appMenu: {
          getItems: async () => [
            {
              path: [3],
              type: "submenu" as const,
              label: "File",
              enabled: true,
              submenu: [{ path: [3, 7], type: "normal" as const, label: "New Window", enabled: true }],
            },
          ],
          showNative: showAppMenu,
          runItem: runAppMenuItem,
        },
        fullscreen: {
          isActive: () => fullscreen,
          subscribe(onChange: () => void) {
            changes.addEventListener("change", onChange);
            return () => changes.removeEventListener("change", onChange);
          },
          toggle: async () => {
            fullscreen = !fullscreen;
            changes.dispatchEvent(new Event("change"));
          },
        },
      },
    };
    const os = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
    try {
      setViewport(1440, 900);
      const { container } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
      const app = container.querySelector(".app");
      expect(app?.getAttribute("data-os")).toBe("windows");
      expect(app?.querySelectorAll('[data-act="app-menu"]')).toHaveLength(1);
      expect(app?.querySelector(".hd-right")).toBeNull();
      expect(app?.getAttribute("data-lights")).toBe("off");
      fireEvent.click(await screen.findByRole("button", { name: "应用菜单" }));
      const file = await screen.findByRole("menuitem", { name: "File" });
      fireEvent.mouseEnter(file);
      fireEvent.click(file);
      fireEvent.click(screen.getByRole("menuitem", { name: "New Window" }));
      expect(runAppMenuItem).toHaveBeenCalledExactlyOnceWith([3, 7]);
      await act(() => platform.window.fullscreen.toggle());
      expect(document.documentElement.dataset.fullscreen).toBe("true");
      expect(app?.querySelectorAll('[data-act="app-menu"]')).toHaveLength(1);
      await act(async () => setViewport(390, 844));
      expect(app?.querySelector('[data-act="app-menu"]')).toBeNull();
      await act(() => platform.window.fullscreen.toggle());
      expect(document.documentElement.dataset.fullscreen).toBeUndefined();
      fireEvent.click(await screen.findByRole("button", { name: "应用菜单" }));
      expect(showAppMenu).toHaveBeenCalledTimes(1);
    } finally {
      os.mockRestore();
      ua.mockRestore();
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("restores the native traffic-light clearance after leaving full screen", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    store.start();
    let fullscreen = false;
    const fullscreenChanges = new EventTarget();
    const setFullscreen = (active: boolean) => {
      fullscreen = active;
      fullscreenChanges.dispatchEvent(new Event("change"));
    };
    const platform = {
      ...webPlatform(),
      kind: "desktop" as const,
      window: {
        trafficLights: true,
        translucency: true,
        draggableTitleBar: true,
        fullscreen: {
          isActive: () => fullscreen,
          subscribe(onChange: () => void) {
            fullscreenChanges.addEventListener("change", onChange);
            return () => fullscreenChanges.removeEventListener("change", onChange);
          },
          toggle: async () => setFullscreen(!fullscreen),
        },
      },
    };
    try {
      setViewport(1440, 900);
      const { container } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
      const app = await waitFor(() => container.querySelector<HTMLElement>(".app"));
      expect(app?.dataset.lights).toBe("on");
      expect(container.querySelector(".hd-left")).toBeTruthy();
      expect(container.querySelector(".lights")).toBeNull();

      act(() => setFullscreen(true));
      expect(app?.dataset.lights).toBe("off");

      act(() => setFullscreen(false));
      expect(app?.dataset.lights).toBe("on");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it.each(["web", "mobile"] as const)("sets a custom display size from More on a %s phone", async (kind) => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={{ ...webPlatform(), kind }} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("button", { name: "更多" }));
      const smaller = screen.getByRole("button", { name: "缩小" });
      const larger = screen.getByRole("button", { name: "放大" });
      fireEvent.click(larger);
      expect(document.documentElement.style.zoom).toBe("1.1");
      fireEvent.click(screen.getByRole("button", { name: "重置缩放" }));
      expect(document.documentElement.style.zoom).toBe("");
      fireEvent.click(smaller);
      fireEvent.click(smaller);
      fireEvent.click(smaller);
      expect(document.documentElement.style.zoom).toBe("0.7");

      const field = screen.getByRole<HTMLInputElement>("textbox", { name: "显示大小 (%)" });
      field.focus();
      fireEvent.change(field, { target: { value: "73%" } });
      expect(document.documentElement.style.zoom).toBe("0.7");
      fireEvent.keyDown(field, { key: "Enter" });
      expect(document.documentElement.style.zoom).toBe("0.73");
      fireEvent.change(field, { target: { value: "invalid" } });
      fireEvent.blur(field);
      expect(field.value).toBe("73");
      pressPrimaryShortcut("-");
      expect(document.documentElement.style.zoom).toBe("0.7");
      fireEvent.change(field, { target: { value: "20" } });
      fireEvent.blur(field);
      expect(document.documentElement.style.zoom).toBe("0.5");
      pressPrimaryShortcut("-");
      expect(document.documentElement.style.zoom).toBe("0.5");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("moves the Talk menu into the selected landscape tablet tab without replacing the reader", async () => {
    await preloadCompanionSurfaces();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(960, 640);
      render(<Workbench store={store} platform={{ ...webPlatform(), kind: "mobile" }} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      chooseDestinationMenuItem(/^Ramulus/);
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      const tab = await screen.findByRole("tab", { name: "Ramulus", selected: true });
      await waitFor(() => expect(document.querySelector(".companion-stream-scroll")).toBeTruthy());
      const reader = document.querySelector(".companion-stream-scroll");
      expect(document.querySelector(".companion-talk-capsule")).toBeNull();
      expect(reader?.closest("[data-talk-in-tab]")).toBeTruthy();
      expect(tab.getAttribute("aria-haspopup")).toBe("menu");
      fireEvent.keyDown(tab, { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "搜索对话" }));
      const input = await screen.findByRole("searchbox", { name: "搜索对话" });
      fireEvent.change(input, { target: { value: "Tablet" } });

      act(() => setViewport(820, 1180));
      await waitFor(() => expect(document.querySelector(".companion-talk-capsule")).toBeTruthy());
      expect(reader?.closest("[data-talk-in-tab]")).toBeNull();
      expect(tab.hasAttribute("aria-haspopup")).toBe(false);
      act(() => setViewport(1180, 820));
      await waitFor(() => expect(tab.getAttribute("aria-haspopup")).toBe("menu"));
      expect(document.querySelector(".companion-stream-scroll")).toBe(reader);
      expect(document.querySelector(".companion-search-input")).toBe(input);
      expect((input as HTMLInputElement).value).toBe("Tablet");
      fireEvent.click(tab);
      expect(await screen.findByRole("menuitem", { name: "搜索对话" })).toBeTruthy();
      fireEvent.click(tab);
      await waitFor(() => expect(screen.queryByRole("menuitem", { name: "搜索对话" })).toBeNull());
      fireEvent.click(tab);
      expect(await screen.findByRole("menuitem", { name: "搜索对话" })).toBeTruthy();
      act(() => setViewport(820, 1180));
      await waitFor(() => expect(screen.queryByRole("menuitem", { name: "搜索对话" })).toBeNull());
      expect(document.querySelector(".companion-search-input")).toBe(input);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("keeps a focused tablet filter when its portrait sheet becomes a landscape dock", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const paint = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    try {
      setViewport(820, 1180);
      render(<Workbench store={store} platform={{ ...webPlatform(), kind: "mobile" }} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app")!;
      expect(app.hasAttribute("data-portrait")).toBe(true);
      fireEvent.click(app.querySelector('[data-act="toggle-left"]')!);
      await act(paint);
      const filter = app.querySelector<HTMLInputElement>(".sb-filter input")!;
      filter.focus();
      fireEvent.change(filter, { target: { value: "work" } });
      act(() => setViewport(1180, 820));
      await act(paint);
      expect(app.hasAttribute("data-portrait")).toBe(false);
      expect(app.dataset.leftSeat).toBe("dock");
      expect(document.activeElement).toBe(filter);
      expect(filter.value).toBe("work");
      act(() => setViewport(820, 1180));
      expect(app.dataset.sheet).toBe("off");
      expect(app.dataset.changingSeats).toBe("true");
      await act(paint);
      await act(paint);
      expect(app.dataset.changingSeats).toBeUndefined();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("opens and reuses a New Agent tab on a native tablet without focusing its editor", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(820, 1180);
      render(<Workbench store={store} platform={{ ...webPlatform(), kind: "mobile" }} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      pressPrimaryShortcut("t");
      const editor = await screen.findByRole("textbox", { name: "消息输入" });
      expect(document.activeElement).not.toBe(editor);

      pressPrimaryShortcut("t");
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(document.activeElement).not.toBe(editor);
      editor.focus();
      expect(document.activeElement).toBe(editor);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("applies CSS zoom on :root for Web and keeps zoom + Display Size active even when zooming into mobile tier", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("wide");
      expect(app?.dataset.vhBand).toBe("tall");

      // Zoom in 5 times: 1 -> 1.1 -> 1.25 -> 1.5 -> 1.75 -> 2.0 (1440/2=720, 900/2=450 -> mobile tier)
      for (let i = 0; i < 5; i += 1) {
        pressPrimaryShortcut("=");
      }
      await waitFor(() => expect(document.documentElement.style.getPropertyValue("--css-zoom")).toBe("2"));
      expect(document.documentElement.style.zoom).toBe("2");
      expect(app?.style.zoom).toBe("");
      expect(app?.dataset.tier).toBe("mobile");
      expect(app?.dataset.vhBand).toBe("tight");

      // Reset zoom with Cmd+0 restores wide tier cleanly
      pressPrimaryShortcut("0");
      await waitFor(() => expect(document.documentElement.style.getPropertyValue("--css-zoom")).toBe("1"));
      expect(document.documentElement.style.zoom).toBe("");
      expect(app?.dataset.tier).toBe("wide");
      expect(app?.dataset.vhBand).toBe("tall");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("delegates Desktop zoom to native setZoomFactor without CSS double-zooming or double-dividing breakpoints", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const setZoomFactor = vi.fn((factor: number) => {
      // Simulate Chromium webFrame.setZoomFactor updating logical window dimensions
      setViewport(Math.round(1440 / factor), Math.round(900 / factor));
    });
    const desktopPlatform = {
      ...webPlatform(),
      kind: "desktop" as const,
      window: {
        trafficLights: true,
        translucency: true,
        draggableTitleBar: true,
        setZoomFactor,
      },
    };
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={desktopPlatform} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("wide");
      expect(setZoomFactor).toHaveBeenCalledWith(1, 44);

      // Zoom to 150% (1.1 -> 1.25 -> 1.5): native viewport becomes 960x600 -> medium-dock (NOT double-divided 640x400 mobile!)
      pressPrimaryShortcut("=");
      pressPrimaryShortcut("=");
      pressPrimaryShortcut("=");
      await waitFor(() => expect(document.documentElement.style.getPropertyValue("--native-zoom")).toBe("1.5"));
      expect(document.documentElement.style.getPropertyValue("--css-zoom")).toBe("1");
      expect(document.documentElement.style.zoom).toBe("");
      expect(setZoomFactor).toHaveBeenLastCalledWith(1.5, 44);
      expect(app?.dataset.tier).toBe("medium-dock");
      expect(app?.dataset.vhBand).toBe("tight");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("reclaims RAIL width in computeSeats and switches cleanly between rail and header destination switcher", async () => {
    // Pure layout solver check: hiding the rail reclaims 54px for docked sidebars/stage
    const withRail = computeSeats(1060, 900, { sbw: 296, rbw: 316, left: true, right: true, railVisible: true });
    const withoutRail = computeSeats(1060, 900, { sbw: 296, rbw: 316, left: true, right: true, railVisible: false });
    expect(withoutRail.leftW + withoutRail.rightW).toBeGreaterThan(withRail.leftW + withRail.rightW);

    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.rail).toBe("off");
      chooseDestinationMenuItem("显示左侧导航栏");
      expect(app?.dataset.rail).toBe("on");
      expect(document.querySelector(".rail")).toBeTruthy();
      expect(document.querySelector('[data-act="dest-switcher"]')).toBeNull();

      // Toggle rail OFF from Avatar menu switch
      const railAvatar = document.querySelector<HTMLButtonElement>(".rail .avatar");
      expect(railAvatar).toBeTruthy();
      if (railAvatar) fireEvent.click(railAvatar);
      const railSwitch = await screen.findByRole("switch", { name: "左侧导航栏" });
      expect(railSwitch.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(railSwitch);

      await waitFor(() => expect(app?.dataset.rail).toBe("off"));
      expect(document.querySelector(".rail")).toBeNull();
      expect(document.querySelector("#destination-sidebar .sb-dock .avatar.is-dock")).toBeTruthy();
      expect(document.querySelector(".topbar .avatar.is-topbar")).toBeNull();

      // Collapsing the left sidebar moves the avatar & a compact mode button to the topbar
      const collapseLeft = document.querySelector<HTMLButtonElement>('.hd-left [data-act="toggle-left"]');
      expect(collapseLeft).toBeTruthy();
      if (collapseLeft) fireEvent.click(collapseLeft);
      await waitFor(() => expect(app?.dataset.left).toBe("off"));
      expect(document.querySelector(".topbar .avatar.is-topbar")).toBeTruthy();
      expect(document.querySelector(".topbar .tb-mode-btn")).toBeTruthy();

      // Restore the left sidebar -> avatar returns to bottom-left dock
      const expandLeft = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]');
      expect(expandLeft).toBeTruthy();
      if (expandLeft) fireEvent.click(expandLeft);
      await waitFor(() => expect(app?.dataset.left).toBe("on"));
      expect(document.querySelector("#destination-sidebar .sb-dock .avatar.is-dock")).toBeTruthy();
      expect(document.querySelector(".topbar .avatar.is-topbar")).toBeNull();

      // Open header destination switcher -> navigate to Plans -> restore rail in 1 click
      const switcher = document.querySelector<HTMLButtonElement>('[data-act="dest-switcher"]');
      expect(switcher).toBeTruthy();
      if (switcher) fireEvent.click(switcher);
      fireEvent.click(await screen.findByRole("menuitem", { name: /^计划/ }));
      await waitFor(() => expect(document.querySelector('[data-act="dest-switcher"]')?.textContent).toContain("计划"));

      const switcherAgain = document.querySelector<HTMLButtonElement>('[data-act="dest-switcher"]');
      expect(switcherAgain).toBeTruthy();
      if (switcherAgain) fireEvent.click(switcherAgain);
      fireEvent.click(await screen.findByRole("menuitem", { name: "显示左侧导航栏" }));
      await waitFor(() => expect(app?.dataset.rail).toBe("on"));
      expect(document.querySelector(".rail")).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("shows the first prompt before a mobile Create receipt, restores a rejected draft and opens Detail on retry", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");

      // Switch to standalone (+) Create tab
      const createTab = document.querySelector<HTMLButtonElement>(
        '.mob-bnav .mob-btab-create[data-act="mobile-create-tab"]',
      );
      expect(createTab).toBeTruthy();
      fireEvent.click(createTab as HTMLButtonElement);
      expect(app?.dataset.mobileTab).toBe("create");
      expect(app?.dataset.mobileView).toBe("hub");
      expect(document.querySelector(".mob-create-stage > .dock .mob-create-tray")).toBeNull();

      // Target workspace picker updates the Create Hub's target workspace
      const targetPill = document.querySelector<HTMLButtonElement>(".mob-top .mob-scope-pill");
      expect(targetPill).toBeTruthy();
      fireEvent.click(targetPill as HTMLButtonElement);
      const personalRow = [...document.querySelectorAll<HTMLButtonElement>(".mob-scope-ws-main")].find((b) =>
        b.textContent?.includes("日常笔记"),
      );
      expect(personalRow).toBeTruthy();
      fireEvent.click(personalRow as HTMLButtonElement);
      await waitFor(() =>
        expect(document.querySelector(".mob-top .mob-scope-pill")?.textContent).toContain("日常笔记"),
      );

      // Submit a prompt from the standalone (+) page -> opens the live Agent conversation in Detail view
      const prevAgentCount = store.getState().agents.length;
      const input = document.querySelector<HTMLElement>(".mob-create-stage .composer-editor");
      expect(input).toBeTruthy();
      fireEvent(
        input as HTMLElement,
        new CustomEvent("ramulus:set-value", { detail: "Check mobile create launch flow" }),
      );
      const sendBtn = await waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>(".mob-create-stage .composer .send");
        expect(btn).toBeTruthy();
        expect(btn?.disabled).toBe(false);
        return btn as HTMLButtonElement;
      });
      let reject!: () => void;
      const gate = new Promise<void>((resolve) => {
        reject = resolve;
      });
      const original = client.command.bind(client);
      let attempts = 0;
      client.command = async (type, input, id) => {
        if (type === "agent.create" && ++attempts === 1) {
          await gate;
          return {
            commandId: id!,
            status: "rejected",
            result: null,
            error: { code: "workspace_unavailable", message: "Unavailable" },
            at: Date.now(),
          };
        }
        return original(type, input, id);
      };
      sendBtn.focus();
      fireEvent.click(sendBtn);
      const preview = document.querySelector(".mob-create-stage[data-sending]");
      expect(preview?.querySelector(".m.user")?.textContent).toContain("Check mobile create launch flow");
      expect(preview?.querySelector(".composer")?.hasAttribute("data-expanded")).toBe(false);
      expect(document.querySelector(".mob-top .mob-back")).toBeTruthy();
      expect(document.querySelector(".mob-top .mob-title-copy")?.textContent).toContain("Check mobile create");
      expect(document.querySelector(".mob-bnav-wrap")?.hasAttribute("inert")).toBe(true);
      expect(app?.dataset.mobileView).toBe("hub");
      expect(store.getState().agents).toHaveLength(prevAgentCount);
      expect(sendBtn.disabled).toBe(true);
      reject();
      await waitFor(() => expect(document.querySelector(".mob-create-stage[data-sending]")).toBeNull());
      expect(document.querySelector(".mob-bnav-wrap")?.hasAttribute("inert")).toBe(false);
      expect(document.querySelector(".mob-create-quick")).toBeTruthy();
      await waitFor(() => expect(sendBtn.disabled).toBe(false));
      fireEvent.click(sendBtn);
      await waitFor(() => expect(app?.dataset.mobileView).toBe("detail"));
      expect(attempts).toBe(2);
      expect(app?.dataset.mobileTab).toBe("workbench");
      const exitingNav = document.querySelector(".mob-bnav-wrap.is-hidden");
      expect(exitingNav?.hasAttribute("inert")).toBe(true);
      expect(exitingNav?.querySelector('[aria-current="page"]')).toBe(createTab);
      expect(document.querySelector(".mob-conv-strip")).toBeNull();
      // The live thread replaces the preview without duplicating the message.
      await waitFor(() => expect(document.querySelectorAll(".conv .m.user")).toHaveLength(1));
      expect(document.querySelector(".conv .m.user")?.textContent).toContain("Check mobile create launch flow");
      await waitFor(() => expect(store.getState().agents.length).toBeGreaterThan(prevAgentCount), {
        timeout: 10_000,
      });

      // Tapping Back returns to Workbench Hub with bottom nav restored
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-top .mob-back") as HTMLButtonElement);
      expect(app?.dataset.mobileView).toBe("hub");
      expect(app?.dataset.mobileTab).toBe("workbench");
      expect(document.querySelector(".mob-bnav-wrap.is-hidden")).toBeNull();
      expect(exitingNav?.hasAttribute("inert")).toBe(false);
      expect(exitingNav?.querySelector('[aria-current="page"]')).toBe(exitingNav?.querySelector(".mob-btab"));
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("starts a touch conversation prefetch before opening the Mobile Hub detail view", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const load = vi.spyOn(store, "loadConversation");
      const card = document.querySelector<HTMLButtonElement>(".mob-agent-main");
      expect(card).toBeTruthy();
      fireEvent.pointerDown(card!, { pointerId: 1, pointerType: "touch", button: 0 });
      await waitFor(() =>
        expect(
          load.mock.calls.some(
            ([, options]) => options?.prefetch === true && options.intent === "commit" && options.silent === true,
          ),
        ).toBe(true),
      );
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("warms several mobile Hub conversations while keeping the list responsive", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const load = vi.spyOn(store, "loadConversation");
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(
        () => {
          const warmed = load.mock.calls.filter(
            ([, options]) => options?.prefetch === true && options.intent === "hover" && options.silent === true,
          );
          expect(new Set(warmed.map(([agentId]) => agentId)).size).toBeGreaterThanOrEqual(4);
        },
        { timeout: 2_000 },
      );
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("opens single clean tab on mobile without pre-seeding siblings, closes last tab cleanly to Hub with Undo, and supports Close others + Archive Undo", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app")!;

      // Tap the second agent card in Mobile Hub (scope not yet initialized) -> opens ONLY 1 tab (no sibling pre-seed!)
      const cards = [...document.querySelectorAll<HTMLButtonElement>(".mob-agent-main")];
      expect(cards.length).toBeGreaterThanOrEqual(2);
      fireEvent.click(cards[1]!);
      await waitFor(() => expect(app.dataset.mobileView).toBe("detail"));

      // Open MobileTabsSheet -> verifies only 1 open tab (no unrequested sibling), Current pill shown, AND Close button enabled!
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-title-btn")!);
      await waitFor(() => expect(document.querySelector(".mob-tabs-list")).toBeTruthy());
      expect(document.querySelectorAll(".mob-tab-row")).toHaveLength(1);
      expect(document.querySelector(".mob-tab-cur-pill")).toBeTruthy();

      // Close the sole tab -> returns cleanly to Mobile Hub (no ghost `new:` tab!) and offers Undo toast
      const closeBtn = document.querySelector<HTMLButtonElement>('.mob-tab-row [data-act="tab-close"]')!;
      expect(closeBtn).toBeTruthy();
      fireEvent.click(closeBtn);
      await waitFor(() => expect(app.dataset.mobileView).toBe("hub"));
      expect(app.dataset.mobileTab).toBe("workbench");
      // Sheet auto-dismissed cleanly when returning to Hub
      expect(document.querySelector(".mob-tabs-list")).toBeNull();

      // Tapping Undo on the "Tab closed" toast reopens the closed conversation smoothly back in Detail
      const undoBtn = await waitFor(() => screen.getByRole("button", { name: "撤销" }));
      fireEvent.click(undoBtn);
      await waitFor(() => expect(app.dataset.mobileView).toBe("detail"));

      // Go back to Hub and open a second agent from the same workspace so we have 2 tabs open
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-top .mob-back")!);
      await waitFor(() => expect(app.dataset.mobileView).toBe("hub"));
      const cardsAgain = [...document.querySelectorAll<HTMLButtonElement>(".mob-agent-main")];
      fireEvent.click(cardsAgain[0]!);
      await waitFor(() => expect(app.dataset.mobileView).toBe("detail"));

      // Open MobileTabsSheet -> verify 2 tabs & "Close others" header pill works atomically
      fireEvent.click(document.querySelector<HTMLButtonElement>(".mob-title-btn")!);
      await waitFor(() => expect(document.querySelectorAll(".mob-tab-row").length).toBeGreaterThanOrEqual(2));
      const closeOthersBtn = document.querySelector<HTMLButtonElement>('.mob-tabs-head [data-act="close-others"]')!;
      expect(closeOthersBtn).toBeTruthy();
      fireEvent.click(closeOthersBtn);
      await waitFor(() => expect(document.querySelectorAll(".mob-tab-row")).toHaveLength(1));
      // Still in Detail on the active tab!
      expect(app.dataset.mobileView).toBe("detail");

      // Archive the sole open Agent directly from MobileTabsSheet -> returns cleanly to Hub (no phantom new: tab)
      const archiveBtn = document.querySelector<HTMLButtonElement>('.mob-tab-row [data-act="tab-archive"]')!;
      expect(archiveBtn).toBeTruthy();
      fireEvent.click(archiveBtn);
      await waitFor(() => expect(app.dataset.mobileView).toBe("hub"));
      expect(document.querySelector(".mob-tabs-list")).toBeNull();

      // Tapping Undo on the Archive toast restores the Agent AND reopens it back in Detail!
      const archiveUndoBtn = await waitFor(() => {
        const btns = screen.getAllByRole("button", { name: "撤销" });
        expect(btns.length).toBeGreaterThan(0);
        return btns[btns.length - 1]!;
      });
      fireEvent.click(archiveUndoBtn);
      await waitFor(() => expect(app.dataset.mobileView).toBe("detail"));
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("clears Mobile More attention dot and Plans badge once an unknown WorkRun is released", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() =>
        expect(store.getState().runs.some((r) => r.id === "run-wb-unknown-1" && r.releasedAt === null)).toBe(true),
      );

      const moreBtn = screen.getByRole("button", { name: "更多" });
      expect(moreBtn.querySelector(".mob-btab-dot")).toBeTruthy();

      fireEvent.click(moreBtn);
      const plansTile = document.querySelector<HTMLButtonElement>('.mob-plan-grid .mob-plan-tile[data-dest="plans"]');
      expect(plansTile?.querySelector(".mob-plan-badge")?.textContent).toBe("1");

      // Releasing the unknown run keeps status="unknown" with releasedAt set, and must clear both mobile indicators
      const unknownRun = store.getState().runs.find((r) => r.id === "run-wb-unknown-1")!;
      await store.client.command("workRun.release", { runId: unknownRun.id, revision: unknownRun.revision });

      await waitFor(() => expect(plansTile?.querySelector(".mob-plan-badge")).toBeNull());
      expect(moreBtn.querySelector(".mob-btab-dot")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("omits the redundant top attention banner in Mobile Workbench Hub while keeping status chip and card attention states", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(store.getState().agents.some((a) => !a.archived && a.attention !== null)).toBe(true));

      await waitFor(() => expect(document.querySelector(".mob-hub")).toBeTruthy());
      expect(document.querySelector(".mob-att-card")).toBeNull();
      expect(document.querySelector(".mob-chip.has-att")).toBeTruthy();
      expect(document.querySelector('.mob-agent-card[data-attention="true"]')).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("saves a custom color once and keeps the active theme in sync between the avatar and More", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const key = "ramulus.test.quick-color";
    localStorage.setItem(
      key,
      JSON.stringify({ state: { prefs: { darkTheme: "slate", appearance: "dark" } }, version: 1 }),
    );
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={key} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(document.querySelector(".sb-dock .avatar") as HTMLElement);
      const open = () => fireEvent.click(screen.getByRole("button", { name: "自定义色" }));
      const hex = () => screen.getByRole("textbox", { name: "自定义色 十六进制色值" });
      const save = () => screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
      open();
      fireEvent.change(hex(), { target: { value: "#zz" } });
      expect(save().disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(document.querySelector(".dot-custom")).toBeNull();
      open();
      fireEvent.change(screen.getByLabelText("自定义色", { selector: "input" }), { target: { value: "#11aabb" } });
      expect((hex() as HTMLInputElement).value).toBe("#11aabb");
      fireEvent.click(save());
      const active = () => document.querySelector('.dots [aria-pressed="true"]');
      expect(active()?.getAttribute("aria-label")).toBe("#11AABB");
      expect(document.documentElement.dataset.customTheme).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "浅色" }));
      await waitFor(() => expect(active()?.getAttribute("data-tv")).toBe("neutral"));
      fireEvent.click(screen.getByRole("button", { name: "深色" }));
      fireEvent.keyDown(window, { key: "Escape" });
      await act(async () => setViewport(390, 844));
      fireEvent.click(await screen.findByRole("button", { name: "更多" }));
      expect(active()?.getAttribute("aria-label")).toBe("#11AABB");
      open();
      fireEvent.change(hex(), { target: { value: "1aB" } });
      fireEvent.click(save());
      expect(document.querySelectorAll(".dot-custom")).toHaveLength(1);
      fireEvent.click(document.querySelector('.dots [data-tv="rose"]') as HTMLElement);
      expect(document.documentElement.dataset.theme).toBe("rose");
      expect(document.documentElement.dataset.customTheme).toBeUndefined();
    } finally {
      cleanup();
      localStorage.removeItem(key);
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("keeps landscape tablet bottom-left AvatarMenu compact, drills Language and Display in-place, toggles on re-click, and stays open when toggling rail", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      // Landscape tablet H5 (1024x640 -> medium-dock, data-vh-band="tight")
      setViewport(1024, 640);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("medium-dock");
      expect(app?.dataset.vhBand).toBe("tight");
      expect(document.documentElement.dataset.vhBand).toBe("tight");

      const dockAvatar = document.querySelector<HTMLButtonElement>(".sb-dock .avatar.is-dock");
      expect(dockAvatar).toBeTruthy();
      fireEvent.click(dockAvatar as HTMLButtonElement);

      const pop = document.querySelector<HTMLElement>(".pop.avatar-menu");
      expect(pop).toBeTruthy();
      expect(dockAvatar?.getAttribute("aria-expanded")).toBe("true");

      const menu = within(pop as HTMLElement);
      const glass = () => menu.getByRole("slider", { name: "透明度" });
      fireEvent.change(glass(), { target: { value: "0" } });
      expect(glass().getAttribute("aria-valuetext")).toBe("0%");
      fireEvent.click(menu.getByRole("button", { name: "深色" }));
      await waitFor(() => expect(glass().getAttribute("aria-valuetext")).toBe("0%"));
      fireEvent.change(glass(), { target: { value: "80" } });
      expect(glass().getAttribute("aria-valuetext")).toBe("80%");
      fireEvent.click(menu.getByRole("button", { name: "浅色" }));
      await waitFor(() => expect(glass().getAttribute("aria-valuetext")).toBe("0%"));

      expect(pop?.querySelector(".display-zoom")).toBeNull();
      const displayTrigger = menu.getByRole("menuitem", { name: "显示与缩放" });
      expect(displayTrigger.querySelector(".num")?.textContent).toBe("100%");
      fireEvent.click(displayTrigger);
      expect(menu.queryByRole("slider", { name: "透明度" })).toBeNull();
      expect(pop?.querySelector(".display-zoom")).toBeTruthy();
      expect(pop?.querySelector(".stage-scale-ctl")).toBeTruthy();

      // Back returns cleanly to root view
      fireEvent.click(within(pop as HTMLElement).getByRole("button", { name: "返回" }));
      expect(pop?.querySelector(".display-zoom")).toBeNull();

      // In-place Language drill-in switches locale without spawning a second stacked popover
      fireEvent.click(within(pop as HTMLElement).getByRole("menuitem", { name: "语言" }));
      expect(document.querySelectorAll(".pop")).toHaveLength(1);
      expect(within(pop as HTMLElement).getByRole("menuitemradio", { name: /English/ })).toBeTruthy();
      fireEvent.click(within(pop as HTMLElement).getByRole("button", { name: "返回" }));

      // Toggling Navigation rail ON keeps AvatarMenu open and re-anchors it to .rail .avatar
      const railSwitch = within(pop as HTMLElement).getByRole("switch", { name: "左侧导航栏" });
      fireEvent.click(railSwitch);
      await waitFor(() => expect(app?.dataset.rail).toBe("on"));
      expect(document.querySelector(".pop.avatar-menu")).toBeTruthy();
      const railAvatar = document.querySelector<HTMLButtonElement>(".rail .avatar");
      expect(railAvatar?.getAttribute("aria-expanded")).toBe("true");

      // Re-clicking the migrated avatar toggles the menu closed cleanly
      fireEvent.click(railAvatar as HTMLButtonElement);
      expect(document.querySelector(".pop.avatar-menu")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("marks dimmed topbar BrandHeader and AvatarButton inert when a medium-sheet drawer is open", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(820, 1180);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("medium-sheet");

      const topAvatar = document.querySelector<HTMLButtonElement>(".topbar .avatar.is-topbar");
      const switcher = document.querySelector<HTMLButtonElement>('.topbar [data-act="dest-switcher"]');
      expect(topAvatar?.hasAttribute("inert")).toBe(false);
      expect(switcher?.hasAttribute("inert")).toBe(false);

      // Open left sheet -> dimmed topbar controls become inert
      const toggleLeft = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]');
      fireEvent.click(toggleLeft as HTMLButtonElement);
      await waitFor(() => expect(app?.dataset.sheet).toBe("on"));
      expect(topAvatar?.hasAttribute("inert")).toBe(true);
      expect(switcher?.hasAttribute("inert")).toBe(true);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });
});
