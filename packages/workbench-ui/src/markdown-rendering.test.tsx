// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { Agent, Item, Turn } from "@ramulus/core";
import { companionPreviewText } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildQuoteExcerpt } from "./companion/companion-reply-quote.ts";
import { createFixtureClient } from "./fixtures/index.ts";
import { HostProvider } from "./host.tsx";
import { I18nProvider } from "./i18n.tsx";
import {
  hasClosingFence,
  Markdown,
  parseMarkdown,
  stabilizeStreamingMarkdown,
  stabilizeStreamingMarkdownWithMeta,
} from "./markdown.tsx";
import { stripMarkdownLine } from "./markdown-extensions.ts";
import { webPlatform } from "./platform.ts";
import { createShellApi, type ShellApi } from "./shell/api.ts";
import { ShellContext } from "./shell/context.ts";
import { createUiStore, UiContext } from "./state/ui-store.ts";
import { OverlayProvider, useOverlays } from "./ui/overlays.tsx";
import { createWorkbenchActions } from "./workbench/actions.tsx";
import { workbenchDest } from "./workbench/index.tsx";
import { buildEntries, textExcerpt } from "./workbench/model/entries.ts";
import { parseMarkdownDocument } from "./workbench/preview/markdown-doc.ts";
import { type ThreadActions, type ThreadMeta, ThreadView } from "./workbench/Thread.tsx";
import { CompactInlineText, compactUserPreviewText, UserMessageContent } from "./workbench/UserMessageContent.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function wrap(ui: React.ReactNode, locale: "zh-CN" | "en" = "zh-CN") {
  return <I18nProvider i18n={createI18n(locale)}>{ui}</I18nProvider>;
}

describe("long Markdown and streaming completion", () => {
  it("checks only matching final fence lines across newline styles and trailing blanks", () => {
    for (const newline of ["\n", "\r", "\r\n"]) {
      for (const marker of ["````", "~~~"]) {
        const body = `  ${marker}ts${newline}${`code${newline}`.repeat(1_000)}`;
        expect(hasClosingFence(`${body}${marker}`)).toBe(true);
        expect(hasClosingFence(`${body}   ${marker}${marker}\t${newline}   ${newline}`)).toBe(true);
        expect(hasClosingFence(`${body}    ${marker}`)).toBe(false);
        expect(hasClosingFence(`${body}${marker.slice(1)}`)).toBe(false);
        expect(hasClosingFence(`${body}${marker}${newline}more`)).toBe(false);
        expect(hasClosingFence(`${body}${marker.startsWith("~") ? "```" : "~~~~"}`)).toBe(false);
        expect(hasClosingFence(marker)).toBe(false);
      }
    }
    expect(hasClosingFence("    indented code")).toBe(true);
    expect(hasClosingFence("")).toBe(false);
  });

  it("places attachments once without repeating settled paragraphs after a stream", () => {
    const text = "First line.\n\nSecond line.\n\n[Preview](result.png)";
    const view = render(wrap(<Markdown text={text} streaming />));
    const media = {
      ids: ["result"],
      resolve: (href: string) => (href === "result.png" ? "result" : undefined),
      render: (ids: readonly string[]) => <span key="media">{ids.join(",")}</span>,
    };
    view.rerender(wrap(<Markdown text={text} media={media} />));
    expect(view.container.textContent?.trim().split(/\n+/)).toEqual(["First line.", "Second line.", "result"]);
  });
});

describe("CJK-friendly Markdown emphasis, strikethrough & inline math", () => {
  it("renders Chinese bold/italic/strikethrough adjacent to punctuation, inline code, links, and symbols without leaking ** or inverting spans", () => {
    const cases: Array<[string, (container: HTMLElement) => void]> = [
      [
        "**第一步：**打开文件",
        (el) => {
          expect(el.textContent).not.toContain("**");
          expect(el.querySelector("strong")?.textContent).toBe("第一步：");
        },
      ],
      [
        "**注意：**React 组件会自动重渲染",
        (el) => {
          expect(el.textContent).not.toContain("**");
          expect(el.querySelector("strong")?.textContent).toBe("注意：");
        },
      ],
      [
        "React**「状态」**管理",
        (el) => {
          expect(el.textContent).not.toContain("**");
          expect(el.querySelector("strong")?.textContent).toBe("「状态」");
        },
      ],
      [
        "修改**`markdown.tsx`**后重新检查",
        (el) => {
          expect(el.textContent).not.toContain("**");
          expect(el.querySelector("strong code")?.textContent).toBe("markdown.tsx");
        },
      ],
      [
        "同时修改**`Thread.tsx`**和**`markdown.tsx`**两个文件",
        (el) => {
          expect(el.textContent).not.toContain("**");
          const strongs = [...el.querySelectorAll("strong")].map((n) => n.textContent);
          expect(strongs).toEqual(["Thread.tsx", "markdown.tsx"]);
        },
      ],
      [
        "**注意：**请先检查**`markdown.tsx`**文件",
        (el) => {
          expect(el.textContent).not.toContain("**");
          const strongs = [...el.querySelectorAll("strong")].map((n) => n.textContent);
          expect(strongs).toEqual(["注意：", "markdown.tsx"]);
        },
      ],
      [
        "**a（1）**和**b（2）**",
        (el) => {
          expect(el.textContent).not.toContain("**");
          const strongs = [...el.querySelectorAll("strong")].map((n) => n.textContent);
          expect(strongs).toEqual(["a（1）", "b（2）"]);
        },
      ],
      [
        "打开**[设置](https://example.com)**页面，支持**foo()**、**100%**、**C++**、**@ramulus/core**、**--verbose**与**/usr/local/bin/**目录",
        (el) => {
          expect(el.textContent).not.toContain("**");
          const strongs = [...el.querySelectorAll("strong")].map((n) => n.textContent);
          expect(strongs).toEqual(["设置", "foo()", "100%", "C++", "@ramulus/core", "--verbose", "/usr/local/bin/"]);
        },
      ],
      [
        "这是*「斜体」*和*注意：*测试，以及***重要（必看）***说明",
        (el) => {
          expect(el.textContent).not.toContain("*");
          const ems = [...el.querySelectorAll("em")].map((n) => n.textContent);
          expect(ems).toEqual(["「斜体」", "注意：", "重要（必看）"]);
          expect(el.querySelector("em strong")?.textContent).toBe("重要（必看）");
        },
      ],
      [
        "**注意：*重要*提示**与这是**外层*「斜体」*结束**",
        (el) => {
          expect(el.textContent).not.toContain("*");
          const strongs = [...el.querySelectorAll("strong")].map((n) => n.textContent);
          expect(strongs).toEqual(["注意：重要提示", "外层「斜体」结束"]);
          const ems = [...el.querySelectorAll("strong em")].map((n) => n.textContent);
          expect(ems).toEqual(["重要", "「斜体」"]);
        },
      ],
      [
        "删除线~~「旧的」~~和~~旧的：~~新的，以及~~旧接口：~~React",
        (el) => {
          expect(el.textContent).not.toContain("~~");
          const dels = [...el.querySelectorAll("del")].map((n) => n.textContent);
          expect(dels).toEqual(["「旧的」", "旧的：", "旧接口："]);
        },
      ],
    ];

    for (const [md, assertFn] of cases) {
      const { container, unmount } = render(wrap(<Markdown text={md} />));
      assertFn(container);
      unmount();
    }
  });

  it("applies the same CJK-friendly bold rules in UserMessageContent, RichTable, Alerts, and Markdown document previews", () => {
    const userPrompt = "1. **核心原因：**修改**`Thread.tsx`**和**`markdown.tsx`**\n2. 避免~~「旧方案」~~回退";
    const userView = render(wrap(<UserMessageContent text={userPrompt} foldable={false} />));
    expect(userView.container.textContent).not.toContain("**");
    expect(userView.container.textContent).not.toContain("~~");
    expect([...userView.container.querySelectorAll("strong")].map((n) => n.textContent)).toEqual([
      "核心原因：",
      "Thread.tsx",
      "markdown.tsx",
    ]);
    expect(userView.container.querySelector("del")?.textContent).toBe("「旧方案」");
    userView.unmount();

    const richMd = [
      "> [!WARNING]",
      "> **注意：**请检查**`markdown.tsx`**和**（重点）**规则",
      "",
      "| 列 | 说明 |",
      "| --- | --- |",
      "| **字段：**名称 | 修改**`foo.ts`**后生效 |",
    ].join("\n");
    const richView = render(wrap(<Markdown text={richMd} />));
    expect(richView.container.textContent).not.toContain("**");
    expect([...richView.container.querySelectorAll(".md-alert strong")].map((n) => n.textContent)).toEqual([
      "注意：",
      "markdown.tsx",
      "（重点）",
    ]);
    expect([...richView.container.querySelectorAll(".rich-table strong")].map((n) => n.textContent)).toEqual([
      "字段：",
      "foo.ts",
    ]);
    richView.unmount();

    const doc = parseMarkdownDocument("请看**「规范」**文档中的**$a * b$**推导。");
    expect(doc.html).not.toContain("**");
    expect(doc.html).toContain("<strong>「规范」</strong>");
    expect(doc.html).toContain('<strong><span class="doc-math-inline"');
  });

  it("preserves standard ASCII CommonMark semantics and resists ReDoS on pathological inputs", () => {
    expect(parseMarkdown("a*(b+c)*d").trim()).toBe("<p>a*(b+c)*d</p>");
    expect(parseMarkdown("2 * 3 * 4").trim()).toBe("<p>2 * 3 * 4</p>");
    expect(parseMarkdown("foo_bar_baz").trim()).toBe("<p>foo_bar_baz</p>");
    expect(parseMarkdown("**Note:** hello").trim()).toBe("<p><strong>Note:</strong> hello</p>");

    const t0 = performance.now();
    parseMarkdown("*".repeat(4000));
    parseMarkdown("**a（1） ".repeat(400));
    parseMarkdown("a**「".repeat(400));
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it("keeps bold, links, and DOM identity intact when inline math appears inside emphasis and guards currency/env paths", async () => {
    const md = [
      "**复杂度为 $O(n)$**，且**当 $x_1 > 0$ 且 $a * b$ 时返回**。",
      "",
      "参考 [规范][1] 中的 **$E = mc^2$**。",
      "",
      "路径 $HOME/bin/$USER，价格 **$5** 到 **$foo** 与 $5-$x 保持原样。",
      "",
      "[1]: https://example.com/spec",
    ].join("\n");

    const { container, rerender } = render(wrap(<Markdown text={md} streaming />));
    const firstBlockEl = container.querySelector(".md-block");
    expect(firstBlockEl).not.toBeNull();
    // While streaming, bold stays intact and never leaks raw `**`.
    expect(container.textContent).not.toContain("**");

    // Transition streaming -> static: zero unmount of `.md-block` host and ZERO leaked `**`.
    rerender(wrap(<Markdown text={md} streaming={false} />));
    expect(container.querySelector(".md-block")).toBe(firstBlockEl);
    expect(container.textContent).not.toContain("**");

    await waitFor(() => {
      expect(container.querySelectorAll(".math-inline").length).toBeGreaterThanOrEqual(4);
    });

    // All bold spans wrapping inline math rendered as <strong>, and `*`/`_` inside math never leaked <em>.
    expect(container.querySelectorAll("em")).toHaveLength(0);
    expect(container.querySelector('a[href="https://example.com/spec"]')?.textContent).toBe("规范");

    // Currency & env paths were NOT misparsed as KaTeX math and retained bold `$5` / `$foo`.
    expect(container.textContent).toContain("$HOME/bin/$USER");
    expect(container.textContent).toContain("$5-$x");
    const lastBlockStrongs = [...(container.querySelectorAll(".md-block")[2]?.querySelectorAll("strong") ?? [])].map(
      (n) => n.textContent,
    );
    expect(lastBlockStrongs).toEqual(["$5", "$foo"]);
  });
});

describe("Hardened stabilizeStreamingMarkdown across soft wraps, multi-backticks, bullets, and tables", () => {
  it("matches a fresh block scan across rewrites, split delimiters and incomplete math", () => {
    const cursor = { current: null };
    for (const text of [
      "````ts\n```html\n$$\n~~~\n````\n\n$$\n中文\n$$\n",
      "````ts\n````\n\\[\nmath\n\\]\n~~~svg\n<svg>\n~~~\ntext",
      "~~~\n$$\n~~~\n\n**bold**",
    ]) {
      for (let length = 1; length <= text.length; length++) {
        const partial = text.slice(0, length);
        expect(stabilizeStreamingMarkdownWithMeta(partial, cursor)).toEqual(
          stabilizeStreamingMarkdownWithMeta(partial),
        );
      }
    }
  });

  it.each(["```", "~~~~", "````"])("keeps a partial closing %s off the last code line", (fence) => {
    const body = `${fence}ts\nconst n = 1;\n`;
    for (let length = 0; length < fence.length; length++) {
      const partial = fence.slice(0, length);
      expect(stabilizeStreamingMarkdownWithMeta(body + partial)).toEqual({
        text: body + fence,
        syntheticFenceClosed: true,
      });
    }
    expect(stabilizeStreamingMarkdownWithMeta(body + fence).syntheticFenceClosed).toBe(false);
    // Once more input disambiguates the prefix, preserve actual code verbatim.
    const literal = `${body}  ${fence.slice(0, 2)}value`;
    expect(stabilizeStreamingMarkdown(literal)).toBe(`${literal}\n${fence}`);
    const indented = `${body}    ${fence[0]}`;
    expect(stabilizeStreamingMarkdown(indented)).toBe(`${indented}\n${fence}`);
  });

  it("stabilizes multi-line bold, triple-star emphasis, multi-backtick code spans, asterisk bullets, and table cells", () => {
    expect(stabilizeStreamingMarkdown("First **bold\nsecond")).toBe("First **bold\nsecond**");
    expect(stabilizeStreamingMarkdown("First **bold\nsecond**")).toBe("First **bold\nsecond**");
    expect(stabilizeStreamingMarkdown("First **bold\nsecond** line")).toBe("First **bold\nsecond** line");
    expect(stabilizeStreamingMarkdown("***bold italic")).toBe("***bold italic***");
    expect(stabilizeStreamingMarkdown("***bold italic*")).toBe("***bold italic***");
    expect(stabilizeStreamingMarkdown("***bold italic**")).toBe("***bold italic***");
    expect(stabilizeStreamingMarkdown("检查 ``a`b`` 和 **加粗")).toBe("检查 ``a`b`` 和 **加粗**");
    expect(stabilizeStreamingMarkdown("* 列表项 *斜体*更多")).toBe("* 列表项 *斜体*更多");
    expect(stabilizeStreamingMarkdown("| col1 | **bold")).toBe("| col1 | **bold**");
    expect(stabilizeStreamingMarkdown("| **bold |")).toBe("| **bold |");
    expect(stabilizeStreamingMarkdown("3 * 4")).toBe("3 * 4");
  });

  it("leaks zero raw ** or ~~ across every character prefix of realistic Chinese & English streams", () => {
    const samples = [
      "First **bold\nsecond** line",
      "- **第一项：**说明文字",
      "1. **步骤（一）：**先检查**`markdown.tsx`**文件",
      "同时修改**`Thread.tsx`**和**`markdown.tsx`**两个文件",
      "先看 **A**，再看 **B**，还有 ***重要（必看）*** 提示",
      "这是 **加粗 `code` 内容** 结束",
      "这是 **加粗 [链接](https://example.com) 内容** 结束",
      "检查 ``a`b`` 和 **真正加粗**",
      "| 列1 | 列2 |\n| --- | --- |\n| **加粗** | 值 |",
      "* 列表项 *斜体*更多和**加粗**结束",
      "> **引用加粗：**内容继续",
      "### **标题（1）：**内容",
      "支持**foo()**和**bar()**调用",
      "价格：**100%**确定",
    ];
    for (const sample of samples) {
      for (let i = 1; i <= sample.length; i++) {
        const stabilized = stabilizeStreamingMarkdown(sample.slice(0, i));
        const html = parseMarkdown(stabilized);
        const text = html.replace(/<[^>]+>/g, "");
        expect(
          text,
          `leaked delimiter at prefix ${i} of ${JSON.stringify(sample)} -> ${JSON.stringify(stabilized)}`,
        ).not.toMatch(/\*\*|~~/);
      }
    }
  });
});

describe("Stream previews, reasoning peeks, QueueDock, and Companion excerpts strip Markdown cleanly", () => {
  it("strips paired and mid-stream unclosed Markdown without leaving dangling ** or breaking snake_case", () => {
    expect(stripMarkdownLine("**Checking markdown renderer**")).toBe("Checking markdown renderer");
    expect(stripMarkdownLine("**Checking markdown")).toBe("Checking markdown");
    expect(stripMarkdownLine("Checking markdown**")).toBe("Checking markdown");
    expect(stripMarkdownLine("**Checking `markdown.tsx`**")).toBe("Checking markdown.tsx");
    expect(stripMarkdownLine("- **Step 1:** inspect `my_var_name` [docs](https://example.com)")).toBe(
      "Step 1: inspect my_var_name docs",
    );
    expect(stripMarkdownLine("2 * 3 = 6")).toBe("2 * 3 = 6");
    expect(stripMarkdownLine("```ts")).toBe("");

    expect(textExcerpt("**Checking markdown renderer**\nNext line")).toBe("Checking markdown renderer");
    expect(textExcerpt("```ts\n**第一步：**排查 `markdown.tsx`")).toBe("第一步：排查 markdown.tsx");
    expect(textExcerpt("Line 1\n**Streaming thought", true, 72)).toBe("Streaming thought");

    expect(compactUserPreviewText("**核心问题：**检查 `markdown.tsx` 和 `my_var_name`")).toBe(
      "核心问题：检查 markdown.tsx 和 my_var_name",
    );
    expect(buildQuoteExcerpt("**注意：**请先检查 `markdown.tsx` 中的 `my_var_name`")).toBe(
      "注意：请先检查 markdown.tsx 中的 my_var_name",
    );
    expect(companionPreviewText("**注意：**检查 `my_var_name` 和 **「配置」**")).toBe(
      "注意：检查 my_var_name 和 「配置」",
    );
  });

  it("renders nested bold inline code cleanly in CompactInlineText without leaking **", () => {
    const { container } = render(<CompactInlineText text="- 修复 **`markdown.tsx`** 中的 ~~旧逻辑~~ 问题" />);
    expect(container.textContent).not.toContain("**");
    expect(container.textContent).not.toContain("~~");
    expect(container.querySelector("strong code.q-inline-code")?.textContent).toBe("markdown.tsx");
    expect(container.querySelector("del")?.textContent).toBe("旧逻辑");
  });

  it("strips raw ** from collapsed live Think preview and think-peek lines in ThreadView", () => {
    const agent: Agent = {
      id: "a-md-peek",
      workspaceId: "w-1",
      title: "Markdown Test",
      executor: "codex",
      model: "gpt-5",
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
    const turns: Turn[] = [
      {
        id: "t-1",
        agentId: agent.id,
        index: 1,
        status: "running",
        startedAt: 1000,
        endedAt: null,
        message: null,
      },
    ];
    const items: Item[] = [
      {
        id: "i-u1",
        agentId: agent.id,
        turnId: "t-1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "排查**`markdown.tsx`**泄露问题",
        mentions: [],
      },
      {
        id: "i-r1",
        agentId: agent.id,
        turnId: "t-1",
        order: 1,
        createdAt: 1100,
        kind: "reasoning",
        text: "**Checking markdown renderer**\nInspecting **`markdown.tsx`** and **flanking rules",
        streaming: true,
      },
    ];
    const entries = buildEntries(turns, items);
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
    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Harness() {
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

    const view = render(
      <I18nProvider i18n={i18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Harness />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    try {
      const { container } = view;
      const thinkPreview = container.querySelector(".act-preview")?.textContent ?? "";
      const peekLines = container.querySelector(".think-peek-lines")?.textContent ?? "";
      const liveEntry = entries.find((e) => e.k === "live");
      const liveActivityPreview =
        liveEntry?.k === "live" && liveEntry.activity.kind === "thinking" ? (liveEntry.activity.preview ?? "") : "";

      expect(thinkPreview).toBe("Checking markdown renderer");
      expect(peekLines).not.toContain("**");
      expect(peekLines).not.toContain("`");
      expect(peekLines).toContain("Inspecting markdown.tsx and flanking rules");
      expect(liveActivityPreview).not.toContain("**");
      expect(liveActivityPreview).toContain("Inspecting markdown.tsx and flanking rules");
      // Live detail text is suppressed in DOM when the same streaming Think peek is already directly above.
      expect(container.querySelector(".live-detail")).toBeNull();
      // User bubble also rendered bold code without leaking **
      expect(container.querySelector(".bubble")?.textContent).not.toContain("**");
      expect(container.querySelector(".bubble strong code")?.textContent).toBe("markdown.tsx");
    } finally {
      view.unmount();
      store.dispose?.();
      client.dispose();
    }
  });
});
