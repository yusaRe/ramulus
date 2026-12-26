import { CommandOutcomeUnknownError, createHostStore, HostRequestError, type HostSourceSummary } from "@ramulus/client";
import type { Agent, AttachmentRef, FileContent, GraphDag, Item, Turn } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { DiffView } from "./DiffView.tsx";
import { FileView } from "./FileView.tsx";
import { GraphView } from "./GraphView.tsx";
import { HostChip } from "./HostChip.tsx";
import { workbenchDest } from "./index.tsx";
import { buildEntries } from "./model/entries.ts";
import { notifyWorkspaceFilesChanged } from "./model/file-sessions.ts";
import { FilesPanel } from "./Right.tsx";
import { ImageLightboxProvider, type LightboxImageItem, useImageLightbox } from "./rich/ImageLightbox.tsx";
import { ImageGallery, InlineImage } from "./rich/InlineImage.tsx";
import { adjacentImagePrefetch } from "./rich/image-policy.ts";
import { type ThreadActions, type ThreadMeta, ThreadView } from "./Thread.tsx";
import { useAuthorizedSubmission, useDraftSubmission } from "./use-draft-submission.ts";
import { LIVE_MIN_DWELL_MS } from "./use-settled-activity.ts";
import {
  computeSmoothStreamCps,
  STREAM_MAX_CPS,
  STREAM_MIN_CPS,
  snapWordBoundary,
  updateArrivalRateEwma,
  useSmoothStream,
} from "./use-smooth-stream.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const testI18n = createI18n("en");

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-1",
    workspaceId: "w-renderer",
    title: "Test Agent",
    executor: "codex",
    model: null,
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
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<Turn> & Pick<Turn, "id">): Turn {
  return {
    agentId: "a-1",
    index: 1,
    status: "completed",
    startedAt: 100,
    endedAt: 200,
    message: null,
    ...overrides,
  };
}

const emptyMeta: ThreadMeta = {
  unresolvedTurnId: null,
  checkingTurn: null,
  restorableTurnId: null,
  requestErrors: {},
  pendingRequests: new Set(),
};

function Harness({
  client: customClient,
  children,
  onReady,
}: {
  client?: ReturnType<typeof createFixtureClient>;
  children: React.ReactNode;
  onReady?: (ctx: {
    api: ShellApi;
    store: ReturnType<typeof createHostStore>;
    ui: ReturnType<typeof createUiStore>;
  }) => void;
}) {
  const client = customClient ?? createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      if (!customClient) client.dispose();
    };
  }, [client, customClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    onReady?.({ api, store, ui });
    return (
      <ShellContext.Provider value={api}>
        <ImageLightboxProvider>
          {children}
          <OverlayLayer />
        </ImageLightboxProvider>
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("Pillar 1 — HostChip & optimistic steer entries", () => {
  it("HostChip displays remote Host name, route, RTT, and offline Retry button; hides local unless showLocal", () => {
    const onRetry = vi.fn();
    const remoteLive: HostSourceSummary = {
      key: "remote-1",
      reference: "remote-1",
      host: null,
      name: "Mac Studio",
      local: false,
      enabled: true,
      path: "tailscale",
      observations: [],
      observedAt: null,
      capabilities: null,
      authorization: null,
      paths: ["tailscale"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 42.4,
    };
    const localLive: HostSourceSummary = { ...remoteLive, key: "local", name: "This Mac", local: true, path: null };

    const { rerender, container } = render(
      <I18nProvider i18n={testI18n}>
        <HostChip source={remoteLive} />
      </I18nProvider>,
    );
    expect(container.querySelector(".host-chip")).toBeTruthy();
    expect(container.querySelector(".host-chip")?.getAttribute("data-remote")).toBe("true");
    expect(container.textContent).toContain("Mac Studio");
    expect(container.querySelector(".host-chip-route")?.textContent).toBe("Tailscale");
    expect(container.querySelector(".host-chip-rtt")?.textContent).toBe("42ms");
    expect(container.querySelector(".host-chip-rtt")?.getAttribute("data-quality")).toBe("good");

    // Local source hidden unless showLocal=true; shows data-local and RTT quality when enabled
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={localLive} />
      </I18nProvider>,
    );
    expect(container.querySelector(".host-chip")).toBeNull();

    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={{ ...localLive, rttMs: 5 }} showLocal />
      </I18nProvider>,
    );
    expect(container.querySelector(".host-chip")?.getAttribute("data-local")).toBe("true");
    expect(container.querySelector(".host-chip-rtt")?.textContent).toBe("5ms");
    expect(container.querySelector(".host-chip-rtt")?.getAttribute("data-quality")).toBe("good");

    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={{ ...remoteLive, rttMs: 360 }} />
      </I18nProvider>,
    );
    expect(container.querySelector(".host-chip-rtt")?.getAttribute("data-quality")).toBe("poor");

    // Compact mode keeps the Host name and tooltip telemetry while omitting inline route/RTT badges
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={remoteLive} compact />
      </I18nProvider>,
    );
    const compactChip = container.querySelector(".host-chip");
    expect(compactChip?.classList.contains("is-compact")).toBe(true);
    expect(compactChip?.textContent).toContain("Mac Studio");
    expect(compactChip?.querySelector(".host-chip-route")).toBeNull();
    expect(compactChip?.querySelector(".host-chip-rtt")).toBeNull();
    expect(compactChip?.getAttribute("title")).toContain("Tailscale");
    expect(compactChip?.getAttribute("title")).toContain("42ms");

    // Alias takes precedence over raw Host name (matching ConnectionTag and ConnectionPopover)
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={{ ...remoteLive, alias: "Studio Desk" }} compact />
      </I18nProvider>,
    );
    expect(container.querySelector(".host-chip")?.textContent).toContain("Studio Desk");
    expect(container.querySelector(".host-chip")?.textContent).not.toContain("Mac Studio");

    const mobileLabel = (source: HostSourceSummary) => (
      <I18nProvider i18n={testI18n}>
        <FormTierContext.Provider value="mobile">
          <HostChip source={source} compact showLocal onRetry={onRetry} />
        </FormTierContext.Provider>
      </I18nProvider>
    );
    rerender(mobileLabel(remoteLive));
    const label = container.querySelector(".mob-host-label");
    expect(label?.getAttribute("title")).toContain("42ms");
    rerender(mobileLabel({ ...remoteLive, connection: "reconnecting", silentReconnectGrace: true }));
    expect(container.querySelector(".mob-host-label")).toBe(label);
    expect(label?.getAttribute("data-conn")).toBe("reconnecting");
    expect(container.querySelector("button")).toBeNull();
    rerender(mobileLabel(localLive));
    expect(container.querySelector('.mob-host-label [data-ic="home"]')).toBeTruthy();
    rerender(mobileLabel({ ...remoteLive, connection: "reconnecting" }));
    expect(screen.getByRole("button", { name: /Retry connection/i })).toBeTruthy();

    // Offline remote source shows Retry button invoking onRetry
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostChip source={{ ...remoteLive, connection: "reconnecting" }} onRetry={onRetry} />
      </I18nProvider>,
    );
    const retryBtn = screen.getByRole("button", { name: /Retry connection/i });
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("buildEntries inserts optimistic steer echo right before trailing live row without duplicating live", () => {
    const turns: Turn[] = [makeTurn({ id: "t-1", status: "running", endedAt: null })];
    const items: Item[] = [
      {
        id: "u-1",
        agentId: "a-1",
        turnId: "t-1",
        order: 1,
        createdAt: 100,
        kind: "user_message",
        text: "Initial task",
        mentions: [],
      },
      {
        id: "m-1",
        agentId: "a-1",
        turnId: "t-1",
        order: 2,
        createdAt: 150,
        kind: "agent_message",
        text: "Working on it…",
        streaming: true,
      },
    ];
    const entries = buildEntries(turns, items, {
      optimisticSend: {
        commandId: "opt-steer-1",
        agentId: "a-1",
        text: "Also add tests",
        mentions: [],
        startedAt: 300,
        steer: true,
      },
    });
    const liveEntries = entries.filter((e) => e.k === "live");
    expect(liveEntries).toHaveLength(1);
    const lastTwo = entries.slice(-2);
    expect(lastTwo[0]?.k).toBe("user");
    expect(lastTwo[0]?.k === "user" && lastTwo[0].item.text).toBe("Also add tests");
    expect(lastTwo[1]?.k).toBe("live");
  });
});

describe("Pillar 3 — Thread touch actions, error retry & double-submit guards", () => {
  function makeActions(overrides: Partial<ThreadActions> = {}): ThreadActions {
    return {
      agent: makeAgent(),
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: false,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
      ...overrides,
    };
  }

  it("keeps the same status row through a short drop and a sustained reconnect", () => {
    vi.useFakeTimers();
    const entries = buildEntries([makeTurn({ id: "running", status: "running", endedAt: null })], []);
    const actions = makeActions();
    let setReconnecting!: (active: boolean) => void;
    const freshIds = new Set<string>();
    function Status() {
      const [reconnecting, update] = useState(false);
      setReconnecting = update;
      return (
        <ThreadView entries={entries} actions={actions} meta={{ ...emptyMeta, reconnecting }} freshIds={freshIds} />
      );
    }
    const { container } = render(
      <Harness>
        <Status />
      </Harness>,
    );
    const row = container.querySelector(".live")!;
    const priorLabel = row.getAttribute("aria-label");
    act(() => setReconnecting(true));
    act(() => vi.advanceTimersByTime(LIVE_MIN_DWELL_MS - 1));
    expect(row.getAttribute("aria-label")).toBe(priorLabel);
    act(() => setReconnecting(false));
    act(() => vi.advanceTimersByTime(100));
    expect(row.getAttribute("aria-label")).toBe(priorLabel);
    act(() => setReconnecting(true));
    act(() => vi.advanceTimersByTime(LIVE_MIN_DWELL_MS));
    expect(container.querySelector(".live")).toBe(row);
    expect(row.getAttribute("aria-label")).toBe(translate(testI18n, "conn.reconnecting"));
    expect(row.querySelector(".el")).toBeNull();
    act(() => setReconnecting(false));
    expect(row.getAttribute("aria-label")).toBe(priorLabel);
    expect(container.querySelector(".live")).toBe(row);
  });

  it("toggles UserBubble data-acts='open' on tap/click for touch accessibility while ignoring inner action buttons", () => {
    const turns = [makeTurn({ id: "t-1" })];
    const items: Item[] = [
      {
        id: "u-1",
        agentId: "a-1",
        turnId: "t-1",
        order: 1,
        createdAt: 100,
        kind: "user_message",
        text: "Hello touch world",
        mentions: [],
      },
    ];
    const entries = buildEntries(turns, items);
    const copySpy = vi.fn();

    const { container } = render(
      <Harness>
        <ThreadView entries={entries} actions={makeActions({ copy: copySpy })} meta={emptyMeta} freshIds={new Set()} />
      </Harness>,
    );

    const row = container.querySelector<HTMLElement>(".m.user");
    const bubble = container.querySelector<HTMLElement>(".m.user .bubble");
    expect(row).toBeTruthy();
    expect(bubble).toBeTruthy();
    expect(row?.getAttribute("data-acts")).toBeNull();

    // Tap bubble -> opens touch action bar
    fireEvent.click(bubble!);
    expect(row?.getAttribute("data-acts")).toBe("open");

    // Clicking the copy button inside .msg-acts executes copy
    const copyBtn = container.querySelector<HTMLButtonElement>(".m.user button.copy-btn");
    expect(copyBtn).toBeTruthy();
    fireEvent.click(copyBtn!);
    expect(copySpy).toHaveBeenCalledWith("Hello touch world");

    // Tapping bubble again closes data-acts
    fireEvent.click(bubble!);
    expect(row?.getAttribute("data-acts")).toBeNull();
  });

  it.each(["touch", "pen"])(
    "leaves a %s hold on either message to text selection and keeps explicit actions",
    (pointerType) => {
      vi.useFakeTimers();
      // React replaces a zero event timestamp with wall time. Start both events on the same clock.
      vi.advanceTimersByTime(1);
      const quoteMessage = vi.fn();
      const forkFromTurn = vi.fn();
      const common = { agentId: "a-1", turnId: "t-1", createdAt: 100 };
      const entries = buildEntries(
        [makeTurn({ id: "t-1" })],
        [
          { ...common, id: "u", order: 1, kind: "user_message", text: "Select this prompt", mentions: [] },
          { ...common, id: "a", order: 2, kind: "agent_message", text: "Select this answer", streaming: false },
        ],
      );
      const { container } = render(
        <Harness>
          <ThreadView
            entries={entries}
            actions={makeActions({ quoteMessage, forkFromTurn })}
            meta={emptyMeta}
            freshIds={new Set()}
          />
        </Harness>,
      );
      const user = container.querySelector<HTMLElement>(".m.user")!;
      const answer = container.querySelector<HTMLElement>(".m.prose")!;
      const bubble = user.querySelector<HTMLElement>(".bubble")!;
      for (const target of [bubble, answer]) {
        const pointer = { pointerType, pointerId: 1, isPrimary: true };
        fireEvent.pointerDown(target, pointer);
        act(() => {
          vi.advanceTimersByTime(600);
        });
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.pointerUp(target, pointer);
        fireEvent.click(target, { detail: 1 });
        expect(user.dataset.acts).toBeUndefined();
      }
      const selection = window.getSelection()!;
      try {
        selection.selectAllChildren(bubble);
        fireEvent.click(bubble);
        expect(user.dataset.acts).toBeUndefined();
        expect(selection.toString()).toContain("Select this prompt");
      } finally {
        selection.removeAllRanges();
      }
      fireEvent.click(bubble);
      fireEvent.click(within(user).getByRole("button", { name: "More actions" }));
      fireEvent.click(screen.getByText("Fork from here"));
      expect(forkFromTurn).toHaveBeenCalledWith("t-1");
      fireEvent.click(within(answer).getByRole("button", { name: "More actions" }));
      fireEvent.click(screen.getByText("Quote in reply"));
      expect(quoteMessage).toHaveBeenCalledWith("Select this answer");
    },
  );

  it("surfaces inline error + Retry when ToolRow.loadFullPage fails and succeeds on Retry", async () => {
    let calls = 0;
    const readToolOutput = vi.fn(async (itemId: string, offset: number) => {
      calls += 1;
      if (calls === 1) throw new Error("504 gateway timeout");
      return { itemId, offset, text: "full output chunk", totalBytes: 17, hasMore: false };
    });
    const turns = [makeTurn({ id: "t-1" })];
    const items: Item[] = [
      {
        id: "tool-1",
        agentId: "a-1",
        turnId: "t-1",
        order: 1,
        createdAt: 100,
        kind: "tool_call",
        callId: "c-1",
        toolKind: "execute",
        title: "pnpm test",
        input: null,
        output: "truncated line 1",
        outputTruncated: true,
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
    ];
    const entries = buildEntries(turns, items);

    const { container } = render(
      <Harness>
        <ThreadView entries={entries} actions={makeActions({ readToolOutput })} meta={emptyMeta} freshIds={new Set()} />
      </Harness>,
    );

    // Expand tool row
    fireEvent.click(container.querySelector("button.tool")!);
    const loadFullBtn = await screen.findByRole("button", { name: /Load full output/i });
    fireEvent.click(loadFullBtn);

    // First attempt fails -> friendly inline error alert with Retry button appears
    await waitFor(() => expect(screen.getByText(/timed out/i)).toBeTruthy());
    const retryBtn = screen.getByRole("button", { name: /Retry/i });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(screen.getByText(/full output chunk/)).toBeTruthy());
    expect(readToolOutput).toHaveBeenCalledTimes(2);
  });

  it("marks clicked Approval option with inline spinner, locks siblings during RTT, and guards ProseEntry Fork double-click", async () => {
    let resolveFork!: () => void;
    const forkFromTurn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFork = resolve;
        }),
    );

    const turns = [
      makeTurn({ id: "t-1", index: 1, status: "completed" }),
      makeTurn({ id: "t-2", index: 2, status: "running", endedAt: null }),
    ];
    const items: Item[] = [
      {
        id: "m-1",
        agentId: "a-1",
        turnId: "t-1",
        order: 1,
        createdAt: 100,
        kind: "agent_message",
        text: "Ready to execute.",
        streaming: false,
      },
      {
        id: "perm-1",
        agentId: "a-1",
        turnId: "t-2",
        order: 2,
        createdAt: 120,
        kind: "permission_request",
        requestId: "req-1",
        toolCallId: null,
        title: "Run deploy",
        detail: null,
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
        status: "pending",
        decision: null,
        decidedAt: null,
      },
    ];
    const entries = buildEntries(turns, items);

    let setPending!: (next: Set<string>) => void;
    const answerPermission = vi.fn((req: { requestId: string }) => {
      setPending(new Set([req.requestId]));
    });

    function Wrapper() {
      const [pending, setP] = useState<Set<string>>(() => new Set());
      setPending = setP;
      return (
        <ThreadView
          entries={entries}
          actions={makeActions({ answerPermission, forkFromTurn })}
          meta={{ ...emptyMeta, pendingRequests: pending }}
          freshIds={new Set()}
        />
      );
    }

    const { container } = render(
      <Harness>
        <Wrapper />
      </Harness>,
    );

    // Approval card RTT spinner + sibling lock
    const allowBtn = screen.getByRole("button", { name: "Allow once" });
    const denyBtn = screen.getByRole("button", { name: "Deny" });
    fireEvent.click(allowBtn);
    expect(answerPermission).toHaveBeenCalledTimes(1);
    expect(allowBtn.querySelector(".spin")).toBeTruthy();
    expect(allowBtn.hasAttribute("disabled")).toBe(true);
    expect(denyBtn.hasAttribute("disabled")).toBe(true);
    fireEvent.click(denyBtn);
    expect(answerPermission).toHaveBeenCalledTimes(1);

    await act(async () => {
      setPending(new Set());
    });

    // Fork button double-submit guard
    const forkBtn = container.querySelector<HTMLButtonElement>(".msg-acts button.ibtn:not(.copy-btn):not(.tts-btn)");
    expect(forkBtn).toBeTruthy();
    fireEvent.click(forkBtn!);
    fireEvent.click(forkBtn!);
    expect(forkFromTurn).toHaveBeenCalledTimes(1);
    expect(forkBtn?.hasAttribute("disabled")).toBe(true);
    expect(forkBtn?.querySelector(".spin")).toBeTruthy();

    await act(async () => {
      resolveFork();
    });
    expect(forkBtn?.hasAttribute("disabled")).toBe(false);
  });

  it("keeps a native outcome_unknown bound to its original command until a definitive receipt", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const unknown = (commandId: string) => ({
      commandId,
      status: "rejected" as const,
      result: null,
      error: { code: "outcome_unknown" as const, message: "unresolved" },
      at: Date.now(),
    });
    const send = vi.fn(async (_type: unknown, _input: unknown, id?: string) => unknown(id!));
    client.command = send;
    const lookup = vi.fn(async (id: string) => unknown(id));
    client.getReceipt = lookup;
    let view!: ReturnType<typeof useDraftSubmission>;
    let store!: ReturnType<typeof createHostStore>;
    const accepted = vi.fn(() => undefined);
    function Probe() {
      view = useDraftSubmission("agent:a-1", accepted, "w-renderer");
      return null;
    }
    render(
      <Harness
        client={client}
        onReady={(ctx) => {
          store = ctx.store;
        }}
      >
        <Probe />
      </Harness>,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    await act(async () => {
      await view.submit((commandId) => ({
        type: "agent.send",
        agentId: "a-1",
        commandId,
        text: "Original",
        mentions: [],
        mode: "queue",
      }));
    });
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    expect(view.pending).toMatchObject({ sending: false, outcomeUnknown: true });
    expect(view.unrecorded).toBe(false);
    act(() => view.discard());
    expect(view.pending?.command.commandId).toBe(send.mock.calls[0]?.[2]);
    client.getReceipt = async (commandId) => ({
      commandId,
      status: "accepted",
      result: {},
      error: null,
      at: Date.now(),
    });
    await act(async () => view.submit());
    expect(view.pending).toBeUndefined();
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("checks a lost acknowledgment once, keeps new edits and never posts the original send twice", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const send = vi.fn(async (_type: unknown, _input: unknown, id?: string) => {
      throw new CommandOutcomeUnknownError(id!, new Error("connection closed"));
    });
    client.command = send;
    const receipt = vi.fn(async (_id: string) => null);
    client.getReceipt = receipt;
    const target = "agent:a-1";
    let ui!: ReturnType<typeof createUiStore>;
    let store!: ReturnType<typeof createHostStore>;
    let view!: ReturnType<typeof useDraftSubmission>;
    function Probe() {
      view = useDraftSubmission(target, undefined, "w-renderer");
      return null;
    }
    render(
      <Harness
        client={client}
        onReady={(ctx) => {
          ui = ctx.ui;
          store = ctx.store;
        }}
      >
        <Probe />
      </Harness>,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    await act(async () => {
      ui.getState().set(() => ({ drafts: { [target]: "Original" } }));
      await view.submit((commandId) => ({
        type: "agent.send",
        agentId: "a-1",
        commandId,
        text: "Original",
        mentions: [],
        mode: "queue",
      }));
    });
    await waitFor(() => expect(view.unrecorded).toBe(true));
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(receipt.mock.calls[0]?.[0]).toBe(send.mock.calls[0]?.[2]);
    act(() => {
      ui.getState().set(() => ({ drafts: { [target]: "Next" } }));
    });
    act(() => view.discard());
    expect(ui.getState().drafts[target]).toBe("Next");
    expect(send).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it.each(["grantId", "dataEpoch"] as const)(
    "ignores a delayed receipt after the original %s changed",
    async (field) => {
      const client = createFixtureClient({ latencyMs: 0, script: false });
      let release!: () => void;
      const query = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.command = vi.fn(async (_type, _input, id) => {
        throw new CommandOutcomeUnknownError(id!, new Error("lost acknowledgement"));
      });
      client.getReceipt = vi.fn(async (commandId) => {
        await query;
        return { commandId, status: "accepted" as const, error: null, result: {}, at: Date.now() };
      });
      const target = "agent:a-1";
      let ui!: ReturnType<typeof createUiStore>;
      let store!: ReturnType<typeof createHostStore>;
      let view!: ReturnType<typeof useDraftSubmission>;
      const accepted = vi.fn(() => undefined);
      function Probe() {
        view = useDraftSubmission(target, accepted, "w-renderer");
        return <span data-testid="optimistic-prompt">{useAuthorizedSubmission(target)?.command.text}</span>;
      }
      render(
        <Harness
          client={client}
          onReady={(ctx) => {
            ui = ctx.ui;
            store = ctx.store;
          }}
        >
          <Probe />
        </Harness>,
      );
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const scope = { hostId: "h", dataEpoch: "first", grantId: "granted" };
      store.scopeForResource = () => scope;
      await act(async () => {
        await view.submit((commandId) => ({
          type: "agent.send",
          commandId,
          agentId: "a-1",
          text: "Sent",
          mentions: [],
          mode: "queue",
        }));
      });
      await waitFor(() => expect(client.getReceipt).toHaveBeenCalledTimes(1));
      expect(view.pending).toMatchObject({ checkingReceipt: true, sending: false });
      expect(screen.getByTestId("optimistic-prompt").textContent).toBe("Sent");
      await act(async () => view.submit());
      expect(client.getReceipt).toHaveBeenCalledTimes(1);
      await act(async () => {
        scope[field] = "changed";
        ui.getState().set(() => ({ drafts: { [target]: "New text" } }));
        release();
        await query;
      });
      expect(view.authorityChanged).toBe(true);
      expect(screen.getByTestId("optimistic-prompt").textContent).toBe("");
      expect(accepted).not.toHaveBeenCalled();
      expect(ui.getState().drafts[target]).toBe("New text");
      expect(ui.getState().submissions[target]?.sending).toBe(false);
      await act(async () => view.submit());
      expect(client.command).toHaveBeenCalledTimes(1);
      expect(client.getReceipt).toHaveBeenCalledTimes(1);
      client.dispose();
    },
  );

  it("keeps identical next draft text and a fresh attachment across a delayed acknowledgment", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    client.command = async (_type, _input, commandId) => {
      await ack;
      return { commandId: commandId!, status: "accepted", result: {}, error: null, at: Date.now() };
    };
    const target = "agent:a-1";
    let ui!: ReturnType<typeof createUiStore>;
    let store!: ReturnType<typeof createHostStore>;
    let submit!: ReturnType<typeof useDraftSubmission>["submit"];
    function Probe() {
      submit = useDraftSubmission(target, undefined, "w-renderer").submit;
      return null;
    }
    render(
      <Harness
        client={client}
        onReady={(ctx) => {
          ui = ctx.ui;
          store = ctx.store;
        }}
      >
        <Probe />
      </Harness>,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const text = "Send this twice";
    let sending!: Promise<void>;
    act(() => {
      ui.getState().set(() => ({ drafts: { [target]: text } }));
      sending = submit((commandId) => ({
        type: "agent.send",
        commandId,
        agentId: "a-1",
        text,
        mentions: [],
        mode: "queue",
      }));
    });
    expect(ui.getState().drafts[target]).toBeUndefined();
    act(() => {
      ui.getState().set(() => ({
        drafts: { [target]: text },
        draftMaterials: {
          [target]: [{ kind: "snippet", id: "next", name: "next", content: "new material", lineCount: 1 }],
        },
      }));
    });
    await act(async () => {
      acknowledge();
      await sending;
    });
    expect(ui.getState().submissions[target]).toBeUndefined();
    expect(ui.getState().drafts[target]).toBe(text);
    expect(ui.getState().draftMaterials[target]?.[0]?.id).toBe("next");
    client.dispose();
  });

  it("useDraftSubmission immediately clears Composer draft on fresh submit and restores cleanly on Host rejection", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let rejectCommand!: (val: {
      commandId: string;
      status: "rejected";
      error: { code: string; message: string };
    }) => void;
    client.command = vi.fn(
      (cmd) =>
        new Promise((resolve) => {
          rejectCommand = (val) => resolve({ ...val, commandId: cmd.commandId } as never);
        }),
    ) as typeof client.command;

    let capturedUi!: ReturnType<typeof createUiStore>;
    let capturedStore!: ReturnType<typeof createHostStore>;
    let capturedSubmit!: ReturnType<typeof useDraftSubmission>["submit"];

    function Probe() {
      const sub = useDraftSubmission("agent:a-1", undefined, "w-renderer");
      capturedSubmit = sub.submit;
      return <div data-testid="err">{sub.error?.message ?? ""}</div>;
    }

    render(
      <Harness
        client={client}
        onReady={({ ui, store }) => {
          capturedUi = ui;
          capturedStore = store;
        }}
      >
        <Probe />
      </Harness>,
    );

    await waitFor(() => {
      expect(capturedUi).toBeTruthy();
      expect(capturedStore?.getState().connection).toBe("live");
    });
    act(() => {
      capturedUi.getState().set((s) => ({ drafts: { ...s.drafts, "agent:a-1": "Ship remote polish" } }));
    });
    expect(capturedUi.getState().drafts["agent:a-1"]).toBe("Ship remote polish");

    let submitPromise!: Promise<void>;
    act(() => {
      submitPromise = capturedSubmit(
        (commandId) => ({
          type: "agent.send",
          commandId,
          agentId: "a-1",
          text: "Ship remote polish",
          mentions: [],
          mode: "queue",
        }),
        { rawDraft: "Ship remote polish" },
      );
    });

    // Draft cleared IMMEDIATELY before Host responds!
    expect(capturedUi.getState().drafts["agent:a-1"]).toBeUndefined();

    // Host rejects -> draft is seamlessly restored!
    await act(async () => {
      rejectCommand({
        commandId: "c-1",
        status: "rejected",
        error: { code: "rate_limited", message: "Rate limit exceeded" },
      });
      await submitPromise;
    });

    expect(capturedUi.getState().drafts["agent:a-1"]).toBe("Ship remote polish");
    expect(screen.getByTestId("err").textContent).toContain("Rate limit exceeded");
    client.dispose();
  });
});

describe("Pillar 4 — Smooth streaming pacer & InlineImage / ImageLightbox", () => {
  it("paces streaming bursts with EWMA soft-clamped [65, 420] cps and drains smoothly over ~200ms on stream end", () => {
    // Pure pacing invariants
    const rate1 = updateArrivalRateEwma(null, 60, 500); // 120 cps
    expect(rate1).toBe(120);
    const rate2 = updateArrivalRateEwma(rate1, 600, 100); // sample clamped to STREAM_MAX_CPS (420)
    expect(rate2).toBeCloseTo(120 * 0.75 + STREAM_MAX_CPS * 0.25, 2);

    // Slower CJK-like arrival rate (~35 cps) tracks cleanly below 65 cps instead of sprinting & stalling.
    const cjkRate = updateArrivalRateEwma(null, 7, 200);
    expect(cjkRate).toBe(35);
    const cjkCps = computeSmoothStreamCps({ arrivalCps: cjkRate, backlog: 4, draining: false });
    expect(cjkCps).toBeGreaterThanOrEqual(STREAM_MIN_CPS);
    expect(cjkCps).toBeLessThan(55);

    // Inline markdown delimiter snapping keeps inline code & bold words whole without dead opener frames.
    expect(snapWordBoundary("远端 `main` 与本地", 4)).toBe(9);
    expect(snapWordBoundary("这是 **合成** 的", 4)).toBe(6);

    const streamingCps = computeSmoothStreamCps({
      arrivalCps: 120,
      backlog: 80,
      draining: false,
    });
    expect(streamingCps).toBeGreaterThanOrEqual(STREAM_MIN_CPS);
    expect(streamingCps).toBeLessThanOrEqual(STREAM_MAX_CPS);

    const settleCps = computeSmoothStreamCps({
      arrivalCps: 120,
      backlog: 40,
      draining: true,
      drainRemainingMs: 100,
    });
    expect(settleCps).toBeGreaterThanOrEqual(400);

    // Hook smooth drain-out behavior (no instant hard end-snap when streaming flips false)
    let rafNow = 1000;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockImplementation(() => rafNow);

    function StreamProbe({ text, streaming }: { text: string; streaming: boolean }) {
      const shown = useSmoothStream(text, streaming);
      return <div data-testid="shown">{shown}</div>;
    }

    const { rerender } = render(<StreamProbe text="" streaming={true} />);
    const burst = "A".repeat(120);
    rerender(<StreamProbe text={burst} streaming={true} />);

    // First frame advances smoothly instead of dumping all 120 chars at once
    act(() => {
      rafNow += 16;
      const cb = rafQueue.shift();
      cb?.(rafNow);
    });
    const midStreamingLen = screen.getByTestId("shown").textContent?.length ?? 0;
    expect(midStreamingLen).toBeGreaterThan(0);
    expect(midStreamingLen).toBeLessThan(120);

    // A foreground stream can advance on the next 120 Hz frame, but never before 8ms.
    act(() => {
      rafNow += 7;
      rafQueue.shift()?.(rafNow);
    });
    expect(screen.getByTestId("shown").textContent?.length).toBe(midStreamingLen);
    act(() => {
      rafNow += 1;
      rafQueue.shift()?.(rafNow);
    });
    expect(screen.getByTestId("shown").textContent?.length).toBeGreaterThan(midStreamingLen);

    // Streaming ends -> does NOT hard-snap synchronously; drains smoothly within ~200ms
    rerender(<StreamProbe text={burst} streaming={false} />);
    const immediateAfterStop = screen.getByTestId("shown").textContent?.length ?? 0;
    expect(immediateAfterStop).toBeLessThan(120);

    for (let i = 0; i < 16 && rafQueue.length > 0; i++) {
      act(() => {
        rafNow += 20;
        const cb = rafQueue.shift();
        cb?.(rafNow);
      });
    }
    expect(screen.getByTestId("shown").textContent).toBe(burst);

    // A large live burst must catch up while the turn is still running. A fixed
    // 420 chars/sec ceiling would leave most of this text queued a second later.
    const longText = burst + "连续输出。".repeat(500);
    rerender(<StreamProbe text={longText} streaming={true} />);
    for (let i = 0; i < 60 && rafQueue.length > 0; i++) {
      act(() => {
        rafNow += 16;
        rafQueue.shift()?.(rafNow);
      });
    }
    expect(screen.getByTestId("shown").textContent).toBe(longText);
  });

  it("InlineImage renders .inline-img-lqip, preserves single-image aspectRatio, respects saveData, and never corrupts presigned URLs on Retry", async () => {
    const lqip = "data:image/png;base64,iVBORw0KGgo=";
    const signedUrl = "https://cdn.example.com/img.png?X-Amz-Signature=deadbeef&Expires=999999";

    const origConn = (navigator as Navigator & { connection?: unknown }).connection;
    Object.defineProperty(navigator, "connection", {
      value: { saveData: true },
      configurable: true,
    });

    try {
      const { container } = render(
        <Harness>
          <InlineImage source={{ kind: "url", url: signedUrl, alt: "Signed shot" }} />
        </Harness>,
      );

      // Single image preserves intrinsic aspect ratio immediately (no 84px -> 360px CLS jump)
      const frame = container.querySelector<HTMLElement>(".inline-img-frame");
      expect(frame?.style.aspectRatio).toBe("4 / 3");

      // Under saveData=true, shows tap-to-load placeholder before firing full network fetch
      const tapBtn = await screen.findByRole("button", { name: /Tap to load image/i });
      expect(container.querySelector(".inline-img-frame img")).toBeNull();

      // Tapping loads the exact presigned URL untouched
      fireEvent.click(tapBtn);
      const img = await waitFor(() => {
        const el = container.querySelector<HTMLImageElement>(".inline-img-frame img");
        if (!el) throw new Error("image not mounted");
        return el;
      });
      expect(img.getAttribute("src")).toBe(signedUrl);

      // Trigger load error -> click Retry -> presigned URL remains untouched (NO ?_ram_retry= corruption!)
      fireEvent.error(img);
      const retryBtn = await screen.findByRole("button", { name: /Retry/i });
      fireEvent.click(retryBtn);
      const retriedImg = await waitFor(() => {
        const el = container.querySelector<HTMLImageElement>(".inline-img-frame img");
        if (!el) throw new Error("retried image not mounted");
        return el;
      });
      expect(retriedImg.getAttribute("src")).toBe(signedUrl);
      expect(retriedImg.getAttribute("src")).not.toContain("_ram_retry");
    } finally {
      Object.defineProperty(navigator, "connection", {
        value: origConn,
        configurable: true,
      });
    }

    // Attachment with LQIP emits dedicated blurred .inline-img-lqip layer underneath the main image
    const att: AttachmentRef = {
      id: "att-lqip-1",
      kind: "image",
      name: "mockup.png",
      mime: "image/png",
      size: 2048,
      sha256: "a".repeat(64),
      width: 1200,
      height: 800,
      lqip,
    };
    const { container: c2 } = render(
      <Harness>
        <InlineImage source={{ kind: "attachment", ref: att }} />
      </Harness>,
    );
    const lqipEl = c2.querySelector<HTMLElement>(".inline-img-lqip");
    expect(lqipEl).toBeTruthy();
    expect(lqipEl?.style.backgroundImage).toContain(lqip);
    const frame2 = c2.querySelector<HTMLElement>(".inline-img-frame");
    expect(frame2?.style.aspectRatio).toBe("1200 / 800");
  });

  it("rechecks the resource owner's link and manual data saver before warming each neighbor", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client);
    const ui = createUiStore(null);
    let constrained = true;
    host.isLocalResource = () => false;
    host.routeKindForResource = (id) => (id === "other" ? "relay" : "tailscale");
    client.getLinkQuality = () => ({
      grade: constrained ? "poor" : "good",
      constrained,
      srttMs: 170,
      jitterMs: 30,
      lossRate: 0,
      lastSyncedAt: null,
    });
    const load = vi.fn(async () => new Blob(["original"]));
    const { signal } = new AbortController();
    const warm = adjacentImagePrefetch({ host, ui }, "current", load);
    try {
      await warm(signal);
      expect(load).not.toHaveBeenCalled();
      constrained = false;
      await warm(signal);
      expect(load).toHaveBeenCalledTimes(1);
      await adjacentImagePrefetch({ host, ui }, "other", load)(signal);
      ui.getState().set((s) => ({ prefs: { ...s.prefs, lowBandwidthMode: "on" } }));
      await warm(signal);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      host.dispose?.();
      client.dispose();
    }
  });

  it("reserves Relay reads for the selected gallery image and rechecks the route on navigation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const originals: string[] = [];
    const image = new Blob(["image"], { type: "image/png" });
    let route: "lan" | "relay" = "relay";
    client.readAttachment = async (id, opts) => {
      if (opts?.variant === "full") originals.push(id);
      return image;
    };
    client.readFilePreview = async (_ws, path, _signal, _previous, opts) => {
      originals.push(`${path}:${opts?.allowLarge === true ? "explicit" : "preview"}`);
      return image;
    };
    client.readFileThumbnail = async () => image;
    const attachment = (id: string): AttachmentRef => ({
      id,
      name: id,
      kind: "image",
      size: 1024,
      mime: "image/png",
      sha256: "a".repeat(64),
    });
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    try {
      const { container } = render(
        <Harness
          client={client}
          onReady={({ store }) => {
            store.routeKindForResource = () => route;
            store.isLocalResource = () => false;
          }}
        >
          <ImageGallery
            sources={[
              { kind: "attachment", ref: attachment("focus.png") },
              { kind: "workspace", workspaceId: "w", path: "next.png" },
              { kind: "workspace", workspaceId: "w", path: "later.png" },
              { kind: "attachment", ref: attachment("previous.png") },
            ]}
          />
        </Harness>,
      );
      fireEvent.click(container.querySelector<HTMLButtonElement>(".inline-img-tile")!);
      await waitFor(() => expect(originals).toContain("focus.png"));
      expect(originals).toEqual(["focus.png"]);
      route = "lan";
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => expect(originals).toContain("later.png:preview"));
      expect(originals).toContain("next.png:explicit");
      route = "relay";
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => expect(document.querySelector(".img-lb-count")?.textContent).toContain("3 / 4"));
      expect(originals).not.toContain("previous.png");
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => expect(originals).toContain("previous.png"));
    } finally {
      client.dispose();
    }
  });

  it("ImageLightbox surfaces loadFull errors with Retry pill and prefetches adjacent slides", async () => {
    let attempts = 0;
    const loadFull = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Connection reset");
      return new Blob(["img"], { type: "image/png" });
    });
    const prefetchNeighbor = vi.fn(async () => {});

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-full-img");
    URL.revokeObjectURL = vi.fn();

    try {
      const slides: LightboxImageItem[] = [
        { id: "s1", name: "first.png", previewUrl: "data:image/png;base64,iVBORw0KGgo=", loadFull },
        { id: "s2", name: "second.png", previewUrl: "data:image/png;base64,iVBORw0KGgo=", prefetch: prefetchNeighbor },
      ];

      function Launcher() {
        const lb = useImageLightbox();
        return (
          <button type="button" onClick={() => lb?.open(slides, 0)}>
            Open Lightbox
          </button>
        );
      }

      render(
        <I18nProvider i18n={testI18n}>
          <OverlayProvider>
            <ImageLightboxProvider>
              <Launcher />
            </ImageLightboxProvider>
          </OverlayProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Open Lightbox" }));

      // Prefetches adjacent slide 1
      await waitFor(() => expect(prefetchNeighbor).toHaveBeenCalledTimes(1));

      // First loadFull fails -> error alert & Retry pill visible (not swallowed!)
      await waitFor(() => expect(screen.getByText(/Couldn’t load full resolution/)).toBeTruthy());
      const retryBtn = screen.getByRole("button", { name: /Retry/i });
      fireEvent.click(retryBtn);

      await waitFor(() => expect(loadFull).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText(/Couldn’t load full resolution/)).toBeNull());
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe("Pillar 2 — GraphView, DiffView & FileView weak-network resilience", () => {
  it("GraphView surfaces fetch errors with Retry, keeps graph canvas default on narrow containers with TB layout, and allows switching to list", async () => {
    let roCallback: ResizeObserverCallback | null = null;
    class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", MockRO);

    const client = createFixtureClient({ latencyMs: 0, script: false });
    let calls = 0;
    const mockDag: GraphDag = {
      coordinationId: "coord-1",
      suiteName: null,
      orchestration: null,
      nodes: [
        {
          id: "n-1",
          kind: "agent",
          assignmentId: null,
          agentId: "a-1",
          hostId: "h-1",
          hostName: "Mac Studio",
          workspaceId: "w-renderer",
          workspaceName: "ramulus",
          branch: "main",
          title: "Build package",
          profile: null,
          executor: "codex",
          depth: 0,
          scope: null,
          state: "running",
          attention: null,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: 1200,
          offline: false,
        },
      ],
      edges: [],
      criticalPathIds: [],
      blockingNodeIds: [],
      acceptanceGates: [],
      summary: {
        total: 1,
        pending: 0,
        running: 1,
        blocked: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        unknown: 0,
      },
    };
    Object.defineProperty(client, "graphDag", {
      value: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("Host unreachable");
        return mockDag;
      }),
      configurable: true,
    });

    const { container } = render(
      <Harness client={client}>
        <GraphView coordinationId="coord-1" />
      </Harness>,
    );

    // Error surfaced with Retry instead of misleading empty state
    await waitFor(() => expect(screen.getByText(/Host unreachable/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));

    // Retry succeeds -> DAG renders
    await waitFor(() => expect(screen.getAllByText("Build package").length).toBeGreaterThan(0));

    // Shrink container width to 480px -> stays on visual Graph canvas by default in vertical (TB) orientation
    act(() => {
      roCallback?.([{ contentRect: { width: 480, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    const stage = container.querySelector<HTMLElement>(".graph-stage");
    expect(stage?.dataset.mode).toBe("canvas");
    expect(stage?.dataset.orient).toBe("tb");
    expect(container.querySelector(".graph-canvas-viewport")).toBeTruthy();

    // User can still switch to Task list explicitly via toggle button
    fireEvent.click(screen.getByRole("button", { name: /Task list|任务列表/i }));
    expect(container.querySelector(".graph-list")).toBeTruthy();
    client.dispose();
  });

  it("DiffView hides split mode toggle and falls back to unified when container width < 660px", async () => {
    let roCallback: ResizeObserverCallback | null = null;
    class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", MockRO);

    const client = createFixtureClient({ latencyMs: 0, script: false });
    const workspaceDiff = vi.fn(async () => ({
      patch: "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n",
    }));
    Object.defineProperty(client, "workspaceDiff", {
      value: workspaceDiff,
      configurable: true,
    });

    const { container } = render(
      <Harness client={client}>
        <DiffView ws="w-renderer" path="src/app.ts" area="unstaged" />
      </Harness>,
    );

    await waitFor(() => expect(container.querySelector(".diff-mode-seg")).toBeTruthy());

    // Narrow pane (< 660px) hides split mode selector and forces unified layout
    act(() => {
      roCallback?.([{ contentRect: { width: 520, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    expect(container.querySelector(".diff-mode-seg")).toBeNull();

    // Clicking the file name in DiffView copies only the file name and confirms with data-copied="true"
    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      const nameBtn = container.querySelector<HTMLButtonElement>(".diff-view .fv-head .fv-name-btn");
      expect(nameBtn).toBeTruthy();
      fireEvent.click(nameBtn!);
      await waitFor(() => expect(nameBtn?.getAttribute("data-copied")).toBe("true"));
      expect(writeText).toHaveBeenCalledWith("app.ts");
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        value: originalClipboard,
        configurable: true,
      });
    }

    // DiffView renders a single top header with Reload inside the unified overflow menu
    expect(container.querySelector(".diff-view .preview-tools")).toBeNull();
    const callsBeforeReload = workspaceDiff.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /reload/i }));
    await waitFor(() => expect(workspaceDiff.mock.calls.length).toBeGreaterThan(callsBeforeReload), { timeout: 2000 });
    client.dispose();
  });

  it.each([
    ["history", "photo.png", "Binary files a/photo.png and b/photo.png differ", ".change-patch"],
    ["deleted", "photo.png", "Binary files a/photo.png and /dev/null differ", ".change-patch"],
    ["unsupported", "archive.bin", null, ".es-stage"],
    ["empty", "photo.png", "", ".es-stage"],
    ["text", "photo.png", "@@ -1 +1 @@\n-old\n+new\n", ".diff-code"],
  ] as const)("keeps the %s diff without reading working-tree bytes", async (scenario, path, patch, selector) => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const read = vi.spyOn(client, "readFilePreview");
    vi.spyOn(client, "workspaceDiff").mockResolvedValue({ patch });
    vi.spyOn(client, "workspaceCommitDiff").mockResolvedValue({ patch });
    vi.spyOn(client, "workspaceChanges").mockResolvedValue({
      branch: "main",
      files: [{ path, area: "unstaged", status: scenario === "deleted" ? "D" : "M", additions: null, deletions: null }],
    });
    try {
      const { container } = render(
        <Harness client={client}>
          <DiffView
            ws="w-renderer"
            path={path}
            area="unstaged"
            {...(scenario === "history" ? { commit: "abcdef0" } : {})}
          />
        </Harness>,
      );
      await waitFor(() => expect(container.querySelector(selector)).toBeTruthy());
      expect(read).not.toHaveBeenCalled();
      if (scenario === "unsupported") expect(screen.getByRole("button", { name: "Open current file" })).toBeTruthy();
    } finally {
      client.dispose();
    }
  });

  it("FileView keeps open file visible when mounted and loaded", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const mockFile: FileContent = {
      path: "src/notes.txt",
      size: 20,
      text: "Keep editing offline",
      truncated: false,
      version: "v1",
    };
    Object.defineProperty(client, "readFile", {
      value: vi.fn(async () => mockFile),
      configurable: true,
    });

    const { container } = render(
      <Harness client={client}>
        <FileView ws="w-renderer" path="src/notes.txt" />
      </Harness>,
    );

    await waitFor(() => expect(container.textContent).toContain("Keep editing offline"));
    client.dispose();
  });

  it("refreshes just the affected directory once after a local file mutation", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const list = vi.spyOn(client, "listFiles").mockImplementation(async (_ws, path) =>
      path
        ? []
        : [
            { name: "src", path: "src", kind: "dir", size: null },
            { name: "unrelated", path: "unrelated", kind: "dir", size: null },
          ],
    );
    let host: ReturnType<typeof createHostStore> | undefined;
    render(
      <Harness
        client={client}
        onReady={({ store }) => {
          host = store;
        }}
      >
        <FilesPanel
          wsId="w-renderer"
          wsPath="/work"
          archived={false}
          unavailable={null}
          activeFilePath={null}
          overlay={false}
          visible
        />
      </Harness>,
    );
    fireEvent.click(await screen.findByRole("treeitem", { name: "src" }));
    await waitFor(() => expect(list.mock.calls.map((call) => call[1])).toContain("src"));
    await act(async () => {
      await Promise.allSettled(list.mock.results.map((call) => call.value));
    });
    list.mockClear();
    vi.useFakeTimers();
    await act(async () => {
      if (!host) throw new Error("Host store did not mount");
      notifyWorkspaceFilesChanged(host, "w-renderer", ["src/a.txt", "src/b.txt", "unrelated/c.txt"]);
      host.invalidateWorkspaceFiles?.("w-renderer", ["src/a.txt", "src/b.txt"]);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(list.mock.calls.map((call) => call[1])).toEqual(["src"]);
    client.dispose();
  });

  it("keeps cached file rows in place when an automatic reload fails and reports a failed manual refresh", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const list = vi
      .spyOn(client, "listFiles")
      .mockResolvedValue([{ name: "notes.txt", path: "notes.txt", kind: "file", size: 20 }]);
    let host: ReturnType<typeof createHostStore> | undefined;
    render(
      <Harness client={client} onReady={({ store }) => (host = store)}>
        <FilesPanel
          wsId="w-renderer"
          wsPath="/work"
          archived={false}
          unavailable={null}
          activeFilePath={null}
          overlay={false}
          visible
        />
      </Harness>,
    );
    try {
      const file = await screen.findByRole("treeitem", { name: "notes.txt" });
      list.mockClear().mockRejectedValue(new TypeError("Failed to fetch"));
      vi.useFakeTimers();
      await act(async () => {
        if (!host) throw new Error("Host store did not mount");
        notifyWorkspaceFilesChanged(host, "w-renderer", ["notes.txt"]);
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(list).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("treeitem", { name: "notes.txt" })).toBe(file);
      expect(document.querySelector(".ftree-inline-err")).toBeNull();

      await act(async () => fireEvent.click(screen.getByRole("button", { name: /刷新|Refresh/i })));
      expect(document.querySelector(".ftree-inline-err")).toBeTruthy();
      expect(screen.getByRole("treeitem", { name: "notes.txt" })).toBe(file);
    } finally {
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("defers targeted directory invalidations across hide and applies them once on reveal", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let fileNames = ["a.txt"];
    const list = vi
      .spyOn(client, "listFiles")
      .mockImplementation(async (_ws, path) =>
        path === "src"
          ? fileNames.map((name) => ({ name, path: `src/${name}`, kind: "file", size: 20 }))
          : [{ name: "src", path: "src", kind: "dir", size: null }],
      );
    let host: ReturnType<typeof createHostStore> | undefined;
    function FilesTabs() {
      const [visible, setVisible] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setVisible((value) => !value)}>
            Toggle Files
          </button>
          <div hidden={!visible}>
            <FilesPanel
              wsId="w-renderer"
              wsPath="/work"
              archived={false}
              unavailable={null}
              activeFilePath={null}
              overlay={false}
              visible={visible}
            />
          </div>
        </>
      );
    }
    render(
      <Harness
        client={client}
        onReady={({ store }) => {
          host = store;
        }}
      >
        <FilesTabs />
      </Harness>,
    );
    try {
      fireEvent.click(await screen.findByRole("treeitem", { name: "src" }));
      await screen.findByRole("treeitem", { name: "a.txt" });
      const toggle = screen.getByRole("button", { name: "Toggle Files" });
      list.mockClear();
      vi.useFakeTimers();
      if (!host) throw new Error("Host store did not mount");
      notifyWorkspaceFilesChanged(host, "w-renderer", ["src/a.txt"]);
      fireEvent.click(toggle);
      fileNames = ["a.txt", "b.txt"];
      await act(async () => {
        notifyWorkspaceFilesChanged(host!, "w-renderer", ["src/b.txt"]);
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(list).not.toHaveBeenCalled();

      fireEvent.click(toggle);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(list.mock.calls.filter((call) => call[1] === "src")).toHaveLength(1);
      expect(screen.getByRole("treeitem", { name: "b.txt" })).toBeTruthy();
    } finally {
      client.dispose();
    }
  });

  it.each([
    ["clip.wav", "audio/wav"],
    ["book.pdf", "application/pdf"],
  ])("retains a live %s ticket across tab switches and renews an expired one", async (path, mime) => {
    await import("./preview/MediaPreview.tsx");
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const expiresAt = Date.now() + 60000;
    const ticket = vi.fn(async () => ({ url: "/media-stream/file", size: 2048, mime, expiresAt }));
    Object.defineProperty(client, "createFileStreamTicket", { value: ticket });
    function SwitchableFile() {
      const [hidden, setHidden] = useState(false);
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <button type="button" onClick={() => setHidden(!hidden)}>
            Switch tab
          </button>
          <FileView ws="w-renderer" path={path} />
        </TabVisibilityContext.Provider>
      );
    }
    try {
      const { container } = render(
        <Harness client={client}>
          <SwitchableFile />
        </Harness>,
      );
      await waitFor(() => expect(ticket).toHaveBeenCalledOnce());
      if (mime === "audio/wav") {
        await waitFor(() => expect(container.querySelector("audio")?.src).toContain("/media-stream/file"));
        container.querySelector("audio")!.currentTime = 10;
      }
      const toggle = screen.getByText("Switch tab");
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      expect(ticket).toHaveBeenCalledTimes(1);
      if (mime === "audio/wav") expect(container.querySelector("audio")?.currentTime).toBe(10);
      fireEvent.click(toggle);
      vi.spyOn(Date, "now").mockReturnValue(expiresAt);
      fireEvent.click(toggle);
      expect(ticket).toHaveBeenCalledTimes(2);
    } finally {
      client.dispose();
    }
  });

  it("confirms large Relay media before opening the segmented player and never reads a full Blob", async () => {
    await import("./preview/MediaPreview.tsx");
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const readFilePreview = vi.fn();
    const openFilePlayback = vi
      .fn()
      .mockRejectedValueOnce(new HostRequestError(413, "relay_large_media", "confirmation required"))
      .mockResolvedValue({
        size: 250_000_000,
        duration: 120,
        partSeconds: 3.2,
        hasAudio: false,
        etag: "v1",
        readPart: vi.fn(),
      });
    Object.defineProperties(client, {
      openFilePlayback: { value: openFilePlayback },
      readFilePreview: { value: readFilePreview },
      createFileStreamTicket: { value: async () => null },
    });
    vi.stubGlobal(
      "MediaSource",
      class extends EventTarget {
        static isTypeSupported() {
          return true;
        }
        readyState = "closed";
      },
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:parts");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const { container, unmount } = render(
        <Harness client={client}>
          <FileView ws="w-renderer" path="large.mov" />
        </Harness>,
      );
      const confirm = await screen.findByRole("button", { name: testI18n.t("preview.relayLargeMediaLoad") });
      expect(openFilePlayback).toHaveBeenCalledTimes(1);
      expect(openFilePlayback.mock.calls[0]?.[2]).toMatchObject({ allowLarge: false, largeOnly: true });
      fireEvent.click(confirm);
      await waitFor(() => expect(container.querySelector("video")?.src).toBe("blob:parts"));
      expect(openFilePlayback.mock.calls[1]?.[2]).toMatchObject({ allowLarge: true, largeOnly: true });
      expect(openFilePlayback).toHaveBeenCalledTimes(2);
      expect(readFilePreview).not.toHaveBeenCalled();
      unmount();
      expect(revoke).toHaveBeenCalledWith("blob:parts");
    } finally {
      vi.unstubAllGlobals();
      client.dispose();
    }
  });

  it("keeps the video source on workspace revalidation and fetches fresh bytes on explicit reload", async () => {
    // Load the lazy preview before measuring state changes in the mounted player.
    await import("./preview/MediaPreview.tsx");
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const readFilePreview = vi.fn(
      async (_ws: string, _path: string, _signal?: AbortSignal, previous?: Blob) =>
        previous ?? new Blob(["clip"], { type: "video/mp4" }),
    );
    Object.defineProperty(client, "readFilePreview", { value: readFilePreview });
    let host: ReturnType<typeof createHostStore> | undefined;
    const { container } = render(
      <Harness
        client={client}
        onReady={({ store }) => {
          host = store;
        }}
      >
        <FileView ws="w-renderer" path="clip.mp4" />
      </Harness>,
    );

    await waitFor(() => expect(container.querySelector("video")?.src ?? "").toMatch(/^blob:/));
    const video = container.querySelector("video");
    const source = video?.src;
    act(() => host?.invalidateWorkspaceFiles?.("w-renderer"));
    expect(readFilePreview).toHaveBeenCalledTimes(1);
    expect(container.querySelector("video")).toBe(video);
    expect(video?.src).toBe(source);

    fireEvent.click(screen.getByRole("button", { name: "File actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /reload/i }));
    await waitFor(() => {
      const reloaded = container.querySelector("video")?.src ?? "";
      expect(reloaded).toMatch(/^blob:/);
      expect(reloaded).not.toBe(source);
    });
    expect(readFilePreview).toHaveBeenCalledTimes(2);
    expect(readFilePreview.mock.calls[1]?.[3]).toBeUndefined();
    client.dispose();
  }, 15_000);
});
