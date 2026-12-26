import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { LibraryPage } from "../LibraryViews.tsx";
import { ComposioLoginWizard } from "./ConnectorsPanel.tsx";
import { MarketView } from "./MarketView.tsx";

it("keeps Market installs private to the current workspace and Agent and clears manual choices on scope changes", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "librarySkillsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  const update = (scope: string, agent: string) =>
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": scope, "library:agentFilter": agent } }));
  const done = vi.fn();
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={done} />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    update("w-main", "codex");
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const summary = () => document.querySelector(".lib-mkt-targets .lib-pick-summary")?.textContent;
    expect(summary()).toMatch(/^1\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")).toBeNull();
    const button = (await screen.findAllByRole("button", { name: "Install" }))[0];
    if (!button) throw Error("No fixture skills");
    fireEvent.click(button);
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0].targets).toEqual([{ executor: "codex", workspaceId: "w-main", mode: "enable" }]);
    const all = document.querySelector(".lib-mkt-targets .lib-pick-all");
    if (!all) throw Error("Missing selection control");
    fireEvent.click(all);
    expect(summary()).not.toMatch(/^1\//);
    act(() => update("global", ""));
    expect(summary()).toMatch(/^0\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")?.getAttribute("aria-pressed")).toBe(
      "false",
    );
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("passes the selected plugin name when importing from a marketplace repository", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "libraryPluginsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ filter: { ...s.filter, "library:marketKind": "plugins" } }));
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await screen.findByRole("button", { name: /Agent SDK Dev/ });
    fireEvent.click(await screen.findByRole("button", { name: /Assign to all/ }));
    fireEvent.click((await screen.findAllByRole("button", { name: "Import plugin" }))[0]!);

    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      source: "anthropics/claude-plugins-official",
      names: ["agent-sdk-dev"],
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("connects a Library gateway to the selected workspace Agent without adding Companion bindings", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const connect = vi.spyOn(client, "libraryComposioConnectOAuth").mockRejectedValue(new Error("Offline fixture"));
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <ComposioLoginWizard
          scope={{ kind: "library", targetExecutors: ["codex", "claude"] }}
          close={vi.fn()}
          onConnected={vi.fn()}
        />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "codex" } }));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const start = document.querySelector(".conn-wiz-primary-row button");
    if (!start) throw Error("Missing connection action");
    fireEvent.click(start);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(connect.mock.calls[0]?.[0]).toEqual({
      targets: [{ executor: "codex", workspaceId: "w-main", mode: "enable" }],
      companionTarget: "none",
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("continues Discover searches in Market and reveals the installed row in the original scope", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const skills = vi.spyOn(client, "librarySkillsMarket");
  const mcp = vi.spyOn(client, "libraryMcpMarketPage");
  const install = vi.spyOn(client, "librarySkillsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  const section = (id: string) => act(() => ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": id } })));
  ui.getState().set((s) => ({
    filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "codex" },
  }));
  function Inner() {
    const api = { ui, host: store, platform: webPlatform(), overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <LibraryPage />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const discover = () => within(screen.getByRole("region", { name: "Discover" }));
    expect(skills).not.toHaveBeenCalled();
    fireEvent.click(discover().getByRole("button", { name: "Discover" }));
    const input = discover().getByRole("searchbox");
    await discover().findByText("find-skills");
    fireEvent.change(input, { target: { value: "  frontend  " } });
    await waitFor(() =>
      expect(skills).toHaveBeenCalledWith("frontend", expect.anything(), { tab: "popular", page: 0 }),
    );
    await waitFor(() => expect(discover().queryByText("find-skills")).toBeNull());
    await discover().findByText("frontend-design");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(ui.getState().filter["library:sec"]).not.toBe("market");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(ui.getState().filter).toMatchObject({
      "library:sec": "market",
      "library:marketKind": "skills",
      "library:scope": "w-main",
      "library:agentFilter": "codex",
    });
    expect(Object.values(ui.getState().filter)).not.toContain("frontend");
    expect((screen.getByRole("searchbox", { name: /skills.sh/ }) as HTMLInputElement).value).toBe("frontend");
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    const installed = await screen.findByRole("button", { name: "In Library" });
    expect(skills.mock.calls.filter(([q]) => q === "frontend")).toHaveLength(1);
    expect(install.mock.calls[0]?.[0].targets).toEqual([{ workspaceId: "w-main", executor: "codex", mode: "enable" }]);
    fireEvent.click(installed);
    const entry = store.getState().library.find((e) => e.resource.name === "frontend-design");
    expect(entry).toBeDefined();
    await waitFor(() =>
      expect(document.activeElement?.closest("[data-library-entry]")?.getAttribute("data-library-entry")).toBe(
        entry?.id,
      ),
    );
    expect(ui.getState().filter["library:revealEntry"]).toBeUndefined();

    const manage = await discover().findByRole("button", { name: /Manage in Library · frontend-design/ });
    expect(manage.textContent).toContain("In Library");
    const search = discover().getByRole("searchbox") as HTMLInputElement;
    expect(search.value).toBe("  frontend  ");
    fireEvent.click(discover().getByRole("button", { name: "Clear filter" }));
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "/local/private folder" } });
    expect(discover().getByRole("button", { name: "From Git / Folder" })).toBeTruthy();
    fireEvent.click(discover().getByRole("button", { name: "Open Market" }));
    expect((screen.getByRole("searchbox", { name: /skills.sh/ }) as HTMLInputElement).value).toBe(
      "/local/private folder",
    );
    expect(skills.mock.calls.some(([q]) => q?.includes("private"))).toBe(false);

    section("mcp");
    expect(mcp).not.toHaveBeenCalled();
    fireEvent.click(discover().getByRole("button", { name: "Open Market" }));
    expect(ui.getState().filter["library:marketKind"]).toBe("mcp");
    await waitFor(() => expect(mcp).toHaveBeenCalledWith("", expect.anything(), { view: "popular" }));
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 20000);

it("retries the same Skills page and ignores late pages after a new search", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const [skill] = await client.librarySkillsMarket!();
  if (!skill) throw new Error("Expected a fixture skill");
  const page = (prefix: string) =>
    Array.from({ length: 25 }, (_, index) => ({ ...skill, id: `${prefix}-${index}`, name: `${prefix}-${index}` }));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pages: number[] = [];
  let signal: AbortSignal | undefined;
  vi.spyOn(client, "librarySkillsMarket").mockImplementation(async (query, current, options) => {
    if (query) return [{ ...skill, name: "fresh-result" }];
    const index = options?.page ?? 0;
    pages.push(index);
    if (index === 0) return page("first");
    if (pages.length === 2) throw new Error("Offline");
    if (index === 1) return page("second");
    signal = current;
    await pending;
    return page("late");
  });
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  function Inner() {
    const api = { ui, host: store, platform: webPlatform(), overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const more = await screen.findByRole<HTMLButtonElement>("button", { name: "Load more" });
    fireEvent.click(more);
    await waitFor(() => expect(more.disabled).toBe(false));
    expect(screen.getByText("first-0")).toBeTruthy();
    fireEvent.click(more);
    await screen.findByText("second-0");
    expect(screen.getByText("first-0")).toBeTruthy();
    expect(pages).toEqual([0, 1, 1]);
    fireEvent.click(more);
    await waitFor(() => expect(more.querySelector(".loading-dots")).toBeTruthy());
    expect(pages.at(-1)).toBe(2);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "fresh" } });
    expect(signal?.aborted).toBe(true);
    await screen.findByText("fresh-result");
    await act(async () => release());
    expect(screen.queryByText("late-0")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  } finally {
    release();
    cleanup();
    store.stop();
    client.dispose();
  }
});
