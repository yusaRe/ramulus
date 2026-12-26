// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { type NativeGoal, nativeGoalCommand } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import {
  extractGoalCommand,
  formatGoalDuration,
  GoalCommandPreview,
  GoalDock,
  matchGoalDraft,
  parseGoalAction,
  shouldConfirmGoalStop,
} from "./GoalDock.tsx";
import { tokenIconKind } from "./inline-token-icons.tsx";
import { fileMentions } from "./model/mentions.ts";
import { resolveLeadingSlashInvocation } from "./model/slash-router.ts";

afterEach(cleanup);

describe("native goal controls", () => {
  it("routes only explicit controls of structured goal executors", () => {
    const cmd = nativeGoalCommand("goal", "objective");
    const invoke = resolveLeadingSlashInvocation("/goal pause", null, [cmd]);
    expect(parseGoalAction(invoke!.args)).toEqual({ kind: "pause" });
    expect(parseGoalAction("-- pause")).toEqual({ kind: "set", objective: "pause" });
    expect(parseGoalAction("resume the migration")).toEqual({ kind: "set", objective: "resume the migration" });
    expect(parseGoalAction("")).toEqual({ kind: "refresh" });
    expect(
      resolveLeadingSlashInvocation("/goal off", null, [{ ...cmd, source: "agent_builtin", execution: "prompt" }]),
    ).toBeNull();
    expect(tokenIconKind("command", "goal")).toBe("goal");
    expect(tokenIconKind("command", "autopilot")).toBe("goal");
    expect(tokenIconKind("command", "grind")).toBe("goal");
    expect(tokenIconKind("skill", "goal")).toBe("skill");
    expect(formatGoalDuration(0, "en")).toBe("0s");
    expect(formatGoalDuration(7, "en")).toBe("7s");
    expect(formatGoalDuration(72, "en")).toBe("1m 12s");
    expect(extractGoalCommand("/grind Fix flaky tests", [{ kind: "command", ref: "grind", label: "grind" }])).toEqual({
      token: "/grind",
      name: "grind",
      body: "Fix flaky tests",
      isControl: false,
    });
    expect(extractGoalCommand("/goal pause", [{ kind: "command", ref: "goal", label: "goal" }])).toMatchObject({
      isControl: true,
    });
  });

  it("resolves /goal and /skill:goal independently in the same prompt", () => {
    const command = { name: "goal", kind: "command" as const };
    const skill = { name: "goal", kind: "skill" as const, invokeText: "/skill:goal" };
    for (const commands of [
      [command, skill],
      [skill, command],
    ]) {
      expect(fileMentions("/goal Verify /skill:goal", null, [], [], commands)).toMatchObject([
        { kind: "command", ref: "goal" },
        { kind: "skill", ref: "goal", invokeText: "/skill:goal" },
      ]);
    }
  });

  it("keeps the goal separate from the follow-up queue and displays native state in a conversation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot.bind(client);
    client.snapshot = async (...args) => {
      const data = await snapshot(...args);
      return {
        ...data,
        executors: data.executors.map((e) =>
          e.id === "codex" ? { ...e, capabilities: { ...e.capabilities, goals: true } } : e,
        ),
        agents: data.agents.map((a) =>
          a.id === "a-wiki"
            ? {
                ...a,
                unread: false,
                nativeRef: { executor: a.executor, nativeId: "native-a-wiki" },
                nativeGoal: {
                  nativeId: "native-a-wiki",
                  status: "paused" as const,
                  objective: "Verify the wiki",
                  tokensUsed: 1234,
                  tokenBudget: 5000,
                  timeUsedSeconds: 8,
                },
              }
            : a,
        ),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    const errors = vi.spyOn(console, "error");
    try {
      const ui = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await ui.findByText("完善仓库 Wiki 工作台", {}, { timeout: 5000 }));
      await waitFor(() => expect(ui.container.querySelector(".goal-dock")?.getAttribute("data-state")).toBe("paused"), {
        timeout: 5000,
      });
      // Clicking the tucked goal shelf opens the right-side Edit goal tab.
      fireEvent.click(ui.container.querySelector(".goal-summary")!);
      await waitFor(
        () => expect(ui.container.querySelector<HTMLTextAreaElement>(".gedit-textarea")?.value).toBe("Verify the wiki"),
        { timeout: 5000 },
      );
      // Editing and reverting via Undo keeps the original objective; Save dispatches native `edit`.
      const textarea = ui.container.querySelector<HTMLTextAreaElement>(".gedit-textarea")!;
      fireEvent.change(textarea, { target: { value: "Verify the wiki v2" } });
      expect(textarea.value).toBe("Verify the wiki v2");
      const undoBtn = ui.container.querySelector<HTMLButtonElement>(".gedit-bar-r button[aria-label]")!;
      fireEvent.click(undoBtn);
      expect(textarea.value).toBe("Verify the wiki");

      const sentCmds: Array<{ type: string; payload: unknown }> = [];
      const origCommand = client.command.bind(client);
      client.command = async (type, payload, ...rest) => {
        sentCmds.push({ type, payload });
        if (type === "agent.goal") {
          return {
            commandId: "cmd-edit-goal",
            status: "accepted" as const,
            result: { agentId: "a-wiki", hasGoal: "true" },
            error: null,
            at: Date.now(),
          };
        }
        return origCommand(type, payload, ...rest);
      };
      fireEvent.change(textarea, { target: { value: "Verify the wiki v3" } });
      const saveBtn = ui.container.querySelector<HTMLButtonElement>(".gedit-save")!;
      expect(saveBtn.disabled).toBe(false);
      fireEvent.click(saveBtn);
      await waitFor(() =>
        expect(sentCmds).toContainEqual({
          type: "agent.goal",
          payload: expect.objectContaining({
            agentId: "a-wiki",
            nativeId: "native-a-wiki",
            action: { kind: "edit", objective: "Verify the wiki v3" },
          }),
        }),
      );

      // Switch back to the conversation tab if the split fell back to single-pane in happy-dom.
      if (!ui.container.querySelector(".composer .composer-editor[contenteditable]")) {
        const chatTab = ui.container.querySelector<HTMLElement>(
          '[role="tab"][title*="完善仓库 Wiki 工作台"], [role="tab"]',
        );
        if (chatTab) fireEvent.click(chatTab);
      }
      const editor = await waitFor(() => {
        const el = ui.container.querySelector(".composer .composer-editor[contenteditable]");
        if (!el) throw new Error("composer not visible");
        return el;
      });
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Verify **these** edits" }));
      fireEvent.click(ui.container.querySelector("[data-composer-add]")!);
      fireEvent.click(document.querySelector('[data-attach-act="tools"]')!);
      await waitFor(() => expect(document.querySelector('[data-attach-act="goal"]')).not.toBeNull());
      fireEvent.click(document.querySelector('[data-attach-act="goal"]')!);
      await waitFor(() => expect(ui.container.querySelector(".goal-mode")).not.toBeNull());
      expect(editor.textContent).toBe("Verify **these** edits");
      expect(editor.querySelector(".is-command")).toBeNull();
      expect(ui.container.querySelector(".goal-preview")).toBeNull();
      expect(editor.closest(".composer")?.getAttribute("data-armed-command")).toBe("goal");
      expect(editor.closest(".composer")?.getAttribute("data-goal-mode")).toBe("true");
      fireEvent.click(ui.container.querySelector(".goal-mode")!);
      await waitFor(() => expect(ui.container.querySelector(".goal-mode")).toBeNull());
      expect(editor.textContent).toBe("Verify **these** edits");
      expect(editor.closest(".composer")?.hasAttribute("data-armed-command")).toBe(false);
      expect(errors.mock.calls.some((args) => String(args[0]).includes("same key"))).toBe(false);
    } finally {
      errors.mockRestore();
      store.stop();
      client.dispose();
    }
  });
  it("stages exactly one native command when leaving the picked goal mode via a shortcut", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot.bind(client);
    client.snapshot = async (...args) => {
      const data = await snapshot(...args);
      return {
        ...data,
        executors: data.executors.map((e) => ({
          ...e,
          capabilities: { ...e.capabilities, goals: false, slashCommands: true },
        })),
      };
    };
    client.slashCommands = async (workspaceId, { executor, agentId }) => ({
      workspaceId,
      executor,
      agentId: agentId ?? null,
      origin: "live_session",
      probedAt: Date.now(),
      commands: [
        {
          id: "extension:goal",
          name: "goal",
          source: "agent_extension",
          execution: "prompt",
          behavior: "arm_command",
          description: "",
          goalActions: ["status", "clear"],
        },
      ],
    });
    const readCommands = vi.spyOn(client, "slashCommands");
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      const ui = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await ui.findByText("完善仓库 Wiki 工作台", {}, { timeout: 5000 }));
      await waitFor(() => expect(ui.container.querySelector("[data-composer-add]")).not.toBeNull());
      fireEvent.click(ui.container.querySelector("[data-composer-add]")!);
      expect(document.querySelector('[data-attach-act="goal"]')).toBeNull();
      expect(readCommands).not.toHaveBeenCalled();
      fireEvent.click(document.querySelector('[data-attach-act="tools"]')!);
      await waitFor(() => expect(document.querySelector('[data-attach-act="goal"]')).not.toBeNull());
      expect(readCommands).toHaveBeenCalledTimes(1);
      fireEvent.click(document.querySelector('[data-attach-act="goal"]')!);
      await waitFor(() => expect(ui.container.querySelector(".goal-mode")).not.toBeNull());
      expect(ui.container.querySelector(".goal-preview")).toBeNull();
      fireEvent.click(ui.container.querySelector('[data-goal-argument="status"]')!);
      const editor = ui.container.querySelector(".composer .composer-editor[contenteditable]")!;
      await waitFor(() => expect(editor.textContent).toBe("/goal status"));
      expect(ui.container.querySelector(".goal-mode")).toBeNull();
      expect(ui.container.querySelector('[data-goal-argument="clear"]')).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });
  it("stages the verified native verb without sending, overriding a draft, or projecting a status", () => {
    const native = {
      name: "goal",
      id: "goose:goal",
      source: "agent_builtin" as const,
      description: "Clear with /goal off",
      execution: "prompt" as const,
      behavior: "arm_command" as const,
      goalActions: ["off" as const],
    };
    const stage = vi.fn();
    expect(matchGoalDraft("/goal All Tests PASS", [native])?.args).toBe("All Tests PASS");
    expect(matchGoalDraft("/goal clear", [{ ...native, source: "agent_skill" }])).toBeNull();
    expect(matchGoalDraft("/goal clear", [{ ...native, invokeText: "/skill:goal" }])).toBeNull();
    expect(matchGoalDraft("describe /goal", [native])).toBeNull();
    expect(shouldConfirmGoalStop("/goal off", [native])).toBe(true);
    expect(shouldConfirmGoalStop("/goal done", [native])).toBe(false);
    expect(shouldConfirmGoalStop("/goal clear", [])).toBe(true);
    expect(shouldConfirmGoalStop("/goal clear", [nativeGoalCommand("", "")])).toBe(false);
    expect(shouldConfirmGoalStop("/goal clear", [{ ...native, source: "agent_skill" }])).toBe(false);
    const hook = (args: string) => (
      <I18nProvider i18n={createI18n("en")}>
        <GoalCommandPreview command={native} args={args} hasSession stage={stage} />
      </I18nProvider>
    );
    const ui = render(hook(""));
    expect(ui.queryByRole("status")).toBeNull();
    expect(stage).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole("button"));
    expect(stage).toHaveBeenCalledWith("off");
    ui.rerender(hook("Keep this text"));
    expect(ui.queryByRole("button")).toBeNull();
  });

  it("explains missing activation tools without hiding native status in read-only mode", () => {
    const ui = render(
      <I18nProvider i18n={createI18n("en")}>
        <GoalCommandPreview
          command={{
            id: "extension:goal",
            name: "goal",
            source: "agent_extension",
            behavior: "arm_command",
            execution: "prompt",
            description: "",
            goalRequiresTools: true,
            goalActions: ["status", "resume", "clear"],
          }}
          args=""
          hasSession
          readOnly
          stage={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(ui.getByText(/read-only mode/)).toBeTruthy();
    expect(ui.getByRole("button", { name: "Show status" })).toBeTruthy();
    expect(ui.queryByRole("button", { name: "Resume" })).toBeNull();
  });

  it("renders a verified read-only native goal without offering structured actions", () => {
    const ui = view("paused", false, true);
    expect(ui.getByText("Ship <img> safely")).toBeTruthy();
    expect(ui.getByText("Paused goal")).toBeTruthy();
    expect(ui.getAllByRole("button")).toHaveLength(1);
    expect(ui.container.querySelector(".goal-actions")).toBeNull();
  });

  it("exposes only advertised native controls for goalState adapters (e.g. Grok/CodeBuddy/Pi)", () => {
    const goal: NativeGoal = {
      nativeId: "grok-1",
      status: "active",
      objective: "Keep CI green",
      tokensUsed: 150,
      tokenBudget: null,
      timeUsedSeconds: 12,
      controls: { edit: false, pause: true, resume: true, clear: true, budget: false, refresh: true },
    };
    const actions = { open: false, setOpen: vi.fn(), busy: false, editBudget: vi.fn(), run: vi.fn() };
    const onOpenEditor = vi.fn();
    const ui = render(
      <I18nProvider i18n={createI18n("en")}>
        <GoalDock goal={goal} actions={actions} disabled={false} readOnly onOpenEditor={onOpenEditor} />
      </I18nProvider>,
    );
    expect(ui.getByText("Pursuing goal")).toBeTruthy();
    expect(ui.container.querySelector('[data-goal-action="pause"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-goal-action="clear"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-goal-action="expand"]')?.getAttribute("aria-label")).toBe("Inspect goal");
    fireEvent.click(ui.container.querySelector('[data-goal-action="pause"]')!);
    expect(actions.run).toHaveBeenCalledWith({ kind: "pause" });
    // Compact panes rely on the summary itself to reach the full set of controls.
    const summary = ui.container.querySelector<HTMLButtonElement>(".goal-summary")!;
    expect(summary.title).toBe("Inspect goal");
    expect(summary.querySelector(".goal-title")?.textContent).toBe(goal.objective);
    fireEvent.click(summary);
    expect(onOpenEditor).toHaveBeenCalledOnce();
    fireEvent.click(ui.container.querySelector('[data-goal-action="expand"]')!);
    expect(onOpenEditor).toHaveBeenCalledTimes(2);
  });

  it("auto-dismisses the composer shelf when completed and renders an inline Goal achieved receipt", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot.bind(client);
    client.snapshot = async (...args) => {
      const data = await snapshot(...args);
      return {
        ...data,
        executors: data.executors.map((e) =>
          e.id === "codex" ? { ...e, capabilities: { ...e.capabilities, goals: true } } : e,
        ),
        agents: data.agents.map((a) =>
          a.id === "a-theme"
            ? {
                ...a,
                nativeRef: { executor: a.executor, nativeId: "native-a-theme" },
                nativeGoal: {
                  nativeId: "native-a-theme",
                  status: "complete" as const,
                  objective: "Verify theme contrast",
                  tokensUsed: 640,
                  tokenBudget: null,
                  timeUsedSeconds: 7,
                },
              }
            : a,
        ),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      const ui = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await ui.findByRole("treeitem", { name: /复核主题预设对比度/ }, { timeout: 5000 }));
      await waitFor(() => expect(ui.container.querySelector(".goal-achieved-receipt")).not.toBeNull(), {
        timeout: 5000,
      });
      // Shelf auto-dismisses on completion.
      expect(ui.container.querySelector(".goal-dock")).toBeNull();
      expect(ui.container.querySelector(".goal-achieved-receipt")?.textContent).toContain("7");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  function view(status: NativeGoal["status"], disabled = false, readOnly = false) {
    const goal: NativeGoal = {
      nativeId: "one",
      status,
      objective: "Ship <img> safely",
      tokensUsed: 1234,
      tokenBudget: 2345,
      timeUsedSeconds: 37,
    };
    const actions = { open: true, setOpen: vi.fn(), busy: false, editBudget: vi.fn(), run: vi.fn() };
    const ui = render(
      <I18nProvider i18n={createI18n("en")}>
        <GoalDock goal={goal} actions={actions} disabled={disabled} readOnly={readOnly} />
      </I18nProvider>,
    );
    return { actions, ...ui };
  }

  it("shows the native objective and usage, with completion and offline safeguards", () => {
    const ui = view("complete", true);
    expect(ui.container.querySelector("img")).toBeNull();
    expect(ui.getByText("Ship <img> safely")).toBeTruthy();
    expect(ui.getByText(/1,234 \/ 2,345/)).toBeTruthy();
    expect(ui.queryByRole("button", { name: "Resume" })).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Clear" }));
    expect(ui.actions.run).not.toHaveBeenCalled();
  });

  it.each(["active", "paused", "blocked", "budgetLimited", "usageLimited"] as const)(
    "selects the action for %s",
    (status) => {
      const ui = view(status);
      fireEvent.click(ui.container.querySelector(".goal-toggle")!);
      if (status === "budgetLimited") expect(ui.actions.editBudget).toHaveBeenCalledOnce();
      else expect(ui.actions.run).toHaveBeenCalledWith({ kind: status === "active" ? "pause" : "resume" });
    },
  );
});
