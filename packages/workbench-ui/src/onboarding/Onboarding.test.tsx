import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createHostStore,
  encodeHostInvitation,
  type HostClient,
  type HostDirectory,
  HostRequestError,
  type HostSourceSummary,
  type InspectedInvitation,
} from "@ramulus/client";
import type { CloudBindingStatus } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractInviteToken, extractPairingCode, PairingScreen } from "../connection.tsx";
import { preloadCompanionSurfaces } from "../destinations/companion-views.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { setCloudHostStatusSnapshot } from "../model/use-cloud-account.ts";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { setActiveCssZoom } from "../shell/context.ts";
import { getInputModality, setInputModalityForTest } from "../shell/environment.ts";
import { formatChordText } from "../state/shortcuts.ts";
import { preloadOnboarding, Workbench } from "../Workbench.tsx";
import { HostBridgeArt } from "./OnboardingArt.tsx";

beforeAll(() => preloadOnboarding(), 30_000);

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-appearance");
  document.documentElement.style.zoom = "";
  document.documentElement.style.removeProperty("--app-zoom");
  setActiveCssZoom(1);
});

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function desktopPlatform(): WorkbenchPlatform {
  return {
    kind: "desktop",
    pickFolder: async () => "/tmp/project",
    window: {
      trafficLights: true,
      translucency: true,
      draggableTitleBar: true,
    },
  };
}

describe("streamlined full-window onboarding", () => {
  it("shows a generic Agent until connected and previews up to three distinct Agent sessions", () => {
    const agents = ["codex", "codex", "claude", "pi", "claude"].map((executor, i) => ({
      id: String(i),
      title: `Session ${i}`,
      executor,
    }));
    const bridge = (connected: boolean, count: number) => (
      <HostBridgeArt
        platformKind="mobile"
        compact
        hostName="Lab"
        connected={connected}
        pairing={false}
        agents={agents.slice(0, count)}
      />
    );
    const { container, rerender } = render(bridge(false, 5));
    const titles = () => Array.from(container.querySelectorAll<HTMLElement>(".ob-bridge-agent"), (node) => node.title);
    expect(titles()).toEqual([""]);
    expect(container.querySelector(".ob-bridge-more")).toBeNull();
    rerender(bridge(true, 0));
    expect(container.querySelector('.ob-bridge-agent [data-ic="agent"]')).toBeTruthy();
    rerender(bridge(true, 2));
    expect(titles()).toEqual(["Session 0", "Session 1"]);
    rerender(bridge(true, 5));
    expect(titles()).toEqual(["Session 0", "Session 2", "Session 3"]);
    expect(container.querySelector(".ob-bridge-more")?.textContent).toBe("+2");
    rerender(bridge(false, 5));
    expect(titles()).toEqual([""]);
  });

  it("runs the five-step Desktop tour, persists completion, and re-triggers cleanly", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const storageKey = "ramulus.test.onboarding.persist";
    localStorage.removeItem(storageKey);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      setViewport(1440, 900);
      const first = render(
        <Workbench store={store} platform={desktopPlatform()} storageKey={storageKey} synthetic autoOnboard />,
      );
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Opens automatically on first run with the default neutral palette and desktop profile
      const dialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      expect(dialog.dataset.lights).toBe("on");
      expect(dialog.dataset.platform).toBe("desktop");
      expect(dialog.dataset.profile).toBe("desktop");
      expect(document.documentElement.dataset.theme).toBe("neutral");

      // Desktop uses 5 steps: welcome -> look -> typography -> layout -> ready (no touch-only connect step)
      expect(within(dialog).getAllByRole("tab")).toHaveLength(5);
      expect(screen.queryByRole("button", { name: "连接 Host" })).toBeNull();

      const welcome = within(dialog);
      const accountButton = welcome.getByRole("button", { name: "登录 Ramulus 账号" });
      expect(accountButton.getAttribute("aria-haspopup")).toBe("dialog");
      expect(accountButton.classList.contains("primary")).toBe(false);
      expect(welcome.queryByRole("button", { name: "配置 API Key" })).toBeNull();
      expect(welcome.queryByRole("button", { name: "管理执行器" })).toBeNull();

      const list = welcome.getByRole("list", { name: "已检测到的执行器" });
      const agents = store.getState().executors.filter((e) => e.kind !== "builtin" && e.id !== "ramulus");
      expect(agents.length).toBeGreaterThan(4);
      expect(within(list).getAllByRole("listitem")).toHaveLength(agents.length);
      for (const agent of agents) expect(within(list).getByText(agent.name)).toBeTruthy();
      const ready = agents.filter((e) => ["ready", "partial"].includes(e.readiness.status));
      expect(welcome.getByText(`${ready.length} / ${agents.length} 个已就绪`)).toBeTruthy();

      // Step 2: Combined Look & Companion step (appearance + companion on one calm step)
      fireEvent.click(screen.getByRole("button", { name: /开启引导之旅/ }));
      expect(dialog.dataset.step).toBe("look");
      expect(screen.getByRole("heading", { level: 1, name: "调好氛围，认识你的伙伴" })).toBeTruthy();
      const glass = within(dialog).getByRole("slider", { name: "窗口通透度" });
      expect(glass.getAttribute("aria-valuetext")).toBe("50%");
      expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.1");
      expect(document.documentElement.hasAttribute("data-native-translucency")).toBe(true);
      fireEvent.click(within(dialog).getByRole("button", { name: "实色" }));
      expect(document.documentElement.hasAttribute("data-native-translucency")).toBe(false);
      expect(within(dialog).queryByRole("switch", { name: /晨雾极光/ })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "轻透" }));
      expect(glass.getAttribute("aria-valuetext")).toBe("50%");
      expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.1");
      expect(document.documentElement.hasAttribute("data-native-translucency")).toBe(true);

      // Switch dark appearance live
      fireEvent.click(screen.getByRole("button", { name: "深色" }));
      await waitFor(() => expect(document.documentElement.dataset.appearance).toBe("dark"));

      expect(glass.getAttribute("aria-valuetext")).toBe("25%");
      expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.05");
      fireEvent.click(within(dialog).getByRole("button", { name: "通透" }));
      expect(glass.getAttribute("aria-valuetext")).toBe("90%");
      fireEvent.click(within(dialog).getByRole("button", { name: "实色" }));
      expect(document.documentElement.dataset.glass).toBe("off");
      expect(document.documentElement.dataset.stageGlass).toBe("off");

      // Select another companion species right on the same step
      fireEvent.click(screen.getByRole("button", { name: /小柴|Shiba/ }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: /小柴|Shiba/ }).getAttribute("aria-pressed")).toBe("true"),
      );

      // Step 3: Dedicated Typography & Reading Comfort step with live specimen preview & presets
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(dialog.dataset.step).toBe("typography");
      expect(screen.getByRole("heading", { level: 1, name: "把字体和阅读字号调到最顺眼" })).toBeTruthy();
      expect(screen.getByText("界面缩放")).toBeTruthy();
      expect(screen.getByText("全局文字大小")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("radio", { name: /现代几何/ }));
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--font-sans")).toContain("Inter Variable"),
      );

      // Step 4: Navigation & Rail showcase — live preview reflects presence + item toggles + no-rail switcher
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(dialog.dataset.step).toBe("layout");
      expect(screen.getByRole("heading", { level: 1, name: "自由决定左侧导航栏的模样" })).toBeTruthy();
      const preview = dialog.querySelector<HTMLElement>(".ob-rpv-frame");
      expect(preview?.dataset.rail).toBe("off");
      const previewModes = within(dialog).getByRole("group", { name: "切换模式" });
      expect(preview?.querySelector(".ob-rpv-side .ob-rpv-dock")?.contains(previewModes)).toBe(true);
      expect(preview?.querySelector(".ob-rpv-side")?.lastElementChild?.contains(previewModes)).toBe(true);
      fireEvent.click(within(previewModes).getByRole("button", { name: "伙伴" }));
      expect(preview?.querySelector(".ob-rpv-stage-tab")?.textContent).toBe(
        preview?.querySelector(".ob-rpv-switcher .ell")?.textContent,
      );
      fireEvent.click(within(previewModes).getByRole("button", { name: "工作台" }));
      fireEvent.click(within(dialog).getByRole("radio", { name: /完整导航/ }));
      expect(preview?.dataset.rail).toBe("on");
      expect(preview?.querySelector('[data-pv-dest="companion"]')).toBeTruthy();
      expect(preview?.querySelector('[data-pv-dest="spec"]')).toBeTruthy();

      // Switch to Focused preset -> non-essential items vanish from miniature preview immediately
      fireEvent.click(within(dialog).getByRole("radio", { name: /精简常用/ }));
      expect(preview?.dataset.rail).toBe("on");
      expect(preview?.querySelector('[data-pv-dest="spec"]')).toBeNull();
      expect(preview?.querySelector('[data-pv-dest="plans"]')).toBeTruthy();

      // Toggle Spec back ON and Companion OFF individually -> live preview reflects exact combination
      const specChip = dialog.querySelector<HTMLButtonElement>('[data-rail-item="spec"]');
      expect(specChip).toBeTruthy();
      if (specChip) fireEvent.click(specChip);
      expect(preview?.querySelector('[data-pv-dest="spec"]')).toBeTruthy();
      const companionChip = dialog.querySelector<HTMLButtonElement>('[data-rail-item="companion"]');
      expect(companionChip).toBeTruthy();
      if (companionChip) fireEvent.click(companionChip);
      expect(preview?.querySelector('[data-pv-dest="companion"]')).toBeNull();

      // Switch to No-rail mode -> miniature rail collapses & interactive header switcher appears in preview
      fireEvent.click(within(dialog).getByRole("radio", { name: /无导航栏/ }));
      expect(preview?.dataset.rail).toBe("off");
      const pvSwitcher = dialog.querySelector<HTMLButtonElement>('[data-act="pv-dest-switcher"]');
      expect(pvSwitcher).toBeTruthy();
      if (pvSwitcher) fireEvent.click(pvSwitcher);
      const pvMenu = within(dialog).getByRole("menu", { name: "全部入口" });
      fireEvent.click(within(pvMenu).getByRole("menuitem", { name: "计划" }));
      expect(dialog.querySelector(".ob-rpv-stage-tab")?.textContent).toContain("计划");

      // Re-enable rail -> previous custom items (Design ON, Companion OFF) remain preserved!
      fireEvent.click(within(dialog).getByRole("button", { name: /重新开启左侧导航栏/ }));
      expect(preview?.dataset.rail).toBe("on");
      expect(preview?.querySelector('[data-pv-dest="spec"]')).toBeTruthy();
      expect(preview?.querySelector('[data-pv-dest="companion"]')).toBeNull();

      // Reset restores the rail-free layout. Explicitly enable the full rail before remount.
      fireEvent.click(within(dialog).getByRole("button", { name: "恢复默认" }));
      expect(preview?.dataset.rail).toBe("off");
      fireEvent.click(within(dialog).getByRole("radio", { name: /完整导航/ }));
      expect(preview?.querySelector('[data-pv-dest="companion"]')).toBeTruthy();

      // Step 5: Ready to chat right away + layout summary + optional subtle quick links + shortcuts
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(dialog.dataset.step).toBe("ready");
      expect(screen.getByRole("heading", { level: 1, name: "一切就绪" })).toBeTruthy();
      const reviewList = dialog.querySelector<HTMLElement>(".ob-sum");
      expect(reviewList).toBeTruthy();
      expect(reviewList && within(reviewList).getByRole("button", { name: /导航布局/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /添加本地文件夹/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /配对其他设备/ })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "配置 API Key" })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "管理执行器" })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "登录 Ramulus 账号" })).toBeNull();
      expect(screen.getByText("几个顺手的快捷键")).toBeTruthy();
      expect(screen.queryByText("触控与手势速览")).toBeNull();

      // Primary CTA: Start chatting
      fireEvent.click(screen.getByRole("button", { name: /开始对话/ }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ramulus 新手引导" })).toBeNull());

      // Remounting with autoOnboard does NOT auto-open again once onboarded is persisted
      first.unmount();
      render(<Workbench store={store} platform={desktopPlatform()} storageKey={storageKey} synthetic autoOnboard />);
      await waitFor(() => expect(screen.getByRole("button", { name: "新手引导" })).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "Ramulus 新手引导" })).toBeNull();

      // Clicking the bottom-left guide button re-triggers onboarding cleanly every time
      for (let round = 0; round < 2; round++) {
        fireEvent.click(screen.getByRole("button", { name: "新手引导" }));
        expect(await screen.findByRole("dialog", { name: "Ramulus 新手引导" })).toBeTruthy();
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ramulus 新手引导" })).toBeNull());
      }
    } finally {
      setViewport(prevW, prevH);
      localStorage.removeItem(storageKey);
      store.stop();
      client.dispose();
    }
  });

  it("opens account sign-in in place and lets users stay local without leaving Welcome", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    client.bindCloudAccount = vi.fn();
    client.getCloudAccountProviders = vi.fn().mockRejectedValue(new Error("offline"));
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={desktopPlatform()} storageKey={null} synthetic autoOnboard />);
      const tour = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      fireEvent.click(within(tour).getByRole("button", { name: "登录 Ramulus 账号" }));
      const stayLocal = await screen.findByRole("button", { name: "继续仅本地使用" });
      expect(client.getCloudAccountProviders).toHaveBeenCalledOnce();
      fireEvent.click(stayLocal);
      await waitFor(() => expect(screen.queryByRole("button", { name: "继续仅本地使用" })).toBeNull());
      expect(tour.dataset.step).toBe("welcome");
      fireEvent.click(within(tour).getByRole("button", { name: /开启引导之旅/ }));
      expect(tour.dataset.step).toBe("look");
      expect(client.bindCloudAccount).not.toHaveBeenCalled();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("updates Welcome when the Host disables sign-in or reports an existing account", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const disabled: CloudBindingStatus = {
      enabled: false,
      controlPlaneUrl: null,
      bound: false,
      user: null,
      entitlements: null,
      entitlementsValid: false,
      entitlementsSource: "none",
      boundAt: null,
      lastHeartbeatAt: null,
      lastError: null,
    };
    try {
      setCloudHostStatusSnapshot(disabled);
      render(<Workbench store={store} platform={desktopPlatform()} storageKey={null} synthetic autoOnboard />);
      const tour = within(await screen.findByRole("dialog", { name: "Ramulus 新手引导" }));
      expect(tour.queryByRole("button", { name: "登录 Ramulus 账号" })).toBeNull();
      const bound = {
        ...disabled,
        enabled: true,
        bound: true,
        controlPlaneUrl: "https://example.invalid",
        user: {
          id: "test",
          displayName: "Taylor",
          email: "taylor@example.invalid",
          emailVerified: true,
          avatarUrl: "https://example.invalid/avatar.png",
          plan: "pro",
          createdAt: 1,
        },
      } satisfies CloudBindingStatus;
      act(() => setCloudHostStatusSnapshot(bound));
      expect(tour.getByText("Taylor")).toBeTruthy();
      expect(tour.getByText("PRO")).toBeTruthy();
      const avatar = document.querySelector<HTMLImageElement>(".ob-welcome-account img");
      expect(avatar?.getAttribute("src")).toBe(bound.user.avatarUrl);
      expect(avatar?.getAttribute("referrerpolicy")).toBe("no-referrer");
      fireEvent.error(avatar!);
      expect(tour.getByText("TA")).toBeTruthy();
      expect(tour.queryByRole("button", { name: "登录 Ramulus 账号" })).toBeNull();
      fireEvent.click(tour.getByRole("tab", { name: "准备就绪" }));
      expect(document.querySelector(".ob-ready-cloud-card img")?.getAttribute("src")).toBe(bound.user.avatarUrl);
      act(() => setCloudHostStatusSnapshot({ ...bound, lastHeartbeatAt: 2, user: { ...bound.user, avatarUrl: null } }));
      expect(tour.getByText("TA")).toBeTruthy();
      expect(tour.getByRole("button", { name: "管理账号" })).toBeTruthy();
    } finally {
      act(() => setCloudHostStatusSnapshot(null));
      store.stop();
      client.dispose();
    }
  });

  it("keeps tour actions inside the sheet below the scrollable Welcome showcase", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={desktopPlatform()} storageKey={null} synthetic autoOnboard />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const dialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });

      const heroItems = dialog.querySelectorAll<HTMLElement>(".ob-hero-dock-list .ob-hero-dock-item");
      expect(heroItems).toHaveLength(10);
      const heroNames = [...heroItems].map((el) => el.getAttribute("aria-label"));
      expect(heroNames).toContain("Claude Code");
      expect(heroNames).toContain("Codex");
      expect(heroNames).toContain("OpenCode");
      expect(heroNames).toContain("Antigravity");
      expect(heroNames).not.toContain("Ramulus");
      expect(heroNames).not.toContain("CodeBuddy");
      expect(heroItems[0]?.getAttribute("data-tip")).toBe("Claude Code");

      const footer = dialog.querySelector<HTMLElement>(".ob-sheet > .ob-scroll + footer");
      if (!footer) throw new Error("Missing tour actions below the scrollable content");
      const actions = within(footer);
      expect(actions.getByRole("button", { name: /跳过引导/ })).toBeTruthy();
      expect(actions.queryByRole("button", { name: /上一步/ })).toBeNull();

      fireEvent.click(actions.getByRole("button", { name: /开启引导之旅/ }));
      expect(dialog.dataset.step).toBe("look");
      expect(actions.getByRole("button", { name: /继续/ })).toBeTruthy();

      fireEvent.click(actions.getByRole("button", { name: /上一步/ }));
      expect(dialog.dataset.step).toBe("welcome");
      expect(actions.queryByRole("button", { name: /上一步/ })).toBeNull();
      fireEvent.click(actions.getByRole("button", { name: /跳过引导/ }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ramulus 新手引导" })).toBeNull());
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("opens Companion mode from the default rail-free Workbench and returns to the Workbench", async () => {
    await preloadCompanionSurfaces();
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const originalAnimate = Element.prototype.animate;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={desktopPlatform()} storageKey={null} synthetic autoOnboard />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const dialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });

      fireEvent.click(within(dialog).getByRole("tab", { name: "导航布局" }));
      expect(dialog.dataset.step).toBe("layout");
      expect((within(dialog).getByRole("radio", { name: /无导航栏/ }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(within(dialog).getByRole("button", { name: /继续/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: /开始对话/ }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ramulus 新手引导" })).toBeNull());

      // Real Workbench shell underneath now runs in no-rail mode with header switcher & bottom-left sidebar dock
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.rail).toBe("off");
      expect(document.querySelector(".rail")).toBeNull();
      expect(document.querySelector('[data-act="dest-switcher"]')).toBeTruthy();
      expect(document.querySelector("#destination-sidebar .sb-dock .avatar.is-dock")).toBeTruthy();
      expect(document.querySelector(".topbar .avatar.is-topbar")).toBeNull();
      const newDraft = document.querySelector<HTMLButtonElement>(".sb .act-primary");
      expect(newDraft).toBeTruthy();
      fireEvent.click(newDraft as HTMLButtonElement);
      const modes = await screen.findByRole("group", { name: "切换模式" });
      expect(app?.querySelector("#destination-sidebar .sb-dock")?.contains(modes)).toBe(true);
      expect(app?.querySelector("#destination-sidebar .sb-top")?.contains(modes)).toBe(false);
      const homeEntry = within(modes).getByRole("button", { name: "伙伴" });
      expect(homeEntry.getAttribute("aria-pressed")).toBe("false");
      expect(homeEntry.querySelector(".wb-mode-label")?.textContent).toBe("伙伴");
      fireEvent.click(homeEntry);
      fireEvent.click(await screen.findByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "伙伴即将开放" })).toBeNull());
      expect(homeEntry.getAttribute("aria-pressed")).toBe("false");
      expect(document.querySelector(".companion-talk, .companion-list, .companion-shell")).toBeNull();
      // Keep the incoming sidebar reveal in flight until the user switches back.
      const cancelReveal = vi.fn();
      Element.prototype.animate = function (this: Element) {
        const cancel = this.matches('.sbb[data-sb-dest="companion"]') ? cancelReveal : vi.fn();
        return { cancel, finished: Promise.resolve() } as unknown as Animation;
      };
      fireEvent.click(homeEntry);
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      await waitFor(() => expect(homeEntry.getAttribute("aria-pressed")).toBe("true"));
      await waitFor(() =>
        expect(document.querySelector(".companion-talk, .companion-list, .companion-shell")).toBeTruthy(),
      );
      const back = within(modes).getByRole("button", { name: "工作台" });
      expect(cancelReveal).not.toHaveBeenCalled();
      fireEvent.click(back);
      await waitFor(() => expect(document.querySelector('[data-stage-active="true"] .newwrap')).toBeTruthy());
      expect(cancelReveal).toHaveBeenCalledTimes(1);
      const restoredModes = await screen.findByRole("group", { name: "切换模式" });
      expect(within(restoredModes).getByRole("button", { name: "工作台" }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      Element.prototype.animate = originalAnimate;
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("adapts copy and controls for Web desktop clients across the 3 steps", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      setViewport(1280, 820);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic autoOnboard />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      const webDialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      expect(webDialog.dataset.lights).toBe("off");
      expect(webDialog.dataset.platform).toBe("web");
      expect(webDialog.dataset.profile).toBe("web-desktop");
      expect(within(webDialog).getAllByRole("tab")).toHaveLength(5);

      // Jump straight to Look & Companion via top glass pill stepper
      fireEvent.click(within(webDialog).getByRole("tab", { name: "外观与伙伴" }));
      expect(within(webDialog).getByRole("slider", { name: "透明度" })).toBeTruthy();

      // Switch to English live via the autonym-first language picker menu
      const langTrigger = webDialog.querySelector<HTMLButtonElement>(".lang-trigger");
      expect(langTrigger).toBeTruthy();
      fireEvent.click(langTrigger as HTMLButtonElement);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /English/ }));
      await waitFor(() =>
        expect(screen.getByRole("heading", { level: 1, name: "Make Ramulus feel like home" })).toBeTruthy(),
      );

      // Jump to Navigation step in English
      fireEvent.click(within(webDialog).getByRole("tab", { name: "Navigation" }));
      expect(screen.getByRole("heading", { level: 1, name: "Decide how you want to navigate" })).toBeTruthy();

      // Jump to Ready: shows "Start chatting" CTA and optional links
      fireEvent.click(within(webDialog).getByRole("tab", { name: "Ready" }));
      expect(screen.getByRole("button", { name: /Start chatting/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Add a folder/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Pair another device/ })).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("runs the 4-step Phone flow (Welcome -> Connect -> Look & Companion -> Ready) with QR/paste pairing, Text Size, swipe-cancel safety, and Phone gesture cards", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevModality = getInputModality();
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    let finishPairing: () => void;
    const pairMock = vi.fn(
      (_code: string) =>
        new Promise<void>((resolve) => {
          finishPairing = resolve;
        }),
    );
    const selectionHaptic = vi.fn();
    const impactHaptic = vi.fn();
    const notifyHaptic = vi.fn();
    const scanQrCode = vi.fn(async () => "https://qr-host.local:4317/pair#QRSCAN1234567890");
    let authorized = false;

    const client: HostClient = {
      ...baseClient,
      pair: async (code) => {
        await pairMock(code);
        authorized = true;
      },
      snapshot: async () => {
        if (!authorized) {
          throw new HostRequestError(401, "unauthorized", "需要配对");
        }
        return baseClient.snapshot();
      },
    };
    const store = createHostStore(client, { reconnectDelayMs: 5000 });

    const mobilePlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      haptics: {
        selection: selectionHaptic,
        impact: impactHaptic,
        notify: notifyHaptic,
      },
      device: {
        scanQrCode,
      },
    };

    try {
      setInputModalityForTest({ primaryPointer: "coarse", canHover: false, keyboardMode: "virtual" });
      setViewport(390, 844);
      render(<Workbench store={store} platform={mobilePlatform} storageKey={null} synthetic />);
      const mobileGuideBtn = await screen.findByRole("button", { name: "开始引导" });
      fireEvent.click(mobileGuideBtn);

      const mobileDialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      expect(mobileDialog.dataset.tier).toBe("mobile");
      expect(mobileDialog.dataset.profile).toBe("phone");
      expect(mobileDialog.dataset.formFactor).toBe("phone");
      // Phone profile has 5 steps: welcome -> connect -> look -> typography -> ready
      expect(within(mobileDialog).getAllByRole("tab")).toHaveLength(5);

      // Step 2: Connect Host (single-Host browser pairing mode when !remoteHosts)
      // Unpaired mobile Welcome shows mobile companion overview instead of dead local API-key controls
      expect(screen.getByText("移动端如何工作")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "配置 API Key" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /开启引导之旅/ }));
      expect(mobileDialog.dataset.step).toBe("connect");
      expect(screen.getByRole("heading", { level: 1, name: "连接到你的 Host" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /扫描 Host 二维码/ })).toBeTruthy();
      expect(screen.getByPlaceholderText("粘贴配对码或 https://…/pair#… 链接")).toBeTruthy();
      expect(screen.getByRole("button", { name: "稍后再连" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: /Tailscale/ })).toBeTruthy();
      expect(selectionHaptic).toHaveBeenCalled();

      // Tapping Scan Host QR code scans and redeems inline
      const bridge = mobileDialog.querySelector(".ob-bridge-art");
      expect(bridge?.getAttribute("data-signal")).toBe("idle");
      fireEvent.click(screen.getByRole("button", { name: /扫描 Host 二维码/ }));
      await waitFor(() => expect(scanQrCode).toHaveBeenCalledOnce());
      await waitFor(() => expect(pairMock).toHaveBeenCalledWith("QRSCAN1234567890"));
      expect(bridge?.getAttribute("data-signal")).toBe("pairing");
      await act(async () => finishPairing());
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(bridge?.getAttribute("data-signal")).toBe("connected"));
      expect(notifyHaptic).toHaveBeenCalledWith("success");

      // Step 3: Look & Companion shows Phone preview inline, live in-app translucency, and Companion preview paired directly inside its panel
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(mobileDialog.dataset.step).toBe("look");
      expect(screen.getByRole("heading", { level: 1, name: "调好氛围，认识你的伙伴" })).toBeTruthy();
      expect(screen.queryByText("界面缩放")).toBeNull();
      const glass = within(mobileDialog).getByRole("slider", { name: "透明度" });
      const sample = within(mobileDialog).getByRole("switch", { name: /晨雾极光/ });
      expect(sample.hasAttribute("disabled")).toBe(true);
      expect(glass.getAttribute("aria-valuetext")).toBe("0%");
      fireEvent.click(within(mobileDialog).getByRole("button", { name: "轻透" }));
      expect(glass.getAttribute("aria-valuetext")).toBe("25%");
      fireEvent.change(glass, { target: { value: "80" } });
      expect(document.documentElement.dataset.backdrop).toBe("none");
      fireEvent.click(sample);
      expect(document.documentElement.dataset.backdrop).toBe("aurora");
      expect(document.documentElement.dataset.backdropActive).toBe("true");
      expect(document.documentElement.style.getPropertyValue("--glass-surface")).toBe("0.8");
      expect(document.documentElement.style.getPropertyValue("--tl")).toBe("0");
      fireEvent.change(glass, { target: { value: "0" } });
      expect(document.documentElement.dataset.glass).toBe("off");
      expect(mobileDialog.querySelector('.ob-mobile-inline-pv [data-preview="phone"]')).toBeTruthy();
      expect(document.documentElement.dataset.backdropActive).toBeUndefined();
      expect(sample.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(sample);
      expect(document.documentElement.dataset.backdrop).toBe("none");
      expect(mobileDialog.querySelector(".ob-look-pv")).toBeNull();
      const companionPanel = mobileDialog.querySelector<HTMLElement>(".ob-companion-panel");
      const companionCard = companionPanel?.querySelector<HTMLElement>(".ob-companion-studio-card.is-mobile");
      const speciesGrid = companionPanel?.querySelector<HTMLElement>(".ob-species-grid");
      expect(companionCard).toBeTruthy();
      expect(speciesGrid).toBeTruthy();
      expect(
        Boolean(
          companionCard &&
            speciesGrid &&
            companionCard.compareDocumentPosition(speciesGrid) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);

      // Cancelled touch swipe MUST NOT advance or retreat steps
      const stage = mobileDialog.querySelector(".ob-stage") as HTMLElement;
      fireEvent.pointerDown(stage, { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 200 });
      fireEvent.pointerCancel(stage, { pointerId: 7, pointerType: "touch", clientX: 120, clientY: 200 });
      fireEvent.pointerUp(stage, { pointerId: 7, pointerType: "touch", clientX: 120, clientY: 200 });
      expect(mobileDialog.dataset.step).toBe("look");

      const finger = { pointerId: 8, pointerType: "touch", isPrimary: true, clientX: 300, clientY: 200 };
      fireEvent.pointerDown(stage, finger);
      fireEvent.touchStart(stage, { touches: [{}, {}] });
      fireEvent.pointerUp(stage, { ...finger, clientX: 110 });
      expect(mobileDialog.dataset.step).toBe("look");
      fireEvent.pointerDown(glass, finger);
      fireEvent.pointerUp(glass, { ...finger, clientX: 110 });
      expect(mobileDialog.dataset.step).toBe("look");
      fireEvent.pointerDown(stage, finger);
      fireEvent.pointerUp(stage, { ...finger, clientX: 110 });
      expect(mobileDialog.dataset.step).toBe("typography");
      expect(screen.getByText("全局文字大小")).toBeTruthy();
      expect(screen.queryByText("界面缩放")).toBeNull();
      const mobileTypoPv = mobileDialog.querySelector<HTMLElement>(".ob-mobile-typo-pv");
      const typoPresets = mobileDialog.querySelector<HTMLElement>(".ob-typo-presets");
      expect(mobileTypoPv).toBeTruthy();
      expect(typoPresets).toBeTruthy();
      expect(mobileDialog.querySelector(".ob-typo-pv")).toBeNull();
      expect(
        Boolean(
          mobileTypoPv &&
            typoPresets &&
            mobileTypoPv.compareDocumentPosition(typoPresets) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      expect(mobileDialog.querySelector(".ob-typo-size-field")).toBeTruthy();

      // Step 4: Ready shows Phone Touch & Gesture Cards instead of desktop shortcuts + optional Pair another device jumps to inline Connect
      fireEvent.click(screen.getByRole("tab", { name: "准备就绪" }));
      expect(mobileDialog.dataset.step).toBe("ready");
      expect(screen.getByText("触控与手势速览")).toBeTruthy();
      expect(screen.getByText("横滑切换")).toBeTruthy();
      expect(screen.getByText("长按卡片与标签")).toBeTruthy();
      expect(screen.getByText("上下拖拽面板")).toBeTruthy();
      expect(screen.getByText("左右轻滑列表项")).toBeTruthy();
      expect(screen.queryByText("几个顺手的快捷键")).toBeNull();

      // Gesture cards are interactive and trigger tactile light haptic
      const backCard = screen.getByRole("button", { name: /横滑切换/ });
      expect(backCard.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(backCard);
      expect(backCard.getAttribute("aria-pressed")).toBe("true");
      expect(impactHaptic).toHaveBeenCalledWith("light");

      // Tapping "配对其他设备" on Ready jumps to inline Connect step without kicking to Settings
      fireEvent.click(screen.getByRole("button", { name: /配对其他设备/ }));
      expect(mobileDialog.dataset.step).toBe("connect");
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();

      // Inline paste input also accepts full /pair#<code> URLs and "Pair later" advances cleanly
      fireEvent.change(screen.getByPlaceholderText("粘贴配对码或 https://…/pair#… 链接"), {
        target: { value: "https://my-mac.local:4317/pair#AbCdEfGh12345678" },
      });
      fireEvent.click(screen.getByRole("button", { name: "立即连接" }));
      await waitFor(() => expect(pairMock).toHaveBeenCalledWith("AbCdEfGh12345678"));
    } finally {
      setInputModalityForTest(prevModality);
      setViewport(prevW, prevH);
      store.stop();
      baseClient.dispose();
    }
  });

  it("classifies native Capacitor iPad (820x1180 + platform.kind='mobile') as 4-step tablet profile with hybrid gesture cards and in-app translucency", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevModality = getInputModality();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    const ipadPlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    try {
      setInputModalityForTest({ primaryPointer: "coarse", canHover: false, keyboardMode: "virtual" });
      setViewport(820, 1180);
      render(<Workbench store={store} platform={ipadPlatform} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "新手引导" }));
      const tabletDialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });

      // Must resolve to tablet (NOT phone!) with 6 steps (including Typography & Navigation)
      expect(tabletDialog.dataset.tier).toBe("medium-sheet");
      expect(tabletDialog.dataset.formFactor).toBe("tablet");
      expect(tabletDialog.dataset.profile).toBe("tablet");
      expect(tabletDialog.querySelector('[data-frame="tablet"]')).toBeTruthy();
      expect(within(tabletDialog).getAllByRole("tab")).toHaveLength(6);

      // Step 2: Connect shows connected status card + option to add another remote Host
      fireEvent.click(screen.getByRole("button", { name: /开启引导之旅/ }));
      expect(screen.getByRole("heading", { level: 1, name: "连接到你的 Host" })).toBeTruthy();
      expect(screen.getByText(/已连接到/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "添加远程 Host" })).toBeTruthy();

      // Step 3: Look & Companion shows Tablet preview and the surface translucency slider
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(screen.getByRole("heading", { level: 1, name: "调好氛围，认识你的伙伴" })).toBeTruthy();
      expect(within(tabletDialog).getByRole("slider", { name: "透明度" })).toBeTruthy();
      expect(screen.queryByText("界面缩放")).toBeNull();
      expect(tabletDialog.querySelector('[data-preview="tablet"]')).toBeTruthy();

      // Step 4: Typography & Reading Comfort shows Text Size & presets (no desktop zoom)
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(tabletDialog.dataset.step).toBe("typography");
      expect(screen.getByText("全局文字大小")).toBeTruthy();
      expect(screen.queryByText("界面缩放")).toBeNull();

      // Step 5: Navigation & Rail shows Tablet live layout showcase
      fireEvent.click(screen.getByRole("button", { name: /继续/ }));
      expect(tabletDialog.dataset.step).toBe("layout");
      expect(tabletDialog.querySelector(".ob-rpv-frame.is-tablet")).toBeTruthy();

      // Step 5: Ready shows Tablet hybrid gesture cards
      fireEvent.click(screen.getByRole("tab", { name: "准备就绪" }));
      expect(screen.getByText("触控与手势速览")).toBeTruthy();
      expect(screen.getByText("横滑打开侧栏")).toBeTruthy();
      expect(screen.queryByText("上下拖拽面板")).toBeNull();
      expect(screen.getByText("外接键盘自适应")).toBeTruthy();
      expect(tabletDialog.querySelector(".ob-tablet-keys")).toBeNull();

      // Attaching a hardware keyboard dynamically unlocks ⌘K shortcut chips on Tablet
      act(() => {
        setInputModalityForTest({ keyboardMode: "hardware" });
      });
      await waitFor(() => expect(tabletDialog.querySelector(".ob-tablet-keys")).toBeTruthy());
      expect(tabletDialog.querySelector(".ob-tablet-keys")?.textContent).toContain(formatChordText("⌘K"));
    } finally {
      setInputModalityForTest(prevModality);
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("embeds PairHostFlow in Mobile ConnectStep for multi-Host inspection and registration", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevModality = getInputModality();
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(baseClient, { reconnectDelayMs: 50 });

    const remoteSource: HostSourceSummary = {
      key: "host-remote-1",
      reference: "ref:host-remote-1",
      host: { id: "host-remote-1", name: "Studio Mac", kind: "remote", status: "online", version: "1.2.0" },
      name: "Studio Mac",
      alias: "My Studio",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate", "admin"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 10,
    };

    const emptyExecutors: never[] = [];
    const directory: HostDirectory = {
      add: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      connect: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      setAlias: vi.fn(async () => {}),
      recheck: vi.fn(async () => {}),
      commandOn: vi.fn() as unknown as HostDirectory["commandOn"],
      recoverOn: vi.fn(async () => null),
      executors: () => emptyExecutors,
      clientForHost: () => undefined,
      sourceForWorkspace: () => remoteSource,
      sourceForProject: () => remoteSource,
    };

    const origGetState = baseStore.getState.bind(baseStore);
    let lastBase: ReturnType<typeof baseStore.getState> | null = null;
    let lastWrapped: ReturnType<typeof baseStore.getState> | null = null;
    const store = {
      ...baseStore,
      directory,
      getState: () => {
        const cur = origGetState();
        if (cur === lastBase && lastWrapped) return lastWrapped;
        lastBase = cur;
        lastWrapped = { ...cur, hostSources: [remoteSource] };
        return lastWrapped;
      },
    };

    const sampleInv = {
      id: "inv-ob-1",
      code: "B".repeat(43),
      hostId: "host-new",
      dataEpoch: "epoch-1",
      publicKey: "MCowBQYDK2VwAyEAaaaa1111bbbb2222cccc3333dddd4444eeee5555",
      expiresAt: Date.now() + 600_000,
      routes: [{ kind: "lan" as const, origin: "https://192.168.1.99:4317" }],
    };
    const inspectedResult: InspectedInvitation = {
      invitation: sampleInv,
      preview: {
        id: sampleInv.id,
        hostId: sampleInv.hostId,
        name: "Lab Linux",
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["read", "operate"],
        paths: ["lan"],
        expiresAt: sampleInv.expiresAt,
      },
    };
    const inspectSpy = vi.fn(async () => inspectedResult);
    let finishPairing: (key: string) => void;
    const pairSpy = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finishPairing = resolve;
        }),
    );

    const mobileRemotePlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        inspect: inspectSpy,
        pair: pairSpy,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    try {
      setInputModalityForTest({ primaryPointer: "coarse", canHover: false, keyboardMode: "virtual" });
      setViewport(390, 844);
      render(<Workbench store={store} platform={mobileRemotePlatform} storageKey={null} synthetic />);
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));

      fireEvent.click(await screen.findByRole("button", { name: "开始引导" }));
      fireEvent.click(await screen.findByRole("button", { name: /开启引导之旅/ }));

      // Connected card respects custom alias and reveals embedded PairHostFlow on "添加远程 Host"
      expect(screen.getByText(/已连接到 My Studio/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "添加远程 Host" }));

      fireEvent.click(await screen.findByText("输入短码、粘贴邀请或导入文件"));
      fireEvent.click(screen.getByRole("tab", { name: "粘贴邀请码 / 文件" }));
      const inviteField = screen.getByLabelText("Host 邀请");
      fireEvent.change(inviteField, { target: { value: encodeHostInvitation(sampleInv) } });
      fireEvent.click(screen.getByRole("button", { name: "检查邀请" }));

      // Step 2 security review inside Onboarding ConnectStep
      await waitFor(() => expect(inspectSpy).toHaveBeenCalledTimes(1));
      expect(await screen.findByText("核对授权范围并命名本机")).toBeTruthy();
      expect(screen.getByText("AAAA · 1111 · BBBB · 2222")).toBeTruthy();

      const bridge = document.querySelector(".ob-bridge-art");
      expect(bridge?.getAttribute("data-signal")).toBe("connected");
      fireEvent.click(screen.getByRole("button", { name: "确认注册" }));
      await waitFor(() => expect(pairSpy).toHaveBeenCalledTimes(1));
      expect(bridge?.getAttribute("data-signal")).toBe("pairing");
      await act(async () => finishPairing("host-new"));
      expect(await screen.findByText("已配对「Lab Linux」")).toBeTruthy();
      expect(bridge?.getAttribute("data-signal")).toBe("connected");
    } finally {
      setInputModalityForTest(prevModality);
      setViewport(prevW, prevH);
      baseStore.stop();
      baseClient.dispose();
    }
  });

  it("adapts unpaired mobile onboarding across Welcome, Connect (Tailscale guide), Look (offline Companion jump), and Ready", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevModality = getInputModality();
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...baseClient,
      snapshot: async () => {
        throw new HostRequestError(401, "unauthorized", "需要配对");
      },
    };
    const store = createHostStore(client, { reconnectDelayMs: 5000 });
    const openExternalSpy = vi.fn();

    const mobilePlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      openExternal: openExternalSpy,
      device: { scanQrCode: vi.fn(async () => null) },
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    try {
      setInputModalityForTest({ primaryPointer: "coarse", canHover: false, keyboardMode: "virtual" });
      setViewport(390, 844);
      render(<Workbench store={store} platform={mobilePlatform} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("button", { name: "开始引导" }));

      const dialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      // Welcome: mobile companion explanation, tightly framed phone diorama, no dead local API key buttons
      expect(within(dialog).getByText("移动端如何工作")).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "登录 Ramulus 账号" })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "配置 API Key" })).toBeNull();
      expect(dialog.querySelector(".ob-hero-svg")?.getAttribute("viewBox")).toBe("102 14 256 260");

      // CSS contract: coarse-pointer min-height never stretches phone horizontal stepper dots into tall bars
      const onboardingCss = readFileSync(resolve(import.meta.dirname, "onboarding.css"), "utf8");
      expect(onboardingCss).toContain('.ob:not([data-profile="phone"]) .ob-step-pill');
      expect(onboardingCss).not.toMatch(/@media \(pointer: coarse\)[\s\S]*?\n {2}\.ob-step-pill \{/);

      // Connect: QR hero + Tailscale guide default tab + Tailscale download button
      fireEvent.click(within(dialog).getByRole("button", { name: /开启引导之旅/ }));
      expect(dialog.dataset.step).toBe("connect");
      expect(within(dialog).getByRole("button", { name: "扫码连接" })).toBeTruthy();
      expect(
        within(dialog)
          .getByRole("tab", { name: /Tailscale/ })
          .getAttribute("aria-selected"),
      ).toBe("true");
      fireEvent.click(within(dialog).getByRole("button", { name: "获取 Tailscale" }));
      expect(openExternalSpy).toHaveBeenCalledWith("https://tailscale.com/download");

      // Look: offline Companion notice includes quick jump back to Connect
      fireEvent.click(within(dialog).getByRole("tab", { name: "外观与伙伴" }));
      expect(dialog.dataset.step).toBe("look");
      fireEvent.click(within(dialog).getByRole("button", { name: /去连接 Host/ }));
      expect(dialog.dataset.step).toBe("connect");

      // Ready: hides desktop "添加本地文件夹", surfaces "连接电脑 Host" + "进入工作台"
      fireEvent.click(within(dialog).getByRole("tab", { name: "准备就绪" }));
      expect(dialog.dataset.step).toBe("ready");
      expect(within(dialog).queryByRole("button", { name: "添加本地文件夹" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "配置 API Key" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "管理执行器" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "连接电脑 Host" })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: /进入工作台/ })).toBeTruthy();
    } finally {
      setInputModalityForTest(prevModality);
      setViewport(prevW, prevH);
      store.stop();
      baseClient.dispose();
    }
  });

  it("includes the Connect step and truthful remote-workbench framing on Desktop /remote with 0 paired Hosts", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(baseClient, { reconnectDelayMs: 5000 });
    const origGetState = baseStore.getState.bind(baseStore);
    let lastBase: ReturnType<typeof origGetState> | null = null;
    let lastWrapped: ReturnType<typeof origGetState> | null = null;
    const store = {
      ...baseStore,
      getState: () => {
        const cur = origGetState();
        if (cur === lastBase && lastWrapped) return lastWrapped;
        lastBase = cur;
        lastWrapped = { ...cur, host: null, hostSources: [], connection: "reconnecting" as const };
        return lastWrapped;
      },
    };
    const remoteWebPlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "web",
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={remoteWebPlatform} storageKey={null} synthetic autoOnboard />);
      const dialog = await screen.findByRole("dialog", { name: "Ramulus 新手引导" });
      expect(within(dialog).getAllByRole("tab")).toHaveLength(6);
      expect(within(dialog).getByText("远程工作台 · 待连接 Host")).toBeTruthy();
      expect(within(dialog).getByText("远程工作台如何工作")).toBeTruthy();
      expect(within(dialog).queryByText("移动端如何工作")).toBeNull();

      // Advance to Connect step -> Desktop /remote renders Address + 8-char code quick connect cleanly
      fireEvent.click(within(dialog).getByRole("button", { name: /开启引导之旅/ }));
      expect(dialog.dataset.step).toBe("connect");
      expect(within(dialog).getByRole("tab", { name: /地址 \+ 8 位短码/ })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: /稍后再连/ })).toBeTruthy();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      baseClient.dispose();
    }
  });
});

describe("connection pairing helpers and PairingScreen", () => {
  it("extracts pairing codes from full URLs, deep links, relative paths, and raw codes", () => {
    expect(extractPairingCode("https://host.local:4317/pair#AbCdEfGh12345678")).toBe("AbCdEfGh12345678");
    expect(extractPairingCode("http://192.168.1.5:4317/pair/#code-99")).toBe("code-99");
    expect(extractPairingCode("ramulus://pair#deep-link-code")).toBe("deep-link-code");
    expect(extractPairingCode("/pair#rel-code-1234")).toBe("rel-code-1234");
    expect(extractPairingCode("#hash-only-code")).toBe("hash-only-code");
    expect(extractPairingCode("  AbCdEfGh12345678  ")).toBe("AbCdEfGh12345678");
    expect(extractPairingCode("https://host.local/pair#%ZZ")).toBeNull();
    expect(extractPairingCode("   ")).toBeNull();

    expect(extractInviteToken("ramulus-invite:abc_123-XYZ")).toBe("ramulus-invite:abc_123-XYZ");
    expect(extractInviteToken("ramulus://invite#abc_123-XYZ")).toBe("ramulus-invite:abc_123-XYZ");
    expect(extractInviteToken("plain-code")).toBeNull();
  });

  it("extracts full /pair#<code> URLs in PairingScreen and starts the deferred connection without reloading", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const pairMock = vi.fn(async () => {});
    const client: HostClient = { ...baseClient, pair: pairMock };
    const baseStore = createHostStore(client, { reconnectDelayMs: 5000 });
    const recheckMock = vi.fn(async () => {});
    const start = vi.fn(() => baseStore.start());
    const store = { ...baseStore, start, recheck: recheckMock };

    try {
      render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={store}>
            <PairingScreen />
          </HostProvider>
        </I18nProvider>,
      );

      const input = screen.getByLabelText("配对码");
      fireEvent.change(input, { target: { value: "https://mac.local:4317/pair#1234567890abcdef" } });
      fireEvent.click(screen.getByRole("button", { name: "配对" }));

      await waitFor(() => expect(pairMock).toHaveBeenCalledExactlyOnceWith("1234567890abcdef"));
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(recheckMock).not.toHaveBeenCalled();

      // Pairing again on a live connection revalidates the existing store.
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent(
        window,
        new CustomEvent("ramulus:deep-link", { detail: { pairCode: "ramulus://pair#fedcba0987654321" } }),
      );
      await waitFor(() => expect(pairMock).toHaveBeenCalledWith("fedcba0987654321"));
      await waitFor(() => expect(recheckMock).toHaveBeenCalledOnce());
    } finally {
      baseStore.stop();
      baseClient.dispose();
    }
  });
});
