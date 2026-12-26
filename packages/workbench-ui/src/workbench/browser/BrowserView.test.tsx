import {
  type BrowserVideoPlayback,
  createHostDirectoryStore,
  createHostStore,
  HostRequestError,
} from "@ramulus/client";
import { type BrowserCursorEvent, BrowserSession, buildBrowserActScript } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { type BrowserInspectionTarget, type WorkbenchBrowserAdapter, webPlatform } from "../../platform.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { Workbench } from "../../Workbench.tsx";
import { BrowserView } from "../lazy-surfaces.ts";
import { BrowserAgentCursor } from "./BrowserAgentCursor.tsx";
import { BrowserRemoteCanvas } from "./BrowserRemoteCanvas.tsx";
import { BrowserSurface } from "./BrowserSurface.tsx";
import { BrowserToolbar } from "./BrowserToolbar.tsx";
import type { BrowserSurfaceHandle } from "./types.ts";

afterEach(() => cleanup());

function mockRemoteCanvas() {
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
}

function makeMockAdapter(): WorkbenchBrowserAdapter {
  return {
    nativeWebview: false,
    discoverServers: vi.fn(async () => [
      {
        url: "http://127.0.0.1:4317",
        host: "127.0.0.1",
        port: 4317,
        process: "node",
        title: "Ramul",
        favicon: null,
        workspaceMatch: true,
      },
    ]),
    capturePage: vi.fn(async () => ({ dataUrl: "data:image/png;base64,AA==", width: 800, height: 600 })),
    copyImage: vi.fn(async () => {}),
    saveImage: vi.fn(async () => null),
    inspectAt: vi.fn(async () => null),
    sendWheel: vi.fn(async () => {}),
    setAppearance: vi.fn(async () => {}),
    devTools: vi.fn(async () => true),
    findInPage: vi.fn(async () => {}),
    stopFindInPage: vi.fn(async () => {}),
    importCookies: vi.fn(async () => ({ imported: 1, skipped: 0, errors: [] })),
    pickImportFile: vi.fn(async () => null),
    clearProfileData: vi.fn(async () => {}),
    listExtensions: vi.fn(async () => []),
    loadExtension: vi.fn(async () => null),
    removeExtension: vi.fn(async () => {}),
    onOpenTab: () => () => {},
    onFoundInPage: () => () => {},
  };
}

describe("BrowserView end-to-end interactions", () => {
  it.each([true, false])("binds only a local Desktop guest to the raw session ID (local=%s)", async (local) => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const session = await client.browser!.openSession({
      workspaceId: (await client.snapshot()).workspaces[0]!.id,
      name: "Review orders",
      url: "https://example.com/orders",
    });
    const store = createHostDirectoryStore(client, () => fetch);
    store.isLocalResource = () => local;
    const bindSession = vi.fn(async () => {});
    const browser = { ...makeMockAdapter(), nativeWebview: true, bindSession };
    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser }} storageKey={null} />,
    );
    try {
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: "Review orders" }), { key: "Enter" });
      await act(async () => BrowserView.preload());
      if (!local) {
        await waitFor(() => expect(container.querySelector(".wbb-remote-frame")).toBeTruthy());
        expect(container.querySelector(".wbb-webview")).toBeNull();
        expect(bindSession).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => expect(container.querySelector(".wbb-webview")).toBeTruthy());
      const view = container.querySelector(".wbb-webview")!;
      Object.assign(view, {
        getWebContentsId: () => 17,
        canGoBack: () => false,
        canGoForward: () => false,
        setZoomFactor: vi.fn(),
      });
      fireEvent(view, new Event("dom-ready"));
      await waitFor(() => expect(bindSession).toHaveBeenCalledWith(17, session.id));
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("captures the visible part of a target before a click detaches it without adding DOM nodes", () => {
    const button = document.createElement("button");
    document.body.append(button);
    button.getBoundingClientRect = () => new DOMRect(-20, 20, 100, 40);
    button.onclick = () => button.remove();
    button.id = "cursor-probe";
    const script = buildBrowserActScript({ selector: "#cursor-probe", op: "click" });
    const result = new Function(`return ${script}`)();
    expect(button.isConnected).toBe(false);
    expect(result.cursor).toEqual({ nx: 40 / innerWidth, ny: 40 / innerHeight });
    expect(document.querySelector(".wbb-agent-cursor")).toBeNull();
  });

  it("renders only the controlling lease, follows a new target and retires on timeout and takeover", async () => {
    const store = createHostStore(createFixtureClient({ script: false, latencyMs: 0 }));
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const session = BrowserSession.parse({
      id: "bs-test",
      workspaceId: null,
      agentId: null,
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      state: "agent_acting",
      controller: { kind: "agent", actorId: "a-1", leaseId: "bl-test", expiresAt: Date.now() + 60_000 },
    });
    let emit: (event: BrowserCursorEvent) => void = () => {};
    store.subscribeBrowserCursor = (sessionId, listener) => {
      expect(sessionId).toBe(session.id);
      emit = listener;
      return () => {};
    };
    const i18n = createI18n("en");
    const view = (current: BrowserSession) => (
      <I18nProvider i18n={i18n}>
        <HostProvider store={store}>
          <BrowserAgentCursor session={current} />
        </HostProvider>
      </I18nProvider>
    );
    const event: BrowserCursorEvent = {
      type: "browser.cursor",
      sessionId: session.id,
      leaseId: "bl-test",
      action: "click",
      label: "检查登录页",
      nx: 0.8,
      ny: 0.95,
    };
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(view(session));
      act(() => emit({ ...event, leaseId: "wrong" }));
      expect(container.textContent).toBe("");
      act(() => emit(event));
      expect(container.querySelector(".comp-agent-badge.is-left.is-above")?.textContent).toBe(event.label);
      expect(container.querySelector(".wbb-agent-click")).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(14_000);
      });
      act(() => emit({ ...event, action: "type", nx: 0.15 }));
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(container.querySelector<HTMLElement>(".wbb-agent-cursor")?.style.left).toBe("15%");
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(container.textContent).toBe("");
      act(() => emit(event));
      rerender(view({ ...session, controller: { ...session.controller, kind: "human" } }));
      expect(container.textContent).toBe("");
    } finally {
      vi.useRealTimers();
      store.stop();
    }
  });

  it("offers system sign-in only to the requesting guest without changing browser or desktop sessions", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const browser = client.browser!;
    const url = "https://example.test/signin";
    const session = await browser.openSession({
      workspaceId: (await client.snapshot()).workspaces[0]!.id,
      name: "Passkey test",
      url,
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    let hint: ((id: number) => void) | undefined;
    const adapter: WorkbenchBrowserAdapter = {
      ...makeMockAdapter(),
      nativeWebview: true,
      onPasskeyHint: (listener) => {
        hint = listener;
        return () => {
          hint = undefined;
        };
      },
    };
    const openExternal = vi.fn();
    const openDesktop = vi.spyOn(client.computer, "openSession");
    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser: adapter, openExternal }} storageKey={null} />,
    );
    try {
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: "Passkey test" }), { key: "Enter" });
      await act(async () => BrowserView.preload());
      await waitFor(() => expect(container.querySelector(".wbb-webview")).toBeTruthy());
      const view = container.querySelector(".wbb-webview")!;
      Object.assign(view, {
        getWebContentsId: () => 17,
        canGoBack: () => false,
        canGoForward: () => false,
        setZoomFactor: vi.fn(),
      });
      fireEvent(view, new Event("dom-ready"));
      await waitFor(() => expect(hint).toBeDefined());
      act(() => hint?.(18));
      expect(container.querySelector(".wbb-passkeys")).toBeNull();
      act(() => hint?.(17));
      expect(openExternal).not.toHaveBeenCalled();
      expect(openDesktop).not.toHaveBeenCalled();
      const notice = within(container.querySelector<HTMLElement>(".wbb-passkeys")!);
      fireEvent.click(notice.getByRole("button", { name: "在系统浏览器中打开" }));
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
      fireEvent.click(notice.getByRole("button", { name: "关闭" }));
      expect(container.querySelector(".wbb-passkeys")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "浏览器菜单" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "通行密钥登录" }));
      await waitFor(() => expect(container.querySelector(".wbb-passkeys")).toBeTruthy());
      expect(container.querySelector(".wbb-webview")).toBe(view);
      expect(store.getState().browserSessions?.find((page) => page.id === session.id)?.url).toBe(url);
      expect(openDesktop).not.toHaveBeenCalled();
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("retains an existing Host session URL when its title changes before the first local tab edit", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const browser = client.browser!;
    const snapshot = await client.snapshot();
    const url = "https://example.com/live";
    const session = await browser.openSession({
      workspaceId: snapshot.workspaces[0]!.id,
      name: "Existing browser",
      url,
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    try {
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: "Existing browser" }), { key: "Enter" });
      // Join the tab's lazy import before starting the DOM assertion deadline.
      await act(async () => BrowserView.preload());
      const omnibox = await waitFor(() => {
        const input = container.querySelector<HTMLInputElement>(".wbb-omnibox-input");
        if (!input) throw new Error("Expected the existing browser tab to open");
        return input;
      });
      expect(omnibox.value).toBe(url);

      await act(async () => {
        await browser.syncState(session.id, { title: "Updated page title" });
      });

      await waitFor(() => {
        expect(store.getState().browserSessions?.find((item) => item.id === session.id)?.title).toBe(
          "Updated page title",
        );
        expect(omnibox.value).toBe(url);
        expect(container.querySelector('.wb-browser[data-has-page="true"]')).toBeTruthy();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it.each(["iframe", "webview"])(
    "dismisses browser lists when focus enters the %s without a parent click",
    async (tag) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const store = createHostStore(client, { reconnectDelayMs: 50 });
      const browser = { ...makeMockAdapter(), nativeWebview: tag === "webview" };
      const { container } = render(
        <Workbench store={store} platform={{ ...webPlatform(), browser }} storageKey={null} synthetic />,
      );
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s/ }));
        const input = await screen.findByRole("combobox", { name: "搜索或输入网址" });
        fireEvent.change(input, { target: { value: "http://localhost:5173" } });
        fireEvent.submit(input.closest("form")!);
        const page = await waitFor(() => {
          const el = container.querySelector<HTMLElement>(`.wbb-${tag}`);
          if (!el) throw new Error("Expected embedded page");
          return el;
        });
        page.tabIndex = 0;
        const enterPage = () => {
          act(() => page.focus());
          if (tag === "iframe") fireEvent(window, new Event("blur"));
          expect(document.activeElement).toBe(page);
        };
        const menu = screen.getByRole("button", { name: "浏览器菜单" });
        menu.focus();
        fireEvent.click(menu);
        fireEvent(window, new Event("blur"));
        expect(document.querySelector(".wbb-menu")).toBeTruthy();
        enterPage();
        expect(document.querySelector(".wbb-menu")).toBeNull();

        act(() => input.focus());
        expect(input.getAttribute("aria-expanded")).toBe("true");
        enterPage();
        expect(input.getAttribute("aria-expanded")).toBe("false");
      } finally {
        store.stop();
        client.dispose();
      }
    },
  );

  it("opens a browser tab, discovers workspace servers, navigates, toggles capture dock, and opens the overflow menu", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const adapter = makeMockAdapter();

    const openExternal = vi.fn();
    render(
      <Workbench
        store={store}
        platform={{ ...webPlatform(), browser: adapter, openExternal }}
        storageKey={null}
        synthetic
      />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open a new Browser tab via the pane "+" menu
    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));
    await act(async () => BrowserView.preload());

    // Start page shows discovered workspace servers & Import browser data button
    expect(await screen.findByRole("button", { name: /127\.0\.0\.1:5173/ }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: /127\.0\.0\.1:5173/ }).textContent).toContain("Ramulus Workbench");
    expect(screen.getByRole("button", { name: "导入浏览器数据" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择浏览器" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在默认浏览器中打开" })).toBeNull();

    // Navigate via clicking the workspace server row
    fireEvent.click(screen.getByRole("button", { name: /127\.0\.0\.1:5173/ }));
    const omnibox = screen.getByRole("combobox", { name: "搜索或输入网址" }) as HTMLInputElement;
    await waitFor(() => expect(omnibox.value).toBe("http://127.0.0.1:5173"), { timeout: 5000 });

    fireEvent.click(screen.getByRole("button", { name: "在默认浏览器中打开" }));
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "在外部浏览器打开" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(omnibox.value));

    // Toggle Grab capture dock from toolbar button
    const grabToggle = screen.getByRole("button", { name: "抓取页面元素" });
    fireEvent.click(grabToggle);
    expect(await screen.findByRole("button", { name: "抓取" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "画笔" })).toBeTruthy();

    // Switch to Annotate mode and close the dock
    fireEvent.click(screen.getByRole("button", { name: "批注" }));
    expect(screen.getByText("点击元素或框选区域添加批注")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭工具条" }));
    expect(screen.queryByRole("button", { name: "批注" })).toBeNull();

    // Open the overflow menu (•••) and inspect inline Zoom + submenus
    fireEvent.click(screen.getByRole("button", { name: "浏览器菜单" }));
    expect(await screen.findByText("导入 Cookies…")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getAllByText("110%").length).toBeGreaterThanOrEqual(2);

    // Navigate into Appearance submenu
    fireEvent.click(screen.getByRole("menuitem", { name: /外观配色/ }));
    expect(await screen.findByRole("menuitemradio", { name: "深色" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "深色" }));

    // Open Import Cookies dialog from menu
    fireEvent.click(screen.getByRole("button", { name: "浏览器菜单" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "导入 Cookies…" }));
    const area = await screen.findByPlaceholderText(/粘贴导出的 JSON Cookies/);
    fireEvent.change(area, { target: { value: '[{"name":"sid","value":"123","domain":"example.com"}]' } });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    await waitFor(() => expect(adapter.importCookies).toHaveBeenCalledOnce());

    // Open docked DevTools directly from toolbar button, switch Console/Network tabs & dock position, evaluate JS
    const dtBtn = screen.getByRole("button", { name: "打开浏览器开发者工具" });
    fireEvent.click(dtBtn);
    expect(await screen.findByRole("tab", { name: /控制台/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /网络/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "停靠到右侧" }));
    const evalInput = screen.getByLabelText("输入 JavaScript 表达式并回车执行…");
    fireEvent.change(evalInput, { target: { value: "document.title" } });
    fireEvent.submit(evalInput.closest("form") as HTMLFormElement);
    expect(await screen.findByText("document.title")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /网络/ }));
    expect(await screen.findByText(/\/api\/preview\/metrics/)).toBeTruthy();
    const closeDtBtns = screen.getAllByRole("button", { name: "关闭浏览器开发者工具" });
    fireEvent.click(closeDtBtns[closeDtBtns.length - 1] as HTMLButtonElement);
    expect(screen.queryByRole("tab", { name: /控制台/ })).toBeNull();

    store.stop();
    client.dispose();
  });

  async function openLocalImportStartPage() {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const importFromLocalBrowser = vi.fn(async () => ({
      cookiesImported: 12,
      cookiesSkipped: 1,
      bookmarks: [{ url: "https://linear.app", title: "Linear" }],
      warnings: [],
      error: null,
    }));
    const adapter: WorkbenchBrowserAdapter = {
      ...makeMockAdapter(),
      nativeWebview: true,
      detectLocalBrowsers: vi.fn(async () => [
        {
          id: "chrome" as const,
          name: "Google Chrome",
          family: "chromium" as const,
          requiresKeychain: true,
          profiles: [
            {
              id: "Default",
              name: "Personal",
              email: "me@example.com",
              hasCookies: true,
              hasBookmarks: true,
              bookmarkCount: 8,
            },
            {
              id: "Profile 1",
              name: "Work",
              email: "me@acme.dev",
              hasCookies: true,
              hasBookmarks: true,
              bookmarkCount: 3,
            },
          ],
        },
        {
          id: "arc" as const,
          name: "Arc",
          family: "chromium" as const,
          requiresKeychain: true,
          profiles: [{ id: "Default", name: "Default", hasCookies: true, hasBookmarks: false }],
        },
      ]),
      importFromLocalBrowser,
    };

    render(<Workbench store={store} platform={{ ...webPlatform(), browser: adapter }} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));
    const choose = await screen.findByRole("button", { name: "选择浏览器" }, { timeout: 5000 });
    expect(adapter.detectLocalBrowsers).not.toHaveBeenCalled();
    return { client, store, choose, adapter, importFromLocalBrowser };
  }

  it("keeps the guide after cancellation or invalid input and retires it on a scoped import", async () => {
    const { client, store, choose, importFromLocalBrowser } = await openLocalImportStartPage();
    try {
      fireEvent.click(choose);
      fireEvent.click(await screen.findByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "选择浏览器" }));
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.click(await dialog.findByRole("radio", { name: /Arc/ }));
      fireEvent.click(dialog.getByRole("radio", { name: /Google Chrome/ }));
      expect(dialog.getByRole("switch", { name: "书签" }).getAttribute("aria-checked")).toBe("false");
      const input = dialog.getByRole("textbox", { name: "指定域名" });
      const submit = dialog.getByRole("button", { name: "从 Google Chrome 导入" });
      fireEvent.click(submit);
      expect(importFromLocalBrowser).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute("aria-describedby")).toBe(dialog.getByRole("alert").id);
      fireEvent.change(input, { target: { value: "example.test" } });
      expect(dialog.queryByRole("alert")).toBeNull();
      fireEvent.click(submit);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(importFromLocalBrowser).toHaveBeenCalledWith({
        browserId: "chrome",
        sourceProfileId: "Default",
        targetProfileId: "default",
        importCookies: true,
        importBookmarks: false,
        domains: ["example.test"],
      });
      expect(screen.queryByRole("button", { name: "选择浏览器" })).toBeNull();
      expect(screen.getByRole("button", { name: "导入浏览器数据" })).toBeTruthy();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("keeps the guide available when the browser has no matching cookies", async () => {
    const { client, store, choose, importFromLocalBrowser } = await openLocalImportStartPage();
    try {
      importFromLocalBrowser.mockResolvedValueOnce({
        cookiesImported: 0,
        cookiesSkipped: 0,
        bookmarks: [],
        warnings: [],
        error: null,
      });
      fireEvent.click(choose);
      const dialog = within(await screen.findByRole("dialog"));
      const input = await dialog.findByRole("textbox", { name: "指定域名" });
      fireEvent.change(input, { target: { value: "example.test" } });
      fireEvent.click(dialog.getByRole("button", { name: "从 Google Chrome 导入" }));
      expect((await dialog.findByRole("alert")).textContent).toContain("没有可导入的有效数据");
      fireEvent.click(dialog.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByRole("button", { name: "选择浏览器" })).toBeTruthy();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("keeps general import and its original defaults available after dismissing the guide", async () => {
    const { client, store, adapter, importFromLocalBrowser } = await openLocalImportStartPage();
    fireEvent.click(screen.getByRole("button", { name: "不再提示" }));
    expect(adapter.detectLocalBrowsers).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "选择浏览器" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "导入浏览器数据" }));

    // Auto-detected browsers & profiles appear as guided option cards
    const importDlg = screen.getByRole("dialog");
    expect(await within(importDlg).findByRole("radio", { name: /Google Chrome/ })).toBeTruthy();
    expect(within(importDlg).getByRole("radio", { name: /Arc/ })).toBeTruthy();
    fireEvent.click(within(importDlg).getByRole("button", { name: /Work/ }));
    fireEvent.click(within(importDlg).getByRole("button", { name: "从 Google Chrome 导入" }));

    await waitFor(() =>
      expect(importFromLocalBrowser).toHaveBeenCalledWith(
        expect.objectContaining({
          browserId: "chrome",
          sourceProfileId: "Profile 1",
          targetProfileId: "default",
          importCookies: true,
          importBookmarks: true,
        }),
      ),
    );

    store.stop();
    client.dispose();
  });

  it("immediately copies element details on Grab click-lock and DOM ancestor walk by default, and honors disabling the setting", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const childEl = {
      tagName: "button",
      id: "",
      classes: ["companion-list-add-btn"],
      selector: "button.companion-list-add-btn",
      role: "button",
      ariaLabel: "",
      text: "创建新 Companion",
      outerHtml: '<button class="companion-list-add-btn">创建新 Companion</button>',
      rect: { x: 10, y: 293, width: 276, height: 36 },
      styles: {
        fontFamily: "system-ui",
        fontSize: "12px",
        fontWeight: "500",
        color: "rgb(95, 90, 117)",
        backgroundColor: "transparent",
        display: "flex",
        padding: "0px 10px",
        borderRadius: "12px",
      },
      ancestors: [
        { selector: "button.companion-list-add-btn", tagName: "button" },
        { selector: "div.companion-list", tagName: "div" },
      ],
      depth: 0,
    };
    const parentEl = {
      ...childEl,
      tagName: "div",
      classes: ["companion-list"],
      selector: "div.companion-list",
      text: "Companion list",
      outerHtml: '<div class="companion-list">...</div>',
      rect: { x: 0, y: 80, width: 296, height: 420 },
      depth: 1,
    };
    const copyText = vi.fn(async (_text: string) => {});
    const inspectAt = vi.fn(async (_gid: number, target: BrowserInspectionTarget) =>
      "depth" in target && target.depth === 1 ? parentEl : childEl,
    );
    const adapter: WorkbenchBrowserAdapter = {
      ...makeMockAdapter(),
      nativeWebview: true,
      copyText,
      inspectAt,
      measureLocked: vi.fn(async () => childEl.rect),
    };

    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser: adapter }} storageKey={null} synthetic />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));
    await waitFor(
      () => {
        const btn = screen.getByRole("button", { name: /127\.0\.0\.1:5173/ });
        expect(btn.isConnected).toBe(true);
        expect(btn.textContent).toContain("Ramulus Workbench");
      },
      { timeout: 5000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /127\.0\.0\.1:5173/ }));
    const omnibox = screen.getByRole("combobox", { name: "搜索或输入网址" }) as HTMLInputElement;
    await waitFor(() => expect(omnibox.value).toBe("http://127.0.0.1:5173"), { timeout: 5000 });

    const wv = await waitFor(() => {
      const node = container.querySelector(".wbb-webview") as (HTMLElement & Record<string, unknown>) | null;
      if (!node)
        throw new Error(
          `Expected .wbb-webview; wbb-body=${container.querySelector(".wbb-body")?.innerHTML.slice(0, 300)}`,
        );
      return node;
    });
    wv.getWebContentsId = () => 77;
    wv.getURL = () => "http://127.0.0.1:4317/";
    wv.getTitle = () => "Ramulus";
    wv.canGoBack = () => false;
    wv.canGoForward = () => false;
    wv.setZoomFactor = () => {};
    wv.dispatchEvent(new Event("dom-ready"));

    fireEvent.click(screen.getByRole("button", { name: "抓取页面元素" }));
    const hitSurface = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".wbb-hit-surface");
      if (!el) throw new Error("Expected grab hit surface");
      return el;
    });

    // Clicking an element locks it AND immediately copies details to clipboard.
    fireEvent.pointerDown(hitSurface, { button: 0, clientX: 40, clientY: 60 });
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
    expect(copyText.mock.calls[0]?.[0]).toContain("Selector: button.companion-list-add-btn");
    expect(await screen.findByText("已复制元素 button.companion-list-add-btn 的信息")).toBeTruthy();

    // Stepping up the DOM with ArrowUp immediately copies the ancestor element too.
    fireEvent.keyDown(hitSurface, { key: "ArrowUp" });
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(2));
    expect(copyText.mock.calls[1]?.[0]).toContain("Selector: div.companion-list");
    expect(await screen.findByText("已复制元素 div.companion-list 的信息")).toBeTruthy();

    // Turning off "抓取选中时自动复制" in Browser Settings disables automatic copy on lock while keeping manual copy working.
    fireEvent.click(screen.getByRole("button", { name: "浏览器菜单" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /浏览器设置/ }));
    const settingsDialog = await screen.findByRole("dialog", { name: "浏览器设置" });
    const autoCopySwitch = within(settingsDialog).getByRole("switch", { name: "抓取选中时自动复制" });
    expect(autoCopySwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(autoCopySwitch);
    expect(autoCopySwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "浏览器设置" })).toBeNull());

    copyText.mockClear();
    fireEvent.pointerDown(hitSurface, { button: 0, clientX: 45, clientY: 65 });
    await waitFor(() => expect(inspectAt).toHaveBeenCalledTimes(3));
    expect(copyText).not.toHaveBeenCalled();

    // Manual C shortcut still copies the locked element.
    fireEvent.keyDown(hitSurface, { key: "c" });
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));

    store.stop();
    client.dispose();
  });

  it("preserves actively typed omnibox text during background SPA route updates while still syncing unfocused or clean-focused address bar", () => {
    const i18n = createI18n("en");
    const inputRef = createRef<HTMLInputElement>();
    const noop = () => {};
    const baseProps = {
      url: "https://example.com/a",
      favicon: null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      captureMode: "off" as const,
      zoom: 1,
      viewportLabel: null,
      servers: [],
      searchEngine: "google" as const,
      focusInputRef: inputRef,
      onBack: noop,
      onForward: noop,
      onReload: noop,
      onStop: noop,
      onNavigateInput: noop,
      onNavigateUrl: noop,
      onToggleCapture: noop,
      onOpenMenu: noop,
      onResetZoom: noop,
      onResetViewport: noop,
    };

    const ui = createUiStore(null);
    const { rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <BrowserToolbar {...baseProps} />
        </UiContext.Provider>
      </I18nProvider>,
    );

    const input = screen.getByRole("combobox", { name: "Search or enter URL" }) as HTMLInputElement;
    // Focus without typing (e.g. Start Page auto-focus) -> URL update still syncs cleanly.
    input.focus();
    fireEvent.focus(input);
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <BrowserToolbar {...baseProps} url="https://example.com/b" />
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(input.value).toBe("https://example.com/b");

    // Focus AND actively type -> background SPA redirect must NOT wipe the user's in-progress draft!
    input.focus();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "localhost:30" } });
    expect(input.value).toBe("localhost:30");

    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <BrowserToolbar {...baseProps} url="https://example.com/b?tab=feed" />
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(input.value).toBe("localhost:30");
  });

  it("renders streamed frames onto BrowserRemoteCanvas <canvas> without per-frame React re-renders and coalesces non-passive wheel input", async () => {
    const context = mockRemoteCanvas();
    const i18n = createI18n("en");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(client, { reconnectDelayMs: 50 });
    const sentInputs: unknown[] = [];
    let frameHandler:
      | ((frame: { mime: string; dataBase64?: string; jpeg?: Uint8Array; width: number; height: number }) => void)
      | null = null;

    const fakeShell = {
      platform: webPlatform(),
      host: {
        client: {
          browser: {
            connectStream: (_sid: string, cbs: { onFrame?: typeof frameHandler; onReady?: () => void }) => {
              frameHandler = cbs.onFrame ?? null;
              cbs.onReady?.();
              return {
                sendInput: async (action: unknown) => {
                  sentInputs.push(action);
                },
                close: () => {},
              };
            },
            takeControl: async () => ({ id: "lease-1" }),
            releaseControl: async () => {},
          },
        },
      },
      overlays: { toast: () => {} },
    };

    const origBitmap = globalThis.createImageBitmap;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1280, height: 800, close: closeSpy })),
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushRaf = () => {
      for (const cb of rafQueue.splice(0, rafQueue.length)) cb(performance.now());
    };

    let renders = 0;
    try {
      const { container } = render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <ShellContext.Provider value={fakeShell as never}>
              <Profiler
                id="remote-canvas"
                onRender={() => {
                  renders += 1;
                }}
              >
                <BrowserRemoteCanvas
                  session={
                    {
                      id: "br-remote-1",
                      workspaceId: "ws-1",
                      agentId: null,
                      ownerKind: "user",
                      name: null,
                      customTitle: null,
                      lifecycle: "workspace",
                      url: "https://example.com",
                      title: "Example",
                      favicon: null,
                      profileId: "default",
                      viewport: "responsive",
                      customViewport: null,
                      rotated: false,
                      zoom: 1,
                      appearance: "system",
                      state: "ready",
                      backend: "headless_cdp",
                      loading: false,
                      canGoBack: false,
                      canGoForward: false,
                      audible: false,
                      muted: false,
                      consoleErrorCount: 0,
                      networkErrorCount: 0,
                      lastError: null,
                      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
                      handoff: null,
                      createdAt: 1,
                      updatedAt: 1,
                    } as never
                  }
                />
              </Profiler>
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // Push 1st frame -> flips hasFrame once and sizes <canvas>
      await act(async () => {
        frameHandler?.({ mime: "image/jpeg", jpeg: new Uint8Array([102, 49]), width: 1280, height: 800 });
        await Promise.resolve();
        flushRaf();
      });
      const canvas = container.querySelector<HTMLCanvasElement>("canvas.wbb-remote-frame")!;
      expect(canvas).toBeTruthy();
      expect(canvas.dataset.ready).toBe("true");
      expect(canvas.width).toBe(1280);
      expect(canvas.height).toBe(800);

      // Push 10 subsequent frames -> ZERO additional React re-renders!
      const rendersAfterFirstFrame = renders;
      const burstClock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 100);
      const decodedBeforeBurst = vi.mocked(createImageBitmap).mock.calls.length;
      try {
        await act(async () => {
          for (let i = 0; i < 10; i++) {
            frameHandler?.({ mime: "image/jpeg", jpeg: new Uint8Array([i]), width: 1280, height: 800 });
            await Promise.resolve();
          }
          expect(vi.mocked(createImageBitmap).mock.calls.length - decodedBeforeBurst).toBe(1);
          flushRaf();
          await Promise.resolve();
        });
        const decoded = vi.mocked(createImageBitmap).mock.calls.slice(decodedBeforeBurst);
        expect(decoded).toHaveLength(2);
        expect(new Uint8Array(await (decoded[1]![0] as Blob).arrayBuffer())).toEqual(new Uint8Array([9]));
      } finally {
        burstClock.mockRestore();
      }
      await act(async () => {
        for (let i = 2; i <= 11; i += 1) {
          frameHandler?.({ mime: "image/jpeg", dataBase64: btoa(`f${i}`), width: 1280, height: 800 });
          await Promise.resolve();
          flushRaf();
        }
      });
      expect(renders).toBe(rendersAfterFirstFrame);
      expect(closeSpy).toHaveBeenCalled();

      // Native non-passive wheel coalesces multiple rapid deltas into 1 wheel action per rAF and calls preventDefault()
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: 1280,
        height: 800,
        right: 1280,
        bottom: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
      const stage = container.querySelector<HTMLElement>(".wbb-remote-stage")!;
      const makeWheel = (dy: number, x = 640, y = 400) => {
        const ev = new WheelEvent("wheel", { deltaX: 0, deltaY: dy, cancelable: true });
        Object.defineProperty(ev, "clientX", { value: x });
        Object.defineProperty(ev, "clientY", { value: y });
        return ev;
      };
      const ev1 = makeWheel(30);
      const ev2 = makeWheel(45);
      stage.dispatchEvent(ev1);
      stage.dispatchEvent(ev2);
      expect(ev1.defaultPrevented).toBe(true);
      expect(ev2.defaultPrevented).toBe(true);
      expect(sentInputs).toHaveLength(0);
      flushRaf();
      expect(sentInputs).toHaveLength(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(sentInputs).toEqual([{ kind: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 75 }]);
      const finger = (clientY: number) => ({ clientX: 640, clientY, identifier: 77 });
      expect(stage.getAttribute("data-gesture-lock")).toBe("all");
      for (const moves of [[], [350, 300, 250], [380, 350, 300, 250, 400]]) {
        sentInputs.length = 0;
        fireEvent.touchStart(stage, { touches: [finger(400)] });
        for (const y of moves) {
          fireEvent.touchMove(stage, { touches: [finger(y)] });
          flushRaf();
          await Promise.resolve();
        }
        fireEvent.touchEnd(stage, { touches: [], changedTouches: [finger(moves.at(-1) ?? 400)] });
        flushRaf();
        await Promise.resolve();
        expect(sentInputs).toEqual(
          moves.length
            ? moves.map(() => expect.objectContaining({ kind: "wheel" }))
            : [expect.objectContaining({ kind: "click" })],
        );
      }
      sentInputs.length = 0;
      fireEvent.touchStart(stage, { touches: [finger(400)] });
      fireEvent.touchCancel(stage, { touches: [], changedTouches: [finger(400)] });
      fireEvent.touchStart(stage, { touches: [finger(400), finger(500)] });
      fireEvent.touchEnd(stage, { touches: [finger(400)], changedTouches: [finger(500)] });
      fireEvent.touchEnd(stage, { touches: [], changedTouches: [finger(400)] });
      flushRaf();
      expect(sentInputs).toEqual([]);
      // A portrait destination letterboxes the landscape image. Ignore the
      // margin, then map a quarter-height wheel event in the actual picture.
      vi.mocked(canvas.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 640, 800));
      const margin = makeWheel(20, 320, 150);
      stage.dispatchEvent(margin);
      expect(margin.defaultPrevented).toBe(false);
      stage.dispatchEvent(makeWheel(20, 320, 300));
      flushRaf();
      expect(sentInputs).toEqual([{ kind: "wheel", nx: 0.5, ny: 0.25, deltaX: 0, deltaY: 20 }]);
    } finally {
      hostStore.stop();
      client.dispose();
      context.mockRestore();
      vi.stubGlobal("createImageBitmap", origBitmap);
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
    }
  });

  it("ignores stale Host syncState echoes of a recent local URL after rapid A -> B navigation so the webview never jumps backwards", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const adapter: WorkbenchBrowserAdapter = {
      ...makeMockAdapter(),
      nativeWebview: true,
    };

    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser: adapter }} storageKey={null} synthetic />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open a Host-backed Browser tab so Host <-> Renderer sync is active.
    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));

    const omnibox = await waitFor(() => screen.getByRole("combobox", { name: "搜索或输入网址" }) as HTMLInputElement);

    // Navigate locally to URL A.
    fireEvent.focus(omnibox);
    fireEvent.change(omnibox, { target: { value: "https://example.com/page-a" } });
    fireEvent.submit(omnibox.closest("form") as HTMLFormElement);
    await waitFor(() => expect(omnibox.value).toBe("https://example.com/page-a"));

    const wv = await waitFor(() => {
      const node = container.querySelector(".wbb-webview") as (HTMLElement & Record<string, unknown>) | null;
      if (!node) throw new Error("Expected .wbb-webview");
      return node;
    });
    const loadUrlSpy = vi.fn(async () => {});
    wv.getWebContentsId = () => 91;
    wv.getURL = () => "https://example.com/page-a";
    wv.getTitle = () => "Page A";
    wv.canGoBack = () => false;
    wv.canGoForward = () => false;
    wv.setZoomFactor = () => {};
    wv.loadURL = loadUrlSpy;
    wv.dispatchEvent(new Event("dom-ready"));

    // User immediately clicks a link inside the page to URL B before Host echoes A.
    const navB = new Event("did-navigate") as Event & { url: string };
    navB.url = "https://example.com/page-b";
    wv.getURL = () => "https://example.com/page-b";
    wv.dispatchEvent(navB);
    await waitFor(() => expect(omnibox.value).toBe("https://example.com/page-b"));

    fireEvent(
      wv,
      Object.assign(new Event("did-navigate-in-page"), {
        url: "https://example.com/embed#section",
        isMainFrame: false,
      }),
    );
    expect(omnibox.value).toBe("https://example.com/page-b");
    loadUrlSpy.mockClear();

    // Now simulate a stale Host SSE echo arriving with URL A (controller=none, not agent-driven).
    const sessions = store.getState().browserSessions ?? [];
    const sess = sessions[sessions.length - 1];
    expect(sess).toBeTruthy();
    await act(async () => {
      await client.browser?.syncState(sess!.id, {
        url: "https://example.com/page-a",
        title: "Page A",
      });
    });

    // BrowserView MUST stay on Page B and NEVER call loadURL("https://example.com/page-a")!
    expect(loadUrlSpy).not.toHaveBeenCalledWith("https://example.com/page-a");
    expect(omnibox.value).toBe("https://example.com/page-b");

    // Genuine external navigation to a brand-new URL C IS still honored cleanly.
    await act(async () => {
      await client.browser?.syncState(sess!.id, {
        url: "https://example.com/page-c",
        title: "Page C",
      });
    });
    await waitFor(() => expect(loadUrlSpy).toHaveBeenCalledWith("https://example.com/page-c"));
    expect(omnibox.value).toBe("https://example.com/page-c");

    store.stop();
    client.dispose();
  });

  it("BrowserRemoteCanvas switches between H.264, WebRTC and still images only after paint", async () => {
    const context = mockRemoteCanvas();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(client, { reconnectDelayMs: 50 });
    const i18n = createI18n("en");
    let streamCbs: {
      onFrame: (frame: Record<string, unknown>) => void;
      onVideoTrack: (playback: BrowserVideoPlayback) => void;
      onStreamMode?: (info: { mode: "still_jpeg" | "dynamic_h264"; fps: number }) => void;
    } | null = null;
    const sendCapabilities = vi.fn();
    const fakeShell = {
      platform: webPlatform(),
      host: {
        client: {
          ...client,
          browser: {
            ...client.browser,
            connectStream: (_id: string, cbs: typeof streamCbs) => {
              streamCbs = cbs;
              return {
                sendInput: vi.fn(async () => {}),
                sendCapabilities,
                navigate: vi.fn(),
                back: vi.fn(),
                forward: vi.fn(),
                reload: vi.fn(),
                close: vi.fn(),
              };
            },
          },
        },
      },
      overlays: { toast: vi.fn() },
    };

    const vfClose = vi.fn();
    const bmpClose = vi.fn();
    let decodedCount = 0;
    let failDecode: (() => void) | undefined;
    const origVD = globalThis.VideoDecoder;
    const origChunk = globalThis.EncodedVideoChunk;
    const origBitmap = globalThis.createImageBitmap;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;

    class FakeVideoDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      private readonly onOut: (vf: unknown) => void;
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor(init: { output: (vf: unknown) => void; error: () => void }) {
        this.onOut = init.output;
        failDecode = init.error;
      }
      configure() {
        this.state = "configured";
      }
      decode() {
        decodedCount += 1;
        this.onOut({ displayWidth: 1280, displayHeight: 720, codedWidth: 1280, codedHeight: 720, close: vfClose });
      }
      close() {
        this.state = "closed";
      }
    }
    class FakeEncodedVideoChunk {
      init: unknown;
      constructor(init: unknown) {
        this.init = init;
      }
    }

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1280, height: 720, close: bmpClose })),
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushRaf = () => {
      for (const cb of rafQueue.splice(0, rafQueue.length)) cb(performance.now());
    };

    try {
      const { container } = render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <ShellContext.Provider value={fakeShell as never}>
              <BrowserRemoteCanvas
                session={
                  {
                    id: "br-h264-1",
                    workspaceId: "ws-1",
                    agentId: null,
                    ownerKind: "user",
                    name: null,
                    customTitle: null,
                    lifecycle: "workspace",
                    url: "https://example.com",
                    title: "Example",
                    favicon: null,
                    profileId: "default",
                    viewport: "responsive",
                    customViewport: null,
                    rotated: false,
                    zoom: 1,
                    appearance: "system",
                    state: "ready",
                    backend: "headless_cdp",
                    loading: false,
                    canGoBack: false,
                    canGoForward: false,
                    audible: false,
                    muted: false,
                    consoleErrorCount: 0,
                    networkErrorCount: 0,
                    lastError: null,
                    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
                    handoff: null,
                    createdAt: 1,
                    updatedAt: 1,
                  } as never
                }
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      await waitFor(() => expect(sendCapabilities).toHaveBeenCalledWith({ h264: true }));

      act(() => streamCbs?.onStreamMode?.({ mode: "dynamic_h264", fps: 60 }));
      expect(container.querySelector('[data-testid="browser-stream-codec"]')).toBeNull();

      // 1. Escalate to H.264 video stream: decodes IDR + delta and lights up subtle H.264 badge
      await act(async () => {
        streamCbs?.onStreamMode?.({ mode: "dynamic_h264", fps: 60 });
        streamCbs?.onFrame({
          mime: "video/h264",
          h264: new Uint8Array([0, 0, 0, 1, 0x65, 0x88]),
          isKeyframe: true,
          width: 1280,
          height: 720,
          viewportWidth: 1280,
          viewportHeight: 720,
          timestamp: 100,
        });
        flushRaf();
      });

      const canvas = container.querySelector<HTMLCanvasElement>("canvas.wbb-remote-frame")!;
      expect(canvas.dataset.ready).toBe("true");
      expect(canvas.dataset.streamMode).toBe("dynamic_h264");
      expect(container.querySelector('[data-testid="browser-stream-codec"]')?.textContent).toBe("H.264");
      expect(decodedCount).toBe(1);
      expect(vfClose).toHaveBeenCalledTimes(1);
      const staleError = failDecode;

      const lifetime = new AbortController();
      const presented = vi.fn();
      const failed = vi.fn();
      const video = document.createElement("video");
      let draw!: () => void;
      const cancel = vi.fn();
      Object.defineProperties(video, {
        srcObject: { value: null, writable: true },
        videoWidth: { value: 640 },
        videoHeight: { value: 360 },
        play: { value: async () => {} },
        pause: { value: vi.fn() },
        requestVideoFrameCallback: {
          value: (callback: () => void) => {
            draw = callback;
            return 1;
          },
        },
        cancelVideoFrameCallback: { value: cancel },
      });
      const originalStream = globalThis.MediaStream;
      const createElement = vi.spyOn(document, "createElement").mockReturnValueOnce(video);
      vi.stubGlobal("MediaStream", class {});
      try {
        act(() =>
          streamCbs?.onVideoTrack({
            track: {} as MediaStreamTrack,
            width: 1280,
            height: 720,
            signal: lifetime.signal,
            presented,
            failed,
          }),
        );
        expect(presented).not.toHaveBeenCalled();
        expect(canvas.dataset.streamMode).toBe("dynamic_h264");
        act(() => draw());
        expect(canvas.dataset.streamMode).toBe("webrtc");
        expect(canvas.style.aspectRatio).toBe("1280 / 720");
        expect(canvas.width).toBe(640);
        expect(presented).toHaveBeenCalledOnce();
        expect(failed).not.toHaveBeenCalled();
      } finally {
        lifetime.abort();
        createElement.mockRestore();
        vi.stubGlobal("MediaStream", originalStream);
      }
      expect(cancel).toHaveBeenCalledWith(1);
      expect(video.srcObject).toBeNull();

      // 2. De-escalate to crisp static JPEG settle frame on the exact same canvas (zero blanking)
      await act(async () => {
        streamCbs?.onFrame({
          mime: "image/jpeg",
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          width: 1280,
          height: 720,
          viewportWidth: 1280,
          viewportHeight: 720,
          timestamp: 500,
        });
        await Promise.resolve();
        flushRaf();
      });
      expect(canvas.dataset.ready).toBe("true");
      expect(canvas.dataset.streamMode).toBe("still_jpeg");
      expect(container.querySelector('[data-testid="browser-stream-codec"]')).toBeNull();
      expect(bmpClose).toHaveBeenCalledTimes(1);
      act(() => draw());
      expect(presented).toHaveBeenCalledOnce();
      expect(canvas.dataset.streamMode).toBe("still_jpeg");
      act(() => staleError?.());
      expect(sendCapabilities).toHaveBeenCalledOnce();
      await act(async () => {
        streamCbs?.onFrame({
          mime: "video/h264",
          h264: new Uint8Array([0, 0, 0, 1, 0x65]),
          isKeyframe: true,
          width: 1280,
          height: 720,
          timestamp: 700,
        });
        failDecode?.();
        failDecode?.();
        flushRaf();
      });
      expect(sendCapabilities).toHaveBeenCalledTimes(2);
      expect(sendCapabilities).toHaveBeenLastCalledWith({ h264: false });
      expect(canvas.dataset.streamMode).toBe("still_jpeg");
      expect(vfClose).toHaveBeenCalledTimes(2);
    } finally {
      hostStore.stop();
      client.dispose();
      context.mockRestore();
      vi.stubGlobal("VideoDecoder", origVD);
      vi.stubGlobal("EncodedVideoChunk", origChunk);
      vi.stubGlobal("createImageBitmap", origBitmap);
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
    }
  });

  it("BrowserSurface deduplicates trailing-slash equivalent URLs and ignores subframe & SPA pushState loading events", () => {
    const i18n = createI18n("en");
    const onStateChange = vi.fn();
    const surfaceRef = createRef<BrowserSurfaceHandle>();
    const adapter: WorkbenchBrowserAdapter = { ...makeMockAdapter(), nativeWebview: true };

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <BrowserSurface
          ref={surfaceRef}
          url="http://127.0.0.1:5173"
          profileId="default"
          zoom={1}
          appearance="system"
          viewportDims={null}
          viewportKind="responsive"
          adapter={adapter}
          onScaleChange={() => {}}
          onStateChange={onStateChange}
          onLoadError={() => {}}
          onOpenExternal={() => {}}
          onGoStart={() => {}}
        />
      </I18nProvider>,
    );

    const wv = container.querySelector(".wbb-webview") as HTMLElement & Record<string, unknown>;
    expect(wv).toBeTruthy();
    const loadUrlSpy = vi.fn(async () => {});
    const reloadSpy = vi.fn();
    wv.getWebContentsId = () => 101;
    wv.getURL = () => "http://127.0.0.1:5173/";
    wv.canGoBack = () => false;
    wv.canGoForward = () => false;
    wv.setZoomFactor = () => {};
    wv.loadURL = loadUrlSpy;
    wv.reload = reloadSpy;
    wv.dispatchEvent(new Event("dom-ready"));
    onStateChange.mockClear();

    // 1. Trailing-slash equivalent URL prop update or imperative navigate must NOT call loadURL!
    rerender(
      <I18nProvider i18n={i18n}>
        <BrowserSurface
          ref={surfaceRef}
          url="http://127.0.0.1:5173/"
          profileId="default"
          zoom={1}
          appearance="system"
          viewportDims={null}
          viewportKind="responsive"
          adapter={adapter}
          onScaleChange={() => {}}
          onStateChange={onStateChange}
          onLoadError={() => {}}
          onOpenExternal={() => {}}
          onGoStart={() => {}}
        />
      </I18nProvider>,
    );
    surfaceRef.current?.navigate("http://127.0.0.1:5173");
    expect(loadUrlSpy).not.toHaveBeenCalled();

    // 2. Subframe <iframe> navigation, SPA pushState (isInPlace), and legacy did-start-loading must NOT flash loading=true.
    wv.dispatchEvent(
      Object.assign(new Event("did-start-navigation"), {
        url: "https://ads.example.com/frame",
        isMainFrame: false,
        isInPlace: false,
      }),
    );
    wv.dispatchEvent(
      Object.assign(new Event("did-start-navigation"), {
        url: "http://127.0.0.1:5173/dashboard",
        isMainFrame: true,
        isInPlace: true,
      }),
    );
    wv.dispatchEvent(new Event("did-start-loading"));
    expect(onStateChange.mock.calls.some(([patch]) => (patch as { loading?: boolean }).loading === true)).toBe(false);

    // 3. Real top-level navigation sets loading=true, and did-finish-load clears loading=false.
    wv.dispatchEvent(
      Object.assign(new Event("did-start-navigation"), {
        url: "http://127.0.0.1:5173/settings",
        isMainFrame: true,
        isInPlace: false,
      }),
    );
    expect(onStateChange).toHaveBeenCalledWith({ loading: true });
    onStateChange.mockClear();

    wv.dispatchEvent(new Event("did-finish-load"));
    expect(onStateChange).toHaveBeenCalledWith({ loading: false });
    onStateChange.mockClear();

    // 4. Imperative reload sets loading=true immediately and calls wv.reload().
    surfaceRef.current?.reload(false);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(onStateChange).toHaveBeenCalledWith({ loading: true });
  });

  it("keeps live <webview> mounted across transient Host disconnects, cross-tab activeProfileId changes, and >5s stale syncState echoes", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const adapter: WorkbenchBrowserAdapter = { ...makeMockAdapter(), nativeWebview: true };

    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser: adapter }} storageKey={null} synthetic />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Create a Host session with an initial URL without writing local uiStore.browsers[tabKey] first.
    const sess = await client.browser?.openSession({
      workspaceId: store.getState().workspaces[0]!.id,
      url: "http://127.0.0.1:5173",
      lazy: true,
      profileId: "default",
    });
    expect(sess).toBeTruthy();

    // Open that browser tab via UI by clicking new browser or opening through Host session list.
    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));
    const omnibox = await waitFor(() => screen.getByRole("combobox", { name: "搜索或输入网址" }) as HTMLInputElement);
    fireEvent.focus(omnibox);
    fireEvent.change(omnibox, { target: { value: "http://127.0.0.1:5173" } });
    fireEvent.submit(omnibox.closest("form") as HTMLFormElement);

    const wv = await waitFor(() => {
      const node = container.querySelector(".wbb-webview") as (HTMLElement & Record<string, unknown>) | null;
      if (!node) throw new Error("Expected .wbb-webview");
      return node;
    });
    const loadUrlSpy = vi.fn(async () => {});
    wv.getWebContentsId = () => 111;
    wv.getURL = () => "http://127.0.0.1:5173/";
    wv.canGoBack = () => false;
    wv.canGoForward = () => false;
    wv.setZoomFactor = () => {};
    wv.loadURL = loadUrlSpy;
    wv.dispatchEvent(new Event("dom-ready"));

    // Navigate locally from A (127.0.0.1:5173) to B (127.0.0.1:5173/page-b).
    const navB = Object.assign(new Event("did-navigate"), { url: "http://127.0.0.1:5173/page-b", isMainFrame: true });
    wv.getURL = () => "http://127.0.0.1:5173/page-b";
    wv.dispatchEvent(navB);
    await waitFor(() => expect(omnibox.value).toBe("http://127.0.0.1:5173/page-b"));
    loadUrlSpy.mockClear();

    // Advance Date.now() by 10 seconds (> old 5s TTL, within new 30s TTL) and emit trailing-slash Host echo for A.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    const activeSessions = store.getState().browserSessions ?? [];
    const currentSess = activeSessions[activeSessions.length - 1]!;
    await act(async () => {
      await client.browser?.syncState(currentSess.id, { url: "http://127.0.0.1:5173/", title: "Home" });
    });
    expect(loadUrlSpy).not.toHaveBeenCalled();
    expect(omnibox.value).toBe("http://127.0.0.1:5173/page-b");
    expect(container.querySelector(".wbb-webview")).toBe(wv);

    nowSpy.mockRestore();
    store.stop();
    client.dispose();
  });

  it("shares the Host profile list across browser tabs and revalidates after invalidation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const browser = client.browser!;
    const list = vi.spyOn(browser, "listProfiles").mockResolvedValue([]);
    const workspaceId = (await client.snapshot()).workspaces[0]!.id;
    const page = { workspaceId, url: "https://example.com/", lazy: true };
    const first = await browser.openSession({ ...page, name: "Preview A" });
    const second = await browser.openSession({ ...page, name: "Preview B" });
    const platform = { ...webPlatform(), browser: { ...makeMockAdapter(), nativeWebview: true } };
    const { container } = render(<Workbench store={store} platform={platform} storageKey={null} />);
    try {
      const open = async ({ name, id }: BrowserSession) => {
        fireEvent.keyDown(await screen.findByRole("treeitem", { name: name! }), { key: "Enter" });
        await waitFor(() => {
          expect(container.querySelector(`[data-tab-panel="browser:${id}"]:not([inert]) .wbb-webview`)).toBeTruthy();
        });
      };
      await open(first);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await open(second);
      await open(first);
      expect(list).toHaveBeenCalledTimes(1);
      act(() => store.resources.invalidate("browser:profiles:", { hard: true }));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("waits for a restored session before discovering servers and still handles local workspace keys", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client);
    const ui = createUiStore(null);
    const browser = { ...makeMockAdapter(), nativeWebview: true };
    const discover = vi.spyOn(client, "discoverDevServers").mockResolvedValue([]);
    const shell = { ui, host, platform: { ...webPlatform(), browser }, overlays: {} };
    const view = (tabKey: string) => (
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>
            <ShellContext.Provider value={shell as never}>
              <BrowserView tabKey={tabKey} paneId="p1" />
            </ShellContext.Provider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
    try {
      await host.start();
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const { rerender } = render(view("browser:br-pending"));
      await screen.findByRole("combobox");
      expect(discover).not.toHaveBeenCalled();
      expect(browser.discoverServers).not.toHaveBeenCalled();
      const ws = host.getState().workspaces[0]!.id;
      rerender(view(`browser:${ws}:local`));
      await waitFor(() => expect(discover).toHaveBeenCalledWith(ws));
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("retains unstored Host-backed BrowserView webview across transient Host session absence and cross-tab profile changes", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(client, { reconnectDelayMs: 50 });
    const i18n = createI18n("en");
    const ui = createUiStore(null);
    const adapter: WorkbenchBrowserAdapter = { ...makeMockAdapter(), nativeWebview: true };

    await hostStore.start();
    await waitFor(() => expect(hostStore.getState().connection).toBe("live"));
    const sess = await client.browser!.openSession({
      workspaceId: hostStore.getState().workspaces[0]!.id,
      url: "https://example.com/live",
      lazy: true,
      profileId: "default",
    });
    const tabKey = `browser:${sess.id}`;
    const fakeShell = {
      ui,
      host: hostStore,
      platform: { ...webPlatform(), browser: adapter },
      overlays: { toast: () => {}, menu: () => () => {}, dialog: () => () => {}, confirm: async () => false },
      synthetic: false,
      openTab: () => {},
      scope: () => "workbench@w1",
      group: () => ({ root: { kind: "pane", id: "p1", tabs: [tabKey], act: 0 }, focus: "p1" }),
      updateGroup: () => {},
    };

    try {
      const { container } = render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={fakeShell as never}>
                <BrowserView tabKey={tabKey} paneId="p1" />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      const origWv = await waitFor(() => {
        const el = container.querySelector(".wbb-webview") as HTMLElement | null;
        if (!el) throw new Error("Expected .wbb-webview");
        return el;
      });
      expect(origWv.getAttribute("partition")).toBe("persist:ramulus-browser-default");

      // 1. Switching global activeProfileId in another tab must NOT remount this tab's <webview>.
      act(() => {
        ui.getState().set((s) => ({
          browserData: { ...s.browserData, activeProfileId: "work" },
        }));
      });
      expect(container.querySelector(".wbb-webview")).toBe(origWv);
      expect(origWv.getAttribute("partition")).toBe("persist:ramulus-browser-default");

      // 2. Transient Host session disappearance (e.g. reconnect) must NOT tear down <webview> to StartPage.
      await act(async () => {
        await client.browser!.closeSession(sess.id);
      });
      await waitFor(() => expect(hostStore.getState().browserSessions?.find((b) => b.id === sess.id)).toBeUndefined());
      expect(container.querySelector(".wbb-webview")).toBe(origWv);
      expect(origWv.isConnected).toBe(true);
    } finally {
      hostStore.stop();
      client.dispose();
    }
  });

  it("BrowserRemoteCanvas holds the last painted frame across hide/reveal and auto-reconnects on transient close", async () => {
    const context = mockRemoteCanvas();
    vi.useFakeTimers();
    const i18n = createI18n("en");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(client, { reconnectDelayMs: 50 });
    let connectCount = 0;
    let latestCbs: {
      onReady?: () => void;
      onReconnecting?: () => void;
      onFrame?: (frame: { mime: string; jpeg?: Uint8Array; width: number; height: number }) => void;
      onClose?: () => void;
    } | null = null;
    const sentInputs: unknown[] = [];

    const fakeShell = {
      platform: webPlatform(),
      host: {
        client: {
          browser: {
            connectStream: (_sid: string, cbs: NonNullable<typeof latestCbs>) => {
              connectCount += 1;
              if (connectCount === 4) throw new HostRequestError(404, "host_resource_missing", "Host is restoring");
              latestCbs = cbs;
              return {
                sendInput: async (action: unknown) => {
                  sentInputs.push(action);
                },
                close: () => {},
              };
            },
            takeControl: async () => ({ id: "lease-1" }),
            releaseControl: async () => {},
          },
        },
      },
      overlays: { toast: () => {} },
    };

    const origBitmap = globalThis.createImageBitmap;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1280, height: 800, close: vi.fn() })),
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushRaf = () => {
      for (const cb of rafQueue.splice(0, rafQueue.length)) cb(performance.now());
    };

    const session = {
      id: "br-holdover-1",
      workspaceId: "ws-1",
      agentId: null,
      ownerKind: "user",
      name: null,
      customTitle: null,
      lifecycle: "workspace",
      url: "https://example.com",
      title: "Example",
      favicon: null,
      profileId: "default",
      viewport: "responsive",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "ready",
      backend: "headless_cdp",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: null,
      createdAt: 1,
      updatedAt: 1,
    } as never;

    try {
      const renderTree = (hidden: boolean) => (
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <ShellContext.Provider value={fakeShell as never}>
              <BrowserRemoteCanvas session={session} hidden={hidden} />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>
      );

      const { container, rerender } = render(renderTree(false));
      expect(connectCount).toBe(1);

      await act(async () => {
        latestCbs?.onReady?.();
        latestCbs?.onFrame?.({ mime: "image/jpeg", jpeg: new Uint8Array([1, 2]), width: 1280, height: 800 });
        await Promise.resolve();
        flushRaf();
      });
      const canvas = container.querySelector<HTMLCanvasElement>("canvas.wbb-remote-frame")!;
      expect(canvas.dataset.ready).toBe("true");

      // 1. Hiding and unhiding keeps data-ready="true" (zero blank loading screen flash!).
      rerender(renderTree(true));
      expect(canvas.dataset.ready).toBe("true");
      rerender(renderTree(false));
      expect(canvas.dataset.ready).toBe("true");
      expect(connectCount).toBe(2);

      const stage = container.querySelector<HTMLElement>(".wbb-remote-stage")!;
      await act(async () => {
        latestCbs?.onReady?.();
        fireEvent.keyDown(stage, { key: "Enter" });
        latestCbs?.onFrame?.({ mime: "image/jpeg", jpeg: new Uint8Array([3]), width: 1280, height: 800 });
        await Promise.resolve();
        fireEvent.keyDown(stage, { key: "Enter" });
      });
      expect(sentInputs).toHaveLength(0);
      expect(container.querySelector(".wbb-remote-pill.is-live")).toBeNull();
      act(flushRaf);
      expect(container.querySelector(".wbb-remote-pill.is-live")).toBeTruthy();
      await act(async () => {
        fireEvent.keyDown(stage, { key: "Enter" });
      });
      expect(sentInputs).toHaveLength(1);
      sentInputs.length = 0;

      await act(async () => {
        latestCbs?.onReconnecting?.();
        fireEvent.keyDown(stage, { key: "Enter" });
      });
      expect(sentInputs).toHaveLength(0);
      expect(canvas.dataset.ready).toBe("true");
      expect(container.querySelector(".wbb-remote-pill.is-live")).toBeNull();
      await act(async () => {
        latestCbs?.onFrame?.({ mime: "image/jpeg", jpeg: new Uint8Array([4]), width: 1280, height: 800 });
        await Promise.resolve();
        flushRaf();
      });
      expect(container.querySelector(".wbb-remote-pill.is-live")).toBeTruthy();

      // 2. Transient onClose holds the last frame and automatically retries after 800ms backoff.
      act(() => {
        latestCbs?.onClose?.();
      });
      expect(canvas.dataset.ready).toBe("true");
      // Input while disconnected (holding stale frame) is ignored.
      fireEvent.keyDown(stage, { key: "Enter" });
      expect(sentInputs).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(850);
      });
      expect(connectCount).toBe(3);
      expect(canvas.dataset.ready).toBe("true");

      // 3. Exhaust remaining retries (attempts 2 & 3 + final close) -> surfaces compact Retry button in bar.
      act(() => {
        latestCbs?.onClose?.();
      });
      act(() => {
        vi.advanceTimersByTime(1650);
      });
      expect(connectCount).toBe(4);
      expect(canvas.dataset.ready).toBe("true");
      // A synchronous directory miss retains the frame and schedules its own retry.
      act(() => {
        vi.advanceTimersByTime(3250);
      });
      expect(connectCount).toBe(5);
      act(() => {
        latestCbs?.onClose?.();
      });
      expect(canvas.dataset.ready).toBe("true");
      expect(
        within(container.querySelector<HTMLElement>(".wbb-remote-bar")!).getByRole("button", { name: "Retry" }),
      ).toBeTruthy();
    } finally {
      context.mockRestore();
      vi.useRealTimers();
      hostStore.stop();
      client.dispose();
      vi.stubGlobal("createImageBitmap", origBitmap);
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
    }
  });

  it("KeepAliveStage pins scopes holding open Browser tabs across >4 destination switches and marks data-has-browser", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const adapter: WorkbenchBrowserAdapter = { ...makeMockAdapter(), nativeWebview: true };

    const { container } = render(
      <Workbench store={store} platform={{ ...webPlatform(), browser: adapter }} storageKey={null} synthetic />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open a Browser tab in Workbench and navigate so a live <webview> is mounted.
    fireEvent.click(await screen.findByRole("button", { name: "新建标签" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^浏览器\s+(?:⌥⌘T|Ctrl\+Alt\+T)/ }));
    const omnibox = await waitFor(() => screen.getByRole("combobox", { name: "搜索或输入网址" }) as HTMLInputElement);
    fireEvent.focus(omnibox);
    fireEvent.change(omnibox, { target: { value: "https://example.com/keepalive" } });
    fireEvent.submit(omnibox.closest("form") as HTMLFormElement);

    const origWv = await waitFor(() => {
      const node = container.querySelector(".wbb-webview") as HTMLElement | null;
      if (!node) throw new Error("Expected .wbb-webview");
      return node;
    });
    const wbScope = origWv.closest<HTMLElement>("[data-stage-scope]")!;
    expect(wbScope).toBeTruthy();
    expect(wbScope.dataset.hasBrowser).toBe("true");

    // Switch through 5 other top-level destinations via the rail buttons (Plans, Spec, Library, History, Computer).
    for (const label of ["定时计划", "规格", "库", "历史", "电脑"]) {
      const btn = screen.queryByRole("button", { name: label });
      if (btn) fireEvent.click(btn);
    }

    // Workbench scope with its live <webview> must STILL remain mounted (pinned by KeepAliveStage)!
    expect(origWv.isConnected).toBe(true);
    expect(wbScope.dataset.hasBrowser).toBe("true");

    store.stop();
    client.dispose();
  });
});
