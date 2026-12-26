// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext, useTabHidden } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { Workbench } from "../../Workbench.tsx";
import { fileKey } from "../keys.ts";
import {
  clearFileSession,
  clearFileSessions,
  discardFileDraft,
  fileWindowState,
  getFileSession,
  getFileViewState,
  hydrateFileSession,
  releaseClosedSnapshots,
  requestFileLine,
  resetFileSessionsForTest,
  restoreFileWindowState,
  saveFileSession,
  setFileDraft,
  setFileViewState,
  toggleFileLock,
  useFileSession,
  windowFileWorkspaces,
} from "../model/file-sessions.ts";
import { attachmentPreviewKind } from "../rich/AttachmentPreviewModal.tsx";
import { MediaPreviewProvider, preloadMediaPreviewModal, useMediaPreview } from "../rich/MediaPreviewOverlay.tsx";
import { PreviewSplit } from "./Controls.tsx";
import DocumentPreview from "./DocumentPreview.tsx";
import { buildSplitRows, parseUnifiedDiff } from "./diff.ts";
import JsonPreview from "./JsonPreview.tsx";
import { formatParsedJson, validateJson } from "./json-model.ts";
import MediaPreview from "./MediaPreview.tsx";
import { parseMarkdownDocument, toggleMarkdownTask } from "./markdown-doc.ts";
import { PreviewFileContext } from "./preview-position.ts";
import { highlightCodeToHtml, highlightDiffLineHtml, loadLanguageForPath } from "./source-highlight.ts";
import { TablePreview } from "./TablePreview.tsx";
import { VirtualizedDiff } from "./VirtualizedDiff.tsx";

const platform: WorkbenchPlatform = { kind: "web" };

beforeEach(() => {
  resetFileSessionsForTest();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  resetFileSessionsForTest();
});

describe("markdown document utilities", () => {
  it("extracts frontmatter, unique heading slugs (with CJK), alerts, and word stats", () => {
    const md = `---
title: 设计文档
status: draft
---

# 架构概览

> [!TIP]
> 保持依赖单向。

## 核心模块

## 核心模块

- [ ] 第一项
- [x] 第二项
`;
    const parsed = parseMarkdownDocument(md);
    expect(parsed.frontmatter).toEqual([
      { key: "title", value: "设计文档" },
      { key: "status", value: "draft" },
    ]);
    expect(parsed.headings.map((h) => ({ id: h.id, level: h.level }))).toEqual([
      { id: "架构概览", level: 1 },
      { id: "核心模块", level: 2 },
      { id: "核心模块-1", level: 2 },
    ]);
    expect(parsed.html).toContain('data-alert="tip"');
    expect(parsed.html).toContain('data-task-index="0"');
    expect(parsed.html).toContain('data-task-index="1"');
    expect(parsed.words).toBeGreaterThan(10);
  });

  it("toggles the exact GFM task checkbox while skipping frontmatter and code fences", () => {
    const src = `---
note: "- [ ] not a task"
---

\`\`\`md
- [ ] fenced task
\`\`\`

- [ ] Real task one
- [x] Real task two
`;
    const first = toggleMarkdownTask(src, 0);
    expect(first).toContain("- [x] Real task one");
    expect(first).toContain("- [ ] fenced task");
    const second = toggleMarkdownTask(first, 1);
    expect(second).toContain("- [ ] Real task two");
  });
});

describe("diff parser and inline highlights", () => {
  it("parses hunks, line numbers, counts, word-level highlights, and split rows", () => {
    const patch = `diff --git a/src/a.ts b/src/a.ts
@@ -10,3 +10,3 @@ export function demo() {
 const keep = true;
-const count = 1;
+const count = 42;
 return keep;
`;
    const parsed = parseUnifiedDiff(patch);
    expect(parsed.additions).toBe(1);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    const hunk = parsed.hunks[0]!;
    expect(hunk.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["context", 10, 10],
      ["removed", 11, null],
      ["added", null, 11],
      ["context", 12, 12],
    ]);
    const removed = hunk.lines[1]!;
    const added = hunk.lines[2]!;
    expect(removed.segments?.some((s) => s.changed && s.text === "1")).toBe(true);
    expect(added.segments?.some((s) => s.changed && s.text === "42")).toBe(true);

    const split = buildSplitRows(hunk.lines);
    expect(split).toHaveLength(3);
    expect(split[1]?.left?.text).toBe("const count = 1;");
    expect(split[1]?.right?.text).toBe("const count = 42;");
  });
});

describe("json helpers", () => {
  it("validates, locates syntax errors, formats and minifies JSON", () => {
    expect(validateJson('{"a": 1}').valid).toBe(true);
    const invalid = validateJson('{\n  "a": 1,\n}');
    expect(invalid).toMatchObject({ valid: false, line: 3 });
    expect(formatParsedJson(invalid)).toBeNull();
    const parsed = validateJson('{"a":1,"b":[2,3]}');
    expect(formatParsedJson(parsed)).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}\n');
    expect(formatParsedJson(parsed, true)).toBe('{"a":1,"b":[2,3]}\n');
  });
});

describe("file sessions & optimistic concurrency", () => {
  it("keeps a copied dirty file read-only even after a reload, unlock, discard or forced save", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    const original = await client.readFile("w-main", "AGENTS.md");
    const key = fileKey("w-main", "AGENTS.md");
    hydrateFileSession("w-main", original);
    setFileDraft("w-main", "AGENTS.md", "unpublished");
    const copy = fileWindowState(key, true);
    clearFileSession(key);
    restoreFileWindowState(key, structuredClone(copy));
    clearFileSessions({ preserveWindowEdits: true });
    expect(windowFileWorkspaces()).toEqual(new Set(["w-main"]));
    hydrateFileSession("w-main", { ...original, text: "changed remotely" });
    toggleFileLock("w-main", "AGENTS.md");
    setFileDraft("w-main", "AGENTS.md", "changed locally");
    discardFileDraft("w-main", "AGENTS.md");
    expect(getFileSession("w-main", "AGENTS.md")).toMatchObject({
      snapshot: true,
      locked: true,
      dirty: false,
      draftText: "unpublished",
    });
    expect(await saveFileSession(store, "w-main", "AGENTS.md", { force: true })).toMatchObject({ ok: false });
    expect((await client.readFile("w-main", "AGENTS.md")).text).toBe(original.text);
    releaseClosedSnapshots(new Set());
    expect(getFileSession("w-main", "AGENTS.md")).toBeFalsy();
    store.stop();
    client.dispose();
  });

  it("moves a dirty draft, detects external conflicts on save, and supports forced overwrite", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

    const original = await client.readFile("w-main", "AGENTS.md");
    hydrateFileSession("w-main", original);
    setFileDraft("w-main", "AGENTS.md", "# Edited locally\n");
    const key = fileKey("w-main", "AGENTS.md");
    const moved = fileWindowState(key);
    clearFileSession(key);
    restoreFileWindowState(key, structuredClone(moved));
    clearFileSessions({ preserveWindowEdits: true });
    expect(getFileSession("w-main", "AGENTS.md")?.dirty).toBe(true);

    // Simulate external disk edit before saving.
    await client.writeFile("w-main", "AGENTS.md", "# Agent edited on disk\n");
    const conflictRes = await saveFileSession(store, "w-main", "AGENTS.md");
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) expect(conflictRes.conflict).toBe(true);
    expect(getFileSession("w-main", "AGENTS.md")?.conflict?.text).toBe("# Agent edited on disk\n");

    // Force overwrite resolves conflict cleanly.
    const forced = await saveFileSession(store, "w-main", "AGENTS.md", { force: true });
    expect(forced.ok).toBe(true);
    expect(getFileSession("w-main", "AGENTS.md")?.dirty).toBe(false);
    expect((await client.readFile("w-main", "AGENTS.md")).text).toBe("# Edited locally\n");

    store.stop();
    client.dispose();
  });
});

describe("integrated FileView, Table, JSON, HTML & FilesPanel experience", () => {
  it("shares one large JSON draft parse across source, tree and formatting", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
    const parse = vi.spyOn(JSON, "parse");
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);
      fireEvent.click(await screen.findByRole("treeitem", { name: "package.json" }));
      await waitFor(() => expect(document.querySelector(".preview-source")).toBeTruthy(), { timeout: 8_000 });
      expect(document.querySelector(".file-preview .preview-tools")).toBeNull();
      expect(document.querySelector(".editor-status")).toBeNull();

      const openFileMenu = () => {
        const btn = document.querySelector<HTMLButtonElement>('.file-preview .fv-head button[aria-label="文件操作"]');
        expect(btn).toBeTruthy();
        fireEvent.click(btn!);
      };

      const skipped = JSON.stringify({ first: "a".repeat(26_000) });
      const draft = JSON.stringify({ latest: "b".repeat(26_000) });
      const callsFor = (s: string) => parse.mock.calls.filter(([value]) => value === s).length;
      act(() => setFileDraft("w-main", "package.json", skipped));
      // Opening overflow menu while large draft is debouncing shows Format disabled
      openFileMenu();
      const disabledFormat = screen.getByRole("menuitem", { name: "格式化" });
      expect(disabledFormat.getAttribute("aria-disabled")).toBe("true");
      fireEvent.keyDown(window, { key: "Escape" });

      act(() => setFileDraft("w-main", "package.json", draft));
      expect(callsFor(draft)).toBe(0);
      await waitFor(() => expect(callsFor(draft)).toBe(1));
      expect(callsFor(skipped)).toBe(0);

      fireEvent.click(screen.getByRole("button", { name: "树视图" }));
      await waitFor(() => expect(document.querySelector(".json-viewer")).toBeTruthy());
      expect(callsFor(draft)).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: "源码" }));
      openFileMenu();
      fireEvent.click(await screen.findByRole("menuitem", { name: "格式化" }));
      const formatted = getFileSession("w-main", "package.json")?.draftText;
      expect(formatted).toContain('\n  "latest":');
      expect(callsFor(draft)).toBe(1);

      // Wait for formatted draft debounce to settle cleanly (pure read in waitFor) before invoking Minify
      await waitFor(() => expect(callsFor(formatted!)).toBe(1));
      openFileMenu();
      const minify = screen.getByRole("menuitem", { name: "压缩" });
      expect(minify.getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(minify);
      expect(getFileSession("w-main", "package.json")?.draftText).toBe(`${draft}\n`);
    } finally {
      parse.mockRestore();
      unmount();
      client.dispose();
    }
  });

  it("opens README.md in preview, toggles a task checkbox, saves edits, and switches JSON/CSV modes", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);

    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open right sidebar -> Files panel
    const toggleRight = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
    expect(toggleRight).toBeTruthy();
    fireEvent.click(toggleRight!);

    // Click README.md in the Files tree
    const readmeRow = await screen.findByRole("treeitem", { name: "README.md" });
    fireEvent.click(readmeRow);

    // Wait for Markdown preview to render frontmatter & interactive checkbox
    const checkboxes = await waitFor(() => {
      const boxes = document.querySelectorAll<HTMLInputElement>('.preview-document input[type="checkbox"]');
      expect(boxes.length).toBeGreaterThanOrEqual(3);
      return boxes;
    });
    expect(document.querySelector(".doc-frontmatter")).toBeTruthy();
    expect(document.querySelector(".md-alert")).toBeTruthy();

    // Toggle unchecked task item directly from Preview -> marks file dirty & shows Save button
    const unchecked = Array.from(checkboxes).find((box) => !box.checked);
    expect(unchecked).toBeTruthy();
    fireEvent.click(unchecked!);

    const saveBtn = await screen.findByRole("button", { name: "保存" });
    fireEvent.click(saveBtn);

    await waitFor(async () => {
      const saved = await client.readFile("w-main", "README.md");
      expect(saved.text).toContain("- [x] Phase 2 mobile shell");
    });

    // Re-open right sidebar if auto-closed on narrow/overlay seat, then open package.json -> JSON Tree view
    if (!screen.queryByRole("treeitem", { name: "package.json" })) {
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);
    }
    const pkgRow = await screen.findByRole("treeitem", { name: "package.json" });
    fireEvent.click(pkgRow);
    const treeBtn = await screen.findByRole("button", { name: "树视图" });
    fireEvent.click(treeBtn);
    await waitFor(() => expect(document.querySelector(".preview-json")).toBeTruthy());

    // Expand data/ -> open metrics.csv -> filter table rows
    if (!screen.queryByRole("treeitem", { name: "data" })) {
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);
    }
    const dataDir = await screen.findByRole("treeitem", { name: "data" });
    fireEvent.click(dataDir);
    const csvRow = await screen.findByRole("treeitem", { name: "metrics.csv" });
    fireEvent.click(csvRow);
    const filterInput = await screen.findByPlaceholderText("筛选单元格…", undefined, { timeout: 4000 });
    fireEvent.change(filterInput, { target: { value: "workbench-ui" } });
    await waitFor(() => {
      const bodyRows = document.querySelectorAll(".preview-grid tbody tr");
      expect(bodyRows.length).toBe(1);
    });

    unmount();
    client.dispose();
  });

  it("shows tactile reload/copy feedback in FileView and removes the inline editor font-size stepper", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const writeText = vi.fn(async () => {});
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const originalExecCommand = document.execCommand;
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open package.json (opens directly in SourcePreview).
      const toggleRight = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
      expect(toggleRight).toBeTruthy();
      fireEvent.click(toggleRight!);
      const pkgRow = await screen.findByRole("treeitem", { name: "package.json" });
      fireEvent.click(pkgRow);

      // SourcePreview mounts without any inline font-size stepper and honors Settings --editor-font-size.
      const sourceHost = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".preview-source");
        expect(el).toBeTruthy();
        return el!;
      });
      expect(document.querySelector(".preview-font-step")).toBeNull();
      expect(
        screen.queryByRole("button", { name: /缩小字号|增大字号|Decrease font size|Increase font size/i }),
      ).toBeNull();
      expect(sourceHost.style.getPropertyValue("--editor-font-size")).toBe("13px");

      // Clicking the file name copies only the file name, morphs to checkmark, and shows ok toast.
      const nameBtn = document.querySelector<HTMLButtonElement>(".fv-head .fv-name-btn");
      expect(nameBtn).toBeTruthy();
      expect(nameBtn?.getAttribute("data-tip")).toBe("复制文件名");
      fireEvent.click(nameBtn!);
      await waitFor(() => expect(nameBtn?.getAttribute("data-copied")).toBe("true"));
      expect(writeText).toHaveBeenCalledWith("package.json");
      expect(nameBtn?.getAttribute("data-tip")).toBe("已复制文件名");
      await waitFor(() => {
        const okTexts = Array.from(document.querySelectorAll(".toast.ok")).map((el) => el.textContent ?? "");
        expect(okTexts.some((txt) => txt.includes("已复制文件名"))).toBe(true);
      });

      const openFileMenu = () => {
        const btn = document.querySelector<HTMLButtonElement>('.file-preview .fv-head button[aria-label="文件操作"]');
        expect(btn).toBeTruthy();
        fireEvent.click(btn!);
      };

      const openCopyPath = async () => {
        openFileMenu();
        expect(await screen.findByRole("menuitem", { name: "复制完整路径" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "复制文件名" })).toBeNull();
        expect(await screen.findByRole("menuitem", { name: "复制 ramulus:// URI" })).toBeTruthy();
        fireEvent.click(await screen.findByRole("menuitem", { name: "复制相对路径" }));
      };

      // Copy path via the unified overflow menu copies via Clipboard API and shows ok toast.
      await openCopyPath();
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("package.json"));
      await waitFor(() => {
        const okTexts = Array.from(document.querySelectorAll(".toast.ok")).map((el) => el.textContent ?? "");
        expect(okTexts.some((txt) => txt.includes("已复制路径"))).toBe(true);
      });

      // Reload via the unified overflow menu refetches and confirms with ok toast.
      openFileMenu();
      fireEvent.click(await screen.findByRole("menuitem", { name: "重新读取" }));
      await waitFor(() => {
        const okTexts = Array.from(document.querySelectorAll(".toast.ok")).map((el) => el.textContent ?? "");
        expect(okTexts.some((txt) => txt.includes("已重新读取 package.json"))).toBe(true);
      });

      // If readFile fails on reload, surfaces honest error bar.
      const readSpy = vi.spyOn(client, "readFile").mockRejectedValueOnce(new Error("disk busy"));
      openFileMenu();
      fireEvent.click(await screen.findByRole("menuitem", { name: "重新读取" }));
      await waitFor(() => expect(document.querySelector(".preview-error-bar")?.textContent).toContain("disk busy"));
      readSpy.mockRestore();

      // If Clipboard API rejects (e.g. non-secure origin), execCommand fallback still copies and succeeds.
      writeText.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
      execCommand.mockReturnValueOnce(true);
      await openCopyPath();
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));

      // If both Clipboard API and execCommand fail, shows honest error toast.
      writeText.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
      execCommand.mockReturnValueOnce(false);
      await openCopyPath();
      await waitFor(() => {
        const errTexts = Array.from(document.querySelectorAll(".toast.err")).map((el) => el.textContent ?? "");
        expect(errTexts.some((txt) => txt.includes("复制失败"))).toBe(true);
      });
    } finally {
      unmount();
      client.dispose();
      Object.defineProperty(navigator, "clipboard", {
        value: originalClipboard,
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: originalExecCommand,
        configurable: true,
      });
    }
  });
});

function createMinimalShellApi(): ShellApi {
  return {
    overlays: {
      toast: vi.fn(),
      menu: vi.fn(),
      confirm: vi.fn(async () => true),
      dialog: vi.fn(),
      formDialog: vi.fn(),
      closeAll: vi.fn(),
    },
  } as unknown as ShellApi;
}

describe("performance & virtualization regressions", () => {
  it.each(["json", "csv"])("restores a virtual %s preview independently of the editor and file revisions", (kind) => {
    const shell = createMinimalShellApi();
    const file = { ws: "w-main", path: `data.${kind}`, version: "one" };
    const source = { scrollTop: 321, cursorOffset: 17 };
    setFileViewState(file.ws, file.path, source);
    const rows = Array.from({ length: 200 }, (_, i) => [String(i), "example"]);
    const open = (version: string) => {
      const view = render(
        <I18nProvider i18n={createI18n("en")}>
          <ShellContext.Provider value={shell}>
            <PreviewFileContext.Provider value={{ ...file, version }}>
              {kind === "json" ? (
                <JsonPreview text={JSON.stringify(rows)} />
              ) : (
                <TablePreview sheets={[{ name: "Data", rows, columns: 2, limited: false }]} />
              )}
            </PreviewFileContext.Provider>
          </ShellContext.Provider>
        </I18nProvider>,
      );
      return { ...view, scroller: view.container.querySelector<HTMLElement>(".preview-scroll")! };
    };
    const first = open("one");
    first.scroller.scrollTop = 2350;
    first.scroller.scrollLeft = 48;
    fireEvent.scroll(first.scroller);
    first.unmount();
    expect(getFileViewState(file.ws, file.path)).toMatchObject(source);
    const restored = open("one");
    expect(restored.scroller.scrollTop).toBe(2350);
    expect(restored.scroller.scrollLeft).toBe(48);
    restored.unmount();
    expect(open("two").scroller.scrollTop).toBe(0);
  });

  it("locates a late Markdown section without reading every heading on scroll", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const host = createHostStore(client);
    const ui = createUiStore(null);
    const html = Array.from({ length: 170 }, (_, i) => `<h2>Section ${i}</h2>`).join("");
    const { container, unmount } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <HostProvider store={host}>
            <ShellContext.Provider value={{ ...createMinimalShellApi(), host, ui }}>
              <PreviewFileContext.Provider value={{ ws: "w-main", path: "Notes.md", version: "one" }}>
                <DocumentPreview html={html} ws="w-main" path="Notes.md" canSendSelection={false} />
              </PreviewFileContext.Provider>
            </ShellContext.Provider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    try {
      let reads = 0;
      container.querySelectorAll(".doc-content-body h2").forEach((heading) => {
        Object.defineProperty(heading, "offsetTop", {
          get: () => {
            reads++;
            return Number(heading.textContent?.split(" ")[1]) * 100;
          },
        });
      });
      fireEvent.click(container.querySelector(".preview-tools button[aria-pressed]")!);
      const scroller = container.querySelector<HTMLElement>(".doc-scroll")!;
      reads = 0;
      scroller.scrollTop = 16536;
      fireEvent.scroll(scroller);
      await waitFor(() => expect(container.querySelector(".doc-toc [aria-current]")?.textContent).toBe("Section 166"));
      expect(reads).toBeLessThanOrEqual(8);
      unmount();
      expect(getFileViewState("w-main", "Notes.md")?.preview).toMatchObject({
        top: 16536,
        section: { offset: 64 },
      });
    } finally {
      cleanup();
      host.stop();
      client.dispose();
    }
  });

  it("isolates per-file session subscriptions so editing file A never re-renders file B", () => {
    hydrateFileSession("w-main", {
      path: "src/a.ts",
      text: "const a = 1;\n",
      version: "v1",
      size: 13,
      truncated: false,
    });
    hydrateFileSession("w-main", {
      path: "src/b.ts",
      text: "const b = 1;\n",
      version: "v1",
      size: 13,
      truncated: false,
    });

    let rendersA = 0;
    let rendersB = 0;
    function SubA() {
      rendersA++;
      const s = useFileSession("w-main", "src/a.ts");
      return <div data-testid="a">{s?.draftText}</div>;
    }
    function SubB() {
      rendersB++;
      const s = useFileSession("w-main", "src/b.ts");
      return <div data-testid="b">{s?.draftText}</div>;
    }

    render(
      <>
        <SubA />
        <SubB />
      </>,
    );
    expect(rendersA).toBe(1);
    expect(rendersB).toBe(1);

    act(() => {
      setFileDraft("w-main", "src/a.ts", "const a = 2;\n");
      setFileDraft("w-main", "src/a.ts", "const a = 3;\n");
      setFileDraft("w-main", "src/a.ts", "const a = 4;\n");
    });

    expect(rendersA).toBeGreaterThan(1);
    expect(rendersB).toBe(1);
    expect(screen.getByTestId("a").textContent).toBe("const a = 4;\n");
  });

  it("merges Lezer syntax highlighting with inline word-diff marks and escapes HTML safely", async () => {
    const support = await loadLanguageForPath("demo.ts");
    expect(support).not.toBeNull();
    const text = 'const tag = "<script>alert(1)</script>";';
    const html = highlightDiffLineHtml(text, "demo.ts", support, [
      { text: 'const tag = "', changed: false },
      { text: "<script>alert(1)</script>", changed: true },
      { text: '";', changed: false },
    ]);
    expect(html).toContain('<mark class="diff-inline-mark">');
    expect(html).toContain("tok-keyword");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("parses alias-equivalent blocks once and evicts cold diff tokens under a dense workload", async () => {
    const support = await loadLanguageForPath("audit.ts");
    if (!support) throw new Error("TypeScript grammar failed to load");
    const parse = vi.spyOn(support.language.parser, "parse");
    const diff = (line: string) => highlightDiffLineHtml(line, "ts", support, [{ text: line, changed: true }]);
    try {
      const source = "const auditBlock = 42;";
      const [first, second] = await Promise.all([
        highlightCodeToHtml(source, "ts"),
        highlightCodeToHtml(source, "typescript"),
      ]);
      expect(first).toContain("tok-keyword");
      expect(second).toBe(first);
      expect(parse).toHaveBeenCalledTimes(1);

      const hot = "const auditHot = 1;";
      const cold = "const auditCold = 2;";
      diff(hot);
      diff(cold);
      for (let row = 0; row < 128; row++) {
        diff(`const audit${row} = ${"a+".repeat(200)}z;`);
        diff(hot);
      }
      expect(parse).toHaveBeenCalledTimes(131);
      diff(cold);
      expect(parse).toHaveBeenCalledTimes(132);
    } finally {
      parse.mockRestore();
    }
  });

  it("lets the standalone JSON preview jump to a syntax error line", () => {
    const jump = vi.fn();
    render(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={createMinimalShellApi()}>
          <JsonPreview text={'{\n"a": 1,\n}'} onJumpToLine={jump} />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to line 3" }));
    expect(jump).toHaveBeenCalledWith(3);
  });

  it("keeps a nested JSON branch in place when expanding into a virtual tree", () => {
    const config = { ...Array.from({ length: 38 }, (_, i) => i), nested: Array.from({ length: 45 }, (_, i) => i) };
    render(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={createMinimalShellApi()}>
          <JsonPreview text={JSON.stringify({ config })} />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    const list = screen.getByRole("tree");
    expect(list.querySelector(".json-virt-canvas")).toBeNull();
    list.scrollTop = 640;
    const toggle = screen.getByRole("button", { name: /nested:/ });
    toggle.focus();
    fireEvent.click(toggle);
    expect(list.querySelector(".json-virt-canvas")).toBeTruthy();
    expect(list.scrollTop).toBe(640);
    expect(document.activeElement).toBe(toggle);
    fireEvent.keyDown(toggle, { key: "ArrowLeft" });
    expect(list.querySelector(".json-virt-canvas")).toBeNull();
    expect(list.scrollTop).toBe(640);
  });

  it("keeps both grid offsets when a sheet grows beyond the row and column thresholds", () => {
    const shell = createMinimalShellApi();
    const grid = (size: number) => (
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <TablePreview
            sheets={[
              {
                name: "Data",
                rows: Array.from({ length: size }, () => Array<string>(size).fill("a")),
                columns: size,
                limited: false,
              },
            ]}
          />
        </ShellContext.Provider>
      </I18nProvider>
    );
    const { rerender } = render(grid(24));
    const list = document.querySelector<HTMLElement>(".preview-grid")!;
    list.scrollTop = 175;
    list.scrollLeft = 375;
    rerender(grid(65));
    expect(list.scrollTop).toBe(175);
    expect(list.scrollLeft).toBe(375);
  });

  it("virtualizes large JSON trees (>100 nodes), updates match counts, and populates JSONPath inspector", async () => {
    const i18n = createI18n("en");
    const shell = createMinimalShellApi();
    const big: Record<string, number> = {};
    for (let i = 0; i < 180; i++) big[`metric_${i}`] = i * 10;

    render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <JsonPreview text={JSON.stringify(big)} />
        </ShellContext.Provider>
      </I18nProvider>,
    );

    const renderedRows = document.querySelectorAll(".json-row");
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(100);
    expect(document.querySelector(".json-virt-canvas")).toBeTruthy();

    const firstLeaf = document.querySelector<HTMLElement>(".json-leaf-main")?.closest<HTMLElement>(".json-row");
    expect(firstLeaf).toBeTruthy();
    fireEvent.click(firstLeaf!);
    expect(document.querySelector(".json-inspector-bar")).toBeNull();
    expect(firstLeaf?.getAttribute("data-selected")).toBe("true");
    // Standalone overflow menu exposes Copy path for the selected JSON node.
    const menuSpy = vi.spyOn(shell.overlays, "menu");
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const menuItems = (menuSpy.mock.calls.at(-1)?.[1] ?? []) as Array<{ label?: string; sub?: string }>;
    expect(menuItems.some((item) => item.sub?.includes("$.metric_"))).toBe(true);

    const filterInput = screen.getByPlaceholderText("Filter keys or values…");
    fireEvent.change(filterInput, { target: { value: "metric_175" } });
    await waitFor(() => {
      const rows = document.querySelectorAll(".json-row");
      expect(rows.length).toBeLessThanOrEqual(4);
      expect(document.body.textContent).toContain("metric_175");
    });
  });

  it("virtualizes large spreadsheets (>100 rows), computes numeric column stats, and shows empty filter state", async () => {
    const i18n = createI18n("en");
    const shell = createMinimalShellApi();
    const rows: (string | number)[][] = [["item", "latency_ms"]];
    for (let i = 1; i <= 150; i++) rows.push([`pkg-${i}`, i * 2]);

    render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <TablePreview sheets={[{ name: "Perf", rows, columns: 2, limited: false }]} />
        </ShellContext.Provider>
      </I18nProvider>,
    );

    const initialTrs = document.querySelectorAll(".preview-grid tbody tr");
    expect(initialTrs.length).toBeLessThan(90);
    expect(document.querySelector(".preview-grid-spacer")).toBeTruthy();

    const grid = document.querySelector<HTMLElement>(".preview-grid")!;
    const body = grid.querySelector("tbody")!;
    const secondCol = grid.querySelectorAll<HTMLElement>(".preview-col-th")[1]!;
    const secondCell = body.querySelector<HTMLElement>("td:nth-child(3)")!;
    const start = grid.querySelectorAll("col")[1]!.style.width;
    expect(secondCol.style.getPropertyValue("--column-start")).toBe(start);
    expect(secondCell.style.getPropertyValue("--column-start")).toBe(start);
    grid.scrollLeft = 50;
    fireEvent.scroll(grid);
    expect(grid.hasAttribute("data-scrolled-x")).toBe(true);
    expect(grid.style.getPropertyValue("--grid-scroll-x")).toBe("50px");
    expect(body.style.clipPath).toBe("");
    grid.scrollTop = 36;
    fireEvent.scroll(grid);
    expect(body.style.clipPath).toBe("inset(36px 0 0)");
    grid.scrollLeft = 0;
    fireEvent.scroll(grid);
    expect(grid.hasAttribute("data-scrolled-x")).toBe(false);
    expect(body.style.clipPath).toBe("inset(36px 0 0)");
    grid.scrollTop = 0;
    fireEvent.scroll(grid);
    expect(body.style.clipPath).toBe("");

    // Select a cell in numeric column B -> bottom status bar displays Count / Sum / Avg / Min / Max.
    const numCell = document.querySelector<HTMLButtonElement>('.preview-grid td[data-number="true"] .preview-cell-btn');
    expect(numCell).toBeTruthy();
    fireEvent.click(numCell!);
    await waitFor(() => {
      const footer = document.querySelector(".table-status")?.textContent ?? "";
      expect(footer).toContain("latency_ms");
      expect(footer).toContain("150 numeric");
      expect(footer).toContain("Sum");
    });

    // Unmatched filter shows empty filter message with Clear filter button.
    const filterInput = screen.getByPlaceholderText("Filter cells…");
    fireEvent.change(filterInput, { target: { value: "no-such-row-xyz" } });
    const clearBtn = await screen.findByRole("button", { name: "Clear filter" });
    fireEvent.click(clearBtn);
    await waitFor(() => expect(document.querySelectorAll(".preview-grid tbody tr").length).toBeGreaterThan(5));
  });

  it("virtualizes multi-hunk diffs, collapses hunks, supports split layout, and highlights search matches", async ({
    onTestFinished,
  }) => {
    const i18n = createI18n("en");
    const hunkLines = Array.from({ length: 45 }, (_, i) =>
      i % 5 === 0
        ? `-const oldVal${i} = ${i};`
        : i % 5 === 1
          ? `+const newVal${i} = ${i + 100};`
          : ` const keep${i} = ${i};`,
    ).join("\n");
    const patch = [
      "diff --git a/src/perf.ts b/src/perf.ts",
      "@@ -1,45 +1,45 @@ export function alpha() {",
      hunkLines,
      "@@ -100,45 +100,46 @@ export function beta() {",
      hunkLines,
      `+${"x".repeat(120)}`,
    ].join("\n");
    const parsed = parseUnifiedDiff(patch);
    const onMatchesChange = vi.fn();
    const ui = createUiStore(null);
    const { fontSize, lineHeight } = ui.getState().prefs.editor;
    // Give remounted diff rows the same metrics as their first render in happy-dom.
    const metrics = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains("is-hunk")) return 48;
      if (this.classList.contains("is-collapsed")) return 30;
      return this.classList.contains("diff-virt-item") ? Math.max(20, Math.round(fontSize * lineHeight)) : 0;
    });
    onTestFinished(() => metrics.mockRestore());
    function DiffHarness({ layout, wrap = false }: { layout: "unified" | "split"; wrap?: boolean }) {
      const scrollEl = useRef<HTMLDivElement>(null);
      return (
        <div className="change-diff" ref={scrollEl} data-wrap={wrap || undefined}>
          <VirtualizedDiff
            parsed={parsed}
            path="src/perf.ts"
            layout={layout}
            wrap={wrap}
            scrollRef={scrollEl}
            searchQuery="newVal1"
            activeMatchIndex={0}
            onSearchMatchesChange={onMatchesChange}
            onOpenLine={vi.fn()}
            truncatedLabel="truncated"
          />
        </div>
      );
    }

    const view = (layout: "unified" | "split", wrap = false, hidden = false) => (
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <TabVisibilityContext.Provider value={hidden}>
            <DiffHarness layout={layout} wrap={wrap} />
          </TabVisibilityContext.Provider>
        </UiContext.Provider>
      </I18nProvider>
    );
    const { rerender } = render(view("unified"));
    const lineWidth = () =>
      document.querySelector<HTMLElement>(".diff-virt-canvas")?.style.getPropertyValue("--diff-line-width");
    expect(lineWidth()).toBe("120ch");
    expect(document.querySelectorAll(".diff-virt-item").length).toBeLessThan(85);
    await waitFor(() => expect(onMatchesChange).toHaveBeenCalled());
    expect((onMatchesChange.mock.calls.at(-1)?.[0] as number[] | undefined)?.length).toBeGreaterThan(0);

    // Collapse first hunk -> collapsed summary bar appears.
    const collapseBtn = document.querySelector<HTMLButtonElement>(".diff-hunk-toggle");
    expect(collapseBtn).toBeTruthy();
    fireEvent.click(collapseBtn!);
    expect(document.querySelector(".diff-collapsed-bar")).toBeTruthy();
    expect(document.querySelector(".diff-virt-canvas")).toBeTruthy();
    const scroller = document.querySelector<HTMLElement>(".change-diff")!;
    scroller.scrollTop = 120;
    fireEvent.scroll(scroller);

    // Expand again so the split view stays virtualized. The longest line is
    // offscreen on the right, and it should only widen unwrapped rows.
    fireEvent.click(document.querySelector<HTMLButtonElement>(".diff-collapsed-bar")!);
    expect(scroller.scrollTop).toBe(120);
    const canvas = document.querySelector<HTMLElement>(".diff-virt-canvas")!;
    const height = canvas.style.height;
    const firstRow = canvas.firstElementChild;
    expect(firstRow).not.toBeNull();
    rerender(view("unified", false, true));
    expect(canvas.style.height).toBe(height);
    expect(canvas.firstElementChild).toBe(firstRow);
    rerender(view("unified"));
    expect(scroller.scrollTop).toBe(120);
    expect(canvas.firstElementChild).toBe(firstRow);
    // A final trackpad delta can arrive without its scroll event.
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 420 });
    scroller.scrollTop = 77;
    rerender(view("unified", false, true));
    rerender(view("unified"));
    expect(scroller.scrollTop).toBe(77);
    rerender(view("split"));
    expect(document.querySelector(".diff-split-row")).toBeTruthy();
    expect(lineWidth()).toBe("120ch");
    rerender(view("split", true));
    expect(lineWidth()).toBe("");
  });

  it("parses KaTeX block and inline math while ignoring currency literals in Markdown", () => {
    const parsed = parseMarkdownDocument(
      "Price is $5 or $10.\n\nInline $E = mc^2$ works.\n\n$$\n\\int_0^1 x^2\\,dx\n$$\n",
    );
    expect(parsed.html).toContain('class="doc-math-inline"');
    expect(parsed.html).toContain('class="doc-math-block"');
    expect(parsed.html).toContain("Price is $5 or $10.");
    // Identical input hits the LRU parse cache.
    expect(
      parseMarkdownDocument("Price is $5 or $10.\n\nInline $E = mc^2$ works.\n\n$$\n\\int_0^1 x^2\\,dx\n$$\n"),
    ).toBe(parsed);
  });

  it("pauses only the covered half of a preview and both halves in an inactive tab", () => {
    const locale = createI18n("en");
    function Child() {
      return <span data-hidden={useTabHidden()} />;
    }
    const view = (layout: "primary" | "secondary" | "split", hidden = false) => (
      <I18nProvider i18n={locale}>
        <TabVisibilityContext.Provider value={hidden}>
          <PreviewSplit layout={layout} primary={<Child />} secondary={<Child />} />
        </TabVisibilityContext.Provider>
      </I18nProvider>
    );
    const { container, rerender } = render(view("primary"));
    const states = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-hidden]"), (el) => el.dataset.hidden);
    expect(states()).toEqual(["false", "true"]);
    rerender(view("secondary"));
    expect(states()).toEqual(["true", "false"]);
    rerender(view("split", true));
    expect(states()).toEqual(["true", "true"]);
    rerender(view("split"));
    expect(states()).toEqual(["false", "false"]);
  });

  it("keeps SourcePreview mounted across Preview / Split / Source mode switches without losing editor DOM", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);
      fireEvent.click(await screen.findByRole("treeitem", { name: "README.md" }));
      await waitFor(() => expect(document.querySelector(".preview-document")).toBeTruthy());
      // Opening in Preview defers CodeMirror mount until Split or Source is visited.
      expect(document.querySelector(".preview-source")).toBeNull();

      // Switch to Source -> mounts CodeMirror inside the primary pane.
      fireEvent.click(screen.getByRole("button", { name: "源码" }));
      const editorHost = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".preview-source");
        expect(el).toBeTruthy();
        return el!;
      });

      const scroller = editorHost.querySelector<HTMLElement>(".cm-scroller")!;
      const gutter = scroller.querySelector<HTMLElement>(".cm-gutters")!;
      const content = scroller.querySelector<HTMLElement>(".cm-content")!;
      // happy-dom has no text geometry, so supply the rectangle drawSelection would paint.
      const editor = scroller.closest<HTMLElement>(".cm-editor")!;
      const marker = document.createElement("div");
      marker.className = "cm-selectionBackground";
      scroller.querySelector(".cm-selectionLayer")!.append(marker);
      editor.style.setProperty("--text-selection-bg", "rgb(69, 92, 124)");
      editor.classList.add("cm-focused");
      expect(getComputedStyle(marker).backgroundColor).toBe("rgb(69, 92, 124)");
      editor.classList.remove("cm-focused");
      marker.remove();
      expect(getComputedStyle(gutter).backgroundColor).toBe("transparent");
      scroller.scrollTop = 40;
      fireEvent.scroll(scroller);
      expect(scroller.hasAttribute("data-scrolled-x")).toBe(false);
      scroller.scrollLeft = 80;
      fireEvent.scroll(scroller);
      expect(scroller.hasAttribute("data-scrolled-x")).toBe(true);
      expect(getComputedStyle(gutter).backgroundColor).toBe("transparent");
      expect(getComputedStyle(content).clipPath).toBe("inset(0 0 0 80px)");
      scroller.scrollLeft = 24;
      fireEvent.scroll(scroller);
      expect(getComputedStyle(content).clipPath).toBe("inset(0 0 0 24px)");
      scroller.scrollLeft = 0;
      fireEvent.scroll(scroller);
      expect(scroller.hasAttribute("data-scrolled-x")).toBe(false);

      // Switch back to Preview -> keeps the exact same CodeMirror host DOM mounted (hidden via layout).
      fireEvent.click(screen.getByRole("button", { name: "预览" }));
      await waitFor(() =>
        expect(document.querySelector(".preview-split")?.getAttribute("data-layout")).toBe("secondary"),
      );
      expect(document.querySelector(".preview-source")).toBe(editorHost);
    } finally {
      unmount();
      client.dispose();
    }
  });

  it("renders Ramulus custom streaming video & audio players, pauses when tab is hidden, and classifies chat media attachments", () => {
    const i18n = createI18n("en");
    const shell = createMinimalShellApi();
    const { rerender } = render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={false}>
            <MediaPreview
              hasAudioHint
              streamUrl="http://127.0.0.1:4312/media-stream/test-ticket"
              streamSize={4_194_304}
              mime="video/mp4"
              kind="video"
              name="demo.mp4"
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>,
    );

    const video = document.querySelector<HTMLVideoElement>("video.preview-video-el");
    expect(video).toBeTruthy();
    expect(video?.getAttribute("src")).toBe("http://127.0.0.1:4312/media-stream/test-ticket");
    expect(video?.hasAttribute("controls")).toBe(false);
    expect(document.querySelector(".preview-video-hud")).toBeTruthy();
    expect(document.querySelector(".preview-tools")).toBeNull();

    // Simulate playing video and verify hiding the tab calls pause().
    const pauseSpy = vi.spyOn(video!, "pause").mockImplementation(() => {});
    Object.defineProperty(video!, "paused", { value: false, configurable: true });
    rerender(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={true}>
            <MediaPreview
              hasAudioHint
              streamUrl="http://127.0.0.1:4312/media-stream/test-ticket"
              streamSize={4_194_304}
              mime="video/mp4"
              kind="video"
              name="demo.mp4"
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(video!, "error", { value: { code: 2 }, configurable: true });
    fireEvent.error(video!);
    expect(document.body.textContent).toContain("Could not read the media");
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();

    // Audio player renders custom Ramulus acoustic card.
    cleanup();
    render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <MediaPreview
            streamUrl="http://127.0.0.1:4312/media-stream/audio-ticket"
            streamSize={1_048_576}
            mime="audio/mpeg"
            kind="audio"
            name="podcast.mp3"
          />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(document.querySelector(".preview-audio-card")).toBeTruthy();
    expect(document.querySelector(".preview-scrub.is-audio")).toBeTruthy();
    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "error", { value: { code: 1 }, configurable: true });
    fireEvent.error(audio);
    expect(document.querySelector("audio")).toBe(audio);

    // Chat attachment classification routes video/audio/PDF to modal preview.
    const baseAtt = { id: "a1", kind: "file" as const, size: 123, sha256: "a".repeat(64) };
    expect(attachmentPreviewKind({ ...baseAtt, name: "clip.mp4", mime: "video/mp4" })).toBe("video");
    expect(attachmentPreviewKind({ ...baseAtt, name: "note.mp3", mime: "audio/mpeg" })).toBe("audio");
    expect(attachmentPreviewKind({ ...baseAtt, name: "spec.pdf", mime: "application/pdf" })).toBe("pdf");
    expect(attachmentPreviewKind({ ...baseAtt, name: "notes.txt", mime: "text/plain" })).toBeNull();
  });

  it("enforces single-row FileView headers, 2-state Preview/Source default with Split in overflow, floating Ctrl+G goto, and on-demand Table cell bar", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);

      // 1. Markdown opens in Preview by default with strictly 2 mode buttons (no inline Split) and zero second toolbar row
      fireEvent.click(await screen.findByRole("treeitem", { name: "README.md" }));
      await waitFor(() => expect(document.querySelector(".preview-document")).toBeTruthy());
      expect(document.querySelector(".file-preview .preview-tools")).toBeNull();
      const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".preview-mode > button"));
      expect(modeButtons.map((b) => b.textContent)).toEqual(["预览", "源码"]);
      expect(modeButtons[0]?.getAttribute("aria-pressed")).toBe("true");

      // Split mode is folded cleanly inside the overflow menu
      const fileMoreBtn = document.querySelector<HTMLButtonElement>(
        '.file-preview .fv-head button[aria-label="文件操作"]',
      );
      expect(fileMoreBtn).toBeTruthy();
      fireEvent.click(fileMoreBtn!);
      expect(await screen.findByRole("menuitem", { name: "分屏" })).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });

      // Line jump while in Preview switches to Source (NOT Split)
      act(() => requestFileLine("w-main", "README.md", 4));
      await waitFor(() => expect(modeButtons[1]?.getAttribute("aria-pressed")).toBe("true"));
      expect(document.querySelector('.preview-split[data-layout="split"]')).toBeNull();

      // 2. Source editor has zero .editor-status bottom bar and opens floating Ctrl+G overlay on demand
      expect(document.querySelector(".editor-status")).toBeNull();
      expect(document.querySelector(".editor-goto-float")).toBeNull();
      const editor = document.querySelector<HTMLElement>(".source-editor");
      expect(editor).toBeTruthy();
      fireEvent.keyDown(editor!, { key: "g", ctrlKey: true });
      await waitFor(() => expect(document.querySelector(".editor-goto-float")).toBeTruthy());
      const gotoInput = document.querySelector<HTMLInputElement>(".editor-goto-float input");
      expect(gotoInput).toBeTruthy();
      fireEvent.keyDown(gotoInput!, { key: "Escape" });
      await waitFor(() => expect(document.querySelector(".editor-goto-float")).toBeNull());

      // 3. CSV opens in single-row header and hides .preview-cell-bar until a cell is selected
      if (!screen.queryByRole("treeitem", { name: "data" })) {
        fireEvent.click(document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]')!);
      }
      fireEvent.click(await screen.findByRole("treeitem", { name: "data" }));
      fireEvent.click(await screen.findByRole("treeitem", { name: "metrics.csv" }));
      await waitFor(() => expect(document.querySelector(".preview-grid")).toBeTruthy());
      expect(document.querySelector(".file-preview .preview-tools")).toBeNull();
      expect(document.querySelector(".preview-cell-bar")).toBeNull();

      const cellBtn = document.querySelector<HTMLButtonElement>(".preview-grid tbody .preview-cell-btn");
      expect(cellBtn).toBeTruthy();
      fireEvent.click(cellBtn!);
      await waitFor(() => expect(document.querySelector(".preview-cell-bar")).toBeTruthy());
      const closeCellBar = document.querySelector<HTMLButtonElement>('.preview-cell-bar button[aria-label="关闭"]');
      expect(closeCellBar).toBeTruthy();
      fireEvent.click(closeCellBar!);
      await waitFor(() => expect(document.querySelector(".preview-cell-bar")).toBeNull());
    } finally {
      unmount();
      client.dispose();
    }
  });

  it("appends ?download=1 to /media-stream/ URLs in saveClientFile so cross-origin downloads preserve filenames", async () => {
    const { saveClientFile } = await import("../../platform-io.ts");
    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.getAttribute("href") ?? "", download: this.getAttribute("download") ?? "" });
    });
    try {
      await saveClientFile({
        filename: "clip.mp4",
        url: "https://host.tailnet.ts.net/media-stream/abc123",
        mimeType: "video/mp4",
      });
      await saveClientFile({
        filename: "report.pdf",
        url: "/media-stream/def456",
        mimeType: "application/pdf",
      });
      await saveClientFile({
        filename: "already.pdf",
        url: "https://host.tailnet.ts.net/media-stream/xyz789?download=1",
        mimeType: "application/pdf",
      });
      expect(clicked).toEqual([
        { href: "https://host.tailnet.ts.net/media-stream/abc123?download=1", download: "clip.mp4" },
        { href: "/media-stream/def456?download=1", download: "report.pdf" },
        { href: "https://host.tailnet.ts.net/media-stream/xyz789?download=1", download: "already.pdf" },
      ]);
    } finally {
      clickSpy.mockRestore();
    }
  });

  it("starts local Desktop attachment reads at open and cancels a superseded read before the modal mounts", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client);
    const calls: { id: string; signal: AbortSignal }[] = [];
    function Trigger() {
      const media = useMediaPreview()!;
      return (
        <button
          type="button"
          onClick={() => {
            for (const id of ["local-video", "remote-pdf", "local-audio"]) {
              media.open({
                id,
                resourceId: id,
                kind: id === "local-video" ? "video" : id === "local-audio" ? "audio" : "pdf",
                title: id,
                async load(signal) {
                  calls.push({ id, signal });
                  return { kind: "blob", blob: new Blob() };
                },
              });
            }
            media.close();
          }}
        >
          Open and close
        </button>
      );
    }
    try {
      render(
        <HostProvider store={{ ...host, isLocalResource: (id) => !!id?.startsWith("local-") }}>
          <MediaPreviewProvider platform={{ kind: "desktop" }}>
            <Trigger />
          </MediaPreviewProvider>
        </HostProvider>,
      );
      expect(calls).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Open and close" }));
      expect(calls.map(({ id }) => id)).toEqual(["local-video", "local-audio"]);
      expect(calls.every(({ signal }) => signal.aborted)).toBe(true);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("hides unused mute/volume controls on silent videos, honors playback handoff props, and opens the global MediaPreviewProvider modal", async () => {
    const i18n = createI18n("en");
    const shell = createMinimalShellApi();

    // 1. Silent video (`hasAudioHint={false}`) cleanly omits mute button & volume slider while honoring rate/loop/time handoff.
    const { rerender } = render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <MediaPreview
            streamUrl="http://127.0.0.1:4312/media-stream/silent"
            mime="video/mp4"
            kind="video"
            name="silent-demo.mp4"
            hasAudioHint={false}
            initialTime={9}
            initialRate={1.5}
            defaultLoop
          />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    const video = document.querySelector<HTMLVideoElement>("video.preview-video-el")!;
    expect(document.querySelector('button[aria-label="Mute"]')).toBeNull();
    expect(document.querySelector("input.preview-vol-slider")).toBeNull();
    expect(document.querySelector(".preview-hud-pill")?.textContent).toBe("1.5×");
    expect(document.querySelector('button[aria-label="Loop playback"]')?.getAttribute("aria-pressed")).toBe("true");
    Object.defineProperty(video, "duration", { value: 20, configurable: true });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(9);
    expect(document.querySelector(".preview-video-center-play")).toBeNull();
    fireEvent.play(video);
    fireEvent.pause(video);
    expect(document.querySelector(".preview-video-center-play")).toBeNull();
    const seek = document.querySelector<HTMLElement>(".preview-video-hud .preview-scrub")!;
    vi.spyOn(seek, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 26));
    const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    Object.defineProperty(video, "paused", { value: false, configurable: true });
    const writeRate = vi.spyOn(video, "playbackRate", "set");
    fireEvent.pointerMove(seek, { pointerId: 7, pointerType: "mouse", clientX: 50 });
    expect(document.querySelector(".preview-scrub-tip")?.textContent).toBe("0:05");
    expect(document.querySelector(".preview-video-time")?.textContent).toContain("0:09");
    fireEvent.pointerLeave(seek);
    expect(document.querySelector(".preview-scrub-tip")).toBeNull();
    fireEvent.pointerDown(seek, { pointerId: 1, button: 0, clientX: 100 });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".preview-scrub-tip")?.textContent).toBe("0:10");
    fireEvent.pointerMove(seek, { pointerId: 2, clientX: 14 });
    expect(video.currentTime).toBe(9);
    fireEvent.pointerMove(seek, { pointerId: 1, clientX: 120 });
    expect(document.querySelector(".preview-scrub-tip")?.textContent).toBe("0:12");
    fireEvent.timeUpdate(video);
    expect(seek.querySelector<HTMLElement>(".preview-scrub-fill")?.style.width).toBe("60%");
    expect(video.currentTime).toBe(9);
    fireEvent.pointerUp(seek, { pointerId: 1, clientX: 140 });
    expect(video.currentTime).toBe(14);
    expect(writeRate).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(seek, { pointerId: 2, button: 0, clientX: 120 });
    fireEvent.pointerCancel(seek, { pointerId: 2 });
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(seek, { pointerId: 3, button: 0, clientX: 65 });
    fireEvent(window, new Event("blur"));
    fireEvent.pointerUp(seek, { pointerId: 3, clientX: 10 });
    expect(video.currentTime).toBe(14);
    expect(document.querySelector(".preview-scrub-tip")).toBeNull();
    fireEvent.pointerDown(seek, { pointerId: 4, button: 0, clientX: 120 });
    fireEvent.pointerUp(seek, { pointerId: 4, clientX: 250 });
    expect(video.currentTime).toBe(20);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(document.querySelector(".preview-hud-pill")!);
    fireEvent.click(screen.getByRole("button", { name: "1.25×" }));
    expect(video.playbackRate).toBe(1.25);
    expect(document.querySelector(".preview-video-rates")).toBeNull();

    // 2. Video with audio (`hasAudioHint={true}`) shows mute button & volume slider.
    rerender(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <MediaPreview
            streamUrl="http://127.0.0.1:4312/media-stream/with-audio"
            mime="video/mp4"
            kind="video"
            name="audio-demo.mp4"
            hasAudioHint
          />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(document.querySelector('button[aria-label="Mute"]')).toBeTruthy();
    expect(document.querySelector("input.preview-vol-slider")).toBeTruthy();

    // 3. Global MediaPreviewProvider renders a Tier-4 frosted modal with MediaPreview and closes on Escape / View file.
    cleanup();
    await preloadMediaPreviewModal();
    const onOpenFile = vi.fn();
    function Trigger() {
      const media = useMediaPreview();
      return (
        <button
          type="button"
          onClick={() =>
            media?.open({
              id: "test-global-video",
              kind: "video",
              title: "Recorded Flow",
              subtitle: "1440×900 · 30fps",
              streamUrl: "http://127.0.0.1:4312/media-stream/global-demo",
              mime: "video/mp4",
              size: 2_097_152,
              hasAudioHint: false,
              initialRate: 2,
              onOpenFile,
            })
          }
        >
          Open Global Video
        </button>
      );
    }
    render(
      <I18nProvider i18n={i18n}>
        <MediaPreviewProvider>
          <Trigger />
        </MediaPreviewProvider>
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Global Video" }));
    await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeTruthy());
    expect(document.querySelector(".att-preview-title")?.textContent).toBe("Recorded Flow");
    expect(document.querySelector(".att-preview-sub")?.textContent).toContain("1440×900 · 30fps");
    await waitFor(() => expect(document.querySelector("video.preview-video-el")).toBeTruthy());
    expect(document.querySelector('button[aria-label="Mute"]')).toBeNull();
    expect(document.querySelector(".preview-hud-pill")?.textContent).toBe("2×");

    const failedVideo = document.querySelector("video.preview-video-el")!;
    Object.defineProperty(failedVideo, "error", { value: { code: 2 }, configurable: true });
    fireEvent.error(failedVideo);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const retriedVideo = document.querySelector("video.preview-video-el");
    expect(retriedVideo).not.toBe(failedVideo);
    expect(retriedVideo?.getAttribute("src")).toBe("http://127.0.0.1:4312/media-stream/global-demo");

    // A synthetic click without a matching press, or releasing a drag on
    // the backdrop, must not dismiss the newly opened player.
    const backdrop = document.querySelector<HTMLElement>('[data-media-preview-modal="true"]')!;
    fireEvent.click(backdrop);
    fireEvent.pointerDown(retriedVideo!, { button: 0 });
    fireEvent.click(backdrop);
    expect(backdrop.classList.contains("is-closing")).toBe(false);

    // Clicking Open closes modal and triggers callback.
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeNull());

    // Reopen and close via Escape.
    fireEvent.click(screen.getByRole("button", { name: "Open Global Video" }));
    await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeTruthy());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeNull());
  });

  it("renders unknown DocumentPreview alert titles as plain text without HTML injection", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const shell = { ...createMinimalShellApi(), host: store, ui };
    const i18n = createI18n("en");
    const maliciousHtml =
      '<p>Intro</p><div class="md-alert" data-alert="custom"><div class="md-alert-title">&lt;img src=x onerror=alert(1)&gt;</div><p>Body</p></div>';
    const { container, unmount } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <HostProvider store={store}>
            <ShellContext.Provider value={shell}>
              <DocumentPreview html={maliciousHtml} ws="w-main" path="README.md" canSendSelection={false} />
            </ShellContext.Provider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    try {
      await waitFor(() => {
        const titleEl = container.querySelector<HTMLElement>(".md-alert-title");
        expect(titleEl?.dataset.enhanced).toBe("true");
      });
      const titleEl = container.querySelector<HTMLElement>(".md-alert-title");
      expect(titleEl?.querySelector("img")).toBeNull();
      expect(titleEl?.querySelector("span")?.textContent).toBe("<img src=x onerror=alert(1)>");
    } finally {
      unmount();
      store.stop();
      client.dispose();
    }
  });
});
