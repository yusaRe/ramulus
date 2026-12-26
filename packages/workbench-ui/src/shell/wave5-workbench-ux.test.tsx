import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { ContextInspector } from "../workbench/ContextInspector.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { NewAgentDraft } from "../workbench/NewAgent.tsx";
import { createShellApi } from "./api.ts";
import { ShellContext } from "./context.ts";

afterEach(() => {
  cleanup();
});

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

describe("NewAgentDraft", () => {
  it("shows orchestration controls and starts a conversation from Personal Space", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(baseClient, "command");
    const hostStore = createHostStore(baseClient, { reconnectDelayMs: 50 });
    const uiStore = createUiStore(null);
    const i18n = createI18n("en");

    try {
      hostStore.start();
      await waitFor(() => expect(hostStore.getState().connection).toBe("live"));

      const project = hostStore.getState().projects.find((p) => p.personal);
      const ws = hostStore.getState().workspaces.find((w) => w.projectId === project?.id && !w.archived);
      if (!ws) throw new Error("expected a personal workspace");
      const tabKey = `new:${ws.id}:test1`;
      const prompt = "Summarize the project state";
      uiStore.getState().set(() => ({ ws: ws.id, drafts: { [tabKey]: prompt } }));

      const api = createShellApi({
        ui: uiStore,
        host: hostStore,
        dests: { workbench: workbenchDest() } as never,
        overlays: {
          menu: vi.fn(),
          popover: vi.fn(),
          dialog: vi.fn(),
          confirm: vi.fn(async () => true),
          toast: vi.fn(),
          hasOverlay: () => false,
          closeAll: vi.fn(),
        },
        platform: webPlatform(),
        actions: createWorkbenchActions,
        t: (k, v) => i18n.t(k as never, v as never) as unknown as string,
      });

      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={uiStore}>
              <OverlayProvider>
                <ShellContext.Provider value={api}>
                  <NewAgentDraft tabKey={tabKey} />
                </ShellContext.Provider>
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      expect(screen.getByRole("button", { name: /^Suite:/ })).toBeTruthy();
      expect(screen.getByRole("group", { name: "Orchestration and role options" })).toBeTruthy();
      expect(document.querySelector("[data-testid=composer-live-orb-btn]")).toBeNull();
      fireEvent.click(document.querySelector<HTMLButtonElement>("[data-composer-add]")!);
      const renderMenu = vi.mocked(api.overlays.popover).mock.calls.at(-1)?.[1];
      expect(renderMenu).toBeDefined();
      const closeMenu = vi.fn();
      const menu = render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={uiStore}>
              <ShellContext.Provider value={api}>{renderMenu?.(closeMenu)}</ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("menuitem", { name: i18n.t("composer.attach.tools") }));
      fireEvent.click(screen.getByRole("menuitem", { name: i18n.t("computer.liveEntry.start") }));
      expect(closeMenu).toHaveBeenCalledOnce();
      menu.unmount();
      await waitFor(() =>
        expect(api.overlays.dialog).toHaveBeenCalledWith(
          expect.any(Function),
          expect.objectContaining({ title: i18n.t("computer.settings.mode.live.title") }),
        ),
      );
      expect(commandSpy.mock.calls.some(([type]) => type === "agent.create")).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => {
        const createCall = commandSpy.mock.calls.find(([type]) => type === "agent.create");
        expect(createCall?.[1]).toMatchObject({ workspaceId: ws.id, text: prompt });
      });
    } finally {
      uiStore.dispose();
      hostStore.stop();
      baseClient.dispose();
    }
  });

  it("stays in Workbench and never jumps to Plans even when a receipt only contains runId", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(baseClient, { reconnectDelayMs: 50 });
    const uiStore = createUiStore(null);
    const i18n = createI18n("en");

    try {
      hostStore.start();
      await waitFor(() => expect(hostStore.getState().connection).toBe("live"));

      const ws = hostStore.getState().workspaces.find((w) => !w.archived && w.role !== "companion");
      if (!ws) throw new Error("expected an active workspace");
      const tabKey = `new:${ws.id}:legacy-run`;
      const prompt = "Run without jumping to plans";
      uiStore.getState().set(() => ({ dest: "workbench", ws: ws.id, drafts: { [tabKey]: prompt } }));

      const commandSpy = vi.spyOn(baseClient, "command").mockResolvedValueOnce({
        commandId: "cmd-legacy-run",
        at: Date.now(),
        status: "accepted",
        result: { runId: "r-delayed" },
        error: null,
      });

      const api = createShellApi({
        ui: uiStore,
        host: hostStore,
        dests: { workbench: workbenchDest() } as never,
        overlays: {
          menu: vi.fn(),
          popover: vi.fn(),
          dialog: vi.fn(),
          confirm: vi.fn(async () => true),
          toast: vi.fn(),
          hasOverlay: () => false,
          closeAll: vi.fn(),
        },
        platform: webPlatform(),
        actions: createWorkbenchActions,
        t: (k, v) => i18n.t(k as never, v as never) as unknown as string,
      });
      const openTabSpy = vi.spyOn(api, "openTab");
      const replaceKeySpy = vi.spyOn(api, "replaceKey");

      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={uiStore}>
              <OverlayProvider>
                <ShellContext.Provider value={api}>
                  <NewAgentDraft tabKey={tabKey} />
                </ShellContext.Provider>
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() =>
        expect(commandSpy).toHaveBeenCalledWith("agent.create", expect.any(Object), expect.any(String)),
      );

      // Must remain in Workbench and never open Plans.
      expect(uiStore.getState().dest).toBe("workbench");
      expect(openTabSpy).not.toHaveBeenCalled();
      expect(replaceKeySpy).not.toHaveBeenCalled();
    } finally {
      uiStore.dispose();
      hostStore.stop();
      baseClient.dispose();
    }
  });
});

describe("ContextInspector", () => {
  it("renders workspace path, branch, and Library navigation", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(baseClient, { reconnectDelayMs: 50 });
    const uiStore = createUiStore(null);
    const i18n = createI18n("en");
    const goSpy = vi.fn();

    try {
      hostStore.start();
      await waitFor(() => expect(hostStore.getState().connection).toBe("live"));
      const ws = hostStore.getState().workspaces.find((w) => !w.archived && w.role !== "companion");
      if (!ws) throw new Error("expected an active workspace");

      const api = createShellApi({
        ui: uiStore,
        host: hostStore,
        dests: { workbench: workbenchDest() } as never,
        overlays: {
          menu: vi.fn(),
          popover: vi.fn(),
          dialog: vi.fn(),
          confirm: vi.fn(async () => true),
          toast: vi.fn(),
          hasOverlay: () => false,
          closeAll: vi.fn(),
        },
        platform: webPlatform(),
        actions: createWorkbenchActions,
        t: (k, v) => i18n.t(k as never, v as never) as unknown as string,
      });
      api.go = goSpy;

      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={uiStore}>
              <ShellContext.Provider value={api}>
                <ContextInspector wsId={ws.id} />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      expect(await screen.findByRole("heading", { level: 1, name: "Workspace Context" })).toBeTruthy();
      expect(screen.getByText(ws.name)).toBeTruthy();
      if (ws.branch) expect(screen.getByText(ws.branch)).toBeTruthy();
      expect(screen.getByText("Adopted Library")).toBeTruthy();

      const openLibBtn = screen.getAllByRole("button", { name: /Open Library/ })[0];
      if (!openLibBtn) throw new Error("expected Open Library button");
      fireEvent.click(openLibBtn);
      expect(goSpy).toHaveBeenCalledWith("library");
    } finally {
      uiStore.dispose();
      hostStore.stop();
      baseClient.dispose();
    }
  });

  it("renders ContextInspector through workbenchDest().tabs.Render for context:<wsId> tabs (no LaterPlaceholder)", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const hostStore = createHostStore(baseClient, { reconnectDelayMs: 50 });
    const uiStore = createUiStore(null);
    const i18n = createI18n("en");

    try {
      hostStore.start();
      await waitFor(() => expect(hostStore.getState().connection).toBe("live"));
      const ws = hostStore.getState().workspaces.find((w) => !w.archived && w.role !== "companion");
      if (!ws) throw new Error("expected an active workspace");

      const dest = workbenchDest();
      const api = createShellApi({
        ui: uiStore,
        host: hostStore,
        dests: { workbench: dest } as never,
        actions: createWorkbenchActions,
        overlays: {
          menu: vi.fn(),
          popover: vi.fn(),
          dialog: vi.fn(),
          confirm: vi.fn(async () => true),
          toast: vi.fn(),
          hasOverlay: () => false,
          closeAll: vi.fn(),
        },
        platform: webPlatform(),
        t: (k, v) => i18n.t(k as never, v as never) as unknown as string,
      });

      const RenderTab = dest.tabs?.Render;
      if (!RenderTab) throw new Error("expected workbench tabs.Render");
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={hostStore}>
            <UiContext.Provider value={uiStore}>
              <ShellContext.Provider value={api}>
                <RenderTab tabKey={`context:${ws.id}`} paneId="p1" />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      expect(await screen.findByRole("heading", { level: 1, name: "Workspace Context" })).toBeTruthy();
      expect(screen.queryByText(/later phase/i)).toBeNull();
    } finally {
      uiStore.dispose();
      hostStore.stop();
      baseClient.dispose();
    }
  });
});

describe("bare ? keyboard shortcut for Shortcuts Cheatsheet", () => {
  it("toggles Shortcuts Cheatsheet on bare ? outside inputs, and ignores ? inside inputs/contenteditable", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Ensure focus is on document.body (not inside any input or ProseMirror)
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        document.body.focus();
      });

      // Bare ? opens a lazy dialog, like the command palette and Settings.
      fireEvent.keyDown(document.body, { key: "?" });
      expect(await screen.findByRole("dialog", { name: "快捷键速查" }, { timeout: 4_000 })).toBeTruthy();

      // Bare ? again closes Shortcuts Cheatsheet
      fireEvent.keyDown(window, { key: "?" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键速查" })).toBeNull());

      // Typing ? inside an <input> MUST NOT open Shortcuts Cheatsheet
      const tempInput = document.createElement("input");
      document.body.appendChild(tempInput);
      tempInput.focus();
      fireEvent.keyDown(tempInput, { key: "?" });
      expect(screen.queryByRole("dialog", { name: "快捷键速查" })).toBeNull();
      tempInput.remove();

      // Typing ? inside a contenteditable element MUST NOT open Shortcuts Cheatsheet
      const editable = document.createElement("div");
      editable.setAttribute("contenteditable", "true");
      editable.tabIndex = 0;
      document.body.appendChild(editable);
      editable.focus();
      fireEvent.keyDown(editable, { key: "?" });
      expect(screen.queryByRole("dialog", { name: "快捷键速查" })).toBeNull();
      editable.remove();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });
});
