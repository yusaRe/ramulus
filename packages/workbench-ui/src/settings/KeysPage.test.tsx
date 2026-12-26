import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentLogo } from "../assets.ts";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { NATIVE_EXECUTOR_NAMES } from "../state/executor-names.ts";
import { formatChordText } from "../state/shortcuts.ts";
import { Workbench } from "../Workbench.tsx";
import { NewAgentDraft } from "../workbench/lazy-surfaces.ts";

afterEach(() => cleanup());

function mountWorkbench(storageKey: string | null = null) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const rendered = render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} />);
  return {
    ...rendered,
    dispose() {
      rendered.unmount();
      store.stop();
      client.dispose();
    },
  };
}

async function openShortcutsSettings() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "快捷键" }, { timeout: 4_000 }));
  await vi.dynamicImportSettled();
  await screen.findByRole("heading", { name: "快捷键" }, { timeout: 4_000 });
}

describe("Settings › Keyboard shortcuts", () => {
  it("renders grouped shortcuts, supports rebinding with conflict resolution, and updates live menus and key handling", async () => {
    const app = mountWorkbench();
    try {
      await openShortcutsSettings();

      // Verify grouped sections + collapsible keymap & terminal behavior disclosure
      expect(screen.getByText("键位方案与终端优先级")).toBeTruthy();
      expect(screen.getByText("标签页与窗组")).toBeTruthy();
      expect(screen.getByText("布局与面板")).toBeTruthy();
      expect(screen.getByText("命令与工作区")).toBeTruthy();
      expect(screen.getByText("导航")).toBeTruthy();

      const cmdP = formatChordText("⌘P");
      const shiftCmdO = formatChordText("⇧⌘O");
      const cmdO = formatChordText("⌘O");

      // Capture a new shortcut for "按文件名打开" (default ⌘P -> ⇧⌘O)
      fireEvent.click(screen.getByRole("button", { name: `修改「按文件名打开」的快捷键 ${cmdP}` }));
      expect(screen.getByText("请按键…")).toBeTruthy();

      // Pressing Escape cancels recording without closing Settings
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByText("请按键…")).toBeNull();
      expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();

      // Start recording again, test bare key rejection, then record ⇧⌘O
      fireEvent.click(screen.getByRole("button", { name: `修改「按文件名打开」的快捷键 ${cmdP}` }));
      fireEvent.keyDown(window, { key: "x", code: "KeyX" });
      expect(screen.getByText(/请同时按住 ⌘ 或 Ctrl/)).toBeTruthy();

      fireEvent.keyDown(window, { key: "O", code: "KeyO", ...primaryModifier(), shiftKey: true });
      expect(screen.getByRole("button", { name: `修改「按文件名打开」的快捷键 ${shiftCmdO}` })).toBeTruthy();
      expect(screen.getByText(`已修改 · 默认 ${cmdP}`)).toBeTruthy();

      // Filter by "已修改"
      const dlg = screen.getByRole("dialog", { name: "设置" });
      fireEvent.click(within(dlg).getByRole("button", { name: /已修改/ }));
      expect(within(dlg).getByText("按文件名打开")).toBeTruthy();
      expect(within(dlg).queryByText("命令面板")).toBeNull();
      fireEvent.click(within(dlg).getByRole("button", { name: "全部" }));

      // Assign a conflicting chord to "新建浏览器" (⌘O is owned by 打开文件夹) and resolve by moving it
      fireEvent.click(screen.getByRole("button", { name: `修改「新建浏览器」的快捷键 ${formatChordText("⌥⌘T")}` }));
      fireEvent.keyDown(window, { key: "o", code: "KeyO", ...primaryModifier() });
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("已用于「打开文件夹」");
      fireEvent.click(within(alert).getByRole("button", { name: "移到这里" }));
      expect(screen.getByRole("button", { name: `修改「新建浏览器」的快捷键 ${cmdO}` })).toBeTruthy();
      expect(screen.getByText(`已停用 · 默认 ${cmdO}`)).toBeTruthy();

      // Close settings and verify the `+` create menu reflects BOTH custom bindings
      fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

      fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const menu = await screen.findByRole("menu");
      expect(
        within(menu).getByRole("menuitem", { name: new RegExp(`打开文件.*${shiftCmdO.replace(/[+]/g, "\\+")}`) }),
      ).toBeTruthy();
      expect(
        within(menu).getByRole("menuitem", { name: new RegExp(`浏览器.*${cmdO.replace(/[+]/g, "\\+")}`) }),
      ).toBeTruthy();
      expect(within(menu).queryByRole("menuitem", { name: /打开文件夹/ })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      // The sidebar's folder action lost its binding when the browser took it.
      const projects = within(app.container.querySelector<HTMLElement>(".sb-proj-head")!);
      fireEvent.click(projects.getByRole("button", { name: "新建" }));
      const sidebarMenu = await screen.findByRole("menu");
      expect(within(sidebarMenu).getByRole("menuitem", { name: "打开文件夹" }).textContent).toBe("打开文件夹");
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      // Press the newly bound ⇧⌘O -> opens file palette!
      fireEvent.keyDown(window, { key: "O", code: "KeyO", ...primaryModifier(), shiftKey: true });
      const palInput = await screen.findByPlaceholderText("按文件名打开…");
      expect(palInput).toBeTruthy();
      fireEvent.keyDown(palInput, { key: "Escape" });
      await waitFor(() => expect(screen.queryByPlaceholderText("按文件名打开…")).toBeNull());

      // Old ⌘P should no longer open file palette
      fireEvent.keyDown(window, { key: "p", code: "KeyP", ...primaryModifier() });
      expect(screen.queryByPlaceholderText("按文件名打开…")).toBeNull();

      // Reopen settings and reset all shortcuts
      await openShortcutsSettings();
      fireEvent.click(screen.getByRole("button", { name: "全部恢复默认" }));
      const confirmDlg = await screen.findByRole("dialog", { name: "恢复全部默认快捷键？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "全部恢复默认" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: `修改「按文件名打开」的快捷键 ${cmdP}` })).toBeTruthy(),
      );
      expect(screen.queryByRole("button", { name: "全部恢复默认" })).toBeNull();
    } finally {
      app.dispose();
    }
  }, 15_000);

  it("binds separate Agent drafts and opens the selected runtime without replacing another draft", async () => {
    const app = mountWorkbench();
    try {
      await openShortcutsSettings();
      for (const id of Object.keys(NATIVE_EXECUTOR_NAMES)) {
        const logo = app.container.querySelector(`[data-setting="keys.new-agent-${id}"] img`);
        expect(logo?.getAttribute("src")).toBe(agentLogo(id)?.src);
        expect(logo?.getAttribute("alt")).toBe("");
      }
      expect(app.container.querySelector('[data-setting="keys.new-agent"] img')).toBeNull();
      const key = (letter: string) => ({ key: letter, code: `Key${letter}`, ...primaryModifier(), shiftKey: true });
      for (const [name, letter] of [
        ["Claude Code", "J"],
        ["Codex", "U"],
      ] as const) {
        fireEvent.change(screen.getByRole("textbox", { name: "搜索快捷键" }), { target: { value: name } });
        fireEvent.click(screen.getByRole("button", { name: `为「新建 Agent · ${name}」设置快捷键` }));
        fireEvent.keyDown(window, key(letter));
      }
      fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
      await act(async () => NewAgentDraft.preload());
      const active = () => document.querySelector('[data-tab-panel]:not([aria-hidden="true"]) .newwrap');
      fireEvent.keyDown(window, key("J"));
      await waitFor(() => expect(active()?.querySelector(".chip.prof")?.textContent).toContain("Claude Code"));
      const claude = active()?.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
      expect(claude).toMatch(/^new:/);
      fireEvent.keyDown(window, key("U"));
      await waitFor(() => expect(active()?.querySelector(".chip.prof")?.textContent).toContain("Codex"));
      fireEvent.keyDown(window, key("J"));
      await waitFor(() => expect(active()?.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).toBe(claude));
    } finally {
      app.dispose();
    }
  }, 15_000);

  it("filters shortcuts by action label and chord search query", async () => {
    const app = mountWorkbench();
    try {
      await openShortcutsSettings();
      const input = screen.getByRole("textbox", { name: "搜索快捷键" });

      fireEvent.change(input, { target: { value: "shift+cmd+t" } });
      expect(screen.getByText("新建终端")).toBeTruthy();
      expect(screen.queryByText("命令面板")).toBeNull();

      fireEvent.change(input, { target: { value: "没有这个功能" } });
      expect(screen.getByText("没有匹配「没有这个功能」的快捷键")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "显示全部" }));
      expect(screen.getByText("命令面板")).toBeTruthy();
    } finally {
      app.dispose();
    }
  }, 15_000);
});
