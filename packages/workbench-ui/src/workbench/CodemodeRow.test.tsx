import { createHostStore } from "@ramulus/client";
import type { Item, ItemOf, Turn } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { workbenchDest } from "./index.tsx";
import * as codemode from "./model/codemode.ts";
import { activityOf, buildEntries } from "./model/entries.ts";
import { type ThreadActions, ThreadView } from "./Thread.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeCodemodeItem(overrides: Partial<ItemOf<"tool_call">> = {}): ItemOf<"tool_call"> {
  return {
    id: "i-cm-1",
    agentId: "a-pi",
    turnId: "t-1",
    order: 2,
    createdAt: 10_000,
    completedAt: 10_600,
    kind: "tool_call",
    callId: "cm-1",
    toolKind: "execute",
    title: "codemode",
    input: {
      code: '// @options: {"timeout_ms": 60000}\nconst r = await tools.bash({ command: "git status --short" });\nawait tools.edit({ path: "src/app.ts", oldText: "old", newText: "new" });\nconsole.log("done");\nreturn r;',
    },
    output:
      "Script completed\nWall time 0.6 seconds\nOutput:\n M src/app.ts\n<console_output>\ndone\n</console_output>",
    status: "completed",
    exitCode: null,
    locations: [{ path: "src/app.ts", line: null }],
    diffs: [{ path: "src/app.ts", changeKind: "edit", oldText: "old", newText: "new" }],
    nestedCalls: [
      {
        id: "cm-1/1",
        name: "bash",
        toolKind: "execute",
        summary: "git status --short",
        status: "completed",
        durationMs: 119,
      },
      {
        id: "cm-1/2",
        name: "edit",
        toolKind: "edit",
        summary: "src/app.ts",
        status: "completed",
        durationMs: 8,
        locations: [{ path: "src/app.ts", line: 12 }],
      },
    ],
    ...overrides,
  };
}

function renderThread(turns: Turn[], items: Item[], overrides: Partial<ThreadActions> = {}) {
  const client = createFixtureClient();
  const store = createHostStore(client);
  const ui = createUiStore(null);
  const i18n = createI18n("zh-CN");
  const openFile = vi.fn();
  const openDiff = vi.fn();
  const copy = vi.fn();
  const actions: ThreadActions = {
    agent: { id: "a-pi", workspaceId: "ws-1", executor: "pi", title: "Pi Agent", workspacePath: "/repo" },
    openFile,
    openDiff,
    workspaces: [{ id: "ws-1", name: "ramulus", path: "/repo" }],
    answerPermission: vi.fn(),
    focusQuestion: vi.fn(),
    stop: vi.fn(),
    canStop: false,
    inspectTurn: vi.fn(),
    checkTurn: vi.fn(),
    restoreInput: vi.fn(),
    copy,
    onLink: vi.fn(),
    ...overrides,
  };
  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    const entries = buildEntries(turns, items);
    return (
      <ShellContext.Provider value={api}>
        <ThreadView
          entries={entries}
          actions={actions}
          freshIds={new Set()}
          meta={{
            unresolvedTurnId: null,
            checkingTurn: null,
            restorableTurnId: null,
            requestErrors: {},
            pendingRequests: new Set(),
          }}
        />
      </ShellContext.Provider>
    );
  }
  const view = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return { ...view, openFile, openDiff, copy };
}

describe("CodemodeRow thread rendering", () => {
  it("renders a scannable codemode header, expands into nested calls + diffs + highlighted script + parsed output, and opens workspace files", async () => {
    const turn: Turn = {
      id: "t-1",
      agentId: "a-pi",
      index: 1,
      status: "completed",
      startedAt: 9_000,
      endedAt: 11_000,
      message: null,
    };
    const parse = vi.spyOn(codemode, "parseCodemodeOutput");
    const cm = makeCodemodeItem();
    const { container, openFile, copy } = renderThread(
      [turn],
      [
        {
          id: "i-u-1",
          agentId: "a-pi",
          turnId: "t-1",
          order: 1,
          createdAt: 9_000,
          kind: "user_message",
          text: "Check",
          mentions: [],
        },
        cm,
      ],
    );

    const row = container.querySelector<HTMLButtonElement>(".cm-row");
    expect(row).toBeTruthy();
    expect(row?.textContent).toContain("codemode");
    expect(row?.textContent).toContain("bash · edit");
    expect(row?.textContent).toContain("2 次调用");
    expect(row?.textContent).toContain("0.6s");
    expect(row?.textContent).toContain("+1");
    expect(row?.textContent).toContain("−1");
    expect(row?.textContent).not.toContain("Script completed");
    expect(parse).not.toHaveBeenCalled();

    fireEvent.click(row!);

    await waitFor(() => {
      expect(container.querySelector(".cm-card")).toBeTruthy();
    });
    const card = container.querySelector<HTMLElement>(".cm-card")!;
    expect(card.textContent).toContain("git status --short");
    expect(card.textContent).toContain("119ms");
    expect(card.textContent).toContain("src/app.ts");
    // Script rendered as clean JS (without escaped JSON wrapper or raw @options line)
    expect(card.textContent).toContain('await tools.bash({ command: "git status --short" })');
    expect(card.textContent).not.toContain('{"code":');
    // Output header stripped and console separated cleanly
    expect(card.textContent).not.toContain("Wall time 0.6 seconds");
    expect(card.textContent).toContain("M src/app.ts");
    expect(card.textContent).toContain("控制台");
    expect(card.textContent).toContain("done");
    expect(parse).toHaveBeenCalledWith(cm.output);
    fireEvent.click(card.querySelector<HTMLButtonElement>(".cm-out-sec .cm-copy-btn")!);
    expect(copy).toHaveBeenCalledWith("M src/app.ts");

    const fileLink = card.querySelector<HTMLButtonElement>(".cm-call-link");
    expect(fileLink).toBeTruthy();
    fireEvent.click(fileLink!);
    expect(openFile).toHaveBeenCalledWith("src/app.ts", 12);
  });

  it("keeps the script fold choice and reads the complete output only on request", async () => {
    const turn: Turn = {
      id: "t-1",
      agentId: "a-pi",
      index: 1,
      status: "completed",
      startedAt: 9_000,
      endedAt: 11_000,
      message: null,
    };
    const item = makeCodemodeItem({
      input: { code: `${"// check\n".repeat(8)}return 42;` },
      nestedCalls: [],
      diffs: [],
      output: "preview",
      outputTruncated: true,
    });
    const text = "complete\n[Image saved to /tmp/result.png (image/png)]";
    const readToolOutput = vi.fn(async () => ({
      itemId: item.id,
      offset: 0,
      text,
      totalBytes: text.length,
      hasMore: false,
    }));
    const { container, copy } = renderThread([turn], [item], { readToolOutput });
    const click = (selector: string) => fireEvent.click(container.querySelector<HTMLButtonElement>(selector)!);
    click(".cm-row");
    expect(container.querySelector(".cm-code-pre")?.textContent).not.toContain("return 42;");
    click(".cm-code-foot button");
    expect(container.querySelector(".cm-code-pre")?.textContent).toContain("return 42;");
    click(".cm-row");
    await waitFor(() => expect(container.querySelector(".cm-card")).toBeNull());
    click(".cm-row");
    expect(container.querySelector(".cm-code-pre")?.textContent).toContain("return 42;");
    expect(readToolOutput).not.toHaveBeenCalled();
    click(".cm-load-more button");
    await waitFor(() => expect(container.querySelector(".cm-artifacts-sec")?.textContent).toContain("result.png"));
    expect(readToolOutput).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".cm-load-more")).toBeNull();
    click(".cm-out-sec .cm-copy-btn");
    expect(copy).toHaveBeenCalledWith("complete");
  });

  it("shows live nested-call peek while running, surfaces active nested call in activityOf, and renders script errors cleanly", () => {
    const runningCm = makeCodemodeItem({
      status: "running",
      completedAt: null,
      output: "",
      diffs: [],
      nestedCalls: [
        { id: "cm-1/1", name: "read", toolKind: "read", summary: "README.md", status: "completed", durationMs: 4 },
        { id: "cm-1/2", name: "bash", toolKind: "execute", summary: "pnpm test", status: "running" },
      ],
    });
    expect(activityOf([runningCm])).toEqual({
      kind: "tool",
      title: "bash",
      toolKind: "execute",
      detail: "pnpm test",
    });

    const runningTurn: Turn = {
      id: "t-run",
      agentId: "a-pi",
      index: 1,
      status: "running",
      startedAt: 9_000,
      endedAt: null,
      message: null,
    };
    const { container } = renderThread(
      [runningTurn],
      [
        {
          id: "i-u-run",
          agentId: "a-pi",
          turnId: "t-run",
          order: 1,
          createdAt: 9_000,
          kind: "user_message",
          text: "Run",
          mentions: [],
        },
        { ...runningCm, turnId: "t-run" },
      ],
    );
    expect(container.querySelector(".cm-live-peek")?.textContent).toContain("pnpm test");
    expect(container.querySelector(".cm-count-pill.is-run")?.textContent).toContain("1 进行中");

    // Failed codemode separates Script error into an alert section.
    const failedTurn: Turn = {
      id: "t-fail",
      agentId: "a-pi",
      index: 1,
      status: "completed",
      startedAt: 9_000,
      endedAt: 10_000,
      message: null,
    };
    const failedCm = makeCodemodeItem({
      id: "i-cm-fail",
      turnId: "t-fail",
      status: "failed",
      diffs: [],
      output: "Script failed\nWall time 0.2 seconds\nOutput:\nScript error:\nTypeError: boom",
      nestedCalls: [
        {
          id: "cm-f/1",
          name: "bash",
          toolKind: "execute",
          summary: "false",
          status: "failed",
          error: "exit 1",
          durationMs: 18,
        },
      ],
    });
    const failedView = renderThread(
      [failedTurn],
      [
        {
          id: "i-u-fail",
          agentId: "a-pi",
          turnId: "t-fail",
          order: 1,
          createdAt: 9_000,
          kind: "user_message",
          text: "Fail",
          mentions: [],
        },
        failedCm,
      ],
    );
    fireEvent.click(failedView.container.querySelector<HTMLButtonElement>(".cm-row")!);
    expect(failedView.container.querySelector('.cm-error-sec[role="alert"]')?.textContent).toContain("TypeError: boom");
    expect(failedView.container.querySelector(".cm-call-err")?.textContent).toContain("exit 1");
  });
});
