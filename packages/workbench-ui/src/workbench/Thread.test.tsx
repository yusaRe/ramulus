import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import type { Agent, Item, Turn } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import DOMPurify from "dompurify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { appendParagraphText, lexMarkdownBlocks, Markdown, morphStreamingTree, renderMarkdown } from "../markdown.tsx";
import { WorkspaceFileLookupContext } from "../model/workspace-files.ts";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { preloadOnboarding, preloadSettings, Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { buildInlineDiffRows } from "./InlineDiff.tsx";
import { workbenchDest } from "./index.tsx";
import { JumpToLatest } from "./JumpToLatest.tsx";
import { formatCompactDuration } from "./labels.ts";
import { buildEntries, sameEntry, tailLines } from "./model/entries.ts";
import {
  type ThreadActions,
  type ThreadFootState,
  type ThreadMeta,
  ThreadView,
  updateThreadFootState,
} from "./Thread.tsx";
import { ThreadIcon } from "./ThreadIcons.tsx";
import { LIVE_IDLE_GRACE_MS, LIVE_MIN_DWELL_MS, settleDelay } from "./use-settled-activity.ts";
import { snapCodePointEnd, snapWordBoundary } from "./use-smooth-stream.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("native question history", () => {
  it("shows skipped prompts, partial answers and native withdrawals separately", () => {
    const ui = createUiStore(null);
    const base = {
      kind: "question" as const,
      agentId: "agent",
      turnId: "turn",
      order: 1,
      createdAt: 1,
      skipPolicy: "individual" as const,
      status: "cancelled" as const,
      answers: null,
      questions: ["Color?", "Title?"].map((prompt, index) => ({
        id: String(index),
        prompt,
        options: [],
        header: null,
        allowOther: true,
        multiSelect: false,
      })),
    };
    const items = [
      { ...base, id: "q1", requestId: "one", skipped: true as const },
      { ...base, id: "q2", requestId: "two", status: "answered" as const, answers: { "0": [], "1": ["Robin"] } },
      { ...base, id: "q3", requestId: "three" },
      {
        ...base,
        id: "q4",
        requestId: "four",
        mode: "message" as const,
        status: "answered" as const,
        answers: { "0": ["Blue"], "1": ["Orchid"] },
      },
      {
        ...base,
        id: "q5",
        requestId: "five",
        mode: "message" as const,
        status: "answered" as const,
        questions: base.questions.slice(0, 1),
        answers: { "0": ["Green"] },
      },
      {
        ...base,
        id: "q6",
        requestId: "six",
        status: "answered" as const,
        answers: {},
        questions: base.questions.slice(0, 1),
      },
    ];
    const actions = { agent: { id: "agent" } } as ThreadActions;
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={{ ui } as ShellApi}>
            <ThreadView
              actions={actions}
              meta={meta}
              freshIds={new Set()}
              entries={items.map((item) => ({ k: "question", id: item.id, item }))}
            />
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    const skipped = screen.getByRole("button", { name: "Skipped · 2 questions" });
    const singleReply = screen.getByRole("button", { name: "Answered" });
    const reply = screen.getByRole("button", { name: "Answered 2 questions" });
    expect(reply.querySelector(".q-answered-preview")).toBeNull();
    expect(skipped.querySelector(".q-answered-preview")).toBeNull();
    expect(screen.getByRole("button", { name: /1\/2 answered/ }).textContent).toContain("Robin");
    fireEvent.click(skipped);
    fireEvent.click(screen.getByRole("button", { name: /1\/2 answered/ }));
    fireEvent.click(reply);
    fireEvent.click(singleReply);
    expect(reply.getAttribute("aria-expanded")).toBe("true");
    expect(Array.from(container.querySelectorAll(".q-answered-a"), (el) => el.textContent)).toEqual([
      "Skipped",
      "Skipped",
      "Skipped",
      "Robin",
      "Blue",
      "Orchid",
      "Green",
    ]);
    expect(screen.getByText(/Question withdrawn/)).toBeTruthy();
    expect(screen.getByText("Done · Color?")).toBeTruthy();
  });
});

describe("streaming markdown and morphing", () => {
  it("passes parsed markdown through DOMPurify with the strict HTML profile", () => {
    const spy = vi.spyOn(DOMPurify, "sanitize");
    const html = renderMarkdown("Hello **world**");
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("<strong>world</strong>"), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "iframe", "audio", "video", "source", "picture"],
      FORBID_ATTR: ["style"],
      ALLOW_DATA_ATTR: false,
    });
    expect(html).toContain("world");
  });

  it("splits top-level blocks and preserves reference links", () => {
    const { blocks, links, linksKey } = lexMarkdownBlocks("# Title\n\nSee [spec][1].\n\n[1]: https://example.com");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.token.type).toBe("heading");
    expect(blocks[1]?.token.type).toBe("paragraph");
    expect(links["1"]?.href).toBe("https://example.com");
    expect(linksKey).toContain("https://example.com");
  });

  it("requests workspace paths only for Markdown with inline file candidates", () => {
    const request = vi.fn();
    const open = vi.fn();
    const i18n = createI18n("en");
    const view = (text: string) => (
      <I18nProvider i18n={i18n}>
        <WorkspaceFileLookupContext.Provider value={request}>
          <Markdown text={text} workspaceId="ws" onOpenFile={open} />
        </WorkspaceFileLookupContext.Provider>
      </I18nProvider>
    );
    const ui = render(view("Plain response."));
    expect(request).not.toHaveBeenCalled();
    ui.rerender(view("```ts\nlet path = 'index.ts';\n```"));
    expect(request).not.toHaveBeenCalled();
    ui.rerender(view("Version `4.2.0`, run `git status`, see `https://example.com`."));
    expect(request).not.toHaveBeenCalled();
    ui.rerender(view("Read `README.md`."));
    expect(request).toHaveBeenCalledOnce();
  });

  it("preserves completed block DOM nodes while a later block streams", () => {
    const { container, rerender } = render(<Markdown text={"First paragraph.\n\nSecond"} cls="prose-a" streaming />);
    const blocks1 = container.querySelectorAll(".md-block");
    expect(blocks1).toHaveLength(2);
    const firstBlockEl = blocks1[0];
    const firstParagraphEl = firstBlockEl?.querySelector("p");

    rerender(<Markdown text={"First paragraph.\n\nSecond paragraph keeps growing"} cls="prose-a" streaming />);
    const blocks2 = container.querySelectorAll(".md-block");
    expect(blocks2).toHaveLength(2);
    // Completed preceding block keeps the exact same DOM node identity (zero teardown).
    expect(blocks2[0]).toBe(firstBlockEl);
    expect(blocks2[0]?.querySelector("p")).toBe(firstParagraphEl);
  });

  it("shows the current stream immediately upon returning to a kept-alive tab", () => {
    const view = (hidden: boolean, text: string) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Markdown streaming text={text} />
      </TabVisibilityContext.Provider>
    );
    const { container, rerender } = render(view(false, "First paragraph.\n\nRunning"));
    const first = container.querySelector("p");
    rerender(view(true, "First paragraph.\n\nRunning"));
    const latest = "A long response received while hidden. ".repeat(120).trimEnd();
    rerender(view(false, `First paragraph.\n\n${latest}`));
    expect(container.querySelector("p")).toBe(first);
    expect(container.querySelector(".md")?.textContent).toContain(latest);
  });

  it("reuses settled tokens and matches a fresh lexer through partial syntax and upstream corrections", () => {
    const prefix = { source: "", blocks: [] };
    const intro = "# Status\n\nFirst **result**.\n\n";
    const settled = lexMarkdownBlocks(intro, prefix).blocks[0];
    expect(lexMarkdownBlocks(`${intro}Next`, prefix).blocks[0]).toBe(settled);
    for (const tail of [
      "Title\n---\n\n- step\n\n  more\n\nend",
      "```ts\nconst x = '[ref]';\n\n\n```\n\nnext",
      "A | B\n--- | ---\nx | y\n\nparagraph",
      "> quote\n>\n> [ref]\n\n[ref]: https://example.com",
      '[later]\n\nnext\n\n[later]: /ref "new title"',
      "<pre>\n\nunclosed HTML\n</pre>\n\ninline <a>\n\nlink</a>",
      "math\r\n\r\n$$\nx\n$$\n\n    indented\n\n    code",
    ]) {
      for (let i = 0; i <= tail.length; i++) {
        const source = intro + tail.slice(0, i);
        expect(lexMarkdownBlocks(source, prefix)).toEqual(lexMarkdownBlocks(source));
      }
    }
    for (const source of [`${intro.replace("First", "Other")}new`, "", "one\n\ntwo", "one"]) {
      expect(lexMarkdownBlocks(source, prefix)).toEqual(lexMarkdownBlocks(source));
    }
  });

  it("wraps appended trailing text in .stream-ink and reconciles retroactive inline formatting", () => {
    const host = document.createElement("div");
    host.innerHTML = "<p>Hello </p>";
    const pNode = host.firstElementChild;

    const step1 = document.createElement("template");
    step1.innerHTML = "<p>Hello world</p>";
    morphStreamingTree(host, step1.content, true);

    expect(host.firstElementChild).toBe(pNode);
    const inks = host.querySelectorAll(".stream-ink");
    expect(inks).toHaveLength(1);
    expect(inks[0]?.textContent).toBe("world");
    expect(host.textContent).toBe("Hello world");

    // Retroactive markdown formatting (e.g. closing `code`) replaces only the changed subtree cleanly
    // without flashing already-visible text from opacity 0.
    const step2 = document.createElement("template");
    step2.innerHTML = "<p>Hello <code>world</code>!</p>";
    morphStreamingTree(host, step2.content, true);
    expect(host.firstElementChild).toBe(pNode);
    expect(host.querySelector("code")?.textContent).toBe("world");
    expect(host.querySelector(".stream-ink-el, .stream-ink")).toBeNull();
    expect(host.textContent).toBe("Hello world!");

    // Brand-new trailing inline element receives .stream-ink-el and clears it on animationend;
    // upgrading that element to wrap the exact same text (e.g. file-ref anchor) never dips it back to 0.
    const step3 = document.createElement("template");
    step3.innerHTML = "<p>Hello <code>world</code>! <code>src/app.ts</code></p>";
    morphStreamingTree(host, step3.content, true);
    const trailingCode = host.querySelectorAll("code")[1];
    expect(trailingCode?.classList.contains("stream-ink-el")).toBe(true);
    trailingCode?.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(trailingCode?.classList.contains("stream-ink-el")).toBe(false);

    const step4 = document.createElement("template");
    step4.innerHTML = '<p>Hello <code>world</code>! <a class="md-file-ref"><code>src/app.ts</code></a></p>';
    morphStreamingTree(host, step4.content, true);
    const wrappedLink = host.querySelector("a.md-file-ref");
    expect(wrappedLink).toBeTruthy();
    expect(wrappedLink?.classList.contains("stream-ink-el")).toBe(false);
  });

  it("keeps morphing through paragraph breaks and stream settle without snapping in-flight .stream-ink spans", () => {
    vi.useFakeTimers();
    let rafNow = 1000;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockImplementation(() => rafNow);
    const drainRaf = () => {
      for (let i = 0; i < 40 && rafQueue.length > 0; i++) {
        act(() => {
          rafNow += 24;
          const cb = rafQueue.shift();
          cb?.(rafNow);
        });
      }
    };

    const { container, rerender } = render(<Markdown text="远端" cls="prose-a" streaming animateInitial />);
    // Fresh live arrival gently animates even its initial block.
    const firstBlock = container.querySelector(".md-block");
    expect(firstBlock?.classList.contains("md-block-enter")).toBe(true);

    rerender(<Markdown text="远端 `main` 与" cls="prose-a" streaming animateInitial />);
    drainRaf();
    expect(container.querySelector(".md-block")).toBe(firstBlock);
    const codeEl = container.querySelector("code");
    expect(codeEl?.textContent).toBe("main");
    expect(container.querySelectorAll(".stream-ink").length).toBeGreaterThan(0);

    // Finalizing the stream preserves the existing DOM nodes and .stream-ink spans while fading out,
    // then consolidates settled spans into clean plain text after the ink settle window.
    rerender(<Markdown text="远端 `main` 与本地同步完成。" cls="prose-a" streaming={false} animateInitial />);
    drainRaf();
    expect(container.querySelector(".md-block")).toBe(firstBlock);
    expect(container.querySelector("code")).toBe(codeEl);
    expect(container.querySelectorAll(".stream-ink").length).toBeGreaterThan(0);
    expect(container.textContent?.trim()).toBe("远端 main 与本地同步完成。");

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(container.querySelectorAll(".stream-ink")).toHaveLength(0);
    expect(container.querySelector("code")).toBe(codeEl);
    expect(container.textContent?.trim()).toBe("远端 main 与本地同步完成。");
  });

  it("appends literal prose without rebuilding the formatted prefix and falls back for markup", () => {
    // Use the browser's serialized markup. DOMPurify under happy-dom
    // strips the outer paragraph from a single-block fragment.
    const host = document.createElement("div");
    const before = "<p><strong>Results</strong> are</p>\n";
    const next = "<p><strong>Results</strong> are available</p>\n";
    host.innerHTML = before;
    const strong = host.querySelector("strong");
    const text = strong?.nextSibling;
    expect(appendParagraphText(host, before, next, true)).toBe(true);
    expect(host.querySelector("strong")).toBe(strong);
    expect(strong?.nextSibling).toBe(text);
    expect(host.querySelector(".stream-ink")?.textContent).toBe(" available");
    for (const suffix of [" &amp; ready", " <code>ready</code>", "</p>\n<p>Next"]) {
      expect(appendParagraphText(host, next, next.replace("</p>", `${suffix}</p>`), true)).toBe(false);
    }
    expect(appendParagraphText(host, next, before, true)).toBe(false);
    expect(host.textContent?.trim()).toBe("Results are available");
  });

  it("shares a fresh fade without delaying text, extending its lifetime or replacing selected text", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const selection = window.getSelection()!;
    let html = "<p><strong>Wiki</strong> </p>\n";
    host.innerHTML = html;
    const append = (delta: string) => {
      const next = html.replace("</p>", `${delta}</p>`);
      expect(appendParagraphText(host, html, next, true)).toBe(true);
      html = next;
    };
    try {
      append("文");
      const first = host.querySelector(".stream-ink")!;
      const node = first.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(node);
      selection.addRange(range);
      vi.advanceTimersByTime(25);
      append("档");
      expect(first.firstChild).toBe(node);
      expect(first.textContent).toBe("文档");
      expect(selection.toString()).toBe("文");
      vi.advanceTimersByTime(25);
      append("已");
      expect(host.querySelectorAll(".stream-ink")).toHaveLength(2);
      const second = host.querySelector(".stream-ink:last-child")!;
      fireEvent.animationEnd(second);
      append("更新");
      expect(second.textContent).toBe("已");
      expect(host.textContent?.trim()).toBe("Wiki 文档已更新");
      expect(selection.toString()).toBe("文");
    } finally {
      selection.removeAllRanges();
      host.remove();
    }
  });

  it("does not stack ink fades inside an arriving inline element", () => {
    const host = document.createElement("div");
    const step = document.createElement("template");
    host.innerHTML = "<p>Check </p>";
    step.innerHTML = "<p>Check <strong>first</strong></p>";
    morphStreamingTree(host, step.content, true);
    const strong = host.querySelector("strong");
    expect(strong?.classList.contains("stream-ink-el")).toBe(true);
    step.innerHTML = "<p>Check <strong>first result</strong></p>";
    morphStreamingTree(host, step.content, true);
    expect(strong?.textContent).toBe("first result");
    expect(strong?.querySelector(".stream-ink")).toBeNull();
    strong?.dispatchEvent(new Event("animationend"));
    step.innerHTML = "<p>Check <strong>first result again</strong></p>";
    morphStreamingTree(host, step.content, true);
    expect(strong?.querySelector(".stream-ink")?.textContent).toBe(" again");
  });

  it("only checks selection when compacting ink and preserves selected text during appends", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const selection = window.getSelection();
    if (!selection) throw new Error("Expected document selection");
    const selectionRead = vi.spyOn(window, "getSelection");
    const step = document.createElement("template");
    try {
      host.innerHTML = "<p>First</p>";
      step.innerHTML = "<p>First line</p>";
      morphStreamingTree(host, step.content, true);
      expect(selectionRead).not.toHaveBeenCalled();
      const ink = host.querySelector<HTMLElement>(".stream-ink");
      if (!ink) throw new Error("Expected appended ink");
      ink.dataset.settled = "1";
      const range = document.createRange();
      range.selectNodeContents(ink);
      selection.addRange(range);
      step.innerHTML = "<p>First line continues</p>";
      morphStreamingTree(host, step.content, true);
      expect(host.contains(ink)).toBe(true);
      expect(selection.toString()).toBe(" line");
      expect(host.textContent).toBe("First line continues");
      // A selection may outlive several complete windows of ink spans.
      for (let i = 0; i < 110; i++) {
        step.innerHTML = `<p>First line continues${"字".repeat(i + 1)}</p>`;
        morphStreamingTree(host, step.content, true);
      }
      expect(host.contains(ink)).toBe(true);
      expect(selection.toString()).toBe(" line");
      expect(host.querySelectorAll(".stream-ink").length).toBeLessThan(60);
    } finally {
      selection.removeAllRanges();
      host.remove();
    }
  });

  it("never slices UTF-16 surrogate pairs in half", () => {
    const s = "a🚀b";
    // "a" is index 0; "🚀" occupies UTF-16 indices 1 and 2.
    expect(snapCodePointEnd(s, 2)).toBe(3);
    expect(snapCodePointEnd(s, 1)).toBe(1);
    expect(snapCodePointEnd(s, 4)).toBe(4);
  });

  it("reveals buffered emoji and combining marks as one grapheme", () => {
    for (const cluster of ["👩🏽‍💻", "🇸🇬", "e\u0301", "✈️", "👨‍👩‍👧‍👦"]) {
      const text = `看${cluster}完成`;
      for (let n = 1; n <= cluster.length; n++) {
        expect(snapWordBoundary(text, n + 1)).toBe(cluster.length + 1);
      }
    }
  });

  it("latches md-block-enter on newly streamed rich blocks across consecutive deltas without mid-flight abort", () => {
    let rafNow = 1000;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockImplementation(() => rafNow);
    const drainRaf = () => {
      for (let i = 0; i < 40 && rafQueue.length > 0; i++) {
        act(() => {
          rafNow += 24;
          const cb = rafQueue.shift();
          cb?.(rafNow);
        });
      }
    };

    const i18n = createI18n("zh-CN");
    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <Markdown text={"Intro"} cls="prose-a" streaming />
      </I18nProvider>,
    );
    expect(container.querySelectorAll(".md-block")).toHaveLength(1);
    // Block already present on mount renders steadily without entrance flash.
    expect(container.querySelector(".md-block")?.classList.contains("md-block-enter")).toBe(false);

    // A new code fence streams in as block #2 -> gets md-block-enter.
    rerender(
      <I18nProvider i18n={i18n}>
        <Markdown text={"Intro\n\n```ts\nconst a = 1"} cls="prose-a" streaming />
      </I18nProvider>,
    );
    drainRaf();
    const blocks2 = container.querySelectorAll(".md-block");
    expect(blocks2).toHaveLength(2);
    const codeWrap = blocks2[1];
    expect(codeWrap?.classList.contains("md-block-enter")).toBe(true);

    // Next streaming delta arrives later -> wrapper keeps md-block-enter stably (no animation snap/abort).
    rerender(
      <I18nProvider i18n={i18n}>
        <Markdown text={"Intro\n\n```ts\nconst a = 1;\nconst b = 2;"} cls="prose-a" streaming />
      </I18nProvider>,
    );
    drainRaf();
    const blocks3 = container.querySelectorAll(".md-block");
    expect(blocks3[1]).toBe(codeWrap);
    expect(blocks3[1]?.classList.contains("md-block-enter")).toBe(true);
  });
});

describe("entries helpers and Collapsible", () => {
  it("keeps tail rows keyed by their source offsets across appends, blank lines and replacements", () => {
    for (const text of [
      "\na\nb",
      "\na\nb\nc\n\n",
      "\na\nb\nc\n\nd   ",
      "x",
      "x\ny\nz\nw",
      "\n",
      "a\n\n\nb",
      "🎉\nrepeat\nrepeat",
    ]) {
      const raw = text.trimEnd();
      let offset = 0;
      const expected = raw
        ? raw
            .split("\n")
            .map((line) => {
              const row = { offset, text: line };
              offset += line.length + 1;
              return row;
            })
            .slice(-3)
        : [];
      expect(tailLines(text, 3)).toEqual(expected);
    }
  });

  it("updates prose foot metadata incrementally across stream, prepend and delete changes", () => {
    const empty: ThreadFootState = {
      entries: [],
      footTurns: new Set(),
      footTurnCounts: new Map(),
      proseCount: 0,
    };
    const turn = {
      id: "t-foot",
      agentId: "a-foot",
      index: 1,
      status: "completed" as const,
      startedAt: 1,
      endedAt: 2,
      message: null,
    };
    const firstItem: Item = {
      id: "i-foot",
      agentId: "a-foot",
      turnId: turn.id,
      order: 1,
      createdAt: 1,
      kind: "agent_message",
      text: "first",
      streaming: false,
    };
    const firstEntries = buildEntries([turn], [firstItem]);
    const first = updateThreadFootState(firstEntries, empty);
    expect(first.proseCount).toBe(1);
    expect(first.footTurns.has(turn.id)).toBe(true);

    const streamedEntries = buildEntries([turn], [{ ...firstItem, text: "streamed" }]);
    const streamed = updateThreadFootState(streamedEntries, first);
    expect(streamed.proseCount).toBe(1);
    expect(streamed.footTurns.has(turn.id)).toBe(true);

    const optimisticSend = {
      commandId: "cmd-live-foot",
      agentId: "a-foot",
      text: "live",
      mentions: [],
      startedAt: 1,
    };
    const liveState = updateThreadFootState(buildEntries([], [], { optimisticSend }), empty);
    const changedLive = updateThreadFootState(
      buildEntries([], [], { optimisticSend: { ...optimisticSend, text: "live update" } }),
      liveState,
    );
    expect(changedLive.proseCount).toBe(0);
    expect(changedLive.footTurns).toBe(liveState.footTurns);
    expect(changedLive.footTurnCounts).toBe(liveState.footTurnCounts);

    const prependedTurn = {
      id: "t-foot-prepended",
      agentId: "a-foot",
      index: 0,
      status: "completed" as const,
      startedAt: 0,
      endedAt: 1,
      message: null,
    };
    const prependedItem: Item = {
      ...firstItem,
      id: "i-foot-prepended",
      turnId: prependedTurn.id,
      createdAt: 0,
      text: "prepended",
    };
    const prepended = updateThreadFootState(
      buildEntries([prependedTurn, turn], [prependedItem, { ...firstItem, text: "streamed" }]),
      streamed,
    );
    expect(prepended.proseCount).toBe(2);
    expect(prepended.footTurns.has(prependedTurn.id)).toBe(true);
    expect(prepended.footTurnCounts.get(turn.id)).toBe(1);

    // A single snapshot can change more than the last answer. Retiring
    // two footers together must leave neither branch action on the user row.
    const bothRunning = updateThreadFootState(
      prepended.entries.map((e) => (e.k === "prose" ? { ...e, foot: null } : e)),
      prepended,
    );
    expect(bothRunning.footTurns.size).toBe(0);
    expect(bothRunning.footTurnCounts.size).toBe(0);
    expect(bothRunning.proseCount).toBe(2);

    const cleared = updateThreadFootState([], prepended);
    expect(cleared.proseCount).toBe(0);
    expect(cleared.footTurns.size).toBe(0);
  });

  it("compares unchanged entries as equal across delta updates", () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a",
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const u: Item = {
      id: "i1",
      agentId: "a",
      turnId: "t1",
      order: 0,
      createdAt: 1000,
      kind: "user_message",
      text: "hi",
      mentions: [],
    };
    const p1: Item = {
      id: "i2",
      agentId: "a",
      turnId: "t1",
      order: 1,
      createdAt: 2000,
      kind: "agent_message",
      text: "he",
      streaming: true,
    };
    const p2: Item = { ...p1, text: "hello" };
    const e1 = buildEntries([turn], [u, p1]);
    const e2 = buildEntries([turn], [u, p2]);
    const [e1a, e1b, e1c] = e1;
    const [e2a, e2b, e2c] = e2;
    expect(e1a && e2a && sameEntry(e1a, e2a)).toBe(true);
    expect(e1b && e2b && sameEntry(e1b, e2b)).toBe(false);
    expect(e1c && e2c && sameEntry(e1c, e2c)).toBe(true);
  });

  it("starts the tool disclosure immediately and reverses in place without stale cleanup", () => {
    vi.useFakeTimers();
    const view = (open: boolean) => (
      <Collapsible open={open} startingStyle>
        <span>image gallery</span>
      </Collapsible>
    );
    const { rerender } = render(view(true));
    const gallery = screen.getByText("image gallery");
    const track = gallery.closest(".collapsible")!;
    expect(track.getAttribute("data-settled")).toBe("true");
    rerender(view(false));
    expect(track.hasAttribute("inert")).toBe(true);
    act(() => vi.advanceTimersByTime(100));
    rerender(view(true));
    expect(track.getAttribute("data-open")).toBe("true");
    expect(track.hasAttribute("inert")).toBe(false);
    act(() => vi.advanceTimersByTime(250));
    expect(screen.getByText("image gallery")).toBe(gallery);
    expect(track.hasAttribute("data-settled")).toBe(false);
    act(() => vi.advanceTimersByTime(100));
    expect(track.getAttribute("data-settled")).toBe("true");
    rerender(view(false));
    const end = () =>
      Object.assign(new Event("transitionend", { bubbles: true }), { propertyName: "grid-template-rows" });
    fireEvent(gallery, end());
    expect(gallery.isConnected).toBe(true);
    fireEvent(track, end());
    expect(gallery.isConnected).toBe(false);
    rerender(view(true));
    expect(screen.getByText("image gallery").closest(".collapsible")?.getAttribute("data-open")).toBe("true");
  });

  it("mounts Collapsible synchronously on open and unmounts after collapse", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Collapsible open={false}>
        <span>secret detail</span>
      </Collapsible>,
    );
    expect(screen.queryByText("secret detail")).toBeNull();

    rerender(
      <Collapsible open>
        <span>secret detail</span>
      </Collapsible>,
    );
    expect(screen.getByText("secret detail")).toBeTruthy();

    rerender(
      <Collapsible open={false}>
        <span>secret detail</span>
      </Collapsible>,
    );
    const wrap = screen.getByText("secret detail").closest(".collapsible");
    expect(wrap?.getAttribute("data-open")).toBe("false");
    expect(wrap?.getAttribute("aria-hidden")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.queryByText("secret detail")).toBeNull();
  });
});

describe("Conversation stream surface", () => {
  it("does not resubmit the same read marker when the Host rolls it back", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snap = await client.snapshot();
    vi.spyOn(client, "snapshot").mockResolvedValue({
      ...snap,
      agents: snap.agents.map((agent) => (agent.id === "a-wiki" ? { ...agent, unread: true } : agent)),
    });
    const command = client.command.bind(client);
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    vi.spyOn(client, "command").mockImplementation(async (type, ...args) => {
      if (type !== "agent.markRead") return command(type, ...args);
      if (++attempts > 1) return command(type, ...args);
      await pending;
      return {
        commandId: args[1] ?? "read",
        status: "rejected",
        result: null,
        error: { code: "forbidden", message: "denied" },
        at: 1,
      };
    });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      await waitFor(() => expect(attempts).toBe(1));
      await act(async () => release());
      expect(attempts).toBe(1);
      expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("separates only running terminal parts and flattens them when the command stops", () => {
    const { container, rerender } = render(<ThreadIcon kind="execute" live />);
    const frame = container.querySelector(".ti-execute.is-live > .ti-frame > svg");
    expect(frame?.querySelector("rect")).toBeTruthy();
    expect(container.querySelector(".ti-execute > span.ti-prompt > svg > path")).toBeTruthy();
    expect(container.querySelector(".ti-execute > span.ti-cursor > svg > path")).toBeTruthy();
    rerender(<ThreadIcon kind="execute" live />);
    expect(container.querySelector(".ti-frame > svg")).toBe(frame);
    for (const props of [{}, { live: true, failed: true }, { live: true, done: true }]) {
      rerender(<ThreadIcon kind="execute" {...props} />);
      expect(container.querySelector(".is-live")).toBeNull();
      expect(container.querySelectorAll("svg")).toHaveLength(1);
      expect(container.querySelectorAll("svg > path")).toHaveLength(2);
    }
  });

  it("switches between attachments from separate user messages in conversation order", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const conversation = client.conversation.bind(client);
    vi.spyOn(client, "conversation").mockImplementation(async (agentId, options) => {
      const result = await conversation(agentId, options);
      if (agentId !== "a-wiki") return result;
      const userMessages = result.items.filter((item) => item.kind === "user_message");
      const firstImage = userMessages[0]?.attachments?.[0];
      const nextMessage = userMessages[1];
      if (!firstImage || !nextMessage) return result;
      nextMessage.attachments = [{ ...firstImage, name: "next-message.svg" }];
      return result;
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      fireEvent.click(await screen.findByRole("button", { name: "next-message.svg" }));

      const dialog = screen.getByRole("dialog", { name: "next-message.svg" });
      expect(dialog.querySelector(".img-lb-count")?.textContent).toBe("2 / 2");
      fireEvent.keyDown(dialog, { key: "ArrowLeft" });
      expect(dialog.getAttribute("aria-label")).toBe("workbench-layout-preview.svg");
      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      expect(dialog.getAttribute("aria-label")).toBe("next-message.svg");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("omits the redundant top status bar, places jump-to-latest outside scroll, and animates disclosures", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const row = await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });
    await act(async () => {
      fireEvent.click(row);
    });

    await waitFor(() => expect(document.querySelector(".conv")).toBeTruthy());

    // Redundant `.athead-zone` / `.athead` bar is completely removed.
    expect(document.querySelector(".athead-zone")).toBeNull();
    expect(document.querySelector(".athead")).toBeNull();

    // Floating jump dock sits outside `.scroll` inside `.scroll-stage` so it never perturbs scrollHeight.
    const stage = document.querySelector(".jump.is-att")?.closest(".scroll-stage");
    const scroll = stage?.querySelector(".scroll");
    const jumpDock = stage?.querySelector(".jump-dock");
    expect(stage).toBeTruthy();
    expect(scroll).toBeTruthy();
    expect(jumpDock).toBeTruthy();
    expect(scroll?.contains(jumpDock ?? null)).toBe(false);
    // The wiki turn is still open, but it needs an answer before execution can resume.
    expect(jumpDock?.closest(".conv")?.getAttribute("data-executing")).toBe("false");
    expect(jumpDock?.querySelector(".jump.is-live")).toBeNull();
    expect(jumpDock?.querySelector(".jump.is-att .jump-caption")?.textContent).toBe("待审批 · 前往处理");

    // Waiting uses the same icon slot, with a static glyph and elapsed timer.
    const liveRow = document.querySelector(".live");
    expect(liveRow?.querySelector(".live-mark .ti-waiting:not(.is-live)")).toBeTruthy();
    expect(liveRow?.querySelector(".el")).toBeTruthy();

    // Settled turn's plan is archived inside the collapsed ProcessGroup (showing its digest),
    // and expanding the process group reveals flat step rows + archived Plan in 1 click (+ 2nd click InlineDiff).
    const foldBtn = document.querySelector<HTMLButtonElement>(".turn-group > .work-head");
    expect(foldBtn).toBeTruthy();
    expect(foldBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(foldBtn?.textContent).toContain("已工作");
    expect(foldBtn?.textContent).toContain("计划 2/3");
    expect(document.querySelector(".plan-progress-fill")).toBeNull();
    await act(async () => {
      if (foldBtn) fireEvent.click(foldBtn);
    });
    expect(foldBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".turn-group .proc-body")).toBeTruthy();
    expect(document.querySelector(".turn-group .proc-body .plan-progress-fill")).toBeTruthy();
    expect(document.querySelector(".cluster-line")).toBeNull();

    // Clicking an edited file inside the flat process list directly opens InlineDiff (max 2 clicks total).
    const diffBtn = document.querySelector<HTMLButtonElement>(".proc-body .tool-diff");
    expect(diffBtn).toBeTruthy();
    await act(async () => {
      if (diffBtn) fireEvent.click(diffBtn);
    });
    expect(document.querySelector(".inline-diff")).toBeTruthy();
    expect(document.querySelector(".idiff-row.is-add")).toBeTruthy();

    // Bespoke animated `.ti` icons render across the conversation stream.
    expect(document.querySelectorAll(".ti").length).toBeGreaterThan(3);

    // Copy buttons remain on message footers, not on activity/tool/diff rows.
    expect(document.querySelector(".tool-wrap .copy-btn")).toBeNull();
    expect(document.querySelector(".m.tight .copy-btn")).toBeNull();
    const copyBtn = document.querySelector<HTMLButtonElement>(".msg-acts .copy-btn");
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      if (copyBtn) fireEvent.click(copyBtn);
    });
    expect(copyBtn?.getAttribute("data-copied")).toBe("true");

    const executingRow = document.querySelector('[data-flip-key="a-scroll"] [role="treeitem"]');
    if (!executingRow) throw new Error("Expected the running virtual list task");
    fireEvent.click(executingRow);
    await waitFor(() => {
      const pill = document.querySelector('.conv[data-executing="true"] .jump.is-live');
      expect(pill?.querySelector(".jump-caption")?.textContent).toBe("正在回复 · 回到底部");
    });

    store.stop();
    client.dispose();
  });

  it("keeps the jump action short when new messages arrive during a reply", () => {
    render(
      <I18nProvider i18n={createI18n("en")}>
        <JumpToLatest visible executing unseen={2} onJump={vi.fn()} />
      </I18nProvider>,
    );
    const jump = screen.getByRole("button", { name: "2 new messages · Replying · jump to latest" });
    expect(jump.textContent).toBe("2 new messages · Jump to latest");
    expect(jump.querySelector(".jump.is-live .jump-pulse")).toBeTruthy();
  });

  it("keeps a detached Chat reader in place when the compact editor expands and follows on send", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0, streamIntervalMs: 2 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    // Happy DOM does not deliver the browser's initial post-layout size notification.
    const observers = new Map<ResizeObserver, ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          this.observe = (target) => {
            if (target.matches(".composer")) observers.set(this, callback);
          };
        }
        override disconnect() {
          observers.delete(this);
        }
      },
    );
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByRole("treeitem", { name: /复核主题预设对比度，Codex/ }));
      await waitFor(() => expect(store.getState().conversations["a-theme"]?.status).toBe("ready"));
      const editor = await screen.findByRole("textbox", { name: "消息输入" });
      const thread = editor.closest<HTMLElement>(".conv")!;
      const scroll = thread.querySelector<HTMLElement>(".scroll")!;
      const jump = thread.querySelector<HTMLButtonElement>(".jump-target")!;
      const composer = editor.closest<HTMLElement>(".composer")!;
      Object.defineProperty(composer, "clientWidth", { value: 360 });
      act(() => {
        for (const [observer, callback] of observers) callback([], observer);
      });
      expect(composer.dataset.compact).toBe("auto");
      Object.defineProperties(scroll, { clientHeight: { value: 400 }, scrollHeight: { value: 1200 } });
      scroll.scrollTop = 800;
      fireEvent.wheel(scroll, { deltaY: -355 });
      scroll.scrollTop = 445;
      fireEvent.scroll(scroll);
      expect(scroll.dataset.pin).toBe("reading");
      expect(jump.disabled).toBe(false);
      expect(jump.textContent).toBe("回到底部");
      act(() => editor.focus());
      await waitFor(() => expect(composer.dataset.expanded).toBe("true"));
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Follow up" }));
      expect(scroll.dataset.pin).toBe("reading");
      expect(scroll.scrollTop).toBe(445);
      expect(fireEvent.pointerDown(jump)).toBe(false);
      expect(document.activeElement).toBe(editor);
      // A different client adds a turn. Its streaming reply counts once and leaves our draft in place.
      await act(async () => {
        await client.command("agent.send", { agentId: "a-theme", text: "Remote turn", mentions: [], mode: "queue" });
      });
      await waitFor(() => expect(jump.textContent).toContain("1 条新消息"));
      await waitFor(() => expect(store.getState().conversations["a-theme"]?.turns.at(-1)?.status).toBe("completed"));
      expect(jump.textContent).toBe("1 条新消息 · 回到底部");
      expect(scroll.scrollTop).toBe(445);
      expect(scroll.dataset.pin).toBe("reading");
      fireEvent.click(within(thread).getByRole("button", { name: "发送" }));
      await waitFor(() => expect(scroll.dataset.pin).toBe("latest"));
      expect(jump.disabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      store.stop();
      client.dispose();
    }
  });

  it("shows optimistic user bubble and 0s live timer immediately on Send before Host responds", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const command = client.command.bind(client);
    let admit!: () => void;
    const pending = new Promise<void>((resolve) => {
      admit = resolve;
    });
    vi.spyOn(client, "command").mockImplementation(async (type, ...args) => {
      if (type === "agent.send") await pending;
      return command(type, ...args);
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    fireEvent.click(await screen.findByRole("treeitem", { name: /Wiki 架构对比 · 携上下文分支，Codex/ }));

    const input = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "Optimistic ping" }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    // Hold the Host response until the pending state has actually been inspected.
    await waitFor(() => {
      expect(document.querySelector('.m.user[data-optimistic="true"]')).toBeTruthy();
      expect(document.querySelector('.live[data-optimistic="true"] .live-mark .ti-sending')).toBeTruthy();
      expect(document.querySelector('.live[data-optimistic="true"] .el')?.textContent).toBe("0s");
    });

    clock.mockRestore();
    admit();
    // Once Host responds, the real turn reconciles cleanly with no duplicate bubble.
    await waitFor(() => expect(document.querySelector('.m.user[data-optimistic="true"]')).toBeNull());
    expect(screen.getAllByText("Optimistic ping")).toHaveLength(1);

    store.stop();
    client.dispose();
  });

  it("formats compact durations and builds inline diff hunks cleanly", () => {
    expect(formatCompactDuration(0)).toBe("0s");
    expect(formatCompactDuration(59)).toBe("59s");
    expect(formatCompactDuration(65)).toBe("1m 05s");
    expect(formatCompactDuration(929)).toBe("15m 29s");
    expect(formatCompactDuration(3720)).toBe("1h 02m");

    const { rows, truncated } = buildInlineDiffRows({
      path: "src/demo.ts",
      oldText: "a\nb\nc\n",
      newText: "a\nB\nc\nd\n",
    });
    expect(truncated).toBe(false);
    expect(rows.some((r) => r.kind === "del" && r.text === "b")).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text === "B")).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text === "d")).toBe(true);
  });

  it("omits failure-count stats from fold, cluster, tool-group and live summaries while keeping individual ToolRow status", () => {
    const agent: Agent = {
      id: "a-fail-stats",
      workspaceId: "w-1",
      title: "Test Agent",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      state: "running",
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
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    const turns: Turn[] = [
      { id: "t1", agentId: agent.id, index: 1, status: "completed", startedAt: 1000, endedAt: 9000, message: null },
      { id: "t2", agentId: agent.id, index: 2, status: "running", startedAt: 10_000, endedAt: null, message: null },
    ];
    const items: Item[] = [
      {
        id: "t1-think",
        agentId: agent.id,
        turnId: "t1",
        order: 1,
        createdAt: 1100,
        kind: "reasoning",
        text: "Check lint",
        streaming: false,
      },
      {
        id: "t1-tool-fail",
        agentId: agent.id,
        turnId: "t1",
        order: 2,
        createdAt: 2000,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "rg missing-token",
        input: { command: "rg missing-token" },
        output: "",
        status: "failed",
        exitCode: 1,
        locations: [],
        diffs: [],
      },
      {
        id: "t1-tool-edit",
        agentId: agent.id,
        turnId: "t1",
        order: 3,
        createdAt: 3000,
        kind: "tool_call",
        callId: "c2",
        toolKind: "edit",
        title: "src/app.ts",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [{ path: "src/app.ts", oldText: "a\n", newText: "a\nb\n" }],
      },
      {
        id: "t1-ans",
        agentId: agent.id,
        turnId: "t1",
        order: 4,
        createdAt: 8000,
        kind: "agent_message",
        text: "All done.",
        streaming: false,
      },
      {
        id: "t2-tool-fail",
        agentId: agent.id,
        turnId: "t2",
        order: 1,
        createdAt: 11_000,
        kind: "tool_call",
        callId: "c3",
        toolKind: "execute",
        title: "pnpm test",
        input: { command: "pnpm test" },
        output: "1 failed",
        status: "failed",
        exitCode: 1,
        locations: [],
        diffs: [],
      },
      {
        id: "t2-tool-run",
        agentId: agent.id,
        turnId: "t2",
        order: 2,
        createdAt: 12_000,
        kind: "tool_call",
        callId: "c4",
        toolKind: "execute",
        title: "pnpm typecheck",
        input: { command: "pnpm typecheck" },
        output: "",
        status: "running",
        exitCode: null,
        locations: [],
        diffs: [],
      },
    ];

    const entries = buildEntries(turns, items);
    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={entries} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // No failure count pills or summary-level `.has-bad` highlights anywhere in the stream.
    expect(container.querySelector(".work-bad-pill")).toBeNull();
    expect(container.querySelector(".has-bad")).toBeNull();
    expect(container.textContent).not.toContain("项失败");

    // Running process group header has no failure badge or failed icon.
    const liveProcHead = container.querySelector<HTMLButtonElement>('.turn-group[data-live="true"] > .work-head');
    expect(liveProcHead).toBeTruthy();
    expect(liveProcHead?.querySelector(".work-bad-pill")).toBeNull();
    expect(liveProcHead?.querySelector(".ti.is-failed")).toBeNull();

    // Settled process group keeps its diff badge and neutral done icon.
    const foldHead = container.querySelector<HTMLButtonElement>('.turn-group:not([data-active="true"]) > .work-head');
    expect(foldHead).toBeTruthy();
    expect(foldHead?.querySelector(".work-diff .p")?.textContent).toBe("+1");
    expect(foldHead?.querySelector(".ti.is-failed")).toBeNull();

    // Live strip keeps its step counter without failure count pills.
    const liveRow = container.querySelector(".live");
    expect(liveRow?.textContent).toContain("2 步");
    expect(liveRow?.querySelector(".work-bad-pill")).toBeNull();

    // Expanding settled ProcessGroup directly surfaces the individual failed ToolRow status in 1 click.
    if (foldHead) fireEvent.click(foldHead);
    expect(container.querySelector(".cluster-line")).toBeNull();

    const failedToolBtn = container.querySelector<HTMLButtonElement>('.proc-body .tool[data-status="failed"]');
    expect(failedToolBtn).toBeTruthy();
    expect(failedToolBtn?.querySelector(".tm.bad")?.textContent).toBe("exit 1");
    expect(failedToolBtn?.querySelector(".ti.is-failed")).toBeTruthy();
    expect(container.querySelector(".proc-body .copy-btn")).toBeNull();

    store.stop();
    client.dispose();
  });

  it("keeps the live icon slot stable without a halo across thinking and tool phases", () => {
    const agent: Agent = {
      id: "a-live-phase",
      workspaceId: "w-1",
      title: "Live Phase Test",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      state: "running",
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
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const turn: Turn = {
      id: "t-live",
      agentId: agent.id,
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const reasoningItem: Extract<Item, { kind: "reasoning" }> = {
      id: "r1",
      agentId: agent.id,
      turnId: "t-live",
      order: 1,
      createdAt: 1100,
      kind: "reasoning",
      text: "Analyzing stream layout",
      streaming: true,
    };
    const thinkItems: Item[] = [reasoningItem];
    const toolItems: Item[] = [
      {
        ...reasoningItem,
        streaming: false,
      },
      {
        id: "tc1",
        agentId: agent.id,
        turnId: "t-live",
        order: 2,
        createdAt: 1200,
        kind: "tool_call",
        callId: "call-1",
        toolKind: "read",
        title: "src/workbench/Thread.tsx",
        input: null,
        output: "",
        status: "running",
        exitCode: null,
        locations: [],
        diffs: [],
      },
    ];

    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Wrapper({ items, currentTurn = turn }: { items: Item[]; currentTurn?: Turn }) {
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
      return (
        <ShellContext.Provider value={api}>
          <HostProvider store={store}>
            <ThreadView
              entries={buildEntries([currentTurn], items)}
              actions={actions}
              meta={meta}
              freshIds={new Set()}
            />
          </HostProvider>
        </ShellContext.Provider>
      );
    }

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper items={thinkItems} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const activity = container.querySelector(".live-activity");
    const iconSlot = container.querySelector(".live-mark");
    expect(iconSlot).toBeTruthy();
    expect(container.querySelector(".live-halo")).toBeNull();
    expect(container.querySelector(".live-cadence")).toBeNull();
    expect(container.querySelector(".live-mark .ti-think")).toBeTruthy();
    expect(container.querySelectorAll(".live .ti-think > .ti-layer > svg")).toHaveLength(3);

    vi.useFakeTimers();
    const renderItems = (items: Item[], currentTurn = turn) =>
      rerender(
        <I18nProvider i18n={i18n}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Wrapper items={items} currentTurn={currentTurn} />
            </OverlayProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );
    try {
      const reasoningRow = container.querySelector('[data-find-entry="r1"]');
      expect(reasoningRow).toBeTruthy();
      renderItems(toolItems);
      // The group opens as soon as the running tool joins the reasoning step.
      const toolRow = container.querySelector('.proc-body .tool-wrap[data-find-entry="tc1"]');
      expect(toolRow).toBeTruthy();
      // The settled phase holds briefly instead of flipping on every raw activity change.
      expect(container.querySelector(".live-mark .ti-think")).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(LIVE_MIN_DWELL_MS);
      });

      expect(container.querySelector(".live-halo")).toBeNull();
      expect(container.querySelector(".live-activity")).toBe(activity);
      expect(container.querySelector(".live-mark")).toBe(iconSlot);
      expect(container.querySelector(".live-mark .ti-read")).toBeTruthy();
      expect(toolRow?.querySelectorAll(".ti-read.is-live > .ti-layer > svg")).toHaveLength(4);
      expect(toolRow?.querySelectorAll(".shine")).toHaveLength(1);
      // Duplicate tool title in `.live-detail` is suppressed because tc1 is already shown in the timeline above.
      expect(container.querySelector(".live .live-detail")).toBeNull();

      // A short idle gap between steps keeps the last concrete step mounted without flickering.
      const orbit = container.querySelector(".work-head .ti-cluster.is-live > .ti-orbit");
      const readIcon = iconSlot?.querySelector(".ti-read");
      expect(orbit).toBeTruthy();
      const idleItems = toolItems.map((it) => (it.kind === "tool_call" ? { ...it, status: "completed" as const } : it));
      renderItems(idleItems);
      expect(container.querySelector(".work-head .ti-orbit")).toBe(orbit);
      expect(iconSlot?.querySelector(".ti-read")).toBe(readIcon);
      expect(activity?.querySelector(".live-detail")).toBeNull();
      expect(container.querySelector('.proc-body .tool-wrap[data-find-entry="tc1"]')).toBe(toolRow);
      expect(toolRow?.querySelectorAll(".ti-read > svg")).toHaveLength(1);
      expect(toolRow?.querySelector(".ti-read.is-live")).toBeNull();
      expect(toolRow?.querySelector(".shine")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(LIVE_IDLE_GRACE_MS - 1);
      });
      expect(container.querySelector(".live-mark .ti-read")).toBeTruthy();
      expect(activity?.querySelector(".live-detail")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      const spark = iconSlot?.querySelector(".ti-think.is-live > .ti-spark");
      expect(spark).toBeTruthy();
      expect(container.querySelector(".live .ti-chrono-rotor")).toBeNull();
      const label = container.querySelector(".live .shine");
      expect(label?.textContent).toBe("正在思考");
      expect(label?.querySelector('[aria-hidden="true"]')?.getAttribute("data-label")).toBe(label?.textContent);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(iconSlot?.querySelector(".ti-spark")).toBe(spark);
      expect(container.querySelector(".live .shine")).toBe(label);
      const reply: Extract<Item, { kind: "agent_message" }> = {
        id: "reply",
        agentId: agent.id,
        turnId: turn.id,
        order: 4,
        createdAt: 1400,
        kind: "agent_message",
        text: "Ready to review.",
        streaming: true,
      };
      const header = container.querySelector<HTMLButtonElement>(".turn-group > .work-head");
      if (!header) throw new Error("Expected process group header");
      expect(header.getAttribute("aria-expanded")).toBe("true");
      const runningTool = toolItems.find((it) => it.kind === "tool_call");
      if (!runningTool) throw new Error("Expected running tool");
      const secondCall = {
        ...runningTool,
        id: "tc2",
        callId: "call-2",
        order: 3,
        createdAt: Date.now(),
        output: "indexing",
      };
      renderItems([...idleItems, secondCall]);
      expect(container.querySelector(".work-head .ti-orbit")).toBe(orbit);
      // The just-finished call stays beside the newly running one.
      expect(container.querySelector('.proc-body .tool-wrap[data-find-entry="tc1"]')).toBeTruthy();
      expect(container.querySelector('.proc-body .tool-wrap[data-find-entry="tc2"]')).toBeTruthy();
      expect(container.querySelector(".tool-tail")).toBeNull();
      act(() => vi.advanceTimersByTime(LIVE_MIN_DWELL_MS + 50));
      expect(container.querySelector(".tool-tail")?.textContent).toBe("indexing");
      const longLine = `${"x".repeat(1023)}🚀${"y".repeat(65536)}`;
      renderItems([...idleItems, { ...secondCall, output: `\x1b[32m${longLine}\x1b[0m` }]);
      expect(container.querySelector(".tool-tail")?.textContent).toBe(`${"x".repeat(1023)}🚀…`);
      renderItems([...idleItems, { ...secondCall, status: "completed" }]);
      const closingTail = container.querySelector(".tail-collapse")!;
      expect(closingTail.getAttribute("aria-hidden")).toBe("true");
      expect(closingTail.getAttribute("data-open")).toBe("false");
      fireEvent(
        closingTail,
        Object.assign(new Event("transitionend", { bubbles: true }), { propertyName: "grid-template-rows" }),
      );
      expect(container.querySelector(".tool-tail")).toBeNull();
      renderItems([...idleItems, secondCall]);
      // Later calls must not evict earlier images or hide finished steps behind the running command.
      const photos = ["before.png", "during.png", "after.png"].map((file, n) => ({
        ...runningTool,
        id: file,
        callId: file,
        title: file,
        order: 4 + n,
        status: "completed" as const,
        locations: [{ path: file, line: null }],
      }));
      renderItems([...idleItems, secondCall, ...photos]);
      const timeline = container.querySelector(".proc-body")!;
      const galleries = timeline.querySelectorAll(".tool-artifacts .img-gallery");
      expect(galleries).toHaveLength(photos.length);
      const finished = [...idleItems, { ...secondCall, status: "completed" as const }, ...photos];
      renderItems(finished);
      expect(timeline.querySelector('[data-find-entry="tc1"]')).toBe(toolRow);
      expect(container.querySelector(".proc-body .img-gallery")).toBe(galleries[0]);
      // A progress message ends this segment even while the turn continues.
      const progress = { ...reply, order: 7 };
      renderItems([...finished, progress]);
      expect(container.querySelector('[data-msg-entry-id="reply"]')).toBeTruthy();
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(header.querySelector(".work-digest")).toBeTruthy();
      expect(header.querySelector(".ti.is-live")).toBeNull();
      expect(timeline.closest(".proc-closing")).toBeTruthy();
      act(() => vi.advanceTimersByTime(350));
      expect(container.querySelector(".proc-body")).toBeNull();
      fireEvent.click(header);
      expect(container.querySelectorAll(".proc-body .img-gallery")).toHaveLength(photos.length);
      renderItems([...finished, { ...progress, streaming: false }]);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      renderItems([...idleItems, secondCall]);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      act(() => vi.advanceTimersByTime(350));
      expect(container.querySelector(".proc-body")).toBeNull();
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector('.proc-body .tool-wrap[data-find-entry="tc1"]')).toBeTruthy();
      expect(container.querySelector('.proc-body .tool-wrap[data-find-entry="tc2"]')).toBeTruthy();
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      renderItems([...idleItems, { ...secondCall, status: "completed" }]);
      renderItems([...idleItems, secondCall]);
      expect(header.getAttribute("aria-expanded")).toBe("false");

      renderItems([...idleItems, reply]);
      const replyStatus = screen.getByRole("status", { name: "正在回复" });
      expect(replyStatus.querySelector(".live-mark")).toBe(iconSlot);
      expect(replyStatus.querySelector(".live-digest, .el, .shine")).toBeNull();

      const finalItems = [...idleItems, { ...reply, streaming: false }];
      renderItems(finalItems);
      const workingStatus = screen.getByRole("status", { name: "正在思考" });
      expect(workingStatus).toBe(replyStatus);
      expect(workingStatus.querySelector(".live-mark")).toBe(iconSlot);
      expect(workingStatus.querySelector(".live-halo")).toBeNull();
      expect(workingStatus.querySelector(".live-mark .ti-think.is-live")).toBeTruthy();
      expect(workingStatus.querySelector(".live-digest")?.textContent).toContain("1 步");
      expect(workingStatus.querySelector(".el")?.textContent).toBeTruthy();
      const response = container.querySelector('[data-msg-entry-id="reply"]');
      expect(response).toBeTruthy();

      renderItems(finalItems, { ...turn, status: "completed", endedAt: 2000 });
      expect(container.querySelector(".live")).toBeNull();
      expect(container.querySelector(".ti-chrono-rotor")).toBeNull();
      expect(container.querySelector(".ti-work.is-done .ti-check")).toBeTruthy();
      expect(container.querySelector('[data-msg-entry-id="reply"]')).toBe(response);
      fireEvent.click(screen.getByRole("button", { name: translate(i18n, "msg.copyAnswer") }));
      expect(actions.copy).toHaveBeenCalledWith(reply.text);
    } finally {
      vi.useRealTimers();
    }

    store.stop();
    client.dispose();
  });

  it("settles work phases with a short dwell and displays reply and attention states immediately", () => {
    const thinking = { kind: "thinking", preview: "a" } as const;
    const replying = { kind: "replying" } as const;
    const working = { kind: "working" } as const;
    const read = { kind: "tool", title: "a.ts", toolKind: "read", detail: null } as const;
    const approval = { kind: "approval", title: "rm -rf build" } as const;

    expect(settleDelay(thinking, read, 200)).toBe(LIVE_MIN_DWELL_MS - 200);
    expect(settleDelay(thinking, read, LIVE_MIN_DWELL_MS + 50)).toBe(0);
    expect(settleDelay(thinking, working, LIVE_MIN_DWELL_MS + 50)).toBe(LIVE_IDLE_GRACE_MS);
    expect(settleDelay(read, replying, 0)).toBe(0);
    expect(settleDelay(replying, working, 0)).toBe(0);
    expect(settleDelay(replying, read, 0)).toBe(0);
    expect(settleDelay(working, approval, 0)).toBe(0);
    expect(settleDelay(approval, replying, 0)).toBe(0);
    expect(settleDelay({ kind: "sending" }, working, 0)).toBe(0);
    expect(settleDelay({ kind: "thinking", preview: "a" }, { kind: "thinking", preview: "ab" }, 0)).toBe(0);
  });

  it("keeps live thinking peek aligned on the 7px timeline spine without duplicate rails", () => {
    const stylesDir = resolve(import.meta.dirname, "../styles");
    const threadCss = readFileSync(resolve(stylesDir, "thread.css"), "utf8");
    const richCss = readFileSync(resolve(stylesDir, "rich.css"), "utf8");

    const thinkPeekBlock = richCss.match(/\.think-peek\s*\{[^}]+\}/)?.[0] ?? "";
    expect(thinkPeekBlock).toMatch(/margin:\s*2px 0 6px 7px;/);
    expect(thinkPeekBlock).toMatch(/padding:\s*2px 0 2px 15px;/);
    expect(thinkPeekBlock).toMatch(/border-left:\s*1px solid\b/);
    expect(thinkPeekBlock).not.toContain("-webkit-box");

    const procBodyBlock = threadCss.match(/\.proc-body\s*\{[^}]+\}/)?.[0] ?? "";
    // The 4px header gap now collapses with the body. Its rail stays at 7px.
    expect(procBodyBlock).toMatch(/margin:\s*6px 0 6px 7px;/);
    expect(procBodyBlock).toMatch(/padding-left:\s*15px;/);

    const collapsibleBlock = threadCss.match(/\.collapsible\s*\{[^}]+\}/)?.[0] ?? "";
    expect(collapsibleBlock).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);

    expect(threadCss).toMatch(
      /\.activity-stack\s*>\s*\.m\.tight:not\(:last-child\)\s*:is\(\.act-body,\s*\.think-peek\)\s*\{\s*border-left-color:\s*transparent;\s*\}/,
    );

    // The 24px live status slot centers on the same 7.5px spine axis (-4.5 + 24/2 = 7.5).
    const mark = threadCss.match(/\.live-mark\s*\{[^}]+\}/)?.[0] ?? "";
    const width = Number(mark.match(/width:\s*([\d.]+)px;/)?.[1]);
    const marginLeft = Number(mark.match(/margin-left:\s*(-?[\d.]+)px;/)?.[1]);
    expect(marginLeft + width / 2).toBe(7.5);
    expect(mark).not.toContain("background");
  });

  it("renders live thinking peek lines inside .think-peek-lines and swaps cleanly to .act-body when expanded", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    await store.start();
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");
    const snap = await client.snapshot();
    const agent = snap.agents[0] as Agent;
    const now = Date.now();
    const turn: Turn = {
      id: "t-think-peek",
      agentId: agent.id,
      index: 1,
      status: "running",
      startedAt: now - 5_000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "u1",
        agentId: agent.id,
        turnId: turn.id,
        order: 0,
        createdAt: now - 5_000,
        kind: "user_message",
        text: "go",
        mentions: [],
      },
      {
        id: "r1",
        agentId: agent.id,
        turnId: turn.id,
        order: 1,
        createdAt: now - 4_000,
        kind: "reasoning",
        text: "First reasoning line\nSecond reasoning line with long details",
        streaming: true,
      },
    ];
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries([turn], items)} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const peekLines = container.querySelectorAll(".think-peek > .think-peek-lines > .ell");
    expect(peekLines).toHaveLength(2);
    expect(peekLines[0]?.textContent).toBe("First reasoning line");
    expect(peekLines[1]?.textContent).toBe("Second reasoning line with long details");

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-find-entry="r1"] > button.act-line');
    if (!toggleBtn) throw new Error("Expected thinking toggle button");
    fireEvent.click(toggleBtn);
    expect(container.querySelector('[data-find-entry="r1"] .act-collapse')?.getAttribute("data-open")).toBe("true");
    await waitFor(() => {
      expect(container.querySelector('[data-find-entry="r1"] .act-body .think-text')).toBeTruthy();
      expect(container.querySelector('[data-find-entry="r1"] .peek-collapse')?.getAttribute("data-open")).toBe("false");
    });

    store.stop();
    client.dispose();
  });

  it("hides .tool-tail when expanding a running tool_call and restores it on collapse", async () => {
    const readPath = vi.fn(() => "docs/cli.md");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    await store.start();
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");
    const snap = await client.snapshot();
    const agent = snap.agents[0] as Agent;
    const now = Date.now();
    const turn: Turn = {
      id: "t-tool-tail",
      agentId: agent.id,
      index: 1,
      status: "running",
      startedAt: now - 5_000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "u-tail",
        agentId: agent.id,
        turnId: turn.id,
        order: 0,
        createdAt: now - 5_000,
        kind: "user_message",
        text: "Run CLI help",
        mentions: [],
      },
      {
        id: "tc-tail",
        agentId: agent.id,
        turnId: turn.id,
        order: 1,
        createdAt: now - 4_000,
        kind: "tool_call",
        callId: "call-tail-1",
        toolKind: "execute",
        title: "/bin/zsh -lc 'ramulus agent --help && ramulus agent stop --help'",
        input: { command: "ramulus agent --help && ramulus agent stop --help" },
        output:
          "ramulus agent — header line\nSubcommands:\n  list\n  stop\nramulus agent stop <agentId> [--cascade]\nRequired Agent Capabilities: agent.control",
        status: "running",
        exitCode: null,
        locations: [
          {
            get path() {
              return readPath();
            },
            line: 12,
          },
        ],
        diffs: [],
      },
    ];
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries([turn], items)} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const row = container.querySelector<HTMLElement>('.tool-wrap[data-find-entry="tc-tail"]')!;
    expect(row).toBeTruthy();
    expect(readPath).not.toHaveBeenCalled();
    expect(row.querySelector(".tail-collapse")?.getAttribute("data-open")).toBe("true");
    expect(row.querySelector(".tool-detail")).toBeNull();

    const toggleBtn = row.querySelector<HTMLButtonElement>("button.tool")!;
    fireEvent.click(toggleBtn);
    expect(row.querySelector(".tool-out-collapse")?.getAttribute("data-open")).toBe("true");
    expect(row.querySelector(".tail-collapse")?.getAttribute("data-open")).toBe("false");
    await waitFor(() => {
      expect(row.querySelector(".tail-collapse")).toBeNull();
      expect(row.querySelector(".tool-detail .out")?.textContent).toContain("ramulus agent — header line");
    });
    expect(row.querySelector(".tool-detail .tool-in")?.textContent).toContain("ramulus agent --help");
    const location = row.querySelector<HTMLButtonElement>(".tool-locs button")!;
    expect(location.textContent).toContain("docs/cli.md:12");
    fireEvent.click(location);
    expect(actions.openFile).toHaveBeenCalledWith("docs/cli.md", 12);

    fireEvent.click(toggleBtn);
    expect(row.querySelector(".tail-collapse")?.getAttribute("data-open")).toBe("true");
    expect(row.querySelector(".tool-out-collapse")?.getAttribute("data-open")).toBe("false");
    await waitFor(() => {
      expect(row.querySelector(".tail-collapse")?.getAttribute("data-open")).toBe("true");
      expect(row.querySelector(".tool-detail")).toBeNull();
    });

    store.stop();
    client.dispose();
  });

  it("hides manual stop notes and pills while keeping host-restart, native-confirmed, and failed turn notices", async () => {
    const i18n = createI18n("en");
    const ui = createUiStore(null);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    await store.start();
    const snap = await client.snapshot();
    const now = Date.now();
    const agent: Agent = {
      ...(snap.agents[0] as Agent),
      id: "agent-stop-ui",
      title: "Stop UI",
      state: "interrupted",
      attention: null,
    };
    const turns: Turn[] = [
      {
        id: "t-manual-no-prose",
        agentId: agent.id,
        index: 1,
        status: "interrupted",
        interruptionKind: "user_stop",
        startedAt: now - 18_000,
        endedAt: now - 17_000,
        message: "Stopped",
      },
      {
        id: "t-manual-prose",
        agentId: agent.id,
        index: 2,
        status: "interrupted",
        interruptionKind: "user_stop",
        startedAt: now - 16_000,
        endedAt: now - 15_000,
        message: null,
      },
      {
        id: "t-host-restart",
        agentId: agent.id,
        index: 3,
        status: "interrupted",
        interruptionKind: "host_restart",
        startedAt: now - 14_000,
        endedAt: now - 13_000,
        message: "Host restarted; turn cancelled cleanly",
      },
      {
        id: "t-failed",
        agentId: agent.id,
        index: 4,
        status: "failed",
        startedAt: now - 12_000,
        endedAt: now - 11_000,
        message: "Rate limit exceeded",
      },
    ];
    const items: Item[] = [
      {
        id: "u1",
        agentId: agent.id,
        turnId: "t-manual-no-prose",
        order: 0,
        createdAt: now - 18_000,
        kind: "user_message",
        text: "First task",
        mentions: [],
      },
      {
        id: "n-stop",
        agentId: agent.id,
        turnId: "t-manual-no-prose",
        order: 1,
        createdAt: now - 17_500,
        kind: "note",
        text: "Stop requested",
      },
      {
        id: "u2",
        agentId: agent.id,
        turnId: "t-manual-prose",
        order: 0,
        createdAt: now - 16_000,
        kind: "user_message",
        text: "Second task",
        mentions: [],
      },
      {
        id: "p2",
        agentId: agent.id,
        turnId: "t-manual-prose",
        order: 1,
        createdAt: now - 15_500,
        kind: "agent_message",
        text: "Partial answer before stop",
        streaming: false,
      },
      {
        id: "u3",
        agentId: agent.id,
        turnId: "t-host-restart",
        order: 0,
        createdAt: now - 14_000,
        kind: "user_message",
        text: "Third task",
        mentions: [],
      },
      {
        id: "n-keep",
        agentId: agent.id,
        turnId: "t-host-restart",
        order: 1,
        createdAt: now - 13_500,
        kind: "note",
        text: "Context compacted",
      },
      {
        id: "u4",
        agentId: agent.id,
        turnId: "t-failed",
        order: 0,
        createdAt: now - 12_000,
        kind: "user_message",
        text: "Fourth task",
        mentions: [],
      },
    ];
    const actions: ThreadActions = {
      agent,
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
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const text = container.textContent ?? "";
    expect(text).not.toContain("Stop requested");
    expect(text).not.toContain("This turn was stopped");
    expect(text).toContain("Partial answer before stop");
    expect(text).toContain("Context compacted");
    expect(text).toContain("This turn was cleanly interrupted when the Host restarted");
    expect(text).toContain("Rate limit exceeded");
    expect(container.querySelectorAll(".turn-status")).toHaveLength(0);
    expect(container.querySelectorAll(".turn-end-pill")).toHaveLength(2);

    store.stop();
    client.dispose();
  });

  it("renders contextual error recovery actions, collapsible Disclosure technical details, and live retry strips without duplicate failure pills", () => {
    const i18n = createI18n("en");
    const ui = createUiStore();
    const client = createFixtureClient();
    const store = createHostStore(client);
    const now = Date.now();
    const agent: Agent = {
      id: "a-errors-ui",
      workspaceId: "ws-1",
      title: "Error UX test",
      executor: "codex",
      model: "gpt-5",
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "running",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: null,
      createdAt: now - 30_000,
      updatedAt: now,
    };
    const turns: Turn[] = [
      {
        id: "t-billing",
        agentId: agent.id,
        index: 1,
        status: "failed",
        startedAt: now - 25_000,
        endedAt: now - 24_000,
        message: "Out of credits",
      },
      {
        id: "t-ctx",
        agentId: agent.id,
        index: 2,
        status: "failed",
        startedAt: now - 20_000,
        endedAt: now - 19_000,
        message: "Context too long",
      },
      {
        id: "t-rl",
        agentId: agent.id,
        index: 3,
        status: "failed",
        startedAt: now - 15_000,
        endedAt: now - 14_000,
        message: "Rate limit hit",
      },
      {
        id: "t-model",
        agentId: agent.id,
        index: 4,
        status: "failed",
        startedAt: now - 12_000,
        endedAt: now - 11_000,
        message: "Model unavailable",
      },
      {
        id: "t-lib",
        agentId: agent.id,
        index: 5,
        status: "failed",
        startedAt: now - 9_000,
        endedAt: now - 8_000,
        message: "Invalid MCP JSON",
      },
      {
        id: "t-safety",
        agentId: agent.id,
        index: 6,
        status: "failed",
        startedAt: now - 6_000,
        endedAt: now - 5_000,
        message: "Blocked by safety filter",
      },
      {
        id: "t-live",
        agentId: agent.id,
        index: 7,
        status: "running",
        startedAt: now - 3_000,
        endedAt: null,
        message: null,
        retryNotice: { message: "Upstream 529 overloaded", attempt: 2, maxAttempts: 4, at: now - 500 },
      },
    ];
    const items: Item[] = [
      {
        id: "e-bill",
        agentId: agent.id,
        turnId: "t-billing",
        order: 1,
        createdAt: now - 24_000,
        kind: "error",
        code: "billing_required",
        message: "Insufficient credits",
        detail: "HTTP 402 raw payload",
        nativeCode: "apiKeySpendLimitExceeded",
        retryable: false,
        recoveryAction: "billing",
      },
      {
        id: "e-ctx",
        agentId: agent.id,
        turnId: "t-ctx",
        order: 1,
        createdAt: now - 19_000,
        kind: "error",
        code: "context_overflow",
        message: "Prompt exceeds 200k tokens",
        retryable: false,
        recoveryAction: "compact",
      },
      {
        id: "e-rl",
        agentId: agent.id,
        turnId: "t-rl",
        order: 1,
        createdAt: now - 1_000,
        kind: "error",
        code: "rate_limited",
        message: "Too many requests",
        retryAfterSec: 45,
        retryable: true,
      },
      {
        id: "e-model",
        agentId: agent.id,
        turnId: "t-model",
        order: 1,
        createdAt: now - 11_000,
        kind: "error",
        code: "model_unavailable",
        message: "Model gpt-99 not found",
        retryable: false,
        recoveryAction: "switch_model",
      },
      {
        id: "e-lib",
        agentId: agent.id,
        turnId: "t-lib",
        order: 1,
        createdAt: now - 8_000,
        kind: "error",
        code: "library_configuration",
        message: "Invalid MCP server config",
        retryable: false,
        recoveryAction: "open_library",
      },
      {
        id: "e-safe",
        agentId: agent.id,
        turnId: "t-safety",
        order: 1,
        createdAt: now - 5_000,
        kind: "error",
        code: "content_filtered",
        message: "Blocked by safety filter",
        retryable: false,
      },
    ];
    const compactContext = vi.fn();
    const openModelPicker = vi.fn();
    const openLibrary = vi.fn();
    const copy = vi.fn();
    const restoreInput = vi.fn();
    const actions: ThreadActions = {
      agent,
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: true,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput,
      resendTurn: vi.fn(),
      openAccountsSettings: vi.fn(),
      openModelPicker,
      openLibrary,
      compactContext,
      resetNativeSession: vi.fn(),
      billingUrl: "https://example.com/billing",
      copy,
      onLink: vi.fn(),
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: "t-safety",
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Zero duplicate turn-end-pill rows because every failed turn has an error card!
    expect(container.querySelectorAll(".turn-end-pill")).toHaveLength(0);
    expect(container.querySelectorAll(".card.fail")).toHaveLength(6);

    // Every error card stays uncluttered (at most 2 primary/secondary buttons, never noisy "View output" when 0 tool calls ran).
    for (const card of Array.from(container.querySelectorAll<HTMLElement>(".card.fail"))) {
      const visibleBarButtons = card.querySelectorAll(".err-recovery-bar > button.btn");
      expect(visibleBarButtons.length).toBeLessThanOrEqual(2);
      expect(within(card).queryByRole("button", { name: "View output" })).toBeNull();
    }

    // Contextual action buttons trigger real callbacks.
    fireEvent.click(screen.getByRole("button", { name: "Compact context" }));
    expect(compactContext).toHaveBeenCalledOnce();
    const modelCard = container.querySelector<HTMLElement>('.card.fail[data-error-code="model_unavailable"]')!;
    fireEvent.click(within(modelCard).getByRole("button", { name: "Switch model" }));
    expect(openModelPicker).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open Library" }));
    expect(openLibrary).toHaveBeenCalledOnce();
    // Restore original message is available even for non-retryable content_filtered turns!
    fireEvent.click(screen.getByRole("button", { name: "Restore original message" }));
    expect(restoreInput).toHaveBeenCalledWith("t-safety");

    // Rate-limit card uses calm attention styling, countdown, and clean overflow menu (no tool record item when 0 tools ran).
    const rlCard = container.querySelector<HTMLElement>('.card.fail[data-error-code="rate_limited"]')!;
    expect(rlCard.classList.contains("is-attention")).toBe(true);
    expect(rlCard.textContent).toMatch(/Retry in \d+s/);
    fireEvent.click(within(rlCard).getByRole("button", { name: "More recovery options" }));
    const rlMenu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(rlMenu).toBeTruthy();
    expect(rlMenu?.textContent).not.toContain("View turn tool records");
    fireEvent.keyDown(document, { key: "Escape" });

    // Technical details uses Ramulus Disclosure (.rm-disc) and copies nativeCode + detail.
    const disc = container.querySelector(".card.fail details.rm-disc");
    expect(disc).toBeTruthy();
    expect(container.textContent).toContain("apiKeySpendLimitExceeded");
    expect(container.textContent).toContain("HTTP 402 raw payload");
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(copy).toHaveBeenCalledWith(expect.stringContaining("[apiKeySpendLimitExceeded]"));

    // Live retrying strip renders attempt count and upstream reason.
    const live = container.querySelector('.live[data-kind="retrying"]');
    expect(live).toBeTruthy();
    expect(live?.querySelector(".live-mark .ti-waiting.is-live")).toBeTruthy();
    expect(live?.querySelector(".live-halo")).toBeNull();
    expect(live?.textContent).toContain("Retrying (2/4)");
    expect(live?.textContent).toContain("Upstream 529 overloaded");

    store.stop();
    client.dispose();
  });

  it("shows turn tool record inside the error overflow menu only when the failed turn actually executed tool calls, and renders recovered state for rate-limited turns", () => {
    const i18n = createI18n("en");
    const ui = createUiStore();
    const client = createFixtureClient();
    const store = createHostStore(client);
    const now = Date.now();
    const agent: Agent = {
      id: "a-errors-tools",
      workspaceId: "ws-1",
      title: "Error tool record test",
      executor: "codex",
      model: "gpt-5",
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "failed",
      attention: "failure",
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: null,
      createdAt: now - 20_000,
      updatedAt: now,
    };
    const turns: Turn[] = [
      {
        id: "t-with-tools",
        agentId: agent.id,
        index: 1,
        status: "failed",
        startedAt: now - 15_000,
        endedAt: now - 10_000,
        message: "Internal failure",
      },
      {
        id: "t-rl-recovered",
        agentId: agent.id,
        index: 2,
        status: "failed",
        startedAt: now - 5_000,
        endedAt: now - 4_000,
        message: "HTTP 429",
      },
    ];
    const items: Item[] = [
      {
        id: "tc-1",
        agentId: agent.id,
        turnId: "t-with-tools",
        order: 1,
        createdAt: now - 14_000,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "Run tests",
        input: null,
        output: "ok",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "err-with-tools",
        agentId: agent.id,
        turnId: "t-with-tools",
        order: 2,
        createdAt: now - 10_000,
        kind: "error",
        code: "internal",
        message: "Unexpected crash",
        retryable: true,
      },
      {
        id: "err-rl-rec",
        agentId: agent.id,
        turnId: "t-rl-recovered",
        order: 1,
        createdAt: now - 4_000,
        kind: "error",
        code: "rate_limited",
        message: "Too many requests",
        retryable: true,
      },
    ];
    const inspectTurn = vi.fn();
    const resendTurn = vi.fn();
    const actions: ThreadActions = {
      agent,
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: false,
      inspectTurn,
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      resendTurn,
      copy: vi.fn(),
      onLink: vi.fn(),
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      recoveredAuthTurns: new Set(["t-rl-recovered"]),
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Rate-limited turn marked recovered renders the calm Account Switched card.
    const recoveredCard = container.querySelector<HTMLElement>(".card.recovered");
    expect(recoveredCard).toBeTruthy();
    expect(recoveredCard?.textContent).toContain("Account Switched");
    fireEvent.click(within(recoveredCard!).getByRole("button", { name: "Resend Message" }));
    expect(resendTurn).toHaveBeenCalledWith("t-rl-recovered");

    // Failed turn with tool calls exposes "View turn tool records" cleanly inside `⋯` overflow menu.
    const toolFailCard = container.querySelector<HTMLElement>('.card.fail[data-error-code="internal"]')!;
    fireEvent.click(within(toolFailCard).getByRole("button", { name: "More recovery options" }));
    const menuItem = screen.getByRole("menuitem", { name: "View turn tool records" });
    fireEvent.click(menuItem);
    expect(inspectTurn).toHaveBeenCalledWith("t-with-tools", true);

    store.stop();
    client.dispose();
  });

  it("renders collapsed compact DiffRow counts accurately and hydrates detailOmitted DiffRow & ToolRow on demand with retry", async () => {
    const i18n = createI18n("en");
    const ui = createUiStore();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const now = Date.now();
    const agent: Agent = {
      id: "a-compact-detail",
      workspaceId: "ws-1",
      title: "Compact detail hydration test",
      executor: "codex",
      model: "gpt-5",
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      archivedAt: null,
      pinned: false,
      nativeRef: null,
      createdAt: now - 10_000,
      updatedAt: now,
    };
    const turns: Turn[] = [
      { id: "t-cmp", agentId: agent.id, index: 1, status: "completed", startedAt: 1, endedAt: 2, message: null },
    ];
    const compactDiffItem: Item = {
      id: "i-cmp-diff",
      agentId: agent.id,
      turnId: "t-cmp",
      order: 1,
      createdAt: 1,
      completedAt: 2,
      kind: "tool_call",
      callId: "call-cmp-diff",
      toolKind: "edit",
      title: "Edit src/compact.ts",
      status: "completed",
      input: { path: "src/compact.ts" },
      output: "",
      exitCode: 0,
      locations: [],
      diffs: [
        {
          path: "src/compact.ts",
          changeKind: "edit",
          oldText: null,
          newText: "",
          addedLines: 7,
          removedLines: 3,
        },
      ],
      detailOmitted: true,
    };
    const compactToolItem: Item = {
      id: "i-cmp-exec",
      agentId: agent.id,
      turnId: "t-cmp",
      order: 2,
      createdAt: 2,
      completedAt: 3,
      kind: "tool_call",
      callId: "call-cmp-exec",
      toolKind: "execute",
      title: "pnpm test",
      status: "completed",
      input: { command: "pnpm test" },
      output: "",
      exitCode: 0,
      locations: [],
      diffs: [],
      detailOmitted: true,
    };

    let diffAttempts = 0;
    let finishRetry!: () => void;
    const loadItemDetail = vi.fn(async (itemId: string, _signal?: AbortSignal) => {
      if (itemId === "i-cmp-diff" && diffAttempts === 0) {
        diffAttempts++;
        throw new Error("temporary network blip");
      }
      if (itemId === "i-cmp-diff") {
        diffAttempts++;
        await new Promise<void>((resolve) => {
          finishRetry = resolve;
        });
      }
    });

    const actions: ThreadActions = {
      agent,
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: false,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      resendTurn: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
      loadItemDetail,
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Harness({ items }: { items: Item[] }) {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const thread = (diff: Item, hidden = false) => (
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <TabVisibilityContext.Provider value={hidden}>
              <Harness items={[diff, compactToolItem]} />
            </TabVisibilityContext.Provider>
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>
    );
    const view = render(thread(compactDiffItem));

    // Expand any collapsed Level-1/Level-2 activity disclosures (`.act-line`) to reveal the tool rows.
    for (let pass = 0; pass < 3; pass++) {
      const collapsed = view.container.querySelectorAll<HTMLButtonElement>('button.act-line[aria-expanded="false"]');
      if (collapsed.length === 0) break;
      for (const btn of collapsed) fireEvent.click(btn);
    }

    // Collapsed DiffRow shows exact +7 / −3 stats and "Edit" verb (NOT "Write").
    const diffBtn = view.container.querySelector<HTMLButtonElement>("button.tool.tool-diff")!;
    expect(diffBtn).toBeTruthy();
    expect(diffBtn.textContent).toContain("Edit");
    expect(diffBtn.textContent).toContain("+7");
    expect(diffBtn.textContent).toContain("−3");
    expect(loadItemDetail).not.toHaveBeenCalled();

    // Expanding triggers loadItemDetail, surfaces Retry on error, and renders InlineDiff once hydrated.
    fireEvent.click(diffBtn);
    await waitFor(() => expect(loadItemDetail).toHaveBeenCalledWith("i-cmp-diff", expect.any(AbortSignal)));
    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(diffAttempts).toBe(2));
    const loading = screen.getByRole("button", { name: i18n.t("thread.loadingOutput") });
    expect(loading.getAttribute("aria-busy")).toBe("true");
    expect(loading.querySelector(".spin")).toBeTruthy();
    expect(loading.textContent).not.toContain(i18n.t("thread.loadingOutput"));
    finishRetry();
    await waitFor(() => expect(screen.queryByRole("button", { name: i18n.t("thread.loadingOutput") })).toBeNull());

    const hydratedDiffItem: Item = {
      ...compactDiffItem,
      detailOmitted: undefined,
      diffs: [
        {
          path: "src/compact.ts",
          changeKind: "edit",
          oldText: null,
          newText: "",
          patch: "@@ -1 +1 @@\n-const before = 1;\n+const after = 2;",
          addedLines: 7,
          removedLines: 3,
        },
      ],
    };
    view.rerender(thread(hydratedDiffItem));
    await waitFor(() => expect(view.container.textContent).toContain("const after = 2;"));

    // Compact execute ToolRow with empty preview output is still expandable and triggers loadItemDetail.
    const execBtn = screen.getByRole("button", { name: /pnpm test/ });
    expect(execBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(execBtn);
    await waitFor(() => expect(loadItemDetail).toHaveBeenCalledWith("i-cmp-exec", expect.any(AbortSignal)));
    const beforeClose = loadItemDetail.mock.calls.at(-1)?.[1];
    expect(beforeClose?.aborted).toBe(false);
    fireEvent.click(execBtn);
    expect(beforeClose?.aborted).toBe(true);
    fireEvent.click(execBtn);
    const reopened = loadItemDetail.mock.calls.at(-1)?.[1];
    expect(reopened?.aborted).toBe(false);
    const beforeHiding = loadItemDetail.mock.calls.length;
    view.rerender(thread(hydratedDiffItem, true));
    expect(reopened?.aborted).toBe(true);
    expect(loadItemDetail).toHaveBeenCalledTimes(beforeHiding);
    view.rerender(thread(hydratedDiffItem));
    expect(loadItemDetail).toHaveBeenCalledTimes(beforeHiding + 1);
    const resumed = loadItemDetail.mock.calls.at(-1)?.[1];
    expect(resumed?.aborted).toBe(false);
    view.unmount();
    expect(resumed?.aborted).toBe(true);

    store.stop();
    client.dispose();
  });

  it("preserves categorized tool summaries and diff stats alongside reasoning on both running and settled turns", () => {
    const agent: Agent = {
      id: "a-reasoning-summary",
      workspaceId: "w-1",
      title: "Reasoning Summary Regression",
      executor: "agy",
      model: null,
      effort: null,
      permissionMode: "auto",
      state: "running",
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
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const i18n = createI18n("en");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    const turns: Turn[] = [
      {
        id: "t-done",
        agentId: agent.id,
        index: 1,
        status: "completed",
        startedAt: 1000,
        endedAt: 15_000,
        message: null,
      },
      {
        id: "t-run",
        agentId: agent.id,
        index: 2,
        status: "running",
        startedAt: 20_000,
        endedAt: null,
        message: null,
      },
    ];
    const items: Item[] = [
      {
        id: "u1",
        agentId: agent.id,
        turnId: "t-done",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Fix layout",
        mentions: [],
      },
      {
        id: "r1",
        agentId: agent.id,
        turnId: "t-done",
        order: 1,
        createdAt: 1500,
        kind: "reasoning",
        text: "Inspecting Shell.tsx",
        streaming: false,
      },
      {
        id: "tc-read",
        agentId: agent.id,
        turnId: "t-done",
        order: 2,
        createdAt: 2000,
        kind: "tool_call",
        callId: "c-read",
        toolKind: "read",
        title: "Read Shell.tsx",
        input: null,
        output: "ok",
        status: "completed",
        exitCode: null,
        locations: [],
        diffs: [],
      },
      {
        id: "tc-edit",
        agentId: agent.id,
        turnId: "t-done",
        order: 3,
        createdAt: 4000,
        kind: "tool_call",
        callId: "c-edit",
        toolKind: "edit",
        title: "Edit Shell.tsx",
        input: null,
        output: "",
        status: "completed",
        exitCode: null,
        locations: [],
        diffs: [
          {
            path: "packages/workbench-ui/src/shell/Shell.tsx",
            changeKind: "edit",
            oldText: null,
            newText: "",
            patch: "@@ -1 +1,3 @@\n-old\n+new1\n+new2\n+new3",
            addedLines: 3,
            removedLines: 1,
          },
        ],
      },
      {
        id: "tc-exec",
        agentId: agent.id,
        turnId: "t-done",
        order: 4,
        createdAt: 6000,
        kind: "tool_call",
        callId: "c-exec",
        toolKind: "execute",
        title: "pnpm test",
        input: null,
        output: "pass",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "p1",
        agentId: agent.id,
        turnId: "t-done",
        order: 5,
        createdAt: 14_000,
        kind: "agent_message",
        text: "Done.",
        streaming: false,
      },
      {
        id: "u2",
        agentId: agent.id,
        turnId: "t-run",
        order: 0,
        createdAt: 20_000,
        kind: "user_message",
        text: "Polish styles",
        mentions: [],
      },
      {
        id: "r2",
        agentId: agent.id,
        turnId: "t-run",
        order: 1,
        createdAt: 21_000,
        kind: "reasoning",
        text: "Checking styles",
        streaming: false,
      },
      {
        id: "tc-run-edit",
        agentId: agent.id,
        turnId: "t-run",
        order: 2,
        createdAt: 22_000,
        kind: "tool_call",
        callId: "c-run-edit",
        toolKind: "edit",
        title: "Edit thread.css",
        input: null,
        output: "",
        status: "completed",
        exitCode: null,
        locations: [],
        diffs: [
          {
            path: "packages/workbench-ui/src/styles/thread.css",
            changeKind: "edit",
            oldText: null,
            newText: "",
            patch: "@@ -1,2 +1,4 @@\n-a\n-b\n+c\n+d\n+e\n+f",
            addedLines: 4,
            removedLines: 2,
          },
        ],
      },
      {
        id: "tc-run-exec",
        agentId: agent.id,
        turnId: "t-run",
        order: 3,
        createdAt: 23_000,
        kind: "tool_call",
        callId: "c-run-exec",
        toolKind: "execute",
        title: "pnpm vitest",
        input: null,
        output: "",
        status: "running",
        exitCode: null,
        locations: [],
        diffs: [],
      },
    ];

    function Wrapper() {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Completed turn with reasoning keeps categorized counts and diff badges on the unified ProcessGroup (1-click flat expansion, zero StepCluster).
    const foldHead = container.querySelector<HTMLButtonElement>('.turn-group:not([data-active="true"]) > .work-head')!;
    expect(foldHead.textContent).toContain("Read 1 file");
    expect(foldHead.textContent).toContain("Edited 1 file");
    expect(foldHead.textContent).toContain("Ran 1 command");
    expect(foldHead.textContent).not.toContain("tool call");
    expect(foldHead.querySelector(".work-diff .p")?.textContent).toBe("+3");
    expect(foldHead.querySelector(".work-diff .m")?.textContent).toBe("−1");

    fireEvent.click(foldHead);
    expect(container.querySelector(".cluster-line")).toBeNull();
    // Summary & diff badges remain visible in the expanded ProcessGroup header.
    expect(foldHead.querySelector(".work-digest")?.textContent).toContain("Read 1 file");
    expect(foldHead.querySelector(".work-diff .p")?.textContent).toBe("+3");
    expect(container.querySelector(".proc-body .think-wrap")).toBeTruthy();

    // The running group opens independently from the history group.
    const liveProcHead = container.querySelector<HTMLButtonElement>('.turn-group[data-active="true"] > .work-head')!;
    expect(liveProcHead.getAttribute("aria-expanded")).toBe("true");
    expect(liveProcHead.textContent).toContain("Edited 1 file");
    expect(liveProcHead.textContent).toContain("Ran 1 command");
    expect(
      container.querySelector('.turn-group[data-active="true"] .proc-body [data-find-entry="tc-run-edit"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('.turn-group[data-active="true"] .proc-body [data-find-entry="tc-run-exec"]'),
    ).toBeTruthy();
    fireEvent.click(liveProcHead);
    expect(liveProcHead.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(liveProcHead);
    expect(liveProcHead.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('.proc-body [data-find-entry="tc-run-edit"]')).toBeTruthy();

    const liveRow = container.querySelector(".live")!;
    expect(liveRow.textContent).toContain("2 steps");
    expect(liveRow.querySelector(".diffn .p")?.textContent).toBe("+4");
    expect(liveRow.querySelector(".diffn .m")?.textContent).toBe("−2");

    store.stop();
    client.dispose();
  });

  it("preserves user-opened tool details on settle and renders failed tool diffs with both error output and InlineDiff", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    const agent: Agent = {
      id: "a-settle-keep",
      workspaceId: "w-1",
      title: "Settle Keep Test",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      state: "running",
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
    const runningTurn: Turn = {
      id: "t-keep",
      agentId: agent.id,
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const failedDiffTool: Extract<Item, { kind: "tool_call" }> = {
      id: "tc-fail-diff",
      agentId: agent.id,
      turnId: runningTurn.id,
      order: 2,
      createdAt: 1200,
      kind: "tool_call",
      callId: "c-fail-diff",
      toolKind: "edit",
      title: "Patch config.ts",
      input: { path: "src/config.ts" },
      output: "patch failed: hunk mismatch at line 12",
      status: "failed",
      exitCode: 1,
      locations: [{ path: "src/config.ts", line: null }],
      diffs: [{ path: "src/config.ts", oldText: "const a = 1;", newText: "const a = 2;" }],
    };
    const items: Item[] = [
      {
        id: "u-k",
        agentId: agent.id,
        turnId: runningTurn.id,
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Fix it",
        mentions: [],
      },
      {
        id: "r-k",
        agentId: agent.id,
        turnId: runningTurn.id,
        order: 1,
        createdAt: 1100,
        kind: "reasoning",
        text: "Checking config",
        streaming: false,
      },
      failedDiffTool,
    ];
    const actions: ThreadActions = {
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
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Harness({ curTurn, curItems }: { curTurn: Turn; curItems: Item[] }) {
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
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={buildEntries([curTurn], curItems)} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness curTurn={runningTurn} curItems={items} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Failed tool with diffs renders as a failed ToolRow (not swallowed by standalone DiffRow) and opens both error output and InlineDiff.
    const failedBtn = container.querySelector<HTMLButtonElement>('.proc-body .tool[data-status="failed"]')!;
    expect(failedBtn).toBeTruthy();
    expect(failedBtn.querySelector(".tm.bad")?.textContent).toBe("exit 1");
    fireEvent.click(failedBtn);
    expect(container.querySelector(".tool-detail .out")?.textContent).toContain("hunk mismatch");
    expect(container.querySelector(".tool-detail .inline-diff")).toBeTruthy();

    // When the turn settles while the user has that step open, ProcessGroup stays expanded so it doesn't slam shut.
    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness
              curTurn={{ ...runningTurn, status: "completed", endedAt: 3000 }}
              curItems={[
                ...items,
                {
                  id: "p-k",
                  agentId: agent.id,
                  turnId: runningTurn.id,
                  order: 3,
                  createdAt: 2500,
                  kind: "agent_message",
                  text: "Done.",
                  streaming: false,
                },
              ]}
            />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    const settledHead = container.querySelector<HTMLButtonElement>(".turn-group > .work-head")!;
    expect(settledHead.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".proc-body .tool-detail .out")?.textContent).toContain("hunk mismatch");

    store.stop();
    client.dispose();
  });

  it("opens attachment action menu on click and contextmenu for non-image attachment chips without leaking to thread menu", async () => {
    const i18n = createI18n("en");
    const ui = createUiStore(null);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const saveFile = vi.fn(async (input: { filename: string }) => ({
      saved: true,
      path: `/Users/tester/Downloads/${input.filename}`,
      filename: input.filename,
    }));
    const copyFile = vi.fn(async () => true);
    const readAttachment = vi.fn(async () => new Blob(["hello spec notes"], { type: "text/plain" }));
    client.readAttachment = readAttachment;
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const agent: Agent = {
      id: "a-att-chip",
      workspaceId: "w-1",
      title: "Attachment Chip Test",
      executor: "agy",
      model: null,
      effort: null,
      permissionMode: "auto",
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

    const turns: Turn[] = [
      {
        id: "turn-att-1",
        agentId: agent.id,
        index: 1,
        status: "completed",
        startedAt: 1000,
        endedAt: 2000,
        message: null,
      },
    ];
    const items: Item[] = [
      {
        id: "item-att-1",
        turnId: "turn-att-1",
        agentId: agent.id,
        order: 0,
        createdAt: 1100,
        kind: "user_message",
        text: "Please check this document",
        mentions: [],
        attachments: [
          {
            id: "att-txt-1",
            kind: "file",
            name: "requirements.txt",
            mime: "text/plain",
            size: 16,
            sha256: "a".repeat(64),
          },
        ],
      },
    ];
    const onParentContext = vi.fn();
    const actions: ThreadActions = {
      agent,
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
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    function Wrapper() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: {
          ...webPlatform(),
          kind: "desktop",
          revealPath: vi.fn(),
          device: { saveFile, copyFile },
        },
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(i18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <section aria-label="thread" onContextMenu={onParentContext}>
            <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
          </section>
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Wrapper />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const chipBtn = screen.getByRole("button", { name: /requirements\.txt/i });
    fireEvent.contextMenu(chipBtn, { clientX: 80, clientY: 90 });
    expect(onParentContext).not.toHaveBeenCalled();

    const copyFileItem = await screen.findByRole("menuitem", { name: translate(i18n, "media.copyFile") });
    expect(screen.getByRole("menuitem", { name: translate(i18n, "media.copyFileText") })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: translate(i18n, "media.downloadAttachment") })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: translate(i18n, "media.saveAs") })).toBeTruthy();

    fireEvent.click(copyFileItem);
    await waitFor(() => expect(copyFile).toHaveBeenCalledTimes(1));

    // Clicking a non-previewable attachment chip also opens the action menu (no dead click).
    fireEvent.click(chipBtn);
    const saveAsItem = await screen.findByRole("menuitem", { name: translate(i18n, "media.saveAs") });
    fireEvent.click(saveAsItem);
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile.mock.calls[0]?.[0]).toMatchObject({ filename: "requirements.txt", mode: "save-as" });
    fireEvent.click(screen.getByRole("button", { name: translate(i18n, "preview.download") }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
    expect(saveFile.mock.calls[1]?.[0]).toMatchObject({ filename: "requirements.txt", mode: "downloads" });

    store.stop();
    client.dispose();
  });
});

function createObservableReadSyncFixture() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const baseObserve = client.observe.bind(client);
  type Observed = typeof baseObserve extends (...args: never[]) => AsyncIterable<infer E> ? E : never;
  let seq = 10_000;
  let pushEvent: ((ev: Observed) => void) | null = null;
  client.observe = (since, signal, onOpen) =>
    (async function* () {
      const base = baseObserve(since, signal, onOpen);
      const queue: Observed[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      const notify = () => {
        const w = wake;
        wake = null;
        w?.();
      };
      pushEvent = (ev) => {
        queue.push(ev);
        notify();
      };
      void (async () => {
        try {
          for await (const ev of base) {
            if ("seq" in ev && typeof ev.seq === "number") {
              seq = Math.max(seq + 1, ev.seq);
              queue.push({ ...ev, seq } as Observed);
            } else {
              queue.push(ev);
            }
            notify();
          }
        } finally {
          done = true;
          notify();
        }
      })();
      while (!done && !signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        while (queue.length > 0) {
          const next = queue.shift();
          if (next) yield next;
        }
      }
    })();

  const emitAgentUpserted = (agent: Agent) => {
    seq += 1;
    pushEvent?.({ seq, type: "agent.upserted", agent } as Observed);
  };

  return { client, emitAgentUpserted };
}

describe("Conversation auto markRead gating", () => {
  const origWidth = window.innerWidth;
  const origHeight = window.innerHeight;

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origHeight });
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("suppresses agent.markRead when window is unfocused or hidden and fires immediately on focus/visibilitychange", async () => {
    // 1. Unfocused window (document.hasFocus() === false)
    {
      let focused = false;
      vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snap = await client.snapshot();
      vi.spyOn(client, "snapshot").mockResolvedValue({
        ...snap,
        agents: snap.agents.map((a) => (a.id === "a-wiki" ? { ...a, unread: true } : a)),
      });
      const baseCommand = client.command.bind(client);
      const markReadCalls: string[] = [];
      vi.spyOn(client, "command").mockImplementation(async (type, input, ...rest) => {
        if (type === "agent.markRead" && input && "agentId" in input) {
          markReadCalls.push(String(input.agentId));
        }
        return baseCommand(type, input, ...rest);
      });

      const store = createHostStore(client);
      try {
        render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
        fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
        await waitFor(() => expect(store.getState().conversations["a-wiki"]?.status).toBe("ready"));
        await act(async () => {
          await Promise.resolve();
        });
        expect(markReadCalls).toEqual([]);
        expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true);

        // Regain window focus -> agent.markRead fires immediately
        act(() => {
          focused = true;
          window.dispatchEvent(new Event("focus"));
        });
        await waitFor(() => expect(markReadCalls).toEqual(["a-wiki"]));
        await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(false));
      } finally {
        cleanup();
        store.stop();
        client.dispose();
        vi.restoreAllMocks();
      }
    }

    // 2. Hidden window (document.visibilityState === "hidden")
    {
      let visibility: DocumentVisibilityState = "hidden";
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snap = await client.snapshot();
      vi.spyOn(client, "snapshot").mockResolvedValue({
        ...snap,
        agents: snap.agents.map((a) => (a.id === "a-wiki" ? { ...a, unread: true } : a)),
      });
      const baseCommand = client.command.bind(client);
      const markReadCalls: string[] = [];
      vi.spyOn(client, "command").mockImplementation(async (type, input, ...rest) => {
        if (type === "agent.markRead" && input && "agentId" in input) {
          markReadCalls.push(String(input.agentId));
        }
        return baseCommand(type, input, ...rest);
      });

      const store = createHostStore(client);
      try {
        render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
        fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
        await waitFor(() => expect(store.getState().conversations["a-wiki"]?.status).toBe("ready"));
        await act(async () => {
          await Promise.resolve();
        });
        expect(markReadCalls).toEqual([]);
        expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true);

        // Become visible -> agent.markRead fires immediately
        act(() => {
          visibility = "visible";
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await waitFor(() => expect(markReadCalls).toEqual(["a-wiki"]));
        await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(false));
      } finally {
        store.stop();
        client.dispose();
      }
    }
  });

  it("suppresses agent.markRead in an unfocused split pane and fires immediately when that pane focuses", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 900 });
    window.dispatchEvent(new Event("resize"));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { client, emitAgentUpserted } = createObservableReadSyncFixture();
    const baseCommand = client.command.bind(client);
    const markReadCalls: string[] = [];
    vi.spyOn(client, "command").mockImplementation(async (type, input, ...rest) => {
      if (type === "agent.markRead" && input && "agentId" in input) {
        markReadCalls.push(String(input.agentId));
      }
      return baseCommand(type, input, ...rest);
    });

    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      await waitFor(() => expect(store.getState().conversations["a-wiki"]?.status).toBe("ready"));

      const wikiPanel = document.querySelector<HTMLElement>('.stage [data-tab-panel="agent:a-wiki"]')!;
      const pane1 = wikiPanel.closest<HTMLElement>(".pane")!;
      expect(pane1.getAttribute("data-focus")).toBe("true");

      // Split right so the new pane gets focus and pane 1 becomes unfocused while still visible
      const controls = pane1.querySelector<HTMLElement>(".tacts")!;
      fireEvent.click(within(controls).getByRole("button", { name: "向右分屏" }));
      await waitFor(() => expect(pane1.getAttribute("data-focus")).toBe("false"));
      markReadCalls.length = 0;

      // Agent becomes unread while its split pane is unfocused -> must NOT auto-markRead
      const wikiAgent = store.getState().agents.find((a) => a.id === "a-wiki")!;
      act(() => {
        emitAgentUpserted({ ...wikiAgent, unread: true, updatedAt: wikiAgent.updatedAt + 1_000 });
      });
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true));
      await act(async () => {
        await Promise.resolve();
      });
      expect(markReadCalls).toEqual([]);
      expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true);

      // Focus pane 1 -> agent.markRead fires immediately
      fireEvent.pointerDown(pane1);
      await waitFor(() => expect(pane1.getAttribute("data-focus")).toBe("true"));
      await waitFor(() => expect(markReadCalls).toEqual(["a-wiki"]));
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(false));
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("suppresses agent.markRead while Settings or Onboarding overlay is open and fires immediately on close", async () => {
    await Promise.all([preloadSettings(), preloadOnboarding()]);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    // 1. Settings overlay
    {
      const { client, emitAgentUpserted } = createObservableReadSyncFixture();
      const baseCommand = client.command.bind(client);
      const markReadCalls: string[] = [];
      vi.spyOn(client, "command").mockImplementation(async (type, input, ...rest) => {
        if (type === "agent.markRead" && input && "agentId" in input) {
          markReadCalls.push(String(input.agentId));
        }
        return baseCommand(type, input, ...rest);
      });

      const store = createHostStore(client);
      try {
        render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
        fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
        await waitFor(() => expect(store.getState().conversations["a-wiki"]?.status).toBe("ready"));
        markReadCalls.length = 0;

        // Open Settings overlay
        await act(async () => {
          fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
        });
        await screen.findByRole("dialog", { name: /Settings|设置/ }, { timeout: 5_000 });

        // Agent becomes unread while Settings covers the Stage -> must NOT auto-markRead
        const wikiAgent = store.getState().agents.find((a) => a.id === "a-wiki")!;
        act(() => {
          emitAgentUpserted({ ...wikiAgent, unread: true, updatedAt: wikiAgent.updatedAt + 1_000 });
        });
        await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true));
        await act(async () => {
          await Promise.resolve();
        });
        expect(markReadCalls).toEqual([]);

        // Close Settings -> agent.markRead fires immediately
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: /Settings|设置/ })).toBeNull());
        await waitFor(() => expect(markReadCalls).toEqual(["a-wiki"]));
        await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(false));
      } finally {
        cleanup();
        store.stop();
        client.dispose();
      }
    }

    // 2. Onboarding overlay
    {
      const storageKey = "ramulus.test.read-sync.onboarding";
      localStorage.removeItem(storageKey);
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snap = await client.snapshot();
      const wikiAgent = snap.agents.find((a) => a.id === "a-wiki")!;
      vi.spyOn(client, "snapshot").mockResolvedValue({
        ...snap,
        agents: snap.agents.map((a) => (a.id === "a-wiki" ? { ...a, unread: true } : a)),
      });
      const baseCommand = client.command.bind(client);
      const markReadCalls: string[] = [];
      vi.spyOn(client, "command").mockImplementation(async (type, input, ...rest) => {
        if (type === "agent.markRead" && input && "agentId" in input) {
          markReadCalls.push(String(input.agentId));
        }
        return baseCommand(type, input, ...rest);
      });

      const seed = createUiStore(storageKey);
      seed.getState().set(() => ({
        dest: "workbench",
        ws: wikiAgent.workspaceId,
        onboarded: false,
        groups: {
          [`workbench@${wikiAgent.workspaceId}`]: createGroup(["agent:a-wiki"]),
        },
      }));
      seed.dispose();

      const store = createHostStore(client);
      try {
        render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} synthetic autoOnboard />);
        await screen.findByRole("dialog", { name: /Ramulus 新手引导|Welcome/ }, { timeout: 5_000 });
        await waitFor(() => expect(store.getState().conversations["a-wiki"]?.status).toBe("ready"));
        await act(async () => {
          await Promise.resolve();
        });
        expect(markReadCalls).toEqual([]);
        expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(true);

        // Dismiss Onboarding -> agent.markRead fires immediately
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: /Ramulus 新手引导|Welcome/ })).toBeNull());
        await waitFor(() => expect(markReadCalls).toEqual(["a-wiki"]));
        await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-wiki")?.unread).toBe(false));
      } finally {
        store.stop();
        client.dispose();
        localStorage.removeItem(storageKey);
      }
    }
  });
});
