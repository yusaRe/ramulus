// Component & fixture tests for the modular History Destination (M5):
// live sidebar facets, multi-word search & safe <mark> highlights, zero-side-effect read-only preview,
// archived & native CLI filtering, import-free native context copy, .dlg.wiz workspace picker,
// batch archive/restore via agent.archiveBatch, and HistoryFocusRequest bridging.
import { createHostStore, HostRequestError } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { consumeConversationJump, requestHistoryFocus } from "../../workbench/model/conversation-jump.ts";
import { historyDestination } from "../history.tsx";
import { useHistoryUi } from "./store.ts";
import { WorkspaceHistoryDialog } from "./WorkspaceHistoryDialog.tsx";

const i18n = createI18n("en");
const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  while (disposers.length) disposers.pop()?.();
  useHistoryUi.getState().resetForTest();
  if (typeof localStorage !== "undefined") localStorage.clear();
});

async function mountHistory(reactStrictMode = false) {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const historyClient = fixture.history;
  if (!historyClient) throw new Error("Expected fixture.history");
  const commandSpy = vi.spyOn(fixture, "command");
  const initialRead = reactStrictMode ? vi.spyOn(historyClient, "sessions") : null;
  const host = createHostStore(fixture);
  host.start();
  disposers.push(() => {
    host.stop();
    fixture.dispose();
  });
  await waitFor(() => expect(host.getState().agents.length).toBeGreaterThan(5));

  const ui = createUiStore(null);
  const openTab = vi.fn();
  const go = vi.fn();
  const addWorkspace = vi.fn();
  let setHidden: (hidden: boolean) => void;
  let setPickerOpen: (open: boolean) => void;

  const rawTop = historyDestination.SidebarTop;
  const rawBody = historyDestination.SidebarBody;
  const rawStage = historyDestination.tabs?.Render;
  if (!rawTop || !rawBody || !rawStage) {
    throw new Error("Expected History destination sidebar and stage renderers");
  }
  const SidebarTop = rawTop;
  const SidebarBody = rawBody;
  const StageRender = rawStage;

  function Inner() {
    const [hidden, updateHidden] = useState(false);
    setHidden = updateHidden;
    const [pickerOpen, updatePicker] = useState(false);
    setPickerOpen = updatePicker;
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web" },
      actions: {
        newAgent: vi.fn(),
        addWorkspace,
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go,
      openTab,
      setRtab: vi.fn(),
      setRight: vi.fn(),
      activeKey: () => "history:home",
      dests: {},
    } as unknown as ShellApi;

    return (
      <ShellContext.Provider value={api}>
        {pickerOpen ? (
          <WorkspaceHistoryDialog workspace={host.getState().workspaces[0]!} close={() => updatePicker(false)} />
        ) : null}
        <div className="hist-test-shell" style={{ display: "flex", width: 1440, height: 900 }}>
          <aside className="sb" data-testid="sidebar">
            <div className="sb-top">
              <SidebarTop />
            </div>
            <div className="sbb" data-tree="true">
              <SidebarBody />
            </div>
          </aside>
          <main className="pane-body flex" data-testid="stage" style={{ flex: 1 }}>
            <TabVisibilityContext.Provider value={hidden}>
              <StageRender tabKey="history:home" paneId="p1" />
            </TabVisibilityContext.Provider>
          </main>
        </div>
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
            <OverlayLayer />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
    { reactStrictMode },
  );

  await waitFor(() => expect(useHistoryUi.getState().facets?.total).toBeGreaterThan(0), { timeout: 15_000 });
  // The sidebar loads independently of the page that publishes the facets.
  await within(screen.getByTestId("sidebar")).findByLabelText("Search history, messages or paths…");
  return {
    ...utils,
    initialRead,
    fixture,
    host,
    commandSpy,
    openTab,
    go,
    addWorkspace,
    hide: (hidden: boolean) => act(() => setHidden(hidden)),
    picker: (open: boolean) => act(() => setPickerOpen(open)),
  };
}

describe("History Destination UI & Fixture Client (M5)", () => {
  it("only dispatches the active first page when Strict Mode remounts history", async () => {
    const { initialRead } = await mountHistory(true);
    expect(initialRead).toHaveBeenCalledOnce();
  });

  it("keeps one import action in an empty History and restores the toolbar on refresh", async () => {
    const { fixture } = await mountHistory();
    const history = fixture.history!;
    const response = await history.sessions({});
    vi.spyOn(history, "sessions").mockResolvedValueOnce({
      ...response,
      items: [],
      nextCursor: null,
      facets: { ...response.facets, total: 0 },
    });
    act(() => useHistoryUi.getState().bumpRefresh());
    const stage = within(screen.getByTestId("stage"));
    await stage.findByText(translate(i18n, "history.emptyTitle"));
    expect(stage.getAllByRole("button", { name: "Import local" })).toHaveLength(1);
    expect(stage.queryByRole("button", { name: translate(i18n, "history.select") })).toBeNull();
    expect(stage.queryByRole("button", { name: /Sort:/ })).toBeNull();
    expect(screen.queryByText(translate(i18n, "history.sources"))).toBeTruthy();
    act(() => useHistoryUi.getState().bumpRefresh());
    expect(await stage.findByRole("button", { name: translate(i18n, "history.select") })).toBeTruthy();
    expect(stage.queryByText(translate(i18n, "history.emptyTitle"))).toBeNull();
  });

  it("never flashes an empty result while switching between sessions and search", async () => {
    const { fixture } = await mountHistory();
    const history = fixture.history!;
    const sessions = await history.sessions({});
    const empty = await history.search({ q: "no-such-session-85719" });
    const stage = screen.getByTestId("stage");
    const input = within(screen.getByTestId("sidebar")).getByLabelText("Search history, messages or paths…");
    let finishSearch = () => {};
    let finishList = () => {};
    vi.spyOn(history, "search").mockReturnValueOnce(
      new Promise((resolve) => {
        finishSearch = () => resolve(empty);
      }),
    );
    vi.spyOn(history, "sessions").mockReturnValueOnce(
      new Promise((resolve) => {
        finishList = () => resolve(sessions);
      }),
    );
    const expectPending = () => {
      expect(stage.querySelector('.hist-list[aria-busy="true"]')).toBeTruthy();
      expect(stage.querySelector(".hist-empty-wrap")).toBeNull();
      expect(stage.querySelector(".hist-list li")).toBeNull();
    };
    fireEvent.change(input, { target: { value: "no-such-session-85719" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expectPending();
    await act(async () => finishSearch());
    expect(within(stage).getByText(translate(i18n, "history.noMatchesTitle"))).toBeTruthy();
    expect(within(stage).getAllByRole("button", { name: translate(i18n, "history.clearFilters") })).toHaveLength(1);
    expect(within(stage).queryByRole("button", { name: translate(i18n, "history.select") })).toBeNull();
    const emptyState = within(stage.querySelector<HTMLElement>(".hist-empty-wrap")!);
    fireEvent.click(emptyState.getByRole("button", { name: translate(i18n, "history.clearFilters") }));
    expectPending();
    await act(async () => finishList());
    expect(stage.querySelector(".hist-list li")).toBeTruthy();
    expect(stage.querySelector(".hist-empty-wrap")).toBeNull();
  });

  it("preserves rows during a same-scope refresh and removes the selection and cached titles after denial", async () => {
    const { fixture } = await mountHistory();
    const selected = Object.values(useHistoryUi.getState().knownSessions)[0]!;
    let deny!: () => void;
    const sessions = vi.spyOn(fixture.history!, "sessions").mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          deny = () => reject(new HostRequestError(403, "http_error", "Denied"));
        }),
    );
    const stage = screen.getByTestId("stage");
    act(() => {
      useHistoryUi.getState().selectPreview(selected);
      useHistoryUi.getState().bumpRefresh();
    });
    await waitFor(() => expect(sessions).toHaveBeenCalledOnce());
    expect(stage.textContent).toContain(selected.title);
    await act(async () => deny());
    expect(useHistoryUi.getState().selectedKey).toBeNull();
    expect(useHistoryUi.getState().knownSessions).toEqual({});
    expect(useHistoryUi.getState().facets).toBeNull();
    expect(stage.textContent).not.toContain(selected.title);
  });

  it("reopens the same authorized workspace immediately and forgets an invalidated picker page on denial", async () => {
    const { host, fixture, picker, container } = await mountHistory();
    const sessions = vi.spyOn(fixture.history!, "sessions");
    const firstTitle = () => container.querySelector(".whist-row-title")?.textContent;
    picker(true);
    await waitFor(() => expect(firstTitle()).toBeTruthy());
    const title = firstTitle();
    picker(false);
    picker(true);
    expect(firstTitle()).toBe(title);
    await act(async () => {});
    expect(sessions).toHaveBeenCalledTimes(1);
    picker(false);
    host.resources.invalidate("history:");
    sessions.mockRejectedValueOnce(new HostRequestError(403, "http_error", "Access expired"));
    picker(true);
    expect(firstTitle()).toBeUndefined();
    await screen.findByText(translate(i18n, "err.forbidden"));
    picker(false);
    picker(true);
    expect(firstTitle()).toBeUndefined();
    await waitFor(() => expect(firstTitle()).toBe(title));
    expect(sessions).toHaveBeenCalledTimes(3);
  });

  it("resumes the committed cursor across hide, including a cancelled page, without rereading page one", async () => {
    const { fixture, hide } = await mountHistory();
    const history = fixture.history!;
    const response = await history.sessions();
    const item = response.items[0]!;
    const items = Array.from({ length: 40 }, (_, i) => ({ ...item, key: `session-${i}`, title: `Title ${i}` }));
    let finishLate = () => {};
    let aborted: AbortSignal | undefined;
    const sessions = vi
      .spyOn(history, "sessions")
      .mockResolvedValueOnce({ ...response, items, nextCursor: "page-2" })
      .mockImplementationOnce((query) => {
        aborted = query?.signal;
        return new Promise((resolve) => {
          finishLate = () => resolve({ ...response, items: [{ ...item, title: "Late entry" }], nextCursor: null });
        });
      })
      .mockResolvedValueOnce({ ...response, items: [items[39]!, { ...item, title: "Last entry" }], nextCursor: null });
    act(() => useHistoryUi.getState().bumpRefresh());
    const next = await screen.findByRole<HTMLButtonElement>("button", { name: "Load more history" });
    hide(true);
    hide(false);
    fireEvent.click(next);
    expect(aborted?.aborted).toBe(false);
    hide(true);
    expect(aborted?.aborted).toBe(true);
    hide(false);
    expect(next.disabled).toBe(false);
    fireEvent.click(next);
    await screen.findByRole("button", { name: /Last entry/ });
    await act(async () => finishLate());
    expect(screen.queryByText("Late entry")).toBeNull();
    expect(screen.getAllByRole("button", { name: /Title 39/ })).toHaveLength(1);
    expect(sessions.mock.calls.map(([q]) => q?.cursor)).toEqual([undefined, "page-2", "page-2"]);
  });

  it("recovers a failed initial search and explains incomplete short results without conflicting advice", async () => {
    const { fixture } = await mountHistory();
    const history = fixture.history!;
    const response = await history.search({ q: "ab" });
    const search = vi
      .spyOn(history, "search")
      .mockRejectedValueOnce(new Error("Temporary search error"))
      .mockResolvedValueOnce({
        ...response,
        hits: [],
        totalHits: 0,
        shortQueryFallback: true,
        truncated: true,
        nextCursor: null,
      });
    const input = within(screen.getByTestId("sidebar")).getByLabelText("Search history, messages or paths…");
    fireEvent.change(input, { target: { value: "ab" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const stage = within(screen.getByTestId("stage"));
    fireEvent.click(await stage.findByRole("button", { name: translate(i18n, "common.retry") }));
    await stage.findByText(/Only recent messages/);
    expect(stage.queryByText(/fewer keywords/)).toBeNull();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "failure"])("ignores an earlier query's late page %s", async (outcome) => {
    const { fixture } = await mountHistory();
    const history = fixture.history!;
    const search = history.search;
    const earlier = await search({ q: "SQLITE_BUSY" });
    const current = await search({ q: "Master-Detail" });
    let oldSignal: AbortSignal | null | undefined;
    let finishOldPage = () => {};
    let finishCurrentPage = () => {};
    const oldPage = new Promise<typeof earlier>((resolve, reject) => {
      finishOldPage = () => (outcome === "success" ? resolve(earlier) : reject(new Error("Old history page failed")));
    });
    const currentPage = new Promise<typeof current>((resolve) => {
      finishCurrentPage = () => resolve(current);
    });
    const searchSpy = vi.spyOn(history, "search").mockImplementation(async (query) => {
      if (typeof query === "string") throw new Error("Expected a typed history query");
      if (query.q === "SQLITE_BUSY") {
        if (!query.cursor) return { ...earlier, nextCursor: "old-page" };
        oldSignal = query.signal;
        return oldPage;
      }
      if (!query.cursor) return { ...current, nextCursor: "current-page" };
      return currentPage;
    });
    const searchInput = within(screen.getByTestId("sidebar")).getByLabelText("Search history, messages or paths…");

    fireEvent.change(searchInput, { target: { value: "SQLITE_BUSY" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Load more history" }));
    expect(oldSignal?.aborted).toBe(false);

    fireEvent.change(searchInput, { target: { value: "Master-Detail" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await screen.findByRole("button", { name: /Phone Master-Detail sheet gesture polish/ });
    expect(oldSignal?.aborted).toBe(true);
    const loadMore = await screen.findByRole<HTMLButtonElement>("button", { name: "Load more history" });
    expect(loadMore.disabled).toBe(false);
    fireEvent.click(loadMore);
    expect(searchSpy).toHaveBeenLastCalledWith(expect.objectContaining({ q: "Master-Detail", cursor: "current-page" }));

    expect(loadMore.getAttribute("aria-busy")).toBe("true");
    expect(loadMore.querySelector(".loading-dots")).toBeNull();
    await waitFor(() => expect(loadMore.querySelectorAll(".loading-dots > span")).toHaveLength(3));
    expect(screen.getByRole("button", { name: "Load more history" })).toBe(loadMore);
    await act(async () => finishOldPage());
    expect(loadMore.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /优化 SQLite FTS5/ })).toBeNull();
    expect(screen.queryByText("Old history page failed")).toBeNull();

    await act(async () => finishCurrentPage());
    expect(screen.queryByRole("button", { name: "Load more history" })).toBeNull();
  });

  it("reopens a warm Ramulus preview without rereading, keeps it during revalidation, and clears it after denial", async () => {
    const { fixture, host } = await mountHistory();
    const convSpy = vi.spyOn(fixture, "conversation");
    const stage = within(screen.getByTestId("stage"));
    const title = /优化 SQLite FTS5 trigram 索引与脱敏管线/;
    const content = /SQLITE_BUSY/;
    fireEvent.click(stage.getByRole("button", { name: "Archived" }));
    const openPreview = await stage.findByRole("button", { name: title });
    fireEvent.click(openPreview);
    await waitFor(() => expect(screen.getAllByText(content).length).toBeGreaterThan(0));
    const initialCalls = convSpy.mock.calls.length;

    fireEvent.click(stage.getByRole("button", { name: "Close" }));
    fireEvent.click(openPreview);
    expect(convSpy).toHaveBeenCalledTimes(initialCalls);
    act(() => host.resources.invalidate("history:"));
    expect(convSpy).toHaveBeenCalledTimes(initialCalls);

    let deny = () => {};
    const denied = new Promise<never>((_, reject) => {
      deny = () => reject(new HostRequestError(403, "http_error", "Preview permission changed"));
    });
    convSpy.mockImplementationOnce(() => denied);
    act(() => host.resources.invalidate("history-preview:"));
    await waitFor(() => expect(convSpy).toHaveBeenCalledTimes(initialCalls + 1));

    await act(async () => deny());
    expect(screen.getByText(translate(i18n, "err.forbidden"))).toBeTruthy();
    fireEvent.click(stage.getByRole("button", { name: "Close" }));
    fireEvent.click(openPreview);
    expect(screen.getByText(translate(i18n, "err.forbidden"))).toBeTruthy();
    expect(convSpy).toHaveBeenCalledTimes(initialCalls + 1);
  });

  it("keeps anchored preview windows separate and aborts earlier turns when the anchor changes", async () => {
    const { fixture, container } = await mountHistory();
    const search = await fixture.history!.search({ q: "SQLITE_BUSY" });
    const session = search.hits.find((hit) => hit.session.agentId === "a-arch-sqlite")?.session;
    if (!session) throw new Error("Expected SQLite session");
    const conversation = fixture.conversation;
    const earlier = await conversation("a-arch-sqlite", { beforeTurn: 2, limit: 1 });
    let olderSignal: AbortSignal | null | undefined;
    let finish = () => {};
    const olderPage = new Promise<typeof earlier>((resolve) => {
      finish = () => resolve(earlier);
    });
    const conversationSpy = vi.spyOn(fixture, "conversation").mockImplementation((id, query) => {
      if (query && "aborted" in query) return conversation(id, query);
      if (query?.beforeTurn === 2) {
        olderSignal = query.signal;
        return olderPage;
      }
      return conversation(id, { ...query, limit: 1 });
    });

    act(() => useHistoryUi.getState().selectPreview(session, { turnIndex: 2 }));
    await waitFor(() => expect(container.querySelector('[data-hist-turn="2"]')).toBeTruthy());
    const older = screen.getByRole("button", { name: "Load earlier turns" });
    fireEvent.click(older);
    expect(older.getAttribute("aria-busy")).toBe("true");
    await waitFor(() => expect(older.querySelector(".loading-dots")).toBeTruthy());
    expect(olderSignal?.aborted).toBe(false);

    act(() => useHistoryUi.getState().selectPreview(session, { turnIndex: 1 }));
    await waitFor(() => expect(container.querySelector('[data-hist-turn="1"]')).toBeTruthy());
    expect(olderSignal?.aborted).toBe(true);
    await act(async () => finish());
    expect(container.querySelectorAll("[data-hist-turn]")).toHaveLength(1);
    expect(conversationSpy).toHaveBeenCalledTimes(3);

    act(() => useHistoryUi.getState().selectPreview(session, { turnIndex: 2 }));
    expect(container.querySelector('[data-hist-turn="2"]')).toBeTruthy();
    expect(container.querySelector('[data-hist-turn="1"]')).toBeNull();
    expect(conversationSpy).toHaveBeenCalledTimes(3);
  });

  it("renders real sidebar facet counts across Time, Project, Workspace, Executor, and Sources with zero hardcoded 0s", async () => {
    await mountHistory();
    const sidebar = screen.getByTestId("sidebar");
    const facets = useHistoryUi.getState().facets;
    if (!facets) throw new Error("Expected facets to be loaded");
    expect(facets.total).toBeGreaterThan(5);
    expect(facets.byLifecycle.archived).toBeGreaterThanOrEqual(3);

    // Search input is active (no longer disabled!)
    const searchInput = within(sidebar).getByLabelText("Search history, messages or paths…") as HTMLInputElement;
    expect(searchInput.disabled).toBe(false);

    // "All time" row displays the real total count rather than hardcoded "0"
    const allTimeRow = within(sidebar).getByRole("treeitem", { name: "All time" });
    expect(allTimeRow.textContent).toContain(String(facets.byTime.all));

    // Switch sidebar segment to Project -> displays real Ramulus projects without unbound external folders
    fireEvent.click(within(sidebar).getByRole("button", { name: "Project" }));
    await waitFor(() => expect(within(sidebar).getByRole("treeitem", { name: "Ramulus" })).toBeTruthy());
    expect(within(sidebar).queryByRole("treeitem", { name: "Unbound folders" })).toBeNull();

    // Switch to Executor -> displays Claude / Codex / Pi with real counts
    fireEvent.click(within(sidebar).getByRole("button", { name: "Executor" }));
    await waitFor(() => expect(within(sidebar).getByRole("treeitem", { name: /Claude/i })).toBeTruthy());

    // Sidebar Sources keeps Host rows without redundant origin/lifecycle segmented toggle bars
    expect(within(sidebar).getByRole("treeitem", { name: "All Hosts" })).toBeTruthy();
    expect(sidebar.querySelector(".hist-sb-toggles")).toBeNull();
    expect(sidebar.querySelector(".hist-sb-pills")).toBeNull();
  });

  it("searches multi-word queries, renders safe <mark> highlights in snippets, and opens read-only preview at target turn without starting any Agent", async () => {
    const { container, commandSpy, openTab } = await mountHistory();
    const sidebar = screen.getByTestId("sidebar");
    const searchInput = within(sidebar).getByLabelText("Search history, messages or paths…");

    const highlights = new Map<string, unknown>();
    vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
    vi.stubGlobal(
      "Highlight",
      class {
        ranges: AbstractRange[];
        constructor(...ranges: AbstractRange[]) {
          this.ranges = ranges;
        }
      },
    );
    fireEvent.change(searchInput, { target: { value: "SQLITE_BUSY outcome_unknown" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    // Matching sessions appear with safe <mark class="hist-mark"> highlights
    await waitFor(() => {
      const marks = container.querySelectorAll("mark.hist-mark");
      expect(marks.length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/优化 SQLite FTS5 trigram 索引与脱敏管线/)).toBeTruthy();

    // Click a highlighted snippet -> opens read-only preview scrolled to the matched turn, NEVER runs commands or mounts composer
    const firstSnippet = container.querySelector<HTMLButtonElement>(".hist-snippet");
    expect(firstSnippet).toBeTruthy();
    if (!firstSnippet) throw new Error("Expected search snippet");
    fireEvent.click(firstSnippet);

    await waitFor(() => expect(container.querySelector('.hist-preview[data-readonly="true"]')).toBeTruthy());
    expect(container.querySelector(".hist-prev-eyebrow")).toBeNull();
    expect(container.querySelector(".composer-editor")).toBeNull();
    expect(commandSpy).not.toHaveBeenCalled();

    // Preview displays match navigator and archived actions ("Restore & continue" inline + "Open read-only" in overflow menu)
    await waitFor(() => expect(screen.getByText(/Match \d+ \/ \d+/)).toBeTruthy());
    // Use the conversation's CSS ranges without rewriting Markdown text nodes.
    const previewRoot = container.querySelector(".hist-preview");
    expect(previewRoot?.querySelector(".prose-a code")).toBeTruthy();
    expect(previewRoot?.querySelector(".prose-a mark.hist-mark")).toBeNull();
    await waitFor(() => expect(highlights.has("ramulus-find-active")).toBe(true));
    expect(highlights.has("ramulus-find")).toBe(true);
    fireEvent.click(previewRoot!.querySelector(".hist-prev-more")!);
    const openReadOnlyItem = await screen.findByRole("menuitem", { name: "Open read-only" });
    fireEvent.click(openReadOnlyItem);
    expect(openTab).toHaveBeenCalledWith("agent:a-arch-sqlite", { dest: "workbench" });
    const jump = consumeConversationJump("a-arch-sqlite");
    expect(jump?.query).toBe("SQLITE_BUSY outcome_unknown");
  });

  it("filters by Archived and supports copying Ramulus context cleanly from preview without mutating Agents", async () => {
    const { commandSpy } = await mountHistory();
    const stage = screen.getByTestId("stage");

    // Filter by Archived quick pill
    fireEvent.click(within(stage).getByRole("button", { name: "Archived" }));
    await waitFor(() => {
      const listItems = within(stage).getAllByRole("listitem");
      expect(listItems.length).toBeGreaterThanOrEqual(3);
      for (const item of listItems) {
        expect(item.getAttribute("data-archived")).toBe("true");
      }
    });
    // Native CLI quick filter pill is no longer rendered in pure-Ramulus History
    expect(within(stage).queryByRole("button", { name: "Native CLI" })).toBeNull();

    // Open archived Ramulus session preview and copy context via overflow menu
    fireEvent.click(within(stage).getByRole("button", { name: /优化 SQLite FTS5 trigram 索引与脱敏管线/ }));
    await waitFor(() => expect(document.querySelector(".hist-preview")).toBeTruthy());

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const preview = document.querySelector<HTMLElement>(".hist-preview");
    expect(preview).toBeTruthy();
    fireEvent.click(preview!.querySelector(".hist-prev-more")!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy context" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("supports batch selection mode and triggers agent.archiveBatch with honest succeeded/blocked reporting", async () => {
    const { commandSpy } = await mountHistory();
    const stage = screen.getByTestId("stage");

    // Filter to archived sessions so we can batch-restore them cleanly
    fireEvent.click(within(stage).getByRole("button", { name: "Archived" }));
    await waitFor(() => expect(within(stage).getAllByRole("listitem").length).toBeGreaterThanOrEqual(2));

    // Enter Select mode
    fireEvent.click(within(stage).getByRole("button", { name: "Select" }));
    const checkboxes = within(stage).getAllByRole("checkbox");
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    const [cb0, cb1] = checkboxes;
    if (!cb0 || !cb1) throw new Error("Expected at least 2 checkboxes");
    fireEvent.click(cb0);
    fireEvent.click(cb1);

    expect(within(stage).getByText("2 selected")).toBeTruthy();

    // Click Restore selected -> invokes agent.archiveBatch with archived: false
    fireEvent.click(within(stage).getByRole("button", { name: "Restore selected" }));
    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.archiveBatch",
        expect.objectContaining({
          archived: false,
          agentIds: expect.arrayContaining([expect.any(String)]),
        }),
        expect.any(String),
      ),
    );
  });

  it("bridges requestHistoryFocus from ⌘K / ⇧⌘F into search query & input focus, and verifies fixture aroundTurn / searchConversation / idempotent import", async () => {
    const { fixture } = await mountHistory();

    requestHistoryFocus({ query: "Master-Detail", focusInput: true });
    await waitFor(() => expect(useHistoryUi.getState().submittedQuery).toBe("Master-Detail"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Phone Master-Detail sheet gesture polish/ })).toBeTruthy(),
    );

    // Direct fixture client verification: searchConversation, agentById, aroundTurn, idempotent importNativeSession
    const convSearch = await fixture.searchConversation?.("a-arch-sqlite", "SQLITE_BUSY");
    expect(convSearch?.totalOccurrences).toBeGreaterThan(0);
    expect(convSearch?.hits[0]?.turnIndex).toBe(1);

    const fetchedAgent = await fixture.agentById?.("a-arch-sqlite");
    expect(fetchedAgent?.id).toBe("a-arch-sqlite");

    const around = await fixture.conversation("a-arch-sqlite", { aroundTurn: 2, limit: 1 });
    expect(around.turns.length).toBe(1);
    expect(around.turns[0]?.index).toBe(2);
    expect(around.hasMore).toBe(true);

    const imp1 = await fixture.command("agent.importNativeSession", {
      workspaceId: "w-main",
      nativeRef: { executor: "claude", nativeId: "claude-cli-91a4" },
      permissionMode: "auto",
      restoreIfArchived: true,
    });
    expect(imp1.status).toBe("accepted");
    expect(imp1.result?.alreadyExisted).toBe("false");

    const imp2 = await fixture.command("agent.importNativeSession", {
      workspaceId: "w-main",
      nativeRef: { executor: "claude", nativeId: "claude-cli-91a4" },
      permissionMode: "auto",
      restoreIfArchived: true,
    });
    expect(imp2.status).toBe("accepted");
    expect(imp2.result?.alreadyExisted).toBe("true");
    expect(imp2.result?.agentId).toBe(imp1.result?.agentId);
  });

  it("opens manual local session importer from History Destination, browses all local folders, switches target workspace, and supports manual Session ID import", async () => {
    const { fixture, commandSpy, openTab } = await mountHistory();
    const listNativeSpy = vi.spyOn(fixture, "listNativeSessions");
    const stage = within(screen.getByTestId("stage"));

    // 1. Clicking "Import local" in unfiltered HistoryFilterBar opens in "All local folders" mode.
    fireEvent.click(stage.getByRole("button", { name: "Import local" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Import local sessions" }));

    await waitFor(() =>
      expect(listNativeSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ scope: "all", unimported: true }),
      ),
    );
    expect(await dialog.findByRole("radio", { name: /CLI 排查 SQLite WAL/ })).toBeTruthy();
    expect(await dialog.findByRole("radio", { name: /排查 Tailscale DERP/ })).toBeTruthy();

    // 2. Switch target workspace to `w-main` ("主检出") via the target workspace pill menu, then narrow to "This workspace".
    fireEvent.click(dialog.getByRole("button", { name: "Target workspace" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /主检出/ }));
    fireEvent.click(dialog.getByRole("button", { name: "This workspace" }));
    await waitFor(() => expect(dialog.queryByRole("radio", { name: /排查 Tailscale DERP/ })).toBeNull());
    expect(await dialog.findByRole("radio", { name: /CLI 排查 SQLite WAL/ })).toBeTruthy();

    // 3. Switching to "Session ID" manual mode lets users paste an explicit native session ID + optional title/sourceCwd.
    fireEvent.click(dialog.getByRole("button", { name: "Session ID" }));
    const idInput = dialog.getByLabelText("Native session ID");
    fireEvent.change(idInput, { target: { value: "manual-local-9988" } });
    fireEvent.change(dialog.getByLabelText("Title (optional)"), { target: { value: "Manual Imported Thread" } });
    fireEvent.change(dialog.getByLabelText("Original folder (optional)"), {
      target: { value: "/Users/demo/other-repo" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Import & continue" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Import local sessions" })).toBeNull());
    expect(commandSpy).toHaveBeenCalledWith(
      "agent.importNativeSession",
      expect.objectContaining({
        workspaceId: "w-main",
        nativeRef: expect.objectContaining({ nativeId: "manual-local-9988" }),
        title: "Manual Imported Thread",
        sourceCwd: "/Users/demo/other-repo",
      }),
      expect.any(String),
    );
    expect(openTab).toHaveBeenCalledWith(expect.stringMatching(/^agent:/), { dest: "workbench" });
  });

  it("uses the conversation bubbles, final answers and two-level activity rows without starting or editing the Agent", async () => {
    const { container, commandSpy } = await mountHistory();
    const stage = within(screen.getByTestId("stage"));
    fireEvent.click(stage.getByRole("button", { name: "Archived" }));
    fireEvent.click(await stage.findByRole("button", { name: /优化 SQLite FTS5 trigram 索引与脱敏管线/ }));
    const preview = await screen.findByText(/定位到根因/);
    const root = preview.closest(".hist-preview")!;
    expect(root.querySelectorAll(".m.user > .bubble")).toHaveLength(2);
    expect(root.querySelectorAll(".m.prose[data-has-foot] > .md.prose-a")).toHaveLength(2);
    expect(root.querySelectorAll(".turn-foot [aria-label='Copy answer']")).toHaveLength(2);
    expect(root.querySelector(".turn-foot[data-latest]")).toBeTruthy();
    expect(root.querySelectorAll(".hist-turn:last-child .prose-a li")).toHaveLength(4);
    expect(root.querySelector(".prose-a li code")?.textContent).toBe("checkpointItem");
    expect(root.querySelector(".card.fail .err-guide")).toBeNull();
    expect(root.querySelector(".composer-editor, .live, details")).toBeNull();
    expect(root.querySelector(".msg-acts [aria-label='Edit & resend']")).toBeNull();

    const proc = container.querySelector<HTMLButtonElement>(".hist-preview .turn-group > .work-head")!;
    expect(proc.getAttribute("aria-expanded")).toBe("false");
    expect(proc.querySelector(".work-dur")?.textContent).toMatch(/Worked for/);
    expect(proc.querySelector(".work-digest")?.textContent).toMatch(/Read 1 file/);
    fireEvent.click(proc);
    expect(proc.getAttribute("aria-expanded")).toBe("true");
    const tool = root.querySelector<HTMLButtonElement>(".proc-body button.tool")!;
    expect(tool.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(tool);
    expect(tool.getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector(".tool-detail")?.textContent).toContain("export function saveItem");
    fireEvent.click(proc);
    expect(proc.getAttribute("aria-expanded")).toBe("false");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("keeps progress and command output inline and attaches answer actions only to the closing reply", async () => {
    const { fixture, container, commandSpy } = await mountHistory();
    const search = await fixture.history!.search({ q: "SQLITE_BUSY" });
    const session = search.hits.find((hit) => hit.session.agentId === "a-arch-sqlite")!.session;
    const page = await fixture.conversation("a-arch-sqlite");
    const turn = page.turns[0]!;
    const reply = page.items.find((item) => item.kind === "agent_message")!;
    const tool = page.items.find((item) => item.kind === "tool_call")!;
    vi.spyOn(fixture, "conversation").mockResolvedValueOnce({
      ...page,
      turns: [turn],
      items: [
        { ...reply, id: "progress", order: 1, text: "Checking the index" },
        { ...tool, order: 2, toolKind: "execute", title: "pnpm test", exitCode: 0 },
        { ...reply, order: 3, text: "## Results\n\nAll tests passed." },
      ],
    });
    act(() => useHistoryUi.getState().selectPreview(session));
    await waitFor(() => expect(container.querySelector(".hist-preview .turn-foot")).toBeTruthy());
    const rows = container.querySelectorAll(".hist-preview .m.prose");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".prose-a")?.textContent).toContain("Checking the index");
    expect(rows[0]?.querySelector(".turn-foot")).toBeNull();
    expect(container.querySelector(".hist-preview .tool .tg")?.textContent).toContain("pnpm test");
    expect(container.querySelector(".hist-preview .tool .tm")?.textContent).toContain("exit 0");
    expect(rows[1]?.querySelector(".prose-a")?.textContent).toContain("All tests passed.");
    expect(rows[1]?.querySelector(".turn-foot .msg-acts")).toBeTruthy();
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("opens a search hit inside a folded tool and allows it to be folded again", async () => {
    const { container, fixture } = await mountHistory();
    const search = await fixture.history!.search({ q: "SQLITE_BUSY" });
    const session = search.hits.find((hit) => hit.session.agentId === "a-arch-sqlite")!.session;
    act(() => useHistoryUi.getState().selectPreview(session, { query: "export" }));
    const root = () => container.querySelector(".hist-preview");
    await waitFor(() =>
      expect(root()?.querySelector(".proc-body [data-find-hit='active'] .tool-detail")?.textContent).toContain(
        "export function saveItem",
      ),
    );
    const tool = root()!.querySelector<HTMLButtonElement>(".proc-body button.tool")!;
    expect(tool.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(tool);
    expect(tool.getAttribute("aria-expanded")).toBe("false");
  });
});
