import { createHostStore, type HostClient, type HostStore } from "@ramulus/client";
import type {
  Agent,
  ConversationSearchResponse,
  Conversation as CoreConversation,
  HistorySearchResponse,
  Item,
  Turn,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHistoryUi } from "../destinations/history/store.ts";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { Palette } from "../shell/Palette.tsx";
import {
  applyShortcutPreset,
  defaultShortcutPrefs,
  findShortcutConflicts,
  primaryChord,
  resolveShortcutEvent,
  SHORTCUT_BY_ID,
  SHORTCUT_PRESETS,
  setShortcutChords,
} from "../state/shortcuts.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { Conversation } from "./Conversation.tsx";
import { workbenchDest } from "./index.tsx";
import {
  consumeConversationJump,
  consumeHistoryFocus,
  requestConversationJump,
  subscribeHistoryFocus,
} from "./model/conversation-jump.ts";
import { buildEntries } from "./model/entries.ts";
import { type ThreadActions, type ThreadMeta, ThreadView, type ThreadViewHandle } from "./Thread.tsx";
import { clearScrollMemoryForTests } from "./use-thread-scroll.ts";

const ORIGINAL_CSS_DESC = Object.getOwnPropertyDescriptor(globalThis, "CSS");

afterEach(() => {
  cleanup();
  clearScrollMemoryForTests();
  consumeHistoryFocus();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (globalThis as { Highlight?: unknown }).Highlight;
  if (ORIGINAL_CSS_DESC) {
    Object.defineProperty(globalThis, "CSS", ORIGINAL_CSS_DESC);
  } else {
    delete (globalThis as { CSS?: unknown }).CSS;
  }
});

function makeAgent(id = "a-find"): Agent {
  return {
    id,
    workspaceId: "w-1",
    title: "Find Test Agent",
    executor: "codex",
    model: "gpt-5",
    effort: null,
    permissionMode: "ask",
    state: "idle",
    parentId: null,
    forkOf: null,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

function makeActions(agent: Agent): ThreadActions {
  return {
    agent,
    openFile: vi.fn(),
    openDiff: vi.fn(),
    answerPermission: vi.fn(),
    focusQuestion: vi.fn(),
    stop: vi.fn(),
    canStop: true,
    inspectTurn: vi.fn(),
    checkTurn: vi.fn(),
    restoreInput: vi.fn(),
    copy: vi.fn(),
    onLink: vi.fn(),
  };
}

function emptyMeta(extra?: Partial<ThreadMeta>): ThreadMeta {
  return {
    unresolvedTurnId: null,
    checkingTurn: null,
    restorableTurnId: null,
    requestErrors: {},
    pendingRequests: new Set(),
    ...extra,
  };
}

function makeEmptyFacets() {
  return {
    total: 0,
    byTime: { all: 0, day: 0, yesterday: 0, week: 0, month: 0, older: 0 },
    byOrigin: { ramulus: 0, native: 0 },
    byLifecycle: { active: 0, archived: 0 },
    byProject: [],
    byWorkspace: [],
    byExecutor: [],
    byHost: [],
  };
}

describe("M6 shortcuts registry & global search-history", () => {
  it("registers conversation-find and search-history with zero conflicts across all presets", () => {
    expect(SHORTCUT_BY_ID["conversation-find"]).toMatchObject({
      id: "conversation-find",
      group: "conversation",
      scope: "conversation",
      label: "keys.conversationFind",
      defaults: ["⌘F"],
    });
    expect(SHORTCUT_BY_ID["search-history"]).toMatchObject({
      id: "search-history",
      group: "commands",
      scope: "global",
      label: "keys.searchHistory",
      defaults: ["⇧⌘F"],
    });

    for (const preset of SHORTCUT_PRESETS) {
      const prefs = applyShortcutPreset(defaultShortcutPrefs(), preset.id);
      expect(findShortcutConflicts(prefs).size, `preset ${preset.id} conflicts`).toBe(0);
    }

    const webSafe = applyShortcutPreset(defaultShortcutPrefs(), "web-safe");
    expect(primaryChord("search-history", webSafe)).not.toBe("⇧⌘F");
    expect(primaryChord("search-history", webSafe)).toBeTruthy();

    // Scoped resolution isolates conversation-find from global scope
    const cmdF = { key: "f", code: "KeyF", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const shiftCmdF = { key: "F", code: "KeyF", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    expect(resolveShortcutEvent(cmdF, defaultShortcutPrefs(), { mac: true, scopes: ["global", "tabs"] })).toBeNull();
    expect(resolveShortcutEvent(cmdF, defaultShortcutPrefs(), { mac: true, scopes: ["conversation"] })).toBe(
      "conversation-find",
    );
    expect(resolveShortcutEvent(shiftCmdF, defaultShortcutPrefs(), { mac: true, scopes: ["global", "tabs"] })).toBe(
      "search-history",
    );
  });

  it("handles global search-history shortcut in Shell by navigating to History and requesting input focus", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    let focusSignalled = false;
    const unsub = subscribeHistoryFocus(() => {
      focusSignalled = true;
    });
    try {
      fireEvent.keyDown(window, { key: "F", code: "KeyF", ...primaryModifier(), shiftKey: true });
      expect(focusSignalled).toBe(true);
      await waitFor(() => {
        expect(document.querySelector(".dest-switcher")?.textContent).toContain("历史");
      });
    } finally {
      unsub();
    }

    store.stop();
    client.dispose();
  });
});

describe("ThreadViewHandle virtualized scrollToEntry, find attributes & auto-expand", () => {
  it("scrolls to off-screen single and stacked entries in virtualized mode (>80 units)", () => {
    const agent = makeAgent("a-virt");
    const actions = makeActions(agent);
    const turns: Turn[] = [];
    const items: Item[] = [];

    // 48 turns * 2 units (user + prose) + 1 live stack = >95 units (>80 virtualize threshold)
    for (let i = 1; i <= 48; i++) {
      const turnId = `t-${i}`;
      turns.push({
        id: turnId,
        agentId: agent.id,
        index: i,
        status: "completed",
        startedAt: i * 1000,
        endedAt: i * 1000 + 500,
        message: null,
      });
      items.push(
        {
          id: `u-${i}`,
          agentId: agent.id,
          turnId,
          order: 0,
          createdAt: i * 1000,
          kind: "user_message",
          text: `Prompt number ${i}`,
          mentions: [],
        },
        {
          id: `p-${i}`,
          agentId: agent.id,
          turnId,
          order: 1,
          createdAt: i * 1000 + 200,
          kind: "agent_message",
          text: `Answer number ${i}`,
          streaming: false,
        },
      );
    }
    // Add an active turn with an activity stack (think + tools) at the end
    turns.push({
      id: "t-49",
      agentId: agent.id,
      index: 49,
      status: "running",
      startedAt: 49_000,
      endedAt: null,
      message: null,
    });
    items.push(
      {
        id: "r-stack",
        agentId: agent.id,
        turnId: "t-49",
        order: 0,
        createdAt: 49_100,
        kind: "reasoning",
        text: "Stacked reasoning needle",
        streaming: false,
      },
      {
        id: "tc-stack",
        agentId: agent.id,
        turnId: "t-49",
        order: 1,
        createdAt: 49_200,
        kind: "tool_call",
        callId: "c-stack",
        toolKind: "execute",
        title: "echo stack-needle",
        input: null,
        output: "stack-needle-output",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
    );

    const entries = buildEntries(turns, items);
    const i18n = createI18n("en");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const threadRef = createRef<ThreadViewHandle>();
    const scrollIntoViewSpy = vi.fn();

    const scrollElBox: { current: HTMLDivElement | null } = { current: null };
    function Harness() {
      const overlays = useOverlays();
      const scrollRef = useRef<HTMLDivElement>(null);
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, v) => translate(i18n, k, v),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <div
            ref={(node) => {
              (scrollRef as { current: HTMLDivElement | null }).current = node;
              scrollElBox.current = node;
              if (node) {
                Object.defineProperty(node, "clientHeight", { value: 400, configurable: true });
                Object.defineProperty(node, "scrollHeight", {
                  configurable: true,
                  get: () => {
                    const rows = Array.from(node.querySelectorAll<HTMLElement>(".thread-vrow"));
                    const first = rows[0];
                    if (!first) return 0;
                    const list = first.parentElement!.style;
                    const before = Number.parseFloat(list.paddingTop) + Number.parseFloat(first.style.marginTop || "0");
                    const after = Number.parseFloat(list.paddingBottom);
                    const content = before + rows.reduce((height, row) => height + row.offsetHeight, 0) + after;
                    return Math.max(Number.parseFloat(list.minHeight), content);
                  },
                });
                Object.defineProperty(node, "offsetHeight", { value: 400, configurable: true });
                Object.defineProperty(node, "clientWidth", { value: 780, configurable: true });
                Object.defineProperty(node, "offsetWidth", { value: 780, configurable: true });
                node.getBoundingClientRect = () =>
                  ({
                    top: 0,
                    left: 0,
                    right: 780,
                    bottom: 400,
                    width: 780,
                    height: 400,
                    x: 0,
                    y: 0,
                    toJSON: () => {},
                  }) as DOMRect;
                node.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
                  const top = typeof arg === "number" ? (y ?? 0) : (arg?.top ?? 0);
                  node.scrollTop = top;
                  node.dispatchEvent(new Event("scroll"));
                }) as typeof node.scrollTo;
              }
            }}
            style={{ height: 400, overflow: "auto" }}
          >
            <ThreadView
              ref={threadRef}
              entries={entries}
              actions={actions}
              meta={emptyMeta({ activeFindEntryId: "tc-stack" })}
              freshIds={new Set()}
              scrollRef={scrollRef}
            />
          </div>
        </ShellContext.Provider>
      );
    }

    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute("data-index")) return 60;
        return origOffsetHeight?.get ? origOffsetHeight.get.call(this) : 0;
      },
    });
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      const { container } = render(
        <I18nProvider i18n={i18n}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Harness />
            </OverlayProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );

      // Virtualized container is active; far-away entry `p-40` is NOT initially mounted at scrollTop 0.
      expect(container.querySelector('[data-index="0"]')).toBeTruthy();
      expect(container.querySelector('[data-find-entry="p-40"]')).toBeNull();

      // Non-existent ID returns false
      expect(threadRef.current?.scrollToEntry("does-not-exist")).toBe(false);

      // Jump to far single entry `p-40`
      act(() => {
        expect(threadRef.current?.scrollToEntry("p-40", { instant: true })).toBe(true);
      });
      expect(scrollElBox.current?.scrollTop).toBeGreaterThan(500);
      act(() => {
        while (rafQueue.length) rafQueue.shift()?.(performance.now());
      });
      expect(container.querySelector('[data-find-entry="p-40"]')).toBeTruthy();
      expect(scrollIntoViewSpy).toHaveBeenCalled();

      // Jump to entry nested inside `{ kind: "stack" }` (`tc-stack`), which is also auto-expanded!
      scrollIntoViewSpy.mockClear();
      act(() => {
        expect(threadRef.current?.scrollToEntry("tc-stack", { instant: true })).toBe(true);
      });
      act(() => {
        while (rafQueue.length) rafQueue.shift()?.(performance.now());
      });
      const stackTool = container.querySelector('[data-find-entry="tc-stack"]');
      expect(stackTool).toBeTruthy();
      expect(stackTool?.getAttribute("data-find-hit")).toBe("active");
      expect(stackTool?.textContent).toContain("stack-needle-output");
    } finally {
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight);
      store.stop();
      client.dispose();
    }
  });

  it("opens folded reasoning, tools, diffs and compaction summaries for search results", async () => {
    const agent = makeAgent("a-expand");
    const actions = makeActions(agent);
    const turns: Turn[] = [
      { id: "t1", agentId: agent.id, index: 1, status: "completed", startedAt: 1000, endedAt: 5000, message: null },
      { id: "t2", agentId: agent.id, index: 2, status: "completed", startedAt: 6000, endedAt: 9000, message: null },
    ];
    const items: Item[] = [
      {
        id: "u1",
        agentId: agent.id,
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Fix bug",
        mentions: [],
      },
      {
        id: "think-folded",
        agentId: agent.id,
        turnId: "t1",
        order: 1,
        createdAt: 1200,
        kind: "reasoning",
        text: "Hidden reasoning clue inside fold",
        streaming: false,
      },
      {
        id: "tool-folded",
        agentId: agent.id,
        turnId: "t1",
        order: 2,
        createdAt: 1400,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "pnpm test",
        input: null,
        output: "HIDDEN_TOOL_OUTPUT_TOKEN",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "edit-folded",
        agentId: agent.id,
        turnId: "t1",
        order: 3,
        createdAt: 1600,
        kind: "tool_call",
        callId: "c2",
        toolKind: "edit",
        title: "Edit app.ts",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [{ path: "src/app.ts", oldText: "oldLine()\n", newText: "HIDDEN_DIFF_LINE()\n" }],
      },
      {
        id: "prose-1",
        agentId: agent.id,
        turnId: "t1",
        order: 4,
        createdAt: 4000,
        kind: "agent_message",
        text: "Done fixing.",
        streaming: false,
      },
      {
        id: "plan-1",
        agentId: agent.id,
        turnId: "t2",
        order: 0,
        createdAt: 6100,
        kind: "plan",
        entries: [{ text: "Step alpha", status: "completed" }],
      },
      {
        id: "fail-1",
        agentId: agent.id,
        turnId: "t2",
        order: 1,
        createdAt: 6200,
        kind: "error",
        code: "internal",
        message: "Disk timeout error",
        retryable: false,
      },
      {
        id: "note-1",
        agentId: agent.id,
        turnId: "t2",
        order: 2,
        createdAt: 6300,
        kind: "note",
        text: "System note text",
      },
      {
        id: "report-1",
        agentId: agent.id,
        turnId: "t2",
        order: 3,
        createdAt: 6400,
        kind: "agent_report",
        reportId: "rep-1",
        assignmentId: null,
        status: "done",
        summary: "Report summary text",
        findings: [],
        artifacts: [],
        nextAction: null,
      },
      {
        id: "deleg-1",
        agentId: agent.id,
        turnId: "t2",
        order: 4,
        createdAt: 6500,
        kind: "delegation",
        assignmentId: "asgn-1",
        coordinationId: "coord-1",
        targetAgentId: null,
        targetWorkspaceId: "w-1",
        targetHostId: "h-1",
        scope: "same-workspace",
        title: "Delegated task title",
        profile: null,
        executor: "codex",
        status: "completed",
      },
      {
        id: "cq-1",
        agentId: agent.id,
        turnId: "t2",
        order: 5,
        createdAt: 6600,
        kind: "cross_question",
        questionId: "q-1",
        coordinationId: "coord-1",
        fromAgentId: "a-other",
        toAgentId: agent.id,
        question: "Cross question text?",
        options: [],
        status: "answered",
        reply: "Yes",
      },
      {
        id: "wt-1",
        agentId: agent.id,
        turnId: "t2",
        order: 6,
        createdAt: 6700,
        kind: "worktree_op",
        operationId: "op-1",
        opKind: "create",
        branch: "feat/search",
        sourceWorkspaceId: "w-1",
        targetWorkspaceId: "w-2",
        targetPath: "/tmp/wt",
        status: "completed",
        conflictedFiles: [],
        message: "Created worktree",
      },
      {
        id: "compact-1",
        agentId: agent.id,
        turnId: "t2",
        order: 7,
        createdAt: 6800,
        kind: "note",
        text: "Context compacted (from 256037 tokens): ## Goal\nKeep **the summary** readable.",
      },
      {
        id: "compact-2",
        agentId: agent.id,
        turnId: "t2",
        order: 8,
        createdAt: 6900,
        kind: "note",
        text: "Context compacted (6000 → 1200 tokens)",
      },
    ];

    const entries = buildEntries(turns, items);
    const i18n = createI18n("en");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Harness({ meta }: { meta: ThreadMeta }) {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, v) => translate(i18n, k, v),
        actions: createWorkbenchActions,
      });
      return (
        <HostProvider store={store}>
          <ShellContext.Provider value={api}>
            <ThreadView entries={entries} actions={actions} meta={meta} freshIds={new Set()} />
          </ShellContext.Provider>
        </HostProvider>
      );
    }

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness meta={emptyMeta()} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Initially fold is collapsed: inner tool output & diff are hidden
    expect(container.textContent).not.toContain("HIDDEN_TOOL_OUTPUT_TOKEN");
    expect(container.textContent).not.toContain("HIDDEN_DIFF_LINE");
    expect(container.textContent).not.toContain("Hidden reasoning clue");

    // All top-level searchable entry kinds carry `data-find-entry`
    for (const id of ["u1", "prose-1", "plan-1", "fail-1", "note-1", "report-1", "deleg-1", "cq-1", "wt-1"]) {
      expect(container.querySelector(`[data-find-entry="${id}"]`), `missing data-find-entry=${id}`).toBeTruthy();
    }

    // A summary mounts on demand. A count-only marker has no dead control.
    const compact = container.querySelector<HTMLButtonElement>('[data-find-entry="compact-1"] button.compact-pill')!;
    expect(compact.querySelector(".ti-compact")).toBeTruthy();
    expect(compact.textContent).toContain("From 256,037 tokens");
    expect(compact.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".compact-body")).toBeNull();
    expect(container.querySelector('[data-find-entry="compact-2"] button')).toBeNull();
    expect(container.querySelector('[data-find-entry="compact-2"]')?.textContent).toContain("6,000 → 1,200 tokens");
    expect(container.querySelector('[data-find-entry="note-1"]')?.textContent).toBe("System note text");
    fireEvent.click(compact);
    expect(container.querySelector(".compact-body strong")?.textContent).toBe("the summary");
    fireEvent.click(container.querySelector(".compact-body .copy-btn")!);
    expect(actions.copy).toHaveBeenCalledWith("## Goal\nKeep **the summary** readable.");
    fireEvent.click(compact);
    await waitFor(() => expect(container.querySelector(".compact-body")).toBeNull());
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness meta={emptyMeta({ activeFindEntryId: "compact-1" })} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(compact.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".compact-body")?.textContent).toContain("the summary");

    // Activating a different result restores the compact row and opens the matching tool.
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness meta={emptyMeta({ activeFindEntryId: "tool-folded" })} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(container.textContent).toContain("HIDDEN_TOOL_OUTPUT_TOKEN");
    expect(compact.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-find-entry="tool-folded"]')?.getAttribute("data-find-hit")).toBe("active");

    // Setting `findAutoExpandEntryIds` to `edit-folded` auto-expands fold + cluster + InlineDiff
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness
              meta={emptyMeta({ activeFindEntryId: "edit-folded", findAutoExpandEntryIds: new Set(["edit-folded"]) })}
            />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(container.textContent).toContain("HIDDEN_DIFF_LINE");
    expect(container.querySelector('[data-find-entry="edit-folded"]')?.getAttribute("data-find-hit")).toBe("active");

    // Setting `activeFindEntryId` to `think-folded` auto-expands reasoning card
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness meta={emptyMeta({ activeFindEntryId: "think-folded" })} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(container.textContent).toContain("Hidden reasoning clue");
    expect(container.querySelector('[data-find-entry="think-folded"]')?.getAttribute("data-find-hit")).toBe("active");

    store.stop();
    client.dispose();
  });
});

describe("Conversation full-history find, aroundTurn window, jump & CSS.highlights", () => {
  function mountConversationWithClient(
    configureClient: (base: HostClient) => HostClient,
    opts?: { agentId?: string; shortcuts?: ReturnType<typeof defaultShortcutPrefs> },
  ) {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const client = configureClient(base);
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    if (opts?.shortcuts) {
      const nextShortcuts = opts.shortcuts;
      ui.getState().set((s) => ({ prefs: { ...s.prefs, shortcuts: nextShortcuts } }));
    }
    const i18n = createI18n("en");
    let capturedAgentId = opts?.agentId ?? "";

    function Inner({ agentId }: { agentId: string }) {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, v) => translate(i18n, k, v),
        actions: createWorkbenchActions,
      });
      return (
        <HostProvider store={store}>
          <ShellContext.Provider value={api}>
            <Conversation agentId={agentId} paneId="p-1" />
          </ShellContext.Provider>
        </HostProvider>
      );
    }

    store.start();
    return {
      client,
      store,
      ui,
      i18n,
      async mount() {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        if (!capturedAgentId) {
          const firstAgent = store.getState().agents[0];
          if (!firstAgent) throw new Error("Expected at least one fixture agent");
          capturedAgentId = firstAgent.id;
        }
        const rendered = render(
          <I18nProvider i18n={i18n}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Inner agentId={capturedAgentId} />
              </OverlayProvider>
            </UiContext.Provider>
          </I18nProvider>,
        );
        return { ...rendered, agentId: capturedAgentId };
      },
      dispose() {
        store.stop();
        base.dispose();
      },
    };
  }

  it("pins a native transcript selection exactly once until cleared or unmounted", async () => {
    const harness = mountConversationWithClient((base) => base);
    const pin = vi.spyOn(harness.store, "setConversationSelection");
    const selection = document.getSelection()!;
    try {
      const { container, agentId, unmount } = await harness.mount();
      const text = await waitFor(() => {
        const node = container.querySelector(".scroll [data-find-entry]");
        expect(node?.textContent).toBeTruthy();
        return node!;
      });
      const select = () => {
        selection.selectAllChildren(text);
        fireEvent(document, new Event("selectionchange"));
        fireEvent(document, new Event("selectionchange"));
      };
      select();
      selection.removeAllRanges();
      fireEvent(document, new Event("selectionchange"));
      select();
      unmount();
      expect(pin.mock.calls).toEqual([
        [agentId, true],
        [agentId, false],
        [agentId, true],
        [agentId, false],
      ]);
    } finally {
      selection.removeAllRanges();
      harness.dispose();
    }
  });

  it("calls searchConversation when hasMore is true, loads aroundTurn on step, and renders Return to latest when hasNewer is true", async () => {
    const searchSpy = vi.fn(
      async (agentId: string, query: string): Promise<ConversationSearchResponse> => ({
        agentId,
        query,
        totalItems: 2,
        totalOccurrences: 2,
        hits: [
          {
            turnId: "turn-50",
            turnIndex: 50,
            itemId: "item-50-a",
            kind: "agent_message",
            field: "assistant",
            matchCountInItem: 1,
            snippet: "Latest sqlite hit",
            highlights: [[7, 13]],
            timestamp: 50_000,
          },
          {
            turnId: "turn-2",
            turnIndex: 2,
            itemId: "item-2-a",
            kind: "agent_message",
            field: "assistant",
            matchCountInItem: 1,
            snippet: "Early sqlite hit in turn 2",
            highlights: [[6, 12]],
            timestamp: 2_000,
          },
        ],
        truncated: false,
      }),
    );

    const convCalls: Array<Record<string, unknown>> = [];
    let failNewerPage = true;
    let finishNewer!: () => void;
    const pendingNewer = new Promise<void>((resolve) => {
      finishNewer = resolve;
    });
    const harness = mountConversationWithClient((base) => ({
      ...base,
      searchConversation: searchSpy,
      async conversation(agentId, options): Promise<CoreConversation> {
        const opts = options && !(options instanceof AbortSignal) ? options : {};
        convCalls.push(opts as Record<string, unknown>);
        if (opts.aroundTurn === 2) {
          return {
            agentId,
            turns: [
              { id: "turn-2", agentId, index: 2, status: "completed", startedAt: 2000, endedAt: 2500, message: null },
              { id: "turn-3", agentId, index: 3, status: "completed", startedAt: 3000, endedAt: 3500, message: null },
            ],
            items: [
              {
                id: "item-2-a",
                agentId,
                turnId: "turn-2",
                order: 0,
                createdAt: 2100,
                kind: "agent_message",
                text: "Early sqlite hit in turn 2",
                streaming: false,
              },
            ],
            hasMore: true,
            oldestTurnIndex: 2,
            hasNewer: true,
            newestTurnIndex: 20,
            seq: 100,
          };
        }
        if (opts.afterTurn === 20) {
          if (failNewerPage) {
            await pendingNewer;
            throw new Error("Simulated next page failure");
          }
          return {
            agentId,
            turns: [
              {
                id: "turn-21",
                agentId,
                index: 21,
                status: "completed",
                startedAt: 21000,
                endedAt: 21500,
                message: null,
              },
            ],
            items: [
              {
                id: "item-21-a",
                agentId,
                turnId: "turn-21",
                order: 0,
                createdAt: 21100,
                kind: "agent_message",
                text: "Turn 21 newer reply",
                streaming: false,
              },
            ],
            hasMore: true,
            oldestTurnIndex: 2,
            hasNewer: true,
            newestTurnIndex: 35,
            seq: 100,
          };
        }
        return {
          agentId,
          turns: [
            { id: "turn-50", agentId, index: 50, status: "completed", startedAt: 50000, endedAt: 50500, message: null },
          ],
          items: [
            {
              id: "item-50-a",
              agentId,
              turnId: "turn-50",
              order: 0,
              createdAt: 50100,
              kind: "agent_message",
              text: "Latest sqlite hit",
              streaming: false,
            },
          ],
          hasMore: true,
          oldestTurnIndex: 41,
          hasNewer: false,
          newestTurnIndex: 50,
          seq: 100,
        };
      },
    }));

    try {
      const { container } = await harness.mount();
      await waitFor(() => expect(container.textContent).toContain("Latest sqlite hit"));

      // Open find bar via ⌘F
      const convEl = container.querySelector<HTMLElement>(".conv");
      if (!convEl) throw new Error("Expected .conv element");
      fireEvent.keyDown(convEl, { key: "f", code: "KeyF", ...primaryModifier() });

      const findInput = await screen.findByPlaceholderText("Find in conversation…");
      fireEvent.change(findInput, { target: { value: "sqlite" } });

      // Wait for 150ms debounced remote searchConversation call
      await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));
      expect(searchSpy).toHaveBeenCalledWith(
        expect.any(String),
        "sqlite",
        expect.objectContaining({ scope: "all", limit: 200 }),
      );

      // Count shows full-conversation match total "1 / 2"
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 2"));

      // Switch scope chip to "Tools & code" -> re-queries with scope: "tools"
      fireEvent.click(screen.getByRole("button", { name: "Tools & code" }));
      await waitFor(() =>
        expect(searchSpy).toHaveBeenCalledWith(
          expect.any(String),
          "sqlite",
          expect.objectContaining({ scope: "tools", limit: 200 }),
        ),
      );

      // Switch back to "All" and step to hit 2 (unloaded turn 2!) -> triggers loadConversationAroundTurn(agentId, 2)
      fireEvent.click(screen.getByRole("button", { name: "All" }));
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 2"));

      fireEvent.click(screen.getByRole("button", { name: "Next match" }));
      await waitFor(() => expect(convCalls.some((c) => c.aroundTurn === 2)).toBe(true));

      // Historical window loaded -> shows Early turn 2 text + Viewing turns 2–20 banner + Load newer + Return to latest!
      await waitFor(() => expect(container.textContent).toContain("Early sqlite hit in turn 2"));
      expect(container.querySelector(".conv-history-bar")).toBeTruthy();
      expect(container.textContent).toContain("Viewing turns 2–20");

      // Load newer turns
      const loadNewer = screen.getByRole("button", { name: "Load newer turns" });
      fireEvent.click(loadNewer);
      expect(loadNewer.getAttribute("aria-busy")).toBe("true");
      expect(loadNewer.querySelector(".loading-dots")).toBeNull();
      await waitFor(() => expect(convCalls.some((c) => c.afterTurn === 20)).toBe(true));
      await waitFor(() => expect(loadNewer.querySelector(".loading-dots")).toBeTruthy());
      expect(screen.getByRole("button", { name: "Load newer turns" })).toBe(loadNewer);
      expect(loadNewer.querySelector(".spin")).toBeNull();
      finishNewer();
      await waitFor(() => expect(container.textContent).toContain("Couldn’t load newer turns"));
      expect(container.textContent).toContain("Viewing turns 2–20");
      expect(loadNewer.querySelector(".loading-dots")).toBeNull();
      failNewerPage = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(container.textContent).toContain("Viewing turns 2–35"));

      // Return to latest -> clears hasNewer and reloads tail
      fireEvent.click(screen.getByRole("button", { name: "Return to latest" }));
      await waitFor(() => expect(container.querySelector(".conv-history-bar")).toBeNull());
      expect(container.textContent).toContain("Latest sqlite hit");
    } finally {
      harness.dispose();
    }
  });

  it("auto-loads earlier turns near top, pauses on error until retry, auto-loads newer turns in history windows, and uses singular copy for a single-turn history window", async () => {
    const convCalls: Array<Record<string, unknown>> = [];
    let failOlder = true;
    let olderAttempts = 0;
    const harness = mountConversationWithClient((base) => ({
      ...base,
      async conversation(agentId, options): Promise<CoreConversation> {
        const opts = options && !(options instanceof AbortSignal) ? options : {};
        convCalls.push(opts as Record<string, unknown>);
        if (opts.beforeTurn === 31) {
          olderAttempts++;
          if (failOlder) throw new Error("Simulated older failure");
          return {
            agentId,
            turns: [
              {
                id: "turn-30",
                agentId,
                index: 30,
                status: "completed",
                startedAt: 30000,
                endedAt: 30500,
                message: null,
              },
            ],
            items: [
              {
                id: "item-30-a",
                agentId,
                turnId: "turn-30",
                order: 0,
                createdAt: 30100,
                kind: "agent_message",
                text: "Auto-loaded earlier turn 30",
                streaming: false,
              },
            ],
            hasMore: false,
            oldestTurnIndex: 30,
            hasNewer: true,
            newestTurnIndex: 30,
            seq: 100,
          };
        }
        if (opts.aroundTurn === 2) {
          return {
            agentId,
            turns: [
              { id: "turn-2", agentId, index: 2, status: "completed", startedAt: 2000, endedAt: 2500, message: null },
            ],
            items: [
              {
                id: "item-2-a",
                agentId,
                turnId: "turn-2",
                order: 0,
                createdAt: 2100,
                kind: "agent_message",
                text: "Single historical turn 2",
                streaming: false,
              },
            ],
            hasMore: true,
            oldestTurnIndex: 2,
            hasNewer: true,
            newestTurnIndex: 2,
            seq: 100,
          };
        }
        if (opts.afterTurn === 2) {
          return {
            agentId,
            turns: [
              {
                id: "turn-31",
                agentId,
                index: 31,
                status: "completed",
                startedAt: 31000,
                endedAt: 31500,
                message: null,
              },
            ],
            items: [
              {
                id: "item-31-a",
                agentId,
                turnId: "turn-31",
                order: 0,
                createdAt: 31100,
                kind: "agent_message",
                text: "Tail turn 31",
                streaming: false,
              },
            ],
            hasMore: false,
            oldestTurnIndex: 31,
            hasNewer: false,
            newestTurnIndex: 31,
            seq: 100,
          };
        }
        return {
          agentId,
          turns: [
            { id: "turn-31", agentId, index: 31, status: "completed", startedAt: 31000, endedAt: 31500, message: null },
          ],
          items: [
            {
              id: "item-31-a",
              agentId,
              turnId: "turn-31",
              order: 0,
              createdAt: 31100,
              kind: "agent_message",
              text: "Tail turn 31",
              streaming: false,
            },
          ],
          hasMore: true,
          oldestTurnIndex: 31,
          hasNewer: false,
          newestTurnIndex: 31,
          seq: 100,
        };
      },
    }));

    try {
      const { container, agentId } = await harness.mount();
      await waitFor(() => expect(container.textContent).toContain("Tail turn 31"));
      const scroller = container.querySelector<HTMLDivElement>(".scroll");
      if (!scroller) throw new Error("Expected .scroll container");

      // Give the scroll container realistic overflowing geometry.
      let mockScrollTop = 800;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => mockScrollTop,
        set: (v: number) => {
          mockScrollTop = v;
        },
      });

      // Detach upward and scroll into the top edge -> triggers auto-load; failure pauses auto-load until Retry.
      fireEvent.wheel(scroller, { deltaY: -120 });
      mockScrollTop = 400;
      fireEvent.scroll(scroller);
      mockScrollTop = 80;
      fireEvent.scroll(scroller);
      await waitFor(() => expect(container.textContent).toContain("Couldn’t load earlier turns"));
      expect(olderAttempts).toBe(1);

      // Additional upward scrolls while error is shown must NOT spam retries.
      mockScrollTop = 40;
      fireEvent.scroll(scroller);
      fireEvent.wheel(scroller, { deltaY: -120 });
      await new Promise((r) => setTimeout(r, 20));
      expect(olderAttempts).toBe(1);

      // Explicit Retry recovers and loads turn 30 cleanly.
      failOlder = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(container.textContent).toContain("Auto-loaded earlier turn 30"));
      expect(olderAttempts).toBe(2);
      expect(container.querySelector(".conv-history-bar")).toBeNull();

      // Ordinary scrolled-up browsing on tail must never switch silent reload into aroundTurn.
      const beforeSilent = convCalls.length;
      await harness.store.loadConversation(agentId, { silent: true });
      expect(convCalls.slice(beforeSilent).every((c) => c.aroundTurn === undefined)).toBe(true);
      expect(container.querySelector(".conv-history-bar")).toBeNull();

      // Explicit single-turn historical jump renders singular "Viewing turn 2" (not "Viewing turns 2–2").
      await harness.store.loadConversationAroundTurn!(agentId, 2);
      await waitFor(() => expect(container.textContent).toContain("Single historical turn 2"));
      expect(container.textContent).toContain("Viewing turn 2");
      expect(container.textContent).not.toContain("Viewing turns 2–2");

      // The earlier prepend can still be restoring the reading position. Paging ignores those scroll events.
      await waitFor(() => expect(scroller.dataset.prependSettling).toBeUndefined());
      // Scrolling down to the bottom edge of a historical window auto-loads newer turns and exits history mode.
      mockScrollTop = 400;
      fireEvent.scroll(scroller);
      mockScrollTop = 760;
      fireEvent.scroll(scroller);
      await waitFor(() => expect(container.querySelector(".conv-history-bar")).toBeNull());
      expect(convCalls.some((c) => c.afterTurn === 2)).toBe(true);
    } finally {
      harness.dispose();
    }
  });

  it("defers the older-turns loading indicator past 180ms and throttles rapid consecutive auto-loads while keeping manual clicks immediate", async () => {
    let olderAttempts = 0;
    let resolvePendingOlder = () => {};
    const harness = mountConversationWithClient((base) => ({
      ...base,
      async conversation(agentId, options): Promise<CoreConversation> {
        const opts = options && !(options instanceof AbortSignal) ? options : {};
        if (opts.beforeTurn === 31) {
          olderAttempts++;
          // Fast load (0ms): should never flash data-state="loading".
          return {
            agentId,
            turns: [
              {
                id: "turn-30",
                agentId,
                index: 30,
                status: "completed",
                startedAt: 30000,
                endedAt: 30500,
                message: null,
              },
            ],
            items: [
              {
                id: "item-30-a",
                agentId,
                turnId: "turn-30",
                order: 0,
                createdAt: 30100,
                kind: "agent_message",
                text: "Fast earlier turn 30",
                streaming: false,
              },
            ],
            hasMore: true,
            oldestTurnIndex: 30,
            hasNewer: false,
            newestTurnIndex: 30,
            seq: 100,
          };
        }
        if (opts.beforeTurn === 30) {
          olderAttempts++;
          await new Promise<void>((resolve) => {
            resolvePendingOlder = resolve;
          });
          return {
            agentId,
            turns: [
              {
                id: "turn-29",
                agentId,
                index: 29,
                status: "completed",
                startedAt: 29000,
                endedAt: 29500,
                message: null,
              },
            ],
            items: [
              {
                id: "item-29-a",
                agentId,
                turnId: "turn-29",
                order: 0,
                createdAt: 29100,
                kind: "agent_message",
                text: "Manual earlier turn 29",
                streaming: false,
              },
            ],
            hasMore: false,
            oldestTurnIndex: 29,
            hasNewer: false,
            newestTurnIndex: 29,
            seq: 100,
          };
        }
        return {
          agentId,
          turns: [
            { id: "turn-31", agentId, index: 31, status: "completed", startedAt: 31000, endedAt: 31500, message: null },
          ],
          items: [
            {
              id: "item-31-a",
              agentId,
              turnId: "turn-31",
              order: 0,
              createdAt: 31100,
              kind: "agent_message",
              text: "Tail turn 31",
              streaming: false,
            },
          ],
          hasMore: true,
          oldestTurnIndex: 31,
          hasNewer: false,
          newestTurnIndex: 31,
          seq: 100,
        };
      },
    }));

    try {
      const { container } = await harness.mount();
      await waitFor(() => expect(container.textContent).toContain("Tail turn 31"));
      const scroller = container.querySelector<HTMLDivElement>(".scroll");
      if (!scroller) throw new Error("Expected .scroll container");

      let mockScrollTop = 800;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => mockScrollTop,
        set: (v: number) => {
          mockScrollTop = v;
        },
      });

      // Scroll up to top edge -> fast load resolves without ever flashing loading state.
      fireEvent.wheel(scroller, { deltaY: -120 });
      mockScrollTop = 400;
      fireEvent.scroll(scroller);
      mockScrollTop = 80;
      fireEvent.scroll(scroller);
      await waitFor(() => expect(container.textContent).toContain("Fast earlier turn 30"));
      expect(olderAttempts).toBe(1);
      expect(container.querySelector(".thread-older-bar")?.getAttribute("data-state")).toBe("idle");

      // Immediate second upward scroll within cooldown (<380ms) must NOT chain-fire another auto-load.
      mockScrollTop = 200;
      fireEvent.scroll(scroller);
      mockScrollTop = 40;
      fireEvent.scroll(scroller);
      fireEvent.wheel(scroller, { deltaY: -120 });
      await new Promise((r) => setTimeout(r, 30));
      expect(olderAttempts).toBe(1);

      // Manual click on the hairline pill bypasses cooldown immediately; indicator stays calm <180ms
      // and transitions smoothly to data-state="loading" once sustained past 180ms.
      fireEvent.click(screen.getByRole("button", { name: "Load earlier turns" }));
      expect(container.querySelector(".thread-older-bar")?.getAttribute("data-state")).toBe("idle");
      await waitFor(() => expect(olderAttempts).toBe(2));
      expect(container.querySelector(".thread-older-bar")?.getAttribute("data-state")).toBe("idle");
      await waitFor(() =>
        expect(container.querySelector(".thread-older-bar")?.getAttribute("data-state")).toBe("loading"),
      );
      const busy = screen.getByRole("button", { name: "Loading earlier turns…" });
      expect(busy.getAttribute("aria-busy")).toBe("true");
      expect(busy.querySelector(".thread-older-dots")).toBeTruthy();
      expect(busy.textContent).not.toContain("Loading earlier turns…");

      resolvePendingOlder();
      await waitFor(() => expect(container.textContent).toContain("Manual earlier turn 29"));
      expect(container.querySelector(".thread-older-bar")).toBeNull();
      expect(container.querySelector(".thread-origin-cap")).toBeTruthy();
    } finally {
      harness.dispose();
    }
  });

  it("supports custom conversation-find binding, CSS.highlights registration/cleanup, and cross-destination jump", async () => {
    const highlightMap = new Map<string, unknown>();
    class MockHighlight {
      ranges: AbstractRange[];
      constructor(...ranges: AbstractRange[]) {
        this.ranges = ranges;
      }
    }
    (globalThis as { Highlight?: unknown }).Highlight = MockHighlight;
    Object.defineProperty(globalThis, "CSS", {
      value: {
        highlights: highlightMap,
        escape: (s: string) => s.replace(/["\\]/g, "\\$&"),
      },
      configurable: true,
      writable: true,
    });

    const customShortcuts = setShortcutChords(defaultShortcutPrefs(), "conversation-find", ["⇧⌘G"]);
    const harness = mountConversationWithClient(
      (base) => ({
        ...base,
        async conversation(agentId): Promise<CoreConversation> {
          return {
            agentId,
            turns: [
              { id: "t1", agentId, index: 1, status: "completed", startedAt: 1000, endedAt: 2000, message: null },
            ],
            items: [
              {
                id: "u1",
                agentId,
                turnId: "t1",
                order: 0,
                createdAt: 1000,
                kind: "user_message",
                text: "Investigate walnut cache",
                mentions: [],
              },
              {
                id: "p1",
                agentId,
                turnId: "t1",
                order: 1,
                createdAt: 1500,
                kind: "agent_message",
                text: "The walnut cache is healthy",
                streaming: false,
              },
            ],
            hasMore: false,
            oldestTurnIndex: 1,
            hasNewer: false,
            newestTurnIndex: 1,
            seq: 10,
          };
        },
      }),
      { shortcuts: customShortcuts },
    );

    try {
      const { container, agentId } = await harness.mount();
      await waitFor(() => expect(container.textContent).toContain("walnut cache is healthy"));

      const convEl = container.querySelector<HTMLElement>(".conv");
      if (!convEl) throw new Error("Expected .conv element");
      // Old ⌘F no longer opens find because user rebound conversation-find to ⇧⌘G
      fireEvent.keyDown(convEl, { key: "f", code: "KeyF", ...primaryModifier() });
      expect(screen.queryByPlaceholderText("Find in conversation…")).toBeNull();

      // Custom ⇧⌘G opens find
      fireEvent.keyDown(convEl, { key: "G", code: "KeyG", ...primaryModifier(), shiftKey: true });
      const findInput = await screen.findByPlaceholderText("Find in conversation…");
      fireEvent.change(findInput, { target: { value: "walnut" } });

      await waitFor(() => {
        expect(highlightMap.has("ramulus-find")).toBe(true);
        expect(highlightMap.has("ramulus-find-active")).toBe(true);
      });

      // Closing find cleans up both CSS highlights
      fireEvent.keyDown(findInput, { key: "Escape" });
      await waitFor(() => {
        expect(highlightMap.has("ramulus-find")).toBe(false);
        expect(highlightMap.has("ramulus-find-active")).toBe(false);
      });

      // Cross-destination jump while already mounted opens find with query and focuses `p1`
      act(() => {
        requestConversationJump({ agentId, turnIndex: 1, itemId: "p1", query: "walnut" });
      });
      await waitFor(() => {
        expect(screen.getByPlaceholderText("Find in conversation…")).toBeTruthy();
        expect(container.querySelector('[data-find-entry="p1"]')?.getAttribute("data-find-hit")).toBe("active");
      });
    } finally {
      harness.dispose();
    }
  });

  it("filters local find matches accurately across scopes (all, messages, tools, errors, reasoning) and detaches scroll pin", async () => {
    const harness = mountConversationWithClient((base) => ({
      ...base,
      async conversation(agentId): Promise<CoreConversation> {
        return {
          agentId,
          turns: [{ id: "t1", agentId, index: 1, status: "completed", startedAt: 1000, endedAt: 4000, message: null }],
          items: [
            {
              id: "u-sc",
              agentId,
              turnId: "t1",
              order: 0,
              createdAt: 1000,
              kind: "user_message",
              text: "Check quartz token in prompt",
              mentions: [],
            },
            {
              id: "r-sc",
              agentId,
              turnId: "t1",
              order: 1,
              createdAt: 1200,
              kind: "reasoning",
              text: "Thinking about quartz token",
              streaming: false,
            },
            {
              id: "tc-sc",
              agentId,
              turnId: "t1",
              order: 2,
              createdAt: 1400,
              kind: "tool_call",
              callId: "c-sc",
              toolKind: "execute",
              title: "rg quartz",
              input: null,
              output: "matched quartz output",
              status: "completed",
              exitCode: 0,
              locations: [],
              diffs: [],
            },
            {
              id: "err-sc",
              agentId,
              turnId: "t1",
              order: 3,
              createdAt: 1600,
              kind: "error",
              code: "internal",
              message: "quartz panic error",
              retryable: false,
            },
            {
              id: "p-sc",
              agentId,
              turnId: "t1",
              order: 4,
              createdAt: 2000,
              kind: "agent_message",
              text: "Done investigating",
              streaming: false,
            },
          ],
          hasMore: false,
          oldestTurnIndex: 1,
          hasNewer: false,
          newestTurnIndex: 1,
          seq: 10,
        };
      },
    }));

    try {
      const { container } = await harness.mount();
      await waitFor(() => expect(container.textContent).toContain("Done investigating"));

      const scrollEl = container.querySelector<HTMLElement>(".scroll");
      if (!scrollEl) throw new Error("Expected .scroll element");
      expect(scrollEl.dataset.pin).toBe("latest");

      const convEl = container.querySelector<HTMLElement>(".conv");
      if (!convEl) throw new Error("Expected .conv element");
      fireEvent.keyDown(convEl, { key: "f", code: "KeyF", ...primaryModifier() });
      const findInput = await screen.findByPlaceholderText("Find in conversation…");
      fireEvent.change(findInput, { target: { value: "quartz" } });

      // All scope finds 4 entries: user, reasoning, tool_call, error, and detaches scroll pin from latest
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 4"));
      expect(scrollEl.dataset.pin).toBe("reading");

      // Messages scope: only user message (1 / 1)
      fireEvent.click(screen.getByRole("button", { name: "Messages" }));
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1"));
      expect(container.querySelector('[data-find-entry="u-sc"]')?.getAttribute("data-find-hit")).toBe("active");

      // Tools & code scope: only tool_call (1 / 1), auto-expanded inside fold
      fireEvent.click(screen.getByRole("button", { name: "Tools & code" }));
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1"));
      expect(container.querySelector('[data-find-entry="tc-sc"]')?.getAttribute("data-find-hit")).toBe("active");

      // Errors scope: only error card (1 / 1)
      fireEvent.click(screen.getByRole("button", { name: "Errors" }));
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1"));
      expect(container.querySelector('[data-find-entry="err-sc"]')?.getAttribute("data-find-hit")).toBe("active");

      // Thinking scope: only reasoning card (1 / 1), auto-expanded
      fireEvent.click(screen.getByRole("button", { name: "Thinking" }));
      await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1"));
      expect(container.querySelector('[data-find-entry="r-sc"]')?.getAttribute("data-find-hit")).toBe("active");
    } finally {
      harness.dispose();
    }
  });
});

describe("Command Palette ⌘K async History search", () => {
  function makeHistorySearchResponse(query: string): HistorySearchResponse {
    return {
      query,
      normalizedQuery: query,
      hits: [
        {
          session: {
            key: "ramulus:a-arch",
            origin: "ramulus",
            hostId: "local",
            hostName: "Local",
            projectId: "p1",
            projectName: "Ramulus",
            workspaceId: "w1",
            workspaceName: "ramulus-main",
            workspacePath: "/tmp/ramulus",
            branch: "main",
            repoKey: null,
            agentId: "a-arch",
            nativeRef: null,
            title: "Archived SQLite Investigation",
            preview: "Tracked lock contention",
            executor: "claude",
            model: "claude-sonnet",
            state: "done",
            attention: null,
            archived: true,
            archivedAt: 1000,
            pinned: false,
            parentId: null,
            forkOf: null,
            forkMode: null,
            scheduleId: null,
            coordinationId: null,
            profile: null,
            turnCount: 12,
            inputTokens: 1000,
            outputTokens: 500,
            costUsd: 0.02,
            modifiedFiles: [],
            flags: [],
            createdAt: 1000,
            updatedAt: 2000,
          },
          score: 10,
          matchCount: 3,
          matchedFields: ["assistant"],
          snippets: [
            {
              turnId: "t-7",
              turnIndex: 7,
              itemId: "item-7-msg",
              field: "assistant",
              text: "Resolved sqlite busy timeout via WAL mode",
              highlights: [[9, 15]],
              contextLabel: null,
              timestamp: 2000,
            },
          ],
        },
        {
          session: {
            key: "ramulus:a-active-2",
            origin: "ramulus",
            hostId: "local",
            hostName: "Local",
            projectId: "p1",
            projectName: "Ramulus",
            workspaceId: "w1",
            workspaceName: "main",
            workspacePath: "/tmp/cli-work",
            branch: "main",
            repoKey: null,
            agentId: null,
            nativeRef: { executor: "codex", nativeId: "sess-99" },
            title: "External Codex CLI Run",
            preview: "Checked rollout file",
            executor: "codex",
            model: "gpt-5",
            state: "idle",
            attention: null,
            archived: false,
            archivedAt: null,
            pinned: false,
            parentId: null,
            forkOf: null,
            forkMode: null,
            scheduleId: null,
            coordinationId: null,
            profile: null,
            turnCount: 4,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            modifiedFiles: [],
            flags: [],
            createdAt: 1000,
            updatedAt: 1500,
          },
          score: 8,
          matchCount: 1,
          matchedFields: ["user"],
          snippets: [
            {
              turnId: null,
              turnIndex: 2,
              itemId: null,
              field: "user",
              text: "Inspect sqlite journal on tablet",
              highlights: [[8, 14]],
              contextLabel: null,
              timestamp: 1500,
            },
          ],
        },
      ],
      nextCursor: null,
      totalHits: 2,
      truncated: false,
      facets: makeEmptyFacets(),
      hostStates: [],
    };
  }

  it("debounces history.search, renders Ramulus hits + badges + snippets, and routes clicks cleanly", async () => {
    const historySearchSpy = vi.fn(async (q: string | { q: string }) =>
      makeHistorySearchResponse(typeof q === "string" ? q : q.q),
    );
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...base,
      history: {
        sessions: vi.fn(),
        search: historySearchSpy,
        exportSession: vi.fn(),
        status: vi.fn(),
        reindex: vi.fn(),
      },
    };
    const store: HostStore = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    const openTabSpy = vi.fn();
    const goSpy = vi.fn();

    function PaletteHarness() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: {
          workbench: workbenchDest(),
          computer: workbenchDest(),
          history: workbenchDest(),
          plans: workbenchDest(),
          spec: workbenchDest(),
          library: workbenchDest(),
          companion: workbenchDest(),
        } as ShellApi["dests"],
        t: (k, v) => translate(i18n, k, v),
        actions: createWorkbenchActions,
      });
      const wrappedApi: ShellApi = {
        ...api,
        openTab: (...args) => {
          openTabSpy(...args);
          return api.openTab(...args);
        },
        go: (...args) => {
          goSpy(...args);
          return api.go(...args);
        },
      };
      return (
        <HostProvider store={store}>
          <ShellContext.Provider value={wrappedApi}>
            <Palette mode="command" />
          </ShellContext.Provider>
        </HostProvider>
      );
    }

    const { rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <PaletteHarness />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const input = screen.getByRole("combobox");
    // 1-char query does not trigger history search
    fireEvent.change(input, { target: { value: "s" } });
    await new Promise((r) => setTimeout(r, 180));
    expect(historySearchSpy).not.toHaveBeenCalled();

    // 2+ char query triggers debounced history.search
    fireEvent.change(input, { target: { value: "sqlite" } });
    await waitFor(() => expect(historySearchSpy).toHaveBeenCalledTimes(1));
    expect(historySearchSpy).toHaveBeenCalledWith("sqlite", expect.objectContaining({ limit: 6 }));

    // Group header, archived hit (with Archived badge + snippet), second hit, and trailing action render
    expect(await screen.findByText("History & messages")).toBeTruthy();
    expect(await screen.findByText("Archived SQLite Investigation")).toBeTruthy();
    expect(screen.getByText("Archived")).toBeTruthy();
    expect(screen.getByText("Resolved sqlite busy timeout via WAL mode")).toBeTruthy();
    expect(screen.getByText("External Codex CLI Run")).toBeTruthy();
    expect(screen.getByText("Search all History for “sqlite”")).toBeTruthy();

    // Click Ramulus hit -> requests conversation jump & opens workbench tab
    const ramulusBtn = screen.getByText("Archived SQLite Investigation").closest("button");
    if (!ramulusBtn) throw new Error("Expected Ramulus history hit button");
    fireEvent.click(ramulusBtn);
    expect(consumeConversationJump("a-arch")).toMatchObject({
      agentId: "a-arch",
      turnIndex: 7,
      itemId: "item-7-msg",
      query: "sqlite",
    });
    expect(openTabSpy).toHaveBeenCalledWith("agent:a-arch", { dest: "workbench" });

    // Re-render fresh palette to click Native hit
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <PaletteHarness />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    const secondBtn = screen.getByText("External Codex CLI Run").closest("button");
    if (!secondBtn) throw new Error("Expected secondary history hit button");
    fireEvent.click(secondBtn);
    expect(useHistoryUi.getState()).toMatchObject({
      selectedKey: "ramulus:a-active-2",
      previewQuery: "sqlite",
    });
    expect(goSpy).toHaveBeenCalledWith("history");

    // Click trailing "Search all History" item
    goSpy.mockClear();
    const searchAllBtn = screen.getByText("Search all History for “sqlite”").closest("button");
    if (!searchAllBtn) throw new Error("Expected Search all History button");
    fireEvent.click(searchAllBtn);
    expect(consumeHistoryFocus()).toMatchObject({
      query: "sqlite",
      focusInput: false,
    });
    expect(goSpy).toHaveBeenCalledWith("history");

    store.stop();
    base.dispose();
  });
});
