// Component & anti-corruption tests for M4 Workbench orchestration cards,
// standalone interactive GraphView, Worktree Family switcher, and full Library activation.

import { createHostDirectoryStore, createHostStore } from "@ramulus/client";
import type { Assignment, Item, Turn } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { chooseDestinationMenuItem } from "../shell/navigation.test-support.ts";
import { Workbench } from "../Workbench.tsx";
import { buildEntries, sameEntry } from "./model/entries.ts";
import { AgentReportCard, DelegationCard, SubagentCard } from "./OrchestrationCards.tsx";
import type { ThreadActions } from "./Thread.tsx";

afterEach(() => {
  cleanup();
});

describe("M4 orchestration entry projection & anti-corruption", () => {
  it("keeps delegation batches, reports, cross-questions, and worktree ops first-class (never buried in Worked for folds)", () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 5000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "i1",
        agentId: "a1",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Run DAG",
        mentions: [],
      },
      {
        id: "i2",
        agentId: "a1",
        turnId: "t1",
        order: 1,
        createdAt: 1100,
        kind: "delegation",
        assignmentId: "asgn-1",
        coordinationId: "coord-1",
        targetAgentId: "a2",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "Task 1",
        profile: "worker",
        executor: "codex",
        status: "running",
      },
      {
        id: "i3",
        agentId: "a1",
        turnId: "t1",
        order: 2,
        createdAt: 1200,
        kind: "delegation",
        assignmentId: "asgn-2",
        coordinationId: "coord-1",
        targetAgentId: "a3",
        targetWorkspaceId: "w2",
        targetHostId: "local",
        scope: "sibling-worktree",
        title: "Task 2",
        profile: "reviewer",
        executor: "claude",
        status: "completed",
        branch: "feat/x",
      },
      {
        id: "i4",
        agentId: "a1",
        turnId: "t1",
        order: 3,
        createdAt: 2000,
        kind: "agent_report",
        reportId: "r1",
        assignmentId: "asgn-2",
        status: "done",
        summary: "All checks green",
        findings: [],
        artifacts: [],
        nextAction: null,
      },
      {
        id: "i5",
        agentId: "a1",
        turnId: "t1",
        order: 4,
        createdAt: 2100,
        kind: "cross_question",
        questionId: "q1",
        coordinationId: "coord-1",
        fromAgentId: "a2",
        toAgentId: "a1",
        question: "Keep old flag?",
        options: ["No"],
        status: "open",
        reply: null,
      },
      {
        id: "i6",
        agentId: "a1",
        turnId: "t1",
        order: 5,
        createdAt: 2200,
        kind: "worktree_op",
        operationId: "op1",
        opKind: "create",
        branch: "feat/x",
        sourceWorkspaceId: "w1",
        targetWorkspaceId: "w2",
        targetPath: "/tmp/wt",
        status: "unknown",
        conflictedFiles: [],
        message: null,
      },
      {
        id: "i7",
        agentId: "a1",
        turnId: "t1",
        order: 6,
        createdAt: 4500,
        kind: "agent_message",
        text: "Done.",
        streaming: false,
      },
    ];

    const entries = buildEntries([turn], items);
    // Consecutive delegations in same coordination collapse into one parallel batch entry
    expect(entries.map((e) => e.k)).toEqual([
      "user",
      "delegation",
      "agentReport",
      "crossQuestion",
      "worktreeOp",
      "prose",
    ]);
    const deleg = entries[1];
    expect(deleg?.k).toBe("delegation");
    if (deleg?.k === "delegation") expect(deleg.items).toHaveLength(2);

    // Reference-stable structural equality keeps unchanged entries memoized
    const entries2 = buildEntries([turn], items);
    expect(entries.every((e, i) => sameEntry(e, entries2[i]!))).toBe(true);
  });
});

describe("M4 Workbench UI rendering & live interactions over FixtureClient", () => {
  it("renders all 4 orchestration cards, replies to cross-agent question, and opens interactive GraphView with Gate approval", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Open the showcase coordinator Agent ("完善仓库 Wiki 工作台") from the sidebar
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台", undefined, { timeout: 10_000 });
      fireEvent.click(wikiRow);

      // Wait for all 4 orchestration cards to render in the showcase thread
      await waitFor(() => {
        expect(screen.getByText(/并行委派组 · 3 项任务/)).toBeTruthy();
      });
      expect(screen.getAllByText(/已核对中英文文档交叉链接/).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText(/packages\/legacy-run 已移除/)).toBeTruthy();
      expect(screen.getByText(/rebuild-desktop-renderer（基线 main）/)).toBeTruthy();

      // Reply inline to open CrossAgentQuestion via quick option pill
      fireEvent.click(screen.getByRole("button", { name: "替换为 packages/core" }));
      await waitFor(
        () => {
          expect(screen.getByText("已答复")).toBeTruthy();
        },
        { timeout: 4_000 },
      );

      // Click "查看图谱" on the parallel delegation card to open standalone GraphView tab (defaults to visual graph)
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));
      await waitFor(
        () => {
          expect(document.querySelector('.graph-stage[data-mode="canvas"]')).toBeTruthy();
          expect(screen.getByText("parallel-fanout")).toBeTruthy();
        },
        { timeout: 10_000 },
      );

      // Select pending_gate node ("Linux 打包冒烟") and approve gate live inside contextual inspector
      const linuxNode = screen.getByRole("button", { name: /Linux 打包冒烟/ });
      fireEvent.click(linuxNode);
      const approveBtn = await screen.findByRole("button", { name: "批准门控" });
      fireEvent.click(approveBtn);

      await waitFor(() => {
        const updated = store.getState().assignments?.find((a) => a.id === "asgn-linux");
        expect(updated?.status).toBe("running");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows all nine Library sections and opens suite details, profiles, skills and native files", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Switch to Library destination
      chooseDestinationMenuItem(/^Library|^资料库/);

      const sidebar = await waitFor(() => {
        const el = document.getElementById("destination-sidebar");
        if (!el) throw new Error("expected #destination-sidebar");
        return el;
      });

      // Each current Library section has a visible navigation entry.
      await waitFor(
        () => {
          expect(within(sidebar).getByText("技能 Skills")).toBeTruthy();
          expect(within(sidebar).getByText("MCP 工具")).toBeTruthy();
          expect(within(sidebar).getByText("连接器")).toBeTruthy();
          expect(within(sidebar).getByText("市场")).toBeTruthy();
          expect(within(sidebar).getByText("指令")).toBeTruthy();
          expect(within(sidebar).getByText("生命周期 Hooks")).toBeTruthy();
          expect(within(sidebar).getByText("插件包")).toBeTruthy();
          expect(within(sidebar).getByText("协作套件 Suites")).toBeTruthy();
          expect(within(sidebar).getByText("角色 Profiles")).toBeTruthy();
        },
        { timeout: 15_000 },
      );
      expect(screen.queryByText("后续提供")).toBeNull();
      expect(screen.queryByText("Coming later")).toBeNull();

      // Inspect Suites section -> SuiteGallery & SuiteDetailSheet on "parallel-fanout"
      fireEvent.click(within(sidebar).getByText("协作套件 Suites"));
      const codingCard = await waitFor(() => {
        const card = document.querySelector<HTMLElement>('.suite-card[data-suite="parallel-fanout"]');
        if (!card) throw new Error("expected parallel-fanout suite card");
        return card;
      });
      fireEvent.click(within(codingCard).getByRole("button", { name: "查看详情" }));

      const detailSheet = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".suite-detail-sheet");
        if (!el) throw new Error("expected SuiteDetailSheet");
        return el;
      });
      await waitFor(() => {
        expect(within(detailSheet).getByText(/Worktree 并行扇出/)).toBeTruthy();
        expect(within(detailSheet).queryByText(/直接子数|总节点/)).toBeNull();
        expect(within(detailSheet).getByText("templates/AGENTS.md")).toBeTruthy();
        expect(within(detailSheet).getByRole("button", { name: "复制" })).toBeTruthy();
      });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "关闭" }));

      // Inspect Profiles section -> custom release-checker + core built-in profiles (e.g. writer, researcher)
      fireEvent.click(within(sidebar).getByText("角色 Profiles"));
      await waitFor(() => {
        expect(screen.getAllByText("release-checker").length).toBeGreaterThan(0);
        expect(screen.getAllByText("writer").length).toBeGreaterThan(0);
        expect(screen.getAllByText("researcher").length).toBeGreaterThan(0);
      });

      // Inspect Skills section -> built-in system skills (collapsed by default) + workspace skills
      fireEvent.click(within(sidebar).getByText("技能 Skills"));
      const builtinLabel = await screen.findByText(createI18n("zh-CN").t("library.builtinSkills"));
      const builtinDetails = builtinLabel.closest("details");
      expect(builtinDetails).toBeTruthy();
      if (builtinDetails && !builtinDetails.open) {
        const sum = builtinDetails.querySelector("summary");
        fireEvent.click(sum ?? builtinLabel);
      }
      await waitFor(
        () => {
          const builtin = document.querySelector<HTMLElement>('[data-builtin-skill="ramulus-orchestration"]');
          expect(builtin && within(builtin).getByRole("button", { name: /ramulus-orchestration/ })).toBeTruthy();
          expect(screen.getByRole("switch", { name: "release-checklist" })).toBeTruthy();
        },
        { timeout: 10_000 },
      );

      // Agent files lives inside the Instructions section via the segmented tab.
      fireEvent.click(within(sidebar).getByText("指令"));
      fireEvent.click(await screen.findByRole("tab", { name: "文件" }));
      const wsFilesTab = await screen.findByRole("tab", { name: "工作区仓库" });
      fireEvent.click(wsFilesTab);
      await waitFor(() => {
        expect(screen.getByText("AGENTS.md")).toBeTruthy();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("keeps a failed node readable on selection and routes alternate retries through More", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const snapshot = client.snapshot.bind(client);
    const reason = "Permission denied for two commands";
    const constraint = `Only read files under ${"long-directory/".repeat(12)}`;
    client.snapshot = async () => {
      const state = await snapshot();
      const failed = state.assignments?.find((a) => a.id === "asgn-scroll");
      if (!failed) throw new Error("Missing worktree assignment");
      failed.status = "failed";
      failed.reason = reason;
      failed.context.constraints = [constraint];
      return state;
    };
    const command = vi.spyOn(client, "command");
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      fireEvent.click(await screen.findByRole("button", { name: "查看图谱" }));
      const stage = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".graph-stage");
        if (!el) throw new Error("Graph not loaded");
        return el;
      });
      const failedNode = within(stage).getByRole("button", { name: /验证虚拟列表滚动修复/ });
      const tap = { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 110 };
      fireEvent.pointerDown(failedNode, tap);
      fireEvent.pointerUp(stage.querySelector(".graph-canvas-viewport")!, tap);
      const panel = within(stage).getByRole("complementary", { name: "节点详情" });
      const inspector = within(panel);
      expect(inspector.getByText(reason)).toBeTruthy();
      expect(inspector.getByRole("button", { name: "重试" })).toBeTruthy();
      expect(inspector.getByRole("button", { name: "打开对话" })).toBeTruthy();
      expect(inspector.queryByText("对比变更")).toBeNull();
      expect(panel.closest(".graph-canvas-viewport")).toBeNull();

      const details = inspector.getByText("任务详情").closest("details")!;
      expect(details.open).toBe(false);
      fireEvent.click(details.querySelector("summary")!);
      expect(details.open).toBe(true);
      expect(within(details).getByText(constraint)).toBeTruthy();
      fireEvent.click(inspector.getByText("上下游脉络"));
      fireEvent.click(inspector.getByRole("button", { name: "双语链接对齐" }));
      expect(inspector.getByText("双语链接对齐")).toBeTruthy();
      fireEvent.click(failedNode);
      expect(inspector.getByText("任务详情").closest("details")?.open).toBe(false);

      fireEvent.click(inspector.getByRole("button", { name: "更多操作" }));
      expect(await screen.findByRole("menuitem", { name: "对比变更" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "切换重试…" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Claude Code" }));
      await waitFor(() => {
        expect(
          command.mock.calls.filter(([type]) => type === "assignment.retry").map(([, payload]) => payload),
        ).toEqual([{ assignmentId: "asgn-scroll", executor: "claude" }]);
        expect(inspector.queryByText(reason)).toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("previews phone tasks, keeps a draft across sheet gestures, and resets on a new selection", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      fireEvent.click(await screen.findByRole("button", { name: "查看图谱" }));
      await waitFor(() => expect(document.querySelector(".graph-stage")).toBeTruthy());
      vi.stubGlobal("innerWidth", 390);
      vi.stubGlobal("innerHeight", 844);
      fireEvent(window, new Event("resize"));
      await waitFor(() => expect(document.documentElement.dataset.tier).toBe("mobile"));
      const stage = document.querySelector<HTMLElement>(".graph-stage")!;
      const cite = within(stage).getByRole("button", { name: /源码引用校验/ });
      const done = within(stage).getByRole("button", { name: /双语链接对齐/ });
      const viewport = stage.querySelector<HTMLElement>(".graph-canvas-viewport")!;
      const touch = { pointerType: "touch", pointerId: 1, button: 0, clientX: 90, clientY: 160 };
      fireEvent.pointerDown(cite, touch);
      fireEvent.pointerUp(viewport, touch);
      const panel = within(stage).getByRole("complementary", { name: "节点详情" });
      const preview = within(panel);
      const handle = preview.getByRole("button", { name: "详情" });
      expect(handle.getAttribute("aria-expanded")).toBe("false");
      expect(preview.queryByRole("textbox")).toBeNull();
      fireEvent.click(preview.getByRole("button", { name: "回复" }));
      fireEvent.change(preview.getByRole("textbox"), { target: { value: "Keep this draft" } });

      const swipe = (dy: number, cancel = false) => {
        const end = { ...touch, clientY: touch.clientY + dy };
        fireEvent.pointerDown(handle, touch);
        fireEvent.pointerMove(handle, end);
        if (cancel) fireEvent.pointerCancel(handle, end);
        else fireEvent.pointerUp(handle, end);
      };
      swipe(70, true);
      expect(handle.getAttribute("aria-expanded")).toBe("true");
      swipe(70);
      expect(handle.getAttribute("aria-expanded")).toBe("false");
      swipe(-60);
      expect(preview.getByDisplayValue("Keep this draft")).toBeTruthy();
      fireEvent.click(done);
      expect(handle.getAttribute("aria-expanded")).toBe("false");
      expect(preview.queryByDisplayValue("Keep this draft")).toBeNull();
      expect(panel.querySelectorAll(".graph-ins-scroll")).toHaveLength(1);
      fireEvent.click(done);
      expect(handle.getAttribute("aria-expanded")).toBe("true");
      swipe(70);
      swipe(70);
      expect(stage.contains(panel)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      fireEvent(window, new Event("resize"));
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("renders GraphView idle+done nodes as 已完成 (never 状态未知) and includes them under the 已完成 filter", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origGraphDag = client.graphDag!.bind(client);
    client.graphDag = async (coordinationId: string) => {
      const base = await origGraphDag(coordinationId);
      return {
        ...base,
        nodes: [
          {
            id: "node-done-idle",
            kind: "agent",
            agentId: "a-done",
            assignmentId: "asgn-done",
            title: "Finished Worker",
            executor: "codex",
            profile: "worker",
            workspaceId: "w-1",
            workspaceName: "wt-1",
            branch: "feat/done",
            hostId: "local",
            hostName: "Local",
            scope: "sibling-worktree",
            state: "idle",
            attention: null,
            depth: 1,
            gate: null,
            latestReportStatus: "done",
            latestReportSummary: "Committed implementation",
            elapsedMs: 1200,
            offline: false,
          },
          {
            id: "node-plain-idle",
            kind: "agent",
            agentId: "a-idle",
            assignmentId: null,
            title: "Standby Coordinator",
            executor: "codex",
            profile: "coordinator",
            workspaceId: "w-0",
            workspaceName: "main",
            branch: "main",
            hostId: "local",
            hostName: "Local",
            scope: "same-workspace",
            state: "idle",
            attention: null,
            depth: 0,
            gate: null,
            latestReportStatus: null,
            latestReportSummary: null,
            elapsedMs: 800,
            offline: false,
          },
        ],
        edges: [{ from: "node-plain-idle", to: "node-done-idle", kind: "delegates" }],
        criticalPathIds: ["node-plain-idle", "node-done-idle"],
        blockingNodeIds: [],
      };
    };
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "查看图谱" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));

      await waitFor(() => {
        expect(screen.getAllByText("Finished Worker").length).toBeGreaterThan(0);
      });
      expect(screen.queryByText("状态未知")).toBeNull();
      expect(screen.getAllByText("已完成").length).toBeGreaterThan(0);
      expect(screen.getAllByText("空闲").length).toBeGreaterThan(0);

      // Open Filter popover and filter to 已完成 -> Finished Worker remains active (not dimmed), Standby Coordinator is dimmed
      fireEvent.click(screen.getByRole("button", { name: "筛选" }));
      const pop = document.querySelector<HTMLElement>(".graph-pop")!;
      fireEvent.click(within(pop).getByRole("button", { name: "已完成" }));
      const finishedBtn = screen.getByRole("button", { name: /Finished Worker/ });
      const standbyBtn = screen.getByRole("button", { name: /Standby Coordinator/ });
      expect(finishedBtn.className).not.toContain("is-dim");
      expect(standbyBtn.className).toContain("is-dim");
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows truthful child attention/failure/unknown states, segmented progress bar, and inline reconcile/retry/cancel actions in DelegationCard", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async () => {
      const snap = await origSnap();
      return {
        ...snap,
        assignments: (snap.assignments ?? []).map((a) =>
          a.id === "asgn-scroll" ? { ...a, status: "unknown" as const, reason: "子 Agent 连接中断，结果未确认" } : a,
        ),
        agents: snap.agents.map((ag) => (ag.id === "a-scroll" ? { ...ag, state: "unknown" as const } : ag)),
      };
    };
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

      // Parallel batch renders segmented progress rail, honest attention/unknown reasons, and recovery actions
      await waitFor(() => {
        expect(screen.getByText(/并行委派组 · 3 项任务/)).toBeTruthy();
        expect(screen.getByText("待权限审批")).toBeTruthy();
        expect(screen.getByText("等待审批 git blame 命令")).toBeTruthy();
        expect(screen.getByText("子 Agent 连接中断，结果未确认")).toBeTruthy();
      });
      const delegSection = document.querySelector<HTMLElement>(".orch-deleg");
      if (!delegSection) throw new Error("Expected .orch-deleg section");
      expect(within(delegSection).getByText("待权限审批")).toBeTruthy();
      expect(document.querySelector(".orch-progress-track")).toBeTruthy();

      // Clicking "重试" on the unknown task transitions it back to running cleanly
      const retryBtn = within(delegSection).getByRole("button", { name: "重试" });
      fireEvent.click(retryBtn);
      await waitFor(() => {
        expect(store.getState().assignments?.find((a) => a.id === "asgn-scroll")?.status).toBe("running");
      });

      // Clicking "中止" cancels an active task cleanly
      const cancelBtns = within(delegSection).getAllByRole("button", { name: "中止" });
      const firstCancelBtn = cancelBtns[0];
      if (!firstCancelBtn) throw new Error("Expected at least one cancel button");
      fireEvent.click(firstCancelBtn);
      await waitFor(() => {
        const statuses = store
          .getState()
          .assignments?.filter((a) => a.id === "asgn-cite" || a.id === "asgn-scroll")
          .map((a) => a.status);
        expect(statuses).toContain("cancelled");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("renders SubagentCard 4 states truthfully and AgentReportCard source chip + file:line jump", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    const openFile = vi.fn();
    const openAgent = vi.fn();
    const i18n = createI18n("zh-CN");
    const noop = () => {};
    const actions: ThreadActions = {
      agent: { id: "a-wiki", workspaceId: "w-ramulus", executor: "codex", title: "协调员" },
      openFile,
      openDiff: noop,
      answerPermission: noop,
      focusQuestion: noop,
      stop: noop,
      canStop: false,
      inspectTurn: noop,
      checkTurn: noop,
      restoreInput: noop,
      copy: noop,
      onLink: noop,
      openAgent,
    };
    try {
      store.start();
      await waitFor(() => {
        expect(store.getState().assignments?.some((a) => a.toAgent?.agentId)).toBe(true);
      });
      const firstAsgn = store.getState().assignments?.find((a) => a.toAgent?.agentId);
      if (!firstAsgn?.toAgent) throw new Error("Expected fixture assignment with target agent");
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={i18n}>
            <div>
              <SubagentCard
                fresh={false}
                actions={actions}
                items={[
                  {
                    id: "sub-fail",
                    agentId: "a-wiki",
                    turnId: "t1",
                    order: 1,
                    createdAt: 1000,
                    kind: "subagent",
                    subagentId: "s-1",
                    childAgentId: "a-sub-fail",
                    parentToolCallId: null,
                    title: "代码审计子代理",
                    role: "reviewer",
                    status: "failed",
                    summary: "进程异常退出",
                  },
                ]}
              />
              <SubagentCard
                fresh={false}
                actions={actions}
                items={[
                  {
                    id: "sub-int",
                    agentId: "a-wiki",
                    turnId: "t1",
                    order: 2,
                    createdAt: 1001,
                    kind: "subagent",
                    subagentId: "s-2",
                    parentToolCallId: null,
                    title: "测试子代理",
                    status: "interrupted",
                    summary: null,
                  },
                ]}
              />
              <AgentReportCard
                fresh={false}
                item={{
                  id: "rep-1",
                  agentId: "a-wiki",
                  turnId: "t1",
                  order: 3,
                  createdAt: 1002,
                  kind: "agent_report",
                  reportId: "r1",
                  assignmentId: firstAsgn.id,
                  status: "done",
                  summary: "发现一处空指针风险",
                  findings: [{ severity: "error", title: "缺少判空", detail: "", location: "src/app.ts:42" }],
                  artifacts: [],
                  nextAction: null,
                }}
                actions={actions}
              />
            </div>
          </I18nProvider>
        </HostProvider>,
      );

      const subCards = document.querySelectorAll<HTMLElement>(".orch-subagent");
      expect(subCards.length).toBe(2);
      expect(within(subCards[0] as HTMLElement).getByText("子 Agent 失败")).toBeTruthy();
      expect(within(subCards[0] as HTMLElement).queryByText("子 Agent 完成")).toBeNull();
      expect(within(subCards[1] as HTMLElement).getByText("子 Agent 已中断")).toBeTruthy();
      expect(within(subCards[1] as HTMLElement).queryByText("子 Agent 完成")).toBeNull();

      // Clicking source agent chip navigates to reporting subagent
      fireEvent.click(screen.getByRole("button", { name: `来自 ${firstAsgn.title}` }));
      expect(openAgent).toHaveBeenCalledWith(firstAsgn.toAgent.agentId);

      // Clicking file:line routes to the reporting worker's workspace (cross-worktree/cross-workspace safe)
      fireEvent.click(screen.getByRole("button", { name: "src/app.ts:42" }));
      expect(openFile).toHaveBeenCalledWith("src/app.ts", 42, { workspaceId: "w-main" });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports GraphView LR/TB layout switch, critical-path spotlight, minimap toggle, and inline CrossAgentQuestion reply inside Inspector", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "查看图谱" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));

      await waitFor(() => {
        expect(document.querySelector(".graph-stage")).toBeTruthy();
        expect(document.querySelector(".graph-hud")).toBeTruthy();
      });

      const stage = document.querySelector<HTMLElement>(".graph-stage")!;
      // Starts clean with no inspector open before user clicks a node
      expect(document.querySelector(".graph-inspector")).toBeNull();

      // Switch orientation to Vertical (TB) via compact Camera HUD
      fireEvent.click(screen.getByRole("button", { name: "纵向层级" }));
      expect(stage.dataset.orient).toBe("tb");

      // Toggle Critical Path spotlight -> non-critical node ("源码引用校验") dims
      const critBtn = screen.getByRole("button", { name: "聚焦关键路径" });
      fireEvent.click(critBtn);
      expect(critBtn.getAttribute("aria-pressed")).toBe("true");
      expect(within(stage).getByRole("button", { name: /源码引用校验/ }).className).toContain("is-dim");
      fireEvent.click(critBtn);

      // Select "源码引用校验" (which has open cross-agent question) -> contextual sheet opens directly with question
      fireEvent.click(within(stage).getByRole("button", { name: /源码引用校验/ }));

      await waitFor(() => {
        expect(screen.getByText("待答复提问")).toBeTruthy();
        expect(screen.getByText(/核对 Wiki 中全部源码路径/)).toBeTruthy();
      });

      // Answer the open CrossAgentQuestion right inside the Graph Inspector!
      const insSection = document.querySelector<HTMLElement>(".graph-ins-question")!;
      fireEvent.click(within(insSection).getByRole("button", { name: "替换为 packages/core" }));
      await waitFor(() => {
        expect(store.getState().crossQuestions?.find((q) => q.id === "cq-cite-1")?.status).toBe("answered");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("coalesces non-adjacent same-coordination delegations across tool calls without crossing notes/prose, renders model+effort on batch rows, and supports Stop all", async () => {
    const turn: Turn = {
      id: "t-batch",
      agentId: "a1",
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "u1",
        agentId: "a1",
        turnId: "t-batch",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Scan",
        mentions: [],
      },
      {
        id: "tc1",
        agentId: "a1",
        turnId: "t-batch",
        order: 1,
        createdAt: 1100,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "git status --short",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "d1",
        agentId: "a1",
        turnId: "t-batch",
        order: 2,
        createdAt: 1200,
        kind: "delegation",
        assignmentId: "asgn-1",
        coordinationId: "coord-x",
        targetAgentId: "a-c1",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "Host audit",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "running",
      },
      {
        id: "tc2",
        agentId: "a1",
        turnId: "t-batch",
        order: 3,
        createdAt: 1300,
        kind: "tool_call",
        callId: "c2",
        toolKind: "execute",
        title: "git diff --stat",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "d2",
        agentId: "a1",
        turnId: "t-batch",
        order: 4,
        createdAt: 1400,
        kind: "delegation",
        assignmentId: "asgn-2",
        coordinationId: "coord-x",
        targetAgentId: "a-c2",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "UI audit",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "running",
      },
      {
        id: "n1",
        agentId: "a1",
        turnId: "t-batch",
        order: 5,
        createdAt: 1500,
        kind: "note",
        text: "Context compacted",
      },
      {
        id: "d3",
        agentId: "a1",
        turnId: "t-batch",
        order: 6,
        createdAt: 1600,
        kind: "delegation",
        assignmentId: "asgn-3",
        coordinationId: "coord-x",
        targetAgentId: "a-c3",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "After stop note",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "cancelled",
      },
    ];

    const entries = buildEntries([turn], items);
    // tc1 + tc2 merged into one tools entry, d1 + d2 coalesced into one delegation batch BEFORE note, d3 kept separate AFTER note
    const delegEntries = entries.filter((e) => e.k === "delegation");
    expect(delegEntries).toHaveLength(2);
    expect(delegEntries[0]?.k === "delegation" && delegEntries[0].items.map((x) => x.assignmentId)).toEqual([
      "asgn-1",
      "asgn-2",
    ]);
    expect(delegEntries[1]?.k === "delegation" && delegEntries[1].items.map((x) => x.assignmentId)).toEqual(["asgn-3"]);
    const procEntries = entries.filter((e) => e.k === "process");
    expect(procEntries).toHaveLength(1);
    expect(procEntries[0]?.k === "process" && procEntries[0].steps).toHaveLength(2);

    // Render the 2-task batch card: verifies model+effort chips on batch rows AND "全部中止" cancels all running tasks
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    await store.start();
    const cancelAssignment = vi.fn().mockResolvedValue(undefined);
    const openGraph = vi.fn();
    const actions: ThreadActions = {
      agent: store.getState().agents[0]!,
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
      cancelAssignment,
      openGraph,
    };

    try {
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("zh-CN")}>
            <DelegationCard
              items={delegEntries[0]!.k === "delegation" ? delegEntries[0]!.items : []}
              actions={actions}
              fresh={false}
            />
          </I18nProvider>
        </HostProvider>,
      );

      expect(screen.getAllByText("gpt-6.2-sol · xhigh")).toHaveLength(2);
      const stopAllBtn = screen.getByRole("button", { name: "全部中止" });
      fireEvent.click(stopAllBtn);
      await waitFor(() => {
        expect(cancelAssignment).toHaveBeenCalledTimes(2);
        expect(cancelAssignment).toHaveBeenCalledWith("asgn-1");
        expect(cancelAssignment).toHaveBeenCalledWith("asgn-2");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders Right Inspector scenario + L0 tokens, collapsible ramulus-env built-ins, peer access, and built-in skills in Library", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Open coordinator showcase Agent ("完善仓库 Wiki 工作台") and reveal the Right Inspector Structure tab
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const toggleRight = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
        if (!el) throw new Error("toggle-right button not ready");
        return el;
      });
      if (toggleRight.getAttribute("aria-pressed") !== "true") {
        fireEvent.click(toggleRight);
      }
      const structTab = await waitFor(() => {
        const el = Array.from(document.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
          /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
        );
        if (!el) throw new Error("structure rtab not ready");
        return el;
      });
      fireEvent.click(structTab);
      const rightSidebar = document.getElementById("right-sidebar");
      if (!rightSidebar) throw new Error("expected #right-sidebar");

      await waitFor(
        () => {
          expect(within(rightSidebar).getByText("环境与能力")).toBeTruthy();
          expect(within(rightSidebar).getByText("编排")).toBeTruthy();
          expect(within(rightSidebar).getByText("约 248 tokens")).toBeTruthy();
          expect(within(rightSidebar).getByText("release-checklist")).toBeTruthy();
          expect(within(rightSidebar).getByRole("button", { name: /内置环境能力\s*\d+/ })).toBeTruthy();
          const peers = within(rightSidebar).getByText("跨主机派发 · 2");
          expect(peers.closest(".struct-runtime-card")).toBeTruthy();
          expect(within(rightSidebar).queryByText("访问权限与配额")).toBeNull();
        },
        { timeout: 10_000 },
      );

      // Built-in skills start collapsed; expanding reveals clickable built-in skill pills
      expect(within(rightSidebar).queryByRole("button", { name: "ramulus-genui" })).toBeNull();
      const routerBtn = within(rightSidebar).getByRole("button", { name: /内置环境能力\s*\d+/ });
      fireEvent.click(routerBtn);
      expect(routerBtn.getAttribute("aria-expanded")).toBe("true");
      const genuiBtn = within(rightSidebar).getByRole("button", { name: "ramulus-genui" });
      expect(genuiBtn).toBeTruthy();
      expect(within(rightSidebar).getByRole("button", { name: "ramulus-core" })).toBeTruthy();

      // Click a built-in skill pill -> inspect dialog -> "在资源库中查看" jumps directly to Library › Skills
      fireEvent.click(genuiBtn);
      const openInLibBtn = await screen.findByRole("button", { name: "在资源库中查看" }, { timeout: 10_000 });
      fireEvent.click(openInLibBtn);

      await waitFor(
        () => {
          expect(screen.getAllByText("ramulus-genui").length).toBeGreaterThan(0);
          expect(screen.getAllByText("ramulus-companion-main").length).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );
      const creativeTab = screen.getByRole("tab", { name: /设计与操控/ });
      fireEvent.click(creativeTab);
      expect(screen.getAllByText("ramulus-genui").length).toBeGreaterThan(0);
      const knowledgeTab = screen.getByRole("tab", { name: /知识与计划/ });
      fireEvent.click(knowledgeTab);
      expect(screen.getAllByText("ramulus-companion-main").length).toBeGreaterThan(0);
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows runtime permissions and full-width current and prior sessions for a standalone Agent", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await origSnap(signal);
      return {
        ...snap,
        agents: snap.agents.map((ag) =>
          ag.id === "a-theme"
            ? {
                ...ag,
                title: "Single Agent Default Inspection Check",
                permissionMode: "full",
                nativeRef: { executor: "codex", nativeId: "7200eb2a-4699-43a0-9984-66a23eba223f" },
                nativeSessions: [
                  {
                    executor: "codex",
                    nativeId: "7200eb2a-4699-43a0-9984-66a23eba223f",
                    lastSyncedTurnIndex: 3,
                    resumable: true,
                    updatedAt: Date.now(),
                  },
                  {
                    executor: "claude",
                    nativeId: "a91c041e-2211-4433-8899-001122334455",
                    lastSyncedTurnIndex: 1,
                    resumable: true,
                    updatedAt: Date.now() - 60_000,
                  },
                ],
              }
            : ag,
        ),
      };
    };
    const store = createHostDirectoryStore(client, () => fetch);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      const matches = await screen.findAllByText("Single Agent Default Inspection Check");
      fireEvent.click(matches[0]!);
      const toggleRight = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
        if (!el) throw new Error("toggle-right button not ready");
        return el;
      });
      if (toggleRight.getAttribute("aria-pressed") !== "true") {
        fireEvent.click(toggleRight);
      }
      const structTab = await waitFor(() => {
        const el = Array.from(document.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
          /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
        );
        if (!el) throw new Error("structure rtab not ready");
        return el;
      });
      fireEvent.click(structTab);
      const rightSidebar = document.getElementById("right-sidebar");
      if (!rightSidebar) throw new Error("expected #right-sidebar");

      await waitFor(() => {
        // Standalone Agent hides the redundant 1-item tree box and promotes identity into the Hero card
        expect(rightSidebar.querySelector(".struct-hero-title")?.textContent).toBe(
          "Single Agent Default Inspection Check",
        );
        expect(rightSidebar.querySelector(".struct-tree-card")).toBeNull();
        expect(within(rightSidebar).getByText("顶层会话")).toBeTruthy();

        // Runtime card renders tonal permission pill and full-width current + prior native session rows
        expect(rightSidebar.querySelector('.struct-perm-pill[data-perm="full"]')).not.toBeNull();
        const sessionRows = rightSidebar.querySelectorAll(".rm-session-badge.is-row");
        expect(sessionRows).toHaveLength(2);
        expect(sessionRows[0]?.querySelector(".rm-session-badge-exec")?.textContent).toBe("Codex");
        expect(within(rightSidebar).getByText("当前")).toBeTruthy();
        expect(within(rightSidebar).getByText("可续接")).toBeTruthy();
        expect(within(rightSidebar).getByText("7200eb2a-4699-43a0-9984-66a23eba223f")).toBeTruthy();
        expect(within(rightSidebar).getByText("a91c041e-2211-4433-8899-001122334455")).toBeTruthy();
        const identity = within(rightSidebar.querySelector<HTMLElement>(".struct-hero-refs")!);
        expect(identity.getByRole("button", { name: "复制 Agent ID" }).textContent).toBe("a-theme");
        expect(identity.getByRole("button", { name: "复制 ramulus:// URI" }).textContent).toMatch(
          /^ramulus:\/\/agent\/(?:[^/]+\/)?a-theme$/,
        );

        expect(within(rightSidebar).queryByText("访问权限与配额")).toBeNull();
      });
    } finally {
      store.dispose?.();
      client.dispose();
    }
  }, 30_000);

  it("folds succeeded Ramulus CLI bash calls when matching worktree_op/delegation cards exist, preserves failed/chained calls, and passes targetWorkspaceId on WorktreeOpCard conflict diffs", async () => {
    const turn: Turn = {
      id: "t-wt-fold",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 2000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "tc-ok-wt",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 0,
        createdAt: 1000,
        kind: "tool_call",
        callId: "c-ok-wt",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/ui --from main',
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "tc-fail-wt",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 1,
        createdAt: 1050,
        kind: "tool_call",
        callId: "c-fail-wt",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/dup --from main',
        input: null,
        output: "branch_already_exists",
        status: "completed",
        exitCode: 1,
        locations: [],
        diffs: [],
      },
      {
        id: "tc-chain",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 2,
        createdAt: 1070,
        kind: "tool_call",
        callId: "c-chain",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/ui && ls',
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "wt-op-1",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 3,
        createdAt: 1100,
        kind: "worktree_op",
        operationId: "wtop-1",
        opKind: "create",
        status: "completed",
        sourceWorkspaceId: "w-main",
        targetPath: "/tmp/wt-ui",
        targetWorkspaceId: "w-wt-ui",
        branch: "feat/ui",
        conflictedFiles: ["src/app.ts"],
        message: "Created",
        targetAgentId: "a-target-1",
        prUrl: "https://github.com/org/repo/pull/42",
        prNumber: 42,
      },
    ];

    const entries = buildEntries([turn], items);
    const procEntries = entries.filter((e) => e.k === "process");
    expect(procEntries).toHaveLength(1);
    const remainingCallIds =
      procEntries[0]?.k === "process"
        ? procEntries[0].steps.flatMap((s) => (s.k === "tool" ? [s.item.callId] : []))
        : [];
    expect(remainingCallIds).toEqual(["c-fail-wt", "c-chain"]);

    // Verify WorktreeOpCard routes conflict diff clicks to item.targetWorkspaceId and renders targetAgent + PR buttons.
    const { WorktreeOpCard } = await import("./OrchestrationCards.tsx");
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    await store.start();
    const openDiff = vi.fn();
    const openAgent = vi.fn();
    const onLink = vi.fn();
    try {
      const wtItem = items[3]!;
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("zh-CN")}>
            <WorktreeOpCard
              item={wtItem as Extract<Item, { kind: "worktree_op" }>}
              actions={{
                agent: store.getState().agents[0]!,
                openFile: vi.fn(),
                openDiff,
                openAgent,
                answerPermission: vi.fn(),
                focusQuestion: vi.fn(),
                stop: vi.fn(),
                canStop: true,
                inspectTurn: vi.fn(),
                checkTurn: vi.fn(),
                restoreInput: vi.fn(),
                copy: vi.fn(),
                onLink,
              }}
              fresh={false}
            />
          </I18nProvider>
        </HostProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "src/app.ts" }));
      expect(openDiff).toHaveBeenCalledWith("src/app.ts", "w-wt-ui");
      fireEvent.click(screen.getByRole("button", { name: "打开目标 Agent" }));
      expect(openAgent).toHaveBeenCalledWith("a-target-1");
      fireEvent.click(screen.getByRole("button", { name: "打开 PR #42" }));
      expect(onLink).toHaveBeenCalledWith("https://github.com/org/repo/pull/42");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("surfaces blockerDetail.kind approval & Pair-to-approve for unpaired remote delegations in both single and batch DelegationCard with calm 2-signal metadata", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await origSnap(signal);
      const baseAsgn = snap.assignments![0]!;
      return {
        ...snap,
        assignments: [
          ...(snap.assignments ?? []),
          {
            ...baseAsgn,
            id: "asgn-remote-1",
            coordinationId: "coord-remote",
            fromAgent: { hostId: "local", dataEpoch: "e-local", workspaceId: "w-ramulus", agentId: "a-wiki" },
            rootAgent: { hostId: "local", dataEpoch: "e-local", workspaceId: "w-ramulus", agentId: "a-wiki" },
            toAgent: { hostId: "peer-arm", dataEpoch: "e-arm", workspaceId: "w-arm", agentId: "peer-arm~a-unpaired-1" },
            targetHostId: "peer-arm",
            targetWorkspaceId: "w-arm",
            scope: "cross-host",
            title: "ARM64 Smoke Test",
            profile: "reviewer",
            executor: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            permissionMode: "ask",
            archetype: "critic",
            heterogeneousWith: "builder",
            status: "blocked",
            blockerDetail: {
              kind: "approval",
              summary: "Remote host awaits shell permission",
            },
            gate: "auto",
            dependsOn: [],
            createdAt: 1000,
            updatedAt: 2000,
            completedAt: null,
            reason: null,
            latestReportId: null,
          },
          {
            ...baseAsgn,
            id: "asgn-remote-2",
            coordinationId: "coord-remote",
            fromAgent: { hostId: "local", dataEpoch: "e-local", workspaceId: "w-ramulus", agentId: "a-wiki" },
            rootAgent: { hostId: "local", dataEpoch: "e-local", workspaceId: "w-ramulus", agentId: "a-wiki" },
            toAgent: { hostId: "peer-arm", dataEpoch: "e-arm", workspaceId: "w-arm", agentId: "peer-arm~a-unpaired-2" },
            targetHostId: "peer-arm",
            targetWorkspaceId: "w-arm",
            scope: "cross-host",
            title: "ARM64 Lint Check",
            profile: "builder",
            executor: "claude",
            model: null,
            effort: null,
            permissionMode: "auto",
            status: "running",
            blockerDetail: null,
            gate: "auto",
            dependsOn: [],
            createdAt: 1100,
            updatedAt: 2100,
            completedAt: null,
            reason: null,
            latestReportId: null,
          },
        ],
      };
    };
    const store = createHostStore(client);
    store.start();
    await waitFor(() => {
      expect(store.getState().assignments?.some((a) => a.id === "asgn-remote-1")).toBe(true);
    });
    const actions: ThreadActions = {
      agent: store.getState().agents[0]!,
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
    const remoteItem1: Extract<Item, { kind: "delegation" }> = {
      id: "d-rem-1",
      agentId: "a-wiki",
      turnId: "t1",
      order: 1,
      createdAt: 1000,
      kind: "delegation",
      assignmentId: "asgn-remote-1",
      coordinationId: "coord-remote",
      targetAgentId: "peer-arm~a-unpaired-1",
      targetWorkspaceId: "w-arm",
      targetHostId: "peer-arm",
      hostName: "Tablet ARM64",
      scope: "cross-host",
      title: "ARM64 Smoke Test",
      profile: "reviewer",
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      archetype: "critic",
      heterogeneousWith: "builder",
      status: "blocked",
    };
    const remoteItem2: Extract<Item, { kind: "delegation" }> = {
      id: "d-rem-2",
      agentId: "a-wiki",
      turnId: "t1",
      order: 2,
      createdAt: 1100,
      kind: "delegation",
      assignmentId: "asgn-remote-2",
      coordinationId: "coord-remote",
      targetAgentId: "peer-arm~a-unpaired-2",
      targetWorkspaceId: "w-arm",
      targetHostId: "peer-arm",
      hostName: "Tablet ARM64",
      scope: "cross-host",
      title: "ARM64 Lint Check",
      profile: "builder",
      executor: "claude",
      status: "running",
    };

    const { ShellContext } = await import("../shell/context.ts");
    const mockApi = { platform: { kind: "web", remoteHosts: {} }, overlays: { toast: vi.fn() } } as never;

    try {
      // Single card: resolves awaiting_approval from blockerDetail.kind even without targetAgent, shows Pair to approve, and uses calm .orch-meta-line
      const single = render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("en")}>
            <ShellContext.Provider value={mockApi}>
              <DelegationCard items={[remoteItem1]} actions={actions} fresh={false} />
            </ShellContext.Provider>
          </I18nProvider>
        </HostProvider>,
      );
      expect(screen.getByText("Needs approval")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Pair this Host to approve locally" })).toBeTruthy();
      expect(single.container.querySelector(".orch-meta-line")).not.toBeNull();
      expect(single.container.querySelector(".orch-arch-badge")).toBeNull();
      expect(single.container.querySelector(".orch-hetero-pill")).toBeNull();
      single.unmount();

      // Batch card: identical Pair-to-approve wiring for unpaired cross-host rows!
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("en")}>
            <ShellContext.Provider value={mockApi}>
              <DelegationCard items={[remoteItem1, remoteItem2]} actions={actions} fresh={false} />
            </ShellContext.Provider>
          </I18nProvider>
        </HostProvider>,
      );
      expect(screen.getByText("Needs approval")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Pair this Host to approve locally" })).toBeTruthy();
      expect(document.querySelectorAll(".orch-meta-line")).toHaveLength(2);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders and answers inline child permission approval via pendingPreviews even when the child conversation was never opened", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async () => {
      const snap = await origSnap();
      return {
        ...snap,
        agents: [
          ...snap.agents,
          {
            ...snap.agents[0]!,
            id: "a-unopened-child",
            title: "Unopened Worker",
            state: "waiting" as const,
            attention: "approval" as const,
            archived: false,
          },
        ],
        pendingPreviews: {
          ...(snap.pendingPreviews ?? {}),
          "a-unopened-child": {
            kind: "permission_request" as const,
            id: "perm-item-1",
            agentId: "a-unopened-child",
            turnId: "t-1",
            order: 1,
            createdAt: Date.now(),
            requestId: "req-unopened-1",
            toolCallId: null,
            title: "Run npm test",
            detail: "command: /bin/zsh -lc 'export PATH=/opt/bin:$PATH; npm test > /tmp/test.log'",
            options: [
              { id: "allow_once", label: "Allow once", kind: "allow_once" as const },
              { id: "reject_once", label: "Deny", kind: "reject_once" as const },
            ],
            status: "pending" as const,
            answer: null,
          },
        },
      };
    };
    const store = createHostStore(client);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const answerChildPermission = vi.fn(async () => {});
    const item = {
      id: "i-del-unopened",
      agentId: "a-coord",
      turnId: "t-coord",
      order: 1,
      createdAt: Date.now(),
      kind: "delegation" as const,
      assignmentId: "asgn-unopened",
      coordinationId: "cord-unopened",
      targetAgentId: "a-unopened-child",
      targetWorkspaceId: "w-1",
      targetHostId: store.getState().host?.id ?? "local",
      scope: "same-workspace" as const,
      title: "Run tests in unopened child",
      profile: "worker",
      executor: "codex",
      model: "gpt-6.1-terra",
      effort: "low",
      status: "blocked" as const,
      blockerDetail: { kind: "approval" as const, summary: "Run npm test" },
      branch: "main",
    };
    const actions = {
      agent: { id: "a-coord", workspaceId: "w-1", executor: "codex", title: "Coord" },
      canRun: true,
      canAnswer: true,
      canStop: false,
      answerChildPermission,
    } as never;
    const { ShellContext } = await import("../shell/context.ts");
    const mockApi = {
      platform: { kind: "web" },
      overlays: { toast: vi.fn() },
      host: { loadConversation: vi.fn(), warmAgent: vi.fn() },
    } as never;
    try {
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("en")}>
            <ShellContext.Provider value={mockApi}>
              <DelegationCard items={[item]} actions={actions} fresh={false} />
            </ShellContext.Provider>
          </I18nProvider>
        </HostProvider>,
      );
      const allowBtn = await screen.findByRole("button", { name: "Allow once" });
      expect(screen.getByText(/PATH=…; npm test > \/tmp\/test.log/)).toBeTruthy();
      fireEvent.click(allowBtn);
      await waitFor(() => {
        expect(answerChildPermission).toHaveBeenCalledWith("a-unopened-child", "req-unopened-1", "allow_once");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders inline child native question widget, deliverable stats badge, and AgentReportCard follow-up actions", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await origSnap(signal);
      return {
        ...snap,
        agents: [
          ...snap.agents,
          {
            ...snap.agents[0]!,
            id: "a-q-child",
            title: "Question child",
            state: "waiting" as const,
            attention: "question" as const,
            archived: false,
          },
        ],
        pendingPreviews: {
          ...(snap.pendingPreviews ?? {}),
          "a-q-child": {
            kind: "question" as const,
            id: "q-item-1",
            agentId: "a-q-child",
            turnId: "t-1",
            order: 1,
            createdAt: Date.now(),
            requestId: "req-q-1",
            skipPolicy: "request" as const,
            questions: [
              {
                id: "q1",
                header: "Choice",
                prompt: "Pick test runner",
                options: [
                  { label: "Vitest", description: null },
                  { label: "Node test", description: null },
                ],
                multiSelect: false,
                allowOther: false,
              },
            ],
            status: "pending" as const,
            answers: null,
          },
        },
      };
    };
    const store = createHostStore(client);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const answerChildQuestion = vi.fn(async () => {});
    const retryAssignment = vi.fn(async () => {});
    const reconcileAssignment = vi.fn(async () => {});
    const deliverable = {
      branch: "feat/demo",
      headCommit: "abc1234",
      baseRef: "main",
      commitsAhead: 2,
      filesChanged: 3,
      insertions: 42,
      deletions: 8,
      dirtyFilesCount: 0,
      capturedAt: Date.now(),
    };
    const delItem = {
      id: "i-del-q",
      agentId: "a-coord",
      turnId: "t-coord",
      order: 1,
      createdAt: Date.now(),
      kind: "delegation" as const,
      assignmentId: "asgn-q",
      coordinationId: "cord-q",
      targetAgentId: "a-q-child",
      targetWorkspaceId: "w-1",
      targetHostId: store.getState().host?.id ?? "local",
      scope: "sibling-worktree" as const,
      title: "Implement runner",
      profile: "builder",
      executor: "codex",
      status: "blocked" as const,
      branch: "feat/demo",
      deliverable,
    };
    const repItem = {
      id: "i-rep-partial",
      agentId: "a-coord",
      turnId: "t-coord",
      order: 2,
      createdAt: Date.now(),
      kind: "agent_report" as const,
      reportId: "rep-partial",
      assignmentId: "asgn-q",
      status: "partial" as const,
      summary: "Needs confirmation before advancing",
      findings: [],
      artifacts: [],
      nextAction: null,
      deliverable,
    };
    const actions = {
      agent: { id: "a-coord", workspaceId: "w-1", executor: "codex", title: "Coord" },
      canRun: true,
      canAnswer: true,
      canStop: false,
      answerChildQuestion,
      retryAssignment,
      reconcileAssignment,
    } as never;
    const { ShellContext } = await import("../shell/context.ts");
    const mockApi = {
      platform: { kind: "web" },
      overlays: { toast: vi.fn(), menu: vi.fn() },
      host: { loadConversation: vi.fn(), warmAgent: vi.fn() },
    } as never;
    try {
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("en")}>
            <ShellContext.Provider value={mockApi}>
              <DelegationCard items={[delItem]} actions={actions} fresh={false} />
              <AgentReportCard item={repItem} actions={actions} fresh={false} />
            </ShellContext.Provider>
          </I18nProvider>
        </HostProvider>,
      );
      expect(screen.getAllByText("+42").length).toBeGreaterThanOrEqual(1);
      fireEvent.click(await screen.findByRole("button", { name: "Vitest" }));
      await waitFor(() => {
        expect(answerChildQuestion).toHaveBeenCalledWith("a-q-child", "req-q-1", { q1: ["Vitest"] });
      });
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(answerChildQuestion).toHaveBeenLastCalledWith("a-q-child", "req-q-1", null));
      const confirmBtn = screen.getByRole("button", { name: /Mark done/i });
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(reconcileAssignment).toHaveBeenCalledWith("asgn-q"));
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports confirm-graph Confirm & run, cycle-safe drag-to-connect, 1-click edge unlink, inline node edit, and + Add node in GraphView", async () => {
    const { computeValidConnectTargets } = await import("./GraphEditorControls.tsx");
    const { buildEnrichedGraph } = await import("./model/delegation-graph.ts");
    const { GraphView } = await import("./GraphView.tsx");
    const { ShellContext } = await import("../shell/context.ts");

    const asgnA: Assignment = {
      id: "asgn-a",
      coordinationId: "cord-confirm",
      suiteName: "parallel-fanout",
      suiteDigest: null,
      rootAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-root", workspaceId: "w-1" },
      parentAssignmentId: null,
      fromAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-root", workspaceId: "w-1" },
      toAgent: null,
      targetHostId: "h-1",
      targetWorkspaceId: "w-1",
      scope: "sibling-worktree",
      depth: 1,
      title: "Build API",
      profile: "builder",
      executor: "codex",
      model: "gpt-6.1-terra",
      effort: "low",
      permissionMode: "auto",
      dependsOn: [],
      gate: "human",
      graphConfirmGate: true,
      pendingCreateWorktree: {
        sourceWorkspaceId: "w-1",
        branch: "feat/api",
        createBranch: true,
        carryChanges: "none",
        includeUntracked: true,
        runBootstrap: true,
      },
      context: {
        objective: "Implement API endpoint",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      status: "pending_gate",
      runId: null,
      latestReportId: null,
      hasExplicitReport: false,
      dispatchCommandId: null,
      reason: null,
      blockerDetail: { kind: "gate", summary: "Awaiting graph confirmation" },
      createdAt: 1000,
      updatedAt: 1000,
      completedAt: null,
    };
    const asgnB: Assignment = {
      ...asgnA,
      id: "asgn-b",
      title: "Write Tests",
      dependsOn: ["asgn-a"],
      gate: "auto",
      graphConfirmGate: undefined,
      pendingCreateWorktree: null,
      scope: "same-workspace",
      status: "pending_deps",
      blockerDetail: null,
      context: {
        objective: "Add unit tests",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      createdAt: 1100,
      updatedAt: 1100,
    };
    const asgnC: Assignment = {
      ...asgnA,
      id: "asgn-c",
      title: "Docs & Changelog",
      dependsOn: [],
      pendingCreateWorktree: null,
      scope: "same-workspace",
      context: {
        objective: "Update docs",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      createdAt: 1200,
      updatedAt: 1200,
    };

    const dag = {
      coordinationId: "cord-confirm",
      suiteName: "parallel-fanout",
      orchestration: null,
      nodes: [
        {
          id: "a-root",
          kind: "agent" as const,
          assignmentId: null,
          agentId: "a-root",
          hostId: "h-1",
          hostName: "Mac",
          workspaceId: "w-1",
          workspaceName: "main",
          branch: "main",
          title: "Coordinator",
          profile: "coordinator",
          executor: "claude",
          depth: 0,
          scope: null,
          state: "idle",
          attention: null,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: 1000,
          offline: false,
        },
        {
          id: "asgn-a",
          kind: "assignment" as const,
          assignmentId: "asgn-a",
          agentId: null,
          hostId: "h-1",
          hostName: "Mac",
          workspaceId: "w-1",
          workspaceName: "main",
          branch: "feat/api",
          title: "Build API",
          profile: "builder",
          executor: "codex",
          depth: 1,
          scope: "sibling-worktree" as const,
          state: "pending_gate",
          attention: "approval",
          gate: "human" as const,
          graphConfirmGate: true,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: 1000,
          offline: false,
        },
        {
          id: "asgn-b",
          kind: "assignment" as const,
          assignmentId: "asgn-b",
          agentId: null,
          hostId: "h-1",
          hostName: "Mac",
          workspaceId: "w-1",
          workspaceName: "main",
          branch: "main",
          title: "Write Tests",
          profile: "reviewer",
          executor: "claude",
          depth: 1,
          scope: "same-workspace" as const,
          state: "pending_deps",
          attention: null,
          gate: "auto" as const,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: 1000,
          offline: false,
        },
        {
          id: "asgn-c",
          kind: "assignment" as const,
          assignmentId: "asgn-c",
          agentId: null,
          hostId: "h-1",
          hostName: "Mac",
          workspaceId: "w-1",
          workspaceName: "main",
          branch: "main",
          title: "Docs & Changelog",
          profile: "builder",
          executor: "claude",
          depth: 1,
          scope: "same-workspace" as const,
          state: "pending_gate",
          attention: "approval",
          gate: "human" as const,
          graphConfirmGate: true,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: 1000,
          offline: false,
        },
      ],
      edges: [
        { from: "a-root", to: "asgn-a", kind: "delegates" as const },
        { from: "a-root", to: "asgn-b", kind: "delegates" as const },
        { from: "a-root", to: "asgn-c", kind: "delegates" as const },
        { from: "asgn-a", to: "asgn-b", kind: "depends_on" as const },
      ],
      criticalPathIds: ["asgn-a", "asgn-b"],
      blockingNodeIds: ["asgn-a", "asgn-c"],
      acceptanceGates: [],
      summary: { total: 3, pending: 3, running: 0, blocked: 2, completed: 0, failed: 0, cancelled: 0, unknown: 0 },
    };

    // Pure cycle guard check: dragging from B cannot target A (cycle) or B (self), only C!
    const enriched = buildEnrichedGraph(dag, {
      agents: [],
      assignments: [asgnA, asgnB, asgnC],
      workspaces: [],
    });
    expect([...computeValidConnectTargets(enriched, "asgn-b")]).toEqual(["asgn-c"]);
    expect([...computeValidConnectTargets(enriched, "asgn-a")]).toEqual(["asgn-c"]);

    const client = createFixtureClient();
    const origSnap = client.snapshot.bind(client);
    const commandsSent: Array<{ type: string; payload: Record<string, unknown> }> = [];
    client.snapshot = async () => {
      const s = await origSnap();
      return {
        ...s,
        workspaces: [
          ...s.workspaces,
          {
            id: "w-1",
            projectId: s.projects[0]!.id,
            hostId: "h-1",
            name: "main",
            path: "/repo",
            branch: "main",
            primary: true,
            worktree: false,
            role: null,
            unavailable: null,
            archived: false,
            createdAt: 1,
          },
        ],
        assignments: [asgnA, asgnB, asgnC],
      };
    };
    client.graphDag = async () => dag;
    client.command = (async (type: string, payload: Record<string, unknown>) => {
      commandsSent.push({ type, payload });
      return {
        commandId: "c-test",
        status: "accepted",
        result: { coordinationId: "cord-confirm", launchedCount: "2" },
        error: null,
        at: 1,
      };
    }) as never;

    const store = createHostStore(client);
    store.start();
    await waitFor(() => expect(store.getState().assignments?.some((a) => a.id === "asgn-a")).toBe(true));

    const overlaysPopover = vi.fn();
    const overlaysDialog = vi.fn();
    const mockApi = {
      platform: { kind: "web" },
      host: store,
      ui: { getState: () => ({ dest: "workbench", set: vi.fn() }) },
      openTab: vi.fn(),
      setRight: vi.fn(),
      overlays: { toast: vi.fn(), menu: vi.fn(), popover: overlaysPopover, dialog: overlaysDialog },
    } as never;

    try {
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("en")}>
            <ShellContext.Provider value={mockApi}>
              <GraphView coordinationId="cord-confirm" />
            </ShellContext.Provider>
          </I18nProvider>
        </HostProvider>,
      );

      // 1. Confirm & run + Add node buttons appear cleanly in staged confirm-graph mode
      const confirmRunBtn = await screen.findByRole("button", { name: /Confirm & run/i });
      const addNodeBtn = screen.getByRole("button", { name: /Add node/i });
      expect(screen.getAllByText("Ready to confirm").length).toBeGreaterThanOrEqual(1);

      // Hover tracing normally dims unrelated branches. They must remain visible as connection targets.
      const source = screen.getByRole("button", { name: /Write Tests/ });
      const target = screen.getByRole("button", { name: /Docs & Changelog/ });
      fireEvent.mouseEnter(source);
      fireEvent.click(source);
      fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
      expect(target.classList.contains("is-connect-valid")).toBe(true);
      expect(target.classList.contains("is-dim")).toBe(false);
      expect(target.classList.contains("is-recede")).toBe(false);
      fireEvent.click(target);
      await waitFor(() => {
        expect(commandsSent).toContainEqual({
          type: "assignment.update",
          payload: { assignmentId: "asgn-c", dependsOn: ["asgn-b"] },
        });
      });

      // 2. 1-click unlink on canvas Depends pill removes asgn-a from asgn-b's dependsOn
      const unlinkBtn = screen.getByRole("button", { name: /Remove dependency/i });
      fireEvent.click(unlinkBtn);
      await waitFor(() => {
        expect(commandsSent).toContainEqual({
          type: "assignment.update",
          payload: { assignmentId: "asgn-b", dependsOn: [] },
        });
      });

      // 3. Click + Add node opens the Add Node overlay
      fireEvent.click(addNodeBtn);
      expect(overlaysPopover.mock.calls.length + overlaysDialog.mock.calls.length).toBeGreaterThanOrEqual(1);

      // 4. Click Confirm & run triggers assignment.launchGraph
      fireEvent.click(confirmRunBtn);
      await waitFor(() => {
        expect(commandsSent).toContainEqual({
          type: "assignment.launchGraph",
          payload: { coordinationId: "cord-confirm" },
        });
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
