// @vitest-environment happy-dom
import type { Agent, BrowserSession, ComputerSession, ExecutorInfo, Project, Workspace } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import {
  agentMenuItems,
  browserSessionMenuItems,
  computerSessionMenuItems,
  projectMenuItems,
  terminalMenuItems,
  workspaceMenuItems,
} from "../workbench/actions.tsx";
import { foldSubmenu, MenuBody, type MenuItem, normalizeMenuItems } from "./overlays.tsx";

afterEach(cleanup);

function actionableCount(items: readonly MenuItem[]): number {
  return items.filter((item) => !item.sep && !item.group).length;
}

function sampleExecutor(): ExecutorInfo {
  return {
    id: "codex",
    kind: "external",
    name: "Codex",
    protocol: "codex",
    readiness: {
      status: "ready",
      version: "1.0.0",
      binary: "/usr/local/bin/codex",
      message: null,
      loginCommand: null,
      models: [],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: true,
      forkFromTurn: true,
      modelCatalog: true,
      compact: true,
      review: true,
      imageInput: true,
    },
  };
}

function sampleWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "w-1",
    projectId: "p-1",
    hostId: "local",
    name: "ramulus",
    path: "/repo/ramulus",
    branch: "feat/menus",
    primary: false,
    worktree: true,
    git: {
      gitCommonDir: "/repo/ramulus/.git",
      repoKey: "repo-1",
      primaryPath: "/repo/ramulus",
      headCommit: "abc1234",
      detached: false,
    },
    role: null,
    archived: false,
    unavailable: null,
    createdAt: 1,
    ...overrides,
  };
}

function sampleAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-1",
    workspaceId: "w-1",
    title: "Refine overflow menus",
    executor: "codex",
    model: "gpt-5.4",
    effort: "medium",
    permissionMode: "ask",
    state: "idle",
    attention: null,
    unread: false,
    pinned: false,
    archived: false,
    parentId: null,
    forkOf: null,
    forkMode: null,
    profile: null,
    suite: null,
    coordinationId: null,
    assignmentId: null,
    nativeSubagent: null,
    nativeRef: { executor: "codex", nativeId: "sess-1" },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeFakeApi(opts?: {
  agents?: Agent[];
  workspaces?: Workspace[];
  companionNames?: string[];
  writeClipboardText?: (text: string) => Promise<void>;
  revealPath?: ((path: string) => void) | undefined;
}) {
  const i18n = createI18n("zh-CN");
  const agents = opts?.agents ?? [sampleAgent()];
  const workspaces = opts?.workspaces ?? [
    sampleWorkspace({ id: "w-main", name: "main", branch: "main", primary: true, worktree: false }),
    sampleWorkspace(),
  ];
  return {
    t: i18n.t,
    host: {
      getState: () => ({
        agents,
        workspaces,
        companions: opts?.companionNames?.map((name) => ({ name, companionId: name, hostId: "local" })),
        runs: [],
        schedules: [],
        executors: [sampleExecutor()],
        assignments: [],
      }),
      client: {
        worktreeDiff: vi.fn(),
        worktreeCheckConflicts: vi.fn(),
      },
      isLocalWorkspace: () => true,
    },
    ui: {
      getState: () => ({
        prefs: { shortcuts: {}, sidebarOrder: { agents: {} } },
        terms: { t1: { workspaceId: "w-1", title: null, terminalId: "pty-1" } },
      }),
    },
    platform: {
      kind: "desktop",
      device: { writeClipboardText: opts?.writeClipboardText },
      ...(opts && "revealPath" in opts ? { revealPath: opts.revealPath } : { revealPath: vi.fn() }),
    },
    actions: {
      newAgent: vi.fn(),
      newTerminal: vi.fn(),
    },
    overlays: { toast: vi.fn(), menu: vi.fn(), confirm: vi.fn() },
    openTab: vi.fn(),
  } as unknown as Parameters<typeof agentMenuItems>[0];
}

describe("Menu normalization and scenario-based condensation", () => {
  it("strips leading, trailing, and duplicate separators and avoids 1-item submenus", () => {
    const normalized = normalizeMenuItems([
      { sep: true },
      { label: "One" },
      { sep: true },
      { sep: true },
      { label: "Two" },
      { sep: true },
    ]);
    expect(normalized.map((it) => (it.sep ? "|" : it.label))).toEqual(["One", "|", "Two"]);

    expect(foldSubmenu("Group", "more", [{ sep: true }])).toEqual([]);
    expect(foldSubmenu("Group", "more", [{ label: "Sole" }])).toEqual([{ label: "Sole" }]);
    const folded = foldSubmenu("Group", "more", [{ label: "A" }, { label: "B" }]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.label).toBe("Group");
    expect(Array.isArray(folded[0]?.submenu) ? folded[0].submenu : []).toHaveLength(2);
  });

  it("keeps agentMenuItems compact per surface while keeping all capabilities reachable via submenus", () => {
    const idle = sampleAgent({ state: "idle" });
    const running = sampleAgent({ id: "a-run", state: "running" });
    const subagent = sampleAgent({
      id: "a-sub",
      parentId: "a-1",
      nativeSubagent: { nativeId: "sub-1", ownerAgentId: "a-1", role: "research" },
    });
    const api = makeFakeApi({ agents: [idle, running, subagent] });

    const sidebarIdle = agentMenuItems(api, idle, { surface: "sidebar" });
    expect(actionableCount(sidebarIdle)).toBeLessThanOrEqual(11);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.stop"))).toBe(false);
    expect(sidebarIdle.some((it) => it.label === api.t("context.inspectAction"))).toBe(true);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);
    for (const surface of ["sidebar", "hub", "tab", "topbar", "inspector"] as const) {
      const items = agentMenuItems(api, idle, { surface });
      const rows = items.filter((it) => it.preview || it.label === api.t("sessions.copyUri"));
      expect(
        rows.map((it) => it.label),
        surface,
      ).toEqual([
        api.t("agent.copyAgentId"),
        api.t("sessions.copyUri"),
        ...(surface === "sidebar" ? [] : [api.t("agent.copyNativeSessionId")]),
      ]);
      expect(rows.every((it) => it.run && !it.disabled && !it.submenu)).toBe(true);
      expect(items.indexOf(rows[0]!)).toBeLessThan(items.findIndex((it) => it.label === api.t("agent.fork")));
    }
    expect(sidebarIdle.some((it) => it.label === api.t("autoResume.menu"))).toBe(false);

    const topbarIdle = agentMenuItems(api, idle, { surface: "topbar" });
    expect(actionableCount(topbarIdle)).toBeLessThanOrEqual(13);
    expect(topbarIdle.some((it) => it.label === api.t("agent.openBeside"))).toBe(false);
    expect(topbarIdle.some((it) => it.label === api.t("context.inspectAction"))).toBe(true);
    expect(topbarIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);

    // Tab menu stays flat (max 1 submenu depth — no nested "More -> Export" 3-level chain)
    const tabIdle = agentMenuItems(api, idle, { surface: "tab" });
    expect(actionableCount(tabIdle)).toBeLessThanOrEqual(10);
    expect(tabIdle.some((it) => it.label === api.t("agent.menu.more"))).toBe(false);
    expect(tabIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);

    const tabExport = tabIdle.find((it) => it.label === api.t("chat.export"));
    expect(tabExport?.submenu).toBeTruthy();

    // Without a native session the sidebar keeps the ordinary four-format export menu.
    const noNativeItems = agentMenuItems(api, sampleAgent({ nativeRef: null }), { surface: "sidebar" });
    expect(noNativeItems.some((it) => it.label === api.t("agent.menu.exportCopy"))).toBe(false);
    expect(noNativeItems.some((it) => it.label === api.t("agent.copyNativeSessionId"))).toBe(false);
    expect(noNativeItems.some((it) => it.label === api.t("sessions.copyUri"))).toBe(true);
    const exportOnly = noNativeItems.find((it) => it.label === api.t("chat.export"));
    expect(exportOnly?.submenu).toBeTruthy();
    const exportOnlySub = typeof exportOnly?.submenu === "function" ? exportOnly.submenu() : exportOnly?.submenu;
    expect(actionableCount(exportOnlySub ?? [])).toBe(4);
    expect(exportOnlySub?.some((it) => it.label === api.t("agent.copyNativeSessionId"))).toBe(false);

    expect(agentMenuItems(api, running).some((it) => it.label === api.t("agent.stop"))).toBe(false);
    for (const surface of ["hub", "topbar", "inspector", "tab"] as const) {
      expect(agentMenuItems(api, running, { surface }).some((it) => it.label === api.t("agent.stop"))).toBe(true);
    }

    // Subagent without assignment flattens Collaborate & transfer directly to Hand off to agent…
    const subItems = agentMenuItems(api, subagent, { surface: "sidebar" });
    expect(subItems.some((it) => it.label === api.t("agent.handOffToAgent"))).toBe(true);
    expect(subItems.some((it) => it.label === api.t("agent.menu.collaborate"))).toBe(false);
    expect(subItems.some((it) => it.label === api.t("autoResume.menu"))).toBe(false);
  });

  it("folds Git/Worktree and management actions in workspaceMenuItems and omits unavailable rows", () => {
    const wt = sampleWorkspace();
    const apiLocal = makeFakeApi();
    const localItems = workspaceMenuItems(apiLocal, wt);
    expect(actionableCount(localItems)).toBeLessThanOrEqual(12);
    expect(localItems.some((it) => it.label === apiLocal.t("wb.newBrowser"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("wb.newComputer"))).toBe(true);
    // High-frequency Rename & Copy path sit directly on the top level
    expect(localItems.some((it) => it.label === apiLocal.t("common.rename"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("ws.copyPath"))).toBe(true);

    const gitEntry = localItems.find((it) => it.label === apiLocal.t("ws.menu.gitWorktree"));
    expect(gitEntry?.submenu).toBeTruthy();
    const gitSub = Array.isArray(gitEntry?.submenu) ? gitEntry.submenu : [];
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.sync"))).toBe(true);
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.merge"))).toBe(true);
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.pushPr"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("wt.remove.action") && it.danger)).toBe(true);

    const manageEntry = localItems.find((it) => it.label === apiLocal.t("ws.menu.manage"));
    const manageSub = Array.isArray(manageEntry?.submenu) ? manageEntry.submenu : [];
    expect(manageSub.some((it) => it.label === apiLocal.t("avatar.customize"))).toBe(true);
    expect(manageSub.some((it) => it.label === apiLocal.t("ws.move"))).toBe(true);
    expect(manageSub.some((it) => it.label === apiLocal.t("ws.archive"))).toBe(true);

    // Browser / remote without revealPath omits Reveal row instead of showing a disabled 2-line row.
    const apiWeb = makeFakeApi({ revealPath: undefined });
    const webItems = workspaceMenuItems(apiWeb, wt);
    expect(webItems.some((it) => it.label === apiWeb.t("ws.reveal"))).toBe(false);
    expect(actionableCount(webItems)).toBeLessThanOrEqual(11);

    // System workspace omits unarchivable Archive and Move rows.
    const sysWs = sampleWorkspace({ id: "w-home", role: "home", branch: null, git: null, worktree: false });
    const sysItems = workspaceMenuItems(apiLocal, sysWs);
    expect(sysItems.some((it) => it.label === apiLocal.t("ws.archive"))).toBe(false);
    expect(actionableCount(sysItems)).toBeLessThanOrEqual(10);

    // Unavailable derived worktree still exposes one-click Delete worktree at top level.
    const unavWt = sampleWorkspace({ id: "w-unav", unavailable: "Directory missing", git: null, branch: null });
    const unavItems = workspaceMenuItems(apiLocal, unavWt);
    expect(unavItems.some((it) => it.label === apiLocal.t("wt.remove.action") && it.danger && !it.disabled)).toBe(true);

    // Non-personal project exposes enabled Delete project regardless of workspace count; personal project omits it.
    const regularProject: Project = { id: "p-1", name: "Repo", personal: false, createdAt: 1 };
    const projItems = projectMenuItems(apiLocal, regularProject);
    expect(projItems.some((it) => it.label === apiLocal.t("wt.disc.menu"))).toBe(false);
    expect(projItems.some((it) => it.label === apiLocal.t("project.addWorkspace"))).toBe(true);
    const deleteItem = projItems.find((it) => it.label === apiLocal.t("project.delete"));
    expect(deleteItem).toBeTruthy();
    expect(deleteItem?.danger).toBe(true);
    expect(deleteItem?.disabled).toBeFalsy();

    const personalProject: Project = { id: "p-personal", name: "Personal", personal: true, createdAt: 1 };
    expect(projectMenuItems(apiLocal, personalProject).some((it) => it.label === apiLocal.t("project.delete"))).toBe(
      false,
    );
  });

  it("keeps terminalMenuItems concise for tab vs topbar vs canvas surfaces", () => {
    const api = makeFakeApi();
    const tabItems = terminalMenuItems(api, "t1", { surface: "tab" });
    expect(actionableCount(tabItems)).toBe(6);
    for (const surface of ["canvas", "tab", "sidebar", "topbar"] as const) {
      const items = terminalMenuItems(api, "t1", { surface });
      expect(items.find((it) => it.label === api.t("sessions.copyId"))?.preview).toBe("pty-1");
      expect(items.find((it) => it.label === api.t("sessions.copyUri"))?.run).toBeDefined();
    }
    const pending = terminalMenuItems(api, "draft", { surface: "tab" });
    expect(pending.some((it) => it.preview || it.label === api.t("sessions.copyUri"))).toBe(false);

    const topbarItems = terminalMenuItems(api, "t1", { surface: "topbar", hideGive: true, hideSearch: true });
    expect(topbarItems.some((it) => it.label === api.t("term.search"))).toBe(false);
    expect(topbarItems.some((it) => it.label === api.t("sessions.copyUri"))).toBe(true);
    expect(actionableCount(topbarItems)).toBeLessThanOrEqual(7);
  });

  it("offers the same full ID and URI directly in browser and computer menus", () => {
    const api = makeFakeApi();
    const browser = { id: "br-123", workspaceId: "w-1" } as BrowserSession;
    const computer = { id: "cs-456", workspaceId: "w-1" } as ComputerSession;
    for (const surface of ["sidebar", "tab", "topbar"] as const) {
      const browserItems = browserSessionMenuItems(api, browser, { surface });
      const computerItems = computerSessionMenuItems(api, computer, { surface });
      for (const [items, id, kind] of [
        [browserItems, browser.id, "browser"],
        [computerItems, computer.id, "computer"],
      ] as const) {
        const actions = items.filter((it) => it.preview);
        expect(actions.map((it) => it.preview)).toEqual([id, `ramulus://${kind}/${id}`]);
        expect(actions.every((it) => it.run && !it.submenu && !it.disabled)).toBe(true);
      }
    }
  });

  it.each([["Solo"], ["First", "Second"]])("omits Companion mentions only in the sidebar with %s", (...names) => {
    const api = makeFakeApi({ companionNames: names });
    const hasMention = (items: MenuItem[]) => items.some((it) => it.label?.startsWith(api.t("companion.ws.mention")));
    expect(hasMention(agentMenuItems(api, sampleAgent()))).toBe(false);
    expect(hasMention(agentMenuItems(api, sampleAgent(), { surface: "topbar" }))).toBe(true);
  });

  it("keeps full Agent references visible and copies the native ID from Export & copy in the sidebar", () => {
    const writeClipboardText = vi.fn(async (_text: string) => {});
    const api = makeFakeApi({ writeClipboardText });
    const nativeId = "7200eb2a-4699-43a0-9984-66a23eba223f";
    const items = agentMenuItems(api, sampleAgent({ nativeRef: { executor: "codex", nativeId } }));
    render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <MenuBody items={items} close={vi.fn()} />
      </I18nProvider>,
    );
    for (const [name, value] of [
      [api.t("agent.copyAgentId"), "a-1"],
      [api.t("sessions.copyUri"), "ramulus://agent/a-1"],
    ] as const) {
      const button = screen.getByRole("menuitem", { name });
      expect(button.querySelector("code")?.textContent).toBe(value);
      expect(button.getAttribute("aria-haspopup")).toBeNull();
    }
    expect(screen.queryByText(nativeId)).toBeNull();
    expect(screen.queryByRole("menuitem", { name: api.t("agent.copyNativeSessionId") })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: api.t("agent.menu.exportCopy") }));
    const copyNative = screen.getByRole("menuitem", { name: api.t("agent.copyNativeSessionId") });
    expect(copyNative.querySelector("code")?.textContent).toBe(nativeId);
    fireEvent.click(copyNative);
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(nativeId);
  });

  it("renders MenuBody with clean separators and smooth nested submenu drill-in and back navigation", () => {
    const i18n = createI18n("zh-CN");
    const onRun = vi.fn();
    const onClose = vi.fn();
    const items: MenuItem[] = [
      { sep: true },
      { label: "Top action", run: vi.fn() },
      { sep: true },
      { sep: true },
      {
        label: "Parent submenu",
        submenu: [
          {
            label: "Nested submenu",
            submenu: [{ label: "Deep action", run: onRun }],
          },
        ],
      },
      { sep: true },
    ];
    const { container } = render(
      <I18nProvider i18n={i18n}>
        <MenuBody items={items} close={onClose} />
      </I18nProvider>,
    );

    expect(container.querySelectorAll("hr.msep")).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "Parent submenu" }));
    expect(screen.getByRole("menuitem", { name: "Nested submenu" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Nested submenu" }));
    fireEvent.click(within(container).getByRole("button", { name: "返回" }));
    expect(screen.getByRole("menuitem", { name: "Nested submenu" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Nested submenu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Deep action" }));
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
