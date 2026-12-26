import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";

afterEach(() => cleanup());

async function openChangesSidebar(fixture = createFixtureClient({ script: false, latencyMs: 0 }), waitForData = true) {
  const store = createHostStore(fixture, { reconnectDelayMs: 50 });
  render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
  await waitFor(() => expect(store.getState().connection).toBe("live"));

  const toggleRight = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
    if (!el) throw new Error("toggle-right button not ready");
    return el;
  });
  if (toggleRight.getAttribute("aria-pressed") !== "true") {
    fireEvent.click(toggleRight);
  }
  const changesTab = await waitFor(() => {
    const el = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-act="rtab"]')).find((btn) =>
      /变更|Changes/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
    );
    if (!el) throw new Error("changes rtab not ready");
    return el;
  });
  fireEvent.click(changesTab);
  if (waitForData) await screen.findByRole("group", { name: /变更范围|Change scope/i }, { timeout: 4000 });
  return { fixture, store };
}

describe("ChangesPanel simplified UX, smart commit, and inline Commits history", () => {
  it("shares an in-flight read with the Files and Changes tabs and reuses the result on a warm switch", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const readChanges = fixture.workspaceChanges.bind(fixture);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(fixture, "workspaceChanges").mockImplementation(async (...args) => {
      await pending;
      return readChanges(...args);
    });
    try {
      const { store } = await openChangesSidebar(fixture, false);
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      release();
      await screen.findByRole("group", { name: /变更范围|Change scope/i }, { timeout: 4000 });
      await waitFor(() => expect(store.getState().changesByWorkspace["w-main"]?.refreshing).toBe(false));
      const tab = (name: RegExp) =>
        screen.getAllByRole("button", { name }).find((button) => button.getAttribute("data-act") === "rtab")!;
      fireEvent.click(tab(/^文件$|^Files$/i));
      fireEvent.click(tab(/^变更$|^Changes$/i));
      expect(screen.getByRole("group", { name: /变更范围|Change scope/i })).toBeTruthy();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      fixture.dispose();
    }
  });

  it("keeps commits visible during paging and discards a superseded page on refresh", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const read = fixture.workspaceCommits!.bind(fixture);
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    vi.spyOn(fixture, "workspaceCommits").mockImplementation(async (ws, opts, current) => {
      const page = await read(ws, opts);
      if (!opts?.skip) return { ...page, hasMore: true };
      signal = current;
      await delayed;
      return { ...page, hasMore: false };
    });
    try {
      await openChangesSidebar(fixture);
      const group = screen.getByRole("group", { name: /变更范围|Change scope/i });
      fireEvent.click(within(group).getByRole("button", { name: /提交|Commits/i }));
      const more = await screen.findByRole("button", { name: /加载更早的提交|Load older commits/i });
      fireEvent.click(more);
      await waitFor(() => expect(more.querySelector(".loading-dots")).toBeTruthy());
      expect(screen.getByRole("button", { name: /feat: simplify workspace changes/i })).toBeTruthy();
      fireEvent.click(document.querySelector(".ctoolbar .ftoolbar-acts button")!);
      expect(signal?.aborted).toBe(true);
      await act(async () => release());
      expect(screen.getByRole("button", { name: /加载更早的提交|Load older commits/i }).hasAttribute("disabled")).toBe(
        false,
      );
    } finally {
      release();
      fixture.dispose();
    }
  });

  it("renders a unified Changes list (no Staged/Unstaged tabs or sections), only Refresh in toolbar, and inline Commits history", async () => {
    const { fixture } = await openChangesSidebar();
    try {
      // 2-way Changes | Commits segmented control (no Unstaged tab).
      const seg = screen.getByRole("group", { name: /变更范围|Change scope/i });
      const segButtons = within(seg).getAllByRole("button");
      expect(segButtons).toHaveLength(2);
      expect(seg.textContent).not.toMatch(/Unstaged|未暂存/i);

      // Single unified list — no Staged / Unstaged collapsible section headers or Worktree delivery strip.
      expect(document.querySelector(".clist")).not.toBeNull();
      expect(document.querySelector(".csec")).toBeNull();
      expect(document.querySelector(".changes-wt-bar")).toBeNull();

      // Toolbar contains ONLY the Refresh button (all 4 extra buttons removed).
      const toolbarActs = document.querySelector<HTMLElement>(".ctoolbar .ftoolbar-acts")!;
      expect(within(toolbarActs).getAllByRole("button")).toHaveLength(1);

      // Filter files narrows results cleanly and highlights matching text.
      const filter = screen.getByRole("textbox", { name: /筛选文件|Filter files/i });
      fireEvent.change(filter, { target: { value: "composer" } });
      await waitFor(() => expect(screen.queryByText("native-core.md")).toBeNull());
      expect(screen.getByText("composer")).toBeTruthy();
      fireEvent.change(filter, { target: { value: "" } });

      // Switch to Commits tab -> shows recent commits, expands a commit to reveal files, and opens a commit diff.
      fireEvent.click(within(seg).getByRole("button", { name: /提交|Commits/i }));
      const commitBtn = await screen.findByRole("button", {
        name: /feat: simplify workspace changes and add commit history/i,
      });
      fireEvent.click(commitBtn);

      const commitFileBtn = await screen.findByRole("button", { name: /ChangesPanel\.tsx/i });
      fireEvent.click(commitFileBtn);

      // DiffView opens in read-only commit diff mode showing the short hash tag.
      await waitFor(() => expect(document.querySelector(".diff-commit-tag")?.textContent).toBe("bf5f6ff"));
    } finally {
      fixture.dispose();
    }
  });

  it("previews untracked images with Git controls and stops showing disk bytes when the index diverges", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const path = "photo.PNG";
    const file = { path, status: "A", additions: null, deletions: null } as const;
    const working = { ...file, area: "unstaged", untracked: true } as const;
    const staged = { ...file, area: "staged" } as const;
    const other = { ...working, path: "readme.txt" };
    const read = vi.spyOn(fixture, "readFilePreview").mockResolvedValue(new Blob(["image"], { type: "image/png" }));
    const changes = vi
      .spyOn(fixture, "workspaceChanges")
      .mockResolvedValue({ branch: "main", files: [working, other] });
    const stage = vi.spyOn(fixture, "stageChanges").mockImplementation(async () => {
      const next = { branch: "main", files: [staged, other] };
      changes.mockResolvedValue(next);
      return next;
    });
    vi.spyOn(fixture, "workspaceDiff").mockImplementation(async (_ws, _path, area) => ({
      patch: area === "staged" ? "Binary files /dev/null and b/photo.PNG differ\n" : null,
    }));
    try {
      const { store } = await openChangesSidebar(fixture);
      const list = vi.spyOn(fixture, "listFiles");
      fireEvent.click(await screen.findByRole("treeitem", { name: /photo.PNG/ }));
      const image = () => document.querySelector('.diff-view [data-media-kind="image"]');
      await waitFor(() => expect(image()).toBeTruthy(), { timeout: 4000 });
      expect(document.querySelectorAll(".diff-view .fv-head")).toHaveLength(1);
      expect(document.querySelector(".diff-file-nav")).toBeTruthy();
      expect(read.mock.calls[0]?.slice(0, 2)).toEqual(["w-main", path]);
      expect(list).not.toHaveBeenCalled();

      fireEvent.click(document.querySelector(".diff-stage-btn")!);
      await waitFor(() => expect(stage).toHaveBeenCalledWith("w-main", [path]));
      await waitFor(() => expect(document.querySelector(".diff-stage-btn")?.textContent).toMatch(/Unstage|取消暂存/));
      await waitFor(() => expect(image()).toBeTruthy());
      expect(read).toHaveBeenCalledOnce();
      act(() =>
        store.primeWorkspaceChanges?.("w-main", {
          branch: "main",
          files: [staged, { ...file, area: "unstaged", status: "M" }],
        }),
      );
      await waitFor(() => expect(document.querySelector(".change-patch")).toBeTruthy());
      expect(image()).toBeNull();
    } finally {
      fixture.dispose();
    }
  });

  it("keeps the badge and rows on the browsed worktree while the active worktree changes", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const readChanges = fixture.workspaceChanges.bind(fixture);
    vi.spyOn(fixture, "workspaceChanges").mockImplementation(async (workspaceId, ...args) =>
      workspaceId === "w-renderer"
        ? {
            branch: "rebuild-desktop-renderer",
            files: [{ path: "sibling-only.ts", area: "unstaged", status: "A", additions: 1, deletions: 0 }],
          }
        : readChanges(workspaceId, ...args),
    );
    try {
      const { store } = await openChangesSidebar(fixture);
      const branchMenu = document.querySelector<HTMLButtonElement>(".rb .rctx-wt-btn");
      if (!branchMenu) throw new Error("Expected worktree picker");
      fireEvent.click(branchMenu);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /渲染器实验/ }));
      await screen.findByText("sibling-only.ts");
      const badge = () => document.querySelector('.hd-right [data-act="rtab"][aria-pressed="true"] .n')?.textContent;
      expect(badge()).toBe("1");
      act(() => {
        store.primeWorkspaceChanges?.("w-main", { branch: "main", files: [] });
      });
      expect(screen.getByText("sibling-only.ts")).toBeTruthy();
      expect(badge()).toBe("1");
    } finally {
      fixture.dispose();
    }
  });

  it("forces fresh load on manual Refresh and auto-refreshes on window focus", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const spy = vi.spyOn(fixture, "workspaceChanges");
    try {
      await openChangesSidebar(fixture);
      const before = spy.mock.calls.length;

      const refreshBtn = screen.getByRole("button", { name: /刷新|Refresh/i });
      fireEvent.click(refreshBtn);
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));
      expect(spy.mock.calls.at(-1)?.[2]).toEqual({ fresh: true });

      const beforeFocus = spy.mock.calls.length;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(beforeFocus));
      vi.restoreAllMocks();
    } finally {
      fixture.dispose();
    }
  });

  it("supports partial selection commit, clearing selection, discarding, and smart direct commit-all", async () => {
    const { fixture } = await openChangesSidebar();
    try {
      // Fixture starts with 2 staged + 5 unstaged = 7 files -> partial selection mode shows Commit (2) & Clear.
      const commitDock = document.querySelector<HTMLElement>(".ccommit")!;
      expect(within(commitDock).getByRole("button", { name: /提交 \(2\)|Commit \(2\)/i })).toBeTruthy();

      // Commit the 2 selected files first -> 5 unstaged files remain, switching cleanly to direct commit mode.
      const commitBox = screen.getByRole("textbox", { name: /输入提交说明|Commit message/i });
      fireEvent.change(commitBox, { target: { value: "Partial commit of staged files" } });
      fireEvent.click(within(commitDock).getByRole("button", { name: /提交 \(2\)|Commit \(2\)/i }));

      await waitFor(() => expect(within(commitDock).getByRole("button", { name: /^提交$|^Commit$/i })).toBeTruthy());

      // Discard one file through the confirmation alert -> 4 files left.
      const discardOneBtn = within(document.querySelector<HTMLElement>(".clist")!).getAllByRole("button", {
        name: /^放弃变更$|^Discard changes$/i,
      })[0]!;
      fireEvent.click(discardOneBtn);
      const confirmDlg = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".dlg.confirm");
        if (!el) throw new Error("confirm dialog not open");
        return el;
      });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: /^放弃变更$|^Discard$/i }));
      await waitFor(() => {
        const seg = screen.getByRole("group", { name: /变更范围|Change scope/i });
        expect(within(seg).getByRole("button", { name: /变更.*4|Changes.*4/i })).toBeTruthy();
      });

      // Smart direct commit: with 0 files manually selected, typing a message enables Commit immediately (no Stage all step!).
      const directCommitBtn = within(commitDock).getByRole("button", { name: /^提交$|^Commit$/i }) as HTMLButtonElement;
      expect(directCommitBtn.disabled).toBe(true);
      fireEvent.change(commitBox, { target: { value: "Direct commit all remaining changes" } });
      await waitFor(() => expect(directCommitBtn.disabled).toBe(false));
      fireEvent.click(directCommitBtn);

      // Working tree becomes clean and newly created commit appears in Commits tab!
      await waitFor(() => expect(screen.getAllByText(/工作区干净|Working tree clean/i).length).toBeGreaterThan(0));
      const seg = screen.getByRole("group", { name: /变更范围|Change scope/i });
      fireEvent.click(within(seg).getByRole("button", { name: /提交|Commits/i }));
      expect(await screen.findByText("Direct commit all remaining changes")).toBeTruthy();
    } finally {
      fixture.dispose();
    }
  });
});
