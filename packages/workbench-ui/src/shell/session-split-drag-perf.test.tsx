// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Profiler, StrictMode, useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerCanvas } from "../computer/ComputerCanvas.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createGroup, dropKey, moveTab, panes, splitWith, swapSplitChildren } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { BrowserDevToolsPanel } from "../workbench/browser/BrowserDevToolsPanel.tsx";
import { BrowserSurface } from "../workbench/browser/BrowserSurface.tsx";
import HtmlPreview from "../workbench/preview/HtmlPreview.tsx";
import { createShellApi } from "./api.ts";
import { ShellContext } from "./context.ts";
import { beginShellResize, isShellResizing } from "./resize-phase.ts";
import { Stage } from "./Stage.tsx";
import { animateTabPanelReveal } from "./stage-motion.ts";
import { TAB_DRAG_TYPE } from "./TreeRow.tsx";
import type { DestDef } from "./types.ts";

function stubOverlays(): Overlays {
  const noop = () => () => {};
  return {
    popover: noop,
    menu: noop,
    dialog: noop,
    confirm: async () => false,
    toast: () => {},
    closeAll: () => {},
    hasOverlay: () => false,
  };
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  const full = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(full as DOMRect);
  return full;
}

describe("Session split-drag performance, webview shielding, cross-pane preservation, and resize freeze", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    document.documentElement.classList.remove(
      "tab-dragging",
      "touch-dragging",
      "stage-drag-active",
      "is-shell-resizing",
    );
  });

  it("enforces CSS shielding for webview/iframe during drag, removes universal .tab-dragging *, and removes hardcoded browser backdrop-filter blurs", () => {
    const baseCss = readFileSync(resolve(import.meta.dirname, "../styles/base.css"), "utf8");
    const shellCss = readFileSync(resolve(import.meta.dirname, "../styles/shell.css"), "utf8");
    const browserCss = readFileSync(resolve(import.meta.dirname, "../workbench/browser/browser.css"), "utf8");

    // Webviews & iframes must not swallow pointer/drag events during tab drag, touch drag, or HTML5 sidebar drag.
    expect(shellCss).toContain(":root:is(.tab-dragging, .touch-dragging, .stage-drag-active)");
    expect(shellCss).toContain(":is(iframe, .wbb-webview, .wbb-dt-webview, .wbb-iframe, [partition])");
    expect(shellCss).toContain(':root.is-shell-resizing [data-resize-frozen="true"]');

    // Drag states pause expensive GPU blur without universal descendant style invalidation,
    // and outrank base.css non-native `:root:not(...)[data-appearance]` specificity.
    expect(shellCss).not.toContain(".tab-dragging *");
    expect(shellCss).toMatch(/:root\.tab-dragging,\s*\n:root\.stage-drag-active,\s*\n:root\.is-shell-resizing/);
    expect(baseCss).toMatch(
      /:root:is\(\.tab-dragging,\s*\.stage-drag-active,\s*\.is-shell-resizing\)\s*\{[\s\S]*?--glass-blur:\s*none !important;/,
    );

    // Drop zone transitions stay GPU-composited (no left/top/width/height layout transitions).
    const dropZoneBlock = /\.drop-zone\s*\{[\s\S]*?\n\}/.exec(shellCss)?.[0] ?? "";
    expect(dropZoneBlock).not.toMatch(/\b(left|top|width|height)\s+var\(/);

    // Remote browser bar & IME pill must use theme blur tokens so resize/drag pause disables them cleanly.
    expect(browserCss).not.toMatch(/backdrop-filter:\s*blur\(/);

    // Keep-alive inactive Browser panels must keep their layout box (content-visibility: visible) so
    // switching back to a Browser tab never triggers an OOPIF layout collapse/jump.
    expect(shellCss).toMatch(
      /\.pane-body\s*>\s*\[data-tab-panel\^="browser:"\]\[data-inactive="true"\]\s*\{[\s\S]*?content-visibility:\s*visible;/,
    );

    // Flat-pane overlay layout slots must occupy CSS Grid tracks (`display: block`) so `.divider` stays on the 6px gap track.
    expect(shellCss).toMatch(/\.grp-layout\s+\.pane-slot\s*\{[\s\S]*?display:\s*block;/);

    // Co-Pilot drawer must slide via GPU-composited transform and never animate margin-right across webview frames.
    expect(browserCss).not.toMatch(
      /\.wbb-body\s*>\s*:not\(\.wbb-copilot-drawer\)\s*\{[\s\S]*?transition:\s*margin-right/,
    );
    expect(browserCss).toMatch(/\.wbb-copilot-drawer\s*\{[\s\S]*?transform:\s*translate3d\(100%,\s*0,\s*0\);/);

    // Tab reveal motion must skip WAAPI opacity animation on embedded Browser webview panels to prevent Viz RenderPass flicker.
    const hostPanel = document.createElement("div");
    const fakeWv = document.createElement("webview");
    fakeWv.className = "wbb-webview";
    hostPanel.appendChild(fakeWv);
    const animateSpy = vi.fn();
    hostPanel.animate = animateSpy as unknown as HTMLElement["animate"];
    animateTabPanelReveal(hostPanel);
    expect(animateSpy).not.toHaveBeenCalled();
  });

  it("keeps <webview src> frozen across in-page SPA navigations so React never triggers duplicate Electron loadURL jumps", () => {
    const i18n = createI18n("en");
    const nativeMockAdapter = {
      nativeWebview: true,
      setGuestVisibility: vi.fn(async () => {}),
    } as unknown as Parameters<typeof BrowserSurface>[0]["adapter"];
    const onStateChange = vi.fn();

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <BrowserSurface
          url="https://example.com/start"
          profileId="default"
          zoom={1}
          appearance="dark"
          viewportDims={null}
          viewportKind="responsive"
          adapter={nativeMockAdapter}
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
    expect(wv.getAttribute("src")).toBe("https://example.com/start");
    expect(container.querySelector(".wbb-stage")?.getAttribute("data-appearance")).toBe("dark");

    const setAttrSpy = vi.spyOn(wv, "setAttribute");
    // Simulate SPA route push (`did-navigate-in-page`) followed by parent passing the new `url` prop back down.
    const navEv = new Event("did-navigate-in-page") as Event & { url: string; isMainFrame: boolean };
    navEv.url = "https://example.com/docs#section-2";
    navEv.isMainFrame = true;
    wv.canGoBack = () => true;
    wv.canGoForward = () => false;
    wv.dispatchEvent(navEv);

    rerender(
      <I18nProvider i18n={i18n}>
        <BrowserSurface
          url="https://example.com/docs#section-2"
          profileId="default"
          zoom={1}
          appearance="dark"
          viewportDims={null}
          viewportKind="responsive"
          adapter={nativeMockAdapter}
          onScaleChange={() => {}}
          onStateChange={onStateChange}
          onLoadError={() => {}}
          onOpenExternal={() => {}}
          onGoStart={() => {}}
        />
      </I18nProvider>,
    );

    // React must NEVER mutate the `src` DOM attribute on the mounted <webview>!
    expect(setAttrSpy.mock.calls.filter(([name]) => name === "src")).toHaveLength(0);
    expect(wv.getAttribute("src")).toBe("https://example.com/start");
  });

  function createTrackedStage(tabs: string[], onRender = () => {}) {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    ui.getState().set(() => ({
      ws: "ws-1",
      onboarded: true,
      groups: {
        "workbench@ws-1": createGroup(tabs, "p1"),
      },
    }));
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);

    const mounts = new Map<string, number>();
    const unmounts = new Map<string, number>();
    const seenPaneByKey = new Map<string, string[]>();

    function TrackedTab({ tabKey, paneId }: { tabKey: string; paneId: string }) {
      const keyRef = useRef(tabKey);
      useEffect(() => {
        const k = keyRef.current;
        mounts.set(k, (mounts.get(k) ?? 0) + 1);
        return () => {
          unmounts.set(k, (unmounts.get(k) ?? 0) + 1);
        };
      }, []);
      const list = seenPaneByKey.get(tabKey) ?? [];
      if (list[list.length - 1] !== paneId) {
        list.push(paneId);
        seenPaneByKey.set(tabKey, list);
      }
      return (
        <div className="tracked-session" data-tracked-key={tabKey} data-tracked-pane={paneId}>
          {tabKey.startsWith("browser:") ? <div className="wbb-webview" /> : null}
        </div>
      );
    }

    const prefetch = vi.fn();
    const wbDest: DestDef = {
      id: "workbench",
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      tabs: {
        prefetch,
        seed: () => ["agent:a1"],
        useInfo: (key) => ({ title: key }),
        Render: ({ tabKey, paneId }) => <TrackedTab tabKey={tabKey} paneId={paneId} />,
        bodyFlex: () => true,
      },
    };
    const singleDest = (id: DestDef["id"]): DestDef => ({
      id,
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      Single: () => null,
    });
    const dests: Record<DestDef["id"], DestDef> = {
      workbench: wbDest,
      computer: singleDest("computer"),
      companion: singleDest("companion"),
      history: singleDest("history"),
      plans: singleDest("plans"),
      spec: singleDest("spec"),
      library: singleDest("library"),
    };
    const api = createShellApi({
      ui,
      host,
      overlays: stubOverlays(),
      platform: webPlatform(),
      dests,
      t,
      actions: createWorkbenchActions,
    });

    const stage = (hidden: boolean) => (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>
            <ShellContext.Provider value={api}>
              <Profiler id="stage" onRender={onRender}>
                <Stage dest={wbDest} hidden={hidden} />
              </Profiler>
            </ShellContext.Provider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
    return { api, host, client, stage, mounts, unmounts, seenPaneByKey, prefetch };
  }

  it("skips outgoing idle layouts and keeps a returning file at full opacity", () => {
    const { host, client, stage, unmounts, prefetch } = createTrackedStage(["agent:a", "file:book.pdf"]);
    try {
      render(stage(false));
      const select = (key: string) => {
        const tab = document.querySelector(`.tab[data-key="${key}"]`)!;
        fireEvent.pointerDown(tab, { pointerId: 2, pointerType: "mouse", button: 0 });
        fireEvent.pointerUp(tab, { pointerId: 2, pointerType: "mouse", button: 0 });
        fireEvent.click(tab);
      };
      select("file:book.pdf");
      expect(prefetch).toHaveBeenCalledOnce();
      const file = document.querySelector<HTMLElement>('[data-tab-panel="file:book.pdf"]')!;
      const animate = vi.fn();
      file.animate = animate;
      select("agent:a");
      expect(file.querySelector("[data-tab-keyframes]")).toBeNull();
      expect(file.hasAttribute("inert")).toBe(true);
      select("file:book.pdf");
      expect(prefetch).toHaveBeenCalledOnce();
      expect(file.hasAttribute("inert")).toBe(false);
      expect(animate).not.toHaveBeenCalled();
      expect(unmounts.size).toBe(0);

      // Allow a style pass to pause running keyframes before skipping their subtree.
      const content = file.querySelector(".tracked-session")!;
      content.dispatchEvent(new Event("animationstart", { bubbles: true }));
      content.dispatchEvent(new Event("animationstart", { bubbles: true }));
      content.dispatchEvent(new Event("animationcancel", { bubbles: true }));
      select("agent:a");
      expect(content.getAttribute("data-tab-keyframes")).toBe("1");
      select("file:book.pdf");
      content.dispatchEvent(new Event("animationend", { bubbles: true }));
      expect(file.querySelector("[data-tab-keyframes]")).toBeNull();
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("moves warm tabs between populated panes and merges without carrying live layout boxes across containers", () => {
    const keys = ["agent:a", "agent:b", "agent:c", "agent:d"];
    const { api, host, client, stage, unmounts } = createTrackedStage(keys);
    try {
      render(stage(false));
      for (const key of keys) fireEvent.click(document.querySelector(`.tab[data-key="${key}"]`)!);
      const panel = (key: string) => document.querySelector<HTMLElement>(`[data-tab-panel="${key}"]`)!;
      const original = keys.map(panel);
      act(() => api.updateGroup((g) => splitWith(g, "agent:b", "left", "p1", (prefix) => `${prefix}2`)));
      const left = panel("agent:b").parentElement!;
      const right = panel("agent:d").parentElement!;
      const embedded = document.createElement("iframe");
      embedded.srcdoc = "<p>Preview</p>";
      panel("agent:b").appendChild(embedded);

      // happy-dom cannot reproduce Blink's layout crash. Observe what the two panes
      // ask the engine to move, including the layout state before each atomic move.
      const moves: string[] = [];
      const readStyle = vi.spyOn(window, "getComputedStyle");
      for (const body of [left, right]) {
        body.moveBefore = (node, before) => {
          const child = node as HTMLElement;
          moves.push(`${child.dataset.tabPanel}:${child.style.display}`);
          body.insertBefore(child, before);
        };
      }
      act(() => api.updateGroup((g) => moveTab(g, "agent:c", "p1", "p2")));
      expect(panel("agent:c").parentElement).toBe(left);
      expect(moves).toEqual([]);
      act(() => api.collapsePane("p2"));
      expect(moves).toEqual(["agent:b:none"]);
      expect(readStyle).toHaveBeenCalledWith(panel("agent:b"));
      expect(embedded.isConnected).toBe(true);
      expect(unmounts.size).toBe(0);
      expect(right.querySelectorAll("[data-tab-panel]:not([data-inactive])")).toHaveLength(1);
      for (const child of original) {
        expect(panel(child.dataset.tabPanel!)).toBe(child);
        expect(child.parentElement).toBe(right);
        expect(child.style.display).toBe("flex");
      }
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("uses the release point over a file editor and keeps composer drops out of pane moves", () => {
    const { api, host, client, stage } = createTrackedStage(["agent:a"]);
    try {
      render(stage(false));
      act(() => api.updateGroup((g) => splitWith(g, "file:w:f", "right", "p1", (prefix) => `${prefix}2`)));
      const [left, right] = document.querySelectorAll<HTMLElement>(".pane");
      mockRect(left!, { left: 0, top: 0, width: 500, height: 700 });
      mockRect(right!, { left: 506, top: 0, width: 500, height: 700 });
      const editor = right!.querySelector<HTMLElement>(".tracked-session")!;
      editor.setAttribute("contenteditable", "true");
      vi.spyOn(document, "elementFromPoint").mockReturnValue(editor);
      const drag = (interrupt = false) => {
        const mouse = { pointerId: 13, pointerType: "mouse", button: 0, buttons: 1 };
        fireEvent.pointerDown(left!.querySelector(".tab")!, { ...mouse, clientX: 50, clientY: 20 });
        if (interrupt) fireEvent.blur(window);
        // The last queued move still points to a split edge when the user releases in the center.
        fireEvent.pointerMove(window, { ...mouse, clientX: 960, clientY: 320 });
        fireEvent.pointerUp(window, { ...mouse, clientX: 750, clientY: 320, buttons: 0 });
      };
      editor.classList.add("composer");
      drag();
      expect(panes(api.group().root)).toHaveLength(2);
      editor.classList.replace("composer", "cm-content");
      drag(true);
      expect(panes(api.group().root)).toHaveLength(2);
      drag();
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([["file:w:f", "agent:a"]]);
      expect(editor.isConnected).toBe(true);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("preserves live Browser, Terminal, and Computer session DOM/React instances across drag-to-split and pane merges while keeping duplicate copies independent", async () => {
    let stageRenderCount = 0;
    const { api, host, client, stage, mounts, unmounts, seenPaneByKey } = createTrackedStage(
      ["agent:a1", "browser:b1", "term:t1", "computer:c1"],
      () => {
        stageRenderCount += 1;
      },
    );
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushRaf = () => {
      const items = rafQueue.splice(0, rafQueue.length);
      for (const cb of items) cb(performance.now());
    };

    try {
      const { rerender } = render(stage(false));

      // Select browser:b1, term:t1, computer:c1 so all three live in p1's keep-alive pool.
      for (const tabKey of ["browser:b1", "term:t1", "computer:c1", "browser:b1"]) {
        const tabEl = document.querySelector<HTMLElement>(`.tab[data-key="${tabKey}"]`);
        expect(tabEl).toBeTruthy();
        fireEvent.click(tabEl!);
      }

      const origBrowserHost = document.querySelector<HTMLElement>('.pane-body > [data-tab-panel="browser:b1"]')!;
      const origBrowserNode = origBrowserHost.querySelector<HTMLElement>(".tracked-session")!;
      const origTermNode = document.querySelector<HTMLElement>('[data-tab-panel="term:t1"] .tracked-session')!;
      const origCompNode = document.querySelector<HTMLElement>('[data-tab-panel="computer:c1"] .tracked-session')!;
      expect(origBrowserHost).toBeTruthy();
      expect(origBrowserNode).toBeTruthy();
      expect(origTermNode).toBeTruthy();
      expect(origCompNode).toBeTruthy();
      expect(mounts.get("browser:b1")).toBe(1);
      expect(mounts.get("term:t1")).toBe(1);
      expect(mounts.get("computer:c1")).toBe(1);

      // Mock pane geometry so pointer drag resolves right split zone purely from cached pane rects.
      const p1El = document.querySelector<HTMLElement>('.pane[data-pane="p1"]')!;
      mockRect(p1El, { left: 0, top: 0, width: 1000, height: 700 });
      const stripEl = p1El.querySelector<HTMLElement>(".tabs .strip")!;
      mockRect(stripEl, { left: 0, top: 0, width: 800, height: 36 });

      const browserTab = document.querySelector<HTMLElement>('.tab[data-key="browser:b1"]')!;
      const captureSpy = vi.fn();
      const releaseSpy = vi.fn();
      browserTab.setPointerCapture = captureSpy;
      browserTab.hasPointerCapture = () => true;
      browserTab.releasePointerCapture = releaseSpy;

      // A cancelled sidebar drag can end without a final dragleave or drop.
      const dataTransfer = new DataTransfer();
      dataTransfer.setData(TAB_DRAG_TYPE, "agent:a1");
      for (const event of ["dragend", "blur"]) {
        fireEvent(window, Object.assign(new Event("dragstart"), { dataTransfer }));
        expect(document.documentElement.classList.contains("stage-drag-active")).toBe(true);
        const over = new MouseEvent("dragover", { bubbles: true, clientX: 900, clientY: 320 });
        fireEvent(p1El, Object.assign(over, { dataTransfer }));
        expect(p1El.querySelector('.drop-zone[data-dir="right"]')).toBeTruthy();
        act(() => {
          window.dispatchEvent(new Event(event));
        });
        expect(document.querySelector(".drop-zone")).toBeNull();
        expect(document.documentElement.classList.contains("stage-drag-active")).toBe(false);
      }

      // Switching workspaces mid-gesture keeps the Stage mounted but ends the drag.
      fireEvent.pointerDown(browserTab, { pointerId: 6, pointerType: "mouse", button: 0, clientX: 120, clientY: 18 });
      act(() => {
        fireEvent.pointerMove(window, { pointerId: 6, pointerType: "mouse", buttons: 1, clientX: 860, clientY: 320 });
        flushRaf();
      });
      expect(document.querySelector(".tab-ghost")).toBeTruthy();
      rerender(stage(true));
      rerender(stage(false));
      expect(document.querySelector(".tab-ghost, .drop-zone")).toBeNull();
      expect(releaseSpy).toHaveBeenCalledWith(6);
      expect(panes(api.group().root)).toHaveLength(1);

      // Start dragging browser:b1 tab across multiple frames inside the right split zone.
      fireEvent.pointerDown(browserTab, { pointerId: 7, pointerType: "mouse", button: 0, clientX: 120, clientY: 18 });
      act(() => {
        fireEvent.pointerMove(window, { pointerId: 7, pointerType: "mouse", buttons: 1, clientX: 860, clientY: 320 });
        flushRaf();
      });

      expect(document.documentElement.classList.contains("tab-dragging")).toBe(true);
      expect(captureSpy).toHaveBeenCalledWith(7);
      const ghostEl = document.querySelector<HTMLElement>(".tab-ghost")!;
      expect(ghostEl).toBeTruthy();
      const initialTransform = ghostEl.style.transform;

      // Moving within the same right split zone updates ghost transform imperatively with ZERO Stage re-renders!
      const rendersAfterZoneEnter = stageRenderCount;
      act(() => {
        for (let step = 1; step <= 8; step++) {
          fireEvent.pointerMove(window, {
            pointerId: 7,
            pointerType: "mouse",
            buttons: 1,
            clientX: 860 + step * 5,
            clientY: 320 + step * 4,
          });
          flushRaf();
        }
      });
      expect(stageRenderCount).toBe(rendersAfterZoneEnter);
      expect(ghostEl.style.transform).not.toBe(initialTransform);

      // Drop browser:b1 onto the right edge -> splits into a new pane WITHOUT unmounting browser:b1!
      act(() => {
        fireEvent.pointerUp(window, { pointerId: 7, pointerType: "mouse", clientX: 900, clientY: 352 });
      });
      expect(document.documentElement.classList.contains("tab-dragging")).toBe(false);
      expect(releaseSpy).toHaveBeenCalledWith(7);

      const splitPanes = panes(api.group().root);
      expect(splitPanes).toHaveLength(2);
      const p2Id = splitPanes[1]!.id;
      expect(splitPanes[1]!.tabs).toEqual(["browser:b1"]);

      // Browser tab moved to p2 as direct child of `.pane-body` with exact same DOM & zero unmount!
      const movedHost = document.querySelector<HTMLElement>(
        `.pane[data-pane="${p2Id}"] .pane-body > [data-tab-panel="browser:b1"]`,
      )!;
      expect(movedHost).toBe(origBrowserHost);
      expect(movedHost.querySelector(".tracked-session")).toBe(origBrowserNode);
      expect(mounts.get("browser:b1")).toBe(1);
      expect(unmounts.get("browser:b1") ?? 0).toBe(0);
      expect(seenPaneByKey.get("browser:b1")).toEqual(["p1", p2Id]);

      // Mouse release at the edge joins both strips. Cancelling the gesture leaves them intact.
      const handle = document.querySelector<HTMLElement>(".divider")!;
      mockRect(handle.parentElement!, { left: 0, top: 0, width: 1000, height: 700 });
      mockRect(handle, { left: 497, top: 0, width: 6, height: 700 });
      const layer = handle.closest(".grp-stage")!.querySelector<HTMLElement>(".grp-panes")!;
      const ratioVar = `--sr-${handle.parentElement!.dataset.split}`;
      expect(handle.closest<HTMLElement>(".grp")!.style.getPropertyValue(ratioVar)).toBe("");
      const mouse = { pointerId: 18, pointerType: "mouse", button: 0, buttons: 1, clientY: 300 };
      // The pointer can leave the snap region between the last move and release.
      fireEvent.pointerDown(handle, { ...mouse, clientX: 500 });
      fireEvent.pointerMove(window, { ...mouse, clientX: 960 });
      fireEvent.pointerUp(window, { ...mouse, clientX: 500, buttons: 0 });
      expect(panes(api.group().root)).toHaveLength(2);
      for (const cancel of [true, false]) {
        fireEvent.pointerDown(handle, { ...mouse, clientX: 500 });
        fireEvent.pointerMove(window, { ...mouse, clientX: 960 });
        expect(handle.dataset.snapClose).toBe("b");
        act(flushRaf);
        expect(layer.style.getPropertyValue(ratioVar)).not.toBe("");
        if (cancel) {
          fireEvent.keyDown(window, { key: "Escape" });
          expect(panes(api.group().root)).toHaveLength(2);
        } else fireEvent.pointerUp(window, { ...mouse, clientX: 960, buttons: 0 });
        expect(layer.style.getPropertyValue(ratioVar)).toBe("");
      }
      expect(panes(api.group().root)).toHaveLength(1);
      expect(origBrowserHost.isConnected).toBe(true);
      expect(origBrowserHost.dataset.inactive).toBe("true");
      expect(document.querySelector(".pane-body > [data-tab-panel]:not([data-inactive])")).toBeTruthy();
      fireEvent.click(document.querySelector('.tab[data-key="browser:b1"]')!);
      expect(origBrowserHost.dataset.inactive).toBeUndefined();
      expect(unmounts.get("browser:b1") ?? 0).toBe(0);
      act(() => {
        api.updateGroup((g) =>
          splitWith(g, "browser:b1", "right", "p1", (prefix) => (prefix === "p" ? p2Id : "s-again")),
        );
      });

      // Move term:t1 and computer:c1 into p2 via layout dropKey -> both preserve DOM and zero unmounts!
      act(() => {
        api.updateGroup((g) => ({
          ...splitWith(g, "term:t1", "down", p2Id, (prefix) => `${prefix}-term`, { fromId: "p1" }),
        }));
      });
      const termPane = panes(api.group().root).find((p) => p.tabs.includes("term:t1"))!;
      expect(
        document.querySelector(
          `.pane[data-pane="${termPane.id}"] .pane-body > [data-tab-panel="term:t1"] .tracked-session`,
        ),
      ).toBe(origTermNode);
      expect(mounts.get("term:t1")).toBe(1);
      expect(unmounts.get("term:t1") ?? 0).toBe(0);

      // Even a temporary flex child here can hold half of the Electron stage after commit.
      const parked = new MutationObserver(() => {});
      parked.observe(origTermNode.closest(".grp")!, { childList: true });
      act(() => api.collapsePane(termPane.id));
      expect(parked.takeRecords().flatMap((record) => Array.from(record.addedNodes))).toEqual([]);
      parked.disconnect();
      expect(origTermNode.isConnected).toBe(true);
      expect(origTermNode.closest("[data-tab-panel]")?.getAttribute("data-inactive")).toBe("true");
      expect(unmounts.get("term:t1") ?? 0).toBe(0);

      // Open an explicit second copy of `agent:a1` in another pane -> gets its own independent instance!
      act(() => {
        api.openTab("agent:a1", { dest: "workbench", split: "right", paneId: "p1" });
      });
      expect(document.querySelectorAll('[data-tab-panel="agent:a1"]')).toHaveLength(2);

      // Verify split Divider coalesces rapid pointermoves into 1 rAF paint and commits final ratio cleanly.
      const splitEl = document.querySelector<HTMLElement>(".split")!;
      const dividerEl = splitEl.querySelector<HTMLElement>(":scope > .divider")!;
      expect(splitEl).toBeTruthy();
      expect(dividerEl).toBeTruthy();
      mockRect(splitEl, { left: 0, top: 0, width: 1000, height: 700 });
      mockRect(dividerEl, { left: 497, top: 0, width: 6, height: 700 });
      const setPropSpy = vi.spyOn(splitEl.style, "setProperty");

      // Grab the extended hit area 8px left of center. The first movement
      // must not pull the divider back toward the pointer.
      fireEvent.pointerDown(dividerEl, { pointerId: 19, pointerType: "mouse", button: 0, clientX: 492, clientY: 300 });
      expect(isShellResizing()).toBe(true);
      setPropSpy.mockClear();
      // Dispatch 5 rapid pointermoves before a single rAF ticks -> 0 synchronous CSS writes!
      for (const x of [520, 540, 560, 580, 620]) {
        fireEvent.pointerMove(window, { pointerId: 19, pointerType: "mouse", buttons: 1, clientX: x, clientY: 300 });
      }
      expect(setPropSpy).not.toHaveBeenCalled();
      // Only the two pane tracks share the pointer delta. The grip stays 6px wide.
      act(() => {
        flushRaf();
      });
      const preview = 0.5 + (620 - 492) / 994;
      expect(setPropSpy).toHaveBeenCalledWith("--a", `${preview}fr`);
      expect(setPropSpy).toHaveBeenCalledWith("--b", `${1 - preview}fr`);
      expect(setPropSpy).toHaveBeenCalledTimes(2);

      // Final pointermove followed immediately by pointerup (without waiting for rAF) commits cleanly!
      fireEvent.pointerMove(window, { pointerId: 19, pointerType: "mouse", buttons: 1, clientX: 650, clientY: 300 });
      fireEvent.pointerUp(window, { pointerId: 19, pointerType: "mouse", clientX: 650, clientY: 300 });
      expect(isShellResizing()).toBe(false);
      expect(splitEl.style.getPropertyValue("--a")).toBe(`${0.5 + (650 - 492) / 994}fr`);
      expect(layer.style.getPropertyValue(`--sr-${splitEl.dataset.split}`)).toBe("");
    } finally {
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
      host.stop();
      client.dispose();
    }
  });

  it("freezes responsive BrowserSurface & HtmlPreview boxes during isShellResizing() and updates fixed viewport scale imperatively until settle", async () => {
    const i18n = createI18n("en");
    const onScaleChange = vi.fn();

    // Stub ResizeObserver so we can trigger deterministic resize ticks during drag.
    const observers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
    const origRO = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private rec: { cb: ResizeObserverCallback; targets: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.rec = { cb, targets: new Set() };
          observers.push(this.rec);
        }
        observe(el: Element) {
          this.rec.targets.add(el);
        }
        unobserve(el: Element) {
          this.rec.targets.delete(el);
        }
        disconnect() {
          this.rec.targets.clear();
        }
      },
    );

    const nativeMockAdapter = { nativeWebview: true } as unknown as Parameters<typeof BrowserSurface>[0]["adapter"];
    const dtClient = createFixtureClient({ script: false, latencyMs: 0 });
    const dtHost = createHostStore(dtClient, { reconnectDelayMs: 50 });
    const dtUi = createUiStore(null);
    const dtApi = createShellApi({
      ui: dtUi,
      host: dtHost,
      overlays: stubOverlays(),
      platform: webPlatform(),
      dests: {
        workbench: { id: "workbench", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        computer: { id: "computer", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        companion: { id: "companion", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        history: { id: "history", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        plans: { id: "plans", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        spec: { id: "spec", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
        library: { id: "library", label: "rail.workbench", icon: "panels", Crumb: () => null, Single: () => null },
      },
      t: (key, values) => translate(i18n, key, values),
      actions: createWorkbenchActions,
    });

    try {
      const { rerender } = render(
        <I18nProvider i18n={i18n}>
          <ShellContext.Provider value={dtApi}>
            <BrowserSurface
              url="https://example.com"
              profileId="default"
              zoom={1}
              appearance="system"
              viewportDims={null}
              viewportKind="responsive"
              adapter={nativeMockAdapter}
              onScaleChange={onScaleChange}
              onStateChange={() => {}}
              onLoadError={() => {}}
              onOpenExternal={() => {}}
              onGoStart={() => {}}
            />
            <BrowserDevToolsPanel
              nativeDesktop
              dock="bottom"
              mountGen={1}
              url="https://example.com"
              title="Example"
              profileId="default"
              viewportLabel={null}
              zoom={1}
              errorCount={0}
              warningCount={0}
              canSendToAgent={false}
              onDockChange={() => {}}
              onClose={() => {}}
              onDevToolsGuestReady={() => {}}
            />
            <HtmlPreview html="<h1>Hello</h1>" ws="ws-1" path="demo.html" />
          </ShellContext.Provider>
        </I18nProvider>,
      );

      const frameInner = document.querySelector<HTMLElement>(".wbb-frame-inner")!;
      const dtWebview = document.querySelector<HTMLElement>(".wbb-dt-webview")!;
      const htmlFrame = document.querySelector<HTMLElement>(".preview-html-frame")!;
      Object.defineProperty(frameInner, "offsetWidth", { configurable: true, value: 720 });
      Object.defineProperty(frameInner, "offsetHeight", { configurable: true, value: 540 });
      Object.defineProperty(dtWebview, "offsetWidth", { configurable: true, value: 720 });
      Object.defineProperty(dtWebview, "offsetHeight", { configurable: true, value: 260 });
      Object.defineProperty(htmlFrame, "offsetWidth", { configurable: true, value: 640 });
      Object.defineProperty(htmlFrame, "offsetHeight", { configurable: true, value: 480 });

      // Responsive mode should not even register a ResizeObserver on BrowserSurface.
      const stageEl = document.querySelector<HTMLElement>(".wbb-stage")!;
      expect(observers.some((o) => o.targets.has(stageEl))).toBe(false);

      // Starting a shell resize freezes page webview, docked DevTools webview, and HTML preview iframe.
      const endResize = beginShellResize();
      expect(isShellResizing()).toBe(true);
      expect(frameInner.dataset.resizeFrozen).toBe("true");
      expect(frameInner.style.getPropertyValue("--resize-freeze-w")).toBe("720px");
      expect(frameInner.style.getPropertyValue("--resize-freeze-h")).toBe("540px");
      expect(dtWebview.dataset.resizeFrozen).toBe("true");
      expect(dtWebview.style.getPropertyValue("--resize-freeze-w")).toBe("720px");
      expect(dtWebview.style.getPropertyValue("--resize-freeze-h")).toBe("260px");
      expect(htmlFrame.dataset.resizeFrozen).toBe("true");
      expect(htmlFrame.style.getPropertyValue("--resize-freeze-w")).toBe("640px");
      expect(htmlFrame.style.getPropertyValue("--resize-freeze-h")).toBe("480px");

      // Releasing shell resize unfreezes immediately so each embedded page reflows once.
      endResize();
      expect(isShellResizing()).toBe(false);
      expect(frameInner.dataset.resizeFrozen).toBeUndefined();
      expect(frameInner.style.getPropertyValue("--resize-freeze-w")).toBe("");
      expect(dtWebview.dataset.resizeFrozen).toBeUndefined();
      expect(htmlFrame.dataset.resizeFrozen).toBeUndefined();

      // Switch BrowserSurface into fixed device viewport mode (phone 390x844):
      // during isShellResizing(), ResizeObserver updates DOM transform imperatively without calling onScaleChange.
      let stageW = 600;
      let stageH = 900;
      Object.defineProperty(stageEl, "clientWidth", { configurable: true, get: () => stageW });
      Object.defineProperty(stageEl, "clientHeight", { configurable: true, get: () => stageH });

      onScaleChange.mockClear();
      rerender(
        <I18nProvider i18n={i18n}>
          <ShellContext.Provider value={dtApi}>
            <BrowserSurface
              url="https://example.com"
              profileId="default"
              zoom={1}
              appearance="system"
              viewportDims={{ width: 390, height: 844 }}
              viewportKind="phone"
              adapter={nativeMockAdapter}
              onScaleChange={onScaleChange}
              onStateChange={() => {}}
              onLoadError={() => {}}
              onOpenExternal={() => {}}
              onGoStart={() => {}}
            />
            <HtmlPreview html="<h1>Hello</h1>" ws="ws-1" path="demo.html" />
          </ShellContext.Provider>
        </I18nProvider>,
      );
      expect(onScaleChange).toHaveBeenCalledTimes(1);
      onScaleChange.mockClear();

      const endFixedResize = beginShellResize();
      // Fixed viewport does NOT freeze inner dims (it scales via transform).
      expect(frameInner.dataset.resizeFrozen).toBeUndefined();
      stageW = 320;
      stageH = 600;
      for (const o of observers) {
        if (o.targets.has(stageEl)) o.cb([], {} as ResizeObserver);
      }
      // Zero React onScaleChange re-renders during drag!
      expect(onScaleChange).not.toHaveBeenCalled();

      // Settling flushes exact scale once.
      act(() => {
        endFixedResize();
      });
      await waitFor(() => expect(onScaleChange).toHaveBeenCalledTimes(1));
    } finally {
      dtHost.stop();
      dtClient.dispose();
      vi.stubGlobal("ResizeObserver", origRO);
    }
  });

  it("defers ComputerCanvas React state & canvas reallocation during isShellResizing() while settling cleanly on release", () => {
    const i18n = createI18n("en");
    const observers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
    const origRO = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private rec: { cb: ResizeObserverCallback; targets: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.rec = { cb, targets: new Set() };
          observers.push(this.rec);
        }
        observe(el: Element) {
          this.rec.targets.add(el);
        }
        unobserve(el: Element) {
          this.rec.targets.delete(el);
        }
        disconnect() {
          this.rec.targets.clear();
        }
      },
    );

    let renderCount = 0;
    try {
      render(
        <I18nProvider i18n={i18n}>
          <Profiler
            id="computer-canvas"
            onRender={() => {
              renderCount += 1;
            }}
          >
            <ComputerCanvas />
          </Profiler>
        </I18nProvider>,
      );

      const stage = document.querySelector<HTMLElement>(".comp-canvas-stage")!;
      expect(stage).toBeTruthy();
      let boxW = 800;
      const boxH = 600;
      vi.spyOn(stage, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            width: boxW,
            height: boxH,
            right: boxW,
            bottom: boxH,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      const baselineRenders = renderCount;
      const endResize = beginShellResize();
      for (const nextW of [760, 720, 680, 640, 600]) {
        boxW = nextW;
        for (const o of observers) {
          if (o.targets.has(stage)) o.cb([], {} as ResizeObserver);
        }
      }
      // Zero React re-renders during active shell split drag!
      expect(renderCount).toBe(baselineRenders);

      // Releasing shell resize commits the final settled viewport size once.
      act(() => {
        endResize();
      });
      expect(renderCount).toBe(baselineRenders + 1);
    } finally {
      vi.stubGlobal("ResizeObserver", origRO);
    }
  });

  it("keeps split panes and session tab panels mounted under React StrictMode across divider resize", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);

    const dest: DestDef = {
      id: "workbench",
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      tabs: {
        seed: () => ["browser:b1", "term:t1"],
        useInfo: (key) => ({ title: key }),
        Render: ({ tabKey }) => <div className="strict-session">{tabKey}</div>,
        bodyFlex: () => true,
      },
    };
    const singleDest = (id: DestDef["id"]): DestDef => ({
      id,
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      Single: () => null,
    });
    const dests: Record<DestDef["id"], DestDef> = {
      workbench: dest,
      computer: singleDest("computer"),
      companion: singleDest("companion"),
      history: singleDest("history"),
      plans: singleDest("plans"),
      spec: singleDest("spec"),
      library: singleDest("library"),
    };
    const api = createShellApi({
      host,
      ui,
      dests,
      platform: webPlatform(),
      actions: createWorkbenchActions,
      overlays: stubOverlays(),
      t,
    });

    const initialGroup = splitWith(
      createGroup(["term:t1"], "p1"),
      "browser:b1",
      "right",
      "p1",
      (prefix) => `${prefix}-s`,
    );
    ui.getState().set(() => ({
      ws: "w-ramulus",
      onboarded: true,
      groups: { "workbench@w-ramulus": initialGroup },
    }));

    try {
      render(
        <StrictMode>
          <I18nProvider i18n={i18n}>
            <HostProvider store={host}>
              <UiContext.Provider value={ui}>
                <ShellContext.Provider value={api}>
                  <div className="app">
                    <Stage dest={dest} scope="workbench@w-ramulus" />
                  </div>
                </ShellContext.Provider>
              </UiContext.Provider>
            </HostProvider>
          </I18nProvider>
        </StrictMode>,
      );

      expect(document.querySelectorAll(".pane")).toHaveLength(2);
      const origTerm = document.querySelector<HTMLElement>('[data-tab-panel="term:t1"] .strict-session')!;
      const origBrowser = document.querySelector<HTMLElement>('[data-tab-panel="browser:b1"] .strict-session')!;
      expect(origTerm).toBeTruthy();
      expect(origBrowser).toBeTruthy();

      const splitEl = document.querySelector<HTMLElement>(".split")!;
      const dividerEl = document.querySelector<HTMLElement>('.divider[role="separator"]')!;
      mockRect(splitEl, { left: 0, top: 0, width: 1000, height: 600 });
      mockRect(dividerEl, { left: 496, top: 0, width: 8, height: 600 });

      act(() => {
        fireEvent.pointerDown(dividerEl, {
          pointerId: 21,
          pointerType: "mouse",
          button: 0,
          clientX: 500,
          clientY: 200,
        });
        fireEvent.pointerMove(window, { pointerId: 21, pointerType: "mouse", buttons: 1, clientX: 380, clientY: 200 });
        fireEvent.pointerUp(window, { pointerId: 21, pointerType: "mouse", clientX: 380, clientY: 200 });
      });

      // Both panes and live tab panel DOM nodes must remain connected (never blanked under StrictMode).
      expect(document.querySelectorAll(".pane")).toHaveLength(2);
      expect(document.querySelector('[data-tab-panel="term:t1"] .strict-session')).toBe(origTerm);
      expect(document.querySelector('[data-tab-panel="browser:b1"] .strict-session')).toBe(origBrowser);
      expect(origTerm.isConnected).toBe(true);
      expect(origBrowser.isConnected).toBe(true);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("performs ZERO DOM moves on live browser tab panels across splits, left-splits, swaps, closes, tab reorders, browser-sticky drag-to-split, and merges under StrictMode", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);

    const dest: DestDef = {
      id: "workbench",
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      tabs: {
        seed: () => ["browser:b1"],
        useInfo: (key) => ({ title: key }),
        Render: ({ tabKey, paneId }) => (
          <div className="zero-move-surface" data-key={tabKey} data-pane-prop={paneId}>
            {tabKey.startsWith("browser:") ? <div className="wbb-webview" data-browser={tabKey} /> : null}
          </div>
        ),
        bodyFlex: () => true,
      },
    };
    const singleDest = (id: DestDef["id"]): DestDef => ({
      id,
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      Single: () => null,
    });
    const dests: Record<DestDef["id"], DestDef> = {
      workbench: dest,
      computer: singleDest("computer"),
      companion: singleDest("companion"),
      history: singleDest("history"),
      plans: singleDest("plans"),
      spec: singleDest("spec"),
      library: singleDest("library"),
    };
    const nativePlatform = {
      ...webPlatform(),
      browser: { nativeWebview: true } as NonNullable<ReturnType<typeof webPlatform>["browser"]>,
    };
    const api = createShellApi({
      host,
      ui,
      dests,
      platform: nativePlatform,
      actions: createWorkbenchActions,
      overlays: stubOverlays(),
      t,
    });

    ui.getState().set(() => ({
      ws: "w-ramulus",
      onboarded: true,
      groups: {
        "workbench@w-ramulus": createGroup(["agent:a1", "browser:b1", "file:w:a.ts"], "p1"),
      },
    }));

    const domMoves: string[] = [];
    const origInsertBefore = Node.prototype.insertBefore;
    const origAppendChild = Node.prototype.appendChild;
    const origRemoveChild = Node.prototype.removeChild;
    const origMoveBefore = (Element.prototype as unknown as { moveBefore?: (n: Node, ref: Node | null) => void })
      .moveBefore;

    const trackedWebviews = new Set<HTMLElement>();
    const touchesTracked = (node: Node) =>
      [...trackedWebviews].some((view) => node === view || (node instanceof Element && node.contains(view)));

    try {
      render(
        <StrictMode>
          <I18nProvider i18n={i18n}>
            <HostProvider store={host}>
              <UiContext.Provider value={ui}>
                <ShellContext.Provider value={api}>
                  <div className="app">
                    <Stage dest={dest} scope="workbench@w-ramulus" />
                  </div>
                </ShellContext.Provider>
              </UiContext.Provider>
            </HostProvider>
          </I18nProvider>
        </StrictMode>,
      );

      // Activate browser:b1 so its <webview> mounts inside p1.
      const browserTabBtn = document.querySelector<HTMLElement>('.tab[data-key="browser:b1"]')!;
      fireEvent.click(browserTabBtn);

      const wv = document.querySelector<HTMLElement>('[data-browser="browser:b1"]')!;
      expect(wv).toBeTruthy();
      expect(document.querySelector('.grp[data-flat-panes="true"]')).toBeTruthy();
      trackedWebviews.add(wv);

      const nodeLabel = (n: Node) => (n instanceof HTMLElement && n.className ? n.className : n.nodeName);
      // Spy on ALL DOM tree mutations that would destroy/reload an Electron <webview> guest.
      Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
        if (touchesTracked(node)) domMoves.push(`insertBefore:${nodeLabel(node)}`);
        return origInsertBefore.call(this, node, child) as T;
      };
      Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
        if (touchesTracked(node)) domMoves.push(`appendChild:${nodeLabel(node)}`);
        return origAppendChild.call(this, node) as T;
      };
      Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
        if (touchesTracked(child)) domMoves.push(`removeChild:${nodeLabel(child)}`);
        return origRemoveChild.call(this, child) as T;
      };
      if (origMoveBefore) {
        (Element.prototype as unknown as { moveBefore: (n: Node, ref: Node | null) => void }).moveBefore = function (
          this: Element,
          node: Node,
          ref: Node | null,
        ) {
          if (touchesTracked(node)) domMoves.push(`moveBefore:${nodeLabel(node)}`);
          return origMoveBefore.call(this, node, ref);
        };
      }

      // 1. Open split to the RIGHT.
      act(() => {
        api.updateGroup((g) => splitWith(g, "term:t1", "right", "p1", (prefix) => `${prefix}-r`));
      });
      expect(
        document.querySelectorAll("[data-split-layout] .grp-layout .split > .pane-slot > .pane-tint"),
      ).toHaveLength(2);
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // 2. Open split to the LEFT (tests stable insertion order when new pane precedes p1 in layout tree).
      act(() => {
        api.updateGroup((g) => splitWith(g, "file:w:left.ts", "left", "p1", (prefix) => `${prefix}-l`));
      });
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);
      const leftPane = panes(api.group().root).find((p) => p.tabs.includes("file:w:left.ts"))!;
      const leftHost = document.querySelector<HTMLElement>(`.pane-host[data-pane-host="${leftPane.id}"]`)!;
      expect(leftHost.style.left).toBe("0px");

      // 3. Swap split children.
      const rootSplit = api.group().root;
      expect(rootSplit.kind).toBe("split");
      if (rootSplit.kind === "split") {
        act(() => {
          api.updateGroup((g) => swapSplitChildren(g, rootSplit.id));
        });
      }
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // 4. Close sibling split panes back to single pane p1.
      for (const pane of panes(api.group().root)) {
        if (pane.id !== "p1") {
          act(() => {
            api.closeGroup(pane.id);
          });
        }
      }
      expect(panes(api.group().root)).toHaveLength(1);
      expect(document.querySelector("[data-split-layout]")).toBeNull();
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // 5. Reorder tabs inside p1 (move browser:b1 before agent:a1).
      act(() => {
        api.updateGroup((g) => moveTab(g, "browser:b1", "p1", "p1", "agent:a1"));
      });
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // 6. Drag/split browser:b1 OUT of p1 into a brand-new pane p2 -> stationary browser layer keeps 0 DOM moves!
      act(() => {
        api.updateGroup((g) => dropKey(g, "browser:b1", "p1", { pane: "p1", dir: "right" }, (p) => `${p}-b`).group);
      });
      const splitAfterBrowserMove = panes(api.group().root);
      const browserPane = splitAfterBrowserMove.find((p) => p.tabs.includes("browser:b1"))!;
      expect(browserPane.id).not.toBe("p1");
      expect(
        document.querySelector(`.native-browser-body[data-pane="${browserPane.id}"] > [data-tab-panel="browser:b1"]`),
      ).toBeTruthy();
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // 7. Merge browser:b1 BACK from browserPane into p1 -> stationary browser layer STILL keeps 0 DOM moves!
      act(() => {
        api.updateGroup(
          (g) => dropKey(g, "browser:b1", browserPane.id, { pane: "p1", dir: "center" }, () => "x").group,
        );
      });
      expect(panes(api.group().root)).toHaveLength(1);
      expect(
        document.querySelector('.native-browser-body[data-pane="p1"] > [data-tab-panel="browser:b1"]'),
      ).toBeTruthy();
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);

      // Collapsing a split keeps p1 active. The incoming browser must survive as an inactive tab.
      act(() => {
        api.updateGroup((g) => splitWith(g, "browser:b2", "right", "p1", (prefix) => `${prefix}-second`));
      });
      const second = document.querySelector<HTMLElement>('[data-browser="browser:b2"]')!;
      expect(second).toBeTruthy();
      trackedWebviews.add(second);
      const secondBody = second.closest<HTMLElement>(".native-browser-body")!;
      expect(secondBody.dataset.pane).toBe(api.group().focus);
      act(() => api.collapsePane(api.group().focus));
      expect(secondBody.dataset.pane).toBe("p1");
      expect(second.closest(".native-browser-body")).toBe(secondBody);
      expect(second.isConnected).toBe(true);
      expect(second.closest("[data-tab-panel]")?.getAttribute("data-inactive")).toBe("true");
      fireEvent.click(document.querySelector<HTMLElement>('.tab[data-key="browser:b2"]')!);
      expect(document.querySelector('[data-browser="browser:b2"]')).toBe(second);

      // Keep up to 6 browser tabs mounted simultaneously in one desktop pane.
      for (const id of ["b3", "b4", "b5", "b6"]) {
        act(() => {
          api.openTab(`browser:${id}`, { dest: "workbench", paneId: "p1" });
        });
      }
      expect(
        document.querySelectorAll('.native-browser-body[data-pane="p1"] > [data-tab-panel^="browser:"]'),
      ).toHaveLength(6);
      expect(domMoves).toEqual([]);
      expect(wv.isConnected).toBe(true);
    } finally {
      Node.prototype.insertBefore = origInsertBefore;
      Node.prototype.appendChild = origAppendChild;
      Node.prototype.removeChild = origRemoveChild;
      if (origMoveBefore) {
        (Element.prototype as unknown as { moveBefore: (n: Node, ref: Node | null) => void }).moveBefore =
          origMoveBefore;
      }
      host.stop();
      client.dispose();
    }
  });
});
